//! The native mesh store's commands: put a mesh or upload one in chunks, read an entry's bytes
//! back, drop ids, open a client, and the counters. The store itself is `mesh_store.rs`;
//! `docs/dev/native-mesh-store.md` has the contract.

use std::sync::Arc;

use dragonfruit_mesh_core::dfim;
use tauri::ipc::{InvokeBody, Response};

use crate::mesh_store::{self, Entry, FinishedUpload, Owner, StoreStats};

/// The header that names the client a raw-body command stores for: `mesh_store_put`, and
/// `refine_display_mesh` keeping a display mesh for the bake. A raw-body command cannot take JSON
/// arguments as well, so it rides in a header.
pub(crate) const CLIENT_ID_HEADER: &str = "x-mesh-client-id";

/// Stores a DFIM mesh sent as the raw request body and returns its id.
#[tauri::command]
pub async fn mesh_store_put(request: tauri::ipc::Request<'_>) -> Result<String, String> {
    let bytes = match request.body() {
        InvokeBody::Raw(bytes) => bytes,
        InvokeBody::Json(_) => {
            return Err("mesh_store_put expects a raw binary body, got JSON".into())
        }
    };
    let client = request
        .headers()
        .get(CLIENT_ID_HEADER)
        .ok_or("mesh_store_put is missing its x-mesh-client-id header")?
        .to_str()
        .map_err(|e| format!("invalid x-mesh-client-id header: {e}"))?
        .trim()
        .to_string();
    if client.is_empty() {
        return Err("mesh_store_put received an empty x-mesh-client-id header".into());
    }
    let mesh = dfim::decode(bytes).map_err(|err| format!("mesh-store/bad-mesh: {err}"))?;
    Ok(mesh_store::global().put(Owner::Frontend(client), Entry::Indexed(Arc::new(mesh))))
}

/// The header that names the upload a `mesh_store_append` chunk belongs to.
const UPLOAD_ID_HEADER: &str = "x-mesh-upload-id";

/// Starts an upload of a DFIM mesh of about `total_bytes`, sent in chunks, and returns the
/// id its entry will have. The entry is for one command to take straight away (the slice), so
/// it costs the store's budget nothing; see `MeshStore::finish_upload`.
#[tauri::command]
pub async fn mesh_store_begin(client_id: String, total_bytes: usize) -> Result<String, String> {
    let client = client_id.trim();
    if client.is_empty() {
        return Err("mesh_store_begin requires a non-empty client id".into());
    }
    Ok(mesh_store::global().begin_upload(Owner::Frontend(client.to_string()), total_bytes))
}

/// Appends the raw request body to the upload named by the `x-mesh-upload-id` header, and
/// returns the bytes received so far.
#[tauri::command]
pub async fn mesh_store_append(request: tauri::ipc::Request<'_>) -> Result<u64, String> {
    let bytes = match request.body() {
        InvokeBody::Raw(bytes) => bytes,
        InvokeBody::Json(_) => {
            return Err("mesh_store_append expects a raw binary body, got JSON".into())
        }
    };
    let upload_id = request
        .headers()
        .get(UPLOAD_ID_HEADER)
        .ok_or("mesh_store_append is missing its x-mesh-upload-id header")?
        .to_str()
        .map_err(|e| format!("invalid x-mesh-upload-id header: {e}"))?
        .trim();
    mesh_store::global().append_upload(upload_id, bytes)
}

/// Finishes an upload: its mesh becomes an entry under the id `mesh_store_begin` returned.
#[tauri::command]
pub async fn mesh_store_finish(mesh_id: String) -> Result<FinishedUpload, String> {
    mesh_store::global().finish_upload(&mesh_id)
}

/// Returns a stored mesh as DFIM, or a buffer's bytes. With `release`, the entry is dropped as
/// it is read, and a buffer leaves without a copy when no operation still holds it. A session
/// id fails with `wrong_kind` and stays in the store.
#[tauri::command]
pub async fn mesh_store_read(mesh_id: String, release: Option<bool>) -> Result<Response, String> {
    let store = mesh_store::global();
    let bytes = if release.unwrap_or(false) {
        store.take_bytes(&mesh_id)?
    } else {
        store.read_bytes(&mesh_id)?
    };
    Ok(Response::new(bytes))
}

/// Drops these ids and returns how many were still there.
#[tauri::command]
pub async fn mesh_store_drop(mesh_ids: Vec<String>) -> Result<usize, String> {
    Ok(mesh_store::global().drop_ids(&mesh_ids))
}

/// Announces this page load's client id, and drops what earlier page loads left behind.
/// Returns how many entries went.
#[tauri::command]
pub async fn mesh_store_open_client(client_id: String) -> Result<usize, String> {
    let client = client_id.trim();
    if client.is_empty() {
        return Err("mesh_store_open_client requires a non-empty client id".into());
    }
    let dropped = mesh_store::global().drop_other_frontend_clients(client);
    if dropped > 0 {
        log::info!("[mesh_store] dropped {dropped} entries left by an earlier page load");
    }
    Ok(dropped)
}

#[tauri::command]
pub async fn mesh_store_stats() -> Result<StoreStats, String> {
    Ok(mesh_store::global().stats())
}
