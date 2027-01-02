//! Native geometry preprocessing for desktop auto-support.
//!
//! The planner still lives in the web worker, but the expensive geometry work
//! that does not depend on draft state is computed once on the Rust side from
//! the persistent native mesh soup: column-clearance maps and a world-space
//! signed-distance grid that matches the JS SDF cell quantization.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, LazyLock, Mutex};

use bytemuck::cast_slice;
use dragonfruit_mesh_core::bvh::{closest_point_on_triangle, Bvh, BvhGpuLayout};
use dragonfruit_mesh_core::mesh::{IndexedMesh, Vec3};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};

pub mod cone_search;
pub mod contact_tip_cap;
pub mod coverage;
pub mod frame_solver;
pub mod placement_session;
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

struct ColumnMapSource {
    min_x: f32,
    min_y: f32,
    max_x: f32,
    max_y: f32,
    vertex_count: usize,
    vertices: Vec<Vec3>,
}

/// Collect the finite soup corners and their XY bounds once, so every
/// requested clearance map shares the same de-duplicated vertex list and
/// bbox walk.
fn collect_column_map_source(soup: &[f32]) -> Option<ColumnMapSource> {
    if soup.len() < 9 || soup.len() % 3 != 0 {
        return None;
    }
    let vertex_count = soup.len() / 3;
    let scan_chunk = |chunk: &[f32]| -> (f32, f32, f32, f32, Vec<Vec3>) {
        let mut min_x = f32::INFINITY;
        let mut min_y = f32::INFINITY;
        let mut max_x = f32::NEG_INFINITY;
        let mut max_y = f32::NEG_INFINITY;
        let chunk_vertices = chunk.len() / 3;
        let mut seen: HashSet<[u32; 3]> = HashSet::with_capacity((chunk_vertices / 4).max(16));
        let mut vertices = Vec::with_capacity(chunk_vertices / 4);
        for vertex in chunk.chunks_exact(3) {
            let x = vertex[0];
            let y = vertex[1];
            let z = vertex[2];
            if !x.is_finite() || !y.is_finite() || !z.is_finite() {
                continue;
            }
            if x < min_x {
                min_x = x;
            }
            if (x) > max_x {
                max_x = x;
            }
            if y < min_y {
                min_y = y;
            }
            if (y) > max_y {
                max_y = y;
            }
            // Triangle soups repeat shared corners once per incident face;
            // stamping each corner once keeps the same lowest-Z envelope at a
            // fraction of the write traffic.
            if seen.insert([x.to_bits(), y.to_bits(), z.to_bits()]) {
                vertices.push(Vec3::new(x, y, z));
            }
        }
        (min_x, min_y, max_x, max_y, vertices)
    };

    let parts: Vec<(f32, f32, f32, f32, Vec<Vec3>)> = if soup.len() > 30_000 {
        let threads = rayon::current_num_threads().max(1);
        let target_chunks = (threads * 4).max(1);
        let chunk_vertices = (vertex_count / target_chunks).max(2048);
        soup.par_chunks(chunk_vertices * 3)
            .map(scan_chunk)
            .collect()
    } else {
        vec![scan_chunk(soup)]
    };
    let mut min_x = f32::INFINITY;
    let mut min_y = f32::INFINITY;
    let mut max_x = f32::NEG_INFINITY;
    let mut max_y = f32::NEG_INFINITY;
    let mut vertices = Vec::new();
    for (part_min_x, part_min_y, part_max_x, part_max_y, part_vertices) in parts {
        if part_min_x < min_x {
            min_x = part_min_x;
        }
        if part_max_x > max_x {
            max_x = part_max_x;
        }
        if part_min_y < min_y {
            min_y = part_min_y;
        }
        if part_max_y > max_y {
            max_y = part_max_y;
        }
        vertices.extend(part_vertices);
    }
    if !min_x.is_finite() || !min_y.is_finite() || !max_x.is_finite() || !max_y.is_finite() {
        return None;
    }
    Some(ColumnMapSource {
        min_x,
        min_y,
        max_x,
        max_y,
        vertex_count,
        vertices,
    })
}

struct ColumnMapGrid {
    cell: f32,
    ox: f32,
    oy: f32,
    w: usize,
    h: usize,
    cells: usize,
    snap: f32,
}

fn column_map_grid(source: &ColumnMapSource, cell_mm: f32) -> Option<ColumnMapGrid> {
    if !(cell_mm.is_finite() && cell_mm > 0.0) {
        return None;
    }
    let cell = cell_mm;
    let w = ((source.max_x - source.min_x) / cell).ceil() as usize + 2;
    let h = ((source.max_y - source.min_y) / cell).ceil() as usize + 2;
    if w == 0 || h == 0 || w.saturating_mul(h) > 12_000_000 {
        return None;
    }
    let ox = source.min_x - cell;
    let oy = source.min_y - cell;
    let snap = cell * std::f32::consts::FRAC_1_SQRT_2 + 0.02;
    Some(ColumnMapGrid {
        cell,
        ox,
        oy,
        w,
        h,
        cells: w * h,
        snap,
    })
}

struct ColumnMapSpec {
    clearance_mm: f32,
    radius: f32,
    r2: f32,
    rc: i32,
}

impl ColumnMapSpec {
    fn new(clearance_mm: f32, snap: f32, cell: f32) -> Self {
        let radius = (clearance_mm - snap).max(0.01);
        let r2 = radius * radius;
        let rc = (radius / cell).ceil() as i32;
        Self {
            clearance_mm,
            radius,
            r2,
            rc,
        }
    }
}

/// Build every requested clearance map that shares one grid geometry in a
/// single vertex pass. Threads own disjoint Y bands of every output grid, so
/// there are no per-thread full-grid copies and no nested parallelism.
fn build_column_map_group(
    source: &ColumnMapSource,
    grid: &ColumnMapGrid,
    specs: &[ColumnMapSpec],
) -> Vec<ColumnClearanceData> {
    let started = std::time::Instant::now();
    let cell = grid.cell;
    let ox = grid.ox;
    let oy = grid.oy;
    let w = grid.w;
    let h = grid.h;
    let cells = grid.cells;
    if specs.is_empty() {
        return Vec::new();
    }
    let max_rc = specs.iter().map(|spec| spec.rc).max().unwrap_or(0);
    let max_r2 = specs.iter().map(|spec| spec.r2).fold(0.0f32, f32::max);
    let map_count = specs.len();
    let threads = rayon::current_num_threads().max(1);
    let band_count = h.min((threads * 2).max(1)).max(1);
    let band_rows = (h + band_count - 1) / band_count;
    let actual_bands = (h + band_rows - 1) / band_rows;
    let bands: Vec<(usize, usize, Vec<f32>)> = (0..actual_bands)
        .into_par_iter()
        .map(|band_index| {
            let y0 = band_index * band_rows;
            let y1 = (y0 + band_rows).min(h);
            let band_cells = (y1 - y0) * w;
            let mut lowest = vec![f32::INFINITY; map_count * band_cells];
            for vertex in &source.vertices {
                let vx = vertex.x;
                let vy = vertex.y;
                let vz = vertex.z;
                let ix = ((vx - ox) / cell).floor() as i32;
                let iy = ((vy - oy) / cell).floor() as i32;
                let ny0 = (iy - max_rc).max(y0 as i32);
                let ny1 = (iy + max_rc).min(y1 as i32 - 1);
                if ny1 < ny0 {
                    continue;
                }
                let nx0_i = (ix - max_rc).max(0);
                let nx1_i = (ix + max_rc).min(w as i32 - 1);
                if nx1_i < nx0_i {
                    continue;
                }
                let nx0 = nx0_i as usize;
                let nx1 = nx1_i as usize;
                for ny in ny0..=ny1 {
                    let local_y = (ny - y0 as i32) as usize;
                    let dy = oy + ny as f32 * cell - vy;
                    let dy2 = dy * dy;
                    let row = local_y * w;
                    for nx in nx0..=nx1 {
                        let dx = ox + nx as f32 * cell - vx;
                        let lat2 = dx * dx + dy2;
                        if lat2 >= max_r2 {
                            continue;
                        }
                        let at = row + nx;
                        for (map_index, spec) in specs.iter().enumerate() {
                            if lat2 >= spec.r2 {
                                continue;
                            }
                            let candidate = vz - (spec.r2 - lat2).sqrt();
                            let slot = map_index * band_cells + at;
                            if candidate < lowest[slot] {
                                lowest[slot] = candidate;
                            }
                        }
                    }
                }
            }
            (y0, y1, lowest)
        })
        .collect();

    let mut lowest: Vec<Vec<f32>> = specs.iter().map(|_| vec![f32::INFINITY; cells]).collect();
    for (y0, y1, band_lowest) in bands {
        let band_cells = (y1 - y0) * w;
        let dst_start = y0 * w;
        for (map_index, map) in lowest.iter_mut().enumerate() {
            map[dst_start..dst_start + band_cells].copy_from_slice(
                &band_lowest[map_index * band_cells..(map_index + 1) * band_cells],
            );
        }
    }
    let build_ms = started.elapsed().as_secs_f64() * 1000.0;
    specs
        .iter()
        .zip(lowest)
        .map(|(spec, lowest_z)| ColumnClearanceData {
            clearance_mm: spec.clearance_mm,
            cell_mm: cell,
            origin_x: ox,
            origin_y: oy,
            width: w,
            height: h,
            radius_mm: spec.radius,
            vertex_count: source.vertex_count,
            build_ms,
            lowest_z,
        })
        .collect()
}

fn build_column_maps_from_source(
    source: &ColumnMapSource,
    clearances: &[ClearanceRequest],
) -> Vec<Option<ColumnClearanceData>> {
    let mut results: Vec<Option<ColumnClearanceData>> =
        (0..clearances.len()).map(|_| None).collect();
    let mut groups: Vec<(f32, Vec<usize>)> = Vec::new();
    for (index, request) in clearances.iter().enumerate() {
        if !(request.cell_mm.is_finite() && request.cell_mm > 0.0) {
            continue;
        }
        if let Some((_, indices)) = groups
            .iter_mut()
            .find(|(cell, _)| cell.to_bits() == request.cell_mm.to_bits())
        {
            indices.push(index);
        } else {
            groups.push((request.cell_mm, vec![index]));
        }
    }
    for (cell_mm, indices) in groups {
        let Some(grid) = column_map_grid(source, cell_mm) else {
            continue;
        };
        let specs: Vec<ColumnMapSpec> = indices
            .iter()
            .map(|&index| ColumnMapSpec::new(clearances[index].clearance_mm, grid.snap, grid.cell))
            .collect();
        let built = build_column_map_group(source, &grid, &specs);
        for (index, map) in indices.into_iter().zip(built) {
            results[index] = Some(map);
        }
    }
    results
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
    let source = collect_column_map_source(soup)?;
    let request = [ClearanceRequest {
        clearance_mm,
        cell_mm,
    }];
    build_column_maps_from_source(&source, &request)
        .into_iter()
        .next()
        .flatten()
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
    /// Stable identity of the source mesh/precompute entry for thread-local
    /// derived caches (e.g. repeated coverage bridge probes within one run).
    pub cache_id: u64,
    pub cell_size_mm: f32,
    pub mesh: IndexedMesh,
    pub bvh: Bvh,
    pub grid: Option<SdfGridData>,
    pub column_maps: Vec<ColumnClearanceData>,
    pub min: Vec3,
    pub max: Vec3,
    pub determinant_sign: f32,
}

#[derive(Clone, Copy)]
struct NearestSurfaceHit {
    distance_sq: f32,
    face: u32,
    closest: Vec3,
}

#[derive(Clone, Copy)]
struct FaceBounds {
    min: Vec3,
    max: Vec3,
    normal: Vec3,
}

/// Mirror of `Bvh::nearest_triangle_within` that keeps the winning closest
/// point so the sign test does not have to recompute it. The traversal order
/// and pruning tests are identical to the BVH method, so a finite
/// `max_distance` that still contains the nearest triangle returns the exact
/// same face and squared distance as the unbounded query.
fn nearest_surface_within(
    mesh: &IndexedMesh,
    layout: &BvhGpuLayout<'_>,
    face_bounds: &[FaceBounds],
    q: Vec3,
    max_distance: f32,
) -> Option<NearestSurfaceHit> {
    if layout.nodes.is_empty() || max_distance < 0.0 || max_distance.is_nan() {
        return None;
    }
    let max_distance2 = if max_distance.is_infinite() {
        f32::INFINITY
    } else {
        max_distance * max_distance
    };
    let box_distance2 = |index: u32| -> f32 {
        let node = &layout.nodes[index as usize];
        let dx = (node.min[0] - q.x).max(0.0).max(q.x - node.max[0]);
        let dy = (node.min[1] - q.y).max(0.0).max(q.y - node.max[1]);
        let dz = (node.min[2] - q.z).max(0.0).max(q.z - node.max[2]);
        dx * dx + dy * dy + dz * dz
    };
    let root_distance2 = box_distance2(layout.root);
    if root_distance2 > max_distance2 {
        return None;
    }
    let mut best: Option<NearestSurfaceHit> = None;
    // A binary BVH over u32 face indices cannot be deeper than 32 levels, so
    // a 64-entry stack covers every traversal without heap traffic.
    let mut stack = [(0u32, 0.0f32); 64];
    stack[0] = (layout.root, root_distance2);
    let mut depth = 1usize;
    while depth > 0 {
        depth -= 1;
        let (index, node_distance2) = stack[depth];
        if node_distance2 > max_distance2 {
            continue;
        }
        if let Some(best) = &best {
            if node_distance2 >= best.distance_sq {
                continue;
            }
        }
        let node = &layout.nodes[index as usize];
        if node.b & layout.leaf_flag != 0 {
            let start = node.a as usize;
            let count = (node.b & !layout.leaf_flag) as usize;
            for &face in &layout.faces[start..start + count] {
                let bounds = &face_bounds[face as usize];
                let dx = (bounds.min.x - q.x).max(0.0).max(q.x - bounds.max.x);
                let dy = (bounds.min.y - q.y).max(0.0).max(q.y - bounds.max.y);
                let dz = (bounds.min.z - q.z).max(0.0).max(q.z - bounds.max.z);
                let face_distance2 = dx * dx + dy * dy + dz * dz;
                if face_distance2 > max_distance2
                    || best
                        .as_ref()
                        .is_some_and(|hit| face_distance2 >= hit.distance_sq)
                {
                    continue;
                }
                let [a, b, c] = mesh.tri_positions(face);
                let closest = closest_point_on_triangle(q, a, b, c);
                let d = q.sub(closest);
                let distance2 = d.dot(d);
                if distance2 <= max_distance2
                    && best.as_ref().is_none_or(|hit| distance2 < hit.distance_sq)
                {
                    best = Some(NearestSurfaceHit {
                        distance_sq: distance2,
                        face,
                        closest,
                    });
                }
            }
        } else {
            let da = box_distance2(node.a);
            let db = box_distance2(node.b);
            // Push the farther child first so the nearer subtree narrows the
            // current best before the farther one is visited, as in the BVH.
            if da <= db {
                if db <= max_distance2 {
                    stack[depth] = (node.b, db);
                    depth += 1;
                }
                if da <= max_distance2 {
                    stack[depth] = (node.a, da);
                    depth += 1;
                }
            } else {
                if da <= max_distance2 {
                    stack[depth] = (node.a, da);
                    depth += 1;
                }
                if db <= max_distance2 {
                    stack[depth] = (node.b, db);
                    depth += 1;
                }
            }
        }
    }
    best
}

fn signed_distance_from_hit(q: Vec3, det_sign: f32, hit: NearestSurfaceHit, normal: Vec3) -> f32 {
    let mut distance = hit.distance_sq.sqrt();
    if distance > 1e-6 {
        let delta = q.sub(hit.closest);
        if delta.dot(normal) * det_sign < 0.0 {
            distance = -distance;
        }
    }
    distance
}

#[cfg(test)]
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

/// Weld raw corner positions (9 f32 per triangle) into an indexed mesh.
pub(crate) fn weld_corner_mesh(positions: &[f32], merge_epsilon: f32) -> IndexedMesh {
    IndexedMesh::weld_corners(
        positions.len() / 3,
        |i| Vec3::new(positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]),
        merge_epsilon,
    )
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
    let mesh = weld_corner_mesh(soup, 1e-5);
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
        if p.x < min_x {
            min_x = p.x;
        }
        if p.y < min_y {
            min_y = p.y;
        }
        if p.z < min_z {
            min_z = p.z;
        }
        if p.x > max_x {
            max_x = p.x;
        }
        if p.y > max_y {
            max_y = p.y;
        }
        if p.z > max_z {
            max_z = p.z;
        }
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
    let layout = bvh.gpu_layout();
    let face_bounds: Vec<FaceBounds> = mesh
        .triangles
        .par_iter()
        .enumerate()
        .map(|(face, _)| {
            let [a, b, c] = mesh.tri_positions(face as u32);
            let normal = b.sub(a).cross(c.sub(a));
            FaceBounds {
                min: a.min(b).min(c),
                max: a.max(b).max(c),
                normal,
            }
        })
        .collect();
    let rows = ny * nz;
    let threads = rayon::current_num_threads().max(1);
    // One task per few rows: keeps scheduling cheap on large grids while
    // staying fine-grained enough to fill every core on small planes.
    let chunk_rows = (rows / (threads * 4)).max(1);
    let chunk_cells = nx.saturating_mul(chunk_rows).max(nx);
    let mut values = vec![0.0f32; total];
    values
        .par_chunks_mut(chunk_cells)
        .enumerate()
        .for_each(|(chunk_index, chunk)| {
            let first_row = chunk_index * chunk_rows;
            let mut carry: Option<Vec3> = None;
            for (local_row, row) in chunk.chunks_exact_mut(nx).enumerate() {
                let row_index = first_row + local_row;
                let iz = row_index / ny;
                let iy = row_index % ny;
                if iy == 0 {
                    carry = None;
                }
                let z = (min_qz + iz as i32) as f32 * cell;
                let y = (min_qy + iy as i32) as f32 * cell;
                let mut previous_closest = carry;
                let forward = row_index % 2 == 0;
                let mut visit = |ix: usize, row: &mut [f32]| {
                    let x = (min_qx + ix as i32) as f32 * cell;
                    let q = Vec3::new(x, y, z);
                    // Distance to any point on the mesh (the previous cell's
                    // closest point) is a valid upper bound on this cell's
                    // nearest distance. A finite bound prunes BVH branches
                    // above it without changing which triangle wins.
                    let bound = match previous_closest {
                        Some(previous) => {
                            let delta = q.sub(previous);
                            (delta.dot(delta).sqrt() * 1.0001) + 1e-4
                        }
                        None => f32::INFINITY,
                    };
                    let mut hit = nearest_surface_within(mesh, &layout, &face_bounds, q, bound);
                    if hit.is_none() && bound.is_finite() {
                        hit = nearest_surface_within(mesh, &layout, &face_bounds, q, f32::INFINITY);
                    }
                    row[ix] = match hit {
                        Some(found) => {
                            previous_closest = Some(found.closest);
                            signed_distance_from_hit(
                                q,
                                det_sign,
                                found,
                                face_bounds[found.face as usize].normal,
                            )
                        }
                        None => f32::INFINITY,
                    };
                };
                if forward {
                    for ix in 0..nx {
                        visit(ix, row);
                    }
                } else {
                    for ix in (0..nx).rev() {
                        visit(ix, row);
                    }
                }
                carry = previous_closest;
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
        let mesh = weld_corner_mesh(soup, 1e-5);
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
    let built_maps: Vec<ColumnClearanceData> = if clearances.is_empty() {
        Vec::new()
    } else {
        collect_column_map_source(soup)
            .map(|source| {
                build_column_maps_from_source(&source, clearances)
                    .into_iter()
                    .flatten()
                    .collect()
            })
            .unwrap_or_default()
    };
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
    let cache_id = {
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        std::hash::Hash::hash(cache_key, &mut hasher);
        std::hash::Hasher::finish(&hasher)
    };
    let geometry = built_mesh.map(|(mesh, bvh, min, max)| {
        Arc::new(PreparedGeometry {
            cache_id,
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
                let grid_bytes = e
                    .metadata
                    .sdf_grid
                    .as_ref()
                    .map_or(0, |g| g.nx * g.ny * g.nz * 4);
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
    geometry
        .column_maps
        .get(index)
        .map(|map| map.lowest_z_bytes())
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
        tri([x0, y0, z1], [x1, y0, z1], [x1, y1, z1]);
        tri([x0, y0, z1], [x1, y1, z1], [x0, y1, z1]);
        tri([x0, y0, z0], [x1, y1, z0], [x1, y0, z0]);
        tri([x0, y0, z0], [x0, y1, z0], [x1, y1, z0]);
        tri([x0, y0, z0], [x0, y0, z1], [x0, y1, z1]);
        tri([x0, y0, z0], [x0, y1, z1], [x0, y1, z0]);
        tri([x1, y0, z0], [x1, y1, z0], [x1, y1, z1]);
        tri([x1, y0, z0], [x1, y1, z1], [x1, y0, z1]);
        tri([x0, y0, z0], [x1, y0, z0], [x1, y0, z1]);
        tri([x0, y0, z0], [x1, y0, z1], [x0, y0, z1]);
        tri([x0, y1, z0], [x0, y1, z1], [x1, y1, z1]);
        tri([x0, y1, z0], [x1, y1, z1], [x1, y1, z0]);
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
            if z.is_finite() {
                finite += 1;
            } else {
                infinite += 1;
            }
        }
        assert!(finite > 0 && infinite > 0);
    }

    #[test]
    fn cache_reuses_prepared_buffers() {
        let soup = box_soup();
        let request = [ClearanceRequest {
            clearance_mm: 0.98,
            cell_mm: 0.2,
        }];
        let first = get_or_prepare("test-key", "mesh-1", &soup, 0.5, 1, 100_000, 1.0, &request);
        assert!(first.sdf_grid.is_some());
        assert_eq!(first.column_maps.len(), 1);
        let second = get_or_prepare("test-key", "mesh-1", &soup, 0.5, 1, 100_000, 1.0, &request);
        assert_eq!(
            second.build_ms, first.build_ms,
            "cache hit must not recompute"
        );
        let grid = second.sdf_grid.as_ref().unwrap();
        let grid_id = grid.buffer_id.clone();
        assert_eq!(
            read_buffer("test-key", &grid_id).unwrap().len(),
            grid.nx * grid.ny * grid.nz * 4
        );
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

    #[test]
    fn sdf_grid_bounded_traversal_matches_reference_bvh_exactly() {
        let mut soup = box_soup();
        // Second, smaller box offset in X/Y/Z so the BVH has disjoint
        // subtrees and every row/plane crosses empty space.
        for chunk in box_soup().chunks_exact(3) {
            soup.push(14.0 + chunk[0] * 0.5);
            soup.push(2.0 + chunk[1] * 0.6);
            soup.push(1.0 + chunk[2] * 1.0);
        }
        let mesh = weld_corner_mesh(&soup, 1e-5);
        let bvh = Bvh::build(&mesh);
        for det_sign in [1.0f32, -1.0f32] {
            let grid = build_signed_distance_grid_from_mesh(&mesh, &bvh, 0.4, 1, 200_000, det_sign)
                .expect("grid fits");
            let cell = grid.cell_size_mm;
            for iz in 0..grid.nz {
                for iy in 0..grid.ny {
                    for ix in 0..grid.nx {
                        let q = Vec3::new(
                            (grid.min_qx + ix as i32) as f32 * cell,
                            (grid.min_qy + iy as i32) as f32 * cell,
                            (grid.min_qz + iz as i32) as f32 * cell,
                        );
                        let expected = quantized_signed_distance(&mesh, &bvh, q, det_sign);
                        let got = grid.values[(iz * grid.ny + iy) * grid.nx + ix];
                        assert_eq!(
                            got.to_bits(),
                            expected.to_bits(),
                            "det={det_sign} cell=({ix},{iy},{iz}) q=({},{},{}) got={got} expected={expected}",
                            q.x,
                            q.y,
                            q.z
                        );
                    }
                }
            }
        }
        assert!(
            build_signed_distance_grid(&soup, 0.5, 1, 100, 1.0).is_none(),
            "max_cells still bounds allocation"
        );
    }

    fn reference_column_map(
        soup: &[f32],
        clearance_mm: f32,
        cell_mm: f32,
    ) -> Option<ColumnClearanceData> {
        let cell = if cell_mm.is_finite() && cell_mm > 0.0 {
            cell_mm
        } else {
            return None;
        };
        if soup.len() < 9 || soup.len() % 3 != 0 {
            return None;
        }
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
            if x < min_x {
                min_x = x;
            }
            if x > max_x {
                max_x = x;
            }
            if y < min_y {
                min_y = y;
            }
            if y > max_y {
                max_y = y;
            }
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
        let mut lowest = vec![f32::INFINITY; cells];
        let mut seen: HashSet<[u32; 3]> = HashSet::new();
        for vertex in soup.chunks_exact(3) {
            let vx = vertex[0];
            let vy = vertex[1];
            let vz = vertex[2];
            if !vx.is_finite() || !vy.is_finite() || !vz.is_finite() {
                continue;
            }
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
        Some(ColumnClearanceData {
            clearance_mm,
            cell_mm: cell,
            origin_x: ox,
            origin_y: oy,
            width: w,
            height: h,
            radius_mm: radius,
            vertex_count,
            build_ms: 0.0,
            lowest_z: lowest,
        })
    }

    #[test]
    fn column_map_group_matches_original_stamp_exactly() {
        let mut soup = box_soup();
        for _ in 0..1200 {
            soup.extend_from_slice(&box_soup());
        }
        let requests = [
            ClearanceRequest {
                clearance_mm: 0.98,
                cell_mm: 0.2,
            },
            ClearanceRequest {
                clearance_mm: 1.4,
                cell_mm: 0.2,
            },
            ClearanceRequest {
                clearance_mm: 0.7,
                cell_mm: 0.5,
            },
        ];
        let source = collect_column_map_source(&soup).expect("source");
        let built = build_column_maps_from_source(&source, &requests);
        assert_eq!(built.len(), requests.len());
        for (request, map) in requests.iter().zip(built) {
            let map = map.expect("map");
            let expected =
                reference_column_map(&soup, request.clearance_mm, request.cell_mm).unwrap();
            assert_eq!(map.clearance_mm.to_bits(), expected.clearance_mm.to_bits());
            assert_eq!(map.cell_mm.to_bits(), expected.cell_mm.to_bits());
            assert_eq!(map.origin_x.to_bits(), expected.origin_x.to_bits());
            assert_eq!(map.origin_y.to_bits(), expected.origin_y.to_bits());
            assert_eq!(map.width, expected.width);
            assert_eq!(map.height, expected.height);
            assert_eq!(map.radius_mm.to_bits(), expected.radius_mm.to_bits());
            assert_eq!(map.vertex_count, expected.vertex_count);
            assert_eq!(map.lowest_z.len(), expected.lowest_z.len());
            for (index, (got, want)) in map.lowest_z.iter().zip(&expected.lowest_z).enumerate() {
                assert_eq!(
                    got.to_bits(),
                    want.to_bits(),
                    "clearance={} cell={} index={index} got={got} want={want}",
                    request.clearance_mm,
                    request.cell_mm
                );
            }
        }
        assert!(build_column_clearance_map(&soup, 0.98, 0.0).is_none());
        assert!(build_column_clearance_map(&soup, 0.98, f32::NAN).is_none());
        assert!(build_column_clearance_map(&[0.0; 8], 0.98, 0.2).is_none());
        assert!(build_column_clearance_map(&[f32::NAN; 9], 0.98, 0.2).is_none());
    }
}
