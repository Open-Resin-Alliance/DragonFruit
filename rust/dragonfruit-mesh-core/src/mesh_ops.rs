//! Mesh operations ported from the TypeScript that used to run them, with the
//! same arithmetic so their results match bit for bit.

use rayon::prelude::*;

use crate::mesh::{IndexedMesh, Vec3};
use crate::three::{apply_matrix4, determinant, js_max, js_min, make_translation, Mat4};

/// Vertex count from which per-vertex loops run on Rayon.
const PARALLEL_MIN_VERTICES: usize = 50_000;
const PARALLEL_CHUNK: usize = 8_192;

/// `f` over every position, in place; parallel for large meshes.
pub(crate) fn for_each_position_mut(positions: &mut [Vec3], f: impl Fn(&mut Vec3) + Sync) {
    if positions.len() >= PARALLEL_MIN_VERTICES {
        positions
            .par_chunks_mut(PARALLEL_CHUNK)
            .for_each(|chunk| chunk.iter_mut().for_each(&f));
    } else {
        positions.iter_mut().for_each(f);
    }
}

/// `f` of every position, in order; parallel for large meshes.
pub fn map_positions(positions: &[Vec3], f: impl Fn(Vec3) -> Vec3 + Sync) -> Vec<Vec3> {
    if positions.len() < PARALLEL_MIN_VERTICES {
        return positions.iter().map(|&p| f(p)).collect();
    }
    let mut out = vec![Vec3::ZERO; positions.len()];
    out.par_chunks_mut(PARALLEL_CHUNK)
        .zip(positions.par_chunks(PARALLEL_CHUNK))
        .for_each(|(dst, src)| {
            for (d, &s) in dst.iter_mut().zip(src) {
                *d = f(s);
            }
        });
    out
}

fn apply_to(e: &Mat4, p: Vec3) -> Vec3 {
    let [x, y, z] = apply_matrix4(e, p.x as f64, p.y as f64, p.z as f64);
    Vec3::new(x as f32, y as f32, z as f32)
}

fn swapped_winding(triangles: &[[u32; 3]]) -> Vec<[u32; 3]> {
    triangles.iter().map(|&[a, b, c]| [a, c, b]).collect()
}

/// Triangles `[start, end)` with their vertices compacted in first-reference
/// order (`extractTriangleRange`).
pub fn extract_triangle_range(mesh: &IndexedMesh, start: usize, end: usize) -> IndexedMesh {
    let mut remap = vec![u32::MAX; mesh.positions.len()];
    let mut positions = Vec::new();
    let triangles = mesh.triangles[start..end]
        .iter()
        .map(|tri| {
            tri.map(|v| {
                let slot = &mut remap[v as usize];
                if *slot == u32::MAX {
                    *slot = positions.len() as u32;
                    positions.push(mesh.positions[v as usize]);
                }
                *slot
            })
        })
        .collect();
    IndexedMesh {
        positions,
        triangles,
    }
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum Axis {
    X,
    Y,
    Z,
}

/// The mirror bake (`bakeWithFlips`): each listed axis negated, corners 1/2
/// swapped once per axis.
pub fn mirror_axes(mesh: &IndexedMesh, axes: &[Axis]) -> IndexedMesh {
    let flip = |axis| axes.iter().filter(|&&a| a == axis).count() % 2 == 1;
    let (fx, fy, fz) = (flip(Axis::X), flip(Axis::Y), flip(Axis::Z));
    let positions = map_positions(&mesh.positions, |p| {
        Vec3::new(
            if fx { -p.x } else { p.x },
            if fy { -p.y } else { p.y },
            if fz { -p.z } else { p.z },
        )
    });
    let triangles = if axes.len() % 2 == 1 {
        swapped_winding(&mesh.triangles)
    } else {
        mesh.triangles.clone()
    };
    IndexedMesh {
        positions,
        triangles,
    }
}

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum TransformMode {
    /// `p - pre`, the matrix, `+ post` in f64 with one rounding to f32
    /// (`transformedIndexedMesh`, the support merge). Corners 1/2 are swapped
    /// when `swap_when_mirrored` and the matrix determinant is negative.
    OneRounding { swap_when_mirrored: bool },
    /// `BufferGeometry.translate(-pre)`, `applyMatrix4(matrix)`, then
    /// `translate(post)`, each rounding to f32; the index is kept
    /// (`prepareTransformedGeom`).
    TranslateThenMatrix,
}

/// `mesh` moved by `pre`, `matrix` and `post` as `mode` describes; a `None`
/// step is skipped.
pub fn transform(
    mesh: &IndexedMesh,
    pre: Option<[f64; 3]>,
    matrix: Option<&Mat4>,
    post: Option<[f64; 3]>,
    mode: TransformMode,
) -> IndexedMesh {
    match mode {
        TransformMode::OneRounding { swap_when_mirrored } => {
            let positions = map_positions(&mesh.positions, |p| {
                let mut v = [p.x as f64, p.y as f64, p.z as f64];
                if let Some(c) = pre {
                    v = [v[0] - c[0], v[1] - c[1], v[2] - c[2]];
                }
                if let Some(e) = matrix {
                    v = apply_matrix4(e, v[0], v[1], v[2]);
                }
                if let Some(c) = post {
                    v = [v[0] + c[0], v[1] + c[1], v[2] + c[2]];
                }
                Vec3::new(v[0] as f32, v[1] as f32, v[2] as f32)
            });
            let mirrored = swap_when_mirrored && matrix.is_some_and(|e| determinant(e) < 0.0);
            let triangles = if mirrored {
                swapped_winding(&mesh.triangles)
            } else {
                mesh.triangles.clone()
            };
            IndexedMesh {
                positions,
                triangles,
            }
        }
        TransformMode::TranslateThenMatrix => {
            let before = pre.map(|c| make_translation(-c[0], -c[1], -c[2]));
            let after = post.map(|c| make_translation(c[0], c[1], c[2]));
            let steps: Vec<&Mat4> = before.iter().chain(matrix).chain(after.iter()).collect();
            let positions = map_positions(&mesh.positions, |p| {
                steps.iter().fold(p, |p, e| apply_to(e, p))
            });
            IndexedMesh {
                positions,
                triangles: mesh.triangles.clone(),
            }
        }
    }
}

/// Every position transformed by `e` (`BufferAttribute.applyMatrix4`).
pub fn apply_matrix4_to_mesh(mesh: &mut IndexedMesh, e: &Mat4) {
    for_each_position_mut(&mut mesh.positions, |p| *p = apply_to(e, *p));
}

/// The meshes one after another, indices offset (`mergeGeometries`).
pub fn concat(meshes: &[&IndexedMesh]) -> IndexedMesh {
    let mut out = IndexedMesh {
        positions: Vec::with_capacity(meshes.iter().map(|m| m.positions.len()).sum()),
        triangles: Vec::with_capacity(meshes.iter().map(|m| m.triangles.len()).sum()),
    };
    for mesh in meshes {
        let base = out.positions.len() as u32;
        out.positions.extend_from_slice(&mesh.positions);
        out.triangles
            .extend(mesh.triangles.iter().map(|t| t.map(|v| v + base)));
    }
    out
}

/// Replaces every non-finite coordinate with 0 and returns how many there
/// were (`sanitizePositionAttribute`).
pub fn sanitize_non_finite(mesh: &mut IndexedMesh) -> u32 {
    fn sanitize(chunk: &mut [Vec3]) -> u32 {
        let mut repaired = 0;
        for c in bytemuck::cast_slice_mut::<Vec3, f32>(chunk) {
            if !c.is_finite() {
                *c = 0.0;
                repaired += 1;
            }
        }
        repaired
    }
    if mesh.positions.len() >= PARALLEL_MIN_VERTICES {
        mesh.positions
            .par_chunks_mut(PARALLEL_CHUNK)
            .map(sanitize)
            .sum()
    } else {
        sanitize(&mut mesh.positions)
    }
}

/// The import's scene placement: X/Z centred on the bounding box and the
/// lowest Y at 0 (`processGeometry` with `center`). Returns the translation.
pub fn center_for_scene(mesh: &IndexedMesh) -> (IndexedMesh, [f64; 3]) {
    let mut min = [f64::INFINITY; 3];
    let mut max = [f64::NEG_INFINITY; 3];
    for p in &mesh.positions {
        for (axis, v) in [p.x, p.y, p.z].into_iter().enumerate() {
            min[axis] = js_min(min[axis], v as f64);
            max[axis] = js_max(max[axis], v as f64);
        }
    }
    let empty = max[0] < min[0] || max[1] < min[1] || max[2] < min[2];
    let center = if empty {
        [0.0; 3]
    } else {
        [
            (min[0] + max[0]) * 0.5,
            (min[1] + max[1]) * 0.5,
            (min[2] + max[2]) * 0.5,
        ]
    };
    let translation = [-center[0], -min[1], -center[2]];
    let e = make_translation(translation[0], translation[1], translation[2]);
    let centered = IndexedMesh {
        positions: map_positions(&mesh.positions, |p| apply_to(&e, p)),
        triangles: mesh.triangles.clone(),
    };
    (centered, translation)
}

/// The mesh rebuilt from its corners in triangle order, welding bit-identical
/// positions, with `-0` stored as `0` (`weldExactPositions`).
pub fn reweld_exact(mesh: &IndexedMesh) -> IndexedMesh {
    let positive_zero = |v: f32| if v == 0.0 { 0.0 } else { v };
    IndexedMesh::weld_corners_exact(mesh.triangles.len() * 3, |i| {
        let p = mesh.positions[mesh.triangles[i / 3][i % 3] as usize];
        Vec3::new(positive_zero(p.x), positive_zero(p.y), positive_zero(p.z))
    })
}

/// FNV-1a over the vertex count, the triangle count, every position's `f32`
/// bits and every index, as 32-bit words.
pub fn content_hash(mesh: &IndexedMesh) -> u32 {
    let step = |h: u32, w: u32| (h ^ w).wrapping_mul(0x0100_0193);
    let mut h = step(0x811c_9dc5, mesh.positions.len() as u32);
    h = step(h, mesh.triangles.len() as u32);
    h = bytemuck::cast_slice::<Vec3, f32>(&mesh.positions)
        .iter()
        .fold(h, |h, v| step(h, v.to_bits()));
    mesh.triangles
        .as_flattened()
        .iter()
        .fold(h, |h, &i| step(h, i))
}

/// Each position multiplied by `s` per axis (the organic cut's `scaledMesh`).
pub fn scale_axes(mesh: &IndexedMesh, s: [f64; 3]) -> IndexedMesh {
    IndexedMesh {
        positions: map_positions(&mesh.positions, |p| {
            Vec3::new(
                (p.x as f64 * s[0]) as f32,
                (p.y as f64 * s[1]) as f32,
                (p.z as f64 * s[2]) as f32,
            )
        }),
        triangles: mesh.triangles.clone(),
    }
}

/// Each position divided by `s` per axis (`pointsFromCutSpace`).
pub fn unscale_axes(mesh: &IndexedMesh, s: [f64; 3]) -> IndexedMesh {
    IndexedMesh {
        positions: map_positions(&mesh.positions, |p| {
            Vec3::new(
                (p.x as f64 / s[0]) as f32,
                (p.y as f64 / s[1]) as f32,
                (p.z as f64 / s[2]) as f32,
            )
        }),
        triangles: mesh.triangles.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::three::compose;

    fn sample() -> IndexedMesh {
        IndexedMesh {
            positions: vec![
                Vec3::new(0.0, 0.0, 0.0),
                Vec3::new(1.0, 0.0, 0.0),
                Vec3::new(0.0, 1.0, 0.0),
                Vec3::new(0.0, 0.0, -1.5),
            ],
            triangles: vec![[0, 1, 2], [0, 2, 3]],
        }
    }

    fn grid(count: usize) -> IndexedMesh {
        IndexedMesh {
            positions: (0..count)
                .map(|i| {
                    Vec3::new(
                        i as f32 * 0.37,
                        (i % 97) as f32 - 40.5,
                        (i % 13) as f32 * -1.1,
                    )
                })
                .collect(),
            triangles: (0..count as u32 - 2).map(|i| [i, i + 1, i + 2]).collect(),
        }
    }

    #[test]
    fn extract_triangle_range_compacts_in_first_reference_order() {
        let mesh = IndexedMesh {
            positions: (0..5).map(|i| Vec3::new(i as f32, 0.0, 0.0)).collect(),
            triangles: vec![[0, 1, 2], [4, 2, 3], [3, 4, 0]],
        };
        let range = extract_triangle_range(&mesh, 1, 3);
        let xs: Vec<f32> = range.positions.iter().map(|p| p.x).collect();
        assert_eq!(xs, vec![4.0, 2.0, 3.0, 0.0]);
        assert_eq!(range.triangles, vec![[0, 1, 2], [2, 0, 3]]);
        assert!(extract_triangle_range(&mesh, 2, 2).positions.is_empty());
    }

    #[test]
    fn mirror_axes_negates_and_swaps_once_per_axis() {
        let mesh = sample();
        let x = mirror_axes(&mesh, &[Axis::X]);
        assert_eq!(x.positions[1], Vec3::new(-1.0, 0.0, 0.0));
        assert!(x.positions[0].x.is_sign_negative());
        assert_eq!(x.triangles, vec![[0, 2, 1], [0, 3, 2]]);
        let xz = mirror_axes(&mesh, &[Axis::X, Axis::Z]);
        assert_eq!(xz.positions[3], Vec3::new(-0.0, 0.0, 1.5));
        assert_eq!(xz.triangles, mesh.triangles);
        let large = grid(PARALLEL_MIN_VERTICES + 5);
        let mirrored = mirror_axes(&large, &[Axis::Y]);
        for (a, b) in large.positions.iter().zip(&mirrored.positions) {
            assert_eq!((a.x, -a.y, a.z), (b.x, b.y, b.z));
        }
    }

    #[test]
    fn one_rounding_transform_rounds_once_and_swaps_when_asked() {
        let mesh = IndexedMesh {
            positions: vec![Vec3::new(0.1, 0.2, 0.3); 3],
            triangles: vec![[0, 1, 2]],
        };
        let m = compose([0.1, 0.0, 0.0], [0.0, 0.0, 0.0, 1.0], [-1.0, 1.0, 1.0]);
        let pre = [0.05, 0.0, 0.0];
        let post = [1e-9, 0.0, 0.0];
        let p = mesh.positions[0];
        let x = ((m[0] * (p.x as f64 - pre[0]) + m[4] * p.y as f64 + m[8] * p.z as f64 + m[12])
            + post[0]) as f32;
        let mode = TransformMode::OneRounding {
            swap_when_mirrored: true,
        };
        let out = transform(&mesh, Some(pre), Some(&m), Some(post), mode);
        assert_eq!(out.positions[0].x.to_bits(), x.to_bits());
        assert_eq!(out.triangles, vec![[0, 2, 1]]);
        let mode = TransformMode::OneRounding {
            swap_when_mirrored: false,
        };
        assert_eq!(
            transform(&mesh, None, Some(&m), None, mode).triangles,
            mesh.triangles
        );
        let shifted = transform(&mesh, None, None, Some([1.0, 0.0, 0.0]), mode);
        assert_eq!(shifted.positions[0].x, (0.1f32 as f64 + 1.0) as f32);
    }

    #[test]
    fn translate_then_matrix_rounds_after_each_step() {
        let mesh = IndexedMesh {
            positions: vec![Vec3::new(0.1, 0.2, 0.3); 3],
            triangles: vec![[0, 1, 2]],
        };
        let m = compose([0.0, 0.0, 0.0], [0.0, 0.0, 0.0, 1.0], [-3.0, 1.0, 1.0]);
        let out = transform(
            &mesh,
            Some([0.7, 0.0, 0.0]),
            Some(&m),
            None,
            TransformMode::TranslateThenMatrix,
        );
        let translated = (0.1f32 as f64 + -0.7) as f32;
        assert_eq!(out.positions[0].x, (translated as f64 * -3.0) as f32);
        assert_eq!(out.triangles, mesh.triangles);
    }

    #[test]
    fn parallel_transform_matches_sequential() {
        let large = grid(PARALLEL_MIN_VERTICES + 1);
        let m = compose([3.0, -2.0, 1.0], [0.1, 0.7, -0.1, 0.7], [1.5, -0.5, 2.0]);
        let mode = TransformMode::OneRounding {
            swap_when_mirrored: true,
        };
        let out = transform(
            &large,
            Some([1.0, 2.0, 3.0]),
            Some(&m),
            Some([0.5, 0.5, 0.5]),
            mode,
        );
        let small = IndexedMesh {
            positions: large.positions[..1000].to_vec(),
            triangles: vec![[0, 1, 2]],
        };
        let expected = transform(
            &small,
            Some([1.0, 2.0, 3.0]),
            Some(&m),
            Some([0.5, 0.5, 0.5]),
            mode,
        );
        assert_eq!(out.positions[..1000], expected.positions[..]);
    }

    #[test]
    fn concat_offsets_indices() {
        let a = sample();
        let b = IndexedMesh {
            positions: vec![Vec3::new(9.0, 9.0, 9.0); 3],
            triangles: vec![[2, 1, 0]],
        };
        let out = concat(&[&a, &b, &a]);
        assert_eq!(out.positions.len(), 11);
        assert_eq!(
            out.triangles,
            vec![[0, 1, 2], [0, 2, 3], [6, 5, 4], [7, 8, 9], [7, 9, 10]]
        );
    }

    #[test]
    fn sanitize_counts_and_zeroes_non_finite_floats() {
        let mut mesh = sample();
        mesh.positions[1] = Vec3::new(f32::NAN, 2.0, f32::INFINITY);
        mesh.positions[3].z = f32::NEG_INFINITY;
        assert_eq!(sanitize_non_finite(&mut mesh), 3);
        assert_eq!(mesh.positions[1], Vec3::new(0.0, 2.0, 0.0));
        assert_eq!(mesh.positions[3], Vec3::new(0.0, 0.0, 0.0));
        let mut large = grid(PARALLEL_MIN_VERTICES * 2);
        large.positions[7].y = f32::NAN;
        large.positions[PARALLEL_MIN_VERTICES + 3].x = f32::INFINITY;
        assert_eq!(sanitize_non_finite(&mut large), 2);
        assert_eq!(sanitize_non_finite(&mut large), 0);
    }

    #[test]
    fn center_for_scene_centres_x_z_and_grounds_y() {
        let mesh = IndexedMesh {
            positions: vec![
                Vec3::new(1.0, 2.0, 3.0),
                Vec3::new(4.0, 7.5, -1.0),
                Vec3::new(2.0, 5.0, 0.0),
            ],
            triangles: vec![[0, 1, 2]],
        };
        let (centered, translation) = center_for_scene(&mesh);
        assert_eq!(translation, [-2.5, -2.0, -1.0]);
        assert_eq!(
            centered.positions,
            vec![
                Vec3::new(-1.5, 0.0, 2.0),
                Vec3::new(1.5, 5.5, -2.0),
                Vec3::new(-0.5, 3.0, -1.0),
            ]
        );
        assert_eq!(centered.triangles, mesh.triangles);
    }

    #[test]
    fn reweld_exact_welds_corners_and_drops_negative_zero() {
        let mesh = IndexedMesh {
            positions: vec![
                Vec3::new(-0.0, 1.0, 0.0),
                Vec3::new(1.0, 0.0, 0.0),
                Vec3::new(0.0, 0.0, 0.0),
                Vec3::new(1.0, 0.0, 0.0),
                Vec3::new(0.0, 1.0, 0.0),
            ],
            triangles: vec![[0, 1, 2], [4, 2, 3]],
        };
        let out = reweld_exact(&mesh);
        assert_eq!(out.positions.len(), 3);
        assert!(out.positions[0].x.is_sign_positive());
        assert_eq!(out.triangles, vec![[0, 1, 2], [0, 2, 1]]);
    }

    #[test]
    fn content_hash_matches_the_typescript_value() {
        assert_eq!(content_hash(&sample()), 0x5e23_5d41);
        let mut moved = sample();
        moved.positions[0].x = -0.0;
        assert_ne!(content_hash(&moved), 0x5e23_5d41);
    }

    #[test]
    fn scale_and_unscale_round_per_axis() {
        let mesh = sample();
        let s = [2.5, 0.3, 1.0];
        let scaled = scale_axes(&mesh, s);
        assert_eq!(scaled.positions[2].y, (1.0f64 * 0.3) as f32);
        assert_eq!(scaled.positions[1].x, 2.5);
        let back = unscale_axes(&scaled, s);
        assert_eq!(back.positions[2].y, ((0.3f32 as f64) / 0.3) as f32);
        assert_eq!(back.positions[3].z, -1.5);
        assert_eq!(back.triangles, mesh.triangles);
    }
}
