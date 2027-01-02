//! Native port of `SmartPlacementV3` (`SmartPlacementV3.ts`),
//! `StandardPlacement` (`StandardPlacement.ts`), and `findGridJoint`
//! (`EscapeJointSearch.ts`).
//!
//! Pure read-only over `PreparedGeometry`, so batches of trunk routes execute
//! in parallel across all CPU cores with Rayon (`route_trunks_batch_par`).

use std::collections::HashMap;
use std::f64::consts::PI;

use rayon::prelude::*;
use serde::{Deserialize, Serialize};

use crate::router_search::{find_escape_joint, EscapeJointRequest, RootsOptions, SearchCounters};
use crate::PreparedGeometry;

use super::geometry::{
    self, calculate_disk_thickness, clamp_cone_axis_deviation_from_surface_normal,
    cone_keeps_contact_highest, is_contact_cone_blocked, max_cone_body_diameter_for_contact,
    resolve_cone_axis_policy, ConeSweep,
};
use super::protocol::{SupportTipProfile, Vec3};

const COLLISION_AVOIDANCE_MM: f64 = 0.48;
const ROOTS_DISK_SAFETY_MM: f64 = COLLISION_AVOIDANCE_MM;
const ROOTS_DISK_PERIMETER_SAMPLES: u32 = 16;
const MAX_BASE_SEARCH_RINGS: i32 = 4;
const GRID_BASE_SEARCH_RINGS: i32 = 0;
const MIN_VERTICAL_LEG_MM: f64 = 1.0;
const STRAIGHT_BASE_TOLERANCE_MM: f64 = 0.05;
const WALK_STEP_MM: f64 = 0.5;
const DIRECTION_COUNT: usize = 12;
const GRID_JOINT_NODE_BUDGET: usize = 24;
const ROUTED_DETOUR_SLACK_DEG: f64 = 10.0;
const MIN_ALLOWED_ROUTED_ANGLE_DEG: f64 = 15.0;
const CONE_DEVIATION_ANGLES_DEG: [f64; 3] = [10.0, 20.0, 30.0];
const CONE_DEVIATION_DIRECTION_COUNT: usize = 8;
const MAX_CONE_AXIS_DEVIATION_DEG: f64 = 30.0;
const TRUNK_DIAGONAL_LEAN_DEG: f64 = 45.0;
const SHORT_SPAN_DETOUR_MAX_LENGTH_MM: f64 = 3.0;
const SHORT_SPAN_DETOUR_MAX_ANGLE_DEG: f64 = 60.0;
const LENGTH_AWARE_TIGHTEN_START_MM: f64 = 5.0;
const LENGTH_AWARE_TIGHTEN_DEG_PER_MM: f64 = 3.0;
const MAX_PROBES: u32 = 900;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrunkRouteRequestDto {
    pub tip_pos: Vec3,
    pub tip_normal: Vec3,
    pub tip_profile: SupportTipProfile,
    pub roots_top_z: f64,
    pub shaft_diameter_mm: f64,
    pub roots_diameter_mm: f64,
    pub disk_height_mm: f64,
    pub cone_height_mm: f64,
    #[serde(default)]
    pub grid_enabled: bool,
    #[serde(default = "default_grid_spacing")]
    pub grid_spacing_mm: f64,
    #[serde(default = "default_min_routed_angle")]
    pub min_routed_trunk_angle_deg: f64,
    #[serde(default = "default_cone_angle_mode")]
    pub cone_angle_mode: String,
    #[serde(default = "default_adaptive_offset")]
    pub adaptive_cone_angle_offset_deg: f64,
    #[serde(default)]
    pub ignore_grid: bool,
    #[serde(default)]
    pub scoped_max_cone_axis_deviation_deg: Option<f64>,
    #[serde(default)]
    pub scoped_min_allowed_surface_angle_from_up_deg: Option<f64>,
}

fn default_grid_spacing() -> f64 {
    5.0
}
fn default_min_routed_angle() -> f64 {
    45.0
}
fn default_cone_angle_mode() -> String {
    "normal".to_string()
}
fn default_adaptive_offset() -> f64 {
    30.0
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrunkRouteResultDto {
    pub base_pos: Vec3,
    pub socket_pos: Vec3,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unsnapped_bottom_pos: Option<Vec3>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub snapped_node_key: Option<String>,
    pub joints: Vec<Vec3>,
    pub construction_joints: Vec<Vec3>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub angle: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cone_axis: Option<Vec3>,
    #[serde(default)]
    pub grid_ignored: bool,
    #[serde(default)]
    pub probes: u32,
    #[serde(default)]
    pub roots_checks: u32,
    #[serde(default)]
    pub roots_samples: u32,
}

fn js_round(v: f64) -> i64 {
    (v + 0.5).floor() as i64
}

fn normalize_or_fallback(v: Vec3, fallback: Vec3) -> Vec3 {
    let l2 = v.x * v.x + v.y * v.y + v.z * v.z;
    if l2 < 1e-10 {
        let fl = fallback.hypot();
        if fl > 0.0 {
            fallback.scale(1.0 / fl)
        } else {
            Vec3::new(0.0, 0.0, 1.0)
        }
    } else {
        v.scale(1.0 / l2.sqrt())
    }
}

fn cross(a: Vec3, b: Vec3) -> Vec3 {
    Vec3::new(
        a.y * b.z - a.z * b.y,
        a.z * b.x - a.x * b.z,
        a.x * b.y - a.y * b.x,
    )
}

fn dot(a: Vec3, b: Vec3) -> f64 {
    a.x * b.x + a.y * b.y + a.z * b.z
}

fn apply_axis_angle(v: Vec3, axis: Vec3, angle_rad: f64) -> Vec3 {
    let c = angle_rad.cos();
    let s = angle_rad.sin();
    let k_dot_v = dot(axis, v);
    let k_cross_v = cross(axis, v);
    Vec3::new(
        v.x * c + k_cross_v.x * s + axis.x * k_dot_v * (1.0 - c),
        v.y * c + k_cross_v.y * s + axis.y * k_dot_v * (1.0 - c),
        v.z * c + k_cross_v.z * s + axis.z * k_dot_v * (1.0 - c),
    )
}

fn get_socket_position(cone_start: Vec3, cone_axis: Vec3, tip_profile: &SupportTipProfile) -> Vec3 {
    let l = cone_axis.hypot();
    let ax = if l > 1e-12 {
        cone_axis.scale(1.0 / l)
    } else {
        Vec3::new(0.0, 0.0, -1.0)
    };
    Vec3::new(
        cone_start.x + ax.x * tip_profile.length_mm,
        cone_start.y + ax.y * tip_profile.length_mm,
        cone_start.z + ax.z * tip_profile.length_mm,
    )
}

fn distance_xy(a: Vec3, b: Vec3) -> f64 {
    (a.x - b.x).hypot(a.y - b.y)
}

fn distance_3d(a: Vec3, b: Vec3) -> f64 {
    (a - b).hypot()
}

fn segment_angle_from_vertical_deg(start: Vec3, end: Vec3) -> f64 {
    let horizontal = distance_xy(start, end);
    let vertical_drop = start.z - end.z;
    if vertical_drop <= 0.0 {
        return f64::INFINITY;
    }
    let from_horiz = vertical_drop.atan2(horizontal.max(0.0001)) * (180.0 / PI);
    90.0 - from_horiz
}

fn segment_satisfies_max_angle_from_vertical(start: Vec3, end: Vec3, max_deg: f64) -> bool {
    segment_angle_from_vertical_deg(start, end) <= max_deg
}

fn span_lean_from_vertical_deg(start: Vec3, end: Vec3) -> f64 {
    let lateral = distance_xy(start, end);
    let vertical = (end.z - start.z).abs();
    if vertical <= 1e-6 {
        return f64::INFINITY;
    }
    lateral.atan2(vertical) * (180.0 / PI)
}

pub(crate) fn get_length_aware_max_angle_from_vertical_deg(
    segment_length_mm: f64,
    base_max_deg: f64,
    floor_max_deg: f64,
) -> f64 {
    let short_span_max = base_max_deg.max(SHORT_SPAN_DETOUR_MAX_ANGLE_DEG);
    if segment_length_mm <= SHORT_SPAN_DETOUR_MAX_LENGTH_MM {
        return short_span_max;
    }
    if segment_length_mm <= LENGTH_AWARE_TIGHTEN_START_MM {
        let t = (segment_length_mm - SHORT_SPAN_DETOUR_MAX_LENGTH_MM)
            / (LENGTH_AWARE_TIGHTEN_START_MM - SHORT_SPAN_DETOUR_MAX_LENGTH_MM);
        return short_span_max + (base_max_deg - short_span_max) * t;
    }
    let excess = segment_length_mm - LENGTH_AWARE_TIGHTEN_START_MM;
    let tightened = base_max_deg - excess * LENGTH_AWARE_TIGHTEN_DEG_PER_MM;
    floor_max_deg.max(base_max_deg.min(tightened))
}

fn segment_satisfies_length_aware_max_angle_from_vertical(
    start: Vec3,
    end: Vec3,
    base_max_deg: f64,
    floor_max_deg: f64,
) -> bool {
    let len = distance_3d(start, end);
    let allowed = get_length_aware_max_angle_from_vertical_deg(len, base_max_deg, floor_max_deg);
    segment_satisfies_max_angle_from_vertical(start, end, allowed)
}

fn chain_holds_shape_rule(points: &[Vec3], clearance_mm: f64) -> bool {
    for i in 0..points.len().saturating_sub(1) {
        let start = points[i];
        let end = points[i + 1];
        if distance_xy(start, end) <= (clearance_mm * 0.5).max(0.05) {
            continue;
        }
        let span_mm = distance_3d(start, end);
        let allowance_deg = get_length_aware_max_angle_from_vertical_deg(
            span_mm,
            TRUNK_DIAGONAL_LEAN_DEG,
            TRUNK_DIAGONAL_LEAN_DEG,
        );
        if span_lean_from_vertical_deg(start, end) > allowance_deg + 0.05 {
            return false;
        }
    }
    true
}

fn build_direction_fan(preferred: Option<[f64; 2]>, count: usize) -> Vec<[f64; 2]> {
    let mut dirs = Vec::with_capacity(count);
    let base_angle = match preferred {
        Some([x, y]) => y.atan2(x),
        None => 0.0,
    };
    for i in 0..count {
        let offset = if i == 0 {
            0.0
        } else {
            let step = ((i + 1) / 2) as f64;
            let sign = if i % 2 == 1 { 1.0 } else { -1.0 };
            step * sign * 2.0 * PI / (count as f64)
        };
        let angle = base_angle + offset;
        dirs.push([angle.cos(), angle.sin()]);
    }
    dirs
}

fn build_cone_deviation_axes(
    tip_normal: Vec3,
    outward_hint: Vec3,
    scoped_max_dev_deg: Option<f64>,
) -> Vec<Vec3> {
    let l2 = tip_normal.x * tip_normal.x + tip_normal.y * tip_normal.y + tip_normal.z * tip_normal.z;
    if l2 < 1e-10 {
        return Vec::new();
    }
    let normal = tip_normal.scale(1.0 / l2.sqrt());
    let reference = if normal.z.abs() < 0.9 {
        Vec3::new(0.0, 0.0, 1.0)
    } else {
        Vec3::new(1.0, 0.0, 0.0)
    };
    let tx_raw = cross(reference, normal);
    let tx_len = tx_raw.hypot();
    let tangent_x = if tx_len > 0.0 {
        tx_raw.scale(1.0 / tx_len)
    } else {
        Vec3::new(1.0, 0.0, 0.0)
    };
    let ty_raw = cross(normal, tangent_x);
    let ty_len = ty_raw.hypot();
    let tangent_y = if ty_len > 0.0 {
        ty_raw.scale(1.0 / ty_len)
    } else {
        Vec3::new(0.0, 1.0, 0.0)
    };

    let h_dot_n = dot(outward_hint, normal);
    let hint = Vec3::new(
        outward_hint.x - normal.x * h_dot_n,
        outward_hint.y - normal.y * h_dot_n,
        outward_hint.z - normal.z * h_dot_n,
    );
    let preferred = if hint.x * hint.x + hint.y * hint.y + hint.z * hint.z > 1e-6 {
        [dot(hint, tangent_x), dot(hint, tangent_y)]
    } else {
        [1.0, 0.0]
    };

    let max_dev_deg = scoped_max_dev_deg.unwrap_or(MAX_CONE_AXIS_DEVIATION_DEG);
    let mut angles: Vec<f64> = CONE_DEVIATION_ANGLES_DEG.to_vec();
    if max_dev_deg > MAX_CONE_AXIS_DEVIATION_DEG {
        angles.push(max_dev_deg);
    }

    let fan = build_direction_fan(Some(preferred), CONE_DEVIATION_DIRECTION_COUNT);
    let mut axes = Vec::with_capacity(angles.len() * fan.len());
    for angle_deg in angles {
        let angle_rad = angle_deg.min(max_dev_deg) * (PI / 180.0);
        for [dx, dy] in &fan {
            let tilt = Vec3::new(
                tangent_x.x * dx + tangent_y.x * dy,
                tangent_x.y * dx + tangent_y.y * dy,
                tangent_x.z * dx + tangent_y.z * dy,
            );
            let rot_raw = cross(normal, tilt);
            let rot_len = rot_raw.hypot();
            let rot_axis = if rot_len > 0.0 {
                rot_raw.scale(1.0 / rot_len)
            } else {
                tangent_x
            };
            axes.push(apply_axis_angle(normal, rot_axis, angle_rad));
        }
    }
    axes
}

fn calculate_standard_placement(req: &TrunkRouteRequestDto) -> TrunkRouteResultDto {
    let normal = normalize_or_fallback(req.tip_normal, Vec3::new(0.0, 0.0, 1.0));
    let up = Vec3::new(0.0, 0.0, 1.0);
    let surface_angle_from_up_deg =
        (dot(normal, up).clamp(-1.0, 1.0)).acos() * (180.0 / PI);
    let policy_min_deg: f64 = if req.cone_angle_mode == "normal" {
        90.0
    } else {
        85.0
    };
    let effective_min_deg = match req.scoped_min_allowed_surface_angle_from_up_deg {
        Some(v) => policy_min_deg.min(v),
        None => policy_min_deg,
    };

    let mut cone_axis = resolve_cone_axis_policy(
        req.tip_normal,
        &req.cone_angle_mode,
        req.adaptive_cone_angle_offset_deg,
    );
    if let Some(max_dev) = req.scoped_max_cone_axis_deviation_deg {
        if surface_angle_from_up_deg < 95.0 {
            let horiz_len = req.tip_normal.x.hypot(req.tip_normal.y);
            if horiz_len > 1e-6 {
                let target_rad = 65.0 * (PI / 180.0);
                let target_axis = Vec3::new(
                    (req.tip_normal.x / horiz_len) * target_rad.sin(),
                    (req.tip_normal.y / horiz_len) * target_rad.sin(),
                    -target_rad.cos(),
                );
                cone_axis = clamp_cone_axis_deviation_from_surface_normal(
                    req.tip_normal,
                    target_axis,
                    max_dev,
                );
            }
        }
    }

    let mut error = None;
    let mut warning = None;
    if surface_angle_from_up_deg < effective_min_deg {
        error = Some("ANGLE_TOO_STEEP".to_string());
    } else if surface_angle_from_up_deg <= 115.0 {
        warning = Some("ANGLE_VERTICAL_WARNING".to_string());
    }

    let disk_thickness = if req.tip_profile.is_disk() {
        calculate_disk_thickness(req.tip_normal, cone_axis, &req.tip_profile)
    } else {
        0.0
    };
    let cone_start = Vec3::new(
        req.tip_pos.x + req.tip_normal.x * disk_thickness,
        req.tip_pos.y + req.tip_normal.y * disk_thickness,
        req.tip_pos.z + req.tip_normal.z * disk_thickness,
    );
    let socket_pos = get_socket_position(cone_start, cone_axis, &req.tip_profile);
    let base_pos = Vec3::new(socket_pos.x, socket_pos.y, 0.0);

    TrunkRouteResultDto {
        base_pos,
        socket_pos,
        unsnapped_bottom_pos: Some(base_pos),
        snapped_node_key: None,
        joints: Vec::new(),
        construction_joints: Vec::new(),
        error,
        warning,
        angle: Some(surface_angle_from_up_deg),
        cone_axis: Some(cone_axis),
        grid_ignored: false,
        probes: 0,
        roots_checks: 0,
        roots_samples: 0,
    }
}

#[derive(Clone, Copy)]
struct ConeCandidate {
    socket_pos: Vec3,
    cone_axis: Vec3,
    cone_start_pos: Vec3,
}

struct GridJointResult {
    joint: Option<(Vec3, f64, f64)>,
    probes: u32,
}

#[allow(clippy::too_many_arguments)]
fn find_grid_joint(
    geom: &PreparedGeometry,
    socket_pos: Vec3,
    root_top_z: f64,
    clearance_mm: f64,
    spacing_mm: f64,
    max_lateral_mm: f64,
    lean_deg: f64,
    min_vertical_leg_mm: f64,
    max_node_count: usize,
    preferred_dir: Option<[f64; 2]>,
    base_fits: &mut dyn FnMut(f64, f64) -> bool,
) -> GridJointResult {
    let mut probes = 0u32;
    let eff_max_lat = max_lateral_mm.min(socket_pos.z - root_top_z - min_vertical_leg_mm);
    if !(eff_max_lat > 0.0) || !(spacing_mm > 0.0) {
        return GridJointResult { joint: None, probes };
    }
    let origin_x = (js_round(socket_pos.x / spacing_mm) as f64) * spacing_mm;
    let origin_y = (js_round(socket_pos.y / spacing_mm) as f64) * spacing_mm;
    let preferred_angle = preferred_dir.map(|[dx, dy]| dy.atan2(dx));
    let max_rings = (eff_max_lat / spacing_mm).ceil() as i32;
    let tan_lean = (lean_deg * (PI / 180.0)).tan();
    let mut tested = 0usize;

    for ring in 0..=max_rings {
        let mut offsets: Vec<(i32, i32, f64)> = Vec::new();
        for ix in -ring..=ring {
            for iy in -ring..=ring {
                if ring > 0 && ix.abs() != ring && iy.abs() != ring {
                    continue;
                }
                let dx = origin_x + (ix as f64) * spacing_mm - socket_pos.x;
                let dy = origin_y + (iy as f64) * spacing_mm - socket_pos.y;
                let deviation = match preferred_angle {
                    None => 0.0,
                    Some(_) if dx.abs() < 1e-9 && dy.abs() < 1e-9 => 0.0,
                    Some(pa) => {
                        let diff = dy.atan2(dx) - pa;
                        diff.sin().atan2(diff.cos()).abs()
                    }
                };
                offsets.push((ix, iy, deviation));
            }
        }
        offsets.sort_by(|a, b| a.2.total_cmp(&b.2));

        for (ix, iy, _) in offsets {
            let x = origin_x + (ix as f64) * spacing_mm;
            let y = origin_y + (iy as f64) * spacing_mm;
            let lateral_mm = (x - socket_pos.x).hypot(y - socket_pos.y);
            if lateral_mm <= eff_max_lat {
                if probes >= MAX_PROBES {
                    return GridJointResult { joint: None, probes };
                }
                let drop_mm = lateral_mm / tan_lean;
                let z = socket_pos.z - drop_mm;
                if z > root_top_z + min_vertical_leg_mm {
                    let joint = Vec3::new(x, y, z);
                    probes += 1;
                    let seg_clear = !geom.segment_blocked(
                        socket_pos.x,
                        socket_pos.y,
                        socket_pos.z,
                        joint.x,
                        joint.y,
                        joint.z,
                        clearance_mm,
                    );
                    if seg_clear {
                        probes += 1;
                        let col_clear =
                            !geom.column_blocked(x, y, z, root_top_z, clearance_mm);
                        if col_clear && base_fits(x, y) {
                            return GridJointResult {
                                joint: Some((joint, lean_deg, lateral_mm)),
                                probes,
                            };
                        }
                    }
                }
            }
            tested += 1;
            if tested >= max_node_count {
                return GridJointResult { joint: None, probes };
            }
        }
    }

    GridJointResult { joint: None, probes }
}

fn grid_node_key_from_xy(x: f64, y: f64, spacing_mm: f64) -> (i64, i64) {
    (js_round(x / spacing_mm), js_round(y / spacing_mm))
}

struct ResolvedBase {
    base_pos: Vec3,
    root_top_target: Vec3,
    node_key: Option<String>,
}

#[allow(clippy::too_many_arguments)]
fn resolve_base(
    geom: &PreparedGeometry,
    preferred_xy: (f64, f64),
    last_segment_start: Vec3,
    root_top_z: f64,
    spacing_mm: f64,
    grid_enabled: bool,
    max_search_rings: i32,
    clearance_mm: f64,
    base_fits: &mut dyn FnMut(f64, f64) -> bool,
) -> Option<ResolvedBase> {
    let mut best: Option<(ResolvedBase, f64)> = None;
    if !grid_enabled {
        let (x, y) = preferred_xy;
        if !base_fits(x, y) {
            return None;
        }
        let base_pos = Vec3::new(x, y, 0.0);
        let root_top_target = Vec3::new(x, y, root_top_z);
        if geom.segment_blocked(
            last_segment_start.x,
            last_segment_start.y,
            last_segment_start.z,
            root_top_target.x,
            root_top_target.y,
            root_top_target.z,
            clearance_mm,
        ) {
            return None;
        }
        return Some(ResolvedBase {
            base_pos,
            root_top_target,
            node_key: None,
        });
    }

    let (cx, cy) = grid_node_key_from_xy(preferred_xy.0, preferred_xy.1, spacing_mm);
    for ring in 0..=max_search_rings {
        for dx in -ring..=ring {
            for dy in -ring..=ring {
                if dx.abs().max(dy.abs()) != ring {
                    continue;
                }
                let gx = cx + dx as i64;
                let gy = cy + dy as i64;
                let x = gx as f64 * spacing_mm;
                let y = gy as f64 * spacing_mm;
                if !base_fits(x, y) {
                    continue;
                }
                let base_pos = Vec3::new(x, y, 0.0);
                let root_top_target = Vec3::new(x, y, root_top_z);
                if geom.segment_blocked(
                    last_segment_start.x,
                    last_segment_start.y,
                    last_segment_start.z,
                    root_top_target.x,
                    root_top_target.y,
                    root_top_target.z,
                    clearance_mm,
                ) {
                    continue;
                }
                let lateral = (x - last_segment_start.x).hypot(y - last_segment_start.y);
                if best.as_ref().map_or(true, |(_, bl)| lateral < *bl) {
                    best = Some((
                        ResolvedBase {
                            base_pos,
                            root_top_target,
                            node_key: Some(format!("{gx},{gy}")),
                        },
                        lateral,
                    ));
                }
            }
        }
    }
    best.map(|(b, _)| b)
}

/// Exact port of `calculateSmartPlacementV3` (`SmartPlacementV3.ts`).
pub(crate) fn calculate_smart_placement_v3(
    geom: &PreparedGeometry,
    req: &TrunkRouteRequestDto,
) -> TrunkRouteResultDto {
    let standard = calculate_standard_placement(req);
    if standard.error.is_some() {
        return standard;
    }

    let root_top_z = req.roots_top_z;
    let shaft_radius = req.shaft_diameter_mm * 0.5;
    let clearance_mm = shaft_radius + COLLISION_AVOIDANCE_MM;
    let roots_radius = req.roots_diameter_mm * 0.5;
    let disk_height = req.disk_height_mm;
    let cone_height = req.cone_height_mm;
    let spacing_mm = req.grid_spacing_mm;
    let ignored_grid = req.grid_enabled && req.ignore_grid;
    let grid_enabled = req.grid_enabled && !req.ignore_grid;

    let roots_opts = RootsOptions {
        disk_height_mm: disk_height,
        cone_height_mm: cone_height,
        roots_radius_mm: roots_radius,
        shaft_radius_mm: shaft_radius,
        safety_mm: ROOTS_DISK_SAFETY_MM,
        perimeter_samples: ROOTS_DISK_PERIMETER_SAMPLES,
    };

    let mut counters = SearchCounters::default();
    let mut roots_memo: HashMap<(i64, i64), bool> = HashMap::new();
    let mut cone_gate_memo: HashMap<[i64; 6], bool> = HashMap::new();
    let mut total_probes = 0u32;

    let mut roots_blocked_at = |x: f64, y: f64, counters: &mut SearchCounters| -> bool {
        let key = (js_round(x / 0.05), js_round(y / 0.05));
        if let Some(&cached) = roots_memo.get(&key) {
            return cached;
        }
        let blocked = geom.roots_volume_blocked(x, y, &roots_opts, counters);
        roots_memo.insert(key, blocked);
        blocked
    };

    let mut contact_cone_blocked_at = |cone_start: Vec3, socket_pos: Vec3| -> bool {
        let key = [
            js_round(cone_start.x * 100.0),
            js_round(cone_start.y * 100.0),
            js_round(cone_start.z * 100.0),
            js_round(socket_pos.x * 100.0),
            js_round(socket_pos.y * 100.0),
            js_round(socket_pos.z * 100.0),
        ];
        if let Some(&cached) = cone_gate_memo.get(&key) {
            return cached;
        }
        let blocked = is_contact_cone_blocked(
            geom,
            &ConeSweep {
                start: cone_start,
                end: socket_pos,
                start_radius: req.tip_profile.contact_diameter_mm * 0.5,
                end_radius: req.tip_profile.body_diameter_mm * 0.5,
            },
        );
        cone_gate_memo.insert(key, blocked);
        blocked
    };

    let has_scoped = req.scoped_max_cone_axis_deviation_deg.is_some()
        || req.scoped_min_allowed_surface_angle_from_up_deg.is_some();
    let max_dev_deg = req
        .scoped_max_cone_axis_deviation_deg
        .unwrap_or(MAX_CONE_AXIS_DEVIATION_DEG);

    let cone_keeps_contact_on_top = |cone_axis: Vec3, socket_pos: Vec3| -> bool {
        let eff_body = if has_scoped {
            req.tip_profile.contact_diameter_mm.max(
                req.tip_profile.body_diameter_mm.min(
                    max_cone_body_diameter_for_contact(cone_axis, socket_pos, req.tip_pos) - 0.01,
                ),
            )
        } else {
            req.tip_profile.body_diameter_mm
        };
        cone_keeps_contact_highest(cone_axis, socket_pos, req.tip_pos, eff_body)
    };

    let cone_axis_hint = standard.cone_axis.unwrap_or(req.tip_normal);
    let resolve_cone = |socket_pos: Vec3,
                        first_joint: Option<Vec3>,
                        contact_cone_blocked: &mut dyn FnMut(Vec3, Vec3) -> bool|
     -> ConeCandidate {
        let disk_thickness = if req.tip_profile.is_disk() {
            calculate_disk_thickness(req.tip_normal, cone_axis_hint, &req.tip_profile)
        } else {
            0.0
        };
        let cone_start_pos = Vec3::new(
            req.tip_pos.x + req.tip_normal.x * disk_thickness,
            req.tip_pos.y + req.tip_normal.y * disk_thickness,
            req.tip_pos.z + req.tip_normal.z * disk_thickness,
        );
        if let Some(fj) = first_joint {
            let delta = fj - cone_start_pos;
            let dl = delta.hypot();
            let desired = if dl > 0.0 {
                delta.scale(1.0 / dl)
            } else {
                cone_axis_hint
            };
            let aligned_axis = clamp_cone_axis_deviation_from_surface_normal(
                req.tip_normal,
                desired,
                max_dev_deg,
            );
            let aligned_socket = get_socket_position(cone_start_pos, aligned_axis, &req.tip_profile);
            let cone_blocked = geom.exact_signed_distance_at(
                aligned_socket.x,
                aligned_socket.y,
                aligned_socket.z,
                clearance_mm + 0.5,
            ) < clearance_mm;
            if !cone_blocked
                && !contact_cone_blocked(cone_start_pos, aligned_socket)
                && !geom.segment_blocked(
                    aligned_socket.x,
                    aligned_socket.y,
                    aligned_socket.z,
                    fj.x,
                    fj.y,
                    fj.z,
                    clearance_mm,
                )
                && cone_keeps_contact_on_top(aligned_axis, aligned_socket)
            {
                return ConeCandidate {
                    socket_pos: aligned_socket,
                    cone_axis: aligned_axis,
                    cone_start_pos,
                };
            }
        }
        let d = socket_pos - cone_start_pos;
        let dl = d.hypot();
        let fallback_axis = if dl > 0.0 {
            d.scale(1.0 / dl)
        } else {
            cone_axis_hint
        };
        ConeCandidate {
            socket_pos,
            cone_axis: fallback_axis,
            cone_start_pos,
        }
    };

    let socket_pos = standard.socket_pos;
    let vertical_span_mm = (socket_pos.z - root_top_z).max(0.0);
    let max_lateral_mm = 72.0_f64.min(48.0_f64.max(vertical_span_mm * 2.5));

    let straight_cone = resolve_cone(socket_pos, None, &mut contact_cone_blocked_at);
    let dev_axes = build_cone_deviation_axes(
        req.tip_normal,
        cone_axis_hint,
        req.scoped_max_cone_axis_deviation_deg,
    );
    let mut straight_candidates: Vec<(ConeCandidate, bool)> =
        Vec::with_capacity(1 + dev_axes.len());
    straight_candidates.push((straight_cone, false));
    for axis in &dev_axes {
        straight_candidates.push((
            ConeCandidate {
                socket_pos: get_socket_position(straight_cone.cone_start_pos, *axis, &req.tip_profile),
                cone_axis: *axis,
                cone_start_pos: straight_cone.cone_start_pos,
            },
            true,
        ));
    }

    // 1. Straight drop candidates.
    for &(cand, _) in &straight_candidates {
        if contact_cone_blocked_at(cand.cone_start_pos, cand.socket_pos) {
            continue;
        }
        if !cone_keeps_contact_on_top(cand.cone_axis, cand.socket_pos) {
            continue;
        }
        let col_top_z = (root_top_z + 0.5).max(cand.socket_pos.z - req.tip_profile.length_mm.max(0.0));
        if geom.segment_blocked(
            cand.socket_pos.x,
            cand.socket_pos.y,
            col_top_z,
            cand.socket_pos.x,
            cand.socket_pos.y,
            root_top_z,
            clearance_mm,
        ) {
            continue;
        }
        if roots_blocked_at(cand.socket_pos.x, cand.socket_pos.y, &mut counters) {
            continue;
        }
        let base = resolve_base(
            geom,
            (cand.socket_pos.x, cand.socket_pos.y),
            cand.socket_pos,
            root_top_z,
            spacing_mm,
            grid_enabled,
            if grid_enabled {
                GRID_BASE_SEARCH_RINGS
            } else {
                MAX_BASE_SEARCH_RINGS
            },
            clearance_mm,
            &mut |x, y| !roots_blocked_at(x, y, &mut counters),
        );
        let Some(base) = base else {
            continue;
        };
        let base_under_socket = (base.base_pos.x - cand.socket_pos.x)
            .hypot(base.base_pos.y - cand.socket_pos.y)
            <= STRAIGHT_BASE_TOLERANCE_MM;
        if !base_under_socket {
            continue;
        }
        if grid_enabled
            && !chain_holds_shape_rule(&[cand.socket_pos, base.root_top_target], clearance_mm)
        {
            let mut retry_req = req.clone();
            retry_req.ignore_grid = true;
            return calculate_smart_placement_v3(geom, &retry_req);
        }
        return TrunkRouteResultDto {
            base_pos: base.base_pos,
            socket_pos: cand.socket_pos,
            unsnapped_bottom_pos: Some(cand.socket_pos),
            snapped_node_key: base.node_key,
            joints: Vec::new(),
            construction_joints: Vec::new(),
            error: None,
            warning: standard.warning,
            angle: standard.angle,
            cone_axis: Some(cand.cone_axis),
            grid_ignored: ignored_grid,
            probes: total_probes,
            roots_checks: counters.roots_checks,
            roots_samples: counters.roots_samples,
        };
    }

    // 2. Routed: one diagonal + vertical leg.
    let configured_routed_angle_deg =
        MIN_ALLOWED_ROUTED_ANGLE_DEG.max(90.0 - req.min_routed_trunk_angle_deg);
    let outward_len_sq = cone_axis_hint.x * cone_axis_hint.x + cone_axis_hint.y * cone_axis_hint.y;
    let preferred_outward = if outward_len_sq > 1e-6 {
        Some([cone_axis_hint.x, cone_axis_hint.y])
    } else {
        None
    };
    let direction_fan = if !grid_enabled {
        build_direction_fan(preferred_outward, DIRECTION_COUNT)
    } else {
        Vec::new()
    };
    let lean_rad = TRUNK_DIAGONAL_LEAN_DEG * (PI / 180.0);
    let sin_lean = lean_rad.sin();
    let cos_lean = lean_rad.cos();

    for &(socket_cand, deviated) in &straight_candidates {
        let start_socket = socket_cand.socket_pos;
        if contact_cone_blocked_at(socket_cand.cone_start_pos, start_socket) {
            continue;
        }
        if !cone_keeps_contact_on_top(socket_cand.cone_axis, start_socket) {
            continue;
        }

        let found_joint: Option<(Vec3, f64)> = if grid_enabled {
            let res = find_grid_joint(
                geom,
                start_socket,
                root_top_z,
                clearance_mm,
                spacing_mm,
                max_lateral_mm,
                TRUNK_DIAGONAL_LEAN_DEG,
                0.25,
                GRID_JOINT_NODE_BUDGET,
                preferred_outward,
                &mut |x, y| !roots_blocked_at(x, y, &mut counters),
            );
            total_probes += res.probes;
            res.joint.map(|(j, lean, _)| (j, lean))
        } else {
            let esc_req = EscapeJointRequest {
                cache_key: String::new(),
                socket: [start_socket.x, start_socket.y, start_socket.z],
                root_top_z,
                clearance_mm,
                max_lateral_mm,
                step_mm: WALK_STEP_MM,
                lean_deg: TRUNK_DIAGONAL_LEAN_DEG,
                sin_lean,
                cos_lean,
                min_vertical_leg_mm: MIN_VERTICAL_LEG_MM,
                directions: direction_fan.clone(),
                roots: roots_opts.clone(),
            };
            let res = find_escape_joint(geom, &esc_req);
            total_probes += res.probes;
            counters.roots_checks += res.counters.roots_checks;
            counters.roots_samples += res.counters.roots_samples;
            res.joint.map(|bj| {
                (
                    Vec3::new(bj.joint[0], bj.joint[1], bj.joint[2]),
                    bj.lean_from_vertical_deg,
                )
            })
        };

        let Some((joint_pos, joint_lean_deg)) = found_joint else {
            if grid_enabled {
                let mut retry_req = req.clone();
                retry_req.ignore_grid = true;
                return calculate_smart_placement_v3(geom, &retry_req);
            }
            continue;
        };

        let cone = resolve_cone(start_socket, Some(joint_pos), &mut contact_cone_blocked_at);
        let max_diag_deg = (if deviated {
            TRUNK_DIAGONAL_LEAN_DEG
        } else {
            joint_lean_deg
        }) + 0.05;
        if contact_cone_blocked_at(cone.cone_start_pos, cone.socket_pos) {
            continue;
        }
        if geom.segment_blocked(
            cone.socket_pos.x,
            cone.socket_pos.y,
            cone.socket_pos.z,
            joint_pos.x,
            joint_pos.y,
            joint_pos.z,
            clearance_mm,
        ) {
            continue;
        }
        if !segment_satisfies_max_angle_from_vertical(cone.socket_pos, joint_pos, max_diag_deg) {
            continue;
        }

        let Some(base) = resolve_base(
            geom,
            (joint_pos.x, joint_pos.y),
            joint_pos,
            root_top_z,
            spacing_mm,
            grid_enabled,
            if grid_enabled {
                GRID_BASE_SEARCH_RINGS
            } else {
                MAX_BASE_SEARCH_RINGS
            },
            clearance_mm,
            &mut |x, y| !roots_blocked_at(x, y, &mut counters),
        ) else {
            continue;
        };

        let vertical_leg_ok = !geom.segment_blocked(
            joint_pos.x,
            joint_pos.y,
            joint_pos.z,
            base.root_top_target.x,
            base.root_top_target.y,
            base.root_top_target.z,
            clearance_mm,
        ) && segment_satisfies_length_aware_max_angle_from_vertical(
            joint_pos,
            base.root_top_target,
            89.0_f64.min(configured_routed_angle_deg + ROUTED_DETOUR_SLACK_DEG),
            configured_routed_angle_deg,
        );
        if !vertical_leg_ok {
            continue;
        }

        if grid_enabled
            && !chain_holds_shape_rule(
                &[cone.socket_pos, joint_pos, base.root_top_target],
                clearance_mm,
            )
        {
            let mut retry_req = req.clone();
            retry_req.ignore_grid = true;
            return calculate_smart_placement_v3(geom, &retry_req);
        }

        return TrunkRouteResultDto {
            base_pos: base.base_pos,
            socket_pos: cone.socket_pos,
            unsnapped_bottom_pos: Some(Vec3::new(joint_pos.x, joint_pos.y, 0.0)),
            snapped_node_key: base.node_key,
            joints: vec![joint_pos],
            construction_joints: Vec::new(),
            error: None,
            warning: standard.warning,
            angle: standard.angle,
            cone_axis: Some(cone.cone_axis),
            grid_ignored: ignored_grid,
            probes: total_probes,
            roots_checks: counters.roots_checks,
            roots_samples: counters.roots_samples,
        };
    }

    let _ = geometry::MAX_CONE_AXIS_DEVIATION_FROM_SURFACE_NORMAL_DEG;
    TrunkRouteResultDto {
        error: Some("COLLISION_WITH_MODEL".to_string()),
        probes: total_probes,
        roots_checks: counters.roots_checks,
        roots_samples: counters.roots_samples,
        ..standard
    }
}

/// Evaluate a batch of trunk routes in parallel across all CPU cores via Rayon.
pub(crate) fn route_trunks_batch_par(
    geom: &PreparedGeometry,
    requests: &[TrunkRouteRequestDto],
) -> Vec<TrunkRouteResultDto> {
    if requests.len() < 4 {
        return requests
            .iter()
            .map(|r| calculate_smart_placement_v3(geom, r))
            .collect();
    }
    requests
        .par_iter()
        .map(|r| calculate_smart_placement_v3(geom, r))
        .collect()
}
