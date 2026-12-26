//! Commands over resident meshes: the native load that keeps each body in the store, the
//! mesh changes the frontend used to make in TypeScript, and the slice assembly read from
//! resident parts. Every command reads its inputs without taking them and stores its result
//! for the input's owner; `docs/dev/native-mesh-store.md` has the contract.
//!
//! The work is in plain functions over a `MeshStore`, so `cargo test` drives it without Tauri.

use std::io::{BufReader, Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::Arc;

use dragonfruit_mesh_core::mesh::{IndexedMesh, Vec3};
use dragonfruit_mesh_core::mesh_ops::{self, Axis, TransformMode};
use dragonfruit_mesh_core::primitives::dfsp::{self, Dfsp};
use dragonfruit_mesh_core::three::Mat4;
use dragonfruit_mesh_repair::{classify_support_split, io, MeshHealthReport, RepairOptions};
use dragonfruit_slicing_engine::assembly::{
    assemble_triangles, assembly_max_z, AssembledTriangles, AssemblyPartRef, AssemblyRange,
};
use dragonfruit_slicing_engine::geometry::PixelProjection;
use serde::{Deserialize, Serialize};
use tauri::ipc::{InvokeBody, Request};

use crate::mesh_store::{self, Entry, EntryKind, MeshStore, Owner, StoreError};

/// How a scan places a resident model mesh in world space.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorldTransform {
    pub center: [f64; 3],
    pub matrix: Mat4,
    pub mode: WorldMode,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WorldMode {
    /// `prepareWorldGeom`: `matrix · (p - center)` rounded once, wound back when mirrored.
    OneRounding,
    /// `prepareTransformedGeom`: translated by `-center`, then `matrix`, each rounded.
    TranslateThenMatrix,
}

impl WorldTransform {
    pub fn apply(&self, mesh: &IndexedMesh) -> IndexedMesh {
        let mode = match self.mode {
            WorldMode::OneRounding => TransformMode::OneRounding {
                swap_when_mirrored: true,
            },
            WorldMode::TranslateThenMatrix => TransformMode::TranslateThenMatrix,
        };
        mesh_ops::transform(mesh, Some(self.center), Some(&self.matrix), None, mode)
    }
}

// --- native load -----------------------------------------------------------

/// Where `mesh_load_resident` reads a mesh file.
#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum LoadSource {
    Path {
        path: String,
    },
    /// A container's mesh chunk: `length` bytes at `offset`, `compression` 0 none, 1 zlib.
    Range {
        path: String,
        offset: u64,
        length: u64,
        compression: u16,
    },
}

/// A parsed load, before its bodies go into the store.
struct LoadedBodies {
    bodies: Vec<IndexedMesh>,
    is_preview: bool,
    original_triangle_count: u32,
    model_triangle_count: Option<u32>,
    report: Option<MeshHealthReport>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResidentBody {
    mesh_id: String,
    vertex_count: usize,
    triangle_count: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadResidentResponse {
    bodies: Vec<ResidentBody>,
    is_preview: bool,
    original_triangle_count: u32,
    model_triangle_count: Option<u32>,
    report: Option<MeshHealthReport>,
    repaired_floats: u32,
    total_vertices: usize,
}

/// Parses `stl`/`obj`/`3mf`/`step` (one body per 3MF build item or STEP solid) and keeps each
/// body resident for `clientId`. An STL too large to render arrives as a decimated preview. With
/// `classify`, a single-body load is classified and its report returned; a STEP never is, since
/// a CAD file carries no support section. `stepLinearMm` and `stepAngularRad` are the STEP
/// tessellation quality. Non-finite coordinates become 0. Returns a `LoadResidentResponse` as JSON.
#[tauri::command]
pub async fn mesh_load_resident(
    source: LoadSource,
    classify: bool,
    client_id: String,
    step_linear_mm: Option<f64>,
    step_angular_rad: Option<f64>,
) -> Result<String, String> {
    let owner = Owner::client(&client_id, "mesh_load_resident")?;
    let step = step_tolerance(step_linear_mm, step_angular_rad);
    tauri::async_runtime::spawn_blocking(move || {
        let loaded = match source {
            LoadSource::Path { path } => load_path(&path, classify, step)?,
            LoadSource::Range {
                path,
                offset,
                length,
                compression,
            } => load_bytes(
                &read_range(&path, offset, length, compression)?,
                classify,
                step,
            )?,
        };
        response_json(&keep_resident(mesh_store::global(), &owner, loaded))
    })
    .await
    .map_err(|e| format!("mesh load task panicked: {e}"))?
}

/// `mesh_load_resident` for a file's bytes sent as the raw request body: a VOXL's embedded mesh
/// chunk, or a file expanded out of a zip. The client rides in `x-mesh-client-id`;
/// `x-mesh-classify: 0` skips the classifier; `x-mesh-step-linear` (millimetres) and
/// `x-mesh-step-angular` (radians) carry the STEP quality, absent or unparsable taking the default.
#[tauri::command]
pub async fn mesh_load_resident_bytes(request: Request<'_>) -> Result<String, String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("mesh_load_resident_bytes expects a raw binary body".into());
    };
    let headers = request.headers();
    let client = headers
        .get(crate::mesh_store_ipc::CLIENT_ID_HEADER)
        .ok_or("mesh_load_resident_bytes is missing its x-mesh-client-id header")?
        .to_str()
        .map_err(|e| format!("invalid x-mesh-client-id header: {e}"))?;
    let owner = Owner::client(client, "mesh_load_resident_bytes")?;
    let classify = headers
        .get("x-mesh-classify")
        .and_then(|value| value.to_str().ok())
        .is_none_or(|value| value.trim() != "0");
    let number = |name: &str| {
        headers
            .get(name)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.trim().parse::<f64>().ok())
    };
    let step = step_tolerance(number("x-mesh-step-linear"), number("x-mesh-step-angular"));
    let loaded = load_bytes(bytes, classify, step)?;
    response_json(&keep_resident(mesh_store::global(), &owner, loaded))
}

fn step_tolerance(linear_mm: Option<f64>, angular_rad: Option<f64>) -> io::step::StepTolerance {
    let default = io::step::StepTolerance::default();
    io::step::StepTolerance::new(
        linear_mm.unwrap_or(default.linear_mm),
        angular_rad.unwrap_or(default.angular_rad),
    )
}

fn response_json(response: &LoadResidentResponse) -> Result<String, String> {
    serde_json::to_string(response).map_err(|e| format!("serialize load response: {e}"))
}

/// Sanitises each body and stores it for `owner`.
fn keep_resident(store: &MeshStore, owner: &Owner, loaded: LoadedBodies) -> LoadResidentResponse {
    let mut repaired_floats = 0;
    let mut total_vertices = 0;
    let bodies = loaded
        .bodies
        .into_iter()
        .map(|mut mesh| {
            repaired_floats += mesh_ops::sanitize_non_finite(&mut mesh);
            total_vertices += mesh.positions.len();
            let (vertex_count, triangle_count) = (mesh.positions.len(), mesh.triangles.len());
            ResidentBody {
                mesh_id: store.put(owner.clone(), Entry::Indexed(Arc::new(mesh))),
                vertex_count,
                triangle_count,
            }
        })
        .collect();
    LoadResidentResponse {
        bodies,
        is_preview: loaded.is_preview,
        original_triangle_count: loaded.original_triangle_count,
        model_triangle_count: loaded.model_triangle_count,
        report: loaded.report,
        repaired_floats,
        total_vertices,
    }
}

fn load_path(
    file_path: &str,
    classify: bool,
    step: io::step::StepTolerance,
) -> Result<LoadedBodies, String> {
    let path = Path::new(file_path);
    log::info!("[mesh_load_resident] loading {file_path}");
    let extension = path
        .extension()
        .and_then(|extension| extension.to_str())
        .map(str::to_ascii_lowercase);
    match extension.as_deref() {
        Some("stl") => {
            if let Some(preview) = stl_preview(path, file_path, None)? {
                return Ok(preview);
            }
        }
        Some("step" | "stp") => {
            let bodies = io::step::load_bodies_with(path, step)
                .map_err(|e| format!("Failed to load mesh '{file_path}': {e}"))?;
            return Ok(classified(bodies, false));
        }
        _ => {}
    }
    let bodies = io::load_mesh_bodies_from_path(path)
        .map_err(|e| format!("Failed to load mesh '{file_path}': {e}"))?;
    Ok(classified(bodies, classify))
}

/// Parses a file's bytes as written. Nothing is refined: the renderer refines a copy it draws
/// (`refine_display_mesh`), so the mesh a stored classification addresses never grows. Bytes
/// carry no file name, so a STEP is recognised by its exchange-structure header.
fn load_bytes(
    bytes: &[u8],
    classify: bool,
    step: io::step::StepTolerance,
) -> Result<LoadedBodies, String> {
    if io::step::is_step_bytes(bytes) {
        let bodies = io::step::parse_bytes_with(bytes, step)
            .map_err(|e| format!("Failed to parse mesh bytes: {e}"))?;
        return Ok(classified(bodies, false));
    }
    let mesh =
        io::stl::parse_bytes(bytes).map_err(|e| format!("Failed to parse mesh bytes: {e}"))?;
    Ok(classified(vec![mesh], classify))
}

/// The bodies as loaded, a single one classified when asked.
fn classified(mut bodies: Vec<IndexedMesh>, classify: bool) -> LoadedBodies {
    let report = match bodies.as_mut_slice() {
        [body] if classify => {
            let (mesh, report) = classify_single_body(std::mem::take(body));
            *body = mesh;
            Some(report)
        }
        _ => None,
    };
    let original_triangle_count = bodies
        .iter()
        .map(|body| body.triangles.len())
        .sum::<usize>();
    LoadedBodies {
        bodies,
        is_preview: false,
        original_triangle_count: original_triangle_count as u32,
        model_triangle_count: None,
        report,
    }
}

/// The section-ordered mesh and its classification report.
fn classify_single_body(mesh: IndexedMesh) -> (IndexedMesh, MeshHealthReport) {
    let started = std::time::Instant::now();
    let outcome = classify_support_split(mesh, &RepairOptions::default());
    log::info!(
        "[load_mesh] classified in {}ms (model section {:?} triangles)",
        started.elapsed().as_millis(),
        outcome.report.model_triangle_count,
    );
    for step in &outcome.report.steps {
        log::info!(
            "[load_mesh]   step {} in {:.1}ms",
            step.name,
            step.elapsed_ms
        );
    }
    log::info!(
        "[load_mesh]   native report total {:.1}ms",
        outcome.report.total_ms
    );
    (outcome.mesh, outcome.report)
}

/// `length` bytes at `offset` in `path`, inflated when `compression` is 1. A short read or an
/// unknown compression is an error.
fn read_range(path: &str, offset: u64, length: u64, compression: u16) -> Result<Vec<u8>, String> {
    let started = std::time::Instant::now();
    let mut file =
        std::fs::File::open(path).map_err(|e| format!("Failed to open '{path}': {e}"))?;
    file.seek(SeekFrom::Start(offset))
        .map_err(|e| format!("Failed to seek to {offset} in '{path}': {e}"))?;
    let mut raw = vec![0u8; length as usize];
    file.read_exact(&mut raw)
        .map_err(|e| format!("Failed to read {length} bytes at {offset} in '{path}': {e}"))?;
    let bytes = match compression {
        0 => raw,
        1 => {
            let mut inflated = Vec::with_capacity(raw.len() * 3);
            flate2::read::ZlibDecoder::new(raw.as_slice())
                .read_to_end(&mut inflated)
                .map_err(|e| format!("Failed to inflate the mesh chunk at {offset}: {e}"))?;
            inflated
        }
        other => {
            return Err(format!(
                "Unsupported mesh chunk compression {other} at {offset} in '{path}'"
            ))
        }
    };
    log::info!(
        "[mesh_load_resident] {} bytes at {offset} read in {}ms",
        bytes.len(),
        started.elapsed().as_millis()
    );
    Ok(bytes)
}

/// The STL-only step of a native load.
///
/// A binary STL announces its triangle count in its 84-byte header, so a file too large to
/// render is found, and decimated, before the loader indexes the whole thing. An oversized
/// ASCII STL is refused here, because its parser holds the file in memory.
///
/// `Ok(Some(_))` is the decimated preview, `Ok(None)` an ordinary file for the normal load.
/// `forced_model_triangle_count` skips classification with a count the caller already knows;
/// only tests pass it, so the trigger is otherwise the file size alone.
fn stl_preview(
    path: &Path,
    file_path: &str,
    forced_model_triangle_count: Option<u32>,
) -> Result<Option<LoadedBodies>, String> {
    const TRIGGER_TRIANGLES: u64 = 4_000_000;
    const MAX_NATIVE_ASCII_STL_BYTES: u64 = 300_000_000;

    let file_size = std::fs::metadata(path)
        .map_err(|e| format!("Failed to inspect STL '{file_path}': {e}"))?
        .len();
    let mut header = [0u8; 84];
    let mut file =
        std::fs::File::open(path).map_err(|e| format!("Failed to open STL '{file_path}': {e}"))?;
    let header_len = file
        .read(&mut header)
        .map_err(|e| format!("Failed to read STL header '{file_path}': {e}"))?;

    if header_len == header.len() {
        let triangle_count = u32::from_le_bytes(header[80..84].try_into().unwrap()) as u64;
        let expected_binary_size = 84u64.saturating_add(triangle_count.saturating_mul(50));
        let force_decimate = forced_model_triangle_count.is_some();
        if expected_binary_size == file_size
            && (triangle_count > TRIGGER_TRIANGLES || force_decimate)
        {
            let (bbox_min, bbox_max) = binary_stl_bounds(path, triangle_count as u32)?;
            let bbox_diagonal_mm = bbox_max.sub(bbox_min).length() as f64;
            drop(file);

            let budget = dragonfruit_mesh_repair::stl_budget::compute_triangle_budget(
                triangle_count as usize,
                bbox_diagonal_mm,
                None,
            );
            let mesh = io::load_mesh_from_path(path)
                .map_err(|e| format!("Failed to load STL '{file_path}': {e}"))?;
            let (mesh_to_decimate, model_tri_count) = match forced_model_triangle_count {
                Some(provided) => {
                    let count = provided.min(mesh.triangles.len() as u32) as usize;
                    (mesh, count)
                }
                None => {
                    let outcome = classify_support_split(mesh, &RepairOptions::default());
                    let count = outcome
                        .report
                        .model_triangle_count
                        .unwrap_or(outcome.mesh.triangles.len());
                    (outcome.mesh, count)
                }
            };
            let outcome = dragonfruit_mesh_repair::repair::decimate_sections_to_budget(
                mesh_to_decimate,
                model_tri_count,
                &budget,
            );
            log::info!(
                "[mesh_load_resident] Preview complete: {} -> {} triangles (budget: {}, error: {:.4})",
                triangle_count,
                outcome.mesh.triangles.len(),
                budget.budget_tris,
                outcome.achieved_error
            );
            return Ok(Some(LoadedBodies {
                bodies: vec![outcome.mesh],
                is_preview: true,
                original_triangle_count: triangle_count as u32,
                model_triangle_count: Some(outcome.model_triangle_count as u32),
                report: None,
            }));
        }
    }
    if file_size > MAX_NATIVE_ASCII_STL_BYTES && header.starts_with(b"solid") {
        return Err(format!(
            "ASCII STL is too large for the current renderer ({:.2} GB on disk; limit {:.2} GB). Decimate or convert it before importing.",
            file_size as f64 / 1_000_000_000.0,
            MAX_NATIVE_ASCII_STL_BYTES as f64 / 1_000_000_000.0,
        ));
    }
    Ok(None)
}

pub(crate) fn read_binary_stl_vertex(record: &[u8; 50], offset: usize) -> Vec3 {
    let read_f32 = |at: usize| f32::from_le_bytes(record[at..at + 4].try_into().unwrap());
    Vec3::new(read_f32(offset), read_f32(offset + 4), read_f32(offset + 8))
}

pub(crate) fn binary_stl_bounds(path: &Path, triangle_count: u32) -> Result<(Vec3, Vec3), String> {
    let file =
        std::fs::File::open(path).map_err(|e| format!("Failed to open STL preview source: {e}"))?;
    let mut reader = BufReader::with_capacity(1024 * 1024, file);
    reader
        .seek(SeekFrom::Start(84))
        .map_err(|e| format!("Failed seeking STL: {e}"))?;
    let mut record = [0u8; 50];
    let mut min = Vec3::new(f32::INFINITY, f32::INFINITY, f32::INFINITY);
    let mut max = Vec3::new(f32::NEG_INFINITY, f32::NEG_INFINITY, f32::NEG_INFINITY);
    for triangle_index in 0..triangle_count {
        reader
            .read_exact(&mut record)
            .map_err(|e| format!("Truncated binary STL at triangle {triangle_index}: {e}"))?;
        for offset in [12, 24, 36] {
            let vertex = read_binary_stl_vertex(&record, offset);
            min = min.min(vertex);
            max = max.max(vertex);
        }
    }
    Ok((min, max))
}

// --- mesh changes ----------------------------------------------------------

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeshIdResult {
    mesh_id: String,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeshIdsResult {
    mesh_ids: Vec<String>,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SanitizeResult {
    mesh_id: String,
    repaired_floats: u32,
    total_vertices: usize,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FinalizeResult {
    mesh_id: String,
    translation: [f64; 3],
}

#[derive(Debug, PartialEq, Serialize)]
pub struct BboxResult {
    min: [f32; 3],
    max: [f32; 3],
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AxisName {
    X,
    Y,
    Z,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TransformModeName {
    OneRounding,
    TranslateThenMatrix,
}

/// Stores `mesh` for whoever owns `input`.
fn put_for(store: &MeshStore, input: &str, mesh: IndexedMesh) -> Result<String, String> {
    let owner = store.owner_of(input)?;
    Ok(store.put(owner, Entry::Indexed(Arc::new(mesh))))
}

fn sanitize(store: &MeshStore, mesh_id: &str) -> Result<SanitizeResult, String> {
    let mesh = store.get_indexed(mesh_id)?;
    let total_vertices = mesh.positions.len();
    let finite = bytemuck::cast_slice::<Vec3, f32>(&mesh.positions)
        .iter()
        .all(|v| v.is_finite());
    if finite {
        return Ok(SanitizeResult {
            mesh_id: mesh_id.to_string(),
            repaired_floats: 0,
            total_vertices,
        });
    }
    let mut repaired = (*mesh).clone();
    drop(mesh);
    let repaired_floats = mesh_ops::sanitize_non_finite(&mut repaired);
    Ok(SanitizeResult {
        mesh_id: put_for(store, mesh_id, repaired)?,
        repaired_floats,
        total_vertices,
    })
}

fn concat(
    store: &MeshStore,
    mesh_ids: &[String],
    client_id: Option<&str>,
) -> Result<MeshIdResult, String> {
    let first = mesh_ids
        .first()
        .ok_or("mesh_store_concat needs at least one mesh id")?;
    let meshes = store.get_indexed_many(mesh_ids)?;
    let owner = store.result_owner(first, client_id)?;
    let refs: Vec<&IndexedMesh> = meshes.iter().map(|mesh| &**mesh).collect();
    let mesh_id = store.put(owner, Entry::Indexed(Arc::new(mesh_ops::concat(&refs))));
    Ok(MeshIdResult { mesh_id })
}

fn extract_ranges(
    store: &MeshStore,
    mesh_id: &str,
    ranges: &[[u32; 2]],
) -> Result<MeshIdsResult, String> {
    let mesh = store.get_indexed(mesh_id)?;
    let triangles = mesh.triangles.len();
    if let Some([start, end]) = ranges
        .iter()
        .find(|[start, end]| start > end || *end as usize > triangles)
    {
        return Err(format!(
            "mesh_store_extract_ranges: [{start}, {end}) is not a range of the mesh's {triangles} triangles"
        ));
    }
    let mesh_ids = ranges
        .iter()
        .map(|&[start, end]| {
            let part = mesh_ops::extract_triangle_range(&mesh, start as usize, end as usize);
            put_for(store, mesh_id, part)
        })
        .collect::<Result<_, _>>()?;
    Ok(MeshIdsResult { mesh_ids })
}

fn mirror(store: &MeshStore, mesh_id: &str, axes: &[AxisName]) -> Result<MeshIdResult, String> {
    let axes: Vec<Axis> = axes
        .iter()
        .map(|axis| match axis {
            AxisName::X => Axis::X,
            AxisName::Y => Axis::Y,
            AxisName::Z => Axis::Z,
        })
        .collect();
    let mirrored = mesh_ops::mirror_axes(&*store.get_indexed(mesh_id)?, &axes);
    Ok(MeshIdResult {
        mesh_id: put_for(store, mesh_id, mirrored)?,
    })
}

fn transform(
    store: &MeshStore,
    mesh_id: &str,
    pre: Option<[f64; 3]>,
    matrix: Option<&Mat4>,
    post: Option<[f64; 3]>,
    mode: TransformModeName,
    swap_when_mirrored: bool,
) -> Result<MeshIdResult, String> {
    let mode = match mode {
        TransformModeName::OneRounding => TransformMode::OneRounding { swap_when_mirrored },
        TransformModeName::TranslateThenMatrix => TransformMode::TranslateThenMatrix,
    };
    let moved = mesh_ops::transform(&*store.get_indexed(mesh_id)?, pre, matrix, post, mode);
    Ok(MeshIdResult {
        mesh_id: put_for(store, mesh_id, moved)?,
    })
}

fn reweld_exact(store: &MeshStore, mesh_id: &str) -> Result<MeshIdResult, String> {
    let rewelded = mesh_ops::reweld_exact(&*store.get_indexed(mesh_id)?);
    Ok(MeshIdResult {
        mesh_id: put_for(store, mesh_id, rewelded)?,
    })
}

fn scene_finalize(
    store: &MeshStore,
    mesh_id: &str,
    center: bool,
) -> Result<FinalizeResult, String> {
    if !center {
        return Ok(FinalizeResult {
            mesh_id: mesh_id.to_string(),
            translation: [0.0; 3],
        });
    }
    let (centered, translation) = mesh_ops::center_for_scene(&*store.get_indexed(mesh_id)?);
    Ok(FinalizeResult {
        mesh_id: put_for(store, mesh_id, centered)?,
        translation,
    })
}

fn bbox(store: &MeshStore, mesh_id: &str) -> Result<BboxResult, String> {
    let mesh = store.get_indexed(mesh_id)?;
    if mesh.positions.is_empty() {
        return Err(format!("mesh_store_bbox: mesh '{mesh_id}' has no vertices"));
    }
    let mut min = [f32::INFINITY; 3];
    let mut max = [f32::NEG_INFINITY; 3];
    for p in &mesh.positions {
        for (axis, v) in [p.x, p.y, p.z].into_iter().enumerate() {
            min[axis] = min[axis].min(v);
            max[axis] = max[axis].max(v);
        }
    }
    Ok(BboxResult { min, max })
}

/// Runs `work` off the async runtime.
async fn blocking<T: Send + 'static>(
    command: &'static str,
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|e| format!("{command} task panicked: {e}"))?
}

/// Replaces non-finite coordinates with 0 in a copy, and returns the input id when there were
/// none.
#[tauri::command]
pub async fn mesh_store_sanitize(mesh_id: String) -> Result<SanitizeResult, String> {
    blocking("mesh_store_sanitize", move || {
        sanitize(mesh_store::global(), &mesh_id)
    })
    .await
}

/// The meshes one after another, as one mesh for `clientId`, or for the first input's owner.
#[tauri::command]
pub async fn mesh_store_concat(
    mesh_ids: Vec<String>,
    client_id: Option<String>,
) -> Result<MeshIdResult, String> {
    blocking("mesh_store_concat", move || {
        concat(mesh_store::global(), &mesh_ids, client_id.as_deref())
    })
    .await
}

/// One mesh per `[start, end)` triangle range, each with its vertices in first-reference order.
#[tauri::command]
pub async fn mesh_store_extract_ranges(
    mesh_id: String,
    ranges: Vec<[u32; 2]>,
) -> Result<MeshIdsResult, String> {
    blocking("mesh_store_extract_ranges", move || {
        extract_ranges(mesh_store::global(), &mesh_id, &ranges)
    })
    .await
}

/// The mesh negated along each listed axis, its winding flipped once per axis.
#[tauri::command]
pub async fn mesh_store_mirror(
    mesh_id: String,
    axes: Vec<AxisName>,
) -> Result<MeshIdResult, String> {
    blocking("mesh_store_mirror", move || {
        mirror(mesh_store::global(), &mesh_id, &axes)
    })
    .await
}

/// The mesh moved by `pre` (subtracted), `matrix` and `post` (added) as `mode` describes.
#[tauri::command]
pub async fn mesh_store_transform(
    mesh_id: String,
    pre: Option<[f64; 3]>,
    matrix: Option<Mat4>,
    post: Option<[f64; 3]>,
    mode: TransformModeName,
    swap_when_mirrored: bool,
) -> Result<MeshIdResult, String> {
    blocking("mesh_store_transform", move || {
        transform(
            mesh_store::global(),
            &mesh_id,
            pre,
            matrix.as_ref(),
            post,
            mode,
            swap_when_mirrored,
        )
    })
    .await
}

/// The mesh rebuilt from its corners, welding bit-identical positions.
#[tauri::command]
pub async fn mesh_store_reweld_exact(mesh_id: String) -> Result<MeshIdResult, String> {
    blocking("mesh_store_reweld_exact", move || {
        reweld_exact(mesh_store::global(), &mesh_id)
    })
    .await
}

/// With `center`, the mesh placed for the scene (X/Z centred, lowest Y at 0) and the
/// translation applied; otherwise the input id and no translation.
#[tauri::command]
pub async fn mesh_scene_finalize(mesh_id: String, center: bool) -> Result<FinalizeResult, String> {
    blocking("mesh_scene_finalize", move || {
        scene_finalize(mesh_store::global(), &mesh_id, center)
    })
    .await
}

#[tauri::command]
pub async fn mesh_store_bbox(mesh_id: String) -> Result<BboxResult, String> {
    blocking("mesh_store_bbox", move || {
        bbox(mesh_store::global(), &mesh_id)
    })
    .await
}

/// The mesh's content hash (`mesh_ops::content_hash`).
#[tauri::command]
pub async fn mesh_store_hash(mesh_id: String) -> Result<u32, String> {
    blocking("mesh_store_hash", move || {
        Ok(mesh_ops::content_hash(
            &*mesh_store::global().get_indexed(&mesh_id)?,
        ))
    })
    .await
}

// --- slice assembly ----------------------------------------------------------

/// The slice's mesh as resident parts, support primitives and a raft.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SliceAssembly {
    pub plate_offset_mm: [f64; 2],
    pub parts: Vec<SlicePart>,
    pub support_primitives_id: Option<String>,
    pub raft_mesh_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SlicePart {
    pub mesh_id: String,
    pub center: Option<[f64; 3]>,
    pub matrix: Option<Mat4>,
    pub ranges: Vec<AssemblyRange>,
}

pub fn parse_slice_assembly(json: &str) -> Result<SliceAssembly, String> {
    serde_json::from_str(json).map_err(|e| format!("Invalid slice assembly JSON: {e}"))
}

/// What an assembly names, read from the store.
struct SliceInputs {
    parts: Vec<Arc<IndexedMesh>>,
    supports: Option<Dfsp>,
    raft: Option<Arc<IndexedMesh>>,
    /// What the inputs cost the store's budget.
    bytes: u64,
}

impl SliceInputs {
    /// Reads every id the assembly names, failing with `Missing` naming each one the store no
    /// longer has.
    fn read(store: &MeshStore, assembly: &SliceAssembly) -> Result<Self, String> {
        let mut mesh_ids: Vec<&str> = assembly
            .parts
            .iter()
            .map(|part| part.mesh_id.as_str())
            .collect();
        mesh_ids.extend(assembly.raft_mesh_id.as_deref());
        let mut missing = Vec::new();
        let meshes = match store.get_indexed_many(&mesh_ids) {
            Ok(meshes) => meshes,
            Err(StoreError::Missing(ids)) => {
                missing = ids;
                Vec::new()
            }
            Err(other) => return Err(other.into()),
        };
        let supports = match assembly.support_primitives_id.as_deref() {
            Some(id) => match store.get(id) {
                Ok(entry) => Some(entry),
                Err(StoreError::Expired(id) | StoreError::Unknown(id)) => {
                    missing.push(id);
                    None
                }
                Err(other) => return Err(other.into()),
            },
            None => None,
        };
        if !missing.is_empty() {
            return Err(StoreError::Missing(missing).into());
        }
        let supports = supports
            .map(|entry| {
                let id = assembly
                    .support_primitives_id
                    .as_deref()
                    .unwrap_or_default();
                let bytes = entry.bytes().ok_or_else(|| StoreError::WrongKind {
                    id: id.to_string(),
                    expected: EntryKind::Buffer.as_str(),
                    found: entry.kind(),
                })?;
                dfsp::decode(bytes)
                    .map(|dfsp| (dfsp, bytes.len() as u64))
                    .map_err(|e| e.to_string())
            })
            .transpose()?;
        let mut parts = meshes;
        let raft = assembly.raft_mesh_id.as_ref().and_then(|_| parts.pop());
        let mesh_bytes: u64 = parts
            .iter()
            .chain(&raft)
            .map(|mesh| (mesh.positions.len() * 12 + mesh.triangles.len() * 12) as u64)
            .sum();
        Ok(Self {
            parts,
            bytes: mesh_bytes + supports.as_ref().map_or(0, |(_, len)| *len),
            supports: supports.map(|(dfsp, _)| dfsp),
            raft,
        })
    }

    fn part_refs<'a>(&'a self, assembly: &SliceAssembly) -> Vec<AssemblyPartRef<'a>> {
        assembly
            .parts
            .iter()
            .zip(&self.parts)
            .map(|(part, mesh)| AssemblyPartRef {
                mesh,
                center: part.center,
                matrix: part.matrix,
                ranges: part.ranges.clone(),
            })
            .collect()
    }
}

/// The slice's triangles, assembled from the resident parts, the support primitives and the
/// raft. The support primitive and raft ids are dropped once read; the parts stay resident.
/// Also returns what the inputs cost the store's budget.
pub fn assemble_slice(
    store: &MeshStore,
    assembly: &SliceAssembly,
    projection: Option<&PixelProjection>,
) -> Result<(AssembledTriangles, u64), String> {
    let mut inputs = SliceInputs::read(store, assembly)?;
    let spent: Vec<&str> = assembly
        .support_primitives_id
        .iter()
        .chain(&assembly.raft_mesh_id)
        .map(String::as_str)
        .collect();
    store.drop_ids(&spent);
    let raft = inputs
        .raft
        .take()
        .map(|raft| Arc::try_unwrap(raft).unwrap_or_else(|shared| (*shared).clone()));
    let parts = inputs.part_refs(assembly);
    let primitives = inputs.supports.iter().flat_map(dfsp::meshes);
    let assembled = assemble_triangles(
        (assembly.plate_offset_mm[0], assembly.plate_offset_mm[1]),
        &parts,
        primitives.chain(raft),
        projection,
    );
    Ok((assembled, inputs.bytes))
}

/// The highest z the assembled slice mesh reaches (`IndexedSliceMeshBuilder.maxZ`).
fn slice_max_z(store: &MeshStore, assembly: &SliceAssembly) -> Result<f64, String> {
    let inputs = SliceInputs::read(store, assembly)?;
    let parts = inputs.part_refs(assembly);
    let max_z = assembly_max_z(&parts, inputs.supports.iter().flat_map(dfsp::meshes));
    Ok(inputs
        .raft
        .iter()
        .flat_map(|raft| &raft.positions)
        .fold(max_z, |m, p| {
            let z = p.z as f64;
            if z > m {
                z
            } else {
                m
            }
        }))
}

/// The highest z of the slice an assembly describes, as `slice_solid_native_to_temp_path` will
/// assemble it; `-inf` (`null`) when it has no vertices. Reads the assembly's ids and leaves
/// them all in the store.
#[tauri::command]
pub async fn mesh_slice_assembly_max_z(assembly_json: String) -> Result<f64, String> {
    blocking("mesh_slice_assembly_max_z", move || {
        slice_max_z(mesh_store::global(), &parse_slice_assembly(&assembly_json)?)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use dragonfruit_mesh_core::three::compose;
    use dragonfruit_slicing_engine::assembly::{Section, SliceAssembler};
    use dragonfruit_slicing_engine::geometry::build_triangles;

    fn client() -> Owner {
        Owner::Frontend("resident-test".into())
    }

    fn tetra(offset: f32) -> IndexedMesh {
        IndexedMesh {
            positions: vec![
                Vec3::new(offset, 0.0, 0.0),
                Vec3::new(offset + 2.0, 0.5, 0.25),
                Vec3::new(offset + 0.5, 3.0, 0.75),
                Vec3::new(offset + 0.25, 0.5, 4.0),
            ],
            triangles: vec![[0, 2, 1], [0, 1, 3], [1, 2, 3], [0, 3, 2]],
        }
    }

    fn put(store: &MeshStore, mesh: IndexedMesh) -> String {
        store.put(client(), Entry::Indexed(Arc::new(mesh)))
    }

    fn binary_stl(triangles: &[[[f32; 3]; 3]]) -> Vec<u8> {
        let mut stl = vec![0u8; 84];
        stl[80..84].copy_from_slice(&(triangles.len() as u32).to_le_bytes());
        for triangle in triangles {
            stl.extend_from_slice(&[0u8; 12]);
            for value in triangle.as_flattened() {
                stl.extend_from_slice(&value.to_le_bytes());
            }
            stl.extend_from_slice(&[0u8; 2]);
        }
        stl
    }

    #[test]
    fn a_load_keeps_each_body_resident_and_zeroes_non_finite_coordinates() {
        let store = MeshStore::new(1 << 20);
        let stl = binary_stl(&[
            [[0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]],
            [[0.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]],
        ]);
        let step = io::step::StepTolerance::default();
        let parsed = load_bytes(&stl, false, step).unwrap();
        assert!(parsed.report.is_none(), "no classification was asked for");
        assert_eq!(parsed.original_triangle_count, 2);
        let classified = load_bytes(&stl, true, step).unwrap();
        assert!(classified.report.is_some());

        let mut dirty = tetra(0.0);
        dirty.positions[1].x = f32::NAN;
        dirty.positions[3].z = f32::INFINITY;
        let loaded = LoadedBodies {
            bodies: vec![dirty, tetra(5.0)],
            is_preview: false,
            original_triangle_count: 8,
            model_triangle_count: None,
            report: None,
        };
        let response = keep_resident(&store, &client(), loaded);
        assert_eq!(response.bodies.len(), 2);
        assert_eq!(response.repaired_floats, 2);
        assert_eq!(response.total_vertices, 8);
        let body = store.get_indexed(&response.bodies[0].mesh_id).unwrap();
        assert_eq!((body.positions[1].x, body.positions[3].z), (0.0, 0.0));
        assert_eq!(
            store.owner_of(&response.bodies[1].mesh_id).unwrap(),
            client()
        );
    }

    #[test]
    fn step_bytes_load_through_the_step_reader_unclassified() {
        let step =
            include_bytes!("../../rust/dragonfruit-mesh-repair/tests/fixtures/step/box.step");
        let loaded = load_bytes(step, true, io::step::StepTolerance::default()).unwrap();
        assert_eq!(loaded.bodies.len(), 1);
        assert!(!loaded.bodies[0].triangles.is_empty());
        assert!(loaded.report.is_none(), "a STEP is never classified");
    }

    #[test]
    fn a_range_is_read_and_inflated_and_a_bad_one_refused() {
        use std::io::Write;
        let stl = binary_stl(&[[[0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 1.0, 0.0]]]);
        let mut encoder = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::fast());
        encoder.write_all(&stl).unwrap();
        let packed = encoder.finish().unwrap();
        let path = std::env::temp_dir().join(format!("df-resident-range-{}", std::process::id()));
        let mut file = std::fs::File::create(&path).unwrap();
        file.write_all(&[0xAB; 64]).unwrap();
        file.write_all(&packed).unwrap();
        drop(file);
        let path_str = path.to_str().unwrap();

        assert_eq!(
            read_range(path_str, 64, packed.len() as u64, 1).unwrap(),
            stl
        );
        assert!(read_range(path_str, 64, packed.len() as u64, 7).is_err());
        assert!(read_range(path_str, 64, 100_000_000, 1).is_err());
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn an_stl_preview_reports_its_model_triangle_count() {
        let path =
            std::env::temp_dir().join(format!("df-resident-preview-{}.stl", std::process::id()));
        let mut stl = vec![0u8; 84];
        stl[80..84].copy_from_slice(&10u32.to_le_bytes());
        stl.extend(std::iter::repeat_n(0u8, 10 * 50));
        std::fs::write(&path, &stl).unwrap();

        // The forced count stands in for a re-decimation, so the preview path runs on a
        // 10-triangle fixture instead of a 4M-triangle one.
        let preview = stl_preview(&path, path.to_str().unwrap(), Some(6))
            .unwrap()
            .expect("the forced count triggers the preview path");
        let _ = std::fs::remove_file(&path);
        assert!(preview.is_preview);
        assert_eq!(preview.original_triangle_count, 10);
        assert_eq!(preview.model_triangle_count, Some(6));
        assert_eq!(preview.bodies.len(), 1);
    }

    #[test]
    fn a_clean_mesh_sanitizes_to_its_own_id_and_a_dirty_one_to_a_copy() {
        let store = MeshStore::new(1 << 20);
        let clean = put(&store, tetra(0.0));
        let result = sanitize(&store, &clean).unwrap();
        assert_eq!(
            result,
            SanitizeResult {
                mesh_id: clean.clone(),
                repaired_floats: 0,
                total_vertices: 4,
            }
        );

        let mut dirty = tetra(0.0);
        dirty.positions[2].y = f32::NAN;
        let dirty = put(&store, dirty);
        let result = sanitize(&store, &dirty).unwrap();
        assert_ne!(result.mesh_id, dirty);
        assert_eq!(result.repaired_floats, 1);
        assert_eq!(
            store.get_indexed(&result.mesh_id).unwrap().positions[2].y,
            0.0
        );
        assert!(store.get_indexed(&dirty).unwrap().positions[2].y.is_nan());
    }

    #[test]
    fn finalize_centres_x_and_z_and_rests_on_y_zero() {
        let store = MeshStore::new(1 << 20);
        let id = put(&store, tetra(10.0));
        assert_eq!(
            scene_finalize(&store, &id, false).unwrap(),
            FinalizeResult {
                mesh_id: id.clone(),
                translation: [0.0; 3],
            }
        );
        let centred = scene_finalize(&store, &id, true).unwrap();
        assert_eq!(centred.translation, [-11.0, -0.0, -2.0]);
        let BboxResult { min, max } = bbox(&store, &centred.mesh_id).unwrap();
        assert_eq!(min, [-1.0, 0.0, -2.0]);
        assert_eq!(max, [1.0, 3.0, 2.0]);
    }

    #[test]
    fn extracted_ranges_keep_their_triangles_and_a_bad_range_is_refused() {
        let store = MeshStore::new(1 << 20);
        let id = put(&store, tetra(0.0));
        let MeshIdsResult { mesh_ids } = extract_ranges(&store, &id, &[[0, 1], [1, 4]]).unwrap();
        let first = store.get_indexed(&mesh_ids[0]).unwrap();
        let rest = store.get_indexed(&mesh_ids[1]).unwrap();
        assert_eq!(first.triangles, vec![[0, 1, 2]]);
        assert_eq!(
            first.positions,
            vec![
                tetra(0.0).positions[0],
                tetra(0.0).positions[2],
                tetra(0.0).positions[1]
            ]
        );
        assert_eq!(rest.triangles.len(), 3);
        assert_eq!(rest.positions.len(), 4);

        let err = extract_ranges(&store, &id, &[[2, 5]]).unwrap_err();
        assert!(err.contains("[2, 5)"), "{err}");
    }

    #[test]
    fn a_multi_id_read_names_every_missing_id() {
        let store = MeshStore::new(1 << 20);
        let a = put(&store, tetra(0.0));
        let err = concat(&store, &[a.clone(), "m901".into(), "m902".into()], None).unwrap_err();
        assert_eq!(err, "mesh-store/missing: m901,m902");

        let b = put(&store, tetra(5.0));
        let MeshIdResult { mesh_id } = concat(&store, &[a, b], Some("other")).unwrap();
        assert_eq!(store.get_indexed(&mesh_id).unwrap().triangles.len(), 8);
        assert_eq!(
            store.owner_of(&mesh_id).unwrap(),
            Owner::Frontend("other".into())
        );
    }

    #[test]
    fn a_mirrored_world_transform_winds_back_and_keeps_the_order() {
        let world = WorldTransform {
            center: [1.0, 1.0, 1.0],
            matrix: compose([0.0, 0.0, 5.0], [0.0, 0.0, 0.0, 1.0], [-1.0, 1.0, 1.0]),
            mode: WorldMode::OneRounding,
        };
        let placed = world.apply(&tetra(0.0));
        assert_eq!(placed.triangles[0], [0, 1, 2]);
        assert_eq!(placed.positions[1], Vec3::new(-1.0, -0.5, 4.25));
    }

    fn assembly_json(
        parts: &[(String, &str)],
        primitives: Option<&str>,
        raft: Option<&str>,
    ) -> SliceAssembly {
        let mirrored = compose(
            [3.0, 1.0, 0.5],
            [0.1, 0.2, -0.3, 0.9273618495495703],
            [-1.0, 1.0, 1.0],
        );
        let parts: Vec<serde_json::Value> = parts
            .iter()
            .enumerate()
            .map(|(i, (id, ranges))| {
                serde_json::json!({
                    "meshId": id,
                    "center": if i == 0 { serde_json::json!([0.5, 0.5, 0.5]) } else { serde_json::Value::Null },
                    "matrix": if i == 0 { serde_json::json!(mirrored) } else { serde_json::Value::Null },
                    "ranges": serde_json::from_str::<serde_json::Value>(ranges).unwrap(),
                })
            })
            .collect();
        let json = serde_json::json!({
            "plateOffsetMm": [2.5, -1.0],
            "parts": parts,
            "supportPrimitivesId": primitives,
            "raftMeshId": raft,
        });
        parse_slice_assembly(&json.to_string()).unwrap()
    }

    /// The slice from resident parts, a DFSP buffer and a raft is the mesh the reference
    /// assembler builds, and the buffer and raft are gone afterwards while the parts stay.
    #[test]
    fn a_slice_assembles_the_reference_mesh_and_drops_its_uploads() {
        let store = MeshStore::new(1 << 24);
        let dfsp_bytes =
            include_bytes!("../../rust/dragonfruit-mesh-core/tests/fixtures/primitives.dfsp")
                .to_vec();
        let a = put(&store, tetra(0.0));
        let b = put(&store, tetra(7.0));
        let primitives = store.put(client(), Entry::Buffer(dfsp_bytes.clone()));
        let raft = put(&store, tetra(-4.0));
        let assembly = assembly_json(
            &[
                (
                    a.clone(),
                    r#"[{"start":0,"end":3,"section":"model","tank":1},{"start":3,"end":4,"section":"support","tank":0}]"#,
                ),
                (
                    b.clone(),
                    r#"[{"start":0,"end":4,"section":"model","tank":0}]"#,
                ),
            ],
            Some(&primitives),
            Some(&raft),
        );

        let max_z = slice_max_z(&store, &assembly).unwrap();
        assert!(
            store.get(&primitives).is_ok(),
            "the max z leaves every id in place"
        );
        let (assembled, bytes) = assemble_slice(&store, &assembly, None).unwrap();
        assert!(bytes > dfsp_bytes.len() as u64);
        assert_eq!(store.get(&primitives).unwrap_err().code(), "unknown");
        assert_eq!(store.get(&raft).unwrap_err().code(), "unknown");
        assert!(store.get_indexed(&a).is_ok() && store.get_indexed(&b).is_ok());

        let mut reference = SliceAssembler::new(2.5, -1.0);
        for (part, mesh) in assembly.parts.iter().zip([tetra(0.0), tetra(7.0)]) {
            reference.add_part(&mesh, part.center, part.matrix.as_ref(), &part.ranges);
        }
        let dfsp = dfsp::decode(&dfsp_bytes).unwrap();
        for mesh in dfsp::meshes(&dfsp) {
            reference.add_support_mesh(&mesh);
        }
        reference.add_support_mesh(&tetra(-4.0));
        let reference = reference.finish();
        assert_eq!(
            assembled.model_triangle_count,
            reference.model_triangle_count
        );
        assert_eq!(assembled.triangle_tank_index, reference.triangle_tank_index);
        let bits = |triangles: &[dragonfruit_slicing_engine::geometry::Triangle]| {
            triangles
                .iter()
                .map(|t| format!("{t:?}"))
                .collect::<Vec<_>>()
        };
        let expected = build_triangles(
            bytemuck::cast_slice(&reference.mesh.positions),
            &reference.mesh.triangles,
        );
        assert_eq!(bits(&assembled.triangles), bits(&expected));
        assert_eq!(max_z.to_bits(), reference.max_z.to_bits());
        assert_eq!(assembly.parts[0].ranges[1].section, Section::Support);
    }

    #[test]
    fn a_slice_names_every_missing_input() {
        let store = MeshStore::new(1 << 20);
        let a = put(&store, tetra(0.0));
        let assembly = assembly_json(
            &[
                (a, r#"[{"start":0,"end":4,"section":"model","tank":0}]"#),
                ("m951".into(), "[]"),
            ],
            Some("m952"),
            Some("m953"),
        );
        let err = assemble_slice(&store, &assembly, None).err().unwrap();
        assert_eq!(err, "mesh-store/missing: m951,m953,m952");
    }
}
