//! Native geometry preprocessing for desktop auto-support.
//!
//! The planner still lives in the web worker, but the expensive geometry work
//! that does not depend on draft state is computed once on the Rust side from
//! the persistent native mesh soup: column-clearance maps and a world-space
//! signed-distance grid that matches the JS SDF cell quantization.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, LazyLock, Mutex};

use bytemuck::cast_slice;
use dragonfruit_mesh_core::bvh::{closest_point_on_triangle, Bvh};
use dragonfruit_mesh_core::mesh::{IndexedMesh, Vec3};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};

pub mod coverage;
pub mod frame_solver;
pub mod router_search;

pub const DEFAULT_SDF_CELL_MM: f32 = 0.5;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColumnMapMetadata {
    pub clearance_mm: f32,
    pub cell_mm: f32,
    pub origin_x: f32,
    pub origin_y: f32,
    pub width: usize,
    pub height: usize,
    pub radius_mm: f32,
    pub vertex_count: usize,
    pub build_ms: f64,
    pub buffer_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SdfGridMetadata {
    pub cell_size_mm: f32,
    pub min_qx: i32,
    pub min_qy: i32,
    pub min_qz: i32,
    pub nx: usize,
    pub ny: usize,
    pub nz: usize,
    pub build_ms: f64,
    pub buffer_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrecomputeMetadata {
    pub cache_key: String,
    pub mesh_id: String,
    pub sdf_grid: Option<SdfGridMetadata>,
    pub column_maps: Vec<ColumnMapMetadata>,
    pub build_ms: f64,
}

#[derive(Clone)]
pub struct ColumnClearanceData {
    pub clearance_mm: f32,
    pub cell_mm: f32,
    pub origin_x: f32,
    pub origin_y: f32,
    pub width: usize,
    pub height: usize,
    pub radius_mm: f32,
    pub vertex_count: usize,
    pub build_ms: f64,
    pub lowest_z: Vec<f32>,
}

impl ColumnClearanceData {
    pub fn lowest_z_bytes(&self) -> Vec<u8> {
        cast_slice(&self.lowest_z).to_vec()
    }
}

/// Build the world-space column clearance map for a triangle soup.
///
/// This mirrors `ColumnClearanceMap.build` on the JS side: every triangle
/// corner draws a clearance ball and each XY cell stores the lowest Z reached.
/// Only `blocked` verdicts are read from the map, so vertex balls are a sound
/// under-approximation of the blocked set.
pub fn build_column_clearance_map(
    soup: &[f32],
    clearance_mm: f32,
    cell_mm: f32,
) -> Option<ColumnClearanceData> {
    let cell = if cell_mm.is_finite() && cell_mm > 0.0 { cell_mm } else { return None };
    if soup.len() < 9 || soup.len() % 3 != 0 {
        return None;
    }
    let started = std::time::Instant::now();
    let vertex_count = soup.len() / 3;
    let mut min_x = f32::INFINITY;
    let mut min_y = f32::INFINITY;
    let mut max_x = f32::NEG_INFINITY;
    let mut max_y = f32::NEG_INFINITY;
    for chunk in soup.chunks_exact(3) {
        let x = chunk[0];
        let y = chunk[1];
        if !x.is_finite() || !y.is_finite() || !chunk[2].is_finite() {
            continue;
        }
        if x < min_x { min_x = x; }
        if (x) > max_x { max_x = x; }
        if y < min_y { min_y = y; }
        if (y) > max_y { max_y = y; }
    }
    if !min_x.is_finite() || !min_y.is_finite() || !max_x.is_finite() || !max_y.is_finite() {
        return None;
    }
    let w = ((max_x - min_x) / cell).ceil() as usize + 2;
    let h = ((max_y - min_y) / cell).ceil() as usize + 2;
    if w == 0 || h == 0 || w.saturating_mul(h) > 12_000_000 {
        return None;
    }
    let ox = min_x - cell;
    let oy = min_y - cell;
    let snap = cell * std::f32::consts::FRAC_1_SQRT_2 + 0.02;
    let radius = (clearance_mm - snap).max(0.01);
    let r2 = radius * radius;
    let rc = (radius / cell).ceil() as i32;
    let cells = w * h;
    let stamp_vertex = |lowest: &mut [f32], chunk: &[f32], seen: &mut HashSet<[u32; 3]>| {
        for vertex in chunk.chunks_exact(3) {
            let vx = vertex[0];
            let vy = vertex[1];
            let vz = vertex[2];
            if !vx.is_finite() || !vy.is_finite() || !vz.is_finite() {
                continue;
            }
            // Triangle soups repeat shared corners once per incident face;
            // stamping each corner once keeps the same lowest-Z envelope at a
            // fraction of the write traffic.
            if !seen.insert([vx.to_bits(), vy.to_bits(), vz.to_bits()]) {
                continue;
            }
            let ix = ((vx - ox) / cell).floor() as i32;
            let iy = ((vy - oy) / cell).floor() as i32;
            let ny0 = (iy - rc).max(0) as usize;
            let ny1 = (iy + rc).min(h as i32 - 1);
            if ny1 < ny0 as i32 {
                continue;
            }
            let nx0 = (ix - rc).max(0) as usize;
            let nx1 = (ix + rc).min(w as i32 - 1);
            if nx1 < nx0 as i32 {
                continue;
            }
            for ny in ny0..=ny1 as usize {
                let dy = oy + ny as f32 * cell - vy;
                let dy2 = dy * dy;
                for nx in nx0..=nx1 as usize {
                    let dx = ox + nx as f32 * cell - vx;
                    let lat2 = dx * dx + dy2;
                    if lat2 >= r2 {
                        continue;
                    }
                    let candidate = vz - (r2 - lat2).sqrt();
                    let at = ny * w + nx;
                    if candidate < lowest[at] {
                        lowest[at] = candidate;
                    }
                }
            }
        }
    };
    let lowest = if cells <= 2_000_000 && soup.len() > 30_000 {
        let threads = rayon::current_num_threads().max(1);
        let target_chunks = (threads * 4).max(1);
        let vertices = soup.len() / 3;
        let chunk_vertices = (vertices / target_chunks).max(2048);
        let chunk_len = chunk_vertices * 3;
        soup.par_chunks(chunk_len)
            .fold(
                || (vec![f32::INFINITY; cells], HashSet::<[u32; 3]>::new()),
                |(mut local, mut seen), chunk| {
                    stamp_vertex(&mut local, chunk, &mut seen);
                    (local, seen)
                },
            )
            .reduce(
                || (vec![f32::INFINITY; cells], HashSet::<[u32; 3]>::new()),
                |(mut acc, mut seen_acc), (part, seen_part)| {
                    for (dst, src) in acc.iter_mut().zip(part.iter()) {
                        if *src < *dst {
                            *dst = *src;
                        }
                    }
                    seen_acc.extend(seen_part);
                    (acc, seen_acc)
                },
            )
            .0
    } else {
        let mut lowest = vec![f32::INFINITY; cells];
        let mut seen = HashSet::<[u32; 3]>::new();
        stamp_vertex(&mut lowest, soup, &mut seen);
        lowest
    };

    Some(ColumnClearanceData {
        clearance_mm,
        cell_mm: cell,
        origin_x: ox,
        origin_y: oy,
        width: w,
        height: h,
        radius_mm: radius,
        vertex_count,
        build_ms: started.elapsed().as_secs_f64() * 1000.0,
        lowest_z: lowest,
    })
}

#[derive(Clone)]
pub struct SdfGridData {
    pub cell_size_mm: f32,
    pub min_qx: i32,
    pub min_qy: i32,
    pub min_qz: i32,
    pub nx: usize,
    pub ny: usize,
    pub nz: usize,
    pub build_ms: f64,
    pub values: Vec<f32>,
}

impl SdfGridData {
    pub fn values_bytes(&self) -> Vec<u8> {
        cast_slice(&self.values).to_vec()
    }
}

fn effective_cell_size(cell_size_mm: f32) -> f32 {
    if cell_size_mm.is_finite() && cell_size_mm > 0.0 {
        cell_size_mm
    } else {
        DEFAULT_SDF_CELL_MM
    }
}

/// Mesh + BVH + precomputed grids held behind a precompute cache key for
/// worker-issued native queries.
pub(crate) struct PreparedGeometry {
    pub cell_size_mm: f32,
    pub mesh: IndexedMesh,
    pub bvh: Bvh,
    pub grid: Option<SdfGridData>,
    pub column_maps: Vec<ColumnClearanceData>,
    pub min: Vec3,
    pub max: Vec3,
    pub determinant_sign: f32,
}

fn quantized_signed_distance(mesh: &IndexedMesh, bvh: &Bvh, q: Vec3, det_sign: f32) -> f32 {
    let Some((distance_sq, face)) = bvh.nearest_triangle(mesh, q) else {
        return f32::INFINITY;
    };
    let mut distance = distance_sq.sqrt();
    if distance > 1e-6 {
        let [a, b, c] = mesh.tri_positions(face);
        let normal = b.sub(a).cross(c.sub(a));
        let closest = closest_point_on_triangle(q, a, b, c);
        let delta = q.sub(closest);
        if delta.dot(normal) * det_sign < 0.0 {
            distance = -distance;
        }
    }
    distance
}

/// Precompute the sparse-table-facing signed distance at every quantized cell
/// in the mesh's XY/Z bounding box (plus a small margin).
///
/// The JS cache quantizes every query to `round(coord / cell) * cell`, so a
/// dense grid over those integer cells gives the worker exact answers without
/// touching a BVH. Meshes too large for `max_cells` fall back to the JS lazy
/// cache rather than allocating an unbounded array.
pub fn build_signed_distance_grid(
    soup: &[f32],
    cell_size_mm: f32,
    margin_cells: i32,
    max_cells: usize,
    determinant_sign: f32,
) -> Option<SdfGridData> {
    if soup.len() < 36 || soup.len() % 9 != 0 || max_cells == 0 {
        return None;
    }
    let mesh = IndexedMesh::from_triangle_soup(soup, 1e-5);
    if mesh.triangles.is_empty() {
        return None;
    }
    let bvh = Bvh::build(&mesh);
    build_signed_distance_grid_from_mesh(
        &mesh,
        &bvh,
        cell_size_mm,
        margin_cells,
        max_cells,
        determinant_sign,
    )
}

pub(crate) fn build_signed_distance_grid_from_mesh(
    mesh: &IndexedMesh,
    bvh: &Bvh,
    cell_size_mm: f32,
    margin_cells: i32,
    max_cells: usize,
    determinant_sign: f32,
) -> Option<SdfGridData> {
    let cell = effective_cell_size(cell_size_mm);
    if max_cells == 0 || mesh.triangles.is_empty() {
        return None;
    }
    let started = std::time::Instant::now();
    let mut min_x = f32::INFINITY;
    let mut min_y = f32::INFINITY;
    let mut min_z = f32::INFINITY;
    let mut max_x = f32::NEG_INFINITY;
    let mut max_y = f32::NEG_INFINITY;
    let mut max_z = f32::NEG_INFINITY;
    for p in &mesh.positions {
        if p.x < min_x { min_x = p.x; }
        if p.y < min_y { min_y = p.y; }
        if p.z < min_z { min_z = p.z; }
        if p.x > max_x { max_x = p.x; }
        if p.y > max_y { max_y = p.y; }
        if p.z > max_z { max_z = p.z; }
    }
    if !min_x.is_finite() || !min_y.is_finite() || !min_z.is_finite() {
        return None;
    }
    let min_qx = (min_x / cell).floor() as i32 - margin_cells;
    let min_qy = (min_y / cell).floor() as i32 - margin_cells;
    let min_qz = (min_z / cell).floor() as i32 - margin_cells;
    let max_qx = (max_x / cell).ceil() as i32 + margin_cells;
    let max_qy = (max_y / cell).ceil() as i32 + margin_cells;
    let max_qz = (max_z / cell).ceil() as i32 + margin_cells;
    let nx = (max_qx - min_qx + 1).max(0) as usize;
    let ny = (max_qy - min_qy + 1).max(0) as usize;
    let nz = (max_qz - min_qz + 1).max(0) as usize;
    let total = nx.saturating_mul(ny).saturating_mul(nz);
    if total == 0 || total > max_cells {
        return None;
    }

    let det_sign = if determinant_sign < 0.0 { -1.0 } else { 1.0 };
    let mut values = vec![0.0f32; total];
    values
        .par_chunks_mut(nx * ny)
        .enumerate()
        .for_each(|(iz, plane)| {
            let z = (min_qz + iz as i32) as f32 * cell;
            for iy in 0..ny {
                let y = (min_qy + iy as i32) as f32 * cell;
                let row = iy * nx;
                for ix in 0..nx {
                    let x = (min_qx + ix as i32) as f32 * cell;
                    plane[row + ix] = quantized_signed_distance(
                        &mesh,
                        &bvh,
                        Vec3::new(x, y, z),
                        det_sign,
                    );
                }
            }
        });

    Some(SdfGridData {
        cell_size_mm: cell,
        min_qx,
        min_qy,
        min_qz,
        nx,
        ny,
        nz,
        build_ms: started.elapsed().as_secs_f64() * 1000.0,
        values,
    })
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClearanceRequest {
    pub clearance_mm: f32,
    pub cell_mm: f32,
}

struct PreparedEntry {
    metadata: PrecomputeMetadata,
    geometry: Option<Arc<PreparedGeometry>>,
    last_used: u64,
}

static PRECOMPUTE_CACHE: LazyLock<Mutex<PrecomputeState>> = LazyLock::new(|| {
    Mutex::new(PrecomputeState {
        clock: 0,
        bytes: 0,
        entries: HashMap::new(),
    })
});

struct PrecomputeState {
    clock: u64,
    bytes: usize,
    entries: HashMap<String, PreparedEntry>,
}

const MAX_PRECOMPUTE_BYTES: usize = 512 * 1024 * 1024;

/// Return the precomputed buffers for a cache key, computing them from the
/// stored triangle soup on a miss. The caller supplies a cache key that
/// includes mesh identity, pose, layer/settings and requested grid parameters.
pub fn get_or_prepare(
    cache_key: &str,
    mesh_id: &str,
    soup: &[f32],
    cell_size_mm: f32,
    margin_cells: i32,
    max_cells: usize,
    determinant_sign: f32,
    clearances: &[ClearanceRequest],
) -> PrecomputeMetadata {
    {
        let mut state = PRECOMPUTE_CACHE.lock().unwrap();
        state.clock += 1;
        let clock = state.clock;
        if let Some(entry) = state.entries.get_mut(cache_key) {
            entry.last_used = clock;
            return entry.metadata.clone();
        }
    }

    let started = std::time::Instant::now();
    let built_mesh = if soup.len() >= 36 && soup.len() % 9 == 0 {
        let mesh = IndexedMesh::from_triangle_soup(soup, 1e-5);
        if mesh.triangles.is_empty() {
            None
        } else {
            let bvh = Bvh::build(&mesh);
            let mut min = Vec3::new(f32::INFINITY, f32::INFINITY, f32::INFINITY);
            let mut max = Vec3::new(f32::NEG_INFINITY, f32::NEG_INFINITY, f32::NEG_INFINITY);
            for p in &mesh.positions {
                min = min.min(*p);
                max = max.max(*p);
            }
            Some((mesh, bvh, min, max))
        }
    } else {
        None
    };
    let sdf_grid = built_mesh.as_ref().and_then(|(mesh, bvh, _, _)| {
        build_signed_distance_grid_from_mesh(
            mesh,
            bvh,
            cell_size_mm,
            margin_cells,
            max_cells,
            determinant_sign,
        )
    });
    let sdf_metadata = sdf_grid.as_ref().map(|grid| {
        let buffer_id = "sdf-grid".to_string();
        SdfGridMetadata {
            cell_size_mm: grid.cell_size_mm,
            min_qx: grid.min_qx,
            min_qy: grid.min_qy,
            min_qz: grid.min_qz,
            nx: grid.nx,
            ny: grid.ny,
            nz: grid.nz,
            build_ms: grid.build_ms,
            buffer_id,
        }
    });
    let built_maps: Vec<ColumnClearanceData> = clearances
        .par_iter()
        .filter_map(|request| build_column_clearance_map(soup, request.clearance_mm, request.cell_mm))
        .collect();
    let mut column_maps = Vec::new();
    let mut column_map_data = Vec::new();
    for map in built_maps {
        let clearance_mm = map.clearance_mm;
        let cell_mm = map.cell_mm;
        let buffer_id = format!("column-map-{:.6}-{:.6}", clearance_mm, cell_mm);
        column_maps.push(ColumnMapMetadata {
            clearance_mm,
            cell_mm,
            origin_x: map.origin_x,
            origin_y: map.origin_y,
            width: map.width,
            height: map.height,
            radius_mm: map.radius_mm,
            vertex_count: map.vertex_count,
            build_ms: map.build_ms,
            buffer_id,
        });
        column_map_data.push(map);
    }
    let metadata = PrecomputeMetadata {
        cache_key: cache_key.to_string(),
        mesh_id: mesh_id.to_string(),
        sdf_grid: sdf_metadata,
        column_maps,
        build_ms: started.elapsed().as_secs_f64() * 1000.0,
    };
    let geometry = built_mesh.map(|(mesh, bvh, min, max)| {
        Arc::new(PreparedGeometry {
            cell_size_mm: effective_cell_size(cell_size_mm),
            mesh,
            bvh,
            grid: sdf_grid,
            column_maps: column_map_data,
            min,
            max,
            determinant_sign: if determinant_sign < 0.0 { -1.0 } else { 1.0 },
        })
    });
    let total_bytes = geometry.as_ref().map_or(0, |g| {
        let grid_bytes = g.grid.as_ref().map_or(0, |grid| grid.values.len() * 4);
        let map_bytes: usize = g.column_maps.iter().map(|m| m.lowest_z.len() * 4).sum();
        grid_bytes + map_bytes
    });
    let entry = PreparedEntry {
        metadata: metadata.clone(),
        geometry,
        last_used: 0,
    };
    let mut state = PRECOMPUTE_CACHE.lock().unwrap();
    state.clock += 1;
    let clock = state.clock;
    let mut entry = entry;
    entry.last_used = clock;
    state.bytes += total_bytes;
    state.entries.insert(cache_key.to_string(), entry);
    if state.bytes > MAX_PRECOMPUTE_BYTES {
        let mut keys: Vec<(u64, String, usize)> = state
            .entries
            .iter()
            .map(|(k, e)| {
                let grid_bytes = e.metadata.sdf_grid.as_ref().map_or(0, |g| g.nx * g.ny * g.nz * 4);
                let map_bytes: usize = e
                    .metadata
                    .column_maps
                    .iter()
                    .map(|m| m.width * m.height * 4)
                    .sum();
                (e.last_used, k.clone(), grid_bytes + map_bytes)
            })
            .collect();
        keys.sort_by_key(|(used, _, _)| *used);
        for (_, key, bytes) in keys {
            if state.bytes <= MAX_PRECOMPUTE_BYTES || key == cache_key {
                break;
            }
            if state.entries.remove(&key).is_some() {
                state.bytes = state.bytes.saturating_sub(bytes);
            }
        }
    }
    metadata
}

pub fn read_buffer(cache_key: &str, buffer_id: &str) -> Option<Vec<u8>> {
    let mut state = PRECOMPUTE_CACHE.lock().unwrap();
    state.clock += 1;
    let clock = state.clock;
    let entry = state.entries.get_mut(cache_key)?;
    entry.last_used = clock;
    let geometry = entry.geometry.as_ref()?;
    if entry
        .metadata
        .sdf_grid
        .as_ref()
        .is_some_and(|grid| grid.buffer_id == buffer_id)
    {
        return geometry.grid.as_ref().map(|grid| grid.values_bytes());
    }
    let index = entry
        .metadata
        .column_maps
        .iter()
        .position(|map| map.buffer_id == buffer_id)?;
    geometry.column_maps.get(index).map(|map| map.lowest_z_bytes())
}

pub(crate) fn get_query_geometry(cache_key: &str) -> Option<Arc<PreparedGeometry>> {
    let mut state = PRECOMPUTE_CACHE.lock().unwrap();
    state.clock += 1;
    let clock = state.clock;
    let entry = state.entries.get_mut(cache_key)?;
    entry.last_used = clock;
    entry.geometry.clone()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn box_soup() -> Vec<f32> {
        let mut out = Vec::new();
        let (x0, x1, y0, y1, z0, z1) = (0.0f32, 10.0, 0.0, 10.0, 0.0, 2.0);
        let mut tri = |a: [f32; 3], b: [f32; 3], c: [f32; 3]| {
            out.extend_from_slice(&a);
            out.extend_from_slice(&b);
            out.extend_from_slice(&c);
        };
        tri([x0,y0,z1],[x1,y0,z1],[x1,y1,z1]);
        tri([x0,y0,z1],[x1,y1,z1],[x0,y1,z1]);
        tri([x0,y0,z0],[x1,y1,z0],[x1,y0,z0]);
        tri([x0,y0,z0],[x0,y1,z0],[x1,y1,z0]);
        tri([x0,y0,z0],[x0,y0,z1],[x0,y1,z1]);
        tri([x0,y0,z0],[x0,y1,z1],[x0,y1,z0]);
        tri([x1,y0,z0],[x1,y1,z0],[x1,y1,z1]);
        tri([x1,y0,z0],[x1,y1,z1],[x1,y0,z1]);
        tri([x0,y0,z0],[x1,y0,z0],[x1,y0,z1]);
        tri([x0,y0,z0],[x1,y0,z1],[x0,y0,z1]);
        tri([x0,y1,z0],[x0,y1,z1],[x1,y1,z1]);
        tri([x0,y1,z0],[x1,y1,z1],[x1,y1,z0]);
        out
    }

    #[test]
    fn column_map_marks_blocked_columns_only() {
        let soup = box_soup();
        let map = build_column_clearance_map(&soup, 0.98, 0.2).unwrap();
        assert!(map.width > 10 && map.height > 10);
        let mut finite = 0usize;
        let mut infinite = 0usize;
        for z in &map.lowest_z {
            if z.is_finite() { finite += 1; } else { infinite += 1; }
        }
        assert!(finite > 0 && infinite > 0);
    }

    #[test]
    fn cache_reuses_prepared_buffers() {
        let soup = box_soup();
        let request = [ClearanceRequest { clearance_mm: 0.98, cell_mm: 0.2 }];
        let first = get_or_prepare("test-key", "mesh-1", &soup, 0.5, 1, 100_000, 1.0, &request);
        assert!(first.sdf_grid.is_some());
        assert_eq!(first.column_maps.len(), 1);
        let second = get_or_prepare("test-key", "mesh-1", &soup, 0.5, 1, 100_000, 1.0, &request);
        assert_eq!(second.build_ms, first.build_ms, "cache hit must not recompute");
        let grid = second.sdf_grid.as_ref().unwrap();
        let grid_id = grid.buffer_id.clone();
        assert_eq!(read_buffer("test-key", &grid_id).unwrap().len(), grid.nx * grid.ny * grid.nz * 4);
    }

    #[test]
    fn sdf_grid_matches_box_inside_outside() {
        let soup = box_soup();
        let grid = build_signed_distance_grid(&soup, 0.5, 1, 100_000, 1.0).unwrap();
        let cell = grid.cell_size_mm;
        let at = |x: f32, y: f32, z: f32| -> f32 {
            let qx = (x / cell).round() as i32 - grid.min_qx;
            let qy = (y / cell).round() as i32 - grid.min_qy;
            let qz = (z / cell).round() as i32 - grid.min_qz;
            grid.values[(qz as usize * grid.ny + qy as usize) * grid.nx + qx as usize]
        };
        assert!(at(5.0, 5.0, 2.5) > 0.4, "above box is outside");
        assert!(at(5.0, 5.0, 1.0) < 0.0, "inside box is negative");
        assert!(at(-0.5, 5.0, 1.0) > 0.4, "left of box is outside");
    }
}
