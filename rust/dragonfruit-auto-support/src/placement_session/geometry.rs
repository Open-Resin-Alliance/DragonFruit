//! Native geometry kernels for the placement session.
//!
//! Ports the TypeScript collision, contact-disk/contact-cone, normal-synthesis
//! and path-crossing kernels with identical formulas and branch structure.
//! All scalar math is `f64`; triangle-level ray and shapecast math is computed
//! in `f64` from the world-space mesh (`PreparedGeometry::mesh`, treated as an
//! identity world transform), with the BVH used only for pruning.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};

thread_local! {
    static TAPER_PATH_SEEN: RefCell<(Vec<u32>, u32)> = const { RefCell::new((Vec::new(), 0)) };
}
use std::f64::consts::PI;

use dragonfruit_mesh_core::mesh::{Aabb, Vec3 as MVec3};
use rayon::prelude::*;

use super::draft::NativeDraft;
use super::protocol::{
    ContactConeEntity, HostEntity, LeafCapAnchorDto, SupportTipProfile, Vec3,
};
use super::settings::SessionSettings;

pub(crate) use crate::PreparedGeometry;

// ---------------------------------------------------------------------------
// Shared scalar / vector helpers
// ---------------------------------------------------------------------------

#[inline]
fn add(a: Vec3, b: Vec3) -> Vec3 {
    Vec3::new(a.x + b.x, a.y + b.y, a.z + b.z)
}

#[inline]
fn sub(a: Vec3, b: Vec3) -> Vec3 {
    Vec3::new(a.x - b.x, a.y - b.y, a.z - b.z)
}

#[inline]
fn mul(a: Vec3, s: f64) -> Vec3 {
    Vec3::new(a.x * s, a.y * s, a.z * s)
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
fn len_sq(a: Vec3) -> f64 {
    a.x * a.x + a.y * a.y + a.z * a.z
}

#[inline]
fn len(a: Vec3) -> f64 {
    len_sq(a).sqrt()
}

#[inline]
fn hypot3(a: Vec3) -> f64 {
    f64::hypot(f64::hypot(a.x, a.y), a.z)
}

#[inline]
fn dist(a: Vec3, b: Vec3) -> f64 {
    hypot3(sub(a, b))
}

#[inline]
fn clamp(v: f64, lo: f64, hi: f64) -> f64 {
    // THREE.MathUtils.clamp: Math.max(min, Math.min(max, value))
    v.min(hi).max(lo)
}

#[inline]
fn clamp01(v: f64) -> f64 {
    v.min(1.0).max(0.0)
}

#[inline]
fn deg_to_rad(deg: f64) -> f64 {
    deg * PI / 180.0
}

/// JS `Math.round` (half toward +infinity).
#[inline]
fn js_round(value: f64) -> f64 {
    (value + 0.5).floor()
}

#[inline]
fn is_finite(v: f64) -> bool {
    v.is_finite()
}

/// `THREE.Vector3.prototype.normalize` — divide by `length() || 1`.
#[inline]
fn three_normalize(v: Vec3) -> Vec3 {
    let l = len_sq(v).sqrt();
    let s = if l == 0.0 || l.is_nan() { 1.0 } else { l };
    Vec3::new(v.x / s, v.y / s, v.z / s)
}

/// `normalizeVectorOrFallback` from `ConeAxisPolicy.ts` (threshold `1e-6`).
#[inline]
fn normalize_vector_or_fallback(v: Vec3, fallback: Vec3) -> Vec3 {
    if len_sq(v) < 0.000001 {
        return three_normalize(fallback);
    }
    three_normalize(v)
}

/// `normalizeOrFallback` from `ConeAxisPolicy.ts` (threshold `1e-10`).
#[inline]
fn normalize_or_fallback_1e10(v: Vec3, fallback: Vec3) -> Vec3 {
    if len_sq(v) < 1e-10 {
        return three_normalize(fallback);
    }
    three_normalize(v)
}

/// `normalizeInto` from `PlacementNormalSynthesis.ts`: returns the normalized
/// vector and whether the input was usable (otherwise the normalized fallback).
#[inline]
fn normalize_into(src: Vec3, fallback: Vec3) -> (Vec3, bool) {
    let l = len_sq(src);
    if !l.is_finite() || l < 1e-12 {
        return (three_normalize(fallback), false);
    }
    let inv = 1.0 / l.sqrt();
    (mul(src, inv), true)
}

#[inline]
fn normalize_into_fb(src: Vec3, fallback: Vec3) -> Vec3 {
    let l = len_sq(src);
    if !l.is_finite() || l < 1e-12 {
        return three_normalize(fallback);
    }
    mul(src, 1.0 / l.sqrt())
}

fn mvec(p: Vec3) -> MVec3 {
    MVec3::new(p.x as f32, p.y as f32, p.z as f32)
}

#[inline]
fn from_mvec(p: MVec3) -> Vec3 {
    Vec3::new(p.x as f64, p.y as f64, p.z as f64)
}

// ---------------------------------------------------------------------------
// Mesh access + f64 BVH traversal helpers
// ---------------------------------------------------------------------------

#[inline]
fn face_vertices(geom: &PreparedGeometry, face: u32) -> (Vec3, Vec3, Vec3) {
    let [a, b, c] = geom.mesh.tri_positions(face);
    (from_mvec(a), from_mvec(b), from_mvec(c))
}

pub(crate) fn face_triangle(geom: &PreparedGeometry, face: u32) -> (Vec3, Vec3, Vec3) {
    face_vertices(geom, face)
}

pub(crate) fn face_count(geom: &PreparedGeometry) -> usize {
    geom.mesh.triangles.len()
}

pub(crate) fn closest_point_on_triangle_f64(
    p: Vec3,
    a: Vec3,
    b: Vec3,
    c: Vec3,
) -> Vec3 {
    closest_point_on_triangle(p, a, b, c)
}

/// `closest_point_on_triangle` in f64 (standard region test, identical to the
/// mesh-core version widened to number).
fn closest_point_on_triangle(p: Vec3, a: Vec3, b: Vec3, c: Vec3) -> Vec3 {
    let ab = sub(b, a);
    let ac = sub(c, a);
    let ap = sub(p, a);
    let d1 = dot(ab, ap);
    let d2 = dot(ac, ap);
    if d1 <= 0.0 && d2 <= 0.0 {
        return a;
    }
    let bp = sub(p, b);
    let d3 = dot(ab, bp);
    let d4 = dot(ac, bp);
    if d3 >= 0.0 && d4 <= d3 {
        return b;
    }
    let vc = d1 * d4 - d3 * d2;
    if vc <= 0.0 && d1 >= 0.0 && d3 <= 0.0 {
        let v = d1 / (d1 - d3);
        return add(a, mul(ab, v));
    }
    let cp = sub(p, c);
    let d5 = dot(ab, cp);
    let d6 = dot(ac, cp);
    if d6 >= 0.0 && d5 <= d6 {
        return c;
    }
    let vb = d5 * d2 - d1 * d6;
    if vb <= 0.0 && d2 >= 0.0 && d6 <= 0.0 {
        let w = d2 / (d2 - d6);
        return add(a, mul(ac, w));
    }
    let va = d3 * d6 - d5 * d4;
    if va <= 0.0 && (d4 - d3) >= 0.0 && (d5 - d6) >= 0.0 {
        let w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
        return add(b, mul(sub(c, b), w));
    }
    let denom = 1.0 / (va + vb + vc);
    let v = vb * denom;
    let w = vc * denom;
    add(add(a, mul(ab, v)), mul(ac, w))
}

/// Möller–Trumbore ray/triangle in f64; returns `t >= 0`.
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

#[derive(Clone, Copy, Debug)]
struct RayHit {
    t: f64,
    face: u32,
    point: Vec3,
}

impl RayHit {
    fn normal(&self, geom: &PreparedGeometry) -> Vec3 {
        match face_normal(geom, self.face) {
            Some((n, _)) => n,
            None => Vec3::new(0.0, 0.0, 1.0),
        }
    }
}

/// Outward unit face normal and cross-product length for a face (world space).
/// The prepared soup is world-space, so a mirrored transform (`determinant_sign
/// = -1`) flips the winding cross product relative to the outward normal.
fn face_normal(geom: &PreparedGeometry, face: u32) -> Option<(Vec3, f64)> {
    let (a, b, c) = face_vertices(geom, face);
    let n = cross(sub(b, a), sub(c, a));
    let l2 = len_sq(n);
    if !l2.is_finite() || l2 <= 1e-24 {
        return None;
    }
    let l = l2.sqrt();
    let det_sign = if geom.determinant_sign < 0.0 { -1.0 } else { 1.0 };
    Some((mul(n, det_sign / l), l))
}

/// Every ray/triangle hit along the infinite ray with `t >= 0`, sorted by `t`.
fn ray_all_hits(geom: &PreparedGeometry, origin: Vec3, dir: Vec3) -> Vec<RayHit> {
    let layout = geom.bvh.gpu_layout();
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
                let (a, b, c) = face_vertices(geom, face);
                if let Some(t) = ray_tri_f64(origin, dir, a, b, c) {
                    if t >= 0.0 {
                        out.push(RayHit {
                            t,
                            face,
                            point: add(origin, mul(dir, t)),
                        });
                    }
                }
            }
        } else {
            if sp + 2 <= stack.len() {
                stack[sp] = node.a;
                stack[sp + 1] = node.b;
                sp += 2;
            } else {
                overflow.push(node.a);
                overflow.push(node.b);
            }
        }
    }
    out.sort_by(|a, b| a.t.partial_cmp(&b.t).unwrap_or(std::cmp::Ordering::Equal));
    out
}

/// First upward ray hit whose face belongs to `allowed`, as `(z, face)`.
pub fn triangle_surface_hit(
    geom: &PreparedGeometry,
    x: f64,
    y: f64,
    start_z: f64,
    allowed: &HashSet<u32>,
) -> Option<(f64, u32)> {
    if allowed.is_empty() {
        return None;
    }
    let hits = ray_all_hits(geom, Vec3::new(x, y, start_z), Vec3::new(0.0, 0.0, 1.0));
    for hit in hits {
        if allowed.contains(&hit.face) {
            return Some((hit.point.z, hit.face));
        }
    }
    None
}

/// Outward world normal of one prepared face.
pub fn face_outward_normal(geom: &PreparedGeometry, face: u32) -> Option<Vec3> {
    face_normal(geom, face).map(|(normal, _)| normal)
}

/// `synthesizePlacementNormal` with explicit options (dev overrides included).
#[allow(clippy::too_many_arguments)]
pub fn synthesize_surface_normal(
    geom: &PreparedGeometry,
    world_point: Vec3,
    raw_world_normal: Vec3,
    mode: &str,
    contact_radius_mm: f64,
    sample_radius_scale: Option<f64>,
    flat_threshold_deg: Option<f64>,
    crease_threshold_deg: Option<f64>,
    deadband_scale: Option<f64>,
) -> (Vec3, String) {
    let options = SynthesisOptions {
        mode: mode.to_string(),
        contact_radius_mm,
        sample_radius_scale,
        flat_threshold_deg,
        crease_threshold_deg,
        deadband_scale,
    };
    let result = synthesize_placement_normal(geom, world_point, raw_world_normal, &options);
    (result.normal, result.regime.to_string())
}

/// Early-exit check: returns true if any triangle intersects the ray with `min_t <= t < max_t`.
pub(crate) fn ray_any_hit(
    geom: &PreparedGeometry,
    origin: Vec3,
    dir: Vec3,
    min_t: f64,
    max_t: f64,
) -> bool {
    let layout = geom.bvh.gpu_layout();
    if layout.nodes.is_empty() || !(max_t > min_t) {
        return false;
    }
    let inv_dir = Vec3::new(1.0 / dir.x, 1.0 / dir.y, 1.0 / dir.z);
    let mut stack = [0u32; 128];
    let mut sp = 1usize;
    let mut overflow: Vec<u32> = Vec::new();
    stack[0] = layout.root;
    while sp > 0 || !overflow.is_empty() {
        let index = if let Some(v) = overflow.pop() {
            v
        } else {
            sp -= 1;
            stack[sp]
        };
        let node = &layout.nodes[index as usize];
        let Some((t0, t1)) = slab_interval(origin, inv_dir, node.min, node.max, min_t, max_t, dir) else {
            continue;
        };
        if t0 >= max_t || t1 < min_t {
            continue;
        }
        if node.b & layout.leaf_flag != 0 {
            let start = node.a as usize;
            let count = (node.b & !layout.leaf_flag) as usize;
            for &face in &layout.faces[start..start + count] {
                let (a, b, c) = face_vertices(geom, face);
                if let Some(t) = ray_tri_f64(origin, dir, a, b, c) {
                    if t >= min_t && t < max_t {
                        return true;
                    }
                }
            }
        } else {
            if sp + 2 <= stack.len() {
                stack[sp] = node.a;
                stack[sp + 1] = node.b;
                sp += 2;
            } else {
                overflow.push(node.a);
                overflow.push(node.b);
            }
        }
    }
    false
}

/// Nearest ray hit with `min_t <= t <= max_t`.
pub(crate) fn ray_first_hit_point(
    geom: &PreparedGeometry,
    origin: Vec3,
    dir: Vec3,
    min_t: f64,
    max_t: f64,
) -> Option<Vec3> {
    ray_nearest_hit(geom, origin, dir, min_t, max_t).map(|hit| hit.point)
}

fn ray_nearest_hit(
    geom: &PreparedGeometry,
    origin: Vec3,
    dir: Vec3,
    min_t: f64,
    max_t: f64,
) -> Option<RayHit> {
    let layout = geom.bvh.gpu_layout();
    if layout.nodes.is_empty() {
        return None;
    }
    let inv_dir = Vec3::new(1.0 / dir.x, 1.0 / dir.y, 1.0 / dir.z);
    let mut best: Option<RayHit> = None;
    let mut best_t = if max_t.is_finite() { max_t } else { f64::INFINITY };
    let mut stack = [0u32; 128];
    let mut sp = 1usize;
    let mut overflow: Vec<u32> = Vec::new();
    stack[0] = layout.root;
    while sp > 0 || !overflow.is_empty() {
        let index = if let Some(v) = overflow.pop() {
            v
        } else {
            sp -= 1;
            stack[sp]
        };
        let node = &layout.nodes[index as usize];
        let Some((t0, t1)) = slab_interval(origin, inv_dir, node.min, node.max, min_t, best_t, dir) else {
            continue;
        };
        if t0 > best_t || t1 < min_t {
            continue;
        }
        if node.b & layout.leaf_flag != 0 {
            let start = node.a as usize;
            let count = (node.b & !layout.leaf_flag) as usize;
            for &face in &layout.faces[start..start + count] {
                let (a, b, c) = face_vertices(geom, face);
                if let Some(t) = ray_tri_f64(origin, dir, a, b, c) {
                    if t >= min_t && t <= best_t {
                        if best.is_none() || t < best_t || (t == best_t && best.is_some()) {
                            best_t = t;
                            best = Some(RayHit {
                                t,
                                face,
                                point: add(origin, mul(dir, t)),
                            });
                        }
                    }
                }
            }
        } else {
            if sp + 2 <= stack.len() {
                stack[sp] = node.a;
                stack[sp + 1] = node.b;
                sp += 2;
            } else {
                overflow.push(node.a);
                overflow.push(node.b);
            }
        }
    }
    best
}

struct NearestSurface {
    dist_sq: f64,
    face: u32,
    closest: Vec3,
}

#[inline]
fn node_box_distance_sq(q: Vec3, min: [f32; 3], max: [f32; 3]) -> f64 {
    let dx = ((min[0] as f64) - q.x).max(0.0).max(q.x - (max[0] as f64));
    let dy = ((min[1] as f64) - q.y).max(0.0).max(q.y - (max[1] as f64));
    let dz = ((min[2] as f64) - q.z).max(0.0).max(q.z - (max[2] as f64));
    dx * dx + dy * dy + dz * dz
}

/// Nearest triangle to `q` within `max_distance` (f64, BVH-pruned).
fn nearest_surface(geom: &PreparedGeometry, q: Vec3, max_distance: f64) -> Option<NearestSurface> {
    let layout = geom.bvh.gpu_layout();
    if layout.nodes.is_empty() || max_distance < 0.0 || max_distance.is_nan() {
        return None;
    }
    let max_d2 = if max_distance.is_finite() {
        max_distance * max_distance
    } else {
        f64::INFINITY
    };
    let root = &layout.nodes[layout.root as usize];
    let root_d2 = node_box_distance_sq(q, root.min, root.max);
    if root_d2 > max_d2 {
        return None;
    }
    let mut best: Option<NearestSurface> = None;
    let mut best_d2 = max_d2;
    let mut stack = [(0u32, 0.0f64); 128];
    let mut sp = 1usize;
    let mut overflow: Vec<(u32, f64)> = Vec::new();
    stack[0] = (layout.root, root_d2);
    while sp > 0 || !overflow.is_empty() {
        let (index, node_d2) = if let Some(v) = overflow.pop() {
            v
        } else {
            sp -= 1;
            stack[sp]
        };
        if node_d2 > best_d2 {
            continue;
        }
        let node = &layout.nodes[index as usize];
        if node.b & layout.leaf_flag != 0 {
            let start = node.a as usize;
            let count = (node.b & !layout.leaf_flag) as usize;
            for &face in &layout.faces[start..start + count] {
                let (a, b, c) = face_vertices(geom, face);
                let closest = closest_point_on_triangle(q, a, b, c);
                let d2 = len_sq(sub(closest, q));
                if d2 <= max_d2 && best.as_ref().is_none_or(|b| d2 < b.dist_sq) {
                    best_d2 = d2;
                    best = Some(NearestSurface {
                        dist_sq: d2,
                        face,
                        closest,
                    });
                }
            }
        } else {
            let left = &layout.nodes[node.a as usize];
            let right = &layout.nodes[node.b as usize];
            let dl = node_box_distance_sq(q, left.min, left.max);
            let dr = node_box_distance_sq(q, right.min, right.max);
            let push_pair = |first: (u32, f64), second: (u32, f64), stack: &mut [(u32, f64); 128], sp: &mut usize, overflow: &mut Vec<(u32, f64)>| {
                if *sp + 2 <= stack.len() {
                    stack[*sp] = first;
                    stack[*sp + 1] = second;
                    *sp += 2;
                } else {
                    overflow.push(first);
                    overflow.push(second);
                }
            };
            let push_one = |item: (u32, f64), stack: &mut [(u32, f64); 128], sp: &mut usize, overflow: &mut Vec<(u32, f64)>| {
                if *sp < stack.len() {
                    stack[*sp] = item;
                    *sp += 1;
                } else {
                    overflow.push(item);
                }
            };
            // Push farther first so the nearer child is popped first; prune children > best_d2.
            if dl <= dr {
                if dr <= best_d2 {
                    push_pair((node.b, dr), (node.a, dl), &mut stack, &mut sp, &mut overflow);
                } else if dl <= best_d2 {
                    push_one((node.a, dl), &mut stack, &mut sp, &mut overflow);
                }
            } else if dl <= best_d2 {
                push_pair((node.a, dl), (node.b, dr), &mut stack, &mut sp, &mut overflow);
            } else if dr <= best_d2 {
                push_one((node.b, dr), &mut stack, &mut sp, &mut overflow);
            }
        }
    }
    best
}

pub(crate) fn nearest_surface_distance(
    geom: &PreparedGeometry,
    point: Vec3,
    max_distance: f64,
) -> Option<f64> {
    nearest_surface(geom, point, max_distance).map(|hit| hit.dist_sq.sqrt())
}

/// Outward normal of the triangle nearest `point` (`closestSurfaceNormal`).
pub(crate) fn nearest_surface_normal(
    geom: &PreparedGeometry,
    point: Vec3,
) -> Option<Vec3> {
    let hit = nearest_surface(geom, point, f64::INFINITY)?;
    face_normal(geom, hit.face).map(|(normal, _)| normal)
}

/// Exact signed distance at a world point (`SDFCache.exactSignedDistanceAt`).
pub(crate) fn exact_signed_distance_at(geom: &PreparedGeometry, p: Vec3, max_distance: f64) -> f64 {
    let hit = match nearest_surface(geom, p, max_distance) {
        Some(h) => h,
        None => return f64::INFINITY,
    };
    let mut d = hit.dist_sq.sqrt();
    if max_distance.is_finite() && d > max_distance {
        return f64::INFINITY;
    }
    if d > 1e-6 {
        let (a, b, c) = face_vertices(geom, hit.face);
        let n = cross(sub(b, a), sub(c, a));
        let delta = sub(p, hit.closest);
        let det_sign = if geom.determinant_sign < 0.0 { -1.0 } else { 1.0 };
        if dot(delta, n) * det_sign < 0.0 {
            d = -d;
        }
    }
    d
}

// ---------------------------------------------------------------------------
// SDFCache-equivalent grid helpers
// ---------------------------------------------------------------------------

#[inline]
fn cell_size(geom: &PreparedGeometry) -> f64 {
    geom.cell_size_mm as f64
}

/// Native distance-grid value at a quantized cell, if present.
#[inline]
fn native_grid_value(geom: &PreparedGeometry, qx: i64, qy: i64, qz: i64) -> Option<f64> {
    let grid = geom.grid.as_ref()?;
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
        return None;
    }
    Some(grid.values[(iz as usize * grid.ny + iy as usize) * grid.nx + ix as usize] as f64)
}

/// `SDFCache.distanceAt(cx, cy, cz)` for a cell centre: native value or the
/// exact signed distance at the quantized cell centre.
fn distance_at_cell(geom: &PreparedGeometry, qx: i64, qy: i64, qz: i64) -> f64 {
    if let Some(v) = native_grid_value(geom, qx, qy, qz) {
        return v;
    }
    let cs = cell_size(geom);
    let center = Vec3::new(qx as f64 * cs, qy as f64 * cs, qz as f64 * cs);
    exact_signed_distance_at(geom, center, f64::INFINITY)
}

/// `SDFCache._boundedDistanceAtQuantized`.
fn bounded_distance_at_quantized(
    geom: &PreparedGeometry,
    qx: i64,
    qy: i64,
    qz: i64,
    bound: f64,
) -> f64 {
    if let Some(v) = native_grid_value(geom, qx, qy, qz) {
        return if v > bound { bound } else { v };
    }
    let cs = cell_size(geom);
    let center = Vec3::new(qx as f64 * cs, qy as f64 * cs, qz as f64 * cs);
    let d = exact_signed_distance_at(geom, center, bound);
    if d == f64::INFINITY {
        bound
    } else {
        d.min(bound)
    }
}

/// `SDFCache._exactBoundedDistanceAt`.
fn exact_bounded_distance_at(geom: &PreparedGeometry, p: Vec3, bound: f64) -> f64 {
    let d = exact_signed_distance_at(geom, p, bound);
    if d == f64::INFINITY {
        bound
    } else {
        d.min(bound)
    }
}

const MARCH_DISTANCE_BOUND_MM: f64 = 8.0;

/// `SDFCache._marchSample`.
fn march_sample(geom: &PreparedGeometry, px: f64, py: f64, pz: f64, clearance: f64) -> f64 {
    let cs = cell_size(geom);
    let qx = js_round(px / cs) as i64;
    let qy = js_round(py / cs) as i64;
    let qz = js_round(pz / cs) as i64;
    let base = bounded_distance_at_quantized(geom, qx, qy, qz, MARCH_DISTANCE_BOUND_MM);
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
    let exact = exact_bounded_distance_at(
        geom,
        Vec3::new(px, py, pz),
        clearance.max(gap - base) + 0.001,
    );
    if exact < clearance {
        -1.0
    } else {
        exact - clearance
    }
}

/// `SDFCache._segmentIntersectsExpandedWorldBounds`.
fn segment_intersects_expanded_bounds(geom: &PreparedGeometry, a: Vec3, b: Vec3, margin: f64) -> bool {
    let min_x = geom.min.x as f64;
    let min_y = geom.min.y as f64;
    let min_z = geom.min.z as f64;
    let max_x = geom.max.x as f64;
    let max_y = geom.max.y as f64;
    let max_z = geom.max.z as f64;
    let (ax, bx) = (a.x.min(b.x), a.x.max(b.x));
    let (ay, by) = (a.y.min(b.y), a.y.max(b.y));
    let (az, bz) = (a.z.min(b.z), a.z.max(b.z));
    bx >= min_x - margin
        && ax <= max_x + margin
        && by >= min_y - margin
        && ay <= max_y + margin
        && bz >= min_z - margin
        && az <= max_z + margin
}

/// `nativeUnsignedDistanceLowerBound`.
fn native_unsigned_distance_lower_bound(geom: &PreparedGeometry, p: Vec3) -> f64 {
    let Some(grid) = geom.grid.as_ref() else {
        return f64::NEG_INFINITY;
    };
    let cs = grid.cell_size_mm as f64;
    let inv = 1.0 / cs;
    let qx = js_round(p.x * inv) as i64;
    let qy = js_round(p.y * inv) as i64;
    let qz = js_round(p.z * inv) as i64;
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
        return f64::NEG_INFINITY;
    }
    let value = grid.values[(iz as usize * grid.ny + iy as usize) * grid.nx + ix as usize] as f64;
    let dx = p.x - qx as f64 * cs;
    let dy = p.y - qy as f64 * cs;
    let dz = p.z - qz as f64 * cs;
    value.abs() - (dx * dx + dy * dy + dz * dz).sqrt()
}

// ---------------------------------------------------------------------------
// CollisionAvoidance ports
// ---------------------------------------------------------------------------

const CONTACT_CONE_COLLISION_SAFETY_MM: f64 = 0.05;
const CONTACT_CONE_TIP_IGNORE_MM: f64 = 0.25;
const CONE_TIP_SDF_MARGIN_MM: f64 = 0.15;
const CONTACT_CONE_COLLISION_SAMPLE_STEP_MM: f64 = 0.2;
const TIP_WINDOW_SAMPLE_STEP_MM: f64 = 0.025;

/// `isShaftBlocked` / `SDFCache.segmentBlocked`.
pub fn is_shaft_blocked(geom: &PreparedGeometry, start: Vec3, end: Vec3, radius_mm: f64) -> bool {
    let dx = end.x - start.x;
    let dy = end.y - start.y;
    let dz = end.z - start.z;
    let l = (dx * dx + dy * dy + dz * dz).sqrt();
    if l < 0.01 {
        return march_sample(geom, start.x, start.y, start.z, radius_mm) < 0.0;
    }
    if !segment_intersects_expanded_bounds(geom, start, end, radius_mm) {
        return false;
    }
    let inv_len = 1.0 / l;
    let ux = dx * inv_len;
    let uy = dy * inv_len;
    let uz = dz * inv_len;
    let cs = cell_size(geom);
    let min_step = cs * 0.9;
    let max_iter = 8usize.max((l / min_step).ceil() as usize + 2);
    let mut t = 0.0;
    for _ in 0..max_iter {
        let advance = march_sample(
            geom,
            start.x + ux * t,
            start.y + uy * t,
            start.z + uz * t,
            radius_mm,
        );
        if advance < 0.0 {
            return true;
        }
        t += if advance > min_step { advance } else { min_step };
        if t >= l {
            break;
        }
    }
    march_sample(geom, end.x, end.y, end.z, radius_mm) < 0.0
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct ConeSweep {
    pub start: Vec3,
    pub end: Vec3,
    pub start_radius: f64,
    pub end_radius: f64,
}

/// `contactConeTipIgnoreMm`.
pub(crate) fn contact_cone_tip_ignore_mm(start_radius: f64) -> f64 {
    CONTACT_CONE_TIP_IGNORE_MM.max(start_radius + CONTACT_CONE_COLLISION_SAFETY_MM + CONE_TIP_SDF_MARGIN_MM)
}

/// `isContactConeBlocked` over the prepared geometry's SDF.
pub(crate) fn is_contact_cone_blocked(geom: &PreparedGeometry, cone: &ConeSweep) -> bool {
    let dx = cone.end.x - cone.start.x;
    let dy = cone.end.y - cone.start.y;
    let dz = cone.end.z - cone.start.z;
    let length = (dx * dx + dy * dy + dz * dz).sqrt();
    if length <= 0.000001 {
        return false;
    }
    let cs = cell_size(geom);
    let min_step = CONTACT_CONE_COLLISION_SAMPLE_STEP_MM.min(cs * 0.8).max(0.1);
    let tip_ignore = contact_cone_tip_ignore_mm(cone.start_radius);
    let start_t = 1.0f64.min(tip_ignore / length);
    let max_radius = cone.end_radius + CONTACT_CONE_COLLISION_SAFETY_MM;
    let has_grid = cs > 0.0 && cs.is_finite();
    let can_use_tight_bound = has_grid && geom.determinant_sign > 0.0;
    let mut t = start_t;
    loop {
        let radius = cone.start_radius
            + (cone.end_radius - cone.start_radius) * t
            + CONTACT_CONE_COLLISION_SAFETY_MM;
        let px = cone.start.x + dx * t;
        let py = cone.start.y + dy * t;
        let pz = cone.start.z + dz * t;
        if has_grid {
            let qx = js_round(px / cs) as i64;
            let qy = js_round(py / cs) as i64;
            let qz = js_round(pz / cs) as i64;
            let cx = qx as f64 * cs;
            let cy = qy as f64 * cs;
            let cz = qz as f64 * cs;
            let g = ((px - cx).powi(2) + (py - cy).powi(2) + (pz - cz).powi(2)).sqrt();
            let d_grid = distance_at_cell(geom, qx, qy, qz);
            if d_grid - g >= radius {
                if t >= 1.0 {
                    break;
                }
                let advance_mm = ((d_grid - g) - max_radius).max(min_step);
                t = (t + advance_mm / length).min(1.0);
                continue;
            }
            if d_grid + g < radius {
                return true;
            }
            let bound = if can_use_tight_bound {
                (max_radius + 0.25).max(g - d_grid) + 1e-4
            } else {
                f64::INFINITY
            };
            let distance = exact_signed_distance_at(geom, Vec3::new(px, py, pz), bound);
            if distance < radius {
                return true;
            }
            if t >= 1.0 {
                break;
            }
            let advance_mm = (distance - max_radius).max(min_step);
            t = (t + advance_mm / length).min(1.0);
        } else {
            let distance = exact_signed_distance_at(geom, Vec3::new(px, py, pz), f64::INFINITY);
            if distance < radius {
                return true;
            }
            if t >= 1.0 {
                break;
            }
            let advance_mm = (distance - max_radius).max(min_step);
            t = (t + advance_mm / length).min(1.0);
        }
    }
    false
}

/// `isTipWindowAxisClear` over the prepared geometry's SDF.
pub(crate) fn is_tip_window_axis_clear_sdf(
    geom: &PreparedGeometry,
    cone: &ConeSweep,
    min_clear: f64,
) -> bool {
    let dx = cone.end.x - cone.start.x;
    let dy = cone.end.y - cone.start.y;
    let dz = cone.end.z - cone.start.z;
    let length = (dx * dx + dy * dy + dz * dz).sqrt();
    if length <= 1e-6 {
        return true;
    }
    let window_len = length.min(contact_cone_tip_ignore_mm(cone.start_radius));
    let req_clear = min_clear.max(0.0) + 1e-4;
    let cs = cell_size(geom);
    let has_grid = cs > 0.0 && cs.is_finite();
    let can_use_tight_bound = has_grid && geom.determinant_sign > 0.0;
    let mut s = 0.0;
    loop {
        let t = s / length;
        let px = cone.start.x + dx * t;
        let py = cone.start.y + dy * t;
        let pz = cone.start.z + dz * t;
        let advance_mm;
        if has_grid {
            let qx = js_round(px / cs) as i64;
            let qy = js_round(py / cs) as i64;
            let qz = js_round(pz / cs) as i64;
            let cx = qx as f64 * cs;
            let cy = qy as f64 * cs;
            let cz = qz as f64 * cs;
            let g = ((px - cx).powi(2) + (py - cy).powi(2) + (pz - cz).powi(2)).sqrt();
            let d_grid = distance_at_cell(geom, qx, qy, qz);
            if d_grid - g >= req_clear {
                if s >= window_len {
                    break;
                }
                advance_mm = TIP_WINDOW_SAMPLE_STEP_MM.max((d_grid - g) - min_clear);
                s = (s + advance_mm).min(window_len);
                continue;
            }
            if d_grid + g <= min_clear {
                return false;
            }
            let bound = if can_use_tight_bound {
                req_clear.max(g - d_grid) + 1e-4
            } else {
                f64::INFINITY
            };
            let d = exact_signed_distance_at(geom, Vec3::new(px, py, pz), bound);
            if d <= min_clear {
                return false;
            }
            if s >= window_len {
                break;
            }
            advance_mm = TIP_WINDOW_SAMPLE_STEP_MM.max(d - min_clear);
        } else {
            let d = exact_signed_distance_at(geom, Vec3::new(px, py, pz), f64::INFINITY);
            if d <= min_clear {
                return false;
            }
            if s >= window_len {
                break;
            }
            advance_mm = TIP_WINDOW_SAMPLE_STEP_MM.max(d - min_clear);
        }
        s = (s + advance_mm).min(window_len);
    }
    true
}

/// `isUnresolvedTipInsideMesh`: buried-tip test with the minima thin-rim guard.
pub fn is_unresolved_tip_inside_mesh(
    geom: &PreparedGeometry,
    pos: Vec3,
    is_minima: bool,
) -> bool {
    if geom.mesh.triangles.is_empty() {
        return false;
    }
    if exact_signed_distance_at(geom, pos, f64::INFINITY) >= -0.035 {
        return false;
    }
    if !is_minima {
        return true;
    }
    ray_first_hit_point(
        geom,
        Vec3::new(pos.x, pos.y, pos.z - 100.0),
        Vec3::new(0.0, 0.0, 1.0),
        0.0,
        99.95,
    )
    .is_some()
}

/// `isSurfaceContactValid`.
pub fn is_surface_contact_valid(geom: &PreparedGeometry, pos: Vec3, outward_normal: Vec3) -> bool {
    let l = hypot3(outward_normal);
    if !(l > 1e-9) {
        return false;
    }
    if !(exact_signed_distance_at(geom, pos, f64::INFINITY).abs() <= 0.045) {
        return false;
    }
    let s = 0.15 / l;
    exact_signed_distance_at(
        geom,
        add(pos, mul(outward_normal, s)),
        f64::INFINITY,
    ) >= 0.05
}

/// `maxClearConeBodyRadiusMm`.
pub fn max_clear_cone_body_radius_mm(
    geom: &PreparedGeometry,
    cone_start: Vec3,
    socket_pos: Vec3,
    r_contact: f64,
    safety_mm: f64,
) -> f64 {
    let dx = socket_pos.x - cone_start.x;
    let dy = socket_pos.y - cone_start.y;
    let dz = socket_pos.z - cone_start.z;
    let length = (dx * dx + dy * dy + dz * dz).sqrt();
    if length <= 1e-6 {
        return f64::INFINITY;
    }
    let t0 = 1.0f64.min(contact_cone_tip_ignore_mm(r_contact) / length);
    let steps = 1usize.max((((1.0 - t0) * length) / 0.1).ceil() as usize);
    let mut bound = f64::INFINITY;
    for i in 0..=steps {
        let t = t0 + ((1.0 - t0) * i as f64) / steps as f64;
        if t <= 1e-9 {
            continue;
        }
        let d = exact_signed_distance_at(
            geom,
            Vec3::new(cone_start.x + dx * t, cone_start.y + dy * t, cone_start.z + dz * t),
            f64::INFINITY,
        );
        bound = bound.min((d - safety_mm - r_contact * (1.0 - t)) / t);
    }
    bound.max(0.0)
}

/// `contactConeSweepOf`.
fn contact_cone_sweep_of(cone: &ContactConeEntity, socket_pos: Option<Vec3>) -> ConeSweep {
    let n = cone.surface_normal.unwrap_or(cone.normal);
    let thickness = if cone.profile.is_disk() {
        cone.disk_length_override
            .unwrap_or_else(|| calculate_disk_thickness(n, cone.normal, &cone.profile))
    } else {
        0.0
    };
    let start = add(cone.pos, mul(n, thickness));
    let end = socket_pos.unwrap_or_else(|| get_final_socket_position(cone));
    ConeSweep {
        start,
        end,
        start_radius: cone.profile.contact_diameter_mm / 2.0,
        end_radius: cone.profile.body_diameter_mm / 2.0,
    }
}

/// Frustum clearance for an already-resolved cone sweep; `None` when the mesh has no triangles.
pub fn is_cone_sweep_frustum_clear(
    geom: &PreparedGeometry,
    start: Vec3,
    end: Vec3,
    start_radius_mm: f64,
    end_radius_mm: f64,
) -> Option<bool> {
    if geom.mesh.triangles.is_empty() {
        return None;
    }
    let sweep = ConeSweep {
        start,
        end,
        start_radius: start_radius_mm,
        end_radius: end_radius_mm,
    };
    Some(!is_contact_cone_blocked(geom, &sweep) && is_tip_window_axis_clear_sdf(geom, &sweep, 0.0))
}

/// Extract and build a leaf cap anchor at a contact, matching
/// `extractSphericalCapDescriptor` + `buildLeafCapAnchor`.
pub fn extract_leaf_cap_anchor_at(
    geom: &PreparedGeometry,
    world_point: Vec3,
    raw_normal: Vec3,
    contact_radius_mm: f64,
    leaf_rim_slack_deg: f64,
) -> Option<LeafCapAnchorDto> {
    let cap = extract_spherical_cap_descriptor(
        geom,
        world_point,
        raw_normal,
        contact_radius_mm,
        leaf_rim_slack_deg,
    );
    build_leaf_cap_anchor(world_point, &cap, raw_normal)
}

/// `isContactConeFrustumClearOnMesh`; `None` when the mesh has no BVH.
pub fn is_contact_cone_frustum_clear_on_mesh(
    geom: &PreparedGeometry,
    cone: &ContactConeEntity,
    socket_pos: Option<Vec3>,
) -> Option<bool> {
    if geom.mesh.triangles.is_empty() {
        return None;
    }
    let sweep = contact_cone_sweep_of(cone, socket_pos);
    Some(!is_contact_cone_blocked(geom, &sweep) && is_tip_window_axis_clear_sdf(geom, &sweep, 0.0))
}

// ---------------------------------------------------------------------------
// ContactDisk / ContactCone utils
// ---------------------------------------------------------------------------

const DEFAULT_MIN_DISK_THICKNESS_MM: f64 = 0.1;
const DEFAULT_STANDOFF_ANGLE_THRESHOLD_RAD: f64 = PI / 4.0;
const DEFAULT_LEGACY_MAX_STANDOFF_MM: f64 = 1.5;
const DEFAULT_LEGACY_CLAMPED_MAX_STANDOFF_MM: f64 = 0.35;
const MAX_STANDOFF_ANGLE_RAD: f64 = PI * 0.5 * 0.9;
const DISK_EPS: f64 = 1e-8;

/// `calculateDiskThickness` (`contactDiskUtils.ts`).
pub fn calculate_disk_thickness(
    surface_normal: Vec3,
    cone_axis: Vec3,
    profile: &SupportTipProfile,
) -> f64 {
    let threshold = profile
        .standoff_angle_threshold
        .unwrap_or(DEFAULT_STANDOFF_ANGLE_THRESHOLD_RAD);
    let min_thickness = (profile
        .disk_thickness_mm
        .unwrap_or(DEFAULT_MIN_DISK_THICKNESS_MM))
    .max(profile.contact_diameter_mm.max(0.0) / 2.0);
    let raw_max = profile
        .max_standoff_mm
        .unwrap_or(DEFAULT_LEGACY_MAX_STANDOFF_MM);
    let max_standoff = if raw_max == DEFAULT_LEGACY_MAX_STANDOFF_MM {
        DEFAULT_LEGACY_CLAMPED_MAX_STANDOFF_MM
    } else {
        raw_max
    };
    let max_thickness = min_thickness.max(max_standoff);
    let n_len_sq = len_sq(surface_normal);
    let a_len_sq = len_sq(cone_axis);
    if n_len_sq < DISK_EPS || a_len_sq < DISK_EPS {
        return min_thickness;
    }
    let inv_mag = 1.0 / (n_len_sq * a_len_sq).sqrt();
    let clamped_dot = clamp(dot(surface_normal, cone_axis) * inv_mag, -1.0, 1.0);
    let angle = clamped_dot.acos();
    if angle <= threshold {
        return min_thickness;
    }
    let effective_angle = angle.min(MAX_STANDOFF_ANGLE_RAD);
    let denom = DISK_EPS.max(MAX_STANDOFF_ANGLE_RAD - threshold);
    let t = (effective_angle - threshold) / denom;
    let factor = clamp01(t);
    min_thickness + factor * (max_thickness - min_thickness)
}

/// `getFinalSocketPosition` (`contactConeUtils.ts`).
pub fn get_final_socket_position(cone: &ContactConeEntity) -> Vec3 {
    let effective_surface_normal = cone.surface_normal.unwrap_or(cone.normal);
    let offset = if cone.profile.is_disk() {
        match cone.disk_length_override {
            Some(v) => v,
            None => calculate_disk_thickness(effective_surface_normal, cone.normal, &cone.profile),
        }
    } else {
        0.0
    };
    let start = add(cone.pos, mul(effective_surface_normal, offset));
    add(start, mul(cone.normal, cone.profile.length_mm))
}

// ---------------------------------------------------------------------------
// ConeAxisPolicy.ts
// ---------------------------------------------------------------------------

pub const MAX_CONE_AXIS_DEVIATION_FROM_SURFACE_NORMAL_DEG: f64 = 30.0;
pub const MAX_SIDE_WALL_CONTACT_LEAN_DEG: f64 = 75.0;

fn apply_axis_angle(v: Vec3, axis: Vec3, angle: f64) -> Vec3 {
    // THREE.Vector3.applyAxisAngle (Rodrigues), axis already unit length.
    let cos_a = angle.cos();
    let sin_a = angle.sin();
    let cross_av = cross(axis, v);
    let dot_av = dot(axis, v);
    add(
        add(mul(v, cos_a), mul(cross_av, sin_a)),
        mul(axis, dot_av * (1.0 - cos_a)),
    )
}

/// `clampConeAxisDeviationFromSurfaceNormal`.
pub fn clamp_cone_axis_deviation_from_surface_normal(
    surface_normal: Vec3,
    desired_cone_axis: Vec3,
    max_deviation_deg: f64,
) -> Vec3 {
    let normal = normalize_or_fallback_1e10(surface_normal, Vec3::new(0.0, 0.0, 1.0));
    let mut cone_axis_vec = normalize_or_fallback_1e10(desired_cone_axis, surface_normal);
    let max_deviation_rad = deg_to_rad(max_deviation_deg);
    let normal_len = len(normal);
    let axis_len = len(cone_axis_vec);
    let deviation_rad = if normal_len * axis_len == 0.0 {
        0.0
    } else {
        clamp(dot(cone_axis_vec, normal) / (normal_len * axis_len), -1.0, 1.0).acos()
    };
    if deviation_rad <= max_deviation_rad + 1e-6 {
        return cone_axis_vec;
    }
    let mut rotation_axis = cross(normal, cone_axis_vec);
    if len_sq(rotation_axis) < 1e-10 {
        rotation_axis = cross(Vec3::new(0.0, 0.0, 1.0), normal);
        if len_sq(rotation_axis) < 1e-10 {
            rotation_axis = cross(Vec3::new(1.0, 0.0, 0.0), normal);
        }
    }
    rotation_axis = three_normalize(rotation_axis);
    cone_axis_vec = three_normalize(apply_axis_angle(normal, rotation_axis, max_deviation_rad));
    cone_axis_vec
}

fn clamp_axis_downward(axis: Vec3) -> Vec3 {
    if axis.z <= 0.0 {
        return axis;
    }
    let h_len = (axis.x * axis.x + axis.y * axis.y).sqrt();
    if h_len < 0.001 {
        return Vec3::new(0.0, 0.0, -1.0);
    }
    let tilt_rad = PI / 36.0;
    let scale = 1.0 / h_len;
    Vec3::new(
        axis.x * scale * tilt_rad.cos(),
        axis.y * scale * tilt_rad.cos(),
        -tilt_rad.sin(),
    )
}

/// `resolveConeAxisPolicy` — returns the effective cone axis.
pub fn resolve_cone_axis_policy(
    surface_normal: Vec3,
    cone_angle_mode: &str,
    adaptive_cone_angle_offset_deg: f64,
) -> Vec3 {
    let normal = normalize_or_fallback_1e10(surface_normal, Vec3::new(0.0, 0.0, 1.0));
    let up = Vec3::new(0.0, 0.0, 1.0);
    let surface_angle_from_up_deg =
        clamp(dot(normal, up) / (len(normal) * len(up)), -1.0, 1.0).acos() * (180.0 / PI);
    let mut cone_axis_vec = normal;
    if cone_angle_mode == "locked" {
        let forced = if surface_angle_from_up_deg >= 110.0 && surface_angle_from_up_deg <= 140.0 {
            Some(140.0)
        } else if surface_angle_from_up_deg >= 85.0 && surface_angle_from_up_deg < 110.0 {
            Some(110.0)
        } else {
            None
        };
        if let Some(forced_angle) = forced {
            let mut horizontal = Vec3::new(normal.x, normal.y, 0.0);
            if len_sq(horizontal) > 1e-10 {
                horizontal = three_normalize(horizontal);
                let forced_rad = deg_to_rad(forced_angle);
                let horizontal_mag = forced_rad.sin();
                let vertical = forced_rad.cos();
                cone_axis_vec = three_normalize(add(mul(horizontal, horizontal_mag), mul(up, vertical)));
            }
        }
    } else if cone_angle_mode == "adaptive" {
        let mut horizontal = Vec3::new(normal.x, normal.y, 0.0);
        if len_sq(horizontal) > 1e-10 {
            horizontal = three_normalize(horizontal);
            let ramp_start_deg = 90.0;
            let ramp_end_deg = 180.0;
            let raw_offset = if adaptive_cone_angle_offset_deg.is_nan() {
                30.0
            } else {
                adaptive_cone_angle_offset_deg
            };
            let max_offset_deg = clamp(
                raw_offset,
                0.0,
                MAX_CONE_AXIS_DEVIATION_FROM_SURFACE_NORMAL_DEG,
            );
            let t = clamp(
                (surface_angle_from_up_deg - ramp_start_deg) / (ramp_end_deg - ramp_start_deg),
                0.0,
                1.0,
            );
            let offset_deg = max_offset_deg * (1.0 - t);
            let forced_angle = (surface_angle_from_up_deg + offset_deg).min(180.0);
            let forced_rad = deg_to_rad(forced_angle);
            let horizontal_mag = forced_rad.sin();
            let vertical = forced_rad.cos();
            cone_axis_vec = three_normalize(add(mul(horizontal, horizontal_mag), mul(up, vertical)));
        }
    } else if surface_angle_from_up_deg >= 90.0 && surface_angle_from_up_deg <= 95.0 {
        let mut horizontal = Vec3::new(normal.x, normal.y, 0.0);
        if len_sq(horizontal) > 1e-10 {
            horizontal = three_normalize(horizontal);
            let tilt_rad = deg_to_rad(10.0);
            let down = Vec3::new(0.0, 0.0, -1.0);
            cone_axis_vec = three_normalize(add(
                mul(horizontal, tilt_rad.cos()),
                mul(down, tilt_rad.sin()),
            ));
        }
    }
    let cone_axis = clamp_cone_axis_deviation_from_surface_normal(
        normal,
        cone_axis_vec,
        MAX_CONE_AXIS_DEVIATION_FROM_SURFACE_NORMAL_DEG,
    );
    clamp_axis_downward(cone_axis)
}

/// `renderedConeLeanFromVerticalDeg`.
pub fn rendered_cone_lean_from_vertical_deg(cone_axis: Vec3) -> f64 {
    let axis = normalize_or_fallback_1e10(cone_axis, Vec3::new(0.0, 0.0, -1.0));
    (axis.x.hypot(axis.y).atan2(-axis.z) * 180.0) / PI
}

/// `isRenderedConeSideWall`.
pub fn is_rendered_cone_side_wall(cone_normal: Vec3) -> bool {
    rendered_cone_lean_from_vertical_deg(cone_normal) > MAX_SIDE_WALL_CONTACT_LEAN_DEG
}

/// `coneAxisLeanFromVerticalDeg`.
pub fn cone_axis_lean_from_vertical_deg(
    surface_normal: Vec3,
    cone_angle_mode: &str,
    adaptive_cone_angle_offset_deg: f64,
) -> f64 {
    let cone_axis =
        resolve_cone_axis_policy(surface_normal, cone_angle_mode, adaptive_cone_angle_offset_deg);
    rendered_cone_lean_from_vertical_deg(cone_axis)
}

/// `isSideWallContact`.
pub fn is_side_wall_contact(
    surface_normal: Vec3,
    cone_angle_mode: &str,
    adaptive_cone_angle_offset_deg: f64,
) -> bool {
    cone_axis_lean_from_vertical_deg(
        surface_normal,
        cone_angle_mode,
        adaptive_cone_angle_offset_deg,
    ) > MAX_SIDE_WALL_CONTACT_LEAN_DEG
}

/// `maxConeBodyDiameterForContact`.
pub fn max_cone_body_diameter_for_contact(
    cone_axis: Vec3,
    socket_pos: Vec3,
    tip_pos: Vec3,
) -> f64 {
    let axis = normalize_or_fallback_1e10(cone_axis, Vec3::new(0.0, 0.0, -1.0));
    let lean_sin = axis.x.hypot(axis.y);
    if lean_sin <= 1e-9 {
        return f64::INFINITY;
    }
    (2.0 * (tip_pos.z - socket_pos.z) / lean_sin).max(0.0)
}

/// `coneKeepsContactHighest`.
pub fn cone_keeps_contact_highest(
    cone_axis: Vec3,
    socket_pos: Vec3,
    tip_pos: Vec3,
    body_diameter_mm: f64,
) -> bool {
    let axis = normalize_or_fallback_1e10(cone_axis, Vec3::new(0.0, 0.0, -1.0));
    let socket_rim_rise_mm = (body_diameter_mm / 2.0) * axis.x.hypot(axis.y);
    socket_pos.z + socket_rim_rise_mm <= tip_pos.z + 1e-6
}

/// `trunkContactConeRejectionKind` (`autoPlace.ts:3371`).
pub fn trunk_contact_cone_rejection_kind(cone: &ContactConeEntity) -> Option<String> {
    let mut chord_is_side_wall = false;
    if cone.disk_length_override.is_some() {
        let socket = get_final_socket_position(cone);
        let chord = sub(socket, cone.pos);
        let cl = hypot3(chord);
        if cl > 1e-6 {
            chord_is_side_wall =
                is_rendered_cone_side_wall(Vec3::new(chord.x / cl, chord.y / cl, chord.z / cl));
        }
    }
    let is_side_wall = chord_is_side_wall || is_rendered_cone_side_wall(cone.normal);
    if is_side_wall {
        return Some("side-wall".to_string());
    }
    if !cone_keeps_contact_highest(
        cone.normal,
        get_final_socket_position(cone),
        cone.pos,
        cone.profile.body_diameter_mm,
    ) {
        return Some("above-tip".to_string());
    }
    None
}

/// `trunkContactConeRejectionMessage`.
pub fn trunk_contact_cone_rejection_message(
    cone: &ContactConeEntity,
    candidate_id: &str,
) -> Option<String> {
    match trunk_contact_cone_rejection_kind(cone).as_deref() {
        Some("side-wall") => Some(format!(
            "Rejected {}: side-wall trunk too shallow (cone within {}° of flat)",
            candidate_id,
            90.0 - MAX_SIDE_WALL_CONTACT_LEAN_DEG
        )),
        Some("above-tip") => Some(format!(
            "Rejected {}: contact cone rises above its tip after socket placement",
            candidate_id
        )),
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// ContactDiskInteraction.ts / PlacementNormalSynthesis thin-wall probe
// ---------------------------------------------------------------------------

const LEGACY_MAX_STANDOFF_MM: f64 = 1.5;
const LEGACY_CLAMPED_MAX_STANDOFF_MM: f64 = 0.35;
const SAFE_B_MIN_CORNER_SPREAD_RAD: f64 = 35.0 * PI / 180.0;

/// `computeThinWallMaxSafePenetrationMm`.
pub fn compute_thin_wall_max_safe_penetration_mm(
    geom: &PreparedGeometry,
    world_point: Vec3,
    surface_normal: Vec3,
    max_probe_mm: f64,
) -> Option<f64> {
    if !max_probe_mm.is_finite() || max_probe_mm <= 0.015 {
        return None;
    }
    if !world_point.x.is_finite() || !world_point.y.is_finite() || !world_point.z.is_finite() {
        return None;
    }
    if geom.mesh.triangles.is_empty() {
        return None;
    }
    let n_len_sq = len_sq(surface_normal);
    if !n_len_sq.is_finite() || n_len_sq < 1e-12 {
        return None;
    }
    let dir = mul(surface_normal, -1.0 / n_len_sq.sqrt());
    let far_local = max_probe_mm;
    if !far_local.is_finite() || !(far_local > 1e-12) {
        return None;
    }
    let step_eps = far_local * 1e-4;
    let mut cur_near = far_local * (0.015 / max_probe_mm);
    let det_sign = if geom.determinant_sign < 0.0 { -1.0 } else { 1.0 };
    for _ in 0..4 {
        if cur_near >= far_local {
            break;
        }
        let Some(hit) = ray_nearest_hit(geom, world_point, dir, cur_near, far_local) else {
            return None;
        };
        let (a, b, c) = face_vertices(geom, hit.face);
        let tri_n = cross(sub(b, a), sub(c, a));
        let cross_len_sq = len_sq(tri_n);
        if !cross_len_sq.is_finite() || cross_len_sq <= 1e-24 {
            cur_near = hit.t + step_eps;
            continue;
        }
        let tri_n = mul(tri_n, det_sign / cross_len_sq.sqrt());
        if dot(dir, tri_n) > 0.1 {
            let world_dist = dist(hit.point, world_point);
            if world_dist >= 0.015 && world_dist < max_probe_mm {
                let clamped = js_round(0.45 * world_dist * 1e6) / 1e6;
                return Some(if clamped == 0.0 { 0.0 } else { clamped });
            }
            return None;
        }
        cur_near = hit.t + step_eps;
    }
    None
}

/// `calculateSafeOffsetDetailed` specialized to the exact contact-cone sweep.
fn calculate_safe_offset_detailed(
    geom: &PreparedGeometry,
    surface_pos: Vec3,
    surface_normal: Vec3,
    target_pos: Vec3,
    min_offset: f64,
    max_offset: f64,
    step: f64,
    exact_cone_radii: (f64, f64),
    shift_target_rigidly: bool,
    max_offset_scale: f64,
) -> (f64, Option<bool>) {
    let n_len = hypot3(surface_normal);
    let (nx, ny, nz) = if n_len > 0.0 {
        (surface_normal.x / n_len, surface_normal.y / n_len, surface_normal.z / n_len)
    } else {
        (0.0, 0.0, 0.0)
    };
    let normalized_step = 0.025f64.max(step);
    let scale = if max_offset_scale.is_finite() && max_offset_scale > 0.0 {
        max_offset_scale
    } else {
        1.0
    };
    let effective_max_offset = min_offset.max(max_offset * scale);
    let test_offset = |offset: f64| -> bool {
        let start = Vec3::new(
            surface_pos.x + nx * offset,
            surface_pos.y + ny * offset,
            surface_pos.z + nz * offset,
        );
        let delta_offset = offset - min_offset;
        let end = if shift_target_rigidly {
            Vec3::new(
                target_pos.x + nx * delta_offset,
                target_pos.y + ny * delta_offset,
                target_pos.z + nz * delta_offset,
            )
        } else {
            target_pos
        };
        is_contact_cone_blocked(
            geom,
            &ConeSweep {
                start,
                end,
                start_radius: exact_cone_radii.0,
                end_radius: exact_cone_radii.1,
            },
        )
    };

    if !test_offset(min_offset) {
        return (min_offset, Some(false));
    }
    let mut previous_blocked_offset = min_offset;
    let mut t = min_offset + normalized_step;
    while previous_blocked_offset < effective_max_offset - 1e-6 {
        let clamped_offset = t.min(effective_max_offset);
        if !test_offset(clamped_offset) {
            let mut low = previous_blocked_offset;
            let mut high = clamped_offset;
            for _ in 0..6 {
                let mid = (low + high) / 2.0;
                if test_offset(mid) {
                    low = mid;
                } else {
                    high = mid;
                }
            }
            return (high, Some(false));
        }
        previous_blocked_offset = clamped_offset;
        if clamped_offset >= effective_max_offset - 1e-9 {
            break;
        }
        t += normalized_step;
    }
    (effective_max_offset, Some(true))
}

#[allow(clippy::too_many_arguments)]
fn resolve_collision_aware_disk_thickness(
    cone: &ContactConeEntity,
    contact_pos: Vec3,
    surface_normal: Vec3,
    socket_target: Vec3,
    geom: Option<&PreparedGeometry>,
    _uncollided_thickness: f64,
    effective_min_thickness: f64,
    allow_cold_collision: bool,
    edge_safeguards: bool,
    effective_corner_meta: Option<(f64, bool)>,
    has_fixed_socket: bool,
) -> (f64, Option<bool>) {
    let Some(geom) = geom else {
        return (effective_min_thickness, None);
    };
    if !cone.profile.is_disk() {
        return (effective_min_thickness, None);
    }
    let body_radius = cone.profile.body_diameter_mm / 2.0;
    let raw_max_standoff = cone
        .profile
        .max_standoff_mm
        .unwrap_or(LEGACY_MAX_STANDOFF_MM);
    let base_max_standoff = if raw_max_standoff == LEGACY_MAX_STANDOFF_MM {
        LEGACY_CLAMPED_MAX_STANDOFF_MM
    } else {
        raw_max_standoff
    };
    let use_corner_exact_sweep = edge_safeguards
        && effective_corner_meta.is_some_and(|(theta, _)| theta >= SAFE_B_MIN_CORNER_SPREAD_RAD);
    let shift_target_rigidly = use_corner_exact_sweep && !has_fixed_socket;
    let max_offset_scale = if use_corner_exact_sweep
        && effective_corner_meta.is_some_and(|(_, is_concave)| is_concave)
    {
        std::f64::consts::SQRT_2
    } else {
        1.0
    };
    let effective_max_standoff = base_max_standoff * max_offset_scale;
    if effective_max_standoff <= effective_min_thickness + 1e-6 {
        return (effective_min_thickness, None);
    }
    if !allow_cold_collision && geom.grid.is_none() {
        return (effective_min_thickness, None);
    }
    let detailed = calculate_safe_offset_detailed(
        geom,
        contact_pos,
        surface_normal,
        socket_target,
        effective_min_thickness,
        base_max_standoff,
        0.05,
        (
            0.001f64.max(cone.profile.contact_diameter_mm / 2.0),
            0.001f64.max(body_radius),
        ),
        shift_target_rigidly,
        max_offset_scale,
    );
    detailed
}

/// `recomputeContactConeWithStatus` (`ContactDiskInteraction.ts`) plus the
/// disk-thickness resolver and contact-cone invariant gates.
#[allow(clippy::too_many_arguments)]
pub fn recompute_contact_cone_with_status(
    cone: &ContactConeEntity,
    next_contact_pos: Vec3,
    next_surface_normal: Vec3,
    fixed_socket_pos: Option<Vec3>,
    geom: Option<&PreparedGeometry>,
    edge_safeguards: bool,
    allow_cold_collision: bool,
) -> (ContactConeEntity, bool) {
    let socket = fixed_socket_pos.unwrap_or_else(|| get_final_socket_position(cone));
    let socket_x = socket.x;
    let socket_y = socket.y;
    let socket_z = socket.z;

    let mut nx = next_surface_normal.x;
    let mut ny = next_surface_normal.y;
    let mut nz = next_surface_normal.z;
    if nx * nx + ny * ny + nz * nz < 0.000001 {
        nx = 0.0;
        ny = 0.0;
        nz = 1.0;
    }
    let nl = (nx * nx + ny * ny + nz * nz).sqrt();
    nx /= nl;
    ny /= nl;
    nz /= nl;
    let surface_normal_vec = Vec3::new(nx, ny, nz);

    let mut ax = socket_x - next_contact_pos.x;
    let mut ay = socket_y - next_contact_pos.y;
    let mut az = socket_z - next_contact_pos.z;
    if ax * ax + ay * ay + az * az < 0.000001 {
        ax = cone.normal.x;
        ay = cone.normal.y;
        az = cone.normal.z;
    }
    if ax * ax + ay * ay + az * az < 0.000001 {
        ax = nx;
        ay = ny;
        az = nz;
    }
    let al = (ax * ax + ay * ay + az * az).sqrt();
    ax /= al;
    ay /= al;
    az /= al;

    let mut ux = ax;
    let mut uy = ay;
    let mut uz = az;
    let mut uncollided_thickness = 0.0;
    let disk_profile = if cone.profile.is_disk() {
        Some(&cone.profile)
    } else {
        None
    };
    if let Some(disk_profile) = disk_profile {
        let set_axis_for_offset = |offset: f64| -> (f64, f64, f64) {
            let mut tx = socket_x - (next_contact_pos.x + nx * offset);
            let mut ty = socket_y - (next_contact_pos.y + ny * offset);
            let mut tz = socket_z - (next_contact_pos.z + nz * offset);
            let mut t_len_sq = tx * tx + ty * ty + tz * tz;
            if t_len_sq < 0.000001 {
                tx = ax;
                ty = ay;
                tz = az;
                t_len_sq = 1.0;
            }
            let tl = t_len_sq.sqrt();
            (tx / tl, ty / tl, tz / tl)
        };
        let mut converged = false;
        for i in 0..32 {
            let axis_scratch = Vec3::new(ux, uy, uz);
            let next_thickness =
                calculate_disk_thickness(surface_normal_vec, axis_scratch, disk_profile);
            let diff = (next_thickness - uncollided_thickness).abs();
            uncollided_thickness = next_thickness;
            let next_axis = set_axis_for_offset(uncollided_thickness);
            ux = next_axis.0;
            uy = next_axis.1;
            uz = next_axis.2;
            if i > 0 && diff <= 1e-13 {
                converged = true;
                break;
            }
        }
        if !converged {
            let neg_n = Vec3::new(-nx, -ny, -nz);
            let mut lo = 0.0;
            let mut hi =
                uncollided_thickness.max(calculate_disk_thickness(surface_normal_vec, neg_n, disk_profile));
            let a_lo = set_axis_for_offset(lo);
            let f_lo = calculate_disk_thickness(
                surface_normal_vec,
                Vec3::new(a_lo.0, a_lo.1, a_lo.2),
                disk_profile,
            ) - lo;
            let a_hi = set_axis_for_offset(hi);
            let f_hi = calculate_disk_thickness(
                surface_normal_vec,
                Vec3::new(a_hi.0, a_hi.1, a_hi.2),
                disk_profile,
            ) - hi;
            if f_lo >= 0.0 && f_hi <= 0.0 {
                for _ in 0..52 {
                    let mid = 0.5 * (lo + hi);
                    let a_mid = set_axis_for_offset(mid);
                    if calculate_disk_thickness(
                        surface_normal_vec,
                        Vec3::new(a_mid.0, a_mid.1, a_mid.2),
                        disk_profile,
                    ) - mid
                        >= 0.0
                    {
                        lo = mid;
                    } else {
                        hi = mid;
                    }
                    if hi - lo <= 1e-15 {
                        break;
                    }
                }
                let a_mid = set_axis_for_offset(0.5 * (lo + hi));
                ux = a_mid.0;
                uy = a_mid.1;
                uz = a_mid.2;
            }
        }
        uncollided_thickness = calculate_disk_thickness(
            surface_normal_vec,
            Vec3::new(ux, uy, uz),
            disk_profile,
        );
    }

    let dx = cone.pos.x - next_contact_pos.x;
    let dy = cone.pos.y - next_contact_pos.y;
    let dz = cone.pos.z - next_contact_pos.z;
    let keep_cap_anchor = cone.cap_anchor.is_some() && (dx * dx + dy * dy + dz * dz) <= 1e-6;
    let effective_corner_meta = if edge_safeguards {
        if keep_cap_anchor {
            cone.cap_anchor
                .as_ref()
                .map(|cap| (cap.theta_spread_rad, cap.is_concave))
        } else {
            None
        }
    } else {
        None
    };

    let mut effective_min_thickness = uncollided_thickness;
    if edge_safeguards {
        if let (Some(disk_profile), Some((theta_spread, is_concave))) =
            (disk_profile, effective_corner_meta)
        {
            if is_concave && theta_spread >= (15.0 * PI / 180.0) {
                let raw_max_standoff = disk_profile
                    .max_standoff_mm
                    .unwrap_or(LEGACY_MAX_STANDOFF_MM);
                let base_max_standoff = if raw_max_standoff == LEGACY_MAX_STANDOFF_MM {
                    LEGACY_CLAMPED_MAX_STANDOFF_MM
                } else {
                    raw_max_standoff
                };
                let r_contact = 0.001f64.max(disk_profile.contact_diameter_mm / 2.0);
                let concave_floor = base_max_standoff.min(r_contact / theta_spread.cos().max(0.5));
                effective_min_thickness = uncollided_thickness.max(concave_floor);
            }
        }
    }

    let shift_target_rigidly = edge_safeguards
        && effective_corner_meta
            .is_some_and(|(theta, _)| theta >= SAFE_B_MIN_CORNER_SPREAD_RAD)
        && fixed_socket_pos.is_none();
    let base_shift = if shift_target_rigidly && effective_min_thickness > uncollided_thickness + 1e-6
    {
        effective_min_thickness - uncollided_thickness
    } else {
        0.0
    };
    let socket_target_vec = Vec3::new(
        socket_x + nx * base_shift,
        socket_y + ny * base_shift,
        socket_z + nz * base_shift,
    );
    let (thickness, exact_cone_blocked) = resolve_collision_aware_disk_thickness(
        cone,
        next_contact_pos,
        surface_normal_vec,
        socket_target_vec,
        geom,
        uncollided_thickness,
        effective_min_thickness,
        allow_cold_collision,
        edge_safeguards,
        effective_corner_meta,
        fixed_socket_pos.is_some(),
    );

    let cone_start = Vec3::new(
        next_contact_pos.x + nx * thickness,
        next_contact_pos.y + ny * thickness,
        next_contact_pos.z + nz * thickness,
    );
    let socket_shift =
        if shift_target_rigidly && thickness > uncollided_thickness + 1e-6 {
            thickness - uncollided_thickness
        } else {
            0.0
        };
    let effective_socket = Vec3::new(
        socket_x + nx * socket_shift,
        socket_y + ny * socket_shift,
        socket_z + nz * socket_shift,
    );
    let mut f = sub(effective_socket, cone_start);
    if len_sq(f) < 0.000001 {
        f = Vec3::new(ax, ay, az);
    }
    let fl = len_sq(f).sqrt();
    let length_mm = 0.05f64.max(fl);
    let final_axis = Vec3::new(f.x / fl, f.y / fl, f.z / fl);

    let mut next_profile = cone.profile.clone();
    next_profile.length_mm = length_mm;
    if edge_safeguards && allow_cold_collision {
        if let Some(geom) = geom {
            match compute_thin_wall_max_safe_penetration_mm(geom, next_contact_pos, surface_normal_vec, 0.80) {
                Some(v) => next_profile.max_safe_penetration_mm = Some(v),
                None => next_profile.max_safe_penetration_mm = None,
            }
        }
    }

    let mut next_cone = cone.clone();
    next_cone.pos = next_contact_pos;
    next_cone.surface_normal = Some(next_surface_normal);
    next_cone.cap_anchor = if keep_cap_anchor {
        cone.cap_anchor.clone()
    } else {
        None
    };
    next_cone.normal = final_axis;
    next_cone.profile = next_profile;
    next_cone.disk_length_override = if thickness > uncollided_thickness + 1e-6 {
        Some(thickness)
    } else {
        None
    };
    (next_cone, exact_cone_blocked.unwrap_or(false))
}

/// `recomputeContactConeForMovedDisk`.
pub fn recompute_contact_cone_for_moved_disk(
    cone: &ContactConeEntity,
    next_contact_pos: Vec3,
    next_surface_normal: Vec3,
    fixed_socket_pos: Option<Vec3>,
    geom: Option<&PreparedGeometry>,
    edge_safeguards: bool,
) -> ContactConeEntity {
    recompute_contact_cone_with_status(
        cone,
        next_contact_pos,
        next_surface_normal,
        fixed_socket_pos,
        geom,
        edge_safeguards,
        true,
    )
    .0
}

// ---------------------------------------------------------------------------
// PlacementNormalSynthesis.ts
// ---------------------------------------------------------------------------

const MAX_LOCAL_TRIS: usize = 256;
const MAX_CLUSTERS: usize = 32;
const DOWNWARD_NZ_LIMIT: f64 = 0.08715574274765817; // sin(5 deg)
const DEFAULT_CAP_LIMIT_RAD: f64 = PI / 4.0;
const DEFAULT_CAP_DIHEDRAL_COS: f64 = -0.573576436351046; // cos(125 deg)
const CAP_CLUSTER_COS_FLAT: f64 = 0.9961946980917455; // cos(5 deg)
const EDGE_BISECTOR_MIN_ANGLE_COS: f64 = 0.9659258262890683; // cos(15 deg)
const MIN_AREA: f64 = 1e-12;
const CONCAVITY_EPS: f64 = 1e-4;

struct BoundedPool {
    nx: Vec<f64>,
    ny: Vec<f64>,
    nz: Vec<f64>,
    dist: Vec<f64>,
    area: Vec<f64>,
    tri_index: Vec<i64>,
    dir_x: Vec<f64>,
    dir_y: Vec<f64>,
    dir_z: Vec<f64>,
    count: usize,
    worst_slot: usize,
    worst_dist: f64,
    worst_tri_idx: i64,
}

impl BoundedPool {
    fn new(with_dir: bool) -> Self {
        Self {
            nx: vec![0.0; MAX_LOCAL_TRIS],
            ny: vec![0.0; MAX_LOCAL_TRIS],
            nz: vec![0.0; MAX_LOCAL_TRIS],
            dist: vec![0.0; MAX_LOCAL_TRIS],
            area: vec![0.0; MAX_LOCAL_TRIS],
            tri_index: vec![0; MAX_LOCAL_TRIS],
            dir_x: if with_dir { vec![0.0; MAX_LOCAL_TRIS] } else { Vec::new() },
            dir_y: if with_dir { vec![0.0; MAX_LOCAL_TRIS] } else { Vec::new() },
            dir_z: if with_dir { vec![0.0; MAX_LOCAL_TRIS] } else { Vec::new() },
            count: 0,
            worst_slot: 0,
            worst_dist: -1.0,
            worst_tri_idx: -1,
        }
    }

    fn reset(&mut self) {
        self.count = 0;
        self.worst_slot = 0;
        self.worst_dist = -1.0;
        self.worst_tri_idx = -1;
    }

    fn push(&mut self, nx: f64, ny: f64, nz: f64, dist: f64, area: f64, tri_index: i64) -> i64 {
        if self.count < MAX_LOCAL_TRIS {
            let slot = self.count;
            self.count += 1;
            self.nx[slot] = nx;
            self.ny[slot] = ny;
            self.nz[slot] = nz;
            self.dist[slot] = dist;
            self.area[slot] = area;
            self.tri_index[slot] = tri_index;
            if slot == 0
                || dist > self.worst_dist
                || (dist == self.worst_dist && tri_index > self.worst_tri_idx)
            {
                self.worst_slot = slot;
                self.worst_dist = dist;
                self.worst_tri_idx = tri_index;
            }
            return slot as i64;
        }
        if dist > self.worst_dist
            || (dist == self.worst_dist && tri_index >= self.worst_tri_idx)
        {
            return -1;
        }
        let slot = self.worst_slot;
        self.nx[slot] = nx;
        self.ny[slot] = ny;
        self.nz[slot] = nz;
        self.dist[slot] = dist;
        self.area[slot] = area;
        self.tri_index[slot] = tri_index;
        let mut worst_slot = 0usize;
        let mut worst_dist = self.dist[0];
        let mut worst_tri_idx = self.tri_index[0];
        for i in 1..MAX_LOCAL_TRIS {
            let d = self.dist[i];
            if d > worst_dist || (d == worst_dist && self.tri_index[i] > worst_tri_idx) {
                worst_slot = i;
                worst_dist = d;
                worst_tri_idx = self.tri_index[i];
            }
        }
        self.worst_slot = worst_slot;
        self.worst_dist = worst_dist;
        self.worst_tri_idx = worst_tri_idx;
        slot as i64
    }
}

fn sort_pool_by_dist_then_tri_index(pool: &BoundedPool) -> Vec<usize> {
    let count = pool.count;
    let mut order: Vec<usize> = (0..count).collect();
    for i in 1..count {
        let key_slot = order[i];
        let key_dist = pool.dist[key_slot];
        let key_tri_idx = pool.tri_index[key_slot];
        let mut j = i as isize - 1;
        while j >= 0 {
            let cur_slot = order[j as usize];
            let cur_dist = pool.dist[cur_slot];
            if cur_dist < key_dist
                || (cur_dist == key_dist && pool.tri_index[cur_slot] <= key_tri_idx)
            {
                break;
            }
            order[(j + 1) as usize] = cur_slot;
            j -= 1;
        }
        order[(j + 1) as usize] = key_slot;
    }
    order
}

#[derive(Clone, Copy)]
struct Cluster {
    seed_n: Vec3,
    sum: Vec3,
    dir_sum: Vec3,
    min_dist: f64,
    area_sum: f64,
    weight_sum: f64,
    rk: f64,
    unit_n: Vec3,
    min_tri_idx: i64,
}

impl Cluster {
    fn init(n: Vec3, dist: f64, tri_idx: i64) -> Self {
        Self {
            seed_n: n,
            sum: Vec3::zero(),
            dir_sum: Vec3::zero(),
            min_dist: dist,
            area_sum: 0.0,
            weight_sum: 0.0,
            rk: 0.0,
            unit_n: Vec3::zero(),
            min_tri_idx: tri_idx,
        }
    }
}

fn find_parallel_cluster(n: Vec3, clusters: &[Cluster], cos_threshold: f64) -> Option<usize> {
    let mut target: Option<usize> = None;
    let mut best_dot = -2.0;
    for (k, cluster) in clusters.iter().enumerate() {
        let d = dot(n, cluster.seed_n);
        if d >= cos_threshold && d > best_dot {
            best_dot = d;
            target = Some(k);
        }
    }
    target
}

fn clamp_normal_max_z(v: Vec3, max_upward_sin: f64) -> Vec3 {
    if v.z <= max_upward_sin {
        return v;
    }
    let target_z = max_upward_sin - 1e-12;
    let horiz_len = v.x.hypot(v.y);
    if horiz_len > 1e-9 {
        let horiz_scale = (0.0f64.max(1.0 - target_z * target_z)).sqrt() / horiz_len;
        let mut out = three_normalize(Vec3::new(v.x * horiz_scale, v.y * horiz_scale, target_z));
        if out.z > max_upward_sin {
            out.z = max_upward_sin;
        }
        out
    } else {
        let mut out = Vec3::new(0.0, 0.0, -1.0);
        if out.z > max_upward_sin {
            out.z = max_upward_sin;
        }
        out
    }
}

#[derive(Clone, Debug)]
struct SynthesisOptions {
    mode: String,
    contact_radius_mm: f64,
    sample_radius_scale: Option<f64>,
    flat_threshold_deg: Option<f64>,
    crease_threshold_deg: Option<f64>,
    deadband_scale: Option<f64>,
}

struct ResolvedSynthesisParams {
    radius: f64,
    blend_width: f64,
    dihedral_cos: f64,
    deadband: f64,
    cos_flat: f64,
}

fn resolve_synthesis_params(options: &SynthesisOptions) -> ResolvedSynthesisParams {
    let contact_radius = if options.contact_radius_mm.is_finite() {
        options.contact_radius_mm
    } else {
        0.15
    };
    let d_disk = 2.0 * 0.05f64.max(contact_radius);
    let scale = clamp(options.sample_radius_scale.unwrap_or(1.0), 0.5, 1.5);
    let flat_deg = clamp(options.flat_threshold_deg.unwrap_or(5.0), 0.0, 45.0);
    let cos_flat = deg_to_rad(flat_deg).cos();
    let deadband_scale = options.deadband_scale.unwrap_or(1.0).max(0.0);
    let has_crease_override = options
        .crease_threshold_deg
        .is_some_and(|deg| deg > 0.0);
    let crease_for = |default_deg: f64| -> f64 {
        if has_crease_override {
            options.crease_threshold_deg.unwrap_or(default_deg)
        } else {
            default_deg
        }
    };
    if options.mode == "crease-lock" {
        let radius = 0.45f64.max(0.5 * d_disk * scale);
        let crease_deg = crease_for(55.0);
        return ResolvedSynthesisParams {
            radius,
            blend_width: radius,
            dihedral_cos: deg_to_rad(crease_deg).cos(),
            deadband: 0.0,
            cos_flat,
        };
    }
    if options.mode == "macro-smooth" {
        let radius = 2.5f64.min(0.75f64.max(1.5 * d_disk * scale));
        let crease_deg = crease_for(125.0);
        return ResolvedSynthesisParams {
            radius,
            blend_width: radius,
            dihedral_cos: deg_to_rad(crease_deg).cos(),
            deadband: 0.0,
            cos_flat,
        };
    }
    let radius = 0.45f64.max(d_disk * scale);
    let blend_width = radius.min(0.30f64.max(0.75 * d_disk * scale));
    let crease_deg = crease_for(125.0);
    let deadband = clamp(
        0.02 * deadband_scale,
        0.0,
        0.02f64.min(0.65 * blend_width),
    );
    ResolvedSynthesisParams {
        radius,
        blend_width,
        dihedral_cos: deg_to_rad(crease_deg).cos(),
        deadband,
        cos_flat,
    }
}

fn resolve_cap_radius_mm(contact_radius_mm: f64, min_cap_radius_mm: Option<f64>) -> f64 {
    let contact_radius = if contact_radius_mm.is_finite() {
        contact_radius_mm
    } else {
        0.15
    };
    let d_disk = 2.0 * 0.05f64.max(contact_radius);
    let min_radius = match min_cap_radius_mm {
        Some(v) if v.is_finite() => 0.05f64.max(v),
        _ => 0.45,
    };
    min_radius.max(1.5 * d_disk)
}

fn evaluate_macro_smooth(
    pool: &BoundedPool,
    order: &[usize],
    raw: Vec3,
    radius: f64,
    cos_flat: f64,
) -> (Vec3, &'static str) {
    let clip_area_max = PI * radius * radius;
    let inv_radius = if radius > 1e-9 { 1.0 / radius } else { 0.0 };
    let mut clusters: Vec<Cluster> = Vec::with_capacity(MAX_CLUSTERS);
    let mut min_dot_to_raw = 1.0;
    let mut overflow = Vec3::zero();
    for &slot in order {
        let n = Vec3::new(pool.nx[slot], pool.ny[slot], pool.nz[slot]);
        let d = pool.dist[slot];
        let area = pool.area[slot];
        let d_raw = dot(n, raw);
        if d_raw < min_dot_to_raw {
            min_dot_to_raw = d_raw;
        }
        let u = clamp(d * inv_radius, 0.0, 1.0);
        let one_minus_u2 = 1.0 - u * u;
        let k_tri = one_minus_u2 * one_minus_u2;
        let tri_weight = area.min(clip_area_max) * k_tri;
        let target = match find_parallel_cluster(n, &clusters, cos_flat) {
            Some(k) => k,
            None => {
                if clusters.len() < MAX_CLUSTERS {
                    let k = clusters.len();
                    clusters.push(Cluster::init(n, d, -1));
                    k
                } else {
                    overflow = add(overflow, mul(n, tri_weight));
                    continue;
                }
            }
        };
        let c = &mut clusters[target];
        c.sum = add(c.sum, mul(n, tri_weight));
        c.weight_sum += tri_weight;
        c.area_sum += area;
        if d < c.min_dist {
            c.min_dist = d;
        }
    }
    let mut sum_normal = overflow;
    for c in &clusters {
        let u = clamp(c.min_dist * inv_radius, 0.0, 1.0);
        let one_minus_u2 = 1.0 - u * u;
        let k_cluster = one_minus_u2 * one_minus_u2;
        let cluster_weight = c.area_sum.min(clip_area_max) * k_cluster;
        if cluster_weight <= 0.0 {
            continue;
        }
        let sum_len_sq = len_sq(c.sum);
        let ck = if sum_len_sq > 1e-24 {
            mul(c.sum, 1.0 / sum_len_sq.sqrt())
        } else {
            c.seed_n
        };
        sum_normal = add(sum_normal, mul(ck, cluster_weight));
    }
    let l2 = len_sq(sum_normal);
    if !l2.is_finite() || l2 < 1e-12 {
        return (raw, "raw");
    }
    let out = mul(sum_normal, 1.0 / l2.sqrt());
    let regime = if min_dot_to_raw >= cos_flat {
        "flat"
    } else {
        "curved"
    };
    (out, regime)
}

fn evaluate_coplanar_clusters(
    pool: &BoundedPool,
    order: &[usize],
    raw: Vec3,
    params: &ResolvedSynthesisParams,
) -> (Vec3, &'static str) {
    let radius = params.radius;
    let blend_width = params.blend_width;
    let deadband = params.deadband;
    let cos_flat = params.cos_flat;
    let clip_area_max = PI * radius * radius;
    let r_eff = 1e-6f64.max(blend_width - deadband);
    let mut clusters: Vec<Cluster> = Vec::with_capacity(MAX_CLUSTERS);
    clusters.push(Cluster::init(raw, 0.0, -1));
    for &slot in order {
        let n = Vec3::new(pool.nx[slot], pool.ny[slot], pool.nz[slot]);
        let dist = pool.dist[slot];
        let tri_idx = pool.tri_index[slot];
        let tri_weight = (1e-6 * radius).max(radius - dist + 1e-3 * radius)
            * pool.area[slot].min(clip_area_max);
        let target = match find_parallel_cluster(n, &clusters, cos_flat) {
            Some(k) => k,
            None => {
                if clusters.len() < MAX_CLUSTERS {
                    let k = clusters.len();
                    clusters.push(Cluster::init(n, dist, tri_idx));
                    k
                } else {
                    let mut fallback_cluster = 1usize;
                    let mut fallback_dot = -2.0;
                    for k in 1..clusters.len() {
                        let d = dot(n, clusters[k].seed_n);
                        if d > fallback_dot {
                            fallback_dot = d;
                            fallback_cluster = k;
                        }
                    }
                    fallback_cluster.min(clusters.len() - 1)
                }
            }
        };
        let c = &mut clusters[target];
        c.sum = add(c.sum, mul(n, tri_weight));
        c.weight_sum += tri_weight;
        if target > 0
            && (dist < c.min_dist || (dist == c.min_dist && tri_idx < c.min_tri_idx))
        {
            c.min_dist = dist;
            c.min_tri_idx = tri_idx;
        }
    }
    let mut c0 = raw;
    if clusters[0].weight_sum > 0.0 {
        let l = hypot3(clusters[0].sum);
        if l > 1e-12 {
            c0 = mul(clusters[0].sum, 1.0 / l);
        }
    }
    for k in 1..clusters.len() {
        clusters[k].rk = 0.0;
        let d_k = clusters[k].min_dist;
        let u = clamp((d_k - deadband) / r_eff, 0.0, 1.0);
        let alpha_k = (u.acos() - u * (0.0f64.max(1.0 - u * u)).sqrt()).max(0.0) / PI;
        let r_k = alpha_k / 1e-6f64.max(1.0 - alpha_k);
        if r_k <= 0.0 {
            continue;
        }
        let l = hypot3(clusters[k].sum);
        if l <= 1e-12 {
            continue;
        }
        clusters[k].rk = r_k;
        clusters[k].unit_n = mul(clusters[k].sum, 1.0 / l);
    }
    if c0.z < -0.25 {
        for k in 1..clusters.len() {
            if clusters[k].rk <= 0.0 {
                continue;
            }
            if clusters[k].min_dist <= deadband + 1e-4 {
                continue;
            }
            let ck = clusters[k].unit_n;
            if ck.z <= 0.35 {
                continue;
            }
            let mut opposing = dot(c0, ck) < DEFAULT_CAP_DIHEDRAL_COS;
            if !opposing {
                for j in 1..clusters.len() {
                    if j == k || clusters[j].rk <= 0.0 || clusters[j].unit_n.z >= -0.35 {
                        continue;
                    }
                    if dot(clusters[j].unit_n, ck) < DEFAULT_CAP_DIHEDRAL_COS {
                        opposing = true;
                        break;
                    }
                }
            }
            if opposing {
                clusters[k].rk = 0.0;
            }
        }
    }
    let mut r_sum = 0.0;
    let mut active_neighbors = 0usize;
    let mut min_active_neighbor_dot = 1.0;
    for k in 1..clusters.len() {
        let r_k = clusters[k].rk;
        if r_k <= 0.0 {
            continue;
        }
        r_sum += r_k;
        active_neighbors += 1;
        let d = dot(c0, clusters[k].unit_n);
        if d < min_active_neighbor_dot {
            min_active_neighbor_dot = d;
        }
    }
    let inv_denom = 1.0 / (1.0 + r_sum);
    let w0 = inv_denom;
    let mut sum_normal = mul(c0, w0);
    for k in 1..clusters.len() {
        let r_k = clusters[k].rk;
        if r_k <= 0.0 {
            continue;
        }
        let w_k = r_k * inv_denom;
        sum_normal = add(sum_normal, mul(clusters[k].unit_n, w_k));
    }
    let final_len_sq = len_sq(sum_normal);
    if !final_len_sq.is_finite() || final_len_sq < 1e-12 {
        return (raw, "raw");
    }
    let out = mul(sum_normal, 1.0 / final_len_sq.sqrt());
    if active_neighbors == 0 {
        return (out, "flat");
    }
    let regime = if min_active_neighbor_dot < EDGE_BISECTOR_MIN_ANGLE_COS {
        "edge-bisector"
    } else {
        "curved"
    };
    (out, regime)
}

struct SynthesisResult {
    normal: Vec3,
    regime: &'static str,
    accepted_sphere_tris: u32,
    theta_spread_rad: f64,
    is_concave: bool,
}

#[derive(Clone, Debug)]
struct SphericalCapDescriptor {
    n_mean: Vec3,
    theta_spread_rad: f64,
    rim_slack_rad: f64,
    theta_cap_rad: f64,
    cone_angle_limit_rad: f64,
    concavity_ratio: f64,
    is_concave: bool,
    cap_radius_mm: f64,
    downward_tri_count: u32,
}

fn build_fallback_cap(
    raw: Vec3,
    cap_radius_mm: f64,
    leaf_rim_slack_deg: f64,
) -> SphericalCapDescriptor {
    let cap_mean = clamp_normal_max_z(raw, DOWNWARD_NZ_LIMIT);
    let rim_slack_rad = deg_to_rad(leaf_rim_slack_deg.max(0.0));
    let theta_cap_rad = DEFAULT_CAP_LIMIT_RAD.min(rim_slack_rad);
    SphericalCapDescriptor {
        n_mean: cap_mean,
        theta_spread_rad: 0.0,
        rim_slack_rad,
        theta_cap_rad,
        cone_angle_limit_rad: DEFAULT_CAP_LIMIT_RAD,
        concavity_ratio: 0.0,
        is_concave: false,
        cap_radius_mm,
        downward_tri_count: 0,
    }
}

fn finalize_synthesis(
    synth_options: &SynthesisOptions,
    params: &ResolvedSynthesisParams,
    raw: Vec3,
    accepted_sphere_tris: u32,
    synth_dir_sum: Vec3,
    synth_dir_weight_sum: f64,
    pool: &BoundedPool,
) -> SynthesisResult {
    let (out_normal, regime) = if accepted_sphere_tris == 0 || pool.count == 0 {
        (raw, "raw")
    } else {
        let order = sort_pool_by_dist_then_tri_index(pool);
        if synth_options.mode == "macro-smooth" {
            evaluate_macro_smooth(pool, &order, raw, params.radius, params.cos_flat)
        } else {
            evaluate_coplanar_clusters(pool, &order, raw, params)
        }
    };
    let mut theta_spread_rad = 0.0;
    let mut is_concave = false;
    if regime != "raw" && pool.count > 0 {
        for i in 0..pool.count {
            let n = Vec3::new(pool.nx[i], pool.ny[i], pool.nz[i]);
            let d = clamp(dot(n, out_normal), -1.0, 1.0);
            let u = if params.radius > 1e-9 {
                clamp(pool.dist[i] / params.radius, 0.0, 1.0)
            } else {
                0.0
            };
            let tau = (1.0 - u) * (1.0 - u);
            let ang = tau * d.acos();
            if ang > theta_spread_rad {
                theta_spread_rad = ang;
            }
        }
        is_concave = synth_dir_weight_sum > 0.0
            && (dot(synth_dir_sum, out_normal) / synth_dir_weight_sum) > CONCAVITY_EPS;
    }
    SynthesisResult {
        normal: out_normal,
        regime,
        accepted_sphere_tris,
        theta_spread_rad,
        is_concave,
    }
}

fn finalize_cap_descriptor(
    pool: &BoundedPool,
    raw: Vec3,
    cap_tri_total: u32,
    cap_radius_mm: f64,
    leaf_rim_slack_deg: f64,
    synthesis_normal: Option<Vec3>,
) -> SphericalCapDescriptor {
    if cap_tri_total == 0 || pool.count == 0 {
        return build_fallback_cap(raw, cap_radius_mm, leaf_rim_slack_deg);
    }
    let order = sort_pool_by_dist_then_tri_index(pool);
    let inv_radius = if cap_radius_mm > 1e-9 {
        1.0 / cap_radius_mm
    } else {
        0.0
    };
    let cap_clip_area_max = PI * cap_radius_mm * cap_radius_mm;
    let mut clusters: Vec<Cluster> = Vec::with_capacity(MAX_CLUSTERS);
    let mut overflow_normal = Vec3::zero();
    let mut overflow_dir = Vec3::zero();
    let mut overflow_weight_sum = 0.0;
    for &slot in &order {
        let n = Vec3::new(pool.nx[slot], pool.ny[slot], pool.nz[slot]);
        let dist = pool.dist[slot];
        let area = pool.area[slot];
        let dir = Vec3::new(pool.dir_x[slot], pool.dir_y[slot], pool.dir_z[slot]);
        let u = clamp(dist * inv_radius, 0.0, 1.0);
        let k_tri = (1.0 - u) * (1.0 - u);
        let tri_w = area.min(cap_clip_area_max) * k_tri;
        let target = match find_parallel_cluster(n, &clusters, CAP_CLUSTER_COS_FLAT) {
            Some(k) => k,
            None => {
                if clusters.len() < MAX_CLUSTERS {
                    let k = clusters.len();
                    clusters.push(Cluster::init(n, dist, -1));
                    k
                } else {
                    overflow_normal = add(overflow_normal, mul(n, tri_w));
                    overflow_dir = add(overflow_dir, mul(dir, tri_w));
                    overflow_weight_sum += tri_w;
                    continue;
                }
            }
        };
        let c = &mut clusters[target];
        c.sum = add(c.sum, mul(n, tri_w));
        c.dir_sum = add(c.dir_sum, mul(dir, tri_w));
        c.weight_sum += tri_w;
        c.area_sum += area;
        if dist < c.min_dist {
            c.min_dist = dist;
        }
    }
    let mut cap_normal_sum = overflow_normal;
    let mut cap_dir_sum = overflow_dir;
    let mut cap_weight_sum = overflow_weight_sum;
    for c in &clusters {
        let u_cluster = clamp(c.min_dist * inv_radius, 0.0, 1.0);
        let k_cluster = (1.0 - u_cluster) * (1.0 - u_cluster);
        let w_cluster = c.area_sum.min(cap_clip_area_max) * k_cluster;
        if w_cluster <= 0.0 {
            continue;
        }
        let n_len_sq = len_sq(c.sum);
        let ck = if n_len_sq > 1e-24 {
            mul(c.sum, 1.0 / n_len_sq.sqrt())
        } else {
            c.seed_n
        };
        cap_normal_sum = add(cap_normal_sum, mul(ck, w_cluster));
        cap_weight_sum += w_cluster;
        if c.weight_sum > 0.0 {
            let inv_tri_w = 1.0 / c.weight_sum;
            cap_dir_sum = add(cap_dir_sum, mul(c.dir_sum, inv_tri_w * w_cluster));
        }
    }
    if cap_weight_sum <= 0.0 || len_sq(cap_normal_sum) < 1e-12 {
        return build_fallback_cap(raw, cap_radius_mm, leaf_rim_slack_deg);
    }
    let cap_mean = three_normalize(cap_normal_sum);
    let mut cap_mean = clamp_normal_max_z(cap_mean, DOWNWARD_NZ_LIMIT);
    let mut theta_spread_rad = 0.0;
    for i in 0..pool.count {
        let n = Vec3::new(pool.nx[i], pool.ny[i], pool.nz[i]);
        let d = clamp(dot(n, cap_mean), -1.0, 1.0);
        let u = if cap_radius_mm > 1e-9 {
            clamp(pool.dist[i] / cap_radius_mm, 0.0, 1.0)
        } else {
            0.0
        };
        let tau = (1.0 - u) * (1.0 - u);
        let ang = tau * d.acos();
        if ang > theta_spread_rad {
            theta_spread_rad = ang;
        }
    }
    if let Some(synthesis_normal) = synthesis_normal {
        let base_down = clamp_normal_max_z(synthesis_normal, DOWNWARD_NZ_LIMIT);
        let base_dot = clamp(dot(cap_mean, base_down), -1.0, 1.0);
        let base_ang = base_dot.acos();
        if base_ang > theta_spread_rad {
            let delta = 0.5 * (base_ang - theta_spread_rad);
            let tangent_raw = sub(base_down, mul(cap_mean, base_dot));
            let tan_len_sq = len_sq(tangent_raw);
            if tan_len_sq > 1e-12 {
                let tangent = mul(tangent_raw, 1.0 / tan_len_sq.sqrt());
                cap_mean = three_normalize(add(
                    mul(cap_mean, delta.cos()),
                    mul(tangent, delta.sin()),
                ));
                cap_mean = clamp_normal_max_z(cap_mean, DOWNWARD_NZ_LIMIT);
            }
            theta_spread_rad += delta;
        }
    }
    let concavity_ratio = dot(cap_dir_sum, cap_mean) / cap_weight_sum;
    let is_concave = concavity_ratio > CONCAVITY_EPS;
    let rim_slack_rad = if is_concave {
        0.0
    } else {
        deg_to_rad(leaf_rim_slack_deg.max(0.0))
    };
    let theta_cap_rad = DEFAULT_CAP_LIMIT_RAD.min(theta_spread_rad + rim_slack_rad);
    SphericalCapDescriptor {
        n_mean: cap_mean,
        theta_spread_rad,
        rim_slack_rad,
        theta_cap_rad,
        cone_angle_limit_rad: DEFAULT_CAP_LIMIT_RAD,
        concavity_ratio,
        is_concave,
        cap_radius_mm,
        downward_tri_count: cap_tri_total,
    }
}

fn execute_shared_shapecast(
    geom: &PreparedGeometry,
    world_point: Vec3,
    raw_world_normal: Vec3,
    want_synthesis: bool,
    synth_options: Option<&SynthesisOptions>,
    want_cap: bool,
    cap_radius_mm: f64,
    leaf_rim_slack_deg: f64,
) -> (Option<SynthesisResult>, Option<SphericalCapDescriptor>) {
    let raw = normalize_into_fb(raw_world_normal, Vec3::new(0.0, 0.0, 1.0));
    if geom.mesh.triangles.is_empty() || geom.bvh.gpu_layout().nodes.is_empty() {
        let synthesis = if want_synthesis {
            Some(SynthesisResult {
                normal: raw,
                regime: "raw",
                accepted_sphere_tris: 0,
                theta_spread_rad: 0.0,
                is_concave: false,
            })
        } else {
            None
        };
        let cap = if want_cap {
            Some(build_fallback_cap(raw, cap_radius_mm, leaf_rim_slack_deg))
        } else {
            None
        };
        return (synthesis, cap);
    }
    let det_sign = if geom.determinant_sign < 0.0 { -1.0 } else { 1.0 };
    let params = if want_synthesis {
        synth_options.map(resolve_synthesis_params)
    } else {
        None
    };
    let r_synth = params.as_ref().map_or(0.0, |p| p.radius);
    let r_synth_sq = r_synth * r_synth;
    let r_cap = if want_cap { cap_radius_mm } else { 0.0 };
    let r_cap_sq = r_cap * r_cap;
    let r_query = r_synth.max(r_cap);
    let r_query_sq = r_query * r_query;
    let synth_clip_area_max = PI * r_synth * r_synth;
    let synth_dihedral_cos = params
        .as_ref()
        .map_or(DEFAULT_CAP_DIHEDRAL_COS, |p| p.dihedral_cos);

    let mut synth_pool = BoundedPool::new(false);
    let mut cap_pool = BoundedPool::new(true);
    let mut accepted_sphere_tris: u32 = 0;
    let mut synth_dir_weight_sum = 0.0;
    let mut synth_dir_sum = Vec3::zero();
    let mut cap_tri_total: u32 = 0;

    let qmin = MVec3::new(
        (world_point.x - r_query) as f32,
        (world_point.y - r_query) as f32,
        (world_point.z - r_query) as f32,
    );
    let qmax = MVec3::new(
        (world_point.x + r_query) as f32,
        (world_point.y + r_query) as f32,
        (world_point.z + r_query) as f32,
    );
    let query = Aabb {
        min: MVec3::new(qmin.x - 1e-3, qmin.y - 1e-3, qmin.z - 1e-3),
        max: MVec3::new(qmax.x + 1e-3, qmax.y + 1e-3, qmax.z + 1e-3),
    };
    let mut faces: Vec<u32> = Vec::new();
    geom.bvh.query_aabb(&geom.mesh, &query, |face| faces.push(face));

    for face in faces {
        let (w_a, w_b, w_c) = face_vertices(geom, face);
        let closest = closest_point_on_triangle(world_point, w_a, w_b, w_c);
        let dist_sq = len_sq(sub(closest, world_point));
        if dist_sq > r_query_sq {
            continue;
        }
        let edge_ab = sub(w_b, w_a);
        let edge_ac = sub(w_c, w_a);
        let tri_normal_raw = cross(edge_ab, edge_ac);
        let cross_len = len_sq(tri_normal_raw).sqrt();
        let area = 0.5 * cross_len;
        if !area.is_finite() || area <= MIN_AREA {
            continue;
        }
        let tri_normal = mul(tri_normal_raw, det_sign / cross_len);
        let dot0 = dot(tri_normal, raw);
        let delta = sub(closest, world_point);
        let s0 = dot(delta, raw);
        let st = dot(delta, tri_normal);
        if s0 < -0.025 && st > 0.01 {
            let crease_max = r_query * (0.0f64.max(1.0 - dot0 * dot0)).sqrt() + 0.02;
            if st * st > crease_max * crease_max {
                continue;
            }
            if dot0 < -0.15 && (-s0 - st * (-dot0)) > 0.14 {
                continue;
            }
        }
        let dist = dist_sq.sqrt();
        if params.is_some() && dist_sq <= r_synth_sq && dot0 >= synth_dihedral_cos {
            accepted_sphere_tris += 1;
            synth_pool.push(
                tri_normal.x,
                tri_normal.y,
                tri_normal.z,
                dist,
                area,
                face as i64,
            );
            let u_synth = if r_synth > 1e-9 {
                clamp(dist / r_synth, 0.0, 1.0)
            } else {
                0.0
            };
            let w_synth = area.min(synth_clip_area_max) * (1.0 - u_synth) * (1.0 - u_synth);
            if w_synth > 0.0 {
                let centroid = mul(add(add(w_a, w_b), w_c), 1.0 / 3.0);
                let c_dir = sub(centroid, closest);
                let c_len_sq = len_sq(c_dir);
                if c_len_sq > 1e-18 {
                    let inv_c_len = 1.0 / c_len_sq.sqrt();
                    synth_dir_sum = add(synth_dir_sum, mul(c_dir, inv_c_len * w_synth));
                    synth_dir_weight_sum += w_synth;
                }
            }
        }
        if want_cap
            && dist_sq <= r_cap_sq
            && tri_normal.z <= DOWNWARD_NZ_LIMIT
            && dot0 >= DEFAULT_CAP_DIHEDRAL_COS
        {
            cap_tri_total += 1;
            let slot = cap_pool.push(
                tri_normal.x,
                tri_normal.y,
                tri_normal.z,
                dist,
                area,
                face as i64,
            );
            if slot >= 0 {
                let centroid = mul(add(add(w_a, w_b), w_c), 1.0 / 3.0);
                let c_dir = sub(centroid, closest);
                let c_len_sq = len_sq(c_dir);
                let si = slot as usize;
                if c_len_sq > 1e-18 {
                    let inv_c_len = 1.0 / c_len_sq.sqrt();
                    cap_pool.dir_x[si] = c_dir.x * inv_c_len;
                    cap_pool.dir_y[si] = c_dir.y * inv_c_len;
                    cap_pool.dir_z[si] = c_dir.z * inv_c_len;
                } else {
                    cap_pool.dir_x[si] = 0.0;
                    cap_pool.dir_y[si] = 0.0;
                    cap_pool.dir_z[si] = 0.0;
                }
            }
        }
    }

    let synthesis = match (want_synthesis, synth_options, params.as_ref()) {
        (true, Some(opts), Some(p)) => Some(finalize_synthesis(
            opts,
            p,
            raw,
            accepted_sphere_tris,
            synth_dir_sum,
            synth_dir_weight_sum,
            &synth_pool,
        )),
        _ => None,
    };
    let expansion_synthesis_normal = if want_cap && cap_tri_total > 0 {
        match &synthesis {
            Some(s) if s.regime != "raw" => Some(s.normal),
            _ => None,
        }
    } else {
        None
    };
    let cap = if want_cap {
        Some(finalize_cap_descriptor(
            &cap_pool,
            raw,
            cap_tri_total,
            r_cap,
            leaf_rim_slack_deg,
            expansion_synthesis_normal,
        ))
    } else {
        None
    };
    (synthesis, cap)
}

fn synthesize_placement_normal(
    geom: &PreparedGeometry,
    world_point: Vec3,
    raw_world_normal: Vec3,
    options: &SynthesisOptions,
) -> SynthesisResult {
    if options.mode == "raw" {
        let normal = normalize_into_fb(raw_world_normal, Vec3::new(0.0, 0.0, 1.0));
        return SynthesisResult {
            normal,
            regime: "raw",
            accepted_sphere_tris: 0,
            theta_spread_rad: 0.0,
            is_concave: false,
        };
    }
    let (synthesis, _) = execute_shared_shapecast(
        geom,
        world_point,
        raw_world_normal,
        true,
        Some(options),
        false,
        0.0,
        0.0,
    );
    synthesis.unwrap_or(SynthesisResult {
        normal: normalize_into_fb(raw_world_normal, Vec3::new(0.0, 0.0, 1.0)),
        regime: "raw",
        accepted_sphere_tris: 0,
        theta_spread_rad: 0.0,
        is_concave: false,
    })
}

fn extract_spherical_cap_descriptor(
    geom: &PreparedGeometry,
    world_point: Vec3,
    raw_normal: Vec3,
    contact_radius_mm: f64,
    leaf_rim_slack_deg: f64,
) -> SphericalCapDescriptor {
    let cap_radius_mm = resolve_cap_radius_mm(contact_radius_mm, None);
    let (_, cap) = execute_shared_shapecast(
        geom,
        world_point,
        raw_normal,
        false,
        None,
        true,
        cap_radius_mm,
        leaf_rim_slack_deg,
    );
    cap.unwrap_or_else(|| build_fallback_cap(
        normalize_into_fb(raw_normal, Vec3::new(0.0, 0.0, 1.0)),
        cap_radius_mm,
        leaf_rim_slack_deg,
    ))
}

fn resolve_placement_normal_and_cap(
    geom: &PreparedGeometry,
    world_point: Vec3,
    raw_world_normal: Vec3,
    options: &SynthesisOptions,
    leaf_rim_slack_deg: f64,
) -> (SynthesisResult, SphericalCapDescriptor) {
    let cap_radius_mm = resolve_cap_radius_mm(options.contact_radius_mm, None);
    if options.mode == "raw" {
        let cap = extract_spherical_cap_descriptor(
            geom,
            world_point,
            raw_world_normal,
            options.contact_radius_mm,
            leaf_rim_slack_deg,
        );
        let normal = normalize_into_fb(raw_world_normal, Vec3::new(0.0, 0.0, 1.0));
        return (
            SynthesisResult {
                normal,
                regime: "raw",
                accepted_sphere_tris: 0,
                theta_spread_rad: 0.0,
                is_concave: false,
            },
            cap,
        );
    }
    let (synthesis, cap) = execute_shared_shapecast(
        geom,
        world_point,
        raw_world_normal,
        true,
        Some(options),
        true,
        cap_radius_mm,
        leaf_rim_slack_deg,
    );
    let raw = normalize_into_fb(raw_world_normal, Vec3::new(0.0, 0.0, 1.0));
    (
        synthesis.unwrap_or(SynthesisResult {
            normal: raw,
            regime: "raw",
            accepted_sphere_tris: 0,
            theta_spread_rad: 0.0,
            is_concave: false,
        }),
        cap.unwrap_or_else(|| build_fallback_cap(raw, cap_radius_mm, leaf_rim_slack_deg)),
    )
}

fn build_leaf_cap_anchor(
    world_point: Vec3,
    cap: &SphericalCapDescriptor,
    base_synthesis_normal: Vec3,
) -> Option<LeafCapAnchorDto> {
    if cap.downward_tri_count == 0 && base_synthesis_normal.z > DOWNWARD_NZ_LIMIT {
        return None;
    }
    Some(LeafCapAnchorDto {
        n_mean: cap.n_mean,
        base_normal: base_synthesis_normal,
        theta_spread_rad: cap.theta_spread_rad,
        rim_slack_rad: cap.rim_slack_rad,
        theta_cap_rad: cap.theta_cap_rad,
        cone_angle_limit_rad: cap.cone_angle_limit_rad,
        is_concave: cap.is_concave,
        downward_tri_count: cap.downward_tri_count,
        tip_pos: world_point,
    })
}

fn resolve_knot_weighted_cap_normal(
    world_point: Vec3,
    candidate_knot: Vec3,
    n_mean: Vec3,
    theta_cap_rad: f64,
    downward_tri_count: u32,
    raw_normal: Vec3,
    base_synthesis_normal: Vec3,
    cone_max_angle_rad: f64,
) -> Vec3 {
    let n_anchor = if downward_tri_count > 0 {
        normalize_into(n_mean, Vec3::new(0.0, 0.0, 1.0)).0
    } else {
        let (n, ok) = normalize_into(base_synthesis_normal, Vec3::new(0.0, 0.0, 1.0));
        if ok {
            n
        } else {
            normalize_into(raw_normal, Vec3::new(0.0, 0.0, -1.0)).0
        }
    };
    let (desired0, ok) = normalize_into(base_synthesis_normal, Vec3::new(0.0, 0.0, 1.0));
    let mut desired = if ok { desired0 } else { n_anchor };
    let (mut knot_dir, knot_ok) = normalize_into(sub(candidate_knot, world_point), Vec3::zero());
    if !knot_ok {
        knot_dir = desired;
    }
    let beta = clamp(1.0, 0.0, 1.0);
    desired = add(mul(desired, 1.0 - beta), mul(knot_dir, beta));
    let desired_len_sq = len_sq(desired);
    desired = if desired_len_sq.is_finite() && desired_len_sq > 1e-12 {
        mul(desired, 1.0 / desired_len_sq.sqrt())
    } else {
        n_anchor
    };
    let theta_limit = 0.0f64.max(theta_cap_rad.min(cone_max_angle_rad));
    let d = clamp(dot(n_anchor, desired), -1.0, 1.0);
    let theta = d.acos();
    let out;
    if theta_limit <= 1e-6 || theta <= 1e-9 {
        out = n_anchor;
    } else {
        let theta_clamped = theta_limit * (theta / theta_limit).tanh();
        let mut tangent = sub(desired, mul(n_anchor, d));
        let tan_len_sq = len_sq(tangent);
        if tan_len_sq > 1e-12 {
            tangent = mul(tangent, 1.0 / tan_len_sq.sqrt());
        } else {
            let ref_axis = if n_anchor.x.abs() < 0.9 {
                Vec3::new(1.0, 0.0, 0.0)
            } else {
                Vec3::new(0.0, 1.0, 0.0)
            };
            tangent = three_normalize(cross(n_anchor, ref_axis));
        }
        out = three_normalize(add(
            mul(n_anchor, theta_clamped.cos()),
            mul(tangent, theta_clamped.sin()),
        ));
    }
    clamp_normal_max_z(out, DOWNWARD_NZ_LIMIT)
}

/// `orbitLeafCapAnchorTowardKnot`.
pub fn orbit_leaf_cap_anchor_toward_knot(
    tip_pos: Vec3,
    knot_pos: Vec3,
    cap_anchor: &LeafCapAnchorDto,
    cone_max_angle_rad: f64,
) -> Vec3 {
    resolve_knot_weighted_cap_normal(
        tip_pos,
        knot_pos,
        cap_anchor.n_mean,
        cap_anchor.theta_cap_rad,
        cap_anchor.downward_tri_count,
        cap_anchor.base_normal,
        cap_anchor.base_normal,
        cone_max_angle_rad,
    )
}

/// Result of `resolveSurfaceNormal`.
#[derive(Clone, Debug)]
pub struct ResolvedSurfaceNormal {
    pub point: Vec3,
    pub normal: Vec3,
    pub raw_normal: Option<Vec3>,
    pub synthesis_regime: Option<String>,
    pub hit: bool,
    pub cap_anchor: Option<LeafCapAnchorDto>,
    pub face_index: Option<u32>,
}

fn synthesis_options_for(mode: &str, contact_radius_mm: f64, settings: &SessionSettings) -> SynthesisOptions {
    SynthesisOptions {
        mode: mode.to_string(),
        contact_radius_mm,
        sample_radius_scale: settings.normal_sample_radius_scale,
        flat_threshold_deg: settings.normal_flat_threshold_deg,
        crease_threshold_deg: settings.normal_crease_threshold_deg,
        deadband_scale: settings.normal_deadband_scale,
    }
}

#[allow(clippy::too_many_arguments)]
fn resolve_at_hit(
    geom: &PreparedGeometry,
    point_world: Vec3,
    raw: Vec3,
    synthesis_options: &SynthesisOptions,
    extract_cap: bool,
    leaf_rim_slack_deg: f64,
) -> (Vec3, &'static str, Option<LeafCapAnchorDto>) {
    if extract_cap {
        let (synthesis, cap) = resolve_placement_normal_and_cap(
            geom,
            point_world,
            raw,
            synthesis_options,
            leaf_rim_slack_deg,
        );
        let normal = synthesis.normal;
        let cap_anchor = if cap.downward_tri_count > 0 {
            build_leaf_cap_anchor(point_world, &cap, normal)
        } else {
            None
        };
        (normal, synthesis.regime, cap_anchor)
    } else if synthesis_options.mode != "raw" {
        let synth = synthesize_placement_normal(geom, point_world, raw, synthesis_options);
        (synth.normal, synth.regime, None)
    } else {
        (raw, "raw", None)
    }
}

/// `resolveSurfaceNormal` (`autoPlace.ts:676-944`) plus the full
/// `PlacementNormalSynthesis` chain.
#[allow(clippy::too_many_arguments)]
pub fn resolve_surface_normal(
    geom: &PreparedGeometry,
    settings: &SessionSettings,
    tip_pos: Vec3,
    mode: &str,
    contact_radius_mm: f64,
    extract_cap: bool,
    leaf_rim_slack_deg: f64,
    anchor_at_radius_zero: bool,
) -> ResolvedSurfaceNormal {
    let synthesis_options = synthesis_options_for(mode, contact_radius_mm, settings);
    const SAME_SIDE_TOLERANCE_MM: f64 = 0.5;
    const DOUBLE_RAY_MISS_CLOSEST_MM: f64 = 0.75;
    let max_up_z = tip_pos.z + if anchor_at_radius_zero { 0.25 } else { 1.50 };

    let cast_from_disc = |direction_z: f64| -> Option<(RayHit, f64)> {
        let seed_z = if direction_z == 1.0 {
            tip_pos.z - 2.0
        } else {
            tip_pos.z + 2.0
        };
        let max_z = if direction_z == 1.0 {
            max_up_z
        } else if anchor_at_radius_zero {
            tip_pos.z + 0.25
        } else {
            f64::INFINITY
        };
        let probe_ring = |radii: &[f64], accept: &dyn Fn(f64) -> bool| -> Option<(RayHit, f64)> {
            for &radius_mm in radii {
                let steps = if radius_mm == 0.0 { 1 } else { 8 };
                for i in 0..steps {
                    let angle = (i as f64 / steps as f64) * PI * 2.0;
                    let origin = Vec3::new(
                        tip_pos.x + angle.cos() * radius_mm,
                        tip_pos.y + angle.sin() * radius_mm,
                        seed_z,
                    );
                    let dir = Vec3::new(0.0, 0.0, direction_z);
                    let hits = ray_all_hits(geom, origin, dir);
                    let mut best_hit: Option<RayHit> = None;
                    let mut best_dz = f64::INFINITY;
                    let mut best_nz = if direction_z == 1.0 {
                        f64::INFINITY
                    } else {
                        f64::NEG_INFINITY
                    };
                    for h in hits {
                        if !accept(h.point.z) {
                            continue;
                        }
                        let nz = h.normal(geom).z;
                        if direction_z == 1.0 {
                            if nz > 0.05 {
                                continue;
                            }
                        } else if nz < -0.05 {
                            continue;
                        }
                        let dz = (h.point.z - tip_pos.z).abs();
                        let better_z = dz < best_dz - 1e-4;
                        let tie_better_normal = (dz - best_dz).abs() <= 1e-4
                            && (if direction_z == 1.0 {
                                nz < best_nz
                            } else {
                                nz > best_nz
                            });
                        if best_hit.is_none() || better_z || tie_better_normal {
                            best_hit = Some(h);
                            best_dz = dz;
                            best_nz = nz;
                        }
                    }
                    if let Some(hit) = best_hit {
                        return Some((hit, radius_mm));
                    }
                }
            }
            None
        };
        if anchor_at_radius_zero {
            return probe_ring(&[0.0, 0.03], &|hz| {
                hz >= tip_pos.z - SAME_SIDE_TOLERANCE_MM && hz <= max_z
            });
        }
        probe_ring(&[0.0, 0.05, 0.12, 0.25], &|hz| {
            hz >= tip_pos.z - SAME_SIDE_TOLERANCE_MM && (hz - tip_pos.z).abs() <= 0.35
        })
        .or_else(|| {
            probe_ring(&[0.0, 0.05, 0.12, 0.25], &|hz| {
                hz >= tip_pos.z - SAME_SIDE_TOLERANCE_MM && hz <= max_z
            })
        })
        .or_else(|| {
            probe_ring(&[0.75, 1.5, 2.25], &|hz| {
                hz >= tip_pos.z - SAME_SIDE_TOLERANCE_MM && hz <= max_z
            })
        })
    };

    // Primary: upward ray from just below the tip (underside contact).
    if let Some((up_hit, hit_radius_mm)) = cast_from_disc(1.0) {
        let raw = up_hit.normal(geom);
        let (normal, regime, cap_anchor) = resolve_at_hit(
            geom,
            up_hit.point,
            raw,
            &synthesis_options,
            extract_cap,
            leaf_rim_slack_deg,
        );
        let mut anchor_z = up_hit.point.z;
        if anchor_at_radius_zero && hit_radius_mm > 0.0 && up_hit.point.z > tip_pos.z + 0.02 {
            if let Some(nearest) = nearest_surface(geom, tip_pos, f64::INFINITY) {
                if nearest.dist_sq.sqrt() <= 0.035 {
                    anchor_z = tip_pos.z;
                }
            }
        }
        let point = if anchor_at_radius_zero {
            Vec3::new(tip_pos.x, tip_pos.y, anchor_z)
        } else {
            up_hit.point
        };
        return ResolvedSurfaceNormal {
            point,
            normal,
            raw_normal: Some(raw),
            synthesis_regime: Some(regime.to_string()),
            hit: true,
            cap_anchor,
            face_index: Some(up_hit.face),
        };
    }

    // Fallback: downward ray from above (top-surface contact).
    if let Some((down_hit, _hit_radius_mm)) = cast_from_disc(-1.0) {
        let raw = down_hit.normal(geom);
        if raw.z <= 0.10 {
            let (outward, regime) = if synthesis_options.mode != "raw" {
                let synth = synthesize_placement_normal(geom, down_hit.point, raw, &synthesis_options);
                (synth.normal, synth.regime)
            } else {
                (raw, "raw")
            };
            let point = if anchor_at_radius_zero {
                Vec3::new(tip_pos.x, tip_pos.y, down_hit.point.z)
            } else {
                down_hit.point
            };
            return ResolvedSurfaceNormal {
                point,
                normal: mul(outward, -1.0),
                raw_normal: Some(mul(raw, -1.0)),
                synthesis_regime: Some(regime.to_string()),
                hit: true,
                cap_anchor: None,
                face_index: Some(down_hit.face),
            };
        }
    }

    // Double-ray miss: bounded nearest-surface fallback.
    if let Some(nearest) = nearest_surface(geom, tip_pos, DOUBLE_RAY_MISS_CLOSEST_MM) {
        let world_dist = nearest.dist_sq.sqrt();
        if world_dist <= DOUBLE_RAY_MISS_CLOSEST_MM {
            if let Some((unit_n, _)) = face_normal(geom, nearest.face) {
                let raw = unit_n;
                if raw.z <= DOWNWARD_NZ_LIMIT {
                    let cp_point = nearest.closest;
                    let (normal, regime, cap_anchor) = resolve_at_hit(
                        geom,
                        cp_point,
                        raw,
                        &synthesis_options,
                        extract_cap,
                        leaf_rim_slack_deg,
                    );
                    let point = if anchor_at_radius_zero && world_dist <= 0.035 {
                        tip_pos
                    } else {
                        cp_point
                    };
                    return ResolvedSurfaceNormal {
                        point,
                        normal,
                        raw_normal: Some(raw),
                        synthesis_regime: Some(regime.to_string()),
                        hit: true,
                        cap_anchor,
                        face_index: Some(nearest.face),
                    };
                }
            }
        }
    }

    ResolvedSurfaceNormal {
        point: tip_pos,
        normal: Vec3::new(0.0, 0.0, -1.0),
        raw_normal: None,
        synthesis_regime: None,
        hit: false,
        cap_anchor: None,
        face_index: None,
    }
}

// ---------------------------------------------------------------------------
// Branch cone placement + hosted branch geometry
// ---------------------------------------------------------------------------

use crate::cone_search::{find_best_branch_cone_placement, BranchConeQuery};

#[derive(Clone, Debug)]
pub struct BranchConePlacementResult {
    pub cone: ContactConeEntity,
    pub socket_pos: Vec3,
    pub rerouted: bool,
    pub blocked: bool,
}

const BRANCH_CONE_CACHE_MAX_ENTRIES: usize = 16384;

fn build_branch_cone_cache_key(
    tip_pos: Vec3,
    tip_normal: Vec3,
    effective_cone_axis: Vec3,
    tip_profile: &SupportTipProfile,
    edge_safeguards: bool,
    manual: bool,
) -> String {
    let opt_num = |v: Option<f64>| match v {
        Some(x) => format!("{x}"),
        None => String::new(),
    };
    let disk_part = |v: Option<f64>| {
        if tip_profile.is_disk() {
            opt_num(v)
        } else {
            String::new()
        }
    };
    [
        format!("{}", tip_pos.x),
        format!("{}", tip_pos.y),
        format!("{}", tip_pos.z),
        format!("{}", tip_normal.x),
        format!("{}", tip_normal.y),
        format!("{}", tip_normal.z),
        format!("{}", effective_cone_axis.x),
        format!("{}", effective_cone_axis.y),
        format!("{}", effective_cone_axis.z),
        tip_profile
            .profile_type
            .clone()
            .unwrap_or_default(),
        format!("{}", tip_profile.contact_diameter_mm),
        format!("{}", tip_profile.body_diameter_mm),
        format!("{}", tip_profile.length_mm),
        format!("{}", tip_profile.penetration_mm),
        disk_part(tip_profile.disk_thickness_mm),
        disk_part(tip_profile.max_standoff_mm),
        disk_part(tip_profile.standoff_angle_threshold),
        if edge_safeguards { "1" } else { "0" }.to_string(),
        if manual { "1" } else { "0" }.to_string(),
    ]
    .join("|")
}

/// `resolveBranchConePlacement` (`branchBuilder.ts:193`) over the prepared mesh.
#[allow(clippy::too_many_arguments)]
pub fn resolve_branch_cone_placement(
    geom: &PreparedGeometry,
    settings: &SessionSettings,
    tip_pos: Vec3,
    tip_normal: Vec3,
    shaft_diameter_mm: f64,
    tip_contact_diameter_mm: Option<f64>,
    tip_length_mm: Option<f64>,
    tip_penetration_mm: Option<f64>,
    tip_profile: Option<&SupportTipProfile>,
    manual: bool,
    cache: Option<&mut HashMap<String, BranchConePlacementResult>>,
) -> BranchConePlacementResult {
    resolve_branch_cone_placement_layered(
        geom,
        settings,
        tip_pos,
        tip_normal,
        shaft_diameter_mm,
        tip_contact_diameter_mm,
        tip_length_mm,
        tip_penetration_mm,
        tip_profile,
        manual,
        None,
        cache,
    )
}

/// Layered-cache variant of `resolve_branch_cone_placement`: checks an
/// immutable shared cache first (for Rayon workers) and writes misses to a
/// thread-local cache.
#[allow(clippy::too_many_arguments)]
pub(crate) fn resolve_branch_cone_placement_layered(
    geom: &PreparedGeometry,
    settings: &SessionSettings,
    tip_pos: Vec3,
    tip_normal: Vec3,
    shaft_diameter_mm: f64,
    tip_contact_diameter_mm: Option<f64>,
    tip_length_mm: Option<f64>,
    tip_penetration_mm: Option<f64>,
    tip_profile: Option<&SupportTipProfile>,
    manual: bool,
    ro_cache: Option<&HashMap<String, BranchConePlacementResult>>,
    rw_cache: Option<&mut HashMap<String, BranchConePlacementResult>>,
) -> BranchConePlacementResult {
    let cone_axis = resolve_cone_axis_policy(
        tip_normal,
        &settings.tip_cone_angle_mode,
        settings.tip_adaptive_cone_angle_offset_deg,
    );
    let effective_cone_axis = cone_axis;
    let raw_tip_profile = match tip_profile {
        Some(p) => p.clone(),
        None => SupportTipProfile {
            profile_type: Some("disk".to_string()),
            contact_diameter_mm: tip_contact_diameter_mm
                .unwrap_or(settings.tip_contact_diameter_mm),
            max_contact_diameter_mm: None,
            max_body_diameter_mm: None,
            max_safe_penetration_mm: None,
            body_diameter_mm: settings.tip_body_diameter_mm,
            length_mm: tip_length_mm.unwrap_or(settings.tip_length_mm),
            penetration_mm: tip_penetration_mm.unwrap_or(settings.tip_penetration_mm),
            disk_thickness_mm: Some(0.1),
            max_standoff_mm: Some(1.5),
            standoff_angle_threshold: Some(PI / 4.0),
            sphere_radius_ratio: None,
        },
    };
    let shaft_diameter = raw_tip_profile
        .contact_diameter_mm
        .max(shaft_diameter_mm);
    let mut tip_profile = raw_tip_profile;
    tip_profile.body_diameter_mm = tip_profile.contact_diameter_mm.max(
        tip_profile.body_diameter_mm.min(shaft_diameter),
    );
    let edge_safeguards = manual;

    let cache_key = if ro_cache.is_some() || rw_cache.is_some() {
        build_branch_cone_cache_key(
            tip_pos,
            tip_normal,
            effective_cone_axis,
            &tip_profile,
            edge_safeguards,
            manual,
        )
    } else {
        String::new()
    };
    if let Some(ro) = ro_cache {
        if let Some(hit) = ro.get(&cache_key) {
            return hit.clone();
        }
    }
    if let Some(rw) = rw_cache.as_deref() {
        if let Some(hit) = rw.get(&cache_key) {
            return hit.clone();
        }
    }

    let query = BranchConeQuery {
        tip_pos: [tip_pos.x, tip_pos.y, tip_pos.z],
        tip_normal: [tip_normal.x, tip_normal.y, tip_normal.z],
        effective_cone_axis: [
            effective_cone_axis.x,
            effective_cone_axis.y,
            effective_cone_axis.z,
        ],
        contact_diameter_mm: tip_profile.contact_diameter_mm,
        body_diameter_mm: tip_profile.body_diameter_mm,
        length_mm: tip_profile.length_mm,
        disk_thickness_mm: tip_profile.disk_thickness_mm.unwrap_or(0.1),
        max_standoff_mm: tip_profile.max_standoff_mm.unwrap_or(1.5),
        standoff_angle_threshold: tip_profile
            .standoff_angle_threshold
            .unwrap_or(PI / 4.0),
        manual,
        is_disk: tip_profile.is_disk(),
    };
    let output = find_best_branch_cone_placement(geom, &query);
    let mut profile = tip_profile;
    profile.length_mm = output.length_mm;
    let cone = ContactConeEntity {
        id: None,
        pos: Vec3::new(output.pos[0], output.pos[1], output.pos[2]),
        normal: Vec3::new(output.normal[0], output.normal[1], output.normal[2]),
        surface_normal: Some(Vec3::new(
            output.surface_normal[0],
            output.surface_normal[1],
            output.surface_normal[2],
        )),
        cap_anchor: None,
        disk_length_override: output.disk_length_override,
        placement_surface: None,
        profile,
        socket_joint_id: None,
    };
    let result = BranchConePlacementResult {
        socket_pos: Vec3::new(output.socket_pos[0], output.socket_pos[1], output.socket_pos[2]),
        cone,
        rerouted: output.rerouted,
        blocked: output.blocked,
    };
    if let Some(cache) = rw_cache {
        if cache.len() >= BRANCH_CONE_CACHE_MAX_ENTRIES {
            cache.clear();
        }
        cache.insert(cache_key, result.clone());
    }
    result
}

/// Request descriptor for parallel branch-cone cache pre-warming.
#[derive(Clone, Debug)]
pub struct BranchConePrewarmSpec {
    pub tip_pos: Vec3,
    pub tip_normal: Vec3,
    pub shaft_diameter_mm: f64,
    pub tip_contact_diameter_mm: Option<f64>,
    pub tip_length_mm: Option<f64>,
    pub tip_penetration_mm: Option<f64>,
}

/// Populate `cache` in parallel across CPU cores via Rayon for every unique
/// `(tip, normal, shaft_diameter, tip_profile)` not already present.
pub fn prewarm_branch_cones_par(
    geom: &PreparedGeometry,
    settings: &SessionSettings,
    specs: &[BranchConePrewarmSpec],
    cache: &mut HashMap<String, BranchConePlacementResult>,
) {
    if specs.is_empty() {
        return;
    }
    let mut seen: HashSet<String> = HashSet::new();
    let mut pending: Vec<(String, BranchConeQuery, SupportTipProfile)> = Vec::new();
    for spec in specs {
        let cone_axis = resolve_cone_axis_policy(
            spec.tip_normal,
            &settings.tip_cone_angle_mode,
            settings.tip_adaptive_cone_angle_offset_deg,
        );
        let mut tip_profile = SupportTipProfile {
            profile_type: Some("disk".to_string()),
            contact_diameter_mm: spec
                .tip_contact_diameter_mm
                .unwrap_or(settings.tip_contact_diameter_mm),
            max_contact_diameter_mm: None,
            max_body_diameter_mm: None,
            max_safe_penetration_mm: None,
            body_diameter_mm: settings.tip_body_diameter_mm,
            length_mm: spec.tip_length_mm.unwrap_or(settings.tip_length_mm),
            penetration_mm: spec
                .tip_penetration_mm
                .unwrap_or(settings.tip_penetration_mm),
            disk_thickness_mm: Some(0.1),
            max_standoff_mm: Some(1.5),
            standoff_angle_threshold: Some(PI / 4.0),
            sphere_radius_ratio: None,
        };
        let shaft_diameter = tip_profile
            .contact_diameter_mm
            .max(spec.shaft_diameter_mm);
        tip_profile.body_diameter_mm = tip_profile
            .contact_diameter_mm
            .max(tip_profile.body_diameter_mm.min(shaft_diameter));
        let key = build_branch_cone_cache_key(
            spec.tip_pos,
            spec.tip_normal,
            cone_axis,
            &tip_profile,
            false,
            false,
        );
        if cache.contains_key(&key) || !seen.insert(key.clone()) {
            continue;
        }
        let query = BranchConeQuery {
            tip_pos: [spec.tip_pos.x, spec.tip_pos.y, spec.tip_pos.z],
            tip_normal: [spec.tip_normal.x, spec.tip_normal.y, spec.tip_normal.z],
            effective_cone_axis: [cone_axis.x, cone_axis.y, cone_axis.z],
            contact_diameter_mm: tip_profile.contact_diameter_mm,
            body_diameter_mm: tip_profile.body_diameter_mm,
            length_mm: tip_profile.length_mm,
            disk_thickness_mm: tip_profile.disk_thickness_mm.unwrap_or(0.1),
            max_standoff_mm: tip_profile.max_standoff_mm.unwrap_or(1.5),
            standoff_angle_threshold: tip_profile
                .standoff_angle_threshold
                .unwrap_or(PI / 4.0),
            manual: false,
            is_disk: tip_profile.is_disk(),
        };
        pending.push((key, query, tip_profile));
    }
    if pending.is_empty() {
        return;
    }
    let solved: Vec<(String, BranchConePlacementResult)> = pending
        .into_par_iter()
        .map(|(key, query, mut profile)| {
            let output = find_best_branch_cone_placement(geom, &query);
            profile.length_mm = output.length_mm;
            let cone = ContactConeEntity {
                id: None,
                pos: Vec3::new(output.pos[0], output.pos[1], output.pos[2]),
                normal: Vec3::new(output.normal[0], output.normal[1], output.normal[2]),
                surface_normal: Some(Vec3::new(
                    output.surface_normal[0],
                    output.surface_normal[1],
                    output.surface_normal[2],
                )),
                cap_anchor: None,
                disk_length_override: output.disk_length_override,
                placement_surface: None,
                profile,
                socket_joint_id: None,
            };
            (
                key,
                BranchConePlacementResult {
                    socket_pos: Vec3::new(
                        output.socket_pos[0],
                        output.socket_pos[1],
                        output.socket_pos[2],
                    ),
                    cone,
                    rerouted: output.rerouted,
                    blocked: output.blocked,
                },
            )
        })
        .collect();
    if cache.len() + solved.len() >= BRANCH_CONE_CACHE_MAX_ENTRIES {
        cache.clear();
    }
    for (key, result) in solved {
        cache.insert(key, result);
    }
}

/// `computeHostedBranchWaypoints` (`autoPlace.ts:1287`).
pub struct HostedBranchWaypoints {
    pub first_joint_pos: Vec3,
    pub approach_joint_pos: Option<Vec3>,
    pub socket_pos: Vec3,
}

pub fn compute_hosted_branch_waypoints(
    knot_pos: Vec3,
    placement: &BranchConePlacementResult,
) -> HostedBranchWaypoints {
    let socket_pos = placement.socket_pos;
    let dx = socket_pos.x - knot_pos.x;
    let dy = socket_pos.y - knot_pos.y;
    let dz = socket_pos.z - knot_pos.z;
    let span_length = (dx * dx + dy * dy + dz * dz).sqrt();
    if placement.rerouted && span_length > 1.8 {
        let dir = if span_length > 0.000001 {
            Vec3::new(dx / span_length, dy / span_length, dz / span_length)
        } else {
            let n = placement.cone.normal;
            let n_len = n.x.hypot(n.y).hypot(n.z);
            let n_len = if n_len == 0.0 { 1.0 } else { n_len };
            Vec3::new(n.x / n_len, n.y / n_len, n.z / n_len)
        };
        let approach_backoff =
            (span_length * 0.28).max(0.9).min((span_length - 0.65).max(0.9));
        let approach = Vec3::new(
            socket_pos.x - dir.x * approach_backoff,
            socket_pos.y - dir.y * approach_backoff,
            socket_pos.z - dir.z * approach_backoff,
        );
        let adx = approach.x - knot_pos.x;
        let ady = approach.y - knot_pos.y;
        let adz = approach.z - knot_pos.z;
        if (adx * adx + ady * ady + adz * adz).sqrt() > 0.6 {
            return HostedBranchWaypoints {
                first_joint_pos: Vec3::new(
                    (knot_pos.x + approach.x) * 0.5,
                    (knot_pos.y + approach.y) * 0.5,
                    (knot_pos.z + approach.z) * 0.5,
                ),
                approach_joint_pos: Some(approach),
                socket_pos,
            };
        }
    }
    HostedBranchWaypoints {
        first_joint_pos: Vec3::new(
            (knot_pos.x + socket_pos.x) * 0.5,
            (knot_pos.y + socket_pos.y) * 0.5,
            (knot_pos.z + socket_pos.z) * 0.5,
        ),
        approach_joint_pos: None,
        socket_pos,
    }
}

/// `hostedBranchSegmentsBlockedBySDF` (`autoPlace.ts:1370`).
pub fn hosted_branch_segments_blocked_by_sdf(
    geom: &PreparedGeometry,
    knot_pos: Vec3,
    placement: &BranchConePlacementResult,
    shaft_diameter_mm: f64,
) -> bool {
    let socket_pos = placement.socket_pos;
    let dx = socket_pos.x - knot_pos.x;
    let dy = socket_pos.y - knot_pos.y;
    let dz = socket_pos.z - knot_pos.z;
    let span_vec = Vec3::new(dx, dy, dz);
    let span_length = hypot3(span_vec);
    let radius = shaft_diameter_mm / 2.0;
    if placement.rerouted && span_length > 1.8 {
        let dir = if span_length > 0.000001 {
            three_normalize(span_vec)
        } else {
            let n = placement.cone.normal;
            three_normalize(Vec3::new(n.x, n.y, n.z))
        };
        let approach_backoff =
            (span_length * 0.28).max(0.9).min((span_length - 0.65).max(0.9));
        let approach = Vec3::new(
            socket_pos.x - dir.x * approach_backoff,
            socket_pos.y - dir.y * approach_backoff,
            socket_pos.z - dir.z * approach_backoff,
        );
        let adx = approach.x - knot_pos.x;
        let ady = approach.y - knot_pos.y;
        let adz = approach.z - knot_pos.z;
        if (adx * adx + ady * ady + adz * adz).sqrt() > 0.6 {
            let middle = Vec3::new(
                knot_pos.x + (approach.x - knot_pos.x) * 0.5,
                knot_pos.y + (approach.y - knot_pos.y) * 0.5,
                knot_pos.z + (approach.z - knot_pos.z) * 0.5,
            );
            return is_shaft_blocked(geom, middle, approach, radius)
                || is_shaft_blocked(geom, approach, socket_pos, radius);
        }
    }
    let middle = Vec3::new(
        (knot_pos.x + socket_pos.x) / 2.0,
        (knot_pos.y + socket_pos.y) / 2.0,
        (knot_pos.z + socket_pos.z) / 2.0,
    );
    is_shaft_blocked(geom, middle, socket_pos, radius)
}

fn segment_diameter_or(diameter: f64, default: f64) -> f64 {
    if diameter == 0.0 {
        default
    } else {
        diameter
    }
}

/// `branchCollidesWithSDF` (`autoPlace.ts:1203`).
pub fn branch_collides_with_sdf(geom: &PreparedGeometry, branch: &HostEntity) -> bool {
    for seg in &branch.segments {
        let start = seg.bottom_joint.as_ref().map(|j| j.pos);
        let end = seg.top_joint.as_ref().map(|j| j.pos);
        if let (Some(start), Some(end)) = (start, end) {
            let r = segment_diameter_or(seg.diameter, 1.0) / 2.0;
            if is_shaft_blocked(geom, start, end, r) {
                return true;
            }
        }
    }
    false
}

// ---------------------------------------------------------------------------
// Support path crossing kernels
// ---------------------------------------------------------------------------

/// `segmentDistanceSq` (`autoPlace.ts:4621`).
pub fn segment_distance_sq(p1: Vec3, p2: Vec3, p3: Vec3, p4: Vec3) -> f64 {
    let d1 = sub(p2, p1);
    let d2 = sub(p4, p3);
    let r = sub(p1, p3);
    let a = len_sq(d1);
    let e = len_sq(d2);
    let f = dot(d2, r);
    let mut s = 0.0;
    let mut t = 0.0;
    if a < 1e-9 {
        if e >= 1e-9 {
            t = clamp01(f / e);
        }
    } else {
        let c = dot(d1, r);
        if e < 1e-9 {
            s = clamp01(-c / a);
        } else {
            let b = dot(d1, d2);
            let denom = a * e - b * b;
            if denom != 0.0 {
                s = clamp01((b * f - c * e) / denom);
            }
            t = (b * s + f) / e;
            if t < 0.0 {
                t = 0.0;
                s = clamp01(-c / a);
            } else if t > 1.0 {
                t = 1.0;
                s = clamp01((b - c) / a);
            }
        }
    }
    let c1 = add(p1, mul(d1, s));
    let c2 = add(p3, mul(d2, t));
    len_sq(sub(c1, c2))
}

/// `pointToSegmentDistanceSq` (`autoPlace.ts:5774`).
pub fn point_to_segment_distance_sq(p: Vec3, a: Vec3, b: Vec3) -> f64 {
    let ab = sub(b, a);
    let ap = sub(p, a);
    let ab2 = len_sq(ab);
    if ab2 < 1e-9 {
        return len_sq(ap);
    }
    let t = clamp01(dot(ap, ab) / ab2);
    len_sq(sub(p, add(a, mul(ab, t))))
}

/// `pathIntersectsSegment` (`autoPlace.ts:4672`).
#[allow(clippy::too_many_arguments)]
pub fn path_intersects_segment(
    p_min: Vec3,
    p_max: Vec3,
    p_start: Vec3,
    p_end: Vec3,
    path_radius_mm: f64,
    seg_start: Vec3,
    seg_end: Vec3,
    seg_radius_mm: f64,
) -> bool {
    let clearance = path_radius_mm + seg_radius_mm;
    let s_min_x = seg_start.x.min(seg_end.x);
    let s_max_x = seg_start.x.max(seg_end.x);
    if p_max.x + clearance < s_min_x || p_min.x - clearance > s_max_x {
        return false;
    }
    let s_min_y = seg_start.y.min(seg_end.y);
    let s_max_y = seg_start.y.max(seg_end.y);
    if p_max.y + clearance < s_min_y || p_min.y - clearance > s_max_y {
        return false;
    }
    let s_min_z = seg_start.z.min(seg_end.z);
    let s_max_z = seg_start.z.max(seg_end.z);
    if p_max.z + clearance < s_min_z || p_min.z - clearance > s_max_z {
        return false;
    }
    segment_distance_sq(p_start, p_end, seg_start, seg_end) < clearance * clearance
}

fn trim_launch_start(start: Vec3, end: Vec3) -> Vec3 {
    let s = sub(end, start);
    let l = hypot3(s);
    let frac = if l > 0.5 { 0.45f64.min(1.5 / l) } else { 0.0 };
    if frac > 0.0 {
        add(start, mul(s, frac))
    } else {
        start
    }
}

/// `leafPathCrossesSupports` (`autoPlace.ts:4924`).
#[allow(clippy::too_many_arguments)]
pub fn leaf_path_crosses_supports(
    draft: &NativeDraft,
    knot_pos: Vec3,
    tip_pos: Vec3,
    leaf_radius_mm: f64,
    host_id: Option<&str>,
    excluded_host_ids: &HashSet<String>,
    exclude_member_id: Option<&str>,
) -> bool {
    let p_min = Vec3::new(
        knot_pos.x.min(tip_pos.x),
        knot_pos.y.min(tip_pos.y),
        knot_pos.z.min(tip_pos.z),
    );
    let p_max = Vec3::new(
        knot_pos.x.max(tip_pos.x),
        knot_pos.y.max(tip_pos.y),
        knot_pos.z.max(tip_pos.z),
    );
    let d = sub(tip_pos, knot_pos);
    let span_len = hypot3(d);
    let trim_frac = if span_len > 0.5 {
        0.45f64.min(1.5 / span_len)
    } else {
        0.0
    };
    let trimmed_start = if trim_frac > 0.0 {
        add(knot_pos, mul(d, trim_frac))
    } else {
        knot_pos
    };
    let t_min = Vec3::new(
        trimmed_start.x.min(tip_pos.x),
        trimmed_start.y.min(tip_pos.y),
        trimmed_start.z.min(tip_pos.z),
    );
    let t_max = Vec3::new(
        trimmed_start.x.max(tip_pos.x),
        trimmed_start.y.max(tip_pos.y),
        trimmed_start.z.max(tip_pos.z),
    );
    let mut same_host_segment_ids: HashSet<String> = HashSet::new();
    if let Some(hid) = host_id {
        same_host_segment_ids.insert(hid.to_string());
        if let Some(host_trunk) = draft.trunks.get(hid) {
            for s in &host_trunk.segments {
                same_host_segment_ids.insert(s.id.clone());
            }
        } else if let Some(host_branch) = draft.branches.get(hid) {
            for s in &host_branch.segments {
                same_host_segment_ids.insert(s.id.clone());
            }
        }
    }
    let mut exclude_own_segment_ids: HashSet<String> = HashSet::new();
    if let Some(eid) = exclude_member_id {
        exclude_own_segment_ids.insert(eid.to_string());
        if let Some(ex_branch) = draft.branches.get(eid) {
            for s in &ex_branch.segments {
                exclude_own_segment_ids.insert(s.id.clone());
            }
        } else if let Some(ex_trunk) = draft.trunks.get(eid) {
            for s in &ex_trunk.segments {
                exclude_own_segment_ids.insert(s.id.clone());
            }
        }
    }
    let trim_same_host_start = |start: Vec3, end: Vec3| -> Vec3 { trim_launch_start(start, end) };

    let query_min = Vec3::new(
        p_min.x - leaf_radius_mm,
        p_min.y - leaf_radius_mm,
        p_min.z - leaf_radius_mm,
    );
    let query_max = Vec3::new(
        p_max.x + leaf_radius_mm,
        p_max.y + leaf_radius_mm,
        p_max.z + leaf_radius_mm,
    );
    let is_same = |id: &str| host_id.is_some_and(|h| h == id);
    let is_excluded = |id: &str| exclude_member_id.is_some_and(|e| e == id);
    draft.visit_leaf_path_index(query_min, query_max, |record| match record {
        super::draft::LeafPathRecord::Host {
            id,
            host_type_id: _,
            segments,
            bounds: _,
        } => {
            if is_same(id) || is_excluded(id) || excluded_host_ids.contains(id) {
                return false;
            }
            for seg in segments {
                if path_intersects_segment(
                    p_min,
                    p_max,
                    knot_pos,
                    tip_pos,
                    leaf_radius_mm,
                    seg.start,
                    seg.end,
                    seg.radius,
                ) {
                    return true;
                }
            }
            false
        }
        super::draft::LeafPathRecord::Branch {
            id,
            parent_shaft_id,
            segments,
            bounds: _,
        } => {
            if is_same(id) || is_excluded(id) || excluded_host_ids.contains(id) {
                return false;
            }
            if let Some(ps) = parent_shaft_id {
                if excluded_host_ids.contains(ps) || exclude_own_segment_ids.contains(ps) {
                    return false;
                }
            }
            let same_host = parent_shaft_id
                .as_ref()
                .is_some_and(|ps| same_host_segment_ids.contains(ps));
            let r_start = if same_host { trimmed_start } else { knot_pos };
            let (r_min, r_max) = if same_host {
                (t_min, t_max)
            } else {
                (p_min, p_max)
            };
            for (seg_idx, seg) in segments.iter().enumerate() {
                let seg_start = if same_host && seg_idx == 0 {
                    trim_same_host_start(seg.start, seg.end)
                } else {
                    seg.start
                };
                let path_r = if same_host {
                    leaf_radius_mm.min(0.18)
                } else {
                    leaf_radius_mm
                };
                let seg_radius = if same_host { 0.18 } else { seg.radius };
                if path_intersects_segment(
                    r_min, r_max, r_start, tip_pos, path_r, seg_start, seg.end, seg_radius,
                ) {
                    return true;
                }
            }
            false
        }
        super::draft::LeafPathRecord::Leaf {
            id,
            parent_shaft_id,
            parent_knot_pos,
            tip,
            body_diameter_mm,
            bounds: _,
        } => {
            if is_excluded(id) {
                return false;
            }
            let p_shaft = parent_shaft_id.as_deref().unwrap_or("");
            if excluded_host_ids.contains(p_shaft) || exclude_own_segment_ids.contains(p_shaft) {
                return false;
            }
            let same_host = parent_shaft_id
                .as_ref()
                .is_some_and(|ps| same_host_segment_ids.contains(ps));
            let r_start = if same_host { trimmed_start } else { knot_pos };
            let (r_min, r_max) = if same_host {
                (t_min, t_max)
            } else {
                (p_min, p_max)
            };
            let sib_start = if same_host {
                trim_same_host_start(*parent_knot_pos, *tip)
            } else {
                *parent_knot_pos
            };
            let path_r = if same_host {
                leaf_radius_mm.min(0.18)
            } else {
                leaf_radius_mm
            };
            let eff_radius = if same_host {
                0.18
            } else {
                0.18f64.max(*body_diameter_mm * 0.25)
            };
            path_intersects_segment(
                r_min, r_max, r_start, tip_pos, path_r, sib_start, *tip, eff_radius,
            )
        }
        super::draft::LeafPathRecord::Brace {
            id,
            a,
            b,
            radius,
            bounds: _,
        } => {
            if is_excluded(id) {
                return false;
            }
            path_intersects_segment(
                p_min, p_max, knot_pos, tip_pos, leaf_radius_mm, *a, *b, *radius,
            )
        }
    })
}

/// `branchPathCrossesSupports` (`autoPlace.ts:5082`).
#[allow(clippy::too_many_arguments)]
pub fn branch_path_crosses_supports(
    draft: &NativeDraft,
    branch: &HostEntity,
    host_id: Option<&str>,
    excluded_host_ids: &HashSet<String>,
    exclude_member_id: Option<&str>,
    parent_knot_pos: Option<Vec3>,
) -> bool {
    let member_exclude = exclude_member_id.unwrap_or(&branch.id);
    let mut last_end: Option<Vec3> = parent_knot_pos.or_else(|| {
        branch
            .parent_knot_id
            .as_ref()
            .and_then(|knot_id| draft.knots.get(knot_id).map(|k| k.pos))
    });
    let mut last_radius = 0.25f64;
    for seg in &branch.segments {
        let span = draft.host_segment_span(branch, seg);
        let seg_start = span
            .map(|(s, _)| s)
            .or_else(|| seg.bottom_joint.as_ref().map(|j| j.pos))
            .or(last_end);
        let seg_end = span
            .map(|(_, e)| e)
            .or_else(|| seg.top_joint.as_ref().map(|j| j.pos))
            .or_else(|| branch.contact_cone.as_ref().map(|c| c.pos));
        let (Some(seg_start), Some(seg_end)) = (seg_start, seg_end) else {
            continue;
        };
        let seg_radius = 0.2f64.max(segment_diameter_or(seg.diameter, 0.9) * 0.5);
        if leaf_cone_crosses_supports(
            draft,
            seg_start,
            seg_end,
            seg_radius,
            seg_radius,
            host_id,
            excluded_host_ids,
            Some(member_exclude),
            0.0,
        ) {
            return true;
        }
        last_end = Some(seg_end);
        last_radius = seg_radius;
    }
    let tip_pos = branch.contact_cone.as_ref().map(|c| c.pos);
    if let (Some(tip_pos), Some(last_end)) = (tip_pos, last_end) {
        if hypot3(sub(tip_pos, last_end)) > 1e-3 {
            let cone_profile = branch.contact_cone.as_ref().map(|c| &c.profile);
            let base_radius_mm = 0.18f64.max(
                cone_profile.map_or(last_radius * 2.0, |p| p.body_diameter_mm) * 0.5,
            );
            let tip_radius_mm = 0.1f64.max(
                cone_profile.map_or(0.28, |p| p.contact_diameter_mm) * 0.5,
            );
            if leaf_cone_crosses_supports(
                draft,
                last_end,
                tip_pos,
                base_radius_mm,
                tip_radius_mm,
                host_id,
                excluded_host_ids,
                Some(member_exclude),
                0.05,
            ) {
                return true;
            }
        }
    }
    false
}

// ---------------------------------------------------------------------------
// Tapered-frustum path index (`leafConsolidation.ts`)
// ---------------------------------------------------------------------------

const TAPER_PATH_CELL_MM: f64 = 8.0;

#[derive(Clone, Debug)]
pub(crate) struct TaperSegment {
    pub(crate) start: Vec3,
    pub(crate) end: Vec3,
    pub(crate) radius: f64,
}

#[derive(Clone, Debug)]
pub(crate) struct TaperBranchSegment {
    pub(crate) start: Vec3,
    pub(crate) end: Vec3,
    pub(crate) start_radius: f64,
    pub(crate) end_radius: f64,
    pub(crate) is_cone: bool,
}

#[derive(Clone, Debug)]
pub(crate) struct TaperedSegment {
    pub(crate) start: Vec3,
    pub(crate) end: Vec3,
    pub(crate) start_radius: f64,
    pub(crate) end_radius: f64,
}

#[derive(Clone, Debug)]
pub(crate) enum TaperRecordKind {
    Host {
        id: String,
        segments: Vec<TaperSegment>,
    },
    Branch {
        id: String,
        parent_shaft_id: Option<String>,
        segments: Vec<TaperBranchSegment>,
    },
    Leaf {
        id: String,
        parent_shaft_id: Option<String>,
        parent_knot_pos: Vec3,
        tip: Vec3,
        base_radius_mm: f64,
        tip_radius_mm: f64,
    },
    Brace {
        id: String,
        a: Vec3,
        b: Vec3,
        radius: f64,
    },
    Tapered {
        id: String,
        segments: Vec<TaperedSegment>,
    },
}

impl TaperRecordKind {
    pub(crate) fn id(&self) -> &str {
        match self {
            TaperRecordKind::Host { id, .. }
            | TaperRecordKind::Branch { id, .. }
            | TaperRecordKind::Leaf { id, .. }
            | TaperRecordKind::Brace { id, .. }
            | TaperRecordKind::Tapered { id, .. } => id.as_str(),
        }
    }
}

#[derive(Clone, Debug)]
pub(crate) struct TaperRecord {
    pub(crate) kind: TaperRecordKind,
    pub(crate) min: Vec3,
    pub(crate) max: Vec3,
}

pub(crate) const TAPER_PATH_COMPACT_THRESHOLD: usize = 4096;

#[derive(Clone, Debug)]
pub(crate) struct TaperPathIndex {
    pub(crate) records: Vec<Option<TaperRecord>>,
    id_to_idx: HashMap<String, usize>,
    buckets: HashMap<(i64, i64, i64), Vec<usize>>,
    pub(crate) dead_count: usize,
}

impl TaperPathIndex {
    pub(crate) fn new() -> Self {
        Self {
            records: Vec::new(),
            id_to_idx: HashMap::new(),
            buckets: HashMap::new(),
            dead_count: 0,
        }
    }

    pub(crate) fn remove_id(&mut self, id: &str) {
        if let Some(old_idx) = self.id_to_idx.remove(id) {
            if self.records[old_idx].take().is_some() {
                self.dead_count += 1;
            }
        }
    }

    pub(crate) fn insert_record(&mut self, record: TaperRecord) {
        let id = record.kind.id().to_string();
        self.remove_id(&id);
        let idx = self.records.len();
        let (x0, y0, z0) = taper_cell(record.min.x, record.min.y, record.min.z);
        let (x1, y1, z1) = taper_cell(record.max.x, record.max.y, record.max.z);
        for ix in x0..=x1 {
            for iy in y0..=y1 {
                for iz in z0..=z1 {
                    self.buckets.entry((ix, iy, iz)).or_default().push(idx);
                }
            }
        }
        self.id_to_idx.insert(id, idx);
        self.records.push(Some(record));
    }

    pub(crate) fn visit(&self, min: Vec3, max: Vec3, mut f: impl FnMut(&TaperRecord) -> bool) -> bool {
        let (x0, y0, z0) = taper_cell(min.x, min.y, min.z);
        let (x1, y1, z1) = taper_cell(max.x, max.y, max.z);
        TAPER_PATH_SEEN.with(|cell| {
            let mut state = cell.borrow_mut();
            let (ref mut seen, ref mut stamp) = *state;
            let mut next_stamp = stamp.wrapping_add(1);
            if next_stamp == 0 {
                seen.fill(0);
                next_stamp = 1;
            }
            *stamp = next_stamp;
            if seen.len() < self.records.len() {
                seen.resize(self.records.len(), 0);
            }
            for ix in x0..=x1 {
                for iy in y0..=y1 {
                    for iz in z0..=z1 {
                        let Some(list) = self.buckets.get(&(ix, iy, iz)) else {
                            continue;
                        };
                        for &idx in list {
                            if seen[idx] == next_stamp {
                                continue;
                            }
                            seen[idx] = next_stamp;
                            let Some(r) = self.records[idx].as_ref() else {
                                continue;
                            };
                            if r.max.x < min.x
                                || r.min.x > max.x
                                || r.max.y < min.y
                                || r.min.y > max.y
                                || r.max.z < min.z
                                || r.min.z > max.z
                            {
                                continue;
                            }
                            if f(r) {
                                return true;
                            }
                        }
                    }
                }
            }
            false
        })
    }
}

struct BoundsBuilder {
    min: Vec3,
    max: Vec3,
}

impl BoundsBuilder {
    fn new() -> Self {
        Self {
            min: Vec3::new(f64::INFINITY, f64::INFINITY, f64::INFINITY),
            max: Vec3::new(f64::NEG_INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY),
        }
    }
    fn include_point(&mut self, p: Vec3, r: f64) {
        self.min.x = self.min.x.min(p.x - r);
        self.min.y = self.min.y.min(p.y - r);
        self.min.z = self.min.z.min(p.z - r);
        self.max.x = self.max.x.max(p.x + r);
        self.max.y = self.max.y.max(p.y + r);
        self.max.z = self.max.z.max(p.z + r);
    }
    fn build(self) -> (Vec3, Vec3) {
        (self.min, self.max)
    }
}

fn taper_cell(x: f64, y: f64, z: f64) -> (i64, i64, i64) {
    (
        (x / TAPER_PATH_CELL_MM).floor() as i64,
        (y / TAPER_PATH_CELL_MM).floor() as i64,
        (z / TAPER_PATH_CELL_MM).floor() as i64,
    )
}

fn append_taper_record(index: &mut TaperPathIndex, record: TaperRecord) {
    index.insert_record(record);
}

pub(crate) fn build_taper_record_host(draft: &NativeDraft, id: &str, host: &HostEntity) -> Option<TaperRecord> {
    let mut segments = Vec::new();
    let mut bounds = BoundsBuilder::new();
    for seg in &host.segments {
        let Some((start, end)) = draft.host_segment_span(host, seg) else {
            continue;
        };
        let radius = segment_diameter_or(seg.diameter, 1.0) * 0.5;
        segments.push(TaperSegment { start, end, radius });
        bounds.include_point(start, radius);
        bounds.include_point(end, radius);
    }
    if segments.is_empty() {
        return None;
    }
    let (min, max) = bounds.build();
    Some(TaperRecord {
        kind: TaperRecordKind::Host {
            id: id.to_string(),
            segments,
        },
        min,
        max,
    })
}

pub(crate) fn build_taper_record_branch(
    draft: &NativeDraft,
    id: &str,
    branch: &HostEntity,
) -> Option<TaperRecord> {
    let parent_shaft_id = branch
        .parent_knot_id
        .as_ref()
        .and_then(|k| draft.knots.get(k))
        .map(|k| k.parent_shaft_id.clone());
    let mut segments: Vec<TaperBranchSegment> = Vec::new();
    let mut bounds = BoundsBuilder::new();
    let mut last_end: Option<Vec3> = None;
    let mut last_radius = 0.45;
    for seg in &branch.segments {
        let Some((start, end)) = draft.host_segment_span(branch, seg) else {
            continue;
        };
        let radius = segment_diameter_or(seg.diameter, 0.9) * 0.5;
        segments.push(TaperBranchSegment {
            start,
            end,
            start_radius: radius,
            end_radius: radius,
            is_cone: false,
        });
        last_end = Some(end);
        last_radius = radius;
        bounds.include_point(start, radius);
        bounds.include_point(end, radius);
    }
    if let Some(tip_pos) = branch.contact_cone.as_ref().map(|c| c.pos) {
        if let Some(last_end) = last_end {
            if hypot3(sub(tip_pos, last_end)) > 1e-3 {
                let profile = &branch.contact_cone.as_ref().unwrap().profile;
                let cone_base_r = 0.18f64.max(
                    if profile.body_diameter_mm != 0.0 {
                        profile.body_diameter_mm
                    } else {
                        last_radius * 2.0
                    } * 0.5,
                );
                let cone_tip_r = 0.1f64.max(
                    if profile.contact_diameter_mm != 0.0 {
                        profile.contact_diameter_mm
                    } else {
                        0.28
                    } * 0.5,
                );
                let cone_max_r = cone_base_r.max(cone_tip_r);
                segments.push(TaperBranchSegment {
                    start: last_end,
                    end: tip_pos,
                    start_radius: cone_base_r,
                    end_radius: cone_tip_r,
                    is_cone: true,
                });
                bounds.include_point(last_end, cone_max_r);
                bounds.include_point(tip_pos, cone_max_r);
            }
        }
    }
    if segments.is_empty() {
        return None;
    }
    let (min, max) = bounds.build();
    Some(TaperRecord {
        kind: TaperRecordKind::Branch {
            id: id.to_string(),
            parent_shaft_id,
            segments,
        },
        min,
        max,
    })
}

pub(crate) fn build_taper_record_leaf(draft: &NativeDraft, id: &str, leaf: &super::protocol::LeafEntity) -> Option<TaperRecord> {
    let tip = leaf.contact_cone.pos;
    let parent_knot = draft.knots.get(&leaf.parent_knot_id)?;
    let base_radius_mm = if leaf.contact_cone.profile.body_diameter_mm != 0.0 {
        leaf.contact_cone.profile.body_diameter_mm
    } else {
        0.8
    } * 0.5;
    let tip_radius_mm = if leaf.contact_cone.profile.contact_diameter_mm != 0.0 {
        leaf.contact_cone.profile.contact_diameter_mm
    } else {
        0.28
    } * 0.5;
    let max_r = base_radius_mm.max(tip_radius_mm);
    let parent_knot_pos = parent_knot.pos;
    let mut bounds = BoundsBuilder::new();
    bounds.include_point(parent_knot_pos, max_r);
    bounds.include_point(tip, max_r);
    let (min, max) = bounds.build();
    Some(TaperRecord {
        kind: TaperRecordKind::Leaf {
            id: id.to_string(),
            parent_shaft_id: Some(parent_knot.parent_shaft_id.clone()),
            parent_knot_pos,
            tip,
            base_radius_mm,
            tip_radius_mm,
        },
        min,
        max,
    })
}

pub(crate) fn build_taper_record_brace(
    draft: &NativeDraft,
    id: &str,
    brace: &super::protocol::BraceEntity,
) -> Option<TaperRecord> {
    let a = draft.knots.get(&brace.start_knot_id)?.pos;
    let b = draft.knots.get(&brace.end_knot_id)?.pos;
    let radius = brace
        .profile
        .as_ref()
        .map_or(0.9, |p| p.diameter)
        * 0.5;
    let mut bounds = BoundsBuilder::new();
    bounds.include_point(a, radius);
    bounds.include_point(b, radius);
    let (min, max) = bounds.build();
    Some(TaperRecord {
        kind: TaperRecordKind::Brace {
            id: id.to_string(),
            a,
            b,
            radius,
        },
        min,
        max,
    })
}

fn build_tapered_record(id: &str, segments: Vec<TaperedSegment>) -> Option<TaperRecord> {
    if segments.is_empty() {
        return None;
    }
    let mut bounds = BoundsBuilder::new();
    for s in &segments {
        let r = s.start_radius.max(s.end_radius);
        bounds.include_point(s.start, r);
        bounds.include_point(s.end, r);
    }
    let (min, max) = bounds.build();
    Some(TaperRecord {
        kind: TaperRecordKind::Tapered {
            id: id.to_string(),
            segments,
        },
        min,
        max,
    })
}

pub(crate) fn build_taper_path_index(draft: &NativeDraft) -> TaperPathIndex {
    let mut index = TaperPathIndex::new();
    // GRID_HOST_TYPES = trunk only.
    for (id, host) in draft.trunks.iter() {
        if let Some(rec) = build_taper_record_host(draft, id, host) {
            append_taper_record(&mut index, rec);
        }
    }
    for (id, branch) in draft.branches.iter() {
        if let Some(rec) = build_taper_record_branch(draft, id, branch) {
            append_taper_record(&mut index, rec);
        }
    }
    for (id, leaf) in draft.leaves.iter() {
        if let Some(rec) = build_taper_record_leaf(draft, id, leaf) {
            append_taper_record(&mut index, rec);
        }
    }
    for (id, brace) in draft.braces.iter() {
        if let Some(rec) = build_taper_record_brace(draft, id, brace) {
            append_taper_record(&mut index, rec);
        }
    }
    // Twigs and sticks share HostEntity; their cone A/B endpoints are not part
    // of the native host schema, so only their segments contribute.
    for (id, twig) in draft.twigs.iter() {
        if let Some(seg) = twig.segments.first() {
            let a = seg
                .bottom_joint
                .as_ref()
                .map(|j| j.pos)
                .or_else(|| twig.contact_cone.as_ref().map(|c| c.pos));
            let b = seg
                .top_joint
                .as_ref()
                .map(|j| j.pos)
                .or_else(|| twig.contact_cone.as_ref().map(|c| c.pos));
            if let (Some(a), Some(b)) = (a, b) {
                let eff_diameter = if seg.diameter != 0.0 {
                    seg.diameter
                } else {
                    twig
                        .contact_cone
                        .as_ref()
                        .map(|c| c.profile.contact_diameter_mm)
                        .filter(|v| *v != 0.0)
                        .unwrap_or(0.22)
                };
                let radius = 0.08f64.max(eff_diameter * 0.5);
                let mut bounds = BoundsBuilder::new();
                bounds.include_point(a, radius);
                bounds.include_point(b, radius);
                let (min, max) = bounds.build();
                index.records.push(Some(TaperRecord {
                    kind: TaperRecordKind::Brace {
                        id: id.to_string(),
                        a,
                        b,
                        radius,
                    },
                    min,
                    max,
                }));
                let idx = index.records.len() - 1;
                let (x0, y0, z0) = taper_cell(min.x, min.y, min.z);
                let (x1, y1, z1) = taper_cell(max.x, max.y, max.z);
                for ix in x0..=x1 {
                    for iy in y0..=y1 {
                        for iz in z0..=z1 {
                            index.buckets.entry((ix, iy, iz)).or_default().push(idx);
                        }
                    }
                }
            }
        }
    }
    for (id, stick) in draft.sticks.iter() {
        let mut segs: Vec<TaperedSegment> = Vec::new();
        let mut prev_end = stick.contact_cone.as_ref().map(|c| c.pos);
        for (i, seg) in stick.segments.iter().enumerate() {
            let is_last = i + 1 == stick.segments.len();
            let start = seg.bottom_joint.as_ref().map(|j| j.pos).or(prev_end);
            let end = seg
                .top_joint
                .as_ref()
                .map(|j| j.pos)
                .or_else(|| if is_last { stick.contact_cone.as_ref().map(|c| c.pos) } else { None });
            let (Some(start), Some(end)) = (start, end) else {
                prev_end = seg.top_joint.as_ref().map(|j| j.pos).or(prev_end);
                continue;
            };
            let eff_diameter = if seg.diameter != 0.0 {
                seg.diameter
            } else {
                stick
                    .contact_cone
                    .as_ref()
                    .map(|c| c.profile.body_diameter_mm)
                    .filter(|v| *v != 0.0)
                    .unwrap_or(1.0)
            };
            let radius = 0.08f64.max(eff_diameter * 0.5);
            segs.push(TaperedSegment {
                start,
                end,
                start_radius: radius,
                end_radius: radius,
            });
            prev_end = Some(end);
        }
        if let Some(rec) = build_tapered_record(id, segs) {
            append_taper_record(&mut index, rec);
        }
    }
    index
}

fn query_taper_path_index(
    index: &TaperPathIndex,
    min: Vec3,
    max: Vec3,
) -> Vec<usize> {
    let (x0, y0, z0) = taper_cell(min.x, min.y, min.z);
    let (x1, y1, z1) = taper_cell(max.x, max.y, max.z);
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for ix in x0..=x1 {
        for iy in y0..=y1 {
            for iz in z0..=z1 {
                let Some(list) = index.buckets.get(&(ix, iy, iz)) else {
                    continue;
                };
                for &idx in list {
                    if !seen.insert(idx) {
                        continue;
                    }
                    let Some(r) = index.records[idx].as_ref() else {
                        continue;
                    };
                    if r.max.x < min.x
                        || r.min.x > max.x
                        || r.max.y < min.y
                        || r.min.y > max.y
                        || r.max.z < min.z
                        || r.min.z > max.z
                    {
                        continue;
                    }
                    out.push(idx);
                }
            }
        }
    }
    out
}

fn closest_pair_segments(
    p1: Vec3,
    p2: Vec3,
    p3: Vec3,
    p4: Vec3,
) -> (f64, f64, f64) {
    let d1 = sub(p2, p1);
    let d2 = sub(p4, p3);
    let r = sub(p1, p3);
    let a = len_sq(d1);
    let e = len_sq(d2);
    let f = dot(d2, r);
    let mut s = 0.0;
    let mut t = 0.0;
    if a < 1e-9 {
        if e >= 1e-9 {
            t = clamp01(f / e);
        }
    } else {
        let c = dot(d1, r);
        if e < 1e-9 {
            s = clamp01(-c / a);
        } else {
            let b = dot(d1, d2);
            let denom = a * e - b * b;
            if denom != 0.0 {
                s = clamp01((b * f - c * e) / denom);
            }
            t = (b * s + f) / e;
            if t < 0.0 {
                t = 0.0;
                s = clamp01(-c / a);
            } else if t > 1.0 {
                t = 1.0;
                s = clamp01((b - c) / a);
            }
        }
    }
    let c1 = add(p1, mul(d1, s));
    let c2 = add(p3, mul(d2, t));
    (len_sq(sub(c1, c2)), s, t)
}

#[allow(clippy::too_many_arguments)]
fn frustum_crosses_tapered_obstacle(
    k_start: Vec3,
    k_end: Vec3,
    r1_start: f64,
    r1_end: f64,
    o_start: Vec3,
    o_end: Vec3,
    r2_start: f64,
    r2_end: f64,
) -> bool {
    let max_r1 = r1_start.max(r1_end);
    let max_r2 = r2_start.max(r2_end);
    let bound = max_r1 + max_r2;
    let min_x = k_start.x.min(k_end.x);
    let max_x = k_start.x.max(k_end.x);
    if max_x + bound < o_start.x.min(o_end.x) || min_x - bound > o_start.x.max(o_end.x) {
        return false;
    }
    let min_y = k_start.y.min(k_end.y);
    let max_y = k_start.y.max(k_end.y);
    if max_y + bound < o_start.y.min(o_end.y) || min_y - bound > o_start.y.max(o_end.y) {
        return false;
    }
    let min_z = k_start.z.min(k_end.z);
    let max_z = k_start.z.max(k_end.z);
    if max_z + bound < o_start.z.min(o_end.z) || min_z - bound > o_start.z.max(o_end.z) {
        return false;
    }
    let (dist_sq, closest_s, _) = closest_pair_segments(k_start, k_end, o_start, o_end);
    if dist_sq >= bound * bound {
        return false;
    }
    let min_r1 = r1_start.min(r1_end);
    let min_r2 = r2_start.min(r2_end);
    let inner = min_r1 + min_r2;
    if dist_sq < inner * inner {
        return true;
    }
    let dk = sub(k_end, k_start);
    let od = sub(o_end, o_start);
    let o_len_sq = len_sq(od);
    let dr1 = r1_end - r1_start;
    let dr2 = r2_end - r2_start;
    let gap_at = |u: f64| -> f64 {
        let p = add(k_start, mul(dk, u));
        let v = sub(p, o_start);
        let ht = if o_len_sq > 1e-12 {
            clamp(dot(v, od) / o_len_sq, 0.0, 1.0)
        } else {
            0.0
        };
        let q = sub(add(o_start, mul(od, ht)), p);
        let d = hypot3(q);
        d - (r1_start + dr1 * u + r2_start + dr2 * ht)
    };
    let mut best_u = closest_s;
    let mut best_gap = gap_at(best_u);
    if best_gap < 0.0 {
        return true;
    }
    const STEPS: usize = 8;
    for i in 0..=STEPS {
        let u = i as f64 / STEPS as f64;
        let g = gap_at(u);
        if g < 0.0 {
            return true;
        }
        if g < best_gap {
            best_gap = g;
            best_u = u;
        }
    }
    let mut lo = (best_u - 1.0 / STEPS as f64).max(0.0);
    let mut hi = (best_u + 1.0 / STEPS as f64).min(1.0);
    for _ in 0..6 {
        let m1 = lo + (hi - lo) / 3.0;
        let m2 = hi - (hi - lo) / 3.0;
        let g1 = gap_at(m1);
        let g2 = gap_at(m2);
        if g1 < 0.0 || g2 < 0.0 {
            return true;
        }
        if g1 < g2 {
            hi = m2;
        } else {
            lo = m1;
        }
    }
    gap_at(0.5 * (lo + hi)) < 0.0
}

/// `leafConeCrossesSupports` (`leafConsolidation.ts:2124`) — tapered-frustum
/// clearance check against every other support member in `draft`.
#[allow(clippy::too_many_arguments)]
pub fn leaf_cone_crosses_supports(
    draft: &NativeDraft,
    knot_pos: Vec3,
    tip_pos: Vec3,
    base_radius_mm: f64,
    tip_radius_mm: f64,
    host_id: Option<&str>,
    excluded_obstacle_host_ids: &HashSet<String>,
    exclude_member_id: Option<&str>,
    margin_mm: f64,
) -> bool {
    let r_base = 0.05f64.max(base_radius_mm) + margin_mm;
    let r_tip_cyl = 0.05f64.max(tip_radius_mm) + margin_mm;
    let r_tip_leaf = 0.05f64.max(tip_radius_mm);
    let query_pad = r_base.max(r_tip_cyl);
    let p_min = Vec3::new(
        knot_pos.x.min(tip_pos.x),
        knot_pos.y.min(tip_pos.y),
        knot_pos.z.min(tip_pos.z),
    );
    let p_max = Vec3::new(
        knot_pos.x.max(tip_pos.x),
        knot_pos.y.max(tip_pos.y),
        knot_pos.z.max(tip_pos.z),
    );
    let same_host_segs: &[super::protocol::SegmentEntity] = match host_id {
        Some(hid) => draft
            .trunks
            .get(hid)
            .or_else(|| draft.branches.get(hid))
            .map_or(&[], |h| h.segments.as_slice()),
        None => &[],
    };
    let exclude_own_segs: &[super::protocol::SegmentEntity] = match exclude_member_id {
        Some(eid) => draft
            .branches
            .get(eid)
            .or_else(|| draft.trunks.get(eid))
            .map_or(&[], |h| h.segments.as_slice()),
        None => &[],
    };
    let is_same_host_shaft = |ps: &str| -> bool {
        match host_id {
            Some(hid) => ps == hid || same_host_segs.iter().any(|s| s.id == ps),
            None => false,
        }
    };
    let is_excluded_own_shaft = |ps: &str| -> bool {
        match exclude_member_id {
            Some(eid) => ps == eid || exclude_own_segs.iter().any(|s| s.id == ps),
            None => false,
        }
    };
    let trimmed_start = trim_launch_start(knot_pos, tip_pos);
    let query_min = Vec3::new(
        p_min.x - query_pad,
        p_min.y - query_pad,
        p_min.z - query_pad,
    );
    let query_max = Vec3::new(
        p_max.x + query_pad,
        p_max.y + query_pad,
        p_max.z + query_pad,
    );
    let is_same = |id: &str| host_id.is_some_and(|h| h == id);
    let is_excluded = |id: &str| exclude_member_id.is_some_and(|e| e == id);
    draft.visit_taper_path_index(query_min, query_max, |record| {
        match &record.kind {
            TaperRecordKind::Host { id, segments } => {
                if is_same(id) || is_excluded(id) {
                    return false;
                }
                if excluded_obstacle_host_ids.contains(id) {
                    return false;
                }
                for seg in segments {
                    if frustum_crosses_tapered_obstacle(
                        knot_pos,
                        tip_pos,
                        r_base,
                        r_tip_cyl,
                        seg.start,
                        seg.end,
                        seg.radius,
                        seg.radius,
                    ) {
                        return true;
                    }
                }
                false
            }
                TaperRecordKind::Branch {
                    id,
                    parent_shaft_id,
                    segments,
                } => {
                    if is_same(id) || is_excluded(id) {
                        return false;
                    }
                    if excluded_obstacle_host_ids.contains(id) {
                        return false;
                    }
                    if let Some(ps) = parent_shaft_id {
                        if excluded_obstacle_host_ids.contains(ps)
                            || is_excluded_own_shaft(ps)
                        {
                            return false;
                        }
                    }
                    let same_host = parent_shaft_id
                        .as_deref()
                        .is_some_and(&is_same_host_shaft);
                    for (seg_idx, seg) in segments.iter().enumerate() {
                        if same_host {
                            if seg.is_cone {
                                continue;
                            }
                            let seg_start = if seg_idx == 0 {
                                trim_launch_start(seg.start, seg.end)
                            } else {
                                seg.start
                            };
                            let path_r = base_radius_mm.max(tip_radius_mm).min(0.18);
                            if frustum_crosses_tapered_obstacle(
                                trimmed_start, tip_pos, path_r, path_r, seg_start, seg.end,
                                0.18, 0.18,
                            ) {
                                return true;
                            }
                        } else if frustum_crosses_tapered_obstacle(
                            knot_pos,
                            tip_pos,
                            r_base,
                            if seg.is_cone { r_tip_leaf } else { r_tip_cyl },
                            seg.start,
                            seg.end,
                            seg.start_radius,
                            seg.end_radius,
                        ) {
                            return true;
                        }
                    }
                    false
                }
                TaperRecordKind::Leaf {
                    id,
                    parent_shaft_id,
                    parent_knot_pos,
                    tip,
                    base_radius_mm: rec_base,
                    tip_radius_mm: rec_tip,
                } => {
                    if is_excluded(id) {
                        return false;
                    }
                    let p_shaft = parent_shaft_id.as_deref().unwrap_or("");
                    if excluded_obstacle_host_ids.contains(p_shaft)
                        || is_excluded_own_shaft(p_shaft)
                    {
                        return false;
                    }
                    let same_host = parent_shaft_id
                        .as_deref()
                        .is_some_and(&is_same_host_shaft);
                    if same_host {
                        let sib_start = trim_launch_start(*parent_knot_pos, *tip);
                        let path_r = base_radius_mm.max(tip_radius_mm).min(0.18);
                        if frustum_crosses_tapered_obstacle(
                            trimmed_start, tip_pos, path_r, path_r, sib_start, *tip, 0.18, 0.18,
                        ) {
                            return true;
                        }
                    } else if frustum_crosses_tapered_obstacle(
                        knot_pos,
                        tip_pos,
                        r_base,
                        r_tip_leaf,
                        *parent_knot_pos,
                        *tip,
                        *rec_base,
                        *rec_tip,
                    ) {
                        return true;
                    }
                    false
                }
                TaperRecordKind::Brace { id, a, b, radius } => {
                    if is_excluded(id) {
                        return false;
                    }
                    frustum_crosses_tapered_obstacle(
                        knot_pos, tip_pos, r_base, r_tip_cyl, *a, *b, *radius, *radius,
                    )
                }
                TaperRecordKind::Tapered { id, segments } => {
                    if is_excluded(id) {
                        return false;
                    }
                    for seg in segments {
                        if frustum_crosses_tapered_obstacle(
                            knot_pos,
                            tip_pos,
                            r_base,
                            r_tip_cyl,
                            seg.start,
                            seg.end,
                            seg.start_radius,
                            seg.end_radius,
                        ) {
                            return true;
                        }
                    }
                    false
                }
            }
    })
}

// ---------------------------------------------------------------------------
// Structural span / angle gates (`treeSynthesis.ts`, `smartPlacementSearchUtils.ts`)
// ---------------------------------------------------------------------------

const GREEN_RESIN_MODULUS_MPA: f64 = 850.0;
const MEMBER_LEAN_DESIGN_LOAD_N: f64 = 0.15;
const MAX_TIP_DEFLECTION_MM: f64 = 0.14;
const BUCKLING_DESIGN_LOAD_N: f64 = 2.5;
const EULER_EFFECTIVE_LENGTH_FACTOR: f64 = 1.1;
const MAX_UNBRACED_BRANCH_CEILING_MM: f64 = 14.5;

/// `maxEulerBucklingSpanMm` (`treeSynthesis.ts:67`).
pub fn max_euler_buckling_span_mm(shaft_diameter_mm: f64) -> f64 {
    let d = 0.4f64.max(shaft_diameter_mm);
    let coeff = ((PI.powi(3) * GREEN_RESIN_MODULUS_MPA) / (64.0 * BUCKLING_DESIGN_LOAD_N)).sqrt()
        / EULER_EFFECTIVE_LENGTH_FACTOR;
    MAX_UNBRACED_BRANCH_CEILING_MM.min(d * d * coeff)
}

/// `maxStableAngleForSpanDeg` (`treeSynthesis.ts:94`).
pub fn max_stable_angle_for_span_deg(
    span_mm: f64,
    base_max_angle_deg: f64,
    shaft_diameter_mm: f64,
) -> f64 {
    let l = 0.5f64.max(span_mm);
    let d = 0.4f64.max(shaft_diameter_mm);
    let sin_max = (12.0 * PI * GREEN_RESIN_MODULUS_MPA * MAX_TIP_DEFLECTION_MM * d.powi(4))
        / (64.0 * MEMBER_LEAN_DESIGN_LOAD_N * l.powi(3));
    if sin_max >= 1.0 {
        return base_max_angle_deg;
    }
    let beam_angle_deg = (0.0f64.max(sin_max).asin() * 180.0) / PI;
    base_max_angle_deg.min(beam_angle_deg)
}

/// `memberDepartureAngleFromVerticalDeg` (`smartPlacementSearchUtils.ts:82`).
pub fn member_departure_angle_from_vertical_deg(knot_pos: Vec3, first_joint_pos: Vec3) -> f64 {
    let lateral = (knot_pos.x - first_joint_pos.x).hypot(knot_pos.y - first_joint_pos.y);
    ((lateral.atan2(first_joint_pos.z - knot_pos.z)) * 180.0) / PI
}

/// `isSupportBlockedContactPoint` (`supportBlockers.ts:235`).
pub fn is_support_blocked_contact_point(
    geom: &PreparedGeometry,
    settings: &SessionSettings,
    pos: Vec3,
    known_face_index: Option<u32>,
) -> bool {
    if !settings.has_blocked_triangles() {
        return false;
    }
    if let Some(face_index) = known_face_index {
        return settings.is_blocked_triangle(face_index);
    }
    let origin = Vec3::new(pos.x, pos.y, pos.z - 2.0);
    let dir = Vec3::new(0.0, 0.0, 1.0);
    let hits = ray_all_hits(geom, origin, dir);
    for hit in hits {
        return settings.is_blocked_triangle(hit.face);
    }
    false
}

/// `contactConeCollides` (`autoPlace.ts:1094`).
pub fn contact_cone_collides(
    geom: &PreparedGeometry,
    knot_pos: Vec3,
    cone: &ContactConeEntity,
) -> bool {
    let has_profile = cone.profile.profile_type.is_some()
        || cone.profile.contact_diameter_mm != 0.0
        || cone.profile.body_diameter_mm != 0.0
        || cone.profile.length_mm != 0.0;
    if has_profile {
        if let Some(clear) = is_contact_cone_frustum_clear_on_mesh(geom, cone, Some(knot_pos)) {
            return !clear;
        }
    }
    let d = sub(cone.pos, knot_pos);
    let total_dist = len_sq(d).sqrt();
    let max_hit_dist = total_dist - 0.5;
    if total_dist < 0.01 || max_hit_dist <= 0.0 {
        return false;
    }
    let inv_total = 1.0 / total_dist;
    let dir = Vec3::new(d.x * inv_total, d.y * inv_total, d.z * inv_total);
    if geom.grid.is_some() {
        const CLEARANCE: f64 = 0.25 + 1e-4;
        let mut t = 0.0;
        let mut steps = 0;
        while steps < 32 {
            let lb = native_unsigned_distance_lower_bound(
                geom,
                Vec3::new(
                    knot_pos.x + dir.x * t,
                    knot_pos.y + dir.y * t,
                    knot_pos.z + dir.z * t,
                ),
            );
            if !(lb > CLEARANCE) {
                break;
            }
            let step = lb - CLEARANCE;
            if t + step >= max_hit_dist {
                return false;
            }
            t += step;
            steps += 1;
        }
    }
    let n = cone.surface_normal.unwrap_or(cone.normal);
    let perp = Vec3::new(
        dir.y * n.z - dir.z * n.y,
        dir.z * n.x - dir.x * n.z,
        dir.x * n.y - dir.y * n.x,
    );
    let perp_len = len_sq(perp).sqrt();
    const OFFSETS: [f64; 3] = [0.0, 0.25, -0.25];
    let offset_count = if perp_len > 0.001 { 3 } else { 1 };
    for &off in &OFFSETS[..offset_count] {
        let origin = if perp_len > 0.001 {
            Vec3::new(
                knot_pos.x + (perp.x / perp_len) * off,
                knot_pos.y + (perp.y / perp_len) * off,
                knot_pos.z + (perp.z / perp_len) * off,
            )
        } else {
            knot_pos
        };
        if ray_any_hit(geom, origin, dir, 0.0, max_hit_dist) {
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{get_or_prepare, get_query_geometry, ClearanceRequest};
    use crate::placement_session::draft::NativeDraft;
    use crate::placement_session::protocol::{
        DraftSnapshotDto, HostsSnapshotDto, JointEntity, KnotEntity, RootEntity, SegmentEntity,
    };

    fn push_box(
        out: &mut Vec<f32>,
        min_x: f32,
        max_x: f32,
        min_y: f32,
        max_y: f32,
        min_z: f32,
        max_z: f32,
    ) {
        let corners = [
            [min_x, min_y, min_z],
            [max_x, min_y, min_z],
            [max_x, max_y, min_z],
            [min_x, max_y, min_z],
            [min_x, min_y, max_z],
            [max_x, min_y, max_z],
            [max_x, max_y, max_z],
            [min_x, max_y, max_z],
        ];
        let faces = [
            [0, 3, 2],
            [0, 2, 1],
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
        for [a, b, c] in faces {
            out.extend_from_slice(&corners[a]);
            out.extend_from_slice(&corners[b]);
            out.extend_from_slice(&corners[c]);
        }
    }

    fn prepare_box(key: &str, z0: f32, z1: f32) -> std::sync::Arc<PreparedGeometry> {
        let mut soup = Vec::new();
        push_box(&mut soup, -5.0, 5.0, -5.0, 5.0, z0, z1);
        get_or_prepare(
            key,
            "geometry-test-mesh",
            &soup,
            0.5,
            2,
            200_000,
            1.0,
            &[] as &[ClearanceRequest],
        );
        get_query_geometry(key).expect("prepared geometry")
    }

    fn disk_profile() -> SupportTipProfile {
        SupportTipProfile {
            profile_type: Some("disk".to_string()),
            contact_diameter_mm: 0.28,
            max_contact_diameter_mm: None,
            max_body_diameter_mm: None,
            max_safe_penetration_mm: None,
            body_diameter_mm: 1.0,
            length_mm: 2.5,
            penetration_mm: 0.05,
            disk_thickness_mm: Some(0.1),
            max_standoff_mm: Some(0.35),
            standoff_angle_threshold: Some(PI / 4.0),
            sphere_radius_ratio: None,
        }
    }

    fn cone_at(pos: Vec3, normal: Vec3, surface_normal: Option<Vec3>) -> ContactConeEntity {
        ContactConeEntity {
            id: None,
            pos,
            normal,
            surface_normal,
            cap_anchor: None,
            disk_length_override: None,
            placement_surface: None,
            profile: disk_profile(),
            socket_joint_id: None,
        }
    }

    fn crossing_draft() -> NativeDraft {
        let snapshot = DraftSnapshotDto {
            roots: vec![RootEntity {
                id: "root1".to_string(),
                pos: Vec3::new(0.0, 0.0, 0.0),
                disk_height: 0.4,
                cone_height: 1.2,
                ..Default::default()
            }],
            knots: vec![KnotEntity {
                id: "k1".to_string(),
                parent_shaft_id: "trunk1".to_string(),
                t: Some(0.5),
                pos: Vec3::new(0.0, 0.0, 10.0),
                diameter: None,
            }],
            hosts: HostsSnapshotDto {
                trunk: vec![HostEntity {
                    id: "trunk1".to_string(),
                    model_id: Some("m".to_string()),
                    generated_by: Some("autoSupport".to_string()),
                    root_id: Some("root1".to_string()),
                    segments: vec![SegmentEntity {
                        id: "s1".to_string(),
                        diameter: 1.0,
                        bottom_joint: Some(JointEntity {
                            id: "j0".to_string(),
                            pos: Vec3::new(0.0, 0.0, 0.0),
                            diameter: 1.0,
                        }),
                        top_joint: Some(JointEntity {
                            id: "j1".to_string(),
                            pos: Vec3::new(0.0, 0.0, 10.0),
                            diameter: 1.0,
                        }),
                        ..Default::default()
                    }],
                    ..Default::default()
                }],
                ..Default::default()
            },
            ..Default::default()
        };
        NativeDraft::from_snapshot(&snapshot)
    }

    #[test]
    fn segment_distance_and_path_intersection() {
        let a = Vec3::new(0.0, 0.0, 0.0);
        let b = Vec3::new(10.0, 0.0, 0.0);
        let c = Vec3::new(5.0, 2.0, 0.0);
        let d = Vec3::new(5.0, 4.0, 0.0);
        assert!((segment_distance_sq(a, b, c, d) - 4.0).abs() < 1e-12);
        let p_min = Vec3::new(0.0, 0.0, 0.0);
        let p_max = Vec3::new(10.0, 0.0, 0.0);
        assert!(path_intersects_segment(
            p_min,
            p_max,
            a,
            b,
            0.2,
            Vec3::new(5.0, 0.3, -5.0),
            Vec3::new(5.0, 0.3, 5.0),
            0.2
        ));
        assert!(!path_intersects_segment(
            p_min,
            p_max,
            a,
            b,
            0.05,
            Vec3::new(5.0, 2.0, -5.0),
            Vec3::new(5.0, 2.0, 5.0),
            0.05
        ));
    }

    #[test]
    fn leaf_cone_crossing_basic() {
        let draft = crossing_draft();
        let excluded = HashSet::new();
        assert!(leaf_cone_crosses_supports(
            &draft,
            Vec3::new(-1.0, 0.0, 5.0),
            Vec3::new(1.0, 0.0, 5.0),
            0.2,
            0.2,
            None,
            &excluded,
            None,
            0.05,
        ));
        assert!(!leaf_cone_crosses_supports(
            &draft,
            Vec3::new(-1.0, 3.0, 20.0),
            Vec3::new(1.0, 3.0, 20.0),
            0.2,
            0.2,
            None,
            &excluded,
            None,
            0.05,
        ));
        assert!(!leaf_path_crosses_supports(
            &draft,
            Vec3::new(-1.0, 3.0, 20.0),
            Vec3::new(1.0, 3.0, 20.0),
            0.2,
            None,
            &excluded,
            None,
        ));
    }

    #[test]
    fn contact_cone_collides_clear_and_blocked() {
        let geom = prepare_box("geom-cone-collide", 10.0, 15.0);
        let clear_cone = cone_at(
            Vec3::new(0.0, 0.0, 10.0),
            Vec3::new(0.0, 0.0, -1.0),
            Some(Vec3::new(0.0, 0.0, -1.0)),
        );
        assert!(!contact_cone_collides(&geom, Vec3::new(0.0, 0.0, 5.0), &clear_cone));
        let blocked_cone = cone_at(
            Vec3::new(0.0, 0.0, 10.0),
            Vec3::new(0.0, 0.0, 1.0),
            Some(Vec3::new(0.0, 0.0, 1.0)),
        );
        assert!(contact_cone_collides(&geom, Vec3::new(0.0, 0.0, 20.0), &blocked_cone));
    }

    #[test]
    fn shaft_blocked_clear_and_blocked() {
        let geom = prepare_box("geom-shaft-blocked", 10.0, 15.0);
        assert!(!is_shaft_blocked(
            &geom,
            Vec3::new(0.0, 0.0, 0.0),
            Vec3::new(0.0, 0.0, 8.0),
            0.5
        ));
        assert!(is_shaft_blocked(
            &geom,
            Vec3::new(0.0, 0.0, 0.0),
            Vec3::new(0.0, 0.0, 20.0),
            0.5
        ));
        assert!(is_shaft_blocked(
            &geom,
            Vec3::new(0.0, 0.0, 12.5),
            Vec3::new(0.0, 0.0, 13.5),
            0.1
        ));
    }

    #[test]
    fn support_blocked_contact_point_uses_face_set() {
        let geom = prepare_box("geom-blocked-point", 0.0, 2.0);
        let mut settings = SessionSettings::default();
        assert!(!is_support_blocked_contact_point(
            &geom,
            &settings,
            Vec3::new(0.0, 0.0, 0.0),
            None
        ));
        settings.blocked_triangle_indices = vec![0, 1];
        assert!(is_support_blocked_contact_point(
            &geom,
            &settings,
            Vec3::new(0.0, 0.0, 0.0),
            None
        ));
        assert!(!is_support_blocked_contact_point(
            &geom,
            &settings,
            Vec3::new(0.0, 0.0, 0.0),
            Some(2)
        ));
        assert!(is_support_blocked_contact_point(
            &geom,
            &settings,
            Vec3::new(0.0, 0.0, 0.0),
            Some(1)
        ));
    }

    #[test]
    fn normal_synthesis_raw_and_bisector_on_flat_box() {
        let geom = prepare_box("geom-normal-synth", 10.0, 15.0);
        let settings = SessionSettings::default();
        let tip = Vec3::new(0.0, 0.0, 9.9);
        let raw = resolve_surface_normal(&geom, &settings, tip, "raw", 0.14, false, 0.0, false);
        assert!(raw.hit);
        assert!((raw.normal.z + 1.0).abs() < 1e-9);
        assert_eq!(raw.synthesis_regime.as_deref(), Some("raw"));
        let bis = resolve_surface_normal(
            &geom, &settings, tip, "bisector", 0.14, false, 0.0, false,
        );
        assert!(bis.hit);
        assert!(bis.normal.z < -0.999, "expected -Z normal, got {:?}", bis.normal);
        assert_eq!(bis.synthesis_regime.as_deref(), Some("flat"));
        let with_cap = resolve_surface_normal(
            &geom, &settings, tip, "bisector", 0.14, true, 10.0, false,
        );
        assert!(with_cap.hit);
        assert!(with_cap.cap_anchor.is_some());
    }

    #[test]
    fn orbit_cap_anchor_toward_knot() {
        let cap = LeafCapAnchorDto {
            n_mean: Vec3::new(0.0, 0.0, -1.0),
            base_normal: Vec3::new(0.0, 0.0, -1.0),
            theta_spread_rad: 0.0,
            rim_slack_rad: 0.0,
            theta_cap_rad: PI / 4.0,
            cone_angle_limit_rad: PI / 4.0,
            is_concave: false,
            downward_tri_count: 1,
            tip_pos: Vec3::new(0.0, 0.0, 10.0),
        };
        let out = orbit_leaf_cap_anchor_toward_knot(
            Vec3::new(0.0, 0.0, 10.0),
            Vec3::new(10.0, 0.0, 0.0),
            &cap,
            PI / 4.0,
        );
        assert!((len(out) - 1.0).abs() < 1e-9);
        assert!(out.x > 0.5, "expected orbit toward knot, got {:?}", out);
        assert!(out.y.abs() < 1e-9);
        assert!(out.z < -0.5);
        assert!(out.z <= DOWNWARD_NZ_LIMIT + 1e-9);
    }

    #[test]
    fn disk_thickness_and_socket_position() {
        let profile = disk_profile();
        let thickness = calculate_disk_thickness(
            Vec3::new(0.0, 0.0, -1.0),
            Vec3::new(0.0, 0.0, -1.0),
            &profile,
        );
        assert!((thickness - 0.14).abs() < 1e-12);
        let side_thickness = calculate_disk_thickness(
            Vec3::new(0.0, 0.0, -1.0),
            Vec3::new(1.0, 0.0, 0.0),
            &profile,
        );
        assert!((side_thickness - 0.35).abs() < 1e-12);
        let mut cone = cone_at(
            Vec3::new(0.0, 0.0, 10.0),
            Vec3::new(0.0, 0.0, -1.0),
            Some(Vec3::new(0.0, 0.0, -1.0)),
        );
        let socket = get_final_socket_position(&cone);
        assert!((socket.z - 7.36).abs() < 1e-9, "socket {:?}", socket);
        cone.disk_length_override = Some(0.5);
        let socket2 = get_final_socket_position(&cone);
        assert!((socket2.z - 7.0).abs() < 1e-9);
        assert!(sock_eq(socket.x, 0.0) && sock_eq(socket.y, 0.0));
    }

    fn sock_eq(a: f64, b: f64) -> bool {
        (a - b).abs() < 1e-9
    }

    #[test]
    fn structural_span_and_angle_checks() {
        let d1 = max_euler_buckling_span_mm(1.0);
        let coeff = ((PI.powi(3) * 850.0) / (64.0 * 2.5)).sqrt() / 1.1;
        assert!((d1 - coeff.min(14.5)).abs() < 1e-12);
        assert!((d1 - 11.667).abs() < 0.01, "buckling span {d1}");
        assert!((max_euler_buckling_span_mm(1.2) - 14.5).abs() < 1e-12);
        let d08 = max_euler_buckling_span_mm(0.8);
        assert!((d08 - 0.64 * coeff).abs() < 1e-12);
        assert_eq!(max_stable_angle_for_span_deg(5.0, 45.0, 1.0), 45.0);
        let long = max_stable_angle_for_span_deg(20.0, 45.0, 1.0);
        assert!(long > 3.0 && long < 4.0, "long angle {long}");
        let angle = member_departure_angle_from_vertical_deg(
            Vec3::new(0.0, 0.0, 0.0),
            Vec3::new(1.0, 0.0, 1.0),
        );
        assert!((angle - 45.0).abs() < 1e-9);
    }

    #[test]
    fn branch_cone_placement_on_underside_is_clear() {
        let geom = prepare_box("geom-branch-cone", 10.0, 15.0);
        let settings = SessionSettings::default();
        let placement = resolve_branch_cone_placement(
            &geom,
            &settings,
            Vec3::new(0.0, 0.0, 10.0),
            Vec3::new(0.0, 0.0, -1.0),
            1.0,
            None,
            None,
            None,
            None,
            false,
            None,
        );
        assert!(!placement.blocked);
        assert!(placement.cone.pos.z == 10.0);
        assert!(placement.socket_pos.z < 10.0);
    }
}

// __GEOMETRY_TESTS__
