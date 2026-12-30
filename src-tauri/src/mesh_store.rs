//! Native mesh store: meshes held on the Rust side under ids the caller passes back.
//!
//! It replaced the staging register, which held one mesh for the whole process: every command
//! that read it got whatever the last caller staged, so two requests in flight on different
//! meshes read each other's mesh, and the frontend had to queue every pass. The store holds
//! any number of meshes: a caller puts one, gets an id, names that id in each command, and each
//! command returns the id of its result.
//!
//! This module has no Tauri types, so `cargo test` drives it directly; the commands live in
//! `mesh_store_ipc.rs`. ADR-0048 has the decision and `docs/dev/native-mesh-store.md` the
//! contract.

use std::collections::{HashMap, HashSet, VecDeque};
use std::fmt;
use std::fs;
use std::io;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use dragonfruit_mesh_core::dfim;
use dragonfruit_mesh_core::mesh::IndexedMesh;
use dragonfruit_mesh_core::packed;
use serde::Serialize;

use crate::hollow_source::HollowSource;
use crate::organic_cut_source::OrganicCutSource;

/// What an entry holds. A closed set: a reader asks for the kind it needs, and an id that
/// holds another kind fails with `wrong_kind`.
#[derive(Clone, Debug)]
pub enum Entry {
    /// A welded mesh: what every mesh command reads and delivers. It crosses the IPC as DFIM.
    Indexed(Arc<IndexedMesh>),
    /// An operation's output that is not a mesh, as raw little-endian bytes: voxel centres
    /// (`f32`, three per voxel) or voxel indices (`u32`). The command that returns its id says
    /// which.
    Buffer(Vec<u8>),
    /// What a long-lived operation keeps between calls, so each call does not rebuild it.
    Session(Session),
    /// A leased indexed mesh compressed by `packed::pack` to relieve the budget.
    Packed(Arc<Vec<u8>>),
    /// A packed mesh written to disk; it costs the budget nothing.
    Spilled(SpilledMesh),
}

/// Where a spilled mesh's packed bytes are, and how many there are.
#[derive(Clone, Debug)]
pub struct SpilledMesh {
    pub path: PathBuf,
    pub bytes: u64,
}

/// A session entry's state, one variant per operation family that keeps one.
#[derive(Clone, Debug)]
pub enum Session {
    /// A hollowing source: the parsed mesh and the voxel grid last built from it.
    Hollow(Arc<HollowSource>),
    /// An organic cut source: the parsed mesh and the geodesic solver built from it.
    OrganicCut(Arc<OrganicCutSource>),
}

/// An entry's kind, for `wrong_kind` errors and for readers that accept more than one.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EntryKind {
    Indexed,
    Buffer,
    HollowSession,
    OrganicCutSession,
    Packed,
    Spilled,
}

impl EntryKind {
    pub fn as_str(self) -> &'static str {
        match self {
            EntryKind::Indexed => "indexed mesh",
            EntryKind::Buffer => "buffer",
            EntryKind::HollowSession => "hollow session",
            EntryKind::OrganicCutSession => "organic cut session",
            EntryKind::Packed => "packed mesh",
            EntryKind::Spilled => "spilled mesh",
        }
    }
}

impl Entry {
    pub fn kind(&self) -> EntryKind {
        match self {
            Entry::Indexed(_) => EntryKind::Indexed,
            Entry::Buffer(_) => EntryKind::Buffer,
            Entry::Session(Session::Hollow(_)) => EntryKind::HollowSession,
            Entry::Session(Session::OrganicCut(_)) => EntryKind::OrganicCutSession,
            Entry::Packed(_) => EntryKind::Packed,
            Entry::Spilled(_) => EntryKind::Spilled,
        }
    }

    fn byte_len(&self) -> usize {
        match self {
            Entry::Buffer(bytes) => bytes.len(),
            Entry::Indexed(mesh) => indexed_byte_len(mesh),
            Entry::Session(Session::Hollow(source)) => source.byte_len(),
            Entry::Session(Session::OrganicCut(source)) => source.byte_len(),
            Entry::Packed(bytes) => bytes.len(),
            Entry::Spilled(_) => 0,
        }
    }

    /// The bytes of a buffer, or `None` for another kind.
    pub fn bytes(&self) -> Option<&[u8]> {
        match self {
            Entry::Buffer(bytes) => Some(bytes),
            _ => None,
        }
    }
}

/// What an indexed mesh costs the budget: its positions and its triangles.
fn indexed_byte_len(mesh: &IndexedMesh) -> usize {
    mesh.positions.len() * 12 + mesh.triangles.len() * 12
}

/// Who an entry belongs to. Dropping an owner drops its entries.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Owner {
    /// One page load of the frontend. A reload is a new client, and the old one's entries go.
    Frontend(String),
}

impl Owner {
    /// The frontend client `client_id` names; `command` names the caller in the error.
    pub fn client(client_id: &str, command: &str) -> Result<Owner, String> {
        let client = client_id.trim();
        if client.is_empty() {
            return Err(format!("{command} requires a non-empty client id"));
        }
        Ok(Owner::Frontend(client.to_string()))
    }
}

/// Why an id did not resolve. The `Display` form starts with `mesh-store/<code>:` so a caller on
/// the far side of IPC can tell the codes apart without matching on prose.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum StoreError {
    /// The store let the entry go to stay inside its budget.
    Expired(String),
    /// The id was never handed out, or its owner dropped it.
    Unknown(String),
    /// Some of the ids a multi-id read named are expired or unknown.
    Missing(Vec<String>),
    /// The id holds another kind of entry than the reader asked for.
    WrongKind {
        id: String,
        expected: &'static str,
        found: EntryKind,
    },
}

impl StoreError {
    pub fn code(&self) -> &'static str {
        match self {
            StoreError::Expired(_) => "expired",
            StoreError::Unknown(_) => "unknown",
            StoreError::Missing(_) => "missing",
            StoreError::WrongKind { .. } => "wrong_kind",
        }
    }
}

impl fmt::Display for StoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            StoreError::Expired(id) => write!(
                f,
                "mesh-store/expired: mesh '{id}' was released to stay inside the store's budget"
            ),
            StoreError::Unknown(id) => write!(
                f,
                "mesh-store/unknown: no mesh '{id}' (never stored, or already dropped)"
            ),
            StoreError::Missing(ids) => write!(f, "mesh-store/missing: {}", ids.join(",")),
            StoreError::WrongKind {
                id,
                expected,
                found,
            } => write!(
                f,
                "mesh-store/wrong_kind: '{id}' holds a {}, not a {expected}",
                found.as_str()
            ),
        }
    }
}

impl From<StoreError> for String {
    fn from(err: StoreError) -> Self {
        err.to_string()
    }
}

/// Counters for sizing the budget and for the debug panel.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoreStats {
    pub entries: usize,
    pub bytes: usize,
    pub peak_bytes: usize,
    pub budget_bytes: usize,
    pub evictions: u64,
    pub expired_reads: u64,
    /// Budget bytes held by packed meshes.
    pub packed_bytes: usize,
    /// Disk bytes held by spilled meshes.
    pub spilled_bytes: u64,
    pub packs: u64,
    pub spills: u64,
}

const MIB: u64 = 1024 * 1024;

/// The budget for this machine: a quarter of its RAM, less when under 2 GiB would stay free,
/// never under 512 MiB.
pub fn resident_budget_bytes(total: u64, available: u64) -> usize {
    (total / 4)
        .min(available.saturating_sub(2048 * MIB))
        .max(512 * MIB) as usize
}

/// Total and available RAM in bytes.
fn read_ram() -> (u64, u64) {
    let sys = sysinfo::System::new_with_specifics(
        sysinfo::RefreshKind::nothing()
            .with_memory(sysinfo::MemoryRefreshKind::nothing().with_ram()),
    );
    (sys.total_memory(), sys.available_memory())
}

const BUDGET_REFRESH_INTERVAL: Duration = Duration::from_secs(5);

/// How many evicted ids are remembered, so a late read says `expired` rather than `unknown`.
const REMEMBERED_EVICTIONS: usize = 4096;

/// Spilled meshes past this many disk bytes are evicted, least recently used first.
const MAX_SPILLED_BYTES: u64 = 4 * 1024 * MIB;

/// The directory under the system temp dir that holds the process store's spilled meshes.
const SPILL_DIRECTORY: &str = "dragonfruit-undo";

struct Slot {
    entry: Arc<Entry>,
    owner: Owner,
    /// What the entry costs the budget: its size.
    bytes: usize,
    last_used: u64,
    /// Open leases naming this entry; a leased entry is packed or spilled rather than evicted.
    leases: u32,
}

struct Inner {
    slots: HashMap<String, Slot>,
    next_id: u64,
    clock: u64,
    bytes: usize,
    evicted: HashSet<String>,
    evicted_order: VecDeque<String>,
    stats: StoreStats,
    /// When the budget was last read from RAM; `None` keeps a fixed budget.
    last_budget_refresh: Option<Instant>,
    leases: HashMap<String, (Owner, Vec<String>)>,
}

pub struct MeshStore {
    inner: Mutex<Inner>,
    /// Whether a relief pass is running on a background thread.
    relieving: AtomicBool,
    /// Whether a `put` under the high-water mark relieves pressure on a background thread.
    background_relief: bool,
    spill_dir: PathBuf,
}

impl MeshStore {
    /// A store with a fixed budget that relieves pressure on the calling thread.
    pub fn new(budget_bytes: usize) -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let spill_dir = std::env::temp_dir().join(format!(
            "{SPILL_DIRECTORY}-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        Self::with_budget(budget_bytes, None, false, spill_dir)
    }

    /// A store whose budget follows the machine's RAM. Spilled meshes never outlive the
    /// process, so whatever an earlier run left in the spill directory is deleted.
    fn sized_from_ram() -> Self {
        let (total, available) = read_ram();
        let budget_bytes = resident_budget_bytes(total, available);
        log_budget(budget_bytes, total, available);
        let spill_dir = std::env::temp_dir().join(SPILL_DIRECTORY);
        let _ = fs::remove_dir_all(&spill_dir);
        if let Err(err) = fs::create_dir_all(&spill_dir) {
            log::warn!("[mesh_store] cannot create {}: {err}", spill_dir.display());
        }
        Self::with_budget(budget_bytes, Some(Instant::now()), true, spill_dir)
    }

    fn with_budget(
        budget_bytes: usize,
        last_budget_refresh: Option<Instant>,
        background_relief: bool,
        spill_dir: PathBuf,
    ) -> Self {
        Self {
            inner: Mutex::new(Inner {
                slots: HashMap::new(),
                next_id: 1,
                clock: 0,
                bytes: 0,
                evicted: HashSet::new(),
                evicted_order: VecDeque::new(),
                stats: StoreStats {
                    budget_bytes,
                    ..StoreStats::default()
                },
                last_budget_refresh,
                leases: HashMap::new(),
            }),
            relieving: AtomicBool::new(false),
            background_relief,
            spill_dir,
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        // A panic while holding the lock leaves the map consistent: every mutation below is a
        // single insert or remove, so a poisoned guard is still safe to use.
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Stores an entry and returns its id. Ids are opaque and never reused.
    pub fn put(&self, owner: Owner, entry: Entry) -> String {
        let bytes = entry.byte_len();
        let mut inner = self.lock();
        let id = format!("m{}", inner.next_id);
        inner.next_id += 1;
        inner.clock += 1;
        let last_used = inner.clock;
        inner.slots.insert(
            id.clone(),
            Slot {
                entry: Arc::new(entry),
                owner,
                bytes,
                last_used,
                leases: 0,
            },
        );
        inner.bytes += bytes;
        inner.stats.peak_bytes = inner.stats.peak_bytes.max(inner.bytes);
        inner.refresh_budget();
        drop(inner);
        self.after_growth(&id);
        id
    }

    /// The entry under `id`, shared. An operation holds the `Arc` while it runs, so an eviction
    /// or a drop meanwhile only releases the store's reference.
    pub fn get(&self, id: &str) -> Result<Arc<Entry>, StoreError> {
        let mut inner = self.lock();
        inner.clock += 1;
        let clock = inner.clock;
        match inner.slots.get_mut(id) {
            Some(slot) => {
                slot.last_used = clock;
                Ok(slot.entry.clone())
            }
            None => Err(inner.miss(id)),
        }
    }

    /// Who owns `id`. A result belongs to whoever owned its input.
    pub fn owner_of(&self, id: &str) -> Result<Owner, StoreError> {
        let mut inner = self.lock();
        match inner.slots.get(id) {
            Some(slot) => Ok(slot.owner.clone()),
            None => Err(inner.miss(id)),
        }
    }

    /// Who owns a result: the client `client_id` names, or whoever owns `input`.
    pub fn result_owner(&self, input: &str, client_id: Option<&str>) -> Result<Owner, StoreError> {
        match client_id.map(str::trim).filter(|c| !c.is_empty()) {
            Some(client) => Ok(Owner::Frontend(client.to_string())),
            None => self.owner_of(input),
        }
    }

    /// Removes `id` and returns its contents: without a copy when nothing else holds the entry,
    /// as a copy when an operation still does.
    pub fn take(&self, id: &str) -> Result<Entry, StoreError> {
        self.take_counting_copies(id).map(|(entry, _)| entry)
    }

    /// `take`, and whether it had to copy.
    fn take_counting_copies(&self, id: &str) -> Result<(Entry, bool), StoreError> {
        self.warm(id)?;
        let shared = {
            let mut inner = self.lock();
            match inner.remove(id) {
                Some(slot) => slot.entry,
                None => return Err(inner.miss(id)),
            }
        };
        Ok(match Arc::try_unwrap(shared) {
            Ok(entry) => (entry, false),
            Err(still_shared) => ((*still_shared).clone(), true),
        })
    }

    /// `wrong_kind` (entry left in place) unless `accepts` takes the entry under `id`.
    fn check_kind(
        &self,
        id: &str,
        expected: &'static str,
        accepts: impl Fn(&Entry) -> bool,
    ) -> Result<(), StoreError> {
        let mut inner = self.lock();
        match inner.slots.get(id) {
            Some(slot) if !accepts(&slot.entry) => Err(wrong_kind(id, expected, slot.entry.kind())),
            Some(_) => Ok(()),
            None => Err(inner.miss(id)),
        }
    }

    /// The indexed mesh under `id`, shared.
    pub fn get_indexed(&self, id: &str) -> Result<Arc<IndexedMesh>, StoreError> {
        self.warm(id)?;
        let entry = self.get(id)?;
        match &*entry {
            Entry::Indexed(mesh) => Ok(mesh.clone()),
            other => Err(wrong_kind(id, EntryKind::Indexed.as_str(), other.kind())),
        }
    }

    /// Unpacks `id` back into RAM when it is packed or spilled.
    fn warm(&self, id: &str) -> Result<(), StoreError> {
        let cold = self
            .lock()
            .slots
            .get(id)
            .is_some_and(|slot| matches!(*slot.entry, Entry::Packed(_) | Entry::Spilled(_)));
        if cold {
            self.restore_hot(id)?;
        }
        Ok(())
    }

    /// Unpacks the packed or spilled mesh under `id` into RAM and puts it back in its slot. A
    /// mesh that cannot be read back is evicted and reads as `expired`.
    fn restore_hot(&self, id: &str) -> Result<Arc<IndexedMesh>, StoreError> {
        let entry = {
            let mut inner = self.lock();
            match inner.slots.get(id) {
                Some(slot) => slot.entry.clone(),
                None => return Err(inner.miss(id)),
            }
        };
        let unpacked = match &*entry {
            Entry::Indexed(mesh) => return Ok(mesh.clone()),
            Entry::Packed(bytes) => packed::unpack(bytes).map_err(|err| err.to_string()),
            Entry::Spilled(spilled) => match fs::read(&spilled.path) {
                Ok(bytes) => packed::unpack(&bytes).map_err(|err| err.to_string()),
                Err(err) => {
                    // Another reader restored the slot and removed the file.
                    if err.kind() == io::ErrorKind::NotFound {
                        if let Some(mesh) = self.lock().indexed(id) {
                            return Ok(mesh);
                        }
                    }
                    Err(err.to_string())
                }
            },
            other => return Err(wrong_kind(id, EntryKind::Indexed.as_str(), other.kind())),
        };
        let mut inner = self.lock();
        let mesh = match unpacked {
            Ok(mesh) => Arc::new(mesh),
            Err(err) => {
                if let Some(mesh) = inner.indexed(id) {
                    return Ok(mesh);
                }
                if !inner.holds(id, &entry) {
                    return Err(StoreError::Expired(id.to_string()));
                }
                log::warn!("[mesh_store] cannot restore {id}: {err}");
                inner.evict(id);
                return Err(inner.miss(id));
            }
        };
        if !inner.holds(id, &entry) {
            return Ok(inner.indexed(id).unwrap_or(mesh));
        }
        inner.swap(
            id,
            &entry,
            Entry::Indexed(mesh.clone()),
            indexed_byte_len(&mesh),
        );
        inner.clock += 1;
        let clock = inner.clock;
        if let Some(slot) = inner.slots.get_mut(id) {
            slot.last_used = clock;
        }
        inner.stats.peak_bytes = inner.stats.peak_bytes.max(inner.bytes);
        drop(inner);
        if let Entry::Spilled(spilled) = &*entry {
            let _ = fs::remove_file(&spilled.path);
        }
        self.after_growth(id);
        Ok(mesh)
    }

    /// The indexed meshes under `ids`, in order, read under one lock. Fails with `Missing`
    /// naming every id that is expired or unknown.
    pub fn get_indexed_many<S: AsRef<str>>(
        &self,
        ids: &[S],
    ) -> Result<Vec<Arc<IndexedMesh>>, StoreError> {
        let mut failed = HashSet::new();
        for id in ids {
            if self.warm(id.as_ref()).is_err() {
                failed.insert(id.as_ref());
            }
        }
        let mut inner = self.lock();
        inner.clock += 1;
        let clock = inner.clock;
        let mut meshes = Vec::with_capacity(ids.len());
        let mut missing = Vec::new();
        for id in ids {
            let id = id.as_ref();
            match inner.slots.get_mut(id) {
                Some(slot) => {
                    slot.last_used = clock;
                    match &*slot.entry {
                        Entry::Indexed(mesh) => meshes.push(mesh.clone()),
                        other => {
                            return Err(wrong_kind(id, EntryKind::Indexed.as_str(), other.kind()))
                        }
                    }
                }
                None => {
                    if !failed.contains(id) {
                        inner.miss(id);
                    }
                    missing.push(id.to_string());
                }
            }
        }
        if missing.is_empty() {
            Ok(meshes)
        } else {
            Err(StoreError::Missing(missing))
        }
    }

    /// Keeps the present ids among `ids` from eviction until `release_lease(lease_id)`, and
    /// returns the ids that are expired or unknown. A second call with the same `lease_id`
    /// adds to it.
    pub fn lease<S: AsRef<str>>(&self, lease_id: &str, owner: Owner, ids: &[S]) -> Vec<String> {
        let mut inner = self.lock();
        let mut leased = Vec::new();
        let mut missing = Vec::new();
        for id in ids {
            let id = id.as_ref();
            match inner.slots.get_mut(id) {
                Some(slot) => {
                    slot.leases += 1;
                    leased.push(id.to_string());
                }
                None => {
                    inner.miss(id);
                    missing.push(id.to_string());
                }
            }
        }
        inner
            .leases
            .entry(lease_id.to_string())
            .or_insert_with(|| (owner, Vec::new()))
            .1
            .extend(leased);
        missing
    }

    /// Ends a lease. An unknown lease is not an error.
    pub fn release_lease(&self, lease_id: &str) {
        self.lock().release_lease(lease_id);
    }

    /// A copy of `id` as bytes: an indexed mesh as DFIM, a buffer as itself.
    pub fn read_bytes(&self, id: &str) -> Result<Vec<u8>, StoreError> {
        self.warm(id)?;
        let entry = self.get(id)?;
        match &*entry {
            Entry::Indexed(mesh) => Ok(dfim::encode(mesh)),
            Entry::Buffer(bytes) => Ok(bytes.clone()),
            other => Err(wrong_kind(id, BYTES_KINDS, other.kind())),
        }
    }

    /// Removes `id` and returns it as `read_bytes` does; a session stays in place.
    pub fn take_bytes(&self, id: &str) -> Result<Vec<u8>, StoreError> {
        self.check_kind(id, BYTES_KINDS, |entry| !matches!(entry, Entry::Session(_)))?;
        match self.take(id)? {
            Entry::Indexed(mesh) => Ok(dfim::encode(&mesh)),
            Entry::Buffer(bytes) => Ok(bytes),
            other => Err(wrong_kind(id, BYTES_KINDS, other.kind())),
        }
    }

    /// Removes the indexed mesh under `id` and returns it. An id of another kind fails with
    /// `wrong_kind` and is left where it is.
    pub fn take_indexed(&self, id: &str) -> Result<Arc<IndexedMesh>, StoreError> {
        self.warm(id)?;
        let mut inner = self.lock();
        match inner.slots.get(id) {
            Some(slot) => match &*slot.entry {
                Entry::Indexed(mesh) => {
                    let mesh = mesh.clone();
                    inner.remove(id);
                    Ok(mesh)
                }
                other => Err(wrong_kind(id, EntryKind::Indexed.as_str(), other.kind())),
            },
            None => Err(inner.miss(id)),
        }
    }

    /// `take_indexed` as an owned mesh, and whether it had to copy one an operation still held.
    pub fn take_indexed_counting_copies(
        &self,
        id: &str,
    ) -> Result<(IndexedMesh, bool), StoreError> {
        Ok(match Arc::try_unwrap(self.take_indexed(id)?) {
            Ok(mesh) => (mesh, false),
            Err(shared) => ((*shared).clone(), true),
        })
    }

    /// The hollowing session under `id`.
    pub fn hollow_source(&self, id: &str) -> Result<Arc<HollowSource>, StoreError> {
        let entry = self.get(id)?;
        match &*entry {
            Entry::Session(Session::Hollow(source)) => Ok(source.clone()),
            other => Err(wrong_kind(
                id,
                EntryKind::HollowSession.as_str(),
                other.kind(),
            )),
        }
    }

    /// The organic cut session under `id`.
    pub fn organic_cut_source(&self, id: &str) -> Result<Arc<OrganicCutSource>, StoreError> {
        let entry = self.get(id)?;
        match &*entry {
            Entry::Session(Session::OrganicCut(source)) => Ok(source.clone()),
            other => Err(wrong_kind(
                id,
                EntryKind::OrganicCutSession.as_str(),
                other.kind(),
            )),
        }
    }

    /// Drops these ids and returns how many were present. An id already gone is not an error:
    /// a drop in a `finally` must not fail because an eviction got there first.
    pub fn drop_ids<S: AsRef<str>>(&self, ids: &[S]) -> usize {
        let mut dropped = 0;
        let mut inner = self.lock();
        for id in ids {
            if inner.remove(id.as_ref()).is_some() {
                dropped += 1;
            }
        }
        dropped
    }

    /// Drops every entry of a frontend client other than `current`, and returns how many went.
    ///
    /// The frontend calls this once per page load: whatever an earlier load left behind (a
    /// reload mid-operation, a crash, a forgotten drop) has no one left to read it.
    pub fn drop_other_frontend_clients(&self, current: &str) -> usize {
        let mut inner = self.lock();
        let stale_leases: Vec<String> = inner
            .leases
            .iter()
            .filter(|(_, (owner, _))| match owner {
                Owner::Frontend(client) => client != current,
            })
            .map(|(lease_id, _)| lease_id.clone())
            .collect();
        for lease_id in &stale_leases {
            inner.release_lease(lease_id);
        }
        let stale: Vec<String> = inner
            .slots
            .iter()
            .filter(|(_, slot)| match &slot.owner {
                Owner::Frontend(client) => client != current,
            })
            .map(|(id, _)| id.clone())
            .collect();
        for id in &stale {
            inner.remove(id);
        }
        stale.len()
    }

    pub fn stats(&self) -> StoreStats {
        let inner = self.lock();
        let mut stats = StoreStats {
            entries: inner.slots.len(),
            bytes: inner.bytes,
            ..inner.stats.clone()
        };
        for slot in inner.slots.values() {
            match &*slot.entry {
                Entry::Packed(bytes) => stats.packed_bytes += bytes.len(),
                Entry::Spilled(spilled) => stats.spilled_bytes += spilled.bytes,
                _ => {}
            }
        }
        stats
    }

    /// Relieves the budget after it grew: on this thread past the high-water mark or when the
    /// store has no background relief, else on a background thread.
    fn after_growth(&self, keep: &str) {
        let (bytes, budget) = {
            let inner = self.lock();
            (inner.bytes, inner.stats.budget_bytes)
        };
        if !self.background_relief || bytes > budget + budget / 4 {
            self.relieve_pressure(keep);
        } else if bytes > budget {
            spawn_background_relief();
        }
    }

    /// Brings the store inside its budget, one step at a time: evicts the least recently used
    /// unleased entry, else packs the least recently used leased mesh, else spills the least
    /// recently used packed mesh to disk. `keep` is never evicted or packed, so a single mesh
    /// larger than the budget still goes through. Returns whether the store fits.
    fn relieve_pressure(&self, keep: &str) -> bool {
        loop {
            let (id, entry) = {
                let mut inner = self.lock();
                inner.cap_spilled();
                if inner.bytes <= inner.stats.budget_bytes {
                    return true;
                }
                if let Some((id, _)) = inner.lru(|id, slot| id != keep && slot.leases == 0) {
                    inner.evict(&id);
                    continue;
                }
                let leased = inner.lru(|id, slot| {
                    id != keep && slot.leases > 0 && matches!(*slot.entry, Entry::Indexed(_))
                });
                match leased
                    .or_else(|| inner.lru(|_, slot| matches!(*slot.entry, Entry::Packed(_))))
                {
                    Some(found) => found,
                    None => return false,
                }
            };
            match &*entry {
                Entry::Indexed(mesh) => {
                    let bytes = Arc::new(packed::pack(mesh));
                    let len = bytes.len();
                    let mut inner = self.lock();
                    if inner.swap(&id, &entry, Entry::Packed(bytes), len) {
                        inner.stats.packs += 1;
                    }
                }
                Entry::Packed(bytes) if !self.spill(&id, &entry, bytes) => return false,
                _ => {}
            }
        }
    }

    /// Writes the packed mesh `entry` holds to disk and swaps the slot to it. Returns `false`
    /// when the file could not be written.
    fn spill(&self, id: &str, entry: &Arc<Entry>, bytes: &[u8]) -> bool {
        static NEXT_FILE: AtomicU64 = AtomicU64::new(0);
        let path = self.spill_dir.join(format!(
            "mesh-{id}-{}.bin",
            NEXT_FILE.fetch_add(1, Ordering::Relaxed)
        ));
        if let Err(err) = fs::create_dir_all(&self.spill_dir).and_then(|()| fs::write(&path, bytes))
        {
            log::warn!(
                "[mesh_store] cannot spill {id} to {}: {err}",
                path.display()
            );
            let _ = fs::remove_file(&path);
            return false;
        }
        let spilled = Entry::Spilled(SpilledMesh {
            path: path.clone(),
            bytes: bytes.len() as u64,
        });
        let mut inner = self.lock();
        if inner.swap(id, entry, spilled, 0) {
            inner.stats.spills += 1;
        } else {
            drop(inner);
            let _ = fs::remove_file(&path);
        }
        true
    }

    /// The id of the most recently used entry.
    fn most_recent(&self) -> String {
        let inner = self.lock();
        inner
            .slots
            .iter()
            .max_by_key(|(_, slot)| slot.last_used)
            .map(|(id, _)| id.clone())
            .unwrap_or_default()
    }
}

impl Drop for MeshStore {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.spill_dir);
    }
}

impl Inner {
    /// The error for an id that is not in the map, counting it when it was evicted.
    fn miss(&mut self, id: &str) -> StoreError {
        if self.evicted.contains(id) {
            self.stats.expired_reads += 1;
            StoreError::Expired(id.to_string())
        } else {
            StoreError::Unknown(id.to_string())
        }
    }

    fn release_lease(&mut self, lease_id: &str) {
        let Some((_, ids)) = self.leases.remove(lease_id) else {
            return;
        };
        for id in ids {
            if let Some(slot) = self.slots.get_mut(&id) {
                slot.leases = slot.leases.saturating_sub(1);
            }
        }
    }

    /// Re-reads the budget from RAM when the last read is older than the refresh interval.
    fn refresh_budget(&mut self) {
        let Some(last) = self.last_budget_refresh else {
            return;
        };
        if last.elapsed() < BUDGET_REFRESH_INTERVAL {
            return;
        }
        self.last_budget_refresh = Some(Instant::now());
        let (total, available) = read_ram();
        let budget_bytes = resident_budget_bytes(total, available);
        if budget_bytes != self.stats.budget_bytes {
            self.stats.budget_bytes = budget_bytes;
            log_budget(budget_bytes, total, available);
        }
    }

    /// The indexed mesh under `id`, when the slot holds one.
    fn indexed(&self, id: &str) -> Option<Arc<IndexedMesh>> {
        match &*self.slots.get(id)?.entry {
            Entry::Indexed(mesh) => Some(mesh.clone()),
            _ => None,
        }
    }

    /// Whether the slot under `id` still holds `entry`.
    fn holds(&self, id: &str, entry: &Arc<Entry>) -> bool {
        self.slots
            .get(id)
            .is_some_and(|slot| Arc::ptr_eq(&slot.entry, entry))
    }

    /// Replaces `expected` under `id` with `replacement`, which costs `bytes`. Returns `false`
    /// and changes nothing when the slot no longer holds `expected`.
    fn swap(&mut self, id: &str, expected: &Arc<Entry>, replacement: Entry, bytes: usize) -> bool {
        let Some(slot) = self
            .slots
            .get_mut(id)
            .filter(|slot| Arc::ptr_eq(&slot.entry, expected))
        else {
            return false;
        };
        let freed = std::mem::replace(&mut slot.bytes, bytes);
        slot.entry = Arc::new(replacement);
        self.bytes = self.bytes - freed + bytes;
        true
    }

    /// The least recently used entry `pick` accepts.
    fn lru(&self, pick: impl Fn(&str, &Slot) -> bool) -> Option<(String, Arc<Entry>)> {
        self.slots
            .iter()
            .filter(|(id, slot)| pick(id, slot))
            .min_by_key(|(_, slot)| slot.last_used)
            .map(|(id, slot)| (id.clone(), slot.entry.clone()))
    }

    /// Removes the slot under `id`, with its budget bytes and its spill file.
    fn remove(&mut self, id: &str) -> Option<Slot> {
        let slot = self.slots.remove(id)?;
        self.bytes -= slot.bytes;
        if let Entry::Spilled(spilled) = &*slot.entry {
            let _ = fs::remove_file(&spilled.path);
        }
        Some(slot)
    }

    /// Removes `id` and remembers it, so a late read says `expired`.
    fn evict(&mut self, id: &str) {
        if self.remove(id).is_none() {
            return;
        }
        self.stats.evictions += 1;
        log::warn!("[mesh_store] evicted {id}");
        self.evicted.insert(id.to_string());
        self.evicted_order.push_back(id.to_string());
        if self.evicted_order.len() > REMEMBERED_EVICTIONS {
            if let Some(oldest) = self.evicted_order.pop_front() {
                self.evicted.remove(&oldest);
            }
        }
    }

    /// Evicts the least recently used spilled meshes while they hold more than
    /// `MAX_SPILLED_BYTES` of disk.
    fn cap_spilled(&mut self) {
        loop {
            let spilled: u64 = self
                .slots
                .values()
                .map(|slot| match &*slot.entry {
                    Entry::Spilled(spilled) => spilled.bytes,
                    _ => 0,
                })
                .sum();
            if spilled <= MAX_SPILLED_BYTES {
                return;
            }
            match self.lru(|_, slot| matches!(*slot.entry, Entry::Spilled(_))) {
                Some((id, _)) => self.evict(&id),
                None => return,
            }
        }
    }
}

/// What `read_bytes` and `take_bytes` accept, as a `wrong_kind` error names it.
const BYTES_KINDS: &str = "indexed mesh or buffer";

fn wrong_kind(id: &str, expected: &'static str, found: EntryKind) -> StoreError {
    StoreError::WrongKind {
        id: id.to_string(),
        expected,
        found,
    }
}

fn log_budget(budget_bytes: usize, total: u64, available: u64) {
    log::info!(
        "[mesh_store] budget {} MiB (total {}, available {})",
        budget_bytes as u64 / MIB,
        total / MIB,
        available / MIB
    );
}

/// The process's store.
pub fn global() -> &'static MeshStore {
    static STORE: OnceLock<MeshStore> = OnceLock::new();
    STORE.get_or_init(MeshStore::sized_from_ram)
}

/// Relieves the process store's budget on a background thread, one thread at a time. A `put`
/// that lands while the thread finishes finds the flag still set, so the thread looks again
/// after clearing it.
fn spawn_background_relief() {
    let store = global();
    let claim = || {
        store
            .relieving
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
    };
    if !claim() {
        return;
    }
    std::thread::spawn(move || loop {
        let fits = store.relieve_pressure(&store.most_recent());
        store.relieving.store(false, Ordering::Release);
        let over = {
            let inner = store.lock();
            inner.bytes > inner.stats.budget_bytes
        };
        if !fits || !over || !claim() {
            break;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn client(name: &str) -> Owner {
        Owner::Frontend(name.to_string())
    }

    fn buffer(len: usize, fill: u8) -> Entry {
        Entry::Buffer(vec![fill; len])
    }

    fn indexed(mesh: IndexedMesh) -> Entry {
        Entry::Indexed(Arc::new(mesh))
    }

    #[test]
    fn each_put_gets_its_own_id_and_reads_back_its_own_bytes() {
        let store = MeshStore::new(1 << 20);
        let a = store.put(client("c"), buffer(36, 1));
        let b = store.put(client("c"), buffer(72, 2));
        assert_ne!(a, b);
        assert_eq!(store.get(&a).unwrap().bytes(), Some(&[1u8; 36][..]));
        assert_eq!(store.get(&b).unwrap().bytes(), Some(&[2u8; 72][..]));
        assert_eq!(store.stats().entries, 2);
        assert_eq!(store.stats().bytes, 108);
    }

    #[test]
    fn a_dropped_id_is_unknown_and_a_second_drop_is_not_an_error() {
        let store = MeshStore::new(1 << 20);
        let a = store.put(client("c"), buffer(36, 1));
        assert_eq!(store.drop_ids(&[a.clone()]), 1);
        assert_eq!(store.drop_ids(&[a.clone()]), 0);
        let err = store.get(&a).unwrap_err();
        assert_eq!(err.code(), "unknown");
        assert!(err.to_string().starts_with("mesh-store/unknown:"), "{err}");
        assert_eq!(store.stats().bytes, 0);
    }

    #[test]
    fn going_over_budget_releases_the_least_recently_used_entry_and_says_expired() {
        let store = MeshStore::new(100);
        let old = store.put(client("c"), buffer(40, 1));
        let used = store.put(client("c"), buffer(40, 2));
        // Reading `old` makes `used` the least recently used one.
        store.get(&old).unwrap();
        let new = store.put(client("c"), buffer(40, 3));

        assert_eq!(store.get(&used).unwrap_err().code(), "expired");
        assert!(store.get(&old).is_ok());
        assert!(store.get(&new).is_ok());
        let stats = store.stats();
        assert_eq!(stats.evictions, 1);
        assert_eq!(stats.expired_reads, 1);
        assert_eq!(stats.bytes, 80);
        assert_eq!(stats.peak_bytes, 120);
    }

    #[test]
    fn a_mesh_larger_than_the_budget_is_still_stored() {
        let store = MeshStore::new(10);
        let big = store.put(client("c"), indexed(one_triangle()));
        assert_eq!(store.get_indexed(&big).unwrap().triangles.len(), 1);
    }

    #[test]
    fn an_operation_holding_an_entry_keeps_it_through_an_eviction() {
        let store = MeshStore::new(50);
        let a = store.put(client("c"), buffer(40, 7));
        let held = store.get(&a).unwrap();
        store.put(client("c"), buffer(40, 8));
        assert_eq!(store.get(&a).unwrap_err().code(), "expired");
        assert_eq!(held.bytes(), Some(&[7u8; 40][..]));
    }

    #[test]
    fn the_budget_is_a_quarter_of_ram_capped_by_what_stays_free_and_never_under_512_mib() {
        let gib = 1024 * MIB;
        assert_eq!(
            resident_budget_bytes(32 * gib, 20 * gib),
            (8 * gib) as usize
        );
        assert_eq!(resident_budget_bytes(32 * gib, 5 * gib), (3 * gib) as usize);
        assert_eq!(
            resident_budget_bytes(8 * gib, 2 * gib),
            (512 * MIB) as usize
        );
        assert_eq!(resident_budget_bytes(8 * gib, 0), (512 * MIB) as usize);
    }

    #[test]
    fn a_leased_entry_is_not_evicted_until_the_lease_ends() {
        let store = MeshStore::new(100);
        let a = store.put(client("c"), buffer(40, 1));
        let b = store.put(client("c"), buffer(40, 2));
        let missing = store.lease("l", client("c"), &[a.clone(), b.clone(), "m999".into()]);
        assert_eq!(missing, vec!["m999".to_string()]);

        store.put(client("c"), buffer(40, 3));
        assert!(store.get(&a).is_ok());
        assert!(store.get(&b).is_ok());
        assert!(store.stats().bytes > store.stats().budget_bytes);

        store.release_lease("l");
        store.release_lease("l");
        store.get(&b).unwrap();
        store.put(client("c"), buffer(40, 4));
        assert_eq!(store.get(&a).unwrap_err().code(), "expired");
    }

    #[test]
    fn a_multi_id_read_names_every_missing_id() {
        let store = MeshStore::new(1 << 20);
        let a = store.put(client("c"), indexed(one_triangle()));
        let b = store.put(client("c"), indexed(one_triangle()));
        assert_eq!(store.get_indexed_many(&[&a, &b]).unwrap().len(), 2);
        store.drop_ids(std::slice::from_ref(&b));
        let err = store
            .get_indexed_many(&[a.as_str(), b.as_str(), "m999"])
            .unwrap_err();
        assert_eq!(err, StoreError::Missing(vec![b.clone(), "m999".into()]));
        assert_eq!(err.to_string(), format!("mesh-store/missing: {b},m999"));
    }

    #[test]
    fn a_reload_releases_an_earlier_page_loads_leases() {
        let store = MeshStore::new(100);
        let kept = store.put(client("new"), buffer(40, 1));
        let old = store.put(client("old"), buffer(40, 2));
        store.lease("l", client("new"), &[old.clone()]);
        store.lease("stale", client("old"), &[kept.clone()]);
        store.drop_other_frontend_clients("new");
        store.put(client("new"), buffer(40, 3));
        store.put(client("new"), buffer(40, 4));
        assert_eq!(store.get(&kept).unwrap_err().code(), "expired");
    }

    #[test]
    fn take_moves_the_bytes_out_when_nothing_else_holds_them() {
        let store = MeshStore::new(1 << 20);
        let a = store.put(client("c"), buffer(36, 4));
        let ptr = store.get(&a).unwrap().bytes().unwrap().as_ptr();
        let taken = store.take_bytes(&a).unwrap();
        assert_eq!(
            taken.as_ptr(),
            ptr,
            "take copied an entry nothing else held"
        );
        assert_eq!(store.get(&a).unwrap_err().code(), "unknown");
        assert_eq!(store.stats().bytes, 0);
    }

    #[test]
    fn take_copies_when_an_operation_still_holds_the_entry() {
        let store = MeshStore::new(1 << 20);
        let a = store.put(client("c"), buffer(36, 5));
        let held = store.get(&a).unwrap();
        let taken = store.take_bytes(&a).unwrap();
        assert_eq!(taken, vec![5u8; 36]);
        assert_eq!(held.bytes(), Some(&[5u8; 36][..]));
    }

    #[test]
    fn opening_a_frontend_client_drops_the_entries_of_earlier_ones() {
        let store = MeshStore::new(1 << 20);
        let stale = store.put(client("before-reload"), buffer(36, 1));
        let current = store.put(client("now"), buffer(36, 2));
        assert_eq!(store.drop_other_frontend_clients("now"), 1);
        assert_eq!(store.get(&stale).unwrap_err().code(), "unknown");
        assert!(store.get(&current).is_ok());
        assert_eq!(store.owner_of(&current).unwrap(), client("now"));
    }
    fn one_triangle() -> IndexedMesh {
        use dragonfruit_mesh_repair::Vec3;
        IndexedMesh {
            positions: vec![
                Vec3::new(0.0, 0.0, 0.0),
                Vec3::new(1.0, 0.0, 0.0),
                Vec3::new(0.0, 1.0, 0.0),
            ],
            triangles: vec![[0, 1, 2]],
        }
    }

    fn hollow_session() -> Entry {
        Entry::Session(Session::Hollow(Arc::new(HollowSource::new(Arc::new(
            one_triangle(),
        )))))
    }

    #[test]
    fn a_buffer_reads_back_as_bytes_but_is_not_an_indexed_mesh() {
        let store = MeshStore::new(1 << 20);
        let id = store.put(client("c"), Entry::Buffer(vec![9u8; 12]));
        assert_eq!(store.read_bytes(&id).unwrap(), vec![9u8; 12]);
        let err = store.get_indexed(&id).unwrap_err();
        assert_eq!(err.code(), "wrong_kind");
        assert!(
            err.to_string().starts_with("mesh-store/wrong_kind: '")
                && err.to_string().contains("holds a buffer"),
            "{err}"
        );
        assert_eq!(store.take_indexed(&id).unwrap_err().code(), "wrong_kind");
        assert_eq!(store.take_bytes(&id).unwrap(), vec![9u8; 12]);
        assert_eq!(store.stats().bytes, 0);
    }

    #[test]
    fn a_taken_mesh_is_gone_and_a_failed_take_leaves_the_entry() {
        let store = MeshStore::new(1 << 20);
        let id = store.put(client("c"), indexed(one_triangle()));
        let (taken, copied) = store.take_indexed_counting_copies(&id).unwrap();
        assert!(!copied);
        assert_eq!(taken.triangles, vec![[0, 1, 2]]);
        assert_eq!(
            store.take_indexed_counting_copies(&id).unwrap_err().code(),
            "unknown"
        );
        assert_eq!(store.stats().bytes, 0);

        let session = store.put(client("c"), hollow_session());
        assert_eq!(
            store
                .take_indexed_counting_copies(&session)
                .unwrap_err()
                .code(),
            "wrong_kind"
        );
        assert!(store.hollow_source(&session).is_ok());
    }

    #[test]
    fn a_session_is_not_bytes_and_a_failed_take_leaves_it_in_place() {
        let store = MeshStore::new(1 << 20);
        let id = store.put(client("c"), hollow_session());
        assert_eq!(store.stats().bytes, 3 * 12 + 12);
        assert_eq!(store.read_bytes(&id).unwrap_err().code(), "wrong_kind");
        assert_eq!(store.take_bytes(&id).unwrap_err().code(), "wrong_kind");
        assert!(store.hollow_source(&id).is_ok());
    }

    #[test]
    fn a_mesh_is_not_a_session() {
        let store = MeshStore::new(1 << 20);
        let id = store.put(client("c"), indexed(one_triangle()));
        let err = store.hollow_source(&id).unwrap_err();
        assert_eq!(err.code(), "wrong_kind");
        assert!(err.to_string().contains("not a hollow session"), "{err}");
    }

    #[test]
    fn an_indexed_mesh_reads_back_as_dfim() {
        let store = MeshStore::new(1 << 20);
        let id = store.put(client("c"), indexed(one_triangle()));
        let encoded = dfim::encode(&one_triangle());
        assert_eq!(store.read_bytes(&id).unwrap(), encoded);
        assert_eq!(store.take_bytes(&id).unwrap(), encoded);
        assert_eq!(store.get(&id).unwrap_err().code(), "unknown");
    }

    #[test]
    fn an_indexed_mesh_is_taken_once_and_counts_its_vertices_and_triangles() {
        let store = MeshStore::new(1 << 20);
        let id = store.put(client("c"), indexed(one_triangle()));
        assert_eq!(store.stats().bytes, 3 * 12 + 12);
        assert_eq!(store.get_indexed(&id).unwrap().positions.len(), 3);

        assert_eq!(store.take_indexed(&id).unwrap().triangles, vec![[0, 1, 2]]);
        assert_eq!(store.take_indexed(&id).unwrap_err().code(), "unknown");
        assert_eq!(store.stats().bytes, 0);
    }

    #[test]
    fn taking_a_mesh_an_operation_still_holds_copies_it_and_says_so() {
        let store = MeshStore::new(1 << 20);
        let id = store.put(client("c"), indexed(one_triangle()));
        let held = store.get(&id).unwrap();
        let (taken, copied) = store.take_indexed_counting_copies(&id).unwrap();
        assert!(copied);
        assert_eq!(taken.triangles, vec![[0, 1, 2]]);
        drop(held);

        let buffer = store.put(client("c"), Entry::Buffer(vec![0u8; 12]));
        assert_eq!(
            store
                .take_indexed_counting_copies(&buffer)
                .err()
                .unwrap()
                .code(),
            "wrong_kind"
        );
        assert!(store.get(&buffer).is_ok(), "a wrong kind stays where it is");
    }

    /// A wavy grid with `n` × `n` vertices.
    fn grid(n: u32) -> IndexedMesh {
        use dragonfruit_mesh_core::mesh::Vec3;
        let positions = (0..n * n)
            .map(|i| {
                let (x, y) = ((i % n) as f32, (i / n) as f32);
                Vec3::new(x * 0.37, y * 0.41, (x * 0.3).sin() * (y * 0.2).cos())
            })
            .collect();
        let mut triangles = Vec::new();
        for y in 0..n - 1 {
            for x in 0..n - 1 {
                let i = y * n + x;
                triangles.push([i, i + 1, i + n]);
                triangles.push([i + 1, i + n + 1, i + n]);
            }
        }
        IndexedMesh {
            positions,
            triangles,
        }
    }

    fn assert_same_mesh(a: &IndexedMesh, b: &IndexedMesh) {
        let bits = |m: &IndexedMesh| -> Vec<[u32; 3]> {
            m.positions
                .iter()
                .map(|p| [p.x.to_bits(), p.y.to_bits(), p.z.to_bits()])
                .collect()
        };
        assert_eq!(bits(a), bits(b));
        assert_eq!(a.triangles, b.triangles);
    }

    fn kind(store: &MeshStore, id: &str) -> EntryKind {
        store.get(id).unwrap().kind()
    }

    fn spill_path(store: &MeshStore, id: &str) -> PathBuf {
        match &*store.get(id).unwrap() {
            Entry::Spilled(spilled) => spilled.path.clone(),
            other => panic!("{id} holds a {}", other.kind().as_str()),
        }
    }

    /// Puts a leased mesh and then an unleased one into a store too small to pack the first.
    fn spilled_store(mesh: &IndexedMesh) -> (MeshStore, String) {
        let store = MeshStore::new(16);
        let a = store.put(client("c"), indexed(mesh.clone()));
        store.lease("history:1", client("c"), std::slice::from_ref(&a));
        store.put(client("c"), indexed(grid(60)));
        (store, a)
    }

    #[test]
    fn leased_meshes_over_budget_are_packed_rather_than_evicted() {
        let mesh = grid(60);
        let raw = indexed_byte_len(&mesh);
        let store = MeshStore::new(raw + raw / 2);
        let a = store.put(client("c"), indexed(mesh.clone()));
        store.lease("history:1", client("c"), std::slice::from_ref(&a));
        let b = store.put(client("c"), indexed(grid(60)));

        assert_eq!(kind(&store, &a), EntryKind::Packed);
        assert_eq!(kind(&store, &b), EntryKind::Indexed);
        let stats = store.stats();
        assert_eq!((stats.packs, stats.evictions), (1, 0));
        assert!(stats.packed_bytes > 0 && stats.bytes <= stats.budget_bytes);

        assert_same_mesh(&store.get_indexed(&a).unwrap(), &mesh);
        assert_eq!(kind(&store, &a), EntryKind::Indexed);
    }

    #[test]
    fn a_leased_mesh_is_spilled_when_packing_is_not_enough_and_restored_on_read() {
        let mesh = grid(60);
        let (store, a) = spilled_store(&mesh);
        let path = spill_path(&store, &a);
        assert!(path.exists());
        let stats = store.stats();
        assert_eq!((stats.packs, stats.spills, stats.evictions), (1, 1, 0));
        assert!(stats.spilled_bytes > 0);

        assert_same_mesh(&store.get_indexed(&a).unwrap(), &mesh);
        assert!(!path.exists());
        assert_eq!(store.stats().spilled_bytes, 0);
    }

    #[test]
    fn a_corrupt_spill_file_reads_as_expired() {
        let (store, a) = spilled_store(&grid(60));
        fs::write(spill_path(&store, &a), b"not a packed mesh").unwrap();
        assert_eq!(store.get_indexed(&a).unwrap_err().code(), "expired");
        assert_eq!(store.get(&a).unwrap_err().code(), "expired");
    }

    #[test]
    fn unleased_entries_are_evicted_before_packed_meshes_are_spilled() {
        let mesh = grid(60);
        let raw = indexed_byte_len(&mesh);
        let packed_len = packed::pack(&mesh).len();
        let store = MeshStore::new(raw + packed_len + packed_len / 2);
        let a = store.put(client("c"), indexed(mesh));
        store.lease("history:1", client("c"), std::slice::from_ref(&a));
        let b = store.put(client("c"), indexed(grid(60)));
        assert_eq!(kind(&store, &a), EntryKind::Packed);

        let c = store.put(client("c"), indexed(grid(60)));
        assert_eq!(store.get(&b).unwrap_err().code(), "expired");
        assert_eq!(kind(&store, &a), EntryKind::Packed);
        assert_eq!(kind(&store, &c), EntryKind::Indexed);
        assert_eq!(store.stats().spills, 0);
    }
}
