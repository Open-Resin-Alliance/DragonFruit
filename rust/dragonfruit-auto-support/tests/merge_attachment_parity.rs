//! Protocol-level checks for the `find_merge_attachment_knot` placement-session
//! op. Mirrors the merge-host knot search cases against the public JSON
//! request/response path (`placement_session::handle_bytes`).

use dragonfruit_auto_support::placement_session::handle_bytes;
use serde_json::{json, Value};

fn call(request: Value) -> Value {
    let bytes = serde_json::to_vec(&request).expect("encode request");
    let response = handle_bytes(&bytes);
    serde_json::from_slice(&response).expect("decode response JSON")
}

#[test]
fn picks_highest_legal_knot_on_vertical_shaft() {
    let response = call(json!({
        "op": "find_merge_attachment_knot",
        "tipPos": { "x": 0.0, "y": 0.0, "z": 10.0 },
        "modelId": "m",
        "memberMaxAngleFromVerticalDeg": 45.0,
        "segments": [{
            "id": "auto-trunk-1-seg",
            "start": { "x": 0.0, "y": 0.0, "z": 0.0 },
            "end": { "x": 0.0, "y": 0.0, "z": 10.0 },
            "diameter": 2.5,
        }],
    }));
    assert_eq!(response["status"], json!(0));
    assert_eq!(
        response["result"]["knot"]["segmentId"],
        json!("auto-trunk-1-seg")
    );
    assert_eq!(
        response["result"]["knot"]["pos"],
        json!({ "x": 0.0, "y": 0.0, "z": 9.5 })
    );
    assert_eq!(response["result"]["knot"]["diameter"], json!(2.5));
    assert_eq!(response["result"]["steepMinRiseDeg"], json!(45.0));
}

#[test]
fn applies_member_angle_gate_and_accepts_array_vectors() {
    let response = call(json!({
        "op": "find_merge_attachment_knot",
        "tipPos": [5.0, 0.0, 10.0],
        "modelId": "m",
        "memberMaxAngleFromVerticalDeg": 30.0,
        "segments": [{
            "id": "shaft",
            "start": [0.0, 0.0, 0.0],
            "end": [0.0, 0.0, 10.0],
        }],
    }));
    assert_eq!(response["status"], json!(0));
    assert_eq!(response["result"]["steepMinRiseDeg"], json!(60.0));
    assert_eq!(response["result"]["knot"]["segmentId"], json!("shaft"));
    assert_eq!(response["result"]["knot"]["pos"]["z"], json!(1.0));
    assert_eq!(response["result"]["knot"]["diameter"], json!(1.0));
}

#[test]
fn earlier_segment_wins_exact_z_tie() {
    let response = call(json!({
        "op": "find_merge_attachment_knot",
        "tipPos": { "x": 0.0, "y": 0.0, "z": 10.0 },
        "modelId": "m",
        "memberMaxAngleFromVerticalDeg": 45.0,
        "segments": [
            { "id": "first", "start": [0.0, 0.0, 0.0], "end": [0.0, 0.0, 10.0] },
            { "id": "second", "start": [0.0, 0.0, 0.0], "end": [0.0, 0.0, 10.0] },
        ],
    }));
    assert_eq!(response["status"], json!(0));
    assert_eq!(response["result"]["knot"]["segmentId"], json!("first"));
}

#[test]
fn no_steep_attachment_returns_null_knot_with_max_rise() {
    let response = call(json!({
        "op": "find_merge_attachment_knot",
        "tipPos": { "x": 5.0, "y": 0.0, "z": 4.0 },
        "modelId": "m",
        "memberMaxAngleFromVerticalDeg": 45.0,
        "segments": [{
            "id": "shaft",
            "start": { "x": 0.0, "y": 0.0, "z": 0.0 },
            "end": { "x": 0.0, "y": 0.0, "z": 4.0 },
        }],
    }));
    assert_eq!(response["status"], json!(0));
    assert!(response["result"]["knot"].is_null());
    let max_rise = response["result"]["maxRiseDeg"]
        .as_f64()
        .expect("maxRiseDeg");
    assert!(max_rise > 0.0 && max_rise < 45.0);
}
