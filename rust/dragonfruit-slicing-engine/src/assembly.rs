//! The slice mesh assembled from model parts and support meshes, as
//! `IndexedSliceMeshBuilder` in `rasterLayerZipExport.ts` builds it: every
//! model-section triangle first, then every support-section triangle.

use std::ops::Range;

use dragonfruit_mesh_core::mesh::{IndexedMesh, Vec3};
use dragonfruit_mesh_core::mesh_ops::map_positions;
use dragonfruit_mesh_core::three::{apply_matrix4, determinant, Mat4};
use rayon::prelude::*;
use serde::Deserialize;

use crate::geometry::{extend_triangles, PixelProjection, Triangle};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Section {
    Model,
    Support,
}

/// Triangles `[start, end)` of a part, the section they go to and their tank.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
pub struct AssemblyRange {
    pub start: u32,
    pub end: u32,
    pub section: Section,
    pub tank: u32,
}

impl AssemblyRange {
    /// The range clamped to `triangle_count`; `None` when that leaves nothing.
    fn clamp(&self, triangle_count: usize) -> Option<Range<usize>> {
        let start = self.start as usize;
        let end = (self.end as usize).min(triangle_count);
        (end > start).then_some(start..end)
    }
}

/// A part's vertex after `p - center` and `matrix`, in f64.
fn world(p: Vec3, center: Option<[f64; 3]>, matrix: Option<&Mat4>) -> [f64; 3] {
    let mut v = [p.x as f64, p.y as f64, p.z as f64];
    if let Some(c) = center {
        v = [v[0] - c[0], v[1] - c[1], v[2] - c[2]];
    }
    if let Some(e) = matrix {
        v = apply_matrix4(e, v[0], v[1], v[2]);
    }
    v
}

/// Every vertex of `mesh` placed on the plate, rounded once to f32.
fn place(
    mesh: &IndexedMesh,
    center: Option<[f64; 3]>,
    matrix: Option<&Mat4>,
    offset: [f64; 2],
) -> Vec<Vec3> {
    map_positions(&mesh.positions, |p| {
        let [x, y, z] = world(p, center, matrix);
        Vec3::new((x + offset[0]) as f32, (y + offset[1]) as f32, z as f32)
    })
}

fn flips_winding(matrix: Option<&Mat4>) -> bool {
    matrix.is_some_and(|e| determinant(e) < 0.0)
}

/// The larger by JavaScript's `>`, so a NaN never replaces a number.
fn greater(a: f64, b: f64) -> f64 {
    if b > a {
        b
    } else {
        a
    }
}

/// The highest unrounded world z of a part's vertices.
fn part_max_z(mesh: &IndexedMesh, center: Option<[f64; 3]>, matrix: Option<&Mat4>) -> f64 {
    mesh.positions
        .par_iter()
        .with_min_len(8_192)
        .map(|&p| world(p, center, matrix)[2])
        .fold(|| f64::NEG_INFINITY, greater)
        .reduce(|| f64::NEG_INFINITY, greater)
}

fn mesh_max_z(mesh: &IndexedMesh) -> f64 {
    mesh.positions
        .iter()
        .fold(f64::NEG_INFINITY, |m, p| greater(m, p.z as f64))
}

/// Builds the slice mesh one part at a time (`IndexedSliceMeshBuilder`).
pub struct SliceAssembler {
    offset: [f64; 2],
    positions: Vec<Vec3>,
    model: Vec<[u32; 3]>,
    support: Vec<[u32; 3]>,
    model_tanks: Vec<u32>,
    support_tanks: Vec<u32>,
    max_z: f64,
}

pub struct AssembledSlice {
    pub mesh: IndexedMesh,
    pub model_triangle_count: usize,
    /// Tank per triangle, in the mesh's triangle order.
    pub triangle_tank_index: Vec<u32>,
    /// The builder's `maxZ`; see [`assembly_max_z`].
    pub max_z: f64,
}

impl SliceAssembler {
    pub fn new(plate_dx: f64, plate_dy: f64) -> Self {
        Self {
            offset: [-plate_dx, -plate_dy],
            positions: Vec::new(),
            model: Vec::new(),
            support: Vec::new(),
            model_tanks: Vec::new(),
            support_tanks: Vec::new(),
            max_z: f64::NEG_INFINITY,
        }
    }

    /// Appends every vertex of `mesh`, then each range's triangles to its
    /// section, wound back when `matrix` mirrors.
    pub fn add_part(
        &mut self,
        mesh: &IndexedMesh,
        center: Option<[f64; 3]>,
        matrix: Option<&Mat4>,
        ranges: &[AssemblyRange],
    ) {
        let base = self.positions.len() as u32;
        self.positions
            .extend(place(mesh, center, matrix, self.offset));
        self.max_z = greater(self.max_z, part_max_z(mesh, center, matrix));
        let flip = flips_winding(matrix);
        for range in ranges {
            let Some(r) = range.clamp(mesh.triangles.len()) else {
                continue;
            };
            let (triangles, tanks) = match range.section {
                Section::Model => (&mut self.model, &mut self.model_tanks),
                Section::Support => (&mut self.support, &mut self.support_tanks),
            };
            triangles.extend(mesh.triangles[r.clone()].iter().map(|&[a, b, c]| {
                let (b, c) = if flip { (c, b) } else { (b, c) };
                [base + a, base + b, base + c]
            }));
            tanks.resize(tanks.len() + r.len(), range.tank);
        }
    }

    /// A mesh already in world space, all support, tank 0.
    pub fn add_support_mesh(&mut self, mesh: &IndexedMesh) {
        let range = AssemblyRange {
            start: 0,
            end: mesh.triangles.len() as u32,
            section: Section::Support,
            tank: 0,
        };
        self.add_part(mesh, None, None, &[range]);
    }

    pub fn finish(mut self) -> AssembledSlice {
        let model_triangle_count = self.model.len();
        self.model.append(&mut self.support);
        self.model_tanks.append(&mut self.support_tanks);
        AssembledSlice {
            mesh: IndexedMesh {
                positions: self.positions,
                triangles: self.model,
            },
            model_triangle_count,
            triangle_tank_index: self.model_tanks,
            max_z: self.max_z,
        }
    }
}

/// A model part of the slice: its mesh, the center subtracted before
/// `matrix`, and the ranges it contributes.
pub struct AssemblyPartRef<'a> {
    pub mesh: &'a IndexedMesh,
    pub center: Option<[f64; 3]>,
    pub matrix: Option<Mat4>,
    pub ranges: Vec<AssemblyRange>,
}

pub struct AssembledTriangles {
    pub triangles: Vec<Triangle>,
    pub model_triangle_count: usize,
    /// Tank per triangle, in `triangles` order.
    pub triangle_tank_index: Vec<u32>,
}

/// The slicer triangles of [`SliceAssembler`]'s mesh for these parts followed
/// by `support_meshes`, built without that mesh: each part's vertices are
/// placed only while its triangles are built. `projection` fills the
/// pixel-space fields as `build_triangles_projected` does.
pub fn assemble_triangles(
    plate: (f64, f64),
    parts: &[AssemblyPartRef<'_>],
    support_meshes: impl Iterator<Item = IndexedMesh>,
    projection: Option<&PixelProjection>,
) -> AssembledTriangles {
    let offset = [-plate.0, -plate.1];
    let mut support_meshes_triangles = Vec::new();
    for mesh in support_meshes {
        let placed = place(&mesh, None, None, offset);
        extend_triangles(
            &mut support_meshes_triangles,
            bytemuck::cast_slice(&placed),
            &mesh.triangles,
            false,
            projection,
        );
    }

    let section_len = |section: Section| -> usize {
        parts
            .iter()
            .flat_map(|part| {
                part.ranges
                    .iter()
                    .filter(move |range| range.section == section)
                    .filter_map(|range| range.clamp(part.mesh.triangles.len()))
            })
            .map(|r| r.len())
            .sum()
    };
    let ranges_len = section_len(Section::Model) + section_len(Section::Support);
    let total = ranges_len + support_meshes_triangles.len();
    let mut triangles = Vec::with_capacity(total);
    let mut triangle_tank_index = Vec::with_capacity(total);
    let mut model_triangle_count = 0;

    // A part with ranges in both sections is placed once per section, so no
    // section's triangles wait in a second buffer.
    for section in [Section::Model, Section::Support] {
        for part in parts {
            let matrix = part.matrix.as_ref();
            let mut placed = None;
            for range in part.ranges.iter().filter(|range| range.section == section) {
                let Some(r) = range.clamp(part.mesh.triangles.len()) else {
                    continue;
                };
                let placed =
                    placed.get_or_insert_with(|| place(part.mesh, part.center, matrix, offset));
                triangle_tank_index.resize(triangle_tank_index.len() + r.len(), range.tank);
                extend_triangles(
                    &mut triangles,
                    bytemuck::cast_slice(placed),
                    &part.mesh.triangles[r],
                    flips_winding(matrix),
                    projection,
                );
            }
        }
        if section == Section::Model {
            model_triangle_count = triangles.len();
        }
    }
    triangle_tank_index.resize(total, 0);
    triangles.append(&mut support_meshes_triangles);

    AssembledTriangles {
        triangles,
        model_triangle_count,
        triangle_tank_index,
    }
}

/// `IndexedSliceMeshBuilder.maxZ` for these parts and support meshes: the
/// highest vertex z, taken before the f32 rounding for a part and as stored
/// for a support mesh; `-inf` when there are no vertices.
pub fn assembly_max_z(
    parts: &[AssemblyPartRef<'_>],
    support_meshes: impl Iterator<Item = IndexedMesh>,
) -> f64 {
    let parts_max = parts.iter().fold(f64::NEG_INFINITY, |m, part| {
        greater(m, part_max_z(part.mesh, part.center, part.matrix.as_ref()))
    });
    support_meshes.fold(parts_max, |m, mesh| greater(m, mesh_max_z(&mesh)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::geometry::{build_triangles, build_triangles_projected};
    use crate::types::SliceJobV3;
    use dragonfruit_mesh_core::primitives::dfsp;
    use dragonfruit_mesh_core::three::compose;

    fn tetra(scale: f32) -> IndexedMesh {
        IndexedMesh {
            positions: vec![
                Vec3::new(0.0, 0.0, 0.0),
                Vec3::new(scale, 0.1, 0.3),
                Vec3::new(0.2, scale, 0.7),
                Vec3::new(0.4, 0.5, scale * 1.7),
            ],
            triangles: vec![[0, 2, 1], [0, 1, 3], [1, 2, 3], [0, 3, 2]],
        }
    }

    /// A strip of 60,000 vertices, enough for the parallel vertex pass.
    fn strip() -> IndexedMesh {
        let positions: Vec<Vec3> = (0..60_000)
            .map(|i| {
                let t = i as f32 * 0.001;
                Vec3::new(t.sin() * 7.3, t * 0.37, (i % 2) as f32 * 1.3 + t * 0.011)
            })
            .collect();
        let triangles = (0..59_998u32).map(|i| [i, i + 1, i + 2]).collect();
        IndexedMesh {
            positions,
            triangles,
        }
    }

    fn dfsp_bytes() -> Vec<u8> {
        let mut bytes = b"DFSP".to_vec();
        let u32s = |bytes: &mut Vec<u8>, words: &[u32]| {
            words
                .iter()
                .for_each(|w| bytes.extend_from_slice(&w.to_le_bytes()))
        };
        let f64s = |bytes: &mut Vec<u8>, values: &[f64]| {
            values
                .iter()
                .for_each(|v| bytes.extend_from_slice(&v.to_le_bytes()))
        };
        u32s(&mut bytes, &[1, 2, 3]);
        for (kind, n, turn) in [
            (0u32, 8u32, std::f64::consts::TAU),
            (1, 6, std::f64::consts::PI),
        ] {
            u32s(&mut bytes, &[kind, n]);
            for k in 0..=n {
                let angle = (k as f64 / n as f64) * turn;
                f64s(&mut bytes, &[angle.sin(), angle.cos()]);
            }
        }
        u32s(&mut bytes, &[1, 0]);
        f64s(&mut bytes, &[1.0, 2.0, 0.5, 1.5, 2.25, 4.0, 0.4, 0.2]);
        u32s(&mut bytes, &[8, 0]);
        u32s(&mut bytes, &[2, 0]);
        f64s(&mut bytes, &[-1.0, 0.5, 3.0, 0.35]);
        u32s(&mut bytes, &[8, 6]);
        u32s(&mut bytes, &[3, 0]);
        f64s(
            &mut bytes,
            &[0.3, -0.2, 5.0, 0.1, -0.3, -0.9, 0.4, 0.3, 0.05],
        );
        u32s(&mut bytes, &[8, 8, 6, 0]);
        bytes
    }

    fn bits(t: &Triangle) -> Vec<u32> {
        let mut out: Vec<u32> = [t.a, t.b, t.c]
            .iter()
            .flat_map(|v| [v.x, v.y, v.z])
            .chain([
                t.z_min, t.z_max, t.dir_x, t.dir_y, t.px_ax, t.px_ay, t.px_bx, t.px_by, t.px_cx,
                t.px_cy,
            ])
            .map(f32::to_bits)
            .collect();
        out.push(t.fill_wind as u32);
        out
    }

    #[test]
    fn assemble_triangles_matches_the_assembled_mesh() {
        let small = tetra(2.0);
        let large = strip();
        let raft = tetra(9.0);
        let supports = dfsp::decode(&dfsp_bytes()).unwrap();
        let support_meshes = || dfsp::meshes(&supports).chain(std::iter::once(raft.clone()));
        assert_eq!(dfsp::meshes(&supports).count(), 4);

        let q = [0.2, -0.4, 0.1, 0.8774964387392122];
        let mirrored = compose([10.0, -3.5, 2.0], q, [-1.25, 1.0, 0.5]);
        assert!(determinant(&mirrored) < 0.0);
        let turned = compose([-4.0, 6.0, 0.25], [0.0, 0.0, 0.6, 0.8], [1.0, 1.0, 1.0]);
        let range = |start, end, section, tank| AssemblyRange {
            start,
            end,
            section,
            tank,
        };
        let parts = [
            AssemblyPartRef {
                mesh: &small,
                center: Some([0.5, 0.25, -0.75]),
                matrix: Some(mirrored),
                ranges: vec![
                    range(0, 2, Section::Model, 1),
                    range(2, 9, Section::Support, 0),
                ],
            },
            AssemblyPartRef {
                mesh: &large,
                center: Some([1.0, 2.0, 3.0]),
                matrix: Some(turned),
                ranges: vec![
                    range(0, 40_000, Section::Model, 0),
                    range(7, 7, Section::Model, 1),
                    range(40_000, 59_998, Section::Support, 0),
                ],
            },
            AssemblyPartRef {
                mesh: &small,
                center: None,
                matrix: None,
                ranges: vec![range(0, 4, Section::Model, 1)],
            },
        ];
        let plate = (12.5, -3.75);

        let mut assembler = SliceAssembler::new(plate.0, plate.1);
        for part in &parts {
            assembler.add_part(part.mesh, part.center, part.matrix.as_ref(), &part.ranges);
        }
        for mesh in support_meshes() {
            assembler.add_support_mesh(&mesh);
        }
        let assembled = assembler.finish();
        assert_eq!(assembled.model_triangle_count, 2 + 40_000 + 4);
        assert_eq!(assembled.triangle_tank_index[..3], [1, 1, 0]);
        assert_eq!(
            assembled.max_z.to_bits(),
            assembly_max_z(&parts, support_meshes()).to_bits()
        );

        let positions: &[[f32; 3]] = bytemuck::cast_slice(&assembled.mesh.positions);
        let job = SliceJobV3 {
            build_width_mm: 218.0,
            build_depth_mm: 122.0,
            source_width_px: 11_400,
            width_px: 11_400,
            source_height_px: 6_400,
            height_px: 6_400,
            mirror_x: true,
            ..Default::default()
        };
        let projection = PixelProjection::from_job(&job);
        for projection in [None, Some(&projection)] {
            let expected = match projection {
                None => build_triangles(positions, &assembled.mesh.triangles),
                Some(p) => build_triangles_projected(positions, &assembled.mesh.triangles, p),
            };
            let got = assemble_triangles(plate, &parts, support_meshes(), projection);
            assert_eq!(got.model_triangle_count, assembled.model_triangle_count);
            assert_eq!(got.triangle_tank_index, assembled.triangle_tank_index);
            assert_eq!(got.triangles.len(), expected.len());
            for (i, (got, want)) in got.triangles.iter().zip(&expected).enumerate() {
                assert_eq!(bits(got), bits(want), "triangle {i}");
            }
        }
    }
}
