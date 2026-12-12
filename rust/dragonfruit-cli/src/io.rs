//! Shared CLI utilities for DragonFruit pipeline tools.
//!
//! Provides common I/O functions used across all CLI subcommands:
//! STL loading, bounding box computation, JSON/RLE file read/write.

use std::path::Path;

use serde::{de::DeserializeOwned, Serialize};

use dragonfruit_islands::model::{RleLabels, RleMask};
#[cfg(test)]
use dragonfruit_slicing_engine::geometry::parse_triangles;
use dragonfruit_slicing_engine::geometry::Triangle;

// ---------------------------------------------------------------------------
// Slice job
// ---------------------------------------------------------------------------

/// Builds a slice job from the payload the app hands the native slicer
/// (`toNativeMetadataPayload` in `nativeSlicerBridge.ts`), with the mesh from
/// the input file instead of the app's staging buffer.
///
/// The payload's own fields win, the layer count included. Its mesh transport
/// fields (`output_path`, `mesh_encoding`, `mesh_quantization`) describe the
/// app's buffer and are ignored. A zero `model_triangle_count` means the
/// payload did not know the mesh, and the input file's count is used.
pub fn slice_job_from_json(
    text: &str,
    triangles_xyz: Vec<f32>,
    file_model_triangle_count: u32,
) -> Result<dragonfruit_slicing_engine::types::SliceJobV3, String> {
    let mut value: serde_json::Value =
        serde_json::from_str(text).map_err(|e| format!("Invalid slice job JSON: {e}"))?;
    let object = value
        .as_object_mut()
        .ok_or("The slice job must be a JSON object")?;
    if object.contains_key("triangles_xyz") {
        return Err(
            "The slice job must not carry triangles_xyz; the mesh comes from the input file".into(),
        );
    }
    object.insert("triangles_xyz".into(), serde_json::Value::Array(Vec::new()));
    let mut job: dragonfruit_slicing_engine::types::SliceJobV3 =
        serde_json::from_value(value).map_err(|e| format!("Invalid slice job: {e}"))?;
    job.triangles_xyz = triangles_xyz;
    if job.model_triangle_count == 0 {
        job.model_triangle_count = file_model_triangle_count;
    }
    Ok(job)
}

// ---------------------------------------------------------------------------
// STL Loading
// ---------------------------------------------------------------------------

/// Load a binary STL file and return flat `[x,y,z,...]` triangle vertex data.
pub fn load_binary_stl(path: &Path) -> Result<Vec<f32>, String> {
    let data = std::fs::read(path).map_err(|e| format!("Failed to read STL: {e}"))?;
    if data.len() < 84 {
        return Err("STL file too small (< 84 bytes)".into());
    }

    let num_triangles = u32::from_le_bytes([data[80], data[81], data[82], data[83]]) as usize;
    let expected = 84 + num_triangles * 50;
    if data.len() < expected {
        return Err(format!(
            "STL file truncated: expected {} bytes for {} triangles, got {}",
            expected,
            num_triangles,
            data.len()
        ));
    }

    let mut flat = Vec::with_capacity(num_triangles * 9);
    let mut offset = 84;
    for _ in 0..num_triangles {
        offset += 12; // skip normal
        for _ in 0..3 {
            flat.push(f32::from_le_bytes([
                data[offset],
                data[offset + 1],
                data[offset + 2],
                data[offset + 3],
            ]));
            flat.push(f32::from_le_bytes([
                data[offset + 4],
                data[offset + 5],
                data[offset + 6],
                data[offset + 7],
            ]));
            flat.push(f32::from_le_bytes([
                data[offset + 8],
                data[offset + 9],
                data[offset + 10],
                data[offset + 11],
            ]));
            offset += 12;
        }
        offset += 2; // attribute byte count
    }
    Ok(flat)
}

/// Write raw f32 positions to a binary file (same format as `stage_mesh_binary`).
pub fn write_positions_bin(path: &Path, flat: &[f32]) -> Result<(), String> {
    let bytes: Vec<u8> = flat.iter().flat_map(|f| f.to_le_bytes()).collect();
    std::fs::write(path, &bytes).map_err(|e| format!("Failed to write positions.bin: {e}"))
}

/// Read raw f32 positions from a binary file.
pub fn read_positions_bin(path: &Path) -> Result<Vec<f32>, String> {
    let bytes = std::fs::read(path).map_err(|e| format!("Failed to read positions.bin: {e}"))?;
    if !bytes.len().is_multiple_of(4) {
        return Err(format!(
            "positions.bin size {} not multiple of 4",
            bytes.len()
        ));
    }
    let count = bytes.len() / 4;
    let mut floats = vec![0.0f32; count];
    #[cfg(target_endian = "little")]
    {
        unsafe {
            std::ptr::copy_nonoverlapping(
                bytes.as_ptr(),
                floats.as_mut_ptr() as *mut u8,
                bytes.len(),
            );
        }
    }
    #[cfg(not(target_endian = "little"))]
    {
        for (i, chunk) in bytes.chunks_exact(4).enumerate() {
            floats[i] = f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
        }
    }
    Ok(floats)
}

// ---------------------------------------------------------------------------
// Bounding Box
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, serde::Deserialize)]
pub struct BBox {
    pub min_x: f32,
    pub max_x: f32,
    pub min_y: f32,
    pub max_y: f32,
    pub min_z: f32,
    pub max_z: f32,
}

pub fn compute_bbox(triangles: &[Triangle]) -> BBox {
    let mut bb = BBox {
        min_x: f32::MAX,
        max_x: f32::MIN,
        min_y: f32::MAX,
        max_y: f32::MIN,
        min_z: f32::MAX,
        max_z: f32::MIN,
    };
    for tri in triangles {
        for v in &[tri.a, tri.b, tri.c] {
            bb.min_x = bb.min_x.min(v.x);
            bb.max_x = bb.max_x.max(v.x);
            bb.min_y = bb.min_y.min(v.y);
            bb.max_y = bb.max_y.max(v.y);
            bb.min_z = bb.min_z.min(v.z);
            bb.max_z = bb.max_z.max(v.z);
        }
    }
    bb
}

// ---------------------------------------------------------------------------
// JSON I/O
// ---------------------------------------------------------------------------

pub fn write_json<T: Serialize>(path: &Path, data: &T) -> Result<(), String> {
    let json = serde_json::to_string_pretty(data).map_err(|e| format!("JSON serialize: {e}"))?;
    std::fs::write(path, json).map_err(|e| format!("Failed to write {}: {e}", path.display()))
}

pub fn read_json<T: DeserializeOwned>(path: &Path) -> Result<T, String> {
    let text = std::fs::read_to_string(path)
        .map_err(|e| format!("Failed to read {}: {e}", path.display()))?;
    serde_json::from_str(&text).map_err(|e| format!("JSON parse {}: {e}", path.display()))
}

// ---------------------------------------------------------------------------
// RLE Mask JSON I/O
// ---------------------------------------------------------------------------

/// JSON-serializable representation of RleMask (flat i32 arrays per row).
#[derive(Serialize, serde::Deserialize)]
pub struct RleMaskJson {
    pub width: i32,
    pub height: i32,
    pub rows: Vec<Vec<i32>>,
}

impl From<&RleMask> for RleMaskJson {
    fn from(m: &RleMask) -> Self {
        Self {
            width: m.width,
            height: m.height,
            rows: m
                .rows
                .iter()
                .map(|row| row.iter().flat_map(|r| vec![r.start, r.length]).collect())
                .collect(),
        }
    }
}

impl RleMaskJson {
    pub fn to_rle_mask(&self) -> RleMask {
        use dragonfruit_islands::model::RleRun;
        RleMask {
            width: self.width,
            height: self.height,
            rows: self
                .rows
                .iter()
                .map(|flat| {
                    flat.chunks(2)
                        .map(|c| RleRun {
                            start: c[0],
                            length: c.get(1).copied().unwrap_or(0),
                        })
                        .collect()
                })
                .collect(),
        }
    }
}

pub fn write_rle_mask_json(path: &Path, mask: &RleMask) -> Result<(), String> {
    write_json(path, &RleMaskJson::from(mask))
}

pub fn read_rle_mask_json(path: &Path) -> Result<RleMask, String> {
    let j: RleMaskJson = read_json(path)?;
    Ok(j.to_rle_mask())
}

// ---------------------------------------------------------------------------
// RLE Labels JSON I/O
// ---------------------------------------------------------------------------

#[derive(Serialize, serde::Deserialize)]
pub struct RleLabelsJson {
    pub width: i32,
    pub height: i32,
    pub rows: Vec<Vec<i32>>,
}

impl From<&RleLabels> for RleLabelsJson {
    fn from(l: &RleLabels) -> Self {
        Self {
            width: l.width,
            height: l.height,
            rows: l
                .rows
                .iter()
                .map(|row| {
                    row.iter()
                        .flat_map(|r| vec![r.start, r.length, r.id])
                        .collect()
                })
                .collect(),
        }
    }
}

impl RleLabelsJson {
    pub fn to_rle_labels(&self) -> RleLabels {
        use dragonfruit_islands::model::RleLabelRun;
        RleLabels {
            width: self.width,
            height: self.height,
            rows: self
                .rows
                .iter()
                .map(|flat| {
                    flat.chunks(3)
                        .map(|c| RleLabelRun {
                            start: c[0],
                            length: c.get(1).copied().unwrap_or(0),
                            id: c.get(2).copied().unwrap_or(0),
                        })
                        .collect()
                })
                .collect(),
        }
    }
}

pub fn write_rle_labels_json(path: &Path, labels: &RleLabels) -> Result<(), String> {
    write_json(path, &RleLabelsJson::from(labels))
}

pub fn read_rle_labels_json(path: &Path) -> Result<RleLabels, String> {
    let j: RleLabelsJson = read_json(path)?;
    Ok(j.to_rle_labels())
}

// ---------------------------------------------------------------------------
// STL Export
// ---------------------------------------------------------------------------

/// Write flat `[x,y,z,...]` f32 positions as a binary STL file.
/// Positions must be a multiple of 9 (3 vertices × 3 coords per triangle).
/// Computes face normals via cross product.
pub fn write_binary_stl(path: &Path, positions: &[f32]) -> Result<(), String> {
    if !positions.len().is_multiple_of(9) {
        return Err(format!(
            "Position count {} is not a multiple of 9",
            positions.len()
        ));
    }

    let num_triangles = positions.len() / 9;
    let mut buf = Vec::with_capacity(84 + num_triangles * 50);

    // 80-byte header
    buf.extend_from_slice(&[0u8; 80]);
    buf.extend_from_slice(&(num_triangles as u32).to_le_bytes());

    for t in 0..num_triangles {
        let base = t * 9;
        let ax = positions[base];
        let ay = positions[base + 1];
        let az = positions[base + 2];
        let bx = positions[base + 3];
        let by = positions[base + 4];
        let bz = positions[base + 5];
        let cx = positions[base + 6];
        let cy = positions[base + 7];
        let cz = positions[base + 8];

        // Face normal via cross product
        let ux = bx - ax;
        let uy = by - ay;
        let uz = bz - az;
        let vx = cx - ax;
        let vy = cy - ay;
        let vz = cz - az;
        let nx = uy * vz - uz * vy;
        let ny = uz * vx - ux * vz;
        let nz = ux * vy - uy * vx;
        let len = (nx * nx + ny * ny + nz * nz).sqrt();
        let (nx, ny, nz) = if len > 0.0 {
            (nx / len, ny / len, nz / len)
        } else {
            (0.0, 0.0, 0.0)
        };

        buf.extend_from_slice(&nx.to_le_bytes());
        buf.extend_from_slice(&ny.to_le_bytes());
        buf.extend_from_slice(&nz.to_le_bytes());
        for j in 0..9 {
            buf.extend_from_slice(&positions[base + j].to_le_bytes());
        }
        buf.extend_from_slice(&0u16.to_le_bytes());
    }

    std::fs::write(path, &buf).map_err(|e| format!("Failed to write STL: {e}"))
}

// ---------------------------------------------------------------------------
// 3MF Export
// ---------------------------------------------------------------------------

/// Write flat `[x,y,z,...]` f32 positions as a minimal 3MF file.
/// 3MF is a ZIP containing XML model data. Produces a valid 3MF Core Spec archive.
pub fn write_3mf(path: &Path, positions: &[f32]) -> Result<(), String> {
    use std::io::Write;

    if !positions.len().is_multiple_of(9) {
        return Err(format!(
            "Position count {} is not a multiple of 9",
            positions.len()
        ));
    }

    let num_triangles = positions.len() / 9;

    // Deduplicate vertices for compact 3MF (hash position to index)
    let mut vertices: Vec<[f32; 3]> = Vec::new();
    let mut vertex_map: std::collections::HashMap<[u32; 3], usize> =
        std::collections::HashMap::new();
    let mut tri_indices: Vec<[usize; 3]> = Vec::with_capacity(num_triangles);

    for t in 0..num_triangles {
        let base = t * 9;
        let mut face = [0usize; 3];
        for (v, corner) in face.iter_mut().enumerate() {
            let vb = base + v * 3;
            let key = [
                positions[vb].to_bits(),
                positions[vb + 1].to_bits(),
                positions[vb + 2].to_bits(),
            ];
            let idx = vertex_map.entry(key).or_insert_with(|| {
                let i = vertices.len();
                vertices.push([positions[vb], positions[vb + 1], positions[vb + 2]]);
                i
            });
            *corner = *idx;
        }
        tri_indices.push(face);
    }

    // Build XML model
    let mut model_xml = String::new();
    model_xml.push_str(r#"<?xml version="1.0" encoding="UTF-8"?>
<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
  <resources>
    <object id="1" type="model">
      <mesh>
        <vertices>
"#);
    for v in &vertices {
        model_xml.push_str(&format!(
            "          <vertex x=\"{}\" y=\"{}\" z=\"{}\" />\n",
            v[0], v[1], v[2]
        ));
    }
    model_xml.push_str("        </vertices>\n        <triangles>\n");
    for tri in &tri_indices {
        model_xml.push_str(&format!(
            "          <triangle v1=\"{}\" v2=\"{}\" v3=\"{}\" />\n",
            tri[0], tri[1], tri[2]
        ));
    }
    model_xml.push_str(
        r#"        </triangles>
      </mesh>
    </object>
  </resources>
  <build>
    <item objectid="1" />
  </build>
</model>
"#,
    );

    let content_types = r#"<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml" />
  <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml" />
</Types>
"#;

    let rels = r#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" />
</Relationships>
"#;

    let file = std::fs::File::create(path).map_err(|e| format!("Failed to create 3MF: {e}"))?;
    let mut zip = zip::ZipWriter::new(file);
    let options = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated);

    zip.start_file("[Content_Types].xml", options)
        .map_err(|e| format!("3MF zip: {e}"))?;
    zip.write_all(content_types.as_bytes())
        .map_err(|e| format!("3MF write: {e}"))?;

    zip.start_file("_rels/.rels", options)
        .map_err(|e| format!("3MF zip: {e}"))?;
    zip.write_all(rels.as_bytes())
        .map_err(|e| format!("3MF write: {e}"))?;

    zip.start_file("3D/3dmodel.model", options)
        .map_err(|e| format!("3MF zip: {e}"))?;
    zip.write_all(model_xml.as_bytes())
        .map_err(|e| format!("3MF write: {e}"))?;

    zip.finish().map_err(|e| format!("3MF finalize: {e}"))?;
    Ok(())
}

// ---------------------------------------------------------------------------
// VOXL Loading (V2 binary + ORIG full-res chunk preference)
// ---------------------------------------------------------------------------

/// Helper function to parse binary STL buffer from memory.
pub fn parse_binary_stl_bytes(data: &[u8]) -> Result<Vec<f32>, String> {
    if data.len() < 84 {
        return Err("STL byte buffer too small (< 84 bytes)".into());
    }
    let num_triangles = u32::from_le_bytes([data[80], data[81], data[82], data[83]]) as usize;
    let expected = 84 + num_triangles * 50;
    if data.len() < expected {
        return Err(format!(
            "STL bytes truncated: expected {} bytes for {} triangles, got {}",
            expected,
            num_triangles,
            data.len()
        ));
    }
    let mut flat = Vec::with_capacity(num_triangles * 9);
    let mut offset = 84;
    for _ in 0..num_triangles {
        offset += 12; // skip normal
        for _ in 0..3 {
            flat.push(f32::from_le_bytes([
                data[offset],
                data[offset + 1],
                data[offset + 2],
                data[offset + 3],
            ]));
            flat.push(f32::from_le_bytes([
                data[offset + 4],
                data[offset + 5],
                data[offset + 6],
                data[offset + 7],
            ]));
            flat.push(f32::from_le_bytes([
                data[offset + 8],
                data[offset + 9],
                data[offset + 10],
                data[offset + 11],
            ]));
            offset += 12;
        }
        offset += 2; // attribute byte count
    }
    Ok(flat)
}

/// Check if file starts with VOXL V2 binary header.
pub fn is_voxl_file(path: &Path) -> bool {
    if let Ok(mut file) = std::fs::File::open(path) {
        let mut header = [0u8; 6];
        if std::io::Read::read_exact(&mut file, &mut header).is_ok() && &header[0..4] == b"VOXL" {
            let ver = u16::from_le_bytes([header[4], header[5]]);
            return ver >= 2;
        }
    }
    false
}

/// Load triangles from a VOXL binary file.
///
/// Same resolution as {@link load_voxl}: per model, `ORIG` (full-resolution) over a
/// sidecar file over `MESH` (preview), with the model's placement applied and its
/// baked model/support split honoured. Returns `(positions_f32, used_orig_chunk)`.
pub fn load_voxl_triangles(path: &Path) -> Result<(Vec<f32>, bool), String> {
    let data = std::fs::read(path).map_err(|e| format!("Failed to read VOXL file: {e}"))?;
    if data.len() < 16 {
        return Err("VOXL file too small (< 16 bytes)".into());
    }
    if &data[0..4] != b"VOXL" {
        return Err("Invalid VOXL magic header".into());
    }
    let ver = u16::from_le_bytes([data[4], data[5]]);
    if ver < 2 {
        return Err(unsupported_voxl_version_error(ver));
    }

    let geometry = collect_voxl_geometry(&data, path)?;
    let mut positions = geometry.model;
    positions.extend(geometry.support);
    if positions.is_empty() {
        return Err("No MESH or ORIG geometry chunks found in VOXL file".into());
    }
    Ok((positions, geometry.used_orig))
}

// ---------------------------------------------------------------------------
// Ensure directory exists
// ---------------------------------------------------------------------------

pub fn ensure_dir(path: &Path) -> Result<(), String> {
    std::fs::create_dir_all(path).map_err(|e| format!("Failed to create {}: {e}", path.display()))
}

// ---------------------------------------------------------------------------
// VOXL File Loading & Support Routing
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, serde::Deserialize, serde::Serialize)]
pub struct VoxlOriginalRef {
    #[serde(rename = "fileName")]
    pub file_name: Option<String>,
}

#[derive(Debug, Clone, serde::Deserialize, serde::Serialize)]
pub struct VoxlModelEntry {
    pub id: String,
    pub name: Option<String>,
    pub visible: Option<bool>,
    #[serde(rename = "polygonCount")]
    pub polygon_count: Option<u32>,
    #[serde(rename = "isSupportGeometry")]
    pub is_support_geometry: Option<bool>,
    pub mesh: Option<VoxlMeshRef>,
    #[serde(rename = "originalRef")]
    pub original_ref: Option<VoxlOriginalRef>,
    #[serde(rename = "sourcePath")]
    pub source_path: Option<String>,
    /// Where the model sits on the plate. Absent means identity.
    #[serde(default)]
    pub transform: Option<VoxlModelTransform>,
    /// The model/support split the file was written with, if it had one.
    #[serde(default)]
    pub classification: Option<VoxlClassification>,
}

/// A triple out of a `MODL` entry: a translation in millimetres, a rotation in
/// radians, or a scale factor.
#[derive(Debug, Clone, Copy, Default, serde::Deserialize, serde::Serialize)]
pub struct VoxlVec3 {
    #[serde(default)]
    pub x: f32,
    #[serde(default)]
    pub y: f32,
    #[serde(default)]
    pub z: f32,
}

const UNIT_SCALE: VoxlVec3 = VoxlVec3 {
    x: 1.0,
    y: 1.0,
    z: 1.0,
};

fn unit_scale() -> VoxlVec3 {
    UNIT_SCALE
}

/// A model's placement, in the app's convention: the geometry is centred on its own
/// bounding box, then rotated about the fixed plate axes by `rotation` (extrinsic
/// XYZ, radians — `src/utils/rotation.ts::quaternionFromGlobalEuler`), scaled, and
/// translated by `position`.
#[derive(Debug, Clone, Copy, serde::Deserialize, serde::Serialize)]
pub struct VoxlModelTransform {
    #[serde(default)]
    pub position: VoxlVec3,
    #[serde(default)]
    pub rotation: VoxlVec3,
    #[serde(default = "unit_scale")]
    pub scale: VoxlVec3,
}

impl Default for VoxlModelTransform {
    fn default() -> Self {
        Self {
            position: VoxlVec3::default(),
            rotation: VoxlVec3::default(),
            scale: UNIT_SCALE,
        }
    }
}

#[derive(Debug, Clone, Copy, Default, serde::Deserialize, serde::Serialize)]
pub struct VoxlTriangleCount {
    #[serde(default)]
    pub triangle_count: u64,
}

/// The model/support boundary a VOXL was written with.
///
/// The boundary is a triangle index into the mesh the classifying pass *ended* with,
/// which is `post` — `pre` is the mesh that was sent in. A reader checks `post`
/// against the triangles it holds and ignores the classification otherwise; see
/// `reportAddressesTriangleSoup` on the TypeScript side and
/// `docs/dev/voxl-format-spec.md`.
#[derive(Debug, Clone, Copy, Default, serde::Deserialize, serde::Serialize)]
pub struct VoxlClassification {
    #[serde(default)]
    pub post: VoxlTriangleCount,
    #[serde(default)]
    pub model_triangle_count: Option<u64>,
}

#[derive(Debug, Clone, serde::Deserialize, serde::Serialize)]
pub struct VoxlMeshRef {
    pub mode: Option<String>,
    #[serde(rename = "chunkIndex")]
    pub chunk_index: Option<u16>,
}

#[derive(Debug, Clone)]
pub struct VoxlLoadedMesh {
    pub triangles_xyz: Vec<f32>,
    pub model_triangle_count: usize,
    pub total_triangle_count: usize,
    pub mesh_encoding: String,
}

pub fn load_binary_stl_from_bytes(data: &[u8]) -> Result<Vec<f32>, String> {
    if data.len() < 84 {
        return Err("STL data too small (< 84 bytes)".into());
    }

    let num_triangles = u32::from_le_bytes([data[80], data[81], data[82], data[83]]) as usize;
    let expected = 84 + num_triangles * 50;
    if data.len() < expected {
        return Err(format!(
            "STL data truncated: expected {} bytes for {} triangles, got {}",
            expected,
            num_triangles,
            data.len()
        ));
    }

    let mut flat = Vec::with_capacity(num_triangles * 9);
    let mut offset = 84;
    for _ in 0..num_triangles {
        offset += 12; // skip normal
        for _ in 0..3 {
            flat.push(f32::from_le_bytes([
                data[offset],
                data[offset + 1],
                data[offset + 2],
                data[offset + 3],
            ]));
            flat.push(f32::from_le_bytes([
                data[offset + 4],
                data[offset + 5],
                data[offset + 6],
                data[offset + 7],
            ]));
            flat.push(f32::from_le_bytes([
                data[offset + 8],
                data[offset + 9],
                data[offset + 10],
                data[offset + 11],
            ]));
            offset += 12;
        }
        offset += 2; // attribute byte count
    }
    Ok(flat)
}

pub fn parse_mesh_bytes(data: &[u8]) -> Result<Vec<f32>, String> {
    if data.len() >= 84 {
        let num_triangles = u32::from_le_bytes([data[80], data[81], data[82], data[83]]) as usize;
        let expected_stl = 84 + num_triangles * 50;
        if data.len() == expected_stl
            || (data.len() >= expected_stl && !data.len().is_multiple_of(4))
        {
            return load_binary_stl_from_bytes(data);
        }
    }
    if data.len().is_multiple_of(36) {
        return read_positions_bin_from_bytes(data);
    }
    load_binary_stl_from_bytes(data)
}

pub fn read_positions_bin_from_bytes(bytes: &[u8]) -> Result<Vec<f32>, String> {
    if !bytes.len().is_multiple_of(4) {
        return Err(format!(
            "positions.bin size {} not multiple of 4",
            bytes.len()
        ));
    }
    let count = bytes.len() / 4;
    let mut floats = vec![0.0f32; count];
    #[cfg(target_endian = "little")]
    {
        unsafe {
            std::ptr::copy_nonoverlapping(
                bytes.as_ptr(),
                floats.as_mut_ptr() as *mut u8,
                bytes.len(),
            );
        }
    }
    #[cfg(not(target_endian = "little"))]
    {
        for (i, chunk) in bytes.chunks_exact(4).enumerate() {
            floats[i] = f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
        }
    }
    Ok(floats)
}

/// Error text for a VOXL container below the supported binary floor.
pub const VOXL_V1_UNSUPPORTED: &str = "VOXL V1 (legacy JSON scene) files are no longer supported; \
re-export the scene with a current DragonFruit build to get a VOXL V2 binary container.";

fn unsupported_voxl_version_error(version: u16) -> String {
    format!("Unsupported VOXL binary version {version}. {VOXL_V1_UNSUPPORTED}")
}

pub fn load_voxl(path: &Path) -> Result<VoxlLoadedMesh, String> {
    let data = std::fs::read(path).map_err(|e| format!("Failed to read VOXL file: {e}"))?;
    load_voxl_from_bytes_with_path(&data, path)
}

pub fn load_voxl_from_bytes(data: &[u8]) -> Result<VoxlLoadedMesh, String> {
    load_voxl_from_bytes_with_path(data, Path::new(""))
}

pub fn load_voxl_from_bytes_with_path(data: &[u8], path: &Path) -> Result<VoxlLoadedMesh, String> {
    if data.len() >= 4 && &data[0..4] == b"VOXL" {
        if data.len() >= 6 {
            let ver = u16::from_le_bytes([data[4], data[5]]);
            if ver < 2 {
                return Err(unsupported_voxl_version_error(ver));
            }
        }
        if data.len() >= 16 {
            return load_voxl_v2_from_bytes_with_path(data, path);
        }
        return Err(format!(
            "VOXL binary container is truncated ({} bytes, need at least 16)",
            data.len()
        ));
    }
    Err(format!(
        "Not a VOXL binary container (missing VOXL magic header). {VOXL_V1_UNSUPPORTED}"
    ))
}

struct VoxlChunkHeader {
    tag: [u8; 4],
    index: u16,
    compression: u16,
    offset: usize,
    comp_size: usize,
    raw_size: usize,
}

fn decompress_chunk_bytes(data: &[u8], chunk: &VoxlChunkHeader) -> Result<Vec<u8>, String> {
    if data.len() < chunk.offset + chunk.comp_size {
        return Err("Truncated chunk data in VOXL file".into());
    }
    let slice = &data[chunk.offset..chunk.offset + chunk.comp_size];
    if chunk.compression == 0 {
        Ok(slice.to_vec())
    } else if chunk.compression == 1 {
        let mut decompressed = vec![0u8; chunk.raw_size];
        let mut decompressor = libdeflater::Decompressor::new();
        decompressor
            .zlib_decompress(slice, &mut decompressed)
            .map_err(|e| format!("Decompress chunk failed: {e:?}"))?;
        Ok(decompressed)
    } else {
        Err(format!(
            "Unsupported chunk compression: {}",
            chunk.compression
        ))
    }
}

/// One VOXL's geometry, resolved and in the order the container addresses it: the
/// model triangles, then the support triangles.
struct VoxlGeometry {
    model: Vec<f32>,
    support: Vec<f32>,
    /// Whether any model came from an `ORIG` chunk or a sidecar file rather than from
    /// the decimated `MESH` preview.
    used_orig: bool,
}

fn voxl_chunk_directory(data: &[u8]) -> Result<Vec<VoxlChunkHeader>, String> {
    let chunk_count = u32::from_le_bytes([data[8], data[9], data[10], data[11]]) as usize;
    if data.len() < 16 + chunk_count * 20 {
        return Err("Truncated VOXL header/directory".into());
    }
    let mut chunks = Vec::with_capacity(chunk_count);
    let mut dir_offset = 16;
    for _ in 0..chunk_count {
        let tag = [
            data[dir_offset],
            data[dir_offset + 1],
            data[dir_offset + 2],
            data[dir_offset + 3],
        ];
        let index = u16::from_le_bytes([data[dir_offset + 4], data[dir_offset + 5]]);
        let compression = u16::from_le_bytes([data[dir_offset + 6], data[dir_offset + 7]]);
        let offset = u32::from_le_bytes([
            data[dir_offset + 8],
            data[dir_offset + 9],
            data[dir_offset + 10],
            data[dir_offset + 11],
        ]) as usize;
        let comp_size = u32::from_le_bytes([
            data[dir_offset + 12],
            data[dir_offset + 13],
            data[dir_offset + 14],
            data[dir_offset + 15],
        ]) as usize;
        let raw_size = u32::from_le_bytes([
            data[dir_offset + 16],
            data[dir_offset + 17],
            data[dir_offset + 18],
            data[dir_offset + 19],
        ]) as usize;
        dir_offset += 20;
        chunks.push(VoxlChunkHeader {
            tag,
            index,
            compression,
            offset,
            comp_size,
            raw_size,
        });
    }
    Ok(chunks)
}

/// Where a model's original file lives, when the container references one instead of
/// embedding it.
fn voxl_sidecar_path(model: &VoxlModelEntry, container: &Path) -> Option<std::path::PathBuf> {
    let name = model
        .original_ref
        .as_ref()
        .and_then(|r| r.file_name.as_deref())
        .or(model.source_path.as_deref())?
        .trim();
    if name.is_empty() {
        return None;
    }
    let referenced = Path::new(name);
    Some(if referenced.is_absolute() {
        referenced.to_path_buf()
    } else {
        container
            .parent()
            .unwrap_or_else(|| Path::new(""))
            .join(referenced)
    })
}

/// Place one model's triangles where the file says they sit.
///
/// The app stores a model centred on its own bounding box and renders it at
/// `-centre` with the placement applied, so the local frame here is the soup minus
/// its own bbox centre — a translate of zero for a `MESH` chunk, which the writer
/// already stored centred, and the normalisation an `ORIG` chunk or a sidecar file
/// needs. `rotation` is extrinsic XYZ about the fixed plate axes, matching
/// `quaternionFromGlobalEuler`: rotate about X, then Y, then Z.
fn apply_model_transform(positions: &mut [f32], transform: Option<&VoxlModelTransform>) {
    let Some(transform) = transform else { return };
    let (position, rotation, scale) = (transform.position, transform.rotation, transform.scale);
    let translate = position.x != 0.0 || position.y != 0.0 || position.z != 0.0;
    let rotate = rotation.x != 0.0 || rotation.y != 0.0 || rotation.z != 0.0;
    let rescale = scale.x != 1.0 || scale.y != 1.0 || scale.z != 1.0;
    if !rotate && !rescale {
        if translate {
            for vertex in positions.chunks_exact_mut(3) {
                vertex[0] += position.x;
                vertex[1] += position.y;
                vertex[2] += position.z;
            }
        }
        return;
    }

    let (mut min, mut max) = ([f32::INFINITY; 3], [f32::NEG_INFINITY; 3]);
    for vertex in positions.chunks_exact(3) {
        for axis in 0..3 {
            min[axis] = min[axis].min(vertex[axis]);
            max[axis] = max[axis].max(vertex[axis]);
        }
    }
    let centre = [
        (min[0] + max[0]) * 0.5,
        (min[1] + max[1]) * 0.5,
        (min[2] + max[2]) * 0.5,
    ];

    let (sin_x, cos_x) = rotation.x.sin_cos();
    let (sin_y, cos_y) = rotation.y.sin_cos();
    let (sin_z, cos_z) = rotation.z.sin_cos();

    for vertex in positions.chunks_exact_mut(3) {
        let x = (vertex[0] - centre[0]) * scale.x;
        let y = (vertex[1] - centre[1]) * scale.y;
        let z = (vertex[2] - centre[2]) * scale.z;
        // About X.
        let (y, z) = (y * cos_x - z * sin_x, y * sin_x + z * cos_x);
        // About Y.
        let (x, z) = (x * cos_y + z * sin_y, -x * sin_y + z * cos_y);
        // About Z.
        let (x, y) = (x * cos_z - y * sin_z, x * sin_z + y * cos_z);
        vertex[0] = x + position.x;
        vertex[1] = y + position.y;
        vertex[2] = z + position.z;
    }
}

/// The model/support boundary a model's classification names, if it still addresses
/// the triangles it was loaded with.
///
/// The same rule the TypeScript reader applies (`reportAddressesTriangleSoup`): the
/// boundary is an index into the mesh the classifying pass ended with, so `post` is
/// the count to check, and a boundary that is not strictly inside the mesh splits
/// nothing.
fn voxl_classification_split(
    classification: Option<&VoxlClassification>,
    triangles: usize,
) -> Option<usize> {
    let classification = classification?;
    let boundary = classification.model_triangle_count? as usize;
    if classification.post.triangle_count as usize != triangles
        || boundary == 0
        || boundary >= triangles
    {
        return None;
    }
    Some(boundary)
}

/// Resolve a VOXL container's geometry: one model at a time, `ORIG` over a sidecar
/// over `MESH`, placed by its transform and split by its baked classification.
///
/// Both CLI entry points read VOXL through this, because the second reader of the
/// format is where the two implementations drifted: the triangle order here is the
/// order every other consumer of the file indexes into (a classification boundary, a
/// `MESH` chunk's soup, the AO bake's corner table).
fn collect_voxl_geometry(data: &[u8], path: &Path) -> Result<VoxlGeometry, String> {
    let chunks = voxl_chunk_directory(data)?;
    let modl_chunk = chunks
        .iter()
        .find(|c| &c.tag == b"MODL")
        .ok_or_else(|| "VOXL container missing MODL chunk".to_string())?;
    let modl_raw_bytes = decompress_chunk_bytes(data, modl_chunk)?;
    let modl_json_str = std::str::from_utf8(&modl_raw_bytes)
        .map_err(|e| format!("Invalid UTF-8 in MODL chunk: {e}"))?;
    let models: Vec<VoxlModelEntry> = serde_json::from_str(modl_json_str)
        .map_err(|e| format!("Failed to parse MODL JSON: {e}"))?;

    let mut geometry = VoxlGeometry {
        model: Vec::new(),
        support: Vec::new(),
        used_orig: false,
    };

    for (index, model) in models.iter().enumerate() {
        if !model.visible.unwrap_or(true) {
            continue;
        }
        let chunk_index = model
            .mesh
            .as_ref()
            .and_then(|m| m.chunk_index)
            .unwrap_or(index as u16);
        let is_support = model.is_support_geometry.unwrap_or(false);

        let embedded = chunks
            .iter()
            .find(|c| &c.tag == b"ORIG" && c.index == chunk_index);
        let mut triangles = match embedded {
            Some(chunk) => {
                geometry.used_orig = true;
                parse_mesh_bytes(&decompress_chunk_bytes(data, chunk)?)?
            }
            None => {
                let sidecar = voxl_sidecar_path(model, path).filter(|candidate| candidate.exists());
                match sidecar {
                    Some(sidecar) => {
                        geometry.used_orig = true;
                        load_binary_stl(&sidecar)?
                    }
                    None => match chunks
                        .iter()
                        .find(|c| &c.tag == b"MESH" && c.index == chunk_index)
                    {
                        Some(chunk) => parse_mesh_bytes(&decompress_chunk_bytes(data, chunk)?)?,
                        None => continue,
                    },
                }
            }
        };

        apply_model_transform(&mut triangles, model.transform.as_ref());

        let total = triangles.len() / 9;
        if !is_support {
            if let Some(boundary) = voxl_classification_split(model.classification.as_ref(), total)
            {
                geometry
                    .support
                    .extend_from_slice(&triangles[boundary * 9..]);
                triangles.truncate(boundary * 9);
            }
        }
        if is_support {
            geometry.support.extend(triangles);
        } else {
            geometry.model.extend(triangles);
        }
    }

    Ok(geometry)
}

fn load_voxl_v2_from_bytes_with_path(data: &[u8], path: &Path) -> Result<VoxlLoadedMesh, String> {
    let geometry = collect_voxl_geometry(data, path)?;
    let model_triangle_count = geometry.model.len() / 9;
    let mut triangles_xyz = geometry.model;
    triangles_xyz.extend(geometry.support);
    let total_triangle_count = triangles_xyz.len() / 9;
    let mesh_encoding = if geometry.used_orig {
        "voxl_orig"
    } else {
        "voxl_mesh"
    };

    Ok(VoxlLoadedMesh {
        triangles_xyz,
        model_triangle_count,
        total_triangle_count,
        mesh_encoding: mesh_encoding.to_string(),
    })
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use dragonfruit_islands::model::{RleLabelRun, RleRun};
    use proptest::prelude::*;
    use std::path::PathBuf;

    /// RAII temp directory — cleaned up on drop (even on panic).
    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
            let n = COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let dir =
                std::env::temp_dir().join(format!("df-cli-test-{}-{}", std::process::id(), n));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn join(&self, name: &str) -> PathBuf {
            self.0.join(name)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    // -- Positions binary roundtrip --

    #[test]
    fn positions_bin_roundtrip_basic() {
        let dir = TempDir::new();
        let path = dir.join("pos.bin");
        let data = vec![1.0f32, 2.0, 3.0, 4.5, -1.0, 0.0];
        write_positions_bin(&path, &data).unwrap();
        let back = read_positions_bin(&path).unwrap();
        assert_eq!(data, back);
    }

    proptest! {
        #[test]
        fn positions_bin_roundtrip_prop(data in proptest::collection::vec(-1000.0f32..1000.0, 0..300)) {
            let dir = TempDir::new();
            let path = dir.join("pos_prop.bin");
            write_positions_bin(&path, &data).unwrap();
            let back = read_positions_bin(&path).unwrap();
            prop_assert_eq!(data, back);
        }
    }

    // -- RleMask JSON roundtrip --

    #[test]
    fn rle_mask_json_roundtrip_basic() {
        let dir = TempDir::new();
        let path = dir.join("mask.json");
        let mask = RleMask {
            width: 10,
            height: 3,
            rows: vec![
                vec![
                    RleRun {
                        start: 2,
                        length: 3,
                    },
                    RleRun {
                        start: 7,
                        length: 2,
                    },
                ],
                vec![],
                vec![RleRun {
                    start: 0,
                    length: 10,
                }],
            ],
        };
        write_rle_mask_json(&path, &mask).unwrap();
        let back = read_rle_mask_json(&path).unwrap();
        assert_eq!(mask, back);
    }

    // Strategy: generate valid RleMask with sorted non-overlapping runs
    fn rle_mask_strategy() -> impl Strategy<Value = RleMask> {
        (1..50i32, 1..50i32).prop_flat_map(|(w, h)| {
            let w2 = w;
            proptest::collection::vec(
                proptest::collection::vec((0..w2 as usize, 1..w2.max(2) as usize), 0..5).prop_map(
                    move |raw_runs| {
                        let mut runs = Vec::new();
                        let mut x = 0i32;
                        for (offset, len) in raw_runs {
                            let start = x + offset as i32;
                            if start >= w2 {
                                break;
                            }
                            let length = (len as i32).min(w2 - start);
                            if length <= 0 {
                                continue;
                            }
                            runs.push(RleRun { start, length });
                            x = start + length;
                        }
                        runs
                    },
                ),
                h as usize,
            )
            .prop_map(move |rows| RleMask {
                width: w,
                height: h,
                rows,
            })
        })
    }

    proptest! {
        #[test]
        fn rle_mask_json_roundtrip_prop(mask in rle_mask_strategy()) {
            let dir = TempDir::new();
            let path = dir.join("mask_prop.json");
            write_rle_mask_json(&path, &mask).unwrap();
            let back = read_rle_mask_json(&path).unwrap();
            prop_assert_eq!(mask, back);
        }
    }

    // -- RleLabels JSON roundtrip --

    #[test]
    fn rle_labels_json_roundtrip_basic() {
        let dir = TempDir::new();
        let path = dir.join("labels.json");
        let labels = RleLabels {
            width: 10,
            height: 2,
            rows: vec![
                vec![
                    RleLabelRun {
                        start: 1,
                        length: 3,
                        id: 1,
                    },
                    RleLabelRun {
                        start: 6,
                        length: 2,
                        id: 2,
                    },
                ],
                vec![RleLabelRun {
                    start: 0,
                    length: 5,
                    id: 1,
                }],
            ],
        };
        write_rle_labels_json(&path, &labels).unwrap();
        let back = read_rle_labels_json(&path).unwrap();
        assert_eq!(labels, back);
    }

    proptest! {
        #[test]
        fn rle_labels_json_roundtrip_prop(
            width in 1..50i32,
            height in 1..20i32,
            num_runs in 0..5usize,
        ) {
            let rows: Vec<Vec<RleLabelRun>> = (0..height).map(|_| {
                let mut runs = Vec::new();
                let mut x = 0i32;
                for id in 1..=num_runs as i32 {
                    let start = x + 1;
                    if start >= width { break; }
                    let length = 1.min(width - start);
                    runs.push(RleLabelRun { start, length, id });
                    x = start + length;
                }
                runs
            }).collect();
            let labels = RleLabels { width, height, rows };

            let dir = TempDir::new();
            let path = dir.join("labels_prop.json");
            write_rle_labels_json(&path, &labels).unwrap();
            let back = read_rle_labels_json(&path).unwrap();
            prop_assert_eq!(labels, back);
        }
    }

    // -- BBox computation --

    #[test]
    fn bbox_single_triangle() {
        let flat = vec![0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0];
        let tris = parse_triangles(&flat);
        let bb = compute_bbox(&tris);
        assert_eq!(bb.min_x, 0.0);
        assert_eq!(bb.max_x, 1.0);
        assert_eq!(bb.min_y, 0.0);
        assert_eq!(bb.max_y, 1.0);
        assert_eq!(bb.min_z, 0.0);
        assert_eq!(bb.max_z, 0.0);
    }

    // -- JSON generic roundtrip --

    #[test]
    fn json_roundtrip_generic() {
        let dir = TempDir::new();
        let path = dir.join("test.json");
        let data = serde_json::json!({"a": 1, "b": [2, 3], "c": "hello"});
        write_json(&path, &data).unwrap();
        let back: serde_json::Value = read_json(&path).unwrap();
        assert_eq!(data, back);
    }

    // -- Error handling --

    #[test]
    fn read_nonexistent_file_returns_error() {
        let result = read_positions_bin(Path::new("/nonexistent/positions.bin"));
        assert!(result.is_err());
    }

    #[test]
    fn load_stl_too_small_returns_error() {
        let dir = TempDir::new();
        let path = dir.join("tiny.stl");
        std::fs::write(&path, b"too small").unwrap();
        let result = load_binary_stl(&path);
        assert!(result.is_err());
    }

    // -- STL write roundtrip --

    #[test]
    fn stl_write_roundtrip() {
        let positions = vec![
            0.0f32, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0,
            1.0,
        ];
        let dir = TempDir::new();
        let path = dir.join("rt.stl");
        write_binary_stl(&path, &positions).unwrap();
        let back = load_binary_stl(&path).unwrap();
        assert_eq!(positions.len(), back.len());
        for (a, b) in positions.iter().zip(back.iter()) {
            assert!((a - b).abs() < 1e-6, "{} != {}", a, b);
        }
    }

    #[test]
    fn stl_write_rejects_non_multiple_of_9() {
        let dir = TempDir::new();
        let result = write_binary_stl(&dir.join("bad.stl"), &[1.0, 2.0]);
        assert!(result.is_err());
    }

    proptest! {
        #[test]
        fn stl_roundtrip_prop(positions in proptest::collection::vec(-100.0f32..100.0, 0..90)
            .prop_map(|mut v| { v.truncate(v.len() / 9 * 9); v }))
        {
            if positions.is_empty() { return Ok(()); }
            let dir = TempDir::new();
            let path = dir.join("stl_prop.stl");
            write_binary_stl(&path, &positions).unwrap();
            let back = load_binary_stl(&path).unwrap();
            prop_assert_eq!(positions.len(), back.len());
            for (a, b) in positions.iter().zip(back.iter()) {
                prop_assert!((a - b).abs() < 1e-5, "{} != {}", a, b);
            }
        }
    }

    // -- 3MF write --

    #[test]
    fn write_3mf_produces_valid_zip() {
        let positions = vec![0.0f32, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0];
        let dir = TempDir::new();
        let path = dir.join("test.3mf");
        write_3mf(&path, &positions).unwrap();
        let file = std::fs::File::open(&path).unwrap();
        let mut zip = zip::ZipArchive::new(file).unwrap();
        assert!(zip.by_name("[Content_Types].xml").is_ok());
        assert!(zip.by_name("_rels/.rels").is_ok());
        assert!(zip.by_name("3D/3dmodel.model").is_ok());
    }

    #[test]
    fn write_3mf_contains_correct_counts() {
        let positions = vec![
            0.0f32, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0,
            1.0,
        ];
        let dir = TempDir::new();
        let path = dir.join("test2.3mf");
        write_3mf(&path, &positions).unwrap();
        let file = std::fs::File::open(&path).unwrap();
        let mut zip = zip::ZipArchive::new(file).unwrap();
        let mut model = String::new();
        std::io::Read::read_to_string(&mut zip.by_name("3D/3dmodel.model").unwrap(), &mut model)
            .unwrap();
        // 2 triangles
        assert_eq!(model.matches("<triangle ").count(), 2);
        // vertices (deduplicated: 6 input verts but some may share coords)
        assert!(model.matches("<vertex ").count() >= 4);
    }

    #[test]
    fn write_3mf_rejects_non_multiple_of_9() {
        let dir = TempDir::new();
        let result = write_3mf(&dir.join("bad.3mf"), &[1.0, 2.0]);
        assert!(result.is_err());
    }

    proptest! {
        #[test]
        fn write_3mf_valid_zip_prop(positions in proptest::collection::vec(-100.0f32..100.0, 0..90)
            .prop_map(|mut v| { v.truncate(v.len() / 9 * 9); v }))
        {
            if positions.is_empty() { return Ok(()); }
            let dir = TempDir::new();
            let path = dir.join("3mf_prop.3mf");
            write_3mf(&path, &positions).unwrap();
            let file = std::fs::File::open(&path).unwrap();
            let zip = zip::ZipArchive::new(file).unwrap();
            prop_assert!(zip.len() >= 3);
        }
    }

    // -- Inspect archive (ZIP) --

    #[test]
    fn inspect_nanodlp_archive() {
        // Create a fake nanodlp archive with 3 PNGs + manifest
        let dir = TempDir::new();
        let path = dir.join("test.nanodlp");

        let file = std::fs::File::create(&path).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        let opts = zip::write::SimpleFileOptions::default();

        // 3 layer PNGs
        for i in 1..=3 {
            zip.start_file(format!("{}.png", i), opts).unwrap();
            std::io::Write::write_all(&mut zip, b"fake png data").unwrap();
        }

        // manifest
        zip.start_file("manifest.json", opts).unwrap();
        std::io::Write::write_all(&mut zip, br#"{"layers":3,"format":"nanodlp"}"#).unwrap();

        zip.finish().unwrap();

        // Now inspect
        let file = std::fs::File::open(&path).unwrap();
        let mut archive = zip::ZipArchive::new(file).unwrap();

        assert_eq!(archive.len(), 4); // 3 PNGs + manifest

        let mut layer_count = 0u32;
        for i in 0..archive.len() {
            if let Ok(entry) = archive.by_index(i) {
                if entry.name().expect("ZIP entry name").ends_with(".png") {
                    layer_count += 1;
                }
            }
        }
        assert_eq!(layer_count, 3);
    }

    // -- 3MF inspect --

    #[test]
    fn inspect_3mf_archive() {
        let positions = vec![0.0f32, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0];
        let dir = TempDir::new();
        let path = dir.join("test.3mf");
        write_3mf(&path, &positions).unwrap();

        let file = std::fs::File::open(&path).unwrap();
        let archive = zip::ZipArchive::new(file).unwrap();
        assert!(archive.len() >= 3);
    }

    // -- STL → 3MF → inspect roundtrip --

    #[test]
    fn stl_to_3mf_inspect_roundtrip() {
        let positions = vec![
            0.0f32, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0,
            1.0,
        ];
        let dir = TempDir::new();

        // Write STL
        let stl_path = dir.join("test.stl");
        write_binary_stl(&stl_path, &positions).unwrap();

        // Read STL back
        let back = load_binary_stl(&stl_path).unwrap();
        assert_eq!(positions.len(), back.len());

        // Write as 3MF
        let mf_path = dir.join("test.3mf");
        write_3mf(&mf_path, &back).unwrap();

        // Inspect 3MF
        let file = std::fs::File::open(&mf_path).unwrap();
        let mut archive = zip::ZipArchive::new(file).unwrap();

        // Should have model with 2 triangles
        let mut model = String::new();
        std::io::Read::read_to_string(
            &mut archive.by_name("3D/3dmodel.model").unwrap(),
            &mut model,
        )
        .unwrap();
        assert_eq!(model.matches("<triangle ").count(), 2);
        drop(archive); // release file handle before TempDir cleanup
    }

    // -- Format version passthrough --

    #[test]
    fn slice_job_format_version_field() {
        // Verify SliceJobV3 accepts format_version
        use dragonfruit_slicing_engine::types::SliceJobV3;

        let job_json = r#"{
            "output_format": ".ctb",
            "source_width_px": 100, "source_height_px": 100,
            "width_px": 100, "height_px": 100,
            "build_width_mm": 50, "build_depth_mm": 50,
            "layer_height_mm": 0.05, "total_layers": 10,
            "triangles_xyz": [],
            "metadata_json": "{}",
            "format_version": "v5enc",
            "minimum_aa_alpha_percent": 5.0
        }"#;

        let job: SliceJobV3 = serde_json::from_str(job_json).unwrap();
        assert_eq!(job.format_version, Some("v5enc".to_string()));
        assert!((job.minimum_aa_alpha_percent - 5.0).abs() < 0.01);
    }

    #[test]
    fn slice_job_format_version_defaults_to_none() {
        use dragonfruit_slicing_engine::types::SliceJobV3;

        let job_json = r#"{
            "output_format": ".nanodlp",
            "source_width_px": 100, "source_height_px": 100,
            "width_px": 100, "height_px": 100,
            "build_width_mm": 50, "build_depth_mm": 50,
            "layer_height_mm": 0.05, "total_layers": 10,
            "triangles_xyz": [],
            "metadata_json": "{}"
        }"#;

        let job: SliceJobV3 = serde_json::from_str(job_json).unwrap();
        assert_eq!(job.format_version, None);
        assert!(job.minimum_aa_alpha_percent >= 0.0);
    }

    // -- Slice job from the app's payload --

    /// The shape `toNativeMetadataPayload` emits, mesh transport fields included.
    const APP_JOB: &str = r#"{
        "output_format": ".ctb", "format_version": "v5enc", "output_path": null,
        "source_width_px": 120, "source_height_px": 80, "width_px": 40, "height_px": 80,
        "x_packing_mode": "rgb8_div3", "png_compression_strategy": "balanced",
        "anti_aliasing_level": "8x", "anti_aliasing_mode": "Vertical2",
        "blur_brush_radius_px": 2, "blur_brush_kernel": "gaussian",
        "blur_brush_sigma_x": 0.5, "blur_brush_sigma_y": 0.5,
        "z_blur_radius_layers": 1, "z_blur_kernel": "box", "z_blur_sigma": 0.5,
        "aa_on_supports": false,
        "support_halo_enabled": true, "support_halo_radius_px": 4,
        "support_halo_radius_mm": 0.18, "support_halo_inverse_scale_percent": 125.0,
        "support_halo_max_intensity_percent": 65.0, "support_halo_profile": "exponential",
        "support_halo_scope": "tips_only", "support_halo_max_tip_diameter_mm": 0.9,
        "minimum_aa_alpha_percent": 35,
        "mirror_x": true, "mirror_y": false,
        "z_blend_look_back": 5, "z_blend_minimum_alpha_percent": 35, "z_blend_max_alpha_percent": 90,
        "z_blend_custom_lut": [0, 120, 255], "zaa_kernel": "perturb", "zaa_pattern": "halton",
        "model_triangle_count": 0, "container_compression_level": 3,
        "build_width_mm": 60, "build_depth_mm": 40, "layer_height_mm": 0.05, "total_layers": 123,
        "export_thumbnail_png_base64": null, "mesh_encoding": "raw_f32", "mesh_quantization": null,
        "metadata_json": "{\"version\":2}",
        "dither_enabled": false, "dither_bit_depth": null, "dither_device_gamma": 2.2
    }"#;

    #[test]
    fn slice_job_from_json_keeps_every_field_the_app_sends() {
        let job = slice_job_from_json(APP_JOB, vec![0.0; 18], 2).unwrap();
        assert_eq!(job.output_format, ".ctb");
        assert_eq!(job.format_version.as_deref(), Some("v5enc"));
        assert_eq!(job.x_packing_mode, "rgb8_div3");
        assert_eq!((job.width_px, job.height_px), (40, 80));
        assert_eq!(job.anti_aliasing_mode, "Vertical2");
        assert!(job.support_halo_enabled);
        assert_eq!(job.support_halo_radius_px, 4);
        assert!((job.support_halo_radius_mm - 0.18).abs() < 1e-4);
        assert!((job.support_halo_inverse_scale_percent - 125.0).abs() < 1e-4);
        assert!((job.support_halo_max_intensity_percent - 65.0).abs() < 1e-4);
        assert_eq!(job.support_halo_profile, "exponential");
        assert_eq!(job.support_halo_scope, "tips_only");
        assert!((job.support_halo_max_tip_diameter_mm - 0.9).abs() < 1e-4);
        assert_eq!(job.z_blend_look_back, 5);
        assert_eq!(
            job.z_blend_custom_lut.as_deref(),
            Some(&[0u8, 120, 255][..])
        );
        assert_eq!(job.zaa_pattern.as_deref(), Some("halton"));
        assert_eq!(job.container_compression_level, 3);
        assert_eq!(job.total_layers, 123, "the payload's layer count wins");
        assert!(job.mirror_x);
        assert_eq!(job.metadata_json, "{\"version\":2}");
        assert_eq!(job.triangles_xyz.len(), 18);
        assert_eq!(job.model_triangle_count, 2, "zero means the file's count");
    }

    #[test]
    fn slice_job_from_json_keeps_a_known_model_triangle_count() {
        let text = APP_JOB.replace("\"model_triangle_count\": 0", "\"model_triangle_count\": 1");
        let job = slice_job_from_json(&text, vec![0.0; 18], 2).unwrap();
        assert_eq!(job.model_triangle_count, 1);
    }

    #[test]
    fn slice_job_from_json_refuses_inline_triangles() {
        let text = APP_JOB.replacen('{', "{ \"triangles_xyz\": [0,0,0,0,0,0,0,0,0],", 1);
        let err = slice_job_from_json(&text, Vec::new(), 0).unwrap_err();
        assert!(err.contains("triangles_xyz"), "{err}");
    }

    #[test]
    fn slice_job_from_json_reports_a_missing_field() {
        let err = slice_job_from_json(r#"{ "output_format": ".ctb" }"#, Vec::new(), 0).unwrap_err();
        assert!(err.starts_with("Invalid slice job"), "{err}");
    }

    #[test]
    fn voxl_load_rejects_legacy_v1_json_scene() {
        // Shape of a pre-release V1 JSON scene; no VOXL magic anywhere.
        let voxl_json = serde_json::json!({
            "version": 1,
            "models": [
                {
                    "id": "m1",
                    "visible": true,
                    "isSupportGeometry": false,
                    "mesh": { "mode": "base64-raw", "dataBase64": "AAAAAA==" }
                }
            ]
        })
        .to_string();

        let err = load_voxl_from_bytes(voxl_json.as_bytes()).unwrap_err();
        assert!(err.contains("Not a VOXL binary container"), "{err}");
        assert!(err.contains("VOXL V1"), "{err}");
        assert!(err.contains("no longer supported"), "{err}");
    }

    #[test]
    fn voxl_load_names_the_version_of_a_binary_below_the_floor() {
        // Magic present but version 1: the legacy binary/JSON hybrid the old
        // reader used to probe.
        let mut data = Vec::new();
        data.extend_from_slice(b"VOXL");
        data.extend_from_slice(&1u16.to_le_bytes());
        data.extend_from_slice(&[0u8; 10]);

        let err = load_voxl_from_bytes(&data).unwrap_err();
        assert!(err.contains("Unsupported VOXL binary version 1"), "{err}");
        assert!(err.contains("VOXL V1"), "{err}");

        // Same version through the triangles entry point.
        let dir = TempDir::new();
        let path = dir.join("v1.voxl");
        std::fs::write(&path, &data).unwrap();
        let err = load_voxl_triangles(&path).unwrap_err();
        assert!(err.contains("Unsupported VOXL binary version 1"), "{err}");
        assert!(
            !is_voxl_file(&path),
            "V1 must not be accepted as a VOXL file"
        );
    }

    #[test]
    fn voxl_load_rejects_a_truncated_binary_header() {
        let data = b"VOXL\x02\x00\x00\x00";
        let err = load_voxl_from_bytes(data).unwrap_err();
        assert!(err.contains("truncated"), "{err}");
    }

    #[test]
    fn voxl_v2_priority_and_classification_loading() {
        // Let's create two meshes
        // Tri 1 (model): z=1.0. 9 floats = 36 bytes. We will use raw positions binary (since parse_mesh_bytes accepts it if multiple of 36)
        let tri1_xyz = vec![0.0f32, 0.0, 1.0, 1.0, 0.0, 1.0, 0.0, 1.0, 1.0];
        let mut tri1_bytes = Vec::new();
        for &f in &tri1_xyz {
            tri1_bytes.extend_from_slice(&f.to_le_bytes());
        }

        // Tri 2 (support): z=5.0. 36 bytes.
        let tri2_xyz = vec![0.0f32, 0.0, 5.0, 1.0, 0.0, 5.0, 0.0, 1.0, 5.0];
        let mut tri2_bytes = Vec::new();
        for &f in &tri2_xyz {
            tri2_bytes.extend_from_slice(&f.to_le_bytes());
        }

        // MODL JSON
        let modl_json = serde_json::json!([
            {
                "id": "m1",
                "visible": true,
                "isSupportGeometry": false,
                "mesh": { "chunkIndex": 0 }
            },
            {
                "id": "s1",
                "visible": true,
                "isSupportGeometry": true,
                "mesh": { "chunkIndex": 1 }
            }
        ])
        .to_string();
        let modl_bytes = modl_json.into_bytes();

        // Let's assemble a VOXL V2 file.
        // We have 3 chunks: MODL (index 0), MESH (index 0), MESH (index 1)
        // Chunks layout:
        // Header: 16 bytes
        // Directory: 3 chunks * 20 bytes = 60 bytes
        // Total header/dir: 76 bytes
        let modl_offset = 76;
        let modl_len = modl_bytes.len();
        let mesh0_offset = modl_offset + modl_len;
        let mesh0_len = tri1_bytes.len();
        let mesh1_offset = mesh0_offset + mesh0_len;
        let mesh1_len = tri2_bytes.len();

        let mut data = Vec::new();
        data.extend_from_slice(b"VOXL"); // magic
        data.extend_from_slice(&2u16.to_le_bytes()); // version
        data.extend_from_slice(&0u16.to_le_bytes()); // flags
        data.extend_from_slice(&3u32.to_le_bytes()); // chunk count
        data.extend_from_slice(&0u32.to_le_bytes()); // reserved

        // Chunk 1: MODL, index 0, compression 0
        data.extend_from_slice(b"MODL");
        data.extend_from_slice(&0u16.to_le_bytes());
        data.extend_from_slice(&0u16.to_le_bytes());
        data.extend_from_slice(&(modl_offset as u32).to_le_bytes());
        data.extend_from_slice(&(modl_len as u32).to_le_bytes());
        data.extend_from_slice(&(modl_len as u32).to_le_bytes());

        // Chunk 2: MESH, index 0, compression 0
        data.extend_from_slice(b"MESH");
        data.extend_from_slice(&0u16.to_le_bytes());
        data.extend_from_slice(&0u16.to_le_bytes());
        data.extend_from_slice(&(mesh0_offset as u32).to_le_bytes());
        data.extend_from_slice(&(mesh0_len as u32).to_le_bytes());
        data.extend_from_slice(&(mesh0_len as u32).to_le_bytes());

        // Chunk 3: MESH, index 1, compression 0
        data.extend_from_slice(b"MESH");
        data.extend_from_slice(&1u16.to_le_bytes());
        data.extend_from_slice(&0u16.to_le_bytes());
        data.extend_from_slice(&(mesh1_offset as u32).to_le_bytes());
        data.extend_from_slice(&(mesh1_len as u32).to_le_bytes());
        data.extend_from_slice(&(mesh1_len as u32).to_le_bytes());

        // Append payloads
        data.extend_from_slice(&modl_bytes);
        data.extend_from_slice(&tri1_bytes);
        data.extend_from_slice(&tri2_bytes);

        // Load V2 mesh and check classification
        let voxl = load_voxl_from_bytes(&data).unwrap();
        assert_eq!(voxl.model_triangle_count, 1);
        assert_eq!(voxl.total_triangle_count, 2);
        assert_eq!(voxl.mesh_encoding, "voxl_mesh");
        // Model tri first (z=1.0)
        assert_eq!(voxl.triangles_xyz[2], 1.0);
        // Support tri second (z=5.0)
        assert_eq!(voxl.triangles_xyz[11], 5.0);
    }

    /// A container with one `MODL` and one `MESH` chunk, both uncompressed.
    fn voxl_v2_container(modl_json: &str, mesh: &[u8]) -> Vec<u8> {
        let modl = modl_json.as_bytes();
        let modl_offset = 16 + 2 * 20;
        let mesh_offset = modl_offset + modl.len();
        let mut data = Vec::new();
        data.extend_from_slice(b"VOXL");
        data.extend_from_slice(&3u16.to_le_bytes());
        data.extend_from_slice(&0u16.to_le_bytes());
        data.extend_from_slice(&2u32.to_le_bytes());
        data.extend_from_slice(&0u32.to_le_bytes());
        for (tag, offset, len) in [
            (b"MODL", modl_offset, modl.len()),
            (b"MESH", mesh_offset, mesh.len()),
        ] {
            data.extend_from_slice(tag);
            data.extend_from_slice(&0u16.to_le_bytes());
            data.extend_from_slice(&0u16.to_le_bytes());
            data.extend_from_slice(&(offset as u32).to_le_bytes());
            data.extend_from_slice(&(len as u32).to_le_bytes());
            data.extend_from_slice(&(len as u32).to_le_bytes());
        }
        data.extend_from_slice(modl);
        data.extend_from_slice(mesh);
        data
    }

    /// Two raw triangles (positions.bin layout), one at z=1 and one at z=5.
    fn two_triangle_soup() -> Vec<u8> {
        let mut bytes = Vec::new();
        for xyz in [
            [0.0f32, 0.0, 1.0, 1.0, 0.0, 1.0, 0.0, 1.0, 1.0],
            [0.0, 0.0, 5.0, 1.0, 0.0, 5.0, 0.0, 1.0, 5.0],
        ] {
            for f in xyz {
                bytes.extend_from_slice(&f.to_le_bytes());
            }
        }
        bytes
    }

    #[test]
    fn voxl_v2_applies_the_model_transform_before_the_bake_boundary() {
        // A quarter turn about Z, then 10 mm along X. The soup's bbox centre is
        // (0.5, 0.5, 3), so the first corner lands at (10.5, -0.5, -2): the first
        // triangle's z=1 becomes z=-2, and its x=0 becomes x=10.5.
        let modl = serde_json::json!([{
            "id": "m1",
            "visible": true,
            "isSupportGeometry": false,
            "mesh": { "chunkIndex": 0 },
            "transform": {
                "position": { "x": 10.0, "y": 0.0, "z": 0.0 },
                "rotation": { "x": 0.0, "y": 0.0, "z": std::f32::consts::FRAC_PI_2 },
                "scale": { "x": 1.0, "y": 1.0, "z": 1.0 }
            },
            "classification": {
                "pre": { "triangle_count": 4 },
                "post": { "triangle_count": 2 },
                "model_triangle_count": 1
            }
        }])
        .to_string();

        let voxl = load_voxl_from_bytes(&voxl_v2_container(&modl, &two_triangle_soup())).unwrap();

        assert_eq!(voxl.total_triangle_count, 2);
        assert_eq!(
            voxl.model_triangle_count, 1,
            "the baked boundary splits the mesh"
        );
        let first = &voxl.triangles_xyz[0..3];
        assert!((first[0] - 10.5).abs() < 1e-5, "x was {}", first[0]);
        assert!((first[1] + 0.5).abs() < 1e-5, "y was {}", first[1]);
        assert!((first[2] + 2.0).abs() < 1e-5, "z was {}", first[2]);
        // The support tail carries the same placement: a quarter turn about Z leaves
        // z alone, so the second triangle stays at z=5 minus the centre = +2.
        assert!((voxl.triangles_xyz[11] - 2.0).abs() < 1e-5);
        assert!((voxl.triangles_xyz[9] - 10.5).abs() < 1e-5);
    }

    #[test]
    fn voxl_v2_ignores_a_classification_that_does_not_address_the_payload() {
        // `post` says three triangles; the payload has two. The boundary describes a
        // different mesh, so nothing is split and every triangle stays model.
        let modl = serde_json::json!([{
            "id": "m1",
            "visible": true,
            "mesh": { "chunkIndex": 0 },
            "classification": {
                "pre": { "triangle_count": 3 },
                "post": { "triangle_count": 3 },
                "model_triangle_count": 1
            }
        }])
        .to_string();

        let voxl = load_voxl_from_bytes(&voxl_v2_container(&modl, &two_triangle_soup())).unwrap();

        assert_eq!(voxl.total_triangle_count, 2);
        assert_eq!(voxl.model_triangle_count, 2);
    }
}
