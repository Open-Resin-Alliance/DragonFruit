//! Native port of the merge-host attachment knot scan in `placeOneCandidate`
//! from `src/supports/autoSupport/autoPlace.ts`.
//!
//! The JS planner still resolves each host segment's world span through
//! `hostSegmentSpan`, builds the candidate, checks capacity/collisions and
//! commits the leaf/branch. Once a merge host is chosen, it hands the resolved
//! host segment spans to this stateless op instead of walking the shaft in JS:
//!
//! ```text
//! request  { op: "find_merge_attachment_knot",
//!            tipPos: {x,y,z} | [x,y,z],
//!            modelId?: string,
//!            memberMaxAngleFromVerticalDeg: number,
//!            segments: [{ id: string,
//!                         start: {x,y,z} | [x,y,z],
//!                         end: {x,y,z} | [x,y,z],
//!                         diameter?: number }] }
//! response { status: 0,
//!            result: { knot: null | { segmentId: string, t: number,
//!                                     pos: {x,y,z}, diameter: number,
//!                                     hostSpanMm: number },
//!                      maxRiseDeg: number,
//!                      steepMinRiseDeg: number } }
//! ```
//!
//! `segments` is in the host entity's own segment order, and `start`/`end` are
//! the exact endpoints `hostSegmentSpan` resolved (including its root,
//! parent-knot and contact-cone fallbacks). The scan mirrors JS exactly: walk
//! each segment from its top in `ceil(spanMm / 0.5)` steps (capped at 256),
//! keep samples whose rise to the tip is at least
//! `max(45, 90 - memberMaxAngleFromVerticalDeg)` above horizontal, reject
//! samples beyond 12mm chord or at/above the tip, take the first legal sample
//! on each segment, then the highest legal sample across segments (earlier
//! segment wins an exact Z tie). `maxRiseDeg` is the highest rise seen among
//! in-chord samples for the "no steep attachment" diagnostic.
//!
//! Not ported here: the leaf-vs-branch decision and the branch buckling /
//! departure-stability gates remain in JS next to `buildLeafData` /
//! `buildHostedBranch`, since they share `activeSizingBand`, mesh collision and
//! host attachment-capacity handling with the commit path.
//!
//! Registration in `placement_session/mod.rs`:
//! 1. add `mod merge_attachment;` next to `mod merge_host;`
//! 2. add a dispatch arm under `handle_request`:
//!    ```ignore
//!    "find_merge_attachment_knot" => {
//!        match parse_request::<merge_attachment::FindMergeAttachmentKnotRequest>(&value) {
//!            Ok(request) => merge_attachment::handle_find_merge_attachment_knot(request),
//!            Err(error) => error_response(STATUS_BAD_REQUEST, &error),
//!        }
//!    }
//!    ```
//! The op is stateless, so it needs no session id and no geometry cache.

use std::f64::consts::PI;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::draft::NativeDraft;
use super::protocol::{HostEntity, Vec3};
use crate::placement_session::STATUS_OK;

const MAX_MERGE_ATTACH_SPAN_MM: f64 = 12.0;
const ATTACH_SEARCH_STEP_MM: f64 = 0.5;
const MAX_ATTACH_SAMPLES: f64 = 256.0;
const MIN_STEEP_RISE_DEG: f64 = 45.0;
const DEFAULT_KNOT_DIAMETER_MM: f64 = 1.0;

/// One resolved host segment span in host segment order.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostSegmentSpanDto {
    pub id: String,
    pub start: Vec3,
    pub end: Vec3,
    #[serde(default)]
    pub diameter: Option<f64>,
}

/// Request for the stateless `find_merge_attachment_knot` op.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FindMergeAttachmentKnotRequest {
    pub tip_pos: Vec3,
    /// Carried by the JS client for symmetry; the host is already selected.
    #[serde(default)]
    #[allow(dead_code)]
    pub model_id: Option<String>,
    pub member_max_angle_from_vertical_deg: f64,
    #[serde(default)]
    pub segments: Vec<HostSegmentSpanDto>,
}

/// Chosen knot on the host shaft.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MergeAttachmentKnotDto {
    pub segment_id: String,
    pub t: f64,
    pub pos: Vec3,
    pub diameter: f64,
    pub host_span_mm: f64,
}

/// Result of the merge attachment knot scan.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FindMergeAttachmentKnotResultDto {
    pub knot: Option<MergeAttachmentKnotDto>,
    pub max_rise_deg: f64,
    pub steep_min_rise_deg: f64,
}

pub fn steep_min_rise_deg(member_max_angle_from_vertical_deg: f64) -> f64 {
    MIN_STEEP_RISE_DEG.max(90.0 - member_max_angle_from_vertical_deg)
}

/// Resolve a host's segments through the session draft mirror of
/// `hostSegmentSpan` and run the steep attachment scan.
///
/// Mirrors `placeOneCandidate`'s merge-host path exactly: segments whose span
/// resolves to `None` are skipped, a finite non-zero raw diameter is forwarded
/// (the scan falls back to 1mm otherwise), and a host with no resolvable spans
/// yields `knot: None` with `maxRiseDeg = 0`.
pub fn find_merge_attachment_knot_in_draft(
    draft: &NativeDraft,
    host: &HostEntity,
    tip_pos: Vec3,
    member_max_angle_from_vertical_deg: f64,
) -> FindMergeAttachmentKnotResultDto {
    let segments: Vec<HostSegmentSpanDto> = host
        .segments
        .iter()
        .filter_map(|seg| {
            let (start, end) = draft.host_segment_span(host, seg)?;
            Some(HostSegmentSpanDto {
                id: seg.id.clone(),
                start,
                end,
                diameter: (seg.diameter.is_finite() && seg.diameter != 0.0)
                    .then_some(seg.diameter),
            })
        })
        .collect();
    find_merge_attachment_knot(&FindMergeAttachmentKnotRequest {
        tip_pos,
        model_id: None,
        member_max_angle_from_vertical_deg,
        segments,
    })
}

fn knot_diameter_mm(segment: &HostSegmentSpanDto) -> f64 {
    match segment.diameter {
        Some(diameter) if diameter != 0.0 => diameter,
        _ => DEFAULT_KNOT_DIAMETER_MM,
    }
}

/// Port of the steep attachment scan in `placeOneCandidate`.
pub fn find_merge_attachment_knot(
    request: &FindMergeAttachmentKnotRequest,
) -> FindMergeAttachmentKnotResultDto {
    let tip = request.tip_pos;
    let gate_deg = steep_min_rise_deg(request.member_max_angle_from_vertical_deg);
    let mut max_rise_deg = 0.0_f64;
    let mut best: Option<MergeAttachmentKnotDto> = None;
    let mut best_z = f64::NEG_INFINITY;

    for segment in &request.segments {
        let start = segment.start;
        let end = segment.end;
        let span_dx = end.x - start.x;
        let span_dy = end.y - start.y;
        let span_dz = end.z - start.z;
        let span_mm = (span_dx * span_dx + span_dy * span_dy + span_dz * span_dz).sqrt();
        let steps_f = (span_mm / ATTACH_SEARCH_STEP_MM)
            .ceil()
            .min(MAX_ATTACH_SAMPLES)
            .max(1.0);
        if !(steps_f >= 1.0) {
            continue;
        }
        let steps = steps_f as u64;
        for i in (0..=steps).rev() {
            let t = i as f64 / steps as f64;
            let sx = start.x + (end.x - start.x) * t;
            let sy = start.y + (end.y - start.y) * t;
            let sz = start.z + (end.z - start.z) * t;
            let v_dist = tip.z - sz;
            if v_dist <= 0.0 {
                continue;
            }
            let h_dx = tip.x - sx;
            let h_dy = tip.y - sy;
            let h_dist = (h_dx * h_dx + h_dy * h_dy).sqrt();
            let chord_mm = (h_dist * h_dist + v_dist * v_dist).sqrt();
            if chord_mm > MAX_MERGE_ATTACH_SPAN_MM {
                continue;
            }
            let rise_deg = (v_dist.atan2(h_dist) * 180.0) / PI;
            if rise_deg > max_rise_deg {
                max_rise_deg = rise_deg;
            }
            if rise_deg < gate_deg {
                continue;
            }
            if best.is_none() || sz > best_z {
                best_z = sz;
                best = Some(MergeAttachmentKnotDto {
                    segment_id: segment.id.clone(),
                    t,
                    pos: Vec3::new(sx, sy, sz),
                    diameter: knot_diameter_mm(segment),
                    host_span_mm: span_mm,
                });
            }
            // First legal sample from the top of this segment is the highest
            // one it can offer.
            break;
        }
    }

    if let Some(knot) = best.as_mut() {
        // JS resolves the rendered knot diameter with
        // `hostEntity.segments.find(seg => seg.id === bestKnotSegmentId)`.
        if let Some(segment) = request
            .segments
            .iter()
            .find(|segment| segment.id == knot.segment_id)
        {
            knot.diameter = knot_diameter_mm(segment);
        }
    }

    FindMergeAttachmentKnotResultDto {
        knot: best,
        max_rise_deg,
        steep_min_rise_deg: gate_deg,
    }
}

pub(crate) fn handle_find_merge_attachment_knot(request: FindMergeAttachmentKnotRequest) -> Value {
    let result = find_merge_attachment_knot(&request);
    json!({ "status": STATUS_OK, "result": result })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v(x: f64, y: f64, z: f64) -> Vec3 {
        Vec3::new(x, y, z)
    }

    fn segment(id: &str, start: Vec3, end: Vec3, diameter: Option<f64>) -> HostSegmentSpanDto {
        HostSegmentSpanDto {
            id: id.to_string(),
            start,
            end,
            diameter,
        }
    }

    fn request(
        tip_pos: Vec3,
        member_max_angle_from_vertical_deg: f64,
        segments: Vec<HostSegmentSpanDto>,
    ) -> FindMergeAttachmentKnotRequest {
        FindMergeAttachmentKnotRequest {
            tip_pos,
            model_id: Some("m".to_string()),
            member_max_angle_from_vertical_deg,
            segments,
        }
    }

    #[test]
    fn picks_highest_legal_sample_below_tip() {
        // Tip exactly at the shaft top: the top sample is rejected (vDist = 0)
        // and the next 0.5mm step is the highest legal knot.
        let req = request(
            v(0.0, 0.0, 10.0),
            45.0,
            vec![segment(
                "seg-a",
                v(0.0, 0.0, 0.0),
                v(0.0, 0.0, 10.0),
                Some(2.5),
            )],
        );
        let result = find_merge_attachment_knot(&req);
        let knot = result.knot.expect("knot");
        assert_eq!(knot.segment_id, "seg-a");
        assert!((knot.t - 0.95).abs() < 1e-12, "t = {}", knot.t);
        assert!((knot.pos.z - 9.5).abs() < 1e-12, "z = {}", knot.pos.z);
        assert_eq!(knot.diameter, 2.5);
        assert!((knot.host_span_mm - 10.0).abs() < 1e-12);
        assert_eq!(result.steep_min_rise_deg, 45.0);
        assert!(result.max_rise_deg > 89.0);
    }

    #[test]
    fn steep_gate_uses_member_max_angle() {
        // Grid mode with a 60° minimum branch rise asks for a 60° gate.
        let req = request(
            v(5.0, 0.0, 10.0),
            30.0,
            vec![segment("shaft", v(0.0, 0.0, 0.0), v(0.0, 0.0, 10.0), None)],
        );
        let result = find_merge_attachment_knot(&req);
        assert_eq!(result.steep_min_rise_deg, 60.0);
        let knot = result.knot.expect("knot");
        // z = 10 - 5 * tan(60°) = 1.34...; the first 0.5mm sample at or below
        // that is z = 1.0.
        assert!((knot.pos.z - 1.0).abs() < 1e-12, "z = {}", knot.pos.z);
        assert!(result.max_rise_deg >= 60.0);
    }

    #[test]
    fn no_steep_sample_returns_null_with_max_rise() {
        let req = request(
            v(5.0, 0.0, 4.0),
            45.0,
            vec![segment("shaft", v(0.0, 0.0, 0.0), v(0.0, 0.0, 4.0), None)],
        );
        let result = find_merge_attachment_knot(&req);
        assert!(result.knot.is_none());
        assert!(result.max_rise_deg > 0.0 && result.max_rise_deg < 45.0);
    }

    #[test]
    fn samples_beyond_span_cap_are_ignored_before_max_rise() {
        let req = request(
            v(13.0, 0.0, 10.0),
            45.0,
            vec![segment("shaft", v(0.0, 0.0, 0.0), v(0.0, 0.0, 10.0), None)],
        );
        let result = find_merge_attachment_knot(&req);
        assert!(result.knot.is_none());
        assert_eq!(result.max_rise_deg, 0.0);
    }

    #[test]
    fn earlier_segment_wins_exact_z_tie() {
        let req = request(
            v(0.0, 0.0, 10.0),
            45.0,
            vec![
                segment("first", v(0.0, 0.0, 0.0), v(0.0, 0.0, 10.0), None),
                segment("second", v(0.0, 0.0, 0.0), v(0.0, 0.0, 10.0), None),
            ],
        );
        let result = find_merge_attachment_knot(&req);
        assert_eq!(result.knot.expect("knot").segment_id, "first");
    }

    #[test]
    fn higher_segment_knot_wins_even_if_listed_later() {
        let req = request(
            v(0.0, 0.0, 12.0),
            45.0,
            vec![
                segment("lower", v(0.0, 0.0, 0.0), v(0.0, 0.0, 5.0), None),
                segment("upper", v(0.0, 0.0, 5.0), v(0.0, 0.0, 12.0), None),
            ],
        );
        let result = find_merge_attachment_knot(&req);
        let knot = result.knot.expect("knot");
        assert_eq!(knot.segment_id, "upper");
        assert!((knot.pos.z - 11.5).abs() < 1e-12);
    }

    #[test]
    fn long_span_is_capped_at_256_steps() {
        let req = request(
            v(0.0, 0.0, 200.0),
            45.0,
            vec![segment("shaft", v(0.0, 0.0, 0.0), v(0.0, 0.0, 200.0), None)],
        );
        let result = find_merge_attachment_knot(&req);
        let knot = result.knot.expect("knot");
        assert!((knot.t - 255.0 / 256.0).abs() < 1e-12, "t = {}", knot.t);
        assert!((knot.pos.z - 200.0 * 255.0 / 256.0).abs() < 1e-9);
    }

    #[test]
    fn knot_diameter_uses_js_truthiness_fallback() {
        let req = request(
            v(0.0, 0.0, 10.0),
            45.0,
            vec![
                segment("zero", v(0.0, 0.0, 0.0), v(0.0, 0.0, 10.0), Some(0.0)),
                segment("missing", v(0.0, 0.0, 0.0), v(0.0, 0.0, 8.0), None),
            ],
        );
        let result = find_merge_attachment_knot(&req);
        // 'zero' has the higher knot and gets the fallback diameter.
        let knot = result.knot.expect("knot");
        assert_eq!(knot.segment_id, "zero");
        assert_eq!(knot.diameter, 1.0);

        let missing_only = request(
            v(0.0, 0.0, 10.0),
            45.0,
            vec![segment(
                "missing",
                v(0.0, 0.0, 0.0),
                v(0.0, 0.0, 10.0),
                None,
            )],
        );
        assert_eq!(
            find_merge_attachment_knot(&missing_only)
                .knot
                .expect("knot")
                .diameter,
            1.0
        );
    }

    #[test]
    fn handler_serializes_result_and_null() {
        let matched = handle_find_merge_attachment_knot(request(
            v(0.0, 0.0, 10.0),
            45.0,
            vec![segment(
                "shaft",
                v(0.0, 0.0, 0.0),
                v(0.0, 0.0, 10.0),
                Some(1.75),
            )],
        ));
        assert_eq!(matched["status"], json!(0));
        assert_eq!(matched["result"]["knot"]["segmentId"], json!("shaft"));
        assert_eq!(matched["result"]["knot"]["diameter"], json!(1.75));
        assert_eq!(matched["result"]["knot"]["hostSpanMm"], json!(10.0));
        assert_eq!(matched["result"]["steepMinRiseDeg"], json!(45.0));

        let missed = handle_find_merge_attachment_knot(request(
            v(5.0, 0.0, 4.0),
            45.0,
            vec![segment("shaft", v(0.0, 0.0, 0.0), v(0.0, 0.0, 4.0), None)],
        ));
        assert_eq!(missed["status"], json!(0));
        assert!(missed["result"]["knot"].is_null());
    }
}
