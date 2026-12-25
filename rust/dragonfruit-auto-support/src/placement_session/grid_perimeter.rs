//! Native ports of the 2D perimeter-grid helpers used for triangle-backed
//! overhang regions: polygon insetting, boundary sampling, dominant angle
//! detection and Z-graded infill spacing. All formulas mirror
//! `src/supports/autoSupport/gridPlacement.ts`.

use std::f64::consts::PI;


pub(crate) const PERIMETER_SPACING_FLOOR_MM: f64 = 1.5;
pub(crate) const LEADING_EDGE_SPACING_FACTOR: f64 = 0.72;
pub(crate) const TRAILING_EDGE_SPACING_FACTOR: f64 = 1.22;
pub(crate) const LEADING_EDGE_TILT_MAX_ANGLE_DEG: f64 = 55.0;
const BOUNDARY_CONVEX_CORNER_COS: f64 = 0.8191520442889918; // cos(35 deg)
const BOUNDARY_CORNER_MIN_EDGE_MM: f64 = 0.25;

#[derive(Clone, Copy, Debug)]
pub(crate) struct BoundaryPoint {
    pub x: f64,
    pub y: f64,
    pub z: f64,
    pub face_index: Option<u32>,
}

#[derive(Clone, Copy)]
pub(crate) struct BoundarySampleOptions {
    pub tilt_enabled: bool,
    pub birth_zone_base_z: Option<f64>,
}

pub(crate) fn point_in_polygon_2d(px: f64, py: f64, poly: &[[f64; 3]]) -> bool {
    let mut inside = false;
    let n = poly.len();
    if n < 3 {
        return false;
    }
    let mut j = n - 1;
    for i in 0..n {
        let xi = poly[i][0];
        let yi = poly[i][1];
        let xj = poly[j][0];
        let yj = poly[j][1];
        let intersect = ((yi > py) != (yj > py))
            && (px < ((xj - xi) * (py - yi)) / (yj - yi) + xi);
        if intersect {
            inside = !inside;
        }
        j = i;
    }
    inside
}

fn js_round(value: f64) -> f64 {
    (value + 0.5).floor()
}

/// Inset polygon loops by `extra_inset_mm`: outer rings move inward, holes
/// move outward; degenerate or collapsing loops are kept unchanged.
pub(crate) fn inset_polygon_loops_2d(
    loops: &[Vec<[f64; 3]>],
    extra_inset_mm: f64,
) -> Vec<Vec<[f64; 3]>> {
    if loops.is_empty() || !(extra_inset_mm > 1e-6) {
        return loops.to_vec();
    }
    let max_disp = 3.0 * extra_inset_mm;
    let max_disp_sq = max_disp * max_disp;
    let mut out: Vec<Vec<[f64; 3]>> = Vec::with_capacity(loops.len());

    for (li, loop_vec) in loops.iter().enumerate() {
        let n = loop_vec.len();
        if n < 3 {
            out.push(loop_vec.clone());
            continue;
        }
        let sx = loop_vec[0][0];
        let sy = loop_vec[0][1];
        let mut depth = 0usize;
        for (lj, other) in loops.iter().enumerate() {
            if lj == li || other.len() < 3 {
                continue;
            }
            if point_in_polygon_2d(sx, sy, other) {
                depth += 1;
            }
        }
        let is_hole = depth % 2 == 1;

        let mut area2 = 0.0;
        for i in 0..n {
            let a = loop_vec[i];
            let b = loop_vec[(i + 1) % n];
            area2 += a[0] * b[1] - b[0] * a[1];
        }
        if area2.abs() < 1e-7 {
            out.push(loop_vec.clone());
            continue;
        }
        let ccw = area2 >= 0.0;
        let sign = if is_hole {
            if ccw { -1.0 } else { 1.0 }
        } else if ccw {
            1.0
        } else {
            -1.0
        };

        let mut edge_normals: Vec<(f64, f64)> = vec![(0.0, 0.0); n];
        for i in 0..n {
            let a = loop_vec[i];
            let b = loop_vec[(i + 1) % n];
            let dx = b[0] - a[0];
            let dy = b[1] - a[1];
            let len = dx.hypot(dy);
            edge_normals[i] = if len > 1e-9 {
                (sign * (-dy / len), sign * (dx / len))
            } else {
                (0.0, 0.0)
            };
        }

        let mut shifted: Vec<[f64; 3]> = vec![[0.0; 3]; n];
        let mut disp_invalid = false;
        for i in 0..n {
            let p = loop_vec[i];
            let n_prev = edge_normals[(i + n - 1) % n];
            let n_next = edge_normals[i];
            let bx = n_prev.0 + n_next.0;
            let by = n_prev.1 + n_next.1;
            let b_len = bx.hypot(by);
            let mut ox = 0.0;
            let mut oy = 0.0;
            if b_len > 1e-9 {
                ox = (bx / b_len) * extra_inset_mm;
                oy = (by / b_len) * extra_inset_mm;
            } else if n_next.0 != 0.0 || n_next.1 != 0.0 {
                ox = n_next.0 * extra_inset_mm;
                oy = n_next.1 * extra_inset_mm;
            } else if n_prev.0 != 0.0 || n_prev.1 != 0.0 {
                ox = n_prev.0 * extra_inset_mm;
                oy = n_prev.1 * extra_inset_mm;
            }
            if ox * ox + oy * oy > max_disp_sq {
                disp_invalid = true;
                break;
            }
            shifted[i] = [p[0] + ox, p[1] + oy, p[2]];
        }
        if disp_invalid {
            out.push(loop_vec.clone());
            continue;
        }

        let mut new_area2 = 0.0;
        let mut total_orig_len = 0.0;
        let mut reversed_orig_len = 0.0;
        for i in 0..n {
            let a = loop_vec[i];
            let b = loop_vec[(i + 1) % n];
            let sa = shifted[i];
            let sb = shifted[(i + 1) % n];
            new_area2 += sa[0] * sb[1] - sb[0] * sa[1];
            let odx = b[0] - a[0];
            let ody = b[1] - a[1];
            let olen = odx.hypot(ody);
            total_orig_len += olen;
            if olen > 1e-9
                && odx * (sb[0] - sa[0]) + ody * (sb[1] - sa[1]) <= 0.0
            {
                reversed_orig_len += olen;
            }
        }
        let same_sign = (area2 > 0.0 && new_area2 > 0.0) || (area2 < 0.0 && new_area2 < 0.0);
        let area_valid = if is_hole {
            new_area2.abs() > area2.abs()
        } else {
            new_area2.abs() < area2.abs()
        };
        let majority_reversed =
            total_orig_len > 0.0 && reversed_orig_len > 0.5 * total_orig_len;
        if !same_sign || new_area2.abs() < 1e-5 || !area_valid || majority_reversed {
            out.push(loop_vec.clone());
        } else {
            out.push(shifted);
        }
    }
    out
}

/// Sample polygon perimeter loops as a 2D boundary ring, taking Z/face from
/// the region's surface sampler and pinning convex corners / local Z minima.
pub(crate) fn sample_boundary_2d(
    loops: &[Vec<[f64; 3]>],
    spacing: f64,
    surface_at: &mut dyn FnMut(f64, f64) -> Option<(f64, Option<u32>)>,
    options: &BoundarySampleOptions,
) -> Option<Vec<BoundaryPoint>> {
    if loops.is_empty() || !(spacing > 0.0) || !loops.iter().any(|l| l.len() >= 2) {
        return None;
    }
    let mut deduped: Vec<BoundaryPoint> = Vec::new();
    let corner_min_dist = 1.4_f64.max(spacing * 0.6);
    let corner_min_dist_sq = corner_min_dist * corner_min_dist;
    let tilt_enabled = options.tilt_enabled;
    let lead_factor = LEADING_EDGE_SPACING_FACTOR;
    let trail_factor = TRAILING_EDGE_SPACING_FACTOR;

    let try_push = |p: BoundaryPoint, dist_sq: f64, deduped: &mut Vec<BoundaryPoint>| -> bool {
        for q in deduped.iter() {
            let dx = p.x - q.x;
            let dy = p.y - q.y;
            if dx * dx + dy * dy < dist_sq {
                return false;
            }
        }
        deduped.push(p);
        true
    };

    struct LoopMeta {
        sampled_verts: Vec<Option<BoundaryPoint>>,
        pinned_indices: Vec<usize>,
        loop_min_z: f64,
        loop_z_span: f64,
        min_z_idx: usize,
    }

    let mut per_loop_meta: Vec<LoopMeta> = Vec::with_capacity(loops.len());

    // Pass 1: pin sharp convex corners and local Z minima on each loop.
    for (li, loop_vec) in loops.iter().enumerate() {
        let n = loop_vec.len();
        if n < 3 {
            per_loop_meta.push(LoopMeta {
                sampled_verts: Vec::new(),
                pinned_indices: Vec::new(),
                loop_min_z: 0.0,
                loop_z_span: 0.0,
                min_z_idx: 0,
            });
            continue;
        }
        let sx = loop_vec[0][0];
        let sy = loop_vec[0][1];
        let mut depth = 0usize;
        for (lj, other) in loops.iter().enumerate() {
            if lj == li || other.len() < 3 {
                continue;
            }
            if point_in_polygon_2d(sx, sy, other) {
                depth += 1;
            }
        }
        let is_hole = depth % 2 == 1;

        let mut area2 = 0.0;
        for i in 0..n {
            let a = loop_vec[i];
            let b = loop_vec[(i + 1) % n];
            area2 += a[0] * b[1] - b[0] * a[1];
        }
        let winding_sign = if area2 >= 0.0 { 1.0 } else { -1.0 };

        let mut sampled_verts: Vec<Option<BoundaryPoint>> = vec![None; n];
        let mut loop_min_z = f64::INFINITY;
        let mut loop_max_z = f64::NEG_INFINITY;
        let mut min_z_idx = 0usize;
        for i in 0..n {
            let v = surface_at(loop_vec[i][0], loop_vec[i][1]).map(|(z, face)| BoundaryPoint {
                x: loop_vec[i][0],
                y: loop_vec[i][1],
                z,
                face_index: face,
            });
            if let Some(pt) = v {
                if pt.z < loop_min_z {
                    loop_min_z = pt.z;
                    min_z_idx = i;
                }
                if pt.z > loop_max_z {
                    loop_max_z = pt.z;
                }
            }
            sampled_verts[i] = v;
        }
        let loop_z_span = if loop_min_z.is_finite() && loop_max_z.is_finite() {
            (loop_max_z - loop_min_z).max(0.0)
        } else {
            0.0
        };

        let mut priority_corners: Vec<(usize, BoundaryPoint, f64)> = Vec::new();
        for i in 0..n {
            let Some(cur) = sampled_verts[i] else { continue };
            let prev = loop_vec[(i + n - 1) % n];
            let curr = loop_vec[i];
            let next = loop_vec[(i + 1) % n];
            let e1x = curr[0] - prev[0];
            let e1y = curr[1] - prev[1];
            let e2x = next[0] - curr[0];
            let e2y = next[1] - curr[1];
            let len1 = e1x.hypot(e1y);
            let len2 = e2x.hypot(e2y);

            let mut is_convex_corner = false;
            let mut sharpness = 0.0;
            if len1 >= BOUNDARY_CORNER_MIN_EDGE_MM
                && len2 >= BOUNDARY_CORNER_MIN_EDGE_MM
            {
                let dot = (e1x * e2x + e1y * e2y) / (len1 * len2);
                let cross = (e1x * e2y - e1y * e2x) * winding_sign;
                let outward_turn = if is_hole { cross < 0.0 } else { cross > 0.0 };
                if outward_turn && dot <= BOUNDARY_CONVEX_CORNER_COS {
                    is_convex_corner = true;
                    sharpness = 1.0 - dot;
                }
            }

            let prev_s = sampled_verts[(i + n - 1) % n];
            let next_s = sampled_verts[(i + 1) % n];
            let is_local_z_min = loop_z_span >= 0.35
                && prev_s.is_some_and(|p| cur.z <= p.z - 0.05)
                && next_s.is_some_and(|p| cur.z <= p.z - 0.05);

            if is_convex_corner || is_local_z_min {
                let score = if is_local_z_min { 2.0 } else { 0.0 } + sharpness;
                priority_corners.push((i, cur, score));
            }
        }
        priority_corners.sort_by(|a, b| {
            b.2.partial_cmp(&a.2)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.1.z.partial_cmp(&b.1.z).unwrap_or(std::cmp::Ordering::Equal))
        });
        let mut pinned_indices = Vec::new();
        for (idx, pt, _) in priority_corners {
            if try_push(pt, corner_min_dist_sq, &mut deduped) {
                pinned_indices.push(idx);
            }
        }
        pinned_indices.sort_unstable();
        per_loop_meta.push(LoopMeta {
            sampled_verts,
            pinned_indices,
            loop_min_z,
            loop_z_span,
            min_z_idx,
        });
    }

    // Pass 2: split loops at pinned vertices and subdivide uniformly, with
    // tilted/birth-zone spacing tightening where applicable.
    for (li, loop_vec) in loops.iter().enumerate() {
        let n = loop_vec.len();
        if n < 2 {
            continue;
        }
        if n < 3 {
            let a = loop_vec[0];
            let b = loop_vec[1];
            if let Some((z, face)) = surface_at(a[0], a[1]) {
                try_push(
                    BoundaryPoint { x: a[0], y: a[1], z, face_index: face },
                    (spacing * 0.5) * (spacing * 0.5),
                    &mut deduped,
                );
            }
            if let Some((z, face)) = surface_at(b[0], b[1]) {
                try_push(
                    BoundaryPoint { x: b[0], y: b[1], z, face_index: face },
                    (spacing * 0.5) * (spacing * 0.5),
                    &mut deduped,
                );
            }
            continue;
        }

        let meta = &per_loop_meta[li];
        let has_pins = !meta.pinned_indices.is_empty();
        let chain_starts: Vec<usize> = if has_pins {
            meta.pinned_indices.clone()
        } else {
            vec![meta.min_z_idx]
        };
        let num_chains = chain_starts.len();

        for ci in 0..num_chains {
            let start_idx = chain_starts[ci];
            let end_idx = if has_pins {
                chain_starts[(ci + 1) % num_chains]
            } else {
                start_idx
            };
            let mut seg_indices: Vec<usize> = Vec::new();
            let mut cur = start_idx;
            for _ in 0..n {
                seg_indices.push(cur);
                cur = (cur + 1) % n;
                if cur == end_idx {
                    break;
                }
            }

            let mut chain_len = 0.0;
            let mut z_sum = 0.0;
            let mut z_weight = 0.0;
            let mut seg_lens: Vec<f64> = Vec::with_capacity(seg_indices.len());
            for &vi in &seg_indices {
                let a = loop_vec[vi];
                let b = loop_vec[(vi + 1) % n];
                let len = (b[0] - a[0]).hypot(b[1] - a[1]);
                seg_lens.push(len);
                chain_len += len;
                let za = meta.sampled_verts[vi].map(|p| p.z).unwrap_or(a[2]);
                let zb = meta.sampled_verts[(vi + 1) % n]
                    .map(|p| p.z)
                    .unwrap_or(b[2]);
                if za.is_finite() && zb.is_finite() && len > 1e-6 {
                    z_sum += 0.5 * (za + zb) * len;
                    z_weight += len;
                }
            }
            if chain_len < 1e-6 {
                continue;
            }

            let mut local_spacing = spacing;
            if tilt_enabled && meta.loop_z_span >= 0.4 && z_weight > 0.0 {
                let mean_z = z_sum / z_weight;
                let lead_threshold =
                    meta.loop_min_z + 0.8_f64.max(0.22 * meta.loop_z_span);
                let trail_threshold = meta.loop_min_z + 0.72 * meta.loop_z_span;
                if mean_z <= lead_threshold {
                    local_spacing = (PERIMETER_SPACING_FLOOR_MM * LEADING_EDGE_SPACING_FACTOR)
                        .max(spacing * lead_factor);
                } else if mean_z >= trail_threshold {
                    local_spacing = spacing * trail_factor;
                }
            }
            if let Some(base_z) = options.birth_zone_base_z {
                if z_weight > 0.0 {
                    let mean_dz = (z_sum / z_weight) - base_z;
                    if mean_dz <= 1.40 {
                        let t = ((mean_dz - 0.15) / 1.25).clamp(0.0, 1.0);
                        let birth_scale = 0.68 + 0.32 * t;
                        let birth_spacing =
                            (PERIMETER_SPACING_FLOOR_MM * 0.68).max(spacing * birth_scale);
                        if birth_spacing < local_spacing {
                            local_spacing = birth_spacing;
                        }
                    }
                }
            }

            let steps = (js_round(chain_len / local_spacing) as usize).max(1);
            let step_dist = chain_len / steps as f64;
            let local_min_dist_sq = (local_spacing * 0.48) * (local_spacing * 0.48);
            let first_step = if has_pins { 1 } else { 0 };
            let mut walk_idx = 0usize;
            let mut walk_start = 0.0;
            let mut walk_end = *seg_lens.first().unwrap_or(&0.0);

            for s in first_step..steps {
                let target_dist = s as f64 * step_dist;
                while target_dist > walk_end + 1e-9 && walk_idx + 1 < seg_indices.len() {
                    walk_idx += 1;
                    walk_start = walk_end;
                    walk_end += seg_lens[walk_idx];
                }
                let vi = seg_indices[walk_idx];
                let a = loop_vec[vi];
                let b = loop_vec[(vi + 1) % n];
                let seg_len = seg_lens[walk_idx];
                let t = if seg_len > 1e-9 {
                    ((target_dist - walk_start) / seg_len).clamp(0.0, 1.0)
                } else {
                    0.0
                };
                let x = a[0] + (b[0] - a[0]) * t;
                let y = a[1] + (b[1] - a[1]) * t;
                if let Some((z, face)) = surface_at(x, y) {
                    try_push(
                        BoundaryPoint { x, y, z, face_index: face },
                        local_min_dist_sq,
                        &mut deduped,
                    );
                }
            }
        }
    }

    if deduped.is_empty() {
        None
    } else {
        Some(deduped)
    }
}

/// Dominant straight-edge angle in `[0, pi/2)` for rotated planar faces.
pub(crate) fn detect_dominant_grid_angle_rad(loops: &[Vec<[f64; 3]>]) -> f64 {
    let half_pi = PI * 0.5;
    let mut bins = [0.0_f64; 90];
    let mut total_len = 0.0;
    for loop_vec in loops {
        let n = loop_vec.len();
        if n < 2 {
            continue;
        }
        for i in 0..n {
            let a = loop_vec[i];
            let b = loop_vec[(i + 1) % n];
            let dx = b[0] - a[0];
            let dy = b[1] - a[1];
            let len = dx.hypot(dy);
            total_len += len;
            if len < 1.5 {
                continue;
            }
            let raw = dy.atan2(dx);
            let ang = (raw % half_pi + half_pi) % half_pi;
            let bin = (((ang / half_pi) * 90.0).floor() as usize) % 90;
            bins[bin] += len;
        }
    }
    if total_len <= 0.0 {
        return 0.0;
    }
    let mut best_bin = 0usize;
    let mut best_sum = -1.0;
    for b in 0..90 {
        let sum = bins[(b + 89) % 90] + bins[b] + bins[(b + 1) % 90];
        if sum > best_sum {
            best_sum = sum;
            best_bin = b;
        }
    }
    if best_sum < 8.0 || best_sum / total_len < 0.35 {
        return 0.0;
    }
    let mut sum_sin = 0.0;
    let mut sum_cos = 0.0;
    for off in [-1isize, 0, 1] {
        let b = ((best_bin as isize + off + 90) % 90) as usize;
        let w = bins[b];
        if w <= 0.0 {
            continue;
        }
        let ang4 = (((b as f64 + 0.5) / 90.0) * half_pi) * 4.0;
        sum_sin += ang4.sin() * w;
        sum_cos += ang4.cos() * w;
    }
    let mean_raw = sum_sin.atan2(sum_cos) * 0.25;
    let mean_ang = (mean_raw % half_pi + half_pi) % half_pi;
    let snap_tol = (0.5 * PI) / 180.0;
    if mean_ang <= snap_tol || half_pi - mean_ang <= snap_tol {
        0.0
    } else {
        mean_ang
    }
}

pub(crate) fn z_graded_infill_spacing_multiplier(z_frac: f64) -> f64 {
    let t = if z_frac.is_finite() {
        z_frac.clamp(0.0, 1.0)
    } else {
        0.0
    };
    if t <= 0.5 {
        1.0
    } else {
        1.0 + 0.35 * ((t - 0.5) / 0.5)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inset_shifts_outer_inward_and_keeps_degenerate_loop() {
        let outer = vec![
            [0.0, 0.0, 0.0],
            [4.0, 0.0, 0.0],
            [4.0, 4.0, 0.0],
            [0.0, 4.0, 0.0],
        ];
        let shifted = inset_polygon_loops_2d(&[outer.clone()], 0.1);
        assert!(shifted[0][0][0] > 0.0);
        assert!(shifted[0][0][1] > 0.0);
        assert!(shifted[0][2][0] < 4.0);
        assert!(shifted[0][2][1] < 4.0);

        let tiny = vec![[0.0, 0.0, 0.0], [0.2, 0.0, 0.0], [0.0, 0.2, 0.0]];
        let collapsed = inset_polygon_loops_2d(&[tiny.clone()], 0.5);
        assert_eq!(collapsed[0], tiny);
    }

    #[test]
    fn boundary_sampler_pins_square_corners_and_dedupes() {
        let loop_vec = vec![
            [0.0, 0.0, 2.0],
            [4.0, 0.0, 2.0],
            [4.0, 4.0, 2.0],
            [0.0, 4.0, 2.0],
        ];
        let mut surface = |x: f64, _y: f64| Some((2.0 + 0.01 * x, None));
        let samples = sample_boundary_2d(
            &[loop_vec],
            2.0,
            &mut surface,
            &BoundarySampleOptions {
                tilt_enabled: true,
                birth_zone_base_z: None,
            },
        )
        .expect("samples");
        assert!(samples.len() >= 4);
        for pt in &samples {
            assert!((pt.z - (2.0 + 0.01 * pt.x)).abs() < 1e-9);
        }
    }

    #[test]
    fn dominant_angle_snaps_axis_aligned_edges_to_zero() {
        let loop_vec = vec![
            [0.0, 0.0, 0.0],
            [4.0, 0.0, 0.0],
            [4.0, 4.0, 0.0],
            [0.0, 4.0, 0.0],
        ];
        assert_eq!(detect_dominant_grid_angle_rad(&[loop_vec]), 0.0);
    }
}
