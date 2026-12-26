//! V3 engine orchestration and validation layer.

use crate::binary_mask::{
    BoundedBinaryMask, BoundedBinaryMaskRef, BoundedGrayMask, BoundedGrayMaskRef,
};
use crate::encode::encode_grayscale_png;
use crate::encoders::registry::{
    find_encoder, find_encoder_by_hint_or_source, supported_output_formats,
};
use crate::geometry::{build_triangles, project_triangles_inplace, PixelProjection, Triangle};
use crate::index::build_layer_index;
use crate::metrics::{add_elapsed, EncodeStageCounters, SlicingPerfV3};
use crate::pipeline::{render_layers_bounded, render_layers_rle, render_layers_rle_encoded};
use crate::pulp_simd::{load_u8_as_u32, sat_add_u32, sat_mul_u32, u32_lanes, Backend, U32Divider};
use crate::raster::{
    apply_blur_postprocess_inplace_with_roi, blur_gray_rle_streaming,
    blur_gray_rle_streaming_3daa_with_bounds, downsample_binary_rle_to_gray_rle,
    rasterize_layer_with_stats, remap_gray_rle_with_lut,
};
use crate::types::{
    LayerAreaStatsV3, ProgressCallbackV3, RenderedLayersV3, SliceArtifactV3, SliceJobV3,
    SliceProgressPhaseV3, SliceProgressUpdateV3,
};
use crate::zaa;
use rayon::prelude::*;
use rayon::ThreadPoolBuilder;
use std::collections::{BTreeMap, VecDeque};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc;
use std::sync::Arc;
use std::sync::{Mutex, OnceLock};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum SlicerV3Error {
    #[error("cancelled")]
    Cancelled,
    #[error("unsupported output format: {0}")]
    UnsupportedOutput(String),
    #[error("invalid dimensions {width}x{height}")]
    InvalidDimensions { width: u32, height: u32 },
    #[error(
        "invalid layer settings: layer_height_mm={layer_height_mm}, total_layers={total_layers}"
    )]
    InvalidLayerSettings {
        layer_height_mm: f32,
        total_layers: u32,
    },
    #[error("invalid build volume dimensions: build_width_mm={build_width_mm}, build_depth_mm={build_depth_mm}")]
    InvalidBuildVolume {
        build_width_mm: f32,
        build_depth_mm: f32,
    },
    #[error("invalid vertex buffer length: expected multiple of 3, got {0}")]
    InvalidVertexBuffer(usize),
    #[error("invalid triangle index buffer length: expected multiple of 3, got {0}")]
    InvalidTriangleBuffer(usize),
    #[error("triangle index out of range: triangle {triangle} index {index} >= {vertex_count} vertices")]
    TriangleIndexOutOfRange {
        triangle: usize,
        index: u32,
        vertex_count: usize,
    },
    #[error("invalid model triangle count: {model} model triangles for {triangles} triangles")]
    InvalidModelTriangleCount { model: u32, triangles: usize },
    #[error("invalid tank assignment: {indices} entries for {triangles} triangles")]
    InvalidTankAssignment { indices: usize, triangles: usize },
    #[error("png encode failed: {0}")]
    Png(String),
    #[error("zip encode failed: {0}")]
    Zip(String),
    #[error("json encode failed: {0}")]
    Json(String),
    #[error("missing rendered layer payload: {0}")]
    MissingRenderedLayerPayload(String),
    #[error("layer preview read failed: {0}")]
    LayerPreview(String),
    #[error("external encoder failed: {0}")]
    ExternalEncoder(String),
}

fn validate_job(job: &SliceJobV3) -> Result<(), SlicerV3Error> {
    if job.width_px == 0
        || job.height_px == 0
        || job.source_width_px == 0
        || job.source_height_px == 0
    {
        return Err(SlicerV3Error::InvalidDimensions {
            width: job.width_px,
            height: job.height_px,
        });
    }
    if !(job.layer_height_mm.is_finite() && job.layer_height_mm > 0.0) || job.total_layers == 0 {
        return Err(SlicerV3Error::InvalidLayerSettings {
            layer_height_mm: job.layer_height_mm,
            total_layers: job.total_layers,
        });
    }
    if !(job.build_width_mm.is_finite() && job.build_width_mm > 0.0)
        || !(job.build_depth_mm.is_finite() && job.build_depth_mm > 0.0)
    {
        return Err(SlicerV3Error::InvalidBuildVolume {
            build_width_mm: job.build_width_mm,
            build_depth_mm: job.build_depth_mm,
        });
    }
    Ok(())
}

/// Checks the job's per-triangle fields against the triangles it is sliced with.
fn validate_job_triangles(job: &SliceJobV3, triangle_count: usize) -> Result<(), SlicerV3Error> {
    validate_job(job)?;
    if job.model_triangle_count as usize > triangle_count {
        return Err(SlicerV3Error::InvalidModelTriangleCount {
            model: job.model_triangle_count,
            triangles: triangle_count,
        });
    }
    if !job.triangle_tank_index.is_empty() && job.triangle_tank_index.len() != triangle_count {
        return Err(SlicerV3Error::InvalidTankAssignment {
            indices: job.triangle_tank_index.len(),
            triangles: triangle_count,
        });
    }
    Ok(())
}

/// Validates `vertices_xyz`/`triangle_indices` and builds the job's triangles from them.
fn job_triangles(job: &SliceJobV3) -> Result<Vec<Triangle>, SlicerV3Error> {
    if job.vertices_xyz.len() % 3 != 0 {
        return Err(SlicerV3Error::InvalidVertexBuffer(job.vertices_xyz.len()));
    }
    if job.triangle_indices.len() % 3 != 0 {
        return Err(SlicerV3Error::InvalidTriangleBuffer(
            job.triangle_indices.len(),
        ));
    }
    let vertex_count = job.vertices_xyz.len() / 3;
    if let Some(position) = job
        .triangle_indices
        .iter()
        .position(|&index| index as usize >= vertex_count)
    {
        return Err(SlicerV3Error::TriangleIndexOutOfRange {
            triangle: position / 3,
            index: job.triangle_indices[position],
            vertex_count,
        });
    }
    validate_job_triangles(job, job.triangle_indices.len() / 3)?;
    Ok(build_triangles(
        job.vertices_xyz.as_chunks::<3>().0,
        job.triangle_indices.as_chunks::<3>().0,
    ))
}

/// Projects `triangles` for `raster_job` unless `projected` says they already are.
fn project_triangles_if_needed(
    triangles: &mut [Triangle],
    raster_job: &SliceJobV3,
    projected: Option<PixelProjection>,
) {
    if projected != Some(PixelProjection::from_job(raster_job)) {
        project_triangles_inplace(triangles, raster_job);
    }
}

/// Raster-width multiplier the RLE raster stages apply for SSAA.
fn rle_ssaa_factor(job: &SliceJobV3) -> usize {
    // Vertical AA and Blur AA both own antialiasing in post-process, so keep
    // rasterization at native resolution and skip SSAA upscaling.
    if is_vertical_aa_mode(&job.anti_aliasing_mode) || job.anti_aliasing_mode_is_blur() {
        1
    } else {
        (job.configured_xy_aa_steps() as usize).max(1)
    }
}

/// Job the top-level slice drivers rasterize 3DAA with; `None` rasterizes `job` itself.
fn raster_job_for(job: &SliceJobV3) -> Option<SliceJobV3> {
    if !is_vertical_aa_mode(&job.anti_aliasing_mode) {
        return None;
    }
    let mut j = job.clone();
    // 3DAA owns the antialiasing in the post-process (EDT + ROI blur).  Keep
    // the internal raster pass binary; otherwise a 4x/8x Coverage pre-pass pays
    // supersampling cost on every layer and then gets processed again by 3DAA.
    if !zaa::use_raster_perturbation(job) {
        j.anti_aliasing_level = "Off".to_string();
        j.anti_aliasing_mode = "Coverage".to_string();
        j.blur_brush_radius_px = 0;
        j.minimum_aa_alpha_percent = 0.0;
    }
    j.vertices_xyz = Vec::new();
    j.triangle_indices = Vec::new();
    Some(j)
}

/// Whether triangles projected with `PixelProjection::from_job(job)` reach the
/// rasterizer without being re-projected.
pub fn can_preproject_triangles_for_job(job: &SliceJobV3) -> bool {
    let raster_job = raster_job_for(job);
    let raster_job = raster_job.as_ref().unwrap_or(job);
    rle_ssaa_factor(raster_job) == 1
        && PixelProjection::from_job(raster_job) == PixelProjection::from_job(job)
}

#[inline]
fn is_vertical_aa_mode(mode: &str) -> bool {
    zaa::is_vertical_aa_mode(mode)
}

#[inline]
fn layer_index_sampling_span(job: &SliceJobV3) -> crate::index::LayerSamplingSpan {
    if zaa::use_raster_perturbation(job) && job.effective_xy_aa_steps() > 1 {
        crate::index::LayerSamplingSpan::FullLayer
    } else {
        crate::index::LayerSamplingSpan::CenterOnly
    }
}

#[inline]
fn ssaa_downsample_min_alpha_u8(blur_radius: usize, min_alpha_u8: u8) -> u8 {
    // In SSAA + Blur mode we must preserve low-coverage grayscale edge pixels
    // through the downsample step so they can participate in the blur kernel.
    // Flooring here clips the edge back toward binary before blur runs.
    if blur_radius > 0 {
        0
    } else {
        min_alpha_u8
    }
}

pub(crate) fn merge_rle_max(
    lhs: Vec<crate::rle::RleRun>,
    rhs: &[crate::rle::RleRun],
) -> Vec<crate::rle::RleRun> {
    use crate::rle::{RleAccum, RleRun};

    let mut out = RleAccum::new();
    let mut lhs_index = 0usize;
    let mut rhs_index = 0usize;
    let mut lhs_remaining = 0u32;
    let mut rhs_remaining = 0u32;
    let mut lhs_value = 0u8;
    let mut rhs_value = 0u8;

    loop {
        if lhs_remaining == 0 {
            let Some(RleRun { length, value }) = lhs.get(lhs_index).copied() else {
                break;
            };
            lhs_index += 1;
            lhs_remaining = length;
            lhs_value = value;
        }

        if rhs_remaining == 0 {
            if let Some(RleRun { length, value }) = rhs.get(rhs_index).copied() {
                rhs_index += 1;
                rhs_remaining = length;
                rhs_value = value;
            } else {
                rhs_value = 0;
            }
        }

        let chunk = if rhs_remaining == 0 {
            lhs_remaining
        } else {
            lhs_remaining.min(rhs_remaining)
        };
        out.push_run(chunk, lhs_value.max(rhs_value));
        lhs_remaining -= chunk;
        if rhs_remaining > 0 {
            rhs_remaining -= chunk;
        }
    }

    out.finish()
}

pub(crate) struct RleRowDecoder<'a> {
    pub(crate) runs: &'a [crate::rle::RleRun],
    pub(crate) run_idx: usize,
    pub(crate) run_pos: usize,
}

type RleNonzeroBounds = Option<(usize, usize, usize, usize)>;

#[derive(Clone)]
struct PerturbRleModelLayer {
    runs: Vec<crate::rle::RleRun>,
    bounds: RleNonzeroBounds,
}

#[derive(Clone)]
struct PendingPerturbRleLayer {
    layer_idx: u32,
    // #386 fix (Arc window): shared so the z-blur window is not deep-cloned into
    // every dispatched post-task. Read-only downstream in the blur.
    model: Arc<PerturbRleModelLayer>,
    support_runs: Option<Vec<crate::rle::RleRun>>,
}

struct PerturbRlePostInput {
    layer_idx: u32,
    model_receiver: std::sync::mpsc::Receiver<(
        Vec<crate::rle::RleRun>,
        Option<(usize, usize, usize, usize)>,
    )>,
    support_runs: Option<Vec<crate::rle::RleRun>>,
}

struct PerturbRlePostOutput {
    layer_idx: u32,
    runs: Option<Vec<crate::rle::RleRun>>,
    encoded_bytes: Option<Vec<u8>>,
}

struct PerturbRlePostReadyTask {
    layer_idx: u32,
    // #386 fix (Arc window): the center layer plus its Z-blur neighbor window are
    // shared (Arc) instead of deep-cloned. `future` carries only the model layers
    // (the blur reads model runs/bounds only), so it no longer clones support runs.
    model: Arc<PerturbRleModelLayer>,
    support_runs: Option<Vec<crate::rle::RleRun>>,
    history: Vec<Arc<PerturbRleModelLayer>>,
    future: Vec<Arc<PerturbRleModelLayer>>,
}

struct PerturbRlePostBatch {
    tasks: [Option<PerturbRlePostReadyTask>; crate::dither::LAYER_DITHER_BATCH],
    permits: [Option<PostTaskPermit>; crate::dither::LAYER_DITHER_BATCH],
    count: usize,
}

impl PerturbRlePostBatch {
    fn new() -> Self {
        Self { tasks: std::array::from_fn(|_| None), permits: std::array::from_fn(|_| None), count: 0 }
    }
}

fn pending_perturb_rle_input(
    input: PerturbRlePostInput, runs: Vec<crate::rle::RleRun>, bounds: RleNonzeroBounds,
) -> PendingPerturbRleLayer {
    PendingPerturbRleLayer {
        layer_idx: input.layer_idx, model: Arc::new(PerturbRleModelLayer { runs, bounds }), support_runs: input.support_runs,
    }
}

/// Snapshot exactly the existing radius, even while collecting a batch.
fn take_perturb_rle_post_task(
    pending: &mut VecDeque<PendingPerturbRleLayer>,
    history: &mut VecDeque<Arc<PerturbRleModelLayer>>, radius: usize,
) -> PerturbRlePostReadyTask {
    let layer = pending.pop_front().expect("pending perturb 3DAA RLE layer should exist");
    let task = PerturbRlePostReadyTask {
        layer_idx: layer.layer_idx, model: Arc::clone(&layer.model), support_runs: layer.support_runs,
        history: history.iter().cloned().collect(),
        future: pending.iter().take(radius).map(|p| Arc::clone(&p.model)).collect(),
    };
    history.push_back(layer.model);
    while history.len() > radius { history.pop_front(); }
    task
}

/// A probe never blocks, and an unfinished XY receiver occupies only the ordinary
/// loop's single waiting-input stage, keeping its already-acquired permit.
fn try_extend_perturb_rle_post_batch(
    pending: &mut VecDeque<PendingPerturbRleLayer>,
    input_rx: &mpsc::Receiver<PerturbRlePostInput>,
    waiting: &mut Option<(PerturbRlePostInput, PostTaskPermit)>,
    gate: &Arc<PostTaskGate>, radius: usize, flushing: bool,
) -> Option<PostTaskPermit> {
    let (input, permit) = if let Some(waiting) = waiting.take() {
        waiting
    } else {
        let permit = gate.try_acquire()?;
        if flushing { return (!pending.is_empty()).then_some(permit); }
        debug_assert_eq!(pending.len(), radius);
        let input = match input_rx.try_recv() {
            Ok(input) => input,
            Err(mpsc::TryRecvError::Empty) => return None,
            Err(mpsc::TryRecvError::Disconnected) => {
                gate.close_input();
                return None;
            }
        };
        (input, permit)
    };
    match input.model_receiver.try_recv() {
        Ok((runs, bounds)) => {
            pending.push_back(pending_perturb_rle_input(input, runs, bounds));
            Some(permit)
        }
        Err(mpsc::TryRecvError::Empty) => {
            *waiting = Some((input, permit));
            None
        }
        Err(mpsc::TryRecvError::Disconnected) => panic!("perturb 3DAA XY worker stopped"),
    }
}

/// Hold a charged partial group only while other queued/executing post bodies
/// can make useful progress. The generation is sampled BEFORE probing channels
/// and capacity, so a notification between the probe and sleep cannot be lost.
fn extend_perturb_rle_post_batch(
    pending: &mut VecDeque<PendingPerturbRleLayer>,
    input_rx: &mpsc::Receiver<PerturbRlePostInput>,
    waiting: &mut Option<(PerturbRlePostInput, PostTaskPermit)>,
    gate: &Arc<PostTaskGate>, radius: usize, flushing: bool,
    cancel_flag: Option<&AtomicBool>,
) -> Option<PostTaskPermit> {
    loop {
        if cancel_flag.is_some_and(|flag| flag.load(Ordering::Relaxed)) { return None; }
        let (generation, needs_slot) = gate.batch_generation()?;
        if let Some(permit) = try_extend_perturb_rle_post_batch(pending, input_rx, waiting, gate, radius, flushing) {
            return Some(permit);
        }
        if flushing || cancel_flag.is_some_and(|flag| flag.load(Ordering::Relaxed))
            || !gate.wait_for_batch_progress(generation, needs_slot) { return None; }
    }
}

impl<'a> RleRowDecoder<'a> {
    pub(crate) fn new(runs: &'a [crate::rle::RleRun]) -> Self {
        Self {
            runs,
            run_idx: 0,
            run_pos: 0,
        }
    }

    pub(crate) fn skip_pixels(&mut self, mut count: usize) {
        while count > 0 {
            if self.run_idx >= self.runs.len() {
                break;
            }

            let run = self.runs[self.run_idx];
            let available = (run.length as usize).saturating_sub(self.run_pos);
            if available == 0 {
                self.run_idx += 1;
                self.run_pos = 0;
                continue;
            }

            let take = available.min(count);
            count -= take;
            self.run_pos += take;
            if self.run_pos >= run.length as usize {
                self.run_idx += 1;
                self.run_pos = 0;
            }
        }
    }

    pub(crate) fn decode_next_row_span(&mut self, width: usize, start_x: usize, row: &mut [u8]) {
        debug_assert!(start_x <= width);
        debug_assert!(start_x.saturating_add(row.len()) <= width);

        self.skip_pixels(start_x);
        let mut written = 0usize;
        while written < row.len() {
            if self.run_idx >= self.runs.len() {
                row[written..].fill(0);
                break;
            }

            let run = self.runs[self.run_idx];
            let available = (run.length as usize).saturating_sub(self.run_pos);
            if available == 0 {
                self.run_idx += 1;
                self.run_pos = 0;
                continue;
            }

            let take = available.min(row.len() - written);
            row[written..written + take].fill(run.value);
            written += take;
            self.run_pos += take;
            if self.run_pos >= run.length as usize {
                self.run_idx += 1;
                self.run_pos = 0;
            }
        }

        let consumed = start_x.saturating_add(row.len()).min(width);
        self.skip_pixels(width.saturating_sub(consumed));
    }
}

#[inline]
pub(crate) fn nonzero_bounds_from_rle_runs(
    runs: &[crate::rle::RleRun],
    width: usize,
    height: usize,
) -> RleNonzeroBounds {
    if width == 0 || height == 0 || runs.is_empty() {
        return None;
    }

    let total_pixels = width.saturating_mul(height);
    let mut pos = 0usize;
    let mut min_x = width;
    let mut min_y = height;
    let mut max_x = 0usize;
    let mut max_y = 0usize;
    let mut any_non_zero = false;

    for run in runs {
        if pos >= total_pixels {
            break;
        }

        let run_len = (run.length as usize).min(total_pixels - pos);
        if run_len == 0 {
            continue;
        }

        if run.value != 0 {
            any_non_zero = true;
            let mut cur = pos;
            let end = pos + run_len;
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

        pos += run_len;
    }

    any_non_zero.then_some((min_x, max_x, min_y, max_y))
}

#[inline]
fn merge_nonzero_bounds(current: &mut RleNonzeroBounds, next: RleNonzeroBounds) {
    let Some((min_x, max_x, min_y, max_y)) = next else {
        return;
    };

    if let Some((cur_min_x, cur_max_x, cur_min_y, cur_max_y)) = current.as_mut() {
        *cur_min_x = (*cur_min_x).min(min_x);
        *cur_max_x = (*cur_max_x).max(max_x);
        *cur_min_y = (*cur_min_y).min(min_y);
        *cur_max_y = (*cur_max_y).max(max_y);
    } else {
        *current = Some((min_x, max_x, min_y, max_y));
    }
}

#[inline]
fn bounded_z_blur_sum_fits(weight_sum: Option<u32>) -> bool {
    // Every byte is at most 255. With nonnegative weights, each product and
    // partial sum is bounded by 255 * sum(weights). Include the rounding bias
    // from that same contributing-source sum, not absent neighbors or ROI hits.
    weight_sum
        .and_then(|weight_sum| {
            weight_sum
                .checked_mul(255)
                .and_then(|sum| sum.checked_add(weight_sum / 2))
        })
        .is_some()
}

#[inline(always)]
fn accumulate_z_blur<S: pulp::Simd, const UNIT_WEIGHT: bool, const BOUNDED_WEIGHT: bool>(
    simd: S,
    accum: S::u32s,
    values: S::u32s,
    weight: u32,
) -> S::u32s {
    if UNIT_WEIGHT {
        simd.add_u32s(accum, values)
    } else if BOUNDED_WEIGHT {
        simd.add_u32s(accum, simd.mul_u32s(values, simd.splat_u32s(weight)))
    } else {
        sat_add_u32(simd, accum, sat_mul_u32(simd, values, simd.splat_u32s(weight)))
    }
}

#[inline(always)]
fn normalize_z_blur<S: pulp::Simd, const BOUNDED_WEIGHT: bool>(
    simd: S,
    accum: S::u32s,
    divider: U32Divider,
) -> S::u32s {
    let bias = divider.denominator / 2;
    #[cfg(debug_assertions)]
    if !BOUNDED_WEIGHT {
        // Native SIMD addition wraps. Preserve the old scalar debug panic for
        // unbounded saturation without a redundant release-build lane prescan.
        for &sum in pulp::bytemuck::cast_slice::<S::u32s, u32>(std::slice::from_ref(&accum)) {
            let _ = sum + bias;
        }
    }
    let rounded = simd.add_u32s(accum, simd.splat_u32s(bias));
    // Replace lane-by-lane integer division with an exact multiply-high quotient
    // and remainder correction, then clamp all lanes before byte emission.
    simd.min_u32s(divider.divide_simd(simd, rounded), simd.splat_u32s(255))
}

#[inline(always)]
fn blur_z_rle_row<S: pulp::Simd, const UNIT_WEIGHT: bool, const BOUNDED_WEIGHT: bool>(
    simd: S,
    sources: &[(u32, &[crate::rle::RleRun], RleNonzeroBounds)],
    source_rows: &[Vec<u8>],
    divider: U32Divider,
    out_row: &mut [u8],
) {
    let lanes = u32_lanes::<S>();
    let vector_end = out_row.len() - out_row.len() % lanes;
    for x in (0..vector_end).step_by(lanes) {
        let mut accum = simd.splat_u32s(0);
        for ((weight, _, _), row) in sources.iter().zip(source_rows.iter()) {
            let values = load_u8_as_u32(simd, &row[x..x + lanes]);
            accum = accumulate_z_blur::<S, UNIT_WEIGHT, BOUNDED_WEIGHT>(simd, accum, values, *weight);
        }
        let values = normalize_z_blur::<S, BOUNDED_WEIGHT>(simd, accum, divider);
        let values = pulp::bytemuck::cast_slice::<S::u32s, u32>(std::slice::from_ref(&values));
        for (dst, &value) in out_row[x..x + lanes].iter_mut().zip(values) {
            *dst = value as u8;
        }
    }
    for x in vector_end..out_row.len() {
        let mut accum = 0u32;
        for ((weight, _, _), row) in sources.iter().zip(source_rows.iter()) {
            let value = row[x] as u32;
            if UNIT_WEIGHT {
                accum += value;
            } else if BOUNDED_WEIGHT {
                accum += value * *weight;
            } else {
                accum = accum.saturating_add(value.saturating_mul(*weight));
            }
        }
        out_row[x] = divider.divide(accum + divider.denominator / 2).min(255) as u8;
    }
}

struct RleZBlur<'a> {
    center: &'a PerturbRleModelLayer,
    history: &'a [Arc<PerturbRleModelLayer>],
    future: &'a [Arc<PerturbRleModelLayer>],
    radius: usize,
    weights: &'a [u32],
    width: usize,
    height: usize,
}

impl pulp::WithSimd for RleZBlur<'_> {
    type Output = Vec<crate::rle::RleRun>;

    #[inline(always)]
    fn with_simd<S: pulp::Simd>(self, simd: S) -> Self::Output {
        apply_z_weighted_blur_to_rle_layer_with_simd(
            simd,
            self.center,
            self.history,
            self.future,
            self.radius,
            self.weights,
            self.width,
            self.height,
        )
    }
}

fn apply_z_weighted_blur_to_rle_layer(
    center: &PerturbRleModelLayer,
    history: &[Arc<PerturbRleModelLayer>],
    future: &[Arc<PerturbRleModelLayer>],
    radius: usize,
    weights: &[u32],
    width: usize,
    height: usize,
) -> Vec<crate::rle::RleRun> {
    Backend::detected().dispatch(RleZBlur {
        center,
        history,
        future,
        radius,
        weights,
        width,
        height,
    })
}

#[inline(always)]
fn apply_z_weighted_blur_to_rle_layer_with_simd<S: pulp::Simd>(
    simd: S,
    center: &PerturbRleModelLayer,
    history: &[Arc<PerturbRleModelLayer>],
    future: &[Arc<PerturbRleModelLayer>],
    radius: usize,
    weights: &[u32],
    width: usize,
    height: usize,
) -> Vec<crate::rle::RleRun> {
    use crate::rle::{emit_row, emit_zero_rows, RleAccum};

    if radius == 0 || width == 0 || height == 0 {
        return center.runs.clone();
    }

    let mut sources: Vec<(u32, &[crate::rle::RleRun], RleNonzeroBounds)> =
        Vec::with_capacity(radius.saturating_mul(2).saturating_add(1));
    sources.push((weights[0], center.runs.as_slice(), center.bounds));

    for dist in 1..=radius {
        let weight = weights[dist];
        if let Some(prior) = history.iter().rev().nth(dist - 1) {
            sources.push((weight, prior.runs.as_slice(), prior.bounds));
        }
        if let Some(next_layer) = future.get(dist - 1) {
            sources.push((weight, next_layer.runs.as_slice(), next_layer.bounds));
        }
    }

    if sources.len() <= 1 {
        return center.runs.clone();
    }

    let mut roi: RleNonzeroBounds = None;
    for (_, _, bounds) in &sources {
        merge_nonzero_bounds(&mut roi, *bounds);
    }

    let Some((roi_min_x, roi_max_x, roi_min_y, roi_max_y)) = roi else {
        let mut out = RleAccum::new();
        emit_zero_rows(&mut out, height, width);
        return out.finish();
    };

    let roi_w = roi_max_x - roi_min_x + 1;
    let left_zeros = roi_min_x;
    let right_zeros = width - 1 - roi_max_x;

    let weight_sum = sources
        .iter()
        .try_fold(0u32, |sum, (weight, _, _)| sum.checked_add(*weight));
    let bounded_weights = bounded_z_blur_sum_fits(weight_sum);
    // Preserve the general path's existing denominator-overflow behavior.
    let denom = weight_sum
        .unwrap_or_else(|| sources.iter().map(|(weight, _, _)| *weight).sum::<u32>())
        .max(1);
    // Present-source weights define one constant denominator for the whole layer,
    // including cropped rows and missing neighbors. Reuse its divider on every row.
    let divider = U32Divider::new(denom);
    let unit_weights = bounded_weights && sources.iter().all(|(weight, _, _)| *weight == 1);
    let mut decoders: Vec<RleRowDecoder<'_>> = sources
        .iter()
        .map(|(_, runs, _)| RleRowDecoder::new(runs))
        .collect();
    for decoder in &mut decoders {
        decoder.skip_pixels(roi_min_y.saturating_mul(width));
    }

    let mut source_rows = vec![vec![0u8; roi_w]; sources.len()];
    let mut out_row = vec![0u8; roi_w];
    let mut out = RleAccum::new();

    emit_zero_rows(&mut out, roi_min_y, width);

    for _y in roi_min_y..=roi_max_y {
        for (decoder, row) in decoders.iter_mut().zip(source_rows.iter_mut()) {
            decoder.decode_next_row_span(width, roi_min_x, row);
        }

        if unit_weights {
            blur_z_rle_row::<S, true, true>(simd, &sources, &source_rows, divider, &mut out_row);
        } else if bounded_weights {
            blur_z_rle_row::<S, false, true>(simd, &sources, &source_rows, divider, &mut out_row);
        } else {
            blur_z_rle_row::<S, false, false>(simd, &sources, &source_rows, divider, &mut out_row);
        }

        if out_row.iter().all(|&value| value == 0) {
            emit_zero_rows(&mut out, 1, width);
        } else {
            if left_zeros > 0 {
                out.push_run(left_zeros as u32, 0);
            }
            emit_row(&mut out, &out_row);
            if right_zeros > 0 {
                out.push_run(right_zeros as u32, 0);
            }
        }
    }

    emit_zero_rows(&mut out, height - 1 - roi_max_y, width);

    out.finish()
}

fn finalize_perturb_rle_post_layer(
    task: PerturbRlePostReadyTask,
    z_blur_radius: usize,
    z_blur_weights: &[u32],
    tail_cure_lut: Option<&[u8; 256]>,
    dither_palette: Option<&crate::dither::DitherPaletteV3>,
    width: usize,
    height: usize,
    post: &PostStageCounters,
) -> PerturbRlePostOutput {
    // #386 fix (Arc window): neighbors are shared Arc slices; no per-task deep copy.
    let z_blur_start = std::time::Instant::now();
    let mut final_runs = apply_z_weighted_blur_to_rle_layer(
        &task.model,
        &task.history,
        &task.future,
        z_blur_radius,
        z_blur_weights,
        width,
        height,
    );
    post.post_blur_ns.fetch_add(
        z_blur_start.elapsed().as_nanos().min(u64::MAX as u128) as u64,
        Ordering::Relaxed,
    );

    if let Some(palette) = dither_palette {
        let lut_start = std::time::Instant::now();
        final_runs =
            crate::dither::dither_rle_layer_with_lut_and_gamma(&final_runs, palette, width, height);
        add_elapsed(&post.dither_ns, lut_start);
    } else if let Some(lut) = tail_cure_lut {
        let lut_start = std::time::Instant::now();
        final_runs = remap_gray_rle_with_lut(&final_runs, lut);
        add_elapsed(&post.tail_remap_ns, lut_start);
    }

    if let Some(ref support_runs) = task.support_runs {
        let support_merge_start = std::time::Instant::now();
        final_runs = merge_rle_max(final_runs, support_runs);
        post.support_merge_ns.fetch_add(
            support_merge_start
                .elapsed()
                .as_nanos()
                .min(u64::MAX as u128) as u64,
            Ordering::Relaxed,
        );
    }

    PerturbRlePostOutput {
        layer_idx: task.layer_idx,
        runs: Some(final_runs),
        encoded_bytes: None,
    }
}

fn finalize_perturb_rle_post_batch(
    tasks: &mut [Option<PerturbRlePostReadyTask>; crate::dither::LAYER_DITHER_BATCH],
    count: usize,
    z_blur_radius: usize,
    z_blur_weights: &[u32],
    tail_cure_lut: Option<&[u8; 256]>,
    dither_palette: Option<&crate::dither::DitherPaletteV3>,
    dither_backend: Backend,
    width: usize,
    height: usize,
    post: &PostStageCounters,
) -> [Option<PerturbRlePostOutput>; crate::dither::LAYER_DITHER_BATCH] {
    let mut runs = std::array::from_fn(|_| Vec::new());
    let mut supports: [Option<Vec<crate::rle::RleRun>>; crate::dither::LAYER_DITHER_BATCH] = std::array::from_fn(|_| None);
    let mut indices = [0; crate::dither::LAYER_DITHER_BATCH];
    for lane in 0..count {
        let task = tasks[lane].take().expect("charged post task should exist");
        let z_blur_start = std::time::Instant::now();
        runs[lane] = apply_z_weighted_blur_to_rle_layer(
            &task.model, &task.history, &task.future, z_blur_radius, z_blur_weights, width, height,
        );
        add_elapsed(&post.post_blur_ns, z_blur_start);
        indices[lane] = task.layer_idx;
        supports[lane] = task.support_runs;
        // Release Arc windows now; every retained output keeps its layer permit
        // until that layer's turn at the existing post-finalize/encode boundary.
    }

    if let Some(palette) = dither_palette {
        let lut_start = std::time::Instant::now();
        let layers = std::array::from_fn::<_, { crate::dither::LAYER_DITHER_BATCH }, _>(|lane| crate::dither::DitherLayer {
            runs: &runs[lane], width, height,
        });
        runs = crate::dither::dither_rle_layers(&layers[..count], palette, dither_backend);
        add_elapsed(&post.dither_ns, lut_start);
    } else if let Some(lut) = tail_cure_lut {
        for layer_runs in &mut runs[..count] {
            let lut_start = std::time::Instant::now();
            *layer_runs = remap_gray_rle_with_lut(layer_runs, lut);
            add_elapsed(&post.tail_remap_ns, lut_start);
        }
    }

    std::array::from_fn(|lane| {
        if lane >= count { return None; }
        let mut final_runs = std::mem::take(&mut runs[lane]);
        if let Some(support_runs) = supports[lane].take() {
            let support_merge_start = std::time::Instant::now();
            final_runs = merge_rle_max(final_runs, &support_runs);
            add_elapsed(&post.support_merge_ns, support_merge_start);
        }
        Some(PerturbRlePostOutput { layer_idx: indices[lane], runs: Some(final_runs), encoded_bytes: None })
    })
}

struct SupportMaskContext {
    support_job: SliceJobV3,
    triangles: Vec<crate::geometry::Triangle>,
    layer_index: crate::index::LayerIndex,
    model_triangle_count: usize,
    halo_precalc: Option<crate::raster::SupportHaloPrecalc>,
    support_candidates: Vec<usize>,
}

struct SupportMaskLayer {
    mask: BoundedBinaryMask,
    bounds: (usize, usize, usize, usize),
}

impl SupportMaskContext {
    fn from_triangles(job: &SliceJobV3, triangles: &[Triangle]) -> Option<Self> {
        let total_triangles = triangles.len();
        let Some(model_triangle_count) =
            job.support_split_triangle_bounds(total_triangles, true)
        else {
            eprintln!(
                "[SupportAA] full-mask support context disabled: aa_on_supports={} halo={} model_triangles={} total_triangles={}",
                job.aa_on_supports,
                job.support_halo_active(),
                job.model_triangle_count,
                total_triangles
            );
            return None;
        };

        eprintln!(
            "[SupportAA] full-mask support context enabled: model_triangles={} support_triangles={} total_triangles={} mode={} level={}",
            model_triangle_count,
            total_triangles.saturating_sub(model_triangle_count),
            total_triangles,
            job.anti_aliasing_mode,
            job.anti_aliasing_level,
        );

        let mut support_job = job.clone();
        support_job.anti_aliasing_level = "Off".to_string();
        support_job.anti_aliasing_mode = "Coverage".to_string();
        support_job.blur_brush_radius_px = 0;
        support_job.minimum_aa_alpha_percent = 100.0;
        support_job.aa_on_supports = true;
        support_job.model_triangle_count = 0;
        support_job.all_triangles_are_supports = false;
        support_job.support_halo_enabled = false;
        support_job.support_halo_radius_px = 0;

        let mut triangles = triangles.to_vec();
        project_triangles_inplace(&mut triangles, &support_job);
        let layer_index = build_layer_index(
            &triangles,
            support_job.total_layers,
            support_job.layer_height_mm,
            layer_index_sampling_span(&support_job),
        );

        Some(Self {
            support_job,
            triangles,
            layer_index,
            model_triangle_count,
            halo_precalc: crate::raster::SupportHaloPrecalc::from_job(job, None),
            support_candidates: Vec::new(),
        })
    }

    fn rasterize_support_mask(&mut self, layer: u32) -> Option<SupportMaskLayer> {
        self.support_candidates.clear();
        for &candidate in self.layer_index.candidates_for_layer(layer) {
            if candidate >= self.model_triangle_count {
                self.support_candidates.push(candidate);
            }
        }

        if self.support_candidates.is_empty() {
            return None;
        }

        let (mut mask, stats) = rasterize_layer_with_stats(
            &self.support_job,
            &self.triangles,
            &self.support_candidates,
            layer,
            false,
        );
        if stats.total_solid_pixels == 0 {
            crate::pipeline::return_mask_to_pool(mask);
            return None;
        }

        let width = self.support_job.effective_render_width_px() as usize;
        let height = self.support_job.source_height_px as usize;
        let (rx, ry) = if let Some(ref precalc) = self.halo_precalc {
            crate::raster::apply_euclidean_radial_halo_dense_with_precalc(
                &mut mask,
                width,
                height,
                precalc,
            );
            (precalc.max_rx_px, precalc.max_ry_px)
        } else {
            (0, 0)
        };

        let min_x = (stats.min_x.max(0) as usize).saturating_sub(rx);
        let max_x = ((stats.max_x.max(stats.min_x).max(0) as usize) + rx)
            .min(width.saturating_sub(1));
        let min_y = (stats.min_y.max(0) as usize).saturating_sub(ry);
        let max_y = ((stats.max_y.max(stats.min_y).max(0) as usize) + ry)
            .min(height.saturating_sub(1));
        let bounds = (min_x, max_x, min_y, max_y);
        let row_width = max_x - min_x + 1;
        let row_count = max_y - min_y + 1;
        let mut compact = Vec::with_capacity(row_width.saturating_mul(row_count));
        for y in min_y..=max_y {
            let row_start = y * width + min_x;
            compact.extend_from_slice(&mask[row_start..row_start + row_width]);
        }
        crate::pipeline::return_mask_to_pool(mask);

        Some(SupportMaskLayer {
            mask: BoundedBinaryMask::from_rows(bounds, compact),
            bounds,
        })
    }
}

#[inline]
fn bounds_row_width(bounds: (usize, usize, usize, usize)) -> usize {
    bounds.1 - bounds.0 + 1
}

#[inline]
fn merge_support_mask_inplace_local(
    dst: &mut [u8],
    dst_bounds: (usize, usize, usize, usize),
    support: &SupportMaskLayer,
) {
    let (dst_min_x, dst_max_x, dst_min_y, dst_max_y) = dst_bounds;
    let (min_x, max_x, min_y, max_y) = support.bounds;
    if min_x > max_x || min_y > max_y {
        return;
    }
    let overlap_min_x = min_x.max(dst_min_x);
    let overlap_max_x = max_x.min(dst_max_x);
    let overlap_min_y = min_y.max(dst_min_y);
    let overlap_max_y = max_y.min(dst_max_y);
    if overlap_min_x > overlap_max_x || overlap_min_y > overlap_max_y {
        return;
    }

    let dst_row_width = bounds_row_width(dst_bounds);
    let support_view = support.mask.as_view();
    for y in overlap_min_y..=overlap_max_y {
        let Some((support_row, start_x)) = support_view.row_span(y, overlap_min_x, overlap_max_x)
        else {
            continue;
        };
        let dst_row_start = (y - dst_min_y) * dst_row_width + (start_x - dst_min_x);
        for (dst_px, &src_px) in dst[dst_row_start..dst_row_start + support_row.len()]
            .iter_mut()
            .zip(support_row.iter())
        {
            if src_px > *dst_px {
                *dst_px = src_px;
            }
        }
    }
}

#[inline]
fn translate_bounds_to_local(
    bounds: TopologyBounds,
    container_bounds: (usize, usize, usize, usize),
) -> TopologyBounds {
    let Some((min_x, max_x, min_y, max_y)) = bounds else {
        return None;
    };
    Some((
        min_x.saturating_sub(container_bounds.0),
        max_x.saturating_sub(container_bounds.0),
        min_y.saturating_sub(container_bounds.2),
        max_y.saturating_sub(container_bounds.2),
    ))
}

#[inline]
fn expand_bounded_gray_mask_to_bounds(
    mask: BoundedGrayMask,
    bounds: (usize, usize, usize, usize),
) -> Vec<u8> {
    let row_width = bounds_row_width(bounds);
    let row_count = bounds.3 - bounds.2 + 1;
    let mut out = vec![0u8; row_width.saturating_mul(row_count)];
    let view: BoundedGrayMaskRef<'_> = mask.as_view();
    if view.bounds().is_none() {
        return out;
    }

    for y in bounds.2..=bounds.3 {
        let Some((src_row, start_x)) = view.row_span(y, bounds.0, bounds.1) else {
            continue;
        };
        let dst_row_start = (y - bounds.2) * row_width + (start_x - bounds.0);
        out[dst_row_start..dst_row_start + src_row.len()].copy_from_slice(src_row);
    }
    out
}

#[inline]
fn merge_bounds(
    a: Option<(usize, usize, usize, usize)>,
    b: Option<(usize, usize, usize, usize)>,
) -> Option<(usize, usize, usize, usize)> {
    match (a, b) {
        (None, None) => None,
        (Some(v), None) | (None, Some(v)) => Some(v),
        (Some((aminx, amaxx, aminy, amaxy)), Some((bminx, bmaxx, bminy, bmaxy))) => Some((
            aminx.min(bminx),
            amaxx.max(bmaxx),
            aminy.min(bminy),
            amaxy.max(bmaxy),
        )),
    }
}

#[inline]
fn expand_bounds(
    bounds: Option<(usize, usize, usize, usize)>,
    pad: usize,
    width: usize,
    height: usize,
) -> Option<(usize, usize, usize, usize)> {
    let (min_x, max_x, min_y, max_y) = bounds?;
    if width == 0 || height == 0 {
        return None;
    }
    Some((
        min_x.saturating_sub(pad),
        (max_x + pad).min(width - 1),
        min_y.saturating_sub(pad),
        (max_y + pad).min(height - 1),
    ))
}

#[inline]
#[allow(dead_code)]
fn apply_topology_gated_post_blur_floors(
    mask: &mut [u8],
    topology: BoundedBinaryMaskRef<'_>,
    active_bounds: TopologyBounds,
    width: usize,
    min_aa_alpha_u8: u8,
    z_blend_min_alpha_u8: u8,
) {
    let Some((min_x, max_x, min_y, max_y)) = active_bounds else {
        return;
    };
    const TOPO_THRESHOLD: u8 = 127;

    for y in min_y..=max_y {
        let row = y * width;
        for x in min_x..=max_x {
            let idx = row + x;
            let px = &mut mask[idx];
            if *px == 0 {
                continue;
            }
            if topology.is_set(x, y, TOPO_THRESHOLD) {
                if *px < min_aa_alpha_u8 {
                    *px = min_aa_alpha_u8;
                }
            } else if *px < z_blend_min_alpha_u8 {
                *px = 0;
            }
        }
    }
}

#[inline]
fn env_override_usize(name: &str) -> Option<usize> {
    std::env::var(name)
        .ok()
        .and_then(|v| v.parse::<usize>().ok())
        .filter(|v| *v >= 1)
}

#[inline]
fn env_override_f64(name: &str) -> Option<f64> {
    std::env::var(name)
        .ok()
        .and_then(|v| v.parse::<f64>().ok())
        .filter(|v| v.is_finite() && *v > 0.0)
}

#[inline]
fn effective_xy_blur_radius(radius: usize) -> usize {
    if radius == 0 {
        return 0;
    }

    // The UI value is a kernel radius in pixels; use it as-is.
    radius.clamp(1, 64)
}

#[inline]
fn effective_perturb_3daa_rle_xy_blur_radius(radius: usize) -> usize {
    if radius == 0 {
        return 0;
    }

    // Aaron's 3DAA branch clamps spatial blur radii to 1..=6.  Keep that
    // behavior for the low-memory perturbation RLE path so an 8px UI value
    // does not become a much wider radius-8 box blur.
    radius.clamp(1, 6)
}

#[inline]
fn effective_perturb_3daa_rle_z_blur_radius(radius: usize) -> usize {
    // Match Aaron's Z-blur guard: user values above 6 are accepted by the UI,
    // but the 3DAA post kernel itself stays bounded to avoid excessive smear
    // and to keep the row-streamed RLE window small.
    radius.min(6)
}

#[inline]
fn choose_3daa_post_threads(width: usize, height: usize, total_layers: u32) -> usize {
    let hw = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1);

    if let Some(override_threads) = env_override_usize("DF_3DAA_POST_THREADS") {
        return override_threads.clamp(1, hw);
    }

    let layer_pixels = (width as u64).saturating_mul(height as u64);
    let total_pixels = layer_pixels.saturating_mul(total_layers as u64);

    let auto = if hw <= 4 || total_pixels < 300_000_000 {
        1
    } else if layer_pixels >= 8_000_000 || total_pixels >= 3_000_000_000 {
        // Very large layers are memory-bandwidth heavy and benefit most from
        // saturating host parallelism for topology/sweep work and backward EDT.
        // Worker count for post-processing is independently
        // bounded by the memory-aware formula in choose_3daa_post_buffer_depth.
        hw
    } else if total_pixels < 1_000_000_000 {
        (hw / 3).max(1)
    } else if total_pixels < 3_000_000_000 {
        (hw / 2).max(1)
    } else {
        (hw * 3 / 4).max(1)
    };

    auto.clamp(1, hw)
}

#[inline]
fn choose_3daa_post_buffer_depth(
    width: usize,
    height: usize,
    total_layers: u32,
    post_threads: usize,
) -> usize {
    if let Some(override_depth) = env_override_usize("DF_3DAA_POST_BUFFER_DEPTH") {
        return override_depth.min(8);
    }

    let hw = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1);
    let layer_pixels = (width as u64).saturating_mul(height as u64);
    let total_pixels = layer_pixels.saturating_mul(total_layers as u64);

    // Require at least 6 hardware threads and enough layers for the pipeline
    // to matter.  The single-threaded fallback is used otherwise.
    if total_layers < 96 || post_threads <= 1 || hw < 6 {
        return 0;
    }

    // For very large per-layer sizes (>=6M px, e.g. 12K printers) backward EDT
    // is now executed inside post-workers (not the main thread), so both EDTs
    // run off the main thread.  EDT Phase 2 is also tile-parallel within a
    // single layer (see z_blend.rs::phase2_column).
    //
    // Since Phase 1.2 made post work ROI-local + lazy, each worker now
    // resides in ~30–80 MB in typical 12K jobs (down from ~880 MB worst-case),
    // but 12K profiles showed that raising 16-core hosts from 4 → 6 workers
    // regressed wall time and increased bandwidth pressure (higher backward/fwd
    // CPU per layer, higher blur CPU, and much larger pending/raster memory).
    // Keep the huge-layer default conservative here; the env override remains
    // available for targeted experiments.
    //
    // Default for layer_pixels ≥ 6 M:
    //   hw ≥ 16 → 4 workers
    //   hw ≥ 12 → 4 workers
    //   hw ≥ 6  → 2 workers
    //   else    → 1 worker
    // Override with `DF_3DAA_POST_BUFFER_DEPTH`.
    if layer_pixels >= 6_000_000 {
        if hw >= 6 && total_layers >= 96 {
            if hw >= 16 {
                return 4;
            }
            if hw >= 12 {
                return 4;
            }
            return 2;
        }
        return 0;
    }

    if total_pixels >= 3_000_000_000 {
        4
    } else {
        2
    }
}

type TopologyBounds = Option<(usize, usize, usize, usize)>;

struct PendingLayer {
    layer_index: u32,
    mask: BoundedGrayMask,
    mask_bounds: TopologyBounds,
    topology: BoundedBinaryMask,
    topology_bounds: TopologyBounds,
    topology_non_empty: bool,
    model_non_empty: bool,
    backward_applied: bool,
    backward_seed_bounds: TopologyBounds,
    support_mask: Option<SupportMaskLayer>,
    apply_model_aa: bool,
}

struct PostWorkerTask {
    seq: u64,
    layer: PendingLayer,
    /// Oldest-to-newest topology window for this layer's *backward* EDT.
    /// Collected from `pending_layers` at push time so the main thread is free
    /// to move on while post-workers process the EDT in parallel.
    backward_prior_topologies: Vec<BoundedBinaryMask>,
    /// Most-recently-emitted topologies (newest-first), used only for cross-blend.
    prior_topologies: Vec<BoundedBinaryMask>,
    future_topologies: Vec<BoundedBinaryMask>,
    future_bounds: Vec<TopologyBounds>,
    futures_have_topology: bool,
    zaa_config: zaa::ZaaKernelConfig,
}

/// The post-stage timers that travel together through the 3DAA pump.
///
/// Every field is a sum of the wall time spent inside that stage, accumulated
/// across the post workers.  With more workers than cores those sums overcount
/// against process CPU time — a descheduled worker is still inside the stage —
/// so read them against `daa_post_threads`, not as CPU.
#[derive(Debug, Default)]
struct PostStageCounters {
    post_blur_ns: AtomicU64,
    dither_ns: AtomicU64,
    tail_remap_ns: AtomicU64,
    support_merge_ns: AtomicU64,
}

struct PostProcessedLayer {
    seq: u64,
    layer: PendingLayer,
    mask: BoundedGrayMask,
    active_bounds: TopologyBounds,
    z_blend_backward_ns: u64,
    z_blend_forward_ns: u64,
    cross_blend_ns: u64,
    cross_blend_touched_pixels: u64,
    cross_blend_contributing_layers: u64,
    post_blur_ns: u64,
    dither_ns: u64,
    tail_remap_ns: u64,
    support_merge_ns: u64,
}

#[derive(Clone)]
struct ZBlurHistoryLayer {
    mask: BoundedGrayMask,
}

#[derive(Default)]
struct ZBlurQueueState {
    radius: usize,
    pending: VecDeque<PostProcessedLayer>,
    history: VecDeque<ZBlurHistoryLayer>,
}

impl ZBlurQueueState {
    fn new(radius: usize) -> Self {
        Self {
            radius,
            pending: VecDeque::with_capacity(radius.saturating_mul(2).saturating_add(2)),
            history: VecDeque::with_capacity(radius.saturating_add(1)),
        }
    }
}

fn weighted_z_blur_weights(radius: usize, gaussian: bool, sigma: f64) -> Vec<u32> {
    if radius == 0 {
        return vec![1024];
    }

    if !gaussian {
        return vec![1; radius + 1];
    }

    let sigma = sigma.max(0.05);
    // Reduce center dominance so neighboring layers contribute more at low
    // depths (where users noticed blur looked too subtle).
    // Optional override:
    //   DF_3DAA_Z_BLUR_CENTER_WEIGHT_SCALE=<float>
    let center_weight_scale = env_override_f64("DF_3DAA_Z_BLUR_CENTER_WEIGHT_SCALE")
        .unwrap_or(0.8)
        .clamp(0.1, 2.0);
    let mut weights = Vec::with_capacity(radius + 1);
    for d in 0..=radius {
        let dist = d as f64;
        let exponent = -((dist * dist) / (2.0 * sigma * sigma));
        let mut scaled = (exponent.exp() * 1024.0).round() as i64;
        if d == 0 {
            scaled = ((scaled as f64) * center_weight_scale).round() as i64;
        }
        weights.push(scaled.max(1) as u32);
    }
    weights
}

#[inline]
fn perturb_3daa_rle_z_blur_weights(radius: usize, gaussian: bool, sigma: f64) -> Vec<u32> {
    if !gaussian {
        return vec![1; radius + 1];
    }

    // Aaron's branch defaults sigma_z to 0.5.  The generic Dragonfruit Z-blur
    // weights intentionally broaden the kernel and weaken the center sample,
    // which made perturbation 3DAA look far blurrier than Aaron's reference.
    let sigma = sigma.max(0.01);
    let mut weights = Vec::with_capacity(radius + 1);
    for d in 0..=radius {
        let dist = d as f64;
        let exponent = -((dist * dist) / (2.0 * sigma * sigma));
        weights.push((exponent.exp() * 1024.0).round().max(1.0) as u32);
    }
    weights
}

#[inline]
fn blit_gray_mask_into_local(
    dst: &mut [u8],
    dst_bounds: (usize, usize, usize, usize),
    src: BoundedGrayMaskRef<'_>,
) {
    let Some((src_min_x, src_max_x, src_min_y, src_max_y)) = src.bounds() else {
        return;
    };
    let overlap_min_x = src_min_x.max(dst_bounds.0);
    let overlap_max_x = src_max_x.min(dst_bounds.1);
    let overlap_min_y = src_min_y.max(dst_bounds.2);
    let overlap_max_y = src_max_y.min(dst_bounds.3);
    if overlap_min_x > overlap_max_x || overlap_min_y > overlap_max_y {
        return;
    }

    let dst_row_width = bounds_row_width(dst_bounds);
    for y in overlap_min_y..=overlap_max_y {
        let Some((src_row, start_x)) = src.row_span(y, overlap_min_x, overlap_max_x) else {
            continue;
        };
        let dst_row_start = (y - dst_bounds.2) * dst_row_width + (start_x - dst_bounds.0);
        dst[dst_row_start..dst_row_start + src_row.len()].copy_from_slice(src_row);
    }
}

#[inline(always)]
fn accumulate_z_dense_span<S: pulp::Simd, const UNIT_WEIGHT: bool, const BOUNDED_WEIGHT: bool>(
    simd: S,
    accum: &mut [u32],
    coverage: &mut [u8],
    row: &[u8],
    weight: u32,
) {
    let lanes = u32_lanes::<S>();
    let (vectors, tail) = S::as_mut_simd_u32s(accum);
    let vector_end = vectors.len() * lanes;
    for (sum, pixels) in vectors.iter_mut().zip(row.chunks_exact(lanes)) {
        let values = load_u8_as_u32(simd, pixels);
        *sum = accumulate_z_blur::<S, UNIT_WEIGHT, BOUNDED_WEIGHT>(simd, *sum, values, weight);
    }
    for (sum, &value) in tail.iter_mut().zip(&row[vector_end..]) {
        let value = value as u32;
        if UNIT_WEIGHT {
            *sum += value;
        } else if BOUNDED_WEIGHT {
            *sum += value * weight;
        } else {
            *sum = sum.saturating_add(value.saturating_mul(weight));
        }
    }
    for (hit, &value) in coverage.iter_mut().zip(row) {
        *hit |= value;
    }
}

#[inline(always)]
fn finalize_z_dense_row<S: pulp::Simd, const BOUNDED_WEIGHT: bool>(
    simd: S,
    accum: &[u32],
    coverage: &[u8],
    divider: U32Divider,
    out_row: &mut [u8],
) {
    let lanes = u32_lanes::<S>();
    let (vectors, tail) = S::as_simd_u32s(accum);
    let vector_end = vectors.len() * lanes;
    for (i, &sum) in vectors.iter().enumerate() {
        let x = i * lanes;
        let values = normalize_z_blur::<S, BOUNDED_WEIGHT>(simd, sum, divider);
        let hits = load_u8_as_u32(simd, &coverage[x..x + lanes]);
        let previous = load_u8_as_u32(simd, &out_row[x..x + lanes]);
        // Preserve uncovered pixels with a vector selection, rather than
        // extracting each sum, branching on coverage and reinserting a quotient.
        let values = simd.select_u32s(simd.equal_u32s(hits, simd.splat_u32s(0)), previous, values);
        let values = pulp::bytemuck::cast_slice::<S::u32s, u32>(std::slice::from_ref(&values));
        for (dst, &value) in out_row[x..x + lanes].iter_mut().zip(values) {
            *dst = value as u8;
        }
    }
    for ((dst, &sum), &hit) in out_row[vector_end..].iter_mut().zip(tail).zip(&coverage[vector_end..]) {
        if hit != 0 {
            *dst = divider.divide(sum + divider.denominator / 2).min(255) as u8;
        }
    }
}

struct DenseZBlur<'a> {
    center: &'a mut PostProcessedLayer,
    history: &'a VecDeque<ZBlurHistoryLayer>,
    future: &'a VecDeque<PostProcessedLayer>,
    radius: usize,
    weights: &'a [u32],
}

impl pulp::WithSimd for DenseZBlur<'_> {
    type Output = ();

    #[inline(always)]
    fn with_simd<S: pulp::Simd>(self, simd: S) {
        apply_z_weighted_blur_to_processed_layer_with_simd(
            simd,
            self.center,
            self.history,
            self.future,
            self.radius,
            self.weights,
        );
    }
}

fn apply_z_weighted_blur_to_processed_layer(
    center: &mut PostProcessedLayer,
    history: &VecDeque<ZBlurHistoryLayer>,
    future: &VecDeque<PostProcessedLayer>,
    radius: usize,
    weights: &[u32],
) {
    Backend::detected().dispatch(DenseZBlur {
        center,
        history,
        future,
        radius,
        weights,
    });
}

#[inline(always)]
fn apply_z_weighted_blur_to_processed_layer_with_simd<S: pulp::Simd>(
    simd: S,
    center: &mut PostProcessedLayer,
    history: &VecDeque<ZBlurHistoryLayer>,
    future: &VecDeque<PostProcessedLayer>,
    radius: usize,
    weights: &[u32],
) {
    if radius == 0 {
        return;
    }

    let center_mask = std::mem::take(&mut center.mask);
    let center_mask_view = center_mask.as_view();
    let mut sources: Vec<(u32, BoundedGrayMaskRef<'_>)> =
        Vec::with_capacity(radius.saturating_mul(2).saturating_add(1));
    sources.push((weights[0], center_mask_view));

    for dist in 1..=radius {
        let w = weights[dist];
        if let Some(prior) = history.iter().rev().nth(dist - 1) {
            sources.push((w, prior.mask.as_view()));
        }
        if let Some(next) = future.get(dist - 1) {
            sources.push((w, next.mask.as_view()));
        }
    }

    if sources.len() <= 1 {
        center.mask = center_mask;
        return;
    }

    let mut blur_bounds: Option<(usize, usize, usize, usize)> = None;
    for (_, mask) in &sources {
        blur_bounds = merge_bounds(blur_bounds, mask.bounds());
    }
    let Some(blur_bounds) = blur_bounds else {
        center.mask = center_mask;
        return;
    };

    let final_bounds = merge_bounds(center.active_bounds, Some(blur_bounds)).unwrap_or(blur_bounds);
    let final_row_width = bounds_row_width(final_bounds);
    let final_row_count = final_bounds.3 - final_bounds.2 + 1;
    let mut out = vec![0u8; final_row_width.saturating_mul(final_row_count)];
    blit_gray_mask_into_local(&mut out, final_bounds, center_mask_view);

    let weight_sum = sources
        .iter()
        .try_fold(0u32, |sum, (weight, _)| sum.checked_add(*weight));
    let bounded_weights = bounded_z_blur_sum_fits(weight_sum);
    // Preserve the general path's existing denominator-overflow behavior.
    let denom = weight_sum
        .unwrap_or_else(|| sources.iter().map(|(weight, _)| *weight).sum::<u32>())
        .max(1);
    // Cropping changes coverage, not the present-source denominator. Construct
    // its exact divider once per layer and share it with vector and tail emission.
    let divider = U32Divider::new(denom);
    let unit_weights = bounded_weights && sources.iter().all(|(weight, _)| *weight == 1);
    // Source-major traversal matches the manual kernel: one crop per source
    // row, with bounded scratch reused across the complete operation.
    let blur_row_width = bounds_row_width(blur_bounds);
    let mut accum = vec![0u32; blur_row_width];
    let mut coverage = vec![0u8; blur_row_width];
    for y in blur_bounds.2..=blur_bounds.3 {
        accum.fill(0);
        coverage.fill(0);
        let mut row_min_x = usize::MAX;
        let mut row_max_x = 0usize;
        for (weight, mask) in &sources {
            let Some((row, start_x)) = mask.row_span(y, blur_bounds.0, blur_bounds.1) else {
                continue;
            };
            row_min_x = row_min_x.min(start_x);
            row_max_x = row_max_x.max(start_x + row.len() - 1);
            let start = start_x - blur_bounds.0;
            let end = start + row.len();
            if unit_weights {
                accumulate_z_dense_span::<S, true, true>(
                    simd, &mut accum[start..end], &mut coverage[start..end], row, *weight,
                );
            } else if bounded_weights {
                accumulate_z_dense_span::<S, false, true>(
                    simd, &mut accum[start..end], &mut coverage[start..end], row, *weight,
                );
            } else {
                accumulate_z_dense_span::<S, false, false>(
                    simd, &mut accum[start..end], &mut coverage[start..end], row, *weight,
                );
            }
        }
        if row_min_x > row_max_x {
            continue;
        }
        let start = row_min_x - blur_bounds.0;
        let end = row_max_x - blur_bounds.0 + 1;
        let out_start = (y - final_bounds.2) * final_row_width + row_min_x - final_bounds.0;
        let out_row = &mut out[out_start..out_start + end - start];
        if bounded_weights {
            finalize_z_dense_row::<S, true>(simd, &accum[start..end], &coverage[start..end], divider, out_row);
        } else {
            finalize_z_dense_row::<S, false>(simd, &accum[start..end], &coverage[start..end], divider, out_row);
        }
    }

    center.active_bounds = Some(final_bounds);
    center.mask = BoundedGrayMask::from_rows(final_bounds, out);
}

fn apply_tail_remap_and_support_merge(
    layer: &mut PostProcessedLayer,
    tail_lut: Option<&[u8; 256]>,
    dither_palette: Option<&crate::dither::DitherPaletteV3>,
) -> (u64, u64, u64) {
    let Some(bounds) = layer.active_bounds else {
        return (0, 0, 0);
    };

    let mut mask = expand_bounded_gray_mask_to_bounds(std::mem::take(&mut layer.mask), bounds);

    // Dither and remap are alternatives, and they cost wildly different amounts;
    // timing them as one number hid the dither entirely.
    let mut dither_ns = 0u64;
    let mut remap_ns = 0u64;
    if let Some(palette) = dither_palette {
        let start = std::time::Instant::now();
        let row_width = bounds.1 - bounds.0 + 1;
        let row_height = bounds.3 - bounds.2 + 1;
        crate::dither::dither_mask_in_bounds(&mut mask, row_width, row_height, palette);
        dither_ns = start.elapsed().as_nanos().min(u64::MAX as u128) as u64;
    } else if let Some(lut) = tail_lut {
        let start = std::time::Instant::now();
        for px in mask.iter_mut() {
            *px = lut[*px as usize];
        }
        remap_ns = start.elapsed().as_nanos().min(u64::MAX as u128) as u64;
    }

    let mut support_merge_ns = 0u64;
    if let Some(support_mask) = layer.layer.support_mask.as_ref() {
        let merge_start = std::time::Instant::now();
        merge_support_mask_inplace_local(&mut mask, bounds, support_mask);
        support_merge_ns = merge_start.elapsed().as_nanos().min(u64::MAX as u128) as u64;
    }

    layer.mask = BoundedGrayMask::from_rows(bounds, mask);
    (dither_ns, remap_ns, support_merge_ns)
}

#[allow(clippy::too_many_arguments)]
fn enqueue_post_processed_layer(
    done: PostProcessedLayer,
    z_blur_state: &mut Option<ZBlurQueueState>,
    z_blur_weights: &[u32],
    tail_lut: Option<&[u8; 256]>,
    dither_palette: Option<&crate::dither::DitherPaletteV3>,
    emitted_topologies: &mut VecDeque<BoundedBinaryMask>,
    keep_emitted_topologies: bool,
    look_back: usize,
    encode_tx: &std::sync::mpsc::SyncSender<EncodeTask>,
    z_blend_backward_ns: &AtomicU64,
    z_blend_forward_ns: &AtomicU64,
    cross_blend_ns: &AtomicU64,
    cross_blend_touched_pixels: &AtomicU64,
    cross_blend_contributing_layers: &AtomicU64,
    post: &PostStageCounters,
    forwarded_layers: &AtomicU64,
) -> Result<(), SlicerV3Error> {
    let mut done = done;

    let Some(state) = z_blur_state.as_mut() else {
        let (tail_dither_ns, tail_remap_ns, tail_support_merge_ns) =
            apply_tail_remap_and_support_merge(&mut done, tail_lut, dither_palette);
        done.dither_ns = done.dither_ns.saturating_add(tail_dither_ns);
        done.tail_remap_ns = done.tail_remap_ns.saturating_add(tail_remap_ns);
        done.support_merge_ns = done.support_merge_ns.saturating_add(tail_support_merge_ns);

        return forward_to_encode(
            done,
            emitted_topologies,
            keep_emitted_topologies,
            look_back,
            encode_tx,
            z_blend_backward_ns,
            z_blend_forward_ns,
            cross_blend_ns,
            cross_blend_touched_pixels,
            cross_blend_contributing_layers,
            post,
            forwarded_layers,
        );
    };

    state.pending.push_back(done);

    while state.pending.len() > state.radius {
        let mut next = state
            .pending
            .pop_front()
            .expect("pending z-blur layer should exist");
        let history_entry = ZBlurHistoryLayer {
            mask: next.mask.clone(),
        };

        apply_z_weighted_blur_to_processed_layer(
            &mut next,
            &state.history,
            &state.pending,
            state.radius,
            z_blur_weights,
        );

        let (tail_dither_ns, tail_remap_ns, tail_support_merge_ns) =
            apply_tail_remap_and_support_merge(&mut next, tail_lut, dither_palette);
        next.dither_ns = next.dither_ns.saturating_add(tail_dither_ns);
        next.tail_remap_ns = next.tail_remap_ns.saturating_add(tail_remap_ns);
        next.support_merge_ns = next.support_merge_ns.saturating_add(tail_support_merge_ns);

        forward_to_encode(
            next,
            emitted_topologies,
            keep_emitted_topologies,
            look_back,
            encode_tx,
            z_blend_backward_ns,
            z_blend_forward_ns,
            cross_blend_ns,
            cross_blend_touched_pixels,
            cross_blend_contributing_layers,
            post,
            forwarded_layers,
        )?;

        state.history.push_back(history_entry);
        while state.history.len() > state.radius {
            state.history.pop_front();
        }
    }

    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn flush_post_processed_layers(
    z_blur_state: &mut Option<ZBlurQueueState>,
    z_blur_weights: &[u32],
    tail_lut: Option<&[u8; 256]>,
    dither_palette: Option<&crate::dither::DitherPaletteV3>,
    emitted_topologies: &mut VecDeque<BoundedBinaryMask>,
    keep_emitted_topologies: bool,
    look_back: usize,
    encode_tx: &std::sync::mpsc::SyncSender<EncodeTask>,
    z_blend_backward_ns: &AtomicU64,
    z_blend_forward_ns: &AtomicU64,
    cross_blend_ns: &AtomicU64,
    cross_blend_touched_pixels: &AtomicU64,
    cross_blend_contributing_layers: &AtomicU64,
    post: &PostStageCounters,
    forwarded_layers: &AtomicU64,
) -> Result<(), SlicerV3Error> {
    let Some(state) = z_blur_state.as_mut() else {
        return Ok(());
    };

    while let Some(mut next) = state.pending.pop_front() {
        let history_entry = ZBlurHistoryLayer {
            mask: next.mask.clone(),
        };

        apply_z_weighted_blur_to_processed_layer(
            &mut next,
            &state.history,
            &state.pending,
            state.radius,
            z_blur_weights,
        );

        let (tail_dither_ns, tail_remap_ns, tail_support_merge_ns) =
            apply_tail_remap_and_support_merge(&mut next, tail_lut, dither_palette);
        next.dither_ns = next.dither_ns.saturating_add(tail_dither_ns);
        next.tail_remap_ns = next.tail_remap_ns.saturating_add(tail_remap_ns);
        next.support_merge_ns = next.support_merge_ns.saturating_add(tail_support_merge_ns);

        forward_to_encode(
            next,
            emitted_topologies,
            keep_emitted_topologies,
            look_back,
            encode_tx,
            z_blend_backward_ns,
            z_blend_forward_ns,
            cross_blend_ns,
            cross_blend_touched_pixels,
            cross_blend_contributing_layers,
            post,
            forwarded_layers,
        )?;

        state.history.push_back(history_entry);
        while state.history.len() > state.radius {
            state.history.pop_front();
        }
    }

    Ok(())
}

/// Perf counters returned by the 3DAA pump thread.
///
/// All timings are nanosecond-precision totals accumulated across the whole job.
/// The main thread reads these after joining the pump thread and copies them
/// into [`SlicerPerfV3`] for the caller and the `[3DAA] done` diagnostic.
struct PumpStats {
    z_blend_backward_ns: u64,
    z_blend_forward_ns: u64,
    cross_blend_ns: u64,
    cross_blend_touched_pixels: u64,
    cross_blend_contributing_layers: u64,
    post_blur_ns: u64,
    dither_ns: u64,
    tail_remap_ns: u64,
    support_merge_ns: u64,
    /// Total time spent inside the topology-sweep step across all layers.
    callback_sweep_ns: u64,
    /// Total time spent draining done-results and forwarding to the encode
    /// thread across all layers.
    callback_drain_ns: u64,
    /// Total pump-thread work time per layer (used for the `[3DAA] pump/layer`
    /// diagnostic and to estimate raster vs. pump overlap).
    callback_total_ns: u64,
}

/// A fully z-blended, blurred layer ready for encoding.  Carries only the
/// fields the encode thread needs; heavyweight 3DAA data has already been
/// consumed by the consumer thread (topology tracking, perf counters).
struct EncodeTask {
    layer_index: u32,
    mask: BoundedGrayMask,
    active_bounds: TopologyBounds,
}

/// Wraps a raw pointer to an `FnMut` callback so it can be sent to the encode
/// thread.
///
/// # Safety
/// The encode thread is always joined before `rasterize_vertical_aa_streaming_v3`
/// returns (enforced by [`EncodeThreadHandle`]'s `Drop` impl), and no other
/// code calls the function while the thread is running.
///
/// The `'static` bound on the `dyn` is a type-system fiction: the actual
/// referent has a shorter lifetime that is manually enforced by the invariant
/// above.  `std::mem::transmute` is used at construction to erase the
/// compile-time lifetime (both `&mut dyn FnMut(...)` and
/// `*mut (dyn FnMut(...) + 'static)` are identical 2-word fat pointers).
struct SendMaskCallback(
    Option<
        *mut (dyn FnMut(u32, BoundedGrayMask, TopologyBounds) -> Result<(), SlicerV3Error>
             + 'static),
    >,
);
// SAFETY: see above — exclusive access + bounded lifetime guaranteed by caller.
unsafe impl Send for SendMaskCallback {}

/// RAII wrapper that ensures the encode thread is always joined before the
/// enclosing function returns, even on early-exit `?` paths.
///
/// Declare this BEFORE the `encode_tx` local so that Rust's reverse-drop
/// ordering causes `encode_tx` to close first (unblocking the thread) and
/// this handle's `Drop` to join second.
struct EncodeThreadHandle {
    handle: Option<
        std::thread::JoinHandle<
            Result<(Option<Vec<Vec<u8>>>, Option<Vec<Vec<u8>>>), SlicerV3Error>,
        >,
    >,
}

impl EncodeThreadHandle {
    /// Consume the handle on the success path: joins the thread and returns the
    /// accumulated `(png_layers, raw_mask_layers)`.  Must only be called after
    /// `encode_tx` has been dropped (otherwise the thread will never exit).
    fn finish(mut self) -> Result<(Option<Vec<Vec<u8>>>, Option<Vec<Vec<u8>>>), SlicerV3Error> {
        self.handle
            .take()
            .expect("EncodeThreadHandle::finish called twice")
            .join()
            .map_err(|_| SlicerV3Error::LayerPreview("3DAA encode thread panicked".to_string()))?
    }
}

impl Drop for EncodeThreadHandle {
    fn drop(&mut self) {
        // On error paths `finish()` was not called; join the thread here so
        // the raw `on_processed_mask` pointer stays valid until the thread
        // terminates.  Errors from the thread are discarded on this path.
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

fn process_pending_layer_post(
    mut layer: PendingLayer,
    prior_topologies: &[BoundedBinaryMaskRef<'_>],
    backward_prior_topologies: &[BoundedBinaryMaskRef<'_>],
    future_topologies: &[BoundedBinaryMaskRef<'_>],
    future_bounds: &[TopologyBounds],
    futures_have_topology: bool,
    width: usize,
    height: usize,
    blur_radius: usize,
    blur_sigma_x: f64,
    blur_sigma_y: f64,
    blur_kernel_gaussian: bool,
    zaa_config: zaa::ZaaKernelConfig,
    workspace: &mut zaa::ZaaKernelWorkspace,
) -> PostProcessedLayer {
    let forward_applied = layer.apply_model_aa && layer.topology_non_empty && futures_have_topology;
    let mut active_bounds = layer.mask_bounds;
    if layer.backward_applied {
        active_bounds = merge_bounds(active_bounds, layer.backward_seed_bounds);
    }

    let mut forward_seed_bounds = None;
    if forward_applied && !future_topologies.is_empty() {
        forward_seed_bounds = layer.topology_bounds;
        for bounds in future_bounds.iter().copied() {
            forward_seed_bounds = merge_bounds(forward_seed_bounds, bounds);
        }
        active_bounds = merge_bounds(active_bounds, forward_seed_bounds);
    }

    let should_blur_model = layer.apply_model_aa
        && (layer.model_non_empty || layer.backward_applied || forward_applied);
    let mut model_blur_seed_bounds = layer.backward_seed_bounds;
    if should_blur_model && forward_applied {
        model_blur_seed_bounds = merge_bounds(model_blur_seed_bounds, layer.topology_bounds);
        for bounds in future_bounds.iter().copied() {
            model_blur_seed_bounds = merge_bounds(model_blur_seed_bounds, bounds);
        }
    }
    let blur_bounds = if should_blur_model {
        let bounds = expand_bounds(model_blur_seed_bounds, blur_radius, width, height);
        active_bounds = merge_bounds(active_bounds, bounds);
        bounds
    } else {
        None
    };

    if let Some(support_mask) = layer.support_mask.as_ref() {
        active_bounds = merge_bounds(active_bounds, Some(support_mask.bounds));
    }

    let Some(work_bounds) = active_bounds else {
        return PostProcessedLayer {
            seq: 0,
            layer,
            mask: BoundedGrayMask::empty(),
            active_bounds: None,
            z_blend_backward_ns: 0,
            z_blend_forward_ns: 0,
            cross_blend_ns: 0,
            cross_blend_touched_pixels: 0,
            cross_blend_contributing_layers: 0,
            post_blur_ns: 0,
            dither_ns: 0,
            tail_remap_ns: 0,
            support_merge_ns: 0,
        };
    };

    let work_width = bounds_row_width(work_bounds);
    let work_height = work_bounds.3 - work_bounds.2 + 1;
    let mut mask = expand_bounded_gray_mask_to_bounds(std::mem::take(&mut layer.mask), work_bounds);

    let kernel_stats = zaa::apply_kernel(
        zaa::ZaaKernelInputs {
            mask: &mut mask,
            work_bounds,
            layer_topology: layer.topology.as_view(),
            prior_topologies,
            backward_prior_topologies,
            future_topologies,
            backward_applied: layer.backward_applied,
            backward_seed_bounds: layer.backward_seed_bounds,
            forward_applied,
            forward_seed_bounds,
            width,
            height,
        },
        zaa_config,
        workspace,
    );

    let mut post_blur_ns = 0u64;
    let support_merge_ns = 0u64;

    if should_blur_model {
        let blur_start = std::time::Instant::now();
        if blur_radius > 0 {
            if let Some((min_x, max_x, min_y, max_y)) =
                translate_bounds_to_local(blur_bounds, work_bounds)
            {
                // Run the blur without an inline min-alpha floor. Cure floors
                // are represented by the tail LUT after XY/Z blur so tiny
                // grayscale contributions survive until the final remap.
                apply_blur_postprocess_inplace_with_roi(
                    &mut mask,
                    work_width,
                    work_height,
                    min_x,
                    max_x,
                    min_y,
                    max_y,
                    blur_radius,
                    blur_sigma_x,
                    blur_sigma_y,
                    0,
                    if blur_kernel_gaussian {
                        "gaussian"
                    } else {
                        "box"
                    },
                );
            }
        }
        post_blur_ns = post_blur_ns
            .saturating_add(blur_start.elapsed().as_nanos().min(u64::MAX as u128) as u64);
    }

    let mask = BoundedGrayMask::from_rows(work_bounds, mask);

    PostProcessedLayer {
        seq: 0,
        layer,
        mask,
        active_bounds: Some(work_bounds),
        z_blend_backward_ns: kernel_stats.z_blend_backward_ns,
        z_blend_forward_ns: kernel_stats.z_blend_forward_ns,
        cross_blend_ns: kernel_stats.cross_blend_ns,
        cross_blend_touched_pixels: kernel_stats.cross_blend_touched_pixels,
        cross_blend_contributing_layers: kernel_stats.cross_blend_contributing_layers,
        post_blur_ns,
        dither_ns: 0,
        tail_remap_ns: 0,
        support_merge_ns,
    }
}

/// Fast consumer-thread path: updates perf counters and the topology window,
/// recycles the topology buffer, then forwards the processed mask to the
/// dedicated encode thread via the bounded channel.
///
/// This replaces the old `emit_post_processed_layer` at every call site.
/// The slow work (PNG encoding / `on_processed_mask` callback) now runs
/// concurrently with the next layer's raster/EDT pipeline.
#[allow(clippy::too_many_arguments)]
fn forward_to_encode(
    done: PostProcessedLayer,
    emitted_topologies: &mut VecDeque<BoundedBinaryMask>,
    keep_emitted_topologies: bool,
    look_back: usize,
    encode_tx: &std::sync::mpsc::SyncSender<EncodeTask>,
    z_blend_backward_ns: &AtomicU64,
    z_blend_forward_ns: &AtomicU64,
    cross_blend_ns: &AtomicU64,
    cross_blend_touched_pixels: &AtomicU64,
    cross_blend_contributing_layers: &AtomicU64,
    post: &PostStageCounters,
    forwarded_layers: &AtomicU64,
) -> Result<(), SlicerV3Error> {
    // Perf counters (cheap atomics).
    z_blend_backward_ns.fetch_add(done.z_blend_backward_ns, Ordering::Relaxed);
    z_blend_forward_ns.fetch_add(done.z_blend_forward_ns, Ordering::Relaxed);
    cross_blend_ns.fetch_add(done.cross_blend_ns, Ordering::Relaxed);
    cross_blend_touched_pixels.fetch_add(done.cross_blend_touched_pixels, Ordering::Relaxed);
    cross_blend_contributing_layers
        .fetch_add(done.cross_blend_contributing_layers, Ordering::Relaxed);
    post.post_blur_ns.fetch_add(done.post_blur_ns, Ordering::Relaxed);
    post.dither_ns.fetch_add(done.dither_ns, Ordering::Relaxed);
    post.tail_remap_ns.fetch_add(done.tail_remap_ns, Ordering::Relaxed);
    post.support_merge_ns.fetch_add(done.support_merge_ns, Ordering::Relaxed);

    // Topology window for future cross-blend priors (consumer-thread state).
    if keep_emitted_topologies {
        emitted_topologies.push_back(done.layer.topology.clone());
        while emitted_topologies.len() > look_back {
            emitted_topologies.pop_front();
        }
    }

    // Dispatch to the encode thread.  This may block briefly if the channel
    // is at capacity, providing back-pressure on the 3DAA pipeline.
    encode_tx
        .send(EncodeTask {
            layer_index: done.layer.layer_index,
            mask: done.mask,
            active_bounds: done.active_bounds,
        })
        .map_err(|_| {
            SlicerV3Error::LayerPreview("3DAA encode channel closed unexpectedly".to_string())
        })?;
    forwarded_layers.fetch_add(1, Ordering::Relaxed);
    Ok(())
}

fn rasterize_vertical_aa_streaming_v3(
    job: &SliceJobV3,
    raster_job: &SliceJobV3,
    // Triangles for the raster job, taken by value so they are owned by the
    // rasterizer; `projected` says which projection their pixel fields hold.
    raster_triangles: Vec<Triangle>,
    projected: Option<PixelProjection>,
    requires_area_stats: bool,
    collect_png_layers: bool,
    collect_raw_mask_layers: bool,
    // Optional per-layer callback receiving the fully processed bounded
    // grayscale mask. When provided, the mask is forwarded here instead of
    // being expanded and appended to `raw_mask_layers`. Use this for streaming
    // RLE output without accumulating all layers in memory.
    on_processed_mask: Option<
        &mut dyn FnMut(u32, BoundedGrayMask, TopologyBounds) -> Result<(), SlicerV3Error>,
    >,
    on_progress: Option<ProgressCallbackV3>,
    cancel_flag: Option<&AtomicBool>,
) -> Result<(RenderedLayersV3, Vec<LayerAreaStatsV3>, SlicingPerfV3), SlicerV3Error> {
    let width = raster_job.effective_render_width_px() as usize;
    let height = raster_job.source_height_px as usize;
    let pixels_per_layer = width.saturating_mul(height);
    // Large-layer sweeps over full masks/topology maps are bandwidth-heavy and
    // can under-utilize CPU when run on a single thread.
    const PARALLEL_SWEEP_PIXEL_THRESHOLD: usize = 8_000_000;
    let use_parallel_sweeps = pixels_per_layer >= PARALLEL_SWEEP_PIXEL_THRESHOLD;
    let zaa_config = zaa::ZaaKernelConfig::from_job(job);
    let post_threads = choose_3daa_post_threads(width, height, job.total_layers);
    let post_buffer_depth =
        choose_3daa_post_buffer_depth(width, height, job.total_layers, post_threads);
    // Dedicated thread pool for the topology parallel sweep.  Sized to post_threads
    // (= hw for large layers) so the sweep scales with available cores.
    // The rasteriser runs in its own isolated custom ThreadPool so there is no
    // scheduling conflict.  Post-worker count is bounded by choose_3daa_post_buffer_depth.
    let post_sweep_pool = if use_parallel_sweeps {
        ThreadPoolBuilder::new()
            .num_threads(post_threads)
            .build()
            .ok()
    } else {
        None
    };
    let look_back = zaa_config.look_back;
    let z_blur_radius_layers = job.effective_z_blur_radius_layers();
    let z_blur_weights = weighted_z_blur_weights(
        z_blur_radius_layers,
        job.z_blur_kernel_is_gaussian(),
        job.z_blur_sigma(),
    );
    let blur_radius = effective_xy_blur_radius(job.blur_brush_radius_px as usize);
    let blur_kernel_gaussian = job.blur_brush_kernel_is_gaussian();
    let blur_sigma_x = job.blur_brush_sigma_x();
    let blur_sigma_y = job.blur_brush_sigma_y();
    let tail_cure_lut = job.normalized_tail_cure_lut();
    let dither_palette = if let Some(bit_depth) = job.effective_dither_bit_depth() {
        let active_lut = job.normalized_tail_cure_lut().unwrap_or_else(|| {
            let mut identity = [0u8; 256];
            for (i, v) in identity.iter_mut().enumerate() {
                *v = i as u8;
            }
            identity
        });
        Some(crate::dither::DitherPaletteV3::new(
            &active_lut,
            job.dither_device_gamma,
            bit_depth,
        ))
    } else {
        None
    };
    const TOPOLOGY_ALPHA_THRESHOLD: u8 = 127;

    // Lazily allocate consumer-thread post workspaces only if we actually run
    // the non-overlap path. In normal overlap mode, post-processing happens on
    // worker threads and these would otherwise be an unused extra ~884MB at 12K.
    let mut workspace: Option<zaa::ZaaKernelWorkspace> = None;
    let png_layers: Option<Vec<Vec<u8>>> =
        collect_png_layers.then(|| Vec::with_capacity(job.total_layers as usize));
    // When on_processed_mask is provided it owns the processed masks (streaming
    // to an RLE / raw-mask encoder); fall back to in-memory collection only
    // when the caller explicitly requests it AND no streaming callback exists.
    let use_callback = on_processed_mask.is_some();
    // RLE-first baseline: callback + no PNG + no raw-mask collection.
    // This is the hottest path and should keep memory pressure minimal.
    let rle_streaming_baseline = use_callback && !collect_png_layers && !collect_raw_mask_layers;
    let raw_mask_layers: Option<Vec<Vec<u8>>> = (collect_raw_mask_layers && !use_callback)
        .then(|| Vec::with_capacity(job.total_layers as usize));
    let mut on_processed_mask = on_processed_mask; // move into local for closure capture

    // Perf counters (z_blend_backward_ns, z_blend_forward_ns, cross_blend_ns,
    // cross_blend_touched_pixels, cross_blend_contributing_layers, post_blur_ns,
    // support_merge_ns, callback_sweep_ns, callback_drain_ns, callback_total_ns)
    // are declared inside the pump thread and returned via PumpStats after it
    // joins.  Only the two Arc<AtomicU64> counters that are also read by the
    // encode thread remain here.
    let encode_progress_log_every =
        env_override_usize("DF_3DAA_RATE_LOG_EVERY").unwrap_or(0) as u64;
    let forwarded_layers = Arc::new(AtomicU64::new(0));
    let encoded_layers = Arc::new(AtomicU64::new(0));

    // ── Encode thread ──────────────────────────────────────────────────────────
    // The consumer thread is the pipeline bottleneck: after the previous session's
    // raster-concurrency fix, emit-drain (CTB/LYS encoding) consumes ~35ms/layer
    // while EDT only takes ~18ms.  Moving encoding to a dedicated thread lets EDT
    // and encoding overlap, targeting ~35ms/layer effective throughput instead of
    // ~53ms/layer (EDT + encode serially).
    //
    // Drop-ordering is critical for safety with the raw `on_processed_mask`
    // pointer: declare `encode_handle_guard` FIRST so it drops LAST (joins
    // the thread), and `encode_tx` SECOND so it drops FIRST (closes the channel,
    // letting the thread exit cleanly).  Rust's reverse-drop order ensures this
    // even on early `?` returns.
    let encode_handle_guard: EncodeThreadHandle;
    // The encode thread is a single consumer; these make its cost visible to the
    // caller instead of only to the [3DAA] stderr diagnostic.
    let enc_format_ns = Arc::new(AtomicU64::new(0));
    let enc_png_ns = Arc::new(AtomicU64::new(0));
    let enc_wall_ns = Arc::new(AtomicU64::new(0));
    // Encode channel capacity.  Each in-flight 12K layer is ~59 MB.
    //
    // Depth=3 for huge layers (RLE baseline): absorbs short encode bursts while
    // keeping total in-flight mask memory bounded.  Depth=4 was tried but
    // combined with worker_count=4 it caused enough memory pressure at 12K
    // (encode_buf×59MB + pending) to slow the encode thread itself, negating
    // the extra throughput headroom.  Depth=3 is the empirical sweet spot.
    let encode_buffer_depth_default = if rle_streaming_baseline {
        if pixels_per_layer >= 48 * 1024 * 1024 {
            3
        } else {
            3
        }
    } else if pixels_per_layer >= 48 * 1024 * 1024 {
        2
    } else {
        3
    };
    let encode_buffer_depth = std::env::var("DF_3DAA_ENCODE_BUFFER_DEPTH")
        .ok()
        .and_then(|v| v.parse::<usize>().ok())
        .filter(|v| *v >= 1)
        .unwrap_or(encode_buffer_depth_default);
    let (encode_tx, encode_rx) = std::sync::mpsc::sync_channel::<EncodeTask>(encode_buffer_depth);
    {
        // Raw pointer for the FnMut callback — see SendMaskCallback for safety
        // invariant documentation.
        //
        // `&mut dyn FnMut(...)` and `*mut (dyn FnMut(...) + 'static)` are both
        // 2-word fat pointers with identical binary layouts; transmute is used
        // to erase the compile-time lifetime (the actual lifetime is enforced
        // by the join-before-return invariant upheld by EncodeThreadHandle).
        let send_fn =
            SendMaskCallback(
                on_processed_mask.as_deref_mut().map(|f| unsafe {
                    std::mem::transmute::<
                        &mut dyn FnMut(
                            u32,
                            BoundedGrayMask,
                            TopologyBounds,
                        ) -> Result<(), SlicerV3Error>,
                        *mut (dyn FnMut(
                            u32,
                            BoundedGrayMask,
                            TopologyBounds,
                        ) -> Result<(), SlicerV3Error>
                             + 'static),
                    >(f)
                }),
            );
        let enc_w = width as u32;
        let enc_h = height as u32;
        let enc_compress = raster_job.png_compression_strategy.clone();
        let enc_total_layers = job.total_layers as u64;
        let enc_log_every = encode_progress_log_every;
        let forwarded_layers_enc = Arc::clone(&forwarded_layers);
        let encoded_layers_enc = Arc::clone(&encoded_layers);
        let mut png_layers_enc = png_layers;
        let mut raw_mask_layers_enc = raw_mask_layers;
        let enc_format_ns_t = Arc::clone(&enc_format_ns);
        let enc_png_ns_t = Arc::clone(&enc_png_ns);
        let enc_wall_ns_t = Arc::clone(&enc_wall_ns);
        let encode_thread = std::thread::Builder::new()
            .name("3daa-encode".to_string())
            .spawn(
                move || -> Result<(Option<Vec<Vec<u8>>>, Option<Vec<Vec<u8>>>), SlicerV3Error> {
                    let send_fn = send_fn;
                    let encode_start = std::time::Instant::now();
                    let mut window_start = encode_start;
                    let mut window_layers_base = 0u64;
                    // Per-step timing accumulators (ns) for the [3DAA] encode breakdown.
                    let mut png_ns: u64 = 0;
                    let mut format_ns: u64 = 0;
                    for task in encode_rx {
                        if let Some(ptr) = send_fn.0 {
                            debug_assert!(png_layers_enc.is_none());
                            debug_assert!(raw_mask_layers_enc.is_none());
                            let fmt_t0 = std::time::Instant::now();
                            // SAFETY: exclusive access guaranteed — only this thread calls the
                            // fn, and it is joined before rasterize_vertical_aa_streaming_v3
                            // returns (enforced by EncodeThreadHandle::Drop).
                            unsafe { (*ptr)(task.layer_index, task.mask, task.active_bounds) }?;
                            format_ns = format_ns.saturating_add(
                                fmt_t0.elapsed().as_nanos().min(u64::MAX as u128) as u64,
                            );
                        } else {
                            let mut full_mask =
                                Some(task.mask.into_full_frame(enc_w as usize, enc_h as usize));
                            if let Some(out_pngs) = &mut png_layers_enc {
                                let png_t0 = std::time::Instant::now();
                                let png = encode_grayscale_png(
                                    enc_w,
                                    enc_h,
                                    full_mask
                                        .as_ref()
                                        .expect("expanded 3DAA mask should exist for PNG encode"),
                                    &enc_compress,
                                    false,
                                )?;
                                out_pngs.push(png);
                                png_ns = png_ns.saturating_add(
                                    png_t0.elapsed().as_nanos().min(u64::MAX as u128) as u64,
                                );
                            }
                            if let Some(out_masks) = &mut raw_mask_layers_enc {
                                let fmt_t0 = std::time::Instant::now();
                                out_masks.push(
                                    full_mask.take().expect(
                                        "expanded 3DAA mask should exist for raw-mask collection",
                                    ),
                                );
                                format_ns = format_ns.saturating_add(
                                    fmt_t0.elapsed().as_nanos().min(u64::MAX as u128) as u64,
                                );
                            }
                        }

                        let encoded = encoded_layers_enc.fetch_add(1, Ordering::Relaxed) + 1;
                        if enc_log_every > 0 {
                            if encoded == 1 {
                                eprintln!(
                                    "[3DAA]   progress first-encoded={:.3}s",
                                    encode_start.elapsed().as_secs_f64(),
                                );
                                window_start = std::time::Instant::now();
                                window_layers_base = encoded;
                            }
                            if encoded == enc_total_layers || encoded % enc_log_every == 0 {
                                let total_elapsed = encode_start.elapsed().as_secs_f64().max(1e-9);
                                let window_elapsed = window_start.elapsed().as_secs_f64().max(1e-9);
                                let window_layers =
                                    encoded.saturating_sub(window_layers_base).max(1);
                                let total_lps = encoded as f64 / total_elapsed;
                                let window_lps = window_layers as f64 / window_elapsed;
                                let forwarded = forwarded_layers_enc.load(Ordering::Relaxed);
                                let backlog = forwarded.saturating_sub(encoded);
                                eprintln!(
                                    "[3DAA]   progress {}/{} | total={:.1} l/s window={:.1} l/s encode_backlog={}",
                                    encoded,
                                    enc_total_layers,
                                    total_lps,
                                    window_lps,
                                    backlog,
                                );
                                window_start = std::time::Instant::now();
                                window_layers_base = encoded;
                            }
                        }
                    }
                    let total_encode_s = encode_start.elapsed().as_secs_f64();
                    enc_format_ns_t.store(format_ns, Ordering::Relaxed);
                    enc_png_ns_t.store(png_ns, Ordering::Relaxed);
                    enc_wall_ns_t.store(
                        encode_start.elapsed().as_nanos().min(u64::MAX as u128) as u64,
                        Ordering::Relaxed,
                    );
                    let enc_n = enc_total_layers.max(1) as f64;
                    let ms = |ns: u64| ns as f64 / 1_000_000.0;
                    eprintln!(
                        "[3DAA]   encode/layer → format={:.1}ms png={:.1}ms \
                         (encode-thread wall≈{:.1}ms/layer)",
                        ms(format_ns) / enc_n,
                        ms(png_ns) / enc_n,
                        total_encode_s * 1000.0 / enc_n,
                    );
                    Ok((png_layers_enc, raw_mask_layers_enc))
                },
            )
            .map_err(|e| {
                SlicerV3Error::LayerPreview(format!("failed to spawn 3DAA encode thread: {e}"))
            })?;
        encode_handle_guard = EncodeThreadHandle {
            handle: Some(encode_thread),
        };
    }
    // `png_layers` and `raw_mask_layers` are now owned by the encode thread.
    // They are recovered at the end via `encode_handle_guard.finish()`.
    // ──────────────────────────────────────────────────────────────────────────

    // Build support masking from the real triangles or classified
    // model/support boundaries silently disappear.
    let mut support_mask_context =
        SupportMaskContext::from_triangles(raster_job, &raster_triangles);

    // Pending queue for symmetric forward-compensation blending.
    //
    // Each layer is held until up to `look_back` future topologies are available.
    // At emission time we apply forward blend first (lookahead window), then XY
    // blur, then support merge. This keeps forward and backward Z blending
    // symmetric and ensures both happen before blur.
    let mut pending_layers: VecDeque<PendingLayer> = VecDeque::with_capacity(look_back + 1);
    let mut emitted_topologies: VecDeque<BoundedBinaryMask> =
        VecDeque::with_capacity(look_back + 1);

    let overlap_enabled = post_buffer_depth > 0;

    // ── 3DAA pipeline diagnostics ──────────────────────────────────────────────
    // Print startup parameters so it's immediately clear what configuration is
    // being used.  Visible in `tauri:dev` console and cargo test output.
    {
        let hw_diag = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(1);
        let layer_px = (width as u64).saturating_mul(height as u64);
        let expected_workers = if post_buffer_depth > 0 {
            post_threads.min(post_buffer_depth.max(1)).max(1)
        } else {
            0
        };
        // Per-worker resident workspace WORST-CASE estimate (full ROI W×H):
        //   Phase 2 BFS: dist_u8 u8 = 1 byte/px; labels_buf u32 + bfs_queue ≈ 5 bytes/px
        //   combined = ~6 bytes/px ceiling (down from 15 bytes/px EDT era).
        //   In practice models occupy 10–25% of build area, so actual workspace
        //   is typically 4–10× smaller than this ceiling.
        let zblend_bytes_per_px: u64 = 6;
        let ws_bytes = layer_px.saturating_mul(zblend_bytes_per_px);
        let ws_mb_per_worker = ws_bytes / 1_000_000;
        let ws_total_mb = ws_mb_per_worker.saturating_mul(expected_workers.max(1) as u64);
        // Pending-layer ring ceiling: each pending layer holds a compact gray mask
        // and a compact binary topology (~2 bytes/px combined at full ROI).
        // Phase 1 eliminated the per-layer backward_prior_topologies clones (was
        // up to look_back extra copies per pending layer); only dispatched_topo_window
        // keeps exactly look_back topology copies now.
        let pending_layers_est = (look_back as u64).saturating_add(post_buffer_depth.max(1) as u64);
        let pending_mb = pending_layers_est
            .saturating_mul(layer_px)
            .saturating_mul(2)
            / 1_000_000;
        // Encode channel: encode_buffer_depth × 1 byte/px mask.
        let encode_mb = (encode_buffer_depth as u64).saturating_mul(layer_px) / 1_000_000;
        // Mirror cap_concurrency_for_mask_bytes logic for the streaming 3DAA path.
        let raster_concurrent = {
            let budget_override = std::env::var("DF_V3_MAX_MASK_INFLIGHT_MB")
                .ok()
                .and_then(|v| v.parse::<usize>().ok())
                .filter(|v| *v >= 64)
                .map(|mb| (mb * 1024 * 1024) / pixels_per_layer.max(1));
            if let Some(budget) = budget_override {
                hw_diag.min(budget).max(1)
            } else if pixels_per_layer >= 48 * 1024 * 1024 {
                // 8K–12K class: pump is the bottleneck; avg-parallelism is ~2–3×
                // even with 8 workers, so cap at 4 to halve raster-phase mask RAM.
                hw_diag.min(4)
            } else if pixels_per_layer >= 24 * 1024 * 1024 {
                hw_diag.min(6)
            } else if pixels_per_layer >= 12 * 1024 * 1024 {
                hw_diag.min(8)
            } else {
                hw_diag
            }
        };
        let streaming_buffer_depth = if let Ok(v) = std::env::var("DF_V3_STREAMING_BUFFER_DEPTH") {
            v.parse::<usize>().ok().map(|n| n.clamp(1, 32)).unwrap_or(4)
        } else if pixels_per_layer >= 48 * 1024 * 1024 {
            // Mirror choose_streaming_buffer_depth_for_mask_bytes: clamp(2,4) for 8K-12K.
            raster_concurrent.clamp(2, 4)
        } else if pixels_per_layer >= 24 * 1024 * 1024 {
            4
        } else {
            4
        };
        let raster_mb = ((raster_concurrent + streaming_buffer_depth) as u64)
            .saturating_mul(layer_px)
            / 1_000_000;
        let peak_in_flight_mb = ws_total_mb
            .saturating_add(pending_mb)
            .saturating_add(encode_mb)
            .saturating_add(raster_mb);
        eprintln!(
            "[3DAA] {}×{} layers={} hw={} raster_workers={} post_threads={} buffer_depth={} \
             workers={} ws_max≈{}MB/worker ws_total_max≈{}MB pending≈{}MB encode≈{}MB raster≈{}MB peak_max≈{}MB \
             look_back={} z_blur_radius={} encode_buf={} raster_buf={} raster_aa={} raster_mode={} rate_log_every={}",
            width,
            height,
            job.total_layers,
            hw_diag,
            raster_concurrent,
            post_threads,
            post_buffer_depth,
            expected_workers,
            ws_mb_per_worker,
            ws_total_mb,
            pending_mb,
            encode_mb,
            raster_mb,
            peak_in_flight_mb,
            look_back,
            z_blur_radius_layers,
            encode_buffer_depth,
            streaming_buffer_depth,
            raster_job.anti_aliasing_level,
            raster_job.anti_aliasing_mode,
            encode_progress_log_every,
        );
    }
    let pipeline_wall_start = std::time::Instant::now();
    // ──────────────────────────────────────────────────────────────────────────

    let mut post_worker_txs: Vec<mpsc::SyncSender<PostWorkerTask>> = Vec::new();
    let mut post_worker_rx: Option<mpsc::Receiver<PostProcessedLayer>> = None;
    let mut post_next_send_seq: u64 = 0;
    let mut post_next_emit_seq: u64 = 0;
    let mut post_rr_index: usize = 0;
    let mut post_done_reorder: BTreeMap<u64, PostProcessedLayer> = BTreeMap::new();
    let mut post_worker_count: usize = 0;
    // ROI-local post-workspace resident bytes (max across workers, updated
    // after each processed layer).  Reported in the [3DAA] done summary so
    // users can see the actual memory vs. the worst-case ceiling.
    let workspace_max_bytes = Arc::new(AtomicUsize::new(0));

    if overlap_enabled {
        // `post_buffer_depth` returns the desired *worker count*.
        // The per-worker input channel depth is intentionally 1 (double-buffer: the
        // worker processes task N while task N+1 sits queued).  Using worker_count
        // here instead would queue worker_count tasks per worker = worker_count²
        // full-layer masks simultaneously, which at 12K (59 MB/mask, 4 workers)
        // balloons to 944 MB before backpressure ever kicks in.
        let worker_count = post_buffer_depth.max(1).min(post_threads);
        post_worker_count = worker_count;
        // done channel: worker_count slots so all workers can emit without blocking.
        let (done_tx, done_rx) = mpsc::sync_channel::<PostProcessedLayer>(worker_count);

        for _ in 0..worker_count {
            // Per-worker task queue depth = 1: one buffered while processing current.
            let (task_tx, task_rx) = mpsc::sync_channel::<PostWorkerTask>(1);
            let done_tx_worker = done_tx.clone();
            let ws_max = Arc::clone(&workspace_max_bytes);
            std::thread::spawn(move || {
                let mut workspace = zaa::ZaaKernelWorkspace::new(width, height);
                while let Ok(task) = task_rx.recv() {
                    let backward_prior_slices: Vec<BoundedBinaryMaskRef<'_>> = task
                        .backward_prior_topologies
                        .iter()
                        .map(|v| v.as_view())
                        .collect();
                    let prior_slices: Vec<BoundedBinaryMaskRef<'_>> =
                        task.prior_topologies.iter().map(|v| v.as_view()).collect();
                    let future_slices: Vec<BoundedBinaryMaskRef<'_>> =
                        task.future_topologies.iter().map(|v| v.as_view()).collect();
                    let mut out = process_pending_layer_post(
                        task.layer,
                        &prior_slices,
                        &backward_prior_slices,
                        &future_slices,
                        &task.future_bounds,
                        task.futures_have_topology,
                        width,
                        height,
                        blur_radius,
                        blur_sigma_x,
                        blur_sigma_y,
                        blur_kernel_gaussian,
                        task.zaa_config,
                        &mut workspace,
                    );
                    out.seq = task.seq;
                    let bytes = workspace.resident_bytes();
                    let mut cur = ws_max.load(Ordering::Relaxed);
                    while bytes > cur {
                        match ws_max.compare_exchange_weak(
                            cur,
                            bytes,
                            Ordering::Relaxed,
                            Ordering::Relaxed,
                        ) {
                            Ok(_) => break,
                            Err(prev) => cur = prev,
                        }
                    }
                    if done_tx_worker.send(out).is_err() {
                        break;
                    }
                }
            });
            post_worker_txs.push(task_tx);
        }
        drop(done_tx);

        post_worker_rx = Some(done_rx);
    }

    // ── Raster-pump decoupling ─────────────────────────────────────────────────
    // `on_raw_mask_layer` now just pushes the raw mask to a bounded channel
    // (depth = 1) and returns immediately.  A dedicated pump thread receives
    // those masks and runs all 3DAA processing (topology bake, dispatch,
    // done-drain, encode-send), overlapping with the rasterizer.
    //
    // Before decoupling: rasterize 26ms → callback 35ms → 61ms/layer (serial)
    // After decoupling:  rasterize 26ms ‖ pump 35ms → ~35ms/layer (parallel)
    let (raw_pump_tx, raw_pump_rx) =
        std::sync::mpsc::sync_channel::<(u32, Vec<u8>, LayerAreaStatsV3)>(1);
    let pump_thread = std::thread::Builder::new()
        .name("3daa-pump".to_string())
        .spawn(move || -> Result<PumpStats, SlicerV3Error> {
            // Local perf counters; passed by reference to forward_to_encode.
            let z_blend_backward_ns = AtomicU64::new(0);
            let z_blend_forward_ns = AtomicU64::new(0);
            let cross_blend_ns = AtomicU64::new(0);
            let cross_blend_touched_pixels = AtomicU64::new(0);
            let cross_blend_contributing_layers = AtomicU64::new(0);
            let post = PostStageCounters::default();
            let callback_sweep_ns = AtomicU64::new(0);
            let callback_drain_ns = AtomicU64::new(0);
            let callback_total_ns = AtomicU64::new(0);
            let mut z_blur_state = if z_blur_radius_layers > 0 {
                Some(ZBlurQueueState::new(z_blur_radius_layers))
            } else {
                None
            };
            // Timer for the 2-second periodic queue-depth diagnostic.
            let mut pump_diag_last = std::time::Instant::now();
            // Sliding window of the last `look_back` dispatched-layer topologies.
            // Replaces the per-PendingLayer `backward_prior_topologies` field that
            // previously cloned topology data into every pending layer, causing
            // up to look_back × pending_queue_depth duplicate copies (~90 MB at 12K).
            let mut dispatched_topo_window: VecDeque<BoundedBinaryMask> =
                VecDeque::with_capacity(look_back + 1);

            for (layer_index, mut raw_mask, raster_stats) in raw_pump_rx {
                let callback_t0 = std::time::Instant::now();
                let result = (|| -> Result<(), SlicerV3Error> {
                    if raw_mask.is_empty() {
                        // Streaming raster emits an empty Vec sentinel for guaranteed-black
                        // layers. Reuse a pooled full-size buffer instead of allocating a
                        // fresh 59MB Vec, which can fail under fragmentation on long 12K jobs.
                        raw_mask = crate::pipeline::get_recycled_mask(pixels_per_layer);
                    }
                    if raw_mask.len() != pixels_per_layer {
                        return Err(SlicerV3Error::MissingRenderedLayerPayload(
                            "Vertical AA raw mask size mismatch while streaming".to_string(),
                        ));
                    }

                    let support_mask_for_layer = support_mask_context
                        .as_mut()
                        .and_then(|ctx| ctx.rasterize_support_mask(layer_index));

                    // Remove support/raft pixels from the AA processing path.
                    // They are merged back after model-only z-blend + blur.
                    if let Some(ref support_layer) = support_mask_for_layer {
                        let (min_x, max_x, min_y, max_y) = support_layer.bounds;
                        let support_view = support_layer.mask.as_view();
                        for y in min_y..=max_y {
                            let row_start = y * width;
                            if let Some((support_row, start_x)) =
                                support_view.row_span(y, min_x, max_x)
                            {
                                let raw_row = &mut raw_mask
                                    [row_start + start_x..row_start + start_x + support_row.len()];
                                for (px, &s) in raw_row.iter_mut().zip(support_row.iter()) {
                                    if s == 255 {
                                        *px = 0;
                                    }
                                }
                            }
                        }
                    }

                    // Topology mask: binary occupancy for z-blending and forward compensation.
                    let apply_model_aa = true;

                    let mut model_non_empty = false;
                    let mut topology_non_empty = false;
                    let mut topo_min_x = width;
                    let mut topo_max_x = 0usize;
                    let mut topo_min_y = height;
                    let mut topo_max_y = 0usize;
                    if apply_model_aa {
                        // Use rasterizer-provided non-zero bounds to avoid sweeping the
                        // entire 12K frame on every layer.
                        if raster_stats.total_solid_pixels > 0 {
                            model_non_empty = true;

                            let bbox_min_x = (raster_stats.min_x.max(0) as usize).min(width - 1);
                            let bbox_max_x = (raster_stats.max_x.max(raster_stats.min_x).max(0)
                                as usize)
                                .min(width - 1);
                            let bbox_min_y = (raster_stats.min_y.max(0) as usize).min(height - 1);
                            let bbox_max_y = (raster_stats.max_y.max(raster_stats.min_y).max(0)
                                as usize)
                                .min(height - 1);

                            if bbox_min_x <= bbox_max_x && bbox_min_y <= bbox_max_y {
                                #[derive(Clone, Copy)]
                                struct TopologySweepStats {
                                    topology_non_empty: bool,
                                    min_x: usize,
                                    max_x: usize,
                                    min_y: usize,
                                    max_y: usize,
                                }

                                impl TopologySweepStats {
                                    #[inline]
                                    fn empty(width: usize, height: usize) -> Self {
                                        Self {
                                            topology_non_empty: false,
                                            min_x: width,
                                            max_x: 0,
                                            min_y: height,
                                            max_y: 0,
                                        }
                                    }

                                    #[inline]
                                    fn merge(
                                        self,
                                        other: Self,
                                        width: usize,
                                        height: usize,
                                    ) -> Self {
                                        if !self.topology_non_empty && !other.topology_non_empty {
                                            return Self::empty(width, height);
                                        }
                                        Self {
                                            topology_non_empty: self.topology_non_empty
                                                || other.topology_non_empty,
                                            min_x: self.min_x.min(other.min_x),
                                            max_x: self.max_x.max(other.max_x),
                                            min_y: self.min_y.min(other.min_y),
                                            max_y: self.max_y.max(other.max_y),
                                        }
                                    }
                                }

                                let bbox_area = (bbox_max_x - bbox_min_x + 1)
                                    .saturating_mul(bbox_max_y - bbox_min_y + 1);

                                let run_sweep_parallel = use_parallel_sweeps
                                    && bbox_area >= PARALLEL_SWEEP_PIXEL_THRESHOLD;

                                let sweep_parallel = || {
                                    let row_start = bbox_min_y * width;
                                    let row_end = (bbox_max_y + 1) * width;
                                    raw_mask[row_start..row_end]
                                        .par_chunks(width)
                                        .enumerate()
                                        .map(|(local_y, raw_row)| {
                                            let y = bbox_min_y + local_y;
                                            let mut local =
                                                TopologySweepStats::empty(width, height);
                                            for x in bbox_min_x..=bbox_max_x {
                                                if raw_row[x] > TOPOLOGY_ALPHA_THRESHOLD {
                                                    local.topology_non_empty = true;
                                                    local.min_x = local.min_x.min(x);
                                                    local.max_x = local.max_x.max(x);
                                                    local.min_y = local.min_y.min(y);
                                                    local.max_y = local.max_y.max(y);
                                                }
                                            }
                                            local
                                        })
                                        .reduce(
                                            || TopologySweepStats::empty(width, height),
                                            |a, b| a.merge(b, width, height),
                                        )
                                };

                                let sweep_t0 = std::time::Instant::now();
                                let sweep = if run_sweep_parallel {
                                    if let Some(pool) = post_sweep_pool.as_ref() {
                                        pool.install(sweep_parallel)
                                    } else {
                                        sweep_parallel()
                                    }
                                } else {
                                    let mut local = TopologySweepStats::empty(width, height);
                                    for y in bbox_min_y..=bbox_max_y {
                                        let row = y * width;
                                        for x in bbox_min_x..=bbox_max_x {
                                            let idx = row + x;
                                            if raw_mask[idx] > TOPOLOGY_ALPHA_THRESHOLD {
                                                local.topology_non_empty = true;
                                                local.min_x = local.min_x.min(x);
                                                local.max_x = local.max_x.max(x);
                                                local.min_y = local.min_y.min(y);
                                                local.max_y = local.max_y.max(y);
                                            }
                                        }
                                    }
                                    local
                                };
                                callback_sweep_ns.fetch_add(
                                    sweep_t0.elapsed().as_nanos().min(u64::MAX as u128) as u64,
                                    Ordering::Relaxed,
                                );

                                topology_non_empty = sweep.topology_non_empty;
                                topo_min_x = sweep.min_x;
                                topo_max_x = sweep.max_x;
                                topo_min_y = sweep.min_y;
                                topo_max_y = sweep.max_y;
                            }
                        }
                    }

                    let topology_bounds = if topology_non_empty {
                        Some((topo_min_x, topo_max_x, topo_min_y, topo_max_y))
                    } else {
                        None
                    };
                    let topology = if let Some((min_x, max_x, min_y, max_y)) = topology_bounds {
                        let compact_width = max_x - min_x + 1;
                        let compact_height = max_y - min_y + 1;
                        let compact_len = compact_width.saturating_mul(compact_height);
                        let mut compact = vec![0u8; compact_len];
                        let mut copy_rows_parallel = || {
                            compact.par_chunks_mut(compact_width).enumerate().for_each(
                                |(local_y, topo_row)| {
                                    let y = min_y + local_y;
                                    let row_start = y * width;
                                    let raw_row = &raw_mask[row_start + min_x..=row_start + max_x];
                                    for (dst, &src) in topo_row.iter_mut().zip(raw_row.iter()) {
                                        if src > TOPOLOGY_ALPHA_THRESHOLD {
                                            *dst = 255;
                                        }
                                    }
                                },
                            );
                        };

                        if use_parallel_sweeps && compact_len >= PARALLEL_SWEEP_PIXEL_THRESHOLD {
                            if let Some(pool) = post_sweep_pool.as_ref() {
                                pool.install(copy_rows_parallel);
                            } else {
                                copy_rows_parallel();
                            }
                        } else {
                            for local_y in 0..compact_height {
                                let y = min_y + local_y;
                                let row_start = y * width;
                                let raw_row = &raw_mask[row_start + min_x..=row_start + max_x];
                                let topo_row = &mut compact
                                    [local_y * compact_width..(local_y + 1) * compact_width];
                                for (dst, &src) in topo_row.iter_mut().zip(raw_row.iter()) {
                                    if src > TOPOLOGY_ALPHA_THRESHOLD {
                                        *dst = 255;
                                    }
                                }
                            }
                        }

                        BoundedBinaryMask::from_rows((min_x, max_x, min_y, max_y), compact)
                    } else {
                        BoundedBinaryMask::empty()
                    };
                    let mask = BoundedGrayMask::from_full_frame_in_bounds(
                        raw_mask,
                        width,
                        height,
                        topology_bounds,
                    );

                    let priors_have_topology =
                        pending_layers.iter().any(|layer| layer.topology_non_empty);
                    let backward_applied =
                        apply_model_aa && (model_non_empty || priors_have_topology);
                    let mut backward_seed_bounds = topology_bounds;
                    // Capture backward prior topologies (oldest-to-newest) while pending_layers
                    // holds the correct window.  These are stored in PendingLayer and forwarded
                    // to the post-worker so backward EDT runs off the main thread.
                    let priors_start = pending_layers.len().saturating_sub(look_back);
                    if backward_applied {
                        for prior in pending_layers.iter().skip(priors_start) {
                            backward_seed_bounds =
                                merge_bounds(backward_seed_bounds, prior.topology_bounds);
                        }
                    }
                    // Defer emission so we can apply a full lookahead window before blur.
                    // Backward EDT now runs inside process_pending_layer_post (post-worker).
                    // backward_prior_topologies are no longer stored per-layer; they are
                    // collected from `dispatched_topo_window` at dispatch time.
                    pending_layers.push_back(PendingLayer {
                        layer_index,
                        mask,
                        mask_bounds: topology_bounds,
                        topology,
                        topology_bounds,
                        topology_non_empty,
                        model_non_empty,
                        backward_applied,
                        backward_seed_bounds,
                        support_mask: support_mask_for_layer,
                        apply_model_aa,
                    });

                    // Flush once the oldest pending layer has a full future window plus
                    // optional extra buffering depth for post-stage scheduling experiments.
                    if pending_layers.len() > look_back + post_buffer_depth {
                        let layer = pending_layers.pop_front().expect("pending layer exists");

                        if !post_worker_txs.is_empty() {
                            let prior_topologies: Vec<BoundedBinaryMask> = emitted_topologies
                                .iter()
                                .rev()
                                .take(look_back)
                                .cloned()
                                .collect();
                            let future_topologies: Vec<BoundedBinaryMask> = pending_layers
                                .iter()
                                .take(look_back)
                                .map(|future| future.topology.clone())
                                .collect();
                            let future_bounds: Vec<TopologyBounds> = pending_layers
                                .iter()
                                .take(look_back)
                                .map(|future| future.topology_bounds)
                                .collect();
                            let futures_have_topology = pending_layers
                                .iter()
                                .take(look_back)
                                .any(|future| future.topology_non_empty);

                            let worker_idx = post_rr_index % post_worker_txs.len();
                            post_rr_index = post_rr_index.wrapping_add(1);
                            let seq = post_next_send_seq;
                            post_next_send_seq = post_next_send_seq.wrapping_add(1);
                            // Collect backward priors from the sliding dispatch window
                            // (oldest-to-newest, at most look_back entries).
                            let backward_prior_topologies: Vec<BoundedBinaryMask> =
                                dispatched_topo_window.iter().cloned().collect();
                            // Capture topology before `layer` is moved into the task.
                            let dispatched_topo = layer.topology.clone();

                            // Drain completed results BEFORE attempting to send a new
                            // task.  If we drain after, and the done_tx channel is full
                            // while the task_tx channel is also full, both sides block
                            // indefinitely (workers can't deliver results; pump can't
                            // dispatch new work).  Draining first ensures at least one
                            // worker slot is free before the potentially-blocking send.
                            let drain_t0 = std::time::Instant::now();
                            if let Some(rx) = post_worker_rx.as_ref() {
                                while let Ok(done) = rx.try_recv() {
                                    post_done_reorder.insert(done.seq, done);
                                    while let Some(next_done) =
                                        post_done_reorder.remove(&post_next_emit_seq)
                                    {
                                        enqueue_post_processed_layer(
                                            next_done,
                                            &mut z_blur_state,
                                            &z_blur_weights,
                                            tail_cure_lut.as_ref(),
                                            dither_palette.as_ref(),
                                            &mut emitted_topologies,
                                            zaa_config.keep_emitted_topologies(),
                                            look_back,
                                            &encode_tx,
                                            &z_blend_backward_ns,
                                            &z_blend_forward_ns,
                                            &cross_blend_ns,
                                            &cross_blend_touched_pixels,
                                            &cross_blend_contributing_layers,
                                            &post,
                                            forwarded_layers.as_ref(),
                                        )?;
                                        post_next_emit_seq = post_next_emit_seq.wrapping_add(1);
                                    }
                                }
                            }
                            callback_drain_ns.fetch_add(
                                drain_t0.elapsed().as_nanos().min(u64::MAX as u128) as u64,
                                Ordering::Relaxed,
                            );

                            post_worker_txs[worker_idx]
                                .send(PostWorkerTask {
                                    seq,
                                    layer,
                                    backward_prior_topologies,
                                    prior_topologies,
                                    future_topologies,
                                    future_bounds,
                                    futures_have_topology,
                                    zaa_config,
                                })
                                .map_err(|_| {
                                    SlicerV3Error::LayerPreview(
                                        "3DAA post worker task channel unexpectedly closed"
                                            .to_string(),
                                    )
                                })?;
                            // Advance the backward-prior window after dispatch.
                            dispatched_topo_window.push_back(dispatched_topo);
                            while dispatched_topo_window.len() > look_back {
                                dispatched_topo_window.pop_front();
                            }
                        } else {
                            let future_topologies: Vec<BoundedBinaryMaskRef<'_>> = pending_layers
                                .iter()
                                .take(look_back)
                                .map(|future| future.topology.as_view())
                                .collect();
                            let prior_topologies: Vec<BoundedBinaryMaskRef<'_>> =
                                emitted_topologies
                                    .iter()
                                    .rev()
                                    .take(look_back)
                                    .map(|prior| prior.as_view())
                                    .collect();
                            let backward_prior_slices: Vec<BoundedBinaryMaskRef<'_>> =
                                dispatched_topo_window.iter().map(|v| v.as_view()).collect();
                            // Capture topology before `layer` is moved into process_pending_layer_post.
                            let dispatched_topo = layer.topology.clone();
                            let future_bounds: Vec<TopologyBounds> = pending_layers
                                .iter()
                                .take(look_back)
                                .map(|future| future.topology_bounds)
                                .collect();
                            let futures_have_topology = pending_layers
                                .iter()
                                .take(look_back)
                                .any(|future| future.topology_non_empty);
                            let workspace = workspace
                                .get_or_insert_with(|| zaa::ZaaKernelWorkspace::new(width, height));
                            let processed = process_pending_layer_post(
                                layer,
                                &prior_topologies,
                                &backward_prior_slices,
                                &future_topologies,
                                &future_bounds,
                                futures_have_topology,
                                width,
                                height,
                                blur_radius,
                                blur_sigma_x,
                                blur_sigma_y,
                                blur_kernel_gaussian,
                                zaa_config,
                                workspace,
                            );
                            enqueue_post_processed_layer(
                                processed,
                                &mut z_blur_state,
                                &z_blur_weights,
                                tail_cure_lut.as_ref(),
                                dither_palette.as_ref(),
                                &mut emitted_topologies,
                                zaa_config.keep_emitted_topologies(),
                                look_back,
                                &encode_tx,
                                &z_blend_backward_ns,
                                &z_blend_forward_ns,
                                &cross_blend_ns,
                                &cross_blend_touched_pixels,
                                &cross_blend_contributing_layers,
                                &post,
                                forwarded_layers.as_ref(),
                            )?;
                            // Advance the backward-prior window after dispatch.
                            dispatched_topo_window.push_back(dispatched_topo);
                            while dispatched_topo_window.len() > look_back {
                                dispatched_topo_window.pop_front();
                            }
                        }
                    }

                    Ok(())
                })();
                callback_total_ns.fetch_add(
                    callback_t0.elapsed().as_nanos().min(u64::MAX as u128) as u64,
                    Ordering::Relaxed,
                );
                result?;

                // ── Periodic queue-depth diagnostic (every 2 s) ────────────────────
                // Shows internal pump buffer depths so we can catch startup spikes
                // where post_done_reorder or pending_layers grow unexpectedly large.
                if pump_diag_last.elapsed() >= std::time::Duration::from_secs(2) {
                    let in_flight = post_next_send_seq.wrapping_sub(post_next_emit_seq);
                    let reorder_depth = post_done_reorder.len();
                    let pending_depth = pending_layers.len();
                    let emitted_depth = emitted_topologies.len();
                    let forwarded = forwarded_layers.load(Ordering::Relaxed);
                    // Pending/reorder layers now store bounded grayscale masks +
                    // bounded topology, so report their actual resident bytes.
                    let pending_bytes: usize = pending_layers
                        .iter()
                        .map(|layer| layer.mask.resident_bytes() + layer.topology.resident_bytes())
                        .sum();
                    let pending_mb = pending_bytes as f64 / 1_048_576.0;
                    let reorder_bytes: usize = post_done_reorder
                        .values()
                        .map(|layer| layer.mask.resident_bytes())
                        .sum();
                    let reorder_mb = reorder_bytes as f64 / 1_048_576.0;
                    eprintln!(
                        "[3DAA pump]  layer={layer_index} fwd={forwarded} | \
                         pending={pending_depth} ({pending_mb:.0}MB) | \
                         reorder={reorder_depth} ({reorder_mb:.0}MB) in-flight={in_flight} | \
                         emitted={emitted_depth}",
                    );
                    pump_diag_last = std::time::Instant::now();
                }
            }

            // ── Tail flush ─────────────────────────────────────────────────────────
            // raw_pump_rx has closed (rasterizer finished); flush any layers still
            // in the pending queue with a shrinking future window.
            while let Some(layer) = pending_layers.pop_front() {
                if !post_worker_txs.is_empty() {
                    let prior_topologies: Vec<BoundedBinaryMask> = emitted_topologies
                        .iter()
                        .rev()
                        .take(look_back)
                        .cloned()
                        .collect();
                    let future_topologies: Vec<BoundedBinaryMask> = pending_layers
                        .iter()
                        .take(look_back)
                        .map(|future| future.topology.clone())
                        .collect();
                    let future_bounds: Vec<TopologyBounds> = pending_layers
                        .iter()
                        .take(look_back)
                        .map(|future| future.topology_bounds)
                        .collect();
                    let futures_have_topology = pending_layers
                        .iter()
                        .take(look_back)
                        .any(|future| future.topology_non_empty);

                    let worker_idx = post_rr_index % post_worker_txs.len();
                    post_rr_index = post_rr_index.wrapping_add(1);
                    let seq = post_next_send_seq;
                    post_next_send_seq = post_next_send_seq.wrapping_add(1);
                    let backward_prior_topologies: Vec<BoundedBinaryMask> =
                        dispatched_topo_window.iter().cloned().collect();
                    // Capture topology before `layer` is moved into the task.
                    let dispatched_topo = layer.topology.clone();

                    post_worker_txs[worker_idx]
                        .send(PostWorkerTask {
                            seq,
                            layer,
                            backward_prior_topologies,
                            prior_topologies,
                            future_topologies,
                            future_bounds,
                            futures_have_topology,
                            zaa_config,
                        })
                        .map_err(|_| {
                            SlicerV3Error::LayerPreview(
                        "3DAA post worker task channel unexpectedly closed during tail flush"
                            .to_string(),
                    )
                        })?;
                    dispatched_topo_window.push_back(dispatched_topo);
                    while dispatched_topo_window.len() > look_back {
                        dispatched_topo_window.pop_front();
                    }

                    // Drain completed layers between tail-flush sends.  Without this, the
                    // done channel (capacity = worker_depth = 1) fills up while the main
                    // thread is still sending tasks, causing a deadlock: the worker blocks
                    // on done_tx.send() while the main thread blocks on task_tx.send().
                    // This was masked before because the main thread's backward EDT was
                    // slow enough to keep the done channel drained via timing alone.
                    if let Some(rx) = post_worker_rx.as_ref() {
                        while let Ok(done) = rx.try_recv() {
                            post_done_reorder.insert(done.seq, done);
                            while let Some(next_done) =
                                post_done_reorder.remove(&post_next_emit_seq)
                            {
                                enqueue_post_processed_layer(
                                    next_done,
                                    &mut z_blur_state,
                                    &z_blur_weights,
                                    tail_cure_lut.as_ref(),
                                    dither_palette.as_ref(),
                                    &mut emitted_topologies,
                                    zaa_config.keep_emitted_topologies(),
                                    look_back,
                                    &encode_tx,
                                    &z_blend_backward_ns,
                                    &z_blend_forward_ns,
                                    &cross_blend_ns,
                                    &cross_blend_touched_pixels,
                                    &cross_blend_contributing_layers,
                                    &post,
                                    forwarded_layers.as_ref(),
                                )?;
                                post_next_emit_seq = post_next_emit_seq.wrapping_add(1);
                            }
                        }
                    }
                } else {
                    let future_topologies: Vec<BoundedBinaryMaskRef<'_>> = pending_layers
                        .iter()
                        .take(look_back)
                        .map(|future| future.topology.as_view())
                        .collect();
                    let prior_topologies: Vec<BoundedBinaryMaskRef<'_>> = emitted_topologies
                        .iter()
                        .rev()
                        .take(look_back)
                        .map(|prior| prior.as_view())
                        .collect();
                    let backward_prior_slices: Vec<BoundedBinaryMaskRef<'_>> =
                        dispatched_topo_window.iter().map(|v| v.as_view()).collect();
                    let dispatched_topo = layer.topology.clone();
                    let future_bounds: Vec<TopologyBounds> = pending_layers
                        .iter()
                        .take(look_back)
                        .map(|future| future.topology_bounds)
                        .collect();
                    let futures_have_topology = pending_layers
                        .iter()
                        .take(look_back)
                        .any(|future| future.topology_non_empty);
                    let workspace = workspace
                        .get_or_insert_with(|| zaa::ZaaKernelWorkspace::new(width, height));
                    let processed = process_pending_layer_post(
                        layer,
                        &prior_topologies,
                        &backward_prior_slices,
                        &future_topologies,
                        &future_bounds,
                        futures_have_topology,
                        width,
                        height,
                        blur_radius,
                        blur_sigma_x,
                        blur_sigma_y,
                        blur_kernel_gaussian,
                        zaa_config,
                        workspace,
                    );
                    enqueue_post_processed_layer(
                        processed,
                        &mut z_blur_state,
                        &z_blur_weights,
                        tail_cure_lut.as_ref(),
                        dither_palette.as_ref(),
                        &mut emitted_topologies,
                        zaa_config.keep_emitted_topologies(),
                        look_back,
                        &encode_tx,
                        &z_blend_backward_ns,
                        &z_blend_forward_ns,
                        &cross_blend_ns,
                        &cross_blend_touched_pixels,
                        &cross_blend_contributing_layers,
                        &post,
                        forwarded_layers.as_ref(),
                    )?;
                    dispatched_topo_window.push_back(dispatched_topo);
                    while dispatched_topo_window.len() > look_back {
                        dispatched_topo_window.pop_front();
                    }
                }
            }

            if !post_worker_txs.is_empty() {
                post_worker_txs.clear();
            }
            if let Some(rx) = post_worker_rx.take() {
                while let Ok(done) = rx.recv() {
                    post_done_reorder.insert(done.seq, done);
                    while let Some(next_done) = post_done_reorder.remove(&post_next_emit_seq) {
                        enqueue_post_processed_layer(
                            next_done,
                            &mut z_blur_state,
                            &z_blur_weights,
                            tail_cure_lut.as_ref(),
                            dither_palette.as_ref(),
                            &mut emitted_topologies,
                            zaa_config.keep_emitted_topologies(),
                            look_back,
                            &encode_tx,
                            &z_blend_backward_ns,
                            &z_blend_forward_ns,
                            &cross_blend_ns,
                            &cross_blend_touched_pixels,
                            &cross_blend_contributing_layers,
                            &post,
                            forwarded_layers.as_ref(),
                        )?;
                        post_next_emit_seq = post_next_emit_seq.wrapping_add(1);
                    }
                }
            }

            flush_post_processed_layers(
                &mut z_blur_state,
                &z_blur_weights,
                tail_cure_lut.as_ref(),
                dither_palette.as_ref(),
                &mut emitted_topologies,
                zaa_config.keep_emitted_topologies(),
                look_back,
                &encode_tx,
                &z_blend_backward_ns,
                &z_blend_forward_ns,
                &cross_blend_ns,
                &cross_blend_touched_pixels,
                &cross_blend_contributing_layers,
                &post,
                forwarded_layers.as_ref(),
            )?;

            // Signal the encode thread that all layers have been forwarded.
            drop(encode_tx);

            Ok(PumpStats {
                z_blend_backward_ns: z_blend_backward_ns.load(Ordering::Relaxed),
                z_blend_forward_ns: z_blend_forward_ns.load(Ordering::Relaxed),
                cross_blend_ns: cross_blend_ns.load(Ordering::Relaxed),
                cross_blend_touched_pixels: cross_blend_touched_pixels.load(Ordering::Relaxed),
                cross_blend_contributing_layers: cross_blend_contributing_layers
                    .load(Ordering::Relaxed),
                post_blur_ns: post.post_blur_ns.load(Ordering::Relaxed),
                dither_ns: post.dither_ns.load(Ordering::Relaxed),
                tail_remap_ns: post.tail_remap_ns.load(Ordering::Relaxed),
                support_merge_ns: post.support_merge_ns.load(Ordering::Relaxed),
                callback_sweep_ns: callback_sweep_ns.load(Ordering::Relaxed),
                callback_drain_ns: callback_drain_ns.load(Ordering::Relaxed),
                callback_total_ns: callback_total_ns.load(Ordering::Relaxed),
            })
        })
        .map_err(|e| {
            SlicerV3Error::LayerPreview(format!("failed to spawn 3DAA pump thread: {e}"))
        })?;

    // Trivial raster callback: hands the raw mask to the pump thread and
    // returns immediately.  All 3DAA processing overlaps with rasterization.
    let rasterize_result = {
        let mut on_raw_mask_layer = move |layer_index: u32,
                                          raw_mask: Vec<u8>,
                                          raster_stats: LayerAreaStatsV3|
              -> Result<(), SlicerV3Error> {
            raw_pump_tx
                .send((layer_index, raw_mask, raster_stats))
                .map_err(|_| {
                    SlicerV3Error::LayerPreview("3DAA pump channel closed unexpectedly".to_string())
                })
        };
        slice_and_rasterize_v3_from_triangles(
            raster_job,
            raster_triangles,
            projected,
            requires_area_stats,
            false,
            false,
            Some(&mut on_raw_mask_layer),
            on_progress,
            cancel_flag,
        )
        // raw_pump_tx is dropped here (moved into on_raw_mask_layer), closing
        // the channel and signalling the pump thread to begin the tail flush.
    };

    // Always join the pump thread even on rasterizer error, to prevent it from
    // running indefinitely and to ensure encode_tx is dropped before we try to
    // join the encode thread via encode_handle_guard.
    let pump_result = pump_thread
        .join()
        .map_err(|_| SlicerV3Error::LayerPreview("3DAA pump thread panicked".to_string()))?;
    let (_rendered, layer_area_stats, mut perf) = rasterize_result?;
    let pump_stats = pump_result?;

    // Pump thread already dropped encode_tx; join the encode thread to recover
    // png_layers / raw_mask_layers and propagate any encoding errors.
    let (png_layers, raw_mask_layers) = encode_handle_guard.finish()?;

    perf.z_blend_backward_ns = pump_stats.z_blend_backward_ns;
    perf.z_blend_forward_ns = pump_stats.z_blend_forward_ns;
    perf.cross_blend_ns = pump_stats.cross_blend_ns;
    perf.cross_blend_touched_pixels = pump_stats.cross_blend_touched_pixels;
    perf.cross_blend_contributing_layers = pump_stats.cross_blend_contributing_layers;
    perf.post_blur_ns = pump_stats.post_blur_ns;
    perf.encode_dither_ns = pump_stats.dither_ns;
    perf.tail_remap_ns = pump_stats.tail_remap_ns;
    perf.support_merge_ns = pump_stats.support_merge_ns;
    perf.encode_format_ns = enc_format_ns.load(Ordering::Relaxed);
    perf.encode_png_ns = enc_png_ns.load(Ordering::Relaxed);
    perf.encode_thread_wall_ns = enc_wall_ns.load(Ordering::Relaxed);
    perf.daa_post_threads = post_worker_count as u32;
    perf.daa_post_buffer_depth = post_buffer_depth as u32;

    // ── 3DAA pipeline diagnostics (completion) ─────────────────────────────────
    {
        let elapsed_s = pipeline_wall_start.elapsed().as_secs_f64();
        let n = job.total_layers.max(1) as f64;
        let workers = perf.daa_post_threads.max(1) as f64;
        let ms = |ns: u64| ns as f64 / 1_000_000.0;
        let backward_ms = ms(perf.z_blend_backward_ns);
        let forward_ms = ms(perf.z_blend_forward_ns);
        let blur_ms = ms(perf.post_blur_ns);
        let support_ms = ms(perf.support_merge_ns);
        let raster_ms = ms(perf.render_ns);
        let wall_ms = elapsed_s * 1000.0;
        let wall_per_layer = wall_ms / n;
        // EDT CPU time accumulated across all workers (sum, not wall).
        // Divide by workers to estimate per-layer wall-equivalent EDT time.
        let edt_cpu_per_layer = (backward_ms + forward_ms) / n;
        let edt_wall_per_layer = edt_cpu_per_layer / workers;
        let sched_overhead = wall_per_layer - edt_wall_per_layer - blur_ms / n - support_ms / n;
        eprintln!(
            "[3DAA] done {:.2}s | {:.1} l/s | {:.1}ms/layer (wall)",
            elapsed_s,
            n / elapsed_s,
            wall_per_layer,
        );
        eprintln!(
            "[3DAA]   cpu/layer → backward={:.1}ms fwd={:.1}ms blur={:.1}ms support={:.1}ms",
            backward_ms / n,
            forward_ms / n,
            blur_ms / n,
            support_ms / n,
        );
        eprintln!(
            "[3DAA]   workers={} | EDT wall≈{:.1}ms/layer | EDT cpu-util={:.0}% | \
             scheduling+raster overhead≈{:.1}ms/layer",
            workers as u32,
            edt_wall_per_layer,
            edt_wall_per_layer / wall_per_layer * 100.0,
            sched_overhead.max(0.0),
        );
        eprintln!(
            "[3DAA]   raster/layer → cpu={:.1}ms render-wall={:.1}ms avg-parallelism≈{:.1}×",
            raster_ms / n,
            ms(perf.render_wall_ns) / n,
            raster_ms / ms(perf.render_wall_ns).max(1e-9),
        );
        let sweep_ms = ms(pump_stats.callback_sweep_ns);
        let drain_ms = ms(pump_stats.callback_drain_ns);
        eprintln!(
            "[3DAA]   callback/layer → topo-sweep={:.1}ms fwd-to-enc={:.1}ms other={:.1}ms",
            sweep_ms / n,
            drain_ms / n,
            (sched_overhead - sweep_ms / n - drain_ms / n).max(0.0),
        );
        let pump_ms_per_layer = ms(pump_stats.callback_total_ns) / n;
        eprintln!(
            "[3DAA]   pump/layer ≈ {:.1}ms (3DAA pump thread; overlaps with raster)",
            pump_ms_per_layer,
        );
        let ws_actual_max_mb = workspace_max_bytes.load(Ordering::Relaxed) as f64 / 1_000_000.0;
        if ws_actual_max_mb > 0.0 {
            eprintln!(
                "[3DAA]   ws_actual_max≈{:.0}MB/worker (ROI-local, vs. worst-case ceiling)",
                ws_actual_max_mb,
            );
        }
    }
    // ──────────────────────────────────────────────────────────────────────────

    Ok((
        RenderedLayersV3 {
            png_layers,
            raw_mask_layers,
        },
        layer_area_stats,
        perf,
    ))
}

/// Clean-room V3 entry point with full pipeline:
/// parse triangles -> build layer index -> bounded parallel render -> zip archive encode.
pub fn slice_with_progress_v3(
    job: &SliceJobV3,
    on_progress: Option<ProgressCallbackV3>,
    cancel_flag: Option<&AtomicBool>,
) -> Result<SliceArtifactV3, SlicerV3Error> {
    let Some(encoder) = find_encoder(&job.output_format) else {
        return Err(SlicerV3Error::UnsupportedOutput(format!(
            "{} (supported: {})",
            job.output_format,
            supported_output_formats().join(", ")
        )));
    };
    let requires_area_stats = encoder.requires_area_stats();
    let requires_png_layers = encoder.requires_png_layers();
    let requires_raw_mask_layers = encoder.requires_raw_mask_layers();

    let is_3daa = is_vertical_aa_mode(&job.anti_aliasing_mode);

    // Pre-compute Coverage raster job for Vertical2. Doing this before the RLE
    // guard means the streaming path can reuse it without duplication.
    let raster_job_owned = raster_job_for(job);
    let raster_job: &SliceJobV3 = raster_job_owned.as_ref().unwrap_or(job);

    // RLE streaming path — no full-image pixel buffer.
    // Vertical2/3DAA can also stream to RLE by z-blending each layer
    // individually and encoding the result before moving on.
    if !requires_png_layers {
        if let Some(mut rle_enc) = encoder.create_rle_stream_encoder(job)? {
            let total_start = std::time::Instant::now();
            let job_total_layers = job.total_layers;
            // A multi-tank job renders every layer once per tank, so progress is
            // measured in (layer, tank) units, plus one for the finalizing step.
            let progress_slice_units =
                job_total_layers.saturating_mul(job.tank_count.max(1));
            let progress_total = progress_slice_units.saturating_add(1);

            let slicing_progress = on_progress.as_ref().map(|cb| {
                let cb = cb.clone();
                Arc::new(move |update: SliceProgressUpdateV3| {
                    cb(SliceProgressUpdateV3 {
                        done: update.done.min(progress_slice_units),
                        total: progress_total,
                        phase: SliceProgressPhaseV3::Slicing,
                    });
                }) as ProgressCallbackV3
            });

            if job.is_multi_tank() && !rle_enc.supports_multi_tank() {
                return Err(SlicerV3Error::UnsupportedOutput(format!(
                    "{} cannot store per-tank films for a multi-tank job",
                    encoder.output_format()
                )));
            }

            // Block-partitioned RLE path: the encoder wants per-column-window
            // payloads (e.g. GOO V5 half-screen panels) rasterized directly.
            // Multi-tank jobs take the tank path instead: a block carries one film.
            if !is_3daa && !job.is_multi_tank() {
                if let Some(blocks) = rle_enc.rle_blocks(job) {
                    let encode_block_fn = rle_enc.parallel_encode_block_fn();
                    let on_block = |layer: u32,
                                    block: u32,
                                    payload: crate::pipeline::RleBlockPayload|
                     -> Result<(), SlicerV3Error> {
                        match payload {
                            crate::pipeline::RleBlockPayload::Runs(runs) => {
                                rle_enc.consume_rle_block(layer, block, runs)
                            }
                            crate::pipeline::RleBlockPayload::Encoded(bytes) => {
                                rle_enc.store_encoded_block(layer, block, bytes);
                                Ok(())
                            }
                        }
                    };
                    let (layer_area_stats, mut perf) = slice_and_rasterize_rle_blocks_v3(
                        job,
                        &blocks,
                        requires_area_stats,
                        encode_block_fn,
                        on_block,
                        slicing_progress.clone(),
                        cancel_flag,
                    )?;
                    rle_enc.set_area_stats(layer_area_stats);

                    if let Some(cb) = on_progress.as_ref() {
                        cb(SliceProgressUpdateV3 {
                            done: job_total_layers,
                            total: progress_total,
                            phase: SliceProgressPhaseV3::Finalizing,
                        });
                    }

                    let encode_start = std::time::Instant::now();
                    let bytes = rle_enc.finalize_to_bytes()?;

                    if let Some(cb) = on_progress.as_ref() {
                        cb(SliceProgressUpdateV3 {
                            done: progress_total,
                            total: progress_total,
                            phase: SliceProgressPhaseV3::Finalizing,
                        });
                    }

                    perf.archive_encode_ns = encode_start.elapsed().as_nanos() as u64;
                    perf.total_ns = total_start.elapsed().as_nanos() as u64;
                    perf.layers = job.total_layers;

                    return Ok(SliceArtifactV3 { bytes, perf });
                }
            }

            // Parallel-encode path: rasterize + encode PNG in rayon workers.
            let (_rendered_layers, layer_area_stats, mut perf) = if job.is_multi_tank() {
                let mut tank_sink = |layer: u32,
                                     tank: u32,
                                     runs: Vec<crate::rle::RleRun>|
                 -> Result<(), SlicerV3Error> {
                    rle_enc.consume_rle_tank_layer(layer, tank, runs)
                };
                let (stats, tank_perf) = slice_and_rasterize_rle_multi_tank_v3(
                    job,
                    requires_area_stats,
                    &mut tank_sink,
                    slicing_progress,
                    cancel_flag,
                )?;
                (RenderedLayersV3::default(), stats, tank_perf)
            } else if is_3daa {
                // RLE-native perturbation 3DAA: raster emits grayscale RLE,
                // then we apply XY blur, Z blur, LUT, and support merge in
                // streaming order without materializing full-frame masks.
                let rle_enc_cell = std::cell::RefCell::new(rle_enc);
                let parallel_encode_fn = rle_enc_cell.borrow().parallel_encode_fn();
                let mut rle_sink = |idx: u32, runs: Vec<crate::rle::RleRun>| {
                    rle_enc_cell.borrow_mut().consume_rle_layer(idx, runs)
                };
                let mut store_sink = |idx: u32, bytes: Vec<u8>| -> Result<(), SlicerV3Error> {
                    rle_enc_cell.borrow_mut().store_encoded_layer(idx, bytes);
                    Ok(())
                };
                let res = slice_and_rasterize_perturb_3daa_rle_v3(
                    job,
                    requires_area_stats,
                    &mut rle_sink,
                    parallel_encode_fn,
                    Some(&mut store_sink),
                    slicing_progress,
                    cancel_flag,
                );
                rle_enc = rle_enc_cell.into_inner();
                res?
            } else if let Some(encode_fn) = rle_enc.parallel_encode_fn() {
                let mut store_sink = |idx: u32, bytes: Vec<u8>| -> Result<(), SlicerV3Error> {
                    rle_enc.store_encoded_layer(idx, bytes);
                    Ok(())
                };
                slice_and_rasterize_rle_encoded_v3(
                    job,
                    requires_area_stats,
                    encode_fn,
                    &mut store_sink,
                    slicing_progress,
                    cancel_flag,
                )?
            } else {
                let mut rle_sink =
                    |idx: u32, runs: Vec<crate::rle::RleRun>| rle_enc.consume_rle_layer(idx, runs);
                slice_and_rasterize_rle_v3(
                    job,
                    requires_area_stats,
                    &mut rle_sink,
                    slicing_progress,
                    cancel_flag,
                )?
            };

            rle_enc.set_area_stats(layer_area_stats);

            if let Some(cb) = on_progress.as_ref() {
                cb(SliceProgressUpdateV3 {
                    done: progress_slice_units,
                    total: progress_total,
                    phase: SliceProgressPhaseV3::Finalizing,
                });
            }

            let encode_start = std::time::Instant::now();
            let bytes = rle_enc.finalize_to_bytes()?;

            if let Some(cb) = on_progress.as_ref() {
                cb(SliceProgressUpdateV3 {
                    done: progress_total,
                    total: progress_total,
                    phase: SliceProgressPhaseV3::Finalizing,
                });
            }

            perf.archive_encode_ns = encode_start.elapsed().as_nanos() as u64;
            perf.total_ns = total_start.elapsed().as_nanos() as u64;
            perf.layers = job.total_layers;

            return Ok(SliceArtifactV3 { bytes, perf });
        }
    }

    if !is_3daa && !requires_png_layers && requires_raw_mask_layers {
        if let Some(mut stream_encoder) = encoder.create_raw_mask_stream_encoder(job)? {
            let total_start = std::time::Instant::now();
            let job_total_layers = job.total_layers;
            let progress_total = job_total_layers.saturating_add(1);
            let mut raw_mask_sink =
                |layer_index: u32, raw_mask: Vec<u8>, _stats: LayerAreaStatsV3| {
                    stream_encoder.consume_raw_mask_layer(layer_index, raw_mask)
                };

            let slicing_progress = on_progress.as_ref().map(|cb| {
                let cb = cb.clone();
                Arc::new(move |update: SliceProgressUpdateV3| {
                    cb(SliceProgressUpdateV3 {
                        done: update.done.min(job_total_layers),
                        total: progress_total,
                        phase: SliceProgressPhaseV3::Slicing,
                    });
                }) as ProgressCallbackV3
            });

            let (_rendered_layers, _layer_area_stats, mut perf) = slice_and_rasterize_v3(
                job,
                false,
                requires_png_layers,
                false,
                Some(&mut raw_mask_sink),
                slicing_progress,
                cancel_flag,
            )?;

            if let Some(cb) = on_progress.as_ref() {
                cb(SliceProgressUpdateV3 {
                    done: job_total_layers,
                    total: progress_total,
                    phase: SliceProgressPhaseV3::Finalizing,
                });
            }

            let encode_start = std::time::Instant::now();
            let bytes = stream_encoder.finalize_to_bytes()?;

            if let Some(cb) = on_progress.as_ref() {
                cb(SliceProgressUpdateV3 {
                    done: progress_total,
                    total: progress_total,
                    phase: SliceProgressPhaseV3::Finalizing,
                });
            }

            perf.archive_encode_ns = encode_start.elapsed().as_nanos() as u64;
            perf.total_ns = total_start.elapsed().as_nanos() as u64;
            perf.layers = job.total_layers;

            return Ok(SliceArtifactV3 { bytes, perf });
        }
    }

    let total_start = std::time::Instant::now();

    // Multi-tank output only exists on the per-tank RLE path above. Falling back
    // here would print every tank as Tank 1, so refuse instead of guessing.
    if job.is_multi_tank() {
        return Err(SlicerV3Error::UnsupportedOutput(format!(
            "{} needs a multi-tank RLE stream encoder",
            encoder.output_format()
        )));
    }

    // raster_job_owned / raster_job were computed before the RLE guard above.
    let (rendered_layers, layer_area_stats, mut perf) = if is_3daa {
        rasterize_vertical_aa_streaming_v3(
            job,
            raster_job,
            job_triangles(job)?,
            None,
            requires_area_stats,
            requires_png_layers,
            requires_raw_mask_layers,
            None, // on_processed_mask — full-buffer path collects into rendered_layers
            on_progress.clone(),
            cancel_flag,
        )?
    } else {
        slice_and_rasterize_v3(
            raster_job,
            requires_area_stats,
            requires_png_layers,
            requires_raw_mask_layers,
            None,
            on_progress.clone(),
            cancel_flag,
        )?
    };

    let encode_units = encoder
        .estimate_encode_progress_units(&rendered_layers)
        .max(1);
    let progress_total = job.total_layers.saturating_add(encode_units);

    let encode_progress = on_progress.as_ref().map(|cb| {
        let cb = cb.clone();
        move |done: u32, total: u32| {
            let safe_total = total.max(1);
            let clamped_done = done.min(safe_total);
            let normalized =
                ((clamped_done as u64) * (encode_units as u64) / (safe_total as u64)) as u32;
            cb(SliceProgressUpdateV3 {
                done: job.total_layers.saturating_add(normalized),
                total: progress_total,
                phase: SliceProgressPhaseV3::Encoding,
            });
        }
    });

    let encode_start = std::time::Instant::now();
    let bytes = dispatch_encode_by_format(
        job,
        &rendered_layers,
        &layer_area_stats,
        encode_progress.as_ref().map(|cb| cb as &dyn Fn(u32, u32)),
    )?;

    if let Some(cb) = on_progress.as_ref() {
        cb(SliceProgressUpdateV3 {
            done: progress_total,
            total: progress_total,
            phase: SliceProgressPhaseV3::Finalizing,
        });
    }

    perf.archive_encode_ns = encode_start.elapsed().as_nanos() as u64;
    perf.total_ns = total_start.elapsed().as_nanos() as u64;
    perf.layers = job.total_layers;

    Ok(SliceArtifactV3 { bytes, perf })
}

/// Fast raster stage that produces RLE runs per layer — no pixel buffers.
pub fn slice_and_rasterize_rle_v3(
    job: &SliceJobV3,
    compute_area_stats: bool,
    on_rle_layer: impl FnMut(u32, Vec<crate::rle::RleRun>) -> Result<(), SlicerV3Error>,
    on_progress: Option<ProgressCallbackV3>,
    cancel_flag: Option<&AtomicBool>,
) -> Result<(RenderedLayersV3, Vec<LayerAreaStatsV3>, SlicingPerfV3), SlicerV3Error> {
    slice_and_rasterize_rle_v3_from_triangles(
        job,
        job_triangles(job)?,
        None,
        compute_area_stats,
        on_rle_layer,
        on_progress,
        cancel_flag,
    )
}

fn slice_and_rasterize_rle_v3_from_triangles(
    job: &SliceJobV3,
    mut triangles: Vec<Triangle>,
    projected: Option<PixelProjection>,
    compute_area_stats: bool,
    mut on_rle_layer: impl FnMut(u32, Vec<crate::rle::RleRun>) -> Result<(), SlicerV3Error>,
    on_progress: Option<ProgressCallbackV3>,
    cancel_flag: Option<&AtomicBool>,
) -> Result<(RenderedLayersV3, Vec<LayerAreaStatsV3>, SlicingPerfV3), SlicerV3Error> {
    validate_job_triangles(job, triangles.len())?;

    let ssaa_factor = rle_ssaa_factor(job);
    let use_raster_perturbation = is_vertical_aa_mode(&job.anti_aliasing_mode)
        && zaa::use_raster_perturbation(job)
        && job.effective_xy_aa_steps() > 1;
    let blur_radius = if (job.anti_aliasing_mode_is_blur() || use_raster_perturbation)
        && job.blur_brush_radius_px > 0
    {
        effective_xy_blur_radius(job.blur_brush_radius_px.max(1) as usize)
    } else {
        0
    };
    let tail_cure_lut = if blur_radius > 0 || ssaa_factor > 1 {
        job.normalized_tail_cure_lut()
    } else {
        None
    };

    // Build the job that drives the rasterizer.  When SSAA is active we scale
    // the pixel dimensions up by `ssaa_factor` and force the rasterizer into
    // binary mode (AA settings cleared), so the ultra-fast streaming binary RLE
    // engine is used unchanged.  Triangles are NOT copied here — they're
    // projected below at the (potentially super-resolved) raster dimensions.
    let raster_job_owned: Option<SliceJobV3> =
        if ssaa_factor > 1 || (blur_radius > 0 && !use_raster_perturbation) {
            let mut j = job.clone();
            j.vertices_xyz = Vec::new(); // avoid copying potentially-GB mesh data
            j.triangle_indices = Vec::new();
            j.anti_aliasing_level = "Off".to_string();
            j.anti_aliasing_mode = "Coverage".to_string();
            j.blur_brush_radius_px = 0;
            j.minimum_aa_alpha_percent = 0.0;
            if ssaa_factor > 1 {
                j.source_width_px = job.source_width_px.saturating_mul(ssaa_factor as u32);
                j.source_height_px = job.source_height_px.saturating_mul(ssaa_factor as u32);
                j.width_px = job.width_px.saturating_mul(ssaa_factor as u32);
                j.height_px = job.source_height_px;
            }
            Some(j)
        } else {
            None
        };
    let raster_job = raster_job_owned.as_ref().unwrap_or(job);

    project_triangles_if_needed(&mut triangles, raster_job, projected);
    let support_split_model_triangle_count =
        job.support_split_triangle_bounds(triangles.len(), ssaa_factor > 1 || blur_radius > 0);
    eprintln!(
        "[SupportAA] RLE raster partition: enabled={} model_triangles={} support_triangles={} total_triangles={} aa_on_supports={} halo={} mode={} level={}",
        support_split_model_triangle_count.is_some(),
        support_split_model_triangle_count.unwrap_or(triangles.len()),
        support_split_model_triangle_count
            .map(|count| triangles.len().saturating_sub(count))
            .unwrap_or(0),
        triangles.len(),
        job.aa_on_supports,
        job.support_halo_active(),
        job.anti_aliasing_mode,
        job.anti_aliasing_level,
    );
    let index_start = std::time::Instant::now();
    let layer_index = build_layer_index(
        &triangles,
        raster_job.total_layers,
        raster_job.layer_height_mm,
        layer_index_sampling_span(raster_job),
    );
    let index_ns = index_start.elapsed().as_nanos() as u64;

    let super_width = raster_job.effective_render_width_px() as usize;
    let super_height = raster_job.source_height_px as usize;
    let out_width = job.effective_render_width_px() as usize;
    let out_height = job.source_height_px as usize;

    // Wrap on_rle_layer to downsample (if ssaa_factor > 1) and/or blur before
    // forwarding.  When neither applies the closure is a thin pass-through.
    let mut rle_support_merge_ns = 0u64;
    let mut wrapped_on_rle =
        |layer_idx: u32,
         raster_runs: Vec<crate::rle::RleRun>,
         support_raster_runs: Option<Vec<crate::rle::RleRun>>| {
            let downsample_min_alpha_u8 = ssaa_downsample_min_alpha_u8(blur_radius, 0);
            let gray_runs = if ssaa_factor > 1 {
                downsample_binary_rle_to_gray_rle(
                    &raster_runs,
                    super_width,
                    super_height,
                    ssaa_factor,
                    downsample_min_alpha_u8,
                )
            } else {
                raster_runs
            };

            let post_aa_runs = if blur_radius > 0 {
                // Streaming separable box blur: O((2r+1)×width) memory, no full-image allocation.
                let blurred =
                    blur_gray_rle_streaming(&gray_runs, out_width, out_height, blur_radius, 0);
                blurred
            } else {
                gray_runs
            };

            let final_runs = if let Some(lut) = tail_cure_lut.as_ref() {
                remap_gray_rle_with_lut(&post_aa_runs, lut)
            } else {
                post_aa_runs
            };

            let final_runs = if let Some(support_runs) = support_raster_runs.as_ref() {
                let merge_start = std::time::Instant::now();
                let merged = merge_rle_max(final_runs, support_runs);
                rle_support_merge_ns =
                    rle_support_merge_ns.saturating_add(merge_start.elapsed().as_nanos() as u64);
                merged
            } else {
                final_runs
            };

            on_rle_layer(layer_idx, final_runs)
        };

    let (rendered_layers, layer_area_stats, mut perf) = render_layers_rle(
        raster_job,
        &triangles,
        &layer_index,
        compute_area_stats,
        support_split_model_triangle_count,
        &mut wrapped_on_rle,
        on_progress,
        cancel_flag,
    )?;
    perf.index_build_ns = index_ns;
    perf.support_merge_ns = perf.support_merge_ns.saturating_add(rle_support_merge_ns);

    Ok((rendered_layers, layer_area_stats, perf))
}

fn accumulate_perf(total: &mut SlicingPerfV3, part: &SlicingPerfV3) {
    total.index_build_ns = total.index_build_ns.saturating_add(part.index_build_ns);
    total.render_wall_ns = total.render_wall_ns.saturating_add(part.render_wall_ns);
    total.render_ns = total.render_ns.saturating_add(part.render_ns);
    total.z_blend_backward_ns = total
        .z_blend_backward_ns
        .saturating_add(part.z_blend_backward_ns);
    total.z_blend_forward_ns = total
        .z_blend_forward_ns
        .saturating_add(part.z_blend_forward_ns);
    total.cross_blend_ns = total.cross_blend_ns.saturating_add(part.cross_blend_ns);
    total.post_blur_ns = total.post_blur_ns.saturating_add(part.post_blur_ns);
    total.support_merge_ns = total
        .support_merge_ns
        .saturating_add(part.support_merge_ns);
    total.total_ns = total.total_ns.saturating_add(part.total_ns);
}

fn slice_single_tank_rle_layers(
    job: &SliceJobV3,
    triangles: Vec<Triangle>,
    projected: Option<PixelProjection>,
    compute_area_stats: bool,
    on_rle_layer: impl FnMut(u32, Vec<crate::rle::RleRun>) -> Result<(), SlicerV3Error>,
    on_progress: Option<ProgressCallbackV3>,
    cancel_flag: Option<&AtomicBool>,
) -> Result<(Vec<LayerAreaStatsV3>, SlicingPerfV3), SlicerV3Error> {
    if is_vertical_aa_mode(&job.anti_aliasing_mode) {
        let (_, stats, perf) = slice_and_rasterize_perturb_3daa_rle_from_triangles(
            job,
            triangles,
            projected,
            compute_area_stats,
            on_rle_layer,
            None,
            None,
            on_progress,
            cancel_flag,
        )?;
        Ok((stats, perf))
    } else {
        let (_, stats, perf) = slice_and_rasterize_rle_v3_from_triangles(
            job,
            triangles,
            projected,
            compute_area_stats,
            on_rle_layer,
            on_progress,
            cancel_flag,
        )?;
        Ok((stats, perf))
    }
}

fn collect_single_tank_rle_layers(
    job: &SliceJobV3,
    triangles: Vec<Triangle>,
    projected: Option<PixelProjection>,
    compute_area_stats: bool,
    on_progress: Option<ProgressCallbackV3>,
    cancel_flag: Option<&AtomicBool>,
) -> Result<(Vec<Vec<crate::rle::RleRun>>, Vec<LayerAreaStatsV3>, SlicingPerfV3), SlicerV3Error> {
    let mut layers = vec![Vec::new(); job.total_layers as usize];
    let (stats, perf) = slice_single_tank_rle_layers(
        job,
        triangles,
        projected,
        compute_area_stats,
        |layer_idx, runs| {
            if let Some(slot) = layers.get_mut(layer_idx as usize) {
                *slot = runs;
            }
            Ok(())
        },
        on_progress,
        cancel_flag,
    )?;
    Ok((layers, stats, perf))
}

/// Multi-tank RLE stage: every tank is sliced as its own job and its runs are
/// delivered per (layer, tank), tank-major.
///
/// When `aa_preserve_material_boundaries` is enabled and AA produces grayscale
/// output, touching boundaries between materials keep full interior exposure
/// while outside material-to-void boundaries retain AA across XY and Z.
pub fn slice_and_rasterize_rle_multi_tank_v3(
    job: &SliceJobV3,
    compute_area_stats: bool,
    on_rle_tank_layer: impl FnMut(u32, u32, Vec<crate::rle::RleRun>) -> Result<(), SlicerV3Error>,
    on_progress: Option<ProgressCallbackV3>,
    cancel_flag: Option<&AtomicBool>,
) -> Result<(Vec<LayerAreaStatsV3>, SlicingPerfV3), SlicerV3Error> {
    slice_and_rasterize_rle_multi_tank_from_triangles(
        job,
        job_triangles(job)?,
        None,
        compute_area_stats,
        on_rle_tank_layer,
        on_progress,
        cancel_flag,
    )
}

fn slice_and_rasterize_rle_multi_tank_from_triangles(
    job: &SliceJobV3,
    triangles: Vec<Triangle>,
    projected: Option<PixelProjection>,
    compute_area_stats: bool,
    mut on_rle_tank_layer: impl FnMut(
        u32,
        u32,
        Vec<crate::rle::RleRun>,
    ) -> Result<(), SlicerV3Error>,
    on_progress: Option<ProgressCallbackV3>,
    cancel_flag: Option<&AtomicBool>,
) -> Result<(Vec<LayerAreaStatsV3>, SlicingPerfV3), SlicerV3Error> {
    validate_job_triangles(job, triangles.len())?;
    if !job.is_multi_tank() {
        return Err(SlicerV3Error::UnsupportedOutput(
            "multi-tank slicing needs tank_count > 1".to_string(),
        ));
    }

    let tanks = crate::tanks::partition_triangles_by_tank(job, &triangles);
    let total_layers = job.total_layers;
    let mut layer_area_stats = vec![LayerAreaStatsV3::default(); total_layers as usize];
    let mut perf = SlicingPerfV3::default();
    let progress_units = total_layers.saturating_mul(tanks.len() as u32);
    let check_cancel = || {
        if cancel_flag
            .map(|flag| flag.load(Ordering::Relaxed))
            .unwrap_or(false)
        {
            Err(SlicerV3Error::Cancelled)
        } else {
            Ok(())
        }
    };

    if !job.aa_preserve_material_boundaries || !job.model_produces_grayscale_output() {
        for (tank_position, tank) in tanks.iter().enumerate() {
            check_cancel()?;

            let mut tank_job = job.clone();
            tank_job.tank_count = 1;
            tank_job.triangle_tank_index = Vec::new();
            tank_job.vertices_xyz = Vec::new();
            tank_job.triangle_indices = Vec::new();
            // The partition keeps the job's order and supports only ever trail the
            // model triangles, so the per-tank split is a plain count.
            tank_job.model_triangle_count =
                u32::try_from(tank.model_triangle_count).unwrap_or(u32::MAX);
            tank_job.all_triangles_are_supports = job.model_triangle_count > 0
                && tank.model_triangle_count == 0
                && !tank.triangles.is_empty();

            let tank_index = tank.tank;
            let base_done = (tank_position as u32).saturating_mul(total_layers);
            let tank_progress = on_progress.as_ref().map(|callback| {
                let callback = callback.clone();
                Arc::new(move |update: SliceProgressUpdateV3| {
                    callback(SliceProgressUpdateV3 {
                        done: base_done.saturating_add(update.done),
                        total: progress_units,
                        phase: SliceProgressPhaseV3::Slicing,
                    });
                }) as ProgressCallbackV3
            });

            let (tank_stats, tank_perf) = slice_single_tank_rle_layers(
                &tank_job,
                tank.triangles.clone(),
                projected,
                compute_area_stats,
                |layer, runs| on_rle_tank_layer(layer, tank_index, runs),
                tank_progress,
                cancel_flag,
            )?;

            for (index, stats) in tank_stats.iter().enumerate() {
                if let Some(total) = layer_area_stats.get_mut(index) {
                    accumulate_block_stats(total, stats);
                }
            }
            accumulate_perf(&mut perf, &tank_perf);
        }

        perf.layers = total_layers;
        return Ok((layer_area_stats, perf));
    }

    let split_model_tris = job.support_split_triangle_bounds(triangles.len(), true);
    let has_split_supports = split_model_tris.is_some();

    let mut pre_aa_job = job.clone();
    pre_aa_job.tank_count = 1;
    pre_aa_job.triangle_tank_index = Vec::new();
    pre_aa_job.vertices_xyz = Vec::new();
    pre_aa_job.triangle_indices = Vec::new();
    pre_aa_job.model_triangle_count = 0;
    pre_aa_job.all_triangles_are_supports = false;
    pre_aa_job.aa_on_supports = true;
    pre_aa_job.support_halo_enabled = false;
    pre_aa_job.support_halo_radius_px = 0;
    pre_aa_job.support_halo_radius_mm = 0.0;
    pre_aa_job.minimum_aa_alpha_percent = 0.0;
    pre_aa_job.z_blend_minimum_alpha_percent = 0.0;
    pre_aa_job.z_blend_custom_lut = None;
    pre_aa_job.dither_enabled = false;
    pre_aa_job.dither_bit_depth = None;

    let mut binary_job = pre_aa_job.clone();
    binary_job.anti_aliasing_level = "Off".to_string();
    binary_job.anti_aliasing_mode = "Coverage".to_string();
    binary_job.blur_brush_radius_px = 0;
    binary_job.z_blur_radius_layers = 0;

    let total_passes = 1 + 2 * tanks.len() + usize::from(has_split_supports);
    let raster_progress_span = (progress_units * 9 / 10).max(1).min(progress_units);
    let last_progress_done = Arc::new(std::sync::atomic::AtomicU32::new(0));
    let make_pass_progress = |pass_idx: usize| -> Option<ProgressCallbackV3> {
        on_progress.as_ref().map(|callback| {
            let callback = callback.clone();
            let last_done = Arc::clone(&last_progress_done);
            Arc::new(move |update: SliceProgressUpdateV3| {
                let total_pass_layers = (total_passes as u64).saturating_mul(total_layers as u64);
                let completed = (pass_idx as u64)
                    .saturating_mul(total_layers as u64)
                    .saturating_add(update.done.min(total_layers) as u64);
                let scaled = if total_pass_layers == 0 {
                    0
                } else {
                    ((completed * raster_progress_span as u64) / total_pass_layers) as u32
                };
                let monotonic = last_done.fetch_max(scaled, Ordering::Relaxed).max(scaled);
                callback(SliceProgressUpdateV3 {
                    done: monotonic.min(progress_units),
                    total: progress_units,
                    phase: SliceProgressPhaseV3::Slicing,
                });
            }) as ProgressCallbackV3
        })
    };

    check_cancel()?;
    let union_model_tris = if let Some(mtc) = split_model_tris {
        &triangles[..mtc]
    } else {
        &triangles[..]
    };
    let (union_aa, _, union_perf) = collect_single_tank_rle_layers(
        &pre_aa_job,
        union_model_tris.to_vec(),
        projected,
        false,
        make_pass_progress(0),
        cancel_flag,
    )?;
    accumulate_perf(&mut perf, &union_perf);

    let mut tank_binary: Vec<Vec<Vec<crate::rle::RleRun>>> = Vec::with_capacity(tanks.len());
    let mut tank_aa: Vec<Vec<Vec<crate::rle::RleRun>>> = Vec::with_capacity(tanks.len());
    for (tank_pos, tank) in tanks.iter().enumerate() {
        check_cancel()?;
        let model_tris = if has_split_supports {
            &tank.triangles[..tank.model_triangle_count.min(tank.triangles.len())]
        } else {
            &tank.triangles[..]
        };
        let (bin_layers, _, bin_perf) = collect_single_tank_rle_layers(
            &binary_job,
            model_tris.to_vec(),
            projected,
            false,
            make_pass_progress(1 + tank_pos * 2),
            cancel_flag,
        )?;
        accumulate_perf(&mut perf, &bin_perf);
        tank_binary.push(bin_layers);

        check_cancel()?;
        let (aa_layers, tank_stats, aa_perf) = collect_single_tank_rle_layers(
            &pre_aa_job,
            model_tris.to_vec(),
            projected,
            compute_area_stats,
            make_pass_progress(2 + tank_pos * 2),
            cancel_flag,
        )?;
        for (index, stats) in tank_stats.iter().enumerate() {
            if let Some(total) = layer_area_stats.get_mut(index) {
                accumulate_block_stats(total, stats);
            }
        }
        accumulate_perf(&mut perf, &aa_perf);
        tank_aa.push(aa_layers);
    }

    let support_layers = if let Some(mtc) = split_model_tris {
        check_cancel()?;
        let mut support_job = binary_job;
        if job.support_halo_active() {
            support_job.all_triangles_are_supports = true;
            support_job.aa_on_supports = false;
            support_job.support_halo_enabled = job.support_halo_enabled;
            support_job.support_halo_radius_px = job.support_halo_radius_px;
            support_job.support_halo_radius_mm = job.support_halo_radius_mm;
            support_job.support_halo_inverse_scale_percent =
                job.support_halo_inverse_scale_percent;
            support_job.support_halo_max_intensity_percent =
                job.support_halo_max_intensity_percent;
            support_job.support_halo_profile = job.support_halo_profile.clone();
            support_job.support_halo_scope = job.support_halo_scope.clone();
            support_job.support_halo_max_tip_diameter_mm =
                job.support_halo_max_tip_diameter_mm;
            support_job.dither_enabled = job.dither_enabled;
            support_job.dither_bit_depth = job.dither_bit_depth;
            support_job.dither_device_gamma = job.dither_device_gamma;
        }
        let (layers, _, support_perf) = collect_single_tank_rle_layers(
            &support_job,
            triangles[mtc..].to_vec(),
            projected,
            false,
            make_pass_progress(1 + 2 * tanks.len()),
            cancel_flag,
        )?;
        accumulate_perf(&mut perf, &support_perf);
        Some(layers)
    } else {
        None
    };

    let is_3daa = is_vertical_aa_mode(&job.anti_aliasing_mode);
    let tail_cure_lut = job.normalized_tail_cure_lut();
    let dither_palette = if is_3daa {
        job.effective_dither_bit_depth().map(|bit_depth| {
            let active_lut = tail_cure_lut.unwrap_or_else(|| {
                let mut identity = [0u8; 256];
                for (i, v) in identity.iter_mut().enumerate() {
                    *v = i as u8;
                }
                identity
            });
            crate::dither::DitherPaletteV3::new(&active_lut, job.dither_device_gamma, bit_depth)
        })
    } else {
        None
    };
    let width = job.effective_render_width_px() as usize;
    let height = job.source_height_px as usize;

    let mut bin_refs: Vec<&[crate::rle::RleRun]> = Vec::with_capacity(tanks.len());
    let mut aa_refs: Vec<&[crate::rle::RleRun]> = Vec::with_capacity(tanks.len());
    for (tank_pos, tank) in tanks.iter().enumerate() {
        for layer_idx in 0..(total_layers as usize) {
            check_cancel()?;
            bin_refs.clear();
            aa_refs.clear();
            for t in 0..tanks.len() {
                bin_refs.push(&tank_binary[t][layer_idx]);
                aa_refs.push(&tank_aa[t][layer_idx]);
            }

            let mut runs = crate::tanks::combine_tank_boundary_aa_rle(
                &union_aa[layer_idx],
                &bin_refs,
                &aa_refs,
                tank_pos,
            );

            if let Some(ref palette) = dither_palette {
                runs = crate::dither::dither_rle_layer_with_lut_and_gamma(
                    &runs, palette, width, height,
                );
            } else if let Some(ref lut) = tail_cure_lut {
                runs = remap_gray_rle_with_lut(&runs, lut);
            }

            if tank_pos == 0 {
                if let Some(ref supports) = support_layers {
                    let merge_start = std::time::Instant::now();
                    runs = merge_rle_max(runs, &supports[layer_idx]);
                    perf.support_merge_ns = perf.support_merge_ns.saturating_add(
                        merge_start.elapsed().as_nanos().min(u64::MAX as u128) as u64,
                    );
                }
            }

            on_rle_tank_layer(layer_idx as u32, tank.tank, runs)?;

            if let Some(ref cb) = on_progress {
                let emit_step = (tank_pos as u64)
                    .saturating_mul(total_layers as u64)
                    .saturating_add(layer_idx as u64 + 1);
                let tail_span = progress_units.saturating_sub(raster_progress_span) as u64;
                let scaled = raster_progress_span.saturating_add(
                    ((emit_step * tail_span) / (progress_units.max(1) as u64)) as u32,
                );
                let monotonic = last_progress_done
                    .fetch_max(scaled, Ordering::Relaxed)
                    .max(scaled);
                cb(SliceProgressUpdateV3 {
                    done: monotonic.min(progress_units),
                    total: progress_units,
                    phase: SliceProgressPhaseV3::Slicing,
                });
            }
        }
    }

    perf.layers = total_layers;
    Ok((layer_area_stats, perf))
}

/// Accumulate one block's stats into the layer total. Pixel totals/areas and
/// extents merge exactly; component counts are summed, so an island spanning
/// a block seam is counted once per block it touches.
fn accumulate_block_stats(total: &mut LayerAreaStatsV3, part: &LayerAreaStatsV3) {
    if part.total_solid_pixels == 0 {
        return;
    }
    if total.total_solid_pixels == 0 {
        *total = part.clone();
        return;
    }
    total.total_solid_pixels = total.total_solid_pixels.saturating_add(part.total_solid_pixels);
    total.total_solid_area_mm2 += part.total_solid_area_mm2;
    total.largest_area_mm2 = total.largest_area_mm2.max(part.largest_area_mm2);
    total.smallest_area_mm2 = total.smallest_area_mm2.min(part.smallest_area_mm2);
    total.min_x = total.min_x.min(part.min_x);
    total.min_y = total.min_y.min(part.min_y);
    total.max_x = total.max_x.max(part.max_x);
    total.max_y = total.max_y.max(part.max_y);
    total.area_count = total.area_count.saturating_add(part.area_count);
}

/// Block-partitioned RLE raster stage: rasterizes each layer directly as the
/// requested column-window blocks (see `crate::rle::make_rle_block`) and
/// delivers per-(layer, block) payloads in display order — no full-width run
/// stream is ever produced or split. Blur/SSAA post-processing runs per block
/// with a blur-radius halo on interior edges that is cropped afterwards, so
/// pixel values inside every block match the full-width path exactly.
pub fn slice_and_rasterize_rle_blocks_v3(
    job: &SliceJobV3,
    blocks: &[crate::rle::RleBlockSpec],
    compute_area_stats: bool,
    encode_block_fn: Option<
        Arc<
            dyn Fn(u32, u32, &[crate::rle::RleRun]) -> Result<Vec<u8>, SlicerV3Error>
                + Send
                + Sync,
        >,
    >,
    on_block: impl FnMut(u32, u32, crate::pipeline::RleBlockPayload) -> Result<(), SlicerV3Error>,
    on_progress: Option<ProgressCallbackV3>,
    cancel_flag: Option<&AtomicBool>,
) -> Result<(Vec<LayerAreaStatsV3>, SlicingPerfV3), SlicerV3Error> {
    slice_and_rasterize_rle_blocks_from_triangles(
        job,
        job_triangles(job)?,
        None,
        blocks,
        compute_area_stats,
        encode_block_fn,
        on_block,
        on_progress,
        cancel_flag,
    )
}

#[allow(clippy::too_many_arguments)]
fn slice_and_rasterize_rle_blocks_from_triangles(
    job: &SliceJobV3,
    mut triangles: Vec<Triangle>,
    projected: Option<PixelProjection>,
    blocks: &[crate::rle::RleBlockSpec],
    compute_area_stats: bool,
    encode_block_fn: Option<
        Arc<
            dyn Fn(u32, u32, &[crate::rle::RleRun]) -> Result<Vec<u8>, SlicerV3Error>
                + Send
                + Sync,
        >,
    >,
    on_block: impl FnMut(u32, u32, crate::pipeline::RleBlockPayload) -> Result<(), SlicerV3Error>,
    on_progress: Option<ProgressCallbackV3>,
    cancel_flag: Option<&AtomicBool>,
) -> Result<(Vec<LayerAreaStatsV3>, SlicingPerfV3), SlicerV3Error> {
    validate_job_triangles(job, triangles.len())?;

    let ssaa_factor = rle_ssaa_factor(job);
    let use_raster_perturbation = is_vertical_aa_mode(&job.anti_aliasing_mode)
        && zaa::use_raster_perturbation(job)
        && job.effective_xy_aa_steps() > 1;
    let blur_radius = if (job.anti_aliasing_mode_is_blur() || use_raster_perturbation)
        && job.blur_brush_radius_px > 0
    {
        effective_xy_blur_radius(job.blur_brush_radius_px.max(1) as usize)
    } else {
        0
    };
    let tail_cure_lut = if blur_radius > 0 || ssaa_factor > 1 {
        job.normalized_tail_cure_lut()
    } else {
        None
    };

    let total_triangles = triangles.len();
    let support_split_model_triangle_count =
        job.support_split_triangle_bounds(total_triangles, ssaa_factor > 1 || blur_radius > 0);

    let raster_job_owned: Option<SliceJobV3> = if ssaa_factor > 1
        || (blur_radius > 0 && !use_raster_perturbation)
        || support_split_model_triangle_count.is_some()
    {
        let mut j = job.clone();
        j.vertices_xyz = Vec::new();
        j.triangle_indices = Vec::new();
        j.triangle_tank_index = Vec::new();
        j.anti_aliasing_level = "Off".to_string();
        j.anti_aliasing_mode = "Coverage".to_string();
        j.blur_brush_radius_px = 0;
        j.minimum_aa_alpha_percent = 0.0;
        j.aa_on_supports = true;
        j.model_triangle_count = 0;
        j.all_triangles_are_supports = false;
        j.support_halo_enabled = false;
        j.support_halo_radius_px = 0;
        j.support_halo_radius_mm = 0.0;
        if ssaa_factor > 1 {
            j.source_width_px = job.source_width_px.saturating_mul(ssaa_factor as u32);
            j.source_height_px = job.source_height_px.saturating_mul(ssaa_factor as u32);
            j.width_px = job.width_px.saturating_mul(ssaa_factor as u32);
            j.height_px = job.height_px.saturating_mul(ssaa_factor as u32);
        }
        Some(j)
    } else {
        None
    };
    let raster_job = raster_job_owned.as_ref().unwrap_or(job);

    project_triangles_if_needed(&mut triangles, raster_job, projected);
    let index_start = std::time::Instant::now();
    let layer_index = build_layer_index(
        &triangles,
        raster_job.total_layers,
        raster_job.layer_height_mm,
        layer_index_sampling_span(raster_job),
    );
    let index_ns = index_start.elapsed().as_nanos() as u64;

    let super_height = raster_job.source_height_px as usize;
    let out_width = job.effective_render_width_px() as usize;
    let out_height = job.source_height_px as usize;

    // Support geometry is rasterized separately as binary when the split is
    // active (mirrors `rasterize_layer_rle_with_support_split`).
    let support_job: Option<SliceJobV3> = support_split_model_triangle_count.map(|_| {
        let mut sj = raster_job.clone();
        sj.vertices_xyz = Vec::new();
        sj.triangle_indices = Vec::new();
        sj.triangle_tank_index = Vec::new();
        sj.anti_aliasing_level = "Off".to_string();
        sj.anti_aliasing_mode = "Coverage".to_string();
        sj.blur_brush_radius_px = 0;
        sj.minimum_aa_alpha_percent = 100.0;
        sj.aa_on_supports = true;
        sj.model_triangle_count = 0;
        sj.all_triangles_are_supports = false;
        sj.support_halo_enabled = false;
        sj.support_halo_radius_px = 0;
        sj.support_halo_radius_mm = 0.0;
        sj
    });

    let pixel_area_mm2 = ((raster_job.build_width_mm as f64)
        / (raster_job.effective_render_width_px().max(1) as f64))
        * ((raster_job.build_depth_mm as f64) / (raster_job.source_height_px.max(1) as f64));

    let triangles = &triangles;
    let layer_index = &layer_index;
    let raster_job_ref = raster_job;
    let support_job_ref = support_job.as_ref();
    let tail_cure_lut_ref = tail_cure_lut.as_ref();
    let encode_block_fn_ref = encode_block_fn.as_ref();
    let halo_precalc = crate::raster::SupportHaloPrecalc::from_job(job, None);
    let halo_precalc_ref = halo_precalc.as_ref();
    let seam_halo_radius = blur_radius.max(
        halo_precalc_ref
            .map(|p| p.max_rx_px.saturating_add(p.max_tip_dx_px))
            .unwrap_or(0),
    );
    let block_support_merge_ns = AtomicU64::new(0);
    let block_support_merge_ns_ref = &block_support_merge_ns;

    let produce_layer = |layer: u32| -> Result<
        (Vec<crate::pipeline::RleBlockPayload>, LayerAreaStatsV3),
        SlicerV3Error,
    > {
        use crate::pipeline::RleBlockPayload;
        use crate::rle::{crop_rle_columns, make_rle_block};

        let layer_candidates = layer_index.candidates_for_layer(layer);

        let (model_indices, support_indices): (Vec<usize>, Vec<usize>) =
            if let Some(model_tri) = support_split_model_triangle_count {
                let mut model = Vec::with_capacity(layer_candidates.len());
                let mut support = Vec::new();
                for &candidate in layer_candidates {
                    if candidate < model_tri {
                        model.push(candidate);
                    } else {
                        support.push(candidate);
                    }
                }
                (model, support)
            } else {
                (layer_candidates.to_vec(), Vec::new())
            };

        let mut payloads = Vec::with_capacity(blocks.len());
        let mut layer_stats = LayerAreaStatsV3::default();

        for (block_index, block) in blocks.iter().enumerate() {
            let out_start = (block.start_col as usize).min(out_width);
            let out_end = out_start
                .saturating_add(block.width as usize)
                .min(out_width);
            if out_end <= out_start {
                let empty: Vec<crate::rle::RleRun> = Vec::new();
                payloads.push(match encode_block_fn_ref {
                    Some(f) => RleBlockPayload::Encoded(f(layer, block_index as u32, &empty)?),
                    None => RleBlockPayload::Runs(empty),
                });
                continue;
            }

            // Blur and support halo read neighbor columns: over-render interior
            // edges by the max kernel radius, post-process at the widened width,
            // then crop the halo so the seam matches the full-width raster.
            let halo_left = seam_halo_radius.min(out_start);
            let halo_right = seam_halo_radius.min(out_width - out_end);
            let wid_start = out_start - halo_left;
            let wid_w = (out_end + halo_right) - wid_start;

            let raster_block = make_rle_block(
                (wid_start * ssaa_factor) as u32,
                (wid_w * ssaa_factor) as u32,
            );

            let (raster_runs, _) = crate::raster::rasterize_layer_rle_block(
                raster_job_ref,
                triangles,
                &model_indices,
                layer,
                false,
                raster_block,
            );

            let support_raster_runs = match (support_job_ref, support_indices.is_empty()) {
                (Some(sj), false) => Some(
                    crate::raster::rasterize_layer_rle_block(
                        sj,
                        triangles,
                        &support_indices,
                        layer,
                        false,
                        raster_block,
                    )
                    .0,
                ),
                _ => None,
            };

            // Per-block stats over the exact (halo-cropped) raster window,
            // merged with support geometry, in absolute raster-space columns.
            {
                let raster_w = (wid_w * ssaa_factor) as u32;
                let crop_l = (halo_left * ssaa_factor) as u32;
                let crop_r = (halo_right * ssaa_factor) as u32;
                let model_exact = if crop_l > 0 || crop_r > 0 {
                    crop_rle_columns(&raster_runs, raster_w, crop_l, crop_r)
                } else {
                    raster_runs.clone()
                };
                let stats_runs = if let Some(support) = support_raster_runs.as_ref() {
                    let support_exact = if crop_l > 0 || crop_r > 0 {
                        crop_rle_columns(support, raster_w, crop_l, crop_r)
                    } else {
                        support.clone()
                    };
                    merge_rle_max(model_exact, &support_exact)
                } else {
                    model_exact
                };
                let mut stats = crate::raster::recompute_layer_stats_from_rle(
                    &stats_runs,
                    (out_end - out_start) * ssaa_factor,
                    super_height,
                    pixel_area_mm2,
                    compute_area_stats,
                );
                if stats.total_solid_pixels > 0 {
                    stats.min_x += (out_start * ssaa_factor) as i32;
                    stats.max_x += (out_start * ssaa_factor) as i32;
                }
                accumulate_block_stats(&mut layer_stats, &stats);
            }

            // Post-process at the widened width (mirrors `wrapped_on_rle`).
            let downsample_min_alpha_u8 = ssaa_downsample_min_alpha_u8(blur_radius, 0);
            let gray_runs = if ssaa_factor > 1 {
                downsample_binary_rle_to_gray_rle(
                    &raster_runs,
                    wid_w * ssaa_factor,
                    super_height,
                    ssaa_factor,
                    downsample_min_alpha_u8,
                )
            } else {
                raster_runs
            };

            let post_aa_runs = if blur_radius > 0 {
                blur_gray_rle_streaming(&gray_runs, wid_w, out_height, blur_radius, 0)
            } else {
                gray_runs
            };

            let mut final_runs = if let Some(lut) = tail_cure_lut_ref {
                remap_gray_rle_with_lut(&post_aa_runs, lut)
            } else {
                post_aa_runs
            };

            if let Some(support_super) = support_raster_runs.as_ref() {
                let mut support_runs = if ssaa_factor > 1 {
                    downsample_binary_rle_to_gray_rle(
                        support_super,
                        wid_w * ssaa_factor,
                        super_height,
                        ssaa_factor,
                        255,
                    )
                } else {
                    support_super.clone()
                };
                let merge_start = std::time::Instant::now();
                if let Some(precalc) = halo_precalc_ref {
                    support_runs = crate::raster::apply_euclidean_radial_halo_rle_with_precalc(
                        &support_runs,
                        wid_w,
                        out_height,
                        precalc,
                    );
                }
                final_runs = merge_rle_max(final_runs, &support_runs);
                block_support_merge_ns_ref.fetch_add(
                    merge_start.elapsed().as_nanos() as u64,
                    Ordering::Relaxed,
                );
            }

            let final_runs = if halo_left > 0 || halo_right > 0 {
                crop_rle_columns(&final_runs, wid_w as u32, halo_left as u32, halo_right as u32)
            } else {
                final_runs
            };

            payloads.push(match encode_block_fn_ref {
                Some(f) => RleBlockPayload::Encoded(f(layer, block_index as u32, &final_runs)?),
                None => RleBlockPayload::Runs(final_runs),
            });
        }

        Ok((payloads, layer_stats))
    };

    let (layer_area_stats, mut perf) = crate::pipeline::render_layers_rle_blocks(
        job.total_layers,
        produce_layer,
        on_block,
        on_progress,
        cancel_flag,
    )?;
    perf.index_build_ns = index_ns;
    let total_block_support_merge_ns = block_support_merge_ns.load(Ordering::Relaxed);
    perf.render_ns = perf.render_ns.saturating_sub(total_block_support_merge_ns);
    perf.support_merge_ns = perf
        .support_merge_ns
        .saturating_add(total_block_support_merge_ns);

    Ok((layer_area_stats, perf))
}

/// Streaming perturbation-3DAA RLE pipeline.
///
/// The rasterizer emits Z-perturbed grayscale RLE directly.  This function then
/// applies the Aaron-style ordering while staying RLE/row-streamed:
/// per-layer XY blur → bounded symmetric Z blur → LUT/remap → support merge.
// 3DAA Stats: monotonic max update on an atomic.
fn atomic_max(cell: &AtomicUsize, val: usize) {
    let mut cur = cell.load(Ordering::Relaxed);
    while val > cur {
        match cell.compare_exchange_weak(cur, val, Ordering::Relaxed, Ordering::Relaxed) {
            Ok(_) => break,
            Err(prev) => cur = prev,
        }
    }
}

// 3DAA Stats: process resident set size in MB.
//
// Was /proc/self/statm, which exists only on Linux — on macOS and Windows this
// silently reported 0 MB, so the stats line lied on two of the three platforms
// we ship. sysinfo reports the same figure everywhere.
//
// The System is reused: this runs every 32 emitted layers, and building a fresh
// one per call would allocate its way into the very RSS it is measuring.
fn diag_read_rss_mb() -> f64 {
    static SYS: OnceLock<Mutex<sysinfo::System>> = OnceLock::new();
    let Ok(pid) = sysinfo::get_current_pid() else {
        return 0.0;
    };
    let Ok(mut sys) = SYS.get_or_init(|| Mutex::new(sysinfo::System::new())).lock() else {
        return 0.0;
    };
    sys.refresh_processes_specifics(
        sysinfo::ProcessesToUpdate::Some(&[pid]),
        false,
        sysinfo::ProcessRefreshKind::nothing().with_memory(),
    );
    sys.process(pid)
        .map(|proc| proc.memory() as f64 / 1_048_576.0)
        .unwrap_or(0.0)
}

/// Best-effort currently-available physical RAM, in bytes. `None` when the
/// platform can't be queried, so callers fall back to a fixed cap (issue #386).
fn available_ram_bytes() -> Option<u64> {
    // Ask for the RAM figures and nothing else: System::new_all() enumerates
    // every process, disk, network and component on the machine to read one
    // number, and then refresh_memory() went over the memory again.
    let sys = sysinfo::System::new_with_specifics(
        sysinfo::RefreshKind::nothing()
            .with_memory(sysinfo::MemoryRefreshKind::nothing().with_ram()),
    );
    Some(sys.available_memory())
}

/// Counting semaphore bounding charged waiting, collected, queued and active
/// perturbation-3DAA post layers. Each outstanding layer pins ~one more model
/// layer resident (the z-blur window is Arc-shared across neighbours), so an
/// unbounded spawn count is the #386 OOM driver. Acquiring here blocks the single
/// `post_worker` dispatch thread, which propagates backpressure through
/// `post_rx`/`post_tx` up to the rasterizer.
///
/// `max` is adjustable at runtime via [`PostTaskGate::retune`] so the cap can track
/// whichever resource is scarcer: `post_worker_count` sets the floor (keep the post
/// pool fed) while available RAM sets the ceiling. It lives inside the same mutex as
/// the count so cap changes and the acquire predicate can't race (issue #386).
struct GateState {
    count: usize,
    max: usize,
    post_bodies: usize,
    generation: u64,
    input_closed: bool,
    stopped: bool,
    #[cfg(test)]
    wait_observer: Option<mpsc::Sender<()>>,
}

struct PostTaskGate {
    state: std::sync::Mutex<GateState>,
    cv: std::sync::Condvar,
    batching: bool,
}

impl PostTaskGate {
    fn new(max: usize, batching: bool) -> Self {
        Self {
            state: std::sync::Mutex::new(GateState {
                count: 0,
                max: max.max(1),
                post_bodies: 0,
                generation: 0,
                input_closed: false,
                stopped: false,
                #[cfg(test)]
                wait_observer: None,
            }),
            cv: std::sync::Condvar::new(),
            batching,
        }
    }

    fn acquire(self: &Arc<Self>) -> PostTaskPermit {
        let mut s = self.state.lock().unwrap();
        while s.count >= s.max {
            s = self.cv.wait(s).unwrap();
        }
        s.count += 1;
        PostTaskPermit { gate: Arc::clone(self), accounting: None }
    }

    fn try_acquire(self: &Arc<Self>) -> Option<PostTaskPermit> {
        let mut s = self.state.lock().unwrap();
        if s.count >= s.max { return None; }
        s.count += 1;
        Some(PostTaskPermit { gate: Arc::clone(self), accounting: None })
    }

    fn batch_generation(&self) -> Option<(u64, bool)> {
        let s = self.state.lock().unwrap();
        (s.max >= crate::dither::LAYER_DITHER_BATCH && !s.stopped)
            .then_some((s.generation, s.count >= s.max))
    }

    // Slot availability is a separate predicate: release already notifies this
    // condvar, but advancing generation for an empty probe's own permit drop
    // would turn data waiting into a self-notification spin.
    fn wait_for_batch_progress(&self, generation: u64, needs_slot: bool) -> bool {
        let mut s = self.state.lock().unwrap();
        loop {
            if s.post_bodies == 0 || s.max < crate::dither::LAYER_DITHER_BATCH || s.input_closed || s.stopped {
                return false;
            }
            if s.generation != generation || (needs_slot && s.count < s.max) { return true; }
            #[cfg(test)]
            if let Some(observer) = s.wait_observer.take() { let _ = observer.send(()); }
            s = self.cv.wait(s).unwrap();
        }
    }

    fn register_body(self: &Arc<Self>) -> PostTaskBody {
        self.state.lock().unwrap().post_bodies += 1;
        PostTaskBody { gate: Arc::clone(self) }
    }

    fn notify_ready(&self) {
        let mut s = self.state.lock().unwrap();
        s.generation = s.generation.wrapping_add(1);
        drop(s);
        self.cv.notify_one();
    }

    fn close_input(&self) {
        let mut s = self.state.lock().unwrap();
        s.input_closed = true;
        s.stopped |= std::thread::panicking();
        s.generation = s.generation.wrapping_add(1);
        drop(s);
        self.cv.notify_one();
    }

    fn stop_batching(&self) {
        let mut s = self.state.lock().unwrap();
        s.stopped = true;
        s.generation = s.generation.wrapping_add(1);
        drop(s);
        self.cv.notify_one();
    }

    fn release(&self) {
        let mut s = self.state.lock().unwrap();
        s.count = s.count.saturating_sub(1);
        drop(s);
        self.cv.notify_one();
    }

    /// #386 adaptive: preserve the cap formula and first-acquire predicate.
    /// Batching also wakes on shrink so a held partial group can flush below four.
    fn retune(&self, new_max: usize) {
        let new_max = new_max.max(1);
        let mut s = self.state.lock().unwrap();
        if s.max == new_max {
            return;
        }
        let old_max = s.max;
        s.max = new_max;
        if self.batching { s.generation = s.generation.wrapping_add(1); }
        drop(s);
        // Log every real cap change so a future debugger can see when RAM
        // pressure resized the in-flight queue and by how much (issue #386).
        eprintln!("[In-flight Cap] post-task in-flight cap {old_max} -> {new_max}");
        if new_max > old_max || self.batching {
            self.cv.notify_all();
        }
    }
}

/// One queued/executing finalize body, not a worker/CPU occupancy measurement.
/// Construct before spawn; drop after finalize and BEFORE encode/output send.
struct PostTaskBody {
    gate: Arc<PostTaskGate>,
}

impl Drop for PostTaskBody {
    fn drop(&mut self) {
        let mut s = self.gate.state.lock().unwrap();
        s.post_bodies -= 1;
        s.stopped |= std::thread::panicking();
        s.generation = s.generation.wrapping_add(1);
        drop(s);
        self.gate.cv.notify_one();
    }
}

/// Declare before the corresponding sender, so success AND unwind drop that
/// sender before publishing readiness/closure. Only batching creates these.
struct PostInputProgress {
    gate: Arc<PostTaskGate>,
    closes_input: bool,
}

impl Drop for PostInputProgress {
    fn drop(&mut self) {
        if self.closes_input { self.gate.close_input(); } else { self.gate.notify_ready(); }
    }
}

struct PostTaskPermit {
    gate: Arc<PostTaskGate>,
    accounting: Option<(Arc<AtomicUsize>, Arc<AtomicUsize>, usize)>,
}

impl Drop for PostTaskPermit {
    fn drop(&mut self) {
        if let Some((tasks, bytes, task_bytes)) = &self.accounting {
            bytes.fetch_sub(*task_bytes, Ordering::Relaxed);
            tasks.fetch_sub(1, Ordering::Relaxed);
        }
        self.gate.release();
    }
}

pub fn slice_and_rasterize_perturb_3daa_rle_v3(
    job: &SliceJobV3,
    compute_area_stats: bool,
    on_rle_layer: impl FnMut(u32, Vec<crate::rle::RleRun>) -> Result<(), SlicerV3Error>,
    parallel_encode_fn: Option<
        std::sync::Arc<
            dyn Fn(u32, &[crate::rle::RleRun]) -> Result<Vec<u8>, SlicerV3Error> + Send + Sync,
        >,
    >,
    on_encoded_layer: Option<&mut dyn FnMut(u32, Vec<u8>) -> Result<(), SlicerV3Error>>,
    on_progress: Option<ProgressCallbackV3>,
    cancel_flag: Option<&AtomicBool>,
) -> Result<(RenderedLayersV3, Vec<LayerAreaStatsV3>, SlicingPerfV3), SlicerV3Error> {
    slice_and_rasterize_perturb_3daa_rle_from_triangles(
        job,
        job_triangles(job)?,
        None,
        compute_area_stats,
        on_rle_layer,
        parallel_encode_fn,
        on_encoded_layer,
        on_progress,
        cancel_flag,
    )
}

#[allow(clippy::too_many_arguments)]
fn slice_and_rasterize_perturb_3daa_rle_from_triangles(
    job: &SliceJobV3,
    triangles: Vec<Triangle>,
    projected: Option<PixelProjection>,
    compute_area_stats: bool,
    on_rle_layer: impl FnMut(u32, Vec<crate::rle::RleRun>) -> Result<(), SlicerV3Error>,
    parallel_encode_fn: Option<
        Arc<dyn Fn(u32, &[crate::rle::RleRun]) -> Result<Vec<u8>, SlicerV3Error> + Send + Sync>,
    >,
    on_encoded_layer: Option<&mut dyn FnMut(u32, Vec<u8>) -> Result<(), SlicerV3Error>>,
    on_progress: Option<ProgressCallbackV3>,
    cancel_flag: Option<&AtomicBool>,
) -> Result<(RenderedLayersV3, Vec<LayerAreaStatsV3>, SlicingPerfV3), SlicerV3Error> {
    slice_and_rasterize_perturb_3daa_rle_impl(
        job, triangles, projected, compute_area_stats, on_rle_layer, parallel_encode_fn, on_encoded_layer, on_progress, cancel_flag,
        #[cfg(test)] None,
    )
}

#[cfg(test)]
#[derive(Clone, Copy)]
struct PerturbPostTestOptions {
    cap: usize,
    backend: Backend,
}

#[allow(clippy::too_many_arguments)]
fn slice_and_rasterize_perturb_3daa_rle_impl(
    job: &SliceJobV3,
    mut triangles: Vec<Triangle>,
    projected: Option<PixelProjection>,
    compute_area_stats: bool,
    mut on_rle_layer: impl FnMut(u32, Vec<crate::rle::RleRun>) -> Result<(), SlicerV3Error>,
    parallel_encode_fn: Option<Arc<dyn Fn(u32, &[crate::rle::RleRun]) -> Result<Vec<u8>, SlicerV3Error> + Send + Sync>>,
    on_encoded_layer: Option<&mut dyn FnMut(u32, Vec<u8>) -> Result<(), SlicerV3Error>>,
    on_progress: Option<ProgressCallbackV3>,
    cancel_flag: Option<&AtomicBool>,
    #[cfg(test)] test_options: Option<PerturbPostTestOptions>,
) -> Result<(RenderedLayersV3, Vec<LayerAreaStatsV3>, SlicingPerfV3), SlicerV3Error> {
    validate_job_triangles(job, triangles.len())?;

    let mut raster_job = job.clone();
    raster_job.vertices_xyz = Vec::new();
    raster_job.triangle_indices = Vec::new();
    // Keep Vertical2 + zaa_kernel=perturb + AA level intact: those settings are
    // what make rasterize_layer_rle emit the sub-layer grayscale coverage.
    // Only post blur/remap is handled here.
    raster_job.blur_brush_radius_px = 0;
    raster_job.minimum_aa_alpha_percent = 0.0;

    project_triangles_if_needed(&mut triangles, &raster_job, projected);

    let support_split_model_triangle_count =
        job.support_split_triangle_bounds(triangles.len(), true);
    eprintln!(
        "[SupportAA] perturb-3DAA RLE partition: enabled={} model_triangles={} support_triangles={} total_triangles={} aa_on_supports={}",
        support_split_model_triangle_count.is_some(),
        support_split_model_triangle_count.unwrap_or(triangles.len()),
        support_split_model_triangle_count
            .map(|count| triangles.len().saturating_sub(count))
            .unwrap_or(0),
        triangles.len(),
        job.aa_on_supports,
    );

    let index_start = std::time::Instant::now();
    let layer_index = build_layer_index(
        &triangles,
        raster_job.total_layers,
        raster_job.layer_height_mm,
        layer_index_sampling_span(&raster_job),
    );
    let index_ns = index_start.elapsed().as_nanos() as u64;

    let width = raster_job.effective_render_width_px() as usize;
    let height = raster_job.source_height_px as usize;
    let blur_radius = effective_perturb_3daa_rle_xy_blur_radius(job.blur_brush_radius_px as usize);
    let z_blur_radius =
        effective_perturb_3daa_rle_z_blur_radius(job.effective_z_blur_radius_layers());
    let z_blur_weights = perturb_3daa_rle_z_blur_weights(
        z_blur_radius,
        job.z_blur_kernel_is_gaussian(),
        job.z_blur_sigma(),
    );
    let tail_cure_lut = job.normalized_tail_cure_lut();
    let dither_palette = if let Some(bit_depth) = job.effective_dither_bit_depth() {
        let active_lut = job.normalized_tail_cure_lut().unwrap_or_else(|| {
            let mut identity = [0u8; 256];
            for (i, v) in identity.iter_mut().enumerate() {
                *v = i as u8;
            }
            identity
        });
        Some(Arc::new(crate::dither::DitherPaletteV3::new(
            &active_lut,
            job.dither_device_gamma,
            bit_depth,
        )))
    } else {
        None
    };
    let dither_backend = Backend::detected();
    #[cfg(test)]
    let dither_backend = test_options.map_or(dither_backend, |options| options.backend);
    let post_counters = Arc::new(PostStageCounters::default());
    let max_post_threads = choose_3daa_post_threads(width, height, job.total_layers);
    // Preserve the existing >=2-worker policy and capacity calculations. The
    // blocking dispatcher runs on its existing std thread, not a pool worker.
    let post_worker_count = max_post_threads.max(2);

    let post_buffer = z_blur_radius
        .saturating_mul(2)
        .saturating_add(post_worker_count.saturating_mul(2))
        .clamp(4, 128);
    // Bound charged post layers, not batch closures. Four layers per selected
    // post worker admit one complete four-layer group per worker. Retain the
    // existing worker floor and RAM-driven shrink for large model layers.
    //   - DF_3DAA_POST_MAX_INFLIGHT pins the cap and disables adaptation.
    //   - DF_3DAA_RAM_BUDGET_MB forces the RAM budget (emulate a low-RAM box).
    // We start at `default_cap` and shrink toward `budget / max_layer_cost` as the
    // real per-layer window sizes arrive. Divisor is the worst MODEL LAYER seen,
    // not the whole window: with the Arc-shared window, one more in-flight task
    // pins ~one extra model layer resident, not (2·radius+1) of them.
    let gate_floor = post_worker_count.max(1);
    let default_cap = post_worker_count.saturating_mul(4);
    let cap_override = env_override_usize("DF_3DAA_POST_MAX_INFLIGHT");
    #[cfg(test)]
    let cap_override = test_options.map(|options| options.cap).or(cap_override);
    let ram_budget_bytes: u64 = if cap_override.is_some() {
        0 // pinned cap => no adaptation
    } else if let Some(mb) = env_override_usize("DF_3DAA_RAM_BUDGET_MB") {
        (mb as u64).saturating_mul(1024 * 1024)
    } else {
        // Spend at most ~half of currently-free RAM on in-flight z-blur windows.
        available_ram_bytes().map(|a| a / 2).unwrap_or(0)
    };
    let post_max_inflight = cap_override.map(|o| o.max(1)).unwrap_or(default_cap);
    let batch_layers = post_max_inflight >= crate::dither::LAYER_DITHER_BATCH
        && dither_palette.as_deref().is_some_and(|palette| crate::dither::can_batch_layers(palette, dither_backend));
    let post_gate = Arc::new(PostTaskGate::new(post_max_inflight, batch_layers));
    // #386 adaptive: worst model-layer window bytes observed so far (production,
    // survives 3DAA Stats removal). Drives the RAM-aware cap in `dispatch_ready`.
    let post_worst_layer_bytes = Arc::new(AtomicUsize::new(0));
    // 3DAA Stats: logical in-flight Arc-shared window bytes, not unique resident
    // memory or worker/CPU occupancy. Kept per layer through the encode boundary.
    let diag_inflight_tasks = Arc::new(AtomicUsize::new(0));
    let diag_inflight_bytes = Arc::new(AtomicUsize::new(0));
    let diag_peak_inflight_bytes = Arc::new(AtomicUsize::new(0));
    let diag_max_layer_run_bytes = Arc::new(AtomicUsize::new(0));
    let diag_max_out_run_bytes = Arc::new(AtomicUsize::new(0));
    eprintln!(
        "[3DAA Stats] width={width} height={height} z_blur_radius={z_blur_radius} \
         blur_radius={blur_radius} post_worker_count={post_worker_count} \
         post_buffer={post_buffer} max_inflight={post_max_inflight} \
         default_cap={default_cap} gate_floor={gate_floor} \
         ram_budget_mb={} adaptive={} dither={} run_bytes={}",
        ram_budget_bytes / (1024 * 1024),
        ram_budget_bytes > 0,
        dither_palette.is_some(),
        std::mem::size_of::<crate::rle::RleRun>(),
    );
    let (rendered_layers, layer_area_stats, mut perf) = std::thread::scope(
        |scope| -> Result<(RenderedLayersV3, Vec<LayerAreaStatsV3>, SlicingPerfV3), SlicerV3Error> {
            let input_progress = batch_layers.then(|| PostInputProgress { gate: Arc::clone(&post_gate), closes_input: true });
            let (post_tx, post_rx) = mpsc::sync_channel::<PerturbRlePostInput>(post_buffer);
            let (post_out_tx, post_out_rx) =
                mpsc::sync_channel::<PerturbRlePostOutput>(post_buffer);
            let post_counters_worker = Arc::clone(&post_counters);
            // #386 fix: gate moved into the post_worker closure.
            let post_gate_w = Arc::clone(&post_gate);
            // #386 adaptive: worst-layer tracker for the RAM-aware cap.
            let post_worst_layer_bytes_w = Arc::clone(&post_worst_layer_bytes);
            // 3DAA Stats: counters moved into the post_worker closure.
            let diag_inflight_tasks_w = Arc::clone(&diag_inflight_tasks);
            let diag_inflight_bytes_w = Arc::clone(&diag_inflight_bytes);
            let diag_peak_inflight_bytes_w = Arc::clone(&diag_peak_inflight_bytes);
            let diag_max_layer_run_bytes_w = Arc::clone(&diag_max_layer_run_bytes);
            let diag_max_out_run_bytes_w = Arc::clone(&diag_max_out_run_bytes);

            let post_worker = scope.spawn(move || -> Result<(), SlicerV3Error> {
                let mut history: VecDeque<Arc<PerturbRleModelLayer>> =
                    VecDeque::with_capacity(z_blur_radius.saturating_add(1));
                let mut pending: VecDeque<PendingPerturbRleLayer> =
                    VecDeque::with_capacity(z_blur_radius.saturating_add(2));

                let dispatch_ready =
                    |pending: &mut VecDeque<PendingPerturbRleLayer>,
                     history: &mut VecDeque<Arc<PerturbRleModelLayer>>,
                     waiting: &mut Option<(PerturbRlePostInput, PostTaskPermit)>,
                     first_permit: Option<PostTaskPermit>, flushing: bool,
                     input_rx: &mpsc::Receiver<PerturbRlePostInput>,
                     scope: &rayon::Scope<'_>| {
                        // Keep the original blocking first acquisition. Pop each
                        // charged center before refill, preserving radius+1 pending
                        // and radius-sized future/history snapshots while waiting.
                        let mut permit = first_permit.unwrap_or_else(|| post_gate_w.acquire());
                        let mut batch = PerturbRlePostBatch::new();
                        let batch_limit = if batch_layers { crate::dither::LAYER_DITHER_BATCH } else { 1 };
                        loop {
                            let task = take_perturb_rle_post_task(pending, history, z_blur_radius);
                            // Logical Arc-shared window accounting remains per layer.
                            let rr = std::mem::size_of::<crate::rle::RleRun>();
                            let model_run_bytes = task.model.runs.len() * rr;
                            let task_bytes = model_run_bytes
                                + task.history.iter().map(|l| l.runs.len() * rr).sum::<usize>()
                                + task.future.iter().map(|l| l.runs.len() * rr).sum::<usize>()
                                + task.support_runs.as_ref().map(|r| r.len() * rr).unwrap_or(0);
                            atomic_max(&diag_max_layer_run_bytes_w, model_run_bytes);

                            // Preserve #386's existing RAM formula, cap and hard floor.
                            if ram_budget_bytes > 0 {
                                atomic_max(&post_worst_layer_bytes_w, model_run_bytes.max(1));
                                let worst = post_worst_layer_bytes_w.load(Ordering::Relaxed).max(1) as u64;
                                let window_layers = (z_blur_radius as u64) * 2 + 1;
                                let ram_cap = (ram_budget_bytes / worst).saturating_sub(window_layers).max(2) as usize;
                                post_gate_w.retune(ram_cap.min(default_cap));
                            }

                            let now = diag_inflight_bytes_w.fetch_add(task_bytes, Ordering::Relaxed) + task_bytes;
                            diag_inflight_tasks_w.fetch_add(1, Ordering::Relaxed);
                            atomic_max(&diag_peak_inflight_bytes_w, now);
                            permit.accounting = Some((Arc::clone(&diag_inflight_tasks_w), Arc::clone(&diag_inflight_bytes_w), task_bytes));
                            let lane = batch.count;
                            batch.tasks[lane] = Some(task);
                            batch.permits[lane] = Some(permit);
                            batch.count += 1;
                            if batch.count == batch_limit { break; }
                            let Some(next_permit) = extend_perturb_rle_post_batch(
                                pending, input_rx, waiting, &post_gate_w, z_blur_radius, flushing, cancel_flag,
                            ) else { break; };
                            permit = next_permit;
                        }

                        let spawn_batch = |mut batch: PerturbRlePostBatch| {
                            let post_out_tx = post_out_tx.clone();
                            let z_blur_weights = z_blur_weights.clone();
                            let post_counters_worker = Arc::clone(&post_counters_worker);
                            let active_dither = dither_palette.clone();
                            let parallel_encode_fn = parallel_encode_fn.clone();
                            let diag_max_out_run_bytes_t = Arc::clone(&diag_max_out_run_bytes_w);
                            // Count queued bodies before injection, not just running
                            // closures. Encode or a blocked output send is not useful
                            // post-body work and must never keep a partial group held.
                            let body = batch_layers.then(|| post_gate_w.register_body());
                            scope.spawn(move |_| {
                                let mut outputs = if batch.count == crate::dither::LAYER_DITHER_BATCH {
                                    finalize_perturb_rle_post_batch(
                                        &mut batch.tasks, batch.count, z_blur_radius, &z_blur_weights,
                                        tail_cure_lut.as_ref(), active_dither.as_deref(), dither_backend,
                                        width, height, &post_counters_worker,
                                    )
                                } else {
                                    let task = batch.tasks[0].take().expect("single post task should exist");
                                    let output = finalize_perturb_rle_post_layer(
                                        task, z_blur_radius, &z_blur_weights, tail_cure_lut.as_ref(),
                                        active_dither.as_deref(), width, height, &post_counters_worker,
                                    );
                                    [Some(output), None, None, None]
                                };
                                drop(body);
                                for lane in 0..batch.count {
                                    let mut output = outputs[lane].take().expect("post output should exist");
                                    let rr = std::mem::size_of::<crate::rle::RleRun>();
                                    if let Some(ref out_runs) = output.runs {
                                        atomic_max(&diag_max_out_run_bytes_t, out_runs.len() * rr);
                                    }
                                    // Only this layer enters the existing per-worker
                                    // encode stage. Other batch outputs stay charged.
                                    drop(batch.permits[lane].take());
                                    let mut encoded_bytes = None;
                                    let runs = output.runs.take().expect("runs must exist");
                                    if let Some(ref encode_fn) = parallel_encode_fn {
                                        if let Ok(bytes) = encode_fn(output.layer_idx, &runs) { encoded_bytes = Some(bytes); }
                                    }
                                    let final_runs = if parallel_encode_fn.is_some() { drop(runs); None } else { Some(runs) };
                                    let final_output = PerturbRlePostOutput {
                                        layer_idx: output.layer_idx, runs: final_runs, encoded_bytes,
                                    };
                                    let sent = post_out_tx.send(final_output).is_ok();
                                    if !sent { break; }
                                }
                                // RAII releases all unsent layers on sink failure/panic.
                            });
                        };
                        if batch.count == crate::dither::LAYER_DITHER_BATCH {
                            spawn_batch(batch);
                        } else {
                            // Low caps/tails retain the original layer-level pool
                            // parallelism; never serialize two/three scalar chains.
                            for lane in 0..batch.count {
                                let mut single = PerturbRlePostBatch::new();
                                single.tasks[0] = batch.tasks[lane].take();
                                single.permits[0] = batch.permits[lane].take();
                                single.count = 1;
                                spawn_batch(single);
                            }
                        }
                    };

                let pool = ThreadPoolBuilder::new()
                    .num_threads(post_worker_count)
                    .build()
                    .map_err(|err| {
                        SlicerV3Error::LayerPreview(format!(
                            "failed to create perturbation 3DAA RLE post pool: {err}"
                        ))
                    })?;

                // A pool worker's local spawn notification may miss a sleeping
                // peer: Rayon relies on that worker eventually popping its own
                // job. Our dispatcher immediately blocks in gate/channel waits,
                // so keep it on this existing std thread and inject scoped jobs
                // externally. This preserves progress even with a pinned cap=1.
                pool.in_place_scope(move |post_scope| {
                    // Low-cap consumer tests deterministically enforce the
                    // blocking-dispatch placement, rather than relying on races.
                    #[cfg(test)]
                    assert!(rayon::current_thread_index().is_none(), "post dispatcher must not block a Rayon worker");
                    let mut waiting = None;
                    loop {
                        let (input, permit) = if let Some((input, permit)) = waiting.take() {
                            (input, Some(permit))
                        } else {
                            let Ok(input) = post_rx.recv() else { break; };
                            (input, None)
                        };
                        let (model_runs, model_bounds) = input.model_receiver.recv().unwrap();
                        pending.push_back(pending_perturb_rle_input(input, model_runs, model_bounds));
                        if pending.len() > z_blur_radius {
                            dispatch_ready(&mut pending, &mut history, &mut waiting, permit, false, &post_rx, post_scope);
                        }
                    }
                    while !pending.is_empty() {
                        dispatch_ready(&mut pending, &mut history, &mut waiting, None, true, &post_rx, post_scope);
                    }
                });

                drop(post_out_tx);
                Ok(())
            });

            let mut emitted_progress_layers: u32 = 0;
            let mut handle_post_output =
                |output: PerturbRlePostOutput,
                 on_rle_layer: &mut dyn FnMut(
                    u32,
                    Vec<crate::rle::RleRun>,
                ) -> Result<(), SlicerV3Error>,
                 on_encoded_layer: &mut Option<
                    &mut dyn FnMut(u32, Vec<u8>) -> Result<(), SlicerV3Error>,
                >|
                 -> Result<(), SlicerV3Error> {
                    if let Some(bytes) = output.encoded_bytes {
                        if let Some(ref mut sink) = on_encoded_layer {
                            sink(output.layer_idx, bytes)?;
                        } else {
                            return Err(SlicerV3Error::LayerPreview(
                                "missing encoded layer sink for parallel RLE output".to_string(),
                            ));
                        }
                    } else if let Some(runs) = output.runs {
                        on_rle_layer(output.layer_idx, runs)?;
                    }
                    emitted_progress_layers = emitted_progress_layers.saturating_add(1);
                    // 3DAA Stats: periodic memory attribution (every 32 emitted layers).
                    if emitted_progress_layers % 32 == 0 {
                        let mb = 1_048_576.0;
                        eprintln!(
                            "[3DAA Stats] emitted={} RSS={:.0}MB | inflight_tasks={} \
                             inflight_window={:.0}MB peak_window={:.0}MB | \
                             max_layer_runs={:.0}MB max_out_runs={:.0}MB",
                            emitted_progress_layers,
                            diag_read_rss_mb(),
                            diag_inflight_tasks.load(Ordering::Relaxed),
                            diag_inflight_bytes.load(Ordering::Relaxed) as f64 / mb,
                            diag_peak_inflight_bytes.load(Ordering::Relaxed) as f64 / mb,
                            diag_max_layer_run_bytes.load(Ordering::Relaxed) as f64 / mb,
                            diag_max_out_run_bytes.load(Ordering::Relaxed) as f64 / mb,
                        );
                    }
                    if let Some(cb) = on_progress.as_ref() {
                        cb(SliceProgressUpdateV3 {
                            done: emitted_progress_layers.min(job.total_layers),
                            total: job.total_layers,
                            phase: SliceProgressPhaseV3::Slicing,
                        });
                    }
                    Ok(())
                };

            let mut drain_available = |on_rle_layer: &mut dyn FnMut(
                u32,
                Vec<crate::rle::RleRun>,
            ) -> Result<
                (),
                SlicerV3Error,
            >,
                                       on_encoded_layer: &mut Option<
                &mut dyn FnMut(u32, Vec<u8>) -> Result<(), SlicerV3Error>,
            >|
             -> Result<(), SlicerV3Error> {
                loop {
                    match post_out_rx.try_recv() {
                        Ok(output) => handle_post_output(output, on_rle_layer, on_encoded_layer)?,
                        Err(mpsc::TryRecvError::Empty) | Err(mpsc::TryRecvError::Disconnected) => {
                            break;
                        }
                    }
                }
                Ok(())
            };

            let mut on_encoded_layer = on_encoded_layer;
            let mut wrapped = |layer_idx: u32,
                               model_runs: Vec<crate::rle::RleRun>,
                               support_runs: Option<Vec<crate::rle::RleRun>>|
             -> Result<(), SlicerV3Error> {
                let (tx, rx) = std::sync::mpsc::sync_channel::<(
                    Vec<crate::rle::RleRun>,
                    Option<(usize, usize, usize, usize)>,
                )>(1);
                let post_counters_worker = Arc::clone(&post_counters);
                let xy_progress = batch_layers.then(|| PostInputProgress { gate: Arc::clone(&post_gate), closes_input: false });
                rayon::spawn(move || {
                    let _xy_progress = xy_progress;
                    let tx = tx;
                    let result = if blur_radius > 0 {
                        let xy_blur_start = std::time::Instant::now();
                        let res = blur_gray_rle_streaming_3daa_with_bounds(
                            &model_runs,
                            width,
                            height,
                            blur_radius,
                        );
                        post_counters_worker.post_blur_ns.fetch_add(
                            xy_blur_start.elapsed().as_nanos().min(u64::MAX as u128) as u64,
                            Ordering::Relaxed,
                        );
                        res
                    } else {
                        let model_bounds = if z_blur_radius > 0 {
                            nonzero_bounds_from_rle_runs(&model_runs, width, height)
                        } else {
                            None
                        };
                        (model_runs, model_bounds)
                    };
                    let _ = tx.send(result);
                });

                let mut input = Some(PerturbRlePostInput {
                    layer_idx,
                    model_receiver: rx,
                    support_runs,
                });
                loop {
                    drain_available(&mut on_rle_layer, &mut on_encoded_layer)?;
                    match post_tx.try_send(input.take().expect("post input should exist")) {
                        Ok(()) => {
                            if batch_layers { post_gate.notify_ready(); }
                            break;
                        }
                        Err(mpsc::TrySendError::Full(returned_input)) => {
                            input = Some(returned_input);
                            std::thread::yield_now();
                        }
                        Err(mpsc::TrySendError::Disconnected(_)) => {
                            return Err(SlicerV3Error::LayerPreview(
                                "perturbation 3DAA RLE post worker stopped".to_string(),
                            ));
                        }
                    }
                }
                Ok(())
            };

            let render_result = render_layers_rle(
                &raster_job,
                &triangles,
                &layer_index,
                compute_area_stats,
                support_split_model_triangle_count,
                &mut wrapped,
                None,
                cancel_flag,
            );
            drop(wrapped);
            drop(drain_available);
            if batch_layers && render_result.is_err() { post_gate.stop_batching(); }
            drop(post_tx);
            drop(input_progress);

            let final_result = match render_result {
                Ok(rendered) => {
                    for output in post_out_rx {
                        handle_post_output(output, &mut on_rle_layer, &mut on_encoded_layer)?;
                    }
                    Ok(rendered)
                }
                Err(err) => {
                    drop(post_out_rx);
                    Err(err)
                }
            };

            let worker_result = post_worker.join().map_err(|_| {
                SlicerV3Error::LayerPreview(
                    "perturbation 3DAA RLE post worker panicked".to_string(),
                )
            })?;

            worker_result?;
            final_result
        },
    )?;

    perf.index_build_ns = index_ns;
    perf.post_blur_ns = post_counters.post_blur_ns.load(Ordering::Relaxed);
    perf.encode_dither_ns = post_counters.dither_ns.load(Ordering::Relaxed);
    perf.tail_remap_ns = post_counters.tail_remap_ns.load(Ordering::Relaxed);
    perf.support_merge_ns = perf
        .support_merge_ns
        .saturating_add(post_counters.support_merge_ns.load(Ordering::Relaxed));
    perf.daa_post_threads = post_worker_count as u32;
    perf.daa_post_buffer_depth = post_buffer as u32;
    Ok((rendered_layers, layer_area_stats, perf))
}

/// Fast raster stage that encodes RLE runs into layer bytes in parallel rayon workers.
pub fn slice_and_rasterize_rle_encoded_v3(
    job: &SliceJobV3,
    compute_area_stats: bool,
    encode_fn: Arc<
        dyn Fn(u32, &[crate::rle::RleRun]) -> Result<Vec<u8>, SlicerV3Error> + Send + Sync,
    >,
    on_encoded_layer: impl FnMut(u32, Vec<u8>) -> Result<(), SlicerV3Error>,
    on_progress: Option<ProgressCallbackV3>,
    cancel_flag: Option<&AtomicBool>,
) -> Result<(RenderedLayersV3, Vec<LayerAreaStatsV3>, SlicingPerfV3), SlicerV3Error> {
    slice_and_rasterize_rle_encoded_from_triangles(
        job,
        job_triangles(job)?,
        None,
        compute_area_stats,
        encode_fn,
        on_encoded_layer,
        on_progress,
        cancel_flag,
    )
}

#[allow(clippy::too_many_arguments)]
fn slice_and_rasterize_rle_encoded_from_triangles(
    job: &SliceJobV3,
    mut triangles: Vec<Triangle>,
    projected: Option<PixelProjection>,
    compute_area_stats: bool,
    encode_fn: Arc<
        dyn Fn(u32, &[crate::rle::RleRun]) -> Result<Vec<u8>, SlicerV3Error> + Send + Sync,
    >,
    on_encoded_layer: impl FnMut(u32, Vec<u8>) -> Result<(), SlicerV3Error>,
    on_progress: Option<ProgressCallbackV3>,
    cancel_flag: Option<&AtomicBool>,
) -> Result<(RenderedLayersV3, Vec<LayerAreaStatsV3>, SlicingPerfV3), SlicerV3Error> {
    validate_job_triangles(job, triangles.len())?;

    let ssaa_factor = rle_ssaa_factor(job);
    let use_raster_perturbation = is_vertical_aa_mode(&job.anti_aliasing_mode)
        && zaa::use_raster_perturbation(job)
        && job.effective_xy_aa_steps() > 1;
    let blur_radius = if (job.anti_aliasing_mode_is_blur() || use_raster_perturbation)
        && job.blur_brush_radius_px > 0
    {
        effective_xy_blur_radius(job.blur_brush_radius_px.max(1) as usize)
    } else {
        0
    };
    let tail_cure_lut = if blur_radius > 0 || ssaa_factor > 1 {
        job.normalized_tail_cure_lut()
    } else {
        None
    };

    // Build super-resolution raster job when SSAA or blur is active.
    let raster_job_owned: Option<SliceJobV3> =
        if ssaa_factor > 1 || (blur_radius > 0 && !use_raster_perturbation) {
            let mut j = job.clone();
            j.vertices_xyz = Vec::new();
            j.triangle_indices = Vec::new();
            j.anti_aliasing_level = "Off".to_string();
            j.anti_aliasing_mode = "Coverage".to_string();
            j.blur_brush_radius_px = 0;
            j.minimum_aa_alpha_percent = 0.0;
            if ssaa_factor > 1 {
                j.source_width_px = job.source_width_px.saturating_mul(ssaa_factor as u32);
                j.source_height_px = job.source_height_px.saturating_mul(ssaa_factor as u32);
                j.width_px = job.width_px.saturating_mul(ssaa_factor as u32);
                j.height_px = job.source_height_px;
            }
            Some(j)
        } else {
            None
        };
    let raster_job = raster_job_owned.as_ref().unwrap_or(job);

    project_triangles_if_needed(&mut triangles, raster_job, projected);
    let support_split_model_triangle_count =
        job.support_split_triangle_bounds(triangles.len(), ssaa_factor > 1 || blur_radius > 0);
    eprintln!(
        "[SupportAA] encoded-RLE raster partition: enabled={} model_triangles={} support_triangles={} total_triangles={} aa_on_supports={} mode={} level={} blur_radius={} ssaa_factor={}",
        support_split_model_triangle_count.is_some(),
        support_split_model_triangle_count.unwrap_or(triangles.len()),
        support_split_model_triangle_count
            .map(|count| triangles.len().saturating_sub(count))
            .unwrap_or(0),
        triangles.len(),
        job.aa_on_supports,
        job.anti_aliasing_mode,
        job.anti_aliasing_level,
        blur_radius,
        ssaa_factor,
    );
    let index_start = std::time::Instant::now();
    let layer_index = build_layer_index(
        &triangles,
        raster_job.total_layers,
        raster_job.layer_height_mm,
        layer_index_sampling_span(raster_job),
    );
    let index_ns = index_start.elapsed().as_nanos() as u64;

    // When SSAA or blur is active, wrap encode_fn to downsample + blur the
    // super-resolution binary RLE before forwarding to the encoder.  The Arc
    // clone is cheap (reference count bump); the heavy work happens per-layer
    // inside the rayon worker pool.
    //
    // Dithering is skipped when the model has no anti-aliasing (`raw` mode):
    // binary values (0, 255) map directly to the dither target extremes, and
    // support halo already quantizes its grayscale taper via `build_halo_dither_lut`.
    let model_aa_active = ssaa_factor > 1 || blur_radius > 0 || use_raster_perturbation;
    let dither_palette = if let Some(bit_depth) = job
        .effective_dither_bit_depth()
        .filter(|_| model_aa_active)
    {
        let active_lut = job.normalized_tail_cure_lut().unwrap_or_else(|| {
            let mut identity = [0u8; 256];
            for (i, v) in identity.iter_mut().enumerate() {
                *v = i as u8;
            }
            identity
        });
        Some(Arc::new(crate::dither::DitherPaletteV3::new(
            &active_lut,
            job.dither_device_gamma,
            bit_depth,
        )))
    } else {
        None
    };

    // Per-stage timers for the encode closure below.  `png_encode_ns` covers the
    // whole closure, which hides four pre-passes behind one number; these split it.
    let stage_counters = Arc::new(EncodeStageCounters::default());

    let effective_encode_fn: Arc<
        dyn Fn(
                u32,
                &[crate::rle::RleRun],
                Option<&[crate::rle::RleRun]>,
            ) -> Result<Vec<u8>, SlicerV3Error>
            + Send
            + Sync,
    > = if ssaa_factor > 1
        || blur_radius > 0
        || dither_palette.is_some()
        || support_split_model_triangle_count.is_some()
    {
        let super_width = raster_job.effective_render_width_px() as usize;
        let super_height = raster_job.source_height_px as usize;
        let out_width = job.effective_render_width_px() as usize;
        let out_height = job.source_height_px as usize;
        let inner = encode_fn.clone();
        let dither_palette = dither_palette.clone();
        let counters = stage_counters.clone();
        Arc::new(
            move |layer_idx: u32,
                  super_runs: &[crate::rle::RleRun],
                  support_super_runs: Option<&[crate::rle::RleRun]>| {
                let downsample_min_alpha_u8 = ssaa_downsample_min_alpha_u8(blur_radius, 0);
                let gray_runs = if ssaa_factor > 1 {
                    let start = std::time::Instant::now();
                    let downsampled = downsample_binary_rle_to_gray_rle(
                        super_runs,
                        super_width,
                        super_height,
                        ssaa_factor,
                        downsample_min_alpha_u8,
                    );
                    add_elapsed(&counters.ssaa_downsample_ns, start);
                    downsampled
                } else {
                    super_runs.to_vec()
                };

                let post_aa_runs = if blur_radius > 0 {
                    // Streaming separable box blur: O((2r+1)×width) memory, no full-image allocation.
                    let start = std::time::Instant::now();
                    let blurred =
                        blur_gray_rle_streaming(&gray_runs, out_width, out_height, blur_radius, 0);
                    add_elapsed(&counters.blur_ns, start);
                    blurred
                } else {
                    gray_runs
                };

                let final_runs = if let Some(ref palette) = dither_palette {
                    let start = std::time::Instant::now();
                    let dithered = crate::dither::dither_rle_layer_with_lut_and_gamma(
                        &post_aa_runs,
                        palette,
                        out_width,
                        out_height,
                    );
                    add_elapsed(&counters.dither_ns, start);
                    dithered
                } else if let Some(lut) = tail_cure_lut.as_ref() {
                    let start = std::time::Instant::now();
                    let remapped = remap_gray_rle_with_lut(&post_aa_runs, lut);
                    add_elapsed(&counters.dither_ns, start);
                    remapped
                } else {
                    post_aa_runs
                };

                let final_runs = if let Some(support_super_runs) = support_super_runs {
                    let start = std::time::Instant::now();
                    let merged = merge_rle_max(final_runs, support_super_runs);
                    add_elapsed(&counters.support_merge_ns, start);
                    merged
                } else {
                    final_runs
                };

                let start = std::time::Instant::now();
                let encoded = inner(layer_idx, &final_runs);
                add_elapsed(&counters.format_ns, start);
                encoded
            },
        )
    } else {
        let inner = encode_fn.clone();
        let counters = stage_counters.clone();
        Arc::new(move |layer_idx, runs, _support_runs| {
            let start = std::time::Instant::now();
            let encoded = inner(layer_idx, runs);
            add_elapsed(&counters.format_ns, start);
            encoded
        })
    };

    let (rendered_layers, layer_area_stats, mut perf) = render_layers_rle_encoded(
        raster_job,
        &triangles,
        &layer_index,
        compute_area_stats,
        support_split_model_triangle_count,
        effective_encode_fn,
        on_encoded_layer,
        on_progress,
        cancel_flag,
    )?;
    perf.index_build_ns = index_ns;
    stage_counters.apply_to(&mut perf);

    Ok((rendered_layers, layer_area_stats, perf))
}

/// Format-agnostic geometry/index/raster stage that outputs layer PNG bytes.
#[allow(clippy::too_many_arguments)]
fn slice_and_rasterize_v3_from_triangles(
    job: &SliceJobV3,
    mut triangles: Vec<Triangle>,
    projected: Option<PixelProjection>,
    requires_area_stats: bool,
    emit_png_layers: bool,
    emit_raw_mask_layers: bool,
    on_raw_mask_layer: Option<
        &mut dyn FnMut(u32, Vec<u8>, LayerAreaStatsV3) -> Result<(), SlicerV3Error>,
    >,
    on_progress: Option<ProgressCallbackV3>,
    cancel_flag: Option<&AtomicBool>,
) -> Result<(RenderedLayersV3, Vec<LayerAreaStatsV3>, SlicingPerfV3), SlicerV3Error> {
    validate_job_triangles(job, triangles.len())?;
    let tri_count = triangles.len();
    project_triangles_if_needed(&mut triangles, job, projected);
    let index_start = std::time::Instant::now();
    let layer_index = build_layer_index(
        &triangles,
        job.total_layers,
        job.layer_height_mm,
        layer_index_sampling_span(job),
    );
    let index_ns = index_start.elapsed().as_nanos() as u64;
    let tri_mb =
        (tri_count * std::mem::size_of::<crate::geometry::Triangle>()) as f64 / 1_048_576.0;
    eprintln!(
        "[slicer] {} triangles | tri-store={:.0}MB (held for render)",
        tri_count, tri_mb,
    );

    let (rendered_layers, layer_area_stats, mut perf) = render_layers_bounded(
        job,
        &triangles,
        &layer_index,
        requires_area_stats,
        emit_png_layers,
        emit_raw_mask_layers,
        on_raw_mask_layer,
        on_progress,
        cancel_flag,
    )?;
    perf.index_build_ns = index_ns;

    Ok((rendered_layers, layer_area_stats, perf))
}

pub fn slice_and_rasterize_v3(
    job: &SliceJobV3,
    requires_area_stats: bool,
    emit_png_layers: bool,
    emit_raw_mask_layers: bool,
    on_raw_mask_layer: Option<
        &mut dyn FnMut(u32, Vec<u8>, LayerAreaStatsV3) -> Result<(), SlicerV3Error>,
    >,
    on_progress: Option<ProgressCallbackV3>,
    cancel_flag: Option<&AtomicBool>,
) -> Result<(RenderedLayersV3, Vec<LayerAreaStatsV3>, SlicingPerfV3), SlicerV3Error> {
    slice_and_rasterize_v3_from_triangles(
        job,
        job_triangles(job)?,
        None,
        requires_area_stats,
        emit_png_layers,
        emit_raw_mask_layers,
        on_raw_mask_layer,
        on_progress,
        cancel_flag,
    )
}

/// Decode a single 1-based layer preview PNG from an encoded print artifact,
/// dispatching through the registered format plugin by hint or file extension.
pub fn read_layer_preview_png_by_format_hint(
    source_path: &Path,
    layer_number: u32,
    format_hint: &str,
) -> Result<Vec<u8>, SlicerV3Error> {
    let Some(encoder) = find_encoder_by_hint_or_source(format_hint, source_path) else {
        let requested = format_hint.trim();
        let requested_display = if requested.is_empty() {
            source_path
                .extension()
                .and_then(|ext| ext.to_str())
                .map(|ext| format!(".{}", ext.trim_start_matches('.')))
                .unwrap_or_else(|| "(unknown)".to_string())
        } else {
            requested.to_string()
        };

        return Err(SlicerV3Error::UnsupportedOutput(format!(
            "{} (supported: {})",
            requested_display,
            supported_output_formats().join(", ")
        )));
    };

    encoder.read_layer_preview_png(source_path, layer_number)
}

/// Decodes one 1-based layer's per-tank preview PNGs as `(tank_index, png_bytes)`.
pub fn read_layer_preview_tank_pngs_by_format_hint(
    source_path: &Path,
    layer_number: u32,
    format_hint: &str,
) -> Result<Vec<(u32, Vec<u8>)>, SlicerV3Error> {
    let Some(encoder) = find_encoder_by_hint_or_source(format_hint, source_path) else {
        let requested = format_hint.trim();
        let requested_display = if requested.is_empty() {
            source_path
                .extension()
                .and_then(|ext| ext.to_str())
                .map(|ext| format!(".{}", ext.trim_start_matches('.')))
                .unwrap_or_else(|| "(unknown)".to_string())
        } else {
            requested.to_string()
        };

        return Err(SlicerV3Error::UnsupportedOutput(format!(
            "{} (supported: {})",
            requested_display,
            supported_output_formats().join(", ")
        )));
    };

    encoder.read_layer_preview_tank_pngs(source_path, layer_number)
}

/// Encode rendered layers through a registered format encoder.
pub fn dispatch_encode_by_format(
    job: &SliceJobV3,
    rendered_layers: &RenderedLayersV3,
    layer_area_stats: &[LayerAreaStatsV3],
    on_encode_progress: Option<&dyn Fn(u32, u32)>,
) -> Result<Vec<u8>, SlicerV3Error> {
    let Some(encoder) = find_encoder(&job.output_format) else {
        return Err(SlicerV3Error::UnsupportedOutput(format!(
            "{} (supported: {})",
            job.output_format,
            supported_output_formats().join(", ")
        )));
    };
    encoder.encode_container_from_rendered_layers_with_progress(
        job,
        rendered_layers,
        layer_area_stats,
        on_encode_progress,
    )
}

/// Encode rendered layers through a registered format encoder directly to disk.
pub fn dispatch_encode_by_format_to_path(
    job: &SliceJobV3,
    rendered_layers: &RenderedLayersV3,
    layer_area_stats: &[LayerAreaStatsV3],
    output_path: &Path,
    on_encode_progress: Option<&dyn Fn(u32, u32)>,
) -> Result<(), SlicerV3Error> {
    let Some(encoder) = find_encoder(&job.output_format) else {
        return Err(SlicerV3Error::UnsupportedOutput(format!(
            "{} (supported: {})",
            job.output_format,
            supported_output_formats().join(", ")
        )));
    };
    encoder.encode_container_to_path_with_progress(
        job,
        rendered_layers,
        layer_area_stats,
        output_path,
        on_encode_progress,
    )
}

/// Path-oriented entrypoint that writes final archive bytes directly to disk.
///
/// This avoids materializing the final encoded artifact in-memory at the call
/// boundary, reducing bridge and copy overhead in desktop/Tauri flows.
pub fn slice_with_progress_v3_to_path(
    job: &SliceJobV3,
    output_path: &Path,
    on_progress: Option<ProgressCallbackV3>,
    cancel_flag: Option<&AtomicBool>,
) -> Result<SlicingPerfV3, SlicerV3Error> {
    let triangles = job_triangles(job)?;
    slice_to_path(job, triangles, None, output_path, on_progress, cancel_flag)
}

/// [`slice_with_progress_v3_to_path`] for unprojected `triangles`; the job's
/// `vertices_xyz`/`triangle_indices` are ignored.
pub fn slice_with_progress_v3_to_path_from_triangles(
    job: &SliceJobV3,
    triangles: Vec<Triangle>,
    output_path: &Path,
    on_progress: Option<ProgressCallbackV3>,
    cancel_flag: Option<&AtomicBool>,
) -> Result<SlicingPerfV3, SlicerV3Error> {
    slice_to_path(job, triangles, None, output_path, on_progress, cancel_flag)
}

/// [`slice_with_progress_v3_to_path_from_triangles`] for triangles already
/// projected with `PixelProjection::from_job(job)`.
pub fn slice_with_progress_v3_to_path_from_projected_triangles(
    job: &SliceJobV3,
    triangles: Vec<Triangle>,
    output_path: &Path,
    on_progress: Option<ProgressCallbackV3>,
    cancel_flag: Option<&AtomicBool>,
) -> Result<SlicingPerfV3, SlicerV3Error> {
    let projected = Some(PixelProjection::from_job(job));
    slice_to_path(job, triangles, projected, output_path, on_progress, cancel_flag)
}

fn slice_to_path(
    job: &SliceJobV3,
    triangles: Vec<Triangle>,
    projected: Option<PixelProjection>,
    output_path: &Path,
    on_progress: Option<ProgressCallbackV3>,
    cancel_flag: Option<&AtomicBool>,
) -> Result<SlicingPerfV3, SlicerV3Error> {
    validate_job_triangles(job, triangles.len())?;
    let Some(encoder) = find_encoder(&job.output_format) else {
        return Err(SlicerV3Error::UnsupportedOutput(format!(
            "{} (supported: {})",
            job.output_format,
            supported_output_formats().join(", ")
        )));
    };
    let requires_area_stats = encoder.requires_area_stats();
    let requires_png_layers = encoder.requires_png_layers();
    let requires_raw_mask_layers = encoder.requires_raw_mask_layers();

    // 3DAA mode needs full raw masks for all layers so the EDT inter-layer
    // blend pass can run before final container encoding.
    let is_3daa = is_vertical_aa_mode(&job.anti_aliasing_mode);

    // Pre-compute Coverage raster job for Vertical2 (needed by both the
    // streaming RLE path and the full-buffer fallback path below).
    let raster_job_owned = raster_job_for(job);
    let raster_job: &SliceJobV3 = raster_job_owned.as_ref().unwrap_or(job);

    // RLE path: no full-image pixel buffer — fastest for formats like CTBv5.
    if !requires_png_layers {
        if let Some(mut rle_enc) = encoder.create_rle_stream_encoder(job)? {
            let total_start = std::time::Instant::now();
            let job_total_layers = job.total_layers;
            // A multi-tank job renders every layer once per tank, so progress is
            // measured in (layer, tank) units, plus one for the finalizing step.
            let progress_slice_units =
                job_total_layers.saturating_mul(job.tank_count.max(1));
            let progress_total = progress_slice_units.saturating_add(1);

            let slicing_progress = on_progress.as_ref().map(|cb| {
                let cb = cb.clone();
                Arc::new(move |update: SliceProgressUpdateV3| {
                    cb(SliceProgressUpdateV3 {
                        done: update.done.min(progress_slice_units),
                        total: progress_total,
                        phase: SliceProgressPhaseV3::Slicing,
                    });
                }) as ProgressCallbackV3
            });

            if job.is_multi_tank() && !rle_enc.supports_multi_tank() {
                return Err(SlicerV3Error::UnsupportedOutput(format!(
                    "{} cannot store per-tank films for a multi-tank job",
                    encoder.output_format()
                )));
            }

            // Block-partitioned RLE path (disk-streaming twin of the branch
            // in the in-memory encode driver above). Multi-tank takes the tank
            // path instead: a block carries one film.
            if !is_3daa && !job.is_multi_tank() {
                if let Some(blocks) = rle_enc.rle_blocks(job) {
                    let encode_block_fn = rle_enc.parallel_encode_block_fn();
                    let on_block = |layer: u32,
                                    block: u32,
                                    payload: crate::pipeline::RleBlockPayload|
                     -> Result<(), SlicerV3Error> {
                        match payload {
                            crate::pipeline::RleBlockPayload::Runs(runs) => {
                                rle_enc.consume_rle_block(layer, block, runs)
                            }
                            crate::pipeline::RleBlockPayload::Encoded(bytes) => {
                                rle_enc.store_encoded_block(layer, block, bytes);
                                Ok(())
                            }
                        }
                    };
                    let (layer_area_stats, mut perf) = slice_and_rasterize_rle_blocks_from_triangles(
                        job,
                        triangles,
                        projected,
                        &blocks,
                        requires_area_stats,
                        encode_block_fn,
                        on_block,
                        slicing_progress.clone(),
                        cancel_flag,
                    )?;
                    rle_enc.set_area_stats(layer_area_stats);

                    if let Some(cb) = on_progress.as_ref() {
                        cb(SliceProgressUpdateV3 {
                            done: job_total_layers,
                            total: progress_total,
                            phase: SliceProgressPhaseV3::Finalizing,
                        });
                    }

                    let encode_start = std::time::Instant::now();
                    rle_enc.finalize_to_path(output_path)?;

                    if let Some(cb) = on_progress.as_ref() {
                        cb(SliceProgressUpdateV3 {
                            done: progress_total,
                            total: progress_total,
                            phase: SliceProgressPhaseV3::Finalizing,
                        });
                    }

                    perf.archive_encode_ns = encode_start.elapsed().as_nanos() as u64;
                    perf.total_ns = total_start.elapsed().as_nanos() as u64;
                    perf.layers = job.total_layers;

                    return Ok(perf);
                }
            }

            let (_rendered_layers, layer_area_stats, mut perf) = if job.is_multi_tank() {
                let mut tank_sink = |layer: u32,
                                     tank: u32,
                                     runs: Vec<crate::rle::RleRun>|
                 -> Result<(), SlicerV3Error> {
                    rle_enc.consume_rle_tank_layer(layer, tank, runs)
                };
                let (stats, tank_perf) = slice_and_rasterize_rle_multi_tank_from_triangles(
                    job,
                    triangles,
                    projected,
                    requires_area_stats,
                    &mut tank_sink,
                    slicing_progress,
                    cancel_flag,
                )?;
                (RenderedLayersV3::default(), stats, tank_perf)
            } else if is_3daa {
                // RLE-native perturbation 3DAA: raster emits grayscale RLE,
                // then we apply XY blur, Z blur, LUT, and support merge in
                // streaming order without materializing full-frame masks.
                let rle_enc_cell = std::cell::RefCell::new(rle_enc);
                let parallel_encode_fn = rle_enc_cell.borrow().parallel_encode_fn();
                let mut rle_sink = |idx: u32, runs: Vec<crate::rle::RleRun>| {
                    rle_enc_cell.borrow_mut().consume_rle_layer(idx, runs)
                };
                let mut store_sink = |idx: u32, bytes: Vec<u8>| -> Result<(), SlicerV3Error> {
                    rle_enc_cell.borrow_mut().store_encoded_layer(idx, bytes);
                    Ok(())
                };
                let res = slice_and_rasterize_perturb_3daa_rle_from_triangles(
                    job,
                    triangles,
                    projected,
                    requires_area_stats,
                    &mut rle_sink,
                    parallel_encode_fn,
                    Some(&mut store_sink),
                    slicing_progress,
                    cancel_flag,
                );
                rle_enc = rle_enc_cell.into_inner();
                res?
            } else if let Some(encode_fn) = rle_enc.parallel_encode_fn() {
                let mut store_sink = |idx: u32, bytes: Vec<u8>| -> Result<(), SlicerV3Error> {
                    rle_enc.store_encoded_layer(idx, bytes);
                    Ok(())
                };
                slice_and_rasterize_rle_encoded_from_triangles(
                    job,
                    triangles,
                    projected,
                    requires_area_stats,
                    encode_fn,
                    &mut store_sink,
                    slicing_progress,
                    cancel_flag,
                )?
            } else {
                let mut rle_sink =
                    |idx: u32, runs: Vec<crate::rle::RleRun>| rle_enc.consume_rle_layer(idx, runs);
                slice_and_rasterize_rle_v3_from_triangles(
                    job,
                    triangles,
                    projected,
                    requires_area_stats,
                    &mut rle_sink,
                    slicing_progress,
                    cancel_flag,
                )?
            };

            rle_enc.set_area_stats(layer_area_stats);

            if let Some(cb) = on_progress.as_ref() {
                cb(SliceProgressUpdateV3 {
                    done: job_total_layers,
                    total: progress_total,
                    phase: SliceProgressPhaseV3::Finalizing,
                });
            }

            let encode_start = std::time::Instant::now();
            rle_enc.finalize_to_path(output_path)?;

            if let Some(cb) = on_progress.as_ref() {
                cb(SliceProgressUpdateV3 {
                    done: progress_total,
                    total: progress_total,
                    phase: SliceProgressPhaseV3::Finalizing,
                });
            }

            perf.archive_encode_ns = encode_start.elapsed().as_nanos() as u64;
            perf.total_ns = total_start.elapsed().as_nanos() as u64;
            perf.layers = job.total_layers;

            return Ok(perf);
        }
    }

    if !is_3daa && !requires_png_layers && requires_raw_mask_layers {
        if let Some(mut stream_encoder) = encoder.create_raw_mask_stream_encoder(job)? {
            let total_start = std::time::Instant::now();
            let job_total_layers = job.total_layers;
            let progress_total = job_total_layers.saturating_add(1);
            let mut raw_mask_sink =
                |layer_index: u32, raw_mask: Vec<u8>, _stats: LayerAreaStatsV3| {
                    stream_encoder.consume_raw_mask_layer(layer_index, raw_mask)
                };

            let slicing_progress = on_progress.as_ref().map(|cb| {
                let cb = cb.clone();
                Arc::new(move |update: SliceProgressUpdateV3| {
                    cb(SliceProgressUpdateV3 {
                        done: update.done.min(job_total_layers),
                        total: progress_total,
                        phase: SliceProgressPhaseV3::Slicing,
                    });
                }) as ProgressCallbackV3
            });

            let (_rendered_layers, _layer_area_stats, mut perf) = slice_and_rasterize_v3_from_triangles(
                job,
                triangles,
                projected,
                false,
                requires_png_layers,
                false,
                Some(&mut raw_mask_sink),
                slicing_progress,
                cancel_flag,
            )?;

            if let Some(cb) = on_progress.as_ref() {
                cb(SliceProgressUpdateV3 {
                    done: job_total_layers,
                    total: progress_total,
                    phase: SliceProgressPhaseV3::Finalizing,
                });
            }

            let encode_start = std::time::Instant::now();
            stream_encoder.finalize_to_path(output_path)?;

            if let Some(cb) = on_progress.as_ref() {
                cb(SliceProgressUpdateV3 {
                    done: progress_total,
                    total: progress_total,
                    phase: SliceProgressPhaseV3::Finalizing,
                });
            }

            perf.archive_encode_ns = encode_start.elapsed().as_nanos() as u64;
            perf.total_ns = total_start.elapsed().as_nanos() as u64;
            perf.layers = job.total_layers;

            return Ok(perf);
        }
    }

    let total_start = std::time::Instant::now();

    // Multi-tank output only exists on the per-tank RLE path above. Falling back
    // here would print every tank as Tank 1, so refuse instead of guessing.
    if job.is_multi_tank() {
        return Err(SlicerV3Error::UnsupportedOutput(format!(
            "{} needs a multi-tank RLE stream encoder",
            encoder.output_format()
        )));
    }

    // raster_job_owned / raster_job were computed before the RLE guard above.
    let (rendered_layers, layer_area_stats, mut perf) = if is_3daa {
        rasterize_vertical_aa_streaming_v3(
            job,
            raster_job,
            triangles,
            projected,
            requires_area_stats,
            requires_png_layers,
            requires_raw_mask_layers,
            None, // on_processed_mask — full-buffer path collects into rendered_layers
            on_progress.clone(),
            cancel_flag,
        )?
    } else {
        slice_and_rasterize_v3_from_triangles(
            raster_job,
            triangles,
            projected,
            requires_area_stats,
            requires_png_layers,
            requires_raw_mask_layers,
            None,
            on_progress.clone(),
            cancel_flag,
        )?
    };

    let encode_units = encoder
        .estimate_encode_progress_units(&rendered_layers)
        .max(1);
    let progress_total = job.total_layers.saturating_add(encode_units);

    let encode_progress = on_progress.as_ref().map(|cb| {
        let cb = cb.clone();
        move |done: u32, total: u32| {
            let safe_total = total.max(1);
            let clamped_done = done.min(safe_total);
            let normalized =
                ((clamped_done as u64) * (encode_units as u64) / (safe_total as u64)) as u32;
            cb(SliceProgressUpdateV3 {
                done: job.total_layers.saturating_add(normalized),
                total: progress_total,
                phase: SliceProgressPhaseV3::Encoding,
            });
        }
    });

    let encode_start = std::time::Instant::now();
    dispatch_encode_by_format_to_path(
        job,
        &rendered_layers,
        &layer_area_stats,
        output_path,
        encode_progress.as_ref().map(|cb| cb as &dyn Fn(u32, u32)),
    )?;

    if let Some(cb) = on_progress.as_ref() {
        cb(SliceProgressUpdateV3 {
            done: progress_total,
            total: progress_total,
            phase: SliceProgressPhaseV3::Finalizing,
        });
    }

    perf.archive_encode_ns = encode_start.elapsed().as_nanos() as u64;
    perf.total_ns = total_start.elapsed().as_nanos() as u64;
    perf.layers = job.total_layers;

    Ok(perf)
}

impl From<zip::result::ZipError> for SlicerV3Error {
    fn from(value: zip::result::ZipError) -> Self {
        Self::Zip(value.to_string())
    }
}

impl From<std::io::Error> for SlicerV3Error {
    fn from(value: std::io::Error) -> Self {
        Self::Zip(value.to_string())
    }
}

impl From<serde_json::Error> for SlicerV3Error {
    fn from(value: serde_json::Error) -> Self {
        Self::Json(value.to_string())
    }
}

#[allow(dead_code)]
fn _empty_perf() -> SlicingPerfV3 {
    SlicingPerfV3::default()
}

#[cfg(test)]
mod tests {
    use super::ssaa_downsample_min_alpha_u8;
    use crate::rle::expand_rle_to_mask;
    use crate::types::SliceJobV3;
    use super::{
        Backend, BoundedBinaryMask, BoundedGrayMask, DenseZBlur, PendingLayer,
        PerturbRleModelLayer, PostProcessedLayer, RleZBlur, ZBlurHistoryLayer,
    };
    use std::collections::VecDeque;
    use std::sync::Arc;

    fn layer_simd_test_job() -> SliceJobV3 {
        let mut job = base_perturb_3daa_rle_test_job();
        job.total_layers = 9;
        job.source_width_px = 65;
        job.width_px = 65;
        job.source_height_px = 17;
        job.height_px = 17;
        job.build_width_mm = 65.0;
        job.build_depth_mm = 17.0;
        job.blur_brush_radius_px = 2;
        job.z_blur_radius_layers = 2;
        job.dither_enabled = true;
        job.dither_bit_depth = Some(3);
        job.model_triangle_count = 12;
        push_box(&mut job.vertices_xyz, &mut job.triangle_indices, 0.0, 0.0, 0.25, 8.25, 12.3, 7.7);
        push_box(&mut job.vertices_xyz, &mut job.triangle_indices, 20.0, 0.0, 0.0, 9.0, 3.0, 3.0);
        job
    }

    fn layer_simd_consumer_masks(job: &SliceJobV3, cap: usize, backend: Backend, encoded: bool) -> Vec<Vec<u8>> {
        let progress = Arc::new(std::sync::Mutex::new(Vec::new()));
        let recorded = Arc::clone(&progress);
        let on_progress: crate::types::ProgressCallbackV3 = Arc::new(move |update| {
            recorded.lock().unwrap().push((update.done, update.total));
        });
        let mut masks = vec![None; job.total_layers as usize];
        let pixels = job.width_px as usize * job.height_px as usize;
        if encoded {
            let encoder = Arc::new(move |_index, runs: &[crate::rle::RleRun]| Ok(expand_rle_to_mask(runs, pixels)));
            let mut sink = |index: u32, bytes| {
                assert!(masks[index as usize].replace(bytes).is_none());
                Ok(())
            };
            super::slice_and_rasterize_perturb_3daa_rle_impl(
                job, super::job_triangles(job).unwrap(), None, false, |_, _| panic!("encoded routing must not call the RLE sink"),
                Some(encoder), Some(&mut sink), Some(on_progress), None,
                Some(super::PerturbPostTestOptions { cap, backend }),
            ).unwrap();
        } else {
            super::slice_and_rasterize_perturb_3daa_rle_impl(
                job, super::job_triangles(job).unwrap(), None, false, |index, runs| {
                    assert!(masks[index as usize].replace(expand_rle_to_mask(&runs, pixels)).is_none());
                    Ok(())
                }, None, None, Some(on_progress), None,
                Some(super::PerturbPostTestOptions { cap, backend }),
            ).unwrap();
        }
        assert_eq!(*progress.lock().unwrap(), (1..=job.total_layers).map(|done| (done, job.total_layers)).collect::<Vec<_>>());
        masks.into_iter().map(|mask| mask.expect("every layer must reach its consumer")).collect()
    }

    #[test]
    fn layer_simd_pipeline_matches_scalar_and_reports_progress_under_low_caps() {
        let job = layer_simd_test_job();
        let expected = layer_simd_consumer_masks(&job, 1, Backend::Scalar, false);
        for backend in Backend::supported_for_tests() {
            for cap in 1..=5 {
                for encoded in [false, true] {
                    assert_eq!(layer_simd_consumer_masks(&job, cap, backend, encoded), expected, "cap={cap} backend={backend:?} encoded={encoded}");
                }
            }
        }
    }

    #[test]
    fn layer_simd_pipeline_slow_sink_preserves_progress_past_channel_capacity() {
        let mut job = layer_simd_test_job();
        job.total_layers = 257; // exceeds even the existing maximum channel depth (128)
        job.vertices_xyz.clear();
        job.triangle_indices.clear();
        push_box(&mut job.vertices_xyz, &mut job.triangle_indices, 0.0, 0.0, 0.25, 257.0, 12.3, 7.7);
        push_box(&mut job.vertices_xyz, &mut job.triangle_indices, 20.0, 0.0, 0.0, 257.0, 3.0, 3.0);
        let expected = layer_simd_consumer_masks(&job, 1, Backend::Scalar, false);
        for cap in 1..=4 {
            let progress = Arc::new(std::sync::Mutex::new(Vec::new()));
            let recorded = Arc::clone(&progress);
            let callback: crate::types::ProgressCallbackV3 = Arc::new(move |update| {
                recorded.lock().unwrap().push((update.done, update.total));
            });
            let mut masks = vec![None; job.total_layers as usize];
            let pixels = job.width_px as usize * job.height_px as usize;
            super::slice_and_rasterize_perturb_3daa_rle_impl(
                &job, super::job_triangles(&job).unwrap(), None, false, |index, runs| {
                    std::thread::sleep(std::time::Duration::from_millis(1));
                    assert!(masks[index as usize].replace(expand_rle_to_mask(&runs, pixels)).is_none());
                    Ok(())
                }, None, None, Some(callback), None,
                Some(super::PerturbPostTestOptions { cap, backend: Backend::detected() }),
            ).unwrap();
            assert_eq!(*progress.lock().unwrap(), (1..=job.total_layers).map(|done| (done, job.total_layers)).collect::<Vec<_>>());
            assert_eq!(masks.into_iter().map(Option::unwrap).collect::<Vec<_>>(), expected);
        }
    }

    #[test]
    fn layer_simd_pipeline_sink_failure_and_cancellation_finish_under_low_caps() {
        let job = layer_simd_test_job();
        for cap in 1..=4 {
            let cancel = std::sync::atomic::AtomicBool::new(false);
            let mut arrivals = 0;
            let result = super::slice_and_rasterize_perturb_3daa_rle_impl(
                &job, super::job_triangles(&job).unwrap(), None, false, |_, _| {
                    arrivals += 1;
                    cancel.store(true, std::sync::atomic::Ordering::Relaxed);
                    Err(super::SlicerV3Error::Cancelled)
                }, None, None, None, Some(&cancel),
                Some(super::PerturbPostTestOptions { cap, backend: Backend::detected() }),
            );
            assert!(matches!(result, Err(super::SlicerV3Error::Cancelled)));
            assert_eq!(arrivals, 1);
            let encoder = Arc::new(|_, _runs: &[crate::rle::RleRun]| Ok(vec![1u8]));
            let mut sink = |_, _| Err(super::SlicerV3Error::LayerPreview("consumer rejected layer".into()));
            let result = super::slice_and_rasterize_perturb_3daa_rle_impl(
                &job, super::job_triangles(&job).unwrap(), None, false, |_, _| panic!("encoded routing must not call the RLE sink"),
                Some(encoder), Some(&mut sink), None, None,
                Some(super::PerturbPostTestOptions { cap, backend: Backend::detected() }),
            );
            assert!(matches!(result, Err(super::SlicerV3Error::LayerPreview(message)) if message == "consumer rejected layer"));
        }
    }

    #[test]
    fn layer_simd_ready_collection_forms_four_and_preserves_exact_z_neighbors() {
        for cap in 1..=4 {
            let gate = Arc::new(super::PostTaskGate::new(cap, true));
            let (tx, rx) = std::sync::mpsc::sync_channel(7);
            for index in 0..7 {
                let (model_tx, model_receiver) = std::sync::mpsc::sync_channel(1);
                model_tx.send((vec![crate::rle::RleRun { value: index as u8 + 1, length: 15 }], Some((0, 4, 0, 2)))).unwrap();
                tx.send(super::PerturbRlePostInput { layer_idx: index, model_receiver, support_runs: None }).unwrap();
            }
            drop(tx);
            let mut pending = VecDeque::new();
            for _ in 0..3 {
                let input = rx.recv().unwrap();
                let (runs, bounds) = input.model_receiver.recv().unwrap();
                pending.push_back(super::pending_perturb_rle_input(input, runs, bounds));
            }
            let mut history = VecDeque::new();
            let mut waiting = None;
            let mut permit = gate.acquire();
            let mut batch = super::PerturbRlePostBatch::new();
            loop {
                let task = super::take_perturb_rle_post_task(&mut pending, &mut history, 2);
                assert!(task.history.len() <= 2 && task.future.len() == 2);
                for (offset, neighbor) in task.future.iter().enumerate() { assert_eq!(neighbor.runs[0].value, task.layer_idx as u8 + offset as u8 + 2); }
                for (offset, neighbor) in task.history.iter().rev().enumerate() { assert_eq!(neighbor.runs[0].value, task.layer_idx as u8 - offset as u8); }
                batch.tasks[batch.count] = Some(task);
                batch.permits[batch.count] = Some(permit);
                batch.count += 1;
                assert_eq!(pending.len(), 2);
                if batch.count == 4 { break; }
                let Some(next) = super::try_extend_perturb_rle_post_batch(&mut pending, &rx, &mut waiting, &gate, 2, false) else { break; };
                permit = next;
            }
            assert_eq!(batch.count, cap);
            assert_eq!(gate.state.lock().unwrap().count, cap);
            let palette = crate::dither::DitherPaletteV3::new(&std::array::from_fn(|i| i as u8), 2.2, 3);
            let expected: Vec<_> = batch.tasks[..batch.count].iter().map(|task| {
                let task = task.as_ref().unwrap();
                let gray = super::apply_z_weighted_blur_to_rle_layer(&task.model, &task.history, &task.future, 2, &[1; 5], 5, 3);
                crate::dither::dither_rle_layer_with_lut_and_gamma(&gray, &palette, 5, 3)
            }).collect();
            let outputs = super::finalize_perturb_rle_post_batch(&mut batch.tasks, batch.count, 2, &[1; 5], None, Some(&palette), Backend::detected(), 5, 3, &super::PostStageCounters::default());
            for (lane, expected) in expected.into_iter().enumerate() { assert_eq!(outputs[lane].as_ref().unwrap().runs.as_ref().unwrap(), &expected); }
            drop(outputs);
            drop(batch);
            assert_eq!(gate.state.lock().unwrap().count, 0);
        }
    }

    #[test]
    fn layer_simd_unfinished_receiver_and_group_unwind_keep_permits_bounded() {
        let gate = Arc::new(super::PostTaskGate::new(4, true));
        let first = gate.acquire();
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        let (_model_tx, model_receiver) = std::sync::mpsc::sync_channel(1);
        tx.send(super::PerturbRlePostInput { layer_idx: 1, model_receiver, support_runs: None }).unwrap();
        let mut pending = VecDeque::new();
        let mut waiting = None;
        assert!(super::try_extend_perturb_rle_post_batch(&mut pending, &rx, &mut waiting, &gate, 0, false).is_none());
        assert!(pending.is_empty() && waiting.is_some());
        assert_eq!(gate.state.lock().unwrap().count, 2);
        gate.retune(1);
        assert!(gate.try_acquire().is_none());
        drop(first);
        assert_eq!(gate.state.lock().unwrap().count, 1);
        drop(waiting);
        assert_eq!(gate.state.lock().unwrap().count, 0);
        let unwind_gate = Arc::clone(&gate);
        let result = std::panic::catch_unwind(move || {
            let mut batch = super::PerturbRlePostBatch::new();
            batch.permits[0] = Some(unwind_gate.acquire());
            panic!("consumer unwind");
        });
        assert!(result.is_err());
        assert_eq!(gate.state.lock().unwrap().count, 0);
    }

    fn queue_aware_wait_signal(gate: &super::PostTaskGate) -> std::sync::mpsc::Receiver<()> {
        let (tx, rx) = std::sync::mpsc::channel();
        gate.state.lock().unwrap().wait_observer = Some(tx);
        rx
    }

    fn queue_aware_ready_input(index: u32) -> super::PerturbRlePostInput {
        let (tx, model_receiver) = std::sync::mpsc::sync_channel(1);
        tx.send((vec![crate::rle::RleRun { value: index as u8 + 1, length: 15 }], Some((0, 4, 0, 2)))).unwrap();
        super::PerturbRlePostInput { layer_idx: index, model_receiver, support_runs: None }
    }

    #[test]
    fn queue_aware_partial_waits_for_input_and_xy_notifications_then_forms_four() {
        let gate = Arc::new(super::PostTaskGate::new(8, true));
        let _body_permit = gate.acquire();
        let body = gate.register_body();
        let first = gate.acquire();
        let (tx, rx) = std::sync::mpsc::sync_channel(3);
        let first_wait = queue_aware_wait_signal(&gate);
        std::thread::scope(|scope| {
            let worker_gate = Arc::clone(&gate);
            let worker = scope.spawn(move || {
                let input = queue_aware_ready_input(0);
                let (runs, bounds) = input.model_receiver.recv().unwrap();
                let mut pending = VecDeque::from([super::pending_perturb_rle_input(input, runs, bounds)]);
                let mut history = VecDeque::new();
                let mut waiting = None;
                let mut batch = super::PerturbRlePostBatch::new();
                let mut permit = first;
                loop {
                    batch.tasks[batch.count] = Some(super::take_perturb_rle_post_task(&mut pending, &mut history, 0));
                    batch.permits[batch.count] = Some(permit);
                    batch.count += 1;
                    if batch.count == 4 { break; }
                    permit = super::extend_perturb_rle_post_batch(&mut pending, &rx, &mut waiting, &worker_gate, 0, false, None)
                        .expect("useful body keeps the partial group held");
                }
                assert!(pending.is_empty() && history.is_empty() && waiting.is_none());
                batch
            });
            first_wait.recv().unwrap();
            assert_eq!(gate.state.lock().unwrap().count, 2, "first partial remains charged while input is absent");
            let xy_wait = queue_aware_wait_signal(&gate);
            let (model_tx, model_receiver) = std::sync::mpsc::sync_channel(1);
            tx.send(super::PerturbRlePostInput { layer_idx: 1, model_receiver, support_runs: None }).unwrap();
            gate.notify_ready();
            xy_wait.recv().unwrap();
            assert_eq!(gate.state.lock().unwrap().count, 3, "only one unfinished XY input owns an extra permit");
            model_tx.send((vec![crate::rle::RleRun { value: 2, length: 15 }], Some((0, 4, 0, 2)))).unwrap();
            tx.send(queue_aware_ready_input(2)).unwrap();
            tx.send(queue_aware_ready_input(3)).unwrap();
            gate.notify_ready();
            let batch = worker.join().unwrap();
            assert_eq!(batch.count, 4);
            assert_eq!(batch.tasks.iter().map(|task| task.as_ref().unwrap().layer_idx).collect::<Vec<_>>(), vec![0, 1, 2, 3]);
            assert_eq!(gate.state.lock().unwrap().count, 5);
            drop(batch);
        });
        drop(body);
        assert_eq!(gate.state.lock().unwrap().count, 1);
    }

    #[test]
    fn queue_aware_partial_flushes_without_bodies_and_before_encode_releases_its_permit() {
        let gate = Arc::new(super::PostTaskGate::new(4, true));
        let _partial = gate.acquire();
        let (_tx, rx) = std::sync::mpsc::sync_channel(1);
        assert!(super::extend_perturb_rle_post_batch(&mut VecDeque::new(), &rx, &mut None, &gate, 0, false, None).is_none());
        let _encode_permit = gate.acquire();
        let body = gate.register_body();
        let asleep = queue_aware_wait_signal(&gate);
        std::thread::scope(|scope| {
            let worker_gate = &gate;
            let worker = scope.spawn(move || super::extend_perturb_rle_post_batch(&mut VecDeque::new(), &rx, &mut None, worker_gate, 0, false, None));
            asleep.recv().unwrap();
            drop(body);
            assert!(worker.join().unwrap().is_none());
        });
        assert_eq!(gate.state.lock().unwrap().count, 2, "encode/output retention is not useful post-body work");
    }

    #[test]
    fn queue_aware_partial_wakes_and_flushes_on_shrink_eof_failure_unwind_and_cancel() {
        for event in 0..5 {
            let gate = Arc::new(super::PostTaskGate::new(8, true));
            let _partial = gate.acquire();
            let _body_permit = gate.acquire();
            let _other_body = gate.register_body();
            let body = gate.register_body();
            let (tx, rx) = std::sync::mpsc::sync_channel(1);
            let cancel = std::sync::atomic::AtomicBool::new(false);
            let asleep = queue_aware_wait_signal(&gate);
            std::thread::scope(|scope| {
                let worker_gate = &gate;
                let worker_cancel = &cancel;
                let worker = scope.spawn(move || super::extend_perturb_rle_post_batch(&mut VecDeque::new(), &rx, &mut None, worker_gate, 0, false, Some(worker_cancel)));
                asleep.recv().unwrap();
                match event {
                    0 => gate.retune(3),
                    1 => {
                        drop(tx);
                        gate.close_input();
                    }
                    2 => gate.stop_batching(),
                    3 => {
                        assert!(std::panic::catch_unwind(move || {
                            let _body = body;
                            panic!("post body failed");
                        }).is_err());
                    }
                    _ => {
                        cancel.store(true, std::sync::atomic::Ordering::Relaxed);
                        gate.notify_ready();
                    }
                }
                assert!(worker.join().unwrap().is_none());
            });
            assert_eq!(gate.state.lock().unwrap().count, 2);
        }
    }

    #[test]
    fn queue_aware_notifications_and_permit_release_before_sleep_are_not_lost() {
        let gate = Arc::new(super::PostTaskGate::new(4, true));
        let _partial = gate.acquire();
        let _body = gate.register_body();
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        let (generation, needs_slot) = gate.batch_generation().unwrap();
        assert!(!needs_slot);
        assert!(super::try_extend_perturb_rle_post_batch(&mut VecDeque::new(), &rx, &mut None, &gate, 0, false).is_none());
        assert_eq!(gate.state.lock().unwrap().generation, generation, "an empty probe must not notify itself into a spin");
        tx.send(queue_aware_ready_input(1)).unwrap();
        gate.notify_ready();
        assert!(gate.wait_for_batch_progress(generation, needs_slot));
        let mut pending = VecDeque::new();
        let next = super::extend_perturb_rle_post_batch(&mut pending, &rx, &mut None, &gate, 0, false, None).unwrap();
        assert_eq!(pending[0].layer_idx, 1);
        let third = gate.acquire();
        let fourth = gate.acquire();
        let (generation, needs_slot) = gate.batch_generation().unwrap();
        assert!(needs_slot);
        drop(fourth);
        assert!(gate.wait_for_batch_progress(generation, needs_slot));
        drop((next, third));
    }

    #[test]
    fn queue_aware_xy_unwind_disconnects_before_notifying_the_waiting_dispatcher() {
        let gate = Arc::new(super::PostTaskGate::new(4, true));
        let _partial = gate.acquire();
        let _body = gate.register_body();
        let (input_tx, input_rx) = std::sync::mpsc::sync_channel(1);
        let (model_tx, model_receiver) = std::sync::mpsc::sync_channel(1);
        input_tx.send(super::PerturbRlePostInput { layer_idx: 1, model_receiver, support_runs: None }).unwrap();
        let asleep = queue_aware_wait_signal(&gate);
        std::thread::scope(|scope| {
            let worker_gate = &gate;
            let worker = scope.spawn(move || std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                super::extend_perturb_rle_post_batch(&mut VecDeque::new(), &input_rx, &mut None, worker_gate, 0, false, None)
            })).is_err());
            asleep.recv().unwrap();
            let progress = super::PostInputProgress { gate: Arc::clone(&gate), closes_input: false };
            assert!(std::panic::catch_unwind(move || {
                let _progress = progress;
                let _tx = model_tx;
                panic!("XY failed");
            }).is_err());
            assert!(worker.join().unwrap());
        });
        assert_eq!(gate.state.lock().unwrap().count, 1);
    }

    #[test]
    fn queue_aware_pipeline_tail_lengths_match_scalar_with_and_without_z_neighbors() {
        for layers in 1..=7 {
            for radius in [0, 2] {
                let mut job = layer_simd_test_job();
                job.total_layers = layers;
                job.z_blur_radius_layers = radius;
                let expected = layer_simd_consumer_masks(&job, 1, Backend::Scalar, false);
                for encoded in [false, true] {
                    assert_eq!(layer_simd_consumer_masks(&job, 8, Backend::detected(), encoded), expected, "layers={layers} radius={radius} encoded={encoded}");
                }
            }
        }
    }

    /// Appends the 8 vertices and 12 triangles of an axis-aligned box.
    #[allow(clippy::too_many_arguments)]
    fn push_box_bounds(vertices: &mut Vec<f32>, indices: &mut Vec<u32>, min_x: f32, min_y: f32, min_z: f32, max_x: f32, max_y: f32, max_z: f32) {
        let base = (vertices.len() / 3) as u32;
        let corners = [
            [min_x, min_y, min_z], [max_x, min_y, min_z], [max_x, max_y, min_z], [min_x, max_y, min_z],
            [min_x, min_y, max_z], [max_x, min_y, max_z], [max_x, max_y, max_z], [min_x, max_y, max_z],
        ];
        let faces = [
            [0, 2, 1], [0, 3, 2],
            [4, 5, 6], [4, 6, 7],
            [0, 1, 5], [0, 5, 4],
            [1, 2, 6], [1, 6, 5],
            [2, 3, 7], [2, 7, 6],
            [3, 0, 4], [3, 4, 7],
        ];
        vertices.extend(corners.iter().flatten());
        for face in faces {
            indices.extend(face.map(|index: u32| base + index));
        }
    }

    fn z_blur_test_layer(mask: BoundedGrayMask) -> PostProcessedLayer {
        let bounds = mask.bounds();
        PostProcessedLayer {
            seq: 0,
            layer: PendingLayer {
                layer_index: 0,
                mask: BoundedGrayMask::empty(),
                mask_bounds: bounds,
                topology: BoundedBinaryMask::empty(),
                topology_bounds: None,
                topology_non_empty: false,
                model_non_empty: false,
                backward_applied: false,
                backward_seed_bounds: None,
                support_mask: None,
                apply_model_aa: false,
            },
            mask,
            active_bounds: bounds,
            z_blend_backward_ns: 0,
            z_blend_forward_ns: 0,
            cross_blend_ns: 0,
            cross_blend_touched_pixels: 0,
            cross_blend_contributing_layers: 0,
            post_blur_ns: 0,
            dither_ns: 0,
            tail_remap_ns: 0,
            support_merge_ns: 0,
        }
    }

    fn z_blur_test_runs(pixels: &[u8]) -> Vec<crate::rle::RleRun> {
        let mut runs = crate::rle::RleAccum::new();
        crate::rle::emit_row(&mut runs, pixels);
        runs.finish()
    }

    fn z_blur_test_rle_layer(
        mask: &BoundedGrayMask,
        width: usize,
        height: usize,
    ) -> PerturbRleModelLayer {
        let pixels = mask.clone().into_full_frame(width, height);
        PerturbRleModelLayer {
            runs: z_blur_test_runs(&pixels),
            bounds: nonzero_bounds(&pixels, width, height),
        }
    }

    #[test]
    fn z_blur_sparse_bounds_zero_rows_and_tails_match_exact_pixels_and_runs() {
        for backend in Backend::supported_for_tests() {
            for span_width in [1, 3, 4, 5, 7, 8, 9, 15, 16, 17, 31, 33] {
                let width = 2 * span_width + 3;
                let height = 6;
                let final_bounds = (0, width - 1, 0, height - 1);
                let mut center_rows = vec![0; 3 * span_width];
                center_rows[..span_width].fill(80);
                for x in (0..span_width).step_by(2) {
                    center_rows[2 * span_width + x] = 200;
                }
                let center_mask = BoundedGrayMask::from_rows(
                    (2, span_width + 1, 2, 4),
                    center_rows,
                );
                let mut prior_rows = vec![40; 2 * span_width];
                prior_rows[span_width..].fill(120);
                let prior_mask = BoundedGrayMask::from_rows(
                    (0, span_width - 1, 1, 2),
                    prior_rows,
                );
                let next_mask = BoundedGrayMask::from_rows(
                    (span_width + 3, width - 1, 4, 4),
                    vec![160; span_width],
                );

                // Exact hand-chosen averages: 40/4, 120/4, 80/2,
                // (80/2 + 120/4), 200/2, and 160/4. Missing distance-2
                // neighbors do not contribute to the denominator.
                let mut expected = vec![0; width * height];
                expected[width..width + span_width].fill(10);
                for x in 0..width {
                    expected[2 * width + x] = match (x < span_width, (2..span_width + 2).contains(&x)) {
                        (true, true) => 70,
                        (true, false) => 30,
                        (false, true) => 40,
                        (false, false) => 0,
                    };
                }
                for x in (0..span_width).step_by(2) {
                    expected[4 * width + 2 + x] = 100;
                }
                expected[4 * width + span_width + 3..5 * width].fill(40);
                let weights = [1024, 512, 1];

                let rle_center = z_blur_test_rle_layer(&center_mask, width, height);
                let rle_history = [Arc::new(z_blur_test_rle_layer(&prior_mask, width, height))];
                let rle_future = [Arc::new(z_blur_test_rle_layer(&next_mask, width, height))];
                let runs = backend.dispatch(RleZBlur {
                    center: &rle_center,
                    history: &rle_history,
                    future: &rle_future,
                    radius: 2,
                    weights: &weights,
                    width,
                    height,
                });
                assert_eq!(expand_rle_to_mask(&runs, width * height), expected);
                assert_eq!(runs, z_blur_test_runs(&expected));
                assert_eq!(
                    super::nonzero_bounds_from_rle_runs(&runs, width, height),
                    Some((0, width - 1, 1, 4)),
                );

                let mut center = z_blur_test_layer(center_mask.clone());
                center.active_bounds = Some(final_bounds);
                let history = VecDeque::from([ZBlurHistoryLayer { mask: prior_mask.clone() }]);
                let future = VecDeque::from([z_blur_test_layer(next_mask.clone())]);
                backend.dispatch(DenseZBlur {
                    center: &mut center,
                    history: &history,
                    future: &future,
                    radius: 2,
                    weights: &weights,
                });
                assert_eq!(center.active_bounds, Some(final_bounds));
                assert_eq!(center.mask.bounds(), Some(final_bounds));
                assert_eq!(center.mask.into_full_frame(width, height), expected);

                // Exercise unit, bounded weighted and unsafe weighted rows with
                // cropped sources, absent distance-2 neighbors and vector tails.
                let source_pixels = [
                    center_mask.clone().into_full_frame(width, height),
                    prior_mask.clone().into_full_frame(width, height),
                    next_mask.clone().into_full_frame(width, height),
                ];
                let max_weight_sum = ((2 * u32::MAX as u64 + 1) / 511) as u32;
                for (weights, bounded) in [
                    ([1, 1, 1], true),
                    ([0, 0, u32::MAX], true),
                    ([2, 3, u32::MAX], true),
                    ([16_000_000, 1, 1], true),
                    ([max_weight_sum - 2, 1, u32::MAX], true),
                    ([max_weight_sum - 1, 1, u32::MAX], false),
                    ([u32::MAX / 255 - 2, 1, u32::MAX], false),
                ] {
                    let weight_sum = weights[0] + 2 * weights[1];
                    assert_eq!(super::bounded_z_blur_sum_fits(Some(weight_sum)), bounded);
                    let denom = weight_sum.max(1);
                    let expected: Vec<u8> = (0..width * height)
                        .map(|idx| {
                            let sum = (source_pixels[0][idx] as u32)
                                .saturating_mul(weights[0])
                                .saturating_add((source_pixels[1][idx] as u32).saturating_mul(weights[1]))
                                .saturating_add((source_pixels[2][idx] as u32).saturating_mul(weights[1]));
                            ((sum + denom / 2) / denom).min(255) as u8
                        })
                        .collect();
                    let runs = backend.dispatch(RleZBlur {
                        center: &rle_center,
                        history: &rle_history,
                        future: &rle_future,
                        radius: 2,
                        weights: &weights,
                        width,
                        height,
                    });
                    assert_eq!(runs, z_blur_test_runs(&expected));

                    let mut center = z_blur_test_layer(center_mask.clone());
                    center.active_bounds = Some(final_bounds);
                    backend.dispatch(DenseZBlur {
                        center: &mut center,
                        history: &history,
                        future: &future,
                        radius: 2,
                        weights: &weights,
                    });
                    assert_eq!(center.active_bounds, Some(final_bounds));
                    assert_eq!(center.mask.bounds(), Some(final_bounds));
                    assert_eq!(center.mask.into_full_frame(width, height), expected);
                }
            }
        }
    }

    #[test]
    fn z_blur_rounding_thresholds_and_coverage_holes_match_scalar_reference() {
        let max_weight_sum = ((2 * u32::MAX as u64 + 1) / 511) as u32;
        for backend in Backend::supported_for_tests() {
            for width in [17, 33] {
                let bounds = (0, width - 1, 0, 0);
                let pixels: Vec<u8> = (0..width)
                    .map(|x| [0, 1, 1, 2, 3, 127, 128, 254, 255, 0][x % 10])
                    .collect();
                let prior_pixels: Vec<u8> = (0..width)
                    .map(|x| [0, 0, 1, 0, 1, 128, 127, 255, 254, 0][x % 10])
                    .collect();
                let mask = BoundedGrayMask::from_rows(bounds, pixels.clone());
                let prior_mask = BoundedGrayMask::from_rows(bounds, prior_pixels.clone());
                let rle_center = z_blur_test_rle_layer(&mask, width, 1);
                let rle_history = [Arc::new(z_blur_test_rle_layer(&prior_mask, width, 1))];
                let history = VecDeque::from([ZBlurHistoryLayer { mask: prior_mask }]);
                // Cover half-up ties, both sides of quotient boundaries, numerators
                // near u32::MAX, ignored-but-covered pixels and vector/tail holes.
                // The huge distance-2 weight must be excluded with its absent sources.
                for weights in [
                    [1, 1, u32::MAX],
                    [1, 3, u32::MAX],
                    [2, 3, u32::MAX],
                    [1024, 137, u32::MAX],
                    [max_weight_sum - 1, 1, u32::MAX],
                    [0, 1, u32::MAX],
                    [1, 0, u32::MAX],
                ] {
                    let denom = weights[0] + weights[1];
                    let expected: Vec<u8> = pixels.iter().zip(&prior_pixels)
                        .map(|(&center, &prior)| {
                            let sum = center as u32 * weights[0] + prior as u32 * weights[1];
                            ((sum + denom / 2) / denom).min(255) as u8
                        })
                        .collect();
                    let runs = backend.dispatch(RleZBlur {
                        center: &rle_center,
                        history: &rle_history,
                        future: &[],
                        radius: 2,
                        weights: &weights,
                        width,
                        height: 1,
                    });
                    assert_eq!(runs, z_blur_test_runs(&expected));
                    assert_eq!(
                        super::nonzero_bounds_from_rle_runs(&runs, width, 1),
                        nonzero_bounds(&expected, width, 1),
                    );
                    let mut center = z_blur_test_layer(mask.clone());
                    backend.dispatch(DenseZBlur {
                        center: &mut center,
                        history: &history,
                        future: &VecDeque::new(),
                        radius: 2,
                        weights: &weights,
                    });
                    assert_eq!(center.active_bounds, Some(bounds));
                    assert_eq!(center.mask.bounds(), Some(bounds));
                    assert_eq!(center.mask.into_full_frame(width, 1), expected);
                }
            }
        }
    }

    #[test]
    fn z_blur_weighted_accumulation_and_unit_bounds_cover_overflow_edges() {
        let max_unit_sources = ((2 * u32::MAX as u64 + 1) / 511) as usize;
        assert!(super::bounded_z_blur_sum_fits(u32::try_from(max_unit_sources).ok()));
        assert!(!super::bounded_z_blur_sum_fits(u32::try_from(max_unit_sources + 1).ok()));
        assert!(!super::bounded_z_blur_sum_fits(u32::try_from(usize::MAX).ok()));
        assert!(!super::bounded_z_blur_sum_fits(None));
        assert!(super::bounded_z_blur_sum_fits(Some(0)));
        // This sum still admits every byte product, but not rounding at 255.
        assert!(255u32.checked_mul(max_unit_sources as u32 + 1).is_some());

        struct WeightedAccumulation {
            initial: u32,
            weight: u32,
            offset: usize,
        }
        impl pulp::WithSimd for WeightedAccumulation {
            type Output = ();

            fn with_simd<S: pulp::Simd>(self, simd: S) {
                let mut values = simd.splat_u32s(0);
                let input = pulp::bytemuck::cast_slice_mut::<S::u32s, u32>(
                    std::slice::from_mut(&mut values),
                );
                for (idx, value) in input.iter_mut().enumerate() {
                    *value = [0, 1, 2, 127, 255][(idx + self.offset) % 5];
                }
                // Test saturation before normalization: the general path's
                // existing unchecked rounding addition is intentionally unchanged.
                let accum = super::accumulate_z_blur::<S, false, false>(
                    simd,
                    simd.splat_u32s(self.initial),
                    values,
                    self.weight,
                );
                let input = pulp::bytemuck::cast_slice::<S::u32s, u32>(std::slice::from_ref(&values));
                let sums = pulp::bytemuck::cast_slice::<S::u32s, u32>(std::slice::from_ref(&accum));
                for (&value, &sum) in input.iter().zip(sums) {
                    assert_eq!(sum, self.initial.saturating_add(value.saturating_mul(self.weight)));
                }
            }
        }

        for backend in Backend::supported_for_tests() {
            for initial in [0, u32::MAX - 1] {
                for weight in [0, 1, u32::MAX / 255, u32::MAX / 255 + 1, u32::MAX] {
                    for offset in 0..5 {
                        backend.dispatch(WeightedAccumulation { initial, weight, offset });
                    }
                }
            }
        }
    }

    #[test]
    fn z_blur_weight_bound_and_saturating_fallback_preserve_rounding_overflow() {
        let max_weight_sum = ((2 * u32::MAX as u64 + 1) / 511) as u32;
        for backend in Backend::supported_for_tests() {
            for width in [1, 17, 33] {
                let height = 1;
                let bounds = (0, width - 1, 0, 0);
                let mask = BoundedGrayMask::from_rows(bounds, vec![255; width]);
                let rle_center = z_blur_test_rle_layer(&mask, width, height);
                let rle_history = [Arc::new(z_blur_test_rle_layer(&mask, width, height))];
                let history = VecDeque::from([ZBlurHistoryLayer { mask: mask.clone() }]);
                // Last safe rounded numerator, rounding-only overflow, product
                // saturation, addition saturation, and denominator-sum overflow.
                for weights in [
                    [max_weight_sum - 1, 1],
                    [max_weight_sum, 1],
                    [17_000_000, 1],
                    [8_500_000, 8_500_000],
                    [u32::MAX, 1],
                ] {
                    let expected = std::panic::catch_unwind(|| {
                        let denom = weights.iter().copied().sum::<u32>().max(1);
                        let sum = 255u32.saturating_mul(weights[0])
                            .saturating_add(255u32.saturating_mul(weights[1]));
                        vec![((sum + denom / 2) / denom).min(255) as u8; width]
                    });
                    let panics = expected.is_err();
                    let runs = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        backend.dispatch(RleZBlur {
                            center: &rle_center,
                            history: &rle_history,
                            future: &[],
                            radius: 1,
                            weights: &weights,
                            width,
                            height,
                        })
                    }));
                    assert_eq!(runs.is_err(), panics);
                    if !panics {
                        assert_eq!(runs.unwrap(), z_blur_test_runs(expected.as_ref().unwrap()));
                    }

                    let mut center = z_blur_test_layer(mask.clone());
                    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        backend.dispatch(DenseZBlur {
                            center: &mut center,
                            history: &history,
                            future: &VecDeque::new(),
                            radius: 1,
                            weights: &weights,
                        });
                    }));
                    assert_eq!(result.is_err(), panics);
                    if !panics {
                        assert_eq!(center.active_bounds, Some(bounds));
                        assert_eq!(center.mask.into_full_frame(width, height), *expected.as_ref().unwrap());
                    }
                }
            }
        }
    }

    #[test]
    fn z_blur_missing_neighbors_preserve_center_and_empty_neighbors_dilute_it() {
        let width = 17;
        let height = 3;
        for backend in Backend::supported_for_tests() {
            for nonzero in [false, true] {
                let mut pixels = vec![0; width * height];
                if nonzero {
                    pixels[width..2 * width].fill(255);
                }
                let bounds = (0, width - 1, 0, height - 1);
                let mask = BoundedGrayMask::from_rows(bounds, pixels.clone());
                let rle_center = z_blur_test_rle_layer(&mask, width, height);
                let weights = [1, 1, 1];
                for include_empty_neighbor in [false, true] {
                    let mut expected = pixels.clone();
                    if include_empty_neighbor && nonzero {
                        expected[width..2 * width].fill(128);
                    }
                    let rle_history: Vec<_> = if include_empty_neighbor {
                        vec![Arc::new(PerturbRleModelLayer {
                            runs: vec![crate::rle::RleRun { length: (width * height) as u32, value: 0 }],
                            bounds: None,
                        })]
                    } else {
                        Vec::new()
                    };
                    let runs = backend.dispatch(RleZBlur {
                        center: &rle_center,
                        history: &rle_history,
                        future: &[],
                        radius: 2,
                        weights: &weights,
                        width,
                        height,
                    });
                    assert_eq!(runs, z_blur_test_runs(&expected));

                    let mut center = z_blur_test_layer(mask.clone());
                    let history = if include_empty_neighbor {
                        VecDeque::from([ZBlurHistoryLayer { mask: BoundedGrayMask::empty() }])
                    } else {
                        VecDeque::new()
                    };
                    backend.dispatch(DenseZBlur {
                        center: &mut center,
                        history: &history,
                        future: &VecDeque::new(),
                        radius: 2,
                        weights: &weights,
                    });
                    assert_eq!(center.active_bounds, Some(bounds));
                    assert_eq!(center.mask.bounds(), Some(bounds));
                    assert_eq!(center.mask.into_full_frame(width, height), expected);
                }
            }
        }
    }


    #[allow(clippy::too_many_arguments)]
    fn push_box(
        vertices: &mut Vec<f32>,
        indices: &mut Vec<u32>,
        cx: f32,
        cy: f32,
        z0: f32,
        z1: f32,
        sx: f32,
        sy: f32,
    ) {
        let base = (vertices.len() / 3) as u32;
        let x0 = cx - sx * 0.5;
        let x1 = cx + sx * 0.5;
        let y0 = cy - sy * 0.5;
        let y1 = cy + sy * 0.5;

        let verts = [
            [x0, y0, z0],
            [x1, y0, z0],
            [x1, y1, z0],
            [x0, y1, z0],
            [x0, y0, z1],
            [x1, y0, z1],
            [x1, y1, z1],
            [x0, y1, z1],
        ];

        let faces = [
            [0u32, 1, 2],
            [0, 2, 3],
            [4, 6, 5],
            [4, 7, 6],
            [0, 4, 5],
            [0, 5, 1],
            [1, 5, 6],
            [1, 6, 2],
            [2, 6, 7],
            [2, 7, 3],
            [3, 4, 7],
            [3, 0, 4],
        ];

        vertices.extend(verts.iter().flatten());
        for face in faces {
            indices.extend(face.map(|index| base + index));
        }
    }

    #[test]
    fn ssaa_blur_defers_min_alpha_floor_until_after_blur() {
        assert_eq!(ssaa_downsample_min_alpha_u8(0, 89), 89);
        assert_eq!(ssaa_downsample_min_alpha_u8(2, 89), 0);
        assert_eq!(ssaa_downsample_min_alpha_u8(4, 255), 0);
    }

    fn nonzero_bounds(
        mask: &[u8],
        width: usize,
        height: usize,
    ) -> Option<(usize, usize, usize, usize)> {
        let mut min_x = width;
        let mut max_x = 0usize;
        let mut min_y = height;
        let mut max_y = 0usize;
        let mut any = false;
        for y in 0..height {
            let row_start = y * width;
            for x in 0..width {
                if mask[row_start + x] == 0 {
                    continue;
                }
                any = true;
                min_x = min_x.min(x);
                max_x = max_x.max(x);
                min_y = min_y.min(y);
                max_y = max_y.max(y);
            }
        }
        any.then_some((min_x, max_x, min_y, max_y))
    }

    fn base_perturb_3daa_rle_test_job() -> SliceJobV3 {
        SliceJobV3 {
            output_format: ".png".to_string(),
            format_version: None,
            source_width_px: 64,
            source_height_px: 64,
            width_px: 64,
            height_px: 64,
            x_packing_mode: "none".to_string(),
            build_width_mm: 64.0,
            build_depth_mm: 64.0,
            layer_height_mm: 1.0,
            total_layers: 17,
            export_thumbnail_png_base64: None,
            png_compression_strategy: "fastest".to_string(),
            container_compression_level: 0,
            anti_aliasing_level: "32x".to_string(),
            anti_aliasing_mode: "Vertical2".to_string(),
            blur_brush_radius_px: 8,
            blur_brush_kernel: "box".to_string(),
            blur_brush_sigma_x: 1.5,
            blur_brush_sigma_y: 1.5,
            z_blur_radius_layers: 0,
            z_blur_kernel: "gaussian".to_string(),
            z_blur_sigma: 0.5,
            aa_on_supports: false,
            model_triangle_count: 0,
            minimum_aa_alpha_percent: 0.0,
            mirror_x: false,
            mirror_y: false,
            z_blend_look_back: 2,
            z_blend_minimum_alpha_percent: 0.0,
            z_blend_max_alpha_percent: 90.0,
            z_blend_custom_lut: None,
            zaa_kernel: Some("perturb".to_string()),
            zaa_pattern: Some("halton".to_string()),
            zaa_duplicate_z: Some(false),
            dither_enabled: false,
            dither_bit_depth: None,
            dither_device_gamma: 3.0,
            metadata_json: "{}".to_string(),
            ..Default::default()
        }
    }

    fn render_perturb_3daa_rle_masks(job: &SliceJobV3) -> Vec<Vec<u8>> {
        let mut layer_runs = vec![None; job.total_layers as usize];
        super::slice_and_rasterize_perturb_3daa_rle_v3(
            job,
            false,
            |layer_idx, runs| {
                layer_runs[layer_idx as usize] = Some(runs);
                Ok(())
            },
            None,
            None,
            None,
            None,
        )
        .expect("perturbation 3DAA RLE test slice should render successfully");

        layer_runs
            .into_iter()
            .map(|runs| {
                expand_rle_to_mask(
                    &runs.expect("all perturbation 3DAA RLE layers should be emitted"),
                    (job.width_px as usize).saturating_mul(job.height_px as usize),
                )
            })
            .collect()
    }

    fn render_perturb_3daa_rle_test_layer(job: &SliceJobV3, target_layer: u32) -> Vec<u8> {
        render_perturb_3daa_rle_masks(job)
            .into_iter()
            .nth(target_layer as usize)
            .expect("target perturbation 3DAA RLE layer should be emitted")
    }

    #[test]
    fn perturb_3daa_rle_keeps_classified_support_geometry_binary() {
        let mut job = base_perturb_3daa_rle_test_job();
        job.model_triangle_count = 12;

        // Keep model geometry above layer 0 so that layer contains only the
        // classified support half of the combined triangle stream.
        push_box(&mut job.vertices_xyz, &mut job.triangle_indices, 0.0, 0.0, 2.0, 3.0, 20.0, 20.0);
        push_box(&mut job.vertices_xyz, &mut job.triangle_indices, 0.0, 0.0, 0.0, 0.8, 20.0, 20.0);

        let support_layer = render_perturb_3daa_rle_test_layer(&job, 0);
        assert!(
            support_layer.iter().all(|&px| px == 0 || px == 255),
            "classified support geometry must bypass perturbation and post-process AA"
        );
    }

    #[test]
    fn perturb_3daa_rle_path_applies_xy_blur_without_full_mask_pump() {
        let mut unblurred = base_perturb_3daa_rle_test_job();
        unblurred.blur_brush_radius_px = 0;
        push_box(
            &mut unblurred.vertices_xyz,
            &mut unblurred.triangle_indices,
            0.0,
            0.0,
            0.0,
            17.0,
            16.0,
            16.0,
        );

        let mut blurred = unblurred.clone();
        blurred.blur_brush_radius_px = 8;

        let target_layer = 8;
        let unblurred_mask = render_perturb_3daa_rle_test_layer(&unblurred, target_layer);
        let blurred_mask = render_perturb_3daa_rle_test_layer(&blurred, target_layer);
        let unblurred_bounds = nonzero_bounds(&unblurred_mask, 64, 64)
            .expect("unblurred RLE 3DAA layer should contain model pixels");
        let blurred_bounds = nonzero_bounds(&blurred_mask, 64, 64)
            .expect("blurred RLE 3DAA layer should contain model pixels");

        assert!(
            blurred_bounds.0 < unblurred_bounds.0
                || blurred_bounds.1 > unblurred_bounds.1
                || blurred_bounds.2 < unblurred_bounds.2
                || blurred_bounds.3 > unblurred_bounds.3,
            "XY blur radius 8 should expand the RLE 3DAA footprint; unblurred={unblurred_bounds:?}, blurred={blurred_bounds:?}"
        );

        let gray_outside_original = (0..64).any(|y| {
            let row = y * 64;
            (0..64).any(|x| {
                (x < unblurred_bounds.0
                    || x > unblurred_bounds.1
                    || y < unblurred_bounds.2
                    || y > unblurred_bounds.3)
                    && blurred_mask[row + x] > 0
                    && blurred_mask[row + x] < 255
            })
        });
        assert!(
            gray_outside_original,
            "RLE 3DAA XY blur should create grayscale pixels outside the unblurred footprint"
        );
    }

    #[test]
    fn perturb_3daa_rle_path_applies_z_blur_before_lut_and_support_merge() {
        let mut job = base_perturb_3daa_rle_test_job();
        job.blur_brush_radius_px = 0;
        job.z_blur_radius_layers = 8;

        // A sub-layer-thick slab near layer 8 produces low, localized coverage;
        // the RLE Z blur should spread to adjacent layers, but the Aaron-style
        // radius clamp/tight Gaussian should not smear all the way to radius 8.
        push_box(&mut job.vertices_xyz, &mut job.triangle_indices, 0.0, 0.0, 8.0, 8.25, 16.0, 16.0);

        let masks = render_perturb_3daa_rle_masks(&job);
        let center_max = masks[8].iter().copied().max().unwrap_or(0);
        assert!(
            center_max > 0 && center_max < 255,
            "center perturbation RLE layer should retain grayscale coverage before tail remap; max={center_max}"
        );

        let near_neighbor_max = masks[7].iter().copied().max().unwrap_or(0);
        assert!(
            near_neighbor_max > 0 && near_neighbor_max < 255,
            "RLE Z blur should spread grayscale coverage to an adjacent layer; max={near_neighbor_max}"
        );

        let radius_8_tail_max = masks[0].iter().copied().max().unwrap_or(0);
        assert_eq!(
            radius_8_tail_max, 0,
            "Aaron-compatible RLE Z blur should clamp radius 8 input and avoid far-tail smear"
        );
    }

    #[test]
    fn perturb_3daa_rle_minimum_alpha_uses_dynamic_tail_lut() {
        let mut job = base_perturb_3daa_rle_test_job();
        job.blur_brush_radius_px = 0;
        job.z_blur_radius_layers = 0;
        job.z_blend_minimum_alpha_percent = 35.0;

        push_box(&mut job.vertices_xyz, &mut job.triangle_indices, 0.0, 0.0, 8.0, 8.25, 16.0, 16.0);

        let mask = render_perturb_3daa_rle_test_layer(&job, 8);
        let nonzero: Vec<u8> = mask.into_iter().filter(|&px| px > 0).collect();
        assert!(
            !nonzero.is_empty(),
            "thin perturbation slab should produce non-zero grayscale coverage"
        );
        assert!(
            nonzero.iter().all(|&px| px >= 89),
            "35% minimum alpha should remap every non-zero 3DAA pixel to at least 89"
        );
        assert!(
            nonzero.iter().any(|&px| px < 255),
            "dynamic minimum-alpha LUT should preserve grayscale detail instead of forcing solid"
        );
    }

    #[test]
    fn support_mask_context_stays_binary_when_support_aa_is_disabled() {
        let mut job = SliceJobV3 {
            output_format: ".png".to_string(),
            format_version: None,
            source_width_px: 128,
            source_height_px: 128,
            width_px: 128,
            height_px: 128,
            x_packing_mode: "none".to_string(),
            build_width_mm: 80.0,
            build_depth_mm: 80.0,
            layer_height_mm: 1.0,
            total_layers: 2,
            export_thumbnail_png_base64: None,
            png_compression_strategy: "fastest".to_string(),
            container_compression_level: 0,
            anti_aliasing_level: "4x".to_string(),
            anti_aliasing_mode: "Blur".to_string(),
            blur_brush_radius_px: 2,
            blur_brush_kernel: "box".to_string(),
            blur_brush_sigma_x: 1.5,
            blur_brush_sigma_y: 1.5,
            z_blur_radius_layers: 0,
            z_blur_kernel: "gaussian".to_string(),
            z_blur_sigma: 0.5,
            aa_on_supports: false,
            model_triangle_count: 12,
            minimum_aa_alpha_percent: 35.0,
            mirror_x: false,
            mirror_y: false,
            z_blend_look_back: 2,
            z_blend_minimum_alpha_percent: 0.0,
            z_blend_max_alpha_percent: 90.0,
            z_blend_custom_lut: None,
            zaa_kernel: None,
            zaa_pattern: None,
            zaa_duplicate_z: None,
            dither_enabled: false,
            dither_bit_depth: None,
            dither_device_gamma: 3.0,
            metadata_json: "{}".to_string(),
            ..Default::default()
        };

        // Model triangles live above the test layer; support triangles are on it.
        push_box(&mut job.vertices_xyz, &mut job.triangle_indices, 0.0, 0.0, 1.2, 1.8, 20.0, 20.0);
        push_box(&mut job.vertices_xyz, &mut job.triangle_indices, 0.0, 0.0, 0.0, 0.8, 20.0, 20.0);

        let mut context_job = job.clone();
        context_job.vertices_xyz.clear();
        context_job.triangle_indices.clear();
        let mut ctx = super::SupportMaskContext::from_triangles(&context_job, &super::job_triangles(&job).unwrap()).expect(
            "split support metadata should enable support masking when support AA is disabled",
        );
        let support_layer = ctx
            .rasterize_support_mask(0)
            .expect("support layer should rasterize independently of model AA settings");
        let support_view = support_layer.mask.as_view();

        assert!(
            support_view
                .bounds()
                .into_iter()
                .flat_map(|(_, _, min_y, max_y)| min_y..=max_y)
                .all(|y| support_view
                    .row(y)
                    .into_iter()
                    .flatten()
                    .all(|&px| px == 0 || px == 255)),
            "support/raft mask pixels must stay binary"
        );
    }

    #[test]
    fn rle_blur_path_keeps_support_only_layers_binary_when_support_aa_is_disabled() {
        let mut job = SliceJobV3 {
            output_format: ".png".to_string(),
            format_version: None,
            source_width_px: 128,
            source_height_px: 128,
            width_px: 128,
            height_px: 128,
            x_packing_mode: "none".to_string(),
            build_width_mm: 80.0,
            build_depth_mm: 80.0,
            layer_height_mm: 1.0,
            total_layers: 2,
            export_thumbnail_png_base64: None,
            png_compression_strategy: "fastest".to_string(),
            container_compression_level: 0,
            anti_aliasing_level: "4x".to_string(),
            anti_aliasing_mode: "Blur".to_string(),
            blur_brush_radius_px: 2,
            blur_brush_kernel: "box".to_string(),
            blur_brush_sigma_x: 1.5,
            blur_brush_sigma_y: 1.5,
            z_blur_radius_layers: 0,
            z_blur_kernel: "gaussian".to_string(),
            z_blur_sigma: 0.5,
            aa_on_supports: false,
            model_triangle_count: 12,
            minimum_aa_alpha_percent: 35.0,
            mirror_x: false,
            mirror_y: false,
            z_blend_look_back: 2,
            z_blend_minimum_alpha_percent: 0.0,
            z_blend_max_alpha_percent: 90.0,
            z_blend_custom_lut: None,
            zaa_kernel: None,
            zaa_pattern: None,
            zaa_duplicate_z: None,
            dither_enabled: false,
            dither_bit_depth: None,
            dither_device_gamma: 3.0,
            metadata_json: "{}".to_string(),
            ..Default::default()
        };

        // Model triangles live above the first layer; support triangles occupy it.
        push_box(&mut job.vertices_xyz, &mut job.triangle_indices, 0.0, 0.0, 1.2, 1.8, 20.0, 20.0);
        push_box(&mut job.vertices_xyz, &mut job.triangle_indices, 0.0, 0.0, 0.0, 0.8, 20.0, 20.0);

        let mut support_layer_runs = None;
        super::slice_and_rasterize_rle_v3(
            &job,
            false,
            |layer_idx, runs| {
                if layer_idx == 0 {
                    support_layer_runs = Some(runs);
                }
                Ok(())
            },
            None,
            None,
        )
        .expect("engine RLE blur path should render successfully");

        let support_layer_runs = support_layer_runs.expect("layer 0 should be emitted");
        assert!(
            support_layer_runs
                .iter()
                .all(|run| run.value == 0 || run.value == 255),
            "support-only layers must not retain blur AA grayscale runs"
        );
    }

    #[test]
    fn rle_blur_path_allows_support_grayscale_when_support_aa_is_enabled() {
        let mut job = SliceJobV3 {
            output_format: ".png".to_string(),
            format_version: None,
            source_width_px: 128,
            source_height_px: 128,
            width_px: 128,
            height_px: 128,
            x_packing_mode: "none".to_string(),
            build_width_mm: 80.0,
            build_depth_mm: 80.0,
            layer_height_mm: 1.0,
            total_layers: 2,
            export_thumbnail_png_base64: None,
            png_compression_strategy: "fastest".to_string(),
            container_compression_level: 0,
            anti_aliasing_level: "4x".to_string(),
            anti_aliasing_mode: "Blur".to_string(),
            blur_brush_radius_px: 2,
            blur_brush_kernel: "box".to_string(),
            blur_brush_sigma_x: 1.5,
            blur_brush_sigma_y: 1.5,
            z_blur_radius_layers: 0,
            z_blur_kernel: "gaussian".to_string(),
            z_blur_sigma: 0.5,
            aa_on_supports: true,
            model_triangle_count: 12,
            minimum_aa_alpha_percent: 35.0,
            mirror_x: false,
            mirror_y: false,
            z_blend_look_back: 2,
            z_blend_minimum_alpha_percent: 0.0,
            z_blend_max_alpha_percent: 90.0,
            z_blend_custom_lut: None,
            zaa_kernel: None,
            zaa_pattern: None,
            zaa_duplicate_z: None,
            dither_enabled: false,
            dither_bit_depth: None,
            dither_device_gamma: 3.0,
            metadata_json: "{}".to_string(),
            ..Default::default()
        };

        push_box(&mut job.vertices_xyz, &mut job.triangle_indices, 0.0, 0.0, 1.2, 1.8, 20.0, 20.0);
        push_box(&mut job.vertices_xyz, &mut job.triangle_indices, 0.0, 0.0, 0.0, 0.8, 20.0, 20.0);

        let mut support_layer_runs = None;
        super::slice_and_rasterize_rle_v3(
            &job,
            false,
            |layer_idx, runs| {
                if layer_idx == 0 {
                    support_layer_runs = Some(runs);
                }
                Ok(())
            },
            None,
            None,
        )
        .expect("engine RLE blur path should render successfully");

        let support_layer_runs = support_layer_runs.expect("layer 0 should be emitted");
        assert!(
            support_layer_runs
                .iter()
                .any(|run| run.value > 0 && run.value < 255),
            "support-only layers should retain grayscale AA runs when support AA is enabled"
        );
    }

    #[test]
    fn produces_grayscale_output_true_when_halo_enabled_in_no_aa_mode() {
        let job = SliceJobV3 {
            anti_aliasing_level: "Off".to_string(),
            anti_aliasing_mode: "Coverage".to_string(),
            blur_brush_radius_px: 0,
            support_halo_enabled: true,
            support_halo_radius_px: 2,
            // The legacy pixel radius only counts once the millimetre one is zero.
            support_halo_radius_mm: 0.0,
            ..Default::default()
        };
        assert!(job.produces_grayscale_output());
        assert!(!job.produces_binary_output());
    }

    #[test]
    fn slice_rle_v3_and_encoded_v3_emit_halo_across_no_aa_blur_and_3daa() {
        let (mut vertices, mut indices) = (Vec::new(), Vec::new());
        // Model prism at (-18, 0), Support prism at (+18, 0)
        push_box(&mut vertices, &mut indices, -18.0, 0.0, 0.0, 2.0, 10.0, 10.0);
        push_box(&mut vertices, &mut indices, 18.0, 0.0, 0.0, 2.0, 8.0, 8.0);

        let base_job = SliceJobV3 {
            output_format: ".png".to_string(),
            source_width_px: 64,
            source_height_px: 64,
            width_px: 64,
            height_px: 64,
            x_packing_mode: "none".to_string(),
            build_width_mm: 64.0,
            build_depth_mm: 64.0,
            layer_height_mm: 1.0,
            total_layers: 2,
            png_compression_strategy: "fastest".to_string(),
            container_compression_level: 0,
            anti_aliasing_level: "Off".to_string(),
            anti_aliasing_mode: "Coverage".to_string(),
            blur_brush_radius_px: 0,
            aa_on_supports: false,
            model_triangle_count: 12,
            support_halo_enabled: true,
            support_halo_radius_px: 3,
            // The legacy pixel radius only counts once the millimetre one is zero.
            support_halo_radius_mm: 0.0,
            support_halo_max_intensity_percent: 50.0,
            support_halo_profile: "linear".to_string(),
            support_halo_scope: "full_supports".to_string(),
            support_halo_max_tip_diameter_mm: 0.75,
            vertices_xyz: vertices,
            triangle_indices: indices,
            metadata_json: "{}".to_string(),
            ..Default::default()
        };

        let assert_support_right_half_has_core_and_halo = |mask: &[u8], label: &str| {
            let mut has_core = false;
            let mut has_halo = false;
            for y in 0..64usize {
                for x in 32..64usize {
                    let px = mask[y * 64 + x];
                    if px == 255 {
                        has_core = true;
                    } else if px > 0 {
                        has_halo = true;
                    }
                }
            }
            assert!(has_core, "{label}: support right half should contain 255 core pixels");
            assert!(
                has_halo,
                "{label}: support right half should contain grayscale halo pixels (0 < I < 255)"
            );
        };

        // Mode A: No-AA ("Off") via both slice_and_rasterize_rle_v3 and slice_and_rasterize_rle_encoded_v3
        let mut rle_runs_no_aa = None;
        super::slice_and_rasterize_rle_v3(
            &base_job,
            false,
            |idx, runs| {
                if idx == 0 {
                    rle_runs_no_aa = Some(runs);
                }
                Ok(())
            },
            None,
            None,
        )
        .expect("No-AA RLE slice should succeed");
        let mask_no_aa = expand_rle_to_mask(&rle_runs_no_aa.unwrap(), 64 * 64);
        assert_support_right_half_has_core_and_halo(&mask_no_aa, "No-AA rle_v3");

        let mut encoded_runs_no_aa = None;
        super::slice_and_rasterize_rle_encoded_v3(
            &base_job,
            false,
            std::sync::Arc::new(|_layer, runs| Ok(expand_rle_to_mask(runs, 64 * 64))),
            |idx, bytes| {
                if idx == 0 {
                    encoded_runs_no_aa = Some(bytes);
                }
                Ok(())
            },
            None,
            None,
        )
        .expect("No-AA encoded RLE slice should succeed");
        assert_support_right_half_has_core_and_halo(&encoded_runs_no_aa.unwrap(), "No-AA encoded_v3");

        // Mode B: 4x Blur AA
        let mut blur_job = base_job.clone();
        blur_job.anti_aliasing_level = "4x".to_string();
        blur_job.anti_aliasing_mode = "Blur".to_string();
        blur_job.blur_brush_radius_px = 2;
        let mut rle_runs_blur = None;
        super::slice_and_rasterize_rle_v3(
            &blur_job,
            false,
            |idx, runs| {
                if idx == 0 {
                    rle_runs_blur = Some(runs);
                }
                Ok(())
            },
            None,
            None,
        )
        .expect("Blur RLE slice should succeed");
        let mask_blur = expand_rle_to_mask(&rle_runs_blur.unwrap(), 64 * 64);
        assert_support_right_half_has_core_and_halo(&mask_blur, "Blur rle_v3");

        // Mode C: 4x Vertical2 Perturb 3DAA RLE
        let mut daa_job = base_job.clone();
        daa_job.anti_aliasing_level = "4x".to_string();
        daa_job.anti_aliasing_mode = "Vertical2".to_string();
        daa_job.zaa_kernel = Some("perturb".to_string());
        daa_job.zaa_pattern = Some("halton".to_string());
        let mask_3daa = render_perturb_3daa_rle_test_layer(&daa_job, 0);
        assert_support_right_half_has_core_and_halo(&mask_3daa, "3DAA perturb rle_v3");
    }

    #[test]
    fn tips_only_scope_haloes_thin_tips_and_excludes_thick_trunks_and_rafts() {
        let (mut vertices, mut indices) = (Vec::new(), Vec::new());
        // Pixel pitch = 6.4 mm / 64 px = 0.10 mm/px.
        // Max tip diameter = 0.75 mm -> ceil(0.75 / 0.10) = 8 px.
        // 0..12: Model at (-2.0, -1.6), size 0.8 x 0.8 mm
        push_box(&mut vertices, &mut indices, -2.0, -1.6, 0.0, 2.0, 0.8, 0.8);
        // 12..24: Thick Support Trunk / Raft at (0.0, 0.0), size 1.6 x 1.6 mm (16x16 px > 8 px)
        push_box(&mut vertices, &mut indices, 0.0, 0.0, 0.0, 2.0, 1.6, 1.6);
        // 24..36: Thin Support Tip at (2.0, 1.6), size 0.4 x 0.4 mm (4x4 px <= 8 px)
        push_box(&mut vertices, &mut indices, 2.0, 1.6, 0.0, 2.0, 0.4, 0.4);

        let job = SliceJobV3 {
            output_format: ".png".to_string(),
            source_width_px: 64,
            source_height_px: 64,
            width_px: 64,
            height_px: 64,
            x_packing_mode: "none".to_string(),
            build_width_mm: 6.4,
            build_depth_mm: 6.4,
            layer_height_mm: 1.0,
            total_layers: 1,
            png_compression_strategy: "fastest".to_string(),
            container_compression_level: 0,
            anti_aliasing_level: "Off".to_string(),
            anti_aliasing_mode: "Coverage".to_string(),
            blur_brush_radius_px: 0,
            aa_on_supports: false,
            model_triangle_count: 12,
            support_halo_enabled: true,
            support_halo_radius_px: 3,
            // The legacy pixel radius only counts once the millimetre one is zero.
            support_halo_radius_mm: 0.0,
            support_halo_max_intensity_percent: 50.0,
            support_halo_profile: "linear".to_string(),
            support_halo_scope: "tips_only".to_string(),
            support_halo_max_tip_diameter_mm: 0.75,
            vertices_xyz: vertices,
            triangle_indices: indices,
            metadata_json: "{}".to_string(),
            ..Default::default()
        };

        let mut layer0_runs = None;
        super::slice_and_rasterize_rle_v3(
            &job,
            false,
            |idx, runs| {
                if idx == 0 {
                    layer0_runs = Some(runs);
                }
                Ok(())
            },
            None,
            None,
        )
        .expect("tips_only RLE slice should succeed");

        let mask = expand_rle_to_mask(&layer0_runs.unwrap(), 64 * 64);

        // Thick support trunk/raft lives around center (x in 20..44, y in 20..44):
        // must have 255 core and ZERO grayscale halo
        let mut shaft_core = false;
        for y in 20..44usize {
            for x in 20..44usize {
                let px = mask[y * 64 + x];
                if px == 255 {
                    shaft_core = true;
                }
                assert!(
                    px == 0 || px == 255,
                    "support trunk/raft at ({x},{y}) must remain strictly binary (got {px})"
                );
            }
        }
        assert!(shaft_core, "support trunk/raft region should contain binary 255 pixels");

        // Thin support tip lives in right X band (x in 44..64): must have 255 core AND grayscale halo
        let mut tip_core = false;
        let mut tip_halo = false;
        for y in 0..64usize {
            for x in 44..64usize {
                let px = mask[y * 64 + x];
                if px == 255 {
                    tip_core = true;
                } else if px > 0 {
                    tip_halo = true;
                }
            }
        }
        assert!(tip_core, "support tip region should contain 255 core pixels");
        assert!(
            tip_halo,
            "support tip region should contain grayscale halo pixels (0 < I < 255)"
        );
    }

    #[test]
    fn ssaa_2daa_support_cone_to_shaft_transition_has_no_seam_disconnect() {
        let (mut vertices, mut indices) = (Vec::new(), Vec::new());
        // 0..12: Model box on the left
        push_box(&mut vertices, &mut indices, -2.0, 0.0, 0.0, 2.0, 0.8, 0.8);
        // 12..24: Lower support shaft meeting at z = 1.0 with sub-pixel boundary alignment
        push_box(&mut vertices, &mut indices, 1.53, 0.03, 0.0, 1.05, 0.55, 0.55);
        // 24..36: Upper support tip cone meeting/overlapping shaft at z = 1.0
        push_box(&mut vertices, &mut indices, 1.53, 0.03, 0.95, 2.0, 0.45, 0.45);

        // Render with 4x 2DAA Coverage + tips_only halo, and compare core 255 pixels
        // against a single unified support pass without halo to verify zero seam drop.
        let job = SliceJobV3 {
            output_format: ".png".to_string(),
            source_width_px: 64,
            source_height_px: 64,
            width_px: 64,
            height_px: 64,
            x_packing_mode: "none".to_string(),
            build_width_mm: 6.4,
            build_depth_mm: 6.4,
            layer_height_mm: 1.0,
            total_layers: 2,
            png_compression_strategy: "fastest".to_string(),
            container_compression_level: 0,
            anti_aliasing_level: "4x".to_string(),
            anti_aliasing_mode: "Coverage".to_string(),
            blur_brush_radius_px: 0,
            aa_on_supports: false,
            model_triangle_count: 12,
            support_halo_enabled: true,
            support_halo_radius_px: 3,
            // The legacy pixel radius only counts once the millimetre one is zero.
            support_halo_radius_mm: 0.0,
            support_halo_max_intensity_percent: 50.0,
            support_halo_profile: "linear".to_string(),
            support_halo_scope: "tips_only".to_string(),
            support_halo_max_tip_diameter_mm: 0.75,
            vertices_xyz: vertices,
            triangle_indices: indices,
            metadata_json: "{}".to_string(),
            ..Default::default()
        };

        let mut no_halo_job = job.clone();
        no_halo_job.support_halo_enabled = false;
        no_halo_job.support_halo_radius_px = 0;

        let mut halo_layers = Vec::new();
        super::slice_and_rasterize_rle_v3(
            &job,
            false,
            |_idx, runs| {
                halo_layers.push(expand_rle_to_mask(&runs, 64 * 64));
                Ok(())
            },
            None,
            None,
        )
        .expect("4x 2DAA halo slice should succeed");

        let mut ref_layers = Vec::new();
        super::slice_and_rasterize_rle_v3(
            &no_halo_job,
            false,
            |_idx, runs| {
                ref_layers.push(expand_rle_to_mask(&runs, 64 * 64));
                Ok(())
            },
            None,
            None,
        )
        .expect("4x 2DAA reference slice should succeed");

        for layer_idx in 0..2 {
            let halo_mask = &halo_layers[layer_idx];
            let ref_mask = &ref_layers[layer_idx];
            let mut support_core_count = 0usize;
            for y in 0..64usize {
                for x in 32..64usize {
                    if ref_mask[y * 64 + x] == 255 {
                        support_core_count += 1;
                        assert_eq!(
                            halo_mask[y * 64 + x],
                            255,
                            "layer {layer_idx} at ({x},{y}) lost 255 support core across shaft-to-cone seam"
                        );
                    }
                }
            }
            assert!(support_core_count > 0);
        }
    }

    #[test]
    fn predithered_halo_lut_quantizes_to_3bit_and_4bit_palette_bytes() {
        let (mut vertices, mut indices) = (Vec::new(), Vec::new());
        // 0..12: Model box on the left
        push_box(&mut vertices, &mut indices, -2.0, 0.0, 0.0, 2.0, 1.0, 1.0);
        // 12..24: Thin support tip on the right (0.25 mm diameter)
        push_box(&mut vertices, &mut indices, 2.0, 0.0, 0.0, 2.0, 0.25, 0.25);

        for (bit_depth, expected_len) in [(3u32, 8usize), (4u32, 16usize)] {
            let job = SliceJobV3 {
                output_format: ".png".to_string(),
                source_width_px: 128,
                source_height_px: 128,
                width_px: 128,
                height_px: 128,
                x_packing_mode: "none".to_string(),
                build_width_mm: 6.4,
                build_depth_mm: 6.4,
                layer_height_mm: 1.0,
                total_layers: 2,
                png_compression_strategy: "fastest".to_string(),
                container_compression_level: 0,
                anti_aliasing_level: "2x".to_string(),
                anti_aliasing_mode: "Coverage".to_string(),
                blur_brush_radius_px: 0,
                aa_on_supports: false,
                model_triangle_count: 12,
                support_halo_enabled: true,
                support_halo_radius_px: 6,
                // The legacy pixel radius only counts once the millimetre one is zero.
                support_halo_radius_mm: 0.0,
                support_halo_max_intensity_percent: 25.0,
                support_halo_profile: "donut".to_string(),
                support_halo_scope: "tips_only".to_string(),
                support_halo_max_tip_diameter_mm: 0.80,
                dither_enabled: true,
                dither_bit_depth: Some(bit_depth),
                dither_device_gamma: 3.0,
                vertices_xyz: vertices.clone(),
                triangle_indices: indices.clone(),
                metadata_json: "{}".to_string(),
                ..Default::default()
            };

            let mut identity = [0u8; 256];
            for (i, v) in identity.iter_mut().enumerate() {
                *v = i as u8;
            }
            let palette = crate::dither::DitherPaletteV3::new(&identity, 3.0, bit_depth);
            assert_eq!(palette.target_bytes.len(), expected_len);

            let mut layers = Vec::new();
            super::slice_and_rasterize_rle_encoded_v3(
                &job,
                false,
                std::sync::Arc::new(|_layer, runs| {
                    Ok(expand_rle_to_mask(runs, 128 * 128))
                }),
                |_idx, mask| {
                    layers.push(mask);
                    Ok(())
                },
                None,
                None,
            )
            .expect("dithered halo slice should succeed");

            let mask = &layers[0];
            let mut halo_non_zero_count = 0usize;
            for y in 0..128usize {
                for x in 64..128usize {
                    let v = mask[y * 128 + x];
                    if v > 0 && v < 255 {
                        halo_non_zero_count += 1;
                    }
                    assert!(
                        palette.target_bytes.contains(&v),
                        "bit_depth={bit_depth}: halo pixel ({x},{y}) value {v} is not in hardware palette {:?}",
                        palette.target_bytes
                    );
                }
            }
            assert!(
                halo_non_zero_count > 0,
                "bit_depth={bit_depth}: support tip halo region must contain non-zero quantized halo pixels"
            );
        }
    }

    /// The RSS diagnostic used to read /proc/self/statm, so it silently reported
    /// 0 MB on macOS and Windows. Any running process has a non-zero resident
    /// set, so this fails on any platform where the reading is broken again.
    #[test]
    fn diag_rss_is_reported_on_every_platform() {
        let rss = super::diag_read_rss_mb();
        assert!(
            rss > 0.0,
            "resident set size reported as {rss} MB; the platform reading is broken"
        );
    }

    /// A zero here silently disables the #386 RAM-aware cap on in-flight
    /// post tasks, so the narrowed sysinfo refresh must still return a figure.
    #[test]
    fn available_ram_is_reported() {
        let available = super::available_ram_bytes();
        assert!(
            available.is_some_and(|bytes| bytes > 0),
            "available RAM reported as {available:?}; the 3DAA gate would fall back to no budget"
        );
    }
    #[test]
    fn effective_xy_blur_radius_uses_the_ui_value_verbatim() {
        assert_eq!(super::effective_xy_blur_radius(0), 0);
        assert_eq!(super::effective_xy_blur_radius(1), 1);
        assert_eq!(super::effective_xy_blur_radius(4), 4);
        assert_eq!(super::effective_xy_blur_radius(64), 64);
    }

    #[test]
    fn multi_tank_rle_delivers_one_stream_per_tank() {
        let (mut vertices, mut indices) = (Vec::new(), Vec::new());
        // Box A prints from Tank 1, box B from Tank 2, at opposite sides of the bed.
        push_box_bounds(&mut vertices, &mut indices, -30.0, 10.0, 0.0, -10.0, 30.0, 1.0);
        push_box_bounds(&mut vertices, &mut indices, 10.0, 10.0, 0.0, 30.0, 30.0, 1.0);
        let mut tank_index = vec![1u32; 12];
        tank_index.extend(vec![0u32; 12]);

        let job = SliceJobV3 {
            output_format: ".test".to_string(),
            source_width_px: 100,
            source_height_px: 100,
            width_px: 100,
            height_px: 100,
            build_width_mm: 100.0,
            build_depth_mm: 100.0,
            layer_height_mm: 1.0,
            total_layers: 1,
            anti_aliasing_level: "Off".to_string(),
            anti_aliasing_mode: "Coverage".to_string(),
            tank_count: 2,
            triangle_tank_index: tank_index,
            model_triangle_count: 24,
            vertices_xyz: vertices,
            triangle_indices: indices,
            metadata_json: "{}".to_string(),
            ..Default::default()
        };

        let mut streams: std::collections::HashMap<u32, Vec<crate::rle::RleRun>> = Default::default();
        let (stats, _perf) = super::slice_and_rasterize_rle_multi_tank_v3(
            &job,
            false,
            |layer, tank, runs| {
                assert_eq!(layer, 0);
                streams.insert(tank, runs);
                Ok(())
            },
            None,
            None,
        )
        .expect("multi-tank slice");

        assert_eq!(stats.len(), 1);
        let width = 100usize;
        let height = 100usize;
        let tank_one = expand_rle_to_mask(&streams[&0], width * height);
        let tank_two = expand_rle_to_mask(&streams[&1], width * height);
        let first_solid = |mask: &[u8]| -> Option<usize> {
            mask.iter().position(|value| *value > 0)
        };

        let tank_one_pixel = first_solid(&tank_one).expect("tank 1 has film");
        let tank_two_pixel = first_solid(&tank_two).expect("tank 2 has film");
        assert_eq!(tank_one[tank_one_pixel], 255);
        assert_eq!(tank_two[tank_two_pixel], 255);
        assert_eq!(
            tank_two[tank_one_pixel], 0,
            "tank 2 has no film where tank 1's model is",
        );
        assert_eq!(
            tank_one[tank_two_pixel], 0,
            "tank 1 has no film where tank 2's model is",
        );
    }

    #[test]
    fn multi_tank_stage_rejects_a_single_tank_job() {
        let job = SliceJobV3 {
            output_format: ".test".to_string(),
            source_width_px: 8,
            source_height_px: 8,
            width_px: 8,
            height_px: 8,
            build_width_mm: 10.0,
            build_depth_mm: 10.0,
            layer_height_mm: 1.0,
            total_layers: 1,
            tank_count: 1,
            ..Default::default()
        };
        let result = super::slice_and_rasterize_rle_multi_tank_v3(
            &job,
            false,
            |_, _, _| Ok(()),
            None,
            None,
        );
        assert!(matches!(result, Err(super::SlicerV3Error::UnsupportedOutput(_))));
    }

    fn run_multi_tank_masks(job: &SliceJobV3) -> Vec<Vec<Vec<u8>>> {
        let width = job.effective_render_width_px() as usize;
        let height = job.source_height_px as usize;
        let tanks = job.tank_count as usize;
        let layers = job.total_layers as usize;
        let mut out = vec![vec![Vec::new(); layers]; tanks];
        let mut delivered_order: Vec<(u32, u32)> = Vec::new();
        super::slice_and_rasterize_rle_multi_tank_v3(
            job,
            false,
            |layer, tank, runs| {
                delivered_order.push((tank, layer));
                out[tank as usize][layer as usize] = expand_rle_to_mask(&runs, width * height);
                Ok(())
            },
            None,
            None,
        )
        .expect("multi-tank slice");
        let mut expected_order = Vec::new();
        for t in 0..job.tank_count {
            for l in 0..job.total_layers {
                expected_order.push((t, l));
            }
        }
        assert_eq!(delivered_order, expected_order, "delivery must be tank-major");
        out
    }

    #[test]
    fn multi_tank_blur_preserves_touching_seam_and_aa_outer_edges() {
        // 64x64 plate (origin at center, 1 mm/px -> px = x + 32, py = y + 32).
        // Tank 0: [-20, 0] x [-12, 12] (with a T-junction along y = +-12 at x = 0).
        // Tank 1: [0, 20] x [-12, 12].
        let (mut vertices, mut indices) = (Vec::new(), Vec::new());
        push_box_bounds(&mut vertices, &mut indices, -20.0, -12.0, 0.0, 0.0, 12.0, 2.0);
        push_box_bounds(&mut vertices, &mut indices, 0.0, -12.0, 0.0, 20.0, 12.0, 2.0);
        let mut tank_index = vec![0u32; 12];
        tank_index.extend(vec![1u32; 12]);

        let mut job = SliceJobV3 {
            output_format: ".test".to_string(),
            source_width_px: 64,
            source_height_px: 64,
            width_px: 64,
            height_px: 64,
            build_width_mm: 64.0,
            build_depth_mm: 64.0,
            layer_height_mm: 1.0,
            total_layers: 2,
            anti_aliasing_level: "4x".to_string(),
            anti_aliasing_mode: "Blur".to_string(),
            blur_brush_radius_px: 2,
            minimum_aa_alpha_percent: 0.0,
            tank_count: 2,
            triangle_tank_index: tank_index,
            model_triangle_count: 24,
            aa_preserve_material_boundaries: true,
            vertices_xyz: vertices,
            triangle_indices: indices,
            metadata_json: "{}".to_string(),
            ..Default::default()
        };

        let masks = run_multi_tank_masks(&job);
        let m0 = &masks[0][0];
        let m1 = &masks[1][0];
        let idx = |px: usize, py: usize| py * 64 + px;

        // Touching seam at x=0 (px=31.5 -> Tank 0 ends at px=30, Tank 1 starts at px=31),
        // well inside y (py=32): both sides of the seam must be 255 in their own tank and 0 in the other.
        for dx in 0..3 {
            assert_eq!(m0[idx(30 - dx, 32)], 255, "Tank 0 seam interior eroded at dx={dx}");
            assert_eq!(m1[idx(30 - dx, 32)], 0, "Tank 1 bled across seam at dx={dx}");
            assert_eq!(m1[idx(31 + dx, 32)], 255, "Tank 1 seam interior eroded at dx={dx}");
            assert_eq!(m0[idx(31 + dx, 32)], 0, "Tank 0 bled across seam at dx={dx}");
        }

        // Outside edges (left of Tank 0 around px=11, right of Tank 1 around px=51)
        // must have grayscale AA.
        let outer_left = m0[idx(11, 32)];
        let outer_right = m1[idx(51, 32)];
        assert!(outer_left > 0 && outer_left < 255, "Tank 0 outer edge should be AA'd, got {outer_left}");
        assert!(outer_right > 0 && outer_right < 255, "Tank 1 outer edge should be AA'd, got {outer_right}");

        // T-junction along the top outer edge (py=20 is outer edge):
        // At px=30 (Tank 0 at seam), Tank 0 gets uniform outer edge AA matching px=25, and Tank 1 stays 0.
        assert_eq!(m0[idx(30, 20)], m0[idx(25, 20)], "T-junction outer edge should have no notch");
        assert_eq!(m1[idx(30, 20)], 0, "Tank 1 must not bleed into Tank 0 at T-junction");

        // With boundary preservation disabled, the seam IS blurred (< 255 and > 0 bleed).
        job.aa_preserve_material_boundaries = false;
        let unpreserved = run_multi_tank_masks(&job);
        assert!(unpreserved[0][0][idx(30, 32)] < 255, "unpreserved seam should erode");
        assert!(unpreserved[1][0][idx(30, 32)] > 0, "unpreserved seam should bleed");
    }

    #[test]
    fn multi_tank_coverage_ssaa_preserves_angled_seam() {
        // Two touching boxes with fractional seam at x=0.3 and outer fractional edges at x=-8.3, x=8.5.
        let (mut vertices, mut indices) = (Vec::new(), Vec::new());
        push_box_bounds(&mut vertices, &mut indices, -8.3, -8.0, 0.0, 0.3, 8.0, 1.0);
        push_box_bounds(&mut vertices, &mut indices, 0.3, -8.0, 0.0, 8.5, 8.0, 1.0);
        let mut tank_index = vec![0u32; 12];
        tank_index.extend(vec![1u32; 12]);

        let job = SliceJobV3 {
            output_format: ".test".to_string(),
            source_width_px: 32,
            source_height_px: 32,
            width_px: 32,
            height_px: 32,
            build_width_mm: 32.0,
            build_depth_mm: 32.0,
            layer_height_mm: 1.0,
            total_layers: 1,
            anti_aliasing_level: "4x".to_string(),
            anti_aliasing_mode: "Coverage".to_string(),
            blur_brush_radius_px: 0,
            minimum_aa_alpha_percent: 0.0,
            tank_count: 2,
            triangle_tank_index: tank_index,
            model_triangle_count: 24,
            aa_preserve_material_boundaries: true,
            vertices_xyz: vertices,
            triangle_indices: indices,
            metadata_json: "{}".to_string(),
            ..Default::default()
        };

        let masks = run_multi_tank_masks(&job);
        let m0 = &masks[0][0];
        let m1 = &masks[1][0];
        let idx = |px: usize, py: usize| py * 32 + px;

        // Every pixel along the fractional seam row py=16 near px=15..16 must be strictly 0 or 255
        // (no sub-pixel partial gray on the internal touching boundary!).
        for px in 10..22 {
            let v0 = m0[idx(px, 16)];
            let v1 = m1[idx(px, 16)];
            assert!(v0 == 0 || v0 == 255, "Tank 0 seam pixel px={px} got partial gray {v0}");
            assert!(v1 == 0 || v1 == 255, "Tank 1 seam pixel px={px} got partial gray {v1}");
            assert!(!(v0 > 0 && v1 > 0), "Tanks overlapped gray at px={px}");
        }

        // Outer fractional edges (x=-8.3 -> px=7, x=8.5 -> super_px=97.2 -> px=24) must have SSAA gray.
        let left_aa = m0[idx(7, 16)];
        let right_aa = m1[idx(24, 16)];
        assert!(left_aa > 0 && left_aa < 255, "Tank 0 outer fractional edge should be SSAA'd, got {left_aa}");
        assert!(right_aa > 0 && right_aa < 255, "Tank 1 outer fractional edge should be SSAA'd, got {right_aa}");
    }

    #[test]
    fn multi_tank_3daa_preserves_xy_and_z_boundaries() {
        // Test A: Side-by-side touching boxes with 3DAA (XY seam).
        let (mut vertices_xy, mut indices_xy) = (Vec::new(), Vec::new());
        push_box_bounds(&mut vertices_xy, &mut indices_xy, -12.0, -8.0, 0.0, 0.0, 8.0, 4.0);
        push_box_bounds(&mut vertices_xy, &mut indices_xy, 0.0, -8.0, 0.0, 12.0, 8.0, 4.0);
        let mut tank_xy = vec![0u32; 12];
        tank_xy.extend(vec![1u32; 12]);

        let job_xy = SliceJobV3 {
            output_format: ".test".to_string(),
            source_width_px: 32,
            source_height_px: 32,
            width_px: 32,
            height_px: 32,
            build_width_mm: 32.0,
            build_depth_mm: 32.0,
            layer_height_mm: 1.0,
            total_layers: 6,
            anti_aliasing_level: "4x".to_string(),
            anti_aliasing_mode: "Vertical2".to_string(),
            blur_brush_radius_px: 1,
            z_blur_radius_layers: 1,
            z_blend_minimum_alpha_percent: 0.0,
            tank_count: 2,
            triangle_tank_index: tank_xy,
            model_triangle_count: 24,
            aa_preserve_material_boundaries: true,
            vertices_xyz: vertices_xy,
            triangle_indices: indices_xy,
            metadata_json: "{}".to_string(),
            ..Default::default()
        };
        let masks_xy = run_multi_tank_masks(&job_xy);
        let idx = |px: usize, py: usize| py * 32 + px;
        // Layer 1 (z=1.5) inside height: x=0.0 -> px=15.5, so Tank 0 ends at px=14, Tank 1 starts at px=15.
        assert_eq!(masks_xy[0][1][idx(14, 16)], 255);
        assert_eq!(masks_xy[1][1][idx(14, 16)], 0);
        assert_eq!(masks_xy[1][1][idx(15, 16)], 255);
        assert_eq!(masks_xy[0][1][idx(15, 16)], 0);
        let outer = masks_xy[0][1][idx(3, 16)];
        assert!(outer > 0 && outer < 255, "3DAA outer XY edge should have AA, got {outer}");

        // Test B: Vertically stacked touching boxes with 3DAA (Z seam at z=3.0).
        // Tank 0 occupies layers 0..3 (z in [0, 3]), Tank 1 occupies layers 3..6 (z in [3, 6]).
        // Even with z_blur_radius_layers=1 and perturbation, the horizontal Z interface at layers 2 & 3
        // must have zero Z-blur erosion and zero cross-tank bleed!
        let (mut vertices_z, mut indices_z) = (Vec::new(), Vec::new());
        push_box_bounds(&mut vertices_z, &mut indices_z, -8.0, -8.0, 0.0, 8.0, 8.0, 3.0);
        push_box_bounds(&mut vertices_z, &mut indices_z, -8.0, -8.0, 3.0, 8.0, 8.0, 6.0);
        let mut tank_z = vec![0u32; 12];
        tank_z.extend(vec![1u32; 12]);

        let job_z = SliceJobV3 {
            output_format: ".test".to_string(),
            source_width_px: 32,
            source_height_px: 32,
            width_px: 32,
            height_px: 32,
            build_width_mm: 32.0,
            build_depth_mm: 32.0,
            layer_height_mm: 1.0,
            total_layers: 8,
            anti_aliasing_level: "4x".to_string(),
            anti_aliasing_mode: "Vertical2".to_string(),
            blur_brush_radius_px: 1,
            z_blur_radius_layers: 1,
            z_blend_minimum_alpha_percent: 0.0,
            tank_count: 2,
            triangle_tank_index: tank_z,
            model_triangle_count: 24,
            aa_preserve_material_boundaries: true,
            vertices_xyz: vertices_z,
            triangle_indices: indices_z,
            metadata_json: "{}".to_string(),
            ..Default::default()
        };
        let masks_z = run_multi_tank_masks(&job_z);

        // Layer 2 (top of Tank 0, touching bottom of Tank 1): Tank 0 interior is 255, Tank 1 is all-0.
        assert_eq!(masks_z[0][2][idx(16, 16)], 255);
        let t1_l2_nonzero: Vec<(usize, usize, u8)> = masks_z[1][2]
            .iter()
            .enumerate()
            .filter(|(_, &v)| v > 0)
            .map(|(i, &v)| (i % 32, i / 32, v))
            .collect();
        assert!(t1_l2_nonzero.is_empty(), "Tank 1 must not Z-blur into Tank 0 layer 2: {t1_l2_nonzero:?}");
        // Layer 3 (bottom of Tank 1, touching top of Tank 0): Tank 1 interior is 255, Tank 0 is all-0.
        assert_eq!(masks_z[1][3][idx(16, 16)], 255);
        assert!(masks_z[0][3].iter().all(|&v| v == 0), "Tank 0 must not Z-blur into Tank 1 layer 3");
        // Exposed top above Tank 1 (layer 6, z=6.5) receives Z-blur halo in Tank 1 while Tank 0 is all-0.
        let top_halo = masks_z[1][6][idx(16, 16)];
        assert!(top_halo > 0 && top_halo < 255, "Exposed top should receive 3DAA Z-blur, got {top_halo}");
        assert!(masks_z[0][6].iter().all(|&v| v == 0));
    }

    #[test]
    fn multi_tank_boundary_aa_applies_lut_and_keeps_supports_crisp_on_tank_one() {
        // Two touching model boxes + 1 support box (assigned tank 1 in metadata, forced to Tank 0).
        let (mut vertices, mut indices) = (Vec::new(), Vec::new());
        push_box_bounds(&mut vertices, &mut indices, -12.0, -8.0, 0.0, 0.0, 8.0, 1.0); // Tank 0 model
        push_box_bounds(&mut vertices, &mut indices, 0.0, -8.0, 0.0, 12.0, 8.0, 1.0);  // Tank 1 model
        push_box_bounds(&mut vertices, &mut indices, 16.0, -4.0, 0.0, 20.0, 4.0, 1.0); // Support (disjoint at x=[16,20])
        let mut tank_index = vec![0u32; 12];
        tank_index.extend(vec![1u32; 12]);
        tank_index.extend(vec![1u32; 12]); // Support claims tank 1, must land on Tank 0

        let mut custom_lut = vec![150u8; 256];
        custom_lut[0] = 0;
        custom_lut[255] = 255;

        let job = SliceJobV3 {
            output_format: ".test".to_string(),
            source_width_px: 64,
            source_height_px: 64,
            width_px: 64,
            height_px: 64,
            build_width_mm: 64.0,
            build_depth_mm: 64.0,
            layer_height_mm: 1.0,
            total_layers: 1,
            anti_aliasing_level: "4x".to_string(),
            anti_aliasing_mode: "Blur".to_string(),
            blur_brush_radius_px: 2,
            aa_on_supports: false,
            z_blend_custom_lut: Some(custom_lut),
            tank_count: 2,
            triangle_tank_index: tank_index,
            model_triangle_count: 24,
            aa_preserve_material_boundaries: true,
            vertices_xyz: vertices,
            triangle_indices: indices,
            metadata_json: "{}".to_string(),
            ..Default::default()
        };

        let masks = run_multi_tank_masks(&job);
        let m0 = &masks[0][0];
        let m1 = &masks[1][0];
        let idx = |px: usize, py: usize| py * 64 + px;

        // Touching seam stays 255 / 0 (px=30 Tank 0, px=31 Tank 1).
        assert_eq!(m0[idx(30, 32)], 255);
        assert_eq!(m1[idx(30, 32)], 0);
        assert_eq!(m1[idx(31, 32)], 255);
        assert_eq!(m0[idx(31, 32)], 0);

        // Outer model AA pixels (x=-12.0 -> px=19.6875 -> px=19, x=12.0 -> px=43.3125 -> px=43) are LUT-remapped to 150.
        assert_eq!(m0[idx(19, 32)], 150);
        assert_eq!(m1[idx(43, 32)], 150);

        // Support at x=[16,20] (px=[47.25, 51.1875]) is crisp binary 255 on Tank 0 and 0 on Tank 1,
        // with no AA halo outside (px=53 is 0).
        assert_eq!(m0[idx(49, 32)], 255);
        assert_eq!(m0[idx(53, 32)], 0);
        assert_eq!(m1[idx(49, 32)], 0);
    }

    #[test]
    fn projected_triangles_slice_like_unprojected_ones_with_and_without_ssaa() {
        let (mut vertices, mut indices) = (Vec::new(), Vec::new());
        push_box(&mut vertices, &mut indices, -6.3, 4.1, 0.0, 2.6, 17.7, 9.35);
        push_box(&mut vertices, &mut indices, 11.2, -8.6, 0.0, 1.4, 5.15, 12.9);
        let positions = vertices.as_chunks::<3>().0;
        let triangles = indices.as_chunks::<3>().0;

        for (level, preprojectable) in [("Off", true), ("4x", false)] {
            let job = SliceJobV3 {
                output_format: ".nanodlp".to_string(),
                source_width_px: 64,
                source_height_px: 48,
                width_px: 64,
                height_px: 48,
                build_width_mm: 64.0,
                build_depth_mm: 48.0,
                layer_height_mm: 0.5,
                total_layers: 6,
                png_compression_strategy: "fastest".to_string(),
                container_compression_level: 2,
                anti_aliasing_level: level.to_string(),
                anti_aliasing_mode: "Coverage".to_string(),
                metadata_json: "{}".to_string(),
                x_packing_mode: "none".to_string(),
                ..Default::default()
            };
            assert_eq!(super::can_preproject_triangles_for_job(&job), preprojectable, "{level}");

            let dir = std::env::temp_dir();
            let pid = std::process::id();
            let plain_path = dir.join(format!("df-preproject-{pid}-{level}-plain.nanodlp"));
            let projected_path = dir.join(format!("df-preproject-{pid}-{level}-projected.nanodlp"));
            super::slice_with_progress_v3_to_path_from_triangles(
                &job,
                crate::geometry::build_triangles(positions, triangles),
                &plain_path,
                None,
                None,
            )
            .unwrap();
            super::slice_with_progress_v3_to_path_from_projected_triangles(
                &job,
                crate::geometry::build_triangles_projected(
                    positions,
                    triangles,
                    &crate::geometry::PixelProjection::from_job(&job),
                ),
                &projected_path,
                None,
                None,
            )
            .unwrap();
            let plain = std::fs::read(&plain_path).unwrap();
            let projected = std::fs::read(&projected_path).unwrap();
            let _ = std::fs::remove_file(&plain_path);
            let _ = std::fs::remove_file(&projected_path);
            assert!(!plain.is_empty());
            assert!(plain == projected, "{level}: projected input changed the slice output");
        }
    }

    #[test]
    fn raw_mode_with_support_halo_skips_model_floyd_steinberg_dither_and_uses_halo_lut() {
        let (mut vertices, mut indices) = (Vec::new(), Vec::new());
        // 0..12: Model box on the left
        push_box(&mut vertices, &mut indices, -1.6, 0.0, 0.0, 2.0, 1.2, 1.2);
        // 12..24: Thin support tip on the right (0.25 mm diameter) on layer 0 only (z: 0.0..1.0)
        push_box(&mut vertices, &mut indices, 1.6, 0.0, 0.0, 1.0, 0.25, 0.25);

        let job = SliceJobV3 {
            output_format: ".png".to_string(),
            source_width_px: 128,
            source_height_px: 128,
            width_px: 128,
            height_px: 128,
            x_packing_mode: "none".to_string(),
            build_width_mm: 6.4,
            build_depth_mm: 6.4,
            layer_height_mm: 1.0,
            total_layers: 2,
            png_compression_strategy: "fastest".to_string(),
            container_compression_level: 0,
            anti_aliasing_level: "Off".to_string(),
            anti_aliasing_mode: "Blur".to_string(),
            blur_brush_radius_px: 0,
            aa_on_supports: false,
            model_triangle_count: 12,
            support_halo_enabled: true,
            support_halo_radius_px: 6,
            // The legacy pixel radius only counts once the millimetre one is zero.
            support_halo_radius_mm: 0.0,
            support_halo_max_intensity_percent: 25.0,
            support_halo_profile: "donut".to_string(),
            support_halo_scope: "tips_only".to_string(),
            support_halo_max_tip_diameter_mm: 0.80,
            dither_enabled: true,
            dither_bit_depth: Some(3),
            dither_device_gamma: 3.0,
            vertices_xyz: vertices,
            triangle_indices: indices,
            metadata_json: "{}".to_string(),
            ..Default::default()
        };

        let mut identity = [0u8; 256];
        for (i, v) in identity.iter_mut().enumerate() {
            *v = i as u8;
        }
        let palette = crate::dither::DitherPaletteV3::new(&identity, 3.0, 3);

        let mut layers = vec![Vec::new(); 2];
        let (_rendered, _stats, perf) = super::slice_and_rasterize_rle_encoded_v3(
            &job,
            false,
            std::sync::Arc::new(|_layer, runs| Ok(expand_rle_to_mask(runs, 128 * 128))),
            |idx, mask| {
                layers[idx as usize] = mask;
                Ok(())
            },
            None,
            None,
        )
        .expect("raw + support halo slice should succeed");

        // 1. Model has AA Off, so full-frame Floyd-Steinberg dithering must be completely skipped!
        assert_eq!(
            perf.encode_dither_ns, 0,
            "raw mode with support halo must not run Floyd-Steinberg dithering on binary model runs (got encode_dither_ns = {})",
            perf.encode_dither_ns
        );
        // 2. Halo generation + merge time must be attributed to support_merge_ns
        assert!(
            perf.support_merge_ns > 0,
            "support_merge_ns should include support halo generation and RLE merge time"
        );

        // 3. Layer 0 has the support tip -> quantized halo collar pixels must exist and match 3-bit palette
        let mut halo_count_l0 = 0usize;
        for &v in &layers[0] {
            if v > 0 && v < 255 {
                halo_count_l0 += 1;
            }
            assert!(
                palette.target_bytes.contains(&v),
                "layer 0 pixel value {v} is not in 3-bit palette {:?}",
                palette.target_bytes
            );
        }
        assert!(halo_count_l0 > 0, "layer 0 must contain pre-dithered support halo pixels");

        // 4. Layer 1 has no supports -> only binary 0 and 255 model pixels
        assert!(
            layers[1].iter().all(|&v| v == 0 || v == 255),
            "layer 1 has no supports in raw mode and must be strictly binary (0 or 255)"
        );
    }

    #[test]
    fn rle_blocks_v3_with_support_halo_matches_full_width_across_panel_seams() {
        let (mut vertices, mut indices) = (Vec::new(), Vec::new());
        // 0..12: Model box on the left panel
        push_box(&mut vertices, &mut indices, -1.8, -1.0, 0.0, 2.0, 1.0, 1.0);
        // 12..24: Thin support tip centered right on the X=0.0 panel seam (column 64 of 128)
        push_box(&mut vertices, &mut indices, 0.0, 0.5, 0.0, 2.0, 0.25, 0.25);

        for (aa_level, blur_radius) in [("Off", 0u32), ("2x", 2u32)] {
            let job = SliceJobV3 {
                output_format: ".goo".to_string(),
                format_version: Some("V5.1".to_string()),
                source_width_px: 128,
                source_height_px: 128,
                width_px: 128,
                height_px: 128,
                x_packing_mode: "none".to_string(),
                build_width_mm: 6.4,
                build_depth_mm: 6.4,
                layer_height_mm: 1.0,
                total_layers: 1,
                png_compression_strategy: "fastest".to_string(),
                container_compression_level: 0,
                anti_aliasing_level: aa_level.to_string(),
                anti_aliasing_mode: "Blur".to_string(),
                blur_brush_radius_px: blur_radius,
                blur_brush_kernel: "gaussian".to_string(),
                blur_brush_sigma_x: 1.0,
                blur_brush_sigma_y: 1.0,
                aa_on_supports: false,
                model_triangle_count: 12,
                support_halo_enabled: true,
                support_halo_radius_px: 6,
                // The legacy pixel radius only counts once the millimetre one is zero.
                support_halo_radius_mm: 0.0,
                support_halo_max_intensity_percent: 25.0,
                support_halo_profile: "donut".to_string(),
                support_halo_scope: "tips_only".to_string(),
                support_halo_max_tip_diameter_mm: 0.80,
                dither_device_gamma: 3.0,
                vertices_xyz: vertices.clone(),
                triangle_indices: indices.clone(),
                metadata_json: "{}".to_string(),
                ..Default::default()
            };

            let mut full_mask = Vec::new();
            super::slice_and_rasterize_rle_v3(
                &job,
                false,
                |_idx, runs| {
                    full_mask = expand_rle_to_mask(&runs, 128 * 128);
                    Ok(())
                },
                None,
                None,
            )
            .expect("full-width RLE slice should succeed");

            let blocks = [
                crate::rle::make_rle_block(0, 64),
                crate::rle::make_rle_block(64, 64),
            ];
            let mut block_masks = vec![Vec::<u8>::new(); 2];
            super::slice_and_rasterize_rle_blocks_v3(
                &job,
                &blocks,
                false,
                None,
                |_layer, block_idx, payload| {
                    if let crate::pipeline::RleBlockPayload::Runs(runs) = payload {
                        block_masks[block_idx as usize] = expand_rle_to_mask(&runs, 64 * 128);
                    }
                    Ok(())
                },
                None,
                None,
            )
            .expect("block RLE slice should succeed");

            let mut stitched = vec![0u8; 128 * 128];
            for y in 0..128usize {
                stitched[y * 128..y * 128 + 64]
                    .copy_from_slice(&block_masks[0][y * 64..(y + 1) * 64]);
                stitched[y * 128 + 64..(y + 1) * 128]
                    .copy_from_slice(&block_masks[1][y * 64..(y + 1) * 64]);
            }

            for y in 0..128usize {
                for x in 0..128usize {
                    let s = stitched[y * 128 + x];
                    let f = full_mask[y * 128 + x];
                    assert_eq!(
                        s, f,
                        "mismatch at ({x}, {y}) for aa_level={aa_level}, blur_radius={blur_radius}: stitched={s} vs full={f}"
                    );
                }
            }
        }
    }

    #[test]
    fn multi_tank_rle_with_support_halo_emits_halo_only_on_tank_one_supports() {
        let width = 128usize;
        let height = 128usize;
        let (mut vertices, mut indices) = (Vec::new(), Vec::new());
        // 0..12: Model box on the left half of the bed (x < 0 -> columns < 64), assigned to Tank 2 (index 1).
        push_box(&mut vertices, &mut indices, -1.6, 0.0, 0.0, 2.0, 1.2, 1.2);
        // 12..24: Thin support tip on the right half of the bed (x > 0 -> columns >= 64, 0.25 mm <= 0.80 mm),
        // spanning layer 0 only (z: 0.0..1.0). Supports always print from Tank 1 (index 0).
        push_box(&mut vertices, &mut indices, 1.6, 0.0, 0.0, 1.0, 0.25, 0.25);

        // Even when support entries claim tank 1, partition_triangles_by_tank routes supports to Tank 1 (index 0),
        // leaving Tank 1 with 0 model triangles and 12 pure-support triangles.
        let tank_index = vec![1u32; 24];

        for aa_level in ["Off", "4x"] {
            let job = SliceJobV3 {
                output_format: ".test".to_string(),
                source_width_px: width as u32,
                source_height_px: height as u32,
                width_px: width as u32,
                height_px: height as u32,
                x_packing_mode: "none".to_string(),
                build_width_mm: 6.4,
                build_depth_mm: 6.4,
                layer_height_mm: 1.0,
                total_layers: 2,
                anti_aliasing_level: aa_level.to_string(),
                anti_aliasing_mode: "Coverage".to_string(),
                aa_on_supports: false,
                tank_count: 2,
                triangle_tank_index: tank_index.clone(),
                model_triangle_count: 12,
                support_halo_enabled: true,
                support_halo_radius_mm: 0.15,
                support_halo_inverse_scale_percent: 100.0,
                support_halo_max_intensity_percent: 25.0,
                support_halo_profile: "donut".to_string(),
                support_halo_scope: "tips_only".to_string(),
                support_halo_max_tip_diameter_mm: 0.80,
                dither_device_gamma: 3.0,
                vertices_xyz: vertices.clone(),
                triangle_indices: indices.clone(),
                metadata_json: "{}".to_string(),
                ..Default::default()
            };

            let mut streams: std::collections::HashMap<(u32, u32), Vec<crate::rle::RleRun>> =
                Default::default();
            let (stats, perf) = super::slice_and_rasterize_rle_multi_tank_v3(
                &job,
                true,
                |layer, tank, runs| {
                    streams.insert((layer, tank), runs);
                    Ok(())
                },
                None,
                None,
            )
            .expect("multi-tank + support halo slice should succeed");

            assert_eq!(stats.len(), 2);
            assert!(
                perf.support_merge_ns > 0,
                "support_merge_ns must attribute support halo generation on Tank 1 (aa_level={aa_level})"
            );

            let tank_one_l0 = expand_rle_to_mask(&streams[&(0, 0)], width * height);
            let tank_one_l1 = expand_rle_to_mask(&streams[&(1, 0)], width * height);
            let tank_two_l0 = expand_rle_to_mask(&streams[&(0, 1)], width * height);
            let tank_two_l1 = expand_rle_to_mask(&streams[&(1, 1)], width * height);

            let tank_one_core_l0 = tank_one_l0.iter().filter(|&&v| v == 255).count();
            let tank_one_halo_l0 = tank_one_l0.iter().filter(|&&v| v > 0 && v < 255).count();
            assert!(
                tank_one_core_l0 > 0,
                "Tank 1 layer 0 must retain binary 255 support core pixels (aa_level={aa_level})"
            );
            assert!(
                tank_one_halo_l0 > 0,
                "Tank 1 layer 0 must emit grayscale Donut halo collar pixels around pure-support tips (aa_level={aa_level})"
            );

            // Tank 1 must have zero exposure on the left half where Tank 2's model sits, and zero on layer 1.
            for y in 0..height {
                assert!(
                    tank_one_l0[y * width..y * width + 64].iter().all(|&v| v == 0),
                    "Tank 1 layer 0 leaked into Tank 2's model half on row {y} (aa_level={aa_level})"
                );
                assert!(
                    tank_two_l0[y * width + 64..(y + 1) * width].iter().all(|&v| v == 0),
                    "Tank 2 layer 0 leaked into Tank 1's support half on row {y} (aa_level={aa_level})"
                );
            }
            assert!(
                tank_one_l1.iter().all(|&v| v == 0),
                "Tank 1 layer 1 has no supports and must be completely empty (aa_level={aa_level})"
            );

            assert!(
                tank_two_l0.iter().any(|&v| v == 255) && tank_two_l1.iter().any(|&v| v == 255),
                "Tank 2 must contain solid model film on both layers (aa_level={aa_level})"
            );
            if aa_level == "Off" {
                assert!(
                    tank_two_l0.iter().all(|&v| v == 0 || v == 255)
                        && tank_two_l1.iter().all(|&v| v == 0 || v == 255),
                    "Tank 2 model mask with AA Off must have zero grayscale halo pixels"
                );
            }
        }
    }

    #[test]
    fn multi_tank_boundary_aa_with_support_halo_keeps_seams_crisp_and_emits_tank_one_halo() {
        let width = 128usize;
        let height = 128usize;
        let (mut vertices, mut indices) = (Vec::new(), Vec::new());
        // 0..12: Tank 0 model box [-2.413, -1.213] x [-1.0, 1.0] (fractional outer + seam X)
        push_box_bounds(&mut vertices, &mut indices, -2.413, -1.0, 0.0, -1.213, 1.0, 2.0);
        // 12..24: Tank 1 model box [-1.213, 0.037] x [-1.0, 1.0] touching Tank 0 at x = -1.213
        push_box_bounds(&mut vertices, &mut indices, -1.213, -1.0, 0.0, 0.037, 1.0, 2.0);
        // 24..36: Disjoint thin 0.25 mm support tip at x = 2.0 on layer 0 only (z: 0.0..1.0)
        push_box(&mut vertices, &mut indices, 2.0, 0.0, 0.0, 1.0, 0.25, 0.25);

        let mut tank_index = vec![0u32; 12];
        tank_index.extend(vec![1u32; 12]);
        tank_index.extend(vec![1u32; 12]); // Support claims Tank 1, must route to Tank 0

        for (aa_level, aa_mode, blur_radius) in [
            ("4x", "Blur", 2u32),
            ("4x", "Coverage", 0u32),
            ("Off", "Coverage", 0u32),
        ] {
            let job = SliceJobV3 {
                output_format: ".test".to_string(),
                source_width_px: width as u32,
                source_height_px: height as u32,
                width_px: width as u32,
                height_px: height as u32,
                x_packing_mode: "none".to_string(),
                build_width_mm: 6.4,
                build_depth_mm: 6.4,
                layer_height_mm: 1.0,
                total_layers: 2,
                anti_aliasing_level: aa_level.to_string(),
                anti_aliasing_mode: aa_mode.to_string(),
                blur_brush_radius_px: blur_radius,
                minimum_aa_alpha_percent: 0.0,
                aa_on_supports: false,
                aa_preserve_material_boundaries: true,
                tank_count: 2,
                triangle_tank_index: tank_index.clone(),
                model_triangle_count: 24,
                support_halo_enabled: true,
                support_halo_radius_mm: 0.15,
                support_halo_inverse_scale_percent: 100.0,
                support_halo_max_intensity_percent: 25.0,
                support_halo_profile: "donut".to_string(),
                support_halo_scope: "tips_only".to_string(),
                support_halo_max_tip_diameter_mm: 0.80,
                dither_device_gamma: 3.0,
                vertices_xyz: vertices.clone(),
                triangle_indices: indices.clone(),
                metadata_json: "{}".to_string(),
                ..Default::default()
            };

            let mut streams: std::collections::HashMap<(u32, u32), Vec<crate::rle::RleRun>> =
                Default::default();
            let (_stats, perf) = super::slice_and_rasterize_rle_multi_tank_v3(
                &job,
                true,
                |layer, tank, runs| {
                    streams.insert((layer, tank), runs);
                    Ok(())
                },
                None,
                None,
            )
            .expect("multi-tank boundary AA + support halo slice should succeed");

            let m0_l0 = expand_rle_to_mask(&streams[&(0, 0)], width * height);
            let m1_l0 = expand_rle_to_mask(&streams[&(0, 1)], width * height);
            let m0_l1 = expand_rle_to_mask(&streams[&(1, 0)], width * height);
            let m1_l1 = expand_rle_to_mask(&streams[&(1, 1)], width * height);
            let idx = |px: usize, py: usize| py * width + px;

            // 1. Touching seam between Tank 0 and Tank 1 around x = -1.213 (px ~ 39..40) at py = 64:
            // every interior model pixel across px in 22..58 must be crisp (255, 0) or (0, 255).
            for px in 22..58 {
                let v0 = m0_l0[idx(px, 64)];
                let v1 = m1_l0[idx(px, 64)];
                assert!(
                    (v0 == 255 && v1 == 0) || (v0 == 0 && v1 == 255),
                    "seam neighborhood px={px} must stay crisp 255/0 without bleed for ({aa_level}, {aa_mode}), got ({v0}, {v1})"
                );
            }

            // 2. Outer model boundaries (left of Tank 0 around px in 10..20, right of Tank 1 around px in 60..70)
            // retain grayscale AA when model AA is active, and stay binary when Off.
            let left_outer_gray = (10..20)
                .filter(|&px| {
                    let v = m0_l0[idx(px, 64)];
                    v > 0 && v < 255
                })
                .count();
            let right_outer_gray = (60..70)
                .filter(|&px| {
                    let v = m1_l0[idx(px, 64)];
                    v > 0 && v < 255
                })
                .count();
            if aa_level == "Off" {
                assert_eq!(left_outer_gray, 0);
                assert_eq!(right_outer_gray, 0);
            } else {
                assert!(
                    left_outer_gray > 0,
                    "Tank 0 outer model boundary should retain AA grayscale for ({aa_level}, {aa_mode})"
                );
                assert!(
                    right_outer_gray > 0,
                    "Tank 1 outer model boundary should retain AA grayscale for ({aa_level}, {aa_mode})"
                );
            }

            // 3. Support region (px >= 80): Tank 0 emits binary 255 core + grayscale Donut halo collar
            // on layer 0 while Tank 1 stays 0 everywhere in the support region.
            let mut tank_one_core_pixels = 0usize;
            let mut tank_one_halo_pixels = 0usize;
            for py in 0..height {
                for px in 80..width {
                    let v0 = m0_l0[idx(px, py)];
                    let v1 = m1_l0[idx(px, py)];
                    assert_eq!(
                        v1, 0,
                        "Tank 1 must stay 0 in support region at ({px}, {py}) for ({aa_level}, {aa_mode})"
                    );
                    if v0 == 255 {
                        tank_one_core_pixels += 1;
                    } else if v0 > 0 {
                        tank_one_halo_pixels += 1;
                    }
                    assert_eq!(m0_l1[idx(px, py)], 0);
                    assert_eq!(m1_l1[idx(px, py)], 0);
                }
            }
            assert!(
                tank_one_core_pixels > 0,
                "Tank 0 must emit 255 support core pixels for ({aa_level}, {aa_mode})"
            );
            assert!(
                tank_one_halo_pixels > 0,
                "Tank 0 must emit grayscale Donut halo collar pixels around support tip for ({aa_level}, {aa_mode}), got tank_one_halo_pixels={tank_one_halo_pixels}"
            );
            assert!(
                perf.support_merge_ns > 0,
                "perf.support_merge_ns must be > 0 for ({aa_level}, {aa_mode})"
            );
        }
    }
}
