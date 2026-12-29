//! STEP (ISO 10303-21) import.
//!
//! A STEP stores a B-rep, not triangles, so it has to be tessellated on the
//! way in. Two readers do that, in this order:
//!
//! 1. `stepmesh`, whose result is watertight or an error. Most parts exported
//!    by a CAD tool take this path, in millimetres whatever the file's units.
//! 2. OpenCASCADE, compiled to WebAssembly and loaded through `wasmtime`, when
//!    `stepmesh` refuses: assemblies, surface models, and faces it cannot lay
//!    out. This is the reader that draws whatever the file contains rather
//!    than refusing it.
//!
//! The quality is the caller's choice (Import Defaults → STEP quality): the
//! defaults are a 0.01 mm chord and a 0.1 rad angle between neighbouring edges,
//! fine enough that a curved face reads as curved rather than as facets.

use std::path::Path;
use std::sync::{LazyLock, Mutex};

use occt_wasm::OcctKernel;

use crate::core::mesh::{IndexedMesh, Vec3};
use crate::MeshRepairError;

/// Tessellation quality for STEP import.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct StepTolerance {
    /// Largest distance between the mesh and the exact surface, in millimetres.
    pub linear_mm: f64,
    /// Largest angle between neighbouring mesh edges along a curve, in radians.
    pub angular_rad: f64,
}

impl StepTolerance {
    /// Values a caller supplied, clamped to a range a tessellator can honour; a
    /// non-positive or non-finite value takes the default on its own axis.
    pub fn new(linear_mm: f64, angular_rad: f64) -> Self {
        let default = Self::default();
        Self {
            linear_mm: if linear_mm.is_finite() && linear_mm > 0.0 {
                linear_mm.clamp(0.001, 1.0)
            } else {
                default.linear_mm
            },
            angular_rad: if angular_rad.is_finite() && angular_rad > 0.0 {
                angular_rad.clamp(0.01, 1.0)
            } else {
                default.angular_rad
            },
        }
    }
}

impl Default for StepTolerance {
    fn default() -> Self {
        Self {
            linear_mm: 0.01,
            angular_rad: 0.1,
        }
    }
}

/// The OpenCASCADE kernel is expensive to instantiate (the WebAssembly module
/// is compiled on first use), so it is created once per process and reused.
static OCCT_KERNEL: LazyLock<Result<Mutex<OcctKernel>, String>> = LazyLock::new(|| {
    OcctKernel::new()
        .map(Mutex::new)
        .map_err(|error| error.to_string())
});

fn options(tolerance: StepTolerance) -> stepmesh::Options {
    stepmesh::Options {
        linear_deflection: tolerance.linear_mm,
        angular_deflection: tolerance.angular_rad,
        ..stepmesh::Options::default()
    }
}

/// Whether a file's first bytes are a STEP exchange structure.
///
/// The bytes route has no file name, so the header is the only format signal;
/// a BOM and leading whitespace are legal before `ISO-10303-21`.
pub fn is_step_bytes(bytes: &[u8]) -> bool {
    let head = &bytes[..bytes.len().min(64)];
    String::from_utf8_lossy(head)
        .trim_start_matches('\u{feff}')
        .trim_start()
        .starts_with("ISO-10303-21")
}

pub fn load(path: &Path) -> Result<IndexedMesh, MeshRepairError> {
    let bytes = std::fs::read(path)?;
    let mut bodies = parse_bytes(&bytes)?;
    Ok(if bodies.len() > 1 {
        merge_bodies(&mut bodies)
    } else {
        bodies.pop().unwrap_or_default()
    })
}

pub fn load_bodies(path: &Path) -> Result<Vec<IndexedMesh>, MeshRepairError> {
    parse_bytes(&std::fs::read(path)?)
}

pub fn load_bodies_with(
    path: &Path,
    tolerance: StepTolerance,
) -> Result<Vec<IndexedMesh>, MeshRepairError> {
    parse_bytes_with(&std::fs::read(path)?, tolerance)
}

/// One body per placed solid when `stepmesh` reads the file, one body of every
/// face OpenCASCADE can mesh when it does not. A file neither reader can mesh
/// is refused with both reasons rather than imported with missing faces.
pub fn parse_bytes(bytes: &[u8]) -> Result<Vec<IndexedMesh>, MeshRepairError> {
    parse_bytes_with(bytes, StepTolerance::default())
}

pub fn parse_bytes_with(
    bytes: &[u8],
    tolerance: StepTolerance,
) -> Result<Vec<IndexedMesh>, MeshRepairError> {
    let tolerance = StepTolerance::new(tolerance.linear_mm, tolerance.angular_rad);
    let stepmesh_error = match stepmesh::read_step(bytes, &options(tolerance)) {
        Ok(mesh) => {
            let bodies: Vec<IndexedMesh> = mesh
                .solids
                .iter()
                .filter(|solid| !solid.triangles.is_empty())
                .map(|solid| IndexedMesh {
                    positions: solid
                        .positions
                        .iter()
                        .map(|[x, y, z]| Vec3::new(*x as f32, *y as f32, *z as f32))
                        .collect(),
                    triangles: solid.triangles.clone(),
                })
                .collect();
            if !bodies.is_empty() {
                return Ok(bodies);
            }
            "the file has no solid bodies".to_string()
        }
        Err(error) => error.to_string(),
    };

    log::info!("[step] stepmesh refused the file ({stepmesh_error}); retrying with OpenCASCADE");
    match occt_bodies(bytes, tolerance) {
        Ok(bodies) => Ok(bodies),
        Err(occt_error) => Err(MeshRepairError::Parse(format!(
            "STEP: {stepmesh_error}; {occt_error}"
        ))),
    }
}

/// Mesh the file with the OpenCASCADE kernel, keeping no shape between calls.
fn occt_bodies(bytes: &[u8], tolerance: StepTolerance) -> Result<Vec<IndexedMesh>, String> {
    let text = String::from_utf8_lossy(bytes);
    let kernel = OCCT_KERNEL
        .as_ref()
        .map_err(|error| format!("OpenCASCADE unavailable: {error}"))?;
    let mut kernel = kernel
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());

    let outcome = (|| {
        let shape = kernel
            .import_step(&text)
            .map_err(|error| format!("OpenCASCADE: {error}"))?;
        kernel
            .tessellate(shape, tolerance.linear_mm, tolerance.angular_rad)
            .map_err(|error| format!("OpenCASCADE: {error}"))
    })();
    let _ = kernel.release_all();
    let mesh = outcome?;

    if mesh.indices.is_empty() {
        return Err("OpenCASCADE: the file has no faces to draw".to_string());
    }
    let corner = |i: usize| {
        let at = mesh.indices[i] as usize * 3;
        Vec3::new(
            mesh.positions[at],
            mesh.positions[at + 1],
            mesh.positions[at + 2],
        )
    };
    Ok(vec![IndexedMesh::weld_corners(
        mesh.indices.len(),
        corner,
        super::DEFAULT_MERGE_EPSILON,
    )])
}

fn merge_bodies(bodies: &mut [IndexedMesh]) -> IndexedMesh {
    let mut merged = IndexedMesh::default();
    for body in bodies.iter() {
        let offset = merged.positions.len() as u32;
        merged.positions.extend_from_slice(&body.positions);
        merged.triangles.extend(
            body.triangles
                .iter()
                .map(|[a, b, c]| [a + offset, b + offset, c + offset]),
        );
    }
    merged
}

#[cfg(test)]
mod tests {
    use super::*;

    const BOX_STEP: &[u8] = include_bytes!("../../tests/fixtures/step/box.step");

    #[test]
    fn a_box_imports_as_one_closed_solid() {
        let bodies = parse_bytes(BOX_STEP).unwrap();
        assert_eq!(bodies.len(), 1);
        assert!(!bodies[0].triangles.is_empty());

        let mesh = &bodies[0];
        let edge_use = |triangles: &[[u32; 3]]| {
            let mut counts: std::collections::HashMap<(u32, u32), i32> =
                std::collections::HashMap::new();
            for [a, b, c] in triangles {
                for (from, to) in [(*a, *b), (*b, *c), (*c, *a)] {
                    *counts.entry((from, to)).or_default() += 1;
                }
            }
            counts
        };
        let counts = edge_use(&mesh.triangles);
        assert!(
            counts.values().all(|count| *count == 1),
            "each directed edge used once"
        );
        for (from, to) in counts.keys() {
            assert_eq!(counts.get(&(*to, *from)), Some(&1), "reverse edge present");
        }
    }

    #[test]
    fn the_extension_dispatches_to_the_step_loader() {
        let path = std::env::temp_dir().join(format!("df-step-{}.step", std::process::id()));
        std::fs::write(&path, BOX_STEP).unwrap();

        let bodies = crate::io::load_mesh_bodies_from_path(&path).unwrap();
        assert_eq!(bodies.len(), 1);
        let single = crate::io::load_mesh_from_path(&path).unwrap();
        let _ = std::fs::remove_file(&path);
        assert_eq!(single.triangles.len(), bodies[0].triangles.len());
    }

    #[test]
    fn the_tolerance_falls_back_and_clamps() {
        let default = StepTolerance::default();
        assert_eq!(StepTolerance::new(0.0, 0.0), default);
        assert_eq!(StepTolerance::new(f64::NAN, f64::INFINITY), default);
        assert_eq!(
            StepTolerance::new(0.0001, 0.001),
            StepTolerance::new(0.001, 0.01)
        );
        assert_eq!(StepTolerance::new(10.0, 10.0), StepTolerance::new(1.0, 1.0));
        assert_eq!(
            StepTolerance::new(0.02, 0.2),
            StepTolerance {
                linear_mm: 0.02,
                angular_rad: 0.2
            }
        );
    }

    #[test]
    fn the_header_is_recognised_through_a_bom() {
        let mut bytes = "\u{feff}\n  ".as_bytes().to_vec();
        bytes.extend_from_slice(BOX_STEP);
        assert!(is_step_bytes(&bytes));
        assert!(!is_step_bytes(b"solid cube\nfacet normal 0 0 1\n"));
    }

    /// The OpenCASCADE fallback, on the same box. Its WebAssembly module takes
    /// minutes to compile in a debug build, so this runs only when asked for.
    #[test]
    #[ignore = "compiles the OpenCASCADE WebAssembly module; run with --release"]
    fn the_fallback_meshes_a_box() {
        let bodies = occt_bodies(BOX_STEP, StepTolerance::default()).unwrap();
        assert_eq!(bodies.len(), 1);
        assert!(!bodies[0].triangles.is_empty());
    }
}
