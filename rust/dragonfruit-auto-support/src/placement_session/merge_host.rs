//! Native port of `findMergeHost`'s candidate selection and scoring from
//! `src/supports/autoSupport/autoPlace.ts`.
//!
//! Two ops share this file:
//!
//! - `find_merge_host` is the original stateless scoring pass. The JS planner
//!   builds its spatial index, runs the 3x3 cell query, deduplicates, filters
//!   by model/origin, sorts by `seq`, and hands the ordered candidates here:
//!
//!   ```text
//!   request  { op: "find_merge_host",
//!              tipPos: {x,y,z} | [x,y,z],
//!              modelId: string,
//!              reachMm: number,
//!              loadWeight: number,
//!              candidates: [{ hostTypeId, hostId, tipPos?: {x,y,z} | null,
//!                             jointPositions: [{x,y,z}], maxSpanMm: number }] }
//!   response { status: 0,
//!              result: { host: null | { hostTypeId, hostId, tipPos: {x,y,z} } } }
//!   ```
//!
//! - `find_merge_host_full` owns the whole query (spatial index, 3x3 cells,
//!   dedupe, model/origin filter, `seq` order, span bias and scoring) over a
//!   placement session's mirrored draft:
//!
//!   ```text
//!   request  { op: "find_merge_host_full",
//!              sessionId: number,
//!              expectedVersion: number,
//!              tipPos: {x,y,z} | [x,y,z],
//!              modelId: string,
//!              reachMm: number,
//!              loadWeight: number }
//!   response { status: 0,
//!              result: { host: null | { hostTypeId, hostId, tipPos: {x,y,z} } } }
//!   ```
//!
//!   `expectedVersion` must equal the session's synced draft version; a stale
//!   caller gets `status: 1` (the JS fallback's precondition check). The native
//!   index is rebuilt lazily when the session draft revision changes and is
//!   cached per draft id/revision/cell size.
//!
//! `modelId` is accepted by `find_merge_host` for protocol symmetry and ignored:
//! the JS side has already filtered candidates by model and excluded
//! stump-origin entities. Candidate order is significant and must be the JS
//! `seq`-sorted order; the first candidate (and within it, the tip before its
//! joints) wins exact score ties, matching the JS strict `score < bestScore`
//! updates.
//!
//! Registration in `placement_session/mod.rs`:
//! 1. `mod merge_host;` is already declared.
//! 2. add the dispatch arm under `handle_request`:
//!    ```ignore
//!    "find_merge_host_full" => {
//!        match parse_request::<merge_host::FindMergeHostFullRequest>(&value) {
//!            Ok(request) => {
//!                let session_id = request.session_id;
//!                match locked_session_mut("find_merge_host_full", session_id, |session| {
//!                    merge_host::handle_find_merge_host_full(session, request)
//!                }) {
//!                    Ok(response) => response,
//!                    Err(response) => response,
//!                }
//!            }
//!            Err(error) => error_response(STATUS_BAD_REQUEST, &error),
//!        }
//!    }
//!    ```
//!    The `find_merge_host` arm already exists and is unchanged.

use std::collections::{HashMap, HashSet};
use std::sync::{LazyLock, Mutex};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::draft::{NativeDraft, NEAR_PLATE_ORIGIN};
use super::protocol::{Vec3, STATUS_SESSION};
use super::Session;
use crate::placement_session::STATUS_OK;

/// `GRID_HOST_TYPES` currently has a single member (`trunk`, the only type
/// with `canBeGridHost`), and the JS merge-host index walks its collection in
/// registry order.
const GRID_HOST_TYPE_ID: &str = "trunk";
const MIN_MERGE_HOST_CELL_MM: f64 = 0.5;
const MAX_CACHED_DRAFTS: usize = 32;

/// One prefiltered merge-host candidate in ascending JS `seq` order.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeHostCandidateDto {
    pub host_type_id: String,
    pub host_id: String,
    #[serde(default)]
    pub tip_pos: Option<Vec3>,
    #[serde(default)]
    pub joint_positions: Vec<Vec3>,
    #[serde(default)]
    pub max_span_mm: f64,
}

/// Request for the stateless `find_merge_host` op.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FindMergeHostRequest {
    pub tip_pos: Vec3,
    /// Carried by the JS client for symmetry; candidates are already filtered.
    #[serde(default)]
    #[allow(dead_code)]
    pub model_id: Option<String>,
    pub reach_mm: f64,
    pub load_weight: f64,
    #[serde(default)]
    pub candidates: Vec<MergeHostCandidateDto>,
}

/// Request for the session-backed `find_merge_host_full` op.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FindMergeHostFullRequest {
    pub session_id: u32,
    pub tip_pos: Vec3,
    pub model_id: String,
    pub reach_mm: f64,
    pub load_weight: f64,
    /// JS draft version the caller synced to the session before querying.
    pub expected_version: u64,
}

/// Winning host attachment returned to JS.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MergeHostMatchDto {
    pub host_type_id: String,
    pub host_id: String,
    pub tip_pos: Vec3,
}

/// One indexed merge host, mirroring `MergeHostEntry` in `autoPlace.ts`.
#[derive(Clone, Debug)]
struct MergeHostIndexEntry {
    #[allow(dead_code)]
    seq: usize,
    host_type_id: &'static str,
    host_id: String,
    model_id: Option<String>,
    origin: Option<String>,
    tip_pos: Option<Vec3>,
    joint_positions: Vec<Vec3>,
}

#[derive(Debug, Default)]
struct MergeHostIndex {
    entries: Vec<MergeHostIndexEntry>,
    cells: HashMap<(i64, i64), Vec<usize>>,
    max_span_by_host_id: HashMap<String, f64>,
}

struct CachedMergeHostIndex {
    revision: u64,
    cell_mm_bits: u64,
    index: MergeHostIndex,
}

static MERGE_HOST_INDEX_CACHE: LazyLock<Mutex<HashMap<u64, CachedMergeHostIndex>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn merge_host_cell_mm(reach_mm: f64) -> f64 {
    if reach_mm > MIN_MERGE_HOST_CELL_MM {
        reach_mm
    } else {
        MIN_MERGE_HOST_CELL_MM
    }
}

fn merge_host_cell_key(point: Vec3, cell_mm: f64) -> (i64, i64) {
    (
        (point.x / cell_mm).floor() as i64,
        (point.y / cell_mm).floor() as i64,
    )
}

fn insert_merge_host_into_cells(
    cells: &mut HashMap<(i64, i64), Vec<usize>>,
    seq: usize,
    entry: &MergeHostIndexEntry,
    cell_mm: f64,
) {
    let mut seen = HashSet::new();
    let mut insert_point = |point: Vec3| {
        let key = merge_host_cell_key(point, cell_mm);
        if seen.insert(key) {
            cells.entry(key).or_default().push(seq);
        }
    };
    if let Some(tip) = entry.tip_pos {
        insert_point(tip);
    }
    for joint in &entry.joint_positions {
        insert_point(*joint);
    }
}

/// Builds the native mirror of `buildMergeHostIndex` from `NativeDraft`.
fn build_merge_host_index(draft: &NativeDraft, cell_mm: f64) -> MergeHostIndex {
    let mut entries: Vec<MergeHostIndexEntry> = Vec::new();
    let mut cells: HashMap<(i64, i64), Vec<usize>> = HashMap::new();
    let mut parent_host_by_segment_id: HashMap<String, String> = HashMap::new();
    let mut parent_host_by_knot_id: HashMap<String, String> = HashMap::new();
    let mut max_span_by_host_id: HashMap<String, f64> = HashMap::new();
    let mut knot_pos_by_id: HashMap<String, Vec3> = HashMap::new();

    for (host_id, entity) in draft.trunks.iter() {
        let mut joint_positions = Vec::new();
        parent_host_by_segment_id.insert(host_id.to_string(), host_id.to_string());
        for seg in &entity.segments {
            if !seg.id.is_empty() {
                parent_host_by_segment_id.insert(seg.id.clone(), host_id.to_string());
            }
            let joint_pos = seg
                .bottom_joint
                .as_ref()
                .map(|joint| joint.pos)
                .or_else(|| seg.top_joint.as_ref().map(|joint| joint.pos));
            if let Some(pos) = joint_pos {
                joint_positions.push(pos);
            }
        }
        let entry = MergeHostIndexEntry {
            seq: entries.len(),
            host_type_id: GRID_HOST_TYPE_ID,
            host_id: host_id.to_string(),
            model_id: entity.model_id.clone(),
            origin: entity.origin.clone(),
            tip_pos: entity.contact_cone.as_ref().map(|cone| cone.pos),
            joint_positions,
        };
        if entry.origin.as_deref() != Some(NEAR_PLATE_ORIGIN) {
            insert_merge_host_into_cells(&mut cells, entry.seq, &entry, cell_mm);
        }
        entries.push(entry);
    }

    for knot in draft.knots.values() {
        knot_pos_by_id.insert(knot.id.clone(), knot.pos);
        if let Some(host_id) = parent_host_by_segment_id.get(&knot.parent_shaft_id) {
            parent_host_by_knot_id.insert(knot.id.clone(), host_id.clone());
        }
    }

    // SHAFT_HOSTED_MEMBER_TYPES order is leaf, branch.
    for leaf in draft.leaves.values() {
        let knot_id = leaf.parent_knot_id.as_str();
        if knot_id.is_empty() {
            continue;
        }
        let Some(host_id) = parent_host_by_knot_id.get(knot_id) else {
            continue;
        };
        let Some(knot_pos) = knot_pos_by_id.get(knot_id) else {
            continue;
        };
        let span = (leaf.contact_cone.pos - *knot_pos).hypot();
        let prev = max_span_by_host_id.get(host_id).copied().unwrap_or(0.0);
        if span > prev {
            max_span_by_host_id.insert(host_id.clone(), span);
        }
    }
    for branch in draft.branches.values() {
        let Some(knot_id) = branch.parent_knot_id.as_deref() else {
            continue;
        };
        if knot_id.is_empty() {
            continue;
        }
        let Some(tip) = branch.contact_cone.as_ref().map(|cone| cone.pos) else {
            continue;
        };
        let Some(host_id) = parent_host_by_knot_id.get(knot_id) else {
            continue;
        };
        let Some(knot_pos) = knot_pos_by_id.get(knot_id) else {
            continue;
        };
        let span = (tip - *knot_pos).hypot();
        let prev = max_span_by_host_id.get(host_id).copied().unwrap_or(0.0);
        if span > prev {
            max_span_by_host_id.insert(host_id.clone(), span);
        }
    }

    MergeHostIndex {
        entries,
        cells,
        max_span_by_host_id,
    }
}

fn with_merge_host_index<R>(
    draft: &NativeDraft,
    cell_mm: f64,
    f: impl FnOnce(&MergeHostIndex) -> R,
) -> R {
    let draft_id = draft.draft_id();
    let revision = draft.revision();
    let cell_mm_bits = cell_mm.to_bits();
    {
        let cache = MERGE_HOST_INDEX_CACHE.lock().unwrap();
        if let Some(cached) = cache.get(&draft_id) {
            if cached.revision == revision && cached.cell_mm_bits == cell_mm_bits {
                return f(&cached.index);
            }
        }
    }
    let index = build_merge_host_index(draft, cell_mm);
    let mut cache = MERGE_HOST_INDEX_CACHE.lock().unwrap();
    if cache.len() >= MAX_CACHED_DRAFTS && !cache.contains_key(&draft_id) {
        if let Some(key) = cache.keys().next().copied() {
            cache.remove(&key);
        }
    }
    cache.insert(
        draft_id,
        CachedMergeHostIndex {
            revision,
            cell_mm_bits,
            index,
        },
    );
    f(&cache[&draft_id].index)
}

struct MergeHostCandidateRef<'a> {
    host_type_id: &'a str,
    host_id: &'a str,
    tip_pos: Option<Vec3>,
    joint_positions: &'a [Vec3],
    max_span_mm: f64,
}

fn score_merge_host_candidates<'a>(
    tip_pos: Vec3,
    reach_mm: f64,
    load_weight: f64,
    candidates: impl IntoIterator<Item = MergeHostCandidateRef<'a>>,
) -> Option<MergeHostMatchDto> {
    let reach2 = reach_mm * reach_mm;
    let mut best: Option<MergeHostMatchDto> = None;
    let mut best_score = f64::INFINITY;

    for candidate in candidates {
        let load_bias = load_weight * candidate.max_span_mm;

        if let Some(tip) = candidate.tip_pos {
            let dx = tip_pos.x - tip.x;
            let dy = tip_pos.y - tip.y;
            if dx * dx + dy * dy <= reach2 {
                let dz = tip_pos.z - tip.z;
                let score = (dx * dx + dy * dy + dz * dz).sqrt() + load_bias;
                if score < best_score {
                    best_score = score;
                    best = Some(MergeHostMatchDto {
                        host_type_id: candidate.host_type_id.to_string(),
                        host_id: candidate.host_id.to_string(),
                        tip_pos: tip,
                    });
                }
            }
        }

        for joint in candidate.joint_positions {
            let dx = tip_pos.x - joint.x;
            let dy = tip_pos.y - joint.y;
            if dx * dx + dy * dy > reach2 {
                continue;
            }
            let dz = tip_pos.z - joint.z;
            let adjusted_d2 = (dx * dx + dy * dy + dz * dz) * 0.9;
            let score = adjusted_d2.sqrt() + load_bias;
            if score < best_score {
                best_score = score;
                best = Some(MergeHostMatchDto {
                    host_type_id: candidate.host_type_id.to_string(),
                    host_id: candidate.host_id.to_string(),
                    tip_pos: *joint,
                });
            }
        }
    }

    best
}

fn query_merge_host_index(
    index: &MergeHostIndex,
    tip_pos: Vec3,
    model_id: &str,
    reach_mm: f64,
    load_weight: f64,
    cell_mm: f64,
) -> Option<MergeHostMatchDto> {
    let (cx, cy) = merge_host_cell_key(tip_pos, cell_mm);
    let mut candidate_seqs: Vec<usize> = Vec::new();
    for dx in -1..=1 {
        for dy in -1..=1 {
            let Some(bucket) = index.cells.get(&(cx + dx, cy + dy)) else {
                continue;
            };
            for &seq in bucket {
                let entry = &index.entries[seq];
                if entry.model_id.as_deref() != Some(model_id) {
                    continue;
                }
                if entry.origin.as_deref() == Some(NEAR_PLATE_ORIGIN) {
                    continue;
                }
                candidate_seqs.push(seq);
            }
        }
    }
    if candidate_seqs.is_empty() {
        return None;
    }
    if candidate_seqs.len() > 1 {
        candidate_seqs.sort_unstable();
        candidate_seqs.dedup();
    }

    score_merge_host_candidates(
        tip_pos,
        reach_mm,
        load_weight,
        candidate_seqs.into_iter().map(|seq| {
            let entry = &index.entries[seq];
            MergeHostCandidateRef {
                host_type_id: entry.host_type_id,
                host_id: &entry.host_id,
                tip_pos: entry.tip_pos,
                joint_positions: &entry.joint_positions,
                max_span_mm: index
                    .max_span_by_host_id
                    .get(&entry.host_id)
                    .copied()
                    .unwrap_or(0.0),
            }
        }),
    )
}

/// Port of the complete `findMergeHost` query against a synced session draft.
pub fn find_merge_host_in_draft(
    draft: &NativeDraft,
    tip_pos: Vec3,
    model_id: &str,
    reach_mm: f64,
    load_weight: f64,
) -> Option<MergeHostMatchDto> {
    let cell_mm = merge_host_cell_mm(reach_mm);
    with_merge_host_index(draft, cell_mm, |index| {
        query_merge_host_index(index, tip_pos, model_id, reach_mm, load_weight, cell_mm)
    })
}

/// Handler for `find_merge_host_full`. The session lock is held by the caller.
///
/// `session.version` is the version the last sync/reset landed on; a request
/// carrying another `expected_version` gets `STATUS_SESSION` so the JS side
/// keeps its own merge-host index path instead of trusting a stale mirror.
pub fn handle_find_merge_host_full(session: &Session, request: FindMergeHostFullRequest) -> Value {
    if session.version != request.expected_version {
        return json!({
            "status": STATUS_SESSION,
            "error": format!(
                "draft version mismatch: session={} expected={}",
                session.version, request.expected_version,
            ),
        });
    }
    let host = find_merge_host_in_draft(
        &session.draft,
        request.tip_pos,
        &request.model_id,
        request.reach_mm,
        request.load_weight,
    );
    json!({ "status": STATUS_OK, "result": { "host": host } })
}

/// Port of the JS scoring loop in `findMergeHost`.
///
/// Mirrors the JS arithmetic and ordering exactly:
/// - a host tip is eligible when `dx^2 + dy^2 <= reachMm^2`;
///   `score = sqrt(dx^2 + dy^2 + dz^2) + loadWeight * maxSpanMm`
/// - each joint is eligible under the same XY gate with the distance biased by
///   `0.9`: `adjustedD2 = (dx^2 + dy^2 + dz^2) * 0.9`;
///   `score = sqrt(adjustedD2) + loadWeight * maxSpanMm`
/// - a candidate only replaces the current best on a strict `<`, so earlier
///   candidates and (within a candidate) the tip win exact ties.
pub fn find_merge_host(request: &FindMergeHostRequest) -> Option<MergeHostMatchDto> {
    score_merge_host_candidates(
        request.tip_pos,
        request.reach_mm,
        request.load_weight,
        request.candidates.iter().map(|candidate| MergeHostCandidateRef {
            host_type_id: &candidate.host_type_id,
            host_id: &candidate.host_id,
            tip_pos: candidate.tip_pos,
            joint_positions: &candidate.joint_positions,
            max_span_mm: candidate.max_span_mm,
        }),
    )
}

pub(crate) fn handle_find_merge_host(request: FindMergeHostRequest) -> Value {
    let host = find_merge_host(&request);
    json!({ "status": STATUS_OK, "result": { "host": host } })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v(x: f64, y: f64, z: f64) -> Vec3 {
        Vec3::new(x, y, z)
    }

    fn candidate(
        host_id: &str,
        tip_pos: Option<Vec3>,
        joint_positions: Vec<Vec3>,
        max_span_mm: f64,
    ) -> MergeHostCandidateDto {
        MergeHostCandidateDto {
            host_type_id: "trunk".to_string(),
            host_id: host_id.to_string(),
            tip_pos,
            joint_positions,
            max_span_mm,
        }
    }

    fn request(
        tip_pos: Vec3,
        reach_mm: f64,
        load_weight: f64,
        candidates: Vec<MergeHostCandidateDto>,
    ) -> FindMergeHostRequest {
        FindMergeHostRequest {
            tip_pos,
            model_id: Some("m".to_string()),
            reach_mm,
            load_weight,
            candidates,
        }
    }

    #[test]
    fn picks_tip_with_load_weight_penalty() {
        let req = request(
            v(0.0, 0.0, 0.0),
            4.0,
            0.5,
            vec![
                // score = 1.0 + 0.5 * 10 = 6.0
                candidate("heavy", Some(v(0.0, 0.0, 1.0)), vec![], 10.0),
                // score = 2.0
                candidate("light", Some(v(0.0, 0.0, 2.0)), vec![], 0.0),
                // XY gate rejects this despite a competitive distance.
                candidate("outside", Some(v(4.0001, 0.0, 0.0)), vec![], 0.0),
            ],
        );
        let host = find_merge_host(&req).expect("host");
        assert_eq!(host.host_id, "light");
        assert_eq!(host.host_type_id, "trunk");
        assert_eq!(host.tip_pos, v(0.0, 0.0, 2.0));
    }

    #[test]
    fn joint_distance_is_scaled_by_ninety_percent() {
        let req = request(
            v(0.0, 0.0, 0.0),
            4.0,
            0.0,
            vec![candidate(
                "h",
                Some(v(0.0, 0.0, 3.0)),
                vec![v(0.0, 0.0, 2.9)],
                0.0,
            )],
        );
        let host = find_merge_host(&req).expect("host");
        assert_eq!(host.tip_pos, v(0.0, 0.0, 2.9));
    }

    #[test]
    fn joint_outside_xy_reach_is_ignored_and_tip_wins() {
        let req = request(
            v(0.0, 0.0, 0.0),
            4.0,
            0.0,
            vec![candidate(
                "h",
                Some(v(0.0, 0.0, 3.0)),
                vec![v(4.0001, 0.0, 0.0)],
                0.0,
            )],
        );
        let host = find_merge_host(&req).expect("host");
        assert_eq!(host.tip_pos, v(0.0, 0.0, 3.0));
    }

    #[test]
    fn first_candidate_wins_exact_score_tie() {
        let req = request(
            v(0.0, 0.0, 0.0),
            4.0,
            0.5,
            vec![
                candidate("first", Some(v(1.0, 0.0, 0.0)), vec![], 2.0),
                candidate("second", Some(v(1.0, 0.0, 0.0)), vec![], 2.0),
            ],
        );
        let host = find_merge_host(&req).expect("host");
        assert_eq!(host.host_id, "first");
    }

    #[test]
    fn no_candidate_within_reach_returns_none() {
        let req = request(
            v(0.0, 0.0, 0.0),
            4.0,
            0.5,
            vec![candidate(
                "h",
                Some(v(4.0001, 0.0, 0.0)),
                vec![v(0.0, 4.0001, 0.0)],
                0.0,
            )],
        );
        assert!(find_merge_host(&req).is_none());
    }

    #[test]
    fn empty_candidates_returns_none() {
        let req = request(v(0.0, 0.0, 0.0), 4.0, 0.5, vec![]);
        assert!(find_merge_host(&req).is_none());
    }

    fn draft_from_json(value: Value) -> NativeDraft {
        let snapshot: super::super::protocol::DraftSnapshotDto =
            serde_json::from_value(value).expect("snapshot");
        NativeDraft::from_snapshot(&snapshot)
    }

    fn query_draft(
        draft: &NativeDraft,
        tip: Vec3,
        model_id: &str,
        reach_mm: f64,
        load_weight: f64,
    ) -> Option<MergeHostMatchDto> {
        find_merge_host_in_draft(draft, tip, model_id, reach_mm, load_weight)
    }

    #[test]
    fn full_query_filters_model_origin_cells_and_uses_span_bias() {
        let draft = draft_from_json(json!({
            "hosts": {
                "trunk": [
                    {
                        "id": "island",
                        "modelId": "m",
                        "origin": "island",
                        "segments": [{
                            "id": "seg-island",
                            "diameter": 1.0,
                            "bottomJoint": { "id": "ib", "pos": { "x": 0.0, "y": 0.0, "z": 1.0 }, "diameter": 1.2 },
                            "topJoint": { "id": "it", "pos": { "x": 0.0, "y": 0.0, "z": 19.0 }, "diameter": 1.2 }
                        }],
                        "contactCone": { "pos": { "x": 0.0, "y": 0.0, "z": 19.0 } }
                    },
                    {
                        "id": "stump",
                        "modelId": "m",
                        "origin": "stump",
                        "segments": [{
                            "id": "seg-stump",
                            "diameter": 1.0,
                            "bottomJoint": { "id": "sb", "pos": { "x": 0.5, "y": 0.0, "z": 1.0 }, "diameter": 1.2 },
                            "topJoint": { "id": "st", "pos": { "x": 0.5, "y": 0.0, "z": 19.0 }, "diameter": 1.2 }
                        }],
                        "contactCone": { "pos": { "x": 0.5, "y": 0.0, "z": 19.0 } }
                    },
                    {
                        "id": "other-model",
                        "modelId": "other",
                        "origin": "island",
                        "segments": [{
                            "id": "seg-other-model",
                            "diameter": 1.0,
                            "bottomJoint": { "id": "ob", "pos": { "x": -0.5, "y": 0.0, "z": 1.0 }, "diameter": 1.2 },
                            "topJoint": { "id": "ot", "pos": { "x": -0.5, "y": 0.0, "z": 19.0 }, "diameter": 1.2 }
                        }],
                        "contactCone": { "pos": { "x": -0.5, "y": 0.0, "z": 19.0 } }
                    }
                ]
            },
            "knots": [
                { "id": "k1", "parentShaftId": "seg-island", "pos": { "x": 0.0, "y": 0.0, "z": 1.0 } }
            ],
            "leaves": [{
                "id": "l1",
                "modelId": "m",
                "parentKnotId": "k1",
                "contactCone": { "pos": { "x": 0.0, "y": 0.0, "z": 10.5 } }
            }]
        }));
        // Stump (0.5mm away) and other-model (-0.5mm away) would both beat
        // the island host on distance; the 9.5mm hosted leaf gives the island
        // host a 4.75mm load bias (0.5 * 9.5) on top of its 1mm tip distance.
        let host = query_draft(&draft, v(0.0, 0.0, 19.0), "m", 4.0, 0.5).expect("host");
        assert_eq!(host.host_id, "island");
        assert_eq!(host.host_type_id, "trunk");
        assert_eq!(host.tip_pos, v(0.0, 0.0, 19.0));
    }

    #[test]
    fn full_query_uses_three_by_three_cells_and_joint_bias() {
        let draft = draft_from_json(json!({
            "hosts": {
                "trunk": [
                    {
                        "id": "near",
                        "modelId": "m",
                        "origin": "island",
                        "segments": [{
                            "id": "seg-near",
                            "diameter": 1.0,
                            "bottomJoint": { "id": "nb", "pos": { "x": 3.9, "y": 0.0, "z": 1.0 }, "diameter": 1.2 },
                            "topJoint": { "id": "nt", "pos": { "x": 3.9, "y": 0.0, "z": 19.0 }, "diameter": 1.2 }
                        }],
                        "contactCone": { "pos": { "x": 3.9, "y": 0.0, "z": 19.0 } }
                    },
                    {
                        "id": "adjacent-cell",
                        "modelId": "m",
                        "origin": "island",
                        "segments": [{
                            "id": "seg-adjacent",
                            "diameter": 1.0,
                            "bottomJoint": { "id": "ab", "pos": { "x": -4.1, "y": 0.0, "z": 1.0 }, "diameter": 1.2 },
                            "topJoint": { "id": "at", "pos": { "x": -4.1, "y": 0.0, "z": 19.0 }, "diameter": 1.2 }
                        }],
                        "contactCone": { "pos": { "x": -4.1, "y": 0.0, "z": 19.0 } }
                    }
                ]
            }
        }));
        // Query at x=0 is in cell 0; -4.1 is cell -2, outside the 3x3 cells
        // (-1..=1) around it, so only the near host is queried.
        let host = query_draft(&draft, v(0.0, 0.0, 19.0), "m", 4.0, 0.0).expect("host");
        assert_eq!(host.host_id, "near");

        // Joint bias: a joint at 2.9mm scores sqrt(2.9^2 * 0.9) < 3mm and
        // beats the tip at 3.9mm.
        let joint_draft = draft_from_json(json!({
            "hosts": {
                "trunk": [{
                    "id": "jointed",
                    "modelId": "m",
                    "origin": "island",
                    "segments": [{
                        "id": "seg-jointed",
                        "diameter": 1.0,
                        "bottomJoint": { "id": "jb", "pos": { "x": 0.0, "y": 0.0, "z": 16.1 }, "diameter": 1.2 }
                    }],
                    "contactCone": { "pos": { "x": 3.9, "y": 0.0, "z": 19.0 } }
                }]
            }
        }));
        let host = query_draft(&joint_draft, v(0.0, 0.0, 19.0), "m", 4.0, 0.0).expect("host");
        assert_eq!(host.tip_pos, v(0.0, 0.0, 16.1));
    }

    #[test]
    fn full_query_tie_prefers_earlier_seq_regardless_of_cell_order() {
        let draft = draft_from_json(json!({
            "hosts": {
                "trunk": [
                    {
                        "id": "first",
                        "modelId": "m",
                        "origin": "island",
                        "segments": [{
                            "id": "seg-first",
                            "diameter": 1.0,
                            "bottomJoint": { "id": "fb", "pos": { "x": 1.0, "y": 0.0, "z": 1.0 }, "diameter": 1.2 },
                            "topJoint": { "id": "ft", "pos": { "x": 1.0, "y": 0.0, "z": 19.0 }, "diameter": 1.2 }
                        }],
                        "contactCone": { "pos": { "x": 1.0, "y": 0.0, "z": 19.0 } }
                    },
                    {
                        "id": "second",
                        "modelId": "m",
                        "origin": "island",
                        "segments": [{
                            "id": "seg-second",
                            "diameter": 1.0,
                            "bottomJoint": { "id": "sb", "pos": { "x": -1.0, "y": 0.0, "z": 1.0 }, "diameter": 1.2 },
                            "topJoint": { "id": "st", "pos": { "x": -1.0, "y": 0.0, "z": 19.0 }, "diameter": 1.2 }
                        }],
                        "contactCone": { "pos": { "x": -1.0, "y": 0.0, "z": 19.0 } }
                    }
                ]
            }
        }));
        // Bucket traversal visits the dx=-1 cell (second) before cell 0
        // (first), but ascending seq order makes "first" win the exact tie.
        let host = query_draft(&draft, v(0.0, 0.0, 19.0), "m", 4.0, 0.5).expect("host");
        assert_eq!(host.host_id, "first");
    }

    #[test]
    fn full_query_returns_none_for_out_of_range_or_no_host() {
        let draft = draft_from_json(json!({
            "hosts": {
                "trunk": [{
                    "id": "far",
                    "modelId": "m",
                    "origin": "island",
                    "segments": [{
                        "id": "seg-far",
                        "diameter": 1.0,
                        "bottomJoint": { "id": "fb", "pos": { "x": 10.0, "y": 0.0, "z": 1.0 }, "diameter": 1.2 },
                        "topJoint": { "id": "ft", "pos": { "x": 10.0, "y": 0.0, "z": 19.0 }, "diameter": 1.2 }
                    }],
                    "contactCone": { "pos": { "x": 10.0, "y": 0.0, "z": 19.0 } }
                }]
            }
        }));
        assert!(query_draft(&draft, v(0.0, 0.0, 19.0), "m", 4.0, 0.5).is_none());
        assert!(query_draft(&draft, v(0.0, 0.0, 19.0), "other", 4.0, 0.5).is_none());
        let empty = draft_from_json(json!({}));
        assert!(query_draft(&empty, v(0.0, 0.0, 19.0), "m", 4.0, 0.5).is_none());
    }

    #[test]
    fn full_handler_checks_version_and_serializes_host() {
        let draft = draft_from_json(json!({
            "hosts": {
                "trunk": [{
                    "id": "host",
                    "modelId": "m",
                    "origin": "island",
                    "segments": [{
                        "id": "seg-host",
                        "diameter": 1.0,
                        "bottomJoint": { "id": "hb", "pos": { "x": 0.0, "y": 0.0, "z": 1.0 }, "diameter": 1.2 },
                        "topJoint": { "id": "ht", "pos": { "x": 0.0, "y": 0.0, "z": 19.0 }, "diameter": 1.2 }
                    }],
                    "contactCone": { "pos": { "x": 0.0, "y": 0.0, "z": 19.0 } }
                }]
            }
        }));
        let session = Session {
            id: 1,
            cache_key: String::new(),
            model_id: "m".to_string(),
            settings: Default::default(),
            grid_host_ids: Default::default(),
            draft,
            tip_index: Default::default(),
            version: 7,
            last_used: 0,
            cone_cache: Default::default(),
            normal_cache: Default::default(),
            collision_cache: super::super::fan::FanCollisionCache::new(),
        };
        let stale = handle_find_merge_host_full(
            &session,
            FindMergeHostFullRequest {
                session_id: 1,
                tip_pos: v(0.0, 0.0, 19.0),
                model_id: "m".to_string(),
                reach_mm: 4.0,
                load_weight: 0.5,
                expected_version: 6,
            },
        );
        assert_eq!(stale["status"], json!(STATUS_SESSION));

        let matched = handle_find_merge_host_full(
            &session,
            FindMergeHostFullRequest {
                session_id: 1,
                tip_pos: v(0.0, 0.0, 19.0),
                model_id: "m".to_string(),
                reach_mm: 4.0,
                load_weight: 0.5,
                expected_version: 7,
            },
        );
        assert_eq!(matched["status"], json!(0));
        assert_eq!(
            matched["result"]["host"],
            json!({
                "hostTypeId": "trunk",
                "hostId": "host",
                "tipPos": { "x": 0.0, "y": 0.0, "z": 19.0 }
            })
        );
    }

    #[test]
    fn handler_serializes_result_and_null() {
        let matched = handle_find_merge_host(request(
            v(0.0, 0.0, 0.0),
            4.0,
            0.5,
            vec![candidate("h1", Some(v(0.0, 0.0, 1.0)), vec![], 0.0)],
        ));
        assert_eq!(matched["status"], json!(0));
        assert_eq!(
            matched["result"]["host"],
            json!({
                "hostTypeId": "trunk",
                "hostId": "h1",
                "tipPos": { "x": 0.0, "y": 0.0, "z": 1.0 }
            })
        );

        let missed = handle_find_merge_host(request(v(0.0, 0.0, 0.0), 4.0, 0.5, vec![]));
        assert_eq!(missed["status"], json!(0));
        assert!(missed["result"]["host"].is_null());
    }
}
