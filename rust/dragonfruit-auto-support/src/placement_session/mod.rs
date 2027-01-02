//! Persistent native placement session for the auto-support planner.
//!
//! One session owns a native mirror of the JS support draft and a spatial tip
//! index, and executes coarse placement batches (fan placement, root merge)
//! against the precomputed geometry for a mesh without a round trip per
//! candidate. Requests and responses are UTF-8 JSON objects.

pub mod auto_brace;
pub mod candidate_ops;
pub mod draft;
pub mod fan;
pub mod geometry;
pub mod grid_candidates;
mod grid_perimeter;
pub mod grid_attach;
mod contact_perturbation;
mod dogleg;
mod gap_fill;
mod merge_host;
mod grid_search;
mod cavity_bridge;
mod merge_attachment;
mod place_preflight;
mod merge_member;
pub mod phase_ops;
pub mod protocol;
pub mod resize_ops;
pub mod root_merge;
pub mod settings;
mod tip_conflict;
pub mod tip_index;
pub mod trunk_builder;
pub mod trunk_router;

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
    ConsolidateTrunksOptionsDto, DeltaOpDto, DraftSnapshotDto, FanPlaceJobDto,
    RehostLongLeavesOptionsDto, ResolveCrossOrphansOptionsDto, RootMergeOptionsDto,
    STATUS_BAD_REQUEST, STATUS_GEOMETRY, STATUS_OK, STATUS_SESSION,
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
    pub(crate) collision_cache: fan::FanCollisionCache,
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
struct FanPlaceOneshotRequest {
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
    #[serde(default)]
    jobs: Vec<FanPlaceJobDto>,
    #[serde(default)]
    stop_on_failure: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RehostLongLeavesRequest {
    session_id: u32,
    options: RehostLongLeavesOptionsDto,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResolveCrossOrphansRequest {
    session_id: u32,
    options: ResolveCrossOrphansOptionsDto,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConsolidateTrunksRequest {
    session_id: u32,
    options: ConsolidateTrunksOptionsDto,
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

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RouteTrunksBatchRequest {
    cache_key: String,
    #[serde(default)]
    requests: Vec<trunk_router::TrunkRouteRequestDto>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ValidateAndCullOrphansRequest {
    session_id: u32,
    #[serde(default)]
    preserve_manual: bool,
    #[serde(default)]
    model_id: Option<String>,
    #[serde(default)]
    dry_run: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CheckHostShaftsBlockedRequest {
    session_id: u32,
    #[serde(default)]
    trunk_ids: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AddStressBracesRequest {
    session_id: u32,
    options: protocol::AddStressBracesOptionsDto,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BuildAutoBracedSnapshotRequest {
    session_id: u32,
    settings: protocol::AutoBracingSettingsDto,
    #[serde(default)]
    options: protocol::AutoBracingOptionsDto,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BuildTrunkRequest {
    cache_key: String,
    request: trunk_builder::BuildTrunkRequestDto,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeduplicateCandidatesRequest {
    #[serde(default)]
    cache_key: Option<String>,
    candidates: Vec<candidate_ops::CandidateDedupDto>,
    settings: candidate_ops::CandidateDedupSettingsDto,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GenerateCandidatesRequest {
    #[serde(default)]
    cache_key: Option<String>,
    islands: Vec<candidate_ops::CandidateIslandDto>,
    settings: candidate_ops::CandidateGenerationSettingsDto,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FilterSupportedCandidatesRequest {
    #[serde(default)]
    cache_key: Option<String>,
    candidates: Vec<candidate_ops::SupportedFilterCandidateDto>,
    existing_tips: Vec<protocol::Vec3>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CheckTrunkBlockedSegmentDto {
    start: protocol::Vec3,
    end: protocol::Vec3,
    #[serde(default)]
    diameter: Option<f64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CheckTrunkBlockedRequest {
    cache_key: String,
    segments: Vec<CheckTrunkBlockedSegmentDto>,
    shaft_diameter_mm: f64,
    #[serde(default)]
    clearance_mm: Option<f64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CheckConeFrustumRequest {
    cache_key: String,
    start: protocol::Vec3,
    end: protocol::Vec3,
    start_radius_mm: f64,
    end_radius_mm: f64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CheckSurfaceContactRequest {
    cache_key: String,
    pos: protocol::Vec3,
    normal: protocol::Vec3,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExtractLeafCapAnchorRequest {
    cache_key: String,
    tip_pos: protocol::Vec3,
    normal: protocol::Vec3,
    contact_radius_mm: f64,
    leaf_rim_slack_deg: f64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ComputeThinWallProbeRequest {
    cache_key: String,
    pos: protocol::Vec3,
    normal: protocol::Vec3,
    max_probe_mm: f64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CheckUnresolvedTipRequest {
    cache_key: String,
    pos: protocol::Vec3,
    is_minima: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CheckContactBlockedRequest {
    cache_key: String,
    pos: protocol::Vec3,
    #[serde(default)]
    known_face_index: Option<u32>,
    blocked_triangle_indices: Vec<u32>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GenerateGridCandidatesRequest {
    cache_key: String,
    islands: Vec<candidate_ops::CandidateIslandDto>,
    settings: grid_candidates::GridCandidatesSettingsDto,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BuildLeafParentKnotDto {
    id: String,
    pos: protocol::Vec3,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BuildLeafRequest {
    cache_key: String,
    model_id: String,
    tip_pos: protocol::Vec3,
    surface_normal: protocol::Vec3,
    parent_knot: BuildLeafParentKnotDto,
    host_diameter_mm: f64,
    settings_tip_contact_diameter_mm: f64,
    settings_tip_length_mm: f64,
    settings_tip_penetration_mm: f64,
    #[serde(default)]
    tip_contact_diameter_mm: Option<f64>,
    #[serde(default)]
    tip_length_mm: Option<f64>,
    #[serde(default)]
    tip_penetration_mm: Option<f64>,
    #[serde(default)]
    cap_anchor: Option<protocol::LeafCapAnchorDto>,
    #[serde(default)]
    orbit_cap_anchor_toward_parent: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BuildBranchParentKnotDto {
    id: String,
    pos: protocol::Vec3,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BuildBranchConePlacementDto {
    cone: protocol::ContactConeEntity,
    socket_pos: protocol::Vec3,
    rerouted: bool,
    blocked: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TryBuildGridLeafRequest {
    cache_key: String,
    model_id: String,
    tip_pos: protocol::Vec3,
    tip_normal: protocol::Vec3,
    knot_id: String,
    knot_pos: protocol::Vec3,
    knot_diameter: Option<f64>,
    shaft_diameter_mm: f64,
    max_angle_deg: f64,
    settings_tip_contact_diameter_mm: f64,
    settings_tip_length_mm: f64,
    settings_tip_penetration_mm: f64,
    #[serde(default)]
    tip_contact_diameter_mm: Option<f64>,
    #[serde(default)]
    cap_anchor: Option<protocol::LeafCapAnchorDto>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BuildBranchRequest {
    cache_key: String,
    model_id: String,
    tip_pos: protocol::Vec3,
    tip_normal: protocol::Vec3,
    parent_knot: BuildBranchParentKnotDto,
    shaft_diameter_mm: f64,
    settings_tip_contact_diameter_mm: f64,
    settings_tip_body_diameter_mm: f64,
    settings_tip_length_mm: f64,
    settings_tip_penetration_mm: f64,
    settings_tip_cone_angle_mode: String,
    settings_tip_adaptive_cone_angle_offset_deg: f64,
    #[serde(default)]
    tip_contact_diameter_mm: Option<f64>,
    #[serde(default)]
    tip_length_mm: Option<f64>,
    #[serde(default)]
    tip_penetration_mm: Option<f64>,
    #[serde(default)]
    tip_profile: Option<protocol::SupportTipProfile>,
    #[serde(default)]
    manual: bool,
    #[serde(default)]
    precomputed: Option<BuildBranchConePlacementDto>,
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
        "fan_place_oneshot" => match parse_request::<FanPlaceOneshotRequest>(&value) {
            Ok(request) => handle_fan_place_oneshot(request),
            Err(error) => error_response(STATUS_BAD_REQUEST, &error),
        },
        "root_merge" => match parse_request::<RootMergeRequest>(&value) {
            Ok(request) => handle_root_merge(request),
            Err(error) => error_response(STATUS_BAD_REQUEST, &error),
        },
        "rehost_long_leaves" => match parse_request::<RehostLongLeavesRequest>(&value) {
            Ok(request) => handle_rehost_long_leaves(request),
            Err(error) => error_response(STATUS_BAD_REQUEST, &error),
        },
        "resolve_cross_orphans" => match parse_request::<ResolveCrossOrphansRequest>(&value) {
            Ok(request) => handle_resolve_cross_orphans(request),
            Err(error) => error_response(STATUS_BAD_REQUEST, &error),
        },
        "consolidate_trunks" => match parse_request::<ConsolidateTrunksRequest>(&value) {
            Ok(request) => handle_consolidate_trunks(request),
            Err(error) => error_response(STATUS_BAD_REQUEST, &error),
        },
        "resolve_normals_batch" => match parse_request::<ResolveNormalsBatchRequest>(&value) {
            Ok(request) => handle_resolve_normals_batch(request),
            Err(error) => error_response(STATUS_BAD_REQUEST, &error),
        },
        "route_trunks_batch" => match parse_request::<RouteTrunksBatchRequest>(&value) {
            Ok(request) => handle_route_trunks_batch(request),
            Err(error) => error_response(STATUS_BAD_REQUEST, &error),
        },
        "validate_and_cull_orphans" => match parse_request::<ValidateAndCullOrphansRequest>(&value) {
            Ok(request) => handle_validate_and_cull_orphans(request),
            Err(error) => error_response(STATUS_BAD_REQUEST, &error),
        },
        "check_host_shafts_blocked" => match parse_request::<CheckHostShaftsBlockedRequest>(&value) {
            Ok(request) => handle_check_host_shafts_blocked(request),
            Err(error) => error_response(STATUS_BAD_REQUEST, &error),
        },
        "add_stress_braces" => match parse_request::<AddStressBracesRequest>(&value) {
            Ok(request) => handle_add_stress_braces(request),
            Err(error) => error_response(STATUS_BAD_REQUEST, &error),
        },
        "build_auto_braced_snapshot" => match parse_request::<BuildAutoBracedSnapshotRequest>(&value) {
            Ok(request) => handle_build_auto_braced_snapshot(request),
            Err(error) => error_response(STATUS_BAD_REQUEST, &error),
        },
        "build_trunk" => match parse_request::<BuildTrunkRequest>(&value) {
            Ok(request) => handle_build_trunk(request),
            Err(error) => error_response(STATUS_BAD_REQUEST, &error),
        },
        "deduplicate_candidates" => match parse_request::<DeduplicateCandidatesRequest>(&value) {
            Ok(request) => handle_deduplicate_candidates(request),
            Err(error) => error_response(STATUS_BAD_REQUEST, &error),
        },
        "generate_candidates" => match parse_request::<GenerateCandidatesRequest>(&value) {
            Ok(request) => handle_generate_candidates(request),
            Err(error) => error_response(STATUS_BAD_REQUEST, &error),
        },
        "filter_supported_candidates" => match parse_request::<FilterSupportedCandidatesRequest>(&value) {
            Ok(request) => handle_filter_supported_candidates(request),
            Err(error) => error_response(STATUS_BAD_REQUEST, &error),
        },
        "check_trunk_blocked" => match parse_request::<CheckTrunkBlockedRequest>(&value) {
            Ok(request) => handle_check_trunk_blocked(request),
            Err(error) => error_response(STATUS_BAD_REQUEST, &error),
        },
        "check_cone_frustum" => match parse_request::<CheckConeFrustumRequest>(&value) {
            Ok(request) => handle_check_cone_frustum(request),
            Err(error) => error_response(STATUS_BAD_REQUEST, &error),
        },
        "check_surface_contact" => match parse_request::<CheckSurfaceContactRequest>(&value) {
            Ok(request) => handle_check_surface_contact(request),
            Err(error) => error_response(STATUS_BAD_REQUEST, &error),
        },
        "extract_leaf_cap_anchor" => match parse_request::<ExtractLeafCapAnchorRequest>(&value) {
            Ok(request) => handle_extract_leaf_cap_anchor(request),
            Err(error) => error_response(STATUS_BAD_REQUEST, &error),
        },
        "compute_thin_wall_probe" => match parse_request::<ComputeThinWallProbeRequest>(&value) {
            Ok(request) => handle_compute_thin_wall_probe(request),
            Err(error) => error_response(STATUS_BAD_REQUEST, &error),
        },
        "check_unresolved_tip" => match parse_request::<CheckUnresolvedTipRequest>(&value) {
            Ok(request) => handle_check_unresolved_tip(request),
            Err(error) => error_response(STATUS_BAD_REQUEST, &error),
        },
        "check_contact_blocked" => match parse_request::<CheckContactBlockedRequest>(&value) {
            Ok(request) => handle_check_contact_blocked(request),
            Err(error) => error_response(STATUS_BAD_REQUEST, &error),
        },
        "build_leaf" => match parse_request::<BuildLeafRequest>(&value) {
            Ok(request) => handle_build_leaf(request),
            Err(error) => error_response(STATUS_BAD_REQUEST, &error),
        },
        "build_branch" => match parse_request::<BuildBranchRequest>(&value) {
            Ok(request) => handle_build_branch(request),
            Err(error) => error_response(STATUS_BAD_REQUEST, &error),
        },
        "generate_grid_candidates" => match parse_request::<GenerateGridCandidatesRequest>(&value) {
            Ok(request) => handle_generate_grid_candidates(request),
            Err(error) => error_response(STATUS_BAD_REQUEST, &error),
        },
        "try_build_grid_leaf" => match parse_request::<TryBuildGridLeafRequest>(&value) {
            Ok(request) => handle_try_build_grid_leaf(request),
            Err(error) => error_response(STATUS_BAD_REQUEST, &error),
        },
        "select_grid_attachment" => {
            match parse_request::<grid_attach::SelectGridAttachmentRequest>(&value) {
                Ok(request) => {
                    let Some(geometry) = get_query_geometry(&request.cache_key) else {
                        return error_response(
                            STATUS_GEOMETRY,
                            "native geometry is not prepared for select_grid_attachment",
                        );
                    };
                    grid_attach::handle(&geometry, request)
                }
                Err(error) => error_response(STATUS_BAD_REQUEST, &error),
            }
        }
        "select_grid_attachment_batch" => {
            match parse_request::<grid_attach::SelectGridAttachmentBatchRequest>(&value) {
                Ok(request) => {
                    let Some(geometry) = get_query_geometry(&request.cache_key) else {
                        return error_response(
                            STATUS_GEOMETRY,
                            "native geometry is not prepared for select_grid_attachment_batch",
                        );
                    };
                    grid_attach::handle_batch(&geometry, request)
                }
                Err(error) => error_response(STATUS_BAD_REQUEST, &error),
            }
        }
        "select_grid_nearby_attachment_batch" => {
            match parse_request::<grid_attach::SelectGridNearbyAttachmentRequest>(&value) {
                Ok(request) => {
                    let Some(geometry) = get_query_geometry(&request.cache_key) else {
                        return error_response(
                            STATUS_GEOMETRY,
                            "native geometry is not prepared for select_grid_nearby_attachment_batch",
                        );
                    };
                    grid_attach::handle_nearby_batch(&geometry, request)
                }
                Err(error) => error_response(STATUS_BAD_REQUEST, &error),
            }
        }
        "check_grid_trunk_collision" => {
            match parse_request::<grid_attach::CheckGridTrunkCollisionRequest>(&value) {
                Ok(request) => {
                    let Some(geometry) = get_query_geometry(&request.cache_key) else {
                        return error_response(
                            STATUS_GEOMETRY,
                            "native geometry is not prepared for check_grid_trunk_collision",
                        );
                    };
                    grid_attach::handle_check_trunk_collision(&geometry, request)
                }
                Err(error) => error_response(STATUS_BAD_REQUEST, &error),
            }
        }
        "generate_contact_perturbations" => {
            match parse_request::<contact_perturbation::GeneratePerturbationsRequest>(&value) {
                Ok(request) => {
                    let Some(geometry) = get_query_geometry(&request.cache_key) else {
                        return error_response(
                            STATUS_GEOMETRY,
                            "native geometry is not prepared for generate_contact_perturbations",
                        );
                    };
                    contact_perturbation::handle(&geometry, request)
                }
                Err(error) => error_response(STATUS_BAD_REQUEST, &error),
            }
        }
        "generate_contact_perturbations_batch" => {
            match parse_request::<contact_perturbation::GeneratePerturbationsBatchRequest>(&value) {
                Ok(request) => {
                    let Some(geometry) = get_query_geometry(&request.cache_key) else {
                        return error_response(
                            STATUS_GEOMETRY,
                            "native geometry is not prepared for generate_contact_perturbations_batch",
                        );
                    };
                    contact_perturbation::handle_batch(&geometry, request)
                }
                Err(error) => error_response(STATUS_BAD_REQUEST, &error),
            }
        }
        "cluster_uncovered_cells" => {
            match parse_request::<gap_fill::ClusterUncoveredCellsRequest>(&value) {
                Ok(request) => gap_fill::handle_cluster_uncovered_cells(request),
                Err(error) => error_response(STATUS_BAD_REQUEST, &error),
            }
        }
        "build_gap_fill_candidates" => {
            match parse_request::<gap_fill::BuildGapFillCandidatesRequest>(&value) {
                Ok(request) => {
                    let Some(geometry) = get_query_geometry(&request.cache_key) else {
                        return error_response(
                            STATUS_GEOMETRY,
                            "native geometry is not prepared for build_gap_fill_candidates",
                        );
                    };
                    gap_fill::handle_build_gap_fill_candidates(&geometry, request)
                }
                Err(error) => error_response(STATUS_BAD_REQUEST, &error),
            }
        }
        "find_merge_host" => match parse_request::<merge_host::FindMergeHostRequest>(&value) {
            Ok(request) => merge_host::handle_find_merge_host(request),
            Err(error) => error_response(STATUS_BAD_REQUEST, &error),
        },
        "find_merge_host_full" => {
            match parse_request::<merge_host::FindMergeHostFullRequest>(&value) {
                Ok(request) => {
                    let session_id = request.session_id;
                    match locked_session_mut("find_merge_host_full", session_id, |session| {
                        merge_host::handle_find_merge_host_full(session, request)
                    }) {
                        Ok(response) => response,
                        Err(response) => response,
                    }
                }
                Err(error) => error_response(STATUS_BAD_REQUEST, &error),
            }
        }
        "find_tip_conflict" => {
            match parse_request::<tip_conflict::FindTipConflictRequest>(&value) {
                Ok(request) => tip_conflict::handle_find_tip_conflict(request),
                Err(error) => error_response(STATUS_BAD_REQUEST, &error),
            }
        }
        "resolve_grid_host_search" => {
            match parse_request::<grid_search::ResolveGridHostSearchRequest>(&value) {
                Ok(request) => {
                    let Some(geometry) = get_query_geometry(&request.cache_key) else {
                        return error_response(
                            STATUS_GEOMETRY,
                            "native geometry is not prepared for resolve_grid_host_search",
                        );
                    };
                    grid_search::handle(&geometry, request)
                }
                Err(error) => error_response(STATUS_BAD_REQUEST, &error),
            }
        }
        "build_cavity_bridge" => {
            match parse_request::<cavity_bridge::BuildCavityBridgeRequest>(&value) {
                Ok(request) => {
                    let Some(geometry) = get_query_geometry(&request.cache_key) else {
                        return error_response(
                            STATUS_GEOMETRY,
                            "native geometry is not prepared for build_cavity_bridge",
                        );
                    };
                    cavity_bridge::handle(&geometry, request)
                }
                Err(error) => error_response(STATUS_BAD_REQUEST, &error),
            }
        }
        "find_offset_silhouette_routes_batch" => {
            match parse_request::<dogleg::DoglegRoutesBatchRequest>(&value) {
                Ok(request) => {
                    let Some(geometry) = get_query_geometry(&request.cache_key) else {
                        return error_response(
                            STATUS_GEOMETRY,
                            "native geometry is not prepared for find_offset_silhouette_routes_batch",
                        );
                    };
                    let routes = dogleg::find_offset_silhouette_routes_batch(&geometry, &request);
                    json!({
                        "status": STATUS_OK,
                        "routes": routes,
                    })
                }
                Err(error) => error_response(STATUS_BAD_REQUEST, &error),
            }
        }
        "build_cavity_bridges_batch" => {
            match parse_request::<cavity_bridge::BuildCavityBridgesBatchRequest>(&value) {
                Ok(request) => {
                    let Some(geometry) = get_query_geometry(&request.cache_key) else {
                        return error_response(
                            STATUS_GEOMETRY,
                            "native geometry is not prepared for build_cavity_bridges_batch",
                        );
                    };
                    cavity_bridge::handle_batch(&geometry, request)
                }
                Err(error) => error_response(STATUS_BAD_REQUEST, &error),
            }
        }
        "probe_angled_bridge" => {
            match parse_request::<cavity_bridge::ProbeAngledBridgeRequest>(&value) {
                Ok(request) => {
                    let Some(geometry) = get_query_geometry(&request.cache_key) else {
                        return error_response(
                            STATUS_GEOMETRY,
                            "native geometry is not prepared for probe_angled_bridge",
                        );
                    };
                    cavity_bridge::handle_probe_angled_bridge(&geometry, request)
                }
                Err(error) => error_response(STATUS_BAD_REQUEST, &error),
            }
        }
        "find_merge_attachment_knot" => {
            match parse_request::<merge_attachment::FindMergeAttachmentKnotRequest>(&value) {
                Ok(request) => merge_attachment::handle_find_merge_attachment_knot(request),
                Err(error) => error_response(STATUS_BAD_REQUEST, &error),
            }
        }
        "preflight_place_candidate" => {
            match parse_request::<place_preflight::PreflightPlaceCandidateRequest>(&value) {
                Ok(request) => place_preflight::handle_preflight_place_candidate(request),
                Err(error) => error_response(STATUS_BAD_REQUEST, &error),
            }
        }
        "preflight_place_candidates_batch" => {
            match parse_request::<place_preflight::PreflightPlaceCandidatesBatchRequest>(&value) {
                Ok(request) => place_preflight::handle_preflight_place_candidates_batch(request),
                Err(error) => error_response(STATUS_BAD_REQUEST, &error),
            }
        }
        "build_merge_member" => {
            match parse_request::<merge_member::BuildMergeMemberRequest>(&value) {
                Ok(request) => {
                    let Some(geometry) = get_query_geometry(&request.cache_key) else {
                        return error_response(
                            STATUS_GEOMETRY,
                            "native geometry is not prepared for build_merge_member",
                        );
                    };
                    merge_member::handle(&geometry, request)
                }
                Err(error) => error_response(STATUS_BAD_REQUEST, &error),
            }
        }
        "resolve_merge_member" => {
            match parse_request::<merge_member::ResolveMergeMemberRequest>(&value) {
                Ok(request) => {
                    let session_id = request.session_id;
                    let geometry = get_query_geometry(&request.cache_key);
                    match locked_session_mut("resolve_merge_member", session_id, |session| {
                        let Some(geometry) = geometry.as_deref() else {
                            return error_response(
                                STATUS_GEOMETRY,
                                "native geometry is not prepared for resolve_merge_member",
                            );
                        };
                        merge_member::handle_resolve_merge_member(session, geometry, request)
                    }) {
                        Ok(response) => response,
                        Err(response) => response,
                    }
                }
                Err(error) => error_response(STATUS_BAD_REQUEST, &error),
            }
        }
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
        collision_cache: fan::FanCollisionCache::new(),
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
        // Geometry-only caches (`cone_cache`, `normal_cache`, `collision_cache`)
        // stay warm across draft resets because the mesh does not change.
        json!({ "status": STATUS_OK, "version": request.version })
    });
    match outcome {
        Ok(json) => json,
        Err(response) => response,
    }
}

fn handle_fan_place_oneshot(request: FanPlaceOneshotRequest) -> Value {
    let Some(geometry) = get_query_geometry(&request.cache_key) else {
        return error_response(
            STATUS_GEOMETRY,
            "native geometry is not prepared for fan_place_oneshot",
        );
    };
    let draft = NativeDraft::from_snapshot(&request.draft);
    let tip_index =
        draft.seed_tip_index(Some(&request.model_id), request.settings.tip_contact_diameter_mm);
    let mut session = Session {
        id: 0,
        cache_key: request.cache_key,
        model_id: request.model_id,
        grid_host_ids: request.grid_host_ids.into_iter().collect(),
        settings: request.settings,
        draft,
        tip_index,
        version: request.version,
        last_used: 0,
        cone_cache: HashMap::new(),
        normal_cache: HashMap::new(),
        collision_cache: fan::FanCollisionCache::new(),
    };
    let (results, delta) =
        fan::run_fan_place_batch(&mut session, &request.jobs, &geometry, request.stop_on_failure);
    json!({
        "status": STATUS_OK,
        "version": delta.version,
        "results": results,
        "delta": delta,
    })
}

fn handle_rehost_long_leaves(request: RehostLongLeavesRequest) -> Value {
    let Some(geometry) = fetch_geometry_for_session(request.session_id) else {
        return geometry_unavailable(request.session_id);
    };
    let outcome = locked_session_mut("rehost_long_leaves", request.session_id, |session| {
        let out = phase_ops::run_rehost_long_leaves(session, &request.options, &geometry);
        json!({
            "status": STATUS_OK,
            "version": out.delta.version,
            "rehostedCount": out.rehosted_count,
            "replacements": out.replacements,
            "delta": out.delta,
        })
    });
    match outcome {
        Ok(json) => json,
        Err(response) => response,
    }
}

fn handle_resolve_cross_orphans(request: ResolveCrossOrphansRequest) -> Value {
    let Some(geometry) = fetch_geometry_for_session(request.session_id) else {
        return geometry_unavailable(request.session_id);
    };
    let outcome = locked_session_mut("resolve_cross_orphans", request.session_id, |session| {
        let out = phase_ops::run_resolve_cross_orphans(session, &request.options, &geometry);
        json!({
            "status": STATUS_OK,
            "version": out.delta.version,
            "resolved": out.resolved,
            "needStandalone": out.need_standalone,
            "delta": out.delta,
        })
    });
    match outcome {
        Ok(json) => json,
        Err(response) => response,
    }
}

fn handle_consolidate_trunks(request: ConsolidateTrunksRequest) -> Value {
    let Some(geometry) = fetch_geometry_for_session(request.session_id) else {
        return geometry_unavailable(request.session_id);
    };
    let outcome = locked_session_mut("consolidate_trunks", request.session_id, |session| {
        let out = phase_ops::run_consolidate_trunks(session, &request.options, &geometry);
        let mut refusals = serde_json::Map::new();
        for (k, v) in out.refusals {
            refusals.insert(k, json!(v));
        }
        json!({
            "status": STATUS_OK,
            "version": out.delta.version,
            "converted": out.converted,
            "failed": out.failed,
            "refusals": refusals,
            "delta": out.delta,
        })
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

fn handle_route_trunks_batch(request: RouteTrunksBatchRequest) -> Value {
    let Some(geometry) = get_query_geometry(&request.cache_key) else {
        return error_response(
            STATUS_GEOMETRY,
            "native geometry is not prepared for route_trunks_batch",
        );
    };
    let results = trunk_router::route_trunks_batch_par(&geometry, &request.requests);
    json!({ "status": STATUS_OK, "results": results })
}

fn handle_validate_and_cull_orphans(request: ValidateAndCullOrphansRequest) -> Value {
    let Some(geometry) = fetch_geometry_for_session(request.session_id) else {
        return geometry_unavailable(request.session_id);
    };
    let session_arc = {
        let sessions = SESSIONS.lock().unwrap();
        sessions.get(&request.session_id).cloned()
    };
    let Some(session_arc) = session_arc else {
        return status_for_missing_session("validate_and_cull_orphans");
    };
    let mut session = session_arc.lock().unwrap();
    session.last_used = next_clock();
    let model_id = request.model_id.clone().or_else(|| Some(session.model_id.clone()));
    let (orphans, delta_ops) = resize_ops::run_validate_and_cull_orphans(
        &mut session,
        &geometry,
        request.preserve_manual,
        model_id.as_deref(),
        request.dry_run,
    );
    json!({
        "status": STATUS_OK,
        "version": session.version,
        "orphans": orphans,
        "delta": {
            "version": session.version,
            "ops": delta_ops,
        },
    })
}

fn handle_deduplicate_candidates(request: DeduplicateCandidatesRequest) -> Value {
    let geometry = request
        .cache_key
        .as_deref()
        .map(get_query_geometry)
        .unwrap_or(None);
    if request.cache_key.is_some() && geometry.is_none() {
        return error_response(
            STATUS_GEOMETRY,
            "native geometry is not prepared for deduplicate_candidates",
        );
    }
    let result =
        candidate_ops::deduplicate_candidates(geometry.as_deref(), &request.candidates, &request.settings);
    json!({ "status": STATUS_OK, "result": result })
}

fn handle_generate_candidates(mut request: GenerateCandidatesRequest) -> Value {
    let decode_island = |island: &mut candidate_ops::CandidateIslandDto| -> bool {
        island
            .contact_voxels
            .as_mut()
            .is_none_or(|vox| vox.decode_base64_payload())
    };
    for island in &mut request.islands {
        if !decode_island(island) {
            return error_response(
                STATUS_BAD_REQUEST,
                "invalid base64 footprint in generate_candidates",
            );
        }
    }
    for island in &mut request.settings.micro_attractors {
        if !decode_island(island) {
            return error_response(
                STATUS_BAD_REQUEST,
                "invalid base64 micro-attractor footprint in generate_candidates",
            );
        }
    }
    let geometry = request
        .cache_key
        .as_deref()
        .map(get_query_geometry)
        .unwrap_or(None);
    if request.cache_key.is_some() && geometry.is_none() {
        return error_response(
            STATUS_GEOMETRY,
            "native geometry is not prepared for generate_candidates",
        );
    }
    let result =
        candidate_ops::generate_candidates(geometry.as_deref(), &request.islands, &request.settings);
    json!({ "status": STATUS_OK, "result": result })
}

fn handle_filter_supported_candidates(request: FilterSupportedCandidatesRequest) -> Value {
    let geometry = request
        .cache_key
        .as_deref()
        .map(get_query_geometry)
        .unwrap_or(None);
    if request.cache_key.is_some() && geometry.is_none() {
        return error_response(
            STATUS_GEOMETRY,
            "native geometry is not prepared for filter_supported_candidates",
        );
    }
    let result = candidate_ops::filter_already_supported(
        geometry.as_deref(),
        &request.candidates,
        &request.existing_tips,
    );
    json!({ "status": STATUS_OK, "result": result })
}

fn handle_check_trunk_blocked(request: CheckTrunkBlockedRequest) -> Value {
    let Some(geometry) = get_query_geometry(&request.cache_key) else {
        return error_response(
            STATUS_GEOMETRY,
            "native geometry is not prepared for check_trunk_blocked",
        );
    };
    let mut max_diameter = request.shaft_diameter_mm;
    for segment in &request.segments {
        if let Some(diameter) = segment.diameter {
            max_diameter = max_diameter.max(diameter);
        }
    }
    let radius = max_diameter / 2.0 + request.clearance_mm.unwrap_or(0.15);
    let blocked = request
        .segments
        .iter()
        .any(|segment| geometry::is_shaft_blocked(&geometry, segment.start, segment.end, radius));
    json!({ "status": STATUS_OK, "result": { "blocked": blocked } })
}

fn handle_check_cone_frustum(request: CheckConeFrustumRequest) -> Value {
    let Some(geometry) = get_query_geometry(&request.cache_key) else {
        return error_response(
            STATUS_GEOMETRY,
            "native geometry is not prepared for check_cone_frustum",
        );
    };
    let clear = geometry::is_cone_sweep_frustum_clear(
        &geometry,
        request.start,
        request.end,
        request.start_radius_mm,
        request.end_radius_mm,
    );
    json!({ "status": STATUS_OK, "result": { "clear": clear } })
}

fn handle_check_surface_contact(request: CheckSurfaceContactRequest) -> Value {
    let Some(geometry) = get_query_geometry(&request.cache_key) else {
        return error_response(
            STATUS_GEOMETRY,
            "native geometry is not prepared for check_surface_contact",
        );
    };
    let valid = geometry::is_surface_contact_valid(&geometry, request.pos, request.normal);
    json!({ "status": STATUS_OK, "result": { "valid": valid } })
}

fn handle_build_leaf(request: BuildLeafRequest) -> Value {
    let Some(geometry) = get_query_geometry(&request.cache_key) else {
        return error_response(
            STATUS_GEOMETRY,
            "native geometry is not prepared for build_leaf",
        );
    };
    let mut settings = settings::SessionSettings::default();
    settings.tip_contact_diameter_mm = request.settings_tip_contact_diameter_mm;
    settings.tip_length_mm = request.settings_tip_length_mm;
    settings.tip_penetration_mm = request.settings_tip_penetration_mm;
    let parent_knot = protocol::KnotEntity {
        id: request.parent_knot.id,
        parent_shaft_id: String::new(),
        t: None,
        pos: request.parent_knot.pos,
        diameter: None,
    };
    let surface_normal = if request.orbit_cap_anchor_toward_parent {
        request.cap_anchor.as_ref().map_or(request.surface_normal, |cap| {
            geometry::orbit_leaf_cap_anchor_toward_knot(
                request.tip_pos,
                parent_knot.pos,
                cap,
                45.0_f64.to_radians(),
            )
        })
    } else {
        request.surface_normal
    };
    let leaf = fan::build_leaf_data(
        &geometry,
        &settings,
        request.tip_pos,
        surface_normal,
        &request.model_id,
        &parent_knot,
        request.host_diameter_mm,
        request.tip_contact_diameter_mm,
        request.tip_length_mm,
        request.tip_penetration_mm,
        request.cap_anchor.as_ref(),
    );
    json!({ "status": STATUS_OK, "result": { "leaf": leaf } })
}

fn handle_extract_leaf_cap_anchor(request: ExtractLeafCapAnchorRequest) -> Value {
    let Some(geometry) = get_query_geometry(&request.cache_key) else {
        return error_response(
            STATUS_GEOMETRY,
            "native geometry is not prepared for extract_leaf_cap_anchor",
        );
    };
    let anchor = geometry::extract_leaf_cap_anchor_at(
        &geometry,
        request.tip_pos,
        request.normal,
        request.contact_radius_mm,
        request.leaf_rim_slack_deg,
    );
    json!({ "status": STATUS_OK, "result": { "anchor": anchor } })
}

fn handle_build_branch(request: BuildBranchRequest) -> Value {
    let Some(geometry) = get_query_geometry(&request.cache_key) else {
        return error_response(
            STATUS_GEOMETRY,
            "native geometry is not prepared for build_branch",
        );
    };
    let mut settings = settings::SessionSettings::default();
    settings.tip_contact_diameter_mm = request.settings_tip_contact_diameter_mm;
    settings.tip_body_diameter_mm = request.settings_tip_body_diameter_mm;
    settings.tip_length_mm = request.settings_tip_length_mm;
    settings.tip_penetration_mm = request.settings_tip_penetration_mm;
    settings.tip_cone_angle_mode = request.settings_tip_cone_angle_mode;
    settings.tip_adaptive_cone_angle_offset_deg = request.settings_tip_adaptive_cone_angle_offset_deg;
    let parent_knot = protocol::KnotEntity {
        id: request.parent_knot.id,
        parent_shaft_id: String::new(),
        t: None,
        pos: request.parent_knot.pos,
        diameter: None,
    };
    let precomputed = request.precomputed.map(|placement| geometry::BranchConePlacementResult {
        cone: placement.cone,
        socket_pos: placement.socket_pos,
        rerouted: placement.rerouted,
        blocked: placement.blocked,
    });
    let (branch, blocked) = fan::build_branch_for_op(
        &geometry,
        &settings,
        request.tip_pos,
        request.tip_normal,
        &request.model_id,
        parent_knot,
        request.shaft_diameter_mm,
        request.tip_contact_diameter_mm,
        request.tip_length_mm,
        request.tip_penetration_mm,
        request.tip_profile,
        request.manual,
        precomputed,
    );
    json!({ "status": STATUS_OK, "result": { "branch": branch, "blocked": blocked } })
}

fn handle_compute_thin_wall_probe(request: ComputeThinWallProbeRequest) -> Value {
    let Some(geometry) = get_query_geometry(&request.cache_key) else {
        return error_response(
            STATUS_GEOMETRY,
            "native geometry is not prepared for compute_thin_wall_probe",
        );
    };
    let value = geometry::compute_thin_wall_max_safe_penetration_mm(
        &geometry,
        request.pos,
        request.normal,
        request.max_probe_mm,
    );
    json!({ "status": STATUS_OK, "result": { "value": value } })
}

fn handle_check_unresolved_tip(request: CheckUnresolvedTipRequest) -> Value {
    let Some(geometry) = get_query_geometry(&request.cache_key) else {
        return error_response(
            STATUS_GEOMETRY,
            "native geometry is not prepared for check_unresolved_tip",
        );
    };
    let inside = geometry::is_unresolved_tip_inside_mesh(&geometry, request.pos, request.is_minima);
    json!({ "status": STATUS_OK, "result": { "inside": inside } })
}

fn handle_check_contact_blocked(request: CheckContactBlockedRequest) -> Value {
    let Some(geometry) = get_query_geometry(&request.cache_key) else {
        return error_response(
            STATUS_GEOMETRY,
            "native geometry is not prepared for check_contact_blocked",
        );
    };
    let mut settings = settings::SessionSettings::default();
    settings.blocked_triangle_indices = request.blocked_triangle_indices;
    let blocked = geometry::is_support_blocked_contact_point(
        &geometry,
        &settings,
        request.pos,
        request.known_face_index,
    );
    json!({ "status": STATUS_OK, "result": { "blocked": blocked } })
}

fn handle_try_build_grid_leaf(request: TryBuildGridLeafRequest) -> Value {
    let Some(geometry) = get_query_geometry(&request.cache_key) else {
        return error_response(
            STATUS_GEOMETRY,
            "native geometry is not prepared for try_build_grid_leaf",
        );
    };
    let dx = request.tip_pos.x - request.knot_pos.x;
    let dy = request.tip_pos.y - request.knot_pos.y;
    let dz = request.tip_pos.z - request.knot_pos.z;
    let span_sq = dx * dx + dy * dy + dz * dz;
    let span = span_sq.sqrt();
    if request.knot_pos.z > request.tip_pos.z + 0.0001 || span > 2.5 {
        return json!({ "status": STATUS_OK, "result": { "leaf": null } });
    }
    let angle_from_up = if span_sq < 0.000001 {
        0.0
    } else {
        (dz / span).clamp(-1.0, 1.0).acos().to_degrees()
    };
    if angle_from_up > request.max_angle_deg {
        return json!({ "status": STATUS_OK, "result": { "leaf": null } });
    }
    let mut settings = settings::SessionSettings::default();
    settings.tip_contact_diameter_mm = request.settings_tip_contact_diameter_mm;
    settings.tip_length_mm = request.settings_tip_length_mm;
    settings.tip_penetration_mm = request.settings_tip_penetration_mm;
    let parent_knot = protocol::KnotEntity {
        id: request.knot_id,
        parent_shaft_id: String::new(),
        t: None,
        pos: request.knot_pos,
        diameter: request.knot_diameter,
    };
    let host_diameter = 0.001_f64.max(
        request
            .knot_diameter
            .unwrap_or(request.shaft_diameter_mm + 0.1)
            - 0.1,
    );
    let surface_normal = request.cap_anchor.as_ref().map_or(request.tip_normal, |cap| {
        geometry::orbit_leaf_cap_anchor_toward_knot(
            request.tip_pos,
            request.knot_pos,
            cap,
            45.0_f64.to_radians(),
        )
    });
    let leaf = fan::build_leaf_data(
        &geometry,
        &settings,
        request.tip_pos,
        surface_normal,
        &request.model_id,
        &parent_knot,
        host_diameter,
        request.tip_contact_diameter_mm,
        None,
        None,
        request.cap_anchor.as_ref(),
    );
    if geometry::is_contact_cone_frustum_clear_on_mesh(&geometry, &leaf.contact_cone, None)
        == Some(false)
    {
        return json!({ "status": STATUS_OK, "result": { "leaf": null } });
    }
    json!({ "status": STATUS_OK, "result": { "leaf": leaf } })
}

fn handle_generate_grid_candidates(mut request: GenerateGridCandidatesRequest) -> Value {
    let decode_island = |island: &mut candidate_ops::CandidateIslandDto| -> bool {
        island
            .contact_voxels
            .as_mut()
            .is_none_or(|vox| vox.decode_base64_payload())
    };
    for island in &mut request.islands {
        if !decode_island(island) {
            return error_response(
                STATUS_BAD_REQUEST,
                "invalid base64 footprint in generate_grid_candidates",
            );
        }
    }
    for island in &mut request.settings.micro_attractors {
        if !decode_island(island) {
            return error_response(
                STATUS_BAD_REQUEST,
                "invalid base64 micro-attractor footprint in generate_grid_candidates",
            );
        }
    }
    for island in &mut request.settings.pinned_islands {
        if !decode_island(island) {
            return error_response(
                STATUS_BAD_REQUEST,
                "invalid base64 pinned-island footprint in generate_grid_candidates",
            );
        }
    }
    let Some(geometry) = get_query_geometry(&request.cache_key) else {
        return error_response(
            STATUS_GEOMETRY,
            "native geometry is not prepared for generate_grid_candidates",
        );
    };
    let result = grid_candidates::generate_grid_candidates(
        Some(&geometry),
        &request.islands,
        &request.settings,
    );
    json!({ "status": STATUS_OK, "result": result })
}

fn handle_build_trunk(request: BuildTrunkRequest) -> Value {
    let Some(geometry) = get_query_geometry(&request.cache_key) else {
        return error_response(
            STATUS_GEOMETRY,
            "native geometry is not prepared for build_trunk",
        );
    };
    let result = trunk_builder::build_trunk(&geometry, &request.request);
    json!({ "status": STATUS_OK, "result": result })
}

fn handle_build_auto_braced_snapshot(request: BuildAutoBracedSnapshotRequest) -> Value {
    let Some(geometry) = fetch_geometry_for_session(request.session_id) else {
        return geometry_unavailable(request.session_id);
    };
    let outcome = locked_session_mut("build_auto_braced_snapshot", request.session_id, |session| {
        let out = auto_brace::run_build_auto_braced_snapshot(
            session,
            &request.settings,
            &request.options,
            &geometry,
        );
        json!({
            "status": STATUS_OK,
            "version": out.delta.version,
            "generatedBraceCount": out.generated_brace_count,
            "removedBraceCount": out.removed_brace_count,
            "skippedSupportCount": out.skipped_support_count,
            "changed": out.changed,
            "autoBraceStatus": out.status,
            "delta": out.delta,
        })
    });
    match outcome {
        Ok(json) => json,
        Err(response) => response,
    }
}

fn handle_add_stress_braces(request: AddStressBracesRequest) -> Value {
    let Some(geometry) = fetch_geometry_for_session(request.session_id) else {
        return geometry_unavailable(request.session_id);
    };
    let outcome = locked_session_mut("add_stress_braces", request.session_id, |session| {
        let out = auto_brace::run_add_stress_braces(session, &request.options, &geometry);
        let mut reasons = serde_json::Map::new();
        for (key, value) in out.reasons {
            reasons.insert(key, json!(value));
        }
        json!({
            "status": STATUS_OK,
            "version": out.delta.version,
            "added": out.added,
            "skipped": out.skipped,
            "changed": out.changed,
            "reasons": reasons,
            "bracedEntityIds": out.braced_entity_ids,
            "delta": out.delta,
        })
    });
    match outcome {
        Ok(json) => json,
        Err(response) => response,
    }
}

fn handle_check_host_shafts_blocked(request: CheckHostShaftsBlockedRequest) -> Value {
    let Some(geometry) = fetch_geometry_for_session(request.session_id) else {
        return geometry_unavailable(request.session_id);
    };
    let session_arc = {
        let sessions = SESSIONS.lock().unwrap();
        sessions.get(&request.session_id).cloned()
    };
    let Some(session_arc) = session_arc else {
        return status_for_missing_session("check_host_shafts_blocked");
    };
    let mut session = session_arc.lock().unwrap();
    session.last_used = next_clock();
    let blocked_ids =
        resize_ops::run_check_host_shafts_blocked(&session, &geometry, &request.trunk_ids);
    json!({
        "status": STATUS_OK,
        "blockedIds": blocked_ids,
    })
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

    /// Apply a sync batch in place: validates all ops first so errors leave
    /// the session untouched, while preserving warm incremental spatial caches.
    fn apply_sync_ops(&mut self, ops: &[DeltaOpDto]) -> Result<(), Value> {
        self.draft
            .validate_and_apply_sync_ops(ops, &mut self.tip_index, &self.settings)
            .map_err(|message| error_response(STATUS_BAD_REQUEST, &message))
    }
}

/// Convenience entry used by integration tests and the Tauri command.
pub fn session_count() -> usize {
    SESSIONS.lock().unwrap().len()
}
