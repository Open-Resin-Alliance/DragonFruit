//! An organic cut session's state, held in the native mesh store as `Entry::Session`.
//!
//! The cut tool asks many times about one mesh while the user draws: a seam on every waypoint
//! drag, a membrane and a tenon preview whenever the drawing settles, and the cut itself. Parsing
//! the mesh and building the geodesic solver's graphs are the expensive part, and neither changes
//! until the mesh does, so a session keeps both between calls. They used to live in process-wide
//! slots holding one source for the whole app; as a store entry, each session is named by its id
//! and two of them never see each other's mesh.
//!
//! No Tauri types here, so `cargo test` drives it directly.

use std::fmt;
use std::sync::{Arc, OnceLock};

use dragonfruit_mesh_core::mesh_ops::{scale_axes, unscale_axes};
use dragonfruit_mesh_repair::{IndexedMesh, Vec3};
use dragonfruit_organic_cut::GeodesicSolver;

/// The source mesh an organic cut session was opened on, at the model's scale, and the geodesic
/// solver built from it.
///
/// At scale 1 the session shares the stored mesh it was opened from, so that entry can be
/// dropped as soon as the session is open without copying the mesh.
pub struct OrganicCutSource {
    mesh: Arc<IndexedMesh>,
    scale: [f64; 3],
    solver: OnceLock<GeodesicSolver>,
}

impl OrganicCutSource {
    /// A session on `mesh` scaled by `scale` per axis, so the cut works in printed millimetres.
    pub fn new(mesh: Arc<IndexedMesh>, scale: [f64; 3]) -> Self {
        let mesh = if is_identity(scale) {
            mesh
        } else {
            Arc::new(scale_axes(&mesh, scale))
        };
        Self {
            mesh,
            scale,
            solver: OnceLock::new(),
        }
    }

    /// The source mesh, for the previews that read it.
    pub fn mesh(&self) -> &IndexedMesh {
        &self.mesh
    }

    /// A mesh built on the session's mesh, back at the model's own scale.
    pub fn unscaled_mesh(&self, mesh: IndexedMesh) -> IndexedMesh {
        if is_identity(self.scale) {
            mesh
        } else {
            unscale_axes(&mesh, self.scale)
        }
    }

    /// A point on the session's mesh, back at the model's own scale.
    pub fn unscaled_point(&self, p: Vec3) -> Vec3 {
        let s = self.scale;
        Vec3::new(
            (p.x as f64 / s[0]) as f32,
            (p.y as f64 / s[1]) as f32,
            (p.z as f64 / s[2]) as f32,
        )
    }

    /// What the store counts for this entry: the source mesh. The solver is not counted yet;
    /// it is built on the first seam and holds a refined copy whose size depends on the mesh.
    pub fn byte_len(&self) -> usize {
        self.mesh.positions.len() * 12 + self.mesh.triangles.len() * 12
    }

    /// The geodesic solver for this source, built on first use. Building one is slow, so call
    /// this off the async runtime. Two calls on the same source wait for each other rather than
    /// build the same solver twice.
    pub fn solver(&self) -> &GeodesicSolver {
        self.solver
            .get_or_init(|| GeodesicSolver::build((*self.mesh).clone()))
    }
}

/// Scale 1 on every axis (`isIdentityCutScale`).
fn is_identity(scale: [f64; 3]) -> bool {
    scale == [1.0; 3]
}

impl fmt::Debug for OrganicCutSource {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("OrganicCutSource")
            .field("triangles", &self.mesh.triangles.len())
            .field("solver_built", &self.solver.get().is_some())
            .finish_non_exhaustive()
    }
}
