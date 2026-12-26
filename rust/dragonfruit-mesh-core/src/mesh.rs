//! Minimal 3D vector math + indexed triangle mesh representation.
//!
//! Kept dependency-free (no `glam` here) so the crate stays lean and the
//! layout is compatible with `bytemuck` zero-copy reinterpret of staged
//! positions buffers written by `src-tauri` (f32 little-endian, 9 per tri
//! before indexing).

use bytemuck::{Pod, Zeroable};
use serde::{Deserialize, Serialize};

#[repr(C)]
#[derive(Copy, Clone, Debug, Default, PartialEq, Pod, Zeroable, Serialize, Deserialize)]
pub struct Vec3 {
    pub x: f32,
    pub y: f32,
    pub z: f32,
}

// `add` and `sub` are named methods so callers need no `std::ops` import.
#[allow(clippy::should_implement_trait)]
impl Vec3 {
    pub const fn new(x: f32, y: f32, z: f32) -> Self {
        Self { x, y, z }
    }
    pub const ZERO: Self = Self::new(0.0, 0.0, 0.0);

    #[inline]
    pub fn sub(self, o: Self) -> Self {
        Self::new(self.x - o.x, self.y - o.y, self.z - o.z)
    }
    #[inline]
    pub fn add(self, o: Self) -> Self {
        Self::new(self.x + o.x, self.y + o.y, self.z + o.z)
    }
    #[inline]
    pub fn scale(self, s: f32) -> Self {
        Self::new(self.x * s, self.y * s, self.z * s)
    }
    #[inline]
    pub fn dot(self, o: Self) -> f32 {
        self.x * o.x + self.y * o.y + self.z * o.z
    }
    #[inline]
    pub fn cross(self, o: Self) -> Self {
        Self::new(
            self.y * o.z - self.z * o.y,
            self.z * o.x - self.x * o.z,
            self.x * o.y - self.y * o.x,
        )
    }
    #[inline]
    pub fn length(self) -> f32 {
        self.dot(self).sqrt()
    }
    #[inline]
    pub fn min(self, o: Self) -> Self {
        Self::new(self.x.min(o.x), self.y.min(o.y), self.z.min(o.z))
    }
    #[inline]
    pub fn max(self, o: Self) -> Self {
        Self::new(self.x.max(o.x), self.y.max(o.y), self.z.max(o.z))
    }
    #[inline]
    pub fn finite(self) -> bool {
        self.x.is_finite() && self.y.is_finite() && self.z.is_finite()
    }

    /// Rotate this vector by a unit quaternion `[x, y, z, w]`.
    /// The quaternion must be normalized (unit length).
    /// Uses the standard formula: `v' = v + 2·qw·(qv×v) + 2·(qv×(qv×v))`
    /// where `qv = (qx, qy, qz)` is the vector part of the quaternion.
    #[inline]
    pub fn rotate_by_quat(self, q: [f32; 4]) -> Self {
        let [qx, qy, qz, qw] = q;
        // cross(qv, v)
        let c1_x = qy * self.z - qz * self.y;
        let c1_y = qz * self.x - qx * self.z;
        let c1_z = qx * self.y - qy * self.x;
        // t = 2 * cross(qv, v)
        let t_x = c1_x * 2.0;
        let t_y = c1_y * 2.0;
        let t_z = c1_z * 2.0;
        // cross(qv, t)
        let c2_x = qy * t_z - qz * t_y;
        let c2_y = qz * t_x - qx * t_z;
        let c2_z = qx * t_y - qy * t_x;
        // v' = v + qw * t + cross(qv, t)
        Self::new(
            self.x + qw * t_x + c2_x,
            self.y + qw * t_y + c2_y,
            self.z + qw * t_z + c2_z,
        )
    }
}

/// Axis-aligned bounding box.
#[derive(Copy, Clone, Debug, Serialize, Deserialize)]
pub struct Aabb {
    pub min: Vec3,
    pub max: Vec3,
}

impl Aabb {
    pub fn empty() -> Self {
        Self {
            min: Vec3::new(f32::INFINITY, f32::INFINITY, f32::INFINITY),
            max: Vec3::new(f32::NEG_INFINITY, f32::NEG_INFINITY, f32::NEG_INFINITY),
        }
    }
    pub fn expand(&mut self, p: Vec3) {
        self.min = self.min.min(p);
        self.max = self.max.max(p);
    }
    pub fn union(&mut self, o: &Aabb) {
        self.min = self.min.min(o.min);
        self.max = self.max.max(o.max);
    }
    pub fn diag(&self) -> f32 {
        if self.min.x > self.max.x {
            0.0
        } else {
            self.max.sub(self.min).length()
        }
    }
    pub fn center(&self) -> Vec3 {
        self.min.add(self.max).scale(0.5)
    }
    pub fn overlaps(&self, o: &Aabb) -> bool {
        self.min.x <= o.max.x
            && self.max.x >= o.min.x
            && self.min.y <= o.max.y
            && self.max.y >= o.min.y
            && self.min.z <= o.max.z
            && self.max.z >= o.min.z
    }
}

/// Indexed triangle mesh. `positions` are unique vertices; `triangles` are
/// triples of indices into `positions`. Triangle corners from a file are
/// welded with [`IndexedMesh::weld_corners`] or [`IndexedMesh::weld_corners_exact`].
#[derive(Clone, Debug, Default)]
pub struct IndexedMesh {
    pub positions: Vec<Vec3>,
    pub triangles: Vec<[u32; 3]>,
}

impl IndexedMesh {
    pub fn new() -> Self {
        Self::default()
    }

    /// Weld `corner_count` triangle corners (three per triangle) into a mesh.
    /// Corners in the same `merge_epsilon` × bbox-diagonal cell share a vertex;
    /// vertices keep first-occurrence order and triangles keep corner order.
    pub fn weld_corners(
        corner_count: usize,
        corner: impl Fn(usize) -> Vec3,
        merge_epsilon: f32,
    ) -> IndexedMesh {
        // Quantization scale from the bbox of every corner.
        let mut bbox = Aabb::empty();
        for i in 0..corner_count {
            bbox.expand(corner(i));
        }
        let diag = bbox.diag().max(1e-6);
        let step = (merge_epsilon * diag).max(1e-7);
        let inv_step = 1.0 / step;
        let key = |p: Vec3| {
            (
                (p.x * inv_step).round() as i32,
                (p.y * inv_step).round() as i32,
                (p.z * inv_step).round() as i32,
            )
        };
        Self::weld_by_key(corner_count, corner, key)
    }

    /// As [`Self::weld_corners`], merging only corners at bit-identical
    /// positions (`-0.0` equals `0.0`), so no coordinate moves.
    pub fn weld_corners_exact(corner_count: usize, corner: impl Fn(usize) -> Vec3) -> IndexedMesh {
        Self::weld_by_key(corner_count, corner, exact_position_key)
    }

    /// The mesh welding this mesh's triangle corners at `merge_epsilon` builds.
    pub fn rewelded(&self, merge_epsilon: f32) -> IndexedMesh {
        Self::weld_corners(
            self.triangles.len() * 3,
            |i| self.positions[self.triangles[i / 3][i % 3] as usize],
            merge_epsilon,
        )
    }

    fn weld_by_key<K: Eq + std::hash::Hash>(
        corner_count: usize,
        corner: impl Fn(usize) -> Vec3,
        key: impl Fn(Vec3) -> K,
    ) -> IndexedMesh {
        debug_assert!(corner_count.is_multiple_of(3));
        let tri_count = corner_count / 3;
        let mut out = IndexedMesh {
            positions: Vec::with_capacity(tri_count * 3 / 2),
            triangles: Vec::with_capacity(tri_count),
        };
        let mut map: ahash::AHashMap<K, u32> = ahash::AHashMap::with_capacity(tri_count * 2);
        for tri in 0..tri_count {
            let mut ids = [0u32; 3];
            for (c, id) in ids.iter_mut().enumerate() {
                let p = corner(tri * 3 + c);
                *id = *map.entry(key(p)).or_insert_with(|| {
                    out.positions.push(p);
                    out.positions.len() as u32 - 1
                });
            }
            out.triangles.push(ids);
        }
        out
    }

    pub fn bbox(&self) -> Aabb {
        let mut b = Aabb::empty();
        for p in &self.positions {
            b.expand(*p);
        }
        b
    }

    pub fn tri_positions(&self, face: u32) -> [Vec3; 3] {
        let t = self.triangles[face as usize];
        [
            self.positions[t[0] as usize],
            self.positions[t[1] as usize],
            self.positions[t[2] as usize],
        ]
    }

    pub fn tri_area(&self, face: u32) -> f32 {
        let [a, b, c] = self.tri_positions(face);
        b.sub(a).cross(c.sub(a)).length() * 0.5
    }

    pub fn tri_normal(&self, face: u32) -> Vec3 {
        let [a, b, c] = self.tri_positions(face);
        let n = b.sub(a).cross(c.sub(a));
        let len = n.length();
        if len > 0.0 {
            n.scale(1.0 / len)
        } else {
            Vec3::ZERO
        }
    }

    /// Map every vertex to the first vertex sharing its exact position. STL
    /// stores no vertex identity, so any re-read of the same bytes welds these
    /// together; this makes in-memory checks agree with that re-read.
    pub fn position_weld_ids(&self) -> Vec<u32> {
        let mut map: ahash::AHashMap<[u32; 3], u32> =
            ahash::AHashMap::with_capacity(self.positions.len());
        let mut ids = Vec::with_capacity(self.positions.len());
        for p in &self.positions {
            let next = map.len() as u32;
            ids.push(*map.entry(exact_position_key(*p)).or_insert(next));
        }
        ids
    }

    /// Merge vertices at identical positions, keeping the first of each group,
    /// and return how many were removed.
    pub fn weld_by_position(&mut self) -> usize {
        let ids = self.position_weld_ids();
        let mut group = vec![u32::MAX; self.positions.len()];
        let mut renumbered = vec![0u32; self.positions.len()];
        let mut kept: Vec<Vec3> = Vec::with_capacity(self.positions.len());
        for (v, &id) in ids.iter().enumerate() {
            let slot = &mut group[id as usize];
            if *slot == u32::MAX {
                *slot = kept.len() as u32;
                kept.push(self.positions[v]);
            }
            renumbered[v] = *slot;
        }
        if kept.len() == self.positions.len() {
            return 0;
        }
        for tri in self.triangles.iter_mut() {
            for v in tri.iter_mut() {
                *v = renumbered[*v as usize];
            }
        }
        let removed = self.positions.len() - kept.len();
        self.positions = kept;
        removed
    }

    /// Signed volume via divergence theorem. Positive = outward-oriented
    /// watertight mesh; negative = inverted; near-zero = non-closed / paired.
    pub fn signed_volume(&self) -> f64 {
        let mut sum = 0.0f64;
        for tri in &self.triangles {
            let a = self.positions[tri[0] as usize];
            let b = self.positions[tri[1] as usize];
            let c = self.positions[tri[2] as usize];
            sum += (a.x as f64) * ((b.y as f64) * (c.z as f64) - (b.z as f64) * (c.y as f64))
                - (a.y as f64) * ((b.x as f64) * (c.z as f64) - (b.z as f64) * (c.x as f64))
                + (a.z as f64) * ((b.x as f64) * (c.y as f64) - (b.y as f64) * (c.x as f64));
        }
        sum / 6.0
    }

    pub fn vertex_count(&self) -> usize {
        self.positions.len()
    }
    pub fn triangle_count(&self) -> usize {
        self.triangles.len()
    }
}

/// Bit-pattern key of a position. -0.0 and 0.0 are one position to a value
/// comparison, so the key is normalised rather than the raw bits.
fn exact_position_key(p: Vec3) -> [u32; 3] {
    let n = |v: f32| if v == 0.0 { 0.0f32 } else { v };
    [n(p.x).to_bits(), n(p.y).to_bits(), n(p.z).to_bits()]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn corners(points: &[Vec3]) -> impl Fn(usize) -> Vec3 + '_ {
        |i| points[i]
    }

    #[test]
    fn weld_corners_shares_an_edge_in_first_occurrence_order() {
        let a = Vec3::new(0.0, 0.0, 0.0);
        let b = Vec3::new(1.0, 0.0, 0.0);
        let c = Vec3::new(1.0, 1.0, 0.0);
        let d = Vec3::new(0.0, 1.0, 0.0);
        let points = [a, b, c, a, c, d];
        let mesh = IndexedMesh::weld_corners(points.len(), corners(&points), 1e-5);
        assert_eq!(mesh.positions, vec![a, b, c, d]);
        assert_eq!(mesh.triangles, vec![[0, 1, 2], [0, 2, 3]]);
    }

    #[test]
    fn rewelded_merges_a_duplicated_vertex() {
        let mesh = IndexedMesh {
            positions: vec![
                Vec3::new(0.0, 0.0, 0.0),
                Vec3::new(1.0, 0.0, 0.0),
                Vec3::new(1.0, 1.0, 0.0),
                Vec3::new(0.0, 0.0, 0.0),
                Vec3::new(0.0, 1.0, 0.0),
            ],
            triangles: vec![[0, 1, 2], [3, 2, 4]],
        };
        let welded = mesh.rewelded(1e-5);
        assert_eq!(welded.positions.len(), 4);
        assert_eq!(welded.triangles, vec![[0, 1, 2], [0, 2, 3]]);
    }

    #[test]
    fn weld_corners_exact_keeps_nearly_coincident_corners_apart() {
        let a = Vec3::new(0.0, 0.0, 0.0);
        let a_near = Vec3::new(1e-9, 0.0, 0.0);
        let b = Vec3::new(1.0, 0.0, 0.0);
        let c = Vec3::new(0.0, 1.0, 0.0);
        let points = [a, b, c, a_near, c, b];
        let mesh = IndexedMesh::weld_corners_exact(points.len(), corners(&points));
        assert_eq!(mesh.positions, vec![a, b, c, a_near]);
        assert_eq!(mesh.triangles, vec![[0, 1, 2], [3, 2, 1]]);
    }

    #[test]
    fn weld_corners_exact_treats_negative_zero_as_zero() {
        let points = [
            Vec3::new(0.0, 0.0, 0.0),
            Vec3::new(1.0, 0.0, 0.0),
            Vec3::new(0.0, 1.0, 0.0),
            Vec3::new(-0.0, 0.0, -0.0),
            Vec3::new(0.0, 1.0, 0.0),
            Vec3::new(1.0, 0.0, 0.0),
        ];
        let mesh = IndexedMesh::weld_corners_exact(points.len(), corners(&points));
        assert_eq!(mesh.positions.len(), 3);
        assert_eq!(mesh.triangles, vec![[0, 1, 2], [0, 2, 1]]);
    }
}
