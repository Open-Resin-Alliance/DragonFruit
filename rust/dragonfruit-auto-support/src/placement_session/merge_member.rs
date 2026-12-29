//! Native port of `placeOneCandidate`'s merge-host leaf/branch member build
//! from `src/supports/autoSupport/autoPlace.ts`.
//!
//! Once the JS planner has resolved the merge host and selected the attachment
//! knot (through `find_merge_host` + `find_merge_attachment_knot`), it hands
//! the knot and the active sizing band to this stateless op instead of
//! building the member in JS:
//!
//! ```text
//! request  { op: "build_merge_member",
//!            cacheKey: string,
//!            modelId: string,
//!            tipPos: {x,y,z} | [x,y,z],
//!            tipNormal: {x,y,z} | [x,y,z],
//!            tipDiameterMm?: number,
//!            host: { hostId: string, attachmentCount: number },
//!            knot: { id?: string,
//!                    pos: {x,y,z} | [x,y,z],
//!                    diameterMm?: number,
//!                    segmentId?: string,
//!                    t?: number },
//!            origin?: string,
//!            settings: {
//!                shaftDiameterMm, tipContactDiameterMm, tipLengthMm,
//!                tipPenetrationMm, rootsDiameterMm?,
//!                tipBodyDiameterMm?, tipConeAngleMode?,
//!                tipAdaptiveConeAngleOffsetDeg?,
//!                leafCapOrbit?, leafRimSlackDeg?,
//!                memberMaxAngleFromVerticalDeg?, memberHostShaftRatio?,
//!                maxAttachmentsPerTrunk?, blockedTriangleIndices?
//!            } }
//! response { status: 0,
//!            result: {
//!                memberKind: "leaf" | "branch" | null,
//!                memberEntity: object | null,
//!                parentKnot: object | null,
//!                capacityBlocked: boolean,
//!                collisionBlocked: boolean,
//!                refusalReason: string | null,
//!                spanMm: number, angleDeg: number, knotDiameterMm: number,
//!                departureAngleDeg: number | null,
//!                maxAngleDeg: number | null,
//!                sizingOverrides: object | null
//!            } }
//! ```
//!
//! Mirrored semantics (see `autoPlace.ts`, merge-host branch):
//! - Knot → tip span decides leaf (`<= MAX_LEAF_SPAN_BEFORE_BRANCH_MM`) vs
//!   branch. A leaf that fails its verticality gate, collision gate or capacity
//!   gate does NOT fall into the branch builder; only a span past the threshold
//!   does.
//! - `parentKnot.diameter = hostSegmentDiameter + 0.125` (rendered joint-size
//!   offset), while the leaf cone body and the branch host-diameter floor use
//!   the raw host segment diameter.
//! - Leaf cap anchor: extracted only when `leafCapOrbit`, mesh present and
//!   `tipNormal.z <= sin(5°)`; kept only when `downwardTriCount > 0`; the
//!   surface normal orbits toward the knot at the 45° cap limit.
//! - Explicit `tipDiameterMm` is clamped to `MIN_CONTACT_TIP_DIAMETER_MM` and
//!   stamped onto the leaf cone BEFORE the leaf collision/capacity gates, but
//!   onto the branch cone AFTER its departure-stability and capacity gates.
//! - Capacity is always the last gate (right before commit); `limit <= 0`
//!   disables it, and an omitted/null `maxAttachmentsPerTrunk` uses 12.
//! - Branch build tries the host-ratio-floored shaft first
//!   (`max(bandShaft, hostDiameter * memberHostShaftRatio)`), then falls back
//!   to the band shaft when the floored build is rejected and strictly larger.
//!   The JS merge call passes no branch-cone cache, so the merge path has no
//!   "all blocked" terminal short-circuit; the fallback always runs.
//! - Stability: chord gate `span <= maxEulerBucklingSpanMm(bandShaft)` and
//!   `angle <= maxStableAngleForSpanDeg(span, min(50, memberMaxAngle), bandShaft)`;
//!   after building, the first shaft segment must satisfy
//!   `departureAngle <= maxStableAngleForSpanDeg(shaftLen, min(50, memberMaxAngle), bandShaft)`.
//!
//! Not mirrored here (JS-side draft work): knot-id allocation (`freeKnotId`),
//! attachment counting (`countAttachmentsOnHost` — the caller passes
//! `attachmentCount`), draft insertion, tip-index commit, `settingsCodeHex`
//! encoding (`sizingOverrides` is returned so the caller can encode the exact
//! override set), and the standalone-trunk fallback when this op refuses.
//!
//! Registration in `placement_session/mod.rs`:
//! 1. add `mod merge_member;` next to `mod merge_attachment;`
//! 2. add a dispatch arm under `handle_request`:
//!    ```ignore
//!    "build_merge_member" => {
//!        match parse_request::<merge_member::BuildMergeMemberRequest>(&value) {
//!            Ok(request) => {
//!                let Some(geometry) = get_query_geometry(&request.cache_key) else {
//!                    return error_response(
//!                        STATUS_GEOMETRY,
//!                        "native geometry is not prepared for build_merge_member",
//!                    );
//!                };
//!                merge_member::handle(&geometry, request)
//!            }
//!            Err(error) => error_response(STATUS_BAD_REQUEST, &error),
//!        }
//!    }
//!    ```
//! The op is stateless, so it needs no session id.

use std::f64::consts::PI;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use super::fan;
use super::geometry::{self, PreparedGeometry};
use super::merge_attachment::{
    find_merge_attachment_knot_in_draft, steep_min_rise_deg, MergeAttachmentKnotDto,
};
use super::merge_host::{find_merge_host_in_draft, MergeHostMatchDto};
use super::protocol::{
    ContactConeEntity, HostEntity, KnotEntity, LeafCapAnchorDto, LeafEntity, Vec3,
    STATUS_BAD_REQUEST, STATUS_GEOMETRY, STATUS_SESSION,
};
use super::settings::SessionSettings;
use super::Session;
use crate::placement_session::STATUS_OK;

// ---------------------------------------------------------------------------
// JS constants (autoPlace.ts / constants.ts / settings.ts / treeSynthesis.ts)
// ---------------------------------------------------------------------------

/// `MAX_LEAF_SPAN_BEFORE_BRANCH_MM` (`constants.ts:72`).
const MAX_LEAF_SPAN_BEFORE_BRANCH_MM: f64 = 4.5;
/// `MIN_CONTACT_TIP_DIAMETER_MM` (`settings.ts:80`).
const MIN_CONTACT_TIP_DIAMETER_MM: f64 = 0.26;
/// `LEAF_CAP_DOWNWARD_NZ_LIMIT = sin(5°)` (`autoPlace.ts:664`).
const LEAF_CAP_DOWNWARD_NZ_LIMIT: f64 = 0.08715574274765817;
/// `DEFAULT_CAP_LIMIT_RAD` (`PlacementNormalSynthesis.ts:67`).
const DEFAULT_CAP_LIMIT_RAD: f64 = 45.0 * PI / 180.0;
/// Knot→tip vertical distance below which the merge leaf is skipped as too
/// shallow (`autoPlace.ts` merge-host branch).
const MIN_LEAF_VERTICAL_DISTANCE_MM: f64 = 1.5;
/// `auto.maxAttachmentsPerTrunk ?? 12`.
const DEFAULT_MAX_ATTACHMENTS_PER_TRUNK: f64 = 12.0;
/// `findMergeAttachmentKnot` fallback knob shaft diameter.
const DEFAULT_KNOT_DIAMETER_MM: f64 = 1.0;
/// Rendered knot diameter offset (`autoPlace.ts`: `knotDiameter + 0.125`).
const KNOT_RENDER_DIAMETER_OFFSET_MM: f64 = 0.125;
/// Merge branch departure gate caps the user angle at 50°.
const MAX_BRANCH_BASE_ANGLE_DEG: f64 = 50.0;

// Refusal reasons mirroring the JS merge-host skip logs.
const REASON_KNOT_ABOVE_TIP: &str = "knotAboveTip";
const REASON_TOO_SHALLOW: &str = "tooShallow";
const REASON_LEAF_COLLISION: &str = "leafCollision";
const REASON_CANTILEVER_UNSTABLE: &str = "cantileverUnstable";
const REASON_BRANCH_CONTACT_BLOCKED: &str = "branchContactBlocked";
const REASON_BRANCH_COLLISION: &str = "branchCollision";
const REASON_DEPARTURE_UNSTABLE: &str = "departureUnstable";
const REASON_CAPACITY: &str = "capacity";

// ---------------------------------------------------------------------------
// Request / response DTOs
// ---------------------------------------------------------------------------

fn d_tip_body_diameter() -> f64 {
    1.0
}
fn d_tip_cone_angle_mode() -> String {
    "normal".to_string()
}
fn d_adaptive_cone_offset() -> f64 {
    30.0
}
fn d_true() -> bool {
    true
}
fn d_member_max_angle() -> f64 {
    30.0
}
fn d_member_host_ratio() -> f64 {
    0.7
}

/// Host entity the member attaches to. `attachmentCount` is the JS
/// `countAttachmentsOnHost(hostTypeId, hostId, draft)` value at call time.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeMemberHostDto {
    pub host_id: String,
    #[serde(default)]
    pub attachment_count: u32,
}

/// Resolved host knot (output of `find_merge_attachment_knot` + `freeKnotId`).
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeMemberKnotDto {
    /// `freeKnotId(draft, "auto-merge-<candidateId>")`; generated when absent.
    #[serde(default)]
    pub id: Option<String>,
    pub pos: Vec3,
    /// Host segment diameter (`find_merge_attachment_knot`'s `diameter`).
    #[serde(default)]
    pub diameter_mm: Option<f64>,
    #[serde(default)]
    pub segment_id: String,
    #[serde(default)]
    pub t: f64,
}

/// Active sizing band + live support settings snapshot read by the JS merge
/// branch. `shaftDiameterMm`/`tipContactDiameterMm`/`tipLengthMm`/
/// `tipPenetrationMm` are the exact `activeSizingBand(auto)` values.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeMemberSettingsDto {
    pub shaft_diameter_mm: f64,
    pub tip_contact_diameter_mm: f64,
    pub tip_length_mm: f64,
    pub tip_penetration_mm: f64,
    #[serde(default)]
    pub roots_diameter_mm: Option<f64>,
    #[serde(default = "d_tip_body_diameter")]
    pub tip_body_diameter_mm: f64,
    #[serde(default = "d_tip_cone_angle_mode")]
    pub tip_cone_angle_mode: String,
    #[serde(default = "d_adaptive_cone_offset")]
    pub tip_adaptive_cone_angle_offset_deg: f64,
    #[serde(default = "d_true")]
    pub leaf_cap_orbit: bool,
    #[serde(default)]
    pub leaf_rim_slack_deg: f64,
    /// `memberMaxAngleFromVerticalDeg(gridEnabled)` — resolved on the JS side.
    #[serde(default = "d_member_max_angle")]
    pub member_max_angle_from_vertical_deg: f64,
    /// `auto.memberHostShaftRatio ?? getSettings().autoSupport?.memberHostShaftRatio ?? 0.7`.
    #[serde(default = "d_member_host_ratio")]
    pub member_host_shaft_ratio: f64,
    /// `auto.maxAttachmentsPerTrunk ?? 12`; `<= 0` disables the capacity gate.
    #[serde(default)]
    pub max_attachments_per_trunk: Option<f64>,
    /// Support-blocker mask triangles (`isSupportBlockedContactPoint`).
    #[serde(default)]
    pub blocked_triangle_indices: Vec<u32>,
}

impl Default for MergeMemberSettingsDto {
    fn default() -> Self {
        Self {
            shaft_diameter_mm: 1.0,
            tip_contact_diameter_mm: 0.28,
            tip_length_mm: 2.5,
            tip_penetration_mm: 0.05,
            roots_diameter_mm: None,
            tip_body_diameter_mm: d_tip_body_diameter(),
            tip_cone_angle_mode: d_tip_cone_angle_mode(),
            tip_adaptive_cone_angle_offset_deg: d_adaptive_cone_offset(),
            leaf_cap_orbit: d_true(),
            leaf_rim_slack_deg: 0.0,
            member_max_angle_from_vertical_deg: d_member_max_angle(),
            member_host_shaft_ratio: d_member_host_ratio(),
            max_attachments_per_trunk: None,
            blocked_triangle_indices: Vec::new(),
        }
    }
}

/// Request for the stateless `build_merge_member` op.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildMergeMemberRequest {
    pub cache_key: String,
    pub model_id: String,
    pub tip_pos: Vec3,
    pub tip_normal: Vec3,
    /// `candidate.tipDiameterMm`; absent leaves the cone uncapped.
    #[serde(default)]
    pub tip_diameter_mm: Option<f64>,
    pub host: MergeMemberHostDto,
    pub knot: MergeMemberKnotDto,
    /// `hostedOriginForSource(candidate.source)`.
    #[serde(default)]
    pub origin: Option<String>,
    #[serde(default)]
    pub settings: MergeMemberSettingsDto,
}

/// Sizing overrides the JS `buildLeafData` / `buildBranchData` would have
/// encoded into `settingsCodeHex` for this member.
#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MergeMemberSizingOverridesDto {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shaft_diameter_mm: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tip_contact_diameter_mm: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tip_body_diameter_mm: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tip_length_mm: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tip_penetration_mm: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub roots_diameter_mm: Option<f64>,
}

/// Result of the merge-host member decision + build.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildMergeMemberResultDto {
    /// `"leaf"` or `"branch"` once the span decision reached a kind.
    pub member_kind: Option<String>,
    /// Built `Leaf` or `Branch` entity; present only when ready to commit.
    pub member_entity: Option<Value>,
    /// Resolved knot (with the +0.125 render offset); present for every
    /// request that supplied a knot.
    pub parent_knot: Option<KnotEntity>,
    pub capacity_blocked: bool,
    pub collision_blocked: bool,
    pub refusal_reason: Option<String>,
    /// Knot → tip 3D span (`leafSpanMm`).
    pub span_mm: f64,
    /// Knot → tip chord angle from vertical (`atan2(hDist, vDist)`).
    pub angle_deg: f64,
    /// Raw host segment diameter used as the leaf cone body / branch host floor.
    pub knot_diameter_mm: f64,
    /// Branch first-shaft departure angle from vertical (null when no joint).
    pub departure_angle_deg: Option<f64>,
    /// Branch chord stability limit (`maxMergeAngleDeg`).
    pub max_angle_deg: Option<f64>,
    /// Overrides the caller can feed to `applySizingOverridesToSettings`.
    pub sizing_overrides: Option<MergeMemberSizingOverridesDto>,
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn session_settings_from(dto: &MergeMemberSettingsDto) -> SessionSettings {
    let mut settings = SessionSettings::default();
    settings.shaft_diameter_mm = dto.shaft_diameter_mm;
    settings.tip_contact_diameter_mm = dto.tip_contact_diameter_mm;
    settings.tip_body_diameter_mm = dto.tip_body_diameter_mm;
    settings.tip_length_mm = dto.tip_length_mm;
    settings.tip_penetration_mm = dto.tip_penetration_mm;
    if let Some(roots_diameter_mm) = dto.roots_diameter_mm {
        settings.roots_diameter_mm = roots_diameter_mm;
    }
    settings.tip_cone_angle_mode = dto.tip_cone_angle_mode.clone();
    settings.tip_adaptive_cone_angle_offset_deg = dto.tip_adaptive_cone_angle_offset_deg;
    settings.leaf_cap_orbit = dto.leaf_cap_orbit;
    settings.leaf_rim_slack_deg = dto.leaf_rim_slack_deg;
    settings.member_host_shaft_ratio = dto.member_host_shaft_ratio;
    settings.blocked_triangle_indices = dto.blocked_triangle_indices.clone();
    settings
}

/// `applyExplicitTipCapToCone` (`autoPlace.ts:497`, matching `fan.rs`).
fn apply_explicit_tip_cap(cone: &ContactConeEntity, tip_diameter_mm: f64) -> ContactConeEntity {
    let capped = MIN_CONTACT_TIP_DIAMETER_MM.max(tip_diameter_mm);
    let mut next = cone.clone();
    let current = if cone.profile.contact_diameter_mm > 0.0 {
        cone.profile.contact_diameter_mm
    } else {
        capped
    };
    next.profile.contact_diameter_mm = current.min(capped);
    next.profile.max_contact_diameter_mm = Some(capped);
    next
}

/// `isHostAtAttachmentCapacity` (`autoPlace.ts:2302`), with the JS default
/// limit `12` when `auto.maxAttachmentsPerTrunk` is absent/null.
fn host_at_attachment_capacity(host: &MergeMemberHostDto, limit: Option<f64>) -> bool {
    let limit = limit.unwrap_or(DEFAULT_MAX_ATTACHMENTS_PER_TRUNK);
    if limit <= 0.0 {
        return false;
    }
    host.attachment_count as f64 >= limit
}

fn branch_first_joint_pos(branch: &HostEntity) -> Option<Vec3> {
    branch
        .segments
        .first()
        .and_then(|segment| segment.top_joint.as_ref())
        .map(|joint| joint.pos)
}

fn branch_departure_angle_deg(branch: &HostEntity, knot_pos: Vec3) -> f64 {
    branch_first_joint_pos(branch)
        .map(|first_joint| geometry::member_departure_angle_from_vertical_deg(knot_pos, first_joint))
        .unwrap_or(0.0)
}

fn branch_departure_shaft_exceeds_stability(
    branch: &HostEntity,
    knot_pos: Vec3,
    base_max_angle_deg: f64,
    shaft_diameter_mm: f64,
) -> bool {
    let Some(first_joint) = branch_first_joint_pos(branch) else {
        return false;
    };
    let shaft_len_mm = (first_joint - knot_pos).hypot();
    let dep_angle_deg = geometry::member_departure_angle_from_vertical_deg(knot_pos, first_joint);
    dep_angle_deg > geometry::max_stable_angle_for_span_deg(
        shaft_len_mm,
        base_max_angle_deg,
        shaft_diameter_mm,
    )
}

/// Build one hosted branch for a fixed shaft diameter and apply the JS merge
/// rejection callback: `supportData.error` (`blocked`) or
/// `branchCollidesWithSDF(branch)` rejects the attempt.
fn try_build_branch_for_shaft(
    geom: &PreparedGeometry,
    settings: &SessionSettings,
    request: &BuildMergeMemberRequest,
    parent_knot: &KnotEntity,
    shaft_mm: f64,
    tip_contact_dia_mm: f64,
) -> Option<HostEntity> {
    let band = &request.settings;
    let (branch, blocked) = fan::build_branch_for_op(
        geom,
        settings,
        request.tip_pos,
        request.tip_normal,
        &request.model_id,
        parent_knot.clone(),
        shaft_mm,
        Some(tip_contact_dia_mm),
        Some(band.tip_length_mm),
        Some(band.tip_penetration_mm),
        None,
        false,
        None,
    );
    if blocked || geometry::branch_collides_with_sdf(geom, &branch) {
        return None;
    }
    Some(branch)
}

fn result_shell(
    knot_diameter_mm: f64,
    parent_knot: KnotEntity,
    span_mm: f64,
    angle_deg: f64,
) -> BuildMergeMemberResultDto {
    BuildMergeMemberResultDto {
        member_kind: None,
        member_entity: None,
        parent_knot: Some(parent_knot),
        capacity_blocked: false,
        collision_blocked: false,
        refusal_reason: None,
        span_mm,
        angle_deg,
        knot_diameter_mm,
        departure_angle_deg: None,
        max_angle_deg: None,
        sizing_overrides: None,
    }
}

fn leaf_sizing_overrides(
    band: &MergeMemberSettingsDto,
    host_diameter_mm: f64,
    tip_contact_dia_mm: f64,
) -> MergeMemberSizingOverridesDto {
    let settings_tip_contact_dia_mm = if host_diameter_mm > 0.0 {
        tip_contact_dia_mm.min(host_diameter_mm)
    } else {
        tip_contact_dia_mm
    };
    MergeMemberSizingOverridesDto {
        shaft_diameter_mm: None,
        tip_contact_diameter_mm: Some(settings_tip_contact_dia_mm),
        tip_body_diameter_mm: Some(host_diameter_mm),
        tip_length_mm: Some(band.tip_length_mm),
        tip_penetration_mm: Some(band.tip_penetration_mm),
        roots_diameter_mm: None,
    }
}

fn branch_sizing_overrides(
    band: &MergeMemberSettingsDto,
    shaft_mm: f64,
    tip_contact_dia_mm: f64,
) -> MergeMemberSizingOverridesDto {
    MergeMemberSizingOverridesDto {
        shaft_diameter_mm: Some(shaft_mm),
        tip_contact_diameter_mm: Some(tip_contact_dia_mm),
        tip_body_diameter_mm: None,
        tip_length_mm: Some(band.tip_length_mm),
        tip_penetration_mm: Some(band.tip_penetration_mm),
        roots_diameter_mm: band.roots_diameter_mm,
    }
}

fn finish_member_entity<T: Serialize>(entity: &T) -> Option<Value> {
    serde_json::to_value(entity).ok()
}

// ---------------------------------------------------------------------------
// Leaf path
// ---------------------------------------------------------------------------

fn build_merge_leaf(
    geom: &PreparedGeometry,
    settings: &SessionSettings,
    request: &BuildMergeMemberRequest,
    parent_knot: KnotEntity,
    knot_diameter_mm: f64,
    span_mm: f64,
    v_dist: f64,
    angle_deg: f64,
    capped_tip: Option<f64>,
) -> BuildMergeMemberResultDto {
    let band = &request.settings;
    let mut result = result_shell(knot_diameter_mm, parent_knot.clone(), span_mm, angle_deg);
    result.member_kind = Some("leaf".to_string());

    if v_dist <= 0.0 {
        result.refusal_reason = Some(REASON_KNOT_ABOVE_TIP.to_string());
        return result;
    }
    if v_dist < MIN_LEAF_VERTICAL_DISTANCE_MM {
        result.refusal_reason = Some(REASON_TOO_SHALLOW.to_string());
        return result;
    }

    let tip_contact_dia_mm = capped_tip.unwrap_or(band.tip_contact_diameter_mm);
    let mut leaf_surface_normal = request.tip_normal;
    let mut merge_cap_anchor: Option<LeafCapAnchorDto> = None;
    if band.leaf_cap_orbit && request.tip_normal.z <= LEAF_CAP_DOWNWARD_NZ_LIMIT {
        if let Some(anchor) = geometry::extract_leaf_cap_anchor_at(
            geom,
            request.tip_pos,
            request.tip_normal,
            tip_contact_dia_mm * 0.5,
            band.leaf_rim_slack_deg,
        ) {
            // JS merge keeps the anchor only when the descriptor found
            // downward cap triangles (`if (cap.downwardTriCount > 0)`).
            if anchor.downward_tri_count > 0 {
                leaf_surface_normal = geometry::orbit_leaf_cap_anchor_toward_knot(
                    request.tip_pos,
                    parent_knot.pos,
                    &anchor,
                    DEFAULT_CAP_LIMIT_RAD,
                );
                merge_cap_anchor = Some(anchor);
            }
        }
    }

    let mut leaf: LeafEntity = fan::build_leaf_data(
        geom,
        settings,
        request.tip_pos,
        leaf_surface_normal,
        &request.model_id,
        &parent_knot,
        // Cone body = the HOST shaft, not the +0.125 rendered knot.
        knot_diameter_mm,
        Some(tip_contact_dia_mm),
        Some(band.tip_length_mm),
        Some(band.tip_penetration_mm),
        merge_cap_anchor.as_ref(),
    );
    if let Some(capped) = capped_tip {
        leaf.contact_cone = apply_explicit_tip_cap(&leaf.contact_cone, capped);
    }

    // JS also tests `supportData.error` before this gate, but `buildLeafData`
    // never stamps an error on either its native or JS fallback path.
    if geometry::contact_cone_collides(geom, parent_knot.pos, &leaf.contact_cone) {
        result.collision_blocked = true;
        result.refusal_reason = Some(REASON_LEAF_COLLISION.to_string());
        return result;
    }

    // Capacity is checked last, right before commit.
    if host_at_attachment_capacity(&request.host, band.max_attachments_per_trunk) {
        result.capacity_blocked = true;
        result.refusal_reason = Some(REASON_CAPACITY.to_string());
        return result;
    }

    leaf.origin = request.origin.clone();
    // JS `buildLeafData` deletes the native builder's `generatedBy`.
    leaf.generated_by = None;
    result.member_entity = finish_member_entity(&leaf);
    result.sizing_overrides = Some(leaf_sizing_overrides(
        band,
        knot_diameter_mm,
        tip_contact_dia_mm,
    ));
    result
}

// ---------------------------------------------------------------------------
// Branch path
// ---------------------------------------------------------------------------

fn build_merge_branch(
    geom: &PreparedGeometry,
    settings: &SessionSettings,
    request: &BuildMergeMemberRequest,
    parent_knot: KnotEntity,
    knot_diameter_mm: f64,
    span_mm: f64,
    angle_deg: f64,
    capped_tip: Option<f64>,
) -> BuildMergeMemberResultDto {
    let band = &request.settings;
    let mut result = result_shell(knot_diameter_mm, parent_knot.clone(), span_mm, angle_deg);
    result.member_kind = Some("branch".to_string());

    let band_shaft_mm = band.shaft_diameter_mm;
    let base_max_angle_deg = MAX_BRANCH_BASE_ANGLE_DEG.min(band.member_max_angle_from_vertical_deg);
    let max_span_mm = geometry::max_euler_buckling_span_mm(band_shaft_mm);
    let max_angle_deg =
        geometry::max_stable_angle_for_span_deg(span_mm, base_max_angle_deg, band_shaft_mm);
    result.max_angle_deg = Some(max_angle_deg);

    if span_mm > max_span_mm || angle_deg > max_angle_deg {
        result.refusal_reason = Some(REASON_CANTILEVER_UNSTABLE.to_string());
        return result;
    }

    let tip_contact_dia_mm = capped_tip.unwrap_or(band.tip_contact_diameter_mm);

    // `buildHostedBranch` starts with the blocked-contact test.
    if geometry::is_support_blocked_contact_point(geom, settings, request.tip_pos, None) {
        result.collision_blocked = true;
        result.refusal_reason = Some(REASON_BRANCH_CONTACT_BLOCKED.to_string());
        return result;
    }

    // The JS merge call passes no branch-cone cache, so `tryBuildForShaft`
    // never sets `terminal`; a rejected floored build always retries at the
    // band shaft when the floored shaft is strictly larger.
    let floored_shaft_mm = band_shaft_mm.max(knot_diameter_mm * band.member_host_shaft_ratio);
    let mut built: Option<(HostEntity, f64)> = None;
    if let Some(branch) = try_build_branch_for_shaft(
        geom,
        settings,
        request,
        &parent_knot,
        floored_shaft_mm,
        tip_contact_dia_mm,
    ) {
        built = Some((branch, floored_shaft_mm));
    } else if floored_shaft_mm > band_shaft_mm {
        if let Some(branch) = try_build_branch_for_shaft(
            geom,
            settings,
            request,
            &parent_knot,
            band_shaft_mm,
            tip_contact_dia_mm,
        ) {
            built = Some((branch, band_shaft_mm));
        }
    }

    let Some((mut branch, shaft_mm)) = built else {
        result.collision_blocked = true;
        result.refusal_reason = Some(REASON_BRANCH_COLLISION.to_string());
        return result;
    };

    let departure_angle_deg = branch_departure_angle_deg(&branch, parent_knot.pos);
    result.departure_angle_deg = Some(departure_angle_deg);
    if branch_departure_shaft_exceeds_stability(
        &branch,
        parent_knot.pos,
        base_max_angle_deg,
        band_shaft_mm,
    ) {
        result.refusal_reason = Some(REASON_DEPARTURE_UNSTABLE.to_string());
        return result;
    }

    // Capacity is checked last, before the explicit cap stamp and commit.
    if host_at_attachment_capacity(&request.host, band.max_attachments_per_trunk) {
        result.capacity_blocked = true;
        result.refusal_reason = Some(REASON_CAPACITY.to_string());
        return result;
    }

    if let Some(capped) = capped_tip {
        if let Some(cone) = branch.contact_cone.as_ref() {
            branch.contact_cone = Some(apply_explicit_tip_cap(cone, capped));
        }
    }
    branch.origin = request.origin.clone();
    // JS `buildBranchData` deletes the native builder's `generatedBy`.
    branch.generated_by = None;
    result.member_entity = finish_member_entity(&branch);
    result.sizing_overrides = Some(branch_sizing_overrides(
        band,
        shaft_mm,
        tip_contact_dia_mm,
    ));
    result
}

// ---------------------------------------------------------------------------
// Public entry points
// ---------------------------------------------------------------------------

/// Reproduce `placeOneCandidate`'s merge-host leaf-vs-branch member build.
pub fn build_merge_member(
    geom: &PreparedGeometry,
    request: &BuildMergeMemberRequest,
) -> BuildMergeMemberResultDto {
    let settings = session_settings_from(&request.settings);
    let knot_pos = request.knot.pos;
    let knot_diameter_mm = request.knot.diameter_mm.unwrap_or(DEFAULT_KNOT_DIAMETER_MM);
    let parent_knot = KnotEntity {
        id: request
            .knot
            .id
            .clone()
            .unwrap_or_else(|| Uuid::new_v4().to_string()),
        parent_shaft_id: if request.knot.segment_id.is_empty() {
            request.host.host_id.clone()
        } else {
            request.knot.segment_id.clone()
        },
        t: Some(request.knot.t),
        pos: knot_pos,
        // KnotRenderer subtracts 0.1, JointRenderer subtracts 0.075 from a
        // shaft + 0.1 joint — shaft + 0.125 renders at joint size.
        diameter: Some(knot_diameter_mm + KNOT_RENDER_DIAMETER_OFFSET_MM),
    };

    // Leaf/branch decision on the ACTUAL span the member will bridge.
    let dx = request.tip_pos.x - knot_pos.x;
    let dy = request.tip_pos.y - knot_pos.y;
    let v_dist = request.tip_pos.z - knot_pos.z;
    let h_dist = (dx * dx + dy * dy).sqrt();
    let leaf_span_mm = (dx * dx + dy * dy + v_dist * v_dist).sqrt();
    let angle_deg = (h_dist.atan2(v_dist) * 180.0) / PI;
    let capped_tip = request
        .tip_diameter_mm
        .map(|diameter| MIN_CONTACT_TIP_DIAMETER_MM.max(diameter));

    if leaf_span_mm <= MAX_LEAF_SPAN_BEFORE_BRANCH_MM {
        build_merge_leaf(
            geom,
            &settings,
            request,
            parent_knot,
            knot_diameter_mm,
            leaf_span_mm,
            v_dist,
            angle_deg,
            capped_tip,
        )
    } else {
        build_merge_branch(
            geom,
            &settings,
            request,
            parent_knot,
            knot_diameter_mm,
            leaf_span_mm,
            angle_deg,
            capped_tip,
        )
    }
}

pub(crate) fn handle(geom: &PreparedGeometry, request: BuildMergeMemberRequest) -> Value {
    let result = build_merge_member(geom, &request);
    json!({ "status": STATUS_OK, "result": result })
}

// ---------------------------------------------------------------------------
// Combined merge-host → knot → member flow
// ---------------------------------------------------------------------------

/// Refusal returned when the host has no legal steep attachment sample.
pub const REFUSAL_NO_STEEP_ATTACHMENT: &str = "noSteepAttachment";

/// `hostedOriginForSource` (`autoPlace.ts`): the origin a hosted member stamps
/// on its entity for each candidate source.
pub fn hosted_origin_for_source(source: &str) -> Option<&'static str> {
    match source {
        "voxel" | "minima" | "intersection" => Some("island"),
        "stabilization" => Some("stabilizer"),
        "overhang" => Some("overhang"),
        "reinforcement" => Some("reinforcement"),
        _ => None,
    }
}

/// Request for the combined `resolve_merge_member` op.
///
/// It runs the complete `placeOneCandidate` merge-host chain against one
/// synced session draft: `findMergeHost` (with the JS grid-host exclusion),
/// the steep-knot scan over the host's resolved segment spans, and the
/// leaf/branch member build. No session state is mutated; `parentKnot.id` is
/// allocated from the session draft with `freeKnotId` like the JS path.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveMergeMemberRequest {
    pub session_id: u32,
    pub expected_version: u64,
    pub cache_key: String,
    /// `candidate.id`, used for `freeKnotId(draft, "auto-merge-<candidateId>")`.
    pub candidate_id: String,
    pub model_id: String,
    /// `candidate.source`; mapped to the hosted origin exactly like JS.
    pub source: String,
    pub tip_pos: Vec3,
    pub tip_normal: Vec3,
    #[serde(default)]
    pub tip_diameter_mm: Option<f64>,
    pub reach_mm: f64,
    pub load_weight: f64,
    /// Current JS `gridHostIds` set: a winning host listed here is excluded
    /// (the JS path drops it and does not fall through to the second-best).
    #[serde(default)]
    pub grid_host_ids: Vec<String>,
    #[serde(default)]
    pub settings: MergeMemberSettingsDto,
}

/// Combined result of the merge-host chain.
///
/// Invariants:
/// - `host` is `None` when no host is in reach (all other fields null/zero).
/// - `host` is present and `knot` is `None` when the host has no steep legal
///   attachment sample; `refusal` is then `noSteepAttachment` and
///   `maxRiseDeg`/`steepMinRiseDeg` carry the JS diagnostic.
/// - `knot` is present when the member build ran; `memberResult` is then
///   present (and may itself carry a member `refusalReason`), `refusal` is
///   `None`.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveMergeMemberResultDto {
    pub host: Option<MergeHostMatchDto>,
    pub knot: Option<MergeAttachmentKnotDto>,
    pub max_rise_deg: f64,
    pub steep_min_rise_deg: f64,
    pub member_result: Option<BuildMergeMemberResultDto>,
    pub refusal: Option<String>,
}

/// Run the combined merge-host chain against `session`'s synced draft.
///
/// `origin` is the already-validated `hostedOriginForSource(request.source)`.
pub fn resolve_merge_member(
    session: &Session,
    geom: &PreparedGeometry,
    request: &ResolveMergeMemberRequest,
    origin: &str,
) -> ResolveMergeMemberResultDto {
    let steep_min = steep_min_rise_deg(request.settings.member_max_angle_from_vertical_deg);
    let host = find_merge_host_in_draft(
        &session.draft,
        request.tip_pos,
        &request.model_id,
        request.reach_mm,
        request.load_weight,
    )
    .filter(|host| {
        !request
            .grid_host_ids
            .iter()
            .any(|grid_id| grid_id == &host.host_id)
    });

    let Some(host) = host else {
        return ResolveMergeMemberResultDto {
            host: None,
            knot: None,
            max_rise_deg: 0.0,
            steep_min_rise_deg: steep_min,
            member_result: None,
            refusal: None,
        };
    };

    let attachment = session
        .draft
        .host_entity(&host.host_type_id, &host.host_id)
        .map(|host_entity| {
            find_merge_attachment_knot_in_draft(
                &session.draft,
                host_entity,
                request.tip_pos,
                request.settings.member_max_angle_from_vertical_deg,
            )
        });
    let max_rise_deg = attachment
        .as_ref()
        .map_or(0.0, |result| result.max_rise_deg);
    let steep_min_rise_deg = attachment
        .as_ref()
        .map_or(steep_min, |result| result.steep_min_rise_deg);

    let Some(knot) = attachment.and_then(|result| result.knot) else {
        return ResolveMergeMemberResultDto {
            host: Some(host),
            knot: None,
            max_rise_deg,
            steep_min_rise_deg,
            member_result: None,
            refusal: Some(REFUSAL_NO_STEEP_ATTACHMENT.to_string()),
        };
    };

    let knot_id = session
        .draft
        .free_knot_id(&format!("auto-merge-{}", request.candidate_id));
    let attachment_count = session
        .draft
        .count_attachments_on_host(&host.host_type_id, &host.host_id);
    let build_request = BuildMergeMemberRequest {
        cache_key: request.cache_key.clone(),
        model_id: request.model_id.clone(),
        tip_pos: request.tip_pos,
        tip_normal: request.tip_normal,
        tip_diameter_mm: request.tip_diameter_mm,
        host: MergeMemberHostDto {
            host_id: host.host_id.clone(),
            attachment_count: attachment_count as u32,
        },
        knot: MergeMemberKnotDto {
            id: Some(knot_id),
            pos: knot.pos,
            diameter_mm: Some(knot.diameter),
            segment_id: knot.segment_id.clone(),
            t: knot.t,
        },
        origin: Some(origin.to_string()),
        settings: request.settings.clone(),
    };
    let member_result = build_merge_member(geom, &build_request);

    ResolveMergeMemberResultDto {
        host: Some(host),
        knot: Some(knot),
        max_rise_deg,
        steep_min_rise_deg,
        member_result: Some(member_result),
        refusal: None,
    }
}

/// Handler for `resolve_merge_member`. The session lock is held by the caller
/// and `geom` was fetched for `request.cache_key`.
pub(crate) fn handle_resolve_merge_member(
    session: &Session,
    geom: &PreparedGeometry,
    request: ResolveMergeMemberRequest,
) -> Value {
    if session.version != request.expected_version {
        return json!({
            "status": STATUS_SESSION,
            "error": format!(
                "draft version mismatch: session={} expected={}",
                session.version, request.expected_version,
            ),
        });
    }
    if session.cache_key != request.cache_key {
        return json!({
            "status": STATUS_GEOMETRY,
            "error": format!(
                "geometry cache key mismatch: session={} expected={}",
                session.cache_key, request.cache_key,
            ),
        });
    }
    let Some(origin) = hosted_origin_for_source(&request.source) else {
        return json!({
            "status": STATUS_BAD_REQUEST,
            "error": format!("unknown candidate source '{}'", request.source),
        });
    };
    let result = resolve_merge_member(session, geom, &request, origin);
    json!({ "status": STATUS_OK, "result": result })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{get_or_prepare, get_query_geometry, ClearanceRequest};
    use std::sync::Arc;

    fn push_box(
        out: &mut Vec<f32>,
        min_x: f32,
        max_x: f32,
        min_y: f32,
        max_y: f32,
        min_z: f32,
        max_z: f32,
    ) {
        let corners = [
            [min_x, min_y, min_z],
            [max_x, min_y, min_z],
            [max_x, max_y, min_z],
            [min_x, max_y, min_z],
            [min_x, min_y, max_z],
            [max_x, min_y, max_z],
            [max_x, max_y, max_z],
            [min_x, max_y, max_z],
        ];
        let faces = [
            [0, 3, 2],
            [0, 2, 1],
            [4, 5, 6],
            [4, 6, 7],
            [0, 1, 5],
            [0, 5, 4],
            [2, 3, 7],
            [2, 7, 6],
            [0, 4, 7],
            [0, 7, 3],
            [1, 2, 6],
            [1, 6, 5],
        ];
        for [a, b, c] in faces {
            out.extend_from_slice(&corners[a]);
            out.extend_from_slice(&corners[b]);
            out.extend_from_slice(&corners[c]);
        }
    }

    fn prepare_box(key: &str, z0: f32, z1: f32) -> Arc<PreparedGeometry> {
        let mut soup = Vec::new();
        push_box(&mut soup, -5.0, 5.0, -5.0, 5.0, z0, z1);
        get_or_prepare(
            key,
            "merge-member-test-mesh",
            &soup,
            0.5,
            2,
            200_000,
            1.0,
            &[] as &[ClearanceRequest],
        );
        get_query_geometry(key).expect("prepared geometry")
    }

    fn v(x: f64, y: f64, z: f64) -> Vec3 {
        Vec3::new(x, y, z)
    }

    fn settings() -> MergeMemberSettingsDto {
        MergeMemberSettingsDto {
            shaft_diameter_mm: 1.0,
            tip_contact_diameter_mm: 0.28,
            tip_length_mm: 2.5,
            tip_penetration_mm: 0.05,
            roots_diameter_mm: Some(2.4),
            tip_body_diameter_mm: 1.0,
            tip_cone_angle_mode: "normal".to_string(),
            tip_adaptive_cone_angle_offset_deg: 30.0,
            leaf_cap_orbit: false,
            leaf_rim_slack_deg: 0.0,
            member_max_angle_from_vertical_deg: 45.0,
            member_host_shaft_ratio: 0.7,
            max_attachments_per_trunk: None,
            blocked_triangle_indices: Vec::new(),
        }
    }

    fn request(
        cache_key: &str,
        tip_pos: Vec3,
        tip_normal: Vec3,
        knot_pos: Vec3,
        knot_diameter_mm: f64,
    ) -> BuildMergeMemberRequest {
        BuildMergeMemberRequest {
            cache_key: cache_key.to_string(),
            model_id: "m".to_string(),
            tip_pos,
            tip_normal,
            tip_diameter_mm: None,
            host: MergeMemberHostDto {
                host_id: "host-1".to_string(),
                attachment_count: 0,
            },
            knot: MergeMemberKnotDto {
                id: Some("knot-1".to_string()),
                pos: knot_pos,
                diameter_mm: Some(knot_diameter_mm),
                segment_id: "host-1-seg".to_string(),
                t: 0.5,
            },
            origin: Some("island".to_string()),
            settings: settings(),
        }
    }

    #[test]
    fn clear_leaf_builds_with_knot_offset_and_host_body_diameter() {
        // Box underside at z=10; knot 3.5mm below the tip -> leaf span (<=4.5).
        let geom = prepare_box("merge-member-clear-leaf", 10.0, 15.0);
        let mut req = request(
            "merge-member-clear-leaf",
            v(0.0, 0.0, 10.0),
            v(0.0, 0.0, -1.0),
            v(0.0, 0.0, 6.5),
            1.6,
        );
        req.tip_diameter_mm = Some(0.4);

        let result = build_merge_member(&geom, &req);
        assert_eq!(result.member_kind.as_deref(), Some("leaf"));
        assert!(!result.capacity_blocked);
        assert!(!result.collision_blocked);
        assert_eq!(result.refusal_reason, None);
        assert_eq!(result.knot_diameter_mm, 1.6);
        assert!((result.span_mm - 3.5).abs() < 1e-12);

        let knot = result.parent_knot.expect("knot");
        assert_eq!(knot.id, "knot-1");
        assert_eq!(knot.parent_shaft_id, "host-1-seg");
        assert_eq!(knot.t, Some(0.5));
        assert!((knot.diameter.expect("diameter") - 1.725).abs() < 1e-12);

        let entity = result.member_entity.expect("leaf entity");
        assert_eq!(entity["typeId"], json!("leaf"));
        assert_eq!(entity["parentKnotId"], json!("knot-1"));
        assert_eq!(entity["origin"], json!("island"));
        assert!(entity.get("generatedBy").is_none());
        // Cone body is the HOST shaft (1.6), not the rendered knot (1.725).
        assert_eq!(entity["contactCone"]["profile"]["bodyDiameterMm"], json!(1.6));
        // Explicit cap stamps maxContactDiameterMm and clamps contact diameter.
        assert_eq!(
            entity["contactCone"]["profile"]["maxContactDiameterMm"],
            json!(0.4)
        );
        let contact_dia = entity["contactCone"]["profile"]["contactDiameterMm"]
            .as_f64()
            .expect("contactDiameterMm");
        assert!(contact_dia <= 0.4 + 1e-12, "contact dia {contact_dia}");

        let overrides = result.sizing_overrides.expect("overrides");
        assert_eq!(overrides.shaft_diameter_mm, None);
        assert_eq!(overrides.tip_body_diameter_mm, Some(1.6));
        assert_eq!(overrides.tip_contact_diameter_mm, Some(0.4));
        assert_eq!(overrides.tip_length_mm, Some(2.5));
        assert_eq!(overrides.tip_penetration_mm, Some(0.05));
    }

    #[test]
    fn blocked_leaf_returns_collision_flag_and_no_entity() {
        // Obstruction box between knot (z=8) and tip (z=10.5), span 2.5mm.
        let geom = prepare_box("merge-member-blocked-leaf", 9.0, 10.0);
        let req = request(
            "merge-member-blocked-leaf",
            v(0.0, 0.0, 10.5),
            v(0.0, 0.0, 1.0),
            v(0.0, 0.0, 8.0),
            1.0,
        );
        let result = build_merge_member(&geom, &req);
        assert_eq!(result.member_kind.as_deref(), Some("leaf"));
        assert!(result.collision_blocked);
        assert!(!result.capacity_blocked);
        assert_eq!(result.refusal_reason.as_deref(), Some(REASON_LEAF_COLLISION));
        assert!(result.member_entity.is_none());
        assert_eq!(result.parent_knot.expect("knot").diameter, Some(1.125));
    }

    #[test]
    fn zero_span_knot_above_tip_is_refused() {
        let geom = prepare_box("merge-member-no-span", 10.0, 15.0);
        // Same knot and tip position -> zero span, vDist <= 0.
        let req = request(
            "merge-member-no-span",
            v(0.0, 0.0, 10.0),
            v(0.0, 0.0, 1.0),
            v(0.0, 0.0, 10.0),
            1.0,
        );
        let result = build_merge_member(&geom, &req);
        assert_eq!(result.member_kind.as_deref(), Some("leaf"));
        assert_eq!(result.refusal_reason.as_deref(), Some(REASON_KNOT_ABOVE_TIP));
        assert!(!result.collision_blocked);
        assert!(!result.capacity_blocked);
        assert!(result.member_entity.is_none());
        assert_eq!(result.span_mm, 0.0);
        assert_eq!(result.parent_knot.expect("knot").diameter, Some(1.125));
    }

    #[test]
    fn shallow_leaf_span_is_refused() {
        let geom = prepare_box("merge-member-too-shallow", 10.0, 15.0);
        let req = request(
            "merge-member-too-shallow",
            v(1.0, 0.0, 9.5),
            v(0.0, 0.0, 1.0),
            v(0.0, 0.0, 9.0),
            1.0,
        );
        let result = build_merge_member(&geom, &req);
        assert_eq!(result.refusal_reason.as_deref(), Some(REASON_TOO_SHALLOW));
        assert!(result.member_entity.is_none());
    }

    #[test]
    fn capacity_is_checked_after_clear_leaf_build() {
        let geom = prepare_box("merge-member-capacity-leaf", 10.0, 15.0);
        let mut req = request(
            "merge-member-capacity-leaf",
            v(0.0, 0.0, 10.0),
            v(0.0, 0.0, -1.0),
            v(0.0, 0.0, 6.5),
            1.0,
        );
        req.host.attachment_count = 12;
        let blocked = build_merge_member(&geom, &req);
        assert_eq!(blocked.member_kind.as_deref(), Some("leaf"));
        assert!(blocked.capacity_blocked);
        assert_eq!(blocked.refusal_reason.as_deref(), Some(REASON_CAPACITY));
        assert!(blocked.member_entity.is_none());

        // A non-positive limit disables the gate.
        req.settings.max_attachments_per_trunk = Some(0.0);
        req.host.attachment_count = 99;
        let unlimited = build_merge_member(&geom, &req);
        assert!(!unlimited.capacity_blocked);
        assert!(unlimited.member_entity.is_some());
    }

    #[test]
    fn long_clear_span_builds_branch_with_sizing_overrides() {
        let geom = prepare_box("merge-member-clear-branch", 10.0, 15.0);
        let mut req = request(
            "merge-member-clear-branch",
            v(0.0, 0.0, 10.0),
            v(0.0, 0.0, -1.0),
            v(0.0, 0.0, 4.0),
            1.0,
        );
        req.settings.member_max_angle_from_vertical_deg = 45.0;
        let result = build_merge_member(&geom, &req);
        assert_eq!(result.member_kind.as_deref(), Some("branch"));
        assert_eq!(result.refusal_reason, None);
        assert!(!result.collision_blocked);
        assert!(!result.capacity_blocked);
        assert!((result.span_mm - 6.0).abs() < 1e-12);
        assert_eq!(result.departure_angle_deg.is_some(), true);
        assert!(result.max_angle_deg.is_some());

        let entity = result.member_entity.expect("branch entity");
        assert_eq!(entity["typeId"], json!("branch"));
        assert_eq!(entity["parentKnotId"], json!("knot-1"));
        assert_eq!(entity["origin"], json!("island"));
        assert!(entity.get("generatedBy").is_none());
        let segments = entity["segments"].as_array().expect("segments");
        assert!(segments.len() >= 2);
        assert!(entity["contactCone"].is_object());

        let overrides = result.sizing_overrides.expect("overrides");
        assert_eq!(overrides.shaft_diameter_mm, Some(1.0));
        assert_eq!(overrides.tip_contact_diameter_mm, Some(0.28));
        assert_eq!(overrides.tip_body_diameter_mm, None);
        assert_eq!(overrides.roots_diameter_mm, Some(2.4));
    }

    #[test]
    fn branch_beyond_buckling_span_is_refused_as_unstable() {
        let geom = prepare_box("merge-member-unstable-span", 10.0, 15.0);
        // 15mm span exceeds maxEulerBucklingSpanMm(1.0) (~11.6mm).
        let req = request(
            "merge-member-unstable-span",
            v(0.0, 0.0, 20.0),
            v(0.0, 0.0, 1.0),
            v(0.0, 0.0, 5.0),
            1.0,
        );
        let result = build_merge_member(&geom, &req);
        assert_eq!(result.member_kind.as_deref(), Some("branch"));
        assert_eq!(
            result.refusal_reason.as_deref(),
            Some(REASON_CANTILEVER_UNSTABLE)
        );
        assert!(result.member_entity.is_none());
        assert!(result.max_angle_deg.is_some());
    }

    #[test]
    fn branch_contact_blocker_mask_refuses_before_building() {
        let geom = prepare_box("merge-member-blocked-contact", 10.0, 15.0);
        let mut req = request(
            "merge-member-blocked-contact",
            v(0.0, 0.0, 10.0),
            v(0.0, 0.0, -1.0),
            v(0.0, 0.0, 4.0),
            1.0,
        );
        req.settings.blocked_triangle_indices = (0..12).collect();
        let result = build_merge_member(&geom, &req);
        assert_eq!(result.member_kind.as_deref(), Some("branch"));
        assert_eq!(
            result.refusal_reason.as_deref(),
            Some(REASON_BRANCH_CONTACT_BLOCKED)
        );
        assert!(result.collision_blocked);
        assert!(result.member_entity.is_none());
    }

    #[test]
    fn handler_serializes_result_shape() {
        let geom = prepare_box("merge-member-handler", 10.0, 15.0);
        let req = request(
            "merge-member-handler",
            v(0.0, 0.0, 10.0),
            v(0.0, 0.0, -1.0),
            v(0.0, 0.0, 6.5),
            1.0,
        );
        let response = handle(&geom, req);
        assert_eq!(response["status"], json!(0));
        assert_eq!(response["result"]["memberKind"], json!("leaf"));
        assert_eq!(response["result"]["capacityBlocked"], json!(false));
        assert_eq!(response["result"]["collisionBlocked"], json!(false));
        assert_eq!(response["result"]["refusalReason"], Value::Null);
        assert!(response["result"]["memberEntity"].is_object());
        assert!(response["result"]["parentKnot"].is_object());
    }
}
