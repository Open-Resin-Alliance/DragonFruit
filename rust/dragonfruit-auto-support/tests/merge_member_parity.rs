//! Protocol-level checks for the `build_merge_member` placement-session op.
//!
//! Mirrors the merge-host leaf/branch member cases against the public JSON
//! request/response path (`placement_session::handle_bytes`) with a synthetic
//! box fixture.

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
        "merge-member-parity-mesh",
        &soup,
        0.5,
        2,
        200_000,
        1.0,
        &[] as &[ClearanceRequest],
    );
}

fn settings() -> Value {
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
        "blockedTriangleIndices": [],
    })
}

fn request(
    cache_key: &str,
    tip_pos: Value,
    tip_normal: Value,
    knot_pos: Value,
    attachment_count: u32,
) -> Value {
    json!({
        "op": "build_merge_member",
        "cacheKey": cache_key,
        "modelId": "m",
        "tipPos": tip_pos,
        "tipNormal": tip_normal,
        "host": {
            "hostId": "host-1",
            "attachmentCount": attachment_count,
        },
        "knot": {
            "id": "knot-1",
            "pos": knot_pos,
            "diameterMm": 1.0,
            "segmentId": "host-1-seg",
            "t": 0.5,
        },
        "origin": "island",
        "settings": settings(),
    })
}

#[test]
fn clear_short_span_builds_leaf_with_knot_render_offset() {
    let cache_key = "merge-member-parity-clear-leaf";
    prepare_box(cache_key, 10.0, 15.0);
    let response = call(request(
        cache_key,
        json!([0.0, 0.0, 10.0]),
        json!([0.0, 0.0, -1.0]),
        json!({ "x": 0.0, "y": 0.0, "z": 6.5 }),
        0,
    ));
    assert_eq!(response["status"], json!(0));
    let result = &response["result"];
    assert_eq!(result["memberKind"], json!("leaf"));
    assert_eq!(result["capacityBlocked"], json!(false));
    assert_eq!(result["collisionBlocked"], json!(false));
    assert_eq!(result["refusalReason"], Value::Null);
    assert_eq!(result["knotDiameterMm"], json!(1.0));
    assert_eq!(result["parentKnot"]["id"], json!("knot-1"));
    assert_eq!(result["parentKnot"]["parentShaftId"], json!("host-1-seg"));
    assert_eq!(result["parentKnot"]["diameter"], json!(1.125));
    assert_eq!(result["memberEntity"]["typeId"], json!("leaf"));
    assert_eq!(result["memberEntity"]["parentKnotId"], json!("knot-1"));
    assert_eq!(
        result["memberEntity"]["contactCone"]["profile"]["bodyDiameterMm"],
        json!(1.0)
    );
}

#[test]
fn blocked_leaf_span_reports_collision_and_no_entity() {
    let cache_key = "merge-member-parity-blocked-leaf";
    prepare_box(cache_key, 9.0, 10.0);
    let response = call(request(
        cache_key,
        json!({ "x": 0.0, "y": 0.0, "z": 10.5 }),
        json!({ "x": 0.0, "y": 0.0, "z": 1.0 }),
        json!([0.0, 0.0, 8.0]),
        0,
    ));
    assert_eq!(response["status"], json!(0));
    let result = &response["result"];
    assert_eq!(result["memberKind"], json!("leaf"));
    assert_eq!(result["collisionBlocked"], json!(true));
    assert_eq!(result["capacityBlocked"], json!(false));
    assert_eq!(result["refusalReason"], json!("leafCollision"));
    assert!(result["memberEntity"].is_null());
}

#[test]
fn zero_span_and_capacity_are_refused() {
    let cache_key = "merge-member-parity-no-span";
    prepare_box(cache_key, 10.0, 15.0);
    let no_span = call(request(
        cache_key,
        json!([0.0, 0.0, 10.0]),
        json!([0.0, 0.0, 1.0]),
        json!([0.0, 0.0, 10.0]),
        0,
    ));
    assert_eq!(no_span["status"], json!(0));
    assert_eq!(no_span["result"]["memberKind"], json!("leaf"));
    assert_eq!(no_span["result"]["refusalReason"], json!("knotAboveTip"));
    assert!(no_span["result"]["memberEntity"].is_null());
    assert_eq!(no_span["result"]["parentKnot"]["diameter"], json!(1.125));

    let at_capacity = call(request(
        cache_key,
        json!([0.0, 0.0, 10.0]),
        json!([0.0, 0.0, -1.0]),
        json!([0.0, 0.0, 6.5]),
        12,
    ));
    assert_eq!(at_capacity["status"], json!(0));
    assert_eq!(at_capacity["result"]["memberKind"], json!("leaf"));
    assert_eq!(at_capacity["result"]["capacityBlocked"], json!(true));
    assert_eq!(at_capacity["result"]["refusalReason"], json!("capacity"));
    assert!(at_capacity["result"]["memberEntity"].is_null());
}
