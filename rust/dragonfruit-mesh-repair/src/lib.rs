//! DragonFruit mesh repair engine.
//!
//! Clean-room implementation of analysis + repair operations for triangle
//! meshes, targeted at high-performance native execution under Tauri.
//! See `1_Documentation/` and session plan for architecture notes.

pub mod analysis;
pub mod arrangement;
/// Shared mesh primitives now live in the `dragonfruit-mesh-core` crate. This
/// re-export keeps the historical `crate::core::{mesh,bvh,halfedge}` paths
/// working for the rest of this crate (and any external `mesh_repair::core::*`
/// users) without rewriting every import.
pub use dragonfruit_mesh_core as core;
pub mod decimation_config;
pub mod evaluate;
pub mod holes;
pub mod hollowing;
pub mod io;
mod memo;
pub mod repair;
pub mod report;
pub mod shells;
pub mod shrink_wrap;
pub(crate) mod smoothing;
pub mod solid_remesh;
pub mod stl_budget;
#[cfg(test)]
mod test_fixtures;
pub mod tet_wrap;
pub mod topology_passes;

pub use crate::analysis::{analyze, minimal_analysis, MeshAnalysis};
pub use crate::core::mesh::{IndexedMesh, Vec3};
pub use crate::hollowing::{
    hollow_voxel, punch_cylinders, DrainHoleSpec, HolePunchOptions, HolePunchOutcome,
    HolePunchReport, HolePunchSpec, HollowMode, HollowOptions, HollowOutcome, HollowReport,
    HollowSession, OpenFace,
};
pub use crate::repair::{
    classify_support_split, decimate_sections_to_budget, repair, repair_auto,
    repair_auto_with_progress, repair_separate_parts, repair_with_progress, ClassificationOutcome,
    PartOutcome, PartsRepair, RepairOptions, RepairOutcome, SectionDecimationOutcome,
};
pub use crate::report::MeshHealthReport;
pub use crate::shrink_wrap::{
    shrink_wrap, shrink_wrap_with_progress, ShrinkWrapOptions, ShrinkWrapOutcome, ShrinkWrapReport,
};
pub use crate::stl_budget::{compute_triangle_budget, TriangleBudget};
pub use crate::tet_wrap::{
    tet_surface, tet_surface_with_progress, TetWrapOptions, TetWrapOutcome, TetWrapReport,
};

pub use crate::solid_remesh::{
    solid_remesh, solid_remesh_with_progress, SolidRemeshOptions, SolidRemeshOutcome,
    SolidRemeshReport,
};

use std::path::Path;

/// A phase callback: it receives the phase's name and its 1-based position among the phases
/// announced so far, and returns `false` to stop the run at the next phase boundary.
pub type PhaseProgress<'a> = Option<&'a mut dyn FnMut(&str, usize) -> bool>;

/// High-level entry point: load a mesh from disk, analyze it, and return
/// the analysis without mutating the file.
pub fn analyze_path<P: AsRef<Path>>(path: P) -> Result<MeshAnalysis, MeshRepairError> {
    let mesh = crate::io::load_mesh_from_path(path.as_ref())?;
    Ok(analyze(&mesh))
}

/// High-level entry point: load a mesh from disk, run the repair pipeline,
/// and return the repaired mesh + report. The repaired mesh is *not* written
/// back to `path`; use [`io::write_positions_file`] to stage output for IPC.
pub fn repair_path<P: AsRef<Path>>(
    path: P,
    options: &RepairOptions,
) -> Result<RepairOutcome, MeshRepairError> {
    let mesh = crate::io::load_mesh_from_path(path.as_ref())?;
    Ok(repair(mesh, options))
}

#[derive(Debug, thiserror::Error)]
pub enum MeshRepairError {
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("unsupported file extension: {0}")]
    UnsupportedFormat(String),
    #[error("parse error: {0}")]
    Parse(String),
}
