//! `FormatEncoder` adapters for sideloaded plugin encoders.
//!
//! The engine's encoder registry knows compiled-in formats. This module gives it
//! one adapter per output extension a sideloaded package declares, and the
//! adapter forwards a whole job to the plugin process through the runtime.
//!
//! What the adapter does *not* do: stream RLE or raw masks. It asks the engine
//! for PNG layers (the trait's default) because that is the contract the protocol
//! ships today; a format that needs masks is a protocol addition, not a flag.

use std::fs::File;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use dragonfruit_plugin_package as package;
use dragonfruit_plugin_sdk as sdk;
use dragonfruit_slicing_engine::encoders::registry;
use dragonfruit_slicing_engine::encoders::{FormatEncoder, RawMaskStreamEncoder, RleStreamEncoder};
use dragonfruit_slicing_engine::rle::RleRun;
use dragonfruit_slicing_engine::types::{LayerAreaStatsV3, RenderedLayersV3, SliceJobV3};
use dragonfruit_slicing_engine::SlicerV3Error;

use crate::plugin_sideload;
use crate::plugin_sideload_runtime;

/// RLE slots are sized for a full-width layer of single-pixel runs, and capped:
/// a 12K layer is 60 KB of runs, so a megabyte is generous.
const RLE_SLOT_BYTES: u32 = 1024 * 1024;
/// One raw mask byte per source pixel; a 12K layer is ~86 MB, so the cap is the
/// largest layer the ring will map rather than a policy.
const RAW_MASK_SLOT_CAP_BYTES: u64 = 256 * 1024 * 1024;
/// Keep the control-frame job small. Larger geometry travels as raw `f32`
/// little-endian in a temp file, with its path in `trianglesPath`; the SDK's
/// control frame cap is 64 MiB, and an 833k-triangle job is ~141 MiB of JSON.
const GEOMETRY_JSON_LIMIT_BYTES: usize = 4 * 1024 * 1024;
static NEXT_GEOMETRY: AtomicU64 = AtomicU64::new(1);

fn write_geometry_file(triangles: &[f32]) -> Result<PathBuf, SlicerV3Error> {
    let path = std::env::temp_dir().join(format!(
        "dragonfruit-encoder-geometry-{}-{}.f32",
        std::process::id(),
        NEXT_GEOMETRY.fetch_add(1, Ordering::Relaxed),
    ));
    let mut file = File::create(&path).map_err(|error: std::io::Error| {
        SlicerV3Error::ExternalEncoder(format!("geometry file: {error}"))
    })?;
    let mut buffer = Vec::with_capacity(64 * 1024);
    for value in triangles {
        buffer.extend_from_slice(&value.to_le_bytes());
        if buffer.len() >= 64 * 1024 {
            file.write_all(&buffer).map_err(|error: std::io::Error| {
                SlicerV3Error::ExternalEncoder(format!("geometry file: {error}"))
            })?;
            buffer.clear();
        }
    }
    if !buffer.is_empty() {
        file.write_all(&buffer).map_err(|error: std::io::Error| {
            SlicerV3Error::ExternalEncoder(format!("geometry file: {error}"))
        })?;
    }
    file.flush().map_err(|error: std::io::Error| {
        SlicerV3Error::ExternalEncoder(format!("geometry file: {error}"))
    })?;
    Ok(path)
}

/// The job value a sideloaded encoder receives. Small geometry stays inline;
/// large geometry is written beside it and referenced by `trianglesPath`.
fn plugin_job_json(
    job: &SliceJobV3,
) -> Result<(serde_json::Value, Option<PathBuf>), SlicerV3Error> {
    let geometry_bytes = job
        .triangles_xyz
        .len()
        .saturating_mul(std::mem::size_of::<f32>());
    if geometry_bytes <= GEOMETRY_JSON_LIMIT_BYTES {
        return Ok((
            serde_json::to_value(job).map_err(|error| SlicerV3Error::Json(error.to_string()))?,
            None,
        ));
    }

    let geometry_path = write_geometry_file(&job.triangles_xyz)?;
    let mut inline = job.clone();
    inline.triangles_xyz.clear();
    let mut value = match serde_json::to_value(&inline) {
        Ok(value) => value,
        Err(error) => {
            let _ = std::fs::remove_file(&geometry_path);
            return Err(SlicerV3Error::Json(error.to_string()));
        }
    };
    if let Some(object) = value.as_object_mut() {
        object.insert(
            "trianglesPath".to_string(),
            serde_json::Value::String(geometry_path.to_string_lossy().into_owned()),
        );
    }
    Ok((value, Some(geometry_path)))
}

fn cleanup_geometry(path: &Option<PathBuf>) {
    if let Some(path) = path {
        let _ = std::fs::remove_file(path);
    }
}

pub struct SideloadedEncoder {
    root: PathBuf,
    manifest: package::Manifest,
    /// What the package asked for per layer: runs, a PNG or a raw mask.
    layer_kind: package::LayerKind,
    /// The format asked the engine for per-layer area stats.
    requires_area_stats: bool,
    /// The format can carry one image stream per resin tank.
    multi_tank: bool,
    /// `FormatEncoder::output_format` returns `&'static str`, and a package's
    /// extension is not a compile-time constant, so the name is interned once at
    /// startup. The count is bounded by the installed formats (a handful), the
    /// leak happens before the first slice, and it never grows at runtime. The
    /// alternative is changing the engine trait and every compiled-in encoder,
    /// which is a worse trade for one string per format.
    output_format: &'static str,
}

impl SideloadedEncoder {
    fn new(
        root: PathBuf,
        manifest: package::Manifest,
        extension: &str,
        layer_kind: package::LayerKind,
        requires_area_stats: bool,
        multi_tank: bool,
    ) -> Self {
        Self {
            root,
            manifest,
            layer_kind,
            requires_area_stats,
            multi_tank,
            output_format: Box::leak(extension.to_string().into_boxed_str()),
        }
    }
}

/// The streaming shape: the engine rasterises straight to runs and hands each
/// layer over as it is produced, so nothing has to hold a whole image.
struct SideloadedRleSink {
    session: Option<plugin_sideload_runtime::EncodeSession>,
    /// Reused between layers: the run stream is copied into the ring or the pipe
    /// anyway, so the intermediate buffer must not be reallocated per layer.
    wire: Vec<u8>,
    /// The package declared that it can store one stream per tank.
    multi_tank: bool,
    /// Large job geometry written beside the control channel; removed with the
    /// sink so an aborted slice does not leave a multi-megabyte temp file.
    geometry_path: Option<PathBuf>,
}

impl Drop for SideloadedRleSink {
    fn drop(&mut self) {
        cleanup_geometry(&self.geometry_path);
    }
}

impl SideloadedRleSink {
    fn send_runs(
        &mut self,
        tank: u32,
        layer_index: u32,
        runs: Vec<RleRun>,
    ) -> Result<(), SlicerV3Error> {
        let Some(session) = self.session.as_mut() else {
            return Err(SlicerV3Error::ExternalEncoder(
                "the encode session already ended".to_string(),
            ));
        };
        self.wire.clear();
        sdk::write_runs(runs.iter().map(|run| (run.length, run.value)), &mut self.wire);
        session
            .send_layer(sdk::SlotKind::Rle, tank, layer_index, &self.wire)
            .map_err(SlicerV3Error::ExternalEncoder)?;
        Ok(())
    }

}

impl RleStreamEncoder for SideloadedRleSink {
    fn consume_rle_layer(
        &mut self,
        layer_index: u32,
        runs: Vec<RleRun>,
    ) -> Result<(), SlicerV3Error> {
        self.send_runs(0, layer_index, runs)
    }

    fn supports_multi_tank(&self) -> bool {
        self.multi_tank
    }

    fn consume_rle_tank_layer(
        &mut self,
        layer_index: u32,
        tank_index: u32,
        runs: Vec<RleRun>,
    ) -> Result<(), SlicerV3Error> {
        self.send_runs(tank_index, layer_index, runs)
    }

    fn finalize_to_bytes(self: Box<Self>) -> Result<Vec<u8>, SlicerV3Error> {
        Err(SlicerV3Error::ExternalEncoder(
            "a streaming encoder writes to a path".to_string(),
        ))
    }

    fn finalize_to_path(mut self: Box<Self>, output_path: &Path) -> Result<(), SlicerV3Error> {
        let Some(session) = self.session.take() else {
            return Err(SlicerV3Error::ExternalEncoder(
                "the encode session already ended".to_string(),
            ));
        };
        session
            .finish(output_path)
            .map(|_progress| ())
            .map_err(SlicerV3Error::ExternalEncoder)
    }
}

/// Raw masks cross the ring one byte per source pixel, exactly as the SDK's
/// `SlotKind::RawMask` slot describes.
struct SideloadedMaskSink {
    session: Option<plugin_sideload_runtime::EncodeSession>,
    geometry_path: Option<PathBuf>,
}

impl Drop for SideloadedMaskSink {
    fn drop(&mut self) {
        cleanup_geometry(&self.geometry_path);
    }
}

impl RawMaskStreamEncoder for SideloadedMaskSink {
    fn consume_raw_mask_layer(
        &mut self,
        layer_index: u32,
        raw_mask: Vec<u8>,
    ) -> Result<(), SlicerV3Error> {
        let Some(session) = self.session.as_mut() else {
            return Err(SlicerV3Error::ExternalEncoder(
                "the encode session already ended".to_string(),
            ));
        };
        session
            .send_layer(sdk::SlotKind::RawMask, 0, layer_index, &raw_mask)
            .map_err(SlicerV3Error::ExternalEncoder)?;
        Ok(())
    }

    fn finalize_to_bytes(self: Box<Self>) -> Result<Vec<u8>, SlicerV3Error> {
        Err(SlicerV3Error::ExternalEncoder(
            "a streaming encoder writes to a path".to_string(),
        ))
    }

    fn finalize_to_path(mut self: Box<Self>, output_path: &Path) -> Result<(), SlicerV3Error> {
        let Some(session) = self.session.take() else {
            return Err(SlicerV3Error::ExternalEncoder(
                "the encode session already ended".to_string(),
            ));
        };
        session
            .finish(output_path)
            .map(|_progress| ())
            .map_err(SlicerV3Error::ExternalEncoder)
    }
}

impl FormatEncoder for SideloadedEncoder {
    fn output_format(&self) -> &'static str {
        self.output_format
    }

    fn requires_png_layers(&self) -> bool {
        self.layer_kind == package::LayerKind::Png
    }

    fn requires_area_stats(&self) -> bool {
        self.requires_area_stats
    }

    fn requires_raw_mask_layers(&self) -> bool {
        self.layer_kind == package::LayerKind::RawMask
    }

    fn read_layer_preview_png(
        &self,
        path: &Path,
        layer_number: u32,
    ) -> Result<Vec<u8>, SlicerV3Error> {
        plugin_sideload_runtime::preview_with_plugin(
            &self.root,
            &self.manifest.id,
            &self.manifest,
            path,
            layer_number,
        )
        .map_err(SlicerV3Error::LayerPreview)
    }

    fn read_layer_preview_tank_pngs(
        &self,
        path: &Path,
        layer_number: u32,
    ) -> Result<Vec<(u32, Vec<u8>)>, SlicerV3Error> {
        plugin_sideload_runtime::preview_tanks_with_plugin(
            &self.root,
            &self.manifest.id,
            &self.manifest,
            path,
            layer_number,
        )
        .map_err(SlicerV3Error::LayerPreview)
    }

    fn create_rle_stream_encoder(
        &self,
        job: &SliceJobV3,
    ) -> Result<Option<Box<dyn RleStreamEncoder>>, SlicerV3Error> {
        if self.layer_kind != package::LayerKind::Rle {
            return Ok(None);
        }
        let (job_json, geometry_path) = plugin_job_json(job)?;
        let session = match plugin_sideload_runtime::EncodeSession::start(
            &self.root,
            &self.manifest.id,
            &self.manifest,
            self.output_format,
            job_json,
            job.total_layers,
            RLE_SLOT_BYTES,
        ) {
            Ok(session) => session,
            Err(error) => {
                cleanup_geometry(&geometry_path);
                return Err(SlicerV3Error::ExternalEncoder(error));
            }
        };
        Ok(Some(Box::new(SideloadedRleSink {
            session: Some(session),
            wire: Vec::with_capacity(RLE_SLOT_BYTES as usize),
            multi_tank: self.multi_tank,
            geometry_path,
        })))
    }

    fn create_raw_mask_stream_encoder(
        &self,
        job: &SliceJobV3,
    ) -> Result<Option<Box<dyn RawMaskStreamEncoder>>, SlicerV3Error> {
        if self.layer_kind != package::LayerKind::RawMask {
            return Ok(None);
        }
        let mask_bytes = (job.source_width_px as u64)
            .saturating_mul(job.source_height_px as u64);
        if mask_bytes == 0 || mask_bytes > RAW_MASK_SLOT_CAP_BYTES {
            return Err(SlicerV3Error::ExternalEncoder(format!(
                "a {mask_bytes}-byte raw mask layer does not fit the ring (cap {RAW_MASK_SLOT_CAP_BYTES})"
            )));
        }
        let (job_json, geometry_path) = plugin_job_json(job)?;
        let session = match plugin_sideload_runtime::EncodeSession::start(
            &self.root,
            &self.manifest.id,
            &self.manifest,
            self.output_format,
            job_json,
            job.total_layers,
            mask_bytes as u32,
        ) {
            Ok(session) => session,
            Err(error) => {
                cleanup_geometry(&geometry_path);
                return Err(SlicerV3Error::ExternalEncoder(error));
            }
        };
        Ok(Some(Box::new(SideloadedMaskSink {
            session: Some(session),
            geometry_path,
        })))
    }

    fn encode_container_to_path_with_progress(
        &self,
        job: &SliceJobV3,
        rendered_layers: &RenderedLayersV3,
        _layer_area_stats: &[LayerAreaStatsV3],
        output_path: &std::path::Path,
        on_progress: Option<&dyn Fn(u32, u32)>,
    ) -> Result<(), SlicerV3Error> {
        let Some(layers) = rendered_layers.png_layers.as_ref() else {
            return Err(SlicerV3Error::MissingRenderedLayerPayload(
                "a sideloaded encoder is fed PNG layers".to_string(),
            ));
        };
        let (mut job_json, geometry_path) = plugin_job_json(job)?;
        // The engine computes these only when `requires_area_stats` says so; hand
        // them over in the job, which is the only channel the batch path has.
        if self.requires_area_stats && !_layer_area_stats.is_empty() {
            if let Some(object) = job_json.as_object_mut() {
                let stats = match serde_json::to_value(_layer_area_stats) {
                    Ok(stats) => stats,
                    Err(error) => {
                        cleanup_geometry(&geometry_path);
                        return Err(SlicerV3Error::Json(error.to_string()));
                    }
                };
                object.insert("layerAreaStats".to_string(), stats);
            }
        }

        let mut progress = |done: u32, total: u32| {
            if let Some(callback) = on_progress {
                callback(done, total);
            }
        };

        let result = plugin_sideload_runtime::encode_with_plugin(
            &self.root,
            &self.manifest.id,
            &self.manifest,
            self.output_format,
            job_json,
            layers,
            output_path,
            &mut progress,
        );
        cleanup_geometry(&geometry_path);
        result.map_err(SlicerV3Error::ExternalEncoder)
    }
}

/// Registers an adapter for every installed package that declares the encoder
/// capability. Called once at startup, before the first slice builds the registry.
pub fn register_installed_encoders(root: &std::path::Path) {
    for manifest in plugin_sideload::installed_packages(root) {
        if !manifest
            .capabilities
            .contains(&package::Capability::SlicerEncoder)
        {
            continue;
        }
        for format in &manifest.formats {
            for extension in &format.extensions {
                let encoder = Box::new(SideloadedEncoder::new(
                    root.to_path_buf(),
                    manifest.clone(),
                    extension,
                    format.layer_kind(),
                    format.requires_area_stats,
                    format.multi_tank,
                ));
                if let Err(error) = registry::register_runtime_encoder(encoder) {
                    log::warn!("[plugin-encoder] {}: {error}", manifest.id);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugin_test_support::{install_reference_plugin, temp_dir};
    use dragonfruit_slicing_engine::rle::RleRun;

    fn job(total_layers: u32) -> SliceJobV3 {
        SliceJobV3 {
            output_format: ".exf".to_string(),
            width_px: 4096,
            height_px: 2560,
            total_layers,
            ..SliceJobV3::default()
        }
    }

    fn job_with_metadata(total_layers: u32, metadata_json: &str) -> SliceJobV3 {
        SliceJobV3 {
            metadata_json: metadata_json.to_string(),
            ..job(total_layers)
        }
    }

    /// Drives the streaming shape: two RLE layers in, one container out, with the
    /// plugin reporting the run counts it was given.
    #[test]
    fn streams_rle_layers_through_a_real_plugin_process() {
        let root = temp_dir("rle");
        let manifest = package::Manifest {
            id: "example.encoder".to_string(),
            capabilities: vec![package::Capability::SlicerEncoder],
            formats: vec![package::FormatDecl {
                id: "exf".to_string(),
                extensions: vec![".exf".to_string()],
                display_name: None,
                layers: Some(package::LayerKind::Rle),
                requires_area_stats: false,
                multi_tank: false,
                format_versions: Vec::new(),
                file_extension_from_version: false,
                file_exportable: None,}],
            ..crate::plugin_test_support::manifest(
                "example.encoder",
                vec![package::Capability::SlicerEncoder],
            )
        };
        install_reference_plugin(&root, "echo_encoder", &manifest);

        let encoder = SideloadedEncoder::new(
            root.clone(),
            manifest,
            ".exf",
            package::LayerKind::Rle,
            false,
            false,
        );
        assert!(!encoder.requires_png_layers(), "an RLE format must not ask for PNGs");

        let output = root.join("job.exf");
        let mut sink = encoder
            .create_rle_stream_encoder(&job(2))
            .expect("create session")
            .expect("a streaming sink");

        let first = vec![RleRun { length: 4096, value: 0 }, RleRun { length: 12, value: 255 }];
        let second = vec![RleRun { length: 4108, value: 0 }];
        sink.consume_rle_layer(0, first).expect("layer 0");
        sink.consume_rle_layer(1, second).expect("layer 1");
        sink.finalize_to_path(&output).expect("finalize");

        let written = std::fs::read(&output).expect("read container");
        assert!(written.starts_with(b"ECHOENC1.exf"));
        assert!(written.windows(3).any(|window| window == b"rle"), "kind not recorded");
        // Two runs for the first layer, one for the second.
        assert!(written.windows(4).any(|window| window == 2u32.to_le_bytes()), "run count 2");
        assert!(written.windows(4).any(|window| window == 1u32.to_le_bytes()), "run count 1");
        assert!(written.ends_with(b"layers=2"));

        let _ = std::fs::remove_dir_all(&root);
    }

    /// Registering an installed package makes its format findable by the engine.
    #[test]
    fn a_registered_package_appears_in_the_engine_registry() {
        let root = temp_dir("registry");
        let manifest = package::Manifest {
            id: "example.encoder".to_string(),
            capabilities: vec![package::Capability::SlicerEncoder],
            formats: vec![package::FormatDecl {
                id: "exf".to_string(),
                extensions: vec![".exf".to_string()],
                display_name: Some("Echo container".to_string()),
                layers: Some(package::LayerKind::Rle),
                requires_area_stats: false,
                multi_tank: false,
                format_versions: Vec::new(),
                file_extension_from_version: false,
                file_exportable: None,}],
            ..crate::plugin_test_support::manifest(
                "example.encoder",
                vec![package::Capability::SlicerEncoder],
            )
        };
        install_reference_plugin(&root, "echo_encoder", &manifest);

        register_installed_encoders(&root);

        let encoder = registry::find_encoder(".exf").expect("the format is registered");
        assert_eq!(encoder.output_format(), ".exf");
        assert!(
            !encoder.requires_png_layers(),
            "an RLE package must not be asked for PNG layers"
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    /// One binary, every capability: the SDK's `full_plugin` example. Encodes a
    /// run stream, imports a file and serves a preview through the same install.
    #[test]
    fn a_package_with_every_capability_serves_all_of_them() {
        let root = temp_dir("full");
        let manifest = package::Manifest {
            id: "example.full".to_string(),
            capabilities: vec![
                package::Capability::SlicerEncoder,
                package::Capability::NetworkOperations,
                package::Capability::FileType,
            ],
            formats: vec![package::FormatDecl {
                id: "exf".to_string(),
                extensions: vec![".exf".to_string()],
                display_name: Some("Echo container".to_string()),
                layers: Some(package::LayerKind::Rle),
                requires_area_stats: false,
                multi_tank: false,
                format_versions: Vec::new(),
                file_extension_from_version: false,
                file_exportable: None,}],
            file_types: vec![package::FileTypeDecl {
                extension: ".echo".to_string(),
                display_name: "Echo project".to_string(),
                is_scene_file: true,
            }],
            printer_presets: vec![serde_json::json!({ "presetId": "example.full-printer" })],
            ..crate::plugin_test_support::manifest(
                "example.full",
                vec![
                    package::Capability::SlicerEncoder,
                    package::Capability::NetworkOperations,
                    package::Capability::FileType,
                ],
            )
        };
        install_reference_plugin(&root, "full_plugin", &manifest);

        // 1. Encode: RLE runs through the ring.
        let encoder = SideloadedEncoder::new(
            root.clone(),
            manifest.clone(),
            ".exf",
            package::LayerKind::Rle,
            false,
            false,
        );
        let output = root.join("job.exf");
        let mut sink = encoder
            .create_rle_stream_encoder(&job(2))
            .expect("session")
            .expect("streaming sink");
        sink.consume_rle_layer(0, vec![RleRun { length: 4096, value: 0 }])
            .expect("layer 0");
        sink.consume_rle_layer(1, vec![RleRun { length: 4096, value: 0 }])
            .expect("layer 1");
        sink.finalize_to_path(&output).expect("finish");
        assert!(std::fs::read(&output).expect("read").ends_with(b"layers=2"));

        // 2. Import: the scene container, supports included.
        let container = crate::plugin_sideload_runtime::import_with_plugin(
            &root,
            "example.full",
            &manifest,
            "scene.echo",
            b"source",
        )
        .expect("import");
        assert!(container.starts_with(crate::plugin_sideload_runtime::SCENE_CONTAINER_MAGIC));

        // 3. Preview: decoded from the container the plugin just wrote.
        let png = crate::plugin_sideload_runtime::preview_with_plugin(
            &root,
            "example.full",
            &manifest,
            &output,
            7,
        )
        .expect("preview");
        assert!(png.starts_with(b"\x89PNG"));

        let _ = std::fs::remove_dir_all(&root);
    }

    /// The baked scene payload rides in `job.metadata_json`; the encoder reports
    /// that it saw it, which is the whole job-metadata contract for a package.
    #[test]
    fn a_package_encoder_receives_the_baked_job_metadata() {
        let root = temp_dir("job-metadata");
        let manifest = package::Manifest {
            id: "example.encoder".to_string(),
            capabilities: vec![package::Capability::SlicerEncoder],
            formats: vec![package::FormatDecl {
                id: "exf".to_string(),
                extensions: vec![".exf".to_string()],
                display_name: None,
                layers: Some(package::LayerKind::Rle),
                requires_area_stats: false,
                multi_tank: false,
                format_versions: Vec::new(),
                file_extension_from_version: false,
                file_exportable: None,}],
            job_metadata_payloads: vec![package::JobMetadataPayloadDecl {
                setting_path: "echo.embedScene".to_string(),
                payload_path: "echo.sceneBase64".to_string(),
                payload: "voxl-scene".to_string(),
            }],
            ..crate::plugin_test_support::manifest(
                "example.encoder",
                vec![package::Capability::SlicerEncoder],
            )
        };
        install_reference_plugin(&root, "echo_encoder", &manifest);

        let encoder = SideloadedEncoder::new(
            root.clone(),
            manifest.clone(),
            ".exf",
            package::LayerKind::Rle,
            false,
            false,
        );
        let output = root.join("job.exf");
        let mut sink = encoder
            .create_rle_stream_encoder(&job_with_metadata(2, r#"{"echo":{"sceneBase64":"AAAA"}}"#))
            .expect("session")
            .expect("streaming sink");
        sink.consume_rle_layer(0, vec![RleRun { length: 4096, value: 0 }])
            .expect("layer 0");
        sink.consume_rle_layer(1, vec![RleRun { length: 4096, value: 0 }])
            .expect("layer 1");
        sink.finalize_to_path(&output).expect("finish");

        let bytes = std::fs::read(&output).expect("read");
        assert!(
            bytes.ends_with(b"layers=2 scene=4"),
            "footer: {}",
            String::from_utf8_lossy(&bytes[bytes.len().saturating_sub(64)..])
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    fn job_sized(width: u32, height: u32, total_layers: u32) -> SliceJobV3 {
        SliceJobV3 {
            source_width_px: width,
            source_height_px: height,
            ..job(total_layers)
        }
    }

    /// Raw masks take the ring one byte per source pixel, the same slot kind the
    /// SDK documents; the reference plugin records the kind it received.
    #[test]
    fn streams_raw_mask_layers_through_a_real_plugin_process() {
        let root = temp_dir("mask");
        let manifest = package::Manifest {
            id: "example.encoder".to_string(),
            capabilities: vec![package::Capability::SlicerEncoder],
            formats: vec![package::FormatDecl {
                id: "exf".to_string(),
                extensions: vec![".exf".to_string()],
                display_name: None,
                layers: Some(package::LayerKind::RawMask),
                requires_area_stats: false,
                multi_tank: false,
                format_versions: Vec::new(),
                file_extension_from_version: false,
                file_exportable: None,}],
            ..crate::plugin_test_support::manifest(
                "example.encoder",
                vec![package::Capability::SlicerEncoder],
            )
        };
        install_reference_plugin(&root, "echo_encoder", &manifest);

        let encoder = SideloadedEncoder::new(
            root.clone(),
            manifest.clone(),
            ".exf",
            package::LayerKind::RawMask,
            false,
            false,
        );
        assert!(!encoder.requires_png_layers());
        assert!(encoder.requires_raw_mask_layers());

        let output = root.join("mask.exf");
        let mut sink = encoder
            .create_raw_mask_stream_encoder(&job_sized(4, 4, 2))
            .expect("session")
            .expect("mask sink");
        sink.consume_raw_mask_layer(0, vec![0u8; 16]).expect("layer 0");
        sink.consume_raw_mask_layer(1, vec![7u8; 16]).expect("layer 1");
        sink.finalize_to_path(&output).expect("finish");

        let bytes = std::fs::read(&output).expect("read");
        assert!(bytes.windows(4).any(|window| window == b"mask"), "the plugin recorded the slot kind");
        assert!(bytes.ends_with(b"layers=2"));

        let _ = std::fs::remove_dir_all(&root);
    }

    /// A format that asks for area stats receives them in the batch job, which is
    /// the only channel the PNG path has.
    #[test]
    fn a_package_encoder_receives_area_stats_when_it_asks() {
        let root = temp_dir("area-stats");
        let manifest = package::Manifest {
            id: "example.encoder".to_string(),
            capabilities: vec![package::Capability::SlicerEncoder],
            formats: vec![package::FormatDecl {
                id: "exf".to_string(),
                extensions: vec![".exf".to_string()],
                display_name: None,
                layers: Some(package::LayerKind::Png),
                requires_area_stats: true,
                multi_tank: false,
                format_versions: Vec::new(),
                file_extension_from_version: false,
                file_exportable: None,}],
            ..crate::plugin_test_support::manifest(
                "example.encoder",
                vec![package::Capability::SlicerEncoder],
            )
        };
        install_reference_plugin(&root, "echo_encoder", &manifest);

        let encoder = SideloadedEncoder::new(
            root.clone(),
            manifest.clone(),
            ".exf",
            package::LayerKind::Png,
            true,
            false,
        );
        assert!(encoder.requires_area_stats());

        let rendered = RenderedLayersV3 {
            png_layers: Some(vec![vec![1u8, 2, 3, 4]]),
            raw_mask_layers: None,
        };
        let output = root.join("stats.exf");
        encoder
            .encode_container_to_path_with_progress(
                &job(1),
                &rendered,
                &[LayerAreaStatsV3::default()],
                &output,
                None,
            )
            .expect("encode");

        let bytes = std::fs::read(&output).expect("read");
        assert!(bytes.ends_with(b"layers=1 areas=1"));

        let _ = std::fs::remove_dir_all(&root);
    }

    /// Pipe mode: no ring file is created, each layer is a bulk frame, and the
    /// container still comes out intact.
    #[test]
    fn streams_layers_over_the_pipe_transport() {
        let root = temp_dir("pipe");
        let mut manifest = package::Manifest {
            id: "example.encoder".to_string(),
            capabilities: vec![package::Capability::SlicerEncoder],
            formats: vec![package::FormatDecl {
                id: "exf".to_string(),
                extensions: vec![".exf".to_string()],
                display_name: None,
                layers: Some(package::LayerKind::Rle),
                requires_area_stats: false,
                multi_tank: false,
                format_versions: Vec::new(),
                file_extension_from_version: false,
                file_exportable: None,}],
            ..crate::plugin_test_support::manifest(
                "example.encoder",
                vec![package::Capability::SlicerEncoder],
            )
        };
        manifest.entry.transport = package::Transport::Pipe;
        install_reference_plugin(&root, "echo_encoder", &manifest);

        let encoder = SideloadedEncoder::new(
            root.clone(),
            manifest.clone(),
            ".exf",
            package::LayerKind::Rle,
            false,
            false,
        );
        let output = root.join("pipe.exf");
        let mut sink = encoder
            .create_rle_stream_encoder(&job(2))
            .expect("session")
            .expect("streaming sink");
        sink.consume_rle_layer(0, vec![RleRun { length: 4096, value: 0 }]).expect("layer 0");
        sink.consume_rle_layer(1, vec![RleRun { length: 4096, value: 1 }]).expect("layer 1");
        sink.finalize_to_path(&output).expect("finish");

        let bytes = std::fs::read(&output).expect("read");
        assert!(bytes.ends_with(b"layers=2"));

        let rings: Vec<String> = std::fs::read_dir(root.join("example.encoder"))
            .expect("plugin dir")
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().to_string())
            .filter(|name| name.ends_with(".ring"))
            .collect();
        assert!(rings.is_empty(), "pipe mode must not create ring files: {rings:?}");

        let _ = std::fs::remove_dir_all(&root);
    }

    /// A PNG package must not open a streaming session, and the batch path is what
    /// runs instead.
    #[test]
    fn a_png_package_asks_for_png_layers() {
        let manifest = crate::plugin_test_support::manifest(
            "example.encoder",
            vec![package::Capability::SlicerEncoder],
        );
        let encoder = SideloadedEncoder::new(
            std::env::temp_dir(),
            manifest,
            ".exf",
            package::LayerKind::Png,
            false,
            false,
        );
        assert!(encoder.requires_png_layers());
        assert!(encoder
            .create_rle_stream_encoder(&job(1))
            .expect("no session")
            .is_none());
    }
}
