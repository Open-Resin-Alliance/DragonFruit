//! Tauri IPC command for the per-vertex ambient-occlusion bake.
//!
//! This is the *surface* estimator, which resolves whatever the mesh resolves —
//! the one that reads correctly on a finely detailed part, where a volumetric
//! grid cannot resolve sub-voxel relief (measured, see `docs/dev/backlog.md`).
//!
//! The mesh is named by a native mesh store id: one a loader kept for this bake, or
//! one the caller uploaded. The values come back one per vertex of that mesh, in its
//! vertex order, so they attach to the geometry the mesh was read from.
//!
//! The bake itself lives in `dragonfruit-mesh-core::vertex_occlusion` so it is
//! testable without Tauri; this module is only the IPC boundary, and the place a
//! loader keeps a model's mesh for its bake (`keep_mesh_for_bake`).

use std::sync::Arc;

use dragonfruit_mesh_core::mesh::IndexedMesh;
use dragonfruit_mesh_core::vertex_occlusion::{
    bake_smoothed_vertex_occlusion, REACH_RATIO, SMOOTHING_PASSES,
};
use tauri::ipc::Response;

use crate::mesh_store::{self, Entry, MeshStore, Owner};

/// Keep a mesh a load (or a display-mesh refine) just built for the AO bake that needs
/// it, and return the store id that names it. The caller writes the id into the `DFMX`
/// payload it encodes from the same mesh.
///
/// A model's mesh crosses the IPC once (as `DFMX`); without this it would cross a second
/// time *back* for the bake. The bake cannot avoid that by re-reading a range: measured,
/// re-deriving a mesh costs 230-480 ms of native CPU a model against an upload that is
/// already overlapped. It can avoid it by *keeping* the mesh: the loader has it in hand,
/// a welded mesh is small (13 MB for a 726k-triangle model), and the bake needs exactly
/// that mesh.
///
/// The entry is an indexed mesh in the native mesh store, owned by the frontend client
/// that asked: a loader keeps a mesh only when its caller says a bake will follow, the
/// bake takes the entry whether or not it can use it, a page reload drops whatever a
/// bake never took, and the store's budget is the net under the rest.
pub(crate) fn keep_mesh_for_bake(client_id: &str, mesh: Arc<IndexedMesh>) -> String {
    mesh_store::global().put(Owner::Frontend(client_id.to_string()), Entry::Indexed(mesh))
}

/// Take the mesh `mesh_id` names, refusing it when its vertex count differs from the
/// caller's (0 skips the check). The entry is taken either way.
fn take_mesh_for_bake(
    store: &MeshStore,
    mesh_id: &str,
    expected_vertices: usize,
) -> Result<Arc<IndexedMesh>, String> {
    let mesh = store.take_indexed(mesh_id)?;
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

/// Takes the stored mesh `mesh_id` names and returns one LE `f32` occlusion value per vertex.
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
        let mesh =
            take_mesh_for_bake(mesh_store::global(), &mesh_id, expected_vertices as usize)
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

    fn kept(store: &MeshStore) -> String {
        store.put(Owner::Frontend("c".into()), Entry::Indexed(one_triangle()))
    }

    #[test]
    fn a_kept_mesh_is_baked_once_and_then_gone() {
        let store = MeshStore::new(1 << 20);
        let id = kept(&store);
        assert_eq!(
            take_mesh_for_bake(&store, &id, 3).unwrap().triangles.len(),
            1
        );
        let again = take_mesh_for_bake(&store, &id, 3).unwrap_err();
        assert!(again.starts_with("mesh-store/unknown:"), "{again}");
    }

    #[test]
    fn a_vertex_count_that_disagrees_is_refused_and_still_takes_the_mesh() {
        let store = MeshStore::new(1 << 20);
        let id = kept(&store);
        let refused = take_mesh_for_bake(&store, &id, 4).unwrap_err();
        assert_eq!(refused, "mesh has 3 vertices, caller expected 4");
        assert_eq!(
            store.stats().entries,
            0,
            "a refused mesh is no use to a later bake"
        );
    }
}
