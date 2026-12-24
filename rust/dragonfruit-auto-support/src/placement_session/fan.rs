//! Native port of `fanLeafToHost` (`autoPlace.ts:7935-8746`) and its member
//! builders (`buildLeafData`, `buildBranchData`, `buildHostedBranch`,
//! `collectContinuousAndKnottedCandidates`).
//!
//! One batch call processes jobs sequentially against the session draft and
//! returns the results plus the accumulated delta ops. Every native mutation
//! is recorded through `Session::record_native_delta` in the exact JS order.

use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::f64::consts::PI;

use rayon::prelude::*;
use uuid::Uuid;

use super::draft::{FanSiblingEntry, NativeDraft};
use super::geometry::{self, BranchConePlacementResult, PreparedGeometry};
use super::protocol::{
    AutoSettingsBandDto, ContactConeEntity, DeltaOpDto, DraftDeltaDto, FanPlaceJobDto,
    FanPlaceResultDto, FanShaftPointDto, HostEntity, JointEntity, KnotEntity, LeafCapAnchorDto,
    LeafEntity, RescueSpanOverride, SegmentEntity, SizingOverridesDto, SupportTipProfile,
    TipOptionsDto, Vec3,
};
use super::settings::SessionSettings;
use super::tip_index::TipConflictOptions;
use super::Session;

// ---------------------------------------------------------------------------
// Constants mirroring `constants.ts` / `leafConsolidation.ts` / `autoPlace.ts`
// ---------------------------------------------------------------------------

const MIN_CONTACT_TIP_DIAMETER_MM: f64 = 0.22;
const MAX_LEAF_SPAN_BEFORE_BRANCH_MM: f64 = 4.5;
const MAX_LEAF_FALLBACK_SPAN_MM: f64 = 5.9;
const FAN_LINK_TIP_INSET_MM: f64 = 0.5;
const FAN_SHAFT_GRID_MIN_POINTS: usize = 256;
const FAN_SHAFT_GRID_CELL_MM: f64 = 8.0;
const SEGMENT_GROUP_GRID_CELL_MM: f64 = 8.0;
const SEGMENT_GROUP_GRID_MIN_GROUPS: usize = 24;
const MAX_SHARED_KNOT_HOSTED_MEMBERS: usize = 4;
const KNOT_SNAP_SPAN_SLACK_MM: f64 = 0.35;
const DEFAULT_CAP_LIMIT_RAD: f64 = PI / 4.0;
const JOINT_DIAMETER_OFFSET_MM: f64 = 0.1;

fn knot_azimuth_min_sep_cos() -> f64 {
    (35.0_f64 * PI / 180.0).cos()
}

// ---------------------------------------------------------------------------
// Public call API
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Default)]
pub struct FanTipOptions {
    pub tip_index: bool,
    pub exclude_entity_ids: Option<HashSet<String>>,
    pub exclude_candidate_host_ids: Option<HashSet<String>>,
    pub allow_colocated_brace: bool,
    pub relaxed_protected_packing: bool,
    pub defer_tip_index_update: bool,
    pub allow_supersede: Option<bool>,
    pub pre_resolved_tip: bool,
    pub pre_resolved_normal: Option<Vec3>,
    pub skip_surface_raycast: bool,
    pub min_knot_z: Option<f64>,
    pub reject_non_leaf: bool,
    pub max_accepted_span_mm: Option<f64>,
    pub validate_leaf_frustum: bool,
}

/// Shared mesh-collision results for repeated fan attempts against the same
/// contact and shaft sample. Keyed by exact f64 bits of the target, leaf cap
/// normal, and shaft point, plus whether the link is a branch.
#[derive(Default)]
pub(crate) struct FanCollisionCache {
    pub(crate) entries: HashMap<FanCollisionKey, u8>,
    pub(crate) branch_sdf_entries: HashMap<BranchSdfKey, bool>,
    pub(crate) leaf_frustum_entries: HashMap<LeafFrustumKey, bool>,
    pub(crate) hits: u64,
    pub(crate) queries: u64,
}

impl FanCollisionCache {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    pub(crate) fn trim_if_large(&mut self) {
        if self.entries.len() > 65_536 {
            self.entries.clear();
        }
        if self.branch_sdf_entries.len() > 65_536 {
            self.branch_sdf_entries.clear();
        }
        if self.leaf_frustum_entries.len() > 65_536 {
            self.leaf_frustum_entries.clear();
        }
    }

    fn get(&mut self, key: &FanCollisionKey) -> Option<u8> {
        match self.entries.get(key) {
            Some(value) => {
                self.hits += 1;
                Some(*value)
            }
            None => None,
        }
    }

    fn insert(&mut self, key: FanCollisionKey, state: u8) {
        self.queries += 1;
        self.entries.insert(key, state);
    }

    pub(crate) fn get_branch_sdf(&mut self, key: &BranchSdfKey) -> Option<bool> {
        match self.branch_sdf_entries.get(key) {
            Some(&value) => {
                self.hits += 1;
                Some(value)
            }
            None => None,
        }
    }

    pub(crate) fn insert_branch_sdf(&mut self, key: BranchSdfKey, blocked: bool) {
        self.queries += 1;
        self.branch_sdf_entries.insert(key, blocked);
    }

    pub(crate) fn get_leaf_frustum(&mut self, key: &LeafFrustumKey) -> Option<bool> {
        match self.leaf_frustum_entries.get(key) {
            Some(&value) => {
                self.hits += 1;
                Some(value)
            }
            None => None,
        }
    }

    pub(crate) fn insert_leaf_frustum(&mut self, key: LeafFrustumKey, collides: bool) {
        self.queries += 1;
        self.leaf_frustum_entries.insert(key, collides);
    }

    pub(crate) fn merge_from(&mut self, other: FanCollisionCache) {
        self.hits += other.hits;
        self.queries += other.queries;
        self.entries.extend(other.entries);
        self.branch_sdf_entries.extend(other.branch_sdf_entries);
        self.leaf_frustum_entries.extend(other.leaf_frustum_entries);
    }
}

pub(crate) struct LayeredCollisionCache<'a> {
    pub(crate) ro: Option<&'a FanCollisionCache>,
    pub(crate) rw: Option<&'a mut FanCollisionCache>,
}

impl<'a> LayeredCollisionCache<'a> {
    pub(crate) fn from_mut(rw: Option<&'a mut FanCollisionCache>) -> Self {
        Self { ro: None, rw }
    }

    pub(crate) fn layered(ro: &'a FanCollisionCache, rw: &'a mut FanCollisionCache) -> Self {
        Self {
            ro: Some(ro),
            rw: Some(rw),
        }
    }

    fn get(&mut self, key: &FanCollisionKey) -> Option<u8> {
        if let Some(ro) = self.ro {
            if let Some(&v) = ro.entries.get(key) {
                if let Some(rw) = self.rw.as_deref_mut() {
                    rw.hits += 1;
                }
                return Some(v);
            }
        }
        if let Some(rw) = self.rw.as_deref_mut() {
            return rw.get(key);
        }
        None
    }

    fn insert(&mut self, key: FanCollisionKey, state: u8) {
        if let Some(rw) = self.rw.as_deref_mut() {
            rw.insert(key, state);
        }
    }

    fn get_branch_sdf(&mut self, key: &BranchSdfKey) -> Option<bool> {
        if let Some(ro) = self.ro {
            if let Some(&v) = ro.branch_sdf_entries.get(key) {
                if let Some(rw) = self.rw.as_deref_mut() {
                    rw.hits += 1;
                }
                return Some(v);
            }
        }
        if let Some(rw) = self.rw.as_deref_mut() {
            return rw.get_branch_sdf(key);
        }
        None
    }

    fn insert_branch_sdf(&mut self, key: BranchSdfKey, blocked: bool) {
        if let Some(rw) = self.rw.as_deref_mut() {
            rw.insert_branch_sdf(key, blocked);
        }
    }

    fn get_leaf_frustum(&mut self, key: &LeafFrustumKey) -> Option<bool> {
        if let Some(ro) = self.ro {
            if let Some(&v) = ro.leaf_frustum_entries.get(key) {
                if let Some(rw) = self.rw.as_deref_mut() {
                    rw.hits += 1;
                }
                return Some(v);
            }
        }
        if let Some(rw) = self.rw.as_deref_mut() {
            return rw.get_leaf_frustum(key);
        }
        None
    }

    fn insert_leaf_frustum(&mut self, key: LeafFrustumKey, collides: bool) {
        if let Some(rw) = self.rw.as_deref_mut() {
            rw.insert_leaf_frustum(key, collides);
        }
    }
}

/// Immutable read-only snapshot of a `Session` for Rayon parallel fan workers.
pub(crate) struct FanReadOnlyEnv<'a> {
    pub(crate) draft: &'a NativeDraft,
    pub(crate) tip_index: &'a super::tip_index::TipSpatialIndex,
    pub(crate) settings: &'a SessionSettings,
    pub(crate) ro_cone_cache: &'a HashMap<String, BranchConePlacementResult>,
    pub(crate) ro_normal_cache: &'a HashMap<super::NormalCacheKey, geometry::ResolvedSurfaceNormal>,
    pub(crate) ro_collision_cache: &'a FanCollisionCache,
}

/// Thread-local cache misses accumulated during a Rayon parallel fan wave.
#[derive(Default)]
pub(crate) struct FanLocalCaches {
    pub(crate) cone_cache: HashMap<String, BranchConePlacementResult>,
    pub(crate) normal_cache: HashMap<super::NormalCacheKey, geometry::ResolvedSurfaceNormal>,
    pub(crate) collision_cache: FanCollisionCache,
}

impl FanLocalCaches {
    pub(crate) fn merge_into(self, session: &mut Session, collision_cache: &mut FanCollisionCache) {
        for (k, v) in self.cone_cache {
            session.cone_cache.entry(k).or_insert(v);
        }
        for (k, v) in self.normal_cache {
            if session.normal_cache.len() < 16_384 {
                session.normal_cache.entry(k).or_insert(v);
            }
        }
        collision_cache.merge_from(self.collision_cache);
    }
}

#[derive(Clone, Debug)]
pub(crate) enum EvaluatedAttachment {
    Leaf {
        leaf: LeafEntity,
        added_knot: Option<KnotEntity>,
        knot_id_prefix: String,
        superseded_leaf_id: Option<String>,
        overrides: SizingOverridesDto,
        result: FanPlaceResultDto,
    },
    Branch {
        branch: HostEntity,
        added_knot: Option<KnotEntity>,
        knot_id_prefix: String,
        superseded_leaf_id: Option<String>,
        overrides: SizingOverridesDto,
        result: FanPlaceResultDto,
    },
}

#[derive(Clone, Debug)]
pub(crate) enum EvaluatedFanOutcome {
    Attach(EvaluatedAttachment),
    DryRunSuccess(FanPlaceResultDto),
    Refused(FanPlaceResultDto),
}

impl EvaluatedFanOutcome {
    pub(crate) fn is_ok(&self) -> bool {
        matches!(self, Self::Attach(_) | Self::DryRunSuccess(_))
    }

    pub(crate) fn into_refusal(self) -> FanPlaceResultDto {
        match self {
            Self::Refused(r) => r,
            Self::DryRunSuccess(r) => r,
            Self::Attach(EvaluatedAttachment::Leaf { result, .. })
            | Self::Attach(EvaluatedAttachment::Branch { result, .. }) => result,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) struct FanCollisionKey {
    target_bits: [u64; 3],
    normal_bits: [u64; 3],
    pos_bits: [u64; 3],
    branch: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) struct BranchSdfKey {
    knot_bits: [u64; 3],
    socket_bits: [u64; 3],
    shaft_dia_bits: u64,
    rerouted: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) struct LeafFrustumKey {
    knot_bits: [u64; 3],
    pos_bits: [u64; 3],
    normal_bits: [u64; 3],
    surf_normal_bits: [u64; 3],
    contact_dia_bits: u64,
    body_dia_bits: u64,
    length_bits: u64,
    disk_override_bits: u64,
}

impl LeafFrustumKey {
    pub(crate) fn new(knot_pos: Vec3, cone: &ContactConeEntity) -> Self {
        let sn = cone.surface_normal.unwrap_or(cone.normal);
        Self {
            knot_bits: [knot_pos.x.to_bits(), knot_pos.y.to_bits(), knot_pos.z.to_bits()],
            pos_bits: [cone.pos.x.to_bits(), cone.pos.y.to_bits(), cone.pos.z.to_bits()],
            normal_bits: [
                cone.normal.x.to_bits(),
                cone.normal.y.to_bits(),
                cone.normal.z.to_bits(),
            ],
            surf_normal_bits: [sn.x.to_bits(), sn.y.to_bits(), sn.z.to_bits()],
            contact_dia_bits: cone.profile.contact_diameter_mm.to_bits(),
            body_dia_bits: cone.profile.body_diameter_mm.to_bits(),
            length_bits: cone.profile.length_mm.to_bits(),
            disk_override_bits: cone
                .disk_length_override
                .map_or(u64::MAX, f64::to_bits),
        }
    }
}

fn contact_cone_collides_layered(
    geom: &PreparedGeometry,
    knot_pos: Vec3,
    cone: &ContactConeEntity,
    cache: &mut LayeredCollisionCache<'_>,
) -> bool {
    let key = LeafFrustumKey::new(knot_pos, cone);
    if let Some(hit) = cache.get_leaf_frustum(&key) {
        return hit;
    }
    let collides = geometry::contact_cone_collides(geom, knot_pos, cone);
    cache.insert_leaf_frustum(key, collides);
    collides
}

pub(crate) fn contact_cone_collides_cached(
    geom: &PreparedGeometry,
    knot_pos: Vec3,
    cone: &ContactConeEntity,
    cache: Option<&mut FanCollisionCache>,
) -> bool {
    let mut layered = LayeredCollisionCache::from_mut(cache);
    contact_cone_collides_layered(geom, knot_pos, cone, &mut layered)
}

#[derive(Clone, Debug)]
pub struct FanLeafCall<'a> {
    pub target: Vec3,
    pub model_id: &'a str,
    pub shaft_points: &'a [FanShaftPointDto],
    pub grid_host_ids: &'a HashSet<String>,
    pub knot_id_prefix: &'a str,
    pub fan_radius_mm: f64,
    pub grid_host_fan_radius_mm: f64,
    pub max_angle_deg: f64,
    pub max_attachments: f64,
    pub origin: Option<&'a str>,
    pub host_order: &'a str,
    pub rescue_span_override_mm: RescueSpanOverride,
    pub exclude_host_ids: &'a HashSet<String>,
    pub exclude_member_id: Option<&'a str>,
    pub auto_settings_band: &'a AutoSettingsBandDto,
    pub tip_diameter_mm: Option<f64>,
    pub leaf_cap_orbit: bool,
    pub leaf_rim_slack_deg: f64,
    pub edge_safeguards: bool,
    pub normal_synthesis_mode: &'a str,
    pub member_host_shaft_ratio: f64,
    pub tip_options: FanTipOptions,
}

fn tip_options_from_dto(dto: Option<&TipOptionsDto>) -> FanTipOptions {
    match dto {
        None => FanTipOptions::default(),
        Some(t) => FanTipOptions {
            tip_index: t.tip_index,
            exclude_entity_ids: t
                .exclude_entity_ids
                .as_ref()
                .map(|ids| ids.iter().cloned().collect()),
            exclude_candidate_host_ids: t
                .exclude_candidate_host_ids
                .as_ref()
                .map(|ids| ids.iter().cloned().collect()),
            allow_colocated_brace: t.allow_colocated_brace,
            relaxed_protected_packing: t.relaxed_protected_packing,
            defer_tip_index_update: t.defer_tip_index_update,
            allow_supersede: t.allow_supersede,
            pre_resolved_tip: t.pre_resolved_tip,
            pre_resolved_normal: t.pre_resolved_normal,
            skip_surface_raycast: t.skip_surface_raycast,
            min_knot_z: t.min_knot_z,
            reject_non_leaf: t.reject_non_leaf,
            max_accepted_span_mm: t.max_accepted_span_mm,
            validate_leaf_frustum: t.validate_leaf_frustum,
        },
    }
}

fn prefetch_fan_batch_caches(
    session: &mut Session,
    jobs: &[FanPlaceJobDto],
    geom: &PreparedGeometry,
) {
    if jobs.len() < 4 {
        return;
    }
    let mut seen_normals: HashSet<super::NormalCacheKey> = HashSet::new();
    let mut pending_normals: Vec<(super::NormalCacheKey, Vec3, String, f64, bool, f64, bool)> =
        Vec::new();

    for job in jobs {
        let tip_opts = job.tip_options.as_ref();
        let skip_raycast = tip_opts.map_or(false, |t| {
            t.skip_surface_raycast
                || (t.pre_resolved_tip
                    && t.pre_resolved_normal
                        .map_or(false, |n| n.z.abs() < 0.25))
        });
        if skip_raycast {
            continue;
        }
        let mode = job
            .normal_synthesis_mode
            .as_deref()
            .unwrap_or(&session.settings.normal_synthesis_mode);
        let contact_radius_mm = job.auto_settings_band.tip_contact_diameter_mm * 0.5;
        let pre_resolved_tip = tip_opts.map_or(false, |t| t.pre_resolved_tip);
        let key = super::NormalCacheKey::new(
            job.target,
            mode,
            contact_radius_mm,
            job.leaf_cap_orbit,
            job.leaf_rim_slack_deg,
            pre_resolved_tip,
        );
        if !session.normal_cache.contains_key(&key) && seen_normals.insert(key.clone()) {
            pending_normals.push((
                key,
                job.target,
                mode.to_string(),
                contact_radius_mm,
                job.leaf_cap_orbit,
                job.leaf_rim_slack_deg,
                pre_resolved_tip,
            ));
        }
    }

    if !pending_normals.is_empty() {
        let settings = &session.settings;
        let resolved: Vec<(super::NormalCacheKey, geometry::ResolvedSurfaceNormal)> =
            pending_normals
                .into_par_iter()
                .map(
                    |(key, target, mode, contact_radius_mm, extract_cap, rim_slack, pre_res)| {
                        let r = geometry::resolve_surface_normal(
                            geom,
                            settings,
                            target,
                            &mode,
                            contact_radius_mm,
                            extract_cap,
                            rim_slack,
                            pre_res,
                        );
                        (key, r)
                    },
                )
                .collect();
        for (key, r) in resolved {
            if session.normal_cache.len() < 16_384 {
                session.normal_cache.insert(key, r);
            }
        }
    }

    // Collect distinct trunk shaft diameters (typically 1-2 values) so branch-cone
    // pre-warm hits both band shaft and host-ratio-floored shaft keys.
    let mut host_diameters: Vec<f64> = Vec::new();
    for trunk in session.draft.trunks.values() {
        for seg in &trunk.segments {
            let d = if seg.diameter == 0.0 { 1.0 } else { seg.diameter };
            if !host_diameters.iter().any(|&v| (v - d).abs() < 1e-6) {
                host_diameters.push(d);
                if host_diameters.len() >= 16 {
                    break;
                }
            }
        }
        if host_diameters.len() >= 16 {
            break;
        }
    }

    let mut cone_specs: Vec<geometry::BranchConePrewarmSpec> = Vec::new();
    for job in jobs {
        let tip_opts = job.tip_options.as_ref();
        if tip_opts.map_or(false, |t| t.reject_non_leaf) {
            continue;
        }
        let max_reach = job
            .fan_radius_mm
            .max(job.grid_host_fan_radius_mm)
            .max(job.fallback_shaft_pool_radius_mm.unwrap_or(0.0));
        if max_reach <= MAX_LEAF_SPAN_BEFORE_BRANCH_MM {
            continue;
        }
        let skip_raycast = tip_opts.map_or(false, |t| {
            t.skip_surface_raycast
                || (t.pre_resolved_tip
                    && t.pre_resolved_normal
                        .map_or(false, |n| n.z.abs() < 0.25))
        });
        let (tip_pos, tip_normal) = if skip_raycast {
            let fallback = tip_opts
                .and_then(|t| t.pre_resolved_normal)
                .unwrap_or(Vec3::new(0.0, 0.0, -1.0));
            let n_len = fallback.hypot();
            let n_len = if n_len == 0.0 { 1.0 } else { n_len };
            (job.target, fallback.scale(1.0 / n_len))
        } else {
            let mode = job
                .normal_synthesis_mode
                .as_deref()
                .unwrap_or(&session.settings.normal_synthesis_mode);
            let contact_radius_mm = job.auto_settings_band.tip_contact_diameter_mm * 0.5;
            let pre_resolved_tip = tip_opts.map_or(false, |t| t.pre_resolved_tip);
            let key = super::NormalCacheKey::new(
                job.target,
                mode,
                contact_radius_mm,
                job.leaf_cap_orbit,
                job.leaf_rim_slack_deg,
                pre_resolved_tip,
            );
            let Some(res) = session.normal_cache.get(&key) else {
                continue;
            };
            if pre_resolved_tip && (!res.hit || (res.point.z - job.target.z).abs() > 0.35) {
                let n = tip_opts
                    .and_then(|t| t.pre_resolved_normal)
                    .unwrap_or(res.normal);
                (job.target, n)
            } else {
                let n = if !res.hit {
                    tip_opts
                        .and_then(|t| t.pre_resolved_normal)
                        .unwrap_or(res.normal)
                } else {
                    res.normal
                };
                (res.point, n)
            }
        };
        let band = &job.auto_settings_band;
        let capped_tip = job
            .tip_diameter_mm
            .map(|d| MIN_CONTACT_TIP_DIAMETER_MM.max(d));
        let tip_contact = Some(capped_tip.unwrap_or(band.tip_contact_diameter_mm));
        let host_ratio = job
            .member_host_shaft_ratio
            .unwrap_or(session.settings.member_host_shaft_ratio);

        cone_specs.push(geometry::BranchConePrewarmSpec {
            tip_pos,
            tip_normal,
            shaft_diameter_mm: band.shaft_diameter_mm,
            tip_contact_diameter_mm: tip_contact,
            tip_length_mm: Some(band.tip_length_mm),
            tip_penetration_mm: Some(band.tip_penetration_mm),
        });
        for &hd in &host_diameters {
            let floored = band.shaft_diameter_mm.max(hd * host_ratio);
            if (floored - band.shaft_diameter_mm).abs() > 1e-6 {
                cone_specs.push(geometry::BranchConePrewarmSpec {
                    tip_pos,
                    tip_normal,
                    shaft_diameter_mm: floored,
                    tip_contact_diameter_mm: tip_contact,
                    tip_length_mm: Some(band.tip_length_mm),
                    tip_penetration_mm: Some(band.tip_penetration_mm),
                });
            }
        }
    }
    if !cone_specs.is_empty() {
        geometry::prewarm_branch_cones_par(
            geom,
            &session.settings,
            &cone_specs,
            &mut session.cone_cache,
        );
    }
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct SpatialFootprint2D {
    pub(crate) min_x: f64,
    pub(crate) max_x: f64,
    pub(crate) min_y: f64,
    pub(crate) max_y: f64,
}

impl SpatialFootprint2D {
    pub(crate) fn from_point(p: Vec3, radius_mm: f64) -> Self {
        Self {
            min_x: p.x - radius_mm,
            max_x: p.x + radius_mm,
            min_y: p.y - radius_mm,
            max_y: p.y + radius_mm,
        }
    }

    pub(crate) fn include_point(&mut self, p: Vec3, pad_mm: f64) {
        self.min_x = self.min_x.min(p.x - pad_mm);
        self.max_x = self.max_x.max(p.x + pad_mm);
        self.min_y = self.min_y.min(p.y - pad_mm);
        self.max_y = self.max_y.max(p.y + pad_mm);
    }

    pub(crate) fn overlaps(&self, other: &Self) -> bool {
        self.min_x <= other.max_x
            && self.max_x >= other.min_x
            && self.min_y <= other.max_y
            && self.max_y >= other.min_y
    }
}

/// Partition `pending` indices (in original order) into a pairwise-disjoint
/// `wave` and the `remaining` indices. Every item admitted to `wave` is
/// disjoint from both earlier items in `wave` and earlier deferred items,
/// preserving exact sequential semantics.
pub(crate) fn pick_disjoint_wave_indices<'a, F, K>(
    pending: &[usize],
    footprint_of: F,
    conflict_key_of: K,
    max_wave: usize,
) -> (Vec<usize>, Vec<usize>)
where
    F: Fn(usize) -> SpatialFootprint2D,
    K: Fn(usize) -> Option<&'a str>,
{
    let mut wave: Vec<usize> = Vec::with_capacity(pending.len().min(max_wave));
    let mut remaining: Vec<usize> = Vec::new();
    let mut wave_boxes: Vec<SpatialFootprint2D> = Vec::with_capacity(pending.len().min(max_wave));
    let mut blocked_boxes: Vec<SpatialFootprint2D> = Vec::new();
    let mut seen_keys: HashSet<&'a str> = HashSet::new();

    for &idx in pending {
        let fp = footprint_of(idx);
        let key = conflict_key_of(idx);
        let key_conflict = key.map_or(false, |k| seen_keys.contains(k));
        let box_conflict = wave.len() >= max_wave
            || wave_boxes.iter().any(|b| b.overlaps(&fp))
            || blocked_boxes.iter().any(|b| b.overlaps(&fp));
        if !key_conflict && !box_conflict {
            wave.push(idx);
            wave_boxes.push(fp);
            if let Some(k) = key {
                seen_keys.insert(k);
            }
        } else {
            remaining.push(idx);
            blocked_boxes.push(fp);
            if let Some(k) = key {
                seen_keys.insert(k);
            }
        }
    }
    (wave, remaining)
}

fn evaluate_single_job_readonly(
    env: &FanReadOnlyEnv<'_>,
    local: &mut FanLocalCaches,
    job: &FanPlaceJobDto,
    geom: &PreparedGeometry,
) -> (EvaluatedFanOutcome, Vec<String>) {
    let grid_host_ids: HashSet<String> = job.grid_host_ids.iter().cloned().collect();
    let exclude_host_ids: HashSet<String> = job
        .exclude_host_ids
        .as_ref()
        .map(|ids| ids.iter().cloned().collect())
        .unwrap_or_default();
    let tip_options = tip_options_from_dto(job.tip_options.as_ref());
    let host_order = job.host_order.as_deref().unwrap_or("steepest");
    let normal_synthesis_mode = job
        .normal_synthesis_mode
        .as_deref()
        .unwrap_or(&env.settings.normal_synthesis_mode)
        .to_string();
    let member_host_shaft_ratio = job
        .member_host_shaft_ratio
        .unwrap_or(env.settings.member_host_shaft_ratio);

    let collect_pool = |radius: f64| -> Vec<FanShaftPointDto> {
        if job.include_branches {
            env.draft
                .collect_trunk_and_branch_fan_shaft_points_near(&job.model_id, job.target, radius)
        } else {
            env.draft
                .collect_host_fan_shaft_points_near(&job.model_id, job.target, radius)
        }
    };

    let owned_primary_points: Option<Vec<FanShaftPointDto>> = if job.shaft_points.is_some() {
        None
    } else if let Some(pref_id) = job.preferred_host_id.as_deref() {
        Some(env.draft.collect_host_fan_shaft_points_for_host(pref_id))
    } else {
        let radius = job
            .shaft_pool_radius_mm
            .unwrap_or_else(|| job.fan_radius_mm.max(job.grid_host_fan_radius_mm));
        Some(collect_pool(radius))
    };
    let primary_slice: &[FanShaftPointDto] = match (&job.shaft_points, &owned_primary_points) {
        (Some(pts), _) => pts.as_slice(),
        (None, Some(pts)) => pts.as_slice(),
        (None, None) => &[],
    };

    let mut seen_hosts: HashSet<String> = HashSet::new();
    for sp in primary_slice {
        seen_hosts.insert(sp.host_id.clone());
    }

    let mut outcome = {
        let call = FanLeafCall {
            target: job.target,
            model_id: &job.model_id,
            shaft_points: primary_slice,
            grid_host_ids: &grid_host_ids,
            knot_id_prefix: &job.knot_id_prefix,
            fan_radius_mm: job.fan_radius_mm,
            grid_host_fan_radius_mm: job.grid_host_fan_radius_mm,
            max_angle_deg: job.max_angle_deg,
            max_attachments: job.max_attachments,
            origin: job.origin.as_deref(),
            host_order,
            rescue_span_override_mm: job.rescue_span_override_mm,
            exclude_host_ids: &exclude_host_ids,
            exclude_member_id: job.exclude_member_id.as_deref(),
            auto_settings_band: &job.auto_settings_band,
            tip_diameter_mm: job.tip_diameter_mm,
            leaf_cap_orbit: job.leaf_cap_orbit,
            leaf_rim_slack_deg: job.leaf_rim_slack_deg,
            edge_safeguards: job.edge_safeguards,
            normal_synthesis_mode: &normal_synthesis_mode,
            member_host_shaft_ratio,
            tip_options: tip_options.clone(),
        };
        evaluate_fan_leaf_readonly(env, local, &call, geom)
    };

    if !outcome.is_ok() {
        if let Some(fallback_radius) = job.fallback_shaft_pool_radius_mm {
            let fallback_points = collect_pool(fallback_radius);
            for sp in &fallback_points {
                seen_hosts.insert(sp.host_id.clone());
            }
            let call = FanLeafCall {
                target: job.target,
                model_id: &job.model_id,
                shaft_points: &fallback_points,
                grid_host_ids: &grid_host_ids,
                knot_id_prefix: &job.knot_id_prefix,
                fan_radius_mm: job.fan_radius_mm,
                grid_host_fan_radius_mm: job.grid_host_fan_radius_mm,
                max_angle_deg: job.max_angle_deg,
                max_attachments: job.max_attachments,
                origin: job.origin.as_deref(),
                host_order,
                rescue_span_override_mm: job.rescue_span_override_mm,
                exclude_host_ids: &exclude_host_ids,
                exclude_member_id: job.exclude_member_id.as_deref(),
                auto_settings_band: &job.auto_settings_band,
                tip_diameter_mm: job.tip_diameter_mm,
                leaf_cap_orbit: job.leaf_cap_orbit,
                leaf_rim_slack_deg: job.leaf_rim_slack_deg,
                edge_safeguards: job.edge_safeguards,
                normal_synthesis_mode: &normal_synthesis_mode,
                member_host_shaft_ratio,
                tip_options,
            };
            outcome = evaluate_fan_leaf_readonly(env, local, &call, geom);
        }
    }

    (outcome, seen_hosts.into_iter().collect())
}

fn execute_single_job_sequential(
    session: &mut Session,
    job: &FanPlaceJobDto,
    geom: &PreparedGeometry,
    ops: &mut Vec<DeltaOpDto>,
    collision_cache: &mut FanCollisionCache,
) -> FanPlaceResultDto {
    let grid_host_ids: HashSet<String> = job.grid_host_ids.iter().cloned().collect();
    let exclude_host_ids: HashSet<String> = job
        .exclude_host_ids
        .as_ref()
        .map(|ids| ids.iter().cloned().collect())
        .unwrap_or_default();
    let tip_options = tip_options_from_dto(job.tip_options.as_ref());
    let host_order = job.host_order.as_deref().unwrap_or("steepest");
    let normal_synthesis_mode = job
        .normal_synthesis_mode
        .as_deref()
        .unwrap_or(&session.settings.normal_synthesis_mode)
        .to_string();
    let member_host_shaft_ratio = job
        .member_host_shaft_ratio
        .unwrap_or(session.settings.member_host_shaft_ratio);

    let collect_pool = |draft: &NativeDraft, radius: f64| -> Vec<FanShaftPointDto> {
        if job.include_branches {
            draft.collect_trunk_and_branch_fan_shaft_points_near(&job.model_id, job.target, radius)
        } else {
            draft.collect_host_fan_shaft_points_near(&job.model_id, job.target, radius)
        }
    };

    let owned_primary_points: Option<Vec<FanShaftPointDto>> = if job.shaft_points.is_some() {
        None
    } else if let Some(pref_id) = job.preferred_host_id.as_deref() {
        Some(session.draft.collect_host_fan_shaft_points_for_host(pref_id))
    } else {
        let radius = job
            .shaft_pool_radius_mm
            .unwrap_or_else(|| job.fan_radius_mm.max(job.grid_host_fan_radius_mm));
        Some(collect_pool(&session.draft, radius))
    };
    let primary_slice: &[FanShaftPointDto] = match (&job.shaft_points, &owned_primary_points) {
        (Some(pts), _) => pts.as_slice(),
        (None, Some(pts)) => pts.as_slice(),
        (None, None) => &[],
    };

    let mut result = {
        let call = FanLeafCall {
            target: job.target,
            model_id: &job.model_id,
            shaft_points: primary_slice,
            grid_host_ids: &grid_host_ids,
            knot_id_prefix: &job.knot_id_prefix,
            fan_radius_mm: job.fan_radius_mm,
            grid_host_fan_radius_mm: job.grid_host_fan_radius_mm,
            max_angle_deg: job.max_angle_deg,
            max_attachments: job.max_attachments,
            origin: job.origin.as_deref(),
            host_order,
            rescue_span_override_mm: job.rescue_span_override_mm,
            exclude_host_ids: &exclude_host_ids,
            exclude_member_id: job.exclude_member_id.as_deref(),
            auto_settings_band: &job.auto_settings_band,
            tip_diameter_mm: job.tip_diameter_mm,
            leaf_cap_orbit: job.leaf_cap_orbit,
            leaf_rim_slack_deg: job.leaf_rim_slack_deg,
            edge_safeguards: job.edge_safeguards,
            normal_synthesis_mode: &normal_synthesis_mode,
            member_host_shaft_ratio,
            tip_options: tip_options.clone(),
        };
        fan_leaf_to_host_native_cached(session, &call, geom, ops, collision_cache)
    };

    if !result.ok {
        if let Some(fallback_radius) = job.fallback_shaft_pool_radius_mm {
            let fallback_points = collect_pool(&session.draft, fallback_radius);
            let call = FanLeafCall {
                target: job.target,
                model_id: &job.model_id,
                shaft_points: &fallback_points,
                grid_host_ids: &grid_host_ids,
                knot_id_prefix: &job.knot_id_prefix,
                fan_radius_mm: job.fan_radius_mm,
                grid_host_fan_radius_mm: job.grid_host_fan_radius_mm,
                max_angle_deg: job.max_angle_deg,
                max_attachments: job.max_attachments,
                origin: job.origin.as_deref(),
                host_order,
                rescue_span_override_mm: job.rescue_span_override_mm,
                exclude_host_ids: &exclude_host_ids,
                exclude_member_id: job.exclude_member_id.as_deref(),
                auto_settings_band: &job.auto_settings_band,
                tip_diameter_mm: job.tip_diameter_mm,
                leaf_cap_orbit: job.leaf_cap_orbit,
                leaf_rim_slack_deg: job.leaf_rim_slack_deg,
                edge_safeguards: job.edge_safeguards,
                normal_synthesis_mode: &normal_synthesis_mode,
                member_host_shaft_ratio,
                tip_options,
            };
            result = fan_leaf_to_host_native_cached(session, &call, geom, ops, collision_cache);
        }
    }

    result
}

pub(crate) fn run_fan_place_batch(
    session: &mut Session,
    jobs: &[FanPlaceJobDto],
    geom: &PreparedGeometry,
    stop_on_failure: bool,
) -> (Vec<FanPlaceResultDto>, DraftDeltaDto) {
    prefetch_fan_batch_caches(session, jobs, geom);

    let mut collision_cache = std::mem::take(&mut session.collision_cache);
    collision_cache.trim_if_large();

    let mut ops: Vec<DeltaOpDto> = Vec::new();
    let mut satisfied_groups: HashSet<&str> = HashSet::new();

    if stop_on_failure || jobs.len() < 4 {
        let mut results = Vec::with_capacity(jobs.len());
        for job in jobs {
            if let Some(group_key) = job.group_key.as_deref() {
                if satisfied_groups.contains(group_key) {
                    results.push(refusal("groupSatisfied"));
                    continue;
                }
            }
            let result =
                execute_single_job_sequential(session, job, geom, &mut ops, &mut collision_cache);
            let failed = !result.ok;
            if !failed {
                if let Some(group_key) = job.group_key.as_deref() {
                    satisfied_groups.insert(group_key);
                }
            }
            results.push(result);
            if stop_on_failure && failed {
                break;
            }
        }
        session.collision_cache = collision_cache;
        return (
            results,
            DraftDeltaDto {
                version: session.version,
                ops,
            },
        );
    }

    // Spatial-wave Rayon execution for batch fan placement (`stop_on_failure == false`).
    let mut results: Vec<Option<FanPlaceResultDto>> = vec![None; jobs.len()];
    let mut pending: Vec<usize> = (0..jobs.len()).collect();

    while !pending.is_empty() {
        // Resolve already-satisfied group keys upfront before wave selection.
        let mut live_pending: Vec<usize> = Vec::with_capacity(pending.len());
        for idx in pending {
            if let Some(gk) = jobs[idx].group_key.as_deref() {
                if satisfied_groups.contains(gk) {
                    results[idx] = Some(refusal("groupSatisfied"));
                    continue;
                }
            }
            live_pending.push(idx);
        }
        if live_pending.is_empty() {
            break;
        }

        let (wave, remaining) = pick_disjoint_wave_indices(
            &live_pending,
            |idx| {
                let job = &jobs[idx];
                let reach = job
                    .fan_radius_mm
                    .max(job.grid_host_fan_radius_mm)
                    .max(job.shaft_pool_radius_mm.unwrap_or(0.0))
                    .max(job.fallback_shaft_pool_radius_mm.unwrap_or(0.0));
                SpatialFootprint2D::from_point(job.target, reach + 3.0)
            },
            |idx| jobs[idx].group_key.as_deref(),
            128,
        );
        pending = remaining;

        if wave.len() < 2 {
            for idx in wave {
                let job = &jobs[idx];
                if let Some(gk) = job.group_key.as_deref() {
                    if satisfied_groups.contains(gk) {
                        results[idx] = Some(refusal("groupSatisfied"));
                        continue;
                    }
                }
                let res = execute_single_job_sequential(
                    session,
                    job,
                    geom,
                    &mut ops,
                    &mut collision_cache,
                );
                if res.ok {
                    if let Some(gk) = job.group_key.as_deref() {
                        satisfied_groups.insert(gk);
                    }
                }
                results[idx] = Some(res);
            }
            continue;
        }

        session.draft.warm_read_caches();
        let evaluated: Vec<(usize, EvaluatedFanOutcome, Vec<String>, FanLocalCaches)> = {
            let ro_env = FanReadOnlyEnv {
                draft: &session.draft,
                tip_index: &session.tip_index,
                settings: &session.settings,
                ro_cone_cache: &session.cone_cache,
                ro_normal_cache: &session.normal_cache,
                ro_collision_cache: &collision_cache,
            };
            wave.into_par_iter()
                .map(|idx| {
                    let mut local = FanLocalCaches::default();
                    let (outcome, seen_hosts) =
                        evaluate_single_job_readonly(&ro_env, &mut local, &jobs[idx], geom);
                    (idx, outcome, seen_hosts, local)
                })
                .collect()
        };

        let mut touched_hosts: HashSet<String> = HashSet::new();
        for (idx, outcome, seen_hosts, local) in evaluated {
            local.merge_into(session, &mut collision_cache);
            let job = &jobs[idx];
            if let Some(gk) = job.group_key.as_deref() {
                if satisfied_groups.contains(gk) {
                    results[idx] = Some(refusal("groupSatisfied"));
                    continue;
                }
            }
            let host_conflict = seen_hosts.iter().any(|h| touched_hosts.contains(h));
            let res = if host_conflict {
                execute_single_job_sequential(session, job, geom, &mut ops, &mut collision_cache)
            } else {
                match outcome {
                    EvaluatedFanOutcome::Attach(att) => {
                        let tip_opts = tip_options_from_dto(job.tip_options.as_ref());
                        let mut sink = DeltaSink::Direct(&mut ops);
                        commit_evaluated_fan(
                            session,
                            tip_opts.tip_index,
                            tip_opts.defer_tip_index_update,
                            job.auto_settings_band.tip_contact_diameter_mm,
                            att,
                            &mut sink,
                        )
                    }
                    EvaluatedFanOutcome::DryRunSuccess(r) | EvaluatedFanOutcome::Refused(r) => r,
                }
            };
            if res.ok {
                if let Some(hid) = res.host_id.as_ref() {
                    touched_hosts.insert(hid.clone());
                }
                if let Some(gk) = job.group_key.as_deref() {
                    satisfied_groups.insert(gk);
                }
            }
            results[idx] = Some(res);
        }
    }

    session.collision_cache = collision_cache;

    let final_results: Vec<FanPlaceResultDto> = results
        .into_iter()
        .map(|opt| opt.unwrap_or_else(|| refusal("noHost")))
        .collect();

    (
        final_results,
        DraftDeltaDto {
            version: session.version,
            ops,
        },
    )
}

// ---------------------------------------------------------------------------
// Result helpers
// ---------------------------------------------------------------------------

fn refusal(reason: &str) -> FanPlaceResultDto {
    FanPlaceResultDto {
        ok: false,
        kind: None,
        host_type_id: None,
        host_id: None,
        entity_id: None,
        dist_mm: None,
        angle_deg: None,
        reason: Some(reason.to_string()),
        nearest_host_mm: None,
        nearest_steep_mm: None,
        steep_angle_deg: None,
    }
}

fn refusal_with_diagnostics(
    reason: &str,
    nearest_host_mm: f64,
    nearest_steep_mm: f64,
    steep_angle_deg: f64,
) -> FanPlaceResultDto {
    FanPlaceResultDto {
        ok: false,
        kind: None,
        host_type_id: None,
        host_id: None,
        entity_id: None,
        dist_mm: None,
        angle_deg: None,
        reason: Some(reason.to_string()),
        nearest_host_mm: if nearest_host_mm.is_finite() {
            Some(nearest_host_mm)
        } else {
            None
        },
        nearest_steep_mm: if nearest_steep_mm.is_finite() {
            Some(nearest_steep_mm)
        } else {
            None
        },
        steep_angle_deg: if steep_angle_deg.is_finite() {
            Some(steep_angle_deg)
        } else {
            None
        },
    }
}

fn success_result(
    kind: &str,
    host_type_id: &str,
    host_id: &str,
    entity_id: &str,
    dist_mm: f64,
    angle_deg: f64,
) -> FanPlaceResultDto {
    FanPlaceResultDto {
        ok: true,
        kind: Some(kind.to_string()),
        host_type_id: Some(host_type_id.to_string()),
        host_id: Some(host_id.to_string()),
        entity_id: Some(entity_id.to_string()),
        dist_mm: Some(dist_mm),
        angle_deg: Some(angle_deg),
        reason: None,
        nearest_host_mm: None,
        nearest_steep_mm: None,
        steep_angle_deg: None,
    }
}

// ---------------------------------------------------------------------------
// Normal resolution (cached per fan call)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
struct ResolvedNormalData {
    point: Vec3,
    normal: Vec3,
    cap_anchor: Option<LeafCapAnchorDto>,
    face_index: Option<u32>,
}

struct FanNormalResolver<'a> {
    call: &'a FanLeafCall<'a>,
    geom: &'a PreparedGeometry,
    settings: &'a SessionSettings,
    ro_normal_cache: Option<&'a HashMap<super::NormalCacheKey, geometry::ResolvedSurfaceNormal>>,
    normal_cache: &'a mut HashMap<super::NormalCacheKey, geometry::ResolvedSurfaceNormal>,
    target: Vec3,
    skip_raycast: bool,
    cached: Option<ResolvedNormalData>,
}

impl<'a> FanNormalResolver<'a> {
    fn new(
        call: &'a FanLeafCall<'a>,
        geom: &'a PreparedGeometry,
        settings: &'a SessionSettings,
        ro_normal_cache: Option<&'a HashMap<super::NormalCacheKey, geometry::ResolvedSurfaceNormal>>,
        normal_cache: &'a mut HashMap<super::NormalCacheKey, geometry::ResolvedSurfaceNormal>,
    ) -> Self {
        let skip_raycast = call.tip_options.skip_surface_raycast
            || (call.tip_options.pre_resolved_tip
                && call
                    .tip_options
                    .pre_resolved_normal
                    .map_or(false, |n| n.z.abs() < 0.25));
        Self {
            call,
            geom,
            settings,
            ro_normal_cache,
            normal_cache,
            target: call.target,
            skip_raycast,
            cached: None,
        }
    }

    fn get(&mut self) -> ResolvedNormalData {
        if let Some(cached) = &self.cached {
            return cached.clone();
        }
        let resolved = self.resolve();
        self.cached = Some(resolved.clone());
        resolved
    }

    fn resolve(&mut self) -> ResolvedNormalData {
        if self.skip_raycast {
            let fallback = self
                .call
                .tip_options
                .pre_resolved_normal
                .unwrap_or(Vec3::new(0.0, 0.0, -1.0));
            let n_len = fallback.hypot();
            let n_len = if n_len == 0.0 { 1.0 } else { n_len };
            return ResolvedNormalData {
                point: self.target,
                normal: fallback.scale(1.0 / n_len),
                cap_anchor: None,
                face_index: None,
            };
        }
        let contact_radius_mm = self.call.auto_settings_band.tip_contact_diameter_mm * 0.5;
        let cache_key = super::NormalCacheKey::new(
            self.target,
            &self.call.normal_synthesis_mode,
            contact_radius_mm,
            self.call.leaf_cap_orbit,
            self.call.leaf_rim_slack_deg,
            self.call.tip_options.pre_resolved_tip,
        );
        let resolved = if let Some(hit) = self
            .ro_normal_cache
            .and_then(|ro| ro.get(&cache_key))
            .or_else(|| self.normal_cache.get(&cache_key))
        {
            hit.clone()
        } else {
            let r = geometry::resolve_surface_normal(
                self.geom,
                self.settings,
                self.target,
                &self.call.normal_synthesis_mode,
                contact_radius_mm,
                self.call.leaf_cap_orbit,
                self.call.leaf_rim_slack_deg,
                self.call.tip_options.pre_resolved_tip,
            );
            if self.normal_cache.len() < 16_384 {
                self.normal_cache.insert(cache_key, r.clone());
            }
            r
        };
        if self.call.tip_options.pre_resolved_tip
            && (!resolved.hit || (resolved.point.z - self.target.z).abs() > 0.35)
        {
            let fallback_normal = self
                .call
                .tip_options
                .pre_resolved_normal
                .unwrap_or(resolved.normal);
            return ResolvedNormalData {
                point: self.target,
                normal: fallback_normal,
                cap_anchor: None,
                face_index: None,
            };
        }
        let chosen_normal = if !resolved.hit && self.call.tip_options.pre_resolved_normal.is_some()
        {
            self.call.tip_options.pre_resolved_normal.unwrap()
        } else {
            resolved.normal
        };
        ResolvedNormalData {
            point: resolved.point,
            normal: chosen_normal,
            cap_anchor: resolved.cap_anchor,
            face_index: resolved.face_index,
        }
    }
}

// ---------------------------------------------------------------------------
// Fan shaft spatial grid (`queryFanShaftPointIndices`)
// ---------------------------------------------------------------------------

struct FanShaftGrid {
    cells: HashMap<i64, Vec<usize>>,
}

fn fan_shaft_grid_key(cx: i64, cy: i64) -> i64 {
    (cx + 4096) * 8192 + (cy + 4096)
}

impl FanShaftGrid {
    fn new(shaft_points: &[FanShaftPointDto]) -> Self {
        let mut cells: HashMap<i64, Vec<usize>> = HashMap::new();
        for (i, sp) in shaft_points.iter().enumerate() {
            let cx = (sp.pos.x / FAN_SHAFT_GRID_CELL_MM).floor() as i64;
            let cy = (sp.pos.y / FAN_SHAFT_GRID_CELL_MM).floor() as i64;
            cells
                .entry(fan_shaft_grid_key(cx, cy))
                .or_default()
                .push(i);
        }
        Self { cells }
    }

    fn query(&self, x: f64, y: f64, radius_mm: f64) -> Vec<usize> {
        let cx0 = ((x - radius_mm) / FAN_SHAFT_GRID_CELL_MM).floor() as i64;
        let cx1 = ((x + radius_mm) / FAN_SHAFT_GRID_CELL_MM).floor() as i64;
        let cy0 = ((y - radius_mm) / FAN_SHAFT_GRID_CELL_MM).floor() as i64;
        let cy1 = ((y + radius_mm) / FAN_SHAFT_GRID_CELL_MM).floor() as i64;
        let mut indices = Vec::new();
        for cx in cx0..=cx1 {
            for cy in cy0..=cy1 {
                if let Some(bucket) = self.cells.get(&fan_shaft_grid_key(cx, cy)) {
                    indices.extend(bucket.iter().copied());
                }
            }
        }
        indices.sort_unstable();
        indices
    }
}

// ---------------------------------------------------------------------------
// Candidate / continuous projection machinery
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
struct Cand {
    sp: FanShaftPointDto,
    dist2: f64,
    angle_deg: f64,
    reuse_knot_id: Option<String>,
}

struct CandidateCollection {
    candidates: Vec<Cand>,
    rescue: Vec<Cand>,
    refusal: &'static str,
    nearest_host_mm: f64,
    nearest_steep_mm: f64,
    steep_angle_deg: f64,
}

struct SnapResult {
    knot_id: String,
    knot_t: Option<f64>,
    pos: Vec3,
    dist2: f64,
    angle_deg: f64,
}

#[derive(Clone)]
struct HostedKnotMember {
    member_id: String,
    dir_x: f64,
    dir_y: f64,
}

fn js_cmp_f64(a: f64, b: f64) -> Ordering {
    if a < b {
        Ordering::Less
    } else if a > b {
        Ordering::Greater
    } else {
        Ordering::Equal
    }
}

fn record_refusal(refusal: &mut &'static str, cause: &'static str) {
    if *refusal == "noHost" && cause != "noHost" {
        *refusal = cause;
    }
}

fn rescue_override_number(override_value: RescueSpanOverride) -> Option<f64> {
    match override_value {
        RescueSpanOverride::Absent => None,
        RescueSpanOverride::Infinity => Some(f64::INFINITY),
        RescueSpanOverride::Finite(v) => Some(v),
    }
}

fn compute_rescue_span(
    override_value: RescueSpanOverride,
    explicit_unlimited: bool,
    max_angle_deg: f64,
    limit: f64,
    max_unbraced_span_mm: f64,
) -> f64 {
    if explicit_unlimited {
        return f64::INFINITY;
    }
    let derived = rescue_override_number(override_value).unwrap_or_else(|| {
        if max_angle_deg > 0.0 {
            limit / (max_angle_deg * PI / 180.0).sin()
        } else {
            max_unbraced_span_mm
        }
    });
    max_unbraced_span_mm.min(derived)
}

enum ProjectionOutcome {
    Hit {
        t: f64,
        pos: Vec3,
        dist2: f64,
        span_mm: f64,
        lateral_mm: f64,
        angle_deg: f64,
    },
    Miss(&'static str),
}

struct ProjectionParams {
    start: Vec3,
    end: Vec3,
    tip: Vec3,
    limit_mm: f64,
    max_span_mm: f64,
    max_angle_deg: f64,
    shaft_dia_mm: f64,
    tip_len_mm: f64,
    t_min: f64,
    t_max: f64,
    v_min_mm: f64,
    explicit_unlimited_rescue: bool,
}

fn clip_convex_quadratic_interval(
    mut lo: f64,
    mut hi: f64,
    qa: f64,
    qb: f64,
    qc: f64,
    eps: f64,
) -> Option<(f64, f64)> {
    let eval_q = |t: f64| (qa * t + qb) * t + qc;
    if qa.abs() <= 1e-12 {
        if qb.abs() <= 1e-12 {
            return if qc <= eps { Some((lo, hi)) } else { None };
        }
        let root = -qc / qb;
        let next_lo = if qb > 0.0 { lo } else { lo.max(root) };
        let next_hi = if qb > 0.0 { hi.min(root) } else { hi };
        if next_lo > next_hi + 1e-9 {
            return None;
        }
        return if next_lo > next_hi {
            let mid = 0.5 * (next_lo + next_hi);
            Some((mid, mid))
        } else {
            Some((next_lo, next_hi))
        };
    }

    if qa > 0.0 {
        let disc = qb * qb - 4.0 * qa * qc;
        if disc < 0.0 {
            let mid = 0.5 * (lo + hi);
            return if disc > -1e-9 && eval_q(mid) <= 1e-7 {
                Some((mid, mid))
            } else {
                None
            };
        }
        let sqrt_d = disc.max(0.0).sqrt();
        let r1 = (-qb - sqrt_d) / (2.0 * qa);
        let r2 = (-qb + sqrt_d) / (2.0 * qa);
        let next_lo = lo.max(r1);
        let next_hi = hi.min(r2);
        if next_lo > next_hi + 1e-9 {
            return None;
        }
        return if next_lo > next_hi {
            let mid = 0.5 * (next_lo + next_hi);
            Some((mid, mid))
        } else {
            Some((next_lo, next_hi))
        };
    }

    // Concave case (upper-nappe cone intersection restricted to W_z >= vMin > 0).
    let disc = qb * qb - 4.0 * qa * qc;
    if disc <= 0.0 {
        return Some((lo, hi));
    }
    let sqrt_d = disc.sqrt();
    let inv2a = 1.0 / (2.0 * qa);
    let r1 = (-qb + sqrt_d) * inv2a;
    let r2 = (-qb - sqrt_d) * inv2a;
    let left_end = hi.min(r1);
    let right_start = lo.max(r2);
    let has_left = left_end >= lo - 1e-9 && eval_q(0.5 * (lo + lo.max(left_end))) <= 1e-6;
    let has_right = right_start <= hi + 1e-9 && eval_q(0.5 * (hi.min(right_start) + hi)) <= 1e-6;
    if has_left && has_right {
        if (r2 - r1).abs() <= 1e-4 {
            return Some((lo, hi));
        }
        return if left_end - lo >= hi - right_start {
            Some((lo, lo.max(left_end)))
        } else {
            Some((hi.min(right_start), hi))
        };
    }
    if has_left {
        return Some((lo, lo.max(left_end)));
    }
    if has_right {
        return Some((hi.min(right_start), hi));
    }
    let _ = &mut lo;
    let _ = &mut hi;
    None
}

fn project_tip_onto_segment_cone(params: &ProjectionParams) -> ProjectionOutcome {
    let ProjectionParams {
        start,
        end,
        tip,
        limit_mm,
        max_span_mm,
        max_angle_deg,
        shaft_dia_mm,
        tip_len_mm,
        t_min,
        t_max,
        v_min_mm,
        explicit_unlimited_rescue,
    } = *params;

    let dx = end.x - start.x;
    let dy = end.y - start.y;
    let dz = end.z - start.z;
    let ax = tip.x - start.x;
    let ay = tip.y - start.y;
    let az = tip.z - start.z;

    let mut lo = t_min;
    let mut hi = t_max;
    if lo > hi {
        return ProjectionOutcome::Miss("noHost");
    }

    // 1. Vertical rise constraint: W_z(t) = az - t * dz >= vMinMm
    if dz.abs() <= 1e-12 {
        if az < v_min_mm - 1e-6 {
            return ProjectionOutcome::Miss("sameZ");
        }
    } else if dz > 0.0 {
        hi = hi.min((az - v_min_mm) / dz);
    } else {
        lo = lo.max((az - v_min_mm) / dz);
    }
    if lo > hi + 1e-7 {
        return ProjectionOutcome::Miss("sameZ");
    }
    if lo > hi {
        let mid = 0.5 * (lo + hi);
        lo = mid;
        hi = mid;
    }

    // 2. Lateral reach cylinder
    let lat_a = dx * dx + dy * dy;
    let lat_b = -2.0 * (ax * dx + ay * dy);
    let lat_c = ax * ax + ay * ay - limit_mm * limit_mm;
    let Some((next_lo, next_hi)) = clip_convex_quadratic_interval(lo, hi, lat_a, lat_b, lat_c, 1e-10)
    else {
        return ProjectionOutcome::Miss("noHost");
    };
    lo = next_lo;
    hi = next_hi;

    // 3. 3D span sphere
    let dd = lat_a + dz * dz;
    let a_dot_d = ax * dx + ay * dy + az * dz;
    let aa = ax * ax + ay * ay + az * az;
    if max_span_mm.is_finite() {
        let Some((next_lo, next_hi)) = clip_convex_quadratic_interval(
            lo,
            hi,
            dd,
            -2.0 * a_dot_d,
            aa - max_span_mm * max_span_mm,
            1e-10,
        ) else {
            return ProjectionOutcome::Miss("noHost");
        };
        lo = next_lo;
        hi = next_hi;
    }

    // 4. Cone angle constraint + buckling stability fixed-point refinement
    let solve_angle_on_lo_hi = |angle_cap_deg: f64| -> Option<(f64, f64)> {
        if angle_cap_deg >= 89.99 {
            return Some((lo, hi));
        }
        let k = (angle_cap_deg * PI / 180.0).tan();
        let k2 = k * k;
        let qa = lat_a - k2 * dz * dz;
        let qb = -2.0 * (ax * dx + ay * dy - k2 * az * dz);
        let qc = ax * ax + ay * ay - k2 * az * az;
        clip_convex_quadratic_interval(lo, hi, qa, qb, qc, 1e-10)
    };

    let mut current_cap_deg = max_angle_deg;
    let mut angle_interval = match solve_angle_on_lo_hi(current_cap_deg) {
        Some(interval) => interval,
        None => return ProjectionOutcome::Miss("angle"),
    };

    let pick_closest_in = |c_lo: f64, c_hi: f64| -> f64 {
        if dd <= 1e-12 {
            c_lo
        } else {
            let t_unc = a_dot_d / dd;
            c_hi.min(c_lo.max(t_unc))
        }
    };

    let mut t = pick_closest_in(angle_interval.0, angle_interval.1);
    if !explicit_unlimited_rescue {
        for _iter in 0..2 {
            let wx = ax - t * dx;
            let wy = ay - t * dy;
            let wz = az - t * dz;
            let span_mm = (wx * wx + wy * wy + wz * wz).sqrt();
            let est_shaft_len = 0.5_f64.max(span_mm - tip_len_mm);
            let stable_deg = geometry::max_stable_angle_for_span_deg(
                est_shaft_len,
                max_angle_deg,
                shaft_dia_mm,
            );
            if stable_deg >= current_cap_deg - 1e-4 {
                break;
            }
            current_cap_deg = stable_deg;
            angle_interval = match solve_angle_on_lo_hi(current_cap_deg) {
                Some(interval) => interval,
                None => return ProjectionOutcome::Miss("angle"),
            };
            t = pick_closest_in(angle_interval.0, angle_interval.1);
        }
    }

    let pos = Vec3::new(
        start.x + t * dx,
        start.y + t * dy,
        start.z + t * dz,
    );
    let wdx = tip.x - pos.x;
    let wdy = tip.y - pos.y;
    let v_dist = tip.z - pos.z;
    let lateral2 = wdx * wdx + wdy * wdy;
    let dist2 = lateral2 + v_dist * v_dist;
    let span_mm = dist2.sqrt();
    let lateral_mm = lateral2.sqrt();
    if v_dist < v_min_mm - 1e-4 {
        return ProjectionOutcome::Miss("sameZ");
    }
    if lateral_mm > limit_mm + 1e-4 {
        return ProjectionOutcome::Miss("noHost");
    }
    if max_span_mm.is_finite() && span_mm > max_span_mm + 1e-4 {
        return ProjectionOutcome::Miss("noHost");
    }
    let angle_deg = lateral_mm.atan2(v_dist) * 180.0 / PI;
    if angle_deg > current_cap_deg + 1e-3 {
        return ProjectionOutcome::Miss("angle");
    }
    ProjectionOutcome::Hit {
        t,
        pos,
        dist2,
        span_mm,
        lateral_mm,
        angle_deg,
    }
}

fn min_plan_distance_to_segment(p: Vec3, a: Vec3, b: Vec3) -> f64 {
    let dx = b.x - a.x;
    let dy = b.y - a.y;
    let len_sq = dx * dx + dy * dy;
    let t = if len_sq > 1e-12 {
        (((p.x - a.x) * dx + (p.y - a.y) * dy) / len_sq)
            .min(1.0)
            .max(0.0)
    } else {
        0.0
    };
    (a.x + dx * t - p.x).hypot(a.y + dy * t - p.y)
}

fn build_knots_by_shaft(draft: &NativeDraft) -> HashMap<String, Vec<KnotEntity>> {
    let mut knots_by_shaft: HashMap<String, Vec<KnotEntity>> = HashMap::new();
    for knot in draft.knots.values() {
        knots_by_shaft
            .entry(knot.parent_shaft_id.clone())
            .or_default()
            .push(knot.clone());
    }
    for list in knots_by_shaft.values_mut() {
        list.sort_by(|a, b| {
            js_cmp_f64(a.t.unwrap_or(0.0), b.t.unwrap_or(0.0))
                .then_with(|| js_cmp_f64(a.pos.z, b.pos.z))
                .then_with(|| js_cmp_f64(a.pos.x, b.pos.x))
                .then_with(|| js_cmp_f64(a.pos.y, b.pos.y))
        });
    }
    knots_by_shaft
}

fn hosted_knot_direction(knot: Option<&KnotEntity>, tip: Option<Vec3>) -> (f64, f64) {
    match (knot, tip) {
        (Some(knot), Some(tip)) => {
            let vx = tip.x - knot.pos.x;
            let vy = tip.y - knot.pos.y;
            let v_len = vx.hypot(vy);
            if v_len > 1e-4 {
                (vx / v_len, vy / v_len)
            } else {
                (0.0, 0.0)
            }
        }
        _ => (0.0, 0.0),
    }
}

fn build_hosted_by_knot(
    draft: &NativeDraft,
    model_id: &str,
) -> HashMap<String, Vec<HostedKnotMember>> {
    let mut hosted: HashMap<String, Vec<HostedKnotMember>> = HashMap::new();
    // SHAFT_HOSTED_MEMBER_TYPES order: leaf, branch.
    for (leaf_id, leaf) in draft.leaves.iter() {
        if leaf.model_id != model_id {
            continue;
        }
        let knot_id = leaf.parent_knot_id.as_str();
        if knot_id.is_empty() {
            continue;
        }
        let knot = draft.knots.get(knot_id);
        let (dir_x, dir_y) = hosted_knot_direction(knot, Some(leaf.contact_cone.pos));
        hosted
            .entry(knot_id.to_string())
            .or_default()
            .push(HostedKnotMember {
                member_id: leaf_id.to_string(),
                dir_x,
                dir_y,
            });
    }
    for (branch_id, branch) in draft.branches.iter() {
        if branch.model_id.as_deref() != Some(model_id) {
            continue;
        }
        let Some(knot_id) = branch
            .parent_knot_id
            .as_deref()
            .filter(|id| !id.is_empty())
        else {
            continue;
        };
        let knot = draft.knots.get(knot_id);
        let tip = branch.contact_cone.as_ref().map(|c| c.pos);
        let (dir_x, dir_y) = hosted_knot_direction(knot, tip);
        hosted
            .entry(knot_id.to_string())
            .or_default()
            .push(HostedKnotMember {
                member_id: branch_id.to_string(),
                dir_x,
                dir_y,
            });
    }
    hosted
}

#[allow(clippy::too_many_arguments)]
fn try_snap_to_existing_knot(
    target: Vec3,
    knots_by_shaft: &HashMap<String, Vec<KnotEntity>>,
    hosted_by_knot: &HashMap<String, Vec<HostedKnotMember>>,
    segment_knots: Option<&Vec<KnotEntity>>,
    host_knots: Option<&Vec<KnotEntity>>,
    limit_mm: f64,
    max_span_mm: f64,
    min_t: f64,
    max_t: f64,
    span_start: Vec3,
    span_end: Vec3,
    continuous_span_mm: Option<f64>,
    exclude_member_id: Option<&str>,
    max_angle_deg: f64,
    shaft_dia_mm: f64,
    tip_len_mm: f64,
    explicit_unlimited_rescue: bool,
) -> Option<SnapResult> {
    let seg_empty = segment_knots.map_or(true, |v| v.is_empty());
    let host_empty = host_knots.map_or(true, |v| v.is_empty());
    if seg_empty && host_empty {
        return None;
    }
    let seg_dx = span_end.x - span_start.x;
    let seg_dy = span_end.y - span_start.y;
    let seg_dz = span_end.z - span_start.z;
    let seg_len_sq = seg_dx * seg_dx + seg_dy * seg_dy + seg_dz * seg_dz;
    let mut best: Option<SnapResult> = None;
    let max_span_sq = if max_span_mm.is_finite() {
        max_span_mm * max_span_mm
    } else {
        f64::INFINITY
    };
    let limit_sq = limit_mm * limit_mm;
    let min_sep_cos = knot_azimuth_min_sep_cos();
    let _ = &knots_by_shaft;

    for pass in 0..2 {
        let list = if pass == 0 { segment_knots } else { host_knots };
        let Some(list) = list else { continue };
        if list.is_empty() {
            continue;
        }
        for knot in list {
            let sibs: &[HostedKnotMember] = hosted_by_knot
                .get(&knot.id)
                .map(|v| v.as_slice())
                .unwrap_or(&[]);
            let mut sib_count = sibs.len();
            if let Some(ex) = exclude_member_id {
                sib_count = sibs
                    .iter()
                    .filter(|sib| sib.member_id != ex)
                    .count();
            }
            if sib_count >= MAX_SHARED_KNOT_HOSTED_MEMBERS {
                continue;
            }
            let k_t = match knot.t {
                Some(t) => t,
                None => {
                    if seg_len_sq > 1e-9 {
                        ((knot.pos.x - span_start.x) * seg_dx
                            + (knot.pos.y - span_start.y) * seg_dy
                            + (knot.pos.z - span_start.z) * seg_dz)
                            / seg_len_sq
                    } else {
                        0.0
                    }
                }
            };
            if k_t < min_t - 1e-4 || k_t > max_t + 1e-4 {
                continue;
            }
            let v_dist = target.z - knot.pos.z;
            if v_dist < 0.4 {
                continue;
            }
            let ddx = knot.pos.x - target.x;
            let ddy = knot.pos.y - target.y;
            let lateral2 = ddx * ddx + ddy * ddy;
            if lateral2 > limit_sq {
                continue;
            }
            let ddz = knot.pos.z - target.z;
            let dist2 = lateral2 + ddz * ddz;
            if dist2 > max_span_sq {
                continue;
            }
            let span_mm = dist2.sqrt();
            if let Some(continuous) = continuous_span_mm {
                if span_mm > continuous + KNOT_SNAP_SPAN_SLACK_MM {
                    continue;
                }
            }
            let lateral_mm = lateral2.sqrt();
            let angle_deg = lateral_mm.atan2(v_dist) * 180.0 / PI;
            let est_len = 0.5_f64.max(span_mm - tip_len_mm);
            let eff_cap = if explicit_unlimited_rescue {
                max_angle_deg
            } else {
                geometry::max_stable_angle_for_span_deg(est_len, max_angle_deg, shaft_dia_mm)
            };
            if angle_deg > eff_cap + 1e-4 {
                continue;
            }
            if lateral_mm > 1e-4 && sib_count > 0 {
                let ux = (target.x - knot.pos.x) / lateral_mm;
                let uy = (target.y - knot.pos.y) / lateral_mm;
                let mut too_close_azimuth = false;
                for sib in sibs {
                    if Some(sib.member_id.as_str()) == exclude_member_id {
                        continue;
                    }
                    if sib.dir_x.hypot(sib.dir_y) < 1e-4 {
                        continue;
                    }
                    if ux * sib.dir_x + uy * sib.dir_y > min_sep_cos {
                        too_close_azimuth = true;
                        break;
                    }
                }
                if too_close_azimuth {
                    continue;
                }
            }
            if best
                .as_ref()
                .map_or(true, |b| dist2 < b.dist2 - 1e-12)
            {
                best = Some(SnapResult {
                    knot_id: knot.id.clone(),
                    knot_t: knot.t,
                    pos: knot.pos,
                    dist2,
                    angle_deg,
                });
            }
        }
    }
    best
}

fn make_snapped_sp(
    single: &FanShaftPointDto,
    t: f64,
    pos: Vec3,
    diameter: f64,
) -> FanShaftPointDto {
    let mut sp = single.clone();
    sp.t = Some(t);
    sp.pos = pos;
    sp.diameter = diameter;
    sp
}

struct ContinuousGroup<'a> {
    host_type_id: &'a str,
    host_id: &'a str,
    segment_id: &'a str,
    segment_index: usize,
    min_t: f64,
    max_t: f64,
    sample_count: usize,
    single_sample: &'a FanShaftPointDto,
    sample_indices: Vec<usize>,
    diameter: f64,
    span: Option<(Vec3, Vec3)>,
}

#[allow(clippy::too_many_arguments)]
fn collect_continuous_and_knotted_candidates(
    draft: &NativeDraft,
    shaft_points: &[FanShaftPointDto],
    model_id: &str,
    target: Vec3,
    grid_host_ids: &HashSet<String>,
    fan_radius_mm: f64,
    grid_host_fan_radius_mm: f64,
    max_angle_deg: f64,
    shaft_dia_mm: f64,
    tip_len_mm: f64,
    max_unbraced_span_mm: f64,
    rescue_span_override_mm: RescueSpanOverride,
    explicit_unlimited_rescue: bool,
    excluded_host_ids: &HashSet<String>,
    extra_excluded_host_ids: Option<&HashSet<String>>,
    exclude_member_id: Option<&str>,
) -> CandidateCollection {
    // buildContinuousSegmentGroups (zero-clone host/segment/sample references)
    let mut groups: Vec<ContinuousGroup<'_>> = Vec::new();
    let mut group_by_key: HashMap<(&str, &str, &str), usize> = HashMap::new();
    let mut discrete_only: Vec<&FanShaftPointDto> = Vec::new();

    let mut cached_host_id: Option<&str> = None;
    let mut cached_host_type_id: Option<&str> = None;
    let mut cached_host_valid = false;
    let mut cached_segments: &[SegmentEntity] = &[];
    let mut cached_segment_id: Option<&str> = None;
    let mut cached_segment_index: Option<usize> = None;

    for (sp_idx, sp) in shaft_points.iter().enumerate() {
        if cached_host_id != Some(sp.host_id.as_str())
            || cached_host_type_id != Some(sp.host_type_id.as_str())
        {
            cached_host_id = Some(sp.host_id.as_str());
            cached_host_type_id = Some(sp.host_type_id.as_str());
            let excluded = excluded_host_ids.contains(&sp.host_id)
                || extra_excluded_host_ids.map_or(false, |s| s.contains(&sp.host_id));
            let entity = if excluded {
                None
            } else {
                draft.host_entity(&sp.host_type_id, &sp.host_id)
            };
            cached_host_valid = entity.map_or(false, |e| e.model_id.as_deref() == Some(model_id));
            cached_segments = entity.map_or(&[], |e| e.segments.as_slice());
            cached_segment_id = None;
            cached_segment_index = None;
        }
        if !cached_host_valid {
            continue;
        }
        let Some(seg_id) = sp.segment_id.as_deref() else {
            discrete_only.push(sp);
            continue;
        };
        if cached_segment_id != Some(seg_id) {
            cached_segment_id = Some(seg_id);
            cached_segment_index = cached_segments.iter().position(|s| s.id == seg_id);
        }
        let Some(seg_index) = cached_segment_index else {
            continue;
        };
        let key = (sp.host_type_id.as_str(), sp.host_id.as_str(), seg_id);
        let gi = match group_by_key.get(&key) {
            Some(&i) => i,
            None => {
                let i = groups.len();
                let (min_t, max_t) = match sp.t {
                    Some(t) => (t, t),
                    None => (0.0, 1.0),
                };
                groups.push(ContinuousGroup {
                    host_type_id: sp.host_type_id.as_str(),
                    host_id: sp.host_id.as_str(),
                    segment_id: seg_id,
                    segment_index: seg_index,
                    min_t,
                    max_t,
                    sample_count: 0,
                    single_sample: sp,
                    sample_indices: Vec::new(),
                    diameter: sp.diameter,
                    span: None,
                });
                group_by_key.insert(key, i);
                i
            }
        };
        let group = &mut groups[gi];
        group.sample_count += 1;
        group.sample_indices.push(sp_idx);
        if let Some(t) = sp.t {
            if t < group.min_t {
                group.min_t = t;
            }
            if t > group.max_t {
                group.max_t = t;
            }
        }
    }

    // Resolve spans for multi-sample groups.
    for group in groups.iter_mut() {
        if group.sample_count == 1 {
            continue;
        }
        let span = draft
            .host_entity(group.host_type_id, group.host_id)
            .and_then(|host| {
                host.segments
                    .get(group.segment_index)
                    .filter(|s| s.id == group.segment_id)
                    .or_else(|| host.segments.iter().find(|s| s.id == group.segment_id))
                    .and_then(|seg| draft.host_segment_span(host, seg))
            });
        group.span = span;
    }
    for group in &groups {
        if group.sample_count == 1 {
            discrete_only.push(group.single_sample);
        }
    }

    // Group spatial grid (only when many groups).
    let use_grid = groups.len() >= SEGMENT_GROUP_GRID_MIN_GROUPS;
    let query_group_indices: Option<Vec<usize>> = if use_grid {
        let mut grid: HashMap<(i64, i64), Vec<usize>> = HashMap::new();
        for (gi, group) in groups.iter().enumerate() {
            if group.sample_count == 1 {
                continue;
            }
            let Some((start, end)) = group.span else {
                continue;
            };
            let cx0 = (start.x.min(end.x) / SEGMENT_GROUP_GRID_CELL_MM).floor() as i64;
            let cx1 = (start.x.max(end.x) / SEGMENT_GROUP_GRID_CELL_MM).floor() as i64;
            let cy0 = (start.y.min(end.y) / SEGMENT_GROUP_GRID_CELL_MM).floor() as i64;
            let cy1 = (start.y.max(end.y) / SEGMENT_GROUP_GRID_CELL_MM).floor() as i64;
            for cx in cx0..=cx1 {
                for cy in cy0..=cy1 {
                    grid.entry((cx, cy)).or_default().push(gi);
                }
            }
        }
        let max_limit = fan_radius_mm.max(grid_host_fan_radius_mm);
        let cx0 = ((target.x - max_limit) / SEGMENT_GROUP_GRID_CELL_MM).floor() as i64;
        let cx1 = ((target.x + max_limit) / SEGMENT_GROUP_GRID_CELL_MM).floor() as i64;
        let cy0 = ((target.y - max_limit) / SEGMENT_GROUP_GRID_CELL_MM).floor() as i64;
        let cy1 = ((target.y + max_limit) / SEGMENT_GROUP_GRID_CELL_MM).floor() as i64;
        let mut seen = vec![false; groups.len()];
        let mut matched = Vec::new();
        for cx in cx0..=cx1 {
            for cy in cy0..=cy1 {
                if let Some(bucket) = grid.get(&(cx, cy)) {
                    for &gi in bucket {
                        if seen[gi] {
                            continue;
                        }
                        seen[gi] = true;
                        matched.push(gi);
                    }
                }
            }
        }
        matched.sort_unstable();
        Some(matched)
    } else {
        None
    };

    let (knots_by_shaft, hosted_by_knot) = {
        let mut needed_shafts: HashSet<&str> = HashSet::new();
        let gcount = query_group_indices
            .as_ref()
            .map_or(groups.len(), |v| v.len());
        let max_any_limit = fan_radius_mm.max(grid_host_fan_radius_mm) + 1e-6;
        for iter in 0..gcount {
            let gi = query_group_indices.as_ref().map_or(iter, |v| v[iter]);
            let group = &groups[gi];
            if group.sample_count == 1 {
                continue;
            }
            let Some((span_start, span_end)) = group.span else {
                continue;
            };
            if min_plan_distance_to_segment(target, span_start, span_end) > max_any_limit {
                continue;
            }
            needed_shafts.insert(group.segment_id);
            if group.segment_index == 0 {
                needed_shafts.insert(group.host_id);
            }
        }
        let mut kbs: HashMap<String, Vec<KnotEntity>> = HashMap::new();
        let mut hbk: HashMap<String, Vec<HostedKnotMember>> = HashMap::new();
        draft.with_topology_index(|topo| {
            for shaft_id in needed_shafts {
                let Some(knot_ids) = topo.knots_by_shaft.get(shaft_id) else {
                    continue;
                };
                let mut list: Vec<KnotEntity> = Vec::with_capacity(knot_ids.len());
                for kid in knot_ids {
                    let Some(knot) = draft.knots.get(kid) else {
                        continue;
                    };
                    if !hbk.contains_key(kid) {
                        if let Some(members) = topo.hosted_by_knot.get(kid) {
                            let mut hlist: Vec<HostedKnotMember> = Vec::with_capacity(members.len());
                            for m in members {
                                if m.model_id != model_id {
                                    continue;
                                }
                                let (dir_x, dir_y) = hosted_knot_direction(Some(knot), m.tip);
                                hlist.push(HostedKnotMember {
                                    member_id: m.id.clone(),
                                    dir_x,
                                    dir_y,
                                });
                            }
                            if !hlist.is_empty() {
                                hbk.insert(kid.clone(), hlist);
                            }
                        }
                    }
                    list.push(knot.clone());
                }
                if !list.is_empty() {
                    list.sort_by(|a, b| {
                        js_cmp_f64(a.t.unwrap_or(0.0), b.t.unwrap_or(0.0))
                            .then_with(|| js_cmp_f64(a.pos.z, b.pos.z))
                            .then_with(|| js_cmp_f64(a.pos.x, b.pos.x))
                            .then_with(|| js_cmp_f64(a.pos.y, b.pos.y))
                    });
                    kbs.insert(shaft_id.to_string(), list);
                }
            }
        });
        (kbs, hbk)
    };

    let mut candidates: Vec<Cand> = Vec::new();
    let mut rescue: Vec<Cand> = Vec::new();
    let mut refusal: &'static str = "noHost";
    let mut nearest_host_mm = f64::INFINITY;
    let mut nearest_steep_mm = f64::INFINITY;
    let mut steep_angle_deg = f64::INFINITY;
    let max_unbraced_span_sq = max_unbraced_span_mm * max_unbraced_span_mm;

    let group_count = query_group_indices
        .as_ref()
        .map_or(groups.len(), |v| v.len());
    for iter in 0..group_count {
        let gi = query_group_indices
            .as_ref()
            .map_or(iter, |v| v[iter]);
        let group = &groups[gi];
        if group.sample_count == 1 {
            continue;
        }
        let Some((span_start, span_end)) = group.span else {
            continue;
        };
        let is_grid = grid_host_ids.contains(group.host_id);
        let limit = if is_grid {
            grid_host_fan_radius_mm
        } else {
            fan_radius_mm
        };
        let rescue_span_mm = compute_rescue_span(
            rescue_span_override_mm,
            explicit_unlimited_rescue,
            max_angle_deg,
            limit,
            max_unbraced_span_mm,
        );
        let max_tier1_span_mm = limit.min(max_unbraced_span_mm);

        let seg_min_lateral = min_plan_distance_to_segment(target, span_start, span_end);
        if seg_min_lateral < nearest_host_mm {
            nearest_host_mm = seg_min_lateral;
        }
        if seg_min_lateral > limit + 1e-6 {
            record_refusal(&mut refusal, "noHost");
            continue;
        }

        let seg_knots = knots_by_shaft.get(group.segment_id);
        let host_knots = if group.segment_index == 0 {
            knots_by_shaft.get(group.host_id)
        } else {
            None
        };

        let t1 = project_tip_onto_segment_cone(&ProjectionParams {
            start: span_start,
            end: span_end,
            tip: target,
            limit_mm: limit,
            max_span_mm: max_tier1_span_mm,
            max_angle_deg,
            shaft_dia_mm,
            tip_len_mm,
            t_min: group.min_t,
            t_max: group.max_t,
            v_min_mm: 0.4,
            explicit_unlimited_rescue,
        });
        match t1 {
            ProjectionOutcome::Hit {
                t,
                pos,
                dist2,
                span_mm,
                lateral_mm,
                angle_deg,
            } => {
                if lateral_mm < nearest_steep_mm {
                    nearest_steep_mm = lateral_mm;
                    steep_angle_deg = angle_deg;
                }
                let snapped = try_snap_to_existing_knot(
                    target,
                    &knots_by_shaft,
                    &hosted_by_knot,
                    seg_knots,
                    host_knots,
                    limit,
                    max_tier1_span_mm,
                    group.min_t,
                    group.max_t,
                    span_start,
                    span_end,
                    Some(span_mm),
                    exclude_member_id,
                    max_angle_deg,
                    shaft_dia_mm,
                    tip_len_mm,
                    explicit_unlimited_rescue,
                );
                if let Some(snapped) = snapped {
                    let k_t = snapped.knot_t.unwrap_or(t);
                    candidates.push(Cand {
                        sp: make_snapped_sp(
                            group.single_sample,
                            k_t,
                            snapped.pos,
                            group.diameter,
                        ),
                        dist2: snapped.dist2,
                        angle_deg: snapped.angle_deg,
                        reuse_knot_id: Some(snapped.knot_id),
                    });
                    for &s_idx in &group.sample_indices {
                        let s = &shaft_points[s_idx];
                        if let Some(st) = s.t {
                            if st < k_t - 0.03 {
                                discrete_only.push(s);
                            }
                        }
                    }
                } else {
                    candidates.push(Cand {
                        sp: make_snapped_sp(group.single_sample, t, pos, group.diameter),
                        dist2,
                        angle_deg,
                        reuse_knot_id: None,
                    });
                    for &s_idx in &group.sample_indices {
                        let s = &shaft_points[s_idx];
                        if let Some(st) = s.t {
                            if st < t - 0.03 {
                                discrete_only.push(s);
                            }
                        }
                    }
                }
                continue;
            }
            ProjectionOutcome::Miss(cause) => {
                record_refusal(&mut refusal, cause);
            }
        }

        let t2 = project_tip_onto_segment_cone(&ProjectionParams {
            start: span_start,
            end: span_end,
            tip: target,
            limit_mm: limit,
            max_span_mm: rescue_span_mm,
            max_angle_deg,
            shaft_dia_mm,
            tip_len_mm,
            t_min: group.min_t,
            t_max: group.max_t,
            v_min_mm: 0.4,
            explicit_unlimited_rescue,
        });
        match t2 {
            ProjectionOutcome::Hit {
                t,
                pos,
                dist2,
                span_mm,
                lateral_mm,
                angle_deg,
            } => {
                if lateral_mm < nearest_steep_mm {
                    nearest_steep_mm = lateral_mm;
                    steep_angle_deg = angle_deg;
                }
                let snapped = try_snap_to_existing_knot(
                    target,
                    &knots_by_shaft,
                    &hosted_by_knot,
                    seg_knots,
                    host_knots,
                    limit,
                    rescue_span_mm,
                    group.min_t,
                    group.max_t,
                    span_start,
                    span_end,
                    Some(span_mm),
                    exclude_member_id,
                    max_angle_deg,
                    shaft_dia_mm,
                    tip_len_mm,
                    explicit_unlimited_rescue,
                );
                if let Some(snapped) = snapped {
                    let k_t = snapped.knot_t.unwrap_or(t);
                    rescue.push(Cand {
                        sp: make_snapped_sp(
                            group.single_sample,
                            k_t,
                            snapped.pos,
                            group.diameter,
                        ),
                        dist2: snapped.dist2,
                        angle_deg: snapped.angle_deg,
                        reuse_knot_id: Some(snapped.knot_id),
                    });
                    for &s_idx in &group.sample_indices {
                        let s = &shaft_points[s_idx];
                        if let Some(st) = s.t {
                            if st < k_t - 0.03 {
                                discrete_only.push(s);
                            }
                        }
                    }
                } else {
                    rescue.push(Cand {
                        sp: make_snapped_sp(group.single_sample, t, pos, group.diameter),
                        dist2,
                        angle_deg,
                        reuse_knot_id: None,
                    });
                    for &s_idx in &group.sample_indices {
                        let s = &shaft_points[s_idx];
                        if let Some(st) = s.t {
                            if st < t - 0.03 {
                                discrete_only.push(s);
                            }
                        }
                    }
                }
            }
            ProjectionOutcome::Miss(cause) => {
                record_refusal(&mut refusal, cause);
            }
        }
    }

    // Fallback discrete evaluation.
    for &sp in &discrete_only {
        let is_grid = grid_host_ids.contains(&sp.host_id);
        let limit = if is_grid {
            grid_host_fan_radius_mm
        } else {
            fan_radius_mm
        };
        let ddx = sp.pos.x - target.x;
        let ddy = sp.pos.y - target.y;
        let ddz = sp.pos.z - target.z;
        let dist2 = ddx * ddx + ddy * ddy + ddz * ddz;
        let lateral2 = ddx * ddx + ddy * ddy;
        let lateral_mm = lateral2.sqrt();
        if lateral_mm < nearest_host_mm {
            nearest_host_mm = lateral_mm;
        }
        if lateral2 > limit * limit {
            continue;
        }
        let in_reach = dist2 <= limit * limit && dist2 <= max_unbraced_span_sq;
        let rescue_span_mm = compute_rescue_span(
            rescue_span_override_mm,
            explicit_unlimited_rescue,
            max_angle_deg,
            limit,
            max_unbraced_span_mm,
        );
        let in_rescue = dist2 <= rescue_span_mm * rescue_span_mm;
        if !in_reach && !in_rescue {
            continue;
        }
        let v_dist = target.z - sp.pos.z;
        if v_dist < 0.4 {
            record_refusal(&mut refusal, "sameZ");
            continue;
        }
        let span_mm = dist2.sqrt();
        let angle_deg = lateral_mm.atan2(v_dist) * 180.0 / PI;
        let est_shaft_len = 0.5_f64.max(span_mm - tip_len_mm);
        let effective_max_angle_deg = if explicit_unlimited_rescue {
            max_angle_deg
        } else {
            geometry::max_stable_angle_for_span_deg(est_shaft_len, max_angle_deg, shaft_dia_mm)
        };
        if angle_deg > effective_max_angle_deg {
            record_refusal(&mut refusal, "angle");
            continue;
        }
        if lateral_mm < nearest_steep_mm {
            nearest_steep_mm = lateral_mm;
            steep_angle_deg = angle_deg;
        }
        let cand = Cand {
            sp: sp.clone(),
            dist2,
            angle_deg,
            reuse_knot_id: None,
        };
        if in_reach {
            candidates.push(cand);
        } else {
            rescue.push(cand);
        }
    }

    CandidateCollection {
        candidates,
        rescue,
        refusal,
        nearest_host_mm,
        nearest_steep_mm,
        steep_angle_deg,
    }
}

// ---------------------------------------------------------------------------
// Builders
// ---------------------------------------------------------------------------

fn apply_explicit_tip_cap(
    cone: &ContactConeEntity,
    tip_diameter_mm: Option<f64>,
) -> ContactConeEntity {
    let Some(tip_diameter_mm) = tip_diameter_mm else {
        return cone.clone();
    };
    let capped = MIN_CONTACT_TIP_DIAMETER_MM.max(tip_diameter_mm);
    let mut next = cone.clone();
    let current = if cone.profile.contact_diameter_mm > 0.0 {
        cone.profile.contact_diameter_mm
    } else {
        capped
    };
    next.profile.contact_diameter_mm = current.min(capped);
    next.profile.max_contact_diameter_mm = Some(capped);
    next
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn build_leaf_data(
    geom: &PreparedGeometry,
    settings: &SessionSettings,
    tip_pos: Vec3,
    surface_normal: Vec3,
    model_id: &str,
    parent_knot: &KnotEntity,
    host_diameter_mm: f64,
    tip_contact_diameter_mm: Option<f64>,
    tip_length_mm: Option<f64>,
    tip_penetration_mm: Option<f64>,
    cap_anchor: Option<&LeafCapAnchorDto>,
) -> LeafEntity {
    let input_tip_contact_mm = tip_contact_diameter_mm;
    let raw_contact_diameter_mm =
        input_tip_contact_mm.unwrap_or(settings.tip_contact_diameter_mm);
    let tip_contact_diameter_mm = if host_diameter_mm > 0.0 {
        raw_contact_diameter_mm.min(host_diameter_mm)
    } else {
        raw_contact_diameter_mm
    };

    let base_profile = SupportTipProfile {
        profile_type: Some("disk".to_string()),
        contact_diameter_mm: tip_contact_diameter_mm,
        max_contact_diameter_mm: None,
        max_body_diameter_mm: None,
        max_safe_penetration_mm: None,
        body_diameter_mm: host_diameter_mm,
        length_mm: tip_length_mm.unwrap_or(settings.tip_length_mm),
        penetration_mm: tip_penetration_mm.unwrap_or(settings.tip_penetration_mm),
        disk_thickness_mm: Some(0.1),
        max_standoff_mm: Some(1.5),
        standoff_angle_threshold: Some(PI / 4.0),
        sphere_radius_ratio: None,
    };

    // Manual placement (no auto tier contact) gets the Pen-A1 safeguards; auto
    // placement applies its own per-run edgeSafeguards setting.
    let edge_safeguards = input_tip_contact_mm.is_none();

    let initial_cone = ContactConeEntity {
        id: Some("leaf-cone".to_string()),
        pos: tip_pos,
        normal: surface_normal,
        surface_normal: Some(surface_normal),
        cap_anchor: cap_anchor.cloned(),
        disk_length_override: None,
        placement_surface: None,
        profile: base_profile,
        socket_joint_id: None,
    };

    let mut recomputed = geometry::recompute_contact_cone_for_moved_disk(
        &initial_cone,
        tip_pos,
        surface_normal,
        Some(parent_knot.pos),
        Some(geom),
        edge_safeguards,
    );
    recomputed.id = Some(Uuid::new_v4().to_string());
    if let Some(anchor) = cap_anchor {
        recomputed.cap_anchor = Some(anchor.clone());
    }

    LeafEntity {
        type_id: Some("leaf".to_string()),
        id: Uuid::new_v4().to_string(),
        model_id: model_id.to_string(),
        origin: None,
        generated_by: Some("autoSupport".to_string()),
        parent_knot_id: parent_knot.id.clone(),
        contact_cone: recomputed,
        settings_code_hex: None,
    }
}

struct HostedBranchInput {
    tip_pos: Vec3,
    tip_normal: Vec3,
    model_id: String,
    parent_knot: KnotEntity,
    tip_contact_diameter_mm: Option<f64>,
    tip_length_mm: Option<f64>,
    tip_penetration_mm: Option<f64>,
    roots_diameter_mm: Option<f64>,
    tip_profile: Option<SupportTipProfile>,
}

struct BuiltBranchData {
    branch: HostEntity,
    blocked: bool,
}

fn build_branch_data(
    geom: &PreparedGeometry,
    settings: &SessionSettings,
    input: &HostedBranchInput,
    shaft_mm: f64,
    placement: &BranchConePlacementResult,
) -> BuiltBranchData {
    let _ = geom;
    let contact_dia_for_floor = input
        .tip_profile
        .as_ref()
        .map(|p| p.contact_diameter_mm)
        .or(input.tip_contact_diameter_mm)
        .unwrap_or(settings.tip_contact_diameter_mm);
    let shaft_diameter = contact_dia_for_floor.max(shaft_mm);
    let joint_diameter = shaft_diameter + JOINT_DIAMETER_OFFSET_MM;

    let socket_pos = placement.socket_pos;
    let rerouted = placement.rerouted;
    let blocked = placement.blocked;
    let mut authored_cone = placement.cone.clone();

    let socket_joint = JointEntity {
        id: Uuid::new_v4().to_string(),
        pos: socket_pos,
        diameter: joint_diameter,
    };

    let knot_pos = input.parent_knot.pos;
    let span = Vec3::new(
        socket_pos.x - knot_pos.x,
        socket_pos.y - knot_pos.y,
        socket_pos.z - knot_pos.z,
    );
    let span_length = span.hypot();
    let span_direction = if span_length > 0.000001 {
        span.scale(1.0 / span_length)
    } else {
        let n = authored_cone.normal;
        let n_len = n.hypot();
        if n_len > 0.0 {
            n.scale(1.0 / n_len)
        } else {
            Vec3::zero()
        }
    };

    let mut joints: Vec<JointEntity> = Vec::new();
    let mut segments: Vec<SegmentEntity> = Vec::new();
    let add_joint = |pos: Vec3| JointEntity {
        id: Uuid::new_v4().to_string(),
        pos,
        diameter: joint_diameter,
    };

    if rerouted && span_length > 1.8 {
        let approach_backoff = (span_length * 0.28)
            .max(0.9)
            .min((span_length - 0.65).max(0.9));
        let approach_vec = Vec3::new(
            socket_pos.x - span_direction.x * approach_backoff,
            socket_pos.y - span_direction.y * approach_backoff,
            socket_pos.z - span_direction.z * approach_backoff,
        );
        let approach_distance_to_knot = (approach_vec - knot_pos).hypot();
        if approach_distance_to_knot > 0.6 {
            let middle_vec = Vec3::new(
                (knot_pos.x + approach_vec.x) * 0.5,
                (knot_pos.y + approach_vec.y) * 0.5,
                (knot_pos.z + approach_vec.z) * 0.5,
            );
            let middle_joint = add_joint(middle_vec);
            let approach_joint = add_joint(approach_vec);
            joints.push(middle_joint.clone());
            joints.push(approach_joint.clone());
            segments.push(SegmentEntity {
                id: Uuid::new_v4().to_string(),
                diameter: shaft_diameter,
                bottom_joint: None,
                top_joint: Some(middle_joint.clone()),
                ..Default::default()
            });
            segments.push(SegmentEntity {
                id: Uuid::new_v4().to_string(),
                diameter: shaft_diameter,
                bottom_joint: Some(middle_joint),
                top_joint: Some(approach_joint.clone()),
                ..Default::default()
            });
            segments.push(SegmentEntity {
                id: Uuid::new_v4().to_string(),
                diameter: shaft_diameter,
                bottom_joint: Some(approach_joint),
                top_joint: Some(socket_joint.clone()),
                ..Default::default()
            });
        }
    }

    if segments.is_empty() {
        let middle_joint_pos = Vec3::new(
            (knot_pos.x + socket_pos.x) / 2.0,
            (knot_pos.y + socket_pos.y) / 2.0,
            (knot_pos.z + socket_pos.z) / 2.0,
        );
        let middle_joint = add_joint(middle_joint_pos);
        joints.push(middle_joint.clone());
        segments.push(SegmentEntity {
            id: Uuid::new_v4().to_string(),
            diameter: shaft_diameter,
            bottom_joint: None,
            top_joint: Some(middle_joint.clone()),
            ..Default::default()
        });
        segments.push(SegmentEntity {
            id: Uuid::new_v4().to_string(),
            diameter: shaft_diameter,
            bottom_joint: Some(middle_joint),
            top_joint: Some(socket_joint.clone()),
            ..Default::default()
        });
    }
    let _ = &joints;

    authored_cone.id = Some(Uuid::new_v4().to_string());
    authored_cone.socket_joint_id = Some(socket_joint.id.clone());

    let branch_id = Uuid::new_v4().to_string();
    let branch = HostEntity {
        type_id: Some("branch".to_string()),
        id: branch_id,
        model_id: Some(input.model_id.clone()),
        origin: None,
        generated_by: Some("autoSupport".to_string()),
        root_id: None,
        parent_knot_id: Some(input.parent_knot.id.clone()),
        segments,
        contact_cone: Some(authored_cone),
        settings_code_hex: None,
    };
    BuiltBranchData { branch, blocked }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn build_branch_for_op(
    geom: &PreparedGeometry,
    settings: &SessionSettings,
    tip_pos: Vec3,
    tip_normal: Vec3,
    model_id: &str,
    parent_knot: KnotEntity,
    shaft_diameter_mm: f64,
    tip_contact_diameter_mm: Option<f64>,
    tip_length_mm: Option<f64>,
    tip_penetration_mm: Option<f64>,
    tip_profile: Option<SupportTipProfile>,
    manual: bool,
    precomputed: Option<geometry::BranchConePlacementResult>,
) -> (HostEntity, bool) {
    let placement = precomputed.unwrap_or_else(|| {
        geometry::resolve_branch_cone_placement_layered(
            geom,
            settings,
            tip_pos,
            tip_normal,
            shaft_diameter_mm,
            tip_contact_diameter_mm,
            tip_length_mm,
            tip_penetration_mm,
            tip_profile.as_ref(),
            manual,
            None,
            None,
        )
    });
    let input = HostedBranchInput {
        tip_pos,
        tip_normal,
        model_id: model_id.to_string(),
        parent_knot,
        tip_contact_diameter_mm,
        tip_length_mm,
        tip_penetration_mm,
        roots_diameter_mm: None,
        tip_profile,
    };
    let built = build_branch_data(geom, settings, &input, shaft_diameter_mm, &placement);
    (built.branch, built.blocked)
}

struct HostedBranchPrecheck<'a> {
    first_joint_pos: Vec3,
    approach_joint_pos: Option<Vec3>,
    socket_pos: Vec3,
    shaft_diameter_mm: f64,
    cone: &'a ContactConeEntity,
}

struct BuiltHostedBranch {
    branch: HostEntity,
    sizing_overrides: SizingOverridesDto,
}

enum HostedBranchOutcome {
    Built(BuiltHostedBranch),
    Rejected(&'static str),
}

fn branch_departure_angle_deg(branch: &HostEntity, knot_pos: Vec3) -> f64 {
    let Some(first_joint) = branch
        .segments
        .first()
        .and_then(|seg| seg.top_joint.as_ref())
        .map(|joint| joint.pos)
    else {
        return 0.0;
    };
    geometry::member_departure_angle_from_vertical_deg(knot_pos, first_joint)
}

fn branch_departure_shaft_exceeds_stability(
    branch: &HostEntity,
    knot_pos: Vec3,
    base_max_angle_deg: f64,
    shaft_diameter_mm: f64,
) -> bool {
    let Some(first_joint) = branch
        .segments
        .first()
        .and_then(|seg| seg.top_joint.as_ref())
        .map(|joint| joint.pos)
    else {
        return false;
    };
    let shaft_len_mm = (first_joint - knot_pos).hypot();
    let dep_angle_deg = geometry::member_departure_angle_from_vertical_deg(knot_pos, first_joint);
    dep_angle_deg
        > geometry::max_stable_angle_for_span_deg(
            shaft_len_mm,
            base_max_angle_deg,
            shaft_diameter_mm,
        )
}

#[allow(clippy::too_many_arguments)]
fn try_build_hosted_branch_for_shaft(
    geom: &PreparedGeometry,
    settings: &SessionSettings,
    ro_cone_cache: Option<&HashMap<String, BranchConePlacementResult>>,
    cone_cache: &mut HashMap<String, BranchConePlacementResult>,
    shared_collision_cache: &mut LayeredCollisionCache<'_>,
    input: &HostedBranchInput,
    shaft_mm: f64,
    band_shaft_mm: f64,
    all_branches_blocked: &mut bool,
    precheck: &mut dyn FnMut(&HostedBranchPrecheck) -> &'static str,
    checked_pre: &mut bool,
) -> (Option<BuiltHostedBranch>, &'static str, bool) {
    let cone_placement = geometry::resolve_branch_cone_placement_layered(
        geom,
        settings,
        input.tip_pos,
        input.tip_normal,
        shaft_mm,
        input.tip_contact_diameter_mm,
        input.tip_length_mm,
        input.tip_penetration_mm,
        input.tip_profile.as_ref(),
        false,
        ro_cone_cache,
        Some(cone_cache),
    );

    if cone_placement.blocked
        || geometry::trunk_contact_cone_rejection_kind(&cone_placement.cone).is_some()
    {
        let all_blocked = band_shaft_mm >= settings.tip_body_diameter_mm;
        if all_blocked {
            *all_branches_blocked = true;
        }
        return (None, "blocked", all_blocked);
    }

    let contact_dia = input
        .tip_profile
        .as_ref()
        .map(|p| p.contact_diameter_mm)
        .or(input.tip_contact_diameter_mm)
        .unwrap_or(settings.tip_contact_diameter_mm);
    let eff_shaft = contact_dia.max(shaft_mm);
    let waypoints = geometry::compute_hosted_branch_waypoints(input.parent_knot.pos, &cone_placement);
    let precheck_cand = HostedBranchPrecheck {
        first_joint_pos: waypoints.first_joint_pos,
        approach_joint_pos: waypoints.approach_joint_pos,
        socket_pos: waypoints.socket_pos,
        shaft_diameter_mm: eff_shaft,
        cone: &cone_placement.cone,
    };
    *checked_pre = true;
    let pre_status = precheck(&precheck_cand);
    if pre_status != "ok" {
        return (None, pre_status, true);
    }

    let sdf_key = BranchSdfKey {
        knot_bits: [
            input.parent_knot.pos.x.to_bits(),
            input.parent_knot.pos.y.to_bits(),
            input.parent_knot.pos.z.to_bits(),
        ],
        socket_bits: [
            cone_placement.socket_pos.x.to_bits(),
            cone_placement.socket_pos.y.to_bits(),
            cone_placement.socket_pos.z.to_bits(),
        ],
        shaft_dia_bits: eff_shaft.to_bits(),
        rerouted: cone_placement.rerouted,
    };
    let sdf_blocked = if let Some(hit) = shared_collision_cache.get_branch_sdf(&sdf_key) {
        hit
    } else {
        let blocked = geometry::hosted_branch_segments_blocked_by_sdf(
            geom,
            input.parent_knot.pos,
            &cone_placement,
            eff_shaft,
        );
        shared_collision_cache.insert_branch_sdf(sdf_key, blocked);
        blocked
    };
    if sdf_blocked {
        return (None, "blocked", false);
    }

    let sizing_overrides = SizingOverridesDto {
        shaft_diameter_mm: Some(shaft_mm),
        tip_contact_diameter_mm: input.tip_contact_diameter_mm,
        tip_body_diameter_mm: None,
        tip_length_mm: input.tip_length_mm,
        tip_penetration_mm: input.tip_penetration_mm,
        roots_diameter_mm: input.roots_diameter_mm,
    };
    let built = build_branch_data(geom, settings, input, shaft_mm, &cone_placement);
    let trunk_rejection = built
        .branch
        .contact_cone
        .as_ref()
        .map_or(false, |cone| {
            geometry::trunk_contact_cone_rejection_kind(cone).is_some()
        });
    if built.blocked || trunk_rejection {
        return (None, "blocked", false);
    }
    (
        Some(BuiltHostedBranch {
            branch: built.branch,
            sizing_overrides,
        }),
        "ok",
        true,
    )
}

#[allow(clippy::too_many_arguments)]
fn build_hosted_branch(
    geom: &PreparedGeometry,
    settings: &SessionSettings,
    ro_cone_cache: Option<&HashMap<String, BranchConePlacementResult>>,
    cone_cache: &mut HashMap<String, BranchConePlacementResult>,
    shared_collision_cache: &mut LayeredCollisionCache<'_>,
    input: &HostedBranchInput,
    band_shaft_mm: f64,
    host_diameter_mm: f64,
    host_ratio: f64,
    tip_blocked: &mut Option<bool>,
    all_branches_blocked: &mut bool,
    precheck: &mut dyn FnMut(&HostedBranchPrecheck) -> &'static str,
    checked_pre: &mut bool,
) -> HostedBranchOutcome {
    if tip_blocked.is_none() {
        *tip_blocked = Some(geometry::is_support_blocked_contact_point(
            geom,
            settings,
            input.tip_pos,
            None,
        ));
    }
    if tip_blocked.unwrap_or(false) {
        return HostedBranchOutcome::Rejected("blocked");
    }
    let floored_shaft_mm = band_shaft_mm.max(host_diameter_mm * host_ratio);

    let (floored_built, floored_reason, floored_terminal) = try_build_hosted_branch_for_shaft(
        geom,
        settings,
        ro_cone_cache,
        cone_cache,
        shared_collision_cache,
        input,
        floored_shaft_mm,
        band_shaft_mm,
        all_branches_blocked,
        precheck,
        checked_pre,
    );
    if let Some(built) = floored_built {
        return HostedBranchOutcome::Built(built);
    }
    if floored_terminal || floored_shaft_mm <= band_shaft_mm {
        return HostedBranchOutcome::Rejected(floored_reason);
    }

    let (band_built, band_reason, _terminal) = try_build_hosted_branch_for_shaft(
        geom,
        settings,
        ro_cone_cache,
        cone_cache,
        shared_collision_cache,
        input,
        band_shaft_mm,
        band_shaft_mm,
        all_branches_blocked,
        precheck,
        checked_pre,
    );
    match band_built {
        Some(built) => HostedBranchOutcome::Built(built),
        None => HostedBranchOutcome::Rejected(band_reason),
    }
}

// ---------------------------------------------------------------------------
// Draft mutation + delta helpers
// ---------------------------------------------------------------------------

fn can_supersede_overhang_leaf(
    draft: &NativeDraft,
    conflict: &super::tip_index::PlacedTipEntry,
    new_z_mm: f64,
) -> bool {
    !conflict.is_pre_existing
        && conflict.kind == "leaf"
        && conflict.origin.as_deref() == Some("overhang")
        && conflict
            .entity_id
            .as_deref()
            .map_or(false, |id| !id.is_empty())
        && new_z_mm < conflict.pos.z - 0.15
        && conflict
            .entity_id
            .as_deref()
            .map_or(false, |id| !draft.has_entity_dependents_or_braces(id))
}

fn remove_leaf_and_unused_knot(
    session: &mut Session,
    ops: &mut Vec<DeltaOpDto>,
    leaf_id: &str,
) {
    let knot_id = match session.draft.leaves.get(leaf_id) {
        Some(leaf) => leaf.parent_knot_id.clone(),
        None => return,
    };
    let _ = session.draft.remove_leaf_raw(leaf_id);
    let op = DeltaOpDto::remove_entity("leaves", leaf_id);
    session.record_native_delta(ops, op);
    if !knot_id.is_empty() && !session.draft.is_knot_referenced(&knot_id) {
        let _ = session.draft.remove_knot_raw(&knot_id);
        let op = DeltaOpDto::remove_primitive("knots", &knot_id);
        session.record_native_delta(ops, op);
    }
}

fn push_add_knot(session: &mut Session, ops: &mut Vec<DeltaOpDto>, knot: &KnotEntity) {
    session.draft.insert_knot_raw(knot.clone());
    let op = DeltaOpDto {
        kind: "addPrimitive".to_string(),
        collection_key: Some("knots".to_string()),
        id: knot.id.clone(),
        type_id: None,
        entity: Some(serde_json::to_value(knot).expect("knot serializes")),
        settings_override: None,
    };
    session.record_native_delta(ops, op);
}

fn push_add_entity(
    session: &mut Session,
    ops: &mut Vec<DeltaOpDto>,
    collection_key: &str,
    type_id: &str,
    id: &str,
    entity_json: serde_json::Value,
    settings_override: Option<SizingOverridesDto>,
) {
    let op = DeltaOpDto {
        kind: "addEntity".to_string(),
        collection_key: Some(collection_key.to_string()),
        id: id.to_string(),
        type_id: Some(type_id.to_string()),
        entity: Some(entity_json),
        settings_override,
    };
    session.record_native_delta(ops, op);
}

// ---------------------------------------------------------------------------
// Pool attach pass (`tryAttachPool` + builders + tip index updates)
// ---------------------------------------------------------------------------

pub(crate) struct DeferredCreatedOp {
    pub kind: &'static str,
    pub entity_id: String,
    pub added_knot_id: Option<String>,
    pub settings_override: Option<SizingOverridesDto>,
}

pub(crate) enum DeltaSink<'a> {
    Direct(&'a mut Vec<DeltaOpDto>),
    Deferred(&'a mut Vec<DeferredCreatedOp>),
}

struct FanRuntime<'a> {
    call: &'a FanLeafCall<'a>,
    geom: &'a PreparedGeometry,
    resolved: &'a ResolvedNormalData,
    target: Vec3,
    explicit_unlimited_rescue: bool,
    capped_tip: Option<f64>,
    superseded_leaf_id: Option<String>,
}

struct AttemptContext<'a> {
    host_capacity_cache: HashMap<String, bool>,
    collision_cache: Vec<u8>,
    shared_collision_cache: LayeredCollisionCache<'a>,
    tip_blocked: Option<bool>,
    all_branches_blocked: bool,
}

enum EvalAttachOutcome {
    Attach(EvaluatedAttachment),
    DryRunSuccess(FanPlaceResultDto),
    Failure(&'static str),
}

pub(crate) fn commit_evaluated_fan(
    session: &mut Session,
    tip_index_enabled: bool,
    defer_tip_index_update: bool,
    band_tip_contact_dia_mm: f64,
    evaluated: EvaluatedAttachment,
    sink: &mut DeltaSink<'_>,
) -> FanPlaceResultDto {
    match evaluated {
        EvaluatedAttachment::Branch {
            mut branch,
            added_knot,
            knot_id_prefix,
            superseded_leaf_id,
            overrides,
            result,
        } => {
            let final_knot = added_knot.map(|mut knot| {
                if session.draft.knots.contains_key(&knot.id) {
                    let new_id = session.draft.free_knot_id(&knot_id_prefix);
                    knot.id = new_id.clone();
                    branch.parent_knot_id = Some(new_id);
                }
                knot
            });
            match sink {
                DeltaSink::Direct(ops) => {
                    if let Some(superseded) = superseded_leaf_id.as_deref() {
                        remove_leaf_and_unused_knot(session, ops, superseded);
                    }
                    if let Some(knot) = final_knot.as_ref() {
                        push_add_knot(session, ops, knot);
                    }
                    let entity_json = serde_json::to_value(&branch).expect("branch serializes");
                    session.draft.insert_branch_raw(branch.clone());
                    push_add_entity(
                        session,
                        ops,
                        "branches",
                        "branch",
                        &branch.id,
                        entity_json.clone(),
                        Some(overrides),
                    );
                    if tip_index_enabled && !defer_tip_index_update {
                        if let Some(superseded) = superseded_leaf_id.as_deref() {
                            session.tip_index.remove_by_entity_id(superseded);
                        }
                        session.tip_index.register_entity_json(
                            "branch",
                            &entity_json,
                            band_tip_contact_dia_mm,
                        );
                    }
                }
                DeltaSink::Deferred(deferred) => {
                    let added_knot_id = final_knot.map(|knot| {
                        let id = knot.id.clone();
                        session.draft.insert_knot_raw(knot);
                        id
                    });
                    let branch_id = branch.id.clone();
                    session.draft.insert_branch_raw(branch);
                    deferred.push(DeferredCreatedOp {
                        kind: "branch",
                        entity_id: branch_id,
                        added_knot_id,
                        settings_override: Some(overrides),
                    });
                }
            }
            result
        }
        EvaluatedAttachment::Leaf {
            mut leaf,
            added_knot,
            knot_id_prefix,
            superseded_leaf_id,
            overrides,
            result,
        } => {
            let final_knot = added_knot.map(|mut knot| {
                if session.draft.knots.contains_key(&knot.id) {
                    let new_id = session.draft.free_knot_id(&knot_id_prefix);
                    knot.id = new_id.clone();
                    leaf.parent_knot_id = new_id;
                }
                knot
            });
            match sink {
                DeltaSink::Direct(ops) => {
                    if let Some(superseded) = superseded_leaf_id.as_deref() {
                        remove_leaf_and_unused_knot(session, ops, superseded);
                    }
                    if let Some(knot) = final_knot.as_ref() {
                        push_add_knot(session, ops, knot);
                    }
                    let entity_json = serde_json::to_value(&leaf).expect("leaf serializes");
                    session.draft.insert_leaf_raw(leaf.clone());
                    push_add_entity(
                        session,
                        ops,
                        "leaves",
                        "leaf",
                        &leaf.id,
                        entity_json.clone(),
                        Some(overrides),
                    );
                    if tip_index_enabled && !defer_tip_index_update {
                        if let Some(superseded) = superseded_leaf_id.as_deref() {
                            session.tip_index.remove_by_entity_id(superseded);
                        }
                        session.tip_index.register_entity_json(
                            "leaf",
                            &entity_json,
                            band_tip_contact_dia_mm,
                        );
                    }
                }
                DeltaSink::Deferred(deferred) => {
                    let added_knot_id = final_knot.map(|knot| {
                        let id = knot.id.clone();
                        session.draft.insert_knot_raw(knot);
                        id
                    });
                    let leaf_id = leaf.id.clone();
                    session.draft.insert_leaf_raw(leaf);
                    deferred.push(DeferredCreatedOp {
                        kind: "leaf",
                        entity_id: leaf_id,
                        added_knot_id,
                        settings_override: Some(overrides),
                    });
                }
            }
            result
        }
    }
}

fn note_failure(
    record_failures: &mut Option<&mut [Option<&'static str>]>,
    pool_index: usize,
    reason: &'static str,
) -> &'static str {
    if reason == "capacity" || reason == "blocked" {
        if let Some(record) = record_failures.as_deref_mut() {
            if let Some(slot) = record.get_mut(pool_index) {
                *slot = Some(reason);
            }
        }
    }
    reason
}

#[allow(clippy::too_many_arguments)]
fn try_attach_pool(
    draft: &NativeDraft,
    settings: &SessionSettings,
    ro_cone_cache: Option<&HashMap<String, BranchConePlacementResult>>,
    rw_cone_cache: &mut HashMap<String, BranchConePlacementResult>,
    rt: &FanRuntime<'_>,
    pool: &[Cand],
    leaf_span_ceiling_mm: f64,
    allow_branch: bool,
    mut record_failures: Option<&mut [Option<&'static str>]>,
    replay_failures: Option<&[Option<&'static str>]>,
    fallback_refusal: &'static str,
    ctx: &mut AttemptContext<'_>,
) -> EvalAttachOutcome {
    let mut last_blocked_reason: Option<&'static str> = None;
    let call = rt.call;
    let band = call.auto_settings_band;
    let fan_band_shaft_dia_mm = band.shaft_diameter_mm;
    let max_dep_angle_base = 50.0_f64.min(call.max_angle_deg);
    let cross_exclude_member_id: Option<&str> = call
        .exclude_member_id
        .or(rt.superseded_leaf_id.as_deref());

    for (pool_index, cand) in pool.iter().enumerate() {
        let sp = &cand.sp;
        let span_mm = cand.dist2.sqrt();
        let angle_deg = cand.angle_deg;
        if !allow_branch && span_mm > leaf_span_ceiling_mm {
            continue;
        }
        let is_secondary_host = sp.host_type_id == "branch" || sp.host_type_id == "stick";
        if is_secondary_host && span_mm > MAX_LEAF_FALLBACK_SPAN_MM {
            continue;
        }
        if let Some(replay) = replay_failures {
            let same_attempt_as_primary = span_mm <= MAX_LEAF_FALLBACK_SPAN_MM
                && (span_mm <= MAX_LEAF_SPAN_BEFORE_BRANCH_MM || is_secondary_host);
            if same_attempt_as_primary {
                if let Some(Some(recorded)) = replay.get(pool_index) {
                    if *recorded == "capacity" || *recorded == "blocked" {
                        last_blocked_reason = Some(*recorded);
                        continue;
                    }
                }
            }
        }
        if call.max_attachments > 0.0 {
            let cached = ctx.host_capacity_cache.get(&sp.host_id).copied();
            let at_capacity = match cached {
                Some(value) => value,
                None => {
                    let value = draft.is_host_at_attachment_capacity(
                        &sp.host_type_id,
                        &sp.host_id,
                        call.max_attachments,
                    );
                    ctx.host_capacity_cache
                        .insert(sp.host_id.clone(), value);
                    value
                }
            };
            if at_capacity {
                last_blocked_reason = Some(note_failure(
                    &mut record_failures,
                    pool_index,
                    "capacity",
                ));
                continue;
            }
        }

        let is_branch_attempt =
            allow_branch && !is_secondary_host && span_mm > leaf_span_ceiling_mm;
        let branch_max_angle_deg = if is_branch_attempt {
            if rt.explicit_unlimited_rescue {
                max_dep_angle_base
            } else {
                geometry::max_stable_angle_for_span_deg(
                    0.5_f64.max(span_mm - band.tip_length_mm),
                    max_dep_angle_base,
                    fan_band_shaft_dia_mm,
                )
            }
        } else {
            0.0
        };
        if is_branch_attempt && angle_deg > branch_max_angle_deg {
            last_blocked_reason = Some(note_failure(&mut record_failures, pool_index, "angle"));
            continue;
        }
        if is_branch_attempt && (ctx.tip_blocked.unwrap_or(false) || ctx.all_branches_blocked) {
            last_blocked_reason = Some(note_failure(&mut record_failures, pool_index, "blocked"));
            continue;
        }

        let leaf_surface_normal = if !is_branch_attempt && call.leaf_cap_orbit {
            match &rt.resolved.cap_anchor {
                Some(cap) => geometry::orbit_leaf_cap_anchor_toward_knot(
                    rt.resolved.point,
                    sp.pos,
                    cap,
                    DEFAULT_CAP_LIMIT_RAD,
                ),
                None => rt.resolved.normal,
            }
        } else {
            rt.resolved.normal
        };

        // Tip collision pre-test, cached per pool slot and optionally shared
        // across repeated attempts / root-merge pairs.
        let collision_slot = pool_index * 2 + if is_branch_attempt { 0 } else { 1 };
        let collision_key = FanCollisionKey {
            target_bits: [
                rt.target.x.to_bits(),
                rt.target.y.to_bits(),
                rt.target.z.to_bits(),
            ],
            normal_bits: if is_branch_attempt {
                [0; 3]
            } else {
                [
                    leaf_surface_normal.x.to_bits(),
                    leaf_surface_normal.y.to_bits(),
                    leaf_surface_normal.z.to_bits(),
                ]
            },
            pos_bits: [
                sp.pos.x.to_bits(),
                sp.pos.y.to_bits(),
                sp.pos.z.to_bits(),
            ],
            branch: is_branch_attempt,
        };
        let mut blocked_state = ctx.collision_cache[collision_slot];
        if blocked_state == 0 {
            blocked_state = ctx.shared_collision_cache.get(&collision_key).unwrap_or(0);
        }
        if blocked_state == 0 {
            let blocked = if is_branch_attempt {
                let to_tip = rt.target - sp.pos;
                let length = {
                    let l = to_tip.hypot();
                    if l == 0.0 {
                        1.0
                    } else {
                        l
                    }
                };
                let inset = FAN_LINK_TIP_INSET_MM.min(length * 0.5);
                let short_of_tip = rt.target
                    - Vec3::new(
                        (to_tip.x / length) * inset,
                        (to_tip.y / length) * inset,
                        (to_tip.z / length) * inset,
                    );
                geometry::is_shaft_blocked(rt.geom, sp.pos, short_of_tip, 0.2)
            } else {
                let cone = ContactConeEntity {
                    id: None,
                    pos: rt.target,
                    normal: leaf_surface_normal,
                    surface_normal: Some(leaf_surface_normal),
                    cap_anchor: None,
                    disk_length_override: None,
                    placement_surface: None,
                    profile: SupportTipProfile::default(),
                    socket_joint_id: None,
                };
                geometry::contact_cone_collides(rt.geom, sp.pos, &cone)
            };
            blocked_state = if blocked { 2 } else { 1 };
            ctx.shared_collision_cache
                .insert(collision_key, blocked_state);
        }
        ctx.collision_cache[collision_slot] = blocked_state;
        if blocked_state == 2 {
            last_blocked_reason = Some(note_failure(&mut record_failures, pool_index, "blocked"));
            continue;
        }

        let existing_reused_knot = cand
            .reuse_knot_id
            .as_deref()
            .and_then(|id| draft.knots.get(id))
            .cloned();
        let is_reused_knot = existing_reused_knot.is_some();
        let parent_knot = match existing_reused_knot {
            Some(knot) => knot,
            None => {
                let id = draft.free_knot_id(&call.knot_id_prefix);
                KnotEntity {
                    id,
                    parent_shaft_id: sp
                        .segment_id
                        .clone()
                        .unwrap_or_else(|| sp.host_id.clone()),
                    t: sp.t,
                    pos: sp.pos,
                    diameter: Some(sp.diameter + 0.125),
                }
            }
        };

        if is_branch_attempt {
            let branch_input = HostedBranchInput {
                tip_pos: rt.resolved.point,
                tip_normal: rt.resolved.normal,
                model_id: call.model_id.to_string(),
                parent_knot: parent_knot.clone(),
                tip_contact_diameter_mm: Some(
                    rt.capped_tip
                        .unwrap_or(band.tip_contact_diameter_mm),
                ),
                tip_length_mm: Some(band.tip_length_mm),
                tip_penetration_mm: Some(band.tip_penetration_mm),
                roots_diameter_mm: Some(band.root_diameter_mm),
                tip_profile: None,
            };
            let mut checked_pre = false;
            let outcome = {
                let exclude_host_ids = call.exclude_host_ids;
                let host_id_opt = Some(sp.host_id.as_str());
                let cross_exclude = cross_exclude_member_id;
                let explicit_unlimited = rt.explicit_unlimited_rescue;
                let mut precheck = |cand: &HostedBranchPrecheck| -> &'static str {
                    let first_joint = cand.first_joint_pos;
                    let dep_angle_deg = geometry::member_departure_angle_from_vertical_deg(
                        parent_knot.pos,
                        first_joint,
                    );
                    let dep_too_flat_pre = if explicit_unlimited {
                        dep_angle_deg > max_dep_angle_base
                    } else {
                        dep_angle_deg
                            > geometry::max_stable_angle_for_span_deg(
                                (first_joint - parent_knot.pos).hypot(),
                                max_dep_angle_base,
                                fan_band_shaft_dia_mm,
                            )
                    };
                    if dep_too_flat_pre {
                        return "angle";
                    }
                    let seg_radius = 0.2_f64.max(cand.shaft_diameter_mm * 0.5);
                    if geometry::leaf_cone_crosses_supports(
                        draft,
                        parent_knot.pos,
                        first_joint,
                        seg_radius,
                        seg_radius,
                        host_id_opt,
                        exclude_host_ids,
                        cross_exclude,
                        0.0,
                    ) {
                        return "cross";
                    }
                    let mut last_end = first_joint;
                    if let Some(approach) = cand.approach_joint_pos {
                        if geometry::leaf_cone_crosses_supports(
                            draft,
                            first_joint,
                            approach,
                            seg_radius,
                            seg_radius,
                            host_id_opt,
                            exclude_host_ids,
                            cross_exclude,
                            0.0,
                        ) {
                            return "cross";
                        }
                        last_end = approach;
                    }
                    if geometry::leaf_cone_crosses_supports(
                        draft,
                        last_end,
                        cand.socket_pos,
                        seg_radius,
                        seg_radius,
                        host_id_opt,
                        exclude_host_ids,
                        cross_exclude,
                        0.0,
                    ) {
                        return "cross";
                    }
                    let cone_pos = cand.cone.pos;
                    if (cone_pos - cand.socket_pos).hypot() > 1e-3 {
                        let cone_profile = &cand.cone.profile;
                        let base_radius_mm =
                            0.18_f64.max(cone_profile.body_diameter_mm * 0.5);
                        let tip_radius_mm =
                            0.1_f64.max(cone_profile.contact_diameter_mm * 0.5);
                        if geometry::leaf_cone_crosses_supports(
                            draft,
                            cand.socket_pos,
                            cone_pos,
                            base_radius_mm,
                            tip_radius_mm,
                            host_id_opt,
                            exclude_host_ids,
                            cross_exclude,
                            0.05,
                        ) {
                            return "cross";
                        }
                    }
                    "ok"
                };
                build_hosted_branch(
                    rt.geom,
                    settings,
                    ro_cone_cache,
                    rw_cone_cache,
                    &mut ctx.shared_collision_cache,
                    &branch_input,
                    band.shaft_diameter_mm,
                    sp.diameter,
                    call.member_host_shaft_ratio,
                    &mut ctx.tip_blocked,
                    &mut ctx.all_branches_blocked,
                    &mut precheck,
                    &mut checked_pre,
                )
            };
            let built = match outcome {
                HostedBranchOutcome::Built(built) => built,
                HostedBranchOutcome::Rejected(reason) => {
                    last_blocked_reason =
                        Some(note_failure(&mut record_failures, pool_index, reason));
                    continue;
                }
            };
            let mut branch = built.branch;

            if !checked_pre {
                let dep_too_flat = if rt.explicit_unlimited_rescue {
                    branch_departure_angle_deg(&branch, parent_knot.pos) > max_dep_angle_base
                } else {
                    branch_departure_shaft_exceeds_stability(
                        &branch,
                        parent_knot.pos,
                        max_dep_angle_base,
                        fan_band_shaft_dia_mm,
                    )
                };
                if dep_too_flat {
                    last_blocked_reason =
                        Some(note_failure(&mut record_failures, pool_index, "angle"));
                    continue;
                }
                if geometry::branch_path_crosses_supports(
                    draft,
                    &branch,
                    Some(sp.host_id.as_str()),
                    call.exclude_host_ids,
                    cross_exclude_member_id,
                    Some(parent_knot.pos),
                ) {
                    last_blocked_reason =
                        Some(note_failure(&mut record_failures, pool_index, "cross"));
                    continue;
                }
            }

            if let Some(capped) = rt.capped_tip {
                if let Some(cone) = branch.contact_cone.as_ref() {
                    branch.contact_cone = Some(apply_explicit_tip_cap(cone, Some(capped)));
                }
            }

            if call.tip_options.reject_non_leaf
                || call
                    .tip_options
                    .max_accepted_span_mm
                    .map_or(false, |max| span_mm > max)
            {
                return EvalAttachOutcome::DryRunSuccess(success_result(
                    "branch",
                    &sp.host_type_id,
                    &sp.host_id,
                    &branch.id,
                    span_mm,
                    angle_deg,
                ));
            }

            let need_knot = !is_reused_knot || !draft.knots.contains_key(&parent_knot.id);
            branch.origin = Some(
                call.origin
                    .map(str::to_string)
                    .unwrap_or_else(|| "island".to_string()),
            );
            let result = success_result(
                "branch",
                &sp.host_type_id,
                &sp.host_id,
                &branch.id,
                span_mm,
                angle_deg,
            );
            return EvalAttachOutcome::Attach(EvaluatedAttachment::Branch {
                branch,
                added_knot: if need_knot { Some(parent_knot) } else { None },
                knot_id_prefix: call.knot_id_prefix.to_string(),
                superseded_leaf_id: rt.superseded_leaf_id.clone(),
                overrides: built.sizing_overrides,
                result,
            });
        }

        // Leaf path.
        let raw_leaf_contact_dia_mm = rt.capped_tip.unwrap_or(band.tip_contact_diameter_mm);
        let pre_check_contact_dia_mm = if sp.diameter > 0.0 {
            raw_leaf_contact_dia_mm.min(sp.diameter)
        } else {
            raw_leaf_contact_dia_mm
        };
        if geometry::leaf_cone_crosses_supports(
            draft,
            parent_knot.pos,
            rt.resolved.point,
            0.18_f64.max(sp.diameter * 0.5),
            0.1_f64.max(pre_check_contact_dia_mm * 0.5),
            Some(sp.host_id.as_str()),
            call.exclude_host_ids,
            cross_exclude_member_id,
            0.05,
        ) {
            last_blocked_reason = Some(note_failure(&mut record_failures, pool_index, "cross"));
            continue;
        }

        let cap_anchor_ref = if call.leaf_cap_orbit {
            rt.resolved.cap_anchor.as_ref()
        } else {
            None
        };
        let mut leaf = build_leaf_data(
            rt.geom,
            settings,
            rt.resolved.point,
            leaf_surface_normal,
            call.model_id,
            &parent_knot,
            sp.diameter,
            Some(rt.capped_tip.unwrap_or(band.tip_contact_diameter_mm)),
            Some(band.tip_length_mm),
            Some(band.tip_penetration_mm),
            cap_anchor_ref,
        );
        if let Some(capped) = rt.capped_tip {
            leaf.contact_cone = apply_explicit_tip_cap(&leaf.contact_cone, Some(capped));
        }
        if geometry::trunk_contact_cone_rejection_kind(&leaf.contact_cone).is_some() {
            last_blocked_reason = Some(note_failure(&mut record_failures, pool_index, "angle"));
            continue;
        }
        if call.tip_options.validate_leaf_frustum
            && contact_cone_collides_layered(
                rt.geom,
                parent_knot.pos,
                &leaf.contact_cone,
                &mut ctx.shared_collision_cache,
            )
        {
            last_blocked_reason = Some(note_failure(&mut record_failures, pool_index, "blocked"));
            continue;
        }
        if let Some(max) = call.tip_options.max_accepted_span_mm {
            if span_mm > max {
                return EvalAttachOutcome::Failure("noHost");
            }
        }

        let need_knot = !is_reused_knot || !draft.knots.contains_key(&parent_knot.id);
        if let Some(origin) = call.origin {
            if !origin.is_empty() {
                leaf.origin = Some(origin.to_string());
            }
        }
        let leaf_overrides = SizingOverridesDto {
            shaft_diameter_mm: None,
            tip_contact_diameter_mm: Some(pre_check_contact_dia_mm),
            tip_body_diameter_mm: Some(sp.diameter),
            tip_length_mm: Some(band.tip_length_mm),
            tip_penetration_mm: Some(band.tip_penetration_mm),
            roots_diameter_mm: None,
        };
        let result = success_result(
            "leaf",
            &sp.host_type_id,
            &sp.host_id,
            &leaf.id,
            span_mm,
            angle_deg,
        );
        return EvalAttachOutcome::Attach(EvaluatedAttachment::Leaf {
            leaf,
            added_knot: if need_knot { Some(parent_knot) } else { None },
            knot_id_prefix: call.knot_id_prefix.to_string(),
            superseded_leaf_id: rt.superseded_leaf_id.clone(),
            overrides: leaf_overrides,
            result,
        });
    }

    EvalAttachOutcome::Failure(last_blocked_reason.unwrap_or(fallback_refusal))
}

// ---------------------------------------------------------------------------
// fanLeafToHost (unified read-only evaluator + commit)
// ---------------------------------------------------------------------------

pub(crate) fn evaluate_fan_leaf_readonly(
    env: &FanReadOnlyEnv<'_>,
    local: &mut FanLocalCaches,
    call: &FanLeafCall<'_>,
    geom: &PreparedGeometry,
) -> EvaluatedFanOutcome {
    evaluate_fan_leaf_inner(
        env.draft,
        env.tip_index,
        env.settings,
        Some(env.ro_cone_cache),
        &mut local.cone_cache,
        Some(env.ro_normal_cache),
        &mut local.normal_cache,
        LayeredCollisionCache::layered(env.ro_collision_cache, &mut local.collision_cache),
        call,
        geom,
    )
}

#[allow(clippy::too_many_arguments)]
fn evaluate_fan_leaf_inner(
    draft: &NativeDraft,
    tip_index: &super::tip_index::TipSpatialIndex,
    settings: &SessionSettings,
    ro_cone_cache: Option<&HashMap<String, BranchConePlacementResult>>,
    rw_cone_cache: &mut HashMap<String, BranchConePlacementResult>,
    ro_normal_cache: Option<&HashMap<super::NormalCacheKey, geometry::ResolvedSurfaceNormal>>,
    rw_normal_cache: &mut HashMap<super::NormalCacheKey, geometry::ResolvedSurfaceNormal>,
    shared_collision_cache: LayeredCollisionCache<'_>,
    call: &FanLeafCall<'_>,
    geom: &PreparedGeometry,
) -> EvaluatedFanOutcome {
    if call.shaft_points.is_empty() {
        return EvaluatedFanOutcome::Refused(refusal("noHost"));
    }

    let band = &call.auto_settings_band;
    let fan_band_shaft_dia_mm = band.shaft_diameter_mm;
    let fan_band_tip_len_mm = band.tip_length_mm;
    let explicit_unlimited_rescue =
        call.rescue_span_override_mm == RescueSpanOverride::Infinity;
    let max_unbraced_span_mm = geometry::max_euler_buckling_span_mm(fan_band_shaft_dia_mm);
    let max_unbraced_span_sq = max_unbraced_span_mm * max_unbraced_span_mm;

    let exclude_candidate_hosts = call.tip_options.exclude_candidate_host_ids.as_ref();
    let is_excluded_from_candidacy = |host_id: &str| -> bool {
        call.exclude_host_ids.contains(host_id)
            || exclude_candidate_hosts.map_or(false, |set| set.contains(host_id))
    };

    let (has_nearby_model_sample, resolved, effective_target) = {
        let mut resolver =
            FanNormalResolver::new(call, geom, settings, ro_normal_cache, rw_normal_cache);
        let padded_reach_mm =
            call.fan_radius_mm.max(call.grid_host_fan_radius_mm) + 2.5;
        let padded_reach_sq = padded_reach_mm * padded_reach_mm;
        let mut has_nearby = false;
        let mut scan_host_id: Option<&str> = None;
        let mut scan_host_ok = false;
        for sp in call.shaft_points {
            let dx = sp.pos.x - call.target.x;
            let dy = sp.pos.y - call.target.y;
            if dx * dx + dy * dy > padded_reach_sq {
                continue;
            }
            if scan_host_id != Some(sp.host_id.as_str()) {
                scan_host_id = Some(sp.host_id.as_str());
                scan_host_ok = !is_excluded_from_candidacy(&sp.host_id)
                    && draft
                        .host_entity(&sp.host_type_id, &sp.host_id)
                        .and_then(|host| host.model_id.as_deref())
                        == Some(call.model_id);
            }
            if scan_host_ok {
                has_nearby = true;
                break;
            }
        }
        let resolved = resolver.get();
        let effective_target = if has_nearby {
            resolved.point
        } else {
            call.target
        };
        (has_nearby, resolved, effective_target)
    };
    let _ = has_nearby_model_sample;

    if settings.has_blocked_triangles()
        && geometry::is_support_blocked_contact_point(
            geom,
            settings,
            resolved.point,
            resolved.face_index,
        )
    {
        return EvaluatedFanOutcome::Refused(refusal("blocked"));
    }

    let mut candidates: Vec<Cand> = Vec::new();
    let mut rescue: Vec<Cand> = Vec::new();
    let mut refusal_reason: &'static str = "noHost";
    let mut nearest_host_mm = f64::INFINITY;
    let mut nearest_steep_mm = f64::INFINITY;
    let mut steep_angle_deg = f64::INFINITY;

    let use_continuous_nearest = call.host_order == "nearest"
        && call.shaft_points.iter().any(|sp| sp.segment_id.is_some());
    if use_continuous_nearest {
        let collected = collect_continuous_and_knotted_candidates(
            draft,
            call.shaft_points,
            call.model_id,
            effective_target,
            call.grid_host_ids,
            call.fan_radius_mm,
            call.grid_host_fan_radius_mm,
            call.max_angle_deg,
            fan_band_shaft_dia_mm,
            fan_band_tip_len_mm,
            max_unbraced_span_mm,
            call.rescue_span_override_mm,
            explicit_unlimited_rescue,
            call.exclude_host_ids,
            exclude_candidate_hosts,
            call.exclude_member_id,
        );
        candidates = collected.candidates;
        rescue = collected.rescue;
        refusal_reason = collected.refusal;
        nearest_host_mm = collected.nearest_host_mm;
        nearest_steep_mm = collected.nearest_steep_mm;
        steep_angle_deg = collected.steep_angle_deg;
    } else {
        let max_search_limit = call.fan_radius_mm.max(call.grid_host_fan_radius_mm);
        let grid = if call.shaft_points.len() >= FAN_SHAFT_GRID_MIN_POINTS {
            Some(FanShaftGrid::new(call.shaft_points))
        } else {
            None
        };
        let query_indices = grid
            .as_ref()
            .map(|g| g.query(effective_target.x, effective_target.y, max_search_limit));
        let count = query_indices
            .as_ref()
            .map_or(call.shaft_points.len(), |v| v.len());
        let mut current_host_id: Option<&str> = None;
        let mut current_host_ok = false;
        let mut current_host_is_grid = false;

        for i in 0..count {
            let idx = query_indices.as_ref().map_or(i, |v| v[i]);
            let sp = &call.shaft_points[idx];
            if current_host_id != Some(sp.host_id.as_str()) {
                current_host_id = Some(sp.host_id.as_str());
                current_host_is_grid = call.grid_host_ids.contains(&sp.host_id);
                current_host_ok = !is_excluded_from_candidacy(&sp.host_id)
                    && draft
                        .host_entity(&sp.host_type_id, &sp.host_id)
                        .and_then(|host| host.model_id.as_deref())
                        == Some(call.model_id);
            }
            if !current_host_ok {
                continue;
            }
            let is_grid = current_host_is_grid;
            let limit = if is_grid {
                call.grid_host_fan_radius_mm
            } else {
                call.fan_radius_mm
            };
            let ddx = sp.pos.x - effective_target.x;
            let ddy = sp.pos.y - effective_target.y;
            let ddz = sp.pos.z - effective_target.z;
            let dist2 = ddx * ddx + ddy * ddy + ddz * ddz;
            let lateral2 = ddx * ddx + ddy * ddy;
            let lateral_mm = lateral2.sqrt();
            if lateral_mm < nearest_host_mm {
                nearest_host_mm = lateral_mm;
            }
            if lateral2 > limit * limit {
                continue;
            }
            let in_reach = dist2 <= limit * limit && dist2 <= max_unbraced_span_sq;
            let rescue_span_mm = compute_rescue_span(
                call.rescue_span_override_mm,
                explicit_unlimited_rescue,
                call.max_angle_deg,
                limit,
                max_unbraced_span_mm,
            );
            let in_rescue = dist2 <= rescue_span_mm * rescue_span_mm;
            if !in_reach && !in_rescue {
                continue;
            }
            let v_dist = effective_target.z - sp.pos.z;
            if v_dist < 0.4 {
                if refusal_reason == "noHost" {
                    refusal_reason = "sameZ";
                }
                continue;
            }
            let span_mm = dist2.sqrt();
            let angle_deg = lateral_mm.atan2(v_dist) * 180.0 / PI;
            let est_shaft_len_mm = 0.5_f64.max(span_mm - fan_band_tip_len_mm);
            let effective_max_angle_deg = if explicit_unlimited_rescue {
                call.max_angle_deg
            } else {
                geometry::max_stable_angle_for_span_deg(
                    est_shaft_len_mm,
                    call.max_angle_deg,
                    fan_band_shaft_dia_mm,
                )
            };
            if angle_deg > effective_max_angle_deg {
                if refusal_reason == "noHost" {
                    refusal_reason = "angle";
                }
                continue;
            }
            if lateral_mm < nearest_steep_mm {
                nearest_steep_mm = lateral_mm;
                steep_angle_deg = angle_deg;
            }
            let cand = Cand {
                sp: sp.clone(),
                dist2,
                angle_deg,
                reuse_knot_id: None,
            };
            if in_reach {
                candidates.push(cand);
            } else {
                rescue.push(cand);
            }
        }
    }

    if candidates.is_empty() && rescue.is_empty() {
        return EvaluatedFanOutcome::Refused(refusal_with_diagnostics(
            refusal_reason,
            nearest_host_mm,
            nearest_steep_mm,
            steep_angle_deg,
        ));
    }

    let mut crowd_penalty: Vec<f64> = vec![0.0; candidates.len()];
    if call.host_order == "steepest" && candidates.len() > 1 {
        let candidate_host_ids: HashSet<&str> = candidates
            .iter()
            .map(|c| c.sp.host_id.as_str())
            .collect();
        let siblings_by_host: HashMap<String, Vec<FanSiblingEntry>> =
            draft.fan_siblings_for_hosts(call.model_id, &candidate_host_ids);
        let cos_sector = (45.0_f64 * PI / 180.0).cos();
        for (i, cand) in candidates.iter().enumerate() {
            let Some(sibs) = siblings_by_host.get(&cand.sp.host_id) else {
                continue;
            };
            if sibs.is_empty() {
                continue;
            }
            let lx = effective_target.x - cand.sp.pos.x;
            let ly = effective_target.y - cand.sp.pos.y;
            let l_len = lx.hypot(ly);
            if l_len < 1e-4 {
                continue;
            }
            let ux = lx / l_len;
            let uy = ly / l_len;
            let mut penalty = 0.0;
            for sib in sibs {
                if call.exclude_member_id == Some(sib.member_id.as_str()) {
                    continue;
                }
                if (sib.z - cand.sp.pos.z).abs() <= 1.2
                    && (ux * sib.ux + uy * sib.uy) >= cos_sector
                {
                    penalty += 3.5;
                }
            }
            crowd_penalty[i] = penalty;
        }
    }

    let ranked: Vec<Cand> = if call.host_order == "steepest" {
        let mut entries: Vec<(Cand, f64)> = candidates
            .into_iter()
            .enumerate()
            .map(|(i, cand)| {
                let score_angle = cand.angle_deg + crowd_penalty[i];
                (cand, score_angle)
            })
            .collect();
        entries.sort_by(|a, b| {
            js_cmp_f64(a.1, b.1)
                .then_with(|| js_cmp_f64(a.0.dist2, b.0.dist2))
                .then_with(|| js_cmp_f64(a.0.sp.pos.x, b.0.sp.pos.x))
                .then_with(|| js_cmp_f64(a.0.sp.pos.y, b.0.sp.pos.y))
                .then_with(|| js_cmp_f64(a.0.sp.pos.z, b.0.sp.pos.z))
        });
        entries.into_iter().map(|(cand, _)| cand).collect()
    } else {
        let mut ranked = candidates;
        ranked.sort_by(|a, b| {
            js_cmp_f64(a.dist2, b.dist2)
                .then_with(|| js_cmp_f64(a.angle_deg, b.angle_deg))
                .then_with(|| js_cmp_f64(a.sp.pos.x, b.sp.pos.x))
                .then_with(|| js_cmp_f64(a.sp.pos.y, b.sp.pos.y))
                .then_with(|| js_cmp_f64(a.sp.pos.z, b.sp.pos.z))
        });
        ranked
    };
    let mut rescue_sorted = rescue;
    rescue_sorted.sort_by(|a, b| {
        js_cmp_f64(a.dist2, b.dist2)
            .then_with(|| js_cmp_f64(a.angle_deg, b.angle_deg))
            .then_with(|| js_cmp_f64(a.sp.pos.x, b.sp.pos.x))
            .then_with(|| js_cmp_f64(a.sp.pos.y, b.sp.pos.y))
            .then_with(|| js_cmp_f64(a.sp.pos.z, b.sp.pos.z))
    });
    let pool: Vec<Cand> = if !ranked.is_empty() && !rescue_sorted.is_empty() {
        let mut combined = ranked;
        combined.extend(rescue_sorted.iter().take(6).cloned());
        combined
    } else if !ranked.is_empty() {
        ranked
    } else {
        rescue_sorted
    };

    let capped_tip = call
        .tip_diameter_mm
        .map(|diameter| MIN_CONTACT_TIP_DIAMETER_MM.max(diameter));
    let resolved_tip_dia_mm = capped_tip.unwrap_or(band.tip_contact_diameter_mm);
    let mut superseded_leaf_id: Option<String> = None;
    if call.tip_options.tip_index {
        let conflict = tip_index.find_conflict(
            resolved.point,
            resolved.normal,
            resolved_tip_dia_mm * 0.5,
            &TipConflictOptions {
                exclude_entity_ids: call
                    .tip_options
                    .exclude_entity_ids
                    .clone()
                    .unwrap_or_default(),
                allow_colocated_brace: call.tip_options.allow_colocated_brace,
                relaxed_protected_packing: call.tip_options.relaxed_protected_packing,
            },
        );
        if let Some(conflict) = conflict {
            let allow_supersede = call.tip_options.allow_supersede != Some(false);
            if allow_supersede
                && can_supersede_overhang_leaf(draft, &conflict, resolved.point.z)
            {
                superseded_leaf_id = conflict.entity_id.clone();
            } else {
                return EvaluatedFanOutcome::Refused(refusal("blocked"));
            }
        }
    }

    let rt = FanRuntime {
        call,
        geom,
        resolved: &resolved,
        target: effective_target,
        explicit_unlimited_rescue,
        capped_tip,
        superseded_leaf_id,
    };
    let mut ctx = AttemptContext {
        host_capacity_cache: HashMap::new(),
        collision_cache: vec![0u8; pool.len() * 2],
        shared_collision_cache,
        tip_blocked: None,
        all_branches_blocked: false,
    };

    let mut primary_failures: Vec<Option<&'static str>> = vec![None; pool.len()];
    let primary = try_attach_pool(
        draft,
        settings,
        ro_cone_cache,
        rw_cone_cache,
        &rt,
        &pool,
        MAX_LEAF_SPAN_BEFORE_BRANCH_MM,
        true,
        Some(&mut primary_failures),
        None,
        refusal_reason,
        &mut ctx,
    );
    match primary {
        EvalAttachOutcome::Attach(att) => return EvaluatedFanOutcome::Attach(att),
        EvalAttachOutcome::DryRunSuccess(r) => return EvaluatedFanOutcome::DryRunSuccess(r),
        EvalAttachOutcome::Failure(primary_reason) => {
            let fallback = try_attach_pool(
                draft,
                settings,
                ro_cone_cache,
                rw_cone_cache,
                &rt,
                &pool,
                MAX_LEAF_FALLBACK_SPAN_MM,
                false,
                None,
                Some(&primary_failures),
                refusal_reason,
                &mut ctx,
            );
            match fallback {
                EvalAttachOutcome::Attach(att) => EvaluatedFanOutcome::Attach(att),
                EvalAttachOutcome::DryRunSuccess(r) => EvaluatedFanOutcome::DryRunSuccess(r),
                EvalAttachOutcome::Failure(fallback_reason) => {
                    if primary_reason == "angle"
                        && (fallback_reason == "cross"
                            || fallback_reason == "blocked"
                            || fallback_reason == "capacity")
                    {
                        EvaluatedFanOutcome::Refused(refusal(fallback_reason))
                    } else {
                        EvaluatedFanOutcome::Refused(refusal(primary_reason))
                    }
                }
            }
        }
    }
}

pub(crate) fn fan_leaf_to_host_native(
    session: &mut Session,
    call: &FanLeafCall<'_>,
    geom: &PreparedGeometry,
    ops: &mut Vec<DeltaOpDto>,
) -> FanPlaceResultDto {
    let mut sink = DeltaSink::Direct(ops);
    fan_leaf_to_host_native_impl(session, call, geom, &mut sink, None)
}

/// Calls the fan kernel with a caller-owned collision cache, so repeated
/// attempts for the same contact can skip SDF collision probes.
pub(crate) fn fan_leaf_to_host_native_cached(
    session: &mut Session,
    call: &FanLeafCall<'_>,
    geom: &PreparedGeometry,
    ops: &mut Vec<DeltaOpDto>,
    shared_collision_cache: &mut FanCollisionCache,
) -> FanPlaceResultDto {
    let mut sink = DeltaSink::Direct(ops);
    fan_leaf_to_host_native_impl(session, call, geom, &mut sink, Some(shared_collision_cache))
}

/// Calls the fan kernel without serializing JSON `DeltaOpDto`s up front (for
/// speculative passes like root-merge that roll back most attempts).
pub(crate) fn fan_leaf_to_host_native_deferred(
    session: &mut Session,
    call: &FanLeafCall<'_>,
    geom: &PreparedGeometry,
    deferred: &mut Vec<DeferredCreatedOp>,
    shared_collision_cache: &mut FanCollisionCache,
) -> FanPlaceResultDto {
    let mut sink = DeltaSink::Deferred(deferred);
    fan_leaf_to_host_native_impl(session, call, geom, &mut sink, Some(shared_collision_cache))
}

fn fan_leaf_to_host_native_impl(
    session: &mut Session,
    call: &FanLeafCall<'_>,
    geom: &PreparedGeometry,
    sink: &mut DeltaSink<'_>,
    shared_collision_cache: Option<&mut FanCollisionCache>,
) -> FanPlaceResultDto {
    let evaluated = evaluate_fan_leaf_inner(
        &session.draft,
        &session.tip_index,
        &session.settings,
        None,
        &mut session.cone_cache,
        None,
        &mut session.normal_cache,
        LayeredCollisionCache::from_mut(shared_collision_cache),
        call,
        geom,
    );
    match evaluated {
        EvaluatedFanOutcome::Attach(att) => commit_evaluated_fan(
            session,
            call.tip_options.tip_index,
            call.tip_options.defer_tip_index_update,
            call.auto_settings_band.tip_contact_diameter_mm,
            att,
            sink,
        ),
        EvaluatedFanOutcome::DryRunSuccess(r) | EvaluatedFanOutcome::Refused(r) => r,
    }
}
