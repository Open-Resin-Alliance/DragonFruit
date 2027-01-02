//! Native port of the grid host-index and host-search orchestration from
//! `src/supports/PlacementLogic/Grid/gridPlacement.ts`: `buildHostIndex`,
//! `hostsNearNode`, node/near-host attachment search, and the cardinal-then-
//! diagonal neighbour attachment search in one op.
//!
//! Attachment math and member construction stay in `grid_attach`; this module
//! only reproduces the JS orchestration around it.

use std::cmp::Ordering;
use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::geometry::PreparedGeometry;
use super::grid_attach::{
    self, GridAttachmentHostDto, GridAttachmentHostGroupDto, GridAttachmentSettingsDto,
    SelectGridAttachmentBatchRequest, SelectGridNearbyAttachmentRequest,
};
use super::protocol::{HostEntity, Vec3};
use crate::placement_session::STATUS_OK;

/// Neighbour search order in `findNeighborAttachment`: cardinals first, then
/// diagonals.
const NEIGHBOR_OFFSETS: [(i64, i64); 8] = [
    (0, 1),
    (0, -1),
    (1, 0),
    (-1, 0),
    (1, 1),
    (1, -1),
    (-1, 1),
    (-1, -1),
];

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GridSearchHostDto {
    pub host_type_id: String,
    pub host_id: String,
    pub host_entity: HostEntity,
    pub host_root_pos: Vec3,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveGridHostSearchRequest {
    pub cache_key: String,
    pub hosts: Vec<GridSearchHostDto>,
    pub spacing_mm: f64,
    pub node_key: String,
    pub tip_pos: Vec3,
    pub tip_normal: Vec3,
    pub model_id: String,
    pub min_angle_deg: f64,
    pub attach_step_mm: f64,
    #[serde(default)]
    pub tip_contact_diameter_mm: Option<f64>,
    pub settings: GridAttachmentSettingsDto,
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum GridSearchOutcome {
    Attachment,
    NoHostSegment,
    OccupiedNoAttachment,
    FreeNode,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GridSearchHitDto {
    pub node_key: String,
    pub host_type_id: String,
    pub host_id: String,
    pub decision: Value,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveGridHostSearchResult {
    pub outcome: GridSearchOutcome,
    pub attachment: Option<GridSearchHitDto>,
    pub neighbor_decision: Option<GridSearchHitDto>,
}

fn js_round(value: f64) -> f64 {
    (value + 0.5).floor()
}

fn js_number_to_string(value: f64) -> String {
    if value.is_nan() {
        return "NaN".to_string();
    }
    if value.is_infinite() {
        return if value.is_sign_positive() {
            "Infinity".to_string()
        } else {
            "-Infinity".to_string()
        };
    }
    if value == 0.0 {
        return "0".to_string();
    }
    format!("{value}")
}

fn parse_js_number(raw: &str) -> f64 {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return 0.0;
    }
    match trimmed {
        "Infinity" | "+Infinity" => f64::INFINITY,
        "-Infinity" => f64::NEG_INFINITY,
        _ => trimmed.parse::<f64>().unwrap_or(f64::NAN),
    }
}

fn snap_to_grid_index(value_mm: f64, spacing_mm: f64) -> f64 {
    if spacing_mm <= 0.0 {
        return 0.0;
    }
    let scaled = value_mm / spacing_mm;
    if scaled == 0.0 {
        return 0.0;
    }
    scaled.signum() * js_round(scaled.abs())
}

fn grid_node_key_from_xy(x_mm: f64, y_mm: f64, spacing_mm: f64) -> String {
    format!(
        "{},{}",
        js_number_to_string(snap_to_grid_index(x_mm, spacing_mm)),
        js_number_to_string(snap_to_grid_index(y_mm, spacing_mm)),
    )
}

fn parse_grid_node_key(key: &str) -> (f64, f64) {
    let mut parts = key.split(',');
    let gx = parse_js_number(parts.next().unwrap_or(""));
    let gy = parts.next().map(parse_js_number).unwrap_or(f64::NAN);
    (gx, gy)
}

fn add_index_entry(
    index: &mut HashMap<String, Vec<usize>>,
    hosts: &[GridSearchHostDto],
    key: String,
    entry_index: usize,
) {
    let host_id = &hosts[entry_index].host_id;
    let bucket = index.entry(key).or_default();
    if bucket
        .iter()
        .any(|&existing| hosts[existing].host_id == *host_id)
    {
        return;
    }
    bucket.push(entry_index);
}

/// `buildHostIndex`: roots index their nearest grid node, then contact cones
/// index theirs, deduped by host id within a node in first-seen order.
fn build_host_index(hosts: &[GridSearchHostDto], spacing_mm: f64) -> HashMap<String, Vec<usize>> {
    let mut index: HashMap<String, Vec<usize>> = HashMap::new();
    for (entry_index, host) in hosts.iter().enumerate() {
        let key = grid_node_key_from_xy(host.host_root_pos.x, host.host_root_pos.y, spacing_mm);
        add_index_entry(&mut index, hosts, key, entry_index);
    }
    for (entry_index, host) in hosts.iter().enumerate() {
        if let Some(contact) = &host.host_entity.contact_cone {
            let key = grid_node_key_from_xy(contact.pos.x, contact.pos.y, spacing_mm);
            add_index_entry(&mut index, hosts, key, entry_index);
        }
    }
    index
}

/// `hostsNearNode`: trunks within half a grid step of the node, measured by
/// whichever of root or contact cone is nearer, sorted nearest first.
fn hosts_near_node(hosts: &[GridSearchHostDto], node_key: &str, spacing_mm: f64) -> Vec<usize> {
    let (gx, gy) = parse_grid_node_key(node_key);
    let centre_x = gx * spacing_mm;
    let centre_y = gy * spacing_mm;
    let limit = spacing_mm * 0.5;
    let mut near: Vec<(usize, f64)> = Vec::new();
    for (entry_index, host) in hosts.iter().enumerate() {
        let root = host.host_root_pos;
        let mut distance = (root.x - centre_x).hypot(root.y - centre_y);
        if let Some(contact) = &host.host_entity.contact_cone {
            let contact_distance = (contact.pos.x - centre_x).hypot(contact.pos.y - centre_y);
            distance = distance.min(contact_distance);
        }
        if distance > limit {
            continue;
        }
        near.push((entry_index, distance));
    }
    near.sort_by(|a, b| a.1.partial_cmp(&b.1).unwrap_or(Ordering::Equal));
    near.into_iter()
        .map(|(entry_index, _)| entry_index)
        .collect()
}

fn neighbor_node_keys(node_key: &str) -> Vec<String> {
    let mut parts = node_key.split(',');
    let gx = parse_js_number(parts.next().unwrap_or(""));
    let gy = parts.next().map(parse_js_number).unwrap_or(f64::NAN);
    NEIGHBOR_OFFSETS
        .iter()
        .map(|&(dx, dy)| {
            format!(
                "{},{}",
                js_number_to_string(gx + dx as f64),
                js_number_to_string(gy + dy as f64),
            )
        })
        .collect()
}

fn attachment_hosts(
    request: &ResolveGridHostSearchRequest,
    indices: &[usize],
) -> Vec<GridAttachmentHostDto> {
    indices
        .iter()
        .map(|&entry_index| {
            let host = &request.hosts[entry_index];
            GridAttachmentHostDto {
                host_type_id: host.host_type_id.clone(),
                host_id: host.host_id.clone(),
                host_entity: host.host_entity.clone(),
                host_root_pos: host.host_root_pos,
            }
        })
        .collect()
}

fn take_batch_hit(response: &mut Value, node_key: String) -> Option<GridSearchHitDto> {
    let result = response.get_mut("result")?.as_object_mut()?;
    let host_type_id = result.get("hostTypeId")?.as_str()?.to_string();
    let host_id = result.get("hostId")?.as_str()?.to_string();
    let decision_slot = result.get_mut("decision")?;
    if decision_slot.is_null() {
        return None;
    }
    let decision = std::mem::take(decision_slot);
    Some(GridSearchHitDto {
        node_key,
        host_type_id,
        host_id,
        decision,
    })
}

fn take_nearby_hit(response: &mut Value) -> Option<GridSearchHitDto> {
    let result = response.get_mut("result")?.as_object_mut()?;
    let node_key = result.get("nodeKey")?.as_str()?.to_string();
    let host_type_id = result.get("hostTypeId")?.as_str()?.to_string();
    let host_id = result.get("hostId")?.as_str()?.to_string();
    let decision_slot = result.get_mut("decision")?;
    if decision_slot.is_null() {
        return None;
    }
    let decision = std::mem::take(decision_slot);
    Some(GridSearchHitDto {
        node_key,
        host_type_id,
        host_id,
        decision,
    })
}

fn attach_to_hosts(
    geom: &PreparedGeometry,
    request: &ResolveGridHostSearchRequest,
    indices: &[usize],
    node_key: &str,
) -> Option<GridSearchHitDto> {
    if indices.is_empty() {
        return None;
    }
    let mut response = grid_attach::handle_batch(
        geom,
        SelectGridAttachmentBatchRequest {
            cache_key: request.cache_key.clone(),
            hosts: attachment_hosts(request, indices),
            tip_pos: request.tip_pos,
            tip_normal: request.tip_normal,
            model_id: request.model_id.clone(),
            min_angle_deg: request.min_angle_deg,
            attach_step_mm: request.attach_step_mm,
            occupied_point: true,
            tip_contact_diameter_mm: request.tip_contact_diameter_mm,
            settings: request.settings.clone(),
        },
    );
    take_batch_hit(&mut response, node_key.to_string())
}

fn search_neighbors(
    geom: &PreparedGeometry,
    request: &ResolveGridHostSearchRequest,
    index: &HashMap<String, Vec<usize>>,
) -> Option<GridSearchHitDto> {
    let mut groups: Vec<GridAttachmentHostGroupDto> = Vec::new();
    for key in neighbor_node_keys(&request.node_key) {
        let Some(indices) = index.get(&key) else {
            continue;
        };
        if indices.is_empty() {
            continue;
        }
        groups.push(GridAttachmentHostGroupDto {
            node_key: key,
            hosts: attachment_hosts(request, indices),
        });
    }
    if groups.is_empty() {
        return None;
    }
    let mut response = grid_attach::handle_nearby_batch(
        geom,
        SelectGridNearbyAttachmentRequest {
            cache_key: request.cache_key.clone(),
            groups,
            tip_pos: request.tip_pos,
            tip_normal: request.tip_normal,
            model_id: request.model_id.clone(),
            min_angle_deg: request.min_angle_deg,
            attach_step_mm: request.attach_step_mm,
            occupied_point: false,
            tip_contact_diameter_mm: request.tip_contact_diameter_mm,
            settings: request.settings.clone(),
        },
    );
    take_nearby_hit(&mut response)
}

fn resolve_host_search(
    geom: &PreparedGeometry,
    request: &ResolveGridHostSearchRequest,
) -> ResolveGridHostSearchResult {
    let index = build_host_index(&request.hosts, request.spacing_mm);
    let node_hosts = index
        .get(&request.node_key)
        .map(Vec::as_slice)
        .unwrap_or(&[]);

    if !node_hosts.is_empty() {
        if node_hosts
            .iter()
            .all(|&entry_index| request.hosts[entry_index].host_entity.segments.is_empty())
        {
            return ResolveGridHostSearchResult {
                outcome: GridSearchOutcome::NoHostSegment,
                attachment: None,
                neighbor_decision: None,
            };
        }
        if let Some(hit) = attach_to_hosts(geom, request, node_hosts, &request.node_key) {
            return ResolveGridHostSearchResult {
                outcome: GridSearchOutcome::Attachment,
                attachment: Some(hit),
                neighbor_decision: None,
            };
        }
        if let Some(hit) = search_neighbors(geom, request, &index) {
            return ResolveGridHostSearchResult {
                outcome: GridSearchOutcome::Attachment,
                attachment: Some(hit),
                neighbor_decision: None,
            };
        }
        return ResolveGridHostSearchResult {
            outcome: GridSearchOutcome::OccupiedNoAttachment,
            attachment: None,
            neighbor_decision: None,
        };
    }

    let near_hosts = hosts_near_node(&request.hosts, &request.node_key, request.spacing_mm);
    if !near_hosts.is_empty() {
        if let Some(hit) = attach_to_hosts(geom, request, &near_hosts, &request.node_key) {
            return ResolveGridHostSearchResult {
                outcome: GridSearchOutcome::Attachment,
                attachment: Some(hit),
                neighbor_decision: None,
            };
        }
        if let Some(hit) = search_neighbors(geom, request, &index) {
            return ResolveGridHostSearchResult {
                outcome: GridSearchOutcome::Attachment,
                attachment: Some(hit),
                neighbor_decision: None,
            };
        }
        return ResolveGridHostSearchResult {
            outcome: GridSearchOutcome::OccupiedNoAttachment,
            attachment: None,
            neighbor_decision: None,
        };
    }

    let neighbor_decision = search_neighbors(geom, request, &index);
    ResolveGridHostSearchResult {
        outcome: GridSearchOutcome::FreeNode,
        attachment: None,
        neighbor_decision,
    }
}

pub(crate) fn handle(geom: &PreparedGeometry, request: ResolveGridHostSearchRequest) -> Value {
    let result = resolve_host_search(geom, &request);
    json!({ "status": STATUS_OK, "result": result })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::placement_session::protocol::{ContactConeEntity, SegmentEntity};

    fn host(
        host_id: &str,
        root: [f64; 3],
        contact: Option<[f64; 3]>,
        segments: usize,
    ) -> GridSearchHostDto {
        GridSearchHostDto {
            host_type_id: "trunk".to_string(),
            host_id: host_id.to_string(),
            host_entity: HostEntity {
                id: host_id.to_string(),
                segments: (0..segments)
                    .map(|index| SegmentEntity {
                        id: format!("s{index}"),
                        ..Default::default()
                    })
                    .collect(),
                contact_cone: contact.map(|pos| ContactConeEntity {
                    pos: Vec3::new(pos[0], pos[1], pos[2]),
                    ..Default::default()
                }),
                ..Default::default()
            },
            host_root_pos: Vec3::new(root[0], root[1], root[2]),
        }
    }

    #[test]
    fn grid_keys_match_js_rounding_and_snap() {
        assert_eq!(snap_to_grid_index(6.0, 4.0), 2.0);
        assert_eq!(snap_to_grid_index(5.99, 4.0), 1.0);
        assert_eq!(snap_to_grid_index(-6.0, 4.0), -2.0);
        assert_eq!(snap_to_grid_index(-5.9, 4.0), -1.0);
        assert_eq!(grid_node_key_from_xy(0.0, 0.0, 4.0), "0,0");
        assert_eq!(grid_node_key_from_xy(-0.001, 0.001, 4.0), "0,0");
        assert_eq!(grid_node_key_from_xy(6.0, -6.0, 4.0), "2,-2");
        assert_eq!(grid_node_key_from_xy(10.0, 10.0, 0.0), "0,0");
    }

    #[test]
    fn host_index_keys_roots_then_contacts_and_dedupes_by_host_id() {
        let hosts = vec![
            host("a", [0.1, 0.1, 0.0], Some([8.2, 0.0, 5.0]), 1),
            host("b", [0.2, 0.2, 0.0], None, 1),
            host("c", [8.0, 0.0, 0.0], Some([0.0, 0.0, 5.0]), 1),
        ];
        let index = build_host_index(&hosts, 4.0);
        assert_eq!(index.get("0,0"), Some(&vec![0, 1, 2]));
        assert_eq!(index.get("2,0"), Some(&vec![2, 0]));
    }

    #[test]
    fn hosts_near_node_uses_root_or_contact_half_step_and_sorts_nearest() {
        let hosts = vec![
            host("root-on-node", [0.0, 0.0, 0.0], None, 1),
            host("edge-root", [2.0, 0.0, 0.0], None, 1),
            host("outside", [2.01, 0.0, 0.0], None, 1),
            host("contact-near", [12.0, 0.0, 0.0], Some([0.0, 1.0, 4.0]), 1),
        ];
        let near = hosts_near_node(&hosts, "0,0", 4.0);
        assert_eq!(near, vec![0, 3, 1]);
        let keys = neighbor_node_keys("0,0");
        assert_eq!(
            keys,
            vec!["0,1", "0,-1", "1,0", "-1,0", "1,1", "1,-1", "-1,1", "-1,-1",]
        );
    }
}
