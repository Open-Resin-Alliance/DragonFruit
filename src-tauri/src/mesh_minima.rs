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
    model::{Connectivity, GridRef, IslandScanJob},
    pipeline::run_island_scan,
    rasterize::rasterize_for_island_scan,
    stream::run_island_scan_streaming,
};
use dragonfruit_mesh_repair::{core::mesh::Vec3, IndexedMesh};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use tauri::Emitter;

use crate::overhang;

/// A detected local vertical minimum surviving persistence pruning and the
/// down-facing / even-odd interior filter.
#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct LocalMinimum {
    pub vertex_index: u32,
    pub position: Vec3,
    pub seed_triangle_id: u32,
    #[serde(default)]
    pub persistence_mm: f32,
    #[serde(default)]
    pub basin_area_mm2: f32,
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

fn uf_find(parent: &mut [usize], x: usize) -> usize {
    let mut root = x;
    while parent[root] != root {
        root = parent[root];
    }
    let mut cur = x;
    while parent[cur] != root {
        let next = parent[cur];
        parent[cur] = root;
        cur = next;
    }
    root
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
    let mut vert_to_faces = vec![Vec::new(); vert_count];
    let mut vert_area = vec![0.0_f32; vert_count];
    for fi in 0..tri_count {
        let tri = mesh.triangles[fi];
        let face_id = fi as u32;
        let third_area = mesh.tri_area(face_id) / 3.0;
        for &u in &tri {
            let ui = u as usize;
            vert_to_face[ui] = face_id;
            vert_to_faces[ui].push(face_id);
            vert_area[ui] += third_area;
        }
    }

    let bbox_max_z = mesh
        .positions
        .iter()
        .map(|p| p.z)
        .fold(f32::NEG_INFINITY, f32::max);

    let mut order: Vec<usize> = (0..vert_count).collect();
    order.sort_unstable_by(|&a, &b| {
        mesh.positions[a]
            .z
            .total_cmp(&mesh.positions[b].z)
            .then_with(|| a.cmp(&b))
    });

    // 0D sublevel height-filtration Union-Find sweep (Elder Rule).
    let mut parent: Vec<usize> = (0..vert_count).collect();
    let min_v: Vec<usize> = (0..vert_count).collect();
    let min_z: Vec<f32> = mesh.positions.iter().map(|p| p.z).collect();
    let mut comp_area = vert_area;
    let mut visited = vec![false; vert_count];
    let mut is_birth = vec![false; vert_count];
    let mut death_z: Vec<Option<f32>> = vec![None; vert_count];
    let mut death_area = vec![0.0_f32; vert_count];
    let mut neighbor_roots: Vec<usize> = Vec::with_capacity(16);

    for v in order {
        let neighbors = adj.neighbors(v);
        if neighbors.is_empty() {
            continue;
        }
        visited[v] = true;
        let z_v = mesh.positions[v].z;

        neighbor_roots.clear();
        for &nb in neighbors {
            let nbi = nb as usize;
            if visited[nbi] {
                neighbor_roots.push(uf_find(&mut parent, nbi));
            }
        }

        if neighbor_roots.is_empty() {
            is_birth[v] = true;
            continue;
        }

        neighbor_roots.sort_unstable();
        neighbor_roots.dedup();

        let oldest = *neighbor_roots
            .iter()
            .min_by(|&&a, &&b| {
                min_z[a]
                    .total_cmp(&min_z[b])
                    .then_with(|| min_v[a].cmp(&min_v[b]))
            })
            .unwrap();

        for &r in &neighbor_roots {
            if r == oldest {
                continue;
            }
            let r_min_v = min_v[r];
            if z_v - min_z[r] > 1e-4 {
                death_z[r_min_v] = Some(z_v);
                death_area[r_min_v] = comp_area[r];
            } else {
                // Co-Z flat plateau merge collapses duplicate plateau vertices to oldest.
                is_birth[r_min_v] = false;
            }
            parent[r] = oldest;
            comp_area[oldest] += comp_area[r];
        }

        parent[v] = oldest;
        comp_area[oldest] += comp_area[v];
    }

    let k_layers = k.unwrap_or(2).max(1) as f32;
    let lh = layer_height_mm.unwrap_or(0.05).max(0.01);
    let min_persistence_mm = (k_layers * lh).max(0.05 * k_layers);
    const MIN_BASIN_AREA_MM2: f32 = 0.25;

    let mut survivors: Vec<(usize, f32, f32)> = Vec::new();
    for vi in 0..vert_count {
        if !is_birth[vi] {
            continue;
        }
        let z_v = mesh.positions[vi].z;
        let (persistence_mm, basin_area_mm2) = match death_z[vi] {
            Some(dz) => ((dz - z_v).max(0.0), death_area[vi]),
            None => {
                let root = uf_find(&mut parent, vi);
                ((bbox_max_z - z_v).max(0.0), comp_area[root])
            }
        };
        if death_z[vi].is_some()
            && persistence_mm < min_persistence_mm
            && basin_area_mm2 < MIN_BASIN_AREA_MM2
        {
            continue;
        }
        survivors.push((vi, persistence_mm, basin_area_mm2));
    }

    let bvh_opt = if survivors.is_empty() {
        None
    } else {
        Some(dragonfruit_mesh_repair::core::bvh::Bvh::build(mesh))
    };
    let down = Vec3::new(0.0, 0.0, -1.0);
    let mut minima = Vec::with_capacity(survivors.len());
    for (vi, persistence_mm, basin_area_mm2) in survivors {
        let bvh = bvh_opt.as_ref().unwrap();
        let pos = mesh.positions[vi];
        let perturbed_orig = Vec3::new(pos.x + 1.123e-5, pos.y + 2.456e-5, pos.z - 1e-4);
        // Signed downward winding filters vertices enclosed inside solid shells
        // regardless of local vertex-normal sign (e.g. buried non-booleaned sub-shells).
        let exits = bvh.ray_hit_count_with_filter(mesh, perturbed_orig, down, &|fi| {
            normals[fi as usize].z < 0.0
        });
        let entries = bvh.ray_hit_count_with_filter(mesh, perturbed_orig, down, &|fi| {
            normals[fi as usize].z > 0.0
        });
        if exits <= entries {
            let gap_orig = Vec3::new(pos.x + 1.123e-5, pos.y + 2.456e-5, pos.z - 5e-3);
            if !crate::overhang::is_unreachable_thin_air_gap(bvh, mesh, gap_orig, lh) {
                minima.push(LocalMinimum {
                    vertex_index: vi as u32,
                    position: mesh.positions[vi],
                    seed_triangle_id: vert_to_face[vi],
                    persistence_mm,
                    basin_area_mm2,
                });
            }
        }
    }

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
        };

        let scan_result =
            run_island_scan_streaming(&job, &triangles, bbox.min.z as f64, bbox.max.z as f64, false, None);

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
                let (contact_x, contact_y) = scan_result.grid.pixel_center_to_world_xy(seed.x, seed.y);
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
                    let (contact_x, contact_y) = scan_result.grid.pixel_center_to_world_xy(c.x, c.y);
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
        let voxel_islands = prune_unreachable_voxel_islands(&mesh, voxel_islands, layer_height_mm as f32);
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
) -> Result<CombinedIslandScanResult, String> {
    let tri_count = mesh.triangle_count();
    let vert_count = mesh.vertex_count();
    log::info!(
        "[islands-combined] Mesh loaded: {} triangles, {} vertices",
        tri_count, vert_count,
    );
    let _ = app.emit("island-scan-progress", serde_json::json!({ "done": 5, "total": 100 }));

    let bbox = mesh.bbox();
    let soup = mesh.to_triangle_soup();
    let triangles = dragonfruit_slicing_engine::geometry::parse_triangles(&soup);

    let ox = bbox.min.x as f64;
    let oz = -bbox.max.y as f64;
    let gw = ((bbox.max.x as f64 - bbox.min.x as f64) / px_mm).ceil().max(1.0) as i32;
    let gh = ((bbox.max.y as f64 - bbox.min.y as f64) / px_mm).ceil().max(1.0) as i32;
    let model_height = bbox.max.z as f64 - bbox.min.z as f64;
    let num_layers = (model_height / layer_height_mm).ceil().max(0.0) as usize;

    let connectivity_enum = if connectivity == 4 { Connectivity::Four } else { Connectivity::Eight };

    let job = IslandScanJob {
        px_mm,
        support_buffer_mm,
        connectivity: connectivity_enum,
        min_island_area_mm2: 0.0001,
        layer_height_mm,
        grid: GridRef { origin_x: ox, origin_z: oz, width: gw, height: gh, px_mm },
        num_layers: num_layers as u32,
        min_overlap_px: 1,
        overlap_neighborhood_px: 1,
        candidate_only: true,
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
    let (voxel_islands, minima_islands, overhang_islands, stability) = std::thread::scope(|s| {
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
                px_mm, layer_height_mm,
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
            voxel_islands
        });

        // Thread B: mesh minima scan (uses rayon internally)
        let minima_handle = s.spawn(|| {
            log::info!("[islands-combined] Running mesh minima scan (k={})…", k.unwrap_or(2));
            let minima_start = std::time::Instant::now();
            let minima = scan_minima_internal(&mesh, k, Some(layer_height_mm as f32));
            let minima_sec = minima_start.elapsed().as_secs_f64();
            log::info!("[islands-combined] Minima scan done in {:.1}s — {} minima", minima_sec, minima.len());
            let _ = app_b.emit("island-scan-progress", serde_json::json!({ "done": 80, "total": 100 }));
            minima
        });

        // Thread C: overhang (mesh-normal) classification. Thread D runs the
        // topple report beside it — both are independent passes over the same
        // immutable mesh, and stability used to run after classify finished.
        let overhang_handle = s.spawn(|| {
            log::info!("[islands-combined] Running overhang classification (angle={}°)…", angle_deg);
            let oh_start = std::time::Instant::now();
            let regions = overhang::classify_overhangs(overhang_mesh, angle_deg, oh_px_mm);
            log::info!(
                "[islands-combined] Overhang classification done in {:.1}s — {} regions",
                oh_start.elapsed().as_secs_f64(),
                regions.len(),
            );
            let _ = app_c.emit("island-scan-progress", serde_json::json!({ "done": 90, "total": 100 }));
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

    log::info!(
        "[islands-combined] Complete: {} voxel islands, {} minima islands, {} overhang regions",
        voxel_islands.len(),
        minima_islands.len(),
        overhang_islands.len(),
    );

    let _ = app.emit("island-scan-progress", serde_json::json!({ "done": 100, "total": 100 }));

    Ok(CombinedIslandScanResult {
        voxel_islands,
        minima_islands,
        overhang_islands,
        stability,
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
        )
    })
    .await
    .map_err(|e| format!("Staged island scan panicked: {e}"))?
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

    let mut candidates = HashSet::new();
    if z_range > 1e-5 {
        let b_start = (((search_min_z - z_min as f64) / z_range as f64)
            * (num_buckets as f64 - 1.0))
            .floor()
            .max(0.0) as usize;
        let b_end = (((search_max_z - z_min as f64) / z_range as f64) * (num_buckets as f64 - 1.0))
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
    let exits = bvh.ray_hit_count_with_filter(mesh, orig, down, &|fi| {
        normals[fi as usize].z < 0.0
    });
    let entries = bvh.ray_hit_count_with_filter(mesh, orig, down, &|fi| {
        normals[fi as usize].z > 0.0
    });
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

pub fn verify_combined_slice_islands(
    model_mesh: &IndexedMesh,
    support_soup: &[f32],
    layer_height_mm: f64,
    px_mm: f64,
    support_buffer_mm: f64,
) -> Vec<VoxelIsland> {
    if model_mesh.triangle_count() == 0 {
        return Vec::new();
    }
    let bbox = model_mesh.bbox();
    let model_height = bbox.max.z as f64 - bbox.min.z as f64;
    if model_height <= 0.0 {
        return Vec::new();
    }

    let mut combined_soup = model_mesh.to_triangle_soup();
    if !support_soup.is_empty() {
        combined_soup.extend_from_slice(support_soup);
    }
    let triangles = dragonfruit_slicing_engine::geometry::parse_triangles(&combined_soup);

    let ox = bbox.min.x as f64;
    let oz = -bbox.max.y as f64;
    let gw = ((bbox.max.x as f64 - bbox.min.x as f64) / px_mm)
        .ceil()
        .max(1.0) as i32;
    let gh = ((bbox.max.y as f64 - bbox.min.y as f64) / px_mm)
        .ceil()
        .max(1.0) as i32;
    let scan_z_min = (bbox.min.z as f64 - 2.0 * layer_height_mm).max(0.0);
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
    };

    let scan_result = run_island_scan_streaming(
        &job,
        &triangles,
        scan_z_min,
        bbox.max.z as f64,
        false,
        None,
    );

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
    let epsilon = (layer_height_mm * 1.5) as f32;
    let max_snap_dist = (px_mm * 3.0 + layer_height_mm * 2.5) as f32;
    let max_snap_dist_sq = max_snap_dist * max_snap_dist;
    let plate_grounded_limit = layer_height_mm + 1e-4;
    let model_min_z_guard = (bbox.min.z as f64) - layer_height_mm * 0.5;
    let lh = (layer_height_mm as f32).max(0.01);

    let mut out = Vec::new();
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
        // Mirror `stream.rs` slice height `scan_z_min + (l + 1) * layer_height_mm`.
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
            &z_buckets,
            z_min,
            z_range,
            num_buckets,
            model_mesh,
        );
        let snap_dist = ((contact.x - rx).powi(2)
            + (contact.y - ry).powi(2)
            + (contact.z - rz).powi(2))
        .sqrt();
        if snap_dist > max_snap_dist {
            continue;
        }
        if !contact_is_reachable(&bvh, model_mesh, &normals, contact, lh) {
            continue;
        }
        let mut entry = build_voxel_island_from_scan(idx, island, contact, raw_base_z, Vec::new());
        entry.id = format!("rv{}", out.len());
        out.push(entry);
    }
    out
}

#[tauri::command]
pub async fn verify_supports_slice_islands(
    model_mesh_id: String,
    support_mesh_id: Option<String>,
    layer_height_mm: f64,
    px_mm: f64,
    support_buffer_mm: Option<f64>,
) -> Result<Vec<VoxelIsland>, String> {
    let model_soup = crate::take_stored_soup(&model_mesh_id, "Slice verification model")?;
    let support_soup = match support_mesh_id.as_deref() {
        Some(id) => crate::take_stored_soup(id, "Slice verification supports")?,
        None => Vec::new(),
    };
    let buf = support_buffer_mm.unwrap_or_else(|| (px_mm * 1.5).clamp(0.05, 0.15));

    tauri::async_runtime::spawn_blocking(move || {
        let model_mesh = IndexedMesh::from_triangle_soup(&model_soup, 1e-5);
        let residuals =
            verify_combined_slice_islands(&model_mesh, &support_soup, layer_height_mm, px_mm, buf);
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
        assert!(internal_minima[0].persistence_mm.is_finite());
        assert!(internal_minima[0].persistence_mm >= 2.0);
        assert!(internal_minima[0].basin_area_mm2 > 0.25);
    }

    #[test]
    fn persistence_minima_prunes_shallow_dimple_and_keeps_real_tip() {
        // Open sheet with a shallow micro-dimple (0.03 mm deep, ~0.04 mm² area)
        // and a real hanging cone (1.0 mm deep) sharing a ridge at z = 0.0.
        let mut soup = Vec::new();
        let mut push_tri = |a: [f32; 3], b: [f32; 3], c: [f32; 3]| {
            soup.extend_from_slice(&a);
            soup.extend_from_slice(&b);
            soup.extend_from_slice(&c);
        };

        // Shallow dimple centered at (0, 0, -0.03), rim radius ~0.1 mm at z = 0.
        let dimple_tip = [0.0_f32, 0.0, -0.03];
        let dimple_rim = [
            [-0.1, -0.1, 0.0],
            [0.1, -0.1, 0.0],
            [0.1, 0.1, 0.0],
            [-0.1, 0.1, 0.0],
        ];
        for i in 0..4 {
            push_tri(dimple_tip, dimple_rim[(i + 1) % 4], dimple_rim[i]);
        }

        // Bridge from dimple rim to outer real cone rim at x = 2.0, z = 0.02
        // (total dimple saddle depth 0.05 mm < 0.10 mm threshold).
        let bridge_left = [1.0_f32, -0.1, 0.02];
        let bridge_right = [1.0_f32, 0.1, 0.02];
        push_tri(dimple_rim[1], bridge_left, dimple_rim[2]);
        push_tri(dimple_rim[2], bridge_left, bridge_right);

        // Real hanging cone centered at (3, 0, -1.0), rim at z = 0.0.
        let real_tip = [3.0_f32, 0.0, -1.0];
        let real_rim = [
            [2.0, -1.0, 0.0],
            [4.0, -1.0, 0.0],
            [4.0, 1.0, 0.0],
            [2.0, 1.0, 0.0],
        ];
        push_tri(bridge_left, real_rim[0], bridge_right);
        push_tri(bridge_right, real_rim[0], real_rim[3]);
        for i in 0..4 {
            push_tri(real_tip, real_rim[(i + 1) % 4], real_rim[i]);
        }

        let mesh = IndexedMesh::from_triangle_soup(&soup, 1e-5);
        let minima = scan_minima_internal(&mesh, Some(2), Some(0.05));
        assert_eq!(minima.len(), 1, "expected only the real hanging cone, got {minima:?}");
        assert!((minima[0].position.x - 3.0).abs() < 1e-4);
        assert!((minima[0].position.z - (-1.0)).abs() < 1e-4);
        assert!(minima[0].persistence_mm >= 0.99);
    }

    #[test]
    fn persistence_minima_collapses_flat_plateau_to_single_minimum() {
        // Flat rectangular bottom at z = 0.0 with two co-Z vertices and upward walls.
        let mut soup = Vec::new();
        let mut push_tri = |a: [f32; 3], b: [f32; 3], c: [f32; 3]| {
            soup.extend_from_slice(&a);
            soup.extend_from_slice(&b);
            soup.extend_from_slice(&c);
        };
        let p0 = [0.0_f32, 0.0, 0.0];
        let p1 = [2.0, 0.0, 0.0];
        let p2 = [2.0, 2.0, 0.0];
        let p3 = [0.0, 2.0, 0.0];
        let t0 = [-0.5_f32, -0.5, 2.0];
        let t1 = [2.5, -0.5, 2.0];
        let t2 = [2.5, 2.5, 2.0];
        let t3 = [-0.5, 2.5, 2.0];
        push_tri(p0, p2, p1);
        push_tri(p0, p3, p2);
        push_tri(p0, p1, t1);
        push_tri(p0, t1, t0);
        push_tri(p1, p2, t2);
        push_tri(p1, t2, t1);
        push_tri(p2, p3, t3);
        push_tri(p2, t3, t2);
        push_tri(p3, p0, t0);
        push_tri(p3, t0, t3);

        let mesh = IndexedMesh::from_triangle_soup(&soup, 1e-5);
        let minima = scan_minima_internal(&mesh, Some(2), Some(0.05));
        assert_eq!(minima.len(), 1, "flat plateau must emit a single minimum: {minima:?}");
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
            -1.0, 0.0, 0.0, 0.0,
             0.0, 1.0, 0.0, 0.0,
             0.0, 0.0, 1.0, 0.0,
             0.0, 0.0, 0.0, 1.0,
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
        let soup = vec![
            -1.0_f32, -1.0, 0.06,
             1.0, -1.0, 0.06,
             0.0,  1.0, 0.06,
        ];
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
        assert!((contact.z - 0.06).abs() < 1e-5, "snap_to_surface should hit z=0.06, got {}", contact.z);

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
            0.0_f32, 0.0, 0.0,   0.0, 2.0, 0.0,   2.0, 0.0, 0.0,
            // Side 1 (v0 shifted by 5e-7 in local space)
            5e-7, 0.0, 0.0,      0.0, 0.0, 2.0,   0.0, 2.0, 0.0,
            // Side 2
            0.0, 0.0, 0.0,       2.0, 0.0, 0.0,   0.0, 0.0, 2.0,
            // Hypotenuse
            2.0, 0.0, 0.0,       0.0, 2.0, 0.0,   0.0, 0.0, 2.0,
        ];

        let local_ref = build_staged_mesh(&soup, None, None);
        assert_eq!(local_ref.vertex_count(), 4);
        assert_eq!(local_ref.triangle_count(), 4);

        // Rotate by 37 deg around Z, mirror X (det3 < 0), and translate far from origin.
        let angle = 37.0_f32.to_radians();
        let (s, c) = angle.sin_cos();
        let matrix = [
            -c,  -s, 0.0, 0.0,
            -s,   c, 0.0, 0.0,
             0.0, 0.0, 1.0, 0.0,
            123.45, -67.89, 10.0, 1.0,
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
            let face_center = Vec3::new((a.x + b.x + c.x) / 3.0, (a.y + b.y + c.y) / 3.0, (a.z + b.z + c.z) / 3.0);
            let outward = face_center.sub(centroid);
            let normal = transformed.tri_normal(fi as u32);
            assert!(normal.dot(outward) > 0.0, "face {fi} normal must point outward");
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
            [0, 3, 2], [0, 2, 1],
            [4, 5, 6], [4, 6, 7],
            [0, 5, 4], [0, 1, 5],
            [3, 7, 6], [3, 6, 2],
            [0, 4, 7], [0, 7, 3],
            [1, 6, 5], [1, 2, 6],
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
        assert_eq!(minima.len(), 1, "buried sub-shell apex must be filtered: {minima:?}");
        assert!((minima[0].position.z - 0.0).abs() < 1e-4);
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
            [0, 3, 2], [0, 2, 1],
            [4, 5, 6], [4, 6, 7],
            [0, 5, 4], [0, 1, 5],
            [3, 7, 6], [3, 6, 2],
            [0, 4, 7], [0, 7, 3],
            [1, 6, 5], [1, 2, 6],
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

    #[test]
    fn verify_combined_slice_islands_detects_and_clears_with_support() {
        let make_box = |x0: f32, y0: f32, z0: f32, x1: f32, y1: f32, z1: f32| -> Vec<f32> {
            let v = [
                [x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
                [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1],
            ];
            let tris = [
                [0, 3, 2], [0, 2, 1],
                [4, 5, 6], [4, 6, 7],
                [0, 5, 4], [0, 1, 5],
                [3, 7, 6], [3, 6, 2],
                [0, 4, 7], [0, 7, 3],
                [1, 6, 5], [1, 2, 6],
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

        let without_support = verify_combined_slice_islands(&model_mesh, &[], 0.05, 0.05, 0.10);
        assert_eq!(without_support.len(), 1, "expected 1 detached floating island: {without_support:?}");

        // Support pillar rising to Z=2.05 connects the floating box to the plate (Z=0)
        let full_support = make_box(1.5, 1.5, 0.0, 2.5, 2.5, 2.05);
        let with_support =
            verify_combined_slice_islands(&model_mesh, &full_support, 0.05, 0.05, 0.10);
        assert!(
            with_support.is_empty(),
            "support touching Z=2.0 must clear residual island: {with_support:?}"
        );

        // Short support stopping 0.40 mm below the floating box leaves the island detached
        let short_support = make_box(1.5, 1.5, 0.0, 2.5, 2.5, 1.6);
        let with_short =
            verify_combined_slice_islands(&model_mesh, &short_support, 0.05, 0.05, 0.10);
        assert_eq!(
            with_short.len(),
            1,
            "support stopping 0.40 mm short must still flag residual island: {with_short:?}"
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
            1.0, 0.0, 0.0, 0.0,
            0.0, 1.0, 0.0, 0.0,
            0.0, 0.0, 1.0, 0.0,
            0.0, 0.0, 0.0, 1.0,
        ];
        let load_start = Instant::now();
        let mesh = load_and_transform_mesh(&path, identity, [0.0, 0.0, 0.0]).unwrap();
        eprintln!("load {:.3}s triangles={}", load_start.elapsed().as_secs_f64(), mesh.triangle_count());

        let soup = mesh.to_triangle_soup();
        let triangles = dragonfruit_slicing_engine::geometry::parse_triangles(&soup);
        let bbox = mesh.bbox();

        let profile_voxel = |px: f64, layer: f64, label: &str| {
            let gw = ((bbox.max.x as f64 - bbox.min.x as f64) / px).ceil().max(1.0) as i32;
            let gh = ((bbox.max.y as f64 - bbox.min.y as f64) / px).ceil().max(1.0) as i32;
            let n = ((bbox.max.z as f64 - bbox.min.z as f64) / layer).ceil().max(0.0) as usize;
            let start = Instant::now();
            let (masks, _, _, _, _, _) = rasterize_for_island_scan(
                &triangles,
                bbox.min.x as f64, bbox.max.x as f64,
                bbox.min.y as f64, bbox.max.y as f64,
                bbox.min.z as f64, bbox.max.z as f64,
                px, layer,
            );
            let raster = start.elapsed().as_secs_f64();
            let scan_start = Instant::now();
            let job = IslandScanJob {
                px_mm: px,
                support_buffer_mm: 0.6,
                connectivity: Connectivity::Eight,
                min_island_area_mm2: 0.0001,
                layer_height_mm: layer,
                grid: GridRef { origin_x: bbox.min.x as f64, origin_z: -bbox.max.y as f64, width: gw, height: gh, px_mm: px },
                num_layers: n as u32,
                min_overlap_px: 1,
                overlap_neighborhood_px: 1,
                candidate_only: true,
            };
            let result = run_island_scan(&job, &masks, None);
            let scan = scan_start.elapsed().as_secs_f64();
            eprintln!(
                "{label} grid={}x{}x{} cells={} raster={:.3}s scan={:.3}s islands={}",
                gw, gh, n,
                gw as u64 * gh as u64 * n as u64,
                raster, scan, result.islands.len(),
            );
        };
        profile_voxel(px_mm, layer_height_mm, "voxel-fine");

        let minima_start = Instant::now();
        let minima = scan_minima_internal(&mesh, Some(2), Some(layer_height_mm as f32));
        eprintln!("minima {:.3}s count={}", minima_start.elapsed().as_secs_f64(), minima.len());

        let overhang_start = Instant::now();
        let regions = overhang::classify_overhangs(&mesh, 45.0, 0.25);
        eprintln!("overhang {:.3}s regions={}", overhang_start.elapsed().as_secs_f64(), regions.len());

        let stability_start = Instant::now();
        let _ = overhang::compute_stability_report(&mesh, 45.0, false);
        eprintln!("stability {:.3}s", stability_start.elapsed().as_secs_f64());
    }
}
