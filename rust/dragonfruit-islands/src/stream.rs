use crate::model::*;
use crate::pipeline::postprocess_with_mode;
use crate::rasterize::rasterize_triangles_for_island_scan;
use crate::rle::coarsen_rle_mask;
use crate::scan::scan_layer;
use crate::tracker::{IslandTracker, SolidBranchTracker};
use dragonfruit_slicing_engine::geometry::Triangle;
use rayon::prelude::*;
use std::collections::{HashMap, HashSet};

const EPS: f64 = 1e-6;

/**
 * Layers rasterized ahead of the tracker, in parallel.
 *
 * Rasterization is the largest cost of a scan and is independent per layer;
 * island tracking is not (each layer's labels depend on the previous one).
 * Each chunk is sliced in parallel, then fed to the tracker in order, so the
 * output is bit-identical to the sequential loop while the cores stay busy.
 * The chunk bounds peak memory to this many RLE masks instead of the whole
 * volume, which is the property the streaming pipeline exists for.
 */
const RASTERIZE_CHUNK_LAYERS: usize = 64;

/// Run the island scan using a streaming pipeline.
///
/// Slicing and rasterization are performed sequentially, keeping only the
/// current and previous layer masks in memory.
///
/// - `job`: The island scan configuration.
/// - `triangles`: The parsed model triangles.
/// - `bbox_min_z`: The Z minimum of the model.
/// - `bbox_max_z`: The Z maximum of the model.
/// - `store_labels`: If true, the full 3D labels volume `island_labels_per_layer`
///   is retained and returned (used for Volume Analysis visual overlays).
///   If false, masks are immediately discarded to achieve O(1) memory scalability.
/// - `on_progress`: Progress callback.
pub fn run_island_scan_streaming(
    job: &IslandScanJob,
    triangles: &[Triangle],
    bbox_min_z: f64,
    bbox_max_z: f64,
    store_labels: bool,
    on_progress: Option<&(dyn Fn(u32, u32) + Sync)>,
) -> IslandScanResult {
    run_island_scan_streaming_with_standoff_masks(
        job,
        triangles,
        bbox_min_z,
        bbox_max_z,
        store_labels,
        None,
        on_progress,
    )
    .0
}

/// Streaming island scan with optional on-the-fly coarsened standoff mask capture.
///
/// Always captures compact first-layer birth runs when `store_labels == false`
/// so `extract_first_layer_footprints_world_f32()` works identically to the batch
/// pipeline without retaining the full 3D label volume.
pub fn run_island_scan_streaming_with_standoff_masks(
    job: &IslandScanJob,
    triangles: &[Triangle],
    bbox_min_z: f64,
    bbox_max_z: f64,
    store_labels: bool,
    standoff_grid: Option<&GridRef>,
    on_progress: Option<&(dyn Fn(u32, u32) + Sync)>,
) -> (IslandScanResult, Vec<RleMask>) {
    let num_layers = job.num_layers as usize;

    let mut tracker = IslandTracker::with_candidate_reach(
        job.px_mm,
        job.min_overlap_px,
        job.overlap_neighborhood_px,
        job.cantilever_overlap_neighborhood_px(),
        job.connectivity,
    )
    .with_plate_z(bbox_min_z, job.plate_z);
    let mut branch_tracker = SolidBranchTracker::new(
        job.grid.clone(),
        job.layer_height_mm,
        bbox_min_z,
        job.connectivity,
        num_layers as u32,
    )
    .with_plate_z(job.plate_z);

    // ── Pre-index triangles into Z-buckets (mirrors rasterize_for_island_scan) ──
    // Each triangle goes into every bucket whose Z-band its span overlaps, so a
    // layer only slices triangles whose Z-span can intersect its slice plane
    // instead of iterating all triangles (O(L × T) → O(L × T/L)).
    //
    // The span is expanded by Z_TOL (layer offset 1e-6 + slice epsilon 1e-5 +
    // 10*EPS) so bucket membership is a strict superset of the triangles that
    // can contribute segments at a layer's slice plane — the per-layer slice
    // stays bit-identical to the un-bucketed path (same slice z formula, EPS,
    // loop stitching, and mask semantics; extra triangles are filtered by the
    // same above/below checks inside the slicer).
    const Z_TOL: f64 = 3.0e-5;
    let z_range = bbox_max_z - bbox_min_z;
    let num_z_buckets = num_layers.max(1);
    let mut z_buckets: Vec<Vec<u32>> = vec![Vec::new(); num_z_buckets];
    for (ti, tri) in triangles.iter().enumerate() {
        let tri_min_z = tri.a.z.min(tri.b.z).min(tri.c.z) as f64;
        let tri_max_z = tri.a.z.max(tri.b.z).max(tri.c.z) as f64;
        if tri_max_z + Z_TOL < bbox_min_z || tri_min_z - Z_TOL > bbox_max_z {
            continue; // triangle entirely outside model Z range
        }
        let b_start = if z_range > EPS {
            (((tri_min_z - Z_TOL - bbox_min_z) / z_range) * (num_z_buckets as f64 - 1.0))
                .floor()
                .max(0.0) as usize
        } else {
            0
        };
        let b_end = if z_range > EPS {
            (((tri_max_z + Z_TOL - bbox_min_z) / z_range) * (num_z_buckets as f64 - 1.0))
                .ceil()
                .min(num_z_buckets as f64 - 1.0) as usize
        } else {
            num_z_buckets - 1
        };
        for b in b_start..=b_end {
            z_buckets[b].push(ti as u32);
        }
    }

    let mut prev_mask: Option<RleMask> = None;
    let mut prev_island_labels: Option<RleLabels> = None;
    let mut island_labels_per_layer = Vec::with_capacity(if store_labels { num_layers } else { 0 });
    let mut birth_label_runs: HashMap<i32, Vec<(usize, i32, i32)>> = HashMap::new();
    let mut seen_birth_ids: HashSet<i32> = HashSet::new();
    let mut standoff_masks: Vec<RleMask> =
        Vec::with_capacity(if standoff_grid.is_some() { num_layers } else { 0 });

    let mut chunk_start = 0usize;
    while chunk_start < num_layers {
        let chunk_end = (chunk_start + RASTERIZE_CHUNK_LAYERS).min(num_layers);

        // Rasterize the chunk in parallel. Every layer reads the same immutable
        // triangle list and its own Z-bucket, so the results cannot depend on
        // scheduling, and `collect` keeps them in layer order.
        let masks: Vec<RleMask> = (chunk_start..chunk_end)
            .into_par_iter()
            .map(|l| {
                // Match TS: z = zOffset + (idx + 1) * layerHeight + 1e-6
                let z = bbox_min_z + (l as f64 + 1.0) * job.layer_height_mm + 1e-6;
                let bucket_tris: Vec<&Triangle> = z_buckets[l]
                    .iter()
                    .map(|&ti| &triangles[ti as usize])
                    .collect();
                rasterize_triangles_for_island_scan(
                    &bucket_tris,
                    z,
                    job.grid.width,
                    job.grid.height,
                    job.grid.origin_x,
                    job.grid.origin_z,
                    job.px_mm,
                )
            })
            .collect();

        for (offset, current_mask) in masks.into_iter().enumerate() {
            let l = chunk_start + offset;

            // Scan candidates against previous layer
            let lr = scan_layer(
                &current_mask,
                prev_mask.as_ref(),
                job.px_mm,
                job.support_buffer_mm,
                job.connectivity,
            );

            // Track islands sequentially
            let island_labels = tracker.process_layer(
                l as u32,
                &lr.labels,
                &lr.components,
                prev_island_labels.as_ref(),
                &lr.solid_mask,
                job.candidate_only,
            );
            branch_tracker.process_layer(l as u32, &lr.solid_mask);

            // Update window (older layers are dropped from memory here)
            if let Some(sg) = standoff_grid {
                standoff_masks.push(coarsen_rle_mask(&current_mask, &job.grid, sg));
            }
            prev_mask = Some(current_mask);

            if !store_labels {
                let mut new_ids_this_layer: Vec<i32> = Vec::new();
                for (row, runs) in island_labels.rows.iter().enumerate() {
                    for run in runs {
                        if run.id <= 0 || seen_birth_ids.contains(&run.id) {
                            continue;
                        }
                        let entry = birth_label_runs.entry(run.id).or_insert_with(|| {
                            new_ids_this_layer.push(run.id);
                            Vec::new()
                        });
                        entry.push((row, run.start, run.length));
                    }
                }
                for id in new_ids_this_layer {
                    seen_birth_ids.insert(id);
                }
            }

            prev_island_labels = Some(island_labels.clone());

            if store_labels {
                island_labels_per_layer.push(island_labels);
            }

            if let Some(cb) = on_progress {
                cb(l as u32 + 1, num_layers as u32);
            }
        }

        chunk_start = chunk_end;
    }

    tracker.finalize_islands(num_layers.saturating_sub(1) as u32);

    // Phase 3: Volume calculation, max-area, placeholder resolution, and
    // min-area filtering — shared with the batch pipeline.
    let mut result = postprocess_with_mode(
        job.grid.clone(),
        tracker.get_islands(),
        island_labels_per_layer,
        job.layer_height_mm,
        job.min_island_area_mm2,
        job.candidate_only,
    );
    result.sub_volume_branches = branch_tracker.finalize();
    if !store_labels {
        result.birth_label_runs = birth_label_runs;
    }
    (result, standoff_masks)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::geometry::parse_triangles;
    use crate::model::Connectivity;

    #[test]
    fn test_streaming_cube() {
        // Minimal valid job setup
        let job = IslandScanJob {
            px_mm: 0.05,
            support_buffer_mm: 0.1,
            connectivity: Connectivity::Four,
            min_island_area_mm2: 0.0001,
            layer_height_mm: 0.05,
            grid: GridRef {
                origin_x: 0.0,
                origin_z: 0.0,
                width: 5,
                height: 5,
                px_mm: 0.05,
            },
            num_layers: 3,
            min_overlap_px: 1,
            overlap_neighborhood_px: 1,
            candidate_only: false,
            bbox_min_z: 0.0,
            plate_z: 0.0,
        };

        // No triangles means empty scan result
        let result = run_island_scan_streaming(&job, &[], 0.0, 1.0, false, None);
        assert!(result.islands.is_empty());
    }

    #[test]
    fn z_bucket_streaming_matches_unbucketed_reference() {
        // Parity check for the Z-bucket optimization: the per-layer rasterized
        // masks (and the resulting island labels) must be bit-identical to the
        // un-bucketed path (every triangle tested at every layer).
        //
        // Mesh layout (grid 40×40, px_mm = 1.0, origin at (0,0)):
        //   - Cube A:  XY [5,10]×[5,10], z [0, 0.35]  — spans all 8 layers.
        //   - Cube B:  XY [15,20]×[5,10], z [0.1, 0.2] — middle layers.
        //   - Sliver box:  XY [30,32]×[5,8], z-span [0.1500005, 0.1500205].
        //     Its bottom face sits just ABOVE the bucket-2 band boundary
        //     (0.15 = 3·z_range/7 for 8 buckets over 0..0.35) while its side
        //     walls are cut by layer 2's slice plane (z = 0.150011), giving a
        //     visible ~2×3 px footprint. Without the bucket tolerance
        //     expansion the box lands in bucket 3 only and layer 2's mask
        //     diverges from the un-bucketed reference.
        let px_mm = 1.0_f64;
        let layer_height_mm = 0.05_f64;
        let num_layers = 8_usize;
        let bbox_min_z = 0.0_f64;
        let bbox_max_z = 0.35_f64; // = (num_layers - 1) * layer_height_mm

        let mut flat: Vec<f32> = Vec::new();
        // Cube A + Cube B + sliver box: two quads per face
        for (x0, x1, y0, y1, z0, z1) in [
            (5.0_f32, 10.0_f32, 5.0_f32, 10.0_f32, 0.0_f32, 0.35_f32),
            (15.0_f32, 20.0_f32, 5.0_f32, 10.0_f32, 0.1_f32, 0.2_f32),
            (30.0_f32, 32.0_f32, 5.0_f32, 8.0_f32, 0.1500005, 0.1500205),
        ] {
            // faces at constant x
            flat.extend_from_slice(&[x0, y0, z0, x0, y1, z0, x0, y1, z1]);
            flat.extend_from_slice(&[x0, y0, z0, x0, y1, z1, x0, y0, z1]);
            flat.extend_from_slice(&[x1, y0, z0, x1, y1, z0, x1, y1, z1]);
            flat.extend_from_slice(&[x1, y0, z0, x1, y1, z1, x1, y0, z1]);
            // faces at constant y
            flat.extend_from_slice(&[x0, y0, z0, x1, y0, z0, x1, y0, z1]);
            flat.extend_from_slice(&[x0, y0, z0, x1, y0, z1, x0, y0, z1]);
            flat.extend_from_slice(&[x0, y1, z0, x1, y1, z0, x1, y1, z1]);
            flat.extend_from_slice(&[x0, y1, z0, x1, y1, z1, x0, y1, z1]);
            // faces at constant z (top/bottom — never intersect a slice plane)
            flat.extend_from_slice(&[x0, y0, z0, x1, y0, z0, x1, y1, z0]);
            flat.extend_from_slice(&[x0, y0, z0, x1, y1, z0, x0, y1, z0]);
            flat.extend_from_slice(&[x0, y0, z1, x1, y0, z1, x1, y1, z1]);
            flat.extend_from_slice(&[x0, y0, z1, x1, y1, z1, x0, y1, z1]);
        }
        let triangles = parse_triangles(&flat);

        let make_job = || IslandScanJob {
            px_mm,
            support_buffer_mm: 0.0,
            connectivity: Connectivity::Four,
            min_island_area_mm2: 0.0,
            layer_height_mm,
            grid: GridRef {
                origin_x: 0.0,
                origin_z: -10.0, // mask Y = -world Y (cubes span y 5..10)
                width: 40,
                height: 40,
                px_mm,
            },
            num_layers: num_layers as u32,
            min_overlap_px: 1,
            overlap_neighborhood_px: 1,
            candidate_only: false,
            bbox_min_z: 0.0,
            plate_z: 0.0,
        };

        // Streaming (Z-bucketed) pipeline
        let stream_result = run_island_scan_streaming(
            &make_job(),
            &triangles,
            bbox_min_z,
            bbox_max_z,
            true,
            None,
        );

        // Un-bucketed reference: rasterize every layer against ALL triangles,
        // then run the batch pipeline over those masks.
        let all_tris: Vec<&Triangle> = triangles.iter().collect();
        let mut ref_masks = Vec::with_capacity(num_layers);
        for l in 0..num_layers {
            let z = bbox_min_z + (l as f64 + 1.0) * layer_height_mm + 1e-6;
            ref_masks.push(crate::rasterize::rasterize_triangles_for_island_scan(
                &all_tris,
                z,
                40,
                40,
                0.0,
                -10.0,
                px_mm,
            ));
        }
        let batch_result = crate::pipeline::run_island_scan(&make_job(), &ref_masks, None);

        // Sanity: the fixture actually exercises the boundary case — layer 2
        // must contain a footprint in the tilted-quad region (x 30..32), and
        // layers 1/3 must not.
        let has_quad_px = |mask: &RleMask| -> bool {
            mask.rows.iter().any(|row| {
                row.iter().any(|run| run.start >= 29 && run.start < 33 && run.length > 0)
            })
        };
        assert!(has_quad_px(&ref_masks[2]), "layer 2 must contain the quad footprint");
        assert!(!has_quad_px(&ref_masks[1]), "layer 1 must not contain the quad");
        assert!(!has_quad_px(&ref_masks[3]), "layer 3 must not contain the quad");

        // Bit-identical per-layer labels (includes placeholder reassignment).
        assert_eq!(
            stream_result.island_labels_per_layer,
            batch_result.island_labels_per_layer,
            "label masks differ between bucketed streaming and un-bucketed batch"
        );

        // Islands must match in content (normalize order — tracker HashMap order
        // is not guaranteed between instances).
        let mut stream_islands = stream_result.islands;
        let mut batch_islands = batch_result.islands;
        stream_islands.sort_by_key(|i| i.id.0);
        batch_islands.sort_by_key(|i| i.id.0);
        assert_eq!(stream_islands.len(), batch_islands.len());
        for (s, b) in stream_islands.iter().zip(batch_islands.iter()) {
            assert_eq!(s.id, b.id);
            assert_eq!(s.first_layer, b.first_layer);
            assert_eq!(s.last_layer, b.last_layer);
            assert_eq!(s.total_area_mm2, b.total_area_mm2);
            assert_eq!(s.per_layer_area_mm2, b.per_layer_area_mm2);
            assert_eq!(s.parent_id, b.parent_id);
            assert_eq!(s.is_merged_placeholder, b.is_merged_placeholder);
            assert_eq!(s.max_area_mm2, b.max_area_mm2);
            assert_eq!(s.max_area_layer, b.max_area_layer);
            // Volume sums may differ in the last ulp due to HashMap iteration
            // order; compare with a small relative tolerance.
            match (s.volume_mm3, b.volume_mm3) {
                (Some(sv), Some(bv)) => {
                    assert!((sv - bv).abs() <= 1e-9 * sv.abs().max(bv.abs()).max(1.0));
                }
                (None, None) => {}
                _ => panic!("volume presence differs"),
            }
        }
    }

    #[test]
    fn nbr01_and_nbr03_streaming_moat_and_eight_connectivity() {
        // Streaming oblique staircase (NBR-03) and sloped cantilever (NBR-01):
        // Box A [0..0.5, 0..0.2] at Z=0..0.5 and box B [0.5..1.0, 0.2..0.4] touching diagonally at (0.5, 0.2)
        // plus sloped overhang cantilever stepping 6 px/layer (0.30 mm/layer) with px_mm=0.05, support_buffer_mm=0.25.
        let mut flat: Vec<f32> = Vec::new();
        let push_box = |dst: &mut Vec<f32>, x0: f32, x1: f32, y0: f32, y1: f32, z0: f32, z1: f32| {
            dst.extend_from_slice(&[x0, y0, z0, x0, y1, z0, x0, y1, z1]);
            dst.extend_from_slice(&[x0, y0, z0, x0, y1, z1, x0, y0, z1]);
            dst.extend_from_slice(&[x1, y0, z0, x1, y0, z1, x1, y1, z1]);
            dst.extend_from_slice(&[x1, y0, z0, x1, y1, z1, x1, y1, z0]);
            dst.extend_from_slice(&[x0, y0, z0, x1, y0, z0, x1, y0, z1]);
            dst.extend_from_slice(&[x0, y0, z0, x1, y0, z1, x0, y0, z1]);
            dst.extend_from_slice(&[x0, y1, z0, x0, y1, z1, x1, y1, z1]);
            dst.extend_from_slice(&[x0, y1, z0, x1, y1, z1, x1, y1, z0]);
            dst.extend_from_slice(&[x0, y0, z1, x1, y0, z1, x1, y1, z1]);
            dst.extend_from_slice(&[x0, y0, z1, x1, y1, z1, x0, y1, z1]);
            dst.extend_from_slice(&[x0, y0, z0, x0, y1, z0, x1, y1, z0]);
            dst.extend_from_slice(&[x0, y0, z0, x1, y1, z0, x1, y0, z0]);
        };
        // Sloped cantilever overhang: at Z = z0 + t*(z1-z0), x spans [0.5 + 0.30*layers, 1.5 + 0.30*layers]
        // Use thin stacked prism steps aligned cleanly to layers 1..4 (0.05..0.25) anchored on pedestal [0..0.5, 0..0.2, 0..0.25]
        push_box(&mut flat, 0.05, 0.50, 0.05, 0.25, 0.0, 0.25);
        for l in 1..=4 {
            let x0 = 0.05 + l as f32 * 0.30;
            let x1 = x0 + 0.60;
            let z0 = l as f32 * 0.05;
            let z1 = z0 + 0.06;
            push_box(&mut flat, x0, x1, 0.05, 0.25, z0, z1);
        }
        let tris = parse_triangles(&flat);
        let job = IslandScanJob {
            px_mm: 0.05,
            support_buffer_mm: 0.25, // B = 5 px; each step = 6 px > B
            connectivity: Connectivity::default(),
            min_island_area_mm2: 0.01,
            layer_height_mm: 0.05,
            grid: GridRef {
                origin_x: 0.0,
                origin_z: -0.5,
                width: 60,
                height: 10,
                px_mm: 0.05,
            },
            num_layers: 5,
            min_overlap_px: 1,
            overlap_neighborhood_px: 1,
            candidate_only: true,
            bbox_min_z: 0.0,
            plate_z: 0.0,
        };
        assert_eq!(job.connectivity, Connectivity::Eight);
        assert_eq!(job.cantilever_overlap_neighborhood_px(), 6);
        let res = run_island_scan_streaming(&job, &tris, 0.0, 0.30, false, None);
        assert!(
            res.islands.iter().any(|isl| isl.last_layer > isl.first_layer),
            "streaming candidate_only moat must chain sloped overhang across layers, got {:?}",
            res.islands.iter().map(|i| (i.first_layer, i.last_layer)).collect::<Vec<_>>(),
        );
    }

    #[test]
    fn c2_streaming_moat_rescue_and_detached_min_area_immunity() {
        let mut flat: Vec<f32> = Vec::new();
        let push_box = |dst: &mut Vec<f32>, x0: f32, x1: f32, y0: f32, y1: f32, z0: f32, z1: f32| {
            dst.extend_from_slice(&[x0, y0, z0, x0, y1, z0, x0, y1, z1]);
            dst.extend_from_slice(&[x0, y0, z0, x0, y1, z1, x0, y0, z1]);
            dst.extend_from_slice(&[x1, y0, z0, x1, y0, z1, x1, y1, z1]);
            dst.extend_from_slice(&[x1, y0, z0, x1, y1, z1, x1, y1, z0]);
            dst.extend_from_slice(&[x0, y0, z0, x1, y0, z0, x1, y0, z1]);
            dst.extend_from_slice(&[x0, y0, z0, x1, y0, z1, x0, y0, z1]);
            dst.extend_from_slice(&[x0, y1, z0, x0, y1, z1, x1, y1, z1]);
            dst.extend_from_slice(&[x0, y1, z0, x1, y1, z1, x1, y1, z0]);
            dst.extend_from_slice(&[x0, y0, z1, x1, y0, z1, x1, y1, z1]);
            dst.extend_from_slice(&[x0, y0, z1, x1, y1, z1, x0, y1, z1]);
            dst.extend_from_slice(&[x0, y0, z0, x0, y1, z0, x1, y1, z0]);
            dst.extend_from_slice(&[x0, y0, z0, x1, y1, z0, x1, y0, z0]);
        };
        // Vertical wall at x=0.05..0.25, y=0.05..0.45, z=0..0.30
        push_box(&mut flat, 0.05, 0.25, 0.05, 0.45, 0.0, 0.30);
        // Tiny detached floating needle 0.10 mm (2px) away at x=0.35..0.45, y=0.20..0.30, z=0.09..0.25
        // Area = 0.10 * 0.10 = 0.01 mm2, well inside wall's B=5px (0.25mm) halo and BELOW min_island_area_mm2=0.05!
        push_box(&mut flat, 0.35, 0.45, 0.20, 0.30, 0.09, 0.25);

        let tris = parse_triangles(&flat);
        let job = IslandScanJob {
            px_mm: 0.05,
            support_buffer_mm: 0.25, // B = 5px = 0.25mm
            connectivity: Connectivity::Eight,
            min_island_area_mm2: 0.05, // larger than detached needle area (0.01 mm2)
            layer_height_mm: 0.05,
            grid: GridRef {
                origin_x: 0.0,
                origin_z: -0.6,
                width: 20,
                height: 12,
                px_mm: 0.05,
            },
            num_layers: 5,
            min_overlap_px: 1,
            overlap_neighborhood_px: 1,
            candidate_only: true,
            bbox_min_z: 0.0,
            plate_z: 0.0,
        };
        let res = run_island_scan_streaming(&job, &tris, 0.0, 0.30, false, None);
        assert_eq!(
            res.islands.len(),
            2,
            "streaming must rescue detached needle inside wall halo and preserve it above min_island_area_mm2"
        );
        let rescued = res.islands.iter().find(|i| i.first_layer > 0).unwrap();
        assert!(rescued.is_detached);
    }

    #[test]
    fn opt_a_nonzero_bbox_min_z_accuracy_in_streaming_scan() {
        let mut flat: Vec<f32> = Vec::new();
        let (x0, x1, y0, y1, z0, z1) = (0.0_f32, 2.0_f32, 0.0_f32, 2.0_f32, 12.5_f32, 17.5_f32);
        flat.extend_from_slice(&[x0, y0, z0, x0, y1, z0, x0, y1, z1]);
        flat.extend_from_slice(&[x0, y0, z0, x0, y1, z1, x0, y0, z1]);
        flat.extend_from_slice(&[x1, y0, z0, x1, y0, z1, x1, y1, z1]);
        flat.extend_from_slice(&[x1, y0, z0, x1, y1, z1, x1, y1, z0]);
        flat.extend_from_slice(&[x0, y0, z0, x1, y0, z0, x1, y0, z1]);
        flat.extend_from_slice(&[x0, y0, z0, x1, y0, z1, x0, y0, z1]);
        flat.extend_from_slice(&[x0, y1, z0, x0, y1, z1, x1, y1, z1]);
        flat.extend_from_slice(&[x0, y1, z0, x1, y1, z1, x1, y1, z0]);
        flat.extend_from_slice(&[x0, y0, z1, x1, y0, z1, x1, y1, z1]);
        flat.extend_from_slice(&[x0, y0, z1, x1, y1, z1, x0, y1, z1]);
        flat.extend_from_slice(&[x0, y0, z0, x0, y1, z0, x1, y1, z0]);
        flat.extend_from_slice(&[x0, y0, z0, x1, y1, z0, x1, y0, z0]);

        let tris = parse_triangles(&flat);
        let px_mm = 0.1;
        let layer_height_mm = 0.05;
        let bbox_min_z = 12.5;
        let bbox_max_z = 17.5;
        let job = IslandScanJob {
            px_mm,
            support_buffer_mm: 0.25,
            connectivity: Connectivity::Eight,
            min_island_area_mm2: 0.02,
            layer_height_mm,
            grid: GridRef {
                origin_x: 0.0,
                origin_z: -2.0,
                width: 20,
                height: 20,
                px_mm,
            },
            num_layers: 100,
            min_overlap_px: 1,
            overlap_neighborhood_px: 1,
            candidate_only: true,
            bbox_min_z,
            plate_z: 0.0,
        };
        let res = run_island_scan_streaming(&job, &tris, bbox_min_z, bbox_max_z, false, None);
        assert_eq!(res.sub_volume_branches.len(), 1);
        let b = &res.sub_volume_branches[0];
        assert!(!b.grounded, "lifted bbox_min_z=12.5 above plate_z=0.0 must not be grounded");
        assert!(
            (b.z_birth_mm - (bbox_min_z + layer_height_mm + 1e-6)).abs() < 1e-4,
            "z_birth_mm={} expected ~{}",
            b.z_birth_mm,
            bbox_min_z + layer_height_mm
        );
        assert!(
            (b.z_merge_mm - bbox_max_z).abs() < 0.30,
            "z_merge_mm={} expected ~{}",
            b.z_merge_mm,
            bbox_max_z
        );
        assert!(b.h_span_mm >= 4.5, "h_span={}", b.h_span_mm);
        assert!((b.slices[0].z_mm - b.z_birth_mm).abs() < 1e-9);
    }

    #[test]
    fn streaming_birth_footprints_match_batch_without_store_labels() {
        let mut flat: Vec<f32> = Vec::new();
        for (x0, x1, y0, y1, z0, z1) in [
            (1.0_f32, 3.0_f32, 1.0_f32, 3.0_f32, 0.0_f32, 0.50_f32),
            (5.0_f32, 7.0_f32, 1.0_f32, 3.0_f32, 0.20_f32, 0.50_f32),
        ] {
            flat.extend_from_slice(&[x0, y0, z0, x0, y1, z0, x0, y1, z1]);
            flat.extend_from_slice(&[x0, y0, z0, x0, y1, z1, x0, y0, z1]);
            flat.extend_from_slice(&[x1, y0, z0, x1, y0, z1, x1, y1, z1]);
            flat.extend_from_slice(&[x1, y0, z0, x1, y1, z1, x1, y1, z0]);
            flat.extend_from_slice(&[x0, y0, z0, x1, y0, z0, x1, y0, z1]);
            flat.extend_from_slice(&[x0, y0, z0, x1, y0, z1, x0, y0, z1]);
            flat.extend_from_slice(&[x0, y1, z0, x0, y1, z1, x1, y1, z1]);
            flat.extend_from_slice(&[x0, y1, z0, x1, y1, z1, x1, y1, z0]);
            flat.extend_from_slice(&[x0, y0, z1, x1, y0, z1, x1, y1, z1]);
            flat.extend_from_slice(&[x0, y0, z1, x1, y1, z1, x0, y1, z1]);
            flat.extend_from_slice(&[x0, y0, z0, x0, y1, z0, x1, y1, z0]);
            flat.extend_from_slice(&[x0, y0, z0, x1, y1, z0, x1, y0, z0]);
        }
        let tris = parse_triangles(&flat);
        let job = IslandScanJob {
            px_mm: 0.25,
            support_buffer_mm: 0.25,
            connectivity: Connectivity::Eight,
            min_island_area_mm2: 0.0001,
            layer_height_mm: 0.05,
            grid: GridRef {
                origin_x: 0.0,
                origin_z: -4.0,
                width: 32,
                height: 16,
                px_mm: 0.25,
            },
            num_layers: 10,
            min_overlap_px: 1,
            overlap_neighborhood_px: 1,
            candidate_only: true,
            bbox_min_z: 0.0,
            plate_z: 0.0,
        };
        let with_labels = run_island_scan_streaming(&job, &tris, 0.0, 0.50, true, None);
        let without_labels = run_island_scan_streaming(&job, &tris, 0.0, 0.50, false, None);
        assert!(without_labels.island_labels_per_layer.is_empty());
        let fp_ref: std::collections::BTreeMap<u32, Vec<f32>> = with_labels
            .islands
            .iter()
            .zip(with_labels.extract_first_layer_footprints_world_f32())
            .map(|(isl, fp)| (isl.id.0, fp))
            .collect();
        let fp_stream: std::collections::BTreeMap<u32, Vec<f32>> = without_labels
            .islands
            .iter()
            .zip(without_labels.extract_first_layer_footprints_world_f32())
            .map(|(isl, fp)| (isl.id.0, fp))
            .collect();
        assert_eq!(fp_stream.len(), fp_ref.len());
        assert!(!fp_ref.is_empty() && fp_ref.values().any(|v| !v.is_empty()));
        assert_eq!(
            fp_stream, fp_ref,
            "streaming scan with store_labels=false must preserve exact first-layer footprints"
        );
    }
}
