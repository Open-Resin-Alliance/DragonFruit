//! DragonFruit CLI — every pipeline stage observable.
//!
//! Wraps existing Rust backend functions as CLI subcommands with JSON I/O.
//! Only exposes operations that have real Rust implementations — scene/support
//! management lives in TypeScript and is not duplicated here.
//!
//! Usage:
//!   dragonfruit-cli mesh read-stl model.stl -o /tmp/s1
//!   dragonfruit-cli mesh info /tmp/s1 --json
//!   dragonfruit-cli mesh export-stl -i /tmp/s1 -o model_out.stl
//!   dragonfruit-cli island full model.stl -o /tmp/all --json
//!   dragonfruit-cli slice run model.stl -o /tmp/out.nanodlp --json
//!   dragonfruit-cli print read-layer /tmp/out.nanodlp --layer 1 -o /tmp/layer1.png
//!   dragonfruit-cli info

use clap::{Parser, Subcommand};
use std::io::Read as IoRead;
use std::path::{Path, PathBuf};
use std::time::Instant;

use dragonfruit_cli::io::*;
use dragonfruit_islands::model::*;
use dragonfruit_islands::rasterize::rasterize_for_island_scan;
use dragonfruit_islands::rle;
use dragonfruit_islands::scan::scan_layer;
use dragonfruit_islands::tracker::IslandTracker;
use dragonfruit_slicing_engine::geometry::parse_triangles;

#[derive(Parser)]
#[command(
    name = "dragonfruit-cli",
    about = "DragonFruit pipeline CLI — every stage observable"
)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
// Parsed once per run; boxing the large variant would need its own `Args` struct.
#[allow(clippy::large_enum_variant)]
enum Commands {
    /// Mesh I/O (STL read/write, bounding box, stats)
    Mesh {
        #[command(subcommand)]
        command: MeshCommands,
    },

    /// Island detection pipeline
    Island {
        #[command(subcommand)]
        command: IslandCommands,
    },

    /// Slicing pipeline (wraps engine::slice_with_progress_v3_to_path)
    Slice {
        #[command(subcommand)]
        command: SliceCommands,
    },

    /// Print file operations (ZIP archive read/write, temp cleanup)
    Print {
        #[command(subcommand)]
        command: PrintCommands,
    },

    /// Synthetic slicer benchmark (wraps benchmark::run_benchmark_v3)
    Benchmark {
        #[arg(long, default_value = "200")]
        layers: u32,
        #[arg(long, default_value = "1920")]
        width_px: u32,
        #[arg(long, default_value = "1080")]
        height_px: u32,
        #[arg(long, default_value = "218.88")]
        build_width_mm: f32,
        #[arg(long, default_value = "122.904")]
        build_depth_mm: f32,
        #[arg(long, default_value = "0.05")]
        layer_height: f32,
        #[arg(long, default_value = "400")]
        cube_count: u32,
        /// Output as JSON
        #[arg(long)]
        json: bool,
    },

    /// Print defaults and supported formats
    Info,
}

// ===========================================================================
// Mesh subcommands — wraps cli.rs STL I/O + geometry::parse_triangles
// ===========================================================================

#[derive(Subcommand)]
enum MeshCommands {
    /// Parse binary STL to positions.bin + mesh-info.json
    ReadStl {
        /// Input STL file
        input: PathBuf,
        /// Output directory
        #[arg(short, long)]
        output: PathBuf,
    },

    /// Print mesh statistics (triangles, bbox, volume)
    Info {
        /// Input directory (from read-stl) or STL file
        input: PathBuf,
        /// Output as JSON to stdout
        #[arg(long)]
        json: bool,
    },

    /// Export positions.bin back to binary STL
    ExportStl {
        /// Input directory (with positions.bin)
        #[arg(short, long)]
        input: PathBuf,
        /// Output STL file path
        #[arg(short, long)]
        output: PathBuf,
    },

    /// Export positions.bin to 3MF
    #[command(name = "export-3mf")]
    Export3mf {
        /// Input directory (with positions.bin)
        #[arg(short, long)]
        input: PathBuf,
        /// Output 3MF file path
        #[arg(short, long)]
        output: PathBuf,
    },
}

// ===========================================================================
// Island subcommands — wraps islands::rasterize, scan, tracker, pipeline
// ===========================================================================

#[derive(Subcommand)]
enum IslandCommands {
    /// Rasterize triangles to per-layer RLE masks
    Rasterize {
        #[arg(short, long)]
        input: PathBuf,
        #[arg(short, long)]
        output: PathBuf,
        #[arg(long, default_value = "0.1")]
        px_mm: f64,
        #[arg(long, default_value = "0.05")]
        layer_height: f64,
    },

    /// Per-layer candidate detection (support subtraction + CCL)
    Scan {
        #[arg(short, long)]
        input: PathBuf,
        #[arg(short, long)]
        output: PathBuf,
        #[arg(long, default_value = "0.6")]
        buffer: f64,
        #[arg(long, default_value = "4")]
        connectivity: u8,
    },

    /// Cross-layer island tracking
    Track {
        #[arg(short, long)]
        input: PathBuf,
        #[arg(short, long)]
        output: PathBuf,
        #[arg(long, default_value = "4")]
        overlap: i32,
        #[arg(long, default_value = "1")]
        neighborhood: i32,
    },

    /// Volume calculation + filtering → result.json
    Analyze {
        #[arg(short, long)]
        input: PathBuf,
        #[arg(short, long)]
        output: PathBuf,
        #[arg(long, default_value = "0.0")]
        min_area: f64,
    },

    /// Full pipeline: STL → islands (all stages)
    Full {
        input: PathBuf,
        #[arg(short, long)]
        output: PathBuf,
        #[arg(long, default_value = "0.1")]
        px_mm: f64,
        #[arg(long, default_value = "0.05")]
        layer_height: f64,
        #[arg(long, default_value = "0.6")]
        buffer: f64,
        #[arg(long, default_value = "4")]
        connectivity: u8,
        #[arg(long, default_value = "4")]
        overlap: i32,
        #[arg(long, default_value = "1")]
        neighborhood: i32,
        #[arg(long, default_value = "0.0")]
        min_area: f64,
        #[arg(long)]
        params_json: Option<PathBuf>,
        #[arg(long)]
        json: bool,
    },

    /// Benchmark each pipeline stage with timing breakdown
    Bench {
        input: PathBuf,
        #[arg(long, default_value = "0.1")]
        px_mm: f64,
        #[arg(long, default_value = "0.05")]
        layer_height: f64,
        #[arg(long, default_value = "0.6")]
        buffer: f64,
        #[arg(long, default_value = "4")]
        connectivity: u8,
        #[arg(long, default_value = "4")]
        overlap: i32,
        #[arg(long, default_value = "1")]
        neighborhood: i32,
        #[arg(long, default_value = "0.0")]
        min_area: f64,
        #[arg(long, default_value = "3")]
        iterations: u32,
        #[arg(long)]
        json: bool,
    },

    /// Batch island scan on multiple STL files
    Batch {
        /// Input STL files
        inputs: Vec<PathBuf>,
        /// Output directory
        #[arg(short, long)]
        output: PathBuf,
        #[arg(long, default_value = "0.1")]
        px_mm: f64,
        #[arg(long, default_value = "0.05")]
        layer_height: f64,
        #[arg(long, default_value = "0.6")]
        buffer: f64,
        #[arg(long, default_value = "4")]
        connectivity: u8,
        #[arg(long, default_value = "4")]
        overlap: i32,
        #[arg(long, default_value = "1")]
        neighborhood: i32,
        #[arg(long, default_value = "0.0")]
        min_area: f64,
        #[arg(long)]
        json: bool,
    },

    /// Connected component labeling on an RLE mask (wraps rle_label_components)
    #[command(name = "rle-label")]
    RleLabel {
        /// Input RLE mask JSON file
        #[arg(short, long)]
        input: PathBuf,
        /// Output directory (components.json + labels.rle.json)
        #[arg(short, long)]
        output: PathBuf,
        #[arg(long, default_value = "4")]
        connectivity: u8,
        #[arg(long)]
        json: bool,
    },

    /// Subtract one RLE mask from another (wraps rle_subtract)
    #[command(name = "rle-subtract")]
    RleSubtract {
        /// Mask A (minuend)
        #[arg(short = 'a', long)]
        mask_a: PathBuf,
        /// Mask B (subtrahend)
        #[arg(short = 'b', long)]
        mask_b: PathBuf,
        /// Output mask JSON
        #[arg(short, long)]
        output: PathBuf,
    },
}

// ===========================================================================
// Slice subcommands — wraps engine::slice_with_progress_v3_to_path
// ===========================================================================

#[derive(Subcommand)]
// Parsed once per run; boxing the large variant would need its own `Args` struct.
#[allow(clippy::large_enum_variant)]
enum SliceCommands {
    /// Slice STL or positions.bin → rasterize → encode → archive file
    Run {
        /// Input file (STL or raw positions.bin from mesh read-stl / scene merge)
        input: PathBuf,
        /// Output archive path (extension determines format)
        #[arg(short, long)]
        output: PathBuf,
        #[arg(long, default_value = "0.05")]
        layer_height: f32,
        #[arg(long, default_value = "218.0")]
        build_width_mm: f32,
        #[arg(long, default_value = "122.0")]
        build_depth_mm: f32,
        /// Source raster width in pixels
        #[arg(long, default_value = "11400")]
        source_width_px: u32,
        /// Source raster height in pixels
        #[arg(long, default_value = "6400")]
        source_height_px: u32,
        /// PNG compression strategy (fastest, balanced, smallest, optimal)
        #[arg(long, default_value = "balanced")]
        png_compression: String,
        /// Anti-aliasing level (Off, 2x, 4x, 8x)
        #[arg(long, default_value = "Off")]
        anti_aliasing: String,
        /// Anti-aliasing mode (Coverage, Blur, 3daa)
        #[arg(long, default_value = "Blur")]
        anti_aliasing_mode: String,
        /// 2D Blur brush radius in pixels
        #[arg(long, default_value = "1")]
        blur_brush_radius_px: u32,
        /// 2D Blur brush kernel (gaussian, box)
        #[arg(long, default_value = "gaussian")]
        blur_brush_kernel: String,
        /// 2D Blur sigma X
        #[arg(long, default_value = "0.5")]
        blur_brush_sigma_x: f32,
        /// 2D Blur sigma Y
        #[arg(long, default_value = "0.5")]
        blur_brush_sigma_y: f32,
        /// Z Blur radius in layers
        #[arg(long, default_value = "0")]
        z_blur_radius_layers: u32,
        /// Z Blur kernel (box, gaussian)
        #[arg(long, default_value = "box")]
        z_blur_kernel: String,
        /// Z Blur sigma
        #[arg(long, default_value = "0.5")]
        z_blur_sigma: f32,
        /// Z Blend look-back depth in layers
        #[arg(long, default_value = "2")]
        z_blend_look_back: u32,
        /// Apply AA to support geometry
        #[arg(long)]
        aa_on_supports: bool,
        /// Enable Support Halo (sub-cure radial halo around support cross-sections)
        #[arg(long)]
        support_halo: bool,
        /// Explicitly disable Support Halo
        #[arg(long, conflicts_with = "support_halo")]
        no_support_halo: bool,
        /// Enable Automatic Support Halo calibrated defaults
        #[arg(long)]
        support_halo_auto: bool,
        /// Disable Automatic Support Halo calibrated defaults
        #[arg(long, conflicts_with = "support_halo_auto")]
        no_support_halo_auto: bool,
        /// Support Halo radial reach in pixels (0-16, legacy fallback)
        #[arg(long, default_value = "0")]
        support_halo_radius_px: u32,
        /// Support Halo reference radial reach in mm at a 0.40mm tip (0.02-0.50)
        #[arg(long, default_value = "0.15")]
        support_halo_radius_mm: f32,
        /// Support Halo inverse tip-size scaling strength in percent (0-200)
        #[arg(
            long,
            visible_alias = "support-halo-inverse-scale",
            default_value = "100.0"
        )]
        support_halo_inverse_scale_percent: f32,
        /// Support Halo maximum cure intensity (percent, 0-100)
        #[arg(long, visible_alias = "support-halo-intensity", default_value = "25.0")]
        support_halo_max_intensity: f32,
        /// Support Halo decay profile (donut, linear, exponential, gaussian)
        #[arg(long, default_value = "donut")]
        support_halo_profile: String,
        /// Support Halo scope (tips_only, full_supports)
        #[arg(long, default_value = "tips_only")]
        support_halo_scope: String,
        /// Support Halo maximum cross-section diameter in mm for tips_only scope (0.10-5.0)
        #[arg(long, default_value = "0.80")]
        support_halo_max_tip_diameter_mm: f32,
        /// X-axis sub-pixel packing mode.
        ///
        /// - `none` (default): raw grayscale at source resolution; width_px = source_width_px.
        /// - `rgb8_div3`: 3 sub-pixels packed into 1 RGB pixel; width_px = source_width_px / 3.
        /// - `gray3_div2`: 2 sub-pixels packed into 1 grayscale pixel; width_px = source_width_px / 2.
        #[arg(long, default_value = "none")]
        x_packing_mode: String,
        /// Mirror X
        #[arg(long)]
        mirror_x: bool,
        /// Mirror Y
        #[arg(long)]
        mirror_y: bool,
        /// Format version (e.g. v5enc for encrypted CTB)
        #[arg(long)]
        format_version: Option<String>,
        /// Minimum AA alpha threshold (percent, 0-100)
        #[arg(long, default_value = "0.0")]
        min_aa_alpha: f32,
        /// Enable Floyd-Steinberg dithering (low-bit-depth panels, e.g. 3-bit mono)
        #[arg(long)]
        dither: bool,
        /// Dither target bit depth (2-7); defaults to the panel bit depth when dithering
        #[arg(long)]
        dither_bit_depth: Option<u32>,
        /// Device panel gamma used by the dithering pass
        #[arg(long, default_value = "3.0")]
        dither_device_gamma: f64,
        /// Periodic RSS/CPU sampling interval in ms (0 disables the time series)
        #[arg(long, default_value = "250")]
        sample_interval_ms: u64,
        /// Metadata JSON string
        #[arg(long, default_value = "{}")]
        metadata_json: String,
        /// A whole slice job, as the app hands it to the native slicer
        /// (`toNativeMetadataPayload`), without the mesh. Replaces every job flag;
        /// the mesh still comes from INPUT.
        #[arg(long, conflicts_with_all = [
            "layer_height", "build_width_mm", "build_depth_mm", "source_width_px", "source_height_px",
            "png_compression", "anti_aliasing", "anti_aliasing_mode", "blur_brush_radius_px",
            "blur_brush_kernel", "blur_brush_sigma_x", "blur_brush_sigma_y", "z_blur_radius_layers",
            "z_blur_kernel", "z_blur_sigma", "z_blend_look_back", "aa_on_supports",
            "support_halo", "no_support_halo", "support_halo_auto", "no_support_halo_auto",
            "support_halo_radius_px", "support_halo_radius_mm", "support_halo_inverse_scale_percent",
            "support_halo_max_intensity", "support_halo_profile", "support_halo_scope",
            "support_halo_max_tip_diameter_mm",
            "x_packing_mode",
            "mirror_x", "mirror_y", "format_version", "min_aa_alpha", "dither", "dither_bit_depth",
            "dither_device_gamma", "metadata_json",
        ])]
        job: Option<PathBuf>,
        /// Output as JSON to stdout
        #[arg(long)]
        json: bool,
    },

    /// List supported output formats with capabilities
    Formats,

    /// Extract single layer PNG from archive (same as Tauri read_print_layer_png)
    PreviewLayer {
        /// Input archive file
        input: PathBuf,
        /// Layer number (1-based, matching Tauri convention)
        #[arg(short, long)]
        layer: u32,
        /// Output PNG path
        #[arg(short, long)]
        output: PathBuf,
    },

    /// List supported output formats + defaults
    Info,
}

// ===========================================================================
// Print subcommands — wraps Tauri print file ops
// ===========================================================================

#[derive(Subcommand)]
enum PrintCommands {
    /// Copy archive to final output path (equivalent to save_print_file_from_path)
    Save {
        /// Source archive file
        input: PathBuf,
        /// Destination path
        #[arg(short, long)]
        output: PathBuf,
    },

    /// Read raw bytes from print file (equivalent to read_print_file_bytes)
    ReadBytes {
        input: PathBuf,
        #[arg(short, long)]
        output: PathBuf,
    },

    /// Read a single layer PNG from archive (equivalent to read_print_layer_png)
    ReadLayer {
        input: PathBuf,
        /// Layer number (1-based)
        #[arg(short, long)]
        layer: u32,
        #[arg(short, long)]
        output: PathBuf,
    },

    /// Inspect archive contents and metadata
    Inspect {
        input: PathBuf,
        #[arg(long)]
        json: bool,
    },

    /// Clean up temp files (equivalent to cleanup_*_print_temp_files)
    Cleanup {
        /// Delete a specific dragonfruit temp artifact (equivalent to delete_print_temp_file)
        #[arg(long)]
        path: Option<PathBuf>,
        /// Remove all dragonfruit temp artifacts (equivalent to cleanup_all_print_temp_files)
        #[arg(long)]
        all: bool,
        /// Remove stale artifacts older than N seconds (equivalent to cleanup_stale_print_temp_files)
        #[arg(long)]
        max_age_seconds: Option<u64>,
    },
}

// ===========================================================================
// Mesh command implementations — wraps cli.rs
// ===========================================================================

fn cmd_mesh_read_stl(input: &PathBuf, output: &Path) -> Result<(), String> {
    ensure_dir(output)?;

    let flat = load_binary_stl(input)?;
    let triangles = parse_triangles(&flat);
    let bbox = compute_bbox(&triangles);

    write_positions_bin(&output.join("positions.bin"), &flat)?;

    let info = serde_json::json!({
        "triangles": triangles.len(),
        "bbox": bbox,
        "file_size_bytes": std::fs::metadata(input).map(|m| m.len()).unwrap_or(0),
    });
    write_json(&output.join("mesh-info.json"), &info)?;

    eprintln!(
        "read-stl: {} triangles, bbox ({:.2},{:.2},{:.2})-({:.2},{:.2},{:.2})",
        triangles.len(),
        bbox.min_x,
        bbox.min_y,
        bbox.min_z,
        bbox.max_x,
        bbox.max_y,
        bbox.max_z
    );
    Ok(())
}

fn cmd_mesh_info(input: &Path, json_output: bool) -> Result<(), String> {
    let (flat, source) = if input.is_dir() {
        (
            read_positions_bin(&input.join("positions.bin"))?,
            "directory",
        )
    } else if is_voxl_file(input) {
        let (positions, used_orig) = load_voxl_triangles(input)?;
        if !json_output {
            eprintln!("voxl info: used_orig_chunk={}", used_orig);
        }
        (positions, "voxl")
    } else {
        (load_binary_stl(input)?, "stl")
    };

    let triangles = parse_triangles(&flat);
    let bbox = compute_bbox(&triangles);

    // Volume via signed-volume divergence theorem (same geometry crate)
    let mut volume = 0.0f64;
    for tri in &triangles {
        let v321 = tri.c.x as f64 * tri.b.y as f64 * tri.a.z as f64;
        let v231 = tri.b.x as f64 * tri.c.y as f64 * tri.a.z as f64;
        let v312 = tri.c.x as f64 * tri.a.y as f64 * tri.b.z as f64;
        let v132 = tri.a.x as f64 * tri.c.y as f64 * tri.b.z as f64;
        let v213 = tri.b.x as f64 * tri.a.y as f64 * tri.c.z as f64;
        let v123 = tri.a.x as f64 * tri.b.y as f64 * tri.c.z as f64;
        volume += (-v321 + v231 + v312 - v132 - v213 + v123) / 6.0;
    }

    let info = serde_json::json!({
        "source": source,
        "triangles": triangles.len(),
        "vertices": triangles.len() * 3,
        "bbox": {
            "min": [bbox.min_x, bbox.min_y, bbox.min_z],
            "max": [bbox.max_x, bbox.max_y, bbox.max_z],
            "size": [bbox.max_x - bbox.min_x, bbox.max_y - bbox.min_y, bbox.max_z - bbox.min_z],
        },
        "volume_mm3": volume.abs(),
    });

    if json_output {
        println!("{}", serde_json::to_string_pretty(&info).unwrap());
    } else {
        eprintln!("mesh info ({}):", source);
        eprintln!("  triangles: {}", triangles.len());
        eprintln!(
            "  bbox: ({:.2},{:.2},{:.2}) to ({:.2},{:.2},{:.2})",
            bbox.min_x, bbox.min_y, bbox.min_z, bbox.max_x, bbox.max_y, bbox.max_z
        );
        eprintln!(
            "  size: {:.2} x {:.2} x {:.2} mm",
            bbox.max_x - bbox.min_x,
            bbox.max_y - bbox.min_y,
            bbox.max_z - bbox.min_z
        );
        eprintln!("  volume: {:.2} mm^3", volume.abs());
    }
    Ok(())
}

fn cmd_mesh_export_stl(input: &Path, output: &Path) -> Result<(), String> {
    let positions = read_positions_bin(&input.join("positions.bin"))?;
    write_binary_stl(output, &positions)?;
    eprintln!(
        "export-stl: {} triangles -> {}",
        positions.len() / 9,
        output.display()
    );
    Ok(())
}

fn cmd_mesh_export_3mf(input: &Path, output: &Path) -> Result<(), String> {
    let positions = read_positions_bin(&input.join("positions.bin"))?;
    write_3mf(output, &positions)?;
    eprintln!(
        "export-3mf: {} triangles -> {}",
        positions.len() / 9,
        output.display()
    );
    Ok(())
}

// ===========================================================================
// Island command implementations — wraps islands::* (unchanged from original)
// ===========================================================================

fn cmd_rasterize(input: &Path, output: &Path, px_mm: f64, layer_height: f64) -> Result<(), String> {
    ensure_dir(output)?;
    ensure_dir(&output.join("layers"))?;

    let flat = read_positions_bin(&input.join("positions.bin"))?;
    let info: serde_json::Value = read_json(&input.join("mesh-info.json"))?;
    let bbox: BBox =
        serde_json::from_value(info["bbox"].clone()).map_err(|e| format!("Parse bbox: {e}"))?;

    let triangles = parse_triangles(&flat);

    let t0 = Instant::now();
    let (masks, grid_width, grid_height, num_layers, origin_x, origin_z) =
        rasterize_for_island_scan(
            &triangles,
            bbox.min_x as f64,
            bbox.max_x as f64,
            bbox.min_y as f64,
            bbox.max_y as f64,
            bbox.min_z as f64,
            bbox.max_z as f64,
            px_mm,
            layer_height,
        );
    let raster_ms = t0.elapsed().as_secs_f64() * 1000.0;

    let params = serde_json::json!({
        "px_mm": px_mm,
        "layer_height_mm": layer_height,
        "grid_width": grid_width,
        "grid_height": grid_height,
        "origin_x": origin_x,
        "origin_z": origin_z,
        "num_layers": num_layers,
        "bbox": bbox,
    });
    write_json(&output.join("params.json"), &params)?;

    let total_px: u64 = masks.iter().map(|m| m.pixel_count()).sum();
    for (i, mask) in masks.iter().enumerate() {
        write_rle_mask_json(
            &output
                .join("layers")
                .join(format!("{:03}.mask.rle.json", i)),
            mask,
        )?;
    }

    let summary = serde_json::json!({
        "layers": num_layers,
        "grid": { "width": grid_width, "height": grid_height },
        "total_solid_px": total_px,
        "raster_ms": raster_ms,
    });
    write_json(&output.join("raster-summary.json"), &summary)?;

    eprintln!(
        "rasterize: {}x{}, {} layers, {} solid px, {:.0}ms",
        grid_width, grid_height, num_layers, total_px, raster_ms
    );
    Ok(())
}

fn cmd_scan(
    input: &PathBuf,
    output: &PathBuf,
    buffer_mm: f64,
    connectivity: u8,
) -> Result<(), String> {
    ensure_dir(&output.join("layers"))?;

    let params: serde_json::Value = read_json(&input.join("params.json"))?;
    let px_mm = params["px_mm"].as_f64().unwrap();
    let num_layers = params["num_layers"].as_u64().unwrap() as usize;
    let conn = if connectivity == 8 {
        Connectivity::Eight
    } else {
        Connectivity::Four
    };

    let t0 = Instant::now();
    let mut prev_mask: Option<RleMask> = None;
    let mut total_candidates = 0u64;

    for l in 0..num_layers {
        let mask =
            read_rle_mask_json(&input.join("layers").join(format!("{:03}.mask.rle.json", l)))?;
        let result = scan_layer(&mask, prev_mask.as_ref(), px_mm, buffer_mm, conn);

        write_rle_labels_json(
            &output
                .join("layers")
                .join(format!("{:03}.candidates.rle.json", l)),
            &result.labels,
        )?;
        write_json(
            &output
                .join("layers")
                .join(format!("{:03}.components.json", l)),
            &result.components,
        )?;

        total_candidates += result
            .components
            .iter()
            .map(|c| c.area_px as u64)
            .sum::<u64>();
        prev_mask = Some(mask);
    }
    let scan_ms = t0.elapsed().as_secs_f64() * 1000.0;

    let mut out_params: serde_json::Value = read_json(&input.join("params.json"))?;
    out_params["support_buffer_mm"] = serde_json::json!(buffer_mm);
    out_params["connectivity"] = serde_json::json!(connectivity);
    if output != input {
        for l in 0..num_layers {
            let src = input.join("layers").join(format!("{:03}.mask.rle.json", l));
            let dst = output
                .join("layers")
                .join(format!("{:03}.mask.rle.json", l));
            if src != dst {
                let _ = std::fs::copy(&src, &dst);
            }
        }
    }
    write_json(&output.join("params.json"), &out_params)?;

    let summary = serde_json::json!({
        "layers": num_layers,
        "total_candidate_px": total_candidates,
        "scan_ms": scan_ms,
    });
    write_json(&output.join("scan-summary.json"), &summary)?;

    eprintln!(
        "scan: {} layers, {} candidate px, {:.0}ms",
        num_layers, total_candidates, scan_ms
    );
    Ok(())
}

fn cmd_track(input: &Path, output: &Path, overlap: i32, neighborhood: i32) -> Result<(), String> {
    ensure_dir(&output.join("layers"))?;
    ensure_dir(&output.join("tracker-state"))?;

    let params: serde_json::Value = read_json(&input.join("params.json"))?;
    let px_mm = params["px_mm"].as_f64().unwrap();
    let num_layers = params["num_layers"].as_u64().unwrap() as usize;

    let mut tracker = IslandTracker::new(px_mm, overlap, neighborhood);
    let mut island_labels_all: Vec<RleLabels> = Vec::new();

    let t0 = Instant::now();
    for l in 0..num_layers {
        let mask =
            read_rle_mask_json(&input.join("layers").join(format!("{:03}.mask.rle.json", l)))?;
        let candidates = read_rle_labels_json(
            &input
                .join("layers")
                .join(format!("{:03}.candidates.rle.json", l)),
        )?;
        let components: Vec<ComponentInfo> = read_json(
            &input
                .join("layers")
                .join(format!("{:03}.components.json", l)),
        )?;

        let prev_labels = if l > 0 {
            Some(&island_labels_all[l - 1])
        } else {
            None
        };
        let is_top = l == num_layers.saturating_sub(1);
        let island_labels = tracker.process_layer(
            l as u32,
            &candidates,
            &components,
            prev_labels,
            &mask,
            is_top,
        );

        write_rle_labels_json(
            &output
                .join("layers")
                .join(format!("{:03}.island-labels.rle.json", l)),
            &island_labels,
        )?;
        island_labels_all.push(island_labels);

        let islands = tracker.get_islands();
        write_json(
            &output
                .join("tracker-state")
                .join(format!("{:03}.islands.json", l)),
            &islands,
        )?;
    }
    let track_ms = t0.elapsed().as_secs_f64() * 1000.0;

    tracker.finalize_islands(num_layers.saturating_sub(1) as u32);
    let islands = tracker.get_islands();
    write_json(&output.join("islands.json"), &islands)?;

    let mut out_params: serde_json::Value = read_json(&input.join("params.json"))?;
    out_params["min_overlap_px"] = serde_json::json!(overlap);
    out_params["overlap_neighborhood_px"] = serde_json::json!(neighborhood);
    write_json(&output.join("params.json"), &out_params)?;

    let summary = serde_json::json!({
        "islands_total": islands.len(),
        "track_ms": track_ms,
    });
    write_json(&output.join("track-summary.json"), &summary)?;

    eprintln!("track: {} islands, {:.0}ms", islands.len(), track_ms);
    Ok(())
}

fn cmd_analyze(input: &Path, output: &Path, min_area: f64) -> Result<(), String> {
    ensure_dir(output)?;

    let params: serde_json::Value = read_json(&input.join("params.json"))?;
    let layer_height = params["layer_height_mm"].as_f64().unwrap();

    let mut islands: Vec<Island> = read_json(&input.join("islands.json"))?;

    for island in &mut islands {
        let vol: f64 = island
            .per_layer_area_mm2
            .values()
            .map(|&a| a * layer_height)
            .sum();
        island.volume_mm3 = Some(vol);
        let max_area = island
            .per_layer_area_mm2
            .values()
            .copied()
            .fold(0.0_f64, f64::max);
        island.max_area_mm2 = Some(max_area);
        island.compute_centroid();
    }

    let filtered: Vec<&Island> = islands
        .iter()
        .filter(|i| !i.is_merged_placeholder && i.max_area_mm2.unwrap_or(0.0) >= min_area)
        .collect();

    let result = serde_json::json!({
        "islands_total": islands.len(),
        "islands_filtered": filtered.len(),
        "min_area_mm2": min_area,
        "islands": filtered,
    });
    write_json(&output.join("result.json"), &result)?;

    eprintln!(
        "analyze: {} total -> {} filtered (min_area={} mm2)",
        islands.len(),
        filtered.len(),
        min_area
    );
    Ok(())
}

// One parameter per command-line flag.
#[allow(clippy::too_many_arguments)]
fn cmd_island_full(
    input: &Path,
    output: &Path,
    px_mm: f64,
    layer_height: f64,
    buffer: f64,
    connectivity: u8,
    overlap: i32,
    neighborhood: i32,
    min_area: f64,
    params_json: &Option<PathBuf>,
    json_output: bool,
) -> Result<(), String> {
    ensure_dir(output)?;
    ensure_dir(&output.join("layers"))?;
    ensure_dir(&output.join("tracker-state"))?;

    let (px_mm, layer_height, buffer, connectivity, overlap, neighborhood, min_area) =
        if let Some(pj) = params_json {
            let p: serde_json::Value = read_json(pj)?;
            (
                p.get("px_mm").and_then(|v| v.as_f64()).unwrap_or(px_mm),
                p.get("layer_height_mm")
                    .and_then(|v| v.as_f64())
                    .unwrap_or(layer_height),
                p.get("support_buffer_mm")
                    .and_then(|v| v.as_f64())
                    .unwrap_or(buffer),
                p.get("connectivity")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(connectivity as u64) as u8,
                p.get("min_overlap_px")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(overlap as i64) as i32,
                p.get("overlap_neighborhood_px")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(neighborhood as i64) as i32,
                p.get("min_island_area_mm2")
                    .and_then(|v| v.as_f64())
                    .unwrap_or(min_area),
            )
        } else {
            (
                px_mm,
                layer_height,
                buffer,
                connectivity,
                overlap,
                neighborhood,
                min_area,
            )
        };

    let flat = load_binary_stl(input)?;
    let triangles = parse_triangles(&flat);
    let bbox = compute_bbox(&triangles);

    write_positions_bin(&output.join("positions.bin"), &flat)?;
    write_json(
        &output.join("mesh-info.json"),
        &serde_json::json!({
            "triangles": triangles.len(), "bbox": bbox,
        }),
    )?;

    let t_raster = Instant::now();
    let (masks, gw, gh, nl, ox, oz) = rasterize_for_island_scan(
        &triangles,
        bbox.min_x as f64,
        bbox.max_x as f64,
        bbox.min_y as f64,
        bbox.max_y as f64,
        bbox.min_z as f64,
        bbox.max_z as f64,
        px_mm,
        layer_height,
    );
    let raster_ms = t_raster.elapsed().as_secs_f64() * 1000.0;
    let total_px: u64 = masks.iter().map(|m| m.pixel_count()).sum();

    for (i, mask) in masks.iter().enumerate() {
        write_rle_mask_json(
            &output
                .join("layers")
                .join(format!("{:03}.mask.rle.json", i)),
            mask,
        )?;
    }

    let conn = if connectivity == 8 {
        Connectivity::Eight
    } else {
        Connectivity::Four
    };

    let t_scan = Instant::now();
    let mut layer_results = Vec::new();
    for (i, mask) in masks.iter().enumerate() {
        let prev = if i > 0 { Some(&masks[i - 1]) } else { None };
        let r = scan_layer(mask, prev, px_mm, buffer, conn);
        write_rle_labels_json(
            &output
                .join("layers")
                .join(format!("{:03}.candidates.rle.json", i)),
            &r.labels,
        )?;
        write_json(
            &output
                .join("layers")
                .join(format!("{:03}.components.json", i)),
            &r.components,
        )?;
        layer_results.push(r);
    }

    let mut tracker = IslandTracker::new(px_mm, overlap, neighborhood);
    let mut island_labels_all: Vec<RleLabels> = Vec::new();

    for (l, lr) in layer_results.iter().enumerate() {
        let prev_labels = if l > 0 {
            Some(&island_labels_all[l - 1])
        } else {
            None
        };
        let is_top = l == layer_results.len().saturating_sub(1);
        let island_labels = tracker.process_layer(
            l as u32,
            &lr.labels,
            &lr.components,
            prev_labels,
            &lr.solid_mask,
            is_top,
        );
        write_rle_labels_json(
            &output
                .join("layers")
                .join(format!("{:03}.island-labels.rle.json", l)),
            &island_labels,
        )?;
        let snap = tracker.get_islands();
        write_json(
            &output
                .join("tracker-state")
                .join(format!("{:03}.islands.json", l)),
            &snap,
        )?;
        island_labels_all.push(island_labels);
    }
    tracker.finalize_islands(nl.saturating_sub(1) as u32);
    let mut islands = tracker.get_islands();
    let scan_ms = t_scan.elapsed().as_secs_f64() * 1000.0;

    for island in &mut islands {
        let vol: f64 = island
            .per_layer_area_mm2
            .values()
            .map(|&a| a * layer_height)
            .sum();
        island.volume_mm3 = Some(vol);
        let max_a = island
            .per_layer_area_mm2
            .values()
            .copied()
            .fold(0.0_f64, f64::max);
        island.max_area_mm2 = Some(max_a);
        island.compute_centroid();
    }
    let filtered: Vec<&Island> = islands
        .iter()
        .filter(|i| !i.is_merged_placeholder && i.max_area_mm2.unwrap_or(0.0) >= min_area)
        .collect();

    write_json(&output.join("islands.json"), &islands)?;

    let params_out = serde_json::json!({
        "px_mm": px_mm, "layer_height_mm": layer_height,
        "support_buffer_mm": buffer, "connectivity": connectivity,
        "min_overlap_px": overlap, "overlap_neighborhood_px": neighborhood,
        "min_island_area_mm2": min_area,
        "grid_width": gw, "grid_height": gh,
        "origin_x": ox, "origin_z": oz,
        "num_layers": nl, "bbox": bbox,
    });
    write_json(&output.join("params.json"), &params_out)?;

    let result = serde_json::json!({
        "stl": input.display().to_string(),
        "triangles": triangles.len(),
        "grid": { "width": gw, "height": gh },
        "layers": nl,
        "solid_pixels": total_px,
        "islands_total": islands.len(),
        "islands_filtered": filtered.len(),
        "raster_ms": raster_ms,
        "scan_ms": scan_ms,
        "total_ms": raster_ms + scan_ms,
        "params": params_out,
        "islands": filtered,
    });
    write_json(&output.join("result.json"), &result)?;

    if json_output {
        println!("{}", serde_json::to_string_pretty(&result).unwrap());
    } else {
        eprintln!(
            "full: {} tris, {}x{}, {} layers, {} solid px",
            triangles.len(),
            gw,
            gh,
            nl,
            total_px
        );
        eprintln!(
            "  raster={:.0}ms scan={:.0}ms total={:.0}ms",
            raster_ms,
            scan_ms,
            raster_ms + scan_ms
        );
        eprintln!(
            "  islands: {} total, {} filtered",
            islands.len(),
            filtered.len()
        );
    }
    Ok(())
}

// One parameter per command-line flag.
#[allow(clippy::too_many_arguments)]
fn cmd_island_bench(
    input: &Path,
    px_mm: f64,
    layer_height: f64,
    buffer: f64,
    connectivity: u8,
    overlap: i32,
    neighborhood: i32,
    min_area: f64,
    iterations: u32,
    json_output: bool,
) -> Result<(), String> {
    let flat = load_binary_stl(input)?;
    let triangles = parse_triangles(&flat);
    let bbox = compute_bbox(&triangles);
    let conn = if connectivity == 8 {
        Connectivity::Eight
    } else {
        Connectivity::Four
    };

    if !json_output {
        eprintln!(
            "Benchmarking: {} ({} triangles)",
            input.display(),
            triangles.len()
        );
        eprintln!(
            "  px_mm={} layer_h={} buffer={} conn={} overlap={} neighborhood={}",
            px_mm, layer_height, buffer, connectivity, overlap, neighborhood
        );
        eprintln!("  {} iterations, reporting best\n", iterations);
    }

    let mut best_read_ms = f64::MAX;
    let mut best_raster_ms = f64::MAX;
    let mut best_scan_ms = f64::MAX;
    let mut best_track_ms = f64::MAX;
    let mut best_analyze_ms = f64::MAX;
    let mut best_total_ms = f64::MAX;
    let mut final_layers = 0usize;
    let mut final_grid = (0i32, 0i32);
    let mut final_solid_px = 0u64;
    let mut final_islands_total = 0usize;
    let mut final_islands_filtered = 0usize;

    for iter in 0..iterations {
        let t0 = Instant::now();
        let flat2 = load_binary_stl(input)?;
        let tris = parse_triangles(&flat2);
        let read_ms = t0.elapsed().as_secs_f64() * 1000.0;

        let t1 = Instant::now();
        let (masks, gw, gh, nl, _ox, _oz) = rasterize_for_island_scan(
            &tris,
            bbox.min_x as f64,
            bbox.max_x as f64,
            bbox.min_y as f64,
            bbox.max_y as f64,
            bbox.min_z as f64,
            bbox.max_z as f64,
            px_mm,
            layer_height,
        );
        let raster_ms = t1.elapsed().as_secs_f64() * 1000.0;

        let t2 = Instant::now();
        let mut layer_results = Vec::with_capacity(nl);
        for (i, mask) in masks.iter().enumerate() {
            let prev = if i > 0 { Some(&masks[i - 1]) } else { None };
            layer_results.push(scan_layer(mask, prev, px_mm, buffer, conn));
        }
        let scan_ms = t2.elapsed().as_secs_f64() * 1000.0;

        let t3 = Instant::now();
        let mut tracker = IslandTracker::new(px_mm, overlap, neighborhood);
        let mut island_labels: Vec<RleLabels> = Vec::with_capacity(nl);
        for (l, lr) in layer_results.iter().enumerate() {
            let prev = if l > 0 {
                Some(&island_labels[l - 1])
            } else {
                None
            };
            let is_top = l == nl.saturating_sub(1);
            let il = tracker.process_layer(
                l as u32,
                &lr.labels,
                &lr.components,
                prev,
                &lr.solid_mask,
                is_top,
            );
            island_labels.push(il);
        }
        tracker.finalize_islands(nl.saturating_sub(1) as u32);
        let mut islands = tracker.get_islands();
        let track_ms = t3.elapsed().as_secs_f64() * 1000.0;

        let t4 = Instant::now();
        for island in &mut islands {
            let vol: f64 = island
                .per_layer_area_mm2
                .values()
                .map(|&a| a * layer_height)
                .sum();
            island.volume_mm3 = Some(vol);
            let max_a = island
                .per_layer_area_mm2
                .values()
                .copied()
                .fold(0.0_f64, f64::max);
            island.max_area_mm2 = Some(max_a);
            island.compute_centroid();
        }
        let filtered_count = islands
            .iter()
            .filter(|i| !i.is_merged_placeholder && i.max_area_mm2.unwrap_or(0.0) >= min_area)
            .count();
        let analyze_ms = t4.elapsed().as_secs_f64() * 1000.0;

        let total_ms = read_ms + raster_ms + scan_ms + track_ms + analyze_ms;
        if total_ms < best_total_ms {
            best_read_ms = read_ms;
            best_raster_ms = raster_ms;
            best_scan_ms = scan_ms;
            best_track_ms = track_ms;
            best_analyze_ms = analyze_ms;
            best_total_ms = total_ms;
            final_layers = nl;
            final_grid = (gw, gh);
            final_solid_px = masks.iter().map(|m| m.pixel_count()).sum();
            final_islands_total = islands.len();
            final_islands_filtered = filtered_count;
        }

        if !json_output {
            eprintln!("  iter {}: read={:.0} raster={:.0} scan={:.0} track={:.0} analyze={:.0} total={:.0}ms",
                iter + 1, read_ms, raster_ms, scan_ms, track_ms, analyze_ms, total_ms);
        }
    }

    if json_output {
        let result = serde_json::json!({
            "stl": input.display().to_string(),
            "triangles": triangles.len(),
            "grid": { "width": final_grid.0, "height": final_grid.1 },
            "layers": final_layers,
            "solid_pixels": final_solid_px,
            "islands_total": final_islands_total,
            "islands_filtered": final_islands_filtered,
            "iterations": iterations,
            "best_ms": {
                "read_stl": best_read_ms,
                "rasterize": best_raster_ms,
                "scan": best_scan_ms,
                "track": best_track_ms,
                "analyze": best_analyze_ms,
                "total": best_total_ms,
            },
            "throughput": {
                "layers_per_sec": final_layers as f64 / (best_total_ms / 1000.0),
                "mpx_per_sec": final_solid_px as f64 / (best_total_ms / 1000.0) / 1e6,
            },
            "params": {
                "px_mm": px_mm, "layer_height_mm": layer_height,
                "support_buffer_mm": buffer, "connectivity": connectivity,
                "min_overlap_px": overlap, "overlap_neighborhood_px": neighborhood,
                "min_island_area_mm2": min_area,
            },
        });
        println!("{}", serde_json::to_string_pretty(&result).unwrap());
    } else {
        eprintln!();
        eprintln!("=== Best of {} ============================", iterations);
        eprintln!("  read-stl:    {:>8.1} ms", best_read_ms);
        eprintln!("  rasterize:   {:>8.1} ms", best_raster_ms);
        eprintln!("  scan:        {:>8.1} ms", best_scan_ms);
        eprintln!("  track:       {:>8.1} ms", best_track_ms);
        eprintln!("  analyze:     {:>8.1} ms", best_analyze_ms);
        eprintln!("  -------------------------");
        eprintln!("  total:       {:>8.1} ms", best_total_ms);
        eprintln!();
        eprintln!(
            "  {}x{} grid, {} layers, {} solid px",
            final_grid.0, final_grid.1, final_layers, final_solid_px
        );
        eprintln!(
            "  {} islands ({} filtered)",
            final_islands_total, final_islands_filtered
        );
        eprintln!(
            "  {:.0} layers/s, {:.1} Mpx/s",
            final_layers as f64 / (best_total_ms / 1000.0),
            final_solid_px as f64 / (best_total_ms / 1000.0) / 1e6
        );
    }
    Ok(())
}

// ===========================================================================
// Island RLE debug commands — wraps islands::rle
// ===========================================================================

fn cmd_rle_label(
    input: &Path,
    output: &Path,
    connectivity: u8,
    json_output: bool,
) -> Result<(), String> {
    ensure_dir(output)?;
    let mask = read_rle_mask_json(input)?;
    let conn = if connectivity == 8 {
        Connectivity::Eight
    } else {
        Connectivity::Four
    };
    let (labels, components) = rle::rle_label_components(&mask, conn);

    write_rle_labels_json(&output.join("labels.rle.json"), &labels)?;
    write_json(&output.join("components.json"), &components)?;

    if json_output {
        println!(
            "{}",
            serde_json::to_string_pretty(&serde_json::json!({
                "components": components.len(),
                "connectivity": connectivity,
                "grid": { "width": mask.width, "height": mask.height },
            }))
            .unwrap()
        );
    } else {
        eprintln!(
            "rle-label: {} components ({}x{}, {}-connected)",
            components.len(),
            mask.width,
            mask.height,
            connectivity
        );
    }
    Ok(())
}

fn cmd_rle_subtract(mask_a: &Path, mask_b: &Path, output: &Path) -> Result<(), String> {
    let a = read_rle_mask_json(mask_a)?;
    let b = read_rle_mask_json(mask_b)?;
    let result = rle::rle_subtract(&a, &b);
    write_rle_mask_json(output, &result)?;
    eprintln!(
        "rle-subtract: {} px - {} px = {} px",
        a.pixel_count(),
        b.pixel_count(),
        result.pixel_count()
    );
    Ok(())
}

// ===========================================================================
// Slice command implementations — wraps engine::slice_with_progress_v3_to_path
// ===========================================================================

/// This process's resident memory and CPU time, read the same way on Linux,
/// macOS and Windows. Resident memory comes from sysinfo, as the engine's
/// `diag_read_rss_mb` does: `/proc/self/status` exists only on Linux, so macOS
/// and Windows used to report 0. CPU time comes from `getrusage` where there is
/// one, for the user/system split, and from sysinfo elsewhere.
///
/// Keep one probe per thread and reuse it: building a fresh `System` for every
/// reading would allocate into the very RSS it measures.
struct ProcessProbe {
    sys: sysinfo::System,
    pid: Option<sysinfo::Pid>,
}

impl ProcessProbe {
    fn new() -> Self {
        Self {
            sys: sysinfo::System::new(),
            pid: sysinfo::get_current_pid().ok(),
        }
    }

    /// Current resident set size in bytes, and whole-process CPU seconds
    /// (user + system, summed over all threads). `None` where a figure
    /// cannot be read.
    fn read(&mut self) -> (Option<u64>, Option<f64>) {
        let refresh = sysinfo::ProcessRefreshKind::nothing().with_memory();
        #[cfg(not(unix))]
        let refresh = refresh.with_cpu();
        let process = self.pid.and_then(|pid| {
            self.sys.refresh_processes_specifics(
                sysinfo::ProcessesToUpdate::Some(&[pid]),
                false,
                refresh,
            );
            self.sys.process(pid)
        });
        let rss = process.map(|p| p.memory());
        #[cfg(unix)]
        let cpu = cpu_user_system_seconds().map(|(user, system)| user + system);
        #[cfg(not(unix))]
        let cpu = process.map(|p| p.accumulated_cpu_time() as f64 / 1000.0);
        (rss, cpu)
    }
}

#[cfg(unix)]
fn rusage_self() -> Option<libc::rusage> {
    let mut usage = std::mem::MaybeUninit::<libc::rusage>::uninit();
    if unsafe { libc::getrusage(libc::RUSAGE_SELF, usage.as_mut_ptr()) } != 0 {
        return None;
    }
    Some(unsafe { usage.assume_init() })
}

/// User and system CPU seconds, summed over all threads.
#[cfg(unix)]
fn cpu_user_system_seconds() -> Option<(f64, f64)> {
    let u = rusage_self()?;
    Some((
        u.ru_utime.tv_sec as f64 + u.ru_utime.tv_usec as f64 / 1e6,
        u.ru_stime.tv_sec as f64 + u.ru_stime.tv_usec as f64 / 1e6,
    ))
}

/// sysinfo reports only the total, so there is no split here.
#[cfg(not(unix))]
fn cpu_user_system_seconds() -> Option<(f64, f64)> {
    None
}

/// The operating system's high-water mark for this process's resident memory,
/// so transient peaks between samples still count. sysinfo has no peak figure.
#[cfg(unix)]
fn peak_rss_bytes() -> Option<u64> {
    let u = rusage_self()?;
    // ru_maxrss: kilobytes on Linux, bytes on macOS.
    #[cfg(target_os = "macos")]
    return Some(u.ru_maxrss as u64);
    #[cfg(not(target_os = "macos"))]
    return Some(u.ru_maxrss as u64 * 1024);
}

/// The peak working set, Windows' counterpart of `ru_maxrss`.
#[cfg(windows)]
fn peak_rss_bytes() -> Option<u64> {
    use windows_sys::Win32::System::ProcessStatus::{
        K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS,
    };
    use windows_sys::Win32::System::Threading::GetCurrentProcess;
    let mut counters = PROCESS_MEMORY_COUNTERS {
        cb: std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32,
        ..Default::default()
    };
    let ok = unsafe { K32GetProcessMemoryInfo(GetCurrentProcess(), &mut counters, counters.cb) };
    (ok != 0).then_some(counters.PeakWorkingSetSize as u64)
}

#[cfg(not(any(unix, windows)))]
fn peak_rss_bytes() -> Option<u64> {
    None
}

/// Slicer-process CPU + RSS. CPU time aggregates all rayon worker threads, so
/// cpu_percent can exceed 100% under parallelism. `samples` is the periodic
/// RSS/CPU time series gathered during the run. A figure the platform cannot
/// provide is null.
fn capture_resources(
    wall_s: f64,
    samples: Vec<serde_json::Value>,
    sample_interval_ms: u64,
) -> serde_json::Value {
    let (end_rss, cpu_total_s) = ProcessProbe::new().read();
    let split = cpu_user_system_seconds();

    // Peak CPU% across the sampled series (transient spikes the average hides).
    let peak_sample_cpu = samples
        .iter()
        .filter_map(|s| s.get("cpu_percent").and_then(|v| v.as_f64()))
        .fold(0.0_f64, f64::max);

    serde_json::json!({
        "cpu_user_s": split.map(|(user, _)| user),
        "cpu_system_s": split.map(|(_, system)| system),
        "cpu_total_s": cpu_total_s,
        "cpu_percent": cpu_total_s.map(|cpu| if wall_s > 0.0 { cpu / wall_s * 100.0 } else { 0.0 }),
        "peak_sample_cpu_percent": peak_sample_cpu,
        "peak_rss_bytes": peak_rss_bytes(),
        "end_rss_bytes": end_rss,
        "sample_interval_ms": sample_interval_ms,
        "sample_count": samples.len(),
        "samples": samples,
    })
}

/// Resolves `(support_halo_enabled, effective_radius_mm)` for standalone CLI runs.
///
/// - If `--no-support-halo` is passed, `support_halo_enabled` is always `false`.
/// - If `--support-halo`, `--support-halo-auto`, or any granular `--support-halo-*`
///   flag is passed on the command line (or differs from the default), `support_halo_enabled`
///   is implicitly set to `true`.
/// - If `--support-halo-radius-px > 0` was passed without an explicit `--support-halo-radius-mm`,
///   `effective_radius_mm` is set to `0.0` so the engine falls back to `support_halo_radius_px`.
#[allow(clippy::too_many_arguments)]
fn resolve_cli_support_halo_enabled(
    support_halo: bool,
    no_support_halo: bool,
    support_halo_auto: bool,
    support_halo_radius_px: u32,
    support_halo_radius_mm: f32,
    support_halo_inverse_scale_percent: f32,
    support_halo_max_intensity: f32,
    support_halo_profile: &str,
    support_halo_scope: &str,
    support_halo_max_tip_diameter_mm: f32,
    raw_args: &[String],
) -> (bool, f32) {
    if no_support_halo {
        return (false, support_halo_radius_mm);
    }

    let explicit_mm_flag = raw_args
        .iter()
        .any(|a| a == "--support-halo-radius-mm" || a.starts_with("--support-halo-radius-mm="));
    let any_granular_arg = raw_args.iter().any(|a| {
        a.starts_with("--support-halo-") && a != "--support-halo" && a != "--no-support-halo"
    }) || support_halo_auto
        || support_halo_radius_px > 0
        || (support_halo_radius_mm - 0.15).abs() > 1e-6
        || (support_halo_inverse_scale_percent - 100.0).abs() > 1e-6
        || (support_halo_max_intensity - 25.0).abs() > 1e-6
        || !support_halo_profile.eq_ignore_ascii_case("donut")
        || !support_halo_scope.eq_ignore_ascii_case("tips_only")
        || (support_halo_max_tip_diameter_mm - 0.80).abs() > 1e-6;

    let enabled = support_halo || any_granular_arg;
    let effective_radius_mm =
        if support_halo_radius_px > 0 && !explicit_mm_flag && !support_halo_auto {
            0.0
        } else {
            support_halo_radius_mm
        };
    (enabled, effective_radius_mm)
}

// One parameter per command-line flag.
#[allow(clippy::too_many_arguments)]
fn cmd_slice_run(
    input: &Path,
    output: &Path,
    layer_height: f32,
    build_width_mm: f32,
    build_depth_mm: f32,
    source_width_px: u32,
    source_height_px: u32,
    png_compression: &str,
    anti_aliasing: &str,
    anti_aliasing_mode: &str,
    blur_brush_radius_px: u32,
    blur_brush_kernel: &str,
    blur_brush_sigma_x: f32,
    blur_brush_sigma_y: f32,
    z_blur_radius_layers: u32,
    z_blur_kernel: &str,
    z_blur_sigma: f32,
    z_blend_look_back: u32,
    aa_on_supports: bool,
    support_halo: bool,
    no_support_halo: bool,
    support_halo_auto: bool,
    _no_support_halo_auto: bool,
    support_halo_radius_px: u32,
    support_halo_radius_mm: f32,
    support_halo_inverse_scale_percent: f32,
    support_halo_max_intensity: f32,
    support_halo_profile: &str,
    support_halo_scope: &str,
    support_halo_max_tip_diameter_mm: f32,
    x_packing_mode: &str,
    mirror_x: bool,
    mirror_y: bool,
    format_version: &Option<String>,
    min_aa_alpha: f32,
    dither: bool,
    dither_bit_depth: Option<u32>,
    dither_device_gamma: f64,
    sample_interval_ms: u64,
    metadata_json: &str,
    job_path: &Option<PathBuf>,
    json_output: bool,
) -> Result<(), String> {
    let width_px = match x_packing_mode {
        "none" => source_width_px,
        "rgb8_div3" => {
            if !source_width_px.is_multiple_of(3) {
                return Err(format!(
                    "source_width_px ({source_width_px}) must be divisible by 3 for x_packing_mode=rgb8_div3"
                ));
            }
            source_width_px / 3
        }
        "gray3_div2" => {
            if !source_width_px.is_multiple_of(2) {
                return Err(format!(
                    "source_width_px ({source_width_px}) must be divisible by 2 for x_packing_mode=gray3_div2"
                ));
            }
            source_width_px / 2
        }
        other => {
            return Err(format!(
                "Invalid x_packing_mode '{other}': expected one of none, rgb8_div3, gray3_div2"
            ));
        }
    };
    use dragonfruit_slicing_engine::engine::slice_with_progress_v3_to_path;
    use dragonfruit_slicing_engine::types::SliceJobV3;

    // Same flow as Tauri's slice_solid_native_to_temp_path:
    // load STL or positions.bin → build SliceJobV3 → dispatch to engine
    // Load STL, positions.bin, or .voxl container
    let is_positions_bin = input
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e == "bin")
        .unwrap_or(false);
    let is_voxl = is_voxl_file(input);

    let (flat, model_tri_count, mesh_encoding) = if is_positions_bin {
        let f = read_positions_bin(input)?;
        let count = (f.len() / 9) as u32;
        (f, count, "positions_bin".to_string())
    } else if is_voxl {
        let voxl = load_voxl(input)?;
        if !json_output {
            eprintln!(
                "slice: read VOXL file with {} triangles (model_triangles={}, mesh_encoding={})",
                voxl.total_triangle_count, voxl.model_triangle_count, voxl.mesh_encoding
            );
        }
        (
            voxl.triangles_xyz,
            voxl.model_triangle_count as u32,
            voxl.mesh_encoding,
        )
    } else {
        let f = load_binary_stl(input)?;
        let count = (f.len() / 9) as u32;
        (f, count, "stl".to_string())
    };

    if !flat.len().is_multiple_of(9) {
        return Err(format!("Invalid triangle buffer length: {}", flat.len()));
    }

    let job = if let Some(path) = job_path {
        let text = std::fs::read_to_string(path)
            .map_err(|e| format!("Failed to read --job {}: {e}", path.display()))?;
        slice_job_from_json(&text, flat, model_tri_count)?
    } else {
        let triangles = parse_triangles(&flat);
        let bbox = compute_bbox(&triangles);

        let model_height = bbox.max_z - bbox.min_z;
        let total_layers = (model_height / layer_height).ceil() as u32;
        if total_layers == 0 {
            return Err("Model has zero height".into());
        }

        // Determine output format from extension (same as Tauri: ext → find_encoder)
        let ext = output
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| format!(".{}", e))
            .unwrap_or_else(|| ".nanodlp".to_string());

        let raw_args: Vec<String> = std::env::args().collect();
        let (support_halo_enabled, effective_halo_radius_mm) = resolve_cli_support_halo_enabled(
            support_halo,
            no_support_halo,
            support_halo_auto,
            support_halo_radius_px,
            support_halo_radius_mm,
            support_halo_inverse_scale_percent,
            support_halo_max_intensity,
            support_halo_profile,
            support_halo_scope,
            support_halo_max_tip_diameter_mm,
            &raw_args,
        );

        SliceJobV3 {
            output_format: ext.clone(),
            source_width_px,
            source_height_px,
            width_px,
            height_px: source_height_px,
            x_packing_mode: x_packing_mode.to_string(),
            build_width_mm,
            build_depth_mm,
            layer_height_mm: layer_height,
            total_layers,
            export_thumbnail_png_base64: None,
            png_compression_strategy: png_compression.to_string(),
            container_compression_level: 2,
            anti_aliasing_level: anti_aliasing.to_string(),
            anti_aliasing_mode: anti_aliasing_mode.to_string(),
            blur_brush_radius_px,
            blur_brush_kernel: blur_brush_kernel.to_string(),
            blur_brush_sigma_x: blur_brush_sigma_x as f64,
            blur_brush_sigma_y: blur_brush_sigma_y as f64,
            z_blur_radius_layers,
            z_blur_kernel: z_blur_kernel.to_string(),
            z_blur_sigma: z_blur_sigma as f64,
            aa_on_supports,
            aa_preserve_material_boundaries: true,
            support_halo_enabled,
            support_halo_radius_px,
            support_halo_radius_mm: effective_halo_radius_mm,
            support_halo_inverse_scale_percent,
            support_halo_max_intensity_percent: support_halo_max_intensity,
            support_halo_profile: support_halo_profile.to_string(),
            support_halo_scope: support_halo_scope.to_string(),
            support_halo_max_tip_diameter_mm,
            model_triangle_count: model_tri_count,
            mirror_x,
            mirror_y,
            z_blend_look_back,
            z_blend_minimum_alpha_percent: 0.0,
            z_blend_max_alpha_percent: 90.0,
            z_blend_custom_lut: None,
            zaa_kernel: None,
            zaa_pattern: None,
            zaa_duplicate_z: None,
            dither_enabled: dither,
            dither_bit_depth,
            dither_device_gamma,
            triangles_xyz: flat,
            metadata_json: metadata_json.to_string(),
            format_version: format_version.clone(),
            minimum_aa_alpha_percent: min_aa_alpha,
            ..Default::default()
        }
    };

    // Periodic RSS/CPU sampler: a background thread records the process's
    // resident memory and CPU% every `sample_interval_ms` for the duration of
    // the slice, so the run can be diagnosed over time (not just peak/total).
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};
    let samples = Arc::new(Mutex::new(Vec::<serde_json::Value>::new()));
    let stop = Arc::new(AtomicBool::new(false));
    let sampler = if sample_interval_ms > 0 {
        let samples = Arc::clone(&samples);
        let stop = Arc::clone(&stop);
        let interval = std::time::Duration::from_millis(sample_interval_ms.max(10));
        let start = Instant::now();
        // Optional sidecar: stream each sample to disk (flushed per line) so the series
        // survives a kill that prevents the final --json emit — e.g. a cgroup OOM under a
        // MemoryMax cap. Enabled by the DF_RESOURCE_LOG env var (set by the bench harness).
        let log_path = std::env::var_os("DF_RESOURCE_LOG").map(PathBuf::from);
        Some(std::thread::spawn(move || {
            use std::io::Write;
            let mut log = log_path.and_then(|p| match std::fs::File::create(&p) {
                Ok(f) => Some(f),
                Err(e) => {
                    eprintln!("resource-log: cannot create {}: {e}", p.display());
                    None
                }
            });
            let mut probe = ProcessProbe::new();
            let mut last = Instant::now();
            let mut last_cpu = probe.read().1;
            while !stop.load(Ordering::Relaxed) {
                std::thread::sleep(interval);
                let now = Instant::now();
                let (rss, cpu) = probe.read();
                let dt = now.duration_since(last).as_secs_f64();
                let cpu_pct = match (cpu, last_cpu) {
                    (Some(cpu), Some(prev)) if dt > 0.0 => Some((cpu - prev) / dt * 100.0),
                    _ => None,
                };
                let sample = serde_json::json!({
                    "t_ms": start.elapsed().as_millis() as u64,
                    "rss_bytes": rss,
                    "rss_mb": rss.map(|rss| rss as f64 / 1_048_576.0),
                    "cpu_percent": cpu_pct,
                });
                if let Some(f) = log.as_mut() {
                    let _ = writeln!(f, "{}", serde_json::to_string(&sample).unwrap());
                    let _ = f.flush(); // per-line flush: a mid-run kill keeps everything so far
                }
                samples.lock().unwrap().push(sample);
                last = now;
                last_cpu = cpu;
            }
        }))
    } else {
        None
    };

    let t0 = Instant::now();
    let slice_result = slice_with_progress_v3_to_path(&job, output, None, None);
    let wall_s = t0.elapsed().as_secs_f64();

    // Stop the sampler regardless of slice success, then surface any error.
    stop.store(true, Ordering::Relaxed);
    if let Some(handle) = sampler {
        let _ = handle.join();
    }
    let samples_vec = Arc::try_unwrap(samples)
        .map(|m| m.into_inner().unwrap())
        .unwrap_or_default();
    let perf = slice_result.map_err(|e| format!("Slice failed: {e}"))?;

    let result = serde_json::json!({
        "output": output.display().to_string(),
        "format": job.output_format,
        "layers": job.total_layers,
        "layer_height_mm": job.layer_height_mm,
        "build_width_mm": job.build_width_mm,
        "build_depth_mm": job.build_depth_mm,
        "resolution_px": [job.source_width_px, job.source_height_px],
        "x_packing_mode": job.x_packing_mode,
        "model_triangle_count": job.model_triangle_count,
        "mesh_encoding": mesh_encoding,
        "anti_aliasing": { "level": job.anti_aliasing_level, "mode": job.anti_aliasing_mode,
            "blur_brush_radius_px": job.blur_brush_radius_px,
            "z_blur_radius_layers": job.z_blur_radius_layers,
            "z_blend_look_back": job.z_blend_look_back },
        "support_halo": {
            "enabled": job.support_halo_enabled,
            "radius_px": job.support_halo_radius_px,
            "radius_mm": job.support_halo_radius_mm,
            "inverse_scale_percent": job.support_halo_inverse_scale_percent,
            "max_intensity_percent": job.support_halo_max_intensity_percent,
            "profile": job.support_halo_profile,
            "scope": job.support_halo_scope,
            "max_tip_diameter_mm": job.support_halo_max_tip_diameter_mm
        },
        "dither": { "enabled": job.dither_enabled, "bit_depth": job.dither_bit_depth, "device_gamma": job.dither_device_gamma },
        "total_s": perf.total_s(),
        "wall_s": wall_s,
        "layers_per_second": perf.layers_per_second(),
        "perf": {
            "total_ns": perf.total_ns,
            "index_build_ns": perf.index_build_ns,
            "render_wall_ns": perf.render_wall_ns,
            "render_ns": perf.render_ns,
            "png_encode_ns": perf.png_encode_ns,
            "encode_ssaa_downsample_ns": perf.encode_ssaa_downsample_ns,
            "encode_blur_ns": perf.encode_blur_ns,
            "encode_dither_ns": perf.encode_dither_ns,
            "encode_support_merge_ns": perf.encode_support_merge_ns,
            "encode_format_ns": perf.encode_format_ns,
            "encode_png_ns": perf.encode_png_ns,
            "encode_thread_wall_ns": perf.encode_thread_wall_ns,
            "tail_remap_ns": perf.tail_remap_ns,
            "archive_encode_ns": perf.archive_encode_ns,
            "z_blend_backward_ns": perf.z_blend_backward_ns,
            "z_blend_forward_ns": perf.z_blend_forward_ns,
            "cross_blend_ns": perf.cross_blend_ns,
            "cross_blend_touched_pixels": perf.cross_blend_touched_pixels,
            "cross_blend_contributing_layers": perf.cross_blend_contributing_layers,
            "post_blur_ns": perf.post_blur_ns,
            "support_merge_ns": perf.support_merge_ns,
            "daa_post_threads": perf.daa_post_threads,
            "daa_post_buffer_depth": perf.daa_post_buffer_depth,
            "layers": perf.layers,
        },
        "resources": capture_resources(wall_s, samples_vec, sample_interval_ms),
    });

    if json_output {
        println!("{}", serde_json::to_string_pretty(&result).unwrap());
    } else {
        eprintln!(
            "slice: {} layers, {:.2}s ({:.0} layers/s) -> {}",
            job.total_layers,
            perf.total_s(),
            perf.layers_per_second(),
            output.display()
        );
    }
    Ok(())
}

/// Extract layer PNG from ZIP archive — same logic as Tauri's read_print_layer_png
fn extract_layer_png(archive_path: &PathBuf, layer: u32, output: &PathBuf) -> Result<(), String> {
    if layer == 0 {
        return Err("Layer number must be >= 1".into());
    }

    let file =
        std::fs::File::open(archive_path).map_err(|e| format!("Failed to open archive: {e}"))?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| format!("Failed to read ZIP: {e}"))?;

    // Tauri uses "{layer}.png" (1-based)
    let entry_name = format!("{}.png", layer);

    // Collect file listing first (before borrowing archive mutably for entry read)
    let file_listing: Vec<String> = (0..archive.len())
        .filter_map(|i| {
            archive
                .by_index(i)
                .ok()
                .and_then(|e| e.name().ok().map(|n| n.into_owned()))
        })
        .take(20)
        .collect();

    let mut entry = archive.by_name(&entry_name).map_err(|_| {
        format!(
            "Layer '{}' not found. Available: {}",
            entry_name,
            file_listing.join(", ")
        )
    })?;

    let mut buf = Vec::with_capacity(entry.size() as usize);
    entry
        .read_to_end(&mut buf)
        .map_err(|e| format!("Failed to read entry: {e}"))?;

    std::fs::write(output, &buf).map_err(|e| format!("Failed to write PNG: {e}"))?;

    eprintln!(
        "extract: layer {} ({} bytes) -> {}",
        layer,
        buf.len(),
        output.display()
    );
    Ok(())
}

fn cmd_slice_formats() {
    use dragonfruit_slicing_engine::encoders::registry::{find_encoder, supported_output_formats};

    let format_names = supported_output_formats();
    let mut formats = Vec::new();

    for name in &format_names {
        if let Some(enc) = find_encoder(name) {
            let mut info = serde_json::json!({
                "extension": name,
                "requires_area_stats": enc.requires_area_stats(),
                "requires_png_layers": enc.requires_png_layers(),
                "requires_raw_mask_layers": enc.requires_raw_mask_layers(),
            });
            // Add known version info for specific formats
            if *name == ".ctb" {
                info["versions"] = serde_json::json!(["v4", "v5", "v5enc"]);
            }
            formats.push(info);
        }
    }

    println!(
        "{}",
        serde_json::to_string_pretty(&serde_json::json!({
            "formats": formats,
        }))
        .unwrap()
    );
}

fn cmd_print_inspect(input: &PathBuf, json_output: bool) -> Result<(), String> {
    let file = std::fs::File::open(input).map_err(|e| format!("Failed to open: {e}"))?;
    let file_size = file.metadata().map(|m| m.len()).unwrap_or(0);

    let mut archive =
        zip::ZipArchive::new(file).map_err(|e| format!("Not a valid ZIP archive: {e}"))?;

    let total_entries = archive.len();
    let mut layer_count = 0u32;
    let mut numeric_layer_count = 0u32;
    let mut total_uncompressed = 0u64;
    let mut entries_info: Vec<serde_json::Value> = Vec::new();
    let mut manifest: Option<serde_json::Value> = None;

    let mut manifest_index: Option<usize> = None;

    for i in 0..total_entries {
        if let Ok(entry) = archive.by_index(i) {
            let Ok(name) = entry.name().map(|n| n.into_owned()) else {
                continue;
            };
            let size = entry.size();
            total_uncompressed += size;

            if name.ends_with(".png") {
                layer_count += 1;
                // Numeric-stemmed PNGs (e.g. "1.png") are true layers; named ones
                // like "3d.png"/"preview.png" are thumbnails. Used for the bench
                // correctness gate (numeric count must equal reported layers).
                let stem = &name[..name.len() - 4];
                if !stem.is_empty() && stem.bytes().all(|b| b.is_ascii_digit()) {
                    numeric_layer_count += 1;
                }
            }
            if name == "manifest.json" || name == "metadata.json" {
                manifest_index = Some(i);
            }

            entries_info.push(serde_json::json!({
                "name": name,
                "size": size,
            }));
        }
    }

    // Second pass: read manifest if found
    if let Some(idx) = manifest_index {
        if let Ok(mut entry) = archive.by_index(idx) {
            let mut content = String::new();
            std::io::Read::read_to_string(&mut entry, &mut content).ok();
            manifest = serde_json::from_str(&content).ok();
        }
    }

    let compression_ratio = if total_uncompressed > 0 {
        file_size as f64 / total_uncompressed as f64
    } else {
        1.0
    };

    if json_output {
        let mut result = serde_json::json!({
            "file": input.display().to_string(),
            "file_size_bytes": file_size,
            "format": "zip",
            "total_entries": total_entries,
            "layer_count": layer_count,
            "numeric_layer_count": numeric_layer_count,
            "total_uncompressed_bytes": total_uncompressed,
            "compression_ratio": format!("{:.2}", compression_ratio),
        });
        if let Some(m) = &manifest {
            result["manifest"] = m.clone();
        }
        println!("{}", serde_json::to_string_pretty(&result).unwrap());
    } else {
        eprintln!("inspect: {}", input.display());
        eprintln!("  format: ZIP ({} entries)", total_entries);
        eprintln!("  layers: {}", layer_count);
        eprintln!(
            "  size: {} bytes (uncompressed: {}, ratio: {:.2})",
            file_size, total_uncompressed, compression_ratio
        );
        if manifest.is_some() {
            eprintln!("  manifest: present");
        }
    }
    Ok(())
}

// One parameter per command-line flag.
#[allow(clippy::too_many_arguments)]
fn cmd_island_batch(
    inputs: &[PathBuf],
    output: &Path,
    px_mm: f64,
    layer_height: f64,
    buffer: f64,
    connectivity: u8,
    overlap: i32,
    neighborhood: i32,
    min_area: f64,
    json_output: bool,
) -> Result<(), String> {
    ensure_dir(output)?;

    let mut results = Vec::new();

    for input in inputs {
        let t0 = Instant::now();
        let sub_output = output.join(
            input
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("unknown"),
        );

        match cmd_island_full(
            input,
            &sub_output,
            px_mm,
            layer_height,
            buffer,
            connectivity,
            overlap,
            neighborhood,
            min_area,
            &None,
            false, // no params_json, no json (we collect results ourselves)
        ) {
            Ok(()) => {
                let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
                // Read result.json from the sub-output
                let result_path = sub_output.join("result.json");
                let result: serde_json::Value = if result_path.exists() {
                    read_json(&result_path)?
                } else {
                    serde_json::json!({"error": "no result.json"})
                };
                let mut entry = serde_json::json!({
                    "stl": input.display().to_string(),
                    "elapsed_ms": elapsed_ms,
                });
                if let Some(obj) = result.as_object() {
                    for (k, v) in obj {
                        entry[k] = v.clone();
                    }
                }
                results.push(entry);
            }
            Err(e) => {
                results.push(serde_json::json!({
                    "stl": input.display().to_string(),
                    "error": e,
                }));
            }
        }
    }

    if json_output {
        println!("{}", serde_json::to_string_pretty(&results).unwrap());
    } else {
        for r in &results {
            let stl = r["stl"].as_str().unwrap_or("?");
            if let Some(e) = r["error"].as_str() {
                eprintln!("  {} ERROR: {}", stl, e);
            } else {
                let filtered = r["islands_filtered"].as_u64().unwrap_or(0);
                let ms = r["elapsed_ms"].as_f64().unwrap_or(0.0);
                eprintln!("  {} {} islands {:.0}ms", stl, filtered, ms);
            }
        }
    }
    Ok(())
}

fn cmd_slice_info() {
    use dragonfruit_slicing_engine::encoders::registry::supported_output_formats;
    let formats = supported_output_formats();

    let info = serde_json::json!({
        "supported_formats": formats,
        "defaults": {
            "layer_height_mm": 0.05,
            "build_width_mm": 218.0,
            "build_depth_mm": 122.0,
            "source_width_px": 11400,
            "source_height_px": 6400,
            "png_compression": "balanced",
            "container_compression_level": 2,
            "anti_aliasing": "Off",
        },
    });
    println!("{}", serde_json::to_string_pretty(&info).unwrap());
}

// ===========================================================================
// Print command implementations — wraps Tauri temp-artifact ops
// ===========================================================================

/// Same safety check as Tauri's is_dragonfruit_temp_artifact
fn is_dragonfruit_temp_artifact(path: &std::path::Path) -> bool {
    let file_name_ok = path
        .file_name()
        .and_then(|n| n.to_str())
        .map(|n| n.starts_with("dragonfruit-slice-"))
        .unwrap_or(false);
    let in_temp_dir = path.starts_with(std::env::temp_dir());
    file_name_ok && in_temp_dir
}

/// Same logic as Tauri's sweep_stale_temp_artifacts
fn sweep_stale_temp_artifacts(max_age_seconds: u64) -> u32 {
    let mut removed = 0u32;
    let temp_dir = std::env::temp_dir();
    let cutoff = std::time::SystemTime::now()
        .checked_sub(std::time::Duration::from_secs(max_age_seconds))
        .unwrap_or(std::time::SystemTime::UNIX_EPOCH);

    let entries = match std::fs::read_dir(&temp_dir) {
        Ok(entries) => entries,
        Err(_) => return 0,
    };

    for entry in entries.flatten() {
        let path = entry.path();
        if !is_dragonfruit_temp_artifact(&path) {
            continue;
        }
        let stale = entry
            .metadata()
            .ok()
            .and_then(|m| m.modified().ok())
            .map(|modified| modified <= cutoff)
            .unwrap_or(false);
        if stale && std::fs::remove_file(&path).is_ok() {
            removed += 1;
        }
    }
    removed
}

/// Same logic as Tauri's sweep_all_temp_artifacts
fn sweep_all_temp_artifacts() -> u32 {
    let mut removed = 0u32;
    let temp_dir = std::env::temp_dir();
    let entries = match std::fs::read_dir(&temp_dir) {
        Ok(entries) => entries,
        Err(_) => return 0,
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !is_dragonfruit_temp_artifact(&path) {
            continue;
        }
        if std::fs::remove_file(&path).is_ok() {
            removed += 1;
        }
    }
    removed
}

fn cmd_print_save(input: &PathBuf, output: &PathBuf) -> Result<(), String> {
    // Same as Tauri save_print_file_from_path (minus dialog)
    if !input.exists() {
        return Err("Source print file no longer exists on disk".into());
    }
    if let Some(parent) = output.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Failed creating destination folder: {e}"))?;
    }
    std::fs::copy(input, output).map_err(|e| format!("Failed saving print file: {e}"))?;
    eprintln!("print save: {} -> {}", input.display(), output.display());
    Ok(())
}

fn cmd_print_read_bytes(input: &PathBuf, output: &PathBuf) -> Result<(), String> {
    // Same as Tauri read_print_file_bytes
    if !input.exists() {
        return Err("Source print file no longer exists on disk".into());
    }
    let bytes = std::fs::read(input).map_err(|e| format!("Failed reading print file: {e}"))?;
    std::fs::write(output, &bytes).map_err(|e| format!("Failed writing: {e}"))?;
    eprintln!("read-bytes: {} bytes -> {}", bytes.len(), output.display());
    Ok(())
}

fn cmd_print_cleanup(
    path: &Option<PathBuf>,
    all: bool,
    max_age_seconds: Option<u64>,
) -> Result<(), String> {
    if let Some(p) = path {
        // Same as Tauri delete_print_temp_file — refuses non-dragonfruit artifacts
        if !p.exists() {
            eprintln!("cleanup: file does not exist");
            return Ok(());
        }
        if !is_dragonfruit_temp_artifact(p) {
            return Err("Refusing to delete non-DragonFruit temp artifact path".into());
        }
        std::fs::remove_file(p).map_err(|e| format!("Failed deleting temp artifact: {e}"))?;
        eprintln!("cleanup: deleted {}", p.display());
    } else if all {
        let removed = sweep_all_temp_artifacts();
        eprintln!("cleanup --all: removed {} temp files", removed);
    } else if let Some(age) = max_age_seconds {
        let removed = sweep_stale_temp_artifacts(age.max(60));
        eprintln!(
            "cleanup --max-age-seconds {}: removed {} stale files",
            age, removed
        );
    } else {
        eprintln!("cleanup: specify --path, --all, or --max-age-seconds");
    }
    Ok(())
}

// ===========================================================================
// Info
// ===========================================================================

// One parameter per command-line flag.
#[allow(clippy::too_many_arguments)]
fn cmd_benchmark(
    layers: u32,
    width_px: u32,
    height_px: u32,
    build_width_mm: f32,
    build_depth_mm: f32,
    layer_height: f32,
    cube_count: u32,
    json_output: bool,
) -> Result<(), String> {
    use dragonfruit_slicing_engine::benchmark::{run_benchmark_v3, BenchmarkConfigV3};

    let cfg = BenchmarkConfigV3 {
        layers,
        source_width_px: width_px,
        source_height_px: height_px,
        output_width_px: width_px,
        output_height_px: height_px,
        build_width_mm,
        build_depth_mm,
        layer_height_mm: layer_height,
        cube_count,
        anti_aliasing_level: "Off".to_string(),
        anti_aliasing_mode: "Blur".to_string(),
        blur_brush_radius_px: 1,
        minimum_aa_alpha_percent: 35.0,
        dither_enabled: false,
    };

    if !json_output {
        eprintln!(
            "benchmark: {}x{} px, {} layers, {} cubes",
            width_px, height_px, layers, cube_count
        );
    }

    let result = run_benchmark_v3(cfg).map_err(|e| format!("Benchmark failed: {e}"))?;

    if json_output {
        println!(
            "{}",
            serde_json::to_string_pretty(&serde_json::json!({
                "artifact_bytes": result.artifact_bytes,
                "total_s": result.total_s,
                "layers_per_second": result.layers_per_second,
                "render_s": result.render_s,
                "png_s": result.png_s,
                "archive_s": result.archive_s,
                "config": {
                    "layers": layers,
                    "width_px": width_px,
                    "height_px": height_px,
                    "build_width_mm": build_width_mm,
                    "build_depth_mm": build_depth_mm,
                    "layer_height_mm": layer_height,
                    "cube_count": cube_count,
                },
            }))
            .unwrap()
        );
    } else {
        eprintln!(
            "  total: {:.2}s ({:.0} layers/s)",
            result.total_s, result.layers_per_second
        );
        eprintln!(
            "  render: {:.2}s, png: {:.2}s, archive: {:.2}s",
            result.render_s, result.png_s, result.archive_s
        );
        eprintln!("  artifact: {} bytes", result.artifact_bytes);
    }
    Ok(())
}

fn cmd_info() {
    use dragonfruit_slicing_engine::encoders::registry::supported_output_formats;
    let formats = supported_output_formats();

    let info = serde_json::json!({
        "name": "dragonfruit-cli",
        "version": env!("CARGO_PKG_VERSION"),
        "commands": ["mesh", "island", "slice", "print", "info"],
        "supported_formats": formats,
        "island_defaults": {
            "px_mm": 0.1,
            "layer_height": 0.05,
            "buffer": 0.6,
            "connectivity": 4,
            "overlap": 4,
            "neighborhood": 1,
            "min_area": 0.0,
        },
        "slice_defaults": {
            "layer_height_mm": 0.05,
            "build_width_mm": 218.0,
            "build_depth_mm": 122.0,
            "source_width_px": 11400,
            "source_height_px": 6400,
        },
    });
    println!("{}", serde_json::to_string_pretty(&info).unwrap());
}

// ===========================================================================
// Main
// ===========================================================================

fn main() {
    let cli = Cli::parse();
    let t0 = Instant::now();

    let command_label = match &cli.command {
        Commands::Mesh { command } => match command {
            MeshCommands::ReadStl { .. } => "mesh read-stl",
            MeshCommands::Info { .. } => "mesh info",
            MeshCommands::ExportStl { .. } => "mesh export-stl",
            MeshCommands::Export3mf { .. } => "mesh export-3mf",
        },
        Commands::Benchmark { .. } => "benchmark",
        Commands::Island { command } => match command {
            IslandCommands::Rasterize { .. } => "island rasterize",
            IslandCommands::Scan { .. } => "island scan",
            IslandCommands::Track { .. } => "island track",
            IslandCommands::Analyze { .. } => "island analyze",
            IslandCommands::Full { .. } => "island full",
            IslandCommands::Bench { .. } => "island bench",
            IslandCommands::Batch { .. } => "island batch",
            IslandCommands::RleLabel { .. } => "island rle-label",
            IslandCommands::RleSubtract { .. } => "island rle-subtract",
        },
        Commands::Slice { command } => match command {
            SliceCommands::Run { .. } => "slice run",
            SliceCommands::PreviewLayer { .. } => "slice preview-layer",
            SliceCommands::Formats => "slice formats",
            SliceCommands::Info => "slice info",
        },
        Commands::Print { command } => match command {
            PrintCommands::Save { .. } => "print save",
            PrintCommands::ReadBytes { .. } => "print read-bytes",
            PrintCommands::ReadLayer { .. } => "print read-layer",
            PrintCommands::Inspect { .. } => "print inspect",
            PrintCommands::Cleanup { .. } => "print cleanup",
        },
        Commands::Info => "info",
    };

    let result = match cli.command {
        Commands::Mesh { command } => match command {
            MeshCommands::ReadStl { input, output } => cmd_mesh_read_stl(&input, &output),
            MeshCommands::Info { input, json } => cmd_mesh_info(&input, json),
            MeshCommands::ExportStl { input, output } => cmd_mesh_export_stl(&input, &output),
            MeshCommands::Export3mf { input, output } => cmd_mesh_export_3mf(&input, &output),
        },

        Commands::Benchmark {
            layers,
            width_px,
            height_px,
            build_width_mm,
            build_depth_mm,
            layer_height,
            cube_count,
            json,
        } => cmd_benchmark(
            layers,
            width_px,
            height_px,
            build_width_mm,
            build_depth_mm,
            layer_height,
            cube_count,
            json,
        ),

        Commands::Island { command } => match command {
            IslandCommands::Rasterize {
                input,
                output,
                px_mm,
                layer_height,
            } => cmd_rasterize(&input, &output, px_mm, layer_height),
            IslandCommands::Scan {
                input,
                output,
                buffer,
                connectivity,
            } => cmd_scan(&input, &output, buffer, connectivity),
            IslandCommands::Track {
                input,
                output,
                overlap,
                neighborhood,
            } => cmd_track(&input, &output, overlap, neighborhood),
            IslandCommands::Analyze {
                input,
                output,
                min_area,
            } => cmd_analyze(&input, &output, min_area),
            IslandCommands::Full {
                input,
                output,
                px_mm,
                layer_height,
                buffer,
                connectivity,
                overlap,
                neighborhood,
                min_area,
                params_json,
                json,
            } => cmd_island_full(
                &input,
                &output,
                px_mm,
                layer_height,
                buffer,
                connectivity,
                overlap,
                neighborhood,
                min_area,
                &params_json,
                json,
            ),
            IslandCommands::Bench {
                input,
                px_mm,
                layer_height,
                buffer,
                connectivity,
                overlap,
                neighborhood,
                min_area,
                iterations,
                json,
            } => cmd_island_bench(
                &input,
                px_mm,
                layer_height,
                buffer,
                connectivity,
                overlap,
                neighborhood,
                min_area,
                iterations,
                json,
            ),
            IslandCommands::Batch {
                inputs,
                output,
                px_mm,
                layer_height,
                buffer,
                connectivity,
                overlap,
                neighborhood,
                min_area,
                json,
            } => cmd_island_batch(
                &inputs,
                &output,
                px_mm,
                layer_height,
                buffer,
                connectivity,
                overlap,
                neighborhood,
                min_area,
                json,
            ),
            IslandCommands::RleLabel {
                input,
                output,
                connectivity,
                json,
            } => cmd_rle_label(&input, &output, connectivity, json),
            IslandCommands::RleSubtract {
                mask_a,
                mask_b,
                output,
            } => cmd_rle_subtract(&mask_a, &mask_b, &output),
        },

        Commands::Slice { command } => match command {
            SliceCommands::Run {
                input,
                output,
                layer_height,
                build_width_mm,
                build_depth_mm,
                source_width_px,
                source_height_px,
                png_compression,
                anti_aliasing,
                anti_aliasing_mode,
                blur_brush_radius_px,
                blur_brush_kernel,
                blur_brush_sigma_x,
                blur_brush_sigma_y,
                z_blur_radius_layers,
                z_blur_kernel,
                z_blur_sigma,
                z_blend_look_back,
                aa_on_supports,
                support_halo,
                no_support_halo,
                support_halo_auto,
                no_support_halo_auto,
                support_halo_radius_px,
                support_halo_radius_mm,
                support_halo_inverse_scale_percent,
                support_halo_max_intensity,
                support_halo_profile,
                support_halo_scope,
                support_halo_max_tip_diameter_mm,
                x_packing_mode,
                mirror_x,
                mirror_y,
                format_version,
                min_aa_alpha,
                dither,
                dither_bit_depth,
                dither_device_gamma,
                sample_interval_ms,
                metadata_json,
                job,
                json,
            } => cmd_slice_run(
                &input,
                &output,
                layer_height,
                build_width_mm,
                build_depth_mm,
                source_width_px,
                source_height_px,
                &png_compression,
                &anti_aliasing,
                &anti_aliasing_mode,
                blur_brush_radius_px,
                &blur_brush_kernel,
                blur_brush_sigma_x,
                blur_brush_sigma_y,
                z_blur_radius_layers,
                &z_blur_kernel,
                z_blur_sigma,
                z_blend_look_back,
                aa_on_supports,
                support_halo,
                no_support_halo,
                support_halo_auto,
                no_support_halo_auto,
                support_halo_radius_px,
                support_halo_radius_mm,
                support_halo_inverse_scale_percent,
                support_halo_max_intensity,
                &support_halo_profile,
                &support_halo_scope,
                support_halo_max_tip_diameter_mm,
                &x_packing_mode,
                mirror_x,
                mirror_y,
                &format_version,
                min_aa_alpha,
                dither,
                dither_bit_depth,
                dither_device_gamma,
                sample_interval_ms,
                &metadata_json,
                &job,
                json,
            ),
            SliceCommands::Formats => {
                cmd_slice_formats();
                Ok(())
            }
            SliceCommands::PreviewLayer {
                input,
                layer,
                output,
            } => extract_layer_png(&input, layer, &output),
            SliceCommands::Info => {
                cmd_slice_info();
                Ok(())
            }
        },

        Commands::Print { command } => match command {
            PrintCommands::Save { input, output } => cmd_print_save(&input, &output),
            PrintCommands::ReadBytes { input, output } => cmd_print_read_bytes(&input, &output),
            PrintCommands::ReadLayer {
                input,
                layer,
                output,
            } => extract_layer_png(&input, layer, &output),
            PrintCommands::Inspect { input, json } => cmd_print_inspect(&input, json),
            PrintCommands::Cleanup {
                path,
                all,
                max_age_seconds,
            } => cmd_print_cleanup(&path, all, max_age_seconds),
        },

        Commands::Info => {
            cmd_info();
            Ok(())
        }
    };

    let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;

    match &result {
        Ok(()) => eprintln!("  [{}] {:.1}ms", command_label, elapsed_ms),
        Err(e) => {
            eprintln!("  [{}] FAILED {:.1}ms", command_label, elapsed_ms);
            eprintln!("Error: {}", e);
            std::process::exit(1);
        }
    }
}

#[cfg(test)]
mod cli_tests {
    use super::*;
    use clap::Parser;

    #[test]
    fn slice_run_parses_support_halo_flags() {
        let cli = Cli::try_parse_from([
            "dragonfruit-cli",
            "slice",
            "run",
            "model.stl",
            "-o",
            "out.ctb",
            "--support-halo",
            "--support-halo-radius-px",
            "5",
            "--support-halo-radius-mm",
            "0.22",
            "--support-halo-inverse-scale-percent",
            "150.0",
            "--support-halo-max-intensity",
            "62.5",
            "--support-halo-profile",
            "gaussian",
            "--support-halo-scope",
            "tips_only",
            "--support-halo-max-tip-diameter-mm",
            "0.85",
        ])
        .expect("should parse support halo CLI flags");

        match cli.command {
            Commands::Slice {
                command:
                    SliceCommands::Run {
                        support_halo,
                        support_halo_radius_px,
                        support_halo_radius_mm,
                        support_halo_inverse_scale_percent,
                        support_halo_max_intensity,
                        support_halo_profile,
                        support_halo_scope,
                        support_halo_max_tip_diameter_mm,
                        ..
                    },
            } => {
                assert!(support_halo);
                assert_eq!(support_halo_radius_px, 5);
                assert!((support_halo_radius_mm - 0.22).abs() < 1e-4);
                assert!((support_halo_inverse_scale_percent - 150.0).abs() < 1e-4);
                assert!((support_halo_max_intensity - 62.5).abs() < 1e-4);
                assert_eq!(support_halo_profile, "gaussian");
                assert_eq!(support_halo_scope, "tips_only");
                assert!((support_halo_max_tip_diameter_mm - 0.85).abs() < 1e-4);
            }
            _ => panic!("expected SliceCommands::Run"),
        }
    }

    #[test]
    fn slice_run_job_conflicts_with_support_halo_radius_mm_and_inverse_scale() {
        let err_mm = Cli::try_parse_from([
            "dragonfruit-cli",
            "slice",
            "run",
            "model.stl",
            "-o",
            "out.ctb",
            "--job",
            "job.json",
            "--support-halo-radius-mm",
            "0.20",
        ]);
        assert!(
            err_mm.is_err(),
            "--job must conflict with --support-halo-radius-mm"
        );

        let err_inv = Cli::try_parse_from([
            "dragonfruit-cli",
            "slice",
            "run",
            "model.stl",
            "-o",
            "out.ctb",
            "--job",
            "job.json",
            "--support-halo-inverse-scale-percent",
            "50.0",
        ]);
        assert!(
            err_inv.is_err(),
            "--job must conflict with --support-halo-inverse-scale-percent"
        );
    }

    #[test]
    fn slice_run_support_halo_defaults_match_stage5_calibrated_option_a() {
        let cli = Cli::try_parse_from([
            "dragonfruit-cli",
            "slice",
            "run",
            "model.stl",
            "-o",
            "out.ctb",
            "--support-halo",
        ])
        .expect("should parse --support-halo with defaults");

        match cli.command {
            Commands::Slice {
                command:
                    SliceCommands::Run {
                        support_halo,
                        support_halo_radius_px,
                        support_halo_radius_mm,
                        support_halo_inverse_scale_percent,
                        support_halo_max_intensity,
                        support_halo_profile,
                        support_halo_scope,
                        support_halo_max_tip_diameter_mm,
                        ..
                    },
            } => {
                assert!(support_halo);
                assert_eq!(support_halo_radius_px, 0);
                assert!((support_halo_radius_mm - 0.15).abs() < 1e-4);
                assert!((support_halo_inverse_scale_percent - 100.0).abs() < 1e-4);
                assert!((support_halo_max_intensity - 25.0).abs() < 1e-4);
                assert_eq!(support_halo_profile, "donut");
                assert_eq!(support_halo_scope, "tips_only");
                assert!((support_halo_max_tip_diameter_mm - 0.80).abs() < 1e-4);
            }
            _ => panic!("expected SliceCommands::Run"),
        }
    }

    #[test]
    fn slice_run_implicit_enablement_and_no_support_halo_precedence() {
        // Granular flag without --support-halo implicitly enables halo
        let (enabled, r_mm) = resolve_cli_support_halo_enabled(
            false,
            false,
            false,
            0,
            0.25,
            100.0,
            25.0,
            "donut",
            "tips_only",
            0.80,
            &["--support-halo-radius-mm".to_string(), "0.25".to_string()],
        );
        assert!(enabled);
        assert!((r_mm - 0.25).abs() < 1e-6);

        // --no-support-halo disables even when granular flags are present
        let (disabled, _) = resolve_cli_support_halo_enabled(
            false,
            true,
            false,
            0,
            0.25,
            100.0,
            25.0,
            "donut",
            "tips_only",
            0.80,
            &[
                "--no-support-halo".to_string(),
                "--support-halo-radius-mm".to_string(),
                "0.25".to_string(),
            ],
        );
        assert!(!disabled);

        // Legacy --support-halo-radius-px without --support-halo-radius-mm sets effective_radius_mm = 0.0
        let (px_enabled, px_r_mm) = resolve_cli_support_halo_enabled(
            false,
            false,
            false,
            6,
            0.15,
            100.0,
            25.0,
            "donut",
            "tips_only",
            0.80,
            &["--support-halo-radius-px".to_string(), "6".to_string()],
        );
        assert!(px_enabled);
        assert_eq!(px_r_mm, 0.0);
    }
}
