//! Native port of `selectAttachmentDecision` from the grid placement loop:
//! walks a host trunk's segments top-down, tries leaf and branch grafts, and
//! returns the first 45-degree-or-steeper member (or the steepest fallback).

use serde::Deserialize;
use serde_json::{json, Value};

use super::fan;
use super::geometry::{self, PreparedGeometry};
use super::protocol::{
    HostEntity, KnotEntity, LeafCapAnchorDto, LeafEntity, SegmentEntity, Vec3,
};
use super::settings::SessionSettings;
use super::trunk_router;
use crate::placement_session::STATUS_OK;

const MAX_AUTO_LEAF_SPAN_MM: f64 = 2.5;
const TRUNK_DIAGONAL_LEAN_FROM_VERTICAL_DEG: f64 = 45.0;
const SOCKET_ELBOW_MAX_ANGLE_FROM_VERTICAL_DEG: f64 = 75.0;
const SHORT_SPAN_DETOUR_MAX_ANGLE_FROM_VERTICAL_DEG: f64 = 60.0;
const LEAF_CAP_DOWNWARD_NZ_LIMIT: f64 = 0.08715574274765817; // sin(5 deg)

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GridAttachmentSettingsDto {
    pub shaft_diameter_mm: f64,
    pub shaft_max_angle_deg: f64,
    pub member_host_shaft_ratio: f64,
    pub tip_contact_diameter_mm: f64,
    pub tip_body_diameter_mm: f64,
    pub tip_length_mm: f64,
    pub tip_penetration_mm: f64,
    pub tip_cone_angle_mode: String,
    pub tip_adaptive_cone_angle_offset_deg: f64,
    pub roots_disk_height_mm: f64,
    pub roots_cone_height_mm: f64,
    #[serde(default)]
    pub base_flare_enabled: bool,
    #[serde(default)]
    pub base_flare_height_mm: f64,
    #[serde(default)]
    pub leaf_cap_orbit: bool,
    #[serde(default)]
    pub leaf_rim_slack_deg: f64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectGridAttachmentRequest {
    pub cache_key: String,
    pub host_entity: HostEntity,
    pub host_root_pos: Vec3,
    pub tip_pos: Vec3,
    pub tip_normal: Vec3,
    pub model_id: String,
    pub min_angle_deg: f64,
    pub attach_step_mm: f64,
    #[serde(default)]
    pub occupied_point: bool,
    #[serde(default)]
    pub tip_contact_diameter_mm: Option<f64>,
    pub settings: GridAttachmentSettingsDto,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GridAttachmentHostDto {
    pub host_type_id: String,
    pub host_id: String,
    pub host_entity: HostEntity,
    pub host_root_pos: Vec3,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectGridAttachmentBatchRequest {
    pub cache_key: String,
    pub hosts: Vec<GridAttachmentHostDto>,
    pub tip_pos: Vec3,
    pub tip_normal: Vec3,
    pub model_id: String,
    pub min_angle_deg: f64,
    pub attach_step_mm: f64,
    #[serde(default)]
    pub occupied_point: bool,
    #[serde(default)]
    pub tip_contact_diameter_mm: Option<f64>,
    pub settings: GridAttachmentSettingsDto,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckGridTrunkCollisionRequest {
    pub cache_key: String,
    pub trunk: HostEntity,
    pub root_pos: Vec3,
    pub shaft_diameter_mm: f64,
    pub disk_height_mm: f64,
    pub cone_height_mm: f64,
    #[serde(default)]
    pub base_flare_enabled: bool,
    #[serde(default)]
    pub base_flare_height_mm: f64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GridAttachmentHostGroupDto {
    pub node_key: String,
    pub hosts: Vec<GridAttachmentHostDto>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectGridNearbyAttachmentRequest {
    pub cache_key: String,
    pub groups: Vec<GridAttachmentHostGroupDto>,
    pub tip_pos: Vec3,
    pub tip_normal: Vec3,
    pub model_id: String,
    pub min_angle_deg: f64,
    pub attach_step_mm: f64,
    #[serde(default)]
    pub occupied_point: bool,
    #[serde(default)]
    pub tip_contact_diameter_mm: Option<f64>,
    pub settings: GridAttachmentSettingsDto,
}

struct HostGeometry<'a> {
    host: &'a HostEntity,
    root_pos: Vec3,
    disk_height: f64,
    flare_enabled: bool,
    flare_height: f64,
}

pub(crate) fn handle_check_trunk_collision(
    geom: &PreparedGeometry,
    request: CheckGridTrunkCollisionRequest,
) -> Value {
    let host_geom = HostGeometry {
        host: &request.trunk,
        root_pos: request.root_pos,
        disk_height: request.disk_height_mm,
        flare_enabled: request.base_flare_enabled,
        flare_height: request.base_flare_height_mm,
    };
    let mut max_diameter = request.shaft_diameter_mm;
    let mut segments: Vec<(Vec3, Vec3)> = Vec::new();
    for index in 0..request.trunk.segments.len() {
        if let Some(segment) = request.trunk.segments.get(index) {
            if segment.diameter > 0.0 {
                max_diameter = max_diameter.max(segment.diameter);
            }
        }
        if let Some((start, end)) = host_geom.endpoints(index) {
            segments.push((start, end));
        }
    }
    let radius = max_diameter * 0.5 + 0.15;
    let blocked = segments
        .iter()
        .any(|(start, end)| geometry::is_shaft_blocked(geom, *start, *end, radius));
    json!({ "status": STATUS_OK, "result": { "blocked": blocked } })
}

impl HostGeometry<'_> {
    fn endpoints(&self, index: usize) -> Option<(Vec3, Vec3)> {
        let segment = self.host.segments.get(index)?;
        let effective_cone = if self.flare_enabled {
            self.flare_height
        } else {
            0.0
        };
        let base_start = Vec3::new(
            self.root_pos.x,
            self.root_pos.y,
            self.root_pos.z + self.disk_height + effective_cone,
        );
        let start = if let Some(joint) = &segment.bottom_joint {
            joint.pos
        } else if index == 0 {
            base_start
        } else {
            self.host
                .segments
                .get(index - 1)
                .and_then(|prev| prev.top_joint.as_ref())
                .map(|joint| joint.pos)
                .unwrap_or(base_start)
        };
        let end = if let Some(joint) = &segment.top_joint {
            joint.pos
        } else if let Some(cone) = &self.host.contact_cone {
            geometry::get_final_socket_position(cone)
        } else {
            Vec3::new(start.x, start.y, start.z + 10.0)
        };
        Some((start, end))
    }
}

fn distance_3d(a: Vec3, b: Vec3) -> f64 {
    ((a.x - b.x).powi(2) + (a.y - b.y).powi(2) + (a.z - b.z).powi(2)).sqrt()
}

fn departure_angle_from_vertical_deg(knot_pos: Vec3, member_pos: Vec3) -> f64 {
    geometry::member_departure_angle_from_vertical_deg(knot_pos, member_pos)
}

fn knot_position_on_segment_from_t(
    start: Vec3,
    end: Vec3,
    segment: &SegmentEntity,
    t: f64,
) -> Vec3 {
    let clamped = t.clamp(0.0, 1.0);
    if segment.segment_type.as_deref() == Some("bezier") {
        let p0 = start;
        let p1 = segment.control_point1.unwrap_or(start);
        let p2 = segment.control_point2.unwrap_or(end);
        let p3 = end;
        let omt = 1.0 - clamped;
        let c0 = omt * omt * omt;
        let c1 = 3.0 * omt * omt * clamped;
        let c2 = 3.0 * omt * clamped * clamped;
        let c3 = clamped * clamped * clamped;
        return Vec3::new(
            p0.x * c0 + p1.x * c1 + p2.x * c2 + p3.x * c3,
            p0.y * c0 + p1.y * c1 + p2.y * c2 + p3.y * c3,
            p0.z * c0 + p1.z * c1 + p2.z * c2 + p3.z * c3,
        );
    }
    Vec3::new(
        start.x + (end.x - start.x) * clamped,
        start.y + (end.y - start.y) * clamped,
        start.z + (end.z - start.z) * clamped,
    )
}

struct SessionOpts {
    session: SessionSettings,
    shaft_max_angle_deg: f64,
    tip_length_mm: f64,
    leaf_cap_orbit: bool,
    leaf_rim_slack_deg: f64,
}

fn branch_collides_with_mesh(
    geom: &PreparedGeometry,
    knot_pos: Vec3,
    tip_pos: Vec3,
    tip_normal: Vec3,
    tip_length_mm: f64,
    shaft_diameter_mm: f64,
) -> bool {
    let socket = Vec3::new(
        tip_pos.x + tip_normal.x * tip_length_mm,
        tip_pos.y + tip_normal.y * tip_length_mm,
        tip_pos.z + tip_normal.z * tip_length_mm,
    );
    geometry::is_shaft_blocked(
        geom,
        knot_pos,
        socket,
        shaft_diameter_mm * 0.5 + 0.25,
    )
}

fn resolve_cap_anchor(
    geom: &PreparedGeometry,
    tip_pos: Vec3,
    tip_normal: Vec3,
    opts: &SessionOpts,
) -> Option<LeafCapAnchorDto> {
    if tip_normal.z > LEAF_CAP_DOWNWARD_NZ_LIMIT || !opts.leaf_cap_orbit {
        return None;
    }
    geometry::extract_leaf_cap_anchor_at(
        geom,
        tip_pos,
        tip_normal,
        opts.session.tip_contact_diameter_mm * 0.5,
        opts.leaf_rim_slack_deg,
    )
}

fn try_leaf_decision(
    geom: &PreparedGeometry,
    request: &SelectGridAttachmentRequest,
    opts: &SessionOpts,
    knot: &KnotEntity,
    cap_anchor: &mut Option<Option<LeafCapAnchorDto>>,
) -> Option<(LeafEntity, f64)> {
    let dx = request.tip_pos.x - knot.pos.x;
    let dy = request.tip_pos.y - knot.pos.y;
    let dz = request.tip_pos.z - knot.pos.z;
    let span_sq = dx * dx + dy * dy + dz * dz;
    let span = span_sq.sqrt();
    if knot.pos.z > request.tip_pos.z + 0.0001 || span > MAX_AUTO_LEAF_SPAN_MM {
        return None;
    }
    let angle_from_up = if span_sq < 0.000001 {
        0.0
    } else {
        (dz / span).clamp(-1.0, 1.0).acos().to_degrees()
    };
    if angle_from_up > opts.shaft_max_angle_deg {
        return None;
    }
    let cap = cap_anchor
        .get_or_insert_with(|| resolve_cap_anchor(geom, request.tip_pos, request.tip_normal, opts))
        .clone();
    let host_diameter = 0.001_f64.max(
        knot.diameter
            .unwrap_or(opts.session.shaft_diameter_mm + 0.1)
            - 0.1,
    );
    let surface_normal = cap.as_ref().map_or(request.tip_normal, |anchor| {
        geometry::orbit_leaf_cap_anchor_toward_knot(
            request.tip_pos,
            knot.pos,
            anchor,
            TRUNK_DIAGONAL_LEAN_FROM_VERTICAL_DEG.to_radians(),
        )
    });
    let leaf = fan::build_leaf_data(
        geom,
        &opts.session,
        request.tip_pos,
        surface_normal,
        &request.model_id,
        knot,
        host_diameter,
        request.tip_contact_diameter_mm,
        None,
        None,
        cap.as_ref(),
    );
    if geometry::is_contact_cone_frustum_clear_on_mesh(geom, &leaf.contact_cone, None)
        == Some(false)
    {
        return None;
    }
    let departure = departure_angle_from_vertical_deg(knot.pos, request.tip_pos);
    Some((leaf, departure))
}

fn build_branch_at(
    geom: &PreparedGeometry,
    request: &SelectGridAttachmentRequest,
    opts: &SessionOpts,
    knot: &KnotEntity,
    shaft_mm: f64,
) -> (HostEntity, bool) {
    let manual = request.tip_contact_diameter_mm.is_none();
    fan::build_branch_for_op(
        geom,
        &opts.session,
        request.tip_pos,
        request.tip_normal,
        &request.model_id,
        knot.clone(),
        shaft_mm,
        request.tip_contact_diameter_mm,
        None,
        None,
        None,
        manual,
        None,
    )
}

fn leaf_decision_json(leaf: &LeafEntity, knot: &KnotEntity) -> Value {
    json!({
        "status": STATUS_OK,
        "result": {
            "decision": {
                "kind": "place",
                "memberKind": "leaf",
                "member": leaf,
                "knot": knot,
            }
        }
    })
}

fn branch_decision_json(branch: &HostEntity, knot: &KnotEntity, blocked: bool) -> Value {
    json!({
        "status": STATUS_OK,
        "result": {
            "decision": {
                "kind": "place",
                "memberKind": "branch",
                "member": branch,
                "knot": knot,
                "blocked": blocked,
            }
        }
    })
}

pub(crate) fn handle(geom: &PreparedGeometry, request: SelectGridAttachmentRequest) -> Value {
    if request.host_entity.segments.is_empty() {
        return json!({ "status": STATUS_OK, "result": { "decision": null } });
    }
    let dto = &request.settings;
    let mut session = SessionSettings::default();
    session.shaft_diameter_mm = dto.shaft_diameter_mm;
    session.member_host_shaft_ratio = dto.member_host_shaft_ratio;
    session.tip_contact_diameter_mm = dto.tip_contact_diameter_mm;
    session.tip_body_diameter_mm = dto.tip_body_diameter_mm;
    session.tip_length_mm = dto.tip_length_mm;
    session.tip_penetration_mm = dto.tip_penetration_mm;
    session.tip_cone_angle_mode = dto.tip_cone_angle_mode.clone();
    session.tip_adaptive_cone_angle_offset_deg = dto.tip_adaptive_cone_angle_offset_deg;
    session.leaf_cap_orbit = dto.leaf_cap_orbit;
    session.leaf_rim_slack_deg = dto.leaf_rim_slack_deg;
    let opts = SessionOpts {
        session,
        shaft_max_angle_deg: dto.shaft_max_angle_deg,
        tip_length_mm: dto.tip_length_mm,
        leaf_cap_orbit: dto.leaf_cap_orbit,
        leaf_rim_slack_deg: dto.leaf_rim_slack_deg,
    };
    let host_geom = HostGeometry {
        host: &request.host_entity,
        root_pos: request.host_root_pos,
        disk_height: dto.roots_disk_height_mm,
        flare_enabled: dto.base_flare_enabled,
        flare_height: dto.base_flare_height_mm,
    };

    let base_max_from_vertical = 90.0 - request.min_angle_deg;
    let allowance = |segment_mm: f64| {
        trunk_router::get_length_aware_max_angle_from_vertical_deg(
            segment_mm,
            base_max_from_vertical,
            base_max_from_vertical,
        )
    };

    let mut best: Option<Value> = None;
    let mut best_departure = f64::INFINITY;
    let mut cap_anchor: Option<Option<LeafCapAnchorDto>> = None;

    for seg_index in (0..request.host_entity.segments.len()).rev() {
        let Some(segment) = request.host_entity.segments.get(seg_index) else {
            continue;
        };
        let Some((start, end)) = host_geom.endpoints(seg_index) else {
            continue;
        };
        if start.z >= request.tip_pos.z {
            continue;
        }
        let approx_len = (((end.x - start.x).powi(2)
            + (end.y - start.y).powi(2)
            + (end.z - start.z).powi(2))
        .sqrt())
        .max(0.001);
        let step = (request.attach_step_mm / approx_len).max(0.0005);

        let mut t = 1.0_f64;
        while t >= -1e-9 {
            let tc = t.max(0.0);
            let pos = knot_position_on_segment_from_t(start, end, segment, tc);
            if pos.z >= request.tip_pos.z {
                t -= step;
                continue;
            }
            let chord_prefilter = if request.occupied_point {
                SOCKET_ELBOW_MAX_ANGLE_FROM_VERTICAL_DEG
            } else {
                SHORT_SPAN_DETOUR_MAX_ANGLE_FROM_VERTICAL_DEG
            };
            if departure_angle_from_vertical_deg(pos, request.tip_pos) > chord_prefilter {
                t -= step;
                continue;
            }

            let knot = KnotEntity {
                id: uuid::Uuid::new_v4().to_string(),
                parent_shaft_id: segment.id.clone(),
                t: Some(tc),
                pos,
                diameter: Some(
                    if segment.diameter > 0.0 {
                        segment.diameter
                    } else {
                        request.settings.shaft_diameter_mm
                    } + 0.1,
                ),
            };

            if branch_collides_with_mesh(
                geom,
                knot.pos,
                request.tip_pos,
                request.tip_normal,
                opts.tip_length_mm,
                request.settings.shaft_diameter_mm,
            ) {
                t -= step;
                continue;
            }

            if let Some((leaf, departure_deg)) =
                try_leaf_decision(geom, &request, &opts, &knot, &mut cap_anchor)
            {
                if departure_deg > allowance(distance_3d(knot.pos, request.tip_pos)) {
                    t -= step;
                    continue;
                }
                if departure_deg <= TRUNK_DIAGONAL_LEAN_FROM_VERTICAL_DEG {
                    return leaf_decision_json(&leaf, &knot);
                }
                if departure_deg < best_departure {
                    best_departure = departure_deg;
                    best = Some(leaf_decision_json(&leaf, &knot));
                }
                t -= step;
                continue;
            }

            let band_shaft = request.settings.shaft_diameter_mm;
            let host_diameter = 0.001_f64.max(
                knot.diameter
                    .unwrap_or(request.settings.shaft_diameter_mm + 0.1)
                    - 0.1,
            );
            let floored_shaft = band_shaft.max(host_diameter * dto.member_host_shaft_ratio);
            let build_at = |shaft_mm: f64| build_branch_at(geom, &request, &opts, &knot, shaft_mm);
            let (branch, mut blocked) = build_at(floored_shaft);
            let branch = if floored_shaft > band_shaft
                && branch_collides_with_mesh(
                    geom,
                    knot.pos,
                    request.tip_pos,
                    request.tip_normal,
                    opts.tip_length_mm,
                    floored_shaft,
                )
            {
                let (fallback, fallback_blocked) = build_at(band_shaft);
                blocked = fallback_blocked;
                fallback
            } else {
                branch
            };

            let first_joint_pos = branch
                .segments
                .first()
                .and_then(|segment| segment.top_joint.as_ref())
                .map(|joint| joint.pos);
            let departure_deg = first_joint_pos
                .map(|joint| departure_angle_from_vertical_deg(knot.pos, joint))
                .unwrap_or_else(|| departure_angle_from_vertical_deg(knot.pos, request.tip_pos));
            if let Some(joint) = first_joint_pos {
                if departure_deg > allowance(distance_3d(knot.pos, joint)) {
                    t -= step;
                    continue;
                }
            }
            if departure_deg <= TRUNK_DIAGONAL_LEAN_FROM_VERTICAL_DEG {
                return branch_decision_json(&branch, &knot, blocked);
            }
            if departure_deg < best_departure {
                best_departure = departure_deg;
                best = Some(branch_decision_json(&branch, &knot, blocked));
            }
            t -= step;
        }
    }

    json!({
        "status": STATUS_OK,
        "result": {
            "decision": best,
        }
    })
}

pub(crate) fn handle_batch(
    geom: &PreparedGeometry,
    request: SelectGridAttachmentBatchRequest,
) -> Value {
    let SelectGridAttachmentBatchRequest {
        cache_key,
        hosts,
        tip_pos,
        tip_normal,
        model_id,
        min_angle_deg,
        attach_step_mm,
        occupied_point,
        tip_contact_diameter_mm,
        settings,
    } = request;
    for host in hosts {
        let Some(decision) = handle(
            geom,
            SelectGridAttachmentRequest {
                cache_key: cache_key.clone(),
                host_entity: host.host_entity,
                host_root_pos: host.host_root_pos,
                tip_pos,
                tip_normal,
                model_id: model_id.clone(),
                min_angle_deg,
                attach_step_mm,
                occupied_point,
                tip_contact_diameter_mm,
                settings: settings.clone(),
            },
        )
        .get("result")
        .and_then(|result| result.get("decision"))
        .cloned()
        else {
            continue;
        };
        if decision.is_null() {
            continue;
        }
        return json!({
            "status": STATUS_OK,
            "result": {
                "hostTypeId": host.host_type_id,
                "hostId": host.host_id,
                "decision": decision,
            }
        });
    }
    json!({
        "status": STATUS_OK,
        "result": {
            "hostTypeId": null,
            "hostId": null,
            "decision": null,
        }
    })
}

pub(crate) fn handle_nearby_batch(
    geom: &PreparedGeometry,
    request: SelectGridNearbyAttachmentRequest,
) -> Value {
    let SelectGridNearbyAttachmentRequest {
        cache_key,
        groups,
        tip_pos,
        tip_normal,
        model_id,
        min_angle_deg,
        attach_step_mm,
        occupied_point,
        tip_contact_diameter_mm,
        settings,
    } = request;
    for group in groups {
        if group.hosts.is_empty() {
            continue;
        }
        let batch = handle_batch(
            geom,
            SelectGridAttachmentBatchRequest {
                cache_key: cache_key.clone(),
                hosts: group.hosts,
                tip_pos,
                tip_normal,
                model_id: model_id.clone(),
                min_angle_deg,
                attach_step_mm,
                occupied_point,
                tip_contact_diameter_mm,
                settings: settings.clone(),
            },
        );
        let Some(result) = batch.get("result") else {
            continue;
        };
        let Some(decision) = result.get("decision") else {
            continue;
        };
        if decision.is_null() {
            continue;
        }
        return json!({
            "status": STATUS_OK,
            "result": {
                "nodeKey": group.node_key,
                "hostTypeId": result.get("hostTypeId").cloned().unwrap_or(Value::Null),
                "hostId": result.get("hostId").cloned().unwrap_or(Value::Null),
                "decision": decision.clone(),
            }
        });
    }
    json!({
        "status": STATUS_OK,
        "result": {
            "nodeKey": null,
            "hostTypeId": null,
            "hostId": null,
            "decision": null,
        }
    })
}
