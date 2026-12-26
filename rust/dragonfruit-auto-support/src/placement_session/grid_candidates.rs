//! Native density-grid candidate sampling for voxel-backed overhang islands.

use std::collections::{HashMap, HashSet};

use serde::Deserialize;

use super::candidate_ops::{
    has_solid_surface_bridge, max_self_supporting_ledge_mm, measure_candidate_standoff_mm,
    CandidateFootprintDto, CandidateGenerationResultDto, CandidateGenerationSettingsDto,
    CandidateIslandDto, GeneratedCandidateDto,
};
use crate::placement_session::grid_perimeter;
use super::protocol::Vec3;
use super::settings::SessionSettings;
use super::geometry;
use crate::PreparedGeometry;

const MAX_GRID_CANDIDATES_PER_REGION: usize = 800;
const PERIMETER_CONTACT_INSET_MM: f64 = 0.25;
const PERIMETER_RING_FACTOR: f64 = 0.85;
const PERIMETER_SPACING_FLOOR_MM: f64 = 1.5;
const GRID_SPACING_FLOOR_MM: f64 = 1.2;
const SLOPE_RELAX_RAMP_START: f64 = 0.33;
const INTERIOR_CAVITY_SPACING_SCALE: f64 = 3.0;
const STEEP_FLAT_SPACING_MULTIPLIER: f64 = 2.5;
const STEEP_FLAT_FULL_SPARSE_ANGLE_DEG: f64 = 62.0;
const STEEP_FLAT_ANCHOR_BAND_MIN_ANGLE_DEG: f64 = 58.0;
const STEEP_FLAT_LARGE_AREA_START_MM2: f64 = 400.0;
const STEEP_FLAT_LARGE_AREA_FULL_MM2: f64 = 1500.0;
const STEEP_FLAT_LARGE_AREA_MAX_MULT: f64 = 1.35;
const STEEP_FLAT_FULL_HEIGHT_AREA_MM2: f64 = 600.0;
const STEEP_FLAT_ANCHOR_BAND_FRACTION: f64 = 0.35;
const STEEP_FLAT_ANCHOR_BAND_MM: f64 = 6.0;
const FOOTPRINT_TOLERANCE_MM: f64 = 0.25;

fn js_round(value: f64) -> f64 {
    (value + 0.5).floor()
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GridCandidatesSettingsDto {
    pub area_per_support_mm2: f64,
    pub grid_area_threshold_mm2: f64,
    pub overhang_self_support_angle_deg: f64,
    pub flat_density_boost: f64,
    pub slope_relax_factor: f64,
    pub suction_area_exponent: f64,
    pub tip_influence_radius_mm: f64,
    pub band_tip_diameter_mm: f64,
    pub support_all_islands: bool,
    pub suppress_trivial_overhang_ledges: bool,
    pub s_overhang: f64,
    pub layer_height_mm: f64,
    pub resin_modulus_mpa: f64,
    pub slender_part: bool,
    #[serde(default)]
    pub part_thickness_mm: f64,
    #[serde(default)]
    pub model_min_z: f64,
    #[serde(default)]
    pub base_window_mm: Option<f64>,
    #[serde(default)]
    pub pinned_islands: Vec<CandidateIslandDto>,
    #[serde(default)]
    pub micro_attractors: Vec<CandidateIslandDto>,
    #[serde(default)]
    pub claimed_micro_ids: Vec<String>,
    #[serde(default)]
    pub blocked_triangle_indices: Vec<u32>,
    #[serde(default)]
    pub synthesis_mode: String,
    #[serde(default)]
    pub synthesis_contact_radius_mm: f64,
    #[serde(default)]
    pub synthesis_sample_radius_scale: Option<f64>,
    #[serde(default)]
    pub synthesis_flat_threshold_deg: Option<f64>,
    #[serde(default)]
    pub synthesis_crease_threshold_deg: Option<f64>,
    #[serde(default)]
    pub synthesis_deadband_scale: Option<f64>,
    #[serde(default)]
    pub extra_loop_inset_mm: f64,
}

impl GridCandidatesSettingsDto {
    fn ledge_policy(&self) -> CandidateGenerationSettingsDto {
        CandidateGenerationSettingsDto {
            min_island_area_mm2: 0.0,
            grid_area_threshold_mm2: self.grid_area_threshold_mm2,
            prioritize_intersection: false,
            support_all_islands: self.support_all_islands,
            support_all_minima_islands: false,
            suppress_trivial_overhang_ledges: self.suppress_trivial_overhang_ledges,
            s_overhang: self.s_overhang,
            min_prominence_mm: 0.0,
            crowd_radius_xy_mm: 0.0,
            crowd_radius_z_mm: 0.0,
            layer_height_mm: self.layer_height_mm,
            resin_modulus_mpa: self.resin_modulus_mpa,
            small_island_tip_diameter_mm: 0.3,
            model_min_z: self.model_min_z,
            base_window_mm: self.base_window_mm,
            micro_attractors: Vec::new(),
            claimed_micro_ids: Vec::new(),
            blocked_triangle_indices: Vec::new(),
        }
    }
}

#[derive(Clone, Copy)]
struct VoxelPoint {
    x: f64,
    y: f64,
    z: f64,
}

struct VoxelSurfaceSampler {
    points: Vec<VoxelPoint>,
    buckets: HashMap<(i64, i64), Vec<usize>>,
    cell: f64,
}

impl VoxelSurfaceSampler {
    fn new(vox: &CandidateFootprintDto, cell: f64, fallback_z: f64) -> Self {
        let mut points = Vec::with_capacity(vox.count);
        let mut buckets: HashMap<(i64, i64), Vec<usize>> = HashMap::new();
        for i in 0..vox.count {
            let p = VoxelPoint {
                x: vox.x(i),
                y: vox.y(i),
                z: vox.z(i, fallback_z),
            };
            let key = (
                (p.x / cell).floor() as i64,
                (p.y / cell).floor() as i64,
            );
            buckets.entry(key).or_default().push(points.len());
            points.push(p);
        }
        Self { points, buckets, cell }
    }

    fn sample(&self, x: f64, y: f64) -> Option<f64> {
        let gx = (x / self.cell).floor() as i64;
        let gy = (y / self.cell).floor() as i64;
        let tol_sq = FOOTPRINT_TOLERANCE_MM * FOOTPRINT_TOLERANCE_MM;
        let mut best_d2 = f64::INFINITY;
        let mut best_z = None;
        for dx in -1..=1 {
            for dy in -1..=1 {
                let Some(bucket) = self.buckets.get(&(gx + dx, gy + dy)) else {
                    continue;
                };
                for &idx in bucket {
                    let p = self.points[idx];
                    let ddx = x - p.x;
                    let ddy = y - p.y;
                    let d2 = ddx * ddx + ddy * ddy;
                    if d2 <= tol_sq && d2 < best_d2 {
                        best_d2 = d2;
                        best_z = Some(p.z);
                    }
                }
            }
        }
        if best_d2 <= tol_sq {
            best_z
        } else {
            None
        }
    }
}

enum SurfaceSampler {
    Voxel(VoxelSurfaceSampler),
    Triangle {
        allowed: HashSet<u32>,
        start_z: f64,
    },
}

impl SurfaceSampler {
    fn sample(
        &self,
        geom: Option<&PreparedGeometry>,
        x: f64,
        y: f64,
    ) -> Option<(f64, Option<u32>)> {
        match self {
            Self::Voxel(sampler) => sampler.sample(x, y).map(|z| (z, None)),
            Self::Triangle { allowed, start_z } => {
                let geom = geom?;
                crate::placement_session::geometry::triangle_surface_hit(
                    geom, x, y, *start_z, allowed,
                )
                .map(|(z, face)| (z, Some(face)))
            }
        }
    }
}

fn build_surface_sampler(
    island: &CandidateIslandDto,
    voxels: &CandidateFootprintDto,
    cell: f64,
    base_z: f64,
    geom: Option<&PreparedGeometry>,
) -> SurfaceSampler {
    let allowed: HashSet<u32> = island
        .triangle_ids
        .iter()
        .flatten()
        .copied()
        .collect();
    if geom.is_some() && !allowed.is_empty() {
        return SurfaceSampler::Triangle {
            allowed,
            start_z: base_z - 2.0,
        };
    }
    SurfaceSampler::Voxel(VoxelSurfaceSampler::new(voxels, cell, base_z))
}

fn cell_key(x: i64, y: i64) -> (i64, i64) {
    (x, y)
}

fn footprint_bounds(vox: &CandidateFootprintDto) -> Option<(f64, f64, f64, f64)> {
    if vox.count == 0 {
        return None;
    }
    let (mut min_x, mut min_y, mut max_x, mut max_y) =
        (f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY);
    for i in 0..vox.count {
        let x = vox.x(i);
        let y = vox.y(i);
        min_x = min_x.min(x);
        max_x = max_x.max(x);
        min_y = min_y.min(y);
        max_y = max_y.max(y);
    }
    Some((min_x, min_y, max_x, max_y))
}

fn erode_footprint(vox: &CandidateFootprintDto) -> Vec<usize> {
    let mut set: HashSet<(i64, i64)> = HashSet::with_capacity(vox.count);
    for i in 0..vox.count {
        set.insert(cell_key(
            js_round(vox.x(i) * 4.0) as i64,
            js_round(vox.y(i) * 4.0) as i64,
        ));
    }
    let mut interior = Vec::new();
    for i in 0..vox.count {
        let kx = js_round(vox.x(i) * 4.0) as i64;
        let ky = js_round(vox.y(i) * 4.0) as i64;
        let mut all = true;
        for dx in -1..=1 {
            for dy in -1..=1 {
                if dx == 0 && dy == 0 {
                    continue;
                }
                if !set.contains(&cell_key(kx + dx, ky + dy)) {
                    all = false;
                    break;
                }
            }
            if !all {
                break;
            }
        }
        if all {
            interior.push(i);
        }
    }
    interior
}

fn build_boundary_points(
    vox: &CandidateFootprintDto,
    indices: &[usize],
    spacing: f64,
    fallback_z: f64,
) -> Vec<(f64, f64, f64)> {
    if indices.is_empty() {
        return Vec::new();
    }
    let mut set = HashSet::new();
    let mut sum_x = 0.0;
    let mut sum_y = 0.0;
    for &i in indices {
        let x = vox.x(i);
        let y = vox.y(i);
        set.insert(cell_key(
            js_round(x * 4.0) as i64,
            js_round(y * 4.0) as i64,
        ));
        sum_x += x;
        sum_y += y;
    }
    let n = indices.len() as f64;
    let cx = sum_x / n;
    let cy = sum_y / n;
    let mut boundary: Vec<(f64, f64, f64)> = Vec::new();
    for &i in indices {
        let x = vox.x(i);
        let y = vox.y(i);
        let kx = js_round(x * 4.0) as i64;
        let ky = js_round(y * 4.0) as i64;
        let mut on_edge = false;
        for dx in -1..=1 {
            for dy in -1..=1 {
                if dx == 0 && dy == 0 {
                    continue;
                }
                if !set.contains(&cell_key(kx + dx, ky + dy)) {
                    on_edge = true;
                    break;
                }
            }
            if on_edge {
                break;
            }
        }
        if on_edge {
            boundary.push((x, y, vox.z(i, fallback_z)));
        }
    }
    if boundary.is_empty() {
        return Vec::new();
    }
    boundary.sort_by(|a, b| {
        (a.1 - cy)
            .atan2(a.0 - cx)
            .partial_cmp(&(b.1 - cy).atan2(b.0 - cx))
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    let step = (js_round(spacing / 0.25) as usize).max(1);
    let mut pts = Vec::new();
    let mut i = 0usize;
    while i < boundary.len() {
        pts.push(boundary[i]);
        i += step;
    }
    pts
}

fn sample_centerline(
    vox: &CandidateFootprintDto,
    min_x: f64,
    max_x: f64,
    min_y: f64,
    max_y: f64,
    ring_spacing: f64,
    inset: f64,
    sampler: &SurfaceSampler,
    geom: Option<&PreparedGeometry>,
) -> Vec<(f64, f64, f64, Option<u32>)> {
    if vox.count == 0 {
        return Vec::new();
    }
    let ext_x = max_x - min_x;
    let ext_y = max_y - min_y;
    let along_x = ext_x >= ext_y;
    let major_min = if along_x { min_x } else { min_y };
    let major_max = if along_x { max_x } else { max_y };
    let major_span = major_max - major_min;
    let num_bins = if major_span >= ring_spacing {
        (js_round(major_span / ring_spacing) as usize).max(2)
    } else {
        1
    };
    let mut sum_x = vec![0.0; num_bins];
    let mut sum_y = vec![0.0; num_bins];
    let mut counts = vec![0usize; num_bins];
    let mut bin_voxels: Vec<Vec<usize>> = vec![Vec::new(); num_bins];
    for i in 0..vox.count {
        let vx = vox.x(i);
        let vy = vox.y(i);
        let val = if along_x { vx } else { vy };
        let t = if major_span > 1e-6 {
            (val - major_min) / major_span
        } else {
            0.0
        };
        let bin = ((t * num_bins as f64).floor() as isize)
            .clamp(0, num_bins as isize - 1) as usize;
        sum_x[bin] += vx;
        sum_y[bin] += vy;
        counts[bin] += 1;
        bin_voxels[bin].push(i);
    }
    let end_inset = inset.min(major_span * 0.25);
    let clamp_min = major_min + end_inset;
    let clamp_max = major_max - end_inset;
    let mut points = Vec::new();
    for bin in 0..num_bins {
        let cnt = counts[bin];
        if cnt == 0 {
            continue;
        }
        let mut cx = sum_x[bin] / cnt as f64;
        let mut cy = sum_y[bin] / cnt as f64;
        if num_bins >= 2 {
            if along_x {
                cx = cx.clamp(clamp_min, clamp_max);
            } else {
                cy = cy.clamp(clamp_min, clamp_max);
            }
        }
        let mut sampled = sampler.sample(geom, cx, cy);
        if sampled.is_none() {
            let mut best_idx = None;
            let mut best_d2 = f64::INFINITY;
            for &vi in &bin_voxels[bin] {
                let dx = vox.x(vi) - cx;
                let dy = vox.y(vi) - cy;
                let d2 = dx * dx + dy * dy;
                if d2 < best_d2 {
                    best_d2 = d2;
                    best_idx = Some(vi);
                }
            }
            if let Some(vi) = best_idx {
                cx = vox.x(vi);
                cy = vox.y(vi);
                sampled = sampler.sample(geom, cx, cy);
            }
        }
        if let Some((z, face)) = sampled {
            points.push((cx, cy, z, face));
        }
    }
    points
}

fn compute_region_spacing(
    island: &CandidateIslandDto,
    settings: &GridCandidatesSettingsDto,
    suction_override: Option<f64>,
) -> f64 {
    let base_spacing = settings.area_per_support_mm2.max(0.5).sqrt();
    let self_angle = settings.overhang_self_support_angle_deg;
    let relax_start = self_angle * SLOPE_RELAX_RAMP_START;
    let ramp = (self_angle - relax_start).max(1e-6);
    let angle_t = (((island.overhang_angle_deg.unwrap_or(0.0)) - relax_start) / ramp).clamp(0.0, 1.0);
    let min_factor = settings.flat_density_boost;
    let max_factor = settings.slope_relax_factor;
    let area = island.area_mm2.unwrap_or(0.0);
    let threshold = 25.0_f64.max(settings.grid_area_threshold_mm2);
    let exponent = suction_override.unwrap_or(settings.suction_area_exponent);
    let area_scale = if exponent > 0.0 && area > threshold {
        (threshold / area).powf(exponent)
    } else {
        1.0
    };
    let flat_factor = min_factor * area_scale;
    let spacing = base_spacing * (flat_factor + angle_t * (max_factor - flat_factor));
    spacing.max(GRID_SPACING_FLOOR_MM)
}

fn steep_flat_spacing_multiplier(
    island: &CandidateIslandDto,
    base_spacing: f64,
    part_thickness_mm: f64,
) -> f64 {
    if !island.steep_flat {
        return 1.0;
    }
    let mut angle_sparse = STEEP_FLAT_SPACING_MULTIPLIER;
    if let Some(angle) = island.overhang_angle_deg.filter(|v| v.is_finite()) {
        let t = ((angle - 45.0) / (STEEP_FLAT_FULL_SPARSE_ANGLE_DEG - 45.0)).clamp(0.0, 1.0);
        angle_sparse = 1.0 + (STEEP_FLAT_SPACING_MULTIPLIER - 1.0) * t;
    }
    let mut area_cap = STEEP_FLAT_SPACING_MULTIPLIER;
    if let Some(area) = island
        .area_mm2
        .filter(|v| v.is_finite() && *v > STEEP_FLAT_LARGE_AREA_START_MM2)
    {
        let a_t = ((area - STEEP_FLAT_LARGE_AREA_START_MM2)
            / (STEEP_FLAT_LARGE_AREA_FULL_MM2 - STEEP_FLAT_LARGE_AREA_START_MM2))
            .clamp(0.0, 1.0);
        area_cap = STEEP_FLAT_SPACING_MULTIPLIER
            - (STEEP_FLAT_SPACING_MULTIPLIER - STEEP_FLAT_LARGE_AREA_MAX_MULT) * a_t;
    }
    let sparse = angle_sparse.min(area_cap);
    if !(part_thickness_mm > 0.0) || !(base_spacing > 0.0) {
        return sparse;
    }
    1.0_f64.max(sparse.min(part_thickness_mm / base_spacing))
}

fn steep_flat_anchor_band_top(island: &CandidateIslandDto, slender_part: bool) -> f64 {
    if !island.steep_flat || slender_part {
        return f64::INFINITY;
    }
    if let Some(angle) = island.overhang_angle_deg.filter(|v| v.is_finite()) {
        if angle < STEEP_FLAT_ANCHOR_BAND_MIN_ANGLE_DEG {
            return f64::INFINITY;
        }
    }
    if island
        .area_mm2
        .is_some_and(|area| area.is_finite() && area >= STEEP_FLAT_FULL_HEIGHT_AREA_MM2)
    {
        return f64::INFINITY;
    }
    let top = island.max_z.unwrap_or(island.base_z);
    island.base_z
        + STEEP_FLAT_ANCHOR_BAND_MM.max((top - island.base_z) * STEEP_FLAT_ANCHOR_BAND_FRACTION)
}

fn should_use_density_grid(
    island: &CandidateIslandDto,
    settings: &GridCandidatesSettingsDto,
    model_min_z: f64,
    base_window_mm: f64,
) -> bool {
    if island.source != "overhang" {
        return false;
    }
    let area = island.area_mm2.unwrap_or(0.0);
    if area >= settings.grid_area_threshold_mm2 {
        return true;
    }
    let Some(vox) = &island.contact_voxels else {
        return false;
    };
    let Some((min_x, min_y, max_x, max_y)) = footprint_bounds(vox) else {
        return false;
    };
    let major = (max_x - min_x).max(max_y - min_y);
    let interior = island.interior.unwrap_or(false);
    if !interior
        && !island.steep_flat
        && settings.grid_area_threshold_mm2 <= 25.0
        && (island.contact.z - model_min_z) <= base_window_mm
        && (island.max_z.unwrap_or(island.contact.z) - model_min_z) <= base_window_mm * 1.5
        && vox.count > 1
        && (area >= 2.0 || major >= 2.0)
    {
        return true;
    }
    if !interior
        && !island.steep_flat
        && island.overhang_angle_deg.unwrap_or(0.0) <= 45.0
        && vox.count > 1
        && (area >= 2.5_f64.max(settings.grid_area_threshold_mm2 * 0.5)
            || major >= 2.5_f64.max(1.1 * settings.grid_area_threshold_mm2.max(0.0).sqrt()))
    {
        return true;
    }
    let min_span = 4.0_f64.max(1.5 * settings.grid_area_threshold_mm2.max(0.0).sqrt());
    major >= min_span
}

fn is_near_pinned_anchor(anchors: &[Vec3], x: f64, y: f64, z: f64, ring_spacing: f64, tip_influence: f64) -> bool {
    let anchor_backoff = tip_influence.max(0.6 * ring_spacing);
    let anchor_backoff_sq = anchor_backoff * anchor_backoff;
    let relaxed_backoff = 0.55_f64.max(0.42 * ring_spacing);
    let relaxed_backoff_sq = relaxed_backoff * relaxed_backoff;
    for a in anchors {
        let dx = x - a.x;
        let dy = y - a.y;
        let dist_sq = dx * dx + dy * dy;
        let dz = z - a.z;
        if dz.abs() > 1.0 {
            continue;
        }
        if dz >= 0.18 && dist_sq >= 0.95 * 0.95 {
            if dist_sq <= relaxed_backoff_sq {
                return true;
            }
        } else if dist_sq <= anchor_backoff_sq {
            return true;
        }
    }
    false
}

struct EmitState<'a> {
    geom: Option<&'a PreparedGeometry>,
    island: &'a CandidateIslandDto,
    settings: &'a GridCandidatesSettingsDto,
    blocker_settings: Option<&'a SessionSettings>,
    sampler: &'a SurfaceSampler,
    sorted_micros: &'a [&'a CandidateIslandDto],
    pinned_anchors: &'a [Vec3],
    ring_spacing: f64,
    spacing: f64,
    anchor_band_top: f64,
    check_per_point_standoff: bool,
    is_compact_near_plate: bool,
    birth_zone_active: bool,
    resolved_min_z: f64,
    resolved_window_mm: f64,
    raw_surface_normal: Vec3,
    claimed: &'a mut Vec<String>,
    snapped_positions: &'a mut Vec<Vec3>,
    region_emitted_xy: &'a mut Vec<(f64, f64)>,
    emitted_for_region: &'a mut usize,
    candidates: &'a mut Vec<GeneratedCandidateDto>,
}

impl EmitState<'_> {
    fn is_blocked(&self, pos: Vec3, face_index: Option<u32>) -> bool {
        match (self.geom, self.blocker_settings) {
            (Some(geom), Some(settings)) if !settings.blocked_triangle_indices.is_empty() => {
                geometry::is_support_blocked_contact_point(geom, settings, pos, face_index)
            }
            _ => false,
        }
    }

    fn emit(
        &mut self,
        x: f64,
        y: f64,
        z: f64,
        face_index: Option<u32>,
        kind: &str,
        priority: f64,
    ) {
        let mut emit_x = x;
        let mut emit_y = y;
        let mut emit_z = z;
        let mut emit_face_index = face_index;
        let mut snapped_micro_island_id: Option<String> = None;
        if !self.sorted_micros.is_empty() && z <= self.anchor_band_top {
            let snap_reach = (0.45 * self.spacing).min(0.85);
            let snap_reach_sq = snap_reach * snap_reach;
            let min_inter_snap = (0.75 * self.spacing).max(2.5 * self.settings.band_tip_diameter_mm);
            let min_inter_snap_sq = min_inter_snap * min_inter_snap;
            for m in self.sorted_micros {
                if self.claimed.iter().any(|id| id == &m.id) {
                    continue;
                }
                if m
                    .covered_by_overhang_id
                    .as_deref()
                    .is_some_and(|id| id != self.island.id)
                {
                    continue;
                }
                let dx = m.contact.x - x;
                let dy = m.contact.y - y;
                if dx * dx + dy * dy > snap_reach_sq {
                    continue;
                }
                if m.contact.z > z + 0.03 {
                    continue;
                }
                if is_near_pinned_anchor(
                    self.pinned_anchors,
                    m.contact.x,
                    m.contact.y,
                    m.contact.z,
                    self.ring_spacing,
                    self.settings.tip_influence_radius_mm,
                ) {
                    continue;
                }
                let too_close = self.snapped_positions.iter().any(|sp| {
                    (m.contact.z - sp.z).abs() <= 1.5
                        && (m.contact.x - sp.x).powi(2) + (m.contact.y - sp.y).powi(2)
                            < min_inter_snap_sq
                });
                if too_close {
                    continue;
                }
                if self.geom.is_some()
                    && !has_solid_surface_bridge(
                        self.geom,
                        Vec3::new(x, y, z),
                        m.contact,
                        Vec3::zero(),
                        Vec3::zero(),
                    )
                {
                    continue;
                }
                let re_sample = self.sampler.sample(self.geom, m.contact.x, m.contact.y);
                if re_sample.is_none() && m.covered_by_overhang_id.as_deref() != Some(self.island.id.as_str()) {
                    continue;
                }
                let candidate_face = re_sample.and_then(|(rz, rf)| {
                    rf.filter(|_| (rz - m.contact.z).abs() <= 0.05)
                });
                let candidate_z = if candidate_face.is_some() {
                    re_sample.map(|(rz, _)| rz).unwrap_or(m.contact.z)
                } else {
                    m.contact.z
                };
                if candidate_z > self.anchor_band_top {
                    continue;
                }
                if self.is_blocked(m.contact, candidate_face) {
                    continue;
                }
                emit_x = m.contact.x;
                emit_y = m.contact.y;
                emit_z = candidate_z;
                emit_face_index = candidate_face;
                snapped_micro_island_id = Some(m.id.clone());
                self.claimed.push(m.id.clone());
                self.snapped_positions.push(Vec3::new(emit_x, emit_y, emit_z));
                break;
            }
        }
        if emit_z > self.anchor_band_top {
            return;
        }
        let emit_pos = Vec3::new(emit_x, emit_y, emit_z);
        if self.is_blocked(emit_pos, emit_face_index) {
            return;
        }
        let face_normal = self.geom.and_then(|geom| {
            geometry::face_outward_normal(geom, emit_face_index?)
        });
        let raw_surface_normal = face_normal.unwrap_or(self.raw_surface_normal);
        if self.check_per_point_standoff && snapped_micro_island_id.is_none() {
            if let Some(geom) = self.geom {
                let n = raw_surface_normal;
                let len = (n.x * n.x + n.y * n.y + n.z * n.z).sqrt();
                let angle_deg = if len > 1e-6 {
                    (n.z.abs() / len).min(1.0).acos().to_degrees()
                } else {
                    self.island.overhang_angle_deg.unwrap_or(0.0)
                };
                let w_ledge =
                    max_self_supporting_ledge_mm(angle_deg, &self.settings.ledge_policy());
                if w_ledge > 0.0
                    && measure_candidate_standoff_mm(
                        emit_pos,
                        n,
                        geom,
                        self.settings.layer_height_mm,
                    ) <= w_ledge
                {
                    return;
                }
            }
        }
        *self.emitted_for_region += 1;
        let near_base = (self.is_compact_near_plate
            && (emit_z - self.resolved_min_z) <= self.resolved_window_mm)
            .then_some(true);
        let mut tip_normal = raw_surface_normal;
        let mut synthesis_regime: Option<String> = None;
        if let (Some(geom), Some(face), Some(face_normal)) =
            (self.geom, emit_face_index, face_normal)
        {
            if self.settings.synthesis_mode != "raw" {
                let (normal, regime) =
                    crate::placement_session::geometry::synthesize_surface_normal(
                        geom,
                        emit_pos,
                        face_normal,
                        &self.settings.synthesis_mode,
                        self.settings.synthesis_contact_radius_mm,
                        self.settings.synthesis_sample_radius_scale,
                        self.settings.synthesis_flat_threshold_deg,
                        self.settings.synthesis_crease_threshold_deg,
                        self.settings.synthesis_deadband_scale,
                    );
                let _ = face;
                tip_normal = normal;
                synthesis_regime = Some(regime);
            }
        }
        let root_tip_dia_mm = (self.settings.band_tip_diameter_mm * 1.3 * 1000.0).round() / 1000.0;
        let tip_diameter_mm = (self.birth_zone_active && (emit_z - self.island.base_z) <= 1.0)
            .then_some(root_tip_dia_mm);
        let id_x = if emit_x.abs() < 0.005 { 0.0 } else { emit_x };
        let id_y = if emit_y.abs() < 0.005 { 0.0 } else { emit_y };
        self.candidates.push(GeneratedCandidateDto {
            id: format!("{}-{}-{:.2}-{:.2}", kind, self.island.id, id_x, id_y),
            island_id: None,
            tip_pos: emit_pos,
            tip_normal,
            model_id: String::new(),
            source: "overhang".to_string(),
            island_area_mm2: self.settings.area_per_support_mm2,
            z_height: emit_z,
            priority,
            tip_diameter_mm,
            interior: self.island.interior,
            is_start: None,
            prominence_mm: None,
            covered_by_overhang_id: None,
            backs_overhang_region: None,
            peak_area_mm2: None,
            unmerged_span_mm: None,
            is_detached: None,
            snapped_micro_island_id,
            surface_normal: Some(raw_surface_normal),
            grid_point: Some(true),
            pre_resolved: emit_face_index.map(|_| true),
            synthesis_regime,
            near_base,
        });
        self.region_emitted_xy.push((emit_x, emit_y));
    }
}

pub(crate) fn generate_grid_candidates(
    geom: Option<&PreparedGeometry>,
    islands: &[CandidateIslandDto],
    settings: &GridCandidatesSettingsDto,
) -> CandidateGenerationResultDto {
    let mut candidates = Vec::new();
    let mut claimed = settings.claimed_micro_ids.clone();
    let mut sorted_micros: Vec<&CandidateIslandDto> = settings.micro_attractors.iter().collect();
    sorted_micros.sort_by(|a, b| {
        a.contact
            .z
            .partial_cmp(&b.contact.z)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.contact.x.partial_cmp(&b.contact.x).unwrap_or(std::cmp::Ordering::Equal))
            .then_with(|| a.contact.y.partial_cmp(&b.contact.y).unwrap_or(std::cmp::Ordering::Equal))
            .then_with(|| a.id.cmp(&b.id))
    });
    let mut blocker_settings = SessionSettings::default();
    blocker_settings.blocked_triangle_indices = settings.blocked_triangle_indices.clone();
    let resolved_min_z = settings.model_min_z;
    let resolved_window_mm = settings.base_window_mm.unwrap_or(3.0);

    for island in islands {
        if !should_use_density_grid(island, settings, resolved_min_z, resolved_window_mm) {
            continue;
        }
        let Some(voxels) = &island.contact_voxels else { continue };
        if voxels.count == 0 {
            continue;
        }
        let Some((min_x, min_y, max_x, max_y)) = footprint_bounds(voxels) else { continue };
        let mut spacing = compute_region_spacing(island, settings, None);
        spacing *= steep_flat_spacing_multiplier(island, spacing, settings.part_thickness_mm);
        if island.interior.unwrap_or(false) {
            spacing *= INTERIOR_CAVITY_SPACING_SCALE;
        }
        if island.interior.unwrap_or(false) && !island.steep_flat {
            spacing = spacing.min(5.4);
        }
        let area = island.area_mm2.unwrap_or(0.0);
        let near_plate_flat = !island.interior.unwrap_or(false)
            && !island.steep_flat
            && (island.contact.z - resolved_min_z) <= resolved_window_mm
            && (island.max_z.unwrap_or(island.contact.z) - resolved_min_z)
                <= resolved_window_mm * 1.5;
        let is_compact_near_plate = near_plate_flat && area <= 64.0;
        if is_compact_near_plate {
            spacing = 1.8_f64.max((spacing * 0.9).min(2.4));
        } else if !island.interior.unwrap_or(false)
            && !island.steep_flat
            && island.overhang_angle_deg.unwrap_or(0.0) <= 35.0
            && area <= 25.0
        {
            let shallow_compact_cap =
                2.2 * (settings.area_per_support_mm2.max(0.5) / 10.0).sqrt();
            spacing = 1.5_f64.max(spacing.min(shallow_compact_cap));
        }
        let cell_size = spacing.max(1.0);
        let sampler = build_surface_sampler(island, voxels, cell_size, island.base_z, geom);
        let min_z = island.base_z;
        let anchor_band_top = steep_flat_anchor_band_top(island, settings.slender_part);
        let check_per_point_standoff = geom.is_some()
            && !settings.support_all_islands
            && settings.suppress_trivial_overhang_ledges
            && !island.steep_flat
            && !island.interior.unwrap_or(false)
            && !island.is_detached
            && !island.start_island
            && (island.core_backed_fraction.unwrap_or(0.0) >= 0.25
                || (island.max_cantilever_standoff_mm.is_some() && area <= 25.0));
        let eroded = erode_footprint(voxels);
        let is_sliver = eroded.is_empty();
        let width = max_x - min_x;
        let height = max_y - min_y;
        let min_dim = width.min(height);
        let target_inset =
            (0.5 * settings.band_tip_diameter_mm + 0.03).clamp(0.10, 0.25);
        let inset = if min_dim < 1.0 {
            target_inset.min(0.25 * min_dim)
        } else {
            PERIMETER_CONTACT_INSET_MM
        };
        let span_x = (width - 2.0 * inset).max(0.5);
        let span_y = (height - 2.0 * inset).max(0.5);
        let stride = 1.0_f64;
        let mut nx: f64;
        let mut ny: f64;
        let estimate = ((span_x / spacing).floor() + 2.0)
            * ((span_y / spacing).floor() + 2.0);
        if estimate > MAX_GRID_CANDIDATES_PER_REGION as f64 {
            let fallback_base = compute_region_spacing(island, settings, Some(0.0));
            let mut fallback_spacing = fallback_base
                * steep_flat_spacing_multiplier(island, fallback_base, settings.part_thickness_mm);
            if island.interior.unwrap_or(false) {
                fallback_spacing *= INTERIOR_CAVITY_SPACING_SCALE;
            }
            spacing = fallback_spacing;
            nx = 1.0_f64.max(js_round(span_x / spacing));
            ny = 1.0_f64.max(js_round(span_y / spacing));
            let base_estimate = ((span_x / fallback_spacing).floor() + 2.0)
                * ((span_y / fallback_spacing).floor() + 2.0);
            if base_estimate > MAX_GRID_CANDIDATES_PER_REGION as f64 {
                spacing = fallback_spacing
                    * (base_estimate / MAX_GRID_CANDIDATES_PER_REGION as f64).sqrt();
                nx = 1.0_f64.max(js_round(span_x / spacing));
                ny = 1.0_f64.max(js_round(span_y / spacing));
                let mut hex_ny = 1.0_f64.max(js_round(span_y / (spacing * 3.0_f64.sqrt() / 2.0)));
                while (nx + 1.0) * (ny.max(hex_ny) + 1.0)
                    > MAX_GRID_CANDIDATES_PER_REGION as f64
                {
                    spacing *= 1.04;
                    nx = 1.0_f64.max(js_round(span_x / spacing));
                    ny = 1.0_f64.max(js_round(span_y / spacing));
                    hex_ny = 1.0_f64.max(js_round(span_y / (spacing * 3.0_f64.sqrt() / 2.0)));
                }
            }
        } else {
            nx = 1.0_f64.max(js_round(span_x / spacing));
            ny = 1.0_f64.max(js_round(span_y / spacing));
        }
        let spacing_x = span_x / nx;
        let spacing_y = span_y / ny;
        let ring_spacing = PERIMETER_SPACING_FLOOR_MM.max(spacing * PERIMETER_RING_FACTOR) * stride;

        let mut pinned_anchors: Vec<Vec3> = Vec::new();
        for p in &settings.pinned_islands {
            if p
                .covered_by_overhang_id
                .as_deref()
                .is_some_and(|id| id != island.id)
            {
                continue;
            }
            let matched_by_id = p.covered_by_overhang_id.as_deref() == Some(island.id.as_str());
            let region_max_z = island.max_z.unwrap_or(island.base_z);
            let in_box = p.contact.x >= min_x - 0.5
                && p.contact.x <= max_x + 0.5
                && p.contact.y >= min_y - 0.5
                && p.contact.y <= max_y + 0.5
                && p.contact.z >= min_z - 0.5
                && p.contact.z <= region_max_z + 0.5;
            if !matched_by_id && !in_box {
                continue;
            }
            let mut add_pin = |pos: Vec3| {
                if !pos.x.is_finite() || !pos.y.is_finite() || !pos.z.is_finite() {
                    return;
                }
                if geom.is_some()
                    && !settings.blocked_triangle_indices.is_empty()
                    && geometry::is_support_blocked_contact_point(
                        geom.expect("checked"),
                        &blocker_settings,
                        pos,
                        None,
                    )
                {
                    return;
                }
                pinned_anchors.push(pos);
            };
            add_pin(p.contact);
            if let Some(apexes) = &p.sub_apexes {
                for ap in apexes {
                    add_pin(*ap);
                }
            }
        }

        let mut birth_zone_active = false;
        let is_bottom_root = (island.base_z - resolved_min_z) <= 5.0;
        let mut birth_contour_pixels: Vec<Vec3> = Vec::new();
        let mut birth_contour_fallback: Vec<Vec3> = Vec::new();
        if area >= 6.0
            && (!island.steep_flat
                || island.overhang_angle_deg.unwrap_or(90.0) <= 55.0)
            && voxels.count > 0
        {
            let mut b_min_x = f64::INFINITY;
            let mut b_max_x = f64::NEG_INFINITY;
            let mut b_min_y = f64::INFINITY;
            let mut b_max_y = f64::NEG_INFINITY;
            let mut birth_count = 0usize;
            for i in 0..voxels.count {
                let vz = voxels.z(i, island.base_z);
                let dz = vz - island.base_z;
                if dz <= 0.08 || dz > 1.25 {
                    continue;
                }
                let vx = voxels.x(i);
                let vy = voxels.y(i);
                if dz <= 0.60 {
                    birth_count += 1;
                    b_min_x = b_min_x.min(vx);
                    b_max_x = b_max_x.max(vx);
                    b_min_y = b_min_y.min(vy);
                    b_max_y = b_max_y.max(vy);
                }
                if (0.15..=0.55).contains(&dz) {
                    birth_contour_pixels.push(Vec3::new(vx, vy, vz));
                } else if dz > 0.55 && dz <= 0.95 {
                    birth_contour_fallback.push(Vec3::new(vx, vy, vz));
                }
            }
            let cell_area = area / voxels.count.max(1) as f64;
            let birth_area = birth_count as f64 * cell_area;
            let birth_span_xy = if birth_count > 0 {
                (b_max_x - b_min_x).hypot(b_max_y - b_min_y)
            } else {
                0.0
            };
            birth_zone_active = birth_span_xy >= 2.4 || birth_area >= 4.0;
        }

        let mut emitted_for_region = 0usize;
        let mut region_emitted_xy: Vec<(f64, f64)> = Vec::new();
        let mut snapped_positions: Vec<Vec3> = Vec::new();
        let raw_surface_normal = island.surface_normal.unwrap_or(Vec3::new(0.0, 0.0, -1.0));
        let mut state = EmitState {
            geom,
            island,
            settings,
            blocker_settings: Some(&blocker_settings),
            sampler: &sampler,
            sorted_micros: &sorted_micros,
            pinned_anchors: &pinned_anchors,
            ring_spacing,
            spacing,
            anchor_band_top,
            check_per_point_standoff,
            is_compact_near_plate,
            birth_zone_active,
            resolved_min_z,
            resolved_window_mm,
            raw_surface_normal,
            claimed: &mut claimed,
            snapped_positions: &mut snapped_positions,
            region_emitted_xy: &mut region_emitted_xy,
            emitted_for_region: &mut emitted_for_region,
            candidates: &mut candidates,
        };
        let major_dim = width.max(height);
        let narrow_rib_mode = min_dim >= 0.6
            && min_dim < 2.6_f64.min(ring_spacing * 0.9)
            && major_dim >= 3.0_f64.max(min_dim * 2.2);
        let mut centerline_used = false;
        if narrow_rib_mode {
            let pts = sample_centerline(
                voxels,
                min_x,
                max_x,
                min_y,
                max_y,
                ring_spacing,
                inset,
                &sampler,
                geom,
            );
            if !pts.is_empty() {
                centerline_used = true;
                for (x, y, z, face_index) in pts {
                    if is_near_pinned_anchor(
                        &pinned_anchors,
                        x,
                        y,
                        z,
                        ring_spacing,
                        settings.tip_influence_radius_mm,
                    ) {
                        continue;
                    }
                    state.emit(x, y, z, face_index, "fill", 0.0);
                }
            }
        }
        let has_polygon_loops = island
            .perimeter_loops
            .as_ref()
            .is_some_and(|loops| loops.iter().any(|l| l.len() >= 2));
        if !centerline_used && has_polygon_loops {
            let loops = island.perimeter_loops.as_deref().unwrap_or(&[]);
            let inset_loops =
                grid_perimeter::inset_polygon_loops_2d(loops, settings.extra_loop_inset_mm);
            let boundary = grid_perimeter::sample_boundary_2d(
                &inset_loops,
                ring_spacing,
                &mut |x, y| sampler.sample(geom, x, y),
                &grid_perimeter::BoundarySampleOptions {
                    tilt_enabled: island.overhang_angle_deg.unwrap_or(0.0)
                        <= grid_perimeter::LEADING_EDGE_TILT_MAX_ANGLE_DEG,
                    birth_zone_base_z: if birth_zone_active {
                        Some(island.base_z)
                    } else {
                        None
                    },
                },
            )
            .unwrap_or_default();
            let mut ring_points: Vec<(f64, f64)> = Vec::new();
            for b in boundary {
                if is_near_pinned_anchor(
                    &pinned_anchors,
                    b.x,
                    b.y,
                    b.z,
                    ring_spacing,
                    settings.tip_influence_radius_mm,
                ) {
                    continue;
                }
                ring_points.push((b.x, b.y));
                state.emit(b.x, b.y, b.z, b.face_index, "fill", 0.0);
            }

            if !is_sliver && min_dim >= spacing {
                let hex_row_target = spacing * 3.0_f64.sqrt() * 0.5;
                let center_x = (min_x + max_x) * 0.5;
                let center_y = (min_y + max_y) * 0.5;
                let ring_exclusion_sq = (ring_spacing * 0.50) * (ring_spacing * 0.50);
                let grid_angle_rad = grid_perimeter::detect_dominant_grid_angle_rad(loops);
                let region_z_span = (island.max_z.unwrap_or(min_z) - min_z).max(0.0);
                let z_grade_active = !island.interior.unwrap_or(false)
                    && region_z_span >= 4.0
                    && island.overhang_angle_deg.unwrap_or(0.0) >= 15.0;
                let lead_band_top_z = min_z + 6.0_f64.min(region_z_span * 0.18);
                let mut raw_infill: Vec<(f64, f64, f64, Option<u32>)> = Vec::new();
                let mut emitted_infill = 0usize;
                let is_near_ring = |x: f64, y: f64| -> bool {
                    ring_points.iter().any(|(rx, ry)| {
                        let dx = x - *rx;
                        let dy = y - *ry;
                        dx * dx + dy * dy <= ring_exclusion_sq
                    })
                };
                macro_rules! push_infill {
                    ($x:expr, $y:expr, $z:expr, $face:expr) => {{
                        if z_grade_active {
                            raw_infill.push(($x, $y, $z, $face));
                        } else {
                            state.emit($x, $y, $z, $face, "grid", 0.0);
                            emitted_infill += 1;
                        }
                    }};
                }

                if grid_angle_rad != 0.0 {
                    let cos_a = grid_angle_rad.cos();
                    let sin_a = grid_angle_rad.sin();
                    let mut u_min = f64::INFINITY;
                    let mut u_max = f64::NEG_INFINITY;
                    let mut v_min = f64::INFINITY;
                    let mut v_max = f64::NEG_INFINITY;
                    for loop_vec in loops {
                        for p in loop_vec {
                            let dx = p[0] - center_x;
                            let dy = p[1] - center_y;
                            let u = dx * cos_a + dy * sin_a;
                            let v = -dx * sin_a + dy * cos_a;
                            u_min = u_min.min(u);
                            u_max = u_max.max(u);
                            v_min = v_min.min(v);
                            v_max = v_max.max(v);
                        }
                    }
                    let u_dim = u_max - u_min;
                    let v_dim = v_max - v_min;
                    if u_dim.min(v_dim) >= spacing {
                        let span_u = (u_dim - 2.0 * inset).max(0.5);
                        let span_v = (v_dim - 2.0 * inset).max(0.5);
                        let nu = (js_round(span_u / spacing) as i64).max(1);
                        let nv = (js_round(span_v / hex_row_target) as i64).max(1);
                        let step_u = (span_u / nu as f64) * stride;
                        let step_v = (span_v / nv as f64) * stride;
                        let u_center = (u_min + u_max) * 0.5;
                        let v_center = (v_min + v_max) * 0.5;
                        let u_lo = u_min + inset - 1e-6;
                        let u_hi = u_max - inset + 1e-6;
                        let v_lo = v_min + inset - 1e-6;
                        let v_hi = v_max - inset + 1e-6;
                        let max_rj = if step_v > 1e-6 {
                            ((0.5 * span_v + 1e-6) / step_v).floor() as i64
                        } else {
                            0
                        };
                        let max_ri = if step_u > 1e-6 {
                            ((0.5 * span_u + 1e-6) / step_u).floor() as i64
                        } else {
                            0
                        };
                        for rj in -max_rj..=max_rj {
                            let v = v_center + rj as f64 * step_v;
                            if v < v_lo || v > v_hi {
                                continue;
                            }
                            let odd_row = rj.abs() % 2 == 1;
                            let i_start = if odd_row { -max_ri - 1 } else { -max_ri };
                            for ri in i_start..=max_ri {
                                let u = u_center
                                    + if odd_row {
                                        (ri as f64 + 0.5) * step_u
                                    } else {
                                        ri as f64 * step_u
                                    };
                                if u < u_lo || u > u_hi {
                                    continue;
                                }
                                let x = center_x + u * cos_a - v * sin_a;
                                let y = center_y + u * sin_a + v * cos_a;
                                if is_near_ring(x, y) {
                                    continue;
                                }
                                let s = sampler.sample(geom, x, y);
                                if let Some((z, face)) = s {
                                    if !is_near_pinned_anchor(
                                        &pinned_anchors,
                                        x,
                                        y,
                                        z,
                                        ring_spacing,
                                        settings.tip_influence_radius_mm,
                                    ) {
                                        push_infill!(x, y, z, face);
                                    }
                                }
                                if z_grade_active {
                                    if let Some((z, _)) = s {
                                        if z <= lead_band_top_z {
                                            let um = u + 0.5 * step_u;
                                            let vm = v + 0.5 * step_v;
                                            if um >= u_lo
                                                && um <= u_hi
                                                && vm >= v_lo
                                                && vm <= v_hi
                                            {
                                                let mx = center_x + um * cos_a - vm * sin_a;
                                                let my = center_y + um * sin_a + vm * cos_a;
                                                if !is_near_ring(mx, my) {
                                                    if let Some((zm, face_m)) =
                                                        sampler.sample(geom, mx, my)
                                                    {
                                                        if zm <= lead_band_top_z
                                                            && !is_near_pinned_anchor(
                                                                &pinned_anchors,
                                                                mx,
                                                                my,
                                                                zm,
                                                                ring_spacing,
                                                                settings.tip_influence_radius_mm,
                                                            )
                                                        {
                                                            push_infill!(mx, my, zm, face_m);
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                } else {
                    let ny_hex = (js_round(span_y / hex_row_target) as i64).max(1);
                    let hex_row_step = span_y / ny_hex as f64;
                    let step_y = hex_row_step * stride;
                    let step_x = spacing_x * stride;
                    let x_lo = min_x + inset - 1e-6;
                    let x_hi = max_x - inset + 1e-6;
                    let y_lo = min_y + inset - 1e-6;
                    let y_hi = max_y - inset + 1e-6;
                    let max_rj = if step_y > 1e-6 {
                        ((0.5 * span_y + 1e-6) / step_y).floor() as i64
                    } else {
                        0
                    };
                    let max_ri = if step_x > 1e-6 {
                        ((0.5 * span_x + 1e-6) / step_x).floor() as i64
                    } else {
                        0
                    };
                    for rj in -max_rj..=max_rj {
                        let y = center_y + rj as f64 * step_y;
                        if y < y_lo || y > y_hi {
                            continue;
                        }
                        let odd_row = rj.abs() % 2 == 1;
                        let i_start = if odd_row { -max_ri - 1 } else { -max_ri };
                        for ri in i_start..=max_ri {
                            let x = center_x
                                + if odd_row {
                                    (ri as f64 + 0.5) * step_x
                                } else {
                                    ri as f64 * step_x
                                };
                            if x < x_lo || x > x_hi {
                                continue;
                            }
                            if is_near_ring(x, y) {
                                continue;
                            }
                            let s = sampler.sample(geom, x, y);
                            if let Some((z, face)) = s {
                                if !is_near_pinned_anchor(
                                    &pinned_anchors,
                                    x,
                                    y,
                                    z,
                                    ring_spacing,
                                    settings.tip_influence_radius_mm,
                                ) {
                                    push_infill!(x, y, z, face);
                                }
                            }
                            if z_grade_active {
                                if let Some((z, _)) = s {
                                    if z <= lead_band_top_z {
                                        let mx = x + 0.5 * step_x;
                                        let my = y + 0.5 * step_y;
                                        if mx >= x_lo
                                            && mx <= x_hi
                                            && my >= y_lo
                                            && my <= y_hi
                                            && !is_near_ring(mx, my)
                                        {
                                            if let Some((zm, face_m)) =
                                                sampler.sample(geom, mx, my)
                                            {
                                                if zm <= lead_band_top_z
                                                    && !is_near_pinned_anchor(
                                                        &pinned_anchors,
                                                        mx,
                                                        my,
                                                        zm,
                                                        ring_spacing,
                                                        settings.tip_influence_radius_mm,
                                                    )
                                                {
                                                    push_infill!(mx, my, zm, face_m);
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                if z_grade_active && !raw_infill.is_empty() {
                    raw_infill.sort_by(|a, b| {
                        a.2.partial_cmp(&b.2)
                            .unwrap_or(std::cmp::Ordering::Equal)
                            .then_with(|| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal))
                            .then_with(|| a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal))
                    });
                    let mut accepted: Vec<(f64, f64)> = Vec::new();
                    let lead_min_dist_sq =
                        grid_perimeter::PERIMETER_SPACING_FLOOR_MM.max(spacing * 0.68).powi(2);
                    for (px, py, pz, face) in raw_infill {
                        if accepted.len() >= MAX_GRID_CANDIDATES_PER_REGION {
                            break;
                        }
                        let min_dist_sq = if pz <= lead_band_top_z {
                            lead_min_dist_sq
                        } else {
                            let mul = grid_perimeter::z_graded_infill_spacing_multiplier(
                                (pz - min_z) / region_z_span,
                            );
                            (spacing * mul * 0.90).powi(2)
                        };
                        let too_close = accepted.iter().any(|(qx, qy)| {
                            let dx = px - *qx;
                            let dy = py - *qy;
                            dx * dx + dy * dy < min_dist_sq
                        });
                        if too_close {
                            continue;
                        }
                        accepted.push((px, py));
                        state.emit(px, py, pz, face, "grid", 0.0);
                        emitted_infill += 1;
                    }
                }
                if emitted_infill == 0 {
                    let cx = min_x + inset + 0.5 * span_x;
                    let cy = min_y + inset + 0.5 * span_y;
                    let center_exclusion_sq =
                        (ring_spacing * 0.55) * (ring_spacing * 0.55);
                    let near_ring = ring_points.iter().any(|(rx, ry)| {
                        let dx = cx - *rx;
                        let dy = cy - *ry;
                        dx * dx + dy * dy <= center_exclusion_sq
                    });
                    if !near_ring {
                        if let Some((z, face)) = sampler.sample(geom, cx, cy) {
                            if !is_near_pinned_anchor(
                                &pinned_anchors,
                                cx,
                                cy,
                                z,
                                ring_spacing,
                                settings.tip_influence_radius_mm,
                            ) {
                                state.emit(cx, cy, z, face, "grid", 0.0);
                            }
                        }
                    }
                }
            }
        } else if !centerline_used {
            let mut lattice: Vec<(f64, f64, f64)> = Vec::new();
            if !is_sliver && width.min(height) >= spacing {
                let count_i = nx.max(0.0) as i64;
                let count_j = ny.max(0.0) as i64;
                let mut i = 0i64;
                while i <= count_i {
                    let x = min_x + inset + i as f64 * spacing_x;
                    let mut j = 0i64;
                    while j <= count_j {
                        let y = min_y + inset + j as f64 * spacing_y;
                        if let Some((z, face_index)) = sampler.sample(geom, x, y) {
                            if !is_near_pinned_anchor(
                                &pinned_anchors,
                                x,
                                y,
                                z,
                                ring_spacing,
                                settings.tip_influence_radius_mm,
                            ) {
                                lattice.push((x, y, z));
                                state.emit(x, y, z, face_index, "grid", 0.0);
                            }
                        }
                        j += stride as i64;
                    }
                    i += stride as i64;
                }
            }
            let boundary_indices: Vec<usize> = if !eroded.is_empty() {
                eroded
            } else {
                (0..voxels.count).collect()
            };
            let boundary = build_boundary_points(voxels, &boundary_indices, ring_spacing, min_z);
            let ring_coverage_sq = (ring_spacing * 0.5) * (ring_spacing * 0.5);
            for (bx, by, _) in boundary {
                let covered = lattice.iter().any(|(px, py, _)| {
                    let dx = bx - *px;
                    let dy = by - *py;
                    dx * dx + dy * dy <= ring_coverage_sq
                });
                if covered {
                    continue;
                }
                let Some((sampled_z, sampled_face)) = sampler.sample(geom, bx, by) else {
                    continue;
                };
                if is_near_pinned_anchor(
                    &pinned_anchors,
                    bx,
                    by,
                    sampled_z,
                    ring_spacing,
                    settings.tip_influence_radius_mm,
                ) {
                    continue;
                }
                state.emit(bx, by, sampled_z, sampled_face, "fill", 0.0);
            }
        }
        if birth_zone_active {
            let mut contour_pool = if !birth_contour_pixels.is_empty() {
                let mut combined = birth_contour_pixels;
                combined.extend(birth_contour_fallback);
                combined
            } else {
                birth_contour_fallback
            };
            if !contour_pool.is_empty() {
                let mut c_min_x = f64::INFINITY;
                let mut c_max_x = f64::NEG_INFINITY;
                let mut c_min_y = f64::INFINITY;
                let mut c_max_y = f64::NEG_INFINITY;
                for p in &contour_pool {
                    c_min_x = c_min_x.min(p.x);
                    c_max_x = c_max_x.max(p.x);
                    c_min_y = c_min_y.min(p.y);
                    c_max_y = c_max_y.max(p.y);
                }
                let sort_by_y = (c_max_y - c_min_y) >= (c_max_x - c_min_x);
                contour_pool.sort_by(|a, b| {
                    a.z.partial_cmp(&b.z)
                        .unwrap_or(std::cmp::Ordering::Equal)
                        .then_with(|| {
                            if sort_by_y {
                                a.y.partial_cmp(&b.y)
                                    .unwrap_or(std::cmp::Ordering::Equal)
                                    .then_with(|| a.x.partial_cmp(&b.x).unwrap_or(std::cmp::Ordering::Equal))
                            } else {
                                a.x.partial_cmp(&b.x)
                                    .unwrap_or(std::cmp::Ordering::Equal)
                                    .then_with(|| a.y.partial_cmp(&b.y).unwrap_or(std::cmp::Ordering::Equal))
                            }
                        })
                });
                let min_dist = if is_bottom_root {
                    0.95_f64.max(0.45 * spacing)
                } else {
                    1.15_f64.max(0.55 * spacing)
                };
                let min_dist_sq = min_dist * min_dist;
                let max_contour = if is_bottom_root { 12usize } else { 8usize };
                let mut contour_emitted = 0usize;
                for p in contour_pool {
                    if contour_emitted >= max_contour {
                        break;
                    }
                    let covered = state.region_emitted_xy.iter().any(|(ex, ey)| {
                        let dx = p.x - *ex;
                        let dy = p.y - *ey;
                        dx * dx + dy * dy < min_dist_sq
                    });
                    if covered {
                        continue;
                    }
                    let Some((z, face_index)) = sampler.sample(geom, p.x, p.y) else { continue };
                    if is_near_pinned_anchor(
                        &pinned_anchors,
                        p.x,
                        p.y,
                        z,
                        ring_spacing,
                        settings.tip_influence_radius_mm,
                    ) {
                        continue;
                    }
                    state.emit(p.x, p.y, z, face_index, "fill", 0.0);
                    contour_emitted += 1;
                }
            }
        }
        if *state.emitted_for_region == 0 {
            let (fallback_z, fallback_face) = sampler
                .sample(geom, island.contact.x, island.contact.y)
                .unwrap_or((island.contact.z, None));
            if !is_near_pinned_anchor(
                &pinned_anchors,
                island.contact.x,
                island.contact.y,
                fallback_z,
                ring_spacing,
                settings.tip_influence_radius_mm,
            ) {
                let x = island.contact.x;
                let y = island.contact.y;
                let state_anchor_top = state.anchor_band_top;
                if fallback_z <= state_anchor_top {
                    state.emit(x, y, fallback_z, fallback_face, "fill", 0.0);
                }
            }
        }
    }
    CandidateGenerationResultDto {
        candidates,
        claimed_micro_ids: claimed,
    }
}
