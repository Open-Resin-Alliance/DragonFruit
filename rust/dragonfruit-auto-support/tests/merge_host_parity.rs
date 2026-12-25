//! Protocol-level checks for the `find_merge_host` placement-session op.
//!
//! Mirrors the JS `findMergeHost` scoring cases against the public JSON
//! request/response path (`placement_session::handle_bytes`).

use dragonfruit_auto_support::placement_session::handle_bytes;
use serde_json::{json, Value};

fn call(request: Value) -> Value {
    let bytes = serde_json::to_vec(&request).expect("encode request");
    let response = handle_bytes(&bytes);
    serde_json::from_slice(&response).expect("decode response JSON")
}

fn candidate(host_id: &str, tip_pos: Value, joints: Vec<Value>, max_span_mm: f64) -> Value {
    json!({
        "hostTypeId": "trunk",
        "hostId": host_id,
        "tipPos": tip_pos,
        "jointPositions": joints,
        "maxSpanMm": max_span_mm,
    })
}

#[test]
fn scores_tip_with_load_weight_and_xy_reach() {
    let response = call(json!({
        "op": "find_merge_host",
        "tipPos": { "x": 0.0, "y": 0.0, "z": 0.0 },
        "modelId": "m",
        "reachMm": 4.0,
        "loadWeight": 0.5,
        "candidates": [
            candidate("heavy", json!({ "x": 0.0, "y": 0.0, "z": 1.0 }), vec![], 10.0),
            candidate("light", json!({ "x": 0.0, "y": 0.0, "z": 2.0 }), vec![], 0.0),
            candidate("outside", json!({ "x": 4.0001, "y": 0.0, "z": 0.0 }), vec![], 0.0),
        ],
    }));
    assert_eq!(response["status"], json!(0));
    assert_eq!(
        response["result"]["host"],
        json!({
            "hostTypeId": "trunk",
            "hostId": "light",
            "tipPos": { "x": 0.0, "y": 0.0, "z": 2.0 },
        }),
    );
}

#[test]
fn joint_distance_is_biased_and_accepts_array_vectors() {
    let response = call(json!({
        "op": "find_merge_host",
        "tipPos": [0.0, 0.0, 0.0],
        "modelId": "m",
        "reachMm": 4.0,
        "loadWeight": 0.0,
        "candidates": [{
            "hostTypeId": "trunk",
            "hostId": "h",
            "tipPos": [0.0, 0.0, 3.0],
            "jointPositions": [[0.0, 0.0, 2.9], [4.0001, 0.0, 0.0]],
            "maxSpanMm": 0.0,
        }],
    }));
    assert_eq!(response["status"], json!(0));
    assert_eq!(
        response["result"]["host"]["tipPos"],
        json!({ "x": 0.0, "y": 0.0, "z": 2.9 }),
    );
}

#[test]
fn earlier_candidate_wins_exact_score_tie() {
    let response = call(json!({
        "op": "find_merge_host",
        "tipPos": { "x": 0.0, "y": 0.0, "z": 0.0 },
        "modelId": "m",
        "reachMm": 4.0,
        "loadWeight": 0.5,
        "candidates": [
            candidate("first", json!({ "x": 1.0, "y": 0.0, "z": 0.0 }), vec![], 2.0),
            candidate("second", json!({ "x": 1.0, "y": 0.0, "z": 0.0 }), vec![], 2.0),
        ],
    }));
    assert_eq!(response["status"], json!(0));
    assert_eq!(response["result"]["host"]["hostId"], json!("first"));
}

#[test]
fn no_match_returns_null_host() {
    let response = call(json!({
        "op": "find_merge_host",
        "tipPos": { "x": 0.0, "y": 0.0, "z": 0.0 },
        "modelId": "m",
        "reachMm": 4.0,
        "loadWeight": 0.5,
        "candidates": [
            candidate("h", json!({ "x": 4.0001, "y": 0.0, "z": 0.0 }), vec![json!({ "x": 0.0, "y": 4.0001, "z": 0.0 })], 0.0),
        ],
    }));
    assert_eq!(response["status"], json!(0));
    assert!(response["result"]["host"].is_null());
}

fn query_full(session_id: u64, expected_version: u64, tip_pos: Value, model_id: &str) -> Value {
    call(json!({
        "op": "find_merge_host_full",
        "sessionId": session_id,
        "expectedVersion": expected_version,
        "tipPos": tip_pos,
        "modelId": model_id,
        "reachMm": 4.0,
        "loadWeight": 0.5,
    }))
}

#[test]
fn full_query_reads_session_draft_checks_version_and_serializes_miss() {
    let created = call(json!({
        "op": "create",
        "cacheKey": "merge-host-test-cache",
        "modelId": "m",
        "draft": {
            "hosts": {
                "trunk": [{
                    "id": "host",
                    "modelId": "m",
                    "origin": "island",
                    "segments": [{
                        "id": "seg-host",
                        "diameter": 1.0,
                        "bottomJoint": { "id": "hb", "pos": { "x": 0.0, "y": 0.0, "z": 1.0 }, "diameter": 1.2 },
                        "topJoint": { "id": "ht", "pos": { "x": 0.0, "y": 0.0, "z": 19.0 }, "diameter": 1.2 }
                    }],
                    "contactCone": { "pos": { "x": 0.0, "y": 0.0, "z": 19.0 } }
                }]
            }
        },
        "version": 7,
    }));
    assert_eq!(created["status"], json!(0));
    let session_id = created["sessionId"].as_u64().expect("sessionId");

    let stale = query_full(session_id, 6, json!({ "x": 0.0, "y": 0.0, "z": 19.0 }), "m");
    assert_eq!(stale["status"], json!(1), "version mismatch reports stale session");

    let matched = query_full(session_id, 7, json!({ "x": 0.0, "y": 0.0, "z": 19.0 }), "m");
    assert_eq!(matched["status"], json!(0));
    assert_eq!(
        matched["result"]["host"],
        json!({
            "hostTypeId": "trunk",
            "hostId": "host",
            "tipPos": { "x": 0.0, "y": 0.0, "z": 19.0 },
        }),
    );

    let miss = query_full(session_id, 7, json!({ "x": 20.0, "y": 0.0, "z": 19.0 }), "m");
    assert_eq!(miss["status"], json!(0));
    assert!(miss["result"]["host"].is_null());

    let other_model = query_full(session_id, 7, json!({ "x": 0.0, "y": 0.0, "z": 19.0 }), "other");
    assert_eq!(other_model["status"], json!(0));
    assert!(other_model["result"]["host"].is_null());

    let destroyed = call(json!({ "op": "destroy", "sessionId": session_id }));
    assert_eq!(destroyed["status"], json!(0));
}
