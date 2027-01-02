//! Native voxel coverage and surface-bridge checks for auto-support.
//!
//! Mirrors the worker's `visitVoxelCoverage` / `hasSolidSurfaceBridge`
//! predicates against the world-space mesh already held by the precompute
//! cache. The planner still owns placement and policy; this module only
//! answers how much of a footprint a set of tips covers.

use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::{Arc, OnceLock};

const COVERAGE_MAGIC: u32 = 0x5643_5341; // "ASCV"
const COVERAGE_BATCH_MAGIC: u32 = 0x4256_4341; // "ACVB"
const COVERAGE_SHARED_BATCH_MAGIC: u32 = 0x5356_4341; // "ACVS"
const RESPONSE_HEADER_BYTES: usize = 8;

use dragonfruit_mesh_core::bvh::closest_point_on_triangle;
use dragonfruit_mesh_core::mesh::Vec3;
use rayon::prelude::*;

use crate::{get_query_geometry, PreparedGeometry};

const TIP_COVERAGE_RADIUS_MM: f64 = 3.0;
const MAX_INFLUENCE_GROWTH_MM: f64 = 3.0;
const MAX_FREE_SPAN_MM: f64 = 10.0;
const SPAN_BUCKET_MM: f64 = 2.5;
const SPAN_MAX_RING: i32 = 4;
const SPAN_PLATE_EPSILON_MM: f64 = 0.5;
const SPAN_MAX_FLAT_GRID_CELLS: usize = 65_536;

#[derive(Clone, Debug)]
pub struct CoverageQuery {
    pub radius_mm: f32,
    pub z_offset_mm: f32,
    pub angle_deg: f32,
    pub base_z: f32,
    pub area_mm2: f32,
    pub source_overhang: bool,
    pub need_uncovered: bool,
    pub need_longest_span: bool,
    pub xy: Vec<f32>,
    pub z: Option<Vec<f32>>,
}

#[derive(Clone, Debug, Default)]
pub struct CoverageOutput {
    pub coverage: f32,
    pub uncovered_x: Vec<f32>,
    pub uncovered_y: Vec<f32>,
    pub uncovered_z: Vec<f32>,
    pub uncovered_count: usize,
    pub need_longest_span: bool,
    pub longest_span_mm: f32,
    pub longest_span_cell: [f32; 3],
}

fn influence_radius_mm(diff_z: f64) -> f64 {
    let z = diff_z.max(0.0);
    const KNOTS: [(f64, f64); 4] = [(0.0, 3.0), (3.9, 4.0), (15.0, 5.0), (40.0, 6.0)];
    if z <= KNOTS[0].0 {
        return KNOTS[0].1;
    }
    for i in 1..KNOTS.len() {
        if z <= KNOTS[i].0 {
            let (z0, r0) = KNOTS[i - 1];
            let (z1, r1) = KNOTS[i];
            return r0 + ((r1 - r0) * (z - z0)) / (z1 - z0);
        }
    }
    KNOTS[KNOTS.len() - 1].1
}

fn upward_growth_scale(angle_deg: f64) -> f64 {
    if angle_deg <= 25.0 {
        0.0
    } else if angle_deg >= 35.0 {
        1.0
    } else {
        (angle_deg - 25.0) / 10.0
    }
}

fn cover_radius_sq(vz: f64, tip_z: f64, radius_mm: f64, angle_deg: f64) -> f64 {
    let scale = upward_growth_scale(angle_deg);
    let max_tip_above_voxel_mm = if angle_deg <= 25.0 { 0.20 } else { 0.30 };
    if tip_z - vz > max_tip_above_voxel_mm {
        return -1.0;
    }
    if scale == 0.0 {
        return radius_mm * radius_mm;
    }
    let growth =
        scale * (1.5f64.min(0.0f64.max(influence_radius_mm(vz - tip_z) - TIP_COVERAGE_RADIUS_MM)));
    let r = radius_mm + growth;
    r * r
}

fn tri_normal(geom: &PreparedGeometry, face: u32, out: &mut Vec3) -> bool {
    let [a, b, c] = geom.mesh.tri_positions(face);
    let ab = b.sub(a);
    let ac = c.sub(a);
    let n = ab.cross(ac);
    let len_sq = n.x * n.x + n.y * n.y + n.z * n.z;
    if !len_sq.is_finite() || len_sq <= 1e-24 {
        return false;
    }
    let scale = geom.determinant_sign / len_sq.sqrt();
    *out = Vec3::new(n.x * scale, n.y * scale, n.z * scale);
    true
}

fn ray_normal(geom: &PreparedGeometry, face: u32) -> Option<Vec3> {
    let mut normal = Vec3::ZERO;
    tri_normal(geom, face, &mut normal).then_some(normal)
}

fn js_round(value: f64) -> i64 {
    (value + 0.5).floor() as i64
}

fn unsigned_lower_bound(geom: &PreparedGeometry, px: f64, py: f64, pz: f64) -> f64 {
    let Some(grid) = geom.grid.as_ref() else {
        return f64::NEG_INFINITY;
    };
    let cs = grid.cell_size_mm as f64;
    if !(cs > 0.0) {
        return f64::NEG_INFINITY;
    }
    let qx = js_round(px / cs);
    let qy = js_round(py / cs);
    let qz = js_round(pz / cs);
    let ix = qx - grid.min_qx as i64;
    let iy = qy - grid.min_qy as i64;
    let iz = qz - grid.min_qz as i64;
    if ix < 0
        || iy < 0
        || iz < 0
        || ix >= grid.nx as i64
        || iy >= grid.ny as i64
        || iz >= grid.nz as i64
    {
        return f64::NEG_INFINITY;
    }
    let value = grid.values[(iz as usize * grid.ny + iy as usize) * grid.nx + ix as usize] as f64;
    let dx = px - qx as f64 * cs;
    let dy = py - qy as f64 * cs;
    let dz = pz - qz as f64 * cs;
    value.abs() - (dx * dx + dy * dy + dz * dz).sqrt()
}

thread_local! {
    // Mirrors the worker's per-run SolidSurfaceBridgeCache: quantized chord
    // endpoints are stable across coverage/closure/gap-fill queries when the
    // support tips and voxel grid have not changed. Per-thread so parallel
    // batch queries do not contend on a shared lock.
    static BRIDGE_CACHE: RefCell<HashMap<(u64, [i32; 6]), bool>> = RefCell::new(HashMap::new());
}

pub(crate) fn has_solid_surface_bridge_at(
    geom: &PreparedGeometry,
    a: [f64; 3],
    b: [f64; 3],
) -> bool {
    has_solid_surface_bridge(
        geom,
        a[0] as f32,
        a[1] as f32,
        a[2] as f32,
        b[0] as f32,
        b[1] as f32,
        b[2] as f32,
    )
}

fn has_solid_surface_bridge(
    geom: &PreparedGeometry,
    ax: f32,
    ay: f32,
    az: f32,
    bx: f32,
    by: f32,
    bz: f32,
) -> bool {
    let key = (
        geom.cache_id,
        [
            js_round(ax as f64 * 4.0) as i32,
            js_round(ay as f64 * 4.0) as i32,
            js_round(az as f64 * 4.0) as i32,
            js_round(bx as f64 * 4.0) as i32,
            js_round(by as f64 * 4.0) as i32,
            js_round(bz as f64 * 4.0) as i32,
        ],
    );
    if let Some(cached) = BRIDGE_CACHE.with(|cell| cell.borrow().get(&key).copied()) {
        return cached;
    }
    let result = has_solid_surface_bridge_uncached(geom, ax, ay, az, bx, by, bz);
    BRIDGE_CACHE.with(|cell| {
        let mut cache = cell.borrow_mut();
        if cache.len() >= 250_000 {
            cache.clear();
        }
        cache.insert(key, result);
    });
    result
}

fn has_solid_surface_bridge_uncached(
    geom: &PreparedGeometry,
    ax: f32,
    ay: f32,
    az: f32,
    bx: f32,
    by: f32,
    bz: f32,
) -> bool {
    let dx = bx - ax;
    let dy = by - ay;
    let dz = bz - az;
    let len = ((dx * dx) as f64 + (dy * dy) as f64 + (dz * dz) as f64).sqrt();
    if !len.is_finite() || len <= 0.25 {
        return true;
    }
    let ux = (dx as f64) / len;
    let uy = (dy as f64) / len;
    let uz = (dz as f64) / len;
    let k_max = ((len / 0.28).ceil() as i64 - 1).clamp(3, 12);
    let sag_cap = 0.42f64.min((len * len) / 22.4);
    let inv_k_denom = 1.0 / (k_max + 1) as f64;

    // Fast O(1) SDF grid lower-bound pre-pass: rejects clear air gaps across all
    // interior chord samples before performing any BVH proximity or raycast query.
    for k in 1..=k_max {
        let t = k as f64 * inv_k_denom;
        let px = (ax as f64) + (dx as f64) * t;
        let py = (ay as f64) + (dy as f64) * t;
        let pz = (az as f64) + (dz as f64) * t;
        if unsigned_lower_bound(geom, px, py, pz) > 1.001 {
            return false;
        }
    }

    // Visit samples midpoint-first (bisection order) so non-trivial gaps along the
    // chord fail after 1-2 BVH checks rather than marching linearly from one end.
    let mut order = [0i64; 12];
    let mut order_len = 0usize;
    let mut intervals = [(1i64, k_max); 12];
    let mut head = 0usize;
    let mut tail = 1usize;
    while head < tail {
        let (lo, hi) = intervals[head];
        head += 1;
        let mid = (lo + hi) / 2;
        order[order_len] = mid;
        order_len += 1;
        if mid > lo {
            intervals[tail] = (lo, mid - 1);
            tail += 1;
        }
        if mid < hi {
            intervals[tail] = (mid + 1, hi);
            tail += 1;
        }
    }

    for &k in &order[..order_len] {
        let t = k as f64 * inv_k_denom;
        let px = (ax as f64) + (dx as f64) * t;
        let py = (ay as f64) + (dy as f64) * t;
        let pz = (az as f64) + (dz as f64) * t;
        let tau = 0.035 + 4.0 * t * (1.0 - t) * sag_cap;
        let mut sample_passed = false;

        // Check 1(a): continuous underside/arch surface proximity & orientation.
        if let Some((distance_sq, face)) = geom.bvh.nearest_triangle_within(
            &geom.mesh,
            Vec3::new(px as f32, py as f32, pz as f32),
            tau as f32,
        ) {
            let d = (distance_sq as f64).sqrt();
            let mut normal = Vec3::ZERO;
            if tri_normal(geom, face, &mut normal) {
                let [a, b, c] = geom.mesh.tri_positions(face);
                let q =
                    closest_point_on_triangle(Vec3::new(px as f32, py as f32, pz as f32), a, b, c);
                let ddx = q.x as f64 - px;
                let ddy = q.y as f64 - py;
                let ddz = q.z as f64 - pz;
                if d <= 0.035 && normal.z < -0.05 {
                    sample_passed = true;
                } else if d <= tau
                    && normal.z < -0.15
                    && (ddx * ux + ddy * uy + ddz * uz).abs() <= 0.45 * d + 0.02
                    && (ddx * normal.x as f64 + ddy * normal.y as f64 + ddz * normal.z as f64).abs()
                        >= 0.65 * d
                    && (ddx * normal.x as f64 + ddy * normal.y as f64 + ddz * normal.z as f64).abs()
                        >= 0.65 * d
                {
                    sample_passed = true;
                }
            }
        }

        // Check 1(b): short -Z ray stepping past the top skin for thin convex arches.
        if !sample_passed {
            let origin = Vec3::new(px as f32, py as f32, (pz + tau) as f32);
            let dir = Vec3::new(0.0, 0.0, -1.0);
            let far = (2.0 * tau) as f32;
            let step_eps = (far as f64 * 1e-4).max(1e-9);
            let mut cur_near = 0.0f64;
            for _ in 0..3 {
                if cur_near >= far as f64 {
                    break;
                }
                let shifted = Vec3::new(origin.x, origin.y, origin.z - cur_near as f32);
                let remaining = (far as f64 - cur_near).max(0.0) as f32;
                let Some((dist, face)) = geom
                    .bvh
                    .ray_nearest_face_within(&geom.mesh, shifted, dir, remaining)
                else {
                    break;
                };
                if let Some(normal) = ray_normal(geom, face) {
                    let world_t = cur_near + dist as f64;
                    let hit_z = (pz + tau) - world_t;
                    if (hit_z - pz).abs() <= tau && normal.z < -0.15 {
                        sample_passed = true;
                        break;
                    }
                }
                cur_near += dist as f64 + step_eps;
            }
        }

        // Check 2: deep interior solid body via perturbed -Z and +Z ray parity.
        if !sample_passed {
            let ppx = (px + 1.13e-5) as f32;
            let ppy = (py + 2.47e-5) as f32;
            let origin = Vec3::new(ppx, ppy, pz as f32);
            let down = geom.bvh.ray_nearest_face_within(
                &geom.mesh,
                origin,
                Vec3::new(0.0, 0.0, -1.0),
                f32::INFINITY,
            );
            let mut down_ok = false;
            if let Some((_, face)) = down {
                if let Some(normal) = ray_normal(geom, face) {
                    down_ok = normal.z < -1e-4;
                }
            }
            if down_ok {
                if let Some((_, face)) = geom.bvh.ray_nearest_face_within(
                    &geom.mesh,
                    origin,
                    Vec3::new(0.0, 0.0, 1.0),
                    f32::INFINITY,
                ) {
                    if let Some(normal) = ray_normal(geom, face) {
                        if normal.z > 1e-4 {
                            sample_passed = true;
                        }
                    }
                }
            }
        }

        if !sample_passed {
            return false;
        }
    }
    true
}

fn vertical_ray_z(
    geom: &PreparedGeometry,
    x: f32,
    y: f32,
    z: f32,
    up: bool,
    far_world: f32,
) -> Option<f32> {
    if !(far_world > 0.0) {
        return None;
    }
    let dir = if up {
        Vec3::new(0.0, 0.0, 1.0)
    } else {
        Vec3::new(0.0, 0.0, -1.0)
    };
    let dist = geom
        .bvh
        .ray_nearest_face_within(&geom.mesh, Vec3::new(x, y, z), dir, far_world)?;
    let z_hit = z + if up { dist.0 } else { -dist.0 };
    Some(z_hit)
}

struct TipBuckets {
    cell: f64,
    buckets: HashMap<(i32, i32), Vec<usize>>,
}

impl TipBuckets {
    fn build(tips: &[Vec3], cell: f64) -> Self {
        let mut buckets: HashMap<(i32, i32), Vec<usize>> = HashMap::new();
        for (ti, tip) in tips.iter().enumerate() {
            let key = (
                (tip.x as f64 / cell).floor() as i32,
                (tip.y as f64 / cell).floor() as i32,
            );
            buckets.entry(key).or_default().push(ti);
        }
        Self { cell, buckets }
    }

    fn get(&self, key: (i32, i32)) -> Option<&[usize]> {
        self.buckets.get(&key).map(Vec::as_slice)
    }
}

struct SpanTipGrid {
    min_cx: i32,
    max_cx: i32,
    min_cy: i32,
    max_cy: i32,
    grid_w: usize,
    flat_buckets: Vec<Vec<usize>>,
    min_z_grid: Vec<f32>,
    fallback_buckets: HashMap<(i32, i32), Vec<usize>>,
    use_flat: bool,
}

impl SpanTipGrid {
    fn build(tips: &[Vec3]) -> Self {
        if tips.is_empty() {
            return Self {
                min_cx: 0,
                max_cx: -1,
                min_cy: 0,
                max_cy: -1,
                grid_w: 0,
                flat_buckets: Vec::new(),
                min_z_grid: Vec::new(),
                fallback_buckets: HashMap::new(),
                use_flat: true,
            };
        }
        let mut min_cx = i32::MAX;
        let mut max_cx = i32::MIN;
        let mut min_cy = i32::MAX;
        let mut max_cy = i32::MIN;
        for tip in tips {
            let cx = (tip.x as f64 / SPAN_BUCKET_MM).floor() as i32;
            let cy = (tip.y as f64 / SPAN_BUCKET_MM).floor() as i32;
            min_cx = min_cx.min(cx);
            max_cx = max_cx.max(cx);
            min_cy = min_cy.min(cy);
            max_cy = max_cy.max(cy);
        }
        let width = (max_cx as i64 - min_cx as i64 + 1) as usize;
        let height = (max_cy as i64 - min_cy as i64 + 1) as usize;
        if width > 0 && height > 0 && width.saturating_mul(height) <= SPAN_MAX_FLAT_GRID_CELLS {
            let total = width * height;
            let mut flat_buckets = vec![Vec::new(); total];
            let mut min_z_grid = vec![f32::INFINITY; total];
            for (ti, tip) in tips.iter().enumerate() {
                let cx = (tip.x as f64 / SPAN_BUCKET_MM).floor() as i32;
                let cy = (tip.y as f64 / SPAN_BUCKET_MM).floor() as i32;
                let idx = (cy - min_cy) as usize * width + (cx - min_cx) as usize;
                flat_buckets[idx].push(ti);
                if tip.z < min_z_grid[idx] {
                    min_z_grid[idx] = tip.z;
                }
            }
            Self {
                min_cx,
                max_cx,
                min_cy,
                max_cy,
                grid_w: width,
                flat_buckets,
                min_z_grid,
                fallback_buckets: HashMap::new(),
                use_flat: true,
            }
        } else {
            let mut fallback_buckets: HashMap<(i32, i32), Vec<usize>> = HashMap::new();
            for (ti, tip) in tips.iter().enumerate() {
                let key = (
                    (tip.x as f64 / SPAN_BUCKET_MM).floor() as i32,
                    (tip.y as f64 / SPAN_BUCKET_MM).floor() as i32,
                );
                fallback_buckets.entry(key).or_default().push(ti);
            }
            Self {
                min_cx: 0,
                max_cx: -1,
                min_cy: 0,
                max_cy: -1,
                grid_w: 0,
                flat_buckets: Vec::new(),
                min_z_grid: Vec::new(),
                fallback_buckets,
                use_flat: false,
            }
        }
    }

    fn nearest_below(
        &self,
        geom: &PreparedGeometry,
        tips: &[Vec3],
        x: f64,
        y: f64,
        z_mm: f64,
        cands: &mut Vec<(usize, f64)>,
    ) -> f64 {
        if tips.is_empty() {
            return MAX_FREE_SPAN_MM;
        }
        let cx = (x / SPAN_BUCKET_MM).floor() as i32;
        let cy = (y / SPAN_BUCKET_MM).floor() as i32;
        let max_dist_sq = MAX_FREE_SPAN_MM * MAX_FREE_SPAN_MM;
        let z_limit = z_mm + SPAN_PLATE_EPSILON_MM;
        let close_d2 = 0.35 * 0.35;

        if self.use_flat {
            if cx < self.min_cx - SPAN_MAX_RING
                || cx > self.max_cx + SPAN_MAX_RING
                || cy < self.min_cy - SPAN_MAX_RING
                || cy > self.max_cy + SPAN_MAX_RING
            {
                return MAX_FREE_SPAN_MM;
            }
            let mut best_dist_sq = max_dist_sq;
            let mut found = false;
            let collect_cell = |qx: i32, qy: i32, limit_sq: f64, cands: &mut Vec<(usize, f64)>| {
                if qx < self.min_cx || qx > self.max_cx || qy < self.min_cy || qy > self.max_cy {
                    return;
                }
                let idx = (qy - self.min_cy) as usize * self.grid_w + (qx - self.min_cx) as usize;
                if (self.min_z_grid[idx] as f64) > z_limit {
                    return;
                }
                let bucket = &self.flat_buckets[idx];
                for &ti in bucket {
                    let tip = &tips[ti];
                    if (tip.z as f64) > z_limit {
                        continue;
                    }
                    let ddx = x - tip.x as f64;
                    let ddy = y - tip.y as f64;
                    let d2 = ddx * ddx + ddy * ddy;
                    if d2 < limit_sq {
                        cands.push((ti, d2));
                    }
                }
            };
            for r in 0..=SPAN_MAX_RING {
                if found && r > 0 {
                    let min_ring_dist = (r - 1) as f64 * SPAN_BUCKET_MM;
                    if min_ring_dist * min_ring_dist >= best_dist_sq {
                        break;
                    }
                }
                cands.clear();
                if r == 0 {
                    collect_cell(cx, cy, best_dist_sq, cands);
                } else {
                    for dx in -r..=r {
                        collect_cell(cx + dx, cy - r, best_dist_sq, cands);
                        collect_cell(cx + dx, cy + r, best_dist_sq, cands);
                    }
                    for dy in (-r + 1)..=(r - 1) {
                        collect_cell(cx - r, cy + dy, best_dist_sq, cands);
                        collect_cell(cx + r, cy + dy, best_dist_sq, cands);
                    }
                }
                if cands.is_empty() {
                    continue;
                }
                if cands.len() > 1 {
                    cands.sort_by(|a, b| a.1.total_cmp(&b.1));
                }
                for &(ti, d2) in cands.iter() {
                    if d2 >= best_dist_sq {
                        break;
                    }
                    let tip = &tips[ti];
                    if d2 > close_d2 || (z_mm - tip.z as f64).abs() > 0.25 {
                        if !has_solid_surface_bridge(
                            geom, x as f32, y as f32, z_mm as f32, tip.x, tip.y, tip.z,
                        ) {
                            continue;
                        }
                    }
                    best_dist_sq = d2;
                    found = true;
                    break;
                }
            }
            return if found {
                best_dist_sq.sqrt().min(MAX_FREE_SPAN_MM)
            } else {
                MAX_FREE_SPAN_MM
            };
        }

        cands.clear();
        for dx in -SPAN_MAX_RING..=SPAN_MAX_RING {
            let min_dx = if dx == 0 {
                0.0
            } else {
                (dx.abs() - 1) as f64 * SPAN_BUCKET_MM
            };
            let min_dx_sq = min_dx * min_dx;
            if min_dx_sq >= max_dist_sq {
                continue;
            }
            for dy in -SPAN_MAX_RING..=SPAN_MAX_RING {
                let min_dy = if dy == 0 {
                    0.0
                } else {
                    (dy.abs() - 1) as f64 * SPAN_BUCKET_MM
                };
                if min_dx_sq + min_dy * min_dy >= max_dist_sq {
                    continue;
                }
                let Some(bucket) = self.fallback_buckets.get(&(cx + dx, cy + dy)) else {
                    continue;
                };
                for &ti in bucket {
                    let tip = &tips[ti];
                    if (tip.z as f64) > z_limit {
                        continue;
                    }
                    let ddx = x - tip.x as f64;
                    let ddy = y - tip.y as f64;
                    let d2 = ddx * ddx + ddy * ddy;
                    if d2 < max_dist_sq {
                        cands.push((ti, d2));
                    }
                }
            }
        }
        if cands.is_empty() {
            return MAX_FREE_SPAN_MM;
        }
        if cands.len() > 1 {
            cands.sort_by(|a, b| a.1.total_cmp(&b.1));
        }
        for &(ti, d2) in cands.iter() {
            let tip = &tips[ti];
            if d2 > close_d2 || (z_mm - tip.z as f64).abs() > 0.25 {
                if !has_solid_surface_bridge(
                    geom, x as f32, y as f32, z_mm as f32, tip.x, tip.y, tip.z,
                ) {
                    continue;
                }
            }
            return d2.sqrt().min(MAX_FREE_SPAN_MM);
        }
        MAX_FREE_SPAN_MM
    }
}

fn compute_longest_free_span_cell(
    geom: &PreparedGeometry,
    tips: &[Vec3],
    span_grid: Option<&SpanTipGrid>,
    query: &CoverageQuery,
) -> Option<([f32; 3], f32)> {
    let count = query.xy.len() / 2;
    if count == 0 {
        return None;
    }
    if tips.is_empty() {
        let z0 = query.z.as_ref().map(|zs| zs[0]).unwrap_or(query.base_z);
        return Some(([query.xy[0], query.xy[1], z0], MAX_FREE_SPAN_MM as f32));
    }
    let grid = span_grid?;
    let mut cands: Vec<(usize, f64)> = Vec::with_capacity(16);
    let mut best_span = -1.0f64;
    let mut best_cell = [0.0f32; 3];
    for i in 0..count {
        let vx = query.xy[i * 2];
        let vy = query.xy[i * 2 + 1];
        let vz = query.z.as_ref().map(|zs| zs[i]).unwrap_or(query.base_z);
        let span = grid.nearest_below(geom, tips, vx as f64, vy as f64, vz as f64, &mut cands);
        if span > best_span {
            best_span = span;
            best_cell = [vx, vy, vz];
            if best_span >= MAX_FREE_SPAN_MM {
                break;
            }
        }
    }
    (best_span >= 0.0).then_some((best_cell, best_span as f32))
}

/// Per-tip-group structures shared by every query in a coverage batch.
/// Bucket cells use the largest query radius in the group, which is a
/// superset of each query's own cell: any tip reachable by that query still
/// falls in the voxel's own or one of the eight neighbouring cells, so the
/// candidate filter below sees the exact same eligible tips.
struct PreparedTips {
    min_tip_z: f32,
    buckets: TipBuckets,
    ceiling_max_voxel_z: Option<f32>,
    ceiling_cache: Vec<OnceLock<Option<f32>>>,
    span_grid: Option<SpanTipGrid>,
}

impl PreparedTips {
    fn build(
        _geom: &PreparedGeometry,
        tips: &[Vec3],
        min_tip_z: f32,
        cell: f64,
        ceiling_max_voxel_z: Option<f32>,
        need_span_grid: bool,
    ) -> Self {
        let buckets = TipBuckets::build(tips, cell);
        let ceiling_cache = if ceiling_max_voxel_z.is_some() {
            (0..tips.len()).map(|_| OnceLock::new()).collect()
        } else {
            Vec::new()
        };
        let span_grid = (need_span_grid && !tips.is_empty()).then(|| SpanTipGrid::build(tips));
        Self {
            min_tip_z,
            buckets,
            ceiling_max_voxel_z,
            ceiling_cache,
            span_grid,
        }
    }

    fn ceiling_z(&self, geom: &PreparedGeometry, ti: usize, tip: &Vec3) -> Option<f32> {
        let max_voxel_z = self.ceiling_max_voxel_z?;
        *self.ceiling_cache[ti].get_or_init(|| {
            let tip_z = tip.z as f64;
            let z_start = (tip_z + 0.05) as f32;
            let far = (0.1f64).max(max_voxel_z as f64 - tip_z + 0.05) as f32;
            vertical_ray_z(geom, tip.x, tip.y, z_start, true, far)
        })
    }
}

fn min_tip_z_of(tips: &[Vec3]) -> f32 {
    tips.iter()
        .map(|t| t.z)
        .fold(f32::INFINITY, |a, b| a.min(b))
}

fn query_max_voxel_z(query: &CoverageQuery) -> f32 {
    let mut max_voxel_z = f32::NEG_INFINITY;
    if query.xy.len() >= 2 {
        if let Some(zs) = &query.z {
            let z_offset = query.z_offset_mm;
            for z in zs {
                if *z + z_offset > max_voxel_z {
                    max_voxel_z = *z + z_offset;
                }
            }
        }
    }
    max_voxel_z
}

fn query_flat_region(query: &CoverageQuery) -> bool {
    (query.angle_deg as f64) <= 5.0
}

fn query_check_mesh(max_voxel_z: f32, min_tip_z: f32) -> bool {
    (max_voxel_z as f64) - (min_tip_z as f64) > 0.5
}

fn query_bucket_cell(query: &CoverageQuery) -> f64 {
    ((query.radius_mm as f64) + MAX_INFLUENCE_GROWTH_MM).max(0.5)
}

/// Per-voxel downward floor ray shared by every candidate tip at that voxel.
fn voxel_floor_z(
    geom: &PreparedGeometry,
    vx: f64,
    vy: f64,
    vz_val: f64,
    min_tip_z: f32,
    floor_cache: &mut Option<f64>,
) -> f64 {
    match *floor_cache {
        Some(cached) => cached,
        None => {
            let floor_far = (0.1f64).max(vz_val - min_tip_z as f64 + 0.05) as f32;
            let computed = vertical_ray_z(
                geom,
                vx as f32,
                vy as f32,
                (vz_val - 0.05) as f32,
                false,
                floor_far,
            )
            .map(|z| z as f64)
            .unwrap_or(f64::NEG_INFINITY);
            *floor_cache = Some(computed);
            computed
        }
    }
}

/// Pure flat-region / Z / ceiling rejections from `tip_covers`, independent
/// of surface-bridge probes.
fn tip_rejected_before_bridge(
    flat_region: bool,
    check_mesh: bool,
    base_z: f32,
    vz_val: f64,
    tip_z: f64,
    ceiling_z: Option<f32>,
) -> bool {
    if !(vz_val - tip_z > 0.5) {
        return false;
    }
    if !flat_region || !(vz_val - tip_z > 1.0) {
        return false;
    }
    if tip_z >= base_z as f64 - 0.25 {
        return true;
    }
    if check_mesh {
        if let Some(ceil_z) = ceiling_z {
            if (ceil_z as f64) < vz_val - 0.05 {
                return true;
            }
        }
    }
    false
}

pub(crate) fn evaluate_coverage_query(
    geom: &PreparedGeometry,
    tips: &[Vec3],
    query: &CoverageQuery,
) -> CoverageOutput {
    let max_voxel_z = query_max_voxel_z(query);
    let min_tip_z = min_tip_z_of(tips);
    let ceiling_max_voxel_z =
        if !tips.is_empty() && query_flat_region(query) && query_check_mesh(max_voxel_z, min_tip_z)
        {
            Some(max_voxel_z)
        } else {
            None
        };
    let prepared = PreparedTips::build(
        geom,
        tips,
        min_tip_z,
        query_bucket_cell(query),
        ceiling_max_voxel_z,
        query.need_longest_span,
    );
    evaluate_coverage_prepared(geom, tips, &prepared, max_voxel_z, query)
}

fn evaluate_coverage_prepared(
    geom: &PreparedGeometry,
    tips: &[Vec3],
    prepared: &PreparedTips,
    max_voxel_z: f32,
    query: &CoverageQuery,
) -> CoverageOutput {
    let count = query.xy.len() / 2;
    let mut output = CoverageOutput {
        need_longest_span: query.need_longest_span,
        longest_span_mm: -1.0,
        ..CoverageOutput::default()
    };
    if count == 0 {
        return output;
    }
    let z_offset = query.z_offset_mm;
    let angle_deg = query.angle_deg as f64;
    let radius_mm = query.radius_mm as f64;
    let flat_region = angle_deg <= 5.0;
    let bridge_threshold_sq = if query.source_overhang && query.area_mm2 > 2.0 {
        0.35f32 * 0.35f32
    } else {
        0.25f32 * 0.25f32
    };
    if tips.is_empty() {
        if query.need_uncovered {
            output.uncovered_count = count;
            output.uncovered_x.reserve(count);
            output.uncovered_y.reserve(count);
            output.uncovered_z.reserve(count);
            for i in 0..count {
                output.uncovered_x.push(query.xy[i * 2]);
                output.uncovered_y.push(query.xy[i * 2 + 1]);
                if let Some(zs) = &query.z {
                    output.uncovered_z.push(zs[i] + z_offset);
                } else {
                    output.uncovered_z.push(f32::NAN);
                }
            }
        }
        if query.need_longest_span {
            if let Some((cell, span_mm)) = compute_longest_free_span_cell(geom, tips, None, query) {
                output.longest_span_mm = span_mm;
                output.longest_span_cell = cell;
            }
        }
        return output;
    }
    let min_tip_z = prepared.min_tip_z;
    let check_mesh = query_check_mesh(max_voxel_z, min_tip_z);
    // Mirror the JS TipIndex: no tip's disc reaches beyond
    // radius + MAX_INFLUENCE_GROWTH_MM, so each voxel only visits its own
    // cell and the eight neighbors. The bucket grid is shared per tip group.
    let cell = prepared.buckets.cell;
    let tip_covers =
        |ti: usize, vx: f64, vy: f64, vz: Option<f64>, floor_cache: &mut Option<f64>| -> bool {
            let tip = &tips[ti];
            let dx = vx - tip.x as f64;
            let dy = vy - tip.y as f64;
            let tip_z = tip.z as f64;
            if let Some(vz_val) = vz {
                let ceiling_z = if check_mesh
                    && flat_region
                    && vz_val - tip_z > 1.0
                    && tip_z < query.base_z as f64 - 0.25
                {
                    prepared.ceiling_z(geom, ti, tip)
                } else {
                    None
                };
                if tip_rejected_before_bridge(
                    flat_region,
                    check_mesh,
                    query.base_z,
                    vz_val,
                    tip_z,
                    ceiling_z,
                ) {
                    return false;
                }
            }
            if let Some(vz_val) = vz {
                if vz_val - tip_z > 0.5 && check_mesh {
                    let floor_z = voxel_floor_z(geom, vx, vy, vz_val, min_tip_z, floor_cache);
                    if tip_z < floor_z + 0.05 {
                        return false;
                    }
                }
            }
            let v_z = vz.unwrap_or(tip_z);
            let xy_sq = dx * dx + dy * dy;
            if (tip_z - v_z > 0.25) || (xy_sq > bridge_threshold_sq as f64) {
                if !has_solid_surface_bridge(
                    geom, vx as f32, vy as f32, v_z as f32, tip.x, tip.y, tip.z,
                ) {
                    return false;
                }
            }
            true
        };
    let evaluate_voxel = |i: usize, candidates: &mut Vec<(f64, usize)>| -> bool {
        let vx = query.xy[i * 2] as f64;
        let vy = query.xy[i * 2 + 1] as f64;
        let vz_orig = query.z.as_ref().map(|zs| zs[i] as f64);
        let vz = vz_orig.map(|z| z + z_offset as f64);
        let cx = (vx / cell).floor() as i32;
        let cy = (vy / cell).floor() as i32;
        candidates.clear();
        for dx_cell in -1..=1 {
            for dy_cell in -1..=1 {
                let Some(bucket) = prepared.buckets.get((cx + dx_cell, cy + dy_cell)) else {
                    continue;
                };
                for &ti in bucket {
                    let tip = &tips[ti];
                    let dx = vx - tip.x as f64;
                    let dy = vy - tip.y as f64;
                    let tip_z = tip.z as f64;
                    let r_sq = cover_radius_sq(vz.unwrap_or(tip_z), tip_z, radius_mm, angle_deg);
                    if r_sq < 0.0 {
                        continue;
                    }
                    let xy_sq = dx * dx + dy * dy;
                    if xy_sq > r_sq {
                        continue;
                    }
                    candidates.push((xy_sq, ti));
                }
            }
        }
        if candidates.is_empty() {
            return false;
        }
        // Try the closest eligible tip first; ties keep scan order.
        let mut first = 0usize;
        for index in 1..candidates.len() {
            if candidates[index].0 < candidates[first].0 {
                first = index;
            }
        }
        let mut floor_cache: Option<f64> = None;
        if tip_covers(candidates[first].1, vx, vy, vz, &mut floor_cache) {
            return true;
        }
        for (index, &(_, ti)) in candidates.iter().enumerate() {
            if index == first {
                continue;
            }
            if tip_covers(ti, vx, vy, vz, &mut floor_cache) {
                return true;
            }
        }
        false
    };
    let hits: Vec<bool> = if count >= 256 {
        (0..count)
            .into_par_iter()
            .map_init(
                || Vec::with_capacity(16),
                |candidates, i| evaluate_voxel(i, candidates),
            )
            .collect()
    } else {
        let mut candidates = Vec::with_capacity(16);
        (0..count)
            .map(|i| evaluate_voxel(i, &mut candidates))
            .collect()
    };
    let mut covered = 0usize;
    for (i, hit) in hits.iter().enumerate() {
        if *hit {
            covered += 1;
        } else if query.need_uncovered {
            let vz = query.z.as_ref().map(|zs| zs[i] as f64 + z_offset as f64);
            output.uncovered_count += 1;
            output.uncovered_x.push(query.xy[i * 2]);
            output.uncovered_y.push(query.xy[i * 2 + 1]);
            output
                .uncovered_z
                .push(vz.map(|z| z as f32).unwrap_or(f32::NAN));
        }
    }
    output.coverage = covered as f32 / count as f32;
    if query.need_longest_span {
        if let Some((cell, span_mm)) =
            compute_longest_free_span_cell(geom, tips, prepared.span_grid.as_ref(), query)
        {
            output.longest_span_mm = span_mm;
            output.longest_span_cell = cell;
        }
    }
    output
}

fn evaluate_coverage_groups(
    geom: &PreparedGeometry,
    groups: &[&[Vec3]],
    group_of_query: &[usize],
    queries: &[CoverageQuery],
) -> Vec<CoverageOutput> {
    let max_voxel_z: Vec<f32> = if queries.len() >= 64 {
        queries.par_iter().map(query_max_voxel_z).collect()
    } else {
        queries.iter().map(query_max_voxel_z).collect()
    };
    let mut min_tip_z = Vec::with_capacity(groups.len());
    let mut max_cell = vec![0.5f64; groups.len()];
    let mut ceiling_max = vec![None::<f32>; groups.len()];
    let mut group_needs_span = vec![false; groups.len()];
    for tips in groups {
        min_tip_z.push(min_tip_z_of(tips));
    }
    for (qi, query) in queries.iter().enumerate() {
        let group = group_of_query[qi];
        if query.need_longest_span {
            group_needs_span[group] = true;
        }
        let query_cell = query_bucket_cell(query);
        if query_cell > max_cell[group] {
            max_cell[group] = query_cell;
        }
        if !groups[group].is_empty()
            && query_flat_region(query)
            && query_check_mesh(max_voxel_z[qi], min_tip_z[group])
        {
            let candidate = max_voxel_z[qi];
            if ceiling_max[group].is_none_or(|current| candidate > current) {
                ceiling_max[group] = Some(candidate);
            }
        }
    }
    let prepared: Vec<PreparedTips> = groups
        .par_iter()
        .enumerate()
        .map(|(group, tips)| {
            PreparedTips::build(
                geom,
                tips,
                min_tip_z[group],
                max_cell[group],
                ceiling_max[group],
                group_needs_span[group],
            )
        })
        .collect();
    queries
        .par_iter()
        .enumerate()
        .map(|(qi, query)| {
            let group = group_of_query[qi];
            evaluate_coverage_prepared(
                geom,
                groups[group],
                &prepared[group],
                max_voxel_z[qi],
                query,
            )
        })
        .collect()
}

pub fn evaluate_coverage_batch(
    cache_key: &str,
    tips: &[Vec3],
    queries: &[CoverageQuery],
) -> Option<Vec<CoverageOutput>> {
    let geom: Arc<PreparedGeometry> = get_query_geometry(cache_key)?;
    if let [query] = queries {
        return Some(vec![evaluate_coverage_query(&geom, tips, query)]);
    }
    let groups = [tips];
    let group_of_query = vec![0usize; queries.len()];
    Some(evaluate_coverage_groups(
        &geom,
        &groups,
        &group_of_query,
        queries,
    ))
}

struct ByteReader<'a> {
    bytes: &'a [u8],
    off: usize,
}

impl<'a> ByteReader<'a> {
    fn read_u32(&mut self) -> Option<u32> {
        if self.off + 4 > self.bytes.len() {
            return None;
        }
        let value = u32::from_le_bytes(self.bytes[self.off..self.off + 4].try_into().ok()?);
        self.off += 4;
        Some(value)
    }

    fn read_f32(&mut self) -> Option<f32> {
        if self.off + 4 > self.bytes.len() {
            return None;
        }
        let value = f32::from_le_bytes(self.bytes[self.off..self.off + 4].try_into().ok()?);
        self.off += 4;
        Some(value)
    }

    fn read_f32_vec(&mut self, count: usize) -> Option<Vec<f32>> {
        let bytes = count.checked_mul(4)?;
        if self.off + bytes > self.bytes.len() {
            return None;
        }
        let mut out = Vec::with_capacity(count);
        for chunk in self.bytes[self.off..self.off + bytes].chunks_exact(4) {
            out.push(f32::from_le_bytes(chunk.try_into().ok()?));
        }
        self.off += bytes;
        Some(out)
    }

    fn read_bytes(&mut self, len: usize) -> Option<&'a [u8]> {
        if self.off + len > self.bytes.len() {
            return None;
        }
        let slice = &self.bytes[self.off..self.off + len];
        self.off += len;
        Some(slice)
    }

    fn align8(&mut self) -> Option<()> {
        let aligned = (self.off + 7) & !7;
        if aligned > self.bytes.len() {
            return None;
        }
        self.off = aligned;
        Some(())
    }
}

fn encode_response(status: u32, results: &[CoverageOutput]) -> Vec<u8> {
    let mut total = RESPONSE_HEADER_BYTES + results.len() * 8;
    for result in results {
        total += result.uncovered_count * 12;
        if result.need_longest_span {
            total += 16;
        }
    }
    let mut out = Vec::with_capacity(total);
    out.extend_from_slice(&status.to_le_bytes());
    out.extend_from_slice(&(results.len() as u32).to_le_bytes());
    for result in results {
        out.extend_from_slice(&result.coverage.to_le_bytes());
        out.extend_from_slice(&(result.uncovered_count as u32).to_le_bytes());
        for i in 0..result.uncovered_count {
            out.extend_from_slice(&result.uncovered_x[i].to_le_bytes());
            out.extend_from_slice(&result.uncovered_y[i].to_le_bytes());
            out.extend_from_slice(&result.uncovered_z[i].to_le_bytes());
        }
        if result.need_longest_span {
            out.extend_from_slice(&result.longest_span_mm.to_le_bytes());
            out.extend_from_slice(&result.longest_span_cell[0].to_le_bytes());
            out.extend_from_slice(&result.longest_span_cell[1].to_le_bytes());
            out.extend_from_slice(&result.longest_span_cell[2].to_le_bytes());
        }
    }
    out
}

fn parse_tips(reader: &mut ByteReader<'_>) -> Option<Vec<Vec3>> {
    let tip_count = reader.read_u32()? as usize;
    if tip_count > 100_000 {
        return None;
    }
    let mut tips = Vec::with_capacity(tip_count);
    for _ in 0..tip_count {
        let x = reader.read_f32()?;
        let y = reader.read_f32()?;
        let z = reader.read_f32()?;
        tips.push(Vec3::new(x, y, z));
    }
    Some(tips)
}

fn parse_query(reader: &mut ByteReader<'_>) -> Option<CoverageQuery> {
    let radius_mm = reader.read_f32()?;
    let z_offset_mm = reader.read_f32()?;
    let angle_deg = reader.read_f32()?;
    let base_z = reader.read_f32()?;
    let area_mm2 = reader.read_f32()?;
    let source_overhang = reader.read_u32()? != 0;
    let flags = reader.read_u32()?;
    let need_uncovered = (flags & 1) != 0;
    let need_longest_span = (flags & 2) != 0;
    let voxel_count = reader.read_u32()? as usize;
    if voxel_count > 2_000_000 {
        return None;
    }
    let xy = reader.read_f32_vec(voxel_count * 2)?;
    let has_z = reader.read_u32()? != 0;
    let z = if has_z {
        Some(reader.read_f32_vec(voxel_count)?)
    } else {
        None
    };
    Some(CoverageQuery {
        radius_mm,
        z_offset_mm,
        angle_deg,
        base_z,
        area_mm2,
        source_overhang,
        need_uncovered,
        need_longest_span,
        xy,
        z,
    })
}

fn parse_request(bytes: &[u8]) -> Option<(String, Vec<Vec3>, Vec<CoverageQuery>)> {
    let mut reader = ByteReader { bytes, off: 0 };
    if reader.read_u32()? != COVERAGE_MAGIC {
        return None;
    }
    let key_len = reader.read_u32()? as usize;
    let key_bytes = reader.read_bytes(key_len)?;
    let cache_key = String::from_utf8_lossy(key_bytes).into_owned();
    reader.align8()?;
    let tips = parse_tips(&mut reader)?;
    let query_count = reader.read_u32()? as usize;
    if query_count > 10_000 {
        return None;
    }
    let mut queries = Vec::with_capacity(query_count);
    for _ in 0..query_count {
        queries.push(parse_query(&mut reader)?);
    }
    Some((cache_key, tips, queries))
}

fn hash_tips(tips: &[Vec3]) -> u64 {
    const FNV_OFFSET: u64 = 0xcbf2_9ce4_8422_2325;
    const FNV_PRIME: u64 = 0x0000_0100_0000_01b3;
    let mut hash = FNV_OFFSET;
    hash ^= tips.len() as u64;
    hash = hash.wrapping_mul(FNV_PRIME);
    for tip in tips {
        for word in [tip.x.to_bits(), tip.y.to_bits(), tip.z.to_bits()] {
            hash ^= word as u64;
            hash = hash.wrapping_mul(FNV_PRIME);
        }
    }
    hash
}

fn tips_bit_equal(a: &[Vec3], b: &[Vec3]) -> bool {
    a.len() == b.len()
        && a.iter().zip(b).all(|(left, right)| {
            left.x.to_bits() == right.x.to_bits()
                && left.y.to_bits() == right.y.to_bits()
                && left.z.to_bits() == right.z.to_bits()
        })
}

#[derive(Default)]
struct TipInterner {
    groups: Vec<Vec<Vec3>>,
    by_hash: HashMap<u64, Vec<usize>>,
}

impl TipInterner {
    fn intern(&mut self, tips: Vec<Vec3>) -> usize {
        let hash = hash_tips(&tips);
        if let Some(candidates) = self.by_hash.get(&hash) {
            for &index in candidates {
                if tips_bit_equal(&self.groups[index], &tips) {
                    return index;
                }
            }
        }
        let index = self.groups.len();
        self.groups.push(tips);
        self.by_hash.entry(hash).or_default().push(index);
        index
    }
}

/// Parse and answer one raw worker coverage request. Status 2 means the
/// native geometry cache is unavailable and the worker should use JS.
fn parse_batch_request(
    bytes: &[u8],
) -> Option<(String, Vec<Vec<Vec3>>, Vec<usize>, Vec<CoverageQuery>)> {
    let mut reader = ByteReader { bytes, off: 0 };
    if reader.read_u32()? != COVERAGE_BATCH_MAGIC {
        return None;
    }
    let key_len = reader.read_u32()? as usize;
    let key_bytes = reader.read_bytes(key_len)?;
    let cache_key = String::from_utf8_lossy(key_bytes).into_owned();
    reader.align8()?;
    let query_count = reader.read_u32()? as usize;
    if query_count > 10_000 {
        return None;
    }
    let mut interner = TipInterner::default();
    let mut group_of_query = Vec::with_capacity(query_count);
    let mut queries = Vec::with_capacity(query_count);
    for _ in 0..query_count {
        let tips = parse_tips(&mut reader)?;
        let query = parse_query(&mut reader)?;
        group_of_query.push(interner.intern(tips));
        queries.push(query);
    }
    Some((cache_key, interner.groups, group_of_query, queries))
}

fn parse_shared_batch_request(
    bytes: &[u8],
) -> Option<(String, Vec<Vec<Vec3>>, Vec<usize>, Vec<CoverageQuery>)> {
    let mut reader = ByteReader { bytes, off: 0 };
    if reader.read_u32()? != COVERAGE_SHARED_BATCH_MAGIC {
        return None;
    }
    let key_len = reader.read_u32()? as usize;
    let key_bytes = reader.read_bytes(key_len)?;
    let cache_key = String::from_utf8_lossy(key_bytes).into_owned();
    reader.align8()?;
    let group_count = reader.read_u32()? as usize;
    if group_count > 10_000 {
        return None;
    }
    let mut tip_groups = Vec::with_capacity(group_count);
    for _ in 0..group_count {
        tip_groups.push(parse_tips(&mut reader)?);
    }
    let query_count = reader.read_u32()? as usize;
    if query_count > 10_000 {
        return None;
    }
    let mut group_of_query = Vec::with_capacity(query_count);
    let mut queries = Vec::with_capacity(query_count);
    for _ in 0..query_count {
        let group_idx = reader.read_u32()? as usize;
        if group_idx >= group_count {
            return None;
        }
        group_of_query.push(group_idx);
        queries.push(parse_query(&mut reader)?);
    }
    Some((cache_key, tip_groups, group_of_query, queries))
}

/// Parse and answer one raw worker coverage request. Status 2 means the
/// native geometry cache is unavailable and the worker should use JS.
pub fn handle_request_bytes(bytes: &[u8]) -> Vec<u8> {
    let magic = bytes
        .get(0..4)
        .and_then(|slice| <[u8; 4]>::try_from(slice).ok())
        .map(u32::from_le_bytes);
    if magic == Some(COVERAGE_SHARED_BATCH_MAGIC) || magic == Some(COVERAGE_BATCH_MAGIC) {
        let parsed = if magic == Some(COVERAGE_SHARED_BATCH_MAGIC) {
            parse_shared_batch_request(bytes)
        } else {
            parse_batch_request(bytes)
        };
        let Some((cache_key, tip_groups, group_of_query, queries)) = parsed else {
            return encode_response(3, &[]);
        };
        let Some(geom) = get_query_geometry(&cache_key) else {
            return encode_response(2, &[]);
        };
        let groups: Vec<&[Vec3]> = tip_groups.iter().map(Vec::as_slice).collect();
        let results = evaluate_coverage_groups(&geom, &groups, &group_of_query, &queries);
        return encode_response(0, &results);
    }
    let Some((cache_key, tips, queries)) = parse_request(bytes) else {
        return encode_response(3, &[]);
    };
    match evaluate_coverage_batch(&cache_key, &tips, &queries) {
        Some(results) => encode_response(0, &results),
        None => encode_response(2, &[]),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn influence_radius_matches_js_knots() {
        assert_eq!(influence_radius_mm(0.0), 3.0);
        assert!((influence_radius_mm(3.9) - 4.0).abs() < 1e-9);
        assert!((influence_radius_mm(15.0) - 5.0).abs() < 1e-9);
        assert!((influence_radius_mm(40.0) - 6.0).abs() < 1e-9);
        assert!((influence_radius_mm(99.0) - 6.0).abs() < 1e-9);
    }

    #[test]
    fn cover_radius_sq_matches_shallow_caps() {
        assert_eq!(cover_radius_sq(5.0, 5.5, 3.0, 0.0), -1.0);
        assert_eq!(cover_radius_sq(5.0, 5.0, 3.0, 0.0), 9.0);
        let growth = cover_radius_sq(8.0, 5.0, 3.0, 35.0);
        assert!(growth > 9.0 && growth < 16.0);
    }

    #[test]
    fn batch_request_matches_worker_layout() {
        let mut soup = Vec::new();
        let mut tri = |a: [f32; 3], b: [f32; 3], c: [f32; 3]| {
            soup.extend_from_slice(&a);
            soup.extend_from_slice(&b);
            soup.extend_from_slice(&c);
        };
        let (x0, x1, y0, y1, z0, z1) = (0.0f32, 10.0, 0.0, 10.0, 0.0, 2.0);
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
        crate::get_or_prepare(
            "batch-test-key",
            "batch-test-mesh",
            &soup,
            0.5,
            1,
            100_000,
            1.0,
            &[] as &[crate::ClearanceRequest],
        );

        let mut req = Vec::new();
        macro_rules! u32v {
            ($v:expr) => {
                req.extend_from_slice(&($v as u32).to_le_bytes())
            };
        }
        macro_rules! f32v {
            ($v:expr) => {
                req.extend_from_slice(&($v as f32).to_le_bytes())
            };
        }
        u32v!(COVERAGE_BATCH_MAGIC);
        let key = b"batch-test-key";
        u32v!(key.len());
        req.extend_from_slice(key);
        while req.len() % 8 != 0 {
            req.push(0);
        }
        u32v!(1); // query count
        u32v!(0); // tips
        f32v!(3.0);
        f32v!(0.0);
        f32v!(0.0);
        f32v!(2.0);
        f32v!(1.0);
        u32v!(0); // source overhang
        u32v!(1); // need uncovered
        u32v!(1); // voxel count
        f32v!(5.0);
        f32v!(5.0);
        u32v!(1); // has z
        f32v!(2.0);

        let response = handle_request_bytes(&req);
        let status = u32::from_le_bytes(response[0..4].try_into().unwrap());
        let count = u32::from_le_bytes(response[4..8].try_into().unwrap());
        assert_eq!(status, 0);
        assert_eq!(count, 1);
        let coverage = f32::from_le_bytes(response[8..12].try_into().unwrap());
        let uncovered = u32::from_le_bytes(response[12..16].try_into().unwrap());
        assert_eq!(coverage, 0.0);
        assert_eq!(uncovered, 1);
    }

    #[test]
    fn shared_batch_structures_match_single_query_evaluation() {
        let mut soup = Vec::new();
        let mut tri = |a: [f32; 3], b: [f32; 3], c: [f32; 3]| {
            soup.extend_from_slice(&a);
            soup.extend_from_slice(&b);
            soup.extend_from_slice(&c);
        };
        let (x0, x1, y0, y1, z0, z1) = (2.0f32, 18.0, 2.0, 18.0, 1.0, 3.0);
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
        let cache_key = "coverage-shared-batch-test";
        crate::get_or_prepare(
            cache_key,
            "coverage-shared-batch-mesh",
            &soup,
            0.5,
            1,
            200_000,
            1.0,
            &[] as &[crate::ClearanceRequest],
        );
        let geom = get_query_geometry(cache_key).unwrap();

        let mut tips = Vec::new();
        for ix in 0..=6 {
            for iy in 0..=6 {
                tips.push(Vec3::new(4.0 + ix as f32 * 2.0, 4.0 + iy as f32 * 2.0, 0.5));
            }
        }
        let mut xy = Vec::new();
        for ix in 0..17 {
            for iy in 0..17 {
                xy.push(2.0 + ix as f32);
                xy.push(2.0 + iy as f32);
            }
        }
        let mut zs = Vec::new();
        for iz in 0..7 {
            for _ in 0..(17 * 17) {
                zs.push(0.6 + iz as f32 * 0.5);
            }
        }
        let make_query = |radius_mm: f32,
                          z_offset_mm: f32,
                          angle_deg: f32,
                          need_uncovered: bool| CoverageQuery {
            radius_mm,
            z_offset_mm,
            angle_deg,
            base_z: 0.5,
            area_mm2: 20.0,
            source_overhang: true,
            need_uncovered,
            need_longest_span: false,
            xy: xy.clone(),
            z: Some(zs.clone()),
        };
        let queries = vec![
            make_query(3.0, 0.0, 0.0, true),
            make_query(2.6, 0.25, 0.0, true),
            make_query(4.2, 0.0, 25.0, false),
        ];
        let expected: Vec<CoverageOutput> = queries
            .iter()
            .map(|query| evaluate_coverage_query(&geom, &tips, query))
            .collect();
        let groups = [tips.as_slice()];
        let group_of_query = vec![0usize; queries.len()];
        let shared = evaluate_coverage_groups(&geom, &groups, &group_of_query, &queries);
        assert_eq!(shared.len(), expected.len());
        for (index, (got, want)) in shared.iter().zip(&expected).enumerate() {
            assert_eq!(
                got.coverage.to_bits(),
                want.coverage.to_bits(),
                "query {index} coverage"
            );
            assert_eq!(
                got.uncovered_count, want.uncovered_count,
                "query {index} count"
            );
            for i in 0..want.uncovered_count {
                assert_eq!(
                    got.uncovered_x[i].to_bits(),
                    want.uncovered_x[i].to_bits(),
                    "query {index} uncovered x[{i}]"
                );
                assert_eq!(
                    got.uncovered_y[i].to_bits(),
                    want.uncovered_y[i].to_bits(),
                    "query {index} uncovered y[{i}]"
                );
                assert_eq!(
                    got.uncovered_z[i].to_bits(),
                    want.uncovered_z[i].to_bits(),
                    "query {index} uncovered z[{i}]"
                );
            }
        }
    }

    #[test]
    fn tip_interner_reuses_equal_tip_arrays() {
        let mut interner = TipInterner::default();
        let first = interner.intern(vec![Vec3::new(1.0, 2.0, 3.0)]);
        let same = interner.intern(vec![Vec3::new(1.0, 2.0, 3.0)]);
        let different = interner.intern(vec![Vec3::new(1.0, 2.0, 4.0)]);
        let empty_a = interner.intern(Vec::new());
        let empty_b = interner.intern(Vec::new());
        assert_eq!(first, same);
        assert_ne!(first, different);
        assert_eq!(empty_a, empty_b);
        assert_ne!(first, empty_a);
        assert_eq!(interner.groups.len(), 3);
    }

    #[test]
    fn batch_wire_with_shared_tips_matches_individual_queries() {
        let mut soup = Vec::new();
        let mut tri = |a: [f32; 3], b: [f32; 3], c: [f32; 3]| {
            soup.extend_from_slice(&a);
            soup.extend_from_slice(&b);
            soup.extend_from_slice(&c);
        };
        let (x0, x1, y0, y1, z0, z1) = (0.0f32, 10.0, 0.0, 10.0, 0.0, 2.0);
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
        let cache_key = "batch-shared-wire-key";
        crate::get_or_prepare(
            cache_key,
            "batch-shared-wire-mesh",
            &soup,
            0.5,
            1,
            100_000,
            1.0,
            &[] as &[crate::ClearanceRequest],
        );
        let geom = get_query_geometry(cache_key).unwrap();
        let tips = vec![
            Vec3::new(5.0, 5.0, 2.0),
            Vec3::new(3.0, 4.0, 2.0),
            Vec3::new(7.0, 6.0, 2.0),
        ];
        let xy = vec![4.0, 4.0, 5.0, 5.0, 6.0, 5.0, 8.0, 8.0];
        let z = vec![2.0, 2.0, 2.0, 2.0];
        let queries = vec![
            CoverageQuery {
                radius_mm: 3.0,
                z_offset_mm: 0.0,
                angle_deg: 0.0,
                base_z: 2.0,
                area_mm2: 1.0,
                source_overhang: false,
                need_uncovered: true,
                need_longest_span: false,
                xy: xy.clone(),
                z: Some(z.clone()),
            },
            CoverageQuery {
                radius_mm: 2.5,
                z_offset_mm: 0.1,
                angle_deg: 10.0,
                base_z: 2.0,
                area_mm2: 1.0,
                source_overhang: true,
                need_uncovered: true,
                need_longest_span: false,
                xy: xy.clone(),
                z: Some(z.clone()),
            },
        ];

        let mut req = Vec::new();
        macro_rules! u32v {
            ($v:expr) => {
                req.extend_from_slice(&($v as u32).to_le_bytes())
            };
        }
        macro_rules! f32v {
            ($v:expr) => {
                req.extend_from_slice(&($v as f32).to_le_bytes())
            };
        }
        u32v!(COVERAGE_BATCH_MAGIC);
        u32v!(cache_key.len());
        req.extend_from_slice(cache_key.as_bytes());
        while req.len() % 8 != 0 {
            req.push(0);
        }
        u32v!(queries.len());
        for query in &queries {
            u32v!(tips.len());
            for tip in &tips {
                f32v!(tip.x);
                f32v!(tip.y);
                f32v!(tip.z);
            }
            f32v!(query.radius_mm);
            f32v!(query.z_offset_mm);
            f32v!(query.angle_deg);
            f32v!(query.base_z);
            f32v!(query.area_mm2);
            u32v!(query.source_overhang);
            u32v!(query.need_uncovered);
            let count = query.xy.len() / 2;
            u32v!(count);
            for value in &query.xy {
                f32v!(*value);
            }
            u32v!(1);
            for value in query.z.as_ref().unwrap() {
                f32v!(*value);
            }
        }

        let parsed = parse_batch_request(&req).expect("batch parses");
        assert_eq!(parsed.1.len(), 1, "identical tips arrays must be interned");
        assert_eq!(parsed.2, vec![0, 0]);

        let expected: Vec<CoverageOutput> = queries
            .iter()
            .map(|query| evaluate_coverage_query(&geom, &tips, query))
            .collect();
        let response = handle_request_bytes(&req);
        assert_eq!(response, encode_response(0, &expected));
    }

    fn push_box(soup: &mut Vec<f32>, x0: f32, x1: f32, y0: f32, y1: f32, z0: f32, z1: f32) {
        let mut tri = |a: [f32; 3], b: [f32; 3], c: [f32; 3]| {
            soup.extend_from_slice(&a);
            soup.extend_from_slice(&b);
            soup.extend_from_slice(&c);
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
    }

    fn reference_evaluate_coverage(
        geom: &PreparedGeometry,
        tips: &[Vec3],
        query: &CoverageQuery,
    ) -> CoverageOutput {
        let max_voxel_z = query_max_voxel_z(query);
        let min_tip_z = min_tip_z_of(tips);
        let ceiling_max_voxel_z = if !tips.is_empty()
            && query_flat_region(query)
            && query_check_mesh(max_voxel_z, min_tip_z)
        {
            Some(max_voxel_z)
        } else {
            None
        };
        let prepared = PreparedTips::build(
            geom,
            tips,
            min_tip_z,
            query_bucket_cell(query),
            ceiling_max_voxel_z,
            false,
        );
        reference_evaluate_prepared(geom, tips, &prepared, max_voxel_z, query)
    }

    fn reference_evaluate_prepared(
        geom: &PreparedGeometry,
        tips: &[Vec3],
        prepared: &PreparedTips,
        max_voxel_z: f32,
        query: &CoverageQuery,
    ) -> CoverageOutput {
        let count = query.xy.len() / 2;
        let mut output = CoverageOutput::default();
        if count == 0 {
            return output;
        }
        let z_offset = query.z_offset_mm;
        let angle_deg = query.angle_deg as f64;
        let radius_mm = query.radius_mm as f64;
        let flat_region = angle_deg <= 5.0;
        let bridge_threshold_sq = if query.source_overhang && query.area_mm2 > 2.0 {
            0.35f32 * 0.35f32
        } else {
            0.25f32 * 0.25f32
        };
        if tips.is_empty() {
            if query.need_uncovered {
                output.uncovered_count = count;
                for i in 0..count {
                    output.uncovered_x.push(query.xy[i * 2]);
                    output.uncovered_y.push(query.xy[i * 2 + 1]);
                    if let Some(zs) = &query.z {
                        output.uncovered_z.push(zs[i] + z_offset);
                    } else {
                        output.uncovered_z.push(f32::NAN);
                    }
                }
            }
            return output;
        }
        let min_tip_z = prepared.min_tip_z;
        let check_mesh = query_check_mesh(max_voxel_z, min_tip_z);
        let cell = prepared.buckets.cell;
        let tip_covers =
            |ti: usize, vx: f64, vy: f64, vz: Option<f64>, floor_cache: &mut Option<f64>| -> bool {
                let tip = &tips[ti];
                let dx = vx - tip.x as f64;
                let dy = vy - tip.y as f64;
                let tip_z = tip.z as f64;
                let v_z = vz.unwrap_or(tip_z);
                let xy_sq = dx * dx + dy * dy;
                if (tip_z - v_z > 0.25) || (xy_sq > bridge_threshold_sq as f64) {
                    if !has_solid_surface_bridge(
                        geom, vx as f32, vy as f32, v_z as f32, tip.x, tip.y, tip.z,
                    ) {
                        return false;
                    }
                }
                if let Some(vz_val) = vz {
                    if vz_val - tip_z > 0.5 {
                        if flat_region && vz_val - tip_z > 1.0 {
                            if tip_z >= query.base_z as f64 - 0.25 {
                                return false;
                            }
                            if check_mesh {
                                if let Some(ceil_z) = prepared.ceiling_z(geom, ti, tip) {
                                    if (ceil_z as f64) < vz_val - 0.05 {
                                        return false;
                                    }
                                }
                            }
                        }
                        if check_mesh {
                            let floor_z =
                                voxel_floor_z(geom, vx, vy, vz_val, min_tip_z, floor_cache);
                            if tip_z < floor_z + 0.05 {
                                return false;
                            }
                        }
                    }
                }
                true
            };
        let evaluate_voxel = |i: usize| -> bool {
            let vx = query.xy[i * 2] as f64;
            let vy = query.xy[i * 2 + 1] as f64;
            let vz_orig = query.z.as_ref().map(|zs| zs[i] as f64);
            let vz = vz_orig.map(|z| z + z_offset as f64);
            let cx = (vx / cell).floor() as i32;
            let cy = (vy / cell).floor() as i32;
            let mut nearest: Option<(f64, usize)> = None;
            for dx_cell in -1..=1 {
                for dy_cell in -1..=1 {
                    let Some(bucket) = prepared.buckets.get((cx + dx_cell, cy + dy_cell)) else {
                        continue;
                    };
                    for &ti in bucket {
                        let tip = &tips[ti];
                        let dx = vx - tip.x as f64;
                        let dy = vy - tip.y as f64;
                        let tip_z = tip.z as f64;
                        let r_sq =
                            cover_radius_sq(vz.unwrap_or(tip_z), tip_z, radius_mm, angle_deg);
                        if r_sq < 0.0 {
                            continue;
                        }
                        let xy_sq = dx * dx + dy * dy;
                        if xy_sq > r_sq {
                            continue;
                        }
                        if nearest.map_or(true, |(best, _)| xy_sq < best) {
                            nearest = Some((xy_sq, ti));
                        }
                    }
                }
            }
            let mut floor_cache: Option<f64> = None;
            let Some((_, first)) = nearest else {
                return false;
            };
            if tip_covers(first, vx, vy, vz, &mut floor_cache) {
                return true;
            }
            for dx_cell in -1..=1 {
                for dy_cell in -1..=1 {
                    let Some(bucket) = prepared.buckets.get((cx + dx_cell, cy + dy_cell)) else {
                        continue;
                    };
                    for &ti in bucket {
                        if ti == first {
                            continue;
                        }
                        let tip = &tips[ti];
                        let dx = vx - tip.x as f64;
                        let dy = vy - tip.y as f64;
                        let tip_z = tip.z as f64;
                        let r_sq =
                            cover_radius_sq(vz.unwrap_or(tip_z), tip_z, radius_mm, angle_deg);
                        if r_sq < 0.0 || dx * dx + dy * dy > r_sq {
                            continue;
                        }
                        if tip_covers(ti, vx, vy, vz, &mut floor_cache) {
                            return true;
                        }
                    }
                }
            }
            false
        };
        let hits: Vec<bool> = (0..count).map(evaluate_voxel).collect();
        let mut covered = 0usize;
        for (i, hit) in hits.iter().enumerate() {
            if *hit {
                covered += 1;
            } else if query.need_uncovered {
                let vz = query.z.as_ref().map(|zs| zs[i] as f64 + z_offset as f64);
                output.uncovered_count += 1;
                output.uncovered_x.push(query.xy[i * 2]);
                output.uncovered_y.push(query.xy[i * 2 + 1]);
                output
                    .uncovered_z
                    .push(vz.map(|z| z as f32).unwrap_or(f32::NAN));
            }
        }
        output.coverage = covered as f32 / count as f32;
        output
    }

    fn assert_coverage_bit_equal(got: &CoverageOutput, want: &CoverageOutput, label: &str) {
        assert_eq!(
            got.coverage.to_bits(),
            want.coverage.to_bits(),
            "{label} coverage"
        );
        assert_eq!(got.uncovered_count, want.uncovered_count, "{label} count");
        for i in 0..want.uncovered_count {
            assert_eq!(
                got.uncovered_x[i].to_bits(),
                want.uncovered_x[i].to_bits(),
                "{label} uncovered x[{i}]"
            );
            assert_eq!(
                got.uncovered_y[i].to_bits(),
                want.uncovered_y[i].to_bits(),
                "{label} uncovered y[{i}]"
            );
            assert_eq!(
                got.uncovered_z[i].to_bits(),
                want.uncovered_z[i].to_bits(),
                "{label} uncovered z[{i}]"
            );
        }
    }

    fn compare_with_reference(
        geom: &PreparedGeometry,
        tips: &[Vec3],
        queries: &[CoverageQuery],
        label: &str,
    ) {
        for (index, query) in queries.iter().enumerate() {
            let got = evaluate_coverage_query(geom, tips, query);
            let want = reference_evaluate_coverage(geom, tips, query);
            assert_coverage_bit_equal(&got, &want, &format!("{label} query {index}"));
        }
    }

    #[test]
    fn tip_rejection_predicate_preserves_z_and_ceiling_thresholds() {
        // vz - tip_z must exceed 0.5 and 1.0 on flat regions.
        assert!(!tip_rejected_before_bridge(
            true,
            true,
            2.0,
            2.0,
            1.5,
            Some(0.0)
        ));
        assert!(!tip_rejected_before_bridge(
            true,
            true,
            2.0,
            2.0,
            1.0,
            Some(0.0)
        ));
        // tip_z >= base_z - 0.25 rejects, including the exact boundary.
        assert!(tip_rejected_before_bridge(true, true, 2.0, 3.0, 1.75, None));
        assert!(!tip_rejected_before_bridge(true, true, 2.0, 3.0, 1.7, None));
        // Ceiling below vz - 0.05 rejects only when mesh checks are enabled.
        assert!(tip_rejected_before_bridge(
            true,
            true,
            4.0,
            2.5,
            1.0,
            Some(2.4)
        ));
        assert!(!tip_rejected_before_bridge(
            true,
            true,
            4.0,
            2.5,
            1.0,
            Some(2.5)
        ));
        assert!(!tip_rejected_before_bridge(
            true,
            false,
            4.0,
            2.5,
            1.0,
            Some(1.0)
        ));
        // Sloped regions never take the flat-region rejections.
        assert!(!tip_rejected_before_bridge(
            false,
            true,
            5.0,
            10.0,
            1.0,
            Some(0.0)
        ));
        // Non-finite Z values keep the original `>` comparison outcomes.
        assert!(!tip_rejected_before_bridge(
            true,
            true,
            1.0,
            f64::NAN,
            1.0,
            Some(0.0)
        ));
        assert!(!tip_rejected_before_bridge(
            true,
            true,
            1.0,
            2.5,
            f64::NAN,
            Some(0.0)
        ));
    }

    #[test]
    fn coverage_early_rejections_match_reference_on_flat_and_sloped_regions() {
        let mut soup = Vec::new();
        push_box(&mut soup, 0.0, 10.0, 0.0, 10.0, 0.0, 2.0);
        push_box(&mut soup, 2.0, 8.0, 2.0, 8.0, 4.0, 5.0);
        let cache_key = "coverage-reorder-flat-sloped";
        crate::get_or_prepare(
            cache_key,
            "coverage-reorder-flat-sloped-mesh",
            &soup,
            0.5,
            2,
            200_000,
            1.0,
            &[] as &[crate::ClearanceRequest],
        );
        let geom = get_query_geometry(cache_key).unwrap();
        let tips = vec![
            Vec3::new(3.0, 3.0, 0.5),
            Vec3::new(5.0, 5.0, 1.5),
            Vec3::new(7.0, 7.0, 2.0),
            Vec3::new(5.0, 5.0, 3.5),
            Vec3::new(2.0, 8.0, 4.5),
        ];
        let mut xy = Vec::new();
        for ix in 2..=8 {
            for iy in 2..=8 {
                xy.push(ix as f32);
                xy.push(iy as f32);
            }
        }
        let count = xy.len() / 2;
        let mut zs = Vec::new();
        for z in [1.0f32, 2.0, 2.1, 3.0, 3.5, 4.5, 5.0, 6.0] {
            for _ in 0..count {
                zs.push(z);
            }
        }
        let mut queries = Vec::new();
        for angle in [0.0f32, 4.99, 5.0, 5.01, 25.0, 35.0] {
            for (base_z, z_offset) in [(0.5f32, 0.0f32), (1.75, 0.25), (4.0, -0.25)] {
                queries.push(CoverageQuery {
                    radius_mm: 3.0,
                    z_offset_mm: z_offset,
                    angle_deg: angle,
                    base_z,
                    area_mm2: 5.0,
                    source_overhang: angle < 20.0,
                    need_uncovered: true,
                    need_longest_span: false,
                    xy: xy.clone(),
                    z: Some(zs.clone()),
                });
            }
        }
        queries.push(CoverageQuery {
            radius_mm: 2.5,
            z_offset_mm: 0.0,
            angle_deg: 0.0,
            base_z: 2.0,
            area_mm2: 1.0,
            source_overhang: false,
            need_uncovered: true,
            need_longest_span: false,
            xy: xy.clone(),
            z: None,
        });
        compare_with_reference(&geom, &tips, &queries, "flat-sloped");
    }

    #[test]
    fn coverage_candidate_scan_matches_reference_on_detached_patches_and_ties() {
        let mut soup = Vec::new();
        push_box(&mut soup, 0.0, 6.0, 0.0, 8.0, 0.0, 2.0);
        push_box(&mut soup, 8.0, 14.0, 0.0, 8.0, 1.0, 4.0);
        let cache_key = "coverage-reorder-detached-ties";
        crate::get_or_prepare(
            cache_key,
            "coverage-reorder-detached-ties-mesh",
            &soup,
            0.5,
            2,
            200_000,
            1.0,
            &[] as &[crate::ClearanceRequest],
        );
        let geom = get_query_geometry(cache_key).unwrap();
        let tips = vec![
            Vec3::new(3.0, 4.0, 0.5),
            Vec3::new(3.0, 4.0, 1.5),
            Vec3::new(2.0, 4.0, 1.0),
            Vec3::new(8.0, 4.0, 1.0),
            Vec3::new(12.0, 4.0, 1.5),
            Vec3::new(6.5, 4.0, 0.5),
            Vec3::new(9.0, 4.0, 2.0),
            Vec3::new(5.0, 5.0, 2.0),
            Vec3::new(5.0, 5.0, 1.0),
            Vec3::new(4.2, 3.1, 0.2),
            Vec3::new(10.2, 3.1, 1.2),
        ];
        let mut xy = Vec::new();
        for ix in 0..=13 {
            for iy in 0..=7 {
                xy.push(0.5 + ix as f32);
                xy.push(0.5 + iy as f32);
            }
        }
        xy.push(5.0);
        xy.push(4.0);
        let count = xy.len() / 2;
        let mut zs = Vec::new();
        for z in [0.5f32, 1.5, 2.5, 3.5] {
            for _ in 0..count {
                zs.push(z);
            }
        }
        let mut queries = Vec::new();
        for radius_mm in [2.5f32, 3.0, 4.0] {
            for angle in [0.0f32, 10.0, 35.0] {
                for (base_z, z_offset) in [(0.75f32, 0.0f32), (2.0, 0.5), (3.5, -0.25)] {
                    queries.push(CoverageQuery {
                        radius_mm,
                        z_offset_mm: z_offset,
                        angle_deg: angle,
                        base_z,
                        area_mm2: 10.0,
                        source_overhang: radius_mm > 3.0,
                        need_uncovered: true,
                        need_longest_span: false,
                        xy: xy.clone(),
                        z: Some(zs.clone()),
                    });
                }
            }
        }
        queries.push(CoverageQuery {
            radius_mm: 3.0,
            z_offset_mm: 0.0,
            angle_deg: 0.0,
            base_z: 1.0,
            area_mm2: 10.0,
            source_overhang: false,
            need_uncovered: false,
            need_longest_span: false,
            xy: xy.clone(),
            z: None,
        });
        compare_with_reference(&geom, &tips, &queries, "detached-ties");
    }

    #[test]
    fn shared_batch_wire_format_matches_batch_wire_format() {
        let mut soup = Vec::new();
        push_box(&mut soup, 0.0, 10.0, 0.0, 10.0, 0.0, 2.0);
        let cache_key = "coverage-shared-batch-wire";
        crate::get_or_prepare(
            cache_key,
            "coverage-shared-batch-wire-mesh",
            &soup,
            0.5,
            2,
            200_000,
            1.0,
            &[] as &[crate::ClearanceRequest],
        );

        let key_bytes = cache_key.as_bytes();
        let key_end = (8 + key_bytes.len() + 7) & !7;
        let tips_a = [Vec3::new(2.0, 2.0, 0.0), Vec3::new(7.0, 7.0, 0.0)];
        let tips_b = [Vec3::new(2.0, 2.0, 0.0)];
        let groups: [&[Vec3]; 2] = [&tips_a, &tips_b];
        let query_specs: [(usize, bool, f32); 3] = [(0, true, 3.0), (0, false, 3.0), (1, true, 3.0)];
        let xy = [2.0f32, 2.0, 7.0, 7.0, 9.0, 9.0];

        let mut shared_req = Vec::new();
        shared_req.extend_from_slice(&COVERAGE_SHARED_BATCH_MAGIC.to_le_bytes());
        shared_req.extend_from_slice(&(key_bytes.len() as u32).to_le_bytes());
        shared_req.extend_from_slice(key_bytes);
        shared_req.resize(key_end, 0);
        shared_req.extend_from_slice(&(groups.len() as u32).to_le_bytes());
        for group in groups {
            shared_req.extend_from_slice(&(group.len() as u32).to_le_bytes());
            for tip in group {
                shared_req.extend_from_slice(&tip.x.to_le_bytes());
                shared_req.extend_from_slice(&tip.y.to_le_bytes());
                shared_req.extend_from_slice(&tip.z.to_le_bytes());
            }
        }
        shared_req.extend_from_slice(&(query_specs.len() as u32).to_le_bytes());
        for (group_idx, need_uncovered, radius) in query_specs {
            shared_req.extend_from_slice(&(group_idx as u32).to_le_bytes());
            shared_req.extend_from_slice(&radius.to_le_bytes());
            shared_req.extend_from_slice(&0.0f32.to_le_bytes());
            shared_req.extend_from_slice(&0.0f32.to_le_bytes());
            shared_req.extend_from_slice(&0.0f32.to_le_bytes());
            shared_req.extend_from_slice(&100.0f32.to_le_bytes());
            shared_req.extend_from_slice(&1u32.to_le_bytes());
            shared_req.extend_from_slice(&(u32::from(need_uncovered)).to_le_bytes());
            shared_req.extend_from_slice(&3u32.to_le_bytes());
            for v in xy {
                shared_req.extend_from_slice(&v.to_le_bytes());
            }
            shared_req.extend_from_slice(&0u32.to_le_bytes());
        }

        let mut legacy_req = Vec::new();
        legacy_req.extend_from_slice(&COVERAGE_BATCH_MAGIC.to_le_bytes());
        legacy_req.extend_from_slice(&(key_bytes.len() as u32).to_le_bytes());
        legacy_req.extend_from_slice(key_bytes);
        legacy_req.resize(key_end, 0);
        legacy_req.extend_from_slice(&(query_specs.len() as u32).to_le_bytes());
        for (group_idx, need_uncovered, radius) in query_specs {
            let group = groups[group_idx];
            legacy_req.extend_from_slice(&(group.len() as u32).to_le_bytes());
            for tip in group {
                legacy_req.extend_from_slice(&tip.x.to_le_bytes());
                legacy_req.extend_from_slice(&tip.y.to_le_bytes());
                legacy_req.extend_from_slice(&tip.z.to_le_bytes());
            }
            legacy_req.extend_from_slice(&radius.to_le_bytes());
            legacy_req.extend_from_slice(&0.0f32.to_le_bytes());
            legacy_req.extend_from_slice(&0.0f32.to_le_bytes());
            legacy_req.extend_from_slice(&0.0f32.to_le_bytes());
            legacy_req.extend_from_slice(&100.0f32.to_le_bytes());
            legacy_req.extend_from_slice(&1u32.to_le_bytes());
            legacy_req.extend_from_slice(&(u32::from(need_uncovered)).to_le_bytes());
            legacy_req.extend_from_slice(&3u32.to_le_bytes());
            for v in xy {
                legacy_req.extend_from_slice(&v.to_le_bytes());
            }
            legacy_req.extend_from_slice(&0u32.to_le_bytes());
        }

        assert_eq!(handle_request_bytes(&shared_req), handle_request_bytes(&legacy_req));
    }
}
