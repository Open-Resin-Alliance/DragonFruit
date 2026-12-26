//! Native preflight for one placement candidate (`placeOneCandidate`,
//! `src/supports/autoSupport/autoPlace.ts:3849-3945`).
//!
//! Consolidates the per-candidate JS→native checks before any fan/merge/trunk
//! decision: surface-normal resolution (with the `preResolvedCandidates`
//! bypass and discrete-anchor keep), contact-tip cap by local free width on a
//! moved contact, blocker-mask rejection, and the buried-tip check. Tip
//! conflict/supersede (`PlacedTipSpatialIndex`) stays JS-owned: this op only
//! returns the resolved/capped contact and rejection flags.
//!
//! ```text
//! request  { op: "preflight_place_candidate",
//!            cacheKey: string,
//!            modelId?: string,
//!            candidate: { tipPos, tipNormal, source, interior?, gridPoint?,
//!                         tipDiameterMm? },
//!            preResolved?: boolean,
//!            synthesis?: { mode?, contactRadiusMm? },   // defaults "raw", 0.14
//!            cap?: { bandTipContactDiameterMm?, smallIslandTipDiameterMm?,
//!                    tipContactMarginScale?, minContactTipDiameterMm? },
//!            settings?: { normalSampleRadiusScale?, normalFlatThresholdDeg?,
//!                         normalCreaseThresholdDeg?, normalDeadbandScale?,
//!                         blockedTriangleIndices? } }
//! response { status: 0,
//!            result: { tipPos, tipNormal, hit, preResolved, keepDiscreteAnchor,
//!                      rawNormal?, synthesisRegime?, faceIndex?,
//!                      capApplied, tipDiameterMm?, blockedContact,
//!                      unresolvedInsideMesh, rejectedReason? } }
//! ```
//!
//! Batched variant (`preflight_place_candidates_batch`) lets candidate
//! waves/prefetch resolve a whole wave in one RPC. Results are returned in
//! input order and each entry is identical to `preflight_place_candidate` on
//! the equivalent single request. `synthesis`/`cap`/`settings` are shared at
//! the batch level and may be overridden per entry when a wave mixes
//! configurations.
//!
//! ```text
//! request  { op: "preflight_place_candidates_batch",
//!            cacheKey: string,
//!            modelId?: string,
//!            candidates: Array<{
//!                candidate: { tipPos, tipNormal, source, interior?, gridPoint?,
//!                             tipDiameterMm? },
//!                preResolved?: boolean,
//!                synthesis?: { mode?, contactRadiusMm? },
//!                cap?: { bandTipContactDiameterMm?, smallIslandTipDiameterMm?,
//!                        tipContactMarginScale?, minContactTipDiameterMm? },
//!                settings?: { ... } }>,
//!            synthesis?: { mode?, contactRadiusMm? },
//!            cap?: { ... },
//!            settings?: { ... } }
//! response { status: 0,
//!            results: [<PreflightPlaceCandidateResultDto>, ...] }
//! ```
//!
//! Exact JS parity notes:
//! - `preResolved` echoes `candidate.tipPos`/`tipNormal` with `hit: true`,
//!   `faceIndex: undefined`, skips cap (no movement), the unresolved-tip check
//!   (`!resolved.hit` is false), and resolves blockers by upward raycast.
//! - Non-pre-resolved resolution runs `geometry::resolve_surface_normal` with
//!   `extractCap: false`, `leafRimSlackDeg: 0`, and
//!   `anchorAtRadiusZero = source === 'minima' || source === 'intersection'`
//!   (matching the `capOptions` passed at the JS call site). Dev overrides
//!   (`settings.normal*`) come from `getSettings().devTools`, as in
//!   `buildSurfaceNormalNativeSettings`.
//! - `keepDiscreteAnchor` keeps `candidate.tipPos` when the resolver moved the
//!   contact more than 0.22 mm in XY or 0.10 mm in Z for non-overhang,
//!   non-grid-point, non-pre-resolved hits; `tipNormal` is still the resolved
//!   normal.
//! - The cap runs only when `resolved.hit` and the effective `tipPos` moved
//!   more than 0.01 mm from `candidate.tipPos`; it shrinks only (a target at
//!   or above the ceiling leaves `tipDiameterMm` unchanged). `tipDiameterMm`
//!   in the response is the effective value after that replacement rule:
//!   the capped value when `capApplied`, otherwise the candidate's original.
//! - Blockers short-circuit the unresolved check: a blocked contact reports
//!   `blockedContact: true`, `unresolvedInsideMesh: false`. Both reject with
//!   JS `rejectedReason: "grid_reject_collision"`.
//!
//! Registration in `placement_session/mod.rs`:
//! 1. add `mod place_preflight;` next to `mod merge_host;`
//! 2. add dispatch arms under `handle_request`:
//!    ```ignore
//!    "preflight_place_candidate" => {
//!        match parse_request::<place_preflight::PreflightPlaceCandidateRequest>(&value) {
//!            Ok(request) => place_preflight::handle_preflight_place_candidate(request),
//!            Err(error) => error_response(STATUS_BAD_REQUEST, &error),
//!        }
//!    }
//!    "preflight_place_candidates_batch" => {
//!        match parse_request::<place_preflight::PreflightPlaceCandidatesBatchRequest>(&value) {
//!            Ok(request) => place_preflight::handle_preflight_place_candidates_batch(request),
//!            Err(error) => error_response(STATUS_BAD_REQUEST, &error),
//!        }
//!    }
//!    ```
//! The ops are stateless (geometry-cache only: no session id).

use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::contact_tip_cap::local_free_width_mm;
use crate::get_query_geometry;
use crate::PreparedGeometry;

use super::geometry;
use super::protocol::{Vec3, STATUS_GEOMETRY, STATUS_OK};
use super::settings::SessionSettings;

/// `CONTACT_WIDTH_PROBE_MM` (`constants.ts`).
const CONTACT_WIDTH_PROBE_MM: f64 = 0.5;
const DEFAULT_CONTACT_RADIUS_MM: f64 = 0.14;
const DISCRETE_ANCHOR_XY_MM: f64 = 0.22;
const DISCRETE_ANCHOR_Z_MM: f64 = 0.10;
const MOVED_CONTACT_EPS_MM: f64 = 0.01;
const MIN_CONTACT_TIP_DIAMETER_MM: f64 = 0.22;
const REJECT_REASON_COLLISION: &str = "grid_reject_collision";

/// Candidate fields read by the preflight slice of `placeOneCandidate`.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreflightCandidateDto {
    pub tip_pos: Vec3,
    /// Used verbatim when `preResolved` is true (JS `candidate.tipNormal`).
    #[serde(default)]
    pub tip_normal: Vec3,
    /// `minima` / `intersection` enable anchor-at-radius-zero and the
    /// minima thin-rim guard; `overhang` disables the discrete-anchor keep.
    pub source: String,
    /// Accepted for protocol symmetry; preflight does not branch on it.
    #[serde(default)]
    #[allow(dead_code)]
    pub interior: bool,
    #[serde(default)]
    pub grid_point: bool,
    #[serde(default)]
    pub tip_diameter_mm: Option<f64>,
}

/// `synthesisOptions` passed to `resolveSurfaceNormal` (JS defaults: mode
/// `"raw"`, contact radius `0.14`).
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PreflightSynthesisDto {
    pub mode: String,
    pub contact_radius_mm: f64,
}

impl Default for PreflightSynthesisDto {
    fn default() -> Self {
        Self {
            mode: "raw".to_string(),
            contact_radius_mm: DEFAULT_CONTACT_RADIUS_MM,
        }
    }
}

/// Values `applyContactTipCap` derives from the sizing band and auto settings.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PreflightCapDto {
    pub band_tip_contact_diameter_mm: f64,
    pub small_island_tip_diameter_mm: f64,
    pub tip_contact_margin_scale: f64,
    pub min_contact_tip_diameter_mm: f64,
}

impl Default for PreflightCapDto {
    fn default() -> Self {
        Self {
            band_tip_contact_diameter_mm: 0.28,
            small_island_tip_diameter_mm: MIN_CONTACT_TIP_DIAMETER_MM,
            tip_contact_margin_scale: 0.9,
            min_contact_tip_diameter_mm: MIN_CONTACT_TIP_DIAMETER_MM,
        }
    }
}

/// Request for the stateless `preflight_place_candidate` op.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreflightPlaceCandidateRequest {
    pub cache_key: String,
    /// Carried for protocol symmetry; the blocker set is passed explicitly in
    /// `settings.blockedTriangleIndices`.
    #[serde(default)]
    #[allow(dead_code)]
    pub model_id: Option<String>,
    pub candidate: PreflightCandidateDto,
    #[serde(default)]
    pub pre_resolved: bool,
    #[serde(default)]
    pub synthesis: PreflightSynthesisDto,
    #[serde(default)]
    pub cap: PreflightCapDto,
    /// Normal synthesis dev overrides + blocked triangle indices.
    #[serde(default)]
    pub settings: SessionSettings,
}

/// One entry of `preflight_place_candidates_batch`. Per-entry `synthesis`,
/// `cap` and `settings` override the batch-level defaults when present.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreflightBatchCandidateEntry {
    pub candidate: PreflightCandidateDto,
    #[serde(default)]
    pub pre_resolved: bool,
    #[serde(default)]
    pub synthesis: Option<PreflightSynthesisDto>,
    #[serde(default)]
    pub cap: Option<PreflightCapDto>,
    #[serde(default)]
    pub settings: Option<SessionSettings>,
}

/// Request for the stateless `preflight_place_candidates_batch` op.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreflightPlaceCandidatesBatchRequest {
    pub cache_key: String,
    /// Carried for protocol symmetry; the blocker set is passed explicitly in
    /// `settings.blockedTriangleIndices`.
    #[serde(default)]
    #[allow(dead_code)]
    pub model_id: Option<String>,
    pub candidates: Vec<PreflightBatchCandidateEntry>,
    #[serde(default)]
    pub synthesis: PreflightSynthesisDto,
    #[serde(default)]
    pub cap: PreflightCapDto,
    #[serde(default)]
    pub settings: SessionSettings,
}

/// Resolved/capped contact plus rejection flags returned to JS.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PreflightPlaceCandidateResultDto {
    pub tip_pos: Vec3,
    pub tip_normal: Vec3,
    pub hit: bool,
    pub pre_resolved: bool,
    pub keep_discrete_anchor: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_normal: Option<Vec3>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub synthesis_regime: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub face_index: Option<u32>,
    pub cap_applied: bool,
    /// Effective `candidate.tipDiameterMm` after the shrink-only replacement.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tip_diameter_mm: Option<f64>,
    pub blocked_contact: bool,
    pub unresolved_inside_mesh: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rejected_reason: Option<String>,
}

/// `round(value, 3)` (`@/utils/math`): `Number(value.toFixed(3))`.
///
/// `toFixed(3)` picks the nearest 3-decimal integer for the exact binary value
/// and the larger integer on an exact tie (`0.0625 -> 0.063`), then parses that
/// decimal back to `f64`. Computing `floor(x * 1000 + 0.5)` with exact dyadic
/// integer math matches the tie rule; the final `/ 1000.0` is a correctly
/// rounded IEEE division to the same `f64` as parsing the decimal string.
fn js_round_to_3(value: f64) -> f64 {
    if !value.is_finite() || value <= 0.0 {
        return value;
    }
    let bits = value.to_bits();
    let exp_bits = ((bits >> 52) & 0x7ff) as i32;
    let frac = bits & ((1u64 << 52) - 1);
    let (mant, exp) = if exp_bits == 0 {
        (frac, -1074)
    } else {
        (frac | (1u64 << 52), exp_bits - 1075)
    };
    let scaled: u128 = if exp >= 0 {
        if exp > 40 {
            return value;
        }
        ((mant as u128) << (exp as u32)) * 1000
    } else {
        let k = (-exp) as u32;
        if k > 127 {
            return 0.0;
        }
        let numerator = (mant as u128) * 1000 + (1u128 << (k - 1));
        numerator >> k
    };
    (scaled as f64) / 1000.0
}

/// `applyContactTipCap` for the moved contact at `tip_pos`/`tip_normal`.
/// Returns the new diameter only when the cap binds (strictly narrower).
fn contact_tip_cap(
    geom: &PreparedGeometry,
    tip_pos: Vec3,
    tip_normal: Vec3,
    candidate_tip_diameter_mm: Option<f64>,
    cap: &PreflightCapDto,
) -> Option<f64> {
    let ceiling = candidate_tip_diameter_mm.unwrap_or(cap.band_tip_contact_diameter_mm);
    if ceiling <= cap.small_island_tip_diameter_mm {
        return None;
    }
    let free_width_mm = local_free_width_mm(
        geom,
        [tip_pos.x, tip_pos.y, tip_pos.z],
        [tip_normal.x, tip_normal.y, tip_normal.z],
        CONTACT_WIDTH_PROBE_MM,
        true,
    );
    if free_width_mm <= 0.0 {
        return None;
    }
    let floor_mm = cap.min_contact_tip_diameter_mm.max(cap.small_island_tip_diameter_mm);
    let target_mm = js_round_to_3(
        (ceiling.min(free_width_mm * cap.tip_contact_margin_scale)).max(floor_mm),
    );
    if target_mm >= ceiling {
        return None;
    }
    Some(target_mm)
}

/// Pure preflight over a prepared geometry; mirrors `placeOneCandidate`
/// `autoPlace.ts:3887-3943`.
pub fn preflight_place_candidate(
    geom: &PreparedGeometry,
    request: &PreflightPlaceCandidateRequest,
) -> PreflightPlaceCandidateResultDto {
    preflight_candidate_with(
        geom,
        &request.candidate,
        request.pre_resolved,
        &request.synthesis,
        &request.cap,
        &request.settings,
    )
}

/// Per-candidate preflight shared by the single and batch ops.
fn preflight_candidate_with(
    geom: &PreparedGeometry,
    candidate: &PreflightCandidateDto,
    pre_resolved: bool,
    synthesis: &PreflightSynthesisDto,
    cap: &PreflightCapDto,
    settings: &SessionSettings,
) -> PreflightPlaceCandidateResultDto {
    let is_minima = candidate.source == "minima" || candidate.source == "intersection";

    let resolved = if pre_resolved {
        geometry::ResolvedSurfaceNormal {
            point: candidate.tip_pos,
            normal: candidate.tip_normal,
            raw_normal: None,
            synthesis_regime: None,
            hit: true,
            cap_anchor: None,
            face_index: None,
        }
    } else {
        geometry::resolve_surface_normal(
            geom,
            settings,
            candidate.tip_pos,
            &synthesis.mode,
            synthesis.contact_radius_mm,
            false,
            0.0,
            is_minima,
        )
    };

    let keep_discrete_anchor = !pre_resolved
        && candidate.source != "overhang"
        && !candidate.grid_point
        && resolved.hit
        && ((resolved.point.x - candidate.tip_pos.x).hypot(resolved.point.y - candidate.tip_pos.y)
            > DISCRETE_ANCHOR_XY_MM
            || (resolved.point.z - candidate.tip_pos.z).abs() > DISCRETE_ANCHOR_Z_MM);
    let tip_pos = if keep_discrete_anchor {
        candidate.tip_pos
    } else {
        resolved.point
    };
    let tip_normal = resolved.normal;

    let moved = (tip_pos.x - candidate.tip_pos.x).hypot(tip_pos.y - candidate.tip_pos.y)
        > MOVED_CONTACT_EPS_MM
        || (tip_pos.z - candidate.tip_pos.z).abs() > MOVED_CONTACT_EPS_MM;
    let cap_target = if resolved.hit && moved {
        contact_tip_cap(geom, tip_pos, tip_normal, candidate.tip_diameter_mm, cap)
    } else {
        None
    };

    let blocked_contact = if settings.has_blocked_triangles() {
        geometry::is_support_blocked_contact_point(
            geom,
            settings,
            tip_pos,
            resolved.face_index,
        )
    } else {
        false
    };
    let unresolved_inside_mesh = if !blocked_contact && !resolved.hit {
        geometry::is_unresolved_tip_inside_mesh(geom, tip_pos, is_minima)
    } else {
        false
    };
    let rejected_reason = if blocked_contact || unresolved_inside_mesh {
        Some(REJECT_REASON_COLLISION.to_string())
    } else {
        None
    };

    let cap_applied = cap_target.is_some();
    let tip_diameter_mm = cap_target.or(candidate.tip_diameter_mm);

    PreflightPlaceCandidateResultDto {
        tip_pos,
        tip_normal,
        hit: resolved.hit,
        pre_resolved,
        keep_discrete_anchor,
        raw_normal: resolved.raw_normal,
        synthesis_regime: resolved.synthesis_regime,
        face_index: resolved.face_index,
        cap_applied,
        tip_diameter_mm,
        blocked_contact,
        unresolved_inside_mesh,
        rejected_reason,
    }
}

/// Pure batch preflight over one prepared geometry; results stay in input
/// order and each entry matches `preflight_place_candidate` on the equivalent
/// single request.
pub fn preflight_place_candidates_batch(
    geom: &PreparedGeometry,
    request: &PreflightPlaceCandidatesBatchRequest,
) -> Vec<PreflightPlaceCandidateResultDto> {
    request
        .candidates
        .par_iter()
        .map(|entry| {
            preflight_candidate_with(
                geom,
                &entry.candidate,
                entry.pre_resolved,
                entry.synthesis.as_ref().unwrap_or(&request.synthesis),
                entry.cap.as_ref().unwrap_or(&request.cap),
                entry.settings.as_ref().unwrap_or(&request.settings),
            )
        })
        .collect()
}

pub(crate) fn handle_preflight_place_candidate(request: PreflightPlaceCandidateRequest) -> Value {
    let Some(geom) = get_query_geometry(&request.cache_key) else {
        return json!({
            "status": STATUS_GEOMETRY,
            "error": "native geometry is not prepared for preflight_place_candidate",
        });
    };
    let result = preflight_place_candidate(&geom, &request);
    json!({ "status": STATUS_OK, "result": result })
}

pub(crate) fn handle_preflight_place_candidates_batch(
    request: PreflightPlaceCandidatesBatchRequest,
) -> Value {
    let Some(geom) = get_query_geometry(&request.cache_key) else {
        return json!({
            "status": STATUS_GEOMETRY,
            "error": "native geometry is not prepared for preflight_place_candidates_batch",
        });
    };
    let results = preflight_place_candidates_batch(&geom, &request);
    json!({ "status": STATUS_OK, "results": results })
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::get_or_prepare;

    fn make_box_soup(min: [f32; 3], max: [f32; 3]) -> Vec<f32> {
        let [x0, y0, z0] = min;
        let [x1, y1, z1] = max;
        let v = [
            [x0, y0, z0],
            [x1, y0, z0],
            [x1, y1, z0],
            [x0, y1, z0],
            [x0, y0, z1],
            [x1, y0, z1],
            [x1, y1, z1],
            [x0, y1, z1],
        ];
        let tris = [
            [0, 2, 1],
            [0, 3, 2],
            [4, 5, 6],
            [4, 6, 7],
            [0, 1, 5],
            [0, 5, 4],
            [2, 3, 7],
            [2, 7, 6],
            [0, 4, 7],
            [0, 7, 3],
            [1, 2, 6],
            [1, 6, 5],
        ];
        let mut soup = Vec::with_capacity(tris.len() * 9);
        for [a, b, c] in tris {
            soup.extend_from_slice(&v[a]);
            soup.extend_from_slice(&v[b]);
            soup.extend_from_slice(&v[c]);
        }
        soup
    }

    fn box_geometry(key: &str, min: [f32; 3], max: [f32; 3]) -> std::sync::Arc<PreparedGeometry> {
        let soup = make_box_soup(min, max);
        get_or_prepare(key, "preflight-test", &soup, 0.5, 4, 2_000_000, 1.0, &[]);
        get_query_geometry(key).expect("prepared geometry")
    }

    fn candidate(tip_pos: Vec3, source: &str) -> PreflightCandidateDto {
        PreflightCandidateDto {
            tip_pos,
            tip_normal: Vec3::new(0.0, 0.0, -1.0),
            source: source.to_string(),
            interior: false,
            grid_point: false,
            tip_diameter_mm: None,
        }
    }

    fn request(cache_key: &str, candidate: PreflightCandidateDto) -> PreflightPlaceCandidateRequest {
        PreflightPlaceCandidateRequest {
            cache_key: cache_key.to_string(),
            model_id: Some("m1".to_string()),
            candidate,
            pre_resolved: false,
            synthesis: PreflightSynthesisDto::default(),
            cap: PreflightCapDto::default(),
            settings: SessionSettings::default(),
        }
    }

    fn assert_close(actual: f64, expected: f64) {
        assert!(
            (actual - expected).abs() < 1e-6,
            "expected {expected}, got {actual}"
        );
    }

    #[test]
    fn js_round_to_3_matches_to_fixed_ties() {
        // (0.0625).toFixed(3) === "0.063" in JS: exact tie rounds upward.
        assert_close(js_round_to_3(0.0625), 0.063);
        assert_close(js_round_to_3(0.27), 0.27);
        // 0.1235 is stored slightly below the decimal, so toFixed(3) is 0.123.
        assert_close(js_round_to_3(0.1235), 0.123);
        assert_close(js_round_to_3(0.9995), 1.0);
    }

    #[test]
    fn non_pre_resolved_moves_contact_and_caps_thin_rib() {
        // 0.3 mm wide rib in X, 8 mm in Y, 4 mm tall, underside at z = 2.
        let geom = box_geometry(
            "preflight-thin-rib",
            [-0.15, -4.0, 2.0],
            [0.15, 4.0, 6.0],
        );
        // Below the underside: resolution moves z 1.9 -> 2.0 (0.1 mm > 0.01),
        // which enables the cap; the 0.3 mm free width * 0.9 rounds to 0.27.
        let req = request("preflight-thin-rib", candidate(Vec3::new(0.0, 0.0, 1.9), "overhang"));
        let out = preflight_place_candidate(&geom, &req);

        assert!(out.hit);
        assert!(!out.pre_resolved);
        assert!(!out.keep_discrete_anchor);
        assert_close(out.tip_pos.x, 0.0);
        assert_close(out.tip_pos.y, 0.0);
        assert_close(out.tip_pos.z, 2.0);
        assert_close(out.tip_normal.x, 0.0);
        assert_close(out.tip_normal.y, 0.0);
        assert_close(out.tip_normal.z, -1.0);
        assert_eq!(out.raw_normal, Some(Vec3::new(0.0, 0.0, -1.0)));
        assert_eq!(out.synthesis_regime.as_deref(), Some("raw"));
        assert!(out.face_index.is_some());
        assert!(out.cap_applied);
        assert_close(out.tip_diameter_mm.expect("capped tip"), 0.27);
        assert!(!out.blocked_contact);
        assert!(!out.unresolved_inside_mesh);
        assert_eq!(out.rejected_reason, None);
    }

    #[test]
    fn pre_resolved_echoes_tip_and_skips_resolution_and_cap() {
        let geom = box_geometry("preflight-preresolved", [0.0, 0.0, 0.0], [10.0, 10.0, 2.0]);
        let mut cand = candidate(Vec3::new(5.0, 5.0, 2.5), "overhang");
        cand.tip_normal = Vec3::new(0.0, 0.0, -1.0);
        let mut req = request("preflight-preresolved", cand);
        req.pre_resolved = true;
        let out = preflight_place_candidate(&geom, &req);

        assert!(out.hit);
        assert!(out.pre_resolved);
        assert_eq!(out.tip_pos, Vec3::new(5.0, 5.0, 2.5));
        assert_eq!(out.tip_normal, Vec3::new(0.0, 0.0, -1.0));
        assert_eq!(out.raw_normal, None);
        assert_eq!(out.synthesis_regime, None);
        assert_eq!(out.face_index, None);
        assert!(!out.keep_discrete_anchor);
        assert!(!out.cap_applied);
        assert_eq!(out.tip_diameter_mm, None);
        assert!(!out.blocked_contact);
        assert!(!out.unresolved_inside_mesh);
        assert_eq!(out.rejected_reason, None);
    }

    #[test]
    fn keep_discrete_anchor_keeps_candidate_tip_for_non_overhang_sources() {
        let geom = box_geometry("preflight-discrete-anchor", [0.0, 0.0, 0.0], [10.0, 10.0, 2.0]);
        // Just outside the x=0 side wall: nearest-surface fallback resolves to
        // (0, 5, 1) with normal (-1, 0, 0); XY moved 0.3 mm > 0.22 mm.
        let req = request("preflight-discrete-anchor", candidate(Vec3::new(-0.3, 5.0, 1.0), "voxel"));
        let out = preflight_place_candidate(&geom, &req);

        assert!(out.hit);
        assert!(out.keep_discrete_anchor);
        assert_eq!(out.tip_pos, Vec3::new(-0.3, 5.0, 1.0));
        assert_close(out.tip_normal.x, -1.0);
        assert_close(out.tip_normal.y, 0.0);
        assert_close(out.tip_normal.z, 0.0);
        // tipPos did not move, so the cap gate is closed.
        assert!(!out.cap_applied);

        // The same contact from an overhang candidate must follow the resolver.
        let req_overhang =
            request("preflight-discrete-anchor", candidate(Vec3::new(-0.3, 5.0, 1.0), "overhang"));
        let out_overhang = preflight_place_candidate(&geom, &req_overhang);
        assert!(out_overhang.hit);
        assert!(!out_overhang.keep_discrete_anchor);
        assert_close(out_overhang.tip_pos.x, 0.0);
        assert_close(out_overhang.tip_pos.y, 5.0);
        assert_close(out_overhang.tip_pos.z, 1.0);
        // Wide side wall -> free width clears the probe, so no cap.
        assert!(!out_overhang.cap_applied);
    }

    #[test]
    fn blocked_contact_rejects_via_raycast_and_known_face() {
        let geom = box_geometry("preflight-blocked", [0.0, 0.0, 0.0], [10.0, 10.0, 2.0]);

        // Pre-resolved has no face index, so the blocker raycast runs.
        let mut cand = candidate(Vec3::new(5.0, 5.0, 2.0), "overhang");
        cand.tip_normal = Vec3::new(0.0, 0.0, -1.0);
        let mut req = request("preflight-blocked", cand);
        req.pre_resolved = true;
        req.settings.blocked_triangle_indices = (0..12).collect();
        let out = preflight_place_candidate(&geom, &req);

        assert!(out.blocked_contact);
        assert!(!out.unresolved_inside_mesh);
        assert_eq!(out.rejected_reason.as_deref(), Some(REJECT_REASON_COLLISION));
        assert!(!out.cap_applied);

        // Unblocked pre-resolved contact is clean.
        req.settings.blocked_triangle_indices.clear();
        let clean = preflight_place_candidate(&geom, &req);
        assert!(!clean.blocked_contact);
        assert_eq!(clean.rejected_reason, None);

        // Non-pre-resolved below the box: resolution reports the underside
        // face and the known-face membership path rejects only that face.
        let mut below = request("preflight-blocked", candidate(Vec3::new(5.0, 5.0, -0.5), "overhang"));
        let resolved = preflight_place_candidate(&geom, &below);
        assert!(resolved.hit);
        let face = resolved.face_index.expect("underside face");

        below.settings.blocked_triangle_indices = vec![face];
        let blocked = preflight_place_candidate(&geom, &below);
        assert!(blocked.blocked_contact);
        assert_eq!(blocked.rejected_reason.as_deref(), Some(REJECT_REASON_COLLISION));

        below.settings.blocked_triangle_indices = vec![12];
        let unblocked = preflight_place_candidate(&geom, &below);
        assert!(!unblocked.blocked_contact);
        assert_eq!(unblocked.rejected_reason, None);
    }

    #[test]
    fn unresolved_tip_inside_mesh_rejects_when_resolution_misses() {
        let geom = box_geometry("preflight-unresolved", [0.0, 0.0, 0.0], [10.0, 10.0, 2.0]);
        // Mid-thickness: up/down rays find no underside and nearest surface is
        // 1 mm away (> 0.75 mm double-ray miss), so resolution misses.
        let req = request("preflight-unresolved", candidate(Vec3::new(5.0, 5.0, 1.0), "overhang"));
        let out = preflight_place_candidate(&geom, &req);

        assert!(!out.hit);
        assert!(!out.blocked_contact);
        assert!(out.unresolved_inside_mesh);
        assert_eq!(out.rejected_reason.as_deref(), Some(REJECT_REASON_COLLISION));
        assert_eq!(out.tip_pos, Vec3::new(5.0, 5.0, 1.0));
        assert_eq!(out.tip_diameter_mm, None);
        assert!(!out.cap_applied);
    }

    #[test]
    fn handler_reports_missing_geometry() {
        let req = request("preflight-missing-geometry", candidate(Vec3::new(0.0, 0.0, 0.0), "overhang"));
        let response = handle_preflight_place_candidate(req);
        assert_eq!(response["status"], json!(STATUS_GEOMETRY));
    }

    #[test]
    fn request_deserializes_like_the_ts_wrapper() {
        let value = json!({
            "op": "preflight_place_candidate",
            "cacheKey": "key",
            "modelId": "m1",
            "candidate": {
                "tipPos": [1.0, 2.0, 3.0],
                "tipNormal": { "x": 0.0, "y": 0.0, "z": -1.0 },
                "source": "overhang",
                "interior": false,
                "gridPoint": false,
                "tipDiameterMm": 0.26
            },
            "preResolved": false,
            "synthesis": { "mode": "bisector", "contactRadiusMm": 0.14 },
            "cap": {
                "bandTipContactDiameterMm": 0.28,
                "smallIslandTipDiameterMm": 0.22,
                "tipContactMarginScale": 0.9,
                "minContactTipDiameterMm": 0.22
            },
            "settings": {
                "normalSampleRadiusScale": 1.0,
                "normalFlatThresholdDeg": 5.0,
                "normalCreaseThresholdDeg": 0.0,
                "normalDeadbandScale": 1.0,
                "blockedTriangleIndices": [3, 4]
            }
        });
        let req: PreflightPlaceCandidateRequest = serde_json::from_value(value).expect("request");
        assert_eq!(req.cache_key, "key");
        assert_eq!(req.candidate.tip_pos, Vec3::new(1.0, 2.0, 3.0));
        assert_eq!(req.candidate.tip_normal, Vec3::new(0.0, 0.0, -1.0));
        assert_eq!(req.candidate.tip_diameter_mm, Some(0.26));
        assert_eq!(req.synthesis.mode, "bisector");
        assert_eq!(req.settings.blocked_triangle_indices, vec![3, 4]);
    }

    fn entry(
        candidate: PreflightCandidateDto,
        pre_resolved: bool,
    ) -> PreflightBatchCandidateEntry {
        PreflightBatchCandidateEntry {
            candidate,
            pre_resolved,
            synthesis: None,
            cap: None,
            settings: None,
        }
    }

    fn batch_request(
        cache_key: &str,
        entries: Vec<PreflightBatchCandidateEntry>,
    ) -> PreflightPlaceCandidatesBatchRequest {
        PreflightPlaceCandidatesBatchRequest {
            cache_key: cache_key.to_string(),
            model_id: Some("m1".to_string()),
            candidates: entries,
            synthesis: PreflightSynthesisDto::default(),
            cap: PreflightCapDto::default(),
            settings: SessionSettings::default(),
        }
    }

    /// Run the batch op and assert every result equals the single op on the
    /// equivalent request (shared defaults + per-entry overrides).
    fn assert_batch_matches_single(
        geom: &PreparedGeometry,
        batch: &PreflightPlaceCandidatesBatchRequest,
    ) -> Vec<PreflightPlaceCandidateResultDto> {
        let batch_results = preflight_place_candidates_batch(geom, batch);
        assert_eq!(batch_results.len(), batch.candidates.len());
        for (index, entry) in batch.candidates.iter().enumerate() {
            let single = PreflightPlaceCandidateRequest {
                cache_key: batch.cache_key.clone(),
                model_id: batch.model_id.clone(),
                candidate: entry.candidate.clone(),
                pre_resolved: entry.pre_resolved,
                synthesis: entry
                    .synthesis
                    .clone()
                    .unwrap_or_else(|| batch.synthesis.clone()),
                cap: entry.cap.clone().unwrap_or_else(|| batch.cap.clone()),
                settings: entry
                    .settings
                    .clone()
                    .unwrap_or_else(|| batch.settings.clone()),
            };
            let single_result = preflight_place_candidate(geom, &single);
            assert_eq!(batch_results[index], single_result, "candidate {index}");
        }
        batch_results
    }

    #[test]
    fn batch_matches_single_on_mixed_thin_rib_candidates() {
        let geom = box_geometry(
            "preflight-batch-thin-rib",
            [-0.15, -4.0, 2.0],
            [0.15, 4.0, 6.0],
        );

        // Order deliberately mixes outcomes: cap, pre-resolved, discrete anchor.
        let mut cap_candidate = candidate(Vec3::new(0.0, 0.0, 1.9), "overhang");
        cap_candidate.tip_diameter_mm = Some(0.30);
        let mut pre_resolved_candidate = candidate(Vec3::new(0.0, 0.0, 2.0), "overhang");
        pre_resolved_candidate.tip_normal = Vec3::new(0.0, 0.0, -1.0);
        let anchor_candidate = candidate(Vec3::new(-0.5, 0.0, 4.0), "voxel");

        let batch = batch_request(
            "preflight-batch-thin-rib",
            vec![
                entry(cap_candidate, false),
                entry(pre_resolved_candidate, true),
                entry(anchor_candidate, false),
            ],
        );
        let results = assert_batch_matches_single(&geom, &batch);

        // Cap: moved 0.1 mm to the underside, 0.3 mm free width * 0.9 = 0.27.
        assert!(results[0].cap_applied);
        assert_close(results[0].tip_diameter_mm.expect("capped tip"), 0.27);
        assert_close(results[0].tip_pos.z, 2.0);
        // Pre-resolved: echoes contact, no cap, no face.
        assert!(results[1].pre_resolved);
        assert!(results[1].hit);
        assert_eq!(results[1].tip_pos, Vec3::new(0.0, 0.0, 2.0));
        assert!(!results[1].cap_applied);
        assert_eq!(results[1].tip_diameter_mm, None);
        assert_eq!(results[1].face_index, None);
        // Discrete anchor: keeps candidate contact, resolved normal kept.
        assert!(results[2].keep_discrete_anchor);
        assert_eq!(results[2].tip_pos, Vec3::new(-0.5, 0.0, 4.0));
        assert_close(results[2].tip_normal.x, -1.0);
        assert!(!results[2].cap_applied);
    }

    #[test]
    fn batch_matches_single_with_blocked_and_buried_candidates() {
        let geom = box_geometry("preflight-batch-box", [0.0, 0.0, 0.0], [10.0, 10.0, 2.0]);

        let mut clean_preresolved = candidate(Vec3::new(5.0, 5.0, 2.0), "overhang");
        clean_preresolved.tip_normal = Vec3::new(0.0, 0.0, -1.0);
        let buried = candidate(Vec3::new(5.0, 5.0, 1.0), "overhang");
        let anchor = candidate(Vec3::new(-0.3, 5.0, 1.0), "voxel");

        // Blocked entry overrides the batch settings: every face of the box.
        let mut blocked = candidate(Vec3::new(5.0, 5.0, 2.0), "overhang");
        blocked.tip_normal = Vec3::new(0.0, 0.0, -1.0);
        let mut blocked_entry = entry(blocked, true);
        blocked_entry.settings = Some(SessionSettings {
            blocked_triangle_indices: (0..12).collect(),
            ..SessionSettings::default()
        });

        // Batch-level blocked settings stay empty for all other entries;
        // this also checks that an entry override does not leak across entries.
        let batch = batch_request(
            "preflight-batch-box",
            vec![
                blocked_entry,
                entry(clean_preresolved, true),
                entry(buried, false),
                entry(anchor, false),
            ],
        );
        let results = assert_batch_matches_single(&geom, &batch);

        assert!(results[0].blocked_contact);
        assert!(!results[0].unresolved_inside_mesh);
        assert_eq!(results[0].rejected_reason.as_deref(), Some(REJECT_REASON_COLLISION));
        assert!(!results[1].blocked_contact);
        assert_eq!(results[1].rejected_reason, None);
        assert!(!results[2].hit);
        assert!(results[2].unresolved_inside_mesh);
        assert_eq!(results[2].rejected_reason.as_deref(), Some(REJECT_REASON_COLLISION));
        assert!(results[3].keep_discrete_anchor);
        assert_eq!(results[3].tip_pos, Vec3::new(-0.3, 5.0, 1.0));
    }

    #[test]
    fn batch_handler_returns_results_in_order_and_reports_missing_geometry() {
        let geom = box_geometry("preflight-batch-handler", [0.0, 0.0, 0.0], [10.0, 10.0, 2.0]);
        let batch = batch_request(
            "preflight-batch-handler",
            vec![
                entry(candidate(Vec3::new(5.0, 5.0, 1.0), "overhang"), false),
                entry(candidate(Vec3::new(-0.3, 5.0, 1.0), "voxel"), false),
            ],
        );
        let expected = preflight_place_candidates_batch(&geom, &batch);

        let response = handle_preflight_place_candidates_batch(batch.clone());
        assert_eq!(response["status"], json!(STATUS_OK));
        let results = response["results"].as_array().expect("results array");
        assert_eq!(results.len(), expected.len());
        for (index, result) in expected.iter().enumerate() {
            assert_eq!(results[index], serde_json::to_value(result).expect("serialized"));
        }

        // Empty batch is a valid no-op (still requires prepared geometry).
        let empty = handle_preflight_place_candidates_batch(batch_request("preflight-batch-handler", vec![]));
        assert_eq!(empty["status"], json!(STATUS_OK));
        assert_eq!(empty["results"], json!([]));

        let missing = handle_preflight_place_candidates_batch(batch_request("preflight-batch-missing", vec![]));
        assert_eq!(missing["status"], json!(STATUS_GEOMETRY));
        assert_eq!(
            missing["error"],
            json!("native geometry is not prepared for preflight_place_candidates_batch")
        );
    }

    #[test]
    fn batch_dispatches_through_handle_bytes() {
        let geom = box_geometry("preflight-batch-dispatch", [0.0, 0.0, 0.0], [10.0, 10.0, 2.0]);
        let candidate_json = json!({
            "tipPos": [5.0, 5.0, -0.5],
            "tipNormal": [0.0, 0.0, -1.0],
            "source": "overhang",
            "interior": false,
            "gridPoint": false
        });
        let request = json!({
            "op": "preflight_place_candidates_batch",
            "cacheKey": "preflight-batch-dispatch",
            "modelId": "m1",
            "candidates": [
                { "candidate": candidate_json, "preResolved": false },
                { "candidate": candidate_json, "preResolved": true }
            ],
            "settings": { "blockedTriangleIndices": [] }
        });
        let response_bytes = crate::placement_session::handle_bytes(
            serde_json::to_vec(&request).expect("request bytes").as_slice(),
        );
        let response: Value = serde_json::from_slice(&response_bytes).expect("response json");
        assert_eq!(response["status"], json!(STATUS_OK));
        let results = response["results"].as_array().expect("results array");
        assert_eq!(results.len(), 2);
        assert!(results[0]["hit"].as_bool().expect("hit"));
        assert_eq!(results[0]["preResolved"], json!(false));
        assert_eq!(results[1]["preResolved"], json!(true));
        assert_eq!(results[1]["tipPos"], json!({"x": 5.0, "y": 5.0, "z": -0.5}));

        // Equivalent single ops produce the same result objects.
        let single = PreflightPlaceCandidateRequest {
            cache_key: "preflight-batch-dispatch".to_string(),
            model_id: Some("m1".to_string()),
            candidate: candidate(Vec3::new(5.0, 5.0, -0.5), "overhang"),
            pre_resolved: false,
            synthesis: PreflightSynthesisDto::default(),
            cap: PreflightCapDto::default(),
            settings: SessionSettings::default(),
        };
        let single_result = preflight_place_candidate(&geom, &single);
        assert_eq!(results[0], serde_json::to_value(single_result).expect("serialized"));
    }

    #[test]
    fn batch_request_deserializes_like_the_ts_wrapper() {
        let value = json!({
            "op": "preflight_place_candidates_batch",
            "cacheKey": "key",
            "modelId": "m1",
            "candidates": [
                {
                    "candidate": {
                        "tipPos": [1.0, 2.0, 3.0],
                        "tipNormal": [0.0, 0.0, -1.0],
                        "source": "overhang",
                        "interior": false,
                        "gridPoint": false,
                        "tipDiameterMm": 0.26
                    },
                    "preResolved": false
                },
                {
                    "candidate": {
                        "tipPos": [4.0, 5.0, 6.0],
                        "tipNormal": [0.0, 0.0, -1.0],
                        "source": "minima"
                    },
                    "preResolved": true,
                    "settings": { "blockedTriangleIndices": [1, 2] }
                }
            ],
            "synthesis": { "mode": "bisector", "contactRadiusMm": 0.14 },
            "cap": {
                "bandTipContactDiameterMm": 0.28,
                "smallIslandTipDiameterMm": 0.22,
                "tipContactMarginScale": 0.9,
                "minContactTipDiameterMm": 0.22
            },
            "settings": {
                "normalSampleRadiusScale": 1.0,
                "normalFlatThresholdDeg": 5.0,
                "normalCreaseThresholdDeg": 0.0,
                "normalDeadbandScale": 1.0,
                "blockedTriangleIndices": [3, 4]
            }
        });
        let req: PreflightPlaceCandidatesBatchRequest =
            serde_json::from_value(value).expect("batch request");
        assert_eq!(req.cache_key, "key");
        assert_eq!(req.synthesis.mode, "bisector");
        assert_eq!(req.settings.blocked_triangle_indices, vec![3, 4]);
        assert_eq!(req.candidates.len(), 2);
        assert_eq!(req.candidates[0].candidate.tip_pos, Vec3::new(1.0, 2.0, 3.0));
        assert_eq!(req.candidates[0].candidate.tip_diameter_mm, Some(0.26));
        assert!(!req.candidates[0].pre_resolved);
        assert!(req.candidates[0].synthesis.is_none());
        assert!(req.candidates[0].cap.is_none());
        assert!(req.candidates[0].settings.is_none());
        assert!(req.candidates[1].pre_resolved);
        assert_eq!(
            req.candidates[1].settings.as_ref().expect("override").blocked_triangle_indices,
            vec![1, 2]
        );

        // Omitted batch-level fields fall back to defaults like the single op.
        let minimal = json!({
            "op": "preflight_place_candidates_batch",
            "cacheKey": "key",
            "candidates": [
                { "candidate": { "tipPos": [0.0, 0.0, 0.0], "tipNormal": [0.0, 0.0, -1.0], "source": "voxel" } }
            ]
        });
        let req: PreflightPlaceCandidatesBatchRequest =
            serde_json::from_value(minimal).expect("minimal batch request");
        assert_eq!(req.synthesis.mode, "raw");
        assert_close(req.synthesis.contact_radius_mm, DEFAULT_CONTACT_RADIUS_MM);
        assert_close(req.cap.band_tip_contact_diameter_mm, 0.28);
        assert!(req.settings.blocked_triangle_indices.is_empty());
        assert!(!req.candidates[0].pre_resolved);
    }
}
