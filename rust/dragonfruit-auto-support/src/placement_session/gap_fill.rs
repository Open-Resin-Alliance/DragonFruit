//! Native port of `clusterUncoveredCells` and `buildGapFillCandidates` from
//! `src/supports/autoSupport/coverage.ts`.

use std::collections::{HashMap, HashSet};

use dragonfruit_mesh_core::mesh::Vec3 as MeshVec3;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::candidate_ops::{
    has_solid_surface_bridge, measure_candidate_standoff_mm, CandidateIslandDto,
};
use super::geometry::PreparedGeometry;
use super::protocol::Vec3;
use crate::coverage::{self, CoverageQuery};
use crate::placement_session::{STATUS_BAD_REQUEST, STATUS_OK};

const TIP_COVERAGE_RADIUS_MM: f64 = 3.0;
const MAX_INFLUENCE_GROWTH_MM: f64 = 3.0;
const HIGH_LEVERAGE_SPAN_MM: f64 = 4.0;
const SHALLOW_OVERHANG_ANGLE_DEG: f64 = 25.0;
const SHALLOW_GROWTH_FULL_ANGLE_DEG: f64 = 35.0;
const MIN_GAP_CLUSTER_MM2: f64 = 1.5;
const SHALLOW_MIN_GAP_CLUSTER_MM2: f64 = 0.5;
const MAX_PERIMETER_CANDIDATES_PER_REGION: usize = 12;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UncoveredCellDto {
    pub x: f64,
    pub y: f64,
    #[serde(default)]
    pub z: Option<f64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClusterUncoveredCellsRequest {
    #[serde(default)]
    pub region_overhang_angle_deg: f64,
    #[serde(default)]
    pub region_base_z: f64,
    pub cells: Vec<UncoveredCellDto>,
    pub min_cluster_mm2: f64,
    pub layer_height_mm: f64,
    pub min_cluster_span_mm: f64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UncoveredClusterDto {
    pub x: f64,
    pub y: f64,
    pub z: f64,
}

fn js_round(value: f64) -> f64 {
    (value + 0.5).floor()
}

fn cell_key(cx: i64, cy: i64) -> i64 {
    (cx + 32768) * 65536 + (cy + 32768)
}

pub(crate) fn cluster_uncovered_cells(
    request: &ClusterUncoveredCellsRequest,
) -> Vec<UncoveredClusterDto> {
    let cells = &request.cells;
    if cells.is_empty() {
        return Vec::new();
    }
    let mut visited: HashSet<usize> = HashSet::new();
    let mut indices_by_key: HashMap<i64, Vec<usize>> = HashMap::new();
    for (i, v) in cells.iter().enumerate() {
        let key = cell_key(
            js_round(v.x * 4.0) as i64,
            js_round(v.y * 4.0) as i64,
        );
        indices_by_key.entry(key).or_default().push(i);
    }
    let angle_deg = request.region_overhang_angle_deg;
    let mut clusters = Vec::new();

    for i in 0..cells.len() {
        if visited.contains(&i) {
            continue;
        }
        let mut stack = vec![i];
        visited.insert(i);
        let mut cluster: Vec<UncoveredCellDto> = Vec::new();
        while let Some(idx) = stack.pop() {
            let v = &cells[idx];
            cluster.push(v.clone());
            let kx = js_round(v.x * 4.0) as i64;
            let ky = js_round(v.y * 4.0) as i64;
            for ddx in -1i64..=1 {
                for ddy in -1i64..=1 {
                    if ddx == 0 && ddy == 0 {
                        continue;
                    }
                    let Some(neighbors) =
                        indices_by_key.get(&cell_key(kx + ddx, ky + ddy))
                    else {
                        continue;
                    };
                    for &ni in neighbors {
                        if visited.contains(&ni) {
                            continue;
                        }
                        if let (Some(vz), Some(nz)) = (v.z, cells[ni].z) {
                            let step_xy =
                                ((cells[ni].x - v.x).powi(2) + (cells[ni].y - v.y).powi(2))
                                    .sqrt();
                            let max_step_dz = if angle_deg <= 2.0 {
                                2.0 * request.layer_height_mm
                            } else {
                                2.0 * request.layer_height_mm
                                    + step_xy
                                        * ((angle_deg + 8.0).min(75.0)
                                            * std::f64::consts::PI
                                            / 180.0)
                                            .tan()
                            };
                            if (nz - vz).abs() > max_step_dz {
                                continue;
                            }
                        }
                        visited.insert(ni);
                        stack.push(ni);
                    }
                }
            }
        }

        let area_mm2 = cluster.len() as f64 * 0.25 * 0.25;
        if area_mm2 < request.min_cluster_mm2 {
            let mut min_x = f64::INFINITY;
            let mut min_y = f64::INFINITY;
            let mut max_x = f64::NEG_INFINITY;
            let mut max_y = f64::NEG_INFINITY;
            for v in &cluster {
                min_x = min_x.min(v.x);
                min_y = min_y.min(v.y);
                max_x = max_x.max(v.x);
                max_y = max_y.max(v.y);
            }
            if (max_x - min_x).max(max_y - min_y) < request.min_cluster_span_mm {
                continue;
            }
        }

        let mut sum_x = 0.0;
        let mut sum_y = 0.0;
        for v in &cluster {
            sum_x += v.x;
            sum_y += v.y;
        }
        let cx = sum_x / cluster.len() as f64;
        let cy = sum_y / cluster.len() as f64;
        let mut best: Option<&UncoveredCellDto> = None;
        let mut best_d2 = f64::INFINITY;
        for v in &cluster {
            let d2 = (v.x - cx).powi(2) + (v.y - cy).powi(2);
            if d2 < best_d2 {
                best_d2 = d2;
                best = Some(v);
            }
        }
        let use_voxel = best.is_some() && best_d2 > 0.25 * 0.25;
        let (x, y) = if use_voxel {
            let v = best.unwrap();
            (v.x, v.y)
        } else {
            (cx, cy)
        };
        clusters.push(UncoveredClusterDto {
            x,
            y,
            z: best.and_then(|v| v.z).unwrap_or(request.region_base_z),
        });
    }
    clusters
}

pub(crate) fn handle_cluster_uncovered_cells(
    request: ClusterUncoveredCellsRequest,
) -> Value {
    let clusters = cluster_uncovered_cells(&request);
    json!({ "status": STATUS_OK, "result": { "clusters": clusters } })
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GapFillSpanCacheEntryDto {
    pub tip_count: usize,
    pub cell: Vec3,
    pub span_mm: f64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GapFillRegionDto {
    pub island: CandidateIslandDto,
    pub radius_mm: f64,
    #[serde(default)]
    pub check_per_point_standoff: bool,
    #[serde(default)]
    pub region_standoff_limit: f64,
    #[serde(default)]
    pub span_cache_has: bool,
    #[serde(default)]
    pub span_cache_entry: Option<GapFillSpanCacheEntryDto>,
}

fn default_layer_height_mm() -> f64 {
    0.05
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildGapFillCandidatesSettingsDto {
    pub area_per_support_mm2: f64,
    pub coverage_target: f64,
    #[serde(default)]
    pub min_cluster_mm2: Option<f64>,
    #[serde(default)]
    pub min_candidates_per_region: usize,
    #[serde(default)]
    pub include_non_overhang: bool,
    pub source: String,
    #[serde(default)]
    pub id_prefix: Option<String>,
    #[serde(default = "default_layer_height_mm")]
    pub layer_height_mm: f64,
    #[serde(default)]
    pub micro_attractors: Vec<CandidateIslandDto>,
    #[serde(default)]
    pub claimed_micro_ids: Vec<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildGapFillCandidatesRequest {
    pub cache_key: String,
    pub regions: Vec<GapFillRegionDto>,
    #[serde(default)]
    pub tips: Vec<Vec3>,
    pub settings: BuildGapFillCandidatesSettingsDto,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GapFillCandidateDto {
    pub id: String,
    pub tip_pos: Vec3,
    pub tip_normal: Vec3,
    pub model_id: String,
    pub source: String,
    pub island_area_mm2: f64,
    pub z_height: f64,
    pub priority: f64,
    pub grid_point: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub interior: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub snapped_micro_island_id: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GapFillSpanCacheWriteDto {
    pub entry: Option<GapFillSpanCacheEntryDto>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GapFillRegionResultDto {
    pub id: String,
    pub emitted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub span_cache_write: Option<GapFillSpanCacheWriteDto>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildGapFillCandidatesResultDto {
    pub candidates: Vec<GapFillCandidateDto>,
    pub claimed_micro_ids: Vec<String>,
    pub regions: Vec<GapFillRegionResultDto>,
}

fn upward_growth_scale(angle_deg: f64) -> f64 {
    if angle_deg <= SHALLOW_OVERHANG_ANGLE_DEG {
        0.0
    } else if angle_deg >= SHALLOW_GROWTH_FULL_ANGLE_DEG {
        1.0
    } else {
        (angle_deg - SHALLOW_OVERHANG_ANGLE_DEG)
            / (SHALLOW_GROWTH_FULL_ANGLE_DEG - SHALLOW_OVERHANG_ANGLE_DEG)
    }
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

/// `Number.prototype.toFixed(2)`: round the exact binary value half away from
/// zero, unlike Rust's ties-to-even `{:.2}` formatting.
fn js_to_fixed2(value: f64) -> String {
    if !value.is_finite() {
        return if value.is_nan() {
            "NaN".to_string()
        } else if value > 0.0 {
            "Infinity".to_string()
        } else {
            "-Infinity".to_string()
        };
    }
    let negative = value < 0.0;
    let cents = (value.abs() * 100.0 + 0.5).floor() as i64;
    format!(
        "{}{}.{:02}",
        if negative { "-" } else { "" },
        cents / 100,
        cents % 100
    )
}

struct TipBucketIndex<'a> {
    cell: f64,
    buckets: HashMap<(i64, i64), Vec<usize>>,
    tips: &'a [Vec3],
}

impl<'a> TipBucketIndex<'a> {
    fn new(tips: &'a [Vec3], radius_mm: f64) -> Self {
        let cell = 0.5_f64.max(radius_mm + MAX_INFLUENCE_GROWTH_MM);
        let mut buckets: HashMap<(i64, i64), Vec<usize>> = HashMap::new();
        for (index, tip) in tips.iter().enumerate() {
            let key = (
                (tip.x / cell).floor() as i64,
                (tip.y / cell).floor() as i64,
            );
            buckets.entry(key).or_default().push(index);
        }
        Self { cell, buckets, tips }
    }

    fn any_near(&self, x: f64, y: f64, mut predicate: impl FnMut(&Vec3) -> bool) -> bool {
        let cx = (x / self.cell).floor() as i64;
        let cy = (y / self.cell).floor() as i64;
        for dx in -1..=1 {
            for dy in -1..=1 {
                let Some(bucket) = self.buckets.get(&(cx + dx, cy + dy)) else {
                    continue;
                };
                for &index in bucket {
                    if predicate(&self.tips[index]) {
                        return true;
                    }
                }
            }
        }
        false
    }
}

fn is_plan_point_covered(
    point: Vec3,
    radius_mm: f64,
    angle_deg: f64,
    geom: &PreparedGeometry,
    tip_index: &TipBucketIndex<'_>,
) -> bool {
    let scale = upward_growth_scale(angle_deg);
    tip_index.any_near(point.x, point.y, |tip| {
        if tip.z - point.z > 1.0 {
            return false;
        }
        let growth = if scale == 0.0 {
            0.0
        } else {
            scale
                * 1.5_f64.min(
                    (influence_radius_mm(point.z - tip.z) - TIP_COVERAGE_RADIUS_MM).max(0.0),
                )
        };
        let reach = radius_mm + growth;
        let dx = point.x - tip.x;
        let dy = point.y - tip.y;
        let xy_sq = dx * dx + dy * dy;
        if xy_sq > reach * reach {
            return false;
        }
        if xy_sq > 0.35 * 0.35 || (point.z - tip.z).abs() > 0.25 {
            if !has_solid_surface_bridge(Some(geom), point, *tip, Vec3::zero(), Vec3::zero()) {
                return false;
            }
        }
        true
    })
}

fn sample_loop_by_arc(loop_points: &[[f64; 3]], spacing_mm: f64) -> Vec<Vec3> {
    let mut points = Vec::new();
    if loop_points.len() < 2 || !(spacing_mm > 0.0) {
        return points;
    }
    let mut carry = 0.0_f64;
    let count = loop_points.len();
    for i in 0..count {
        let a = loop_points[i];
        let b = loop_points[(i + 1) % count];
        let len = (b[0] - a[0]).hypot(b[1] - a[1]);
        if len < 1e-6 {
            continue;
        }
        let mut d = carry;
        while d < len {
            let t = d / len;
            points.push(Vec3::new(
                a[0] + (b[0] - a[0]) * t,
                a[1] + (b[1] - a[1]) * t,
                a[2] + (b[2] - a[2]) * t,
            ));
            d += spacing_mm;
        }
        carry = (carry - len) % spacing_mm;
        if carry < 0.0 {
            carry += spacing_mm;
        }
    }
    points
}

fn gap_candidate_id(prefix: Option<&str>, region_id: &str, point: &Vec3) -> String {
    format!(
        "{}-{}-{}-{}",
        prefix.unwrap_or("gap"),
        region_id,
        js_to_fixed2(point.x),
        js_to_fixed2(point.y)
    )
}

fn span_candidate_id(prefix: Option<&str>, region_id: &str, point: &Vec3) -> String {
    match prefix {
        Some(prefix) => format!(
            "{}-span-{}-{}-{}",
            prefix,
            region_id,
            js_to_fixed2(point.x),
            js_to_fixed2(point.y)
        ),
        None => format!(
            "span-{}-{}-{}",
            region_id,
            js_to_fixed2(point.x),
            js_to_fixed2(point.y)
        ),
    }
}

fn suffix_candidate_id(
    prefix: Option<&str>,
    suffix: &str,
    region_id: &str,
    point: &Vec3,
) -> String {
    match prefix {
        Some(prefix) => format!(
            "{}-{}-{}-{}-{}",
            prefix,
            suffix,
            region_id,
            js_to_fixed2(point.x),
            js_to_fixed2(point.y)
        ),
        None => format!(
            "{}-{}-{}-{}",
            suffix,
            region_id,
            js_to_fixed2(point.x),
            js_to_fixed2(point.y)
        ),
    }
}

fn make_gap_candidate(
    id: String,
    point: Vec3,
    region: &CandidateIslandDto,
    settings: &BuildGapFillCandidatesSettingsDto,
    snapped_micro_island_id: Option<String>,
) -> GapFillCandidateDto {
    GapFillCandidateDto {
        id,
        tip_pos: point,
        tip_normal: region.surface_normal.unwrap_or(Vec3::new(0.0, 0.0, -1.0)),
        model_id: String::new(),
        source: settings.source.clone(),
        island_area_mm2: settings.area_per_support_mm2,
        z_height: point.z,
        priority: 0.0,
        grid_point: true,
        interior: region.interior,
        snapped_micro_island_id,
    }
}

fn coverage_query_for_region(
    region: &CandidateIslandDto,
    radius_mm: f64,
    need_longest_span: bool,
) -> Option<CoverageQuery> {
    let voxels = region.contact_voxels.as_ref()?;
    let count = voxels.count.min(voxels.xy.len() / 2);
    if count == 0 {
        return None;
    }
    let mut xy = Vec::with_capacity(count * 2);
    for index in 0..count {
        xy.push(voxels.xy[index * 2]);
        xy.push(voxels.xy[index * 2 + 1]);
    }
    let z = voxels.z.as_ref().map(|values| {
        let mut out = Vec::with_capacity(count);
        for index in 0..count {
            out.push(values.get(index).copied().unwrap_or(f32::NAN));
        }
        out
    });
    Some(CoverageQuery {
        radius_mm: radius_mm as f32,
        z_offset_mm: 0.0,
        angle_deg: region.overhang_angle_deg.unwrap_or(0.0) as f32,
        base_z: region.base_z as f32,
        area_mm2: region.area_mm2.unwrap_or(0.0) as f32,
        source_overhang: region.source == "overhang",
        need_uncovered: true,
        need_longest_span,
        xy,
        z,
    })
}

struct SpanCell {
    cell: Vec3,
    span_mm: f64,
}

fn span_from_coverage(output: &coverage::CoverageOutput) -> Option<SpanCell> {
    if output.need_longest_span && output.longest_span_mm >= 0.0 {
        Some(SpanCell {
            cell: Vec3::new(
                output.longest_span_cell[0] as f64,
                output.longest_span_cell[1] as f64,
                output.longest_span_cell[2] as f64,
            ),
            span_mm: output.longest_span_mm as f64,
        })
    } else {
        None
    }
}

pub(crate) fn build_gap_fill_candidates(
    geom: &PreparedGeometry,
    request: &BuildGapFillCandidatesRequest,
) -> BuildGapFillCandidatesResultDto {
    let settings = &request.settings;
    let tips = &request.tips;
    let tips_mesh: Vec<MeshVec3> = tips
        .iter()
        .map(|tip| MeshVec3::new(tip.x as f32, tip.y as f32, tip.z as f32))
        .collect();
    let id_prefix = settings
        .id_prefix
        .as_deref()
        .filter(|prefix| !prefix.is_empty());
    let mut sorted_micros: Vec<&CandidateIslandDto> = settings.micro_attractors.iter().collect();
    sorted_micros.sort_by(|a, b| {
        a.contact
            .z
            .partial_cmp(&b.contact.z)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| {
                a.contact
                    .x
                    .partial_cmp(&b.contact.x)
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
            .then_with(|| {
                a.contact
                    .y
                    .partial_cmp(&b.contact.y)
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
            .then_with(|| a.id.cmp(&b.id))
    });
    let mut claimed = settings.claimed_micro_ids.clone();
    let mut out: Vec<GapFillCandidateDto> = Vec::new();
    let mut region_results = Vec::with_capacity(request.regions.len());

    struct PrecomputedRegion {
        radius: f64,
        region_angle_deg: f64,
        coverage: f64,
        clusters: Vec<UncoveredClusterDto>,
        span_cell: Option<SpanCell>,
        span_cache_write: Option<GapFillSpanCacheWriteDto>,
    }

    let precompute = |entry: &GapFillRegionDto| -> Option<PrecomputedRegion> {
        let region = &entry.island;
        if (region.source != "overhang" && !settings.include_non_overhang)
            || region.interior == Some(true)
            || region
                .contact_voxels
                .as_ref()
                .is_none_or(|voxels| voxels.count == 0)
        {
            return None;
        }
        let radius = entry.radius_mm;
        let region_angle_deg = region.overhang_angle_deg.unwrap_or(0.0);
        let has_cached_span = entry.span_cache_has;
        let cached_span = if has_cached_span {
            entry.span_cache_entry.as_ref()
        } else {
            None
        };
        let span_already_settled = has_cached_span
            && (cached_span.is_none()
                || cached_span.is_some_and(|cached| cached.span_mm < HIGH_LEVERAGE_SPAN_MM)
                || cached_span.is_some_and(|cached| cached.tip_count == tips.len()));
        let query = coverage_query_for_region(region, radius, !span_already_settled)?;
        let coverage_output = coverage::evaluate_coverage_query(geom, &tips_mesh, &query);
        let coverage = coverage_output.coverage as f64;
        let clusters = if coverage < settings.coverage_target {
            let mut cells = Vec::with_capacity(coverage_output.uncovered_count);
            for index in 0..coverage_output.uncovered_count {
                let z = coverage_output.uncovered_z[index];
                cells.push(UncoveredCellDto {
                    x: coverage_output.uncovered_x[index] as f64,
                    y: coverage_output.uncovered_y[index] as f64,
                    z: z.is_finite().then_some(z as f64),
                });
            }
            let min_cluster_mm2 = settings.min_cluster_mm2.unwrap_or(
                if region_angle_deg <= SHALLOW_GROWTH_FULL_ANGLE_DEG {
                    SHALLOW_MIN_GAP_CLUSTER_MM2
                } else {
                    MIN_GAP_CLUSTER_MM2
                },
            );
            cluster_uncovered_cells(&ClusterUncoveredCellsRequest {
                region_overhang_angle_deg: region_angle_deg,
                region_base_z: region.base_z,
                cells,
                min_cluster_mm2,
                layer_height_mm: settings.layer_height_mm,
                min_cluster_span_mm: HIGH_LEVERAGE_SPAN_MM,
            })
        } else {
            Vec::new()
        };

        let mut span_cache_write: Option<GapFillSpanCacheWriteDto> = None;
        let span_cell: Option<SpanCell> = if has_cached_span
            && (cached_span.is_none()
                || cached_span.is_some_and(|cached| cached.span_mm < HIGH_LEVERAGE_SPAN_MM))
        {
            None
        } else if has_cached_span
            && cached_span.is_some_and(|cached| cached.tip_count == tips.len())
        {
            cached_span.map(|cached| SpanCell {
                cell: cached.cell,
                span_mm: cached.span_mm,
            })
        } else {
            let span = span_from_coverage(&coverage_output);
            span_cache_write = Some(GapFillSpanCacheWriteDto {
                entry: span.as_ref().map(|span| GapFillSpanCacheEntryDto {
                    tip_count: tips.len(),
                    cell: span.cell,
                    span_mm: span.span_mm,
                }),
            });
            span
        };

        Some(PrecomputedRegion {
            radius,
            region_angle_deg,
            coverage,
            clusters,
            span_cell,
            span_cache_write,
        })
    };

    let precomputed: Vec<Option<PrecomputedRegion>> = if request.regions.len() >= 2 {
        request.regions.par_iter().map(precompute).collect()
    } else {
        request.regions.iter().map(precompute).collect()
    };

    let mut tip_indices_by_radius: HashMap<u64, TipBucketIndex<'_>> = HashMap::new();

    for (entry, pre_opt) in request.regions.iter().zip(precomputed) {
        let region = &entry.island;
        let Some(pre) = pre_opt else {
            region_results.push(GapFillRegionResultDto {
                id: region.id.clone(),
                emitted: false,
                span_cache_write: None,
            });
            continue;
        };
        let radius = pre.radius;
        let region_angle_deg = pre.region_angle_deg;
        let coverage = pre.coverage;
        let region_out_start = out.len();
        let mut emitted_points: Vec<Vec3> = Vec::new();
        let normal = region.surface_normal.unwrap_or(Vec3::new(0.0, 0.0, -1.0));
        let is_wall_backed_point = |point: Vec3| -> bool {
            entry.check_per_point_standoff
                && entry.region_standoff_limit > 0.0
                && measure_candidate_standoff_mm(
                    point,
                    normal,
                    geom,
                    settings.layer_height_mm,
                ) <= entry.region_standoff_limit
        };
        let tip_index = tip_indices_by_radius
            .entry(radius.to_bits())
            .or_insert_with(|| TipBucketIndex::new(tips, radius));

        if coverage < settings.coverage_target {
            for cluster in pre.clusters {
                let mut emit_pos = Vec3::new(cluster.x, cluster.y, cluster.z);
                let mut snapped_micro_island_id: Option<String> = None;
                if !sorted_micros.is_empty() {
                    let snap_reach = 0.85_f64.max(radius);
                    for micro in &sorted_micros {
                        if claimed.iter().any(|id| id == &micro.id) {
                            continue;
                        }
                        if let Some(owner) = micro.covered_by_overhang_id.as_deref() {
                            if owner != region.id {
                                continue;
                            }
                        }
                        let contact = micro.contact;
                        if (contact.x - cluster.x).hypot(contact.y - cluster.y) > snap_reach {
                            continue;
                        }
                        if contact.z > cluster.z + 0.25 {
                            continue;
                        }
                        if is_plan_point_covered(
                            contact,
                            radius,
                            region_angle_deg,
                            geom,
                            tip_index,
                        ) {
                            continue;
                        }
                        if emitted_points
                            .iter()
                            .any(|other| (other.x - contact.x).hypot(other.y - contact.y) < 0.75)
                        {
                            continue;
                        }
                        if !has_solid_surface_bridge(
                            Some(geom),
                            Vec3::new(cluster.x, cluster.y, cluster.z),
                            contact,
                            Vec3::zero(),
                            Vec3::zero(),
                        ) {
                            continue;
                        }
                        claimed.push(micro.id.clone());
                        emit_pos = contact;
                        snapped_micro_island_id = Some(micro.id.clone());
                        break;
                    }
                }
                if snapped_micro_island_id.is_none() && is_wall_backed_point(emit_pos) {
                    continue;
                }
                emitted_points.push(emit_pos);
                out.push(make_gap_candidate(
                    gap_candidate_id(id_prefix, &region.id, &emit_pos),
                    emit_pos,
                    region,
                    settings,
                    snapped_micro_island_id,
                ));
            }
        }

        let span_cache_write = pre.span_cache_write;
        if let Some(span) = pre.span_cell {
            if span.span_mm >= HIGH_LEVERAGE_SPAN_MM {
                let cell = span.cell;
                let near = emitted_points
                    .iter()
                    .any(|other| (other.x - cell.x).hypot(other.y - cell.y) < 0.75);
                if !near && !is_wall_backed_point(cell) {
                    emitted_points.push(cell);
                    out.push(make_gap_candidate(
                        span_candidate_id(id_prefix, &region.id, &cell),
                        cell,
                        region,
                        settings,
                        None,
                    ));
                }
            }
        }

        let spacing_mm = 1.2_f64.max(radius * 1.1);
        let need_perimeter = coverage < settings.coverage_target
            || settings.coverage_target <= 0.0
            || (out.len() - region_out_start) < settings.min_candidates_per_region;
        if need_perimeter {
            if let Some(loops) = region.perimeter_loops.as_deref() {
                let mut added = 0usize;
                'loops: for loop_points in loops {
                    if added >= MAX_PERIMETER_CANDIDATES_PER_REGION {
                        break;
                    }
                    for point in sample_loop_by_arc(loop_points, spacing_mm) {
                        if added >= MAX_PERIMETER_CANDIDATES_PER_REGION {
                            break 'loops;
                        }
                        let recipe_count_met = (out.len() - region_out_start)
                            >= settings.min_candidates_per_region;
                        if recipe_count_met
                            && is_plan_point_covered(
                                point,
                                radius,
                                region_angle_deg,
                                geom,
                                tip_index,
                            )
                        {
                            continue;
                        }
                        if emitted_points.iter().any(|other| {
                            (other.x - point.x).hypot(other.y - point.y) < spacing_mm * 0.5
                        }) {
                            continue;
                        }
                        if is_wall_backed_point(point) {
                            continue;
                        }
                        emitted_points.push(point);
                        out.push(make_gap_candidate(
                            suffix_candidate_id(id_prefix, "perim", &region.id, &point),
                            point,
                            region,
                            settings,
                            None,
                        ));
                        added += 1;
                    }
                }
            }
        }

        if (out.len() - region_out_start) < settings.min_candidates_per_region {
            if let Some(voxels) = region.contact_voxels.as_ref() {
                let count = voxels.count;
                let stride = 1.max(count / 48);
                for index in (0..count).step_by(stride) {
                    if (out.len() - region_out_start) >= settings.min_candidates_per_region {
                        break;
                    }
                    let x = voxels.x(index);
                    let y = voxels.y(index);
                    let z = voxels.z(index, region.base_z);
                    if emitted_points.iter().any(|other| {
                        (other.x - x).hypot(other.y - y) < 0.9_f64.max(spacing_mm * 0.5)
                    }) {
                        continue;
                    }
                    let point = Vec3::new(x, y, z);
                    emitted_points.push(point);
                    out.push(make_gap_candidate(
                        suffix_candidate_id(id_prefix, "recipe", &region.id, &point),
                        point,
                        region,
                        settings,
                        None,
                    ));
                }
            }
        }

        region_results.push(GapFillRegionResultDto {
            id: region.id.clone(),
            emitted: out.len() > region_out_start,
            span_cache_write,
        });
    }

    BuildGapFillCandidatesResultDto {
        candidates: out,
        claimed_micro_ids: claimed,
        regions: region_results,
    }
}

pub(crate) fn handle_build_gap_fill_candidates(
    geom: &PreparedGeometry,
    mut request: BuildGapFillCandidatesRequest,
) -> Value {
    for entry in &mut request.regions {
        if let Some(voxels) = entry.island.contact_voxels.as_mut() {
            if !voxels.decode_base64_payload() {
                return json!({
                    "status": STATUS_BAD_REQUEST,
                    "error": "invalid base64 footprint in build_gap_fill_candidates",
                });
            }
            if voxels.count > 0 && voxels.xy.len() < voxels.count * 2 {
                return json!({
                    "status": STATUS_BAD_REQUEST,
                    "error": "contactVoxels xy is shorter than count in build_gap_fill_candidates",
                });
            }
            if let Some(z) = voxels.z.as_ref() {
                if voxels.count > 0 && z.len() < voxels.count {
                    return json!({
                        "status": STATUS_BAD_REQUEST,
                        "error": "contactVoxels z is shorter than count in build_gap_fill_candidates",
                    });
                }
            }
        }
    }
    for micro in &mut request.settings.micro_attractors {
        if let Some(voxels) = micro.contact_voxels.as_mut() {
            if !voxels.decode_base64_payload() {
                return json!({
                    "status": STATUS_BAD_REQUEST,
                    "error": "invalid base64 micro-attractor footprint in build_gap_fill_candidates",
                });
            }
        }
    }
    let result = build_gap_fill_candidates(geom, &request);
    json!({ "status": STATUS_OK, "result": result })
}
