//! IPC for deriving a model's display mesh: its long faces split so the per-vertex
//! AO has vertices to land on.
//!
//! The mesh the model *is* never changes here — the renderer keeps it and draws this
//! one instead (`GeometryWithBounds.displayGeometry`). Every producer of a model mesh
//! asks the same command: the loaders, the importers that build geometry in the
//! renderer (LYS, via `plugins/lys-import/`), and the operations that replace a mesh.
//!
//! In: the model's resident mesh id, left in the store. Its shared edges are what the
//! refinement splits.
//!
//! Out: the display mesh's id, kept resident for `clientId` so the AO bake names it, or
//! `null` when the mesh has nothing to split and the caller draws its own mesh.

use std::sync::Arc;

use dragonfruit_mesh_repair::io::refine_coarse_faces;
use serde::Serialize;

use crate::mesh_store::{self, Entry, MeshStore, Owner};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RefineResult {
    mesh_id: Option<String>,
}

#[tauri::command]
pub async fn refine_display_mesh(
    mesh_id: String,
    client_id: String,
) -> Result<RefineResult, String> {
    let owner = Owner::client(&client_id, "refine_display_mesh")?;
    tauri::async_runtime::spawn_blocking(move || {
        let mesh_id = refine(mesh_store::global(), &mesh_id, owner)?;
        Ok(RefineResult { mesh_id })
    })
    .await
    .map_err(|e| format!("refine task panicked: {e}"))?
}

/// The command's work, apart from the IPC: the display mesh of `mesh_id`, stored for `owner`,
/// or `None` when refinement splits nothing.
fn refine(store: &MeshStore, mesh_id: &str, owner: Owner) -> Result<Option<String>, String> {
    let started = std::time::Instant::now();
    let mesh = store.get_indexed(mesh_id)?;
    if mesh.triangles.is_empty() {
        return Err("refine_display_mesh: no triangles".to_string());
    }
    let source_triangles = mesh.triangles.len();
    // The same rule, threshold and budget the loaders used to apply to the model.
    let refined = refine_coarse_faces((*mesh).clone());
    drop(mesh);
    let triangles = refined.triangles.len();
    if triangles == source_triangles {
        // Refinement only ever adds triangles: the caller's own mesh is the one to draw.
        return Ok(None);
    }
    log::info!(
        "[refine_display_mesh] {source_triangles} triangles -> {triangles} for display in {}ms",
        started.elapsed().as_millis(),
    );
    Ok(Some(store.put(owner, Entry::Indexed(Arc::new(refined)))))
}

#[cfg(test)]
mod tests {
    use super::*;
    use dragonfruit_mesh_core::mesh::{IndexedMesh, Vec3};

    fn client() -> Owner {
        Owner::Frontend("refine-test".into())
    }

    /// A flat unit square split into `cells × cells` quads, stored.
    fn square(store: &MeshStore, cells: usize) -> String {
        let step = 1.0 / cells as f32;
        let mut corners = Vec::new();
        for row in 0..cells {
            for col in 0..cells {
                let (x0, y0) = (col as f32 * step, row as f32 * step);
                let (x1, y1) = (x0 + step, y0 + step);
                corners.extend([(x0, y0), (x1, y0), (x1, y1), (x0, y0), (x1, y1), (x0, y1)]);
            }
        }
        let mesh = IndexedMesh::weld_corners_exact(corners.len(), |i| {
            let (x, y) = corners[i];
            Vec3::new(x, y, 0.0)
        });
        store.put(client(), Entry::Indexed(Arc::new(mesh)))
    }

    #[test]
    fn a_fine_mesh_has_no_display_mesh() {
        let store = MeshStore::new(1 << 24);
        // Edges of 1/60 against a diagonal of √2: well under the 2% the AO needs.
        let id = square(&store, 60);
        assert_eq!(refine(&store, &id, client()).unwrap(), None);
        assert_eq!(store.stats().entries, 1);
    }

    #[test]
    fn a_coarse_mesh_gets_a_finer_display_mesh_kept_for_the_client() {
        let store = MeshStore::new(1 << 24);
        let id = square(&store, 1);
        let display = refine(&store, &id, client())
            .unwrap()
            .expect("the two-triangle panel is split");
        assert_eq!(store.owner_of(&display).unwrap(), client());
        assert!(store.get_indexed(&display).unwrap().triangles.len() > 2);
        assert_eq!(
            store.get_indexed(&id).unwrap().triangles.len(),
            2,
            "the model's mesh stays as it was"
        );
    }

    #[test]
    fn a_mesh_with_no_triangles_or_another_kind_is_refused() {
        let store = MeshStore::new(1 << 24);
        let empty = store.put(client(), Entry::Indexed(Arc::new(IndexedMesh::default())));
        assert!(refine(&store, &empty, client()).is_err());
        let buffer = store.put(client(), Entry::Buffer(vec![0; 12]));
        let err = refine(&store, &buffer, client()).unwrap_err();
        assert!(err.starts_with("mesh-store/wrong_kind:"), "{err}");
    }
}
