//! Rayon-parallel native batch search for silhouette offset / dogleg escape routes.
//!
//! Mirrors `findOffsetSilhouetteRoute` in `src/supports/autoSupport/treeSynthesis.ts`.

use std::collections::{HashMap, HashSet};

use rayon::prelude::*;
use serde::{Deserialize, Serialize};

use super::geometry::{self, PreparedGeometry};
use super::protocol::Vec3;

const GREEN_RESIN_MODULUS_MPA: f64 = 850.0;
const MEMBER_LEAN_DESIGN_LOAD_N: f64 = 0.15;
const MAX_TIP_DEFLECTION_MM: f64 = 0.14;
const BUCKLING_DESIGN_LOAD_N: f64 = 2.5;
const EULER_EFFECTIVE_LENGTH_FACTOR: f64 = 1.1;
const MAX_UNBRACED_BRANCH_CEILING_MM: f64 = 14.5;
const MAX_ROUTED_TRUNK_DIAGONAL_SPAN_MM: f64 = 10.5;
const CLUSTER_MIN_RISE_MM: f64 = 0.4;
const AZIMUTH_COUNT: usize = 12;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DoglegRouteQueryDto {
    pub socket_pos: Vec3,
    pub shaft_radius_mm: f64,
    pub max_angle_from_vertical_deg: f64,
    #[serde(default = "default_root_top_z")]
    pub root_top_z_mm: f64,
}

fn default_root_top_z() -> f64 {
    0.8
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DoglegGridDto {
    pub enabled: bool,
    pub spacing_mm: f64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DoglegRoutesBatchRequest {
    pub cache_key: String,
    pub items: Vec<DoglegRouteQueryDto>,
    #[serde(default)]
    pub existing_roots: Vec<[f64; 2]>,
    #[serde(default)]
    pub grid: Option<DoglegGridDto>,
    #[serde(default = "default_min_trunk_spacing")]
    pub min_trunk_spacing_mm: f64,
}

fn default_min_trunk_spacing() -> f64 {
    1.5
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DoglegEscapeRouteDto {
    pub base_pos: Vec3,
    pub bend_joint: Vec3,
}

fn snap_to_grid_index(value: f64, spacing_mm: f64) -> i64 {
    (value / spacing_mm).round() as i64
}

fn max_euler_buckling_span_mm(shaft_diameter_mm: f64) -> f64 {
    let d = shaft_diameter_mm.max(0.4);
    let coeff = ((std::f64::consts::PI.powi(3) * GREEN_RESIN_MODULUS_MPA)
        / (64.0 * BUCKLING_DESIGN_LOAD_N))
        .sqrt()
        / EULER_EFFECTIVE_LENGTH_FACTOR;
    MAX_UNBRACED_BRANCH_CEILING_MM.min(d * d * coeff)
}

fn max_stable_angle_for_span_deg(span_mm: f64, base_max_angle_deg: f64, shaft_diameter_mm: f64) -> f64 {
    let l = span_mm.max(0.5);
    let d = shaft_diameter_mm.max(0.4);
    let sin_max = (12.0 * std::f64::consts::PI * GREEN_RESIN_MODULUS_MPA * MAX_TIP_DEFLECTION_MM * d.powi(4))
        / (64.0 * MEMBER_LEAN_DESIGN_LOAD_N * l.powi(3));
    if sin_max >= 1.0 {
        return base_max_angle_deg;
    }
    let beam_angle_deg = sin_max.max(0.0).asin().to_degrees();
    base_max_angle_deg.min(beam_angle_deg)
}

fn min_stable_rise_for_lateral_mm(
    lateral_mm: f64,
    base_max_angle_deg: f64,
    max_span_mm: f64,
    shaft_diameter_mm: f64,
) -> Option<f64> {
    if lateral_mm <= 1e-4 {
        return Some(CLUSTER_MIN_RISE_MM);
    }
    if lateral_mm >= max_span_mm {
        return None;
    }
    let base_rad = base_max_angle_deg.clamp(5.0, 85.0).to_radians();
    let min_rise = CLUSTER_MIN_RISE_MM.max(lateral_mm / base_rad.tan());
    let span = lateral_mm.hypot(min_rise);
    if span > max_span_mm + 1e-6 {
        return None;
    }
    let angle = lateral_mm.atan2(min_rise).to_degrees();
    if angle > max_stable_angle_for_span_deg(span, base_max_angle_deg, shaft_diameter_mm) + 1e-6 {
        return None;
    }
    Some(min_rise)
}

fn inset_endpoint(a: Vec3, b: Vec3, inset_mm: f64) -> Vec3 {
    let dx = b.x - a.x;
    let dy = b.y - a.y;
    let dz = b.z - a.z;
    let len = (dx * dx + dy * dy + dz * dz).sqrt();
    if len <= inset_mm + 1e-4 {
        return a;
    }
    let scale = (len - inset_mm) / len;
    Vec3::new(a.x + dx * scale, a.y + dy * scale, a.z + dz * scale)
}

struct RootIndex<'a> {
    roots: &'a [[f64; 2]],
    cell_size: f64,
    buckets: HashMap<(i64, i64), Vec<usize>>,
    grid_occupied: Option<HashSet<(i64, i64)>>,
}

impl<'a> RootIndex<'a> {
    fn new(roots: &'a [[f64; 2]], min_spacing_mm: f64, grid: Option<&DoglegGridDto>) -> Self {
        let cell_size = min_spacing_mm.max(2.0);
        let mut buckets: HashMap<(i64, i64), Vec<usize>> = HashMap::new();
        for (i, r) in roots.iter().enumerate() {
            let cx = (r[0] / cell_size).floor() as i64;
            let cy = (r[1] / cell_size).floor() as i64;
            buckets.entry((cx, cy)).or_default().push(i);
        }
        let grid_occupied = grid.and_then(|g| {
            if g.enabled && g.spacing_mm > 0.0 {
                let mut set = HashSet::with_capacity(roots.len());
                for r in roots {
                    set.insert((
                        snap_to_grid_index(r[0], g.spacing_mm),
                        snap_to_grid_index(r[1], g.spacing_mm),
                    ));
                }
                Some(set)
            } else {
                None
            }
        });
        Self {
            roots,
            cell_size,
            buckets,
            grid_occupied,
        }
    }

    fn is_too_close(&self, x: f64, y: f64, min_spacing_mm: f64, grid: Option<&DoglegGridDto>) -> bool {
        if self.roots.is_empty() {
            return false;
        }
        if let Some(g) = grid {
            if g.enabled && g.spacing_mm > 0.0 {
                if let Some(ref set) = self.grid_occupied {
                    return set.contains(&(
                        snap_to_grid_index(x, g.spacing_mm),
                        snap_to_grid_index(y, g.spacing_mm),
                    ));
                }
            }
        }
        let min_sq = min_spacing_mm * min_spacing_mm;
        let cx = (x / self.cell_size).floor() as i64;
        let cy = (y / self.cell_size).floor() as i64;
        let span = (min_spacing_mm / self.cell_size).ceil() as i64;
        for ox in -span..=span {
            for oy in -span..=span {
                if let Some(bucket) = self.buckets.get(&(cx + ox, cy + oy)) {
                    for &idx in bucket {
                        let r = self.roots[idx];
                        let dx = x - r[0];
                        let dy = y - r[1];
                        if dx * dx + dy * dy < min_sq {
                            return true;
                        }
                    }
                }
            }
        }
        false
    }

    fn nearest_root_dist_sq(&self, rx: f64, ry: f64) -> f64 {
        if self.roots.is_empty() {
            return 0.0;
        }
        let mut best = f64::INFINITY;
        for r in self.roots {
            let dx = rx - r[0];
            let dy = ry - r[1];
            let d2 = dx * dx + dy * dy;
            if d2 < best {
                best = d2;
            }
        }
        best
    }
}

fn find_offset_silhouette_route(
    geom: &PreparedGeometry,
    query: &DoglegRouteQueryDto,
    root_index: &RootIndex<'_>,
    grid: Option<&DoglegGridDto>,
    min_trunk_spacing_mm: f64,
) -> Option<DoglegEscapeRouteDto> {
    let socket_pos = query.socket_pos;
    let clamped_root_top_z = query.root_top_z_mm.max(0.8);
    let min_bend_z = (clamped_root_top_z + 0.30).max(0.8);
    let min_socket_z = min_bend_z + 0.75;
    if socket_pos.z < min_socket_z {
        return None;
    }

    let base_max_angle_deg = query.max_angle_from_vertical_deg.clamp(45.0, 80.0);
    let shaft_dia_mm = (query.shaft_radius_mm * 2.0).max(0.4);
    let max_actual_h = if socket_pos.z >= 14.0 {
        (socket_pos.z * base_max_angle_deg.to_radians().tan()).min(16.0)
    } else {
        6.5
    };
    let max_dogleg_span_mm = (if socket_pos.z >= 14.0 {
        MAX_ROUTED_TRUNK_DIAGONAL_SPAN_MM.max(max_actual_h.hypot(socket_pos.z))
    } else {
        MAX_ROUTED_TRUNK_DIAGONAL_SPAN_MM
    })
    .min(max_euler_buckling_span_mm(shaft_dia_mm));
    let bvh_radius_mm = query.shaft_radius_mm.max(0.2);

    let radii: &[f64] = if socket_pos.z < 3.5 {
        &[1.25, 1.8, 2.5, 4.0, 5.0, 6.0]
    } else if socket_pos.z >= 14.0 {
        &[2.5, 4.0, 5.0, 6.0, 8.0, 10.0, 12.0, 14.0, 16.0]
    } else {
        &[2.5, 4.0, 5.0, 6.0]
    };
    let min_actual_h = if socket_pos.z < 3.5 { 1.0 } else { 1.5 };
    let min_rise_floor: f64 = if socket_pos.z < 3.5 { 0.75 } else { 1.0 };

    let search_pass = |pass_grid: Option<&DoglegGridDto>| -> Option<DoglegEscapeRouteDto> {
        for &radius in radii {
            let nominal_rise = min_stable_rise_for_lateral_mm(
                radius,
                base_max_angle_deg,
                max_dogleg_span_mm,
                shaft_dia_mm * 1.19,
            )?;
            let bend_z = socket_pos.z - min_rise_floor.max(nominal_rise);
            if bend_z < min_bend_z - 1e-4 {
                continue;
            }

            let mut best_route: Option<DoglegEscapeRouteDto> = None;
            let mut best_tuck_score = f64::INFINITY;

            for ai in 0..AZIMUTH_COUNT {
                let angle = (ai as f64 / AZIMUTH_COUNT as f64) * std::f64::consts::TAU;
                let mut rx = socket_pos.x + angle.cos() * radius;
                let mut ry = socket_pos.y + angle.sin() * radius;
                if let Some(g) = pass_grid {
                    if g.enabled && g.spacing_mm > 0.0 {
                        rx = snap_to_grid_index(rx, g.spacing_mm) as f64 * g.spacing_mm;
                        ry = snap_to_grid_index(ry, g.spacing_mm) as f64 * g.spacing_mm;
                    }
                }
                let actual_h = (socket_pos.x - rx).hypot(socket_pos.y - ry);
                if actual_h < min_actual_h || actual_h > max_actual_h {
                    continue;
                }
                let Some(actual_min_rise) = min_stable_rise_for_lateral_mm(
                    actual_h,
                    base_max_angle_deg,
                    max_dogleg_span_mm,
                    shaft_dia_mm * 1.19,
                ) else {
                    continue;
                };
                if root_index.is_too_close(rx, ry, min_trunk_spacing_mm, pass_grid) {
                    continue;
                }

                let base_top = Vec3::new(rx, ry, clamped_root_top_z);
                let rise_candidates = [actual_min_rise, actual_min_rise + 2.0];
                let mut chosen_bend_joint: Option<Vec3> = None;

                for rise in rise_candidates {
                    if actual_h.hypot(rise) > max_dogleg_span_mm {
                        continue;
                    }
                    let actual_bend_z = socket_pos.z - min_rise_floor.max(rise);
                    if actual_bend_z < min_bend_z - 1e-4 || actual_bend_z >= socket_pos.z - 0.5 {
                        continue;
                    }
                    let bend_joint = Vec3::new(rx, ry, actual_bend_z);
                    if geometry::is_shaft_blocked(geom, base_top, bend_joint, bvh_radius_mm) {
                        continue;
                    }
                    let inset_socket = inset_endpoint(bend_joint, socket_pos, 0.15);
                    if geometry::is_shaft_blocked(geom, bend_joint, inset_socket, bvh_radius_mm) {
                        continue;
                    }
                    chosen_bend_joint = Some(bend_joint);
                    break;
                }

                let Some(bend_joint) = chosen_bend_joint else {
                    continue;
                };
                let tuck_score = actual_h * 2.0 + root_index.nearest_root_dist_sq(rx, ry).sqrt();
                if tuck_score < best_tuck_score {
                    best_tuck_score = tuck_score;
                    best_route = Some(DoglegEscapeRouteDto {
                        base_pos: Vec3::new(rx, ry, 0.0),
                        bend_joint,
                    });
                }
            }

            if best_route.is_some() {
                return best_route;
            }
        }
        None
    };

    if let Some(primary) = search_pass(grid) {
        return Some(primary);
    }
    if grid.is_some_and(|g| g.enabled && g.spacing_mm > 5.0) {
        return search_pass(None);
    }
    None
}

pub(crate) fn find_offset_silhouette_routes_batch(
    geom: &PreparedGeometry,
    req: &DoglegRoutesBatchRequest,
) -> Vec<Option<DoglegEscapeRouteDto>> {
    let root_index = RootIndex::new(&req.existing_roots, req.min_trunk_spacing_mm, req.grid.as_ref());
    if req.items.len() >= 2 {
        req.items
            .par_iter()
            .map(|item| {
                find_offset_silhouette_route(
                    geom,
                    item,
                    &root_index,
                    req.grid.as_ref(),
                    req.min_trunk_spacing_mm,
                )
            })
            .collect()
    } else {
        req.items
            .iter()
            .map(|item| {
                find_offset_silhouette_route(
                    geom,
                    item,
                    &root_index,
                    req.grid.as_ref(),
                    req.min_trunk_spacing_mm,
                )
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{get_or_prepare, get_query_geometry, ClearanceRequest};

    fn box_soup() -> Vec<f32> {
        let mut out = Vec::new();
        let (x0, x1, y0, y1, z0, z1) = (0.0f32, 10.0, 0.0, 10.0, 8.0, 10.0);
        let mut tri = |a: [f32; 3], b: [f32; 3], c: [f32; 3]| {
            out.extend_from_slice(&a);
            out.extend_from_slice(&b);
            out.extend_from_slice(&c);
        };
        tri([x0, y0, z1], [x1, y0, z1], [x1, y1, z1]);
        tri([x0, y0, z1], [x1, y1, z1], [x0, y1, z1]);
        tri([x0, y0, z0], [x1, y1, z0], [x1, y0, z0]);
        tri([x0, y0, z0], [x0, y1, z0], [x1, y1, z0]);
        tri([x0, y0, z0], [x0, y0, z1], [x0, y1, z1]);
        tri([x0, y0, z0], [x0, y1, z1], [x0, y1, z0]);
        tri([x1, y0, z0], [x1, y1, z0], [x1, y1, z1]);
        tri([x1, y0, z0], [x1, y1, z1], [x1, y0, z1]);
        tri([x0, y0, z0], [x1, y0, z0], [x1, y0, z1]);
        tri([x0, y0, z0], [x1, y0, z1], [x0, y0, z1]);
        tri([x0, y1, z0], [x0, y1, z1], [x1, y1, z1]);
        tri([x0, y1, z0], [x1, y1, z1], [x1, y1, z0]);
        out
    }

    #[test]
    fn finds_clear_route_and_rejects_too_low() {
        let soup = box_soup();
        let key = "dogleg-test-key";
        get_or_prepare(
            key,
            "mesh-dogleg",
            &soup,
            0.5,
            1,
            100_000,
            1.0,
            &[ClearanceRequest {
                clearance_mm: 0.5,
                cell_mm: 0.25,
            }],
        );
        let geom = get_query_geometry(key).expect("geometry prepared");
        let req = DoglegRoutesBatchRequest {
            cache_key: key.to_string(),
            items: vec![
                DoglegRouteQueryDto {
                    socket_pos: Vec3::new(5.0, 5.0, 7.5),
                    shaft_radius_mm: 0.5,
                    max_angle_from_vertical_deg: 45.0,
                    root_top_z_mm: 0.8,
                },
                DoglegRouteQueryDto {
                    socket_pos: Vec3::new(5.0, 5.0, 1.0),
                    shaft_radius_mm: 0.5,
                    max_angle_from_vertical_deg: 45.0,
                    root_top_z_mm: 0.8,
                },
            ],
            existing_roots: vec![],
            grid: None,
            min_trunk_spacing_mm: 1.5,
        };
        let routes = find_offset_silhouette_routes_batch(&geom, &req);
        assert_eq!(routes.len(), 2);
        assert!(routes[0].is_some(), "clear elevated socket should find a dogleg route");
        assert!(routes[1].is_none(), "low socket below min_socket_z should return None");
    }
}
