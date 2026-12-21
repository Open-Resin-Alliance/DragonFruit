//! Native branch contact-cone placement search for auto-placement disk tips.
//!
//! Mirrors `findBestBranchConePlacement` with `manual=false` and
//! `edgeSafeguards=false`: collision-aware disk thickness, strict cone-frustum
//! clearance over the prepared SDF grid + exact BVH fallback, score pruning,
//! and the polar/azimuth/stretch sweep. Manual/non-disk paths stay in TS.

use std::f64::consts::PI;

use dragonfruit_mesh_core::bvh::closest_point_on_triangle;
use dragonfruit_mesh_core::mesh::Vec3;
use serde::{Deserialize, Serialize};

use crate::{get_query_geometry, PreparedGeometry};

const POLAR_DEG: [f64; 4] = [0.0, 10.0, 20.0, 30.0];
const AZIMUTH_DEG: [f64; 12] = [
    0.0, 25.0, -25.0, 50.0, -50.0, 85.0, -85.0, 120.0, -120.0, 155.0, -155.0, 180.0,
];
const STRETCH: [f64; 4] = [1.0, 1.05, 1.12, 1.2];
const MAX_PREFERRED_LEAN_DEG: f64 = 75.0;

const CONE_TIP_IGNORE_MM: f64 = 0.25;
const CONE_SAFETY_MM: f64 = 0.05;
const CONE_TIP_SDF_MARGIN_MM: f64 = 0.15;
const CONE_SAMPLE_STEP_MM: f64 = 0.2;
const CONE_TIP_WINDOW_STEP_MM: f64 = 0.025;

const DISK_DEFAULT_MIN_THICKNESS_MM: f64 = 0.1;
const DISK_DEFAULT_STANDOFF_THRESHOLD_RAD: f64 = PI / 4.0;
const DISK_DEFAULT_LEGACY_MAX_STANDOFF_MM: f64 = 1.5;
const DISK_DEFAULT_CLAMPED_MAX_STANDOFF_MM: f64 = 0.35;
const DISK_MAX_STANDOFF_ANGLE_RAD: f64 = PI * 0.5 * 0.9;
const DISK_EPS: f64 = 1e-8;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TipProfileInput {
    pub contact_diameter_mm: f64,
    pub body_diameter_mm: f64,
    pub length_mm: f64,
    pub penetration_mm: Option<f64>,
    pub disk_thickness_mm: Option<f64>,
    pub max_standoff_mm: Option<f64>,
    pub standoff_angle_threshold: Option<f64>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchConeRequest {
    #[serde(default)]
    pub cache_key: String,
    pub tip_pos: [f64; 3],
    pub tip_normal: [f64; 3],
    pub effective_cone_axis: [f64; 3],
    pub tip_profile: TipProfileInput,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchConeResponse {
    pub status: u32,
    pub outcome: String,
    pub normal: Option<[f64; 3]>,
    pub socket_pos: Option<[f64; 3]>,
    pub length_mm: f64,
    pub disk_length_override: Option<f64>,
    pub rerouted: bool,
    pub blocked: bool,
    pub selected: String,
    pub candidates_tested: u32,
    pub solve_ms: f64,
}

#[derive(Clone, Copy, Debug)]
struct V3 {
    x: f64,
    y: f64,
    z: f64,
}

impl V3 {
    fn new(x: f64, y: f64, z: f64) -> Self {
        Self { x, y, z }
    }
    fn from_array(v: [f64; 3]) -> Self {
        Self::new(v[0], v[1], v[2])
    }
    fn add(self, o: Self) -> Self {
        Self::new(self.x + o.x, self.y + o.y, self.z + o.z)
    }
    fn sub(self, o: Self) -> Self {
        Self::new(self.x - o.x, self.y - o.y, self.z - o.z)
    }
    fn mul(self, s: f64) -> Self {
        Self::new(self.x * s, self.y * s, self.z * s)
    }
    fn dot(self, o: Self) -> f64 {
        self.x * o.x + self.y * o.y + self.z * o.z
    }
    fn cross(self, o: Self) -> Self {
        Self::new(
            self.y * o.z - self.z * o.y,
            self.z * o.x - self.x * o.z,
            self.x * o.y - self.y * o.x,
        )
    }
    fn length_sq(self) -> f64 {
        self.dot(self)
    }
    fn length(self) -> f64 {
        self.length_sq().sqrt()
    }
    fn distance(self, o: Self) -> f64 {
        self.sub(o).length()
    }
    fn normalize(self) -> Self {
        let len = self.length();
        if len > 1e-15 {
            self.mul(1.0 / len)
        } else {
            self
        }
    }
    fn arr(self) -> [f64; 3] {
        [self.x, self.y, self.z]
    }
}

fn normalize_or_fallback(v: V3, fallback: V3) -> V3 {
    if v.length_sq() < 1e-10 {
        fallback.normalize()
    } else {
        v.normalize()
    }
}

fn normalize_vector_or_fallback(v: V3, fallback: V3) -> V3 {
    if v.length_sq() < 1e-6 {
        fallback.normalize()
    } else {
        v.normalize()
    }
}

fn clamp(v: f64, lo: f64, hi: f64) -> f64 {
    v.max(lo).min(hi)
}

fn js_round(value: f64) -> f64 {
    (value + 0.5).floor()
}

fn disk_thickness(surface_normal: V3, cone_axis: V3, profile: &TipProfileInput) -> f64 {
    let threshold = profile
        .standoff_angle_threshold
        .unwrap_or(DISK_DEFAULT_STANDOFF_THRESHOLD_RAD);
    let min_thickness = (profile
        .disk_thickness_mm
        .unwrap_or(DISK_DEFAULT_MIN_THICKNESS_MM))
    .max(0.0_f64.max(profile.contact_diameter_mm) / 2.0);
    let raw_max = profile
        .max_standoff_mm
        .unwrap_or(DISK_DEFAULT_LEGACY_MAX_STANDOFF_MM);
    let max_standoff = if raw_max == DISK_DEFAULT_LEGACY_MAX_STANDOFF_MM {
        DISK_DEFAULT_CLAMPED_MAX_STANDOFF_MM
    } else {
        raw_max
    };
    let max_thickness = min_thickness.max(max_standoff);

    let n_len_sq = surface_normal.length_sq();
    let a_len_sq = cone_axis.length_sq();
    if n_len_sq < DISK_EPS || a_len_sq < DISK_EPS {
        return min_thickness;
    }
    let inv_mag = 1.0 / (n_len_sq * a_len_sq).sqrt();
    let dot = surface_normal.dot(cone_axis) * inv_mag;
    let angle = clamp(dot, -1.0, 1.0).acos();
    if angle <= threshold {
        return min_thickness;
    }
    let effective_angle = angle.min(DISK_MAX_STANDOFF_ANGLE_RAD);
    let denom = (DISK_MAX_STANDOFF_ANGLE_RAD - threshold).max(DISK_EPS);
    let factor = clamp((effective_angle - threshold) / denom, 0.0, 1.0);
    min_thickness + factor * (max_thickness - min_thickness)
}

impl PreparedGeometry {
    fn native_grid_value(&self, qx: i64, qy: i64, qz: i64) -> Option<f64> {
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

    fn exact_distance_at(&self, p: V3, max_distance: f64) -> f64 {
        let max_f32 = if max_distance.is_finite() {
            max_distance as f32
        } else {
            f32::INFINITY
        };
        let q = Vec3::new(p.x as f32, p.y as f32, p.z as f32);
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

    fn quantized_distance(&self, qx: f64, qy: f64, qz: f64, max_distance: f64) -> f64 {
        if let Some(value) = self.native_grid_value(qx as i64, qy as i64, qz as i64) {
            if max_distance.is_finite() && value > max_distance {
                return f64::INFINITY;
            }
            return value;
        }
        let cs = self.cell_size_mm as f64;
        self.exact_distance_at(V3::new(qx * cs, qy * cs, qz * cs), max_distance)
    }

    fn grid_bounds(&self, p: V3) -> Option<(f64, f64)> {
        let grid = self.grid.as_ref()?;
        let cs = grid.cell_size_mm as f64;
        let gx = p.x / cs;
        let gy = p.y / cs;
        let gz = p.z / cs;
        let x0 = gx.floor() as i64;
        let y0 = gy.floor() as i64;
        let z0 = gz.floor() as i64;
        let ix0 = x0 - grid.min_qx as i64;
        let iy0 = y0 - grid.min_qy as i64;
        let iz0 = z0 - grid.min_qz as i64;
        if ix0 < 0
            || iy0 < 0
            || iz0 < 0
            || ix0 + 1 >= grid.nx as i64
            || iy0 + 1 >= grid.ny as i64
            || iz0 + 1 >= grid.nz as i64
        {
            return None;
        }
        let fx = (gx - x0 as f64) * cs;
        let fy = (gy - y0 as f64) * cs;
        let fz = (gz - z0 as f64) * cs;
        let dxs = [fx, cs - fx];
        let dys = [fy, cs - fy];
        let dzs = [fz, cs - fz];
        let mut lower = f64::NEG_INFINITY;
        let mut upper = f64::INFINITY;
        for dz in 0..2usize {
            for dy in 0..2usize {
                for dx in 0..2usize {
                    let value = grid.values
                        [((iz0 as usize + dz) * grid.ny + (iy0 as usize + dy)) * grid.nx
                            + (ix0 as usize + dx)] as f64;
                    let dist = (dxs[dx] * dxs[dx] + dys[dy] * dys[dy] + dzs[dz] * dzs[dz]).sqrt();
                    lower = lower.max(value - dist);
                    upper = upper.min(value + dist);
                }
            }
        }
        if lower <= upper {
            Some((lower, upper))
        } else {
            None
        }
    }

    fn distance_grid_and_quantized(&self, p: V3) -> (f64, f64) {
        let cs = self.cell_size_mm as f64;
        let qx = js_round(p.x / cs);
        let qy = js_round(p.y / cs);
        let qz = js_round(p.z / cs);
        let cx = qx * cs;
        let cy = qy * cs;
        let cz = qz * cs;
        let g = ((p.x - cx).powi(2) + (p.y - cy).powi(2) + (p.z - cz).powi(2)).sqrt();
        let d_grid = self.quantized_distance(qx, qy, qz, f64::INFINITY);
        (g, d_grid)
    }
}

fn tip_ignore_mm(start_radius: f64) -> f64 {
    CONE_TIP_IGNORE_MM.max(start_radius + CONE_SAFETY_MM + CONE_TIP_SDF_MARGIN_MM)
}

fn cone_blocked(geom: &PreparedGeometry, start: V3, end: V3, start_radius: f64, end_radius: f64) -> bool {
    let dx = end.x - start.x;
    let dy = end.y - start.y;
    let dz = end.z - start.z;
    let length = (dx * dx + dy * dy + dz * dz).sqrt();
    if length <= 1e-6 {
        return false;
    }
    let cs = geom.cell_size_mm as f64;
    let min_step = (CONE_SAMPLE_STEP_MM.min(cs * 0.8)).max(0.1);
    let start_t = (tip_ignore_mm(start_radius) / length).min(1.0);
    let max_radius = end_radius + CONE_SAFETY_MM;
    let mut t = start_t;

    loop {
        let radius = start_radius + (end_radius - start_radius) * t + CONE_SAFETY_MM;
        let p = V3::new(start.x + dx * t, start.y + dy * t, start.z + dz * t);
        let (g, d_grid) = geom.distance_grid_and_quantized(p);
        if d_grid - g >= radius {
            if t >= 1.0 {
                break;
            }
            let advance = ((d_grid - g) - max_radius).max(min_step);
            t = (t + advance / length).min(1.0);
            continue;
        }
        if d_grid + g < radius {
            return true;
        }
        if let Some((lower, upper)) = geom.grid_bounds(p) {
            if lower >= radius {
                if t >= 1.0 {
                    break;
                }
                let advance = (lower - max_radius).max(min_step);
                t = (t + advance / length).min(1.0);
                continue;
            }
            if upper < radius {
                return true;
            }
        }
        let bound = (max_radius + 0.25).max(g - d_grid) + 1e-4;
        let distance = geom.exact_distance_at(p, bound);
        if distance < radius {
            return true;
        }
        if t >= 1.0 {
            break;
        }
        let advance = (distance - max_radius).max(min_step);
        t = (t + advance / length).min(1.0);
    }
    false
}

fn cone_frustum_clear(geom: &PreparedGeometry, start: V3, end: V3, start_radius: f64, end_radius: f64) -> bool {
    if cone_blocked(geom, start, end, start_radius, end_radius) {
        return false;
    }
    let dx = end.x - start.x;
    let dy = end.y - start.y;
    let dz = end.z - start.z;
    let length = (dx * dx + dy * dy + dz * dz).sqrt();
    if length <= 1e-6 {
        return true;
    }
    let window_len = length.min(tip_ignore_mm(start_radius));
    let min_clear = 0.0_f64;
    let req_clear = min_clear.max(0.0) + 1e-4;
    let mut s = 0.0_f64;
    loop {
        let t = s / length;
        let p = V3::new(start.x + dx * t, start.y + dy * t, start.z + dz * t);
        let (g, d_grid) = geom.distance_grid_and_quantized(p);
        if d_grid - g >= req_clear {
            if s >= window_len {
                break;
            }
            let advance = (d_grid - g - min_clear).max(CONE_TIP_WINDOW_STEP_MM);
            s = window_len.min(s + advance);
            continue;
        }
        if d_grid + g <= min_clear {
            return false;
        }
        if let Some((lower, upper)) = geom.grid_bounds(p) {
            if lower > min_clear {
                if s >= window_len {
                    break;
                }
                let advance = (lower - min_clear).max(CONE_TIP_WINDOW_STEP_MM);
                s = window_len.min(s + advance);
                continue;
            }
            if upper <= min_clear {
                return false;
            }
        }
        let bound = req_clear.max(g - d_grid) + 1e-4;
        let d = geom.exact_distance_at(p, bound);
        if d <= min_clear {
            return false;
        }
        if s >= window_len {
            break;
        }
        let advance = (d - min_clear).max(CONE_TIP_WINDOW_STEP_MM);
        s = window_len.min(s + advance);
    }
    true
}

#[derive(Clone, Copy, Debug)]
struct DiskResult {
    normal: V3,
    socket_pos: V3,
    length_mm: f64,
    disk_length_override: Option<f64>,
}

fn socket_position(
    pos: V3,
    normal: V3,
    surface_normal: V3,
    length_mm: f64,
    profile: &TipProfileInput,
    disk_length_override: Option<f64>,
) -> V3 {
    let offset = match disk_length_override {
        Some(v) => v,
        None => disk_thickness(surface_normal, normal, profile),
    };
    pos.add(surface_normal.mul(offset)).add(normal.mul(length_mm))
}

fn cone_start_of(
    pos: V3,
    normal: V3,
    surface_normal: V3,
    profile: &TipProfileInput,
    disk_length_override: Option<f64>,
) -> V3 {
    let offset = match disk_length_override {
        Some(v) => v,
        None => disk_thickness(surface_normal, normal, profile),
    };
    pos.add(surface_normal.mul(offset))
}

fn safe_offset(
    geom: &PreparedGeometry,
    contact_pos: V3,
    surface_normal: V3,
    socket_target: V3,
    body_radius: f64,
    contact_diameter: f64,
    min_offset: f64,
    max_offset: f64,
) -> f64 {
    let normal = surface_normal.normalize();
    let normalized_step = 0.05_f64.max(0.025);
    let effective_max = min_offset.max(max_offset);
    let start_radius = (contact_diameter / 2.0).max(0.001);
    let end_radius = body_radius.max(0.001);
    let test_offset = |offset: f64| -> bool {
        let test_start = contact_pos.add(normal.mul(offset));
        cone_blocked(geom, test_start, socket_target, start_radius, end_radius)
    };
    if !test_offset(min_offset) {
        return min_offset;
    }
    let mut previous_blocked = min_offset;
    let mut t = min_offset + normalized_step;
    while previous_blocked < effective_max - 1e-6 {
        let clamped = t.min(effective_max);
        if !test_offset(clamped) {
            let mut low = previous_blocked;
            let mut high = clamped;
            for _ in 0..6 {
                let mid = (low + high) / 2.0;
                if test_offset(mid) {
                    low = mid;
                } else {
                    high = mid;
                }
            }
            return high;
        }
        previous_blocked = clamped;
        if clamped >= effective_max - 1e-9 {
            break;
        }
        t += normalized_step;
    }
    effective_max
}

fn recompute_cone(
    geom: &PreparedGeometry,
    tip_pos: V3,
    tip_normal_raw: V3,
    effective_axis: V3,
    profile: &TipProfileInput,
    socket_target: V3,
) -> DiskResult {
    let nx = if tip_normal_raw.length_sq() < 1e-6 {
        V3::new(0.0, 0.0, 1.0)
    } else {
        tip_normal_raw.normalize()
    };

    let mut ax = socket_target.x - tip_pos.x;
    let mut ay = socket_target.y - tip_pos.y;
    let mut az = socket_target.z - tip_pos.z;
    if ax * ax + ay * ay + az * az < 1e-6 {
        ax = effective_axis.x;
        ay = effective_axis.y;
        az = effective_axis.z;
    }
    if ax * ax + ay * ay + az * az < 1e-6 {
        ax = nx.x;
        ay = nx.y;
        az = nx.z;
    }
    let al = (ax * ax + ay * ay + az * az).sqrt();
    if al > 1e-15 {
        ax /= al;
        ay /= al;
        az /= al;
    }
    let initial_axis = V3::new(ax, ay, az);

    let mut u = initial_axis;
    let mut uncollided = 0.0_f64;
    let axis_for_offset = |offset: f64| -> V3 {
        let mut tx = socket_target.x - (tip_pos.x + nx.x * offset);
        let mut ty = socket_target.y - (tip_pos.y + nx.y * offset);
        let mut tz = socket_target.z - (tip_pos.z + nx.z * offset);
        let mut len_sq = tx * tx + ty * ty + tz * tz;
        if len_sq < 1e-6 {
            tx = ax;
            ty = ay;
            tz = az;
            len_sq = 1.0;
        }
        let tl = len_sq.sqrt();
        V3::new(tx / tl, ty / tl, tz / tl)
    };
    let mut converged = false;
    for i in 0..32 {
        let next_thickness = disk_thickness(nx, u, profile);
        let diff = (next_thickness - uncollided).abs();
        uncollided = next_thickness;
        u = axis_for_offset(uncollided);
        if i > 0 && diff <= 1e-13 {
            converged = true;
            break;
        }
    }
    if !converged {
        let neg_n = nx.mul(-1.0);
        let mut lo = 0.0;
        let axis_lo = axis_for_offset(0.0);
        let f_lo = disk_thickness(nx, axis_lo, profile) - lo;
        let mut hi = uncollided.max(disk_thickness(nx, neg_n, profile));
        let axis_hi = axis_for_offset(hi);
        let f_hi = disk_thickness(nx, axis_hi, profile) - hi;
        if f_lo >= 0.0 && f_hi <= 0.0 {
            for _ in 0..52 {
                let mid = 0.5 * (lo + hi);
                let axis_mid = axis_for_offset(mid);
                if disk_thickness(nx, axis_mid, profile) - mid >= 0.0 {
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
    uncollided = disk_thickness(nx, u, profile);

    let body_radius = profile.body_diameter_mm / 2.0;
    let raw_max = profile
        .max_standoff_mm
        .unwrap_or(DISK_DEFAULT_LEGACY_MAX_STANDOFF_MM);
    let base_max = if raw_max == DISK_DEFAULT_LEGACY_MAX_STANDOFF_MM {
        DISK_DEFAULT_CLAMPED_MAX_STANDOFF_MM
    } else {
        raw_max
    };
    let effective_min = uncollided;
    let thickness = if base_max <= effective_min + 1e-6 {
        effective_min
    } else {
        safe_offset(
            geom,
            tip_pos,
            nx,
            socket_target,
            body_radius,
            profile.contact_diameter_mm,
            effective_min,
            base_max,
        )
    };

    let cone_start = tip_pos.add(nx.mul(thickness));
    let mut fx = socket_target.x - cone_start.x;
    let mut fy = socket_target.y - cone_start.y;
    let mut fz = socket_target.z - cone_start.z;
    if fx * fx + fy * fy + fz * fz < 1e-6 {
        fx = ax;
        fy = ay;
        fz = az;
    }
    let fl = (fx * fx + fy * fy + fz * fz).sqrt();
    if fl > 1e-15 {
        fx /= fl;
        fy /= fl;
        fz /= fl;
    }
    let length_mm = 0.05_f64.max(fl);
    let final_normal = V3::new(fx, fy, fz);
    let disk_length_override = if thickness > uncollided + 1e-6 {
        Some(thickness)
    } else {
        None
    };
    let socket_pos = socket_position(
        tip_pos,
        final_normal,
        tip_normal_raw,
        length_mm,
        profile,
        disk_length_override,
    );
    DiskResult {
        normal: final_normal,
        socket_pos,
        length_mm,
        disk_length_override,
    }
}

fn cone_lean_deg(tip: V3, socket: V3) -> f64 {
    let horizontal = ((socket.x - tip.x).powi(2) + (socket.y - tip.y).powi(2)).sqrt();
    let vertical = (socket.z - tip.z).abs().max(0.001);
    horizontal.atan2(vertical) * 180.0 / PI
}

fn rendered_cone_lean_deg(axis: V3) -> f64 {
    let a = normalize_or_fallback(axis, V3::new(0.0, 0.0, -1.0));
    a.x.hypot(a.y).atan2(-a.z) * 180.0 / PI
}

fn is_rendered_side_wall(axis: V3) -> bool {
    rendered_cone_lean_deg(axis) > 75.0
}

fn cone_keeps_contact_highest(axis: V3, socket: V3, tip: V3, body_diameter_mm: f64) -> bool {
    let a = normalize_or_fallback(axis, V3::new(0.0, 0.0, -1.0));
    let rim_rise = (body_diameter_mm / 2.0) * a.x.hypot(a.y);
    socket.z + rim_rise <= tip.z + 1e-6
}

fn cone_clear(
    geom: &PreparedGeometry,
    tip: V3,
    normal: V3,
    surface_normal: V3,
    length_mm: f64,
    profile: &TipProfileInput,
    disk_override: Option<f64>,
) -> bool {
    let sweep_start = cone_start_of(tip, normal, surface_normal, profile, disk_override);
    let sweep_end = socket_position(tip, normal, surface_normal, length_mm, profile, disk_override);
    let start_radius = (profile.contact_diameter_mm / 2.0).max(0.001);
    let end_radius = (profile.body_diameter_mm / 2.0).max(0.001);
    cone_frustum_clear(geom, sweep_start, sweep_end, start_radius, end_radius)
}

#[derive(Clone, Copy)]
struct Candidate {
    normal: V3,
    socket_pos: V3,
    length_mm: f64,
    disk_override: Option<f64>,
    score: f64,
}

fn score_candidate(
    socket_pos: V3,
    desired_socket: V3,
    normal: V3,
    surface_normal: V3,
    desired_direction: V3,
    length_mm: f64,
    nominal_length: f64,
) -> f64 {
    let axis = normalize_vector_or_fallback(normal, surface_normal);
    let surface_penalty = (1.0 - clamp(axis.dot(surface_normal), -1.0, 1.0)) * 6.75;
    let desired_penalty = (1.0 - clamp(axis.dot(desired_direction), -1.0, 1.0)) * 0.35;
    let socket_penalty = socket_pos.distance(desired_socket) * 0.95;
    let extra = (length_mm - nominal_length).max(0.0);
    let extra_penalty = extra * 5.5 + extra * extra * 1.6;
    surface_penalty + desired_penalty + socket_penalty + extra_penalty
}

fn is_preferred(normal: V3, socket: V3, tip: V3, body_diameter: f64) -> bool {
    if cone_lean_deg(tip, socket) > MAX_PREFERRED_LEAN_DEG {
        return false;
    }
    if is_rendered_side_wall(normal) {
        return false;
    }
    cone_keeps_contact_highest(normal, socket, tip, body_diameter)
}

pub fn empty_response(status: u32, outcome: &str) -> BranchConeResponse {
    BranchConeResponse {
        status,
        outcome: outcome.to_string(),
        normal: None,
        socket_pos: None,
        length_mm: 0.0,
        disk_length_override: None,
        rerouted: false,
        blocked: false,
        selected: String::new(),
        candidates_tested: 0,
        solve_ms: 0.0,
    }
}

pub fn search_cached(cache_key: &str, request: &BranchConeRequest) -> BranchConeResponse {
    let start = std::time::Instant::now();
    let Some(geom) = get_query_geometry(cache_key) else {
        return empty_response(2, "native-cache-miss");
    };
    let mut response = search(&geom, request);
    response.solve_ms = start.elapsed().as_secs_f64() * 1000.0;
    response
}

pub(crate) fn search(geom: &PreparedGeometry, request: &BranchConeRequest) -> BranchConeResponse {
    let tip = V3::from_array(request.tip_pos);
    let tip_normal_raw = V3::from_array(request.tip_normal);
    let effective_axis = V3::from_array(request.effective_cone_axis);
    let profile = &request.tip_profile;

    let nominal_socket = socket_position(
        tip,
        effective_axis,
        tip_normal_raw,
        profile.length_mm,
        profile,
        None,
    );
    let direct = recompute_cone(geom, tip, tip_normal_raw, effective_axis, profile, nominal_socket);
    let direct_socket = direct.socket_pos;

    let surface_normal = normalize_vector_or_fallback(tip_normal_raw, V3::new(0.0, 0.0, 1.0));
    let disk_offset = direct.disk_length_override.unwrap_or(0.0);
    let cone_start = tip.add(tip_normal_raw.mul(disk_offset));
    let desired_socket = nominal_socket;
    let desired_vector = desired_socket.sub(cone_start);
    let desired_direction = normalize_vector_or_fallback(desired_vector, surface_normal);
    let nominal_length = profile.length_mm;

    let mut tangent_forward = desired_direction.sub(surface_normal.mul(desired_direction.dot(surface_normal)));
    if tangent_forward.length_sq() < 0.000001 {
        tangent_forward = V3::new(1.0, 0.0, 0.0).cross(surface_normal);
        if tangent_forward.length_sq() < 0.000001 {
            tangent_forward = V3::new(0.0, 1.0, 0.0).cross(surface_normal);
        }
    }
    tangent_forward = tangent_forward.normalize();
    let tangent_right = surface_normal.cross(tangent_forward).normalize();

    let mut best_candidate: Option<Candidate> = None;
    let mut best_preferred: Option<Candidate> = None;
    let mut tested = 0u32;
    let consider = |candidate: Candidate, best_candidate: &mut Option<Candidate>, best_preferred: &mut Option<Candidate>| {
        if best_candidate.map_or(true, |b| candidate.score < b.score) {
            *best_candidate = Some(candidate);
        }
        if is_preferred(candidate.normal, candidate.socket_pos, tip, profile.body_diameter_mm)
            && best_preferred.map_or(true, |b| candidate.score < b.score)
        {
            *best_preferred = Some(candidate);
        }
    };

    if cone_clear(
        geom,
        tip,
        direct.normal,
        tip_normal_raw,
        direct.length_mm,
        profile,
        direct.disk_length_override,
    ) {
        let score = score_candidate(
            direct_socket,
            desired_socket,
            direct.normal,
            surface_normal,
            desired_direction,
            direct.length_mm,
            nominal_length,
        );
        consider(
            Candidate {
                normal: direct.normal,
                socket_pos: direct_socket,
                length_mm: direct.length_mm,
                disk_override: direct.disk_length_override,
                score,
            },
            &mut best_candidate,
            &mut best_preferred,
        );
    }

    if let Some(pref) = best_preferred {
        if pref.score <= 1e-4 {
            return response_from(pref, pref.socket_pos, false, false, "direct", tested);
        }
    }

    for &polar_deg in &POLAR_DEG {
        let polar_rad = polar_deg.to_radians();
        let sin_polar = polar_rad.sin();
        let cos_polar = polar_rad.cos();
        let min_surface_penalty = (1.0 - cos_polar) * 6.75;
        if let Some(pref) = best_preferred {
            if min_surface_penalty >= pref.score - 1e-9 {
                break;
            }
        }
        let azimuths: &[f64] = if polar_deg == 0.0 {
            &AZIMUTH_DEG[..1]
        } else {
            &AZIMUTH_DEG
        };
        for &azimuth_deg in azimuths {
            let azimuth_rad = azimuth_deg.to_radians();
            let sin_azimuth = azimuth_rad.sin() * sin_polar;
            let cos_azimuth = azimuth_rad.cos() * sin_polar;
            let tangent_component = V3::new(
                tangent_forward.x * cos_azimuth + tangent_right.x * sin_azimuth,
                tangent_forward.y * cos_azimuth + tangent_right.y * sin_azimuth,
                tangent_forward.z * cos_azimuth + tangent_right.z * sin_azimuth,
            );
            let mut branch_axis = V3::new(
                surface_normal.x * cos_polar + tangent_component.x,
                surface_normal.y * cos_polar + tangent_component.y,
                surface_normal.z * cos_polar + tangent_component.z,
            );
            if branch_axis.length_sq() < 0.000001 {
                continue;
            }
            branch_axis = branch_axis.normalize();
            if branch_axis.dot(surface_normal) < 0.12 {
                continue;
            }
            let pre_surface = (1.0 - clamp(branch_axis.dot(surface_normal), -1.0, 1.0)) * 6.75;
            let pre_desired = (1.0 - clamp(branch_axis.dot(desired_direction), -1.0, 1.0)) * 0.35;
            for &stretch in &STRETCH {
                let candidate_length = nominal_length.max(nominal_length * stretch);
                let pre_extra = (candidate_length - nominal_length).max(0.0);
                if let Some(pref) = best_preferred {
                    if pre_surface + pre_desired + pre_extra * 5.5 + pre_extra * pre_extra * 1.6
                        >= pref.score - 1e-9
                    {
                        break;
                    }
                }
                let candidate_socket = cone_start.add(branch_axis.mul(candidate_length));
                let lean = cone_lean_deg(tip, candidate_socket);
                let candidate_score = pre_surface
                    + pre_desired
                    + candidate_socket.distance(desired_socket) * 0.95
                    + pre_extra * 5.5
                    + pre_extra * pre_extra * 1.6;
                let exceeds_preferred = lean > MAX_PREFERRED_LEAN_DEG || is_rendered_side_wall(branch_axis);
                if let Some(pref) = best_preferred {
                    if exceeds_preferred || candidate_score >= pref.score - 1e-9 {
                        continue;
                    }
                }
                if best_preferred.is_none() {
                    if let Some(cand) = best_candidate {
                        if exceeds_preferred && candidate_score >= cand.score - 1e-9 {
                            continue;
                        }
                    }
                }
                tested += 1;
                let cone = recompute_cone(
                    geom,
                    tip,
                    tip_normal_raw,
                    effective_axis,
                    profile,
                    candidate_socket,
                );
                if !cone_clear(
                    geom,
                    tip,
                    cone.normal,
                    tip_normal_raw,
                    cone.length_mm,
                    profile,
                    cone.disk_length_override,
                ) {
                    continue;
                }
                let score = score_candidate(
                    cone.socket_pos,
                    desired_socket,
                    cone.normal,
                    surface_normal,
                    desired_direction,
                    cone.length_mm,
                    nominal_length,
                );
                consider(
                    Candidate {
                        normal: cone.normal,
                        socket_pos: cone.socket_pos,
                        length_mm: cone.length_mm,
                        disk_override: cone.disk_length_override,
                        score,
                    },
                    &mut best_candidate,
                    &mut best_preferred,
                );
            }
        }
    }

    if best_preferred.is_none() {
        let cone = best_candidate.unwrap_or(Candidate {
            normal: direct.normal,
            socket_pos: direct_socket,
            length_mm: direct.length_mm,
            disk_override: direct.disk_length_override,
            score: 0.0,
        });
        return response_from(cone, cone.socket_pos, false, true, "blocked", tested);
    }
    let chosen = best_preferred.expect("preferred cone exists");
    let api_socket = chosen.socket_pos;
    let rerouted = (api_socket.x - direct_socket.x).abs() > 0.0001
        || (api_socket.y - direct_socket.y).abs() > 0.0001
        || (api_socket.z - direct_socket.z).abs() > 0.0001;
    response_from(chosen, api_socket, rerouted, false, "preferred", tested)
}

fn response_from(
    candidate: Candidate,
    socket_pos: V3,
    rerouted: bool,
    blocked: bool,
    selected: &str,
    tested: u32,
) -> BranchConeResponse {
    BranchConeResponse {
        status: 0,
        outcome: "ok".to_string(),
        normal: Some(candidate.normal.arr()),
        socket_pos: Some(socket_pos.arr()),
        length_mm: candidate.length_mm,
        disk_length_override: candidate.disk_override,
        rerouted,
        blocked,
        selected: selected.to_string(),
        candidates_tested: tested,
        solve_ms: 0.0,
    }
}
