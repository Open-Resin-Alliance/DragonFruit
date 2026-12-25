//! Native Rayon-parallel resize validation and host-shaft clearance checks.
//!
//! Mirrors `validateAndCullOrphans` and `isHostShaftBlocked` in `autoPlace.ts`
//! directly against `NativeDraft` + `PreparedGeometry`, avoiding thousands of
//! JS SDF/BVH queries during Phase 4 resize/cross-repair.

use std::collections::{HashMap, HashSet};

use rayon::prelude::*;

use super::geometry::{
    branch_collides_with_sdf, branch_path_crosses_supports, contact_cone_collides,
    is_shaft_blocked, leaf_cone_crosses_supports, point_to_segment_distance_sq, PreparedGeometry,
};
use super::protocol::{
    ContactConeEntity, DeltaOpDto, HostEntity, OrphanInfoDto, SegmentEntity, SupportTipProfile,
    Vec3,
};
use super::Session;

const HOST_SHAFT_CLEARANCE_MARGIN_MM: f64 = 0.15;
const HOST_TIP_PULLBACK_MM: f64 = 0.35;
const HOST_SWEEP_CLEARANCE_PROBE_MM: f64 = 0.75;
const DRIFT_TOL_SQ: f64 = 0.25;

#[inline]
fn hypot2(x: f64, y: f64) -> f64 {
    (x * x + y * y).sqrt()
}

#[inline]
fn hypot3(x: f64, y: f64, z: f64) -> f64 {
    (x * x + y * y + z * z).sqrt()
}

#[inline]
fn has_tool_provenance(generated_by: &Option<String>) -> bool {
    matches!(generated_by, Some(s) if !s.is_empty())
}

#[inline]
fn host_sweep_step_count(len: f64, clearance_radius_mm: f64) -> usize {
    if len < 1e-4 {
        return 0;
    }
    let step = (clearance_radius_mm * 0.75).max(0.05).min(0.4);
    ((len / step).ceil() as usize).max(1)
}

fn segment_sweeps_mesh_exact(
    geom: &PreparedGeometry,
    start: Vec3,
    end: Vec3,
    clearance_radius_mm: f64,
    tip: Option<Vec3>,
    tip_pullback_mm: f64,
    probe_mm: f64,
) -> bool {
    let max_probe = clearance_radius_mm + probe_mm;
    let dx = end.x - start.x;
    let dy = end.y - start.y;
    let dz = end.z - start.z;
    let len = hypot3(dx, dy, dz);
    if len < 1e-4 {
        return geom.exact_signed_distance_at(start.x, start.y, start.z, max_probe)
            < clearance_radius_mm;
    }
    let steps = host_sweep_step_count(len, clearance_radius_mm);
    let inv_steps = 1.0 / (steps as f64);
    for i in 1..=steps {
        let t = (i as f64) * inv_steps;
        let x = start.x + dx * t;
        let y = start.y + dy * t;
        let z = start.z + dz * t;
        if let Some(tp) = tip {
            if tip_pullback_mm > 0.0 && hypot3(x - tp.x, y - tp.y, z - tp.z) < tip_pullback_mm {
                continue;
            }
        }
        if geom.exact_signed_distance_at(x, y, z, max_probe) < clearance_radius_mm {
            return true;
        }
    }
    false
}

/// Exact port of `isHostShaftBlocked` (`autoPlace.ts:7089`).
pub(crate) fn is_host_shaft_blocked_native(
    geom: &PreparedGeometry,
    entity: &HostEntity,
    shaft_origin: Option<Vec3>,
) -> bool {
    let tip = entity.contact_cone.as_ref().map(|c| c.pos);
    for (i, seg) in entity.segments.iter().enumerate() {
        let start = seg
            .bottom_joint
            .as_ref()
            .map(|j| j.pos)
            .or_else(|| if i == 0 { shaft_origin } else { None });
        let end = seg.top_joint.as_ref().map(|j| j.pos);
        let (Some(start), Some(end)) = (start, end) else {
            continue;
        };
        let mut check_end = end;
        if let Some(tp) = tip {
            if hypot3(end.x - tp.x, end.y - tp.y, end.z - tp.z) < HOST_TIP_PULLBACK_MM {
                let dx = start.x - end.x;
                let dy = start.y - end.y;
                let dz = start.z - end.z;
                let seg_len = hypot3(dx, dy, dz);
                if seg_len > 1e-4 {
                    let pull = HOST_TIP_PULLBACK_MM.min(seg_len * 0.25) / seg_len;
                    check_end = Vec3::new(
                        end.x + dx * pull,
                        end.y + dy * pull,
                        end.z + dz * pull,
                    );
                }
            }
        }
        let dia = if seg.diameter > 0.0 {
            seg.diameter
        } else {
            1.0
        };
        let radius = dia * 0.5 + HOST_SHAFT_CLEARANCE_MARGIN_MM;
        if is_shaft_blocked(geom, start, check_end, radius) {
            return true;
        }
        if segment_sweeps_mesh_exact(
            geom,
            start,
            check_end,
            radius,
            tip,
            HOST_TIP_PULLBACK_MM,
            HOST_SWEEP_CLEARANCE_PROBE_MM,
        ) {
            return true;
        }
    }
    false
}

/// Rayon-parallel batch check of trunk shaft clearance (used by the Phase 4
/// forest resize clearance guard).
pub(crate) fn run_check_host_shafts_blocked(
    session: &Session,
    geom: &PreparedGeometry,
    trunk_ids: &[String],
) -> Vec<String> {
    let blocked_flags: Vec<bool> = trunk_ids
        .par_iter()
        .map(|tid| {
            let Some(trunk) = session.draft.trunks.get(tid) else {
                return false;
            };
            is_host_shaft_blocked_native(geom, trunk, None)
        })
        .collect();
    let mut blocked_ids = Vec::new();
    for (tid, blocked) in trunk_ids.iter().zip(blocked_flags) {
        if blocked {
            blocked_ids.push(tid.clone());
        }
    }
    blocked_ids
}

fn collect_manual_dependent_host_ids(session: &Session, model_id: Option<&str>) -> HashSet<String> {
    let mut host_ids: HashSet<String> = HashSet::new();
    let mut all_host_ids: HashSet<&str> = HashSet::new();
    let mut hosts_by_shaft_id: HashMap<&str, Vec<&str>> = HashMap::new();

    for (host_id, entity) in session.draft.trunks.iter() {
        all_host_ids.insert(host_id);
        hosts_by_shaft_id.entry(host_id).or_default().push(host_id);
        for seg in &entity.segments {
            hosts_by_shaft_id
                .entry(seg.id.as_str())
                .or_default()
                .push(host_id);
        }
    }

    let mark_shaft = |shaft_id: &str, out: &mut HashSet<String>| {
        if let Some(list) = hosts_by_shaft_id.get(shaft_id) {
            for &hid in list {
                out.insert(hid.to_string());
            }
        }
    };

    for leaf in session.draft.leaves.values() {
        if let Some(mid) = model_id {
            if leaf.model_id != mid {
                continue;
            }
        }
        if has_tool_provenance(&leaf.generated_by) {
            continue;
        }
        if let Some(knot) = session.draft.knots.get(&leaf.parent_knot_id) {
            mark_shaft(&knot.parent_shaft_id, &mut host_ids);
        }
    }
    for branch in session.draft.branches.values() {
        if let Some(mid) = model_id {
            if branch.model_id.as_deref() != Some(mid) {
                continue;
            }
        }
        if has_tool_provenance(&branch.generated_by) {
            continue;
        }
        if let Some(kid) = branch.parent_knot_id.as_deref() {
            if let Some(knot) = session.draft.knots.get(kid) {
                mark_shaft(&knot.parent_shaft_id, &mut host_ids);
            }
        }
    }
    for brace in session.draft.braces.values() {
        if has_tool_provenance(&brace.generated_by) {
            continue;
        }
        if let Some(k) = session.draft.knots.get(&brace.start_knot_id) {
            mark_shaft(&k.parent_shaft_id, &mut host_ids);
        }
        if let Some(k) = session.draft.knots.get(&brace.end_knot_id) {
            mark_shaft(&k.parent_shaft_id, &mut host_ids);
        }
    }
    for ks in session.draft.kickstands.values() {
        if has_tool_provenance(&ks.generated_by) {
            continue;
        }
        if let Some(kid) = ks.host_knot_id.as_deref() {
            if let Some(k) = session.draft.knots.get(kid) {
                mark_shaft(&k.parent_shaft_id, &mut host_ids);
            }
        }
        if let Some(sid) = ks.host_segment_id.as_deref() {
            mark_shaft(sid, &mut host_ids);
        }
        if let Some(legacy) = ks.host_id.as_deref() {
            if all_host_ids.contains(legacy) {
                host_ids.insert(legacy.to_string());
            }
        }
    }
    host_ids
}

struct SegLookupEntry<'a> {
    host_id: &'a str,
    owner: &'a HostEntity,
    segment: &'a SegmentEntity,
}

/// Exact Rayon-parallel port of `validateAndCullOrphans` (`autoPlace.ts:7340`)
/// when no hollow-cavity tester is present.
pub(crate) fn run_validate_and_cull_orphans(
    session: &mut Session,
    geom: &PreparedGeometry,
    preserve_manual: bool,
    model_id: Option<&str>,
    dry_run: bool,
) -> (Vec<OrphanInfoDto>, Vec<DeltaOpDto>) {
    let manual_dependent_host_ids: Option<HashSet<String>> = if preserve_manual {
        Some(collect_manual_dependent_host_ids(session, model_id))
    } else {
        None
    };

    // Warm spatial caches once on main thread so Rayon workers run lock-free.
    session.draft.warm_read_caches();

    // 1. Check host trunks in parallel.
    let trunk_entries: Vec<(&str, &HostEntity)> = session
        .draft
        .trunks
        .iter()
        .filter(|(host_id, entity)| {
            if let Some(mid) = model_id {
                if entity.model_id.as_deref() != Some(mid) {
                    return false;
                }
            }
            if preserve_manual {
                if !has_tool_provenance(&entity.generated_by) {
                    return false;
                }
                if let Some(ref manual_set) = manual_dependent_host_ids {
                    if manual_set.contains(*host_id) {
                        return false;
                    }
                }
            }
            true
        })
        .collect();

    let host_blocked_results: Vec<Option<OrphanInfoDto>> = trunk_entries
        .par_iter()
        .map(|(host_id, entity)| {
            if is_host_shaft_blocked_native(geom, entity, None) {
                let where_str = entity
                    .contact_cone
                    .as_ref()
                    .map(|c| format!(" @ ({:.1}, {:.1}, Z{:.1})", c.pos.x, c.pos.y, c.pos.z))
                    .unwrap_or_default();
                Some(OrphanInfoDto {
                    id: (*host_id).to_string(),
                    kind: "trunk".to_string(),
                    reason: "hostBlocked".to_string(),
                    host_id: None,
                    knot_id: None,
                    detail: format!("trunk shaft pierces mesh{}", where_str),
                    host_culled: None,
                })
            } else {
                None
            }
        })
        .collect();

    let mut orphans: Vec<OrphanInfoDto> = Vec::new();
    let mut hosts_to_remove: HashSet<String> = HashSet::new();
    let mut culled_host_type_name_by_id: HashMap<String, String> = HashMap::new();

    for opt in host_blocked_results {
        if let Some(info) = opt {
            culled_host_type_name_by_id.insert(info.id.clone(), "trunk".to_string());
            hosts_to_remove.insert(info.id.clone());
            orphans.push(info);
        }
    }

    // 2. Build segment lookup across all segmented entity collections.
    let mut host_seg_lookup: HashMap<&str, SegLookupEntry<'_>> = HashMap::new();
    let mut host_entity_id_set: HashSet<&str> = HashSet::new();
    for map in [
        &session.draft.trunks,
        &session.draft.branches,
        &session.draft.sticks,
        &session.draft.twigs,
    ] {
        for (owner_id, entity) in map.iter() {
            host_entity_id_set.insert(owner_id);
            for seg in &entity.segments {
                host_seg_lookup.insert(
                    seg.id.as_str(),
                    SegLookupEntry {
                        host_id: owner_id,
                        owner: entity,
                        segment: seg,
                    },
                );
            }
        }
    }

    let empty_excluded_hosts: HashSet<String> = HashSet::new();

    // 3. Check all leaves in parallel.
    let leaf_entries: Vec<(&str, &super::protocol::LeafEntity)> = session
        .draft
        .leaves
        .iter()
        .filter(|(_, leaf)| model_id.map_or(true, |mid| leaf.model_id == mid))
        .collect();

    let leaf_results: Vec<Option<(OrphanInfoDto, bool)>> = leaf_entries
        .par_iter()
        .map(|(member_id, leaf)| {
            if preserve_manual && !has_tool_provenance(&leaf.generated_by) {
                return None;
            }
            let parent_knot_id = leaf.parent_knot_id.as_str();
            if parent_knot_id.is_empty() {
                return Some((
                    OrphanInfoDto {
                        id: (*member_id).to_string(),
                        kind: "leaf".to_string(),
                        reason: "missingKnot".to_string(),
                        host_id: None,
                        knot_id: None,
                        detail: "no parentKnotId".to_string(),
                        host_culled: None,
                    },
                    true,
                ));
            }
            let Some(knot) = session.draft.knots.get(parent_knot_id) else {
                return Some((
                    OrphanInfoDto {
                        id: (*member_id).to_string(),
                        kind: "leaf".to_string(),
                        reason: "missingKnot".to_string(),
                        host_id: None,
                        knot_id: Some(parent_knot_id.to_string()),
                        detail: "knot not in draft".to_string(),
                        host_culled: None,
                    },
                    true,
                ));
            };
            let Some(host) = host_seg_lookup.get(knot.parent_shaft_id.as_str()) else {
                let reason = if host_entity_id_set.contains(knot.parent_shaft_id.as_str()) {
                    "missingSegment"
                } else {
                    "missingHost"
                };
                return Some((
                    OrphanInfoDto {
                        id: (*member_id).to_string(),
                        kind: "leaf".to_string(),
                        reason: reason.to_string(),
                        host_id: Some(knot.parent_shaft_id.clone()),
                        knot_id: Some(knot.id.clone()),
                        detail: format!("knot {} parent {}", knot.id, knot.parent_shaft_id),
                        host_culled: None,
                    },
                    true,
                ));
            };
            let Some((start, end)) = session.draft.host_segment_span(host.owner, host.segment)
            else {
                return Some((
                    OrphanInfoDto {
                        id: (*member_id).to_string(),
                        kind: "leaf".to_string(),
                        reason: "missingHost".to_string(),
                        host_id: Some(host.host_id.to_string()),
                        knot_id: Some(knot.id.clone()),
                        detail: "segment missing joints".to_string(),
                        host_culled: None,
                    },
                    true,
                ));
            };
            let drift2 = point_to_segment_distance_sq(knot.pos, start, end);
            if drift2 > DRIFT_TOL_SQ {
                return Some((
                    OrphanInfoDto {
                        id: (*member_id).to_string(),
                        kind: "leaf".to_string(),
                        reason: "drift".to_string(),
                        host_id: Some(host.host_id.to_string()),
                        knot_id: Some(knot.id.clone()),
                        detail: format!("drift {:.2}mm from shaft", drift2.sqrt()),
                        host_culled: None,
                    },
                    true,
                ));
            }
            let tip_pos = leaf.contact_cone.pos;
            // Match JS validateAndCullOrphans: calls contactConeCollides without profile.
            let cone_no_profile = ContactConeEntity {
                id: None,
                pos: leaf.contact_cone.pos,
                normal: leaf.contact_cone.normal,
                surface_normal: leaf.contact_cone.surface_normal,
                cap_anchor: None,
                disk_length_override: None,
                placement_surface: None,
                profile: SupportTipProfile::default(),
                socket_joint_id: None,
            };
            if contact_cone_collides(geom, knot.pos, &cone_no_profile) {
                return Some((
                    OrphanInfoDto {
                        id: (*member_id).to_string(),
                        kind: "leaf".to_string(),
                        reason: "blocked".to_string(),
                        host_id: Some(host.host_id.to_string()),
                        knot_id: Some(knot.id.clone()),
                        detail: "knot→tip blocked by mesh".to_string(),
                        host_culled: None,
                    },
                    true,
                ));
            }
            let v_dist = tip_pos.z - knot.pos.z;
            let h_dist = hypot2(tip_pos.x - knot.pos.x, tip_pos.y - knot.pos.y);
            let angle_deg = h_dist.atan2(v_dist.max(0.001)).to_degrees();
            if v_dist < 0.4 || angle_deg > 75.0 + 1e-6 {
                return Some((
                    OrphanInfoDto {
                        id: (*member_id).to_string(),
                        kind: "leaf".to_string(),
                        reason: "blocked".to_string(),
                        host_id: Some(host.host_id.to_string()),
                        knot_id: Some(knot.id.clone()),
                        detail: format!(
                            "too shallow {:.1}° > 75° (h={:.1} v={:.1})",
                            angle_deg, h_dist, v_dist
                        ),
                        host_culled: None,
                    },
                    true,
                ));
            }
            let body_dia = if leaf.contact_cone.profile.body_diameter_mm > 0.0 {
                leaf.contact_cone.profile.body_diameter_mm
            } else {
                0.8
            };
            let contact_dia = if leaf.contact_cone.profile.contact_diameter_mm > 0.0 {
                leaf.contact_cone.profile.contact_diameter_mm
            } else {
                0.28
            };
            let crosses = leaf_cone_crosses_supports(
                &session.draft,
                knot.pos,
                tip_pos,
                0.18f64.max(body_dia * 0.5),
                0.1f64.max(contact_dia * 0.5),
                Some(host.host_id),
                &empty_excluded_hosts,
                Some(*member_id),
                0.0,
            );
            if crosses {
                return Some((
                    OrphanInfoDto {
                        id: (*member_id).to_string(),
                        kind: "leaf".to_string(),
                        reason: "cross".to_string(),
                        host_id: Some(host.host_id.to_string()),
                        knot_id: Some(knot.id.clone()),
                        detail: "leaf/branch crosses another shaft after thickening".to_string(),
                        host_culled: None,
                    },
                    false,
                ));
            }
            None
        })
        .collect();

    // 4. Check all branches in parallel.
    let branch_entries: Vec<(&str, &HostEntity)> = session
        .draft
        .branches
        .iter()
        .filter(|(_, branch)| model_id.map_or(true, |mid| branch.model_id.as_deref() == Some(mid)))
        .collect();

    let branch_results: Vec<Option<(OrphanInfoDto, bool)>> = branch_entries
        .par_iter()
        .map(|(member_id, branch)| {
            if preserve_manual && !has_tool_provenance(&branch.generated_by) {
                return None;
            }
            let parent_knot_id = branch.parent_knot_id.as_deref().unwrap_or("");
            if parent_knot_id.is_empty() {
                return Some((
                    OrphanInfoDto {
                        id: (*member_id).to_string(),
                        kind: "branch".to_string(),
                        reason: "missingKnot".to_string(),
                        host_id: None,
                        knot_id: None,
                        detail: "no parentKnotId".to_string(),
                        host_culled: None,
                    },
                    true,
                ));
            }
            let Some(knot) = session.draft.knots.get(parent_knot_id) else {
                return Some((
                    OrphanInfoDto {
                        id: (*member_id).to_string(),
                        kind: "branch".to_string(),
                        reason: "missingKnot".to_string(),
                        host_id: None,
                        knot_id: Some(parent_knot_id.to_string()),
                        detail: "knot not in draft".to_string(),
                        host_culled: None,
                    },
                    true,
                ));
            };
            let Some(host) = host_seg_lookup.get(knot.parent_shaft_id.as_str()) else {
                let reason = if host_entity_id_set.contains(knot.parent_shaft_id.as_str()) {
                    "missingSegment"
                } else {
                    "missingHost"
                };
                return Some((
                    OrphanInfoDto {
                        id: (*member_id).to_string(),
                        kind: "branch".to_string(),
                        reason: reason.to_string(),
                        host_id: Some(knot.parent_shaft_id.clone()),
                        knot_id: Some(knot.id.clone()),
                        detail: format!("knot {} parent {}", knot.id, knot.parent_shaft_id),
                        host_culled: None,
                    },
                    true,
                ));
            };
            let Some((start, end)) = session.draft.host_segment_span(host.owner, host.segment)
            else {
                return Some((
                    OrphanInfoDto {
                        id: (*member_id).to_string(),
                        kind: "branch".to_string(),
                        reason: "missingHost".to_string(),
                        host_id: Some(host.host_id.to_string()),
                        knot_id: Some(knot.id.clone()),
                        detail: "segment missing joints".to_string(),
                        host_culled: None,
                    },
                    true,
                ));
            };
            let drift2 = point_to_segment_distance_sq(knot.pos, start, end);
            if drift2 > DRIFT_TOL_SQ {
                return Some((
                    OrphanInfoDto {
                        id: (*member_id).to_string(),
                        kind: "branch".to_string(),
                        reason: "drift".to_string(),
                        host_id: Some(host.host_id.to_string()),
                        knot_id: Some(knot.id.clone()),
                        detail: format!("drift {:.2}mm from shaft", drift2.sqrt()),
                        host_culled: None,
                    },
                    true,
                ));
            }
            if let Some(cone) = branch.contact_cone.as_ref() {
                let tip_pos = cone.pos;
                if branch_collides_with_sdf(geom, branch) {
                    return Some((
                        OrphanInfoDto {
                            id: (*member_id).to_string(),
                            kind: "branch".to_string(),
                            reason: "blocked".to_string(),
                            host_id: Some(host.host_id.to_string()),
                            knot_id: Some(knot.id.clone()),
                            detail: "knot→tip blocked by mesh".to_string(),
                            host_culled: None,
                        },
                        true,
                    ));
                }
                let v_dist = tip_pos.z - knot.pos.z;
                let h_dist = hypot2(tip_pos.x - knot.pos.x, tip_pos.y - knot.pos.y);
                let angle_deg = h_dist.atan2(v_dist.max(0.001)).to_degrees();
                if v_dist < 0.4 || angle_deg > 75.0 + 1e-6 {
                    return Some((
                        OrphanInfoDto {
                            id: (*member_id).to_string(),
                            kind: "branch".to_string(),
                            reason: "blocked".to_string(),
                            host_id: Some(host.host_id.to_string()),
                            knot_id: Some(knot.id.clone()),
                            detail: format!(
                                "too shallow {:.1}° > 75° (h={:.1} v={:.1})",
                                angle_deg, h_dist, v_dist
                            ),
                            host_culled: None,
                        },
                        true,
                    ));
                }
                let crosses = branch_path_crosses_supports(
                    &session.draft,
                    branch,
                    Some(host.host_id),
                    &empty_excluded_hosts,
                    Some(*member_id),
                    None,
                );
                if crosses {
                    return Some((
                        OrphanInfoDto {
                            id: (*member_id).to_string(),
                            kind: "branch".to_string(),
                            reason: "cross".to_string(),
                            host_id: Some(host.host_id.to_string()),
                            knot_id: Some(knot.id.clone()),
                            detail: "leaf/branch crosses another shaft after thickening"
                                .to_string(),
                            host_culled: None,
                        },
                        false,
                    ));
                }
            }
            None
        })
        .collect();

    let mut leaves_to_remove: Vec<String> = Vec::new();
    let mut leaves_to_remove_set: HashSet<String> = HashSet::new();
    for opt in leaf_results {
        if let Some((info, cull)) = opt {
            if cull {
                leaves_to_remove.push(info.id.clone());
                leaves_to_remove_set.insert(info.id.clone());
            }
            orphans.push(info);
        }
    }

    let mut branches_to_remove: Vec<String> = Vec::new();
    let mut branches_to_remove_set: HashSet<String> = HashSet::new();
    for opt in branch_results {
        if let Some((info, cull)) = opt {
            if cull {
                culled_host_type_name_by_id
                    .entry(info.id.clone())
                    .or_insert_with(|| "Branch".to_string());
                branches_to_remove.push(info.id.clone());
                branches_to_remove_set.insert(info.id.clone());
            }
            orphans.push(info);
        }
    }

    // 5. Fixpoint propagation of culled hosts to hosted leaves and branches.
    let mut propagated = true;
    while propagated {
        propagated = false;
        for (member_id, leaf) in session.draft.leaves.iter() {
            if let Some(mid) = model_id {
                if leaf.model_id != mid {
                    continue;
                }
            }
            if leaves_to_remove_set.contains(member_id) {
                continue;
            }
            let Some(knot) = session.draft.knots.get(&leaf.parent_knot_id) else {
                continue;
            };
            let culled_host_id = host_seg_lookup
                .get(knot.parent_shaft_id.as_str())
                .map_or(knot.parent_shaft_id.as_str(), |h| h.host_id);
            if let Some(type_name) = culled_host_type_name_by_id.get(culled_host_id) {
                orphans.push(OrphanInfoDto {
                    id: member_id.to_string(),
                    kind: "leaf".to_string(),
                    reason: "missingHost".to_string(),
                    host_id: Some(culled_host_id.to_string()),
                    knot_id: Some(knot.id.clone()),
                    detail: format!("{} culled (blocked)", type_name),
                    host_culled: Some(true),
                });
                leaves_to_remove.push(member_id.to_string());
                leaves_to_remove_set.insert(member_id.to_string());
            }
        }
        for (member_id, branch) in session.draft.branches.iter() {
            if let Some(mid) = model_id {
                if branch.model_id.as_deref() != Some(mid) {
                    continue;
                }
            }
            if branches_to_remove_set.contains(member_id) {
                continue;
            }
            let Some(kid) = branch.parent_knot_id.as_deref() else {
                continue;
            };
            let Some(knot) = session.draft.knots.get(kid) else {
                continue;
            };
            let culled_host_id = host_seg_lookup
                .get(knot.parent_shaft_id.as_str())
                .map_or(knot.parent_shaft_id.as_str(), |h| h.host_id);
            if let Some(type_name) = culled_host_type_name_by_id.get(culled_host_id).cloned() {
                orphans.push(OrphanInfoDto {
                    id: member_id.to_string(),
                    kind: "branch".to_string(),
                    reason: "missingHost".to_string(),
                    host_id: Some(culled_host_id.to_string()),
                    knot_id: Some(knot.id.clone()),
                    detail: format!("{} culled (blocked)", type_name),
                    host_culled: Some(true),
                });
                branches_to_remove.push(member_id.to_string());
                branches_to_remove_set.insert(member_id.to_string());
                if !culled_host_type_name_by_id.contains_key(member_id) {
                    culled_host_type_name_by_id.insert(member_id.to_string(), "Branch".to_string());
                    propagated = true;
                }
            }
        }
    }

    // Drop borrowed references to session.draft before mutating.
    drop(host_seg_lookup);
    drop(host_entity_id_set);

    let mut delta_ops: Vec<DeltaOpDto> = Vec::new();
    if dry_run
        || (leaves_to_remove.is_empty()
            && branches_to_remove.is_empty()
            && hosts_to_remove.is_empty())
    {
        return (orphans, delta_ops);
    }

    // 6. Compute knots to remove (only unreferenced knots).
    let mut remaining_knot_users: HashSet<String> = HashSet::new();
    for (id, leaf) in session.draft.leaves.iter() {
        if !leaves_to_remove_set.contains(id) && !leaf.parent_knot_id.is_empty() {
            remaining_knot_users.insert(leaf.parent_knot_id.clone());
        }
    }
    for (id, branch) in session.draft.branches.iter() {
        if !branches_to_remove_set.contains(id) {
            if let Some(kid) = branch.parent_knot_id.as_ref() {
                if !kid.is_empty() {
                    remaining_knot_users.insert(kid.clone());
                }
            }
        }
    }
    for brace in session.draft.braces.values() {
        remaining_knot_users.insert(brace.start_knot_id.clone());
        remaining_knot_users.insert(brace.end_knot_id.clone());
    }

    let mut knots_to_remove: Vec<String> = Vec::new();
    let mut knots_to_remove_set: HashSet<String> = HashSet::new();
    for id in &leaves_to_remove {
        if let Some(leaf) = session.draft.leaves.get(id) {
            if !leaf.parent_knot_id.is_empty()
                && !remaining_knot_users.contains(&leaf.parent_knot_id)
                && knots_to_remove_set.insert(leaf.parent_knot_id.clone())
            {
                knots_to_remove.push(leaf.parent_knot_id.clone());
            }
        }
    }
    for id in &branches_to_remove {
        if let Some(branch) = session.draft.branches.get(id) {
            if let Some(kid) = branch.parent_knot_id.as_ref() {
                if !kid.is_empty()
                    && !remaining_knot_users.contains(kid)
                    && knots_to_remove_set.insert(kid.clone())
                {
                    knots_to_remove.push(kid.clone());
                }
            }
        }
    }

    let mut segment_ids_to_remove: HashSet<String> = HashSet::new();
    let mut removed_trunk_ids: Vec<String> = Vec::new();
    let mut owner_roots_to_check: Vec<String> = Vec::new();
    for (host_id, trunk) in session.draft.trunks.iter() {
        if hosts_to_remove.contains(host_id) {
            removed_trunk_ids.push(host_id.to_string());
            for seg in &trunk.segments {
                segment_ids_to_remove.insert(seg.id.clone());
            }
            if let Some(rid) = trunk.root_id.as_ref() {
                owner_roots_to_check.push(rid.clone());
            }
        }
    }
    for (kid, knot) in session.draft.knots.iter() {
        if (segment_ids_to_remove.contains(&knot.parent_shaft_id)
            || hosts_to_remove.contains(&knot.parent_shaft_id))
            && !remaining_knot_users.contains(kid)
            && knots_to_remove_set.insert(kid.to_string())
        {
            knots_to_remove.push(kid.to_string());
        }
    }

    // 7. Apply mutations in-place and record delta ops.
    for id in &leaves_to_remove {
        if session.draft.remove_leaf_raw(id).is_some() {
            session.tip_index.remove_by_entity_id(id);
            session.record_native_delta(&mut delta_ops, DeltaOpDto::remove_entity("leaves", id));
        }
    }
    for id in &branches_to_remove {
        if session.draft.remove_branch_raw(id).is_some() {
            session.tip_index.remove_by_entity_id(id);
            session.record_native_delta(&mut delta_ops, DeltaOpDto::remove_entity("branches", id));
        }
    }
    for kid in &knots_to_remove {
        if session.draft.remove_knot_raw(kid).is_some() {
            session.record_native_delta(&mut delta_ops, DeltaOpDto::remove_primitive("knots", kid));
        }
    }
    for tid in &removed_trunk_ids {
        if session.draft.remove_host_raw("trunk", tid).is_some() {
            session.tip_index.remove_by_entity_id(tid);
            session.record_native_delta(&mut delta_ops, DeltaOpDto::remove_entity("trunks", tid));
        }
    }
    for rid in &owner_roots_to_check {
        if !session.draft.roots.contains_key(rid) {
            continue;
        }
        let still_used = session
            .draft
            .trunks
            .values()
            .any(|t| t.root_id.as_deref() == Some(rid.as_str()))
            || session
                .draft
                .kickstands
                .values()
                .any(|k| k.root_id.as_deref() == Some(rid.as_str()));
        if !still_used && session.draft.remove_root_raw(rid).is_some() {
            session.record_native_delta(&mut delta_ops, DeltaOpDto::remove_primitive("roots", rid));
        }
    }

    (orphans, delta_ops)
}
