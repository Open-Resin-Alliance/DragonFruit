//! Compact support-primitive expansion for slice verification.
//!
//! The browser encodes each exported support mesh as its generating
//! `CylinderGeometry` / `SphereGeometry` parameters plus the mesh's world
//! matrix instead of uploading a tessellated triangle soup. This module expands
//! those primitives into exactly the same triangles Three.js writes for the
//! export builders, so the island scanner sees identical geometry while the IPC
//! payload and JS tessellation work stay tiny.
//!
//! Layout of one primitive record (little-endian, fixed 168 bytes):
//!
//! ```text
//! 0..4    u32  kind (1 = cylinder, 2 = sphere)
//! 4..8    u32  seg_a (radialSegments | widthSegments)
//! 8..12   u32  seg_b (heightSegments; 1 for cylinder)
//! 12..16  u32  reserved (0)
//! 16..24  f64  p0 (radiusTop | radius)
//! 24..32  f64  p1 (radiusBottom | 0)
//! 32..40  f64  p2 (height | 0)
//! 40..168 f64  matrix[16] column-major world matrix
//! ```

use crate::geometry::{Triangle, Vec3};
use crate::model::{IslandScanJob, RleMask, RleRun};
use dragonfruit_slicing_engine::raster::{rasterize_segments_nonzero_spans, RasterSegment2d};
use rayon::prelude::*;

pub const SUPPORT_PRIMITIVE_RECORD_BYTES: usize = 168;
const KIND_CYLINDER: u32 = 1;
const KIND_SPHERE: u32 = 2;
const MAX_SEGMENTS: u32 = 256;
const MAGIC: &str = "support-primitives";

fn read_u32(bytes: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes([
        bytes[offset],
        bytes[offset + 1],
        bytes[offset + 2],
        bytes[offset + 3],
    ])
}

fn read_f64(bytes: &[u8], offset: usize) -> f64 {
    let mut buf = [0u8; 8];
    buf.copy_from_slice(&bytes[offset..offset + 8]);
    f64::from_le_bytes(buf)
}

fn transform_vertex(vertex: &[f32; 3], m: &[f64; 16]) -> [f32; 3] {
    // Mirrors THREE.Vector3.applyMatrix4 exactly: buffer values are f32 read
    // back as f64, matrix elements are f64, and the result is stored back to a
    // Float32Array (triangle soup) before the native rasterizer reads it.
    let x = vertex[0] as f64;
    let y = vertex[1] as f64;
    let z = vertex[2] as f64;
    let w = 1.0 / (m[3] * x + m[7] * y + m[11] * z + m[15]);
    let wx = (m[0] * x + m[4] * y + m[8] * z + m[12]) * w;
    let wy = (m[1] * x + m[5] * y + m[9] * z + m[13]) * w;
    let wz = (m[2] * x + m[6] * y + m[10] * z + m[14]) * w;
    [wx as f32, wy as f32, wz as f32]
}

fn push_triangle(out: &mut Vec<Triangle>, pa: [f32; 3], pb: [f32; 3], pc: [f32; 3]) {
    // Mirrors `dragonfruit_slicing_engine::geometry::parse_triangles` exactly so
    // the resulting Triangle records are identical to the soup path.
    let a = Vec3 {
        x: pa[0],
        y: pa[1],
        z: pa[2],
    };
    let b = Vec3 {
        x: pb[0],
        y: pb[1],
        z: pb[2],
    };
    let c = Vec3 {
        x: pc[0],
        y: pc[1],
        z: pc[2],
    };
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
    out.push(Triangle {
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
    });
}

fn emit_triangle(
    out: &mut Vec<Triangle>,
    vertices: &[[f32; 3]],
    m: &[f64; 16],
    a: usize,
    b: usize,
    c: usize,
) {
    let pa = transform_vertex(&vertices[a], m);
    let pb = transform_vertex(&vertices[b], m);
    let pc = transform_vertex(&vertices[c], m);
    push_triangle(out, pa, pb, pc);
}

fn expand_cylinder(
    out: &mut Vec<Triangle>,
    radius_top: f64,
    radius_bottom: f64,
    height: f64,
    radial_segments: usize,
    m: &[f64; 16],
) {
    // Mirrors THREE.CylinderGeometry with heightSegments = 1,
    // openEnded = false, thetaStart = 0, thetaLength = Math.PI * 2.
    let theta_length = std::f64::consts::PI * 2.0;
    let half_height = height / 2.0;
    let mut vertices: Vec<[f32; 3]> =
        Vec::with_capacity((radial_segments + 1) * 2 + (radial_segments * 2 + radial_segments) * 2);

    // Torso vertices: two rows (y = 0, y = heightSegments = 1).
    for y in 0..=1usize {
        let v = y as f64;
        let radius = v * (radius_bottom - radius_top) + radius_top;
        for x in 0..=radial_segments {
            let u = x as f64 / radial_segments as f64;
            let theta = u * theta_length;
            let sin_theta = theta.sin();
            let cos_theta = theta.cos();
            let vx = radius * sin_theta;
            let vy = -v * height + half_height;
            let vz = radius * cos_theta;
            vertices.push([vx as f32, vy as f32, vz as f32]);
        }
    }

    let torso_row = |y: usize, x: usize| y * (radial_segments + 1) + x;
    for x in 0..radial_segments {
        let a = torso_row(0, x);
        let b = torso_row(1, x);
        let c = torso_row(1, x + 1);
        let d = torso_row(0, x + 1);
        if radius_top > 0.0 {
            emit_triangle(out, &vertices, m, a, b, d);
        }
        if radius_bottom > 0.0 {
            emit_triangle(out, &vertices, m, b, c, d);
        }
    }

    let generate_cap = |out: &mut Vec<Triangle>,
                        vertices: &mut Vec<[f32; 3]>,
                        radius: f64,
                        sign: f64,
                        top: bool| {
        let center_start = vertices.len();
        for _ in 1..=radial_segments {
            vertices.push([0.0f32, (half_height * sign) as f32, 0.0f32]);
        }
        let center_end = vertices.len();
        for x in 0..=radial_segments {
            let u = x as f64 / radial_segments as f64;
            let theta = u * theta_length;
            let cos_theta = theta.cos();
            let sin_theta = theta.sin();
            let vx = radius * sin_theta;
            let vy = half_height * sign;
            let vz = radius * cos_theta;
            vertices.push([vx as f32, vy as f32, vz as f32]);
        }
        for x in 0..radial_segments {
            let c = center_start + x;
            let i = center_end + x;
            if top {
                emit_triangle(out, vertices, m, i, i + 1, c);
            } else {
                emit_triangle(out, vertices, m, i + 1, i, c);
            }
        }
    };

    if radius_top > 0.0 {
        generate_cap(out, &mut vertices, radius_top, 1.0, true);
    }
    if radius_bottom > 0.0 {
        generate_cap(out, &mut vertices, radius_bottom, -1.0, false);
    }
}

fn expand_sphere(
    out: &mut Vec<Triangle>,
    radius: f64,
    width_segments: usize,
    height_segments: usize,
    m: &[f64; 16],
) {
    // Mirrors THREE.SphereGeometry with phiStart = 0, phiLength = 2*PI,
    // thetaStart = 0, thetaLength = PI.
    let phi_length = std::f64::consts::PI * 2.0;
    let theta_length = std::f64::consts::PI;
    let theta_end = theta_length.min(std::f64::consts::PI);
    let mut vertices: Vec<[f32; 3]> =
        Vec::with_capacity((width_segments + 1) * (height_segments + 1));

    for iy in 0..=height_segments {
        let v = iy as f64 / height_segments as f64;
        for ix in 0..=width_segments {
            let u = ix as f64 / width_segments as f64;
            let phi = u * phi_length;
            let theta = v * theta_length;
            let sin_theta = theta.sin();
            let cos_theta = theta.cos();
            let cos_phi = phi.cos();
            let sin_phi = phi.sin();
            let vx = -radius * cos_phi * sin_theta;
            let vy = radius * cos_theta;
            let vz = radius * sin_phi * sin_theta;
            vertices.push([vx as f32, vy as f32, vz as f32]);
        }
    }

    let grid = |iy: usize, ix: usize| iy * (width_segments + 1) + ix;
    for iy in 0..height_segments {
        for ix in 0..width_segments {
            let a = grid(iy, ix + 1);
            let b = grid(iy, ix);
            let c = grid(iy + 1, ix);
            let d = grid(iy + 1, ix + 1);
            if iy != 0 {
                emit_triangle(out, &vertices, m, a, b, d);
            }
            if iy != height_segments - 1 || theta_end < std::f64::consts::PI {
                emit_triangle(out, &vertices, m, b, c, d);
            }
        }
    }
}

enum PrimitiveKind {
    Cylinder {
        radius_top: f64,
        radius_bottom: f64,
        height: f64,
        radial_segments: usize,
    },
    Sphere {
        radius: f64,
        width_segments: usize,
        height_segments: usize,
    },
}

struct ParsedPrimitive {
    kind: PrimitiveKind,
    matrix: [f64; 16],
}

struct TrigTable {
    sin_cos_two_pi: Vec<Vec<(f64, f64)>>,
    sin_cos_pi: Vec<Vec<(f64, f64)>>,
}

impl TrigTable {
    fn build(primitives: &[ParsedPrimitive]) -> Self {
        let mut need_two_pi = [false; MAX_SEGMENTS as usize + 1];
        let mut need_pi = [false; MAX_SEGMENTS as usize + 1];
        for p in primitives {
            match p.kind {
                PrimitiveKind::Cylinder {
                    radial_segments, ..
                } => {
                    need_two_pi[radial_segments] = true;
                }
                PrimitiveKind::Sphere {
                    width_segments,
                    height_segments,
                    ..
                } => {
                    need_two_pi[width_segments] = true;
                    need_pi[height_segments] = true;
                }
            }
        }
        let mut sin_cos_two_pi = vec![Vec::new(); MAX_SEGMENTS as usize + 1];
        for (n, &needed) in need_two_pi.iter().enumerate() {
            if !needed || n == 0 {
                continue;
            }
            let two_pi = std::f64::consts::PI * 2.0;
            sin_cos_two_pi[n] = (0..=n)
                .map(|i| {
                    let theta = (i as f64 / n as f64) * two_pi;
                    (theta.sin(), theta.cos())
                })
                .collect();
        }
        let mut sin_cos_pi = vec![Vec::new(); MAX_SEGMENTS as usize + 1];
        for (n, &needed) in need_pi.iter().enumerate() {
            if !needed || n == 0 {
                continue;
            }
            let pi = std::f64::consts::PI;
            sin_cos_pi[n] = (0..=n)
                .map(|i| {
                    let theta = (i as f64 / n as f64) * pi;
                    (theta.sin(), theta.cos())
                })
                .collect();
        }
        Self {
            sin_cos_two_pi,
            sin_cos_pi,
        }
    }
}

fn parse_support_primitives(bytes: &[u8]) -> Result<Vec<ParsedPrimitive>, String> {
    if !bytes.len().is_multiple_of(SUPPORT_PRIMITIVE_RECORD_BYTES) {
        return Err(format!(
            "{MAGIC}: {} bytes is not a whole number of {SUPPORT_PRIMITIVE_RECORD_BYTES}-byte primitive records",
            bytes.len()
        ));
    }
    let count = bytes.len() / SUPPORT_PRIMITIVE_RECORD_BYTES;
    if count == 0 {
        return Ok(Vec::new());
    }
    let mut parsed = Vec::with_capacity(count);

    for index in 0..count {
        let base = index * SUPPORT_PRIMITIVE_RECORD_BYTES;
        let kind = read_u32(bytes, base);
        let seg_a = read_u32(bytes, base + 4);
        let seg_b = read_u32(bytes, base + 8);
        let p0 = read_f64(bytes, base + 16);
        let p1 = read_f64(bytes, base + 24);
        let p2 = read_f64(bytes, base + 32);
        let mut matrix = [0.0f64; 16];
        for (i, slot) in matrix.iter_mut().enumerate() {
            *slot = read_f64(bytes, base + 40 + i * 8);
        }
        if matrix.iter().any(|value| !value.is_finite()) {
            return Err(format!(
                "{MAGIC}: primitive {index} has a non-finite matrix"
            ));
        }
        if !p0.is_finite() || !p1.is_finite() || !p2.is_finite() {
            return Err(format!(
                "{MAGIC}: primitive {index} has non-finite parameters"
            ));
        }
        let kind = match kind {
            KIND_CYLINDER => {
                if seg_b != 1 {
                    return Err(format!(
                        "{MAGIC}: cylinder primitive {index} has unsupported heightSegments {seg_b}"
                    ));
                }
                if !(1..=MAX_SEGMENTS).contains(&seg_a) {
                    return Err(format!(
                        "{MAGIC}: cylinder primitive {index} has unsupported radialSegments {seg_a}"
                    ));
                }
                if p0 < 0.0 || p1 < 0.0 || p2 < 0.0 {
                    return Err(format!(
                        "{MAGIC}: cylinder primitive {index} has negative dimensions"
                    ));
                }
                PrimitiveKind::Cylinder {
                    radius_top: p0,
                    radius_bottom: p1,
                    height: p2,
                    radial_segments: seg_a as usize,
                }
            }
            KIND_SPHERE => {
                if !(3..=MAX_SEGMENTS).contains(&seg_a) || !(2..=MAX_SEGMENTS).contains(&seg_b) {
                    return Err(format!(
                        "{MAGIC}: sphere primitive {index} has unsupported segments {seg_a}x{seg_b}"
                    ));
                }
                if p0 < 0.0 {
                    return Err(format!(
                        "{MAGIC}: sphere primitive {index} has negative radius"
                    ));
                }
                PrimitiveKind::Sphere {
                    radius: p0,
                    width_segments: seg_a as usize,
                    height_segments: seg_b as usize,
                }
            }
            _ => {
                return Err(format!(
                    "{MAGIC}: primitive {index} has unsupported kind {kind}"
                ));
            }
        };
        parsed.push(ParsedPrimitive { kind, matrix });
    }

    Ok(parsed)
}

#[inline]
#[allow(clippy::too_many_arguments)]
fn slice_tri_to_segment(
    a: [f32; 3],
    b: [f32; 3],
    c: [f32; 3],
    z_slice: f64,
    origin_x: f64,
    origin_y: f64,
    inv_px: f64,
    out: &mut Vec<RasterSegment2d>,
) {
    let az = a[2] as f64;
    let bz = b[2] as f64;
    let cz = c[2] as f64;
    let tri_min_z = az.min(bz).min(cz);
    let tri_max_z = az.max(bz).max(cz);
    if z_slice < tri_min_z || z_slice >= tri_max_z {
        return;
    }

    let mut pts = [(0.0f32, 0.0f32); 3];
    let mut count = 0usize;

    let mut push_edge = |p1: [f32; 3], p1z: f64, p2: [f32; 3], p2z: f64| {
        let dz1 = p1z - z_slice;
        let dz2 = p2z - z_slice;
        if !((dz1 <= 0.0 && dz2 > 0.0) || (dz2 <= 0.0 && dz1 > 0.0)) {
            return;
        }
        let denom = p2z - p1z;
        if denom.abs() < 1e-12 {
            return;
        }
        let t = (z_slice - p1z) / denom;
        let p1x = p1[0] as f64;
        let p1y = p1[1] as f64;
        let wx = p1x + t * (p2[0] as f64 - p1x);
        let wy = p1y + t * (p2[1] as f64 - p1y);
        let gx = ((wx - origin_x) * inv_px) as f32;
        let gy = ((-wy - origin_y) * inv_px) as f32;
        let eps = 1e-5f32;
        for pt in pts.iter().take(count) {
            if (gx - pt.0).abs() <= eps && (gy - pt.1).abs() <= eps {
                return;
            }
        }
        if count < 3 {
            pts[count] = (gx, gy);
            count += 1;
        }
    };

    push_edge(a, az, b, bz);
    push_edge(b, bz, c, cz);
    push_edge(c, cz, a, az);

    if count < 2 {
        return;
    }
    let dy = pts[1].1 - pts[0].1;
    if dy.abs() < 1e-8 {
        return;
    }

    let nx_f32 = (b[1] - a[1]) * (c[2] - a[2]) - (b[2] - a[2]) * (c[1] - a[1]);
    let wind = if nx_f32 != 0.0 {
        if nx_f32 > 0.0 {
            -1
        } else {
            1
        }
    } else {
        let nx = (b[1] as f64 - a[1] as f64) * (c[2] as f64 - a[2] as f64)
            - (b[2] as f64 - a[2] as f64) * (c[1] as f64 - a[1] as f64);
        if nx == 0.0 {
            return;
        }
        if nx > 0.0 {
            -1
        } else {
            1
        }
    };

    out.push(RasterSegment2d {
        x1: pts[0].0,
        y1: pts[0].1,
        dx_dy: (pts[1].0 - pts[0].0) / dy,
        y_min: pts[0].1.min(pts[1].1),
        y_max: pts[0].1.max(pts[1].1),
        wind,
    });
}

enum PreparedGeom {
    Cylinder {
        verts: Vec<[f32; 3]>,
        radial_segments: usize,
        has_top: bool,
        has_bot: bool,
        top_min_z: f64,
        top_max_z: f64,
        bot_min_z: f64,
        bot_max_z: f64,
        tc: [f32; 3],
        tcz: f64,
        bc: [f32; 3],
        bcz: f64,
    },
    Sphere {
        verts: Vec<[f32; 3]>,
        row_z: Vec<(f64, f64)>,
        width_segments: usize,
        height_segments: usize,
    },
}

struct PreparedPrimitive {
    z_min: f64,
    z_max: f64,
    geom: PreparedGeom,
}

fn prepare_primitive(prim: &ParsedPrimitive, trig: &TrigTable) -> PreparedPrimitive {
    match prim.kind {
        PrimitiveKind::Cylinder {
            radius_top,
            radius_bottom,
            height,
            radial_segments,
        } => {
            let ring_trig = &trig.sin_cos_two_pi[radial_segments];
            let count = radial_segments + 1;
            let mut verts = vec![[0.0f32; 3]; count * 2];
            let (top_buf, bot_buf) = verts.split_at_mut(count);
            let half_height = height / 2.0;
            let vy_top = half_height as f32;
            let vy_bot = (-half_height) as f32;
            let mut top_min_z = f64::INFINITY;
            let mut top_max_z = f64::NEG_INFINITY;
            let mut bot_min_z = f64::INFINITY;
            let mut bot_max_z = f64::NEG_INFINITY;
            for (x, &(sin_theta, cos_theta)) in ring_trig.iter().enumerate().take(count) {
                let pt = transform_vertex(
                    &[
                        (radius_top * sin_theta) as f32,
                        vy_top,
                        (radius_top * cos_theta) as f32,
                    ],
                    &prim.matrix,
                );
                let zt = pt[2] as f64;
                top_min_z = top_min_z.min(zt);
                top_max_z = top_max_z.max(zt);
                top_buf[x] = pt;

                let pb = transform_vertex(
                    &[
                        (radius_bottom * sin_theta) as f32,
                        vy_bot,
                        (radius_bottom * cos_theta) as f32,
                    ],
                    &prim.matrix,
                );
                let zb = pb[2] as f64;
                bot_min_z = bot_min_z.min(zb);
                bot_max_z = bot_max_z.max(zb);
                bot_buf[x] = pb;
            }
            let tc = transform_vertex(&[0.0, vy_top, 0.0], &prim.matrix);
            let bc = transform_vertex(&[0.0, vy_bot, 0.0], &prim.matrix);
            let tcz = tc[2] as f64;
            let bcz = bc[2] as f64;
            let mut z_min = top_min_z.min(bot_min_z);
            let mut z_max = top_max_z.max(bot_max_z);
            if radius_top > 0.0 {
                z_min = z_min.min(tcz);
                z_max = z_max.max(tcz);
            }
            if radius_bottom > 0.0 {
                z_min = z_min.min(bcz);
                z_max = z_max.max(bcz);
            }
            PreparedPrimitive {
                z_min,
                z_max,
                geom: PreparedGeom::Cylinder {
                    verts,
                    radial_segments,
                    has_top: radius_top > 0.0,
                    has_bot: radius_bottom > 0.0,
                    top_min_z,
                    top_max_z,
                    bot_min_z,
                    bot_max_z,
                    tc,
                    tcz,
                    bc,
                    bcz,
                },
            }
        }
        PrimitiveKind::Sphere {
            radius,
            width_segments,
            height_segments,
        } => {
            let phi_trig = &trig.sin_cos_two_pi[width_segments];
            let theta_trig = &trig.sin_cos_pi[height_segments];
            let stride = width_segments + 1;
            let mut verts = Vec::with_capacity((height_segments + 1) * stride);
            let mut row_z = Vec::with_capacity(height_segments + 1);
            let mut z_min = f64::INFINITY;
            let mut z_max = f64::NEG_INFINITY;
            for &(sin_theta, cos_theta) in theta_trig.iter().take(height_segments + 1) {
                let vy = (radius * cos_theta) as f32;
                let mut rmin = f64::INFINITY;
                let mut rmax = f64::NEG_INFINITY;
                for &(sin_phi, cos_phi) in phi_trig.iter().take(stride) {
                    let vx = (-radius * cos_phi * sin_theta) as f32;
                    let vz = (radius * sin_phi * sin_theta) as f32;
                    let p = transform_vertex(&[vx, vy, vz], &prim.matrix);
                    let pz = p[2] as f64;
                    rmin = rmin.min(pz);
                    rmax = rmax.max(pz);
                    verts.push(p);
                }
                z_min = z_min.min(rmin);
                z_max = z_max.max(rmax);
                row_z.push((rmin, rmax));
            }
            PreparedPrimitive {
                z_min,
                z_max,
                geom: PreparedGeom::Sphere {
                    verts,
                    row_z,
                    width_segments,
                    height_segments,
                },
            }
        }
    }
}

fn slice_prepared_primitive(
    prepared: &PreparedPrimitive,
    z_slice: f64,
    origin_x: f64,
    origin_y: f64,
    inv_px: f64,
    out: &mut Vec<RasterSegment2d>,
) {
    match &prepared.geom {
        PreparedGeom::Cylinder {
            verts,
            radial_segments,
            has_top,
            has_bot,
            top_min_z,
            top_max_z,
            bot_min_z,
            bot_max_z,
            tc,
            tcz,
            bc,
            bcz,
        } => {
            let count = *radial_segments + 1;
            let top_buf = &verts[..count];
            let bot_buf = &verts[count..count * 2];
            if z_slice >= top_min_z.min(*bot_min_z) && z_slice < top_max_z.max(*bot_max_z) {
                for x in 0..*radial_segments {
                    let a = top_buf[x];
                    let b = bot_buf[x];
                    let c = bot_buf[x + 1];
                    let d = top_buf[x + 1];
                    if *has_top {
                        slice_tri_to_segment(a, b, d, z_slice, origin_x, origin_y, inv_px, out);
                    }
                    if *has_bot {
                        slice_tri_to_segment(b, c, d, z_slice, origin_x, origin_y, inv_px, out);
                    }
                }
            }
            if *has_top && z_slice >= top_min_z.min(*tcz) && z_slice < top_max_z.max(*tcz) {
                for x in 0..*radial_segments {
                    slice_tri_to_segment(
                        top_buf[x],
                        top_buf[x + 1],
                        *tc,
                        z_slice,
                        origin_x,
                        origin_y,
                        inv_px,
                        out,
                    );
                }
            }
            if *has_bot && z_slice >= bot_min_z.min(*bcz) && z_slice < bot_max_z.max(*bcz) {
                for x in 0..*radial_segments {
                    slice_tri_to_segment(
                        bot_buf[x + 1],
                        bot_buf[x],
                        *bc,
                        z_slice,
                        origin_x,
                        origin_y,
                        inv_px,
                        out,
                    );
                }
            }
        }
        PreparedGeom::Sphere {
            verts,
            row_z,
            width_segments,
            height_segments,
        } => {
            let stride = *width_segments + 1;
            for iy in 0..*height_segments {
                let (prev_min_z, prev_max_z) = row_z[iy];
                let (cur_min_z, cur_max_z) = row_z[iy + 1];
                if z_slice < prev_min_z.min(cur_min_z) || z_slice >= prev_max_z.max(cur_max_z) {
                    continue;
                }
                let prev_row = &verts[iy * stride..(iy + 1) * stride];
                let cur_row = &verts[(iy + 1) * stride..(iy + 2) * stride];
                for ix in 0..*width_segments {
                    let a = prev_row[ix + 1];
                    let b = prev_row[ix];
                    let c = cur_row[ix];
                    let d = cur_row[ix + 1];
                    if iy != 0 {
                        slice_tri_to_segment(a, b, d, z_slice, origin_x, origin_y, inv_px, out);
                    }
                    if iy != *height_segments - 1 {
                        slice_tri_to_segment(b, c, d, z_slice, origin_x, origin_y, inv_px, out);
                    }
                }
            }
        }
    }
}

/// Expand a compact support-primitive payload into the triangle list the
/// existing soup parser produces for the equivalent Three.js export meshes.
pub fn expand_support_primitives(bytes: &[u8]) -> Result<Vec<Triangle>, String> {
    let parsed = parse_support_primitives(bytes)?;
    if parsed.is_empty() {
        return Ok(Vec::new());
    }
    let mut triangles: Vec<Triangle> = Vec::with_capacity(parsed.len() * 96);
    for item in &parsed {
        match item.kind {
            PrimitiveKind::Cylinder {
                radius_top,
                radius_bottom,
                height,
                radial_segments,
            } => expand_cylinder(
                &mut triangles,
                radius_top,
                radius_bottom,
                height,
                radial_segments,
                &item.matrix,
            ),
            PrimitiveKind::Sphere {
                radius,
                width_segments,
                height_segments,
            } => expand_sphere(
                &mut triangles,
                radius,
                width_segments,
                height_segments,
                &item.matrix,
            ),
        }
    }
    Ok(triangles)
}

/// Directly rasterize compact support primitives into per-layer island-scan RLE
/// masks without materializing an intermediate `Vec<Triangle>` soup.
///
/// Produces bit-identical masks to `expand_support_primitives` followed by
/// `rasterize_island_scan_masks`.
pub fn rasterize_support_primitives_for_island_scan(
    bytes: &[u8],
    job: &IslandScanJob,
    bbox_min_z: f64,
    bbox_max_z: f64,
) -> Result<Vec<RleMask>, String> {
    let primitives = parse_support_primitives(bytes)?;
    let num_layers = job.num_layers as usize;
    let w = job.grid.width;
    let h = job.grid.height;
    if num_layers == 0 || w <= 0 || h <= 0 || primitives.is_empty() {
        return Ok((0..num_layers).map(|_| RleMask::empty(w, h)).collect());
    }

    const EPS: f64 = 1e-6;
    const Z_TOL: f64 = 3.0e-5;
    let trig = TrigTable::build(&primitives);
    // Precompute transformed vertices once per primitive rather than re-running
    // matrix transforms on every intersected layer.
    let prepared: Vec<PreparedPrimitive> = primitives
        .par_iter()
        .map(|prim| prepare_primitive(prim, &trig))
        .collect();
    let z_range = bbox_max_z - bbox_min_z;
    let mut z_buckets: Vec<Vec<u32>> = vec![Vec::new(); num_layers];
    for (pi, prim) in prepared.iter().enumerate() {
        if prim.z_max + Z_TOL < bbox_min_z || prim.z_min - Z_TOL > bbox_max_z {
            continue;
        }
        let b_start = if prim.z_min.is_finite() && z_range > EPS {
            (((prim.z_min - Z_TOL - bbox_min_z) / z_range) * (num_layers as f64 - 1.0))
                .floor()
                .max(0.0) as usize
        } else {
            0
        };
        let b_end = if prim.z_max.is_finite() && z_range > EPS {
            (((prim.z_max + Z_TOL - bbox_min_z) / z_range) * (num_layers as f64 - 1.0))
                .ceil()
                .min(num_layers as f64 - 1.0) as usize
        } else {
            num_layers - 1
        };
        for bucket in z_buckets.iter_mut().take(b_end + 1).skip(b_start) {
            bucket.push(pi as u32);
        }
    }

    let inv_px = 1.0 / job.px_mm;
    let masks: Vec<RleMask> = (0..num_layers)
        .into_par_iter()
        .map_init(Vec::<RasterSegment2d>::new, |segments, l| {
            let bucket = &z_buckets[l];
            if bucket.is_empty() {
                return RleMask::empty(w, h);
            }
            let z = bbox_min_z + (l as f64 + 1.0) * job.layer_height_mm + 1e-6;
            let z_slice = z + 1e-5;
            segments.clear();
            for &pi in bucket {
                let prim = &prepared[pi as usize];
                if z_slice < prim.z_min || z_slice >= prim.z_max {
                    continue;
                }
                slice_prepared_primitive(
                    prim,
                    z_slice,
                    job.grid.origin_x,
                    job.grid.origin_z,
                    inv_px,
                    segments,
                );
            }
            let mut mask = RleMask::empty(w, h);
            if !segments.is_empty() {
                rasterize_segments_nonzero_spans(segments, w as usize, h as usize, |row, spans| {
                    let row_runs = &mut mask.rows[row];
                    row_runs.reserve(spans.len());
                    for &(start, end) in spans {
                        row_runs.push(RleRun {
                            start: start as i32,
                            length: (end - start + 1) as i32,
                        });
                    }
                });
            }
            mask
        })
        .collect();

    Ok(masks)
}

/// Sparse per-layer RLE rows sorted by ascending row index `y`.
pub type SparseLayerMask = Vec<(i32, Vec<RleRun>)>;

/// Conservative world-space AABB `[min_x, max_x, min_y, max_y, min_z, max_z]`
/// computed directly from primitive parameters without trig or vertex expansion.
fn primitive_world_aabb(prim: &ParsedPrimitive) -> [f64; 6] {
    let m = &prim.matrix;
    if m[3].abs() > 1e-12 || m[7].abs() > 1e-12 || m[11].abs() > 1e-12 || (m[15] - 1.0).abs() > 1e-9
    {
        return [
            f64::NEG_INFINITY,
            f64::INFINITY,
            f64::NEG_INFINITY,
            f64::INFINITY,
            f64::NEG_INFINITY,
            f64::INFINITY,
        ];
    }
    let (rx, ry, rz) = match prim.kind {
        PrimitiveKind::Cylinder {
            radius_top,
            radius_bottom,
            height,
            ..
        } => {
            let r = radius_top.max(radius_bottom);
            (r, height * 0.5, r)
        }
        PrimitiveKind::Sphere { radius, .. } => (radius, radius, radius),
    };
    const MARGIN: f64 = 1e-3;
    let ex = m[0].abs() * rx + m[4].abs() * ry + m[8].abs() * rz + MARGIN;
    let ey = m[1].abs() * rx + m[5].abs() * ry + m[9].abs() * rz + MARGIN;
    let ez = m[2].abs() * rx + m[6].abs() * ry + m[10].abs() * rz + MARGIN;
    [
        m[12] - ex,
        m[12] + ex,
        m[13] - ey,
        m[13] + ey,
        m[14] - ez,
        m[14] + ez,
    ]
}

/// Rasterize only the support primitives whose 3D AABB overlaps at least one
/// requested `(layer, [min_x, max_x, min_y, max_y])` ROI.
///
/// `layer_rois` must be sorted by ascending `layer` index with unique layers.
/// Returns sparse rows for each requested layer in the same order as `layer_rois`.
pub fn rasterize_support_primitives_for_layer_rois(
    bytes: &[u8],
    job: &IslandScanJob,
    bbox_min_z: f64,
    layer_rois: &[(usize, Vec<[f64; 4]>)],
) -> Result<Vec<(usize, SparseLayerMask)>, String> {
    let primitives = parse_support_primitives(bytes)?;
    let w = job.grid.width;
    let h = job.grid.height;
    if layer_rois.is_empty() || w <= 0 || h <= 0 || primitives.is_empty() {
        return Ok(layer_rois.iter().map(|&(l, _)| (l, Vec::new())).collect());
    }

    const Z_TOL: f64 = 3.0e-5;
    let layer_zs: Vec<f64> = layer_rois
        .iter()
        .map(|&(l, _)| bbox_min_z + (l as f64 + 1.0) * job.layer_height_mm + 1e-6 + 1e-5)
        .collect();
    let layer_union_xy: Vec<[f64; 4]> = layer_rois
        .iter()
        .map(|(_, rois)| {
            let mut u = [
                f64::INFINITY,
                f64::NEG_INFINITY,
                f64::INFINITY,
                f64::NEG_INFINITY,
            ];
            for r in rois {
                u[0] = u[0].min(r[0]);
                u[1] = u[1].max(r[1]);
                u[2] = u[2].min(r[2]);
                u[3] = u[3].max(r[3]);
            }
            u
        })
        .collect();
    let global_min_z = layer_zs[0];
    let global_max_z = *layer_zs.last().unwrap();

    // Cull primitives by AABB against the requested layer Zs and XY ROIs before
    // paying for any trig or vertex matrix transforms.
    let mut layer_buckets: Vec<Vec<u32>> = vec![Vec::new(); layer_rois.len()];
    let mut active_prim_indices: Vec<usize> = Vec::new();
    for (pi, prim) in primitives.iter().enumerate() {
        let aabb = primitive_world_aabb(prim);
        if aabb[5] + Z_TOL < global_min_z || aabb[4] - Z_TOL > global_max_z {
            continue;
        }
        let lo = layer_zs.partition_point(|&z| z < aabb[4] - Z_TOL);
        let hi = layer_zs.partition_point(|&z| z <= aabb[5] + Z_TOL);
        if lo >= hi {
            continue;
        }
        let mut active_id: Option<u32> = None;
        for li in lo..hi {
            let u = &layer_union_xy[li];
            if aabb[1] < u[0] || aabb[0] > u[1] || aabb[3] < u[2] || aabb[2] > u[3] {
                continue;
            }
            let hits_roi = layer_rois[li]
                .1
                .iter()
                .any(|r| !(aabb[1] < r[0] || aabb[0] > r[1] || aabb[3] < r[2] || aabb[2] > r[3]));
            if !hits_roi {
                continue;
            }
            let id = *active_id.get_or_insert_with(|| {
                let next = active_prim_indices.len() as u32;
                active_prim_indices.push(pi);
                next
            });
            layer_buckets[li].push(id);
        }
    }

    if active_prim_indices.is_empty() {
        return Ok(layer_rois.iter().map(|&(l, _)| (l, Vec::new())).collect());
    }

    let active_prims: Vec<&ParsedPrimitive> = active_prim_indices
        .iter()
        .map(|&pi| &primitives[pi])
        .collect();
    let trig = {
        let mut need_two_pi = [false; MAX_SEGMENTS as usize + 1];
        let mut need_pi = [false; MAX_SEGMENTS as usize + 1];
        for p in &active_prims {
            match p.kind {
                PrimitiveKind::Cylinder {
                    radial_segments, ..
                } => need_two_pi[radial_segments] = true,
                PrimitiveKind::Sphere {
                    width_segments,
                    height_segments,
                    ..
                } => {
                    need_two_pi[width_segments] = true;
                    need_pi[height_segments] = true;
                }
            }
        }
        let mut sin_cos_two_pi = vec![Vec::new(); MAX_SEGMENTS as usize + 1];
        for (n, &needed) in need_two_pi.iter().enumerate() {
            if !needed || n == 0 {
                continue;
            }
            let two_pi = std::f64::consts::PI * 2.0;
            sin_cos_two_pi[n] = (0..=n)
                .map(|i| {
                    let theta = (i as f64 / n as f64) * two_pi;
                    (theta.sin(), theta.cos())
                })
                .collect();
        }
        let mut sin_cos_pi = vec![Vec::new(); MAX_SEGMENTS as usize + 1];
        for (n, &needed) in need_pi.iter().enumerate() {
            if !needed || n == 0 {
                continue;
            }
            let pi = std::f64::consts::PI;
            sin_cos_pi[n] = (0..=n)
                .map(|i| {
                    let theta = (i as f64 / n as f64) * pi;
                    (theta.sin(), theta.cos())
                })
                .collect();
        }
        TrigTable {
            sin_cos_two_pi,
            sin_cos_pi,
        }
    };
    let prepared: Vec<PreparedPrimitive> = active_prims
        .par_iter()
        .map(|prim| prepare_primitive(prim, &trig))
        .collect();

    let inv_px = 1.0 / job.px_mm;
    let out: Vec<(usize, SparseLayerMask)> = (0..layer_rois.len())
        .into_par_iter()
        .map_init(Vec::<RasterSegment2d>::new, |segments, li| {
            let l = layer_rois[li].0;
            let bucket = &layer_buckets[li];
            if bucket.is_empty() {
                return (l, Vec::new());
            }
            let z_slice = layer_zs[li];
            segments.clear();
            for &aid in bucket {
                let prim = &prepared[aid as usize];
                if z_slice < prim.z_min || z_slice >= prim.z_max {
                    continue;
                }
                slice_prepared_primitive(
                    prim,
                    z_slice,
                    job.grid.origin_x,
                    job.grid.origin_z,
                    inv_px,
                    segments,
                );
            }
            let mut sparse: SparseLayerMask = Vec::new();
            if !segments.is_empty() {
                rasterize_segments_nonzero_spans(segments, w as usize, h as usize, |row, spans| {
                    let mut row_runs = Vec::with_capacity(spans.len());
                    for &(start, end) in spans {
                        row_runs.push(RleRun {
                            start: start as i32,
                            length: (end - start + 1) as i32,
                        });
                    }
                    sparse.push((row as i32, row_runs));
                });
            }
            (l, sparse)
        })
        .collect();

    Ok(out)
}

/// Rasterize all support primitives intersecting only the requested sorted layer
/// indices into full `RleMask`s (used by the rare lateral-bridge exact fallback).
pub fn rasterize_support_primitives_for_layers(
    bytes: &[u8],
    job: &IslandScanJob,
    bbox_min_z: f64,
    layers: &[usize],
) -> Result<Vec<(usize, RleMask)>, String> {
    let primitives = parse_support_primitives(bytes)?;
    let w = job.grid.width;
    let h = job.grid.height;
    if layers.is_empty() || w <= 0 || h <= 0 || primitives.is_empty() {
        return Ok(layers.iter().map(|&l| (l, RleMask::empty(w, h))).collect());
    }

    const Z_TOL: f64 = 3.0e-5;
    let layer_zs: Vec<f64> = layers
        .iter()
        .map(|&l| bbox_min_z + (l as f64 + 1.0) * job.layer_height_mm + 1e-6 + 1e-5)
        .collect();
    let global_min_z = layer_zs[0];
    let global_max_z = *layer_zs.last().unwrap();

    let mut layer_buckets: Vec<Vec<u32>> = vec![Vec::new(); layers.len()];
    let mut active_prim_indices: Vec<usize> = Vec::new();
    for (pi, prim) in primitives.iter().enumerate() {
        let aabb = primitive_world_aabb(prim);
        if aabb[5] + Z_TOL < global_min_z || aabb[4] - Z_TOL > global_max_z {
            continue;
        }
        let lo = layer_zs.partition_point(|&z| z < aabb[4] - Z_TOL);
        let hi = layer_zs.partition_point(|&z| z <= aabb[5] + Z_TOL);
        if lo >= hi {
            continue;
        }
        let aid = active_prim_indices.len() as u32;
        active_prim_indices.push(pi);
        for bucket in layer_buckets.iter_mut().take(hi).skip(lo) {
            bucket.push(aid);
        }
    }

    if active_prim_indices.is_empty() {
        return Ok(layers.iter().map(|&l| (l, RleMask::empty(w, h))).collect());
    }

    let active_prims: Vec<&ParsedPrimitive> = active_prim_indices
        .iter()
        .map(|&pi| &primitives[pi])
        .collect();
    let trig = TrigTable::build(&primitives);
    let prepared: Vec<PreparedPrimitive> = active_prims
        .par_iter()
        .map(|prim| prepare_primitive(prim, &trig))
        .collect();

    let inv_px = 1.0 / job.px_mm;
    let out: Vec<(usize, RleMask)> = (0..layers.len())
        .into_par_iter()
        .map_init(Vec::<RasterSegment2d>::new, |segments, li| {
            let l = layers[li];
            let bucket = &layer_buckets[li];
            if bucket.is_empty() {
                return (l, RleMask::empty(w, h));
            }
            let z_slice = layer_zs[li];
            segments.clear();
            for &aid in bucket {
                let prim = &prepared[aid as usize];
                if z_slice < prim.z_min || z_slice >= prim.z_max {
                    continue;
                }
                slice_prepared_primitive(
                    prim,
                    z_slice,
                    job.grid.origin_x,
                    job.grid.origin_z,
                    inv_px,
                    segments,
                );
            }
            let mut mask = RleMask::empty(w, h);
            if !segments.is_empty() {
                rasterize_segments_nonzero_spans(segments, w as usize, h as usize, |row, spans| {
                    let row_runs = &mut mask.rows[row];
                    row_runs.reserve(spans.len());
                    for &(start, end) in spans {
                        row_runs.push(RleRun {
                            start: start as i32,
                            length: (end - start + 1) as i32,
                        });
                    }
                });
            }
            (l, mask)
        })
        .collect();

    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    // Generated by Three.js r181 from the exact export-builder recipe:
    // cylinders (8 and 16 radial segments) and spheres (8x6 and 10x6), each
    // posed with a non-trivial world matrix. The expected soup is produced by
    // reading the indexed BufferGeometry through Matrix4.applyMatrix4, i.e.
    // the same data the soup verification path uploads.
    const FIXTURE_HEX: &str = concat!(
        "010000000800000001000000000000009a9999999999d93f9a9999999999e13f0000000000000840ba4a1abec975ed3fb9c11447a4cdd3bf4e7fc416",
        "8b7acebf0000000000000000b9c11447a4cdd33f00ad1bb48567ca3f96229f6a76b4ed3f00000000000000004e7fc4168b7acebf96229f6a76b4edbf",
        "0c41d95d2f48d23f0000000000000000333333333333f33f666666666666e6bf0000000000000440000000000000f03f020000000800000006000000",
        "00000000666666666666d63f00000000000000000000000000000000000000000000f03f000000000000000000000000000000000000000000000000",
        "0000000000000000000000000000f03f0000000000000000000000000000000000000000000000000000000000000000000000000000f03f00000000",
        "000000009a9999999999d9bf9a9999999999f13fcdcccccccccc1040000000000000f03f01000000100000000100000000000000333333333333c33f",
        "9a9999999999d93f0000000000000040000000000000f03f000000000000000000000000000000000000000000000000000000000000000000000000",
        "0000b03cfeffffffffffef3f00000000000000000000000000000000feffffffffffefbf000000000000b03c00000000000000009a9999999999b93f",
        "9a9999999999c93f0000000000001440000000000000f03f01000000100000000100000000000000333333333333d33f333333333333d33f9a999999",
        "9999d93f000000000000b03cfeffffffffffefbf00000000000000000000000000000000feffffffffffef3f000000000000b03c0000000000000000",
        "000000000000000000000000000000000000000000000000000000000000f03f0000000000000000000000000000f03f000000000000f03f00000000",
        "00000840000000000000f03f020000000a00000006000000000000009a9999999999c93f00000000000000000000000000000000000000000000f03f",
        "0000000000000000000000000000000000000000000000000000000000000000000000000000f03f0000000000000000000000000000000000000000",
        "000000000000000000000000000000000000f03f000000000000000000000000000000000000000000000000000000000000f03f000000000000f03f",
    );

    fn decode_hex(hex: &str) -> Vec<u8> {
        let mut out = Vec::with_capacity(hex.len() / 2);
        let bytes = hex.as_bytes();
        let nibble = |b: u8| -> u8 {
            match b {
                b'0'..=b'9' => b - b'0',
                b'a'..=b'f' => b - b'a' + 10,
                other => panic!("bad hex digit {other}"),
            }
        };
        for pair in bytes.chunks_exact(2) {
            out.push((nibble(pair[0]) << 4) | nibble(pair[1]));
        }
        out
    }

    fn flat_soup(triangles: &[Triangle]) -> Vec<f32> {
        let mut out = Vec::with_capacity(triangles.len() * 9);
        for tri in triangles {
            for v in [tri.a, tri.b, tri.c] {
                out.extend_from_slice(&[v.x, v.y, v.z]);
            }
        }
        out
    }

    fn fnv1a_le(bytes: &[u8]) -> u64 {
        let mut hash = 0xcbf29ce484222325u64;
        for &byte in bytes {
            hash ^= byte as u64;
            hash = hash.wrapping_mul(0x100000001b3);
        }
        hash
    }

    #[test]
    fn primitive_expansion_matches_three_js_export_soup_bit_for_bit() {
        let bytes = decode_hex(FIXTURE_HEX);
        let triangles = expand_support_primitives(&bytes).expect("fixture expands");
        let soup = flat_soup(&triangles);
        assert_eq!(soup.len(), 3060, "fixture triangle count");
        let mut raw = Vec::with_capacity(soup.len() * 4);
        for value in &soup {
            raw.extend_from_slice(&value.to_le_bytes());
        }
        assert_eq!(
            fnv1a_le(&raw),
            0x5c70adaf3e256686,
            "Rust primitive expansion must match Three.js export soup bit-for-bit"
        );
        // Spot-check the first triangle's world-space values as well.
        let expected_prefix: [f32; 18] = [
            1.5688937,
            -0.7618853,
            4.006681,
            0.6048973,
            -1.51998,
            1.2646921,
            1.8571836,
            -0.74064964,
            3.9058654,
            0.6048973,
            -1.51998,
            1.2646921,
            1.001296,
            -1.4907808,
            1.1260705,
            1.8571836,
            -0.74064964,
            3.9058654,
        ];
        assert_eq!(&soup[..18], &expected_prefix);
    }

    #[test]
    fn primitive_triangles_rasterize_identically_to_parsed_soup() {
        use crate::geometry::parse_triangles;
        use crate::model::{Connectivity, GridRef, IslandScanJob};
        use crate::stream::rasterize_island_scan_masks;

        let bytes = decode_hex(FIXTURE_HEX);
        let primitive_triangles = expand_support_primitives(&bytes).expect("fixture expands");
        let soup = flat_soup(&primitive_triangles);
        let soup_triangles = parse_triangles(&soup);

        let px_mm = 0.1_f64;
        let layer_height_mm = 0.05_f64;
        let mut min_x = f32::INFINITY;
        let mut max_x = f32::NEG_INFINITY;
        let mut min_y = f32::INFINITY;
        let mut max_y = f32::NEG_INFINITY;
        let mut min_z = f32::INFINITY;
        let mut max_z = f32::NEG_INFINITY;
        for tri in &primitive_triangles {
            for v in [tri.a, tri.b, tri.c] {
                min_x = min_x.min(v.x);
                max_x = max_x.max(v.x);
                min_y = min_y.min(v.y);
                max_y = max_y.max(v.y);
                min_z = min_z.min(v.z);
                max_z = max_z.max(v.z);
            }
        }
        let width = (((max_x - min_x) as f64) / px_mm).ceil().max(1.0) as i32;
        let height = (((max_y - min_y) as f64) / px_mm).ceil().max(1.0) as i32;
        let num_layers = (((max_z - min_z) as f64) / layer_height_mm).ceil().max(1.0) as u32;
        let job = IslandScanJob {
            px_mm,
            support_buffer_mm: 0.0,
            connectivity: Connectivity::Eight,
            min_island_area_mm2: 0.0001,
            layer_height_mm,
            grid: GridRef {
                origin_x: min_x as f64,
                origin_z: -(max_y as f64),
                width,
                height,
                px_mm,
            },
            num_layers,
            min_overlap_px: 1,
            overlap_neighborhood_px: 1,
            candidate_only: true,
            bbox_min_z: min_z as f64,
            plate_z: 0.0,
        };
        let primitive_masks =
            rasterize_island_scan_masks(&job, &primitive_triangles, min_z as f64, max_z as f64);
        let soup_masks =
            rasterize_island_scan_masks(&job, &soup_triangles, min_z as f64, max_z as f64);
        assert!(primitive_masks.iter().any(|mask| !mask.is_blank()));
        assert_eq!(
            format!("{primitive_masks:?}"),
            format!("{soup_masks:?}"),
            "primitive expansion must rasterize to the exact same RLE masks as the parsed soup"
        );

        let direct_masks =
            rasterize_support_primitives_for_island_scan(&bytes, &job, min_z as f64, max_z as f64)
                .expect("direct primitive rasterization succeeds");
        assert_eq!(
            direct_masks, primitive_masks,
            "direct primitive rasterization must match expanded primitive masks bit-for-bit"
        );
    }

    #[test]
    fn direct_primitive_rasterization_matches_expanded_for_mixed_vertical_tilted_cone_and_spheres()
    {
        use crate::model::{Connectivity, GridRef, IslandScanJob};
        use crate::stream::rasterize_island_scan_masks;

        let mut bytes = Vec::new();
        let push_rec = |bytes: &mut Vec<u8>,
                        kind: u32,
                        seg_a: u32,
                        seg_b: u32,
                        p0: f64,
                        p1: f64,
                        p2: f64,
                        m: [f64; 16]| {
            let mut rec = [0u8; SUPPORT_PRIMITIVE_RECORD_BYTES];
            rec[0..4].copy_from_slice(&kind.to_le_bytes());
            rec[4..8].copy_from_slice(&seg_a.to_le_bytes());
            rec[8..12].copy_from_slice(&seg_b.to_le_bytes());
            rec[16..24].copy_from_slice(&p0.to_le_bytes());
            rec[24..32].copy_from_slice(&p1.to_le_bytes());
            rec[32..40].copy_from_slice(&p2.to_le_bytes());
            for (k, v) in m.iter().enumerate() {
                rec[40 + k * 8..48 + k * 8].copy_from_slice(&v.to_le_bytes());
            }
            bytes.extend_from_slice(&rec);
        };

        // Vertical cylinder (+90 deg around X -> Y mapped to world Z)
        push_rec(
            &mut bytes,
            KIND_CYLINDER,
            12,
            1,
            0.5,
            0.7,
            6.0,
            [
                1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, -1.0, 0.0, 0.0, 1.2, -0.8, 3.0, 1.0,
            ],
        );
        // Pointed cone (radius_top = 0.0, radius_bottom = 0.8), tilted around X & Y
        let a = 0.43f64;
        let (sa, ca) = (a.sin(), a.cos());
        push_rec(
            &mut bytes,
            KIND_CYLINDER,
            10,
            1,
            0.0,
            0.8,
            5.0,
            [
                ca,
                sa,
                0.0,
                0.0,
                -sa,
                ca * ca,
                sa,
                0.0,
                0.0,
                -sa,
                ca,
                0.0,
                -1.5,
                1.1,
                4.0,
                1.0,
            ],
        );
        // Inverted cone (radius_bottom = 0.0)
        push_rec(
            &mut bytes,
            KIND_CYLINDER,
            8,
            1,
            0.6,
            0.0,
            4.0,
            [
                1.0, 0.0, 0.0, 0.0, 0.0, 0.5, 0.8660254, 0.0, 0.0, -0.8660254, 0.5, 0.0, 2.0, 1.5,
                5.0, 1.0,
            ],
        );
        // Sphere
        push_rec(
            &mut bytes,
            KIND_SPHERE,
            8,
            6,
            1.1,
            0.0,
            0.0,
            [
                1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 3.5, 1.0,
            ],
        );

        let tris = expand_support_primitives(&bytes).expect("mixed expands");
        let job = IslandScanJob {
            px_mm: 0.05,
            support_buffer_mm: 0.0,
            connectivity: Connectivity::Eight,
            min_island_area_mm2: 0.0001,
            layer_height_mm: 0.05,
            grid: GridRef {
                origin_x: -5.0,
                origin_z: -5.0,
                width: 200,
                height: 200,
                px_mm: 0.05,
            },
            num_layers: 180,
            min_overlap_px: 1,
            overlap_neighborhood_px: 1,
            candidate_only: true,
            bbox_min_z: -1.0,
            plate_z: 0.0,
        };
        let expected = rasterize_island_scan_masks(&job, &tris, -1.0, 8.0);
        let actual = rasterize_support_primitives_for_island_scan(&bytes, &job, -1.0, 8.0)
            .expect("direct succeeds");
        assert!(actual.iter().any(|m| !m.is_blank()));
        assert_eq!(actual, expected);

        let target_layers: Vec<usize> = (0..actual.len())
            .filter(|&l| !actual[l].is_blank())
            .step_by(7)
            .collect();
        let by_layer = rasterize_support_primitives_for_layers(&bytes, &job, -1.0, &target_layers)
            .expect("layers succeeds");
        for (l, mask) in &by_layer {
            assert_eq!(mask, &actual[*l], "layer {l} mismatch");
        }

        let rois: Vec<(usize, Vec<[f64; 4]>)> = target_layers
            .iter()
            .map(|&l| (l, vec![[-5.0, 5.0, -5.0, 5.0]]))
            .collect();
        let by_roi = rasterize_support_primitives_for_layer_rois(&bytes, &job, -1.0, &rois)
            .expect("roi succeeds");
        for (l, sparse) in &by_roi {
            let expected_sparse: SparseLayerMask = actual[*l]
                .rows
                .iter()
                .enumerate()
                .filter(|(_, r)| !r.is_empty())
                .map(|(y, r)| (y as i32, r.clone()))
                .collect();
            assert_eq!(sparse, &expected_sparse, "sparse roi layer {l} mismatch");
        }
    }

    #[test]
    fn malformed_or_unknown_primitives_report_support_prefix() {
        assert!(expand_support_primitives(&[0u8; 3])
            .unwrap_err()
            .starts_with("support-primitives:"));
        let mut record = vec![0u8; SUPPORT_PRIMITIVE_RECORD_BYTES];
        record[0..4].copy_from_slice(&99u32.to_le_bytes());
        assert!(expand_support_primitives(&record)
            .unwrap_err()
            .starts_with("support-primitives:"));
    }
}
