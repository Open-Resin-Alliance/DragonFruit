//! Bounded parallel layer rendering pipeline.
//!
//! This stage rasterizes layers and emits requested payloads (PNG and/or raw
//! masks) with controlled in-flight work, ordered output assembly, progress
//! reporting, and cooperative cancellation.

use crate::encode::{encode_binary_grayscale_png_1bit, encode_grayscale_png};
use crate::engine::SlicerV3Error;
use crate::geometry::Triangle;
use crate::index::LayerIndex;
use crate::metrics::SlicingPerfV3;
use crate::raster::{
    rasterize_layer_rle, rasterize_layer_with_stats, recompute_layer_stats_from_rle,
};
use crate::rle::{RleAccum, RleRun};
use crate::types::{
    LayerAreaStatsV3, ProgressCallbackV3, RenderedLayersV3, SliceJobV3, SliceProgressPhaseV3,
    SliceProgressUpdateV3,
};
use rayon::prelude::*;
use rayon::ThreadPoolBuilder;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

static MASK_POOL: OnceLock<Mutex<Vec<Vec<u8>>>> = OnceLock::new();

pub fn return_mask_to_pool(mask: Vec<u8>) {
    if mask.is_empty() {
        return;
    }
    // Large masks (≥32 MB, i.e. full-frame 8K–12K layers) are allocated via OS
    // mmap and their physical pages are returned to the OS promptly when the Vec
    // is dropped. Capping the pool at 4 for these prevents the pool from holding
    // 16 × 59 MB = 944 MB of idle buffers for the lifetime of a job. A pool of
    // 4 is still enough to satisfy raster worker recycling (effective parallelism
    // at 12K is ~2–3×, so at most 2–3 masks are recycled per cycle).
    let max_pool = if mask.len() >= 32 * 1024 * 1024 {
        4
    } else {
        16
    };
    if let Ok(mut pool) = MASK_POOL.get_or_init(|| Mutex::new(Vec::new())).lock() {
        if pool.len() < max_pool {
            // Keep the capacity, don't drop
            pool.push(mask);
        }
    }
}

pub fn get_recycled_mask(size: usize) -> Vec<u8> {
    if let Ok(mut pool) = MASK_POOL.get_or_init(|| Mutex::new(Vec::new())).lock() {
        while let Some(mut m) = pool.pop() {
            if m.len() == size {
                m.fill(0);
                return m;
            }
        }
    }
    vec![0u8; size]
}

pub(crate) fn merge_rle_max(lhs_runs: &[RleRun], rhs_runs: &[RleRun]) -> Vec<RleRun> {
    let mut out = RleAccum::new();
    let mut lhs_index = 0usize;
    let mut rhs_index = 0usize;
    let mut lhs_remaining = 0u32;
    let mut rhs_remaining = 0u32;
    let mut lhs_value = 0u8;
    let mut rhs_value = 0u8;

    loop {
        if lhs_remaining == 0 {
            if let Some(run) = lhs_runs.get(lhs_index) {
                lhs_remaining = run.length;
                lhs_value = run.value;
                lhs_index += 1;
            }
        }

        if rhs_remaining == 0 {
            if let Some(run) = rhs_runs.get(rhs_index) {
                rhs_remaining = run.length;
                rhs_value = run.value;
                rhs_index += 1;
            }
        }

        if lhs_remaining == 0 && rhs_remaining == 0 {
            break;
        }

        let chunk = match (lhs_remaining, rhs_remaining) {
            (0, rhs) => rhs,
            (lhs, 0) => lhs,
            (lhs, rhs) => lhs.min(rhs),
        };
        out.push_run(chunk, lhs_value.max(rhs_value));

        if lhs_remaining > 0 {
            lhs_remaining -= chunk;
            if lhs_remaining == 0 {
                lhs_value = 0;
            }
        }
        if rhs_remaining > 0 {
            rhs_remaining -= chunk;
            if rhs_remaining == 0 {
                rhs_value = 0;
            }
        }
    }

    out.finish()
}

fn compute_rle_max_basic_stats(
    lhs_runs: &[RleRun],
    rhs_runs: &[RleRun],
    width: usize,
    height: usize,
    pixel_area_mm2: f64,
) -> LayerAreaStatsV3 {
    let mut stats = LayerAreaStatsV3::default();
    if width == 0 || height == 0 {
        return stats;
    }

    let total_pixels = width.saturating_mul(height);
    let mut lhs_index = 0usize;
    let mut rhs_index = 0usize;
    let mut lhs_remaining = 0u32;
    let mut rhs_remaining = 0u32;
    let mut lhs_value = 0u8;
    let mut rhs_value = 0u8;
    let mut pos = 0usize;
    let mut any_non_zero = false;
    let mut min_x = width;
    let mut min_y = height;
    let mut max_x = 0usize;
    let mut max_y = 0usize;

    loop {
        if lhs_remaining == 0 {
            if let Some(run) = lhs_runs.get(lhs_index) {
                lhs_remaining = run.length;
                lhs_value = run.value;
                lhs_index += 1;
            }
        }

        if rhs_remaining == 0 {
            if let Some(run) = rhs_runs.get(rhs_index) {
                rhs_remaining = run.length;
                rhs_value = run.value;
                rhs_index += 1;
            }
        }

        if lhs_remaining == 0 && rhs_remaining == 0 {
            break;
        }

        let chunk = match (lhs_remaining, rhs_remaining) {
            (0, rhs) => rhs,
            (lhs, 0) => lhs,
            (lhs, rhs) => lhs.min(rhs),
        };
        let out_value = lhs_value.max(rhs_value);

        if out_value > 0 {
            any_non_zero = true;
            let chunk_len = (chunk as usize).min(total_pixels.saturating_sub(pos));
            stats.total_solid_pixels = stats.total_solid_pixels.saturating_add(chunk_len as u32);

            let mut cur = pos;
            let end = pos + chunk_len;
            while cur < end {
                let row = cur / width;
                let col = cur % width;
                let take = (end - cur).min(width - col);
                min_x = min_x.min(col);
                max_x = max_x.max(col + take - 1);
                min_y = min_y.min(row);
                max_y = max_y.max(row);
                cur += take;
            }
        }

        pos = pos.saturating_add(chunk as usize);

        if lhs_remaining > 0 {
            lhs_remaining -= chunk;
            if lhs_remaining == 0 {
                lhs_value = 0;
            }
        }
        if rhs_remaining > 0 {
            rhs_remaining -= chunk;
            if rhs_remaining == 0 {
                rhs_value = 0;
            }
        }
    }

    if !any_non_zero {
        return stats;
    }

    let total_area = (stats.total_solid_pixels as f64) * pixel_area_mm2;
    stats.total_solid_area_mm2 = total_area;
    stats.largest_area_mm2 = total_area;
    stats.smallest_area_mm2 = total_area;
    stats.area_count = 1;
    stats.min_x = min_x as i32;
    stats.min_y = min_y as i32;
    stats.max_x = max_x as i32;
    stats.max_y = max_y as i32;
    stats
}

fn encode_zero_rle(width: usize, height: usize) -> Vec<RleRun> {
    let mut out = RleAccum::new();
    crate::rle::emit_zero_rows(&mut out, height, width);
    out.finish()
}

pub(crate) struct SupportSplitJobs {
    pub model_job: SliceJobV3,
    pub support_job: SliceJobV3,
}

impl SupportSplitJobs {
    pub fn from_raster_job(job: &SliceJobV3) -> Self {
        let mut model_job = job.clone();
        model_job.vertices_xyz = Vec::new();
        model_job.triangle_indices = Vec::new();
        model_job.triangle_tank_index = Vec::new();
        // Candidates are already partitioned. Do not re-enter the generic
        // support bypass, which materializes a full-frame model mask.
        model_job.aa_on_supports = true;
        model_job.model_triangle_count = 0;
        model_job.all_triangles_are_supports = false;
        model_job.support_halo_enabled = false;
        model_job.support_halo_radius_px = 0;
        model_job.support_halo_radius_mm = 0.0;

        // Support geometry must be binary before it is held aside from the model
        // AA post-process. This matters for perturbation 3DAA, whose rasterizer
        // itself emits grayscale coverage before the later XY/Z blur stages.
        let mut support_job = model_job.clone();
        support_job.anti_aliasing_level = "Off".to_string();
        support_job.anti_aliasing_mode = "Coverage".to_string();
        support_job.blur_brush_radius_px = 0;
        support_job.minimum_aa_alpha_percent = 100.0;

        Self {
            model_job,
            support_job,
        }
    }
}

fn rasterize_layer_rle_with_support_split(
    split_jobs: &SupportSplitJobs,
    triangles: &[Triangle],
    layer_candidates: &[usize],
    layer: u32,
    compute_area_stats: bool,
    model_triangle_count: usize,
    halo_precalc: Option<&crate::raster::SupportHaloPrecalc>,
) -> (Vec<RleRun>, Option<Vec<RleRun>>, LayerAreaStatsV3, u64) {
    let job = &split_jobs.model_job;
    // Fast-exit when no support triangles intersect this layer: avoid allocating
    // candidate partition vectors and call rasterize_layer_rle directly.
    if !layer_candidates.iter().any(|&c| c >= model_triangle_count) {
        let (runs, stats) = rasterize_layer_rle(
            job,
            triangles,
            layer_candidates,
            layer,
            compute_area_stats,
        );
        return (runs, None, stats, 0);
    }

    let mut model_layer_indices = Vec::with_capacity(layer_candidates.len());
    let mut support_layer_indices = Vec::with_capacity(layer_candidates.len());
    for &candidate in layer_candidates {
        if candidate < model_triangle_count {
            model_layer_indices.push(candidate);
        } else {
            support_layer_indices.push(candidate);
        }
    }

    let width = job.effective_render_width_px() as usize;
    let height = job.source_height_px as usize;
    let pixel_area_mm2 = ((job.build_width_mm as f64)
        / (job.effective_render_width_px().max(1) as f64))
        * ((job.build_depth_mm as f64) / (job.source_height_px.max(1) as f64));

    let model_runs = if model_layer_indices.is_empty() {
        encode_zero_rle(width, height)
    } else {
        rasterize_layer_rle(
            &split_jobs.model_job,
            triangles,
            &model_layer_indices,
            layer,
            false,
        )
        .0
    };

    let mut support_runs = rasterize_layer_rle(
        &split_jobs.support_job,
        triangles,
        &support_layer_indices,
        layer,
        false,
    )
    .0;

    let stats = if compute_area_stats {
        if model_layer_indices.is_empty() {
            recompute_layer_stats_from_rle(&support_runs, width, height, pixel_area_mm2, true)
        } else {
            let merged_runs = merge_rle_max(&model_runs, &support_runs);
            recompute_layer_stats_from_rle(&merged_runs, width, height, pixel_area_mm2, true)
        }
    } else if model_layer_indices.is_empty() {
        compute_rle_max_basic_stats(
            &support_runs,
            &support_runs,
            width,
            height,
            pixel_area_mm2,
        )
    } else {
        compute_rle_max_basic_stats(
            &model_runs,
            &support_runs,
            width,
            height,
            pixel_area_mm2,
        )
    };

    let ssaa_factor = if job.height_px > 0 && job.source_height_px > job.height_px {
        (job.source_height_px / job.height_px).max(1) as usize
    } else {
        1
    };
    let out_width = width / ssaa_factor;
    let out_height = height / ssaa_factor;

    if ssaa_factor > 1 {
        support_runs = crate::raster::downsample_binary_rle_to_gray_rle(
            &support_runs,
            width,
            height,
            ssaa_factor,
            255,
        );
    }

    let mut halo_ns = 0u64;
    if let Some(precalc) = halo_precalc {
        let halo_start = std::time::Instant::now();
        support_runs = crate::raster::apply_euclidean_radial_halo_rle_with_precalc(
            &support_runs,
            out_width,
            out_height,
            precalc,
        );
        halo_ns = halo_start.elapsed().as_nanos() as u64;
    }

    (model_runs, Some(support_runs), stats, halo_ns)
}

fn encode_uniform_png_cached(
    width: u32,
    height: u32,
    png_compression_strategy: &str,
    uniform_value: u8,
    cache: &Mutex<Option<Vec<u8>>>,
) -> Result<Vec<u8>, SlicerV3Error> {
    if let Some(bytes) = cache.lock().ok().and_then(|guard| guard.clone()) {
        return Ok(bytes);
    }

    let pixels = vec![uniform_value; (width as usize) * (height as usize)];
    let encoded =
        encode_binary_grayscale_png_1bit(width, height, &pixels, png_compression_strategy)?;

    if let Ok(mut guard) = cache.lock() {
        if guard.is_none() {
            *guard = Some(encoded.clone());
        }
    }

    Ok(encoded)
}

fn choose_max_concurrent() -> usize {
    let hw = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4);
    let env = std::env::var("DF_V3_MAX_CONCURRENT")
        .ok()
        .and_then(|v| v.parse::<usize>().ok())
        .filter(|v| *v >= 1)
        .unwrap_or(hw);
    env.clamp(1, hw)
}

fn cap_concurrency_for_mask_bytes(
    requested: usize,
    layer_pixels_len: usize,
    streaming_raw_mask_sink: bool,
) -> usize {
    let bytes_per_mask = layer_pixels_len;
    let mut capped = requested.max(1);

    // Optional override: memory budget for in-flight raw masks (MB).
    // Lets high-RAM workstations use more cores for giant layers.
    let budget_override = std::env::var("DF_V3_MAX_MASK_INFLIGHT_MB")
        .ok()
        .and_then(|v| v.parse::<usize>().ok())
        .filter(|v| *v >= 64)
        .map(|mb| mb.saturating_mul(1024 * 1024));

    // By default, keep non-streaming formats (e.g. NanoDLP PNG path)
    // unconstrained so they can use available CPU cores. We only apply
    // aggressive large-mask caps automatically in streaming raw-mask mode
    // where giant buffers can pile up and crash.
    if !streaming_raw_mask_sink && budget_override.is_none() {
        return capped;
    }

    if let Some(budget_bytes) = budget_override {
        let allowed = (budget_bytes / bytes_per_mask.max(1)).max(1);
        capped = capped.min(allowed);
    }

    // Concurrency caps for large raw-mask layers.  The goal is to keep peak
    // raster-buffer memory (max_concurrent × bytes_per_mask) reasonable while
    // still saturating available cores.
    //
    // In streaming 3DAA mode the consumer callback (topology sweep + BFS dispatch)
    // frees each mask quickly, but the pump processes layers sequentially, so
    // measured avg-parallelism at 8K–12K is typically 2–3× even with 8 workers.
    // Capping at 4 for the largest frames captures the same effective throughput
    // while halving the peak in-flight mask memory:
    //
    // Rough peak: (max_concurrent + buffer) × bytes_per_mask
    //   48 MB × (4+4) = 384 MB  (was 8+8 = 768 MB)
    //   59 MB × (4+4) = 472 MB  (was 8+8 = 944 MB)
    //   74 MB × (4+4) = 592 MB  (was 8+8 = 1184 MB)
    if budget_override.is_none() {
        if bytes_per_mask >= 48 * 1024 * 1024 {
            // 8K–12K class: pump-bound pipeline makes avg effective parallelism
            // ~2–3×, so 4 workers is more than enough to saturate the rasteriser.
            // This halves the raster-phase mask memory (was 8+8=16 masks × 59 MB).
            capped = capped.min(4);
        } else if bytes_per_mask >= 24 * 1024 * 1024 {
            capped = capped.min(6);
        } else if bytes_per_mask >= 12 * 1024 * 1024 {
            capped = capped.min(8);
        }
    }

    capped.max(1)
}

fn choose_streaming_buffer_depth_for_mask_bytes(
    layer_pixels_len: usize,
    max_concurrent: usize,
) -> usize {
    let bytes_per_mask = layer_pixels_len;
    if let Ok(v) = std::env::var("DF_V3_STREAMING_BUFFER_DEPTH") {
        if let Ok(parsed) = v.parse::<usize>() {
            return parsed.clamp(1, 32);
        }
    }
    if bytes_per_mask >= 48 * 1024 * 1024 {
        // 8K-12K-class: cap at 4 to match the reduced raster_concurrent cap.
        // With raster_concurrent=4 and buffer=4, peak = 8 × 59 MB = 472 MB
        // (down from 8+8=16 × 59 MB = 944 MB with the old caps).
        max_concurrent.clamp(2, 4)
    } else if bytes_per_mask >= 24 * 1024 * 1024 {
        4
    } else {
        4
    }
}

/// Render all layers into requested payload buffers while preserving order.
pub fn render_layers_bounded(
    job: &SliceJobV3,
    triangles: &[Triangle],
    layer_index: &LayerIndex,
    compute_area_stats: bool,
    emit_png_layers: bool,
    emit_raw_mask_layers: bool,
    mut on_raw_mask_layer: Option<
        &mut dyn FnMut(u32, Vec<u8>, LayerAreaStatsV3) -> Result<(), SlicerV3Error>,
    >,
    on_progress: Option<ProgressCallbackV3>,
    cancel_flag: Option<&AtomicBool>,
) -> Result<(RenderedLayersV3, Vec<LayerAreaStatsV3>, SlicingPerfV3), SlicerV3Error> {
    let render_wall_start = std::time::Instant::now();
    let total_layers = job.total_layers;

    let layer_pixels =
        (job.effective_render_width_px() as usize).saturating_mul(job.source_height_px as usize);
    let mut max_concurrent = choose_max_concurrent();

    let need_raw_masks = emit_raw_mask_layers || on_raw_mask_layer.is_some();
    // When PNG layers are needed but raw pixel masks are not, we can take the
    // fast path: `rasterize_layer_rle` (O(width) memory) + direct deflate
    // PNG encoder, avoiding the 56 MB full-frame pixel buffer entirely.
    let use_rle_png_path = emit_png_layers && !need_raw_masks;

    // For high-resolution renders that materialise full pixel masks, reduce
    // thread count to avoid memory explosion.  The RLE-PNG path never
    // allocates these masks, so it can use all available cores.
    if !use_rle_png_path && layer_pixels > 12_000_000 && max_concurrent > 2 {
        // 12M pixels ≈ 4000x3000. For each extra concurrent worker with a 56MB
        // mask (plus potential PNG encoding), memory usage grows rapidly.
        max_concurrent = max_concurrent / 2;
    }

    let streaming_raw_mask_sink = on_raw_mask_layer.is_some() && !emit_raw_mask_layers;
    max_concurrent =
        cap_concurrency_for_mask_bytes(max_concurrent, layer_pixels, streaming_raw_mask_sink);

    // RLE-PNG path produces tiny channel messages (small Vec<u8> PNGs), so it
    // can use a generous buffer matching render_layers_rle.  Streaming raw
    // masks need a tight buffer to avoid accumulating 56MB masks.
    let buffer = if streaming_raw_mask_sink {
        choose_streaming_buffer_depth_for_mask_bytes(layer_pixels, max_concurrent)
    } else if use_rle_png_path {
        (max_concurrent * 4).clamp(4, 64)
    } else {
        (max_concurrent * 2).clamp(2, 16)
    };

    let progress = AtomicU32::new(0);
    let raster_ns = AtomicU64::new(0);
    let support_merge_ns = AtomicU64::new(0);
    let png_ns = AtomicU64::new(0);
    let layer_pixels_len =
        (job.effective_render_width_px() as usize) * (job.source_height_px as usize);
    let binary_png_expected = job.produces_binary_output();
    let model_aa_off = !job.anti_aliasing_mode_is_blur()
        && job.configured_xy_aa_steps() <= 1
        && !crate::zaa::is_vertical_aa_mode(&job.anti_aliasing_mode);
    let rle_png_split_count = if use_rle_png_path && model_aa_off {
        job.support_split_triangle_bounds(triangles.len(), false)
    } else {
        None
    };
    let rle_png_split_jobs = rle_png_split_count.map(|_| SupportSplitJobs::from_raster_job(job));
    let rle_png_halo_precalc = rle_png_split_count
        .and_then(|_| crate::raster::SupportHaloPrecalc::from_job(job, None));

    let empty_png_cache = emit_png_layers.then(|| Mutex::<Option<Vec<u8>>>::new(None));
    let full_png_cache = emit_png_layers.then(|| Mutex::<Option<Vec<u8>>>::new(None));

    let progress_on_drain = streaming_raw_mask_sink;

    let mut out_pngs = emit_png_layers.then(|| vec![Vec::<u8>::new(); total_layers as usize]);
    let mut out_masks = emit_raw_mask_layers.then(|| vec![Vec::<u8>::new(); total_layers as usize]);
    let mut area_stats = vec![LayerAreaStatsV3::default(); total_layers as usize];
    let (tx, rx) = std::sync::mpsc::sync_channel::<
        Result<(u32, Option<Vec<u8>>, Option<Vec<u8>>, LayerAreaStatsV3), SlicerV3Error>,
    >(buffer);

    let mut pipeline_error: Result<(), SlicerV3Error> = Ok(());
    rayon::in_place_scope(|s| {
        s.spawn(|_| {
            let produce = |tx: std::sync::mpsc::SyncSender<
                Result<(u32, Option<Vec<u8>>, Option<Vec<u8>>, LayerAreaStatsV3), SlicerV3Error>,
            >| {
                (0..total_layers)
                    .into_par_iter()
                    .for_each_with(tx, |tx, layer| {
                        let result = (|| -> Result<
                            (u32, Option<Vec<u8>>, Option<Vec<u8>>, LayerAreaStatsV3),
                            SlicerV3Error,
                        > {
                            if cancel_flag
                                .map(|flag| flag.load(Ordering::Relaxed))
                                .unwrap_or(false)
                            {
                                return Err(SlicerV3Error::Cancelled);
                            }

                            let layer_candidates = layer_index.candidates_for_layer(layer);

                            if layer_candidates.is_empty() {
                                let stats = LayerAreaStatsV3::default();
                                let png = if emit_png_layers {
                                    let png_start = std::time::Instant::now();
                                    let bytes = encode_uniform_png_cached(
                                        job.effective_render_width_px(),
                                        job.source_height_px,
                                        &job.png_compression_strategy,
                                        0,
                                        empty_png_cache.as_ref().expect(
                                            "png cache should exist when PNG output is enabled",
                                        ),
                                    )?;
                                    png_ns.fetch_add(
                                        png_start.elapsed().as_nanos() as u64,
                                        Ordering::Relaxed,
                                    );
                                    Some(bytes)
                                } else {
                                    None
                                };

                                let raw_mask = if need_raw_masks {
                                    if streaming_raw_mask_sink {
                                        // Sentinel for guaranteed-empty layer in streaming mode:
                                        // CTB workers can encode a full black run without
                                        // materializing a full-size zero mask.
                                        Some(Vec::new())
                                    } else {
                                        Some(crate::pipeline::get_recycled_mask(layer_pixels_len))
                                    }
                                } else {
                                    None
                                };

                                return Ok((layer, png, raw_mask, stats));
                            }

                            // ── Fast path: RLE rasteriser + streaming PNG ──
                            if use_rle_png_path {
                                let raster_start = std::time::Instant::now();
                                let (runs, stats, merge_ns) = if let Some((
                                    model_triangle_count,
                                    split_jobs,
                                )) = rle_png_split_count
                                    .zip(rle_png_split_jobs.as_ref())
                                {
                                    let (model_runs, support_runs, stats, halo_ns) =
                                        rasterize_layer_rle_with_support_split(
                                            split_jobs,
                                            triangles,
                                            layer_candidates,
                                            layer,
                                            compute_area_stats,
                                            model_triangle_count,
                                            rle_png_halo_precalc.as_ref(),
                                        );
                                    if let Some(sr) = support_runs {
                                        let merge_start = std::time::Instant::now();
                                        let merged = crate::engine::merge_rle_max(model_runs, &sr);
                                        let m_ns = merge_start.elapsed().as_nanos() as u64;
                                        (merged, stats, halo_ns.saturating_add(m_ns))
                                    } else {
                                        (model_runs, stats, halo_ns)
                                    }
                                } else {
                                    let (runs, stats) = rasterize_layer_rle(
                                        job,
                                        triangles,
                                        layer_candidates,
                                        layer,
                                        compute_area_stats,
                                    );
                                    (runs, stats, 0)
                                };
                                let elapsed_ns = raster_start.elapsed().as_nanos() as u64;
                                raster_ns.fetch_add(
                                    elapsed_ns.saturating_sub(merge_ns),
                                    Ordering::Relaxed,
                                );
                                if merge_ns > 0 {
                                    support_merge_ns.fetch_add(merge_ns, Ordering::Relaxed);
                                }
                                let png_start = std::time::Instant::now();
                                let png = crate::encode::encode_grayscale_png_from_rle(
                                    job.effective_render_width_px(),
                                    job.source_height_px,
                                    &runs,
                                    &job.png_compression_strategy,
                                    binary_png_expected,
                                )?;
                                png_ns.fetch_add(
                                    png_start.elapsed().as_nanos() as u64,
                                    Ordering::Relaxed,
                                );
                                return Ok((layer, Some(png), None, stats));
                            }

                            let raster_start = std::time::Instant::now();
                            let (mask, stats) = rasterize_layer_with_stats(
                                job,
                                triangles,
                                layer_candidates,
                                layer,
                                compute_area_stats,
                            );
                            raster_ns.fetch_add(
                                raster_start.elapsed().as_nanos() as u64,
                                Ordering::Relaxed,
                            );

                            let png = if emit_png_layers {
                                let png_start = std::time::Instant::now();
                                let is_all_black = stats.total_solid_pixels == 0;
                                let is_all_white = compute_area_stats
                                    && (stats.total_solid_pixels as usize == layer_pixels_len);

                                let png = if is_all_black {
                                    encode_uniform_png_cached(
                                        job.effective_render_width_px(),
                                        job.source_height_px,
                                        &job.png_compression_strategy,
                                        0,
                                        empty_png_cache.as_ref().expect(
                                            "png cache should exist when PNG output is enabled",
                                        ),
                                    )?
                                } else if is_all_white {
                                    encode_uniform_png_cached(
                                        job.effective_render_width_px(),
                                        job.source_height_px,
                                        &job.png_compression_strategy,
                                        255,
                                        full_png_cache.as_ref().expect(
                                            "png cache should exist when PNG output is enabled",
                                        ),
                                    )?
                                } else if binary_png_expected {
                                    encode_binary_grayscale_png_1bit(
                                        job.effective_render_width_px(),
                                        job.source_height_px,
                                        &mask,
                                        &job.png_compression_strategy,
                                    )?
                                } else {
                                    encode_grayscale_png(
                                        job.effective_render_width_px(),
                                        job.source_height_px,
                                        &mask,
                                        &job.png_compression_strategy,
                                        false,
                                    )?
                                };
                                png_ns.fetch_add(
                                    png_start.elapsed().as_nanos() as u64,
                                    Ordering::Relaxed,
                                );
                                Some(png)
                            } else {
                                None
                            };

                            let raw_mask = if need_raw_masks {
                                Some(mask)
                            } else {
                                crate::pipeline::return_mask_to_pool(mask);
                                None
                            };

                            Ok((layer, png, raw_mask, stats))
                        })();
                        let _ = tx.send(result);
                    });
            };

            match ThreadPoolBuilder::new().num_threads(max_concurrent).build() {
                Ok(pool) => {
                    pool.install(|| produce(tx));
                }
                Err(_) => {
                    produce(tx);
                }
            }
        });

        let mut pending: Vec<Option<(Option<Vec<u8>>, Option<Vec<u8>>, LayerAreaStatsV3)>> =
            Vec::with_capacity(total_layers as usize);
        pending.resize_with(total_layers as usize, || None);
        let mut next = 0u32;
        for msg in &rx {
            if pipeline_error.is_err() {
                continue;
            }
            match msg {
                Err(e) => pipeline_error = Err(e),
                Ok((layer, png, raw_mask, stats)) => {
                    // In streaming mode, report progress when layers are actually
                    // drained and consumed by the sink (encode work complete).
                    // In non-streaming mode, report on arrival for responsive UI.
                    if !progress_on_drain {
                        let done = progress.fetch_add(1, Ordering::Relaxed) + 1;
                        if let Some(ref cb) = on_progress {
                            cb(SliceProgressUpdateV3 {
                                done,
                                total: total_layers,
                                phase: SliceProgressPhaseV3::Slicing,
                            });
                        }
                    }

                    pending[layer as usize] = Some((png, raw_mask, stats));
                    while next < total_layers {
                        let Some((png, raw_mask, stats)) = pending[next as usize].take() else {
                            break;
                        };
                        if let (Some(ref mut out), Some(png)) = (out_pngs.as_mut(), png) {
                            out[next as usize] = png;
                        }
                        match (out_masks.as_mut(), raw_mask) {
                            (Some(out), Some(mask)) => {
                                out[next as usize] = mask;
                            }
                            (None, Some(mask)) => {
                                if let Some(ref mut sink) = on_raw_mask_layer {
                                    if let Err(err) = sink(next, mask, stats.clone()) {
                                        pipeline_error = Err(err);
                                        break;
                                    }
                                }
                            }
                            _ => {}
                        }
                        area_stats[next as usize] = stats;
                        if cancel_flag
                            .map(|flag| flag.load(Ordering::Relaxed))
                            .unwrap_or(false)
                        {
                            pipeline_error = Err(SlicerV3Error::Cancelled);
                            break;
                        }

                        if progress_on_drain {
                            let done = progress.fetch_add(1, Ordering::Relaxed) + 1;
                            if let Some(ref cb) = on_progress {
                                cb(SliceProgressUpdateV3 {
                                    done,
                                    total: total_layers,
                                    phase: SliceProgressPhaseV3::Slicing,
                                });
                            }
                        }

                        next += 1;
                    }
                }
            }
        }
    });

    pipeline_error?;

    let perf = SlicingPerfV3 {
        render_wall_ns: render_wall_start.elapsed().as_nanos() as u64,
        render_ns: raster_ns.load(Ordering::Relaxed),
        support_merge_ns: support_merge_ns.load(Ordering::Relaxed),
        png_encode_ns: png_ns.load(Ordering::Relaxed),
        layers: total_layers,
        ..Default::default()
    };

    Ok((
        RenderedLayersV3 {
            png_layers: out_pngs,
            raw_mask_layers: out_masks,
        },
        area_stats,
        perf,
    ))
}

/// Parallel pipeline that calls `rasterize_layer_rle()` and delivers
/// `Vec<RleRun>` per layer in display order — no full-image mask buffer needed.
pub fn render_layers_rle(
    job: &SliceJobV3,
    triangles: &[Triangle],
    layer_index: &LayerIndex,
    compute_area_stats: bool,
    support_split_model_triangle_count: Option<usize>,
    mut on_rle_layer: impl FnMut(u32, Vec<RleRun>, Option<Vec<RleRun>>) -> Result<(), SlicerV3Error>,
    on_progress: Option<ProgressCallbackV3>,
    cancel_flag: Option<&AtomicBool>,
) -> Result<(RenderedLayersV3, Vec<LayerAreaStatsV3>, SlicingPerfV3), SlicerV3Error> {
    let render_wall_start = std::time::Instant::now();
    let total_layers = job.total_layers;
    let max_concurrent = choose_max_concurrent();
    // RLE output is small; allow a generous channel buffer so producers stay fed.
    let buffer = (max_concurrent * 4).clamp(4, 64);

    let raster_ns = AtomicU64::new(0);
    let support_merge_ns = AtomicU64::new(0);
    let progress = AtomicU32::new(0);
    let support_split_model_triangle_count = support_split_model_triangle_count
        .filter(|&count| (count > 0 || job.all_triangles_are_supports) && count < triangles.len());
    let split_jobs = support_split_model_triangle_count.map(|_| SupportSplitJobs::from_raster_job(job));
    let split_jobs_ref = split_jobs.as_ref();
    let halo_precalc = crate::raster::SupportHaloPrecalc::from_job(job, None);
    let halo_precalc_ref = halo_precalc.as_ref();

    let (tx, rx) = std::sync::mpsc::sync_channel::<
        Result<(u32, Vec<RleRun>, Option<Vec<RleRun>>, LayerAreaStatsV3), SlicerV3Error>,
    >(buffer);

    let mut pipeline_error: Result<(), SlicerV3Error> = Ok(());
    let mut area_stats = vec![LayerAreaStatsV3::default(); total_layers as usize];

    rayon::in_place_scope(|s| {
        s.spawn(|_| {
            let produce = |tx: std::sync::mpsc::SyncSender<
                Result<(u32, Vec<RleRun>, Option<Vec<RleRun>>, LayerAreaStatsV3), SlicerV3Error>,
            >| {
                (0..total_layers)
                    .into_par_iter()
                    .for_each_with(tx, |tx, layer| {
                        let result =
                            (|| -> Result<
                                (u32, Vec<RleRun>, Option<Vec<RleRun>>, LayerAreaStatsV3),
                                SlicerV3Error,
                            > {
                                if cancel_flag
                                    .map(|flag| flag.load(Ordering::Relaxed))
                                    .unwrap_or(false)
                                {
                                    return Err(SlicerV3Error::Cancelled);
                                }

                                let layer_candidates = layer_index.candidates_for_layer(layer);
                                let raster_start = std::time::Instant::now();
                                let (runs, support_runs, stats, halo_ns) =
                                    if let Some((model_triangle_count, split_jobs)) =
                                        support_split_model_triangle_count.zip(split_jobs_ref)
                                    {
                                        rasterize_layer_rle_with_support_split(
                                            split_jobs,
                                            triangles,
                                            layer_candidates,
                                            layer,
                                            compute_area_stats,
                                            model_triangle_count,
                                            halo_precalc_ref,
                                        )
                                    } else {
                                        let (runs, stats) = rasterize_layer_rle(
                                            job,
                                            triangles,
                                            layer_candidates,
                                            layer,
                                            compute_area_stats,
                                        );
                                        (runs, None, stats, 0)
                                    };
                                let elapsed_ns = raster_start.elapsed().as_nanos() as u64;
                                raster_ns.fetch_add(
                                    elapsed_ns.saturating_sub(halo_ns),
                                    Ordering::Relaxed,
                                );
                                if halo_ns > 0 {
                                    support_merge_ns.fetch_add(halo_ns, Ordering::Relaxed);
                                }

                                Ok((layer, runs, support_runs, stats))
                            })();
                        let _ = tx.send(result);
                    });
            };

            match ThreadPoolBuilder::new().num_threads(max_concurrent).build() {
                Ok(pool) => pool.install(|| produce(tx)),
                Err(_) => produce(tx),
            }
        });

        let mut pending: Vec<Option<(Vec<RleRun>, Option<Vec<RleRun>>, LayerAreaStatsV3)>> =
            Vec::with_capacity(total_layers as usize);
        pending.resize_with(total_layers as usize, || None);
        let mut next = 0u32;

        for msg in &rx {
            if pipeline_error.is_err() {
                continue;
            }
            match msg {
                Err(e) => pipeline_error = Err(e),
                Ok((layer, runs, support_runs, stats)) => {
                    pending[layer as usize] = Some((runs, support_runs, stats));
                    // Report on arrival so progress reflects actual work done,
                    // not just the contiguous drain position.
                    let done = progress.fetch_add(1, Ordering::Relaxed) + 1;
                    if let Some(ref cb) = on_progress {
                        cb(SliceProgressUpdateV3 {
                            done,
                            total: total_layers,
                            phase: SliceProgressPhaseV3::Slicing,
                        });
                    }

                    while next < total_layers {
                        let Some((runs, support_runs, stats)) = pending[next as usize].take()
                        else {
                            break;
                        };
                        if let Err(e) = on_rle_layer(next, runs, support_runs) {
                            pipeline_error = Err(e);
                            break;
                        }
                        area_stats[next as usize] = stats;
                        if cancel_flag
                            .map(|flag| flag.load(Ordering::Relaxed))
                            .unwrap_or(false)
                        {
                            pipeline_error = Err(SlicerV3Error::Cancelled);
                            break;
                        }
                        next += 1;
                    }
                }
            }
        }
    });

    pipeline_error?;

    let perf = SlicingPerfV3 {
        render_wall_ns: render_wall_start.elapsed().as_nanos() as u64,
        render_ns: raster_ns.load(Ordering::Relaxed),
        support_merge_ns: support_merge_ns.load(Ordering::Relaxed),
        layers: total_layers,
        ..Default::default()
    };

    Ok((
        RenderedLayersV3 {
            png_layers: None,
            raw_mask_layers: None,
        },
        area_stats,
        perf,
    ))
}

/// Parallel pipeline that rasterises AND encodes each layer inside rayon
/// workers.  The serial drain receives pre-encoded `Vec<u8>` (e.g. PNG
/// bytes) and simply stores them, eliminating the serial encode bottleneck.
pub fn render_layers_rle_encoded(
    job: &SliceJobV3,
    triangles: &[Triangle],
    layer_index: &LayerIndex,
    compute_area_stats: bool,
    support_split_model_triangle_count: Option<usize>,
    encode_fn: std::sync::Arc<
        dyn Fn(u32, &[RleRun], Option<&[RleRun]>) -> Result<Vec<u8>, SlicerV3Error> + Send + Sync,
    >,
    mut on_encoded_layer: impl FnMut(u32, Vec<u8>) -> Result<(), SlicerV3Error>,
    on_progress: Option<ProgressCallbackV3>,
    cancel_flag: Option<&AtomicBool>,
) -> Result<(RenderedLayersV3, Vec<LayerAreaStatsV3>, SlicingPerfV3), SlicerV3Error> {
    let render_wall_start = std::time::Instant::now();
    let total_layers = job.total_layers;
    let max_concurrent = choose_max_concurrent();
    let buffer = (max_concurrent * 4).clamp(4, 64);

    let raster_ns = AtomicU64::new(0);
    let support_merge_ns = AtomicU64::new(0);
    let encode_ns = AtomicU64::new(0);
    let progress = AtomicU32::new(0);
    let support_split_model_triangle_count = support_split_model_triangle_count
        .filter(|&count| (count > 0 || job.all_triangles_are_supports) && count < triangles.len());
    let split_jobs = support_split_model_triangle_count.map(|_| SupportSplitJobs::from_raster_job(job));
    let split_jobs_ref = split_jobs.as_ref();
    let halo_precalc = crate::raster::SupportHaloPrecalc::from_job(job, None);
    let halo_precalc_ref = halo_precalc.as_ref();

    let (tx, rx) = std::sync::mpsc::sync_channel::<
        Result<(u32, Vec<u8>, LayerAreaStatsV3), SlicerV3Error>,
    >(buffer);

    let mut pipeline_error: Result<(), SlicerV3Error> = Ok(());
    let mut area_stats = vec![LayerAreaStatsV3::default(); total_layers as usize];

    rayon::in_place_scope(|s| {
        s.spawn(|_| {
            let produce = |tx: std::sync::mpsc::SyncSender<
                Result<(u32, Vec<u8>, LayerAreaStatsV3), SlicerV3Error>,
            >| {
                let encode_fn = &encode_fn;
                (0..total_layers)
                    .into_par_iter()
                    .for_each_with(tx, |tx, layer| {
                        let result =
                            (|| -> Result<(u32, Vec<u8>, LayerAreaStatsV3), SlicerV3Error> {
                                if cancel_flag
                                    .map(|flag| flag.load(Ordering::Relaxed))
                                    .unwrap_or(false)
                                {
                                    return Err(SlicerV3Error::Cancelled);
                                }

                                let layer_candidates = layer_index.candidates_for_layer(layer);
                                let raster_start = std::time::Instant::now();
                                let (runs, support_runs, stats, halo_ns) =
                                    if let Some((model_triangle_count, split_jobs)) =
                                        support_split_model_triangle_count.zip(split_jobs_ref)
                                    {
                                        rasterize_layer_rle_with_support_split(
                                            split_jobs,
                                            triangles,
                                            layer_candidates,
                                            layer,
                                            compute_area_stats,
                                            model_triangle_count,
                                            halo_precalc_ref,
                                        )
                                    } else {
                                        let (runs, stats) = rasterize_layer_rle(
                                            job,
                                            triangles,
                                            layer_candidates,
                                            layer,
                                            compute_area_stats,
                                        );
                                        (runs, None, stats, 0)
                                    };
                                let elapsed_ns = raster_start.elapsed().as_nanos() as u64;
                                raster_ns.fetch_add(
                                    elapsed_ns.saturating_sub(halo_ns),
                                    Ordering::Relaxed,
                                );
                                if halo_ns > 0 {
                                    support_merge_ns.fetch_add(halo_ns, Ordering::Relaxed);
                                }

                                let encode_start = std::time::Instant::now();
                                let bytes = encode_fn(layer, &runs, support_runs.as_deref())?;
                                encode_ns.fetch_add(
                                    encode_start.elapsed().as_nanos() as u64,
                                    Ordering::Relaxed,
                                );

                                Ok((layer, bytes, stats))
                            })();
                        let _ = tx.send(result);
                    });
            };

            match ThreadPoolBuilder::new().num_threads(max_concurrent).build() {
                Ok(pool) => pool.install(|| produce(tx)),
                Err(_) => produce(tx),
            }
        });

        let mut pending: Vec<Option<(Vec<u8>, LayerAreaStatsV3)>> =
            Vec::with_capacity(total_layers as usize);
        pending.resize_with(total_layers as usize, || None);
        let mut next = 0u32;

        for msg in &rx {
            if pipeline_error.is_err() {
                continue;
            }
            match msg {
                Err(e) => pipeline_error = Err(e),
                Ok((layer, bytes, stats)) => {
                    pending[layer as usize] = Some((bytes, stats));

                    // Report on arrival so progress reflects actual work done,
                    // not just the contiguous drain position.
                    let done = progress.fetch_add(1, Ordering::Relaxed) + 1;
                    if let Some(ref cb) = on_progress {
                        cb(SliceProgressUpdateV3 {
                            done,
                            total: total_layers,
                            phase: SliceProgressPhaseV3::Slicing,
                        });
                    }

                    while next < total_layers {
                        let Some((bytes, stats)) = pending[next as usize].take() else {
                            break;
                        };
                        if let Err(e) = on_encoded_layer(next, bytes) {
                            pipeline_error = Err(e);
                            break;
                        }
                        area_stats[next as usize] = stats;
                        if cancel_flag
                            .map(|flag| flag.load(Ordering::Relaxed))
                            .unwrap_or(false)
                        {
                            pipeline_error = Err(SlicerV3Error::Cancelled);
                            break;
                        }
                        next += 1;
                    }
                }
            }
        }
    });

    pipeline_error?;

    let perf = SlicingPerfV3 {
        render_wall_ns: render_wall_start.elapsed().as_nanos() as u64,
        render_ns: raster_ns.load(Ordering::Relaxed),
        support_merge_ns: support_merge_ns.load(Ordering::Relaxed),
        png_encode_ns: encode_ns.load(Ordering::Relaxed),
        layers: total_layers,
        ..Default::default()
    };

    Ok((
        RenderedLayersV3 {
            png_layers: None,
            raw_mask_layers: None,
        },
        area_stats,
        perf,
    ))
}

/// One delivered payload for a (layer, block) pair on the block-partitioned
/// RLE path: either window-relative runs, or bytes pre-encoded inside a
/// parallel worker by `RleStreamEncoder::parallel_encode_block_fn`.
pub enum RleBlockPayload {
    Runs(Vec<RleRun>),
    Encoded(Vec<u8>),
}

/// Parallel scaffold for the block-partitioned RLE path.
///
/// `produce_layer` runs inside rayon workers and returns every block payload
/// for one layer (in `rle_blocks()` order) plus that layer's merged stats.
/// Payloads are drained in display order: all blocks of layer N before any
/// block of layer N+1.
pub fn render_layers_rle_blocks(
    total_layers: u32,
    produce_layer: impl Fn(u32) -> Result<(Vec<RleBlockPayload>, LayerAreaStatsV3), SlicerV3Error>
        + Sync,
    mut on_block: impl FnMut(u32, u32, RleBlockPayload) -> Result<(), SlicerV3Error>,
    on_progress: Option<ProgressCallbackV3>,
    cancel_flag: Option<&AtomicBool>,
) -> Result<(Vec<LayerAreaStatsV3>, SlicingPerfV3), SlicerV3Error> {
    let render_wall_start = std::time::Instant::now();
    let max_concurrent = choose_max_concurrent();
    let buffer = (max_concurrent * 4).clamp(4, 64);

    let raster_ns = AtomicU64::new(0);
    let progress = AtomicU32::new(0);

    let (tx, rx) = std::sync::mpsc::sync_channel::<
        Result<(u32, Vec<RleBlockPayload>, LayerAreaStatsV3), SlicerV3Error>,
    >(buffer);

    let mut pipeline_error: Result<(), SlicerV3Error> = Ok(());
    let mut area_stats = vec![LayerAreaStatsV3::default(); total_layers as usize];

    rayon::in_place_scope(|s| {
        s.spawn(|_| {
            let produce = |tx: std::sync::mpsc::SyncSender<
                Result<(u32, Vec<RleBlockPayload>, LayerAreaStatsV3), SlicerV3Error>,
            >| {
                (0..total_layers)
                    .into_par_iter()
                    .for_each_with(tx, |tx, layer| {
                        let result = (|| {
                            if cancel_flag
                                .map(|flag| flag.load(Ordering::Relaxed))
                                .unwrap_or(false)
                            {
                                return Err(SlicerV3Error::Cancelled);
                            }
                            let raster_start = std::time::Instant::now();
                            let (payloads, stats) = produce_layer(layer)?;
                            raster_ns.fetch_add(
                                raster_start.elapsed().as_nanos() as u64,
                                Ordering::Relaxed,
                            );
                            Ok((layer, payloads, stats))
                        })();
                        let _ = tx.send(result);
                    });
            };

            match ThreadPoolBuilder::new().num_threads(max_concurrent).build() {
                Ok(pool) => pool.install(|| produce(tx)),
                Err(_) => produce(tx),
            }
        });

        let mut pending: Vec<Option<(Vec<RleBlockPayload>, LayerAreaStatsV3)>> =
            Vec::with_capacity(total_layers as usize);
        pending.resize_with(total_layers as usize, || None);
        let mut next = 0u32;

        for msg in &rx {
            if pipeline_error.is_err() {
                continue;
            }
            match msg {
                Err(e) => pipeline_error = Err(e),
                Ok((layer, payloads, stats)) => {
                    pending[layer as usize] = Some((payloads, stats));
                    let done = progress.fetch_add(1, Ordering::Relaxed) + 1;
                    if let Some(ref cb) = on_progress {
                        cb(SliceProgressUpdateV3 {
                            done,
                            total: total_layers,
                            phase: SliceProgressPhaseV3::Slicing,
                        });
                    }

                    while next < total_layers {
                        let Some((payloads, stats)) = pending[next as usize].take() else {
                            break;
                        };
                        for (block_index, payload) in payloads.into_iter().enumerate() {
                            if let Err(e) = on_block(next, block_index as u32, payload) {
                                pipeline_error = Err(e);
                                break;
                            }
                        }
                        if pipeline_error.is_err() {
                            break;
                        }
                        area_stats[next as usize] = stats;
                        if cancel_flag
                            .map(|flag| flag.load(Ordering::Relaxed))
                            .unwrap_or(false)
                        {
                            pipeline_error = Err(SlicerV3Error::Cancelled);
                            break;
                        }
                        next += 1;
                    }
                }
            }
        }
    });

    pipeline_error?;

    let perf = SlicingPerfV3 {
        render_wall_ns: render_wall_start.elapsed().as_nanos() as u64,
        render_ns: raster_ns.load(Ordering::Relaxed),
        layers: total_layers,
        ..Default::default()
    };

    Ok((area_stats, perf))
}
