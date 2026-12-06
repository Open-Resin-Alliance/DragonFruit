//! Tauri IPC surface for `dragonfruit-mesh-repair`.
//!
//! Commands:
//! - `mesh_analyze_from_path` — parse a mesh file and return the analysis JSON.
//! - `mesh_repair_from_path` — parse + repair, store the repaired mesh for the
//!   caller's client, return the health report JSON with its id as `meshId`.
//! - `mesh_repair_staged` — repair the stored mesh a `mesh_id` names, store the
//!   cleaned mesh, return the report JSON with its id as `meshId`.
//! - `mesh_classify_staged` — classify-only pass over a stored mesh (no repair),
//!   optionally reorders model/support sections and returns a report JSON.
//! - `mesh_shrinkwrap_staged`, `mesh_tet_surface_staged`, `mesh_solid_remesh_staged` — the
//!   three surfacing modes (deliberately separate from `repair`): rebuild the stored mesh a
//!   `mesh_id` names, store the result for the input's owner, return the report JSON with the
//!   result's id as `meshId`.

use std::io::{BufReader, BufWriter, Read, Seek, SeekFrom, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use dragonfruit_mesh_repair::{
    analyze, classify_support_split, hollow_voxel, io, punch_cylinders, repair_auto_with_progress,
    repair_separate_parts,
    shrink_wrap_with_progress, solid_remesh_with_progress, tet_surface_with_progress, HolePunchOptions,
    HollowOptions, IndexedMesh, MeshHealthReport, RepairOptions, ShrinkWrapOptions, SolidRemeshOptions,
    TetWrapOptions,
    Vec3,
};
// The organic cut feature now lives in its own crate.
use dragonfruit_organic_cut::{organic_cut, OrganicCutOptions};
use rayon::prelude::*;
use serde::Deserialize;
use tauri::ipc::Response;
use tauri::Emitter;

use crate::hollow_source::HollowSource;
use crate::mesh_resident::{binary_stl_bounds, read_binary_stl_vertex};
use crate::mesh_store::{self, Owner};
use crate::organic_cut_source::OrganicCutSource;

#[derive(Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct RepairOptionsDto {
    weld_tolerance_mm: Option<f32>,
    fill_holes_max_edges: Option<usize>,
    keep_largest_n_components: Option<usize>,
    repair_orientation: Option<bool>,
    resolve_self_intersections: Option<bool>,
    cut_unsatisfiable_edges: Option<bool>,
    allow_rebuild: Option<bool>,
    #[serde(alias = "assume_support_geometry")]
    assume_support_geometry: Option<bool>,
}

impl From<RepairOptionsDto> for RepairOptions {
    fn from(dto: RepairOptionsDto) -> Self {
        let defaults = RepairOptions::default();
        RepairOptions {
            // Passed through as they arrive, `None` and all: the engine derives a tolerance the
            // caller did not name. The frontend is not better placed to pick these than the crate
            // is — it has no mesh in hand when it builds them.
            weld_tolerance_mm: dto.weld_tolerance_mm,
            fill_holes_max_edges: dto.fill_holes_max_edges,
            keep_largest_n_components: dto
                .keep_largest_n_components
                .or(defaults.keep_largest_n_components),
            repair_orientation: dto
                .repair_orientation
                .unwrap_or(defaults.repair_orientation),
            resolve_self_intersections: dto
                .resolve_self_intersections
                .unwrap_or(defaults.resolve_self_intersections),
            cut_unsatisfiable_edges: dto
                .cut_unsatisfiable_edges
                .unwrap_or(defaults.cut_unsatisfiable_edges),
            allow_rebuild: dto.allow_rebuild.unwrap_or(defaults.allow_rebuild),
            assume_support_geometry: dto
                .assume_support_geometry
                .or(defaults.assume_support_geometry),
        }
    }
}

fn parse_options(options_json: &str) -> Result<RepairOptions, String> {
    if options_json.trim().is_empty() {
        return Ok(RepairOptions::default());
    }
    serde_json::from_str::<RepairOptionsDto>(options_json)
        .map(RepairOptions::from)
        .map_err(|e| format!("invalid repair options JSON: {e}"))
}

fn parse_hollow_options(options_json: &str) -> Result<HollowOptions, String> {
    if options_json.trim().is_empty() {
        return Ok(HollowOptions::default());
    }
    serde_json::from_str::<HollowOptions>(options_json)
        .map_err(|e| format!("invalid hollow options JSON: {e}"))
}

fn parse_shrinkwrap_options(options_json: &str) -> Result<ShrinkWrapOptions, String> {
    if options_json.trim().is_empty() {
        return Ok(ShrinkWrapOptions::default());
    }
    serde_json::from_str::<ShrinkWrapOptions>(options_json)
        .map_err(|e| format!("invalid shrinkwrap options JSON: {e}"))
}

fn parse_solid_remesh_options(options_json: &str) -> Result<SolidRemeshOptions, String> {
    if options_json.trim().is_empty() {
        return Ok(SolidRemeshOptions::default());
    }
    serde_json::from_str::<SolidRemeshOptions>(options_json)
        .map_err(|e| format!("invalid shrink-wrap options JSON: {e}"))
}

fn parse_tet_wrap_options(options_json: &str) -> Result<TetWrapOptions, String> {
    if options_json.trim().is_empty() {
        return Ok(TetWrapOptions::default());
    }
    serde_json::from_str::<TetWrapOptions>(options_json)
        .map_err(|e| format!("invalid tet surface options JSON: {e}"))
}

fn parse_hole_punch_options(options_json: &str) -> Result<HolePunchOptions, String> {
    if options_json.trim().is_empty() {
        return Ok(HolePunchOptions::default());
    }
    serde_json::from_str::<HolePunchOptions>(options_json)
        .map_err(|e| format!("invalid hole punch options JSON: {e}"))
}

fn parse_organic_cut_options(options_json: &str) -> OrganicCutOptions {
    if options_json.trim().is_empty() {
        return OrganicCutOptions::default();
    }

    serde_json::from_str::<OrganicCutOptions>(options_json).unwrap_or_default()
}

#[derive(Deserialize)]
struct GeodesicWaypointDto {
    position: [f32; 3],
}

fn default_smoothing_half() -> f32 {
    0.5
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GeodesicRequestDto {
    #[serde(default)]
    points: Vec<GeodesicWaypointDto>,
    #[serde(default)]
    close: bool,
    /// Seam smoothing 0..1 (line corner-rounding). Default 0.5.
    #[serde(default = "default_smoothing_half")]
    smoothing: f32,
    /// Membrane smoothing 0..1 (cutter-surface relaxation). Default 0.5.
    #[serde(default = "default_smoothing_half")]
    membrane_smoothing: f32,
    /// Cut resolution multiplier (1..4). Default 1.0. Lets the preview reflect
    /// the cut density live.
    #[serde(default = "default_density_one")]
    density: f32,
    /// Extra clearance in mm for the mortise-and-tenon joint, on top of the tenon's
    /// own tolerance. Zero — the default — means the halves meet exactly. Previewed
    /// with the same number the cut spends, or the preview lies about the fit. Was
    /// `thicknessMm` when the cut was a wafer whose thickness was structural.
    #[serde(default, alias = "thicknessMm")]
    joint_clearance_mm: f32,
    /// When true, the preview also builds the registration tenon (tenon + mortise) the
    /// cut would place, so the user sees it before cutting. Default off.
    #[serde(default)]
    generate_tenon: bool,
    /// Tenon base width in mm (model units are mm). Default 2.
    #[serde(default = "default_tenon_width")]
    tenon_width_mm: f32,
    /// Tenon depth in mm — how far the tenon pokes in. Default 2.5.
    #[serde(default = "default_tenon_depth")]
    tenon_depth_mm: f32,
    /// Requested tenon shape: "frustum" (default) or "dome". Default "frustum".
    #[serde(default = "default_tenon_shape")]
    tenon_shape: String,
    /// Edge fillet radius in mm (rounds the frustum corners + tip). Default 0.
    #[serde(default)]
    tenon_fillet_mm: f32,
    /// Tenon/mortise fit tolerance in mm — how much larger the mortise is carved on
    /// every face. 0 = press fit. Default 0.1 (slide fit).
    #[serde(default = "default_tenon_tolerance")]
    tenon_tolerance_mm: f32,
    /// Where the tenon sits on the cut face: the model-local point the user put the
    /// crosshair on. Absent = the natural middle of the cut.
    #[serde(default)]
    tenon_anchor: Option<[f32; 3]>,
    /// Flat-cut only: the plane the tenon is framed on, as `dot(normal, p) == offset`
    /// in model-local space — the exact plane the frontend previewed. Absent for a
    /// contour preview, which frames the tenon on the membrane instead.
    #[serde(default)]
    plane_normal: [f32; 3],
    #[serde(default)]
    plane_offset: f32,
    /// Flip which half gets the tenon vs the mortise (preview reflects the direction).
    #[serde(default)]
    tenon_swap_sides: bool,
    /// Tenon tilt (radians) — polar lean off the cut normal. Base stays glued; the
    /// body shears to lean. Default 0.
    #[serde(default)]
    tenon_tilt_rad: f32,
    /// Tenon roll (radians) — spin about the tenon's own axis. Default 0.
    #[serde(default)]
    tenon_roll_rad: f32,
}

fn default_density_one() -> f32 {
    1.0
}

fn default_tenon_width() -> f32 {
    2.0
}

fn default_tenon_depth() -> f32 {
    2.5
}

fn default_tenon_shape() -> String {
    "frustum".to_string()
}

fn default_tenon_tolerance() -> f32 {
    0.1
}

impl Default for GeodesicRequestDto {
    fn default() -> Self {
        Self {
            points: Vec::new(),
            close: false,
            smoothing: 0.5,
            membrane_smoothing: 0.5,
            density: 1.0,
            joint_clearance_mm: 0.0,
            generate_tenon: false,
            tenon_width_mm: 2.0,
            tenon_depth_mm: 2.5,
            tenon_shape: "frustum".to_string(),
            tenon_fillet_mm: 0.0,
            tenon_tolerance_mm: 0.1,
            tenon_anchor: None,
            plane_normal: [0.0; 3],
            plane_offset: 0.0,
            tenon_swap_sides: false,
            tenon_tilt_rad: 0.0,
            tenon_roll_rad: 0.0,
        }
    }
}

fn parse_geodesic_request(json: &str) -> GeodesicRequestDto {
    if json.trim().is_empty() {
        return GeodesicRequestDto::default();
    }
    serde_json::from_str::<GeodesicRequestDto>(json).unwrap_or_default()
}

#[tauri::command]
pub async fn mesh_analyze_from_path(file_path: String) -> Result<String, String> {
    let path = PathBuf::from(file_path);
    if !path.exists() {
        return Err(format!(
            "mesh_analyze_from_path: not found: {}",
            path.display()
        ));
    }
    let mesh = tauri::async_runtime::spawn_blocking(move || {
        io::load_mesh_from_path(&path).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("analyze task panicked: {e}"))??;
    let analysis = analyze(&mesh);
    serde_json::to_string(&analysis).map_err(|e| format!("serialize analysis: {e}"))
}

/// The sink a repair runs with: it announces each stage to the frontend, and says no when
/// this run has been asked to stop.
fn progress_sink(
    event: &'static str,
    token: Option<String>,
    cancel: Option<Arc<AtomicBool>>,
    app: crate::DragonFruitAppHandle,
) -> impl FnMut(&str, usize) -> bool + Send + 'static {
    move |name: &str, index: usize| {
        if let Some(token) = token.as_deref() {
            let _ = app.emit(
                event,
                serde_json::json!({ "token": token, "name": name, "index": index }),
            );
        }
        cancel
            .as_ref()
            .map(|flag| !flag.load(Ordering::SeqCst))
            .unwrap_or(true)
    }
}

#[tauri::command]
pub async fn mesh_repair_from_path(
    file_path: String,
    options_json: String,
    progress_token: Option<String>,
    client_id: String,
    app: crate::DragonFruitAppHandle,
) -> Result<String, String> {
    let owner = Owner::client(&client_id, "mesh_repair_from_path")?;
    let path = PathBuf::from(&file_path);
    if !path.exists() {
        return Err(format!(
            "mesh_repair_from_path: not found: {}",
            path.display()
        ));
    }
    let options = parse_options(&options_json)?;
    let source_path = file_path.clone();
    let cancel = crate::cancel_tokens::register(progress_token.as_deref());
    let token = progress_token.clone();
    let (mesh, mut report, load_ms) = tauri::async_runtime::spawn_blocking(move || {
        let started = std::time::Instant::now();
        let mesh = io::load_mesh_from_path(&path).map_err(|e| e.to_string())?;
        let load_ms = started.elapsed().as_secs_f64() * 1000.0;
        let mut sink = progress_sink("mesh-repair-progress", token, cancel, app);
        let outcome = repair_auto_with_progress(mesh, &options, Some(&mut sink));
        Ok::<_, String>((outcome.mesh, outcome.report, load_ms))
    })
    .await
    .map_err(|e| format!("repair task panicked: {e}"))??;
    crate::cancel_tokens::release(progress_token.as_deref());
    report.source_path = Some(source_path);
    log_repair_report("mesh_repair_from_path", &report, Some(load_ms));
    let result_id = deliver_result(mesh, &owner);
    report_json(&report, result_id)
}

/// Writes a finished repair to the log: the total, the triangle counts and each
/// step with its time. The report carries all of it for the UI already, but a
/// tester's log is what reaches us, and without these lines a five-minute repair
/// shows up as a gap between two unrelated entries.
fn log_repair_report(command: &str, report: &MeshHealthReport, load_ms: Option<f64>) {
    let load = load_ms
        .map(|ms| format!(", file read in {ms:.0}ms"))
        .unwrap_or_default();
    log::info!(
        "[{command}] repaired in {:.0}ms{load}: {} -> {} triangles, fully_repaired={} cancelled={}",
        report.total_ms,
        report.pre.triangle_count,
        report.post.triangle_count,
        report.fully_repaired,
        report.cancelled,
    );
    for step in &report.steps {
        log::info!(
            "[{command}]   step {} in {:.1}ms (changed {})",
            step.name,
            step.elapsed_ms,
            step.changed
        );
    }
}

/// Repairs a plate part by part: the shells that meet stay together as one object, each object is
/// repaired on its own, and the result is stored as one mesh with a per-object verdict.
///
/// A plate is not one model — the reported one is 25 objects over 118 components — and repairing it
/// whole returns one verdict for all of them, which tells a user nothing they can act on. This is
/// the same flow the `parts` CLI command runs; the difference is that the app hands the joined
/// result back through the native mesh store instead of writing files.
#[tauri::command]
pub async fn mesh_repair_parts_from_path(
    file_path: String,
    options_json: String,
    progress_token: Option<String>,
    client_id: String,
    app: crate::DragonFruitAppHandle,
) -> Result<String, String> {
    let owner = Owner::client(&client_id, "mesh_repair_parts_from_path")?;
    let path = PathBuf::from(&file_path);
    if !path.exists() {
        return Err(format!(
            "mesh_repair_parts_from_path: not found: {}",
            path.display()
        ));
    }
    let options = parse_options(&options_json)?;
    let source_path = file_path.clone();
    let cancel = crate::cancel_tokens::register(progress_token.as_deref());
    let token = progress_token.clone();
    let parts = tauri::async_runtime::spawn_blocking(move || {
        let mesh = io::load_mesh_from_path(&path).map_err(|e| e.to_string())?;
        let mut announced = 0usize;
        let mut sink = |index: usize, name: &str| {
            announced = index;
            if let Some(token) = token.as_deref() {
                let _ = app.emit(
                    "mesh-repair-progress",
                    serde_json::json!({ "token": token, "name": name, "index": index }),
                );
            }
        };
        let parts =
            repair_separate_parts(&mesh, &options, Some(&mut sink)).ok_or_else(|| {
                "mesh_repair_parts_from_path: the mesh is one object, or its shells meet each other"
                    .to_string()
            })?;
        let _ = announced;
        Ok::<_, String>(parts)
    })
    .await
    .map_err(|e| format!("repair parts task panicked: {e}"))??;
    let cancelled = cancel
        .as_ref()
        .map(|flag| flag.load(Ordering::SeqCst))
        .unwrap_or(false);
    crate::cancel_tokens::release(progress_token.as_deref());
    let mesh = parts.combined_mesh();
    let mut report = parts.report(Some(source_path));
    report.cancelled = cancelled;
    log_repair_report("mesh_repair_parts_from_path", &report, None);
    let result_id = deliver_result(mesh, &owner);
    report_json(&report, result_id)
}

/// Asks the repair carrying this token to stop at its next stage boundary.
///
/// Returns whether a repair was actually carrying that token: a cancel that arrives
/// after the repair finished is not an error, it is a no-op.
#[tauri::command]
pub async fn mesh_repair_cancel(progress_token: String) -> Result<bool, String> {
    crate::cancel_tokens::cancel(&progress_token)
}

#[tauri::command]
pub async fn mesh_repair_staged(
    options_json: String,
    progress_token: Option<String>,
    mesh_id: String,
    client_id: Option<String>,
    app: crate::DragonFruitAppHandle,
) -> Result<String, String> {
    let options = parse_options(&options_json)?;
    let owner = mesh_store::global().result_owner(&mesh_id, client_id.as_deref())?;
    let input = mesh_store::global().get_indexed(&mesh_id)?;

    let cancel = crate::cancel_tokens::register(progress_token.as_deref());
    let token = progress_token.clone();

    let (mesh, report) = tauri::async_runtime::spawn_blocking(move || {
        let mesh = (*input).clone();
        drop(input);
        let mut sink = progress_sink("mesh-repair-progress", token, cancel, app);
        let outcome = repair_auto_with_progress(mesh, &options, Some(&mut sink));
        Ok::<_, String>((outcome.mesh, outcome.report))
    })
    .await
    .map_err(|e| format!("repair task panicked: {e}"))??;
    crate::cancel_tokens::release(progress_token.as_deref());
    log_repair_report("mesh_repair_staged", &report, None);

    let result_id = deliver_result(mesh, &owner);
    report_json(&report, result_id)
}

/// Runs a lightweight model/support section classifier over the stored mesh `mesh_id` names,
/// without executing the heavy repair pipeline.
#[tauri::command]
pub async fn mesh_classify_staged(
    options_json: Option<String>,
    mesh_id: String,
    client_id: Option<String>,
) -> Result<String, String> {
    let options = parse_options(&options_json.unwrap_or_default())?;
    let owner = mesh_store::global().result_owner(&mesh_id, client_id.as_deref())?;
    let input = mesh_store::global().get_indexed(&mesh_id)?;
    let (mesh, report) = tauri::async_runtime::spawn_blocking(move || {
        let mesh = (*input).clone();
        drop(input);
        let outcome = classify_support_split(mesh, &options);
        Ok::<_, String>((outcome.mesh, outcome.report))
    })
    .await
    .map_err(|e| format!("classify task panicked: {e}"))??;

    let result_id = deliver_result(mesh, &owner);
    report_json(&report, result_id)
}

/// Analyses the stored mesh `mesh_id` names without modifying it. Used by the frontend to
/// inspect mesh health before committing to a repair.
#[tauri::command]
pub async fn mesh_analyze_staged(mesh_id: String) -> Result<String, String> {
    let input = mesh_store::global().get_indexed(&mesh_id)?;
    let analysis = tauri::async_runtime::spawn_blocking(move || {
        Ok::<_, String>(analyze(&input))
    })
    .await
    .map_err(|e| format!("analyze task panicked: {e}"))??;
    serde_json::to_string(&analysis).map_err(|e| format!("serialize analysis: {e}"))
}

/// Hollows a stored mesh once, with no session: the output path, where nothing is previewed.
/// The input stays in the store.
///
/// Returns the report JSON with the result's id as `meshId` and, when the mode leaves an
/// interior surface, that surface's id as `cavityId`. Both belong to the input's owner.
#[tauri::command]
pub async fn mesh_hollow_staged(options_json: String, mesh_id: String) -> Result<String, String> {
    let options = parse_hollow_options(&options_json)?;
    let store = mesh_store::global();
    let input = store.get_indexed(&mesh_id)?;
    let owner = store.owner_of(&mesh_id)?;
    let (outputs, report) = tauri::async_runtime::spawn_blocking(move || {
        let mesh = (*input).clone();
        drop(input);
        let outcome = hollow_voxel(mesh, &options);
        Ok::<_, String>((
            HollowOutputs::mesh_and_cavity(outcome.mesh, outcome.cavity_mesh),
            outcome.report,
        ))
    })
    .await
    .map_err(|e| format!("hollow task panicked: {e}"))??;
    report_json_with_ids(&report, outputs.store(&owner))
}

/// Runs one surfacing pass on the stored mesh `mesh_id` names and stores its result for the
/// input's owner. Returns the report JSON with the result's id as `meshId`.
///
/// The input stays in the store: the caller put it there and drops it. `what` names the pass in
/// the error a panic turns into.
async fn surface_stored<R, F>(mesh_id: &str, what: &str, pass: F) -> Result<String, String>
where
    R: serde::Serialize + Send + 'static,
    F: FnOnce(&IndexedMesh) -> (IndexedMesh, R) + Send + 'static,
{
    let store = mesh_store::global();
    let input = store.get_indexed(mesh_id)?;
    let owner = store.owner_of(mesh_id)?;
    let (mesh, report) = tauri::async_runtime::spawn_blocking(move || {
        Ok::<_, String>(pass(&*input))
    })
    .await
    .map_err(|e| format!("{what} task panicked: {e}"))??;
    let result_id = deliver_result(mesh, &owner);
    report_json(&report, result_id)
}

/// Resamples a stored mesh with the shrinkwrap resampler.
///
/// Deliberately separate from `mesh_repair_staged`: shrinkwrap rebuilds the
/// surface from a signed distance field, so the result has no relation to the
/// input beyond its shape — every vertex is new. It exists for meshes whose
/// topology cannot be repaired, where `repair` has to refuse rather than damage
/// the object. Returns the report JSON (input/output triangles, voxel size,
/// elapsed ms) with the resampled mesh's id as `meshId`, owned by the input's owner.
#[tauri::command]
pub async fn mesh_shrinkwrap_staged(
    options_json: String,
    mesh_id: String,
    progress_token: Option<String>,
    app: crate::DragonFruitAppHandle,
) -> Result<String, String> {
    let options = parse_shrinkwrap_options(&options_json)?;
    let cancel = crate::cancel_tokens::register(progress_token.as_deref());
    let token = progress_token.clone();
    let result = surface_stored(&mesh_id, "shrinkwrap", move |mesh| {
        let mut sink = progress_sink("mesh-shrinkwrap-progress", token, cancel, app);
        let outcome = shrink_wrap_with_progress(mesh, &options, Some(&mut sink));
        (outcome.mesh, outcome.report)
    })
    .await;
    crate::cancel_tokens::release(progress_token.as_deref());
    result
}

/// Resamples a stored mesh by tetrahedralising its points and keeping the inside/outside
/// boundary — the second surfacing mode, beside [`mesh_shrinkwrap_staged`].
///
/// Where shrinkwrap resamples onto a uniform lattice, this decomposition follows the model's own
/// points, so it preserves detail a lattice would lose, and the boundary between two labels is
/// closed by construction, so it emits no debris where the band isosurface does. Like shrinkwrap it
/// rebuilds the surface rather than editing it, so it is deliberately separate from
/// `mesh_repair_staged`. Returns the report JSON (input/output triangles, decomposition size,
/// per-phase elapsed ms) with the resampled mesh's id as `meshId`.
#[tauri::command]
pub async fn mesh_tet_surface_staged(
    options_json: String,
    mesh_id: String,
    progress_token: Option<String>,
    app: crate::DragonFruitAppHandle,
) -> Result<String, String> {
    let options = parse_tet_wrap_options(&options_json)?;
    let cancel = crate::cancel_tokens::register(progress_token.as_deref());
    let token = progress_token.clone();
    let result = surface_stored(&mesh_id, "tet surface", move |mesh| {
        let mut sink = progress_sink("mesh-tet-surface-progress", token, cancel, app);
        let outcome = tet_surface_with_progress(mesh, &options, Some(&mut sink));
        (outcome.mesh, outcome.report)
    })
    .await;
    crate::cancel_tokens::release(progress_token.as_deref());
    result
}

/// Rebuilds a stored mesh's surface by resolving it into a solid — the third surfacing mode,
/// beside [`mesh_shrinkwrap_staged`] and [`mesh_tet_surface_staged`].
///
/// This is the mode the reference implementation's shrinkwrap uses: close what is open, boolean the
/// mesh with itself so the result is resolved and retriangulated, then drop scrap shells. It moves
/// the surface, where the tetrahedral mode conforms to it and hands it back. On a clean closed solid
/// it is a no-op, so it is for a mesh that is not one solid. Returns the report JSON with the
/// rebuilt mesh's id as `meshId`.
#[tauri::command]
pub async fn mesh_solid_remesh_staged(
    options_json: String,
    mesh_id: String,
    progress_token: Option<String>,
    app: crate::DragonFruitAppHandle,
) -> Result<String, String> {
    let options = parse_solid_remesh_options(&options_json)?;
    let cancel = crate::cancel_tokens::register(progress_token.as_deref());
    let token = progress_token.clone();
    let result = surface_stored(&mesh_id, "shrink-wrap", move |mesh| {
        let mut sink = progress_sink("mesh-solid-remesh-progress", token, cancel, app);
        let outcome = solid_remesh_with_progress(mesh, &options, Some(&mut sink));
        (outcome.mesh, outcome.report)
    })
    .await;
    crate::cancel_tokens::release(progress_token.as_deref());
    result
}

/// Opens a hollowing session on a stored mesh and returns the session's id.
///
/// The session parses the mesh once and keeps the voxel grid it builds, so repeated previews
/// while the user changes the shell or infill only rebuild the grid when the resolution or the
/// rotation changes. It shares the stored mesh: the entry it was opened from can be dropped
/// right away. The session belongs to the mesh's owner; drop it with `mesh_store_drop`.
#[tauri::command]
pub async fn mesh_hollow_session_open(mesh_id: String) -> Result<String, String> {
    let store = mesh_store::global();
    let source = HollowSource::new(store.get_indexed(&mesh_id)?);
    let owner = store.owner_of(&mesh_id)?;
    Ok(store.put(
        owner,
        mesh_store::Entry::Session(mesh_store::Session::Hollow(Arc::new(source))),
    ))
}

/// Runs a hollow preview on a session.
///
/// Returns the report JSON with an id per output, all owned by the session's owner and each the
/// caller's to read or drop: `meshId` (the hollowed shell), `cavityId` and `infillId` when the
/// mode produces them, and four buffers, `removedVoxelCentersId` and `blockedVoxelCentersId`
/// (`f32`, three per voxel) and `removedVoxelIndicesId` and `blockedVoxelIndicesId` (`u32`).
#[tauri::command]
pub async fn mesh_hollow_session_preview(
    session_id: String,
    options_json: String,
) -> Result<String, String> {
    let options = parse_hollow_options(&options_json)?;
    let store = mesh_store::global();
    let source = store.hollow_source(&session_id)?;
    let owner = store.owner_of(&session_id)?;
    let (outputs, report) = tauri::async_runtime::spawn_blocking(move || {
        let session = source.session_for(options.voxel_resolution, options.rotation_quat);
        let outcome = session.run(&options);
        let mut outputs = HollowOutputs::mesh_and_cavity(outcome.mesh, outcome.cavity_mesh);
        outputs.infill = outcome.preview_infill_mesh;
        outputs.voxels = Some(HollowVoxelBuffers {
            removed_centers: bytemuck::cast_slice::<f32, u8>(&outcome.removed_voxel_centers)
                .to_vec(),
            removed_indices: bytemuck::cast_slice::<u32, u8>(&outcome.removed_voxel_indices)
                .to_vec(),
            blocked_centers: bytemuck::cast_slice::<f32, u8>(&outcome.blocked_voxel_centers)
                .to_vec(),
            blocked_indices: bytemuck::cast_slice::<u32, u8>(&outcome.blocked_voxel_indices)
                .to_vec(),
        });
        Ok::<_, String>((outputs, outcome.report))
    })
    .await
    .map_err(|e| format!("hollow preview task panicked: {e}"))??;
    report_json_with_ids(&report, outputs.store(&owner))
}

/// Runs the hollow a session previews for real, at full detail. Returns the report JSON with
/// `meshId` and, when there is one, `cavityId`, as `mesh_hollow_staged` does.
#[tauri::command]
pub async fn mesh_hollow_session_apply(
    session_id: String,
    options_json: String,
) -> Result<String, String> {
    let options = parse_hollow_options(&options_json)?;
    let store = mesh_store::global();
    let source = store.hollow_source(&session_id)?;
    let owner = store.owner_of(&session_id)?;
    let (outputs, report) = tauri::async_runtime::spawn_blocking(move || {
        let session = source.session_for(options.voxel_resolution, options.rotation_quat);
        let outcome = session.run(&options);
        Ok::<_, String>((
            HollowOutputs::mesh_and_cavity(outcome.mesh, outcome.cavity_mesh),
            outcome.report,
        ))
    })
    .await
    .map_err(|e| format!("hollow apply task panicked: {e}"))??;
    report_json_with_ids(&report, outputs.store(&owner))
}

/// The outputs of one hollow run, before they go into the store.
struct HollowOutputs {
    mesh: IndexedMesh,
    cavity: Option<IndexedMesh>,
    infill: Option<IndexedMesh>,
    voxels: Option<HollowVoxelBuffers>,
}

/// The voxel sets a preview draws and the lasso picks from.
struct HollowVoxelBuffers {
    removed_centers: Vec<u8>,
    removed_indices: Vec<u8>,
    blocked_centers: Vec<u8>,
    blocked_indices: Vec<u8>,
}

impl HollowOutputs {
    fn mesh_and_cavity(mesh: IndexedMesh, cavity: Option<IndexedMesh>) -> Self {
        Self {
            mesh,
            cavity,
            infill: None,
            voxels: None,
        }
    }

    /// Puts each output into the store for `owner`, and returns the id of each under the name
    /// the report gives it.
    fn store(self, owner: &mesh_store::Owner) -> Vec<(&'static str, String)> {
        use mesh_store::Entry::Buffer;
        let store = mesh_store::global();
        let put = |entry| store.put(owner.clone(), entry);
        let indexed = |mesh| mesh_store::Entry::Indexed(Arc::new(mesh));
        let mut ids = vec![("meshId", put(indexed(self.mesh)))];
        if let Some(cavity) = self.cavity {
            ids.push(("cavityId", put(indexed(cavity))));
        }
        if let Some(infill) = self.infill {
            ids.push(("infillId", put(indexed(infill))));
        }
        if let Some(voxels) = self.voxels {
            ids.push(("removedVoxelCentersId", put(Buffer(voxels.removed_centers))));
            ids.push(("removedVoxelIndicesId", put(Buffer(voxels.removed_indices))));
            ids.push(("blockedVoxelCentersId", put(Buffer(voxels.blocked_centers))));
            ids.push(("blockedVoxelIndicesId", put(Buffer(voxels.blocked_indices))));
        }
        ids
    }
}

/// Request payload for `mesh_hollow_session_select_removed_voxels`.
/// All fields are in the same spaces the frontend lasso resolver used before
/// the projection moved to Rust: `polygon` in container pixels, `view_proj` a
/// column-major `projectionMatrix * matrixWorldInverse`, and the model
/// transform (`geometry_center`/`scale`/`rotation_quat`/`position`) matching
/// `resolveBlockedHollowVoxelMarqueeSelection`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SelectRemovedVoxelsRequest {
    polygon: Vec<[f32; 2]>,
    view_proj: [f32; 16],
    rect_width: f32,
    rect_height: f32,
    geometry_center: [f32; 3],
    scale: [f32; 3],
    rotation_quat: [f32; 4],
    position: [f32; 3],
    options: HollowOptions,
}

/// Selects the full through-depth set of removed (cavity) voxels whose
/// projected screen point falls inside the lasso polygon, on the session's voxel
/// grid for the request's options, so the result is immune to the boundary
/// filter and viewport cap that narrow the rendered/exported voxel subset.
/// Returns the grid indices as raw little-endian `u32` bytes.
#[tauri::command]
pub async fn mesh_hollow_session_select_removed_voxels(
    session_id: String,
    request_json: String,
) -> Result<Response, String> {
    let request: SelectRemovedVoxelsRequest = serde_json::from_str(&request_json)
        .map_err(|e| format!("invalid select-removed-voxels request JSON: {e}"))?;
    let source = mesh_store::global().hollow_source(&session_id)?;

    let indices = tauri::async_runtime::spawn_blocking(move || {
        let session = source.session_for(
            request.options.voxel_resolution,
            request.options.rotation_quat,
        );
        let selected = session.select_removed_voxels_in_polygon(
            &request.options,
            &request.polygon,
            &request.view_proj,
            request.rect_width,
            request.rect_height,
            Vec3::new(
                request.geometry_center[0],
                request.geometry_center[1],
                request.geometry_center[2],
            ),
            Vec3::new(request.scale[0], request.scale[1], request.scale[2]),
            request.rotation_quat,
            Vec3::new(
                request.position[0],
                request.position[1],
                request.position[2],
            ),
        );
        Ok::<Vec<u32>, String>(selected)
    })
    .await
    .map_err(|e| format!("hollow select task panicked: {e}"))??;

    let bytes = bytemuck::cast_slice::<u32, u8>(&indices).to_vec();
    Ok(Response::new(bytes))
}

/// Punches cylindrical holes through a stored mesh, and returns the report with the result's id
/// as `meshId`, owned by whoever owns the input.
///
/// The input stays in the store and is punched from a copy: the preview re-punches it.
#[tauri::command]
pub async fn mesh_punch_staged(options_json: String, mesh_id: String) -> Result<String, String> {
    let options = parse_hole_punch_options(&options_json)?;
    let store = mesh_store::global();
    let input = store.get_indexed(&mesh_id)?;
    let owner = store.owner_of(&mesh_id)?;
    let (result, report) = tauri::async_runtime::spawn_blocking(move || {
        let outcome = punch_cylinders((*input).clone(), &options);
        Ok::<_, String>((outcome.mesh, outcome.report))
    })
    .await
    .map_err(|e| format!("punch task panicked: {e}"))??;
    let result_id = deliver_result(result, &owner);
    report_json(&report, result_id)
}

// --- organic cut ---------------------------------------------------------

/// Writes the EXACT inputs of an organic cut to disk when `DF_CUT_DUMP` names a
/// directory: the session's mesh as DFIM (`cut-<n>.dfim`) and the
/// options JSON (`cut-<n>.json`), numbered so a session keeps every attempt. The
/// pair is a complete replay of the cut, since the cut runs on that mesh —
/// feed it to the `cut_replay` binary in `dragonfruit-organic-cut` to reproduce a
/// bad cut outside the app. Off unless the variable is set; a write failure only
/// warns (never breaks the cut).
fn dump_organic_cut_inputs(mesh: &IndexedMesh, options_json: &str) {
    let Some(dir) = std::env::var_os("DF_CUT_DUMP") else {
        return;
    };
    let bytes = dragonfruit_mesh_core::dfim::encode(mesh);
    let dir = PathBuf::from(dir);
    if let Err(e) = std::fs::create_dir_all(&dir) {
        eprintln!("[cut] dump dir {}: {e}", dir.display());
        return;
    }
    let n = (0u32..)
        .find(|n| !dir.join(format!("cut-{n}.dfim")).exists())
        .unwrap_or(0);
    if let Err(e) = std::fs::write(dir.join(format!("cut-{n}.dfim")), &bytes)
        .and_then(|()| std::fs::write(dir.join(format!("cut-{n}.json")), options_json))
    {
        eprintln!("[cut] dump cut-{n}: {e}");
        return;
    }
    eprintln!(
        "\n--- cut-{n} ---\n[cut] dumped inputs to {}/cut-{n}.{{dfim,json}} ({} bytes of mesh)",
        dir.display(),
        bytes.len()
    );
}

/// Opens an organic cut session on a stored mesh at the model's `scale` (per axis), so the cut
/// works in printed millimetres, and returns the session's id, owned by the mesh's owner. Every
/// mesh and seam the session returns is back at the model's own scale; what the frontend sends
/// it stays in the scaled space. At scale 1 the session shares the stored mesh, so its entry can
/// be dropped as soon as this returns. The geodesic solver is built on the first seam and kept.
#[tauri::command]
pub async fn mesh_organic_cut_session_open(
    mesh_id: String,
    scale: [f64; 3],
) -> Result<String, String> {
    let store = mesh_store::global();
    let mesh = store.get_indexed(&mesh_id)?;
    let owner = store.owner_of(&mesh_id)?;
    let source = tauri::async_runtime::spawn_blocking(move || OrganicCutSource::new(mesh, scale))
        .await
        .map_err(|e| format!("organic cut open task panicked: {e}"))?;
    Ok(store.put(
        owner,
        mesh_store::Entry::Session(mesh_store::Session::OrganicCut(Arc::new(source))),
    ))
}

/// Cuts a session's mesh. The session is left as it was, so the next cut starts from the same
/// mesh.
///
/// Returns the report JSON with `partIds`: one stored mesh per part, largest first, owned by the
/// session's owner and each the caller's to read or drop. A multi-loop cut can free more than two
/// parts; a cut that refused (`engine: "noop"`) has none.
#[tauri::command]
pub async fn mesh_organic_cut_session_apply(
    session_id: String,
    options_json: String,
) -> Result<String, String> {
    let options = parse_organic_cut_options(&options_json);
    let store = mesh_store::global();
    let source = store.organic_cut_source(&session_id)?;
    let owner = store.owner_of(&session_id)?;
    let (parts, report) = tauri::async_runtime::spawn_blocking(move || {
        dump_organic_cut_inputs(source.mesh(), &options_json);
        let outcome = organic_cut(source.mesh().clone(), &options);
        let parts: Vec<IndexedMesh> = outcome
            .parts
            .into_iter()
            .map(|part| source.unscaled_mesh(part))
            .collect();
        (parts, outcome.report)
    })
    .await
    .map_err(|e| format!("organic cut task panicked: {e}"))?;

    let part_ids: Vec<String> = parts
        .into_iter()
        .map(|part| store.put(owner.clone(), mesh_store::Entry::Indexed(Arc::new(part))))
        .collect();
    let mut value = serde_json::to_value(&report).map_err(|e| format!("serialize report: {e}"))?;
    if let Some(object) = value.as_object_mut() {
        object.insert("partIds".into(), serde_json::json!(part_ids));
    }
    serde_json::to_string(&value).map_err(|e| format!("serialize report: {e}"))
}

/// Computes a surface-following loop through the given waypoints on a session's mesh, and
/// returns the polyline's raw LE f32 bytes (three per point) as the response body. This is the
/// hot path while a waypoint is dragged: one IPC hop per frame, against the solver the session
/// keeps. Returns an empty body for fewer than two points.
///
/// The request is `{ points: [{position:[x,y,z]}...], close, smoothing }` in the space the
/// session's mesh was stored in.
#[tauri::command]
pub async fn mesh_organic_cut_session_geodesic_loop(
    session_id: String,
    request_json: String,
) -> Result<Response, String> {
    let req = parse_geodesic_request(&request_json);
    let source = mesh_store::global().organic_cut_source(&session_id)?;
    if req.points.len() < 2 {
        return Ok(Response::new(Vec::new()));
    }
    let waypoints: Vec<Vec3> = req
        .points
        .iter()
        .map(|p| Vec3::new(p.position[0], p.position[1], p.position[2]))
        .collect();
    let (close, smoothing) = (req.close, req.smoothing);

    let bytes = tauri::async_runtime::spawn_blocking(move || {
        let loop_pts = source
            .solver()
            .surface_loop_smoothed(&waypoints, close, smoothing)
            .ok_or_else(|| "geodesic loop could not be computed".to_string())?;
        let flat: Vec<f32> = loop_pts
            .iter()
            .flat_map(|&v| {
                let p = source.unscaled_point(v);
                [p.x, p.y, p.z]
            })
            .collect();
        Ok::<_, String>(bytemuck::cast_slice::<f32, u8>(&flat).to_vec())
    })
    .await
    .map_err(|e| format!("geodesic task panicked: {e}"))??;
    Ok(Response::new(bytes))
}

/// Builds the contour cut's cutter for the given loop on a session's mesh, and, when asked, the
/// registration tenon the cut would place. Uses the loop the cut would (the dense geodesic the
/// frontend passes), so what is drawn IS the cutter.
///
/// Returns the preview report JSON (see [`tenon_preview_report`]) with `membraneId` (the cutter,
/// an indexed mesh) and, when a tenon was built, `tenonId` (tenon followed by mortise). Each is
/// stored under the session's owner, only when it has triangles, and is the caller's to read or
/// drop. Fewer than three points build nothing and return no ids.
#[tauri::command]
pub async fn mesh_organic_cut_session_membrane_preview(
    session_id: String,
    request_json: String,
) -> Result<String, String> {
    let req = parse_geodesic_request(&request_json);
    let store = mesh_store::global();
    let source = store.organic_cut_source(&session_id)?;
    let owner = store.owner_of(&session_id)?;
    if req.points.len() < 3 {
        return report_json_with_ids(&tenon_preview_report(0, None), Vec::new());
    }

    let loop_pts: Vec<Vec3> = req
        .points
        .iter()
        .map(|p| Vec3::new(p.position[0], p.position[1], p.position[2]))
        .collect();
    let membrane_smoothing = req.membrane_smoothing;
    let density = req.density;
    // The cutter preview draws the wafer, whose thickness is no longer a setting —
    // it is sub-resolution either way, and the surface cut it now stands behind has
    // no thickness at all.
    let thickness_mm = dragonfruit_organic_cut::membrane::DEFAULT_CUTTER_THICKNESS_MM;
    let joint_clearance_mm = req.joint_clearance_mm.max(0.0);
    let generate_tenon = req.generate_tenon;
    let tenon_shape = dragonfruit_organic_cut::TenonShape::from_str_or_default(&req.tenon_shape);
    let tenon_at: dragonfruit_organic_cut::TenonAnchor =
        req.tenon_anchor.map(|p| Vec3::new(p[0], p[1], p[2]));
    let tenon_tilt =
        dragonfruit_organic_cut::TenonTilt::new(req.tenon_tilt_rad, req.tenon_roll_rad);
    let (tenon_width_mm, tenon_depth_mm, tenon_fillet_mm, tenon_tolerance_mm, tenon_swap_sides) = (
        req.tenon_width_mm,
        req.tenon_depth_mm,
        req.tenon_fillet_mm,
        req.tenon_tolerance_mm,
        req.tenon_swap_sides,
    );

    let (membrane, tenon) = tauri::async_runtime::spawn_blocking(move || {
        let mesh = source.mesh();
        // The tenon preview probes the real mesh for wall clearance. `None` when no
        // tenon was asked for or none can be framed (too thin, degenerate).
        let tenon = if generate_tenon {
            dragonfruit_organic_cut::build_tenon_preview(
                mesh,
                &loop_pts,
                membrane_smoothing,
                density,
                tenon_shape,
                tenon_swap_sides,
                tenon_tilt,
                tenon_width_mm,
                tenon_depth_mm,
                tenon_fillet_mm,
                // Same sum the cut spends, so the previewed fit is the real one.
                tenon_tolerance_mm + joint_clearance_mm,
                tenon_at,
            )
        } else {
            None
        };
        // The real loop offset needs the surface normals, which is why the cutter is
        // built on the mesh rather than on the bare loop.
        let membrane = dragonfruit_organic_cut::membrane::build_cutter_preview(
            mesh,
            &loop_pts,
            thickness_mm,
            membrane_smoothing,
            density,
        )
        .ok_or_else(|| "cutter could not be built from the loop".to_string())?;
        Ok::<_, String>((
            source.unscaled_mesh(membrane),
            tenon.map(|tenon| unscaled_tenon(&source, tenon)),
        ))
    })
    .await
    .map_err(|e| format!("membrane preview task panicked: {e}"))??;

    let report = tenon_preview_report(membrane.triangles.len(), tenon.as_ref());
    let mut ids = Vec::new();
    if !membrane.triangles.is_empty() {
        ids.push((
            "membraneId",
            store.put(owner.clone(), mesh_store::Entry::Indexed(Arc::new(membrane))),
        ));
    }
    ids.extend(store_tenon(store, owner, tenon));
    report_json_with_ids(&report, ids)
}

/// Previews the registration tenon a FLAT cut would place on a session's mesh, framed on the
/// cut plane.
///
/// The contour preview builds a membrane from the loop and frames the tenon on it; a flat cut
/// has no membrane, so this takes the plane the frontend previewed and frames the tenon on the
/// cross-section it carves. Same ladder and same build as the cut, so the preview is what lands.
/// Returns the same report as the membrane preview, with no membrane: `triangleCount` is 0 and
/// only `tenonId` can appear.
#[tauri::command]
pub async fn mesh_organic_cut_session_plane_tenon_preview(
    session_id: String,
    request_json: String,
) -> Result<String, String> {
    let req = parse_geodesic_request(&request_json);
    let store = mesh_store::global();
    let source = store.organic_cut_source(&session_id)?;
    let owner = store.owner_of(&session_id)?;
    let normal = Vec3::new(
        req.plane_normal[0],
        req.plane_normal[1],
        req.plane_normal[2],
    );
    if !req.generate_tenon || normal.length() < 1e-6 {
        return report_json_with_ids(&tenon_preview_report(0, None), Vec::new());
    }
    let offset = req.plane_offset;
    let tenon_shape = dragonfruit_organic_cut::TenonShape::from_str_or_default(&req.tenon_shape);
    let tenon_tilt =
        dragonfruit_organic_cut::TenonTilt::new(req.tenon_tilt_rad, req.tenon_roll_rad);
    let tenon_at: dragonfruit_organic_cut::TenonAnchor =
        req.tenon_anchor.map(|p| Vec3::new(p[0], p[1], p[2]));
    let (tenon_width_mm, tenon_depth_mm, tenon_fillet_mm, tenon_tolerance_mm, tenon_swap_sides) = (
        req.tenon_width_mm,
        req.tenon_depth_mm,
        req.tenon_fillet_mm,
        req.tenon_tolerance_mm,
        req.tenon_swap_sides,
    );

    let tenon = tauri::async_runtime::spawn_blocking(move || {
        let mesh = source.mesh();
        let frame = dragonfruit_organic_cut::frame_from_plane(mesh, normal, offset, tenon_at)?;
        let tenon = dragonfruit_organic_cut::build_tenon_preview_at_frame(
            mesh,
            frame,
            tenon_shape,
            tenon_swap_sides,
            tenon_tilt,
            tenon_width_mm,
            tenon_depth_mm,
            tenon_fillet_mm,
            tenon_tolerance_mm,
        );
        Some(unscaled_tenon(&source, tenon))
    })
    .await
    .map_err(|e| format!("plane tenon preview task panicked: {e}"))?;

    let report = tenon_preview_report(0, tenon.as_ref());
    report_json_with_ids(
        &report,
        store_tenon(store, owner, tenon).into_iter().collect(),
    )
}

/// A previewed tenon with its mesh back at the model's own scale.
fn unscaled_tenon(
    source: &OrganicCutSource,
    mut tenon: dragonfruit_organic_cut::TenonPreview,
) -> dragonfruit_organic_cut::TenonPreview {
    tenon.mesh = source.unscaled_mesh(std::mem::take(&mut tenon.mesh));
    tenon
}

/// What a cut preview reports besides its ids: the cutter's triangle count and, for the tenon,
/// how many triangles the whole mesh has (`jointTriangleCount`) and how many of those are the
/// tenon (the rest are the mortise), which shape was placed, whether it fits where it sits, why
/// not, and its placement frame for the aim and roll gizmo (`null` without a tenon).
fn tenon_preview_report(
    membrane_triangles: usize,
    tenon: Option<&dragonfruit_organic_cut::TenonPreview>,
) -> serde_json::Value {
    let Some(tenon) = tenon else {
        return serde_json::json!({
            "triangleCount": membrane_triangles,
            "jointTriangleCount": 0,
            "tenonTriangleCount": 0,
            "tenonKind": "none",
            "tenonFits": true,
            "tenonDetail": "",
            "tenonFrame": null,
        });
    };
    let xyz = |v: Vec3| [v.x, v.y, v.z];
    let frame = tenon.frame.as_ref().map(|f| {
        serde_json::json!({
            "anchor": xyz(f.anchor),
            "axis": xyz(f.axis),
            "u": xyz(f.u),
            "v": xyz(f.v),
            "tip": xyz(f.tip),
            "depth": f.depth,
            "maxTiltRad": f.max_tilt,
            "halfDiagMm": f.half_diag,
        })
    });
    serde_json::json!({
        "triangleCount": membrane_triangles,
        "jointTriangleCount": tenon.mesh.triangles.len(),
        "tenonTriangleCount": tenon.tenon_triangles,
        "tenonKind": tenon.kind.as_str(),
        "tenonFits": tenon.fits,
        "tenonDetail": tenon.detail,
        "tenonFrame": frame,
    })
}

/// Stores a previewed tenon's mesh and names it `tenonId`; nothing for no tenon or an empty one.
fn store_tenon(
    store: &mesh_store::MeshStore,
    owner: mesh_store::Owner,
    tenon: Option<dragonfruit_organic_cut::TenonPreview>,
) -> Option<(&'static str, String)> {
    let tenon = tenon.filter(|tenon| !tenon.mesh.triangles.is_empty())?;
    Some((
        "tenonId",
        store.put(owner, mesh_store::Entry::Indexed(Arc::new(tenon.mesh))),
    ))
}

// PRESERVED (Low-RAM Fallback / Feasibility Baseline):
// Legacy streaming disk-bucket preview generator from origin/dev.
// Kept in-place for future low-RAM system fallbacks and streaming decimation feasibility benchmarks.
// Superseded in active PLAN-3 path by in-memory engine (`decimate_sections_to_budget`).
#[allow(dead_code)]
struct PreviewTempDir(PathBuf);

impl Drop for PreviewTempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[allow(dead_code)]
fn simplify_preview_region(
    path: &std::path::Path,
    triangle_count: usize,
    target_ratio: f64,
) -> Result<IndexedMesh, String> {
    let bucket_file =
        std::fs::File::open(path).map_err(|e| format!("Failed opening STL preview bucket: {e}"))?;
    let mut reader = BufReader::with_capacity(1024 * 1024, bucket_file);
    let mut record = [0u8; 50];
    let mut corners = Vec::with_capacity(triangle_count * 3);
    for _ in 0..triangle_count {
        reader
            .read_exact(&mut record)
            .map_err(|e| format!("Failed reading STL preview bucket: {e}"))?;
        for offset in [12, 24, 36] {
            corners.push(read_binary_stl_vertex(&record, offset));
        }
    }

    let chunk = IndexedMesh::weld_corners(corners.len(), |i| corners[i], 1e-8);
    let indices: Vec<u32> = chunk
        .triangles
        .iter()
        .flat_map(|triangle| triangle.iter().copied())
        .collect();
    let target_index_count =
        ((indices.len() as f64 * target_ratio).floor() as usize).max(3) / 3 * 3;
    let vertex_bytes: &[u8] = bytemuck::cast_slice(&chunk.positions);
    let vertices = meshopt::VertexDataAdapter::new(vertex_bytes, std::mem::size_of::<Vec3>(), 0)
        .map_err(|e| format!("Failed preparing preview simplifier: {e}"))?;
    let simplified = meshopt::simplify(
        &indices,
        &vertices,
        target_index_count,
        1.0,
        meshopt::SimplifyOptions::LockBorder | meshopt::SimplifyOptions::Regularize,
        None,
    );
    let selected = if simplified.is_empty() {
        &indices
    } else {
        &simplified
    };
    let mut output = IndexedMesh {
        positions: Vec::with_capacity(selected.len()),
        triangles: Vec::with_capacity(selected.len() / 3),
    };
    for triangle in selected.chunks_exact(3) {
        let base = output.positions.len() as u32;
        output.positions.push(chunk.positions[triangle[0] as usize]);
        output.positions.push(chunk.positions[triangle[1] as usize]);
        output.positions.push(chunk.positions[triangle[2] as usize]);
        output.triangles.push([base, base + 1, base + 2]);
    }
    Ok(output)
}

#[allow(dead_code)]
fn load_binary_stl_preview(
    path: &std::path::Path,
    triangle_count: u32,
    target_triangles: usize,
) -> Result<IndexedMesh, String> {
    let bucket_divisions = if triangle_count < 1_000_000 { 1 } else { 4 };
    let bucket_count = bucket_divisions * bucket_divisions * bucket_divisions;
    let (bbox_min, bbox_max) = binary_stl_bounds(path, triangle_count)?;
    let extent = bbox_max.sub(bbox_min);
    let temp_path = std::env::temp_dir().join(format!(
        "dragonfruit-stl-preview-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    ));
    std::fs::create_dir(&temp_path)
        .map_err(|e| format!("Failed creating STL preview workspace: {e}"))?;
    let temp_dir = PreviewTempDir(temp_path);
    let mut writers: Vec<Option<BufWriter<std::fs::File>>> =
        (0..bucket_count).map(|_| None).collect();
    let mut bucket_counts = vec![0usize; bucket_count];
    let file =
        std::fs::File::open(path).map_err(|e| format!("Failed to open STL preview source: {e}"))?;
    let mut reader = BufReader::with_capacity(1024 * 1024, file);
    reader
        .seek(SeekFrom::Start(84))
        .map_err(|e| format!("Failed seeking STL: {e}"))?;
    let mut record = [0u8; 50];
    let total = triangle_count as usize;
    for triangle_index in 0..total {
        reader
            .read_exact(&mut record)
            .map_err(|e| format!("Truncated binary STL at triangle {triangle_index}: {e}"))?;
        let a = read_binary_stl_vertex(&record, 12);
        let b = read_binary_stl_vertex(&record, 24);
        let c = read_binary_stl_vertex(&record, 36);
        let centroid = a.add(b).add(c).scale(1.0 / 3.0);
        let axis_bucket = |value: f32, min: f32, span: f32| -> usize {
            if span <= 1e-9 {
                0
            } else {
                (((value - min) / span) * bucket_divisions as f32)
                    .floor()
                    .clamp(0.0, (bucket_divisions - 1) as f32) as usize
            }
        };
        let x = axis_bucket(centroid.x, bbox_min.x, extent.x);
        let y = axis_bucket(centroid.y, bbox_min.y, extent.y);
        let z = axis_bucket(centroid.z, bbox_min.z, extent.z);
        let bucket = x + bucket_divisions * (y + bucket_divisions * z);
        if writers[bucket].is_none() {
            let bucket_file = std::fs::File::create(temp_dir.0.join(format!("{bucket}.bin")))
                .map_err(|e| format!("Failed creating STL preview bucket: {e}"))?;
            writers[bucket] = Some(BufWriter::with_capacity(64 * 1024, bucket_file));
        }
        writers[bucket]
            .as_mut()
            .unwrap()
            .write_all(&record)
            .map_err(|e| format!("Failed writing STL preview bucket: {e}"))?;
        bucket_counts[bucket] += 1;
    }
    for writer in writers.iter_mut().flatten() {
        writer
            .flush()
            .map_err(|e| format!("Failed flushing STL preview bucket: {e}"))?;
    }
    drop(writers);

    let target_ratio = (target_triangles as f64 / triangle_count as f64).min(1.0);
    let mut output = IndexedMesh {
        positions: Vec::with_capacity(target_triangles.saturating_mul(3)),
        triangles: Vec::with_capacity(target_triangles),
    };
    let regions: Vec<(usize, usize)> = bucket_counts
        .iter()
        .copied()
        .enumerate()
        .filter(|(_, count)| *count > 0)
        .collect();
    let worker_count = std::thread::available_parallelism()
        .map(|count| count.get())
        .unwrap_or(2)
        .min(4);
    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(worker_count)
        .thread_name(|index| format!("stl-preview-{index}"))
        .build()
        .map_err(|e| format!("Failed creating STL preview worker pool: {e}"))?;
    let simplified_regions: Vec<Result<(usize, usize, IndexedMesh), String>> = pool.install(|| {
        regions
            .par_iter()
            .map(|&(bucket, count)| {
                simplify_preview_region(
                    &temp_dir.0.join(format!("{bucket}.bin")),
                    count,
                    target_ratio,
                )
                .map(|mesh| (bucket, count, mesh))
            })
            .collect()
    });
    for region in simplified_regions {
        let (bucket, bucket_triangle_count, region) = region?;
        let vertex_base = output.positions.len() as u32;
        output.positions.extend(region.positions);
        output.triangles.extend(
            region
                .triangles
                .into_iter()
                .map(|[a, b, c]| [a + vertex_base, b + vertex_base, c + vertex_base]),
        );
        log::info!(
            "[load_mesh_file] Topology-safe preview region {}/{}: {} source triangles, {} total output triangles",
            bucket + 1,
            bucket_count,
            bucket_triangle_count,
            output.triangles.len()
        );
    }

    if output.triangles.is_empty() {
        Err("Could not build a bounded preview for this STL".to_string())
    } else {
        Ok(output)
    }
}

#[cfg(test)]
mod stl_preview_tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn streaming_preview_is_nonempty_and_bounded() {
        let grid_size = 80u32;
        let triangle_count = grid_size * grid_size * 2;
        let path = std::env::temp_dir().join(format!(
            "dragonfruit-stl-preview-{}.stl",
            std::process::id()
        ));
        let mut file = std::io::BufWriter::new(std::fs::File::create(&path).unwrap());
        file.write_all(&[0u8; 80]).unwrap();
        file.write_all(&triangle_count.to_le_bytes()).unwrap();
        for y in 0..grid_size {
            for x in 0..grid_size {
                let x = x as f32;
                let y = y as f32;
                for vertices in [
                    [[x, y, 0.0], [x + 1.0, y, 0.0], [x + 1.0, y + 1.0, 0.0]],
                    [[x, y, 0.0], [x + 1.0, y + 1.0, 0.0], [x, y + 1.0, 0.0]],
                ] {
                    file.write_all(&[0u8; 12]).unwrap();
                    for vertex in vertices {
                        for component in vertex {
                            file.write_all(&component.to_le_bytes()).unwrap();
                        }
                    }
                    file.write_all(&[0u8; 2]).unwrap();
                }
            }
        }
        file.flush().unwrap();
        drop(file);

        let preview = load_binary_stl_preview(&path, triangle_count, 500).unwrap();
        std::fs::remove_file(path).unwrap();
        assert!(!preview.triangles.is_empty());
        assert!(preview.triangles.len() <= 500);
    }

    #[test]
    #[ignore = "requires DRAGONFRUIT_LARGE_STL_TEST_PATH"]
    fn streaming_preview_external_stl() {
        let path = std::path::PathBuf::from(
            std::env::var("DRAGONFRUIT_LARGE_STL_TEST_PATH")
                .expect("DRAGONFRUIT_LARGE_STL_TEST_PATH must point to a binary STL"),
        );
        let mut file = std::fs::File::open(&path).unwrap();
        let mut header = [0u8; 84];
        file.read_exact(&mut header).unwrap();
        let triangle_count = u32::from_le_bytes(header[80..84].try_into().unwrap());
        let preview = load_binary_stl_preview(&path, triangle_count, 2_000_000).unwrap();
        eprintln!(
            "previewed {triangle_count} triangles as {} triangles / {} vertices",
            preview.triangles.len(),
            preview.positions.len()
        );
        assert!(!preview.triangles.is_empty());
        assert!(preview.triangles.len() <= 2_000_000);
    }
}

// --- internal helpers ----------------------------------------------------

/// Puts a result into the store for `owner` and returns its id.
fn deliver_result(mesh: IndexedMesh, owner: &mesh_store::Owner) -> String {
    mesh_store::global().put(owner.clone(), mesh_store::Entry::Indexed(Arc::new(mesh)))
}

/// A report as JSON, with the result's id under `meshId`.
fn report_json<T: serde::Serialize>(report: &T, mesh_id: String) -> Result<String, String> {
    report_json_with_ids(report, vec![("meshId", mesh_id)])
}

/// A report as JSON with each stored output's id added under its name.
fn report_json_with_ids<T: serde::Serialize>(
    report: &T,
    ids: Vec<(&'static str, String)>,
) -> Result<String, String> {
    let mut value = serde_json::to_value(report).map_err(|e| format!("serialize report: {e}"))?;
    if let Some(object) = value.as_object_mut() {
        for (name, id) in ids {
            object.insert(name.into(), serde_json::Value::String(id));
        }
    }
    serde_json::to_string(&value).map_err(|e| format!("serialize report: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hollow_options_parsing_rejects_malformed_json_instead_of_defaulting() {
        // Wrong type: previously produced HollowOptions::default() (resolution
        // 64, 2mm shell) and the destructive hollow ran anyway.
        assert!(parse_hollow_options(r#"{"voxelResolution": "192"}"#).is_err());
        // Truncated JSON.
        assert!(parse_hollow_options(r#"{"voxelResolution": 192"#).is_err());
    }

    #[test]
    fn hollow_options_parsing_accepts_empty_and_valid_input() {
        let defaults = parse_hollow_options("").expect("empty input falls back to defaults");
        assert_eq!(defaults.voxel_resolution, HollowOptions::default().voxel_resolution);

        let parsed = parse_hollow_options(r#"{"voxelResolution": 128, "shellThicknessMm": 1.5}"#)
            .expect("well-formed JSON parses");
        assert_eq!(parsed.voxel_resolution, 128);
        assert!((parsed.shell_thickness_mm - 1.5).abs() < 1e-6);
    }

    #[test]
    fn repair_and_punch_options_parsing_reject_malformed_json() {
        assert!(parse_options(r#"{"weldToleranceMm": "tiny"}"#).is_err());
        assert!(parse_hole_punch_options(r#"{"punches": {}}"#).is_err());
    }
}

/// Two passes on two meshes: through store ids each one reads its own, where the staging
/// register they replaced handed each the other's mesh.
#[cfg(test)]
mod store_isolation_tests {
    use super::*;
    use crate::mesh_store::{self, Entry, Owner};

    fn mesh(triangles: &[[[f32; 3]; 3]]) -> IndexedMesh {
        IndexedMesh::weld_corners_exact(triangles.len() * 3, |i| {
            let [x, y, z] = triangles[i / 3][i % 3];
            Vec3::new(x, y, z)
        })
    }

    fn indexed(mesh: IndexedMesh) -> Entry {
        Entry::Indexed(Arc::new(mesh))
    }

    /// A closed tetrahedron: 4 triangles.
    fn tetrahedron() -> IndexedMesh {
        let (a, b, c, d) = (
            [0.0, 0.0, 0.0],
            [10.0, 0.0, 0.0],
            [0.0, 10.0, 0.0],
            [0.0, 0.0, 10.0],
        );
        mesh(&[[a, c, b], [a, b, d], [a, d, c], [b, c, d]])
    }

    /// A closed cube: 12 triangles.
    fn cube() -> IndexedMesh {
        let v = |x: f32, y: f32, z: f32| [x * 10.0, y * 10.0, z * 10.0];
        let quads = [
            [v(0., 0., 0.), v(0., 1., 0.), v(1., 1., 0.), v(1., 0., 0.)],
            [v(0., 0., 1.), v(1., 0., 1.), v(1., 1., 1.), v(0., 1., 1.)],
            [v(0., 0., 0.), v(1., 0., 0.), v(1., 0., 1.), v(0., 0., 1.)],
            [v(0., 1., 0.), v(0., 1., 1.), v(1., 1., 1.), v(1., 1., 0.)],
            [v(0., 0., 0.), v(0., 0., 1.), v(0., 1., 1.), v(0., 1., 0.)],
            [v(1., 0., 0.), v(1., 1., 0.), v(1., 1., 1.), v(1., 0., 1.)],
        ];
        let triangles: Vec<[[f32; 3]; 3]> = quads
            .iter()
            .flat_map(|[a, b, c, d]| [[*a, *b, *c], [*a, *c, *d]])
            .collect();
        mesh(&triangles)
    }

    fn triangle_count(analysis_json: &str) -> u64 {
        let value: serde_json::Value = serde_json::from_str(analysis_json).unwrap();
        value["triangle_count"].as_u64().unwrap()
    }

    /// Hollow sessions on two meshes, previewed at the same time and many times over: each
    /// preview reports its own session's mesh, and every output comes back as an id owned by
    /// the session's owner.
    #[test]
    fn hollow_sessions_on_two_meshes_never_see_each_other() {
        let client = "hollow-session-test".to_string();
        let store = mesh_store::global();
        let owner = Owner::Frontend(client.clone());
        let open = |mesh: IndexedMesh| {
            let mesh_id = store.put(owner.clone(), indexed(mesh));
            let session_id =
                tauri::async_runtime::block_on(mesh_hollow_session_open(mesh_id.clone()))
                    .expect("session opened");
            // The session shares the mesh: the entry it was opened from can go at once.
            store.drop_ids(&[mesh_id]);
            session_id
        };
        let sessions = [(open(tetrahedron()), 4u64), (open(cube()), 12u64)];

        let runs: Vec<_> = (0..8)
            .map(|i| {
                let (session_id, expected) = sessions[i % 2].clone();
                let owner = owner.clone();
                std::thread::spawn(move || {
                    let store = mesh_store::global();
                    // Alternating resolutions makes runs on one session rebuild its grid
                    // while others read it.
                    let options = format!(r#"{{"voxelResolution":{}}}"#, 12 + 4 * (i % 3));
                    let report_json = tauri::async_runtime::block_on(mesh_hollow_session_preview(
                        session_id.clone(),
                        options,
                    ))
                    .expect("preview ran");
                    let report: serde_json::Value = serde_json::from_str(&report_json).unwrap();
                    assert_eq!(
                        report["sourceTriangleCount"].as_u64(),
                        Some(expected),
                        "run {i} hollowed another session's mesh"
                    );
                    let mut ids = Vec::new();
                    for name in [
                        "meshId",
                        "removedVoxelCentersId",
                        "removedVoxelIndicesId",
                        "blockedVoxelCentersId",
                        "blockedVoxelIndicesId",
                    ] {
                        let id = report[name]
                            .as_str()
                            .unwrap_or_else(|| panic!("run {i}: no {name} in {report_json}"));
                        assert_eq!(store.owner_of(id).unwrap(), owner);
                        ids.push(id.to_string());
                    }
                    let centers = store.read_bytes(&ids[1]).unwrap();
                    let indices = store.read_bytes(&ids[2]).unwrap();
                    assert_eq!(
                        centers.len() / 12,
                        indices.len() / 4,
                        "run {i}: one centre per removed voxel index"
                    );
                    for name in ["cavityId", "infillId"] {
                        if let Some(id) = report[name].as_str() {
                            ids.push(id.to_string());
                        }
                    }
                    store.drop_ids(&ids);
                })
            })
            .collect();
        for run in runs {
            run.join().expect("a run panicked");
        }

        let applied = tauri::async_runtime::block_on(mesh_hollow_session_apply(
            sessions[1].0.clone(),
            r#"{"voxelResolution":12}"#.to_string(),
        ))
        .expect("apply ran");
        let applied: serde_json::Value = serde_json::from_str(&applied).unwrap();
        assert_eq!(applied["sourceTriangleCount"].as_u64(), Some(12));
        let result_id = applied["meshId"]
            .as_str()
            .expect("apply returns its result's id");
        assert!(store.get_indexed(result_id).is_ok());
        assert!(
            applied.get("removedVoxelCentersId").is_none(),
            "apply returns no preview buffers"
        );

        let mut leftovers = vec![result_id.to_string()];
        leftovers.extend(applied["cavityId"].as_str().map(str::to_string));
        leftovers.extend(sessions.iter().map(|(id, _)| id.clone()));
        store.drop_ids(&leftovers);
    }

    #[test]
    fn a_hollow_session_command_on_the_wrong_id_says_why() {
        let store = mesh_store::global();
        let owner = Owner::Frontend("hollow-session-errors".to_string());
        let mesh_id = store.put(owner, indexed(tetrahedron()));

        let err = tauri::async_runtime::block_on(mesh_hollow_session_preview(
            mesh_id.clone(),
            String::new(),
        ))
        .unwrap_err();
        assert!(err.starts_with("mesh-store/wrong_kind:"), "{err}");

        let session_id = tauri::async_runtime::block_on(mesh_hollow_session_open(mesh_id.clone()))
            .expect("session opened");
        let err = tauri::async_runtime::block_on(mesh_hollow_session_open(session_id.clone()))
            .unwrap_err();
        assert!(err.starts_with("mesh-store/wrong_kind:"), "{err}");

        store.drop_ids(&[mesh_id, session_id.clone()]);
        let err =
            tauri::async_runtime::block_on(mesh_hollow_session_apply(session_id, String::new()))
                .unwrap_err();
        assert!(err.starts_with("mesh-store/unknown:"), "{err}");
    }

    #[test]
    fn a_one_shot_hollow_returns_its_result_by_id() {
        let store = mesh_store::global();
        let owner = Owner::Frontend("hollow-one-shot".to_string());
        let mesh_id = store.put(owner.clone(), indexed(cube()));
        let report_json = tauri::async_runtime::block_on(mesh_hollow_staged(
            r#"{"voxelResolution":12}"#.to_string(),
            mesh_id.clone(),
        ))
        .expect("hollow ran");
        let report: serde_json::Value = serde_json::from_str(&report_json).unwrap();
        assert_eq!(report["sourceTriangleCount"].as_u64(), Some(12));
        let result_id = report["meshId"].as_str().expect("a result id");
        assert_eq!(store.owner_of(result_id).unwrap(), owner);
        let mut ids = vec![mesh_id, result_id.to_string()];
        ids.extend(report["cavityId"].as_str().map(str::to_string));
        store.drop_ids(&ids);
    }

    const CENTRE_PUNCH: &str = r#"{"punches":[{"centerNorm":[0.5,0.5,0.5],"radiusMm":2}]}"#;

    /// The hole punch preview punches one stored source again on every change, so a punch must
    /// leave its input as it found it.
    #[test]
    fn a_punch_leaves_its_source_in_place_for_the_next_one() {
        let store = mesh_store::global();
        let owner = Owner::Frontend("punch-source".to_string());
        let source_id = store.put(owner.clone(), indexed(cube()));
        let mut ids = vec![source_id.clone()];
        for _ in 0..2 {
            let report_json = tauri::async_runtime::block_on(mesh_punch_staged(
                CENTRE_PUNCH.to_string(),
                source_id.clone(),
            ))
            .expect("punch ran");
            let report: serde_json::Value = serde_json::from_str(&report_json).unwrap();
            assert_eq!(report["sourceTriangleCount"].as_u64(), Some(12));
            let result_id = report["meshId"].as_str().expect("a result id").to_string();
            assert_eq!(store.owner_of(&result_id).unwrap(), owner);
            ids.push(result_id);
        }
        assert!(store.get_indexed(&source_id).is_ok(), "the source is still there");
        store.drop_ids(&ids);
    }

    #[test]
    fn punches_on_two_stored_meshes_never_see_each_other() {
        let store = mesh_store::global();
        let owner = Owner::Frontend("punch-isolation".to_string());
        let sources = [
            (store.put(owner.clone(), indexed(tetrahedron())), 4),
            (store.put(owner.clone(), indexed(cube())), 12),
        ];
        let runs: Vec<_> = (0..8)
            .map(|i| {
                let (source_id, expected) = sources[i % 2].clone();
                std::thread::spawn(move || {
                    let report_json = tauri::async_runtime::block_on(mesh_punch_staged(
                        CENTRE_PUNCH.to_string(),
                        source_id,
                    ))
                    .expect("punch ran");
                    let report: serde_json::Value = serde_json::from_str(&report_json).unwrap();
                    let result_id = report["meshId"].as_str().unwrap().to_string();
                    (report["sourceTriangleCount"].as_u64(), expected, result_id)
                })
            })
            .collect();
        let mut ids: Vec<String> = sources.iter().map(|(id, _)| id.clone()).collect();
        for run in runs {
            let (seen, expected, result_id) = run.join().unwrap();
            assert_eq!(seen, Some(expected), "each punch read its own source");
            ids.push(result_id);
        }
        store.drop_ids(&ids);
    }

    #[test]
    fn a_punch_on_something_other_than_a_mesh_says_why() {
        let store = mesh_store::global();
        let owner = Owner::Frontend("punch-wrong-kind".to_string());
        let buffer_id = store.put(owner, Entry::Buffer(vec![0; 16]));
        let error = tauri::async_runtime::block_on(mesh_punch_staged(
            CENTRE_PUNCH.to_string(),
            buffer_id.clone(),
        ))
        .unwrap_err();
        assert!(error.starts_with("mesh-store/wrong_kind:"), "{error}");
        store.drop_ids(&[buffer_id]);
    }

    #[test]
    fn a_classify_and_a_punch_leave_their_inputs() {
        let store = mesh_store::global();
        let owner = Owner::Frontend("input-ownership".to_string());

        let classified = store.put(owner.clone(), indexed(cube()));
        let report_json = tauri::async_runtime::block_on(mesh_classify_staged(
            None,
            classified.clone(),
            None,
        ))
        .expect("classify ran");
        let report: serde_json::Value = serde_json::from_str(&report_json).unwrap();
        assert!(
            store.get_indexed(&classified).is_ok(),
            "classify left its input in the store"
        );

        let punched = store.put(owner, indexed(cube()));
        let punch_json = tauri::async_runtime::block_on(mesh_punch_staged(
            CENTRE_PUNCH.to_string(),
            punched.clone(),
        ))
        .expect("punch ran");
        let punch: serde_json::Value = serde_json::from_str(&punch_json).unwrap();
        assert!(store.get_indexed(&punched).is_ok(), "the punch source is still readable");

        store.drop_ids(&[
            classified,
            punched,
            report["meshId"].as_str().unwrap().to_string(),
            punch["meshId"].as_str().unwrap().to_string(),
        ]);
    }

    /// The shrink-wrap pass the command runs, without the progress events a test has no window
    /// for. The other two surfacing commands go through the same `surface_stored`.
    fn solid_remesh_stored(mesh_id: &str) -> Result<serde_json::Value, String> {
        let json =
            tauri::async_runtime::block_on(surface_stored(mesh_id, "shrink-wrap", |mesh| {
                let outcome =
                    solid_remesh_with_progress(mesh, &SolidRemeshOptions::default(), None);
                (outcome.mesh, outcome.report)
            }))?;
        Ok(serde_json::from_str(&json).unwrap())
    }

    /// Shrink-wraps on two stored meshes at the same time: each reads its own input, its result
    /// comes back by id for the input's owner, and the inputs stay for their caller to drop.
    #[test]
    fn shrink_wraps_on_two_stored_meshes_never_see_each_other() {
        let store = mesh_store::global();
        let owner = Owner::Frontend("surfacing-isolation".to_string());
        let sources = [
            (store.put(owner.clone(), indexed(tetrahedron())), 4),
            (store.put(owner.clone(), indexed(cube())), 12),
        ];
        let runs: Vec<_> = (0..8)
            .map(|i| {
                let (source_id, expected) = sources[i % 2].clone();
                std::thread::spawn(move || {
                    let report = solid_remesh_stored(&source_id).expect("shrink-wrap ran");
                    (report, expected)
                })
            })
            .collect();
        let mut ids: Vec<String> = sources.iter().map(|(id, _)| id.clone()).collect();
        for run in runs {
            let (report, expected) = run.join().unwrap();
            assert_eq!(
                report["input_triangles"].as_u64(),
                Some(expected),
                "each shrink-wrap read its own source"
            );
            let result_id = report["meshId"].as_str().expect("a result id").to_string();
            assert_eq!(store.owner_of(&result_id).unwrap(), owner);
            let analysis =
                tauri::async_runtime::block_on(mesh_analyze_staged(result_id.clone()))
                    .expect("analysis of the result ran");
            assert_eq!(
                Some(triangle_count(&analysis)),
                report["output_triangles"].as_u64(),
                "the result id holds the rebuilt mesh"
            );
            ids.push(result_id);
        }
        for (source_id, _) in &sources {
            assert!(
                store.get_indexed(source_id).is_ok(),
                "a source stays in the store"
            );
        }
        store.drop_ids(&ids);
    }

    #[test]
    fn a_surfacing_command_on_the_wrong_id_says_why() {
        let store = mesh_store::global();
        let unknown = solid_remesh_stored("no-such-mesh").unwrap_err();
        assert!(unknown.starts_with("mesh-store/unknown:"), "{unknown}");
        let buffer_id = store.put(
            Owner::Frontend("surfacing-wrong-kind".to_string()),
            Entry::Buffer(vec![0; 16]),
        );
        let wrong_kind = solid_remesh_stored(&buffer_id).unwrap_err();
        assert!(
            wrong_kind.starts_with("mesh-store/wrong_kind:"),
            "{wrong_kind}"
        );
        store.drop_ids(&[buffer_id]);
    }

    /// The same two callers, at the same time and many times over, through ids: each analysis
    /// sees its own mesh, and each classify result chains into an analysis of that result.
    /// A flat cut through the middle of the 10 mm test meshes.
    const MID_PLANE_CUT: &str = r#"{"cut":{"mode":"plane","plane":{"normal":[0,0,1],"offset":5}}}"#;

    /// Four waypoints around the cube's sides at mid-height.
    fn cube_belt() -> String {
        r#"{"points":[{"position":[5,0,5]},{"position":[10,5,5]},{"position":[5,10,5]},{"position":[0,5,5]}],"close":true}"#
            .to_string()
    }

    fn open_organic_cut_session(owner: &Owner, mesh: IndexedMesh) -> String {
        open_scaled_organic_cut_session(owner, mesh, [1.0; 3])
    }

    fn open_scaled_organic_cut_session(owner: &Owner, mesh: IndexedMesh, scale: [f64; 3]) -> String {
        let store = mesh_store::global();
        let mesh_id = store.put(owner.clone(), indexed(mesh));
        let session_id =
            tauri::async_runtime::block_on(mesh_organic_cut_session_open(mesh_id.clone(), scale))
                .expect("session opened");
        // The session shares the mesh: the entry it was opened from can go at once.
        store.drop_ids(&[mesh_id]);
        session_id
    }

    /// A session opened at scale 2 cuts the doubled cube, and returns its parts and seam at the
    /// model's own scale.
    #[test]
    fn a_scaled_organic_cut_session_returns_meshes_at_the_model_scale() {
        let store = mesh_store::global();
        let owner = Owner::Frontend("organic-cut-scale-test".to_string());
        let session_id = open_scaled_organic_cut_session(&owner, cube(), [2.0; 3]);

        let report_json = tauri::async_runtime::block_on(mesh_organic_cut_session_apply(
            session_id.clone(),
            MID_PLANE_CUT.to_string(),
        ))
        .expect("cut ran");
        let report: serde_json::Value = serde_json::from_str(&report_json).unwrap();
        let part_ids: Vec<String> = report["partIds"]
            .as_array()
            .unwrap()
            .iter()
            .map(|id| id.as_str().unwrap().to_string())
            .collect();
        assert_eq!(part_ids.len(), 2, "{report_json}");
        let mut top = f32::NEG_INFINITY;
        let mut seam_plane = Vec::new();
        for id in &part_ids {
            let part = store.get_indexed(id).unwrap();
            top = part.positions.iter().fold(top, |m, p| m.max(p.z));
            seam_plane.extend(
                part.positions
                    .iter()
                    .map(|p| p.z)
                    .filter(|z| (z - 2.5).abs() < 1e-4),
            );
        }
        assert_eq!(top, 10.0, "parts come back at the model's scale");
        assert!(!seam_plane.is_empty(), "the cut at 5 in cut space lands at 2.5");
        store.drop_ids(&part_ids);

        let belt = r#"{"points":[{"position":[10,0,10]},{"position":[20,10,10]},{"position":[10,20,10]},{"position":[0,10,10]}],"close":true}"#;
        let response = tauri::async_runtime::block_on(mesh_organic_cut_session_geodesic_loop(
            session_id.clone(),
            belt.to_string(),
        ))
        .expect("seam walked");
        for point in f32s(&raw(response)).chunks_exact(3) {
            assert!((point[2] - 5.0).abs() < 1e-3, "{point:?} is not at the model's scale");
        }
        store.drop_ids(&[session_id]);
    }

    fn raw(response: Response) -> Vec<u8> {
        use tauri::ipc::IpcResponse;
        match response.body().unwrap() {
            tauri::ipc::InvokeResponseBody::Raw(bytes) => bytes,
            _ => panic!("expected a raw body"),
        }
    }

    fn f32s(bytes: &[u8]) -> Vec<f32> {
        bytes
            .chunks_exact(4)
            .map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]]))
            .collect()
    }

    /// Cuts on two sessions, run at the same time and many times over: each cuts its own
    /// session's mesh, leaves the session as it was, and returns its parts as ids owned by the
    /// session's owner.
    #[test]
    fn organic_cut_sessions_on_two_meshes_never_see_each_other() {
        let owner = Owner::Frontend("organic-cut-session-test".to_string());
        let sessions = [
            (open_organic_cut_session(&owner, tetrahedron()), 4u64),
            (open_organic_cut_session(&owner, cube()), 12u64),
        ];

        let runs: Vec<_> = (0..8)
            .map(|i| {
                let (session_id, expected) = sessions[i % 2].clone();
                let owner = owner.clone();
                std::thread::spawn(move || {
                    let store = mesh_store::global();
                    let report_json = tauri::async_runtime::block_on(
                        mesh_organic_cut_session_apply(session_id, MID_PLANE_CUT.to_string()),
                    )
                    .expect("cut ran");
                    let report: serde_json::Value = serde_json::from_str(&report_json).unwrap();
                    assert_eq!(
                        report["sourceTriangleCount"].as_u64(),
                        Some(expected),
                        "run {i} cut another session's mesh"
                    );
                    let part_ids: Vec<String> = report["partIds"]
                        .as_array()
                        .unwrap_or_else(|| panic!("run {i}: no partIds in {report_json}"))
                        .iter()
                        .map(|id| id.as_str().unwrap().to_string())
                        .collect();
                    assert_eq!(part_ids.len() as u64, report["partCount"].as_u64().unwrap());
                    assert_eq!(part_ids.len(), 2, "run {i}: {report_json}");
                    for id in &part_ids {
                        assert_eq!(store.owner_of(id).unwrap(), owner);
                        assert!(!store.get_indexed(id).unwrap().triangles.is_empty());
                    }
                    store.drop_ids(&part_ids);
                })
            })
            .collect();
        for run in runs {
            run.join().expect("a run panicked");
        }

        let store = mesh_store::global();
        for (session_id, _) in &sessions {
            assert!(
                store.organic_cut_source(session_id).is_ok(),
                "a cut leaves its session in place"
            );
        }
        store.drop_ids(&sessions.map(|(id, _)| id));
    }

    /// The seam is walked on the session's own mesh: every point of a belt around the cube's
    /// sides lies on those sides, at the waypoints' height.
    #[test]
    fn an_organic_cut_seam_follows_its_session_mesh() {
        let owner = Owner::Frontend("organic-cut-seam-test".to_string());
        let session_id = open_organic_cut_session(&owner, cube());

        for _ in 0..2 {
            let response = tauri::async_runtime::block_on(mesh_organic_cut_session_geodesic_loop(
                session_id.clone(),
                cube_belt(),
            ))
            .expect("seam walked");
            let floats = f32s(&raw(response));
            assert!(floats.len() >= 12, "a belt has at least its four waypoints");
            for point in floats.chunks_exact(3) {
                let on_a_side = [point[0], point[1]]
                    .iter()
                    .any(|c| c.abs() < 1e-3 || (c - 10.0).abs() < 1e-3);
                assert!(on_a_side, "{point:?} is off the cube's sides");
                assert!((point[2] - 5.0).abs() < 1e-3, "{point:?} left mid-height");
            }
        }

        let short = tauri::async_runtime::block_on(mesh_organic_cut_session_geodesic_loop(
            session_id.clone(),
            r#"{"points":[{"position":[5,0,5]}]}"#.to_string(),
        ))
        .expect("one point is not an error");
        assert!(raw(short).is_empty());
        mesh_store::global().drop_ids(&[session_id]);
    }

    /// The previews return their meshes by id, and only the ones they built.
    #[test]
    fn organic_cut_previews_return_their_meshes_by_id() {
        let store = mesh_store::global();
        let owner = Owner::Frontend("organic-cut-preview-test".to_string());
        let session_id = open_organic_cut_session(&owner, cube());

        let report_json = tauri::async_runtime::block_on(
            mesh_organic_cut_session_membrane_preview(session_id.clone(), cube_belt()),
        )
        .expect("membrane preview ran");
        let report: serde_json::Value = serde_json::from_str(&report_json).unwrap();
        let membrane_id = report["membraneId"].as_str().expect("a membrane id");
        assert_eq!(store.owner_of(membrane_id).unwrap(), owner);
        let membrane = store.get_indexed(membrane_id).unwrap();
        assert!(!membrane.triangles.is_empty());
        assert_eq!(
            report["triangleCount"].as_u64(),
            Some(membrane.triangles.len() as u64)
        );
        assert!(report.get("tenonId").is_none(), "no tenon was asked for");
        store.drop_ids(&[membrane_id]);

        let too_few = tauri::async_runtime::block_on(mesh_organic_cut_session_membrane_preview(
            session_id.clone(),
            r#"{"points":[{"position":[5,0,5]},{"position":[10,5,5]}]}"#.to_string(),
        ))
        .expect("two points is not an error");
        let too_few: serde_json::Value = serde_json::from_str(&too_few).unwrap();
        assert_eq!(too_few["triangleCount"].as_u64(), Some(0));
        assert!(too_few.get("membraneId").is_none());

        let tenon_request = r#"{"planeNormal":[0,0,1],"planeOffset":5,"generateTenon":true}"#;
        let report_json = tauri::async_runtime::block_on(
            mesh_organic_cut_session_plane_tenon_preview(session_id.clone(), tenon_request.into()),
        )
        .expect("plane tenon preview ran");
        let report: serde_json::Value = serde_json::from_str(&report_json).unwrap();
        assert_eq!(report["triangleCount"].as_u64(), Some(0));
        assert!(report.get("membraneId").is_none());
        let joint_triangles = report["jointTriangleCount"].as_u64().unwrap();
        let tenon_id = report["tenonId"]
            .as_str()
            .unwrap_or_else(|| panic!("a 2 mm tenon fits a 10 mm cube: {report_json}"));
        assert_eq!(store.owner_of(tenon_id).unwrap(), owner);
        assert_eq!(
            store.get_indexed(tenon_id).unwrap().triangles.len() as u64,
            joint_triangles
        );
        assert!(report["tenonFrame"].is_object());
        store.drop_ids(&[tenon_id]);

        let no_tenon =
            tauri::async_runtime::block_on(mesh_organic_cut_session_plane_tenon_preview(
                session_id.clone(),
                r#"{"planeNormal":[0,0,1],"planeOffset":5}"#.to_string(),
            ))
            .expect("a preview without a tenon is not an error");
        assert!(!no_tenon.contains("tenonId"), "{no_tenon}");
        store.drop_ids(&[session_id]);
    }

    #[test]
    fn an_organic_cut_session_command_on_the_wrong_id_says_why() {
        let store = mesh_store::global();
        let owner = Owner::Frontend("organic-cut-session-errors".to_string());
        let mesh_id = store.put(owner.clone(), indexed(cube()));

        let err = tauri::async_runtime::block_on(mesh_organic_cut_session_apply(
            mesh_id.clone(),
            MID_PLANE_CUT.to_string(),
        ))
        .unwrap_err();
        assert!(err.starts_with("mesh-store/wrong_kind:"), "{err}");

        let session_id = open_organic_cut_session(&owner, cube());
        let err = tauri::async_runtime::block_on(mesh_organic_cut_session_open(
            session_id.clone(),
            [1.0; 3],
        ))
        .unwrap_err();
        assert!(err.starts_with("mesh-store/wrong_kind:"), "{err}");

        store.drop_ids(&[mesh_id, session_id.clone()]);
        let err = tauri::async_runtime::block_on(mesh_organic_cut_session_geodesic_loop(
            session_id,
            cube_belt(),
        ))
        .err()
        .expect("a dropped session fails");
        assert!(err.starts_with("mesh-store/unknown:"), "{err}");
    }

    #[test]
    fn store_ids_keep_concurrent_passes_on_their_own_meshes() {
        let client = "store-isolation-test".to_string();
        let runs: Vec<_> = (0..16)
            .map(|i| {
                let client = client.clone();
                std::thread::spawn(move || {
                    let (mesh, expected) = if i % 2 == 0 {
                        (tetrahedron(), 4)
                    } else {
                        (cube(), 12)
                    };
                    let store = mesh_store::global();
                    let id = store.put(Owner::Frontend(client.clone()), indexed(mesh));

                    let analysis =
                        tauri::async_runtime::block_on(mesh_analyze_staged(id.clone()))
                            .expect("analysis ran");
                    assert_eq!(
                        triangle_count(&analysis),
                        expected,
                        "run {i} read another mesh"
                    );

                    let report_json = tauri::async_runtime::block_on(mesh_classify_staged(
                        None,
                        id.clone(),
                        None,
                    ))
                    .expect("classify ran");
                    let report: serde_json::Value = serde_json::from_str(&report_json).unwrap();
                    assert_eq!(report["pre"]["triangle_count"].as_u64(), Some(expected));
                    let result_id = report["meshId"]
                        .as_str()
                        .expect("classify returns its result's id");
                    assert_eq!(
                        store.owner_of(result_id).unwrap(),
                        Owner::Frontend(client.clone()),
                        "a result belongs to its input's owner"
                    );
                    let result_analysis = tauri::async_runtime::block_on(mesh_analyze_staged(
                        result_id.to_string(),
                    ))
                    .expect("analysis of the result ran");
                    assert_eq!(
                        Some(triangle_count(&result_analysis)),
                        report["post"]["triangle_count"].as_u64(),
                        "run {i}: the result id does not hold the classified mesh"
                    );
                    store.drop_ids(&[id, result_id.to_string()]);
                })
            })
            .collect();
        for run in runs {
            run.join().expect("a run panicked");
        }
    }
}
