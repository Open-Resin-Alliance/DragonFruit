//! Persistent native placement session for the auto-support planner.
//!
//! One session owns a native mirror of the JS support draft and a spatial tip
//! index, and executes coarse placement batches (fan placement, root merge)
//! against the precomputed geometry for a mesh without a round trip per
//! candidate. Requests and responses are UTF-8 JSON objects.

pub mod draft;
pub mod fan;
pub mod geometry;
pub mod protocol;
pub mod root_merge;
pub mod settings;
pub mod tip_index;

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};

use rayon::prelude::*;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::get_query_geometry;
use draft::NativeDraft;
use geometry::{BranchConePlacementResult, PreparedGeometry};
use protocol::{
    DeltaOpDto, DraftSnapshotDto, FanPlaceJobDto, RootMergeOptionsDto, STATUS_BAD_REQUEST,
    STATUS_GEOMETRY, STATUS_OK, STATUS_SESSION,
};
use settings::SessionSettings;
use tip_index::TipSpatialIndex;

const MAX_SESSIONS: usize = 8;

/// Bit-exact cache key for `geometry::resolve_surface_normal` inside a session.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct NormalCacheKey {
    target_bits: [u64; 3],
    mode: String,
    contact_radius_bits: u64,
    extract_cap: bool,
    leaf_rim_slack_bits: u64,
    anchor_at_radius_zero: bool,
}

impl NormalCacheKey {
    pub fn new(
        target: protocol::Vec3,
        mode: &str,
        contact_radius_mm: f64,
        extract_cap: bool,
        leaf_rim_slack_deg: f64,
        anchor_at_radius_zero: bool,
    ) -> Self {
        Self {
            target_bits: [target.x.to_bits(), target.y.to_bits(), target.z.to_bits()],
            mode: mode.to_string(),
            contact_radius_bits: contact_radius_mm.to_bits(),
            extract_cap,
            leaf_rim_slack_bits: leaf_rim_slack_deg.to_bits(),
            anchor_at_radius_zero,
        }
    }
}

/// One live native placement session.
pub struct Session {
    pub id: u32,
    pub cache_key: String,
    pub model_id: String,
    pub settings: SessionSettings,
    pub grid_host_ids: HashSet<String>,
    pub draft: NativeDraft,
    pub tip_index: TipSpatialIndex,
    pub version: u64,
    pub last_used: u64,
    pub cone_cache: HashMap<String, BranchConePlacementResult>,
    pub normal_cache: HashMap<NormalCacheKey, geometry::ResolvedSurfaceNormal>,
}

static SESSIONS: LazyLock<Mutex<HashMap<u32, Arc<Mutex<Session>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static NEXT_SESSION_ID: AtomicU32 = AtomicU32::new(1);
static SESSION_CLOCK: AtomicU64 = AtomicU64::new(1);

fn next_clock() -> u64 {
    SESSION_CLOCK.fetch_add(1, Ordering::Relaxed)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateRequest {
    cache_key: String,
    model_id: String,
    #[serde(default)]
    settings: SessionSettings,
    #[serde(default)]
    grid_host_ids: Vec<String>,
    #[serde(default)]
    draft: DraftSnapshotDto,
    #[serde(default)]
    version: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DestroyRequest {
    session_id: u32,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SyncRequest {
    session_id: u32,
    from_version: u64,
    to_version: u64,
    #[serde(default)]
    ops: Vec<DeltaOpDto>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResetDraftRequest {
    session_id: u32,
    #[serde(default)]
    draft: DraftSnapshotDto,
    version: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FanPlaceBatchRequest {
    session_id: u32,
    #[serde(default)]
    jobs: Vec<FanPlaceJobDto>,
    #[serde(default)]
    stop_on_failure: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RootMergeRequest {
    session_id: u32,
    options: RootMergeOptionsDto,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResolveNormalQueryDto {
    target: [f64; 3],
    normal_synthesis_mode: String,
    contact_radius_mm: f64,
    #[serde(default)]
    extract_cap: bool,
    #[serde(default)]
    leaf_rim_slack_deg: f64,
    #[serde(default)]
    anchor_at_radius_zero: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResolveNormalsBatchRequest {
    cache_key: String,
    #[serde(default)]
    settings: SessionSettings,
    #[serde(default)]
    queries: Vec<ResolveNormalQueryDto>,
}

fn error_response(status: u32, message: &str) -> Value {
    json!({ "status": status, "error": message })
}

fn status_for_missing_session(op: &str) -> Value {
    error_response(STATUS_SESSION, &format!("placement session not found for op '{op}'"))
}

/// Decode one JSON request, execute it and encode one JSON response.
/// Malformed JSON and unknown ops answer `{"status":2,"error":...}`.
pub fn handle_bytes(bytes: &[u8]) -> Vec<u8> {
    let response = handle_request(bytes);
    serde_json::to_vec(&response).unwrap_or_else(|_| {
        b"{\"status\":2,\"error\":\"response encoding failed\"}".to_vec()
    })
}

fn handle_request(bytes: &[u8]) -> Value {
    let value: Value = match serde_json::from_slice(bytes) {
        Ok(value) => value,
        Err(error) => return error_response(STATUS_BAD_REQUEST, &format!("malformed JSON: {error}")),
    };
    let Some(op) = value.get("op").and_then(Value::as_str) else {
        return error_response(STATUS_BAD_REQUEST, "missing string field 'op'");
    };
    match op {
        "create" => match parse_request::<CreateRequest>(&value) {
            Ok(request) => handle_create(request),
            Err(error) => error_response(STATUS_BAD_REQUEST, &error),
        },
        "destroy" => match parse_request::<DestroyRequest>(&value) {
            Ok(request) => handle_destroy(request),
            Err(error) => error_response(STATUS_BAD_REQUEST, &error),
        },
        "sync" => match parse_request::<SyncRequest>(&value) {
            Ok(request) => handle_sync(request),
            Err(error) => error_response(STATUS_BAD_REQUEST, &error),
        },
        "reset_draft" => match parse_request::<ResetDraftRequest>(&value) {
            Ok(request) => handle_reset_draft(request),
            Err(error) => error_response(STATUS_BAD_REQUEST, &error),
        },
        "fan_place_batch" => match parse_request::<FanPlaceBatchRequest>(&value) {
            Ok(request) => handle_fan_place_batch(request),
            Err(error) => error_response(STATUS_BAD_REQUEST, &error),
        },
        "root_merge" => match parse_request::<RootMergeRequest>(&value) {
            Ok(request) => handle_root_merge(request),
            Err(error) => error_response(STATUS_BAD_REQUEST, &error),
        },
        "resolve_normals_batch" => match parse_request::<ResolveNormalsBatchRequest>(&value) {
            Ok(request) => handle_resolve_normals_batch(request),
            Err(error) => error_response(STATUS_BAD_REQUEST, &error),
        },
        other => error_response(STATUS_BAD_REQUEST, &format!("unknown op '{other}'")),
    }
}

fn parse_request<T: for<'de> Deserialize<'de>>(value: &Value) -> Result<T, String> {
    T::deserialize(value).map_err(|error| format!("invalid request: {error}"))
}

fn handle_create(request: CreateRequest) -> Value {
    let session_id = NEXT_SESSION_ID.fetch_add(1, Ordering::Relaxed);
    let clock = next_clock();
    let draft = NativeDraft::from_snapshot(&request.draft);
    let tip_index = draft.seed_tip_index(Some(&request.model_id), request.settings.tip_contact_diameter_mm);
    let session = Session {
        id: session_id,
        cache_key: request.cache_key,
        model_id: request.model_id,
        grid_host_ids: request.grid_host_ids.into_iter().collect(),
        settings: request.settings,
        draft,
        tip_index,
        version: request.version,
        last_used: clock,
        cone_cache: HashMap::new(),
        normal_cache: HashMap::new(),
    };
    let mut sessions = SESSIONS.lock().unwrap();
    if sessions.len() >= MAX_SESSIONS {
        if let Some((oldest_id, _)) = sessions
            .iter()
            .filter_map(|(id, entry)| entry.try_lock().ok().map(|s| (*id, s.last_used)))
            .min_by_key(|(_, last_used)| *last_used)
        {
            sessions.remove(&oldest_id);
        }
    }
    sessions.insert(session_id, Arc::new(Mutex::new(session)));
    json!({ "status": STATUS_OK, "sessionId": session_id, "version": request.version })
}

fn handle_destroy(request: DestroyRequest) -> Value {
    let removed = {
        let mut sessions = SESSIONS.lock().unwrap();
        sessions.remove(&request.session_id)
    };
    if removed.is_some() {
        json!({ "status": STATUS_OK })
    } else {
        status_for_missing_session("destroy")
    }
}

fn locked_session_mut<T>(
    op: &str,
    session_id: u32,
    run: impl FnOnce(&mut Session) -> T,
) -> Result<T, Value> {
    let session_arc = {
        let sessions = SESSIONS.lock().unwrap();
        sessions.get(&session_id).cloned()
    };
    let Some(session_arc) = session_arc else {
        return Err(status_for_missing_session(op));
    };
    let mut session = session_arc.lock().unwrap();
    let clock = next_clock();
    session.last_used = clock;
    Ok(run(&mut session))
}

fn handle_sync(request: SyncRequest) -> Value {
    let outcome = locked_session_mut("sync", request.session_id, |session| {
        if session.version != request.from_version {
            return Err(error_response(
                STATUS_SESSION,
                &format!(
                    "draft version mismatch: session={} from={}",
                    session.version, request.from_version
                ),
            ));
        }
        if let Err(error) = session.apply_sync_ops(&request.ops) {
            return Err(error);
        }
        session.version = request.to_version;
        session.draft.set_version(request.to_version);
        Ok(json!({ "status": STATUS_OK, "version": request.to_version }))
    });
    match outcome {
        Ok(result) => result.unwrap_or_else(|error| error),
        Err(response) => response,
    }
}

fn handle_reset_draft(request: ResetDraftRequest) -> Value {
    let outcome = locked_session_mut("reset_draft", request.session_id, |session| {
        let draft = NativeDraft::from_snapshot(&request.draft);
        let tip_index = draft.seed_tip_index(Some(&session.model_id), session.settings.tip_contact_diameter_mm);
        session.draft = draft;
        session.tip_index = tip_index;
        session.version = request.version;
        session.draft.set_version(request.version);
        session.cone_cache.clear();
        session.normal_cache.clear();
        json!({ "status": STATUS_OK, "version": request.version })
    });
    match outcome {
        Ok(json) => json,
        Err(response) => response,
    }
}

fn handle_fan_place_batch(request: FanPlaceBatchRequest) -> Value {
    let Some(geometry) = fetch_geometry_for_session(request.session_id) else {
        return geometry_unavailable(request.session_id);
    };
    let outcome = locked_session_mut("fan_place_batch", request.session_id, |session| {
        let (results, delta) = fan::run_fan_place_batch(
            session,
            &request.jobs,
            &geometry,
            request.stop_on_failure,
        );
        json!({
            "status": STATUS_OK,
            "version": delta.version,
            "results": results,
            "delta": delta,
        })
    });
    match outcome {
        Ok(json) => json,
        Err(response) => response,
    }
}

fn handle_root_merge(request: RootMergeRequest) -> Value {
    let Some(geometry) = fetch_geometry_for_session(request.session_id) else {
        return geometry_unavailable(request.session_id);
    };
    let outcome = locked_session_mut("root_merge", request.session_id, |session| {
        let outcome = root_merge::run_root_merge(session, &request.options, &geometry);
        let mut refusals = serde_json::Map::new();
        for (key, value) in outcome.refusals {
            refusals.insert(key, json!(value));
        }
        json!({
            "status": STATUS_OK,
            "version": outcome.delta.version,
            "merged": outcome.merged,
            "mergedTrunkIds": outcome.merged_trunk_ids,
            "refusals": refusals,
            "timings": {
                "pairs": outcome.pairs,
                "discoverMs": outcome.discover_ms,
                "prefetchMs": outcome.prefetch_ms,
                "loopMs": outcome.loop_ms,
                "poolMs": outcome.pool_ms,
                "passMs": outcome.pass_ms,
                "dissolveMs": outcome.dissolve_ms,
                "totalMs": outcome.total_ms,
                "collisionQueries": outcome.collision_queries,
                "collisionHits": outcome.collision_hits,
            },
            "delta": outcome.delta,
        })
    });
    match outcome {
        Ok(json) => json,
        Err(response) => response,
    }
}

fn handle_resolve_normals_batch(request: ResolveNormalsBatchRequest) -> Value {
    let Some(geometry) = get_query_geometry(&request.cache_key) else {
        return error_response(
            STATUS_GEOMETRY,
            "native geometry is not prepared for resolve_normals_batch",
        );
    };
    let settings = &request.settings;
    let results: Vec<Value> = request
        .queries
        .par_iter()
        .map(|q| {
            let target = protocol::Vec3::new(q.target[0], q.target[1], q.target[2]);
            let r = geometry::resolve_surface_normal(
                &geometry,
                settings,
                target,
                &q.normal_synthesis_mode,
                q.contact_radius_mm,
                q.extract_cap,
                q.leaf_rim_slack_deg,
                q.anchor_at_radius_zero,
            );
            let mut obj = serde_json::Map::new();
            obj.insert("point".to_string(), json!([r.point.x, r.point.y, r.point.z]));
            obj.insert("normal".to_string(), json!([r.normal.x, r.normal.y, r.normal.z]));
            obj.insert("hit".to_string(), json!(r.hit));
            if let Some(raw) = r.raw_normal {
                obj.insert("rawNormal".to_string(), json!([raw.x, raw.y, raw.z]));
            }
            if let Some(regime) = r.synthesis_regime {
                obj.insert("synthesisRegime".to_string(), json!(regime));
            }
            if let Some(cap) = r.cap_anchor {
                if let Ok(cap_val) = serde_json::to_value(cap) {
                    obj.insert("capAnchor".to_string(), cap_val);
                }
            }
            if let Some(fi) = r.face_index {
                obj.insert("faceIndex".to_string(), json!(fi));
            }
            Value::Object(obj)
        })
        .collect();
    json!({ "status": STATUS_OK, "results": results })
}

fn fetch_geometry_for_session(session_id: u32) -> Option<Arc<PreparedGeometry>> {
    let session_arc = {
        let sessions = SESSIONS.lock().unwrap();
        sessions.get(&session_id).cloned()
    }?;
    let cache_key = session_arc.lock().unwrap().cache_key.clone();
    get_query_geometry(&cache_key)
}

fn geometry_unavailable(session_id: u32) -> Value {
    let exists = {
        let sessions = SESSIONS.lock().unwrap();
        sessions.contains_key(&session_id)
    };
    if exists {
        error_response(STATUS_GEOMETRY, "native geometry is not prepared for this session")
    } else {
        status_for_missing_session("geometry")
    }
}

impl Session {
    /// Append one native mutation op and advance both the session and draft
    /// versions in lockstep with the JS owned-draft mutation log.
    pub(crate) fn record_native_delta(&mut self, ops: &mut Vec<DeltaOpDto>, op: DeltaOpDto) {
        self.version += 1;
        self.draft.set_version(self.version);
        ops.push(op);
    }

    /// Apply a sync batch: native draft and tip index stay lockstep with the JS
    /// mutation log. Validation runs against a clone so a bad op leaves the
    /// session untouched.
    fn apply_sync_ops(&mut self, ops: &[DeltaOpDto]) -> Result<(), Value> {
        let mut draft = self.draft.clone_for_sync();
        let mut tip_index = self.tip_index.clone();
        for op in ops {
            draft
                .apply_sync_op(op, &self.settings)
                .map_err(|message| error_response(STATUS_BAD_REQUEST, &message))?;
            apply_delta_to_tip_index_for_sync(
                &mut tip_index,
                &draft,
                op,
                &self.settings,
            )?;
        }
        self.draft = draft;
        self.tip_index = tip_index;
        Ok(())
    }
}

fn apply_delta_to_tip_index_for_sync(
    tip_index: &mut TipSpatialIndex,
    draft: &NativeDraft,
    op: &DeltaOpDto,
    settings: &SessionSettings,
) -> Result<(), Value> {
    match op.kind.as_str() {
        "removeEntity" => {
            tip_index.remove_by_entity_id(&op.id);
        }
        "replaceEntity" | "addEntity" => {
            if let Some(type_id) = op.type_id.as_deref() {
                if let Some(entity_value) = draft.entity_json_for_tip_index(type_id, &op.id) {
                    tip_index.register_entity_json(
                        type_id,
                        &entity_value,
                        settings.tip_contact_diameter_mm,
                    );
                }
            }
        }
        "addPrimitive" | "replacePrimitive" | "removePrimitive" => {}
        other => {
            return Err(error_response(
                STATUS_BAD_REQUEST,
                &format!("unsupported delta op '{other}' in sync"),
            ));
        }
    }
    Ok(())
}

/// Convenience entry used by integration tests and the Tauri command.
pub fn session_count() -> usize {
    SESSIONS.lock().unwrap().len()
}
