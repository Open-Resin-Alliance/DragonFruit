use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::sync::{Arc, LazyLock, Mutex};

use dragonfruit_auto_support::frame_solver::{FrameSystem, PreparedFrameSystem};
use dragonfruit_auto_support::router_search::{self, EscapeJointRequest};
use dragonfruit_auto_support::{get_or_prepare, read_buffer, ClearanceRequest};
use serde::Deserialize;

const FRAME_SOLVE_MAGIC: u32 = 0x3146_5341; // "ASF1"
const FRAME_RESPONSE_HEADER_BYTES: usize = 16;
const MAX_CACHED_FRAME_SYSTEMS: usize = 16;

struct CachedFrameSystem {
    system: Arc<PreparedFrameSystem>,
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PrecomputeRequest {
    cache_key: String,
    mesh_id: String,
    cell_size_mm: f32,
    margin_cells: i32,
    max_sdf_cells: usize,
    determinant_sign: f32,
    clearances: Vec<ClearanceRequest>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PrecomputeReadRequest {
    cache_key: String,
    buffer_id: String,
}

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
            return Err("truncated u32".into());
        }
        let value = u32::from_le_bytes(self.bytes[self.off..self.off + 4].try_into().unwrap());
        self.off += 4;
        Ok(value)
    }

    fn read_i32_vec(&mut self, count: usize) -> Result<Vec<i32>, String> {
        let needed = count.checked_mul(4).ok_or("i32 count overflow")?;
        if self.off + needed > self.bytes.len() {
            return Err("truncated i32 array".into());
        }
        let mut out = Vec::with_capacity(count);
        for chunk in self.bytes[self.off..self.off + needed].chunks_exact(4) {
            out.push(i32::from_le_bytes(chunk.try_into().unwrap()));
        }
        self.off += needed;
        Ok(out)
    }

    fn read_f64_vec(&mut self, count: usize) -> Result<Vec<f64>, String> {
        let needed = count.checked_mul(8).ok_or("f64 count overflow")?;
        if self.off + needed > self.bytes.len() {
            return Err("truncated f64 array".into());
        }
        let mut out = Vec::with_capacity(count);
        for chunk in self.bytes[self.off..self.off + needed].chunks_exact(8) {
            out.push(f64::from_le_bytes(chunk.try_into().unwrap()));
        }
        self.off += needed;
        Ok(out)
    }

    fn read_bytes(&mut self, len: usize) -> Result<&'a [u8], String> {
        if self.off + len > self.bytes.len() {
            return Err("truncated bytes".into());
        }
        let slice = &self.bytes[self.off..self.off + len];
        self.off += len;
        Ok(slice)
    }

    fn align8(&mut self) -> Result<(), String> {
        let aligned = (self.off + 7) & !7;
        if aligned > self.bytes.len() {
            return Err("truncated alignment".into());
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

fn handle_frame_solve(bytes: &[u8]) -> Result<Vec<u8>, String> {
    let mut reader = ByteReader::new(bytes);
    let magic = reader.read_u32()?;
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
    let dof = free_count.checked_mul(6).ok_or("dof overflow")?;
    if free_count > 8000 || element_count > 200_000 {
        return Ok(frame_response(3, dof, &[], 0.0));
    }
    let rhs = reader.read_f64_vec(dof)?;

    let system = if has_system {
        let inv_diag = reader.read_f64_vec(free_count * 36)?;
        let free_a = reader.read_i32_vec(element_count)?;
        let free_b = reader.read_i32_vec(element_count)?;
        let rot = reader.read_f64_vec(element_count * 9)?;
        let stiff = reader.read_f64_vec(element_count * 6)?;
        let sys = FrameSystem {
            free_count,
            element_count,
            inv_diag,
            free_a,
            free_b,
            rot,
            stiff,
        };
        sys.validate()?;
        let prepared = Arc::new(PreparedFrameSystem::build(sys));
        let mut cache = FRAME_CACHE.lock().unwrap();
        cache.tick += 1;
        let tick = cache.tick;
        cache.systems.insert(
            key.clone(),
            CachedFrameSystem {
                system: prepared.clone(),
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
        prepared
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
    let status = if converged { 0 } else { 1 };
    Ok(frame_response(status, dof, &u, solve_ms))
}

fn read_u32_le<R: Read>(r: &mut R) -> io::Result<Option<u32>> {
    let mut buf = [0u8; 4];
    match r.read_exact(&mut buf) {
        Ok(()) => Ok(Some(u32::from_le_bytes(buf))),
        Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => Ok(None),
        Err(e) => Err(e),
    }
}

fn main() -> io::Result<()> {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut reader = io::BufReader::new(stdin.lock());
    let mut writer = io::BufWriter::new(stdout.lock());
    let mut meshes: HashMap<String, Vec<f32>> = HashMap::new();

    while let Some(cmd_len) = read_u32_le(&mut reader)? {
        let mut cmd_bytes = vec![0u8; cmd_len as usize];
        reader.read_exact(&mut cmd_bytes)?;
        let cmd = String::from_utf8_lossy(&cmd_bytes);

        let Some(payload_len) = read_u32_le(&mut reader)? else {
            break;
        };
        let mut payload = vec![0u8; payload_len as usize];
        reader.read_exact(&mut payload)?;

        let response: Vec<u8> = match cmd.as_ref() {
            "register_mesh" => {
                let mut br = ByteReader::new(&payload);
                match (|| -> Result<(), String> {
                    let id_len = br.read_u32()? as usize;
                    let id_bytes = br.read_bytes(id_len)?;
                    let mesh_id = String::from_utf8_lossy(id_bytes).into_owned();
                    let tri_count = br.read_u32()? as usize;
                    let float_count = tri_count.checked_mul(9).ok_or("tri overflow")?;
                    let raw = br.read_bytes(float_count.checked_mul(4).ok_or("byte overflow")?)?;
                    let mut soup = Vec::with_capacity(float_count);
                    for chunk in raw.chunks_exact(4) {
                        soup.push(f32::from_le_bytes(chunk.try_into().unwrap()));
                    }
                    meshes.insert(mesh_id, soup);
                    Ok(())
                })() {
                    Ok(()) => b"OK".to_vec(),
                    Err(e) => format!("ERR:{e}").into_bytes(),
                }
            }
            "auto_support_precompute" => {
                match serde_json::from_slice::<PrecomputeRequest>(&payload) {
                    Ok(req) => {
                        if let Some(soup) = meshes.get(&req.mesh_id) {
                            let meta = get_or_prepare(
                                &req.cache_key,
                                &req.mesh_id,
                                soup,
                                req.cell_size_mm,
                                req.margin_cells,
                                req.max_sdf_cells,
                                req.determinant_sign,
                                &req.clearances,
                            );
                            serde_json::to_vec(&meta).unwrap_or_else(|e| format!("ERR:{e}").into_bytes())
                        } else {
                            format!("ERR:unknown mesh '{}'", req.mesh_id).into_bytes()
                        }
                    }
                    Err(e) => format!("ERR:{e}").into_bytes(),
                }
            }
            "auto_support_precompute_read" => {
                match serde_json::from_slice::<PrecomputeReadRequest>(&payload) {
                    Ok(req) => read_buffer(&req.cache_key, &req.buffer_id)
                        .unwrap_or_else(|| format!("ERR:missing buffer '{}'", req.buffer_id).into_bytes()),
                    Err(e) => format!("ERR:{e}").into_bytes(),
                }
            }
            "auto_support_coverage_raw" => dragonfruit_auto_support::coverage::handle_request_bytes(&payload),
            "auto_support_branch_cone_raw" => dragonfruit_auto_support::cone_search::handle_request_bytes(&payload),
            "auto_support_placement_session_raw" => dragonfruit_auto_support::placement_session::handle_bytes(&payload),
            "auto_support_contact_tip_cap_raw" => dragonfruit_auto_support::contact_tip_cap::handle_request_bytes(&payload),
            "auto_support_escape_joint_raw" => {
                let response = match serde_json::from_slice::<EscapeJointRequest>(&payload) {
                    Ok(parsed) => router_search::search_cached(&parsed.cache_key, &parsed),
                    Err(_) => router_search::empty_response(3, "bad-request"),
                };
                serde_json::to_vec(&response).unwrap_or_default()
            }
            "auto_support_frame_solve_raw" => {
                handle_frame_solve(&payload).unwrap_or_else(|_| frame_response(3, 0, &[], 0.0))
            }
            other => format!("ERR:unknown command '{other}'").into_bytes(),
        };

        writer.write_all(&(response.len() as u32).to_le_bytes())?;
        writer.write_all(&response)?;
        writer.flush()?;
    }

    Ok(())
}
