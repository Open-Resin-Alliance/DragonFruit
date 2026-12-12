//! DFSP, the support primitive records the slicer builds into triangles:
//! a `DFSP` magic, version, table and record counts (`u32` each), the trig
//! tables, then the records, all little-endian. A table is `u32` kind
//! (0 = full turn, 1 = half turn), `u32` n and `n + 1` `(f64 sin, f64 cos)`
//! pairs. A record starts with `u32` kind and `u32` padding:
//! 1 frustum: start, end (`f64` × 3 each), radius at start, radius at end
//! (`f64`), radial segments (`u32`), padding.
//! 2 sphere: center (`f64` × 3), radius (`f64`), width and height segments
//! (`u32`).
//! 3 disk: position, surface normal (`f64` × 3 each), thickness, radius,
//! penetration (`f64`), cylinder segments, sphere width and height segments
//! (`u32`), padding.

use std::fmt;

use smallvec::{smallvec, SmallVec};

use super::{disk_cap, frustum_between, sphere_at, DiskCap, TrigTables};
use crate::mesh::IndexedMesh;

pub const MAGIC: [u8; 4] = *b"DFSP";
pub const VERSION: u32 = 1;

const FULL_TURN: u32 = 0;
const HALF_TURN: u32 = 1;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DfspError {
    BadMagic,
    UnsupportedVersion(u32),
    Truncated,
    MissingTable { kind: u32, n: u32 },
    UnknownRecord(u32),
}

impl fmt::Display for DfspError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            DfspError::BadMagic => write!(f, "dfsp/bad-magic"),
            DfspError::UnsupportedVersion(v) => write!(f, "dfsp/unsupported-version: {v}"),
            DfspError::Truncated => write!(f, "dfsp/truncated"),
            DfspError::MissingTable { kind, n } => {
                write!(f, "dfsp/missing-table: kind {kind} n {n}")
            }
            DfspError::UnknownRecord(kind) => write!(f, "dfsp/unknown-record: {kind}"),
        }
    }
}

impl std::error::Error for DfspError {}

pub enum Record {
    Frustum {
        start: [f64; 3],
        end: [f64; 3],
        radius_start: f64,
        radius_end: f64,
        radial_segments: u32,
    },
    Sphere {
        center: [f64; 3],
        radius: f64,
        width_segments: u32,
        height_segments: u32,
    },
    Disk(DiskCap),
}

pub struct Dfsp {
    pub tables: TrigTables,
    pub records: Vec<Record>,
}

struct Reader<'a> {
    bytes: &'a [u8],
    at: usize,
}

impl Reader<'_> {
    fn take<const N: usize>(&mut self) -> Result<[u8; N], DfspError> {
        let end = self.at.checked_add(N).ok_or(DfspError::Truncated)?;
        let bytes = self.bytes.get(self.at..end).ok_or(DfspError::Truncated)?;
        self.at = end;
        Ok(bytes.try_into().unwrap())
    }

    fn u32(&mut self) -> Result<u32, DfspError> {
        self.take().map(u32::from_le_bytes)
    }

    fn f64(&mut self) -> Result<f64, DfspError> {
        self.take().map(f64::from_le_bytes)
    }

    fn vec3(&mut self) -> Result<[f64; 3], DfspError> {
        Ok([self.f64()?, self.f64()?, self.f64()?])
    }
}

pub fn decode(bytes: &[u8]) -> Result<Dfsp, DfspError> {
    if bytes.len() < MAGIC.len() || bytes[..4] != MAGIC {
        return Err(DfspError::BadMagic);
    }
    let mut r = Reader { bytes, at: 4 };
    let version = r.u32()?;
    if version != VERSION {
        return Err(DfspError::UnsupportedVersion(version));
    }
    let table_count = r.u32()?;
    let record_count = r.u32()?;

    let mut tables = TrigTables::default();
    for _ in 0..table_count {
        let kind = r.u32()?;
        let n = r.u32()?;
        let pairs = (0..=n)
            .map(|_| Ok((r.f64()?, r.f64()?)))
            .collect::<Result<Vec<_>, DfspError>>()?;
        match kind {
            FULL_TURN => {
                tables.full.insert(n, pairs);
            }
            HALF_TURN => {
                tables.half.insert(n, pairs);
            }
            _ => {}
        }
    }

    let need = |kind: u32, n: u32| {
        let present = match kind {
            FULL_TURN => tables.full.contains_key(&n),
            _ => tables.half.contains_key(&n),
        };
        if present {
            Ok(())
        } else {
            Err(DfspError::MissingTable { kind, n })
        }
    };
    let mut records = Vec::new();
    for _ in 0..record_count {
        let kind = r.u32()?;
        r.u32()?;
        let record = match kind {
            1 => {
                let record = Record::Frustum {
                    start: r.vec3()?,
                    end: r.vec3()?,
                    radius_start: r.f64()?,
                    radius_end: r.f64()?,
                    radial_segments: r.u32()?,
                };
                r.u32()?;
                record
            }
            2 => Record::Sphere {
                center: r.vec3()?,
                radius: r.f64()?,
                width_segments: r.u32()?,
                height_segments: r.u32()?,
            },
            3 => {
                let disk = DiskCap {
                    pos: r.vec3()?,
                    surface_normal: r.vec3()?,
                    thickness: r.f64()?,
                    radius: r.f64()?,
                    penetration: r.f64()?,
                    cylinder_segments: r.u32()?,
                    sphere_width_segments: r.u32()?,
                    sphere_height_segments: r.u32()?,
                };
                r.u32()?;
                Record::Disk(disk)
            }
            _ => return Err(DfspError::UnknownRecord(kind)),
        };
        match &record {
            Record::Frustum {
                radial_segments, ..
            } => need(FULL_TURN, *radial_segments)?,
            Record::Sphere {
                width_segments,
                height_segments,
                ..
            } => {
                need(FULL_TURN, *width_segments)?;
                need(HALF_TURN, *height_segments)?;
            }
            Record::Disk(disk) => {
                need(FULL_TURN, disk.cylinder_segments)?;
                need(FULL_TURN, disk.sphere_width_segments)?;
                need(HALF_TURN, disk.sphere_height_segments)?;
            }
        }
        records.push(record);
    }
    Ok(Dfsp { tables, records })
}

/// Every record's meshes, in record order; a disk gives its cylinder, then
/// its sphere, and a degenerate frustum gives none.
pub fn meshes(dfsp: &Dfsp) -> impl Iterator<Item = IndexedMesh> + '_ {
    let tables = &dfsp.tables;
    dfsp.records
        .iter()
        .flat_map(move |record| -> SmallVec<[IndexedMesh; 2]> {
            match record {
                Record::Frustum {
                    start,
                    end,
                    radius_start,
                    radius_end,
                    radial_segments,
                } => frustum_between(
                    *start,
                    *end,
                    *radius_start,
                    *radius_end,
                    *radial_segments,
                    tables,
                )
                .into_iter()
                .collect(),
                Record::Sphere {
                    center,
                    radius,
                    width_segments,
                    height_segments,
                } => smallvec![sphere_at(
                    *center,
                    *radius,
                    *width_segments,
                    *height_segments,
                    tables,
                )],
                Record::Disk(disk) => SmallVec::from(disk_cap(disk, tables)),
            }
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{dfim, mesh_ops};

    const FIXTURE: &[u8] = include_bytes!("../../tests/fixtures/primitives.dfsp");
    const EXPECTED: &[u8] = include_bytes!("../../tests/fixtures/primitives-expected.dfim");

    #[test]
    fn primitives_match_three_fixture() {
        let dfsp = decode(FIXTURE).unwrap();
        let meshes: Vec<IndexedMesh> = meshes(&dfsp).collect();
        let built = mesh_ops::concat(&meshes.iter().collect::<Vec<_>>());
        let expected = dfim::decode(EXPECTED).unwrap();
        assert_eq!(built.triangles, expected.triangles);
        for (i, (got, want)) in built.positions.iter().zip(&expected.positions).enumerate() {
            let bits = |p: &crate::mesh::Vec3| [p.x.to_bits(), p.y.to_bits(), p.z.to_bits()];
            assert_eq!(bits(got), bits(want), "vertex {i}: {got:?} vs {want:?}");
        }
        assert_eq!(dfim::encode(&built), EXPECTED);
    }

    fn header(tables: u32, records: u32) -> Vec<u8> {
        let mut bytes = MAGIC.to_vec();
        for word in [VERSION, tables, records] {
            bytes.extend_from_slice(&word.to_le_bytes());
        }
        bytes
    }

    fn sphere_record(w: u32, h: u32) -> Vec<u8> {
        let mut bytes = [2u32, 0].map(u32::to_le_bytes).concat();
        for v in [0.0f64, 0.0, 0.0, 1.0] {
            bytes.extend_from_slice(&v.to_le_bytes());
        }
        bytes.extend_from_slice(&w.to_le_bytes());
        bytes.extend_from_slice(&h.to_le_bytes());
        bytes
    }

    fn table(kind: u32, n: u32) -> Vec<u8> {
        let mut bytes = [kind, n].map(u32::to_le_bytes).concat();
        bytes.resize(8 + 16 * (n as usize + 1), 0);
        bytes
    }

    fn error(bytes: &[u8]) -> String {
        decode(bytes).err().unwrap().to_string()
    }

    #[test]
    fn decode_reports_each_error() {
        assert_eq!(error(b"DFS"), "dfsp/bad-magic");
        assert_eq!(error(b"DFIM\x01\0\0\0\0\0\0\0\0\0\0\0"), "dfsp/bad-magic");

        let mut version = header(0, 0);
        version[4] = 2;
        assert_eq!(error(&version), "dfsp/unsupported-version: 2");

        assert_eq!(error(&header(0, 0)[..12]), "dfsp/truncated");
        let mut short_table = header(1, 0);
        short_table.extend(&table(0, 4)[..40]);
        assert_eq!(error(&short_table), "dfsp/truncated");
        let mut short_record = [header(2, 1), table(0, 4), table(1, 3)].concat();
        short_record.extend(&sphere_record(4, 3)[..47]);
        assert_eq!(error(&short_record), "dfsp/truncated");

        let missing_half = [header(1, 1), table(0, 4), sphere_record(4, 3)].concat();
        assert_eq!(error(&missing_half), "dfsp/missing-table: kind 1 n 3");
        let missing_full = [header(1, 1), table(1, 3), sphere_record(4, 3)].concat();
        assert_eq!(error(&missing_full), "dfsp/missing-table: kind 0 n 4");

        let mut unknown = [header(0, 1), sphere_record(4, 3)].concat();
        unknown[16] = 9;
        assert_eq!(error(&unknown), "dfsp/unknown-record: 9");

        let ok = [header(2, 1), table(0, 4), table(1, 3), sphere_record(4, 3)].concat();
        let dfsp = decode(&ok).unwrap();
        assert_eq!(dfsp.records.len(), 1);
        assert_eq!(dfsp.tables.full(4).len(), 5);
    }
}
