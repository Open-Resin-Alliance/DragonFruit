//! Native port of `buildCavityBridge`'s `mode: 'auto'` path from
//! `src/supports/SupportTypes/Trunk/useTrunkPlacement.ts`.
//!
//! The auto path is the cavity rescue used by `placeOneCandidate`: it probes
//! the model downward around the tip for a cavity floor (or first front-facing
//! surface below), chooses twig vs stick by contact span against
//! `meshToMesh.stickVsTwigCutoffMm`, builds the bridge entity with the exact
//! `buildTwig` / `buildStick` math, gates on the twig/stick verticality rules
//! and finally rejects bridges whose shaft fails `checkShortBridgeCollision`
//! (twig) or the SDF `isShaftBlocked` test (stick).
//!
//! Request:
//!
//! ```text
//! { op: "build_cavity_bridge",
//!   cacheKey: string,
//!   tipPos: Vec3, tipNormal: Vec3, modelId: string,
//!   shaftDiameterMm?: number, tipContactDiameterMm?: number,
//!   origin?: string, idSeed?: string,
//!   settings?: { stickVsTwigCutoffMm?, tipContactDiameterMm?, ... } }
//! ```
//!
//! Response:
//!
//! ```text
//! { status: 0,
//!   result: { bridge: null | { kind: "twig" | "stick", entity: object } } }
//! ```
//!
//! Registration in `placement_session/mod.rs` (stateless; geometry comes from
//! the precompute cache, like `build_gap_fill_candidates`):
//!
//! ```ignore
//! mod cavity_bridge;
//! ...
//! "build_cavity_bridge" => {
//!     match parse_request::<cavity_bridge::BuildCavityBridgeRequest>(&value) {
//!         Ok(request) => {
//!             let Some(geometry) = get_query_geometry(&request.cache_key) else {
//!                 return error_response(
//!                     STATUS_GEOMETRY,
//!                     "native geometry is not prepared for build_cavity_bridge",
//!                 );
//!             };
//!             cavity_bridge::handle(&geometry, request)
//!         }
//!         Err(error) => error_response(STATUS_BAD_REQUEST, &error),
//!     }
//! }
//! ```
//!
//! The same module also serves `probe_angled_bridge`: the non-overhang angled
//! short-bridge rescue from `placeOneCandidate`'s `tryCavityBridgeRescue`
//! (`probeAngledShortBridge` + `buildTwig` in `autoPlace.ts`).
//!
//! ```text
//! { op: "probe_angled_bridge",
//!   cacheKey: string, tipPos: Vec3, tipNormal: Vec3, modelId: string,
//!   twigRadiusMm: number, minSpanMm?, maxSpanMm?, minDropZMm?, maxCantDeg?,
//!   requireInteriorBacking?, offsetsMm?, radiiMm?, anglesDeg?,
//!   extraAnglesDeg?, minRayNormalDot?, minFloorNormalZ?,
//!   tipEntries?: [TipConflictEntryDto], excludeEntityIds?: [string],
//!   draft: DraftSnapshotDto,
//!   tipContactDiameterMm: number, origin?: string, idSeed?: string,
//!   settings?: CavityBridgeSettingsDto }
//! response { status: 0,
//!            result: { bridge: null | { kind: "twig", entity: object,
//!                                      bPos: Vec3, bNormal: Vec3 } } }
//! ```
//!
//! Registration in `placement_session/mod.rs` for the angled probe (stateless
//! geometry-cache op, same shape as `build_cavity_bridge`):
//!
//! ```ignore
//! "probe_angled_bridge" => {
//!     match parse_request::<cavity_bridge::ProbeAngledBridgeRequest>(&value) {
//!         Ok(request) => {
//!             let Some(geometry) = get_query_geometry(&request.cache_key) else {
//!                 return error_response(
//!                     STATUS_GEOMETRY,
//!                     "native geometry is not prepared for probe_angled_bridge",
//!                 );
//!             };
//!             cavity_bridge::handle_probe_angled_bridge(&geometry, request)
//!         }
//!         Err(error) => error_response(STATUS_BAD_REQUEST, &error),
//!     }
//! }
//! ```
//!
//! The same op also serves the manual modes (`manualNarrowEscape` /
//! `manualBroadCavity`) via `mode` on the request, mirroring
//! `buildCavityBridge`'s manual branches: the angled narrow probe (with its
//! preview ray set and cold-preview parity interior test), the grazed steep
//! flank fallback into the broad vertical floor search, the manual twig/stick
//! builders without the registry cant gate, edge safeguards, the residual
//! flank cap, and the stick collision / cone-frustum gates. Request fields:
//!
//! ```text
//! mode?: "auto" | "manualNarrowEscape" | "manualBroadCavity",
//! isPreview?: boolean, probeNormal?: Vec3, wasGrazedSteepFlank?: boolean,
//! residualFlankCapMm?: number, hasWarmSdfCache?: boolean
//! ```
//!
//! Not ported here: the Tier 4a / Pass 2b `probeAngledShortBridge` callers in
//! `autoPlace.ts`, and the overhang-flavoured rescue exclusion (all stay JS).

use std::collections::HashSet;
use std::f64::consts::{PI, TAU};
use std::sync::atomic::{AtomicU64, Ordering};

use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::draft::NativeDraft;
use super::geometry::{self, PreparedGeometry};
use super::protocol::{
    ContactConeEntity, DraftSnapshotDto, JointEntity, SegmentEntity, SupportTipProfile, Vec3,
};
use super::tip_conflict::TipConflictEntryDto;
use super::tip_index::{PlacedTipEntry, TipConflictOptions, TipSpatialIndex};
use crate::placement_session::STATUS_OK;

// ---------------------------------------------------------------------------
// JS constants (useTrunkPlacement.ts / CollisionUtils.ts / twig+stick builders)
// ---------------------------------------------------------------------------

const BELOW_EPS_MM: f64 = 0.1;
const FLOOR_Z_MIN: f64 = 0.35;
const MAX_HIT_SCAN: usize = 64;
const NEAR_RADII_MM: [f64; 4] = [0.0, 0.75, 1.5, 2.25];
const TWIG_REACH_STEP_MM: f64 = 0.75;
const TWIG_REACH_MIN_MM: f64 = 2.25;

const MAX_CONE_AXIS_DEVIATION_DEG: f64 = 30.0;
const TWIG_JOINT_DISK_DIAMETER_MULTIPLIER: f64 = 1.10;
const TWIG_JOINT_SURFACE_CLEARANCE_MM: f64 = 0.05;
const JOINT_DIAMETER_OFFSET_MM: f64 = 0.1;
const MAX_TWIG_SHAFT_ANGLE_DEG: f64 = 45.0;
const MAX_STICK_SHAFT_ANGLE_DEG: f64 = 20.0;
const DEFAULT_THIN_WALL_MAX_PROBE_MM: f64 = 0.80;
const MIN_CONE_LENGTH_MM: f64 = 0.1;
const CONE_GAP_CLEARANCE_MM: f64 = 0.1;

const RAY_ORIGIN_EPS_MM: f64 = 0.02;
const WHISKER_DIAGONAL: f64 = 0.7071067811865476;
const WHISKER_OFFSETS: [(f64, f64); 8] = [
    (1.0, 0.0),
    (-1.0, 0.0),
    (0.0, 1.0),
    (0.0, -1.0),
    (WHISKER_DIAGONAL, WHISKER_DIAGONAL),
    (-WHISKER_DIAGONAL, WHISKER_DIAGONAL),
    (WHISKER_DIAGONAL, -WHISKER_DIAGONAL),
    (-WHISKER_DIAGONAL, -WHISKER_DIAGONAL),
];

// ---------------------------------------------------------------------------
// Request / response DTOs
// ---------------------------------------------------------------------------

fn d_cutoff() -> f64 {
    5.0
}
fn d_tip_contact() -> f64 {
    0.3
}
fn d_one() -> f64 {
    1.0
}
fn d_tip_length() -> f64 {
    2.5
}
fn d_tip_penetration() -> f64 {
    0.1
}
fn d_disk_thickness() -> f64 {
    0.1
}
fn d_max_standoff() -> f64 {
    1.5
}
fn d_standoff_threshold() -> f64 {
    PI / 4.0
}
fn d_max_deviation() -> f64 {
    MAX_CONE_AXIS_DEVIATION_DEG
}
fn d_thin_wall_probe() -> f64 {
    DEFAULT_THIN_WALL_MAX_PROBE_MM
}
fn d_true() -> bool {
    true
}

/// Live JS settings read by `buildCavityBridge`'s auto path (via `getSettings()`
/// plus `getScopedTipConeOverrides()`). Defaults match `createDefaultSettings()`.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CavityBridgeSettingsDto {
    pub stick_vs_twig_cutoff_mm: f64,
    pub tip_contact_diameter_mm: f64,
    pub tip_body_diameter_mm: f64,
    pub tip_length_mm: f64,
    pub tip_penetration_mm: f64,
    pub tip_disk_thickness_mm: f64,
    pub tip_max_standoff_mm: f64,
    pub tip_standoff_angle_threshold: f64,
    pub shaft_diameter_mm: f64,
    /// `getScopedTipConeOverrides()?.maxConeAxisDeviationDeg ?? 30` (stick only;
    /// `buildTwig` always clamps at the default 30 degrees).
    pub max_cone_axis_deviation_deg: f64,
    pub edge_safeguards: bool,
    pub thin_wall_max_probe_mm: f64,
    /// Cull back-facing hits in the downward cavity scan (JS `FrontSide`
    /// material). Set false for a `DoubleSide` model mesh.
    pub scan_front_face_only: bool,
}

impl Default for CavityBridgeSettingsDto {
    fn default() -> Self {
        Self {
            stick_vs_twig_cutoff_mm: d_cutoff(),
            tip_contact_diameter_mm: d_tip_contact(),
            tip_body_diameter_mm: d_one(),
            tip_length_mm: d_tip_length(),
            tip_penetration_mm: d_tip_penetration(),
            tip_disk_thickness_mm: d_disk_thickness(),
            tip_max_standoff_mm: d_max_standoff(),
            tip_standoff_angle_threshold: d_standoff_threshold(),
            shaft_diameter_mm: d_one(),
            max_cone_axis_deviation_deg: d_max_deviation(),
            edge_safeguards: d_true(),
            thin_wall_max_probe_mm: d_thin_wall_probe(),
            scan_front_face_only: d_true(),
        }
    }
}

fn d_auto_mode() -> String {
    "auto".to_string()
}

/// Request for the stateless `build_cavity_bridge` op.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildCavityBridgeRequest {
    pub cache_key: String,
    pub tip_pos: Vec3,
    pub tip_normal: Vec3,
    pub model_id: String,
    #[serde(default)]
    pub shaft_diameter_mm: Option<f64>,
    #[serde(default)]
    pub tip_contact_diameter_mm: Option<f64>,
    #[serde(default)]
    pub origin: Option<String>,
    /// Optional deterministic seed for entity/child ids. When omitted the op
    /// generates a unique `cavity-bridge-<n>` seed per call.
    #[serde(default)]
    pub id_seed: Option<String>,
    /// `buildCavityBridge` mode: `"auto"` (default) or one of the manual
    /// cavity bridge modes.
    #[serde(default = "d_auto_mode")]
    pub mode: String,
    /// `options.isPreview === true` (manual modes).
    #[serde(default)]
    pub is_preview: bool,
    /// `options.probeNormal ?? tipNormal` (manual narrow escape).
    #[serde(default)]
    pub probe_normal: Option<Vec3>,
    /// `options.wasGrazedSteepFlank === true`: fall back to the broad vertical
    /// floor search when the narrow probe finds nothing.
    #[serde(default)]
    pub was_grazed_steep_flank: bool,
    /// `options.residualFlankCapMm`: residual flank thin-wall cap on the
    /// endpoint closest to the tip.
    #[serde(default)]
    pub residual_flank_cap_mm: Option<f64>,
    /// `hasWarmSDFCache(mesh)` at call time; false selects the probe's
    /// read-only BVH parity interior test and the cold stick preview path.
    #[serde(default = "d_true")]
    pub has_warm_sdf_cache: bool,
    #[serde(default)]
    pub settings: CavityBridgeSettingsDto,
}

/// Entity returned by `buildCavityBridge`'s auto path.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CavityBridgeResult {
    /// `"twig"` for short bridges (`span <= cutoff`), `"stick"` otherwise.
    pub kind: String,
    /// `Twig` or `Stick` shape from `src/supports/types.ts`.
    pub entity: Value,
}

fn d_angled_min_span() -> f64 {
    0.8
}
fn d_angled_max_span() -> f64 {
    5.0
}
fn d_angled_min_drop_z() -> f64 {
    0.5
}
fn d_angled_max_cant() -> f64 {
    45.0
}
fn d_angled_min_ray_normal_dot() -> f64 {
    -0.15
}
fn d_angled_min_floor_normal_z() -> f64 {
    -0.2
}

/// Request for the stateless `probe_angled_bridge` op — the non-overhang
/// angled short-bridge cavity rescue from `placeOneCandidate`'s
/// `tryCavityBridgeRescue` (`autoPlace.ts`).
///
/// Mirrors `probeAngledShortBridge` (`shortBridgeProbe.ts`) plus the
/// `isBridgeClear` callback and the follow-up `buildTwig` call. `tipEntries`
/// is the bounded nearby snapshot from `PlacedTipSpatialIndex` (omitted when
/// the caller has no tip index); `draft` is the current draft snapshot used by
/// `leafConeCrossesSupports`. Callers may send only the local subset: every
/// support member whose taper-path bounds can intersect the probe window
/// `tipPos ± (maxSpanMm + max(0.05, twigRadiusMm) + 0.05 + epsilon)` with the
/// endpoints/cone/leaf/brace fields that crossing check reads, plus the knots
/// and roots those members reference (the JS wrapper trims to this subset).
/// When a landing clears, the op builds the twig entity with the same math as
/// `buildTwig` (including its collision gate, but not the registry verticality
/// gate, matching the JS direct `buildTwig` call).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeAngledBridgeRequest {
    pub cache_key: String,
    pub tip_pos: Vec3,
    pub tip_normal: Vec3,
    pub model_id: String,
    /// `cappedBridgeTip * 0.5` from the caller.
    pub twig_radius_mm: f64,
    #[serde(default = "d_angled_min_span")]
    pub min_span_mm: f64,
    #[serde(default = "d_angled_max_span")]
    pub max_span_mm: f64,
    #[serde(default = "d_angled_min_drop_z")]
    pub min_drop_z_mm: f64,
    #[serde(default = "d_angled_max_cant")]
    pub max_cant_deg: f64,
    #[serde(default = "d_true")]
    pub require_interior_backing: bool,
    #[serde(default)]
    pub offsets_mm: Option<Vec<f64>>,
    #[serde(default)]
    pub radii_mm: Option<Vec<f64>>,
    #[serde(default)]
    pub angles_deg: Option<Vec<f64>>,
    #[serde(default)]
    pub extra_angles_deg: Vec<f64>,
    #[serde(default = "d_angled_min_ray_normal_dot")]
    pub min_ray_normal_dot: f64,
    #[serde(default = "d_angled_min_floor_normal_z")]
    pub min_floor_normal_z: f64,
    #[serde(default)]
    pub tip_entries: Option<Vec<TipConflictEntryDto>>,
    #[serde(default)]
    pub exclude_entity_ids: Vec<String>,
    pub draft: DraftSnapshotDto,
    /// `cappedBridgeTip` (`buildTwig`'s `tipContactDiameterMm`).
    pub tip_contact_diameter_mm: f64,
    #[serde(default)]
    pub origin: Option<String>,
    #[serde(default)]
    pub id_seed: Option<String>,
    #[serde(default)]
    pub settings: CavityBridgeSettingsDto,
}

/// Twig entity plus the landing anchor returned by `probe_angled_bridge`.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeAngledBridgeResultDto {
    pub kind: String,
    pub entity: Value,
    pub b_pos: Vec3,
    pub b_normal: Vec3,
}

static NEXT_ID_SEED: AtomicU64 = AtomicU64::new(1);

fn resolve_id_seed(request: &BuildCavityBridgeRequest) -> String {
    match request.id_seed.as_deref() {
        Some(seed) if !seed.is_empty() => seed.to_string(),
        _ => format!("cavity-bridge-{}", NEXT_ID_SEED.fetch_add(1, Ordering::Relaxed)),
    }
}

fn resolve_probe_id_seed(request: &ProbeAngledBridgeRequest) -> String {
    match request.id_seed.as_deref() {
        Some(seed) if !seed.is_empty() => seed.to_string(),
        _ => format!("angled-bridge-{}", NEXT_ID_SEED.fetch_add(1, Ordering::Relaxed)),
    }
}

// Entity DTOs matching JS `Twig` / `Stick` shapes exactly.

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CavityDiskProfileDto {
    #[serde(rename = "type")]
    pub profile_type: String,
    pub disk_thickness_mm: f64,
    pub max_standoff_mm: f64,
    pub standoff_angle_threshold: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_safe_penetration_mm: Option<f64>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CavityContactDiskDto {
    pub id: String,
    pub pos: Vec3,
    pub surface_normal: Vec3,
    pub cone_axis: Vec3,
    pub disk_length_override: f64,
    pub profile: CavityDiskProfileDto,
    pub contact_diameter_mm: f64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CavityTwigEntityDto {
    pub id: String,
    pub model_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
    pub segments: Vec<SegmentEntity>,
    pub contact_disk_a: CavityContactDiskDto,
    pub contact_disk_b: CavityContactDiskDto,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CavityStickEntityDto {
    pub id: String,
    pub model_id: String,
    pub segments: Vec<SegmentEntity>,
    pub contact_cone_a: ContactConeEntity,
    pub contact_cone_b: ContactConeEntity,
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

/// Execute one `build_cavity_bridge` request against prepared geometry.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildCavityBridgesBatchRequest {
    pub cache_key: String,
    pub items: Vec<BuildCavityBridgeRequest>,
}

pub fn handle(geometry: &PreparedGeometry, request: BuildCavityBridgeRequest) -> Value {
    let bridge = build_cavity_bridge(geometry, &request);
    json!({ "status": STATUS_OK, "result": { "bridge": bridge } })
}

pub fn handle_batch(geometry: &PreparedGeometry, request: BuildCavityBridgesBatchRequest) -> Value {
    let results: Vec<Option<CavityBridgeResult>> = request
        .items
        .par_iter()
        .map(|item| build_cavity_bridge(geometry, item))
        .collect();
    json!({ "status": STATUS_OK, "results": results })
}

/// Run `buildCavityBridge` for the requested mode.
///
/// `"auto"` mirrors the auto cavity-bridge rescue: first
/// `tryBuildBridge(0.5, 0.05, Infinity, 0.15)`, then
/// `tryBuildBridge(0.03, 0.01, 0.80, 0.02)`. `"manualNarrowEscape"` and
/// `"manualBroadCavity"` mirror the manual (hover/click) escape paths.
pub fn build_cavity_bridge(
    geometry: &PreparedGeometry,
    request: &BuildCavityBridgeRequest,
) -> Option<CavityBridgeResult> {
    let id_seed = resolve_id_seed(request);
    match request.mode.as_str() {
        "manualNarrowEscape" => build_manual_narrow_escape(geometry, request, &id_seed),
        "manualBroadCavity" => {
            build_manual_broad_cavity(geometry, request, &id_seed, request.tip_normal)
        }
        _ => try_build_bridge(geometry, request, &id_seed, 0.5, 0.05, f64::INFINITY, 0.15)
            .or_else(|| try_build_bridge(geometry, request, &id_seed, 0.03, 0.01, 0.80, 0.02)),
    }
}

// ---------------------------------------------------------------------------
// Candidate scan
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug)]
struct Candidate {
    point: Vec3,
    normal: Vec3,
}

struct ScanDownResult {
    floor: Option<Candidate>,
    first: Option<Candidate>,
}

struct SearchResult {
    hit: Option<Candidate>,
    used_extended_reach: bool,
}

#[derive(Clone, Copy, Debug)]
struct RayHit {
    t: f64,
    face: u32,
    point: Vec3,
}

#[inline]
fn sub(a: Vec3, b: Vec3) -> Vec3 {
    Vec3::new(a.x - b.x, a.y - b.y, a.z - b.z)
}

#[inline]
fn dot(a: Vec3, b: Vec3) -> f64 {
    a.x * b.x + a.y * b.y + a.z * b.z
}

#[inline]
fn cross(a: Vec3, b: Vec3) -> Vec3 {
    Vec3::new(
        a.y * b.z - a.z * b.y,
        a.z * b.x - a.x * b.z,
        a.x * b.y - a.y * b.x,
    )
}

#[inline]
fn hypot3(v: Vec3) -> f64 {
    v.x.hypot(v.y).hypot(v.z)
}

#[inline]
fn dist(a: Vec3, b: Vec3) -> f64 {
    hypot3(sub(a, b))
}

/// `THREE.Vector3.prototype.normalize` — divide by `length() || 1`.
#[inline]
fn three_normalize(v: Vec3) -> Vec3 {
    let l = v.len_sq().sqrt();
    if l == 0.0 || l.is_nan() {
        v
    } else {
        v.scale(1.0 / l)
    }
}

#[inline]
fn slab_interval(
    origin: Vec3,
    inv_dir: Vec3,
    min: [f32; 3],
    max: [f32; 3],
    t_min: f64,
    t_max: f64,
    dir: Vec3,
) -> Option<(f64, f64)> {
    let mut t0 = t_min;
    let mut t1 = t_max;
    let o = [origin.x, origin.y, origin.z];
    let d = [dir.x, dir.y, dir.z];
    let inv = [inv_dir.x, inv_dir.y, inv_dir.z];
    for axis in 0..3 {
        let mn = min[axis] as f64;
        let mx = max[axis] as f64;
        if d[axis].abs() < 1e-30 {
            if o[axis] < mn || o[axis] > mx {
                return None;
            }
            continue;
        }
        let a = (mn - o[axis]) * inv[axis];
        let b = (mx - o[axis]) * inv[axis];
        let (lo, hi) = if a <= b { (a, b) } else { (b, a) };
        if lo > t0 {
            t0 = lo;
        }
        if hi < t1 {
            t1 = hi;
        }
        if t0 > t1 {
            return None;
        }
    }
    Some((t0, t1))
}

/// Möller–Trumbore ray/triangle in f64; returns `t >= 0` (same as geometry.rs).
fn ray_tri_f64(origin: Vec3, dir: Vec3, a: Vec3, b: Vec3, c: Vec3) -> Option<f64> {
    const EPS: f64 = 1e-12;
    let e1 = sub(b, a);
    let e2 = sub(c, a);
    let p = cross(dir, e2);
    let det = dot(e1, p);
    if det.abs() < EPS {
        return None;
    }
    let inv_det = 1.0 / det;
    let s = sub(origin, a);
    let u = dot(s, p) * inv_det;
    if !(0.0..=1.0).contains(&u) {
        return None;
    }
    let q = cross(s, e1);
    let v = dot(dir, q) * inv_det;
    if v < 0.0 || u + v > 1.0 {
        return None;
    }
    let t = dot(e2, q) * inv_det;
    if t >= 0.0 {
        Some(t)
    } else {
        None
    }
}

/// All `t >= 0` hits along the ray, sorted by `t`. Matches `THREE.Raycaster`:
/// a triangle with `direction.dot(normal) == 0` (parallel) never intersects;
/// `front_face_only` (`FrontSide` material) also culls back faces where
/// `dot(dir, world_outward_normal) > 0` (Three tests this in local space, which
/// has the same sign under any affine transform).
fn ray_all_hits(
    geometry: &PreparedGeometry,
    origin: Vec3,
    dir: Vec3,
    front_face_only: bool,
) -> Vec<RayHit> {
    let layout = geometry.bvh.gpu_layout();
    if layout.nodes.is_empty() {
        return Vec::new();
    }
    let inv_dir = Vec3::new(1.0 / dir.x, 1.0 / dir.y, 1.0 / dir.z);
    let mut out = Vec::new();
    let mut stack = [0u32; 128];
    let mut overflow: Vec<u32> = Vec::new();
    stack[0] = layout.root;
    let mut sp = 1usize;
    while sp > 0 || !overflow.is_empty() {
        let index = if let Some(v) = overflow.pop() {
            v
        } else {
            sp -= 1;
            stack[sp]
        };
        let node = &layout.nodes[index as usize];
        if slab_interval(origin, inv_dir, node.min, node.max, 0.0, f64::INFINITY, dir).is_none() {
            continue;
        }
        if node.b & layout.leaf_flag != 0 {
            let start = node.a as usize;
            let count = (node.b & !layout.leaf_flag) as usize;
            for &face in &layout.faces[start..start + count] {
                let (a, b, c) = geometry::face_triangle(geometry, face);
                let Some(t) = ray_tri_f64(origin, dir, a, b, c) else {
                    continue;
                };
                if t < 0.0 {
                    continue;
                }
                let Some(normal) = geometry::face_outward_normal(geometry, face) else {
                    continue;
                };
                let normal_dot = dot(dir, normal);
                if normal_dot == 0.0 || (front_face_only && normal_dot > 0.0) {
                    continue;
                }
                out.push(RayHit {
                    t,
                    face,
                    point: Vec3::new(
                        origin.x + dir.x * t,
                        origin.y + dir.y * t,
                        origin.z + dir.z * t,
                    ),
                });
            }
        } else if sp + 2 <= stack.len() {
            stack[sp] = node.a;
            stack[sp + 1] = node.b;
            sp += 2;
        } else {
            overflow.push(node.a);
            overflow.push(node.b);
        }
    }
    out.sort_by(|a, b| a.t.partial_cmp(&b.t).unwrap_or(std::cmp::Ordering::Equal));
    out
}

/// `scanDown` from `buildCavityBridge`.
fn scan_down(
    geometry: &PreparedGeometry,
    tip_z: f64,
    origin_x: f64,
    origin_y: f64,
    origin_z: f64,
    front_face_only: bool,
) -> ScanDownResult {
    let hits = ray_all_hits(
        geometry,
        Vec3::new(origin_x, origin_y, origin_z),
        Vec3::new(0.0, 0.0, -1.0),
        front_face_only,
    );
    let mut floor = None;
    let mut first = None;
    let mut scanned = 0usize;
    for hit in &hits {
        scanned += 1;
        if scanned > MAX_HIT_SCAN {
            break;
        }
        if hit.point.z >= tip_z - BELOW_EPS_MM {
            continue;
        }
        let normal = geometry::face_outward_normal(geometry, hit.face)
            .unwrap_or(Vec3::new(0.0, 0.0, 1.0));
        let candidate = Candidate {
            point: hit.point,
            normal,
        };
        if first.is_none() {
            first = Some(candidate);
        }
        if normal.z >= FLOOR_Z_MIN {
            floor = Some(candidate);
            break;
        }
    }
    ScanDownResult { floor, first }
}

/// `runSearch` from `buildCavityBridge`.
fn run_search(
    geometry: &PreparedGeometry,
    tip_z: f64,
    base_origin: Vec3,
    radii: &[f64],
    front_face_only: bool,
) -> SearchResult {
    let mut first_below: Option<Candidate> = None;
    for &radius_mm in radii {
        let steps = if radius_mm == 0.0 { 1usize } else { 8usize };
        for i in 0..steps {
            let angle = (i as f64 / steps as f64) * TAU;
            let scan = scan_down(
                geometry,
                tip_z,
                base_origin.x + angle.cos() * radius_mm,
                base_origin.y + angle.sin() * radius_mm,
                base_origin.z,
                front_face_only,
            );
            if let Some(floor) = scan.floor {
                return SearchResult {
                    hit: Some(floor),
                    used_extended_reach: radius_mm > TWIG_REACH_MIN_MM,
                };
            }
            if first_below.is_none() {
                if let Some(first) = scan.first {
                    first_below = Some(first);
                }
            }
        }
    }
    SearchResult {
        hit: first_below,
        used_extended_reach: false,
    }
}

/// `twigReachRadii` from `buildCavityBridge`'s auto branch.
fn twig_reach_radii(cutoff: f64) -> Vec<f64> {
    if !cutoff.is_finite() {
        return Vec::new();
    }
    let raw = (cutoff / TWIG_REACH_STEP_MM).floor();
    if !(raw > 0.0) {
        return Vec::new();
    }
    (0..raw as usize)
        .map(|i| TWIG_REACH_STEP_MM * (i as f64 + 1.0))
        .filter(|r| *r > TWIG_REACH_MIN_MM)
        .collect()
}

// ---------------------------------------------------------------------------
// Type selection & collision ports
// ---------------------------------------------------------------------------

fn select_type_for_contact_span(span_mm: f64, cutoff_mm: f64) -> Option<&'static str> {
    if !span_mm.is_finite() {
        return None;
    }
    if span_mm <= cutoff_mm {
        Some("twig")
    } else {
        Some("stick")
    }
}

fn bridge_may_land_sideways(
    kind: &str,
    dist_mm: f64,
    cutoff_mm: f64,
    reached_sideways: bool,
) -> bool {
    if !reached_sideways {
        return true;
    }
    if dist_mm <= cutoff_mm {
        return true;
    }
    // Twig declares mayReachSideways: true; stick declares false.
    kind == "twig"
}

/// `checkShaftCollision`: first hit `distance` (measured from the ray origin)
/// across the center + 8 whisker rays, or `None`. Mirrors `CollisionUtils.ts`
/// (double-sided raycasts, `near = 0`, `far = length - eps`).
fn check_shaft_collision_distance(
    geometry: &PreparedGeometry,
    start: Vec3,
    end: Vec3,
    radius: f64,
) -> Option<f64> {
    let delta = sub(end, start);
    let length = hypot3(delta);
    if length < 0.1 {
        return None;
    }
    let dir = delta.scale(1.0 / length);
    let eps = RAY_ORIGIN_EPS_MM.min((length * 0.1).max(0.0));
    let max_ray_distance = (length - eps).max(0.0);

    let cast_first = |origin: Vec3| -> Option<f64> {
        let point = geometry::ray_first_hit_point(geometry, origin, dir, 0.0, max_ray_distance)?;
        Some(dot(sub(point, origin), dir))
    };

    let center_origin = Vec3::new(
        start.x + dir.x * eps,
        start.y + dir.y * eps,
        start.z + dir.z * eps,
    );
    if let Some(distance) = cast_first(center_origin) {
        return Some(distance);
    }

    let world_up = Vec3::new(0.0, 1.0, 0.0);
    let world_right = Vec3::new(1.0, 0.0, 0.0);
    let arbitrary = if dot(dir, world_up).abs() > 0.9 {
        world_right
    } else {
        world_up
    };
    let perp1 = three_normalize(cross(dir, arbitrary));
    let perp2 = three_normalize(cross(dir, perp1));

    for (u, v) in WHISKER_OFFSETS {
        let ox = (perp1.x * u + perp2.x * v) * radius;
        let oy = (perp1.y * u + perp2.y * v) * radius;
        let oz = (perp1.z * u + perp2.z * v) * radius;
        let origin = Vec3::new(
            start.x + ox + dir.x * eps,
            start.y + oy + dir.y * eps,
            start.z + oz + dir.z * eps,
        );
        if let Some(distance) = cast_first(origin) {
            return Some(distance);
        }
    }
    None
}

/// `checkShaftCollision(...).hit`.
fn check_shaft_collision_hit(
    geometry: &PreparedGeometry,
    start: Vec3,
    end: Vec3,
    radius: f64,
) -> bool {
    check_shaft_collision_distance(geometry, start, end, radius).is_some()
}

/// `checkShortBridgeCollision(...).hit` from `CollisionUtils.ts`.
fn check_short_bridge_collision(
    geometry: &PreparedGeometry,
    start: Vec3,
    end: Vec3,
    radius: f64,
) -> bool {
    let delta = sub(end, start);
    let length = hypot3(delta);
    let inset = (radius + 0.1).min(length * 0.35);
    if length <= inset * 2.2 {
        return false;
    }
    let u = delta.scale(1.0 / length);
    let start_inset = Vec3::new(
        start.x + u.x * inset,
        start.y + u.y * inset,
        start.z + u.z * inset,
    );
    let end_inset = Vec3::new(
        end.x - u.x * inset,
        end.y - u.y * inset,
        end.z - u.z * inset,
    );
    check_shaft_collision_hit(geometry, start_inset, end_inset, radius)
}

// ---------------------------------------------------------------------------
// Bridge builders (buildTwig / buildStick for the auto bridge path)
// ---------------------------------------------------------------------------

struct BuiltBridge {
    kind: &'static str,
    entity: Value,
    segment_start: Vec3,
    segment_end: Vec3,
    segment_diameter: f64,
}

/// `swap = aPos.z > bPos.z || (aPos.z === bPos.z && (aPos.y > bPos.y || (aPos.y === bPos.y && aPos.x > bPos.x)))`
fn swap_endpoints(a_pos: Vec3, b_pos: Vec3) -> bool {
    a_pos.z > b_pos.z
        || (a_pos.z == b_pos.z
            && (a_pos.y > b_pos.y || (a_pos.y == b_pos.y && a_pos.x > b_pos.x)))
}

/// `shaftVerticalCos` from `shaftVerticality.ts`.
fn shaft_vertical_cos(a: Vec3, b: Vec3) -> f64 {
    let vx = b.x - a.x;
    let vy = b.y - a.y;
    let vz = b.z - a.z;
    let len = vx.hypot(vy).hypot(vz);
    if len < 1e-6 {
        1.0
    } else {
        vz.abs() / len
    }
}

/// `twigDiskJointStandoff` from `twigJointStandoff.ts`.
fn twig_disk_joint_standoff(
    surface_normal: Vec3,
    cone_axis: Vec3,
    profile: &SupportTipProfile,
    joint_diameter_mm: f64,
) -> f64 {
    let angle_based = geometry::calculate_disk_thickness(surface_normal, cone_axis, profile);
    let radius_based = joint_diameter_mm / 2.0 + TWIG_JOINT_SURFACE_CLEARANCE_MM;
    angle_based.max(radius_based)
}

/// Port of `buildTwig` entity construction for two contacts. Does not apply
/// the registered twig verticality gate or the `buildTwig` mesh collision
/// check; `build_twig_bridge` (auto cavity bridge) and the angled probe each
/// add the gates their JS caller applies.
fn build_twig_entity(
    geometry: &PreparedGeometry,
    request: &BuildCavityBridgeRequest,
    id_seed: &str,
    a_pos: Vec3,
    a_normal: Vec3,
    b_pos: Vec3,
    b_normal: Vec3,
) -> Option<BuiltBridge> {
    let s = &request.settings;

    let disk_profile_math = SupportTipProfile {
        profile_type: Some("disk".to_string()),
        disk_thickness_mm: Some(s.tip_disk_thickness_mm),
        max_standoff_mm: Some(s.tip_max_standoff_mm),
        standoff_angle_threshold: Some(s.tip_standoff_angle_threshold),
        ..Default::default()
    };

    let tip_contact = request
        .tip_contact_diameter_mm
        .unwrap_or(s.tip_contact_diameter_mm);
    let disk_contact_diameter = tip_contact * 0.9;
    let disk_contact_diameter_b = disk_contact_diameter;
    let joint_diameter_a = disk_contact_diameter * TWIG_JOINT_DISK_DIAMETER_MULTIPLIER;
    let joint_diameter_b = disk_contact_diameter_b * TWIG_JOINT_DISK_DIAMETER_MULTIPLIER;
    let shaft_diameter = disk_contact_diameter;

    let mut axis_a = sub(b_pos, a_pos);
    if axis_a.len_sq() < 0.000001 {
        axis_a = Vec3::new(0.0, 0.0, 1.0);
    }
    axis_a = three_normalize(axis_a);
    let mut axis_b = axis_a.scale(-1.0);

    let clamped_axis_a = geometry::clamp_cone_axis_deviation_from_surface_normal(
        a_normal,
        axis_a,
        MAX_CONE_AXIS_DEVIATION_DEG,
    );
    axis_a = clamped_axis_a;
    let clamped_axis_b = geometry::clamp_cone_axis_deviation_from_surface_normal(
        b_normal,
        axis_b,
        MAX_CONE_AXIS_DEVIATION_DEG,
    );
    axis_b = clamped_axis_b;

    let raw_thickness_a =
        twig_disk_joint_standoff(a_normal, axis_a, &disk_profile_math, joint_diameter_a);
    let raw_thickness_b =
        twig_disk_joint_standoff(b_normal, axis_b, &disk_profile_math, joint_diameter_b);
    let span_mm = dist(a_pos, b_pos);
    let max_short_standoff = if span_mm > 1e-4 {
        span_mm * 0.4
    } else {
        f64::INFINITY
    };
    let disk_thickness_a = raw_thickness_a.min(max_short_standoff);
    let disk_thickness_b = raw_thickness_b.min(max_short_standoff);

    let joint_pos_a = Vec3::new(
        a_pos.x + a_normal.x * disk_thickness_a,
        a_pos.y + a_normal.y * disk_thickness_a,
        a_pos.z + a_normal.z * disk_thickness_a,
    );
    let joint_pos_b = Vec3::new(
        b_pos.x + b_normal.x * disk_thickness_b,
        b_pos.y + b_normal.y * disk_thickness_b,
        b_pos.z + b_normal.z * disk_thickness_b,
    );

    let swap = swap_endpoints(a_pos, b_pos);

    let run_edge_safeguards = s.edge_safeguards;
    let cap_a = if run_edge_safeguards {
        geometry::compute_thin_wall_max_safe_penetration_mm(
            geometry,
            a_pos,
            a_normal,
            s.thin_wall_max_probe_mm,
        )
    } else {
        None
    };
    let cap_b = if run_edge_safeguards {
        geometry::compute_thin_wall_max_safe_penetration_mm(
            geometry,
            b_pos,
            b_normal,
            s.thin_wall_max_probe_mm,
        )
    } else {
        None
    };

    let profile_a = CavityDiskProfileDto {
        profile_type: "disk".to_string(),
        disk_thickness_mm: s.tip_disk_thickness_mm,
        max_standoff_mm: s.tip_max_standoff_mm,
        standoff_angle_threshold: s.tip_standoff_angle_threshold,
        max_safe_penetration_mm: cap_a,
    };
    let profile_b = CavityDiskProfileDto {
        profile_type: "disk".to_string(),
        disk_thickness_mm: s.tip_disk_thickness_mm,
        max_standoff_mm: s.tip_max_standoff_mm,
        standoff_angle_threshold: s.tip_standoff_angle_threshold,
        max_safe_penetration_mm: cap_b,
    };

    let joint_a = JointEntity {
        id: format!("{id_seed}:jointA"),
        pos: joint_pos_a,
        diameter: joint_diameter_a,
    };
    let joint_b = JointEntity {
        id: format!("{id_seed}:jointB"),
        pos: joint_pos_b,
        diameter: joint_diameter_b,
    };

    let (bottom_joint, top_joint) = if swap {
        (joint_b.clone(), joint_a.clone())
    } else {
        (joint_a.clone(), joint_b.clone())
    };
    let segment = SegmentEntity {
        id: format!("{id_seed}:segment"),
        diameter: shaft_diameter,
        bottom_joint: Some(bottom_joint),
        top_joint: Some(top_joint),
        segment_type: None,
        control_point1: None,
        control_point2: None,
    };

    let disk_a = CavityContactDiskDto {
        id: format!("{id_seed}:diskA"),
        pos: a_pos,
        surface_normal: a_normal,
        cone_axis: axis_a,
        disk_length_override: disk_thickness_a,
        profile: profile_a,
        contact_diameter_mm: disk_contact_diameter,
    };
    let disk_b = CavityContactDiskDto {
        id: format!("{id_seed}:diskB"),
        pos: b_pos,
        surface_normal: b_normal,
        cone_axis: axis_b,
        disk_length_override: disk_thickness_b,
        profile: profile_b,
        contact_diameter_mm: disk_contact_diameter_b,
    };
    let (contact_disk_a, contact_disk_b) = if swap {
        (disk_b, disk_a)
    } else {
        (disk_a, disk_b)
    };

    let entity = CavityTwigEntityDto {
        id: id_seed.to_string(),
        model_id: request.model_id.clone(),
        origin: request.origin.clone(),
        segments: vec![segment],
        contact_disk_a,
        contact_disk_b,
    };

    let (segment_start, segment_end) = if swap {
        (joint_pos_b, joint_pos_a)
    } else {
        (joint_pos_a, joint_pos_b)
    };
    Some(BuiltBridge {
        kind: "twig",
        entity: serde_json::to_value(&entity).ok()?,
        segment_start,
        segment_end,
        segment_diameter: shaft_diameter,
    })
}

/// Port of `buildTwig` + the twig registration verticality gate, for the
/// contacts selected by `buildCavityBridge`'s auto path and the manual broad
/// cavity path (the manual narrow path passes `manual: true` and skips it).
fn build_twig_bridge(
    geometry: &PreparedGeometry,
    request: &BuildCavityBridgeRequest,
    id_seed: &str,
    a_pos: Vec3,
    a_normal: Vec3,
    b_pos: Vec3,
    b_normal: Vec3,
) -> Option<BuiltBridge> {
    let built = build_twig_entity(
        geometry, request, id_seed, a_pos, a_normal, b_pos, b_normal,
    )?;
    // Registered twig builder gate: `isTwigShaftVerticalEnough`.
    let min_cos = MAX_TWIG_SHAFT_ANGLE_DEG.to_radians().cos();
    if shaft_vertical_cos(built.segment_start, built.segment_end) < min_cos {
        return None;
    }
    Some(built)
}

/// `clampConeLengthToFreeGap` from `stickBuilder.ts`.
fn clamp_cone_length_to_free_gap(
    geometry: &PreparedGeometry,
    start: Vec3,
    axis: Vec3,
    length_mm: f64,
) -> f64 {
    if length_mm <= MIN_CONE_LENGTH_MM {
        return length_mm;
    }
    let end = Vec3::new(
        start.x + axis.x * length_mm,
        start.y + axis.y * length_mm,
        start.z + axis.z * length_mm,
    );
    match check_shaft_collision_distance(geometry, start, end, 0.0) {
        Some(distance) => MIN_CONE_LENGTH_MM.max(length_mm.min(distance - CONE_GAP_CLEARANCE_MM)),
        None => length_mm,
    }
}

#[inline]
fn normalize_or_fallback_1e6(v: Vec3, fallback: Vec3) -> Vec3 {
    if v.len_sq() < 0.000001 {
        three_normalize(fallback)
    } else {
        three_normalize(v)
    }
}

/// Port of `buildStick` + the stick registration verticality gate, for the
/// contacts selected by `buildCavityBridge`'s auto path. `origin` is never
/// forwarded by `stickRegistration`, so the built stick never carries one.
fn build_stick_bridge(
    geometry: &PreparedGeometry,
    request: &BuildCavityBridgeRequest,
    id_seed: &str,
    a_pos: Vec3,
    a_normal: Vec3,
    b_pos: Vec3,
    b_normal: Vec3,
    mesh_present: bool,
) -> Option<BuiltBridge> {
    let s = &request.settings;

    let tip_contact = request
        .tip_contact_diameter_mm
        .unwrap_or(s.tip_contact_diameter_mm);
    let shaft_diameter = request.shaft_diameter_mm.unwrap_or(s.shaft_diameter_mm);

    let tip_profile = SupportTipProfile {
        profile_type: Some("disk".to_string()),
        contact_diameter_mm: tip_contact,
        body_diameter_mm: if request.shaft_diameter_mm.is_some() {
            shaft_diameter
        } else {
            s.tip_body_diameter_mm
        },
        length_mm: s.tip_length_mm,
        penetration_mm: s.tip_penetration_mm,
        disk_thickness_mm: Some(s.tip_disk_thickness_mm),
        max_standoff_mm: Some(s.tip_max_standoff_mm),
        standoff_angle_threshold: Some(s.tip_standoff_angle_threshold),
        ..Default::default()
    };

    let joint_diameter = shaft_diameter + JOINT_DIAMETER_OFFSET_MM;

    let surface_normal_a = normalize_or_fallback_1e6(a_normal, Vec3::new(0.0, 0.0, 1.0));
    let surface_normal_b = normalize_or_fallback_1e6(b_normal, Vec3::new(0.0, 0.0, 1.0));

    let mut cone_axis_a = sub(b_pos, a_pos);
    if cone_axis_a.len_sq() < 0.000001 {
        cone_axis_a = surface_normal_a;
    }
    cone_axis_a = three_normalize(cone_axis_a);
    let mut cone_axis_b = cone_axis_a.scale(-1.0);

    let max_dev_deg = s.max_cone_axis_deviation_deg;
    let mut disk_thickness_a;
    let mut disk_thickness_b;
    let mut cone_start_a;
    let mut cone_start_b;

    for _ in 0..2 {
        cone_axis_a = geometry::clamp_cone_axis_deviation_from_surface_normal(
            surface_normal_a,
            cone_axis_a,
            max_dev_deg,
        );
        cone_axis_b = geometry::clamp_cone_axis_deviation_from_surface_normal(
            surface_normal_b,
            cone_axis_b,
            max_dev_deg,
        );
        disk_thickness_a = geometry::calculate_disk_thickness(surface_normal_a, cone_axis_a, &tip_profile);
        disk_thickness_b = geometry::calculate_disk_thickness(surface_normal_b, cone_axis_b, &tip_profile);
        cone_start_a = Vec3::new(
            a_pos.x + surface_normal_a.x * disk_thickness_a,
            a_pos.y + surface_normal_a.y * disk_thickness_a,
            a_pos.z + surface_normal_a.z * disk_thickness_a,
        );
        cone_start_b = Vec3::new(
            b_pos.x + surface_normal_b.x * disk_thickness_b,
            b_pos.y + surface_normal_b.y * disk_thickness_b,
            b_pos.z + surface_normal_b.z * disk_thickness_b,
        );
        let mut bridge_axis = sub(cone_start_b, cone_start_a);
        if bridge_axis.len_sq() < 0.000001 {
            break;
        }
        bridge_axis = three_normalize(bridge_axis);
        cone_axis_a = bridge_axis;
        cone_axis_b = bridge_axis.scale(-1.0);
    }

    cone_axis_a = geometry::clamp_cone_axis_deviation_from_surface_normal(
        surface_normal_a,
        cone_axis_a,
        max_dev_deg,
    );
    cone_axis_b = geometry::clamp_cone_axis_deviation_from_surface_normal(
        surface_normal_b,
        cone_axis_b,
        max_dev_deg,
    );
    disk_thickness_a = geometry::calculate_disk_thickness(surface_normal_a, cone_axis_a, &tip_profile);
    disk_thickness_b = geometry::calculate_disk_thickness(surface_normal_b, cone_axis_b, &tip_profile);
    cone_start_a = Vec3::new(
        a_pos.x + surface_normal_a.x * disk_thickness_a,
        a_pos.y + surface_normal_a.y * disk_thickness_a,
        a_pos.z + surface_normal_a.z * disk_thickness_a,
    );
    cone_start_b = Vec3::new(
        b_pos.x + surface_normal_b.x * disk_thickness_b,
        b_pos.y + surface_normal_b.y * disk_thickness_b,
        b_pos.z + surface_normal_b.z * disk_thickness_b,
    );

    // buildCavityBridge never forwards an origin into stickRegistration, so the
    // stabilizer-only cone length clamp cannot apply here.
    let max_desired_cone_len = tip_profile.length_mm;
    let cone_length_a = if mesh_present {
        clamp_cone_length_to_free_gap(geometry, cone_start_a, cone_axis_a, max_desired_cone_len)
    } else {
        max_desired_cone_len
    };
    let cone_length_b = if mesh_present {
        clamp_cone_length_to_free_gap(geometry, cone_start_b, cone_axis_b, max_desired_cone_len)
    } else {
        max_desired_cone_len
    };

    let run_edge_safeguards = mesh_present && s.edge_safeguards;
    let cap_a = if run_edge_safeguards {
        geometry::compute_thin_wall_max_safe_penetration_mm(
            geometry,
            a_pos,
            surface_normal_a,
            s.thin_wall_max_probe_mm,
        )
    } else {
        None
    };
    let cap_b = if run_edge_safeguards {
        geometry::compute_thin_wall_max_safe_penetration_mm(
            geometry,
            b_pos,
            surface_normal_b,
            s.thin_wall_max_probe_mm,
        )
    } else {
        None
    };

    let mut base_profile_a = tip_profile.clone();
    if cone_length_a != tip_profile.length_mm {
        base_profile_a.length_mm = cone_length_a;
    }
    let mut profile_a = base_profile_a;
    if let Some(cap) = cap_a {
        profile_a.max_safe_penetration_mm = Some(cap);
    }
    let mut base_profile_b = tip_profile.clone();
    if cone_length_b != tip_profile.length_mm {
        base_profile_b.length_mm = cone_length_b;
    }
    let mut profile_b = base_profile_b;
    if let Some(cap) = cap_b {
        profile_b.max_safe_penetration_mm = Some(cap);
    }

    let socket_a = Vec3::new(
        cone_start_a.x + cone_axis_a.x * profile_a.length_mm,
        cone_start_a.y + cone_axis_a.y * profile_a.length_mm,
        cone_start_a.z + cone_axis_a.z * profile_a.length_mm,
    );
    let socket_b = Vec3::new(
        cone_start_b.x + cone_axis_b.x * profile_b.length_mm,
        cone_start_b.y + cone_axis_b.y * profile_b.length_mm,
        cone_start_b.z + cone_axis_b.z * profile_b.length_mm,
    );

    let joint_a = JointEntity {
        id: format!("{id_seed}:jointA"),
        pos: socket_a,
        diameter: joint_diameter,
    };
    let joint_b = JointEntity {
        id: format!("{id_seed}:jointB"),
        pos: socket_b,
        diameter: joint_diameter,
    };

    let swap = swap_endpoints(a_pos, b_pos);
    let (bottom_joint, top_joint) = if swap {
        (joint_b.clone(), joint_a.clone())
    } else {
        (joint_a.clone(), joint_b.clone())
    };
    let segment = SegmentEntity {
        id: format!("{id_seed}:segment"),
        diameter: shaft_diameter,
        bottom_joint: Some(bottom_joint),
        top_joint: Some(top_joint),
        segment_type: None,
        control_point1: None,
        control_point2: None,
    };

    let contact_cone_a = ContactConeEntity {
        id: Some(format!("{id_seed}:coneA")),
        pos: a_pos,
        normal: cone_axis_a,
        surface_normal: Some(surface_normal_a),
        cap_anchor: None,
        disk_length_override: None,
        placement_surface: None,
        profile: profile_a,
        socket_joint_id: Some(joint_a.id.clone()),
    };
    let contact_cone_b = ContactConeEntity {
        id: Some(format!("{id_seed}:coneB")),
        pos: b_pos,
        normal: cone_axis_b,
        surface_normal: Some(surface_normal_b),
        cap_anchor: None,
        disk_length_override: None,
        placement_surface: None,
        profile: profile_b,
        socket_joint_id: Some(joint_b.id.clone()),
    };
    let (contact_cone_a, contact_cone_b) = if swap {
        (contact_cone_b, contact_cone_a)
    } else {
        (contact_cone_a, contact_cone_b)
    };

    let entity = CavityStickEntityDto {
        id: id_seed.to_string(),
        model_id: request.model_id.clone(),
        segments: vec![segment],
        contact_cone_a,
        contact_cone_b,
    };

    // Registered stick builder gate: `isShaftVerticalEnough`.
    let min_cos = MAX_STICK_SHAFT_ANGLE_DEG.to_radians().cos();
    if shaft_vertical_cos(socket_a, socket_b) < min_cos {
        return None;
    }

    let (segment_start, segment_end) = if swap {
        (socket_b, socket_a)
    } else {
        (socket_a, socket_b)
    };
    Some(BuiltBridge {
        kind: "stick",
        entity: serde_json::to_value(&entity).ok()?,
        segment_start,
        segment_end,
        segment_diameter: shaft_diameter,
    })
}

// ---------------------------------------------------------------------------
// One `tryBuildBridge(offsetMm, zNudgeMm, maxSpanMm, shortMarginMm)` attempt
// ---------------------------------------------------------------------------

fn try_build_bridge(
    geometry: &PreparedGeometry,
    request: &BuildCavityBridgeRequest,
    id_seed: &str,
    offset_mm: f64,
    z_nudge_mm: f64,
    max_span_mm: f64,
    short_margin_mm: f64,
) -> Option<CavityBridgeResult> {
    let s = &request.settings;
    let tip_pos = request.tip_pos;
    let tip_normal = request.tip_normal;

    let base_origin = Vec3::new(
        tip_pos.x + tip_normal.x * offset_mm,
        tip_pos.y + tip_normal.y * offset_mm,
        tip_pos.z + tip_normal.z * offset_mm - z_nudge_mm,
    );

    let near = run_search(
        geometry,
        tip_pos.z,
        base_origin,
        &NEAR_RADII_MM,
        s.scan_front_face_only,
    );
    let mut chosen = near.hit;
    let mut reached_sideways = near.used_extended_reach;
    if chosen.is_none() {
        let wide_radii = twig_reach_radii(s.stick_vs_twig_cutoff_mm);
        let wide = run_search(
            geometry,
            tip_pos.z,
            base_origin,
            &wide_radii,
            s.scan_front_face_only,
        );
        chosen = wide.hit;
        reached_sideways = wide.used_extended_reach;
    }
    let chosen = chosen?;

    let b_pos = chosen.point;
    let b_normal = chosen.normal;

    // JS computes `Math.sqrt(dx*dx + dy*dy + dz*dz)`; use the same plain sqrt.
    let dx = tip_pos.x - b_pos.x;
    let dy = tip_pos.y - b_pos.y;
    let dz = tip_pos.z - b_pos.z;
    let dist = (dx * dx + dy * dy + dz * dz).sqrt();

    if dist > max_span_mm {
        return None;
    }

    let cutoff = s.stick_vs_twig_cutoff_mm;
    let kind = select_type_for_contact_span(dist, cutoff)?;
    let short_bridge = kind == "twig";
    if max_span_mm.is_finite() && !short_bridge {
        return None;
    }
    if !bridge_may_land_sideways(kind, dist, cutoff, reached_sideways) {
        return None;
    }

    let built = if short_bridge {
        build_twig_bridge(
            geometry,
            request,
            id_seed,
            tip_pos,
            tip_normal,
            b_pos,
            b_normal,
        )?
    } else {
        build_stick_bridge(
            geometry,
            request,
            id_seed,
            tip_pos,
            tip_normal,
            b_pos,
            b_normal,
            true,
        )?
    };

    let radius =
        built.segment_diameter / 2.0 + if short_bridge { short_margin_mm } else { 0.15 };
    let blocked = if short_bridge {
        check_short_bridge_collision(
            geometry,
            built.segment_start,
            built.segment_end,
            radius,
        )
    } else {
        geometry::is_shaft_blocked(
            geometry,
            built.segment_start,
            built.segment_end,
            radius,
        )
    };
    if blocked {
        return None;
    }

    Some(CavityBridgeResult {
        kind: built.kind.to_string(),
        entity: built.entity,
    })
}

// ---------------------------------------------------------------------------
// Manual cavity bridge modes (`manualNarrowEscape` / `manualBroadCavity`)
// ---------------------------------------------------------------------------

const MANUAL_OFFSET_MM: f64 = 0.5;
const MANUAL_Z_NUDGE_MM: f64 = 0.05;
const MANUAL_BROAD_PREVIEW_RADII_MM: [f64; 3] = [0.0, 1.0, 2.25];
const MANUAL_NARROW_MIN_SPAN_MM: f64 = 0.60;
const MANUAL_NARROW_MIN_MAX_SPAN_MM: f64 = 12.0;
const MANUAL_NARROW_MIN_DROP_Z_MM: f64 = 0.35;
const MANUAL_NARROW_MAX_CANT_DEG: f64 = 60.0;
const MANUAL_NARROW_PREVIEW_OFFSETS_MM: [f64; 1] = [0.25];
const MANUAL_NARROW_PREVIEW_RADII_MM: [f64; 1] = [0.0];
const MANUAL_NARROW_PREVIEW_ANGLES_DEG: [f64; 3] = [20.0, 38.0, 54.0];
const MANUAL_NARROW_EXTRA_ANGLE_DEG: f64 = 56.0;

/// Both manual modes call `buildContactBridge` with `mesh` and leave
/// `edgeSafeguards` unset, so the twig/stick builders' `?? true` default
/// applies and their thin-wall probes use the 0.80 mm default.
fn manual_forced_settings(request: &BuildCavityBridgeRequest) -> CavityBridgeSettingsDto {
    let mut settings = request.settings.clone();
    settings.edge_safeguards = true;
    settings.thin_wall_max_probe_mm = DEFAULT_THIN_WALL_MAX_PROBE_MM;
    settings
}

/// `sizing?.origin ?? 'spike'` plus the JS truthiness check in
/// `buildContactBridge`/`buildTwig` (`...(origin ? { origin } : {})`).
fn manual_origin_default_spike(origin: &Option<String>) -> Option<String> {
    match origin.as_deref() {
        None => Some("spike".to_string()),
        Some("") => None,
        Some(value) => Some(value.to_string()),
    }
}

fn manual_origin(origin: &Option<String>) -> Option<String> {
    origin.clone().filter(|value| !value.is_empty())
}

fn build_manual_narrow_escape(
    geometry: &PreparedGeometry,
    request: &BuildCavityBridgeRequest,
    id_seed: &str,
) -> Option<CavityBridgeResult> {
    let tip_diameter_mm = request
        .tip_contact_diameter_mm
        .unwrap_or(request.settings.tip_contact_diameter_mm);
    let twig_radius_mm = (tip_diameter_mm * 0.9) * 0.5;
    let probe_normal = request.probe_normal.unwrap_or(request.tip_normal);
    let is_preview = request.is_preview;
    let max_span_mm = request
        .settings
        .stick_vs_twig_cutoff_mm
        .max(MANUAL_NARROW_MIN_MAX_SPAN_MM);
    let probe_request = ProbeAngledBridgeRequest {
        cache_key: request.cache_key.clone(),
        tip_pos: request.tip_pos,
        tip_normal: probe_normal,
        model_id: request.model_id.clone(),
        twig_radius_mm,
        min_span_mm: MANUAL_NARROW_MIN_SPAN_MM,
        max_span_mm,
        min_drop_z_mm: MANUAL_NARROW_MIN_DROP_Z_MM,
        max_cant_deg: MANUAL_NARROW_MAX_CANT_DEG,
        require_interior_backing: true,
        offsets_mm: if is_preview {
            Some(MANUAL_NARROW_PREVIEW_OFFSETS_MM.to_vec())
        } else {
            None
        },
        radii_mm: if is_preview {
            Some(MANUAL_NARROW_PREVIEW_RADII_MM.to_vec())
        } else {
            None
        },
        angles_deg: if is_preview {
            Some(MANUAL_NARROW_PREVIEW_ANGLES_DEG.to_vec())
        } else {
            None
        },
        extra_angles_deg: if is_preview {
            Vec::new()
        } else {
            vec![MANUAL_NARROW_EXTRA_ANGLE_DEG]
        },
        min_ray_normal_dot: d_angled_min_ray_normal_dot(),
        min_floor_normal_z: d_angled_min_floor_normal_z(),
        tip_entries: None,
        exclude_entity_ids: Vec::new(),
        draft: DraftSnapshotDto::default(),
        tip_contact_diameter_mm: tip_diameter_mm,
        origin: request.origin.clone(),
        id_seed: request.id_seed.clone(),
        settings: request.settings.clone(),
    };
    let winner = run_angled_probe(
        geometry,
        &probe_request,
        AngledProbeOptions {
            use_bridge_clear: false,
            cold_interior_parity: is_preview && !request.has_warm_sdf_cache,
        },
    );

    if let Some(winner) = winner {
        let mut twig_request = request.clone();
        twig_request.origin = manual_origin_default_spike(&request.origin);
        twig_request.settings = manual_forced_settings(request);
        let built = build_twig_entity(
            geometry,
            &twig_request,
            id_seed,
            request.tip_pos,
            probe_normal,
            winner.b_pos,
            winner.b_normal,
        )?;
        // `buildTwig`'s mesh gate: `checkShortBridgeCollision` on the socket
        // joints, radius `max(shaftDiameter, diskAContactDiameter) / 2`
        // (equal here). Its error rejects the bridge in the caller.
        if check_short_bridge_collision(
            geometry,
            built.segment_start,
            built.segment_end,
            built.segment_diameter * 0.5,
        ) {
            return None;
        }
        let mut entity = built.entity;
        apply_manual_bridge_edge_safeguards(
            geometry,
            &mut entity,
            "twig",
            request.tip_pos,
            request.residual_flank_cap_mm,
            false,
        );
        return Some(CavityBridgeResult {
            kind: "twig".to_string(),
            entity,
        });
    }

    if !request.was_grazed_steep_flank {
        return None;
    }
    // Grazed narrow spike missing <= 12 mm angled reach falls back to the
    // vertical floor search with the probe normal.
    build_manual_broad_cavity(geometry, request, id_seed, probe_normal)
}

fn build_manual_broad_cavity(
    geometry: &PreparedGeometry,
    request: &BuildCavityBridgeRequest,
    id_seed: &str,
    tip_normal: Vec3,
) -> Option<CavityBridgeResult> {
    let s = &request.settings;
    let tip_pos = request.tip_pos;
    let is_preview = request.is_preview;

    let base_origin = Vec3::new(
        tip_pos.x + tip_normal.x * MANUAL_OFFSET_MM,
        tip_pos.y + tip_normal.y * MANUAL_OFFSET_MM,
        tip_pos.z + tip_normal.z * MANUAL_OFFSET_MM - MANUAL_Z_NUDGE_MM,
    );
    let radii: &[f64] = if is_preview {
        &MANUAL_BROAD_PREVIEW_RADII_MM
    } else {
        &NEAR_RADII_MM
    };
    let chosen = run_search(geometry, tip_pos.z, base_origin, radii, s.scan_front_face_only).hit?;
    let b_pos = chosen.point;
    let b_normal = chosen.normal;

    // JS `Math.hypot(dx, dy, dz)`.
    let dist_mm = hypot3(sub(tip_pos, b_pos));
    let cutoff = s.stick_vs_twig_cutoff_mm;
    let kind = select_type_for_contact_span(dist_mm, cutoff)?;
    if !bridge_may_land_sideways(kind, dist_mm, cutoff, false) {
        return None;
    }
    let short_bridge = kind == "twig";
    let cold_stick_preview = !short_bridge && is_preview && !request.has_warm_sdf_cache;

    if short_bridge {
        let mut twig_request = request.clone();
        twig_request.origin = manual_origin(&request.origin);
        twig_request.settings = manual_forced_settings(request);
        let built = build_twig_bridge(
            geometry,
            &twig_request,
            id_seed,
            tip_pos,
            tip_normal,
            b_pos,
            b_normal,
        )?;
        // `buildTwig` reports a blocked shaft as an error; the manual caller
        // returns null on `built.error`.
        if check_short_bridge_collision(
            geometry,
            built.segment_start,
            built.segment_end,
            built.segment_diameter * 0.5,
        ) {
            return None;
        }
        let mut entity = built.entity;
        apply_manual_bridge_edge_safeguards(
            geometry,
            &mut entity,
            "twig",
            tip_pos,
            request.residual_flank_cap_mm,
            false,
        );
        return Some(CavityBridgeResult {
            kind: "twig".to_string(),
            entity,
        });
    }

    let mut stick_request = request.clone();
    stick_request.origin = None; // `stickRegistration` never forwards origin.
    stick_request.settings = manual_forced_settings(request);
    let built = build_stick_bridge(
        geometry,
        &stick_request,
        id_seed,
        tip_pos,
        tip_normal,
        b_pos,
        b_normal,
        !cold_stick_preview,
    )?;

    // `buildStick`'s own mesh gate: the free span, inset on both ends, tested
    // with the shaft radius. Skipped by the cold preview's mesh-less build.
    if !cold_stick_preview {
        let delta = sub(built.segment_end, built.segment_start);
        let span_mm = hypot3(delta);
        if span_mm > 0.000001 {
            let shaft_radius = built.segment_diameter * 0.5;
            let inset = (shaft_radius + 0.15).min(span_mm * 0.4);
            let inv = 1.0 / span_mm;
            let start = Vec3::new(
                built.segment_start.x + delta.x * inv * inset,
                built.segment_start.y + delta.y * inv * inset,
                built.segment_start.z + delta.z * inv * inset,
            );
            let end = Vec3::new(
                built.segment_end.x - delta.x * inv * inset,
                built.segment_end.y - delta.y * inv * inset,
                built.segment_end.z - delta.z * inv * inset,
            );
            if geometry::is_shaft_blocked(geometry, start, end, shaft_radius) {
                return None;
            }
        }
    }

    let mut entity = built.entity;
    apply_manual_bridge_edge_safeguards(
        geometry,
        &mut entity,
        "stick",
        tip_pos,
        request.residual_flank_cap_mm,
        cold_stick_preview,
    );

    // Caller collision gate (`if (!shortBridge)`).
    let radius = built.segment_diameter * 0.5 + 0.15;
    if cold_stick_preview {
        if check_shaft_collision_hit(geometry, built.segment_start, built.segment_end, radius) {
            return None;
        }
    } else {
        if geometry::is_shaft_blocked(geometry, built.segment_start, built.segment_end, radius) {
            return None;
        }
        for field in ["contactConeA", "contactConeB"] {
            let Some(cone_value) = entity.get(field).cloned() else {
                continue;
            };
            let Ok(cone) = serde_json::from_value::<ContactConeEntity>(cone_value) else {
                continue;
            };
            if geometry::is_contact_cone_frustum_clear_on_mesh(geometry, &cone, None) == Some(false)
            {
                return None;
            }
        }
    }

    Some(CavityBridgeResult {
        kind: "stick".to_string(),
        entity,
    })
}

fn value_to_vec3(value: &Value) -> Option<Vec3> {
    let obj = value.as_object()?;
    let x = obj.get("x")?.as_f64()?;
    let y = obj.get("y")?.as_f64()?;
    let z = obj.get("z")?.as_f64()?;
    Some(Vec3::new(x, y, z))
}

fn entity_endpoint_fields(kind: &str) -> &'static [&'static str] {
    if kind == "twig" {
        &["contactDiskA", "contactDiskB"]
    } else {
        &["contactConeA", "contactConeB"]
    }
}

fn set_max_safe_penetration(entity: &mut Value, field: &str, value: f64) {
    let Some(profile) = entity
        .get_mut(field)
        .and_then(|ep| ep.get_mut("profile"))
        .and_then(Value::as_object_mut)
    else {
        return;
    };
    profile.insert("maxSafePenetrationMm".to_string(), Value::from(value));
}

/// Port of `applyManualBridgeEdgeSafeguards` from `useTrunkPlacement.ts`.
/// `edgeSafeguardsEnabled` is always true for the manual cavity modes; caps
/// the builder already applied (mesh present) are preserved, while
/// `cold_stick_caps` reproduces the `coldStickPreview` thin-wall probe that
/// runs after the mesh-less stick build.
fn apply_manual_bridge_edge_safeguards(
    geometry: &PreparedGeometry,
    entity: &mut Value,
    kind: &str,
    a_pos: Vec3,
    residual_flank_cap_mm: Option<f64>,
    cold_stick_caps: bool,
) {
    let fields = entity_endpoint_fields(kind);
    let mut present: Vec<(usize, Vec3)> = Vec::new();
    for (index, field) in fields.iter().enumerate() {
        let Some(pos) = entity
            .get(*field)
            .and_then(|ep| ep.get("pos"))
            .and_then(value_to_vec3)
        else {
            continue;
        };
        present.push((index, pos));
    }
    if present.is_empty() {
        return;
    }

    if cold_stick_caps {
        for &(index, _) in &present {
            let field = fields[index];
            let cap = {
                let Some(ep) = entity.get(field) else {
                    continue;
                };
                let Some(pos) = ep.get("pos").and_then(value_to_vec3) else {
                    continue;
                };
                // ContactCone always carries `surfaceNormal`; fall back to
                // `normal` to mirror the JS `'normal' in ep` branch.
                let normal = ep
                    .get("surfaceNormal")
                    .and_then(value_to_vec3)
                    .or_else(|| ep.get("normal").and_then(value_to_vec3));
                let Some(normal) = normal else {
                    continue;
                };
                geometry::compute_thin_wall_max_safe_penetration_mm(
                    geometry,
                    pos,
                    normal,
                    DEFAULT_THIN_WALL_MAX_PROBE_MM,
                )
            };
            if let Some(cap) = cap {
                set_max_safe_penetration(entity, field, cap);
            }
        }
    }

    if let Some(residual) = residual_flank_cap_mm {
        let mut closest_index = present[0].0;
        let mut best_dist_sq = f64::INFINITY;
        for (index, pos) in &present {
            let dx = pos.x - a_pos.x;
            let dy = pos.y - a_pos.y;
            let dz = pos.z - a_pos.z;
            let d_sq = dx * dx + dy * dy + dz * dz;
            if d_sq < best_dist_sq {
                best_dist_sq = d_sq;
                closest_index = *index;
            }
        }
        let field = fields[closest_index];
        let existing = entity
            .get(field)
            .and_then(|ep| ep.get("profile"))
            .and_then(|profile| profile.get("maxSafePenetrationMm"))
            .and_then(Value::as_f64);
        let clamped = match existing {
            Some(existing) => existing.min(residual),
            None => residual,
        };
        set_max_safe_penetration(entity, field, clamped);
    }
}

// ---------------------------------------------------------------------------
// Angled short-bridge probe (`probeAngledShortBridge` + `buildTwig` callback)
// ---------------------------------------------------------------------------

const ANGLED_AZIMUTHS: usize = 8;
const ANGLED_OFFSETS_MM: [f64; 3] = [0.05, 0.25, 0.50];
const ANGLED_RADII_MM: [f64; 3] = [0.0, 0.25, 0.50];
const ANGLED_ANGLES_DEG: [f64; 2] = [22.0, 40.0];
const ANGLED_FLOOR_PREFERENCE_NZ: f64 = 0.35;

#[derive(Clone, Copy, Debug)]
struct AngledLanding {
    tier: u8,
    span_mm: f64,
    b_pos: Vec3,
    b_normal: Vec3,
}

fn is_better_angled_landing(next: &AngledLanding, cur: Option<&AngledLanding>) -> bool {
    let Some(cur) = cur else {
        return true;
    };
    if next.tier != cur.tier {
        return next.tier < cur.tier;
    }
    if next.span_mm < cur.span_mm - 1e-6 {
        return true;
    }
    if next.span_mm > cur.span_mm + 1e-6 {
        return false;
    }
    if next.b_pos.z != cur.b_pos.z {
        return next.b_pos.z < cur.b_pos.z;
    }
    if next.b_pos.x != cur.b_pos.x {
        return next.b_pos.x < cur.b_pos.x;
    }
    next.b_pos.y < cur.b_pos.y
}

#[derive(Clone, Copy, Debug)]
struct AngledProbeOptions {
    /// Run `isBridgeClear` (rescue callback) after the geometric gates. The
    /// manual narrow probe passes no callback.
    use_bridge_clear: bool,
    /// Cold preview interior test: `isPointSolidViaBvhRayParity` at
    /// `bPos - 0.12 * bNormal` instead of the exact SDF at `-0.25`.
    cold_interior_parity: bool,
}

/// Count double-sided hits along the world `+Z`/`-Z` axis from `(ppx, ppy, ppz)`
/// mirroring `countAxisParityHits` (up to 16 hits, near stepped past each hit).
/// The JS test transforms the ray into local space; an affine transform maps a
/// local-Z ray back to a world-Z ray, so the crossing count is identical.
fn count_axis_parity_hits(
    geometry: &PreparedGeometry,
    ppx: f64,
    ppy: f64,
    ppz: f64,
    dz: f64,
) -> u32 {
    let hits = ray_all_hits(
        geometry,
        Vec3::new(ppx, ppy, ppz),
        Vec3::new(0.0, 0.0, dz),
        false,
    );
    let mut count = 0u32;
    let mut cur_near = 0.0_f64;
    for hit in hits {
        if hit.t < cur_near {
            continue;
        }
        count += 1;
        cur_near = hit.t + (1e-5_f64).max(hit.t * 1e-4 + 1e-5);
        if count >= 16 {
            break;
        }
    }
    count
}

/// `isPointSolidViaBvhRayParity` from `shortBridgeProbe.ts`.
fn is_point_solid_via_bvh_ray_parity(geometry: &PreparedGeometry, pt: Vec3) -> bool {
    let ppx = pt.x + 1.13e-5;
    let ppy = pt.y + 2.47e-5;
    let plus = count_axis_parity_hits(geometry, ppx, ppy, pt.z, 1.0);
    if plus % 2 != 1 {
        return false;
    }
    let minus = count_axis_parity_hits(geometry, ppx, ppy, pt.z, -1.0);
    minus % 2 == 1
}

struct AngledProbeState<'a> {
    geometry: &'a PreparedGeometry,
    request: &'a ProbeAngledBridgeRequest,
    a_pos: Vec3,
    a_unit: Vec3,
    safe_radius: f64,
    standoff_mm: f64,
    max_ray_far: f64,
    azimuth_cos: [f64; ANGLED_AZIMUTHS],
    azimuth_sin: [f64; ANGLED_AZIMUTHS],
    tip_index: Option<TipSpatialIndex>,
    conflict_options: TipConflictOptions,
    excluded_host_ids: HashSet<String>,
    draft: Option<NativeDraft>,
    use_bridge_clear: bool,
    cold_interior_parity: bool,
    best: Option<AngledLanding>,
}

impl<'a> AngledProbeState<'a> {
    /// `isBridgeClear` from `tryCavityBridgeRescue`'s `probeAngledShortBridge`
    /// call: slant gate, tip conflict at both endpoints, then the tapered
    /// frustum crossing check against the current draft.
    fn is_bridge_clear(&mut self, b_pos: Vec3, b_normal: Vec3) -> bool {
        let a_pos = self.a_pos;
        let dxy = (a_pos.x - b_pos.x).hypot(a_pos.y - b_pos.y);
        if a_pos.z - b_pos.z < 0.90 * dxy {
            return false;
        }
        if let Some(index) = self.tip_index.as_ref() {
            if index
                .find_conflict(
                    a_pos,
                    self.request.tip_normal,
                    self.request.twig_radius_mm,
                    &self.conflict_options,
                )
                .is_some()
                || index
                    .find_conflict(
                        b_pos,
                        b_normal,
                        self.request.twig_radius_mm,
                        &self.conflict_options,
                    )
                    .is_some()
            {
                return false;
            }
        }
        if self.draft.is_none() {
            self.draft = Some(NativeDraft::from_snapshot(&self.request.draft));
        }
        let crosses = match self.draft.as_ref() {
            Some(draft) => geometry::leaf_cone_crosses_supports(
                draft,
                a_pos,
                b_pos,
                self.request.twig_radius_mm,
                self.request.twig_radius_mm,
                None,
                &self.excluded_host_ids,
                None,
                0.05,
            ),
            None => false,
        };
        !crosses
    }

    /// One `evaluateRay` call from `probeAngledShortBridge`.
    fn evaluate_ray(&mut self, ox: f64, oy: f64, oz: f64, dx: f64, dy: f64, dz: f64) {
        let origin = Vec3::new(ox, oy, oz);
        let dir = three_normalize(Vec3::new(dx, dy, dz));
        // The probe swaps the mesh to a DoubleSide material, so all faces count;
        // `ray_all_hits` is sorted by `t` and only includes `t >= 0`.
        let hits = ray_all_hits(self.geometry, origin, dir, false);
        let Some(hit) = hits.first() else {
            return;
        };
        if hit.t > self.max_ray_far {
            return;
        }
        let Some(b_normal) = geometry::face_outward_normal(self.geometry, hit.face) else {
            return;
        };
        let b_pos = hit.point;
        let span_mm = dist(self.a_pos, b_pos);
        if span_mm < self.request.min_span_mm || span_mm > self.request.max_span_mm {
            return;
        }
        let drop_z = self.a_pos.z - b_pos.z;
        if drop_z < self.request.min_drop_z_mm {
            return;
        }
        let cos_vert = (drop_z / span_mm).clamp(-1.0, 1.0);
        let cant_deg = cos_vert.acos().to_degrees();
        if cant_deg > self.request.max_cant_deg {
            return;
        }
        if !b_normal.x.is_finite() || !b_normal.y.is_finite() || !b_normal.z.is_finite() {
            return;
        }
        if dot(dir, b_normal) >= self.request.min_ray_normal_dot {
            return;
        }
        if b_normal.z < self.request.min_floor_normal_z {
            return;
        }
        let tier = if b_normal.z >= ANGLED_FLOOR_PREFERENCE_NZ {
            0
        } else {
            1
        };
        let candidate = AngledLanding {
            tier,
            span_mm,
            b_pos,
            b_normal,
        };
        if !is_better_angled_landing(&candidate, self.best.as_ref()) {
            return;
        }
        if self.request.require_interior_backing {
            if self.cold_interior_parity {
                let solid = is_point_solid_via_bvh_ray_parity(
                    self.geometry,
                    Vec3::new(
                        b_pos.x - 0.12 * b_normal.x,
                        b_pos.y - 0.12 * b_normal.y,
                        b_pos.z - 0.12 * b_normal.z,
                    ),
                );
                if !solid {
                    return;
                }
            } else {
                let inside = geometry::exact_signed_distance_at(
                    self.geometry,
                    Vec3::new(
                        b_pos.x - 0.25 * b_normal.x,
                        b_pos.y - 0.25 * b_normal.y,
                        b_pos.z - 0.25 * b_normal.z,
                    ),
                    f64::INFINITY,
                );
                if !(inside < 0.0) {
                    return;
                }
            }
        }
        let a_standoff = Vec3::new(
            self.a_pos.x + self.a_unit.x * self.standoff_mm,
            self.a_pos.y + self.a_unit.y * self.standoff_mm,
            self.a_pos.z + self.a_unit.z * self.standoff_mm,
        );
        let b_standoff = Vec3::new(
            b_pos.x + b_normal.x * self.standoff_mm,
            b_pos.y + b_normal.y * self.standoff_mm,
            b_pos.z + b_normal.z * self.standoff_mm,
        );
        if check_short_bridge_collision(self.geometry, self.a_pos, b_pos, self.safe_radius)
            || check_short_bridge_collision(
                self.geometry,
                a_standoff,
                b_standoff,
                self.safe_radius,
            )
        {
            return;
        }
        if self.use_bridge_clear && !self.is_bridge_clear(b_pos, b_normal) {
            return;
        }
        self.best = Some(candidate);
    }

    fn run(&mut self) {
        let a_pos = self.a_pos;
        let a_unit = self.a_unit;
        let az_cos = self.azimuth_cos;
        let az_sin = self.azimuth_sin;
        let offsets = self
            .request
            .offsets_mm
            .clone()
            .unwrap_or_else(|| ANGLED_OFFSETS_MM.to_vec());
        let radii = self
            .request
            .radii_mm
            .clone()
            .unwrap_or_else(|| ANGLED_RADII_MM.to_vec());
        let mut all_angles = self
            .request
            .angles_deg
            .clone()
            .unwrap_or_else(|| ANGLED_ANGLES_DEG.to_vec());
        all_angles.extend_from_slice(&self.request.extra_angles_deg);

        for offset_mm in offsets {
            let ox = a_pos.x + a_unit.x * offset_mm;
            let oy = a_pos.y + a_unit.y * offset_mm;
            let oz = a_pos.z + a_unit.z * offset_mm;

            for &r_mm in &radii {
                if r_mm == 0.0 {
                    self.evaluate_ray(ox, oy, oz, 0.0, 0.0, -1.0);
                } else {
                    for k in 0..ANGLED_AZIMUTHS {
                        self.evaluate_ray(
                            ox + az_cos[k] * r_mm,
                            oy + az_sin[k] * r_mm,
                            oz,
                            0.0,
                            0.0,
                            -1.0,
                        );
                    }
                }
            }

            for &deg in &all_angles {
                let rad = deg.to_radians();
                let sin_t = rad.sin();
                let cos_t = rad.cos();
                for k in 0..ANGLED_AZIMUTHS {
                    self.evaluate_ray(
                        ox,
                        oy,
                        oz,
                        az_cos[k] * sin_t,
                        az_sin[k] * sin_t,
                        -cos_t,
                    );
                }
            }
        }
    }
}

/// Shared `probeAngledShortBridge` ray search. Returns the best landing, or
/// `None` when no ray clears every gate.
fn run_angled_probe(
    geometry: &PreparedGeometry,
    request: &ProbeAngledBridgeRequest,
    options: AngledProbeOptions,
) -> Option<AngledLanding> {
    let raw_a_norm = Vec3::new(
        request.tip_normal.x,
        request.tip_normal.y,
        request.tip_normal.z,
    );
    let a_unit = if raw_a_norm.len_sq() < 1e-12 {
        Vec3::new(0.0, 0.0, -1.0)
    } else {
        three_normalize(raw_a_norm)
    };
    let safe_radius = 0.05_f64.max(request.twig_radius_mm);
    let standoff_mm = 0.12_f64.max(safe_radius * 1.15);
    let max_ray_far = request.max_span_mm + 0.75;

    let azimuth_angle = |i: usize| (i as f64 * PI * 2.0) / ANGLED_AZIMUTHS as f64;
    let azimuth_cos = std::array::from_fn(|i| azimuth_angle(i).cos());
    let azimuth_sin = std::array::from_fn(|i| azimuth_angle(i).sin());
    let tip_index = request.tip_entries.as_ref().map(|entries| {
        let mut index = TipSpatialIndex::new();
        for entry in entries {
            index.insert(PlacedTipEntry {
                id: entry.id.clone(),
                entity_id: entry.entity_id.clone(),
                kind: entry.kind.clone(),
                pos: entry.pos,
                normal: entry.normal,
                radius_mm: entry.radius_mm,
                origin: entry.origin.clone(),
                is_pre_existing: entry.is_pre_existing,
            });
        }
        index
    });
    let conflict_options = TipConflictOptions {
        exclude_entity_ids: request.exclude_entity_ids.iter().cloned().collect(),
        allow_colocated_brace: false,
        relaxed_protected_packing: false,
    };

    let mut state = AngledProbeState {
        geometry,
        request,
        a_pos: request.tip_pos,
        a_unit,
        safe_radius,
        standoff_mm,
        max_ray_far,
        azimuth_cos,
        azimuth_sin,
        tip_index,
        conflict_options,
        excluded_host_ids: HashSet::new(),
        draft: None,
        use_bridge_clear: options.use_bridge_clear,
        cold_interior_parity: options.cold_interior_parity,
        best: None,
    };
    state.run();
    state.best
}

/// Run `probeAngledShortBridge` over the prepared geometry and, when a landing
/// clears, build the twig with `buildTwig`'s exact entity math and mesh
/// collision gate (the registry verticality gate is not applied by the JS
/// direct `buildTwig` call this mirrors).
pub fn probe_angled_bridge(
    geometry: &PreparedGeometry,
    request: &ProbeAngledBridgeRequest,
) -> Option<ProbeAngledBridgeResultDto> {
    let winner = run_angled_probe(
        geometry,
        request,
        AngledProbeOptions {
            use_bridge_clear: true,
            cold_interior_parity: false,
        },
    )?;

    let id_seed = resolve_probe_id_seed(request);
    let bridge_request = BuildCavityBridgeRequest {
        cache_key: request.cache_key.clone(),
        tip_pos: request.tip_pos,
        tip_normal: request.tip_normal,
        model_id: request.model_id.clone(),
        shaft_diameter_mm: None,
        tip_contact_diameter_mm: Some(request.tip_contact_diameter_mm),
        origin: request.origin.clone(),
        id_seed: Some(id_seed.clone()),
        mode: "auto".to_string(),
        is_preview: false,
        probe_normal: None,
        was_grazed_steep_flank: false,
        residual_flank_cap_mm: None,
        has_warm_sdf_cache: true,
        settings: request.settings.clone(),
    };
    let built = build_twig_entity(
        geometry,
        &bridge_request,
        &id_seed,
        request.tip_pos,
        request.tip_normal,
        winner.b_pos,
        winner.b_normal,
    )?;
    // `buildTwig`'s mesh gate: `checkShortBridgeCollision` on the socket joints
    // with radius `max(shaftDiameter, diskAContactDiameter) / 2` (equal here).
    let twig_radius = built.segment_diameter * 0.5;
    if check_short_bridge_collision(
        geometry,
        built.segment_start,
        built.segment_end,
        twig_radius,
    ) {
        return None;
    }
    Some(ProbeAngledBridgeResultDto {
        kind: "twig".to_string(),
        entity: built.entity,
        b_pos: winner.b_pos,
        b_normal: winner.b_normal,
    })
}

/// Execute one `probe_angled_bridge` request against prepared geometry.
pub fn handle_probe_angled_bridge(
    geometry: &PreparedGeometry,
    request: ProbeAngledBridgeRequest,
) -> Value {
    let bridge = probe_angled_bridge(geometry, &request);
    json!({ "status": STATUS_OK, "result": { "bridge": bridge } })
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{get_or_prepare, get_query_geometry, ClearanceRequest};
    use std::sync::Arc;

    static TEST_COUNTER: AtomicU64 = AtomicU64::new(1);

    fn add_quad(soup: &mut Vec<f32>, a: [f32; 3], b: [f32; 3], c: [f32; 3], d: [f32; 3]) {
        for p in [a, b, c, a, c, d] {
            soup.extend_from_slice(&p);
        }
    }

    fn push_box(soup: &mut Vec<f32>, min: [f32; 3], max: [f32; 3]) {
        let [x0, y0, z0] = min;
        let [x1, y1, z1] = max;
        // +Z
        add_quad(soup, [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]);
        // -Z
        add_quad(soup, [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [x1, y0, z0]);
        // +X
        add_quad(soup, [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]);
        // -X
        add_quad(soup, [x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0]);
        // +Y
        add_quad(soup, [x0, y1, z0], [x0, y1, z1], [x1, y1, z1], [x1, y1, z0]);
        // -Y
        add_quad(soup, [x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]);
    }

    fn prepare_geometry(soup: Vec<f32>) -> Arc<PreparedGeometry> {
        let key = format!(
            "cavity-bridge-test-{}",
            TEST_COUNTER.fetch_add(1, Ordering::Relaxed)
        );
        let _ = get_or_prepare(
            &key,
            &key,
            &soup,
            0.5,
            2,
            1_000_000,
            1.0,
            &[] as &[ClearanceRequest],
        );
        get_query_geometry(&key).expect("test geometry prepared")
    }

    fn slab_and_tip() -> Vec<f32> {
        // Slab x,y in [-3,3], z in [-2,0]; top face at z=0 with +Z normal.
        let mut soup = Vec::new();
        push_box(&mut soup, [-3.0, -3.0, -2.0], [3.0, 3.0, 0.0]);
        soup
    }

    fn request(tip_pos: Vec3, tip_normal: Vec3, model_id: &str) -> BuildCavityBridgeRequest {
        BuildCavityBridgeRequest {
            cache_key: "unused-in-unit-tests".to_string(),
            tip_pos,
            tip_normal,
            model_id: model_id.to_string(),
            shaft_diameter_mm: Some(0.9),
            tip_contact_diameter_mm: Some(0.36),
            origin: None,
            id_seed: Some("bridge-test".to_string()),
            mode: "auto".to_string(),
            is_preview: false,
            probe_normal: None,
            was_grazed_steep_flank: false,
            residual_flank_cap_mm: None,
            has_warm_sdf_cache: true,
            settings: CavityBridgeSettingsDto::default(),
        }
    }

    #[test]
    fn clear_cavity_builds_twig_matching_js_builder_math() {
        let geometry = prepare_geometry(slab_and_tip());
        let req = request(
            Vec3::new(0.0, 0.0, 2.0),
            Vec3::new(0.0, 0.0, -1.0),
            "model-a",
        );
        let bridge = build_cavity_bridge(&geometry, &req).expect("twig bridge");
        assert_eq!(bridge.kind, "twig");

        let entity = &bridge.entity;
        assert_eq!(entity["id"], "bridge-test");
        assert_eq!(entity["modelId"], "model-a");
        // Both contacts: floor at (0,0,0), tip at (0,0,2). With aPos.z > bPos.z,
        // `buildTwig`'s swap stores the lower (floor) contact as disk A and the
        // upper (tip) contact as disk B.
        let disk_a = &entity["contactDiskA"];
        let disk_b = &entity["contactDiskB"];
        assert!(disk_a["pos"]["z"].as_f64().unwrap().abs() < 1e-12);
        assert_eq!(disk_b["pos"]["z"], 2.0);
        // tipContactDiameterMm 0.36 -> twig disk = 0.324, joint = 0.3564.
        assert!((disk_a["contactDiameterMm"].as_f64().unwrap() - 0.324).abs() < 1e-12);
        let expected_joint_diameter: f64 = 0.324 * 1.10;
        let expected_thickness = (expected_joint_diameter / 2.0 + 0.05).max(0.1);
        assert!(
            (disk_a["diskLengthOverride"].as_f64().unwrap() - expected_thickness).abs() < 1e-12
        );
        let segment = &entity["segments"][0];
        assert!((segment["diameter"].as_f64().unwrap() - 0.324).abs() < 1e-12);
        // Swapped ordering: bottom joint is the lower (floor) end.
        let bottom = segment["bottomJoint"]["pos"].as_object().unwrap();
        let top = segment["topJoint"]["pos"].as_object().unwrap();
        assert!((bottom["z"].as_f64().unwrap() - expected_thickness).abs() < 1e-12);
        assert!((top["z"].as_f64().unwrap() - (2.0 - expected_thickness)).abs() < 1e-12);
        assert!(bottom["z"].as_f64().unwrap() > 0.0 && top["z"].as_f64().unwrap() > bottom["z"].as_f64().unwrap());
    }

    #[test]
    fn blocked_span_returns_null() {
        let mut soup = slab_and_tip();
        // Obstacle at y in [0.15, 1.0], z in [0.5, 1.2]: clear of the downward
        // scan ray at (0,0) but inside the twig's whisker radius.
        push_box(&mut soup, [-3.0, 0.15, 0.5], [3.0, 1.0, 1.2]);
        let geometry = prepare_geometry(soup);
        let req = request(
            Vec3::new(0.0, 0.0, 2.0),
            Vec3::new(0.0, 0.0, -1.0),
            "model-a",
        );
        assert!(build_cavity_bridge(&geometry, &req).is_none());
    }

    #[test]
    fn no_cavity_below_tip_returns_null() {
        let mut soup = Vec::new();
        // Geometry only above the tip; downward and sideways probes find nothing.
        push_box(&mut soup, [-3.0, -3.0, 4.0], [3.0, 3.0, 6.0]);
        let geometry = prepare_geometry(soup);
        let req = request(
            Vec3::new(0.0, 0.0, 2.0),
            Vec3::new(0.0, 0.0, -1.0),
            "model-a",
        );
        assert!(build_cavity_bridge(&geometry, &req).is_none());
    }

    #[test]
    fn short_window_fallback_uses_second_attempt_twig() {
        // Slab top at z=1.5, tip at z=2.0: first attempt nudges the scan origin
        // below the top face (inside the slab), so only the second attempt
        // (offset 0.03, zNudge 0.01, maxSpan 0.80) sees the floor.
        let mut soup = Vec::new();
        push_box(&mut soup, [-3.0, -3.0, -0.5], [3.0, 3.0, 1.5]);
        let geometry = prepare_geometry(soup);
        let req = request(
            Vec3::new(0.0, 0.0, 2.0),
            Vec3::new(0.0, 0.0, -1.0),
            "model-a",
        );
        let bridge = build_cavity_bridge(&geometry, &req).expect("short bridge twig");
        assert_eq!(bridge.kind, "twig");
        // Lower (floor) contact is disk A after the aPos.z > bPos.z swap.
        let disk_a = &bridge.entity["contactDiskA"];
        assert!((disk_a["pos"]["z"].as_f64().unwrap() - 1.5).abs() < 1e-9);
    }

    #[test]
    fn far_floor_over_cutoff_builds_stick() {
        // Floor 6.2 mm below the tip (> 5 mm cutoff), with a wide first-attempt
        // search that lands within twig reach of the plate.
        let mut soup = Vec::new();
        push_box(&mut soup, [-6.0, -6.0, -4.0], [6.0, 6.0, -2.0]);
        let geometry = prepare_geometry(soup);
        let mut req = request(
            Vec3::new(0.0, 0.0, 4.2),
            Vec3::new(0.0, 0.0, -1.0),
            "model-a",
        );
        req.id_seed = Some("stick-test".to_string());
        let bridge = build_cavity_bridge(&geometry, &req).expect("stick bridge");
        assert_eq!(bridge.kind, "stick");
        let entity = &bridge.entity;
        assert_eq!(entity["id"], "stick-test");
        // JS reference for this exact geometry: cones at floor (-2) and tip (4.2),
        // sockets at z = 0.68 / 1.52, swap puts the floor cone in contactConeA.
        assert!((entity["contactConeA"]["pos"]["z"].as_f64().unwrap() + 2.0).abs() < 1e-9);
        assert!((entity["contactConeB"]["pos"]["z"].as_f64().unwrap() - 4.2).abs() < 1e-12);
        assert!((entity["contactConeA"]["normal"]["z"].as_f64().unwrap() - 1.0).abs() < 1e-12);
        assert!((entity["contactConeB"]["normal"]["z"].as_f64().unwrap() + 1.0).abs() < 1e-12);
        let profile = &entity["contactConeA"]["profile"];
        assert!((profile["contactDiameterMm"].as_f64().unwrap() - 0.36).abs() < 1e-12);
        assert!((profile["bodyDiameterMm"].as_f64().unwrap() - 0.9).abs() < 1e-12);
        assert!((profile["lengthMm"].as_f64().unwrap() - 2.5).abs() < 1e-12);
        assert!(profile.get("maxSafePenetrationMm").is_none());
        let segment = &entity["segments"][0];
        assert!((segment["diameter"].as_f64().unwrap() - 0.9).abs() < 1e-12);
        let bottom = &segment["bottomJoint"]["pos"];
        let top = &segment["topJoint"]["pos"];
        assert!((bottom["z"].as_f64().unwrap() - 0.68).abs() < 1e-9);
        assert!((top["z"].as_f64().unwrap() - 1.52).abs() < 1e-9);
        assert!(entity.get("origin").is_none());
    }

    #[test]
    fn handler_wraps_result_and_null() {
        let geometry = prepare_geometry(slab_and_tip());
        let req = request(
            Vec3::new(0.0, 0.0, 2.0),
            Vec3::new(0.0, 0.0, -1.0),
            "model-a",
        );
        let response = handle(&geometry, req);
        assert_eq!(response["status"], json!(0));
        assert_eq!(response["result"]["bridge"]["kind"], json!("twig"));

        let mut soup = Vec::new();
        push_box(&mut soup, [-3.0, -3.0, 4.0], [3.0, 3.0, 6.0]);
        let geometry = prepare_geometry(soup);
        let miss = handle(
            &geometry,
            request(
                Vec3::new(0.0, 0.0, 2.0),
                Vec3::new(0.0, 0.0, -1.0),
                "model-a",
            ),
        );
        assert_eq!(miss["status"], json!(0));
        assert!(miss["result"]["bridge"].is_null());
    }

    fn angled_request_json() -> Value {
        json!({
            "cacheKey": "unused-in-unit-tests",
            "tipPos": { "x": 0.0, "y": 0.0, "z": 2.0 },
            "tipNormal": { "x": 0.0, "y": 0.0, "z": -1.0 },
            "modelId": "model-a",
            "twigRadiusMm": 0.18,
            "minSpanMm": 0.35,
            "maxSpanMm": 4.5,
            "minDropZMm": 0.40,
            "maxCantDeg": 45.0,
            "extraAnglesDeg": [35.0, 45.0],
            "requireInteriorBacking": true,
            "draft": {},
            "tipContactDiameterMm": 0.36,
            "origin": "island",
            "idSeed": "angled-test",
            "settings": { "edgeSafeguards": false }
        })
    }

    fn angled_request(value: Value) -> ProbeAngledBridgeRequest {
        serde_json::from_value(value).expect("angled probe request")
    }

    fn wall_soup(y_half: f32) -> Vec<f32> {
        // Vertical wall +X of the tip, no floor below: every landing is angled.
        let mut soup = Vec::new();
        push_box(&mut soup, [1.2, -y_half, -2.0], [2.4, y_half, 2.0]);
        soup
    }

    #[test]
    fn angled_probe_builds_twig_at_wall_landing() {
        let geometry = prepare_geometry(wall_soup(2.0));
        let req = angled_request(angled_request_json());
        let result = probe_angled_bridge(&geometry, &req).expect("angled twig");
        assert_eq!(result.kind, "twig");
        // Shortest span: offset 0.05 down, 45° azimuth +X, landing at the wall
        // plane (1.2, 0, 0.75). The wall coordinate is f32 soup.
        assert!((result.b_pos.x - 1.2).abs() < 1e-6, "bPos {result:?}");
        assert!(result.b_pos.y.abs() < 1e-9, "bPos {result:?}");
        assert!((result.b_pos.z - 0.75).abs() < 1e-6, "bPos {result:?}");
        assert!((result.b_normal.x + 1.0).abs() < 1e-9);
        assert!(result.b_normal.z.abs() < 1e-9);

        let entity = &result.entity;
        assert_eq!(entity["id"], "angled-test");
        assert_eq!(entity["modelId"], "model-a");
        assert_eq!(entity["origin"], "island");
        // buildTwig swap puts the lower wall contact in contactDiskA and the
        // tip contact in contactDiskB.
        let disk_a = &entity["contactDiskA"];
        let disk_b = &entity["contactDiskB"];
        assert!((disk_a["pos"]["x"].as_f64().unwrap() - 1.2).abs() < 1e-6);
        assert!((disk_a["pos"]["z"].as_f64().unwrap() - 0.75).abs() < 1e-6);
        assert!(disk_b["pos"]["x"].as_f64().unwrap().abs() < 1e-12);
        assert!((disk_b["pos"]["z"].as_f64().unwrap() - 2.0).abs() < 1e-12);
        assert!((disk_b["contactDiameterMm"].as_f64().unwrap() - 0.324).abs() < 1e-12);
    }

    #[test]
    fn angled_probe_handler_wraps_bridge() {
        let geometry = prepare_geometry(wall_soup(2.0));
        let response = handle_probe_angled_bridge(&geometry, angled_request(angled_request_json()));
        assert_eq!(response["status"], json!(0));
        assert_eq!(response["result"]["bridge"]["kind"], json!("twig"));
        assert!((response["result"]["bridge"]["bPos"]["x"].as_f64().unwrap() - 1.2).abs() < 1e-6);
        assert!((response["result"]["bridge"]["bNormal"]["x"].as_f64().unwrap() + 1.0).abs() < 1e-9);
    }

    #[test]
    fn angled_probe_rejects_tip_conflict_and_honors_exclusion() {
        let geometry = prepare_geometry(wall_soup(2.0));
        let conflict_entry = json!({
            "id": "leaf-1:contactCone",
            "entityId": "leaf-1",
            "kind": "leaf",
            "pos": { "x": 0.0, "y": 0.0, "z": 2.0 },
            "normal": { "x": 0.0, "y": 0.0, "z": -1.0 },
            "radiusMm": 0.2
        });
        let mut blocked = angled_request_json();
        blocked["tipEntries"] = json!([conflict_entry]);
        assert!(probe_angled_bridge(&geometry, &angled_request(blocked)).is_none());

        let mut excluded = angled_request_json();
        excluded["tipEntries"] = json!([conflict_entry]);
        excluded["excludeEntityIds"] = json!(["leaf-1"]);
        assert!(probe_angled_bridge(&geometry, &angled_request(excluded)).is_some());
    }

    #[test]
    fn angled_probe_rejects_leaf_cone_crossing() {
        // Narrow wall: only the +X azimuth reaches it, and the draft trunk sits
        // exactly on that bridge path.
        let geometry = prepare_geometry(wall_soup(0.2));
        assert!(probe_angled_bridge(&geometry, &angled_request(angled_request_json())).is_some());

        let mut crossed = angled_request_json();
        crossed["draft"] = json!({
            "hosts": {
                "trunk": [{
                    "typeId": "trunk",
                    "id": "T1",
                    "segments": [{
                        "id": "T1:segment",
                        "diameter": 0.2,
                        "bottomJoint": {
                            "id": "T1:bottom",
                            "pos": { "x": 0.6, "y": 0.0, "z": -1.0 },
                            "diameter": 0.2
                        },
                        "topJoint": {
                            "id": "T1:top",
                            "pos": { "x": 0.6, "y": 0.0, "z": 2.5 },
                            "diameter": 0.2
                        }
                    }]
                }]
            }
        });
        assert!(probe_angled_bridge(&geometry, &angled_request(crossed)).is_none());
    }

    fn manual_request(mode: &str, tip_pos: Vec3, tip_normal: Vec3) -> BuildCavityBridgeRequest {
        let mut req = request(tip_pos, tip_normal, "model-a");
        req.mode = mode.to_string();
        req
    }

    fn assert_close(actual: f64, expected: f64, label: &str) {
        assert!(
            (actual - expected).abs() < 1e-6,
            "{label}: expected {expected}, got {actual}"
        );
    }

    #[test]
    fn manual_broad_cavity_builds_floor_twig_on_preview() {
        let geometry = prepare_geometry(slab_and_tip());
        let mut req = manual_request(
            "manualBroadCavity",
            Vec3::new(0.0, 0.0, 2.0),
            Vec3::new(0.0, 0.0, -1.0),
        );
        req.is_preview = true;
        let bridge = build_cavity_bridge(&geometry, &req).expect("manual broad twig");
        assert_eq!(bridge.kind, "twig");
        let disk_a = &bridge.entity["contactDiskA"];
        let disk_b = &bridge.entity["contactDiskB"];
        assert_close(disk_a["pos"]["z"].as_f64().unwrap(), 0.0, "floor disk z");
        assert_close(disk_b["pos"]["z"].as_f64().unwrap(), 2.0, "tip disk z");
        assert!((disk_a["contactDiameterMm"].as_f64().unwrap() - 0.324).abs() < 1e-12);
        // Broad mode does not apply the narrow default origin.
        assert!(bridge.entity.get("origin").is_none());
    }

    #[test]
    fn manual_narrow_escape_builds_twig_with_spike_origin_and_residual_cap() {
        let geometry = prepare_geometry(slab_and_tip());
        let mut req = manual_request(
            "manualNarrowEscape",
            Vec3::new(0.0, 0.0, 2.0),
            Vec3::new(0.0, 0.0, -1.0),
        );
        req.residual_flank_cap_mm = Some(0.2);
        let bridge = build_cavity_bridge(&geometry, &req).expect("manual narrow twig");
        assert_eq!(bridge.kind, "twig");
        assert_eq!(bridge.entity["origin"], json!("spike"));
        // Swap puts the lower floor contact in disk A and the tip contact in
        // disk B; the residual flank cap clamps the endpoint closest to the tip.
        let disk_a = &bridge.entity["contactDiskA"];
        let disk_b = &bridge.entity["contactDiskB"];
        assert_close(disk_a["pos"]["z"].as_f64().unwrap(), 0.0, "floor disk z");
        assert_close(disk_b["pos"]["z"].as_f64().unwrap(), 2.0, "tip disk z");
        assert!(disk_a["profile"].get("maxSafePenetrationMm").is_none());
        assert_close(
            disk_b["profile"]["maxSafePenetrationMm"].as_f64().unwrap(),
            0.2,
            "residual flank cap on tip disk",
        );
    }

    #[test]
    fn manual_narrow_escape_preview_cold_parity_accepts_thin_plate() {
        // Plate 0.8..1.0 mm: warm SDF probes at bPos - 0.25*n = 0.75 (outside),
        // cold preview parity probes at bPos - 0.12*n = 0.88 (inside).
        let mut soup = Vec::new();
        push_box(&mut soup, [-3.0, -3.0, 0.8], [3.0, 3.0, 1.0]);
        let geometry = prepare_geometry(soup);
        let mut warm = manual_request(
            "manualNarrowEscape",
            Vec3::new(0.0, 0.0, 2.0),
            Vec3::new(0.0, 0.0, -1.0),
        );
        warm.is_preview = true;
        warm.has_warm_sdf_cache = true;
        assert!(build_cavity_bridge(&geometry, &warm).is_none());

        let mut cold = warm.clone();
        cold.has_warm_sdf_cache = false;
        let bridge = build_cavity_bridge(&geometry, &cold).expect("cold parity narrow twig");
        assert_eq!(bridge.kind, "twig");
        assert_eq!(bridge.entity["origin"], json!("spike"));
        let disk_a = &bridge.entity["contactDiskA"];
        let disk_b = &bridge.entity["contactDiskB"];
        assert_close(disk_a["pos"]["z"].as_f64().unwrap(), 1.0, "plate disk z");
        assert_close(disk_b["pos"]["z"].as_f64().unwrap(), 2.0, "tip disk z");
    }

    #[test]
    fn manual_narrow_escape_grazed_fallback_runs_broad_floor_search() {
        // 0.1 mm plate: every top-face landing fails the narrow probe's interior
        // backing (SDF at -0.25 mm is below the plate), so the grazed flag must
        // fall back to the broad vertical floor search.
        let mut soup = Vec::new();
        push_box(&mut soup, [-3.0, -3.0, 0.9], [3.0, 3.0, 1.0]);
        let geometry = prepare_geometry(soup);
        let mut req = manual_request(
            "manualNarrowEscape",
            Vec3::new(0.0, 0.0, 2.0),
            Vec3::new(0.0, 0.0, -1.0),
        );
        req.was_grazed_steep_flank = false;
        assert!(build_cavity_bridge(&geometry, &req).is_none());

        req.was_grazed_steep_flank = true;
        let bridge = build_cavity_bridge(&geometry, &req).expect("grazed fallback broad twig");
        assert_eq!(bridge.kind, "twig");
        // The fallback call forwards sizing.origin (none here), not 'spike'.
        assert!(bridge.entity.get("origin").is_none());
        assert_close(
            bridge.entity["contactDiskA"]["pos"]["z"].as_f64().unwrap(),
            1.0,
            "plate disk z",
        );
    }

    #[test]
    fn manual_narrow_escape_preview_and_non_preview_use_different_ray_sets() {
        let geometry = prepare_geometry(wall_soup(2.0));
        let mut preview = manual_request(
            "manualNarrowEscape",
            Vec3::new(0.0, 0.0, 2.0),
            Vec3::new(0.0, 0.0, -1.0),
        );
        preview.is_preview = true;
        let preview_bridge = build_cavity_bridge(&geometry, &preview).expect("preview wall twig");
        let preview_z = preview_bridge.entity["contactDiskA"]["pos"]["z"]
            .as_f64()
            .unwrap();
        assert_close(
            preview_bridge.entity["contactDiskA"]["pos"]["x"].as_f64().unwrap(),
            1.2,
            "preview wall x",
        );

        let mut non_preview = preview.clone();
        non_preview.is_preview = false;
        let non_preview_bridge =
            build_cavity_bridge(&geometry, &non_preview).expect("non-preview wall twig");
        let non_preview_z = non_preview_bridge.entity["contactDiskA"]["pos"]["z"]
            .as_f64()
            .unwrap();
        // Preview searches only offset 0.25 / radius 0 / angles 20,38,54; the
        // full ray set (extra 56 deg + ring radii) lands higher on the wall.
        assert!(
            preview_z < 1.0,
            "preview landing z {preview_z} should be on the lower 54-deg ray"
        );
        assert!(
            non_preview_z > 1.0,
            "non-preview landing z {non_preview_z} should come from the wider ray set"
        );
    }

    #[test]
    fn manual_broad_cavity_builds_stick_over_cutoff_without_origin() {
        let mut soup = Vec::new();
        push_box(&mut soup, [-6.0, -6.0, -4.0], [6.0, 6.0, -2.0]);
        let geometry = prepare_geometry(soup);
        let mut req = manual_request(
            "manualBroadCavity",
            Vec3::new(0.0, 0.0, 4.2),
            Vec3::new(0.0, 0.0, -1.0),
        );
        req.origin = Some("stabilizer".to_string());
        let bridge = build_cavity_bridge(&geometry, &req).expect("manual broad stick");
        assert_eq!(bridge.kind, "stick");
        assert!(bridge.entity.get("origin").is_none());
        let entity = &bridge.entity;
        assert_close(
            entity["contactConeA"]["pos"]["z"].as_f64().unwrap(),
            -2.0,
            "floor cone z",
        );
        assert_close(
            entity["contactConeB"]["pos"]["z"].as_f64().unwrap(),
            4.2,
            "tip cone z",
        );
        let segment = &entity["segments"][0];
        assert_close(
            segment["bottomJoint"]["pos"]["z"].as_f64().unwrap(),
            0.68,
            "lower socket z",
        );
        assert_close(
            segment["topJoint"]["pos"]["z"].as_f64().unwrap(),
            1.52,
            "upper socket z",
        );
    }

    #[test]
    fn manual_broad_cavity_cold_stick_preview_applies_thin_wall_caps() {
        // 0.5 mm slab: the thin-wall probe returns 0.45 * 0.5 = 0.225 mm at the
        // floor contact. The cold preview builds the stick without mesh and
        // applies the same caps afterwards through the manual edge safeguards.
        let mut soup = Vec::new();
        push_box(&mut soup, [-6.0, -6.0, -2.5], [6.0, 6.0, -2.0]);
        let geometry = prepare_geometry(soup);
        let mut req = manual_request(
            "manualBroadCavity",
            Vec3::new(0.0, 0.0, 4.2),
            Vec3::new(0.0, 0.0, -1.0),
        );
        req.is_preview = true;
        req.has_warm_sdf_cache = false;
        let cold = build_cavity_bridge(&geometry, &req).expect("cold preview stick");
        assert_eq!(cold.kind, "stick");
        // Swap puts the lower floor cone in contactConeA.
        let cold_cap = cold.entity["contactConeA"]["profile"]["maxSafePenetrationMm"]
            .as_f64()
            .expect("cold floor cone thin-wall cap");
        assert_close(cold_cap, 0.225, "cold thin-wall cap");

        let mut warm = req.clone();
        warm.has_warm_sdf_cache = true;
        let warm_bridge = build_cavity_bridge(&geometry, &warm).expect("warm preview stick");
        let warm_cap = warm_bridge.entity["contactConeA"]["profile"]["maxSafePenetrationMm"]
            .as_f64()
            .expect("warm floor cone thin-wall cap");
        assert_close(warm_cap, cold_cap, "warm/cold cap parity");
    }
}
