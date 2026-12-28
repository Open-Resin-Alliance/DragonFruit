//! DFIM, the indexed mesh payload: magic, version, vertex count, triangle
//! count (`u32` each), then `f32` x,y,z per vertex and `u32` a,b,c per
//! triangle, all little-endian.

use std::fmt;

use crate::mesh::{IndexedMesh, Vec3};

pub const MAGIC: [u8; 4] = *b"DFIM";
pub const VERSION: u32 = 1;
pub const HEADER_LEN: usize = 16;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DfimError {
    BadMagic,
    UnsupportedVersion(u32),
    Length {
        expected: usize,
        actual: usize,
    },
    IndexOutOfRange {
        triangle: usize,
        index: u32,
        vertex_count: u32,
    },
}

impl fmt::Display for DfimError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            DfimError::BadMagic => write!(f, "dfim/bad-magic"),
            DfimError::UnsupportedVersion(v) => write!(f, "dfim/unsupported-version: {v}"),
            DfimError::Length { expected, actual } => {
                write!(f, "dfim/length: expected {expected} bytes, got {actual}")
            }
            DfimError::IndexOutOfRange {
                triangle,
                index,
                vertex_count,
            } => write!(
                f,
                "dfim/index-out-of-range: triangle {triangle} index {index} >= {vertex_count} vertices"
            ),
        }
    }
}

impl std::error::Error for DfimError {}

pub fn encoded_len(mesh: &IndexedMesh) -> usize {
    HEADER_LEN + 12 * mesh.positions.len() + 12 * mesh.triangles.len()
}

/// Panics unless `out.len() == encoded_len(mesh)`.
pub fn encode_into(mesh: &IndexedMesh, out: &mut [u8]) {
    assert_eq!(
        out.len(),
        encoded_len(mesh),
        "dfim::encode_into: output length"
    );
    let (header, body) = out.split_at_mut(HEADER_LEN);
    header[0..4].copy_from_slice(&MAGIC);
    header[4..8].copy_from_slice(&VERSION.to_le_bytes());
    header[8..12].copy_from_slice(&(mesh.positions.len() as u32).to_le_bytes());
    header[12..16].copy_from_slice(&(mesh.triangles.len() as u32).to_le_bytes());
    let (positions, indices) = body.split_at_mut(12 * mesh.positions.len());
    let floats = bytemuck::cast_slice::<Vec3, f32>(&mesh.positions);
    for (dst, v) in positions.chunks_exact_mut(4).zip(floats) {
        dst.copy_from_slice(&v.to_le_bytes());
    }
    for (dst, i) in indices
        .chunks_exact_mut(4)
        .zip(mesh.triangles.as_flattened())
    {
        dst.copy_from_slice(&i.to_le_bytes());
    }
}

pub fn encode(mesh: &IndexedMesh) -> Vec<u8> {
    let mut out = vec![0u8; encoded_len(mesh)];
    encode_into(mesh, &mut out);
    out
}

pub fn decode(bytes: &[u8]) -> Result<IndexedMesh, DfimError> {
    if bytes.len() < MAGIC.len() || bytes[..4] != MAGIC {
        return Err(DfimError::BadMagic);
    }
    if bytes.len() < HEADER_LEN {
        return Err(DfimError::Length {
            expected: HEADER_LEN,
            actual: bytes.len(),
        });
    }
    let word =
        |at: usize| u32::from_le_bytes([bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]]);
    let version = word(4);
    if version != VERSION {
        return Err(DfimError::UnsupportedVersion(version));
    }
    let vertex_count = word(8);
    let triangle_count = word(12);
    let positions_len = 12usize.saturating_mul(vertex_count as usize);
    let expected = HEADER_LEN
        .saturating_add(positions_len)
        .saturating_add(12usize.saturating_mul(triangle_count as usize));
    if bytes.len() != expected {
        return Err(DfimError::Length {
            expected,
            actual: bytes.len(),
        });
    }
    let (positions, indices) = bytes[HEADER_LEN..].split_at(positions_len);
    let float = |b: &[u8]| f32::from_le_bytes([b[0], b[1], b[2], b[3]]);
    let positions = positions
        .chunks_exact(12)
        .map(|p| Vec3::new(float(&p[0..4]), float(&p[4..8]), float(&p[8..12])))
        .collect();
    let mut triangles = Vec::with_capacity(triangle_count as usize);
    for (triangle, t) in indices.chunks_exact(12).enumerate() {
        let mut tri = [0u32; 3];
        for (c, index) in tri.iter_mut().enumerate() {
            let b = &t[c * 4..c * 4 + 4];
            *index = u32::from_le_bytes([b[0], b[1], b[2], b[3]]);
            if *index >= vertex_count {
                return Err(DfimError::IndexOutOfRange {
                    triangle,
                    index: *index,
                    vertex_count,
                });
            }
        }
        triangles.push(tri);
    }
    Ok(IndexedMesh {
        positions,
        triangles,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> IndexedMesh {
        IndexedMesh {
            positions: vec![
                Vec3::new(0.0, 0.0, 0.0),
                Vec3::new(1.0, 0.0, 0.0),
                Vec3::new(0.0, 2.0, -1.5),
            ],
            triangles: vec![[0, 1, 2], [2, 1, 0]],
        }
    }

    #[rustfmt::skip]
    const SAMPLE_BYTES: [u8; 76] = [
        b'D', b'F', b'I', b'M', 1, 0, 0, 0, 3, 0, 0, 0, 2, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0x80, 0x3f, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0x40, 0, 0, 0xc0, 0xbf,
        0, 0, 0, 0, 1, 0, 0, 0, 2, 0, 0, 0,
        2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0,
    ];

    #[test]
    fn encodes_the_documented_layout() {
        let mesh = sample();
        assert_eq!(encoded_len(&mesh), SAMPLE_BYTES.len());
        assert_eq!(encode(&mesh), SAMPLE_BYTES);
    }

    #[test]
    fn round_trips() {
        let mesh = sample();
        let decoded = decode(&encode(&mesh)).unwrap();
        assert_eq!(decoded.positions, mesh.positions);
        assert_eq!(decoded.triangles, mesh.triangles);
        let empty = decode(&encode(&IndexedMesh::new())).unwrap();
        assert!(empty.positions.is_empty() && empty.triangles.is_empty());
    }

    #[test]
    fn rejects_bad_magic() {
        let mut bytes = encode(&sample());
        bytes[0] = b'X';
        assert_eq!(decode(&bytes).unwrap_err(), DfimError::BadMagic);
        assert_eq!(decode(b"DF").unwrap_err(), DfimError::BadMagic);
        assert_eq!(DfimError::BadMagic.to_string(), "dfim/bad-magic");
    }

    #[test]
    fn rejects_an_unsupported_version() {
        let mut bytes = encode(&sample());
        bytes[4] = 2;
        let err = decode(&bytes).unwrap_err();
        assert_eq!(err, DfimError::UnsupportedVersion(2));
        assert_eq!(err.to_string(), "dfim/unsupported-version: 2");
    }

    #[test]
    fn rejects_a_length_mismatch() {
        let bytes = encode(&sample());
        let short = decode(&bytes[..bytes.len() - 1]).unwrap_err();
        assert_eq!(
            short,
            DfimError::Length {
                expected: 76,
                actual: 75
            }
        );
        assert_eq!(short.to_string(), "dfim/length: expected 76 bytes, got 75");
        let mut long = bytes.clone();
        long.push(0);
        assert_eq!(
            decode(&long).unwrap_err(),
            DfimError::Length {
                expected: 76,
                actual: 77
            }
        );
        assert_eq!(
            decode(&bytes[..8]).unwrap_err(),
            DfimError::Length {
                expected: HEADER_LEN,
                actual: 8
            }
        );
    }

    #[test]
    fn rejects_an_index_out_of_range() {
        let mut bytes = encode(&sample());
        let last = bytes.len() - 4;
        bytes[last..].copy_from_slice(&3u32.to_le_bytes());
        let err = decode(&bytes).unwrap_err();
        assert_eq!(
            err,
            DfimError::IndexOutOfRange {
                triangle: 1,
                index: 3,
                vertex_count: 3
            }
        );
        assert_eq!(
            err.to_string(),
            "dfim/index-out-of-range: triangle 1 index 3 >= 3 vertices"
        );
    }
}
