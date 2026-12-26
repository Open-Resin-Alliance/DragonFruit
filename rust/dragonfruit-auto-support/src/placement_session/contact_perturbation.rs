//! Native port of `generateDiskCoveringPerturbations` from
//! `src/supports/autoSupport/contactPerturbation.ts`.

use std::collections::HashSet;

use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::candidate_ops::has_solid_surface_bridge;
use super::geometry::{self, PreparedGeometry};
use super::protocol::Vec3;
use super::tip_index::{PlacedTipEntry, TipConflictOptions, TipSpatialIndex};
use crate::placement_session::STATUS_OK;

const AZIMUTHS_8: [(f64, f64); 8] = [
    (1.0, 0.0),
    (0.7071067811865476, 0.7071067811865476),
    (0.0, 1.0),
    (-0.7071067811865476, 0.7071067811865476),
    (-1.0, 0.0),
    (-0.7071067811865476, -0.7071067811865476),
    (0.0, -1.0),
    (0.7071067811865476, -0.7071067811865476),
];

#[derive(Debug, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct TipEntryDto {
    pub id: String,
    #[serde(default)]
    pub entity_id: Option<String>,
    pub pos: Vec3,
    pub normal: Vec3,
    #[serde(default)]
    pub radius_mm: f64,
}

#[derive(Debug, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SynthesisOptionsDto {
    pub mode: String,
    pub contact_radius_mm: f64,
    #[serde(default)]
    pub sample_radius_scale: Option<f64>,
    #[serde(default)]
    pub flat_threshold_deg: Option<f64>,
    #[serde(default)]
    pub crease_threshold_deg: Option<f64>,
    #[serde(default)]
    pub deadband_scale: Option<f64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GeneratePerturbationsRequest {
    pub cache_key: String,
    pub origin_pos: Vec3,
    pub tip_diameter_mm: f64,
    #[serde(default)]
    pub max_candidates: Option<usize>,
    #[serde(default)]
    pub extended_search: bool,
    #[serde(default)]
    pub relaxed_conflict_packing: bool,
    #[serde(default)]
    pub exclude_entity_ids: Vec<String>,
    #[serde(default)]
    pub tip_entries: Option<Vec<TipEntryDto>>,
    #[serde(default)]
    pub synthesis_options: Option<SynthesisOptionsDto>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GeneratePerturbationsBatchItem {
    pub origin_pos: Vec3,
    pub tip_diameter_mm: f64,
    #[serde(default)]
    pub max_candidates: Option<usize>,
    #[serde(default)]
    pub extended_search: bool,
    #[serde(default)]
    pub relaxed_conflict_packing: bool,
    #[serde(default)]
    pub exclude_entity_ids: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GeneratePerturbationsBatchRequest {
    pub cache_key: String,
    #[serde(default)]
    pub tip_entries: Option<Vec<TipEntryDto>>,
    #[serde(default)]
    pub synthesis_options: Option<SynthesisOptionsDto>,
    pub items: Vec<GeneratePerturbationsBatchItem>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PerturbedContactDto {
    pub pos: Vec3,
    pub raw_normal: Vec3,
    pub synth_normal: Vec3,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub synthesis_regime: Option<String>,
    pub offset_mm: f64,
    pub score: f64,
}

#[inline]
fn hypot3(x: f64, y: f64, z: f64) -> f64 {
    (x * x + y * y + z * z).sqrt()
}

struct DownwardTri {
    a: Vec3,
    b: Vec3,
    c: Vec3,
    normal: Vec3,
}

fn collect_nearby_downward_triangles(
    geom: &PreparedGeometry,
    origin: Vec3,
    search_radius_mm: f64,
    search_dz_mm: f64,
) -> Vec<DownwardTri> {
    let pad_xy = search_radius_mm + 0.08;
    let pad_z = search_radius_mm.max(search_dz_mm) + 0.08;
    let min = Vec3::new(
        origin.x - pad_xy,
        origin.y - pad_xy,
        origin.z - pad_z,
    );
    let max = Vec3::new(
        origin.x + pad_xy,
        origin.y + pad_xy,
        origin.z + pad_z,
    );
    let mut out = Vec::new();
    let face_count = geometry::face_count(geom);
    for face in 0..face_count {
        let (a, b, c) = geometry::face_triangle(geom, face as u32);
        let tri_min_x = a.x.min(b.x).min(c.x);
        let tri_max_x = a.x.max(b.x).max(c.x);
        let tri_min_y = a.y.min(b.y).min(c.y);
        let tri_max_y = a.y.max(b.y).max(c.y);
        let tri_min_z = a.z.min(b.z).min(c.z);
        let tri_max_z = a.z.max(b.z).max(c.z);
        if tri_min_x > max.x
            || tri_max_x < min.x
            || tri_min_y > max.y
            || tri_max_y < min.y
            || tri_min_z > max.z
            || tri_max_z < min.z
        {
            continue;
        }
        let Some(normal) = geometry::face_outward_normal(geom, face as u32) else {
            continue;
        };
        if normal.z >= -0.04 {
            continue;
        }
        out.push(DownwardTri { a, b, c, normal });
    }
    out
}

fn build_tip_index(entries: Option<&[TipEntryDto]>) -> Option<TipSpatialIndex> {
    entries.map(|entries| {
        let mut index = TipSpatialIndex::new();
        for entry in entries {
            index.insert(PlacedTipEntry {
                id: entry.id.clone(),
                entity_id: entry.entity_id.clone(),
                kind: "candidate".to_string(),
                pos: entry.pos,
                normal: entry.normal,
                radius_mm: entry.radius_mm,
                origin: None,
                is_pre_existing: false,
            });
        }
        index
    })
}

fn generate_for_item(
    geom: &PreparedGeometry,
    tip_index: Option<&TipSpatialIndex>,
    synthesis_options: Option<&SynthesisOptionsDto>,
    item: &GeneratePerturbationsBatchItem,
) -> Vec<PerturbedContactDto> {
    let origin = item.origin_pos;
    let extended = item.extended_search;
    let max_candidates = item
        .max_candidates
        .unwrap_or(if extended { 10 } else { 6 });
    if max_candidates == 0 {
        return Vec::new();
    }
    let eff_tip_dia = 0.20_f64.max(item.tip_diameter_mm);
    let max_offset_mm = if extended {
        0.42_f64.max(1.50 * eff_tip_dia)
    } else {
        0.18_f64.max(0.65 * eff_tip_dia)
    };
    let min_dz_mm = if extended { -0.16 } else { -0.14 };
    let max_dz_mm = if extended {
        0.34_f64.max(0.85 * max_offset_mm)
    } else {
        0.24
    };
    let rings: Vec<f64> = if extended {
        vec![
            0.22 * eff_tip_dia,
            0.45 * eff_tip_dia,
            0.18_f64.max(0.75 * eff_tip_dia),
            0.28_f64.max(1.10 * eff_tip_dia),
            0.40_f64.max(1.45 * eff_tip_dia),
        ]
    } else {
        vec![
            0.25 * eff_tip_dia,
            0.50 * eff_tip_dia,
            0.16_f64.max(0.62 * eff_tip_dia),
        ]
    };
    let azimuths: Vec<(f64, f64)> = if extended {
        (0..12)
            .map(|i| {
                let a = (i as f64 * std::f64::consts::PI) / 6.0;
                (a.cos(), a.sin())
            })
            .collect()
    } else {
        AZIMUTHS_8.to_vec()
    };

    let tris = collect_nearby_downward_triangles(
        geom,
        origin,
        max_offset_mm,
        max_dz_mm,
    );
    if tris.is_empty() {
        return Vec::new();
    }

    let exclude_ids: HashSet<String> =
        item.exclude_entity_ids.iter().cloned().collect();
    let tip_radius = 0.5 * eff_tip_dia;
    let mut scored: Vec<PerturbedContactDto> = Vec::new();

    let evaluate_candidate = |best_pos: Vec3,
                              best_raw_normal: Vec3,
                              scored: &mut Vec<PerturbedContactDto>| {
        if best_raw_normal.z >= -0.04 {
            return;
        }
        let dz = best_pos.z - origin.z;
        if dz < min_dz_mm || dz > max_dz_mm {
            return;
        }
        let offset_mm = hypot3(
            best_pos.x - origin.x,
            best_pos.y - origin.y,
            dz,
        );
        if offset_mm > max_offset_mm {
            return;
        }
        if !has_solid_surface_bridge(
            Some(geom),
            origin,
            best_pos,
            Vec3::zero(),
            Vec3::zero(),
        ) {
            return;
        }
        if !geometry::is_surface_contact_valid(geom, best_pos, best_raw_normal) {
            return;
        }
        let mut synth_normal = best_raw_normal;
        let mut synthesis_regime = None;
        if let Some(options) = synthesis_options {
            let (normal, regime) = geometry::synthesize_surface_normal(
                geom,
                best_pos,
                best_raw_normal,
                &options.mode,
                options.contact_radius_mm,
                options.sample_radius_scale,
                options.flat_threshold_deg,
                options.crease_threshold_deg,
                options.deadband_scale,
            );
            synth_normal = normal;
            synthesis_regime = Some(regime);
        }
        if synth_normal.z >= -0.04 {
            return;
        }
        if let Some(index) = tip_index {
            let conflict = index.find_conflict(
                best_pos,
                synth_normal,
                tip_radius,
                &TipConflictOptions {
                    exclude_entity_ids: exclude_ids.clone(),
                    allow_colocated_brace: false,
                    relaxed_protected_packing: item.relaxed_conflict_packing,
                },
            );
            if conflict.is_some() {
                return;
            }
        }
        let outward_clearance = geometry::exact_signed_distance_at(
            geom,
            Vec3::new(
                best_pos.x + 0.15 * best_raw_normal.x,
                best_pos.y + 0.15 * best_raw_normal.y,
                best_pos.z + 0.15 * best_raw_normal.z,
            ),
            f64::INFINITY,
        );
        let clearance_term = if outward_clearance.is_finite() {
            outward_clearance.clamp(-0.25, 0.25)
        } else {
            0.0
        };
        let score = -best_raw_normal.z + clearance_term * 2.0
            - 0.55 * (offset_mm / 1e-6_f64.max(max_offset_mm));
        scored.push(PerturbedContactDto {
            pos: best_pos,
            raw_normal: best_raw_normal,
            synth_normal,
            synthesis_regime,
            offset_mm,
            score,
        });
    };

    for r in &rings {
        for (ux, uy) in &azimuths {
            let query = Vec3::new(origin.x + r * ux, origin.y + r * uy, origin.z);
            let mut best_dist_sq = f64::INFINITY;
            let mut best_pos: Option<Vec3> = None;
            let mut best_raw_normal: Option<Vec3> = None;
            for tri in &tris {
                let proj = geometry::closest_point_on_triangle_f64(
                    query, tri.a, tri.b, tri.c,
                );
                let dx = proj.x - query.x;
                let dy = proj.y - query.y;
                let dz = proj.z - query.z;
                let dist_sq = dx * dx + dy * dy + dz * dz;
                if dist_sq < best_dist_sq {
                    let dz_o = proj.z - origin.z;
                    let offset3d = hypot3(proj.x - origin.x, proj.y - origin.y, dz_o);
                    if offset3d > max_offset_mm || dz_o < min_dz_mm || dz_o > max_dz_mm {
                        continue;
                    }
                    best_dist_sq = dist_sq;
                    best_pos = Some(proj);
                    best_raw_normal = Some(tri.normal);
                }
            }
            if let (Some(pos), Some(normal)) = (best_pos, best_raw_normal) {
                evaluate_candidate(pos, normal, &mut scored);
            }
        }
    }

    if extended {
        for tri in &tris {
            let proj = geometry::closest_point_on_triangle_f64(
                origin, tri.a, tri.b, tri.c,
            );
            let centroid = Vec3::new(
                (tri.a.x + tri.b.x + tri.c.x) / 3.0,
                (tri.a.y + tri.b.y + tri.c.y) / 3.0,
                (tri.a.z + tri.b.z + tri.c.z) / 3.0,
            );
            let pos = Vec3::new(
                proj.x + (centroid.x - proj.x) * 0.35,
                proj.y + (centroid.y - proj.y) * 0.35,
                proj.z + (centroid.z - proj.z) * 0.35,
            );
            let dz = pos.z - origin.z;
            let offset3d = hypot3(pos.x - origin.x, pos.y - origin.y, dz);
            if offset3d > max_offset_mm || dz < min_dz_mm || dz > max_dz_mm {
                continue;
            }
            evaluate_candidate(pos, tri.normal, &mut scored);
        }
    }

    scored.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| {
                a.offset_mm
                    .partial_cmp(&b.offset_mm)
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
    });

    let mut deduped: Vec<PerturbedContactDto> = Vec::new();
    let dedup_sq = 0.05 * 0.05;
    for item in scored {
        let too_close = deduped.iter().any(|kept| {
            let dx = item.pos.x - kept.pos.x;
            let dy = item.pos.y - kept.pos.y;
            let dz = item.pos.z - kept.pos.z;
            dx * dx + dy * dy + dz * dz < dedup_sq
        });
        if too_close {
            continue;
        }
        deduped.push(item);
    }

    if deduped.len() <= max_candidates {
        deduped
    } else {
        let mut selected: Vec<PerturbedContactDto> = Vec::new();
        let mut picked_indices: HashSet<usize> = HashSet::new();
        let mut picked_quadrants: HashSet<u8> = HashSet::new();
        for (i, item) in deduped.iter().enumerate() {
            if selected.len() >= max_candidates {
                break;
            }
            let angle = (item.pos.y - origin.y).atan2(item.pos.x - origin.x);
            let quadrant = if angle >= 0.0 {
                if angle < std::f64::consts::PI * 0.5 { 0u8 } else { 1u8 }
            } else if angle < -std::f64::consts::PI * 0.5 {
                2u8
            } else {
                3u8
            };
            if picked_quadrants.contains(&quadrant) {
                continue;
            }
            picked_quadrants.insert(quadrant);
            picked_indices.insert(i);
            selected.push(item.clone());
            if picked_quadrants.len() == 4 {
                break;
            }
        }
        for (i, item) in deduped.iter().enumerate() {
            if selected.len() >= max_candidates {
                break;
            }
            if picked_indices.contains(&i) {
                continue;
            }
            picked_indices.insert(i);
            selected.push(item.clone());
        }
        selected
    }
}

pub(crate) fn handle(geom: &PreparedGeometry, request: GeneratePerturbationsRequest) -> Value {
    let tip_index = build_tip_index(request.tip_entries.as_deref());
    let item = GeneratePerturbationsBatchItem {
        origin_pos: request.origin_pos,
        tip_diameter_mm: request.tip_diameter_mm,
        max_candidates: request.max_candidates,
        extended_search: request.extended_search,
        relaxed_conflict_packing: request.relaxed_conflict_packing,
        exclude_entity_ids: request.exclude_entity_ids,
    };
    let selected = generate_for_item(
        geom,
        tip_index.as_ref(),
        request.synthesis_options.as_ref(),
        &item,
    );
    json!({
        "status": STATUS_OK,
        "result": { "candidates": selected }
    })
}

pub(crate) fn handle_batch(
    geom: &PreparedGeometry,
    request: GeneratePerturbationsBatchRequest,
) -> Value {
    let tip_index = build_tip_index(request.tip_entries.as_deref());
    let synthesis_options = request.synthesis_options.as_ref();
    let results: Vec<Vec<PerturbedContactDto>> = request
        .items
        .par_iter()
        .map(|item| generate_for_item(geom, tip_index.as_ref(), synthesis_options, item))
        .collect();
    json!({
        "status": STATUS_OK,
        "results": results,
    })
}
