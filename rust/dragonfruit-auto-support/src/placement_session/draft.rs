//! Native mirror of the auto-support draft (`SupportState`) plus the derived
//! indexes the native placement kernels read.
//!
//! Collections are insertion-ordered maps keyed by entity id, mirroring JS
//! object key order. Derived indexes (leaf path index) rebuild lazily from an
//! internal revision bumped by every mutation, including raw mutations used by
//! the native fan/root-merge ops.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::RwLock;

thread_local! {
    static LEAF_PATH_SEEN: RefCell<(Vec<u32>, u32)> = const { RefCell::new((Vec::new(), 0)) };
    static TRUNK_GRID_SEEN: RefCell<(Vec<u32>, u32)> = const { RefCell::new((Vec::new(), 0)) };
}

static NEXT_DRAFT_ID: AtomicU64 = AtomicU64::new(1);

fn next_draft_id() -> u64 {
    NEXT_DRAFT_ID.fetch_add(1, Ordering::Relaxed)
}

use serde_json::Value;

use super::protocol::{
    BraceEntity, DeltaOpDto, DraftSnapshotDto, FanShaftPointDto, HostEntity, KickstandEntity,
    KnotEntity, LeafEntity, RootEntity, SegmentEntity, Vec3,
};
use super::settings::SessionSettings;
use super::tip_index::{extract_entity_tip_entries, TipSpatialIndex};

/// `NEAR_PLATE_ORIGIN` in `supportTypeRegistry.ts` resolves to `'stump'`.
pub const NEAR_PLATE_ORIGIN: &str = "stump";

/// `Math.hypot` for two components (JS `Math.hypot(ox, oy)`).
fn hypot2(x: f64, y: f64) -> f64 {
    (x * x + y * y).sqrt()
}

/// Insertion-ordered map mirroring JS object iteration order. Assigning an
/// existing key replaces its value in place and keeps its original position.
#[derive(Clone, Debug)]
pub struct OrderedMap<V> {
    order: Vec<String>,
    values: HashMap<String, V>,
}

impl<V> Default for OrderedMap<V> {
    fn default() -> Self {
        Self {
            order: Vec::new(),
            values: HashMap::new(),
        }
    }
}

impl<V> OrderedMap<V> {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn get(&self, key: &str) -> Option<&V> {
        self.values.get(key)
    }

    pub fn get_mut(&mut self, key: &str) -> Option<&mut V> {
        self.values.get_mut(key)
    }

    pub fn contains_key(&self, key: &str) -> bool {
        self.values.contains_key(key)
    }

    pub fn insert(&mut self, key: String, value: V) -> Option<V> {
        if let Some(existing) = self.values.get_mut(&key) {
            return Some(std::mem::replace(existing, value));
        }
        self.order.push(key.clone());
        self.values.insert(key, value);
        None
    }

    pub fn remove(&mut self, key: &str) -> Option<V> {
        let value = self.values.remove(key)?;
        if let Some(index) = self.order.iter().position(|entry| entry == key) {
            self.order.remove(index);
        }
        Some(value)
    }

    pub fn len(&self) -> usize {
        self.order.len()
    }

    pub fn is_empty(&self) -> bool {
        self.order.is_empty()
    }

    pub fn iter(&self) -> impl Iterator<Item = (&str, &V)> + '_ {
        self.order
            .iter()
            .filter_map(move |key| self.values.get(key).map(|value| (key.as_str(), value)))
    }

    pub fn values(&self) -> impl Iterator<Item = &V> + '_ {
        self.order
            .iter()
            .filter_map(move |key| self.values.get(key))
    }

    pub fn keys(&self) -> impl Iterator<Item = &str> + '_ {
        self.order.iter().map(String::as_str)
    }
}

#[derive(Clone, Copy, Debug)]
pub struct PathSegment {
    pub start: Vec3,
    pub end: Vec3,
    pub radius: f64,
}

#[derive(Clone, Debug)]
pub enum LeafPathRecord {
    Host {
        id: String,
        host_type_id: String,
        segments: Vec<PathSegment>,
        bounds: (Vec3, Vec3),
    },
    Branch {
        id: String,
        parent_shaft_id: Option<String>,
        segments: Vec<PathSegment>,
        bounds: (Vec3, Vec3),
    },
    Leaf {
        id: String,
        parent_shaft_id: Option<String>,
        parent_knot_pos: Vec3,
        tip: Vec3,
        body_diameter_mm: f64,
        bounds: (Vec3, Vec3),
    },
    Brace {
        id: String,
        a: Vec3,
        b: Vec3,
        radius: f64,
        bounds: (Vec3, Vec3),
    },
}

impl LeafPathRecord {
    pub fn id(&self) -> &str {
        match self {
            LeafPathRecord::Host { id, .. }
            | LeafPathRecord::Branch { id, .. }
            | LeafPathRecord::Leaf { id, .. }
            | LeafPathRecord::Brace { id, .. } => id.as_str(),
        }
    }

    pub fn bounds(&self) -> (Vec3, Vec3) {
        match self {
            LeafPathRecord::Host { bounds, .. }
            | LeafPathRecord::Branch { bounds, .. }
            | LeafPathRecord::Leaf { bounds, .. }
            | LeafPathRecord::Brace { bounds, .. } => *bounds,
        }
    }
}

const LEAF_PATH_CELL_MM: f64 = 8.0;
const LEAF_PATH_COMPACT_THRESHOLD: usize = 4096;
const SHAFT_SAMPLES_PER_SEGMENT: usize = 10;

#[derive(Clone, Debug, Default)]
struct LeafPathIndex {
    records: Vec<Option<LeafPathRecord>>,
    id_to_idx: HashMap<String, usize>,
    buckets: HashMap<(i64, i64, i64), Vec<usize>>,
    dead_count: usize,
}

impl LeafPathIndex {
    fn insert_record(&mut self, record: LeafPathRecord) {
        let id = record.id().to_string();
        if let Some(old_idx) = self.id_to_idx.remove(&id) {
            if self.records[old_idx].take().is_some() {
                self.dead_count += 1;
            }
        }
        let idx = self.records.len();
        let (bmin, bmax) = record.bounds();
        let x0 = (bmin.x / LEAF_PATH_CELL_MM).floor() as i64;
        let x1 = (bmax.x / LEAF_PATH_CELL_MM).floor() as i64;
        let y0 = (bmin.y / LEAF_PATH_CELL_MM).floor() as i64;
        let y1 = (bmax.y / LEAF_PATH_CELL_MM).floor() as i64;
        let z0 = (bmin.z / LEAF_PATH_CELL_MM).floor() as i64;
        let z1 = (bmax.z / LEAF_PATH_CELL_MM).floor() as i64;
        for ix in x0..=x1 {
            for iy in y0..=y1 {
                for iz in z0..=z1 {
                    self.buckets.entry((ix, iy, iz)).or_default().push(idx);
                }
            }
        }
        self.id_to_idx.insert(id, idx);
        self.records.push(Some(record));
    }

    fn remove_id(&mut self, id: &str) {
        if let Some(old_idx) = self.id_to_idx.remove(id) {
            if self.records[old_idx].take().is_some() {
                self.dead_count += 1;
            }
        }
    }

    fn visit(&self, min: Vec3, max: Vec3, mut f: impl FnMut(&LeafPathRecord) -> bool) -> bool {
        let x0 = (min.x / LEAF_PATH_CELL_MM).floor() as i64;
        let x1 = (max.x / LEAF_PATH_CELL_MM).floor() as i64;
        let y0 = (min.y / LEAF_PATH_CELL_MM).floor() as i64;
        let y1 = (max.y / LEAF_PATH_CELL_MM).floor() as i64;
        let z0 = (min.z / LEAF_PATH_CELL_MM).floor() as i64;
        let z1 = (max.z / LEAF_PATH_CELL_MM).floor() as i64;
        LEAF_PATH_SEEN.with(|cell| {
            let mut state = cell.borrow_mut();
            let (ref mut seen, ref mut stamp) = *state;
            let mut next_stamp = stamp.wrapping_add(1);
            if next_stamp == 0 {
                seen.fill(0);
                next_stamp = 1;
            }
            *stamp = next_stamp;
            if seen.len() < self.records.len() {
                seen.resize(self.records.len(), 0);
            }
            for ix in x0..=x1 {
                for iy in y0..=y1 {
                    for iz in z0..=z1 {
                        let Some(list) = self.buckets.get(&(ix, iy, iz)) else {
                            continue;
                        };
                        for &idx in list {
                            if seen[idx] == next_stamp {
                                continue;
                            }
                            seen[idx] = next_stamp;
                            let Some(record) = self.records[idx].as_ref() else {
                                continue;
                            };
                            let (bmin, bmax) = record.bounds();
                            if bmax.x < min.x
                                || bmin.x > max.x
                                || bmax.y < min.y
                                || bmin.y > max.y
                                || bmax.z < min.z
                                || bmin.z > max.z
                            {
                                continue;
                            }
                            if f(record) {
                                return true;
                            }
                        }
                    }
                }
            }
            false
        })
    }

    fn query(&self, min: Vec3, max: Vec3) -> Vec<LeafPathRecord> {
        let mut out = Vec::new();
        self.visit(min, max, |record| {
            out.push(record.clone());
            false
        });
        out
    }
}

/// Segment diameter default per JS `seg.diameter ?? fallback`; the wire DTO
/// stores a plain `f64` defaulting to zero when the field is absent.
fn segment_diameter_or(diameter: f64, fallback: f64) -> f64 {
    if diameter == 0.0 {
        fallback
    } else {
        diameter
    }
}

fn profile_body_diameter_or(diameter: f64, fallback: f64) -> f64 {
    if diameter == 0.0 {
        fallback
    } else {
        diameter
    }
}

fn topo_count_attachments(
    draft: &NativeDraft,
    topo: &DraftTopologyIndex,
    host_type_id: &str,
    host_id: &str,
) -> usize {
    let Some(host) = draft.host_entity(host_type_id, host_id) else {
        return 0;
    };
    let mut count = 0usize;
    let mut seen_knots: HashSet<&str> = HashSet::new();
    for seg in &host.segments {
        if let Some(knot_ids) = topo.knots_by_shaft.get(&seg.id) {
            for kid in knot_ids {
                if seen_knots.insert(kid.as_str()) {
                    if let Some(members) = topo.hosted_by_knot.get(kid) {
                        count += members.len();
                    }
                }
            }
        }
    }
    if let Some(knot_ids) = topo.knots_by_shaft.get(host_id) {
        for kid in knot_ids {
            if seen_knots.insert(kid.as_str()) {
                if let Some(members) = topo.hosted_by_knot.get(kid) {
                    count += members.len();
                }
            }
        }
    }
    count
}

#[derive(Clone, Debug)]
pub struct HostedMemberInfo {
    pub id: String,
    pub model_id: String,
    pub type_id: &'static str,
    pub origin: Option<String>,
    pub segment_ids: Vec<String>,
    pub tip: Option<Vec3>,
    pub tip_diameter_mm: Option<f64>,
}

#[derive(Clone, Debug, Default)]
pub struct DraftTopologyIndex {
    pub knots_by_shaft: HashMap<String, Vec<String>>,
    pub hosted_by_knot: HashMap<String, Vec<HostedMemberInfo>>,
    pub segment_to_host: HashMap<String, String>,
    pub braced_knot_ids: HashSet<String>,
    pub kickstand_knot_ids: HashSet<String>,
    pub kickstand_shaft_ids: HashSet<String>,
    pub kickstand_root_ids: HashSet<String>,
}

const TRUNK_GRID_CELL_MM: f64 = 8.0;

#[derive(Clone, Debug)]
struct TrunkSegmentGridEntry {
    host_id: String,
    seg_id: String,
    start: Vec3,
    end: Vec3,
    diameter: f64,
}

#[derive(Clone, Debug, Default)]
struct TrunkSegmentGrid {
    entries: Vec<TrunkSegmentGridEntry>,
    buckets: HashMap<(i64, i64), Vec<usize>>,
}

impl TrunkSegmentGrid {
    fn build(draft: &NativeDraft) -> Self {
        let mut entries = Vec::new();
        let mut buckets: HashMap<(i64, i64), Vec<usize>> = HashMap::new();
        for (host_id, entity) in draft.trunks.iter() {
            if entity.origin.as_deref() == Some(NEAR_PLATE_ORIGIN) {
                continue;
            }
            for seg in &entity.segments {
                let Some((start, end)) = draft.host_segment_span(entity, seg) else {
                    continue;
                };
                let diameter = segment_diameter_or(seg.diameter, 1.0);
                let idx = entries.len();
                entries.push(TrunkSegmentGridEntry {
                    host_id: host_id.to_string(),
                    seg_id: seg.id.clone(),
                    start,
                    end,
                    diameter,
                });
                let cx0 = (start.x.min(end.x) / TRUNK_GRID_CELL_MM).floor() as i64;
                let cx1 = (start.x.max(end.x) / TRUNK_GRID_CELL_MM).floor() as i64;
                let cy0 = (start.y.min(end.y) / TRUNK_GRID_CELL_MM).floor() as i64;
                let cy1 = (start.y.max(end.y) / TRUNK_GRID_CELL_MM).floor() as i64;
                for cx in cx0..=cx1 {
                    for cy in cy0..=cy1 {
                        buckets.entry((cx, cy)).or_default().push(idx);
                    }
                }
            }
        }
        Self { entries, buckets }
    }

    fn query_near(&self, near: Vec3, radius_mm: f64) -> Vec<FanShaftPointDto> {
        let cx0 = ((near.x - radius_mm) / TRUNK_GRID_CELL_MM).floor() as i64;
        let cx1 = ((near.x + radius_mm) / TRUNK_GRID_CELL_MM).floor() as i64;
        let cy0 = ((near.y - radius_mm) / TRUNK_GRID_CELL_MM).floor() as i64;
        let cy1 = ((near.y + radius_mm) / TRUNK_GRID_CELL_MM).floor() as i64;
        let mut matched: Vec<usize> = Vec::new();
        TRUNK_GRID_SEEN.with(|cell| {
            let mut state = cell.borrow_mut();
            let (ref mut seen, ref mut stamp) = *state;
            let mut next_stamp = stamp.wrapping_add(1);
            if next_stamp == 0 {
                seen.fill(0);
                next_stamp = 1;
            }
            *stamp = next_stamp;
            if seen.len() < self.entries.len() {
                seen.resize(self.entries.len(), 0);
            }
            for cx in cx0..=cx1 {
                for cy in cy0..=cy1 {
                    if let Some(bucket) = self.buckets.get(&(cx, cy)) {
                        for &idx in bucket {
                            if seen[idx] != next_stamp {
                                seen[idx] = next_stamp;
                                matched.push(idx);
                            }
                        }
                    }
                }
            }
        });
        matched.sort_unstable();
        let radius_sq = radius_mm * radius_mm;
        let mut out = Vec::with_capacity(matched.len() * (SHAFT_SAMPLES_PER_SEGMENT + 1));
        for idx in matched {
            let e = &self.entries[idx];
            let sx = e.end.x - e.start.x;
            let sy = e.end.y - e.start.y;
            let len_sq = sx * sx + sy * sy;
            let t = if len_sq > 1e-9 {
                (((near.x - e.start.x) * sx + (near.y - e.start.y) * sy) / len_sq)
                    .min(1.0)
                    .max(0.0)
            } else {
                0.0
            };
            let dx = e.start.x + sx * t - near.x;
            let dy = e.start.y + sy * t - near.y;
            if dx * dx + dy * dy > radius_sq {
                continue;
            }
            for i in 0..=SHAFT_SAMPLES_PER_SEGMENT {
                let st = i as f64 / SHAFT_SAMPLES_PER_SEGMENT as f64;
                out.push(FanShaftPointDto {
                    host_type_id: "trunk".to_string(),
                    host_id: e.host_id.clone(),
                    segment_id: Some(e.seg_id.clone()),
                    t: Some(st),
                    pos: Vec3::new(
                        e.start.x + (e.end.x - e.start.x) * st,
                        e.start.y + (e.end.y - e.start.y) * st,
                        e.start.z + (e.end.z - e.start.z) * st,
                    ),
                    diameter: e.diameter,
                });
            }
        }
        out
    }
}

#[derive(Debug)]
pub struct NativeDraft {
    pub roots: OrderedMap<RootEntity>,
    pub knots: OrderedMap<KnotEntity>,
    pub trunks: OrderedMap<HostEntity>,
    pub branches: OrderedMap<HostEntity>,
    pub sticks: OrderedMap<HostEntity>,
    pub twigs: OrderedMap<HostEntity>,
    pub leaves: OrderedMap<LeafEntity>,
    pub braces: OrderedMap<BraceEntity>,
    pub kickstands: OrderedMap<KickstandEntity>,
    draft_id: u64,
    version: u64,
    revision: u64,
    trunk_grid_rev: u64,
    leaf_path_cache: RwLock<Option<(u64, LeafPathIndex)>>,
    topology_cache: RwLock<Option<(u64, DraftTopologyIndex)>>,
    taper_path_cache: RwLock<Option<(u64, super::geometry::TaperPathIndex)>>,
    trunk_segment_grid_cache: RwLock<Option<(u64, TrunkSegmentGrid)>>,
}

const _: fn() = || {
    fn assert_send_sync<T: Send + Sync>() {}
    assert_send_sync::<NativeDraft>();
};

impl Default for NativeDraft {
    fn default() -> Self {
        Self {
            roots: OrderedMap::default(),
            knots: OrderedMap::default(),
            trunks: OrderedMap::default(),
            branches: OrderedMap::default(),
            sticks: OrderedMap::default(),
            twigs: OrderedMap::default(),
            leaves: OrderedMap::default(),
            braces: OrderedMap::default(),
            kickstands: OrderedMap::default(),
            draft_id: next_draft_id(),
            version: 0,
            revision: 0,
            trunk_grid_rev: 0,
            leaf_path_cache: RwLock::new(None),
            topology_cache: RwLock::new(None),
            taper_path_cache: RwLock::new(None),
            trunk_segment_grid_cache: RwLock::new(None),
        }
    }
}

impl Clone for NativeDraft {
    fn clone(&self) -> Self {
        Self {
            roots: self.roots.clone(),
            knots: self.knots.clone(),
            trunks: self.trunks.clone(),
            branches: self.branches.clone(),
            sticks: self.sticks.clone(),
            twigs: self.twigs.clone(),
            leaves: self.leaves.clone(),
            braces: self.braces.clone(),
            kickstands: self.kickstands.clone(),
            draft_id: next_draft_id(),
            version: self.version,
            revision: self.revision,
            trunk_grid_rev: self.trunk_grid_rev,
            leaf_path_cache: RwLock::new(None),
            topology_cache: RwLock::new(None),
            taper_path_cache: RwLock::new(None),
            trunk_segment_grid_cache: RwLock::new(None),
        }
    }
}

impl NativeDraft {
    pub fn from_snapshot(snapshot: &DraftSnapshotDto) -> Self {
        let mut draft = Self::default();
        for root in &snapshot.roots {
            draft.roots.insert(root.id.clone(), root.clone());
        }
        for knot in &snapshot.knots {
            draft.knots.insert(knot.id.clone(), knot.clone());
        }
        for host in &snapshot.hosts.trunk {
            draft.trunks.insert(host.id.clone(), host.clone());
        }
        for host in &snapshot.hosts.branch {
            draft.branches.insert(host.id.clone(), host.clone());
        }
        for host in &snapshot.hosts.stick {
            draft.sticks.insert(host.id.clone(), host.clone());
        }
        for host in &snapshot.hosts.twig {
            draft.twigs.insert(host.id.clone(), host.clone());
        }
        for leaf in &snapshot.leaves {
            draft.leaves.insert(leaf.id.clone(), leaf.clone());
        }
        for brace in &snapshot.braces {
            draft.braces.insert(brace.id.clone(), brace.clone());
        }
        for kickstand in &snapshot.kickstands {
            draft.kickstands.insert(kickstand.id.clone(), kickstand.clone());
        }
        *draft.leaf_path_cache.get_mut().unwrap() = None;
        draft.touch();
        draft
    }

    /// Pre-build all four read-only spatial/topology indexes before entering a
    /// Rayon parallel wave so concurrent readers take uncontended read locks.
    pub fn warm_read_caches(&self) {
        let rev = self.revision;
        if self
            .topology_cache
            .read()
            .unwrap()
            .as_ref()
            .map_or(true, |(r, _)| *r != rev)
        {
            let topo = self.build_topology_index();
            *self.topology_cache.write().unwrap() = Some((rev, topo));
        }
        if self
            .leaf_path_cache
            .read()
            .unwrap()
            .as_ref()
            .map_or(true, |(r, _)| *r != rev)
        {
            let idx = self.build_leaf_path_index();
            *self.leaf_path_cache.write().unwrap() = Some((rev, idx));
        }
        if self
            .taper_path_cache
            .read()
            .unwrap()
            .as_ref()
            .map_or(true, |(r, _)| *r != rev)
        {
            let idx = super::geometry::build_taper_path_index(self);
            *self.taper_path_cache.write().unwrap() = Some((rev, idx));
        }
        let trunk_rev = self.trunk_grid_rev;
        if self
            .trunk_segment_grid_cache
            .read()
            .unwrap()
            .as_ref()
            .map_or(true, |(r, _)| *r != trunk_rev)
        {
            let grid = TrunkSegmentGrid::build(self);
            *self.trunk_segment_grid_cache.write().unwrap() = Some((trunk_rev, grid));
        }
    }

    pub fn clone_for_sync(&self) -> NativeDraft {
        self.clone()
    }

    pub fn draft_id(&self) -> u64 {
        self.draft_id
    }

    pub fn revision(&self) -> u64 {
        self.revision
    }

    pub fn version(&self) -> u64 {
        self.version
    }

    pub fn set_version(&mut self, version: u64) {
        self.version = version;
    }

    fn touch(&mut self) {
        self.revision = self.revision.wrapping_add(1);
    }

    // -----------------------------------------------------------------------
    // Raw mutation helpers (caller emits the corresponding delta op)
    // -----------------------------------------------------------------------

    fn advance_taper_rev(&self, prev_rev: u64) {
        let mut cache = self.taper_path_cache.write().unwrap();
        if let Some((rev, _)) = cache.as_mut() {
            if *rev == prev_rev {
                *rev = self.revision;
            } else {
                *cache = None;
            }
        }
    }

    fn advance_leaf_rev(&self, prev_rev: u64) {
        let mut cache = self.leaf_path_cache.write().unwrap();
        if let Some((rev, _)) = cache.as_mut() {
            if *rev == prev_rev {
                *rev = self.revision;
            } else {
                *cache = None;
            }
        }
    }

    fn advance_topology_rev(&self, prev_rev: u64) {
        let mut cache = self.topology_cache.write().unwrap();
        if let Some((rev, _)) = cache.as_mut() {
            if *rev == prev_rev {
                *rev = self.revision;
            } else {
                *cache = None;
            }
        }
    }

    fn taper_remove_id(&self, prev_rev: u64, id: &str) {
        let mut cache = self.taper_path_cache.write().unwrap();
        if let Some((rev, index)) = cache.as_mut() {
            if *rev != prev_rev {
                *cache = None;
                return;
            }
            index.remove_id(id);
            if index.dead_count > super::geometry::TAPER_PATH_COMPACT_THRESHOLD {
                *cache = None;
            } else {
                *rev = self.revision;
            }
        }
    }

    fn taper_upsert_leaf(&self, prev_rev: u64, id: &str) {
        let rec = self
            .leaves
            .get(id)
            .and_then(|leaf| super::geometry::build_taper_record_leaf(self, id, leaf));
        let mut cache = self.taper_path_cache.write().unwrap();
        if let Some((rev, index)) = cache.as_mut() {
            if *rev != prev_rev {
                *cache = None;
                return;
            }
            if let Some(rec) = rec {
                index.insert_record(rec);
            } else {
                index.remove_id(id);
            }
            if index.dead_count > super::geometry::TAPER_PATH_COMPACT_THRESHOLD {
                *cache = None;
            } else {
                *rev = self.revision;
            }
        }
    }

    fn taper_upsert_branch(&self, prev_rev: u64, id: &str) {
        let rec = self
            .branches
            .get(id)
            .and_then(|branch| super::geometry::build_taper_record_branch(self, id, branch));
        let mut cache = self.taper_path_cache.write().unwrap();
        if let Some((rev, index)) = cache.as_mut() {
            if *rev != prev_rev {
                *cache = None;
                return;
            }
            if let Some(rec) = rec {
                index.insert_record(rec);
            } else {
                index.remove_id(id);
            }
            if index.dead_count > super::geometry::TAPER_PATH_COMPACT_THRESHOLD {
                *cache = None;
            } else {
                *rev = self.revision;
            }
        }
    }

    fn taper_upsert_trunk(&self, prev_rev: u64, id: &str) {
        let rec = self
            .trunks
            .get(id)
            .and_then(|host| super::geometry::build_taper_record_host(self, id, host));
        let mut cache = self.taper_path_cache.write().unwrap();
        if let Some((rev, index)) = cache.as_mut() {
            if *rev != prev_rev {
                *cache = None;
                return;
            }
            if let Some(rec) = rec {
                index.insert_record(rec);
            } else {
                index.remove_id(id);
            }
            if index.dead_count > super::geometry::TAPER_PATH_COMPACT_THRESHOLD {
                *cache = None;
            } else {
                *rev = self.revision;
            }
        }
    }

    pub(crate) fn visit_taper_path_index(
        &self,
        min: Vec3,
        max: Vec3,
        f: impl FnMut(&super::geometry::TaperRecord) -> bool,
    ) -> bool {
        let revision = self.revision;
        {
            let cache = self.taper_path_cache.read().unwrap();
            if let Some((cached_rev, index)) = cache.as_ref() {
                if *cached_rev == revision {
                    return index.visit(min, max, f);
                }
            }
        }
        let index = super::geometry::build_taper_path_index(self);
        let result = index.visit(min, max, f);
        *self.taper_path_cache.write().unwrap() = Some((revision, index));
        result
    }

    /// Replace-if-exists semantics, matching `draftAddEntity` / `insert_leaf_raw`.
    pub fn insert_leaf_raw(&mut self, leaf: LeafEntity) {
        let id = leaf.id.clone();
        let new_knot_id = leaf.parent_knot_id.clone();
        let new_model_id = leaf.model_id.clone();
        let new_origin = leaf.origin.clone();
        let new_tip = leaf.contact_cone.pos;
        let new_tip_dia = leaf.contact_cone.profile.max_contact_diameter_mm;
        let prev_rev = self.revision;
        let old = self.leaves.insert(id.clone(), leaf);
        self.touch();
        self.taper_upsert_leaf(prev_rev, &id);
        self.index_upsert_leaf(prev_rev, &id);
        let mut cache = self.topology_cache.write().unwrap();
        if let Some((rev, topo)) = cache.as_mut() {
            if *rev != prev_rev {
                *cache = None;
                return;
            }
            if let Some(prev) = old {
                if !prev.parent_knot_id.is_empty() {
                    if let Some(list) = topo.hosted_by_knot.get_mut(&prev.parent_knot_id) {
                        list.retain(|m| m.id != id);
                    }
                }
            }
            if !new_knot_id.is_empty() {
                topo.hosted_by_knot
                    .entry(new_knot_id)
                    .or_default()
                    .push(HostedMemberInfo {
                        id,
                        model_id: new_model_id,
                        type_id: "leaf",
                        origin: new_origin,
                        segment_ids: Vec::new(),
                        tip: Some(new_tip),
                        tip_diameter_mm: new_tip_dia,
                    });
            }
            *rev = self.revision;
        }
    }

    pub fn remove_leaf_raw(&mut self, id: &str) -> Option<LeafEntity> {
        let removed = self.leaves.remove(id);
        if let Some(ref prev) = removed {
            let prev_rev = self.revision;
            self.touch();
            self.taper_remove_id(prev_rev, id);
            self.index_remove_id(prev_rev, id);
            let mut cache = self.topology_cache.write().unwrap();
            if let Some((rev, topo)) = cache.as_mut() {
                if *rev != prev_rev {
                    *cache = None;
                    return removed;
                }
                if !prev.parent_knot_id.is_empty() {
                    if let Some(list) = topo.hosted_by_knot.get_mut(&prev.parent_knot_id) {
                        list.retain(|m| m.id != id);
                    }
                }
                *rev = self.revision;
            }
        }
        removed
    }

    pub fn insert_branch_raw(&mut self, branch: HostEntity) {
        let id = branch.id.clone();
        let new_knot_id = branch.parent_knot_id.clone();
        let new_model_id = branch.model_id.clone().unwrap_or_default();
        let new_origin = branch.origin.clone();
        let new_tip = branch.contact_cone.as_ref().map(|c| c.pos);
        let new_tip_dia = branch
            .contact_cone
            .as_ref()
            .and_then(|c| c.profile.max_contact_diameter_mm);
        let new_segs: Vec<String> = branch.segments.iter().map(|s| s.id.clone()).collect();
        let prev_rev = self.revision;
        let old = self.branches.insert(id.clone(), branch);
        self.touch();
        self.taper_upsert_branch(prev_rev, &id);
        self.index_upsert_branch(prev_rev, &id);
        let mut cache = self.topology_cache.write().unwrap();
        if let Some((rev, topo)) = cache.as_mut() {
            if *rev != prev_rev {
                *cache = None;
                return;
            }
            if let Some(prev) = old {
                if let Some(pk) = prev.parent_knot_id.as_deref().filter(|s| !s.is_empty()) {
                    if let Some(list) = topo.hosted_by_knot.get_mut(pk) {
                        list.retain(|m| m.id != id);
                    }
                }
                for seg in &prev.segments {
                    topo.segment_to_host.remove(&seg.id);
                }
            }
            topo.segment_to_host.insert(id.clone(), id.clone());
            for seg_id in &new_segs {
                topo.segment_to_host.insert(seg_id.clone(), id.clone());
            }
            if let Some(nk) = new_knot_id.filter(|s| !s.is_empty()) {
                topo.hosted_by_knot
                    .entry(nk)
                    .or_default()
                    .push(HostedMemberInfo {
                        id,
                        model_id: new_model_id,
                        type_id: "branch",
                        origin: new_origin,
                        segment_ids: new_segs,
                        tip: new_tip,
                        tip_diameter_mm: new_tip_dia,
                    });
            }
            *rev = self.revision;
        }
    }

    pub fn remove_branch_raw(&mut self, id: &str) -> Option<HostEntity> {
        let removed = self.branches.remove(id);
        if let Some(ref prev) = removed {
            let prev_rev = self.revision;
            self.touch();
            self.taper_remove_id(prev_rev, id);
            self.index_remove_id(prev_rev, id);
            let mut cache = self.topology_cache.write().unwrap();
            if let Some((rev, topo)) = cache.as_mut() {
                if *rev != prev_rev {
                    *cache = None;
                    return removed;
                }
                if let Some(pk) = prev.parent_knot_id.as_deref().filter(|s| !s.is_empty()) {
                    if let Some(list) = topo.hosted_by_knot.get_mut(pk) {
                        list.retain(|m| m.id != id);
                    }
                }
                topo.segment_to_host.remove(id);
                for seg in &prev.segments {
                    topo.segment_to_host.remove(&seg.id);
                }
                *rev = self.revision;
            }
        }
        removed
    }

    pub fn insert_host_raw(&mut self, kind: &str, host: HostEntity) {
        let id = host.id.clone();
        match kind {
            "trunk" => {
                let new_segs: Vec<String> = host.segments.iter().map(|s| s.id.clone()).collect();
                let prev_rev = self.revision;
                let old = self.trunks.insert(id.clone(), host);
                self.touch();
                self.trunk_grid_rev = self.trunk_grid_rev.wrapping_add(1);
                self.taper_upsert_trunk(prev_rev, &id);
                self.index_upsert_trunk(prev_rev, &id);
                let mut cache = self.topology_cache.write().unwrap();
                if let Some((rev, topo)) = cache.as_mut() {
                    if *rev != prev_rev {
                        *cache = None;
                        return;
                    }
                    if let Some(prev) = old {
                        for seg in &prev.segments {
                            topo.segment_to_host.remove(&seg.id);
                        }
                    }
                    topo.segment_to_host.insert(id.clone(), id.clone());
                    for seg_id in new_segs {
                        topo.segment_to_host.insert(seg_id, id.clone());
                    }
                    *rev = self.revision;
                }
            }
            "branch" => {
                self.insert_branch_raw(host);
            }
            "stick" => {
                self.sticks.insert(id, host);
                self.touch();
                *self.taper_path_cache.get_mut().unwrap() = None;
            }
            "twig" => {
                self.twigs.insert(id, host);
                self.touch();
                *self.taper_path_cache.get_mut().unwrap() = None;
            }
            _ => {}
        }
    }

    pub fn remove_host_raw(&mut self, kind: &str, id: &str) -> Option<HostEntity> {
        if kind == "branch" {
            return self.remove_branch_raw(id);
        }
        let removed = match kind {
            "trunk" => self.trunks.remove(id),
            "stick" => self.sticks.remove(id),
            "twig" => self.twigs.remove(id),
            _ => return None,
        };
        if let Some(ref prev) = removed {
            let prev_rev = self.revision;
            self.touch();
            if kind == "trunk" {
                self.trunk_grid_rev = self.trunk_grid_rev.wrapping_add(1);
                self.taper_remove_id(prev_rev, id);
                self.index_remove_id(prev_rev, id);
                let mut cache = self.topology_cache.write().unwrap();
                if let Some((rev, topo)) = cache.as_mut() {
                    if *rev != prev_rev {
                        *cache = None;
                        return removed;
                    }
                    topo.segment_to_host.remove(id);
                    for seg in &prev.segments {
                        topo.segment_to_host.remove(&seg.id);
                    }
                    *rev = self.revision;
                }
            } else {
                *self.taper_path_cache.get_mut().unwrap() = None;
            }
        }
        removed
    }

    pub fn insert_brace_raw(&mut self, brace: BraceEntity) {
        self.braces.insert(brace.id.clone(), brace);
        self.touch();
        *self.topology_cache.get_mut().unwrap() = None;
        *self.taper_path_cache.get_mut().unwrap() = None;
    }

    pub fn remove_brace_raw(&mut self, id: &str) -> Option<BraceEntity> {
        let removed = self.braces.remove(id);
        if removed.is_some() {
            self.touch();
            *self.topology_cache.get_mut().unwrap() = None;
            *self.taper_path_cache.get_mut().unwrap() = None;
        }
        removed
    }

    pub fn insert_kickstand_raw(&mut self, kickstand: KickstandEntity) {
        self.kickstands.insert(kickstand.id.clone(), kickstand);
        self.touch();
        *self.topology_cache.get_mut().unwrap() = None;
        *self.taper_path_cache.get_mut().unwrap() = None;
    }

    pub fn remove_kickstand_raw(&mut self, id: &str) -> Option<KickstandEntity> {
        let removed = self.kickstands.remove(id);
        if removed.is_some() {
            self.touch();
            *self.topology_cache.get_mut().unwrap() = None;
            *self.taper_path_cache.get_mut().unwrap() = None;
        }
        removed
    }

    /// Replace-if-exists semantics, matching `draftAddPrimitive('knots', ...)`.
    pub fn insert_knot_raw(&mut self, knot: KnotEntity) {
        let id = knot.id.clone();
        let new_shaft = knot.parent_shaft_id.clone();
        let new_pos = knot.pos;
        let prev_rev = self.revision;
        let old = self.knots.insert(id.clone(), knot);
        let unchanged_geometry = match &old {
            None => true,
            Some(prev) => prev.pos == new_pos && prev.parent_shaft_id == new_shaft,
        };
        self.touch();
        if unchanged_geometry {
            self.advance_taper_rev(prev_rev);
            self.advance_leaf_rev(prev_rev);
        } else {
            *self.taper_path_cache.get_mut().unwrap() = None;
            *self.leaf_path_cache.get_mut().unwrap() = None;
        }
        let mut cache = self.topology_cache.write().unwrap();
        if let Some((rev, topo)) = cache.as_mut() {
            if *rev != prev_rev {
                *cache = None;
                return;
            }
            if let Some(prev) = old {
                if let Some(list) = topo.knots_by_shaft.get_mut(&prev.parent_shaft_id) {
                    list.retain(|k| k != &id);
                }
            }
            topo.knots_by_shaft
                .entry(new_shaft)
                .or_default()
                .push(id);
            *rev = self.revision;
        }
    }

    pub fn remove_knot_raw(&mut self, id: &str) -> Option<KnotEntity> {
        let prev_rev = self.revision;
        let unreferenced = {
            let cache = self.topology_cache.read().unwrap();
            match cache.as_ref() {
                Some((rev, topo)) if *rev == prev_rev => {
                    !topo.hosted_by_knot.get(id).is_some_and(|list| !list.is_empty())
                        && !topo.braced_knot_ids.contains(id)
                }
                _ => false,
            }
        };
        let removed = self.knots.remove(id);
        if let Some(ref prev) = removed {
            self.touch();
            if unreferenced {
                self.advance_taper_rev(prev_rev);
                self.advance_leaf_rev(prev_rev);
            } else {
                *self.taper_path_cache.get_mut().unwrap() = None;
                *self.leaf_path_cache.get_mut().unwrap() = None;
            }
            let mut cache = self.topology_cache.write().unwrap();
            if let Some((rev, topo)) = cache.as_mut() {
                if *rev != prev_rev {
                    *cache = None;
                    return removed;
                }
                if let Some(list) = topo.knots_by_shaft.get_mut(&prev.parent_shaft_id) {
                    list.retain(|k| k != id);
                }
                *rev = self.revision;
            }
        }
        removed
    }

    pub fn insert_root_raw(&mut self, root: RootEntity) {
        let new_pos = root.pos;
        let new_disk = root.disk_height;
        let new_cone = root.cone_height;
        let prev_rev = self.revision;
        let old = self.roots.insert(root.id.clone(), root);
        let unchanged = old.as_ref().map_or(true, |prev| {
            prev.pos == new_pos && prev.disk_height == new_disk && prev.cone_height == new_cone
        });
        self.touch();
        if unchanged {
            self.advance_taper_rev(prev_rev);
            self.advance_leaf_rev(prev_rev);
        } else {
            self.trunk_grid_rev = self.trunk_grid_rev.wrapping_add(1);
            *self.taper_path_cache.get_mut().unwrap() = None;
            *self.leaf_path_cache.get_mut().unwrap() = None;
        }
        self.advance_topology_rev(prev_rev);
    }

    pub fn remove_root_raw(&mut self, id: &str) -> Option<RootEntity> {
        let removed = self.roots.remove(id);
        if removed.is_some() {
            let prev_rev = self.revision;
            self.touch();
            let referenced = self
                .trunks
                .values()
                .any(|t| t.root_id.as_deref() == Some(id));
            if !referenced {
                self.advance_taper_rev(prev_rev);
                self.advance_leaf_rev(prev_rev);
            } else {
                *self.taper_path_cache.get_mut().unwrap() = None;
                *self.leaf_path_cache.get_mut().unwrap() = None;
            }
            self.advance_topology_rev(prev_rev);
        }
        removed
    }

    // -----------------------------------------------------------------------
    // Sync delta application (JS draft mutation log -> native mirror)
    // -----------------------------------------------------------------------

    pub fn validate_and_apply_sync_ops(
        &mut self,
        ops: &[DeltaOpDto],
        tip_index: &mut TipSpatialIndex,
        settings: &SessionSettings,
    ) -> Result<(), String> {
        if ops.is_empty() {
            return Ok(());
        }
        enum ParsedOp {
            AddOrReplaceLeaf { id: String, leaf: LeafEntity, type_id: &'static str },
            AddOrReplaceHost { id: String, kind: &'static str, host: HostEntity },
            AddOrReplaceBrace { id: String, brace: BraceEntity },
            AddOrReplaceKickstand { id: String, kickstand: KickstandEntity },
            RemoveEntity { id: String, collection: EntityCollection },
            AddOrReplaceRoot { root: RootEntity },
            AddOrReplaceKnot { knot: KnotEntity },
            RemoveRoot { id: String },
            RemoveKnot { id: String },
        }

        // Phase 1: validate and parse every op before touching `self` or
        // `tip_index`, keeping atomic error semantics with zero draft cloning.
        let mut parsed: Vec<ParsedOp> = Vec::with_capacity(ops.len());
        let mut added: HashSet<(&'static str, String)> = HashSet::new();
        let mut removed: HashSet<(&'static str, String)> = HashSet::new();

        let exists_after = |coll_key: &'static str,
                            id: &str,
                            base_exists: bool,
                            added: &HashSet<(&'static str, String)>,
                            removed: &HashSet<(&'static str, String)>|
         -> bool {
            let k = (coll_key, id.to_string());
            if added.contains(&k) {
                true
            } else if removed.contains(&k) {
                false
            } else {
                base_exists
            }
        };

        for op in ops {
            if matches!(op.kind.as_str(), "addEntity" | "replaceEntity" | "removeEntity")
                && is_stump_entity_op(op)
            {
                // Stumps are not part of the native snapshot model. The JS
                // sync stream still advances its draft version across stump
                // mutations, so ignore their add/replace/remove ops here
                // without failing the whole atomic sync batch.
                continue;
            }
            match op.kind.as_str() {
                "addEntity" | "replaceEntity" => {
                    let replace = op.kind == "replaceEntity";
                    let collection = resolve_entity_collection(op)?;
                    let ckey = collection.key();
                    if replace
                        && !exists_after(ckey, &op.id, self.entity_exists(collection, &op.id), &added, &removed)
                    {
                        return Err(format!(
                            "replaceEntity: unknown id '{}' in collection '{ckey}'",
                            op.id
                        ));
                    }
                    let value = op
                        .entity
                        .as_ref()
                        .ok_or_else(|| format!("{} '{}' missing entity payload", op.kind, op.id))?;
                    let type_id = collection.type_id();
                    let pop = match collection {
                        EntityCollection::Leaves => {
                            let mut leaf: LeafEntity = serde_json::from_value(value.clone())
                                .map_err(|error| format!("invalid leaf '{}': {error}", op.id))?;
                            if leaf.id != op.id {
                                return Err(format!(
                                    "leaf entity id '{}' does not match op id '{}'",
                                    leaf.id, op.id
                                ));
                            }
                            if !replace {
                                stamp_leaf(&mut leaf, type_id);
                            }
                            ParsedOp::AddOrReplaceLeaf {
                                id: op.id.clone(),
                                leaf,
                                type_id,
                            }
                        }
                        EntityCollection::Branches
                        | EntityCollection::Trunks
                        | EntityCollection::Sticks
                        | EntityCollection::Twigs => {
                            let mut host: HostEntity = serde_json::from_value(value.clone())
                                .map_err(|error| format!("invalid {type_id} '{}': {error}", op.id))?;
                            self.check_host_id(&host, op, type_id)?;
                            if !replace {
                                stamp_host(&mut host, type_id);
                            }
                            ParsedOp::AddOrReplaceHost {
                                id: op.id.clone(),
                                kind: type_id,
                                host,
                            }
                        }
                        EntityCollection::Braces => {
                            let brace: BraceEntity = serde_json::from_value(value.clone())
                                .map_err(|error| format!("invalid brace '{}': {error}", op.id))?;
                            if brace.id != op.id {
                                return Err(format!(
                                    "brace entity id '{}' does not match op id '{}'",
                                    brace.id, op.id
                                ));
                            }
                            ParsedOp::AddOrReplaceBrace {
                                id: op.id.clone(),
                                brace,
                            }
                        }
                        EntityCollection::Kickstands => {
                            let kickstand: KickstandEntity = serde_json::from_value(value.clone())
                                .map_err(|error| format!("invalid kickstand '{}': {error}", op.id))?;
                            if kickstand.id != op.id {
                                return Err(format!(
                                    "kickstand entity id '{}' does not match op id '{}'",
                                    kickstand.id, op.id
                                ));
                            }
                            ParsedOp::AddOrReplaceKickstand {
                                id: op.id.clone(),
                                kickstand,
                            }
                        }
                    };
                    removed.remove(&(ckey, op.id.clone()));
                    added.insert((ckey, op.id.clone()));
                    parsed.push(pop);
                }
                "removeEntity" => {
                    let collection = resolve_entity_collection(op)?;
                    let ckey = collection.key();
                    if !exists_after(ckey, &op.id, self.entity_exists(collection, &op.id), &added, &removed) {
                        return Err(format!(
                            "removeEntity: unknown id '{}' in collection '{ckey}'",
                            op.id
                        ));
                    }
                    added.remove(&(ckey, op.id.clone()));
                    removed.insert((ckey, op.id.clone()));
                    parsed.push(ParsedOp::RemoveEntity {
                        id: op.id.clone(),
                        collection,
                    });
                }
                "addPrimitive" | "replacePrimitive" | "removePrimitive" => {
                    let key = op
                        .collection_key
                        .as_deref()
                        .ok_or_else(|| format!("{} '{}' missing collectionKey", op.kind, op.id))?;
                    let ckey: &'static str = match key {
                        "roots" => "roots",
                        "knots" => "knots",
                        other => {
                            return Err(format!(
                                "{}: unsupported primitive collection '{other}'",
                                op.kind
                            ));
                        }
                    };
                    let base_exists = if ckey == "roots" {
                        self.roots.contains_key(&op.id)
                    } else {
                        self.knots.contains_key(&op.id)
                    };
                    if op.kind == "removePrimitive" {
                        if !exists_after(ckey, &op.id, base_exists, &added, &removed) {
                            return Err(format!(
                                "removePrimitive: unknown id '{}' in collection '{ckey}'",
                                op.id
                            ));
                        }
                        added.remove(&(ckey, op.id.clone()));
                        removed.insert((ckey, op.id.clone()));
                        parsed.push(if ckey == "roots" {
                            ParsedOp::RemoveRoot { id: op.id.clone() }
                        } else {
                            ParsedOp::RemoveKnot { id: op.id.clone() }
                        });
                    } else {
                        if op.kind == "replacePrimitive"
                            && !exists_after(ckey, &op.id, base_exists, &added, &removed)
                        {
                            return Err(format!(
                                "replacePrimitive: unknown id '{}' in collection '{ckey}'",
                                op.id
                            ));
                        }
                        let value = op
                            .entity
                            .as_ref()
                            .ok_or_else(|| format!("{} '{}' missing entity payload", op.kind, op.id))?;
                        let pop = if ckey == "roots" {
                            let root = parse_root_value(value)?;
                            if root.id != op.id {
                                return Err(format!(
                                    "root entity id '{}' does not match op id '{}'",
                                    root.id, op.id
                                ));
                            }
                            ParsedOp::AddOrReplaceRoot { root }
                        } else {
                            let knot: KnotEntity = serde_json::from_value(value.clone())
                                .map_err(|error| format!("invalid knot '{}': {error}", op.id))?;
                            if knot.id != op.id {
                                return Err(format!(
                                    "knot entity id '{}' does not match op id '{}'",
                                    knot.id, op.id
                                ));
                            }
                            ParsedOp::AddOrReplaceKnot { knot }
                        };
                        removed.remove(&(ckey, op.id.clone()));
                        added.insert((ckey, op.id.clone()));
                        parsed.push(pop);
                    }
                }
                "invalidate" => return Err("draft invalidate requires reset_draft".to_string()),
                other => return Err(format!("unsupported delta op kind '{other}'")),
            }
        }

        // Phase 2: apply in place using incremental index-preserving mutators.
        for pop in parsed {
            match pop {
                ParsedOp::AddOrReplaceLeaf { id, leaf, type_id } => {
                    self.insert_leaf_raw(leaf);
                    if let Some(ev) = self.entity_json_for_tip_index(type_id, &id) {
                        tip_index.register_entity_json(type_id, &ev, settings.tip_contact_diameter_mm);
                    }
                }
                ParsedOp::AddOrReplaceHost { id, kind, host } => {
                    self.insert_host_raw(kind, host);
                    if let Some(ev) = self.entity_json_for_tip_index(kind, &id) {
                        tip_index.register_entity_json(kind, &ev, settings.tip_contact_diameter_mm);
                    }
                }
                ParsedOp::AddOrReplaceBrace { id, brace } => {
                    self.braces.insert(id.clone(), brace);
                    self.touch();
                    *self.topology_cache.get_mut().unwrap() = None;
                    *self.taper_path_cache.get_mut().unwrap() = None;
                    *self.leaf_path_cache.get_mut().unwrap() = None;
                    if let Some(ev) = self.entity_json_for_tip_index("brace", &id) {
                        tip_index.register_entity_json("brace", &ev, settings.tip_contact_diameter_mm);
                    }
                }
                ParsedOp::AddOrReplaceKickstand { id, kickstand } => {
                    self.kickstands.insert(id.clone(), kickstand);
                    self.touch();
                    *self.topology_cache.get_mut().unwrap() = None;
                    *self.taper_path_cache.get_mut().unwrap() = None;
                    if let Some(ev) = self.entity_json_for_tip_index("kickstand", &id) {
                        tip_index.register_entity_json(
                            "kickstand",
                            &ev,
                            settings.tip_contact_diameter_mm,
                        );
                    }
                }
                ParsedOp::RemoveEntity { id, collection } => {
                    match collection {
                        EntityCollection::Leaves => {
                            let _ = self.remove_leaf_raw(&id);
                        }
                        EntityCollection::Branches => {
                            let _ = self.remove_branch_raw(&id);
                        }
                        EntityCollection::Trunks => {
                            let _ = self.remove_host_raw("trunk", &id);
                        }
                        EntityCollection::Sticks => {
                            let _ = self.remove_host_raw("stick", &id);
                        }
                        EntityCollection::Twigs => {
                            let _ = self.remove_host_raw("twig", &id);
                        }
                        EntityCollection::Braces => {
                            let _ = self.remove_brace_raw(&id);
                        }
                        EntityCollection::Kickstands => {
                            let _ = self.remove_kickstand_raw(&id);
                        }
                    }
                    tip_index.remove_by_entity_id(&id);
                }
                ParsedOp::AddOrReplaceRoot { root } => {
                    self.insert_root_raw(root);
                }
                ParsedOp::AddOrReplaceKnot { knot } => {
                    self.insert_knot_raw(knot);
                }
                ParsedOp::RemoveRoot { id } => {
                    let _ = self.remove_root_raw(&id);
                }
                ParsedOp::RemoveKnot { id } => {
                    let _ = self.remove_knot_raw(&id);
                }
            }
        }
        Ok(())
    }

    pub fn apply_sync_op(
        &mut self,
        op: &DeltaOpDto,
        _settings: &SessionSettings,
    ) -> Result<(), String> {
        match op.kind.as_str() {
            "addEntity" if is_stump_entity_op(op) => Ok(()),
            "replaceEntity" if is_stump_entity_op(op) => Ok(()),
            "removeEntity" if is_stump_entity_op(op) => Ok(()),
            "addEntity" => self.apply_entity_op(op, false),
            "replaceEntity" => self.apply_entity_op(op, true),
            "removeEntity" => self.apply_remove_entity(op),
            "addPrimitive" => self.apply_primitive_op(op, PrimitiveMode::Add),
            "replacePrimitive" => self.apply_primitive_op(op, PrimitiveMode::Replace),
            "removePrimitive" => self.apply_primitive_op(op, PrimitiveMode::Remove),
            "invalidate" => Err("draft invalidate requires reset_draft".to_string()),
            other => Err(format!("unsupported delta op kind '{other}'")),
        }
    }

    fn apply_entity_op(&mut self, op: &DeltaOpDto, replace: bool) -> Result<(), String> {
        let collection = resolve_entity_collection(op)?;
        if replace && !self.entity_exists(collection, &op.id) {
            return Err(format!(
                "replaceEntity: unknown id '{}' in collection '{}'",
                op.id,
                collection.key()
            ));
        }
        let value = op
            .entity
            .as_ref()
            .ok_or_else(|| format!("{} '{}' missing entity payload", op.kind, op.id))?;
        let type_id = collection.type_id();
        match collection {
            EntityCollection::Leaves => {
                let mut leaf: LeafEntity = serde_json::from_value(value.clone())
                    .map_err(|error| format!("invalid leaf '{}': {error}", op.id))?;
                if leaf.id != op.id {
                    return Err(format!(
                        "leaf entity id '{}' does not match op id '{}'",
                        leaf.id, op.id
                    ));
                }
                if !replace {
                    stamp_leaf(&mut leaf, type_id);
                }
                self.leaves.insert(op.id.clone(), leaf);
            }
            EntityCollection::Branches => {
                let mut host: HostEntity = serde_json::from_value(value.clone())
                    .map_err(|error| format!("invalid branch '{}': {error}", op.id))?;
                self.check_host_id(&host, op, "branch")?;
                if !replace {
                    stamp_host(&mut host, type_id);
                }
                self.branches.insert(op.id.clone(), host);
            }
            EntityCollection::Trunks => {
                let mut host: HostEntity = serde_json::from_value(value.clone())
                    .map_err(|error| format!("invalid trunk '{}': {error}", op.id))?;
                self.check_host_id(&host, op, "trunk")?;
                if !replace {
                    stamp_host(&mut host, type_id);
                }
                self.trunks.insert(op.id.clone(), host);
                self.trunk_grid_rev = self.trunk_grid_rev.wrapping_add(1);
            }
            EntityCollection::Sticks => {
                let mut host: HostEntity = serde_json::from_value(value.clone())
                    .map_err(|error| format!("invalid stick '{}': {error}", op.id))?;
                self.check_host_id(&host, op, "stick")?;
                if !replace {
                    stamp_host(&mut host, type_id);
                }
                self.sticks.insert(op.id.clone(), host);
            }
            EntityCollection::Twigs => {
                let mut host: HostEntity = serde_json::from_value(value.clone())
                    .map_err(|error| format!("invalid twig '{}': {error}", op.id))?;
                self.check_host_id(&host, op, "twig")?;
                if !replace {
                    stamp_host(&mut host, type_id);
                }
                self.twigs.insert(op.id.clone(), host);
            }
            EntityCollection::Braces => {
                let brace: BraceEntity = serde_json::from_value(value.clone())
                    .map_err(|error| format!("invalid brace '{}': {error}", op.id))?;
                if brace.id != op.id {
                    return Err(format!(
                        "brace entity id '{}' does not match op id '{}'",
                        brace.id, op.id
                    ));
                }
                self.braces.insert(op.id.clone(), brace);
            }
            EntityCollection::Kickstands => {
                let kickstand: KickstandEntity = serde_json::from_value(value.clone())
                    .map_err(|error| format!("invalid kickstand '{}': {error}", op.id))?;
                if kickstand.id != op.id {
                    return Err(format!(
                        "kickstand entity id '{}' does not match op id '{}'",
                        kickstand.id, op.id
                    ));
                }
                self.kickstands.insert(op.id.clone(), kickstand);
            }
        }
        self.touch();
        Ok(())
    }

    fn check_host_id(&self, host: &HostEntity, op: &DeltaOpDto, label: &str) -> Result<(), String> {
        if host.id != op.id {
            return Err(format!(
                "{label} entity id '{}' does not match op id '{}'",
                host.id, op.id
            ));
        }
        Ok(())
    }

    fn apply_remove_entity(&mut self, op: &DeltaOpDto) -> Result<(), String> {
        let collection = resolve_entity_collection(op)?;
        if !self.entity_exists(collection, &op.id) {
            return Err(format!(
                "removeEntity: unknown id '{}' in collection '{}'",
                op.id,
                collection.key()
            ));
        }
        match collection {
            EntityCollection::Leaves => {
                self.leaves.remove(&op.id);
            }
            EntityCollection::Branches => {
                self.branches.remove(&op.id);
            }
            EntityCollection::Trunks => {
                self.trunks.remove(&op.id);
                self.trunk_grid_rev = self.trunk_grid_rev.wrapping_add(1);
            }
            EntityCollection::Sticks => {
                self.sticks.remove(&op.id);
            }
            EntityCollection::Twigs => {
                self.twigs.remove(&op.id);
            }
            EntityCollection::Braces => {
                self.braces.remove(&op.id);
            }
            EntityCollection::Kickstands => {
                self.kickstands.remove(&op.id);
            }
        }
        self.touch();
        Ok(())
    }

    fn entity_exists(&self, collection: EntityCollection, id: &str) -> bool {
        match collection {
            EntityCollection::Leaves => self.leaves.contains_key(id),
            EntityCollection::Branches => self.branches.contains_key(id),
            EntityCollection::Trunks => self.trunks.contains_key(id),
            EntityCollection::Sticks => self.sticks.contains_key(id),
            EntityCollection::Twigs => self.twigs.contains_key(id),
            EntityCollection::Braces => self.braces.contains_key(id),
            EntityCollection::Kickstands => self.kickstands.contains_key(id),
        }
    }

    fn apply_primitive_op(&mut self, op: &DeltaOpDto, mode: PrimitiveMode) -> Result<(), String> {
        let key = op
            .collection_key
            .as_deref()
            .ok_or_else(|| format!("{} '{}' missing collectionKey", op.kind, op.id))?;
        if key != "roots" && key != "knots" {
            return Err(format!(
                "{}: unsupported primitive collection '{key}'",
                op.kind
            ));
        }
        let exists = if key == "roots" {
            self.roots.contains_key(&op.id)
        } else {
            self.knots.contains_key(&op.id)
        };
        if mode == PrimitiveMode::Remove {
            if !exists {
                return Err(format!(
                    "removePrimitive: unknown id '{}' in collection '{key}'",
                    op.id
                ));
            }
            if key == "roots" {
                self.roots.remove(&op.id);
                self.trunk_grid_rev = self.trunk_grid_rev.wrapping_add(1);
            } else {
                self.knots.remove(&op.id);
            }
            self.touch();
            return Ok(());
        }
        if mode == PrimitiveMode::Replace && !exists {
            return Err(format!(
                "replacePrimitive: unknown id '{}' in collection '{key}'",
                op.id
            ));
        }
        let value = op
            .entity
            .as_ref()
            .ok_or_else(|| format!("{} '{}' missing entity payload", op.kind, op.id))?;
        if key == "roots" {
            let root = parse_root_value(value)?;
            if root.id != op.id {
                return Err(format!(
                    "root entity id '{}' does not match op id '{}'",
                    root.id, op.id
                ));
            }
            self.roots.insert(op.id.clone(), root);
            self.trunk_grid_rev = self.trunk_grid_rev.wrapping_add(1);
        } else {
            let knot: KnotEntity = serde_json::from_value(value.clone())
                .map_err(|error| format!("invalid knot '{}': {error}", op.id))?;
            if knot.id != op.id {
                return Err(format!(
                    "knot entity id '{}' does not match op id '{}'",
                    knot.id, op.id
                ));
            }
            self.knots.insert(op.id.clone(), knot);
        }
        self.touch();
        Ok(())
    }

    // -----------------------------------------------------------------------
    // Entity access and geometry helpers
    // -----------------------------------------------------------------------

    pub fn host_entity(&self, host_type_id: &str, host_id: &str) -> Option<&HostEntity> {
        match host_type_id {
            "trunk" => self.trunks.get(host_id),
            "branch" => self.branches.get(host_id),
            "stick" => self.sticks.get(host_id),
            "twig" => self.twigs.get(host_id),
            _ => None,
        }
    }

    pub fn root_pos(&self, root_id: &str) -> Option<Vec3> {
        self.roots.get(root_id).map(|root| root.pos)
    }

    /// Exact port of `hostSegmentSpan` (`autoPlace.ts:5801`).
    pub fn host_segment_span(
        &self,
        host: &HostEntity,
        seg: &SegmentEntity,
    ) -> Option<(Vec3, Vec3)> {
        let root = host
            .root_id
            .as_deref()
            .and_then(|root_id| self.roots.get(root_id));
        let parent_knot = host
            .parent_knot_id
            .as_deref()
            .and_then(|knot_id| self.knots.get(knot_id));
        let start = seg
            .bottom_joint
            .as_ref()
            .map(|joint| joint.pos)
            .or_else(|| {
                root.map(|root| {
                    Vec3::new(
                        root.pos.x,
                        root.pos.y,
                        root.pos.z + root.disk_height + root.cone_height,
                    )
                })
            })
            .or_else(|| parent_knot.map(|knot| knot.pos));
        let end = seg
            .top_joint
            .as_ref()
            .map(|joint| joint.pos)
            .or_else(|| host.contact_cone.as_ref().map(|cone| cone.pos));
        match (start, end) {
            (Some(start), Some(end)) => Some((start, end)),
            _ => None,
        }
    }

    /// Exact port of `countAttachmentsOnHost` (`autoPlace.ts:1586`): counts
    /// hosted leaf + branch members whose parent knot rides this host shaft.
    pub fn count_attachments_on_host(&self, host_type_id: &str, host_id: &str) -> usize {
        let revision = self.revision;
        {
            let cache = self.topology_cache.read().unwrap();
            if let Some((cached_revision, topo)) = cache.as_ref() {
                if *cached_revision == revision {
                    return topo_count_attachments(self, topo, host_type_id, host_id);
                }
            }
        }
        let topo = self.build_topology_index();
        let count = topo_count_attachments(self, &topo, host_type_id, host_id);
        *self.topology_cache.write().unwrap() = Some((revision, topo));
        count
    }

    /// Collect fan siblings only for the given `host_ids` using `DraftTopologyIndex`.
    pub fn fan_siblings_for_hosts(
        &self,
        model_id: &str,
        host_ids: &HashSet<&str>,
    ) -> HashMap<String, Vec<FanSiblingEntry>> {
        let mut map: HashMap<String, Vec<FanSiblingEntry>> = HashMap::new();
        self.with_topology_index(|topo| {
            for &host_id in host_ids {
                let Some(host) = self.trunks.get(host_id) else {
                    continue;
                };
                let mut seen_knots: HashSet<&str> = HashSet::new();
                let mut visit_shaft = |shaft_id: &str| {
                    let Some(knot_ids) = topo.knots_by_shaft.get(shaft_id) else {
                        return;
                    };
                    for kid in knot_ids {
                        if !seen_knots.insert(kid.as_str()) {
                            continue;
                        }
                        let Some(knot) = self.knots.get(kid) else {
                            continue;
                        };
                        let Some(members) = topo.hosted_by_knot.get(kid) else {
                            continue;
                        };
                        for m in members {
                            if m.model_id != model_id {
                                continue;
                            }
                            let Some(tip) = m.tip else {
                                continue;
                            };
                            let ox = tip.x - knot.pos.x;
                            let oy = tip.y - knot.pos.y;
                            let o_len = hypot2(ox, oy);
                            if o_len < 1e-4 {
                                continue;
                            }
                            map.entry(host_id.to_string())
                                .or_default()
                                .push(FanSiblingEntry {
                                    member_id: m.id.clone(),
                                    z: knot.pos.z,
                                    ux: ox / o_len,
                                    uy: oy / o_len,
                                });
                        }
                    }
                };
                for seg in &host.segments {
                    visit_shaft(&seg.id);
                }
                visit_shaft(host_id);
            }
        });
        map
    }

    pub fn with_topology_index<R>(&self, f: impl FnOnce(&DraftTopologyIndex) -> R) -> R {
        let revision = self.revision;
        {
            let cache = self.topology_cache.read().unwrap();
            if let Some((cached_revision, topo)) = cache.as_ref() {
                if *cached_revision == revision {
                    return f(topo);
                }
            }
        }
        let topo = self.build_topology_index();
        let out = f(&topo);
        *self.topology_cache.write().unwrap() = Some((revision, topo));
        out
    }

    pub fn build_topology_index(&self) -> DraftTopologyIndex {
        let mut topo = DraftTopologyIndex::default();
        for (id, trunk) in self.trunks.iter() {
            topo.segment_to_host.insert(id.to_string(), id.to_string());
            for seg in &trunk.segments {
                topo.segment_to_host.insert(seg.id.clone(), id.to_string());
            }
        }
        for (id, branch) in self.branches.iter() {
            topo.segment_to_host.insert(id.to_string(), id.to_string());
            for seg in &branch.segments {
                topo.segment_to_host.insert(seg.id.clone(), id.to_string());
            }
        }
        for knot in self.knots.values() {
            topo.knots_by_shaft
                .entry(knot.parent_shaft_id.clone())
                .or_default()
                .push(knot.id.clone());
        }
        for (leaf_id, leaf) in self.leaves.iter() {
            if leaf.parent_knot_id.is_empty() {
                continue;
            }
            topo.hosted_by_knot
                .entry(leaf.parent_knot_id.clone())
                .or_default()
                .push(HostedMemberInfo {
                    id: leaf_id.to_string(),
                    model_id: leaf.model_id.clone(),
                    type_id: "leaf",
                    origin: leaf.origin.clone(),
                    segment_ids: Vec::new(),
                    tip: Some(leaf.contact_cone.pos),
                    tip_diameter_mm: leaf.contact_cone.profile.max_contact_diameter_mm,
                });
        }
        for (branch_id, branch) in self.branches.iter() {
            let Some(knot_id) = branch.parent_knot_id.as_deref() else {
                continue;
            };
            if knot_id.is_empty() {
                continue;
            }
            topo.hosted_by_knot
                .entry(knot_id.to_string())
                .or_default()
                .push(HostedMemberInfo {
                    id: branch_id.to_string(),
                    model_id: branch.model_id.clone().unwrap_or_default(),
                    type_id: "branch",
                    origin: branch.origin.clone(),
                    segment_ids: branch.segments.iter().map(|s| s.id.clone()).collect(),
                    tip: branch.contact_cone.as_ref().map(|c| c.pos),
                    tip_diameter_mm: branch
                        .contact_cone
                        .as_ref()
                        .and_then(|c| c.profile.max_contact_diameter_mm),
                });
        }
        for brace in self.braces.values() {
            if !brace.start_knot_id.is_empty() {
                topo.braced_knot_ids.insert(brace.start_knot_id.clone());
            }
            if !brace.end_knot_id.is_empty() {
                topo.braced_knot_ids.insert(brace.end_knot_id.clone());
            }
        }
        for kickstand in self.kickstands.values() {
            if let Some(kid) = kickstand.host_knot_id.as_deref().filter(|s| !s.is_empty()) {
                topo.kickstand_knot_ids.insert(kid.to_string());
            }
            if let Some(sid) = kickstand.host_segment_id.as_deref().filter(|s| !s.is_empty()) {
                topo.kickstand_shaft_ids.insert(sid.to_string());
            }
            if let Some(rid) = kickstand.root_id.as_deref().filter(|s| !s.is_empty()) {
                topo.kickstand_root_ids.insert(rid.to_string());
            }
        }
        topo
    }

    pub fn count_attachments_on_host_uncached(&self, host_type_id: &str, host_id: &str) -> usize {
        let Some(host) = self.host_entity(host_type_id, host_id) else {
            return 0;
        };
        let mut segment_ids: HashSet<&str> = host
            .segments
            .iter()
            .map(|segment| segment.id.as_str())
            .collect();
        // Legacy knots that reference the entity id directly.
        segment_ids.insert(host_id);

        let mut host_knot_ids: HashSet<&str> = HashSet::new();
        for knot in self.knots.values() {
            if segment_ids.contains(knot.parent_shaft_id.as_str()) {
                host_knot_ids.insert(knot.id.as_str());
            }
        }
        if host_knot_ids.is_empty() {
            return 0;
        }

        let mut count = 0usize;
        for leaf in self.leaves.values() {
            if host_knot_ids.contains(leaf.parent_knot_id.as_str()) {
                count += 1;
            }
        }
        for branch in self.branches.values() {
            if let Some(knot_id) = branch.parent_knot_id.as_deref() {
                if host_knot_ids.contains(knot_id) {
                    count += 1;
                }
            }
        }
        count
    }

    /// Exact port of `isHostAtAttachmentCapacity` (`autoPlace.ts:2058`).
    pub fn is_host_at_attachment_capacity(
        &self,
        host_type_id: &str,
        host_id: &str,
        max_attachments: f64,
    ) -> bool {
        if max_attachments <= 0.0 {
            return false;
        }
        self.count_attachments_on_host(host_type_id, host_id) as f64 >= max_attachments
    }

    /// Exact port of `freeKnotId` (`autoPlace.ts:390`).
    pub fn free_knot_id(&self, base_id: &str) -> String {
        if !self.knots.contains_key(base_id) {
            return base_id.to_string();
        }
        let mut n = 2u64;
        loop {
            let candidate = format!("{base_id}-{n}");
            if !self.knots.contains_key(&candidate) {
                return candidate;
            }
            n += 1;
        }
    }

    /// Exact port of `isKnotReferenced` (`placedTipSpatialIndex.ts:196`).
    pub fn is_knot_referenced(&self, knot_id: &str) -> bool {
        self.with_topology_index(|topo| {
            topo.hosted_by_knot
                .get(knot_id)
                .is_some_and(|list| !list.is_empty())
                || topo.braced_knot_ids.contains(knot_id)
                || topo.kickstand_knot_ids.contains(knot_id)
        })
    }

    /// Exact port of `hasEntityDependentsOrBraces`
    /// (`placedTipSpatialIndex.ts:216`).
    pub fn has_entity_dependents_or_braces(&self, entity_id: &str) -> bool {
        let mut owned_ids: HashSet<String> = HashSet::new();
        owned_ids.insert(entity_id.to_string());

        // Walk SUPPORT_STATE_TYPES order until the id is found; the first hit
        // contributes its segment ids.
        let mut segments: Option<Vec<String>> = None;
        if let Some(host) = self.trunks.get(entity_id) {
            segments = Some(host.segments.iter().map(|s| s.id.clone()).collect());
        } else if let Some(host) = self.branches.get(entity_id) {
            segments = Some(host.segments.iter().map(|s| s.id.clone()).collect());
        } else if self.leaves.contains_key(entity_id) {
            segments = Some(Vec::new());
        } else if let Some(host) = self.twigs.get(entity_id) {
            segments = Some(host.segments.iter().map(|s| s.id.clone()).collect());
        } else if let Some(host) = self.sticks.get(entity_id) {
            segments = Some(host.segments.iter().map(|s| s.id.clone()).collect());
        } else if self.braces.contains_key(entity_id) {
            segments = Some(Vec::new());
        } else if self.kickstands.contains_key(entity_id) {
            segments = Some(Vec::new());
        }
        if let Some(segment_ids) = segments {
            for id in segment_ids {
                owned_ids.insert(id);
            }
        }

        let mut hosted_knot_ids: HashSet<String> = HashSet::new();
        for (knot_id, knot) in self.knots.iter() {
            if owned_ids.contains(knot.parent_shaft_id.as_str()) {
                hosted_knot_ids.insert(knot_id.to_string());
            }
        }

        for kickstand in self.kickstands.values() {
            let owns_segment = kickstand
                .host_segment_id
                .as_deref()
                .map_or(false, |id| owned_ids.contains(id));
            let owns_knot = kickstand
                .host_knot_id
                .as_deref()
                .map_or(false, |id| hosted_knot_ids.contains(id));
            if owns_segment || owns_knot {
                return true;
            }
        }
        if hosted_knot_ids.is_empty() {
            return false;
        }

        for leaf in self.leaves.values() {
            if leaf.id == entity_id {
                continue;
            }
            if hosted_knot_ids.contains(leaf.parent_knot_id.as_str()) {
                return true;
            }
        }
        for branch in self.branches.values() {
            if branch.id == entity_id {
                continue;
            }
            if let Some(knot_id) = branch.parent_knot_id.as_deref() {
                if hosted_knot_ids.contains(knot_id) {
                    return true;
                }
            }
        }
        for brace in self.braces.values() {
            if hosted_knot_ids.contains(brace.start_knot_id.as_str())
                || hosted_knot_ids.contains(brace.end_knot_id.as_str())
            {
                return true;
            }
        }
        false
    }

    /// Exact port of `collectHostFanShaftPointsNear` (`autoPlace.ts:5635`)
    /// over `GRID_HOST_TYPES` (trunks), sampled in trunk/segment order.
    pub fn collect_host_fan_shaft_points_near(
        &self,
        _model_id: &str,
        near: Vec3,
        radius_mm: f64,
    ) -> Vec<FanShaftPointDto> {
        let rev = self.trunk_grid_rev;
        {
            let cache = self.trunk_segment_grid_cache.read().unwrap();
            if let Some((cached_rev, grid)) = cache.as_ref() {
                if *cached_rev == rev {
                    return grid.query_near(near, radius_mm);
                }
            }
        }
        let grid = TrunkSegmentGrid::build(self);
        let out = grid.query_near(near, radius_mm);
        *self.trunk_segment_grid_cache.write().unwrap() = Some((rev, grid));
        out
    }

    /// Sample shaft points for one specific trunk host (for `preferredHostId`).
    pub fn collect_host_fan_shaft_points_for_host(&self, host_id: &str) -> Vec<FanShaftPointDto> {
        let Some(entity) = self.trunks.get(host_id) else {
            return Vec::new();
        };
        if entity.origin.as_deref() == Some(NEAR_PLATE_ORIGIN) {
            return Vec::new();
        }
        let mut out = Vec::with_capacity(entity.segments.len() * (SHAFT_SAMPLES_PER_SEGMENT + 1));
        for seg in &entity.segments {
            let Some((start, end)) = self.host_segment_span(entity, seg) else {
                continue;
            };
            let diameter = segment_diameter_or(seg.diameter, 1.0);
            for i in 0..=SHAFT_SAMPLES_PER_SEGMENT {
                let t = i as f64 / SHAFT_SAMPLES_PER_SEGMENT as f64;
                out.push(FanShaftPointDto {
                    host_type_id: "trunk".to_string(),
                    host_id: host_id.to_string(),
                    segment_id: Some(seg.id.clone()),
                    t: Some(t),
                    pos: Vec3::new(
                        start.x + (end.x - start.x) * t,
                        start.y + (end.y - start.y) * t,
                        start.z + (end.z - start.z) * t,
                    ),
                    diameter,
                });
            }
        }
        out
    }

    /// Exact port of `collectTrunkAndBranchFanShaftPointsNear` (trunks + branches).
    pub fn collect_trunk_and_branch_fan_shaft_points_near(
        &self,
        model_id: &str,
        near: Vec3,
        radius_mm: f64,
    ) -> Vec<FanShaftPointDto> {
        let mut out = self.collect_host_fan_shaft_points_near(model_id, near, radius_mm);
        let radius_sq = radius_mm * radius_mm;
        for (branch_id, entity) in self.branches.iter() {
            if entity.model_id.as_deref() != Some(model_id) {
                continue;
            }
            for seg in &entity.segments {
                let Some((start, end)) = self.host_segment_span(entity, seg) else {
                    continue;
                };
                let sx = end.x - start.x;
                let sy = end.y - start.y;
                let len_sq = sx * sx + sy * sy;
                let t = if len_sq > 1e-9 {
                    (((near.x - start.x) * sx + (near.y - start.y) * sy) / len_sq)
                        .min(1.0)
                        .max(0.0)
                } else {
                    0.0
                };
                let dx = start.x + sx * t - near.x;
                let dy = start.y + sy * t - near.y;
                if dx * dx + dy * dy > radius_sq {
                    continue;
                }
                let diameter = segment_diameter_or(seg.diameter, 1.0);
                for i in 0..=SHAFT_SAMPLES_PER_SEGMENT {
                    let st = i as f64 / SHAFT_SAMPLES_PER_SEGMENT as f64;
                    out.push(FanShaftPointDto {
                        host_type_id: "branch".to_string(),
                        host_id: branch_id.to_string(),
                        segment_id: Some(seg.id.clone()),
                        t: Some(st),
                        pos: Vec3::new(
                            start.x + (end.x - start.x) * st,
                            start.y + (end.y - start.y) * st,
                            start.z + (end.z - start.z) * st,
                        ),
                        diameter,
                    });
                }
            }
        }
        out
    }

    /// Exact port of `collectFanSiblingsByHost` (`autoPlace.ts:7902`).
    pub fn collect_fan_siblings_by_host(
        &self,
        model_id: &str,
    ) -> HashMap<String, Vec<FanSiblingEntry>> {
        let mut map: HashMap<String, Vec<FanSiblingEntry>> = HashMap::new();
        let mut host_by_segment_id: HashMap<String, String> = HashMap::new();

        for (host_id, entity) in self.trunks.iter() {
            if entity.model_id.as_deref() != Some(model_id) {
                continue;
            }
            host_by_segment_id.insert(host_id.to_string(), host_id.to_string());
            for segment in &entity.segments {
                host_by_segment_id.insert(segment.id.clone(), host_id.to_string());
            }
        }
        for (stick_id, stick) in self.sticks.iter() {
            if stick.model_id.as_deref() != Some(model_id) {
                continue;
            }
            host_by_segment_id.insert(stick_id.to_string(), stick_id.to_string());
            for segment in &stick.segments {
                host_by_segment_id.insert(segment.id.clone(), stick_id.to_string());
            }
        }

        // SHAFT_HOSTED_MEMBER_TYPES order: leaf, branch.
        for (leaf_id, leaf) in self.leaves.iter() {
            if leaf.model_id != model_id {
                continue;
            }
            let knot_id = leaf.parent_knot_id.as_str();
            let Some(knot) = self.knots.get(knot_id) else {
                continue;
            };
            let tip = leaf.contact_cone.pos;
            append_fan_sibling(
                &mut map,
                &host_by_segment_id,
                knot,
                leaf_id,
                tip,
            );
        }
        for (branch_id, branch) in self.branches.iter() {
            if branch.model_id.as_deref() != Some(model_id) {
                continue;
            }
            let Some(knot_id) = branch.parent_knot_id.as_deref() else {
                continue;
            };
            let Some(knot) = self.knots.get(knot_id) else {
                continue;
            };
            let Some(tip) = branch.contact_cone.as_ref().map(|cone| cone.pos) else {
                continue;
            };
            append_fan_sibling(
                &mut map,
                &host_by_segment_id,
                knot,
                branch_id,
                tip,
            );
        }
        map
    }

    // -----------------------------------------------------------------------
    // Tip index helpers
    // -----------------------------------------------------------------------

    pub fn entity_json_for_tip_index(&self, type_id: &str, id: &str) -> Option<Value> {
        let value = match type_id {
            "leaf" => serde_json::to_value(self.leaves.get(id)?).ok()?,
            "branch" => serde_json::to_value(self.branches.get(id)?).ok()?,
            "trunk" => serde_json::to_value(self.trunks.get(id)?).ok()?,
            "stick" => serde_json::to_value(self.sticks.get(id)?).ok()?,
            "twig" => serde_json::to_value(self.twigs.get(id)?).ok()?,
            "brace" => serde_json::to_value(self.braces.get(id)?).ok()?,
            "kickstand" => serde_json::to_value(self.kickstands.get(id)?).ok()?,
            _ => return None,
        };
        Some(value)
    }

    /// Exact port of `seedTipIndexFromSupportState`
    /// (`placedTipSpatialIndex.ts:233`): walks `SUPPORT_STATE_TYPES` order
    /// (trunk, branch, leaf, twig, stick, brace, stump, kickstand), filtering
    /// by `modelId` when given and marking entries pre-existing.
    pub fn seed_tip_index(
        &self,
        model_id: Option<&str>,
        default_tip_mm: f64,
    ) -> TipSpatialIndex {
        let mut index = TipSpatialIndex::new();
        seed_host_collection(&mut index, "trunk", self.trunks.values(), model_id, default_tip_mm);
        seed_host_collection(&mut index, "branch", self.branches.values(), model_id, default_tip_mm);
        for leaf in self.leaves.values() {
            if let Some(model) = model_id {
                if leaf.model_id != model {
                    continue;
                }
            }
            if let Ok(value) = serde_json::to_value(leaf) {
                for entry in extract_entity_tip_entries("leaf", &value, default_tip_mm, true) {
                    index.insert(entry);
                }
            }
        }
        seed_host_collection(&mut index, "twig", self.twigs.values(), model_id, default_tip_mm);
        seed_host_collection(&mut index, "stick", self.sticks.values(), model_id, default_tip_mm);
        // brace / stump / kickstand declare no contact endpoints in the draft
        // snapshot model; stump is not part of the snapshot at all.
        index
    }

    // -----------------------------------------------------------------------
    // Leaf path index (lazy + incremental)
    // -----------------------------------------------------------------------

    fn build_trunk_record(&self, host_id: &str, entity: &HostEntity) -> Option<LeafPathRecord> {
        let mut segments = Vec::new();
        let mut min_x = f64::INFINITY;
        let mut min_y = f64::INFINITY;
        let mut min_z = f64::INFINITY;
        let mut max_x = f64::NEG_INFINITY;
        let mut max_y = f64::NEG_INFINITY;
        let mut max_z = f64::NEG_INFINITY;
        for seg in &entity.segments {
            let Some((start, end)) = self.host_segment_span(entity, seg) else {
                continue;
            };
            let radius = segment_diameter_or(seg.diameter, 1.0) * 0.5;
            segments.push(PathSegment { start, end, radius });
            min_x = min_x.min(start.x - radius).min(end.x - radius);
            min_y = min_y.min(start.y - radius).min(end.y - radius);
            min_z = min_z.min(start.z - radius).min(end.z - radius);
            max_x = max_x.max(start.x + radius).max(end.x + radius);
            max_y = max_y.max(start.y + radius).max(end.y + radius);
            max_z = max_z.max(start.z + radius).max(end.z + radius);
        }
        if segments.is_empty() {
            return None;
        }
        Some(LeafPathRecord::Host {
            id: host_id.to_string(),
            host_type_id: "trunk".to_string(),
            segments,
            bounds: (
                Vec3::new(min_x, min_y, min_z),
                Vec3::new(max_x, max_y, max_z),
            ),
        })
    }

    fn build_branch_record(&self, branch_id: &str, branch: &HostEntity) -> Option<LeafPathRecord> {
        let parent_shaft_id = match branch.parent_knot_id.as_deref() {
            Some(knot_id) if !knot_id.is_empty() => self
                .knots
                .get(knot_id)
                .map(|knot| knot.parent_shaft_id.clone()),
            _ => None,
        };
        let mut segments = Vec::new();
        let mut min_x = f64::INFINITY;
        let mut min_y = f64::INFINITY;
        let mut min_z = f64::INFINITY;
        let mut max_x = f64::NEG_INFINITY;
        let mut max_y = f64::NEG_INFINITY;
        let mut max_z = f64::NEG_INFINITY;
        for seg in &branch.segments {
            let Some((start, end)) = self.host_segment_span(branch, seg) else {
                continue;
            };
            let radius = segment_diameter_or(seg.diameter, 0.9) * 0.5;
            segments.push(PathSegment { start, end, radius });
            min_x = min_x.min(start.x - radius).min(end.x - radius);
            min_y = min_y.min(start.y - radius).min(end.y - radius);
            min_z = min_z.min(start.z - radius).min(end.z - radius);
            max_x = max_x.max(start.x + radius).max(end.x + radius);
            max_y = max_y.max(start.y + radius).max(end.y + radius);
            max_z = max_z.max(start.z + radius).max(end.z + radius);
        }
        if segments.is_empty() {
            return None;
        }
        Some(LeafPathRecord::Branch {
            id: branch_id.to_string(),
            parent_shaft_id,
            segments,
            bounds: (
                Vec3::new(min_x, min_y, min_z),
                Vec3::new(max_x, max_y, max_z),
            ),
        })
    }

    fn build_leaf_record(&self, leaf_id: &str, leaf: &LeafEntity) -> Option<LeafPathRecord> {
        let tip = leaf.contact_cone.pos;
        let parent_knot = self.knots.get(&leaf.parent_knot_id)?;
        let body_diameter_mm =
            profile_body_diameter_or(leaf.contact_cone.profile.body_diameter_mm, 0.8);
        let radius = 0.18_f64.max(body_diameter_mm * 0.25);
        let parent_knot_pos = parent_knot.pos;
        Some(LeafPathRecord::Leaf {
            id: leaf_id.to_string(),
            parent_shaft_id: Some(parent_knot.parent_shaft_id.clone()),
            parent_knot_pos,
            tip,
            body_diameter_mm,
            bounds: (
                Vec3::new(
                    parent_knot_pos.x.min(tip.x) - radius,
                    parent_knot_pos.y.min(tip.y) - radius,
                    parent_knot_pos.z.min(tip.z) - radius,
                ),
                Vec3::new(
                    parent_knot_pos.x.max(tip.x) + radius,
                    parent_knot_pos.y.max(tip.y) + radius,
                    parent_knot_pos.z.max(tip.z) + radius,
                ),
            ),
        })
    }

    fn index_remove_id(&self, prev_rev: u64, id: &str) {
        let mut cache = self.leaf_path_cache.write().unwrap();
        if let Some((rev, index)) = cache.as_mut() {
            if *rev != prev_rev {
                *cache = None;
                return;
            }
            index.remove_id(id);
            if index.dead_count > LEAF_PATH_COMPACT_THRESHOLD {
                *cache = None;
            } else {
                *rev = self.revision;
            }
        }
    }

    fn index_upsert_leaf(&self, prev_rev: u64, id: &str) {
        let record = self.leaves.get(id).and_then(|leaf| self.build_leaf_record(id, leaf));
        let mut cache = self.leaf_path_cache.write().unwrap();
        if let Some((rev, index)) = cache.as_mut() {
            if *rev != prev_rev {
                *cache = None;
                return;
            }
            if let Some(record) = record {
                index.insert_record(record);
            } else {
                index.remove_id(id);
            }
            if index.dead_count > LEAF_PATH_COMPACT_THRESHOLD {
                *cache = None;
            } else {
                *rev = self.revision;
            }
        }
    }

    fn index_upsert_branch(&self, prev_rev: u64, id: &str) {
        let record = self.branches.get(id).and_then(|b| self.build_branch_record(id, b));
        let mut cache = self.leaf_path_cache.write().unwrap();
        if let Some((rev, index)) = cache.as_mut() {
            if *rev != prev_rev {
                *cache = None;
                return;
            }
            if let Some(record) = record {
                index.insert_record(record);
            } else {
                index.remove_id(id);
            }
            if index.dead_count > LEAF_PATH_COMPACT_THRESHOLD {
                *cache = None;
            } else {
                *rev = self.revision;
            }
        }
    }

    fn index_upsert_trunk(&self, prev_rev: u64, id: &str) {
        let record = self.trunks.get(id).and_then(|t| self.build_trunk_record(id, t));
        let mut cache = self.leaf_path_cache.write().unwrap();
        if let Some((rev, index)) = cache.as_mut() {
            if *rev != prev_rev {
                *cache = None;
                return;
            }
            if let Some(record) = record {
                index.insert_record(record);
            } else {
                index.remove_id(id);
            }
            if index.dead_count > LEAF_PATH_COMPACT_THRESHOLD {
                *cache = None;
            } else {
                *rev = self.revision;
            }
        }
    }

    pub fn visit_leaf_path_index(
        &self,
        min: Vec3,
        max: Vec3,
        f: impl FnMut(&LeafPathRecord) -> bool,
    ) -> bool {
        let revision = self.revision;
        {
            let cache = self.leaf_path_cache.read().unwrap();
            if let Some((cached_revision, index)) = cache.as_ref() {
                if *cached_revision == revision {
                    return index.visit(min, max, f);
                }
            }
        }
        let index = self.build_leaf_path_index();
        let result = index.visit(min, max, f);
        *self.leaf_path_cache.write().unwrap() = Some((revision, index));
        result
    }

    pub fn query_leaf_path_index(&self, min: Vec3, max: Vec3) -> Vec<LeafPathRecord> {
        let revision = self.revision;
        {
            let cache = self.leaf_path_cache.read().unwrap();
            if let Some((cached_revision, index)) = cache.as_ref() {
                if *cached_revision == revision {
                    return index.query(min, max);
                }
            }
        }
        let index = self.build_leaf_path_index();
        let result = index.query(min, max);
        *self.leaf_path_cache.write().unwrap() = Some((revision, index));
        result
    }

    fn build_leaf_path_index(&self) -> LeafPathIndex {
        let mut index = LeafPathIndex::default();

        // GRID_HOST_TYPES: trunk only, in registry order.
        for (host_id, entity) in self.trunks.iter() {
            if let Some(rec) = self.build_trunk_record(host_id, entity) {
                index.insert_record(rec);
            }
        }
        for (branch_id, branch) in self.branches.iter() {
            if let Some(rec) = self.build_branch_record(branch_id, branch) {
                index.insert_record(rec);
            }
        }
        for (leaf_id, leaf) in self.leaves.iter() {
            if let Some(rec) = self.build_leaf_record(leaf_id, leaf) {
                index.insert_record(rec);
            }
        }
        for (brace_id, brace) in self.braces.iter() {
            let Some(a) = self.knots.get(&brace.start_knot_id).map(|knot| knot.pos) else {
                continue;
            };
            let Some(b) = self.knots.get(&brace.end_knot_id).map(|knot| knot.pos) else {
                continue;
            };
            let diameter = match &brace.profile {
                Some(profile) => profile_body_diameter_or(profile.diameter, 0.9),
                None => 0.9,
            };
            let radius = diameter * 0.5;
            index.insert_record(LeafPathRecord::Brace {
                id: brace_id.to_string(),
                a,
                b,
                radius,
                bounds: (
                    Vec3::new(
                        a.x.min(b.x) - radius,
                        a.y.min(b.y) - radius,
                        a.z.min(b.z) - radius,
                    ),
                    Vec3::new(
                        a.x.max(b.x) + radius,
                        a.y.max(b.y) + radius,
                        a.z.max(b.z) + radius,
                    ),
                ),
            });
        }
        index
    }
}

#[derive(Clone, Debug)]
pub struct FanSiblingEntry {
    pub member_id: String,
    pub z: f64,
    pub ux: f64,
    pub uy: f64,
}

fn append_fan_sibling(
    map: &mut HashMap<String, Vec<FanSiblingEntry>>,
    host_by_segment_id: &HashMap<String, String>,
    knot: &KnotEntity,
    member_id: &str,
    tip: Vec3,
) {
    let Some(host_id) = host_by_segment_id.get(&knot.parent_shaft_id) else {
        return;
    };
    let ox = tip.x - knot.pos.x;
    let oy = tip.y - knot.pos.y;
    let o_len = hypot2(ox, oy);
    if o_len < 1e-4 {
        return;
    }
    map.entry(host_id.clone()).or_default().push(FanSiblingEntry {
        member_id: member_id.to_string(),
        z: knot.pos.z,
        ux: ox / o_len,
        uy: oy / o_len,
    });
}

fn seed_host_collection<'a>(
    index: &mut TipSpatialIndex,
    type_id: &str,
    hosts: impl Iterator<Item = &'a HostEntity>,
    model_id: Option<&str>,
    default_tip_mm: f64,
) {
    for host in hosts {
        if let Some(model) = model_id {
            if host.model_id.as_deref() != Some(model) {
                continue;
            }
        }
        if let Ok(value) = serde_json::to_value(host) {
            for entry in extract_entity_tip_entries(type_id, &value, default_tip_mm, true) {
                index.insert(entry);
            }
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum EntityCollection {
    Leaves,
    Branches,
    Trunks,
    Sticks,
    Twigs,
    Braces,
    Kickstands,
}

impl EntityCollection {
    fn from_key(key: &str) -> Option<Self> {
        match key {
            "leaves" => Some(Self::Leaves),
            "branches" => Some(Self::Branches),
            "trunks" => Some(Self::Trunks),
            "sticks" => Some(Self::Sticks),
            "twigs" => Some(Self::Twigs),
            "braces" => Some(Self::Braces),
            "kickstands" => Some(Self::Kickstands),
            _ => None,
        }
    }

    fn from_type_id(type_id: &str) -> Option<Self> {
        match type_id {
            "leaf" => Some(Self::Leaves),
            "branch" => Some(Self::Branches),
            "trunk" => Some(Self::Trunks),
            "stick" => Some(Self::Sticks),
            "twig" => Some(Self::Twigs),
            "brace" => Some(Self::Braces),
            "kickstand" => Some(Self::Kickstands),
            _ => None,
        }
    }

    fn key(self) -> &'static str {
        match self {
            Self::Leaves => "leaves",
            Self::Branches => "branches",
            Self::Trunks => "trunks",
            Self::Sticks => "sticks",
            Self::Twigs => "twigs",
            Self::Braces => "braces",
            Self::Kickstands => "kickstands",
        }
    }

    fn type_id(self) -> &'static str {
        match self {
            Self::Leaves => "leaf",
            Self::Branches => "branch",
            Self::Trunks => "trunk",
            Self::Sticks => "stick",
            Self::Twigs => "twig",
            Self::Braces => "brace",
            Self::Kickstands => "kickstand",
        }
    }
}

/// Stumps are load-bearing standalone entities that the native draft mirror
/// deliberately does not store; their sync ops are accepted as no-ops.
fn is_stump_entity_op(op: &DeltaOpDto) -> bool {
    op.collection_key.as_deref() == Some("stumps") || op.type_id.as_deref() == Some("stump")
}

fn resolve_entity_collection(op: &DeltaOpDto) -> Result<EntityCollection, String> {
    let by_key = match op.collection_key.as_deref() {
        Some(key) => Some(
            EntityCollection::from_key(key)
                .ok_or_else(|| format!("unsupported entity collection '{key}'"))?,
        ),
        None => None,
    };
    let by_type = match op.type_id.as_deref() {
        Some(type_id) => Some(
            EntityCollection::from_type_id(type_id)
                .ok_or_else(|| format!("unsupported entity type '{type_id}'"))?,
        ),
        None => None,
    };
    match (by_key, by_type) {
        (Some(key), Some(ty)) if key != ty => Err(format!(
            "entity op collection '{}' disagrees with typeId '{}'",
            key.key(),
            ty.type_id()
        )),
        (Some(key), _) => Ok(key),
        (None, Some(ty)) => Ok(ty),
        (None, None) => Err("entity op missing collectionKey/typeId".to_string()),
    }
}

fn stamp_leaf(leaf: &mut LeafEntity, type_id: &str) {
    leaf.type_id = Some(type_id.to_string());
    if leaf.generated_by.is_none() {
        leaf.generated_by = Some("autoSupport".to_string());
    }
}

fn stamp_host(host: &mut HostEntity, type_id: &str) {
    host.type_id = Some(type_id.to_string());
    if host.generated_by.is_none() {
        host.generated_by = Some("autoSupport".to_string());
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PrimitiveMode {
    Add,
    Replace,
    Remove,
}

fn json_vec3(value: &Value) -> Option<Vec3> {
    if let Some(object) = value.as_object() {
        let x = object.get("x")?.as_f64()?;
        let y = object.get("y")?.as_f64()?;
        let z = object.get("z")?.as_f64()?;
        return Some(Vec3::new(x, y, z));
    }
    if let Some(array) = value.as_array() {
        if array.len() >= 3 {
            let x = array[0].as_f64()?;
            let y = array[1].as_f64()?;
            let z = array[2].as_f64()?;
            return Some(Vec3::new(x, y, z));
        }
    }
    None
}

/// Accepts both the snapshot root shape (`{ id, pos, diskHeight, coneHeight,
/// diameter? }`) and the full JS root entity (`{ id, transform: { pos },
/// diskHeight, coneHeight, diameter, modelId? }`).
fn parse_root_value(value: &Value) -> Result<RootEntity, String> {
    let id = value
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| "root missing string 'id'".to_string())?
        .to_string();
    let model_id = value
        .get("modelId")
        .and_then(Value::as_str)
        .map(str::to_string);
    let pos_value = value
        .get("transform")
        .and_then(|transform| transform.get("pos"))
        .or_else(|| value.get("pos"))
        .ok_or_else(|| format!("root '{id}' missing position"))?;
    let pos = json_vec3(pos_value)
        .ok_or_else(|| format!("root '{id}' has invalid position"))?;
    let disk_height = value
        .get("diskHeight")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    let cone_height = value
        .get("coneHeight")
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    let diameter = value.get("diameter").and_then(Value::as_f64);
    Ok(RootEntity {
        id,
        model_id,
        pos,
        disk_height,
        cone_height,
        diameter,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::placement_session::protocol::{
        ContactConeEntity, DeltaOpDto, DraftSnapshotDto, HostsSnapshotDto, JointEntity,
    };
    use serde_json::json;

    fn op(
        kind: &str,
        collection_key: Option<&str>,
        id: &str,
        type_id: Option<&str>,
        entity: Option<Value>,
    ) -> DeltaOpDto {
        DeltaOpDto {
            kind: kind.to_string(),
            collection_key: collection_key.map(str::to_string),
            id: id.to_string(),
            type_id: type_id.map(str::to_string),
            entity,
            settings_override: None,
        }
    }

    fn cone(pos: Vec3) -> ContactConeEntity {
        ContactConeEntity {
            id: None,
            pos,
            normal: Vec3::new(0.0, 0.0, -1.0),
            surface_normal: None,
            cap_anchor: None,
            disk_length_override: None,
            placement_surface: None,
            profile: Default::default(),
            socket_joint_id: None,
        }
    }

    fn leaf_json(id: &str, model_id: &str, knot_id: &str) -> Value {
        json!({
            "id": id,
            "modelId": model_id,
            "parentKnotId": knot_id,
            "contactCone": {
                "pos": {"x": 1.0, "y": 2.0, "z": 3.0},
                "normal": {"x": 0.0, "y": 0.0, "z": -1.0},
                "profile": {"bodyDiameterMm": 0.8, "contactDiameterMm": 0.28}
            }
        })
    }

    #[test]
    fn ordered_map_preserves_insertion_order_and_replace_position() {
        let mut map: OrderedMap<u32> = OrderedMap::new();
        map.insert("a".into(), 1);
        map.insert("b".into(), 2);
        map.insert("c".into(), 3);
        assert_eq!(map.keys().collect::<Vec<_>>(), vec!["a", "b", "c"]);
        assert_eq!(map.insert("b".into(), 20), Some(2));
        assert_eq!(map.keys().collect::<Vec<_>>(), vec!["a", "b", "c"]);
        *map.get_mut("a").unwrap() = 10;
        assert_eq!(map.get("a"), Some(&10));
        assert_eq!(map.remove("b"), Some(20));
        assert_eq!(map.keys().collect::<Vec<_>>(), vec!["a", "c"]);
        assert_eq!(map.len(), 2);
        assert!(map.contains_key("c"));
        assert!(!map.contains_key("b"));
    }

    #[test]
    fn apply_sync_ops_add_replace_remove_and_errors() {
        let settings = SessionSettings::default();
        let mut draft = NativeDraft::default();

        let add = op(
            "addEntity",
            Some("leaves"),
            "leaf-1",
            None,
            Some(leaf_json("leaf-1", "m", "k1")),
        );
        draft.apply_sync_op(&add, &settings).unwrap();
        let leaf = draft.leaves.get("leaf-1").expect("leaf added");
        assert_eq!(leaf.type_id.as_deref(), Some("leaf"));
        assert_eq!(leaf.generated_by.as_deref(), Some("autoSupport"));

        let mut replacement = leaf_json("leaf-1", "m", "k2");
        replacement["generatedBy"] = json!("manual");
        let replace = op(
            "replaceEntity",
            Some("leaves"),
            "leaf-1",
            Some("leaf"),
            Some(replacement),
        );
        draft.apply_sync_op(&replace, &settings).unwrap();
        let leaf = draft.leaves.get("leaf-1").unwrap();
        assert_eq!(leaf.parent_knot_id, "k2");
        assert_eq!(leaf.generated_by.as_deref(), Some("manual"));
        assert_eq!(leaf.type_id, None);

        let unknown_replace = op(
            "replaceEntity",
            Some("leaves"),
            "missing",
            None,
            Some(leaf_json("missing", "m", "k1")),
        );
        assert!(draft.apply_sync_op(&unknown_replace, &settings).is_err());
        assert!(draft.leaves.get("missing").is_none());

        let remove = op("removeEntity", Some("leaves"), "leaf-1", None, None);
        draft.apply_sync_op(&remove, &settings).unwrap();
        assert!(draft.leaves.get("leaf-1").is_none());
        let remove_again = op("removeEntity", Some("leaves"), "leaf-1", None, None);
        assert!(draft.apply_sync_op(&remove_again, &settings).is_err());

        let invalidate = op("invalidate", None, "", None, None);
        assert!(draft.apply_sync_op(&invalidate, &settings).is_err());

        // Primitive root accepts full JS shape with transform.pos.
        let root_json = json!({
            "id": "root-1",
            "modelId": "m",
            "transform": {"pos": {"x": 4.0, "y": 5.0, "z": 6.0}},
            "diskHeight": 0.4,
            "coneHeight": 1.2,
            "diameter": 2.4
        });
        let add_root = op("addPrimitive", Some("roots"), "root-1", None, Some(root_json));
        draft.apply_sync_op(&add_root, &settings).unwrap();
        let root = draft.roots.get("root-1").unwrap();
        assert_eq!(root.pos, Vec3::new(4.0, 5.0, 6.0));
        assert_eq!(root.disk_height, 0.4);
        assert_eq!(root.cone_height, 1.2);
        assert_eq!(draft.root_pos("root-1"), Some(Vec3::new(4.0, 5.0, 6.0)));

        let knot = json!({
            "id": "k1",
            "parentShaftId": "seg-1",
            "t": 0.5,
            "pos": {"x": 1.0, "y": 1.0, "z": 10.0}
        });
        let add_knot = op("addPrimitive", Some("knots"), "k1", None, Some(knot));
        draft.apply_sync_op(&add_knot, &settings).unwrap();
        assert_eq!(draft.knots.get("k1").unwrap().parent_shaft_id, "seg-1");
        let remove_unknown = op("removePrimitive", Some("knots"), "nope", None, None);
        assert!(draft.apply_sync_op(&remove_unknown, &settings).is_err());
    }

    #[test]
    fn validate_and_apply_sync_ops_ignores_stump_ops_without_aborting_batch() {
        let settings = SessionSettings::default();
        let mut draft = NativeDraft::default();
        let mut tip_index = TipSpatialIndex::new();
        let stump = || {
            Some(json!({
                "id": "stump-1",
                "modelId": "m",
                "contactCone": {
                    "pos": {"x": 2.0, "y": 3.0, "z": 4.0},
                    "normal": {"x": 0.0, "y": 0.0, "z": -1.0},
                    "profile": {"bodyDiameterMm": 0.8, "contactDiameterMm": 0.28}
                }
            }))
        };
        let ops = vec![
            op("addEntity", Some("stumps"), "stump-1", Some("stump"), stump()),
            op("replaceEntity", Some("stumps"), "stump-1", Some("stump"), stump()),
            op("removeEntity", Some("stumps"), "stump-1", Some("stump"), None),
            // A remove-only stump op must also be ignored, not fail as unknown.
            op("removeEntity", Some("stumps"), "stump-gone", None, None),
            op("replaceEntity", None, "stump-by-type", Some("stump"), stump()),
            op(
                "addEntity",
                Some("leaves"),
                "leaf-1",
                Some("leaf"),
                Some(leaf_json("leaf-1", "m", "k1")),
            ),
        ];

        draft
            .validate_and_apply_sync_ops(&ops, &mut tip_index, &settings)
            .expect("stump ops are ignored without failing the sync batch");
        assert!(draft.leaves.contains_key("leaf-1"));
        assert_eq!(draft.leaves.len(), 1);
        assert_eq!(tip_index.len(), 1, "the non-stump leaf tip is indexed");

        // Atomicity is unchanged for genuinely unsupported collections.
        let before = draft.leaves.len();
        let bad = vec![
            op(
                "addEntity",
                Some("leaves"),
                "leaf-2",
                Some("leaf"),
                Some(leaf_json("leaf-2", "m", "k1")),
            ),
            op("addEntity", Some("bogus"), "bogus-1", None, Some(json!({}))),
        ];
        assert!(draft
            .validate_and_apply_sync_ops(&bad, &mut tip_index, &settings)
            .is_err());
        assert_eq!(draft.leaves.len(), before, "failed batch leaves draft untouched");
    }

    #[test]
    fn host_segment_span_fallbacks() {
        let mut draft = NativeDraft::default();
        draft.insert_root_raw(RootEntity {
            id: "root".into(),
            model_id: Some("m".into()),
            pos: Vec3::new(1.0, 2.0, 3.0),
            disk_height: 0.4,
            cone_height: 1.2,
            diameter: None,
        });
        draft.insert_knot_raw(KnotEntity {
            id: "pk".into(),
            parent_shaft_id: "seg0".into(),
            t: None,
            pos: Vec3::new(7.0, 8.0, 9.0),
            diameter: None,
        });
        let mut trunk = HostEntity {
            id: "t1".into(),
            root_id: Some("root".into()),
            ..Default::default()
        };
        let mut seg = SegmentEntity {
            id: "seg1".into(),
            diameter: 1.0,
            bottom_joint: None,
            top_joint: None,
            ..Default::default()
        };
        trunk.contact_cone = Some(cone(Vec3::new(1.0, 2.0, 20.0)));
        // Root top fallback at both ends: start = pos + disk + cone, end = cone.pos.
        assert_eq!(
            draft.host_segment_span(&trunk, &seg),
            Some((Vec3::new(1.0, 2.0, 4.6), Vec3::new(1.0, 2.0, 20.0)))
        );
        // Bottom joint overrides; top joint overrides.
        seg.bottom_joint = Some(JointEntity {
            id: "j1".into(),
            pos: Vec3::new(5.0, 0.0, 0.0),
            diameter: 1.0,
        });
        seg.top_joint = Some(JointEntity {
            id: "j2".into(),
            pos: Vec3::new(5.0, 0.0, 10.0),
            diameter: 1.0,
        });
        assert_eq!(
            draft.host_segment_span(&trunk, &seg),
            Some((Vec3::new(5.0, 0.0, 0.0), Vec3::new(5.0, 0.0, 10.0)))
        );
        // Branch falls back to parent knot for the start and cone for the end.
        let mut branch = HostEntity {
            id: "b1".into(),
            parent_knot_id: Some("pk".into()),
            contact_cone: Some(cone(Vec3::new(7.0, 8.0, 15.0))),
            ..Default::default()
        };
        branch.segments.push(SegmentEntity {
            id: "bseg".into(),
            diameter: 0.9,
            bottom_joint: None,
            top_joint: None,
            ..Default::default()
        });
        let bseg = &branch.segments[0];
        assert_eq!(
            draft.host_segment_span(&branch, bseg),
            Some((Vec3::new(7.0, 8.0, 9.0), Vec3::new(7.0, 8.0, 15.0)))
        );
        // No anchor at all -> None.
        let orphan = HostEntity {
            id: "o".into(),
            ..Default::default()
        };
        let orphan_seg = SegmentEntity {
            id: "os".into(),
            diameter: 0.0,
            bottom_joint: None,
            top_joint: None,
            ..Default::default()
        };
        assert!(draft.host_segment_span(&orphan, &orphan_seg).is_none());
    }

    #[test]
    fn attachment_counts_shared_knots_and_capacity() {
        let mut draft = NativeDraft::default();
        draft.insert_knot_raw(KnotEntity {
            id: "k1".into(),
            parent_shaft_id: "seg1".into(),
            t: None,
            pos: Vec3::new(0.0, 0.0, 8.0),
            diameter: None,
        });
        draft.insert_knot_raw(KnotEntity {
            id: "k2".into(),
            parent_shaft_id: "seg1".into(),
            t: None,
            pos: Vec3::new(0.0, 0.0, 9.0),
            diameter: None,
        });
        draft.insert_knot_raw(KnotEntity {
            id: "legacy".into(),
            parent_shaft_id: "trunk-1".into(),
            t: None,
            pos: Vec3::new(0.0, 0.0, 7.0),
            diameter: None,
        });
        draft.insert_host_raw(
            "trunk",
            HostEntity {
                id: "trunk-1".into(),
                segments: vec![
                    SegmentEntity {
                        id: "seg1".into(),
                        diameter: 1.0,
                        bottom_joint: None,
                        top_joint: None,
                        ..Default::default()
                    },
                    SegmentEntity {
                        id: "seg2".into(),
                        diameter: 1.0,
                        bottom_joint: None,
                        top_joint: None,
                        ..Default::default()
                    },
                ],
                ..Default::default()
            },
        );

        // Two leaves share k1 (both count), one branch on k2, one branch on
        // the legacy knot referencing the host id directly.
        let mut leaf_a = LeafEntity {
            id: "leaf-a".into(),
            model_id: "m".into(),
            parent_knot_id: "k1".into(),
            contact_cone: cone(Vec3::new(1.0, 0.0, 8.0)),
            ..Default::default()
        };
        leaf_a.contact_cone.id = Some("c1".into());
        let leaf_b = LeafEntity {
            id: "leaf-b".into(),
            parent_knot_id: "k1".into(),
            contact_cone: cone(Vec3::new(2.0, 0.0, 8.0)),
            ..Default::default()
        };
        draft.insert_leaf_raw(leaf_a);
        draft.insert_leaf_raw(leaf_b);
        draft.insert_branch_raw(HostEntity {
            id: "branch-a".into(),
            parent_knot_id: Some("k2".into()),
            ..Default::default()
        });
        draft.insert_branch_raw(HostEntity {
            id: "branch-b".into(),
            parent_knot_id: Some("legacy".into()),
            ..Default::default()
        });
        // A member on a knot of another host must not count.
        draft.insert_branch_raw(HostEntity {
            id: "branch-other".into(),
            parent_knot_id: Some("elsewhere".into()),
            ..Default::default()
        });

        assert_eq!(draft.count_attachments_on_host("trunk", "trunk-1"), 4);
        assert!(!draft.is_host_at_attachment_capacity("trunk", "trunk-1", 0.0));
        assert!(!draft.is_host_at_attachment_capacity("trunk", "trunk-1", 4.5));
        assert!(draft.is_host_at_attachment_capacity("trunk", "trunk-1", 4.0));
        assert_eq!(draft.count_attachments_on_host("trunk", "missing"), 0);
    }

    #[test]
    fn free_knot_id_and_knot_reference_checks() {
        let mut draft = NativeDraft::default();
        assert_eq!(draft.free_knot_id("base"), "base");
        draft.insert_knot_raw(KnotEntity {
            id: "base".into(),
            parent_shaft_id: "s".into(),
            t: None,
            pos: Vec3::zero(),
            diameter: None,
        });
        draft.insert_knot_raw(KnotEntity {
            id: "base-2".into(),
            parent_shaft_id: "s".into(),
            t: None,
            pos: Vec3::zero(),
            diameter: None,
        });
        assert_eq!(draft.free_knot_id("base"), "base-3");
        assert!(!draft.is_knot_referenced("base"));
        draft.insert_leaf_raw(LeafEntity {
            id: "leaf".into(),
            model_id: "m".into(),
            parent_knot_id: "base".into(),
            contact_cone: cone(Vec3::zero()),
            ..Default::default()
        });
        assert!(draft.is_knot_referenced("base"));
        assert!(!draft.is_knot_referenced("base-2"));
        draft.insert_knot_raw(KnotEntity {
            id: "hosted".into(),
            parent_shaft_id: "seg-x".into(),
            t: None,
            pos: Vec3::zero(),
            diameter: None,
        });
        // A leaf owns no segments, so it never has dependents of its own.
        assert!(!draft.has_entity_dependents_or_braces("leaf"));
        // A branch's segment hosts a knot that another leaf depends on.
        draft.insert_branch_raw(HostEntity {
            id: "branch-1".into(),
            segments: vec![SegmentEntity {
                id: "seg-x".into(),
                diameter: 0.9,
                bottom_joint: None,
                top_joint: None,
                ..Default::default()
            }],
            ..Default::default()
        });
        assert!(!draft.has_entity_dependents_or_braces("branch-1"));
        draft.insert_leaf_raw(LeafEntity {
            id: "leaf-dep".into(),
            model_id: "m".into(),
            parent_knot_id: "hosted".into(),
            contact_cone: cone(Vec3::zero()),
            ..Default::default()
        });
        assert!(draft.has_entity_dependents_or_braces("branch-1"));
        assert!(draft.has_entity_dependents_or_braces("seg-x"));
        assert!(!draft.has_entity_dependents_or_braces("missing"));
    }

    #[test]
    fn seed_tip_index_filters_by_model_and_marks_preexisting() {
        let mut draft = NativeDraft::default();
        draft.insert_knot_raw(KnotEntity {
            id: "k".into(),
            parent_shaft_id: "seg".into(),
            t: None,
            pos: Vec3::new(0.0, 0.0, 5.0),
            diameter: None,
        });
        let mut leaf_a = LeafEntity {
            id: "leaf-a".into(),
            model_id: "m1".into(),
            parent_knot_id: "k".into(),
            contact_cone: cone(Vec3::new(1.0, 0.0, 5.0)),
            ..Default::default()
        };
        leaf_a.contact_cone.profile.contact_diameter_mm = 0.6;
        draft.insert_leaf_raw(leaf_a);
        let mut leaf_b = LeafEntity {
            id: "leaf-b".into(),
            model_id: "m2".into(),
            parent_knot_id: "k".into(),
            contact_cone: cone(Vec3::new(2.0, 0.0, 5.0)),
            ..Default::default()
        };
        leaf_b.contact_cone.profile.contact_diameter_mm = 0.6;
        draft.insert_leaf_raw(leaf_b);

        let index = draft.seed_tip_index(Some("m1"), 0.28);
        assert_eq!(index.size(), 1);
        let hit = index
            .find_conflict(
                Vec3::new(1.0, 0.0, 5.0),
                Vec3::new(0.0, 0.0, -1.0),
                0.05,
                &super::super::tip_index::TipConflictOptions::default(),
            )
            .expect("m1 leaf seeded");
        assert_eq!(hit.entity_id.as_deref(), Some("leaf-a"));
        assert!(hit.is_pre_existing);

        let all = draft.seed_tip_index(None, 0.28);
        assert_eq!(all.size(), 2);
    }

    #[test]
    fn collect_host_shaft_points_and_siblings_match_js_order() {
        let mut draft = NativeDraft::default();
        draft.insert_root_raw(RootEntity {
            id: "r1".into(),
            model_id: Some("m".into()),
            pos: Vec3::new(0.0, 0.0, 0.0),
            disk_height: 0.4,
            cone_height: 1.2,
            diameter: None,
        });
        draft.insert_host_raw(
            "trunk",
            HostEntity {
                id: "t1".into(),
                model_id: Some("m".into()),
                root_id: Some("r1".into()),
                segments: vec![SegmentEntity {
                    id: "s1".into(),
                    diameter: 2.0,
                    bottom_joint: None,
                    top_joint: None,
                    ..Default::default()
                }],
                contact_cone: Some(cone(Vec3::new(0.0, 0.0, 10.0))),
                ..Default::default()
            },
        );
        // Stump-origin trunks never host fan leaves.
        draft.insert_host_raw(
            "trunk",
            HostEntity {
                id: "t-stump".into(),
                model_id: Some("m".into()),
                origin: Some("stump".into()),
                root_id: Some("r1".into()),
                segments: vec![SegmentEntity {
                    id: "s-stump".into(),
                    diameter: 2.0,
                    bottom_joint: None,
                    top_joint: None,
                    ..Default::default()
                }],
                contact_cone: Some(cone(Vec3::new(0.0, 0.0, 10.0))),
                ..Default::default()
            },
        );
        let points = draft.collect_host_fan_shaft_points_near("m", Vec3::new(0.5, 0.0, 5.0), 10.0);
        assert_eq!(points.len(), 11);
        assert_eq!(points[0].host_id, "t1");
        assert_eq!(points[0].segment_id.as_deref(), Some("s1"));
        assert_eq!(points[0].t, Some(0.0));
        assert!((points[0].pos.z - 1.6).abs() < 1e-12);
        assert!((points[10].pos.z - 10.0).abs() < 1e-12);
        assert_eq!(points[5].t, Some(0.5));
        assert!(points.iter().all(|p| p.host_id == "t1"));

        draft.insert_knot_raw(KnotEntity {
            id: "k1".into(),
            parent_shaft_id: "s1".into(),
            t: None,
            pos: Vec3::new(0.0, 0.0, 6.0),
            diameter: None,
        });
        let mut leaf = LeafEntity {
            id: "leaf-1".into(),
            model_id: "m".into(),
            parent_knot_id: "k1".into(),
            contact_cone: cone(Vec3::new(3.0, 4.0, 6.0)),
            ..Default::default()
        };
        leaf.contact_cone.id = Some("cone".into());
        draft.insert_leaf_raw(leaf);
        let siblings = draft.collect_fan_siblings_by_host("m");
        let list = siblings.get("t1").expect("sibling entry");
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].member_id, "leaf-1");
        assert!((list[0].z - 6.0).abs() < 1e-12);
        assert!((list[0].ux - 0.6).abs() < 1e-12);
        assert!((list[0].uy - 0.8).abs() < 1e-12);
    }

    #[test]
    fn leaf_path_index_queries_records_in_bucket_order() {
        let mut draft = NativeDraft::default();
        draft.insert_root_raw(RootEntity {
            id: "r1".into(),
            model_id: Some("m".into()),
            pos: Vec3::new(0.0, 0.0, 0.0),
            disk_height: 0.0,
            cone_height: 0.0,
            diameter: None,
        });
        draft.insert_host_raw(
            "trunk",
            HostEntity {
                id: "t1".into(),
                model_id: Some("m".into()),
                root_id: Some("r1".into()),
                segments: vec![SegmentEntity {
                    id: "s1".into(),
                    diameter: 2.0,
                    bottom_joint: None,
                    top_joint: None,
                    ..Default::default()
                }],
                contact_cone: Some(cone(Vec3::new(0.0, 0.0, 10.0))),
                ..Default::default()
            },
        );
        draft.insert_knot_raw(KnotEntity {
            id: "k1".into(),
            parent_shaft_id: "s1".into(),
            t: None,
            pos: Vec3::new(0.0, 0.0, 5.0),
            diameter: None,
        });
        let mut leaf = LeafEntity {
            id: "leaf-1".into(),
            model_id: "m".into(),
            parent_knot_id: "k1".into(),
            contact_cone: cone(Vec3::new(5.0, 0.0, 5.0)),
            ..Default::default()
        };
        leaf.contact_cone.profile.body_diameter_mm = 0.8;
        draft.insert_leaf_raw(leaf);

        let near = draft.query_leaf_path_index(
            Vec3::new(-1.0, -1.0, -1.0),
            Vec3::new(1.0, 1.0, 1.0),
        );
        assert!(matches!(&near[0], LeafPathRecord::Host { id, .. } if id == "t1"));
        assert_eq!(near.len(), 1);
        let far = draft.query_leaf_path_index(
            Vec3::new(100.0, 100.0, 100.0),
            Vec3::new(110.0, 110.0, 110.0),
        );
        assert!(far.is_empty());
        let all = draft.query_leaf_path_index(
            Vec3::new(-5.0, -5.0, -5.0),
            Vec3::new(10.0, 10.0, 12.0),
        );
        assert_eq!(all.len(), 2);
        assert!(matches!(&all[1], LeafPathRecord::Leaf { id, body_diameter_mm, .. } if id == "leaf-1" && (*body_diameter_mm - 0.8).abs() < 1e-12));
    }

    #[test]
    fn snapshot_round_trip_rebuilds_collections_in_order() {
        let snapshot = DraftSnapshotDto {
            roots: vec![RootEntity {
                id: "r".into(),
                pos: Vec3::new(1.0, 2.0, 3.0),
                ..Default::default()
            }],
            knots: vec![KnotEntity {
                id: "k".into(),
                parent_shaft_id: "s".into(),
                t: None,
                pos: Vec3::zero(),
                diameter: None,
            }],
            hosts: HostsSnapshotDto {
                trunk: vec![HostEntity {
                    id: "t".into(),
                    ..Default::default()
                }],
                ..Default::default()
            },
            leaves: vec![LeafEntity {
                id: "l".into(),
                model_id: "m".into(),
                parent_knot_id: "k".into(),
                contact_cone: cone(Vec3::zero()),
                ..Default::default()
            }],
            ..Default::default()
        };
        let draft = NativeDraft::from_snapshot(&snapshot);
        assert_eq!(draft.roots.len(), 1);
        assert_eq!(draft.knots.len(), 1);
        assert_eq!(draft.trunks.len(), 1);
        assert_eq!(draft.leaves.len(), 1);
        assert!(draft.branches.is_empty());
    }
}
