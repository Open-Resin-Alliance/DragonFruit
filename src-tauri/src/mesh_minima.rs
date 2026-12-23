//! Standalone mesh local-minima scanner (Islands PoC).
//!
//! Extracted from the experimental Support Painter
//! (`aaron/ag-exp-support-painter-alt` `support_painter.rs`) WITHOUT the rest of
//! that engine: no model cache, no half-edge topology, no curvatures, no
//! Dijkstra/brush proposals, no ROIs. It returns plain world-space coordinates
//! (like the voxel island system), to be classified and rendered as green minima
//! pucks. Stateless: one IPC call welds the soup, computes face normals, walks
//! the vertex adjacency graph, and returns the surviving minima.

use dragonfruit_islands::{
    model::{Connectivity, GridRef, IslandScanJob, IslandScanResult, RleMask, SubVolumeBranch},
    pipeline::{
        rescan_verification_layers, run_island_scan, run_island_scan_from_mask_layers,
        run_island_scan_from_verification_layer_results, VerificationLayerResult,
    },
    rasterize::rasterize_for_island_scan,
    stream::{rasterize_island_scan_masks, run_island_scan_streaming},
};
use dragonfruit_mesh_repair::{core::mesh::Vec3, IndexedMesh};
use dragonfruit_slicing_engine::geometry::{parse_triangles, Triangle};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::cell::RefCell;
use std::cmp::Ordering;
use std::collections::{BinaryHeap, HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::Emitter;

use crate::overhang;

const PLATEAU_EPS_MM: f32 = 1e-5;
const MAX_PLATEAU_VERTS: usize = 4;
const MAX_PLATEAU_XY_MM: f32 = 0.60;
const MAX_FLOOD_VISITED: usize = 16_384;
const MAX_FLOOD_XY_MM: f32 = 2.50;
const EARLY_PROMINENCE_CAP_MM: f32 = 1.50;

/// A detected local vertical minimum: a vertex whose Z is strictly below all its
/// graph neighbours, surviving the down-facing / even-odd interior and thin-air-gap filters.
#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct LocalMinimum {
    pub vertex_index: u32,
    pub position: Vec3,
    pub seed_triangle_id: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub persistence_mm: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub basin_area_mm2: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prominence_mm: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub escape_height_mm: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lateral_wall_dist_mm: Option<f32>,
}

pub struct AdjacencyList {
    pub offsets: Vec<usize>,
    pub targets: Vec<u32>,
}

impl AdjacencyList {
    /// Builds CSR adjacency list from watertight indexed mesh.
    /// Incurs exactly 4 heap allocations total.
    pub fn build(mesh: &IndexedMesh) -> Self {
        let tri_count = mesh.triangle_count();
        let vert_count = mesh.vertex_count();

        // 1. Collect all half-edges (6 per triangle)
        let mut edges = Vec::with_capacity(tri_count * 6);
        for fi in 0..tri_count {
            let tri = mesh.triangles[fi];
            let u = tri[0];
            let v = tri[1];
            let w = tri[2];
            edges.push((u, v));
            edges.push((u, w));
            edges.push((v, u));
            edges.push((v, w));
            edges.push((w, u));
            edges.push((w, v));
        }

        // 2. Sort and deduplicate to get unique undirected graph edges
        edges.sort_unstable();
        edges.dedup();

        // 3. Populate CSR offset and target vectors
        let mut offsets = vec![0; vert_count + 1];
        let mut targets = Vec::with_capacity(edges.len());

        let mut current_v = 0;
        for &(u, v) in &edges {
            while current_v < u as usize {
                current_v += 1;
                offsets[current_v] = targets.len();
            }
            targets.push(v);
        }
        while current_v < vert_count {
            current_v += 1;
            offsets[current_v] = targets.len();
        }

        Self { offsets, targets }
    }

    /// Retrieve neighbor slice for a given vertex. Zero allocations.
    #[inline]
    pub fn neighbors(&self, u: usize) -> &[u32] {
        let start = self.offsets[u];
        let end = self.offsets[u + 1];
        &self.targets[start..end]
    }
}

#[derive(Copy, Clone, PartialEq)]
struct FloodNode {
    max_z: f32,
    v: u32,
    depth: u16,
}

impl Eq for FloodNode {}

impl Ord for FloodNode {
    fn cmp(&self, other: &Self) -> Ordering {
        other
            .max_z
            .partial_cmp(&self.max_z)
            .unwrap_or(Ordering::Equal)
            .then_with(|| other.v.cmp(&self.v))
    }
}

impl PartialOrd for FloodNode {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

pub struct ThreadLocalScanContext {
    visited_generation: Vec<u32>, // matches size: vert_count
    current_generation: u32,
    queue: Vec<u32>,
    next_ring: Vec<u32>,
    result_neighbors: Vec<u32>,
    plateau: Vec<u32>,
    flood_gen: Vec<u32>,
    flood_gen_counter: u32,
    flood_best_max_z: Vec<f32>,
    flood_heap: BinaryHeap<FloodNode>,
}

impl ThreadLocalScanContext {
    pub fn new(vert_count: usize) -> Self {
        Self {
            visited_generation: vec![0; vert_count],
            current_generation: 0,
            queue: Vec::with_capacity(32),
            next_ring: Vec::with_capacity(32),
            result_neighbors: Vec::with_capacity(64),
            plateau: Vec::with_capacity(MAX_PLATEAU_VERTS),
            flood_gen: vec![0; vert_count],
            flood_gen_counter: 0,
            flood_best_max_z: vec![f32::INFINITY; vert_count],
            flood_heap: BinaryHeap::with_capacity(64),
        }
    }

    /// Reset generation counters if overflow is reached
    fn reset_if_needed(&mut self) {
        if self.current_generation == u32::MAX {
            self.visited_generation.fill(0);
            self.current_generation = 0;
        }
        if self.flood_gen_counter == u32::MAX {
            self.flood_gen.fill(0);
            self.flood_gen_counter = 0;
        }
    }

    pub fn ensure_capacity(&mut self, vert_count: usize) {
        if self.visited_generation.len() < vert_count {
            self.visited_generation.resize(vert_count, 0);
        }
        if self.flood_gen.len() < vert_count {
            self.flood_gen.resize(vert_count, 0);
        }
        if self.flood_best_max_z.len() < vert_count {
            self.flood_best_max_z.resize(vert_count, f32::INFINITY);
        }
    }

    /// Traverse and extract k-ring neighbors without heap allocation
    pub fn get_k_ring_neighbors(&mut self, vi: usize, k: usize, adj: &AdjacencyList) -> &[u32] {
        self.reset_if_needed();
        self.current_generation += 1;
        let gen = self.current_generation;

        self.queue.clear();
        self.next_ring.clear();
        self.result_neighbors.clear();

        self.queue.push(vi as u32);
        self.visited_generation[vi] = gen;

        for _ in 0..k {
            self.next_ring.clear();
            for &u in &self.queue {
                let neighbors = adj.neighbors(u as usize);
                for &neighbor in neighbors {
                    let n_idx = neighbor as usize;
                    if self.visited_generation[n_idx] != gen {
                        self.visited_generation[n_idx] = gen;
                        self.next_ring.push(neighbor);
                        self.result_neighbors.push(neighbor);
                    }
                }
            }
            if self.next_ring.is_empty() {
                break;
            }
            std::mem::swap(&mut self.queue, &mut self.next_ring);
        }

        &self.result_neighbors
    }
}

thread_local! {
    static SCAN_CONTEXT: RefCell<Option<ThreadLocalScanContext>> = RefCell::new(None);
}

fn scan_minima_internal(
    mesh: &IndexedMesh,
    k: Option<usize>,
    layer_height_mm: Option<f32>,
) -> Vec<LocalMinimum> {
    let tri_count = mesh.triangle_count();
    let vert_count = mesh.vertex_count();
    if tri_count == 0 || vert_count == 0 {
        return Vec::new();
    }

    let mut normals = Vec::with_capacity(tri_count);
    for fi in 0..tri_count {
        normals.push(mesh.tri_normal(fi as u32));
    }

    let adj = AdjacencyList::build(mesh);
    let mut vert_to_face = vec![u32::MAX; vert_count];
    for fi in 0..tri_count {
        let tri = mesh.triangles[fi];
        let face_id = fi as u32;
        for &u in &tri {
            vert_to_face[u as usize] = face_id;
        }
    }

    let bvh = dragonfruit_mesh_repair::core::bvh::Bvh::build(mesh);
    let k_val = k.unwrap_or(2);
    let lh = layer_height_mm.unwrap_or(0.05).max(0.01);
    let max_plateau_xy_sq = MAX_PLATEAU_XY_MM * MAX_PLATEAU_XY_MM;
    let max_flood_xy_sq = MAX_FLOOD_XY_MM * MAX_FLOOD_XY_MM;
    let down = Vec3::new(0.0, 0.0, -1.0);

    let minima: Vec<LocalMinimum> = (0..vert_count)
        .into_par_iter()
        .filter_map(|vi| {
            SCAN_CONTEXT.with(|cell| {
                let mut borrow = cell.borrow_mut();
                let ctx = borrow.get_or_insert_with(|| ThreadLocalScanContext::new(vert_count));
                ctx.ensure_capacity(vert_count);

                let pos_i = mesh.positions[vi];
                let z_i = pos_i.z;

                // Fast-path: strict k-ring minimum (never reject smooth rounded tips via plateau checks).
                if ctx.get_k_ring_neighbors(vi, k_val, &adj).is_empty() {
                    return None;
                }
                let is_strict = ctx
                    .result_neighbors
                    .iter()
                    .all(|&n| mesh.positions[n as usize].z > z_i);

                ctx.plateau.clear();
                ctx.plateau.push(vi as u32);
                let mut min_plateau_z = z_i;
                let mut max_plateau_z = z_i;
                if !is_strict {
                    let mut p_cursor = 0;
                    while p_cursor < ctx.plateau.len() {
                        let u = ctx.plateau[p_cursor] as usize;
                        p_cursor += 1;
                        for &w in adj.neighbors(u) {
                            let w_idx = w as usize;
                            let pz = mesh.positions[w_idx].z;
                            if pz < z_i - PLATEAU_EPS_MM {
                                return None;
                            }
                            if (pz - z_i).abs() <= PLATEAU_EPS_MM && !ctx.plateau.contains(&w) {
                                let new_min = min_plateau_z.min(pz);
                                let new_max = max_plateau_z.max(pz);
                                if new_max - new_min <= PLATEAU_EPS_MM {
                                    if ctx.plateau.len() >= MAX_PLATEAU_VERTS {
                                        return None;
                                    }
                                    ctx.plateau.push(w);
                                    min_plateau_z = new_min;
                                    max_plateau_z = new_max;
                                } else if pz < min_plateau_z {
                                    return None;
                                }
                            } else if pz < min_plateau_z {
                                return None;
                            }
                        }
                    }

                    for (idx_a, &va) in ctx.plateau.iter().enumerate() {
                        let pa = mesh.positions[va as usize];
                        for &vb in &ctx.plateau[(idx_a + 1)..] {
                            let pb = mesh.positions[vb as usize];
                            let dx = pb.x - pa.x;
                            let dy = pb.y - pa.y;
                            if dx * dx + dy * dy > max_plateau_xy_sq {
                                return None;
                            }
                        }
                    }

                    let p_len = ctx.plateau.len();
                    let mut p_verts = [0u32; MAX_PLATEAU_VERTS];
                    p_verts[..p_len].copy_from_slice(&ctx.plateau[..p_len]);

                    let mut canonical_vi = p_verts[0];
                    for &v in &p_verts[1..p_len] {
                        let ord = mesh.positions[v as usize]
                            .z
                            .total_cmp(&mesh.positions[canonical_vi as usize].z)
                            .then_with(|| v.cmp(&canonical_vi));
                        if ord == Ordering::Less {
                            canonical_vi = v;
                        }
                    }
                    if vi as u32 != canonical_vi {
                        return None;
                    }

                    for &u in &p_verts[..p_len] {
                        for &neighbor in ctx.get_k_ring_neighbors(u as usize, k_val, &adj) {
                            if !p_verts[..p_len].contains(&neighbor)
                                && mesh.positions[neighbor as usize].z
                                    <= max_plateau_z + PLATEAU_EPS_MM
                            {
                                return None;
                            }
                        }
                    }
                }

                // Minimax flood-up to compute topographic Z prominence_mm.
                let min_plateau_vi =
                    ctx.plateau.iter().copied().min().unwrap_or(vi as u32) as usize;
                ctx.reset_if_needed();
                ctx.flood_gen_counter += 1;
                let fgen = ctx.flood_gen_counter;
                ctx.flood_heap.clear();
                for &p in &ctx.plateau {
                    let p_idx = p as usize;
                    ctx.flood_gen[p_idx] = fgen;
                    ctx.flood_best_max_z[p_idx] = min_plateau_z;
                    ctx.flood_heap.push(FloodNode {
                        max_z: min_plateau_z,
                        v: p,
                        depth: 0,
                    });
                }

                let mut visited_count = 0usize;
                let mut highest_seen_z = min_plateau_z;
                let mut escape: Option<f32> = None;
                let mut hit_early_cap = false;

                while let Some(node) = ctx.flood_heap.pop() {
                    let u_idx = node.v as usize;
                    if node.max_z > ctx.flood_best_max_z[u_idx] + 1e-6 {
                        continue;
                    }
                    if node.max_z - min_plateau_z >= EARLY_PROMINENCE_CAP_MM {
                        hit_early_cap = true;
                        break;
                    }
                    let pos_u = mesh.positions[u_idx];
                    if node.depth > 0 {
                        highest_seen_z = highest_seen_z.max(pos_u.z);
                        let is_plateau = ctx.plateau.contains(&node.v);
                        if !is_plateau
                            && (pos_u.z < min_plateau_z - PLATEAU_EPS_MM
                                || (node.max_z > max_plateau_z + PLATEAU_EPS_MM
                                    && (pos_u.z - min_plateau_z).abs() <= PLATEAU_EPS_MM
                                    && u_idx < min_plateau_vi))
                        {
                            escape = Some((node.max_z - min_plateau_z).max(0.0));
                            break;
                        }
                    }

                    visited_count += 1;
                    if visited_count >= MAX_FLOOD_VISITED {
                        break;
                    }

                    for &w in adj.neighbors(u_idx) {
                        let w_idx = w as usize;
                        let pos_w = mesh.positions[w_idx];
                        if node.depth >= 1 {
                            let dx = pos_w.x - pos_i.x;
                            let dy = pos_w.y - pos_i.y;
                            if dx * dx + dy * dy > max_flood_xy_sq {
                                continue;
                            }
                        }
                        let next_max_z = node.max_z.max(pos_w.z);
                        let seen_better = ctx.flood_gen[w_idx] == fgen
                            && ctx.flood_best_max_z[w_idx] <= next_max_z + 1e-6;
                        if seen_better {
                            continue;
                        }
                        ctx.flood_gen[w_idx] = fgen;
                        ctx.flood_best_max_z[w_idx] = next_max_z;
                        ctx.flood_heap.push(FloodNode {
                            max_z: next_max_z,
                            v: w,
                            depth: node.depth.saturating_add(1),
                        });
                    }
                }

                let prom = if let Some(esc) = escape {
                    esc
                } else if hit_early_cap {
                    EARLY_PROMINENCE_CAP_MM
                } else {
                    (highest_seen_z - min_plateau_z).max(0.0)
                };

                // Signed downward winding filters vertices enclosed inside solid
                // shells or concave pockets, then prune unreachable thin air gaps.
                let perturbed_orig =
                    Vec3::new(pos_i.x + 1.123e-5, pos_i.y + 2.456e-5, pos_i.z - 1e-4);
                let exits = bvh.ray_hit_count_with_filter(mesh, perturbed_orig, down, &|fi| {
                    normals[fi as usize].z < 0.0
                });
                let entries = bvh.ray_hit_count_with_filter(mesh, perturbed_orig, down, &|fi| {
                    normals[fi as usize].z > 0.0
                });
                let keep = if exits > entries {
                    false
                } else {
                    let gap_orig =
                        Vec3::new(pos_i.x + 1.123e-5, pos_i.y + 2.456e-5, pos_i.z - 5e-3);
                    !crate::overhang::is_unreachable_thin_air_gap(&bvh, mesh, gap_orig, lh)
                };

                if keep {
                    Some(LocalMinimum {
                        vertex_index: vi as u32,
                        position: pos_i,
                        seed_triangle_id: vert_to_face[vi],
                        persistence_mm: None,
                        basin_area_mm2: None,
                        prominence_mm: Some(prom),
                        escape_height_mm: None,
                        lateral_wall_dist_mm: None,
                    })
                } else {
                    None
                }
            })
        })
        .collect();

    // A welded surface has a handful of basins per island; one minima per dozen
    // vertices means the soup did not weld.
    if vert_count > 1000 && minima.len() * 8 > vert_count {
        log::warn!(
            "[islands-combined] {} minima from {} vertices ({} triangles) — the mesh looks unwelded; islands will be per-triangle",
            minima.len(),
            vert_count,
            tri_count,
        );
    }
    minima
}

/// Tauri IPC command: weld a world-space triangle soup (9 floats per triangle)
/// and return all local vertical minima. Stateless — no model cache (the cache
/// in the original only served the dropped brush-proposal feature).
#[tauri::command]
pub async fn scan_mesh_minima(
    positions: Vec<f32>,
    k: Option<usize>,
) -> Result<Vec<LocalMinimum>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mesh = IndexedMesh::from_triangle_soup(&positions, 1e-5);
        let tri_count = mesh.triangle_count();
        let vert_count = mesh.vertex_count();

        let local_minima = scan_minima_internal(&mesh, k, None);

        log::info!(
            "[mesh-minima] scan complete: {} minima from {} vertices / {} triangles",
            local_minima.len(),
            vert_count,
            tri_count,
        );
        Ok(local_minima)
    })
    .await
    .map_err(|e| format!("Minima scan task panicked: {e}"))?
}

fn load_and_transform_mesh(
    file_path: &str,
    matrix: [f32; 16],
    center: [f32; 3],
) -> Result<IndexedMesh, String> {
    let path = std::path::Path::new(file_path);
    let mut mesh = dragonfruit_mesh_repair::io::load_mesh_from_path(path)
        .map_err(|e| format!("Failed to load mesh from path {}: {:?}", file_path, e))?;

    // Replicate exactly what `processGeometry` + `prepareWorldGeom` do on the
    // frontend so sideload and fallback produce identical world positions and
    // thus identical triangleIds. `processGeometry` normalizes: center X/Z and
    // set bottom (minY) to 0 via `translate(-preCenter.x, -preBBox.min.y,
    // -preCenter.z)`. `prepareWorldGeom` then does `translate(-center2)` where
    // `center2` is the bbox center of that normalized geometry, then
    // `applyMatrix4(matrix)`. The old code did `matrix*(p - center)` where
    // `center` was already the normalized geometry's center, missing the
    // processGeometry offset and causing a world-space shift.
    // Compute the same two-step centering from the raw file bbox.
    let mut pre_min = Vec3::new(f32::INFINITY, f32::INFINITY, f32::INFINITY);
    let mut pre_max = Vec3::new(f32::NEG_INFINITY, f32::NEG_INFINITY, f32::NEG_INFINITY);
    for p in &mesh.positions {
        pre_min.x = pre_min.x.min(p.x);
        pre_min.y = pre_min.y.min(p.y);
        pre_min.z = pre_min.z.min(p.z);
        pre_max.x = pre_max.x.max(p.x);
        pre_max.y = pre_max.y.max(p.y);
        pre_max.z = pre_max.z.max(p.z);
    }
    let pre_center = Vec3::new(
        (pre_min.x + pre_max.x) * 0.5,
        (pre_min.y + pre_max.y) * 0.5,
        (pre_min.z + pre_max.z) * 0.5,
    );
    // First normalization (processGeometry): center X/Z, bottom Y to 0.
    for pos in &mut mesh.positions {
        pos.x -= pre_center.x;
        pos.y -= pre_min.y;
        pos.z -= pre_center.z;
    }
    // Second centering (prepareWorldGeom): fully center the normalized mesh.
    let mut norm_min = Vec3::new(f32::INFINITY, f32::INFINITY, f32::INFINITY);
    let mut norm_max = Vec3::new(f32::NEG_INFINITY, f32::NEG_INFINITY, f32::NEG_INFINITY);
    for p in &mesh.positions {
        norm_min.x = norm_min.x.min(p.x);
        norm_min.y = norm_min.y.min(p.y);
        norm_min.z = norm_min.z.min(p.z);
        norm_max.x = norm_max.x.max(p.x);
        norm_max.y = norm_max.y.max(p.y);
        norm_max.z = norm_max.z.max(p.z);
    }
    let norm_center = Vec3::new(
        (norm_min.x + norm_max.x) * 0.5,
        (norm_min.y + norm_max.y) * 0.5,
        (norm_min.z + norm_max.z) * 0.5,
    );
    apply_transform_and_winding(
        &mut mesh,
        matrix,
        Some([norm_center.x, norm_center.y, norm_center.z]),
    );
    let _ = center;
    Ok(mesh)
}

fn apply_transform_and_winding(
    mesh: &mut IndexedMesh,
    matrix: [f32; 16],
    center: Option<[f32; 3]>,
) {
    if let Some(c) = center {
        for pos in &mut mesh.positions {
            pos.x -= c[0];
            pos.y -= c[1];
            pos.z -= c[2];
        }
    }
    for pos in &mut mesh.positions {
        let x = matrix[0] * pos.x + matrix[4] * pos.y + matrix[8] * pos.z + matrix[12];
        let y = matrix[1] * pos.x + matrix[5] * pos.y + matrix[9] * pos.z + matrix[13];
        let z = matrix[2] * pos.x + matrix[6] * pos.y + matrix[10] * pos.z + matrix[14];
        let w = matrix[3] * pos.x + matrix[7] * pos.y + matrix[11] * pos.z + matrix[15];

        if w.abs() > 1e-6 {
            pos.x = x / w;
            pos.y = y / w;
            pos.z = z / w;
        } else {
            pos.x = x;
            pos.y = y;
            pos.z = z;
        }
    }
    let det3 = matrix[0] * (matrix[5] * matrix[10] - matrix[6] * matrix[9])
        - matrix[4] * (matrix[1] * matrix[10] - matrix[2] * matrix[9])
        + matrix[8] * (matrix[1] * matrix[6] - matrix[2] * matrix[5]);
    if det3 < 0.0 {
        for tri in &mut mesh.triangles {
            tri.swap(1, 2);
        }
    }
}

fn build_staged_mesh(
    soup: &[f32],
    matrix: Option<[f32; 16]>,
    center: Option<[f32; 3]>,
) -> IndexedMesh {
    // Pose-invariant weld in local space before TRS so rotation never splits seams.
    // The epsilon is relative to the bbox diagonal. 1e-6 sat *below* f32 noise at
    // model scale (a shared corner computed twice differs by ~1e-7 relative), so a
    // soup whose corners were not copied verbatim — a VOXL scene's decoded mesh —
    // welded almost nothing and every triangle became its own island. 1e-5 is
    // still sub-micron-scale on a 200 mm model, far under any real feature.
    let mut mesh = IndexedMesh::from_triangle_soup(soup, 1e-5);
    if let Some(m) = matrix {
        apply_transform_and_winding(&mut mesh, m, center);
    } else if let Some(c) = center {
        for pos in &mut mesh.positions {
            pos.x -= c[0];
            pos.y -= c[1];
            pos.z -= c[2];
        }
    }
    mesh
}

#[tauri::command]
pub async fn scan_mesh_minima_from_path(
    file_path: String,
    matrix: [f32; 16],
    center: [f32; 3],
    k: Option<usize>,
) -> Result<Vec<LocalMinimum>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mesh = load_and_transform_mesh(&file_path, matrix, center)?;
        let tri_count = mesh.triangle_count();
        let vert_count = mesh.vertex_count();

        let local_minima = scan_minima_internal(&mesh, k, None);

        log::info!(
            "[mesh-minima-path] scan complete: {} minima from {} vertices / {} triangles",
            local_minima.len(),
            vert_count,
            tri_count,
        );
        Ok(local_minima)
    })
    .await
    .map_err(|e| format!("Minima path scan task panicked: {e}"))?
}

#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct VoxelIsland {
    pub id: String,
    pub source: String,
    pub contact: Vec3,
    pub base_z: f64,
    #[serde(default)]
    pub raw_base_z: f64,
    pub area_mm2: f32,
    #[serde(default)]
    pub peak_area_mm2: f64,
    #[serde(default)]
    pub is_detached: bool,
    pub layer_span: [u32; 2],
    /// Base-layer contact pixels, flat `[x, y, …]` in world millimetres.
    ///
    /// The overlay draws one disc per contact voxel, so an island without
    /// these collapses to a single disc at its centroid — the per-voxel
    /// footprint detail the client-side detector used to provide. Derived from
    /// the same per-layer labels the island itself came from.
    #[serde(default)]
    pub contact_voxels: Vec<f32>,
}

fn build_voxel_island_from_scan(
    idx: usize,
    island: &dragonfruit_islands::model::Island,
    contact: Vec3,
    raw_base_z: f64,
    contact_voxels: Vec<f32>,
) -> VoxelIsland {
    let base_area_mm2 = island
        .per_layer_area_mm2
        .get(&island.first_layer)
        .copied()
        .unwrap_or(island.total_area_mm2);
    let peak_area_mm2 = island
        .pre_merge_max_area_mm2
        .or(island.max_area_mm2)
        .unwrap_or(base_area_mm2);
    VoxelIsland {
        id: format!("v{}", idx),
        source: "voxel".to_string(),
        contact,
        base_z: contact.z as f64,
        raw_base_z,
        area_mm2: base_area_mm2 as f32,
        peak_area_mm2,
        is_detached: island.is_detached,
        layer_span: [island.first_layer, island.last_layer],
        contact_voxels,
    }
}

#[tauri::command]
pub async fn scan_voxel_islands_from_path(
    file_path: String,
    matrix: [f32; 16],
    center: [f32; 3],
    layer_height_mm: f64,
    px_mm: f64,
    support_buffer_mm: f64,
    connectivity: u8,
) -> Result<Vec<VoxelIsland>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        // 1. Load and transform mesh
        let mesh = load_and_transform_mesh(&file_path, matrix, center)?;

        // 2. Convert to flat triangle soup and parse into slicing engine triangles
        let soup = mesh.to_triangle_soup();
        let triangles = dragonfruit_slicing_engine::geometry::parse_triangles(&soup);

        // 3. Get transformed bounding box
        let bbox = mesh.bbox();

        // 4. Calculate grid bounds and dimensions (matching rasterize_for_island_scan)
        let ox = bbox.min.x as f64;
        let oz = -bbox.max.y as f64;
        let gw = ((bbox.max.x as f64 - bbox.min.x as f64) / px_mm)
            .ceil()
            .max(1.0) as i32;
        let gh = ((bbox.max.y as f64 - bbox.min.y as f64) / px_mm)
            .ceil()
            .max(1.0) as i32;
        let model_height = bbox.max.z as f64 - bbox.min.z as f64;
        let num_layers = (model_height / layer_height_mm).ceil().max(0.0) as usize;

        // 5. Run island scan pipeline using streaming
        let connectivity_enum = if connectivity == 4 {
            Connectivity::Four
        } else {
            Connectivity::Eight
        };

        let job = IslandScanJob {
            px_mm,
            support_buffer_mm,
            connectivity: connectivity_enum,
            min_island_area_mm2: 0.0001, // extremely small area threshold to catch all islands
            layer_height_mm,
            grid: GridRef {
                origin_x: ox,
                origin_z: oz,
                width: gw,
                height: gh,
                px_mm,
            },
            num_layers: num_layers as u32,
            min_overlap_px: 1,
            overlap_neighborhood_px: 1,
            candidate_only: true,
            bbox_min_z: bbox.min.z as f64,
            plate_z: 0.0,
        };

        let scan_result = run_island_scan_streaming(
            &job,
            &triangles,
            bbox.min.z as f64,
            bbox.max.z as f64,
            false,
            None,
        );

        // 5a. Build Z-bucket index for projection raycasting
        let z_min = bbox.min.z;
        let z_max = bbox.max.z;
        let z_range = (z_max - z_min) as f32;
        let num_buckets = 128;
        let mut z_buckets = vec![Vec::new(); num_buckets];
        let tri_count = mesh.triangle_count();
        for fi in 0..tri_count {
            let [v0, v1, v2] = mesh.tri_positions(fi as u32);
            let t_min_z = v0.z.min(v1.z).min(v2.z);
            let t_max_z = v0.z.max(v1.z).max(v2.z);
            if z_range > 1e-5 {
                let b_start = (((t_min_z - z_min) / z_range) * (num_buckets as f32 - 1.0))
                    .floor()
                    .max(0.0) as usize;
                let b_end = (((t_max_z - z_min) / z_range) * (num_buckets as f32 - 1.0))
                    .ceil()
                    .min(num_buckets as f32 - 1.0) as usize;
                for b in b_start..=b_end {
                    z_buckets[b].push(fi as u32);
                }
            } else {
                z_buckets[0].push(fi as u32);
            }
        }

        // Define a helper closure to snap a raw world contact coordinate to the mesh surface
        let snap_to_mesh = |raw_x: f32, raw_y: f32, raw_z: f32| -> Vec3 {
            let epsilon = (layer_height_mm * 1.5) as f32;
            let mut best_hit: Option<(Vec3, f32)> = None;
            let mut best_hit_normal: Option<Vec3> = None;

            let search_min_z = (raw_z - epsilon) as f64;
            let search_max_z = (raw_z + epsilon) as f64;

            let mut candidates = HashSet::new();
            if z_range > 1e-5 {
                let b_start = (((search_min_z - z_min as f64) / z_range as f64)
                    * (num_buckets as f64 - 1.0))
                    .floor()
                    .max(0.0) as usize;
                let b_end = (((search_max_z - z_min as f64) / z_range as f64)
                    * (num_buckets as f64 - 1.0))
                    .ceil()
                    .min(num_buckets as f64 - 1.0) as usize;
                for b in b_start..=b_end {
                    for &fi in &z_buckets[b] {
                        candidates.insert(fi);
                    }
                }
            } else {
                candidates.extend(z_buckets[0].iter().cloned());
            }

            let ray_down_orig = Vec3::new(raw_x, raw_y, raw_z + epsilon);
            let ray_down_dir = Vec3::new(0.0, 0.0, -1.0);

            let ray_up_orig = Vec3::new(raw_x, raw_y, raw_z - epsilon);
            let ray_up_dir = Vec3::new(0.0, 0.0, 1.0);

            for fi in candidates {
                let [v0, v1, v2] = mesh.tri_positions(fi);

                // Ray down test
                if let Some(t) =
                    ray_triangle_intersect(&ray_down_orig, &ray_down_dir, &v0, &v1, &v2)
                {
                    if t <= 2.0 * epsilon {
                        let hit_z = ray_down_orig.z - t;
                        let normal = mesh.tri_normal(fi);
                        let is_downward = normal.z < 0.0;
                        let dist_z = (hit_z - raw_z).abs();

                        let replace = match best_hit {
                            None => true,
                            Some((_, best_dist)) => {
                                let best_normal = best_hit_normal.unwrap_or(Vec3::ZERO);
                                let best_was_downward = best_normal.z < 0.0;
                                if is_downward && !best_was_downward {
                                    true
                                } else if !is_downward && best_was_downward {
                                    false
                                } else {
                                    dist_z < best_dist
                                }
                            }
                        };

                        if replace {
                            best_hit = Some((Vec3::new(raw_x, raw_y, hit_z), dist_z));
                            best_hit_normal = Some(normal);
                        }
                    }
                }

                // Ray up test
                if let Some(t) = ray_triangle_intersect(&ray_up_orig, &ray_up_dir, &v0, &v1, &v2) {
                    if t <= 2.0 * epsilon {
                        let hit_z = ray_up_orig.z + t;
                        let normal = mesh.tri_normal(fi);
                        let is_downward = normal.z < 0.0;
                        let dist_z = (hit_z - raw_z).abs();

                        let replace = match best_hit {
                            None => true,
                            Some((_, best_dist)) => {
                                let best_normal = best_hit_normal.unwrap_or(Vec3::ZERO);
                                let best_was_downward = best_normal.z < 0.0;
                                if is_downward && !best_was_downward {
                                    true
                                } else if !is_downward && best_was_downward {
                                    false
                                } else {
                                    dist_z < best_dist
                                }
                            }
                        };

                        if replace {
                            best_hit = Some((Vec3::new(raw_x, raw_y, hit_z), dist_z));
                            best_hit_normal = Some(normal);
                        }
                    }
                }
            }

            if let Some((hit_pt, _)) = best_hit {
                hit_pt
            } else {
                Vec3::new(raw_x, raw_y, raw_z)
            }
        };

        // 6. Convert tracking result back to VoxelIslands
        let mut voxel_islands = Vec::new();
        for (idx, island) in scan_result.islands.iter().enumerate() {
            // Retrieve first layer's centroid (seed_voxel)
            if let Some(seed) = island.seed_voxel {
                // Map pixel coordinates to world coordinates
                let (contact_x, contact_y) =
                    scan_result.grid.pixel_center_to_world_xy(seed.x, seed.y);
                let contact_z = bbox.min.z as f64 + island.first_layer as f64 * layer_height_mm;
                let contact = snap_to_mesh(contact_x as f32, contact_y as f32, contact_z as f32);

                voxel_islands.push(build_voxel_island_from_scan(
                    idx,
                    island,
                    contact,
                    contact_z,
                    Vec::new(),
                ));
            } else {
                // Fallback to global centroid if seed_voxel is somehow missing
                if let Some(c) = island.centroid {
                    let (contact_x, contact_y) =
                        scan_result.grid.pixel_center_to_world_xy(c.x, c.y);
                    let contact_z = bbox.min.z as f64 + island.first_layer as f64 * layer_height_mm;
                    let contact =
                        snap_to_mesh(contact_x as f32, contact_y as f32, contact_z as f32);

                    voxel_islands.push(build_voxel_island_from_scan(
                        idx,
                        island,
                        contact,
                        contact_z,
                        Vec::new(),
                    ));
                }
            }
        }

        let raw_len = voxel_islands.len();
        let voxel_islands =
            prune_unreachable_voxel_islands(&mesh, voxel_islands, layer_height_mm as f32);
        let pruned_count = raw_len - voxel_islands.len();
        if pruned_count > 0 {
            log::info!(
                "[voxel-islands-path] pruned {} buried/thin-gap voxel island(s)",
                pruned_count
            );
        }
        log::info!(
            "[voxel-islands-path] scan complete: {} islands from {} layers",
            voxel_islands.len(),
            num_layers
        );
        Ok(voxel_islands)
    })
    .await
    .map_err(|e| format!("Voxel path scan task panicked: {e}"))?
}

/// Combined result from a single unified island scan (voxel + mesh minima).
#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CombinedIslandScanResult {
    pub voxel_islands: Vec<VoxelIsland>,
    pub minima_islands: Vec<LocalMinimum>,
    pub overhang_islands: Vec<overhang::OverhangRegion>,
    /// Topple report for this pose. Computed here so the frontend does not
    /// need a second overhang pass just for stability.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stability: Option<overhang::StabilityReport>,
    #[serde(default)]
    pub sub_volume_branches: Vec<SubVolumeBranch>,
}

/// Single Tauri command that loads the mesh once and runs both the voxel island
/// scan (batch pipeline with Z-bucketed rayon-parallel rasterization) and the mesh
/// minima scan **concurrently**. Surface-snapping projections are also parallelized.
/// Run voxel islands, mesh minima and overhang classification against an
/// already-loaded, world-space mesh.
///
/// Every caller supplies the same world-space soup the frontend renders, so a
/// `triangleId` in the overhang output indexes the rendered geometry. The three
/// scans run concurrently on one welded mesh, which is what keeps the combined
/// command cheaper than three separate passes.
/// Build slicer triangles directly from an `IndexedMesh` without copying into a flat soup.
fn triangles_from_indexed_mesh(
    mesh: &IndexedMesh,
) -> Vec<dragonfruit_slicing_engine::geometry::Triangle> {
    use dragonfruit_slicing_engine::geometry::{Triangle, Vec3 as SlicerVec3};
    let count = mesh.triangle_count();
    let mut out = Vec::with_capacity(count);
    for fi in 0..count {
        let [v0, v1, v2] = mesh.tri_positions(fi as u32);
        let a = SlicerVec3 {
            x: v0.x,
            y: v0.y,
            z: v0.z,
        };
        let b = SlicerVec3 {
            x: v1.x,
            y: v1.y,
            z: v1.z,
        };
        let c = SlicerVec3 {
            x: v2.x,
            y: v2.y,
            z: v2.z,
        };
        let ux = b.x - a.x;
        let uy = b.y - a.y;
        let uz = b.z - a.z;
        let vx = c.x - a.x;
        let vy = c.y - a.y;
        let vz = c.z - a.z;
        let nx = uy * vz - uz * vy;
        let ny = uz * vx - ux * vz;
        out.push(Triangle {
            a,
            b,
            c,
            z_min: a.z.min(b.z).min(c.z),
            z_max: a.z.max(b.z).max(c.z),
            dir_x: ny,
            dir_y: -nx,
            fill_wind: if nx > 0.0 { -1 } else { 1 },
            px_ax: 0.0,
            px_ay: 0.0,
            px_bx: 0.0,
            px_by: 0.0,
            px_cx: 0.0,
            px_cy: 0.0,
        });
    }
    out
}

fn scan_islands_from_mesh(
    app: crate::DragonFruitAppHandle,
    mesh: IndexedMesh,
    overhang_mesh_input: Option<IndexedMesh>,
    layer_height_mm: f64,
    px_mm: f64,
    support_buffer_mm: f64,
    connectivity: u8,
    k: Option<usize>,
    overhang_self_support_angle_deg: Option<f32>,
    overhang_px_mm: Option<f32>,
    has_raft: Option<bool>,
    strip_triangle_centroids: bool,
) -> Result<CombinedIslandScanResult, String> {
    let tri_count = mesh.triangle_count();
    let vert_count = mesh.vertex_count();
    log::info!(
        "[islands-combined] Mesh loaded: {} triangles, {} vertices",
        tri_count,
        vert_count,
    );
    let _ = app.emit(
        "island-scan-progress",
        serde_json::json!({ "done": 5, "total": 100 }),
    );

    let bbox = mesh.bbox();
    let triangles = triangles_from_indexed_mesh(&mesh);

    const MAX_SCAN_GRID_DIM: f64 = 1024.0;
    let span_x = (bbox.max.x as f64 - bbox.min.x as f64).max(0.0);
    let span_y = (bbox.max.y as f64 - bbox.min.y as f64).max(0.0);
    let eff_px_mm = px_mm.max(span_x.max(span_y) / MAX_SCAN_GRID_DIM);

    let ox = bbox.min.x as f64;
    let oz = -bbox.max.y as f64;
    let gw = (span_x / eff_px_mm).ceil().max(1.0) as i32;
    let gh = (span_y / eff_px_mm).ceil().max(1.0) as i32;
    let model_height = bbox.max.z as f64 - bbox.min.z as f64;
    let num_layers = (model_height / layer_height_mm).ceil().max(0.0) as usize;

    let connectivity_enum = if connectivity == 4 {
        Connectivity::Four
    } else {
        Connectivity::Eight
    };

    let job = IslandScanJob {
        px_mm: eff_px_mm,
        support_buffer_mm,
        connectivity: connectivity_enum,
        min_island_area_mm2: 0.0001,
        layer_height_mm,
        grid: GridRef {
            origin_x: ox,
            origin_z: oz,
            width: gw,
            height: gh,
            px_mm: eff_px_mm,
        },
        num_layers: num_layers as u32,
        min_overlap_px: 1,
        overlap_neighborhood_px: 1,
        candidate_only: true,
        bbox_min_z: bbox.min.z as f64,
        plate_z: 0.0,
    };

    // ── 2. Run voxel rasterization + scan, minima scan, AND overhang
    //       classification CONCURRENTLY (all share the loaded mesh) ──
    let angle_deg = overhang_self_support_angle_deg.unwrap_or(45.0);
    let oh_px_mm = overhang_px_mm.unwrap_or(0.25);
    // The caller passes the geometry the frontend renders for overhang: the
    // staged soup when it supplied one, otherwise the scan mesh itself.
    let overhang_mesh: &IndexedMesh = overhang_mesh_input.as_ref().unwrap_or(&mesh);
    let app_a = app.clone();
    let app_b = app.clone();
    let app_c = app.clone();
    let (
        (voxel_islands, sub_volume_branches, masks, scan_grid),
        minima_islands,
        mut overhang_islands,
        stability,
    ) = std::thread::scope(|s| {
        // Thread A: voxel rasterization + scan, then the surface snap. The snap
        // only needs the voxel result, so it runs here and overlaps the minima
        // and overhang threads instead of starting after they join.
        let voxel_handle = s.spawn(|| {
            log::info!(
                "[islands-combined] Rasterizing {} layers (batch, {}×{} grid)…",
                num_layers, gw, gh,
            );
            let rasterize_start = std::time::Instant::now();
            let (masks, _, _, _, _, _) = rasterize_for_island_scan(
                &triangles,
                bbox.min.x as f64, bbox.max.x as f64,
                bbox.min.y as f64, bbox.max.y as f64,
                bbox.min.z as f64, bbox.max.z as f64,
                eff_px_mm, layer_height_mm,
            );
            let rasterize_sec = rasterize_start.elapsed().as_secs_f64();
            log::info!("[islands-combined] Rasterized {} layers in {:.1}s", num_layers, rasterize_sec);
            let _ = app_a.emit("island-scan-progress", serde_json::json!({ "done": 30, "total": 100 }));

            log::info!("[islands-combined] Running island scan (batch pipeline)…");
            let scan_start = std::time::Instant::now();
            let scan_result = run_island_scan(&job, &masks, None);
            let scan_sec = scan_start.elapsed().as_secs_f64();
            log::info!(
                "[islands-combined] Island scan done in {:.1}s — {} islands (rasterize {:.1}s + scan {:.1}s = {:.1}s)",
                scan_sec + rasterize_sec, scan_result.islands.len(), rasterize_sec, scan_sec, rasterize_sec + scan_sec,
            );
            let _ = app_a.emit("island-scan-progress", serde_json::json!({ "done": 65, "total": 100 }));

            // Base-layer footprints: one pass over the layers that are some
            // island's first layer, appending its pixels in the same world
            // frame as the contact.
            let footprints = scan_result.extract_first_layer_footprints_world_f32();

            // ── Z-bucket index for surface-snapping projections ──────────
            let z_min = bbox.min.z;
            let z_max = bbox.max.z;
            let z_range = (z_max - z_min) as f32;
            let num_buckets = 128;
            let mut z_buckets = vec![Vec::new(); num_buckets];
            for fi in 0..tri_count {
                let [v0, v1, v2] = mesh.tri_positions(fi as u32);
                let t_min_z = v0.z.min(v1.z).min(v2.z);
                let t_max_z = v0.z.max(v1.z).max(v2.z);
                if z_range > 1e-5 {
                    let b_start = (((t_min_z - z_min) / z_range) * (num_buckets as f32 - 1.0)).floor().max(0.0) as usize;
                    let b_end = (((t_max_z - z_min) / z_range) * (num_buckets as f32 - 1.0)).ceil().min(num_buckets as f32 - 1.0) as usize;
                    for b in b_start..=b_end {
                        z_buckets[b].push(fi as u32);
                    }
                } else {
                    z_buckets[0].push(fi as u32);
                }
            }

            let epsilon = (layer_height_mm * 1.5) as f32;
            let snap_start = std::time::Instant::now();
            let voxel_islands: Vec<VoxelIsland> = scan_result
                .islands
                .par_iter()
                .enumerate()
                .zip(footprints.par_iter())
                .map(|((idx, island), footprint)| {
                    let (contact_x, contact_y, raw_base_z) = if let Some(seed) = island.seed_voxel {
                        let (cx, cy) = scan_result.grid.pixel_center_to_world_xy(seed.x, seed.y);
                        (
                            cx as f32,
                            cy as f32,
                            bbox.min.z as f64 + island.first_layer as f64 * layer_height_mm,
                        )
                    } else if let Some(c) = island.centroid {
                        let (cx, cy) = scan_result.grid.pixel_center_to_world_xy(c.x, c.y);
                        (
                            cx as f32,
                            cy as f32,
                            bbox.min.z as f64 + island.first_layer as f64 * layer_height_mm,
                        )
                    } else {
                        (0.0_f32, 0.0_f32, 0.0_f64)
                    };

                    let contact = snap_to_surface(
                        contact_x, contact_y, raw_base_z as f32,
                        epsilon, &z_buckets, z_min, z_range, num_buckets, &mesh,
                    );

                    build_voxel_island_from_scan(
                        idx,
                        island,
                        contact,
                        raw_base_z,
                        footprint.clone(),
                    )
                })
                .collect();
            let raw_len = voxel_islands.len();
            let voxel_islands =
                prune_unreachable_voxel_islands(&mesh, voxel_islands, layer_height_mm as f32);
            let pruned_count = raw_len - voxel_islands.len();
            if pruned_count > 0 {
                log::info!(
                    "[islands-combined] pruned {} buried/thin-gap voxel island(s)",
                    pruned_count
                );
            }
            log::info!(
                "[islands-combined] Surface snapping done in {:.1}s for {} islands",
                snap_start.elapsed().as_secs_f64(),
                voxel_islands.len(),
            );
            (voxel_islands, scan_result.sub_volume_branches, masks, scan_result.grid)
        });

        // Thread B: mesh minima scan (uses rayon internally)
        let minima_handle = s.spawn(|| {
            log::info!(
                "[islands-combined] Running mesh minima scan (k={})…",
                k.unwrap_or(2)
            );
            let minima_start = std::time::Instant::now();
            let minima = scan_minima_internal(&mesh, k, Some(layer_height_mm as f32));
            let minima_sec = minima_start.elapsed().as_secs_f64();
            log::info!(
                "[islands-combined] Minima scan done in {:.1}s — {} minima",
                minima_sec,
                minima.len()
            );
            let _ = app_b.emit(
                "island-scan-progress",
                serde_json::json!({ "done": 80, "total": 100 }),
            );
            minima
        });

        // Thread C: overhang (mesh-normal) classification. Thread D runs the
        // topple report beside it — both are independent passes over the same
        // immutable mesh, and stability used to run after classify finished.
        let overhang_handle = s.spawn(|| {
            log::info!(
                "[islands-combined] Running overhang classification (angle={}°)…",
                angle_deg
            );
            let oh_start = std::time::Instant::now();
            let regions = overhang::classify_overhangs(overhang_mesh, angle_deg, oh_px_mm);
            log::info!(
                "[islands-combined] Overhang classification done in {:.1}s — {} regions",
                oh_start.elapsed().as_secs_f64(),
                regions.len(),
            );
            let _ = app_c.emit(
                "island-scan-progress",
                serde_json::json!({ "done": 90, "total": 100 }),
            );
            regions
        });
        let stability_handle = s.spawn(|| {
            overhang::compute_stability_report(overhang_mesh, angle_deg, has_raft.unwrap_or(false))
        });

        (
            voxel_handle.join().unwrap(),
            minima_handle.join().unwrap(),
            overhang_handle.join().unwrap(),
            stability_handle.join().unwrap(),
        )
    });

    overhang::compute_overhang_cantilever_standoffs(
        &mut overhang_islands,
        &masks,
        &scan_grid,
        bbox.min.z as f64,
        layer_height_mm,
    );

    for region in &mut overhang_islands {
        region.footprint.compact_to_sparse();
        if strip_triangle_centroids {
            region.triangle_centroids.clear();
            region.triangle_centroids.shrink_to_fit();
        }
    }

    log::info!(
        "[islands-combined] Complete: {} voxel islands, {} minima islands, {} overhang regions",
        voxel_islands.len(),
        minima_islands.len(),
        overhang_islands.len(),
    );

    let _ = app.emit(
        "island-scan-progress",
        serde_json::json!({ "done": 100, "total": 100 }),
    );

    Ok(CombinedIslandScanResult {
        voxel_islands,
        minima_islands,
        overhang_islands,
        stability,
        sub_volume_branches,
    })
}

#[tauri::command]
pub async fn scan_islands_from_path(
    app: crate::DragonFruitAppHandle,
    file_path: String,
    matrix: [f32; 16],
    center: [f32; 3],
    layer_height_mm: f64,
    px_mm: f64,
    support_buffer_mm: f64,
    connectivity: u8,
    k: Option<usize>,
    overhang_self_support_angle_deg: Option<f32>,
    overhang_px_mm: Option<f32>,
    overhang_mesh_id: Option<String>,
    has_raft: Option<bool>,
) -> Result<CombinedIslandScanResult, String> {
    // The frontend stores the soup it renders so overhang ids index the
    // overlay geometry. A soup the store no longer has falls back to the file mesh.
    let staged_overhang_soup: Option<Vec<f32>> = match overhang_mesh_id.as_deref() {
        Some(id) => match crate::take_stored_soup(id, "Overhang classification") {
            Ok(soup) => Some(soup),
            Err(err) => {
                log::warn!("[islands-combined] no overhang soup ({err}); using the file mesh");
                None
            }
        },
        None => None,
    };

    tauri::async_runtime::spawn_blocking(move || {
        let mesh = load_and_transform_mesh(&file_path, matrix, center)?;
        let staged_overhang_mesh = staged_overhang_soup
            .as_deref()
            .map(|soup| IndexedMesh::from_triangle_soup(soup, 1e-5));
        let has_staged_overhang = staged_overhang_mesh.is_some();
        scan_islands_from_mesh(
            app,
            mesh,
            staged_overhang_mesh,
            layer_height_mm,
            px_mm,
            support_buffer_mm,
            connectivity,
            k,
            overhang_self_support_angle_deg,
            overhang_px_mm,
            has_raft,
            has_staged_overhang,
        )
    })
    .await
    .map_err(|e| format!("Combined island scan panicked: {e}"))?
}

/// Combined island scan against a stored triangle soup.
///
/// When `matrix` (and optional `center`) are provided, the frontend stores the
/// pre-transform local soup so we weld at `1e-6` in pose-invariant local space
/// before applying `translate(-center) -> matrix` + `det3 < 0` winding flip.
/// Without them the soup is exactly what the caller renders (a pathless VOXL).
/// Every returned `triangleId` still indexes `0..T` of the rendered geometry.
/// It consumes the stored soup.
#[tauri::command]
pub async fn scan_islands_staged(
    app: crate::DragonFruitAppHandle,
    mesh_id: String,
    layer_height_mm: f64,
    px_mm: f64,
    support_buffer_mm: f64,
    connectivity: u8,
    k: Option<usize>,
    overhang_self_support_angle_deg: Option<f32>,
    overhang_px_mm: Option<f32>,
    has_raft: Option<bool>,
    matrix: Option<[f32; 16]>,
    center: Option<[f32; 3]>,
) -> Result<CombinedIslandScanResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let soup = crate::take_stored_soup(&mesh_id, "Staged island scan")?;
        run_island_scan_staged(
            app,
            soup,
            layer_height_mm,
            px_mm,
            support_buffer_mm,
            connectivity,
            k,
            overhang_self_support_angle_deg,
            overhang_px_mm,
            has_raft,
            matrix,
            center,
        )
    })
    .await
    .map_err(|e| format!("Staged island scan panicked: {e}"))?
}

/// As `scan_islands_staged`, but reads the soup in place so a model upload can
/// back repeated scans (angle/layer changes) and other native operations.
#[tauri::command]
pub async fn scan_islands_cached(
    app: crate::DragonFruitAppHandle,
    mesh_id: String,
    layer_height_mm: f64,
    px_mm: f64,
    support_buffer_mm: f64,
    connectivity: u8,
    k: Option<usize>,
    overhang_self_support_angle_deg: Option<f32>,
    overhang_px_mm: Option<f32>,
    has_raft: Option<bool>,
    matrix: Option<[f32; 16]>,
    center: Option<[f32; 3]>,
) -> Result<CombinedIslandScanResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let soup = crate::peek_stored_soup(&mesh_id, "Island scan")?;
        run_island_scan_staged(
            app,
            soup,
            layer_height_mm,
            px_mm,
            support_buffer_mm,
            connectivity,
            k,
            overhang_self_support_angle_deg,
            overhang_px_mm,
            has_raft,
            matrix,
            center,
        )
    })
    .await
    .map_err(|e| format!("Cached island scan panicked: {e}"))?
}

#[allow(clippy::too_many_arguments)]
fn run_island_scan_staged(
    app: crate::DragonFruitAppHandle,
    soup: Vec<f32>,
    layer_height_mm: f64,
    px_mm: f64,
    support_buffer_mm: f64,
    connectivity: u8,
    k: Option<usize>,
    overhang_self_support_angle_deg: Option<f32>,
    overhang_px_mm: Option<f32>,
    has_raft: Option<bool>,
    matrix: Option<[f32; 16]>,
    center: Option<[f32; 3]>,
) -> Result<CombinedIslandScanResult, String> {
    let corners = soup.len() / 3;
    let mesh = build_staged_mesh(&soup, matrix, center);
    log::info!(
        "[islands-staged] soup: {} corners welded to {} vertices ({} triangles)",
        corners,
        mesh.vertex_count(),
        mesh.triangle_count(),
    );
    scan_islands_from_mesh(
        app,
        mesh,
        None,
        layer_height_mm,
        px_mm,
        support_buffer_mm,
        connectivity,
        k,
        overhang_self_support_angle_deg,
        overhang_px_mm,
        has_raft,
        true,
    )
}

/// Surface-snap a raw contact coordinate to the nearest mesh surface triangle
/// via bidirectional raycasting within a Z-bucket index. Thread-safe: reads
/// mesh and z_buckets immutably.
fn snap_to_surface(
    raw_x: f32,
    raw_y: f32,
    raw_z: f32,
    epsilon: f32,
    z_buckets: &[Vec<u32>],
    z_min: f32,
    z_range: f32,
    num_buckets: usize,
    mesh: &IndexedMesh,
) -> Vec3 {
    let mut best_hit: Option<(Vec3, f32)> = None;
    let mut best_hit_normal: Option<Vec3> = None;

    let search_min_z = (raw_z - epsilon) as f64;
    let search_max_z = (raw_z + epsilon) as f64;

    let (b_start, b_end) = if z_range > 1e-5 {
        let s = (((search_min_z - z_min as f64) / z_range as f64) * (num_buckets as f64 - 1.0))
            .floor()
            .max(0.0) as usize;
        let e = (((search_max_z - z_min as f64) / z_range as f64) * (num_buckets as f64 - 1.0))
            .ceil()
            .min(num_buckets as f64 - 1.0) as usize;
        (s, e)
    } else {
        (0, 0)
    };

    let ray_down_orig = Vec3::new(raw_x, raw_y, raw_z + epsilon);
    let ray_down_dir = Vec3::new(0.0, 0.0, -1.0);
    let ray_up_orig = Vec3::new(raw_x, raw_y, raw_z - epsilon);
    let ray_up_dir = Vec3::new(0.0, 0.0, 1.0);

    for b in b_start..=b_end {
        for &fi in &z_buckets[b] {
            let [v0, v1, v2] = mesh.tri_positions(fi);
            let min_x = v0.x.min(v1.x).min(v2.x);
            let max_x = v0.x.max(v1.x).max(v2.x);
            if raw_x < min_x - 1e-4 || raw_x > max_x + 1e-4 {
                continue;
            }
            let min_y = v0.y.min(v1.y).min(v2.y);
            let max_y = v0.y.max(v1.y).max(v2.y);
            if raw_y < min_y - 1e-4 || raw_y > max_y + 1e-4 {
                continue;
            }
            if let Some(t) = ray_triangle_intersect(&ray_down_orig, &ray_down_dir, &v0, &v1, &v2) {
                if t <= 2.0 * epsilon {
                    let hit_z = ray_down_orig.z - t;
                    let normal = mesh.tri_normal(fi);
                    let is_downward = normal.z < 0.0;
                    let dist_z = (hit_z - raw_z).abs();
                    let replace = match best_hit {
                        None => true,
                        Some((_, best_dist)) => {
                            let best_normal = best_hit_normal.unwrap_or(Vec3::ZERO);
                            let best_was_downward = best_normal.z < 0.0;
                            if is_downward && !best_was_downward {
                                true
                            } else if !is_downward && best_was_downward {
                                false
                            } else {
                                dist_z < best_dist
                            }
                        }
                    };
                    if replace {
                        best_hit = Some((Vec3::new(raw_x, raw_y, hit_z), dist_z));
                        best_hit_normal = Some(normal);
                    }
                }
            }
            if let Some(t) = ray_triangle_intersect(&ray_up_orig, &ray_up_dir, &v0, &v1, &v2) {
                if t <= 2.0 * epsilon {
                    let hit_z = ray_up_orig.z + t;
                    let normal = mesh.tri_normal(fi);
                    let is_downward = normal.z < 0.0;
                    let dist_z = (hit_z - raw_z).abs();
                    let replace = match best_hit {
                        None => true,
                        Some((_, best_dist)) => {
                            let best_normal = best_hit_normal.unwrap_or(Vec3::ZERO);
                            let best_was_downward = best_normal.z < 0.0;
                            if is_downward && !best_was_downward {
                                true
                            } else if !is_downward && best_was_downward {
                                false
                            } else {
                                dist_z < best_dist
                            }
                        }
                    };
                    if replace {
                        best_hit = Some((Vec3::new(raw_x, raw_y, hit_z), dist_z));
                        best_hit_normal = Some(normal);
                    }
                }
            }
        }
    }
    best_hit
        .map(|(pt, _)| pt)
        .unwrap_or(Vec3::new(raw_x, raw_y, raw_z))
}

fn build_z_buckets(
    mesh: &IndexedMesh,
    z_min: f32,
    z_range: f32,
    num_buckets: usize,
) -> Vec<Vec<u32>> {
    let mut z_buckets = vec![Vec::new(); num_buckets];
    for fi in 0..mesh.triangle_count() {
        let [v0, v1, v2] = mesh.tri_positions(fi as u32);
        let t_min_z = v0.z.min(v1.z).min(v2.z);
        let t_max_z = v0.z.max(v1.z).max(v2.z);
        if z_range > 1e-5 {
            let b_start = (((t_min_z - z_min) / z_range) * (num_buckets as f32 - 1.0))
                .floor()
                .max(0.0) as usize;
            let b_end = (((t_max_z - z_min) / z_range) * (num_buckets as f32 - 1.0))
                .ceil()
                .min(num_buckets as f32 - 1.0) as usize;
            for b in b_start..=b_end {
                z_buckets[b].push(fi as u32);
            }
        } else {
            z_buckets[0].push(fi as u32);
        }
    }
    z_buckets
}

fn contact_is_reachable(
    bvh: &dragonfruit_mesh_repair::core::bvh::Bvh,
    mesh: &IndexedMesh,
    normals: &[Vec3],
    pos: Vec3,
    layer_height_mm: f32,
) -> bool {
    let down = Vec3::new(0.0, 0.0, -1.0);
    let orig = Vec3::new(pos.x + 1.123e-5, pos.y + 2.456e-5, pos.z - 5e-3);
    let exits = bvh.ray_hit_count_with_filter(mesh, orig, down, &|fi| normals[fi as usize].z < 0.0);
    let entries =
        bvh.ray_hit_count_with_filter(mesh, orig, down, &|fi| normals[fi as usize].z > 0.0);
    if exits > entries {
        return false;
    }
    !crate::overhang::is_unreachable_thin_air_gap(bvh, mesh, orig, layer_height_mm)
}

fn prune_unreachable_voxel_islands(
    mesh: &IndexedMesh,
    islands: Vec<VoxelIsland>,
    layer_height_mm: f32,
) -> Vec<VoxelIsland> {
    if islands.is_empty() || mesh.triangle_count() == 0 {
        return islands;
    }
    let bvh = dragonfruit_mesh_repair::core::bvh::Bvh::build(mesh);
    let normals: Vec<Vec3> = (0..mesh.triangle_count())
        .into_par_iter()
        .map(|fi| mesh.tri_normal(fi as u32))
        .collect();
    let lh = layer_height_mm.max(0.01);
    islands
        .into_par_iter()
        .filter(|isl| contact_is_reachable(&bvh, mesh, &normals, isl.contact, lh))
        .collect()
}

fn verification_scan_job(
    model_mesh: &IndexedMesh,
    layer_height_mm: f64,
    px_mm: f64,
    support_buffer_mm: f64,
    grid_origin_x_mm: Option<f64>,
    grid_origin_z_mm: Option<f64>,
) -> Option<(IslandScanJob, f64, f64)> {
    if model_mesh.triangle_count() == 0 {
        return None;
    }
    let bbox = model_mesh.bbox();
    let model_height = bbox.max.z as f64 - bbox.min.z as f64;
    if model_height <= 0.0 {
        return None;
    }
    // Optional plate-lattice origin from the printer raster; without it the
    // crop starts at the model bbox. Cell centers are origin + (i + 0.5) * px
    // in X and -(origin_z + (row + 0.5) * px) in world Y.
    let ox = grid_origin_x_mm.unwrap_or(bbox.min.x as f64);
    let oz = grid_origin_z_mm.unwrap_or(-bbox.max.y as f64);
    let top_y = -oz;
    let gw = (((bbox.max.x as f64 - ox) / px_mm).ceil().max(1.0) as i32) + 1;
    let gh = (((top_y - bbox.min.y as f64) / px_mm).ceil().max(1.0) as i32) + 1;
    // Production slices plate layer centers at `(k + 0.5) * H`. The island
    // stream samples at `scan_z_min + (l + 1) * H`, so put scan_z_min at
    // `(k - 0.5) * H`: the first sample then lands on a printer layer center
    // at least two layers below the model (k = 0 starts at 0.5 * H above the plate).
    let first_layer_k = (((bbox.min.z as f64 - 2.0 * layer_height_mm) / layer_height_mm)
        .floor()
        .max(0.0)) as i64;
    let scan_z_min = (first_layer_k as f64 - 0.5) * layer_height_mm;
    let num_layers = ((bbox.max.z as f64 - scan_z_min) / layer_height_mm)
        .ceil()
        .max(1.0) as u32;
    let job = IslandScanJob {
        px_mm,
        support_buffer_mm,
        connectivity: Connectivity::Eight,
        min_island_area_mm2: 0.0001,
        layer_height_mm,
        grid: GridRef {
            origin_x: ox,
            origin_z: oz,
            width: gw,
            height: gh,
            px_mm,
        },
        num_layers,
        min_overlap_px: 1,
        overlap_neighborhood_px: 1,
        candidate_only: true,
        bbox_min_z: scan_z_min,
        plate_z: 0.0,
    };
    Some((job, scan_z_min, bbox.max.z as f64))
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct VerificationMaskKey {
    px_bits: u64,
    layer_bits: u64,
    origin_x_bits: u64,
    origin_z_bits: u64,
    grid_px_bits: u64,
    width: i32,
    height: i32,
    num_layers: u32,
    scan_min_bits: u64,
    max_z_bits: u64,
}

impl VerificationMaskKey {
    fn new(job: &IslandScanJob, scan_z_min: f64, max_z: f64) -> Self {
        Self {
            px_bits: job.px_mm.to_bits(),
            layer_bits: job.layer_height_mm.to_bits(),
            origin_x_bits: job.grid.origin_x.to_bits(),
            origin_z_bits: job.grid.origin_z.to_bits(),
            grid_px_bits: job.grid.px_mm.to_bits(),
            width: job.grid.width,
            height: job.grid.height,
            num_layers: job.num_layers,
            scan_min_bits: scan_z_min.to_bits(),
            max_z_bits: max_z.to_bits(),
        }
    }
}

/// Everything that determines a verification layer scan/tracker result, beyond
/// the rasterization grid key. Kept separate from `VerificationMaskKey` so the
/// model/support mask caches keep their existing invalidation keys.
#[derive(Clone, Debug, PartialEq, Eq)]
struct VerificationScanKey {
    mask_key: VerificationMaskKey,
    support_buffer_bits: u64,
    connectivity: i32,
    min_overlap_px: i32,
    overlap_neighborhood_px: i32,
    cantilever_overlap_px: i32,
    bbox_min_z_bits: u64,
    plate_z_bits: u64,
    min_island_area_bits: u64,
    candidate_only: bool,
}

impl VerificationScanKey {
    fn new(job: &IslandScanJob, scan_z_min: f64, max_z: f64) -> Self {
        let connectivity = match job.connectivity {
            Connectivity::Four => 4,
            Connectivity::Eight => 8,
        };
        Self {
            mask_key: VerificationMaskKey::new(job, scan_z_min, max_z),
            support_buffer_bits: job.support_buffer_mm.to_bits(),
            connectivity,
            min_overlap_px: job.min_overlap_px,
            overlap_neighborhood_px: job.overlap_neighborhood_px,
            cantilever_overlap_px: job.cantilever_overlap_neighborhood_px(),
            bbox_min_z_bits: job.bbox_min_z.to_bits(),
            plate_z_bits: job.plate_z.to_bits(),
            min_island_area_bits: job.min_island_area_mm2.to_bits(),
            candidate_only: job.candidate_only,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SliceVerifyTimingDetail {
    pub patch: bool,
    pub layers: usize,
    pub dirty_layers: usize,
    pub model_only_hit: bool,
    pub model_masks_ms: f64,
    pub support_raster_ms: f64,
    pub merge_ms: f64,
    pub dirty_ms: f64,
    pub rescan_ms: f64,
    pub tracker_ms: f64,
    pub finish_ms: f64,
    pub islands: usize,
}

static LAST_SLICE_VERIFY_TIMINGS: OnceLock<Mutex<Vec<SliceVerifyTimingDetail>>> = OnceLock::new();

fn record_slice_verify_timing(detail: SliceVerifyTimingDetail) {
    let store = LAST_SLICE_VERIFY_TIMINGS.get_or_init(|| Mutex::new(Vec::new()));
    if let Ok(mut guard) = store.lock() {
        if guard.len() >= 16 {
            let excess = guard.len() - 15;
            guard.drain(..excess);
        }
        guard.push(detail);
    }
}

#[tauri::command]
pub fn take_slice_verify_timings() -> Vec<SliceVerifyTimingDetail> {
    let store = LAST_SLICE_VERIFY_TIMINGS.get_or_init(|| Mutex::new(Vec::new()));
    match store.lock() {
        Ok(mut guard) => std::mem::take(&mut *guard),
        Err(_) => Vec::new(),
    }
}

struct VerificationLayerCache {
    key: VerificationScanKey,
    /// Exact support masks these layer results were produced from. Compared by
    /// Arc identity, so a rebuilt or patch-merged mask set invalidates safely.
    support_masks: Option<Arc<Vec<Arc<RleMask>>>>,
    layers: Arc<Vec<Arc<VerificationLayerResult>>>,
}

fn same_support_mask_state(
    a: &Option<Arc<Vec<Arc<RleMask>>>>,
    b: &Option<Arc<Vec<Arc<RleMask>>>>,
) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(a), Some(b)) => Arc::ptr_eq(a, b),
        _ => false,
    }
}

struct CachedModelDetachedStart {
    first_layer: usize,
    runs: Vec<(i32, i32, i32)>,
    world_roi: [f64; 4],
    template: VoxelIsland,
}

struct CachedModelDetachedStarts {
    starts: Vec<CachedModelDetachedStart>,
}

struct DetachedStartVerifyCache {
    scan_key: VerificationScanKey,
    base_support_id: String,
    /// `(start_idx, had_lateral_touch_on_base)` for each still-detached start.
    surviving: Vec<(usize, bool)>,
    accumulated_primitives: Vec<u8>,
}

pub(crate) struct VerifyModelEntry {
    model_mesh: Arc<IndexedMesh>,
    model_triangles: Vec<Triangle>,
    bvh: Option<Arc<dragonfruit_mesh_repair::core::bvh::Bvh>>,
    normals: Vec<Vec3>,
    z_buckets: Vec<Vec<u32>>,
    z_min: f32,
    z_range: f32,
    masks: Mutex<Vec<(VerificationMaskKey, Arc<Vec<RleMask>>)>>,
    support_masks: Mutex<Option<(String, VerificationMaskKey, Arc<Vec<Arc<RleMask>>>)>>,
    verification_layers: Mutex<Option<VerificationLayerCache>>,
    model_only_layers: Mutex<Option<(VerificationScanKey, Arc<Vec<Arc<VerificationLayerResult>>>)>>,
    model_detached_starts: Mutex<Option<(VerificationScanKey, Arc<CachedModelDetachedStarts>)>>,
    detached_verify_cache: Mutex<Option<DetachedStartVerifyCache>>,
    #[cfg(test)]
    verification_layer_reuses: std::sync::atomic::AtomicUsize,
}

static VERIFY_MODEL_CACHE: OnceLock<Mutex<HashMap<String, Arc<VerifyModelEntry>>>> =
    OnceLock::new();

fn verify_model_cache() -> &'static Mutex<HashMap<String, Arc<VerifyModelEntry>>> {
    VERIFY_MODEL_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) fn get_cached_verify_model(mesh_id: &str) -> Option<Arc<VerifyModelEntry>> {
    let live = crate::mesh_store::global().get_soup(mesh_id).is_ok();
    let mut cache = verify_model_cache().lock().ok()?;
    if !live {
        cache.remove(mesh_id);
        return None;
    }
    cache.get(mesh_id).cloned()
}

pub(crate) fn get_or_cache_verify_model(
    mesh_id: &str,
    model_soup: &[f32],
) -> Arc<VerifyModelEntry> {
    if let Some(entry) = get_cached_verify_model(mesh_id) {
        return entry;
    }
    let model_mesh = Arc::new(IndexedMesh::from_triangle_soup(model_soup, 1e-5));
    let bbox = model_mesh.bbox();
    let model_triangles = parse_triangles(&model_mesh.to_triangle_soup());
    let (bvh, normals, z_buckets) = if model_mesh.triangle_count() > 0 {
        let bvh = Arc::new(dragonfruit_mesh_repair::core::bvh::Bvh::build(&model_mesh));
        let normals: Vec<Vec3> = (0..model_mesh.triangle_count())
            .into_par_iter()
            .map(|fi| model_mesh.tri_normal(fi as u32))
            .collect();
        let z_min = bbox.min.z;
        let z_range = bbox.max.z - z_min;
        let z_buckets = build_z_buckets(&model_mesh, z_min, z_range, 128);
        (Some(bvh), normals, z_buckets)
    } else {
        (None, Vec::new(), Vec::new())
    };
    let entry = Arc::new(VerifyModelEntry {
        model_mesh,
        model_triangles,
        bvh,
        normals,
        z_buckets,
        z_min: bbox.min.z,
        z_range: bbox.max.z - bbox.min.z,
        masks: Mutex::new(Vec::new()),
        support_masks: Mutex::new(None),
        verification_layers: Mutex::new(None),
        model_only_layers: Mutex::new(None),
        model_detached_starts: Mutex::new(None),
        detached_verify_cache: Mutex::new(None),
        #[cfg(test)]
        verification_layer_reuses: std::sync::atomic::AtomicUsize::new(0),
    });
    if let Ok(mut cache) = verify_model_cache().lock() {
        if cache.len() >= 4 {
            cache.clear();
        }
        cache.insert(mesh_id.to_string(), entry.clone());
    }
    entry
}

impl VerifyModelEntry {
    fn masks_for(
        &self,
        job: &IslandScanJob,
        scan_z_min: f64,
        max_z: f64,
        key: &VerificationMaskKey,
    ) -> Arc<Vec<RleMask>> {
        if let Ok(guard) = self.masks.lock() {
            if let Some((_, masks)) = guard.iter().find(|(cached, _)| cached == key) {
                return masks.clone();
            }
        }
        let masks = Arc::new(rasterize_island_scan_masks(
            job,
            &self.model_triangles,
            scan_z_min,
            max_z,
        ));
        if let Ok(mut guard) = self.masks.lock() {
            if guard.len() >= 2 {
                guard.remove(0);
            }
            guard.push((key.clone(), masks.clone()));
        }
        masks
    }

    fn cached_support_masks(
        &self,
        key: &VerificationMaskKey,
        mesh_id: &str,
    ) -> Option<Arc<Vec<Arc<RleMask>>>> {
        let guard = self.support_masks.lock().ok()?;
        let (cached_id, cached_key, masks) = guard.as_ref()?;
        if cached_id == mesh_id && cached_key == key {
            Some(masks.clone())
        } else {
            None
        }
    }

    /// Rasterized support-side masks cached by support mesh/primitives id. The
    fn store_support_masks(
        &self,
        key: &VerificationMaskKey,
        mesh_id: &str,
        masks: &Arc<Vec<Arc<RleMask>>>,
    ) {
        let old = self
            .support_masks
            .lock()
            .ok()
            .and_then(|mut guard| guard.replace((mesh_id.to_string(), key.clone(), masks.clone())));
        if let Some(old) = old {
            std::thread::spawn(move || drop(old));
        }
    }

    fn cached_verification_layers(
        &self,
        key: &VerificationScanKey,
        support_masks: &Option<Arc<Vec<Arc<RleMask>>>>,
    ) -> Option<Arc<Vec<Arc<VerificationLayerResult>>>> {
        let guard = self.verification_layers.lock().ok()?;
        let cache = guard.as_ref()?;
        if &cache.key != key || !same_support_mask_state(&cache.support_masks, support_masks) {
            return None;
        }
        #[cfg(test)]
        self.verification_layer_reuses
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        Some(cache.layers.clone())
    }

    fn cached_model_only_layers(
        &self,
        scan_key: &VerificationScanKey,
    ) -> Option<Arc<Vec<Arc<VerificationLayerResult>>>> {
        let guard = self.model_only_layers.lock().ok()?;
        let (cached_key, layers) = guard.as_ref()?;
        if cached_key == scan_key {
            Some(layers.clone())
        } else {
            None
        }
    }

    fn model_only_layers_for(
        &self,
        job: &IslandScanJob,
        scan_key: &VerificationScanKey,
        model_masks: &[RleMask],
    ) -> Arc<Vec<Arc<VerificationLayerResult>>> {
        if let Ok(guard) = self.model_only_layers.lock() {
            if let Some((cached_key, layers)) = guard.as_ref() {
                if cached_key == scan_key {
                    return layers.clone();
                }
            }
        }
        let layers = rescan_verification_layers(job, model_masks, None, None, &[]);
        if let Ok(mut guard) = self.model_only_layers.lock() {
            *guard = Some((scan_key.clone(), layers.clone()));
        }
        layers
    }

    fn store_verification_layers(
        &self,
        key: VerificationScanKey,
        support_masks: Option<Arc<Vec<Arc<RleMask>>>>,
        layers: Arc<Vec<Arc<VerificationLayerResult>>>,
    ) {
        let old = self.verification_layers.lock().ok().and_then(|mut guard| {
            guard.replace(VerificationLayerCache {
                key,
                support_masks,
                layers,
            })
        });
        if let Some(old) = old {
            std::thread::spawn(move || drop(old));
        }
    }

    fn model_detached_starts_for(
        &self,
        job: &IslandScanJob,
        scan_key: &VerificationScanKey,
        model_masks: &[RleMask],
        scan_z_min: f64,
        layer_height_mm: f64,
        px_mm: f64,
    ) -> (Arc<CachedModelDetachedStarts>, bool) {
        if let Ok(guard) = self.model_detached_starts.lock() {
            if let Some((cached_key, starts)) = guard.as_ref() {
                if cached_key == scan_key {
                    return (starts.clone(), true);
                }
            }
        }
        let model_layers = self.model_only_layers_for(job, scan_key, model_masks);
        let built = Arc::new(build_cached_model_detached_starts(
            self,
            job,
            &model_layers,
            scan_z_min,
            layer_height_mm,
            px_mm,
        ));
        if let Ok(mut guard) = self.model_detached_starts.lock() {
            *guard = Some((scan_key.clone(), built.clone()));
        }
        (built, false)
    }
}

fn build_cached_model_detached_starts(
    entry: &VerifyModelEntry,
    job: &IslandScanJob,
    model_layers: &[Arc<VerificationLayerResult>],
    scan_z_min: f64,
    layer_height_mm: f64,
    px_mm: f64,
) -> CachedModelDetachedStarts {
    let Some(bvh) = entry.bvh.as_deref() else {
        return CachedModelDetachedStarts { starts: Vec::new() };
    };
    let model_mesh = entry.model_mesh.as_ref();
    let bbox = model_mesh.bbox();
    let scan_result = run_island_scan_from_verification_layer_results(job, model_layers);
    if scan_result.islands.is_empty() {
        return CachedModelDetachedStarts { starts: Vec::new() };
    }

    let epsilon = (layer_height_mm * 1.5) as f32;
    let max_snap_dist = (px_mm * 3.0 + layer_height_mm * 2.5) as f32;
    let max_snap_dist_sq = max_snap_dist * max_snap_dist;
    let plate_grounded_limit = layer_height_mm + 1e-4;
    let model_min_z_guard = (bbox.min.z as f64) - layer_height_mm * 0.5;
    let lh = (layer_height_mm as f32).max(0.01);

    // Match each reachable detached island back to its birth-layer component id.
    let mut matched: Vec<(usize, i32, VoxelIsland)> = Vec::new();
    let mut layer_comp_ids: HashMap<usize, Vec<i32>> = HashMap::new();
    for (idx, island) in scan_result.islands.iter().enumerate() {
        if !island.is_detached {
            continue;
        }
        if island.first_layer == 0
            && scan_z_min <= plate_grounded_limit
            && (bbox.min.z as f64) <= plate_grounded_limit
        {
            continue;
        }
        let raw_base_z = scan_z_min + (island.first_layer as f64 + 1.0) * layer_height_mm;
        if raw_base_z < model_min_z_guard {
            continue;
        }
        let Some(seed) = island.seed_voxel.or(island.centroid) else {
            continue;
        };
        let (contact_x, contact_y) = scan_result.grid.pixel_center_to_world_xy(seed.x, seed.y);
        let rx = contact_x as f32;
        let ry = contact_y as f32;
        let rz = raw_base_z as f32;
        let Some((d2, _)) = bvh.nearest_triangle(model_mesh, Vec3::new(rx, ry, rz)) else {
            continue;
        };
        if d2 > max_snap_dist_sq {
            continue;
        }
        let contact = snap_to_surface(
            rx,
            ry,
            rz,
            epsilon,
            &entry.z_buckets,
            entry.z_min,
            entry.z_range,
            128,
            model_mesh,
        );
        let snap_dist =
            ((contact.x - rx).powi(2) + (contact.y - ry).powi(2) + (contact.z - rz).powi(2)).sqrt();
        if snap_dist > max_snap_dist {
            continue;
        }
        if !contact_is_reachable(bvh, model_mesh, &entry.normals, contact, lh) {
            continue;
        }
        let fl = island.first_layer as usize;
        let Some(layer_res) = model_layers.get(fl) else {
            continue;
        };
        let best_comp_id = layer_res
            .1
            .iter()
            .filter(|c| c.is_detached && c.size > 0)
            .min_by(|a, b| {
                let da = (a.centroid_sum_x / a.size as f64 - seed.x).powi(2)
                    + (a.centroid_sum_y / a.size as f64 - seed.y).powi(2);
                let db = (b.centroid_sum_x / b.size as f64 - seed.x).powi(2)
                    + (b.centroid_sum_y / b.size as f64 - seed.y).powi(2);
                da.total_cmp(&db)
            })
            .map(|c| c.id);
        let Some(comp_id) = best_comp_id else {
            continue;
        };
        let template = build_voxel_island_from_scan(idx, island, contact, raw_base_z, Vec::new());
        layer_comp_ids.entry(fl).or_default().push(comp_id);
        matched.push((fl, comp_id, template));
    }

    // Extract exact pixel runs per (layer, comp_id) in one pass over each active layer.
    let mut runs_by_key: HashMap<(usize, i32), Vec<(i32, i32, i32)>> = HashMap::new();
    for (fl, comp_ids) in &layer_comp_ids {
        let wanted: HashSet<i32> = comp_ids.iter().copied().collect();
        let (labels, _) = model_layers[*fl].as_ref();
        for (y, row) in labels.rows.iter().enumerate() {
            if row.is_empty() {
                continue;
            }
            for run in row {
                if wanted.contains(&run.id) {
                    runs_by_key
                        .entry((*fl, run.id))
                        .or_default()
                        .push((y as i32, run.start, run.length));
                }
            }
        }
    }

    let pad = job.px_mm * 2.0;
    let mut starts = Vec::with_capacity(matched.len());
    for (fl, comp_id, template) in matched {
        let Some(runs) = runs_by_key.remove(&(fl, comp_id)) else {
            continue;
        };
        if runs.is_empty() {
            continue;
        }
        let mut min_x = i32::MAX;
        let mut max_x = i32::MIN;
        let mut min_y = i32::MAX;
        let mut max_y = i32::MIN;
        for &(y, s, len) in &runs {
            min_x = min_x.min(s);
            max_x = max_x.max(s + len - 1);
            min_y = min_y.min(y);
            max_y = max_y.max(y);
        }
        let world_min_x = job.grid.origin_x + min_x as f64 * job.px_mm - pad;
        let world_max_x = job.grid.origin_x + (max_x + 1) as f64 * job.px_mm + pad;
        let world_max_y = -(job.grid.origin_z + min_y as f64 * job.px_mm) + pad;
        let world_min_y = -(job.grid.origin_z + (max_y + 1) as f64 * job.px_mm) - pad;
        starts.push(CachedModelDetachedStart {
            first_layer: fl,
            runs,
            world_roi: [world_min_x, world_max_x, world_min_y, world_max_y],
            template,
        });
    }
    CachedModelDetachedStarts { starts }
}

/// Build and cache model-side verification masks while idle, keyed by the
/// model mesh id and the verification grid parameters.
pub(crate) fn warm_verification_model_masks(
    mesh_id: &str,
    model_soup: &[f32],
    layer_height_mm: f64,
    px_mm: f64,
    grid_origin_x_mm: Option<f64>,
    grid_origin_z_mm: Option<f64>,
) -> Result<(), String> {
    let entry = get_or_cache_verify_model(mesh_id, model_soup);
    let support_buffer_mm = (px_mm * 1.5).clamp(0.05, 0.15);
    let Some((job, scan_z_min, max_z)) = verification_scan_job(
        &entry.model_mesh,
        layer_height_mm,
        px_mm,
        support_buffer_mm,
        grid_origin_x_mm,
        grid_origin_z_mm,
    ) else {
        return Ok(());
    };
    let key = VerificationMaskKey::new(&job, scan_z_min, max_z);
    let model_masks = entry.masks_for(&job, scan_z_min, max_z, &key);
    let scan_key = VerificationScanKey::new(&job, scan_z_min, max_z);
    let _ = entry.model_detached_starts_for(
        &job,
        &scan_key,
        &model_masks,
        scan_z_min,
        layer_height_mm,
        px_mm,
    );
    Ok(())
}

pub fn verify_combined_slice_islands(
    model_mesh: &IndexedMesh,
    support_soup: &[f32],
    layer_height_mm: f64,
    px_mm: f64,
    support_buffer_mm: f64,
    grid_origin_x_mm: Option<f64>,
    grid_origin_z_mm: Option<f64>,
) -> Vec<VoxelIsland> {
    let Some((job, scan_z_min, max_z)) = verification_scan_job(
        model_mesh,
        layer_height_mm,
        px_mm,
        support_buffer_mm,
        grid_origin_x_mm,
        grid_origin_z_mm,
    ) else {
        return Vec::new();
    };
    let bbox = model_mesh.bbox();
    let mut combined_soup = model_mesh.to_triangle_soup();
    if !support_soup.is_empty() {
        combined_soup.extend_from_slice(support_soup);
    }
    let triangles = parse_triangles(&combined_soup);
    let scan_result = run_island_scan_streaming(&job, &triangles, scan_z_min, max_z, false, None);

    if scan_result.islands.is_empty() {
        return Vec::new();
    }

    let z_min = bbox.min.z;
    let z_range = bbox.max.z - z_min;
    let num_buckets = 128;
    let z_buckets = build_z_buckets(model_mesh, z_min, z_range, num_buckets);
    let bvh = dragonfruit_mesh_repair::core::bvh::Bvh::build(model_mesh);
    let normals: Vec<Vec3> = (0..model_mesh.triangle_count())
        .into_par_iter()
        .map(|fi| model_mesh.tri_normal(fi as u32))
        .collect();
    finish_verify_scan(
        model_mesh,
        &bvh,
        &normals,
        &z_buckets,
        z_min,
        z_range,
        num_buckets,
        bbox.min.z,
        &scan_result,
        scan_z_min,
        layer_height_mm,
        px_mm,
    )
}

#[allow(clippy::too_many_arguments)]
fn finish_verify_scan(
    model_mesh: &IndexedMesh,
    bvh: &dragonfruit_mesh_repair::core::bvh::Bvh,
    normals: &[Vec3],
    z_buckets: &[Vec<u32>],
    z_min: f32,
    z_range: f32,
    num_buckets: usize,
    bbox_min_z: f32,
    scan_result: &IslandScanResult,
    scan_z_min: f64,
    layer_height_mm: f64,
    px_mm: f64,
) -> Vec<VoxelIsland> {
    if scan_result.islands.is_empty() {
        return Vec::new();
    }
    let epsilon = (layer_height_mm * 1.5) as f32;
    let max_snap_dist = (px_mm * 3.0 + layer_height_mm * 2.5) as f32;
    let max_snap_dist_sq = max_snap_dist * max_snap_dist;
    let plate_grounded_limit = layer_height_mm + 1e-4;
    let model_min_z_guard = (bbox_min_z as f64) - layer_height_mm * 0.5;
    let lh = (layer_height_mm as f32).max(0.01);

    let mut out = Vec::new();
    for (idx, island) in scan_result.islands.iter().enumerate() {
        if !island.is_detached {
            continue;
        }
        if island.first_layer == 0
            && scan_z_min <= plate_grounded_limit
            && (bbox_min_z as f64) <= plate_grounded_limit
        {
            continue;
        }
        // Mirror `stream.rs` slice height `scan_z_min + (l + 1) * layer_height_mm`;
        // with the plate-phase scan_z_min above this is a printer layer center.
        let raw_base_z = scan_z_min + (island.first_layer as f64 + 1.0) * layer_height_mm;
        if raw_base_z < model_min_z_guard {
            continue;
        }
        let Some((contact_x, contact_y)) = island
            .seed_voxel
            .map(|seed| scan_result.grid.pixel_center_to_world_xy(seed.x, seed.y))
            .or_else(|| {
                island
                    .centroid
                    .map(|c| scan_result.grid.pixel_center_to_world_xy(c.x, c.y))
            })
        else {
            continue;
        };
        let rx = contact_x as f32;
        let ry = contact_y as f32;
        let rz = raw_base_z as f32;
        let Some((d2, _)) = bvh.nearest_triangle(model_mesh, Vec3::new(rx, ry, rz)) else {
            continue;
        };
        if d2 > max_snap_dist_sq {
            continue;
        }
        let contact = snap_to_surface(
            rx,
            ry,
            rz,
            epsilon,
            z_buckets,
            z_min,
            z_range,
            num_buckets,
            model_mesh,
        );
        let snap_dist =
            ((contact.x - rx).powi(2) + (contact.y - ry).powi(2) + (contact.z - rz).powi(2)).sqrt();
        if snap_dist > max_snap_dist {
            continue;
        }
        if !contact_is_reachable(bvh, model_mesh, normals, contact, lh) {
            continue;
        }
        let mut entry = build_voxel_island_from_scan(idx, island, contact, raw_base_z, Vec::new());
        entry.id = format!("rv{}", out.len());
        out.push(entry);
    }
    out
}

enum SupportGeometryInput<'a> {
    Soup(&'a [f32]),
    #[cfg_attr(not(test), allow(dead_code))]
    Primitives(&'a [u8]),
}

impl SupportGeometryInput<'_> {
    fn is_empty(&self) -> bool {
        match self {
            SupportGeometryInput::Soup(soup) => soup.is_empty(),
            SupportGeometryInput::Primitives(bytes) => bytes.is_empty(),
        }
    }

    fn rasterize_masks(
        &self,
        job: &IslandScanJob,
        scan_z_min: f64,
        max_z: f64,
    ) -> Result<(Vec<RleMask>, usize), String> {
        match self {
            SupportGeometryInput::Soup(soup) => {
                let tris = parse_triangles(soup);
                let count = tris.len();
                Ok((
                    rasterize_island_scan_masks(job, &tris, scan_z_min, max_z),
                    count,
                ))
            }
            SupportGeometryInput::Primitives(bytes) => {
                let count =
                    bytes.len() / dragonfruit_islands::primitives::SUPPORT_PRIMITIVE_RECORD_BYTES;
                let masks =
                    dragonfruit_islands::primitives::rasterize_support_primitives_for_island_scan(
                        bytes, job, scan_z_min, max_z,
                    )?;
                Ok((masks, count))
            }
        }
    }
}

/// Verification against a cached model-side mesh/masks. Model rasterization is
/// computed once per grid and reused for every pass; the small support soup is
/// rasterized separately and merged by row-wise mask union.
#[cfg(test)]
#[allow(clippy::too_many_arguments)]
fn verify_combined_slice_islands_cached(
    entry: &VerifyModelEntry,
    support_mesh_id: Option<&str>,
    support_soup: &[f32],
    support_patch_mesh_id: Option<&str>,
    patch_soup: &[f32],
    layer_height_mm: f64,
    px_mm: f64,
    support_buffer_mm: f64,
    grid_origin_x_mm: Option<f64>,
    grid_origin_z_mm: Option<f64>,
) -> Vec<VoxelIsland> {
    verify_combined_slice_islands_cached_inputs(
        entry,
        support_mesh_id,
        SupportGeometryInput::Soup(support_soup),
        support_patch_mesh_id,
        SupportGeometryInput::Soup(patch_soup),
        layer_height_mm,
        px_mm,
        support_buffer_mm,
        grid_origin_x_mm,
        grid_origin_z_mm,
    )
    .expect("triangle soup parsing cannot fail")
}

#[allow(clippy::too_many_arguments)]
fn verify_combined_slice_islands_cached_inputs(
    entry: &VerifyModelEntry,
    support_mesh_id: Option<&str>,
    support_input: SupportGeometryInput<'_>,
    support_patch_mesh_id: Option<&str>,
    patch_input: SupportGeometryInput<'_>,
    layer_height_mm: f64,
    px_mm: f64,
    support_buffer_mm: f64,
    grid_origin_x_mm: Option<f64>,
    grid_origin_z_mm: Option<f64>,
) -> Result<Vec<VoxelIsland>, String> {
    let model_mesh = entry.model_mesh.as_ref();
    let Some((job, scan_z_min, max_z)) = verification_scan_job(
        model_mesh,
        layer_height_mm,
        px_mm,
        support_buffer_mm,
        grid_origin_x_mm,
        grid_origin_z_mm,
    ) else {
        return Ok(Vec::new());
    };
    let bbox = model_mesh.bbox();
    let key = VerificationMaskKey::new(&job, scan_z_min, max_z);
    let started = std::time::Instant::now();
    let model_masks = entry.masks_for(&job, scan_z_min, max_z, &key);
    let after_model_masks = started.elapsed().as_secs_f64() * 1000.0;

    let has_support = !support_input.is_empty();
    let mut support_triangle_count = 0usize;
    let base_masks = if !has_support {
        None
    } else if let Some(cached) = support_mesh_id.and_then(|id| entry.cached_support_masks(&key, id))
    {
        Some(cached)
    } else {
        let (masks, count) = support_input.rasterize_masks(&job, scan_z_min, max_z)?;
        support_triangle_count = count;
        let arc_masks = Arc::new(masks.into_iter().map(Arc::new).collect::<Vec<_>>());
        if let Some(id) = support_mesh_id {
            entry.store_support_masks(&key, id, &arc_masks);
        }
        Some(arc_masks)
    };

    let scan_key = VerificationScanKey::new(&job, scan_z_min, max_z);
    let cached_layers = if job.candidate_only {
        entry.cached_verification_layers(&scan_key, &base_masks)
    } else {
        None
    };

    let has_patch = !patch_input.is_empty();
    let mut patch_triangle_count = 0usize;
    let mut dirty_layers = vec![false; job.num_layers as usize];
    let mut patch_masks_opt: Option<Vec<RleMask>> = None;
    let mut merge_ms = 0.0f64;
    let support_masks: Option<Arc<Vec<Arc<RleMask>>>> = if !has_patch {
        base_masks
    } else {
        let (patch_masks, count) = patch_input.rasterize_masks(&job, scan_z_min, max_z)?;
        patch_triangle_count = count;
        for (l, patch) in patch_masks.iter().enumerate() {
            if l < dirty_layers.len() && !patch.is_blank() {
                dirty_layers[l] = true;
                if l + 1 < dirty_layers.len() {
                    dirty_layers[l + 1] = true;
                }
            }
        }
        let merge_started = std::time::Instant::now();
        let merged_out = match base_masks {
            Some(base) => {
                let merged: Vec<Arc<RleMask>> = (0..base.len())
                    .into_par_iter()
                    .map(|l| match patch_masks.get(l) {
                        Some(patch) if !patch.is_blank() => Arc::new(base[l].union(patch)),
                        _ => Arc::clone(&base[l]),
                    })
                    .collect();
                Some(Arc::new(merged))
            }
            None => Some(Arc::new(
                patch_masks.iter().cloned().map(Arc::new).collect::<Vec<_>>(),
            )),
        };
        merge_ms = merge_started.elapsed().as_secs_f64() * 1000.0;
        patch_masks_opt = Some(patch_masks);
        merged_out
    };
    let patch_masks_ref = patch_masks_opt.as_ref();
    if patch_triangle_count > 0 {
        if let (Some(id), Some(masks)) = (support_mesh_id, support_masks.as_ref()) {
            entry.store_support_masks(&key, id, masks);
        }
    }
    let after_support_masks = started.elapsed().as_secs_f64() * 1000.0;
    let support_mask_slice = support_masks.as_deref().map(|masks| masks.as_slice());
    let mut dirty_ms = 0.0f64;
    let mut rescan_ms = 0.0f64;
    let mut tracker_ms = 0.0f64;
    let mut dirty_layer_count = model_masks.len();
    let mut model_only_hit = false;
    let scan_result = if job.candidate_only {
        let dirty_started = std::time::Instant::now();
        let buffer_px = (job.support_buffer_mm / job.px_mm).round().max(0.0) as i32;
        let mut effective_cached = cached_layers;
        if let Some(prev_layers) = effective_cached.as_ref() {
            if has_patch {
                dirty_layers = (0..dirty_layers.len())
                    .into_par_iter()
                    .map(|l| {
                        if !dirty_layers[l] || l == 0 {
                            return dirty_layers[l];
                        }
                        let Some(prev_layer) = prev_layers.get(l) else {
                            return true;
                        };
                        let near_radius = buffer_px + 1;
                        if let Some(patch_cur) = patch_masks_ref.and_then(|pm| pm.get(l)) {
                            if !patch_cur.is_blank() {
                                let prev_sup = support_mask_slice
                                    .and_then(|s| s.get(l - 1))
                                    .map(|m| m.as_ref());
                                let covered =
                                    dragonfruit_islands::rle::rle_is_covered_l2_union(
                                        patch_cur,
                                        &model_masks[l - 1],
                                        prev_sup,
                                        buffer_px,
                                    ) && dragonfruit_islands::rle::rle_all_runs_overlap_prev_union(
                                        patch_cur,
                                        &model_masks[l - 1],
                                        prev_sup,
                                    );
                                if !covered {
                                    return true;
                                }
                                if !prev_layer.1.is_empty()
                                    && dragonfruit_islands::rle::rle_labels_near_mask(
                                        &prev_layer.0,
                                        patch_cur,
                                        1,
                                    )
                                {
                                    return true;
                                }
                            }
                        }
                        if let Some(patch_prev) = patch_masks_ref.and_then(|pm| pm.get(l - 1)) {
                            if !patch_prev.is_blank()
                                && !prev_layer.1.is_empty()
                                && dragonfruit_islands::rle::rle_labels_near_mask(
                                    &prev_layer.0,
                                    patch_prev,
                                    near_radius,
                                )
                            {
                                return true;
                            }
                        }
                        false
                    })
                    .collect();
            }
        } else if let Some(support) = support_mask_slice {
            if let Some(model_layers) = entry.cached_model_only_layers(&scan_key) {
                model_only_hit = true;
                let near_radius = buffer_px + 1;
                dirty_layers = (0..dirty_layers.len())
                    .into_par_iter()
                    .map(|l| {
                        let has_sup = support.get(l).is_some_and(|m| !m.is_blank());
                        if l == 0 {
                            return has_sup;
                        }
                        let prev_sup = support.get(l - 1).map(|m| m.as_ref());
                        if has_sup
                            && !(dragonfruit_islands::rle::rle_is_covered_l2_union(
                                support[l].as_ref(),
                                &model_masks[l - 1],
                                prev_sup,
                                buffer_px,
                            ) && dragonfruit_islands::rle::rle_all_runs_overlap_prev_union(
                                support[l].as_ref(),
                                &model_masks[l - 1],
                                prev_sup,
                            ))
                        {
                            return true;
                        }
                        let Some(model_layer) = model_layers.get(l) else {
                            return true;
                        };
                        if model_layer.1.is_empty() {
                            return false;
                        }
                        if has_sup
                            && dragonfruit_islands::rle::rle_labels_near_mask(
                                &model_layer.0,
                                support[l].as_ref(),
                                1,
                            )
                        {
                            return true;
                        }
                        prev_sup.is_some_and(|prev_sup| {
                            !prev_sup.is_blank()
                                && dragonfruit_islands::rle::rle_labels_near_mask(
                                    &model_layer.0,
                                    prev_sup,
                                    near_radius,
                                )
                        })
                    })
                    .collect();
                effective_cached = Some(model_layers);
            }
        }
        dirty_ms = dirty_started.elapsed().as_secs_f64() * 1000.0;
        dirty_layer_count = if effective_cached.is_some() {
            dirty_layers.iter().filter(|&&d| d).count()
        } else {
            model_masks.len()
        };
        let rescan_started = std::time::Instant::now();
        let layers = dragonfruit_islands::pipeline::rescan_verification_layers_shared(
            &job,
            &model_masks,
            support_mask_slice,
            effective_cached.as_ref(),
            &dirty_layers,
        );
        rescan_ms = rescan_started.elapsed().as_secs_f64() * 1000.0;
        entry.store_verification_layers(scan_key, support_masks.clone(), layers.clone());
        let tracker_started = std::time::Instant::now();
        let tracked = run_island_scan_from_verification_layer_results(&job, &layers);
        tracker_ms = tracker_started.elapsed().as_secs_f64() * 1000.0;
        tracked
    } else {
        let cloned_support = support_mask_slice
            .map(|slice| slice.iter().map(|m| (**m).clone()).collect::<Vec<_>>());
        run_island_scan_from_mask_layers(&job, &model_masks, cloned_support.as_deref())
    };
    let after_scan = started.elapsed().as_secs_f64() * 1000.0;
    log::warn!(
        "[slice-verify-timing] layers={} dirty={} model_only_hit={} support_tris={}+{} model_masks={:.1}ms support_raster={:.1}ms merge={:.1}ms dirty_ms={:.1}ms rescan={:.1}ms track={:.1}ms islands={} patch={}",
        model_masks.len(),
        dirty_layer_count,
        model_only_hit,
        support_triangle_count,
        patch_triangle_count,
        after_model_masks,
        (after_support_masks - after_model_masks - merge_ms).max(0.0),
        merge_ms,
        dirty_ms,
        rescan_ms,
        tracker_ms,
        scan_result.islands.len(),
        support_patch_mesh_id.is_some(),
    );
    let finish_started = std::time::Instant::now();
    let out = if scan_result.islands.is_empty() {
        Vec::new()
    } else if let Some(bvh) = entry.bvh.as_deref() {
        finish_verify_scan(
            model_mesh,
            bvh,
            &entry.normals,
            &entry.z_buckets,
            entry.z_min,
            entry.z_range,
            128,
            bbox.min.z,
            &scan_result,
            scan_z_min,
            layer_height_mm,
            px_mm,
        )
    } else {
        Vec::new()
    };
    let finish_ms = finish_started.elapsed().as_secs_f64() * 1000.0;
    let _ = after_scan;
    record_slice_verify_timing(SliceVerifyTimingDetail {
        patch: support_patch_mesh_id.is_some(),
        layers: model_masks.len(),
        dirty_layers: dirty_layer_count,
        model_only_hit,
        model_masks_ms: after_model_masks,
        support_raster_ms: (after_support_masks - after_model_masks - merge_ms).max(0.0),
        merge_ms,
        dirty_ms,
        rescan_ms,
        tracker_ms,
        finish_ms,
        islands: scan_result.islands.len(),
    });
    Ok(out)
}

#[tauri::command]
pub async fn verify_supports_slice_islands(
    model_mesh_id: String,
    support_mesh_id: Option<String>,
    layer_height_mm: f64,
    px_mm: f64,
    support_buffer_mm: Option<f64>,
    grid_origin_x_mm: Option<f64>,
    grid_origin_z_mm: Option<f64>,
) -> Result<Vec<VoxelIsland>, String> {
    let model_soup = crate::take_stored_soup(&model_mesh_id, "Slice verification model")?;
    let support_soup = match support_mesh_id.as_deref() {
        Some(id) => crate::take_stored_soup(id, "Slice verification supports")?,
        None => Vec::new(),
    };
    run_verify_supports_slice_islands(
        model_soup,
        support_soup,
        layer_height_mm,
        px_mm,
        support_buffer_mm,
        grid_origin_x_mm,
        grid_origin_z_mm,
    )
    .await
}

fn peek_stored_buffer(mesh_id: &str, what: &str) -> Result<Vec<u8>, String> {
    let entry = crate::mesh_store::global()
        .get(mesh_id)
        .map_err(|e| e.to_string())?;
    entry
        .bytes()
        .map(|bytes| bytes.to_vec())
        .ok_or_else(|| format!("{what}: mesh {mesh_id} is not a raw byte buffer"))
}

/// As `verify_supports_slice_islands`, but keeps both model and support soups
/// in the store so later verification passes can patch supports incrementally.
/// Supports may also arrive as compact primitive buffers (`mesh_store_put_buffer`
/// + `support_primitives_id`), avoiding the tessellated support soup upload.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn verify_supports_slice_islands_reusable(
    model_mesh_id: String,
    support_mesh_id: Option<String>,
    support_patch_mesh_id: Option<String>,
    support_primitives_id: Option<String>,
    support_primitives_patch_id: Option<String>,
    layer_height_mm: f64,
    px_mm: f64,
    support_buffer_mm: Option<f64>,
    grid_origin_x_mm: Option<f64>,
    grid_origin_z_mm: Option<f64>,
) -> Result<Vec<VoxelIsland>, String> {
    let model_entry = match get_cached_verify_model(&model_mesh_id) {
        Some(entry) => entry,
        None => {
            let model_soup = crate::peek_stored_soup(&model_mesh_id, "Slice verification model")?;
            get_or_cache_verify_model(&model_mesh_id, &model_soup)
        }
    };
    let using_primitives = support_primitives_id.is_some() || support_primitives_patch_id.is_some();
    let (support_id, support_soup, support_primitives, patch_id, patch_soup, patch_primitives) =
        if using_primitives {
            let support_bytes = match support_primitives_id.as_deref() {
                Some(id) => peek_stored_buffer(id, "Slice verification support primitives")?,
                None => Vec::new(),
            };
            let patch_bytes = match support_primitives_patch_id.as_deref() {
                Some(id) => peek_stored_buffer(id, "Slice verification support primitive patch")?,
                None => Vec::new(),
            };
            (
                support_primitives_id,
                Vec::new(),
                Some(support_bytes),
                support_primitives_patch_id,
                Vec::new(),
                Some(patch_bytes),
            )
        } else {
            let support_soup = match support_mesh_id.as_deref() {
                Some(id) => crate::peek_stored_soup(id, "Slice verification supports")?,
                None => Vec::new(),
            };
            let patch_soup = match support_patch_mesh_id.as_deref() {
                Some(id) => crate::peek_stored_soup(id, "Slice verification support patch")?,
                None => Vec::new(),
            };
            (
                support_mesh_id,
                support_soup,
                None,
                support_patch_mesh_id,
                patch_soup,
                None,
            )
        };
    run_verify_supports_slice_islands_cached(
        model_entry,
        support_id,
        support_soup,
        support_primitives,
        patch_id,
        patch_soup,
        patch_primitives,
        layer_height_mm,
        px_mm,
        support_buffer_mm,
        grid_origin_x_mm,
        grid_origin_z_mm,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
fn verify_model_detached_starts_cached(
    entry: &VerifyModelEntry,
    support_id: Option<&str>,
    support_bytes: &[u8],
    patch_id: Option<&str>,
    patch_bytes: &[u8],
    layer_height_mm: f64,
    px_mm: f64,
    support_buffer_mm: f64,
    grid_origin_x_mm: Option<f64>,
    grid_origin_z_mm: Option<f64>,
) -> Result<Vec<VoxelIsland>, String> {
    let model_mesh = entry.model_mesh.as_ref();
    let Some((job, scan_z_min, max_z)) = verification_scan_job(
        model_mesh,
        layer_height_mm,
        px_mm,
        support_buffer_mm,
        grid_origin_x_mm,
        grid_origin_z_mm,
    ) else {
        return Ok(Vec::new());
    };
    let mask_key = VerificationMaskKey::new(&job, scan_z_min, max_z);
    let scan_key = VerificationScanKey::new(&job, scan_z_min, max_z);
    let started = std::time::Instant::now();
    let model_masks = entry.masks_for(&job, scan_z_min, max_z, &mask_key);
    let (cached_starts, starts_hit) = entry.model_detached_starts_for(
        &job,
        &scan_key,
        &model_masks,
        scan_z_min,
        layer_height_mm,
        px_mm,
    );
    let model_ms = started.elapsed().as_secs_f64() * 1000.0;

    if cached_starts.starts.is_empty() {
        record_slice_verify_timing(SliceVerifyTimingDetail {
            patch: patch_id.is_some(),
            layers: model_masks.len(),
            dirty_layers: 0,
            model_only_hit: starts_hit,
            model_masks_ms: model_ms,
            support_raster_ms: 0.0,
            merge_ms: 0.0,
            dirty_ms: 0.0,
            rescan_ms: 0.0,
            tracker_ms: 0.0,
            finish_ms: 0.0,
            islands: 0,
        });
        return Ok(Vec::new());
    }

    // Check if we can incrementally narrow the surviving detached starts from
    // the base pass (adding support geometry is monotonic).
    let cached_patch_state: Option<(Vec<(usize, bool)>, Vec<u8>)> =
        if let (Some(base_id), true) = (support_id, patch_id.is_some()) {
            entry.detached_verify_cache.lock().ok().and_then(|guard| {
                let c = guard.as_ref()?;
                if c.scan_key == scan_key && c.base_support_id == base_id {
                    Some((c.surviving.clone(), c.accumulated_primitives.clone()))
                } else {
                    None
                }
            })
        } else {
            None
        };

    let (active_entries, raster_bytes_owned, is_incremental_patch): (
        Vec<(usize, bool)>,
        Option<Vec<u8>>,
        bool,
    ) = if let Some((surviving, _)) = &cached_patch_state {
        (surviving.clone(), None, true)
    } else if !patch_bytes.is_empty() && !support_bytes.is_empty() {
        let mut combined = Vec::with_capacity(support_bytes.len() + patch_bytes.len());
        combined.extend_from_slice(support_bytes);
        combined.extend_from_slice(patch_bytes);
        (
            (0..cached_starts.starts.len()).map(|i| (i, false)).collect(),
            Some(combined),
            false,
        )
    } else {
        (
            (0..cached_starts.starts.len()).map(|i| (i, false)).collect(),
            None,
            false,
        )
    };

    let raster_bytes: &[u8] = if is_incremental_patch {
        patch_bytes
    } else if let Some(ref combined) = raster_bytes_owned {
        combined.as_slice()
    } else if !support_bytes.is_empty() {
        support_bytes
    } else {
        patch_bytes
    };

    if active_entries.is_empty() || raster_bytes.is_empty() {
        let mut out = Vec::with_capacity(active_entries.len());
        for &(start_idx, _) in &active_entries {
            let mut item = cached_starts.starts[start_idx].template.clone();
            item.id = format!("rv{}", out.len());
            out.push(item);
        }
        record_slice_verify_timing(SliceVerifyTimingDetail {
            patch: patch_id.is_some(),
            layers: model_masks.len(),
            dirty_layers: 0,
            model_only_hit: starts_hit,
            model_masks_ms: model_ms,
            support_raster_ms: 0.0,
            merge_ms: 0.0,
            dirty_ms: 0.0,
            rescan_ms: 0.0,
            tracker_ms: 0.0,
            finish_ms: 0.0,
            islands: out.len(),
        });
        return Ok(out);
    }

    // Build sorted unique `(layer, rois)` covering `fl - 1` and `fl` for every active start.
    let mut rois_by_layer: std::collections::BTreeMap<usize, Vec<[f64; 4]>> =
        std::collections::BTreeMap::new();
    for &(start_idx, _) in &active_entries {
        let start = &cached_starts.starts[start_idx];
        if start.first_layer > 0 {
            rois_by_layer
                .entry(start.first_layer - 1)
                .or_default()
                .push(start.world_roi);
            rois_by_layer
                .entry(start.first_layer)
                .or_default()
                .push(start.world_roi);
        }
    }
    let layer_rois: Vec<(usize, Vec<[f64; 4]>)> = rois_by_layer.into_iter().collect();
    let queried_layers = layer_rois.len();

    let rast_started = std::time::Instant::now();
    let sparse_layers =
        dragonfruit_islands::primitives::rasterize_support_primitives_for_layer_rois(
            raster_bytes,
            &job,
            scan_z_min,
            &layer_rois,
        )?;
    let rast_ms = rast_started.elapsed().as_secs_f64() * 1000.0;

    let check_started = std::time::Instant::now();
    let sparse_map: HashMap<usize, dragonfruit_islands::primitives::SparseLayerMask> =
        sparse_layers.into_iter().collect();

    enum StartOutcome {
        Supported,
        Detached(usize, bool),
        LateralFallback(usize, usize),
    }

    let outcomes: Vec<StartOutcome> = active_entries
        .par_iter()
        .map(|&(start_idx, prev_had_lateral)| {
            let start = &cached_starts.starts[start_idx];
            let fl = start.first_layer;
            if fl == 0 {
                return StartOutcome::Detached(start_idx, false);
            }
            if sparse_map.get(&(fl - 1)).is_some_and(|m| {
                dragonfruit_islands::rle::runs_touch_sparse_mask_chebyshev1(&start.runs, m)
            }) {
                return StartOutcome::Supported;
            }
            let touches_cur = sparse_map.get(&fl).is_some_and(|m| {
                dragonfruit_islands::rle::runs_touch_sparse_mask_chebyshev1(&start.runs, m)
            });
            if touches_cur || prev_had_lateral {
                StartOutcome::LateralFallback(start_idx, fl)
            } else {
                StartOutcome::Detached(start_idx, false)
            }
        })
        .collect();

    let mut surviving: Vec<(usize, bool)> = Vec::new();
    let mut lateral_fallback: Vec<(usize, usize)> = Vec::new();
    for outcome in outcomes {
        match outcome {
            StartOutcome::Supported => {}
            StartOutcome::Detached(idx, lat) => surviving.push((idx, lat)),
            StartOutcome::LateralFallback(idx, fl) => lateral_fallback.push((idx, fl)),
        }
    }
    let check_ms = check_started.elapsed().as_secs_f64() * 1000.0;

    let fallback_started = std::time::Instant::now();
    if !lateral_fallback.is_empty() {
        let mut needed_layers: Vec<usize> = Vec::with_capacity(lateral_fallback.len() * 2);
        for &(_, fl) in &lateral_fallback {
            if fl > 0 {
                needed_layers.push(fl - 1);
            }
            needed_layers.push(fl);
        }
        needed_layers.sort_unstable();
        needed_layers.dedup();

        let full_bytes_owned: Option<Vec<u8>> = if let Some((_, ref acc)) = cached_patch_state {
            let mut v = Vec::with_capacity(acc.len() + patch_bytes.len());
            v.extend_from_slice(acc);
            v.extend_from_slice(patch_bytes);
            Some(v)
        } else {
            None
        };
        let full_bytes: &[u8] = full_bytes_owned.as_deref().unwrap_or(raster_bytes);
        let full_masks: HashMap<usize, RleMask> =
            dragonfruit_islands::primitives::rasterize_support_primitives_for_layers(
                full_bytes,
                &job,
                scan_z_min,
                &needed_layers,
            )?
            .into_iter()
            .collect();

        // Build combined masks once per unique needed layer.
        let combined_masks: HashMap<usize, RleMask> = needed_layers
            .par_iter()
            .map(|&l| {
                let combined = match full_masks.get(&l) {
                    Some(sup) if !sup.is_blank() => model_masks[l].union(sup),
                    _ => model_masks[l].clone(),
                };
                (l, combined)
            })
            .collect();

        let fallback_surviving: Vec<(usize, bool)> = lateral_fallback
            .par_iter()
            .filter_map(|&(start_idx, fl)| {
                let start = &cached_starts.starts[start_idx];
                let cur = combined_masks.get(&fl)?;
                let prev = combined_masks.get(&(fl - 1))?;
                if dragonfruit_islands::rle::component_runs_bridge_prev_bfs(
                    &start.runs,
                    cur,
                    prev,
                    job.connectivity,
                ) {
                    None
                } else {
                    Some((start_idx, true))
                }
            })
            .collect();
        surviving.extend(fallback_surviving);
    }
    let fallback_ms = fallback_started.elapsed().as_secs_f64() * 1000.0;

    surviving.sort_unstable_by_key(|&(idx, _)| idx);

    let finish_started = std::time::Instant::now();
    if let Some(base_id) = support_id {
        let next_accumulated = if let Some((_, mut acc)) = cached_patch_state {
            acc.extend_from_slice(patch_bytes);
            acc
        } else {
            raster_bytes.to_vec()
        };
        let old = entry.detached_verify_cache.lock().ok().and_then(|mut guard| {
            guard.replace(DetachedStartVerifyCache {
                scan_key,
                base_support_id: base_id.to_string(),
                surviving: surviving.clone(),
                accumulated_primitives: next_accumulated,
            })
        });
        if let Some(old) = old {
            std::thread::spawn(move || drop(old));
        }
    }

    let mut out = Vec::with_capacity(surviving.len());
    for &(start_idx, _) in &surviving {
        let mut item = cached_starts.starts[start_idx].template.clone();
        item.id = format!("rv{}", out.len());
        out.push(item);
    }
    let finish_ms = finish_started.elapsed().as_secs_f64() * 1000.0;

    record_slice_verify_timing(SliceVerifyTimingDetail {
        patch: patch_id.is_some(),
        layers: model_masks.len(),
        dirty_layers: queried_layers,
        model_only_hit: starts_hit,
        model_masks_ms: model_ms,
        support_raster_ms: rast_ms,
        merge_ms: 0.0,
        dirty_ms: check_ms,
        rescan_ms: fallback_ms,
        tracker_ms: 0.0,
        finish_ms,
        islands: out.len(),
    });
    Ok(out)
}

#[allow(clippy::too_many_arguments)]
async fn run_verify_supports_slice_islands_cached(
    model_entry: Arc<VerifyModelEntry>,
    support_id: Option<String>,
    support_soup: Vec<f32>,
    support_primitives: Option<Vec<u8>>,
    patch_id: Option<String>,
    patch_soup: Vec<f32>,
    patch_primitives: Option<Vec<u8>>,
    layer_height_mm: f64,
    px_mm: f64,
    support_buffer_mm: Option<f64>,
    grid_origin_x_mm: Option<f64>,
    grid_origin_z_mm: Option<f64>,
) -> Result<Vec<VoxelIsland>, String> {
    let buf = support_buffer_mm.unwrap_or_else(|| (px_mm * 1.5).clamp(0.05, 0.15));

    tauri::async_runtime::spawn_blocking(move || {
        let residuals = if support_primitives.is_some() || patch_primitives.is_some() {
            verify_model_detached_starts_cached(
                &model_entry,
                support_id.as_deref(),
                support_primitives.as_deref().unwrap_or(&[]),
                patch_id.as_deref(),
                patch_primitives.as_deref().unwrap_or(&[]),
                layer_height_mm,
                px_mm,
                buf,
                grid_origin_x_mm,
                grid_origin_z_mm,
            )?
        } else {
            verify_combined_slice_islands_cached_inputs(
                &model_entry,
                support_id.as_deref(),
                SupportGeometryInput::Soup(&support_soup),
                patch_id.as_deref(),
                SupportGeometryInput::Soup(&patch_soup),
                layer_height_mm,
                px_mm,
                buf,
                grid_origin_x_mm,
                grid_origin_z_mm,
            )?
        };
        log::info!(
            "[slice-verify-cached] {} residual detached island(s) at lh={} px={}",
            residuals.len(),
            layer_height_mm,
            px_mm
        );
        Ok(residuals)
    })
    .await
    .map_err(|e| format!("Slice verification task panicked: {e}"))?
}

async fn run_verify_supports_slice_islands(
    model_soup: Vec<f32>,
    support_soup: Vec<f32>,
    layer_height_mm: f64,
    px_mm: f64,
    support_buffer_mm: Option<f64>,
    grid_origin_x_mm: Option<f64>,
    grid_origin_z_mm: Option<f64>,
) -> Result<Vec<VoxelIsland>, String> {
    let buf = support_buffer_mm.unwrap_or_else(|| (px_mm * 1.5).clamp(0.05, 0.15));

    tauri::async_runtime::spawn_blocking(move || {
        let model_mesh = IndexedMesh::from_triangle_soup(&model_soup, 1e-5);
        let residuals = verify_combined_slice_islands(
            &model_mesh,
            &support_soup,
            layer_height_mm,
            px_mm,
            buf,
            grid_origin_x_mm,
            grid_origin_z_mm,
        );
        log::info!(
            "[slice-verify] {} residual detached island(s) at lh={} px={}",
            residuals.len(),
            layer_height_mm,
            px_mm
        );
        Ok(residuals)
    })
    .await
    .map_err(|e| format!("Slice verification task panicked: {e}"))?
}

/// Möller–Trumbore ray-triangle intersection. Returns `Some(t)` for a hit at t>ε.
fn ray_triangle_intersect(orig: &Vec3, dir: &Vec3, v0: &Vec3, v1: &Vec3, v2: &Vec3) -> Option<f32> {
    let edge1 = Vec3::new(v1.x - v0.x, v1.y - v0.y, v1.z - v0.z);
    let edge2 = Vec3::new(v2.x - v0.x, v2.y - v0.y, v2.z - v0.z);

    let pvec = Vec3::new(
        dir.y * edge2.z - dir.z * edge2.y,
        dir.z * edge2.x - dir.x * edge2.z,
        dir.x * edge2.y - dir.y * edge2.x,
    );
    let det = edge1.dot(pvec);
    if det.abs() < 1e-8 {
        return None;
    }
    let inv_det = 1.0 / det;

    let tvec = Vec3::new(orig.x - v0.x, orig.y - v0.y, orig.z - v0.z);
    let u = tvec.dot(pvec) * inv_det;
    if u < 0.0 || u > 1.0 {
        return None;
    }

    let qvec = Vec3::new(
        tvec.y * edge1.z - tvec.z * edge1.y,
        tvec.z * edge1.x - tvec.x * edge1.z,
        tvec.x * edge1.y - tvec.y * edge1.x,
    );
    let v = dir.dot(qvec) * inv_det;
    if v < 0.0 || u + v > 1.0 {
        return None;
    }

    let t = edge2.dot(qvec) * inv_det;
    if t > 1e-5 {
        Some(t)
    } else {
        None
    }
}

/// Even-odd solidness test: cast a ray in -Z from a slightly perturbed origin and
/// count triangle hits using BVH. Odd count ⇒ the point lies inside the watertight volume.
#[allow(dead_code)]
fn is_point_inside_mesh(orig: &Vec3, mesh: &IndexedMesh) -> bool {
    let bvh = dragonfruit_mesh_repair::core::bvh::Bvh::build(mesh);
    let perturbed_orig = Vec3::new(orig.x + 1.123e-5, orig.y + 2.456e-5, orig.z);
    let hits = bvh.ray_hit_count(mesh, perturbed_orig, Vec3::new(0.0, 0.0, -1.0));
    hits % 2 == 1
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_local_minima_scanner() {
        // Downward-pointing pyramid: apex v0 at Z=-1 is the valley minimum.
        let soup = vec![
            0.0, 0.0, -1.0, 1.0, -1.0, 0.0, -1.0, -1.0, 0.0, 0.0, 0.0, -1.0, 1.0, 1.0, 0.0, 1.0,
            -1.0, 0.0, 0.0, 0.0, -1.0, -1.0, 1.0, 0.0, 1.0, 1.0, 0.0, 0.0, 0.0, -1.0, -1.0, -1.0,
            0.0, -1.0, 1.0, 0.0,
        ];

        let mesh = IndexedMesh::from_triangle_soup(&soup, 1e-5);
        assert_eq!(mesh.vertex_count(), 5);

        let mut adj_vertices = vec![HashSet::new(); mesh.vertex_count()];
        for tri in &mesh.triangles {
            for &(u, v, w) in &[
                (tri[0], tri[1], tri[2]),
                (tri[1], tri[2], tri[0]),
                (tri[2], tri[0], tri[1]),
            ] {
                adj_vertices[u as usize].insert(v);
                adj_vertices[u as usize].insert(w);
            }
        }

        let z_0 = mesh.positions[0].z;
        assert_eq!(z_0, -1.0);

        let mut is_minimum = true;
        for &neighbor in &adj_vertices[0] {
            if mesh.positions[neighbor as usize].z <= z_0 {
                is_minimum = false;
            }
        }
        assert!(is_minimum);
    }

    #[test]
    fn test_local_minima_top_surface_filtration() {
        // Watertight cup: outer bottom tip v4 (Z=-0.5) is a true downward
        // overhang minimum; inner floor tip v17 (Z=0.5) is a top-surface
        // concavity that must be filtered by the even-odd test.
        let v0 = [-2.0, -2.0, 0.0];
        let v1 = [2.0, -2.0, 0.0];
        let v2 = [2.0, 2.0, 0.0];
        let v3 = [-2.0, 2.0, 0.0];
        let v4 = [0.0, 0.0, -0.5];

        let v5 = [-2.0, -2.0, 2.0];
        let v6 = [2.0, -2.0, 2.0];
        let v7 = [2.0, 2.0, 2.0];
        let v8 = [-2.0, 2.0, 2.0];

        let v9 = [-1.5, -1.5, 2.0];
        let v10 = [1.5, -1.5, 2.0];
        let v11 = [1.5, 1.5, 2.0];
        let v12 = [-1.5, 1.5, 2.0];

        let v13 = [-1.5, -1.5, 1.0];
        let v14 = [1.5, -1.5, 1.0];
        let v15 = [1.5, 1.5, 1.0];
        let v16 = [-1.5, 1.5, 1.0];
        let v17 = [0.0, 0.0, 0.5];

        let vertices = vec![
            v0, v1, v2, v3, v4, v5, v6, v7, v8, v9, v10, v11, v12, v13, v14, v15, v16, v17,
        ];

        let mut soup = Vec::new();
        let mut push_tri = |a: usize, b: usize, c: usize| {
            soup.extend_from_slice(&[
                vertices[a][0],
                vertices[a][1],
                vertices[a][2],
                vertices[b][0],
                vertices[b][1],
                vertices[b][2],
                vertices[c][0],
                vertices[c][1],
                vertices[c][2],
            ]);
        };

        // Outer bottom (CCW from below).
        push_tri(4, 1, 0);
        push_tri(4, 2, 1);
        push_tri(4, 3, 2);
        push_tri(4, 0, 3);

        // Outer walls.
        push_tri(0, 1, 6);
        push_tri(0, 6, 5);
        push_tri(1, 2, 7);
        push_tri(1, 7, 6);
        push_tri(2, 3, 8);
        push_tri(2, 8, 7);
        push_tri(3, 0, 5);
        push_tri(3, 5, 8);

        // Top rim.
        push_tri(5, 6, 10);
        push_tri(5, 10, 9);
        push_tri(6, 7, 11);
        push_tri(6, 11, 10);
        push_tri(7, 8, 12);
        push_tri(7, 12, 11);
        push_tri(8, 5, 9);
        push_tri(8, 9, 12);

        // Inner walls.
        push_tri(9, 13, 14);
        push_tri(9, 14, 10);
        push_tri(10, 14, 15);
        push_tri(10, 15, 11);
        push_tri(11, 15, 16);
        push_tri(11, 16, 12);
        push_tri(12, 16, 13);
        push_tri(12, 13, 9);

        // Inner bottom.
        push_tri(17, 13, 14);
        push_tri(17, 14, 15);
        push_tri(17, 15, 16);
        push_tri(17, 16, 13);

        let mesh = IndexedMesh::from_triangle_soup(&soup, 1e-5);

        let mut normals = Vec::new();
        for fi in 0..mesh.triangle_count() {
            normals.push(mesh.tri_normal(fi as u32));
        }

        let mut adj_vertices = vec![HashSet::new(); mesh.vertex_count()];
        let mut vert_to_faces = vec![Vec::new(); mesh.vertex_count()];
        for fi in 0..mesh.triangle_count() {
            let tri = mesh.triangles[fi];
            let face_id = fi as u32;
            for &(u, v, w) in &[
                (tri[0], tri[1], tri[2]),
                (tri[1], tri[2], tri[0]),
                (tri[2], tri[0], tri[1]),
            ] {
                adj_vertices[u as usize].insert(v);
                adj_vertices[u as usize].insert(w);
                vert_to_faces[u as usize].push(face_id);
            }
        }

        let mut kept_minima = Vec::new();
        for vi in 0..mesh.vertex_count() {
            let z_i = mesh.positions[vi].z;
            let neighbors = &adj_vertices[vi];
            if neighbors.is_empty() {
                continue;
            }
            let mut is_minimum = true;
            for &neighbor in neighbors {
                if mesh.positions[neighbor as usize].z <= z_i {
                    is_minimum = false;
                    break;
                }
            }

            if is_minimum {
                let mut v_normal = Vec3::ZERO;
                for &fi in &vert_to_faces[vi] {
                    v_normal = v_normal.add(normals[fi as usize]);
                }
                let len = v_normal.length();
                let nz = if len > 0.0 { v_normal.z / len } else { 0.0 };

                let mut keep = true;
                if nz >= -0.05 {
                    let test_pt = Vec3::new(
                        mesh.positions[vi].x,
                        mesh.positions[vi].y,
                        mesh.positions[vi].z - 1e-4,
                    );
                    if is_point_inside_mesh(&test_pt, &mesh) {
                        keep = false;
                    }
                }
                if keep {
                    kept_minima.push(vi);
                }
            }
        }

        // Locate welded indices of v4 and v17 by their unique coordinates.
        let mut index_v4 = None;
        let mut index_v17 = None;
        for i in 0..mesh.vertex_count() {
            let pos = mesh.positions[i];
            if pos.x.abs() < 1e-4 && pos.y.abs() < 1e-4 && (pos.z - (-0.5)).abs() < 1e-4 {
                index_v4 = Some(i);
            }
            if pos.x.abs() < 1e-4 && pos.y.abs() < 1e-4 && (pos.z - 0.5).abs() < 1e-4 {
                index_v17 = Some(i);
            }
        }
        let index_v4 = index_v4.expect("Failed to locate welded v4 vertex");
        let index_v17 = index_v17.expect("Failed to locate welded v17 vertex");

        // Only the bottom outer tip is kept; the inner concavity tip is filtered.
        assert!(kept_minima.contains(&index_v4));
        assert!(!kept_minima.contains(&index_v17));

        let internal_minima = scan_minima_internal(&mesh, Some(2), Some(0.05));
        assert_eq!(internal_minima.len(), 1);
        assert_eq!(internal_minima[0].vertex_index as usize, index_v4);
        let prom = internal_minima[0].prominence_mm.unwrap_or(0.0);
        assert!(
            (0.45..=0.55).contains(&prom),
            "bounded prominence within MAX_FLOOD_XY_MM should be ~0.50, got {prom}",
        );
    }

    #[test]
    fn test_load_and_transform_mesh_negative_det_flips_winding() {
        let stl = "\
solid tet
  facet normal 0 0 -1
    outer loop
      vertex 0 0 0
      vertex 0 2 0
      vertex 2 0 0
    endloop
  endfacet
  facet normal -1 0 0
    outer loop
      vertex 0 0 0
      vertex 0 0 2
      vertex 0 2 0
    endloop
  endfacet
  facet normal 0 -1 0
    outer loop
      vertex 0 0 0
      vertex 2 0 0
      vertex 0 0 2
    endloop
  endfacet
  facet normal 1 1 1
    outer loop
      vertex 2 0 0
      vertex 0 2 0
      vertex 0 0 2
    endloop
  endfacet
endsolid tet
";
        let path = std::env::temp_dir().join(format!(
            "df_mesh_minima_mirror_winding_{}.stl",
            std::process::id()
        ));
        std::fs::write(&path, stl).expect("write temp STL");
        let path_str = path.to_string_lossy().to_string();

        // Column-major matrix with negative X scale (det3 = -1.0)
        let matrix = [
            -1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0,
        ];

        let mesh = load_and_transform_mesh(&path_str, matrix, [0.0, 0.0, 0.0]);
        let _ = std::fs::remove_file(&path);
        let mesh = mesh.expect("load_and_transform_mesh should succeed");

        let mut centroid = Vec3::ZERO;
        for p in &mesh.positions {
            centroid = centroid.add(*p);
        }
        let inv_n = 1.0 / (mesh.positions.len() as f32);
        centroid = Vec3::new(centroid.x * inv_n, centroid.y * inv_n, centroid.z * inv_n);

        for fi in 0..mesh.triangle_count() {
            let tri = mesh.triangles[fi];
            let a = mesh.positions[tri[0] as usize];
            let b = mesh.positions[tri[1] as usize];
            let c = mesh.positions[tri[2] as usize];
            let face_center = Vec3::new(
                (a.x + b.x + c.x) / 3.0,
                (a.y + b.y + c.y) / 3.0,
                (a.z + b.z + c.z) / 3.0,
            );
            let outward = Vec3::new(
                face_center.x - centroid.x,
                face_center.y - centroid.y,
                face_center.z - centroid.z,
            );
            let normal = mesh.tri_normal(fi as u32);
            let dot = normal.x * outward.x + normal.y * outward.y + normal.z * outward.z;
            assert!(
                dot > 0.0,
                "triangle {fi} normal {normal:?} should point outward (dot={dot})"
            );
        }
    }

    #[test]
    fn c2_voxel_island_base_z_matches_snapped_contact_z() {
        // Single horizontal triangle (+Z normal) at z = 0.06, snapped from raw_contact_z = 0.10
        let soup = vec![-1.0_f32, -1.0, 0.06, 1.0, -1.0, 0.06, 0.0, 1.0, 0.06];
        let mesh = IndexedMesh::from_triangle_soup(&soup, 1e-6);
        let z_buckets = vec![vec![0_u32]];
        let raw_contact_z = 0.10_f64;
        let contact = snap_to_surface(
            0.0,
            0.0,
            raw_contact_z as f32,
            0.075,
            &z_buckets,
            0.0,
            1.0,
            1,
            &mesh,
        );
        assert!(
            (contact.z - 0.06).abs() < 1e-5,
            "snap_to_surface should hit z=0.06, got {}",
            contact.z
        );

        let mut c0 = dragonfruit_islands::model::ComponentInfo {
            id: 1,
            label: 1,
            area_px: 10,
            size: 10,
            centroid_sum_x: 0.0,
            centroid_sum_y: 0.0,
            is_detached: true,
        };
        let mut island = dragonfruit_islands::model::Island::new(
            dragonfruit_islands::model::IslandId(1),
            2,
            0.025,
            Some(&c0),
        );
        c0.is_detached = false;
        island.update(3, 0.08, Some(&c0));
        island.max_area_mm2 = Some(0.50);

        let vi = build_voxel_island_from_scan(0, &island, contact, raw_contact_z, Vec::new());
        assert!(
            (vi.base_z - vi.contact.z as f64).abs() < 1e-6,
            "Snapping Paradox: base_z ({}) != contact.z ({})",
            vi.base_z,
            vi.contact.z
        );
        assert!((vi.raw_base_z - raw_contact_z).abs() < 1e-9);
        assert!(vi.is_detached);
        assert!((vi.peak_area_mm2 - 0.08).abs() < 1e-9);

        let json = serde_json::to_value(&vi).expect("serialize VoxelIsland");
        assert!(json.get("rawBaseZ").is_some());
        assert!(json.get("isDetached").is_some());
        assert!(json.get("peakAreaMm2").is_some());
    }

    #[test]
    fn c2_pose_invariant_local_weld_and_negative_det_flip() {
        // Local tetrahedron with a 7e-7*diag micro-seam on one shared vertex that
        // must weld identically under local 1e-6 before TRS rotation/translation/mirroring.
        let soup = vec![
            // Base
            0.0_f32, 0.0, 0.0, 0.0, 2.0, 0.0, 2.0, 0.0, 0.0,
            // Side 1 (v0 shifted by 5e-7 in local space)
            5e-7, 0.0, 0.0, 0.0, 0.0, 2.0, 0.0, 2.0, 0.0, // Side 2
            0.0, 0.0, 0.0, 2.0, 0.0, 0.0, 0.0, 0.0, 2.0, // Hypotenuse
            2.0, 0.0, 0.0, 0.0, 2.0, 0.0, 0.0, 0.0, 2.0,
        ];

        let local_ref = build_staged_mesh(&soup, None, None);
        assert_eq!(local_ref.vertex_count(), 4);
        assert_eq!(local_ref.triangle_count(), 4);

        // Rotate by 37 deg around Z, mirror X (det3 < 0), and translate far from origin.
        let angle = 37.0_f32.to_radians();
        let (s, c) = angle.sin_cos();
        let matrix = [
            -c, -s, 0.0, 0.0, -s, c, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 123.45, -67.89, 10.0, 1.0,
        ];
        let transformed = build_staged_mesh(&soup, Some(matrix), Some([0.5, 0.5, 0.5]));
        assert_eq!(transformed.vertex_count(), local_ref.vertex_count());
        assert_eq!(transformed.triangle_count(), local_ref.triangle_count());
        for (ti, tri) in transformed.triangles.iter().enumerate() {
            let ref_tri = local_ref.triangles[ti];
            assert_eq!(*tri, [ref_tri[0], ref_tri[2], ref_tri[1]]);
        }

        // Verify outward normals after det3 < 0 winding flip
        let mut centroid = Vec3::ZERO;
        for p in &transformed.positions {
            centroid = centroid.add(*p);
        }
        let inv_n = 1.0 / (transformed.positions.len() as f32);
        centroid = Vec3::new(centroid.x * inv_n, centroid.y * inv_n, centroid.z * inv_n);
        for fi in 0..transformed.triangle_count() {
            let tri = transformed.triangles[fi];
            let a = transformed.positions[tri[0] as usize];
            let b = transformed.positions[tri[1] as usize];
            let c = transformed.positions[tri[2] as usize];
            let face_center = Vec3::new(
                (a.x + b.x + c.x) / 3.0,
                (a.y + b.y + c.y) / 3.0,
                (a.z + b.z + c.z) / 3.0,
            );
            let outward = face_center.sub(centroid);
            let normal = transformed.tri_normal(fi as u32);
            assert!(
                normal.dot(outward) > 0.0,
                "face {fi} normal must point outward"
            );
        }
    }

    #[test]
    fn buried_downward_subshell_minimum_is_filtered() {
        let mut soup = Vec::new();
        let mut push_tri = |a: [f32; 3], b: [f32; 3], c: [f32; 3]| {
            soup.extend_from_slice(&a);
            soup.extend_from_slice(&b);
            soup.extend_from_slice(&c);
        };

        // Enclosing outer watertight box: [-5..5, -5..5, 0..10]
        let ov: [[f32; 3]; 8] = [
            [-5.0, -5.0, 0.0],
            [5.0, -5.0, 0.0],
            [5.0, 5.0, 0.0],
            [-5.0, 5.0, 0.0],
            [-5.0, -5.0, 10.0],
            [5.0, -5.0, 10.0],
            [5.0, 5.0, 10.0],
            [-5.0, 5.0, 10.0],
        ];
        for t in [
            [0, 3, 2],
            [0, 2, 1],
            [4, 5, 6],
            [4, 6, 7],
            [0, 5, 4],
            [0, 1, 5],
            [3, 7, 6],
            [3, 6, 2],
            [0, 4, 7],
            [0, 7, 3],
            [1, 6, 5],
            [1, 2, 6],
        ] {
            push_tri(ov[t[0]], ov[t[1]], ov[t[2]]);
        }

        // Buried downward-pointing closed pyramid inside [1..3] x [1..3] x [3..7]
        let apex = [2.0_f32, 2.0, 3.0];
        let b0 = [1.0_f32, 1.0, 7.0];
        let b1 = [3.0_f32, 1.0, 7.0];
        let b2 = [3.0_f32, 3.0, 7.0];
        let b3 = [1.0_f32, 3.0, 7.0];
        push_tri(apex, b1, b0);
        push_tri(apex, b2, b1);
        push_tri(apex, b3, b2);
        push_tri(apex, b0, b3);
        push_tri(b0, b1, b2);
        push_tri(b0, b2, b3);

        let mesh = IndexedMesh::from_triangle_soup(&soup, 1e-5);
        let minima = scan_minima_internal(&mesh, Some(2), Some(0.05));
        assert!(
            minima.iter().all(|m| (m.position.z - 3.0).abs() > 1e-2),
            "buried sub-shell apex must be filtered: {minima:?}"
        );
    }

    #[test]
    fn exterior_minimum_above_open_upward_sheet_is_kept() {
        let mut soup = Vec::new();
        let mut push_tri = |a: [f32; 3], b: [f32; 3], c: [f32; 3]| {
            soup.extend_from_slice(&a);
            soup.extend_from_slice(&b);
            soup.extend_from_slice(&c);
        };

        // Open upward-facing floor sheet at Z = 0.0 (+Z normal)
        push_tri([-5.0, -5.0, 0.0], [5.0, -5.0, 0.0], [5.0, 5.0, 0.0]);
        push_tri([-5.0, -5.0, 0.0], [5.0, 5.0, 0.0], [-5.0, 5.0, 0.0]);

        // Exterior downward-pointing pyramid at Z = 3.0 above the open sheet
        let apex = [0.0_f32, 0.0, 3.0];
        let r0 = [-1.0_f32, -1.0, 6.0];
        let r1 = [1.0_f32, -1.0, 6.0];
        let r2 = [1.0_f32, 1.0, 6.0];
        let r3 = [-1.0_f32, 1.0, 6.0];
        push_tri(apex, r1, r0);
        push_tri(apex, r2, r1);
        push_tri(apex, r3, r2);
        push_tri(apex, r0, r3);
        push_tri(r0, r1, r2);
        push_tri(r0, r2, r3);

        let mesh = IndexedMesh::from_triangle_soup(&soup, 1e-5);
        let minima = scan_minima_internal(&mesh, Some(2), Some(0.05));
        assert!(
            minima.iter().any(|m| (m.position.z - 3.0).abs() < 1e-4),
            "exterior apex above open upward sheet must be kept: {minima:?}"
        );
    }

    #[test]
    fn thin_air_gap_minimum_is_filtered() {
        let mut soup = Vec::new();
        let mut push_tri = |a: [f32; 3], b: [f32; 3], c: [f32; 3]| {
            soup.extend_from_slice(&a);
            soup.extend_from_slice(&b);
            soup.extend_from_slice(&c);
        };

        // Solid floor box [-3..3] × [-3..3] × [0..2.0]
        let ov: [[f32; 3]; 8] = [
            [-3.0, -3.0, 0.0],
            [3.0, -3.0, 0.0],
            [3.0, 3.0, 0.0],
            [-3.0, 3.0, 0.0],
            [-3.0, -3.0, 2.0],
            [3.0, -3.0, 2.0],
            [3.0, 3.0, 2.0],
            [-3.0, 3.0, 2.0],
        ];
        for t in [
            [0, 3, 2],
            [0, 2, 1],
            [4, 5, 6],
            [4, 6, 7],
            [0, 5, 4],
            [0, 1, 5],
            [3, 7, 6],
            [3, 6, 2],
            [0, 4, 7],
            [0, 7, 3],
            [1, 6, 5],
            [1, 2, 6],
        ] {
            push_tri(ov[t[0]], ov[t[1]], ov[t[2]]);
        }

        // Downward pyramid apex at Z=2.06 (0.06 mm air gap above floor top)
        let apex = [0.0_f32, 0.0, 2.06];
        let r0 = [-1.0_f32, -1.0, 5.0];
        let r1 = [1.0_f32, -1.0, 5.0];
        let r2 = [1.0_f32, 1.0, 5.0];
        let r3 = [-1.0_f32, 1.0, 5.0];
        push_tri(apex, r1, r0);
        push_tri(apex, r2, r1);
        push_tri(apex, r3, r2);
        push_tri(apex, r0, r3);
        push_tri(r0, r1, r2);
        push_tri(r0, r2, r3);

        let mesh = IndexedMesh::from_triangle_soup(&soup, 1e-5);
        let minima = scan_minima_internal(&mesh, Some(2), Some(0.05));
        assert!(
            minima.iter().all(|m| (m.position.z - 2.06).abs() > 1e-2),
            "thin 0.06 mm air-gap minimum above solid floor must be filtered: {minima:?}"
        );
    }

    fn build_bottom_heightfield_slab_soup(
        xs: &[f32],
        ys: &[f32],
        bottom_z: &dyn Fn(usize, usize, f32, f32) -> f32,
        top_z: f32,
    ) -> Vec<f32> {
        let nx = xs.len();
        let ny = ys.len();
        let mut soup = Vec::new();
        let mut push_tri = |a: [f32; 3], b: [f32; 3], c: [f32; 3]| {
            soup.extend_from_slice(&a);
            soup.extend_from_slice(&b);
            soup.extend_from_slice(&c);
        };
        let bpt = |ix: usize, iy: usize| [xs[ix], ys[iy], bottom_z(ix, iy, xs[ix], ys[iy])];
        let tpt = |ix: usize, iy: usize| [xs[ix], ys[iy], top_z];

        // Bottom underside (normal -Z: CCW when viewed from -Z)
        for ix in 0..(nx - 1) {
            for iy in 0..(ny - 1) {
                let p00 = bpt(ix, iy);
                let p10 = bpt(ix + 1, iy);
                let p11 = bpt(ix + 1, iy + 1);
                let p01 = bpt(ix, iy + 1);
                push_tri(p00, p01, p11);
                push_tri(p00, p11, p10);
            }
        }
        // Top cap (normal +Z)
        for ix in 0..(nx - 1) {
            for iy in 0..(ny - 1) {
                let p00 = tpt(ix, iy);
                let p10 = tpt(ix + 1, iy);
                let p11 = tpt(ix + 1, iy + 1);
                let p01 = tpt(ix, iy + 1);
                push_tri(p00, p10, p11);
                push_tri(p00, p11, p01);
            }
        }
        // Front (-Y) and Back (+Y) walls
        for ix in 0..(nx - 1) {
            push_tri(bpt(ix, 0), bpt(ix + 1, 0), tpt(ix + 1, 0));
            push_tri(bpt(ix, 0), tpt(ix + 1, 0), tpt(ix, 0));
            let y1 = ny - 1;
            push_tri(bpt(ix, y1), tpt(ix + 1, y1), bpt(ix + 1, y1));
            push_tri(bpt(ix, y1), tpt(ix, y1), tpt(ix + 1, y1));
        }
        // Left (-X) and Right (+X) walls
        for iy in 0..(ny - 1) {
            push_tri(bpt(0, iy), tpt(0, iy + 1), bpt(0, iy + 1));
            push_tri(bpt(0, iy), tpt(0, iy), tpt(0, iy + 1));
            let x1 = nx - 1;
            push_tri(bpt(x1, iy), bpt(x1, iy + 1), tpt(x1, iy + 1));
            push_tri(bpt(x1, iy), tpt(x1, iy + 1), tpt(x1, iy));
        }
        soup
    }

    #[test]
    fn scan_minima_preserves_blunt_two_vertex_spike_and_populates_prominence() {
        // 2-vertex horizontal ridge at (-0.1, 0, -1.0) and (+0.1, 0, -1.0)
        // below a z=0.0 ceiling (top at z=2.0).
        let xs = [-3.0, -0.8, -0.1, 0.1, 0.8, 3.0];
        let ys = [-3.0, -0.8, 0.0, 0.8, 3.0];
        let soup = build_bottom_heightfield_slab_soup(
            &xs,
            &ys,
            &|ix, iy, _, _| {
                if iy == 2 && (ix == 2 || ix == 3) {
                    -1.0
                } else {
                    0.0
                }
            },
            2.0,
        );
        let mesh = IndexedMesh::from_triangle_soup(&soup, 1e-5);
        let minima = scan_minima_internal(&mesh, Some(2), None);
        let spike_minima: Vec<&LocalMinimum> =
            minima.iter().filter(|m| m.position.z < -0.5).collect();
        assert_eq!(
            spike_minima.len(),
            1,
            "blunt 2-vertex spike ridge must emit exactly 1 deduplicated minimum, got {minima:?}"
        );
        let p = spike_minima[0].prominence_mm.unwrap_or(0.0);
        assert!(p >= 0.95, "spike prominence must be >= 0.95 mm, got {p}");
        assert!(
            minima.iter().all(|m| m.position.z < -0.5),
            "flat ceiling corners must not emit minima: {minima:?}"
        );
    }

    #[test]
    fn scan_minima_preserves_all_micro_scale_markings_with_accurate_prominence() {
        // 0.5 mm pitch grid: two >2-ring coplanar micro-bumps at (-1.5, 0, -0.12)
        // and (+1.5, 0, -0.12) on solid backing z=0.0, plus one true spike at (0, 1.5, -0.80).
        let xs: Vec<f32> = (-6..=6).map(|i| i as f32 * 0.5).collect();
        let ys: Vec<f32> = (-6..=6).map(|i| i as f32 * 0.5).collect();
        let soup = build_bottom_heightfield_slab_soup(
            &xs,
            &ys,
            &|_, _, x, y| {
                if ((x - (-1.5)).abs() < 1e-3 || (x - 1.5).abs() < 1e-3) && y.abs() < 1e-3 {
                    -0.12
                } else if x.abs() < 1e-3 && (y - 1.5).abs() < 1e-3 {
                    -0.80
                } else {
                    0.0
                }
            },
            2.0,
        );
        let mesh = IndexedMesh::from_triangle_soup(&soup, 1e-5);
        let minima = scan_minima_internal(&mesh, Some(2), None);
        let micro_hits: Vec<&LocalMinimum> = minima
            .iter()
            .filter(|m| (m.position.z - (-0.12)).abs() < 0.05)
            .collect();
        assert_eq!(
            micro_hits.len(),
            2,
            "both coplanar -0.12 mm micro-bumps must survive with zero suppression, got {micro_hits:?}"
        );
        for hit in &micro_hits {
            let p = hit.prominence_mm.unwrap_or(0.0);
            assert!(
                (0.10..=0.15).contains(&p),
                "micro-bump prominence must be in 0.10..=0.15 mm, got {p} for {hit:?}"
            );
        }
        let deep_hits: Vec<&LocalMinimum> = minima
            .iter()
            .filter(|m| (m.position.z - (-0.80)).abs() < 0.05)
            .collect();
        assert_eq!(
            deep_hits.len(),
            1,
            "real -0.80 mm spike must survive: {minima:?}"
        );
        assert!(deep_hits[0].prominence_mm.unwrap_or(0.0) >= 0.75);
    }

    #[test]
    fn scan_minima_preserves_dense_sculpted_lobe_thin_rim_and_multilayer_features() {
        // (1) High-poly sculpted chin/heel lobe: 0.025 mm fine center grid (49x49 within +-0.60 mm)
        // inside a R=1.8 mm smooth spherical cap reaching z = -1.80 mm at (0,0) with >1000 vertices
        // inside 0.35 mm of the apex (old MAX_FLOOD_VISITED=96 starved before Δz=0.25 mm).
        let mut xs = vec![-2.5, -1.8, -1.2, -0.8];
        for i in -24..=24 {
            xs.push(i as f32 * 0.025);
        }
        xs.extend_from_slice(&[0.8, 1.2, 1.8, 2.5]);
        let ys = xs.clone();
        let lobe_soup = build_bottom_heightfield_slab_soup(
            &xs,
            &ys,
            &|_, _, x, y| {
                let r_sq = x * x + y * y;
                let cap_r = 1.8f32;
                if r_sq < cap_r * cap_r {
                    -((cap_r * cap_r - r_sq).sqrt())
                } else {
                    0.0
                }
            },
            2.0,
        );
        let lobe_mesh = IndexedMesh::from_triangle_soup(&lobe_soup, 1e-6);
        let lobe_minima = scan_minima_internal(&lobe_mesh, Some(2), None);
        let apex_hits: Vec<&LocalMinimum> =
            lobe_minima.iter().filter(|m| m.position.z < -1.5).collect();
        assert_eq!(
            apex_hits.len(),
            1,
            "dense high-poly spherical lobe apex must not be starved out: {lobe_minima:?}"
        );
        assert!(
            apex_hits[0].prominence_mm.unwrap_or(0.0) >= 0.45,
            "unbounded dense lobe prominence must be >= 0.45, got {:?}",
            apex_hits[0].prominence_mm
        );

        // (2) Thin 0.20 mm cloak hem / blade tip with no escape basin: total rise across
        // underside is 0.18 mm (< 0.25 mm) and top skin sits +0.20 mm above. Must preserve!
        let hem_xs = [-1.5, -0.5, 0.0, 0.5, 1.5];
        let hem_ys = [-1.5, -0.5, 0.0, 0.5, 1.5];
        let hem_soup = build_bottom_heightfield_slab_soup(
            &hem_xs,
            &hem_ys,
            &|_, _, x, y| {
                if x.abs() < 1e-3 && y.abs() < 1e-3 {
                    -0.18
                } else {
                    0.0
                }
            },
            0.05,
        );
        let hem_mesh = IndexedMesh::from_triangle_soup(&hem_soup, 1e-6);
        let hem_minima = scan_minima_internal(&hem_mesh, Some(2), None);
        assert!(
            hem_minima
                .iter()
                .any(|m| (m.position.z - (-0.18)).abs() < 0.05),
            "thin 0.20 mm hanging hem/blade tip with no escape must be preserved: {hem_minima:?}"
        );

        // (3) Multi-layer 0.20 mm bump + steep 65 deg 0.14 mm tooth over z=0 ceiling
        // (saddle escapes to flat z=0 ceiling, so both failed old < 0.25 mm drop).
        let f_xs = [
            -4.0, -2.5, -1.5, -1.0, -0.5, 0.0, 1.0, 1.435, 1.5, 1.565, 2.0, 4.0,
        ];
        let f_ys = [-2.0, -1.0, -0.065, 0.0, 0.065, 1.0, 2.0];
        let feat_soup = build_bottom_heightfield_slab_soup(
            &f_xs,
            &f_ys,
            &|_, _, x, y| {
                if (x - (-1.5)).abs() < 1e-3 && y.abs() < 1e-3 {
                    -0.20
                } else if (x - 1.5).abs() < 1e-3 && y.abs() < 1e-3 {
                    -0.14 // with dx=0.065 -> ~65 deg steep tooth!
                } else {
                    0.0
                }
            },
            2.0,
        );
        let feat_mesh = IndexedMesh::from_triangle_soup(&feat_soup, 1e-6);
        let feat_minima = scan_minima_internal(&feat_mesh, Some(2), None);
        assert!(
            feat_minima
                .iter()
                .any(|m| (m.position.x - (-1.5)).abs() < 0.05),
            "multi-layer -0.20 mm (4-layer) feature must be preserved: {feat_minima:?}"
        );
        assert!(
            feat_minima
                .iter()
                .any(|m| (m.position.x - 1.5).abs() < 0.05),
            "steep 65 deg -0.14 mm sharp tooth must be preserved: {feat_minima:?}"
        );
    }

    #[test]
    fn verify_combined_slice_islands_detects_and_clears_with_support() {
        let make_box = |x0: f32, y0: f32, z0: f32, x1: f32, y1: f32, z1: f32| -> Vec<f32> {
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
                [0, 3, 2],
                [0, 2, 1],
                [4, 5, 6],
                [4, 6, 7],
                [0, 5, 4],
                [0, 1, 5],
                [3, 7, 6],
                [3, 6, 2],
                [0, 4, 7],
                [0, 7, 3],
                [1, 6, 5],
                [1, 2, 6],
            ];
            let mut out = Vec::new();
            for t in tris {
                for i in t {
                    out.extend_from_slice(&v[i]);
                }
            }
            out
        };

        // Floating box [0..4] × [0..4] × [2.0..4.0]
        let model_soup = make_box(0.0, 0.0, 2.0, 4.0, 4.0, 4.0);
        let model_mesh = IndexedMesh::from_triangle_soup(&model_soup, 1e-5);

        let without_support =
            verify_combined_slice_islands(&model_mesh, &[], 0.05, 0.05, 0.10, None, None);
        assert_eq!(
            without_support.len(),
            1,
            "expected 1 detached floating island: {without_support:?}"
        );

        // Support pillar rising to Z=2.05 connects the floating box to the plate (Z=0)
        let full_support = make_box(1.5, 1.5, 0.0, 2.5, 2.5, 2.05);
        let with_support =
            verify_combined_slice_islands(&model_mesh, &full_support, 0.05, 0.05, 0.10, None, None);
        assert!(
            with_support.is_empty(),
            "support touching Z=2.0 must clear residual island: {with_support:?}"
        );

        // Short support stopping 0.40 mm below the floating box leaves the island detached
        let short_support = make_box(1.5, 1.5, 0.0, 2.5, 2.5, 1.6);
        let with_short = verify_combined_slice_islands(
            &model_mesh,
            &short_support,
            0.05,
            0.05,
            0.10,
            None,
            None,
        );
        assert_eq!(
            with_short.len(),
            1,
            "support stopping 0.40 mm short must still flag residual island: {with_short:?}"
        );
    }

    #[test]
    fn verify_combined_slice_islands_samples_printer_layer_centers() {
        let make_box = |x0: f32, y0: f32, z0: f32, x1: f32, y1: f32, z1: f32| -> Vec<f32> {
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
                [0, 3, 2],
                [0, 2, 1],
                [4, 5, 6],
                [4, 6, 7],
                [0, 5, 4],
                [0, 1, 5],
                [3, 7, 6],
                [3, 6, 2],
                [0, 4, 7],
                [0, 7, 3],
                [1, 6, 5],
                [1, 2, 6],
            ];
            let mut out = Vec::new();
            for t in tris {
                for i in t {
                    out.extend_from_slice(&v[i]);
                }
            }
            out
        };

        // A 0.01 mm slab spanning Z 0.070..0.080 at H=0.05 crosses the printer
        // layer center Z=0.075 but falls between the old verifier planes 0.05
        // and 0.10. It must be measured on the printer plane and reported.
        let model_soup = make_box(0.0, 0.0, 0.070, 4.0, 4.0, 0.080);
        let model_mesh = IndexedMesh::from_triangle_soup(&model_soup, 1e-5);
        let residuals =
            verify_combined_slice_islands(&model_mesh, &[], 0.05, 0.05, 0.10, None, None);
        assert_eq!(
            residuals.len(),
            1,
            "the thin slab must be sampled at the printer layer center Z=0.075: {residuals:?}"
        );
    }

    #[test]
    fn scan_minima_twin_equal_z_spikes_do_not_mutually_cap_prominence() {
        let xs = [-2.5, -1.5, -0.75, -0.25, 0.0, 0.25, 0.75, 1.5, 2.5];
        let ys = [-2.5, -1.5, -0.5, 0.0, 0.5, 1.5, 2.5];
        let soup = build_bottom_heightfield_slab_soup(
            &xs,
            &ys,
            &|_, _, x, y| {
                if y.abs() < 1e-3 {
                    if (x - (-0.75)).abs() < 1e-3 || (x - 0.75).abs() < 1e-3 {
                        -1.00
                    } else if (x - (-0.25)).abs() < 1e-3 || (x - 0.25).abs() < 1e-3 {
                        -0.95
                    } else if x.abs() < 1e-3 {
                        -0.90
                    } else {
                        0.0
                    }
                } else {
                    0.0
                }
            },
            2.0,
        );
        let mesh = IndexedMesh::from_triangle_soup(&soup, 1e-5);
        let minima = scan_minima_internal(&mesh, Some(2), None);
        let mut fang_hits: Vec<&LocalMinimum> =
            minima.iter().filter(|m| m.position.z < -0.5).collect();
        assert_eq!(
            fang_hits.len(),
            2,
            "both equal-Z -1.00 mm fangs must be emitted: {minima:?}"
        );
        assert_eq!(
            minima.len(),
            2,
            "only the two fangs should emit minima: {minima:?}"
        );
        fang_hits.sort_by_key(|m| m.vertex_index);
        let senior = fang_hits[0];
        let junior = fang_hits[1];
        let junior_prom = junior.prominence_mm.unwrap_or(0.0);
        assert!(
            (0.08..=0.12).contains(&junior_prom),
            "junior fang prominence must be in 0.08..=0.12 mm, got {junior_prom} ({junior:?})"
        );
        let senior_prom = senior.prominence_mm.unwrap_or(0.0);
        assert!(
            senior_prom >= 0.95,
            "senior fang must not escape onto junior fang (prominence >= 0.95 mm), got {senior_prom} ({senior:?})"
        );
    }

    #[test]
    fn scan_minima_blunt_plateau_never_mutually_annihilates_under_vertex_reordering() {
        let build_chain_mesh = |xs_tip: [f32; 3], z_tip: [f32; 3]| -> (IndexedMesh, [u32; 3]) {
            let xs = [-2.0, -0.8, xs_tip[0], xs_tip[1], xs_tip[2], 0.8, 2.0];
            let ys = [-2.0, -0.8, 0.0, 0.8, 2.0];
            let soup = build_bottom_heightfield_slab_soup(
                &xs,
                &ys,
                &|ix, iy, _, _| {
                    if iy == 2 {
                        match ix {
                            2 => z_tip[0],
                            3 => z_tip[1],
                            4 => z_tip[2],
                            _ => 0.0,
                        }
                    } else {
                        0.0
                    }
                },
                2.0,
            );
            let mesh = IndexedMesh::from_triangle_soup(&soup, 1e-6);
            let find_v = |tx: f32| -> u32 {
                (0..mesh.vertex_count())
                    .find(|&vi| {
                        let p = mesh.positions[vi];
                        (p.x - tx).abs() < 1e-4 && p.y.abs() < 1e-4 && p.z < -0.5
                    })
                    .expect("locate tip vertex") as u32
            };
            let tip_vs = [find_v(xs_tip[0]), find_v(xs_tip[1]), find_v(xs_tip[2])];
            (mesh, tip_vs)
        };

        let reorder_tip_first = |mesh: &IndexedMesh, tip_order: [u32; 3]| -> IndexedMesh {
            let n = mesh.vertex_count();
            let mut old_to_new = vec![0u32; n];
            let mut new_positions = Vec::with_capacity(n);
            for (new_idx, &old_v) in tip_order.iter().enumerate() {
                old_to_new[old_v as usize] = new_idx as u32;
                new_positions.push(mesh.positions[old_v as usize]);
            }
            for old_v in 0..n {
                let v_u32 = old_v as u32;
                if !tip_order.contains(&v_u32) {
                    old_to_new[old_v] = new_positions.len() as u32;
                    new_positions.push(mesh.positions[old_v]);
                }
            }
            let new_triangles = mesh
                .triangles
                .iter()
                .map(|&[a, b, c]| {
                    [
                        old_to_new[a as usize],
                        old_to_new[b as usize],
                        old_to_new[c as usize],
                    ]
                })
                .collect();
            IndexedMesh {
                positions: new_positions,
                triangles: new_triangles,
            }
        };

        let jitter_cases: [([f32; 3], &str); 5] = [
            ([-1.0, -1.0, -1.0], "zero jitter"),
            ([-1.0, -1.0 - 5e-6, -1.0], "center -5e-6 jitter"),
            ([-1.0, -1.0 + 5e-6, -1.0], "center +5e-6 jitter"),
            ([-1.0 - 5e-6, -1.0, -1.0], "left -5e-6 jitter"),
            ([-1.0 - 4e-6, -1.0, -1.0 + 4e-6], "monotone +/-4e-6 jitter"),
        ];

        for (z_tip, label) in jitter_cases {
            let (base_mesh, [l, c, r]) = build_chain_mesh([-0.25, 0.0, 0.25], z_tip);
            let perms = [
                ("left outer index 0 (L,C,R)", [l, c, r]),
                ("left outer index 0 (L,R,C)", [l, r, c]),
                ("center index 0 (C,L,R)", [c, l, r]),
                ("center index 0 (C,R,L)", [c, r, l]),
                ("right outer index 0 (R,L,C)", [r, l, c]),
                ("right outer index 0 (R,C,L)", [r, c, l]),
            ];
            for (perm_name, order) in perms {
                let reordered = reorder_tip_first(&base_mesh, order);
                let minima = scan_minima_internal(&reordered, Some(2), None);
                assert_eq!(
                    minima.len(),
                    1,
                    "valid <=0.60 mm blunt plateau ({label}, {perm_name}) must emit exactly 1 minimum, got {minima:?}"
                );
                assert!(minima[0].position.z < -0.5);
            }
        }

        // 0.70 mm 3-vertex chain exceeding MAX_PLATEAU_XY_MM = 0.60 must be permutation-invariant (0 minima).
        let (wide_mesh, [wl, wc, wr]) = build_chain_mesh([-0.35, 0.0, 0.35], [-1.0, -1.0, -1.0]);
        let wide_perms = [
            ("outer left index 0", [wl, wc, wr]),
            ("center index 0", [wc, wl, wr]),
            ("outer right index 0", [wr, wc, wl]),
        ];
        let mut wide_counts = Vec::new();
        for (perm_name, order) in wide_perms {
            let reordered = reorder_tip_first(&wide_mesh, order);
            let minima = scan_minima_internal(&reordered, Some(2), None);
            assert!(
                minima.is_empty(),
                "0.70 mm chain (> MAX_PLATEAU_XY_MM=0.60) under {perm_name} must emit 0 minima, got {minima:?}"
            );
            wide_counts.push(minima.len());
        }
        assert!(wide_counts.windows(2).all(|w| w[0] == w[1]));
    }

    #[test]
    fn k11_unescaped_bounded_micro_dimple_reports_true_prominence_not_early_cap() {
        // Closed thin pancake (radius 1.0 mm < MAX_FLOOD_XY_MM=2.50, total Z thickness 0.04 mm)
        // with a 0.02 mm micro-dimple at the bottom center (z = -0.02, ring z = 0.0, top z = 0.02).
        // The flood cannot escape to a lower vertex AND never reaches EARLY_PROMINENCE_CAP_MM (1.50).
        // True prominence must be <= 0.05 mm, NOT 1.50 mm.
        let n_seg = 12usize;
        let r = 1.0_f32;
        let mut positions = Vec::with_capacity(2 + 2 * n_seg);
        let bot_center = 0u32;
        positions.push(Vec3::new(0.0, 0.0, -0.02));
        let top_center = 1u32;
        positions.push(Vec3::new(0.0, 0.0, 0.02));
        for i in 0..n_seg {
            let a = (i as f32) * std::f32::consts::TAU / (n_seg as f32);
            positions.push(Vec3::new(r * a.cos(), r * a.sin(), 0.0));
        }
        for i in 0..n_seg {
            let a = (i as f32) * std::f32::consts::TAU / (n_seg as f32);
            positions.push(Vec3::new(r * a.cos(), r * a.sin(), 0.02));
        }
        let mut triangles = Vec::new();
        for i in 0..n_seg {
            let j = (i + 1) % n_seg;
            let b0 = (2 + i) as u32;
            let b1 = (2 + j) as u32;
            let t0 = (2 + n_seg + i) as u32;
            let t1 = (2 + n_seg + j) as u32;
            // Bottom fan (outward -Z normal)
            triangles.push([bot_center, b1, b0]);
            // Top fan (outward +Z normal)
            triangles.push([top_center, t0, t1]);
            // Side wall
            triangles.push([b0, b1, t1]);
            triangles.push([b0, t1, t0]);
        }
        let mesh = IndexedMesh {
            positions,
            triangles,
            ..Default::default()
        };
        let minima = scan_minima_internal(&mesh, Some(2), None);
        assert_eq!(
            minima.len(),
            1,
            "expected 1 micro-dimple minimum, got {minima:?}"
        );
        let prom = minima[0]
            .prominence_mm
            .expect("prominence_mm must be populated");
        assert!(
            prom <= 0.05,
            "K11: unescaped bounded 0.02mm micro-dimple must report true prominence <= 0.05mm, got {prom}"
        );
    }
}

#[cfg(test)]
mod verify_cache_tests {
    use super::*;

    #[test]
    fn cached_slice_verification_matches_combined_soup() {
        let make_box = |x0: f32, y0: f32, z0: f32, x1: f32, y1: f32, z1: f32| -> Vec<f32> {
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
                [0, 3, 2],
                [0, 2, 1],
                [4, 5, 6],
                [4, 6, 7],
                [0, 5, 4],
                [0, 1, 5],
                [3, 7, 6],
                [3, 6, 2],
                [0, 4, 7],
                [0, 7, 3],
                [1, 6, 5],
                [1, 2, 6],
            ];
            let mut out = Vec::new();
            for t in tris {
                for i in t {
                    out.extend_from_slice(&v[i]);
                }
            }
            out
        };

        let model_soup = make_box(0.0, 0.0, 2.0, 4.0, 4.0, 4.0);
        let full_support = make_box(1.5, 1.5, 0.0, 2.5, 2.5, 2.05);
        let short_support = make_box(1.5, 1.5, 0.0, 2.5, 2.5, 1.6);
        let model_mesh = IndexedMesh::from_triangle_soup(&model_soup, 1e-5);
        let entry = get_or_cache_verify_model("cached-verify-test", &model_soup);
        let supports: [&[f32]; 3] = [&[], &full_support, &short_support];
        for support in supports {
            let expected =
                verify_combined_slice_islands(&model_mesh, support, 0.05, 0.05, 0.10, None, None);
            let actual = verify_combined_slice_islands_cached(
                &entry,
                None,
                support,
                None,
                &[],
                0.05,
                0.05,
                0.10,
                None,
                None,
            );
            assert_eq!(
                format!("{expected:?}"),
                format!("{actual:?}"),
                "cached verification must match combined-soup verification"
            );
        }
    }

    fn primitive_cylinder_z(config: [f64; 16]) -> Vec<u8> {
        // config = [cx, cy, z0, z1, radius, unused, unused, unused, ...]
        let (cx, cy, z0, z1, radius) = (config[0], config[1], config[2], config[3], config[4]);
        let height = z1 - z0;
        let mut record = vec![0u8; dragonfruit_islands::primitives::SUPPORT_PRIMITIVE_RECORD_BYTES];
        record[0..4].copy_from_slice(&1u32.to_le_bytes()); // cylinder
        record[4..8].copy_from_slice(&8u32.to_le_bytes()); // radialSegments
        record[8..12].copy_from_slice(&1u32.to_le_bytes()); // heightSegments
        record[16..24].copy_from_slice(&radius.to_le_bytes());
        record[24..32].copy_from_slice(&radius.to_le_bytes());
        record[32..40].copy_from_slice(&height.to_le_bytes());
        // Rotate local Y onto world Z, then translate to the segment centre.
        let matrix = [
            1.0,
            0.0,
            0.0,
            0.0,
            0.0,
            0.0,
            1.0,
            0.0,
            0.0,
            -1.0,
            0.0,
            0.0,
            cx,
            cy,
            (z0 + z1) / 2.0,
            1.0,
        ];
        for (i, value) in matrix.iter().enumerate() {
            record[40 + i * 8..48 + i * 8].copy_from_slice(&value.to_le_bytes());
        }
        record
    }

    fn soup_of_triangles(triangles: &[Triangle]) -> Vec<f32> {
        let mut soup = Vec::with_capacity(triangles.len() * 9);
        for tri in triangles {
            for v in [tri.a, tri.b, tri.c] {
                soup.extend_from_slice(&[v.x, v.y, v.z]);
            }
        }
        soup
    }

    #[test]
    fn cached_primitive_verification_matches_soup_and_patch_cache() {
        let make_box = |x0: f32, y0: f32, z0: f32, x1: f32, y1: f32, z1: f32| -> Vec<f32> {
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
                [0, 3, 2],
                [0, 2, 1],
                [4, 5, 6],
                [4, 6, 7],
                [0, 5, 4],
                [0, 1, 5],
                [3, 7, 6],
                [3, 6, 2],
                [0, 4, 7],
                [0, 7, 3],
                [1, 6, 5],
                [1, 2, 6],
            ];
            let mut out = Vec::new();
            for t in tris {
                for i in t {
                    out.extend_from_slice(&v[i]);
                }
            }
            out
        };

        let model_soup = make_box(0.0, 0.0, 2.0, 4.0, 4.0, 4.0);
        let model_mesh = IndexedMesh::from_triangle_soup(&model_soup, 1e-5);
        let entry = get_or_cache_verify_model("primitive-verify-test", &model_soup);
        let base_prim = primitive_cylinder_z([
            2.0, 2.0, 0.0, 2.05, 0.5, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0,
        ]);
        let base_triangles =
            dragonfruit_islands::primitives::expand_support_primitives(&base_prim).unwrap();
        let base_soup = soup_of_triangles(&base_triangles);

        let expected =
            verify_combined_slice_islands(&model_mesh, &base_soup, 0.05, 0.05, 0.10, None, None);
        let actual = verify_combined_slice_islands_cached_inputs(
            &entry,
            Some("prim-base-id"),
            SupportGeometryInput::Primitives(base_prim.as_slice()),
            None,
            SupportGeometryInput::Primitives(&[] as &[u8]),
            0.05,
            0.05,
            0.10,
            None,
            None,
        )
        .unwrap();
        assert_eq!(
            format!("{expected:?}"),
            format!("{actual:?}"),
            "primitive cached verification must match the soup verification"
        );

        let patch_prim = primitive_cylinder_z([
            1.5, 1.5, 0.0, 2.05, 0.4, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0,
        ]);
        let patch_triangles =
            dragonfruit_islands::primitives::expand_support_primitives(&patch_prim).unwrap();
        let mut merged_soup = base_soup.clone();
        merged_soup.extend(soup_of_triangles(&patch_triangles));
        let expected_patch =
            verify_combined_slice_islands(&model_mesh, &merged_soup, 0.05, 0.05, 0.10, None, None);
        let actual_patch = verify_combined_slice_islands_cached_inputs(
            &entry,
            Some("prim-base-id"),
            SupportGeometryInput::Primitives(base_prim.as_slice()),
            Some("prim-patch-id"),
            SupportGeometryInput::Primitives(patch_prim.as_slice()),
            0.05,
            0.05,
            0.10,
            None,
            None,
        )
        .unwrap();
        assert_eq!(
            format!("{expected_patch:?}"),
            format!("{actual_patch:?}"),
            "incrementally merged primitive masks must match the full soup verification"
        );
    }

    #[test]
    fn incremental_patch_verification_matches_fresh_full_scan() {
        let make_box = |x0: f32, y0: f32, z0: f32, x1: f32, y1: f32, z1: f32| -> Vec<f32> {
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
                [0, 3, 2],
                [0, 2, 1],
                [4, 5, 6],
                [4, 6, 7],
                [0, 5, 4],
                [0, 1, 5],
                [3, 7, 6],
                [3, 6, 2],
                [0, 4, 7],
                [0, 7, 3],
                [1, 6, 5],
                [1, 2, 6],
            ];
            let mut out = Vec::new();
            for t in tris {
                for i in t {
                    out.extend_from_slice(&v[i]);
                }
            }
            out
        };

        let model_soup = make_box(0.0, 0.0, 2.0, 4.0, 4.0, 4.0);
        let model_mesh = IndexedMesh::from_triangle_soup(&model_soup, 1e-5);
        let entry = get_or_cache_verify_model("incremental-patch-verify-test", &model_soup);
        let base_prim = primitive_cylinder_z([
            2.0, 2.0, 0.0, 2.05, 0.5, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0,
        ]);
        let base_tris =
            dragonfruit_islands::primitives::expand_support_primitives(&base_prim).unwrap();
        let mut merged_soup = soup_of_triangles(&base_tris);

        let run_cached = |patch: &[u8], patch_id: Option<&str>| {
            verify_combined_slice_islands_cached_inputs(
                &entry,
                Some("incremental-base-id"),
                SupportGeometryInput::Primitives(base_prim.as_slice()),
                patch_id,
                SupportGeometryInput::Primitives(patch),
                0.05,
                0.05,
                0.10,
                None,
                None,
            )
            .unwrap()
        };
        // Tracker HashMap iteration order is not stable across independent
        // scans; compare the full geometry/attribution multiset and assert the
        // residual ids are still the contiguous rv0..rvN sequence.
        let canonical_islands = |islands: &[VoxelIsland]| -> Vec<String> {
            let mut ids: Vec<String> = islands.iter().map(|i| i.id.clone()).collect();
            ids.sort();
            let expected_ids: Vec<String> = (0..islands.len()).map(|i| format!("rv{i}")).collect();
            assert_eq!(ids, expected_ids, "residual ids must be rv0..rvN");
            let mut rows: Vec<String> = islands
                .iter()
                .map(|i| {
                    format!(
                        "{}|{:?}|{}|{}|{}|{}|{}|{:?}|{:?}",
                        i.source,
                        i.contact,
                        i.base_z,
                        i.raw_base_z,
                        i.area_mm2,
                        i.peak_area_mm2,
                        i.is_detached,
                        i.layer_span,
                        i.contact_voxels
                    )
                })
                .collect();
            rows.sort();
            rows
        };
        let assert_matches_full = |actual: &[VoxelIsland], support_soup: &[f32]| {
            let expected = verify_combined_slice_islands(
                &model_mesh,
                support_soup,
                0.05,
                0.05,
                0.10,
                None,
                None,
            );
            assert_eq!(
                canonical_islands(&expected),
                canonical_islands(actual),
                "incremental patch verification must match a fresh full scan"
            );
        };
        let patch_layers = |prim: &[u8]| -> Vec<usize> {
            let (job, scan_z_min, max_z) =
                verification_scan_job(&model_mesh, 0.05, 0.05, 0.10, None, None).unwrap();
            let tris = dragonfruit_islands::primitives::expand_support_primitives(prim).unwrap();
            let masks = rasterize_island_scan_masks(&job, &tris, scan_z_min, max_z);
            masks
                .iter()
                .enumerate()
                .filter(|(_, mask)| !mask.is_blank())
                .map(|(l, _)| l)
                .collect()
        };

        // Initial full pass populates the per-layer verification cache.
        let base_actual = run_cached(&[], None);
        assert_matches_full(&base_actual, &merged_soup);
        assert_eq!(
            entry
                .verification_layer_reuses
                .load(std::sync::atomic::Ordering::Relaxed),
            0
        );

        // Patch touching exactly one layer (layer 1, immediately below the
        // model bottom layer 2): exercises neighbor-layer prev coupling.
        let patch_one_layer = primitive_cylinder_z([
            1.0, 2.0, 1.95, 2.00, 0.3, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0,
        ]);
        let one_layers = patch_layers(&patch_one_layer);
        assert_eq!(
            one_layers.len(),
            1,
            "patch must touch exactly one scan layer"
        );
        let before = entry
            .verification_layer_reuses
            .load(std::sync::atomic::Ordering::Relaxed);
        let one_layer_actual = run_cached(&patch_one_layer, Some("inc-patch-one"));
        assert!(
            entry
                .verification_layer_reuses
                .load(std::sync::atomic::Ordering::Relaxed)
                > before,
            "patch pass must reuse cached layer scan results"
        );
        merged_soup.extend(soup_of_triangles(
            &dragonfruit_islands::primitives::expand_support_primitives(&patch_one_layer).unwrap(),
        ));
        assert_matches_full(&one_layer_actual, &merged_soup);

        // Patch spanning multiple layers (1..=3) and therefore multiple
        // boundary layers including the unchanged layers after it.
        let patch_multi_layer = primitive_cylinder_z([
            3.0, 2.0, 1.95, 2.12, 0.3, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0,
        ]);
        let multi_layers = patch_layers(&patch_multi_layer);
        assert_eq!(
            multi_layers.len(),
            3,
            "patch must span multiple scan layers"
        );
        assert_eq!(
            multi_layers,
            (multi_layers[0]..multi_layers[0] + 3).collect::<Vec<_>>()
        );
        let multi_layer_actual = run_cached(&patch_multi_layer, Some("inc-patch-multi"));
        merged_soup.extend(soup_of_triangles(
            &dragonfruit_islands::primitives::expand_support_primitives(&patch_multi_layer)
                .unwrap(),
        ));
        assert_matches_full(&multi_layer_actual, &merged_soup);

        // Patch high in the model above the bottom range, with many unchanged
        // model layers above and below it.
        let patch_upper = primitive_cylinder_z([
            3.0, 1.5, 2.95, 3.05, 0.25, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0,
        ]);
        let upper_layers = patch_layers(&patch_upper);
        assert_eq!(
            upper_layers.len(),
            2,
            "upper patch must touch two scan layers"
        );
        assert!(upper_layers[0] > multi_layers[2] + 10);
        let upper_actual = run_cached(&patch_upper, Some("inc-patch-upper"));
        merged_soup.extend(soup_of_triangles(
            &dragonfruit_islands::primitives::expand_support_primitives(&patch_upper).unwrap(),
        ));
        assert_matches_full(&upper_actual, &merged_soup);

        // No-op follow-up pass must reuse every layer and remain identical.
        let before = entry
            .verification_layer_reuses
            .load(std::sync::atomic::Ordering::Relaxed);
        let repeat_actual = run_cached(&[], None);
        assert!(
            entry
                .verification_layer_reuses
                .load(std::sync::atomic::Ordering::Relaxed)
                > before,
            "unchanged follow-up pass must hit the layer cache"
        );
        assert_matches_full(&repeat_actual, &merged_soup);

        // Changing a scan-affecting parameter (support buffer) must invalidate
        // the layer cache and still match a fresh full scan.
        let expected_buffered =
            verify_combined_slice_islands(&model_mesh, &merged_soup, 0.05, 0.05, 0.15, None, None);
        let actual_buffered = verify_combined_slice_islands_cached_inputs(
            &entry,
            Some("incremental-base-id"),
            SupportGeometryInput::Primitives(base_prim.as_slice()),
            None,
            SupportGeometryInput::Primitives(&[] as &[u8]),
            0.05,
            0.05,
            0.15,
            None,
            None,
        )
        .unwrap();
        assert_eq!(
            canonical_islands(&expected_buffered),
            canonical_islands(&actual_buffered),
            "scan-key change must recompute every layer"
        );
    }
}

#[cfg(test)]
mod scan_profile {
    use super::*;
    use std::time::Instant;

    /// Headless profile of the combined scan phases on a real STL.
    ///
    /// Run with:
    ///   DF_PROFILE_STL=E:/tmp/df-as/snowman_01.stl \
    ///     cargo test --release scan_profile -- --ignored --nocapture
    #[test]
    #[ignore = "manual performance profile; needs DF_PROFILE_STL"]
    fn profile_combined_phases() {
        let path = std::env::var("DF_PROFILE_STL").expect("set DF_PROFILE_STL to an STL");
        let layer_height_mm = 0.05_f64;
        let px_mm = 0.1_f64;
        let identity = [
            1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0,
        ];
        let load_start = Instant::now();
        let mesh = load_and_transform_mesh(&path, identity, [0.0, 0.0, 0.0]).unwrap();
        eprintln!(
            "load {:.3}s triangles={}",
            load_start.elapsed().as_secs_f64(),
            mesh.triangle_count()
        );

        let soup = mesh.to_triangle_soup();
        let triangles = dragonfruit_slicing_engine::geometry::parse_triangles(&soup);
        let bbox = mesh.bbox();

        let profile_voxel = |px: f64, layer: f64, label: &str| {
            let gw = ((bbox.max.x as f64 - bbox.min.x as f64) / px)
                .ceil()
                .max(1.0) as i32;
            let gh = ((bbox.max.y as f64 - bbox.min.y as f64) / px)
                .ceil()
                .max(1.0) as i32;
            let n = ((bbox.max.z as f64 - bbox.min.z as f64) / layer)
                .ceil()
                .max(0.0) as usize;
            let start = Instant::now();
            let (masks, _, _, _, _, _) = rasterize_for_island_scan(
                &triangles,
                bbox.min.x as f64,
                bbox.max.x as f64,
                bbox.min.y as f64,
                bbox.max.y as f64,
                bbox.min.z as f64,
                bbox.max.z as f64,
                px,
                layer,
            );
            let raster = start.elapsed().as_secs_f64();
            let scan_start = Instant::now();
            let job = IslandScanJob {
                px_mm: px,
                support_buffer_mm: 0.6,
                connectivity: Connectivity::Eight,
                min_island_area_mm2: 0.0001,
                layer_height_mm: layer,
                grid: GridRef {
                    origin_x: bbox.min.x as f64,
                    origin_z: -bbox.max.y as f64,
                    width: gw,
                    height: gh,
                    px_mm: px,
                },
                num_layers: n as u32,
                min_overlap_px: 1,
                overlap_neighborhood_px: 1,
                candidate_only: true,
                bbox_min_z: bbox.min.z as f64,
                plate_z: 0.0,
            };
            let result = run_island_scan(&job, &masks, None);
            let scan = scan_start.elapsed().as_secs_f64();
            eprintln!(
                "{label} grid={}x{}x{} cells={} raster={:.3}s scan={:.3}s islands={}",
                gw,
                gh,
                n,
                gw as u64 * gh as u64 * n as u64,
                raster,
                scan,
                result.islands.len(),
            );
        };
        profile_voxel(px_mm, layer_height_mm, "voxel-fine");

        let minima_start = Instant::now();
        let minima = scan_minima_internal(&mesh, Some(2), Some(layer_height_mm as f32));
        eprintln!(
            "minima {:.3}s count={}",
            minima_start.elapsed().as_secs_f64(),
            minima.len()
        );

        let overhang_start = Instant::now();
        let regions = overhang::classify_overhangs(&mesh, 45.0, 0.25);
        eprintln!(
            "overhang {:.3}s regions={}",
            overhang_start.elapsed().as_secs_f64(),
            regions.len()
        );

        let stability_start = Instant::now();
        let _ = overhang::compute_stability_report(&mesh, 45.0, false);
        eprintln!("stability {:.3}s", stability_start.elapsed().as_secs_f64());
    }
}
