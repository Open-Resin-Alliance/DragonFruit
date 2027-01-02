//! Protocol-level checks for the combined `resolve_merge_member` op.
//!
//! Runs the merge-host query, steep-knot scan and leaf/branch member build in
//! one session-backed request against a synthetic box fixture, mirroring the
//! JS `placeOneCandidate` merge-host branch and the failure modes that must
//! make the JS client fall back to the staged ops.

use dragonfruit_auto_support::placement_session::handle_bytes;
use dragonfruit_auto_support::{get_or_prepare, ClearanceRequest};
use serde_json::{json, Value};

fn call(request: Value) -> Value {
    let bytes = serde_json::to_vec(&request).expect("encode request");
    let response = handle_bytes(&bytes);
    serde_json::from_slice(&response).expect("decode response JSON")
}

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

fn prepare_box(cache_key: &str, z0: f32, z1: f32) {
    let mut soup = Vec::new();
    push_box(&mut soup, -5.0, 5.0, -5.0, 5.0, z0, z1);
    get_or_prepare(
        cache_key,
        "merge-flow-parity-mesh",
        &soup,
        0.5,
        2,
        200_000,
        1.0,
        &[] as &[ClearanceRequest],
    );
}

fn settings(max_attachments_per_trunk: Option<f64>) -> Value {
    json!({
        "shaftDiameterMm": 1.0,
        "tipContactDiameterMm": 0.28,
        "tipLengthMm": 2.5,
        "tipPenetrationMm": 0.05,
        "rootsDiameterMm": 2.4,
        "tipBodyDiameterMm": 1.0,
        "tipConeAngleMode": "normal",
        "tipAdaptiveConeAngleOffsetDeg": 30.0,
        "leafCapOrbit": false,
        "leafRimSlackDeg": 0.0,
        "memberMaxAngleFromVerticalDeg": 45.0,
        "memberHostShaftRatio": 0.7,
        "maxAttachmentsPerTrunk": max_attachments_per_trunk,
        "blockedTriangleIndices": [],
    })
}

fn host_segment(top_z: f64) -> Value {
    json!({
        "id": "seg-host",
        "diameter": 1.0,
        "bottomJoint": {
            "id": "hb",
            "pos": { "x": 0.0, "y": 0.0, "z": 1.0 },
            "diameter": 1.2,
        },
        "topJoint": {
            "id": "ht",
            "pos": { "x": 0.0, "y": 0.0, "z": top_z },
            "diameter": 1.2,
        },
    })
}

fn draft_with_host(top_z: f64) -> Value {
    json!({
        "hosts": {
            "trunk": [{
                "id": "host",
                "modelId": "m",
                "origin": "island",
                "segments": [host_segment(top_z)],
                "contactCone": { "pos": { "x": 0.0, "y": 0.0, "z": top_z } },
            }],
        },
    })
}

fn create_session(cache_key: &str, draft: Value, version: u64) -> u64 {
    let created = call(json!({
        "op": "create",
        "cacheKey": cache_key,
        "modelId": "m",
        "draft": draft,
        "version": version,
    }));
    assert_eq!(created["status"], json!(0), "create failed: {created}");
    created["sessionId"].as_u64().expect("sessionId")
}

fn request(
    session_id: u64,
    expected_version: u64,
    cache_key: &str,
    candidate_id: &str,
    tip_pos: Value,
    grid_host_ids: &[&str],
    settings_value: Value,
) -> Value {
    json!({
        "op": "resolve_merge_member",
        "sessionId": session_id,
        "expectedVersion": expected_version,
        "cacheKey": cache_key,
        "candidateId": candidate_id,
        "modelId": "m",
        "source": "voxel",
        "tipPos": tip_pos,
        "tipNormal": { "x": 0.0, "y": 0.0, "z": -1.0 },
        "reachMm": 4.0,
        "loadWeight": 0.5,
        "gridHostIds": grid_host_ids,
        "settings": settings_value,
    })
}

#[test]
fn host_miss_and_grid_host_exclusion_return_null_host() {
    let cache_key = "merge-flow-parity-host-miss";
    prepare_box(cache_key, 10.0, 15.0);
    let session_id = create_session(cache_key, draft_with_host(7.5), 7);

    let far = call(request(
        session_id,
        7,
        cache_key,
        "c1",
        json!({ "x": 20.0, "y": 0.0, "z": 10.0 }),
        &[],
        settings(Some(12.0)),
    ));
    assert_eq!(far["status"], json!(0));
    assert!(far["result"]["host"].is_null());
    assert!(far["result"]["knot"].is_null());
    assert!(far["result"]["memberResult"].is_null());
    assert!(far["result"]["refusal"].is_null());
    assert_eq!(far["result"]["maxRiseDeg"], json!(0.0));
    assert_eq!(far["result"]["steepMinRiseDeg"], json!(45.0));

    // A winning host listed in gridHostIds is dropped, matching the JS guard.
    let excluded = call(request(
        session_id,
        7,
        cache_key,
        "c1",
        json!({ "x": 2.0, "y": 0.0, "z": 10.0 }),
        &["host"],
        settings(Some(12.0)),
    ));
    assert_eq!(excluded["status"], json!(0));
    assert!(excluded["result"]["host"].is_null());
    assert!(excluded["result"]["knot"].is_null());

    let destroyed = call(json!({ "op": "destroy", "sessionId": session_id }));
    assert_eq!(destroyed["status"], json!(0));
}

#[test]
fn stale_version_and_missing_geometry_are_explicit_errors_for_fallback() {
    let cache_key = "merge-flow-parity-stale";
    prepare_box(cache_key, 10.0, 15.0);
    let session_id = create_session(cache_key, draft_with_host(7.5), 7);

    let stale = call(request(
        session_id,
        6,
        cache_key,
        "c1",
        json!({ "x": 2.0, "y": 0.0, "z": 10.0 }),
        &[],
        settings(Some(12.0)),
    ));
    assert_eq!(stale["status"], json!(1), "stale version must be status 1");
    assert!(stale["error"].as_str().unwrap_or("").contains("draft version mismatch"));

    // cacheKey mismatch against the session mirror is also an explicit error.
    let other_cache_key = "merge-flow-parity-stale-other-geom";
    prepare_box(other_cache_key, 10.0, 15.0);
    let mismatched = call(request(
        session_id,
        7,
        other_cache_key,
        "c1",
        json!({ "x": 2.0, "y": 0.0, "z": 10.0 }),
        &[],
        settings(Some(12.0)),
    ));
    assert_eq!(mismatched["status"], json!(3));

    // Missing prepared geometry returns the geometry status before mutating.
    let missing_key = "merge-flow-parity-missing-geometry";
    let missing_session = create_session(missing_key, draft_with_host(7.5), 3);
    let missing = call(request(
        missing_session,
        3,
        missing_key,
        "c1",
        json!({ "x": 2.0, "y": 0.0, "z": 10.0 }),
        &[],
        settings(Some(12.0)),
    ));
    assert_eq!(missing["status"], json!(3));

    let destroyed = call(json!({ "op": "destroy", "sessionId": session_id }));
    assert_eq!(destroyed["status"], json!(0));
    let destroyed = call(json!({ "op": "destroy", "sessionId": missing_session }));
    assert_eq!(destroyed["status"], json!(0));
}

#[test]
fn no_steep_sample_reports_refusal_and_max_rise() {
    let cache_key = "merge-flow-parity-no-knot";
    prepare_box(cache_key, 10.0, 15.0);
    let session_id = create_session(cache_key, draft_with_host(4.0), 2);

    // Tip below every host segment sample: the host matches by XY reach, but
    // every sample fails the vertical-rise gate (vDist <= 0).
    let response = call(request(
        session_id,
        2,
        cache_key,
        "c1",
        json!({ "x": 2.0, "y": 0.0, "z": 0.0 }),
        &[],
        settings(Some(12.0)),
    ));
    assert_eq!(response["status"], json!(0));
    let result = &response["result"];
    assert_eq!(result["host"]["hostId"], json!("host"));
    assert_eq!(result["host"]["hostTypeId"], json!("trunk"));
    assert!(result["knot"].is_null());
    assert!(result["memberResult"].is_null());
    assert_eq!(result["refusal"], json!("noSteepAttachment"));
    assert_eq!(result["maxRiseDeg"], json!(0.0));
    assert_eq!(result["steepMinRiseDeg"], json!(45.0));

    let destroyed = call(json!({ "op": "destroy", "sessionId": session_id }));
    assert_eq!(destroyed["status"], json!(0));
}

#[test]
fn leaf_ready_allocates_knot_id_and_returns_commit_ready_member() {
    let cache_key = "merge-flow-parity-leaf";
    prepare_box(cache_key, 10.0, 15.0);
    let mut draft = draft_with_host(7.5);
    // Existing knot reserves the base id so freeKnotId advances to `-2`.
    draft["knots"] = json!([{
        "id": "auto-merge-c1",
        "parentShaftId": "unrelated-seg",
        "pos": { "x": 4.0, "y": 4.0, "z": 1.0 },
    }]);
    let session_id = create_session(cache_key, draft, 5);

    let response = call(request(
        session_id,
        5,
        cache_key,
        "c1",
        json!({ "x": 2.0, "y": 0.0, "z": 10.0 }),
        &[],
        settings(Some(12.0)),
    ));
    assert_eq!(response["status"], json!(0));
    let result = &response["result"];
    assert_eq!(result["host"]["hostId"], json!("host"));
    assert_eq!(result["knot"]["segmentId"], json!("seg-host"));
    assert_eq!(result["knot"]["pos"], json!({ "x": 0.0, "y": 0.0, "z": 7.5 }));
    assert_eq!(result["knot"]["diameter"], json!(1.0));
    assert_eq!(result["refusal"], Value::Null);
    assert!(result["maxRiseDeg"].as_f64().unwrap() > 45.0);
    assert_eq!(result["steepMinRiseDeg"], json!(45.0));

    let member = &result["memberResult"];
    assert_eq!(member["memberKind"], json!("leaf"));
    assert_eq!(member["refusalReason"], Value::Null);
    assert_eq!(member["capacityBlocked"], json!(false));
    assert_eq!(member["collisionBlocked"], json!(false));
    assert_eq!(member["knotDiameterMm"], json!(1.0));
    assert_eq!(member["parentKnot"]["id"], json!("auto-merge-c1-2"));
    assert_eq!(member["parentKnot"]["parentShaftId"], json!("seg-host"));
    assert_eq!(member["parentKnot"]["t"], json!(1.0));
    assert_eq!(member["parentKnot"]["diameter"], json!(1.125));
    assert_eq!(member["memberEntity"]["typeId"], json!("leaf"));
    assert_eq!(member["memberEntity"]["parentKnotId"], json!("auto-merge-c1-2"));
    assert_eq!(member["memberEntity"]["origin"], json!("island"));
    assert!(member["memberEntity"].get("generatedBy").is_none());

    // The op only reads the session: a second call allocates the same knot id
    // because the draft never received the first build.
    let second = call(request(
        session_id,
        5,
        cache_key,
        "c1",
        json!({ "x": 2.0, "y": 0.0, "z": 10.0 }),
        &[],
        settings(Some(12.0)),
    ));
    assert_eq!(second["status"], json!(0));
    assert_eq!(
        second["result"]["memberResult"]["parentKnot"]["id"],
        json!("auto-merge-c1-2"),
    );

    let destroyed = call(json!({ "op": "destroy", "sessionId": session_id }));
    assert_eq!(destroyed["status"], json!(0));
}

#[test]
fn branch_ready_builds_hosted_branch_with_sizing_overrides() {
    let cache_key = "merge-flow-parity-branch";
    prepare_box(cache_key, 10.0, 15.0);
    let session_id = create_session(cache_key, draft_with_host(4.0), 1);

    let response = call(request(
        session_id,
        1,
        cache_key,
        "c2",
        json!({ "x": 2.0, "y": 0.0, "z": 10.0 }),
        &[],
        settings(Some(12.0)),
    ));
    assert_eq!(response["status"], json!(0));
    let result = &response["result"];
    assert_eq!(result["host"]["hostId"], json!("host"));
    assert_eq!(result["knot"]["segmentId"], json!("seg-host"));
    assert_eq!(result["knot"]["pos"], json!({ "x": 0.0, "y": 0.0, "z": 4.0 }));
    assert!(result["maxRiseDeg"].as_f64().unwrap() > 45.0);

    let member = &result["memberResult"];
    assert_eq!(member["memberKind"], json!("branch"));
    assert_eq!(member["refusalReason"], Value::Null);
    assert_eq!(member["capacityBlocked"], json!(false));
    assert_eq!(member["collisionBlocked"], json!(false));
    assert!(member["spanMm"].as_f64().unwrap() > 4.5);
    assert_eq!(member["knotDiameterMm"], json!(1.0));
    assert_eq!(member["parentKnot"]["id"], json!("auto-merge-c2"));
    assert_eq!(member["parentKnot"]["parentShaftId"], json!("seg-host"));
    assert_eq!(member["parentKnot"]["diameter"], json!(1.125));
    let entity = &member["memberEntity"];
    assert_eq!(entity["typeId"], json!("branch"));
    assert_eq!(entity["parentKnotId"], json!("auto-merge-c2"));
    assert_eq!(entity["origin"], json!("island"));
    assert!(entity.get("generatedBy").is_none());
    assert!(entity["segments"].as_array().expect("segments").len() >= 2);
    assert_eq!(
        member["sizingOverrides"]["shaftDiameterMm"],
        json!(1.0)
    );
    assert_eq!(
        member["sizingOverrides"]["rootsDiameterMm"],
        json!(2.4)
    );

    let destroyed = call(json!({ "op": "destroy", "sessionId": session_id }));
    assert_eq!(destroyed["status"], json!(0));
}

#[test]
fn capacity_refusal_carries_flags_for_js_short_circuit() {
    let cache_key = "merge-flow-parity-capacity";
    prepare_box(cache_key, 10.0, 15.0);
    let mut draft = draft_with_host(7.5);
    draft["knots"] = json!([{
        "id": "existing-knot",
        "parentShaftId": "seg-host",
        "pos": { "x": 0.0, "y": 0.0, "z": 3.0 },
    }]);
    draft["leaves"] = json!([{
        "id": "existing-leaf",
        "modelId": "m",
        "parentKnotId": "existing-knot",
        "contactCone": { "pos": { "x": 0.0, "y": 0.0, "z": 4.0 } },
    }]);
    let session_id = create_session(cache_key, draft, 4);

    let response = call(request(
        session_id,
        4,
        cache_key,
        "c3",
        json!({ "x": 2.0, "y": 0.0, "z": 10.0 }),
        &[],
        settings(Some(1.0)),
    ));
    assert_eq!(response["status"], json!(0));
    let result = &response["result"];
    assert_eq!(result["host"]["hostId"], json!("host"));
    assert!(result["knot"].is_object());
    let member = &result["memberResult"];
    assert_eq!(member["memberKind"], json!("leaf"));
    assert_eq!(member["capacityBlocked"], json!(true));
    assert_eq!(member["collisionBlocked"], json!(false));
    assert_eq!(member["refusalReason"], json!("capacity"));
    assert!(member["memberEntity"].is_null());
    // The resolved knot still rides the host shaft for the JS refusal log.
    assert_eq!(member["parentKnot"]["parentShaftId"], json!("seg-host"));
    assert_eq!(member["parentKnot"]["pos"], json!({ "x": 0.0, "y": 0.0, "z": 7.5 }));

    let destroyed = call(json!({ "op": "destroy", "sessionId": session_id }));
    assert_eq!(destroyed["status"], json!(0));
}
