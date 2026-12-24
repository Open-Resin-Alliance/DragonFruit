//! Native port of `buildTrunkData` / `buildTrunkDataFromPlacement`
//! (`src/supports/SupportTypes/Trunk/trunkBuilder.ts`).

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::geometry::{self, PreparedGeometry};
use super::protocol::{
    ContactConeEntity, RootEntity, SegmentEntity, SupportTipProfile, Vec3,
};
use super::trunk_router::{self, TrunkRouteRequestDto, TrunkRouteResultDto};
use crate::PreparedGeometry as GeometryRef;

const JOINT_CHAIN_Z_EPSILON: f64 = 0.0001;
const BUILD_PLATE_Z_EPSILON_MM: f64 = 1e-6;
const JOINT_DIAMETER_OFFSET_MM: f64 = 0.1;
const MIN_INSERTED_BASE_SEGMENT_MM: f64 = 1.0;
const MIN_INSERTED_TRANSITION_SEGMENT_MM: f64 = 0.5;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildTrunkRequestDto {
    pub model_id: String,
    pub tip_pos: Vec3,
    pub tip_normal: Vec3,
    pub tip_profile: SupportTipProfile,
    #[serde(default)]
    pub placement: Option<TrunkRouteResultDto>,
    pub route: TrunkRouteRequestDto,
    /// `overrides?.shaftDiameterMm ?? settings.shaft.diameterMm`
    pub shaft_diameter_mm: f64,
    pub roots_diameter_mm: f64,
    pub disk_height_mm: f64,
    pub cone_height_mm: f64,
    #[serde(default)]
    pub tip_disk_length_override_mm: Option<f64>,
    #[serde(default)]
    pub is_small_island: bool,
    #[serde(default)]
    pub edge_safeguards: bool,
    #[serde(default)]
    pub grid_enabled: bool,
    #[serde(default)]
    pub settings_code_hex: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BuiltRootDto {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    pub transform: BuiltTransformDto,
    pub diameter: f64,
    pub disk_height: f64,
    pub cone_height: f64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BuiltTransformDto {
    pub pos: Vec3,
    pub rot: BuiltRotDto,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BuiltRotDto {
    pub x: f64,
    pub y: f64,
    pub z: f64,
    pub w: f64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BuiltTrunkDto {
    pub id: String,
    pub type_id: String,
    pub model_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub settings_code_hex: Option<String>,
    pub root_id: String,
    pub base_diameter_mm: f64,
    pub segments: Vec<SegmentEntity>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub contact_cone: Option<ContactConeEntity>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BuiltTrunkRouteDto {
    pub kind: String,
    pub base_pos: Vec3,
    pub socket_pos: Vec3,
    pub unsnapped_bottom_pos: Vec3,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub snapped_node_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub snapped_root_pos: Option<Vec3>,
    pub joints: Vec<Vec3>,
    pub construction_joints: Vec<Vec3>,
    pub validity: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub snapped_validity: Option<String>,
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
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildTrunkResultDto {
    pub root: BuiltRootDto,
    pub trunk: BuiltTrunkDto,
    pub route: BuiltTrunkRouteDto,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
    #[serde(default)]
    pub stagnated: bool,
    #[serde(default)]
    pub exhausted_budget: bool,
}

fn vec_add(a: Vec3, b: Vec3) -> Vec3 {
    Vec3::new(a.x + b.x, a.y + b.y, a.z + b.z)
}

fn vec_scale(a: Vec3, s: f64) -> Vec3 {
    Vec3::new(a.x * s, a.y * s, a.z * s)
}

fn vec_len(a: Vec3) -> f64 {
    (a.x * a.x + a.y * a.y + a.z * a.z).sqrt()
}

fn socket_position(contact_pos: Vec3, normal: Vec3, profile: &SupportTipProfile) -> Vec3 {
    vec_add(contact_pos, vec_scale(normal, profile.length_mm))
}

fn get_final_socket_position(cone: &ContactConeEntity) -> Vec3 {
    geometry::get_final_socket_position(cone)
}

fn cone_lowest_z(cone: &ContactConeEntity) -> f64 {
    let profile = &cone.profile;
    let surface_normal = cone.surface_normal.unwrap_or(cone.normal);
    let thickness = if profile.profile_type.as_deref() == Some("disk") || profile.max_standoff_mm.is_some() {
        cone.disk_length_override.unwrap_or_else(|| {
            geometry::calculate_disk_thickness(surface_normal, cone.normal, profile)
        })
    } else {
        0.0
    };
    let start_z = cone.pos.z + surface_normal.z * thickness;
    let contact_radius = profile.contact_diameter_mm / 2.0;
    let body_radius = profile.body_diameter_mm / 2.0;
    let axis_radial_z = (1.0 - cone.normal.z * cone.normal.z).max(0.0).sqrt();
    let mut lowest = (start_z - contact_radius)
        .min(start_z - contact_radius * axis_radial_z)
        .min(start_z + cone.normal.z * profile.length_mm - body_radius * axis_radial_z);
    if profile.profile_type.as_deref() == Some("disk") || profile.max_standoff_mm.is_some() {
        let surface_radial_z = (1.0 - surface_normal.z * surface_normal.z).max(0.0).sqrt();
        let disk_back = cone.pos.z - surface_normal.z * profile.penetration_mm.max(0.0);
        lowest = lowest.min(disk_back.min(start_z) - contact_radius * surface_radial_z);
    }
    lowest
}

fn ascending_joint_penalty(joints: &[Vec3], lower_bound_z: f64, upper_bound_z: f64) -> f64 {
    let mut penalty = 0.0;
    let mut previous_z = lower_bound_z;
    for joint in joints {
        if joint.z <= previous_z + JOINT_CHAIN_Z_EPSILON {
            penalty += (previous_z + JOINT_CHAIN_Z_EPSILON) - joint.z + 1.0;
        }
        if joint.z >= upper_bound_z - JOINT_CHAIN_Z_EPSILON {
            penalty += joint.z - (upper_bound_z - JOINT_CHAIN_Z_EPSILON) + 1.0;
        }
        previous_z = previous_z.max(joint.z);
    }
    penalty
}

fn orient_joints_base_to_socket(joints: &[Vec3], lower_bound_z: f64, upper_bound_z: f64) -> Vec<Vec3> {
    if joints.len() < 2 {
        return joints.to_vec();
    }
    let forward = joints.to_vec();
    let mut reversed = joints.to_vec();
    reversed.reverse();
    let forward_penalty = ascending_joint_penalty(&forward, lower_bound_z, upper_bound_z);
    let reversed_penalty = ascending_joint_penalty(&reversed, lower_bound_z, upper_bound_z);
    if reversed_penalty < forward_penalty {
        reversed
    } else {
        forward
    }
}

fn filter_strictly_ascending(joints: &[Vec3], lower_bound_z: f64, upper_bound_z: f64) -> Vec<Vec3> {
    let mut result = Vec::new();
    let mut previous_z = lower_bound_z;
    for joint in joints {
        if joint.z <= previous_z + JOINT_CHAIN_Z_EPSILON {
            continue;
        }
        if joint.z >= upper_bound_z - JOINT_CHAIN_Z_EPSILON {
            continue;
        }
        result.push(*joint);
        previous_z = joint.z;
    }
    result
}

fn normalize_trunk_joint_chain(
    root_top_z: f64,
    socket_pos: Vec3,
    route_joints: &[Vec3],
    construction_joints: &[Vec3],
) -> (Vec<Vec3>, Vec<Vec3>) {
    let oriented_construction =
        orient_joints_base_to_socket(construction_joints, root_top_z, socket_pos.z);
    let normalized_construction =
        filter_strictly_ascending(&oriented_construction, root_top_z, socket_pos.z);
    let route_lower_bound_z = normalized_construction
        .last()
        .map_or(root_top_z, |joint| joint.z);
    let oriented_route = orient_joints_base_to_socket(route_joints, route_lower_bound_z, socket_pos.z);
    let normalized_route =
        filter_strictly_ascending(&oriented_route, route_lower_bound_z, socket_pos.z);
    (normalized_route, normalized_construction)
}

fn with_central_straight_support_joint(base_pos: Vec3, root_top_z: f64, socket_pos: Vec3) -> Vec<Vec3> {
    let available_rise = socket_pos.z - root_top_z;
    if available_rise <= MIN_INSERTED_TRANSITION_SEGMENT_MM + MIN_INSERTED_BASE_SEGMENT_MM {
        return Vec::new();
    }
    let min_joint_z = root_top_z + MIN_INSERTED_BASE_SEGMENT_MM;
    let max_joint_z = socket_pos.z - MIN_INSERTED_TRANSITION_SEGMENT_MM;
    let preferred = root_top_z + available_rise * 0.65;
    let joint_z = preferred.min(max_joint_z).max(min_joint_z);
    vec![Vec3::new(base_pos.x, base_pos.y, joint_z)]
}

fn normalize_first_construction_joint(
    base_pos: Vec3,
    root_top_z: f64,
    socket_pos: Vec3,
    route_joints: &[Vec3],
    construction_joints: &[Vec3],
) -> Vec<Vec3> {
    if !construction_joints.is_empty() {
        return construction_joints.to_vec();
    }
    if !route_joints.is_empty() {
        return Vec::new();
    }
    let available_rise = socket_pos.z - root_top_z;
    if available_rise <= MIN_INSERTED_TRANSITION_SEGMENT_MM + MIN_INSERTED_BASE_SEGMENT_MM {
        return Vec::new();
    }
    let min_joint_z = root_top_z + MIN_INSERTED_BASE_SEGMENT_MM;
    let max_joint_z = socket_pos.z - MIN_INSERTED_TRANSITION_SEGMENT_MM;
    let preferred = root_top_z + available_rise * 0.65;
    let joint_z = preferred.min(max_joint_z).max(min_joint_z);
    vec![Vec3::new(base_pos.x, base_pos.y, joint_z)]
}

fn rendered_cone_start(cone: &ContactConeEntity) -> Vec3 {
    let normal = cone.surface_normal.unwrap_or(cone.normal);
    let thickness = cone.disk_length_override.unwrap_or_else(|| {
        if cone.profile.profile_type.as_deref() == Some("disk")
            || cone.profile.max_standoff_mm.is_some()
        {
            geometry::calculate_disk_thickness(normal, cone.normal, &cone.profile)
        } else {
            0.0
        }
    });
    vec_add(cone.pos, vec_scale(normal, thickness))
}

fn sized_cone_clips_model(cone: &ContactConeEntity, geom: &PreparedGeometry) -> bool {
    let start = rendered_cone_start(cone);
    let socket = get_final_socket_position(cone);
    let delta = Vec3::new(
        socket.x - start.x,
        socket.y - start.y,
        socket.z - start.z,
    );
    let length = vec_len(delta);
    if length < 1e-6 {
        return false;
    }
    let contact_r = cone.profile.contact_diameter_mm / 2.0;
    let body_r = cone.profile.body_diameter_mm / 2.0;
    let skip_mm = 0.9_f64.max(contact_r + 0.3);
    if skip_mm >= length {
        return false;
    }
    let step_mm = 0.4;
    let steps = ((length - skip_mm) / step_mm).ceil().max(1.0) as u32;
    for i in 0..=steps {
        let along = skip_mm + ((length - skip_mm) * i as f64) / steps as f64;
        let t = along / length;
        let radius = contact_r + (body_r - contact_r) * t;
        let point = vec_add(start, vec_scale(delta, t));
        let d = geometry::exact_signed_distance_at(geom, point, 2.0);
        if d < radius * 0.85 {
            return true;
        }
    }
    false
}

fn trunk_segments_enter_model(
    segments: &[SegmentEntity],
    root_top: Vec3,
    geom: &PreparedGeometry,
    skip_from_socket_mm: f64,
    shaft_radius_mm: f64,
) -> bool {
    let step_mm = 0.4;
    let mut next = root_top;
    let tip = segments
        .last()
        .and_then(|segment| segment.top_joint.as_ref())
        .map(|joint| joint.pos);
    for segment in segments {
        let start = segment
            .bottom_joint
            .as_ref()
            .map_or(next, |joint| joint.pos);
        let Some(end) = segment.top_joint.as_ref().map(|joint| joint.pos) else {
            break;
        };
        let length = vec_len(Vec3::new(end.x - start.x, end.y - start.y, end.z - start.z));
        let steps = ((length / step_mm).ceil().max(1.0)) as u32;
        for i in 1..=steps {
            let t = i as f64 / steps as f64;
            let x = start.x + (end.x - start.x) * t;
            let y = start.y + (end.y - start.y) * t;
            let z = start.z + (end.z - start.z) * t;
            if let Some(tip) = tip {
                if skip_from_socket_mm > 0.0 {
                    let dx = x - tip.x;
                    let dy = y - tip.y;
                    let dz = z - tip.z;
                    if (dx * dx + dy * dy + dz * dz).sqrt() < skip_from_socket_mm {
                        continue;
                    }
                }
            }
            if geometry::exact_signed_distance_at(geom, Vec3::new(x, y, z), 2.0)
                < shaft_radius_mm
            {
                return true;
            }
        }
        next = end;
    }
    false
}

fn joint_id() -> String {
    Uuid::new_v4().to_string()
}

fn segment_id() -> String {
    Uuid::new_v4().to_string()
}

pub(crate) fn build_trunk(
    geom: &PreparedGeometry,
    request: &BuildTrunkRequestDto,
) -> BuildTrunkResultDto {
    let placement = request.placement.clone().unwrap_or_else(|| {
        trunk_router::calculate_smart_placement_v3(geom, &request.route)
    });
    let tip_profile = &request.tip_profile;
    let shaft_diameter = tip_profile.contact_diameter_mm.max(request.shaft_diameter_mm);
    let effective_cone_axis = placement.cone_axis.unwrap_or(request.tip_normal);
    let disk_thickness = if tip_profile.profile_type.as_deref() == Some("disk")
        || tip_profile.max_standoff_mm.is_some()
    {
        request.tip_disk_length_override_mm.unwrap_or_else(|| {
            geometry::calculate_disk_thickness(
                request.tip_normal,
                effective_cone_axis,
                tip_profile,
            )
        })
    } else {
        0.0
    };
    let cone_start_pos = vec_add(request.tip_pos, vec_scale(request.tip_normal, disk_thickness));
    let live_socket_pos = socket_position(cone_start_pos, effective_cone_axis, tip_profile);
    let solver_socket_pos = placement.socket_pos;
    let dx = solver_socket_pos.x - live_socket_pos.x;
    let dy = solver_socket_pos.y - live_socket_pos.y;
    let dz = solver_socket_pos.z - live_socket_pos.z;
    let solver_socket_delta_sq = dx * dx + dy * dy + dz * dz;
    let mut actual_cone_axis = effective_cone_axis;
    if solver_socket_delta_sq > 0.000001 {
        let delta = Vec3::new(
            solver_socket_pos.x - cone_start_pos.x,
            solver_socket_pos.y - cone_start_pos.y,
            solver_socket_pos.z - cone_start_pos.z,
        );
        let delta_len = vec_len(delta);
        if delta_len > 0.001 {
            actual_cone_axis = vec_scale(delta, 1.0 / delta_len);
        }
    }
    let template = ContactConeEntity {
        id: Some("__solver-authored-socket__".to_string()),
        pos: request.tip_pos,
        normal: actual_cone_axis,
        surface_normal: Some(request.tip_normal),
        cap_anchor: None,
        disk_length_override: request.tip_disk_length_override_mm,
        placement_surface: None,
        profile: tip_profile.clone(),
        socket_joint_id: None,
    };
    let contact_cone_template = geometry::recompute_contact_cone_for_moved_disk(
        &template,
        request.tip_pos,
        request.tip_normal,
        Some(solver_socket_pos),
        Some(geom),
        request.edge_safeguards,
    );
    let resolved_socket_pos = get_final_socket_position(&contact_cone_template);
    let joint_diameter = shaft_diameter + JOINT_DIAMETER_OFFSET_MM;
    let lowest_contact_z = cone_lowest_z(&contact_cone_template)
        .min(resolved_socket_pos.z - joint_diameter / 2.0);
    let build_error = placement.error.clone().or_else(|| {
        if lowest_contact_z < -BUILD_PLATE_Z_EPSILON_MM {
            Some("OUT_OF_BOUNDS".to_string())
        } else {
            None
        }
    });
    let roots_top_z = request.disk_height_mm + request.cone_height_mm;
    let authored_route_joints = placement.joints.clone();
    let authored_construction_joints = placement.construction_joints.clone();
    let (route_joints, normalized_construction) = normalize_trunk_joint_chain(
        roots_top_z,
        resolved_socket_pos,
        &authored_route_joints,
        &authored_construction_joints,
    );
    let is_straight_support = route_joints.is_empty();
    let initial_construction_joints = if request.is_small_island {
        Vec::new()
    } else {
        normalized_construction
    };
    let fallback_construction_joints = if is_straight_support && !request.is_small_island {
        with_central_straight_support_joint(
            placement.base_pos,
            roots_top_z,
            resolved_socket_pos,
        )
    } else {
        initial_construction_joints.clone()
    };
    let normalized_construction_joints = normalize_first_construction_joint(
        placement.base_pos,
        roots_top_z,
        resolved_socket_pos,
        &route_joints,
        if !initial_construction_joints.is_empty() {
            &initial_construction_joints
        } else {
            &fallback_construction_joints
        },
    );
    let (final_route_joints, final_construction_joints) = normalize_trunk_joint_chain(
        roots_top_z,
        resolved_socket_pos,
        &route_joints,
        &normalized_construction_joints,
    );
    let final_is_straight_support = final_route_joints.is_empty();
    let unsnapped_bottom = placement
        .unsnapped_bottom_pos
        .unwrap_or(placement.base_pos);
    let route_kind = if final_is_straight_support {
        "straight"
    } else {
        "routed"
    };
    let validity_base = if build_error.is_some() {
        "hard_invalid"
    } else {
        "valid"
    };
    let route_validity = if build_error.is_some() {
        "hard_invalid"
    } else if unsnapped_bottom.x == placement.base_pos.x
        && unsnapped_bottom.y == placement.base_pos.y
    {
        "valid"
    } else {
        "route_invalid"
    };
    let snapped_validity = placement.snapped_node_key.as_ref().map(|_| {
        if build_error.is_some() {
            "hard_invalid".to_string()
        } else if unsnapped_bottom.x == placement.base_pos.x
            && unsnapped_bottom.y == placement.base_pos.y
        {
            "valid".to_string()
        } else {
            "invalid_assisted".to_string()
        }
    });
    let snapped_root_pos = placement.snapped_node_key.as_ref().map(|key| {
        if request.grid_enabled && request.route.grid_spacing_mm > 0.0 {
            let mut parts = key.split(',');
            let gx: f64 = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0.0);
            let gy: f64 = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0.0);
            Vec3::new(
                gx * request.route.grid_spacing_mm,
                gy * request.route.grid_spacing_mm,
                placement.base_pos.z,
            )
        } else {
            placement.base_pos
        }
    });
    let _ = validity_base;

    let root_id = Uuid::new_v4().to_string();
    let trunk_id = Uuid::new_v4().to_string();
    let contact_cone_id = Uuid::new_v4().to_string();
    let socket_joint_id = joint_id();
    let mut joint_positions = Vec::new();
    joint_positions.extend(final_construction_joints.iter().copied());
    joint_positions.extend(final_route_joints.iter().copied());

    let mut created_joints = Vec::new();
    for pos in &joint_positions {
        created_joints.push(super::protocol::JointEntity {
            id: joint_id(),
            pos: *pos,
            diameter: joint_diameter,
        });
    }
    let socket_joint = super::protocol::JointEntity {
        id: socket_joint_id.clone(),
        pos: resolved_socket_pos,
        diameter: joint_diameter,
    };
    let mut created_segments: Vec<SegmentEntity> = Vec::new();
    if final_is_straight_support && created_joints.len() == 1 {
        created_segments.push(SegmentEntity {
            id: segment_id(),
            diameter: shaft_diameter,
            top_joint: Some(created_joints[0].clone()),
            ..Default::default()
        });
        created_segments.push(SegmentEntity {
            id: segment_id(),
            diameter: shaft_diameter,
            bottom_joint: Some(created_joints[0].clone()),
            top_joint: Some(socket_joint.clone()),
            ..Default::default()
        });
    } else {
        for (index, joint) in created_joints.iter().enumerate() {
            created_segments.push(SegmentEntity {
                id: segment_id(),
                diameter: shaft_diameter,
                bottom_joint: if index > 0 {
                    Some(created_joints[index - 1].clone())
                } else {
                    None
                },
                top_joint: Some(joint.clone()),
                ..Default::default()
            });
        }
        created_segments.push(SegmentEntity {
            id: segment_id(),
            diameter: shaft_diameter,
            bottom_joint: created_joints.last().cloned(),
            top_joint: Some(socket_joint.clone()),
            ..Default::default()
        });
    }

    let root = BuiltRootDto {
        id: root_id.clone(),
        model_id: Some(request.model_id.clone()),
        transform: BuiltTransformDto {
            pos: placement.base_pos,
            rot: BuiltRotDto {
                x: 0.0,
                y: 0.0,
                z: 0.0,
                w: 1.0,
            },
        },
        diameter: request.roots_diameter_mm,
        disk_height: request.disk_height_mm,
        cone_height: request.cone_height_mm,
    };
    let mut contact_cone = contact_cone_template;
    contact_cone.id = Some(contact_cone_id);
    contact_cone.socket_joint_id = Some(socket_joint_id);
    let root_top_pos = Vec3::new(
        placement.base_pos.x,
        placement.base_pos.y,
        placement.base_pos.z + request.disk_height_mm + request.cone_height_mm,
    );
    let final_error = build_error.clone().or_else(|| {
        if sized_cone_clips_model(&contact_cone, geom) {
            Some("COLLISION_WITH_MODEL".to_string())
        } else if trunk_segments_enter_model(
            &created_segments,
            root_top_pos,
            geom,
            0.2,
            shaft_diameter * 0.5,
        ) {
            Some("COLLISION_WITH_MODEL".to_string())
        } else {
            None
        }
    });
    let trunk = BuiltTrunkDto {
        id: trunk_id,
        type_id: "trunk".to_string(),
        model_id: request.model_id.clone(),
        settings_code_hex: request.settings_code_hex.clone(),
        root_id,
        base_diameter_mm: shaft_diameter,
        segments: created_segments,
        contact_cone: Some(contact_cone),
    };
    let warning_for_result = placement.warning.clone();
    let route = BuiltTrunkRouteDto {
        kind: route_kind.to_string(),
        base_pos: placement.base_pos,
        socket_pos: resolved_socket_pos,
        unsnapped_bottom_pos: unsnapped_bottom,
        snapped_node_key: placement.snapped_node_key,
        snapped_root_pos,
        joints: final_route_joints,
        construction_joints: final_construction_joints,
        validity: route_validity.to_string(),
        snapped_validity,
        error: build_error,
        warning: placement.warning,
        angle: placement.angle,
        cone_axis: Some(effective_cone_axis),
        grid_ignored: placement.grid_ignored,
    };
    BuildTrunkResultDto {
        root,
        trunk,
        route,
        error: final_error,
        warning: warning_for_result,
        stagnated: false,
        exhausted_budget: false,
    }
}

#[allow(dead_code)]
fn _keep_geometry_alias(_: &GeometryRef) {}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::placement_session::protocol::{SupportTipProfile, Vec3};
    use crate::{get_or_prepare, get_query_geometry, ClearanceRequest};

    fn box_soup() -> Vec<f32> {
        let (x0, x1, y0, y1, z0, z1) = (-5.0f32, 5.0, -5.0, 5.0, 0.0, 5.0);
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

    #[test]
    fn builds_trunk_root_segments_and_route_from_placement() {
        let soup = box_soup();
        let key = "trunk-builder-test-key";
        get_or_prepare(
            key,
            "mesh-trunk-builder",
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
        let profile = SupportTipProfile {
            profile_type: Some("disk".to_string()),
            contact_diameter_mm: 0.4,
            body_diameter_mm: 1.0,
            length_mm: 2.0,
            penetration_mm: 0.05,
            disk_thickness_mm: Some(0.1),
            max_standoff_mm: Some(0.25),
            standoff_angle_threshold: Some(std::f64::consts::FRAC_PI_4),
            ..Default::default()
        };
        let route_req = TrunkRouteRequestDto {
            tip_pos: Vec3::new(0.0, 0.0, 8.0),
            tip_normal: Vec3::new(0.0, 0.0, 1.0),
            tip_profile: profile.clone(),
            roots_top_z: 2.0,
            shaft_diameter_mm: 1.0,
            roots_diameter_mm: 3.0,
            disk_height_mm: 0.5,
            cone_height_mm: 1.5,
            grid_enabled: false,
            grid_spacing_mm: 5.0,
            min_routed_trunk_angle_deg: 45.0,
            cone_angle_mode: "normal".to_string(),
            adaptive_cone_angle_offset_deg: 30.0,
            ignore_grid: false,
            scoped_max_cone_axis_deviation_deg: None,
            scoped_min_allowed_surface_angle_from_up_deg: None,
        };
        let placement = TrunkRouteResultDto {
            base_pos: Vec3::new(0.0, 0.0, 0.0),
            socket_pos: Vec3::new(0.0, 0.0, 10.0),
            unsnapped_bottom_pos: Some(Vec3::new(0.0, 0.0, 0.0)),
            snapped_node_key: None,
            joints: vec![],
            construction_joints: vec![Vec3::new(0.0, 0.0, 7.0)],
            error: None,
            warning: None,
            angle: Some(0.0),
            cone_axis: Some(Vec3::new(0.0, 0.0, 1.0)),
            grid_ignored: false,
            probes: 0,
            roots_checks: 0,
            roots_samples: 0,
        };
        let request = BuildTrunkRequestDto {
            model_id: "m".to_string(),
            tip_pos: Vec3::new(0.0, 0.0, 8.0),
            tip_normal: Vec3::new(0.0, 0.0, 1.0),
            tip_profile: profile,
            placement: Some(placement),
            route: route_req,
            shaft_diameter_mm: 1.0,
            roots_diameter_mm: 3.0,
            disk_height_mm: 0.5,
            cone_height_mm: 1.5,
            tip_disk_length_override_mm: None,
            is_small_island: false,
            edge_safeguards: true,
            grid_enabled: false,
            settings_code_hex: Some("00".to_string()),
        };
        let result = build_trunk(&geom, &request);
        assert_eq!(result.root.id, result.trunk.root_id);
        assert_eq!(result.trunk.type_id, "trunk");
        assert_eq!(result.trunk.base_diameter_mm, 1.0);
        assert_eq!(result.root.diameter, 3.0);
        assert!(result.trunk.segments.len() >= 2);
        assert!(result.root.transform.pos.z.abs() < 1e-6);
        assert_eq!(result.route.kind, "straight");
        assert_eq!(result.route.validity, "valid");
    }
}
