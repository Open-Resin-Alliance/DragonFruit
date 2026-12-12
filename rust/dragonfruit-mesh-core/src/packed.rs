//! Packed meshes: an indexed mesh compressed losslessly for holding out of the way.
//!
//! Little-endian: `DFPK`, then version, vertex count, triangle count and chunk count (`u32`
//! each), then each chunk's compressed length (`u32`), then the chunks. Positions and then
//! triangle indices are cut into chunks of [`CHUNK_WORDS`] words, each deflated on its own:
//! positions as four byte planes, indices zig-zag delta coded and then as four byte planes.

use std::cell::RefCell;
use std::fmt;
use std::io::{Read, Write};

use flate2::read::DeflateDecoder;
use flate2::write::DeflateEncoder;
use flate2::Compression;
use rayon::prelude::*;

use crate::mesh::{IndexedMesh, Vec3};

pub const MAGIC: [u8; 4] = *b"DFPK";
pub const VERSION: u32 = 1;
const HEADER_LEN: usize = 20;
/// Words per chunk: 4 MiB of `f32` or `u32`.
pub const CHUNK_WORDS: usize = 1 << 20;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PackError {
    BadMagic,
    UnsupportedVersion(u32),
    Truncated,
    Inflate(String),
}

impl fmt::Display for PackError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            PackError::BadMagic => write!(f, "packed/bad-magic"),
            PackError::UnsupportedVersion(v) => write!(f, "packed/unsupported-version: {v}"),
            PackError::Truncated => write!(f, "packed/truncated"),
            PackError::Inflate(err) => write!(f, "packed/inflate: {err}"),
        }
    }
}

impl std::error::Error for PackError {}

thread_local! {
    static SCRATCH: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

/// Runs `f` on this thread's scratch buffer, `len` bytes long.
fn with_scratch<R>(len: usize, f: impl FnOnce(&mut [u8]) -> R) -> R {
    SCRATCH.with(|scratch| {
        let mut scratch = scratch.borrow_mut();
        if scratch.len() < len {
            scratch.resize(len, 0);
        }
        f(&mut scratch[..len])
    })
}

fn zigzag(d: i32) -> u32 {
    ((d << 1) ^ (d >> 31)) as u32
}

fn unzigzag(z: u32) -> i32 {
    ((z >> 1) as i32) ^ -((z & 1) as i32)
}

fn chunk_count(words: usize) -> usize {
    words.div_ceil(CHUNK_WORDS)
}

fn pack_chunk(words: &[u32], delta: bool) -> Vec<u8> {
    let n = words.len();
    with_scratch(4 * n, |planes| {
        let mut prev = 0u32;
        for (j, &word) in words.iter().enumerate() {
            let value = if delta {
                let z = zigzag(word.wrapping_sub(prev) as i32);
                prev = word;
                z
            } else {
                word
            };
            for (k, byte) in value.to_le_bytes().into_iter().enumerate() {
                planes[k * n + j] = byte;
            }
        }
        let mut encoder = DeflateEncoder::new(Vec::with_capacity(n), Compression::fast());
        encoder
            .write_all(planes)
            .expect("deflating into a Vec cannot fail");
        encoder.finish().expect("deflating into a Vec cannot fail")
    })
}

fn unpack_chunk(src: &[u8], words: &mut [u32], delta: bool) -> Result<(), PackError> {
    let n = words.len();
    with_scratch(4 * n, |planes| {
        DeflateDecoder::new(src)
            .read_exact(planes)
            .map_err(|err| PackError::Inflate(err.to_string()))?;
        let mut prev = 0u32;
        for (j, word) in words.iter_mut().enumerate() {
            let value = u32::from_le_bytes([
                planes[j],
                planes[n + j],
                planes[2 * n + j],
                planes[3 * n + j],
            ]);
            *word = if delta {
                prev = prev.wrapping_add(unzigzag(value) as u32);
                prev
            } else {
                value
            };
        }
        Ok(())
    })
}

pub fn pack(mesh: &IndexedMesh) -> Vec<u8> {
    let positions: &[u32] = bytemuck::cast_slice(&mesh.positions);
    let indices = mesh.triangles.as_flattened();
    let chunks: Vec<(&[u32], bool)> = positions
        .chunks(CHUNK_WORDS)
        .map(|words| (words, false))
        .chain(indices.chunks(CHUNK_WORDS).map(|words| (words, true)))
        .collect();
    let packed: Vec<Vec<u8>> = chunks
        .par_iter()
        .map(|&(words, delta)| pack_chunk(words, delta))
        .collect();

    let body: usize = packed.iter().map(Vec::len).sum();
    let mut out = Vec::with_capacity(HEADER_LEN + 4 * packed.len() + body);
    out.extend_from_slice(&MAGIC);
    out.extend_from_slice(&VERSION.to_le_bytes());
    out.extend_from_slice(&(mesh.positions.len() as u32).to_le_bytes());
    out.extend_from_slice(&(mesh.triangles.len() as u32).to_le_bytes());
    out.extend_from_slice(&(packed.len() as u32).to_le_bytes());
    for chunk in &packed {
        out.extend_from_slice(&(chunk.len() as u32).to_le_bytes());
    }
    for chunk in &packed {
        out.extend_from_slice(chunk);
    }
    out
}

fn read_u32(bytes: &[u8], at: usize) -> Result<u32, PackError> {
    bytes
        .get(at..at + 4)
        .map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
        .ok_or(PackError::Truncated)
}

pub fn unpack(bytes: &[u8]) -> Result<IndexedMesh, PackError> {
    if bytes.get(..4).ok_or(PackError::Truncated)? != MAGIC {
        return Err(PackError::BadMagic);
    }
    let version = read_u32(bytes, 4)?;
    if version != VERSION {
        return Err(PackError::UnsupportedVersion(version));
    }
    let vertex_count = read_u32(bytes, 8)? as usize;
    let triangle_count = read_u32(bytes, 12)? as usize;
    let count = read_u32(bytes, 16)? as usize;
    let position_chunks = chunk_count(vertex_count * 3);
    if count != position_chunks + chunk_count(triangle_count * 3) {
        return Err(PackError::Truncated);
    }

    let mut sources = Vec::with_capacity(count);
    let mut offset = HEADER_LEN + 4 * count;
    for i in 0..count {
        let len = read_u32(bytes, HEADER_LEN + 4 * i)? as usize;
        let chunk = bytes
            .get(offset..offset + len)
            .ok_or(PackError::Truncated)?;
        sources.push(chunk);
        offset += len;
    }

    let mut mesh = IndexedMesh {
        positions: vec![Vec3::default(); vertex_count],
        triangles: vec![[0; 3]; triangle_count],
    };
    let positions: &mut [u32] = bytemuck::cast_slice_mut(&mut mesh.positions);
    let indices = mesh.triangles.as_flattened_mut();
    let targets: Vec<(&mut [u32], bool)> = positions
        .chunks_mut(CHUNK_WORDS)
        .map(|words| (words, false))
        .chain(indices.chunks_mut(CHUNK_WORDS).map(|words| (words, true)))
        .collect();
    targets
        .into_par_iter()
        .zip(sources.into_par_iter())
        .try_for_each(|((words, delta), src)| unpack_chunk(src, words, delta))?;
    Ok(mesh)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn assert_bit_identical(a: &IndexedMesh, b: &IndexedMesh) {
        let bits = |m: &IndexedMesh| -> Vec<u32> {
            bytemuck::cast_slice::<Vec3, f32>(&m.positions)
                .iter()
                .map(|f| f.to_bits())
                .collect()
        };
        assert_eq!(bits(a), bits(b));
        assert_eq!(a.triangles, b.triangles);
    }

    fn extremes() -> IndexedMesh {
        IndexedMesh {
            positions: vec![
                Vec3::new(-0.0, 0.0, f32::MAX),
                Vec3::new(f32::MIN, f32::MIN_POSITIVE, -f32::MIN_POSITIVE),
                Vec3::new(f32::INFINITY, f32::NEG_INFINITY, f32::from_bits(1)),
            ],
            triangles: vec![[0, 1, 2], [2, 1, 0], [u32::MAX, 0, u32::MAX]],
        }
    }

    /// More than one chunk of positions and of indices.
    fn large() -> IndexedMesh {
        let vertex_count = CHUNK_WORDS / 3 + 50_000;
        let positions = (0..vertex_count)
            .map(|i| {
                let t = i as f32 * 0.001;
                Vec3::new(t.sin() * 40.0, t.cos() * 40.0, t)
            })
            .collect();
        let triangles = (0..vertex_count as u32 - 2)
            .map(|i| [i, (i * 7919 + 1) % vertex_count as u32, i + 2])
            .collect();
        IndexedMesh {
            positions,
            triangles,
        }
    }

    #[test]
    fn a_round_trip_is_bit_identical() {
        for mesh in [IndexedMesh::new(), extremes(), large()] {
            let packed = pack(&mesh);
            assert_bit_identical(&unpack(&packed).unwrap(), &mesh);
        }
        assert!(chunk_count(large().positions.len() * 3) > 1);
    }

    #[test]
    fn each_error_has_its_code() {
        let packed = pack(&extremes());

        let mut bad_magic = packed.clone();
        bad_magic[0] = b'X';
        assert_eq!(
            unpack(&bad_magic).unwrap_err().to_string(),
            "packed/bad-magic"
        );

        let mut bad_version = packed.clone();
        bad_version[4..8].copy_from_slice(&7u32.to_le_bytes());
        assert_eq!(
            unpack(&bad_version).unwrap_err().to_string(),
            "packed/unsupported-version: 7"
        );

        for len in [2, HEADER_LEN - 1, HEADER_LEN + 4, packed.len() - 1] {
            assert_eq!(
                unpack(&packed[..len]).unwrap_err().to_string(),
                "packed/truncated",
                "{len} bytes"
            );
        }

        let mut corrupt = packed.clone();
        let body = HEADER_LEN + 4 * 2;
        corrupt[body..].fill(0xFF);
        let err = unpack(&corrupt).unwrap_err().to_string();
        assert!(err.starts_with("packed/inflate: "), "{err}");
    }

    fn read_binary_stl(bytes: &[u8]) -> IndexedMesh {
        let count = u32::from_le_bytes(bytes[80..84].try_into().unwrap()) as usize;
        let float = |at: usize| f32::from_le_bytes(bytes[at..at + 4].try_into().unwrap());
        IndexedMesh::weld_corners_exact(count * 3, |corner| {
            let at = 84 + (corner / 3) * 50 + 12 + (corner % 3) * 12;
            Vec3::new(float(at), float(at + 4), float(at + 8))
        })
    }

    #[test]
    fn a_detailed_mesh_packs_under_45_percent_of_its_raw_size() {
        let path = "/root/Knight_DF_Scene_DF_Scene23stl.stl";
        let Ok(bytes) = std::fs::read(path) else {
            eprintln!("skipped: {path} is not present");
            return;
        };
        let mesh = read_binary_stl(&bytes);
        let raw = 12 * mesh.positions.len() + 12 * mesh.triangles.len();
        let packed = pack(&mesh);
        let ratio = packed.len() as f64 / raw as f64;
        println!(
            "packed {} triangles: {} of {raw} bytes, ratio {ratio:.3}",
            mesh.triangles.len(),
            packed.len()
        );
        assert_bit_identical(&unpack(&packed).unwrap(), &mesh);
        assert!(ratio <= 0.45, "ratio {ratio:.3}");
    }
}
