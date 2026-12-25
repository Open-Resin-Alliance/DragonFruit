//! Native auto-bracing kernels.
//!
//! Starts with the shared support/anchor/clearance primitives and the targeted
//! stress-brace pass (`addTargetedStressBraces` in `autoBrace.ts`).

use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap, HashSet};

use rayon::prelude::*;

use super::draft::{NativeDraft, OrderedMap};
use super::geometry::{self, PreparedGeometry};
use super::protocol::{
    AddStressBracesOptionsDto, AutoBracingOptionsDto, AutoBracingSettingsDto, BraceEntity,
    BraceProfileDto, DeltaOpDto, DraftDeltaDto, HostEntity, KickstandEntity, KnotEntity,
    RootEntity, Vec3,
};
use super::Session;

const BRACE_CANOPY_KEEP_OUT_MM: f64 = 2.5;
const BRACE_RUNG_MM: f64 = 0.5;
const BRACE_KNOT_SHARE_TOL_Z_MM: f64 = 0.05;
const BRACE_KNOT_SHARE_TOL_PLAN_MM: f64 = 0.05;
const JOINT_DIAMETER_OFFSET_MM: f64 = 0.1;
const EPS: f64 = 0.000001;

const WHISKER_DIAGONAL: f64 = 0.7071067811865476;
const WHISKER_OFFSETS: [(f64, f64); 8] = [
    (1.0, 0.0),
    (-1.0, 0.0),
    (0.0, 1.0),
    (0.0, -1.0),
    (WHISKER_DIAGONAL, WHISKER_DIAGONAL),
    (-WHISKER_DIAGONAL, WHISKER_DIAGONAL),
    (WHISKER_DIAGONAL, -WHISKER_DIAGONAL),
    (-WHISKER_DIAGONAL, -WHISKER_DIAGONAL),
];
const RAY_ORIGIN_EPS_MM: f64 = 0.02;

#[derive(Clone)]
struct SegmentSample {
    segment_id: String,
    start: Vec3,
    end: Vec3,
    diameter_mm: f64,
    segment_type: Option<String>,
    control_point1: Option<Vec3>,
    control_point2: Option<Vec3>,
}

#[derive(Clone)]
struct SupportSample {
    support_id: String,
    support_kind: String,
    model_id: String,
    segments: Vec<SegmentSample>,
    top_reference_z: f64,
    bottom_reference_z: f64,
    max_anchor_z: Option<f64>,
    sort_anchor: Vec3,
    bottom_sort_anchor: Vec3,
    host_segment_id: Option<String>,
}

#[derive(Clone)]
struct AnchorPoint {
    segment_id: String,
    t: f64,
    pos: Vec3,
    host_diameter_mm: f64,
}

struct UniqueIdFactory {
    prefix: &'static str,
    index: u32,
    used: HashSet<String>,
}

impl UniqueIdFactory {
    fn new(prefix: &'static str, existing: impl IntoIterator<Item = String>) -> Self {
        Self {
            prefix,
            index: 1,
            used: existing.into_iter().collect(),
        }
    }

    fn next(&mut self) -> String {
        loop {
            let id = format!("{}-{}", self.prefix, self.index);
            self.index += 1;
            if self.used.insert(id.clone()) {
                return id;
            }
        }
    }
}

fn js_round(value: f64) -> i64 {
    (value + 0.5).floor() as i64
}

fn clamp_js(value: f64, min: f64, max: f64) -> f64 {
    min.max(value.min(max))
}

fn hypot2(x: f64, y: f64) -> f64 {
    (x * x + y * y).sqrt()
}

fn hypot3(x: f64, y: f64, z: f64) -> f64 {
    (x * x + y * y + z * z).sqrt()
}

fn build_host_samples<'a>(
    draft: &super::draft::NativeDraft,
    kind: &str,
    hosts: impl Iterator<Item = &'a HostEntity>,
    max_anchor_z: Option<f64>,
) -> Vec<SupportSample> {
    let mut out = Vec::new();
    for host in hosts {
        let mut model_id = host.model_id.clone().unwrap_or_default();
        if host.model_id.is_none() {
            if let Some(root_id) = host.root_id.as_deref() {
                if let Some(root) = draft.roots.get(root_id) {
                    model_id = root.model_id.clone().unwrap_or_default();
                }
            }
        }
        let root = host.root_id.as_deref().and_then(|id| draft.roots.get(id));
        let parent_knot = host
            .parent_knot_id
            .as_deref()
            .and_then(|id| draft.knots.get(id));
        let Some(anchor) = (match kind {
            "trunk" => root.map(|root| {
                Vec3::new(
                    root.pos.x,
                    root.pos.y,
                    root.pos.z + root.disk_height + root.cone_height,
                )
            }),
            "branch" => parent_knot.map(|knot| knot.pos),
            _ => None,
        }) else {
            continue;
        };
        let starts_at_host = kind == "branch";
        let stub_len = if kind == "trunk" { 10.0 } else { 5.0 };
        let mut segments = Vec::new();
        for (idx, seg) in host.segments.iter().enumerate() {
            let start = if !starts_at_host && seg.bottom_joint.is_some() {
                seg.bottom_joint.as_ref().map(|j| j.pos)
            } else if idx == 0 {
                Some(anchor)
            } else {
                host.segments
                    .get(idx - 1)
                    .and_then(|prev| prev.top_joint.as_ref())
                    .map(|j| j.pos)
                    .or(Some(anchor))
                    .or_else(|| seg.bottom_joint.as_ref().map(|j| j.pos))
            };
            let Some(start) = start else {
                continue;
            };
            let end = if let Some(joint) = seg.top_joint.as_ref() {
                Some(joint.pos)
            } else if let Some(cone) = host.contact_cone.as_ref() {
                Some(geometry::get_final_socket_position(cone))
            } else {
                Some(Vec3::new(start.x, start.y, start.z + stub_len))
            };
            let Some(end) = end else {
                continue;
            };
            segments.push(SegmentSample {
                segment_id: seg.id.clone(),
                start,
                end,
                diameter_mm: seg.diameter,
                segment_type: seg.segment_type.clone(),
                control_point1: seg.control_point1,
                control_point2: seg.control_point2,
            });
        }
        if segments.is_empty() {
            continue;
        }
        out.push(make_support_sample(
            host.id.clone(),
            kind.to_string(),
            model_id,
            segments,
            max_anchor_z,
        ));
    }
    out
}

fn make_support_sample(
    support_id: String,
    support_kind: String,
    model_id: String,
    segments: Vec<SegmentSample>,
    max_anchor_z: Option<f64>,
) -> SupportSample {
    let mut top_point: Option<Vec3> = None;
    let mut bottom_point: Option<Vec3> = None;
    for segment in &segments {
        for point in [segment.start, segment.end] {
            if top_point.map_or(true, |top| point.z > top.z) {
                top_point = Some(point);
            }
            if bottom_point.map_or(true, |bottom| point.z < bottom.z) {
                bottom_point = Some(point);
            }
        }
    }
    let top_reference_z = top_point.map_or(0.0, |p| p.z);
    let top_reference_z = max_anchor_z.map_or(top_reference_z, |limit| top_reference_z.min(limit));
    let bottom_reference_z = bottom_point.map_or(0.0, |p| p.z);
    SupportSample {
        support_id,
        support_kind,
        model_id,
        segments,
        top_reference_z,
        bottom_reference_z,
        max_anchor_z,
        sort_anchor: top_point.unwrap_or(Vec3::zero()),
        bottom_sort_anchor: bottom_point.unwrap_or(Vec3::zero()),
        host_segment_id: None,
    }
}

fn build_kickstand_samples(
    draft: &super::draft::NativeDraft,
    max_anchor_z: Option<f64>,
) -> Vec<SupportSample> {
    let mut out = Vec::new();
    for kickstand in draft.kickstands.values() {
        let root = kickstand
            .root_id
            .as_deref()
            .and_then(|id| draft.roots.get(id));
        let host_knot = kickstand
            .host_knot_id
            .as_deref()
            .and_then(|id| draft.knots.get(id));
        let Some(anchor) = root.map(|root| {
            Vec3::new(
                root.pos.x,
                root.pos.y,
                root.pos.z + root.disk_height + root.cone_height,
            )
        }) else {
            continue;
        };
        let model_id = kickstand
            .model_id
            .clone()
            .or_else(|| root.and_then(|r| r.model_id.clone()))
            .unwrap_or_default();
        let mut segments = Vec::new();
        for (idx, seg) in kickstand.segments.iter().enumerate() {
            let start = if seg.bottom_joint.is_some() {
                seg.bottom_joint.as_ref().map(|j| j.pos)
            } else if idx == 0 {
                Some(anchor)
            } else {
                kickstand
                    .segments
                    .get(idx - 1)
                    .and_then(|prev| prev.top_joint.as_ref())
                    .map(|j| j.pos)
                    .or(Some(anchor))
                    .or_else(|| seg.bottom_joint.as_ref().map(|j| j.pos))
            };
            let Some(start) = start else {
                continue;
            };
            let end = seg
                .top_joint
                .as_ref()
                .map(|j| j.pos)
                .or_else(|| host_knot.map(|knot| knot.pos));
            let Some(end) = end else {
                continue;
            };
            segments.push(SegmentSample {
                segment_id: seg.id.clone(),
                start,
                end,
                diameter_mm: seg.diameter,
                segment_type: seg.segment_type.clone(),
                control_point1: seg.control_point1,
                control_point2: seg.control_point2,
            });
        }
        if segments.is_empty() {
            continue;
        }
        out.push(make_support_sample(
            kickstand.id.clone(),
            "kickstand".to_string(),
            model_id,
            segments,
            max_anchor_z,
        ));
    }
    out
}

fn sort_samples(a: &SupportSample, b: &SupportSample) -> Ordering {
    let order = a.model_id.cmp(&b.model_id);
    if order != Ordering::Equal {
        return order;
    }
    for (av, bv) in [
        (a.sort_anchor.x, b.sort_anchor.x),
        (a.sort_anchor.y, b.sort_anchor.y),
    ] {
        if av != bv {
            return if av < bv { Ordering::Less } else { Ordering::Greater };
        }
    }
    for (av, bv) in [
        (a.top_reference_z, b.top_reference_z),
        (a.bottom_reference_z, b.bottom_reference_z),
        (a.bottom_sort_anchor.x, b.bottom_sort_anchor.x),
        (a.bottom_sort_anchor.y, b.bottom_sort_anchor.y),
    ] {
        if av != bv {
            return if av < bv { Ordering::Less } else { Ordering::Greater };
        }
    }
    a.support_kind.cmp(&b.support_kind)
}

fn build_support_samples(
    draft: &super::draft::NativeDraft,
    max_anchor_z: Option<f64>,
) -> Vec<SupportSample> {
    let mut samples = Vec::new();
    // Registry order: trunk, branch, kickstand.
    samples.extend(build_host_samples(
        draft,
        "trunk",
        draft.trunks.values(),
        max_anchor_z,
    ));
    samples.extend(build_host_samples(
        draft,
        "branch",
        draft.branches.values(),
        max_anchor_z,
    ));
    samples.extend(build_kickstand_samples(draft, max_anchor_z));
    samples.sort_by(sort_samples);
    samples
}

fn brace_at_z_within_canopy(sample: &SupportSample, z: f64) -> bool {
    z > sample.top_reference_z - BRACE_CANOPY_KEEP_OUT_MM + 1e-6
}

fn resolve_anchor_at_z(sample: &SupportSample, target_z: f64) -> Option<AnchorPoint> {
    if let Some(max_z) = sample.max_anchor_z {
        if target_z > max_z + EPS {
            return None;
        }
    }
    let mut best: Option<(usize, f64, f64, Vec3)> = None;
    for (index, segment) in sample.segments.iter().enumerate() {
        let min_z = segment.start.z.min(segment.end.z);
        let max_z = segment.start.z.max(segment.end.z);
        if target_z < min_z - EPS || target_z > max_z + EPS {
            continue;
        }
        let dz = segment.end.z - segment.start.z;
        let t = if dz.abs() < EPS {
            0.0
        } else {
            (target_z - segment.start.z) / dz
        };
        let clamped_t = clamp_js(t, 0.0, 1.0);
        let pos = if segment.segment_type.as_deref() == Some("bezier")
            && segment.control_point1.is_some()
            && segment.control_point2.is_some()
        {
            let one_minus = 1.0 - clamped_t;
            let c0 = one_minus * one_minus * one_minus;
            let c1 = 3.0 * one_minus * one_minus * clamped_t;
            let c2 = 3.0 * one_minus * clamped_t * clamped_t;
            let c3 = clamped_t * clamped_t * clamped_t;
            let p1 = segment.control_point1.unwrap();
            let p2 = segment.control_point2.unwrap();
            Vec3::new(
                segment.start.x * c0 + p1.x * c1 + p2.x * c2 + segment.end.x * c3,
                segment.start.y * c0 + p1.y * c1 + p2.y * c2 + segment.end.y * c3,
                segment.start.z * c0 + p1.z * c1 + p2.z * c2 + segment.end.z * c3,
            )
        } else {
            Vec3::new(
                segment.start.x + (segment.end.x - segment.start.x) * clamped_t,
                segment.start.y + (segment.end.y - segment.start.y) * clamped_t,
                segment.start.z + (segment.end.z - segment.start.z) * clamped_t,
            )
        };
        let score = (pos.z - target_z).abs();
        if best.as_ref().map_or(true, |(_, _, best_score, _)| score < *best_score - EPS) {
            best = Some((index, clamped_t, score, pos));
        }
    }
    let (index, t, _, pos) = best?;
    let segment = &sample.segments[index];
    Some(AnchorPoint {
        segment_id: segment.segment_id.clone(),
        t,
        pos,
        host_diameter_mm: segment.diameter_mm,
    })
}

fn pair_key(a: &str, b: &str) -> String {
    let (first, second) = if a <= b { (a, b) } else { (b, a) };
    format!("{first}|{second}")
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct ClearanceKey {
    dia: u64,
    ax: u64,
    ay: u64,
    az: u64,
    bx: u64,
    by: u64,
    bz: u64,
}

impl ClearanceKey {
    #[inline]
    fn new(pos_a: Vec3, pos_b: Vec3, diameter_mm: f64) -> Self {
        Self {
            dia: diameter_mm.to_bits(),
            ax: pos_a.x.to_bits(),
            ay: pos_a.y.to_bits(),
            az: pos_a.z.to_bits(),
            bx: pos_b.x.to_bits(),
            by: pos_b.y.to_bits(),
            bz: pos_b.z.to_bits(),
        }
    }
}

fn line_passes_mesh_clearance_uncached(
    geom: &PreparedGeometry,
    geom_model_id: &str,
    pos_a: Vec3,
    pos_b: Vec3,
    model_id: &str,
    diameter_mm: f64,
    allowed_model_ids: Option<&HashSet<String>>,
) -> bool {
    let primary_allowed = allowed_model_ids.map_or(true, |allowed| allowed.contains(model_id));
    if !primary_allowed || model_id != geom_model_id {
        return true;
    }
    let dx = pos_b.x - pos_a.x;
    let dy = pos_b.y - pos_a.y;
    let dz = pos_b.z - pos_a.z;
    let length_sq = dx * dx + dy * dy + dz * dz;
    if length_sq < 0.01 {
        return true;
    }
    let radius = diameter_mm / 2.0;
    let seg_min_x = pos_a.x.min(pos_b.x) - radius;
    let seg_max_x = pos_a.x.max(pos_b.x) + radius;
    let seg_min_y = pos_a.y.min(pos_b.y) - radius;
    let seg_max_y = pos_a.y.max(pos_b.y) + radius;
    let seg_min_z = pos_a.z.min(pos_b.z) - radius;
    let seg_max_z = pos_a.z.max(pos_b.z) + radius;
    let bmin = geom.min;
    let bmax = geom.max;
    if seg_max_x < bmin.x as f64
        || seg_min_x > bmax.x as f64
        || seg_max_y < bmin.y as f64
        || seg_min_y > bmax.y as f64
        || seg_max_z < bmin.z as f64
        || seg_min_z > bmax.z as f64
    {
        return true;
    }
    let seg_length = length_sq.sqrt();
    let dir = Vec3::new(dx / seg_length, dy / seg_length, dz / seg_length);
    let eps = RAY_ORIGIN_EPS_MM.min((seg_length * 0.1).max(0.0));
    let far = (seg_length - eps).max(0.0);
    let world_up = Vec3::new(0.0, 1.0, 0.0);
    let world_right = Vec3::new(1.0, 0.0, 0.0);
    let arbitrary = if dir.dot(world_up).abs() > 0.9 {
        world_right
    } else {
        world_up
    };
    let perp1 = dir.cross(arbitrary).normalized(world_up);
    let perp2 = dir.cross(perp1).normalized(world_up);
    let cast_ray = |offset: Vec3| -> bool {
        let origin = Vec3::new(
            pos_a.x + offset.x + dir.x * eps,
            pos_a.y + offset.y + dir.y * eps,
            pos_a.z + offset.z + dir.z * eps,
        );
        geometry::ray_any_hit(geom, origin, dir, 0.0, far)
    };
    if cast_ray(Vec3::zero()) {
        return false;
    }
    for (u, v) in WHISKER_OFFSETS {
        let offset = Vec3::new(
            (perp1.x * u + perp2.x * v) * radius,
            (perp1.y * u + perp2.y * v) * radius,
            (perp1.z * u + perp2.z * v) * radius,
        );
        if cast_ray(offset) {
            return false;
        }
    }
    true
}

fn line_passes_mesh_clearance(
    geom: &PreparedGeometry,
    geom_model_id: &str,
    pos_a: Vec3,
    pos_b: Vec3,
    model_id: &str,
    diameter_mm: f64,
    allowed_model_ids: Option<&HashSet<String>>,
    cache: &mut HashMap<ClearanceKey, bool>,
) -> bool {
    let primary_allowed = allowed_model_ids.map_or(true, |allowed| allowed.contains(model_id));
    if !primary_allowed || model_id != geom_model_id {
        return true;
    }
    let dx = pos_b.x - pos_a.x;
    let dy = pos_b.y - pos_a.y;
    let dz = pos_b.z - pos_a.z;
    let length_sq = dx * dx + dy * dy + dz * dz;
    if length_sq < 0.01 {
        return true;
    }
    let key = ClearanceKey::new(pos_a, pos_b, diameter_mm);
    if let Some(&hit) = cache.get(&key) {
        return hit;
    }
    let passed = line_passes_mesh_clearance_uncached(
        geom,
        geom_model_id,
        pos_a,
        pos_b,
        model_id,
        diameter_mm,
        allowed_model_ids,
    );
    cache.insert(key, passed);
    passed
}

fn take_brace_knot(
    session: &mut Session,
    ops: &mut Vec<DeltaOpDto>,
    by_rung: &mut HashMap<String, KnotEntity>,
    knot_ids: &mut UniqueIdFactory,
    segment_id: &str,
    pos: Vec3,
    t: f64,
    diameter: f64,
) -> String {
    let key = format!("{segment_id}:{}", js_round(pos.z / BRACE_RUNG_MM));
    if let Some(existing) = by_rung.get(&key) {
        if (existing.pos.z - pos.z).abs() <= BRACE_KNOT_SHARE_TOL_Z_MM
            && hypot2(existing.pos.x - pos.x, existing.pos.y - pos.y) <= BRACE_KNOT_SHARE_TOL_PLAN_MM
        {
            return existing.id.clone();
        }
    }
    let id = knot_ids.next();
    let knot = KnotEntity {
        id: id.clone(),
        parent_shaft_id: segment_id.to_string(),
        t: Some(t),
        pos,
        diameter: Some(diameter),
    };
    session.draft.insert_knot_raw(knot.clone());
    let op = DeltaOpDto {
        kind: "addPrimitive".to_string(),
        collection_key: Some("knots".to_string()),
        id: id.clone(),
        type_id: None,
        entity: Some(serde_json::to_value(&knot).expect("knot serializes")),
        settings_override: None,
    };
    session.record_native_delta(ops, op);
    by_rung.insert(key, knot);
    id
}

fn push_add_brace(session: &mut Session, ops: &mut Vec<DeltaOpDto>, brace: &BraceEntity) {
    session.draft.insert_brace_raw(brace.clone());
    let op = DeltaOpDto {
        kind: "addEntity".to_string(),
        collection_key: Some("braces".to_string()),
        id: brace.id.clone(),
        type_id: Some("brace".to_string()),
        entity: Some(serde_json::to_value(brace).expect("brace serializes")),
        settings_override: None,
    };
    session.record_native_delta(ops, op);
}

pub struct StressBraceOutcome {
    pub added: u32,
    pub skipped: u32,
    pub changed: bool,
    pub reasons: BTreeMap<String, u32>,
    pub braced_entity_ids: Vec<String>,
    pub delta: DraftDeltaDto,
}

pub(crate) fn run_add_stress_braces(
    session: &mut Session,
    options: &AddStressBracesOptionsDto,
    geom: &PreparedGeometry,
) -> StressBraceOutcome {
    let samples = build_support_samples(&session.draft, options.brace_max_z);
    let sample_by_id: HashMap<String, SupportSample> = samples
        .iter()
        .map(|sample| (sample.support_id.clone(), sample.clone()))
        .collect();
    let mut support_by_segment: HashMap<String, String> = HashMap::new();
    for sample in &samples {
        for segment in &sample.segments {
            support_by_segment.insert(segment.segment_id.clone(), sample.support_id.clone());
        }
    }
    let leaf_parent: HashMap<String, String> = session
        .draft
        .leaves
        .iter()
        .map(|(id, leaf)| (id.to_string(), leaf.parent_knot_id.clone()))
        .collect();
    let branch_parent: HashMap<String, String> = session
        .draft
        .branches
        .iter()
        .map(|(id, branch)| {
            (
                id.to_string(),
                branch.parent_knot_id.clone().unwrap_or_default(),
            )
        })
        .collect();
    let knot_parent: HashMap<String, String> = session
        .draft
        .knots
        .iter()
        .map(|(id, knot)| (id.to_string(), knot.parent_shaft_id.clone()))
        .collect();

    let resolve_support_id = |entity_id: &str| -> Option<String> {
        if sample_by_id.contains_key(entity_id) {
            return Some(entity_id.to_string());
        }
        let host_support_id = |parent_knot_id: &str| -> Option<String> {
            if parent_knot_id.is_empty() {
                return None;
            }
            let parent = knot_parent.get(parent_knot_id)?;
            support_by_segment
                .get(parent)
                .cloned()
                .or_else(|| sample_by_id.contains_key(parent).then(|| parent.clone()))
        };
        if let Some(parent_knot_id) = leaf_parent.get(entity_id) {
            if let Some(id) = host_support_id(parent_knot_id) {
                return Some(id);
            }
        }
        if let Some(parent_knot_id) = branch_parent.get(entity_id) {
            if let Some(id) = host_support_id(parent_knot_id) {
                return Some(id);
            }
        }
        None
    };

    let mut existing_pair_ids: HashSet<String> = HashSet::new();
    for brace in session.draft.braces.values() {
        let Some(start) = session.draft.knots.get(&brace.start_knot_id) else {
            continue;
        };
        let Some(end) = session.draft.knots.get(&brace.end_knot_id) else {
            continue;
        };
        let a = support_by_segment
            .get(&start.parent_shaft_id)
            .cloned()
            .unwrap_or_else(|| start.parent_shaft_id.clone());
        let b = support_by_segment
            .get(&end.parent_shaft_id)
            .cloned()
            .unwrap_or_else(|| end.parent_shaft_id.clone());
        existing_pair_ids.insert(pair_key(&a, &b));
    }

    let allowed_model_ids: Option<HashSet<String>> = options
        .allowed_model_ids
        .as_ref()
        .map(|ids| ids.iter().cloned().collect());
    let brace_profile = BraceProfileDto {
        diameter: options.brace_diameter_mm,
    };
    let mut knot_ids = UniqueIdFactory::new(
        "auto-brace-knot",
        session.draft.knots.keys().map(str::to_string).collect::<Vec<_>>(),
    );
    let mut brace_ids = UniqueIdFactory::new(
        "auto-brace",
        session.draft.braces.keys().map(str::to_string).collect::<Vec<_>>(),
    );
    let mut by_rung: HashMap<String, KnotEntity> = HashMap::new();
    for knot in session.draft.knots.values() {
        let key = format!(
            "{}:{}",
            knot.parent_shaft_id,
            js_round(knot.pos.z / BRACE_RUNG_MM)
        );
        by_rung.insert(key, knot.clone());
    }

    let mut ops: Vec<DeltaOpDto> = Vec::new();
    let mut reasons: BTreeMap<String, u32> = BTreeMap::new();
    let mut bump = |reason: &str| {
        *reasons.entry(reason.to_string()).or_insert(0) += 1;
    };
    let mut added = 0u32;
    let mut skipped = 0u32;
    let mut braced_entity_ids: Vec<String> = Vec::new();
    let mut clearance_cache: HashMap<ClearanceKey, bool> = HashMap::new();
    let geom_model_id = session.model_id.clone();

    for request in &options.requests {
        let Some(a_id) = resolve_support_id(&request.a_entity_id) else {
            bump("noEndpoints");
            skipped += 1;
            continue;
        };
        let Some(a) = sample_by_id.get(&a_id) else {
            bump("noEndpoints");
            skipped += 1;
            continue;
        };
        let max_span_mm = request
            .max_span_mm
            .unwrap_or(options.max_brace_length_mm);
        let allowed: HashSet<String> = allowed_model_ids
            .clone()
            .unwrap_or_else(|| [a.model_id.clone()].into_iter().collect());

        let mut candidates: Vec<&SupportSample> = Vec::new();
        if let Some(b_entity_id) = request.b_entity_id.as_deref() {
            let Some(b_id) = resolve_support_id(b_entity_id) else {
                bump("noEndpoints");
                skipped += 1;
                continue;
            };
            let Some(b) = sample_by_id.get(&b_id) else {
                bump("noEndpoints");
                skipped += 1;
                continue;
            };
            if b.support_id == a.support_id {
                bump("duplicate");
                skipped += 1;
                continue;
            }
            candidates.push(b);
        } else {
            let target = request.near.unwrap_or(a.sort_anchor);
            let mut neighbours: Vec<(&SupportSample, f64)> = samples
                .iter()
                .filter(|sample| sample.support_id != a.support_id && sample.model_id == a.model_id)
                .map(|sample| {
                    (
                        sample,
                        hypot2(
                            sample.sort_anchor.x - target.x,
                            sample.sort_anchor.y - target.y,
                        ),
                    )
                })
                .filter(|(_, distance)| *distance <= max_span_mm + EPS)
                .collect();
            neighbours.sort_by(|(a, da), (b, db)| {
                da.partial_cmp(db).unwrap_or(Ordering::Equal).then_with(|| {
                    a.support_id.cmp(&b.support_id)
                })
            });
            neighbours.truncate(8);
            candidates.extend(neighbours.into_iter().map(|(sample, _)| sample));
        }
        if candidates.is_empty() {
            bump("noHost");
            skipped += 1;
            continue;
        }

        let mut placed = false;
        let mut saw_duplicate = false;
        let mut saw_blocked = false;
        'candidates: for b in candidates {
            if b.model_id != a.model_id {
                continue;
            }
            let key = pair_key(&a.support_id, &b.support_id);
            let z_low = a.bottom_reference_z.max(b.bottom_reference_z);
            let z_high = a.top_reference_z.min(b.top_reference_z) - BRACE_CANOPY_KEEP_OUT_MM;
            if z_high - z_low < 0.5 {
                continue;
            }
            let request_z_mm = match options.brace_max_z {
                Some(max_z) => request.at_z_mm.min(max_z - 0.25),
                None => request.at_z_mm,
            };
            if request_z_mm <= z_low + 0.1 {
                continue;
            }
            let rung_target = js_round(request_z_mm / BRACE_RUNG_MM) as f64 * BRACE_RUNG_MM;
            let clamped_target = clamp_js(rung_target, z_low + 0.25, z_high - 0.25);
            let mut attempts: Vec<f64> = Vec::new();
            for candidate in [
                js_round(clamped_target * 1000.0) as f64 / 1000.0,
                js_round((z_low + 0.25) * 1000.0) as f64 / 1000.0,
                js_round((z_high - 0.25) * 1000.0) as f64 / 1000.0,
            ] {
                if !attempts.contains(&candidate) {
                    attempts.push(candidate);
                }
            }
            for at_z in attempts {
                for direction in 0..2 {
                    let (low_s, high_s) = if direction == 0 { (a, b) } else { (b, a) };
                    let (Some(base_low), Some(same_tier_high)) = (
                        resolve_anchor_at_z(low_s, at_z),
                        resolve_anchor_at_z(high_s, at_z),
                    ) else {
                        continue;
                    };
                    let h_dist = hypot2(
                        same_tier_high.pos.x - base_low.pos.x,
                        same_tier_high.pos.y - base_low.pos.y,
                    );
                    let mut links: Vec<(AnchorPoint, AnchorPoint)> = Vec::new();
                    if h_dist >= 0.4 {
                        for angle_deg in [45.0_f64, 40.0_f64] {
                            let rise = 1.0_f64.max(h_dist * angle_deg.to_radians().tan());
                            if at_z + rise <= high_s.top_reference_z - BRACE_CANOPY_KEEP_OUT_MM + EPS {
                                if let Some(high_up) = resolve_anchor_at_z(high_s, at_z + rise) {
                                    links.push((base_low.clone(), high_up));
                                }
                            }
                            if at_z - rise >= low_s.bottom_reference_z + 0.25 - EPS {
                                if let Some(low_down) = resolve_anchor_at_z(low_s, at_z - rise) {
                                    links.push((low_down, same_tier_high.clone()));
                                }
                            }
                        }
                    }
                    for (low, high) in links {
                        if brace_at_z_within_canopy(low_s, low.pos.z)
                            || brace_at_z_within_canopy(high_s, high.pos.z)
                        {
                            continue;
                        }
                        let h_span = hypot2(high.pos.x - low.pos.x, high.pos.y - low.pos.y);
                        let v_span = (high.pos.z - low.pos.z).abs();
                        if v_span < 0.8_f64.max(0.8 * h_span) {
                            continue;
                        }
                        let span = hypot3(
                            high.pos.x - low.pos.x,
                            high.pos.y - low.pos.y,
                            high.pos.z - low.pos.z,
                        );
                        if span < 1e-3 || span > max_span_mm + EPS {
                            continue;
                        }
                        if existing_pair_ids.contains(&key) {
                            saw_duplicate = true;
                            continue;
                        }
                        if !line_passes_mesh_clearance(
                            geom,
                            &geom_model_id,
                            low.pos,
                            high.pos,
                            &a.model_id,
                            options.brace_diameter_mm,
                            Some(&allowed),
                            &mut clearance_cache,
                        ) {
                            saw_blocked = true;
                            continue;
                        }
                        let brace_id = brace_ids.next();
                        let start_knot_id = take_brace_knot(
                            session,
                            &mut ops,
                            &mut by_rung,
                            &mut knot_ids,
                            &low.segment_id,
                            low.pos,
                            low.t,
                            low.host_diameter_mm + JOINT_DIAMETER_OFFSET_MM,
                        );
                        let end_knot_id = take_brace_knot(
                            session,
                            &mut ops,
                            &mut by_rung,
                            &mut knot_ids,
                            &high.segment_id,
                            high.pos,
                            high.t,
                            high.host_diameter_mm + JOINT_DIAMETER_OFFSET_MM,
                        );
                        let brace = BraceEntity {
                            id: brace_id,
                            model_id: Some(a.model_id.clone()),
                            generated_by: Some("autoBracing".to_string()),
                            start_knot_id,
                            end_knot_id,
                            profile: Some(brace_profile.clone()),
                            debug_section: Some("repeating".to_string()),
                        };
                        push_add_brace(session, &mut ops, &brace);
                        existing_pair_ids.insert(key.clone());
                        braced_entity_ids.push(a.support_id.clone());
                        braced_entity_ids.push(b.support_id.clone());
                        added += 1;
                        placed = true;
                        break 'candidates;
                    }
                }
            }
        }
        if !placed {
            skipped += 1;
            if saw_duplicate && !saw_blocked {
                bump("duplicate");
            } else if saw_blocked {
                bump("blocked");
            } else {
                bump("noLegalLink");
            }
        }
    }

    StressBraceOutcome {
        added,
        skipped,
        changed: added > 0,
        reasons,
        braced_entity_ids,
        delta: DraftDeltaDto {
            version: session.version,
            ops,
        },
    }
}

// ---------------------------------------------------------------------------
// Full auto-braced snapshot (`buildAutoBracedSnapshot`)
// ---------------------------------------------------------------------------

const AUTO_BRACE_MIN_GROUP_SIZE: usize = 3;
const AUTO_BRACE_MIN_AXIS_SEPARATION_DEG: f64 = 45.0;
const AUTO_BRACE_MIN_ZIGZAG_RISE_MM: f64 = 1.0;
const AUTO_BRACE_MIN_PAIR_SPAN_MM: f64 = 0.7;
const MIN_HEIGHT_FOR_MANDATORY_BRACING_MM: f64 = 15.0;
const BRACE_MAX_CLEARANCE_WHISKER_SCALE: f64 = 0.0;

#[derive(Clone, Debug)]
struct EdgeRef {
    a_id: String,
    b_id: String,
    h_dist: f64,
    angle_rad: f64,
    diagonal_fallback: bool,
    tier: u8,
}

#[derive(Clone, Copy, Debug)]
struct LadderFilter {
    initial_distance_mm: f64,
    pattern_interval_mm: f64,
    is_zig_zag: bool,
}

fn snap_index(value: f64, spacing: f64) -> i64 {
    if spacing <= 0.0 {
        return 0;
    }
    let scaled = value / spacing;
    if scaled == 0.0 {
        return 0;
    }
    let magnitude = js_round(scaled.abs()) as i64;
    if scaled < 0.0 { -magnitude } else { magnitude }
}

fn grid_correlated_point(sample: &SupportSample, grid: Option<&super::protocol::AutoBracingGridDto>) -> (f64, f64) {
    let base = get_support_bottom_anchor(sample);
    if let Some(grid) = grid {
        if grid.enabled && grid.spacing_mm > 0.0 {
            let gx = snap_index(base.x, grid.spacing_mm);
            let gy = snap_index(base.y, grid.spacing_mm);
            return (gx as f64 * grid.spacing_mm, gy as f64 * grid.spacing_mm);
        }
    }
    (base.x, base.y)
}

fn get_support_bottom_anchor(sample: &SupportSample) -> Vec3 {
    let mut bottom: Option<Vec3> = None;
    for segment in &sample.segments {
        for point in [segment.start, segment.end] {
            if bottom.map_or(true, |current| point.z < current.z) {
                bottom = Some(point);
            }
        }
    }
    bottom.unwrap_or(sample.sort_anchor)
}

fn is_cardinal_delta(dx: f64, dy: f64, spacing: f64) -> bool {
    let tolerance = 0.1_f64.max(spacing * 0.05);
    dx.abs() <= tolerance || dy.abs() <= tolerance
}

fn reference_z_for_distance(a: &SupportSample, b: &SupportSample) -> f64 {
    let low = a.bottom_reference_z.max(b.bottom_reference_z);
    let high = a.top_reference_z.min(b.top_reference_z);
    if high > low + 0.001 {
        (low + high) / 2.0
    } else {
        a.top_reference_z.min(b.top_reference_z)
    }
}

fn horizontal_distance_at_z(a: &SupportSample, b: &SupportSample, z: f64) -> Option<(f64, f64)> {
    let a_anchor = resolve_anchor_at_z(a, z);
    let b_anchor = resolve_anchor_at_z(b, z);
    let a_pos = a_anchor.as_ref().map_or(a.sort_anchor, |anchor| anchor.pos);
    let b_pos = b_anchor.as_ref().map_or(b.sort_anchor, |anchor| anchor.pos);
    let dx = b_pos.x - a_pos.x;
    let dy = b_pos.y - a_pos.y;
    let h_dist = hypot2(dx, dy);
    if h_dist < 0.000001 {
        return None;
    }
    let mut angle = dy.atan2(dx) % std::f64::consts::PI;
    if angle < 0.0 {
        angle += std::f64::consts::PI;
    }
    Some((h_dist, angle))
}

fn axis_separation_deg(a: f64, b: f64) -> f64 {
    let diff = (a - b).abs();
    diff.min(std::f64::consts::PI - diff) * 180.0 / std::f64::consts::PI
}

fn has_two_axis_qualified(axes: &[f64]) -> bool {
    for i in 0..axes.len() {
        for j in (i + 1)..axes.len() {
            if axis_separation_deg(axes[i], axes[j]) >= AUTO_BRACE_MIN_AXIS_SEPARATION_DEG {
                return true;
            }
        }
    }
    false
}

fn additional_axes_needed(axes: &[f64]) -> usize {
    if has_two_axis_qualified(axes) {
        0
    } else if axes.is_empty() {
        2
    } else {
        1
    }
}

fn auto_bracing_min_pair_span(settings: &super::protocol::AutoBracingSettingsDto) -> f64 {
    AUTO_BRACE_MIN_PAIR_SPAN_MM.max(settings.brace_diameter_mm)
}

fn build_group_pairs(
    group: &[SupportSample],
    max_len: f64,
    grid: Option<&super::protocol::AutoBracingGridDto>,
    min_span: f64,
    ladder_filter: Option<LadderFilter>,
    dry_run_valid: Option<&(dyn Fn(&SupportSample, &SupportSample) -> bool + Sync)>,
) -> Vec<EdgeRef> {
    if group.len() < 2 {
        return Vec::new();
    }
    let max_run = max_len;
    let grid_enabled = grid.is_some_and(|g| g.enabled);
    let spacing = grid.map_or(1.0, |g| g.spacing_mm);
    let axis_tol = 0.1_f64.max(spacing * 0.05);
    let points: Vec<(f64, f64)> = group.iter().map(|sample| grid_correlated_point(sample, grid)).collect();
    let mut cardinal_edges: Vec<EdgeRef> = Vec::new();
    let mut diagonal_edges: Vec<EdgeRef> = Vec::new();
    for i in 0..group.len() {
        for j in (i + 1)..group.len() {
            let (dx, dy) = (points[j].0 - points[i].0, points[j].1 - points[i].1);
            let is_diag = grid_enabled && dx.abs() > axis_tol && dy.abs() > axis_tol;
            let h_dist = hypot2(dx, dy);
            if h_dist < 0.001_f64.max(min_span) || h_dist > max_run {
                continue;
            }
            let overlap_low = group[i].bottom_reference_z.max(group[j].bottom_reference_z);
            let overlap_high = group[i].top_reference_z.min(group[j].top_reference_z)
                - BRACE_CANOPY_KEEP_OUT_MM;
            let min_needed_rise = AUTO_BRACE_MIN_ZIGZAG_RISE_MM.max(h_dist);
            if overlap_high - overlap_low <= min_needed_rise + 0.1 {
                continue;
            }
            if let Some(filter) = ladder_filter {
                if !filter.is_zig_zag {
                    let interval = filter.pattern_interval_mm.max(EPS);
                    let k_min = ((overlap_low - EPS - filter.initial_distance_mm) / interval)
                        .ceil()
                        .max(0.0);
                    let first_tier = filter.initial_distance_mm + k_min * interval;
                    if first_tier + min_needed_rise >= overlap_high - 0.1 {
                        continue;
                    }
                }
            }
            let tier = if group[i].support_kind == "trunk" && group[j].support_kind == "trunk" {
                0
            } else {
                1
            };
            let edge = EdgeRef {
                a_id: group[i].support_id.clone(),
                b_id: group[j].support_id.clone(),
                h_dist,
                angle_rad: dy.atan2(dx).rem_euclid(std::f64::consts::PI),
                diagonal_fallback: is_diag,
                tier,
            };
            if is_diag {
                diagonal_edges.push(edge);
            } else {
                cardinal_edges.push(edge);
            }
        }
    }
    let cmp_edges = |x: &EdgeRef, y: &EdgeRef| {
        x.tier
            .cmp(&y.tier)
            .then_with(|| x.h_dist.partial_cmp(&y.h_dist).unwrap_or(Ordering::Equal))
    };
    cardinal_edges.sort_by(cmp_edges);
    diagonal_edges.sort_by(cmp_edges);
    let cardinal_count = cardinal_edges.len();
    let edges: Vec<EdgeRef> = cardinal_edges.into_iter().chain(diagonal_edges).collect();

    let mut adjacency: HashMap<String, Vec<usize>> = group
        .iter()
        .map(|sample| (sample.support_id.clone(), Vec::new()))
        .collect();
    let mut edges_by_support: HashMap<String, Vec<usize>> = HashMap::new();
    for (ei, edge) in edges.iter().enumerate() {
        for id in [&edge.a_id, &edge.b_id] {
            edges_by_support.entry(id.clone()).or_default().push(ei);
        }
    }
    let mut parent: HashMap<String, String> = group
        .iter()
        .map(|sample| (sample.support_id.clone(), sample.support_id.clone()))
        .collect();
    fn find_root(parent: &mut HashMap<String, String>, id: &str) -> String {
        let p = parent.get(id).cloned().unwrap_or_else(|| id.to_string());
        if p == id {
            return p;
        }
        let root = find_root(parent, &p);
        parent.insert(id.to_string(), root.clone());
        root
    }
    let sample_idx_by_id: HashMap<&str, usize> = group
        .iter()
        .enumerate()
        .map(|(i, s)| (s.support_id.as_str(), i))
        .collect();
    let mut added_edges: HashSet<usize> = HashSet::new();
    let mut edge_valid_state = vec![0i8; edges.len()];
    let mut result: Vec<EdgeRef> = Vec::new();
    let mut is_edge_valid = |ei: usize, edges: &[EdgeRef], group: &[SupportSample]| -> bool {
        let Some(f) = dry_run_valid else {
            return true;
        };
        let state = edge_valid_state[ei];
        if state != 0 {
            return state > 0;
        }
        let end = (ei + 64).min(edges.len());
        let pending: Vec<usize> = (ei..end)
            .filter(|&idx| edge_valid_state[idx] == 0)
            .collect();
        if pending.len() >= 4 {
            let results: Vec<(usize, bool)> = pending
                .par_iter()
                .map(|&idx| {
                    let edge = &edges[idx];
                    let valid = match (
                        sample_idx_by_id.get(edge.a_id.as_str()),
                        sample_idx_by_id.get(edge.b_id.as_str()),
                    ) {
                        (Some(&ai), Some(&bi)) => f(&group[ai], &group[bi]),
                        _ => false,
                    };
                    (idx, valid)
                })
                .collect();
            for (idx, valid) in results {
                edge_valid_state[idx] = if valid { 1 } else { -1 };
            }
        } else {
            for idx in pending {
                let edge = &edges[idx];
                let valid = match (
                    sample_idx_by_id.get(edge.a_id.as_str()),
                    sample_idx_by_id.get(edge.b_id.as_str()),
                ) {
                    (Some(&ai), Some(&bi)) => f(&group[ai], &group[bi]),
                    _ => false,
                };
                edge_valid_state[idx] = if valid { 1 } else { -1 };
            }
        }
        edge_valid_state[ei] > 0
    };

    // 1. MST
    for ei in 0..edges.len() {
        if !is_edge_valid(ei, &edges, group) {
            continue;
        }
        let edge = &edges[ei];
        let ra = find_root(&mut parent, &edge.a_id);
        let rb = find_root(&mut parent, &edge.b_id);
        if ra != rb {
            parent.insert(ra, rb);
            added_edges.insert(ei);
            result.push(edge.clone());
            adjacency.get_mut(&edge.a_id).unwrap().push(ei);
            adjacency.get_mut(&edge.b_id).unwrap().push(ei);
        }
    }

    // 1b. Grid cardinal 1-hop links between trunks.
    if let Some(grid) = grid {
        if grid.enabled && grid.spacing_mm > 0.0 {
            let one_hop_max = grid.spacing_mm * 1.15 + EPS;
            for ei in 0..cardinal_count {
                if added_edges.contains(&ei) {
                    continue;
                }
                let edge = edges[ei].clone();
                let a_kind = group.iter().find(|s| s.support_id == edge.a_id).map(|s| s.support_kind.clone());
                let b_kind = group.iter().find(|s| s.support_id == edge.b_id).map(|s| s.support_kind.clone());
                if !edge.diagonal_fallback
                    && a_kind.as_deref() == Some("trunk")
                    && b_kind.as_deref() == Some("trunk")
                    && edge.h_dist <= one_hop_max
                    && is_edge_valid(ei, &edges, group)
                {
                    added_edges.insert(ei);
                    result.push(edge.clone());
                    adjacency.get_mut(&edge.a_id).unwrap().push(ei);
                    adjacency.get_mut(&edge.b_id).unwrap().push(ei);
                }
            }
        }
    }

    // 2. Two-axis priority.
    for sample in group {
        let current_edges = adjacency.get(&sample.support_id).cloned().unwrap_or_default();
        let axes: Vec<f64> = current_edges
            .iter()
            .map(|ei| edges[*ei].angle_rad)
            .collect();
        if has_two_axis_qualified(&axes) {
            continue;
        }
        let mut best_candidate: Option<usize> = None;
        let mut best_score = -1.0_f64;
        if let Some(candidate_indices) = edges_by_support.get(&sample.support_id) {
            for &ei in candidate_indices {
                if added_edges.contains(&ei) {
                    continue;
                }
                let edge = &edges[ei];
                for &existing in &axes {
                    let sep = axis_separation_deg(existing, edge.angle_rad);
                    if sep < AUTO_BRACE_MIN_AXIS_SEPARATION_DEG {
                        continue;
                    }
                    let is_one_cell_diag = grid_enabled
                        && edge.diagonal_fallback
                        && grid.is_some_and(|g| edge.h_dist <= g.spacing_mm * std::f64::consts::SQRT_2 + 0.25);
                    let is_multi_cardinal = grid_enabled
                        && !edge.diagonal_fallback
                        && grid.is_some_and(|g| edge.h_dist >= g.spacing_mm * 1.8);
                    let tier_bonus = if is_one_cell_diag {
                        120.0
                    } else if ei < cardinal_count {
                        if is_multi_cardinal { 80.0 } else { 140.0 }
                    } else {
                        0.0
                    };
                    let score = tier_bonus + (90.0 - (90.0 - sep).abs());
                    if score > best_score && is_edge_valid(ei, &edges, group) {
                        best_score = score;
                        best_candidate = Some(ei);
                    }
                }
            }
        }
        if let Some(ei) = best_candidate {
            let edge = &edges[ei];
            added_edges.insert(ei);
            result.push(edge.clone());
            adjacency.get_mut(&edge.a_id).unwrap().push(ei);
            adjacency.get_mut(&edge.b_id).unwrap().push(ei);
        }
    }
    result
}

struct BracePlacer<'a> {
    settings: &'a super::protocol::AutoBracingSettingsDto,
    geom: &'a PreparedGeometry,
    geom_model_id: &'a str,
    active_models: &'a HashSet<String>,
    existing_keys: &'a mut HashSet<String>,
    generated_braces: &'a mut Vec<BraceEntity>,
    next_knots: &'a mut OrderedMap<KnotEntity>,
    by_rung: &'a mut HashMap<String, KnotEntity>,
    knot_ids: &'a mut UniqueIdFactory,
    brace_ids: &'a mut UniqueIdFactory,
    braced_axes_by_support: &'a mut HashMap<String, Vec<f64>>,
    clearance_cache: &'a mut HashMap<ClearanceKey, bool>,
}

fn resolve_brace_anchors(
    low_s: &SupportSample,
    high_s: &SupportSample,
    settings: &AutoBracingSettingsDto,
    at_z: f64,
    min_rise_mm: f64,
    ignore_max_distance: bool,
) -> Option<(AnchorPoint, AnchorPoint)> {
    let low_anchor = resolve_anchor_at_z(low_s, at_z)?;
    let same_tier_anchor = resolve_anchor_at_z(high_s, at_z)?;
    let mut dz_guess = min_rise_mm.max(hypot2(
        same_tier_anchor.pos.x - low_anchor.pos.x,
        same_tier_anchor.pos.y - low_anchor.pos.y,
    ));
    for _ in 0..3 {
        let anchor = resolve_anchor_at_z(high_s, at_z + dz_guess)?;
        let h_dist = hypot2(anchor.pos.x - low_anchor.pos.x, anchor.pos.y - low_anchor.pos.y);
        let next_guess = min_rise_mm.max(h_dist);
        if (next_guess - dz_guess).abs() < 0.01 {
            dz_guess = next_guess;
            break;
        }
        dz_guess = next_guess;
        if dz_guess < EPS {
            return None;
        }
    }
    if !ignore_max_distance && dz_guess > settings.max_brace_length_mm + EPS {
        return None;
    }
    if at_z + dz_guess >= low_s.top_reference_z - 0.1
        || at_z + dz_guess >= high_s.top_reference_z - 0.1
    {
        return None;
    }
    let high_anchor = resolve_anchor_at_z(high_s, at_z + dz_guess)?;
    if brace_at_z_within_canopy(low_s, low_anchor.pos.z)
        || brace_at_z_within_canopy(high_s, high_anchor.pos.z)
    {
        return None;
    }
    let dx = high_anchor.pos.x - low_anchor.pos.x;
    let dy = high_anchor.pos.y - low_anchor.pos.y;
    let dz = high_anchor.pos.z - low_anchor.pos.z;
    let horizontal_span = hypot2(dx, dy);
    let span3d = hypot3(dx, dy, dz);
    if !ignore_max_distance
        && (horizontal_span > settings.max_brace_length_mm + EPS
            || span3d > settings.max_brace_length_mm * std::f64::consts::SQRT_2 + 0.5)
    {
        return None;
    }
    Some((low_anchor, high_anchor))
}

impl BracePlacer<'_> {
    fn place(
        &mut self,
        low_s: &SupportSample,
        high_s: &SupportSample,
        section: &str,
        at_z: f64,
        min_rise_mm: f64,
        ignore_max_distance: bool,
        allow_diagonal: bool,
    ) {
        let _ = allow_diagonal;
        let Some((low_anchor, high_anchor)) = resolve_brace_anchors(
            low_s,
            high_s,
            self.settings,
            at_z,
            min_rise_mm,
            ignore_max_distance,
        ) else {
            return;
        };
        if !line_passes_mesh_clearance(
            self.geom,
            self.geom_model_id,
            low_anchor.pos,
            high_anchor.pos,
            &low_s.model_id,
            self.settings.brace_diameter_mm,
            Some(self.active_models),
            self.clearance_cache,
        ) {
            return;
        }
        let dedupe_key = brace_dedupe_key(
            &low_anchor.segment_id,
            &high_anchor.segment_id,
            low_anchor.pos.z,
            high_anchor.pos.z,
        );
        if !self.existing_keys.insert(dedupe_key) {
            return;
        }
        let brace_id = self.brace_ids.next();
        let low_knot = take_brace_knot_map(
            self.next_knots,
            self.by_rung,
            self.knot_ids,
            &low_anchor.segment_id,
            low_anchor.pos,
            low_anchor.t,
            low_anchor.host_diameter_mm + JOINT_DIAMETER_OFFSET_MM,
        );
        let high_knot = take_brace_knot_map(
            self.next_knots,
            self.by_rung,
            self.knot_ids,
            &high_anchor.segment_id,
            high_anchor.pos,
            high_anchor.t,
            high_anchor.host_diameter_mm + JOINT_DIAMETER_OFFSET_MM,
        );
        self.generated_braces.push(BraceEntity {
            id: brace_id,
            model_id: Some(low_s.model_id.clone()),
            generated_by: Some("autoBracing".to_string()),
            start_knot_id: low_knot.id,
            end_knot_id: high_knot.id,
            profile: Some(BraceProfileDto {
                diameter: self.settings.brace_diameter_mm,
            }),
            debug_section: Some(section.to_string()),
        });
        if is_auto_braceable_shaft_kind(&low_s.support_kind)
            && is_auto_braceable_shaft_kind(&high_s.support_kind)
        {
            let dx = high_anchor.pos.x - low_anchor.pos.x;
            let dy = high_anchor.pos.y - low_anchor.pos.y;
            let angle = dy.atan2(dx).rem_euclid(std::f64::consts::PI);
            for id in [&low_s.support_id, &high_s.support_id] {
                self.braced_axes_by_support
                    .entry(id.clone())
                    .or_default()
                    .push(angle);
            }
        }
    }
}

fn brace_dedupe_key(seg_a: &str, seg_b: &str, z1: f64, z2: f64) -> String {
    let a_is_low = z1 <= z2;
    let (low_seg, high_seg) = if a_is_low { (seg_a, seg_b) } else { (seg_b, seg_a) };
    let low_rung = js_round(z1.min(z2) * 2.0);
    let high_rung = js_round(z1.max(z2) * 2.0);
    format!("{low_seg}|{high_seg}|{low_rung}|{high_rung}")
}

fn take_brace_knot_map(
    knots: &mut OrderedMap<KnotEntity>,
    by_rung: &mut HashMap<String, KnotEntity>,
    ids: &mut UniqueIdFactory,
    segment_id: &str,
    pos: Vec3,
    t: f64,
    diameter: f64,
) -> KnotEntity {
    let key = format!("{segment_id}:{}", js_round(pos.z / BRACE_RUNG_MM));
    if let Some(existing) = by_rung.get(&key) {
        if (existing.pos.z - pos.z).abs() <= BRACE_KNOT_SHARE_TOL_Z_MM
            && hypot2(existing.pos.x - pos.x, existing.pos.y - pos.y) <= BRACE_KNOT_SHARE_TOL_PLAN_MM
        {
            return existing.clone();
        }
    }
    let knot = KnotEntity {
        id: ids.next(),
        parent_shaft_id: segment_id.to_string(),
        t: Some(t),
        pos,
        diameter: Some(diameter),
    };
    knots.insert(knot.id.clone(), knot.clone());
    by_rung.insert(key, knot.clone());
    knot
}

fn is_auto_braceable_shaft_kind(kind: &str) -> bool {
    kind == "trunk" || kind == "branch"
}

#[derive(Clone, Debug)]
struct KickstandBuild {
    root: RootEntity,
    host_knot: KnotEntity,
    kickstand: KickstandEntity,
}

fn rekey_kickstand_build<F: Fn(&str) -> String>(raw: &KickstandBuild, map_id: F) -> KickstandBuild {
    let mut joint_map: HashMap<String, super::protocol::JointEntity> = HashMap::new();
    let mut map_joint = |joint: &super::protocol::JointEntity| -> super::protocol::JointEntity {
        if let Some(existing) = joint_map.get(&joint.id) {
            return existing.clone();
        }
        let mut mapped = joint.clone();
        mapped.id = map_id(&joint.id);
        joint_map.insert(joint.id.clone(), mapped.clone());
        mapped
    };
    let segments = raw
        .kickstand
        .segments
        .iter()
        .map(|seg| {
            let mut mapped = seg.clone();
            mapped.id = map_id(&seg.id);
            if let Some(joint) = seg.bottom_joint.as_ref() {
                mapped.bottom_joint = Some(map_joint(joint));
            }
            if let Some(joint) = seg.top_joint.as_ref() {
                mapped.top_joint = Some(map_joint(joint));
            }
            mapped
        })
        .collect::<Vec<_>>();
    let root_id = map_id(&raw.root.id);
    let host_knot_id = map_id(&raw.host_knot.id);
    let kickstand_id = map_id(&raw.kickstand.id);
    let mut root = raw.root.clone();
    root.id = root_id.clone();
    let mut host_knot = raw.host_knot.clone();
    host_knot.id = host_knot_id.clone();
    let mut kickstand = raw.kickstand.clone();
    kickstand.id = kickstand_id;
    kickstand.root_id = Some(root_id);
    kickstand.host_knot_id = Some(host_knot_id);
    kickstand.segments = segments;
    KickstandBuild {
        root,
        host_knot,
        kickstand,
    }
}

fn build_kickstand_samples_from_state(
    kickstands: &OrderedMap<KickstandEntity>,
    roots: &HashMap<String, RootEntity>,
    knots: &HashMap<String, KnotEntity>,
) -> Vec<SupportSample> {
    let mut samples = Vec::new();
    for kickstand in kickstands.values() {
        let Some(root) = kickstand
            .root_id
            .as_deref()
            .and_then(|id| roots.get(id))
            .or_else(|| kickstand.root_id.as_deref().and_then(|id| roots.get(id)))
        else {
            continue;
        };
        let anchor = Vec3::new(
            root.pos.x,
            root.pos.y,
            root.pos.z + root.disk_height + root.cone_height,
        );
        let host_knot = kickstand
            .host_knot_id
            .as_deref()
            .and_then(|id| knots.get(id));
        let mut segments = Vec::new();
        for (idx, seg) in kickstand.segments.iter().enumerate() {
            let start = if seg.bottom_joint.is_some() {
                seg.bottom_joint.as_ref().map(|joint| joint.pos)
            } else if idx == 0 {
                Some(anchor)
            } else {
                kickstand
                    .segments
                    .get(idx - 1)
                    .and_then(|prev| prev.top_joint.as_ref())
                    .map(|joint| joint.pos)
                    .or(Some(anchor))
            };
            let Some(start) = start else {
                continue;
            };
            let end = seg
                .top_joint
                .as_ref()
                .map(|joint| joint.pos)
                .or_else(|| host_knot.map(|knot| knot.pos));
            let Some(end) = end else {
                continue;
            };
            segments.push(SegmentSample {
                segment_id: seg.id.clone(),
                start,
                end,
                diameter_mm: seg.diameter,
                segment_type: seg.segment_type.clone(),
                control_point1: seg.control_point1,
                control_point2: seg.control_point2,
            });
        }
        if segments.is_empty() {
            continue;
        }
        let model_id = kickstand
            .model_id
            .clone()
            .or_else(|| root.model_id.clone())
            .unwrap_or_default();
        let mut sample = make_support_sample(
            kickstand.id.clone(),
            "kickstand".to_string(),
            model_id,
            segments,
            None,
        );
        sample.host_segment_id = kickstand.host_segment_id.clone();
        samples.push(sample);
    }
    samples.sort_by(sort_samples);
    samples
}

#[derive(Clone)]
struct KickstandAnchor {
    segment_id: String,
    t: f64,
    pos: Vec3,
    diameter_mm: f64,
}

fn snap_grid_index(value: f64, spacing: f64) -> i64 {
    snap_index(value, spacing)
}

fn is_root_proximity_blocked(
    x: f64,
    y: f64,
    existing: &[Vec3],
    min_clearance_sq: f64,
) -> bool {
    existing.iter().any(|root| {
        let dx = root.x - x;
        let dy = root.y - y;
        dx * dx + dy * dy <= min_clearance_sq
    })
}

fn check_slanted_collision(
    geom: &PreparedGeometry,
    top: Vec3,
    bottom: Vec3,
    radius: f64,
    model_matches: bool,
) -> bool {
    if !model_matches {
        return false;
    }
    for i in 0..=20 {
        let t = i as f64 / 20.0;
        let point = Vec3::new(
            top.x + (bottom.x - top.x) * t,
            top.y + (bottom.y - top.y) * t,
            top.z + (bottom.z - top.z) * t,
        );
        if geometry::nearest_surface_distance(geom, point, radius).is_some() {
            return true;
        }
    }
    false
}

fn kickstand_build_geometry(
    trunk_model_id: &str,
    pass_index: u32,
    trunk_index: usize,
    brace_index: usize,
    anchor_index: usize,
    attempt_id: u32,
    root_pos: Vec3,
    anchor: &KickstandAnchor,
    root_diameter: f64,
    root_disk_height: f64,
    root_cone_height: f64,
) -> KickstandBuild {
    let body_diameter = anchor.diameter_mm.max(0.001);
    let joint_diameter = body_diameter + JOINT_DIAMETER_OFFSET_MM;
    let seed = format!("auto-ks-{pass_index}-{trunk_index}-{brace_index}-{anchor_index}-{attempt_id}");
    let root_id = format!("{seed}-root");
    let host_knot_id = format!("{seed}-host-knot");
    let kickstand_id = format!("{seed}-kickstand");

    let root = RootEntity {
        id: root_id.clone(),
        model_id: Some(trunk_model_id.to_string()),
        pos: root_pos,
        disk_height: root_disk_height,
        cone_height: root_cone_height,
        diameter: Some(root_diameter),
    };
    let root_top_z = root_pos.z + root_disk_height + root_cone_height;
    let host_z = anchor.pos.z;
    let raw_rise = host_z - root_top_z;
    let min_joint_spacing = 0.6_f64;
    let min_terminal_clearance = 0.25_f64;
    let effective_rise =
        raw_rise.max(min_joint_spacing * 2.0 + min_terminal_clearance + 0.01);
    let first_ratio = 0.35_f64;
    let second_ratio = 0.72_f64;
    let mut first_z = root_top_z + effective_rise * first_ratio;
    let mut second_z = root_top_z + effective_rise * second_ratio;
    let min_first = root_top_z + 0.01;
    let max_second = (min_first + min_joint_spacing).max(host_z - min_terminal_clearance);
    if second_z > max_second {
        second_z = max_second;
    }
    let max_first = second_z - min_joint_spacing;
    if first_z > max_first {
        first_z = max_first;
    }
    if first_z < min_first {
        first_z = min_first;
    }
    if second_z - first_z < min_joint_spacing {
        second_z = first_z + min_joint_spacing;
    }
    let max_third = (second_z + min_joint_spacing).max(host_z - min_terminal_clearance);
    let third_z = (second_z + min_joint_spacing.max((host_z - second_z) * 0.6))
        .clamp(second_z + min_joint_spacing, max_third);
    let top_blend = 0.65;
    let joint1 = super::protocol::JointEntity {
        id: format!("{seed}-j1"),
        pos: Vec3::new(root_pos.x, root_pos.y, first_z),
        diameter: joint_diameter,
    };
    let joint2 = super::protocol::JointEntity {
        id: format!("{seed}-j2"),
        pos: Vec3::new(root_pos.x, root_pos.y, second_z),
        diameter: joint_diameter,
    };
    let joint3 = super::protocol::JointEntity {
        id: format!("{seed}-j3"),
        pos: Vec3::new(
            root_pos.x + (anchor.pos.x - root_pos.x) * top_blend,
            root_pos.y + (anchor.pos.y - root_pos.y) * top_blend,
            third_z,
        ),
        diameter: joint_diameter,
    };
    let segments = vec![
        super::protocol::SegmentEntity {
            id: format!("{seed}-s1"),
            diameter: body_diameter,
            bottom_joint: None,
            top_joint: Some(joint1.clone()),
            ..Default::default()
        },
        super::protocol::SegmentEntity {
            id: format!("{seed}-s2"),
            diameter: body_diameter,
            bottom_joint: Some(joint1),
            top_joint: Some(joint2.clone()),
            ..Default::default()
        },
        super::protocol::SegmentEntity {
            id: format!("{seed}-s3"),
            diameter: body_diameter,
            bottom_joint: Some(joint2.clone()),
            top_joint: Some(joint3.clone()),
            ..Default::default()
        },
        super::protocol::SegmentEntity {
            id: format!("{seed}-s4"),
            diameter: body_diameter,
            bottom_joint: Some(joint3),
            top_joint: None,
            ..Default::default()
        },
    ];
    let host_knot = KnotEntity {
        id: host_knot_id.clone(),
        parent_shaft_id: anchor.segment_id.clone(),
        t: Some(anchor.t.clamp(0.0, 1.0)),
        pos: anchor.pos,
        diameter: Some(anchor.diameter_mm.max(0.001) + JOINT_DIAMETER_OFFSET_MM),
    };
    let kickstand = KickstandEntity {
        id: kickstand_id,
        type_id: Some("kickstand".to_string()),
        model_id: Some(trunk_model_id.to_string()),
        generated_by: None,
        host_id: None,
        host_knot_id: Some(host_knot_id),
        host_segment_id: Some(anchor.segment_id.clone()),
        root_id: Some(root_id),
        segments,
        host_min_t: Some(0.0),
        profile: Some(super::protocol::KickstandProfileDto {
            body_diameter_mm: body_diameter,
            terminal_start_diameter_mm: body_diameter,
            terminal_end_diameter_mm: anchor.diameter_mm.max(0.001),
        }),
    };
    KickstandBuild {
        root,
        host_knot,
        kickstand,
    }
}

fn kickstand_has_shape_error(build: &KickstandBuild) -> bool {
    let mut points: Vec<Vec3> = Vec::new();
    for segment in &build.kickstand.segments {
        if segment.bottom_joint.is_some() && points.is_empty() {
            if let Some(joint) = segment.bottom_joint.as_ref() {
                points.push(joint.pos);
            }
        }
        if let Some(joint) = segment.top_joint.as_ref() {
            points.push(joint.pos);
        }
    }
    points.push(build.host_knot.pos);
    for pair in points.windows(2) {
        let run = sub(points[1], points[0]);
        let run = Vec3::new(
            pair[1].x - pair[0].x,
            pair[1].y - pair[0].y,
            pair[1].z - pair[0].z,
        );
        let span = (run.x * run.x + run.y * run.y + run.z * run.z).sqrt();
        if span < 1e-6 {
            continue;
        }
        let angle_from_up = (run.z / span).clamp(-1.0, 1.0).acos().to_degrees();
        if angle_from_up > 80.0 {
            return true;
        }
    }
    false
}

fn sub(a: Vec3, b: Vec3) -> Vec3 {
    Vec3::new(a.x - b.x, a.y - b.y, a.z - b.z)
}

fn build_kickstand_passes_clearance(
    build: &KickstandBuild,
    geom: &PreparedGeometry,
    model_id: &str,
    geom_model_id: &str,
    active_models: &HashSet<String>,
) -> bool {
    let body_diameter = build
        .kickstand
        .profile
        .as_ref()
        .map_or(0.001, |p| p.body_diameter_mm.max(0.001));
    let root_pos = build.root.pos;
    let root_top = Vec3::new(
        root_pos.x,
        root_pos.y,
        root_pos.z + build.root.disk_height + build.root.cone_height,
    );
    let mut path = vec![root_top];
    for segment in &build.kickstand.segments {
        if let Some(joint) = segment.bottom_joint.as_ref() {
            path.push(joint.pos);
        }
        if let Some(joint) = segment.top_joint.as_ref() {
            path.push(joint.pos);
        }
    }
    path.push(build.host_knot.pos);
    let mut cache = HashMap::new();
    for pair in path.windows(2) {
        let dx = pair[1].x - pair[0].x;
        let dy = pair[1].y - pair[0].y;
        let dz = pair[1].z - pair[0].z;
        if dx * dx + dy * dy + dz * dz < 0.000001 {
            continue;
        }
        if !line_passes_mesh_clearance(
            geom,
            geom_model_id,
            pair[0],
            pair[1],
            model_id,
            body_diameter,
            Some(active_models),
            &mut cache,
        ) {
            return false;
        }
    }
    true
}

fn generate_required_kickstands(
    draft: &NativeDraft,
    stabiliser_kickstands: &OrderedMap<KickstandEntity>,
    stabiliser_roots: &HashMap<String, RootEntity>,
    stabiliser_knots: &HashMap<String, KnotEntity>,
    settings: &AutoBracingSettingsDto,
    existing_edges: &[EdgeRef],
    grid: Option<&super::protocol::AutoBracingGridDto>,
    geom: &PreparedGeometry,
    geom_model_id: &str,
    active_models: &HashSet<String>,
    target_model: Option<&str>,
    root_profile: (f64, f64, f64),
) -> Vec<KickstandBuild> {
    let max_run = settings.max_brace_length_mm;
    let generation_distance = 5.0_f64.min(max_run * 0.8);
    let min_root_proximity_clearance = 2.0_f64;
    let min_root_proximity_clearance_sq = min_root_proximity_clearance * min_root_proximity_clearance;
    let root_diameter = root_profile.0;
    let root_disk_height = root_profile.1;
    let root_cone_height = root_profile.2;

    let mut occupied_root_positions: Vec<Vec3> = draft
        .roots
        .values()
        .map(|root| root.pos)
        .chain(stabiliser_roots.values().map(|root| root.pos))
        .collect();
    let is_grid_enabled = grid.is_some_and(|g| g.enabled && g.spacing_mm > 0.0);
    let spacing = grid.map_or(0.0, |g| g.spacing_mm);
    let mut occupied_grid_nodes: HashSet<String> = HashSet::new();
    if is_grid_enabled {
        for root in draft.roots.values() {
            let gx = snap_grid_index(root.pos.x, spacing);
            let gy = snap_grid_index(root.pos.y, spacing);
            occupied_grid_nodes.insert(format!(
                "{}:{gx},{gy}",
                root.model_id.clone().unwrap_or_default()
            ));
        }
        for root in stabiliser_roots.values() {
            let gx = snap_grid_index(root.pos.x, spacing);
            let gy = snap_grid_index(root.pos.y, spacing);
            occupied_grid_nodes.insert(format!(
                "{}:{gx},{gy}",
                root.model_id.clone().unwrap_or_default()
            ));
        }
    }

    let mut segment_owner_trunk_id: HashMap<String, String> = HashMap::new();
    for trunk in draft.trunks.values() {
        for seg in &trunk.segments {
            segment_owner_trunk_id.insert(seg.id.clone(), trunk.id.clone());
        }
    }
    let mut axes_by_trunk: HashMap<String, Vec<f64>> = HashMap::new();
    for edge in existing_edges {
        axes_by_trunk
            .entry(edge.a_id.clone())
            .or_default()
            .push(edge.angle_rad);
        axes_by_trunk
            .entry(edge.b_id.clone())
            .or_default()
            .push(edge.angle_rad);
    }
    for kickstand in stabiliser_kickstands.values() {
        let Some(host_trunk_id) = kickstand
            .host_segment_id
            .as_deref()
            .and_then(|seg| segment_owner_trunk_id.get(seg))
        else {
            continue;
        };
        let Some(root) = kickstand
            .root_id
            .as_deref()
            .and_then(|id| stabiliser_roots.get(id))
        else {
            continue;
        };
        let Some(host_knot) = kickstand
            .host_knot_id
            .as_deref()
            .and_then(|id| stabiliser_knots.get(id))
        else {
            continue;
        };
        let angle = (root.pos.y - host_knot.pos.y)
            .atan2(root.pos.x - host_knot.pos.x)
            .rem_euclid(std::f64::consts::PI);
        axes_by_trunk
            .entry(host_trunk_id.clone())
            .or_default()
            .push(angle);
    }

    let mut trunk_adjacency: HashMap<String, HashSet<String>> = draft
        .trunks
        .keys()
        .map(|id| (id.to_string(), HashSet::new()))
        .collect();
    for edge in existing_edges {
        if trunk_adjacency.contains_key(&edge.a_id) && trunk_adjacency.contains_key(&edge.b_id) {
            trunk_adjacency
                .get_mut(&edge.a_id)
                .unwrap()
                .insert(edge.b_id.clone());
            trunk_adjacency
                .get_mut(&edge.b_id)
                .unwrap()
                .insert(edge.a_id.clone());
        }
    }
    let mut visited: HashSet<String> = HashSet::new();
    let mut group_id_by_trunk: HashMap<String, String> = HashMap::new();
    let mut group_axes_by_group: HashMap<String, Vec<f64>> = HashMap::new();
    let mut remaining_by_group: HashMap<String, usize> = HashMap::new();
    for trunk_id in draft.trunks.keys() {
        if visited.contains(trunk_id) {
            continue;
        }
        let mut members: Vec<String> = Vec::new();
        let mut queue: Vec<String> = vec![trunk_id.to_string()];
        visited.insert(trunk_id.to_string());
        let mut cursor = 0usize;
        while cursor < queue.len() {
            let current = queue[cursor].clone();
            cursor += 1;
            members.push(current.clone());
            if let Some(neighbors) = trunk_adjacency.get(&current) {
                for neighbor in neighbors {
                    if visited.insert(neighbor.clone()) {
                        queue.push(neighbor.clone());
                    }
                }
            }
        }
        let member_set: HashSet<String> = members.iter().cloned().collect();
        let group_axes: Vec<f64> = existing_edges
            .iter()
            .filter(|edge| member_set.contains(&edge.a_id) && member_set.contains(&edge.b_id))
            .map(|edge| edge.angle_rad)
            .collect();
        let group_id = members.first().cloned().unwrap_or_else(|| trunk_id.to_string());
        let need = additional_axes_needed(&group_axes);
        group_axes_by_group.insert(group_id.clone(), group_axes);
        remaining_by_group.insert(group_id.clone(), need);
        for member in members {
            group_id_by_trunk.insert(member, group_id.clone());
        }
    }

    let mut generated: Vec<KickstandBuild> = Vec::new();
    let mut kickstand_clearance_cache: HashMap<ClearanceKey, bool> = HashMap::new();
    for pass_index in 0..2u32 {
        let is_cleanup = pass_index == 1;
        let trunk_entries: Vec<(usize, String, HostEntity)> = draft
            .trunks
            .iter()
            .enumerate()
            .filter(|(_, (_, trunk))| {
                let model = trunk.model_id.as_deref().or_else(|| {
                    trunk
                        .root_id
                        .as_deref()
                        .and_then(|rid| draft.roots.get(rid))
                        .and_then(|root| root.model_id.as_deref())
                });
                target_model.map_or(true, |target| model == Some(target))
            })
            .map(|(idx, (id, trunk))| (idx, id.to_string(), trunk.clone()))
            .collect();
        for (trunk_index, trunk_id, trunk) in trunk_entries {
            let Some(root) = trunk
                .root_id
                .as_deref()
                .and_then(|rid| draft.roots.get(rid))
            else {
                continue;
            };
            let Some(host_kind) = Some("trunk") else {
                continue;
            };
            let model_id = trunk
                .model_id
                .clone()
                .or_else(|| root.model_id.clone())
                .unwrap_or_default();
            let root_pos = root.pos;
            let mut max_z = root_pos.z;
            let mut candidate_anchors: Vec<KickstandAnchor> = Vec::new();
            for (seg_idx, seg) in trunk.segments.iter().enumerate() {
                let start = if let Some(joint) = seg.bottom_joint.as_ref() {
                    Some(joint.pos)
                } else if seg_idx == 0 {
                    Some(Vec3::new(
                        root_pos.x,
                        root_pos.y,
                        root_pos.z + root.disk_height + root.cone_height,
                    ))
                } else {
                    trunk
                        .segments
                        .get(seg_idx - 1)
                        .and_then(|prev| prev.top_joint.as_ref())
                        .map(|joint| joint.pos)
                };
                let Some(start) = start else {
                    continue;
                };
                let end = seg
                    .top_joint
                    .as_ref()
                    .map(|joint| joint.pos)
                    .or_else(|| {
                        trunk
                            .contact_cone
                            .as_ref()
                            .map(geometry::get_final_socket_position)
                    });
                let Some(end) = end else {
                    continue;
                };
                if end.z > max_z {
                    max_z = end.z;
                }
                for k in 0..5 {
                    let t = 0.9 - 0.2 * k as f64;
                    candidate_anchors.push(KickstandAnchor {
                        segment_id: seg.id.clone(),
                        t,
                        pos: Vec3::new(
                            start.x + (end.x - start.x) * t,
                            start.y + (end.y - start.y) * t,
                            start.z + (end.z - start.z) * t,
                        ),
                        diameter_mm: seg.diameter,
                    });
                }
            }
            if max_z - root_pos.z < MIN_HEIGHT_FOR_MANDATORY_BRACING_MM {
                continue;
            }
            let local_axes = axes_by_trunk
                .get(&trunk_id)
                .cloned()
                .unwrap_or_default();
            let group_id = group_id_by_trunk
                .get(&trunk_id)
                .cloned()
                .unwrap_or_else(|| trunk_id.clone());
            let mut group_axes_state = group_axes_by_group
                .get(&group_id)
                .cloned()
                .unwrap_or_default();
            if has_two_axis_qualified(&group_axes_state) {
                continue;
            }
            let mut remaining_group_need = remaining_by_group
                .get(&group_id)
                .copied()
                .unwrap_or(0);
            if remaining_group_need == 0 || candidate_anchors.is_empty() {
                continue;
            }
            candidate_anchors.sort_by(|a, b| {
                b.pos
                    .z
                    .partial_cmp(&a.pos.z)
                    .unwrap_or(Ordering::Equal)
            });
            let max_braces_to_generate = 2usize.min(remaining_group_need.max(1));
            let mut existing_axis = group_axes_state
                .first()
                .copied()
                .or_else(|| local_axes.first().copied())
                .unwrap_or(0.0);
            let mut generated_axes = group_axes_state.clone();
            let mut used_root_positions: Vec<Vec3> = Vec::new();
            for i in 0..max_braces_to_generate {
                if has_two_axis_qualified(&generated_axes) || remaining_group_need == 0 {
                    break;
                }
                let need_before = additional_axes_needed(&group_axes_state);
                if need_before == 0 {
                    break;
                }
                let angle_offset = if max_braces_to_generate == 2 {
                    if i == 0 {
                        0.0
                    } else {
                        existing_axis + std::f64::consts::FRAC_PI_2
                    }
                } else {
                    existing_axis + std::f64::consts::FRAC_PI_2
                };
                let drop_dist = (min_root_proximity_clearance + 0.25).max(generation_distance);
                let mut selected_build: Option<KickstandBuild> = None;
                let mut selected_root: Option<Vec3> = None;
                let mut selected_dist_sq = f64::INFINITY;
                for (anchor_index, anchor) in candidate_anchors.iter().enumerate() {
                    if selected_build.is_some() {
                        break;
                    }
                    let trunk_dx = anchor.pos.x - root_pos.x;
                    let trunk_dy = anchor.pos.y - root_pos.y;
                    let mut attempt_counter = 0u32;
                    let mut evaluate = |candidate_root_x: f64,
                                        candidate_root_y: f64,
                                        grid_node: Option<(i64, i64)>,
                                        state: &mut Option<KickstandBuild>,
                                        state_root: &mut Option<Vec3>,
                                        best_dist_sq: &mut f64,
                                        attempts: &mut u32| {
                        if let Some((gx, gy)) = grid_node {
                            let key = format!("{model_id}:{gx},{gy}");
                            if occupied_grid_nodes.contains(&key) {
                                return;
                            }
                        }
                        let candidate_axis = (candidate_root_y - root_pos.y)
                            .atan2(candidate_root_x - root_pos.x)
                            .rem_euclid(std::f64::consts::PI);
                        let mut candidate_group = group_axes_state.clone();
                        candidate_group.push(candidate_axis);
                        let need_after = additional_axes_needed(&candidate_group);
                        if need_after >= need_before {
                            return;
                        }
                        let host_dx = candidate_root_x - anchor.pos.x;
                        let host_dy = candidate_root_y - anchor.pos.y;
                        if host_dx * host_dx + host_dy * host_dy <= min_root_proximity_clearance_sq {
                            return;
                        }
                        let host_root_dx = candidate_root_x - root_pos.x;
                        let host_root_dy = candidate_root_y - root_pos.y;
                        let host_dist_sq = host_root_dx * host_root_dx + host_root_dy * host_root_dy;
                        if host_dist_sq <= min_root_proximity_clearance_sq {
                            return;
                        }
                        if state.is_some() && host_dist_sq >= *best_dist_sq {
                            return;
                        }
                        let host_seg_dx = anchor.pos.x - root_pos.x;
                        let host_seg_dy = anchor.pos.y - root_pos.y;
                        let host_seg_len_sq = host_seg_dx * host_seg_dx + host_seg_dy * host_seg_dy;
                        if host_seg_len_sq > 0.000001 {
                            let t = (((candidate_root_x - root_pos.x) * host_seg_dx
                                + (candidate_root_y - root_pos.y) * host_seg_dy)
                                / host_seg_len_sq)
                                .clamp(0.0, 1.0);
                            let nearest_x = root_pos.x + host_seg_dx * t;
                            let nearest_y = root_pos.y + host_seg_dy * t;
                            let shaft_dx = candidate_root_x - nearest_x;
                            let shaft_dy = candidate_root_y - nearest_y;
                            if shaft_dx * shaft_dx + shaft_dy * shaft_dy
                                <= min_root_proximity_clearance_sq
                            {
                                return;
                            }
                        } else {
                            let dx = candidate_root_x - root_pos.x;
                            let dy = candidate_root_y - root_pos.y;
                            if dx * dx + dy * dy <= min_root_proximity_clearance_sq {
                                return;
                            }
                        }
                        if is_root_proximity_blocked(
                            candidate_root_x,
                            candidate_root_y,
                            &occupied_root_positions,
                            min_root_proximity_clearance_sq,
                        ) {
                            return;
                        }
                        if used_root_positions.iter().any(|used| {
                            (used.x - candidate_root_x).abs() < 0.1
                                && (used.y - candidate_root_y).abs() < 0.1
                        }) {
                            return;
                        }
                        let candidate_root_pos = Vec3::new(candidate_root_x, candidate_root_y, 0.0);
                        let top_anchor_pos = Vec3::new(
                            candidate_root_x + trunk_dx,
                            candidate_root_y + trunk_dy,
                            anchor.pos.z,
                        );
                        if !line_passes_mesh_clearance(
                            geom,
                            geom_model_id,
                            top_anchor_pos,
                            anchor.pos,
                            &model_id,
                            anchor.diameter_mm,
                            Some(active_models),
                            &mut kickstand_clearance_cache,
                        ) {
                            return;
                        }
                        let candidate_brace_radius =
                            (anchor.diameter_mm * 0.5).max(0.001) + 1.0;
                        if check_slanted_collision(
                            geom,
                            top_anchor_pos,
                            candidate_root_pos,
                            candidate_brace_radius,
                            model_id == geom_model_id,
                        ) {
                            return;
                        }
                        let attempt_id = *attempts;
                        *attempts += 1;
                        let build = kickstand_build_geometry(
                            &model_id,
                            pass_index,
                            trunk_index,
                            i,
                            anchor_index,
                            attempt_id,
                            candidate_root_pos,
                            anchor,
                            root_diameter,
                            root_disk_height,
                            root_cone_height,
                        );
                        if kickstand_has_shape_error(&build) {
                            return;
                        }
                        if !build_kickstand_passes_clearance(
                            &build,
                            geom,
                            &model_id,
                            geom_model_id,
                            active_models,
                        ) {
                            return;
                        }
                        if state.is_none() || host_dist_sq < *best_dist_sq {
                            *best_dist_sq = host_dist_sq;
                            *state_root = Some(candidate_root_pos);
                            *state = Some(build);
                        }
                    };
                    if is_grid_enabled {
                        let host_gx = snap_grid_index(root_pos.x, spacing);
                        let host_gy = snap_grid_index(root_pos.y, spacing);
                        let k_min = ((min_root_proximity_clearance + 0.05) / spacing)
                            .ceil()
                            .max(1.0) as i64;
                        let k_max = ((max_run / spacing).ceil() as i64).max(k_min);
                        let prefer_x = angle_offset.cos().abs() >= angle_offset.sin().abs();
                        for k in k_min..=k_max {
                            let x_pair = [(host_gx + k, host_gy), (host_gx - k, host_gy)];
                            let y_pair = [(host_gx, host_gy + k), (host_gx, host_gy - k)];
                            let ordered = if prefer_x {
                                [x_pair, y_pair]
                            } else {
                                [y_pair, x_pair]
                            };
                            for pair in ordered {
                                for (gx, gy) in pair {
                                    let world_x = gx as f64 * spacing;
                                    let world_y = gy as f64 * spacing;
                                    let dist = hypot2(world_x - root_pos.x, world_y - root_pos.y);
                                    if dist <= min_root_proximity_clearance
                                        || dist > max_run + 1e-6
                                    {
                                        continue;
                                    }
                                    evaluate(
                                        world_x,
                                        world_y,
                                        Some((gx, gy)),
                                        &mut selected_build,
                                        &mut selected_root,
                                        &mut selected_dist_sq,
                                        &mut attempt_counter,
                                    );
                                }
                                if selected_build.is_some() {
                                    break;
                                }
                            }
                            if selected_build.is_some() {
                                break;
                            }
                        }
                        if selected_build.is_none() {
                            for k in k_min..=k_max {
                                let mut perimeter: Vec<(f64, i64, i64, f64, f64)> = Vec::new();
                                for dx in -k..=k {
                                    for dy in -k..=k {
                                        if dx == 0 || dy == 0 || dx.abs().max(dy.abs()) != k {
                                            continue;
                                        }
                                        let gx = host_gx + dx;
                                        let gy = host_gy + dy;
                                        let world_x = gx as f64 * spacing;
                                        let world_y = gy as f64 * spacing;
                                        let dist = hypot2(world_x - root_pos.x, world_y - root_pos.y);
                                        if dist <= min_root_proximity_clearance
                                            || dist > max_run + 1e-6
                                        {
                                            continue;
                                        }
                                        let slot_angle =
                                            (world_y - root_pos.y).atan2(world_x - root_pos.x);
                                        let align = (slot_angle - angle_offset).cos().abs();
                                        perimeter.push((align, gx, gy, world_x, world_y));
                                    }
                                }
                                perimeter.sort_by(|a, b| {
                                    b.0.partial_cmp(&a.0)
                                        .unwrap_or(Ordering::Equal)
                                        .then_with(|| {
                                            let da = hypot2(a.3 - root_pos.x, a.4 - root_pos.y);
                                            let db = hypot2(b.3 - root_pos.x, b.4 - root_pos.y);
                                            da.partial_cmp(&db).unwrap_or(Ordering::Equal)
                                        })
                                });
                                for (_, gx, gy, world_x, world_y) in perimeter {
                                    evaluate(
                                        world_x,
                                        world_y,
                                        Some((gx, gy)),
                                        &mut selected_build,
                                        &mut selected_root,
                                        &mut selected_dist_sq,
                                        &mut attempt_counter,
                                    );
                                }
                                if selected_build.is_some() {
                                    break;
                                }
                            }
                        }
                        if selected_build.is_none() && group_axes_state.is_empty() {
                            let radial_start = min_root_proximity_clearance + 0.25;
                            let angles = [
                                angle_offset,
                                angle_offset + std::f64::consts::PI,
                                angle_offset + std::f64::consts::FRAC_PI_2,
                                angle_offset + 3.0 * std::f64::consts::FRAC_PI_2,
                                angle_offset + std::f64::consts::FRAC_PI_4,
                                angle_offset + 5.0 * std::f64::consts::FRAC_PI_4,
                                angle_offset + 3.0 * std::f64::consts::FRAC_PI_4,
                                angle_offset + 7.0 * std::f64::consts::FRAC_PI_4,
                            ];
                            let mut current_dist = radial_start;
                            while current_dist <= max_run + 1e-6 {
                                let clamped_dist = current_dist.min(max_run);
                                if clamped_dist <= min_root_proximity_clearance {
                                    current_dist += 1.0;
                                    continue;
                                }
                                for angle in angles {
                                    let top_anchor_x = anchor.pos.x + angle.cos() * clamped_dist;
                                    let top_anchor_y = anchor.pos.y + angle.sin() * clamped_dist;
                                    let candidate_root_x = top_anchor_x - trunk_dx;
                                    let candidate_root_y = top_anchor_y - trunk_dy;
                                    evaluate(
                                        candidate_root_x,
                                        candidate_root_y,
                                        None,
                                        &mut selected_build,
                                        &mut selected_root,
                                        &mut selected_dist_sq,
                                        &mut attempt_counter,
                                    );
                                }
                                if selected_build.is_some() || clamped_dist >= max_run {
                                    break;
                                }
                                current_dist += 1.0;
                            }
                        }
                    } else {
                        let max_attempts = if is_cleanup { 12 } else { 8 };
                        for attempt in 0..max_attempts {
                            let mut angle = angle_offset
                                + if attempt % 2 == 0 {
                                    0.0
                                } else {
                                    std::f64::consts::PI
                                };
                            if is_cleanup {
                                match attempt % 6 {
                                    2 => angle = existing_axis + std::f64::consts::FRAC_PI_2,
                                    3 => angle = existing_axis + 3.0 * std::f64::consts::FRAC_PI_2,
                                    4 => angle = existing_axis,
                                    5 => angle = existing_axis + std::f64::consts::PI,
                                    _ => {}
                                }
                            }
                            let current_dist = drop_dist + (attempt / 2) as f64 * 2.0;
                            if current_dist > max_run {
                                break;
                            }
                            let top_anchor_x = anchor.pos.x + angle.cos() * current_dist;
                            let top_anchor_y = anchor.pos.y + angle.sin() * current_dist;
                            let candidate_root_x = top_anchor_x - trunk_dx;
                            let candidate_root_y = top_anchor_y - trunk_dy;
                            evaluate(
                                candidate_root_x,
                                candidate_root_y,
                                None,
                                &mut selected_build,
                                &mut selected_root,
                                &mut selected_dist_sq,
                                &mut attempt_counter,
                            );
                        }
                    }
                    if selected_build.is_some() && selected_root.is_some() {
                        break;
                    }
                }
                if let (Some(build), Some(root_sel)) = (selected_build, selected_root) {
                    let actual_angle = (root_sel.y - root_pos.y)
                        .atan2(root_sel.x - root_pos.x)
                        .rem_euclid(std::f64::consts::PI);
                    let mut candidate_group = group_axes_state.clone();
                    candidate_group.push(actual_angle);
                    let need_after = additional_axes_needed(&candidate_group);
                    if need_after >= need_before {
                        continue;
                    }
                    generated.push(build);
                    if is_grid_enabled {
                        let gx = snap_grid_index(root_sel.x, spacing);
                        let gy = snap_grid_index(root_sel.y, spacing);
                        occupied_grid_nodes.insert(format!("{model_id}:{gx},{gy}"));
                    }
                    occupied_root_positions.push(root_sel);
                    generated_axes.push(actual_angle);
                    group_axes_state.push(actual_angle);
                    remaining_group_need = need_after;
                    remaining_by_group.insert(group_id.clone(), remaining_group_need);
                    if i == 0 {
                        existing_axis = actual_angle;
                    }
                    used_root_positions.push(root_sel);
                }
            }
        }
    }
    generated
}

#[derive(Clone)]
struct VoronoiNode {
    support_id: String,
    model_id: String,
    point: (f64, f64),
    debug_point: (f64, f64),
    order: usize,
}

fn hash_string_fnv(input: &str) -> u32 {
    let mut hash: u32 = 2166136261;
    for ch in input.encode_utf16() {
        hash ^= ch as u32;
        hash = hash.wrapping_mul(16777619);
    }
    hash
}

fn pseudo_random_01(a: i64, b: i64, seed: u32) -> f64 {
    let n = ((a as f64) * 12.9898 + (b as f64) * 78.233 + (seed as f64) * 0.0001)
        .sin()
        * 43758.5453123;
    n - n.floor()
}

fn compare_voronoi_ids(
    a: &str,
    b: &str,
    node_by_id: &HashMap<String, VoronoiNode>,
) -> Ordering {
    if a == b {
        return Ordering::Equal;
    }
    if let (Some(na), Some(nb)) = (node_by_id.get(a), node_by_id.get(b)) {
        if na.point.0 != nb.point.0 {
            return if na.point.0 < nb.point.0 { Ordering::Less } else { Ordering::Greater };
        }
        if na.point.1 != nb.point.1 {
            return if na.point.1 < nb.point.1 { Ordering::Less } else { Ordering::Greater };
        }
        if na.debug_point.0 != nb.debug_point.0 {
            return if na.debug_point.0 < nb.debug_point.0 { Ordering::Less } else { Ordering::Greater };
        }
        if na.debug_point.1 != nb.debug_point.1 {
            return if na.debug_point.1 < nb.debug_point.1 { Ordering::Less } else { Ordering::Greater };
        }
        if na.order != nb.order {
            return na.order.cmp(&nb.order);
        }
    }
    a.cmp(b)
}

fn voronoi_bucket_key(ix: i64, iy: i64) -> (i64, i64) {
    (ix, iy)
}

fn build_voronoi_adjacency(
    nodes: &[VoronoiNode],
    max_neighbor_distance_mm: f64,
    node_by_id: &HashMap<String, VoronoiNode>,
) -> HashMap<String, Vec<String>> {
    let mut adjacency: HashMap<String, HashSet<String>> = nodes
        .iter()
        .map(|node| (node.support_id.clone(), HashSet::new()))
        .collect();
    if nodes.is_empty() {
        return HashMap::new();
    }
    let safe_max = if max_neighbor_distance_mm.is_finite() {
        max_neighbor_distance_mm.max(0.1)
    } else {
        0.1
    };
    let cell = safe_max;
    let mut buckets: HashMap<(i64, i64), Vec<usize>> = HashMap::new();
    for (index, node) in nodes.iter().enumerate() {
        let ix = (node.point.0 / cell).floor() as i64;
        let iy = (node.point.1 / cell).floor() as i64;
        buckets.entry((ix, iy)).or_default().push(index);
    }
    let max_dist_sq = safe_max * safe_max;
    for (index, node) in nodes.iter().enumerate() {
        let ix = (node.point.0 / cell).floor() as i64;
        let iy = (node.point.1 / cell).floor() as i64;
        for ox in -1..=1 {
            for oy in -1..=1 {
                if let Some(bucket) = buckets.get(&(ix + ox, iy + oy)) {
                    for &other_index in bucket {
                        if other_index == index {
                            continue;
                        }
                        let other = &nodes[other_index];
                        let dx = node.point.0 - other.point.0;
                        let dy = node.point.1 - other.point.1;
                        if dx * dx + dy * dy > max_dist_sq + EPS {
                            continue;
                        }
                        adjacency
                            .get_mut(&node.support_id)
                            .unwrap()
                            .insert(other.support_id.clone());
                        adjacency
                            .get_mut(&other.support_id)
                            .unwrap()
                            .insert(node.support_id.clone());
                    }
                }
            }
        }
    }
    let mut normalized: HashMap<String, Vec<String>> = HashMap::new();
    for (id, neighbors) in adjacency {
        let mut list: Vec<String> = neighbors.into_iter().collect();
        list.sort_by(|a, b| compare_voronoi_ids(a, b, node_by_id));
        normalized.insert(id, list);
    }
    normalized
}

fn partition_supports_with_voronoi(
    nodes: &[VoronoiNode],
    seed_spacing_mm: f64,
    seed_jitter_mm: f64,
    max_neighbor_distance_mm: f64,
) -> Vec<Vec<String>> {
    if nodes.is_empty() {
        return Vec::new();
    }
    let mut by_model: Vec<(String, Vec<VoronoiNode>)> = Vec::new();
    for node in nodes {
        if let Some((_, list)) = by_model.iter_mut().find(|(model, _)| model == &node.model_id) {
            list.push(node.clone());
        } else {
            by_model.push((node.model_id.clone(), vec![node.clone()]));
        }
    }
    let mut groups: Vec<Vec<String>> = Vec::new();
    for (_, model_nodes) in by_model {
        let node_by_id: HashMap<String, VoronoiNode> = model_nodes
            .iter()
            .map(|node| (node.support_id.clone(), node.clone()))
            .collect();
        let adjacency = build_voronoi_adjacency(
            &model_nodes,
            max_neighbor_distance_mm,
            &node_by_id,
        );
        // Connected islands
        let mut visited: HashSet<String> = HashSet::new();
        let mut islands: Vec<Vec<String>> = Vec::new();
        for node in &model_nodes {
            if visited.contains(&node.support_id) {
                continue;
            }
            let mut island = Vec::new();
            let mut queue = vec![node.support_id.clone()];
            visited.insert(node.support_id.clone());
            let mut cursor = 0;
            while cursor < queue.len() {
                let current = queue[cursor].clone();
                cursor += 1;
                island.push(current.clone());
                if let Some(neighbors) = adjacency.get(&current) {
                    for neighbor in neighbors {
                        if visited.insert(neighbor.clone()) {
                            queue.push(neighbor.clone());
                        }
                    }
                }
            }
            islands.push(island);
        }
        // Seeds
        let mut seeds: HashSet<String> = HashSet::new();
        let mut min_x = model_nodes[0].point.0;
        let mut max_x = min_x;
        let mut min_y = model_nodes[0].point.1;
        let mut max_y = min_y;
        for node in &model_nodes {
            min_x = min_x.min(node.point.0);
            max_x = max_x.max(node.point.0);
            min_y = min_y.min(node.point.1);
            max_y = max_y.max(node.point.1);
        }
        let spacing = seed_spacing_mm.max(0.25);
        let jitter = clamp_js(seed_jitter_mm, 0.0, spacing * 0.49);
        let snap_radius = (spacing * 0.75).max(0.25);
        let mut spatial_buckets: HashMap<(i64, i64), Vec<usize>> = HashMap::new();
        for (index, node) in model_nodes.iter().enumerate() {
            let ix = (node.point.0 / snap_radius).floor() as i64;
            let iy = (node.point.1 / snap_radius).floor() as i64;
            spatial_buckets.entry((ix, iy)).or_default().push(index);
        }
        let model_seed = hash_string_fnv(&model_nodes[0].model_id);
        let snap_has = |target_x: f64,
                        target_y: f64,
                        spatial: &HashMap<(i64, i64), Vec<usize>>|
         -> Option<String> {
            let max_dist_sq = snap_radius * snap_radius;
            let ix = (target_x / snap_radius).floor() as i64;
            let iy = (target_y / snap_radius).floor() as i64;
            let bucket_radius = ((snap_radius / snap_radius).ceil() as i64).max(1);
            let mut best: Option<(&VoronoiNode, f64)> = None;
            for ox in -bucket_radius..=bucket_radius {
                for oy in -bucket_radius..=bucket_radius {
                    if let Some(bucket) = spatial.get(&(ix + ox, iy + oy)) {
                        for &idx in bucket {
                            let node = &model_nodes[idx];
                            let dx = target_x - node.point.0;
                            let dy = target_y - node.point.1;
                            let dist_sq = dx * dx + dy * dy;
                            if dist_sq > max_dist_sq + EPS {
                                continue;
                            }
                            if best.as_ref().is_none_or(|(_, best_d)| dist_sq < *best_d) {
                                best = Some((node, dist_sq));
                            }
                        }
                    }
                }
            }
            best.map(|(node, _)| node.support_id.clone())
        };
        let mut gx = min_x;
        let mut ix = 0i64;
        while gx <= max_x + EPS {
            let mut gy = min_y;
            let mut iy = 0i64;
            while gy <= max_y + EPS {
                let jx = (pseudo_random_01(ix, iy, model_seed) * 2.0 - 1.0) * jitter;
                let jy = (pseudo_random_01(ix, iy, model_seed.wrapping_add(7919)) * 2.0 - 1.0)
                    * jitter;
                if let Some(snapped) = snap_has(gx + jx, gy + jy, &spatial_buckets) {
                    seeds.insert(snapped);
                }
                gy += spacing;
                iy += 1;
            }
            gx += spacing;
            ix += 1;
        }
        for island in &islands {
            if island.iter().any(|id| seeds.contains(id)) {
                continue;
            }
            let mut cx = 0.0;
            let mut cy = 0.0;
            let mut count = 0usize;
            let mut island_nodes: Vec<&VoronoiNode> = Vec::new();
            for id in island {
                if let Some(node) = node_by_id.get(id) {
                    island_nodes.push(node);
                    cx += node.point.0;
                    cy += node.point.1;
                    count += 1;
                }
            }
            if count == 0 {
                continue;
            }
            cx /= count as f64;
            cy /= count as f64;
            let mut best: Option<(&VoronoiNode, f64)> = None;
            for node in island_nodes {
                let dx = cx - node.point.0;
                let dy = cy - node.point.1;
                let dist_sq = dx * dx + dy * dy;
                if best.as_ref().is_none_or(|(_, d)| dist_sq < *d) {
                    best = Some((node, dist_sq));
                }
            }
            if let Some((node, _)) = best {
                seeds.insert(node.support_id.clone());
            }
        }
        for island in &islands {
            if !island.is_empty() && !island.iter().any(|id| seeds.contains(id)) {
                seeds.insert(island[0].clone());
            }
        }
        if seeds.is_empty() {
            seeds.insert(model_nodes[0].support_id.clone());
        }
        let mut sorted_seeds: Vec<String> = seeds.into_iter().collect();
        sorted_seeds.sort_by(|a, b| compare_voronoi_ids(a, b, &node_by_id));
        let mut claimed: HashMap<String, String> = HashMap::new();
        let mut queue: std::collections::VecDeque<(String, String)> =
            std::collections::VecDeque::new();
        for center in &sorted_seeds {
            claimed.insert(center.clone(), center.clone());
            queue.push_back((center.clone(), center.clone()));
        }
        while let Some((support_id, center_id)) = queue.pop_front() {
            if let Some(neighbors) = adjacency.get(&support_id) {
                for neighbor in neighbors {
                    if claimed.contains_key(neighbor) {
                        continue;
                    }
                    claimed.insert(neighbor.clone(), center_id.clone());
                    queue.push_back((neighbor.clone(), center_id.clone()));
                }
            }
        }
        if claimed.len() < model_nodes.len() {
            let mut stranded: Vec<String> = model_nodes
                .iter()
                .filter(|node| !claimed.contains_key(&node.support_id))
                .map(|node| node.support_id.clone())
                .collect();
            stranded.sort_by(|a, b| compare_voronoi_ids(a, b, &node_by_id));
            let mut progress = true;
            while progress && !stranded.is_empty() {
                progress = false;
                let snapshot = stranded.clone();
                for support_id in snapshot {
                    let mut attached: Option<String> = None;
                    if let Some(neighbors) = adjacency.get(&support_id) {
                        for neighbor in neighbors {
                            if let Some(center) = claimed.get(neighbor) {
                                attached = Some(center.clone());
                                break;
                            }
                        }
                    }
                    if let Some(center) = attached {
                        claimed.insert(support_id.clone(), center);
                        stranded.retain(|id| id != &support_id);
                        progress = true;
                    }
                }
            }
            for support_id in stranded {
                claimed.insert(support_id.clone(), support_id);
            }
        }
        let mut groups_by_center: HashMap<String, Vec<String>> = HashMap::new();
        for node in &model_nodes {
            if let Some(center) = claimed.get(&node.support_id) {
                groups_by_center
                    .entry(center.clone())
                    .or_default()
                    .push(node.support_id.clone());
            }
        }
        let mut centers: Vec<String> = groups_by_center.keys().cloned().collect();
        centers.sort_by(|a, b| compare_voronoi_ids(a, b, &node_by_id));
        for center in centers {
            if let Some(group) = groups_by_center.get_mut(&center) {
                group.sort_by(|a, b| compare_voronoi_ids(a, b, &node_by_id));
                groups.push(group.clone());
            }
        }
    }
    groups
}

fn dry_run_pair_has_valid_tier(
    a: &SupportSample,
    b: &SupportSample,
    settings: &AutoBracingSettingsDto,
    ladder_filter: LadderFilter,
    geom: &PreparedGeometry,
    geom_model_id: &str,
    active_models: &HashSet<String>,
) -> bool {
    let overlap_low = a.bottom_reference_z.max(b.bottom_reference_z);
    let overlap_high = a.top_reference_z.min(b.top_reference_z) - BRACE_CANOPY_KEEP_OUT_MM;
    if overlap_high <= overlap_low + 0.1 {
        return false;
    }
    let interval = settings.pattern_interval_mm.max(EPS);
    let start_z = if ladder_filter.is_zig_zag {
        settings.initial_distance_mm.max(overlap_low)
    } else {
        settings.initial_distance_mm
            + ((overlap_low - EPS - settings.initial_distance_mm) / interval)
                .ceil()
                .max(0.0)
                * interval
    };
    for c in 0..6 {
        let z = start_z + c as f64 * interval;
        if z >= overlap_high - 0.1 {
            break;
        }
        let Some(low_anchor) = resolve_anchor_at_z(a, z) else {
            continue;
        };
        if brace_at_z_within_canopy(a, low_anchor.pos.z) {
            continue;
        }
        let Some(ref_high) = resolve_anchor_at_z(b, z) else {
            continue;
        };
        let h_dist = hypot2(
            ref_high.pos.x - low_anchor.pos.x,
            ref_high.pos.y - low_anchor.pos.y,
        );
        let rise = AUTO_BRACE_MIN_ZIGZAG_RISE_MM.max(h_dist);
        if z + rise >= overlap_high + EPS {
            continue;
        }
        let Some(high_anchor) = resolve_anchor_at_z(b, z + rise) else {
            continue;
        };
        if brace_at_z_within_canopy(b, high_anchor.pos.z) {
            continue;
        }
        let dx = high_anchor.pos.x - low_anchor.pos.x;
        let dy = high_anchor.pos.y - low_anchor.pos.y;
        let dz = high_anchor.pos.z - low_anchor.pos.z;
        let h_span = hypot2(dx, dy);
        let span3d = hypot3(dx, dy, dz);
        if h_span > settings.max_brace_length_mm + EPS
            || span3d > settings.max_brace_length_mm * std::f64::consts::SQRT_2 + 0.5
        {
            continue;
        }
        if line_passes_mesh_clearance_uncached(
            geom,
            geom_model_id,
            low_anchor.pos,
            high_anchor.pos,
            &a.model_id,
            settings.brace_diameter_mm,
            Some(active_models),
        ) {
            return true;
        }
    }
    false
}

fn brace_anchor_for_existing(
    draft: &NativeDraft,
    segment_owner_model: &HashMap<String, String>,
) -> HashMap<String, String> {
    let mut owner = segment_owner_model.clone();
    for (id, root) in draft.roots.iter() {
        owner.entry(id.to_string()).or_insert_with(|| {
            root.model_id.clone().unwrap_or_default()
        });
    }
    owner
}

fn build_auto_maps_diff(
    draft: &NativeDraft,
    target_roots: &OrderedMap<RootEntity>,
    target_knots: &OrderedMap<KnotEntity>,
    target_braces: &OrderedMap<BraceEntity>,
    target_kickstands: &OrderedMap<KickstandEntity>,
) -> Vec<DeltaOpDto> {
    let mut ops = Vec::new();
    for (id, _) in draft.roots.iter() {
        if !target_roots.contains_key(id) {
            ops.push(DeltaOpDto::remove_primitive("roots", id));
        }
    }
    for (id, _) in draft.knots.iter() {
        if !target_knots.contains_key(id) {
            ops.push(DeltaOpDto::remove_primitive("knots", id));
        }
    }
    for (id, _) in draft.braces.iter() {
        if !target_braces.contains_key(id) {
            ops.push(DeltaOpDto::remove_entity("braces", id));
        }
    }
    for (id, _) in draft.kickstands.iter() {
        if !target_kickstands.contains_key(id) {
            ops.push(DeltaOpDto::remove_entity("kickstands", id));
        }
    }
    for (id, root) in target_roots.iter() {
        match draft.roots.get(id) {
            None => ops.push(DeltaOpDto {
                kind: "addPrimitive".into(),
                collection_key: Some("roots".into()),
                id: id.to_string(),
                type_id: None,
                entity: Some(serde_json::to_value(root).expect("root serializes")),
                settings_override: None,
            }),
            Some(existing) if existing != root => {
                ops.push(DeltaOpDto {
                    kind: "replacePrimitive".into(),
                    collection_key: Some("roots".into()),
                    id: id.to_string(),
                    type_id: None,
                    entity: Some(serde_json::to_value(root).expect("root serializes")),
                    settings_override: None,
                });
            }
            _ => {}
        }
    }
    for (id, knot) in target_knots.iter() {
        match draft.knots.get(id) {
            None => ops.push(DeltaOpDto {
                kind: "addPrimitive".into(),
                collection_key: Some("knots".into()),
                id: id.to_string(),
                type_id: None,
                entity: Some(serde_json::to_value(knot).expect("knot serializes")),
                settings_override: None,
            }),
            Some(existing) if existing != knot => {
                ops.push(DeltaOpDto {
                    kind: "replacePrimitive".into(),
                    collection_key: Some("knots".into()),
                    id: id.to_string(),
                    type_id: None,
                    entity: Some(serde_json::to_value(knot).expect("knot serializes")),
                    settings_override: None,
                });
            }
            _ => {}
        }
    }
    for (id, brace) in target_braces.iter() {
        match draft.braces.get(id) {
            None => ops.push(DeltaOpDto {
                kind: "addEntity".into(),
                collection_key: Some("braces".into()),
                id: id.to_string(),
                type_id: Some("brace".into()),
                entity: Some(serde_json::to_value(brace).expect("brace serializes")),
                settings_override: None,
            }),
            Some(existing) if existing != brace => {
                ops.push(DeltaOpDto {
                    kind: "replaceEntity".into(),
                    collection_key: Some("braces".into()),
                    id: id.to_string(),
                    type_id: Some("brace".into()),
                    entity: Some(serde_json::to_value(brace).expect("brace serializes")),
                    settings_override: None,
                });
            }
            _ => {}
        }
    }
    for (id, kickstand) in target_kickstands.iter() {
        match draft.kickstands.get(id) {
            None => ops.push(DeltaOpDto {
                kind: "addEntity".into(),
                collection_key: Some("kickstands".into()),
                id: id.to_string(),
                type_id: Some("kickstand".into()),
                entity: Some(serde_json::to_value(kickstand).expect("kickstand serializes")),
                settings_override: None,
            }),
            Some(existing) if existing != kickstand => {
                ops.push(DeltaOpDto {
                    kind: "replaceEntity".into(),
                    collection_key: Some("kickstands".into()),
                    id: id.to_string(),
                    type_id: Some("kickstand".into()),
                    entity: Some(serde_json::to_value(kickstand).expect("kickstand serializes")),
                    settings_override: None,
                });
            }
            _ => {}
        }
    }
    ops
}

fn apply_auto_diff_to_draft(
    draft: &mut NativeDraft,
    target_roots: &OrderedMap<RootEntity>,
    target_knots: &OrderedMap<KnotEntity>,
    target_braces: &OrderedMap<BraceEntity>,
    target_kickstands: &OrderedMap<KickstandEntity>,
) {
    let remove_roots: Vec<String> = draft
        .roots
        .keys()
        .filter(|id| !target_roots.contains_key(id))
        .map(str::to_string)
        .collect();
    for id in remove_roots {
        draft.remove_root_raw(&id);
    }
    let remove_knots: Vec<String> = draft
        .knots
        .keys()
        .filter(|id| !target_knots.contains_key(id))
        .map(str::to_string)
        .collect();
    for id in remove_knots {
        draft.remove_knot_raw(&id);
    }
    let remove_braces: Vec<String> = draft
        .braces
        .keys()
        .filter(|id| !target_braces.contains_key(id))
        .map(str::to_string)
        .collect();
    for id in remove_braces {
        draft.remove_brace_raw(&id);
    }
    let remove_kickstands: Vec<String> = draft
        .kickstands
        .keys()
        .filter(|id| !target_kickstands.contains_key(id))
        .map(str::to_string)
        .collect();
    for id in remove_kickstands {
        draft.remove_kickstand_raw(&id);
    }
    for root in target_roots.values() {
        draft.insert_root_raw(root.clone());
    }
    for knot in target_knots.values() {
        draft.insert_knot_raw(knot.clone());
    }
    for brace in target_braces.values() {
        draft.insert_brace_raw(brace.clone());
    }
    for kickstand in target_kickstands.values() {
        draft.insert_kickstand_raw(kickstand.clone());
    }
}

pub(crate) struct AutoBraceSnapshotOutcome {
    pub generated_brace_count: u32,
    pub removed_brace_count: u32,
    pub skipped_support_count: usize,
    pub changed: bool,
    pub status: &'static str,
    pub delta: DraftDeltaDto,
}

pub(crate) fn run_build_auto_braced_snapshot(
    session: &mut Session,
    settings: &AutoBracingSettingsDto,
    options: &AutoBracingOptionsDto,
    geom: &PreparedGeometry,
) -> AutoBraceSnapshotOutcome {
    let target_model = options.model_id.as_deref();
    let geom_model_id = session.model_id.clone();
    let grid = options.grid.as_ref();
    let mut active_models: HashSet<String> = HashSet::new();
    for root in session.draft.roots.values() {
        if let Some(model) = root.model_id.as_deref() {
            active_models.insert(model.to_string());
        }
    }
    let mut segment_owner_model: HashMap<String, String> = HashMap::new();
    let mut add_host_models = |hosts: &OrderedMap<HostEntity>| {
        for host in hosts.values() {
            let model = host.model_id.clone().or_else(|| {
                host.root_id
                    .as_deref()
                    .and_then(|rid| session.draft.roots.get(rid))
                    .and_then(|root| root.model_id.clone())
            });
            if let Some(model) = model {
                active_models.insert(model.clone());
                for seg in &host.segments {
                    segment_owner_model.insert(seg.id.clone(), model.clone());
                }
            }
        }
    };
    add_host_models(&session.draft.trunks);
    add_host_models(&session.draft.branches);
    add_host_models(&session.draft.sticks);
    add_host_models(&session.draft.twigs);
    if let Some(model) = target_model {
        active_models.insert(model.to_string());
    }

    let all_samples = build_support_samples(&session.draft, options.brace_max_z);
    let trunk_samples: Vec<SupportSample> = all_samples
        .into_iter()
        .filter(|sample| {
            is_auto_braceable_shaft_kind(&sample.support_kind)
                && target_model.map_or(true, |model| sample.model_id == model)
        })
        .collect();
    let trunk_by_id: HashMap<String, SupportSample> = trunk_samples
        .iter()
        .map(|sample| (sample.support_id.clone(), sample.clone()))
        .collect();

    let has_mandatory_tall_support = trunk_samples.iter().any(|sample| {
        let root_z = if sample.support_kind == "trunk" {
            session
                .draft
                .trunks
                .get(&sample.support_id)
                .and_then(|host| host.root_id.as_deref())
                .and_then(|rid| session.draft.roots.get(rid))
                .map(|root| root.pos.z)
        } else {
            None
        };
        let base_z = root_z.map_or(sample.bottom_reference_z, |z| z.min(sample.bottom_reference_z));
        sample.top_reference_z - base_z >= MIN_HEIGHT_FOR_MANDATORY_BRACING_MM
    });
    let kickstand_model = |kickstand: &KickstandEntity| -> Option<String> {
        kickstand.model_id.clone().or_else(|| {
            kickstand
                .root_id
                .as_deref()
                .and_then(|rid| session.draft.roots.get(rid))
                .and_then(|root| root.model_id.clone())
        })
    };
    let has_in_scope_existing_stabiliser = session.draft.kickstands.values().any(|kickstand| {
        let model = kickstand_model(kickstand);
        let in_scope = target_model.map_or(true, |target| model.as_deref() == Some(target));
        if !in_scope {
            return false;
        }
        kickstand.generated_by.as_deref() != Some("autoBracing")
            || settings.remove_existing_bracing
    });
    let has_removable_auto_brace = settings.remove_existing_bracing
        && session.draft.braces.values().any(|brace| {
            let in_scope = target_model.map_or(true, |target| brace.model_id.as_deref() == Some(target));
            in_scope && brace.generated_by.as_deref() == Some("autoBracing")
        });
    let has_removable_auto_bracing = has_removable_auto_brace || has_in_scope_existing_stabiliser;

    if trunk_samples.is_empty()
        || (trunk_samples.len() < AUTO_BRACE_MIN_GROUP_SIZE
            && !has_mandatory_tall_support
            && !has_removable_auto_bracing)
    {
        let delta_version = session.version;
        return AutoBraceSnapshotOutcome {
            generated_brace_count: 0,
            removed_brace_count: 0,
            skipped_support_count: trunk_samples.len(),
            changed: false,
            status: "no-eligible-supports",
            delta: DraftDeltaDto {
                version: delta_version,
                ops: Vec::new(),
            },
        };
    }

    // Build the stabiliser state, optionally dropping auto-generated kickstands.
    let mut removed_stabiliser_root_ids: HashSet<String> = HashSet::new();
    let mut removed_stabiliser_knot_ids: HashSet<String> = HashSet::new();
    let mut removed_auto_generated_count = 0u32;
    let mut stabiliser_kickstands: OrderedMap<KickstandEntity> = OrderedMap::new();
    let mut stabiliser_roots: HashMap<String, RootEntity> = HashMap::new();
    let mut stabiliser_knots: HashMap<String, KnotEntity> = HashMap::new();
    for (id, kickstand) in session.draft.kickstands.iter() {
        let model = kickstand_model(kickstand);
        let in_scope = target_model.map_or(true, |target| model.as_deref() == Some(target));
        if in_scope
            && kickstand.generated_by.as_deref() == Some("autoBracing")
            && settings.remove_existing_bracing
        {
            removed_auto_generated_count += 1;
            if let Some(root_id) = kickstand.root_id.as_deref() {
                removed_stabiliser_root_ids.insert(root_id.to_string());
            }
            if let Some(knot_id) = kickstand.host_knot_id.as_deref() {
                removed_stabiliser_knot_ids.insert(knot_id.to_string());
            }
            continue;
        }
        stabiliser_kickstands.insert(id.to_string(), kickstand.clone());
        if let Some(root_id) = kickstand.root_id.as_deref() {
            if let Some(root) = session.draft.roots.get(root_id) {
                stabiliser_roots.insert(root_id.to_string(), root.clone());
            }
        }
        if let Some(knot_id) = kickstand.host_knot_id.as_deref() {
            if let Some(knot) = session.draft.knots.get(knot_id) {
                stabiliser_knots.insert(knot_id.to_string(), knot.clone());
            }
        }
    }
    // If nothing was removed, retain all kickstands even if an entity had no model.
    if removed_auto_generated_count == 0 {
        stabiliser_kickstands = session.draft.kickstands.clone();
        stabiliser_roots.clear();
        stabiliser_knots.clear();
        for kickstand in stabiliser_kickstands.values() {
            if let Some(root_id) = kickstand.root_id.as_deref() {
                if let Some(root) = session.draft.roots.get(root_id) {
                    stabiliser_roots.insert(root_id.to_string(), root.clone());
                }
            }
            if let Some(knot_id) = kickstand.host_knot_id.as_deref() {
                if let Some(knot) = session.draft.knots.get(knot_id) {
                    stabiliser_knots.insert(knot_id.to_string(), knot.clone());
                }
            }
        }
    }

    let mut candidate_drop_knots: HashSet<String> = removed_stabiliser_knot_ids.clone();
    let mut kept_braces: OrderedMap<BraceEntity> = OrderedMap::new();
    let mut existing_brace_keys: HashSet<String> = HashSet::new();
    let mut removed_brace_count = 0u32;
    for (id, brace) in session.draft.braces.iter() {
        let in_scope = target_model.map_or(true, |target| brace.model_id.as_deref() == Some(target));
        let is_ours = brace.generated_by.as_deref() == Some("autoBracing");
        if in_scope && is_ours && settings.remove_existing_bracing {
            removed_brace_count += 1;
            candidate_drop_knots.insert(brace.start_knot_id.clone());
            candidate_drop_knots.insert(brace.end_knot_id.clone());
            continue;
        }
        kept_braces.insert(id.to_string(), brace.clone());
        if let (Some(k1), Some(k2)) = (
            session.draft.knots.get(&brace.start_knot_id),
            session.draft.knots.get(&brace.end_knot_id),
        ) {
            existing_brace_keys.insert(brace_dedupe_key(
                &k1.parent_shaft_id,
                &k2.parent_shaft_id,
                k1.pos.z,
                k2.pos.z,
            ));
        }
    }

    let mut preserved_knot_ids: HashSet<String> = HashSet::new();
    for brace in kept_braces.values() {
        preserved_knot_ids.insert(brace.start_knot_id.clone());
        preserved_knot_ids.insert(brace.end_knot_id.clone());
    }
    for kickstand in stabiliser_kickstands.values() {
        if let Some(knot_id) = kickstand.host_knot_id.as_deref() {
            preserved_knot_ids.insert(knot_id.to_string());
        }
    }
    for branch in session.draft.branches.values() {
        if let Some(knot_id) = branch.parent_knot_id.as_deref() {
            preserved_knot_ids.insert(knot_id.to_string());
        }
    }
    for leaf in session.draft.leaves.values() {
        preserved_knot_ids.insert(leaf.parent_knot_id.clone());
    }
    for host in session.draft.sticks.values().chain(session.draft.twigs.values()) {
        if let Some(knot_id) = host.parent_knot_id.as_deref() {
            preserved_knot_ids.insert(knot_id.to_string());
        }
    }
    let mut next_knots: OrderedMap<KnotEntity> = OrderedMap::new();
    for (id, knot) in session.draft.knots.iter() {
        let model = segment_owner_model.get(&knot.parent_shaft_id).cloned();
        let other_model = target_model.is_some_and(|target| {
            model.as_deref().is_some_and(|m| m != target)
        });
        if other_model || !candidate_drop_knots.contains(id) || preserved_knot_ids.contains(id) {
            next_knots.insert(id.to_string(), knot.clone());
        }
    }

    let mut brace_ids = UniqueIdFactory::new(
        "auto-brace",
        kept_braces.keys().map(str::to_string).collect::<Vec<_>>(),
    );
    let mut knot_ids = UniqueIdFactory::new(
        "auto-brace-knot",
        next_knots.keys().map(str::to_string).collect::<Vec<_>>(),
    );
    let mut by_rung: HashMap<String, KnotEntity> = HashMap::new();
    for knot in next_knots.values() {
        let key = format!(
            "{}:{}",
            knot.parent_shaft_id,
            js_round(knot.pos.z / BRACE_RUNG_MM)
        );
        by_rung.insert(key, knot.clone());
    }

    let ladder_filter = LadderFilter {
        initial_distance_mm: settings.initial_distance_mm,
        pattern_interval_mm: settings.pattern_interval_mm,
        is_zig_zag: settings.initial_pattern == "zigZag" || settings.repeating_pattern == "zigZag",
    };
    let mut model_trunks: HashMap<String, Vec<SupportSample>> = HashMap::new();
    for sample in &trunk_samples {
        model_trunks
            .entry(sample.model_id.clone())
            .or_default()
            .push(sample.clone());
    }
    let mut model_pairs: HashMap<String, Vec<EdgeRef>> = HashMap::new();
    for (model, samples) in &model_trunks {
        let dry = |a: &SupportSample, b: &SupportSample| {
            dry_run_pair_has_valid_tier(
                a,
                b,
                settings,
                ladder_filter,
                geom,
                &geom_model_id,
                &active_models,
            )
        };
        let pairs = build_group_pairs(
            samples,
            settings.max_brace_length_mm,
            grid,
            auto_bracing_min_pair_span(settings),
            Some(ladder_filter),
            Some(&dry),
        );
        model_pairs.insert(model.clone(), pairs);
    }

    // Generate lateral stabilisers when tall trunks lack two-axis bracing.
    let existing_edges: Vec<EdgeRef> = model_pairs
        .values()
        .flat_map(|pairs| pairs.iter().cloned())
        .collect();
    let mut generated_stabilisers = generate_required_kickstands(
        &session.draft,
        &stabiliser_kickstands,
        &stabiliser_roots,
        &stabiliser_knots,
        settings,
        &existing_edges,
        grid,
        geom,
        &geom_model_id,
        &active_models,
        target_model,
        (
            options
                .root_diameter_mm
                .unwrap_or(session.settings.roots_diameter_mm),
            options
                .root_disk_height_mm
                .unwrap_or(session.settings.roots_disk_height_mm),
            options
                .root_cone_height_mm
                .unwrap_or(session.settings.roots_cone_height_mm),
        ),
    );
    let generated_stabiliser_count = generated_stabilisers.len() as u32;
    let mut generated_stabiliser_ids: HashSet<String> = HashSet::new();
    if !generated_stabilisers.is_empty() {
        let mut occupied_support_ids: HashSet<String> = stabiliser_kickstands
            .keys()
            .map(str::to_string)
            .collect();
        let mut occupied_root_ids: HashSet<String> = stabiliser_roots.keys().cloned().collect();
        let mut occupied_knot_ids: HashSet<String> = stabiliser_knots.keys().cloned().collect();
        let mut occupied_segment_ids: HashSet<String> = HashSet::new();
        let mut occupied_joint_ids: HashSet<String> = HashSet::new();
        let record_segments = |segments: &[super::protocol::SegmentEntity],
                               segments_set: &mut HashSet<String>,
                               joints_set: &mut HashSet<String>| {
            for seg in segments {
                segments_set.insert(seg.id.clone());
                if let Some(joint) = seg.bottom_joint.as_ref() {
                    joints_set.insert(joint.id.clone());
                }
                if let Some(joint) = seg.top_joint.as_ref() {
                    joints_set.insert(joint.id.clone());
                }
            }
        };
        for root_id in session.draft.roots.keys() {
            if !removed_stabiliser_root_ids.contains(root_id) {
                occupied_root_ids.insert(root_id.to_string());
            }
        }
        for knot_id in session.draft.knots.keys() {
            if !removed_stabiliser_knot_ids.contains(knot_id) {
                occupied_knot_ids.insert(knot_id.to_string());
            }
        }
        for ks in stabiliser_kickstands.values() {
            record_segments(&ks.segments, &mut occupied_segment_ids, &mut occupied_joint_ids);
        }
        for host in session
            .draft
            .trunks
            .values()
            .chain(session.draft.branches.values())
            .chain(session.draft.sticks.values())
            .chain(session.draft.twigs.values())
        {
            occupied_support_ids.insert(host.id.clone());
            record_segments(&host.segments, &mut occupied_segment_ids, &mut occupied_joint_ids);
        }
        let has_collision = |build: &KickstandBuild,
                             support_ids: &HashSet<String>,
                             root_ids: &HashSet<String>,
                             knot_ids: &HashSet<String>,
                             segment_ids: &HashSet<String>,
                             joint_ids: &HashSet<String>| -> bool {
            if support_ids.contains(&build.kickstand.id)
                || root_ids.contains(&build.root.id)
                || knot_ids.contains(&build.host_knot.id)
            {
                return true;
            }
            build.kickstand.segments.iter().any(|seg| {
                segment_ids.contains(&seg.id)
                    || seg
                        .bottom_joint
                        .as_ref()
                        .is_some_and(|joint| joint_ids.contains(&joint.id))
                    || seg
                        .top_joint
                        .as_ref()
                        .is_some_and(|joint| joint_ids.contains(&joint.id))
            })
        };
        for raw in generated_stabilisers.drain(..) {
            let mut build = raw.clone();
            if has_collision(
                &build,
                &occupied_support_ids,
                &occupied_root_ids,
                &occupied_knot_ids,
                &occupied_segment_ids,
                &occupied_joint_ids,
            ) {
                let scope_prefix = build
                    .kickstand
                    .model_id
                    .clone()
                    .or_else(|| target_model.map(str::to_string))
                    .unwrap_or_else(|| "m".to_string());
                let mut attempt = 1u32;
                loop {
                    let suffix = if attempt == 1 {
                        String::new()
                    } else {
                        format!("-{attempt}")
                    };
                    let map_id = |id: &str| format!("{scope_prefix}-{id}{suffix}");
                    build = rekey_kickstand_build(&raw, &map_id);
                    attempt += 1;
                    if !has_collision(
                        &build,
                        &occupied_support_ids,
                        &occupied_root_ids,
                        &occupied_knot_ids,
                        &occupied_segment_ids,
                        &occupied_joint_ids,
                    ) {
                        break;
                    }
                }
            }
            let host_segment = build
                .kickstand
                .host_segment_id
                .get_or_insert_with(|| build.host_knot.parent_shaft_id.clone())
                .clone();
            let _ = host_segment;
            build.kickstand.generated_by = Some("autoBracing".to_string());
            generated_stabiliser_ids.insert(build.kickstand.id.clone());
            stabiliser_kickstands.insert(build.kickstand.id.clone(), build.kickstand.clone());
            stabiliser_roots.insert(build.root.id.clone(), build.root.clone());
            stabiliser_knots.insert(build.host_knot.id.clone(), build.host_knot.clone());
            occupied_support_ids.insert(build.kickstand.id.clone());
            occupied_root_ids.insert(build.root.id.clone());
            occupied_knot_ids.insert(build.host_knot.id.clone());
            record_segments(
                &build.kickstand.segments,
                &mut occupied_segment_ids,
                &mut occupied_joint_ids,
            );
        }
    }

    let stabiliser_sample_list: Vec<SupportSample> = build_kickstand_samples_from_state(
        &stabiliser_kickstands,
        &stabiliser_roots,
        &stabiliser_knots,
    );

    let segment_owner_trunk_id: HashMap<String, String> = session
        .draft
        .trunks
        .values()
        .filter(|trunk| {
            target_model.map_or(true, |target| {
                trunk
                    .model_id
                    .as_deref()
                    .or_else(|| {
                        trunk
                            .root_id
                            .as_deref()
                            .and_then(|rid| session.draft.roots.get(rid))
                            .and_then(|root| root.model_id.as_deref())
                    })
                    == Some(target)
            })
        })
        .flat_map(|trunk| {
            trunk
                .segments
                .iter()
                .map(move |seg| (seg.id.clone(), trunk.id.clone()))
        })
        .collect();

    let mut assigned_host_id_by_stabiliser: HashMap<String, String> = HashMap::new();
    let mut stabilisers_by_host_id: HashMap<String, Vec<SupportSample>> = HashMap::new();
    for kickstand in &stabiliser_sample_list {
        let host_trunk_id = kickstand
            .host_segment_id
            .as_deref()
            .and_then(|seg_id| segment_owner_trunk_id.get(seg_id))
            .cloned();
        let assigned = host_trunk_id.or_else(|| {
            let mut best: Option<(String, f64)> = None;
            for trunk in &trunk_samples {
                if trunk.model_id != kickstand.model_id {
                    continue;
                }
                let z_ref = reference_z_for_distance(trunk, kickstand);
                if let Some((h_dist, _)) = horizontal_distance_at_z(trunk, kickstand, z_ref) {
                    if h_dist <= settings.max_brace_length_mm + EPS
                        && best.as_ref().map_or(true, |(_, best_dist)| h_dist < *best_dist)
                    {
                        best = Some((trunk.support_id.clone(), h_dist));
                    }
                }
            }
            best.map(|(id, _)| id)
        });
        if let Some(trunk_id) = assigned {
            assigned_host_id_by_stabiliser.insert(kickstand.support_id.clone(), trunk_id.clone());
            stabilisers_by_host_id
                .entry(trunk_id)
                .or_default()
                .push(kickstand.clone());
        }
    }

    let voronoi_nodes: Vec<VoronoiNode> = trunk_samples
        .iter()
        .enumerate()
        .map(|(order, trunk)| {
            let point = grid_correlated_point(trunk, grid);
            let debug = get_support_bottom_anchor(trunk);
            VoronoiNode {
                support_id: trunk.support_id.clone(),
                model_id: trunk.model_id.clone(),
                point,
                debug_point: (debug.x, debug.y),
                order,
            }
        })
        .collect();
    let trunk_group_ids = partition_supports_with_voronoi(
        &voronoi_nodes,
        settings.seed_spacing_mm,
        settings.seed_jitter_mm,
        settings.max_brace_length_mm,
    );
    let mut grouped_supports: Vec<Vec<SupportSample>> = Vec::new();
    if trunk_samples.len() >= AUTO_BRACE_MIN_GROUP_SIZE
        || has_mandatory_tall_support
        || !stabiliser_sample_list.is_empty()
    {
        for group_ids in &trunk_group_ids {
            let group_trunks: Vec<SupportSample> = group_ids
                .iter()
                .filter_map(|id| trunk_by_id.get(id).cloned())
                .collect();
            let mut members = group_trunks.clone();
            for trunk in &group_trunks {
                if let Some(kickstands) = stabilisers_by_host_id.get(&trunk.support_id) {
                    members.extend(kickstands.iter().cloned());
                }
            }
            grouped_supports.push(members);
        }
    }

    // Include stabiliser extras in the model-pair edge selection, mirroring
    // autoBrace.ts's group loop for generated kickstands.
    if !stabiliser_sample_list.is_empty() {
        let mut pairs_by_model = model_pairs.clone();
        let mut pair_distance_overrides: HashMap<String, bool> = HashMap::new();
        for group_members in &grouped_supports {
            let trunks: Vec<SupportSample> = group_members
                .iter()
                .filter(|sample| is_auto_braceable_shaft_kind(&sample.support_kind))
                .cloned()
                .collect();
            let extra: Vec<SupportSample> = group_members
                .iter()
                .filter(|sample| sample.support_kind == "kickstand")
                .cloned()
                .collect();
            let extras = &extra;
            let model_id = trunks
                .first()
                .map(|sample| sample.model_id.clone())
                .unwrap_or_default();
            if extras.is_empty() || trunks.is_empty() {
                continue;
            }
            let pairs = pairs_by_model.entry(model_id.clone()).or_insert_with(|| {
                model_pairs.get(&model_id).cloned().unwrap_or_default()
            });
            let is_scoped_pair = |a_id: &str, b_id: &str| -> bool {
                let a_host = assigned_host_id_by_stabiliser.get(a_id);
                let b_host = assigned_host_id_by_stabiliser.get(b_id);
                if generated_stabiliser_ids.contains(a_id) && a_host.map(String::as_str) == Some(b_id) {
                    return true;
                }
                if generated_stabiliser_ids.contains(b_id) && b_host.map(String::as_str) == Some(a_id) {
                    return true;
                }
                a_host.is_some()
                    && a_host == b_host
                    && (generated_stabiliser_ids.contains(a_id)
                        || generated_stabiliser_ids.contains(b_id))
            };
            let mut candidate_edges: Vec<EdgeRef> = Vec::new();
            for sb in extras {
                for trunk in &trunks {
                    let ignore_distance = is_scoped_pair(&trunk.support_id, &sb.support_id);
                    let distance = if grid.is_some_and(|g| g.enabled) {
                        let g = grid.unwrap();
                        let a_base = grid_correlated_point(trunk, grid);
                        let b_base = grid_correlated_point(sb, grid);
                        let dx = b_base.0 - a_base.0;
                        let dy = b_base.1 - a_base.1;
                        if !ignore_distance && !is_cardinal_delta(dx, dy, g.spacing_mm) {
                            continue;
                        }
                        let h_dist = hypot2(dx, dy);
                        if h_dist < 0.000001 {
                            if !ignore_distance {
                                continue;
                            }
                            let z_ref = reference_z_for_distance(trunk, sb);
                            horizontal_distance_at_z(trunk, sb, z_ref)
                        } else {
                            Some((h_dist, dy.atan2(dx).rem_euclid(std::f64::consts::PI)))
                        }
                    } else {
                        let z_ref = reference_z_for_distance(trunk, sb);
                        horizontal_distance_at_z(trunk, sb, z_ref)
                    };
                    let Some((h_dist, angle_rad)) = distance else {
                        continue;
                    };
                    if h_dist > settings.max_brace_length_mm + EPS && !ignore_distance {
                        continue;
                    }
                    candidate_edges.push(EdgeRef {
                        a_id: trunk.support_id.clone(),
                        b_id: sb.support_id.clone(),
                        h_dist,
                        angle_rad,
                        diagonal_fallback: false,
                        tier: 1,
                    });
                }
            }
            for i in 0..extras.len() {
                for j in (i + 1)..extras.len() {
                    let sb1 = &extras[i];
                    let sb2 = &extras[j];
                    let ignore_distance = is_scoped_pair(&sb1.support_id, &sb2.support_id);
                    let distance = if grid.is_some_and(|g| g.enabled) {
                        let g = grid.unwrap();
                        let a_base = grid_correlated_point(sb1, grid);
                        let b_base = grid_correlated_point(sb2, grid);
                        let dx = b_base.0 - a_base.0;
                        let dy = b_base.1 - a_base.1;
                        if !ignore_distance && !is_cardinal_delta(dx, dy, g.spacing_mm) {
                            continue;
                        }
                        let h_dist = hypot2(dx, dy);
                        if h_dist < 0.000001 {
                            if !ignore_distance {
                                continue;
                            }
                            let z_ref = reference_z_for_distance(sb1, sb2);
                            horizontal_distance_at_z(sb1, sb2, z_ref)
                        } else {
                            Some((h_dist, dy.atan2(dx).rem_euclid(std::f64::consts::PI)))
                        }
                    } else {
                        let z_ref = reference_z_for_distance(sb1, sb2);
                        horizontal_distance_at_z(sb1, sb2, z_ref)
                    };
                    let Some((h_dist, angle_rad)) = distance else {
                        continue;
                    };
                    if h_dist > settings.max_brace_length_mm + EPS && !ignore_distance {
                        continue;
                    }
                    candidate_edges.push(EdgeRef {
                        a_id: sb1.support_id.clone(),
                        b_id: sb2.support_id.clone(),
                        h_dist,
                        angle_rad,
                        diagonal_fallback: false,
                        tier: 1,
                    });
                }
            }
            let edge_id = |e: &EdgeRef| {
                let (a, b) = if e.a_id <= e.b_id {
                    (e.a_id.as_str(), e.b_id.as_str())
                } else {
                    (e.b_id.as_str(), e.a_id.as_str())
                };
                format!("{a}:{b}")
            };
            let mut existing_edge_ids: HashSet<String> =
                pairs.iter().map(edge_id).collect();
            let mut trunk_edge_count: HashMap<String, usize> = HashMap::new();
            let mut stabiliser_edge_count: HashMap<String, usize> = HashMap::new();
            let can_take = |trunk_id: &str,
                            sb_id: &str,
                            t_counts: &HashMap<String, usize>,
                            s_counts: &HashMap<String, usize>| {
                t_counts.get(trunk_id).copied().unwrap_or(0) < 2
                    && s_counts.get(sb_id).copied().unwrap_or(0) < 2
            };
            let mut add_edge = |e: EdgeRef,
                                pairs: &mut Vec<EdgeRef>,
                                existing_ids: &mut HashSet<String>,
                                t_counts: &mut HashMap<String, usize>,
                                s_counts: &mut HashMap<String, usize>,
                                overrides: &mut HashMap<String, bool>| {
                existing_ids.insert(edge_id(&e));
                if is_scoped_pair(&e.a_id, &e.b_id) {
                    overrides.insert(format!("{}:{}", e.a_id, e.b_id), true);
                }
                *t_counts.entry(e.a_id.clone()).or_insert(0) += 1;
                *s_counts.entry(e.b_id.clone()).or_insert(0) += 1;
                pairs.push(e);
            };
            for sb in extras {
                let mut candidates = candidate_edges
                    .iter()
                    .filter(|e| e.b_id == sb.support_id)
                    .cloned()
                    .collect::<Vec<_>>();
                candidates.sort_by(|x, y| x.h_dist.partial_cmp(&y.h_dist).unwrap_or(Ordering::Equal));
                let mut chosen: Option<EdgeRef> = None;
                let assigned_host = assigned_host_id_by_stabiliser.get(&sb.support_id);
                if let Some(host) = assigned_host {
                    for cand in &candidates {
                        if &cand.a_id == host
                            && !existing_edge_ids.contains(&edge_id(cand))
                            && can_take(&cand.a_id, &cand.b_id, &trunk_edge_count, &stabiliser_edge_count)
                        {
                            chosen = Some(cand.clone());
                            break;
                        }
                    }
                    if chosen.is_none() {
                        for cand in &candidates {
                            if &cand.a_id == host && !existing_edge_ids.contains(&edge_id(cand)) {
                                chosen = Some(cand.clone());
                                break;
                            }
                        }
                    }
                }
                if chosen.is_none() {
                    for cand in &candidates {
                        if existing_edge_ids.contains(&edge_id(cand)) {
                            continue;
                        }
                        if can_take(&cand.a_id, &cand.b_id, &trunk_edge_count, &stabiliser_edge_count) {
                            chosen = Some(cand.clone());
                            break;
                        }
                    }
                }
                if chosen.is_none() {
                    for cand in &candidates {
                        if !existing_edge_ids.contains(&edge_id(cand)) {
                            chosen = Some(cand.clone());
                            break;
                        }
                    }
                }
                if let Some(cand) = chosen {
                    add_edge(
                        cand,
                        pairs,
                        &mut existing_edge_ids,
                        &mut trunk_edge_count,
                        &mut stabiliser_edge_count,
                        &mut pair_distance_overrides,
                    );
                }
            }
            for trunk in &trunks {
                let axes: Vec<f64> = pairs
                    .iter()
                    .filter(|e| e.a_id == trunk.support_id || e.b_id == trunk.support_id)
                    .map(|e| e.angle_rad)
                    .collect();
                if has_two_axis_qualified(&axes) {
                    continue;
                }
                let mut best_candidate: Option<EdgeRef> = None;
                let mut best_score = -1.0;
                for cand in candidate_edges.iter().filter(|e| e.a_id == trunk.support_id) {
                    if existing_edge_ids.contains(&edge_id(cand)) {
                        continue;
                    }
                    if !can_take(&cand.a_id, &cand.b_id, &trunk_edge_count, &stabiliser_edge_count) {
                        continue;
                    }
                    if axes.is_empty() {
                        best_candidate = Some(cand.clone());
                        break;
                    }
                    for existing in &axes {
                        let sep = axis_separation_deg(*existing, cand.angle_rad);
                        if sep >= AUTO_BRACE_MIN_AXIS_SEPARATION_DEG {
                            let score = 90.0 - (90.0 - sep).abs();
                            if score > best_score {
                                best_score = score;
                                best_candidate = Some(cand.clone());
                            }
                        }
                    }
                }
                if let Some(cand) = best_candidate {
                    add_edge(
                        cand,
                        pairs,
                        &mut existing_edge_ids,
                        &mut trunk_edge_count,
                        &mut stabiliser_edge_count,
                        &mut pair_distance_overrides,
                    );
                }
            }
        }
        model_pairs = pairs_by_model;
    }

    let mut generated_braces: Vec<BraceEntity> = Vec::new();
    let mut braced_axes_by_support: HashMap<String, Vec<f64>> = HashMap::new();
    let mut clearance_cache: HashMap<ClearanceKey, bool> = HashMap::new();
    for (model, pairs) in &model_pairs {
        let samples = model_trunks.get(model).cloned().unwrap_or_default();
        let max_z = samples
            .iter()
            .map(|sample| sample.top_reference_z)
            .fold(0.0_f64, f64::max);
        let mut pair_samples = samples.clone();
        pair_samples.extend(
            stabiliser_sample_list
                .iter()
                .filter(|sample| &sample.model_id == model)
                .cloned(),
        );
        let sample_map: HashMap<String, &SupportSample> = pair_samples
            .iter()
            .map(|sample| (sample.support_id.clone(), sample))
            .collect();
        if model == &geom_model_id && active_models.contains(model) {
            let mut seen_keys: HashSet<ClearanceKey> = HashSet::new();
            let mut pending: Vec<(ClearanceKey, Vec3, Vec3)> = Vec::new();
            let mut enqueue_pair = |low_id: &str, high_id: &str, at_z: f64, min_rise: f64| {
                let (Some(low), Some(high)) = (sample_map.get(low_id).copied(), sample_map.get(high_id).copied()) else {
                    return;
                };
                let Some((low_anchor, high_anchor)) =
                    resolve_brace_anchors(low, high, settings, at_z, min_rise, false)
                else {
                    return;
                };
                let key = ClearanceKey::new(low_anchor.pos, high_anchor.pos, settings.brace_diameter_mm);
                if !clearance_cache.contains_key(&key) && seen_keys.insert(key) {
                    pending.push((key, low_anchor.pos, high_anchor.pos));
                }
            };
            if settings.initial_pattern == "zigZag" {
                for (edge_index, edge) in pairs.iter().enumerate() {
                    if !(edge.h_dist > 0.0) {
                        continue;
                    }
                    let rise = edge.h_dist.max(AUTO_BRACE_MIN_ZIGZAG_RISE_MM);
                    let (mut low, mut high) = if edge_index % 2 == 0 {
                        (edge.a_id.as_str(), edge.b_id.as_str())
                    } else {
                        (edge.b_id.as_str(), edge.a_id.as_str())
                    };
                    let mut z = settings.initial_distance_mm;
                    for _ in 0..200 {
                        if z >= max_z {
                            break;
                        }
                        enqueue_pair(low, high, z, rise);
                        z += rise;
                        std::mem::swap(&mut low, &mut high);
                    }
                }
            } else {
                if settings.repeating_pattern == "zigZag" {
                    for (edge_index, edge) in pairs.iter().enumerate() {
                        if !(edge.h_dist > 0.0) {
                            continue;
                        }
                        let rise = edge.h_dist.max(AUTO_BRACE_MIN_ZIGZAG_RISE_MM);
                        let (mut low, mut high) = if edge_index % 2 == 0 {
                            (edge.a_id.as_str(), edge.b_id.as_str())
                        } else {
                            (edge.b_id.as_str(), edge.a_id.as_str())
                        };
                        let mut z = settings.initial_distance_mm + settings.pattern_interval_mm;
                        for _ in 0..200 {
                            if z >= max_z {
                                break;
                            }
                            enqueue_pair(low, high, z, rise);
                            z += rise;
                            std::mem::swap(&mut low, &mut high);
                        }
                    }
                }
                let mut ladder: Vec<f64> = vec![settings.initial_distance_mm];
                let mut curr = settings.initial_distance_mm + settings.pattern_interval_mm;
                while curr <= max_z {
                    ladder.push(curr);
                    curr += settings.pattern_interval_mm;
                }
                for (tier_index, anchor_z) in ladder.iter().enumerate() {
                    let pattern = if tier_index == 0 {
                        settings.initial_pattern.as_str()
                    } else {
                        settings.repeating_pattern.as_str()
                    };
                    if pattern == "zigZag" {
                        continue;
                    }
                    for edge in pairs {
                        enqueue_pair(&edge.a_id, &edge.b_id, *anchor_z, 0.0);
                        if pattern == "crossDiagonal" {
                            enqueue_pair(&edge.b_id, &edge.a_id, *anchor_z, 0.0);
                        }
                    }
                }
            }
            if pending.len() >= 8 {
                let results: Vec<(ClearanceKey, bool)> = pending
                    .par_iter()
                    .map(|&(key, pos_a, pos_b)| {
                        let passed = line_passes_mesh_clearance_uncached(
                            geom,
                            &geom_model_id,
                            pos_a,
                            pos_b,
                            model,
                            settings.brace_diameter_mm,
                            Some(&active_models),
                        );
                        (key, passed)
                    })
                    .collect();
                for (key, passed) in results {
                    clearance_cache.insert(key, passed);
                }
            }
        }
        let mut placer = BracePlacer {
            settings,
            geom,
            geom_model_id: &geom_model_id,
            active_models: &active_models,
            existing_keys: &mut existing_brace_keys,
            generated_braces: &mut generated_braces,
            next_knots: &mut next_knots,
            by_rung: &mut by_rung,
            knot_ids: &mut knot_ids,
            brace_ids: &mut brace_ids,
            braced_axes_by_support: &mut braced_axes_by_support,
            clearance_cache: &mut clearance_cache,
        };
        let place_pair = |placer: &mut BracePlacer,
                          low_id: &str,
                          high_id: &str,
                          section: &str,
                          at_z: f64,
                          min_rise: f64| {
            let Some(low) = sample_map.get(low_id).copied() else {
                return;
            };
            let Some(high) = sample_map.get(high_id).copied() else {
                return;
            };
            placer.place(low, high, section, at_z, min_rise, false, false);
        };
        if settings.initial_pattern == "zigZag" {
            for (edge_index, edge) in pairs.iter().enumerate() {
                if !(edge.h_dist > 0.0) {
                    continue;
                }
                let rise = edge.h_dist.max(AUTO_BRACE_MIN_ZIGZAG_RISE_MM);
                let (mut low, mut high) = if edge_index % 2 == 0 {
                    (edge.a_id.clone(), edge.b_id.clone())
                } else {
                    (edge.b_id.clone(), edge.a_id.clone())
                };
                let mut z = settings.initial_distance_mm;
                let mut section = "initial";
                for _ in 0..200 {
                    if z >= max_z {
                        break;
                    }
                    place_pair(&mut placer, &low, &high, section, z, rise);
                    z += rise;
                    std::mem::swap(&mut low, &mut high);
                    section = "repeating";
                }
            }
        } else {
            if settings.repeating_pattern == "zigZag" {
                for (edge_index, edge) in pairs.iter().enumerate() {
                    if !(edge.h_dist > 0.0) {
                        continue;
                    }
                    let rise = edge.h_dist.max(AUTO_BRACE_MIN_ZIGZAG_RISE_MM);
                    let (mut low, mut high) = if edge_index % 2 == 0 {
                        (edge.a_id.clone(), edge.b_id.clone())
                    } else {
                        (edge.b_id.clone(), edge.a_id.clone())
                    };
                    let mut z = settings.initial_distance_mm + settings.pattern_interval_mm;
                    let mut section = "repeating";
                    for _ in 0..200 {
                        if z >= max_z {
                            break;
                        }
                        place_pair(&mut placer, &low, &high, section, z, rise);
                        z += rise;
                        std::mem::swap(&mut low, &mut high);
                        section = "repeating";
                    }
                }
            }
            let mut ladder: Vec<f64> = vec![settings.initial_distance_mm];
            let mut curr = settings.initial_distance_mm + settings.pattern_interval_mm;
            while curr <= max_z {
                ladder.push(curr);
                curr += settings.pattern_interval_mm;
            }
            for (tier_index, anchor_z) in ladder.iter().enumerate() {
                let is_initial = tier_index == 0;
                let pattern = if is_initial {
                    settings.initial_pattern.as_str()
                } else {
                    settings.repeating_pattern.as_str()
                };
                if pattern == "zigZag" {
                    continue;
                }
                let section = if is_initial { "initial" } else { "repeating" };
                for edge in pairs {
                    place_pair(&mut placer, &edge.a_id, &edge.b_id, section, *anchor_z, 0.0);
                    if pattern == "crossDiagonal" {
                        place_pair(&mut placer, &edge.b_id, &edge.a_id, section, *anchor_z, 0.0);
                    }
                }
            }
        }
        let _ = &placer;
    }

    // Post-ladder reconciliation: drop kickstands whose host trunk gained two
    // qualified trunk-trunk brace axes.
    if generated_stabiliser_count > 0 && !braced_axes_by_support.is_empty() {
        let mut drops: HashSet<String> = HashSet::new();
        for id in &generated_stabiliser_ids {
            let Some(ks) = stabiliser_kickstands.get(id) else {
                continue;
            };
            let Some(host_trunk_id) = ks
                .host_segment_id
                .as_deref()
                .and_then(|seg| segment_owner_trunk_id.get(seg))
            else {
                continue;
            };
            if let Some(axes) = braced_axes_by_support.get(host_trunk_id) {
                if has_two_axis_qualified(axes) {
                    drops.insert(id.clone());
                }
            }
        }
        if !drops.is_empty() {
            let mut dropped_segment_ids: HashSet<String> = HashSet::new();
            for id in &drops {
                if let Some(ks) = stabiliser_kickstands.get(id) {
                    for seg in &ks.segments {
                        dropped_segment_ids.insert(seg.id.clone());
                    }
                }
            }
            let mut kept_stabilisers: OrderedMap<KickstandEntity> = OrderedMap::new();
            let mut kept_roots: HashMap<String, RootEntity> = HashMap::new();
            let mut kept_knots: HashMap<String, KnotEntity> = HashMap::new();
            for (id, ks) in stabiliser_kickstands.iter() {
                if drops.contains(id) {
                    continue;
                }
                kept_stabilisers.insert(id.to_string(), ks.clone());
                if let Some(root_id) = ks.root_id.as_deref() {
                    if let Some(root) = stabiliser_roots.get(root_id) {
                        kept_roots.insert(root_id.to_string(), root.clone());
                    }
                }
                if let Some(knot_id) = ks.host_knot_id.as_deref() {
                    if let Some(knot) = stabiliser_knots.get(knot_id) {
                        kept_knots.insert(knot_id.to_string(), knot.clone());
                    }
                }
            }
            stabiliser_kickstands = kept_stabilisers;
            stabiliser_roots = kept_roots;
            stabiliser_knots = kept_knots;
            generated_braces.retain(|brace| {
                let start_touches = next_knots
                    .get(&brace.start_knot_id)
                    .is_some_and(|knot| dropped_segment_ids.contains(&knot.parent_shaft_id));
                let end_touches = next_knots
                    .get(&brace.end_knot_id)
                    .is_some_and(|knot| dropped_segment_ids.contains(&knot.parent_shaft_id));
                !(start_touches || end_touches)
            });
        }
    }

    for knot in stabiliser_knots.values() {
        next_knots.insert(knot.id.clone(), knot.clone());
    }
    let mut target_braces = kept_braces.clone();
    for brace in &generated_braces {
        target_braces.insert(brace.id.clone(), brace.clone());
    }
    let mut target_roots = session.draft.roots.clone();
    for root in stabiliser_roots.values() {
        target_roots.insert(root.id.clone(), root.clone());
    }
    let referenced_trunk_roots: HashSet<String> = session
        .draft
        .trunks
        .values()
        .filter_map(|trunk| trunk.root_id.clone())
        .collect();
    for root_id in &removed_stabiliser_root_ids {
        if referenced_trunk_roots.contains(root_id) {
            continue;
        }
        if let Some(root) = target_roots.get(root_id) {
            if target_model.is_some_and(|target| {
                root.model_id.as_deref().is_some_and(|model| model != target)
            }) {
                continue;
            }
        }
        target_roots.remove(root_id);
    }
    let target_kickstands = stabiliser_kickstands.clone();

    let skipped_support_count = if trunk_samples.len() >= AUTO_BRACE_MIN_GROUP_SIZE
        || has_mandatory_tall_support
        || !stabiliser_kickstands.is_empty()
    {
        0
    } else {
        trunk_samples.len()
    };
    let generated_brace_count = generated_braces.len() as u32;
    let changed = generated_brace_count > 0
        || removed_brace_count > 0
        || generated_stabiliser_count > 0
        || removed_auto_generated_count > 0
        || !removed_stabiliser_root_ids.is_empty();
    let ops = build_auto_maps_diff(
        &session.draft,
        &target_roots,
        &next_knots,
        &target_braces,
        &target_kickstands,
    );
    apply_auto_diff_to_draft(
        &mut session.draft,
        &target_roots,
        &next_knots,
        &target_braces,
        &target_kickstands,
    );
    let mut recorded_ops = Vec::new();
    for op in ops {
        session.record_native_delta(&mut recorded_ops, op);
    }
    AutoBraceSnapshotOutcome {
        generated_brace_count,
        removed_brace_count,
        skipped_support_count,
        changed,
        status: if changed { "complete" } else { "no-eligible-supports" },
        delta: DraftDeltaDto {
            version: session.version,
            ops: recorded_ops,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::placement_session::fan::FanCollisionCache;
    use crate::placement_session::protocol::{
        ContactConeEntity, DraftSnapshotDto, HostsSnapshotDto, RootEntity, SegmentEntity,
        StressBraceRequestDto, SupportTipProfile,
    };
    use crate::placement_session::settings::SessionSettings;
    use crate::{get_or_prepare, get_query_geometry, ClearanceRequest};

    fn box_soup() -> Vec<f32> {
        let mut out = Vec::new();
        let (x0, x1, y0, y1, z0, z1) = (0.0f32, 10.0, 0.0, 10.0, 0.0, 2.0);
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

    fn trunk(id: &str, root_id: &str, x: f64) -> HostEntity {
        HostEntity {
            id: id.to_string(),
            model_id: Some("m".to_string()),
            root_id: Some(root_id.to_string()),
            segments: vec![SegmentEntity {
                id: format!("seg-{id}"),
                diameter: 1.0,
                ..Default::default()
            }],
            contact_cone: Some(ContactConeEntity {
                pos: Vec3::new(x, 0.0, 20.0),
                normal: Vec3::new(0.0, 0.0, -1.0),
                surface_normal: Some(Vec3::new(0.0, 0.0, -1.0)),
                profile: SupportTipProfile {
                    profile_type: Some("disk".to_string()),
                    contact_diameter_mm: 0.4,
                    body_diameter_mm: 1.0,
                    length_mm: 2.0,
                    penetration_mm: 0.05,
                    disk_thickness_mm: Some(0.1),
                    max_standoff_mm: Some(0.25),
                    standoff_angle_threshold: Some(std::f64::consts::FRAC_PI_4),
                    ..Default::default()
                },
                ..Default::default()
            }),
            ..Default::default()
        }
    }

    #[test]
    fn stress_brace_adds_knots_brace_and_delta() {
        let soup = box_soup();
        let key = "auto-brace-test-key";
        get_or_prepare(
            key,
            "mesh-auto-brace",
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

        let snapshot = DraftSnapshotDto {
            roots: vec![
                RootEntity {
                    id: "r1".to_string(),
                    model_id: Some("m".to_string()),
                    pos: Vec3::new(0.0, 0.0, 0.0),
                    disk_height: 0.4,
                    cone_height: 0.6,
                    ..Default::default()
                },
                RootEntity {
                    id: "r2".to_string(),
                    model_id: Some("m".to_string()),
                    pos: Vec3::new(4.0, 0.0, 0.0),
                    disk_height: 0.4,
                    cone_height: 0.6,
                    ..Default::default()
                },
            ],
            hosts: HostsSnapshotDto {
                trunk: vec![trunk("t1", "r1", 0.0), trunk("t2", "r2", 4.0)],
                ..Default::default()
            },
            ..Default::default()
        };
        let draft = super::super::draft::NativeDraft::from_snapshot(&snapshot);
        let tip_index = draft.seed_tip_index(Some("m"), 0.28);
        let mut session = Session {
            id: 1,
            cache_key: key.to_string(),
            model_id: "m".to_string(),
            grid_host_ids: HashSet::new(),
            settings: SessionSettings::default(),
            draft,
            tip_index: tip_index,
            version: 0,
            last_used: 0,
            cone_cache: HashMap::new(),
            normal_cache: HashMap::new(),
            collision_cache: FanCollisionCache::new(),
        };
        let options = AddStressBracesOptionsDto {
            requests: vec![StressBraceRequestDto {
                a_entity_id: "t1".to_string(),
                b_entity_id: Some("t2".to_string()),
                at_z_mm: 8.0,
                near: None,
                max_span_mm: None,
            }],
            brace_diameter_mm: 1.0,
            max_brace_length_mm: 10.0,
            allowed_model_ids: Some(vec!["m".to_string()]),
            brace_max_z: None,
        };
        let out = run_add_stress_braces(&mut session, &options, &geom);
        assert_eq!(out.added, 1);
        assert_eq!(out.skipped, 0);
        assert!(out.changed);
        assert_eq!(session.draft.braces.len(), 1);
        assert_eq!(session.draft.knots.len(), 2);
        assert_eq!(out.delta.ops.len(), 3);
        assert_eq!(out.delta.ops[0].kind, "addPrimitive");
        assert_eq!(out.delta.ops[1].kind, "addPrimitive");
        assert_eq!(out.delta.ops[2].kind, "addEntity");
        assert_eq!(out.delta.ops[2].collection_key.as_deref(), Some("braces"));
    }

    #[test]
    fn auto_braced_snapshot_generates_and_replaces_braces_with_delta() {
        let soup = box_soup();
        let key = "auto-brace-snapshot-key";
        get_or_prepare(
            key,
            "mesh-auto-brace-snapshot",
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
        let snapshot = DraftSnapshotDto {
            roots: vec![
                RootEntity {
                    id: "r1".into(),
                    model_id: Some("m".into()),
                    pos: Vec3::new(2.0, 0.0, 0.0),
                    disk_height: 0.5,
                    cone_height: 1.5,
                    diameter: Some(3.0),
                },
                RootEntity {
                    id: "r2".into(),
                    model_id: Some("m".into()),
                    pos: Vec3::new(4.0, 0.0, 0.0),
                    disk_height: 0.5,
                    cone_height: 1.5,
                    diameter: Some(3.0),
                },
                RootEntity {
                    id: "r3".into(),
                    model_id: Some("m".into()),
                    pos: Vec3::new(6.0, 0.0, 0.0),
                    disk_height: 0.5,
                    cone_height: 1.5,
                    diameter: Some(3.0),
                },
            ],
            hosts: HostsSnapshotDto {
                trunk: vec![
                    trunk("t1", "r1", 2.0),
                    trunk("t2", "r2", 4.0),
                    trunk("t3", "r3", 6.0),
                ],
                ..Default::default()
            },
            ..Default::default()
        };
        let draft = super::super::draft::NativeDraft::from_snapshot(&snapshot);
        let tip_index = draft.seed_tip_index(Some("m"), 0.28);
        let mut session = Session {
            id: 1,
            cache_key: key.to_string(),
            model_id: "m".to_string(),
            grid_host_ids: HashSet::new(),
            settings: SessionSettings::default(),
            draft,
            tip_index,
            version: 0,
            last_used: 0,
            cone_cache: HashMap::new(),
            normal_cache: HashMap::new(),
            collision_cache: FanCollisionCache::new(),
        };
        let settings = AutoBracingSettingsDto {
            brace_diameter_mm: 1.0,
            initial_pattern: "crossDiagonal".to_string(),
            initial_distance_mm: 2.0,
            repeating_pattern: "crossDiagonal".to_string(),
            pattern_interval_mm: 8.0,
            seed_spacing_mm: 10.0,
            seed_jitter_mm: 1.0,
            max_brace_length_mm: 10.0,
            remove_existing_bracing: true,
        };
        let options = AutoBracingOptionsDto {
            model_id: Some("m".to_string()),
            grid: Some(super::super::protocol::AutoBracingGridDto {
                enabled: false,
                spacing_mm: 1.0,
            }),
            brace_max_z: None,
            root_diameter_mm: Some(3.0),
            root_disk_height_mm: Some(0.5),
            root_cone_height_mm: Some(1.5),
        };
        let out = run_build_auto_braced_snapshot(&mut session, &settings, &options, &geom);
        assert!(out.changed, "three tall trunks should generate braces");
        assert!(out.generated_brace_count > 0);
        let added_braces = out
            .delta
            .ops
            .iter()
            .filter(|op| {
                op.kind == "addEntity" && op.collection_key.as_deref() == Some("braces")
            })
            .count();
        assert_eq!(added_braces, out.generated_brace_count as usize);
        assert_eq!(session.draft.braces.len(), added_braces);
        assert_eq!(out.delta.version, session.version);

        let out2 = run_build_auto_braced_snapshot(&mut session, &settings, &options, &geom);
        assert!(out2.removed_brace_count >= out.generated_brace_count);
        assert_eq!(
            session.draft.braces.len(),
            out2.generated_brace_count as usize
        );
    }
}
