//! Native mesh export (STL / 3MF): the scene written from resident model meshes placed by
//! their world matrices, and inline meshes already in world space, one part at a time, so no
//! world-space copy of the whole scene is ever built.

use std::io::{BufWriter, Write};

use dragonfruit_mesh_core::assembly::{for_each_export_part, ExportPart};
use dragonfruit_mesh_core::mesh::Vec3;
use dragonfruit_mesh_core::three::Mat4;
use serde::Deserialize;

use crate::mesh_store::{self, MeshStore};

/// One part of an export, in scene order.
#[derive(Debug, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ExportPartJson {
    /// A model's resident mesh and its world matrix; left in the store.
    Resident { mesh_id: String, matrix: Mat4 },
    /// A mesh already in world space, uploaded for this export; dropped once read.
    Inline { mesh_id: String },
}

impl ExportPartJson {
    fn mesh_id(&self) -> &str {
        match self {
            ExportPartJson::Resident { mesh_id, .. } | ExportPartJson::Inline { mesh_id } => {
                mesh_id
            }
        }
    }
}

/// Writes the parts to `dest_path` as `format` (`stl` or `3mf`). Every id is read under one
/// lock; a missing one fails with `mesh-store/missing` naming each, and nothing is dropped.
pub fn export_parts(
    store: &MeshStore,
    parts: &[ExportPartJson],
    dest_path: &str,
    format: &str,
) -> Result<(), String> {
    let write: fn(&[ExportPart<'_>], &str) -> Result<(), String> = match format {
        "stl" => write_binary_stl,
        "3mf" => write_3mf,
        _ => return Err(format!("Unsupported export format: {format}")),
    };
    let ids: Vec<&str> = parts.iter().map(ExportPartJson::mesh_id).collect();
    let meshes = store.get_indexed_many(&ids)?;
    let inline: Vec<&str> = parts
        .iter()
        .filter(|part| matches!(part, ExportPartJson::Inline { .. }))
        .map(ExportPartJson::mesh_id)
        .collect();
    store.drop_ids(&inline);
    let export: Vec<ExportPart<'_>> = parts
        .iter()
        .zip(&meshes)
        .map(|(part, mesh)| match part {
            ExportPartJson::Resident { matrix, .. } => ExportPart::Resident {
                mesh,
                matrix: *matrix,
            },
            ExportPartJson::Inline { .. } => ExportPart::Inline { mesh },
        })
        .collect();
    log::info!(
        "[export_mesh_file] {} parts, {} triangles → {format} → {dest_path}",
        export.len(),
        meshes
            .iter()
            .map(|mesh| mesh.triangles.len())
            .sum::<usize>(),
    );
    write(&export, dest_path)
}

/// Writes the scene to a mesh file (binary STL or compressed 3MF). `partsJson` is the
/// `ExportPartJson` list; returns `destPath`.
#[tauri::command]
pub async fn export_mesh_file(
    parts_json: String,
    dest_path: String,
    format: String,
) -> Result<String, String> {
    let parts: Vec<ExportPartJson> =
        serde_json::from_str(&parts_json).map_err(|e| format!("Invalid export parts JSON: {e}"))?;
    tauri::async_runtime::spawn_blocking(move || {
        export_parts(mesh_store::global(), &parts, &dest_path, &format)?;
        Ok(dest_path)
    })
    .await
    .map_err(|e| format!("export task panicked: {e}"))?
}

/// The mesh of an export part, without its placement.
fn part_mesh<'a>(part: &ExportPart<'a>) -> &'a dragonfruit_mesh_core::mesh::IndexedMesh {
    match part {
        ExportPart::Resident { mesh, .. } | ExportPart::Inline { mesh } => mesh,
    }
}

/// Binary STL: one facet per triangle, its corners read through the index.
fn write_binary_stl(parts: &[ExportPart<'_>], dest_path: &str) -> Result<(), String> {
    let file =
        std::fs::File::create(dest_path).map_err(|e| format!("Failed creating STL file: {e}"))?;
    let mut w = BufWriter::with_capacity(256 * 1024, file);
    let stl_err = |e: std::io::Error| format!("STL write: {e}");

    let triangle_count: usize = parts
        .iter()
        .map(|part| part_mesh(part).triangles.len())
        .sum();
    // 80-byte header (all zeros)
    w.write_all(&[0u8; 80]).map_err(stl_err)?;
    w.write_all(&(triangle_count as u32).to_le_bytes())
        .map_err(stl_err)?;

    let mut result = Ok(());
    for_each_export_part(parts, |positions, triangles, _| {
        if result.is_ok() {
            result = write_stl_facets(&mut w, positions, triangles).map_err(stl_err);
        }
    });
    result?;
    w.flush().map_err(|e| format!("STL flush: {e}"))?;
    Ok(())
}

fn write_stl_facets(
    w: &mut impl Write,
    positions: &[Vec3],
    triangles: &[[u32; 3]],
) -> std::io::Result<()> {
    for triangle in triangles {
        let [v0, v1, v2] = triangle.map(|index| positions[index as usize]);
        let (v0x, v0y, v0z) = (v0.x, v0.y, v0.z);
        let (v1x, v1y, v1z) = (v1.x, v1.y, v1.z);
        let (v2x, v2y, v2z) = (v2.x, v2.y, v2.z);

        // Face normal = cross(v1 - v0, v2 - v0), normalized
        let e1x = v1x - v0x;
        let e1y = v1y - v0y;
        let e1z = v1z - v0z;
        let e2x = v2x - v0x;
        let e2y = v2y - v0y;
        let e2z = v2z - v0z;
        let mut nx = e1y * e2z - e1z * e2y;
        let mut ny = e1z * e2x - e1x * e2z;
        let mut nz = e1x * e2y - e1y * e2x;
        let len = (nx * nx + ny * ny + nz * nz).sqrt();
        if len > 1e-30 {
            let inv = 1.0 / len;
            nx *= inv;
            ny *= inv;
            nz *= inv;
        }

        for value in [nx, ny, nz, v0x, v0y, v0z, v1x, v1y, v1z, v2x, v2y, v2z] {
            w.write_all(&value.to_le_bytes())?;
        }
        // Attribute byte count
        w.write_all(&0u16.to_le_bytes())?;
    }
    Ok(())
}

/// A 3MF file (DEFLATE-compressed ZIP): every part's vertices once, then the triangles'
/// indices offset by their part's first vertex.
///
/// The `zip` crate handles DEFLATE compression, CRC32, and central directory
/// bookkeeping.  XML text for vertex/triangle tags compresses ~10–20× with
/// DEFLATE, so the resulting 3MF is typically smaller than the equivalent
/// binary STL.
fn write_3mf(parts: &[ExportPart<'_>], dest_path: &str) -> Result<(), String> {
    use zip::write::SimpleFileOptions;
    use zip::{CompressionMethod, ZipWriter};

    let file =
        std::fs::File::create(dest_path).map_err(|e| format!("Failed creating 3MF file: {e}"))?;
    // Large outer buffer so 4 MB compressed chunks land on disk efficiently.
    let buf_writer = BufWriter::with_capacity(4 * 1024 * 1024, file);
    let mut zip = ZipWriter::new(buf_writer);
    let zip_err = |e: std::io::Error| format!("3MF zip: {e}");

    // Level 1 = fastest deflate. Repetitive XML (vertex/triangle tags) still
    // compresses 5–8× even at level 1, so output size stays reasonable while
    // the compressor runs ~5× faster than the default level 6.
    let deflate_opts = SimpleFileOptions::default()
        .compression_method(CompressionMethod::Deflated)
        .compression_level(Some(1));

    // ── [Content_Types].xml ──
    zip.start_file("[Content_Types].xml", deflate_opts)
        .map_err(|e| format!("3MF zip: {e}"))?;
    zip.write_all(
        b"<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
          <Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\">\
          <Default Extension=\"rels\" ContentType=\"application/vnd.openxmlformats-package.relationships+xml\"/>\
          <Default Extension=\"model\" ContentType=\"application/vnd.ms-package.3dmanufacturing-3dmodel+xml\"/>\
          </Types>",
    )
    .map_err(zip_err)?;

    // ── _rels/.rels ──
    zip.start_file("_rels/.rels", deflate_opts)
        .map_err(|e| format!("3MF zip: {e}"))?;
    zip.write_all(
        b"<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
          <Relationships xmlns=\"http://schemas.openxmlformats.org/package/2006/relationships\">\
          <Relationship Target=\"/3D/3dmodel.model\" Id=\"rel0\" \
          Type=\"http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel\"/>\
          </Relationships>",
    )
    .map_err(zip_err)?;

    // ── 3D/3dmodel.model ──
    // XML accumulates in a 4 MB chunk and goes to DEFLATE in bulk: one compressor
    // call per vertex or triangle costs >1000× the calls.
    zip.start_file("3D/3dmodel.model", deflate_opts)
        .map_err(|e| format!("3MF zip: {e}"))?;

    const CHUNK: usize = 4 * 1024 * 1024;
    let mut buf: Vec<u8> = Vec::with_capacity(CHUNK + 512);

    buf.extend_from_slice(
        b"<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
          <model unit=\"millimeter\" xml:lang=\"en-US\" \
          xmlns=\"http://schemas.microsoft.com/3dmanufacturing/core/2015/02\">\
          <resources><object id=\"1\" type=\"model\"><mesh><vertices>",
    );

    // ── Vertices ──
    let mut result = Ok(());
    for_each_export_part(parts, |positions, _, _| {
        for p in positions {
            if result.is_err() {
                return;
            }
            write!(
                buf,
                "<vertex x=\"{:.4}\" y=\"{:.4}\" z=\"{:.4}\"/>",
                p.x, p.y, p.z
            )
            .unwrap();
            // Flush every ~4 MB so we never hold more than one chunk in memory.
            if buf.len() >= CHUNK {
                result = zip.write_all(&buf);
                buf.clear();
            }
        }
    });
    result.map_err(zip_err)?;

    buf.extend_from_slice(b"</vertices><triangles>");

    // ── Triangles ──
    let mut base = 0u32;
    for part in parts {
        let mesh = part_mesh(part);
        for [a, b, c] in &mesh.triangles {
            let (a, b, c) = (a + base, b + base, c + base);
            write!(buf, "<triangle v1=\"{a}\" v2=\"{b}\" v3=\"{c}\"/>").unwrap();
            if buf.len() >= CHUNK {
                zip.write_all(&buf).map_err(zip_err)?;
                buf.clear();
            }
        }
        base += mesh.positions.len() as u32;
    }

    buf.extend_from_slice(
        b"</triangles></mesh></object></resources>\
          <build><item objectid=\"1\"/></build></model>",
    );
    zip.write_all(&buf).map_err(zip_err)?;

    zip.finish().map_err(|e| format!("3MF zip finish: {e}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mesh_store::{Entry, Owner};
    use dragonfruit_mesh_core::mesh::IndexedMesh;
    use dragonfruit_mesh_core::three::{apply_matrix4, compose};
    use std::sync::Arc;

    fn model() -> IndexedMesh {
        IndexedMesh {
            positions: vec![
                Vec3::new(0.0, 0.0, 0.0),
                Vec3::new(1.5, 0.0, 0.25),
                Vec3::new(0.0, 2.0, -1.0),
                Vec3::new(0.3, 0.7, 1.9),
            ],
            triangles: vec![[0, 1, 2], [0, 2, 3], [1, 3, 2]],
        }
    }

    fn supports() -> IndexedMesh {
        IndexedMesh {
            positions: vec![
                Vec3::new(5.0, 5.0, 5.0),
                Vec3::new(6.0, 5.0, 5.0),
                Vec3::new(5.0, 6.0, 5.0),
            ],
            triangles: vec![[0, 1, 2]],
        }
    }

    fn placed(mesh: &IndexedMesh, e: &Mat4) -> IndexedMesh {
        IndexedMesh {
            positions: mesh
                .positions
                .iter()
                .map(|p| {
                    let [x, y, z] = apply_matrix4(e, p.x as f64, p.y as f64, p.z as f64);
                    Vec3::new(x as f32, y as f32, z as f32)
                })
                .collect(),
            triangles: mesh.triangles.clone(),
        }
    }

    /// Two resident parts (one mirrored) around an inline part, written part by part, give the
    /// same file as the scene's world mesh written whole.
    #[test]
    fn a_streamed_export_writes_the_bytes_of_the_whole_world_mesh() {
        let store = MeshStore::new(1 << 20);
        let owner = Owner::Frontend("export-test".into());
        let model_id = store.put(owner.clone(), Entry::Indexed(Arc::new(model())));
        let mirrored = compose(
            [10.0, -3.5, 2.0],
            [0.2, -0.4, 0.1, 0.8774964387392122],
            [-1.25, 1.0, 0.5],
        );
        let shifted = compose([0.0, 0.0, 1.0], [0.0, 0.0, 0.0, 1.0], [1.0, 1.0, 1.0]);
        let world = dragonfruit_mesh_core::mesh_ops::concat(&[
            &placed(&model(), &mirrored),
            &supports(),
            &placed(&model(), &shifted),
        ]);
        let dir = std::env::temp_dir().join(format!("df-export-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();

        for format in ["stl", "3mf"] {
            let inline_id = store.put(owner.clone(), Entry::Indexed(Arc::new(supports())));
            let parts = vec![
                ExportPartJson::Resident {
                    mesh_id: model_id.clone(),
                    matrix: mirrored,
                },
                ExportPartJson::Inline {
                    mesh_id: inline_id.clone(),
                },
                ExportPartJson::Resident {
                    mesh_id: model_id.clone(),
                    matrix: shifted,
                },
            ];
            let streamed = dir.join(format!("streamed.{format}"));
            export_parts(&store, &parts, streamed.to_str().unwrap(), format).unwrap();
            let whole = dir.join(format!("whole.{format}"));
            let write = if format == "stl" {
                write_binary_stl
            } else {
                write_3mf
            };
            write(
                &[ExportPart::Inline { mesh: &world }],
                whole.to_str().unwrap(),
            )
            .unwrap();

            assert_eq!(
                std::fs::read(&streamed).unwrap(),
                std::fs::read(&whole).unwrap()
            );
            assert_eq!(store.get(&inline_id).unwrap_err().code(), "unknown");
            assert!(store.get_indexed(&model_id).is_ok());
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn missing_parts_are_named_and_nothing_is_dropped() {
        let store = MeshStore::new(1 << 20);
        let inline_id = store.put(
            Owner::Frontend("export-test".into()),
            Entry::Indexed(Arc::new(supports())),
        );
        let parts: Vec<ExportPartJson> = serde_json::from_str(&format!(
            r#"[{{"kind":"resident","meshId":"m999","matrix":[1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1]}},
                {{"kind":"inline","meshId":"{inline_id}"}}]"#
        ))
        .unwrap();
        let err = export_parts(&store, &parts, "/nonexistent/out.stl", "stl").unwrap_err();
        assert_eq!(err, "mesh-store/missing: m999");
        assert!(store.get_indexed(&inline_id).is_ok());
    }
}
