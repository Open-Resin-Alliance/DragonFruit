//! IPC for deriving a model's display mesh: its long faces split so the per-vertex
//! AO has vertices to land on.
//!
//! The mesh the model *is* never changes here — the renderer keeps it and draws this
//! one instead (`GeometryWithBounds.displayGeometry`). Every producer of a model mesh
//! asks the same command: the loaders, the importers that build geometry in the
//! renderer (LYS, via `plugins/lys-import/`), and the operations that replace a mesh.
//!
//! In: the model's indexed mesh as DFIM (`dragonfruit_mesh_core::dfim`) in the request
//! body. Its shared edges are what the refinement splits.
//!
//! Out: a `DFMX` payload (`mesh_repair::encode_mesh_bodies`). No bodies when the mesh
//! has nothing to split, so the caller draws its own mesh. Otherwise one body, the
//! display mesh. When the request carries the caller's native mesh store client
//! (`x-mesh-client-id`, sent when it will bake the AO), the display mesh is also kept
//! for the bake and the payload names it, so the AO is not sent the mesh back.

use std::sync::Arc;

use dragonfruit_mesh_core::dfim;
use dragonfruit_mesh_repair::io::refine_coarse_faces;
use tauri::ipc::{InvokeBody, Request, Response};

#[tauri::command]
pub async fn refine_display_mesh(request: Request<'_>) -> Result<Response, String> {
    let bytes = match request.body() {
        InvokeBody::Raw(bytes) => bytes.clone(),
        InvokeBody::Json(_) => return Err("refine_display_mesh expects a raw binary body".into()),
    };
    let bake_client = request
        .headers()
        .get(crate::mesh_store_ipc::CLIENT_ID_HEADER)
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|client| !client.is_empty())
        .map(str::to_string);

    tauri::async_runtime::spawn_blocking(move || {
        refine(&bytes, bake_client.as_deref()).map(Response::new)
    })
    .await
    .map_err(|e| format!("refine task panicked: {e}"))?
}

/// The command's work, apart from the IPC: a DFIM mesh in, a `DFMX` payload out, and the
/// display mesh kept for `bake_client`'s AO bake when there is one.
fn refine(bytes: &[u8], bake_client: Option<&str>) -> Result<Vec<u8>, String> {
    let started = std::time::Instant::now();
    let mesh = dfim::decode(bytes).map_err(|e| format!("refine_display_mesh: {e}"))?;
    if mesh.triangles.is_empty() {
        return Err("refine_display_mesh: no triangles".to_string());
    }
    let source_triangles = mesh.triangles.len();
    // The same rule, threshold and budget the loaders used to apply to the model.
    let refined = refine_coarse_faces(mesh);
    let triangles = refined.triangles.len();
    if triangles == source_triangles {
        // Nothing to split (refinement only ever adds triangles): the caller's own
        // mesh is the one to draw, and the welded copy is not sent back.
        return crate::mesh_repair::encode_mesh_bodies(&[], 0, false, None, None, None);
    }
    log::info!(
        "[refine_display_mesh] {source_triangles} triangles -> {triangles} for display in {}ms",
        started.elapsed().as_millis(),
    );

    let refined = Arc::new(refined);
    let kept =
        bake_client.map(|client| crate::ao_vertex::keep_mesh_for_bake(client, refined.clone()));
    let encoded = crate::mesh_repair::encode_mesh_bodies(
        std::slice::from_ref(&*refined),
        triangles as u32,
        false,
        None,
        None,
        kept.as_deref(),
    );
    if encoded.is_err() {
        // No payload names the kept mesh, so no bake will take it.
        if let Some(id) = &kept {
            crate::mesh_store::global().drop_ids(&[id]);
        }
    }
    encoded
}

#[cfg(test)]
mod tests {
    use super::*;
    use dragonfruit_mesh_core::mesh::{IndexedMesh, Vec3};

    fn header_u32(bytes: &[u8], at: usize) -> u32 {
        u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap())
    }

    /// The kept mesh's id, which follows the body table.
    fn kept_id(payload: &[u8]) -> String {
        let bodies = header_u32(payload, 12) as usize;
        let start = 32 + bodies * 8;
        let len = header_u32(payload, 28) as usize;
        String::from_utf8(payload[start..start + len].to_vec()).unwrap()
    }

    /// A flat unit square as DFIM, split into `cells × cells` quads.
    fn square(cells: usize) -> Vec<u8> {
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
        dfim::encode(&mesh)
    }

    #[test]
    fn a_fine_mesh_has_no_display_mesh() {
        // Edges of 1/60 against a diagonal of √2: well under the 2% the AO needs.
        let payload = refine(&square(60), Some("c")).unwrap();
        assert_eq!(&payload[0..4], b"DFMX");
        assert_eq!(
            header_u32(&payload, 12),
            0,
            "no bodies: the model draws its own mesh"
        );
        assert_eq!(header_u32(&payload, 28), 0, "nothing kept for the bake");
    }

    #[test]
    fn a_coarse_mesh_gets_a_finer_display_mesh_kept_for_the_bake() {
        let payload = refine(&square(1), Some("refine-test")).unwrap();
        assert_eq!(header_u32(&payload, 12), 1, "one body: the display mesh");
        let triangles = header_u32(&payload, 32) as usize;
        assert!(
            triangles > 2,
            "the two-triangle panel is split, got {triangles}"
        );

        let id = kept_id(&payload);
        let store = crate::mesh_store::global();
        assert_eq!(
            store.owner_of(&id).unwrap(),
            crate::mesh_store::Owner::Frontend("refine-test".into())
        );
        let kept = store.take_indexed(&id).expect("the bake finds it");
        assert_eq!(
            kept.triangles.len(),
            triangles,
            "the bake gets the mesh that is drawn"
        );
    }

    #[test]
    fn a_caller_that_will_not_bake_gets_the_display_mesh_and_nothing_is_kept() {
        let payload = refine(&square(1), None).unwrap();
        assert_eq!(header_u32(&payload, 12), 1, "one body: the display mesh");
        assert_eq!(header_u32(&payload, 28), 0, "nothing kept for the bake");
    }

    #[test]
    fn a_body_that_is_not_a_mesh_or_has_no_triangles_is_refused() {
        let err = refine(&[0u8; 10], None).unwrap_err();
        assert!(err.contains("dfim/bad-magic"), "{err}");
        assert!(refine(&dfim::encode(&IndexedMesh::default()), None).is_err());
    }
}
