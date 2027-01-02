//! Native batch local-free-width probe for contact tip capping.
//!
//! Mirrors `localFreeWidthMm` in `src/supports/autoSupport/contactTipCap.ts`
//! against the world-space mesh, BVH, and quantized SDF grid already cached
//! in `PreparedGeometry`.

use std::f64::consts::PI;

use dragonfruit_mesh_core::bvh::closest_point_on_triangle;
use dragonfruit_mesh_core::mesh::Vec3;
use rayon::prelude::*;

use crate::{get_query_geometry, PreparedGeometry};

pub const CONTACT_TIP_CAP_MAGIC: u32 = 0x5443_5341; // "ASCT" little-endian
const RESPONSE_HEADER_BYTES: usize = 8;
const ITEM_BYTES: usize = 48; // 6 * f64
const TANGENT_AZIMUTH_STEPS: usize = 8;

const AZIMUTH_COS: [f64; TANGENT_AZIMUTH_STEPS] = [
    1.0,
    0.923_879_532_511_286_7,
    std::f64::consts::FRAC_1_SQRT_2,
    0.382_683_432_365_089_8,
    0.0,
    -0.382_683_432_365_089_8,
    -std::f64::consts::FRAC_1_SQRT_2,
    -0.923_879_532_511_286_7,
];

const AZIMUTH_SIN: [f64; TANGENT_AZIMUTH_STEPS] = [
    0.0,
    0.382_683_432_365_089_8,
    std::f64::consts::FRAC_1_SQRT_2,
    0.923_879_532_511_286_7,
    1.0,
    0.923_879_532_511_286_7,
    std::f64::consts::FRAC_1_SQRT_2,
    0.382_683_432_365_089_8,
];

#[derive(Clone, Copy, Debug)]
pub struct ContactTipCapQuery {
    pub pos: [f64; 3],
    pub normal: [f64; 3],
}

#[inline]
fn js_round(value: f64) -> i64 {
    (value + 0.5).floor() as i64
}

#[inline]
fn grid_cell_distance(geom: &PreparedGeometry, px: f64, py: f64, pz: f64) -> Option<(f64, f64)> {
    let grid = geom.grid.as_ref()?;
    let cs = grid.cell_size_mm as f64;
    if cs <= 0.0 || cs.is_nan() {
        return None;
    }
    let qx = js_round(px / cs);
    let qy = js_round(py / cs);
    let qz = js_round(pz / cs);
    let ix = qx - grid.min_qx as i64;
    let iy = qy - grid.min_qy as i64;
    let iz = qz - grid.min_qz as i64;
    if ix < 0
        || iy < 0
        || iz < 0
        || ix >= grid.nx as i64
        || iy >= grid.ny as i64
        || iz >= grid.nz as i64
    {
        return None;
    }
    let d_grid = grid.values[(iz as usize * grid.ny + iy as usize) * grid.nx + ix as usize] as f64;
    if !d_grid.is_finite() {
        return None;
    }
    let dx = px - qx as f64 * cs;
    let dy = py - qy as f64 * cs;
    let dz = pz - qz as f64 * cs;
    let g = (dx * dx + dy * dy + dz * dz).sqrt();
    Some((d_grid, g))
}

#[inline]
fn exact_signed_distance(
    geom: &PreparedGeometry,
    px: f64,
    py: f64,
    pz: f64,
    max_distance: f64,
) -> f64 {
    let q = Vec3::new(px as f32, py as f32, pz as f32);
    let hit = if max_distance.is_finite() {
        geom.bvh
            .nearest_triangle_within(&geom.mesh, q, max_distance as f32)
    } else {
        geom.bvh.nearest_triangle(&geom.mesh, q)
    };
    let Some((distance_sq, face)) = hit else {
        return f64::INFINITY;
    };
    let mut dist = (distance_sq as f64).sqrt();
    if max_distance.is_finite() && dist > max_distance {
        return f64::INFINITY;
    }
    if dist > 1e-6 {
        let [a, b, c] = geom.mesh.tri_positions(face);
        let closest = closest_point_on_triangle(q, a, b, c);
        let normal = b.sub(a).cross(c.sub(a));
        let delta = q.sub(closest);
        if (delta.dot(normal) * geom.determinant_sign) < 0.0 {
            dist = -dist;
        }
    }
    dist
}

#[inline]
fn cross(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

#[inline]
fn normalize(v: [f64; 3], fallback: [f64; 3]) -> [f64; 3] {
    let len_sq = v[0] * v[0] + v[1] * v[1] + v[2] * v[2];
    if len_sq < 1e-12 {
        fallback
    } else {
        let inv = 1.0 / len_sq.sqrt();
        [v[0] * inv, v[1] * inv, v[2] * inv]
    }
}

pub(crate) fn local_free_width_mm(
    geom: &PreparedGeometry,
    pos: [f64; 3],
    normal: [f64; 3],
    reach: f64,
    use_grid_prune: bool,
) -> f64 {
    let n = normalize(normal, [0.0, 0.0, -1.0]);
    let reference = if n[2].abs() > 0.9 {
        [1.0, 0.0, 0.0]
    } else {
        [0.0, 0.0, 1.0]
    };
    let t1 = normalize(cross(n, reference), [1.0, 0.0, 0.0]);
    let t2 = normalize(cross(n, t1), [0.0, 1.0, 0.0]);

    let can_prune = use_grid_prune && geom.grid.is_some() && geom.determinant_sign > 0.0;
    let mut min_span = 2.0 * reach;
    let _ = PI;

    for axis in 0..TANGENT_AZIMUTH_STEPS {
        let ca = AZIMUTH_COS[axis];
        let sa = AZIMUTH_SIN[axis];
        let tx = t1[0] * ca + t2[0] * sa;
        let ty = t1[1] * ca + t2[1] * sa;
        let tz = t1[2] * ca + t2[2] * sa;
        let mut span = 0.0;
        for sign in [1.0_f64, -1.0_f64] {
            let px = pos[0] + tx * reach * sign;
            let py = pos[1] + ty * reach * sign;
            let pz = pos[2] + tz * reach * sign;
            let mut bound = f64::INFINITY;
            if can_prune {
                if let Some((d_grid, g)) = grid_cell_distance(geom, px, py, pz) {
                    if d_grid + g <= 0.0 {
                        span += reach;
                        continue;
                    }
                    if d_grid - g >= reach {
                        continue;
                    }
                    // Exact 1-Lipschitz upper bound on |d| so BVH pruning never
                    // drops the true nearest triangle (inside or outside).
                    bound = d_grid.abs() + g + 1e-3;
                }
            }
            let d = exact_signed_distance(geom, px, py, pz, bound);
            span += if d.is_finite() && d > 0.0 {
                (reach - d).max(0.0)
            } else {
                reach
            };
        }
        if span < min_span {
            min_span = span;
        }
    }
    min_span.max(0.0)
}

fn error_response(status: u32) -> Vec<u8> {
    let mut out = Vec::with_capacity(RESPONSE_HEADER_BYTES);
    out.extend_from_slice(&status.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    out
}

fn read_u32(bytes: &[u8], off: &mut usize) -> Option<u32> {
    if *off + 4 > bytes.len() {
        return None;
    }
    let v = u32::from_le_bytes(bytes[*off..*off + 4].try_into().ok()?);
    *off += 4;
    Some(v)
}

fn read_f64(bytes: &[u8], off: &mut usize) -> Option<f64> {
    if *off + 8 > bytes.len() {
        return None;
    }
    let v = f64::from_le_bytes(bytes[*off..*off + 8].try_into().ok()?);
    *off += 8;
    Some(v)
}

pub fn handle_request_bytes(bytes: &[u8]) -> Vec<u8> {
    let mut off = 0usize;
    let Some(magic) = read_u32(bytes, &mut off) else {
        return error_response(3);
    };
    if magic != CONTACT_TIP_CAP_MAGIC {
        return error_response(3);
    }
    let Some(key_len) = read_u32(bytes, &mut off) else {
        return error_response(3);
    };
    let key_len = key_len as usize;
    if off + key_len > bytes.len() {
        return error_response(3);
    }
    let Ok(cache_key) = std::str::from_utf8(&bytes[off..off + key_len]) else {
        return error_response(3);
    };
    off = (off + key_len + 7) & !7;
    let Some(reach) = read_f64(bytes, &mut off) else {
        return error_response(3);
    };
    let Some(count) = read_u32(bytes, &mut off) else {
        return error_response(3);
    };
    let Some(_pad) = read_u32(bytes, &mut off) else {
        return error_response(3);
    };
    let count = count as usize;
    if count > 50_000 || !reach.is_finite() || reach <= 0.0 {
        return error_response(3);
    }
    let needed = match count.checked_mul(ITEM_BYTES) {
        Some(n) => n,
        None => return error_response(3),
    };
    if off + needed > bytes.len() {
        return error_response(3);
    }

    let Some(geom) = get_query_geometry(cache_key) else {
        return error_response(2);
    };

    let mut queries = Vec::with_capacity(count);
    for _ in 0..count {
        let Some(x) = read_f64(bytes, &mut off) else {
            return error_response(3);
        };
        let Some(y) = read_f64(bytes, &mut off) else {
            return error_response(3);
        };
        let Some(z) = read_f64(bytes, &mut off) else {
            return error_response(3);
        };
        let Some(nx) = read_f64(bytes, &mut off) else {
            return error_response(3);
        };
        let Some(ny) = read_f64(bytes, &mut off) else {
            return error_response(3);
        };
        let Some(nz) = read_f64(bytes, &mut off) else {
            return error_response(3);
        };
        queries.push(ContactTipCapQuery {
            pos: [x, y, z],
            normal: [nx, ny, nz],
        });
    }

    let widths: Vec<f64> = if count >= 16 {
        queries
            .par_iter()
            .map(|q| local_free_width_mm(&geom, q.pos, q.normal, reach, true))
            .collect()
    } else {
        queries
            .iter()
            .map(|q| local_free_width_mm(&geom, q.pos, q.normal, reach, true))
            .collect()
    };

    let mut out = Vec::with_capacity(RESPONSE_HEADER_BYTES + count * 8);
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&(count as u32).to_le_bytes());
    for w in widths {
        out.extend_from_slice(&w.to_le_bytes());
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::get_or_prepare;

    fn make_box_soup(min: [f32; 3], max: [f32; 3]) -> Vec<f32> {
        let [x0, y0, z0] = min;
        let [x1, y1, z1] = max;
        let v = [
            [x0, y0, z0],
            [x1, y0, z0],
            [x1, y1, z0],
            [x0, y1, z0],
            [x0, y0, z1],
            [x1, y0, z1],
            [x1, y1, z1],
            [x0, y1, z1],
        ];
        let tris = [
            [0, 2, 1],
            [0, 3, 2],
            [4, 5, 6],
            [4, 6, 7],
            [0, 1, 5],
            [0, 5, 4],
            [2, 3, 7],
            [2, 7, 6],
            [0, 4, 7],
            [0, 7, 3],
            [1, 2, 6],
            [1, 6, 5],
        ];
        let mut soup = Vec::with_capacity(tris.len() * 9);
        for [a, b, c] in tris {
            soup.extend_from_slice(&v[a]);
            soup.extend_from_slice(&v[b]);
            soup.extend_from_slice(&v[c]);
        }
        soup
    }

    #[test]
    fn grid_pruned_matches_unbounded_exact_on_narrow_rib_and_wide_slab() {
        // 0.4mm-wide thin rib in X, 8mm long in Y, 4mm tall in Z
        let soup = make_box_soup([-0.2, -4.0, 2.0], [0.2, 4.0, 6.0]);
        let key = "test-contact-tip-cap-rib";
        get_or_prepare(key, "m1", &soup, 0.5, 4, 2_000_000, 1.0, &[]);
        let geom = get_query_geometry(key).expect("geometry cached");

        let reach = 0.5;
        let samples = [
            ([0.0, 0.0, 2.0], [0.0, 0.0, -1.0]),
            ([0.1, 1.5, 2.0], [0.0, 0.0, -1.0]),
            ([0.2, 0.0, 2.0], [0.0, 0.0, -1.0]),
            ([0.0, 0.0, 4.0], [0.0, 0.0, -1.0]), // deep interior
            ([0.2, 0.0, 4.0], [1.0, 0.0, 0.0]),  // side wall
        ];
        for (pos, normal) in samples {
            let pruned = local_free_width_mm(&geom, pos, normal, reach, true);
            let exact = local_free_width_mm(&geom, pos, normal, reach, false);
            assert!(
                (pruned - exact).abs() < 1e-6,
                "mismatch at {:?}: pruned={} exact={}",
                pos,
                pruned,
                exact
            );
        }
        // Center of 0.4mm rib should measure ~0.4mm width
        let rib_w = local_free_width_mm(&geom, [0.0, 0.0, 2.0], [0.0, 0.0, -1.0], reach, true);
        assert!((rib_w - 0.4).abs() < 1e-3, "expected ~0.4mm, got {}", rib_w);
    }
}
