//! Tauri IPC command for the per-vertex ambient-occlusion bake.
//!
//! This is the *surface* estimator, which resolves whatever the mesh resolves —
//! the one that reads correctly on a finely detailed part, where a volumetric
//! grid cannot resolve sub-voxel relief (measured, see `docs/dev/backlog.md`).
//!
//! The mesh is named by a native mesh store id, usually the model's resident mesh, and is
//! left in the store. The values come back one per vertex of that mesh, in its vertex
//! order, so they attach to the geometry the mesh was read from.
//!
//! The bake itself lives in `dragonfruit-mesh-core::vertex_occlusion` so it is
//! testable without Tauri; this module is only the IPC boundary.

use std::sync::Arc;

use dragonfruit_mesh_core::mesh::IndexedMesh;
use dragonfruit_mesh_core::vertex_occlusion::{
    bake_smoothed_vertex_occlusion, REACH_RATIO, SMOOTHING_PASSES,
};
use tauri::ipc::Response;

use crate::mesh_store::{self, MeshStore};

/// The mesh `mesh_id` names, refused when its vertex count differs from the caller's (0 skips
/// the check). The entry stays in the store.
fn mesh_for_bake(
    store: &MeshStore,
    mesh_id: &str,
    expected_vertices: usize,
) -> Result<Arc<IndexedMesh>, String> {
    let mesh = store.get_indexed(mesh_id)?;
    if expected_vertices != 0 && mesh.positions.len() != expected_vertices {
        return Err(format!(
            "mesh has {} vertices, caller expected {expected_vertices}",
            mesh.positions.len()
        ));
    }
    Ok(mesh)
}

/// Rays per vertex for the shipped bake.
///
/// Not the estimator's eight: the field is baked once per model on an idle
/// callback, and the measurements in `vertex_occlusion` put 32 at the point where
/// the estimate stops being the dominant error — 0.024 RMS against a 64-ray
/// reference, where eight rays give 0.056, for a bake that measures 1.78s on a
/// 768,734-triangle model instead of 0.64s. Going on to 64 helps (0.008) and
/// costs 3.8s on the CPU, which is exactly what the GPU path is for: the same 32
/// rays measure 0.14s there.
const BAKED_RAYS: usize = 32;

/// GPU bake when available, CPU recipe otherwise or on GPU failure; returns the adapter used.
fn bake_mesh(mesh: &IndexedMesh, rays: usize) -> (Vec<f32>, &'static str) {
    if dragonfruit_ao_gpu::available() {
        match dragonfruit_ao_gpu::bake_smoothed(mesh, rays) {
            Ok(values) => {
                return (values, dragonfruit_ao_gpu::adapter_name().unwrap_or("gpu"));
            }
            Err(error) => log::warn!("[ao] GPU bake failed ({error}); using the CPU recipe"),
        }
    }
    (bake_smoothed_vertex_occlusion(mesh, rays, None), "cpu")
}

/// Whether AO should be baked on this machine.
///
/// The bake is only run when a discrete GPU is present. Integrated-only
/// machines render without baked occlusion instead of paying for the bake.
#[tauri::command]
pub fn ao_available() -> bool {
    dragonfruit_ao_gpu::has_discrete_adapter()
}

/// Bakes the stored mesh `mesh_id` names, leaving it in the store, and returns one LE `f32`
/// occlusion value per vertex.
#[tauri::command]
pub async fn bake_vertex_occlusion(
    mesh_id: String,
    expected_vertices: u32,
    rays: Option<usize>,
) -> Result<Response, String> {
    if !dragonfruit_ao_gpu::has_discrete_adapter() {
        return Err(
            "bake_vertex_occlusion: AO is disabled without a discrete GPU".to_string(),
        );
    }
    let rays = rays.unwrap_or(BAKED_RAYS);
    tauri::async_runtime::spawn_blocking(move || {
        let mesh = mesh_for_bake(mesh_store::global(), &mesh_id, expected_vertices as usize)
            .map_err(|error| format!("bake_vertex_occlusion: {error}"))?;
        if mesh.positions.is_empty() {
            return Err("bake_vertex_occlusion: mesh has no vertices".to_string());
        }
        let started = std::time::Instant::now();
        let (occlusion, adapter) = bake_mesh(&mesh, rays);
        log::info!(
            "[ao] baked {} vertices ({} triangles, {mesh_id}) in {}ms \
             (reach ratio {REACH_RATIO}, {rays} rays, fan turned per vertex, \
             {SMOOTHING_PASSES} graph pass, {adapter})",
            occlusion.len(),
            mesh.triangles.len(),
            started.elapsed().as_millis(),
        );
        let mut out = Vec::with_capacity(occlusion.len() * 4);
        for value in &occlusion {
            out.extend_from_slice(&value.to_le_bytes());
        }
        Ok(Response::new(out))
    })
    .await
    .map_err(|e| format!("vertex occlusion task panicked: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mesh_store::{Entry, Owner};
    use dragonfruit_mesh_core::mesh::Vec3;

    fn one_triangle() -> Arc<IndexedMesh> {
        Arc::new(IndexedMesh {
            positions: vec![
                Vec3::new(0.0, 0.0, 0.0),
                Vec3::new(1.0, 0.0, 0.0),
                Vec3::new(0.0, 1.0, 0.0),
            ],
            triangles: vec![[0, 1, 2]],
        })
    }

    fn stored(store: &MeshStore) -> String {
        store.put(Owner::Frontend("c".into()), Entry::Indexed(one_triangle()))
    }

    #[test]
    fn a_baked_mesh_stays_in_the_store() {
        let store = MeshStore::new(1 << 20);
        let id = stored(&store);
        for _ in 0..2 {
            assert_eq!(mesh_for_bake(&store, &id, 3).unwrap().triangles.len(), 1);
        }
        assert!(store.get_indexed(&id).is_ok());
    }

    #[test]
    fn a_vertex_count_that_disagrees_is_refused() {
        let store = MeshStore::new(1 << 20);
        let id = stored(&store);
        let refused = mesh_for_bake(&store, &id, 4).unwrap_err();
        assert_eq!(refused, "mesh has 3 vertices, caller expected 4");
        assert!(store.get_indexed(&id).is_ok());
    }
}
