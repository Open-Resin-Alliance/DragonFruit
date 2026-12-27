//! The file writer's commands: open a file for a chunked write, append a chunk or a range of
//! an opened scene file, close it.
//! The writer itself is `file_writer.rs`; `docs/dev/tauri-ipc-bridge.md` has the contract.

use tauri::ipc::InvokeBody;

use crate::{file_writer, voxl_source};

/// The header that names the open file a `file_write_append` chunk belongs to. A raw-body
/// command cannot take JSON arguments as well, so the handle rides in a header.
const HANDLE_HEADER: &str = "x-file-write-handle";

/// Creates (or truncates) `path` and returns the handle that writes to it. The path is a JSON
/// argument, so any Unicode path arrives as it is.
#[tauri::command]
pub async fn file_write_open(path: String) -> Result<String, String> {
    file_writer::global().open(std::path::Path::new(path.trim()))
}

/// Appends the raw request body to the file named by the `x-file-write-handle` header, and
/// returns the file's length so far.
#[tauri::command]
pub async fn file_write_append(request: tauri::ipc::Request<'_>) -> Result<u64, String> {
    let bytes = match request.body() {
        InvokeBody::Raw(bytes) => bytes,
        InvokeBody::Json(_) => {
            return Err("file_write_append expects a raw binary body, got JSON".into())
        }
    };
    let handle = request
        .headers()
        .get(HANDLE_HEADER)
        .ok_or("file_write_append is missing its x-file-write-handle header")?
        .to_str()
        .map_err(|e| format!("invalid x-file-write-handle header: {e}"))?
        .trim();
    file_writer::global().append(handle, bytes)
}

/// Copies `length` bytes at `offset` of an opened scene file (`voxl_source.rs`) to the end of
/// the handle's file, and returns the file's length so far. The bytes never reach the webview.
#[tauri::command]
pub async fn file_write_append_range(
    handle: String,
    source_id: String,
    offset: u64,
    length: u64,
) -> Result<u64, String> {
    tauri::async_runtime::spawn_blocking(move || {
        file_writer::global().append_from(handle.trim(), length, |out| {
            voxl_source::source(&source_id)?.copy_range(&source_id, offset, length, out)
        })
    })
    .await
    .map_err(|e| format!("file_write_append_range task panicked: {e}"))?
}

/// Lets go of the handle's file and returns its length.
#[tauri::command]
pub async fn file_write_close(handle: String) -> Result<u64, String> {
    file_writer::global().close(handle.trim())
}
