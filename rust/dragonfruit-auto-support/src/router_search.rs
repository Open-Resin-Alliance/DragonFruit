//! Native parity implementation of the router's one-joint escape search.
//!
//! The worker still owns routing policy, sockets, cone gates, and fallbacks.
//! This module only answers the probe-heavy `findEscapeJoint` walk over the
//! same signed-distance lattice and column-clearance maps the JS `SDFCache`
//! exposes, including the roots-volume base fit check.

use std::collections::HashMap;

use dragonfruit_mesh_core::bvh::closest_point_on_triangle;
use dragonfruit_mesh_core::mesh::Vec3;
use serde::{Deserialize, Serialize};

use crate::{get_query_geometry, PreparedGeometry};

const MARCH_DISTANCE_BOUND_MM: f64 = 8.0;
const MAX_PROBES: u32 = 900;
const ROOT_MEMO_STEP_MM: f64 = 0.05;
const ROOTS_PERIMETER_SAMPLES: u32 = 16;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RootsOptions {
    pub disk_height_mm: f64,
    pub cone_height_mm: f64,
    pub roots_radius_mm: f64,
    pub shaft_radius_mm: f64,
    pub safety_mm: f64,
    pub perimeter_samples: u32,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EscapeJointRequest {
    pub cache_key: String,
    pub socket: [f64; 3],
    pub root_top_z: f64,
    pub clearance_mm: f64,
    pub max_lateral_mm: f64,
    pub step_mm: f64,
    pub lean_deg: f64,
    pub sin_lean: f64,
    pub cos_lean: f64,
    pub min_vertical_leg_mm: f64,
    pub directions: Vec<[f64; 2]>,
    pub roots: RootsOptions,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EscapeJointResponse {
    pub status: u32,
    pub outcome: String,
    pub joint: Option<[f64; 3]>,
    pub lean_from_vertical_deg: f64,
    pub lateral_mm: f64,
    pub direction_index: Option<u32>,
    pub probes: u32,
    pub roots_checks: u32,
    pub roots_samples: u32,
    pub solve_ms: f64,
}

pub fn empty_response(status: u32, outcome: &str) -> EscapeJointResponse {
    EscapeJointResponse {
        status,
        outcome: outcome.to_string(),
        joint: None,
        lean_from_vertical_deg: 0.0,
        lateral_mm: 0.0,
        direction_index: None,
        probes: 0,
        roots_checks: 0,
        roots_samples: 0,
        solve_ms: 0.0,
    }
}

fn js_round(value: f64) -> i64 {
    (value + 0.5).floor() as i64
}

fn finite(value: f64) -> bool {
    value.is_finite()
}

impl PreparedGeometry {
    fn grid_value(&self, qx: i64, qy: i64, qz: i64) -> Option<f64> {
        let grid = self.grid.as_ref()?;
        let ix = qx - grid.min_qx as i64;
        let iy = qy - grid.min_qy as i64;
        let iz = qz - grid.min_qz as i64;
        if ix < 0
            || ix >= grid.nx as i64
            || iy < 0
            || iy >= grid.ny as i64
            || iz < 0
            || iz >= grid.nz as i64
        {
            return None;
        }
        let index = ((iz as usize * grid.ny + iy as usize) * grid.nx + ix as usize) as usize;
        Some(grid.values[index] as f64)
    }

    fn segment_intersects_expanded_bounds(
        &self,
        ax: f64,
        ay: f64,
        az: f64,
        bx: f64,
        by: f64,
        bz: f64,
        margin: f64,
    ) -> bool {
        ax.min(bx) <= self.max.x as f64 + margin
            && ax.max(bx) >= self.min.x as f64 - margin
            && ay.min(by) <= self.max.y as f64 + margin
            && ay.max(by) >= self.min.y as f64 - margin
            && az.min(bz) <= self.max.z as f64 + margin
            && az.max(bz) >= self.min.z as f64 - margin
    }

    pub(crate) fn exact_signed_distance_at(&self, x: f64, y: f64, z: f64, max_distance: f64) -> f64 {
        let max_f32 = if max_distance.is_finite() {
            max_distance as f32
        } else {
            f32::INFINITY
        };
        let q = Vec3::new(x as f32, y as f32, z as f32);
        let Some((distance_sq, face)) = self.bvh.nearest_triangle_within(&self.mesh, q, max_f32)
        else {
            return f64::INFINITY;
        };
        let mut distance = (distance_sq as f64).sqrt();
        if max_distance.is_finite() && distance > max_distance {
            return f64::INFINITY;
        }
        if distance > 1e-6 {
            let [a, b, c] = self.mesh.tri_positions(face);
            let normal = b.sub(a).cross(c.sub(a));
            let closest = closest_point_on_triangle(q, a, b, c);
            let delta = q.sub(closest);
            if (delta.dot(normal) as f64) * (self.determinant_sign as f64) < 0.0 {
                distance = -distance;
            }
        }
        distance
    }

    fn distance_at_quantized(&self, qx: i64, qy: i64, qz: i64) -> f64 {
        if let Some(value) = self.grid_value(qx, qy, qz) {
            return value;
        }
        let cs = self.cell_size_mm as f64;
        self.exact_signed_distance_at(
            qx as f64 * cs,
            qy as f64 * cs,
            qz as f64 * cs,
            f64::INFINITY,
        )
    }

    fn bounded_distance_at_quantized(&self, qx: i64, qy: i64, qz: i64, bound: f64) -> f64 {
        if let Some(value) = self.grid_value(qx, qy, qz) {
            return value.min(bound);
        }
        let cs = self.cell_size_mm as f64;
        let exact =
            self.exact_signed_distance_at(qx as f64 * cs, qy as f64 * cs, qz as f64 * cs, bound);
        if exact.is_infinite() || exact > bound {
            bound
        } else {
            exact
        }
    }

    fn exact_bounded_distance(&self, x: f64, y: f64, z: f64, bound: f64) -> f64 {
        let exact = self.exact_signed_distance_at(x, y, z, bound);
        if exact.is_infinite() || exact > bound {
            bound
        } else {
            exact
        }
    }

    fn distance_at(&self, x: f64, y: f64, z: f64) -> f64 {
        let cs = self.cell_size_mm as f64;
        self.distance_at_quantized(js_round(x / cs), js_round(y / cs), js_round(z / cs))
    }

    fn column_map_verdict(&self, clearance: f64, x: f64, y: f64, z1: f64, z2: f64) -> bool {
        let Some(map) = self
            .column_maps
            .iter()
            .find(|map| (map.clearance_mm as f64 - clearance).abs() <= 1e-6)
        else {
            return false;
        };
        let cell = map.cell_mm as f64;
        if !(cell > 0.0) {
            return false;
        }
        let ix = ((x - map.origin_x as f64) / cell).floor();
        let iy = ((y - map.origin_y as f64) / cell).floor();
        if ix < 0.0 || iy < 0.0 || ix >= map.width as f64 || iy >= map.height as f64 {
            return false;
        }
        let index = iy as usize * map.width + ix as usize;
        let lo = map.lowest_z[index] as f64;
        if !lo.is_finite() {
            return false;
        }
        let bottom = z1.min(z2);
        let top = z1.max(z2);
        lo >= bottom && lo <= top
    }

    fn march_sample(&self, px: f64, py: f64, pz: f64, clearance: f64) -> f64 {
        let cs = self.cell_size_mm as f64;
        let qx = js_round(px / cs);
        let qy = js_round(py / cs);
        let qz = js_round(pz / cs);
        let base = self.bounded_distance_at_quantized(qx, qy, qz, MARCH_DISTANCE_BOUND_MM);
        let lx = qx as f64 * cs - px;
        let ly = qy as f64 * cs - py;
        let lz = qz as f64 * cs - pz;
        let gap = (lx * lx + ly * ly + lz * lz).sqrt();
        if base + gap < clearance {
            return -1.0;
        }
        if base - gap >= clearance {
            return base - gap - clearance;
        }
        let exact = self.exact_bounded_distance(px, py, pz, clearance.max(gap - base) + 0.001);
        if exact < clearance {
            -1.0
        } else {
            exact - clearance
        }
    }

    pub(crate) fn segment_blocked(
        &self,
        ax: f64,
        ay: f64,
        az: f64,
        bx: f64,
        by: f64,
        bz: f64,
        clearance: f64,
    ) -> bool {
        if ax == bx && ay == by && self.column_map_verdict(clearance, ax, ay, az, bz) {
            return true;
        }
        let dx = bx - ax;
        let dy = by - ay;
        let dz = bz - az;
        let len = (dx * dx + dy * dy + dz * dz).sqrt();
        if len < 0.01 {
            return self.march_sample(ax, ay, az, clearance) < 0.0;
        }
        if !self.segment_intersects_expanded_bounds(ax, ay, az, bx, by, bz, clearance) {
            return false;
        }
        let inv_len = 1.0 / len;
        let ux = dx * inv_len;
        let uy = dy * inv_len;
        let uz = dz * inv_len;
        let cs = self.cell_size_mm as f64;
        let min_step = cs * 0.9;
        let max_iter = 8usize.max((len / min_step).ceil() as usize + 2);
        let mut t = 0.0;
        for _ in 0..max_iter {
            let advance = self.march_sample(ax + ux * t, ay + uy * t, az + uz * t, clearance);
            if advance < 0.0 {
                return true;
            }
            t += if advance > min_step {
                advance
            } else {
                min_step
            };
            if t >= len {
                break;
            }
        }
        self.march_sample(bx, by, bz, clearance) < 0.0
    }

    pub(crate) fn column_blocked(&self, x: f64, y: f64, z_top: f64, z_bot: f64, clearance: f64) -> bool {
        if self.column_map_verdict(clearance, x, y, z_top, z_bot) {
            return true;
        }
        let len = (z_top - z_bot).abs();
        if len < 0.01 {
            return self.march_sample(x, y, z_top, clearance) < 0.0;
        }
        if !self.segment_intersects_expanded_bounds(x, y, z_top, x, y, z_bot, clearance) {
            return false;
        }
        let cs = self.cell_size_mm as f64;
        let qx = js_round(x / cs);
        let qy = js_round(y / cs);
        let lx = qx as f64 * cs - x;
        let ly = qy as f64 * cs - y;
        let step_z = (z_bot - z_top) / len;
        let min_step = cs * 0.9;
        let max_iter = 8usize.max((len / min_step).ceil() as usize + 2);
        let mut travelled = 0.0;
        for _ in 0..max_iter {
            let z = z_top + step_z * travelled;
            let qz = js_round(z / cs);
            let base = self.bounded_distance_at_quantized(qx, qy, qz, MARCH_DISTANCE_BOUND_MM);
            let lz = qz as f64 * cs - z;
            let gap = (lx * lx + ly * ly + lz * lz).sqrt();
            if base + gap < clearance {
                return true;
            }
            let advance = if base - gap >= clearance {
                base - gap - clearance
            } else {
                let exact = self.exact_bounded_distance(x, y, z, clearance.max(gap - base) + 0.001);
                if exact < clearance {
                    return true;
                }
                exact - clearance
            };
            travelled += if advance > min_step {
                advance
            } else {
                min_step
            };
            if travelled >= len {
                break;
            }
        }
        self.march_sample(x, y, z_bot, clearance) < 0.0
    }

    pub(crate) fn roots_volume_blocked(
        &self,
        x: f64,
        y: f64,
        roots: &RootsOptions,
        counters: &mut SearchCounters,
    ) -> bool {
        counters.roots_checks += 1;
        let root_top_z = roots.disk_height_mm + roots.cone_height_mm;
        let z_slices = (root_top_z / self.cell_size_mm as f64).ceil().max(4.0) as i32;
        let perimeter = if roots.perimeter_samples > 0 {
            roots.perimeter_samples
        } else {
            ROOTS_PERIMETER_SAMPLES
        };
        for slice in 0..=z_slices {
            let z = (slice as f64 / z_slices as f64) * root_top_z;
            let radius_at_z = if z <= roots.disk_height_mm {
                roots.roots_radius_mm
            } else {
                roots.roots_radius_mm
                    + ((z - roots.disk_height_mm) / roots.cone_height_mm.max(1e-6))
                        * (roots.shaft_radius_mm - roots.roots_radius_mm)
            };
            counters.roots_samples += 1;
            let center_dist = self.distance_at(x, y, z);
            if center_dist >= radius_at_z + roots.safety_mm {
                continue;
            }
            if center_dist < roots.safety_mm {
                return true;
            }
            for i in 0..perimeter {
                let angle = (i as f64 / perimeter as f64) * std::f64::consts::TAU;
                counters.roots_samples += 1;
                if self.distance_at(
                    x + angle.cos() * radius_at_z,
                    y + angle.sin() * radius_at_z,
                    z,
                ) < roots.safety_mm
                {
                    return true;
                }
            }
        }
        false
    }
}

#[derive(Default)]
pub(crate) struct SearchCounters {
    pub(crate) roots_checks: u32,
    pub(crate) roots_samples: u32,
}

#[derive(Clone, Copy)]
pub(crate) struct BestJoint {
    pub(crate) joint: [f64; 3],
    pub(crate) lean_from_vertical_deg: f64,
    pub(crate) lateral_mm: f64,
    pub(crate) direction_index: u32,
}

pub(crate) struct SearchResult {
    pub(crate) joint: Option<BestJoint>,
    pub(crate) probes: u32,
    pub(crate) outcome: &'static str,
    pub(crate) counters: SearchCounters,
}

pub(crate) fn find_escape_joint(
    geometry: &PreparedGeometry,
    request: &EscapeJointRequest,
) -> SearchResult {
    let mut probes: u32 = 0;
    let mut counters = SearchCounters::default();
    let socket = request.socket;
    let root_top_z = request.root_top_z;
    let clearance = request.clearance_mm;
    let max_lateral = request
        .max_lateral_mm
        .min(socket[2] - root_top_z - request.min_vertical_leg_mm);
    if !(max_lateral > 0.0) || request.directions.is_empty() {
        return SearchResult {
            joint: None,
            probes,
            outcome: "no-direction",
            counters,
        };
    }

    let mut roots_memo: HashMap<(i64, i64), bool> = HashMap::new();
    let mut base_fits = |x: f64, y: f64, counters: &mut SearchCounters| -> bool {
        let key = (
            js_round(x / ROOT_MEMO_STEP_MM),
            js_round(y / ROOT_MEMO_STEP_MM),
        );
        if let Some(blocked) = roots_memo.get(&key) {
            return !*blocked;
        }
        let blocked = geometry.roots_volume_blocked(x, y, &request.roots, counters);
        roots_memo.insert(key, blocked);
        !blocked
    };

    let mut best: Option<BestJoint> = None;
    for (direction_index, direction) in request.directions.iter().enumerate() {
        let lateral_limit = best.map_or(max_lateral, |entry| entry.lateral_mm);
        let max_travel = lateral_limit / request.sin_lean;
        let mut travelled = request.step_mm;
        let mut previous = socket;
        while travelled <= max_travel {
            if probes >= MAX_PROBES {
                return match best {
                    Some(found) => SearchResult {
                        joint: Some(found),
                        probes,
                        outcome: "found",
                        counters,
                    },
                    None => SearchResult {
                        joint: None,
                        probes,
                        outcome: "probe-budget",
                        counters,
                    },
                };
            }
            let lateral = travelled * request.sin_lean;
            if best.is_some_and(|entry| lateral >= entry.lateral_mm) {
                break;
            }
            let point = [
                socket[0] + lateral * direction[0],
                socket[1] + lateral * direction[1],
                socket[2] - travelled * request.cos_lean,
            ];
            if point[2] <= root_top_z + request.min_vertical_leg_mm {
                break;
            }
            probes += 1;
            if geometry.segment_blocked(
                previous[0],
                previous[1],
                previous[2],
                point[0],
                point[1],
                point[2],
                clearance,
            ) {
                break;
            }
            probes += 1;
            if !geometry.column_blocked(point[0], point[1], point[2], root_top_z, clearance)
                && base_fits(point[0], point[1], &mut counters)
            {
                best = Some(BestJoint {
                    joint: point,
                    lean_from_vertical_deg: request.lean_deg,
                    lateral_mm: lateral,
                    direction_index: direction_index as u32,
                });
                break;
            }
            previous = point;
            travelled += request.step_mm;
        }
    }
    SearchResult {
        joint: best,
        probes,
        outcome: if best.is_some() {
            "found"
        } else {
            "never-cleared"
        },
        counters,
    }
}

/// Search a cached native precompute entry for one escape joint.
pub fn search_cached(cache_key: &str, request: &EscapeJointRequest) -> EscapeJointResponse {
    let started = std::time::Instant::now();
    let valid_numbers = request.socket.iter().all(|value| finite(*value))
        && finite(request.root_top_z)
        && finite(request.clearance_mm)
        && finite(request.max_lateral_mm)
        && finite(request.step_mm)
        && finite(request.lean_deg)
        && finite(request.sin_lean)
        && finite(request.cos_lean)
        && request.sin_lean > 0.0
        && finite(request.min_vertical_leg_mm)
        && finite(request.roots.disk_height_mm)
        && finite(request.roots.cone_height_mm)
        && finite(request.roots.roots_radius_mm)
        && finite(request.roots.shaft_radius_mm)
        && finite(request.roots.safety_mm);
    if !valid_numbers {
        return empty_response(3, "bad-request");
    }
    let Some(geometry) = get_query_geometry(cache_key) else {
        return empty_response(2, "native-cache-miss");
    };
    let result = find_escape_joint(&geometry, request);
    EscapeJointResponse {
        status: 0,
        outcome: result.outcome.to_string(),
        joint: result.joint.map(|entry| entry.joint),
        lean_from_vertical_deg: result
            .joint
            .map_or(0.0, |entry| entry.lean_from_vertical_deg),
        lateral_mm: result.joint.map_or(0.0, |entry| entry.lateral_mm),
        direction_index: result.joint.map(|entry| entry.direction_index),
        probes: result.probes,
        roots_checks: result.counters.roots_checks,
        roots_samples: result.counters.roots_samples,
        solve_ms: started.elapsed().as_secs_f64() * 1000.0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use dragonfruit_mesh_core::bvh::Bvh;
    use dragonfruit_mesh_core::mesh::IndexedMesh;

    fn box_soup() -> Vec<f32> {
        let mut out = Vec::new();
        let (x0, x1, y0, y1, z0, z1) = (0.0f32, 10.0, 0.0, 10.0, 0.0, 2.0);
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

    fn search_box_soup() -> Vec<f32> {
        let (x0, x1, y0, y1, z0, z1) = (-3.0f32, 5.0, -5.0, 5.0, 0.0, 12.0);
        let mut out = Vec::new();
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

    fn escape_request(cache_key: &str) -> EscapeJointRequest {
        EscapeJointRequest {
            cache_key: cache_key.to_string(),
            socket: [0.0, 0.0, 20.0],
            root_top_z: 0.0,
            clearance_mm: 0.98,
            max_lateral_mm: 48.0,
            step_mm: 0.5,
            lean_deg: 45.0,
            sin_lean: std::f64::consts::FRAC_1_SQRT_2,
            cos_lean: std::f64::consts::FRAC_1_SQRT_2,
            min_vertical_leg_mm: 1.0,
            directions: vec![[1.0, 0.0], [-1.0, 0.0], [0.0, 1.0], [0.0, -1.0]],
            roots: RootsOptions {
                disk_height_mm: 0.5,
                cone_height_mm: 1.5,
                roots_radius_mm: 0.1,
                shaft_radius_mm: 0.05,
                safety_mm: 0.1,
                perimeter_samples: 16,
            },
        }
    }

    #[test]
    fn cached_escape_search_finds_nearest_clear_column() {
        let key = "router-test-find";
        let request = escape_request(key);
        crate::get_or_prepare(
            key,
            "router-test-mesh",
            &search_box_soup(),
            0.5,
            2,
            100_000,
            1.0,
            &[crate::ClearanceRequest {
                clearance_mm: 0.98,
                cell_mm: 0.2,
            }],
        );
        let response = search_cached(key, &request);
        assert_eq!(response.status, 0);
        assert_eq!(response.outcome, "found");
        let joint = response.joint.expect("joint");
        assert!(joint[0] < 0.0, "escapes to the nearer -x column: {joint:?}");
        assert!(
            response.lateral_mm > 3.5 && response.lateral_mm < 4.6,
            "{:?}",
            response.lateral_mm
        );
        assert_eq!(response.direction_index, Some(1));
    }

    #[test]
    fn cached_escape_search_reports_miss_and_bad_request() {
        let miss = search_cached(
            "router-test-missing",
            &escape_request("router-test-missing"),
        );
        assert_eq!(miss.status, 2);
        let mut invalid = escape_request("router-test-find");
        invalid.sin_lean = 0.0;
        let bad = search_cached("router-test-find", &invalid);
        assert_eq!(bad.status, 3);
    }

    #[test]
    fn exact_distance_without_grid_works() {
        let soup = box_soup();
        let mesh = IndexedMesh::from_triangle_soup(&soup, 1e-5);
        let bvh = Bvh::build(&mesh);
        let geometry = PreparedGeometry {
            cache_id: 1,
            cell_size_mm: 0.5,
            mesh,
            bvh,
            grid: None,
            column_maps: vec![],
            min: Vec3::new(0.0, 0.0, 0.0),
            max: Vec3::new(10.0, 10.0, 2.0),
            determinant_sign: 1.0,
        };
        assert!(
            (geometry.exact_signed_distance_at(5.0, 5.0, 5.0, f64::INFINITY) - 3.0).abs() < 1e-4
        );
        assert!(
            (geometry.exact_signed_distance_at(5.0, 5.0, 1.0, f64::INFINITY) + 1.0).abs() < 1e-4
        );
        assert!(geometry.bounded_distance_at_quantized(10, 10, 10, 8.0) > 0.4);
        assert!(geometry.bounded_distance_at_quantized(10, 10, 2, 8.0) < 0.0);
    }
}
