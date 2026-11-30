//! RLE Domain Service — stateless mask algebra.
//!
//! Ported from `IslandScan/rle.ts`. All operations are pure functions on
//! RLE Value Objects.

use crate::model::*;

// ---------------------------------------------------------------------------
// Encode / Decode
// ---------------------------------------------------------------------------

/// Encode a dense binary grid (0/non-0) into an `RleMask`.
pub fn rle_encode(data: &[u8], width: i32, height: i32) -> RleMask {
    let w = width as usize;
    let mut rows = Vec::with_capacity(height as usize);

    for y in 0..height as usize {
        let mut spans = Vec::new();
        let row_off = y * w;
        let mut run_start: Option<i32> = None;

        for x in 0..w {
            if data[row_off + x] != 0 {
                if run_start.is_none() {
                    run_start = Some(x as i32);
                }
            } else if let Some(s) = run_start {
                spans.push(RleRun {
                    start: s,
                    length: x as i32 - s,
                });
                run_start = None;
            }
        }
        if let Some(s) = run_start {
            spans.push(RleRun {
                start: s,
                length: width - s,
            });
        }
        rows.push(spans);
    }

    RleMask {
        rows,
        width,
        height,
    }
}

// ---------------------------------------------------------------------------
// Intersect Dilated: Result = A AND Dilate(B, buffer)
// ---------------------------------------------------------------------------

/// Compute `A AND Dilate(B, buffer)`.
///
/// Used to find "supported" regions: current layer pixels that overlap with
/// the dilated previous layer.
pub fn rle_intersect_dilated(a: &RleMask, b: &RleMask, buffer: i32) -> RleMask {
    if a.width <= 0 || a.height <= 0 || b.width <= 0 || b.height <= 0 {
        return RleMask::empty(a.width.max(0), a.height.max(0));
    }

    let width = a.width;
    let height = a.height;
    let b_height = b.height.min(b.rows.len() as i32);
    if b_height <= 0 {
        return RleMask::empty(width, height);
    }

    let r = buffer.max(0);
    let rr = r as i64;
    let mut result_rows = Vec::with_capacity(height as usize);
    let valid_a_rows = height.min(a.rows.len() as i32);

    for y in 0..height {
        if y >= valid_a_rows {
            result_rows.push(Vec::new());
            continue;
        }
        let a_row = &a.rows[y as usize];
        if a_row.is_empty() {
            result_rows.push(Vec::new());
            continue;
        }

        // Gather relevant B rows within Euclidean disk [y - r, y + r]
        let start_y = y.saturating_sub(r).max(0);
        let end_y = y.saturating_add(r).min(b_height - 1);
        if start_y > end_y {
            result_rows.push(Vec::new());
            continue;
        }

        // Collect all dilated B intervals using Euclidean L2 horizontal reach
        let mut b_intervals: Vec<(i32, i32)> = Vec::new();
        for by in start_y..=end_y {
            if b.rows[by as usize].is_empty() {
                continue;
            }
            let dy = (by - y) as i64;
            let dx = ((rr * rr - dy * dy) as f64).sqrt().floor() as i32;
            for run in &b.rows[by as usize] {
                let s = run.start.saturating_sub(dx).max(0);
                let e = (run.start + run.length).saturating_add(dx).min(width);
                if s < e {
                    b_intervals.push((s, e));
                }
            }
        }

        if b_intervals.is_empty() {
            result_rows.push(Vec::new());
            continue;
        }

        // Sort and merge B intervals
        b_intervals.sort_unstable_by_key(|&(s, _)| s);
        let merged_b = merge_intervals(&b_intervals);

        // Intersect A row with merged B intervals
        let mut res = Vec::new();
        let mut bi = 0;

        for a_run in a_row {
            let a_start = a_run.start;
            let a_end = a_start + a_run.length;

            // Advance bi past intervals that end before a_start
            while bi < merged_b.len() && merged_b[bi].1 <= a_start {
                bi += 1;
            }

            let mut ti = bi;
            while ti < merged_b.len() && merged_b[ti].0 < a_end {
                let start = a_start.max(merged_b[ti].0);
                let end = a_end.min(merged_b[ti].1);
                if start < end {
                    // Merge with previous run if adjacent
                    if let Some(last) = res.last_mut() {
                        let last_run: &mut RleRun = last;
                        if last_run.start + last_run.length == start {
                            last_run.length += end - start;
                        } else {
                            res.push(RleRun {
                                start,
                                length: end - start,
                            });
                        }
                    } else {
                        res.push(RleRun {
                            start,
                            length: end - start,
                        });
                    }
                }
                ti += 1;
            }
        }

        result_rows.push(res);
    }

    RleMask {
        rows: result_rows,
        width,
        height,
    }
}

// ---------------------------------------------------------------------------
// Subtract: Result = A AND NOT B
// ---------------------------------------------------------------------------

/// Compute `A MINUS B` (= `A AND NOT B`).
pub fn rle_subtract(a: &RleMask, b: &RleMask) -> RleMask {
    let width = a.width;
    let height = a.height;
    let mut result_rows = Vec::with_capacity(height as usize);

    for y in 0..height as usize {
        let a_row = &a.rows[y];
        let b_row = &b.rows[y];

        if a_row.is_empty() {
            result_rows.push(Vec::new());
            continue;
        }
        if b_row.is_empty() {
            result_rows.push(a_row.clone());
            continue;
        }

        let mut res = Vec::new();
        let mut bi = 0;

        for a_run in a_row {
            let mut cur_start = a_run.start;
            let cur_end = a_run.start + a_run.length;

            // Skip B runs that end before current A run
            while bi < b_row.len() && b_row[bi].start + b_row[bi].length <= cur_start {
                bi += 1;
            }

            let mut tbi = bi;
            while tbi < b_row.len() && b_row[tbi].start < cur_end {
                let b_start = b_row[tbi].start;
                let b_end = b_start + b_row[tbi].length;

                if b_start > cur_start {
                    res.push(RleRun {
                        start: cur_start,
                        length: b_start - cur_start,
                    });
                }
                cur_start = cur_start.max(b_end);
                tbi += 1;
            }

            if cur_start < cur_end {
                res.push(RleRun {
                    start: cur_start,
                    length: cur_end - cur_start,
                });
            }
        }

        result_rows.push(res);
    }

    RleMask {
        rows: result_rows,
        width,
        height,
    }
}

// ---------------------------------------------------------------------------
// Connected Components Labeling
// ---------------------------------------------------------------------------

/// Connected component labeling on an `RleMask`.
///
/// Two-pass algorithm using union-find over RLE runs.
/// Returns labeled RLE and per-component metadata.
pub fn rle_label_components(
    mask: &RleMask,
    connectivity: Connectivity,
) -> (RleLabels, Vec<ComponentInfo>) {
    let height = mask.height as usize;
    let expand = if connectivity == Connectivity::Eight {
        1
    } else {
        0
    };

    // Union-find arrays (1-based)
    let mut parent: Vec<usize> = vec![0]; // index 0 unused
    let mut area: Vec<i64> = vec![0];
    let mut sum_x: Vec<f64> = vec![0.0];
    let mut sum_y: Vec<f64> = vec![0.0];
    let mut next_id: usize = 1;

    // Path-compressed find
    fn find(parent: &mut [usize], mut i: usize) -> usize {
        while parent[i] != i {
            parent[i] = parent[parent[i]];
            i = parent[i];
        }
        i
    }

    let union = |parent: &mut Vec<usize>,
                 area: &mut Vec<i64>,
                 sum_x: &mut Vec<f64>,
                 sum_y: &mut Vec<f64>,
                 i: usize,
                 j: usize| {
        let ri = find(parent, i);
        let rj = find(parent, j);
        if ri != rj {
            parent[rj] = ri;
            area[ri] += area[rj];
            sum_x[ri] += sum_x[rj];
            sum_y[ri] += sum_y[rj];
            area[rj] = 0;
            sum_x[rj] = 0.0;
            sum_y[rj] = 0.0;
        }
    };

    // First pass: assign temp labels, union connected runs
    let mut label_rows: Vec<Vec<RleLabelRun>> = Vec::with_capacity(height);

    for y in 0..height {
        let row = &mask.rows[y];
        let mut current_row_labels = Vec::new();

        for run in row {
            let start = run.start;
            let len = run.length;
            let end = start + len;

            // Centroid sums for this run
            let run_sum_x = len as f64 * (start as f64 + (end - 1) as f64) / 2.0;
            let run_sum_y = len as f64 * y as f64;

            // Allocate new label
            let my_id = next_id;
            next_id += 1;
            parent.push(my_id);
            area.push(len as i64);
            sum_x.push(run_sum_x);
            sum_y.push(run_sum_y);

            current_row_labels.push(RleLabelRun {
                start,
                length: len,
                id: my_id as i32,
            });

            // Check connectivity with previous row
            if y > 0 {
                let prev_row = &label_rows[y - 1];
                let search_start = start - expand;
                let search_end = end + expand;

                for prev_run in prev_row {
                    let p_start = prev_run.start;
                    let p_end = p_start + prev_run.length;

                    if p_start >= search_end {
                        break;
                    }
                    if search_start.max(p_start) < search_end.min(p_end) {
                        union(
                            &mut parent,
                            &mut area,
                            &mut sum_x,
                            &mut sum_y,
                            my_id,
                            prev_run.id as usize,
                        );
                    }
                }
            }
        }

        label_rows.push(current_row_labels);
    }

    // Second pass: resolve labels to sequential IDs, build components
    let mut id_map: HashMap<usize, i32> = HashMap::new();
    let mut components = Vec::new();
    let mut final_next_id: i32 = 1;

    use std::collections::HashMap;

    for y in 0..height {
        for run in &mut label_rows[y] {
            let old_id = run.id as usize;
            let root = find(&mut parent, old_id);

            let final_id = *id_map.entry(root).or_insert_with(|| {
                let fid = final_next_id;
                final_next_id += 1;
                components.push(ComponentInfo {
                    id: fid,
                    label: fid,
                    area_px: area[root] as i32,
                    size: area[root] as i32,
                    centroid_sum_x: sum_x[root],
                    centroid_sum_y: sum_y[root],
                    is_detached: false,
                });
                fid
            });

            run.id = final_id;
        }
    }

    let labels = RleLabels {
        rows: label_rows,
        width: mask.width,
        height: mask.height,
    };

    (labels, components)
}

// ---------------------------------------------------------------------------
// Detached Component Classification & Wall-Halo Rescue
// ---------------------------------------------------------------------------

/// Classify each candidate component on layer `L > 0` as `Detached` vs
/// `CantileverFringe` by running a 1D run-level union-find over the enclosing
/// solid mask `current` (`S_L`, honoring `connectivity`), testing Chebyshev-1
/// polymer bridging (`[start - 1, end + 1)` across `y-1..=y+1`) against
/// `prev_solid` (`S_{L-1}`), and rescuing any detached solid runs that were
/// clipped out of `candidate_mask` by a nearby wall's `B`-pixel dilation halo.
pub fn mark_detached_and_rescue_candidates(
    current: &RleMask,
    prev_solid: &RleMask,
    candidate_mask: &mut RleMask,
    labels: &mut RleLabels,
    components: &mut Vec<ComponentInfo>,
    connectivity: Connectivity,
) {
    let height = current.height.max(0).min(current.rows.len() as i32) as usize;
    if height == 0 {
        for comp in components.iter_mut() {
            comp.is_detached = false;
        }
        return;
    }

    let prev_height = prev_solid.height.max(0).min(prev_solid.rows.len() as i32) as usize;
    let expand = if connectivity == Connectivity::Eight {
        1
    } else {
        0
    };

    fn find_u32(parent: &mut [u32], mut i: u32) -> u32 {
        while parent[i as usize] != i {
            let p = parent[i as usize];
            parent[i as usize] = parent[p as usize];
            i = parent[i as usize];
        }
        i
    }

    let run_bridges_prev_chebyshev1 = |y: usize, start: i32, end: i32| -> bool {
        if prev_height == 0 {
            return false;
        }
        let py_start = y.saturating_sub(1);
        let py_end = (y + 1).min(prev_height - 1);
        if py_start > py_end {
            return false;
        }
        let search_start = start.saturating_sub(1);
        let search_end = end.saturating_add(1);
        for py in py_start..=py_end {
            for p_run in &prev_solid.rows[py] {
                let p_start = p_run.start;
                if p_start >= search_end {
                    break;
                }
                let p_end = p_start + p_run.length;
                if search_start.max(p_start) < search_end.min(p_end) {
                    return true;
                }
            }
        }
        false
    };

    let mut parent: Vec<u32> = Vec::new();
    let mut has_bridge: Vec<bool> = Vec::new();
    let mut row_run_offset: Vec<usize> = Vec::with_capacity(height);

    for y in 0..height {
        let cur_offset = parent.len();
        row_run_offset.push(cur_offset);
        let row = &current.rows[y];

        for run in row {
            let my_id = parent.len() as u32;
            let end = run.start + run.length;
            parent.push(my_id);
            has_bridge.push(run_bridges_prev_chebyshev1(y, run.start, end));

            if y > 0 {
                let prev_row = &current.rows[y - 1];
                let prev_off = row_run_offset[y - 1];
                let search_start = run.start - expand;
                let search_end = end + expand;

                for (pi, p_run) in prev_row.iter().enumerate() {
                    if p_run.start >= search_end {
                        break;
                    }
                    let p_end = p_run.start + p_run.length;
                    if search_start.max(p_run.start) < search_end.min(p_end) {
                        let ri = find_u32(&mut parent, my_id);
                        let rj = find_u32(&mut parent, (prev_off + pi) as u32);
                        if ri != rj {
                            parent[rj as usize] = ri;
                            has_bridge[ri as usize] |= has_bridge[rj as usize];
                        }
                    }
                }
            }
        }
    }

    if parent.is_empty() {
        for comp in components.iter_mut() {
            comp.is_detached = false;
        }
        return;
    }

    // Flatten roots once so subsequent lookups are O(1).
    let mut any_detached = false;
    for i in 0..parent.len() {
        let root = find_u32(&mut parent, i as u32);
        parent[i] = root;
        if !has_bridge[root as usize] {
            any_detached = true;
        }
    }

    if !any_detached {
        for comp in components.iter_mut() {
            comp.is_detached = false;
        }
        return;
    }

    // Wall-halo rescue: restore any detached solid runs that were clipped from
    // candidate_mask by an adjacent neighbor wall's B-px dilation halo.
    if candidate_mask.rows.len() < height {
        candidate_mask.rows.resize_with(height, Vec::new);
    }

    let is_interval_covered = |cand_row: &[RleRun], start: i32, end: i32| -> bool {
        let mut cur = start;
        for c in cand_row {
            let c_end = c.start + c.length;
            if c_end <= cur {
                continue;
            }
            if c.start > cur {
                return false;
            }
            cur = cur.max(c_end);
            if cur >= end {
                return true;
            }
        }
        cur >= end
    };

    let mut rescued = false;
    for y in 0..height {
        let cur_row = &current.rows[y];
        if cur_row.is_empty() {
            continue;
        }
        let off = row_run_offset[y];
        let cand_row = &mut candidate_mask.rows[y];
        let mut needs_row_merge = false;
        for (i, s_run) in cur_row.iter().enumerate() {
            let root = parent[off + i] as usize;
            if !has_bridge[root]
                && !is_interval_covered(cand_row, s_run.start, s_run.start + s_run.length)
            {
                needs_row_merge = true;
                break;
            }
        }
        if needs_row_merge {
            rescued = true;
            let mut intervals: Vec<(i32, i32)> =
                Vec::with_capacity(cand_row.len() + cur_row.len());
            for c in cand_row.iter() {
                intervals.push((c.start, c.start + c.length));
            }
            for (i, s_run) in cur_row.iter().enumerate() {
                let root = parent[off + i] as usize;
                if !has_bridge[root] {
                    intervals.push((s_run.start, s_run.start + s_run.length));
                }
            }
            intervals.sort_unstable_by_key(|&(s, _)| s);
            let merged = merge_intervals(&intervals);
            *cand_row = merged
                .into_iter()
                .map(|(s, e)| RleRun {
                    start: s,
                    length: e - s,
                })
                .collect();
        }
    }

    if rescued {
        let (new_labels, new_components) = rle_label_components(candidate_mask, connectivity);
        *labels = new_labels;
        *components = new_components;
    }

    // Align candidate labels -> enclosing solid components to stamp is_detached.
    for comp in components.iter_mut() {
        comp.is_detached = false;
    }
    if components.is_empty() {
        return;
    }

    let sequential_ids = components
        .iter()
        .enumerate()
        .all(|(idx, c)| c.id == idx as i32 + 1);
    let id_lookup: std::collections::HashMap<i32, usize> = if sequential_ids {
        std::collections::HashMap::new()
    } else {
        components
            .iter()
            .enumerate()
            .map(|(idx, c)| (c.id, idx))
            .collect()
    };

    for y in 0..height.min(labels.rows.len()) {
        let cur_row = &current.rows[y];
        let lab_row = &labels.rows[y];
        if cur_row.is_empty() || lab_row.is_empty() {
            continue;
        }
        let off = row_run_offset[y];
        let mut ci = 0usize;

        for l_run in lab_row {
            if l_run.id <= 0 {
                continue;
            }
            let l_end = l_run.start + l_run.length;
            while ci < cur_row.len() && cur_row[ci].start + cur_row[ci].length <= l_run.start {
                ci += 1;
            }
            let mut tci = ci;
            let mut detached = false;
            while tci < cur_row.len() && cur_row[tci].start < l_end {
                let root = parent[off + tci] as usize;
                if !has_bridge[root] {
                    detached = true;
                    break;
                }
                tci += 1;
            }
            if detached {
                if sequential_ids {
                    if let Some(comp) = components.get_mut((l_run.id - 1) as usize) {
                        comp.is_detached = true;
                    }
                } else if let Some(&idx) = id_lookup.get(&l_run.id) {
                    components[idx].is_detached = true;
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Component Moments & Topology (O(1)-per-run shifted i128 + complement UF)
// ---------------------------------------------------------------------------

/// Geometric moments, principal second moments, OBB half-extents, boundary
/// contour, and interior-hole flag for a single connected component.
#[derive(Debug, Clone, PartialEq)]
pub struct ComponentMoments {
    pub component_id: i32,
    pub area_px: i32,
    pub area_mm2: f64,
    pub centroid_px: (f64, f64),
    pub c_xy: [f64; 2],
    pub radius_mm: f64,
    pub half_major_mm: f64,
    pub half_minor_mm: f64,
    pub i_min_mm4: f64,
    pub i_max_mm4: f64,
    pub i_xx_mm4: f64,
    pub i_yy_mm4: f64,
    pub mu_xy_world_mm4: f64,
    pub weak_axis_xy: [f64; 2],
    pub major_axis_xy: [f64; 2],
    pub has_hole: bool,
    pub contour_xy: Option<Vec<f64>>,
    pub bbox_px: (i32, i32, i32, i32),
}

/// Run `rle_label_components` on `mask` and compute exact O(1)-per-run shifted
/// `i128` moments, world-frame second moments / eigen-axes, rotated OBB
/// half-extents, `<= 32`-point boundary contour, and tight-bbox complement-run
/// Union-Find interior hole flag.
pub fn compute_mask_component_moments(
    mask: &RleMask,
    grid: &GridRef,
    connectivity: Connectivity,
) -> (RleLabels, Vec<ComponentInfo>, Vec<ComponentMoments>) {
    let (labels, comps) = rle_label_components(mask, connectivity);
    let moments = compute_labels_component_moments(&labels, &comps, grid, connectivity);
    (labels, comps, moments)
}

/// Compute per-component moments and interior-hole topology over pre-labeled RLE.
pub fn compute_labels_component_moments(
    labels: &RleLabels,
    components: &[ComponentInfo],
    grid: &GridRef,
    connectivity: Connectivity,
) -> Vec<ComponentMoments> {
    if components.is_empty() {
        return Vec::new();
    }

    #[derive(Clone)]
    struct CompAcc {
        anchor: Option<(i32, i32)>,
        n: i128,
        m10: i128,
        m01: i128,
        m20: i128,
        m02: i128,
        m11: i128,
        min_x: i32,
        max_x: i32,
        min_y: i32,
        max_y: i32,
        last_row: i32,
        cur_row_runs: usize,
        max_runs_per_row: usize,
        runs: Vec<(i32, i32, i32)>, // (y, start, end_exclusive)
    }

    impl CompAcc {
        fn new() -> Self {
            Self {
                anchor: None,
                n: 0,
                m10: 0,
                m01: 0,
                m20: 0,
                m02: 0,
                m11: 0,
                min_x: i32::MAX,
                max_x: i32::MIN,
                min_y: i32::MAX,
                max_y: i32::MIN,
                last_row: i32::MIN,
                cur_row_runs: 0,
                max_runs_per_row: 0,
                runs: Vec::new(),
            }
        }
    }

    let sequential_ids = components
        .iter()
        .enumerate()
        .all(|(idx, c)| c.id == idx as i32 + 1);
    let id_lookup: std::collections::HashMap<i32, usize> = if sequential_ids {
        std::collections::HashMap::new()
    } else {
        components
            .iter()
            .enumerate()
            .map(|(idx, c)| (c.id, idx))
            .collect()
    };

    let mut accs = vec![CompAcc::new(); components.len()];
    let height = labels.height.max(0).min(labels.rows.len() as i32) as usize;

    for y in 0..height {
        let y_i = y as i32;
        for run in &labels.rows[y] {
            if run.id <= 0 || run.length <= 0 {
                continue;
            }
            let idx = if sequential_ids {
                (run.id - 1) as usize
            } else {
                match id_lookup.get(&run.id) {
                    Some(&i) => i,
                    None => continue,
                }
            };
            let acc = &mut accs[idx];
            let (x0, y0) = *acc.anchor.get_or_insert((run.start, y_i));
            let a = (run.start - x0) as i128;
            let v = (y_i - y0) as i128;
            let l = run.length as i128;
            let s1 = l * (l - 1) / 2;
            let s2 = (l - 1) * l * (2 * l - 1) / 6;
            let sum_u = l * a + s1;
            let sum_u2 = l * a * a + 2 * a * s1 + s2;

            acc.n += l;
            acc.m10 += sum_u;
            acc.m01 += l * v;
            acc.m20 += sum_u2;
            acc.m02 += l * v * v;
            acc.m11 += sum_u * v;

            let end = run.start + run.length;
            acc.min_x = acc.min_x.min(run.start);
            acc.max_x = acc.max_x.max(end - 1);
            acc.min_y = acc.min_y.min(y_i);
            acc.max_y = acc.max_y.max(y_i);

            if acc.last_row == y_i {
                acc.cur_row_runs += 1;
            } else {
                acc.last_row = y_i;
                acc.cur_row_runs = 1;
            }
            acc.max_runs_per_row = acc.max_runs_per_row.max(acc.cur_row_runs);
            acc.runs.push((y_i, run.start, end));
        }
    }

    let px = grid.px_mm;
    let px2 = px * px;
    let px4 = px2 * px2;

    components
        .iter()
        .zip(accs.iter())
        .map(|(comp, acc)| {
            if acc.n <= 0 {
                return ComponentMoments {
                    component_id: comp.id,
                    area_px: 0,
                    area_mm2: 0.0,
                    centroid_px: (0.0, 0.0),
                    c_xy: [0.0, 0.0],
                    radius_mm: 0.0,
                    half_major_mm: 0.0,
                    half_minor_mm: 0.0,
                    i_min_mm4: 0.0,
                    i_max_mm4: 0.0,
                    i_xx_mm4: 0.0,
                    i_yy_mm4: 0.0,
                    mu_xy_world_mm4: 0.0,
                    weak_axis_xy: [0.0, 1.0],
                    major_axis_xy: [1.0, 0.0],
                    has_hole: false,
                    contour_xy: None,
                    bbox_px: (0, 0, 0, 0),
                };
            }

            let (x0, y0) = acc.anchor.unwrap();
            let n_f = acc.n as f64;
            let cx_px = x0 as f64 + (acc.m10 as f64) / n_f;
            let cy_px = y0 as f64 + (acc.m01 as f64) / n_f;
            let (cx_w, cy_w) = grid.pixel_center_to_world_xy(cx_px, cy_px);
            let area_mm2 = n_f * px2;
            let radius_mm = (area_mm2 / std::f64::consts::PI).sqrt();

            let mu_20_px = ((acc.n * acc.m20 - acc.m10 * acc.m10) as f64 / n_f).max(0.0);
            let mu_02_px = ((acc.n * acc.m02 - acc.m01 * acc.m01) as f64 / n_f).max(0.0);
            let mu_11_px = (acc.n * acc.m11 - acc.m10 * acc.m01) as f64 / n_f;

            let self_inertia = area_mm2 * px2 / 12.0;
            // Engineering moments: I_xx = integral (y - cy)^2 dA, I_yy = integral (x - cx)^2 dA
            let i_xx_mm4 = mu_02_px * px4 + self_inertia;
            let i_yy_mm4 = mu_20_px * px4 + self_inertia;
            // World Y = -mask Y => negate cross moment sign
            let raw_mu_xy = -mu_11_px * px4;
            let mu_xy_world_mm4 = if raw_mu_xy == 0.0 { 0.0 } else { raw_mu_xy };

            // Eigendecomposition of 2x2 covariance tensor [[i_yy, mu_xy], [mu_xy, i_xx]]
            let trace_half = 0.5 * (i_yy_mm4 + i_xx_mm4);
            let diff_half = 0.5 * (i_yy_mm4 - i_xx_mm4);
            let disc = (diff_half * diff_half + mu_xy_world_mm4 * mu_xy_world_mm4).sqrt();
            let i_max_mm4 = (trace_half + disc).max(0.0);
            let i_min_mm4 = (trace_half - disc).max(0.0);

            let (major_axis_xy, weak_axis_xy) = if disc <= 1e-18 * trace_half.max(1e-18) {
                ([1.0, 0.0], [0.0, 1.0])
            } else {
                let theta = 0.5 * (2.0 * mu_xy_world_mm4).atan2(i_yy_mm4 - i_xx_mm4);
                ([theta.cos(), theta.sin()], [-theta.sin(), theta.cos()])
            };

            // OBB half-extents along rotated principal axes (only run endpoints needed)
            let mut min_maj = f64::INFINITY;
            let mut max_maj = f64::NEG_INFINITY;
            let mut min_min = f64::INFINITY;
            let mut max_min = f64::NEG_INFINITY;
            for &(y, start, end) in &acc.runs {
                let (_, wy) = grid.pixel_center_to_world_xy(0.0, y as f64);
                let dy = wy - cy_w;
                for col in [start, end - 1] {
                    let (wx, _) = grid.pixel_center_to_world_xy(col as f64, 0.0);
                    let dx = wx - cx_w;
                    let pmaj = dx * major_axis_xy[0] + dy * major_axis_xy[1];
                    let pmin = dx * weak_axis_xy[0] + dy * weak_axis_xy[1];
                    min_maj = min_maj.min(pmaj);
                    max_maj = max_maj.max(pmaj);
                    min_min = min_min.min(pmin);
                    max_min = max_min.max(pmin);
                }
            }
            let pad_maj = px * (major_axis_xy[0].abs() + major_axis_xy[1].abs());
            let pad_min = px * (weak_axis_xy[0].abs() + weak_axis_xy[1].abs());
            let half_major_mm = 0.5 * ((max_maj - min_maj) + pad_maj);
            let half_minor_mm = 0.5 * ((max_min - min_min) + pad_min);

            let has_hole = if acc.max_runs_per_row <= 1 {
                false
            } else {
                detect_component_interior_hole(
                    &acc.runs,
                    acc.min_x,
                    acc.max_x,
                    acc.min_y,
                    acc.max_y,
                    px2,
                    connectivity,
                )
            };

            let contour_xy = extract_component_contour_xy(&acc.runs, grid);

            ComponentMoments {
                component_id: comp.id,
                area_px: acc.n as i32,
                area_mm2,
                centroid_px: (cx_px, cy_px),
                c_xy: [cx_w, cy_w],
                radius_mm,
                half_major_mm,
                half_minor_mm,
                i_min_mm4,
                i_max_mm4,
                i_xx_mm4,
                i_yy_mm4,
                mu_xy_world_mm4,
                weak_axis_xy,
                major_axis_xy,
                has_hole,
                contour_xy,
                bbox_px: (acc.min_x, acc.max_x, acc.min_y, acc.max_y),
            }
        })
        .collect()
}

/// Tight-bbox `[min_x - 1 ..= max_x + 1, min_y - 1 ..= max_y + 1]` complement-run
/// Union-Find from exterior border. Dual connectivity (`Four` complement for
/// `Eight` foreground and vice versa) preserves diagonal thin-wall holes.
fn detect_component_interior_hole(
    runs: &[(i32, i32, i32)],
    min_x: i32,
    max_x: i32,
    min_y: i32,
    max_y: i32,
    px2: f64,
    connectivity: Connectivity,
) -> bool {
    const MIN_HOLE_AREA_MM2: f64 = 0.04;
    let bx0 = min_x - 1;
    let bx1 = max_x + 1;
    let by0 = min_y - 1;
    let by1 = max_y + 1;
    let comp_expand = if connectivity == Connectivity::Eight {
        0
    } else {
        1
    };

    fn find(parent: &mut [usize], mut i: usize) -> usize {
        while parent[i] != i {
            parent[i] = parent[parent[i]];
            i = parent[i];
        }
        i
    }

    let mut parent: Vec<usize> = Vec::new();
    let mut area: Vec<i64> = Vec::new();
    let mut exterior: Vec<bool> = Vec::new();
    let mut prev_comp_runs: Vec<(i32, i32, usize)> = Vec::new();
    let mut cur_comp_runs: Vec<(i32, i32, usize)> = Vec::new();
    let mut ri = 0usize;

    for y in by0..=by1 {
        cur_comp_runs.clear();
        let mut cur_x = bx0;
        while ri < runs.len() && runs[ri].0 == y {
            let (_, rs, re) = runs[ri];
            if rs > cur_x {
                let id = parent.len();
                parent.push(id);
                area.push((rs - cur_x) as i64);
                exterior.push(y == by0 || y == by1 || cur_x == bx0 || rs == bx1 + 1);
                cur_comp_runs.push((cur_x, rs, id));
            }
            cur_x = cur_x.max(re);
            ri += 1;
        }
        if cur_x <= bx1 {
            let end_x = bx1 + 1;
            let id = parent.len();
            parent.push(id);
            area.push((end_x - cur_x) as i64);
            exterior.push(y == by0 || y == by1 || cur_x == bx0 || end_x == bx1 + 1);
            cur_comp_runs.push((cur_x, end_x, id));
        }

        let mut pi = 0usize;
        for &(cs, ce, cid) in &cur_comp_runs {
            let search_s = cs - comp_expand;
            let search_e = ce + comp_expand;
            while pi < prev_comp_runs.len() && prev_comp_runs[pi].1 <= search_s {
                pi += 1;
            }
            let mut tpi = pi;
            while tpi < prev_comp_runs.len() && prev_comp_runs[tpi].0 < search_e {
                let pid = prev_comp_runs[tpi].2;
                let ra = find(&mut parent, cid);
                let rb = find(&mut parent, pid);
                if ra != rb {
                    parent[rb] = ra;
                    area[ra] += area[rb];
                    exterior[ra] |= exterior[rb];
                }
                tpi += 1;
            }
        }

        std::mem::swap(&mut prev_comp_runs, &mut cur_comp_runs);
    }

    for i in 0..parent.len() {
        if parent[i] == i && !exterior[i] && (area[i] as f64) * px2 >= MIN_HOLE_AREA_MM2 - 1e-12 {
            return true;
        }
    }
    false
}

/// Extract closed boundary polygon in world XY (<= 32 points flattened `[x0, y0, ...]`).
fn extract_component_contour_xy(runs: &[(i32, i32, i32)], grid: &GridRef) -> Option<Vec<f64>> {
    if runs.is_empty() {
        return None;
    }
    let mut row_bounds: Vec<(i32, i32, i32)> = Vec::new(); // (y, min_start, max_end_inclusive)
    for &(y, s, e) in runs {
        if let Some(last) = row_bounds.last_mut() {
            if last.0 == y {
                last.1 = last.1.min(s);
                last.2 = last.2.max(e - 1);
                continue;
            }
        }
        row_bounds.push((y, s, e - 1));
    }

    let mut ring: Vec<[f64; 2]> = Vec::with_capacity(row_bounds.len() * 2);
    let push_unique = |ring: &mut Vec<[f64; 2]>, pt: [f64; 2]| {
        if let Some(prev) = ring.last() {
            if (prev[0] - pt[0]).abs() < 1e-12 && (prev[1] - pt[1]).abs() < 1e-12 {
                return;
            }
        }
        ring.push(pt);
    };

    for &(y, _, right_x) in &row_bounds {
        let (wx, wy) = grid.pixel_center_to_world_xy(right_x as f64, y as f64);
        push_unique(&mut ring, [wx, wy]);
    }
    for &(y, left_x, _) in row_bounds.iter().rev() {
        let (wx, wy) = grid.pixel_center_to_world_xy(left_x as f64, y as f64);
        push_unique(&mut ring, [wx, wy]);
    }
    if ring.len() >= 2 {
        let first = ring[0];
        let last = *ring.last().unwrap();
        if (first[0] - last[0]).abs() < 1e-12 && (first[1] - last[1]).abs() < 1e-12 {
            ring.pop();
        }
    }

    if ring.len() < 3 {
        return None;
    }

    const MAX_PTS: usize = 32;
    let mut flat = Vec::with_capacity(ring.len().min(MAX_PTS) * 2);
    if ring.len() <= MAX_PTS {
        for p in ring {
            flat.push(p[0]);
            flat.push(p[1]);
        }
    } else {
        for k in 0..MAX_PTS {
            let idx = (k * ring.len()) / MAX_PTS;
            let p = ring[idx];
            flat.push(p[0]);
            flat.push(p[1]);
        }
    }
    Some(flat)
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn merge_intervals(intervals: &[(i32, i32)]) -> Vec<(i32, i32)> {
    if intervals.is_empty() {
        return Vec::new();
    }
    let mut merged = Vec::with_capacity(intervals.len());
    let mut cur = intervals[0];
    for &(s, e) in &intervals[1..] {
        if s <= cur.1 {
            cur.1 = cur.1.max(e);
        } else {
            merged.push(cur);
            cur = (s, e);
        }
    }
    merged.push(cur);
    merged
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use crate::rle::*;

    // Test-local decode helpers (the crate no longer exports decode functions;
    // they were only used to round-trip in tests).
    fn decode(mask: &RleMask) -> Vec<u8> {
        let w = mask.width as usize;
        let mut data = vec![0u8; w * mask.height as usize];
        for (y, row) in mask.rows.iter().enumerate() {
            let row_off = y * w;
            for run in row {
                for j in 0..run.length {
                    data[row_off + (run.start + j) as usize] = 1;
                }
            }
        }
        data
    }

    fn encode_labels(data: &[i32], width: i32, height: i32) -> RleLabels {
        let w = width as usize;
        let mut rows = Vec::with_capacity(height as usize);
        for y in 0..height as usize {
            let mut spans = Vec::new();
            let row_off = y * w;
            let mut run_start: i32 = -1;
            let mut current_id: i32 = 0;
            for x in 0..w {
                let id = data[row_off + x];
                if id != current_id {
                    if current_id != 0 && run_start >= 0 {
                        spans.push(RleLabelRun {
                            start: run_start,
                            length: x as i32 - run_start,
                            id: current_id,
                        });
                    }
                    if id != 0 {
                        run_start = x as i32;
                    } else {
                        run_start = -1;
                    }
                    current_id = id;
                }
            }
            if current_id != 0 && run_start >= 0 {
                spans.push(RleLabelRun {
                    start: run_start,
                    length: width - run_start,
                    id: current_id,
                });
            }
            rows.push(spans);
        }
        RleLabels {
            rows,
            width,
            height,
        }
    }

    fn decode_labels(labels: &RleLabels) -> Vec<i32> {
        let w = labels.width as usize;
        let mut data = vec![0i32; w * labels.height as usize];
        for (y, row) in labels.rows.iter().enumerate() {
            let row_off = y * w;
            for run in row {
                for j in 0..run.length {
                    data[row_off + (run.start + j) as usize] = run.id;
                }
            }
        }
        data
    }

    #[test]
    fn encode_decode_roundtrip() {
        let w = 8;
        let h = 4;
        #[rustfmt::skip]
        let data: Vec<u8> = vec![
            0,0,1,1,1,0,0,0,
            0,1,1,0,0,1,1,0,
            0,0,0,0,0,0,0,0,
            1,1,1,1,1,1,1,1,
        ];
        let mask = rle_encode(&data, w, h);
        assert_eq!(mask.rows[0].len(), 1); // one run: [2,3]
        assert_eq!(mask.rows[1].len(), 2); // two runs
        assert_eq!(mask.rows[2].len(), 0); // empty
        assert_eq!(mask.rows[3].len(), 1); // one full-width run

        let decoded = decode(&mask);
        assert_eq!(decoded, data);
    }

    #[test]
    fn encode_decode_labels_roundtrip() {
        let w = 6;
        let h = 2;
        let data: Vec<i32> = vec![0, 1, 1, 0, 2, 2, 3, 3, 3, 0, 0, 2];
        let labels = encode_labels(&data, w, h);
        let decoded = decode_labels(&labels);
        assert_eq!(decoded, data);
    }

    #[test]
    fn subtract_basic() {
        let w = 10;
        let h = 1;
        let a = RleMask {
            rows: vec![vec![RleRun {
                start: 2,
                length: 6,
            }]],
            width: w,
            height: h,
        };
        let b = RleMask {
            rows: vec![vec![RleRun {
                start: 4,
                length: 2,
            }]],
            width: w,
            height: h,
        };
        let result = rle_subtract(&a, &b);
        // Expected: [2,2] and [6,2]
        assert_eq!(result.rows[0].len(), 2);
        assert_eq!(result.rows[0][0], RleRun { start: 2, length: 2 });
        assert_eq!(result.rows[0][1], RleRun { start: 6, length: 2 });
    }

    #[test]
    fn intersect_dilated_basic() {
        let w = 10;
        let h = 3;
        let a = RleMask {
            rows: vec![
                vec![RleRun {
                    start: 0,
                    length: 10,
                }],
                vec![RleRun {
                    start: 0,
                    length: 10,
                }],
                vec![RleRun {
                    start: 0,
                    length: 10,
                }],
            ],
            width: w,
            height: h,
        };
        // B has a single pixel at (5, 1)
        let b = RleMask {
            rows: vec![
                vec![],
                vec![RleRun {
                    start: 5,
                    length: 1,
                }],
                vec![],
            ],
            width: w,
            height: h,
        };
        // buffer=1 (Euclidean L2 disk): cross around (5, 1) — corners excluded.
        let result = rle_intersect_dilated(&a, &b, 1);
        assert_eq!(result.rows[0], vec![RleRun { start: 5, length: 1 }]);
        assert_eq!(result.rows[1], vec![RleRun { start: 4, length: 3 }]);
        assert_eq!(result.rows[2], vec![RleRun { start: 5, length: 1 }]);
    }

    #[test]
    fn nbr02_euclidean_disk_eliminates_diagonal_square_bias() {
        let w = 8;
        let h = 8;
        // Support pixel at (0, 0)
        let mut b_data = vec![0u8; (w * h) as usize];
        b_data[0] = 1;
        let b = rle_encode(&b_data, w, h);

        // Candidate pixels at (3, 4) [3^2 + 4^2 = 25 <= 25] and (4, 4) [4^2 + 4^2 = 32 > 25]
        let mut a_data = vec![0u8; (w * h) as usize];
        a_data[(4 * w + 3) as usize] = 1;
        a_data[(4 * w + 4) as usize] = 1;
        let a = rle_encode(&a_data, w, h);

        let supported = rle_intersect_dilated(&a, &b, 5);
        let candidates = rle_subtract(&a, &supported);

        let supported_px = decode(&supported);
        let candidate_px = decode(&candidates);
        assert_eq!(
            supported_px[(4 * w + 3) as usize],
            1,
            "(3, 4) with r^2=25 must be supported"
        );
        assert_eq!(
            supported_px[(4 * w + 4) as usize],
            0,
            "(4, 4) with r^2=32 must NOT be supported"
        );
        assert_eq!(
            candidate_px[(4 * w + 3) as usize],
            0,
            "(3, 4) must not remain candidate"
        );
        assert_eq!(
            candidate_px[(4 * w + 4) as usize],
            1,
            "(4, 4) must remain candidate"
        );
    }

    #[test]
    fn label_components_4_connectivity() {
        let w = 5;
        let h = 3;
        #[rustfmt::skip]
        let data: Vec<u8> = vec![
            1,1,0,1,1,
            0,0,0,0,0,
            1,1,0,0,1,
        ];
        let mask = rle_encode(&data, w, h);
        let (labels, comps) = rle_label_components(&mask, Connectivity::Four);

        // Should find 4 disconnected components (4-conn):
        // (0-1, row 0), (3-4, row 0), (0-1, row 2), (4, row 2)
        assert_eq!(comps.len(), 4);
        assert_eq!(labels.rows.len(), 3);

        // Total area should match
        let total: i32 = comps.iter().map(|c| c.area_px).sum();
        assert_eq!(total, 7);
    }

    #[test]
    fn label_components_8_connectivity() {
        let w = 5;
        let h = 3;
        #[rustfmt::skip]
        let data: Vec<u8> = vec![
            1,0,0,0,0,
            0,1,0,0,0,
            0,0,1,0,0,
        ];
        let mask = rle_encode(&data, w, h);
        let (_labels, comps) = rle_label_components(&mask, Connectivity::Eight);

        // With 8-connectivity, these diagonal pixels form 1 component
        assert_eq!(comps.len(), 1);
        assert_eq!(comps[0].area_px, 3);
    }

    #[test]
    fn nbr02_zero_negative_buffer_and_mismatched_mask_heights() {
        let a = rle_encode(&[1, 0, 1, 0, 0, 1, 0, 1], 4, 2);
        let b = rle_encode(&[1, 1, 0, 0, 0, 0, 0, 1], 4, 2);

        // Zero and negative buffers perform exact identity intersection without dilation
        assert_eq!(rle_intersect_dilated(&a, &b, 0), rle_encode(&[1, 0, 0, 0, 0, 0, 0, 1], 4, 2));
        assert_eq!(rle_intersect_dilated(&a, &b, -2), rle_encode(&[1, 0, 0, 0, 0, 0, 0, 1], 4, 2));

        // Mismatched mask heights & short rows vec never panic and only sample valid B rows
        let tall_a = rle_encode(&vec![1u8; 4 * 5], 4, 5);
        let short_b = RleMask {
            rows: vec![vec![RleRun { start: 1, length: 1 }]],
            width: 4,
            height: 3, // rows.len() == 1 < height
        };
        let out_short = rle_intersect_dilated(&tall_a, &short_b, 1);
        assert_eq!(out_short.height, 5);
        assert_eq!(decode(&out_short)[0..4], [1, 1, 1, 0]);
        assert_eq!(decode(&out_short)[4..8], [0, 1, 0, 0]);
        assert_eq!(decode(&out_short)[8..20], [0u8; 12]);
    }

    #[test]
    fn pixel_count() {
        let mask = RleMask {
            rows: vec![
                vec![RleRun { start: 0, length: 5 }],
                vec![],
                vec![
                    RleRun { start: 2, length: 3 },
                    RleRun { start: 7, length: 2 },
                ],
            ],
            width: 10,
            height: 3,
        };
        assert_eq!(mask.pixel_count(), 10);
    }

    #[test]
    fn c2_mark_detached_and_rescue_candidates_handles_halo_and_chebyshev1() {
        let w = 16;
        let h = 6;
        // prev_solid: wall at x=1..4, y=1..5 and single pixel at (10, 1)
        let mut prev_data = vec![0u8; (w * h) as usize];
        for y in 1..5 {
            for x in 1..4 {
                prev_data[(y * w + x) as usize] = 1;
            }
        }
        prev_data[(1 * w + 10) as usize] = 1;
        let prev_solid = rle_encode(&prev_data, w, h);

        // current: wall continues, detached needle at x=6..8, y=2..4 (inside B=5 halo),
        // and diagonally-bridged cantilever at (11, 2) extending to x=11..15, y=2..3
        let mut cur_data = vec![0u8; (w * h) as usize];
        for y in 1..5 {
            for x in 1..4 {
                cur_data[(y * w + x) as usize] = 1;
            }
        }
        for y in 2..4 {
            for x in 6..8 {
                cur_data[(y * w + x) as usize] = 1;
            }
        }
        for x in 11..15 {
            cur_data[(2 * w + x) as usize] = 1;
        }
        let current = rle_encode(&cur_data, w, h);

        let supported = rle_intersect_dilated(&current, &prev_solid, 5);
        let mut cand_mask = rle_subtract(&current, &supported);
        // Note: (11,2)-(14,2) is within L2 distance 5 of (10,1), and (6..8,2..4) is within L2 5 of (3,2..4)
        assert_eq!(cand_mask.pixel_count(), 0);

        let (mut labels, mut comps) = rle_label_components(&cand_mask, Connectivity::Eight);
        mark_detached_and_rescue_candidates(
            &current,
            &prev_solid,
            &mut cand_mask,
            &mut labels,
            &mut comps,
            Connectivity::Eight,
        );

        assert_eq!(comps.len(), 1);
        assert_eq!(comps[0].area_px, 4);
        assert!(comps[0].is_detached);
        assert_eq!(cand_mask.pixel_count(), 4);
    }

    #[test]
    fn opt_a_world_frame_y_inversion_and_30deg_bar_analytic_moments() {
        let px_mm = 0.02;
        let w = 200;
        let h = 200;
        let grid = GridRef {
            origin_x: 0.0,
            origin_z: -4.0, // world Y in [0, 4], mask Y = -world Y
            width: w,
            height: h,
            px_mm,
        };
        let theta = 30.0_f64.to_radians();
        let (cos_t, sin_t) = (theta.cos(), theta.sin());
        let mut data = vec![0u8; (w * h) as usize];
        for row in 0..h {
            for col in 0..w {
                let (wx, wy) = grid.pixel_center_to_world_xy(col as f64, row as f64);
                let dx = wx - 2.0;
                let dy = wy - 2.0;
                let u = dx * cos_t + dy * sin_t;
                let v = -dx * sin_t + dy * cos_t;
                if u.abs() <= 1.0 && v.abs() <= 0.3 {
                    data[(row * w + col) as usize] = 1;
                }
            }
        }
        let mask = rle_encode(&data, w, h);
        let (_, _, moments) = compute_mask_component_moments(&mask, &grid, Connectivity::Eight);
        assert_eq!(moments.len(), 1, "expected 1 bar component");
        let m = &moments[0];
        assert!((m.c_xy[0] - 2.0).abs() < 1e-2, "cx={}", m.c_xy[0]);
        assert!((m.c_xy[1] - 2.0).abs() < 1e-2, "cy={}", m.c_xy[1]);
        assert!(
            m.mu_xy_world_mm4 > 0.0,
            "world +30deg bar must have positive mu_xy_world (-mu_11*px^4): {}",
            m.mu_xy_world_mm4
        );
        // Analytic rectangle moments: I_max = t * L^3 / 12 = 0.6 * 8 / 12 = 0.40,
        // I_min = L * t^3 / 12 = 2.0 * 0.216 / 12 = 0.036
        assert!(
            (m.i_max_mm4 - 0.40).abs() < 0.03,
            "i_max_mm4={} expected ~0.40",
            m.i_max_mm4
        );
        assert!(
            (m.i_min_mm4 - 0.036).abs() < 0.005,
            "i_min_mm4={} expected ~0.036",
            m.i_min_mm4
        );
        let dot_major = (m.weak_axis_xy[0] * cos_t + m.weak_axis_xy[1] * sin_t).abs();
        assert!(
            dot_major < 0.03,
            "weak_axis_xy {:?} must be perpendicular to +30deg major axis",
            m.weak_axis_xy
        );
        let dot_self =
            (m.weak_axis_xy[0] * m.major_axis_xy[0] + m.weak_axis_xy[1] * m.major_axis_xy[1]).abs();
        assert!(dot_self < 1e-12);
        assert!(
            (2.0 * m.half_major_mm - 2.0).abs() < 0.08,
            "widthMajorMm={} expected ~2.0",
            2.0 * m.half_major_mm
        );
        assert!(
            (2.0 * m.half_minor_mm - 0.6).abs() < 0.08,
            "thicknessMinorMm={} expected ~0.6",
            2.0 * m.half_minor_mm
        );
        let contour = m.contour_xy.as_ref().expect("contour_xy present");
        assert!(contour.len() >= 6 && contour.len() <= 64 && contour.len() % 2 == 0);
    }

    #[test]
    fn opt_a_thin_blade_pixel_self_inertia_nonzero() {
        let px_mm = 0.05;
        let w = 40;
        let h = 4;
        let grid = GridRef {
            origin_x: 0.0,
            origin_z: -0.2,
            width: w,
            height: h,
            px_mm,
        };
        // 1-px thick horizontal blade (40x1 px = 2.0 x 0.05 mm)
        let mut d1 = vec![0u8; (w * h) as usize];
        for x in 0..w {
            d1[(w + x) as usize] = 1;
        }
        let m1 = rle_encode(&d1, w, h);
        let (_, _, mom1) = compute_mask_component_moments(&m1, &grid, Connectivity::Eight);
        assert_eq!(mom1.len(), 1);
        let area1 = 40.0 * px_mm * px_mm;
        let expected_self_inertia = area1 * px_mm * px_mm / 12.0;
        assert!(mom1[0].i_min_mm4 > 0.0, "1-px blade must have i_min_mm4 > 0");
        assert!(
            (mom1[0].i_min_mm4 - expected_self_inertia).abs() < 1e-12,
            "i_min={} expected {}",
            mom1[0].i_min_mm4,
            expected_self_inertia
        );
        assert!((mom1[0].i_xx_mm4 - expected_self_inertia).abs() < 1e-12);
        assert!(mom1[0].i_yy_mm4 > mom1[0].i_xx_mm4);

        // 2-px thick horizontal blade (40x2 px = 2.0 x 0.10 mm)
        let mut d2 = d1;
        for x in 0..w {
            d2[(2 * w + x) as usize] = 1;
        }
        let m2 = rle_encode(&d2, w, h);
        let (_, _, mom2) = compute_mask_component_moments(&m2, &grid, Connectivity::Eight);
        assert_eq!(mom2.len(), 1);
        let expected_i_min_2 = 2.0 * (0.10_f64).powi(3) / 12.0;
        assert!((mom2[0].i_min_mm4 - expected_i_min_2).abs() < 1e-12);
    }

    #[test]
    fn opt_a_closed_annulus_vs_open_c_crescent_and_pinhole_noise() {
        let px_mm = 0.05; // 1 px = 0.0025 mm^2 -> 0.04 mm^2 = 16 px
        let w = 24;
        let h = 24;
        let grid = GridRef {
            origin_x: 0.0,
            origin_z: -(h as f64) * px_mm,
            width: w,
            height: h,
            px_mm,
        };

        // 1. Closed annulus: solid [2..20, 2..20] with 6x6 hole [8..14, 8..14] (36 px = 0.09 mm^2 >= 0.04)
        let mut annulus = vec![0u8; (w * h) as usize];
        for y in 2..20 {
            for x in 2..20 {
                if !(8..14).contains(&x) || !(8..14).contains(&y) {
                    annulus[(y * w + x) as usize] = 1;
                }
            }
        }
        let mask_annulus = rle_encode(&annulus, w, h);
        for conn in [Connectivity::Eight, Connectivity::Four] {
            let (_, _, mom) = compute_mask_component_moments(&mask_annulus, &grid, conn);
            assert_eq!(mom.len(), 1);
            assert!(mom[0].has_hole, "closed annulus must have has_hole == true ({conn:?})");
        }

        // 2. Open C-crescent: cut a 2-px channel on right wall [14..20, 10..12]
        let mut crescent = annulus;
        for y in 10..12 {
            for x in 14..20 {
                crescent[(y * w + x) as usize] = 0;
            }
        }
        let mask_crescent = rle_encode(&crescent, w, h);
        for conn in [Connectivity::Eight, Connectivity::Four] {
            let (_, _, mom) = compute_mask_component_moments(&mask_crescent, &grid, conn);
            assert_eq!(mom.len(), 1);
            assert!(!mom[0].has_hole, "open C-crescent must have has_hole == false ({conn:?})");
        }

        // 3. 1-px pinhole noise (0.0025 mm^2 < 0.04) inside solid block -> has_hole == false
        let mut pinhole = vec![0u8; (w * h) as usize];
        for y in 2..20 {
            for x in 2..20 {
                if !(x == 10 && y == 10) {
                    pinhole[(y * w + x) as usize] = 1;
                }
            }
        }
        let mask_pinhole = rle_encode(&pinhole, w, h);
        let (_, _, mom_pin) =
            compute_mask_component_moments(&mask_pinhole, &grid, Connectivity::Eight);
        assert_eq!(mom_pin.len(), 1);
        assert!(!mom_pin[0].has_hole, "1-px pinhole < 0.04 mm^2 must be ignored");

        // 4. Diagonal 8-connected diamond ring enclosing >= 16 interior pixels
        let mut diamond = vec![0u8; (w * h) as usize];
        for r in 0..=4i32 {
            let cx = 12;
            let cy = 12;
            diamond[((cy - 4 + r) * w + (cx + r)) as usize] = 1;
            diamond[((cy - 4 + r) * w + (cx - r)) as usize] = 1;
            diamond[((cy + 4 - r) * w + (cx + r)) as usize] = 1;
            diamond[((cy + 4 - r) * w + (cx - r)) as usize] = 1;
        }
        let mask_diamond = rle_encode(&diamond, w, h);
        let (_, _, mom_dia) =
            compute_mask_component_moments(&mask_diamond, &grid, Connectivity::Eight);
        assert_eq!(mom_dia.len(), 1);
        assert!(
            mom_dia[0].has_hole,
            "8-connected diagonal diamond encloses 25 interior pixels (0.0625 mm^2 >= 0.04)"
        );
    }
}
