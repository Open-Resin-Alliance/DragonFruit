//! Mesh-normal overhang classification — auto-supports redesign, Step 1.
//!
//! Classifies down-facing mesh triangles whose surface is flatter than a
//! configurable self-support angle into connected overhang REGIONS.
//!
//! Why this exists: the slice-growth detector (`current − dilate(prev, buffer)`)
//! only flags surfaces whose per-layer cross-section expansion exceeds the
//! support buffer — with 0.05 mm layers and a 0.25 mm buffer that is
//! `arctan(0.05/0.25) ≈ 11.3°` from horizontal. The entire 11°–45° zone that
//! resin printing wants supported (shallow slopes, rotated-cube undersides)
//! is invisible to growth detection, and shallow slopes accumulate unsupported
//! material without ever triggering the per-layer rule.
//!
//! A surface at angle θ from horizontal (0° = flat ceiling, 90° = vertical wall)
//! is overhang when `θ < self_support_angle_deg`, i.e.
//! `normal.z < -cos(self_support_angle_deg)`. Only genuinely down-facing
//! triangles are eligible (the formula implies normal.z < 0).
//!
//! A steep face is not the end of the story: a LARGE planar face at θ between
//! the self-support angle and [`STEEP_FLAT_MAX_ANGLE_DEG`] is the lever a tall
//! part topples on. Resin peels off a 60° face without anything under it, but
//! the drag on several square centimetres of face rotates the whole part about
//! its bearing edge, and the only thing that resists is contact along that
//! face — the "huge flat plastered as if it were an overhang" shape a
//! professional support pass produces on a leaning plate. Those patches are
//! classified as overhang regions too, so the density grid covers them like
//! any other; see [`classify_steep_flats`].
//!
//! The angle band and the area floor are both stand-ins for the quantity that
//! actually decides this — the moment the drag puts on the part versus the
//! moment gravity restores. [`compute_stability_report`] computes that moment
//! from the same posed mesh and logs it; it is not consumed yet, because
//! replacing the thresholds means calibrating one peel-pressure constant
//! against real models first.

use dragonfruit_mesh_repair::{core::mesh::Vec3, IndexedMesh};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};

use rayon::prelude::*;

/// Steepest face a steep-flat patch may have (deg from horizontal) and still be
/// classified. Past this the face is a wall: a support rises vertically to meet
/// it and would only graze the surface, so there is no contact to place.
const STEEP_FLAT_MAX_ANGLE_DEG: f32 = 85.0;
/// 3D area (mm²) a steep planar patch must reach before it counts as a
/// topple lever rather than a facet. Comfortably above the 25 mm² density-grid
/// threshold, and tunable: too low and every chamfer on a sculpted model gets
/// a patch.
const STEEP_FLAT_MIN_AREA_MM2: f32 = 150.0;
/// Height window (mm) above `base_z` where curved bottom-rim steep-back transition
/// strips use the lowered [`STEEP_FLAT_LOW_Z_MIN_AREA_MM2`] area floor.
const STEEP_FLAT_LOW_Z_BAND_MM: f32 = 30.0;
/// 3D area floor (mm²) for steep-flat patches in the lowest 30 mm above `base_z`.
const STEEP_FLAT_LOW_Z_MIN_AREA_MM2: f32 = 40.0;
/// How far a triangle's normal may sit from the growing patch's running mean
/// normal (deg). This is what keeps a patch to ONE face: a crease splits it,
/// so a sculpted face contributes its own flat parts instead of dragging every
/// steep triangle that touches it into one giant patch. It bounds curvature,
/// it does not reject it — a smooth curved surface chains until its curvature
/// outruns the running mean (the accepted false positive in
/// `docs/dev/auto-supports.md`).
const STEEP_FLAT_NORMAL_TOL_DEG: f32 = 20.0;
/// Maximum neighbor-to-current-triangle dihedral angle (deg) allowed to chain
/// smoothly curved cylindrical/filleted transition bands past [`STEEP_FLAT_NORMAL_TOL_DEG`].
const STEEP_FLAT_SMOOTH_DIHEDRAL_DEG: f32 = 8.0;
/// Running-mean normal ceiling (deg) when growing via smooth dihedral continuity.
const STEEP_FLAT_SMOOTH_MAX_MEAN_DEG: f32 = 35.0;
/// Maximum neighbor-to-neighbor dihedral angle (deg) used to pre-group smooth
/// `[self_support, 85°]` steep-band triangles into closed curved belts (e.g.
/// 32×16 Blender UV spheres have 11.25° lat/lon steps, well below sharp
/// 45°/60°/90° CAD feature creases).
const STEEP_FLAT_BELT_DIHEDRAL_DEG: f32 = 24.0;
/// Maximum horizontal peel-drag vector cancellation ratio `||M_xy|| / M_scalar`
/// below which a smooth curved steep belt is radially self-canceling (sphere,
/// dome, vertical axisymmetric goblet) rather than a unilateral leaning wall.
const STEEP_FLAT_RADIAL_CANCEL_MAX_RHO: f64 = 0.18;
/// Normal-cone tolerance (deg) defining a genuinely planar facet inside a
/// radially balanced component so large flat faces joined by smooth fillets are
/// never suppressed.
const STEEP_FLAT_PLANAR_CONE_DEG: f32 = 5.0;
/// Minimum 3D area (mm²) for a 5° normal-cone planar facet to be exempted from
/// radial-belt suppression.
const STEEP_FLAT_PLANAR_EXEMPT_AREA_MM2: f32 = 80.0;

/// Binary raster of a region's XY-projected footprint — the containment test
/// the density grid stage uses to place supports only inside the region.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FootprintMask {
    pub width: u32,
    pub height: u32,
    /// World XY of the mask's top-left pixel center (mm).
    pub origin_x: f32,
    pub origin_y: f32,
    pub px_mm: f32,
    /// Row-major pixels (1 = inside the projected region), width×height.
    pub data: Vec<u8>,
    /// Row-major surface Z (mm) on the region's own triangles, parallel to
    /// `data` — the exact face height at each pixel. The placement pipeline
    /// uses this so tips land on the region surface (not whatever other face
    /// happens to be below it on sloped geometry) and the regular
    /// normal-resolution/pathfinding then works unchanged.
    pub surface_z: Vec<f32>,
}

/// A connected patch of overhang triangles — the atomic unit the density
/// placement stage consumes (grid for large flats, one tip for small ones).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverhangRegion {
    /// Triangle indices into `IndexedMesh::triangles`.
    pub triangle_ids: Vec<u32>,
    /// World-space centroid per entry in `triangle_ids`, in the same order.
    /// The overlay uses these to remap ids when a loader's triangle order
    /// differs from the order this scan saw.
    pub triangle_centroids: Vec<[f32; 3]>,
    /// Sum of the 3D triangle areas (mm²).
    pub area_mm2: f32,
    /// Sum of the XY-projected triangle areas (mm²) — the supportable footprint
    /// a density grid must cover (peel force scales with projected area).
    pub projected_area_mm2: f32,
    /// Area-weighted mean surface angle from horizontal (degrees).
    pub angle_deg: f32,
    /// Area-weighted mean face normal (world space, points away from the model
    /// interior — downward for undersides). Grid points use this instead of a
    /// whole-mesh raycast, which hits the wrong face on sloped geometry.
    pub normal: [f32; 3],
    /// XY bounding box of the region's vertices (mm).
    pub xy_min: [f32; 2],
    pub xy_max: [f32; 2],
    /// Lowest / highest vertex Z of the region (mm) — the leading edge of the
    /// overhang is at `min_z` (where peel starts).
    pub min_z: f32,
    pub max_z: f32,
    /// Projected-footprint mask at the requested resolution.
    pub footprint: FootprintMask,
    /// The peel-drag moment this patch carries (mm³): `Σ A·sinθ·z` over its
    /// triangles, with `z` the height above the part's own base — the same sum
    /// `compute_stability_report` totals for the whole pose. This is what
    /// decides whether the patch is worth covering: a steep face is
    /// self-supporting for formation, so contact on it only resists toppling,
    /// and the patch's share of the total is the constant-free measure of how
    /// much of that job it owns. Zero for a patch that does not lean at all.
    pub drag_moment_mm3: f32,
    /// XY direction the patch's drag pushes the part toward (deg, 0 = +X,
    /// 90 = +Y) — the side that lifts, and so the side a brace must hold down.
    pub drag_dir_deg: f32,
    /// True when this patch came from `classify_steep_flats`: a large planar
    /// face past the self-support angle. Those are the anti-topple patches —
    /// formation never needed them.
    pub steep_flat: bool,
    /// Triangle-accurate perimeter loops (world mm, each loop closed).
    /// Outer + hole boundaries extracted from region triangle adjacency,
    /// inset by `PERIMETER_CONTACT_INSET_MM` (0.25 mm) so a support's
    /// contact disc sits fully on the surface. Empty for degenerate regions.
    /// Used by the JS Poisson/grid stages instead of the voxel `contactVoxels`
    /// boundary when available — organic curves are not quantized to 0.25 mm.
    #[serde(default)]
    pub perimeter_loops: Vec<Vec<[f32; 3]>>,
    /// Maximum 2D horizontal cantilever standoff (mm) from overhang footprint
    /// pixels to the eroded solid core of the backing slice below.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_cantilever_standoff_mm: Option<f32>,
    /// Fraction `[0, 1]` of overhang footprint pixels within `<= 1.25 mm` of
    /// the eroded solid core of the backing slice below.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub core_backed_fraction: Option<f32>,
}

/// Weld a world-space triangle soup (9 floats per triangle), classify overhang
/// regions, and compute the topple report from the same mesh. One weld serves
/// both, which is why they share an entry point: the soup for a dense model is
/// tens of megabytes and welding it twice is a second full hash pass. Mirrors
/// `scan_mesh_minima`'s stateless IPC shape.
pub fn overhang_and_stability_from_soup(
    positions: &[f32],
    self_support_angle_deg: f32,
    px_mm: f32,
    has_raft: bool,
) -> (Vec<OverhangRegion>, Option<StabilityReport>) {
    let mesh = IndexedMesh::from_triangle_soup(positions, 1e-5);
    let regions = classify_overhangs(&mesh, self_support_angle_deg, px_mm);
    let report = compute_stability_report(&mesh, self_support_angle_deg, has_raft);
    (regions, report)
}

/// One undirected mesh edge, tagged with the triangle that owns it.
///
/// The classifier used a `HashMap<(u32, u32), Vec<u32>>`: three entries per
/// triangle, each a separately allocated `Vec`, merged across rayon threads.
/// A flat array sorted by the edge key answers the same questions — union all
/// triangles on an edge, and look up the neighbours of one — with one
/// contiguous allocation and a parallel sort.
#[derive(Clone, Copy)]
struct EdgeRef {
    /// `(min_vertex << 32) | max_vertex`.
    key: u64,
    tri: u32,
}

#[inline]
fn edge_key(a: u32, b: u32) -> u64 {
    let (lo, hi) = if a < b { (a, b) } else { (b, a) };
    ((lo as u64) << 32) | hi as u64
}

/// Classify overhang regions on an already-welded mesh.
pub fn classify_overhangs(
    mesh: &IndexedMesh,
    self_support_angle_deg: f32,
    px_mm: f32,
) -> Vec<OverhangRegion> {
    let tri_count = mesh.triangle_count();
    if tri_count == 0 {
        return Vec::new();
    }

    // A down-facing surface at angle θ from horizontal has normal.z = -cos(θ).
    // Overhang iff θ < threshold ⟺ normal.z < -cos(threshold).
    let threshold = -self_support_angle_deg.to_radians().cos();

    let pairs: Vec<(Vec3, bool)> = (0..tri_count)
        .into_par_iter()
        .map(|fi| {
            let n = mesh.tri_normal(fi as u32);
            (n, n.z < threshold)
        })
        .collect();
    let mut normal = Vec::with_capacity(tri_count);
    let mut is_overhang = Vec::with_capacity(tri_count);
    for (n, o) in pairs {
        normal.push(n);
        is_overhang.push(o);
    }

    if is_overhang.iter().any(|&o| o) {
        let bvh = dragonfruit_mesh_repair::core::bvh::Bvh::build(mesh);
        let down = Vec3::new(0.0, 0.0, -1.0);
        // Reject overhang triangles buried inside solid shells or inside
        // unprintable thin air gaps where no support tip or side member fits.
        is_overhang = (0..tri_count)
            .into_par_iter()
            .map(|fi| {
                if !is_overhang[fi] {
                    return false;
                }
                let fi_u32 = fi as u32;
                let [a, b, c] = mesh.tri_positions(fi_u32);
                let centroid = a.add(b).add(c).scale(1.0 / 3.0);
                let n = normal[fi];
                let orig = centroid
                    .add(n.scale(1e-4))
                    .add(Vec3::new(1.123e-5, 2.456e-5, 0.0));
                let exits = bvh.ray_hit_count_with_filter(mesh, orig, down, &|hit_fi| {
                    hit_fi != fi_u32 && normal[hit_fi as usize].z < 0.0
                });
                let entries = bvh.ray_hit_count_with_filter(mesh, orig, down, &|hit_fi| {
                    hit_fi != fi_u32 && normal[hit_fi as usize].z > 0.0
                });
                if exits > entries {
                    return false;
                }
                let gap_orig = centroid
                    .add(n.scale(5e-3))
                    .add(Vec3::new(1.123e-5, 2.456e-5, 0.0));
                !is_unreachable_thin_air_gap(&bvh, mesh, gap_orig, 0.05)
            })
            .collect();
    }

    // Triangle adjacency through undirected edges (min, max vertex id), as one
    // flat array sorted by edge key. Union-find is order-independent over the
    // edge pairs, so grouping stays deterministic.
    let mut edges: Vec<EdgeRef> = Vec::with_capacity(tri_count * 3);
    edges.par_extend(mesh.triangles.par_iter().enumerate().flat_map_iter(|(fi, tri)| {
        let owner = fi as u32;
        [
            EdgeRef { key: edge_key(tri[0], tri[1]), tri: owner },
            EdgeRef { key: edge_key(tri[1], tri[2]), tri: owner },
            EdgeRef { key: edge_key(tri[2], tri[0]), tri: owner },
        ]
    }));
    edges.par_sort_unstable_by_key(|edge| edge.key);

    // Union-find over overhang triangles sharing an edge.
    let mut parent: Vec<u32> = (0..tri_count as u32).collect();
    fn find(parent: &mut [u32], x: u32) -> u32 {
        let mut root = x;
        while parent[root as usize] != root {
            root = parent[root as usize];
        }
        let mut cur = x;
        while parent[cur as usize] != root {
            let next = parent[cur as usize];
            parent[cur as usize] = root;
            cur = next;
        }
        root
    }
    fn union(parent: &mut [u32], a: u32, b: u32) {
        let ra = find(parent, a);
        let rb = find(parent, b);
        if ra != rb {
            // Deterministic: smaller id wins as root.
            let (keep, drop) = if ra < rb { (ra, rb) } else { (rb, ra) };
            parent[drop as usize] = keep;
        }
    }

    let mut run_start = 0;
    while run_start < edges.len() {
        let key = edges[run_start].key;
        let mut run_end = run_start + 1;
        while run_end < edges.len() && edges[run_end].key == key {
            run_end += 1;
        }
        let mut first_overhang: Option<u32> = None;
        for edge in &edges[run_start..run_end] {
            if is_overhang[edge.tri as usize] {
                if let Some(root_tri) = first_overhang {
                    union(&mut parent, root_tri, edge.tri);
                } else {
                    first_overhang = Some(edge.tri);
                }
            }
        }
        run_start = run_end;
    }

    // Group by root (sorted for determinism).
    let mut by_root: HashMap<u32, Vec<u32>> = HashMap::new();
    for fi in 0..tri_count as u32 {
        if !is_overhang[fi as usize] {
            continue;
        }
        let root = find(&mut parent, fi);
        by_root.entry(root).or_default().push(fi);
    }
    let mut groups: Vec<(u32, Vec<u32>)> = by_root.into_iter().collect();
    groups.sort_by_key(|(root, _)| *root);

    // Merge nearby coplanar / same-Z overhang facets (e.g. low-poly foot soles
    // split by narrow bevels or unwelded seams) while keeping vertically stacked
    // overhangs (e.g. arm above foot), sloped limbs, and disjoint arms separate.
    if groups.len() > 1 {
        const COPLANAR_XY_GAP_MM: f32 = 0.5;
        const COPLANAR_Z_GAP_MM: f32 = 1.5;
        const SMALL_PATCH_AREA_MM2: f32 = 2.0;
        const SMALL_PATCH_Z_GAP_MM: f32 = 0.35;
        const COPLANAR_NORMAL_DOT_MIN: f32 = 0.866_025_4; // cos(30°)
        #[derive(Clone, Copy)]
        struct GroupSummary {
            xy_min: [f32; 2],
            xy_max: [f32; 2],
            z_min: f32,
            z_max: f32,
            n_sum: [f32; 3],
            normal: [f32; 3],
            area_mm2: f32,
        }
        let mut summaries: Vec<GroupSummary> = groups
            .iter()
            .map(|(_, tris)| {
                let mut xy_min = [f32::INFINITY; 2];
                let mut xy_max = [f32::NEG_INFINITY; 2];
                let mut z_min = f32::INFINITY;
                let mut z_max = f32::NEG_INFINITY;
                let mut n_sum = [0.0f32; 3];
                let mut area_sum = 0.0f32;
                for &fi in tris {
                    let area = mesh.tri_area(fi);
                    area_sum += area;
                    let n = mesh.tri_normal(fi);
                    n_sum[0] += n.x * area;
                    n_sum[1] += n.y * area;
                    n_sum[2] += n.z * area;
                    for v in mesh.tri_positions(fi) {
                        xy_min[0] = xy_min[0].min(v.x);
                        xy_min[1] = xy_min[1].min(v.y);
                        xy_max[0] = xy_max[0].max(v.x);
                        xy_max[1] = xy_max[1].max(v.y);
                        z_min = z_min.min(v.z);
                        z_max = z_max.max(v.z);
                    }
                }
                let len = (n_sum[0] * n_sum[0] + n_sum[1] * n_sum[1] + n_sum[2] * n_sum[2]).sqrt();
                let normal = if len > 1e-6 {
                    [n_sum[0] / len, n_sum[1] / len, n_sum[2] / len]
                } else {
                    [0.0, 0.0, -1.0]
                };
                GroupSummary {
                    xy_min,
                    xy_max,
                    z_min,
                    z_max,
                    n_sum,
                    normal,
                    area_mm2: area_sum,
                }
            })
            .collect();

        let can_merge_pair = |a: &GroupSummary, b: &GroupSummary| -> Option<(f32, f32)> {
            let xy_close = a.xy_min[0] - COPLANAR_XY_GAP_MM <= b.xy_max[0]
                && b.xy_min[0] - COPLANAR_XY_GAP_MM <= a.xy_max[0]
                && a.xy_min[1] - COPLANAR_XY_GAP_MM <= b.xy_max[1]
                && b.xy_min[1] - COPLANAR_XY_GAP_MM <= a.xy_max[1];
            if !xy_close {
                return None;
            }
            let normal_dot = a.normal[0] * b.normal[0]
                + a.normal[1] * b.normal[1]
                + a.normal[2] * b.normal[2];
            if normal_dot < COPLANAR_NORMAL_DOT_MIN {
                return None;
            }
            let merged_z_span = a.z_max.max(b.z_max) - a.z_min.min(b.z_min);
            if merged_z_span > COPLANAR_Z_GAP_MM {
                return None;
            }
            let inter_z_gap = (a.z_min - b.z_max).max(b.z_min - a.z_max).max(0.0);
            Some((inter_z_gap, merged_z_span))
        };

        let union_summaries = |g_parent: &mut [u32], summaries: &mut [GroupSummary], ra: usize, rb: usize| {
            let a = summaries[ra];
            let b = summaries[rb];
            union(g_parent, ra as u32, rb as u32);
            let new_root = find(g_parent, ra as u32) as usize;
            let n_sum = [
                a.n_sum[0] + b.n_sum[0],
                a.n_sum[1] + b.n_sum[1],
                a.n_sum[2] + b.n_sum[2],
            ];
            let len = (n_sum[0] * n_sum[0] + n_sum[1] * n_sum[1] + n_sum[2] * n_sum[2]).sqrt();
            let normal = if len > 1e-6 {
                [n_sum[0] / len, n_sum[1] / len, n_sum[2] / len]
            } else {
                [0.0, 0.0, -1.0]
            };
            summaries[new_root] = GroupSummary {
                xy_min: [a.xy_min[0].min(b.xy_min[0]), a.xy_min[1].min(b.xy_min[1])],
                xy_max: [a.xy_max[0].max(b.xy_max[0]), a.xy_max[1].max(b.xy_max[1])],
                z_min: a.z_min.min(b.z_min),
                z_max: a.z_max.max(b.z_max),
                n_sum,
                normal,
                area_mm2: a.area_mm2 + b.area_mm2,
            };
        };

        let mut g_parent: Vec<u32> = (0..groups.len() as u32).collect();
        let mut active: Vec<usize> = Vec::with_capacity(groups.len());
        let mut phase1_pairs: Vec<(f32, f32, usize, usize)> = Vec::new();
        let mut phase2_pairs: Vec<(f32, usize, usize)> = Vec::new();

        for _pass in 0..16 {
            let mut changed = false;

            // Phase 1: merge closely Z-aligned pairs (inter_z_gap <= SMALL_PATCH_Z_GAP_MM),
            // closest Z first so small bevel facets attach to their coplanar sole regardless of order.
            active.clear();
            for r in 0..groups.len() {
                if find(&mut g_parent, r as u32) as usize == r {
                    active.push(r);
                }
            }
            active.sort_unstable_by(|&a, &b| {
                summaries[a]
                    .xy_min[0]
                    .total_cmp(&summaries[b].xy_min[0])
                    .then_with(|| a.cmp(&b))
            });
            phase1_pairs.clear();
            for i in 0..active.len() {
                let ra = active[i];
                let a = &summaries[ra];
                for &rb in &active[(i + 1)..] {
                    let b = &summaries[rb];
                    if b.xy_min[0] - COPLANAR_XY_GAP_MM > a.xy_max[0] {
                        break;
                    }
                    if let Some((inter_z_gap, merged_z_span)) = can_merge_pair(a, b) {
                        if inter_z_gap <= SMALL_PATCH_Z_GAP_MM {
                            phase1_pairs.push((inter_z_gap, merged_z_span, ra.min(rb), ra.max(rb)));
                        }
                    }
                }
            }
            phase1_pairs.sort_unstable_by(|x, y| {
                x.0.total_cmp(&y.0)
                    .then_with(|| x.1.total_cmp(&y.1))
                    .then_with(|| x.2.cmp(&y.2))
                    .then_with(|| x.3.cmp(&y.3))
            });
            for &(_, _, c_ra, c_rb) in &phase1_pairs {
                let ra = find(&mut g_parent, c_ra as u32) as usize;
                let rb = find(&mut g_parent, c_rb as u32) as usize;
                if ra == rb {
                    continue;
                }
                if let Some((inter_z_gap, _)) = can_merge_pair(&summaries[ra], &summaries[rb]) {
                    if inter_z_gap <= SMALL_PATCH_Z_GAP_MM {
                        union_summaries(&mut g_parent, &mut summaries, ra, rb);
                        changed = true;
                    }
                }
            }

            // Phase 2: merge remaining broad (>= SMALL_PATCH_AREA_MM2) coplanar patches within COPLANAR_Z_GAP_MM.
            active.clear();
            for r in 0..groups.len() {
                if find(&mut g_parent, r as u32) as usize == r {
                    active.push(r);
                }
            }
            active.sort_unstable_by(|&a, &b| {
                summaries[a]
                    .xy_min[0]
                    .total_cmp(&summaries[b].xy_min[0])
                    .then_with(|| a.cmp(&b))
            });
            phase2_pairs.clear();
            for i in 0..active.len() {
                let ra = active[i];
                let a = &summaries[ra];
                if a.area_mm2 < SMALL_PATCH_AREA_MM2 {
                    continue;
                }
                for &rb in &active[(i + 1)..] {
                    let b = &summaries[rb];
                    if b.xy_min[0] - COPLANAR_XY_GAP_MM > a.xy_max[0] {
                        break;
                    }
                    if b.area_mm2 < SMALL_PATCH_AREA_MM2 {
                        continue;
                    }
                    if let Some((_, merged_z_span)) = can_merge_pair(a, b) {
                        phase2_pairs.push((merged_z_span, ra.min(rb), ra.max(rb)));
                    }
                }
            }
            phase2_pairs.sort_unstable_by(|x, y| {
                x.0.total_cmp(&y.0)
                    .then_with(|| x.1.cmp(&y.1))
                    .then_with(|| x.2.cmp(&y.2))
            });
            for &(_, c_ra, c_rb) in &phase2_pairs {
                let ra = find(&mut g_parent, c_ra as u32) as usize;
                let rb = find(&mut g_parent, c_rb as u32) as usize;
                if ra == rb {
                    continue;
                }
                if summaries[ra].area_mm2 >= SMALL_PATCH_AREA_MM2
                    && summaries[rb].area_mm2 >= SMALL_PATCH_AREA_MM2
                    && can_merge_pair(&summaries[ra], &summaries[rb]).is_some()
                {
                    union_summaries(&mut g_parent, &mut summaries, ra, rb);
                    changed = true;
                }
            }

            if !changed {
                break;
            }
        }

        let mut merged_groups: Vec<Option<(u32, Vec<u32>)>> = groups.into_iter().map(Some).collect();
        for i in 0..merged_groups.len() {
            let root = find(&mut g_parent, i as u32) as usize;
            if root != i {
                if let Some((_, mut tris)) = merged_groups[i].take() {
                    if let Some((_, target_tris)) = merged_groups[root].as_mut() {
                        target_tris.append(&mut tris);
                    }
                }
            }
        }
        groups = merged_groups
            .into_iter()
            .flatten()
            .map(|(root, mut tris)| {
                tris.sort_unstable();
                (root, tris)
            })
            .collect();
    }

    // The part's own base plane: the drag moment is measured from it, exactly
    // as `compute_stability_report` does, so a region's share is comparable
    // with the pose total.
    let base_z = mesh
        .positions
        .iter()
        .map(|p| p.z)
        .fold(f32::INFINITY, f32::min);
    if !base_z.is_finite() {
        return Vec::new();
    }

    let regions: Vec<OverhangRegion> = groups
        .into_par_iter()
        .map(|(_, triangle_ids)| build_region(mesh, &normal, triangle_ids, px_mm, base_z, false))
        .collect();

    let mut regions =
        filter_self_supporting_micro_overhangs(mesh, &normal, &edges, &is_overhang, base_z, regions);

    // Steep flats ride the same region shape, so the density grid, the surface
    // sampler and the perimeter ring all treat them as ordinary overhangs.
    regions.extend(classify_steep_flats(
        mesh, &normal, &edges, threshold, px_mm, base_z,
    ));
    regions
}

/// Filter tiny sub-tip overhang facets and short self-supporting cantilevers
/// anchored directly to a rising wall below them.
fn filter_self_supporting_micro_overhangs(
    mesh: &IndexedMesh,
    normal: &[Vec3],
    edges: &[EdgeRef],
    is_overhang: &[bool],
    base_z: f32,
    regions: Vec<OverhangRegion>,
) -> Vec<OverhangRegion> {
    const DEGENERATE_PROJECTED_AREA_MM2: f32 = 0.02;
    const MICRO_PROJECTED_AREA_MM2: f32 = 0.12;
    const MICRO_MAJOR_SPAN_MM: f32 = 0.6;
    const CANTILEVER_CHECK_MAX_AREA_MM2: f32 = 4.0;
    const WALL_MAX_NORMAL_Z: f32 = 0.25;
    const WALL_DROP_DIRECT_MM: f32 = 0.20;
    const WALL_DROP_STEP1_MM: f32 = 0.04;
    const MIN_ANCHORED_EDGE_RATIO: f32 = 0.35;

    regions
        .into_iter()
        .filter(|r| {
            if r.projected_area_mm2 < DEGENERATE_PROJECTED_AREA_MM2 {
                return false;
            }
            let major_span = (r.xy_max[0] - r.xy_min[0]).max(r.xy_max[1] - r.xy_min[1]);
            if r.projected_area_mm2 < MICRO_PROJECTED_AREA_MM2 && major_span < MICRO_MAJOR_SPAN_MM {
                return false;
            }
            if r.projected_area_mm2 >= CANTILEVER_CHECK_MAX_AREA_MM2 {
                return true;
            }
            if (r.min_z - base_z) <= WALL_DROP_DIRECT_MM {
                return true;
            }

            let mut anchored_verts: Vec<u32> = Vec::new();
            let mut region_verts: Vec<u32> = Vec::with_capacity(r.triangle_ids.len() * 3);
            let mut anchored_edge_len = 0.0_f32;

            for &fi in &r.triangle_ids {
                let tri = mesh.triangles[fi as usize];
                region_verts.extend_from_slice(&tri);
                for (u, v) in [(tri[0], tri[1]), (tri[1], tri[2]), (tri[2], tri[0])] {
                    let key = edge_key(u, v);
                    let start = edges.partition_point(|edge| edge.key < key);
                    let end = edges.partition_point(|edge| edge.key <= key);
                    let pu = mesh.positions[u as usize];
                    let pv = mesh.positions[v as usize];
                    let edge_min_z = pu.z.min(pv.z);

                    let mut anchored = false;
                    for edge in &edges[start..end] {
                        let nb = edge.tri;
                        if nb == fi || is_overhang[nb as usize] {
                            continue;
                        }
                        if normal[nb as usize].z > WALL_MAX_NORMAL_Z {
                            continue;
                        }
                        let nb_tri = mesh.triangles[nb as usize];
                        for &w in &nb_tri {
                            if w == u || w == v {
                                continue;
                            }
                            let wz = mesh.positions[w as usize].z;
                            if wz <= edge_min_z - WALL_DROP_DIRECT_MM {
                                anchored = true;
                                break;
                            }
                            if wz <= edge_min_z - WALL_DROP_STEP1_MM {
                                // Check 2-face vertical wall chain descending from w.
                                'chain: for (ea, eb) in [(u, w), (v, w)] {
                                    let k2 = edge_key(ea, eb);
                                    let s2 = edges.partition_point(|e2| e2.key < k2);
                                    let e2_end = edges.partition_point(|e2| e2.key <= k2);
                                    for e2 in &edges[s2..e2_end] {
                                        let nb2 = e2.tri;
                                        if nb2 == nb || nb2 == fi || is_overhang[nb2 as usize] {
                                            continue;
                                        }
                                        if normal[nb2 as usize].z > WALL_MAX_NORMAL_Z {
                                            continue;
                                        }
                                        let nb2_tri = mesh.triangles[nb2 as usize];
                                        if nb2_tri.iter().any(|&w2| {
                                            w2 != ea
                                                && w2 != eb
                                                && mesh.positions[w2 as usize].z
                                                    <= edge_min_z - WALL_DROP_DIRECT_MM
                                        }) {
                                            anchored = true;
                                            break 'chain;
                                        }
                                    }
                                }
                                if anchored {
                                    break;
                                }
                            }
                        }
                        if anchored {
                            break;
                        }
                    }
                    if anchored {
                        anchored_verts.push(u);
                        anchored_verts.push(v);
                        anchored_edge_len += pu.sub(pv).length();
                    }
                }
            }

            if anchored_verts.is_empty() || anchored_edge_len < MIN_ANCHORED_EDGE_RATIO * major_span {
                return true;
            }

            anchored_verts.sort_unstable();
            anchored_verts.dedup();
            region_verts.sort_unstable();
            region_verts.dedup();

            let mut max_run_sq = 0.0_f32;
            for vi in region_verts {
                let p = mesh.positions[vi as usize];
                let mut min_d2 = f32::INFINITY;
                for &ai in &anchored_verts {
                    let a = mesh.positions[ai as usize];
                    let dx = p.x - a.x;
                    let dy = p.y - a.y;
                    let d2 = dx * dx + dy * dy;
                    if d2 < min_d2 {
                        min_d2 = d2;
                    }
                }
                if min_d2 > max_run_sq {
                    max_run_sq = min_d2;
                }
            }

            let max_run_mm = max_run_sq.sqrt();
            let threshold_mm = if r.angle_deg <= 15.0 {
                0.30
            } else {
                0.30 + ((r.angle_deg - 15.0) / 30.0).clamp(0.0, 1.0) * 0.90
            };
            max_run_mm >= threshold_mm
        })
        .collect()
}

/// Large planar faces just past the self-support angle — the topple levers
/// (see the module docs). Grown per patch: a seed triangle claims its
/// neighbours while their normals stay within [`STEEP_FLAT_NORMAL_TOL_DEG`] of
/// the patch's running area-weighted mean, so the growth follows one flat face
/// and stops at a crease. Patches under [`STEEP_FLAT_MIN_AREA_MM2`] are
/// dropped — the classifier's answer for a steep face that is *not* huge stays
/// "self-supporting".
///
/// Deterministic: seeds ascend by triangle id, neighbours are sorted before
/// the walk, and the queue is FIFO, so the running mean sees a fixed order.
fn classify_steep_flats(
    mesh: &IndexedMesh,
    normal: &[Vec3],
    edges: &[EdgeRef],
    self_support_threshold: f32,
    px_mm: f32,
    base_z: f32,
) -> Vec<OverhangRegion> {
    let tri_count = mesh.triangle_count();
    if tri_count == 0 {
        return Vec::new();
    }
    // Band: θ ∈ [self-support, STEEP_FLAT_MAX_ANGLE_DEG]. normal.z = -cos(θ),
    // so θ ≥ self-support ⟺ nz ≥ threshold, and θ ≤ max ⟺ nz ≤ -cos(max).
    let steep_ceiling = -STEEP_FLAT_MAX_ANGLE_DEG.to_radians().cos();
    let cos_tol = STEEP_FLAT_NORMAL_TOL_DEG.to_radians().cos();
    let cos_smooth_dihedral = STEEP_FLAT_SMOOTH_DIHEDRAL_DEG.to_radians().cos();
    let cos_smooth_mean = STEEP_FLAT_SMOOTH_MAX_MEAN_DEG.to_radians().cos();
    let cos_min_curvature = 1.0_f32.to_radians().cos();
    let cos_belt_dihedral = STEEP_FLAT_BELT_DIHEDRAL_DEG.to_radians().cos();
    let cos_planar_cone = STEEP_FLAT_PLANAR_CONE_DEG.to_radians().cos();

    let mut eligible = vec![false; tri_count];
    let mut tri_areas = vec![0.0_f32; tri_count];
    let mut any_in_band = false;
    for fi in 0..tri_count {
        let nz = normal[fi].z;
        if nz >= self_support_threshold && nz <= steep_ceiling {
            let area = mesh.tri_area(fi as u32);
            if area > 0.0 {
                eligible[fi] = true;
                tri_areas[fi] = area;
                any_in_band = true;
            }
        }
    }
    if !any_in_band {
        return Vec::new();
    }

    // Pre-group smooth in-band triangles across <= 24° dihedral seams into belt
    // components and suppress radially self-canceling curved belts (||M_xy|| /
    // M_scalar < 0.18, such as 360° spheres/domes) while exempting genuinely
    // planar >= 80 mm² 5°-cone facets.
    fn belt_find(parent: &mut [u32], x: u32) -> u32 {
        let mut root = x;
        while parent[root as usize] != root {
            root = parent[root as usize];
        }
        let mut cur = x;
        while parent[cur as usize] != root {
            let next = parent[cur as usize];
            parent[cur as usize] = root;
            cur = next;
        }
        root
    }
    fn belt_union(parent: &mut [u32], a: u32, b: u32) {
        let ra = belt_find(parent, a);
        let rb = belt_find(parent, b);
        if ra != rb {
            let (keep, drop) = if ra < rb { (ra, rb) } else { (rb, ra) };
            parent[drop as usize] = keep;
        }
    }

    let mut belt_parent: Vec<u32> = (0..tri_count as u32).collect();
    let mut band_adj: Vec<Vec<u32>> = vec![Vec::new(); tri_count];
    let mut band_run: Vec<u32> = Vec::with_capacity(4);
    let mut run_start = 0;
    while run_start < edges.len() {
        let key = edges[run_start].key;
        let mut run_end = run_start + 1;
        while run_end < edges.len() && edges[run_end].key == key {
            run_end += 1;
        }
        band_run.clear();
        for edge in &edges[run_start..run_end] {
            if eligible[edge.tri as usize] {
                band_run.push(edge.tri);
            }
        }
        if band_run.len() >= 2 {
            band_run.sort_unstable();
            band_run.dedup();
            for i in 0..band_run.len() {
                for j in (i + 1)..band_run.len() {
                    let ta = band_run[i];
                    let tb = band_run[j];
                    let na = normal[ta as usize];
                    let nb = normal[tb as usize];
                    let dot = na.x * nb.x + na.y * nb.y + na.z * nb.z;
                    if dot >= cos_belt_dihedral {
                        belt_union(&mut belt_parent, ta, tb);
                        band_adj[ta as usize].push(tb);
                        band_adj[tb as usize].push(ta);
                    }
                }
            }
        }
        run_start = run_end;
    }

    let mut belt_by_root: HashMap<u32, Vec<u32>> = HashMap::new();
    for fi in 0..tri_count as u32 {
        if !eligible[fi as usize] {
            continue;
        }
        let root = belt_find(&mut belt_parent, fi);
        belt_by_root.entry(root).or_default().push(fi);
    }
    let mut belt_groups: Vec<(u32, Vec<u32>)> = belt_by_root.into_iter().collect();
    belt_groups.sort_by_key(|(root, _)| *root);

    let mut comp_state = vec![0_u8; tri_count];
    let mut queue: VecDeque<u32> = VecDeque::new();
    let mut sub_members: Vec<u32> = Vec::new();
    let mut ordered_seeds: Vec<(f32, u32)> = Vec::new();

    for (_root, comp) in belt_groups {
        if comp.len() < 2 {
            continue;
        }
        let mut m_xy_x = 0.0_f64;
        let mut m_xy_y = 0.0_f64;
        let mut m_scalar = 0.0_f64;
        for &fi in &comp {
            let area = tri_areas[fi as usize] as f64;
            let [a, b, c] = mesh.tri_positions(fi);
            let zc = ((a.z as f64) + (b.z as f64) + (c.z as f64)) / 3.0;
            let h_t = (zc - (base_z as f64)).max(1.0);
            let n = normal[fi as usize];
            let nx = n.x as f64;
            let ny = n.y as f64;
            let w = area * h_t;
            m_xy_x += w * nx;
            m_xy_y += w * ny;
            m_scalar += w * nx.hypot(ny);
        }
        let rho_vec = m_xy_x.hypot(m_xy_y) / m_scalar.max(1e-6);
        if rho_vec >= STEEP_FLAT_RADIAL_CANCEL_MAX_RHO {
            continue;
        }

        // Radially self-canceling component: exempt >= 80 mm² 5° normal-cone
        // planar facets before suppressing the curved triangles. Seed flat-core
        // triangles (largest 1°-coplanar neighborhood) first so adjacent fillets
        // cannot split a planar face near the 5° cone boundary.
        for &fi in &comp {
            comp_state[fi as usize] = 1;
            let nbs = &mut band_adj[fi as usize];
            nbs.sort_unstable();
            nbs.dedup();
        }
        ordered_seeds.clear();
        for &fi in &comp {
            let n_fi = normal[fi as usize];
            let mut coplanar_area = tri_areas[fi as usize];
            for &nb in &band_adj[fi as usize] {
                if comp_state[nb as usize] == 0 {
                    continue;
                }
                let n_nb = normal[nb as usize];
                let dot = n_fi.x * n_nb.x + n_fi.y * n_nb.y + n_fi.z * n_nb.z;
                if dot >= cos_min_curvature {
                    coplanar_area += tri_areas[nb as usize];
                }
            }
            ordered_seeds.push((coplanar_area, fi));
        }
        ordered_seeds.sort_by(|a, b| b.0.total_cmp(&a.0).then(a.1.cmp(&b.1)));

        for &(_score, seed) in &ordered_seeds {
            if comp_state[seed as usize] != 1 {
                continue;
            }
            comp_state[seed as usize] = 2;
            sub_members.clear();
            sub_members.push(seed);
            queue.clear();
            queue.push_back(seed);
            let seed_n = normal[seed as usize];
            let mut sub_area = tri_areas[seed as usize];
            let mut sub_acc = [0.0_f32; 3];
            accumulate_normal(&mut sub_acc, seed_n, sub_area);

            while let Some(fi) = queue.pop_front() {
                let len = (sub_acc[0] * sub_acc[0]
                    + sub_acc[1] * sub_acc[1]
                    + sub_acc[2] * sub_acc[2])
                    .sqrt();
                let (mx, my, mz) = if len > 1e-9 {
                    (sub_acc[0] / len, sub_acc[1] / len, sub_acc[2] / len)
                } else {
                    (seed_n.x, seed_n.y, seed_n.z)
                };
                let cur_n = normal[fi as usize];
                for &nb in &band_adj[fi as usize] {
                    if comp_state[nb as usize] != 1 {
                        continue;
                    }
                    let n = normal[nb as usize];
                    let dot_cur = cur_n.x * n.x + cur_n.y * n.y + cur_n.z * n.z;
                    let dot_mean = mx * n.x + my * n.y + mz * n.z;
                    let dot_seed = seed_n.x * n.x + seed_n.y * n.y + seed_n.z * n.z;
                    if dot_cur < cos_planar_cone
                        || dot_mean < cos_planar_cone
                        || dot_seed < cos_planar_cone
                    {
                        continue;
                    }
                    comp_state[nb as usize] = 2;
                    sub_members.push(nb);
                    let tri_area = tri_areas[nb as usize];
                    sub_area += tri_area;
                    accumulate_normal(&mut sub_acc, n, tri_area);
                    queue.push_back(nb);
                }
            }

            if sub_area < STEEP_FLAT_PLANAR_EXEMPT_AREA_MM2 {
                for &fi in &sub_members {
                    eligible[fi as usize] = false;
                }
            }
        }
        for &fi in &comp {
            comp_state[fi as usize] = 0;
        }
    }

    let mut claimed = vec![false; tri_count];
    let mut out: Vec<OverhangRegion> = Vec::new();
    let mut neighbors: Vec<u32> = Vec::with_capacity(8);

    for seed in 0..tri_count as u32 {
        if claimed[seed as usize] || !eligible[seed as usize] {
            continue;
        }
        claimed[seed as usize] = true;
        let mut acc = [0f32; 3];
        let mut area = 0f32;
        let mut patch_min_z = f32::INFINITY;
        let mut has_smooth_curvature = false;
        for v in mesh.tri_positions(seed) {
            patch_min_z = patch_min_z.min(v.z);
        }
        let mut members: Vec<u32> = vec![seed];
        queue.clear();
        queue.push_back(seed);
        let seed_area = tri_areas[seed as usize];
        accumulate_normal(&mut acc, normal[seed as usize], seed_area);
        area += seed_area;

        while let Some(fi) = queue.pop_front() {
            // Area-weighted mean so far — the plane the patch is fitting.
            let len = (acc[0] * acc[0] + acc[1] * acc[1] + acc[2] * acc[2]).sqrt();
            let (mx, my, mz) = if len > 1e-9 {
                (acc[0] / len, acc[1] / len, acc[2] / len)
            } else {
                (0.0, 0.0, -1.0)
            };
            let cur_n = normal[fi as usize];

            neighbors.clear();
            let tri = mesh.triangles[fi as usize];
            for key in [
                edge_key(tri[0], tri[1]),
                edge_key(tri[1], tri[2]),
                edge_key(tri[2], tri[0]),
            ] {
                let start = edges.partition_point(|edge| edge.key < key);
                let end = edges.partition_point(|edge| edge.key <= key);
                neighbors.extend(edges[start..end].iter().map(|edge| edge.tri));
            }
            neighbors.sort_unstable();
            neighbors.dedup();

            for &nb in neighbors.iter() {
                if nb == fi || claimed[nb as usize] || !eligible[nb as usize] {
                    continue;
                }
                let n = normal[nb as usize];
                let dot_mean = mx * n.x + my * n.y + mz * n.z;
                let dot_cur = cur_n.x * n.x + cur_n.y * n.y + cur_n.z * n.z;
                let within_planar_tol = dot_mean >= cos_tol;
                let within_smooth_dihedral =
                    dot_cur >= cos_smooth_dihedral && dot_mean >= cos_smooth_mean;
                if !within_planar_tol && !within_smooth_dihedral {
                    continue;
                }
                if dot_cur <= cos_min_curvature && dot_cur >= cos_smooth_dihedral {
                    has_smooth_curvature = true;
                }
                claimed[nb as usize] = true;
                members.push(nb);
                for v in mesh.tri_positions(nb) {
                    patch_min_z = patch_min_z.min(v.z);
                }
                let tri_area = mesh.tri_area(nb);
                area += tri_area;
                accumulate_normal(&mut acc, n, tri_area);
                queue.push_back(nb);
            }
        }

        let min_area_mm2 = if has_smooth_curvature && patch_min_z <= base_z + STEEP_FLAT_LOW_Z_BAND_MM {
            STEEP_FLAT_LOW_Z_MIN_AREA_MM2
        } else {
            STEEP_FLAT_MIN_AREA_MM2
        };
        if area < min_area_mm2 {
            continue;
        }
        // build_region's footprint raster keeps the first triangle per pixel,
        // so a stable triangle order keeps the mask stable too.
        members.sort_unstable();
        out.push(build_region(mesh, normal, members, px_mm, base_z, true));
    }
    out
}

/// One line ranking the regions by the peel-drag moment they carry, largest
/// first — which patches own the toppling job. A steep face is self-supporting
/// for formation, so contact on it only resists toppling; a patch whose share
/// is negligible is decoration, and this is the number that says so. Shares are
/// against the pose total, so they need no calibrated constant.
pub fn region_moment_ranking(regions: &[OverhangRegion], total_mm3: f64, limit: usize) -> String {
    let mut ranked: Vec<(usize, &OverhangRegion)> = regions.iter().enumerate().collect();
    ranked.sort_by(|a, b| {
        b.1.drag_moment_mm3
            .total_cmp(&a.1.drag_moment_mm3)
            .then(a.0.cmp(&b.0))
    });
    let denominator = if total_mm3 > 1e-9 { total_mm3 } else { 0.0 };
    ranked
        .iter()
        .take(limit)
        .map(|(i, r)| {
            let share = if denominator > 0.0 {
                (r.drag_moment_mm3 as f64 / denominator) * 100.0
            } else {
                0.0
            };
            format!(
                "#{i} {} {:.0}° {:.0}mm² z {:.1}-{:.1} M {:.0} ({:.0}%) dir {:.0}°",
                if r.steep_flat { "steep" } else { "overhang" },
                r.angle_deg,
                r.area_mm2,
                r.min_z,
                r.max_z,
                r.drag_moment_mm3,
                share,
                r.drag_dir_deg,
            )
        })
        .collect::<Vec<_>>()
        .join(" · ")
}

fn accumulate_normal(acc: &mut [f32; 3], n: Vec3, area: f32) {
    acc[0] += n.x * area;
    acc[1] += n.y * area;
    acc[2] += n.z * area;
}

/// Base perimeter inset (mm) applied by the native scan before per-band
/// expansion on the JS side, keeping narrow rims valid without collapsing.
pub const SCAN_PERIMETER_BASE_INSET_MM: f32 = 0.10;

fn build_region(
    mesh: &IndexedMesh,
    normal: &[Vec3],
    triangle_ids: Vec<u32>,
    px_mm: f32,
    base_z: f32,
    steep_flat: bool,
) -> OverhangRegion {
    let mut area_mm2 = 0.0f32;
    let mut projected_area_mm2 = 0.0f32;
    let mut angle_weighted = 0.0f32;
    let mut drag_moment_mm3 = 0.0f32;
    let mut min_z = f32::INFINITY;
    let mut max_z = f32::NEG_INFINITY;
    let mut xy_min = [f32::INFINITY; 2];
    let mut xy_max = [f32::NEG_INFINITY; 2];

    let mut normal_acc = [0f32; 3];
    let mut triangle_centroids = Vec::with_capacity(triangle_ids.len());
    for &fi in &triangle_ids {
        let [a, b, c] = mesh.tri_positions(fi);
        triangle_centroids.push([
            (a.x + b.x + c.x) / 3.0,
            (a.y + b.y + c.y) / 3.0,
            (a.z + b.z + c.z) / 3.0,
        ]);
        let area = mesh.tri_area(fi);
        area_mm2 += area;

        let n = normal[fi as usize];
        normal_acc[0] += n.x * area;
        normal_acc[1] += n.y * area;
        normal_acc[2] += n.z * area;

        // XY-projected area of the triangle.
        let cross2d = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
        projected_area_mm2 += cross2d.abs() * 0.5;

        let nz = normal[fi as usize].z.clamp(-1.0, 0.0);
        // Surface angle from horizontal: normal.z = -cos(θ) → θ = acos(-nz).
        let angle = (-nz).acos().to_degrees();
        angle_weighted += area * angle;

        // Drag moment, the same sum `compute_stability_report` totals: the
        // lateral component of a face's peel force (`A·sinθ`) at its height
        // above the part's own base. `sinθ = |n_xy|`.
        let sin_t = (n.x * n.x + n.y * n.y).sqrt();
        let face_z = (a.z + b.z + c.z) / 3.0 - base_z;
        if sin_t > 1e-6 && face_z > 0.0 {
            drag_moment_mm3 += area * sin_t * face_z;
        }

        for v in [a, b, c] {
            min_z = min_z.min(v.z);
            max_z = max_z.max(v.z);
            xy_min[0] = xy_min[0].min(v.x);
            xy_min[1] = xy_min[1].min(v.y);
            xy_max[0] = xy_max[0].max(v.x);
            xy_max[1] = xy_max[1].max(v.y);
        }
    }

    let footprint = build_footprint_mask(mesh, &triangle_ids, xy_min, xy_max, px_mm);
    let perimeter_loops = build_perimeter_loops(mesh, &triangle_ids, SCAN_PERIMETER_BASE_INSET_MM);

    // Area-weighted mean normal, normalized.
    let normal_len = (normal_acc[0] * normal_acc[0]
        + normal_acc[1] * normal_acc[1]
        + normal_acc[2] * normal_acc[2])
        .sqrt();
    let normal = if normal_len > 1e-9 {
        [
            normal_acc[0] / normal_len,
            normal_acc[1] / normal_len,
            normal_acc[2] / normal_len,
        ]
    } else {
        [0.0, 0.0, -1.0]
    };

    OverhangRegion {
        triangle_ids,
        triangle_centroids,
        area_mm2,
        projected_area_mm2,
        angle_deg: if area_mm2 > 1e-9 {
            angle_weighted / area_mm2
        } else {
            0.0
        },
        normal,
        xy_min,
        xy_max,
        min_z,
        max_z,
        footprint,
        drag_moment_mm3,
        drag_dir_deg: if normal[0].abs() > 1e-9 || normal[1].abs() > 1e-9 {
            normal[1].atan2(normal[0]).to_degrees().rem_euclid(360.0)
        } else {
            0.0
        },
        steep_flat,
        perimeter_loops,
        max_cantilever_standoff_mm: None,
        core_backed_fraction: None,
    }
}

/// Universal C1-smooth multi-scale ramp (Directive 3b):
/// 0.000% drift for `x <= x0`, strictly C1 smooth with bounded asymptote.
#[inline]
pub fn s_c1(x: f64, x0: f64, w: f64) -> f64 {
    if !(x > x0) {
        return 0.0;
    }
    let d = x - x0;
    let d2 = d * d;
    d2 / (d2 + w * w)
}

#[inline]
pub fn compute_d_xy(dx: f64, dy: f64) -> f64 {
    let ax = dx.max(0.0);
    let ay = dy.max(0.0);
    ((ax * ax + ay * ay) * 0.5).sqrt()
}

#[inline]
pub fn compute_d_char(dx: f64, dy: f64, dz: f64) -> f64 {
    let ax = dx.max(0.0);
    let ay = dy.max(0.0);
    let az = dz.max(0.0);
    ((ax * ax + ay * ay + az * az) / 3.0).sqrt()
}

#[inline]
pub fn smooth_standoff_px_mm(d_xy: f64, grid_px_mm: f64) -> f64 {
    (0.05 + 0.19 * s_c1(d_xy, 75.0, 165.0)).max(grid_px_mm)
}

#[inline]
pub fn smooth_overhang_px_mm(d_xy: f64) -> f64 {
    0.25 + 0.30 * s_c1(d_xy, 75.0, 140.0)
}

#[inline]
pub fn smooth_scan_px_mm(d_char: f64) -> f64 {
    0.05 + 0.08 * s_c1(d_char, 75.0, 130.0)
}

#[allow(dead_code)]
#[inline]
pub fn smooth_verify_px_mm(d_char: f64) -> f64 {
    0.05 + 0.09 * s_c1(d_char, 75.0, 135.0)
}

/// Populate `max_cantilever_standoff_mm` and `core_backed_fraction` on each
/// non-`steep_flat` overhang region using exact 2D Meijster squared-EDT against
/// the eroded solid core of the backing slice `dz_back = max(2*h, 0.10 mm)` below.
///
/// Uses direct RLE-to-`standoffPxMm` rasterization, per-`l_back` tight XY crops
/// padded by `1.60 mm` split into sparse active `64×64`-px tiles on wide rings,
/// and a single global Rayon `par_iter` over `(region, l_back, tile)` work items.
pub fn compute_overhang_cantilever_standoffs(
    regions: &mut [OverhangRegion],
    masks: &[dragonfruit_islands::model::RleMask],
    grid: &dragonfruit_islands::model::GridRef,
    bbox_min_z: f64,
    layer_height_mm: f64,
) {
    use dragonfruit_islands::model::GridRef;
    use dragonfruit_islands::rle::{
        edt_2d_sq_rle_crop, edt_2d_sq_rle_crop_scaled, rle_encode, EdtPolarity, GridBounds2D,
        MeijsterScratch,
    };
    use std::collections::HashMap;

    if regions.is_empty() || grid.px_mm <= 0.0 || layer_height_mm <= 0.0 {
        return;
    }

    const CROP_PAD_MM: f64 = 1.60;
    const ERODE_RADIUS_MM: f64 = 0.20;
    const MAX_BACKED_STANDOFF_MM: f64 = 1.30;
    const CORE_BACKED_THRESHOLD_MM: f64 = 1.05;
    const UNBACKED_STANDOFF_CAP_MM: f64 = 2.50;
    const TILE_SIZE_PX: i32 = 64;

    let d_xy = compute_d_xy(
        grid.width as f64 * grid.px_mm,
        grid.height as f64 * grid.px_mm,
    );
    let standoff_px_mm = smooth_standoff_px_mm(d_xy, grid.px_mm);
    let dst_w = ((grid.width as f64 * grid.px_mm) / standoff_px_mm)
        .ceil()
        .max(1.0) as i32;
    let dst_h = ((grid.height as f64 * grid.px_mm) / standoff_px_mm)
        .ceil()
        .max(1.0) as i32;
    let dst_grid = GridRef {
        origin_x: grid.origin_x,
        origin_z: grid.origin_z,
        width: dst_w,
        height: dst_h,
        px_mm: standoff_px_mm,
    };

    let dz_back = (2.0 * layer_height_mm).max(0.10);
    let dz_depths = [
        dz_back,
        0.75_f64.max(dz_back),
        1.40_f64.max(dz_back),
    ];
    let erode_radius_px = ((ERODE_RADIUS_MM / standoff_px_mm).round() as u32).max(1);
    let pad_px = (CROP_PAD_MM / standoff_px_mm).ceil() as i32;
    let num_masks = masks.len() as isize;

    struct StandoffTileWork {
        region_idx: usize,
        l_back: usize,
        crop: GridBounds2D,
        queries: Vec<(usize, i32, i32)>,
    }

    // Step 1: Collect per-region pixel_max_d buffers and flattened (region, l_back, tile) work items.
    let mut region_pixel_max_d: Vec<Vec<f64>> = vec![Vec::new(); regions.len()];
    let mut work_items: Vec<StandoffTileWork> = Vec::new();

    for (region_idx, region) in regions.iter().enumerate() {
        if region.steep_flat {
            continue;
        }
        let fp = &region.footprint;
        let fp_w = fp.width as usize;
        let fp_h = fp.height as usize;
        if fp_w == 0
            || fp_h == 0
            || fp.data.len() < fp_w * fp_h
            || fp.surface_z.len() < fp_w * fp_h
        {
            continue;
        }

        let mut pixel_max_d: Vec<f64> = Vec::new();
        let mut depth_queries: Vec<(usize, usize, i32, i32)> = Vec::new();
        let x_lo = region.xy_min[0] as f64;
        let x_hi = region.xy_max[0] as f64;
        let y_lo = region.xy_min[1] as f64;
        let y_hi = region.xy_max[1] as f64;

        for py in 0..fp_h {
            let wy = (fp.origin_y as f64 + (py as f64 + 0.5) * fp.px_mm as f64).clamp(y_lo, y_hi);
            let row = ((-wy - dst_grid.origin_z) / standoff_px_mm).floor() as i32;
            let row_off = py * fp_w;
            for px_idx in 0..fp_w {
                let idx = row_off + px_idx;
                if fp.data[idx] == 0 {
                    continue;
                }
                let p_idx = pixel_max_d.len();
                let wz = fp.surface_z[idx] as f64;
                let wx =
                    (fp.origin_x as f64 + (px_idx as f64 + 0.5) * fp.px_mm as f64).clamp(x_lo, x_hi);
                let col = ((wx - dst_grid.origin_x) / standoff_px_mm).floor() as i32;

                let mut out_of_bounds = false;
                let mut layers = [0usize; 3];
                for (k, &dz_k) in dz_depths.iter().enumerate() {
                    let l_k = ((wz - dz_k - bbox_min_z) / layer_height_mm).floor() as isize;
                    if l_k < 0 || l_k >= num_masks {
                        out_of_bounds = true;
                        break;
                    }
                    layers[k] = l_k as usize;
                }
                if out_of_bounds {
                    pixel_max_d.push(UNBACKED_STANDOFF_CAP_MM);
                } else {
                    pixel_max_d.push(0.0);
                    for &l_k in &layers {
                        depth_queries.push((l_k, p_idx, col, row));
                    }
                }
            }
        }

        if pixel_max_d.is_empty() {
            continue;
        }
        region_pixel_max_d[region_idx] = pixel_max_d;

        depth_queries.sort_unstable_by_key(|&(l, _, _, _)| l);

        let mut start = 0usize;
        while start < depth_queries.len() {
            let l_back = depth_queries[start].0;
            let mut end = start + 1;
            while end < depth_queries.len() && depth_queries[end].0 == l_back {
                end += 1;
            }
            let slice = &depth_queries[start..end];

            let mut min_c = i32::MAX;
            let mut max_c = i32::MIN;
            let mut min_r = i32::MAX;
            let mut max_r = i32::MIN;
            for &(_, _, col, row) in slice {
                if col < min_c {
                    min_c = col;
                }
                if col > max_c {
                    max_c = col;
                }
                if row < min_r {
                    min_r = row;
                }
                if row > max_r {
                    max_r = row;
                }
            }

            let bbox_w = (max_c - min_c + 1 + 2 * pad_px).max(1) as usize;
            let bbox_h = (max_r - min_r + 1 + 2 * pad_px).max(1) as usize;
            let bbox_area = bbox_w.saturating_mul(bbox_h);

            // Split sparse/hollow wide rings into 64×64-px tiles so empty interior void is skipped.
            if bbox_area > 8 * slice.len() && bbox_area > 128 * 128 {
                let mut tiles: HashMap<(i32, i32), Vec<(usize, i32, i32)>> = HashMap::new();
                for &(_, p_idx, col, row) in slice {
                    let tx = col.div_euclid(TILE_SIZE_PX);
                    let ty = row.div_euclid(TILE_SIZE_PX);
                    tiles.entry((tx, ty)).or_default().push((p_idx, col, row));
                }
                for (_, tile_queries) in tiles {
                    let mut t_min_c = i32::MAX;
                    let mut t_max_c = i32::MIN;
                    let mut t_min_r = i32::MAX;
                    let mut t_max_r = i32::MIN;
                    for &(_, col, row) in &tile_queries {
                        if col < t_min_c {
                            t_min_c = col;
                        }
                        if col > t_max_c {
                            t_max_c = col;
                        }
                        if row < t_min_r {
                            t_min_r = row;
                        }
                        if row > t_max_r {
                            t_max_r = row;
                        }
                    }
                    let crop = GridBounds2D {
                        min_x: t_min_c - pad_px,
                        min_y: t_min_r - pad_px,
                        width: (t_max_c - t_min_c + 1 + 2 * pad_px).max(1) as usize,
                        height: (t_max_r - t_min_r + 1 + 2 * pad_px).max(1) as usize,
                    };
                    work_items.push(StandoffTileWork {
                        region_idx,
                        l_back,
                        crop,
                        queries: tile_queries,
                    });
                }
            } else {
                let crop = GridBounds2D {
                    min_x: min_c - pad_px,
                    min_y: min_r - pad_px,
                    width: bbox_w,
                    height: bbox_h,
                };
                let queries = slice
                    .iter()
                    .map(|&(_, p_idx, col, row)| (p_idx, col, row))
                    .collect();
                work_items.push(StandoffTileWork {
                    region_idx,
                    l_back,
                    crop,
                    queries,
                });
            }

            start = end;
        }
    }

    // Step 2: Evaluate all (region, l_back, tile) items across one global Rayon pool.
    let tile_results: Vec<(usize, Vec<(usize, f64)>)> = work_items
        .par_iter()
        .map_init(MeijsterScratch::default, |scratch, work| {
            let dt_sq = edt_2d_sq_rle_crop_scaled(
                &masks[work.l_back],
                grid,
                &dst_grid,
                work.crop,
                EdtPolarity::ToErodedCore { erode_radius_px },
                scratch,
            );
            let mut updates = Vec::with_capacity(work.queries.len());
            for &(p_idx, col, row) in &work.queries {
                let cx = col - work.crop.min_x;
                let cy = row - work.crop.min_y;
                let d_mm = if cx < 0
                    || cy < 0
                    || (cx as usize) >= work.crop.width
                    || (cy as usize) >= work.crop.height
                {
                    UNBACKED_STANDOFF_CAP_MM
                } else {
                    let d2 = dt_sq[(cy as usize) * work.crop.width + (cx as usize)];
                    if d2 == u32::MAX {
                        UNBACKED_STANDOFF_CAP_MM
                    } else {
                        let standoff = ((d2 as f64).sqrt() * standoff_px_mm - ERODE_RADIUS_MM).max(0.0);
                        if standoff > MAX_BACKED_STANDOFF_MM {
                            UNBACKED_STANDOFF_CAP_MM
                        } else {
                            standoff
                        }
                    }
                };
                updates.push((p_idx, d_mm));
            }
            (work.region_idx, updates)
        })
        .collect();

    for (region_idx, updates) in tile_results {
        let pixel_max_d = &mut region_pixel_max_d[region_idx];
        for (p_idx, d_mm) in updates {
            if d_mm > pixel_max_d[p_idx] {
                pixel_max_d[p_idx] = d_mm;
            }
        }
    }

    // Step 3: Reduce per-region p99 standoff + 2D footprint inscribed-radius floor in parallel.
    regions
        .par_iter_mut()
        .zip(region_pixel_max_d.par_iter_mut())
        .for_each_init(MeijsterScratch::default, |scratch, (region, pixel_max_d)| {
            let total_px = pixel_max_d.len();
            if total_px == 0 {
                return;
            }
            let fp = &region.footprint;
            let fp_w = fp.width as usize;
            let fp_h = fp.height as usize;

            let backed_px = pixel_max_d
                .iter()
                .filter(|&&d| d <= CORE_BACKED_THRESHOLD_MM)
                .count();
            let max_d = pixel_max_d.iter().copied().fold(0.0_f64, f64::max);

            let mut effective_standoff = if pixel_max_d.len() >= 8 {
                pixel_max_d.sort_unstable_by(|a, b| a.total_cmp(b));
                let idx = ((pixel_max_d.len() - 1) * 99) / 100;
                pixel_max_d[idx]
            } else {
                max_d
            };

            // Floor effective standoff by the 2D overhang footprint's maximum inscribed radius
            // so wide domes/ramps cannot be misclassified as narrow wall-backed ledges.
            let fp_rle = rle_encode(&fp.data[..fp_w * fp_h], fp_w as i32, fp_h as i32);
            let fp_crop = GridBounds2D {
                min_x: 0,
                min_y: 0,
                width: fp_w,
                height: fp_h,
            };
            let fp_dt_sq = edt_2d_sq_rle_crop(&fp_rle, fp_crop, EdtPolarity::ToExteriorVoid, scratch);
            let max_fp_dt_sq = fp_dt_sq
                .iter()
                .copied()
                .filter(|&d2| d2 != u32::MAX)
                .max()
                .unwrap_or(0);
            let r_inscribed_2d = if max_fp_dt_sq > 0 {
                ((max_fp_dt_sq as f64).sqrt() - 0.5).max(0.0) * (fp.px_mm as f64)
            } else {
                0.0
            };
            effective_standoff = effective_standoff.max(r_inscribed_2d.min(UNBACKED_STANDOFF_CAP_MM));

            region.max_cantilever_standoff_mm = Some(effective_standoff as f32);
            region.core_backed_fraction = Some((backed_px as f64 / total_px as f64) as f32);
        });
}

/// Rasterize the region's XY-projected triangles into a containment mask.
/// The mask is expanded by half a pixel on each side so edge pixels sample
/// the region interior rather than falling just outside it.
fn build_footprint_mask(
    mesh: &IndexedMesh,
    triangle_ids: &[u32],
    xy_min: [f32; 2],
    xy_max: [f32; 2],
    px_mm: f32,
) -> FootprintMask {
    let px = px_mm.max(1e-4);
    let width = (((xy_max[0] - xy_min[0]) / px).ceil() as u32).max(1);
    let height = (((xy_max[1] - xy_min[1]) / px).ceil() as u32).max(1);

    let mut data = vec![0u8; (width * height) as usize];
    let mut surface_z = vec![0f32; (width * height) as usize];
    // Pixel centers, expanded by half a pixel outward from the bbox.
    let origin_x = xy_min[0] - px * 0.5;
    let origin_y = xy_min[1] - px * 0.5;

    // Rasterize PER TRIANGLE: each triangle fills the pixels inside its own
    // XY bbox. The naive loop tested every region triangle against every
    // pixel — O(W*H*N) — which dominated the scan on large flat undersides
    // (a 364 mm² face at 0.25 mm px ≈ 5.8k pixels × 10–50k triangles).
    // Per-triangle work is O(sum of triangle bboxes) ≈ O(W*H) for a tiled
    // region. First triangle in list order wins, as before — deterministic.
    for &fi in triangle_ids {
        let [a, b, c] = mesh.tri_positions(fi);
        let tmin_x = a.x.min(b.x).min(c.x);
        let tmax_x = a.x.max(b.x).max(c.x);
        let tmin_y = a.y.min(b.y).min(c.y);
        let tmax_y = a.y.max(b.y).max(c.y);

        let px0 = (((tmin_x - origin_x) / px).floor() as i64).max(0) as u32;
        let px1 = (((tmax_x - origin_x) / px).floor() as i64).min(width as i64 - 1) as u32;
        let py0 = (((tmin_y - origin_y) / px).floor() as i64).max(0) as u32;
        let py1 = (((tmax_y - origin_y) / px).floor() as i64).min(height as i64 - 1) as u32;

        for py in py0..=py1 {
            let y = origin_y + (py as f32 + 0.5) * px;
            for px_idx in px0..=px1 {
                let idx = (py * width + px_idx) as usize;
                if data[idx] == 1 {
                    continue;
                }
                let x = origin_x + (px_idx as f32 + 0.5) * px;
                if point_in_triangle_2d(x, y, (a.x, a.y), (b.x, b.y), (c.x, c.y)) {
                    data[idx] = 1;
                    surface_z[idx] = barycentric_z(x, y, a, b, c);
                }
            }
        }
    }

    FootprintMask {
        width,
        height,
        origin_x,
        origin_y,
        px_mm: px,
        data,
        surface_z,
    }
}

/// Extract triangle-accurate perimeter loops for a region and inset them by
/// `inset_mm` so a support contact disc sits fully on the surface.
/// Boundary edges are those with exactly one incident region triangle;
/// loops are traced via vertex adjacency and offset per-vertex toward the
/// interior (edge-mid → opposite vertex, averaged at vertices).
fn build_perimeter_loops(
    mesh: &IndexedMesh,
    triangle_ids: &[u32],
    inset_mm: f32,
) -> Vec<Vec<[f32; 3]>> {
    use std::collections::{HashMap, HashSet};
    if triangle_ids.len() < 1 {
        return Vec::new();
    }
    // Edge → (tri_id, opposite_vertex)
    let mut edge_map: HashMap<(u32, u32), Vec<(u32, u32)>> = HashMap::new();
    for &tid in triangle_ids {
        let tri = mesh.triangles[tid as usize];
        let (v0, v1, v2) = (tri[0], tri[1], tri[2]);
        for (a, b, c) in [(v0, v1, v2), (v1, v2, v0), (v2, v0, v1)] {
            let key = if a < b { (a, b) } else { (b, a) };
            edge_map.entry(key).or_default().push((tid, c));
        }
    }
    // Boundary edges: exactly one region triangle
    let mut boundary: Vec<(u32, u32, u32, u32)> = Vec::new(); // a,b,opp,tri
    let mut edge_opp: HashMap<(u32, u32), (u32, u32)> = HashMap::new(); // key -> (tri,opp)
    let mut adj: HashMap<u32, Vec<u32>> = HashMap::new();
    for (key, vec) in edge_map {
        if vec.len() == 1 {
            let (tri, opp) = vec[0];
            let (a, b) = key;
            boundary.push((a, b, opp, tri));
            adj.entry(a).or_default().push(b);
            adj.entry(b).or_default().push(a);
            edge_opp.insert(key, (tri, opp));
        }
    }
    if boundary.is_empty() {
        return Vec::new();
    }
    // Canonical deterministic ordering for boundary edges and adjacency lists
    // so loop extraction never depends on HashMap randomization.
    let cmp_vid = |va: u32, vb: u32| -> std::cmp::Ordering {
        let pa = mesh.positions[va as usize];
        let pb = mesh.positions[vb as usize];
        pa.y.total_cmp(&pb.y)
            .then_with(|| pa.x.total_cmp(&pb.x))
            .then_with(|| pa.z.total_cmp(&pb.z))
            .then_with(|| va.cmp(&vb))
    };
    boundary.sort_unstable_by(|&(a1, b1, _, _), &(a2, b2, _, _)| {
        let (lo1, hi1) = if cmp_vid(a1, b1).is_le() { (a1, b1) } else { (b1, a1) };
        let (lo2, hi2) = if cmp_vid(a2, b2).is_le() { (a2, b2) } else { (b2, a2) };
        cmp_vid(lo1, lo2).then_with(|| cmp_vid(hi1, hi2))
    });
    for nbs in adj.values_mut() {
        nbs.sort_unstable_by(|&va, &vb| cmp_vid(va, vb));
    }
    // Trace loops via adjacency
    let mut visited: HashSet<(u32, u32)> = HashSet::new();
    let mut loops: Vec<Vec<u32>> = Vec::new();
    for &(a_raw, b_raw, _, _) in &boundary {
        let (a, b) = if cmp_vid(a_raw, b_raw).is_le() {
            (a_raw, b_raw)
        } else {
            (b_raw, a_raw)
        };
        let key = if a < b { (a, b) } else { (b, a) };
        if visited.contains(&key) {
            continue;
        }
        let mut loop_vs: Vec<u32> = vec![a, b];
        visited.insert(key);
        let mut prev = a;
        let mut cur = b;
        loop {
            if cur == a {
                break;
            }
            let neighbors = match adj.get(&cur) {
                Some(n) => n,
                None => break,
            };
            let mut next_opt: Option<u32> = None;
            for &nb in neighbors {
                if nb == prev {
                    continue;
                }
                let k = if cur < nb { (cur, nb) } else { (nb, cur) };
                if !visited.contains(&k) {
                    next_opt = Some(nb);
                    break;
                }
            }
            if next_opt.is_none() {
                for &nb in neighbors {
                    let k = if cur < nb { (cur, nb) } else { (nb, cur) };
                    if !visited.contains(&k) {
                        next_opt = Some(nb);
                        break;
                    }
                }
            }
            if let Some(next) = next_opt {
                let k = if cur < next { (cur, next) } else { (next, cur) };
                visited.insert(k);
                loop_vs.push(next);
                prev = cur;
                cur = next;
                if cur == a {
                    break;
                }
                if loop_vs.len() > boundary.len() + 2 {
                    break;
                }
            } else {
                break;
            }
        }
        if loop_vs.len() > 1 && loop_vs[0] == *loop_vs.last().unwrap() {
            loop_vs.pop();
        }
        if loop_vs.len() >= 3 {
            loops.push(loop_vs);
        }
    }
    if loops.is_empty() {
        return Vec::new();
    }
    // Compute inset loops: per-vertex average of incident edge interior dirs
    let mut out: Vec<Vec<[f32; 3]>> = Vec::new();
    for vs in loops {
        let n = vs.len();
        // Per-edge interior normal (XY), perpendicular to edge a->b pointing toward opposite vertex
        let mut edge_dirs: Vec<(f32, f32)> = Vec::with_capacity(n);
        for i in 0..n {
            let a = vs[i];
            let b = vs[(i + 1) % n];
            let key = if a < b { (a, b) } else { (b, a) };
            if let Some((_, opp)) = edge_opp.get(&key) {
                let pa = mesh.positions[a as usize];
                let pb = mesh.positions[b as usize];
                let pc = mesh.positions[*opp as usize];
                let ex = pb.x - pa.x;
                let ey = pb.y - pa.y;
                let elen = (ex * ex + ey * ey).sqrt();
                if elen > 1e-6 {
                    let mut nx = -ey / elen;
                    let mut ny = ex / elen;
                    let to_opp_x = pc.x - pa.x;
                    let to_opp_y = pc.y - pa.y;
                    let dot = nx * to_opp_x + ny * to_opp_y;
                    if dot.abs() <= 1e-6 {
                        edge_dirs.push((0.0, 0.0));
                    } else {
                        if dot < 0.0 {
                            nx = -nx;
                            ny = -ny;
                        }
                        edge_dirs.push((nx, ny));
                    }
                } else {
                    edge_dirs.push((0.0, 0.0));
                }
            } else {
                edge_dirs.push((0.0, 0.0));
            }
        }
        let mut inset_loop: Vec<[f32; 3]> = Vec::with_capacity(n);
        for i in 0..n {
            let vid = vs[i];
            let p = mesh.positions[vid as usize];
            let dir_prev = edge_dirs[(i + n - 1) % n];
            let dir_next = edge_dirs[i];
            let avg_x = dir_prev.0 + dir_next.0;
            let avg_y = dir_prev.1 + dir_next.1;
            let len = (avg_x * avg_x + avg_y * avg_y).sqrt();
            let (off_x, off_y) = if len > 1e-6 {
                (avg_x / len * inset_mm, avg_y / len * inset_mm)
            } else if dir_next.0 != 0.0 || dir_next.1 != 0.0 {
                (dir_next.0 * inset_mm, dir_next.1 * inset_mm)
            } else if dir_prev.0 != 0.0 || dir_prev.1 != 0.0 {
                (dir_prev.0 * inset_mm, dir_prev.1 * inset_mm)
            } else {
                (0.0, 0.0)
            };
            let new_x = p.x + off_x;
            let new_y = p.y + off_y;
            // Project Z onto the incident triangle plane so the inset point
            // stays on the surface (overhangs are shallow, but 45° still shifts Z).
            let new_z = if inset_mm.abs() > 1e-6 {
                // Use the next edge's triangle plane (a,b,opp) for this vertex.
                let a = vs[i];
                let b = vs[(i + 1) % n];
                let key = if a < b { (a, b) } else { (b, a) };
                if let Some((tri, _opp)) = edge_opp.get(&key) {
                    let tri_verts = mesh.triangles[*tri as usize];
                    let v_a = mesh.positions[tri_verts[0] as usize];
                    let v_b = mesh.positions[tri_verts[1] as usize];
                    let v_c = mesh.positions[tri_verts[2] as usize];
                    let n = (v_b.sub(v_a)).cross(v_c.sub(v_a));
                    if n.z.abs() > 1e-6 {
                        v_a.z - (n.x * (new_x - v_a.x) + n.y * (new_y - v_a.y)) / n.z
                    } else {
                        p.z
                    }
                } else {
                    p.z
                }
            } else {
                p.z
            };
            inset_loop.push([new_x, new_y, new_z]);
        }
        // Validate: inset loop must still have area, preserve orientation, and not collapse.
        // For narrow features the inset can invert; fall back to raw.
        let mut use_raw = false;
        if inset_mm > 1e-6 {
            let mut raw_area2: f64 = 0.0;
            let mut area2: f64 = 0.0;
            for i in 0..n {
                let ra = mesh.positions[vs[i] as usize];
                let rb = mesh.positions[vs[(i + 1) % n] as usize];
                raw_area2 += (ra.x as f64) * (rb.y as f64) - (rb.x as f64) * (ra.y as f64);
                let a = inset_loop[i];
                let b = inset_loop[(i + 1) % n];
                area2 += (a[0] as f64) * (b[1] as f64) - (b[0] as f64) * (a[1] as f64);
            }
            if area2.abs() < 1e-6 || (raw_area2 > 0.0 && area2 <= 0.0) || (raw_area2 < 0.0 && area2 >= 0.0) {
                use_raw = true;
            } else {
                // Check that inset points remain inside original ring (for outer).
                // Simple heuristic: inset should not push vertices more than 2× inset
                // away from original — catches inversion on tight concavities.
                let mut max_dist2: f32 = 0.0;
                for i in 0..n {
                    let dx = inset_loop[i][0] - mesh.positions[vs[i] as usize].x;
                    let dy = inset_loop[i][1] - mesh.positions[vs[i] as usize].y;
                    max_dist2 = max_dist2.max(dx * dx + dy * dy);
                }
                if max_dist2 > (inset_mm * 3.0) * (inset_mm * 3.0) {
                    use_raw = true;
                }
            }
        }
        if use_raw {
            let raw: Vec<[f32; 3]> = vs
                .iter()
                .map(|id| {
                    let p = mesh.positions[*id as usize];
                    [p.x, p.y, p.z]
                })
                .collect();
            out.push(raw);
        } else {
            out.push(inset_loop);
        }
    }
    // Canonicalize winding (outer CCW, hole CW) and start vertex (minimum (y, x) via total_cmp).
    let signed_area2 = |ring: &[[f32; 3]]| -> f64 {
        let m = ring.len();
        let mut s = 0.0_f64;
        for i in 0..m {
            let a = ring[i];
            let b = ring[(i + 1) % m];
            s += (a[0] as f64) * (b[1] as f64) - (b[0] as f64) * (a[1] as f64);
        }
        s
    };
    let point_in_ring_xy = |px: f64, py: f64, ring: &[[f32; 3]]| -> bool {
        let m = ring.len();
        let mut inside = false;
        let mut j = m - 1;
        for i in 0..m {
            let xi = ring[i][0] as f64;
            let yi = ring[i][1] as f64;
            let xj = ring[j][0] as f64;
            let yj = ring[j][1] as f64;
            if ((yi > py) != (yj > py))
                && (px < (xj - xi) * (py - yi) / ((yj - yi) + 1e-30) + xi)
            {
                inside = !inside;
            }
            j = i;
        }
        inside
    };
    let areas: Vec<f64> = out.iter().map(|r| signed_area2(r)).collect();
    let mut is_hole = vec![false; out.len()];
    for i in 0..out.len() {
        if out[i].is_empty() {
            continue;
        }
        let px = out[i][0][0] as f64;
        let py = out[i][0][1] as f64;
        let abs_i = areas[i].abs();
        let mut depth = 0usize;
        for j in 0..out.len() {
            if i == j || areas[j].abs() <= abs_i {
                continue;
            }
            if point_in_ring_xy(px, py, &out[j]) {
                depth += 1;
            }
        }
        is_hole[i] = depth % 2 == 1;
    }
    for (i, ring) in out.iter_mut().enumerate() {
        let want_ccw = !is_hole[i];
        let a2 = areas[i];
        if (want_ccw && a2 < 0.0) || (!want_ccw && a2 > 0.0) {
            ring.reverse();
        }
        if let Some((min_idx, _)) = ring.iter().enumerate().min_by(|(_, a), (_, b)| {
            a[1].total_cmp(&b[1])
                .then_with(|| a[0].total_cmp(&b[0]))
                .then_with(|| a[2].total_cmp(&b[2]))
        }) {
            ring.rotate_left(min_idx);
        }
    }
    out.sort_by(|a, b| {
        signed_area2(b)
            .abs()
            .total_cmp(&signed_area2(a).abs())
            .then_with(|| {
                let pa = a.first().copied().unwrap_or([0.0; 3]);
                let pb = b.first().copied().unwrap_or([0.0; 3]);
                pa[1].total_cmp(&pb[1])
                    .then_with(|| pa[0].total_cmp(&pb[0]))
                    .then_with(|| pa[2].total_cmp(&pb[2]))
            })
    });
    out
}

/// Surface Z of a triangle at a projected XY via barycentric interpolation.
fn barycentric_z(px: f32, py: f32, a: Vec3, b: Vec3, c: Vec3) -> f32 {
    let denom = (b.y - c.y) * (a.x - c.x) + (c.x - b.x) * (a.y - c.y);
    if denom.abs() < 1e-9 {
        return (a.z + b.z + c.z) / 3.0;
    }
    let w_a = ((b.y - c.y) * (px - c.x) + (c.x - b.x) * (py - c.y)) / denom;
    let w_b = ((c.y - a.y) * (px - c.x) + (a.x - c.x) * (py - c.y)) / denom;
    let w_c = 1.0 - w_a - w_b;
    w_a * a.z + w_b * b.z + w_c * c.z
}

/// Point-in-triangle test (2D, half-plane method).
fn point_in_triangle_2d(px: f32, py: f32, a: (f32, f32), b: (f32, f32), c: (f32, f32)) -> bool {
    let sign = |x1: f32, y1: f32, x2: f32, y2: f32, x3: f32, y3: f32| {
        (x1 - x3) * (y2 - y3) - (x2 - x3) * (y1 - y3)
    };
    let d1 = sign(px, py, a.0, a.1, b.0, b.1);
    let d2 = sign(px, py, b.0, b.1, c.0, c.1);
    let d3 = sign(px, py, c.0, c.1, a.0, a.1);
    let has_neg = d1 < 0.0 || d2 < 0.0 || d3 < 0.0;
    let has_pos = d1 > 0.0 || d2 > 0.0 || d3 > 0.0;
    !(has_neg && has_pos)
}

// ---------------------------------------------------------------------------
// Topple analysis — logged, not yet consumed
// ---------------------------------------------------------------------------

/// Resin weight density (N/mm³) — 1.1 g/cm³ under gravity. Used to put the
/// gravity term in the same units as the peel pressure, so the two can be read
/// against each other.
const RESIN_WEIGHT_DENSITY_N_PER_MM3: f64 = 1.079e-5;
/// XY cell (mm) the shadow is quantized to before hulling. The hull's extremes
/// survive decimation; only the cost does not.
const SHADOW_CELL_MM: f32 = 0.5;
/// Plate-contact band (mm) the bearing hull is measured over. Matches the TS
/// stabilization pass's `BEARING_BAND_MM`, so both describe the same locus.
const STABILITY_BEARING_BAND_MM: f32 = 2.0;
/// Largest-moment faces the report names.
const STABILITY_MAX_DRIVERS: usize = 3;

/// Model-level topple analysis: the shape terms the fixed angle and area
/// thresholds cannot see.
///
/// A part fails by rotating about its bearing edge, so the quantity is a
/// MOMENT, not an area. Driving moment about a bearing-hull edge `e` whose
/// outward XY normal is `u`:
///
/// ```text
/// M_e = Σ_faces  A · sinθ · z · max(0, u · n̂_xy)      [mm³]
/// ```
///
/// with `A` the 3D face area, `θ` its angle from horizontal, `z` its centroid
/// height above the plate, `n̂_xy` the horizontal part of its normal. The
/// restoring moment is gravity, `ρ g V d_e`, where `d_e` is how far the volume
/// centroid sits inside edge `e`.
///
/// Both sides carry one unknown constant — the peel/suction pressure `p` and
/// the resin's weight density `ρ g` — so the ratio collapses to a single
/// LENGTH:
///
/// ```text
/// S_e = margin / L*     margin = V · d_e / M_e  [mm]     L* = p / (ρ g)  [mm]
/// ```
///
/// The pose topples iff `L* > margin`, so the report's job is to print
/// `margin` for real models: the distribution of that number over real prints
/// is what calibrates `L*`, and `L*` is the only constant a shape-aware
/// replacement for [`STEEP_FLAT_MIN_AREA_MM2`] and the TS stabilization gate
/// needs. See `docs/dev/auto-supports.md`.
///
/// Nothing consumes this yet. `margin` is infinite when no down-facing face
/// leans (`M_e = 0` — a part with no lateral drag cannot be rotated by it),
/// and `0` in the two cases where a static margin does not exist at all: a
/// bearing locus with no polygon (a point or edge contact), or a mesh that
/// encloses no volume (an open shell has no mass to restore anything).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StabilityReport {
    /// Plate-contact band the bearing hull was measured over (mm).
    pub bearing_band_mm: f32,
    /// True when the bearing patch is the model's XY shadow rather than its own
    /// contact band, i.e. the print has a raft under it.
    pub bearing_is_raft: bool,
    /// Absolute model volume (mm³) via the divergence theorem.
    pub volume_mm3: f64,
    /// Raw signed volume (mm³). Near zero means an open shell — the volume and
    /// centroid are then meaningless and `margin` collapses to 0.
    pub signed_volume_mm3: f64,
    /// Volume centroid in world space (mm); the bounding-box center when the
    /// mesh has no enclosed volume. Note this is WORLD z, not height above the
    /// plate — a rotated part's centroid z is not comparable to `height_mm/2`
    /// without `plate_z_mm`, which is exactly how one real reading got
    /// misdiagnosed as a mesh defect.
    pub centroid_mm: [f32; 3],
    /// World Z of the part's lowest point (mm) — the plane the bearing locus is
    /// measured from. Not necessarily the build plate: a part can be lifted
    /// above it, and then nothing touches the plate at all.
    pub plate_z_mm: f32,
    /// Part height above the bearing plane (mm).
    pub height_mm: f32,
    /// How many times taller the part is than thick: `height / (volume /
    /// bearing area)`. Past ~4 it is a wall, and a wall sways under the peel's
    /// lateral load while it prints, which is a different failure from
    /// toppling: anchoring it needs contacts up its height, not a low band.
    pub slenderness: f32,
    /// XY area of the bearing hull (mm²).
    pub bearing_area_mm2: f32,
    /// Bearing hull edge count; 0 = no bearing polygon (point/edge/sliver).
    pub bearing_edges: usize,
    /// Worst hull edge: outward normal angle in XY (deg, 0 = +X, 90 = +Y,
    /// wrapped to [0, 360)).
    pub worst_edge_dir_deg: f32,
    /// Worst hull edge, world XY (mm): a point on the edge line. Paired with
    /// `worst_edge_normal` it defines the line the drag/topple moments are
    /// measured about — a consumer adding the solved Stefan peel moment (the TS
    /// topple risk) needs the line, not just the direction.
    pub worst_edge_point_mm: [f32; 2],
    /// Worst hull edge outward unit normal in XY.
    pub worst_edge_normal: [f32; 2],
    /// Worst hull edge: how far the centroid sits inside it (mm). Negative
    /// means the centroid is already outside the bearing polygon.
    pub centroid_depth_mm: f32,
    /// Worst hull edge: how far the bearing patch's own centroid sits inside
    /// it (mm). Always positive — a hull centroid is inside its hull by
    /// construction. This is the lever the plate adhesion works on.
    pub contact_depth_mm: f32,
    /// Drag moment summed over every down-facing face, unprojected — how much
    /// lateral drag the pose carries in total (mm³).
    pub drag_moment_mm3: f64,
    /// That moment projected onto the worst bearing edge — the divisor the
    /// margin was computed from (mm³). Zero when there is no bearing polygon.
    pub worst_edge_drag_mm3: f64,
    /// Share of that sum from faces at or above the self-support angle — what
    /// the steep-flat classifier can see today.
    pub steep_band_share: f32,
    /// Moment-weighted drag height (mm) **above the part's own base** — the
    /// lever arm of the total moment, `Σ A·sinθ·z² / Σ A·sinθ·z`. Biased above
    /// the faces' arithmetic mean height because the drag on a face grows with
    /// its height.
    pub drag_height_mm: f32,
    /// `V · d_e / M_e` (mm) — the gravity term's geometry. **This is not a
    /// restoring margin.** A bottom-up printer hangs the part from the plate,
    /// so in the model frame gravity points +z, away from the plate: it PEELS,
    /// and it adds to the drag rather than opposing it. See `gravity_peel_mpa`.
    pub margin_mm: f32,
    /// The gravity term as a pressure (MPa): `ρg·V·d_e / M_e`, about the worst
    /// edge. In a bottom-up machine the part hangs from the plate, so gravity
    /// pulls it off rather than holding it on: this belongs on the driving side
    /// and is directly comparable to `p` (10–50 kPa at the film). Sign is
    /// meaningful — positive drives the peel about that edge, negative opposes
    /// it (the centroid sitting outside the edge, so the pull holds that side
    /// down). Magnitude is what matters: ~4e-5 MPa on a 97 cm³ part, three
    /// orders below a real peel, which is why the static "is the centroid over
    /// the base" test is the wrong trigger for anti-topple coverage.
    pub gravity_peel_mpa: f64,
    /// `A_contact · d̄_e / M_e` (dimensionless): the bearing patch's first
    /// moment about the worst edge over the drag moment. The pose lifts off the
    /// plate iff `p/σ > adhesion_ratio`, where `σ` is the plate adhesion — a
    /// dimensionless constant of order 0.005–0.05, unlike the metres-long `L*`.
    /// This is the comparison that means something in a bottom-up machine:
    /// gravity is 2–3 orders of magnitude too weak to be the restoring force.
    pub adhesion_ratio: f64,
    /// Heights of the largest-moment faces (mm, ascending, deduped within
    /// 1 mm) — which patch drives the moment.
    pub driver_heights_mm: Vec<f32>,
    /// Down-facing faces with a lateral normal component.
    pub drag_faces: usize,
    /// Zero-area triangles in the mesh. They are excluded from the plate plane
    /// and the bearing locus, and a nonzero count means the file is defective.
    pub degenerate_faces: usize,
}

impl StabilityReport {
    /// One greppable line. Every field the calibration reads appears here.
    pub fn to_log_line(&self) -> String {
        // The centroid is world-absolute, so it is paired with its height above
        // the part's own lowest point — the number `height_mm / 2` is
        // comparable to, and the one whose absence made a tilted cube look like
        // a defective mesh.
        let centroid = format!(
            "({:.1}, {:.1}, {:.1}) [{:.1} above the part's base]",
            self.centroid_mm[0],
            self.centroid_mm[1],
            self.centroid_mm[2],
            self.centroid_mm[2] - self.plate_z_mm,
        );
        // Only when it says something the absolute volume does not: an inverted
        // winding (negative) or an open shell (no enclosed volume at all, in
        // which case the centroid is the bounding-box center).
        let volume = if self.signed_volume_mm3 < 0.0 || self.volume_mm3 < 1e-6 {
            format!(
                "{:.1}mm³ (signed {:.1} — inverted or open shell)",
                self.volume_mm3, self.signed_volume_mm3
            )
        } else {
            format!("{:.1}mm³", self.volume_mm3)
        };
        // A defective mesh explains numbers that would otherwise look wrong.
        let defects = if self.degenerate_faces > 0 {
            format!(
                " · {} degenerate faces ignored (defective mesh)",
                self.degenerate_faces
            )
        } else {
            String::new()
        };
        if self.drag_faces == 0 {
            return format!(
                "margin ∞ · adhesion ∞ (no down-facing drag) · volume {volume} · centroid {} · height {:.1}mm · \
                 bearing {:.1}mm² over {} edges ({}){defects}",
                centroid,
                self.height_mm,
                self.bearing_area_mm2,
                self.bearing_edges,
                if self.bearing_is_raft {
                    "raft footprint".to_string()
                } else {
                    format!("band {:.1}mm", self.bearing_band_mm)
                },
            );
        }
        // A pose with no bearing polygon has no static margin at all, whatever
        // the drag — say that instead of printing a zeroed direction.
        // In a bottom-up machine the part hangs from the plate, so this is the
        // gravity term's geometry, not a restoring margin: gravity peels too.
        let margin = if self.bearing_edges == 0 {
            "gravity lever 0.00mm (no bearing polygon — point/edge contact)".to_string()
        } else if self.margin_mm.is_finite() {
            let sense = if self.gravity_peel_mpa >= 0.0 {
                "driving the peel"
            } else {
                "opposing it"
            };
            format!(
                "gravity lever {:.2}mm · peel {:+.1}e-5MPa (gravity, {sense})",
                self.margin_mm,
                self.gravity_peel_mpa * 1e5
            )
        } else {
            "gravity lever ∞ (no drag on the worst edge)".to_string()
        };
        // The comparison that means something in a bottom-up machine: gravity
        // is 2-3 orders of magnitude too weak to restore anything, the plate's
        // adhesion is not. Same drag moment, different lever.
        let adhesion = if self.bearing_edges == 0 {
            "adhesion — (no bearing polygon to lift from)".to_string()
        } else if self.adhesion_ratio.is_finite() {
            format!("adhesion {:.3} (lifts iff p/σ > it)", self.adhesion_ratio)
        } else {
            "adhesion ∞ (no drag on the worst edge)".to_string()
        };
        let worst_edge = if self.bearing_edges == 0 {
            String::new()
        } else {
            format!(
                " · worst edge {:.0}mm³ dir {:.0}° depth {:.2}mm (contact {:.2}mm)",
                self.worst_edge_drag_mm3,
                self.worst_edge_dir_deg,
                self.centroid_depth_mm,
                self.contact_depth_mm,
            )
        };
        let drivers = self
            .driver_heights_mm
            .iter()
            .map(|z| format!("{z:.1}"))
            .collect::<Vec<_>>()
            .join("/");
        format!(
            "{margin} · {adhesion} · volume {volume} · centroid {} · height {:.1}mm ({:.1}x) · bearing {:.1}mm² over {} edges \
             ({}){worst_edge} · drag {:.0}mm³ over {} faces (steep share {:.0}%, z* {:.1}mm) · \
             drivers z {drivers}mm{defects}",
            centroid,
            self.height_mm,
            self.slenderness,
            self.bearing_area_mm2,
            self.bearing_edges,
            if self.bearing_is_raft {
                "raft footprint".to_string()
            } else {
                format!("band {:.1}mm", self.bearing_band_mm)
            },
            self.drag_moment_mm3,
            self.drag_faces,
            self.steep_band_share * 100.0,
            self.drag_height_mm,
        )
    }
}

/// Compute the topple report for a posed mesh (world space, plate at the
/// model's minimum Z). Returns `None` for a mesh with no triangles.
///
/// Deterministic: faces are visited in id order, the bearing points are sorted,
/// and the sums are accumulated in that order — no parallelism, so the floats
/// are reproducible run to run. Cost is one face pass with an inner loop over
/// the bearing hull's edges (a handful in practice), so it stays linear in the
/// triangle count. It recomputes the face normals `classify_overhangs` already
/// has rather than taking them as an argument: sharing them would change that
/// function's signature and every one of its callers for a diagnostic, and
/// folding the two into one pass is the right move only once this report
/// actually replaces a threshold.
pub fn compute_stability_report(
    mesh: &IndexedMesh,
    self_support_angle_deg: f32,
    has_raft: bool,
) -> Option<StabilityReport> {
    compute_stability_report_with_plate(mesh, self_support_angle_deg, has_raft, 0.0, false)
}

/// Plate-aware stability report: direct plate bearing requires `z_min <= plate_z_mm + 0.10`
/// unless `grounded_to_plate` is explicitly set (e.g. candidate poses assumed dropped to plate).
pub fn compute_stability_report_with_plate(
    mesh: &IndexedMesh,
    self_support_angle_deg: f32,
    has_raft: bool,
    plate_z_mm: f32,
    grounded_to_plate: bool,
) -> Option<StabilityReport> {
    let tri_count = mesh.triangle_count();
    if tri_count == 0 {
        return None;
    }
    // The plate plane and the bearing locus come from NON-degenerate triangles
    // only. A zero-area triangle is a mesh defect (a stray vertex, a collapsed
    // face), and letting one define z_min empties the bearing band: a single
    // stray vertex 10 mm below a 20 mm cube made the report describe a pose
    // with no contact at all, at a height 10 mm too tall. Measured on a real
    // model whose bbox was 30.75 × 23.5 × 30.8 mm for a volume of exactly
    // 20³ mm³ — the giveaway that the extent was defect, not geometry.
    let mut z_min = f32::INFINITY;
    let mut z_max = f32::NEG_INFINITY;
    let mut degenerate_faces = 0usize;
    for fi in 0..tri_count as u32 {
        if mesh.tri_area(fi) <= 0.0 {
            degenerate_faces += 1;
            continue;
        }
        for v in mesh.tri_positions(fi) {
            if v.z < z_min {
                z_min = v.z;
            }
            if v.z > z_max {
                z_max = v.z;
            }
        }
    }
    if !z_min.is_finite() {
        return None;
    }

    // Bearing locus.
    //
    // Without a raft the part stands on its own bottom, so the locus is the
    // hull of what lies within the contact band. That band makes the patch a
    // spherical cap on a domed base, and the cap's CENTRE WANDERS with the
    // tilt while the centroid stays on the axis, so the depth is measured from
    // a patch that slides under the part: a fraction of a degree flips the
    // sign of the verdict.
    //
    // With a raft the printed contact is not that cap at all, it is the raft's
    // footprint, centred under the part. The raft itself is built around the
    // supports, which do not exist yet, so this uses the model's XY shadow as a
    // lower bound on it: smooth under rotation, and it under-estimates the
    // adhesion, which errs toward covering.
    let has_direct_plate_bearing = grounded_to_plate || z_min <= plate_z_mm + 0.10;
    let mut bearing: Vec<(f32, f32)> = Vec::new();
    if has_raft {
        // Quantized, because a hull over a fine mesh's every vertex costs more
        // than the answer is worth.
        let mut seen: std::collections::HashSet<(i32, i32)> = std::collections::HashSet::new();
        for fi in 0..tri_count as u32 {
            if mesh.tri_area(fi) <= 0.0 {
                continue;
            }
            for v in mesh.tri_positions(fi) {
                let key = (
                    (v.x / SHADOW_CELL_MM).round() as i32,
                    (v.y / SHADOW_CELL_MM).round() as i32,
                );
                if seen.insert(key) {
                    bearing.push((v.x, v.y));
                }
            }
        }
    } else if has_direct_plate_bearing {
        for fi in 0..tri_count as u32 {
            if mesh.tri_area(fi) <= 0.0 {
                continue;
            }
            for v in mesh.tri_positions(fi) {
                if v.z - z_min <= STABILITY_BEARING_BAND_MM {
                    bearing.push((v.x, v.y));
                }
            }
        }
    }
    let hull = convex_hull_2d(&mut bearing);
    let bearing_area_mm2 = polygon_area_2d(&hull);
    // The patch's own centroid — the lever the plate adhesion works on, which
    // is a different point from the volume centroid a leaning part carries.
    let contact_centroid = polygon_centroid_2d(&hull);

    // Bearing edges, as (outward normal xy, a point on the edge). The hull is
    // CCW, so the outward normal is the edge direction rotated -90°. Degenerate
    // edges are dropped here rather than skipped later.
    let edges: Vec<(f64, f64, f64, f64)> = (0..hull.len())
        .filter_map(|i| {
            let a = hull[i];
            let b = hull[(i + 1) % hull.len()];
            let (ex, ey) = ((b.0 - a.0) as f64, (b.1 - a.1) as f64);
            let len = (ex * ex + ey * ey).sqrt();
            if len <= 1e-9 {
                return None;
            }
            Some((ey / len, -ex / len, a.0 as f64, a.1 as f64))
        })
        .collect();
    let mut edge_sums = vec![0.0f64; edges.len()];
    let mut eff_edge_sums = vec![0.0f64; edges.len()];

    // Pre-pass volume & 32-slab slow-drift bulk damping factor eta_cant(z_b) in [0.20, 1.00].
    // Keeps eta_cant === 1.000 on small blocks (V <= 2500 mm^3) and thin horizontal cantilevers,
    // while damping false cantilever overturning moment on massive slowly-drifting tilted bases.
    const SLAB_COUNT: usize = 32;
    const MASS_ONSET_MM3: f64 = 2500.0;
    const MASS_REF_MM3: f64 = 12000.0;
    const DRIFT_SCALE_MM: f64 = 12.0;
    const DRIFT_REF_RATIO: f64 = 0.35;
    const ETA_MIN: f64 = 0.20;

    let mut pre_vol6 = 0.0f64;
    for fi in 0..tri_count as u32 {
        let [a, b, c] = mesh.tri_positions(fi);
        let (ax, ay, az) = (a.x as f64, a.y as f64, a.z as f64);
        let (bx, by, bz) = (b.x as f64, b.y as f64, b.z as f64);
        let (gx, gy, gz) = (c.x as f64, c.y as f64, c.z as f64);
        pre_vol6 += ax * (by * gz - bz * gy) - ay * (bx * gz - bz * gx) + az * (bx * gy - by * gx);
    }
    let pre_volume_mm3 = (pre_vol6 / 6.0).abs();
    let mut eta_slabs = [1.0f64; SLAB_COUNT];
    let slab_height = (z_max - z_min) as f64;
    if pre_volume_mm3 > MASS_ONSET_MM3 && slab_height > 1e-3 {
        let dz = slab_height / SLAB_COUNT as f64;
        let mut area2 = [0.0f64; SLAB_COUNT];
        let mut mx = [0.0f64; SLAB_COUNT];
        let mut my = [0.0f64; SLAB_COUNT];
        let mut min_x = [f64::INFINITY; SLAB_COUNT];
        let mut max_x = [f64::NEG_INFINITY; SLAB_COUNT];
        let mut min_y = [f64::INFINITY; SLAB_COUNT];
        let mut max_y = [f64::NEG_INFINITY; SLAB_COUNT];

        for fi in 0..tri_count as u32 {
            let [a, b, c] = mesh.tri_positions(fi);
            let tx = [a.x as f64, b.x as f64, c.x as f64];
            let ty = [a.y as f64, b.y as f64, c.y as f64];
            let tz = [a.z as f64, b.z as f64, c.z as f64];
            let t_z_min = tz[0].min(tz[1]).min(tz[2]);
            let t_z_max = tz[0].max(tz[1]).max(tz[2]);
            if t_z_max - t_z_min <= 1e-9 {
                continue;
            }
            let b_lo = (((t_z_min - z_min as f64) / dz).floor() as isize).clamp(0, (SLAB_COUNT - 1) as isize) as usize;
            let b_hi = (((t_z_max - z_min as f64) / dz).floor() as isize).clamp(0, (SLAB_COUNT - 1) as isize) as usize;
            if b_hi < b_lo {
                continue;
            }
            let n = mesh.tri_normal(fi);
            let (nx, ny) = (n.x as f64, n.y as f64);
            for s in b_lo..=b_hi {
                let z_plane = z_min as f64 + (s as f64 + 0.5) * dz;
                if z_plane <= t_z_min || z_plane >= t_z_max {
                    continue;
                }
                let mut ix = [0.0f64; 2];
                let mut iy = [0.0f64; 2];
                let mut hits = 0usize;
                for e in 0..3 {
                    if hits >= 2 {
                        break;
                    }
                    let e2 = (e + 1) % 3;
                    let (za, zb) = (tz[e], tz[e2]);
                    if (za <= z_plane && zb > z_plane) || (zb <= z_plane && za > z_plane) {
                        let f = (z_plane - za) / (zb - za);
                        ix[hits] = tx[e] + f * (tx[e2] - tx[e]);
                        iy[hits] = ty[e] + f * (ty[e2] - ty[e]);
                        hits += 1;
                    }
                }
                if hits < 2 {
                    continue;
                }
                let (mut p0x, mut p0y, mut p1x, mut p1y) = (ix[0], iy[0], ix[1], iy[1]);
                let (ex, ey) = (p1x - p0x, p1y - p0y);
                if ey * nx - ex * ny < 0.0 {
                    std::mem::swap(&mut p0x, &mut p1x);
                    std::mem::swap(&mut p0y, &mut p1y);
                }
                let cross = p0x * p1y - p1x * p0y;
                area2[s] += cross;
                mx[s] += (p0x + p1x) * cross;
                my[s] += (p0y + p1y) * cross;
                min_x[s] = min_x[s].min(p0x).min(p1x);
                max_x[s] = max_x[s].max(p0x).max(p1x);
                min_y[s] = min_y[s].min(p0y).min(p1y);
                max_y[s] = max_y[s].max(p0y).max(p1y);
            }
        }

        let mut cx = [0.0f64; SLAB_COUNT];
        let mut cy = [0.0f64; SLAB_COUNT];
        let mut has_slab = [false; SLAB_COUNT];
        let mut v_below = 0.0f64;
        for s in 0..SLAB_COUNT {
            let out_a = area2[s].abs() * 0.5;
            v_below += out_a * dz;
            if out_a > 1e-6 {
                cx[s] = mx[s] / (3.0 * area2[s]);
                cy[s] = my[s] / (3.0 * area2[s]);
                has_slab[s] = true;
            } else if s > 0 && has_slab[s - 1] {
                cx[s] = cx[s - 1];
                cy[s] = cy[s - 1];
                has_slab[s] = true;
            }
            let prev = if s > 0 && has_slab[s - 1] { s - 1 } else { s };
            let drift = if has_slab[s] && has_slab[prev] {
                (cx[s] - cx[prev]).hypot(cy[s] - cy[prev])
            } else {
                0.0
            };
            let gamma = drift / dz.max(0.5);
            let span_x = if max_x[s].is_finite() && min_x[s].is_finite() {
                (max_x[s] - min_x[s]).max(0.0)
            } else {
                0.0
            };
            let span_y = if max_y[s].is_finite() && min_y[s].is_finite() {
                (max_y[s] - min_y[s]).max(0.0)
            } else {
                0.0
            };
            let d_bulk = (2.0 * (out_a.max(0.0) / std::f64::consts::PI).sqrt())
                .max(((span_x * span_x + span_y * span_y) * 0.5).sqrt());
            let rho_drift = (gamma * DRIFT_SCALE_MM) / d_bulk.max(4.0);
            let excess_mass = (v_below - MASS_ONSET_MM3).max(0.0);
            let beta_mass = excess_mass / (excess_mass + MASS_REF_MM3);
            let ratio = rho_drift / DRIFT_REF_RATIO;
            eta_slabs[s] = (1.0 - beta_mass * ((1.0 - ETA_MIN) / (1.0 + ratio * ratio))).clamp(ETA_MIN, 1.0);
        }
    }

    // Volume, volume centroid and the drag moment per bearing edge: one pass.
    let steep_threshold = -self_support_angle_deg.to_radians().cos();
    let mut vol6 = 0.0f64;
    let mut com = [0.0f64; 3];
    let mut drag_total = 0.0f64;
    let mut drag_steep = 0.0f64;
    let mut drag_z = 0.0f64;
    let mut drag_faces = 0usize;
    let mut drivers: Vec<(f64, f32)> = Vec::with_capacity(STABILITY_MAX_DRIVERS + 1);

    for fi in 0..tri_count as u32 {
        let [a, b, c] = mesh.tri_positions(fi);
        let (ax, ay, az) = (a.x as f64, a.y as f64, a.z as f64);
        let (bx, by, bz) = (b.x as f64, b.y as f64, b.z as f64);
        let (gx, gy, gz) = (c.x as f64, c.y as f64, c.z as f64);

        // Signed tetra volume about the origin; the centroid is the same sum
        // weighted by the tetra centroid (a+b+c)/4.
        let det = ax * (by * gz - bz * gy) - ay * (bx * gz - bz * gx) + az * (bx * gy - by * gx);
        vol6 += det;
        com[0] += det * (ax + bx + gx) * 0.25;
        com[1] += det * (ay + by + gy) * 0.25;
        com[2] += det * (az + bz + gz) * 0.25;

        let n = mesh.tri_normal(fi);
        if n.z >= 0.0 {
            continue; // up-facing or vertical: peel drag pulls it onto the part
        }
        // |n_xy| = sinθ. A flat ceiling's drag is purely vertical, and a
        // vertical wall has no contact to place — neither rotates the part.
        let sin_t = ((n.x * n.x + n.y * n.y) as f64).sqrt();
        if sin_t <= 1e-6 {
            continue;
        }
        // The arm is the height above the part's OWN base, not the world Z: a
        // pose lifted off the plate would otherwise inflate every moment by the
        // lift. Matches `measurePoseStability` in the orientation advisor.
        let z = (az + bz + gz) / 3.0 - z_min as f64;
        if z <= 0.0 {
            continue;
        }
        let area = mesh.tri_area(fi) as f64;
        let moment = area * sin_t * z;
        drag_faces += 1;
        drag_total += moment;
        drag_z += moment * z;
        if n.z >= steep_threshold {
            drag_steep += moment;
        }

        // Per-edge moment, projected exactly: the horizontal normal is
        // `n_xy` (length sinθ), so `A · (n_xy · u) · z` needs no re-normalizing
        // and no direction binning — a binned distribution leaks moment onto
        // edges the face does not push on at all.
        let (nhx, nhy) = (n.x as f64, n.y as f64);
        let slab_idx = if slab_height > 1e-6 {
            ((z / slab_height) * SLAB_COUNT as f64).floor().clamp(0.0, (SLAB_COUNT - 1) as f64) as usize
        } else {
            0
        };
        let eta = eta_slabs[slab_idx];
        for (ei, e) in edges.iter().enumerate() {
            let proj = nhx * e.0 + nhy * e.1;
            if proj > 0.0 {
                let raw_m = area * proj * z;
                edge_sums[ei] += raw_m;
                eff_edge_sums[ei] += eta * raw_m;
            }
        }

        if drivers.len() < STABILITY_MAX_DRIVERS || drivers.last().is_some_and(|d| moment > d.0) {
            drivers.push((moment, z as f32));
            drivers.sort_by(|p, q| q.0.total_cmp(&p.0));
            drivers.truncate(STABILITY_MAX_DRIVERS);
        }
    }

    let signed_volume_mm3 = vol6 / 6.0;
    let volume_mm3 = signed_volume_mm3.abs();
    let centroid_mm = if vol6.abs() > 1e-9 {
        [
            (com[0] / vol6) as f32,
            (com[1] / vol6) as f32,
            (com[2] / vol6) as f32,
        ]
    } else {
        // Open or degenerate shell: no enclosed volume, so no mass. The
        // bounding-box center still orients the report.
        let c = mesh.bbox().center();
        [c.x, c.y, c.z]
    };

    let mut driver_heights_mm: Vec<f32> = drivers.iter().map(|d| d.1).collect();
    driver_heights_mm.sort_by(f32::total_cmp);
    driver_heights_mm.dedup_by(|a, b| (*a - *b).abs() < 1.0);

    // Worst bearing edge: the least margin. The centroid's depth is measured
    // INWARD, so it is positive while the mass is still over the edge. A mesh
    // with no enclosed volume has no restoring moment at all, so its margin is
    // 0 (least stable) rather than infinite — the drag never even enters.
    let mut worst: Option<(f32, f32, f32, f32, f64, f64, [f32; 2], [f32; 2])> = None;
    for (ei, e) in edges.iter().enumerate() {
        let depth = (e.2 - centroid_mm[0] as f64) * e.0 + (e.3 - centroid_mm[1] as f64) * e.1;
        let contact_depth = contact_centroid
            .map(|c| (e.2 - c.0) * e.0 + (e.3 - c.1) * e.1)
            .unwrap_or(0.0);
        let sum = edge_sums[ei];
        let eff_sum = eff_edge_sums[ei];
        let margin = if volume_mm3 <= 1e-9 {
            0.0
        } else if eff_sum > 1e-9 {
            (volume_mm3 * depth / eff_sum) as f32
        } else {
            f32::INFINITY
        };
        // Wrapped to [0, 360): atan2 of a negative-zero normal component
        // otherwise reports -180 for the same edge as +180.
        let dir_deg = e.1.atan2(e.0).to_degrees().rem_euclid(360.0) as f32;
        if worst.is_none_or(|w| margin < w.0) {
            worst = Some((
                margin,
                dir_deg,
                depth as f32,
                contact_depth as f32,
                sum,
                eff_sum,
                [e.2 as f32, e.3 as f32],
                [e.0 as f32, e.1 as f32],
            ));
        }
    }
    let (
        margin_mm,
        worst_edge_dir_deg,
        centroid_depth_mm,
        contact_depth_mm,
        worst_edge_drag_mm3,
        worst_edge_eff_drag_mm3,
        worst_edge_point_mm,
        worst_edge_normal,
    ) = match worst {
        // A point or edge contact has no bearing polygon: no static margin.
        Some((margin, dir, depth, contact_depth, sum, eff_sum, point, normal)) => {
            (margin, dir, depth, contact_depth, sum, eff_sum, point, normal)
        }
        None => (0.0, 0.0, 0.0, 0.0, 0.0, 0.0, [0.0, 0.0], [0.0, 0.0]),
    };
    let adhesion_ratio = if worst_edge_eff_drag_mm3 > 1e-9 {
        (bearing_area_mm2 as f64 * contact_depth_mm as f64) / worst_edge_eff_drag_mm3
    } else if edges.is_empty() && drag_total > 1e-9 {
        0.0
    } else {
        f64::INFINITY
    };

    Some(StabilityReport {
        bearing_band_mm: STABILITY_BEARING_BAND_MM,
        bearing_is_raft: has_raft,
        volume_mm3,
        signed_volume_mm3,
        centroid_mm,
        plate_z_mm: z_min,
        height_mm: z_max - z_min,
        slenderness: if bearing_area_mm2 > 0.0 && volume_mm3 > 0.0 {
            ((z_max - z_min) / (volume_mm3 as f32 / bearing_area_mm2)) as f32
        } else {
            0.0
        },
        bearing_area_mm2,
        bearing_edges: edges.len(),
        worst_edge_dir_deg,
        worst_edge_point_mm,
        worst_edge_normal,
        centroid_depth_mm,
        contact_depth_mm,
        drag_moment_mm3: drag_total,
        worst_edge_drag_mm3,
        steep_band_share: if drag_total > 1e-9 {
            (drag_steep / drag_total) as f32
        } else {
            0.0
        },
        drag_height_mm: if drag_total > 1e-9 {
            (drag_z / drag_total) as f32
        } else {
            0.0
        },
        margin_mm,
        gravity_peel_mpa: if worst_edge_drag_mm3 > 1e-9 {
            RESIN_WEIGHT_DENSITY_N_PER_MM3 * volume_mm3 * centroid_depth_mm as f64
                / worst_edge_drag_mm3
        } else {
            0.0
        },
        adhesion_ratio,
        driver_heights_mm,
        drag_faces,
        degenerate_faces,
    })
}

/// Andrew monotone chain, CCW, collinear points dropped. Sorts in place and
/// returns an empty vec for fewer than three non-collinear points — the
/// caller reads that as "no bearing polygon".
fn convex_hull_2d(points: &mut Vec<(f32, f32)>) -> Vec<(f32, f32)> {
    points.sort_unstable_by(|a, b| a.0.total_cmp(&b.0).then(a.1.total_cmp(&b.1)));
    points.dedup();
    if points.len() < 3 {
        return Vec::new();
    }
    let cross = |o: (f32, f32), a: (f32, f32), b: (f32, f32)| -> f32 {
        (a.0 - o.0) * (b.1 - o.1) - (a.1 - o.1) * (b.0 - o.0)
    };
    let mut hull: Vec<(f32, f32)> = Vec::with_capacity(points.len() * 2);
    for &p in points.iter() {
        while hull.len() >= 2 && cross(hull[hull.len() - 2], hull[hull.len() - 1], p) <= 0.0 {
            hull.pop();
        }
        hull.push(p);
    }
    let lower_len = hull.len();
    for &p in points[..points.len() - 1].iter().rev() {
        while hull.len() > lower_len && cross(hull[hull.len() - 2], hull[hull.len() - 1], p) <= 0.0
        {
            hull.pop();
        }
        hull.push(p);
    }
    hull.pop(); // the walk closes back on the first point
    if hull.len() < 3 {
        Vec::new()
    } else {
        hull
    }
}

fn polygon_area_2d(points: &[(f32, f32)]) -> f32 {
    if points.len() < 3 {
        return 0.0;
    }
    let mut area = 0.0f64;
    for i in 0..points.len() {
        let p = points[i];
        let q = points[(i + 1) % points.len()];
        area += p.0 as f64 * q.1 as f64 - q.0 as f64 * p.1 as f64;
    }
    (area.abs() / 2.0) as f32
}

/// Area centroid of a simple polygon (shoelace), `None` for a degenerate one.
fn polygon_centroid_2d(points: &[(f32, f32)]) -> Option<(f64, f64)> {
    if points.len() < 3 {
        return None;
    }
    let mut area2 = 0.0f64;
    let mut cx = 0.0f64;
    let mut cy = 0.0f64;
    for i in 0..points.len() {
        let p = points[i];
        let q = points[(i + 1) % points.len()];
        let cross = p.0 as f64 * q.1 as f64 - q.0 as f64 * p.1 as f64;
        area2 += cross;
        cx += (p.0 as f64 + q.0 as f64) * cross;
        cy += (p.1 as f64 + q.1 as f64) * cross;
    }
    if area2.abs() <= 1e-9 {
        return None;
    }
    Some((cx / (3.0 * area2), cy / (3.0 * area2)))
}

/// One scan's answer: the regions, and the topple report for the pose they were
/// classified in. The report travels with them because the overlay has to show
/// what the placement will actually cover, and that depends on the verdict.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverhangScan {
    pub regions: Vec<OverhangRegion>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stability: Option<StabilityReport>,
}

/// Tauri IPC command: weld a world-space triangle soup (9 floats per triangle)
/// and classify overhang regions with projected-footprint masks. Stateless —
/// no model cache. Mirrors `scan_mesh_minima`'s shape.
///
/// Also emits the topple report ([`compute_stability_report`]) on the same
/// welded soup. This command is the one every model passes through — the
/// sideload path re-classifies here because its triangle ids do not match the
/// rendered geometry, and the client-side fallback has nowhere else to run —
/// so the report is logged here rather than from `scan_islands_from_path`.
#[tauri::command]
pub async fn scan_overhangs(
    positions: Vec<f32>,
    self_support_angle_deg: f32,
    px_mm: f32,
    label: Option<String>,
    has_raft: Option<bool>,
) -> Result<OverhangScan, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (regions, report) = overhang_and_stability_from_soup(
            &positions,
            self_support_angle_deg,
            px_mm,
            has_raft.unwrap_or(false),
        );
        if let Some(report) = &report {
            log::info!(
                "[stability] {}: {}",
                label.as_deref().unwrap_or("world soup"),
                report.to_log_line(),
            );
            if !regions.is_empty() {
                log::info!(
                    "[stability] regions by drag moment (pose total {:.0}mm³): {}",
                    report.drag_moment_mm3,
                    region_moment_ranking(&regions, report.drag_moment_mm3, 4),
                );
            }
        }
        log::info!(
            "[overhang] scan complete: {} regions from {} triangles",
            regions.len(),
            positions.len() / 9,
        );
        Ok(OverhangScan {
            regions,
            stability: report,
        })
    })
    .await
    .map_err(|e| format!("Overhang scan task panicked: {e}"))?
}

/// Tauri IPC command: weld a stored world-space triangle soup and classify
/// overhang regions plus the topple report.
///
/// The frontend stores exactly the positions it renders, so the returned
/// `triangleIds` index the rendered geometry. This is the binary counterpart
/// of `scan_overhangs`: no JSON number array crosses the boundary. The command
/// consumes the stored soup.
#[tauri::command]
pub async fn scan_overhangs_staged(
    mesh_id: String,
    self_support_angle_deg: f32,
    px_mm: f32,
    label: Option<String>,
    has_raft: Option<bool>,
) -> Result<OverhangScan, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let soup = crate::take_stored_soup(&mesh_id, "Staged overhang scan")?;

        let (regions, report) = overhang_and_stability_from_soup(
            &soup,
            self_support_angle_deg,
            px_mm,
            has_raft.unwrap_or(false),
        );
        if let Some(report) = &report {
            log::info!(
                "[stability] {}: {}",
                label.as_deref().unwrap_or("world soup"),
                report.to_log_line(),
            );
            if !regions.is_empty() {
                log::info!(
                    "[stability] regions by drag moment (pose total {:.0}mm³): {}",
                    report.drag_moment_mm3,
                    region_moment_ranking(&regions, report.drag_moment_mm3, 4),
                );
            }
        }
        log::info!(
            "[overhang] staged scan complete: {} regions from {} triangles",
            regions.len(),
            soup.len() / 9,
        );
        Ok(OverhangScan {
            regions,
            stability: report,
        })
    })
    .await
    .map_err(|e| format!("Staged overhang scan task panicked: {e}"))?
}


pub(crate) fn is_unreachable_thin_air_gap(
    bvh: &dragonfruit_mesh_repair::core::bvh::Bvh,
    mesh: &IndexedMesh,
    origin: Vec3,
    layer_height_mm: f32,
) -> bool {
    const THIN_GAP_ENCLOSED_Z_MM: f32 = 0.35;
    const SIDE_ESCAPE_MM: f32 = 1.50;
    const INV_SQRT_2: f32 = std::f32::consts::FRAC_1_SQRT_2;
    // Shallow +/-7 deg elevation bracket around horizontal (within Option 5A 0..10 deg band)
    // so gently sloped or curved cape-over-shoulder channels can escape laterally without
    // falsely escaping flat-floored or flat-ceilinged enclosed wells.
    const SIN_7_DEG: f32 = 0.121_869_34;
    const COS_7_DEG: f32 = 0.992_546_15;

    // Sub-layer cure-bleed floor only: any gap >= 1 physical slice layer is a real
    // detached structure in the slicer and must be tested for lateral reachability.
    let bleed_z = (layer_height_mm * 0.9).clamp(0.03, 0.05);
    let Some(clear_z) = bvh.ray_nearest_within(
        mesh,
        origin,
        Vec3::new(0.0, 0.0, -1.0),
        THIN_GAP_ENCLOSED_Z_MM,
        0.0,
    ) else {
        return false;
    };
    if clear_z <= bleed_z {
        return true;
    }

    let mid_origin = Vec3::new(origin.x, origin.y, origin.z - 0.45 * clear_z);
    let azimuths: [(f32, f32); 8] = [
        (1.0, 0.0),
        (INV_SQRT_2, INV_SQRT_2),
        (0.0, 1.0),
        (-INV_SQRT_2, INV_SQRT_2),
        (-1.0, 0.0),
        (-INV_SQRT_2, -INV_SQRT_2),
        (0.0, -1.0),
        (INV_SQRT_2, -INV_SQRT_2),
    ];
    azimuths.iter().all(|&(ux, uy)| {
        let horiz = Vec3::new(ux, uy, 0.0);
        if !bvh.ray_occluded_within(mesh, mid_origin, horiz, SIDE_ESCAPE_MM) {
            return false;
        }
        let up_shallow = Vec3::new(ux * COS_7_DEG, uy * COS_7_DEG, SIN_7_DEG);
        if !bvh.ray_occluded_within(mesh, mid_origin, up_shallow, SIDE_ESCAPE_MM) {
            return false;
        }
        let down_shallow = Vec3::new(ux * COS_7_DEG, uy * COS_7_DEG, -SIN_7_DEG);
        bvh.ray_occluded_within(mesh, mid_origin, down_shallow, SIDE_ESCAPE_MM)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Rotate a triangle soup about the X axis by `angle_deg`.
    fn rotate_x(positions: &[f32], angle_deg: f32) -> Vec<f32> {
        let (s, c) = angle_deg.to_radians().sin_cos();
        positions
            .chunks_exact(3)
            .flat_map(|v| {
                let (x, y, z) = (v[0], v[1], v[2]);
                [x, c * y - s * z, s * y + c * z]
            })
            .collect()
    }

    /// 10×10×10 cube, faces wound so normals point outward.
    fn unit_cube_soup() -> Vec<f32> {
        let mut out = Vec::new();
        // v0(0,0,0) v1(10,0,0) v2(10,10,0) v3(0,10,0) v4(0,0,10) v5(10,0,10) v6(10,10,10) v7(0,10,10)
        let v: [[f32; 3]; 8] = [
            [0.0, 0.0, 0.0],
            [10.0, 0.0, 0.0],
            [10.0, 10.0, 0.0],
            [0.0, 10.0, 0.0],
            [0.0, 0.0, 10.0],
            [10.0, 0.0, 10.0],
            [10.0, 10.0, 10.0],
            [0.0, 10.0, 10.0],
        ];
        // bottom (-Z): (v0,v3,v2),(v0,v2,v1)
        // top (+Z):    (v4,v5,v6),(v4,v6,v7)
        // front (-Y):  (v0,v5,v4),(v0,v1,v5)
        // back (+Y):   (v3,v7,v6),(v3,v6,v2)
        // left (-X):   (v0,v4,v7),(v0,v7,v3)
        // right (+X):  (v1,v6,v5),(v1,v2,v6)
        let tris: [[usize; 3]; 12] = [
            [0, 3, 2],
            [0, 2, 1],
            [4, 5, 6],
            [4, 6, 7],
            [0, 5, 4],
            [0, 1, 5],
            [3, 7, 6],
            [3, 6, 2],
            [0, 4, 7],
            [0, 7, 3],
            [1, 6, 5],
            [1, 2, 6],
        ];
        for t in tris {
            for &i in &t {
                out.extend_from_slice(&v[i]);
            }
        }
        out
    }

    fn assert_region(regions: &[OverhangRegion], expected_angle_deg: f32, expected_area_mm2: f32) {
        assert_eq!(regions.len(), 1, "expected exactly one region: {regions:?}");
        let r = &regions[0];
        assert!(
            (r.angle_deg - expected_angle_deg).abs() < 1.5,
            "angle {} vs expected {}",
            r.angle_deg,
            expected_angle_deg
        );
        assert!(
            (r.area_mm2 - expected_area_mm2).abs() < 1.0,
            "area {} vs expected {}",
            r.area_mm2,
            expected_area_mm2
        );
    }

    /// Horizontal quad (10×10, normal −Z) rotated `angle_deg` about X — a
    /// downward-facing surface at that angle from horizontal.
    fn quad_at(angle_deg: f32) -> Vec<f32> {
        let soup: Vec<f32> = vec![
            0.0, 0.0, 0.0, 10.0, 10.0, 0.0, 10.0, 0.0, 0.0, // tri 0 (normal -Z)
            0.0, 0.0, 0.0, 0.0, 10.0, 0.0, 10.0, 10.0, 0.0, // tri 1 (normal -Z)
        ];
        rotate_x(&soup, angle_deg)
    }

    #[test]
    fn flat_ceiling_is_overhang() {
        let soup = unit_cube_soup();
        let regions = overhang_and_stability_from_soup(&soup, 45.0, 0.25, false).0;
        // Only the bottom face (2 triangles, 100 mm², angle 0°) is flagged.
        assert_region(&regions, 0.0, 100.0);
        assert_eq!(regions[0].triangle_ids.len(), 2);
        assert!((regions[0].projected_area_mm2 - 100.0).abs() < 1.0);
        assert!((regions[0].min_z - 0.0).abs() < 1e-3);
    }

    #[test]
    fn rotated_cube_underside_facet_is_single_region() {
        // The user's canonical case: a cube rotated 30° about X. The former
        // bottom face becomes a 30°-from-horizontal facet — invisible to the
        // slice-growth detector (per-layer expansion < buffer) — and must be
        // one overhang region covering the WHOLE face, not just the lowest
        // vertex (which is all the minima detector would catch).
        let soup = rotate_x(&unit_cube_soup(), 30.0);
        let regions = overhang_and_stability_from_soup(&soup, 45.0, 0.25, false).0;
        assert_region(&regions, 30.0, 100.0);
        assert_eq!(regions[0].triangle_ids.len(), 2, "whole face, not an edge");
        // Projected footprint of a 30° face: 100 × cos(30°) ≈ 86.6 mm².
        assert!(
            (regions[0].projected_area_mm2 - 86.6025).abs() < 1.0,
            "projected {}",
            regions[0].projected_area_mm2
        );
        // The lowest corner of the rotated cube (z = 0) belongs to this region.
        assert!((regions[0].min_z - 0.0).abs() < 1e-3);

        // Footprint mask: the 30°-rotated face projects to a 10 × 8.66 mm
        // rectangle (rotation about X compresses Y), fully covering its bbox.
        let f = &regions[0].footprint;
        assert!((f.width as f32 - 40.0).abs() <= 1.0, "width {}", f.width);
        assert!((f.height as f32 - 35.0).abs() <= 1.0, "height {}", f.height);
        assert!(
            f.data.iter().all(|&v| v == 1),
            "projection is a solid rectangle"
        );
        let mask_area = f.data.len() as f32 * 0.25 * 0.25;
        assert!(
            (mask_area - 86.6).abs() < 10.0,
            "mask area {mask_area} ≈ projected 86.6"
        );

        // Surface Z follows the slope: low edge ≈ 0, high edge ≈ 5 (the 10×10
        // face at 30° spans z 0..5 across its y-extent).
        let z_at = |x: f32, y: f32| -> f32 {
            let col = (((x + 0.125) / 0.25) - 0.5).round() as usize;
            let row = (((y + 0.125) / 0.25) - 0.5).round() as usize;
            f.surface_z[row * f.width as usize + col]
        };
        assert!(
            (z_at(5.0, 0.5) - 0.0).abs() < 0.6,
            "low edge z {}",
            z_at(5.0, 0.5)
        );
        assert!(
            (z_at(5.0, 8.0) - 4.6).abs() < 0.6,
            "high edge z {}",
            z_at(5.0, 8.0)
        );

        // Region normal: the 30°-rotated bottom face has normal (0, 0.5, -0.866).
        let n = regions[0].normal;
        assert!((n[0]).abs() < 0.01, "nx {}", n[0]);
        assert!((n[1] - 0.5).abs() < 0.01, "ny {}", n[1]);
        assert!((n[2] + 0.8660).abs() < 0.01, "nz {}", n[2]);
    }

    #[test]
    fn triangular_facet_mask_respects_containment() {
        // A single right triangle (half of the 10×10 quad): pixels on the
        // y > x side of the diagonal must be outside the mask.
        let soup: Vec<f32> = vec![
            0.0, 0.0, 0.0, 10.0, 10.0, 0.0, 10.0, 0.0, 0.0, // normal -Z
        ];
        let regions = overhang_and_stability_from_soup(&soup, 45.0, 0.25, false).0;
        assert_eq!(regions.len(), 1);
        assert!((regions[0].projected_area_mm2 - 50.0).abs() < 1.0);

        let f = &regions[0].footprint;
        // Pixel centers: x = origin_x + (col + 0.5)*px, origin_x = -0.125.
        let idx = |x: f32, y: f32| -> usize {
            let col = (((x + 0.125) / 0.25) - 0.5).round() as usize;
            let row = (((y + 0.125) / 0.25) - 0.5).round() as usize;
            row * f.width as usize + col
        };
        assert_eq!(
            f.data[idx(2.0, 1.0)],
            1,
            "(2,1) is inside the triangle (y ≤ x)"
        );
        assert_eq!(
            f.data[idx(1.0, 2.0)],
            0,
            "(1,2) is outside the triangle (y > x)"
        );
    }

    #[test]
    fn vertical_wall_is_not_overhang() {
        let regions = overhang_and_stability_from_soup(&quad_at(90.0), 45.0, 0.25, false).0;
        assert!(
            regions.is_empty(),
            "no overhang on a vertical wall: {regions:?}"
        );
    }

    #[test]
    fn slope_steeper_than_threshold_is_self_supporting() {
        // 60° slope: self-supporting at the 45° threshold, flagged at 70°.
        let soup60 = quad_at(60.0);
        let regions = overhang_and_stability_from_soup(&soup60, 45.0, 0.25, false).0;
        assert!(
            regions.is_empty(),
            "60° slope must be self-supporting at 45°: {regions:?}"
        );
        let regions70 = overhang_and_stability_from_soup(&soup60, 70.0, 0.25, false).0;
        assert_eq!(regions70.len(), 1, "60° slope flagged at 70° threshold");
        assert!((regions70[0].angle_deg - 60.0).abs() < 1.5);
    }

    /// Horizontal `size`×`size` quad (normal −Z) rotated `angle_deg` about X.
    fn big_quad_at(size: f32, angle_deg: f32) -> Vec<f32> {
        let s = size;
        let soup: Vec<f32> = vec![
            0.0, 0.0, 0.0, s, s, 0.0, s, 0.0, 0.0, // tri 0 (normal -Z)
            0.0, 0.0, 0.0, 0.0, s, 0.0, s, s, 0.0, // tri 1 (normal -Z)
        ];
        rotate_x(&soup, angle_deg)
    }

    /// Two `width`×`len` faces folded along a shared X-axis edge, each at its
    /// own angle from horizontal — a crease, so the two normals differ by
    /// `angle_b - angle_a` exactly.
    fn folded_quads(width: f32, len: f32, angle_a: f32, angle_b: f32) -> Vec<f32> {
        let dir = |deg: f32| {
            let r = deg.to_radians();
            (0.0f32, -r.cos() * len, -r.sin() * len)
        };
        let mut out = Vec::new();
        for deg in [angle_a, angle_b] {
            let (_, y, z) = dir(deg);
            // Winding p0,p1,p2 / p0,p2,p3 gives normal (0, sin α, −cos α).
            out.extend_from_slice(&[0.0, 0.0, 0.0, width, 0.0, 0.0, width, y, z]);
            out.extend_from_slice(&[0.0, 0.0, 0.0, width, y, z, 0.0, y, z]);
        }
        out
    }

    #[test]
    fn large_steep_flat_is_classified_as_overhang() {
        // A 30×30 mm face at 60° from horizontal: 900 mm² of down-facing
        // surface the angle rule calls self-supporting. It is the topple lever
        // the steep-flat pass exists for, so it must come back as a region.
        let regions = overhang_and_stability_from_soup(&big_quad_at(30.0, 60.0), 45.0, 0.25, false).0;
        assert_region(&regions, 60.0, 900.0);
    }

    #[test]
    fn steep_flat_region_carries_a_usable_footprint() {
        // The density grid places only inside the region's projected footprint
        // and takes each point's Z from its surface raster, so the mask must
        // cover the projection (900 × cos 60° = 450 mm²) and follow the slope.
        let regions = overhang_and_stability_from_soup(&big_quad_at(30.0, 60.0), 45.0, 0.25, false).0;
        assert_eq!(regions.len(), 1, "one region: {regions:?}");
        let f = &regions[0].footprint;
        let inside = f.data.iter().filter(|&&v| v == 1).count() as f32;
        let mask_area = inside * f.px_mm * f.px_mm;
        assert!(
            (mask_area - 450.0).abs() < 20.0,
            "mask covers the projected face: {mask_area} vs 450"
        );
        // Surface Z rises with y at tan(60°) across the face (y spans 0..15).
        let col = (f.width / 2) as usize;
        let row_of = |y: f32| (((y - f.origin_y) / f.px_mm) - 0.5).round() as usize;
        let z_lo = f.surface_z[row_of(1.0) * f.width as usize + col];
        let z_hi = f.surface_z[row_of(14.0) * f.width as usize + col];
        assert!(
            (z_hi - z_lo - 13.0 * 60f32.to_radians().tan()).abs() < 1.0,
            "surface raster follows the slope: {z_lo} → {z_hi}"
        );
    }

    #[test]
    fn small_steep_facet_is_not_classified() {
        // Half the area gate at 60° is a facet, not a lever — it stays
        // unsupported. Derived from the constant so tuning the gate does not
        // silently turn this into a test of something else.
        let side = (STEEP_FLAT_MIN_AREA_MM2 * 0.5).sqrt();
        let regions = overhang_and_stability_from_soup(&big_quad_at(side, 60.0), 45.0, 0.25, false).0;
        assert!(regions.is_empty(), "{} mm² facet: {regions:?}", side * side);
    }

    #[test]
    fn steep_flat_past_the_ceiling_is_not_classified() {
        // Past the ceiling the face is a wall: a support rises vertically to
        // meet it and only grazes the surface, so there is no contact to
        // place. Clamped below vertical, which is the other end of the band.
        let angle = (STEEP_FLAT_MAX_ANGLE_DEG + 5.0).min(89.0);
        let regions = overhang_and_stability_from_soup(&big_quad_at(30.0, angle), 45.0, 0.25, false).0;
        assert!(
            regions.is_empty(),
            "no contact on a wall at {angle}°: {regions:?}"
        );
    }

    #[test]
    fn crease_splits_a_patch_that_would_be_huge_only_together() {
        // Two faces just under the area gate, more than the growth tolerance
        // apart: neither is a lever on its own, and the growth must not fuse
        // them into one that is — a patch is one flat face, not every steep
        // triangle that happens to touch it.
        let tolerance = STEEP_FLAT_NORMAL_TOL_DEG;
        let angle_a = 50.0;
        let angle_b = angle_a + tolerance + 3.0;
        assert!(
            angle_b <= STEEP_FLAT_MAX_ANGLE_DEG,
            "fixture needs both angles inside [{}, {}]",
            45.0,
            STEEP_FLAT_MAX_ANGLE_DEG
        );
        let width = 15.0;
        let len = STEEP_FLAT_MIN_AREA_MM2 * 0.6 / width;
        let regions =
            overhang_and_stability_from_soup(&folded_quads(width, len, angle_a, angle_b), 45.0, 0.25, false).0;
        assert!(
            regions.is_empty(),
            "crease held the patches apart: {regions:?}"
        );
    }

    #[test]
    fn two_disjoint_slopes_are_two_regions() {
        // Two separate rotated cubes far apart → two distinct regions.
        let mut soup = rotate_x(&unit_cube_soup(), 20.0);
        let second = rotate_x(&unit_cube_soup(), 20.0);
        for v in second.chunks_exact(3) {
            soup.extend_from_slice(&[v[0] + 100.0, v[1], v[2]]);
        }
        let regions = overhang_and_stability_from_soup(&soup, 45.0, 0.25, false).0;
        assert_eq!(regions.len(), 2, "two disjoint slopes: {regions:?}");
        assert!((regions[0].angle_deg - 20.0).abs() < 1.5);
        assert!((regions[1].angle_deg - 20.0).abs() < 1.5);
        // Deterministic ordering: the two regions are ordered by root triangle id.
        assert!(regions[0].xy_min[0] < regions[1].xy_min[0]);
    }

    /// n×n grid of unit quads on the z=0 plane, wound with −Z normals so the
    /// whole thing is one giant down-facing overhang region (2n² triangles).
    fn grid_mesh(n: usize) -> IndexedMesh {
        let mut positions = Vec::with_capacity((n + 1) * (n + 1));
        let mut triangles = Vec::with_capacity(n * n * 2);
        for y in 0..=n {
            for x in 0..=n {
                positions.push(Vec3::new(x as f32, y as f32, 0.0));
            }
        }
        let idx = |x: usize, y: usize| (y * (n + 1) + x) as u32;
        for y in 0..n {
            for x in 0..n {
                let a = idx(x, y);
                let b = idx(x + 1, y);
                let c = idx(x + 1, y + 1);
                let d = idx(x, y + 1);
                triangles.push([a, c, b]); // −Z normal
                triangles.push([a, d, c]); // −Z normal
            }
        }
        IndexedMesh {
            positions,
            triangles,
        }
    }

    #[test]
    #[ignore]
    fn bench_overhang_classification() {
        use std::time::Instant;
        // 1M triangles (1000×1000 quads) — a single flat overhang region.
        let mesh = grid_mesh(1000);
        let tri_count = mesh.triangle_count();
        let start = Instant::now();
        let regions = classify_overhangs(&mesh, 45.0, 0.25);
        let elapsed = start.elapsed().as_secs_f64();
        eprintln!(
            "overhang bench: {} triangles -> {} regions in {:.1} ms ({:.1} Mtri/s, {} threads)",
            tri_count,
            regions.len(),
            elapsed * 1e3,
            (tri_count as f64 / 1e6) / elapsed,
            rayon::current_num_threads(),
        );
        assert_eq!(regions.len(), 1, "flat plane is one region");
    }

    /// n×n separate 1×1 quads, spaced 5mm apart, each its own overhang region.
    fn disjoint_quads_grid(n: usize) -> IndexedMesh {
        let mut positions = Vec::with_capacity(n * n * 4);
        let mut triangles = Vec::with_capacity(n * n * 2);
        let step = 5.0f32;
        for gy in 0..n {
            for gx in 0..n {
                let ox = gx as f32 * step;
                let oy = gy as f32 * step;
                let base = positions.len() as u32;
                positions.push(Vec3::new(ox, oy, 0.0));
                positions.push(Vec3::new(ox + 1.0, oy, 0.0));
                positions.push(Vec3::new(ox + 1.0, oy + 1.0, 0.0));
                positions.push(Vec3::new(ox, oy + 1.0, 0.0));
                triangles.push([base, base + 2, base + 1]); // −Z
                triangles.push([base, base + 3, base + 2]); // −Z
            }
        }
        IndexedMesh {
            positions,
            triangles,
        }
    }

    #[test]
    #[ignore]
    fn bench_overhang_many_regions() {
        use std::time::Instant;
        // 490k tiny regions / 980k triangles: stresses the parallel phases
        // (per-triangle classification, edge map, per-region build).
        let mesh = disjoint_quads_grid(700);
        let tri_count = mesh.triangle_count();
        let start = Instant::now();
        let regions = classify_overhangs(&mesh, 45.0, 0.25);
        let elapsed = start.elapsed().as_secs_f64();
        eprintln!(
            "overhang many-regions: {} triangles -> {} regions in {:.1} ms ({:.1} Mtri/s, {} threads)",
            tri_count,
            regions.len(),
            elapsed * 1e3,
            (tri_count as f64 / 1e6) / elapsed,
            rayon::current_num_threads(),
        );
        assert_eq!(regions.len(), 490_000, "one region per quad");
    }

    // ---- topple report -------------------------------------------------

    /// Extrude a CCW polygon in the XZ plane along +Y, outward-wound.
    fn prism(section: &[(f32, f32)], width: f32) -> Vec<f32> {
        let mut out: Vec<f32> = Vec::new();
        for i in 0..section.len() {
            let p = section[i];
            let q = section[(i + 1) % section.len()];
            let a = [p.0, 0.0, p.1];
            let b = [q.0, 0.0, q.1];
            let c = [q.0, width, q.1];
            let d = [p.0, width, p.1];
            for v in [a, c, b, a, d, c] {
                out.extend_from_slice(&v);
            }
        }
        // Caps: fan from the first vertex, +Y cap reversed.
        for i in 1..section.len() - 1 {
            let p0 = section[0];
            let pi = section[i];
            let pj = section[i + 1];
            for v in [
                [p0.0, 0.0, p0.1],
                [pi.0, 0.0, pi.1],
                [pj.0, 0.0, pj.1],
                [p0.0, width, p0.1],
                [pj.0, width, pj.1],
                [pi.0, width, pi.1],
            ] {
                out.extend_from_slice(&v);
            }
        }
        out
    }

    /// A slab of thickness `thickness` leaning `lean_deg` from horizontal,
    /// rising `h`, standing on a flat foot `[0, f] × [0, t]`. The slab's
    /// underside is a down-facing face at exactly `lean_deg`.
    fn leaning_tower(f: f32, t: f32, thickness: f32, h: f32, lean_deg: f32) -> Vec<f32> {
        let d = h / lean_deg.to_radians().tan();
        let section = [
            (0.0, 0.0),
            (f, 0.0),
            (f, t),
            (f - d, t + h),
            (f - d - thickness, t + h),
            (f - thickness, t),
            (0.0, t),
        ];
        prism(&section, 10.0)
    }

    fn report_for(soup: &[f32], angle_deg: f32) -> StabilityReport {
        let mesh = IndexedMesh::from_triangle_soup(soup, 1e-5);
        compute_stability_report(&mesh, angle_deg, false).expect("report")
    }

    fn report_for_raft(soup: &[f32], angle_deg: f32) -> StabilityReport {
        let mesh = IndexedMesh::from_triangle_soup(soup, 1e-5);
        compute_stability_report(&mesh, angle_deg, true).expect("report")
    }

    #[test]
    fn a_raft_measures_the_shadow_not_the_contact_cap() {
        // The same leaning tower, with a raft under it: the patch becomes the
        // model's XY shadow, so its area and depth stop depending on where the
        // lowest point of a curved bottom happens to be.
        let soup = leaning_tower(20.0, 2.0, 3.0, 6.0, 60.0);
        let cap = report_for(&soup, 45.0);
        let raft = report_for_raft(&soup, 45.0);
        assert!(!cap.bearing_is_raft);
        assert!(raft.bearing_is_raft);
        // The tower's own contact is the 20 x 10 foot; the shadow is the same
        // rectangle, so the areas agree here while the label does not.
        assert!((raft.bearing_area_mm2 - cap.bearing_area_mm2).abs() < 1.0);
        assert!(raft.to_log_line().contains("raft footprint"), "{}", raft.to_log_line());
        assert!(cap.to_log_line().contains("band 2.0mm"), "{}", cap.to_log_line());
    }

    #[test]
    fn flat_base_cube_has_no_drag_and_no_margin_limit() {
        let r = report_for(&unit_cube_soup(), 45.0);
        // The only down-facing face is the bottom, whose drag is vertical.
        assert_eq!(r.drag_faces, 0);
        assert!(r.margin_mm.is_infinite(), "margin {}", r.margin_mm);
        assert!(
            (r.volume_mm3 - 1000.0).abs() < 1.0,
            "volume {}",
            r.volume_mm3
        );
        assert!(r.signed_volume_mm3 > 0.0, "outward winding");
        assert!((r.centroid_mm[0] - 5.0).abs() < 0.01);
        assert!((r.centroid_mm[1] - 5.0).abs() < 0.01);
        assert!((r.centroid_mm[2] - 5.0).abs() < 0.01);
        assert!((r.height_mm - 10.0).abs() < 0.01);
        assert_eq!(r.bearing_edges, 4);
        assert!((r.bearing_area_mm2 - 100.0).abs() < 0.01);
    }

    #[test]
    fn edge_down_pose_has_no_bearing_polygon() {
        // A cube on an edge: the bearing locus is a line, so there is no
        // static margin whatever the drag — the same verdict the TS
        // stabilization gate reaches through its 4 mm² hull-area floor.
        let r = report_for(&rotate_x(&unit_cube_soup(), 30.0), 45.0);
        assert_eq!(r.bearing_edges, 0);
        assert_eq!(r.bearing_area_mm2, 0.0);
        assert_eq!(r.margin_mm, 0.0);
        // Underside facet (30°) plus the now-down-facing former -Y face (60°).
        assert_eq!(r.drag_faces, 4);
        assert!(
            (r.steep_band_share - 0.75).abs() < 0.05,
            "steep share {}",
            r.steep_band_share
        );
        // The pose carries real drag (100·0.5·2.5 + 100·0.866·4.33 ≈ 500 mm³)
        // but there is no edge to project it onto, so the worst-edge figure is
        // zero and the log must not read as "no drag".
        assert!((r.drag_moment_mm3 - 500.0).abs() < 2.0, "total {}", r.drag_moment_mm3);
        assert_eq!(r.worst_edge_drag_mm3, 0.0);
        assert_eq!(r.adhesion_ratio, 0.0);
        let line = r.to_log_line();
        assert!(line.contains("no bearing polygon"), "{line}");
        assert!(line.contains("drag 500mm³ over 4 faces"), "{line}");
        assert!(!line.contains("worst edge"), "{line}");
    }

    #[test]
    fn steeper_lean_is_all_steep_band_and_flatter_is_none() {
        let steep = report_for(&leaning_tower(20.0, 2.0, 3.0, 6.0, 60.0), 45.0);
        assert_eq!(steep.drag_faces, 2, "the slab underside only");
        assert!((steep.steep_band_share - 1.0).abs() < 1e-6);
        // The moment-weighted height sits above the faces' arithmetic mean
        // (t + h/2 = 5) and no higher than the top of the face (t + h = 8);
        // the underside is one quad split at z = t+h/3 and t+2h/3.
        assert!(
            steep.drag_height_mm > 5.0 && steep.drag_height_mm <= 6.0,
            "z* {}",
            steep.drag_height_mm
        );
        assert_eq!(steep.driver_heights_mm, vec![4.0, 6.0]);

        let flat = report_for(&leaning_tower(20.0, 2.0, 3.0, 6.0, 30.0), 45.0);
        assert_eq!(flat.drag_faces, 2);
        assert_eq!(
            flat.steep_band_share, 0.0,
            "30° is below the self-support angle"
        );
        assert!(flat.drag_moment_mm3 > 0.0);
    }

    #[test]
    fn same_footprint_taller_part_has_less_margin() {
        // The whole point of the report: the same drag face on a taller part
        // is a longer lever. The area threshold cannot tell these apart.
        // Analytic values for both, from the section (foot 20×2, slab 3 thick)
        // and the 60° underside: V = 580 / 760 mm³, d = 12.10 / 12.39 mm,
        // M = 300 / 960 mm³ → margin 23.4 / 9.8 mm.
        let short = report_for(&leaning_tower(20.0, 2.0, 3.0, 6.0, 60.0), 45.0);
        let tall = report_for(&leaning_tower(20.0, 2.0, 3.0, 12.0, 60.0), 45.0);
        assert!(
            (short.volume_mm3 - 580.0).abs() < 2.0,
            "volume {}",
            short.volume_mm3
        );
        assert!(
            (tall.volume_mm3 - 760.0).abs() < 2.0,
            "volume {}",
            tall.volume_mm3
        );
        // The worst edge is the one the drag pushes toward (−X), not the
        // nearest edge — the mass sits 12.1 mm inside it.
        assert!(
            (short.centroid_depth_mm - 12.10).abs() < 0.05,
            "{}",
            short.centroid_depth_mm
        );
        assert!(
            (tall.centroid_depth_mm - 12.39).abs() < 0.05,
            "{}",
            tall.centroid_depth_mm
        );
        assert!(
            (short.worst_edge_dir_deg - 180.0).abs() < 0.01,
            "{}",
            short.worst_edge_dir_deg
        );
        // The exposed edge line must describe the same edge the margin is
        // measured about: unit normal, pointing along `worst_edge_dir_deg`, and
        // the centroid's inward depth reproduces from it.
        let n = short.worst_edge_normal;
        assert!(
            (n[0] * n[0] + n[1] * n[1] - 1.0).abs() < 1e-4,
            "normal {n:?}"
        );
        let dir = n[1].atan2(n[0]).to_degrees().rem_euclid(360.0);
        assert!((dir - short.worst_edge_dir_deg).abs() < 0.01, "{dir}");
        let depth = (short.worst_edge_point_mm[0] - short.centroid_mm[0]) * n[0]
            + (short.worst_edge_point_mm[1] - short.centroid_mm[1]) * n[1];
        assert!(
            (depth - short.centroid_depth_mm).abs() < 1e-3,
            "depth {depth} vs {}",
            short.centroid_depth_mm
        );
        assert!(
            (short.drag_moment_mm3 - 300.0).abs() < 1.0,
            "{}",
            short.drag_moment_mm3
        );
        assert!(
            (tall.drag_moment_mm3 - 960.0).abs() < 1.0,
            "{}",
            tall.drag_moment_mm3
        );
        // The whole drag pushes one way and the worst edge faces it, so the
        // projected figure equals the total here.
        assert!(
            (short.worst_edge_drag_mm3 - 300.0).abs() < 1.0,
            "{}",
            short.worst_edge_drag_mm3
        );
        assert!(
            (tall.worst_edge_drag_mm3 - 960.0).abs() < 1.0,
            "{}",
            tall.worst_edge_drag_mm3
        );
        assert!(
            (short.margin_mm - 23.39).abs() < 0.3,
            "margin {}",
            short.margin_mm
        );
        // The adhesion side of the same pose: the patch's first moment about
        // the worst edge over the drag moment, A·d̄/M = 200·10/300. It is the
        // comparison that survives a leaning pose, where the gravity margin
        // goes negative: the patch centroid is always inside its own hull.
        assert!((short.contact_depth_mm - 10.0).abs() < 0.01, "{}", short.contact_depth_mm);
        assert!((tall.contact_depth_mm - 10.0).abs() < 0.01, "{}", tall.contact_depth_mm);
        assert!(
            (short.adhesion_ratio - 6.6667).abs() < 0.01,
            "ratio {}",
            short.adhesion_ratio
        );
        assert!(
            (tall.adhesion_ratio - 2.0833).abs() < 0.01,
            "ratio {}",
            tall.adhesion_ratio
        );
        assert!(tall.adhesion_ratio < short.adhesion_ratio);
        assert!(
            (tall.margin_mm - 9.81).abs() < 0.3,
            "margin {}",
            tall.margin_mm
        );
        assert!(tall.margin_mm < short.margin_mm);
        // Height is the live term: both carry the identical underside face.
        assert!(tall.drag_height_mm > short.drag_height_mm);
    }

    #[test]
    fn centroid_past_the_bearing_edge_has_negative_margin() {
        // Leaned far enough that the mass is no longer over the foot.
        let r = report_for(&leaning_tower(20.0, 2.0, 3.0, 100.0, 60.0), 45.0);
        assert!(r.centroid_mm[0] < 0.0, "centroid x {}", r.centroid_mm[0]);
        assert!(r.centroid_depth_mm < 0.0, "depth {}", r.centroid_depth_mm);
        assert!(r.margin_mm < 0.0, "margin {}", r.margin_mm);
    }

    #[test]
    fn steep_flat_region_carries_its_drag_moment_and_direction() {
        // A 60° quad, sized past the steep-flat area floor: it is a steep flat,
        // it leans, and its drag pushes along its own normal's XY direction.
        let side = STEEP_FLAT_MIN_AREA_MM2 * 0.6;
        let soup = big_quad_at(side, 60.0);
        let (regions, report) = overhang_and_stability_from_soup(&soup, 45.0, 0.25, false);
        let report = report.expect("report");
        assert_eq!(regions.len(), 1, "{regions:?}");
        let r = &regions[0];
        assert!(r.steep_flat, "came from the steep-flat pass");
        assert!(r.drag_moment_mm3 > 0.0, "moment {}", r.drag_moment_mm3);
        // The quad starts facing -Z and is rotated 60° about X, so its mean
        // normal's XY part points +Y (90°), not -Y.
        assert!((r.drag_dir_deg - 90.0).abs() < 1.0, "dir {}", r.drag_dir_deg);
        // The region's moment is the pose's whole moment here: one patch.
        // The region sums in f32, so the tolerance is set by its magnitude.
        assert!(
            (r.drag_moment_mm3 as f64 - report.drag_moment_mm3).abs() < 0.5,
            "region {} vs pose {}",
            r.drag_moment_mm3,
            report.drag_moment_mm3,
        );
        let line = region_moment_ranking(&regions, report.drag_moment_mm3, 4);
        assert!(line.starts_with("#0 steep 60°"), "{line}");
        assert!(line.contains("(100%)"), "{line}");
    }

    #[test]
    fn a_region_that_does_not_lean_carries_no_moment() {
        // A 30° quad is a plain overhang below the steep-flat band, and its
        // moment is what the pose total says it is.
        let (regions, report) = overhang_and_stability_from_soup(&quad_at(30.0), 45.0, 0.25, false);
        assert_eq!(regions.len(), 1);
        assert!(!regions[0].steep_flat, "30° is below the band");
        assert!(regions[0].drag_moment_mm3 > 0.0);
        assert!(
            (regions[0].drag_moment_mm3 as f64 - report.expect("report").drag_moment_mm3).abs()
                < 0.5
        );
    }

    #[test]
    fn empty_mesh_has_no_report() {
        assert!(compute_stability_report(&IndexedMesh::new(), 45.0, false).is_none());
    }

    #[test]
    fn stray_vertex_does_not_define_the_plate_plane() {
        // The signature of a real defective file: a 20 mm cube with two
        // zero-area triangles referencing one vertex 10 mm below it. The bbox
        // then reads 30.75 × 23.5 × 30.8 for a volume of exactly 20³, and the
        // contact band lands on the stray vertex alone — reporting a pose with
        // no contact at all. Degenerate faces must not decide where the part
        // touches the plate.
        let mut soup = unit_cube_soup();
        let stray = [40.0f32, 33.5, -10.0];
        for _ in 0..2 {
            // [v0, stray, stray] — zero area, zero volume, one new vertex.
            soup.extend_from_slice(&[0.0, 0.0, 0.0]);
            soup.extend_from_slice(&stray);
            soup.extend_from_slice(&stray);
        }
        let r = report_for(&soup, 45.0);
        assert_eq!(r.degenerate_faces, 2);
        assert!((r.volume_mm3 - 1000.0).abs() < 1e-3, "volume {}", r.volume_mm3);
        assert!((r.height_mm - 10.0).abs() < 1e-3, "height {}", r.height_mm);
        assert!((r.centroid_mm[2] - 5.0).abs() < 1e-3, "cz {}", r.centroid_mm[2]);
        // The cube's flat base is the bearing locus, not the stray vertex.
        assert_eq!(r.bearing_edges, 4);
        assert!((r.bearing_area_mm2 - 100.0).abs() < 0.01, "{}", r.bearing_area_mm2);
        assert!(r.margin_mm.is_infinite(), "margin {}", r.margin_mm);
        assert!(r.to_log_line().contains("2 degenerate faces ignored"), "{}", r.to_log_line());
    }

    #[test]
    fn open_shell_reports_no_volume_and_no_margin() {
        // A bare quad: nothing encloses a volume, so there is no mass to
        // restore anything. The centroid falls back to the bounding-box center
        // and the log says the shell is open rather than printing a number
        // that looks physical.
        let r = report_for(&quad_at(0.0), 45.0);
        assert!(
            r.signed_volume_mm3.abs() < 1e-6,
            "signed {}",
            r.signed_volume_mm3
        );
        assert_eq!(r.volume_mm3, 0.0);
        assert_eq!(r.margin_mm, 0.0);
        assert!((r.centroid_mm[0] - 5.0).abs() < 0.01);
        assert!((r.centroid_mm[1] - 5.0).abs() < 0.01);
        assert!(
            r.to_log_line().contains("inverted or open shell"),
            "{}",
            r.to_log_line()
        );
    }

    #[test]
    fn stability_log_line_names_the_margin_and_the_driver() {
        let r = report_for(&leaning_tower(20.0, 2.0, 3.0, 6.0, 60.0), 45.0);
        let line = r.to_log_line();
        // The whole line, so the calibration numbers stay where a reader of the
        // log expects them. Both verdicts carry their own constant: the gravity
        // margin its length L*, the adhesion ratio the dimensionless p/σ. Both
        // divisors are printed so the arithmetic can be checked by hand.
        // Gravity is labelled for what it is in a bottom-up machine — a
        // driving term, not a restoring margin — and carries its pressure so it
        // can be read against p.
        assert!(
            line.starts_with(
                "gravity lever 23.39mm · peel +25.2e-5MPa (gravity, driving the peel) · \
                 adhesion 6.667 (lifts iff p/σ > it) · volume 580.0mm³"
            ),
            "{line}"
        );
        assert!(line.contains("bearing 200.0mm² over 4 edges"), "{line}");
        // The centroid is world-absolute, so its height above the part's own
        // base is printed with it — the number to compare against height/2.
        // The tower's volume centroid sits at 2.2mm of its 8.0mm height (the
        // foot is heavy and low), so the pairing is readable without arithmetic.
        assert!(line.contains("[2.2 above the part's base]"), "{line}");
        assert!(line.contains("height 8.0mm"), "{line}");
        assert!(
            line.contains("worst edge 300mm³ dir 180° depth 12.10mm (contact 10.00mm)"),
            "{line}"
        );
        assert!(line.contains("drag 300mm³ over 2 faces (steep share 100%, z* 5.2mm)"), "{line}");
        assert!(line.contains("drivers z 4.0/6.0mm"), "{line}");
        // A part with no drag says so rather than printing a bogus margin.
        let flat = report_for(&unit_cube_soup(), 45.0).to_log_line();
        assert!(flat.contains("no down-facing drag"), "{flat}");
    }

    /// Extrude an outward-wound XZ boundary loop (`perimeter_ccw`) along `y ∈ [0, depth]`,
    /// capped at `y = 0` and `y = depth` with an explicit non-overlapping triangulation
    /// (`cap_tris` indices into `perimeter_ccw`, CCW in XZ) so concave shells stay
    /// strictly 2-manifold and watertight.
    fn manifold_prism(
        perimeter_ccw: &[(f32, f32)],
        cap_tris: &[[usize; 3]],
        depth: f32,
    ) -> Vec<f32> {
        let mut out = Vec::new();
        let n = perimeter_ccw.len();
        for i in 0..n {
            let p = perimeter_ccw[i];
            let q = perimeter_ccw[(i + 1) % n];
            let a = [p.0, 0.0, p.1];
            let b = [q.0, 0.0, q.1];
            let c = [q.0, depth, q.1];
            let d = [p.0, depth, p.1];
            for v in [a, c, b, a, d, c] {
                out.extend_from_slice(&v);
            }
        }
        for &[i0, i1, i2] in cap_tris {
            let p0 = perimeter_ccw[i0];
            let p1 = perimeter_ccw[i1];
            let p2 = perimeter_ccw[i2];
            for v in [
                // -Y cap (normal (0, -1, 0))
                [p0.0, 0.0, p0.1],
                [p1.0, 0.0, p1.1],
                [p2.0, 0.0, p2.1],
                // +Y cap (normal (0, +1, 0))
                [p0.0, depth, p0.1],
                [p2.0, depth, p2.1],
                [p1.0, depth, p1.1],
            ] {
                out.extend_from_slice(&v);
            }
        }
        out
    }

    #[test]
    fn single_connected_shell_two_disjoint_overhang_arms_stay_separate() {
        // Single watertight T-bar shell: a central stem with a 60° self-supporting
        // V-keel base rises to two horizontal downward-facing overhang arms at z = 15:
        //   left arm:  x ∈ [2, 12],  y ∈ [0, 8], z = 15 (80 mm², normal -Z)
        //   right arm: x ∈ [18, 28], y ∈ [0, 8], z = 15 (80 mm², normal -Z)
        // Both arms belong to ONE connected mesh shell connected via vertical walls
        // and the top crossbar, yet must remain two separate OverhangRegions.
        let section = [
            (15.0, 0.0),  // 0: V-keel apex
            (18.0, 5.2),  // 1: right keel shoulder (~60° > 45°, self-supporting)
            (18.0, 15.0), // 2: right inner stem corner
            (28.0, 15.0), // 3: right overhang arm tip (underside 2->3 is -Z)
            (28.0, 20.0), // 4: right top corner
            (18.0, 20.0), // 5: top split right
            (12.0, 20.0), // 6: top split left
            (2.0, 20.0),  // 7: left top corner
            (2.0, 15.0),  // 8: left overhang arm tip (underside 8->9 is -Z)
            (12.0, 15.0), // 9: left inner stem corner
            (12.0, 5.2),  // 10: left keel shoulder (~60° > 45°, self-supporting)
        ];
        let cap_tris = [
            [0, 1, 10], // V-keel
            [10, 1, 2], // stem quad
            [10, 2, 9],
            [8, 9, 6],  // left crossbar quad
            [8, 6, 7],
            [9, 2, 5],  // center crossbar quad
            [9, 5, 6],
            [2, 3, 4],  // right crossbar quad
            [2, 4, 5],
        ];
        let soup = manifold_prism(&section, &cap_tris, 8.0);
        let (mut regions, _) = overhang_and_stability_from_soup(&soup, 45.0, 0.25, false);
        assert_eq!(
            regions.len(),
            2,
            "disjoint overhang arms on one shell must not collapse: {regions:?}"
        );

        regions.sort_by(|a, b| a.xy_min[0].total_cmp(&b.xy_min[0]));
        let left = &regions[0];
        let right = &regions[1];

        assert!((left.area_mm2 - 80.0).abs() < 0.5, "left area {}", left.area_mm2);
        assert!((right.area_mm2 - 80.0).abs() < 0.5, "right area {}", right.area_mm2);

        let left_cx = 0.5 * (left.xy_min[0] + left.xy_max[0]);
        let right_cx = 0.5 * (right.xy_min[0] + right.xy_max[0]);
        assert!((left_cx - 7.0).abs() < 0.1, "left cx {left_cx}");
        assert!((right_cx - 23.0).abs() < 0.1, "right cx {right_cx}");
        assert!(left.xy_max[0] < right.xy_min[0], "footprints stay disjoint in X");

        assert!(!left.perimeter_loops.is_empty(), "left arm has closed perimeter");
        assert!(!right.perimeter_loops.is_empty(), "right arm has closed perimeter");
        assert!(
            left.perimeter_loops[0].iter().all(|p| p[0] >= 2.0 && p[0] <= 12.0),
            "left perimeter stays on left arm: {:?}",
            left.perimeter_loops
        );
        assert!(
            right.perimeter_loops[0].iter().all(|p| p[0] >= 18.0 && p[0] <= 28.0),
            "right perimeter stays on right arm: {:?}",
            right.perimeter_loops
        );
    }

    #[test]
    fn single_shell_vertically_stacked_ledges_preserve_distinct_surface_z() {
        // Single watertight F-bracket shell: vertical spine on x ∈ [0, 4] (with a
        // 60° self-supporting V-keel base) carrying two horizontal overhang ledges
        // overlapping in XY (x ∈ [4, 14], y ∈ [0, 8]) at Z = 10 mm and Z = 25 mm.
        let section = [
            (2.0, 0.0),   // 0: V-keel apex
            (4.0, 3.5),   // 1: right keel shoulder (~60.3° > 45°)
            (4.0, 10.0),  // 2: lower ledge root
            (14.0, 10.0), // 3: lower ledge tip (underside 2->3 at z = 10, -Z)
            (14.0, 14.0), // 4: lower ledge top tip
            (4.0, 14.0),  // 5: lower ledge top root (+Z)
            (4.0, 25.0),  // 6: upper ledge root
            (14.0, 25.0), // 7: upper ledge tip (underside 6->7 at z = 25, -Z)
            (14.0, 29.0), // 8: upper ledge top tip
            (4.0, 29.0),  // 9: top spine split
            (0.0, 29.0),  // 10: top-left spine
            (0.0, 25.0),  // 11: left spine at z=25
            (0.0, 14.0),  // 12: left spine at z=14
            (0.0, 10.0),  // 13: left spine at z=10
            (0.0, 3.5),   // 14: left keel shoulder (~60.3° > 45°)
        ];
        let cap_tris = [
            [0, 1, 14],   // V-keel
            [14, 1, 2],   // spine z 3.5..10
            [14, 2, 13],
            [13, 2, 5],   // spine z 10..14
            [13, 5, 12],
            [2, 3, 4],    // lower ledge z 10..14
            [2, 4, 5],
            [12, 5, 6],   // spine z 14..25
            [12, 6, 11],
            [11, 6, 9],   // spine z 25..29
            [11, 9, 10],
            [6, 7, 8],    // upper ledge z 25..29
            [6, 8, 9],
        ];
        let soup = manifold_prism(&section, &cap_tris, 8.0);
        let (mut regions, _) = overhang_and_stability_from_soup(&soup, 45.0, 0.25, false);
        assert_eq!(
            regions.len(),
            2,
            "stacked overhang ledges on one shell must stay separate: {regions:?}"
        );

        regions.sort_by(|a, b| a.min_z.total_cmp(&b.min_z));
        let lower = &regions[0];
        let upper = &regions[1];

        assert!((lower.min_z - 10.0).abs() < 1e-3, "lower min_z {}", lower.min_z);
        assert!((lower.max_z - 10.0).abs() < 1e-3, "lower max_z {}", lower.max_z);
        assert!((upper.min_z - 25.0).abs() < 1e-3, "upper min_z {}", upper.min_z);
        assert!((upper.max_z - 25.0).abs() < 1e-3, "upper max_z {}", upper.max_z);

        // Sample interior pixel (x = 9.0, y = 4.0) where both ledges overlap in XY.
        let sample_z = |r: &OverhangRegion, x: f32, y: f32| -> (u8, f32) {
            let f = &r.footprint;
            let col = (((x - f.origin_x) / f.px_mm) - 0.5).round() as usize;
            let row = (((y - f.origin_y) / f.px_mm) - 0.5).round() as usize;
            let idx = row * f.width as usize + col;
            (f.data[idx], f.surface_z[idx])
        };
        let (lo_on, lo_z) = sample_z(lower, 9.0, 4.0);
        let (hi_on, hi_z) = sample_z(upper, 9.0, 4.0);
        assert_eq!(lo_on, 1);
        assert_eq!(hi_on, 1);
        assert!((lo_z - 10.0).abs() < 1e-3, "lower surface_z {lo_z}");
        assert!((hi_z - 25.0).abs() < 1e-3, "upper surface_z {hi_z}");
    }

    #[test]
    fn nearby_coplanar_low_poly_facets_merge_across_narrow_bevel_gap() {
        // Two downward-facing low-poly triangles at Z=2.0 separated by 0.3 mm in X
        // (simulating a narrow self-supporting bevel or unwelded seam on a foot sole).
        let soup = vec![
            0.0, 0.0, 2.0, 0.0, 4.0, 2.0, 2.0, 0.0, 2.0,
            2.3, 0.0, 2.2, 2.3, 4.0, 2.2, 4.3, 0.0, 2.2,
        ];
        let (regions, _) = overhang_and_stability_from_soup(&soup, 45.0, 0.25, false);
        assert_eq!(
            regions.len(),
            1,
            "nearby coplanar facets on the same sole should merge: {regions:?}"
        );
    }

    #[test]
    fn narrow_overhang_rim_preserves_valid_inset_perimeter_loop() {
        // Single watertight shell with a narrow 0.35 mm downward-facing flat rim
        // (x in [0.0, 0.35], y in [0.0, 8.0], z = 10.0) attached above
        // self-supporting vertical / 60-deg walls.
        let section = [
            (2.35, 0.0),  // 0: V-keel apex
            (4.35, 3.5),  // 1: right keel shoulder (~60.3 deg > 45 deg)
            (4.35, 14.0), // 2: top right
            (0.0, 14.0),  // 3: top left
            (0.0, 10.0),  // 4: narrow rim outer edge (underside 4->5 is -Z at z=10)
            (0.35, 10.0), // 5: narrow rim inner corner
            (0.35, 3.5),  // 6: left keel shoulder (~60.3 deg > 45 deg)
        ];
        let cap_tris = [
            [0, 1, 6],
            [6, 1, 2],
            [6, 2, 5],
            [5, 2, 3],
            [5, 3, 4],
        ];
        let soup = manifold_prism(&section, &cap_tris, 8.0);
        let (regions, _) = overhang_and_stability_from_soup(&soup, 45.0, 0.25, false);
        assert_eq!(regions.len(), 1, "single narrow rim overhang region: {regions:?}");
        let region = &regions[0];
        assert!(
            !region.perimeter_loops.is_empty(),
            "narrow 0.35 mm rim must preserve a non-empty perimeter loop"
        );
        for lp in &region.perimeter_loops {
            assert!(!lp.is_empty());
            for pt in lp {
                assert!(
                    pt[0] > 0.0 && pt[0] < 0.35 && pt[0] >= 0.05 && pt[0] <= 0.30,
                    "loop point x={} must sit inset inside [0.05..0.30] (> 0.0 and < 0.35)",
                    pt[0]
                );
            }
        }
    }

    #[test]
    fn small_chamfer_on_rising_wall_is_filtered_as_self_supporting() {
        // 0.6 mm horizontal run × 4.0 mm long chamfer at 35° from horizontal
        // (anchored at x = 0.6 to a rising wall below). Threshold at 35° is 0.90 mm.
        let dz = 0.6_f32 * 35.0_f32.to_radians().tan();
        let section = [
            (2.6, 0.0),         // 0: V-keel apex
            (4.6, 3.5),         // 1: right keel shoulder (~60 deg)
            (4.6, 14.0),        // 2: top right
            (0.0, 14.0),        // 3: top left
            (0.0, 10.0 + dz),   // 4: chamfer outer edge
            (0.6, 10.0),        // 5: chamfer inner anchor on rising wall
            (0.6, 3.5),         // 6: left keel shoulder (~60 deg)
        ];
        let cap_tris = [
            [0, 1, 6],
            [6, 1, 2],
            [6, 2, 5],
            [5, 2, 3],
            [5, 3, 4],
        ];
        let soup = manifold_prism(&section, &cap_tris, 4.0);
        let (regions, _) = overhang_and_stability_from_soup(&soup, 45.0, 0.25, false);
        assert!(
            regions.is_empty(),
            "short 0.6 mm chamfer at 35° should be filtered as self-supporting: {regions:?}"
        );
    }

    #[test]
    fn micro_overhang_facet_is_filtered() {
        // Isolated 0.2 mm × 0.2 mm downward triangle (projected area 0.02 mm²).
        let soup = vec![
            0.0_f32, 0.0, 5.0,
            0.0, 0.2, 5.0,
            0.2, 0.0, 5.0,
        ];
        let (regions, _) = overhang_and_stability_from_soup(&soup, 45.0, 0.25, false);
        assert!(
            regions.is_empty(),
            "sub-tip 0.02 mm² overhang facet should be filtered: {regions:?}"
        );
    }

    #[test]
    fn degenerate_needle_overhang_sliver_is_filtered() {
        // Long thin downward needle: span 2.0 mm, width 0.01 mm -> projected area 0.01 mm² (< 0.02 mm²).
        let soup = vec![
            0.0_f32, 0.0, 5.0,
            0.0, 0.01, 5.0,
            2.0, 0.0, 5.0,
        ];
        let (regions, _) = overhang_and_stability_from_soup(&soup, 45.0, 0.25, false);
        assert!(
            regions.is_empty(),
            "degenerate needle sliver (< 0.02 mm²) should be filtered: {regions:?}"
        );
    }

    #[test]
    fn buried_sub_box_overhang_is_filtered() {
        let mut soup = unit_cube_soup();
        // Smaller closed box [2..8] × [2..8] × [3..7] completely inside unit_cube_soup [0..10]³
        let v: [[f32; 3]; 8] = [
            [2.0, 2.0, 3.0],
            [8.0, 2.0, 3.0],
            [8.0, 8.0, 3.0],
            [2.0, 8.0, 3.0],
            [2.0, 2.0, 7.0],
            [8.0, 2.0, 7.0],
            [8.0, 8.0, 7.0],
            [2.0, 8.0, 7.0],
        ];
        let tris: [[usize; 3]; 12] = [
            [0, 3, 2], [0, 2, 1],
            [4, 5, 6], [4, 6, 7],
            [0, 5, 4], [0, 1, 5],
            [3, 7, 6], [3, 6, 2],
            [0, 4, 7], [0, 7, 3],
            [1, 6, 5], [1, 2, 6],
        ];
        for t in tris {
            for &i in &t {
                soup.extend_from_slice(&v[i]);
            }
        }
        let (regions, _) = overhang_and_stability_from_soup(&soup, 45.0, 0.25, false);
        assert_eq!(
            regions.len(),
            1,
            "buried sub-box bottom at Z=3 must be filtered, leaving only outer bottom: {regions:?}"
        );
        assert!((regions[0].min_z - 0.0).abs() < 1e-4);
    }

    #[test]
    fn enclosed_thin_air_gap_overhang_is_filtered() {
        let box_soup = |x0: f32, y0: f32, z0: f32, x1: f32, y1: f32, z1: f32| -> Vec<f32> {
            let v = [
                [x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
                [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1],
            ];
            let tris = [
                [0, 3, 2], [0, 2, 1],
                [4, 5, 6], [4, 6, 7],
                [0, 5, 4], [0, 1, 5],
                [3, 7, 6], [3, 6, 2],
                [0, 4, 7], [0, 7, 3],
                [1, 6, 5], [1, 2, 6],
            ];
            let mut out = Vec::new();
            for t in tris {
                for i in t {
                    out.extend_from_slice(&v[i]);
                }
            }
            out
        };
        // Wave B2-Fix6 (Option 5A):
        // 1) Sub-layer (< 1 slice layer, <= 0.045 mm @ 0.05 mm layers) cure-bleed slit
        //    is filtered even when sides are open because resin UV bleed fuses it solid.
        let mut bleed_soup = box_soup(0.0, 0.0, 0.0, 4.0, 4.0, 2.0);
        bleed_soup.extend(box_soup(0.0, 0.0, 2.035, 4.0, 4.0, 4.0));
        let (bleed_regions, _) = overhang_and_stability_from_soup(&bleed_soup, 45.0, 0.25, false);
        assert_eq!(
            bleed_regions.len(),
            1,
            "0.035 mm sub-layer cure-bleed ceiling at Z=2.035 must be filtered, leaving only Z=0 bottom: {bleed_regions:?}"
        );
        assert!((bleed_regions[0].min_z - 0.0).abs() < 1e-4);

        // 2) Truly enclosed 0.13 mm thin air pocket surrounded on all 8 lateral azimuths
        //    within 1.5 mm by enclosing walls must still be filtered as unreachable.
        let mut enclosed_soup = box_soup(0.0, 0.0, 0.0, 4.0, 4.0, 2.0);
        enclosed_soup.extend(box_soup(1.35, 1.35, 2.13, 2.65, 2.65, 4.0));
        // Four perimeter rim walls enclosing [1.35..2.65] x [1.35..2.65] within <= 1.39 mm of both triangle centroids.
        enclosed_soup.extend(box_soup(0.0, 0.0, 2.0, 1.30, 4.0, 4.0));
        enclosed_soup.extend(box_soup(2.70, 0.0, 2.0, 4.0, 4.0, 4.0));
        enclosed_soup.extend(box_soup(1.30, 0.0, 2.0, 2.70, 1.30, 4.0));
        enclosed_soup.extend(box_soup(1.30, 2.70, 2.0, 2.70, 4.0, 4.0));
        let (enclosed_regions, _) = overhang_and_stability_from_soup(&enclosed_soup, 45.0, 0.25, false);
        assert!(
            enclosed_regions.iter().all(|r| (r.min_z - 2.13).abs() > 1e-3),
            "0.13 mm thin air-gap ceiling enclosed by 4 perimeter walls must be filtered: {enclosed_regions:?}"
        );

        // 3) Open-sided 0.098 mm (2-layer) and 0.24 mm (5-layer) cape-over-shoulder gaps
        //    with lateral air escape within 1.5 mm must be KEPT so side branches/tips can support them.
        for &gap_z in &[2.098_f32, 2.24_f32] {
            let mut cape_soup = box_soup(0.0, 0.0, 0.0, 4.0, 4.0, 2.0);
            cape_soup.extend(box_soup(1.0, 1.0, gap_z, 3.0, 3.0, 4.0));
            let (cape_regions, _) = overhang_and_stability_from_soup(&cape_soup, 45.0, 0.25, false);
            assert!(
                cape_regions.iter().any(|r| (r.min_z - gap_z).abs() < 1e-3),
                "open-sided {:.3} mm cape-over-shoulder overhang at Z={gap_z} must be kept: {cape_regions:?}",
                gap_z - 2.0
            );
        }
    }

    #[test]
    fn open_side_ledge_above_floor_is_kept() {
        let box_soup = |x0: f32, y0: f32, z0: f32, x1: f32, y1: f32, z1: f32| -> Vec<f32> {
            let v = [
                [x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0],
                [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1],
            ];
            let tris = [
                [0, 3, 2], [0, 2, 1],
                [4, 5, 6], [4, 6, 7],
                [0, 5, 4], [0, 1, 5],
                [3, 7, 6], [3, 6, 2],
                [0, 4, 7], [0, 7, 3],
                [1, 6, 5], [1, 2, 6],
            ];
            let mut out = Vec::new();
            for t in tris {
                for i in t {
                    out.extend_from_slice(&v[i]);
                }
            }
            out
        };
        // Narrow pedestal [1.9..2.1] at Z=[0..2.0], wide overhang [0..4] at Z=[2.25..4.0]
        // Side-angled rays miss the narrow pedestal -> open-side overhang stays kept.
        let mut soup = box_soup(1.9, 1.9, 0.0, 2.1, 2.1, 2.0);
        soup.extend(box_soup(0.0, 0.0, 2.25, 4.0, 4.0, 4.0));
        let (regions, _) = overhang_and_stability_from_soup(&soup, 45.0, 0.25, false);
        assert!(
            regions.iter().any(|r| (r.min_z - 2.25).abs() < 1e-3),
            "open-side overhang at Z=2.25 must be kept: {regions:?}"
        );
    }

    // --- scans on the native mesh store ------------------------------------

    fn store_soup(owner: &str, soup: &[f32]) -> String {
        use crate::mesh_store::{self, Entry, Owner};
        let bytes = soup.iter().flat_map(|v| v.to_le_bytes()).collect();
        mesh_store::global().put(Owner::Frontend(owner.to_string()), Entry::Soup(bytes))
    }

    fn scan_stored(mesh_id: String) -> Result<OverhangScan, String> {
        tauri::async_runtime::block_on(scan_overhangs_staged(mesh_id, 45.0, 0.5, None, None))
    }

    /// What a scan found, without the perimeter loops, whose starting vertex varies from run
    /// to run: each region's sorted triangle ids and its area.
    fn region_json(regions: &[OverhangRegion]) -> serde_json::Value {
        regions
            .iter()
            .map(|region| {
                let mut ids = region.triangle_ids.clone();
                ids.sort_unstable();
                serde_json::json!({ "ids": ids, "area": region.area_mm2 })
            })
            .collect()
    }

    #[test]
    fn overhang_scans_on_two_stored_meshes_never_see_each_other() {
        let upright = unit_cube_soup();
        let tilted: Vec<f32> = rotate_x(&unit_cube_soup(), 30.0)
            .iter()
            .map(|v| v * 2.0)
            .collect();
        let expected = [&upright, &tilted]
            .map(|soup| region_json(&overhang_and_stability_from_soup(soup, 45.0, 0.5, false).0));
        assert_ne!(
            expected[0], expected[1],
            "the two meshes must scan differently"
        );

        let threads: Vec<_> = (0..8)
            .map(|i| {
                let soup = if i % 2 == 0 {
                    upright.clone()
                } else {
                    tilted.clone()
                };
                std::thread::spawn(move || {
                    let id = store_soup("overhang-isolation", &soup);
                    (i % 2, region_json(&scan_stored(id).unwrap().regions))
                })
            })
            .collect();
        for thread in threads {
            let (which, regions) = thread.join().unwrap();
            assert_eq!(regions, expected[which]);
        }
    }

    #[test]
    fn small_spike_patch_clamps_coplanar_z_merge_while_broad_sole_merges() {
        // 1) Broad 4x4 mm triangle (8.0 mm²) at z=2.0 + small 0.5x0.5 mm blunt spike patch
        //    (0.125 mm² < 2.0 mm²) at z=1.4 (deltaZ=0.60 > 0.35, within 0.3 mm XY) -> stay separate.
        let split_soup = vec![
            0.0, 0.0, 2.0,   0.0, 4.0, 2.0,   4.0, 0.0, 2.0,
            4.3, 0.0, 1.4,   4.3, 0.5, 1.4,   4.8, 0.0, 1.4,
        ];
        let (split_regions, _) = overhang_and_stability_from_soup(&split_soup, 45.0, 0.25, false);
        assert_eq!(
            split_regions.len(),
            2,
            "small <2.0 mm² patch must clamp Z merge to 0.35 mm and remain separate: {split_regions:?}"
        );

        // 2) Two broad >=2.0 mm² patches (3.125 mm² each) separated by deltaZ=0.80 <= 1.50 -> still merge.
        let merge_soup = vec![
            0.0, 0.0, 2.0,   0.0, 2.5, 2.0,   2.5, 0.0, 2.0,
            2.8, 0.0, 2.8,   2.8, 2.5, 2.8,   5.3, 0.0, 2.8,
        ];
        let (merged_regions, _) = overhang_and_stability_from_soup(&merge_soup, 45.0, 0.25, false);
        assert_eq!(
            merged_regions.len(),
            1,
            "broad >=2.0 mm² coplanar patches keep 1.5 mm Z merge: {merged_regions:?}"
        );
    }

    /// Downward-facing quad spanning `x ∈ [x0, x1]`, `y ∈ [y0, y1]` with linear Z from `z0` at `y0` to `z1` at `y1`.
    fn push_down_quad(soup: &mut Vec<f32>, x0: f32, x1: f32, y0: f32, y1: f32, z0: f32, z1: f32) {
        let p00 = [x0, y0, z0];
        let p10 = [x1, y0, z0];
        let p11 = [x1, y1, z1];
        let p01 = [x0, y1, z1];
        for v in [p00, p01, p11, p00, p11, p10] {
            soup.extend_from_slice(&v);
        }
    }

    #[test]
    fn an_overhang_scan_consumes_its_stored_soup() {
        let id = store_soup("overhang-consumes", &unit_cube_soup());
        scan_stored(id.clone()).unwrap();
        let err = scan_stored(id).unwrap_err();
        assert!(err.starts_with("mesh-store/unknown"), "{err}");
    }

    #[test]
    fn an_overhang_scan_on_the_wrong_id_says_why() {
        use crate::mesh_store::{self, Entry, Owner};
        let store = mesh_store::global();
        let buffer = store.put(
            Owner::Frontend("overhang-errors".into()),
            Entry::Buffer(vec![0; 36]),
        );
        let err = scan_stored(buffer.clone()).unwrap_err();
        assert!(err.starts_with("mesh-store/wrong_kind"), "{err}");
        assert!(
            store.read_bytes(&buffer).is_ok(),
            "a failed take leaves the entry"
        );

        let ragged = store_soup("overhang-errors", &[0.0; 10]);
        let err = scan_stored(ragged).unwrap_err();
        assert!(err.contains("9 floats per triangle"), "{err}");
    }

    #[test]
    fn small_bevel_facet_merges_with_same_z_sloped_sole_while_stepped_spike_stays_separate() {
        // 12 mm² gently sloped underside (z = 2.00..2.90, normal near (0, 0.25, -0.968)).
        let mut sole_and_bevel = Vec::new();
        push_down_quad(&mut sole_and_bevel, 0.0, 3.333, 0.0, 3.486, 2.00, 2.90);
        // Adjacent 0.5 mm² bevel facet (0.167 mm X gap <= 0.5 mm, z = 2.05..2.20, inter_z_gap = 0.0 <= 0.35,
        // even though merged_z_span = 0.90 > 0.35).
        push_down_quad(&mut sole_and_bevel, 3.50, 4.50, 0.20, 0.677, 2.05, 2.20);

        let (merged_sole_regions, _) =
            overhang_and_stability_from_soup(&sole_and_bevel, 45.0, 0.25, false);
        assert_eq!(
            merged_sole_regions.len(),
            1,
            "0.5 mm² bevel with inter_z_gap=0.0 must merge into 12 mm² sloped sole: {merged_sole_regions:?}"
        );

        // Add stepped 0.5 mm² spike cap (0.20 mm X gap <= 0.5 mm, z = 1.40..1.50, inter_z_gap = 0.50 > 0.35).
        let mut with_spike = sole_and_bevel;
        push_down_quad(&mut with_spike, -1.20, -0.20, 0.0, 0.49, 1.40, 1.50);

        let (mut regions, _) = overhang_and_stability_from_soup(&with_spike, 45.0, 0.25, false);
        assert_eq!(
            regions.len(),
            2,
            "bevel must merge with sole (1) while stepped spike stays separate (2): {regions:?}"
        );
        regions.sort_by(|a, b| a.min_z.total_cmp(&b.min_z));
        assert!((regions[0].area_mm2 - 0.5).abs() < 0.05);
        assert!((regions[0].max_z - 1.50).abs() < 1e-3);
        assert!((regions[1].area_mm2 - 12.5).abs() < 0.1);
        assert!((regions[1].min_z - 2.00).abs() < 1e-3);
        assert!((regions[1].max_z - 2.90).abs() < 1e-3);
    }

    #[test]
    fn overhang_coplanar_merge_is_permutation_invariant_across_split_sole_and_step() {
        let mut g0_sole_a = Vec::new();
        push_down_quad(&mut g0_sole_a, 0.0, 2.0, 0.0, 2.993, 2.00, 2.20);

        let mut g1_sole_b = Vec::new();
        push_down_quad(&mut g1_sole_b, 2.3, 4.3, 0.0, 2.993, 2.65, 2.85);

        let mut g2_small = Vec::new();
        push_down_quad(&mut g2_small, -0.7, -0.2, 0.0, 0.995, 2.05, 2.15);

        let mut soup_201 = Vec::new();
        soup_201.extend_from_slice(&g2_small);
        soup_201.extend_from_slice(&g0_sole_a);
        soup_201.extend_from_slice(&g1_sole_b);

        let mut soup_012 = Vec::new();
        soup_012.extend_from_slice(&g0_sole_a);
        soup_012.extend_from_slice(&g1_sole_b);
        soup_012.extend_from_slice(&g2_small);

        let (regions_201, _) = overhang_and_stability_from_soup(&soup_201, 45.0, 0.25, false);
        assert_eq!(
            regions_201.len(),
            1,
            "[G2_small, G0_soleA, G1_soleB] must produce 1 merged region: {regions_201:?}"
        );

        let (regions_012, _) = overhang_and_stability_from_soup(&soup_012, 45.0, 0.25, false);
        assert_eq!(
            regions_012.len(),
            1,
            "[G0_soleA, G1_soleB, G2_small] must produce 1 merged region: {regions_012:?}"
        );
        assert!((regions_201[0].area_mm2 - 12.5).abs() < 0.1);
        assert!((regions_012[0].area_mm2 - 12.5).abs() < 0.1);
    }

    #[test]
    fn lifted_box_has_no_direct_plate_bearing_unless_grounded_to_plate() {
        // Translate unit_cube_soup (z in [0, 10]) upward by +5 mm -> z in [5, 15].
        let mut lifted_soup = unit_cube_soup();
        for chunk in lifted_soup.chunks_exact_mut(3) {
            chunk[2] += 5.0;
        }
        let mesh = IndexedMesh::from_triangle_soup(&lifted_soup, 1e-5);

        let lifted = compute_stability_report(&mesh, 45.0, false).expect("lifted report");
        assert_eq!(
            lifted.bearing_edges, 0,
            "lifted box z in [5,15] must have 0 direct plate bearing edges"
        );
        assert_eq!(
            lifted.bearing_area_mm2, 0.0,
            "lifted box z in [5,15] must have 0 direct plate bearing area"
        );

        let dropped = compute_stability_report_with_plate(&mesh, 45.0, false, 0.0, true)
            .expect("dropped report");
        assert_eq!(dropped.bearing_edges, 4);
        assert!((dropped.bearing_area_mm2 - 100.0).abs() < 0.01);
    }

    #[test]
    fn n1_cantilever_standoff_distinguishes_backed_brow_ledge_from_unbacked_chin() {
        use dragonfruit_islands::model::GridRef;
        use dragonfruit_islands::rle::rle_encode;

        // Backing grid: 40x40 mm centered at (0, 0), px_mm = 0.05 mm (800x800 px), 60 layers (h = 0.05 mm -> z in [0, 3.0]).
        let px_mm = 0.05_f64;
        let w = 400_i32; // [-10, +10] mm
        let h = 400_i32; // [-10, +10] mm
        let grid = GridRef {
            origin_x: -10.0,
            origin_z: -10.0, // mask_y = -world_y -> world_y in [-10, +10]
            width: w,
            height: h,
            px_mm,
        };
        let layer_height_mm = 0.05_f64;
        let bbox_min_z = 0.0_f64;

        // Solid Ø14 mm cylinder (R = 7.0 mm) centered at (0, 0) on every slice.
        let mut cyl_dense = vec![0u8; (w * h) as usize];
        for row in 0..h {
            for col in 0..w {
                let (wx, wy) = grid.pixel_center_to_world_xy(col as f64, row as f64);
                if wx * wx + wy * wy <= 7.0 * 7.0 {
                    cyl_dense[(row * w + col) as usize] = 1;
                }
            }
        }
        let cyl_mask = rle_encode(&cyl_dense, w, h);
        let masks = vec![cyl_mask; 60];

        // 1) 5.0 x 0.55 mm curved brow ledge wrapping the Ø14 mm cylinder below (z = 2.0 mm):
        //    arc θ ∈ [-20°, +20°] (~4.9 mm arc length), radial depth 0.55 mm (r ∈ [6.75, 7.30]).
        let mut brow_soup = Vec::new();
        let segs = 12usize;
        let a0 = -20.0_f32.to_radians();
        let a1 = 20.0_f32.to_radians();
        let r_in = 6.75_f32;
        let r_out = 7.30_f32;
        for s in 0..segs {
            let t0 = a0 + (a1 - a0) * (s as f32 / segs as f32);
            let t1 = a0 + (a1 - a0) * ((s + 1) as f32 / segs as f32);
            let p00 = [r_in * t0.cos(), r_in * t0.sin(), 2.0];
            let p10 = [r_out * t0.cos(), r_out * t0.sin(), 2.0];
            let p11 = [r_out * t1.cos(), r_out * t1.sin(), 2.0];
            let p01 = [r_in * t1.cos(), r_in * t1.sin(), 2.0];
            // Winding order for -Z normal: (p00, p01, p11) and (p00, p11, p10)
            for v in [p00, p01, p11, p00, p11, p10] {
                brow_soup.extend_from_slice(&v);
            }
        }
        let brow_mesh = IndexedMesh::from_triangle_soup(&brow_soup, 1e-5);
        let mut brow_regions = classify_overhangs(&brow_mesh, 45.0, 0.25);
        assert_eq!(brow_regions.len(), 1);
        assert!(brow_regions[0].max_cantilever_standoff_mm.is_none());
        assert!(brow_regions[0].core_backed_fraction.is_none());

        compute_overhang_cantilever_standoffs(
            &mut brow_regions,
            &masks,
            &grid,
            bbox_min_z,
            layer_height_mm,
        );
        let brow_standoff = brow_regions[0]
            .max_cantilever_standoff_mm
            .expect("brow standoff populated");
        let brow_backed = brow_regions[0]
            .core_backed_fraction
            .expect("brow core_backed_fraction populated");
        assert!(
            brow_standoff <= 0.65,
            "5.0x0.55 mm backed brow ledge standoff {brow_standoff} mm must be <= 0.65 mm"
        );
        assert!(
            brow_backed >= 0.95,
            "backed brow ledge core_backed_fraction {brow_backed} must be >= 0.95"
        );

        // 2) 2.4 mm unbacked chin cantilever extending to x = 9.4 mm (2.4 mm past R=7.0 cylinder):
        let mut chin_soup = Vec::new();
        push_down_quad(&mut chin_soup, 7.0, 9.4, -1.0, 1.0, 2.0, 2.0);
        let chin_mesh = IndexedMesh::from_triangle_soup(&chin_soup, 1e-5);
        let mut chin_regions = classify_overhangs(&chin_mesh, 45.0, 0.25);
        assert_eq!(chin_regions.len(), 1);

        compute_overhang_cantilever_standoffs(
            &mut chin_regions,
            &masks,
            &grid,
            bbox_min_z,
            layer_height_mm,
        );
        let chin_standoff = chin_regions[0]
            .max_cantilever_standoff_mm
            .expect("chin standoff populated");
        let chin_backed = chin_regions[0]
            .core_backed_fraction
            .expect("chin core_backed_fraction populated");
        assert!(
            chin_standoff >= 1.8,
            "2.4 mm unbacked chin standoff {chin_standoff} mm must be >= 1.8 mm"
        );
        assert!(
            chin_backed < 0.60,
            "2.4 mm unbacked chin core_backed_fraction {chin_backed} must be low (< 0.60)"
        );

        // 3) 0.35 mm flat 0° shelf (r_in = 6.80, r_out = 7.35 against R = 7.0 solid cylinder):
        let mut shelf_soup = Vec::new();
        let shelf_r_in = 6.80_f32;
        let shelf_r_out = 7.35_f32;
        for s in 0..segs {
            let t0 = a0 + (a1 - a0) * (s as f32 / segs as f32);
            let t1 = a0 + (a1 - a0) * ((s + 1) as f32 / segs as f32);
            let p00 = [shelf_r_in * t0.cos(), shelf_r_in * t0.sin(), 2.0];
            let p10 = [shelf_r_out * t0.cos(), shelf_r_out * t0.sin(), 2.0];
            let p11 = [shelf_r_out * t1.cos(), shelf_r_out * t1.sin(), 2.0];
            let p01 = [shelf_r_in * t1.cos(), shelf_r_in * t1.sin(), 2.0];
            for v in [p00, p01, p11, p00, p11, p10] {
                shelf_soup.extend_from_slice(&v);
            }
        }
        let shelf_mesh = IndexedMesh::from_triangle_soup(&shelf_soup, 1e-5);
        let mut shelf_regions = classify_overhangs(&shelf_mesh, 45.0, 0.25);
        assert_eq!(shelf_regions.len(), 1);
        compute_overhang_cantilever_standoffs(
            &mut shelf_regions,
            &masks,
            &grid,
            bbox_min_z,
            layer_height_mm,
        );
        let shelf_standoff = shelf_regions[0]
            .max_cantilever_standoff_mm
            .expect("shelf standoff populated");
        let shelf_backed = shelf_regions[0]
            .core_backed_fraction
            .expect("shelf core_backed_fraction populated");
        assert!(
            shelf_standoff <= 0.38,
            "0.35 mm flat shelf standoff {shelf_standoff} mm must be <= 0.38 mm"
        );
        assert!(
            shelf_backed >= 0.95,
            "0.35 mm flat shelf core_backed_fraction {shelf_backed} must be >= 0.95"
        );
    }

    #[test]
    fn o9_1_cantilever_standoff_rejects_sphere_dome_and_tilted_sole_as_unbacked() {
        use dragonfruit_islands::model::GridRef;
        use dragonfruit_islands::rle::rle_encode;

        // 1) Solid 30 mm sphere (R = 15 mm, centered at (0, 0, 20), z_min = 5.0 mm).
        let px_mm = 0.20_f64;
        let w = 180_i32; // [-18, +18] mm
        let h = 180_i32; // [-18, +18] mm
        let grid = GridRef {
            origin_x: -18.0,
            origin_z: -18.0,
            width: w,
            height: h,
            px_mm,
        };
        let layer_height_mm = 0.05_f64;
        let bbox_min_z = 5.0_f64;
        let r_sphere = 15.0_f64;
        let cz = 20.0_f64;

        // Build slice masks for z in [5.0, 12.0] (140 layers; 45° cap ends at z ≈ 9.39 mm).
        let num_layers = 140usize;
        let mut sphere_masks = Vec::with_capacity(num_layers);
        for l in 0..num_layers {
            let z = bbox_min_z + (l as f64 + 0.5) * layer_height_mm;
            let dz = z - cz;
            let r2 = (r_sphere * r_sphere - dz * dz).max(0.0);
            let mut dense = vec![0u8; (w * h) as usize];
            if r2 > 0.0 {
                for row in 0..h {
                    for col in 0..w {
                        let (wx, wy) = grid.pixel_center_to_world_xy(col as f64, row as f64);
                        if wx * wx + wy * wy <= r2 {
                            dense[(row * w + col) as usize] = 1;
                        }
                    }
                }
            }
            sphere_masks.push(rle_encode(&dense, w, h));
        }

        // Build UV-sphere mesh (lower hemisphere + cap) so classify_overhangs extracts the 45° dome.
        let mut sphere_soup = Vec::new();
        let lat_segs = 32usize;
        let lon_segs = 48usize;
        for i in 0..lat_segs {
            let phi0 = std::f32::consts::PI * (i as f32 / lat_segs as f32);
            let phi1 = std::f32::consts::PI * ((i + 1) as f32 / lat_segs as f32);
            for j in 0..lon_segs {
                let th0 = 2.0 * std::f32::consts::PI * (j as f32 / lon_segs as f32);
                let th1 = 2.0 * std::f32::consts::PI * ((j + 1) as f32 / lon_segs as f32);
                let pt = |phi: f32, th: f32| -> [f32; 3] {
                    let r = 15.0_f32;
                    [
                        r * phi.sin() * th.cos(),
                        r * phi.sin() * th.sin(),
                        20.0 - r * phi.cos(),
                    ]
                };
                let p00 = pt(phi0, th0);
                let p10 = pt(phi1, th0);
                let p11 = pt(phi1, th1);
                let p01 = pt(phi0, th1);
                // Outward normal: at phi=0 (south pole z=5), normal is (0, 0, -1).
                if i > 0 {
                    for v in [p00, p01, p11] {
                        sphere_soup.extend_from_slice(&v);
                    }
                }
                if i + 1 < lat_segs {
                    for v in [p00, p11, p10] {
                        sphere_soup.extend_from_slice(&v);
                    }
                }
            }
        }
        let sphere_mesh = IndexedMesh::from_triangle_soup(&sphere_soup, 1e-4);
        let mut sphere_regions = classify_overhangs(&sphere_mesh, 45.0, 0.25);
        assert!(!sphere_regions.is_empty(), "sphere must have 45° overhang region");
        compute_overhang_cantilever_standoffs(
            &mut sphere_regions,
            &sphere_masks,
            &grid,
            bbox_min_z,
            layer_height_mm,
        );
        let sphere_reg = sphere_regions
            .iter()
            .max_by(|a, b| a.area_mm2.total_cmp(&b.area_mm2))
            .unwrap();
        let sphere_standoff = sphere_reg.max_cantilever_standoff_mm.expect("sphere standoff");
        let sphere_backed = sphere_reg.core_backed_fraction.expect("sphere backed");
        assert!(
            sphere_backed <= 0.05,
            "30 mm sphere core_backed_fraction {sphere_backed} must be <= 0.05"
        );
        assert!(
            sphere_standoff >= 2.5,
            "30 mm sphere max_cantilever_standoff_mm {sphere_standoff} must be >= 2.5"
        );

        // 2) 20° tilted 36 x 14 mm sole slab (thickness 8 mm, heel at x=-18, z_min=5.0 mm).
        let tilt = 20.0_f64.to_radians();
        let cos_t = tilt.cos();
        let sin_t = tilt.sin();
        let sole_px = 0.25_f64;
        let sw = 180_i32; // [-22.5, +22.5] mm
        let sh = 100_i32; // [-12.5, +12.5] mm
        let sole_grid = GridRef {
            origin_x: -22.5,
            origin_z: -12.5,
            width: sw,
            height: sh,
            px_mm: sole_px,
        };
        let sole_min_z = 5.0_f64;
        // Local box: u in [0, 36], v in [-7, 7], w in [0, 8].
        // World: x = -18 + u*cos_t - w*sin_t, y = v, z = 5.0 + u*sin_t + w*cos_t.
        let sole_layers = 320usize; // up to z = 21.0 mm
        let mut sole_masks = Vec::with_capacity(sole_layers);
        for l in 0..sole_layers {
            let z = sole_min_z + (l as f64 + 0.5) * layer_height_mm;
            let mut dense = vec![0u8; (sw * sh) as usize];
            for row in 0..sh {
                for col in 0..sw {
                    let (wx, wy) = sole_grid.pixel_center_to_world_xy(col as f64, row as f64);
                    if wy.abs() > 7.0 {
                        continue;
                    }
                    let dx = wx + 18.0;
                    let dz = z - 5.0;
                    let u = dx * cos_t + dz * sin_t;
                    let w_local = -dx * sin_t + dz * cos_t;
                    if u >= 0.0 && u <= 36.0 && w_local >= 0.0 && w_local <= 8.0 {
                        dense[(row * sw + col) as usize] = 1;
                    }
                }
            }
            sole_masks.push(rle_encode(&dense, sw, sh));
        }

        // Bottom underside quad of tilted sole (w = 0, u in [0, 36] along X, y in [-7, 7]).
        let mut sole_soup = Vec::new();
        let x0 = -18.0_f32;
        let z0 = 5.0_f32;
        let x1 = (-18.0 + 36.0 * cos_t) as f32;
        let z1 = (5.0 + 36.0 * sin_t) as f32;
        let p00 = [x0, -7.0_f32, z0];
        let p10 = [x1, -7.0_f32, z1];
        let p11 = [x1, 7.0_f32, z1];
        let p01 = [x0, 7.0_f32, z0];
        for v in [p00, p01, p11, p00, p11, p10] {
            sole_soup.extend_from_slice(&v);
        }
        let sole_mesh = IndexedMesh::from_triangle_soup(&sole_soup, 1e-4);
        let mut sole_regions = classify_overhangs(&sole_mesh, 45.0, 0.25);
        assert_eq!(sole_regions.len(), 1);
        compute_overhang_cantilever_standoffs(
            &mut sole_regions,
            &sole_masks,
            &sole_grid,
            sole_min_z,
            layer_height_mm,
        );
        let sole_standoff = sole_regions[0]
            .max_cantilever_standoff_mm
            .expect("sole standoff");
        let sole_backed = sole_regions[0]
            .core_backed_fraction
            .expect("sole backed");
        assert!(
            sole_backed <= 0.10,
            "20° tilted 36x14 sole core_backed_fraction {sole_backed} must be <= 0.10"
        );
        assert!(
            sole_standoff >= 2.5,
            "20° tilted 36x14 sole max_cantilever_standoff_mm {sole_standoff} must be >= 2.5"
        );
    }

    #[test]
    fn floating_thin_blade_with_micro_bevel_rim_is_preserved() {
        // Floating 2.0 mm x 0.4 mm horizontal blade bottom at z = 10.0 (projected area 0.8 mm² < 4.0 mm²)
        // surrounded by non-overhang upward-facing bevel strips whose outer rim dips 2 µm below z = 10.0.
        let mut soup = Vec::new();
        let mut push_tri = |a: [f32; 3], b: [f32; 3], c: [f32; 3]| {
            soup.extend_from_slice(&a);
            soup.extend_from_slice(&b);
            soup.extend_from_slice(&c);
        };
        // Separate grounded upward (+Z) triangle at z = 0.0 so base_z = 0.0 (not an overhang)
        push_tri([10.0_f32, 0.0, 0.0], [12.0, 0.0, 0.0], [12.0, 2.0, 0.0]);

        // Blade bottom overhang quad at z = 10.0, normal = (0, 0, -1), width 0.4 mm (max_run = 0.20 mm < 0.30 mm)
        let b0 = [0.0_f32, 0.0, 10.0];
        let b1 = [2.0, 0.0, 10.0];
        let b2 = [2.0, 0.4, 10.0];
        let b3 = [0.0, 0.4, 10.0];
        push_tri(b0, b3, b2);
        push_tri(b0, b2, b1);

        // Non-overhang upward-facing (+Z normal) bevel rim dipping 2 µm (0.002 mm) below z = 10.0
        let r0 = [-0.05_f32, -0.05, 9.998];
        let r1 = [2.05, -0.05, 9.998];
        let r2 = [2.05, 0.45, 9.998];
        let r3 = [-0.05, 0.45, 9.998];
        // Reversed winding so normals point +Z (non-overhang)
        push_tri(b0, r1, b1);
        push_tri(b0, r0, r1);
        push_tri(b1, r2, b2);
        push_tri(b1, r1, r2);
        push_tri(b2, r3, b3);
        push_tri(b2, r2, r3);
        push_tri(b3, r0, b0);
        push_tri(b3, r3, r0);

        let mesh = IndexedMesh::from_triangle_soup(&soup, 1e-6);
        let regions = classify_overhangs(&mesh, 45.0, 0.25);
        assert_eq!(
            regions.len(),
            1,
            "floating < 4 mm² thin blade with 2 µm bevel rim must NOT be pruned as rising-wall chamfer: {regions:?}"
        );
    }

    #[test]
    fn tiled_coarse_standoffs_220mm_tilted_ring_under_500ms() {
        use dragonfruit_islands::model::{GridRef, RleMask, RleRun};

        // Synthetic 220 mm tilted hollow ring: XY in [-110, 110], Z in [2.0, 12.0] across 60 layers.
        let grid_px = 0.05_f64;
        let gw = (220.0 / grid_px).ceil() as i32; // 4400
        let gh = (220.0 / grid_px).ceil() as i32; // 4400
        let grid = GridRef {
            origin_x: -110.0,
            origin_z: -110.0,
            width: gw,
            height: gh,
            px_mm: grid_px,
        };
        let layer_height_mm = 0.10_f64;
        let num_masks = 60usize;
        let mut masks = Vec::with_capacity(num_masks);
        for l in 0..num_masks {
            let mut rows = vec![Vec::<RleRun>::new(); gh as usize];
            let r_outer = 105.0 - (l as f64) * 0.05;
            let r_inner = r_outer - 2.0;
            for row in 0..gh {
                let wy = -(grid.origin_z + (row as f64 + 0.5) * grid_px);
                let dy2 = wy * wy;
                if dy2 >= r_outer * r_outer {
                    continue;
                }
                let x_out = (r_outer * r_outer - dy2).sqrt();
                let c_lo = (((-x_out - grid.origin_x) / grid_px).floor() as i32).clamp(0, gw - 1);
                let c_hi = (((x_out - grid.origin_x) / grid_px).ceil() as i32).clamp(0, gw);
                if dy2 >= r_inner * r_inner {
                    if c_hi > c_lo {
                        rows[row as usize].push(RleRun { start: c_lo, length: c_hi - c_lo });
                    }
                } else {
                    let x_in = (r_inner * r_inner - dy2).sqrt();
                    let ci_lo = (((-x_in - grid.origin_x) / grid_px).ceil() as i32).clamp(0, gw);
                    let ci_hi = (((x_in - grid.origin_x) / grid_px).floor() as i32).clamp(0, gw - 1);
                    if ci_lo > c_lo {
                        rows[row as usize].push(RleRun { start: c_lo, length: ci_lo - c_lo });
                    }
                    if c_hi > ci_hi {
                        rows[row as usize].push(RleRun { start: ci_hi, length: c_hi - ci_hi });
                    }
                }
            }
            masks.push(RleMask { width: gw, height: gh, rows });
        }

        // Build a synthetic tilted ring OverhangRegion footprint at 0.5 mm px
        let fp_px = 0.5_f32;
        let fp_w = 440u32;
        let fp_h = 440u32;
        let mut data = vec![0u8; (fp_w * fp_h) as usize];
        let mut surface_z = vec![0.0_f32; (fp_w * fp_h) as usize];
        for py in 0..fp_h {
            let wy = -110.0 + (py as f32 + 0.5) * fp_px;
            for px in 0..fp_w {
                let wx = -110.0 + (px as f32 + 0.5) * fp_px;
                let r = (wx * wx + wy * wy).sqrt();
                if (101.5..=104.5).contains(&r) {
                    let idx = (py * fp_w + px) as usize;
                    data[idx] = 1;
                    // Tilt Z across X from 2.0 to 5.5 mm so queries hit ~35 distinct backing layers
                    surface_z[idx] = 3.75 + (wx / 110.0) * 1.75;
                }
            }
        }
        let mut regions = vec![OverhangRegion {
            triangle_ids: vec![0],
            triangle_centroids: vec![[0.0, 0.0, 3.75]],
            area_mm2: 2000.0,
            projected_area_mm2: 1900.0,
            angle_deg: 20.0,
            normal: [0.0, 0.0, -1.0],
            xy_min: [-105.0, -105.0],
            xy_max: [105.0, 105.0],
            min_z: 2.0,
            max_z: 5.5,
            footprint: FootprintMask {
                width: fp_w,
                height: fp_h,
                origin_x: -110.0,
                origin_y: -110.0,
                px_mm: fp_px,
                data,
                surface_z,
            },
            drag_moment_mm3: 0.0,
            drag_dir_deg: 0.0,
            steep_flat: false,
            perimeter_loops: Vec::new(),
            max_cantilever_standoff_mm: None,
            core_backed_fraction: None,
        }];

        let t0 = std::time::Instant::now();
        compute_overhang_cantilever_standoffs(&mut regions, &masks, &grid, 0.0, layer_height_mm);
        let elapsed_ms = t0.elapsed().as_millis();
        assert!(regions[0].max_cantilever_standoff_mm.is_some());
        assert!(regions[0].core_backed_fraction.is_some());
        assert!(
            elapsed_ms < 500,
            "220 mm tilted ring standoff EDT took {elapsed_ms} ms, expected < 500 ms"
        );
    }

    #[test]
    fn curved_low_z_steep_back_patch_is_classified_with_dihedral_continuity() {
        // Helper: upward-facing base marker triangle at z = 0 so `base_z == 0.0` without
        // adding any downward-facing overhang area.
        let base_marker = [
            -5.0_f32, -30.0, 0.0,
             5.0,     -30.0, 0.0,
             0.0,     -25.0, 0.0,
        ];

        // 1) Gently curved 6-strip transition band (5 interior seams x 5°/strip = 25° arc,
        //    slopes 50°..75° around ~62.5° mean, 55 mm² total 3D area, z = 2.0..18.0 mm above base_z = 0).
        let strip_angles = [50.0_f32, 55.0, 60.0, 65.0, 70.0, 75.0];
        let sin_sum: f32 = strip_angles.iter().map(|a| a.to_radians().sin()).sum();
        let strip_len = 16.0 / sin_sum; // exact z span 2.0 -> 18.0 mm
        let total_len = strip_len * strip_angles.len() as f32;
        let width = 55.0 / total_len; // exact 55.0 mm² total 3D area

        let mut curved_soup = Vec::from(base_marker);
        let mut cur_y = 0.0_f32;
        let mut cur_z = 2.0_f32;
        for &deg in &strip_angles {
            let rad = deg.to_radians();
            let next_y = cur_y - strip_len * rad.cos();
            let next_z = cur_z + strip_len * rad.sin();
            // Winding gives downward normal (0, -sin deg, -cos deg)
            curved_soup.extend_from_slice(&[
                0.0,   cur_y,  cur_z,
                width, cur_y,  cur_z,
                width, next_y, next_z,
                0.0,   cur_y,  cur_z,
                width, next_y, next_z,
                0.0,   next_y, next_z,
            ]);
            cur_y = next_y;
            cur_z = next_z;
        }

        let regions = overhang_and_stability_from_soup(&curved_soup, 45.0, 0.25, false).0;
        let steep_regions: Vec<_> = regions.iter().filter(|r| r.steep_flat).collect();
        assert_eq!(
            steep_regions.len(),
            1,
            "expected curved 55 mm² low-Z steep-back band to unify into 1 steep_flat region, got {regions:?}"
        );
        assert!(
            (steep_regions[0].area_mm2 - 55.0).abs() < 1.0,
            "expected unified area ~55 mm², got {}",
            steep_regions[0].area_mm2
        );
        assert!(
            steep_regions[0].min_z >= 1.9 && steep_regions[0].max_z <= 18.1,
            "expected z in [2..18], got {}..{}",
            steep_regions[0].min_z,
            steep_regions[0].max_z
        );

        // 2) Tiny 15 mm² steep facet at low Z (z = 2..5.5 mm above base_z = 0) stays excluded.
        let mut tiny_soup = Vec::from(base_marker);
        let tiny_rad = 60.0_f32.to_radians();
        let tiny_len = 4.0_f32;
        let tiny_w = 15.0 / tiny_len;
        let ty1 = -tiny_len * tiny_rad.cos();
        let tz1 = 2.0 + tiny_len * tiny_rad.sin();
        tiny_soup.extend_from_slice(&[
            0.0,    0.0, 2.0,
            tiny_w, 0.0, 2.0,
            tiny_w, ty1, tz1,
            0.0,    0.0, 2.0,
            tiny_w, ty1, tz1,
            0.0,    ty1, tz1,
        ]);
        let tiny_regions = overhang_and_stability_from_soup(&tiny_soup, 45.0, 0.25, false).0;
        assert!(
            tiny_regions.iter().all(|r| !r.steep_flat),
            "15 mm² low-Z steep facet must stay excluded: {tiny_regions:?}"
        );

        // 3) Sharp 25° single-edge crease joining two 27.5 mm² faces (55 mm² combined) stays split/excluded.
        let mut creased_soup = Vec::from(base_marker);
        let crease_len = 5.0_f32;
        let crease_w = 27.5 / crease_len;
        let mut cy = 0.0_f32;
        let mut cz = 2.0_f32;
        for &deg in &[50.0_f32, 75.0_f32] {
            let rad = deg.to_radians();
            let ny = cy - crease_len * rad.cos();
            let nz = cz + crease_len * rad.sin();
            creased_soup.extend_from_slice(&[
                0.0,      cy, cz,
                crease_w, cy, cz,
                crease_w, ny, nz,
                0.0,      cy, cz,
                crease_w, ny, nz,
                0.0,      ny, nz,
            ]);
            cy = ny;
            cz = nz;
        }
        let creased_regions = overhang_and_stability_from_soup(&creased_soup, 45.0, 0.25, false).0;
        assert!(
            creased_regions.iter().all(|r| !r.steep_flat),
            "sharp 25° crease between two 27.5 mm² faces must split and stay below 40 mm² gate: {creased_regions:?}"
        );
    }

    fn uv_sphere_soup(radius: f32, lon_segs: usize, lat_segs: usize, y_pole: bool) -> Vec<f32> {
        let mut soup = Vec::with_capacity(lat_segs * lon_segs * 18);
        for i in 0..lat_segs {
            let phi0 = std::f32::consts::PI * (i as f32 / lat_segs as f32);
            let phi1 = std::f32::consts::PI * ((i + 1) as f32 / lat_segs as f32);
            for j in 0..lon_segs {
                let th0 = 2.0 * std::f32::consts::PI * (j as f32 / lon_segs as f32);
                let th1 = 2.0 * std::f32::consts::PI * ((j + 1) as f32 / lon_segs as f32);
                let pt = |phi: f32, th: f32| -> [f32; 3] {
                    [
                        radius * phi.sin() * th.cos(),
                        radius * phi.sin() * th.sin(),
                        -radius * phi.cos(),
                    ]
                };
                let p00 = pt(phi0, th0);
                let p10 = pt(phi1, th0);
                let p11 = pt(phi1, th1);
                let p01 = pt(phi0, th1);
                if i > 0 {
                    for v in [p00, p01, p11] {
                        soup.extend_from_slice(&v);
                    }
                }
                if i + 1 < lat_segs {
                    for v in [p00, p11, p10] {
                        soup.extend_from_slice(&v);
                    }
                }
            }
        }
        if y_pole {
            soup = rotate_x(&soup, 90.0);
        }
        for chunk in soup.chunks_exact_mut(3) {
            chunk[2] += radius;
        }
        soup
    }

    fn icosphere_soup(radius: f32, subdivisions: usize) -> Vec<f32> {
        let t = (1.0 + 5.0_f32.sqrt()) * 0.5;
        let norm_v = |x: f32, y: f32, z: f32| -> [f32; 3] {
            let l = (x * x + y * y + z * z).sqrt();
            [x / l, y / l, z / l]
        };
        let mut verts = vec![
            norm_v(-1.0, t, 0.0),
            norm_v(1.0, t, 0.0),
            norm_v(-1.0, -t, 0.0),
            norm_v(1.0, -t, 0.0),
            norm_v(0.0, -1.0, t),
            norm_v(0.0, 1.0, t),
            norm_v(0.0, -1.0, -t),
            norm_v(0.0, 1.0, -t),
            norm_v(t, 0.0, -1.0),
            norm_v(t, 0.0, 1.0),
            norm_v(-t, 0.0, -1.0),
            norm_v(-t, 0.0, 1.0),
        ];
        let mut faces: Vec<[usize; 3]> = vec![
            [0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11],
            [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8],
            [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9],
            [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1],
        ];
        for _ in 0..subdivisions {
            let mut mid_cache: HashMap<(usize, usize), usize> = HashMap::new();
            let mut next_faces = Vec::with_capacity(faces.len() * 4);
            for [a, b, c] in faces {
                let mut midpoint = |u: usize, v: usize| -> usize {
                    let key = if u < v { (u, v) } else { (v, u) };
                    if let Some(&idx) = mid_cache.get(&key) {
                        return idx;
                    }
                    let pu = verts[u];
                    let pv = verts[v];
                    let m = norm_v(pu[0] + pv[0], pu[1] + pv[1], pu[2] + pv[2]);
                    let idx = verts.len();
                    verts.push(m);
                    mid_cache.insert(key, idx);
                    idx
                };
                let ab = midpoint(a, b);
                let bc = midpoint(b, c);
                let ca = midpoint(c, a);
                next_faces.push([a, ab, ca]);
                next_faces.push([b, bc, ab]);
                next_faces.push([c, ca, bc]);
                next_faces.push([ab, bc, ca]);
            }
            faces = next_faces;
        }

        let mut soup = Vec::with_capacity(faces.len() * 9);
        for [i0, i1, i2] in faces {
            let v0 = verts[i0];
            let v1 = verts[i1];
            let v2 = verts[i2];
            let e1 = [v1[0] - v0[0], v1[1] - v0[1], v1[2] - v0[2]];
            let e2 = [v2[0] - v0[0], v2[1] - v0[1], v2[2] - v0[2]];
            let cross = [
                e1[1] * e2[2] - e1[2] * e2[1],
                e1[2] * e2[0] - e1[0] * e2[2],
                e1[0] * e2[1] - e1[1] * e2[0],
            ];
            let dot = cross[0] * v0[0] + cross[1] * v0[1] + cross[2] * v0[2];
            let ordered = if dot >= 0.0 { [v0, v1, v2] } else { [v0, v2, v1] };
            for p in ordered {
                soup.extend_from_slice(&[p[0] * radius, p[1] * radius, p[2] * radius + radius]);
            }
        }
        soup
    }

    fn tilted_cylinder_disk_soup(radius: f32, height: f32, segs: usize, tilt_x_deg: f32) -> Vec<f32> {
        let mut soup = Vec::with_capacity(segs * 12 * 3);
        for i in 0..segs {
            let a0 = 2.0 * std::f32::consts::PI * (i as f32 / segs as f32);
            let a1 = 2.0 * std::f32::consts::PI * ((i + 1) as f32 / segs as f32);
            let (x0, y0) = (radius * a0.cos(), radius * a0.sin());
            let (x1, y1) = (radius * a1.cos(), radius * a1.sin());
            // Bottom cap at z = 0 (outward normal -Z)
            soup.extend_from_slice(&[0.0, 0.0, 0.0, x1, y1, 0.0, x0, y0, 0.0]);
            // Top cap at z = height (outward normal +Z)
            soup.extend_from_slice(&[0.0, 0.0, height, x0, y0, height, x1, y1, height]);
            // Outer rim wall (outward radial normal)
            soup.extend_from_slice(&[
                x0, y0, 0.0, x1, y1, 0.0, x1, y1, height,
                x0, y0, 0.0, x1, y1, height, x0, y0, height,
            ]);
        }
        let mut rotated = rotate_x(&soup, tilt_x_deg);
        let min_z = rotated
            .chunks_exact(3)
            .map(|c| c[2])
            .fold(f32::INFINITY, f32::min);
        for chunk in rotated.chunks_exact_mut(3) {
            chunk[2] -= min_z;
        }
        rotated
    }

    fn apex_down_cube_soup(side: f32) -> Vec<f32> {
        let scale = side / 10.0;
        let ex = [1.0 / 2.0_f32.sqrt(), -1.0 / 2.0_f32.sqrt(), 0.0];
        let ey = [1.0 / 6.0_f32.sqrt(), 1.0 / 6.0_f32.sqrt(), -2.0 / 6.0_f32.sqrt()];
        let ez = [1.0 / 3.0_f32.sqrt(), 1.0 / 3.0_f32.sqrt(), 1.0 / 3.0_f32.sqrt()];
        unit_cube_soup()
            .chunks_exact(3)
            .flat_map(|v| {
                let (px, py, pz) = (v[0] * scale, v[1] * scale, v[2] * scale);
                [
                    px * ex[0] + py * ex[1] + pz * ex[2],
                    px * ey[0] + py * ey[1] + pz * ey[2],
                    px * ez[0] + py * ez[1] + pz * ez[2],
                ]
            })
            .collect()
    }

    fn filleted_flared_cup_soup() -> Vec<f32> {
        // 4-sided 60°-flared rounded-square frustum (z = 0..12 mm):
        // - 4 flat 60° walls (~221.7 mm² each, >= 80 mm² planar-exempt & >= 150 mm²)
        // - 4 smooth 90° quarter-frustum corner fillets (9 segments of 10°, <= 8.7° dihedral)
        // Because every seam dihedral is <= 8.7° < 24°, the entire 360° belt forms ONE
        // balanced component (rho_vec == 0.0 < 0.18), exercising the >= 80 mm² 5° planar
        // facet safeguard inside a radially self-canceling belt.
        let z0 = 0.0_f32;
        let z1 = 12.0_f32;
        let half_flat = 8.0_f32;
        let r0 = 1.0_f32;
        let r1 = r0 + (z1 - z0) / 3.0_f32.sqrt(); // dr = dz / tan(60°) -> 60° overhang wall
        let corner_segs = 9_usize;
        let ring = |r: f32, z: f32| -> Vec<[f32; 3]> {
            let mut pts = Vec::with_capacity(4 * (corner_segs + 1));
            let corners = [
                (half_flat, half_flat, 0.0_f32),
                (-half_flat, half_flat, std::f32::consts::FRAC_PI_2),
                (-half_flat, -half_flat, std::f32::consts::PI),
                (half_flat, -half_flat, 3.0 * std::f32::consts::FRAC_PI_2),
            ];
            for (cx, cy, a_start) in corners {
                for k in 0..=corner_segs {
                    let a = a_start + std::f32::consts::FRAC_PI_2 * (k as f32 / corner_segs as f32);
                    pts.push([cx + r * a.cos(), cy + r * a.sin(), z]);
                }
            }
            pts
        };
        let b_ring = ring(r0, z0);
        let t_ring = ring(r1, z1);
        let n = b_ring.len();
        let mut soup = Vec::with_capacity(n * 4 * 9);
        for i in 0..n {
            let next = (i + 1) % n;
            let b0 = b_ring[i];
            let b1 = b_ring[next];
            let t0 = t_ring[i];
            let t1 = t_ring[next];
            // Bottom cap (outward -Z)
            soup.extend_from_slice(&[0.0, 0.0, z0, b1[0], b1[1], b1[2], b0[0], b0[1], b0[2]]);
            // Top cap (outward +Z)
            soup.extend_from_slice(&[0.0, 0.0, z1, t0[0], t0[1], t0[2], t1[0], t1[1], t1[2]]);
            // Outward+downward 60° flared wall
            soup.extend_from_slice(&[
                b0[0], b0[1], b0[2], b1[0], b1[1], b1[2], t1[0], t1[1], t1[2],
                b0[0], b0[1], b0[2], t1[0], t1[1], t1[2], t0[0], t0[1], t0[2],
            ]);
        }
        soup
    }

    #[test]
    fn p1_c8_suppresses_spherical_curved_steep_belts_while_preserving_tilted_disks_and_apex_cube() {
        // (a1) 36 mm Y-pole 32x16 Blender UV sphere (11.25° dihedral steps > 8°):
        //      must emit 0 steep_flat regions and keep only the <45° bottom cap.
        let y_pole_36 = uv_sphere_soup(18.0, 32, 16, true);
        let (y_regions, y_rep) = overhang_and_stability_from_soup(&y_pole_36, 45.0, 0.25, false);
        assert!(y_rep.expect("y-pole sphere report").signed_volume_mm3 > 0.0);
        assert_eq!(
            y_regions.iter().filter(|r| r.steep_flat).count(),
            0,
            "36 mm Y-pole 32x16 Blender UV sphere must emit 0 steep_flat regions: {y_regions:?}"
        );
        assert_eq!(
            y_regions.iter().filter(|r| !r.steep_flat).count(),
            1,
            "36 mm Y-pole sphere retains its single <45° bottom cap"
        );

        // (a2) 60 mm 64x32 Z-pole UV sphere: must emit 0 steep_flat regions.
        let z_pole_60 = uv_sphere_soup(30.0, 64, 32, false);
        let (z_regions, z_rep) = overhang_and_stability_from_soup(&z_pole_60, 45.0, 0.25, false);
        assert!(z_rep.expect("60mm UV sphere report").signed_volume_mm3 > 0.0);
        assert_eq!(
            z_regions.iter().filter(|r| r.steep_flat).count(),
            0,
            "60 mm 64x32 UV sphere must emit 0 steep_flat regions: {z_regions:?}"
        );
        assert_eq!(z_regions.iter().filter(|r| !r.steep_flat).count(), 1);

        // (a3) 80 mm subdivided icosphere (Ico4, 5120 triangles): must emit 0 steep_flat regions.
        let ico_80 = icosphere_soup(40.0, 4);
        let (ico_regions, ico_rep) = overhang_and_stability_from_soup(&ico_80, 45.0, 0.25, false);
        assert!(ico_rep.expect("80mm Ico4 report").signed_volume_mm3 > 0.0);
        assert_eq!(
            ico_regions.iter().filter(|r| r.steep_flat).count(),
            0,
            "80 mm Ico4 icosphere must emit 0 steep_flat regions: {ico_regions:?}"
        );
        assert_eq!(ico_regions.iter().filter(|r| !r.steep_flat).count(), 1);

        // (b1) 60°-tilted Ø80x20 mm cylinder/disk: flat 60° back face (~5026 mm²) + unilateral
        //      side transition arcs retain their steep_flat classification.
        let disk_60 = tilted_cylinder_disk_soup(40.0, 20.0, 64, 60.0);
        let (disk_regions, disk_rep) = overhang_and_stability_from_soup(&disk_60, 45.0, 0.25, false);
        assert!(disk_rep.expect("tilted disk report").signed_volume_mm3 > 0.0);
        let disk_steep: Vec<_> = disk_regions.iter().filter(|r| r.steep_flat).collect();
        assert!(
            disk_steep.iter().any(|r| (r.angle_deg - 60.0).abs() < 1.5 && r.area_mm2 > 4800.0),
            "60°-tilted Ø80x20 mm disk must preserve its ~5026 mm² 60° steep_flat back face: {disk_steep:?}"
        );

        // (b2) Exact C_3 apex-down 20 mm cube (3 planar 54.74° faces, 400 mm² each):
        //      all 3 planar faces must be preserved as steep_flat regions.
        let apex_cube = apex_down_cube_soup(20.0);
        let (cube_regions, cube_rep) = overhang_and_stability_from_soup(&apex_cube, 45.0, 0.25, false);
        assert!(cube_rep.expect("apex cube report").signed_volume_mm3 > 0.0);
        let cube_steep: Vec<_> = cube_regions.iter().filter(|r| r.steep_flat).collect();
        assert_eq!(
            cube_steep.len(),
            3,
            "C_3 apex-down 20 mm cube must preserve all 3 planar 54.74° steep_flat faces: {cube_regions:?}"
        );
        for r in &cube_steep {
            assert!((r.angle_deg - 54.7356).abs() < 1.0, "angle {}", r.angle_deg);
            assert!((r.area_mm2 - 400.0).abs() < 2.0, "area {}", r.area_mm2);
        }

        // (b3) 4-sided 60°-flared rounded-square cup: smooth <=8.7° corner fillets join all
        //      4 planar ~221.7 mm² faces into ONE radially balanced 360° belt (rho_vec == 0),
        //      yet the >=80 mm² 5° planar-facet safeguard preserves all 4 flat faces while
        //      suppressing the curved corner fillets.
        let flared_cup = filleted_flared_cup_soup();
        let (cup_regions, cup_rep) = overhang_and_stability_from_soup(&flared_cup, 45.0, 0.25, false);
        assert!(cup_rep.expect("flared cup report").signed_volume_mm3 > 0.0);
        let cup_steep: Vec<_> = cup_regions.iter().filter(|r| r.steep_flat).collect();
        assert_eq!(
            cup_steep.len(),
            4,
            "planar-facet safeguard must preserve all 4 flat 60° sides inside a balanced 360° filleted belt: {cup_regions:?}"
        );
        for r in &cup_steep {
            assert!((r.angle_deg - 60.0).abs() < 1.0, "cup flat angle {}", r.angle_deg);
            assert!(r.area_mm2 >= 215.0 && r.area_mm2 <= 260.0, "cup flat area {}", r.area_mm2);
        }
    }
}
