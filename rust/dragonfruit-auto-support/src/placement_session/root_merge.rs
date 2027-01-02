//! Native port of `mergeNearbyTrunkRoots` (autoPlace.ts:8948-9635).
//!
//! Co-located and mid-shaft crossing trunks share existing hosts. For each
//! candidate pair the shorter trunk is dissolved and every contact it served
//! (its own tip and each hosted member's tip) is re-fanned onto the taller
//! survivor or across nearby clear hosts through the shared native fan kernel.
//!
//! All pair discovery, ordering, refusal tallies and draft mutation ordering
//! mirror the JS function exactly; geometry comes from the session's
//! precomputed `PreparedGeometry` instead of a `THREE.Mesh`.

use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap, HashSet};

use rayon::prelude::*;

use super::draft::NativeDraft;
use super::fan::{
    self, commit_evaluated_fan, evaluate_fan_leaf_readonly, pick_disjoint_wave_indices,
    DeferredCreatedOp, DeltaSink, EvaluatedAttachment, EvaluatedFanOutcome, FanLeafCall,
    FanLocalCaches, FanReadOnlyEnv, FanTipOptions, SpatialFootprint2D,
};
use super::geometry::{self, PreparedGeometry};
use super::protocol::{
    DeltaOpDto, DraftDeltaDto, FanPlaceResultDto, FanShaftPointDto, HostEntity, RescueSpanOverride,
    RootMergeOptionsDto, Vec3,
};
use super::Session;

/// `ROOT_MERGE_RADIUS_MM` (autoPlace.ts:8762).
const ROOT_MERGE_RADIUS_MM: f64 = 3.0;
/// `MID_SHAFT_MERGE_DISTANCE_MM` (autoPlace.ts:8765).
const MID_SHAFT_MERGE_DISTANCE_MM: f64 = 1.6;
/// `MID_SHAFT_MERGE_CLEARANCE_MM` (autoPlace.ts:8767).
const MID_SHAFT_MERGE_CLEARANCE_MM: f64 = 0.5;
/// `MAX_LEAF_SPAN_BEFORE_BRANCH_MM` (constants.ts:72).
const MAX_LEAF_SPAN_BEFORE_BRANCH_MM: f64 = 4.5;
/// `NEAR_PLATE_ORIGIN` (supportTypeRegistry.ts:1876): the origin named after a
/// support type, which is `stump`.
const NEAR_PLATE_ORIGIN: &str = "stump";

/// Result of one native root-merge op.
pub struct RootMergeOutcome {
    pub merged: u32,
    pub merged_trunk_ids: Vec<String>,
    pub refusals: BTreeMap<String, u32>,
    pub delta: DraftDeltaDto,
    pub pairs: usize,
    pub discover_ms: u64,
    pub prefetch_ms: u64,
    pub loop_ms: u64,
    pub pool_ms: u64,
    pub pass_ms: u64,
    pub dissolve_ms: u64,
    pub total_ms: u64,
    pub collision_queries: u64,
    pub collision_hits: u64,
}

#[derive(Clone, Debug)]
struct Contact {
    tip: Vec3,
    origin: Option<String>,
    tip_diameter_mm: Option<f64>,
}

#[derive(Clone, Debug)]
struct Pair {
    survivor_id: String,
    victim_id: String,
    distance_mm: f64,
    survivor_root: Vec3,
    victim_root: Vec3,
    survivor_tip_z: f64,
}

#[derive(Clone, Copy, Debug)]
struct Bounds {
    min_x: f64,
    min_y: f64,
    min_z: f64,
    max_x: f64,
    max_y: f64,
    max_z: f64,
}

#[cfg(test)]
#[derive(Clone, Debug)]
struct IndexedMember {
    type_id: &'static str,
    segment_ids: Vec<String>,
    tip: Option<Vec3>,
    tip_diameter_mm: Option<f64>,
}

#[cfg(test)]
#[derive(Clone, Debug, Default)]
struct RootMergeIndex {
    knots_by_shaft: HashMap<String, Vec<String>>,
    members_by_knot: HashMap<String, Vec<IndexedMember>>,
    braced_knot_ids: HashSet<String>,
    kickstand_knot_ids: HashSet<String>,
    kickstand_shaft_ids: HashSet<String>,
    kickstand_root_ids: HashSet<String>,
}

#[derive(Clone, Debug)]
struct CreatedMember {
    entity_id: String,
    kind: String,
    knot_id: Option<String>,
}

struct PassOutcome {
    refused: Option<String>,
    created: Vec<CreatedMember>,
    deferred: Vec<DeferredCreatedOp>,
    used_nearest: bool,
}

/// Per-pair state shared by the attach attempts and both passes.
struct PairMergeEnv {
    model_id: String,
    grid_host_ids: HashSet<String>,
    excluded: HashSet<String>,
    initial_exhausted: HashSet<String>,
    all_model_host_ids: HashSet<String>,
    failed_steep_pairs: HashSet<String>,
}

fn prefetch_root_merge_normals_and_cones(
    session: &mut Session,
    geom: &PreparedGeometry,
    options: &RootMergeOptionsDto,
    pairs: &[Pair],
    model_id: &str,
) {
    let mode = options
        .normal_synthesis_mode
        .as_deref()
        .unwrap_or(&session.settings.normal_synthesis_mode);
    let contact_radius_mm = options.auto_settings_band.tip_contact_diameter_mm * 0.5;
    let extract_cap = options.leaf_cap_orbit;
    let leaf_rim_slack_deg = options.leaf_rim_slack_deg;
    let mut seen: HashSet<super::NormalCacheKey> = HashSet::new();
    let mut pending: Vec<(super::NormalCacheKey, Vec3)> = Vec::new();
    let mut all_contacts: Vec<(super::NormalCacheKey, Option<f64>)> = Vec::new();
    let mut push_tip = |tip: Vec3, tip_dia: Option<f64>| {
        let key = super::NormalCacheKey::new(
            tip,
            mode,
            contact_radius_mm,
            extract_cap,
            leaf_rim_slack_deg,
            false,
        );
        if seen.insert(key.clone()) {
            all_contacts.push((key.clone(), tip_dia));
            if !session.normal_cache.contains_key(&key) {
                pending.push((key, tip));
            }
        }
    };
    session.draft.with_topology_index(|topo| {
        for pair in pairs {
            let Some(victim) = session.draft.trunks.get(&pair.victim_id) else {
                continue;
            };
            if let Some(cone) = victim.contact_cone.as_ref() {
                push_tip(cone.pos, cone.profile.max_contact_diameter_mm);
            }
            for seg in &victim.segments {
                if let Some(knot_ids) = topo.knots_by_shaft.get(&seg.id) {
                    for kid in knot_ids {
                        if let Some(hosted) = topo.hosted_by_knot.get(kid) {
                            for m in hosted {
                                if m.model_id == model_id {
                                    if let Some(tip) = m.tip {
                                        push_tip(tip, m.tip_diameter_mm);
                                    }
                                }
                            }
                        }
                    }
                }
            }
            if let Some(knot_ids) = topo.knots_by_shaft.get(&pair.victim_id) {
                for kid in knot_ids {
                    if let Some(hosted) = topo.hosted_by_knot.get(kid) {
                        for m in hosted {
                            if m.model_id == model_id {
                                if let Some(tip) = m.tip {
                                    push_tip(tip, m.tip_diameter_mm);
                                }
                            }
                        }
                    }
                }
            }
        }
    });
    if !pending.is_empty() {
        let settings = &session.settings;
        let resolved: Vec<(super::NormalCacheKey, geometry::ResolvedSurfaceNormal)> = pending
            .into_par_iter()
            .map(|(key, tip)| {
                let r = geometry::resolve_surface_normal(
                    geom,
                    settings,
                    tip,
                    mode,
                    contact_radius_mm,
                    extract_cap,
                    leaf_rim_slack_deg,
                    false,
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

    if options.fan_radius_mm <= MAX_LEAF_SPAN_BEFORE_BRANCH_MM || all_contacts.is_empty() {
        return;
    }

    let mut host_diameters: Vec<f64> = Vec::new();
    for trunk in session.draft.trunks.values() {
        for seg in &trunk.segments {
            let d = if seg.diameter == 0.0 { 1.0 } else { seg.diameter };
            if !host_diameters.iter().any(|&v| (v - d).abs() < 1e-6) {
                host_diameters.push(d);
                if host_diameters.len() >= 16 {
                    break;
                }
            }
        }
        if host_diameters.len() >= 16 {
            break;
        }
    }

    let band = &options.auto_settings_band;
    let host_ratio = options
        .member_host_shaft_ratio
        .unwrap_or(session.settings.member_host_shaft_ratio);
    let mut cone_specs: Vec<geometry::BranchConePrewarmSpec> =
        Vec::with_capacity(all_contacts.len() * 2);
    for (key, tip_dia) in &all_contacts {
        let Some(res) = session.normal_cache.get(key) else {
            continue;
        };
        let capped_tip = tip_dia.map(|d| 0.26_f64.max(d));
        let tip_contact = Some(capped_tip.unwrap_or(band.tip_contact_diameter_mm));
        cone_specs.push(geometry::BranchConePrewarmSpec {
            tip_pos: res.point,
            tip_normal: res.normal,
            shaft_diameter_mm: band.shaft_diameter_mm,
            tip_contact_diameter_mm: tip_contact,
            tip_length_mm: Some(band.tip_length_mm),
            tip_penetration_mm: Some(band.tip_penetration_mm),
        });
        for &hd in &host_diameters {
            let floored = band.shaft_diameter_mm.max(hd * host_ratio);
            if (floored - band.shaft_diameter_mm).abs() > 1e-6 {
                cone_specs.push(geometry::BranchConePrewarmSpec {
                    tip_pos: res.point,
                    tip_normal: res.normal,
                    shaft_diameter_mm: floored,
                    tip_contact_diameter_mm: tip_contact,
                    tip_length_mm: Some(band.tip_length_mm),
                    tip_penetration_mm: Some(band.tip_penetration_mm),
                });
            }
        }
    }
    geometry::prewarm_branch_cones_par(
        geom,
        &session.settings,
        &cone_specs,
        &mut session.cone_cache,
    );
}

/// Port of `mergeNearbyTrunkRoots`.
pub(crate) fn run_root_merge(
    session: &mut Session,
    options: &RootMergeOptionsDto,
    geom: &PreparedGeometry,
) -> RootMergeOutcome {
    let start_time = std::time::Instant::now();
    let model_id = session.model_id.clone();
    let grid_host_ids: HashSet<String> = options.grid_host_ids.iter().cloned().collect();

    let mut refusals: BTreeMap<String, u32> = BTreeMap::new();
    let mut merged_trunk_ids: Vec<String> = Vec::new();
    let mut ops: Vec<DeltaOpDto> = Vec::new();
    let mut consumed: HashSet<String> = HashSet::new();
    let mut collision_cache = std::mem::take(&mut session.collision_cache);
    collision_cache.trim_if_large();
    let initial_collision_queries = collision_cache.queries;
    let initial_collision_hits = collision_cache.hits;

    let discover_start = std::time::Instant::now();
    let pairs = discover_pairs(
        &session.draft,
        &model_id,
        options,
        &grid_host_ids,
        &mut refusals,
    );
    let discover_ms = discover_start.elapsed().as_millis();
    if pairs.is_empty() {
        return RootMergeOutcome {
            merged: 0,
            merged_trunk_ids,
            refusals,
            delta: DraftDeltaDto {
                version: session.version,
                ops,
            },
            pairs: 0,
            discover_ms: discover_ms as u64,
            prefetch_ms: 0,
            loop_ms: 0,
            pool_ms: 0,
            pass_ms: 0,
            dissolve_ms: 0,
            total_ms: start_time.elapsed().as_millis() as u64,
            collision_queries: 0,
            collision_hits: 0,
        };
    }

    let mut pre_existing_knot_ids: HashSet<String> = session
        .draft
        .knots
        .keys()
        .map(|key| key.to_string())
        .collect();
    let prefetch_start = std::time::Instant::now();
    prefetch_root_merge_normals_and_cones(session, geom, options, &pairs, &model_id);
    let prefetch_ms = prefetch_start.elapsed().as_millis();
    let loop_start = std::time::Instant::now();
    let mut pool_ns: u128 = 0;
    let mut pass_ns: u128 = 0;
    let mut dissolve_ns: u128 = 0;

    let leaf_merge_radius_mm = options
        .fan_radius_mm
        .min(MAX_LEAF_SPAN_BEFORE_BRANCH_MM);

    let pair_footprints: Vec<SpatialFootprint2D> = pairs
        .iter()
        .map(|pair| {
            let pad = ROOT_MERGE_RADIUS_MM + 1.5;
            let mut fp = SpatialFootprint2D::from_point(pair.victim_root, pad);
            fp.include_point(pair.survivor_root, pad);
            if let Some(victim) = session.draft.trunks.get(&pair.victim_id) {
                if let Some(cone) = victim.contact_cone.as_ref() {
                    fp.include_point(cone.pos, pad);
                }
            }
            if let Some(survivor) = session.draft.trunks.get(&pair.survivor_id) {
                if let Some(cone) = survivor.contact_cone.as_ref() {
                    fp.include_point(cone.pos, pad);
                }
            }
            fp
        })
        .collect();

    let mut pending_indices: Vec<usize> = (0..pairs.len()).collect();

    while !pending_indices.is_empty() {
        let mut live_pending: Vec<usize> = Vec::with_capacity(pending_indices.len());
        for idx in pending_indices {
            let pair = &pairs[idx];
            if consumed.contains(&pair.survivor_id) || consumed.contains(&pair.victim_id) {
                continue;
            }
            if session.draft.trunks.get(&pair.survivor_id).is_none()
                || session.draft.trunks.get(&pair.victim_id).is_none()
            {
                continue;
            }
            live_pending.push(idx);
        }
        if live_pending.is_empty() {
            break;
        }

        let (wave, remaining) = pick_disjoint_wave_indices(
            &live_pending,
            |idx| pair_footprints[idx],
            |_| None,
            96,
        );
        pending_indices = remaining;

        if wave.len() >= 2 {
            let pass_wave_start = std::time::Instant::now();
            session.draft.warm_read_caches();
            let wave_evals: Vec<(usize, WavePairOutcome, FanLocalCaches)> = {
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
                        let outcome = evaluate_pair_readonly(
                            &ro_env,
                            &mut local,
                            geom,
                            options,
                            &model_id,
                            &grid_host_ids,
                            &consumed,
                            &pairs[idx],
                            leaf_merge_radius_mm,
                        );
                        (idx, outcome, local)
                    })
                    .collect()
            };
            pass_ns += pass_wave_start.elapsed().as_nanos();

            let mut touched_hosts: HashSet<String> = HashSet::new();
            for (idx, wave_outcome, local) in wave_evals {
                local.merge_into(session, &mut collision_cache);
                let pair = &pairs[idx];
                if consumed.contains(&pair.survivor_id) || consumed.contains(&pair.victim_id) {
                    continue;
                }
                if session.draft.trunks.get(&pair.survivor_id).is_none()
                    || session.draft.trunks.get(&pair.victim_id).is_none()
                {
                    continue;
                }

                let has_host_overlap = wave_outcome.host_ids().map_or(false, |ids| {
                    ids.iter().any(|h| touched_hosts.contains(h))
                }) || touched_hosts.contains(&pair.survivor_id)
                    || touched_hosts.contains(&pair.victim_id);

                if !has_host_overlap {
                    match wave_outcome {
                        WavePairOutcome::Refused { reason, .. } => {
                            *refusals.entry(reason).or_insert(0) += 1;
                            continue;
                        }
                        WavePairOutcome::ReadySingle {
                            attachment,
                            victim_root_id,
                            victim_knots,
                            owned_members,
                            ..
                        } => {
                            let dissolve_start = std::time::Instant::now();
                            let mut deferred: Vec<DeferredCreatedOp> = Vec::with_capacity(1);
                            let attach_res = {
                                let mut sink = DeltaSink::Deferred(&mut deferred);
                                commit_evaluated_fan(
                                    session,
                                    options.use_tip_index,
                                    true,
                                    options.auto_settings_band.tip_contact_diameter_mm,
                                    attachment,
                                    &mut sink,
                                )
                            };
                            let attached_host_id = attach_res.host_id.clone();
                            let created_kind = attach_res.kind.unwrap_or_default();
                            let created_entity_id = attach_res.entity_id.unwrap_or_default();
                            let created_knot_id = match created_kind.as_str() {
                                "leaf" => session
                                    .draft
                                    .leaves
                                    .get(&created_entity_id)
                                    .map(|leaf| leaf.parent_knot_id.clone())
                                    .filter(|kid| !kid.is_empty()),
                                "branch" => session
                                    .draft
                                    .branches
                                    .get(&created_entity_id)
                                    .and_then(|branch| branch.parent_knot_id.clone())
                                    .filter(|kid| !kid.is_empty()),
                                _ => None,
                            };
                            let created = vec![CreatedMember {
                                entity_id: created_entity_id,
                                kind: created_kind,
                                knot_id: created_knot_id,
                            }];
                            materialize_and_dissolve_victim(
                                session,
                                options,
                                &pair.victim_id,
                                victim_root_id.as_deref(),
                                &victim_knots,
                                &owned_members,
                                &deferred,
                                &created,
                                &mut ops,
                                &mut pre_existing_knot_ids,
                                &mut consumed,
                                &mut merged_trunk_ids,
                            );
                            touched_hosts.insert(pair.victim_id.clone());
                            touched_hosts.insert(pair.survivor_id.clone());
                            if let Some(hid) = attached_host_id {
                                touched_hosts.insert(hid);
                            }
                            dissolve_ns += dissolve_start.elapsed().as_nanos();
                            continue;
                        }
                        WavePairOutcome::NeedSequential { .. } => {}
                    }
                }

                let committed_hosts = run_single_pair_sequential(
                    session,
                    geom,
                    options,
                    &model_id,
                    &grid_host_ids,
                    pair,
                    leaf_merge_radius_mm,
                    &mut ops,
                    &mut pre_existing_knot_ids,
                    &mut consumed,
                    &mut merged_trunk_ids,
                    &mut refusals,
                    &mut collision_cache,
                    &mut pool_ns,
                    &mut pass_ns,
                    &mut dissolve_ns,
                );
                for h in committed_hosts {
                    touched_hosts.insert(h);
                }
            }
            continue;
        }

        for idx in wave {
            let pair = &pairs[idx];
            if consumed.contains(&pair.survivor_id) || consumed.contains(&pair.victim_id) {
                continue;
            }
            let _ = run_single_pair_sequential(
                session,
                geom,
                options,
                &model_id,
                &grid_host_ids,
                pair,
                leaf_merge_radius_mm,
                &mut ops,
                &mut pre_existing_knot_ids,
                &mut consumed,
                &mut merged_trunk_ids,
                &mut refusals,
                &mut collision_cache,
                &mut pool_ns,
                &mut pass_ns,
                &mut dissolve_ns,
            );
        }
    }

    let merged = merged_trunk_ids.len() as u32;
    let loop_ms = loop_start.elapsed().as_millis();
    eprintln!(
        "[AutoSupport] native root_merge: pairs={} merged={} discover={}ms prefetch={}ms loop={}ms (pool={}ms pass={}ms dissolve={}ms) ops={} total={}ms",
        pairs.len(),
        merged,
        discover_ms,
        prefetch_ms,
        loop_ms,
        pool_ns / 1_000_000,
        pass_ns / 1_000_000,
        dissolve_ns / 1_000_000,
        ops.len(),
        start_time.elapsed().as_millis()
    );
    let collision_queries = collision_cache.queries.saturating_sub(initial_collision_queries);
    let collision_hits = collision_cache.hits.saturating_sub(initial_collision_hits);
    session.collision_cache = collision_cache;
    RootMergeOutcome {
        merged,
        merged_trunk_ids,
        refusals,
        delta: DraftDeltaDto {
            version: session.version,
            ops,
        },
        pairs: pairs.len(),
        discover_ms: discover_ms as u64,
        prefetch_ms: prefetch_ms as u64,
        loop_ms: loop_ms as u64,
        pool_ms: (pool_ns / 1_000_000) as u64,
        pass_ms: (pass_ns / 1_000_000) as u64,
        dissolve_ms: (dissolve_ns / 1_000_000) as u64,
        total_ms: start_time.elapsed().as_millis() as u64,
        collision_queries,
        collision_hits,
    }
}

// ---------------------------------------------------------------------------
// Wave parallel pair evaluator + sequential fallback + victim dissolution
// ---------------------------------------------------------------------------

enum WavePairOutcome {
    Refused {
        reason: String,
        host_ids: Vec<String>,
    },
    ReadySingle {
        attachment: EvaluatedAttachment,
        victim_root_id: Option<String>,
        victim_knots: Vec<String>,
        owned_members: Vec<(String, &'static str)>,
        host_ids: Vec<String>,
    },
    NeedSequential {
        host_ids: Vec<String>,
    },
}

impl WavePairOutcome {
    fn host_ids(&self) -> Option<&[String]> {
        match self {
            Self::Refused { host_ids, .. }
            | Self::ReadySingle { host_ids, .. }
            | Self::NeedSequential { host_ids } => Some(host_ids.as_slice()),
        }
    }
}

struct VictimTopology {
    victim_root_id: Option<String>,
    victim_segment_list: Vec<String>,
    victim_knots: Vec<String>,
    owned_members: Vec<(String, &'static str)>,
    contacts: Vec<Contact>,
    has_hosted_dependency: bool,
}

fn collect_victim_topology(
    draft: &NativeDraft,
    victim_id: &str,
    model_id: &str,
) -> Option<VictimTopology> {
    let victim = draft.trunks.get(victim_id)?;
    let victim_segments: Vec<String> = victim.segments.iter().map(|s| s.id.clone()).collect();
    let victim_root_id: Option<String> = victim.root_id.clone();
    let victim_own_contact: Option<Contact> = victim.contact_cone.as_ref().map(|cone| Contact {
        tip: cone.pos,
        origin: victim.origin.clone(),
        tip_diameter_mm: cone.profile.max_contact_diameter_mm,
    });

    let mut victim_segment_set: HashSet<String> = HashSet::new();
    let mut victim_segment_list: Vec<String> = Vec::new();
    let mut pending_shafts: Vec<String> = Vec::new();
    for seg_id in &victim_segments {
        if victim_segment_set.insert(seg_id.clone()) {
            victim_segment_list.push(seg_id.clone());
            pending_shafts.push(seg_id.clone());
        }
    }
    if victim_segment_set.insert(victim_id.to_string()) {
        victim_segment_list.push(victim_id.to_string());
        pending_shafts.push(victim_id.to_string());
    }

    let mut victim_knot_ids: Vec<String> = Vec::new();
    let mut victim_knot_set: HashSet<String> = HashSet::new();
    let mut owned_members: Vec<(String, &'static str)> = Vec::new();
    let mut owned_member_set: HashSet<String> = HashSet::new();
    let mut contacts: Vec<Contact> = Vec::new();

    let has_hosted_dependency = draft.with_topology_index(|topo| {
        let mut shaft_cursor = 0;
        while shaft_cursor < pending_shafts.len() {
            let shaft_id = pending_shafts[shaft_cursor].clone();
            shaft_cursor += 1;
            let Some(knot_ids) = topo.knots_by_shaft.get(&shaft_id) else {
                continue;
            };
            for kid in knot_ids {
                if !victim_knot_set.insert(kid.clone()) {
                    continue;
                }
                victim_knot_ids.push(kid.clone());
                let Some(hosted) = topo.hosted_by_knot.get(kid) else {
                    continue;
                };
                for pass_type in ["leaf", "branch"] {
                    for member in hosted {
                        if member.type_id != pass_type || member.model_id != model_id {
                            continue;
                        }
                        if !owned_member_set.insert(member.id.clone()) {
                            continue;
                        }
                        owned_members.push((member.id.clone(), member.type_id));
                        if let Some(tip) = member.tip {
                            contacts.push(Contact {
                                tip,
                                origin: member.origin.clone(),
                                tip_diameter_mm: member.tip_diameter_mm,
                            });
                        }
                        if member.type_id == "branch" {
                            if victim_segment_set.insert(member.id.clone()) {
                                victim_segment_list.push(member.id.clone());
                                pending_shafts.push(member.id.clone());
                            }
                            for seg_id in &member.segment_ids {
                                if victim_segment_set.insert(seg_id.clone()) {
                                    victim_segment_list.push(seg_id.clone());
                                    pending_shafts.push(seg_id.clone());
                                }
                            }
                        }
                    }
                }
            }
        }

        let root_dep = victim_root_id
            .as_deref()
            .map_or(false, |rid| !rid.is_empty() && topo.kickstand_root_ids.contains(rid));
        if root_dep {
            true
        } else if victim_knot_ids.iter().any(|kid| {
            topo.braced_knot_ids.contains(kid) || topo.kickstand_knot_ids.contains(kid)
        }) {
            true
        } else {
            victim_segment_set
                .iter()
                .any(|sid| topo.kickstand_shaft_ids.contains(sid))
        }
    });

    let victim_knots: Vec<String> = victim_knot_ids
        .iter()
        .filter(|kid| draft.knots.get(kid.as_str()).is_some())
        .cloned()
        .collect();

    if let Some(own) = victim_own_contact {
        contacts.insert(0, own);
    }
    contacts.sort_by(|x, y| {
        cmp_f64(y.tip.z, x.tip.z)
            .then_with(|| cmp_f64(x.tip.x, y.tip.x))
            .then_with(|| cmp_f64(x.tip.y, y.tip.y))
    });

    Some(VictimTopology {
        victim_root_id,
        victim_segment_list,
        victim_knots,
        owned_members,
        contacts,
        has_hosted_dependency,
    })
}

fn build_victim_excluded(
    draft: &NativeDraft,
    victim_id: &str,
    victim_segment_list: &[String],
    owned_members: &[(String, &'static str)],
) -> HashSet<String> {
    let mut excluded: HashSet<String> = HashSet::new();
    excluded.insert(victim_id.to_string());
    for sid in victim_segment_list {
        excluded.insert(sid.clone());
    }
    for (member_id, _) in owned_members {
        excluded.insert(member_id.clone());
    }
    for (member_id, member_type) in owned_members {
        if *member_type == "branch" {
            if let Some(branch) = draft.branches.get(member_id.as_str()) {
                for seg in &branch.segments {
                    excluded.insert(seg.id.clone());
                }
            }
        }
    }
    excluded
}

#[allow(clippy::too_many_arguments)]
fn try_merge_attach_readonly(
    ro_env: &FanReadOnlyEnv<'_>,
    local: &mut FanLocalCaches,
    geom: &PreparedGeometry,
    options: &RootMergeOptionsDto,
    model_id: &str,
    grid_host_ids: &HashSet<String>,
    excluded: &HashSet<String>,
    initial_exhausted: &HashSet<String>,
    contact: &Contact,
    pool: &[FanShaftPointDto],
    reach_mm: f64,
    order: &str,
    excluded_candidates: Option<&HashSet<String>>,
) -> EvaluatedFanOutcome {
    if !has_eligible_host(pool, excluded_candidates) {
        return EvaluatedFanOutcome::Refused(FanPlaceResultDto::refusal(
            if initial_exhausted.is_empty() {
                "noHost"
            } else {
                "capacity"
            },
        ));
    }

    let exclude_candidate_host_ids = excluded_candidates
        .filter(|set| !set.is_empty())
        .map(|set| set.iter().cloned().collect::<HashSet<String>>());
    let tip_options = if options.use_tip_index {
        FanTipOptions {
            tip_index: true,
            exclude_entity_ids: Some(excluded.iter().cloned().collect()),
            exclude_candidate_host_ids,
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
        }
    } else {
        FanTipOptions {
            exclude_candidate_host_ids,
            ..FanTipOptions::default()
        }
    };

    let normal_mode = options
        .normal_synthesis_mode
        .as_deref()
        .unwrap_or(&ro_env.settings.normal_synthesis_mode)
        .to_string();
    let call = FanLeafCall {
        target: contact.tip,
        model_id,
        shaft_points: pool,
        grid_host_ids,
        knot_id_prefix: "rm",
        fan_radius_mm: reach_mm,
        grid_host_fan_radius_mm: reach_mm,
        max_angle_deg: options.max_angle_deg,
        max_attachments: options.max_attachments,
        origin: contact.origin.as_deref(),
        host_order: order,
        rescue_span_override_mm: if order == "nearest" {
            RescueSpanOverride::Finite(reach_mm)
        } else {
            RescueSpanOverride::Absent
        },
        exclude_host_ids: excluded,
        exclude_member_id: None,
        auto_settings_band: &options.auto_settings_band,
        tip_diameter_mm: contact.tip_diameter_mm,
        leaf_cap_orbit: options.leaf_cap_orbit,
        leaf_rim_slack_deg: options.leaf_rim_slack_deg,
        edge_safeguards: options.edge_safeguards,
        normal_synthesis_mode: &normal_mode,
        member_host_shaft_ratio: options
            .member_host_shaft_ratio
            .unwrap_or(ro_env.settings.member_host_shaft_ratio),
        tip_options,
    };
    evaluate_fan_leaf_readonly(ro_env, local, &call, geom)
}

#[allow(clippy::too_many_arguments)]
fn evaluate_pair_readonly(
    ro_env: &FanReadOnlyEnv<'_>,
    local: &mut FanLocalCaches,
    geom: &PreparedGeometry,
    options: &RootMergeOptionsDto,
    model_id: &str,
    grid_host_ids: &HashSet<String>,
    consumed: &HashSet<String>,
    pair: &Pair,
    leaf_merge_radius_mm: f64,
) -> WavePairOutcome {
    let Some(vtopo) = collect_victim_topology(ro_env.draft, &pair.victim_id, model_id) else {
        return WavePairOutcome::NeedSequential {
            host_ids: Vec::new(),
        };
    };
    if vtopo.has_hosted_dependency {
        return WavePairOutcome::Refused {
            reason: "hostedDependency".into(),
            host_ids: Vec::new(),
        };
    }
    if vtopo.contacts.is_empty() {
        return WavePairOutcome::Refused {
            reason: "noTips".into(),
            host_ids: Vec::new(),
        };
    }

    let anchor_tip = vtopo.contacts[0].tip;
    let mut max_contact_spread_mm = 0.0_f64;
    for contact in vtopo.contacts.iter().skip(1) {
        let c_dist = (contact.tip.x - anchor_tip.x).hypot(contact.tip.y - anchor_tip.y);
        if c_dist > max_contact_spread_mm {
            max_contact_spread_mm = c_dist;
        }
    }
    let merge_query_radius_mm =
        options.fan_radius_mm.max(MAX_LEAF_SPAN_BEFORE_BRANCH_MM) + max_contact_spread_mm + 0.5;
    let all_model_trunk_samples: Vec<FanShaftPointDto> = ro_env
        .draft
        .collect_host_fan_shaft_points_near(model_id, anchor_tip, merge_query_radius_mm)
        .into_iter()
        .filter(|sample| {
            sample.host_type_id == "trunk"
                && sample.host_id != pair.victim_id
                && !consumed.contains(&sample.host_id)
        })
        .collect();
    let survivor_pool: Vec<FanShaftPointDto> = all_model_trunk_samples
        .iter()
        .filter(|sample| sample.host_id == pair.survivor_id)
        .cloned()
        .collect();

    let excluded = build_victim_excluded(
        ro_env.draft,
        &pair.victim_id,
        &vtopo.victim_segment_list,
        &vtopo.owned_members,
    );
    let all_model_host_ids_set: HashSet<String> = all_model_trunk_samples
        .iter()
        .map(|sample| sample.host_id.clone())
        .collect();
    let mut initial_exhausted: HashSet<String> = HashSet::new();
    if options.max_attachments > 0.0 {
        for host_id in &all_model_host_ids_set {
            if ro_env.draft.is_host_at_attachment_capacity(
                "trunk",
                host_id,
                options.max_attachments,
            ) {
                initial_exhausted.insert(host_id.clone());
            }
        }
    }
    let host_ids: Vec<String> = all_model_host_ids_set.into_iter().collect();

    let contact = &vtopo.contacts[0];
    let mut outcome = try_merge_attach_readonly(
        ro_env,
        local,
        geom,
        options,
        model_id,
        grid_host_ids,
        &excluded,
        &initial_exhausted,
        contact,
        &survivor_pool,
        leaf_merge_radius_mm,
        "nearest",
        Some(&initial_exhausted),
    );
    if !outcome.is_ok() && options.fan_radius_mm > leaf_merge_radius_mm {
        outcome = try_merge_attach_readonly(
            ro_env,
            local,
            geom,
            options,
            model_id,
            grid_host_ids,
            &excluded,
            &initial_exhausted,
            contact,
            &survivor_pool,
            options.fan_radius_mm,
            "steepest",
            Some(&initial_exhausted),
        );
    }
    if !outcome.is_ok() && all_model_trunk_samples.len() > survivor_pool.len() {
        let mut near_all_excl = initial_exhausted.clone();
        near_all_excl.insert(pair.survivor_id.clone());
        let near_all = try_merge_attach_readonly(
            ro_env,
            local,
            geom,
            options,
            model_id,
            grid_host_ids,
            &excluded,
            &initial_exhausted,
            contact,
            &all_model_trunk_samples,
            leaf_merge_radius_mm,
            "nearest",
            Some(&near_all_excl),
        );
        if near_all.is_ok() {
            outcome = near_all;
        } else if options.fan_radius_mm > leaf_merge_radius_mm {
            let steep_all = try_merge_attach_readonly(
                ro_env,
                local,
                geom,
                options,
                model_id,
                grid_host_ids,
                &excluded,
                &initial_exhausted,
                contact,
                &all_model_trunk_samples,
                options.fan_radius_mm,
                "steepest",
                Some(&near_all_excl),
            );
            if steep_all.is_ok() {
                outcome = steep_all;
            }
        }
    }

    match outcome {
        EvaluatedFanOutcome::Refused(res) => WavePairOutcome::Refused {
            reason: res.reason.unwrap_or_else(|| "noHost".into()),
            host_ids,
        },
        EvaluatedFanOutcome::DryRunSuccess(_) => WavePairOutcome::NeedSequential { host_ids },
        EvaluatedFanOutcome::Attach(attachment) => {
            if vtopo.contacts.len() > 1 {
                for secondary in &vtopo.contacts[1..] {
                    let mut sec_outcome = try_merge_attach_readonly(
                        ro_env,
                        local,
                        geom,
                        options,
                        model_id,
                        grid_host_ids,
                        &excluded,
                        &initial_exhausted,
                        secondary,
                        &survivor_pool,
                        leaf_merge_radius_mm,
                        "nearest",
                        Some(&initial_exhausted),
                    );
                    if !sec_outcome.is_ok() && options.fan_radius_mm > leaf_merge_radius_mm {
                        sec_outcome = try_merge_attach_readonly(
                            ro_env,
                            local,
                            geom,
                            options,
                            model_id,
                            grid_host_ids,
                            &excluded,
                            &initial_exhausted,
                            secondary,
                            &survivor_pool,
                            options.fan_radius_mm,
                            "steepest",
                            Some(&initial_exhausted),
                        );
                    }
                    if !sec_outcome.is_ok() && all_model_trunk_samples.len() > survivor_pool.len() {
                        let mut near_all_excl = initial_exhausted.clone();
                        near_all_excl.insert(pair.survivor_id.clone());
                        let near_all = try_merge_attach_readonly(
                            ro_env,
                            local,
                            geom,
                            options,
                            model_id,
                            grid_host_ids,
                            &excluded,
                            &initial_exhausted,
                            secondary,
                            &all_model_trunk_samples,
                            leaf_merge_radius_mm,
                            "nearest",
                            Some(&near_all_excl),
                        );
                        if near_all.is_ok() {
                            sec_outcome = near_all;
                        } else if options.fan_radius_mm > leaf_merge_radius_mm {
                            let steep_all = try_merge_attach_readonly(
                                ro_env,
                                local,
                                geom,
                                options,
                                model_id,
                                grid_host_ids,
                                &excluded,
                                &initial_exhausted,
                                secondary,
                                &all_model_trunk_samples,
                                options.fan_radius_mm,
                                "steepest",
                                Some(&near_all_excl),
                            );
                            if steep_all.is_ok() {
                                sec_outcome = steep_all;
                            }
                        }
                    }
                    if let EvaluatedFanOutcome::Refused(res) = sec_outcome {
                        return WavePairOutcome::Refused {
                            reason: res.reason.unwrap_or_else(|| "noHost".into()),
                            host_ids,
                        };
                    }
                }
                return WavePairOutcome::NeedSequential { host_ids };
            }
            // Post-pass leaf frustum collision check (matches `run_pair_merge_pass`).
            if let EvaluatedAttachment::Leaf {
                ref leaf,
                ref added_knot,
                ..
            } = attachment
            {
                let knot_pos = added_knot.as_ref().map(|k| k.pos).or_else(|| {
                    if leaf.parent_knot_id.is_empty() {
                        None
                    } else {
                        ro_env.draft.knots.get(&leaf.parent_knot_id).map(|k| k.pos)
                    }
                });
                if let Some(kp) = knot_pos {
                    let key = fan::LeafFrustumKey::new(kp, &leaf.contact_cone);
                    let collides = if let Some(&v) =
                        ro_env.ro_collision_cache.leaf_frustum_entries.get(&key)
                    {
                        local.collision_cache.hits += 1;
                        v
                    } else if let Some(v) = local.collision_cache.get_leaf_frustum(&key) {
                        v
                    } else {
                        let c = geometry::contact_cone_collides(geom, kp, &leaf.contact_cone);
                        local.collision_cache.insert_leaf_frustum(key, c);
                        c
                    };
                    if collides {
                        return WavePairOutcome::Refused {
                            reason: "blocked".into(),
                            host_ids,
                        };
                    }
                }
            }
            WavePairOutcome::ReadySingle {
                attachment,
                victim_root_id: vtopo.victim_root_id,
                victim_knots: vtopo.victim_knots,
                owned_members: vtopo.owned_members,
                host_ids,
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn materialize_and_dissolve_victim(
    session: &mut Session,
    options: &RootMergeOptionsDto,
    victim_id: &str,
    victim_root_id: Option<&str>,
    victim_knots: &[String],
    owned_members: &[(String, &'static str)],
    deferred: &[DeferredCreatedOp],
    created: &[CreatedMember],
    ops: &mut Vec<DeltaOpDto>,
    pre_existing_knot_ids: &mut HashSet<String>,
    consumed: &mut HashSet<String>,
    merged_trunk_ids: &mut Vec<String>,
) {
    for item in deferred {
        if let Some(knot_id) = item.added_knot_id.as_deref() {
            if let Some(knot) = session.draft.knots.get(knot_id) {
                let op = DeltaOpDto {
                    kind: "addPrimitive".to_string(),
                    collection_key: Some("knots".to_string()),
                    id: knot.id.clone(),
                    type_id: None,
                    entity: Some(serde_json::to_value(knot).expect("knot serializes")),
                    settings_override: None,
                };
                session.record_native_delta(ops, op);
            }
        }
        let (collection_key, entity_json) = match item.kind {
            "leaf" => (
                "leaves",
                session
                    .draft
                    .leaves
                    .get(&item.entity_id)
                    .map(|e| serde_json::to_value(e).expect("leaf serializes")),
            ),
            "branch" => (
                "branches",
                session
                    .draft
                    .branches
                    .get(&item.entity_id)
                    .map(|e| serde_json::to_value(e).expect("branch serializes")),
            ),
            _ => ("", None),
        };
        if let Some(entity_json) = entity_json {
            let op = DeltaOpDto {
                kind: "addEntity".to_string(),
                collection_key: Some(collection_key.to_string()),
                id: item.entity_id.clone(),
                type_id: Some(item.kind.to_string()),
                entity: Some(entity_json),
                settings_override: item.settings_override.clone(),
            };
            session.record_native_delta(ops, op);
        }
    }

    for (member_id, member_type) in owned_members {
        remove_entity_by_kind(session, ops, member_type, member_id);
    }
    for knot_id in victim_knots {
        let _ = session.draft.remove_knot_raw(knot_id);
        session.record_native_delta(ops, DeltaOpDto::remove_primitive("knots", knot_id));
    }
    remove_entity_by_kind(session, ops, "trunk", victim_id);
    if let Some(root_id) = victim_root_id.filter(|rid| !rid.is_empty()) {
        let root_still_used = session
            .draft
            .trunks
            .values()
            .any(|trunk| trunk.root_id.as_deref() == Some(root_id))
            || session
                .draft
                .kickstands
                .values()
                .any(|kickstand| kickstand.root_id.as_deref() == Some(root_id));
        if !root_still_used {
            let _ = session.draft.remove_root_raw(root_id);
            session.record_native_delta(ops, DeltaOpDto::remove_primitive("roots", root_id));
        }
    }

    if options.use_tip_index {
        let fallback_tip_dia = options.auto_settings_band.tip_contact_diameter_mm;
        session.tip_index.remove_by_entity_id(victim_id);
        for (member_id, _) in owned_members {
            session.tip_index.remove_by_entity_id(member_id);
        }
        for item in created {
            if let Some(entity_value) = session
                .draft
                .entity_json_for_tip_index(&item.kind, &item.entity_id)
            {
                session
                    .tip_index
                    .register_entity_json(&item.kind, &entity_value, fallback_tip_dia);
            }
        }
    }

    for knot_id in victim_knots {
        pre_existing_knot_ids.remove(knot_id);
    }
    for item in created {
        if let Some(knot_id) = item.knot_id.as_deref().filter(|kid| !kid.is_empty()) {
            pre_existing_knot_ids.insert(knot_id.to_string());
        }
    }
    consumed.insert(victim_id.to_string());
    merged_trunk_ids.push(victim_id.to_string());
}

#[allow(clippy::too_many_arguments)]
fn run_single_pair_sequential(
    session: &mut Session,
    geom: &PreparedGeometry,
    options: &RootMergeOptionsDto,
    model_id: &str,
    grid_host_ids: &HashSet<String>,
    pair: &Pair,
    leaf_merge_radius_mm: f64,
    ops: &mut Vec<DeltaOpDto>,
    pre_existing_knot_ids: &mut HashSet<String>,
    consumed: &mut HashSet<String>,
    merged_trunk_ids: &mut Vec<String>,
    refusals: &mut BTreeMap<String, u32>,
    collision_cache: &mut fan::FanCollisionCache,
    pool_ns: &mut u128,
    pass_ns: &mut u128,
    dissolve_ns: &mut u128,
) -> Vec<String> {
    if session.draft.trunks.get(&pair.survivor_id).is_none() {
        return Vec::new();
    }
    let Some(vtopo) = collect_victim_topology(&session.draft, &pair.victim_id, model_id) else {
        return Vec::new();
    };
    if vtopo.has_hosted_dependency {
        *refusals.entry("hostedDependency".into()).or_insert(0) += 1;
        return Vec::new();
    }
    if vtopo.contacts.is_empty() {
        *refusals.entry("noTips".into()).or_insert(0) += 1;
        return Vec::new();
    }

    let anchor_tip = vtopo.contacts[0].tip;
    let mut max_contact_spread_mm = 0.0_f64;
    for contact in vtopo.contacts.iter().skip(1) {
        let c_dist = (contact.tip.x - anchor_tip.x).hypot(contact.tip.y - anchor_tip.y);
        if c_dist > max_contact_spread_mm {
            max_contact_spread_mm = c_dist;
        }
    }
    let merge_query_radius_mm =
        options.fan_radius_mm.max(MAX_LEAF_SPAN_BEFORE_BRANCH_MM) + max_contact_spread_mm + 0.5;
    let pool_start = std::time::Instant::now();
    let all_model_trunk_samples: Vec<FanShaftPointDto> = session
        .draft
        .collect_host_fan_shaft_points_near(model_id, anchor_tip, merge_query_radius_mm)
        .into_iter()
        .filter(|sample| {
            sample.host_type_id == "trunk"
                && sample.host_id != pair.victim_id
                && !consumed.contains(&sample.host_id)
        })
        .collect();
    let survivor_pool: Vec<FanShaftPointDto> = all_model_trunk_samples
        .iter()
        .filter(|sample| sample.host_id == pair.survivor_id)
        .cloned()
        .collect();
    *pool_ns += pool_start.elapsed().as_nanos();

    let excluded = build_victim_excluded(
        &session.draft,
        &pair.victim_id,
        &vtopo.victim_segment_list,
        &vtopo.owned_members,
    );
    let all_model_host_ids: HashSet<String> = all_model_trunk_samples
        .iter()
        .map(|sample| sample.host_id.clone())
        .collect();
    let mut initial_exhausted: HashSet<String> = HashSet::new();
    if options.max_attachments > 0.0 {
        for host_id in &all_model_host_ids {
            if session.draft.is_host_at_attachment_capacity(
                "trunk",
                host_id,
                options.max_attachments,
            ) {
                initial_exhausted.insert(host_id.clone());
            }
        }
    }

    let mut env = PairMergeEnv {
        model_id: model_id.to_string(),
        grid_host_ids: grid_host_ids.clone(),
        excluded,
        initial_exhausted,
        all_model_host_ids,
        failed_steep_pairs: HashSet::new(),
    };

    let pass_start = std::time::Instant::now();
    let mut pass_outcome = run_pair_merge_pass(
        session,
        geom,
        options,
        &mut env,
        &survivor_pool,
        &all_model_trunk_samples,
        &vtopo.contacts,
        &pair.survivor_id,
        leaf_merge_radius_mm,
        true,
        collision_cache,
    );
    if pass_outcome.refused.is_some() && vtopo.contacts.len() > 1 && pass_outcome.used_nearest {
        rollback_created(session, &pass_outcome.created, pre_existing_knot_ids);
        pass_outcome = run_pair_merge_pass(
            session,
            geom,
            options,
            &mut env,
            &survivor_pool,
            &all_model_trunk_samples,
            &vtopo.contacts,
            &pair.survivor_id,
            leaf_merge_radius_mm,
            false,
            collision_cache,
        );
    }

    if let Some(refused) = pass_outcome.refused.clone() {
        rollback_created(session, &pass_outcome.created, pre_existing_knot_ids);
        *pass_ns += pass_start.elapsed().as_nanos();
        *refusals.entry(refused).or_insert(0) += 1;
        return Vec::new();
    }
    *pass_ns += pass_start.elapsed().as_nanos();

    let dissolve_start = std::time::Instant::now();
    let mut committed_hosts: Vec<String> = env.all_model_host_ids.into_iter().collect();
    committed_hosts.push(pair.victim_id.clone());
    committed_hosts.push(pair.survivor_id.clone());
    materialize_and_dissolve_victim(
        session,
        options,
        &pair.victim_id,
        vtopo.victim_root_id.as_deref(),
        &vtopo.victim_knots,
        &vtopo.owned_members,
        &pass_outcome.deferred,
        &pass_outcome.created,
        ops,
        pre_existing_knot_ids,
        consumed,
        merged_trunk_ids,
    );
    *dissolve_ns += dissolve_start.elapsed().as_nanos();
    committed_hosts
}

// ---------------------------------------------------------------------------
// Pair discovery
// ---------------------------------------------------------------------------

fn discover_pairs(
    draft: &NativeDraft,
    model_id: &str,
    options: &RootMergeOptionsDto,
    grid_host_ids: &HashSet<String>,
    refusals: &mut BTreeMap<String, u32>,
) -> Vec<Pair> {
    let max_root_distance_mm = options.max_root_distance_mm.unwrap_or(ROOT_MERGE_RADIUS_MM);
    let max_shaft_distance_mm = options
        .max_shaft_distance_mm
        .unwrap_or(MID_SHAFT_MERGE_DISTANCE_MM);

    let current: Vec<&HostEntity> = draft
        .trunks
        .values()
        .filter(|trunk| trunk.model_id.as_deref() == Some(model_id))
        .collect();

    let mut pairs: Vec<Pair> = Vec::new();
    let mut attachment_counts: HashMap<String, usize> = HashMap::new();
    let mut spans_by_trunk_id: HashMap<String, Vec<(Vec3, Vec3)>> = HashMap::new();
    let mut bounds_by_trunk_id: HashMap<String, Bounds> = HashMap::new();
    let mut max_shaft_diameter_by_id: HashMap<String, f64> = HashMap::new();

    for &trunk in &current {
        let mut spans: Vec<(Vec3, Vec3)> = Vec::new();
        for seg in &trunk.segments {
            if let Some(span) = draft.host_segment_span(trunk, seg) {
                spans.push(span);
            }
        }
        max_shaft_diameter_by_id.insert(
            trunk.id.clone(),
            trunk
                .segments
                .iter()
                .fold(0.0_f64, |max, segment| max.max(segment.diameter)),
        );
        if !spans.is_empty() {
            let mut min_x = f64::INFINITY;
            let mut min_y = f64::INFINITY;
            let mut min_z = f64::INFINITY;
            let mut max_x = f64::NEG_INFINITY;
            let mut max_y = f64::NEG_INFINITY;
            let mut max_z = f64::NEG_INFINITY;
            for (start, end) in &spans {
                for p in [*start, *end] {
                    if p.x < min_x {
                        min_x = p.x;
                    }
                    if p.x > max_x {
                        max_x = p.x;
                    }
                    if p.y < min_y {
                        min_y = p.y;
                    }
                    if p.y > max_y {
                        max_y = p.y;
                    }
                    if p.z < min_z {
                        min_z = p.z;
                    }
                    if p.z > max_z {
                        max_z = p.z;
                    }
                }
            }
            bounds_by_trunk_id.insert(
                trunk.id.clone(),
                Bounds {
                    min_x,
                    min_y,
                    min_z,
                    max_x,
                    max_y,
                    max_z,
                },
            );
        }
        spans_by_trunk_id.insert(trunk.id.clone(), spans);
    }

    for i in 0..current.len() {
        let a: &HostEntity = current[i];
        if a.origin.as_deref() == Some(NEAR_PLATE_ORIGIN) {
            continue;
        }
        let ta = a.contact_cone.as_ref().map(|cone| cone.pos);
        let empty_spans: Vec<(Vec3, Vec3)> = Vec::new();
        let spans_a = spans_by_trunk_id.get(&a.id).unwrap_or(&empty_spans);
        let a_count = *attachment_counts
            .entry(a.id.clone())
            .or_insert_with(|| draft.count_attachments_on_host("trunk", &a.id));
        for j in (i + 1)..current.len() {
            let b: &HostEntity = current[j];
            if b.origin.as_deref() == Some(NEAR_PLATE_ORIGIN) {
                continue;
            }
            if options.preserve_manual
                && (is_blank_origin_tag(&a.generated_by) || is_blank_origin_tag(&b.generated_by))
            {
                *refusals.entry("manualOwned".into()).or_insert(0) += 1;
                continue;
            }
            let tb = b.contact_cone.as_ref().map(|cone| cone.pos);
            let (Some(ta), Some(tb)) = (ta, tb) else {
                continue;
            };
            let ra = a
                .root_id
                .as_deref()
                .and_then(|root_id| draft.root_pos(root_id));
            let rb = b
                .root_id
                .as_deref()
                .and_then(|root_id| draft.root_pos(root_id));
            let (Some(ra), Some(rb)) = (ra, rb) else {
                continue;
            };

            let a_on_lattice = options
                .world_grid_spacing_mm
                .map_or(false, |spacing| spacing != 0.0 && is_pos_on_world_lattice(ra, spacing));
            let b_on_lattice = options
                .world_grid_spacing_mm
                .map_or(false, |spacing| spacing != 0.0 && is_pos_on_world_lattice(rb, spacing));
            let distinct_world_lattice_pair = if a_on_lattice && b_on_lattice {
                let spacing = options.world_grid_spacing_mm.unwrap_or(0.0);
                grid_node_key_from_xy(ra.x, ra.y, spacing)
                    != grid_node_key_from_xy(rb.x, rb.y, spacing)
            } else {
                false
            };

            let root_dist = (ra.x - rb.x).hypot(ra.y - rb.y);
            if options.preserve_grid_columns
                && grid_host_ids.contains(&a.id)
                && grid_host_ids.contains(&b.id)
            {
                let overlap_limit_mm = max_shaft_diameter_by_id
                    .get(&a.id)
                    .copied()
                    .unwrap_or(0.0)
                    / 2.0
                    + max_shaft_diameter_by_id
                        .get(&b.id)
                        .copied()
                        .unwrap_or(0.0)
                        / 2.0
                    + MID_SHAFT_MERGE_CLEARANCE_MM;
                if root_dist > overlap_limit_mm {
                    continue;
                }
            }
            let mut min_dist = root_dist;
            if root_dist > max_root_distance_mm || distinct_world_lattice_pair {
                let radius_a = max_shaft_diameter_by_id.get(&a.id).copied().unwrap_or(0.0) / 2.0;
                let radius_b = max_shaft_diameter_by_id.get(&b.id).copied().unwrap_or(0.0) / 2.0;
                let physical_overlap_mm = radius_a + radius_b + 0.15;
                let shaft_limit_mm = max_shaft_distance_mm
                    .max(radius_a + radius_b + MID_SHAFT_MERGE_CLEARANCE_MM);
                let pair_limit_mm = if distinct_world_lattice_pair {
                    physical_overlap_mm
                } else {
                    shaft_limit_mm
                };
                if let (Some(box_a), Some(box_b)) =
                    (bounds_by_trunk_id.get(&a.id), bounds_by_trunk_id.get(&b.id))
                {
                    let dx = (box_a.min_x - box_b.max_x)
                        .max(box_b.min_x - box_a.max_x)
                        .max(0.0);
                    let dy = (box_a.min_y - box_b.max_y)
                        .max(box_b.min_y - box_a.max_y)
                        .max(0.0);
                    let dz = (box_a.min_z - box_b.max_z)
                        .max(box_b.min_z - box_a.max_z)
                        .max(0.0);
                    if dx * dx + dy * dy + dz * dz > pair_limit_mm * pair_limit_mm {
                        continue;
                    }
                }
                let empty_b: Vec<(Vec3, Vec3)> = Vec::new();
                let spans_b = spans_by_trunk_id.get(&b.id).unwrap_or(&empty_b);
                let mut best_shaft_sq = f64::INFINITY;
                for sa in spans_a {
                    for sb in spans_b {
                        let d2 = geometry::segment_distance_sq(sa.0, sa.1, sb.0, sb.1);
                        if d2 < best_shaft_sq {
                            best_shaft_sq = d2;
                        }
                    }
                }
                if distinct_world_lattice_pair {
                    if best_shaft_sq > physical_overlap_mm * physical_overlap_mm {
                        continue;
                    }
                } else if best_shaft_sq > shaft_limit_mm * shaft_limit_mm {
                    continue;
                }
                min_dist = best_shaft_sq.sqrt();
            }

            let b_count = *attachment_counts
                .entry(b.id.clone())
                .or_insert_with(|| draft.count_attachments_on_host("trunk", &b.id));
            let a_wins = if a_on_lattice != b_on_lattice {
                a_on_lattice
            } else if ta.z != tb.z {
                ta.z > tb.z
            } else if a_count != b_count {
                a_count > b_count
            } else if ra.x != rb.x {
                ra.x < rb.x
            } else if ra.y != rb.y {
                ra.y < rb.y
            } else if ta.x != tb.x {
                ta.x < tb.x
            } else if ta.y != tb.y {
                ta.y < tb.y
            } else {
                a.id < b.id
            };
            pairs.push(if a_wins {
                Pair {
                    survivor_id: a.id.clone(),
                    victim_id: b.id.clone(),
                    distance_mm: min_dist,
                    survivor_root: ra,
                    victim_root: rb,
                    survivor_tip_z: ta.z,
                }
            } else {
                Pair {
                    survivor_id: b.id.clone(),
                    victim_id: a.id.clone(),
                    distance_mm: min_dist,
                    survivor_root: rb,
                    victim_root: ra,
                    survivor_tip_z: tb.z,
                }
            });
        }
    }

    pairs.sort_by(|x, y| {
        cmp_f64(x.distance_mm, y.distance_mm)
            .then_with(|| cmp_f64(x.survivor_root.x, y.survivor_root.x))
            .then_with(|| cmp_f64(x.survivor_root.y, y.survivor_root.y))
            .then_with(|| cmp_f64(x.victim_root.x, y.victim_root.x))
            .then_with(|| cmp_f64(x.victim_root.y, y.victim_root.y))
            .then_with(|| cmp_f64(y.survivor_tip_z, x.survivor_tip_z))
            .then_with(|| x.survivor_id.cmp(&y.survivor_id))
    });

    pairs
}

fn is_blank_origin_tag(value: &Option<String>) -> bool {
    value.as_deref().map_or(true, |tag| tag.is_empty())
}

// ---------------------------------------------------------------------------
// RootMergeGraphIndex (rebuilt lazily per draft version)
// ---------------------------------------------------------------------------

#[cfg(test)]
fn build_root_merge_index(draft: &NativeDraft, model_id: &str) -> RootMergeIndex {
    let mut index = RootMergeIndex::default();

    for knot in draft.knots.values() {
        index
            .knots_by_shaft
            .entry(knot.parent_shaft_id.clone())
            .or_default()
            .push(knot.id.clone());
    }

    // SHAFT_HOSTED_MEMBER_TYPE_ORDER = ['leaf', 'branch'].
    for leaf in draft.leaves.values() {
        if leaf.model_id != model_id {
            continue;
        }
        let knot_id = leaf.parent_knot_id.as_str();
        if knot_id.is_empty() {
            continue;
        }
        let member = IndexedMember {
            type_id: "leaf",
            segment_ids: Vec::new(),
            tip: Some(leaf.contact_cone.pos),
            tip_diameter_mm: leaf.contact_cone.profile.max_contact_diameter_mm,
        };
        index
            .members_by_knot
            .entry(knot_id.to_string())
            .or_default()
            .push(member);
    }
    for branch in draft.branches.values() {
        if branch.model_id.as_deref() != Some(model_id) {
            continue;
        }
        let Some(knot_id) = branch.parent_knot_id.as_deref() else {
            continue;
        };
        if knot_id.is_empty() {
            continue;
        }
        let member = IndexedMember {
            type_id: "branch",
            segment_ids: branch.segments.iter().map(|seg| seg.id.clone()).collect(),
            tip: branch.contact_cone.as_ref().map(|cone| cone.pos),
            tip_diameter_mm: branch
                .contact_cone
                .as_ref()
                .and_then(|cone| cone.profile.max_contact_diameter_mm),
        };
        index
            .members_by_knot
            .entry(knot_id.to_string())
            .or_default()
            .push(member);
    }

    for brace in draft.braces.values() {
        if brace.model_id.is_none() || brace.model_id.as_deref() == Some(model_id) {
            index.braced_knot_ids.insert(brace.start_knot_id.clone());
            index.braced_knot_ids.insert(brace.end_knot_id.clone());
        }
    }
    for kickstand in draft.kickstands.values() {
        if kickstand.model_id.is_none() || kickstand.model_id.as_deref() == Some(model_id) {
            if let Some(knot_id) = kickstand.host_knot_id.as_deref().filter(|id| !id.is_empty()) {
                index.kickstand_knot_ids.insert(knot_id.to_string());
            }
            if let Some(segment_id) = kickstand
                .host_segment_id
                .as_deref()
                .filter(|id| !id.is_empty())
            {
                index.kickstand_shaft_ids.insert(segment_id.to_string());
            }
            if let Some(root_id) = kickstand.root_id.as_deref().filter(|id| !id.is_empty()) {
                index.kickstand_root_ids.insert(root_id.to_string());
            }
        }
    }

    index
}

// ---------------------------------------------------------------------------
// Attach attempts and pass loop
// ---------------------------------------------------------------------------

fn build_steep_excludes(
    env: &PairMergeEnv,
    pass_exhausted: &HashSet<String>,
    contact_idx: usize,
    extra_host_id: Option<&str>,
) -> HashSet<String> {
    let mut set = pass_exhausted.clone();
    if let Some(host_id) = extra_host_id {
        set.insert(host_id.to_string());
    }
    let prefix = format!("{contact_idx}:");
    for host_id in &env.all_model_host_ids {
        if env
            .failed_steep_pairs
            .contains(&format!("{prefix}{host_id}"))
        {
            set.insert(host_id.clone());
        }
    }
    set
}

fn record_steep_failure(
    failed_steep_pairs: &mut HashSet<String>,
    contact_idx: usize,
    pool: &[FanShaftPointDto],
    reason: &str,
    no_prior_created: bool,
    excluded_candidates: Option<&HashSet<String>>,
) {
    if !no_prior_created && (reason == "cross" || reason == "capacity") {
        return;
    }
    for sample in pool {
        if excluded_candidates.map_or(true, |set| !set.contains(&sample.host_id)) {
            failed_steep_pairs.insert(format!("{contact_idx}:{}", sample.host_id));
        }
    }
}

fn has_eligible_host(
    pool: &[FanShaftPointDto],
    excluded_candidates: Option<&HashSet<String>>,
) -> bool {
    match excluded_candidates {
        Some(set) if !set.is_empty() => pool.iter().any(|s| !set.contains(&s.host_id)),
        _ => !pool.is_empty(),
    }
}

#[allow(clippy::too_many_arguments)]
fn try_merge_attach(
    session: &mut Session,
    geom: &PreparedGeometry,
    options: &RootMergeOptionsDto,
    env: &PairMergeEnv,
    contact: &Contact,
    pool: &[FanShaftPointDto],
    reach_mm: f64,
    order: &str,
    excluded_candidates: Option<&HashSet<String>>,
    deferred: &mut Vec<DeferredCreatedOp>,
    collision_cache: &mut fan::FanCollisionCache,
) -> FanPlaceResultDto {
    if !has_eligible_host(pool, excluded_candidates) {
        return FanPlaceResultDto::refusal(if env.initial_exhausted.is_empty() {
            "noHost"
        } else {
            "capacity"
        });
    }

    let exclude_candidate_host_ids = excluded_candidates
        .filter(|set| !set.is_empty())
        .map(|set| set.iter().cloned().collect::<HashSet<String>>());
    let tip_options = if options.use_tip_index {
        FanTipOptions {
            tip_index: true,
            exclude_entity_ids: Some(env.excluded.iter().cloned().collect()),
            exclude_candidate_host_ids,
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
        }
    } else {
        FanTipOptions {
            exclude_candidate_host_ids,
            ..FanTipOptions::default()
        }
    };

    let normal_mode = options
        .normal_synthesis_mode
        .as_deref()
        .unwrap_or(&session.settings.normal_synthesis_mode)
        .to_string();
    let call = FanLeafCall {
        target: contact.tip,
        model_id: &env.model_id,
        shaft_points: pool,
        grid_host_ids: &env.grid_host_ids,
        knot_id_prefix: "rm",
        fan_radius_mm: reach_mm,
        grid_host_fan_radius_mm: reach_mm,
        max_angle_deg: options.max_angle_deg,
        max_attachments: options.max_attachments,
        origin: contact.origin.as_deref(),
        host_order: order,
        rescue_span_override_mm: if order == "nearest" {
            RescueSpanOverride::Finite(reach_mm)
        } else {
            RescueSpanOverride::Absent
        },
        exclude_host_ids: &env.excluded,
        exclude_member_id: None,
        auto_settings_band: &options.auto_settings_band,
        tip_diameter_mm: contact.tip_diameter_mm,
        leaf_cap_orbit: options.leaf_cap_orbit,
        leaf_rim_slack_deg: options.leaf_rim_slack_deg,
        edge_safeguards: options.edge_safeguards,
        normal_synthesis_mode: &normal_mode,
        member_host_shaft_ratio: options
            .member_host_shaft_ratio
            .unwrap_or(session.settings.member_host_shaft_ratio),
        tip_options,
    };
    fan::fan_leaf_to_host_native_deferred(session, &call, geom, deferred, collision_cache)
}

#[allow(clippy::too_many_arguments)]
fn run_pair_merge_pass(
    session: &mut Session,
    geom: &PreparedGeometry,
    options: &RootMergeOptionsDto,
    env: &mut PairMergeEnv,
    survivor_pool: &[FanShaftPointDto],
    all_model_samples: &[FanShaftPointDto],
    contacts: &[Contact],
    survivor_id: &str,
    leaf_merge_radius_mm: f64,
    allow_nearest_leaf_tier: bool,
    collision_cache: &mut fan::FanCollisionCache,
) -> PassOutcome {
    let mut refused: Option<String> = None;
    let mut created: Vec<CreatedMember> = Vec::new();
    let mut deferred: Vec<DeferredCreatedOp> = Vec::new();
    let mut used_nearest = false;
    let mut pass_exhausted: HashSet<String> = env.initial_exhausted.clone();

    for (contact_idx, contact) in contacts.iter().enumerate() {
        let no_prior_created = created.is_empty();
        let result: FanPlaceResultDto;

        if allow_nearest_leaf_tier {
            let near_primary = try_merge_attach(
                session,
                geom,
                options,
                env,
                contact,
                survivor_pool,
                leaf_merge_radius_mm,
                "nearest",
                Some(&pass_exhausted),
                &mut deferred,
                collision_cache,
            );
            let mut res = near_primary;
            if res.ok {
                used_nearest = true;
            } else if options.fan_radius_mm > leaf_merge_radius_mm {
                let steep_surv_excl =
                    build_steep_excludes(env, &pass_exhausted, contact_idx, None);
                res = try_merge_attach(
                    session,
                    geom,
                    options,
                    env,
                    contact,
                    survivor_pool,
                    options.fan_radius_mm,
                    "steepest",
                    Some(&steep_surv_excl),
                    &mut deferred,
                    collision_cache,
                );
                if !res.ok {
                    let reason = res.reason.clone().unwrap_or_else(|| "noHost".into());
                    record_steep_failure(
                        &mut env.failed_steep_pairs,
                        contact_idx,
                        survivor_pool,
                        &reason,
                        no_prior_created,
                        Some(&steep_surv_excl),
                    );
                }
            }
            if !res.ok && all_model_samples.len() > survivor_pool.len() {
                let mut near_all_excl = pass_exhausted.clone();
                near_all_excl.insert(survivor_id.to_string());
                let near_all = try_merge_attach(
                    session,
                    geom,
                    options,
                    env,
                    contact,
                    all_model_samples,
                    leaf_merge_radius_mm,
                    "nearest",
                    Some(&near_all_excl),
                    &mut deferred,
                    collision_cache,
                );
                if near_all.ok {
                    res = near_all;
                    used_nearest = true;
                } else if options.fan_radius_mm > leaf_merge_radius_mm {
                    let steep_all_excl =
                        build_steep_excludes(env, &pass_exhausted, contact_idx, Some(survivor_id));
                    let steep_all = try_merge_attach(
                        session,
                        geom,
                        options,
                        env,
                        contact,
                        all_model_samples,
                        options.fan_radius_mm,
                        "steepest",
                        Some(&steep_all_excl),
                        &mut deferred,
                        collision_cache,
                    );
                    if steep_all.ok {
                        res = steep_all;
                    } else {
                        let reason = steep_all.reason.clone().unwrap_or_else(|| "noHost".into());
                        record_steep_failure(
                            &mut env.failed_steep_pairs,
                            contact_idx,
                            all_model_samples,
                            &reason,
                            no_prior_created,
                            Some(&steep_all_excl),
                        );
                    }
                }
            }
            result = res;
        } else {
            let steep_surv_excl = build_steep_excludes(env, &pass_exhausted, contact_idx, None);
            let mut res = try_merge_attach(
                session,
                geom,
                options,
                env,
                contact,
                survivor_pool,
                options.fan_radius_mm,
                "steepest",
                Some(&steep_surv_excl),
                &mut deferred,
                collision_cache,
            );
            if !res.ok {
                let reason = res.reason.clone().unwrap_or_else(|| "noHost".into());
                record_steep_failure(
                    &mut env.failed_steep_pairs,
                    contact_idx,
                    survivor_pool,
                    &reason,
                    no_prior_created,
                    Some(&steep_surv_excl),
                );
            }
            if !res.ok && all_model_samples.len() > survivor_pool.len() {
                let steep_all_excl =
                    build_steep_excludes(env, &pass_exhausted, contact_idx, Some(survivor_id));
                let steep_all = try_merge_attach(
                    session,
                    geom,
                    options,
                    env,
                    contact,
                    all_model_samples,
                    options.fan_radius_mm,
                    "steepest",
                    Some(&steep_all_excl),
                    &mut deferred,
                    collision_cache,
                );
                if steep_all.ok {
                    res = steep_all;
                } else {
                    let reason = steep_all.reason.clone().unwrap_or_else(|| "noHost".into());
                    record_steep_failure(
                        &mut env.failed_steep_pairs,
                        contact_idx,
                        all_model_samples,
                        &reason,
                        no_prior_created,
                        Some(&steep_all_excl),
                    );
                }
            }
            result = res;
        }

        if !result.ok {
            refused = Some(result.reason.clone().unwrap_or_else(|| "noHost".into()));
            break;
        }

        let kind = result.kind.unwrap_or_default();
        let entity_id = result.entity_id.unwrap_or_default();
        let knot_id = match kind.as_str() {
            "leaf" => session
                .draft
                .leaves
                .get(&entity_id)
                .map(|leaf| leaf.parent_knot_id.clone())
                .filter(|knot_id| !knot_id.is_empty()),
            "branch" => session
                .draft
                .branches
                .get(&entity_id)
                .and_then(|branch| branch.parent_knot_id.clone())
                .filter(|knot_id| !knot_id.is_empty()),
            _ => None,
        };
        created.push(CreatedMember {
            entity_id,
            kind,
            knot_id,
        });

        if options.max_attachments > 0.0 {
            if let (Some(host_type_id), Some(host_id)) = (
                result.host_type_id.as_deref(),
                result.host_id.as_deref(),
            ) {
                if session.draft.is_host_at_attachment_capacity(
                    host_type_id,
                    host_id,
                    options.max_attachments,
                ) {
                    pass_exhausted.insert(host_id.to_string());
                }
            }
        }
    }

    if refused.is_none() {
        for member in &created {
            // Branches built in this pass were already checked against SDF
            // by `hosted_branch_segments_blocked_by_sdf` on identical segments.
            if session.draft.branches.contains_key(&member.entity_id) {
                continue;
            }
            if let Some(leaf) = session.draft.leaves.get(&member.entity_id) {
                if leaf.parent_knot_id.is_empty() {
                    continue;
                }
                let Some(knot) = session.draft.knots.get(&leaf.parent_knot_id) else {
                    continue;
                };
                if fan::contact_cone_collides_cached(
                    geom,
                    knot.pos,
                    &leaf.contact_cone,
                    Some(collision_cache),
                ) {
                    refused = Some("blocked".into());
                    break;
                }
            }
        }
    }

    PassOutcome {
        refused,
        created,
        deferred,
        used_nearest,
    }
}

// ---------------------------------------------------------------------------
// Native draft mutations with matching delta ops
// ---------------------------------------------------------------------------

fn collection_key_for_entity_kind(kind: &str) -> &'static str {
    match kind {
        "leaf" => "leaves",
        "branch" => "branches",
        "trunk" => "trunks",
        "stick" => "sticks",
        "twig" => "twigs",
        "brace" => "braces",
        "kickstand" => "kickstands",
        _ => "entities",
    }
}

fn remove_entity_by_kind(
    session: &mut Session,
    ops: &mut Vec<DeltaOpDto>,
    kind: &str,
    id: &str,
) {
    match kind {
        "leaf" => {
            let _ = session.draft.remove_leaf_raw(id);
        }
        "branch" => {
            let _ = session.draft.remove_branch_raw(id);
        }
        "trunk" | "stick" | "twig" => {
            let _ = session.draft.remove_host_raw(kind, id);
        }
        _ => {
            // No other hosted member kind can be removed by root merge; still
            // emit the matching op if one ever reaches this path.
            let _ = session.draft.remove_host_raw(kind, id);
        }
    }
    let collection_key = collection_key_for_entity_kind(kind);
    session.record_native_delta(ops, DeltaOpDto::remove_entity(collection_key, id));
}

fn rollback_created(
    session: &mut Session,
    created: &[CreatedMember],
    pre_existing_knot_ids: &HashSet<String>,
) {
    for item in created {
        match item.kind.as_str() {
            "leaf" => {
                let _ = session.draft.remove_leaf_raw(&item.entity_id);
            }
            "branch" => {
                let _ = session.draft.remove_branch_raw(&item.entity_id);
            }
            kind => {
                let _ = session.draft.remove_host_raw(kind, &item.entity_id);
            }
        }
        if let Some(knot_id) = item.knot_id.as_deref().filter(|kid| !kid.is_empty()) {
            if !pre_existing_knot_ids.contains(knot_id) && !session.draft.is_knot_referenced(knot_id)
            {
                let _ = session.draft.remove_knot_raw(knot_id);
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Numeric / grid helpers (exact JS semantics)
// ---------------------------------------------------------------------------

#[inline]
fn cmp_f64(a: f64, b: f64) -> Ordering {
    // JS `a - b` yields NaN for non-finite inputs and NaN is falsy (treated as
    // 0) in the comparator chain.
    a.partial_cmp(&b).unwrap_or(Ordering::Equal)
}

/// `Math.round` rounds halfway cases toward +Infinity.
#[inline]
fn js_round(value: f64) -> f64 {
    if !value.is_finite() {
        return value;
    }
    (value + 0.5).floor()
}

/// `snapToGridIndex` (gridMath.ts:1-6).
fn snap_to_grid_index(value_mm: f64, spacing_mm: f64) -> i64 {
    if spacing_mm <= 0.0 {
        return 0;
    }
    let scaled = value_mm / spacing_mm;
    if scaled == 0.0 {
        return 0;
    }
    let sign = if scaled < 0.0 { -1.0 } else { 1.0 };
    (sign * js_round(scaled.abs())) as i64
}

/// `gridNodeKeyFromXY` (gridMath.ts:8-12).
fn grid_node_key_from_xy(x_mm: f64, y_mm: f64, spacing_mm: f64) -> String {
    let gx = snap_to_grid_index(x_mm, spacing_mm);
    let gy = snap_to_grid_index(y_mm, spacing_mm);
    format!("{gx},{gy}")
}

/// `isPosOnWorldLattice` (autoPlace.ts:8775-8781).
fn is_pos_on_world_lattice(pos: Vec3, spacing_mm: f64) -> bool {
    if !(spacing_mm > 0.0) {
        return false;
    }
    let gx = js_round(pos.x / spacing_mm) * spacing_mm;
    let gy = js_round(pos.y / spacing_mm) * spacing_mm;
    (pos.x - gx).hypot(pos.y - gy) <= 0.05
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn js_round_matches_math_round_halfway() {
        assert_eq!(js_round(0.5), 1.0);
        assert_eq!(js_round(1.5), 2.0);
        assert_eq!(js_round(2.5), 3.0);
        assert_eq!(js_round(-0.5), 0.0);
        assert_eq!(js_round(-1.5), -1.0);
        assert_eq!(js_round(-2.5), -2.0);
    }

    #[test]
    fn grid_node_key_uses_snapped_index() {
        assert_eq!(grid_node_key_from_xy(0.0, 0.0, 2.0), "0,0");
        assert_eq!(grid_node_key_from_xy(2.0, 4.0, 2.0), "1,2");
        assert_eq!(grid_node_key_from_xy(1.9, 0.1, 2.0), "1,0");
        assert_eq!(grid_node_key_from_xy(0.3, 0.2, 2.0), "0,0");
    }

    #[test]
    fn world_lattice_tolerance_is_half_millimetre_hundredth() {
        let spacing = 2.0;
        assert!(is_pos_on_world_lattice(Vec3::new(0.04, 0.0, 0.0), spacing));
        assert!(!is_pos_on_world_lattice(Vec3::new(0.06, 0.0, 0.0), spacing));
        // (2, 0) and (0.3, 0.2) are on and off the 2 mm lattice respectively.
        assert!(is_pos_on_world_lattice(Vec3::new(2.0, 0.0, 0.0), spacing));
        assert!(!is_pos_on_world_lattice(Vec3::new(0.3, 0.2, 0.0), spacing));
        // Non-positive spacing never lies on a lattice.
        assert!(!is_pos_on_world_lattice(Vec3::new(0.0, 0.0, 0.0), 0.0));
    }

    #[test]
    fn distinct_lattice_columns_keep_their_keys() {
        assert_ne!(
            grid_node_key_from_xy(0.0, 0.0, 2.0),
            grid_node_key_from_xy(2.0, 0.0, 2.0)
        );
        assert_eq!(
            grid_node_key_from_xy(0.0, 0.0, 2.0),
            grid_node_key_from_xy(0.3, 0.2, 2.0)
        );
    }

    mod pair_discovery {
        use super::*;
        use crate::placement_session::protocol::{
            AutoSettingsBandDto, BraceEntity, ContactConeEntity, JointEntity, KickstandEntity,
            KnotEntity, LeafEntity, RootEntity, SegmentEntity, SupportTipProfile,
        };

        fn cone(id: &str, x: f64, z: f64) -> ContactConeEntity {
            ContactConeEntity {
                id: Some(id.to_string()),
                pos: Vec3::new(x, 0.0, z),
                normal: Vec3::new(0.0, 0.0, -1.0),
                profile: SupportTipProfile {
                    profile_type: Some("disk".to_string()),
                    contact_diameter_mm: 0.28,
                    max_contact_diameter_mm: Some(0.28),
                    ..Default::default()
                },
                ..Default::default()
            }
        }

        fn root(id: &str, x: f64, y: f64) -> RootEntity {
            RootEntity {
                id: id.to_string(),
                model_id: Some("m".to_string()),
                pos: Vec3::new(x, y, 0.0),
                disk_height: 0.5,
                cone_height: 0.5,
                diameter: Some(2.5),
            }
        }

        fn trunk(id: &str, x: f64, tip_z: f64, tip_x: f64) -> HostEntity {
            HostEntity {
                type_id: Some("trunk".to_string()),
                id: id.to_string(),
                model_id: Some("m".to_string()),
                origin: Some("standalone".to_string()),
                generated_by: Some("autoSupport".to_string()),
                root_id: Some(format!("r-{id}")),
                segments: vec![SegmentEntity {
                    id: format!("seg-{id}"),
                    diameter: 1.0,
                    bottom_joint: Some(JointEntity {
                        id: format!("j0-{id}"),
                        pos: Vec3::new(x, 0.0, 1.0),
                        diameter: 1.0,
                    }),
                    top_joint: Some(JointEntity {
                        id: format!("j1-{id}"),
                        pos: Vec3::new(x, 0.0, tip_z - 0.5),
                        diameter: 1.0,
                    }),
                    ..Default::default()
                }],
                contact_cone: Some(cone(&format!("c-{id}"), tip_x, tip_z)),
                ..Default::default()
            }
        }

        fn options() -> RootMergeOptionsDto {
            RootMergeOptionsDto {
                max_root_distance_mm: None,
                max_shaft_distance_mm: None,
                max_angle_deg: 45.0,
                max_attachments: 12.0,
                fan_radius_mm: 8.0,
                grid_host_fan_radius_mm: 2.5,
                grid_host_ids: Vec::new(),
                preserve_grid_columns: false,
                preserve_manual: false,
                world_grid_spacing_mm: None,
                auto_settings_band: AutoSettingsBandDto {
                    shaft_diameter_mm: 1.0,
                    tip_contact_diameter_mm: 0.28,
                    tip_length_mm: 2.5,
                    tip_penetration_mm: 0.05,
                    root_diameter_mm: 2.4,
                },
                leaf_cap_orbit: true,
                leaf_rim_slack_deg: 0.0,
                edge_safeguards: true,
                normal_synthesis_mode: None,
                member_host_shaft_ratio: None,
                use_tip_index: false,
                blocked_triangle_indices: None,
            }
        }

        fn two_trunk_draft(x_b: f64, tip_dx: f64) -> NativeDraft {
            let mut draft = NativeDraft::default();
            draft.insert_root_raw(root("r-A", 0.0, 0.0));
            draft.insert_root_raw(root("r-B", x_b, 0.0));
            draft.insert_host_raw("trunk", trunk("A", 0.0, 12.0, 0.0));
            draft.insert_host_raw("trunk", trunk("B", x_b, 10.0, x_b + tip_dx));
            draft
        }

        #[test]
        fn co_located_pair_prefers_taller_tip_as_survivor() {
            let draft = two_trunk_draft(2.0, 0.0);
            let mut refusals = BTreeMap::new();
            let pairs = discover_pairs(&draft, "m", &options(), &HashSet::new(), &mut refusals);
            assert!(refusals.is_empty());
            assert_eq!(pairs.len(), 1);
            assert_eq!(pairs[0].survivor_id, "A");
            assert_eq!(pairs[0].victim_id, "B");
            assert!((pairs[0].distance_mm - 2.0).abs() < 1e-12);
        }

        #[test]
        fn roots_beyond_merge_radius_are_not_candidates() {
            let draft = two_trunk_draft(20.0, 0.0);
            let mut refusals = BTreeMap::new();
            let pairs = discover_pairs(&draft, "m", &options(), &HashSet::new(), &mut refusals);
            assert!(pairs.is_empty());
            assert!(refusals.is_empty());
        }

        #[test]
        fn preserve_manual_counts_untagged_pairs() {
            let mut draft = two_trunk_draft(2.0, 0.0);
            draft.trunks.get_mut("A").unwrap().generated_by = None;
            draft.trunks.get_mut("B").unwrap().generated_by = None;
            let mut refusals = BTreeMap::new();
            let mut opts = options();
            opts.preserve_manual = true;
            let pairs = discover_pairs(&draft, "m", &opts, &HashSet::new(), &mut refusals);
            assert!(pairs.is_empty());
            assert_eq!(refusals.get("manualOwned"), Some(&1));
        }

        #[test]
        fn preserve_grid_columns_skips_two_grid_hosts() {
            let draft = two_trunk_draft(2.0, 0.0);
            let grid_hosts: HashSet<String> = ["A", "B"].into_iter().map(String::from).collect();
            let mut refusals = BTreeMap::new();
            let mut opts = options();
            opts.preserve_grid_columns = true;
            let pairs = discover_pairs(&draft, "m", &opts, &grid_hosts, &mut refusals);
            assert!(pairs.is_empty());
        }

        #[test]
        fn preserve_grid_columns_still_merges_overlapping_grid_hosts() {
            let draft = two_trunk_draft(0.7, 0.0);
            let grid_hosts: HashSet<String> = ["A", "B"].into_iter().map(String::from).collect();
            let mut refusals = BTreeMap::new();
            let mut opts = options();
            opts.preserve_grid_columns = true;
            let pairs = discover_pairs(&draft, "m", &opts, &grid_hosts, &mut refusals);
            assert_eq!(pairs.len(), 1);
            assert_eq!(pairs[0].survivor_id, "A");
            assert_eq!(pairs[0].victim_id, "B");
        }

        #[test]
        fn distinct_world_lattice_columns_do_not_merge() {
            let draft = two_trunk_draft(2.0, 0.0);
            let mut refusals = BTreeMap::new();
            let mut opts = options();
            opts.world_grid_spacing_mm = Some(2.0);
            let pairs = discover_pairs(&draft, "m", &opts, &HashSet::new(), &mut refusals);
            assert!(pairs.is_empty());
        }

        #[test]
        fn on_lattice_column_survives_over_taller_off_lattice_fallback() {
            let mut draft = NativeDraft::default();
            draft.insert_root_raw(root("r-L", 0.0, 0.0));
            draft.insert_root_raw(root("r-Off", 0.3, 0.2));
            draft.insert_host_raw("trunk", trunk("L", 0.0, 10.0, 0.0));
            draft.insert_host_raw("trunk", trunk("Off", 0.3, 12.0, 0.3));
            let mut refusals = BTreeMap::new();
            let mut opts = options();
            opts.world_grid_spacing_mm = Some(2.0);
            let pairs = discover_pairs(&draft, "m", &opts, &HashSet::new(), &mut refusals);
            assert_eq!(pairs.len(), 1);
            assert_eq!(pairs[0].survivor_id, "L");
            assert_eq!(pairs[0].victim_id, "Off");
        }

        #[test]
        fn mid_shaft_proximity_triggers_candidate_beyond_root_radius() {
            let mut draft = NativeDraft::default();
            draft.insert_root_raw(root("r-A", 0.0, 0.0));
            draft.insert_root_raw(root("r-B", 4.5, 0.0));
            draft.insert_host_raw("trunk", trunk("A", 0.0, 12.0, 0.0));
            let mut b = trunk("B", 4.5, 10.0, 1.2);
            b.segments[0].top_joint = Some(JointEntity {
                id: "j1-B".into(),
                pos: Vec3::new(1.2, 0.0, 9.5),
                diameter: 1.0,
            });
            draft.insert_host_raw("trunk", b);
            let mut refusals = BTreeMap::new();
            let pairs = discover_pairs(&draft, "m", &options(), &HashSet::new(), &mut refusals);
            assert_eq!(pairs.len(), 1);
            assert_eq!(pairs[0].survivor_id, "A");
            assert_eq!(pairs[0].victim_id, "B");
        }

        #[test]
        fn graph_index_lists_leaves_before_branches_and_filters_by_model() {
            let mut draft = NativeDraft::default();
            draft.insert_knot_raw(KnotEntity {
                id: "kA".into(),
                parent_shaft_id: "seg-A".into(),
                t: Some(0.5),
                pos: Vec3::new(0.0, 0.0, 5.0),
                diameter: Some(1.1),
            });
            draft.insert_knot_raw(KnotEntity {
                id: "kA2".into(),
                parent_shaft_id: "seg-A".into(),
                t: Some(0.6),
                pos: Vec3::new(0.0, 0.0, 6.0),
                diameter: Some(1.1),
            });
            // Branch inserted before the leaf to prove the index walks types in
            // SHAFT_HOSTED_MEMBER_TYPES order, not collection insertion order.
            draft.insert_branch_raw(HostEntity {
                type_id: Some("branch".into()),
                id: "bA".into(),
                model_id: Some("m".into()),
                origin: Some("standalone".into()),
                parent_knot_id: Some("kA".into()),
                segments: vec![SegmentEntity {
                    id: "bseg".into(),
                    diameter: 0.8,
                    bottom_joint: None,
                    top_joint: None,
                    ..Default::default()
                }],
                ..Default::default()
            });
            draft.insert_leaf_raw(LeafEntity {
                id: "lA".into(),
                model_id: "m".into(),
                origin: Some("standalone".into()),
                parent_knot_id: "kA".into(),
                contact_cone: cone("clA", 0.0, 6.0),
                ..Default::default()
            });
            draft.insert_leaf_raw(LeafEntity {
                id: "lOther".into(),
                model_id: "other".into(),
                parent_knot_id: "kA".into(),
                contact_cone: cone("clOther", 0.0, 6.0),
                ..Default::default()
            });
            draft.insert_branch_raw(HostEntity {
                id: "bOther".into(),
                model_id: Some("other".into()),
                parent_knot_id: Some("kA".into()),
                ..Default::default()
            });
            draft.braces.insert(
                "brA".to_string(),
                BraceEntity {
                    id: "brA".into(),
                    model_id: None,
                    start_knot_id: "kA".into(),
                    end_knot_id: "kA2".into(),
                    profile: None,
                    ..Default::default()
                },
            );
            draft.braces.insert(
                "brOther".to_string(),
                BraceEntity {
                    id: "brOther".into(),
                    model_id: Some("other".into()),
                    start_knot_id: "kZ".into(),
                    end_knot_id: "kZ2".into(),
                    profile: None,
                    ..Default::default()
                },
            );
            draft.kickstands.insert(
                "ksA".to_string(),
                KickstandEntity {
                    id: "ksA".into(),
                    model_id: Some("m".into()),
                    host_knot_id: Some("kA".into()),
                    host_segment_id: Some("seg-A".into()),
                    root_id: Some("r-A".into()),
                    ..Default::default()
                },
            );

            let index = build_root_merge_index(&draft, "m");
            assert_eq!(
                index.knots_by_shaft.get("seg-A").unwrap(),
                &vec!["kA".to_string(), "kA2".to_string()]
            );
            let members = index.members_by_knot.get("kA").unwrap();
            let types: Vec<&str> = members.iter().map(|m| m.type_id).collect();
            assert_eq!(types, vec!["leaf", "branch"]);
            assert_eq!(members[0].tip, Some(Vec3::new(0.0, 0.0, 6.0)));
            assert_eq!(members[0].tip_diameter_mm, Some(0.28));
            assert_eq!(members[1].segment_ids, vec!["bseg".to_string()]);
            assert!(index.braced_knot_ids.contains("kA"));
            assert!(index.braced_knot_ids.contains("kA2"));
            assert!(!index.braced_knot_ids.contains("kZ"));
            assert!(index.kickstand_knot_ids.contains("kA"));
            assert!(index.kickstand_shaft_ids.contains("seg-A"));
            assert!(index.kickstand_root_ids.contains("r-A"));
        }
    }

    #[test]
    fn bench_root_merge_500_trunks() {
        use crate::{get_or_prepare, get_query_geometry, ClearanceRequest};
        use super::super::protocol::{
            AutoSettingsBandDto, ContactConeEntity, JointEntity, KnotEntity, LeafEntity,
            RootEntity, SegmentEntity, SupportTipProfile,
        };
        use super::super::settings::SessionSettings;
        use super::super::tip_index::TipSpatialIndex;

        // Flat horizontal plate box at Z=15..20 covering X/Y in [-100, 100].
        let (x0, x1, y0, y1, z0, z1) = (-100.0_f32, 100.0_f32, -100.0_f32, 100.0_f32, 15.0_f32, 20.0_f32);
        let p000 = [x0, y0, z0];
        let p100 = [x1, y0, z0];
        let p110 = [x1, y1, z0];
        let p010 = [x0, y1, z0];
        let p001 = [x0, y0, z1];
        let p101 = [x1, y0, z1];
        let p111 = [x1, y1, z1];
        let p011 = [x0, y1, z1];
        let tris = [
            (p000, p110, p100), (p000, p010, p110),
            (p001, p101, p111), (p001, p111, p011),
            (p000, p100, p101), (p000, p101, p001),
            (p100, p110, p111), (p100, p111, p101),
            (p110, p010, p011), (p110, p011, p111),
            (p010, p000, p001), (p010, p001, p011),
        ];
        let mut soup = Vec::with_capacity(tris.len() * 9);
        for (a, b, c) in tris {
            soup.extend_from_slice(&a);
            soup.extend_from_slice(&b);
            soup.extend_from_slice(&c);
        }
        let _ = get_or_prepare(
            "bench-root-merge-500",
            "bench-root-merge-500",
            &soup,
            2.0,
            2,
            200_000,
            1.0,
            &[ClearanceRequest { clearance_mm: 0.5, cell_mm: 0.5 }],
        );
        let geom = get_query_geometry("bench-root-merge-500").expect("bench geometry");

        let mut draft = NativeDraft::default();
        let profile = SupportTipProfile {
            profile_type: Some("disk".to_string()),
            contact_diameter_mm: 0.28,
            max_contact_diameter_mm: Some(0.28),
            max_body_diameter_mm: Some(0.7),
            max_safe_penetration_mm: None,
            body_diameter_mm: 0.7,
            length_mm: 2.5,
            penetration_mm: 0.1,
            disk_thickness_mm: Some(0.14),
            max_standoff_mm: Some(1.5),
            standoff_angle_threshold: Some(std::f64::consts::FRAC_PI_4),
            sphere_radius_ratio: None,
        };
        for i in 0..500_usize {
            let col = (i / 2) % 20;
            let row = (i / 2) / 20;
            let offset = if i % 2 == 0 { 0.0 } else { 1.2 };
            let x = (col as f64 - 10.0) * 8.0 + offset;
            let y = (row as f64 - 6.0) * 8.0;
            let tip_z = if i % 2 == 0 { 15.0 } else { 14.9 };
            let root_id = format!("r-{i}");
            let trunk_id = format!("t-{i}");
            draft.roots.insert(
                root_id.clone(),
                RootEntity {
                    id: root_id.clone(),
                    model_id: Some("m".into()),
                    pos: Vec3::new(x, y, 0.0),
                    disk_height: 0.5,
                    cone_height: 1.0,
                    diameter: Some(2.0),
                },
            );
            draft.trunks.insert(
                trunk_id.clone(),
                HostEntity {
                    type_id: Some("trunk".into()),
                    id: trunk_id.clone(),
                    model_id: Some("m".into()),
                    origin: None,
                    generated_by: Some("auto".into()),
                    settings_code_hex: None,
                    root_id: Some(root_id),
                    parent_knot_id: None,
                    segments: vec![SegmentEntity {
                        id: format!("seg-{i}"),
                        diameter: 1.0,
                        bottom_joint: Some(JointEntity {
                            id: format!("jb-{i}"),
                            pos: Vec3::new(x, y, 0.0),
                            diameter: 1.0,
                        }),
                        top_joint: Some(JointEntity {
                            id: format!("jt-{i}"),
                            pos: Vec3::new(x, y, tip_z - 2.5),
                            diameter: 1.0,
                        }),
                        ..Default::default()
                    }],
                    contact_cone: Some(ContactConeEntity {
                        id: None,
                        pos: Vec3::new(x, y, tip_z),
                        normal: Vec3::new(0.0, 0.0, -1.0),
                        surface_normal: Some(Vec3::new(0.0, 0.0, -1.0)),
                        cap_anchor: None,
                        disk_length_override: None,
                        placement_surface: None,
                        profile: profile.clone(),
                        socket_joint_id: None,
                    }),
                },
            );
            // Attach 2 leaves per trunk (1,000 leaves total).
            for l in 0..2_usize {
                let kid = format!("k-{i}-{l}");
                let lid = format!("l-{i}-{l}");
                let lx = x + (l as f64 - 0.5) * 1.4;
                let ly = y + 0.8;
                draft.knots.insert(
                    kid.clone(),
                    KnotEntity {
                        id: kid.clone(),
                        parent_shaft_id: format!("seg-{i}"),
                        t: Some(0.65 + 0.1 * l as f64),
                        pos: Vec3::new(x, y, 9.0 + l as f64),
                        diameter: Some(1.0),
                    },
                );
                draft.leaves.insert(
                    lid.clone(),
                    LeafEntity {
                        type_id: Some("leaf".into()),
                        id: lid,
                        model_id: "m".into(),
                        origin: Some("overhang".into()),
                        generated_by: Some("auto".into()),
                        settings_code_hex: None,
                        parent_knot_id: kid,
                        contact_cone: ContactConeEntity {
                            id: None,
                            pos: Vec3::new(lx, ly, 15.0),
                            normal: Vec3::new(0.0, 0.0, -1.0),
                            surface_normal: Some(Vec3::new(0.0, 0.0, -1.0)),
                            cap_anchor: None,
                            disk_length_override: None,
                            placement_surface: None,
                            profile: profile.clone(),
                            socket_joint_id: None,
                        },
                    },
                );
            }
        }
        let mut session = Session {
            id: 999,
            cache_key: "bench-root-merge-500".into(),
            model_id: "m".into(),
            settings: SessionSettings::default(),
            grid_host_ids: HashSet::new(),
            draft,
            tip_index: TipSpatialIndex::default(),
            version: 0,
            last_used: 0,
            cone_cache: HashMap::new(),
            normal_cache: HashMap::new(),
            collision_cache: fan::FanCollisionCache::new(),
        };
        let options = RootMergeOptionsDto {
            max_root_distance_mm: Some(3.0),
            max_shaft_distance_mm: Some(1.6),
            max_angle_deg: 45.0,
            max_attachments: 12.0,
            fan_radius_mm: 5.0,
            grid_host_fan_radius_mm: 2.5,
            grid_host_ids: Vec::new(),
            preserve_grid_columns: false,
            preserve_manual: false,
            world_grid_spacing_mm: None,
            auto_settings_band: AutoSettingsBandDto {
                shaft_diameter_mm: 1.0,
                tip_contact_diameter_mm: 0.28,
                tip_length_mm: 2.5,
                tip_penetration_mm: 0.1,
                root_diameter_mm: 2.0,
            },
            leaf_cap_orbit: false,
            leaf_rim_slack_deg: 0.0,
            edge_safeguards: false,
            normal_synthesis_mode: Some("bisector".into()),
            member_host_shaft_ratio: Some(1.0),
            use_tip_index: true,
            blocked_triangle_indices: Some(Vec::new()),
        };
        let t0 = std::time::Instant::now();
        let out = run_root_merge(&mut session, &options, &geom);
        let ms = t0.elapsed().as_millis();
        eprintln!(
            "bench_root_merge_500_trunks: merged={} refusals={:?} ops={} elapsed={}ms",
            out.merged,
            out.refusals,
            out.delta.ops.len(),
            ms
        );
        assert!(ms < 2000, "root_merge 500 trunks too slow: {ms}ms");
    }
}
