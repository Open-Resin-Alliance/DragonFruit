//! Tauri IPC command for the per-vertex ambient-occlusion bake.
//!
//! This is the *surface* estimator, which resolves whatever the mesh resolves —
//! the one that reads correctly on a finely detailed part, where a volumetric
//! grid cannot resolve sub-voxel relief (measured, see `docs/dev/backlog.md`).
//!
//! The mesh arrives **in the request body**, not through the shared staging
//! buffer, for the same reason the island scanner stopped reading a sideloaded
//! mesh: staging is process-wide mutable state shared with repair, punching and
//! hollowing, so a bake that reads it can compute occlusion for a different mesh
//! than the one the values get attached to.
//!
//! The bake itself lives in `dragonfruit-mesh-core::vertex_occlusion` so it is
//! testable without Tauri; this module is only the IPC boundary, and the place a
//! loader keeps a model's mesh for its bake (`keep_mesh_for_bake`).

use std::sync::Arc;

use dragonfruit_mesh_core::mesh::IndexedMesh;
use dragonfruit_mesh_core::vertex_occlusion::{
    bake_smoothed_occlusion_for_soup, REACH_RATIO, SMOOTHING_PASSES, SOUP_MERGE_EPSILON,
};
use tauri::ipc::{InvokeBody, Request, Response};

use crate::mesh_store::{self, Entry, MeshStore, Owner};

/// Keep a mesh a load (or a display-mesh refine) just built for the AO bake that needs
/// it, and return the store id that names it. The caller writes the id into the `DFMX`
/// payload it encodes from the same mesh.
///
/// A model's mesh crosses the IPC once (as `DFMX`); without this it would cross a second
/// time *back* as a soup for the bake — 36 bytes a triangle, 430 MB across a scene's
/// models. The bake cannot avoid that by re-reading a range: measured, re-deriving a mesh
/// costs 230-480 ms of native CPU a model against an upload that is already overlapped.
/// It can avoid it by *keeping* the mesh: the loader has it in hand, a welded mesh is
/// small (13 MB for a 726k-triangle model), and the bake needs exactly that mesh —
/// re-welding the same soup at the bake's own epsilon was measured to produce the
/// identical vertex set and a bit-identical field (rms 0.00000 over 2.18M values on a
/// real model), so the weld is redundant too.
///
/// The entry is an indexed mesh in the native mesh store, owned by the frontend client
/// that asked: a loader keeps a mesh only when its caller says a bake will follow, the
/// bake takes the entry whether or not it can use it, a page reload drops whatever a
/// bake never took, and the store's budget is the net under the rest.
pub(crate) fn keep_mesh_for_bake(client_id: &str, mesh: Arc<IndexedMesh>) -> String {
    mesh_store::global().put(Owner::Frontend(client_id.to_string()), Entry::Indexed(mesh))
}

/// Take the kept mesh `mesh_id` names, checked against the corner count the caller has.
///
/// The check is the guard that makes the id safe: a caller's geometry is the mesh it
/// loaded, and a count that disagrees means the geometry was replaced or rewritten
/// since — a repair, a swap, a smoothing pass — so the field computed here would be
/// attached to a mesh it was never computed for. Refusing sends the caller back to
/// sending the soup, which is the path that cannot go stale. The entry is taken either
/// way: a mesh the guard refused is not one a later bake can use.
fn take_mesh_for_bake(
    store: &MeshStore,
    mesh_id: &str,
    expected_corners: usize,
) -> Result<Arc<IndexedMesh>, String> {
    let mesh = store.take_indexed(mesh_id)?;
    if expected_corners != 0 && mesh.triangles.len() * 3 != expected_corners {
        return Err(format!(
            "kept mesh '{mesh_id}' has {} corners, the caller has {expected_corners}",
            mesh.triangles.len() * 3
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

/// The bake on the GPU, when this machine has an adapter.
///
/// The compute kernel takes the welded mesh, so this welds the soup with the same
/// tolerance the CPU soup entry points use and expands the per-vertex values back
/// through the corner map — the values have to land on the corners the frontend
/// attaches them to. Any failure returns `Err` and the caller falls back to the
/// CPU recipe: the GPU is only ever a faster way to the same field.
/// The bake on a mesh that is already welded — the loader's own, when the caller
/// names a kept one.
///
/// Identical to `bake_on_gpu` past the weld, which is the point: the field is the same
/// (measured on a real model: the same vertex set, a bit-identical field), the 208 ms
/// the weld costs is not paid, and the soup it would have been sent — 36 bytes a
/// triangle, 430 MB across a scene — never crosses the IPC.
fn bake_mesh_on_gpu(mesh: &IndexedMesh, rays: usize) -> Result<(Vec<f32>, usize), String> {
    let baked_at = std::time::Instant::now();
    let values = dragonfruit_ao_gpu::bake_smoothed(mesh, rays)?;
    let bake_ms = baked_at.elapsed().as_millis();

    // The caller's geometry is a corner soup in this mesh's triangle order, so the
    // expansion is the mesh's own indices — the corner map exists only because a soup
    // has to be welded before it can be indexed.
    let expand_at = std::time::Instant::now();
    let mut out = Vec::with_capacity(mesh.triangles.len() * 3);
    for triangle in &mesh.triangles {
        for index in triangle {
            out.push(values.get(*index as usize).copied().unwrap_or(1.0));
        }
    }
    log::info!(
        "[ao] phases: kept mesh (no weld), tree+kernel {}ms, expand {}ms ({} welded vertices)",
        bake_ms,
        expand_at.elapsed().as_millis(),
        mesh.positions.len(),
    );
    Ok((out, mesh.positions.len()))
}

fn bake_on_gpu(soup: &[f32], rays: usize) -> Result<(Vec<f32>, usize), String> {
    // Split the bake's phases: the weld and the accelerator's own tree build are CPU
    // work a caller *re-pays* for a mesh that was welded and indexed moments earlier
    // (the loader refines and classifies the same triangles), so the sizes are worth
    // having next to the total. `bake_smoothed` covers the tree, the normals and the
    // kernel; the two lines of log per model are the whole cost either way.
    let welded_at = std::time::Instant::now();
    let (mesh, corner_map) =
        IndexedMesh::from_triangle_soup_with_corner_map(soup, SOUP_MERGE_EPSILON);
    if mesh.positions.is_empty() {
        return Err("mesh has no usable vertices".into());
    }
    let weld_ms = welded_at.elapsed().as_millis();

    let baked_at = std::time::Instant::now();
    let values = dragonfruit_ao_gpu::bake_smoothed(&mesh, rays)?;
    let bake_ms = baked_at.elapsed().as_millis();

    let expand_at = std::time::Instant::now();
    let out: Vec<f32> = corner_map
        .iter()
        .map(|id| values.get(*id as usize).copied().unwrap_or(1.0))
        .collect();
    log::info!(
        "[ao] phases: weld {}ms of {} triangles, tree+kernel {}ms, expand {}ms ({} welded vertices)",
        weld_ms,
        mesh.triangles.len(),
        bake_ms,
        expand_at.elapsed().as_millis(),
        mesh.positions.len(),
    );
    Ok((out, mesh.positions.len()))
}

/// Whether AO should be baked on this machine.
///
/// Integrated-only Windows and Linux machines render without baked occlusion
/// instead of paying for the bake. macOS counts its integrated adapter as
/// capable: every Mac GPU is reported that way, and it is the machine's GPU.
#[tauri::command]
pub fn ao_available() -> bool {
    dragonfruit_ao_gpu::occlusion_supported()
}

/// Bake per-vertex ambient occlusion for a mesh supplied in the request body.
///
/// **The mesh arrives in the request, not through the old shared staging buffer.**
/// That is deliberate and it mirrors the overhang scanner: staging was
/// process-wide mutable state that repair, hole punching and hollowing all
/// wrote, so a bake that read it could find a *different* mesh than the one the
/// result would be attached to — the occlusion was then computed for another
/// shape and indexed into this one, which renders as misaligned triangles. The
/// island scanner hit exactly this and moved to passing the geometry it will
/// map onto; this does the same. Raw bytes rather than a JSON `Vec<f32>`: a
/// print-sized soup is millions of floats, and the body is already a byte
/// buffer on the JS side.
///
#[tauri::command]
pub async fn bake_vertex_occlusion(request: Request<'_>) -> Result<Response, String> {
    if !dragonfruit_ao_gpu::occlusion_supported() {
        return Err(
            "bake_vertex_occlusion: AO is disabled on this adapter".to_string(),
        );
    }

    // Two ways in. A JSON body names a mesh the loader kept for this bake (`meshId`) —
    // a VOXL model's own mesh, or a display mesh — so the caller sends forty bytes instead
    // of 36 bytes a triangle, and the field is identical: measured, the loader's weld
    // and the bake's re-weld of the same soup produce the same vertex set and a
    // bit-identical field (rms 0.00000 over 2.18M values on a real model). A raw body
    // is the soup, as before — the path for a geometry whose mesh the loader never
    // had: a repaired one, a swap, a file out of a zip.
    if let InvokeBody::Json(payload) = request.body() {
        let mesh_id = payload
            .get("meshId")
            .and_then(|value| value.as_str())
            .ok_or_else(|| "bake_vertex_occlusion: a JSON body needs a meshId".to_string())?;
        let expected_corners = payload
            .get("expectedCorners")
            .and_then(|value| value.as_u64())
            .unwrap_or(0) as usize;
        let rays = payload
            .get("rays")
            .and_then(|value| value.as_u64())
            .map_or(BAKED_RAYS, |value| value as usize);
        let mesh = take_mesh_for_bake(mesh_store::global(), mesh_id, expected_corners)
            .map_err(|error| format!("bake_vertex_occlusion: {error}"))?;
        let (occlusion, welded) = bake_mesh_on_gpu(&mesh, rays)?;
        let mut out = Vec::with_capacity(occlusion.len() * 4);
        for value in &occlusion {
            out.extend_from_slice(&value.to_le_bytes());
        }
        log::info!(
            "[ao] baked {} corners from the loader's mesh ({mesh_id}, {welded} welded vertices, {rays} rays)",
            occlusion.len(),
        );
        return Ok(Response::new(out));
    }

    let bytes = match request.body() {
        InvokeBody::Raw(bytes) => bytes.clone(),
        InvokeBody::Json(_) => unreachable!("JSON answered above"),
    };
    tauri::async_runtime::spawn_blocking(move || {
        let soup: &[f32] = bytemuck::try_cast_slice(&bytes)
            .map_err(|e| format!("positions cast: {e}"))?;
        if soup.len() % 9 != 0 {
            return Err(format!(
                "positions are not a multiple of 9 floats: {}",
                soup.len()
            ));
        }
        let started = std::time::Instant::now();
        // The GPU when this machine has one, the CPU recipe otherwise, and the
        // CPU recipe again if the GPU fails mid-flight. The two produce the same
        // field — the turn is a different hash on each side, nothing else — so
        // which one ran is a performance fact, not a look.
        let mut adapter = "";
        let (occlusion, welded) = if dragonfruit_ao_gpu::available() {
            match bake_on_gpu(soup, BAKED_RAYS) {
                Ok(values) => {
                    adapter = dragonfruit_ao_gpu::adapter_name().unwrap_or("gpu");
                    values
                }
                Err(error) => {
                    log::warn!("[ao] GPU bake failed ({error}); using the CPU recipe");
                    bake_smoothed_occlusion_for_soup(soup, BAKED_RAYS, None)
                }
            }
        } else {
            bake_smoothed_occlusion_for_soup(soup, BAKED_RAYS, None)
        };
        if occlusion.is_empty() {
            return Err("AO bake: mesh has no usable vertices".to_string());
        }
        // The weld ratio is the diagnostic for this feature's whole bug class:
        // one value per soup corner, and welded vertices only where corners are
        // genuinely shared. A ratio of 3.0 means nothing merged (an unwelded
        // mesh, where occlusion is per triangle and reads as a mosaic), and a
        // count that does not divide the corners means the model's topology is
        // not what the caller assumed.
        log::info!(
            "[ao] baked {} soup corners -> {} welded vertices ({} triangles) in {}ms \
             (reach ratio {REACH_RATIO}, {BAKED_RAYS} rays, fan turned per vertex, \
             {SMOOTHING_PASSES} graph pass, {})",
            occlusion.len(),
            welded,
            soup.len() / 9,
            started.elapsed().as_millis(),
            if adapter.is_empty() { "cpu" } else { adapter },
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
    fn a_corner_count_that_disagrees_is_refused_and_still_takes_the_mesh() {
        let store = MeshStore::new(1 << 20);
        let id = kept(&store);
        let refused = take_mesh_for_bake(&store, &id, 9).unwrap_err();
        assert!(
            refused.contains("has 3 corners, the caller has 9"),
            "{refused}"
        );
        assert_eq!(
            store.stats().entries,
            0,
            "a refused mesh is no use to a later bake"
        );
    }

    #[test]
    fn a_soup_id_is_not_a_kept_mesh() {
        let store = MeshStore::new(1 << 20);
        let id = store.put(Owner::Frontend("c".into()), Entry::Soup(vec![0; 36]));
        let err = take_mesh_for_bake(&store, &id, 3).unwrap_err();
        assert!(err.starts_with("mesh-store/wrong_kind:"), "{err}");
        assert_eq!(store.stats().entries, 1);
    }
}
