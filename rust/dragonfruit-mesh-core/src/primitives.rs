//! three.js `CylinderGeometry` and `SphereGeometry`, and the support
//! primitives the slicer builds from them, ported to match their positions and
//! index bit for bit. Angles come from trig tables computed by the caller, so
//! no `sin`/`cos` runs here.

pub mod dfsp;

use std::collections::HashMap;

use crate::mesh::{IndexedMesh, Vec3};
use crate::mesh_ops::apply_matrix4_to_mesh;
use crate::three::{
    compose, js_max, length, make_translation, multiply, normalize, quaternion_from_unit_vectors,
};

const UP: [f64; 3] = [0.0, 1.0, 0.0];
const UNIT_SCALE: [f64; 3] = [1.0, 1.0, 1.0];

/// `(sin, cos)` of `k / n` of a full turn (`full`) or a half turn (`half`),
/// for `k = 0..=n`.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct TrigTables {
    pub(crate) full: HashMap<u32, Vec<(f64, f64)>>,
    pub(crate) half: HashMap<u32, Vec<(f64, f64)>>,
}

impl TrigTables {
    pub fn full(&self, n: u32) -> &[(f64, f64)] {
        &self.full[&n]
    }

    pub fn half(&self, n: u32) -> &[(f64, f64)] {
        &self.half[&n]
    }
}

fn vertex(x: f64, y: f64, z: f64) -> Vec3 {
    Vec3::new(x as f32, y as f32, z as f32)
}

/// `new CylinderGeometry(radius_top, radius_bottom, height, radial)`: one
/// height segment, closed.
pub fn cylinder_three(
    radius_top: f64,
    radius_bottom: f64,
    height: f64,
    radial: u32,
    tables: &TrigTables,
) -> IndexedMesh {
    let trig = tables.full(radial);
    let height_segments = 1u32;
    let half_height = height / 2.0;
    let mut mesh = IndexedMesh::new();
    let row = radial + 1;

    for y in 0..=height_segments {
        let v = y as f64 / height_segments as f64;
        let radius = v * (radius_bottom - radius_top) + radius_top;
        for &(sin_theta, cos_theta) in trig {
            mesh.positions.push(vertex(
                radius * sin_theta,
                -v * height + half_height,
                radius * cos_theta,
            ));
        }
    }
    for x in 0..radial {
        for y in 0..height_segments {
            let a = y * row + x;
            let b = (y + 1) * row + x;
            let c = (y + 1) * row + x + 1;
            let d = y * row + x + 1;
            if radius_top > 0.0 || y != 0 {
                mesh.triangles.push([a, b, d]);
            }
            if radius_bottom > 0.0 || y != height_segments - 1 {
                mesh.triangles.push([b, c, d]);
            }
        }
    }

    for top in [true, false] {
        let radius = if top { radius_top } else { radius_bottom };
        if radius <= 0.0 || radius.is_nan() {
            continue;
        }
        let sign = if top { 1.0 } else { -1.0 };
        let center_start = mesh.positions.len() as u32;
        for _ in 1..=radial {
            mesh.positions.push(vertex(0.0, half_height * sign, 0.0));
        }
        let center_end = mesh.positions.len() as u32;
        for &(sin_theta, cos_theta) in trig {
            mesh.positions.push(vertex(
                radius * sin_theta,
                half_height * sign,
                radius * cos_theta,
            ));
        }
        for x in 0..radial {
            let c = center_start + x;
            let i = center_end + x;
            mesh.triangles
                .push(if top { [i, i + 1, c] } else { [i + 1, i, c] });
        }
    }
    mesh
}

/// `new SphereGeometry(radius, width, height)`.
pub fn sphere_three(radius: f64, width: u32, height: u32, tables: &TrigTables) -> IndexedMesh {
    let phi = tables.full(width);
    let theta = tables.half(height);
    let row = width + 1;
    let mut mesh = IndexedMesh::new();
    for &(sin_theta, cos_theta) in theta {
        for &(sin_phi, cos_phi) in phi {
            mesh.positions.push(vertex(
                -radius * cos_phi * sin_theta,
                radius * cos_theta,
                radius * sin_phi * sin_theta,
            ));
        }
    }
    for iy in 0..height {
        for ix in 0..width {
            let a = iy * row + ix + 1;
            let b = iy * row + ix;
            let c = (iy + 1) * row + ix;
            let d = (iy + 1) * row + ix + 1;
            if iy != 0 {
                mesh.triangles.push([a, b, d]);
            }
            if iy != height - 1 {
                mesh.triangles.push([b, c, d]);
            }
        }
    }
    mesh
}

/// A frustum from `start` (radius `radius_start`) to `end`
/// (`createFrustumGeometryBetween`); `None` when the axis is degenerate.
pub fn frustum_between(
    start: [f64; 3],
    end: [f64; 3],
    radius_start: f64,
    radius_end: f64,
    radial: u32,
    tables: &TrigTables,
) -> Option<IndexedMesh> {
    let dir = [end[0] - start[0], end[1] - start[1], end[2] - start[2]];
    let len = length(dir);
    if !len.is_finite() || len <= 1e-6 {
        return None;
    }
    let r0 = js_max(0.001, radius_start);
    let r1 = js_max(0.001, radius_end);
    let mut mesh = cylinder_three(r1, r0, len, radial, tables);
    let q = quaternion_from_unit_vectors(UP, normalize(dir));
    let mid = [
        (start[0] + end[0]) * 0.5,
        (start[1] + end[1]) * 0.5,
        (start[2] + end[2]) * 0.5,
    ];
    apply_matrix4_to_mesh(&mut mesh, &compose(mid, q, UNIT_SCALE));
    Some(mesh)
}

/// A sphere moved to `center` (the slicer's joint sphere).
pub fn sphere_at(
    center: [f64; 3],
    radius: f64,
    width: u32,
    height: u32,
    tables: &TrigTables,
) -> IndexedMesh {
    let mut mesh = sphere_three(radius, width, height, tables);
    apply_matrix4_to_mesh(
        &mut mesh,
        &make_translation(center[0], center[1], center[2]),
    );
    mesh
}

/// The contact disk's cylinder, then its sphere (`appendContactDiskPrimitive`
/// with its thickness and radius resolved).
pub struct DiskCap {
    pub pos: [f64; 3],
    pub surface_normal: [f64; 3],
    pub thickness: f64,
    pub radius: f64,
    pub penetration: f64,
    pub cylinder_segments: u32,
    pub sphere_width_segments: u32,
    pub sphere_height_segments: u32,
}

pub fn disk_cap(disk: &DiskCap, tables: &TrigTables) -> [IndexedMesh; 2] {
    let n = disk.surface_normal;
    let half = disk.thickness / 2.0;
    let center = [
        disk.pos[0] + n[0] * half,
        disk.pos[1] + n[1] * half,
        disk.pos[2] + n[2] * half,
    ];
    let rotation = quaternion_from_unit_vectors(UP, normalize(n));
    let group = compose(center, rotation, UNIT_SCALE);

    let mut cylinder = cylinder_three(
        disk.radius,
        disk.radius,
        disk.thickness + disk.penetration,
        disk.cylinder_segments,
        tables,
    );
    let shift = make_translation(0.0, -disk.penetration / 2.0, 0.0);
    apply_matrix4_to_mesh(&mut cylinder, &multiply(&group, &shift));

    let mut sphere = sphere_three(
        disk.radius,
        disk.sphere_width_segments,
        disk.sphere_height_segments,
        tables,
    );
    let lift = make_translation(0.0, disk.thickness / 2.0, 0.0);
    apply_matrix4_to_mesh(&mut sphere, &multiply(&group, &lift));
    [cylinder, sphere]
}
