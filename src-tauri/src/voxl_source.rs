//! Scene files read natively. `voxl_open_file` reads a `.voxl`'s directory and JSON chunks;
//! the file then stays open under a source id until the app exits, so its other chunks
//! (`MESH`, `BODY`, `ORIG`, the modifier snapshots) are loaded or copied into a save by
//! range later, even after a save replaced the file on disk. `docs/dev/tauri-ipc-bridge.md`
//! has the contract.

use std::collections::HashMap;
use std::fs::File;
use std::io::{ErrorKind, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use dragonfruit_mesh_core::mesh::{IndexedMesh, Vec3};
use dragonfruit_mesh_repair::io;
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;

use crate::mesh_pool::on_mesh_pool;
use crate::mesh_resident::{
    blocking, classified, keep_resident, response_json, LoadResidentResponse, ResidentBody,
};
use crate::mesh_store::{self, Entry, MeshStore, Owner};

const HEADER_SIZE: u64 = 16;
const DIR_ENTRY_SIZE: u64 = 20;
const MAX_CHUNKS: u32 = 10_000;
const MAX_RESERVE: u64 = 2 << 30;
const COPY_BUFFER: u64 = 512 * 1024;

/// An opened scene file. `stamp` is the handle's metadata when it was opened: a write into
/// the file changes it, a rename over its path does not.
pub(crate) struct OpenSource {
    path: PathBuf,
    file: Mutex<File>,
    stamp: String,
    len: u64,
}

static SOURCES: LazyLock<Mutex<HashMap<String, Arc<OpenSource>>>> = LazyLock::new(Default::default);
static NEXT_SOURCE: AtomicU64 = AtomicU64::new(1);

fn sources() -> MutexGuard<'static, HashMap<String, Arc<OpenSource>>> {
    SOURCES
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The source `id` names.
pub(crate) fn source(id: &str) -> Result<Arc<OpenSource>, String> {
    sources()
        .get(id)
        .cloned()
        .ok_or_else(|| format!("voxl-source/unknown: {id}"))
}

fn handle_stamp(file: &File) -> Result<String, String> {
    let meta = file
        .metadata()
        .map_err(|e| format!("Failed to inspect the scene file: {e}"))?;
    let nanos = |time: std::io::Result<SystemTime>| {
        time.ok()
            .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
            .map_or(0, |since| since.as_nanos())
    };
    Ok(format!(
        "{}:{}:{}",
        meta.len(),
        nanos(meta.modified()),
        nanos(meta.created())
    ))
}

impl OpenSource {
    fn open(path: &Path) -> Result<Self, String> {
        let file =
            File::open(path).map_err(|e| format!("Failed to open '{}': {e}", path.display()))?;
        let stamp = handle_stamp(&file)?;
        let len = file
            .metadata()
            .map_err(|e| format!("Failed to inspect '{}': {e}", path.display()))?
            .len();
        Ok(Self {
            path: path.to_path_buf(),
            file: Mutex::new(file),
            stamp,
            len,
        })
    }

    /// The file, unchanged since it was opened and positioned at `offset`, with `length`
    /// bytes left from there.
    fn positioned(
        &self,
        id: &str,
        offset: u64,
        length: u64,
    ) -> Result<MutexGuard<'_, File>, String> {
        let mut file = self
            .file
            .lock()
            .map_err(|e| format!("voxl-source: lock poisoned: {e}"))?;
        if handle_stamp(&file)? != self.stamp {
            return Err(format!("voxl-source/changed: {id}"));
        }
        if offset.checked_add(length).is_none_or(|end| end > self.len) {
            return Err(format!(
                "voxl-source/out-of-bounds: {length} bytes at {offset} in a {}-byte file",
                self.len
            ));
        }
        file.seek(SeekFrom::Start(offset)).map_err(|e| {
            format!(
                "Failed to seek to {offset} in '{}': {e}",
                self.path.display()
            )
        })?;
        Ok(file)
    }

    /// `length` bytes at `offset`, inflated when `compression` is 1. An inflated chunk must
    /// come to `expected_len` bytes.
    pub(crate) fn read_range(
        &self,
        id: &str,
        offset: u64,
        length: u64,
        compression: u16,
        expected_len: Option<u64>,
    ) -> Result<Vec<u8>, String> {
        let raw = {
            let mut file = self.positioned(id, offset, length)?;
            let mut raw = vec![0u8; length as usize];
            file.read_exact(&mut raw).map_err(|e| {
                format!(
                    "voxl-source/short-read: {length} bytes at {offset} in '{}': {e}",
                    self.path.display()
                )
            })?;
            raw
        };
        match compression {
            0 => Ok(raw),
            1 => {
                let reserve = expected_len.unwrap_or(0).min(MAX_RESERVE) as usize;
                let mut inflated = Vec::with_capacity(reserve);
                flate2::read::ZlibDecoder::new(raw.as_slice())
                    .read_to_end(&mut inflated)
                    .map_err(|e| format!("Failed to inflate the chunk at {offset}: {e}"))?;
                if let Some(expected) = expected_len.filter(|&n| n != inflated.len() as u64) {
                    return Err(format!(
                        "size mismatch after decompression: {} bytes, expected {expected}",
                        inflated.len()
                    ));
                }
                Ok(inflated)
            }
            other => Err(format!("Unsupported chunk compression {other}")),
        }
    }

    /// Copies `length` bytes at `offset` to `out` as stored, and returns the count.
    pub(crate) fn copy_range(
        &self,
        id: &str,
        offset: u64,
        length: u64,
        out: &mut File,
    ) -> Result<u64, String> {
        let mut file = self.positioned(id, offset, length)?;
        let mut buffer = vec![0u8; length.min(COPY_BUFFER) as usize];
        let mut copied = 0u64;
        while copied < length {
            let want = (length - copied).min(COPY_BUFFER) as usize;
            let read = match file.read(&mut buffer[..want]) {
                Ok(0) => break,
                Ok(read) => read,
                Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                Err(e) => return Err(format!("Failed to read '{}': {e}", self.path.display())),
            };
            out.write_all(&buffer[..read])
                .map_err(|e| format!("Failed to write the copied chunk: {e}"))?;
            copied += read as u64;
        }
        if copied < length {
            return Err(format!(
                "voxl-source/short-read: {copied} of {length} bytes at {offset} in '{}'",
                self.path.display()
            ));
        }
        Ok(copied)
    }
}

/// Where a chunk is stored in its file.
#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChunkRange {
    offset: u64,
    compressed_size: u64,
    compression: u16,
    uncompressed_size: u64,
}

struct ChunkEntry {
    kind: String,
    index: u16,
    range: ChunkRange,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoxlChunk {
    index: u16,
    range: ChunkRange,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoxlModifier {
    kind: String,
    index: u16,
    range: ChunkRange,
}

/// The document chunks as stored and the ranges of every chunk left in the file.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoxlOpenResult {
    source_id: String,
    meta: Box<RawValue>,
    scene: Option<Box<RawValue>>,
    models: Option<Box<RawValue>>,
    supports: Box<RawValue>,
    extensions: Option<Box<RawValue>>,
    materials: Option<Box<RawValue>>,
    meshes: Vec<VoxlChunk>,
    bodies: Vec<VoxlChunk>,
    originals: Vec<VoxlChunk>,
    modifiers: Vec<VoxlModifier>,
}

/// Opens a `.voxl` and returns its document with the ranges of its mesh, body, original and
/// modifier-snapshot chunks. Nothing is loaded into the mesh store.
#[tauri::command]
pub async fn voxl_open_file(path: String) -> Result<VoxlOpenResult, String> {
    blocking("voxl_open_file", move || open_file(Path::new(&path))).await
}

/// Parses a `MESH` chunk of an opened scene file and keeps it resident for `clientId`,
/// classified when asked. Returns a `LoadResidentResponse` as JSON, as `mesh_load_resident`.
#[tauri::command]
pub async fn voxl_load_mesh(
    source_id: String,
    range: ChunkRange,
    classify: bool,
    client_id: String,
) -> Result<String, String> {
    let owner = Owner::client(&client_id, "voxl_load_mesh")?;
    on_mesh_pool("voxl_load_mesh", move || {
        response_json(&load_mesh(
            mesh_store::global(),
            &owner,
            &source_id,
            range,
            classify,
        )?)
    })
    .await
}

/// Decodes a `BODY` chunk of an opened scene file and keeps each body resident for
/// `clientId`, moved by `targetCenter` minus the centre the bodies were captured around.
#[tauri::command]
pub async fn voxl_load_bodies(
    source_id: String,
    range: ChunkRange,
    target_center: [f64; 3],
    client_id: String,
) -> Result<Vec<ResidentBody>, String> {
    let owner = Owner::client(&client_id, "voxl_load_bodies")?;
    on_mesh_pool("voxl_load_bodies", move || {
        load_bodies(
            mesh_store::global(),
            &owner,
            &source_id,
            range,
            target_center,
        )
    })
    .await
}

/// Welds a modifier snapshot (`HSRC`, `CAVT`, `PSRC`: three `f32` corners per triangle) of an
/// opened scene file and keeps it resident for `clientId`.
#[tauri::command]
pub async fn voxl_load_modifier_mesh(
    source_id: String,
    range: ChunkRange,
    client_id: String,
) -> Result<ResidentBody, String> {
    let owner = Owner::client(&client_id, "voxl_load_modifier_mesh")?;
    blocking("voxl_load_modifier_mesh", move || {
        load_modifier_mesh(mesh_store::global(), &owner, &source_id, range)
    })
    .await
}

/// `length` bytes at `offset` of an opened scene file, as stored.
#[tauri::command]
pub async fn voxl_source_read(
    source_id: String,
    offset: u64,
    length: u64,
) -> Result<tauri::ipc::Response, String> {
    blocking("voxl_source_read", move || {
        let bytes = source(&source_id)?.read_range(&source_id, offset, length, 0, None)?;
        Ok(tauri::ipc::Response::new(bytes))
    })
    .await
}

pub(crate) fn open_file(path: &Path) -> Result<VoxlOpenResult, String> {
    let started = std::time::Instant::now();
    let source = OpenSource::open(path)?;
    let id = format!("v{}", NEXT_SOURCE.fetch_add(1, Ordering::Relaxed));
    let result = read_document(&source, &id)?;
    sources().insert(id, Arc::new(source));
    log::info!(
        "[voxl_open_file] '{}': {} mesh chunks, read in {}ms",
        path.display(),
        result.meshes.len(),
        started.elapsed().as_millis()
    );
    Ok(result)
}

fn read_document(source: &OpenSource, id: &str) -> Result<VoxlOpenResult, String> {
    let entries = read_directory(source, id)?;
    let json = |kind: &str| json_chunk(source, id, &entries, kind);
    let chunks = |kind: &str| {
        entries
            .iter()
            .filter(|entry| entry.kind == kind)
            .map(|entry| VoxlChunk {
                index: entry.index,
                range: entry.range,
            })
            .collect::<Vec<_>>()
    };
    Ok(VoxlOpenResult {
        source_id: id.to_string(),
        meta: json("META")?.ok_or("VOXL V2: missing META chunk.")?,
        scene: json("SCNE")?,
        models: json("MODL")?,
        supports: json("SUPP")?.ok_or("VOXL V2: missing SUPP chunk.")?,
        extensions: json("EXTD")?,
        materials: json("MATP")?,
        meshes: chunks("MESH"),
        bodies: chunks("BODY"),
        originals: chunks("ORIG"),
        modifiers: entries
            .iter()
            .filter(|entry| matches!(entry.kind.as_str(), "HSRC" | "CAVT" | "PSRC"))
            .map(|entry| VoxlModifier {
                kind: entry.kind.clone(),
                index: entry.index,
                range: entry.range,
            })
            .collect(),
    })
}

fn load_mesh(
    store: &MeshStore,
    owner: &Owner,
    source_id: &str,
    range: ChunkRange,
    classify: bool,
) -> Result<LoadResidentResponse, String> {
    let bytes = range_bytes(source_id, range)?;
    let mesh =
        io::stl::parse_bytes(&bytes).map_err(|e| format!("Failed to parse mesh bytes: {e}"))?;
    drop(bytes);
    Ok(keep_resident(
        store,
        owner,
        classified(vec![mesh], classify),
    ))
}

fn load_bodies(
    store: &MeshStore,
    owner: &Owner,
    source_id: &str,
    range: ChunkRange,
    target_center: [f64; 3],
) -> Result<Vec<ResidentBody>, String> {
    let bytes = range_bytes(source_id, range)?;
    let (center, meshes) = decode_bodies(&bytes)?;
    drop(bytes);
    let delta: [f64; 3] = std::array::from_fn(|axis| target_center[axis] - f64::from(center[axis]));
    let moved = delta != [0.0; 3];
    Ok(meshes
        .into_iter()
        .map(|mut mesh| {
            if moved {
                for p in &mut mesh.positions {
                    p.x = (f64::from(p.x) + delta[0]) as f32;
                    p.y = (f64::from(p.y) + delta[1]) as f32;
                    p.z = (f64::from(p.z) + delta[2]) as f32;
                }
            }
            let (vertex_count, triangle_count) = (mesh.positions.len(), mesh.triangles.len());
            ResidentBody {
                mesh_id: store.put(owner.clone(), Entry::Indexed(Arc::new(mesh))),
                vertex_count,
                triangle_count,
            }
        })
        .collect())
}

fn read_directory(source: &OpenSource, id: &str) -> Result<Vec<ChunkEntry>, String> {
    if source.len < HEADER_SIZE {
        return Err("Invalid VOXL V2 file: too small.".into());
    }
    let header = source.read_range(id, 0, HEADER_SIZE, 0, None)?;
    if &header[..4] != b"VOXL" {
        return Err("Invalid VOXL binary magic.".into());
    }
    let version = u16_at(&header, 4);
    if version != 2 && version != 3 {
        return Err(format!(
            "Unsupported VOXL binary version: {version}. Expected 2 or 3."
        ));
    }
    let count = u32_at(&header, 8);
    if count > MAX_CHUNKS {
        return Err("Invalid VOXL V2 file: unreasonable chunk count.".into());
    }
    let directory_len = u64::from(count) * DIR_ENTRY_SIZE;
    if source.len < HEADER_SIZE + directory_len {
        return Err("Invalid VOXL V2 file: truncated directory.".into());
    }
    let directory = source.read_range(id, HEADER_SIZE, directory_len, 0, None)?;
    directory
        .chunks_exact(DIR_ENTRY_SIZE as usize)
        .map(|entry| {
            let kind = String::from_utf8_lossy(&entry[..4]).into_owned();
            let index = u16_at(entry, 4);
            let range = ChunkRange {
                compression: u16_at(entry, 6),
                offset: u64::from(u32_at(entry, 8)),
                compressed_size: u64::from(u32_at(entry, 12)),
                uncompressed_size: u64::from(u32_at(entry, 16)),
            };
            if range.offset + range.compressed_size > source.len {
                return Err(format!(
                    "VOXL V2: chunk {kind}[{index}] extends beyond file boundary."
                ));
            }
            Ok(ChunkEntry { kind, index, range })
        })
        .collect()
}

fn find<'a>(entries: &'a [ChunkEntry], kind: &str, index: usize) -> Option<&'a ChunkEntry> {
    entries
        .iter()
        .find(|entry| entry.kind == kind && usize::from(entry.index) == index)
}

fn chunk_bytes(source: &OpenSource, id: &str, entry: &ChunkEntry) -> Result<Vec<u8>, String> {
    let range = entry.range;
    source
        .read_range(
            id,
            range.offset,
            range.compressed_size,
            range.compression,
            Some(range.uncompressed_size),
        )
        .map_err(|e| format!("VOXL V2: chunk {}[{}]: {e}", entry.kind, entry.index))
}

fn range_bytes(source_id: &str, range: ChunkRange) -> Result<Vec<u8>, String> {
    source(source_id)?.read_range(
        source_id,
        range.offset,
        range.compressed_size,
        range.compression,
        Some(range.uncompressed_size),
    )
}

fn json_chunk(
    source: &OpenSource,
    id: &str,
    entries: &[ChunkEntry],
    kind: &str,
) -> Result<Option<Box<RawValue>>, String> {
    let Some(entry) = find(entries, kind, 0) else {
        return Ok(None);
    };
    let bytes = chunk_bytes(source, id, entry)?;
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|e| format!("VOXL V2: chunk {kind}[0] is not valid JSON: {e}"))
}

/// A `BODY` chunk's capture centre and its bodies. A body stored without an index is welded
/// from its corners.
fn decode_bodies(bytes: &[u8]) -> Result<([f32; 3], Vec<IndexedMesh>), String> {
    let mut center = [0.0f32; 3];
    if bytes.len() < 16 {
        return Ok((center, Vec::new()));
    }
    let truncated = || "VOXL V2: a BODY chunk is truncated".to_string();
    let mut cursor = Cursor { bytes, at: 0 };
    let count = cursor.u32().ok_or_else(truncated)?;
    for value in &mut center {
        *value = f32::from_bits(cursor.u32().ok_or_else(truncated)?);
    }
    let mut meshes = Vec::new();
    for _ in 0..count {
        let floats = cursor.u32().ok_or_else(truncated)? as usize;
        let positions: Vec<Vec3> = cursor
            .words(floats)
            .ok_or_else(truncated)?
            .chunks_exact(12)
            .map(|p| Vec3::new(f32_at(p, 0), f32_at(p, 4), f32_at(p, 8)))
            .collect();
        let index_count = cursor.u32().ok_or_else(truncated)? as usize;
        let indices = cursor.words(index_count).ok_or_else(truncated)?;
        let mesh = if indices.is_empty() {
            IndexedMesh::weld_corners_exact(positions.len() - positions.len() % 3, |i| positions[i])
        } else {
            let triangles: Vec<[u32; 3]> = indices
                .chunks_exact(12)
                .map(|t| [u32_at(t, 0), u32_at(t, 4), u32_at(t, 8)])
                .collect();
            if triangles
                .iter()
                .flatten()
                .any(|&vertex| vertex as usize >= positions.len())
            {
                return Err("VOXL V2: a BODY chunk's index is out of range".into());
            }
            IndexedMesh {
                positions,
                triangles,
            }
        };
        meshes.push(mesh);
    }
    Ok((center, meshes))
}

struct Cursor<'a> {
    bytes: &'a [u8],
    at: usize,
}

impl<'a> Cursor<'a> {
    /// The next `count` 4-byte words.
    fn words(&mut self, count: usize) -> Option<&'a [u8]> {
        let end = self.at.checked_add(count.checked_mul(4)?)?;
        let words = self.bytes.get(self.at..end)?;
        self.at = end;
        Some(words)
    }

    fn u32(&mut self) -> Option<u32> {
        self.words(1).map(|word| u32_at(word, 0))
    }
}

fn u16_at(bytes: &[u8], at: usize) -> u16 {
    u16::from_le_bytes([bytes[at], bytes[at + 1]])
}

fn u32_at(bytes: &[u8], at: usize) -> u32 {
    u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap())
}

fn f32_at(bytes: &[u8], at: usize) -> f32 {
    f32::from_bits(u32_at(bytes, at))
}

fn load_modifier_mesh(
    store: &MeshStore,
    owner: &Owner,
    source_id: &str,
    range: ChunkRange,
) -> Result<ResidentBody, String> {
    let bytes = range_bytes(source_id, range)?;
    if bytes.len() % 36 != 0 {
        return Err(format!(
            "voxl-source/bad-snapshot: {} bytes is not a whole number of triangles",
            bytes.len()
        ));
    }
    let mesh = IndexedMesh::weld_corners_exact(bytes.len() / 12, |i| {
        let at = i * 12;
        Vec3::new(
            f32_at(&bytes, at),
            f32_at(&bytes, at + 4),
            f32_at(&bytes, at + 8),
        )
    });
    drop(bytes);
    let (vertex_count, triangle_count) = (mesh.positions.len(), mesh.triangles.len());
    Ok(ResidentBody {
        mesh_id: store.put(owner.clone(), Entry::Indexed(Arc::new(mesh))),
        vertex_count,
        triangle_count,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const ORIG_BYTES: &[u8] = b"an original mesh, stored as is";

    fn client() -> Owner {
        Owner::Frontend("voxl-source-test".into())
    }

    fn temp_path(tag: &str) -> PathBuf {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        std::env::temp_dir().join(format!(
            "df-voxl-source-{tag}-{}-{}.voxl",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ))
    }

    fn zlib(bytes: &[u8]) -> Vec<u8> {
        let mut encoder = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::fast());
        encoder.write_all(bytes).unwrap();
        encoder.finish().unwrap()
    }

    fn le_f32s(values: impl IntoIterator<Item = f32>) -> Vec<u8> {
        values.into_iter().flat_map(f32::to_le_bytes).collect()
    }

    fn cube_stl() -> Vec<u8> {
        let corner = |i: u32| [i & 1, (i >> 1) & 1, (i >> 2) & 1].map(|bit| bit as f32);
        let faces: [[u32; 3]; 12] = [
            [0, 2, 1],
            [1, 2, 3],
            [4, 5, 6],
            [5, 7, 6],
            [0, 1, 4],
            [1, 5, 4],
            [2, 6, 3],
            [3, 6, 7],
            [0, 4, 2],
            [2, 4, 6],
            [1, 3, 5],
            [3, 7, 5],
        ];
        let mut stl = vec![0u8; 80];
        stl.extend((faces.len() as u32).to_le_bytes());
        for face in faces {
            stl.extend([0u8; 12]);
            stl.extend(le_f32s(face.into_iter().flat_map(corner)));
            stl.extend([0u8; 2]);
        }
        stl
    }

    const TETRA: [[f32; 3]; 4] = [
        [0.0, 0.0, 0.0],
        [2.0, 0.5, 0.25],
        [0.5, 3.0, 0.75],
        [0.25, 0.5, 4.0],
    ];
    const TETRA_FACES: [[u32; 3]; 4] = [[0, 2, 1], [0, 1, 3], [1, 2, 3], [0, 3, 2]];

    fn body_chunk() -> Vec<u8> {
        let mut chunk = 1u32.to_le_bytes().to_vec();
        chunk.extend(le_f32s([1.0, 2.0, 3.0]));
        chunk.extend(12u32.to_le_bytes());
        chunk.extend(le_f32s(TETRA.into_iter().flatten()));
        chunk.extend(12u32.to_le_bytes());
        chunk.extend(TETRA_FACES.into_iter().flatten().flat_map(u32::to_le_bytes));
        chunk
    }

    fn snapshot_chunk() -> Vec<u8> {
        le_f32s(
            TETRA_FACES
                .into_iter()
                .flatten()
                .flat_map(|vertex| TETRA[vertex as usize]),
        )
    }

    /// A scene file of `(type, index, zlib, payload)` chunks, and each chunk's offset.
    fn voxl(chunks: &[(&str, u16, bool, Vec<u8>)]) -> (Vec<u8>, Vec<u64>) {
        let mut file = b"VOXL".to_vec();
        file.extend(3u16.to_le_bytes());
        file.extend(0u16.to_le_bytes());
        file.extend((chunks.len() as u32).to_le_bytes());
        file.extend(0u32.to_le_bytes());
        let mut offset = 16 + chunks.len() * 20;
        let (mut data, mut offsets) = (Vec::new(), Vec::new());
        for (kind, index, compress, payload) in chunks {
            let stored = if *compress {
                zlib(payload)
            } else {
                payload.clone()
            };
            file.extend(kind.as_bytes());
            file.extend(index.to_le_bytes());
            file.extend(u16::from(*compress).to_le_bytes());
            file.extend((offset as u32).to_le_bytes());
            file.extend((stored.len() as u32).to_le_bytes());
            file.extend((payload.len() as u32).to_le_bytes());
            offsets.push(offset as u64);
            offset += stored.len();
            data.extend(stored);
        }
        file.extend(data);
        (file, offsets)
    }

    /// A one-model scene; `offsets[4]` is the `ORIG` chunk's, `offsets[5]` the `MESH`'s,
    /// `offsets[6]` the `HSRC`'s and `offsets[7]` the `BODY`'s.
    fn scene() -> (Vec<u8>, Vec<u64>) {
        let models = br#"[{"id":"m0","name":"cube","mesh":{"mode":"embedded-chunk"},
            "meshModifiers":{"hollowing":{"sourcePositionCount":12}}}]"#;
        voxl(&[
            ("META", 0, true, br#"{"generator":"test"}"#.to_vec()),
            ("SCNE", 0, true, br#"{"activeModelId":null}"#.to_vec()),
            ("MODL", 0, true, models.to_vec()),
            ("SUPP", 0, true, br#"{"supports":[]}"#.to_vec()),
            ("ORIG", 0, false, ORIG_BYTES.to_vec()),
            ("MESH", 0, true, cube_stl()),
            ("HSRC", 0, true, snapshot_chunk()),
            ("BODY", 0, true, body_chunk()),
        ])
    }

    fn open_scene(tag: &str) -> (PathBuf, Vec<u64>, VoxlOpenResult) {
        let path = temp_path(tag);
        let (bytes, offsets) = scene();
        std::fs::write(&path, bytes).unwrap();
        let result = open_file(&path).unwrap();
        (path, offsets, result)
    }

    #[test]
    fn an_open_returns_the_chunk_ranges_and_loads_nothing() {
        let (path, offsets, result) = open_scene("open");
        let _ = std::fs::remove_file(&path);

        let ranges = |chunks: &[VoxlChunk]| -> Vec<(u16, u64)> {
            chunks
                .iter()
                .map(|chunk| (chunk.index, chunk.range.offset))
                .collect()
        };
        assert_eq!(ranges(&result.meshes), [(0, offsets[5])]);
        assert_eq!(ranges(&result.bodies), [(0, offsets[7])]);
        assert_eq!(ranges(&result.originals), [(0, offsets[4])]);
        assert_eq!(
            result.originals[0].range.compressed_size,
            ORIG_BYTES.len() as u64
        );
        assert_eq!(result.modifiers.len(), 1);
        assert_eq!(result.modifiers[0].kind, "HSRC");
        assert_eq!(result.modifiers[0].range.offset, offsets[6]);
    }

    #[test]
    fn a_mesh_chunk_loads_resident() {
        let store = MeshStore::new(1 << 24);
        let (path, _, result) = open_scene("mesh");
        let loaded = load_mesh(
            &store,
            &client(),
            &result.source_id,
            result.meshes[0].range,
            false,
        )
        .unwrap();
        let _ = std::fs::remove_file(&path);

        assert_eq!(loaded.bodies.len(), 1);
        assert_eq!(loaded.bodies[0].triangle_count, 12);
        assert_eq!(
            store
                .get_indexed(&loaded.bodies[0].mesh_id)
                .unwrap()
                .triangles
                .len(),
            12
        );
    }

    #[test]
    fn a_body_chunk_loads_moved_to_the_target_centre() {
        let store = MeshStore::new(1 << 24);
        let (path, _, result) = open_scene("bodies");
        let bodies = load_bodies(
            &store,
            &client(),
            &result.source_id,
            result.bodies[0].range,
            [1.0, 2.0, 4.0],
        )
        .unwrap();
        let _ = std::fs::remove_file(&path);

        assert_eq!(bodies.len(), 1);
        assert_eq!((bodies[0].vertex_count, bodies[0].triangle_count), (4, 4));
        let mesh = store.get_indexed(&bodies[0].mesh_id).unwrap();
        assert_eq!(mesh.triangles, TETRA_FACES);
        let moved: Vec<[f32; 3]> = mesh.positions.iter().map(|p| [p.x, p.y, p.z]).collect();
        let expected: Vec<[f32; 3]> = TETRA.iter().map(|&[x, y, z]| [x, y, z + 1.0]).collect();
        assert_eq!(moved, expected);
    }

    #[test]
    fn a_snapshot_still_loads_after_a_rename_replaced_the_file() {
        let store = MeshStore::new(1 << 24);
        let (path, _, result) = open_scene("rename");
        let range = result.modifiers[0].range;
        let snapshot = load_modifier_mesh(&store, &client(), &result.source_id, range).unwrap();
        assert_eq!(snapshot.triangle_count, 4);

        let replacement = path.with_extension("tmp");
        std::fs::write(&replacement, b"a newer save").unwrap();
        std::fs::rename(&replacement, &path).unwrap();
        let snapshot = load_modifier_mesh(&store, &client(), &result.source_id, range).unwrap();
        let _ = std::fs::remove_file(&path);
        assert_eq!(snapshot.triangle_count, 4);
        assert_eq!(snapshot.vertex_count, 4);
    }

    #[test]
    fn a_file_rewritten_in_place_is_refused() {
        let store = MeshStore::new(1 << 24);
        let (path, _, result) = open_scene("in-place");
        let mut file = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
        file.write_all(&vec![0u8; result.modifiers[0].range.offset as usize + 4096])
            .unwrap();
        drop(file);

        let error = load_modifier_mesh(
            &store,
            &client(),
            &result.source_id,
            result.modifiers[0].range,
        )
        .unwrap_err();
        let _ = std::fs::remove_file(&path);
        assert_eq!(error, format!("voxl-source/changed: {}", result.source_id));
    }
}
