//! Single-RPC whole-phase native placement ops:
//! - `run_rehost_long_leaves` (`rehostLongLeavesToCloserHosts`)
//! - `run_resolve_cross_orphans` (`resolveCrossOrphansUncapped` fan-rehost pass)
//! - `run_consolidate_trunks` (`consolidation` 3-pass overhang trunk→leaf loop)
//!
//! Each op mutates the session's `NativeDraft` and `TipSpatialIndex` in place
//! and returns a single `DraftDeltaDto` plus the lightweight summary records JS
//! needs to update its ledger/diagnostics — replacing hundreds of per-member JS
//! `fanLeafToHost` calls with one Rayon-warmed Rust round trip.

use std::cmp::Ordering;
use std::collections::{BTreeMap, HashSet};

use rayon::prelude::*;

use super::fan::{
    self, commit_evaluated_fan, evaluate_fan_leaf_readonly, pick_disjoint_wave_indices, DeltaSink,
    EvaluatedAttachment, EvaluatedFanOutcome, FanLeafCall, FanLocalCaches, FanReadOnlyEnv,
    FanTipOptions, SpatialFootprint2D,
};
use super::geometry::{self, PreparedGeometry};
use super::protocol::{
    ConsolidateConvertedDto, ConsolidateFailedDto, ConsolidateTrunksOptionsDto,
    CrossOrphanContactDto, CrossOrphanResolvedDto, DeltaOpDto, DraftDeltaDto, FanShaftPointDto,
    RehostLongLeavesOptionsDto, RehostReplacementDto, RescueSpanOverride,
    ResolveCrossOrphansOptionsDto, Vec3,
};
use super::Session;

fn cmp_f64(a: f64, b: f64) -> Ordering {
    if a < b {
        Ordering::Less
    } else if a > b {
        Ordering::Greater
    } else {
        Ordering::Equal
    }
}

fn pool_may_shorten_span(pool: &[FanShaftPointDto], tip: Vec3, max_span_mm: f64) -> bool {
    if pool.is_empty() || max_span_mm <= 0.0 {
        return false;
    }
    let max_sq = max_span_mm * max_span_mm;
    let mut prev_host_id: Option<&str> = None;
    let mut prev_seg_id: Option<&str> = None;
    let mut prev_pos: Option<Vec3> = None;

    for sp in pool {
        let p = sp.pos;
        if p.z < tip.z - 0.35 {
            let dx = p.x - tip.x;
            let dy = p.y - tip.y;
            let dz = p.z - tip.z;
            if dx * dx + dy * dy + dz * dz <= max_sq {
                return true;
            }
        }
        let seg_id = sp.segment_id.as_deref();
        if let Some(prev) = prev_pos {
            if prev_host_id == Some(sp.host_id.as_str())
                && prev_seg_id == seg_id
                && (prev.z < tip.z - 0.35 || p.z < tip.z - 0.35)
            {
                let abx = p.x - prev.x;
                let aby = p.y - prev.y;
                let abz = p.z - prev.z;
                let ab_len_sq = abx * abx + aby * aby + abz * abz;
                let t = if ab_len_sq > 1e-12 {
                    (((tip.x - prev.x) * abx + (tip.y - prev.y) * aby + (tip.z - prev.z) * abz)
                        / ab_len_sq)
                        .clamp(0.0, 1.0)
                } else {
                    0.0
                };
                let cx = prev.x + abx * t;
                let cy = prev.y + aby * t;
                let cz = prev.z + abz * t;
                let dx = cx - tip.x;
                let dy = cy - tip.y;
                let dz = cz - tip.z;
                if dx * dx + dy * dy + dz * dz <= max_sq {
                    return true;
                }
            }
        }
        prev_host_id = Some(sp.host_id.as_str());
        prev_seg_id = seg_id;
        prev_pos = Some(p);
    }
    false
}

fn collect_host_diameters(session: &Session) -> Vec<f64> {
    let mut host_diameters: Vec<f64> = Vec::new();
    for trunk in session.draft.trunks.values() {
        for seg in &trunk.segments {
            let d = if seg.diameter == 0.0 { 1.0 } else { seg.diameter };
            if !host_diameters.iter().any(|&v| (v - d).abs() < 1e-6) {
                host_diameters.push(d);
                if host_diameters.len() >= 16 {
                    return host_diameters;
                }
            }
        }
    }
    host_diameters
}

fn prefetch_normals_par(
    session: &mut Session,
    geom: &PreparedGeometry,
    targets: &[(Vec3, bool)],
    mode: &str,
    contact_radius_mm: f64,
    extract_cap: bool,
    leaf_rim_slack_deg: f64,
) {
    if targets.len() < 4 {
        return;
    }
    let mut seen: HashSet<super::NormalCacheKey> = HashSet::new();
    let mut pending: Vec<(super::NormalCacheKey, Vec3, bool)> = Vec::new();
    for &(tip, pre_res) in targets {
        let key = super::NormalCacheKey::new(
            tip,
            mode,
            contact_radius_mm,
            extract_cap,
            leaf_rim_slack_deg,
            pre_res,
        );
        if !session.normal_cache.contains_key(&key) && seen.insert(key.clone()) {
            pending.push((key, tip, pre_res));
        }
    }
    if pending.is_empty() {
        return;
    }
    let settings = &session.settings;
    let resolved: Vec<(super::NormalCacheKey, geometry::ResolvedSurfaceNormal)> = pending
        .into_par_iter()
        .map(|(key, tip, pre_res)| {
            let r = geometry::resolve_surface_normal(
                geom,
                settings,
                tip,
                mode,
                contact_radius_mm,
                extract_cap,
                leaf_rim_slack_deg,
                pre_res,
            );
            (key, r)
        })
        .collect();
    for (key, r) in resolved {
        if session.normal_cache.len() < 16_384 {
            session.normal_cache.insert(key, r);
        }
    }
}

// ---------------------------------------------------------------------------
// 1. rehost_long_leaves
// ---------------------------------------------------------------------------

pub struct RehostLongLeavesOutcome {
    pub rehosted_count: u32,
    pub replacements: Vec<RehostReplacementDto>,
    pub delta: DraftDeltaDto,
}

pub(crate) fn run_rehost_long_leaves(
    session: &mut Session,
    options: &RehostLongLeavesOptionsDto,
    geom: &PreparedGeometry,
) -> RehostLongLeavesOutcome {
    let model_id = session.model_id.clone();
    let grid_host_ids: HashSet<String> = options.grid_host_ids.iter().cloned().collect();
    let empty_excluded: HashSet<String> = HashSet::new();
    let mode = options
        .normal_synthesis_mode
        .as_deref()
        .unwrap_or(&session.settings.normal_synthesis_mode)
        .to_string();
    let host_ratio = options
        .member_host_shaft_ratio
        .unwrap_or(session.settings.member_host_shaft_ratio);
    let min_span = options.min_span_to_consider_mm;
    let min_reduction = options.min_span_reduction_mm;

    let mut candidate_leaves: Vec<(String, Vec3)> = session
        .draft
        .leaves
        .values()
        .filter(|leaf| {
            leaf.model_id == model_id
                && (!options.preserve_manual
                    || leaf
                        .generated_by
                        .as_deref()
                        .map_or(false, |g| !g.is_empty()))
        })
        .map(|leaf| (leaf.id.clone(), leaf.contact_cone.pos))
        .collect();
    candidate_leaves.sort_by(|a, b| {
        cmp_f64(a.1.z, b.1.z)
            .then_with(|| cmp_f64(a.1.x, b.1.x))
            .then_with(|| cmp_f64(a.1.y, b.1.y))
            .then_with(|| a.0.cmp(&b.0))
    });

    // Dependent shaft IDs referenced by any knot (leaves used as anchor shafts).
    let mut dependent_shaft_ids: HashSet<String> = session
        .draft
        .knots
        .values()
        .map(|k| k.parent_shaft_id.clone())
        .collect();

    // Pre-warm surface normals in Rayon for all qualifying long leaves.
    let mut prefetch_targets: Vec<(Vec3, bool)> = Vec::new();
    for (leaf_id, _) in &candidate_leaves {
        let Some(leaf) = session.draft.leaves.get(leaf_id) else {
            continue;
        };
        let Some(old_knot) = session.draft.knots.get(&leaf.parent_knot_id) else {
            continue;
        };
        let tip_pos = leaf.contact_cone.pos;
        let old_span = (tip_pos - old_knot.pos).hypot();
        if old_span <= min_span {
            continue;
        }
        let tip_normal = leaf
            .contact_cone
            .cap_anchor
            .as_ref()
            .map(|c| c.base_normal)
            .or(leaf.contact_cone.surface_normal)
            .unwrap_or(leaf.contact_cone.normal);
        if tip_normal.z.abs() < 0.25 {
            continue;
        }
        prefetch_targets.push((tip_pos, true));
    }
    prefetch_normals_par(
        session,
        geom,
        &prefetch_targets,
        &mode,
        options.auto_settings_band.tip_contact_diameter_mm * 0.5,
        options.leaf_cap_orbit,
        options.leaf_rim_slack_deg,
    );

    let mut collision_cache = std::mem::take(&mut session.collision_cache);
    collision_cache.trim_if_large();
    let mut ops: Vec<DeltaOpDto> = Vec::new();
    let mut replacements: Vec<RehostReplacementDto> = Vec::new();

    // Spatial-wave Rayon execution for long-leaf rehosting.
    let mut pending: Vec<usize> = (0..candidate_leaves.len()).collect();
    while !pending.is_empty() {
        let mut live_pending: Vec<usize> = Vec::with_capacity(pending.len());
        let mut live_footprints: Vec<SpatialFootprint2D> = Vec::with_capacity(pending.len());
        for idx in pending {
            let (ref leaf_id, _) = candidate_leaves[idx];
            let Some(leaf) = session.draft.leaves.get(leaf_id) else {
                continue;
            };
            if leaf.model_id != model_id {
                continue;
            }
            let Some(old_knot) = session.draft.knots.get(&leaf.parent_knot_id) else {
                continue;
            };
            let tip_pos = leaf.contact_cone.pos;
            let old_span = (tip_pos - old_knot.pos).hypot();
            if old_span <= min_span {
                continue;
            }
            let cone_host_key = format!("{}_cone", leaf.id);
            if dependent_shaft_ids.contains(&leaf.id) || dependent_shaft_ids.contains(&cone_host_key)
            {
                continue;
            }
            let query_radius = options
                .rehost_radius_mm
                .min((old_span - min_reduction).max(0.5));
            let mut fp = SpatialFootprint2D::from_point(tip_pos, query_radius + 3.0);
            fp.include_point(old_knot.pos, 2.0);
            live_pending.push(idx);
            live_footprints.push(fp);
        }
        if live_pending.is_empty() {
            break;
        }

        let pos_by_idx: Vec<usize> = (0..live_pending.len()).collect();
        let (wave_pos, remaining_pos) = pick_disjoint_wave_indices(
            &pos_by_idx,
            |p| live_footprints[p],
            |_| None,
            96,
        );
        let wave: Vec<usize> = wave_pos.into_iter().map(|p| live_pending[p]).collect();
        pending = remaining_pos.into_iter().map(|p| live_pending[p]).collect();

        let run_one_rehost_seq = |session: &mut Session,
                                  leaf_id: String,
                                  ops: &mut Vec<DeltaOpDto>,
                                  dependent_shaft_ids: &mut HashSet<String>,
                                  replacements: &mut Vec<RehostReplacementDto>,
                                  collision_cache: &mut fan::FanCollisionCache| {
            let (tip_pos, old_knot_id, old_span_mm, tip_normal, origin, tip_diameter_mm) = {
                let Some(leaf) = session.draft.leaves.get(&leaf_id) else {
                    return;
                };
                if leaf.model_id != model_id {
                    return;
                }
                let Some(old_knot) = session.draft.knots.get(&leaf.parent_knot_id) else {
                    return;
                };
                let tip_pos = leaf.contact_cone.pos;
                let old_span = (tip_pos - old_knot.pos).hypot();
                if old_span <= min_span {
                    return;
                }
                let cone_host_key = format!("{}_cone", leaf.id);
                if dependent_shaft_ids.contains(&leaf.id)
                    || dependent_shaft_ids.contains(&cone_host_key)
                {
                    return;
                }
                let tip_normal = leaf
                    .contact_cone
                    .cap_anchor
                    .as_ref()
                    .map(|c| c.base_normal)
                    .or(leaf.contact_cone.surface_normal)
                    .unwrap_or(leaf.contact_cone.normal);
                let tip_dia = leaf
                    .contact_cone
                    .profile
                    .max_contact_diameter_mm
                    .or_else(|| {
                        let d = leaf.contact_cone.profile.contact_diameter_mm;
                        if d > 0.0 { Some(d) } else { None }
                    });
                (
                    tip_pos,
                    leaf.parent_knot_id.clone(),
                    old_span,
                    tip_normal,
                    leaf.origin.clone(),
                    tip_dia,
                )
            };

            let query_radius = options
                .rehost_radius_mm
                .min((old_span_mm - min_reduction).max(0.5));
            let pool = session
                .draft
                .collect_trunk_and_branch_fan_shaft_points_near(&model_id, tip_pos, query_radius);
            if pool.is_empty()
                || !pool_may_shorten_span(&pool, tip_pos, old_span_mm - min_reduction + 0.5)
            {
                return;
            }
            let max_accept = old_span_mm - min_reduction;
            let mut excl_entities = HashSet::new();
            excl_entities.insert(leaf_id.clone());
            let knot_prefix = format!("auto-closer-rehost-{leaf_id}");
            let call = FanLeafCall {
                target: tip_pos,
                model_id: &model_id,
                shaft_points: &pool,
                grid_host_ids: &grid_host_ids,
                knot_id_prefix: &knot_prefix,
                fan_radius_mm: options.rehost_radius_mm,
                grid_host_fan_radius_mm: options.rehost_radius_mm,
                max_angle_deg: options.max_angle_deg,
                max_attachments: options.max_attachments,
                origin: Some(origin.as_deref().unwrap_or("overhang")),
                host_order: "nearest",
                rescue_span_override_mm: RescueSpanOverride::Finite(max_accept),
                exclude_host_ids: &empty_excluded,
                exclude_member_id: Some(&leaf_id),
                auto_settings_band: &options.auto_settings_band,
                tip_diameter_mm,
                leaf_cap_orbit: options.leaf_cap_orbit,
                leaf_rim_slack_deg: options.leaf_rim_slack_deg,
                edge_safeguards: options.edge_safeguards,
                normal_synthesis_mode: &mode,
                member_host_shaft_ratio: host_ratio,
                tip_options: FanTipOptions {
                    tip_index: options.use_tip_index,
                    exclude_entity_ids: Some(excl_entities),
                    exclude_candidate_host_ids: None,
                    allow_colocated_brace: false,
                    relaxed_protected_packing: false,
                    defer_tip_index_update: true,
                    allow_supersede: Some(false),
                    pre_resolved_tip: true,
                    pre_resolved_normal: Some(tip_normal),
                    skip_surface_raycast: false,
                    min_knot_z: None,
                    reject_non_leaf: true,
                    max_accepted_span_mm: Some(max_accept),
                    validate_leaf_frustum: true,
                },
            };
            let result = fan::fan_leaf_to_host_native_cached(
                session,
                &call,
                geom,
                ops,
                collision_cache,
            );
            if !result.ok || result.kind.as_deref() != Some("leaf") {
                return;
            }
            let Some(new_id) = result.entity_id else {
                return;
            };
            if result.dist_mm.unwrap_or(f64::INFINITY) > max_accept {
                return;
            }
            if let Some(new_leaf) = session.draft.leaves.get(&new_id) {
                if let Some(new_knot) = session.draft.knots.get(&new_leaf.parent_knot_id) {
                    dependent_shaft_ids.insert(new_knot.parent_shaft_id.clone());
                }
            }
            let _ = session.draft.remove_leaf_raw(&leaf_id);
            session.record_native_delta(ops, DeltaOpDto::remove_entity("leaves", &leaf_id));
            if !old_knot_id.is_empty() && !session.draft.is_knot_referenced(&old_knot_id) {
                let _ = session.draft.remove_knot_raw(&old_knot_id);
                session.record_native_delta(
                    ops,
                    DeltaOpDto::remove_primitive("knots", &old_knot_id),
                );
            }
            if options.use_tip_index {
                session.tip_index.remove_by_entity_id(&leaf_id);
                if let Some(entity_val) = session.draft.entity_json_for_tip_index("leaf", &new_id) {
                    session.tip_index.register_entity_json(
                        "leaf",
                        &entity_val,
                        options.auto_settings_band.tip_contact_diameter_mm,
                    );
                }
            }
            replacements.push(RehostReplacementDto {
                old_id: leaf_id,
                new_kind: "leaf".to_string(),
                new_id,
            });
        };

        if wave.len() < 2 {
            for idx in wave {
                run_one_rehost_seq(
                    session,
                    candidate_leaves[idx].0.clone(),
                    &mut ops,
                    &mut dependent_shaft_ids,
                    &mut replacements,
                    &mut collision_cache,
                );
            }
            continue;
        }

        session.draft.warm_read_caches();
        let evaluated: Vec<(
            usize,
            Option<(EvaluatedAttachment, String, f64, Vec<String>)>,
            FanLocalCaches,
        )> = {
            let ro_env = FanReadOnlyEnv {
                draft: &session.draft,
                tip_index: &session.tip_index,
                settings: &session.settings,
                ro_cone_cache: &session.cone_cache,
                ro_normal_cache: &session.normal_cache,
                ro_collision_cache: &collision_cache,
            };
            wave.into_par_iter()
                .map(|idx| {
                    let mut local = FanLocalCaches::default();
                    let leaf_id = &candidate_leaves[idx].0;
                    let Some(leaf) = ro_env.draft.leaves.get(leaf_id) else {
                        return (idx, None, local);
                    };
                    let Some(old_knot) = ro_env.draft.knots.get(&leaf.parent_knot_id) else {
                        return (idx, None, local);
                    };
                    let tip_pos = leaf.contact_cone.pos;
                    let old_span_mm = (tip_pos - old_knot.pos).hypot();
                    let query_radius = options
                        .rehost_radius_mm
                        .min((old_span_mm - min_reduction).max(0.5));
                    let pool = ro_env
                        .draft
                        .collect_trunk_and_branch_fan_shaft_points_near(
                            &model_id,
                            tip_pos,
                            query_radius,
                        );
                    if pool.is_empty()
                        || !pool_may_shorten_span(&pool, tip_pos, old_span_mm - min_reduction + 0.5)
                    {
                        return (idx, None, local);
                    }
                    let seen_hosts: Vec<String> = pool
                        .iter()
                        .map(|sp| sp.host_id.clone())
                        .collect::<HashSet<_>>()
                        .into_iter()
                        .collect();
                    let tip_normal = leaf
                        .contact_cone
                        .cap_anchor
                        .as_ref()
                        .map(|c| c.base_normal)
                        .or(leaf.contact_cone.surface_normal)
                        .unwrap_or(leaf.contact_cone.normal);
                    let tip_dia = leaf
                        .contact_cone
                        .profile
                        .max_contact_diameter_mm
                        .or_else(|| {
                            let d = leaf.contact_cone.profile.contact_diameter_mm;
                            if d > 0.0 { Some(d) } else { None }
                        });
                    let max_accept = old_span_mm - min_reduction;
                    let mut excl_entities = HashSet::new();
                    excl_entities.insert(leaf_id.clone());
                    let knot_prefix = format!("auto-closer-rehost-{leaf_id}");
                    let call = FanLeafCall {
                        target: tip_pos,
                        model_id: &model_id,
                        shaft_points: &pool,
                        grid_host_ids: &grid_host_ids,
                        knot_id_prefix: &knot_prefix,
                        fan_radius_mm: options.rehost_radius_mm,
                        grid_host_fan_radius_mm: options.rehost_radius_mm,
                        max_angle_deg: options.max_angle_deg,
                        max_attachments: options.max_attachments,
                        origin: Some(leaf.origin.as_deref().unwrap_or("overhang")),
                        host_order: "nearest",
                        rescue_span_override_mm: RescueSpanOverride::Finite(max_accept),
                        exclude_host_ids: &empty_excluded,
                        exclude_member_id: Some(leaf_id.as_str()),
                        auto_settings_band: &options.auto_settings_band,
                        tip_diameter_mm: tip_dia,
                        leaf_cap_orbit: options.leaf_cap_orbit,
                        leaf_rim_slack_deg: options.leaf_rim_slack_deg,
                        edge_safeguards: options.edge_safeguards,
                        normal_synthesis_mode: &mode,
                        member_host_shaft_ratio: host_ratio,
                        tip_options: FanTipOptions {
                            tip_index: options.use_tip_index,
                            exclude_entity_ids: Some(excl_entities),
                            exclude_candidate_host_ids: None,
                            allow_colocated_brace: false,
                            relaxed_protected_packing: false,
                            defer_tip_index_update: true,
                            allow_supersede: Some(false),
                            pre_resolved_tip: true,
                            pre_resolved_normal: Some(tip_normal),
                            skip_surface_raycast: false,
                            min_knot_z: None,
                            reject_non_leaf: true,
                            max_accepted_span_mm: Some(max_accept),
                            validate_leaf_frustum: true,
                        },
                    };
                    let outcome = evaluate_fan_leaf_readonly(&ro_env, &mut local, &call, geom);
                    match outcome {
                        EvaluatedFanOutcome::Attach(att) => {
                            let is_leaf = matches!(&att, EvaluatedAttachment::Leaf { .. });
                            if is_leaf {
                                (
                                    idx,
                                    Some((att, leaf.parent_knot_id.clone(), max_accept, seen_hosts)),
                                    local,
                                )
                            } else {
                                (idx, None, local)
                            }
                        }
                        _ => (idx, None, local),
                    }
                })
                .collect()
        };

        let mut touched_hosts: HashSet<String> = HashSet::new();
        for (idx, ready, local) in evaluated {
            local.merge_into(session, &mut collision_cache);
            let leaf_id = candidate_leaves[idx].0.clone();
            let Some((att, old_knot_id, max_accept, seen_hosts)) = ready else {
                continue;
            };
            if seen_hosts.iter().any(|h| touched_hosts.contains(h)) {
                run_one_rehost_seq(
                    session,
                    leaf_id,
                    &mut ops,
                    &mut dependent_shaft_ids,
                    &mut replacements,
                    &mut collision_cache,
                );
                continue;
            }
            let result = {
                let mut sink = DeltaSink::Direct(&mut ops);
                commit_evaluated_fan(
                    session,
                    options.use_tip_index,
                    true,
                    options.auto_settings_band.tip_contact_diameter_mm,
                    att,
                    &mut sink,
                )
            };
            if !result.ok || result.kind.as_deref() != Some("leaf") {
                continue;
            }
            let Some(new_id) = result.entity_id else {
                continue;
            };
            if result.dist_mm.unwrap_or(f64::INFINITY) > max_accept {
                continue;
            }
            if let Some(hid) = result.host_id.as_ref() {
                touched_hosts.insert(hid.clone());
            }
            if let Some(new_leaf) = session.draft.leaves.get(&new_id) {
                if let Some(new_knot) = session.draft.knots.get(&new_leaf.parent_knot_id) {
                    dependent_shaft_ids.insert(new_knot.parent_shaft_id.clone());
                }
            }
            let _ = session.draft.remove_leaf_raw(&leaf_id);
            session.record_native_delta(&mut ops, DeltaOpDto::remove_entity("leaves", &leaf_id));
            if !old_knot_id.is_empty() && !session.draft.is_knot_referenced(&old_knot_id) {
                let _ = session.draft.remove_knot_raw(&old_knot_id);
                session.record_native_delta(
                    &mut ops,
                    DeltaOpDto::remove_primitive("knots", &old_knot_id),
                );
            }
            if options.use_tip_index {
                session.tip_index.remove_by_entity_id(&leaf_id);
                if let Some(entity_val) = session.draft.entity_json_for_tip_index("leaf", &new_id) {
                    session.tip_index.register_entity_json(
                        "leaf",
                        &entity_val,
                        options.auto_settings_band.tip_contact_diameter_mm,
                    );
                }
            }
            replacements.push(RehostReplacementDto {
                old_id: leaf_id,
                new_kind: "leaf".to_string(),
                new_id,
            });
        }
    }

    session.collision_cache = collision_cache;
    let rehosted_count = replacements.len() as u32;
    RehostLongLeavesOutcome {
        rehosted_count,
        replacements,
        delta: DraftDeltaDto {
            version: session.version,
            ops,
        },
    }
}

// ---------------------------------------------------------------------------
// 2. resolve_cross_orphans
// ---------------------------------------------------------------------------

pub struct ResolveCrossOrphansOutcome {
    pub resolved: Vec<CrossOrphanResolvedDto>,
    pub need_standalone: Vec<CrossOrphanContactDto>,
    pub delta: DraftDeltaDto,
}

fn live_member_contact(
    session: &Session,
    id: &str,
    model_id: &str,
    preserve_manual: bool,
    host_id: Option<String>,
    knot_id_override: Option<String>,
) -> Option<(&'static str, CrossOrphanContactDto, String)> {
    if let Some(leaf) = session.draft.leaves.get(id) {
        if leaf.model_id != model_id {
            return None;
        }
        if preserve_manual
            && leaf
                .generated_by
                .as_deref()
                .map_or(true, |g| g.is_empty())
        {
            return None;
        }
        let cone = &leaf.contact_cone;
        let tip_normal = cone
            .cap_anchor
            .as_ref()
            .map(|c| c.base_normal)
            .or(cone.surface_normal)
            .unwrap_or(cone.normal);
        let tip_dia = cone
            .profile
            .max_contact_diameter_mm
            .or_else(|| {
                let d = cone.profile.contact_diameter_mm;
                if d > 0.0 { Some(d) } else { None }
            });
        let kid = knot_id_override.unwrap_or_else(|| leaf.parent_knot_id.clone());
        return Some((
            "leaf",
            CrossOrphanContactDto {
                id: id.to_string(),
                kind: "leaf".to_string(),
                tip_pos: cone.pos,
                tip_normal: Some(tip_normal),
                origin: Some(leaf.origin.clone().unwrap_or_else(|| "overhang".to_string())),
                tip_diameter_mm: tip_dia,
                host_id,
                knot_id: if kid.is_empty() { None } else { Some(kid.clone()) },
            },
            kid,
        ));
    }
    if let Some(branch) = session.draft.branches.get(id) {
        if branch.model_id.as_deref() != Some(model_id) {
            return None;
        }
        if preserve_manual
            && branch
                .generated_by
                .as_deref()
                .map_or(true, |g| g.is_empty())
        {
            return None;
        }
        let cone = branch.contact_cone.as_ref()?;
        let tip_normal = cone
            .cap_anchor
            .as_ref()
            .map(|c| c.base_normal)
            .or(cone.surface_normal)
            .unwrap_or(cone.normal);
        let tip_dia = cone
            .profile
            .max_contact_diameter_mm
            .or_else(|| {
                let d = cone.profile.contact_diameter_mm;
                if d > 0.0 { Some(d) } else { None }
            });
        let kid = knot_id_override
            .or_else(|| branch.parent_knot_id.clone())
            .unwrap_or_default();
        return Some((
            "branch",
            CrossOrphanContactDto {
                id: id.to_string(),
                kind: "branch".to_string(),
                tip_pos: cone.pos,
                tip_normal: Some(tip_normal),
                origin: Some(branch.origin.clone().unwrap_or_else(|| "overhang".to_string())),
                tip_diameter_mm: tip_dia,
                host_id,
                knot_id: if kid.is_empty() { None } else { Some(kid.clone()) },
            },
            kid,
        ));
    }
    None
}

fn remove_member_and_unused_knots_native(
    session: &mut Session,
    ops: &mut Vec<DeltaOpDto>,
    member_type_id: &str,
    member_id: &str,
    knot_id_hint: Option<&str>,
) {
    let mut owned_shaft_ids: HashSet<String> = HashSet::new();
    let removed_knot_id: Option<String> = match member_type_id {
        "leaf" => {
            let kid = knot_id_hint
                .map(str::to_string)
                .or_else(|| {
                    session
                        .draft
                        .leaves
                        .get(member_id)
                        .map(|l| l.parent_knot_id.clone())
                });
            let _ = session.draft.remove_leaf_raw(member_id);
            session.record_native_delta(ops, DeltaOpDto::remove_entity("leaves", member_id));
            kid
        }
        "branch" => {
            owned_shaft_ids.insert(member_id.to_string());
            let kid = if let Some(b) = session.draft.branches.get(member_id) {
                for seg in &b.segments {
                    owned_shaft_ids.insert(seg.id.clone());
                }
                knot_id_hint
                    .map(str::to_string)
                    .or_else(|| b.parent_knot_id.clone())
            } else {
                knot_id_hint.map(str::to_string)
            };
            let _ = session.draft.remove_branch_raw(member_id);
            session.record_native_delta(ops, DeltaOpDto::remove_entity("branches", member_id));
            kid
        }
        _ => return,
    };

    let mut candidate_orphan_knots: Vec<String> = Vec::new();
    if let Some(kid) = removed_knot_id.filter(|k| !k.is_empty()) {
        candidate_orphan_knots.push(kid);
    }

    if !owned_shaft_ids.is_empty() {
        let branch_knot_ids: HashSet<String> = session
            .draft
            .knots
            .values()
            .filter(|k| owned_shaft_ids.contains(&k.parent_shaft_id))
            .map(|k| k.id.clone())
            .collect();
        for bkid in &branch_knot_ids {
            candidate_orphan_knots.push(bkid.clone());
        }
        if !branch_knot_ids.is_empty() {
            let remove_braces: Vec<(String, String, String)> = session
                .draft
                .braces
                .values()
                .filter(|b| {
                    branch_knot_ids.contains(&b.start_knot_id)
                        || branch_knot_ids.contains(&b.end_knot_id)
                })
                .map(|b| (b.id.clone(), b.start_knot_id.clone(), b.end_knot_id.clone()))
                .collect();
            for (bid, sk, ek) in remove_braces {
                let _ = session.draft.remove_brace_raw(&bid);
                session.record_native_delta(ops, DeltaOpDto::remove_entity("braces", &bid));
                if !sk.is_empty() {
                    candidate_orphan_knots.push(sk);
                }
                if !ek.is_empty() {
                    candidate_orphan_knots.push(ek);
                }
            }
            let remove_ks: Vec<(String, Option<String>, Option<String>)> = session
                .draft
                .kickstands
                .values()
                .filter(|ks| {
                    ks.host_knot_id
                        .as_deref()
                        .map_or(false, |k| branch_knot_ids.contains(k))
                        || ks
                            .host_segment_id
                            .as_deref()
                            .map_or(false, |s| owned_shaft_ids.contains(s))
                })
                .map(|ks| (ks.id.clone(), ks.host_knot_id.clone(), ks.root_id.clone()))
                .collect();
            let mut candidate_roots: Vec<String> = Vec::new();
            for (ks_id, hkid, rid) in remove_ks {
                let _ = session.draft.remove_kickstand_raw(&ks_id);
                session.record_native_delta(ops, DeltaOpDto::remove_entity("kickstands", &ks_id));
                if let Some(k) = hkid.filter(|s| !s.is_empty()) {
                    candidate_orphan_knots.push(k);
                }
                if let Some(r) = rid.filter(|s| !s.is_empty()) {
                    candidate_roots.push(r);
                }
            }
            for rid in candidate_roots {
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
                if !still_used && session.draft.roots.contains_key(&rid) {
                    let _ = session.draft.remove_root_raw(&rid);
                    session.record_native_delta(ops, DeltaOpDto::remove_primitive("roots", &rid));
                }
            }
        }
    }

    let mut seen_knots: HashSet<String> = HashSet::new();
    for kid in candidate_orphan_knots {
        if !seen_knots.insert(kid.clone()) {
            continue;
        }
        if session.draft.knots.contains_key(&kid) && !session.draft.is_knot_referenced(&kid) {
            let _ = session.draft.remove_knot_raw(&kid);
            session.record_native_delta(ops, DeltaOpDto::remove_primitive("knots", &kid));
        }
    }
}

pub(crate) fn run_resolve_cross_orphans(
    session: &mut Session,
    options: &ResolveCrossOrphansOptionsDto,
    geom: &PreparedGeometry,
) -> ResolveCrossOrphansOutcome {
    let model_id = session.model_id.clone();
    let grid_host_ids: HashSet<String> = options.grid_host_ids.iter().cloned().collect();
    let empty_excluded: HashSet<String> = HashSet::new();
    let mode = options
        .normal_synthesis_mode
        .as_deref()
        .unwrap_or(&session.settings.normal_synthesis_mode)
        .to_string();
    let host_ratio = options
        .member_host_shaft_ratio
        .unwrap_or(session.settings.member_host_shaft_ratio);

    let pending_cross_branch_ids: HashSet<String> = options
        .orphans
        .iter()
        .filter(|o| o.kind == "branch")
        .map(|o| o.id.clone())
        .collect();

    let mut ordered: Vec<(usize, bool, Vec3)> = options
        .orphans
        .iter()
        .enumerate()
        .map(|(idx, o)| {
            let pos = session
                .draft
                .leaves
                .get(&o.id)
                .map(|l| l.contact_cone.pos)
                .or_else(|| {
                    session
                        .draft
                        .branches
                        .get(&o.id)
                        .and_then(|b| b.contact_cone.as_ref().map(|c| c.pos))
                });
            match pos {
                Some(p) => (idx, true, p),
                None => (idx, false, Vec3::zero()),
            }
        })
        .collect();
    ordered.sort_by(|a, b| {
        b.1.cmp(&a.1)
            .then_with(|| cmp_f64(a.2.z, b.2.z))
            .then_with(|| cmp_f64(a.2.x, b.2.x))
            .then_with(|| cmp_f64(a.2.y, b.2.y))
            .then_with(|| a.0.cmp(&b.0))
    });

    // Pre-warm normals and branch cones in Rayon across all cross orphans.
    let mut prefetch_targets: Vec<(Vec3, bool)> = Vec::new();
    let mut cone_prewarm_items: Vec<(Vec3, Vec3, Option<f64>)> = Vec::new();
    for &(idx, has_pos, _) in &ordered {
        if !has_pos {
            continue;
        }
        let o = &options.orphans[idx];
        if let Some((_, contact, _)) = live_member_contact(
            session,
            &o.id,
            &model_id,
            options.preserve_manual,
            o.host_id.clone(),
            o.knot_id.clone(),
        ) {
            let normal = contact.tip_normal.unwrap_or(Vec3::new(0.0, 0.0, -1.0));
            if normal.z.abs() >= 0.25 {
                prefetch_targets.push((contact.tip_pos, true));
            }
            cone_prewarm_items.push((contact.tip_pos, normal, contact.tip_diameter_mm));
        }
    }
    prefetch_normals_par(
        session,
        geom,
        &prefetch_targets,
        &mode,
        options.auto_settings_band.tip_contact_diameter_mm * 0.5,
        options.leaf_cap_orbit,
        options.leaf_rim_slack_deg,
    );
    if options.cross_rehost_radius_mm > 4.5 && !cone_prewarm_items.is_empty() {
        let host_diameters = collect_host_diameters(session);
        let band = &options.auto_settings_band;
        let mut specs: Vec<geometry::BranchConePrewarmSpec> =
            Vec::with_capacity(cone_prewarm_items.len() * 2);
        for (tip_pos, tip_normal, tip_dia) in cone_prewarm_items {
            let key = super::NormalCacheKey::new(
                tip_pos,
                &mode,
                band.tip_contact_diameter_mm * 0.5,
                options.leaf_cap_orbit,
                options.leaf_rim_slack_deg,
                true,
            );
            let (eff_pos, eff_norm) = if tip_normal.z.abs() < 0.25 {
                let l = tip_normal.hypot();
                let n = if l > 0.0 {
                    tip_normal.scale(1.0 / l)
                } else {
                    Vec3::new(0.0, 0.0, -1.0)
                };
                (tip_pos, n)
            } else if let Some(res) = session.normal_cache.get(&key) {
                if !res.hit || (res.point.z - tip_pos.z).abs() > 0.35 {
                    (tip_pos, tip_normal)
                } else {
                    (res.point, res.normal)
                }
            } else {
                (tip_pos, tip_normal)
            };
            let capped = tip_dia.map(|d| 0.22_f64.max(d));
            let tc = Some(capped.unwrap_or(band.tip_contact_diameter_mm));
            specs.push(geometry::BranchConePrewarmSpec {
                tip_pos: eff_pos,
                tip_normal: eff_norm,
                shaft_diameter_mm: band.shaft_diameter_mm,
                tip_contact_diameter_mm: tc,
                tip_length_mm: Some(band.tip_length_mm),
                tip_penetration_mm: Some(band.tip_penetration_mm),
            });
            for &hd in &host_diameters {
                let floored = band.shaft_diameter_mm.max(hd * host_ratio);
                if (floored - band.shaft_diameter_mm).abs() > 1e-6 {
                    specs.push(geometry::BranchConePrewarmSpec {
                        tip_pos: eff_pos,
                        tip_normal: eff_norm,
                        shaft_diameter_mm: floored,
                        tip_contact_diameter_mm: tc,
                        tip_length_mm: Some(band.tip_length_mm),
                        tip_penetration_mm: Some(band.tip_penetration_mm),
                    });
                }
            }
        }
        geometry::prewarm_branch_cones_par(geom, &session.settings, &specs, &mut session.cone_cache);
    }

    let mut collision_cache = std::mem::take(&mut session.collision_cache);
    collision_cache.trim_if_large();
    let mut ops: Vec<DeltaOpDto> = Vec::new();
    let mut resolved: Vec<CrossOrphanResolvedDto> = Vec::new();
    let mut need_standalone: Vec<CrossOrphanContactDto> = Vec::new();

    for (idx, _, _) in ordered {
        let o = &options.orphans[idx];
        let Some((member_type_id, own_contact, own_knot_id)) = live_member_contact(
            session,
            &o.id,
            &model_id,
            options.preserve_manual,
            o.host_id.clone(),
            o.knot_id.clone(),
        ) else {
            continue;
        };

        // Collect downstream 2-level children when removing a crossing branch.
        let mut extracted_tree: Vec<(String, &'static str, Option<String>, CrossOrphanContactDto)> =
            Vec::new();
        if member_type_id == "branch" {
            let mut queue_ids: Vec<String> = vec![o.id.clone()];
            if let Some(b) = session.draft.branches.get(&o.id) {
                for seg in &b.segments {
                    queue_ids.push(seg.id.clone());
                }
            }
            let mut collected: HashSet<String> = HashSet::new();
            collected.insert(o.id.clone());
            session.draft.with_topology_index(|topo| {
                let mut cursor = 0;
                while cursor < queue_ids.len() {
                    let sid = queue_ids[cursor].clone();
                    cursor += 1;
                    let Some(kids) = topo.knots_by_shaft.get(&sid) else {
                        continue;
                    };
                    for kid in kids {
                        let Some(hosted) = topo.hosted_by_knot.get(kid) else {
                            continue;
                        };
                        for m in hosted {
                            if m.model_id != model_id || !collected.insert(m.id.clone()) {
                                continue;
                            }
                            if let Some((ct, contact, _)) = live_member_contact(
                                session,
                                &m.id,
                                &model_id,
                                false,
                                Some(o.id.clone()),
                                Some(kid.clone()),
                            ) {
                                extracted_tree.push((
                                    m.id.clone(),
                                    ct,
                                    Some(kid.clone()),
                                    contact,
                                ));
                            }
                            if m.type_id == "branch" {
                                queue_ids.push(m.id.clone());
                                for seg_id in &m.segment_ids {
                                    queue_ids.push(seg_id.clone());
                                }
                            }
                        }
                    }
                }
            });
        }

        // Remove children bottom-up first, then the crossing member itself.
        for (cid, ct, ckid, _) in extracted_tree.iter().rev() {
            remove_member_and_unused_knots_native(session, &mut ops, ct, cid, ckid.as_deref());
            if options.use_tip_index {
                session.tip_index.remove_by_entity_id(cid);
            }
        }
        remove_member_and_unused_knots_native(
            session,
            &mut ops,
            member_type_id,
            &o.id,
            if own_knot_id.is_empty() {
                None
            } else {
                Some(own_knot_id.as_str())
            },
        );
        if options.use_tip_index {
            session.tip_index.remove_by_entity_id(&o.id);
        }

        let mut contacts_to_resolve: Vec<CrossOrphanContactDto> =
            Vec::with_capacity(1 + extracted_tree.len());
        contacts_to_resolve.push(own_contact);
        for (_, _, _, contact) in extracted_tree {
            contacts_to_resolve.push(contact);
        }

        for contact in contacts_to_resolve {
            let pool = session
                .draft
                .collect_trunk_and_branch_fan_shaft_points_near(
                    &model_id,
                    contact.tip_pos,
                    options.cross_rehost_radius_mm,
                );
            let mut rehosted = false;
            if !pool.is_empty() {
                let mut excl_entities = HashSet::new();
                excl_entities.insert(contact.id.clone());
                let excl_cand_hosts = if pending_cross_branch_ids.is_empty() {
                    None
                } else {
                    Some(pending_cross_branch_ids.clone())
                };
                let knot_prefix = format!("auto-cross-rehost-{}", contact.id);
                let call = FanLeafCall {
                    target: contact.tip_pos,
                    model_id: &model_id,
                    shaft_points: &pool,
                    grid_host_ids: &grid_host_ids,
                    knot_id_prefix: &knot_prefix,
                    fan_radius_mm: options.cross_rehost_radius_mm,
                    grid_host_fan_radius_mm: options.cross_rehost_radius_mm,
                    max_angle_deg: options.cross_max_angle_deg,
                    max_attachments: options.max_attachments,
                    origin: Some(contact.origin.as_deref().unwrap_or("overhang")),
                    host_order: "nearest",
                    rescue_span_override_mm: RescueSpanOverride::Absent,
                    exclude_host_ids: &empty_excluded,
                    exclude_member_id: Some(&contact.id),
                    auto_settings_band: &options.auto_settings_band,
                    tip_diameter_mm: contact.tip_diameter_mm,
                    leaf_cap_orbit: options.leaf_cap_orbit,
                    leaf_rim_slack_deg: options.leaf_rim_slack_deg,
                    edge_safeguards: options.edge_safeguards,
                    normal_synthesis_mode: &mode,
                    member_host_shaft_ratio: host_ratio,
                    tip_options: FanTipOptions {
                        tip_index: options.use_tip_index,
                        exclude_entity_ids: Some(excl_entities),
                        exclude_candidate_host_ids: excl_cand_hosts,
                        allow_colocated_brace: false,
                        relaxed_protected_packing: false,
                        defer_tip_index_update: true,
                        allow_supersede: Some(false),
                        pre_resolved_tip: true,
                        pre_resolved_normal: contact.tip_normal,
                        skip_surface_raycast: false,
                        min_knot_z: None,
                        reject_non_leaf: false,
                        max_accepted_span_mm: None,
                        validate_leaf_frustum: false,
                    },
                };
                let res = fan::fan_leaf_to_host_native_cached(
                    session,
                    &call,
                    geom,
                    &mut ops,
                    &mut collision_cache,
                );
                if res.ok {
                    if let (Some(kind), Some(new_id)) = (res.kind, res.entity_id) {
                        if options.use_tip_index {
                            if let Some(entity_val) =
                                session.draft.entity_json_for_tip_index(&kind, &new_id)
                            {
                                session.tip_index.register_entity_json(
                                    &kind,
                                    &entity_val,
                                    options.auto_settings_band.tip_contact_diameter_mm,
                                );
                            }
                        }
                        resolved.push(CrossOrphanResolvedDto {
                            old_id: contact.id.clone(),
                            new_kind: kind,
                            new_id,
                            contact: contact.clone(),
                        });
                        rehosted = true;
                    }
                }
            }
            if !rehosted {
                need_standalone.push(contact);
            }
        }
    }

    session.collision_cache = collision_cache;
    ResolveCrossOrphansOutcome {
        resolved,
        need_standalone,
        delta: DraftDeltaDto {
            version: session.version,
            ops,
        },
    }
}

// ---------------------------------------------------------------------------
// 3. consolidate_trunks
// ---------------------------------------------------------------------------

pub struct ConsolidateTrunksOutcome {
    pub converted: Vec<ConsolidateConvertedDto>,
    pub failed: Vec<ConsolidateFailedDto>,
    pub refusals: BTreeMap<String, u32>,
    pub delta: DraftDeltaDto,
}

pub(crate) fn run_consolidate_trunks(
    session: &mut Session,
    options: &ConsolidateTrunksOptionsDto,
    geom: &PreparedGeometry,
) -> ConsolidateTrunksOutcome {
    let model_id = session.model_id.clone();
    let mut grid_host_ids: HashSet<String> = options.grid_host_ids.iter().cloned().collect();
    let mode = options
        .normal_synthesis_mode
        .as_deref()
        .unwrap_or(&session.settings.normal_synthesis_mode)
        .to_string();
    let host_ratio = options
        .member_host_shaft_ratio
        .unwrap_or(session.settings.member_host_shaft_ratio);

    // Pre-warm surface normals + branch cones for all convertible trunk tips in Rayon.
    let mut prefetch_targets: Vec<(Vec3, bool)> = Vec::new();
    let mut cone_tips: Vec<(Vec3, Option<f64>)> = Vec::new();
    for cand in &options.candidates {
        if let Some(host) = session.draft.host_entity(&cand.host_type_id, &cand.host_id) {
            if let Some(cone) = host.contact_cone.as_ref() {
                prefetch_targets.push((cone.pos, false));
                cone_tips.push((cone.pos, cone.profile.max_contact_diameter_mm));
            }
        }
    }
    prefetch_normals_par(
        session,
        geom,
        &prefetch_targets,
        &mode,
        options.auto_settings_band.tip_contact_diameter_mm * 0.5,
        options.leaf_cap_orbit,
        options.leaf_rim_slack_deg,
    );
    if options.con_fan_radius_mm > 4.5 && !cone_tips.is_empty() {
        let host_diameters = collect_host_diameters(session);
        let band = &options.auto_settings_band;
        let mut specs: Vec<geometry::BranchConePrewarmSpec> =
            Vec::with_capacity(cone_tips.len() * 2);
        for (tip, tip_dia) in cone_tips {
            let key = super::NormalCacheKey::new(
                tip,
                &mode,
                band.tip_contact_diameter_mm * 0.5,
                options.leaf_cap_orbit,
                options.leaf_rim_slack_deg,
                false,
            );
            let Some(res) = session.normal_cache.get(&key) else {
                continue;
            };
            let capped = tip_dia.map(|d| 0.22_f64.max(d));
            let tc = Some(capped.unwrap_or(band.tip_contact_diameter_mm));
            specs.push(geometry::BranchConePrewarmSpec {
                tip_pos: res.point,
                tip_normal: res.normal,
                shaft_diameter_mm: band.shaft_diameter_mm,
                tip_contact_diameter_mm: tc,
                tip_length_mm: Some(band.tip_length_mm),
                tip_penetration_mm: Some(band.tip_penetration_mm),
            });
            for &hd in &host_diameters {
                let floored = band.shaft_diameter_mm.max(hd * host_ratio);
                if (floored - band.shaft_diameter_mm).abs() > 1e-6 {
                    specs.push(geometry::BranchConePrewarmSpec {
                        tip_pos: res.point,
                        tip_normal: res.normal,
                        shaft_diameter_mm: floored,
                        tip_contact_diameter_mm: tc,
                        tip_length_mm: Some(band.tip_length_mm),
                        tip_penetration_mm: Some(band.tip_penetration_mm),
                    });
                }
            }
        }
        geometry::prewarm_branch_cones_par(geom, &session.settings, &specs, &mut session.cone_cache);
    }

    let mut collision_cache = std::mem::take(&mut session.collision_cache);
    collision_cache.trim_if_large();
    let mut ops: Vec<DeltaOpDto> = Vec::new();
    let mut converted: Vec<ConsolidateConvertedDto> = Vec::new();
    let mut converted_ids: HashSet<String> = HashSet::new();
    let mut failed_last: Vec<ConsolidateFailedDto> = Vec::new();
    let mut refusals: BTreeMap<String, u32> = BTreeMap::new();
    let max_passes = options.max_passes.max(1);

    for pass in 0..max_passes {
        let mut converted_this_pass = 0u32;
        failed_last.clear();

        let mut pending: Vec<usize> = (0..options.candidates.len()).collect();
        while !pending.is_empty() {
            let mut live_pending: Vec<usize> = Vec::with_capacity(pending.len());
            let mut live_footprints: Vec<SpatialFootprint2D> = Vec::with_capacity(pending.len());
            for idx in pending {
                let cand = &options.candidates[idx];
                if converted_ids.contains(&cand.host_id) {
                    continue;
                }
                if session
                    .draft
                    .count_attachments_on_host(&cand.host_type_id, &cand.host_id)
                    > 0
                {
                    continue;
                }
                let Some(host) = session.draft.host_entity(&cand.host_type_id, &cand.host_id)
                else {
                    continue;
                };
                if host.model_id.as_deref() != Some(model_id.as_str()) {
                    continue;
                }
                let Some(cone) = host.contact_cone.as_ref() else {
                    continue;
                };
                let pool_radius = cand.host_con_radius_mm.max(options.con_fan_radius_mm);
                let fp = SpatialFootprint2D::from_point(cone.pos, pool_radius + 3.0);
                live_pending.push(idx);
                live_footprints.push(fp);
            }
            if live_pending.is_empty() {
                break;
            }

            let pos_list: Vec<usize> = (0..live_pending.len()).collect();
            let (wave_pos, rem_pos) = pick_disjoint_wave_indices(
                &pos_list,
                |p| live_footprints[p],
                |_| None,
                96,
            );
            let wave: Vec<usize> = wave_pos.into_iter().map(|p| live_pending[p]).collect();
            pending = rem_pos.into_iter().map(|p| live_pending[p]).collect();

            let run_one_con_seq = |session: &mut Session,
                                       idx: usize,
                                       grid_host_ids: &mut HashSet<String>,
                                       converted_ids: &mut HashSet<String>,
                                       converted: &mut Vec<ConsolidateConvertedDto>,
                                       failed_last: &mut Vec<ConsolidateFailedDto>,
                                       refusals: &mut BTreeMap<String, u32>,
                                       ops: &mut Vec<DeltaOpDto>,
                                       collision_cache: &mut fan::FanCollisionCache,
                                       converted_this_pass: &mut u32|
             -> Option<String> {
                let cand = &options.candidates[idx];
                if converted_ids.contains(&cand.host_id) {
                    return None;
                }
                if session
                    .draft
                    .count_attachments_on_host(&cand.host_type_id, &cand.host_id)
                    > 0
                {
                    return None;
                }
                let (tip, explicit_tip_cap_mm, root_id) = {
                    let Some(host) = session.draft.host_entity(&cand.host_type_id, &cand.host_id)
                    else {
                        return None;
                    };
                    if host.model_id.as_deref() != Some(model_id.as_str()) {
                        return None;
                    }
                    let Some(cone) = host.contact_cone.as_ref() else {
                        return None;
                    };
                    (
                        cone.pos,
                        cone.profile.max_contact_diameter_mm,
                        host.root_id.clone(),
                    )
                };
                let pool_radius = cand.host_con_radius_mm.max(options.con_fan_radius_mm);
                let pool = session
                    .draft
                    .collect_host_fan_shaft_points_near(&model_id, tip, pool_radius);
                let mut excl_host: HashSet<String> = HashSet::new();
                excl_host.insert(cand.host_id.clone());
                let knot_prefix = format!("auto-con-{}-p{pass}", cand.host_id);
                let call = FanLeafCall {
                    target: tip,
                    model_id: &model_id,
                    shaft_points: &pool,
                    grid_host_ids,
                    knot_id_prefix: &knot_prefix,
                    fan_radius_mm: cand.host_con_radius_mm,
                    grid_host_fan_radius_mm: cand.host_con_radius_mm,
                    max_angle_deg: options.con_fan_max_angle_deg,
                    max_attachments: cand.host_max_chunk,
                    origin: Some(&cand.consolidated_origin),
                    host_order: "nearest",
                    rescue_span_override_mm: RescueSpanOverride::Absent,
                    exclude_host_ids: &excl_host,
                    exclude_member_id: None,
                    auto_settings_band: &options.auto_settings_band,
                    tip_diameter_mm: explicit_tip_cap_mm,
                    leaf_cap_orbit: options.leaf_cap_orbit,
                    leaf_rim_slack_deg: options.leaf_rim_slack_deg,
                    edge_safeguards: options.edge_safeguards,
                    normal_synthesis_mode: &mode,
                    member_host_shaft_ratio: host_ratio,
                    tip_options: FanTipOptions {
                        tip_index: options.use_tip_index,
                        exclude_entity_ids: Some(excl_host.clone()),
                        exclude_candidate_host_ids: None,
                        allow_colocated_brace: false,
                        relaxed_protected_packing: false,
                        defer_tip_index_update: true,
                        allow_supersede: Some(false),
                        pre_resolved_tip: false,
                        pre_resolved_normal: None,
                        skip_surface_raycast: false,
                        min_knot_z: None,
                        reject_non_leaf: false,
                        max_accepted_span_mm: None,
                        validate_leaf_frustum: false,
                    },
                };
                let res = fan::fan_leaf_to_host_native_cached(
                    session,
                    &call,
                    geom,
                    ops,
                    collision_cache,
                );
                if !res.ok {
                    let reason = res.reason.unwrap_or_else(|| "noHost".to_string());
                    *refusals.entry(reason.clone()).or_insert(0) += 1;
                    failed_last.push(ConsolidateFailedDto {
                        host_id: cand.host_id.clone(),
                        host_type_id: cand.host_type_id.clone(),
                        origin_kind: cand.origin_kind.clone(),
                        consolidated_origin: cand.consolidated_origin.clone(),
                        reason,
                    });
                    return None;
                }
                let Some(new_kind) = res.kind else {
                    return None;
                };
                let Some(new_id) = res.entity_id else {
                    return None;
                };
                let attached_host_id = res.host_id.clone();
                let coll_key = match cand.host_type_id.as_str() {
                    "trunk" => "trunks",
                    "branch" => "branches",
                    "stick" => "sticks",
                    "twig" => "twigs",
                    _ => "trunks",
                };
                let _ = session
                    .draft
                    .remove_host_raw(&cand.host_type_id, &cand.host_id);
                session.record_native_delta(
                    ops,
                    DeltaOpDto::remove_entity(coll_key, &cand.host_id),
                );
                if let Some(rid) = root_id.as_deref().filter(|r| !r.is_empty()) {
                    let still_used = session
                        .draft
                        .trunks
                        .values()
                        .any(|t| t.root_id.as_deref() == Some(rid))
                        || session
                            .draft
                            .kickstands
                            .values()
                            .any(|k| k.root_id.as_deref() == Some(rid));
                    if !still_used && session.draft.roots.contains_key(rid) {
                        let _ = session.draft.remove_root_raw(rid);
                        session.record_native_delta(
                            ops,
                            DeltaOpDto::remove_primitive("roots", rid),
                        );
                    }
                }
                if options.use_tip_index {
                    session.tip_index.remove_by_entity_id(&cand.host_id);
                    if let Some(entity_val) =
                        session.draft.entity_json_for_tip_index(&new_kind, &new_id)
                    {
                        session.tip_index.register_entity_json(
                            &new_kind,
                            &entity_val,
                            options.auto_settings_band.tip_contact_diameter_mm,
                        );
                    }
                }
                grid_host_ids.remove(&cand.host_id);
                converted_ids.insert(cand.host_id.clone());
                converted.push(ConsolidateConvertedDto {
                    host_id: cand.host_id.clone(),
                    host_type_id: cand.host_type_id.clone(),
                    origin_kind: cand.origin_kind.clone(),
                    new_kind,
                    new_id,
                });
                *converted_this_pass += 1;
                attached_host_id
            };

            if wave.len() < 2 {
                for idx in wave {
                    let _ = run_one_con_seq(
                        session,
                        idx,
                        &mut grid_host_ids,
                        &mut converted_ids,
                        &mut converted,
                        &mut failed_last,
                        &mut refusals,
                        &mut ops,
                        &mut collision_cache,
                        &mut converted_this_pass,
                    );
                }
                continue;
            }

            session.draft.warm_read_caches();
            let evaluated: Vec<(
                usize,
                EvaluatedFanOutcome,
                Option<String>,
                Vec<String>,
                FanLocalCaches,
            )> = {
                let ro_env = FanReadOnlyEnv {
                    draft: &session.draft,
                    tip_index: &session.tip_index,
                    settings: &session.settings,
                    ro_cone_cache: &session.cone_cache,
                    ro_normal_cache: &session.normal_cache,
                    ro_collision_cache: &collision_cache,
                };
                wave.into_par_iter()
                    .map(|idx| {
                        let mut local = FanLocalCaches::default();
                        let cand = &options.candidates[idx];
                        let Some(host) =
                            ro_env.draft.host_entity(&cand.host_type_id, &cand.host_id)
                        else {
                            return (
                                idx,
                                EvaluatedFanOutcome::Refused(
                                    super::protocol::FanPlaceResultDto::refusal("noHost"),
                                ),
                                None,
                                Vec::new(),
                                local,
                            );
                        };
                        let Some(cone) = host.contact_cone.as_ref() else {
                            return (
                                idx,
                                EvaluatedFanOutcome::Refused(
                                    super::protocol::FanPlaceResultDto::refusal("noHost"),
                                ),
                                None,
                                Vec::new(),
                                local,
                            );
                        };
                        let pool_radius = cand.host_con_radius_mm.max(options.con_fan_radius_mm);
                        let pool = ro_env
                            .draft
                            .collect_host_fan_shaft_points_near(&model_id, cone.pos, pool_radius);
                        let seen_hosts: Vec<String> = pool
                            .iter()
                            .map(|sp| sp.host_id.clone())
                            .collect::<HashSet<_>>()
                            .into_iter()
                            .collect();
                        let mut excl_host: HashSet<String> = HashSet::new();
                        excl_host.insert(cand.host_id.clone());
                        let knot_prefix = format!("auto-con-{}-p{pass}", cand.host_id);
                        let call = FanLeafCall {
                            target: cone.pos,
                            model_id: &model_id,
                            shaft_points: &pool,
                            grid_host_ids: &grid_host_ids,
                            knot_id_prefix: &knot_prefix,
                            fan_radius_mm: cand.host_con_radius_mm,
                            grid_host_fan_radius_mm: cand.host_con_radius_mm,
                            max_angle_deg: options.con_fan_max_angle_deg,
                            max_attachments: cand.host_max_chunk,
                            origin: Some(&cand.consolidated_origin),
                            host_order: "nearest",
                            rescue_span_override_mm: RescueSpanOverride::Absent,
                            exclude_host_ids: &excl_host,
                            exclude_member_id: None,
                            auto_settings_band: &options.auto_settings_band,
                            tip_diameter_mm: cone.profile.max_contact_diameter_mm,
                            leaf_cap_orbit: options.leaf_cap_orbit,
                            leaf_rim_slack_deg: options.leaf_rim_slack_deg,
                            edge_safeguards: options.edge_safeguards,
                            normal_synthesis_mode: &mode,
                            member_host_shaft_ratio: host_ratio,
                            tip_options: FanTipOptions {
                                tip_index: options.use_tip_index,
                                exclude_entity_ids: Some(excl_host.clone()),
                                exclude_candidate_host_ids: None,
                                allow_colocated_brace: false,
                                relaxed_protected_packing: false,
                                defer_tip_index_update: true,
                                allow_supersede: Some(false),
                                pre_resolved_tip: false,
                                pre_resolved_normal: None,
                                skip_surface_raycast: false,
                                min_knot_z: None,
                                reject_non_leaf: false,
                                max_accepted_span_mm: None,
                                validate_leaf_frustum: false,
                            },
                        };
                        let outcome = evaluate_fan_leaf_readonly(&ro_env, &mut local, &call, geom);
                        (idx, outcome, host.root_id.clone(), seen_hosts, local)
                    })
                    .collect()
            };

            let mut touched_hosts: HashSet<String> = HashSet::new();
            for (idx, outcome, root_id, seen_hosts, local) in evaluated {
                local.merge_into(session, &mut collision_cache);
                let cand = &options.candidates[idx];
                if converted_ids.contains(&cand.host_id) {
                    continue;
                }
                if session
                    .draft
                    .count_attachments_on_host(&cand.host_type_id, &cand.host_id)
                    > 0
                {
                    continue;
                }
                if seen_hosts.iter().any(|h| touched_hosts.contains(h))
                    || touched_hosts.contains(&cand.host_id)
                {
                    if let Some(hid) = run_one_con_seq(
                        session,
                        idx,
                        &mut grid_host_ids,
                        &mut converted_ids,
                        &mut converted,
                        &mut failed_last,
                        &mut refusals,
                        &mut ops,
                        &mut collision_cache,
                        &mut converted_this_pass,
                    ) {
                        touched_hosts.insert(hid);
                        touched_hosts.insert(cand.host_id.clone());
                    }
                    continue;
                }
                match outcome {
                    EvaluatedFanOutcome::Attach(att) => {
                        let res = {
                            let mut sink = DeltaSink::Direct(&mut ops);
                            commit_evaluated_fan(
                                session,
                                options.use_tip_index,
                                true,
                                options.auto_settings_band.tip_contact_diameter_mm,
                                att,
                                &mut sink,
                            )
                        };
                        if let (Some(new_kind), Some(new_id)) = (res.kind, res.entity_id) {
                            if let Some(hid) = res.host_id {
                                touched_hosts.insert(hid);
                            }
                            touched_hosts.insert(cand.host_id.clone());
                            let coll_key = match cand.host_type_id.as_str() {
                                "trunk" => "trunks",
                                "branch" => "branches",
                                "stick" => "sticks",
                                "twig" => "twigs",
                                _ => "trunks",
                            };
                            let _ = session
                                .draft
                                .remove_host_raw(&cand.host_type_id, &cand.host_id);
                            session.record_native_delta(
                                &mut ops,
                                DeltaOpDto::remove_entity(coll_key, &cand.host_id),
                            );
                            if let Some(rid) = root_id.as_deref().filter(|r| !r.is_empty()) {
                                let still_used = session
                                    .draft
                                    .trunks
                                    .values()
                                    .any(|t| t.root_id.as_deref() == Some(rid))
                                    || session
                                        .draft
                                        .kickstands
                                        .values()
                                        .any(|k| k.root_id.as_deref() == Some(rid));
                                if !still_used && session.draft.roots.contains_key(rid) {
                                    let _ = session.draft.remove_root_raw(rid);
                                    session.record_native_delta(
                                        &mut ops,
                                        DeltaOpDto::remove_primitive("roots", rid),
                                    );
                                }
                            }
                            if options.use_tip_index {
                                session.tip_index.remove_by_entity_id(&cand.host_id);
                                if let Some(entity_val) = session
                                    .draft
                                    .entity_json_for_tip_index(&new_kind, &new_id)
                                {
                                    session.tip_index.register_entity_json(
                                        &new_kind,
                                        &entity_val,
                                        options.auto_settings_band.tip_contact_diameter_mm,
                                    );
                                }
                            }
                            grid_host_ids.remove(&cand.host_id);
                            converted_ids.insert(cand.host_id.clone());
                            converted.push(ConsolidateConvertedDto {
                                host_id: cand.host_id.clone(),
                                host_type_id: cand.host_type_id.clone(),
                                origin_kind: cand.origin_kind.clone(),
                                new_kind,
                                new_id,
                            });
                            converted_this_pass += 1;
                        }
                    }
                    EvaluatedFanOutcome::Refused(res) | EvaluatedFanOutcome::DryRunSuccess(res) => {
                        let reason = res.reason.unwrap_or_else(|| "noHost".to_string());
                        *refusals.entry(reason.clone()).or_insert(0) += 1;
                        failed_last.push(ConsolidateFailedDto {
                            host_id: cand.host_id.clone(),
                            host_type_id: cand.host_type_id.clone(),
                            origin_kind: cand.origin_kind.clone(),
                            consolidated_origin: cand.consolidated_origin.clone(),
                            reason,
                        });
                    }
                }
            }
        }

        if converted_this_pass == 0 {
            break;
        }
    }

    session.collision_cache = collision_cache;
    ConsolidateTrunksOutcome {
        converted,
        failed: failed_last,
        refusals,
        delta: DraftDeltaDto {
            version: session.version,
            ops,
        },
    }
}
