//! The native mesh store's commands: put a mesh, read an entry's bytes
//! back, drop ids, open a client, and the counters. The store itself is `mesh_store.rs`;
//! `docs/dev/native-mesh-store.md` has the contract.

use std::sync::Arc;

use dragonfruit_mesh_core::dfim;
use tauri::ipc::{InvokeBody, Response};

use crate::mesh_store::{self, Entry, Owner, StoreStats};

/// The header that names the client a raw-body command stores for: `mesh_store_put` and
/// `mesh_load_resident_bytes`. A raw-body command cannot take JSON
/// arguments as well, so it rides in a header.
pub(crate) const CLIENT_ID_HEADER: &str = "x-mesh-client-id";

const KIND_HEADER: &str = "x-mesh-kind";

/// Stores a DFIM mesh sent as the raw request body and returns its id. With an
/// `x-mesh-kind: buffer` header the body is stored as a buffer instead.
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
    let owner = Owner::Frontend(client);
    if request
        .headers()
        .get(KIND_HEADER)
        .is_some_and(|kind| kind.as_bytes() == b"buffer")
    {
        return Ok(mesh_store::global().put(owner, Entry::Buffer(bytes.to_vec())));
    }
    let mesh = dfim::decode(bytes).map_err(|err| format!("mesh-store/bad-mesh: {err}"))?;
    Ok(mesh_store::global().put(owner, Entry::Indexed(Arc::new(mesh))))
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

/// The ids `mesh_store_lease` found expired or unknown.
#[derive(serde::Serialize)]
pub struct LeaseResult {
    missing: Vec<String>,
}

/// Keeps these ids from eviction until `mesh_store_release_lease(leaseId)`, and returns the
/// ids that are gone. A second call with the same lease id adds to it.
#[tauri::command]
pub async fn mesh_store_lease(
    lease_id: String,
    mesh_ids: Vec<String>,
    client_id: String,
) -> Result<LeaseResult, String> {
    let missing = mesh_store::global().lease(
        &lease_id,
        Owner::Frontend(client_id.trim().to_string()),
        &mesh_ids,
    );
    Ok(LeaseResult { missing })
}

#[tauri::command]
pub async fn mesh_store_release_lease(lease_id: String) -> Result<(), String> {
    mesh_store::global().release_lease(&lease_id);
    Ok(())
}

#[tauri::command]
pub async fn mesh_store_stats() -> Result<StoreStats, String> {
    Ok(mesh_store::global().stats())
}
