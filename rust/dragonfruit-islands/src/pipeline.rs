//! Island scan Application Service — orchestrates the full pipeline.
//!
//! Ported from `IslandScan/ScanOrchestrator.ts`.
//! Coordinates Phase 1 (per-layer scan) and Phase 2 (island tracking).

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;

use rayon::prelude::*;

use crate::model::*;
use crate::scan::{scan_layer, scan_layer_components};
use crate::tracker::{IslandTracker, SolidBranchTracker};

/// Verification-only mask scan: candidate islands only, no branch tracker and
/// no per-layer solid-mask clones. Verification only reads the detached
/// islands, so all the full-mask layer results kept by the general pipeline
/// are dead weight here.
///
/// Layers are merged/scanned in chunks and fed to the sequential tracker as
/// each chunk completes. This keeps only one chunk of combined masks and
/// labels alive instead of the whole volume, mirroring the streaming scanner.
pub fn run_island_scan_from_mask_layers_verification(
    job: &IslandScanJob,
    model_masks: &[RleMask],
    support_masks: Option<&[RleMask]>,
) -> IslandScanResult {
    const VERIFICATION_CHUNK_LAYERS: usize = 64;
    let num_layers = model_masks.len();

    let mut tracker = IslandTracker::with_candidate_reach(
        job.px_mm,
        job.min_overlap_px,
        job.overlap_neighborhood_px,
        job.cantilever_overlap_neighborhood_px(),
        job.connectivity,
    )
    .with_plate_z(job.bbox_min_z, job.plate_z);
    let mut prev_island_labels: Option<RleLabels> = None;
    // Combined mask of the last layer of the previous chunk, only present when
    // a support mask actually changed that layer. Otherwise the previous
    // layer's model mask is used directly without cloning it.
    let mut prev_combined_last: Option<RleMask> = None;
    let mut chunk_start = 0usize;

    while chunk_start < num_layers {
        let chunk_end = (chunk_start + VERIFICATION_CHUNK_LAYERS).min(num_layers);
        let mut combined: Vec<Option<RleMask>> = match support_masks {
            Some(support) => (chunk_start..chunk_end)
                .into_par_iter()
                .map(|l| match support.get(l) {
                    Some(mask) if !mask.is_blank() => Some(model_masks[l].union(mask)),
                    _ => None,
                })
                .collect(),
            None => vec![None; chunk_end - chunk_start],
        };

        let layer_results: Vec<(RleLabels, Vec<ComponentInfo>)> = {
            let prev_ref: Option<&RleMask> = if chunk_start == 0 {
                None
            } else {
                Some(match &prev_combined_last {
                    Some(mask) => mask,
                    None => &model_masks[chunk_start - 1],
                })
            };
            (chunk_start..chunk_end)
                .into_par_iter()
                .map(|l| {
                    let idx = l - chunk_start;
                    let current = combined[idx].as_ref().unwrap_or(&model_masks[l]);
                    let prev = if idx > 0 {
                        Some(combined[idx - 1].as_ref().unwrap_or(&model_masks[l - 1]))
                    } else {
                        prev_ref
                    };
                    scan_layer_components(
                        current,
                        prev,
                        job.px_mm,
                        job.support_buffer_mm,
                        job.connectivity,
                    )
                })
                .collect()
        };

        for (idx, (labels, components)) in layer_results.iter().enumerate() {
            let l = chunk_start + idx;
            let current = combined[idx].as_ref().unwrap_or(&model_masks[l]);
            let island_labels = tracker.process_layer(
                l as u32,
                labels,
                components,
                prev_island_labels.as_ref(),
                current,
                job.candidate_only,
            );
            prev_island_labels = Some(island_labels);
        }

        prev_combined_last = if chunk_end < num_layers {
            combined.pop().flatten()
        } else {
            None
        };
        chunk_start = chunk_end;
    }

    tracker.finalize_islands(num_layers.saturating_sub(1) as u32);
    let mut result = postprocess_with_mode(
        job.grid.clone(),
        tracker.get_islands(),
        Vec::new(),
        job.layer_height_mm,
        job.min_island_area_mm2,
        job.candidate_only,
    );
    result.sub_volume_branches = Vec::new();
    result
}

/// Per-layer connected-component scan output kept by verification caches so a
/// small support patch only re-scans the layers whose combined masks changed.
pub type VerificationLayerResult = (RleLabels, Vec<ComponentInfo>);

/// Re-scan verification layers while reusing every cached layer whose inputs
/// are unchanged.
///
/// `dirty_layers[l]` must be true whenever the combined mask of layer `l` OR
/// layer `l - 1` changed, because `scan_layer_components` reads both masks.
/// Layers with false keep the exact cached labels/components. When `cached` is
/// `None` (or has the wrong length), every layer is scanned.
pub fn rescan_verification_layers(
    job: &IslandScanJob,
    model_masks: &[RleMask],
    support_masks: Option<&[RleMask]>,
    cached: Option<&Arc<Vec<Arc<VerificationLayerResult>>>>,
    dirty_layers: &[bool],
) -> Arc<Vec<Arc<VerificationLayerResult>>> {
    rescan_verification_layers_impl(job, model_masks, support_masks, cached, dirty_layers)
}

/// Same as `rescan_verification_layers`, accepting `Arc<RleMask>` layers so
/// incremental patch merges can share unchanged masks without cloning.
pub fn rescan_verification_layers_shared(
    job: &IslandScanJob,
    model_masks: &[RleMask],
    support_masks: Option<&[Arc<RleMask>]>,
    cached: Option<&Arc<Vec<Arc<VerificationLayerResult>>>>,
    dirty_layers: &[bool],
) -> Arc<Vec<Arc<VerificationLayerResult>>> {
    rescan_verification_layers_impl(job, model_masks, support_masks, cached, dirty_layers)
}

fn rescan_verification_layers_impl<S: AsRef<RleMask> + Sync>(
    job: &IslandScanJob,
    model_masks: &[RleMask],
    support_masks: Option<&[S]>,
    cached: Option<&Arc<Vec<Arc<VerificationLayerResult>>>>,
    dirty_layers: &[bool],
) -> Arc<Vec<Arc<VerificationLayerResult>>> {
    const VERIFICATION_CHUNK_LAYERS: usize = 64;
    let num_layers = model_masks.len();
    let cached = cached.filter(|cached| cached.len() == num_layers);
    let mut slots: Vec<Option<Arc<VerificationLayerResult>>> = vec![None; num_layers];
    if let Some(cached) = cached {
        for (l, slot) in slots.iter_mut().enumerate() {
            if !dirty_layers.get(l).copied().unwrap_or(true) {
                *slot = Some(cached[l].clone());
            }
        }
    }
    let dirty_indices: Vec<usize> = slots
        .iter()
        .enumerate()
        .filter(|(_, slot)| slot.is_none())
        .map(|(l, _)| l)
        .collect();
    let mut cursor = 0usize;
    while cursor < dirty_indices.len() {
        let chunk_first = dirty_indices[cursor];
        let chunk_bound = chunk_first + VERIFICATION_CHUNK_LAYERS;
        let mut chunk_end = cursor;
        while chunk_end < dirty_indices.len() && dirty_indices[chunk_end] < chunk_bound {
            chunk_end += 1;
        }
        let chunk_indices = &dirty_indices[cursor..chunk_end];

        let mut needed: Vec<usize> = Vec::with_capacity(chunk_indices.len() * 2);
        for &l in chunk_indices {
            if l > 0 {
                needed.push(l - 1);
            }
            needed.push(l);
        }
        needed.sort_unstable();
        needed.dedup();
        let combined: Vec<Option<RleMask>> = needed
            .par_iter()
            .map(|&l| match support_masks {
                Some(support) => match support.get(l).map(|m| m.as_ref()) {
                    Some(mask) if !mask.is_blank() => Some(model_masks[l].union(mask)),
                    _ => None,
                },
                None => None,
            })
            .collect();

        let scanned: Vec<VerificationLayerResult> = chunk_indices
            .par_iter()
            .map(|&l| {
                let current = match needed.binary_search(&l) {
                    Ok(idx) => combined[idx].as_ref().unwrap_or(&model_masks[l]),
                    Err(_) => &model_masks[l],
                };
                let prev = if l > 0 {
                    Some(match needed.binary_search(&(l - 1)) {
                        Ok(idx) => combined[idx].as_ref().unwrap_or(&model_masks[l - 1]),
                        Err(_) => &model_masks[l - 1],
                    })
                } else {
                    None
                };
                scan_layer_components(
                    current,
                    prev,
                    job.px_mm,
                    job.support_buffer_mm,
                    job.connectivity,
                )
            })
            .collect();

        for (&l, result) in chunk_indices.iter().zip(scanned) {
            slots[l] = Some(Arc::new(result));
        }
        cursor = chunk_end;
    }
    Arc::new(
        slots
            .into_iter()
            .map(|slot| slot.expect("every verification layer is cached or scanned"))
            .collect(),
    )
}

/// Track islands over precomputed candidate-only verification layer results.
///
/// `scan_layer_components` results depend only on the current and previous
/// combined masks, so callers can reuse unchanged layers and still replay the
/// sequential tracker over the exact same `(labels, components)` sequence as
/// `run_island_scan_from_mask_layers_verification`.
pub fn run_island_scan_from_verification_layer_results(
    job: &IslandScanJob,
    layer_results: &[Arc<VerificationLayerResult>],
) -> IslandScanResult {
    assert!(
        job.candidate_only,
        "precomputed verification layer results require candidate_only jobs"
    );
    let num_layers = layer_results.len();
    let mut tracker = IslandTracker::with_candidate_reach(
        job.px_mm,
        job.min_overlap_px,
        job.overlap_neighborhood_px,
        job.cantilever_overlap_neighborhood_px(),
        job.connectivity,
    )
    .with_plate_z(job.bbox_min_z, job.plate_z);
    let mut prev_island_labels: Option<RleLabels> = None;
    // Candidate-only tracking does not read the solid mask; pass one reusable
    // blank mask instead of materializing combined masks for unchanged layers.
    let solid_mask = RleMask::empty(job.grid.width, job.grid.height);
    for (l, result) in layer_results.iter().enumerate() {
        let (labels, components) = result.as_ref();
        let island_labels = tracker.process_layer(
            l as u32,
            labels,
            components,
            prev_island_labels.as_ref(),
            &solid_mask,
            job.candidate_only,
        );
        prev_island_labels = Some(island_labels);
    }
    tracker.finalize_islands(num_layers.saturating_sub(1) as u32);
    let mut result = postprocess_with_mode(
        job.grid.clone(),
        tracker.get_islands(),
        Vec::new(),
        job.layer_height_mm,
        job.min_island_area_mm2,
        job.candidate_only,
    );
    result.sub_volume_branches = Vec::new();
    result
}

/// Run the full island detection pipeline.
///
/// Phase 1: Per-layer scan (**parallel** via rayon)
/// Phase 2: Sequential island tracking
/// Phase 3: Volume calculation and filtering
pub fn run_island_scan(
    job: &IslandScanJob,
    masks: &[RleMask],
    on_progress: Option<&(dyn Fn(u32, u32) + Sync)>,
) -> IslandScanResult {
    let num_layers = masks.len();

    // Phase 1: Per-layer scan — embarrassingly parallel.
    // Each layer only reads masks[i] and masks[i-1] (immutable input).
    let progress = AtomicU32::new(0);
    let layer_results: Vec<ScanLayerResult> = (0..num_layers)
        .into_par_iter()
        .map(|i| {
            let prev = if i > 0 { Some(&masks[i - 1]) } else { None };
            let result = scan_layer(
                &masks[i],
                prev,
                job.px_mm,
                job.support_buffer_mm,
                job.connectivity,
            );
            let done = progress.fetch_add(1, Ordering::Relaxed) + 1;
            if let Some(cb) = on_progress {
                cb(done, num_layers as u32 * 2);
            }
            result
        })
        .collect();

    // Phase 2: Sequential island tracking + SolidBranchTracker sidecar
    let mut tracker = IslandTracker::with_candidate_reach(
        job.px_mm,
        job.min_overlap_px,
        job.overlap_neighborhood_px,
        job.cantilever_overlap_neighborhood_px(),
        job.connectivity,
    )
    .with_plate_z(job.bbox_min_z, job.plate_z);
    let mut branch_tracker = SolidBranchTracker::new(
        job.grid.clone(),
        job.layer_height_mm,
        job.bbox_min_z,
        job.connectivity,
        num_layers as u32,
    )
    .with_plate_z(job.plate_z);
    let mut island_labels_per_layer: Vec<RleLabels> = Vec::with_capacity(num_layers);

    for (l, lr) in layer_results.iter().enumerate() {
        let prev_labels = if l > 0 {
            Some(&island_labels_per_layer[l - 1])
        } else {
            None
        };

        let island_labels = tracker.process_layer(
            l as u32,
            &lr.labels,
            &lr.components,
            prev_labels,
            &lr.solid_mask,
            job.candidate_only,
        );
        branch_tracker.process_layer(l as u32, &lr.solid_mask);
        island_labels_per_layer.push(island_labels);

        if let Some(cb) = on_progress {
            cb(num_layers as u32 + l as u32 + 1, num_layers as u32 * 2);
        }
    }

    tracker.finalize_islands(num_layers.saturating_sub(1) as u32);

    // Phase 3: Volume calculation, max-area, placeholder resolution, and
    // min-area filtering — shared with the streaming pipeline.
    let mut result = postprocess_with_mode(
        job.grid.clone(),
        tracker.get_islands(),
        island_labels_per_layer,
        job.layer_height_mm,
        job.min_island_area_mm2,
        job.candidate_only,
    );
    result.sub_volume_branches = branch_tracker.finalize();
    result
}

/// Run the island pipeline over cached model masks plus optional support-only
/// masks. Mirrors `run_island_scan_streaming(..., store_labels=false)` without
/// storing labels, and avoids re-rasterizing model triangles between passes.
pub fn run_island_scan_from_mask_layers(
    job: &IslandScanJob,
    model_masks: &[RleMask],
    support_masks: Option<&[RleMask]>,
) -> IslandScanResult {
    let num_layers = model_masks.len();
    let combined: Option<Vec<RleMask>> = support_masks.map(|support| {
        (0..num_layers)
            .into_par_iter()
            .map(|l| model_masks[l].union(&support[l]))
            .collect()
    });
    let masks: &[RleMask] = combined.as_deref().unwrap_or(model_masks);
    let layer_results: Vec<ScanLayerResult> = (0..num_layers)
        .into_par_iter()
        .map(|l| {
            let prev = if l > 0 { Some(&masks[l - 1]) } else { None };
            scan_layer(
                &masks[l],
                prev,
                job.px_mm,
                job.support_buffer_mm,
                job.connectivity,
            )
        })
        .collect();

    let mut tracker = IslandTracker::with_candidate_reach(
        job.px_mm,
        job.min_overlap_px,
        job.overlap_neighborhood_px,
        job.cantilever_overlap_neighborhood_px(),
        job.connectivity,
    )
    .with_plate_z(job.bbox_min_z, job.plate_z);
    let mut branch_tracker = SolidBranchTracker::new(
        job.grid.clone(),
        job.layer_height_mm,
        job.bbox_min_z,
        job.connectivity,
        num_layers as u32,
    )
    .with_plate_z(job.plate_z);

    let mut prev_island_labels: Option<RleLabels> = None;
    for (l, lr) in layer_results.iter().enumerate() {
        let island_labels = tracker.process_layer(
            l as u32,
            &lr.labels,
            &lr.components,
            prev_island_labels.as_ref(),
            &lr.solid_mask,
            job.candidate_only,
        );
        branch_tracker.process_layer(l as u32, &lr.solid_mask);
        prev_island_labels = Some(island_labels);
    }
    tracker.finalize_islands(num_layers.saturating_sub(1) as u32);
    let mut result = postprocess_with_mode(
        job.grid.clone(),
        tracker.get_islands(),
        Vec::new(),
        job.layer_height_mm,
        job.min_island_area_mm2,
        job.candidate_only,
    );
    result.sub_volume_branches = branch_tracker.finalize();
    result
}

/// Phase 3 of the island pipeline: volume calculation, max-area, placeholder
/// dropping, true-parent resolution, and min-area filtering. Shared by the
/// batch (`run_island_scan`) and streaming (`run_island_scan_streaming`)
/// orchestrators so both produce identical post-processing.
pub fn postprocess(
    grid: GridRef,
    islands: Vec<Island>,
    island_labels_per_layer: Vec<RleLabels>,
    layer_height_mm: f64,
    min_island_area_mm2: f64,
) -> IslandScanResult {
    postprocess_with_mode(
        grid,
        islands,
        island_labels_per_layer,
        layer_height_mm,
        min_island_area_mm2,
        false,
    )
}

pub fn postprocess_with_mode(
    grid: GridRef,
    mut islands: Vec<Island>,
    mut island_labels_per_layer: Vec<RleLabels>,
    layer_height_mm: f64,
    min_island_area_mm2: f64,
    candidate_only: bool,
) -> IslandScanResult {
    let mut placeholder_to_parent: HashMap<IslandId, IslandId> = HashMap::new();
    for island in &mut islands {
        let mut volume = 0.0;
        let mut max_area = 0.0_f64;
        for &area_mm2 in island.per_layer_area_mm2.values() {
            volume += area_mm2 * layer_height_mm;
            if area_mm2 > max_area {
                max_area = area_mm2;
            }
        }
        island.volume_mm3 = Some(volume);
        island.max_area_mm2 = Some(max_area);
        if island.is_merged_placeholder {
            if let Some(pid) = island.parent_id {
                placeholder_to_parent.insert(island.id, pid);
            }
        }
    }

    let filtered_islands: Vec<Island> = islands
        .into_iter()
        .filter(|i| {
            if i.is_merged_placeholder {
                return false;
            }
            let effective_area = if candidate_only {
                i.pre_merge_max_area_mm2.or(i.max_area_mm2)
            } else {
                i.max_area_mm2
            }
            .unwrap_or(0.0);
            (candidate_only && i.is_detached && i.max_area_mm2.unwrap_or(0.0) > 0.0)
                || effective_area >= min_island_area_mm2
        })
        .collect();

    if !island_labels_per_layer.is_empty() {
        let filtered_ids: HashSet<IslandId> = filtered_islands.iter().map(|i| i.id).collect();
        island_labels_per_layer
            .par_iter_mut()
            .for_each(|layer_labels| {
                for row in &mut layer_labels.rows {
                    for run in row.iter_mut() {
                        if run.id > 0 {
                            let island_id = IslandId(run.id as u32);
                            if placeholder_to_parent.contains_key(&island_id) {
                                let resolved =
                                    resolve_true_parent(island_id, &placeholder_to_parent);
                                run.id = resolved.0 as i32;
                            } else if !filtered_ids.contains(&island_id) {
                                run.id = 0;
                            }
                        }
                    }
                }
            });
    }

    IslandScanResult {
        grid,
        islands: filtered_islands,
        island_labels_per_layer,
        sub_volume_branches: Vec::new(),
    }
}

/// Resolve placeholder chains to find the true parent.
fn resolve_true_parent(
    island_id: IslandId,
    placeholder_to_parent: &HashMap<IslandId, IslandId>,
) -> IslandId {
    let mut current = island_id;
    for _ in 0..16 {
        match placeholder_to_parent.get(&current) {
            Some(&parent) => current = parent,
            None => return current,
        }
    }
    let mut visited = HashSet::new();
    while let Some(&parent) = placeholder_to_parent.get(&current) {
        if !visited.insert(current) {
            break;
        }
        current = parent;
    }
    current
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use crate::pipeline::*;
    use crate::rle::rle_encode;

    fn make_job(width: i32, height: i32, num_layers: u32) -> IslandScanJob {
        IslandScanJob {
            px_mm: 0.05,
            support_buffer_mm: 0.1,
            connectivity: Connectivity::Four,
            min_island_area_mm2: 0.0001,
            layer_height_mm: 0.05,
            grid: GridRef {
                origin_x: 0.0,
                origin_z: 0.0,
                width,
                height,
                px_mm: 0.05,
            },
            num_layers,
            min_overlap_px: 1,
            overlap_neighborhood_px: 1,
            candidate_only: false,
            bbox_min_z: 0.0,
            plate_z: 0.0,
        }
    }

    #[test]
    fn pipeline_single_cube_no_islands_after_layer_0() {
        let w = 5;
        let h = 5;
        // A solid 3x3 block present on all layers
        #[rustfmt::skip]
        let data: Vec<u8> = vec![
            0,0,0,0,0,
            0,1,1,1,0,
            0,1,1,1,0,
            0,1,1,1,0,
            0,0,0,0,0,
        ];
        let mask = rle_encode(&data, w, h);
        let masks = vec![mask.clone(), mask.clone(), mask.clone()];

        let job = make_job(w, h, 3);
        let result = run_island_scan(&job, &masks, None);

        // Layer 0 creates one island (everything unsupported).
        // Layers 1-2 are fully supported → no new candidates, but the island continues.
        assert!(!result.islands.is_empty());
        let main = &result.islands[0];
        assert_eq!(main.first_layer, 0);
    }

    #[test]
    fn pipeline_two_separated_cubes() {
        let w = 10;
        let h = 1;
        #[rustfmt::skip]
        let data: Vec<u8> = vec![1,1,0,0,0,0,0,0,1,1];
        let mask = rle_encode(&data, w, h);
        let masks = vec![mask.clone(), mask.clone()];

        let job = make_job(w, h, 2);
        let result = run_island_scan(&job, &masks, None);

        assert_eq!(result.islands.len(), 2);
    }

    #[test]
    fn pipeline_overhang_creates_new_island() {
        let w = 10;
        let h = 1;
        // Layer 0: narrow base
        let base: Vec<u8> = vec![0, 0, 0, 1, 1, 1, 0, 0, 0, 0];
        // Layer 1: wider (overhangs on both sides with 0 buffer)
        let wide: Vec<u8> = vec![0, 1, 1, 1, 1, 1, 1, 1, 0, 0];

        let mask0 = rle_encode(&base, w, h);
        let mask1 = rle_encode(&wide, w, h);
        let masks = vec![mask0, mask1];

        let job = IslandScanJob {
            support_buffer_mm: 0.0, // No buffer → strict overhang detection
            ..make_job(w, h, 2)
        };
        let result = run_island_scan(&job, &masks, None);

        // Should have the base island from layer 0, plus overhang candidates from layer 1
        assert!(!result.islands.is_empty());
    }

    #[test]
    fn nbr01_candidate_moat_chains_sloped_cantilever_across_layers() {
        // B = 0.25 / 0.05 = 5 px; stepping 6 px/layer leaves a 5-px support moat
        // between consecutive layers' candidate strips.
        let w = 64;
        let h = 4;
        let px_mm = 0.05;
        let support_buffer_mm = 0.25;

        let mut masks = Vec::new();
        for l in 0..5i32 {
            let mut data = vec![0u8; (w * h) as usize];
            let x_start = l * 6;
            let x_end = x_start + 12;
            for y in 1..3 {
                for x in x_start..x_end {
                    data[(y * w + x) as usize] = 1;
                }
            }
            masks.push(rle_encode(&data, w, h));
        }

        let job = IslandScanJob {
            px_mm,
            support_buffer_mm,
            connectivity: Connectivity::Eight,
            min_island_area_mm2: 0.0001,
            layer_height_mm: 0.05,
            grid: GridRef {
                origin_x: 0.0,
                origin_z: 0.0,
                width: w,
                height: h,
                px_mm,
            },
            num_layers: 5,
            min_overlap_px: 1,
            overlap_neighborhood_px: 1,
            candidate_only: true,
            bbox_min_z: 0.0,
            plate_z: 0.0,
        };

        let result = run_island_scan(&job, &masks, None);
        assert_eq!(job.cantilever_overlap_neighborhood_px(), 6);
        assert_eq!(
            result.islands.len(),
            1,
            "expected 1 chained cantilever island, got {}",
            result.islands.len(),
        );
        assert_eq!(result.islands[0].first_layer, 0);
        assert_eq!(result.islands[0].last_layer, 4);

        // In solid mode (candidate_only: false), two columns separated by a 4-px
        // gap must stay separate instead of merging via inflated B + 1 = 6 neighborhood.
        let mut col_data = vec![0u8; (w * h) as usize];
        for y in 1..3 {
            for x in 2..6 {
                col_data[(y * w + x) as usize] = 1;
            }
            for x in 10..14 {
                col_data[(y * w + x) as usize] = 1;
            }
        }
        let col_mask = rle_encode(&col_data, w, h);
        let solid_masks = vec![col_mask.clone(), col_mask.clone(), col_mask];
        let solid_job = IslandScanJob {
            num_layers: 3,
            candidate_only: false,
            ..job
        };
        assert_eq!(solid_job.overlap_neighborhood_px, 1);
        assert_eq!(solid_job.cantilever_overlap_neighborhood_px(), 6);
        let solid_result = run_island_scan(&solid_job, &solid_masks, None);
        assert_eq!(solid_result.islands.len(), 2);
    }

    #[test]
    fn nbr03_oblique_staircase_edge_unifies_under_eight_connectivity() {
        let w = 24;
        let h = 4;
        // Layer 0: [0, 10) at row 1
        let mut d0 = vec![0u8; (w * h) as usize];
        for x in 0..10 {
            d0[w as usize + x] = 1;
        }
        // Layer 1: [0, 10) at row 1 and [10, 20) at row 2 (diagonal corner at (9,1)-(10,2))
        let mut d1 = d0.clone();
        for x in 10..20 {
            d1[2 * w as usize + x] = 1;
        }
        let m0 = rle_encode(&d0, w, h);
        let m1 = rle_encode(&d1, w, h);

        let base_job = IslandScanJob {
            support_buffer_mm: 0.0,
            overlap_neighborhood_px: 0,
            num_layers: 2,
            ..make_job(w, h, 2)
        };

        // Single-layer staircase: 2 islands under Four, 1 island under Eight
        let single_four = run_island_scan(
            &IslandScanJob {
                num_layers: 1,
                connectivity: Connectivity::Four,
                ..base_job.clone()
            },
            std::slice::from_ref(&m1),
            None,
        );
        assert_eq!(single_four.islands.len(), 2);

        let single_eight = run_island_scan(
            &IslandScanJob {
                num_layers: 1,
                connectivity: Connectivity::Eight,
                ..base_job.clone()
            },
            std::slice::from_ref(&m1),
            None,
        );
        assert_eq!(single_eight.islands.len(), 1);

        // Multi-layer solid-mode: process_subsequent_layer must also respect Eight vs Four
        let multi_four = run_island_scan(
            &IslandScanJob {
                connectivity: Connectivity::Four,
                ..base_job.clone()
            },
            &[m0.clone(), m1.clone()],
            None,
        );
        assert_eq!(multi_four.islands.len(), 2);

        let multi_eight = run_island_scan(
            &IslandScanJob {
                connectivity: Connectivity::Eight,
                ..base_job
            },
            &[m0, m1],
            None,
        );
        assert_eq!(multi_eight.islands.len(), 1);
    }

    #[test]
    fn c2_cantilever_saddle_merge_direct_completion_and_pre_merge_area_gate() {
        let w = 48;
        let h = 24;
        let px_mm = 0.05; // 1px = 0.0025 mm2
        let support_buffer_mm = 0.25; // B = 5 -> cantilever reach = 6

        let paint_rect = |data: &mut Vec<u8>, x0: i32, x1: i32, y0: i32, y1: i32| {
            for y in y0..y1 {
                for x in x0..x1 {
                    data[(y * w + x) as usize] = 1;
                }
            }
        };

        // Layer 0 & 1: two distant vertical pillars
        let mut d0 = vec![0u8; (w * h) as usize];
        paint_rect(&mut d0, 1, 4, 2, 10);
        paint_rect(&mut d0, 34, 37, 2, 10);
        let m0 = rle_encode(&d0, w, h);
        let m1 = m0.clone();

        // Layer 2: two tiny attached cantilever prongs (C_2 left: x=9..11, y=5 => 2px = 0.005 mm2;
        // C_2 right: x=27..29, y=5 => 2px = 0.005 mm2)
        let mut d2 = d0.clone();
        paint_rect(&mut d2, 1, 11, 5, 6);
        paint_rect(&mut d2, 27, 37, 5, 6);
        let m2 = rle_encode(&d2, w, h);

        // Layer 3: unified bridge stepping out in +Y to y=11..13 (dy=6 > B=5 from y=5, <= B+1=6)
        let mut d3 = d2.clone();
        paint_rect(&mut d3, 1, 37, 5, 13);
        let m3 = rle_encode(&d3, w, h);

        // Layer 4: bridge steps further out to y=18..20 (C_4 rim)
        let mut d4 = d3.clone();
        paint_rect(&mut d4, 1, 37, 5, 20);
        let m4 = rle_encode(&d4, w, h);

        let masks = vec![m0, m1, m2, m3, m4];

        // Case 1: min_island_area_mm2 below pre_merge_max_area_mm2 (0.002 < 0.005)
        // Both L2 cantilever prongs must survive with zero PendingMerge placeholders, and survivor reaches L4.
        let low_gate_job = IslandScanJob {
            px_mm,
            support_buffer_mm,
            connectivity: Connectivity::Eight,
            min_island_area_mm2: 0.002,
            layer_height_mm: 0.05,
            grid: GridRef {
                origin_x: 0.0,
                origin_z: 0.0,
                width: w,
                height: h,
                px_mm,
            },
            num_layers: 5,
            min_overlap_px: 1,
            overlap_neighborhood_px: 1,
            candidate_only: true,
            bbox_min_z: 0.0,
            plate_z: 0.0,
        };
        let low_res = run_island_scan(&low_gate_job, &masks, None);
        let l2_islands: Vec<&Island> = low_res
            .islands
            .iter()
            .filter(|i| i.first_layer == 2)
            .collect();
        assert_eq!(
            l2_islands.len(),
            2,
            "both L2 cantilever prongs must survive direct saddle completion"
        );
        assert!(
            low_res.islands.iter().all(|i| !i.is_merged_placeholder),
            "candidate_only saddle merge must NOT leave PendingMerge placeholders"
        );
        assert!(
            l2_islands.iter().any(|i| i.last_layer == 4),
            "surviving ancestor must continue through layer 4"
        );
        for prong in &l2_islands {
            assert!(!prong.is_detached);
            assert!(prong.parent_id.is_none());
            assert!(
                (prong.pre_merge_max_area_mm2.unwrap_or(0.0) - 0.005).abs() < 1e-6,
                "pre_merge_max_area_mm2 must stay frozen at 0.005 mm2, got {:?}",
                prong.pre_merge_max_area_mm2
            );
        }

        // Case 2: min_island_area_mm2 above pre_merge_max_area_mm2 (0.02 > 0.005) yet below post-merge saddle (0.09)
        // Sub-threshold CantileverFringe prongs must be filtered out instead of bypassing min_area via merged bridge!
        let high_gate_job = IslandScanJob {
            min_island_area_mm2: 0.02,
            ..low_gate_job
        };
        let high_res = run_island_scan(&high_gate_job, &masks, None);
        assert!(
            !high_res.islands.iter().any(|i| i.first_layer == 2),
            "sub-threshold CantileverFringe prongs must NOT bypass min_island_area_mm2 via post-merge saddle area"
        );
    }

    #[test]
    fn c2_detached_tip_rescued_from_wall_halo_chains_upper_rings_and_preserves_detached() {
        let w = 32;
        let h = 16;
        let px_mm = 0.05;
        let support_buffer_mm = 0.25; // B = 5 -> cantilever reach = 6

        let paint_rect = |data: &mut Vec<u8>, x0: i32, x1: i32, y0: i32, y1: i32| {
            for y in y0..y1 {
                for x in x0..x1 {
                    data[(y * w + x) as usize] = 1;
                }
            }
        };

        // Layer 0: vertical wall x=1..5, y=2..14
        let mut d0 = vec![0u8; (w * h) as usize];
        paint_rect(&mut d0, 1, 5, 2, 14);
        let m0 = rle_encode(&d0, w, h);

        // Layer 1: wall continues + detached needle at x=7..9, y=6..8 (2px from wall -> inside B=5 halo)
        let mut d1 = d0.clone();
        paint_rect(&mut d1, 7, 9, 6, 8);
        let m1 = rle_encode(&d1, w, h);

        // Layer 2: wall continues + needle widens rightward to x=7..16, y=5..9 (C_2 outer rim at x=14..16, 6px from x=8)
        let mut d2 = d1.clone();
        paint_rect(&mut d2, 7, 16, 5, 9);
        let m2 = rle_encode(&d2, w, h);

        let job = IslandScanJob {
            px_mm,
            support_buffer_mm,
            connectivity: Connectivity::Eight,
            min_island_area_mm2: 0.05, // larger than birth tip (4px = 0.01 mm2)
            layer_height_mm: 0.05,
            grid: GridRef {
                origin_x: 0.0,
                origin_z: 0.0,
                width: w,
                height: h,
                px_mm,
            },
            num_layers: 3,
            min_overlap_px: 1,
            overlap_neighborhood_px: 1,
            candidate_only: true,
            bbox_min_z: 0.0,
            plate_z: 0.0,
        };

        let res = run_island_scan(&job, &[m0, m1, m2], None);
        let tip = res
            .islands
            .iter()
            .find(|i| i.first_layer == 1)
            .expect("detached tip born at layer 1 must survive");
        assert!(
            tip.is_detached,
            "chained upper rings must preserve birth is_detached"
        );
        assert_eq!(tip.last_layer, 2);
    }

    #[test]
    fn c2_solid_mode_pending_merge_uses_max_area_not_pre_merge_max_area() {
        let w = 12;
        let h = 10;
        let px_mm = 0.05; // 1 px = 0.0025 mm2

        let paint_rect = |data: &mut Vec<u8>, x0: i32, x1: i32, y0: i32, y1: i32| {
            for y in y0..y1 {
                for x in x0..x1 {
                    data[(y * w + x) as usize] = 1;
                }
            }
        };

        // Layer 0: two tiny 2-px islands (0.005 mm2 each < min_island_area_mm2 = 0.02)
        let mut d0 = vec![0u8; (w * h) as usize];
        paint_rect(&mut d0, 1, 3, 4, 5);
        paint_rect(&mut d0, 9, 11, 4, 5);
        let m0 = rle_encode(&d0, w, h);

        // Layers 1..=32 (past merge_eval_window = 30): merged solid block of 36 px (0.09 mm2 >= 0.02)
        let mut d_solid = vec![0u8; (w * h) as usize];
        paint_rect(&mut d_solid, 1, 11, 3, 7); // 10 x 4 = 40 px = 0.10 mm2
        let m_solid = rle_encode(&d_solid, w, h);

        let mut masks = Vec::with_capacity(33);
        masks.push(m0);
        for _ in 1..33 {
            masks.push(m_solid.clone());
        }

        let job = IslandScanJob {
            px_mm,
            support_buffer_mm: 0.1,
            connectivity: Connectivity::Eight,
            min_island_area_mm2: 0.02,
            layer_height_mm: 0.05,
            grid: GridRef {
                origin_x: 0.0,
                origin_z: 0.0,
                width: w,
                height: h,
                px_mm,
            },
            num_layers: masks.len() as u32,
            min_overlap_px: 1,
            overlap_neighborhood_px: 1,
            candidate_only: false,
            bbox_min_z: 0.0,
            plate_z: 0.0,
        };

        let res = run_island_scan(&job, &masks, None);
        assert!(
            !res.islands.is_empty(),
            "solid-mode PendingMerge growth (0.10 mm2 >= 0.02) must NOT be blocked by pre_merge_max_area_mm2"
        );
        assert!(res.islands[0].max_area_mm2.unwrap_or(0.0) >= 0.09);
    }

    #[allow(clippy::too_many_arguments)]
    fn paint_mm_rect(
        data: &mut [u8],
        w: i32,
        h: i32,
        px_mm: f64,
        x0_mm: f64,
        x1_mm: f64,
        y0_mm: f64,
        y1_mm: f64,
    ) {
        let col0 = ((x0_mm / px_mm).floor() as i32).max(0);
        let col1 = ((x1_mm / px_mm).ceil() as i32).min(w);
        let row0 = ((y0_mm / px_mm).floor() as i32).max(0);
        let row1 = ((y1_mm / px_mm).ceil() as i32).min(h);
        for r in row0..row1 {
            for c in col0..col1 {
                data[(r * w + c) as usize] = 1;
            }
        }
    }

    #[test]
    fn opt_a_60deg_tilted_rapier_under_candidate_only_and_parallel_no_crosslink() {
        let px_mm = 0.05;
        let layer_h = 0.05;
        let w = 280; // 14.0 mm
        let h = 40; // 2.0 mm
        let num_layers = 140; // 7.0 mm
        let mut masks = Vec::with_capacity(num_layers);
        let tan60 = 60.0_f64.to_radians().tan();

        for l in 0..num_layers {
            let mut d = vec![0u8; (w * h) as usize];
            // Grounded vertical hilt/root: x in [10.0, 12.5], y in [0.4, 1.6]
            paint_mm_rect(&mut d, w, h, px_mm, 10.0, 12.5, 0.4, 1.6);
            // 60-deg tilted rapier starting in mid-air at layer 10 (z ~= 0.55) at x=1.5,
            // moving +X at dx/dz = tan(60) until merging into hilt around z=5.5 (l=110)
            if (10..=115).contains(&l) {
                let dz = (l - 10) as f64 * layer_h;
                let cx = 1.5 + dz * tan60;
                paint_mm_rect(&mut d, w, h, px_mm, cx - 0.4, cx + 0.4, 0.75, 1.25);
            }
            masks.push(rle_encode(&d, w, h));
        }

        let job = IslandScanJob {
            px_mm,
            support_buffer_mm: 0.25,
            connectivity: Connectivity::Eight,
            min_island_area_mm2: 0.02,
            layer_height_mm: layer_h,
            grid: GridRef {
                origin_x: 0.0,
                origin_z: -(h as f64) * px_mm,
                width: w,
                height: h,
                px_mm,
            },
            num_layers: num_layers as u32,
            min_overlap_px: 1,
            overlap_neighborhood_px: 1,
            candidate_only: true,
            bbox_min_z: 0.0,
            plate_z: 0.0,
        };

        let res = run_island_scan(&job, &masks, None);
        // Existing island detection output unchanged: grounded hilt + detached rapier tip at l=10
        assert!(res.islands.iter().any(|i| i.first_layer == 0));
        assert!(res
            .islands
            .iter()
            .any(|i| i.first_layer == 10 && i.is_detached));

        let rapier = res
            .sub_volume_branches
            .iter()
            .find(|b| !b.grounded && !b.bottom_anchored)
            .expect("expected floating 60-deg tilted rapier branch");
        assert!(
            rapier.merged_into_root,
            "rapier must merge into grounded hilt"
        );
        assert!(!rapier.split_from_parent);
        assert!(rapier.h_span_mm >= 3.5, "h_span={}", rapier.h_span_mm);
        assert!(rapier.vol_mm3 >= 0.8, "vol={}", rapier.vol_mm3);
        assert!(
            (rapier.axis_unit[2] - 0.5).abs() < 0.08,
            "60deg tilt from Z gives axis_unit.z ~= cos(60)=0.5, got {:?}",
            rapier.axis_unit
        );

        // Close parallel sword + sheath (0.45 mm gap < r_link ~= 0.77 mm) must NOT cross-link
        let mut parallel_masks = Vec::with_capacity(100);
        for _ in 0..100 {
            let mut d = vec![0u8; (w * h) as usize];
            paint_mm_rect(&mut d, w, h, px_mm, 2.0, 3.0, 0.5, 1.5); // sword
            paint_mm_rect(&mut d, w, h, px_mm, 3.45, 4.45, 0.5, 1.5); // sheath 0.45 mm away
            parallel_masks.push(rle_encode(&d, w, h));
        }
        let par_res = run_island_scan(
            &IslandScanJob {
                num_layers: 100,
                ..job
            },
            &parallel_masks,
            None,
        );
        assert_eq!(
            par_res.sub_volume_branches.len(),
            2,
            "parallel sword + sheath 0.45 mm apart must stay 2 unlinked branches"
        );
    }

    #[test]
    fn opt_a_upward_sword_1_to_2_split_under_candidate_only() {
        let px_mm = 0.05;
        let layer_h = 0.05;
        let w = 160; // 8.0 mm
        let h = 60; // 3.0 mm
        let num_layers = 120; // 6.0 mm
        let mut masks = Vec::with_capacity(num_layers);

        for l in 0..num_layers {
            let mut d = vec![0u8; (w * h) as usize];
            if l < 20 {
                // Grounded trunk: 4.0 x 1.0 mm = 4.0 mm^2
                paint_mm_rect(&mut d, w, h, px_mm, 1.5, 5.5, 1.0, 2.0);
            } else {
                // Dominant child (2.5 x 1.0 = 2.5 mm^2 >= 0.35 * 4.0 = 1.4) + minor child (0.8 x 1.0 = 0.8 mm^2)
                paint_mm_rect(&mut d, w, h, px_mm, 1.5, 4.0, 1.0, 2.0);
                paint_mm_rect(&mut d, w, h, px_mm, 4.7, 5.5, 1.0, 2.0);
            }
            masks.push(rle_encode(&d, w, h));
        }

        let job = IslandScanJob {
            px_mm,
            support_buffer_mm: 0.25,
            connectivity: Connectivity::Eight,
            min_island_area_mm2: 0.02,
            layer_height_mm: layer_h,
            grid: GridRef {
                origin_x: 0.0,
                origin_z: -(h as f64) * px_mm,
                width: w,
                height: h,
                px_mm,
            },
            num_layers: num_layers as u32,
            min_overlap_px: 1,
            overlap_neighborhood_px: 1,
            candidate_only: true,
            bbox_min_z: 0.0,
            plate_z: 0.0,
        };

        let res = run_island_scan(&job, &masks, None);
        assert_eq!(res.sub_volume_branches.len(), 2);

        let root = res
            .sub_volume_branches
            .iter()
            .find(|b| b.grounded)
            .expect("grounded root branch continues");
        assert!(root.bottom_anchored);
        assert!(!root.split_from_parent);
        assert!(!root.merged_into_root);

        let minor = res
            .sub_volume_branches
            .iter()
            .find(|b| b.split_from_parent)
            .expect("minor split child must spawn");
        assert!(!minor.grounded);
        assert!(minor.bottom_anchored);
        assert!(!minor.merged_into_root);
        assert!(
            (minor.z_birth_mm - 1.05).abs() < 0.26,
            "z_birth={}",
            minor.z_birth_mm
        );
        assert!(minor.h_span_mm >= 3.5);
        assert!(minor.vol_mm3 >= 0.8);
    }

    #[test]
    fn opt_a_1_to_2_to_1_sword_in_sheath_slot_loop() {
        let px_mm = 0.05;
        let layer_h = 0.05;
        let w = 160; // 8.0 mm
        let h = 60; // 3.0 mm
        let num_layers = 140; // 7.0 mm
        let mut masks = Vec::with_capacity(num_layers);

        for l in 0..num_layers {
            let mut d = vec![0u8; (w * h) as usize];
            if !(15..105).contains(&l) {
                // Single unified solid before split and after rejoin
                paint_mm_rect(&mut d, w, h, px_mm, 1.0, 5.5, 1.0, 2.0);
            } else {
                // Split into dominant root (2.4 x 1.0 = 2.4 >= 0.35 * 4.5) and minor prong (1.2 x 1.0)
                paint_mm_rect(&mut d, w, h, px_mm, 1.0, 3.4, 1.0, 2.0);
                paint_mm_rect(&mut d, w, h, px_mm, 4.3, 5.5, 1.0, 2.0);
            }
            masks.push(rle_encode(&d, w, h));
        }

        let job = IslandScanJob {
            px_mm,
            support_buffer_mm: 0.25,
            connectivity: Connectivity::Eight,
            min_island_area_mm2: 0.02,
            layer_height_mm: layer_h,
            grid: GridRef {
                origin_x: 0.0,
                origin_z: -(h as f64) * px_mm,
                width: w,
                height: h,
                px_mm,
            },
            num_layers: num_layers as u32,
            min_overlap_px: 1,
            overlap_neighborhood_px: 1,
            candidate_only: true,
            bbox_min_z: 0.0,
            plate_z: 0.0,
        };

        let res = run_island_scan(&job, &masks, None);
        assert_eq!(res.sub_volume_branches.len(), 2);

        let loop_branch = res
            .sub_volume_branches
            .iter()
            .find(|b| b.split_from_parent && b.merged_into_root)
            .expect("1->2->1 loop branch must have split_from_parent && merged_into_root");
        assert!(loop_branch.bottom_anchored);
        assert!(!loop_branch.grounded);
        assert!(loop_branch.h_span_mm >= 3.5);
        assert!(loop_branch.vol_mm3 >= 0.8);
    }

    #[test]
    fn opt_a_nonzero_bbox_min_z_accuracy_in_batch_scan() {
        let px_mm = 0.1;
        let layer_h = 0.05;
        let w = 20;
        let h = 20;
        let num_layers = 100;
        let bbox_min_z = 25.0;
        let mut d = vec![0u8; (w * h) as usize];
        paint_mm_rect(&mut d, w, h, px_mm, 0.2, 1.8, 0.2, 1.8);
        let mask = rle_encode(&d, w, h);
        let masks = vec![mask; num_layers];
        let job = IslandScanJob {
            px_mm,
            support_buffer_mm: 0.25,
            connectivity: Connectivity::Eight,
            min_island_area_mm2: 0.02,
            layer_height_mm: layer_h,
            grid: GridRef {
                origin_x: 0.0,
                origin_z: -2.0,
                width: w,
                height: h,
                px_mm,
            },
            num_layers: num_layers as u32,
            min_overlap_px: 1,
            overlap_neighborhood_px: 1,
            candidate_only: true,
            bbox_min_z,
            plate_z: 0.0,
        };
        let res = run_island_scan(&job, &masks, None);
        assert_eq!(res.sub_volume_branches.len(), 1);
        let b = &res.sub_volume_branches[0];
        assert!((b.z_birth_mm - (25.05 + 1e-6)).abs() < 1e-4);
        assert!((b.z_merge_mm - (25.0 + 100.0 * 0.05 + 1e-6)).abs() < 1e-4);
    }

    #[test]
    fn verification_mask_scan_matches_general_pipeline() {
        let w = 7;
        let h = 5;
        let mut left = vec![0u8; (w * h) as usize];
        for y in 0..h as usize {
            for x in 0..2usize {
                left[y * w as usize + x] = 1;
            }
        }
        let mut overhang = vec![0u8; (w * h) as usize];
        for y in 0..h as usize {
            for x in 5..7usize {
                overhang[y * w as usize + x] = 1;
            }
        }
        let mut support = vec![0u8; (w * h) as usize];
        for y in 0..h as usize {
            for x in 2..5usize {
                support[y * w as usize + x] = if y % 2 == 0 { 1 } else { 0 };
            }
        }
        let model_masks = vec![rle_encode(&left, w, h), rle_encode(&overhang, w, h)];
        let support_masks = vec![rle_encode(&support, w, h), rle_encode(&support, w, h)];
        let mut job = make_job(w, h, 2);
        job.candidate_only = true;
        let general = run_island_scan_from_mask_layers(&job, &model_masks, Some(&support_masks));
        let verification =
            run_island_scan_from_mask_layers_verification(&job, &model_masks, Some(&support_masks));
        let summarize = |islands: &[Island]| {
            islands
                .iter()
                .map(|i| {
                    (
                        i.id,
                        i.first_layer,
                        i.last_layer,
                        i.is_detached,
                        i.total_area_mm2,
                    )
                })
                .collect::<Vec<_>>()
        };
        assert_eq!(
            summarize(&general.islands),
            summarize(&verification.islands)
        );
        assert_eq!(general.islands.len(), verification.islands.len());
    }

    #[test]
    fn verification_chunking_preserves_previous_mixed_support_mask_across_boundary() {
        let w = 12_i32;
        let h = 6_i32;
        let num_layers = 130_usize;
        let mut model_masks = Vec::with_capacity(num_layers);
        let mut support_masks = Vec::with_capacity(num_layers);
        for l in 0..num_layers {
            let mut data = vec![0u8; (w * h) as usize];
            for y in 0..h as usize {
                for x in 1..3usize {
                    data[y * w as usize + x] = 1;
                }
            }
            // Detached block appearing at the first layer of chunk 1 (layer 64)
            // and the second chunk's last boundary (layer 128).
            if l == 64 || l == 128 {
                for y in 0..h as usize {
                    for x in 8..10usize {
                        data[y * w as usize + x] = 1;
                    }
                }
            }
            model_masks.push(rle_encode(&data, w, h));

            let mut support = vec![0u8; (w * h) as usize];
            // Support directly under the block sits on the last layer of the
            // previous chunk, so the next chunk must carry the combined mask
            // across the chunk boundary.
            if l == 63 || l == 127 {
                for y in 0..h as usize {
                    for x in 8..10usize {
                        support[y * w as usize + x] = 1;
                    }
                }
            }
            support_masks.push(rle_encode(&support, w, h));
        }
        let mut job = make_job(w, h, num_layers as u32);
        job.candidate_only = true;
        let general = run_island_scan_from_mask_layers(&job, &model_masks, Some(&support_masks));
        let verification =
            run_island_scan_from_mask_layers_verification(&job, &model_masks, Some(&support_masks));
        let summarize = |islands: &[Island]| {
            islands
                .iter()
                .map(|i| {
                    (
                        i.id,
                        i.first_layer,
                        i.last_layer,
                        i.is_detached,
                        i.total_area_mm2,
                    )
                })
                .collect::<Vec<_>>()
        };
        let mut general_summary = summarize(&general.islands);
        let mut verification_summary = summarize(&verification.islands);
        general_summary.sort_by_key(|row| row.0 .0);
        verification_summary.sort_by_key(|row| row.0 .0);
        assert_eq!(general_summary, verification_summary);
        assert_eq!(general.islands.len(), verification.islands.len());
    }

    #[test]
    fn incremental_verification_rescan_matches_full_and_reuses_clean_layers() {
        let w = 12_i32;
        let h = 4_i32;
        let num_layers = 10_usize;
        let mut model_masks = Vec::with_capacity(num_layers);
        for l in 0..num_layers {
            let mut data = vec![0u8; (w * h) as usize];
            for y in 0..h as usize {
                for x in 1..3usize {
                    data[y * w as usize + x] = 1;
                }
            }
            if l == 6 {
                for y in 0..h as usize {
                    for x in 8..10usize {
                        data[y * w as usize + x] = 1;
                    }
                }
            }
            model_masks.push(rle_encode(&data, w, h));
        }
        let blank = rle_encode(&vec![0u8; (w * h) as usize], w, h);
        let mut base_support = vec![blank.clone(); num_layers];
        let mut data = vec![0u8; (w * h) as usize];
        for y in 0..h as usize {
            data[y * w as usize + 1] = 1;
        }
        base_support[2] = rle_encode(&data, w, h);

        let mut job = make_job(w, h, num_layers as u32);
        job.candidate_only = true;
        let summarize = |islands: &[Island]| {
            let mut rows = islands
                .iter()
                .map(|i| {
                    (
                        i.id,
                        i.first_layer,
                        i.last_layer,
                        i.is_detached,
                        i.total_area_mm2,
                    )
                })
                .collect::<Vec<_>>();
            rows.sort_by_key(|row| row.0 .0);
            rows
        };

        let initial_layers =
            rescan_verification_layers(&job, &model_masks, Some(&base_support), None, &[]);
        let initial = run_island_scan_from_verification_layer_results(&job, &initial_layers);
        let expected_initial =
            run_island_scan_from_mask_layers_verification(&job, &model_masks, Some(&base_support));
        assert_eq!(
            summarize(&initial.islands),
            summarize(&expected_initial.islands)
        );

        // Patch support at layer 5, directly beneath the detached block that
        // starts on layer 6. Its buffer reaches the block, so both layer 5
        // (changed current mask) and layer 6 (changed previous-layer coupling)
        // must be rescanned.
        let mut patched_support = base_support.clone();
        let mut patch = vec![0u8; (w * h) as usize];
        for y in 0..h as usize {
            for x in 5..8usize {
                patch[y * w as usize + x] = 1;
            }
        }
        let patch_mask = rle_encode(&patch, w, h);
        patched_support[5] = patch_mask.clone();
        let mut dirty = vec![false; num_layers];
        dirty[5] = true;
        dirty[6] = true;

        let updated_layers = rescan_verification_layers(
            &job,
            &model_masks,
            Some(&patched_support),
            Some(&initial_layers),
            &dirty,
        );
        for l in 0..num_layers {
            if l == 5 || l == 6 {
                assert!(
                    !Arc::ptr_eq(&initial_layers[l], &updated_layers[l]),
                    "affected layer {l} must be rescanned"
                );
            } else {
                assert!(
                    Arc::ptr_eq(&initial_layers[l], &updated_layers[l]),
                    "unchanged layer {l} must reuse the cached scan result"
                );
            }
        }
        assert_ne!(
            initial_layers[6].as_ref(),
            updated_layers[6].as_ref(),
            "neighbor-layer coupling must change the layer 6 scan result"
        );

        let updated = run_island_scan_from_verification_layer_results(&job, &updated_layers);
        let expected_updated = run_island_scan_from_mask_layers_verification(
            &job,
            &model_masks,
            Some(&patched_support),
        );
        assert_eq!(
            summarize(&updated.islands),
            summarize(&expected_updated.islands)
        );
    }
}
