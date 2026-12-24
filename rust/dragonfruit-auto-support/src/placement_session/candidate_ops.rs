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

fn has_solid_surface_bridge(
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
}
