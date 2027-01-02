//! Native candidate-sampling kernels.
//!
//! First slice: port of `deduplicateCandidates`
//! (`src/supports/autoSupport/candidateGeneration.ts`).

use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

use super::geometry;
use super::protocol::Vec3;
use crate::coverage;
use crate::PreparedGeometry;

const TIP_COVERAGE_RADIUS_MM: f64 = 3.0;
const SUPPORT_RESTSTACK_DELTA_MM: f64 = 5.0;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CandidateDedupDto {
    pub id: String,
    pub tip_pos: Vec3,
    pub tip_normal: Vec3,
    #[serde(default)]
    pub surface_normal: Option<Vec3>,
    #[serde(default)]
    pub synthesis_regime: Option<String>,
    pub source: String,
    #[serde(default)]
    pub grid_point: bool,
    #[serde(default)]
    pub is_start: bool,
    #[serde(default)]
    pub is_detached: bool,
    #[serde(default)]
    pub near_base: bool,
    pub priority: f64,
    pub island_area_mm2: f64,
    #[serde(default)]
    pub peak_area_mm2: Option<f64>,
    #[serde(default)]
    pub tip_diameter_mm: Option<f64>,
    #[serde(default)]
    pub backs_overhang_region: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CandidateDedupSettingsDto {
    pub base_radius_mm: f64,
    pub crowd_radius_xy_mm: f64,
    pub crowd_radius_z_mm: f64,
    #[serde(default)]
    pub support_all_islands: bool,
    #[serde(default)]
    pub support_all_minima_islands: bool,
    #[serde(default)]
    pub small_island_tip_diameter_mm: Option<f64>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CandidateDedupUpdateDto {
    pub backs_overhang_region: bool,
    pub peak_area_mm2: f64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CandidateDedupResultDto {
    pub retained_ids: Vec<String>,
    pub updates: HashMap<String, CandidateDedupUpdateDto>,
}

struct CandidateState {
    dto: CandidateDedupDto,
    original_backs: bool,
    original_peak: Option<f64>,
}

fn js_round_index(value: f64) -> i64 {
    (value + 0.5).floor() as i64
}

fn influence_radius_mm(diff_z_mm: f64) -> f64 {
    let z = diff_z_mm.max(0.0);
    const KNOTS: [(f64, f64); 4] = [(0.0, 3.0), (3.9, 4.0), (15.0, 5.0), (40.0, 6.0)];
    if z <= KNOTS[0].0 {
        return KNOTS[0].1;
    }
    for i in 1..KNOTS.len() {
        let (z0, r0) = KNOTS[i - 1];
        let (z1, r1) = KNOTS[i];
        if z <= z1 {
            return r0 + ((r1 - r0) * (z - z0)) / (z1 - z0);
        }
    }
    KNOTS[KNOTS.len() - 1].1
}

fn normalize(v: Vec3) -> (Vec3, bool) {
    let len_sq = v.x * v.x + v.y * v.y + v.z * v.z;
    if !len_sq.is_finite() || len_sq <= 1e-12 {
        return (v, false);
    }
    let inv = 1.0 / len_sq.sqrt();
    (Vec3::new(v.x * inv, v.y * inv, v.z * inv), true)
}

pub(crate) fn has_solid_surface_bridge(
    geom: Option<&PreparedGeometry>,
    a: Vec3,
    b: Vec3,
    a_normal: Vec3,
    b_normal: Vec3,
) -> bool {
    let Some(geom) = geom else {
        return true;
    };
    let (na, has_a) = normalize(a_normal);
    let (nb, has_b) = normalize(b_normal);
    if has_a && has_b && na.dot(nb) < -0.20 {
        return false;
    }
    coverage::has_solid_surface_bridge_at(geom, [a.x, a.y, a.z], [b.x, b.y, b.z])
}

pub(crate) fn deduplicate_candidates(
    geom: Option<&PreparedGeometry>,
    candidates: &[CandidateDedupDto],
    settings: &CandidateDedupSettingsDto,
) -> CandidateDedupResultDto {
    if candidates.len() <= 1 {
        return CandidateDedupResultDto {
            retained_ids: candidates.iter().map(|c| c.id.clone()).collect(),
            updates: HashMap::new(),
        };
    }
    let mut states: Vec<CandidateState> = candidates
        .iter()
        .map(|dto| CandidateState {
            original_backs: dto.backs_overhang_region,
            original_peak: dto.peak_area_mm2,
            dto: dto.clone(),
        })
        .collect();
    let mut sorted_indices: Vec<usize> = (0..states.len()).collect();
    sorted_indices.sort_by(|&a, &b| {
        states[b]
            .dto
            .priority
            .partial_cmp(&states[a].dto.priority)
            .unwrap_or(Ordering::Equal)
    });
    let base_radius = settings.base_radius_mm;
    if base_radius <= 0.0 {
        return CandidateDedupResultDto {
            retained_ids: sorted_indices
                .iter()
                .map(|&i| states[i].dto.id.clone())
                .collect(),
            updates: HashMap::new(),
        };
    }
    let policy = settings;
    let crowd_xy_sq = policy.crowd_radius_xy_mm * policy.crowd_radius_xy_mm;
    let crowd_z = policy.crowd_radius_z_mm;
    let max_gate = (base_radius.max(0.6) + (6.0 - TIP_COVERAGE_RADIUS_MM))
        .max(policy.crowd_radius_xy_mm);
    let cell_size = base_radius.max(0.1);
    let cell_range = ((max_gate / cell_size).ceil() as i64).max(1);
    let pair_radius = base_radius.max(0.6);
    let pair_radius_sq = pair_radius * pair_radius;
    let base_radius_sq = base_radius * base_radius;
    let small_tip_diameter = policy.small_island_tip_diameter_mm.unwrap_or(0.0);

    let is_policy_protected = |c: &CandidateDedupDto| -> bool {
        policy.support_all_islands
            || (policy.support_all_minima_islands
                && (c.source == "minima" || c.source == "intersection"))
    };
    let normal_of = |c: &CandidateDedupDto| -> Vec3 { c.surface_normal.unwrap_or(c.tip_normal) };
    let abs_nz = |c: &CandidateDedupDto| -> f64 {
        let raw = c.surface_normal.unwrap_or(c.tip_normal);
        if c.synthesis_regime.as_deref() == Some("edge-bisector") {
            raw.z.abs()
        } else {
            raw.z.abs().max(c.tip_normal.z.abs())
        }
    };
    let mut retained: Vec<usize> = Vec::new();
    let mut suppressed: HashSet<usize> = HashSet::new();
    let mut grid: HashMap<(i64, i64), Vec<usize>> = HashMap::new();
    let mut floor_cache: HashMap<usize, Option<f64>> = HashMap::new();

    let floor_below_z = |geom: Option<&PreparedGeometry>,
                         states: &[CandidateState],
                         index: usize,
                         cache: &mut HashMap<usize, Option<f64>>|
     -> Option<f64> {
        if let Some(cached) = cache.get(&index) {
            return *cached;
        }
        let geom = geom?;
        let high = &states[index].dto;
        let origin = Vec3::new(high.tip_pos.x, high.tip_pos.y, high.tip_pos.z - 0.05);
        let hit = geometry::ray_first_hit_point(
            geom,
            origin,
            Vec3::new(0.0, 0.0, -1.0),
            0.0,
            SUPPORT_RESTSTACK_DELTA_MM + 0.05,
        );
        let floor_z = hit.map(|point| point.z);
        cache.insert(index, floor_z);
        floor_z
    };

    for &ci in &sorted_indices {
        let cx = js_round_index(states[ci].dto.tip_pos.x / cell_size);
        let cy = js_round_index(states[ci].dto.tip_pos.y / cell_size);
        let mut duplicate = false;
        let mut pending_evictions: Vec<(usize, (i64, i64))> = Vec::new();
        'search: for dx in -cell_range..=cell_range {
            for dy in -cell_range..=cell_range {
                let key = (cx + dx, cy + dy);
                let Some(bucket) = grid.get(&key) else {
                    continue;
                };
                for bi in (0..bucket.len()).rev() {
                    let ri = bucket[bi];
                    let c = &states[ci].dto;
                    let r = &states[ri].dto;
                    let ddx = c.tip_pos.x - r.tip_pos.x;
                    let ddy = c.tip_pos.y - r.tip_pos.y;
                    let dz = (c.tip_pos.z - r.tip_pos.z).abs();
                    if c.is_start {
                        let xy = ddx.hypot(ddy);
                        if xy <= 0.18 && dz <= 0.08 && r.tip_pos.z <= c.tip_pos.z + 0.05 {
                            duplicate = true;
                            break 'search;
                        }
                        continue;
                    }
                    if r.is_start {
                        continue;
                    }
                    let xy_sq = ddx * ddx + ddy * ddy;
                    let r_discrete_c_overhang =
                        r.source != "overhang" && !r.grid_point && c.source == "overhang";
                    let c_discrete_r_overhang =
                        c.source != "overhang" && !c.grid_point && r.source == "overhang";
                    if r_discrete_c_overhang || c_discrete_r_overhang {
                        let ddz = c.tip_pos.z - r.tip_pos.z;
                        if xy_sq + ddz * ddz <= pair_radius_sq {
                            if r_discrete_c_overhang {
                                let bridge = dz <= 0.25
                                    && (xy_sq <= 0.25 * 0.25
                                        || has_solid_surface_bridge(
                                            geom,
                                            c.tip_pos,
                                            r.tip_pos,
                                            normal_of(c),
                                            normal_of(r),
                                        ));
                                if bridge {
                                    let c_area = c.island_area_mm2;
                                    let prior_peak = states[ri]
                                        .dto
                                        .peak_area_mm2
                                        .unwrap_or(states[ri].dto.island_area_mm2);
                                    states[ri].dto.backs_overhang_region = true;
                                    states[ri].dto.peak_area_mm2 = Some(prior_peak.max(c_area));
                                    duplicate = true;
                                    break 'search;
                                }
                                continue;
                            }
                            let bridge = dz <= 0.25
                                && (xy_sq <= 0.25 * 0.25
                                    || has_solid_surface_bridge(
                                        geom,
                                        c.tip_pos,
                                        r.tip_pos,
                                        normal_of(c),
                                        normal_of(r),
                                    ));
                            if bridge {
                                pending_evictions.push((ri, key));
                            }
                        }
                        continue;
                    }
                    let both_shallow_overhang =
                        abs_nz(c) > 0.90 && abs_nz(r) > 0.90;
                    let c_protected = is_policy_protected(c);
                    let eff_base_radius_sq = if c_protected {
                        (0.42
                            * c.tip_diameter_mm
                                .unwrap_or(small_tip_diameter))
                            .powi(2)
                    } else {
                        base_radius_sq
                    };
                    if c.source != "overhang"
                        || r.source != "overhang"
                        || (c.near_base && r.near_base)
                        || both_shallow_overhang
                    {
                        if r.tip_pos.z > c.tip_pos.z + 0.25 {
                            continue;
                        }
                        let ddz = c.tip_pos.z - r.tip_pos.z;
                        if c_protected
                            && r.source == "overhang"
                            && xy_sq + ddz * ddz > eff_base_radius_sq
                        {
                            continue;
                        }
                        if xy_sq + ddz * ddz <= eff_base_radius_sq {
                            if geom.is_some()
                                && (xy_sq > 0.25 * 0.25 || dz > 0.25)
                                && !has_solid_surface_bridge(
                                    geom,
                                    c.tip_pos,
                                    r.tip_pos,
                                    normal_of(c),
                                    normal_of(r),
                                )
                            {
                                continue;
                            }
                            duplicate = true;
                            break 'search;
                        }
                        if geom.is_some()
                            && !policy.support_all_islands
                            && !c_protected
                            && c.source != "overhang"
                            && r.source != "overhang"
                            && !c.is_detached
                            && !r.is_detached
                            && r.tip_pos.z <= c.tip_pos.z + 0.15
                            && xy_sq <= crowd_xy_sq
                            && dz <= crowd_z
                            && has_solid_surface_bridge(
                                geom,
                                c.tip_pos,
                                r.tip_pos,
                                normal_of(c),
                                normal_of(r),
                            )
                        {
                            duplicate = true;
                            break 'search;
                        }
                        continue;
                    }
                    if r.tip_pos.z > c.tip_pos.z + 0.25 {
                        continue;
                    }
                    if dz > SUPPORT_RESTSTACK_DELTA_MM {
                        continue;
                    }
                    let gate = base_radius
                        + (influence_radius_mm(dz) - TIP_COVERAGE_RADIUS_MM).max(0.0);
                    if xy_sq <= gate * gate {
                        if geom.is_some() {
                            if (xy_sq > 0.25 * 0.25 || dz > 0.25)
                                && !has_solid_surface_bridge(
                                    geom,
                                    c.tip_pos,
                                    r.tip_pos,
                                    normal_of(c),
                                    normal_of(r),
                                )
                            {
                                continue;
                            }
                            if dz > 0.5 {
                                let (low, high) = if c.tip_pos.z <= r.tip_pos.z {
                                    (c, r)
                                } else {
                                    (r, c)
                                };
                                let low_raw_z = normal_of(low).z.abs();
                                let high_raw_z = normal_of(high).z.abs();
                                if low_raw_z > 0.99 && high_raw_z > 0.99 && dz > 1.0 {
                                    continue;
                                }
                                let high_index = if c.tip_pos.z <= r.tip_pos.z { ri } else { ci };
                                let floor_z = floor_below_z(geom, &states, high_index, &mut floor_cache);
                                if let Some(fz) = floor_z {
                                    if fz >= low.tip_pos.z - 0.05 {
                                        continue;
                                    }
                                }
                            }
                        }
                        duplicate = true;
                        break 'search;
                    }
                }
            }
        }
        if duplicate {
            continue;
        }
        for (item, key) in pending_evictions {
            let item_overhang = states[item].dto.source == "overhang";
            let item_peak = states[item]
                .dto
                .peak_area_mm2
                .unwrap_or(states[item].dto.island_area_mm2);
            if item_overhang {
                states[ci].dto.backs_overhang_region = true;
                let c_peak = states[ci]
                    .dto
                    .peak_area_mm2
                    .unwrap_or(states[ci].dto.island_area_mm2);
                states[ci].dto.peak_area_mm2 = Some(c_peak.max(item_peak));
            }
            suppressed.insert(item);
            if let Some(bucket) = grid.get_mut(&key) {
                if let Some(pos) = bucket.iter().position(|&entry| entry == item) {
                    bucket.remove(pos);
                }
            }
        }
        retained.push(ci);
        grid.entry((cx, cy)).or_default().push(ci);
    }
    let retained = if suppressed.is_empty() {
        retained
    } else {
        retained
            .into_iter()
            .filter(|index| !suppressed.contains(index))
            .collect()
    };
    let mut final_retained = retained;
    final_retained.sort_by(|&a, &b| {
        states[b]
            .dto
            .priority
            .partial_cmp(&states[a].dto.priority)
            .unwrap_or(Ordering::Equal)
    });
    let mut updates: HashMap<String, CandidateDedupUpdateDto> = HashMap::new();
    for &index in &final_retained {
        let state = &states[index];
        let peak = state
            .dto
            .peak_area_mm2
            .unwrap_or(state.dto.island_area_mm2);
        if state.dto.backs_overhang_region != state.original_backs
            || state.dto.peak_area_mm2 != state.original_peak
        {
            updates.insert(
                state.dto.id.clone(),
                CandidateDedupUpdateDto {
                    backs_overhang_region: state.dto.backs_overhang_region,
                    peak_area_mm2: peak,
                },
            );
        }
    }
    CandidateDedupResultDto {
        retained_ids: final_retained
            .iter()
            .map(|&i| states[i].dto.id.clone())
            .collect(),
        updates,
    }
}

// ---------------------------------------------------------------------------
// generateCandidates / candidatesFromIsland / standoff port
// ---------------------------------------------------------------------------

const SMALL_ISLAND_TIP_AREA_MM2: f64 = 0.15;
const ISLAND_SUB_HEAD_MM: f64 = 0.5;
const ISLAND_TWO_POINT_MIN_MM: f64 = 1.5;
const ISLAND_TWO_POINT_MAX_MM: f64 = 6.0;
const ISLAND_TWO_POINT_MAX_WIDTH_MM: f64 = 2.5;
const OVERHANG_GRID_MIN_SPAN_MM: f64 = 4.0;
const BASE_OVERHANG_WINDOW_DEFAULT_MM: f64 = 3.0;
const FLAT_OVERHANG_BRIDGE_RADIUS_MM: f64 = 1.6;

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CandidateFootprintDto {
    #[serde(default)]
    pub count: usize,
    #[serde(default)]
    pub xy: Vec<f32>,
    #[serde(default)]
    pub z: Option<Vec<f32>>,
    #[serde(default)]
    pub xy_base64: Option<String>,
    #[serde(default)]
    pub z_base64: Option<String>,
}

fn decode_base64(input: &str) -> Option<Vec<u8>> {
    fn value(byte: u8) -> Option<u8> {
        match byte {
            b'A'..=b'Z' => Some(byte - b'A'),
            b'a'..=b'z' => Some(byte - b'a' + 26),
            b'0'..=b'9' => Some(byte - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }
    let bytes: Vec<u8> = input
        .bytes()
        .filter(|byte| !byte.is_ascii_whitespace())
        .collect();
    if bytes.is_empty() {
        return Some(Vec::new());
    }
    if bytes.len() % 4 != 0 {
        return None;
    }
    let mut out = Vec::with_capacity((bytes.len() / 4) * 3);
    for chunk in bytes.chunks_exact(4) {
        let c0 = value(chunk[0])?;
        let c1 = value(chunk[1])?;
        let pad2 = chunk[2] == b'=';
        let pad3 = chunk[3] == b'=';
        if pad2 && !pad3 {
            return None;
        }
        let c2 = if pad2 { 0 } else { value(chunk[2])? };
        let c3 = if pad3 { 0 } else { value(chunk[3])? };
        out.push((c0 << 2) | (c1 >> 4));
        if !pad2 {
            out.push((c1 << 4) | (c2 >> 2));
        }
        if !pad3 {
            out.push((c2 << 6) | c3);
        }
    }
    Some(out)
}

fn decode_f32_base64(input: &str) -> Option<Vec<f32>> {
    let bytes = decode_base64(input)?;
    if bytes.len() % 4 != 0 {
        return None;
    }
    Some(
        bytes
            .chunks_exact(4)
            .map(|chunk| f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]))
            .collect(),
    )
}

impl CandidateFootprintDto {
    pub(crate) fn decode_base64_payload(&mut self) -> bool {
        if self.xy.is_empty() {
            if let Some(encoded) = self.xy_base64.take() {
                match decode_f32_base64(&encoded) {
                    Some(values) => self.xy = values,
                    None => return false,
                }
            }
        }
        if self.z.is_none() {
            if let Some(encoded) = self.z_base64.take() {
                match decode_f32_base64(&encoded) {
                    Some(values) => self.z = Some(values),
                    None => return false,
                }
            }
        }
        true
    }
}

impl CandidateFootprintDto {
    pub(crate) fn x(&self, index: usize) -> f64 {
        self.xy.get(index * 2).copied().unwrap_or(0.0) as f64
    }

    pub(crate) fn y(&self, index: usize) -> f64 {
        self.xy.get(index * 2 + 1).copied().unwrap_or(0.0) as f64
    }

    pub(crate) fn z(&self, index: usize, fallback: f64) -> f64 {
        self.z
            .as_ref()
            .and_then(|z| z.get(index))
            .map(|value| *value as f64)
            .unwrap_or(fallback)
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CandidateIslandDto {
    pub id: String,
    pub source: String,
    pub contact: Vec3,
    pub base_z: f64,
    #[serde(default)]
    pub interior: Option<bool>,
    #[serde(default)]
    pub start_island: bool,
    #[serde(default)]
    pub area_mm2: Option<f64>,
    #[serde(default)]
    pub peak_area_mm2: Option<f64>,
    #[serde(default)]
    pub is_detached: bool,
    #[serde(default)]
    pub overhang_angle_deg: Option<f64>,
    #[serde(default)]
    pub max_z: Option<f64>,
    #[serde(default)]
    pub steep_flat: bool,
    #[serde(default)]
    pub surface_normal: Option<Vec3>,
    #[serde(default)]
    pub layer_span: Option<[f64; 2]>,
    #[serde(default)]
    pub triangle_ids: Option<Vec<u32>>,
    #[serde(default)]
    pub perimeter_loops: Option<Vec<Vec<[f64; 3]>>>,
    #[serde(default)]
    pub contact_voxels: Option<CandidateFootprintDto>,
    #[serde(default)]
    pub max_cantilever_standoff_mm: Option<f64>,
    #[serde(default)]
    pub core_backed_fraction: Option<f64>,
    #[serde(default)]
    pub prominence_mm: Option<f64>,
    #[serde(default)]
    pub class: Option<String>,
    #[serde(default)]
    pub matched_with: Option<String>,
    #[serde(default)]
    pub sub_apexes: Option<Vec<Vec3>>,
    #[serde(default)]
    pub covered_by_overhang_id: Option<String>,
    #[serde(default)]
    pub persistence_mm: Option<f64>,
    #[serde(default)]
    pub basin_area_mm2: Option<f64>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CandidateGenerationSettingsDto {
    pub min_island_area_mm2: f64,
    pub grid_area_threshold_mm2: f64,
    pub prioritize_intersection: bool,
    pub support_all_islands: bool,
    pub support_all_minima_islands: bool,
    pub suppress_trivial_overhang_ledges: bool,
    pub s_overhang: f64,
    pub min_prominence_mm: f64,
    pub crowd_radius_xy_mm: f64,
    pub crowd_radius_z_mm: f64,
    pub layer_height_mm: f64,
    pub resin_modulus_mpa: f64,
    pub small_island_tip_diameter_mm: f64,
    #[serde(default)]
    pub model_min_z: f64,
    #[serde(default)]
    pub base_window_mm: Option<f64>,
    #[serde(default)]
    pub micro_attractors: Vec<CandidateIslandDto>,
    #[serde(default)]
    pub claimed_micro_ids: Vec<String>,
    #[serde(default)]
    pub blocked_triangle_indices: Vec<u32>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeneratedCandidateDto {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub island_id: Option<String>,
    pub tip_pos: Vec3,
    pub tip_normal: Vec3,
    pub model_id: String,
    pub source: String,
    pub island_area_mm2: f64,
    pub z_height: f64,
    pub priority: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tip_diameter_mm: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub interior: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_start: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prominence_mm: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub covered_by_overhang_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backs_overhang_region: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub peak_area_mm2: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unmerged_span_mm: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_detached: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub snapped_micro_island_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub surface_normal: Option<Vec3>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub grid_point: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pre_resolved: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub synthesis_regime: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub near_base: Option<bool>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CandidateGenerationResultDto {
    pub candidates: Vec<GeneratedCandidateDto>,
    pub claimed_micro_ids: Vec<String>,
}

impl CandidateIslandDto {
    fn class_is(&self, value: &str) -> bool {
        self.class.as_deref() == Some(value)
    }

    fn is_intersection(&self) -> bool {
        self.class_is("intersection")
    }

    fn is_policy_protected(&self, settings: &CandidateGenerationSettingsDto) -> bool {
        settings.support_all_islands
            || (settings.support_all_minima_islands
                && (self.source == "minima" || self.is_intersection()))
    }
}

pub(crate) fn max_self_supporting_ledge_mm(angle_deg: f64, settings: &CandidateGenerationSettingsDto) -> f64 {
    if !settings.suppress_trivial_overhang_ledges || settings.support_all_islands {
        return 0.0;
    }
    let s_eff = if settings.s_overhang.is_finite() {
        settings.s_overhang.clamp(0.0, 1.0)
    } else {
        0.5
    };
    let h = if settings.layer_height_mm.is_finite() && settings.layer_height_mm > 0.0 {
        settings.layer_height_mm
    } else {
        0.05
    };
    let e = if settings.resin_modulus_mpa.is_finite() && settings.resin_modulus_mpa > 0.0 {
        settings.resin_modulus_mpa
    } else {
        850.0
    };
    let clamped_angle = if angle_deg.is_finite() {
        angle_deg.clamp(0.0, 89.0)
    } else {
        0.0
    };
    let base_cap = (0.58
        * (h / 0.05).powf(0.75)
        * (e / 850.0).powf(0.25)
        + 1.05 * (clamped_angle * std::f64::consts::PI / 180.0).tan())
    .min(1.20);
    (1.0 - s_eff).powf(1.15) * base_cap
}

fn deep_check(geom: &PreparedGeometry, x: f64, y: f64, z: f64) -> (bool, f64) {
    let value = geometry::exact_signed_distance_at(geom, Vec3::new(x, y, z), 4.0);
    (value <= -0.25, value)
}

pub(crate) fn measure_candidate_standoff_mm(
    pt: Vec3,
    normal: Vec3,
    geom: &PreparedGeometry,
    layer_height_mm: f64,
) -> f64 {
    const PROBES: [f64; 5] = [0.25, 0.50, 0.75, 1.00, 1.25];
    const AZIMUTH_8: [(f64, f64); 8] = [
        (1.0, 0.0),
        (std::f64::consts::FRAC_1_SQRT_2, std::f64::consts::FRAC_1_SQRT_2),
        (0.0, 1.0),
        (-std::f64::consts::FRAC_1_SQRT_2, std::f64::consts::FRAC_1_SQRT_2),
        (-1.0, 0.0),
        (-std::f64::consts::FRAC_1_SQRT_2, -std::f64::consts::FRAC_1_SQRT_2),
        (0.0, -1.0),
        (std::f64::consts::FRAC_1_SQRT_2, -std::f64::consts::FRAC_1_SQRT_2),
    ];
    let eff_layer_h = if layer_height_mm > 0.0 { layer_height_mm } else { 0.05 };
    let z_near = pt.z - (2.0 * eff_layer_h).max(0.10);
    let z_mid = pt.z - 0.75;
    let z_deep = pt.z - 1.40;
    let z_bridge = pt.z + 0.06;
    let local_n = geometry::nearest_surface_normal(geom, pt).unwrap_or(normal);
    let h_mag = local_n.x.hypot(local_n.y);
    let dirs: Vec<(f64, f64)> = if h_mag >= 0.05 {
        vec![(-local_n.x / h_mag, -local_n.y / h_mag)]
    } else {
        AZIMUTH_8.to_vec()
    };
    for s in PROBES {
        let mut best = f64::INFINITY;
        for &(ux, uy) in &dirs {
            let px = pt.x + s * ux;
            let py = pt.y + s * uy;
            let (near_pass, near_val) = deep_check(geom, px, py, z_near);
            if !near_pass {
                continue;
            }
            let (mid_pass, mid_val) = deep_check(geom, px, py, z_mid);
            if !mid_pass {
                continue;
            }
            let (deep_pass, deep_val) = deep_check(geom, px, py, z_deep);
            if !deep_pass {
                continue;
            }
            let bridge_x = pt.x + 0.5 * s * ux;
            let bridge_y = pt.y + 0.5 * s * uy;
            let bridge_value = geometry::exact_signed_distance_at(
                geom,
                Vec3::new(bridge_x, bridge_y, z_bridge),
                4.0,
            );
            if bridge_value <= 0.0 {
                let est = (s + near_val.max(mid_val).max(deep_val)).max(0.0);
                if est < best {
                    best = est;
                }
            }
        }
        if best.is_finite() {
            return best;
        }
    }
    f64::INFINITY
}

fn measure_island_max_standoff_mm(
    island: &CandidateIslandDto,
    geom: &PreparedGeometry,
    layer_height_mm: f64,
) -> f64 {
    let normal = island.surface_normal.unwrap_or(Vec3::new(0.0, 0.0, -1.0));
    let mut max_standoff =
        measure_candidate_standoff_mm(island.contact, normal, geom, layer_height_mm);
    if !max_standoff.is_finite() {
        return f64::INFINITY;
    }
    if let Some(vox) = &island.contact_voxels {
        if vox.count > 0 {
            let stride = ((vox.count as f64 / 16.0).ceil() as usize).max(1);
            let mut i = 0usize;
            while i < vox.count {
                let pt = Vec3::new(vox.x(i), vox.y(i), vox.z(i, island.base_z));
                let s = measure_candidate_standoff_mm(pt, normal, geom, layer_height_mm);
                if !s.is_finite() {
                    return f64::INFINITY;
                }
                if s > max_standoff {
                    max_standoff = s;
                }
                i += stride;
            }
        }
    }
    max_standoff
}

fn island_angle_deg(island: &CandidateIslandDto) -> f64 {
    if let Some(angle) = island.overhang_angle_deg {
        return angle;
    }
    if let Some(n) = island.surface_normal {
        let len = n.x.hypot(n.y).hypot(n.z);
        return if len > 1e-6 {
            (n.z.abs().min(1.0).acos() * 180.0) / std::f64::consts::PI
        } else {
            0.0
        };
    }
    0.0
}

fn is_trivial_wall_backed_overhang_ledge(
    island: &CandidateIslandDto,
    settings: &CandidateGenerationSettingsDto,
    geom: Option<&PreparedGeometry>,
) -> bool {
    if settings.support_all_islands || !settings.suppress_trivial_overhang_ledges {
        return false;
    }
    let eligible_source = island.source == "overhang"
        || (island.source == "voxel" && !island.is_intersection());
    if !eligible_source || island.is_detached || island.start_island || island.steep_flat {
        return false;
    }
    let prom = island.prominence_mm.unwrap_or(0.0);
    if prom >= 0.22_f64.max(settings.min_prominence_mm) {
        return false;
    }
    let w_ledge = max_self_supporting_ledge_mm(island_angle_deg(island), settings);
    if !(w_ledge > 0.0) {
        return false;
    }
    if let (Some(max_standoff), Some(core_backed)) =
        (island.max_cantilever_standoff_mm, island.core_backed_fraction)
    {
        if max_standoff.is_finite() {
            return max_standoff <= w_ledge && core_backed >= 0.85;
        }
    }
    let Some(geom) = geom else {
        return false;
    };
    measure_island_max_standoff_mm(island, geom, settings.layer_height_mm) <= w_ledge
}

fn candidate_from_island(
    island: &CandidateIslandDto,
    settings: &CandidateGenerationSettingsDto,
) -> GeneratedCandidateDto {
    let area = island
        .area_mm2
        .unwrap_or(if island.source == "minima" { 0.05 } else { 0.0 });
    let source = if island.is_intersection() {
        "intersection"
    } else {
        island.source.as_str()
    };
    let eff_layer_h = if settings.layer_height_mm > 0.0 {
        settings.layer_height_mm
    } else {
        0.05
    };
    let unmerged_span = island
        .layer_span
        .map(|span| ((span[1] - span[0] + 1.0) * eff_layer_h).max(0.0));
    let backs = island.source == "overhang" || island.covered_by_overhang_id.is_some();
    let is_start = island.start_island || (island.source == "voxel" && island.is_detached);
    let is_detached = island.is_detached || island.start_island;
    GeneratedCandidateDto {
        id: island.id.clone(),
        island_id: Some(island.id.clone()),
        tip_pos: island.contact,
        tip_normal: Vec3::new(0.0, 0.0, -1.0),
        model_id: String::new(),
        source: source.to_string(),
        island_area_mm2: area,
        z_height: island.base_z,
        priority: 0.0,
        tip_diameter_mm: if area < SMALL_ISLAND_TIP_AREA_MM2 {
            Some(settings.small_island_tip_diameter_mm)
        } else {
            None
        },
        interior: island.interior,
        is_start: if is_start { Some(true) } else { None },
        prominence_mm: island.prominence_mm,
        covered_by_overhang_id: island.covered_by_overhang_id.clone(),
        backs_overhang_region: if backs { Some(true) } else { None },
        peak_area_mm2: island.peak_area_mm2,
        unmerged_span_mm: unmerged_span,
        is_detached: if is_detached { Some(true) } else { None },
        snapped_micro_island_id: None,
        surface_normal: None,
        grid_point: None,
        pre_resolved: None,
        synthesis_regime: None,
        near_base: None,
    }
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
        if x < min_x {
            min_x = x;
        }
        if x > max_x {
            max_x = x;
        }
        if y < min_y {
            min_y = y;
        }
        if y > max_y {
            max_y = y;
        }
    }
    Some((min_x, min_y, max_x, max_y))
}

fn candidates_from_island(
    island: &CandidateIslandDto,
    settings: &CandidateGenerationSettingsDto,
    geom: Option<&PreparedGeometry>,
) -> Vec<GeneratedCandidateDto> {
    let base = candidate_from_island(island, settings);
    let mut out: Vec<GeneratedCandidateDto> = Vec::new();
    let bounds = island.contact_voxels.as_ref().and_then(footprint_bounds);
    if let (Some(vox), Some((min_x, min_y, max_x, max_y))) = (&island.contact_voxels, bounds) {
        let ext_x = max_x - min_x;
        let ext_y = max_y - min_y;
        let major = ext_x.max(ext_y);
        let minor = ext_x.min(ext_y);
        if vox.count == 0 {
            out.push(base.clone());
        } else if major <= ISLAND_SUB_HEAD_MM {
            if island.is_intersection() {
                out.push(base.clone());
            } else {
                let mut c = base.clone();
                c.tip_pos = Vec3::new((min_x + max_x) / 2.0, (min_y + max_y) / 2.0, island.contact.z);
                out.push(c);
            }
        } else if major >= ISLAND_TWO_POINT_MIN_MM
            && major < ISLAND_TWO_POINT_MAX_MM
            && minor < ISLAND_TWO_POINT_MAX_WIDTH_MM
        {
            let along_x = ext_x >= ext_y;
            let lo = if along_x { min_x } else { min_y };
            let span = if along_x { ext_x } else { ext_y };
            let fixed = if along_x {
                (min_y + max_y) / 2.0
            } else {
                (min_x + max_x) / 2.0
            };
            let half_area = base.island_area_mm2 / 2.0;
            let pair_tip = if half_area < SMALL_ISLAND_TIP_AREA_MM2 {
                Some(settings.small_island_tip_diameter_mm)
            } else {
                None
            };
            if island.is_intersection() {
                let along_contact = if along_x { island.contact.x } else { island.contact.y };
                let t = if along_contact - lo <= 0.5 * span { 0.75 } else { 0.25 };
                let along = lo + span * t;
                let mut a = base.clone();
                a.id = format!("{}-a", island.id);
                a.island_area_mm2 = half_area;
                a.tip_diameter_mm = pair_tip;
                let mut b = base.clone();
                b.id = format!("{}-b", island.id);
                b.tip_pos = if along_x {
                    Vec3::new(along, fixed, island.contact.z)
                } else {
                    Vec3::new(fixed, along, island.contact.z)
                };
                b.island_area_mm2 = half_area;
                b.tip_diameter_mm = pair_tip;
                out.push(a);
                out.push(b);
            } else {
                for (i, t) in [0.25_f64, 0.75_f64].into_iter().enumerate() {
                    let along = lo + span * t;
                    let mut c = base.clone();
                    c.id = format!("{}-{}", island.id, if i == 0 { "a" } else { "b" });
                    c.tip_pos = if along_x {
                        Vec3::new(along, fixed, island.contact.z)
                    } else {
                        Vec3::new(fixed, along, island.contact.z)
                    };
                    c.island_area_mm2 = half_area;
                    c.tip_diameter_mm = pair_tip;
                    out.push(c);
                }
            }
        } else {
            out.push(base.clone());
        }
    } else {
        out.push(base.clone());
    }

    if out.len() > 1
        && geom.is_some()
        && !settings.support_all_islands
        && settings.suppress_trivial_overhang_ledges
        && !island.is_detached
        && !island.start_island
        && (island.source == "overhang"
            || (island.source == "voxel" && !island.is_intersection()))
    {
        let geom = geom.expect("checked");
        let w_ledge = max_self_supporting_ledge_mm(island.overhang_angle_deg.unwrap_or(0.0), settings);
        if w_ledge > 0.0 {
            out.retain(|c| {
                measure_candidate_standoff_mm(
                    c.tip_pos,
                    c.tip_normal,
                    geom,
                    settings.layer_height_mm,
                ) > w_ledge
            });
        }
    }

    if let Some(sub_apexes) = island.sub_apexes.as_ref().filter(|list| !list.is_empty()) {
        let mut accepted: Vec<Vec3> = out.iter().map(|c| c.tip_pos).collect();
        let protected = island.is_policy_protected(settings);
        let protected_sub_sq = (0.42 * settings.small_island_tip_diameter_mm).powi(2);
        let use_ellipsoid = !settings.support_all_islands && !protected;
        let crowd_xy_sq = settings.crowd_radius_xy_mm * settings.crowd_radius_xy_mm;
        let crowd_z = settings.crowd_radius_z_mm;
        let mut sub_idx = 0usize;
        for ap in sub_apexes {
            if !ap.x.is_finite() || !ap.y.is_finite() || !ap.z.is_finite() {
                continue;
            }
            let mut too_close = false;
            for prev in &accepted {
                let dx = ap.x - prev.x;
                let dy = ap.y - prev.y;
                let dz = ap.z - prev.z;
                let xy_sq = dx * dx + dy * dy;
                let d_sq = xy_sq + dz * dz;
                if protected {
                    if d_sq < protected_sub_sq {
                        too_close = true;
                        break;
                    }
                    continue;
                }
                if geom.is_some_and(|g| !has_solid_surface_bridge(Some(g), *ap, *prev, Vec3::zero(), Vec3::zero())) {
                    if d_sq < 0.35 * 0.35 {
                        too_close = true;
                        break;
                    }
                    continue;
                }
                if use_ellipsoid {
                    if xy_sq < crowd_xy_sq && dz.abs() <= crowd_z {
                        too_close = true;
                        break;
                    }
                } else if d_sq < 0.8 * 0.8 {
                    too_close = true;
                    break;
                }
            }
            if too_close {
                continue;
            }
            let mut c = base.clone();
            c.id = format!("{}-sub{}", island.id, sub_idx);
            sub_idx += 1;
            c.tip_pos = *ap;
            c.z_height = ap.z;
            c.tip_diameter_mm = Some(settings.small_island_tip_diameter_mm);
            out.push(c);
            accepted.push(*ap);
        }
    }
    out
}

fn bridge_radius_for_angle_deg(angle: f64) -> f64 {
    let angle = if angle.is_finite() { angle.max(0.0) } else { 0.0 };
    if angle <= 15.0 {
        return FLAT_OVERHANG_BRIDGE_RADIUS_MM;
    }
    if angle < 40.0 {
        let t = (angle - 15.0) / 25.0;
        return FLAT_OVERHANG_BRIDGE_RADIUS_MM
            + t * (3.0 - FLAT_OVERHANG_BRIDGE_RADIUS_MM);
    }
    3.0
}

fn coverage_radius_for_region(island: &CandidateIslandDto) -> f64 {
    let base = TIP_COVERAGE_RADIUS_MM;
    let angle = island.overhang_angle_deg.unwrap_or(0.0);
    let angle_cap = base.min(bridge_radius_for_angle_deg(angle));
    if angle >= 15.0 {
        return angle_cap;
    }
    let area = island.area_mm2.unwrap_or(0.0);
    let area_radius = if area > 0.0 {
        let scale = (50.0 / area.max(50.0)).sqrt();
        base * scale.max(0.85)
    } else {
        base
    };
    angle_cap.min(area_radius)
}

fn should_use_density_grid(
    island: &CandidateIslandDto,
    settings: &CandidateGenerationSettingsDto,
    model_min_z: f64,
    base_window_mm: Option<f64>,
) -> bool {
    if island.source != "overhang" {
        return false;
    }
    let area = island.area_mm2.unwrap_or(0.0);
    if area >= settings.grid_area_threshold_mm2 {
        return true;
    }
    let Some(vox) = island.contact_voxels.as_ref() else {
        return false;
    };
    let Some((min_x, min_y, max_x, max_y)) = footprint_bounds(vox) else {
        return false;
    };
    let major = (max_x - min_x).max(max_y - min_y);
    let base_window = base_window_mm.unwrap_or(BASE_OVERHANG_WINDOW_DEFAULT_MM);
    if !island.interior.unwrap_or(false)
        && !island.steep_flat
        && settings.grid_area_threshold_mm2 <= 25.0
        && (island.contact.z - model_min_z) <= base_window
        && (island.max_z.unwrap_or(island.contact.z) - model_min_z) <= base_window * 1.5
        && vox.count > 1
        && (area >= 2.0 || major >= 2.0)
    {
        return true;
    }
    if !island.interior.unwrap_or(false)
        && !island.steep_flat
        && island.overhang_angle_deg.unwrap_or(0.0) <= 45.0
        && vox.count > 1
        && (area >= 2.5_f64.max(settings.grid_area_threshold_mm2 * 0.5)
            || major
                >= 2.5_f64.max(1.1 * settings.grid_area_threshold_mm2.max(0.0).sqrt()))
    {
        return true;
    }
    let min_span = OVERHANG_GRID_MIN_SPAN_MM.max(
        1.5 * settings.grid_area_threshold_mm2.max(0.0).sqrt(),
    );
    major >= min_span
}

fn find_overhang_backing_point(
    pt: Vec3,
    oh: &CandidateIslandDto,
    max_xy: f64,
    max_dz: f64,
) -> Option<Vec3> {
    let max_xy_sq = max_xy * max_xy;
    let mut best_d2 = f64::INFINITY;
    let mut best_pt: Option<Vec3> = None;
    let c_dx = oh.contact.x - pt.x;
    let c_dy = oh.contact.y - pt.y;
    let c_xy_sq = c_dx * c_dx + c_dy * c_dy;
    let c_dz = pt.z - oh.contact.z;
    if c_xy_sq <= max_xy_sq && oh.contact.z <= pt.z + 0.35 && c_dz <= max_dz {
        best_d2 = c_xy_sq + c_dz * c_dz;
        best_pt = Some(oh.contact);
    }
    if let Some(vox) = &oh.contact_voxels {
        if vox.count > 0 {
            for i in 0..vox.count {
                let vx = vox.x(i);
                let vy = vox.y(i);
                let vz = vox.z(i, oh.base_z);
                let dx = vx - pt.x;
                let dy = vy - pt.y;
                let xy_sq = dx * dx + dy * dy;
                let dz = pt.z - vz;
                if xy_sq <= max_xy_sq && vz <= pt.z + 0.35 && dz <= max_dz {
                    let d2 = xy_sq + dz * dz;
                    if d2 < best_d2 {
                        best_d2 = d2;
                        best_pt = Some(Vec3::new(vx, vy, vz));
                    }
                }
            }
        }
    }
    best_pt
}

fn compute_priority(
    c: &GeneratedCandidateDto,
    max_z: f64,
    max_area: f64,
    prioritise_intersection: bool,
) -> f64 {
    let area_score = (c.island_area_mm2 / max_area.max(0.01)) * 0.6;
    let z_score = (1.0 - c.z_height / max_z.max(1.0)) * 0.3;
    let source_score = if c.source == "intersection" { 0.1 } else { 0.0 };
    let mut priority = area_score + z_score + source_score;
    if prioritise_intersection && c.source == "intersection" {
        priority *= 1.5;
    }
    priority
}

fn is_matched_partner_close(minima: &CandidateIslandDto, voxel: &CandidateIslandDto) -> bool {
    let hit_near = |p: Vec3| {
        (minima.contact.x - p.x).hypot(minima.contact.y - p.y) <= 0.24
            && (minima.contact.z - p.z).abs() <= 0.10
    };
    if hit_near(voxel.contact) {
        return true;
    }
    voxel
        .sub_apexes
        .as_ref()
        .is_some_and(|apexes| apexes.iter().any(|ap| hit_near(*ap)))
}

pub(crate) fn generate_candidates(
    geom: Option<&PreparedGeometry>,
    islands: &[CandidateIslandDto],
    settings: &CandidateGenerationSettingsDto,
) -> CandidateGenerationResultDto {
    if islands.is_empty() {
        return CandidateGenerationResultDto {
            candidates: Vec::new(),
            claimed_micro_ids: settings.claimed_micro_ids.clone(),
        };
    }
    let area_eligible: Vec<&CandidateIslandDto> = islands
        .iter()
        .filter(|island| {
            if !settings.support_all_islands
                && island.source == "voxel"
                && !island.is_intersection()
                && !island.is_detached
                && !island.start_island
                && island.covered_by_overhang_id.is_some()
            {
                return false;
            }
            if is_trivial_wall_backed_overhang_ledge(island, settings, geom) {
                return false;
            }
            if island.source == "minima"
                || island.is_intersection()
                || island.is_detached
                || island.is_policy_protected(settings)
            {
                return true;
            }
            island.area_mm2.unwrap_or(0.0) >= settings.min_island_area_mm2
        })
        .collect();
    let micro_ids: HashSet<&str> = settings
        .micro_attractors
        .iter()
        .map(|m| m.id.as_str())
        .collect();
    let non_micro: Vec<&CandidateIslandDto> = area_eligible
        .iter()
        .copied()
        .filter(|island| !micro_ids.contains(island.id.as_str()))
        .collect();
    let present_voxel: HashMap<&str, &CandidateIslandDto> = non_micro
        .iter()
        .filter(|island| island.source == "voxel")
        .map(|island| (island.id.as_str(), *island))
        .collect();
    let eligible: Vec<&CandidateIslandDto> = non_micro
        .iter()
        .copied()
        .filter(|island| {
            if island.source != "minima" || !island.is_intersection() {
                return true;
            }
            let Some(matched) = island.matched_with.as_deref() else {
                return true;
            };
            let Some(partner) = present_voxel.get(matched) else {
                return true;
            };
            !is_matched_partner_close(island, partner)
        })
        .collect();
    let has_voxel_scan = !present_voxel.is_empty();
    let pruned: Vec<&CandidateIslandDto> = if has_voxel_scan {
        eligible
            .into_iter()
            .filter(|island| {
                !(!island.is_policy_protected(settings)
                    && island.source == "minima"
                    && island.class_is("minimaOnly")
                    && island.persistence_mm.is_some_and(|p| p < 0.25)
                    && island.basin_area_mm2.unwrap_or(0.0) < 0.25)
            })
            .collect()
    } else {
        eligible
    };
    let mut sorted_micros: Vec<&CandidateIslandDto> = settings.micro_attractors.iter().collect();
    sorted_micros.sort_by(|a, b| {
        a.contact
            .z
            .partial_cmp(&b.contact.z)
            .unwrap_or(Ordering::Equal)
            .then_with(|| a.contact.x.partial_cmp(&b.contact.x).unwrap_or(Ordering::Equal))
            .then_with(|| a.contact.y.partial_cmp(&b.contact.y).unwrap_or(Ordering::Equal))
            .then_with(|| a.id.cmp(&b.id))
    });
    let mut claimed: Vec<String> = settings.claimed_micro_ids.clone();
    let model_min_z = settings.model_min_z;
    let base_window = settings.base_window_mm;
    let mut candidates: Vec<GeneratedCandidateDto> = Vec::new();
    for island in pruned {
        let mut island_cands = candidates_from_island(island, settings, geom);
        if !sorted_micros.is_empty()
            && island.source == "overhang"
            && !should_use_density_grid(island, settings, model_min_z, base_window)
        {
            let snap_reach = 0.85_f64.max(coverage_radius_for_region(island));
            for c in &mut island_cands {
                for m in &sorted_micros {
                    if claimed.iter().any(|id| id == &m.id) {
                        continue;
                    }
                    let backed = m.covered_by_overhang_id.as_deref() == Some(island.id.as_str())
                        || (m.covered_by_overhang_id.is_none()
                            && find_overhang_backing_point(m.contact, island, 0.35, 0.25).is_some());
                    if !backed {
                        continue;
                    }
                    if m.contact.z > c.tip_pos.z + 0.03 {
                        continue;
                    }
                    if (m.contact.x - c.tip_pos.x).hypot(m.contact.y - c.tip_pos.y) > snap_reach {
                        continue;
                    }
                    if let Some(g) = geom {
                        if !has_solid_surface_bridge(Some(g), c.tip_pos, m.contact, Vec3::zero(), Vec3::zero()) {
                            continue;
                        }
                        if !settings.blocked_triangle_indices.is_empty() {
                            let mut blocker_settings = super::settings::SessionSettings::default();
                            blocker_settings.blocked_triangle_indices =
                                settings.blocked_triangle_indices.clone();
                            if geometry::is_support_blocked_contact_point(
                                g,
                                &blocker_settings,
                                m.contact,
                                None,
                            ) {
                                continue;
                            }
                        }
                    }
                    claimed.push(m.id.clone());
                    c.tip_pos = m.contact;
                    c.z_height = m.contact.z;
                    c.snapped_micro_island_id = Some(m.id.clone());
                    break;
                }
            }
        }
        candidates.extend(island_cands);
    }
    if let Some(g) = geom {
        if !settings.blocked_triangle_indices.is_empty() {
            let mut blocker_settings = super::settings::SessionSettings::default();
            blocker_settings.blocked_triangle_indices = settings.blocked_triangle_indices.clone();
            candidates.retain(|c| {
                !geometry::is_support_blocked_contact_point(g, &blocker_settings, c.tip_pos, None)
            });
        }
    }
    if candidates.is_empty() {
        return CandidateGenerationResultDto {
            candidates,
            claimed_micro_ids: claimed,
        };
    }
    let max_z = candidates
        .iter()
        .map(|c| c.z_height)
        .fold(f64::NEG_INFINITY, f64::max)
        .max(1.0);
    let max_area = candidates
        .iter()
        .map(|c| c.island_area_mm2)
        .fold(0.0_f64, f64::max)
        .max(0.01);
    for c in &mut candidates {
        c.priority = compute_priority(c, max_z, max_area, settings.prioritize_intersection);
    }
    candidates.sort_by(|a, b| b.priority.partial_cmp(&a.priority).unwrap_or(Ordering::Equal));
    CandidateGenerationResultDto {
        candidates,
        claimed_micro_ids: claimed,
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SupportedFilterCandidateDto {
    pub id: String,
    pub tip_pos: Vec3,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SupportedFilterResultDto {
    pub retained_ids: Vec<String>,
}

const ALREADY_SUPPORTED_RADIUS_MM: f64 = 3.0;

pub(crate) fn filter_already_supported(
    geom: Option<&PreparedGeometry>,
    candidates: &[SupportedFilterCandidateDto],
    existing_tips: &[Vec3],
) -> SupportedFilterResultDto {
    if existing_tips.is_empty() {
        return SupportedFilterResultDto {
            retained_ids: candidates.iter().map(|c| c.id.clone()).collect(),
        };
    }
    let cell_mm = ALREADY_SUPPORTED_RADIUS_MM * 2.0;
    let mut buckets: HashMap<(i64, i64), Vec<Vec3>> = HashMap::new();
    for tip in existing_tips {
        let key = ((tip.x / cell_mm).floor() as i64, (tip.y / cell_mm).floor() as i64);
        buckets.entry(key).or_default().push(*tip);
    }
    let r2 = ALREADY_SUPPORTED_RADIUS_MM * ALREADY_SUPPORTED_RADIUS_MM;
    let mut retained_ids = Vec::new();
    for candidate in candidates {
        let cx = (candidate.tip_pos.x / cell_mm).floor() as i64;
        let cy = (candidate.tip_pos.y / cell_mm).floor() as i64;
        let mut supported = false;
        'buckets: for ox in -1..=1 {
            for oy in -1..=1 {
                let Some(bucket) = buckets.get(&(cx + ox, cy + oy)) else {
                    continue;
                };
                for tip in bucket {
                    let dx = candidate.tip_pos.x - tip.x;
                    let dy = candidate.tip_pos.y - tip.y;
                    let dz = candidate.tip_pos.z - tip.z;
                    let d2 = dx * dx + dy * dy + dz * dz;
                    if d2 <= r2 {
                        if geom.is_none() {
                            supported = true;
                            break 'buckets;
                        }
                        if tip.z > candidate.tip_pos.z + 0.25 {
                            continue;
                        }
                        if d2 <= 0.25 * 0.25 {
                            supported = true;
                            break 'buckets;
                        }
                        if has_solid_surface_bridge(
                            geom,
                            candidate.tip_pos,
                            *tip,
                            Vec3::zero(),
                            Vec3::zero(),
                        ) {
                            supported = true;
                            break 'buckets;
                        }
                    }
                }
            }
        }
        if !supported {
            retained_ids.push(candidate.id.clone());
        }
    }
    SupportedFilterResultDto { retained_ids }
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::protocol::Vec3;

    fn candidate(id: &str, x: f64, y: f64, z: f64, priority: f64, source: &str) -> CandidateDedupDto {
        CandidateDedupDto {
            id: id.to_string(),
            tip_pos: Vec3::new(x, y, z),
            tip_normal: Vec3::new(0.0, 0.0, -1.0),
            surface_normal: None,
            synthesis_regime: None,
            source: source.to_string(),
            grid_point: false,
            is_start: false,
            is_detached: false,
            near_base: false,
            priority,
            island_area_mm2: 0.2,
            peak_area_mm2: None,
            tip_diameter_mm: None,
            backs_overhang_region: false,
        }
    }

    fn settings() -> CandidateDedupSettingsDto {
        CandidateDedupSettingsDto {
            base_radius_mm: 0.5,
            crowd_radius_xy_mm: 0.9,
            crowd_radius_z_mm: 0.6,
            support_all_islands: false,
            support_all_minima_islands: false,
            small_island_tip_diameter_mm: Some(0.3),
        }
    }

    #[test]
    fn dedup_keeps_highest_priority_and_protects_detached_starts() {
        let input = vec![
            candidate("low", 0.0, 0.0, 5.0, 1.0, "voxel"),
            candidate("high", 0.2, 0.0, 5.0, 2.0, "voxel"),
            candidate("low-start", 3.5, 0.0, 5.0, 0.5, "voxel"),
            candidate("high-start", 3.12, 0.0, 5.0, 3.0, "voxel"),
        ];
        let mut input = input;
        input[2].is_start = true;
        input[3].is_start = true;
        let result = deduplicate_candidates(None, &input, &settings());
        assert_eq!(
            result.retained_ids,
            vec![
                "high-start".to_string(),
                "high".to_string(),
                "low-start".to_string()
            ]
        );
    }

    #[test]
    fn dedup_marks_backing_overhang_when_pairing_with_discrete_region() {
        let mut discrete = candidate("region", 0.0, 0.0, 4.0, 2.0, "voxel");
        discrete.island_area_mm2 = 1.0;
        let mut overhang = candidate("overhang", 0.05, 0.0, 4.0, 1.0, "overhang");
        overhang.island_area_mm2 = 0.5;
        let result = deduplicate_candidates(None, &[discrete, overhang], &settings());
        assert_eq!(result.retained_ids, vec!["region".to_string()]);
        let update = result.updates.get("region").expect("region update");
        assert!(update.backs_overhang_region);
        assert_eq!(update.peak_area_mm2, 1.0);
    }

    fn generation_settings() -> CandidateGenerationSettingsDto {
        CandidateGenerationSettingsDto {
            min_island_area_mm2: 0.5,
            grid_area_threshold_mm2: 6.0,
            prioritize_intersection: false,
            support_all_islands: false,
            support_all_minima_islands: false,
            suppress_trivial_overhang_ledges: true,
            s_overhang: 0.5,
            min_prominence_mm: 0.175,
            crowd_radius_xy_mm: 0.9,
            crowd_radius_z_mm: 0.6,
            layer_height_mm: 0.05,
            resin_modulus_mpa: 850.0,
            small_island_tip_diameter_mm: 0.3,
            model_min_z: 0.0,
            base_window_mm: Some(3.0),
            micro_attractors: Vec::new(),
            claimed_micro_ids: Vec::new(),
            blocked_triangle_indices: Vec::new(),
        }
    }

    fn island(
        id: &str,
        source: &str,
        contact: Vec3,
        area: f64,
        footprint: Option<(Vec<f32>, Vec<f32>, usize)>,
    ) -> CandidateIslandDto {
        CandidateIslandDto {
            id: id.to_string(),
            source: source.to_string(),
            contact,
            base_z: contact.z,
            interior: None,
            start_island: false,
            area_mm2: Some(area),
            peak_area_mm2: None,
            is_detached: false,
            overhang_angle_deg: Some(0.0),
            max_z: None,
            steep_flat: false,
            surface_normal: Some(Vec3::new(0.0, 0.0, -1.0)),
            layer_span: None,
            triangle_ids: None,
            perimeter_loops: None,
            contact_voxels: footprint.map(|(xs, ys, count)| {
                let mut xy = Vec::with_capacity(count * 2);
                for i in 0..count {
                    xy.push(xs[i]);
                    xy.push(ys[i]);
                }
                CandidateFootprintDto {
                    count,
                    xy,
                    z: None,
                    xy_base64: None,
                    z_base64: None,
                }
            }),
            max_cantilever_standoff_mm: None,
            core_backed_fraction: None,
            prominence_mm: None,
            class: None,
            matched_with: None,
            sub_apexes: None,
            covered_by_overhang_id: None,
            persistence_mm: None,
            basin_area_mm2: None,
        }
    }

    #[test]
    fn generation_splits_narrow_island_into_symmetric_pair() {
        let strip = island(
            "v1",
            "voxel",
            Vec3::new(0.0, 0.0, 10.0),
            2.0,
            Some((vec![-2.0, 2.0, -2.0, 2.0], vec![0.0; 4], 4)),
        );
        let result = generate_candidates(None, &[strip], &generation_settings());
        assert_eq!(result.candidates.len(), 2);
        assert_eq!(result.candidates[0].id, "v1-a");
        assert_eq!(result.candidates[1].id, "v1-b");
        assert!((result.candidates[0].tip_pos.x - -1.0).abs() < 1e-9);
        assert!((result.candidates[1].tip_pos.x - 1.0).abs() < 1e-9);
        assert_eq!(result.candidates[0].island_area_mm2, 1.0);
        assert!(result.candidates[0].priority >= result.candidates[1].priority);
    }

    #[test]
    fn generation_suppresses_precomputed_trivial_backed_ledge() {
        let mut ledge = island(
            "o1",
            "overhang",
            Vec3::new(0.0, 0.0, 10.0),
            1.0,
            Some((vec![-0.5, 0.5], vec![0.0, 0.0], 2)),
        );
        ledge.max_cantilever_standoff_mm = Some(0.2);
        ledge.core_backed_fraction = Some(0.9);
        let result = generate_candidates(None, &[ledge], &generation_settings());
        assert!(result.candidates.is_empty());
    }

    #[test]
    fn footprint_decodes_little_endian_float_base64() {
        let mut footprint = CandidateFootprintDto {
            count: 1,
            xy: Vec::new(),
            z: None,
            xy_base64: Some("AACAPwAAAAA=".to_string()),
            z_base64: Some("AACAPw==".to_string()),
        };
        assert!(footprint.decode_base64_payload());
        assert_eq!(footprint.xy, vec![1.0, 0.0]);
        assert_eq!(footprint.z, Some(vec![1.0]));
        assert!(footprint.x(0) == 1.0);
        assert!(footprint.y(0) == 0.0);
        let mut invalid = CandidateFootprintDto {
            count: 1,
            xy: Vec::new(),
            z: None,
            xy_base64: Some("not base64!".to_string()),
            z_base64: None,
        };
        assert!(!invalid.decode_base64_payload());
    }

    #[test]
    fn supported_filter_removes_close_and_downward_existing_contacts() {
        let candidates = vec![
            SupportedFilterCandidateDto {
                id: "keep".to_string(),
                tip_pos: Vec3::new(10.0, 10.0, 5.0),
            },
            SupportedFilterCandidateDto {
                id: "drop".to_string(),
                tip_pos: Vec3::new(0.5, 0.0, 5.0),
            },
            SupportedFilterCandidateDto {
                id: "drop-horizontal".to_string(),
                tip_pos: Vec3::new(0.0, 2.0, 5.0),
            },
        ];
        let existing = [Vec3::new(0.0, 0.0, 5.0)];
        let result = filter_already_supported(None, &candidates, &existing);
        assert_eq!(result.retained_ids, vec!["keep".to_string()]);
        let result = filter_already_supported(None, &candidates, &[]);
        assert_eq!(result.retained_ids.len(), 3);
    }

    #[test]
    fn generation_snaps_candidate_to_low_z_backed_micro_attractor() {
        let mut settings = generation_settings();
        let host = island(
            "o1",
            "overhang",
            Vec3::new(0.0, 0.0, 20.0),
            2.0,
            Some((vec![-0.5, 0.5, -0.5, 0.5], vec![-0.5, -0.5, 0.5, 0.5], 4)),
        );
        let mut micro = island(
            "m1",
            "minima",
            Vec3::new(0.3, 0.2, 20.0),
            0.05,
            None,
        );
        micro.covered_by_overhang_id = Some("o1".to_string());
        settings.micro_attractors = vec![micro];
        let result = generate_candidates(None, &[host], &settings);
        assert_eq!(result.candidates.len(), 1);
        assert_eq!(result.candidates[0].snapped_micro_island_id.as_deref(), Some("m1"));
        assert_eq!(result.candidates[0].tip_pos.x, 0.3);
        assert_eq!(result.claimed_micro_ids, vec!["m1".to_string()]);
    }
}
