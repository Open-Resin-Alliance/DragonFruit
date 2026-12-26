//! Native auto-support precompute commands.
//!
//! The web worker still runs placement, but expensive geometry inputs that do
//! not depend on the draft are prepared once here from the persistent native
//! mesh soup and read by the worker as typed arrays.

use dragonfruit_auto_support::frame_solver::{FrameSystem, PreparedFrameSystem};
use dragonfruit_auto_support::router_search::{self, EscapeJointRequest};
use dragonfruit_auto_support::{
    get_or_prepare, read_buffer, ClearanceRequest, PrecomputeMetadata,
};
use serde::Deserialize;
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};
use tauri::ipc::{InvokeBody, Request, Response};

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoSupportVerificationPrecompute {
    pub layer_height_mm: f64,
    pub px_mm: f64,
    pub origin_x_mm: Option<f64>,
    pub origin_z_mm: Option<f64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoSupportPrecomputeRequest {
    pub cache_key: String,
    pub mesh_id: String,
    pub cell_size_mm: f32,
    pub margin_cells: i32,
    pub max_sdf_cells: usize,
    pub determinant_sign: f32,
    pub clearances: Vec<ClearanceRequest>,
    #[serde(default)]
    pub verification: Option<AutoSupportVerificationPrecompute>,
}

#[tauri::command]
pub async fn auto_support_precompute(
    request: AutoSupportPrecomputeRequest,
) -> Result<PrecomputeMetadata, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let soup = crate::peek_stored_soup(&request.mesh_id, "Auto-support precompute")?;
        let metadata = get_or_prepare(
            &request.cache_key,
            &request.mesh_id,
            &soup,
            request.cell_size_mm,
            request.margin_cells,
            request.max_sdf_cells,
            request.determinant_sign,
            &request.clearances,
        );
        let mut verification_warm_ms = 0.0;
        if let Some(verification) = request.verification {
            let started = std::time::Instant::now();
            if let Err(error) = crate::mesh_minima::warm_verification_model_masks(
                &request.mesh_id,
                &soup,
                verification.layer_height_mm,
                verification.px_mm,
                verification.origin_x_mm,
                verification.origin_z_mm,
            ) {
                log::warn!(
                    "[auto-support-precompute] verification warmup skipped for {}: {}",
                    request.mesh_id,
                    error
                );
            }
            verification_warm_ms = started.elapsed().as_secs_f64() * 1000.0;
        }
        log::info!(
            "[auto-support-precompute] mesh={} cache={} sdf_cells={} column_maps={} build={:.1}ms warm={:.1}ms",
            request.mesh_id,
            request.cache_key,
            metadata
                .sdf_grid
                .as_ref()
                .map(|g| g.nx * g.ny * g.nz)
                .unwrap_or(0),
            metadata.column_maps.len(),
            metadata.build_ms,
            verification_warm_ms,
        );
        Ok(metadata)
    })
    .await
    .map_err(|e| format!("Auto-support precompute task panicked: {e}"))?
}

#[tauri::command]
pub async fn auto_support_precompute_read(
    cache_key: String,
    buffer_id: String,
) -> Result<tauri::ipc::Response, String> {
    tauri::async_runtime::spawn_blocking(move || {
        read_buffer(&cache_key, &buffer_id)
            .map(tauri::ipc::Response::new)
            .ok_or_else(|| format!("Precomputed auto-support buffer '{buffer_id}' is no longer cached"))
    })
    .await
    .map_err(|e| format!("Auto-support precompute read panicked: {e}"))?
}

const FRAME_SOLVE_MAGIC: u32 = 0x3146_5341; // "ASF1"
const FRAME_SOLVE_BATCH_MAGIC: u32 = 0x3246_5341; // "ASF2"
const FRAME_SOLVE_DIAG_BATCH_MAGIC: u32 = 0x3346_5341; // "ASF3"
const FRAME_RESPONSE_HEADER_BYTES: usize = 16;
const FRAME_BATCH_RESPONSE_HEADER_BYTES: usize = 24;
const MAX_CACHED_FRAME_SYSTEMS: usize = 16;

fn frame_batch_response(
    status: u32,
    dof: usize,
    rhs_count: usize,
    converged: &[bool],
    u: &[f64],
    solve_ms: f64,
) -> Vec<u8> {
    let mask_padded = (rhs_count + 7) & !7;
    let mut out = Vec::with_capacity(
        FRAME_BATCH_RESPONSE_HEADER_BYTES + mask_padded + u.len().saturating_mul(8),
    );
    out.extend_from_slice(&status.to_le_bytes());
    out.extend_from_slice(&(dof as u32).to_le_bytes());
    out.extend_from_slice(&(rhs_count as u32).to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&solve_ms.to_le_bytes());
    for &c in converged {
        out.push(if c { 1 } else { 0 });
    }
    out.resize(FRAME_BATCH_RESPONSE_HEADER_BYTES + mask_padded, 0);
    for &value in u {
        out.extend_from_slice(&value.to_le_bytes());
    }
    out
}

struct CachedFrameSystem {
    system: std::sync::Arc<PreparedFrameSystem>,
    tick: u64,
}

struct FrameCacheState {
    tick: u64,
    systems: HashMap<String, CachedFrameSystem>,
}

static FRAME_CACHE: LazyLock<Mutex<FrameCacheState>> = LazyLock::new(|| {
    Mutex::new(FrameCacheState {
        tick: 0,
        systems: HashMap::new(),
    })
});

struct ByteReader<'a> {
    bytes: &'a [u8],
    off: usize,
}

impl<'a> ByteReader<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, off: 0 }
    }

    fn read_u32(&mut self) -> Result<u32, String> {
        if self.off + 4 > self.bytes.len() {
            return Err("frame request truncated (u32)".into());
        }
        let value = u32::from_le_bytes(self.bytes[self.off..self.off + 4].try_into().unwrap());
        self.off += 4;
        Ok(value)
    }

    fn read_i32_vec(&mut self, count: usize) -> Result<Vec<i32>, String> {
        let bytes_needed = count
            .checked_mul(4)
            .ok_or_else(|| "frame request count overflow".to_string())?;
        if self.off + bytes_needed > self.bytes.len() {
            return Err("frame request truncated (i32 array)".into());
        }
        let mut out = Vec::with_capacity(count);
        for chunk in self.bytes[self.off..self.off + bytes_needed].chunks_exact(4) {
            out.push(i32::from_le_bytes(chunk.try_into().unwrap()));
        }
        self.off += bytes_needed;
        Ok(out)
    }

    fn read_f64_vec(&mut self, count: usize) -> Result<Vec<f64>, String> {
        let bytes_needed = count
            .checked_mul(8)
            .ok_or_else(|| "frame request count overflow".to_string())?;
        if self.off + bytes_needed > self.bytes.len() {
            return Err("frame request truncated (f64 array)".into());
        }
        let mut out = Vec::with_capacity(count);
        for chunk in self.bytes[self.off..self.off + bytes_needed].chunks_exact(8) {
            out.push(f64::from_le_bytes(chunk.try_into().unwrap()));
        }
        self.off += bytes_needed;
        Ok(out)
    }

    fn read_bytes(&mut self, len: usize) -> Result<&'a [u8], String> {
        if self.off + len > self.bytes.len() {
            return Err("frame request truncated (bytes)".into());
        }
        let slice = &self.bytes[self.off..self.off + len];
        self.off += len;
        Ok(slice)
    }

    fn align8(&mut self) -> Result<(), String> {
        let aligned = (self.off + 7) & !7;
        if aligned > self.bytes.len() {
            return Err("frame request truncated (alignment)".into());
        }
        self.off = aligned;
        Ok(())
    }
}

fn frame_response(status: u32, dof: usize, values: &[f64], solve_ms: f64) -> Vec<u8> {
    let mut out = Vec::with_capacity(FRAME_RESPONSE_HEADER_BYTES + values.len() * 8);
    out.extend_from_slice(&status.to_le_bytes());
    out.extend_from_slice(&(dof as u32).to_le_bytes());
    out.extend_from_slice(&solve_ms.to_le_bytes());
    for value in values {
        out.extend_from_slice(&value.to_le_bytes());
    }
    out
}

fn parse_frame_system(
    reader: &mut ByteReader<'_>,
    free_count: usize,
    element_count: usize,
    skip_inv_diag: bool,
) -> Result<FrameSystem, String> {
    let inv_diag = if skip_inv_diag {
        vec![0.0; free_count * 36]
    } else {
        reader.read_f64_vec(free_count * 36)?
    };
    let free_a = reader.read_i32_vec(element_count)?;
    let free_b = reader.read_i32_vec(element_count)?;
    let rot = reader.read_f64_vec(element_count * 9)?;
    let stiff = reader.read_f64_vec(element_count * 6)?;
    let system = FrameSystem {
        free_count,
        element_count,
        inv_diag,
        free_a,
        free_b,
        rot,
        stiff,
    };
    system.validate()?;
    Ok(system)
}

#[tauri::command]
pub async fn auto_support_coverage_raw(request: Request<'_>) -> Result<Response, String> {
    let bytes = match request.body() {
        InvokeBody::Raw(bytes) => bytes.clone(),
        InvokeBody::Json(_) => {
            return Err("auto_support_coverage_raw expects a raw binary body".into())
        }
    };
    tauri::async_runtime::spawn_blocking(move || {
        Ok::<Response, String>(Response::new(
            dragonfruit_auto_support::coverage::handle_request_bytes(&bytes),
        ))
    })
    .await
    .map_err(|e| format!("Auto-support coverage task panicked: {e}"))?
}

#[tauri::command]
pub async fn auto_support_branch_cone_raw(request: Request<'_>) -> Result<Response, String> {
    let bytes = match request.body() {
        InvokeBody::Raw(bytes) => bytes.clone(),
        InvokeBody::Json(_) => {
            return Err("auto_support_branch_cone_raw expects a raw binary body".into())
        }
    };
    tauri::async_runtime::spawn_blocking(move || {
        Ok::<Response, String>(Response::new(
            dragonfruit_auto_support::cone_search::handle_request_bytes(&bytes),
        ))
    })
    .await
    .map_err(|e| format!("Auto-support branch cone task panicked: {e}"))?
}

#[tauri::command]
pub async fn auto_support_placement_session_raw(request: Request<'_>) -> Result<Response, String> {
    let bytes = match request.body() {
        InvokeBody::Raw(bytes) => bytes.clone(),
        InvokeBody::Json(_) => {
            return Err("auto_support_placement_session_raw expects a raw binary body".into())
        }
    };
    let request_len = bytes.len();
    tauri::async_runtime::spawn_blocking(move || {
        let response = dragonfruit_auto_support::placement_session::handle_bytes(&bytes);
        log::debug!(
            "[AutoSupport] placement session raw request={}B response={}B",
            request_len,
            response.len()
        );
        Ok::<Response, String>(Response::new(response))
    })
    .await
    .map_err(|e| format!("Auto-support placement session task panicked: {e}"))?
}

#[tauri::command]
pub async fn auto_support_contact_tip_cap_raw(request: Request<'_>) -> Result<Response, String> {
    let bytes = match request.body() {
        InvokeBody::Raw(bytes) => bytes.clone(),
        InvokeBody::Json(_) => {
            return Err("auto_support_contact_tip_cap_raw expects a raw binary body".into())
        }
    };
    tauri::async_runtime::spawn_blocking(move || {
        Ok::<Response, String>(Response::new(
            dragonfruit_auto_support::contact_tip_cap::handle_request_bytes(&bytes),
        ))
    })
    .await
    .map_err(|e| format!("Auto-support contact tip cap task panicked: {e}"))?
}

fn escape_joint_bytes(bytes: &[u8]) -> Result<Vec<u8>, String> {
    let response = match serde_json::from_slice::<EscapeJointRequest>(bytes) {
        Ok(parsed) => router_search::search_cached(&parsed.cache_key, &parsed),
        Err(_) => router_search::empty_response(3, "bad-request"),
    };
    if response.status == 0 {
        log::debug!(
            "[auto-support-escape] outcome={} probes={} roots={} {:.2}ms",
            response.outcome,
            response.probes,
            response.roots_checks,
            response.solve_ms,
        );
    }
    serde_json::to_vec(&response).map_err(|e| format!("auto_support_escape_joint_raw encode: {e}"))
}

#[tauri::command]
pub async fn auto_support_escape_joint_raw(request: Request<'_>) -> Result<Response, String> {
    let bytes = match request.body() {
        InvokeBody::Raw(bytes) => bytes.clone(),
        InvokeBody::Json(_) => {
            return Err("auto_support_escape_joint_raw expects a raw binary body".into())
        }
    };
    tauri::async_runtime::spawn_blocking(move || Ok::<Response, String>(Response::new(escape_joint_bytes(&bytes)?)))
        .await
        .map_err(|e| format!("Auto-support escape search panicked: {e}"))?
}

fn frame_solve_bytes(bytes: &[u8]) -> Result<Vec<u8>, String> {
    let mut reader = ByteReader::new(bytes);
    let magic = reader.read_u32()?;
    if magic == FRAME_SOLVE_BATCH_MAGIC || magic == FRAME_SOLVE_DIAG_BATCH_MAGIC {
        let is_diag = magic == FRAME_SOLVE_DIAG_BATCH_MAGIC;
        let flags = reader.read_u32()?;
        let has_system = (flags & 1) != 0;
        let skip_inv_diag = (flags & 2) != 0;
        let free_count = reader.read_u32()? as usize;
        let element_count = reader.read_u32()? as usize;
        let max_iter = reader.read_u32()? as usize;
        let key_len = reader.read_u32()? as usize;
        let rhs_count = reader.read_u32()? as usize;
        let key_bytes = reader.read_bytes(key_len)?;
        let key = String::from_utf8_lossy(key_bytes).into_owned();
        reader.align8()?;
        let dof = free_count
            .checked_mul(6)
            .ok_or_else(|| "frame free node count overflow".to_string())?;
        if free_count > 8000 || element_count > 200_000 || rhs_count > 128 {
            return Ok(frame_batch_response(3, dof, rhs_count, &[], &[], 0.0));
        }
        let diag_add = if is_diag {
            reader.read_f64_vec(dof)?
        } else {
            Vec::new()
        };
        let total_rhs = dof
            .checked_mul(rhs_count)
            .ok_or_else(|| "frame batch rhs overflow".to_string())?;
        let rhs_all = reader.read_f64_vec(total_rhs)?;
        let system = if has_system {
            let parsed = parse_frame_system(&mut reader, free_count, element_count, skip_inv_diag)?;
            let build_started = std::time::Instant::now();
            let system = std::sync::Arc::new(PreparedFrameSystem::build(parsed));
            let build_ms = build_started.elapsed().as_secs_f64() * 1000.0;
            if let Some(s) = system.faer_build_stats {
                log::info!(
                    "[auto-support-frame] build free={} elements={} direct={} total={:.1}ms (triplets={:.1} sym={:.1} reused={} num={:.1})",
                    free_count,
                    element_count,
                    system.has_direct_factor(),
                    build_ms,
                    s.triplets_ms,
                    s.symbolic_ms,
                    s.reused_symbolic,
                    s.numeric_ms,
                );
            } else {
                log::info!(
                    "[auto-support-frame] build free={} elements={} direct={} {:.1}ms",
                    free_count,
                    element_count,
                    system.has_direct_factor(),
                    build_ms,
                );
            }
            let mut cache = FRAME_CACHE.lock().unwrap();
            cache.tick += 1;
            let tick = cache.tick;
            cache.systems.insert(
                key.clone(),
                CachedFrameSystem {
                    system: system.clone(),
                    tick,
                },
            );
            if cache.systems.len() > MAX_CACHED_FRAME_SYSTEMS {
                if let Some(oldest_key) = cache
                    .systems
                    .iter()
                    .min_by_key(|(_, entry)| entry.tick)
                    .map(|(k, _)| k.clone())
                {
                    if oldest_key != key {
                        cache.systems.remove(&oldest_key);
                    }
                }
            }
            system
        } else {
            let mut cache = FRAME_CACHE.lock().unwrap();
            cache.tick += 1;
            let tick = cache.tick;
            let Some(entry) = cache.systems.get_mut(&key) else {
                return Ok(frame_batch_response(2, dof, rhs_count, &[], &[], 0.0));
            };
            entry.tick = tick;
            entry.system.clone()
        };
        if system.system.free_count != free_count || system.system.element_count != element_count {
            return Ok(frame_batch_response(3, dof, rhs_count, &[], &[], 0.0));
        }
        let started = std::time::Instant::now();
        let (converged, u) = if is_diag {
            system.solve_diag_batch(&diag_add, &rhs_all, rhs_count, max_iter)
        } else {
            system.solve_batch(&rhs_all, rhs_count, max_iter)
        };
        let solve_ms = started.elapsed().as_secs_f64() * 1000.0;
        let conv_count = converged.iter().filter(|&&c| c).count();
        log::info!(
            "[auto-support-frame] batch free={} elements={} rhs={} converged={}/{} {:.1}ms",
            free_count,
            element_count,
            rhs_count,
            conv_count,
            rhs_count,
            solve_ms,
        );
        return Ok(frame_batch_response(0, dof, rhs_count, &converged, &u, solve_ms));
    }
    if magic != FRAME_SOLVE_MAGIC {
        return Ok(frame_response(3, 0, &[], 0.0));
    }
    let has_system = reader.read_u32()? != 0;
    let free_count = reader.read_u32()? as usize;
    let element_count = reader.read_u32()? as usize;
    let max_iter = reader.read_u32()? as usize;
    let key_len = reader.read_u32()? as usize;
    let key_bytes = reader.read_bytes(key_len)?;
    let key = String::from_utf8_lossy(key_bytes).into_owned();
    reader.align8()?;
    let dof = free_count
        .checked_mul(6)
        .ok_or_else(|| "frame free node count overflow".to_string())?;
    if free_count > 8000 || element_count > 200_000 {
        return Ok(frame_response(3, dof, &[], 0.0));
    }
    let rhs = reader.read_f64_vec(dof)?;

    let system = if has_system {
        let parsed = parse_frame_system(&mut reader, free_count, element_count, false)?;
        let build_started = std::time::Instant::now();
        let system = std::sync::Arc::new(PreparedFrameSystem::build(parsed));
        let build_ms = build_started.elapsed().as_secs_f64() * 1000.0;
        log::info!(
            "[auto-support-frame] build free={} elements={} direct={} {:.1}ms",
            free_count,
            element_count,
            system.has_direct_factor(),
            build_ms,
        );
        let mut cache = FRAME_CACHE.lock().unwrap();
        cache.tick += 1;
        let tick = cache.tick;
        cache.systems.insert(
            key.clone(),
            CachedFrameSystem {
                system: system.clone(),
                tick,
            },
        );
        if cache.systems.len() > MAX_CACHED_FRAME_SYSTEMS {
            if let Some(oldest_key) = cache
                .systems
                .iter()
                .min_by_key(|(_, entry)| entry.tick)
                .map(|(k, _)| k.clone())
            {
                if oldest_key != key {
                    cache.systems.remove(&oldest_key);
                }
            }
        }
        system
    } else {
        let mut cache = FRAME_CACHE.lock().unwrap();
        cache.tick += 1;
        let tick = cache.tick;
        let Some(entry) = cache.systems.get_mut(&key) else {
            return Ok(frame_response(2, dof, &[], 0.0));
        };
        entry.tick = tick;
        entry.system.clone()
    };

    if system.system.free_count != free_count || system.system.element_count != element_count {
        return Ok(frame_response(3, dof, &[], 0.0));
    }
    let started = std::time::Instant::now();
    let (converged, u) = system.solve(&rhs, max_iter);
    let solve_ms = started.elapsed().as_secs_f64() * 1000.0;
    log::info!(
        "[auto-support-frame] free={} elements={} iter_cap={} converged={} {:.1}ms",
        free_count,
        element_count,
        max_iter,
        converged,
        solve_ms,
    );
    let status = if converged { 0 } else { 1 };
    Ok(frame_response(status, dof, &u, solve_ms))
}

/// Dispatch a raw binary request from the worker's `df-rpc` custom protocol.
pub fn handle_rpc_protocol_request(command: &str, bytes: &[u8]) -> Option<Result<Vec<u8>, String>> {
    match command {
        "auto_support_coverage_raw" => Some(Ok(
            dragonfruit_auto_support::coverage::handle_request_bytes(bytes),
        )),
        "auto_support_branch_cone_raw" => Some(Ok(
            dragonfruit_auto_support::cone_search::handle_request_bytes(bytes),
        )),
        "auto_support_placement_session_raw" => Some(Ok(
            dragonfruit_auto_support::placement_session::handle_bytes(bytes),
        )),
        "auto_support_contact_tip_cap_raw" => Some(Ok(
            dragonfruit_auto_support::contact_tip_cap::handle_request_bytes(bytes),
        )),
        "auto_support_escape_joint_raw" => Some(escape_joint_bytes(bytes)),
        "auto_support_frame_solve_raw" => Some(frame_solve_bytes(bytes)),
        _ => None,
    }
}

/// Matrix-free frame PCG over raw binary IPC from the auto-support worker.
///
/// Request: `[magic, hasSystem, freeCount, elementCount, maxIter, keyLen,
/// keyBytes(padded to 8), rhs f64*dof, (optional system arrays)]`.
/// Response: `[status u32, dof u32, zero u64, u f64*dof]` where status is
/// 0 = converged, 1 = iteration cap, 2 = system cache miss, 3 = bad request.
#[tauri::command]
pub async fn auto_support_frame_solve_raw(request: Request<'_>) -> Result<Response, String> {
    let bytes = match request.body() {
        InvokeBody::Raw(bytes) => bytes.clone(),
        InvokeBody::Json(_) => {
            return Err("auto_support_frame_solve_raw expects a raw binary body".into())
        }
    };
    tauri::async_runtime::spawn_blocking(move || Ok::<Response, String>(Response::new(frame_solve_bytes(&bytes)?)))
        .await
        .map_err(|e| format!("Auto-support frame solve panicked: {e}"))?
}
