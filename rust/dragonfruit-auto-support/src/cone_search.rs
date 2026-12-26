//! Native branch contact-cone placement solver for auto-support.
//!
//! Mirrors `findBestBranchConePlacement` / `recomputeContactConeWithStatus` /
//! `isConePlacementClear` against the world-space mesh and SDF grid already
//! held by `PreparedGeometry`. Only `!edge_safeguards` requests use this path;
//! manual edge-safeguard placement falls back to the JS solver.

use std::f64::consts::PI;

use dragonfruit_mesh_core::bvh::closest_point_on_triangle;
use dragonfruit_mesh_core::mesh::Vec3;
use rayon::prelude::*;

use crate::{get_query_geometry, PreparedGeometry};

pub const BRANCH_CONE_MAGIC: u32 = 0x4342_5341; // "ASBC" little-endian
pub const BRANCH_CONE_BATCH_MAGIC: u32 = 0x4242_5341; // "ASBB" little-endian
const RESPONSE_HEADER_BYTES: usize = 8;

const BRANCH_SOCKET_POLAR_DEG: [f64; 4] = [0.0, 10.0, 20.0, 30.0];
const BRANCH_SOCKET_AZIMUTH_DEG: [f64; 12] = [
    0.0, 25.0, -25.0, 50.0, -50.0, 85.0, -85.0, 120.0, -120.0, 155.0, -155.0, 180.0,
];
const BRANCH_SOCKET_STRETCH_FACTORS: [f64; 4] = [1.0, 1.05, 1.12, 1.2];
const MAX_PREFERRED_CONE_LEAN_FROM_VERTICAL_DEG: f64 = 75.0;

const CONTACT_CONE_COLLISION_SAFETY_MM: f64 = 0.05;
const CONTACT_CONE_TIP_IGNORE_MM: f64 = 0.25;
const CONE_TIP_SDF_MARGIN_MM: f64 = 0.15;
const CONTACT_CONE_COLLISION_SAMPLE_STEP_MM: f64 = 0.2;
const TIP_WINDOW_SAMPLE_STEP_MM: f64 = 0.025;

#[derive(Clone, Copy, Debug)]
struct DVec3 {
    x: f64,
    y: f64,
    z: f64,
}

impl DVec3 {
    #[inline]
    fn new(x: f64, y: f64, z: f64) -> Self {
        Self { x, y, z }
    }

    #[inline]
    fn add(self, other: Self) -> Self {
        Self::new(self.x + other.x, self.y + other.y, self.z + other.z)
    }

    #[inline]
    fn sub(self, other: Self) -> Self {
        Self::new(self.x - other.x, self.y - other.y, self.z - other.z)
    }

    #[inline]
    fn scale(self, s: f64) -> Self {
        Self::new(self.x * s, self.y * s, self.z * s)
    }

    #[inline]
    fn dot(self, other: Self) -> f64 {
        self.x * other.x + self.y * other.y + self.z * other.z
    }

    #[inline]
    fn cross(self, other: Self) -> Self {
        Self::new(
            self.y * other.z - self.z * other.y,
            self.z * other.x - self.x * other.z,
            self.x * other.y - self.y * other.x,
        )
    }

    #[inline]
    fn len_sq(self) -> f64 {
        self.dot(self)
    }

    #[inline]
    fn len(self) -> f64 {
        self.len_sq().sqrt()
    }

    #[inline]
    fn distance_to(self, other: Self) -> f64 {
        self.sub(other).len()
    }
}

#[inline]
fn normalize_or_fallback(v: DVec3, fallback: DVec3) -> DVec3 {
    if v.len_sq() < 1e-6 {
        let f_len = fallback.len();
        if f_len > 0.0 {
            fallback.scale(1.0 / f_len)
        } else {
            DVec3::new(0.0, 0.0, 1.0)
        }
    } else {
        v.scale(1.0 / v.len())
    }
}

#[inline]
fn normalize_cone_axis(v: DVec3) -> DVec3 {
    if v.len_sq() < 1e-10 {
        DVec3::new(0.0, 0.0, -1.0)
    } else {
        v.scale(1.0 / v.len())
    }
}

#[derive(Clone, Copy, Debug)]
pub struct BranchConeQuery {
    pub tip_pos: [f64; 3],
    pub tip_normal: [f64; 3],
    pub effective_cone_axis: [f64; 3],
    pub contact_diameter_mm: f64,
    pub body_diameter_mm: f64,
    pub length_mm: f64,
    pub disk_thickness_mm: f64,
    pub max_standoff_mm: f64,
    pub standoff_angle_threshold: f64,
    pub manual: bool,
    pub is_disk: bool,
}

#[derive(Clone, Copy, Debug)]
pub struct BranchConeOutput {
    pub pos: [f64; 3],
    pub normal: [f64; 3],
    pub surface_normal: [f64; 3],
    pub socket_pos: [f64; 3],
    pub length_mm: f64,
    pub disk_length_override: Option<f64>,
    pub rerouted: bool,
    pub blocked: bool,
}

#[derive(Clone, Copy, Debug)]
struct SolvedCone {
    pos: DVec3,
    normal: DVec3,
    surface_normal: DVec3,
    cone_start: DVec3,
    socket_pos: DVec3,
    length_mm: f64,
    disk_length_override: Option<f64>,
    exact_cone_blocked: Option<bool>,
}

fn calculate_disk_thickness(surface_normal: DVec3, cone_axis: DVec3, q: &BranchConeQuery) -> f64 {
    let min_thickness = f64::max(q.disk_thickness_mm, q.contact_diameter_mm.max(0.0) * 0.5);
    let max_standoff = if (q.max_standoff_mm - 1.5).abs() == 0.0 {
        0.35
    } else {
        q.max_standoff_mm
    };
    let max_thickness = f64::max(min_thickness, max_standoff);
    let n_len_sq = surface_normal.len_sq();
    let a_len_sq = cone_axis.len_sq();
    if n_len_sq < 1e-8 || a_len_sq < 1e-8 {
        return min_thickness;
    }
    let inv_mag = 1.0 / (n_len_sq * a_len_sq).sqrt();
    let dot = (surface_normal.dot(cone_axis) * inv_mag).clamp(-1.0, 1.0);
    let angle = dot.acos();
    if angle <= q.standoff_angle_threshold {
        return min_thickness;
    }
    let max_angle = PI * 0.5 * 0.9;
    let effective_angle = angle.min(max_angle);
    let denom = f64::max(1e-8, max_angle - q.standoff_angle_threshold);
    let t = ((effective_angle - q.standoff_angle_threshold) / denom).clamp(0.0, 1.0);
    min_thickness + t * (max_thickness - min_thickness)
}

#[inline]
fn contact_cone_tip_ignore_mm(start_radius: f64) -> f64 {
    f64::max(
        CONTACT_CONE_TIP_IGNORE_MM,
        start_radius + CONTACT_CONE_COLLISION_SAFETY_MM + CONE_TIP_SDF_MARGIN_MM,
    )
}

#[inline]
fn js_round(value: f64) -> i64 {
    (value + 0.5).floor() as i64
}

#[inline]
fn grid_cell_distance(
    geom: &PreparedGeometry,
    px: f64,
    py: f64,
    pz: f64,
) -> Option<(f64, f64, f64)> {
    let grid = geom.grid.as_ref()?;
    let cs = grid.cell_size_mm as f64;
    if cs <= 0.0 || cs.is_nan() {
        return None;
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
        return None;
    }
    let d_grid = grid.values[(iz as usize * grid.ny + iy as usize) * grid.nx + ix as usize] as f64;
    let dx = px - qx as f64 * cs;
    let dy = py - qy as f64 * cs;
    let dz = pz - qz as f64 * cs;
    let g = (dx * dx + dy * dy + dz * dz).sqrt();
    Some((d_grid, g, cs))
}

#[inline]
fn exact_signed_distance(
    geom: &PreparedGeometry,
    px: f64,
    py: f64,
    pz: f64,
    max_distance: f64,
) -> f64 {
    let q = Vec3::new(px as f32, py as f32, pz as f32);
    let hit = if max_distance.is_finite() {
        geom.bvh
            .nearest_triangle_within(&geom.mesh, q, max_distance as f32)
    } else {
        geom.bvh.nearest_triangle(&geom.mesh, q)
    };
    let Some((distance_sq, face)) = hit else {
        return f64::INFINITY;
    };
    let mut dist = (distance_sq as f64).sqrt();
    if max_distance.is_finite() && dist > max_distance {
        return f64::INFINITY;
    }
    if dist > 1e-6 {
        let [a, b, c] = geom.mesh.tri_positions(face);
        let closest = closest_point_on_triangle(q, a, b, c);
        let normal = b.sub(a).cross(c.sub(a));
        let delta = q.sub(closest);
        if (delta.dot(normal) * geom.determinant_sign) < 0.0 {
            dist = -dist;
        }
    }
    dist
}

fn is_contact_cone_blocked(
    geom: &PreparedGeometry,
    start: DVec3,
    end: DVec3,
    start_radius: f64,
    end_radius: f64,
) -> bool {
    let delta = end.sub(start);
    let length = delta.len();
    if length <= 1e-6 {
        return false;
    }
    let cs = geom.cell_size_mm as f64;
    let min_step = (cs * 0.8).clamp(0.1, CONTACT_CONE_COLLISION_SAMPLE_STEP_MM);
    let tip_ignore = contact_cone_tip_ignore_mm(start_radius);
    let start_t = f64::min(1.0, tip_ignore / length);
    let max_radius = end_radius + CONTACT_CONE_COLLISION_SAFETY_MM;
    let can_use_tight_bound = geom.grid.is_some() && geom.determinant_sign > 0.0;

    let mut t = start_t;
    loop {
        let radius =
            start_radius + (end_radius - start_radius) * t + CONTACT_CONE_COLLISION_SAFETY_MM;
        let px = start.x + delta.x * t;
        let py = start.y + delta.y * t;
        let pz = start.z + delta.z * t;

        if let Some((d_grid, g, _)) = grid_cell_distance(geom, px, py, pz) {
            if d_grid - g >= radius {
                if t >= 1.0 {
                    break;
                }
                let advance_mm = f64::max((d_grid - g) - max_radius, min_step);
                t = f64::min(1.0, t + advance_mm / length);
                continue;
            }
            if d_grid + g < radius {
                return true;
            }
            let bound = if can_use_tight_bound {
                f64::max(max_radius + 0.25, g - d_grid) + 1e-4
            } else {
                f64::INFINITY
            };
            let distance = exact_signed_distance(geom, px, py, pz, bound);
            if distance < radius {
                return true;
            }
            if t >= 1.0 {
                break;
            }
            let advance_mm = f64::max(distance - max_radius, min_step);
            t = f64::min(1.0, t + advance_mm / length);
        } else {
            let distance = exact_signed_distance(geom, px, py, pz, f64::INFINITY);
            if distance < radius {
                return true;
            }
            if t >= 1.0 {
                break;
            }
            let advance_mm = f64::max(distance - max_radius, min_step);
            t = f64::min(1.0, t + advance_mm / length);
        }
    }
    false
}

fn is_tip_window_axis_clear(
    geom: &PreparedGeometry,
    start: DVec3,
    end: DVec3,
    start_radius: f64,
    min_clear: f64,
) -> bool {
    let delta = end.sub(start);
    let length = delta.len();
    if length <= 1e-6 {
        return true;
    }
    let window_len = f64::min(length, contact_cone_tip_ignore_mm(start_radius));
    let req_clear = f64::max(0.0, min_clear) + 1e-4;
    let can_use_tight_bound = geom.grid.is_some() && geom.determinant_sign > 0.0;

    let mut s = 0.0;
    loop {
        let t = s / length;
        let px = start.x + delta.x * t;
        let py = start.y + delta.y * t;
        let pz = start.z + delta.z * t;
        let advance_mm;
        if let Some((d_grid, g, _)) = grid_cell_distance(geom, px, py, pz) {
            if d_grid - g >= req_clear {
                if s >= window_len {
                    break;
                }
                advance_mm = f64::max(TIP_WINDOW_SAMPLE_STEP_MM, (d_grid - g) - min_clear);
                s = f64::min(window_len, s + advance_mm);
                continue;
            }
            if d_grid + g <= min_clear {
                return false;
            }
            let bound = if can_use_tight_bound {
                f64::max(req_clear, g - d_grid) + 1e-4
            } else {
                f64::INFINITY
            };
            let d = exact_signed_distance(geom, px, py, pz, bound);
            if d <= min_clear {
                return false;
            }
            if s >= window_len {
                break;
            }
            advance_mm = f64::max(TIP_WINDOW_SAMPLE_STEP_MM, d - min_clear);
        } else {
            let d = exact_signed_distance(geom, px, py, pz, f64::INFINITY);
            if d <= min_clear {
                return false;
            }
            if s >= window_len {
                break;
            }
            advance_mm = f64::max(TIP_WINDOW_SAMPLE_STEP_MM, d - min_clear);
        }
        s = f64::min(window_len, s + advance_mm);
    }
    true
}

fn calculate_safe_cone_offset(
    geom: &PreparedGeometry,
    tip_pos: DVec3,
    normal: DVec3,
    socket_target: DVec3,
    min_offset: f64,
    max_offset: f64,
    radii: (f64, f64),
) -> (f64, bool) {
    let (start_radius, end_radius) = radii;
    let step = 0.05;
    let test_offset = |offset: f64| -> bool {
        let start = tip_pos.add(normal.scale(offset));
        is_contact_cone_blocked(geom, start, socket_target, start_radius, end_radius)
    };
    if !test_offset(min_offset) {
        return (min_offset, false);
    }
    let mut prev_blocked = min_offset;
    let mut t = min_offset + step;
    while prev_blocked < max_offset - 1e-6 {
        let clamped = t.min(max_offset);
        if !test_offset(clamped) {
            let mut low = prev_blocked;
            let mut high = clamped;
            for _ in 0..6 {
                let mid = (low + high) * 0.5;
                if test_offset(mid) {
                    low = mid;
                } else {
                    high = mid;
                }
            }
            return (high, false);
        }
        prev_blocked = clamped;
        if clamped >= max_offset - 1e-9 {
            break;
        }
        t += step;
    }
    (max_offset, true)
}

fn recompute_contact_cone(
    geom: &PreparedGeometry,
    tip_pos: DVec3,
    tip_normal: DVec3,
    effective_cone_axis: DVec3,
    q: &BranchConeQuery,
    socket_target: DVec3,
) -> SolvedCone {
    let n = normalize_or_fallback(tip_normal, DVec3::new(0.0, 0.0, 1.0));
    let mut raw_a = socket_target.sub(tip_pos);
    if raw_a.len_sq() < 1e-6 {
        raw_a = effective_cone_axis;
    }
    if raw_a.len_sq() < 1e-6 {
        raw_a = n;
    }
    let a = raw_a.scale(1.0 / raw_a.len());

    let mut u = a;
    let mut uncollided_thickness = 0.0;
    if q.is_disk {
        let axis_for_offset = |offset: f64| -> DVec3 {
            let t = socket_target.sub(tip_pos.add(n.scale(offset)));
            if t.len_sq() < 1e-6 {
                a
            } else {
                t.scale(1.0 / t.len())
            }
        };
        let mut converged = false;
        for i in 0..32 {
            let next_t = calculate_disk_thickness(n, u, q);
            let diff = (next_t - uncollided_thickness).abs();
            uncollided_thickness = next_t;
            u = axis_for_offset(uncollided_thickness);
            if i > 0 && diff <= 1e-13 {
                converged = true;
                break;
            }
        }
        if !converged {
            let mut lo = 0.0;
            let mut hi = f64::max(
                uncollided_thickness,
                calculate_disk_thickness(n, n.scale(-1.0), q),
            );
            let f_lo = calculate_disk_thickness(n, axis_for_offset(lo), q) - lo;
            let f_hi = calculate_disk_thickness(n, axis_for_offset(hi), q) - hi;
            if f_lo >= 0.0 && f_hi <= 0.0 {
                for _ in 0..52 {
                    let mid = 0.5 * (lo + hi);
                    if calculate_disk_thickness(n, axis_for_offset(mid), q) - mid >= 0.0 {
                        lo = mid;
                    } else {
                        hi = mid;
                    }
                    if hi - lo <= 1e-15 {
                        break;
                    }
                }
                u = axis_for_offset(0.5 * (lo + hi));
            }
        }
        uncollided_thickness = calculate_disk_thickness(n, u, q);
    }

    let (thickness, exact_cone_blocked) = if !q.is_disk {
        (uncollided_thickness, None)
    } else {
        let base_max_standoff = if (q.max_standoff_mm - 1.5).abs() == 0.0 {
            0.35
        } else {
            q.max_standoff_mm
        };
        if base_max_standoff <= uncollided_thickness + 1e-6 {
            (uncollided_thickness, None)
        } else {
            let start_radius = f64::max(0.001, q.contact_diameter_mm * 0.5);
            let end_radius = f64::max(0.001, q.body_diameter_mm * 0.5);
            let (off, blocked) = calculate_safe_cone_offset(
                geom,
                tip_pos,
                n,
                socket_target,
                uncollided_thickness,
                base_max_standoff,
                (start_radius, end_radius),
            );
            (off, Some(blocked))
        }
    };

    let cone_start = tip_pos.add(n.scale(thickness));
    let mut f = socket_target.sub(cone_start);
    if f.len_sq() < 1e-6 {
        f = a;
    }
    let f_len = f.len();
    let length_mm = f64::max(0.05, f_len);
    let final_axis = f.scale(1.0 / f_len);
    let disk_length_override = if thickness > uncollided_thickness + 1e-6 {
        Some(thickness)
    } else {
        None
    };

    let effective_offset = if q.is_disk {
        disk_length_override.unwrap_or_else(|| calculate_disk_thickness(n, final_axis, q))
    } else {
        0.0
    };
    let final_start = tip_pos.add(n.scale(effective_offset));
    let socket_pos = final_start.add(final_axis.scale(length_mm));

    SolvedCone {
        pos: tip_pos,
        normal: final_axis,
        surface_normal: tip_normal,
        cone_start: final_start,
        socket_pos,
        length_mm,
        disk_length_override,
        exact_cone_blocked,
    }
}

fn is_cone_placement_clear(
    geom: &PreparedGeometry,
    cone: &SolvedCone,
    q: &BranchConeQuery,
) -> bool {
    let start_radius = q.contact_diameter_mm * 0.5;
    match cone.exact_cone_blocked {
        Some(true) => false,
        Some(false) => {
            is_tip_window_axis_clear(geom, cone.cone_start, cone.socket_pos, start_radius, 0.0)
        }
        None => {
            let end_radius = q.body_diameter_mm * 0.5;
            if is_contact_cone_blocked(
                geom,
                cone.cone_start,
                cone.socket_pos,
                start_radius,
                end_radius,
            ) {
                return false;
            }
            is_tip_window_axis_clear(geom, cone.cone_start, cone.socket_pos, start_radius, 0.0)
        }
    }
}

#[inline]
fn cone_lean_from_vertical_deg(tip_pos: DVec3, socket_pos: DVec3) -> f64 {
    let horizontal = f64::hypot(socket_pos.x - tip_pos.x, socket_pos.y - tip_pos.y);
    let vertical = (socket_pos.z - tip_pos.z).abs();
    f64::atan2(horizontal, f64::max(0.001, vertical)) * (180.0 / PI)
}

#[inline]
fn is_rendered_cone_side_wall(cone_axis: DVec3) -> bool {
    let axis = normalize_cone_axis(cone_axis);
    let deg = f64::atan2(f64::hypot(axis.x, axis.y), -axis.z) * (180.0 / PI);
    deg > MAX_PREFERRED_CONE_LEAN_FROM_VERTICAL_DEG
}

#[inline]
fn cone_keeps_contact_highest(
    cone_axis: DVec3,
    socket_pos: DVec3,
    tip_pos: DVec3,
    body_diameter_mm: f64,
) -> bool {
    let axis = normalize_cone_axis(cone_axis);
    let socket_rim_rise = (body_diameter_mm * 0.5) * f64::hypot(axis.x, axis.y);
    socket_pos.z + socket_rim_rise <= tip_pos.z + 1e-6
}

fn score_candidate(
    socket_pos: DVec3,
    desired_socket: DVec3,
    cone: &SolvedCone,
    surface_normal: DVec3,
    desired_direction: DVec3,
    nominal_length_mm: f64,
) -> f64 {
    let axis = normalize_or_fallback(cone.normal, surface_normal);
    let surface_penalty = (1.0 - axis.dot(surface_normal).clamp(-1.0, 1.0)) * 6.75;
    let desired_penalty = (1.0 - axis.dot(desired_direction).clamp(-1.0, 1.0)) * 0.35;
    let socket_penalty = socket_pos.distance_to(desired_socket) * 0.95;
    let extra_len = f64::max(0.0, cone.length_mm - nominal_length_mm);
    let extra_penalty = extra_len * 5.5 + extra_len * extra_len * 1.6;
    surface_penalty + desired_penalty + socket_penalty + extra_penalty
}

#[derive(Clone, Copy)]
struct ScoredCone {
    cone: SolvedCone,
    score: f64,
}

fn consider_cone(
    best_candidate: &mut Option<ScoredCone>,
    best_preferred: &mut Option<ScoredCone>,
    cone: SolvedCone,
    score: f64,
    tip_pos: DVec3,
    manual: bool,
    body_diameter_mm: f64,
) {
    if best_candidate.is_none_or(|b| score < b.score) {
        *best_candidate = Some(ScoredCone { cone, score });
    }
    let preferred = cone_lean_from_vertical_deg(tip_pos, cone.socket_pos)
        <= MAX_PREFERRED_CONE_LEAN_FROM_VERTICAL_DEG
        && (manual
            || (!is_rendered_cone_side_wall(cone.normal)
                && cone_keeps_contact_highest(
                    cone.normal,
                    cone.socket_pos,
                    tip_pos,
                    body_diameter_mm,
                )));
    if preferred && best_preferred.is_none_or(|b| score < b.score) {
        *best_preferred = Some(ScoredCone { cone, score });
    }
}

pub(crate) fn find_best_branch_cone_placement(
    geom: &PreparedGeometry,
    q: &BranchConeQuery,
) -> BranchConeOutput {
    let tip_pos = DVec3::new(q.tip_pos[0], q.tip_pos[1], q.tip_pos[2]);
    let tip_normal = DVec3::new(q.tip_normal[0], q.tip_normal[1], q.tip_normal[2]);
    let eff_axis = DVec3::new(
        q.effective_cone_axis[0],
        q.effective_cone_axis[1],
        q.effective_cone_axis[2],
    );

    let nominal_offset = if q.is_disk {
        calculate_disk_thickness(tip_normal, eff_axis, q)
    } else {
        0.0
    };
    let nominal_socket_target = tip_pos
        .add(tip_normal.scale(nominal_offset))
        .add(eff_axis.scale(q.length_mm));

    let direct_cone = recompute_contact_cone(
        geom,
        tip_pos,
        tip_normal,
        eff_axis,
        q,
        nominal_socket_target,
    );
    let surface_normal = normalize_or_fallback(tip_normal, DVec3::new(0.0, 0.0, 1.0));
    let cone_start = tip_pos.add(tip_normal.scale(direct_cone.disk_length_override.unwrap_or(0.0)));
    let desired_socket = nominal_socket_target;
    let desired_vec = desired_socket.sub(cone_start);
    let desired_direction = normalize_or_fallback(desired_vec, surface_normal);
    let nominal_length_mm = q.length_mm;

    let mut tangent_forward =
        desired_direction.sub(surface_normal.scale(desired_direction.dot(surface_normal)));
    if tangent_forward.len_sq() < 1e-6 {
        tangent_forward = DVec3::new(1.0, 0.0, 0.0).cross(surface_normal);
        if tangent_forward.len_sq() < 1e-6 {
            tangent_forward = DVec3::new(0.0, 1.0, 0.0).cross(surface_normal);
        }
    }
    tangent_forward = tangent_forward.scale(1.0 / tangent_forward.len());
    let tangent_right = surface_normal.cross(tangent_forward);
    let tangent_right = tangent_right.scale(1.0 / tangent_right.len());

    let mut best_candidate: Option<ScoredCone> = None;
    let mut best_preferred: Option<ScoredCone> = None;

    if is_cone_placement_clear(geom, &direct_cone, q) {
        let score = score_candidate(
            direct_cone.socket_pos,
            desired_socket,
            &direct_cone,
            surface_normal,
            desired_direction,
            nominal_length_mm,
        );
        consider_cone(
            &mut best_candidate,
            &mut best_preferred,
            direct_cone,
            score,
            tip_pos,
            q.manual,
            q.body_diameter_mm,
        );
    }

    if let Some(pref) = best_preferred {
        if pref.score <= 1e-4 {
            return BranchConeOutput {
                pos: [pref.cone.pos.x, pref.cone.pos.y, pref.cone.pos.z],
                normal: [pref.cone.normal.x, pref.cone.normal.y, pref.cone.normal.z],
                surface_normal: [
                    pref.cone.surface_normal.x,
                    pref.cone.surface_normal.y,
                    pref.cone.surface_normal.z,
                ],
                socket_pos: [
                    pref.cone.socket_pos.x,
                    pref.cone.socket_pos.y,
                    pref.cone.socket_pos.z,
                ],
                length_mm: pref.cone.length_mm,
                disk_length_override: pref.cone.disk_length_override,
                rerouted: false,
                blocked: false,
            };
        }
    }

    for &polar_deg in &BRANCH_SOCKET_POLAR_DEG {
        let polar_rad = polar_deg * (PI / 180.0);
        let sin_polar = polar_rad.sin();
        let cos_polar = polar_rad.cos();
        let min_surface_penalty = (1.0 - cos_polar) * 6.75;
        if let Some(pref) = best_preferred {
            if min_surface_penalty >= pref.score - 1e-9 {
                break;
            }
        }
        let azimuths: &[f64] = if polar_deg == 0.0 {
            &[0.0]
        } else {
            &BRANCH_SOCKET_AZIMUTH_DEG
        };
        for &azimuth_deg in azimuths {
            let az_rad = azimuth_deg * (PI / 180.0);
            let sin_az = az_rad.sin() * sin_polar;
            let cos_az = az_rad.cos() * sin_polar;
            let branch_tangent = tangent_forward
                .scale(cos_az)
                .add(tangent_right.scale(sin_az));
            let mut branch_axis = surface_normal.scale(cos_polar).add(branch_tangent);
            if branch_axis.len_sq() < 1e-6 {
                continue;
            }
            branch_axis = branch_axis.scale(1.0 / branch_axis.len());
            if branch_axis.dot(surface_normal) < 0.12 {
                continue;
            }
            let pre_surface_penalty =
                (1.0 - branch_axis.dot(surface_normal).clamp(-1.0, 1.0)) * 6.75;
            let pre_desired_penalty =
                (1.0 - branch_axis.dot(desired_direction).clamp(-1.0, 1.0)) * 0.35;

            for &stretch in &BRANCH_SOCKET_STRETCH_FACTORS {
                let candidate_length = f64::max(nominal_length_mm, nominal_length_mm * stretch);
                let pre_extra_len = f64::max(0.0, candidate_length - nominal_length_mm);
                if let Some(pref) = best_preferred {
                    if pre_surface_penalty
                        + pre_desired_penalty
                        + pre_extra_len * 5.5
                        + pre_extra_len * pre_extra_len * 1.6
                        >= pref.score - 1e-9
                    {
                        break;
                    }
                }
                let candidate_socket = cone_start.add(branch_axis.scale(candidate_length));
                let lean = cone_lean_from_vertical_deg(tip_pos, candidate_socket);
                let candidate_score = pre_surface_penalty
                    + pre_desired_penalty
                    + candidate_socket.distance_to(desired_socket) * 0.95
                    + pre_extra_len * 5.5
                    + pre_extra_len * pre_extra_len * 1.6;
                let exceeds_preferred_lean = lean > MAX_PREFERRED_CONE_LEAN_FROM_VERTICAL_DEG
                    || (!q.manual && is_rendered_cone_side_wall(branch_axis));
                if let Some(pref) = best_preferred {
                    if exceeds_preferred_lean || candidate_score >= pref.score - 1e-9 {
                        continue;
                    }
                }
                if !q.manual && lean > MAX_PREFERRED_CONE_LEAN_FROM_VERTICAL_DEG {
                    continue;
                }
                if best_preferred.is_none() {
                    if let Some(cand) = best_candidate {
                        if exceeds_preferred_lean && candidate_score >= cand.score - 1e-9 {
                            continue;
                        }
                    }
                }

                let cand_cone = recompute_contact_cone(
                    geom,
                    tip_pos,
                    tip_normal,
                    eff_axis,
                    q,
                    candidate_socket,
                );
                if !is_cone_placement_clear(geom, &cand_cone, q) {
                    continue;
                }
                let score = score_candidate(
                    candidate_socket,
                    desired_socket,
                    &cand_cone,
                    surface_normal,
                    desired_direction,
                    nominal_length_mm,
                );
                consider_cone(
                    &mut best_candidate,
                    &mut best_preferred,
                    cand_cone,
                    score,
                    tip_pos,
                    q.manual,
                    q.body_diameter_mm,
                );
                if let Some(pref) = best_preferred {
                    if pref.score <= 1e-9 {
                        let rerouted = (pref.cone.socket_pos.x - direct_cone.socket_pos.x).abs() > 0.0001
                            || (pref.cone.socket_pos.y - direct_cone.socket_pos.y).abs() > 0.0001
                            || (pref.cone.socket_pos.z - direct_cone.socket_pos.z).abs() > 0.0001;
                        return BranchConeOutput {
                            pos: [pref.cone.pos.x, pref.cone.pos.y, pref.cone.pos.z],
                            normal: [pref.cone.normal.x, pref.cone.normal.y, pref.cone.normal.z],
                            surface_normal: [
                                pref.cone.surface_normal.x,
                                pref.cone.surface_normal.y,
                                pref.cone.surface_normal.z,
                            ],
                            socket_pos: [
                                pref.cone.socket_pos.x,
                                pref.cone.socket_pos.y,
                                pref.cone.socket_pos.z,
                            ],
                            length_mm: pref.cone.length_mm,
                            disk_length_override: pref.cone.disk_length_override,
                            rerouted,
                            blocked: false,
                        };
                    }
                }
            }
        }
    }

    if !q.manual && best_preferred.is_none() {
        let fallback = best_candidate.map(|b| b.cone).unwrap_or(direct_cone);
        return BranchConeOutput {
            pos: [fallback.pos.x, fallback.pos.y, fallback.pos.z],
            normal: [fallback.normal.x, fallback.normal.y, fallback.normal.z],
            surface_normal: [
                fallback.surface_normal.x,
                fallback.surface_normal.y,
                fallback.surface_normal.z,
            ],
            socket_pos: [
                fallback.socket_pos.x,
                fallback.socket_pos.y,
                fallback.socket_pos.z,
            ],
            length_mm: fallback.length_mm,
            disk_length_override: fallback.disk_length_override,
            rerouted: false,
            blocked: true,
        };
    }

    if let Some(chosen) = best_preferred.or(best_candidate) {
        let rerouted = (chosen.cone.socket_pos.x - direct_cone.socket_pos.x).abs() > 0.0001
            || (chosen.cone.socket_pos.y - direct_cone.socket_pos.y).abs() > 0.0001
            || (chosen.cone.socket_pos.z - direct_cone.socket_pos.z).abs() > 0.0001;
        return BranchConeOutput {
            pos: [chosen.cone.pos.x, chosen.cone.pos.y, chosen.cone.pos.z],
            normal: [
                chosen.cone.normal.x,
                chosen.cone.normal.y,
                chosen.cone.normal.z,
            ],
            surface_normal: [
                chosen.cone.surface_normal.x,
                chosen.cone.surface_normal.y,
                chosen.cone.surface_normal.z,
            ],
            socket_pos: [
                chosen.cone.socket_pos.x,
                chosen.cone.socket_pos.y,
                chosen.cone.socket_pos.z,
            ],
            length_mm: chosen.cone.length_mm,
            disk_length_override: chosen.cone.disk_length_override,
            rerouted,
            blocked: false,
        };
    }

    BranchConeOutput {
        pos: [direct_cone.pos.x, direct_cone.pos.y, direct_cone.pos.z],
        normal: [
            direct_cone.normal.x,
            direct_cone.normal.y,
            direct_cone.normal.z,
        ],
        surface_normal: [
            direct_cone.surface_normal.x,
            direct_cone.surface_normal.y,
            direct_cone.surface_normal.z,
        ],
        socket_pos: [
            direct_cone.socket_pos.x,
            direct_cone.socket_pos.y,
            direct_cone.socket_pos.z,
        ],
        length_mm: direct_cone.length_mm,
        disk_length_override: direct_cone.disk_length_override,
        rerouted: false,
        blocked: true,
    }
}

struct ByteReader<'a> {
    bytes: &'a [u8],
    off: usize,
}

impl<'a> ByteReader<'a> {
    fn read_u32(&mut self) -> Option<u32> {
        let slice = self.bytes.get(self.off..self.off + 4)?;
        self.off += 4;
        Some(u32::from_le_bytes(slice.try_into().ok()?))
    }

    fn read_f64(&mut self) -> Option<f64> {
        let slice = self.bytes.get(self.off..self.off + 8)?;
        self.off += 8;
        Some(f64::from_le_bytes(slice.try_into().ok()?))
    }

    fn read_bytes(&mut self, len: usize) -> Option<&'a [u8]> {
        let end = self.off.checked_add(len)?;
        let slice = self.bytes.get(self.off..end)?;
        self.off = end;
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

    fn read_query(&mut self) -> Option<BranchConeQuery> {
        let tip_pos = [self.read_f64()?, self.read_f64()?, self.read_f64()?];
        let tip_normal = [self.read_f64()?, self.read_f64()?, self.read_f64()?];
        let effective_cone_axis = [self.read_f64()?, self.read_f64()?, self.read_f64()?];
        let contact_diameter_mm = self.read_f64()?;
        let body_diameter_mm = self.read_f64()?;
        let length_mm = self.read_f64()?;
        let _penetration_mm = self.read_f64()?;
        let disk_thickness_mm = self.read_f64()?;
        let max_standoff_mm = self.read_f64()?;
        let standoff_angle_threshold = self.read_f64()?;
        let manual = self.read_u32()? != 0;
        let is_disk = self.read_u32()? != 0;
        Some(BranchConeQuery {
            tip_pos,
            tip_normal,
            effective_cone_axis,
            contact_diameter_mm,
            body_diameter_mm,
            length_mm,
            disk_thickness_mm,
            max_standoff_mm,
            standoff_angle_threshold,
            manual,
            is_disk,
        })
    }
}

fn encode_response(status: u32, results: &[BranchConeOutput]) -> Vec<u8> {
    let mut out = Vec::with_capacity(RESPONSE_HEADER_BYTES + results.len() * 120);
    out.extend_from_slice(&status.to_le_bytes());
    out.extend_from_slice(&(results.len() as u32).to_le_bytes());
    for item in results {
        let mut flags = 0u32;
        if item.rerouted {
            flags |= 1;
        }
        if item.blocked {
            flags |= 2;
        }
        if item.disk_length_override.is_some() {
            flags |= 4;
        }
        out.extend_from_slice(&flags.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        for v in item
            .pos
            .into_iter()
            .chain(item.normal)
            .chain(item.surface_normal)
            .chain(item.socket_pos)
        {
            out.extend_from_slice(&v.to_le_bytes());
        }
        out.extend_from_slice(&item.length_mm.to_le_bytes());
        out.extend_from_slice(&item.disk_length_override.unwrap_or(0.0).to_le_bytes());
    }
    out
}

pub fn handle_request_bytes(bytes: &[u8]) -> Vec<u8> {
    let mut reader = ByteReader { bytes, off: 0 };
    let Some(magic) = reader.read_u32() else {
        return encode_response(3, &[]);
    };
    if magic != BRANCH_CONE_MAGIC && magic != BRANCH_CONE_BATCH_MAGIC {
        return encode_response(3, &[]);
    }
    let Some(key_len) = reader.read_u32() else {
        return encode_response(3, &[]);
    };
    let Some(key_bytes) = reader.read_bytes(key_len as usize) else {
        return encode_response(3, &[]);
    };
    let cache_key = String::from_utf8_lossy(key_bytes).into_owned();
    if reader.align8().is_none() {
        return encode_response(3, &[]);
    }
    let count = if magic == BRANCH_CONE_BATCH_MAGIC {
        let Some(c) = reader.read_u32() else {
            return encode_response(3, &[]);
        };
        if reader.align8().is_none() {
            return encode_response(3, &[]);
        }
        c as usize
    } else {
        1usize
    };
    if count > 20_000 {
        return encode_response(3, &[]);
    }
    let mut queries = Vec::with_capacity(count);
    for _ in 0..count {
        let Some(q) = reader.read_query() else {
            return encode_response(3, &[]);
        };
        queries.push(q);
    }
    let Some(geom) = get_query_geometry(&cache_key) else {
        return encode_response(2, &[]);
    };
    let results: Vec<BranchConeOutput> = if queries.len() >= 16 {
        queries
            .par_iter()
            .map(|q| find_best_branch_cone_placement(&geom, q))
            .collect()
    } else {
        queries
            .iter()
            .map(|q| find_best_branch_cone_placement(&geom, q))
            .collect()
    };
    encode_response(0, &results)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{get_or_prepare, ClearanceRequest};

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

    #[test]
    fn open_underside_resolves_unblocked_direct_cone() {
        let mut soup = Vec::new();
        push_box(&mut soup, -5.0, 5.0, -5.0, 5.0, 10.0, 15.0);
        let key = "cone-search-open";
        get_or_prepare(
            key,
            "cone-mesh",
            &soup,
            0.5,
            2,
            200_000,
            1.0,
            &[] as &[ClearanceRequest],
        );
        let geom = get_query_geometry(key).unwrap();
        let q = BranchConeQuery {
            tip_pos: [0.0, 0.0, 10.0],
            tip_normal: [0.0, 0.0, -1.0],
            effective_cone_axis: [0.0, 0.0, -1.0],
            contact_diameter_mm: 0.28,
            body_diameter_mm: 1.0,
            length_mm: 2.5,
            disk_thickness_mm: 0.1,
            max_standoff_mm: 1.5,
            standoff_angle_threshold: PI / 4.0,
            manual: false,
            is_disk: true,
        };
        let out = find_best_branch_cone_placement(&geom, &q);
        assert!(!out.blocked);
        assert!(!out.rerouted);
        assert!((out.socket_pos[2] - 7.36).abs() < 0.02);
    }

    #[test]
    fn pocket_reroutes_away_from_blocking_wall() {
        let mut soup = Vec::new();
        push_box(&mut soup, -5.0, 5.0, -5.0, 5.0, 10.0, 15.0);
        // Blocker right below and to the +X side of the tip, forcing reroute to -X.
        push_box(&mut soup, 0.3, 4.0, -2.0, 2.0, 6.0, 9.6);
        let key = "cone-search-pocket";
        get_or_prepare(
            key,
            "cone-pocket-mesh",
            &soup,
            0.5,
            2,
            200_000,
            1.0,
            &[] as &[ClearanceRequest],
        );
        let geom = get_query_geometry(key).unwrap();
        let q = BranchConeQuery {
            tip_pos: [0.0, 0.0, 10.0],
            tip_normal: [0.0, 0.0, -1.0],
            effective_cone_axis: [0.2, 0.0, -0.979795897],
            contact_diameter_mm: 0.28,
            body_diameter_mm: 1.0,
            length_mm: 2.5,
            disk_thickness_mm: 0.1,
            max_standoff_mm: 1.5,
            standoff_angle_threshold: PI / 4.0,
            manual: false,
            is_disk: true,
        };
        let out = find_best_branch_cone_placement(&geom, &q);
        assert!(!out.blocked);
        assert!(out.rerouted);
        assert!(out.socket_pos[0] < 0.1);
    }

    #[test]
    fn wire_protocol_round_trip_matches_direct_solver() {
        let mut soup = Vec::new();
        push_box(&mut soup, -5.0, 5.0, -5.0, 5.0, 10.0, 15.0);
        let key = "cone-search-wire";
        get_or_prepare(
            key,
            "cone-wire-mesh",
            &soup,
            0.5,
            2,
            200_000,
            1.0,
            &[] as &[ClearanceRequest],
        );
        let key_bytes = key.as_bytes();
        let key_end = (8 + key_bytes.len() + 7) & !7;
        let mut req = Vec::new();
        req.extend_from_slice(&BRANCH_CONE_MAGIC.to_le_bytes());
        req.extend_from_slice(&(key_bytes.len() as u32).to_le_bytes());
        req.extend_from_slice(key_bytes);
        req.resize(key_end, 0);
        for v in [
            0.0,
            0.0,
            10.0,
            0.0,
            0.0,
            -1.0,
            0.0,
            0.0,
            -1.0,
            0.28,
            1.0,
            2.5,
            0.0,
            0.1,
            1.5,
            PI / 4.0,
        ] {
            req.extend_from_slice(&v.to_le_bytes());
        }
        req.extend_from_slice(&0u32.to_le_bytes()); // manual=false
        req.extend_from_slice(&1u32.to_le_bytes()); // is_disk=true
        let resp = handle_request_bytes(&req);
        assert_eq!(u32::from_le_bytes(resp[0..4].try_into().unwrap()), 0);
        assert_eq!(u32::from_le_bytes(resp[4..8].try_into().unwrap()), 1);
        assert_eq!(resp.len(), 8 + 120);
    }
}
