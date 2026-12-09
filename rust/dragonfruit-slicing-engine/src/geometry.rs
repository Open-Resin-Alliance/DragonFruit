//! Geometry primitives and triangle parsing helpers for V3.

use crate::types::SliceJobV3;

#[derive(Debug, Clone, Copy)]
pub struct Vec3 {
    pub x: f32,
    pub y: f32,
    pub z: f32,
}

#[derive(Debug, Clone, Copy)]
pub struct Triangle {
    pub a: Vec3,
    pub b: Vec3,
    pub c: Vec3,
    pub z_min: f32,
    pub z_max: f32,
    /// Precomputed in-plane direction for tri-plane ∩ z-plane line.
    pub dir_x: f32,
    /// Precomputed in-plane direction for tri-plane ∩ z-plane line.
    pub dir_y: f32,
    /// Scanline fill direction contribution (derived from
    /// face normal X sign before projection/mirroring adjustments).
    pub fill_wind: i32,
    /// Pixel-space coordinates of vertex A (set by `project_triangles_inplace`).
    pub px_ax: f32,
    pub px_ay: f32,
    /// Pixel-space coordinates of vertex B (set by `project_triangles_inplace`).
    pub px_bx: f32,
    pub px_by: f32,
    /// Pixel-space coordinates of vertex C (set by `project_triangles_inplace`).
    pub px_cx: f32,
    pub px_cy: f32,
}

/// Build typed slicer triangles from vertex positions and per-triangle vertex indices.
pub fn build_triangles(positions: &[[f32; 3]], triangles: &[[u32; 3]]) -> Vec<Triangle> {
    triangles
        .iter()
        .map(|&[a, b, c]| {
            triangle_from_corners(
                positions[a as usize],
                positions[b as usize],
                positions[c as usize],
            )
        })
        .collect()
}

/// [`build_triangles`] with the pixel-space fields filled by `proj`, projecting
/// each vertex once.
pub fn build_triangles_projected(
    positions: &[[f32; 3]],
    triangles: &[[u32; 3]],
    proj: &PixelProjection,
) -> Vec<Triangle> {
    let projected: Vec<[f32; 2]> = positions
        .iter()
        .map(|&[x, y, _]| [proj.x(x), proj.y(y)])
        .collect();
    triangles
        .iter()
        .map(|&[a, b, c]| {
            let (a, b, c) = (a as usize, b as usize, c as usize);
            let mut tri = triangle_from_corners(positions[a], positions[b], positions[c]);
            [tri.px_ax, tri.px_ay] = projected[a];
            [tri.px_bx, tri.px_by] = projected[b];
            [tri.px_cx, tri.px_cy] = projected[c];
            tri
        })
        .collect()
}

/// Appends [`build_triangles`] of `triangles` to `out`, or
/// [`build_triangles_projected`] when `proj` is given; corners 1 and 2 are
/// swapped when `flip`.
pub(crate) fn extend_triangles(
    out: &mut Vec<Triangle>,
    positions: &[[f32; 3]],
    triangles: &[[u32; 3]],
    flip: bool,
    proj: Option<&PixelProjection>,
) {
    out.extend(triangles.iter().map(|&[a, b, c]| {
        let (b, c) = if flip { (c, b) } else { (b, c) };
        let [a, b, c] = [a, b, c].map(|v| positions[v as usize]);
        let mut tri = triangle_from_corners(a, b, c);
        if let Some(proj) = proj {
            [tri.px_ax, tri.px_ay] = [proj.x(a[0]), proj.y(a[1])];
            [tri.px_bx, tri.px_by] = [proj.x(b[0]), proj.y(b[1])];
            [tri.px_cx, tri.px_cy] = [proj.x(c[0]), proj.y(c[1])];
        }
        tri
    }));
}

fn triangle_from_corners(a: [f32; 3], b: [f32; 3], c: [f32; 3]) -> Triangle {
    let a = Vec3 {
        x: a[0],
        y: a[1],
        z: a[2],
    };
    let b = Vec3 {
        x: b[0],
        y: b[1],
        z: b[2],
    };
    let c = Vec3 {
        x: c[0],
        y: c[1],
        z: c[2],
    };

    // Direction of tri-plane and z-plane intersection line: n × +Z = (ny, -nx, 0)
    // Precompute once per triangle to stabilize segment orientation across layers.
    let ux = b.x - a.x;
    let uy = b.y - a.y;
    let uz = b.z - a.z;
    let vx = c.x - a.x;
    let vy = c.y - a.y;
    let vz = c.z - a.z;
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let dir_x = ny;
    let dir_y = -nx;
    let fill_wind = if nx > 0.0 { -1 } else { 1 };

    Triangle {
        a,
        b,
        c,
        z_min: a.z.min(b.z).min(c.z),
        z_max: a.z.max(b.z).max(c.z),
        dir_x,
        dir_y,
        fill_wind,
        px_ax: 0.0,
        px_ay: 0.0,
        px_bx: 0.0,
        px_by: 0.0,
        px_cx: 0.0,
        px_cy: 0.0,
    }
}

/// Linear mm → pixel transform of a slice job: `px = mm * ax + bx`, `py = mm * ay + by`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PixelProjection {
    ax: f32,
    bx: f32,
    ay: f32,
    by: f32,
}

impl PixelProjection {
    pub fn from_job(job: &SliceJobV3) -> Self {
        let min_x_mm = -job.build_width_mm * 0.5;
        let min_y_mm = -job.build_depth_mm * 0.5;
        let max_px_x = job.effective_render_width_px().saturating_sub(1) as f32;
        let max_px_y = job.source_height_px.saturating_sub(1) as f32;

        // Without mirror: px = (mm - min_mm) / build_mm * max_px
        // With mirror_x:  px = (1 - (mm - min_mm) / build_mm) * max_px
        let ax = if job.mirror_x {
            -max_px_x / job.build_width_mm
        } else {
            max_px_x / job.build_width_mm
        };
        let bx = if job.mirror_x {
            max_px_x + min_x_mm * max_px_x / job.build_width_mm
        } else {
            -min_x_mm * max_px_x / job.build_width_mm
        };
        // y axis is flipped: py = (1 - t) * max_px_y  where t = (y_mm - min_y_mm) / build_depth_mm
        let ay = if job.mirror_y {
            max_px_y / job.build_depth_mm
        } else {
            -max_px_y / job.build_depth_mm
        };
        let by = if job.mirror_y {
            -min_y_mm * max_px_y / job.build_depth_mm
        } else {
            max_px_y + min_y_mm * max_px_y / job.build_depth_mm
        };
        Self { ax, bx, ay, by }
    }

    #[inline]
    fn x(&self, x: f32) -> f32 {
        x * self.ax + self.bx
    }

    #[inline]
    fn y(&self, y: f32) -> f32 {
        y * self.ay + self.by
    }
}

/// Project all triangle vertices into pixel space for the given slice job.
///
/// Must be called once after `build_triangles()` before rasterization. This
/// precomputes per-vertex pixel coordinates so `build_segments_for_layer()`
/// can lerp directly in pixel space instead of calling mm_to_pixel_x/y per
/// intersection (eliminating 2 divisions per edge crossing per triangle).
pub fn project_triangles_inplace(triangles: &mut [Triangle], job: &SliceJobV3) {
    let proj = PixelProjection::from_job(job);
    for tri in triangles.iter_mut() {
        tri.px_ax = proj.x(tri.a.x);
        tri.px_ay = proj.y(tri.a.y);
        tri.px_bx = proj.x(tri.b.x);
        tri.px_by = proj.y(tri.b.y);
        tri.px_cx = proj.x(tri.c.x);
        tri.px_cy = proj.y(tri.c.y);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_triangles_projected_matches_build_then_project_on_a_mirrored_job() {
        let job = SliceJobV3 {
            source_width_px: 1537,
            source_height_px: 911,
            build_width_mm: 153.4,
            build_depth_mm: 87.2,
            mirror_x: true,
            ..Default::default()
        };
        let positions = [
            [-40.25, 12.5, 0.0],
            [33.1, -20.75, 1.5],
            [5.0, 40.0, 3.25],
            [-70.0, -42.0, 0.5],
        ];
        let triangles = [[0, 1, 2], [2, 1, 3], [3, 0, 2]];
        let proj = PixelProjection::from_job(&job);

        let mut expected = build_triangles(&positions, &triangles);
        project_triangles_inplace(&mut expected, &job);
        let actual = build_triangles_projected(&positions, &triangles, &proj);

        assert_eq!(actual.len(), expected.len());
        for (a, e) in actual.iter().zip(&expected) {
            let fields = |t: &Triangle| {
                [
                    t.a.x, t.a.y, t.a.z, t.b.x, t.b.y, t.b.z, t.c.x, t.c.y, t.c.z, t.z_min,
                    t.z_max, t.dir_x, t.dir_y, t.px_ax, t.px_ay, t.px_bx, t.px_by, t.px_cx,
                    t.px_cy,
                ]
                .map(f32::to_bits)
            };
            assert_eq!(fields(a), fields(e));
            assert_eq!(a.fill_wind, e.fill_wind);
        }
    }
}
