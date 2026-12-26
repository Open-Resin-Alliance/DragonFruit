//! The native mesh store's commands: put a mesh or upload one in chunks, read an entry's bytes
//! back, drop ids, open a client, and the counters. The store itself is `mesh_store.rs`;
//! `docs/dev/native-mesh-store.md` has the contract.

use bytemuck::cast_slice;
use serde::Serialize;
use tauri::ipc::{InvokeBody, Response};

use crate::mesh_store::{self, Entry, FinishedUpload, Owner, StoreStats};

/// The header that names the client a raw-body command stores for: `mesh_store_put`, and
/// `refine_mesh_soup` keeping a display mesh for the bake. A raw-body command cannot take JSON
/// arguments as well, so it rides in a header.
pub(crate) const CLIENT_ID_HEADER: &str = "x-mesh-client-id";

fn client_id_from_request(
    request: &tauri::ipc::Request<'_>,
    command: &str,
) -> Result<String, String> {
    let client = request
        .headers()
        .get(CLIENT_ID_HEADER)
        .ok_or_else(|| format!("{command} is missing its x-mesh-client-id header"))?
        .to_str()
        .map_err(|e| format!("invalid x-mesh-client-id header: {e}"))?
        .trim()
        .to_string();
    if client.is_empty() {
        return Err(format!(
            "{command} received an empty x-mesh-client-id header"
        ));
    }
    Ok(client)
}

/// Stores a triangle soup sent as the raw request body (little-endian `f32`, nine per
/// triangle) and returns its id.
#[tauri::command]
pub async fn mesh_store_put(request: tauri::ipc::Request<'_>) -> Result<String, String> {
    let bytes = match request.body() {
        InvokeBody::Raw(bytes) => bytes,
        InvokeBody::Json(_) => {
            return Err("mesh_store_put expects a raw binary body, got JSON".into())
        }
    };
    let client = client_id_from_request(&request, "mesh_store_put")?;
    if bytes.len() % 36 != 0 {
        return Err(format!(
            "mesh_store_put: {} bytes is not a triangle soup (9 x f32 per triangle)",
            bytes.len()
        ));
    }
    Ok(mesh_store::global().put(Owner::Frontend(client), Entry::Soup(bytes.to_vec())))
}

/// Stores a raw byte buffer sent as the request body (compact support primitives held for
/// slice verification) and returns its id.
#[tauri::command]
pub async fn mesh_store_put_buffer(request: tauri::ipc::Request<'_>) -> Result<String, String> {
    let bytes = match request.body() {
        InvokeBody::Raw(bytes) => bytes,
        InvokeBody::Json(_) => {
            return Err("mesh_store_put_buffer expects a raw binary body, got JSON".into())
        }
    };
    let client = client_id_from_request(&request, "mesh_store_put_buffer")?;
    Ok(mesh_store::global().put(Owner::Frontend(client), Entry::Buffer(bytes.to_vec())))
}

/// The header that names the upload a `mesh_store_append` chunk belongs to.
const UPLOAD_ID_HEADER: &str = "x-mesh-upload-id";

/// Starts an upload of a triangle soup of about `total_bytes`, sent in chunks, and returns the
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

/// Finishes an upload: its soup becomes an entry under the id `mesh_store_begin` returned.
#[tauri::command]
pub async fn mesh_store_finish(mesh_id: String) -> Result<FinishedUpload, String> {
    mesh_store::global().finish_upload(&mesh_id)
}

/// Returns the bytes of a stored soup or buffer. With `release`, the entry is dropped as it is
/// read, and its bytes leave without a copy when no operation still holds them. A session id
/// fails with `wrong_kind` and stays in the store.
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

/// Concatenate two stored triangle soups into a new soup without sending
/// their bytes back through the webview. Used to patch verified support
/// geometry when a closure pass adds members to an existing base soup.
#[tauri::command]
pub async fn mesh_store_concat(
    base_mesh_id: String,
    patch_mesh_id: String,
) -> Result<String, String> {
    let store = mesh_store::global();
    let base = store.get_soup(&base_mesh_id).map_err(|e| e.to_string())?;
    let patch = store.get_soup(&patch_mesh_id).map_err(|e| e.to_string())?;
    let base_bytes = base
        .soup_bytes()
        .ok_or_else(|| format!("mesh_store_concat: '{base_mesh_id}' is not a triangle soup"))?;
    let patch_bytes = patch
        .soup_bytes()
        .ok_or_else(|| format!("mesh_store_concat: '{patch_mesh_id}' is not a triangle soup"))?;
    if base_bytes.len() % 36 != 0 || patch_bytes.len() % 36 != 0 {
        return Err("mesh_store_concat: inputs must be triangle soups".into());
    }
    let mut combined = Vec::with_capacity(base_bytes.len() + patch_bytes.len());
    combined.extend_from_slice(base_bytes);
    combined.extend_from_slice(patch_bytes);
    let owner = store.owner_of(&base_mesh_id).map_err(|e| e.to_string())?;
    Ok(store.put(owner, Entry::Soup(combined)))
}

/// Drops these ids and returns how many were still there.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransformedWorldMesh {
    pub mesh_id: String,
    pub min_x: f32,
    pub max_x: f32,
    pub min_y: f32,
    pub max_y: f32,
}

/// Derive a world-space triangle soup from a stored local-space soup and a
/// column-major affine matrix, storing it under a new id. The island scan,
/// auto-support precompute and verification can then share one cached local
/// upload across pose changes.
#[tauri::command]
pub async fn mesh_store_transform(
    mesh_id: String,
    matrix: Vec<f64>,
) -> Result<TransformedWorldMesh, String> {
    if matrix.len() != 16 {
        return Err(format!(
            "mesh_store_transform expects 16 matrix values, got {}",
            matrix.len()
        ));
    }
    let store = mesh_store::global();
    let entry = store.get(&mesh_id)?;
    let bytes = entry
        .soup_bytes()
        .ok_or_else(|| format!("mesh_store_transform: '{mesh_id}' is not a triangle soup"))?;
    if bytes.len() % 36 != 0 {
        return Err(format!(
            "mesh_store_transform: {} bytes is not a triangle soup",
            bytes.len()
        ));
    }
    let src: Vec<f32> = bytes
        .chunks_exact(4)
        .map(|chunk| f32::from_le_bytes(chunk.try_into().unwrap()))
        .collect();
    let m = |i: usize| matrix[i] as f32;
    let mut out = Vec::with_capacity(src.len());
    let mut min_x = f32::INFINITY;
    let mut max_x = f32::NEG_INFINITY;
    let mut min_y = f32::INFINITY;
    let mut max_y = f32::NEG_INFINITY;
    for vertex in src.chunks_exact(3) {
        let x = vertex[0];
        let y = vertex[1];
        let z = vertex[2];
        let wx = m(0) * x + m(4) * y + m(8) * z + m(12);
        let wy = m(1) * x + m(5) * y + m(9) * z + m(13);
        let wz = m(2) * x + m(6) * y + m(10) * z + m(14);
        out.push(wx);
        out.push(wy);
        out.push(wz);
        if wx < min_x {
            min_x = wx;
        }
        if wx > max_x {
            max_x = wx;
        }
        if wy < min_y {
            min_y = wy;
        }
        if wy > max_y {
            max_y = wy;
        }
    }
    let owner = store.owner_of(&mesh_id)?;
    let world_id = store.put(owner, Entry::Soup(cast_slice(&out).to_vec()));
    Ok(TransformedWorldMesh {
        mesh_id: world_id,
        min_x,
        max_x,
        min_y,
        max_y,
    })
}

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
