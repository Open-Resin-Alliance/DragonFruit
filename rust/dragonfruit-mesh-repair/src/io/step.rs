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
//! The deflection is the slicer's, not a CAD viewer's: 0.05 mm is below what
//! the printer can resolve and keeps a 150 mm part around twenty thousand
//! triangles.

use std::path::Path;
use std::sync::{LazyLock, Mutex};

use occt_wasm::OcctKernel;

use crate::core::mesh::{IndexedMesh, Vec3};
use crate::MeshRepairError;

/// Chord tolerance for the tessellation, in millimetres.
const LINEAR_DEFLECTION_MM: f64 = 0.05;
/// Angle between neighbouring mesh edges along a curve, in radians.
const ANGULAR_DEFLECTION_RAD: f64 = 0.5;

/// The OpenCASCADE kernel is expensive to instantiate (the WebAssembly module
/// is compiled on first use), so it is created once per process and reused.
static OCCT_KERNEL: LazyLock<Result<Mutex<OcctKernel>, String>> = LazyLock::new(|| {
    OcctKernel::new()
        .map(Mutex::new)
        .map_err(|error| error.to_string())
});

fn options() -> stepmesh::Options {
    stepmesh::Options {
        linear_deflection: LINEAR_DEFLECTION_MM,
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

/// One body per placed solid when `stepmesh` reads the file, one body of every
/// face OpenCASCADE can mesh when it does not. A file neither reader can mesh
/// is refused with both reasons rather than imported with missing faces.
pub fn parse_bytes(bytes: &[u8]) -> Result<Vec<IndexedMesh>, MeshRepairError> {
    let stepmesh_error = match stepmesh::read_step(bytes, &options()) {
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
    match occt_bodies(bytes) {
        Ok(bodies) => Ok(bodies),
        Err(occt_error) => Err(MeshRepairError::Parse(format!(
            "STEP: {stepmesh_error}; {occt_error}"
        ))),
    }
}

/// Mesh the file with the OpenCASCADE kernel, keeping no shape between calls.
fn occt_bodies(bytes: &[u8]) -> Result<Vec<IndexedMesh>, String> {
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
            .tessellate(shape, LINEAR_DEFLECTION_MM, ANGULAR_DEFLECTION_RAD)
            .map_err(|error| format!("OpenCASCADE: {error}"))
    })();
    let _ = kernel.release_all();
    let mesh = outcome?;

    let mut soup = Vec::with_capacity(mesh.indices.len() * 3);
    for index in &mesh.indices {
        let at = *index as usize * 3;
        soup.extend_from_slice(&mesh.positions[at..at + 3]);
    }
    if soup.is_empty() {
        return Err("OpenCASCADE: the file has no faces to draw".to_string());
    }
    Ok(vec![IndexedMesh::from_triangle_soup(
        &soup,
        super::DEFAULT_MERGE_EPSILON,
    )])
}

fn merge_bodies(bodies: &mut [IndexedMesh]) -> IndexedMesh {
    let mut merged = IndexedMesh::default();
    for body in bodies.iter() {
        let offset = merged.positions.len() as u32;
        merged.positions.extend_from_slice(&body.positions);
        merged
            .triangles
            .extend(body.triangles.iter().map(|[a, b, c]| {
                [a + offset, b + offset, c + offset]
            }));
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
        assert!(bodies[0].triangles.len() > 0);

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
        assert!(counts.values().all(|count| *count == 1), "each directed edge used once");
        for ((from, to), _) in counts.iter() {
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
        let bodies = occt_bodies(BOX_STEP).unwrap();
        assert_eq!(bodies.len(), 1);
        assert!(bodies[0].triangles.len() > 0);
    }
}
