//! Native voxel coverage and surface-bridge checks for auto-support.
//!
//! Mirrors the worker's `visitVoxelCoverage` / `hasSolidSurfaceBridge`
//! predicates against the world-space mesh already held by the precompute
//! cache. The planner still owns placement and policy; this module only
//! answers how much of a footprint a set of tips covers.

use std::sync::Arc;

const COVERAGE_MAGIC: u32 = 0x5643_5341; // "ASCV"
const RESPONSE_HEADER_BYTES: usize = 8;

use dragonfruit_mesh_core::bvh::closest_point_on_triangle;
use dragonfruit_mesh_core::mesh::Vec3;

use crate::{get_query_geometry, PreparedGeometry};

const TIP_COVERAGE_RADIUS_MM: f64 = 3.0;

#[derive(Clone, Debug)]
pub struct CoverageQuery {
    pub radius_mm: f32,
    pub z_offset_mm: f32,
    pub angle_deg: f32,
    pub base_z: f32,
    pub area_mm2: f32,
    pub source_overhang: bool,
    pub need_uncovered: bool,
    pub xy: Vec<f32>,
    pub z: Option<Vec<f32>>,
}

#[derive(Clone, Debug, Default)]
pub struct CoverageOutput {
    pub coverage: f32,
    pub uncovered_x: Vec<f32>,
    pub uncovered_y: Vec<f32>,
    pub uncovered_z: Vec<f32>,
    pub uncovered_count: usize,
}

fn influence_radius_mm(diff_z: f64) -> f64 {
    let z = diff_z.max(0.0);
    const KNOTS: [(f64, f64); 4] = [(0.0, 3.0), (3.9, 4.0), (15.0, 5.0), (40.0, 6.0)];
    if z <= KNOTS[0].0 {
        return KNOTS[0].1;
    }
    for i in 1..KNOTS.len() {
        if z <= KNOTS[i].0 {
            let (z0, r0) = KNOTS[i - 1];
            let (z1, r1) = KNOTS[i];
            return r0 + ((r1 - r0) * (z - z0)) / (z1 - z0);
        }
    }
    KNOTS[KNOTS.len() - 1].1
}

fn upward_growth_scale(angle_deg: f64) -> f64 {
    if angle_deg <= 25.0 {
        0.0
    } else if angle_deg >= 35.0 {
        1.0
    } else {
        (angle_deg - 25.0) / 10.0
    }
}

fn cover_radius_sq(vz: f64, tip_z: f64, radius_mm: f64, angle_deg: f64) -> f64 {
    let scale = upward_growth_scale(angle_deg);
    let max_tip_above_voxel_mm = if angle_deg <= 25.0 { 0.20 } else { 0.30 };
    if tip_z - vz > max_tip_above_voxel_mm {
        return -1.0;
    }
    if scale == 0.0 {
        return radius_mm * radius_mm;
    }
    let growth = scale
        * (1.5f64.min(0.0f64.max(influence_radius_mm(vz - tip_z) - TIP_COVERAGE_RADIUS_MM)));
    let r = radius_mm + growth;
    r * r
}

fn tri_normal(geom: &PreparedGeometry, face: u32, out: &mut Vec3) -> bool {
    let [a, b, c] = geom.mesh.tri_positions(face);
    let ab = b.sub(a);
    let ac = c.sub(a);
    let n = ab.cross(ac);
    let len_sq = n.x * n.x + n.y * n.y + n.z * n.z;
    if !len_sq.is_finite() || len_sq <= 1e-24 {
        return false;
    }
    let scale = geom.determinant_sign / len_sq.sqrt();
    *out = Vec3::new(n.x * scale, n.y * scale, n.z * scale);
    true
}

fn ray_normal(geom: &PreparedGeometry, face: u32) -> Option<Vec3> {
    let mut normal = Vec3::ZERO;
    tri_normal(geom, face, &mut normal).then_some(normal)
}

fn has_solid_surface_bridge(geom: &PreparedGeometry, ax: f32, ay: f32, az: f32, bx: f32, by: f32, bz: f32) -> bool {
    let dx = bx - ax;
    let dy = by - ay;
    let dz = bz - az;
    let len = ((dx * dx) as f64 + (dy * dy) as f64 + (dz * dz) as f64).sqrt();
    if !len.is_finite() || len <= 0.25 {
        return true;
    }
    let ux = (dx as f64) / len;
    let uy = (dy as f64) / len;
    let uz = (dz as f64) / len;
    let k_max = ((len / 0.28).ceil() as i64 - 1).clamp(3, 12);
    let sag_cap = 0.42f64.min((len * len) / 22.4);

    for k in 1..=k_max {
        let t = k as f64 / (k_max + 1) as f64;
        let px = (ax as f64) + (dx as f64) * t;
        let py = (ay as f64) + (dy as f64) * t;
        let pz = (az as f64) + (dz as f64) * t;
        let tau = 0.035 + 4.0 * t * (1.0 - t) * sag_cap;
        let mut sample_passed = false;

        // Check 1(a): continuous underside/arch surface proximity & orientation.
        if let Some((distance_sq, face)) = geom.bvh.nearest_triangle_within(
            &geom.mesh,
            Vec3::new(px as f32, py as f32, pz as f32),
            tau as f32,
        ) {
            let d = (distance_sq as f64).sqrt();
            let mut normal = Vec3::ZERO;
            if tri_normal(geom, face, &mut normal) {
                let [a, b, c] = geom.mesh.tri_positions(face);
                let q = closest_point_on_triangle(
                    Vec3::new(px as f32, py as f32, pz as f32),
                    a,
                    b,
                    c,
                );
                let ddx = q.x as f64 - px;
                let ddy = q.y as f64 - py;
                let ddz = q.z as f64 - pz;
                if d <= 0.035 && normal.z < -0.05 {
                    sample_passed = true;
                } else if d <= tau
                    && normal.z < -0.15
                    && (ddx * ux + ddy * uy + ddz * uz).abs() <= 0.45 * d + 0.02
                    && (ddx * normal.x as f64 + ddy * normal.y as f64 + ddz * normal.z as f64).abs()
                        >= 0.65 * d
                    && (ddx * normal.x as f64 + ddy * normal.y as f64 + ddz * normal.z as f64).abs()
                        >= 0.65 * d
                {
                    sample_passed = true;
                }
            }
        }

        // Check 1(b): short -Z ray stepping past the top skin for thin convex arches.
        if !sample_passed {
            let origin = Vec3::new(px as f32, py as f32, (pz + tau) as f32);
            let dir = Vec3::new(0.0, 0.0, -1.0);
            let far = (2.0 * tau) as f32;
            let step_eps = (far as f64 * 1e-4).max(1e-9);
            let mut cur_near = 0.0f64;
            for _ in 0..3 {
                if cur_near >= far as f64 {
                    break;
                }
                let shifted = Vec3::new(
                    origin.x,
                    origin.y,
                    origin.z - cur_near as f32,
                );
                let remaining = (far as f64 - cur_near).max(0.0) as f32;
                let Some((dist, face)) = geom
                    .bvh
                    .ray_nearest_face_within(&geom.mesh, shifted, dir, remaining)
                else {
                    break;
                };
                if let Some(normal) = ray_normal(geom, face) {
                    let world_t = cur_near + dist as f64;
                    let hit_z = (pz + tau) - world_t;
                    if (hit_z - pz).abs() <= tau && normal.z < -0.15 {
                        sample_passed = true;
                        break;
                    }
                }
                cur_near += dist as f64 + step_eps;
            }
        }

        // Check 2: deep interior solid body via perturbed -Z and +Z ray parity.
        if !sample_passed {
            let ppx = (px + 1.13e-5) as f32;
            let ppy = (py + 2.47e-5) as f32;
            let origin = Vec3::new(ppx, ppy, pz as f32);
            let down = geom.bvh.ray_nearest_face_within(
                &geom.mesh,
                origin,
                Vec3::new(0.0, 0.0, -1.0),
                f32::INFINITY,
            );
            let mut down_ok = false;
            if let Some((_, face)) = down {
                if let Some(normal) = ray_normal(geom, face) {
                    down_ok = normal.z < -1e-4;
                }
            }
            if down_ok {
                if let Some((_, face)) = geom.bvh.ray_nearest_face_within(
                    &geom.mesh,
                    origin,
                    Vec3::new(0.0, 0.0, 1.0),
                    f32::INFINITY,
                ) {
                    if let Some(normal) = ray_normal(geom, face) {
                        if normal.z > 1e-4 {
                            sample_passed = true;
                        }
                    }
                }
            }
        }

        if !sample_passed {
            return false;
        }
    }
    true
}

fn vertical_ray_z(
    geom: &PreparedGeometry,
    x: f32,
    y: f32,
    z: f32,
    up: bool,
    far_world: f32,
) -> Option<f32> {
    if !(far_world > 0.0) {
        return None;
    }
    let dir = if up {
        Vec3::new(0.0, 0.0, 1.0)
    } else {
        Vec3::new(0.0, 0.0, -1.0)
    };
    let dist = geom
        .bvh
        .ray_nearest_face_within(&geom.mesh, Vec3::new(x, y, z), dir, far_world)?;
    let z_hit = z + if up { dist.0 } else { -dist.0 };
    Some(z_hit)
}

pub(crate) fn evaluate_coverage_query(
    geom: &PreparedGeometry,
    tips: &[Vec3],
    query: &CoverageQuery,
) -> CoverageOutput {
    let count = query.xy.len() / 2;
    let mut output = CoverageOutput::default();
    if count == 0 {
        return output;
    }
    let z_offset = query.z_offset_mm;
    let angle_deg = query.angle_deg as f64;
    let radius_mm = query.radius_mm as f64;
    let flat_region = angle_deg <= 5.0;
    let bridge_threshold_sq = if query.source_overhang && query.area_mm2 > 2.0 {
        0.35f32 * 0.35f32
    } else {
        0.25f32 * 0.25f32
    };
    let check_mesh = if !tips.is_empty() {
        let min_tip_z = tips
            .iter()
            .map(|t| t.z)
            .fold(f32::INFINITY, |a, b| a.min(b));
        let mut max_voxel_z = f32::NEG_INFINITY;
        if let Some(zs) = &query.z {
            for z in zs {
                if *z + z_offset > max_voxel_z {
                    max_voxel_z = *z + z_offset;
                }
            }
        }
        (max_voxel_z as f64) - (min_tip_z as f64) > 0.5
    } else {
        false
    };
    if tips.is_empty() {
        output.uncovered_count = count;
        if query.need_uncovered {
            output.uncovered_x.reserve(count);
            output.uncovered_y.reserve(count);
            output.uncovered_z.reserve(count);
            for i in 0..count {
                output.uncovered_x.push(query.xy[i * 2]);
                output.uncovered_y.push(query.xy[i * 2 + 1]);
                if let Some(zs) = &query.z {
                    output.uncovered_z.push(zs[i] + z_offset);
                } else {
                    output.uncovered_z.push(f32::NAN);
                }
            }
        }
        return output;
    }

    let min_tip_z = tips
        .iter()
        .map(|t| t.z)
        .fold(f32::INFINITY, |a, b| a.min(b));
    let mut max_voxel_z = f32::NEG_INFINITY;
    if let Some(zs) = &query.z {
        for z in zs {
            if *z + z_offset > max_voxel_z {
                max_voxel_z = *z + z_offset;
            }
        }
    }
    let mut ceiling_cache: Vec<Option<Option<f32>>> = if check_mesh && flat_region {
        vec![None; tips.len()]
    } else {
        Vec::new()
    };
    let mut covered = 0usize;
    for i in 0..count {
        let vx = query.xy[i * 2] as f64;
        let vy = query.xy[i * 2 + 1] as f64;
        let vz_orig = query.z.as_ref().map(|zs| zs[i] as f64);
        let vz = vz_orig.map(|z| z + z_offset as f64);
        let mut hit = false;
        for (ti, tip) in tips.iter().enumerate() {
            let dx = vx - tip.x as f64;
            let dy = vy - tip.y as f64;
            let tip_z = tip.z as f64;
            let r_sq = cover_radius_sq(vz.unwrap_or(tip_z), tip_z, radius_mm, angle_deg);
            if r_sq < 0.0 || dx * dx + dy * dy > r_sq {
                continue;
            }
            let v_z = vz.unwrap_or(tip_z);
            let xy_sq = dx * dx + dy * dy;
            if (tip_z - v_z > 0.25) || (xy_sq > bridge_threshold_sq as f64) {
                if !has_solid_surface_bridge(
                    geom,
                    vx as f32,
                    vy as f32,
                    v_z as f32,
                    tip.x,
                    tip.y,
                    tip.z,
                ) {
                    continue;
                }
            }
            if vz.is_some() && vz.unwrap() - tip_z > 0.5 {
                let vz_val = vz.unwrap();
                if flat_region && vz_val - tip_z > 1.0 {
                    if tip_z >= query.base_z as f64 - 0.25 {
                        continue;
                    }
                    if check_mesh {
                        let ceil = match ceiling_cache[ti] {
                            Some(cached) => cached,
                            None => {
                                let z_start = (tip_z + 0.05) as f32;
                                let far = (0.1f64).max(max_voxel_z as f64 - tip_z + 0.05) as f32;
                                let value = vertical_ray_z(geom, tip.x, tip.y, z_start, true, far);
                                ceiling_cache[ti] = Some(value);
                                value
                            }
                        };
                        if let Some(ceil_z) = ceil {
                            if (ceil_z as f64) < vz_val - 0.05 {
                                continue;
                            }
                        }
                    }
                }
                if check_mesh {
                    let floor_far = (0.1f64).max(vz_val - min_tip_z as f64 + 0.05) as f32;
                    let floor_z = vertical_ray_z(
                        geom,
                        vx as f32,
                        vy as f32,
                        (vz_val - 0.05) as f32,
                        false,
                        floor_far,
                    )
                    .map(|z| z as f64)
                    .unwrap_or(f64::NEG_INFINITY);
                    if tip_z < floor_z + 0.05 {
                        continue;
                    }
                }
            }
            hit = true;
            break;
        }
        if hit {
            covered += 1;
        } else if query.need_uncovered {
            output.uncovered_count += 1;
            output.uncovered_x.push(query.xy[i * 2]);
            output.uncovered_y.push(query.xy[i * 2 + 1]);
            output.uncovered_z.push(vz.map(|z| z as f32).unwrap_or(f32::NAN));
        }
    }
    output.coverage = covered as f32 / count as f32;
    output
}

pub fn evaluate_coverage_batch(
    cache_key: &str,
    tips: &[Vec3],
    queries: &[CoverageQuery],
) -> Option<Vec<CoverageOutput>> {
    let geom: Arc<PreparedGeometry> = get_query_geometry(cache_key)?;
    Some(
        queries
            .iter()
            .map(|query| evaluate_coverage_query(&geom, tips, query))
            .collect(),
    )
}

struct ByteReader<'a> {
    bytes: &'a [u8],
    off: usize,
}

impl<'a> ByteReader<'a> {
    fn read_u32(&mut self) -> Option<u32> {
        if self.off + 4 > self.bytes.len() {
            return None;
        }
        let value = u32::from_le_bytes(self.bytes[self.off..self.off + 4].try_into().ok()?);
        self.off += 4;
        Some(value)
    }

    fn read_f32(&mut self) -> Option<f32> {
        if self.off + 4 > self.bytes.len() {
            return None;
        }
        let value = f32::from_le_bytes(self.bytes[self.off..self.off + 4].try_into().ok()?);
        self.off += 4;
        Some(value)
    }

    fn read_f32_vec(&mut self, count: usize) -> Option<Vec<f32>> {
        let bytes = count.checked_mul(4)?;
        if self.off + bytes > self.bytes.len() {
            return None;
        }
        let mut out = Vec::with_capacity(count);
        for chunk in self.bytes[self.off..self.off + bytes].chunks_exact(4) {
            out.push(f32::from_le_bytes(chunk.try_into().ok()?));
        }
        self.off += bytes;
        Some(out)
    }

    fn read_bytes(&mut self, len: usize) -> Option<&'a [u8]> {
        if self.off + len > self.bytes.len() {
            return None;
        }
        let slice = &self.bytes[self.off..self.off + len];
        self.off += len;
        Some(slice)
    }

    fn align8(&mut self) -> Option<()> {
        let aligned = (self.off + 7) & !7;
        if aligned > self.bytes.len() {
            return None;
        }
        self.off = aligned;
        Some(())
    }
}

fn encode_response(status: u32, results: &[CoverageOutput]) -> Vec<u8> {
    let mut total = RESPONSE_HEADER_BYTES + results.len() * 8;
    for result in results {
        total += result.uncovered_count * 12;
    }
    let mut out = Vec::with_capacity(total);
    out.extend_from_slice(&status.to_le_bytes());
    out.extend_from_slice(&(results.len() as u32).to_le_bytes());
    for result in results {
        out.extend_from_slice(&result.coverage.to_le_bytes());
        out.extend_from_slice(&(result.uncovered_count as u32).to_le_bytes());
        for i in 0..result.uncovered_count {
            out.extend_from_slice(&result.uncovered_x[i].to_le_bytes());
            out.extend_from_slice(&result.uncovered_y[i].to_le_bytes());
            out.extend_from_slice(&result.uncovered_z[i].to_le_bytes());
        }
    }
    out
}

fn parse_request(bytes: &[u8]) -> Option<(String, Vec<Vec3>, Vec<CoverageQuery>)> {
    let mut reader = ByteReader { bytes, off: 0 };
    if reader.read_u32()? != COVERAGE_MAGIC {
        return None;
    }
    let key_len = reader.read_u32()? as usize;
    let key_bytes = reader.read_bytes(key_len)?;
    let cache_key = String::from_utf8_lossy(key_bytes).into_owned();
    reader.align8()?;
    let tip_count = reader.read_u32()? as usize;
    if tip_count > 100_000 {
        return None;
    }
    let mut tips = Vec::with_capacity(tip_count);
    for _ in 0..tip_count {
        let x = reader.read_f32()?;
        let y = reader.read_f32()?;
        let z = reader.read_f32()?;
        tips.push(Vec3::new(x, y, z));
    }
    let query_count = reader.read_u32()? as usize;
    if query_count > 10_000 {
        return None;
    }
    let mut queries = Vec::with_capacity(query_count);
    for _ in 0..query_count {
        let radius_mm = reader.read_f32()?;
        let z_offset_mm = reader.read_f32()?;
        let angle_deg = reader.read_f32()?;
        let base_z = reader.read_f32()?;
        let area_mm2 = reader.read_f32()?;
        let source_overhang = reader.read_u32()? != 0;
        let need_uncovered = reader.read_u32()? != 0;
        let voxel_count = reader.read_u32()? as usize;
        if voxel_count > 2_000_000 {
            return None;
        }
        let xy = reader.read_f32_vec(voxel_count * 2)?;
        let has_z = reader.read_u32()? != 0;
        let z = if has_z {
            Some(reader.read_f32_vec(voxel_count)?)
        } else {
            None
        };
        queries.push(CoverageQuery {
            radius_mm,
            z_offset_mm,
            angle_deg,
            base_z,
            area_mm2,
            source_overhang,
            need_uncovered,
            xy,
            z,
        });
    }
    Some((cache_key, tips, queries))
}

/// Parse and answer one raw worker coverage request. Status 2 means the
/// native geometry cache is unavailable and the worker should use JS.
pub fn handle_request_bytes(bytes: &[u8]) -> Vec<u8> {
    let Some((cache_key, tips, queries)) = parse_request(bytes) else {
        return encode_response(3, &[]);
    };
    match evaluate_coverage_batch(&cache_key, &tips, &queries) {
        Some(results) => encode_response(0, &results),
        None => encode_response(2, &[]),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn influence_radius_matches_js_knots() {
        assert_eq!(influence_radius_mm(0.0), 3.0);
        assert!((influence_radius_mm(3.9) - 4.0).abs() < 1e-9);
        assert!((influence_radius_mm(15.0) - 5.0).abs() < 1e-9);
        assert!((influence_radius_mm(40.0) - 6.0).abs() < 1e-9);
        assert!((influence_radius_mm(99.0) - 6.0).abs() < 1e-9);
    }

    #[test]
    fn cover_radius_sq_matches_shallow_caps() {
        assert_eq!(cover_radius_sq(5.0, 5.5, 3.0, 0.0), -1.0);
        assert_eq!(cover_radius_sq(5.0, 5.0, 3.0, 0.0), 9.0);
        let growth = cover_radius_sq(8.0, 5.0, 3.0, 35.0);
        assert!(growth > 9.0 && growth < 16.0);
    }
}
