//! Export parts streamed one at a time, so a writer never holds a world-space
//! copy of the whole scene.

use crate::mesh::{IndexedMesh, Vec3};
use crate::mesh_ops::map_positions;
use crate::three::{apply_matrix4, Mat4};

pub enum ExportPart<'a> {
    /// A model mesh and its world matrix.
    Resident { mesh: &'a IndexedMesh, matrix: Mat4 },
    /// A mesh already in world space.
    Inline { mesh: &'a IndexedMesh },
}

/// Calls `f` once per part, in order, with its world vertices, its triangles
/// and the index of its first vertex in the whole export. Winding is kept.
pub fn for_each_export_part(
    parts: &[ExportPart<'_>],
    mut f: impl FnMut(&[Vec3], &[[u32; 3]], u32),
) {
    let mut base = 0u32;
    for part in parts {
        let mesh = match part {
            ExportPart::Resident { mesh, matrix } => {
                let world = map_positions(&mesh.positions, |p| {
                    let [x, y, z] = apply_matrix4(matrix, p.x as f64, p.y as f64, p.z as f64);
                    Vec3::new(x as f32, y as f32, z as f32)
                });
                f(&world, &mesh.triangles, base);
                mesh
            }
            ExportPart::Inline { mesh } => {
                f(&mesh.positions, &mesh.triangles, base);
                mesh
            }
        };
        base += mesh.positions.len() as u32;
    }
}

/// The whole export as one mesh.
#[cfg(test)]
pub(crate) fn export_concat(parts: &[ExportPart<'_>]) -> IndexedMesh {
    let mut out = IndexedMesh::new();
    for_each_export_part(parts, |positions, triangles, base| {
        assert_eq!(base as usize, out.positions.len());
        out.positions.extend_from_slice(positions);
        out.triangles
            .extend(triangles.iter().map(|t| t.map(|v| v + base)));
    });
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::three::{compose, determinant};

    #[test]
    fn export_matches_the_world_concatenation() {
        let model = IndexedMesh {
            positions: vec![
                Vec3::new(0.0, 0.0, 0.0),
                Vec3::new(1.5, 0.0, 0.25),
                Vec3::new(0.0, 2.0, -1.0),
            ],
            triangles: vec![[0, 1, 2]],
        };
        let support = IndexedMesh {
            positions: vec![
                Vec3::new(5.0, 5.0, 5.0),
                Vec3::new(6.0, 5.0, 5.0),
                Vec3::new(5.0, 6.0, 5.0),
                Vec3::new(5.0, 5.0, 6.0),
            ],
            triangles: vec![[0, 1, 2], [0, 2, 3]],
        };
        let q = [0.2, -0.4, 0.1, 0.8774964387392122];
        let mirrored = compose([10.0, -3.5, 2.0], q, [-1.25, 1.0, 0.5]);
        assert!(determinant(&mirrored) < 0.0);
        let parts = [
            ExportPart::Resident {
                mesh: &model,
                matrix: mirrored,
            },
            ExportPart::Inline { mesh: &support },
            ExportPart::Resident {
                mesh: &model,
                matrix: compose([0.0, 0.0, 1.0], [0.0, 0.0, 0.0, 1.0], [1.0, 1.0, 1.0]),
            },
        ];
        let exported = export_concat(&parts);

        let world = |p: Vec3, e: &Mat4| {
            let [x, y, z] = apply_matrix4(e, p.x as f64, p.y as f64, p.z as f64);
            Vec3::new(x as f32, y as f32, z as f32)
        };
        let mut positions: Vec<Vec3> = model
            .positions
            .iter()
            .map(|&p| world(p, &mirrored))
            .collect();
        positions.extend_from_slice(&support.positions);
        positions.extend(
            model
                .positions
                .iter()
                .map(|p| Vec3::new(p.x, p.y, p.z + 1.0)),
        );
        assert_eq!(exported.positions, positions);
        assert_eq!(
            exported.triangles,
            vec![[0, 1, 2], [3, 4, 5], [3, 5, 6], [7, 8, 9]]
        );
    }
}
