//! Protocol-level checks for the stateless `find_tip_conflict` op.
//!
//! Mirrors the synthetic-entry cases of JS `PlacedTipSpatialIndex.findConflict`
//! against the public JSON request/response path (`placement_session::handle_bytes`).

use dragonfruit_auto_support::placement_session::handle_bytes;
use serde_json::{json, Value};

fn call(request: Value) -> Value {
    let bytes = serde_json::to_vec(&request).expect("encode request");
    let response = handle_bytes(&bytes);
    serde_json::from_slice(&response).expect("decode response JSON")
}

fn entry(id: &str, entity_id: &str, pos: Value, radius_mm: f64) -> Value {
    json!({
        "id": id,
        "entityId": entity_id,
        "kind": "leaf",
        "pos": pos,
        "normal": { "x": 0.0, "y": 0.0, "z": 1.0 },
        "radiusMm": radius_mm,
        "origin": "overhang",
        "isPreExisting": false,
    })
}

#[test]
fn finds_conflicting_entry_and_returns_js_fields() {
    let response = call(json!({
        "op": "find_tip_conflict",
        "pos": [0.0, 0.0, 0.0],
        "normal": [0.0, 0.0, 1.0],
        "radiusMm": 0.1,
        "entries": [
            entry("leaf-1:contactCone", "leaf-1", json!({ "x": 0.0, "y": 0.0, "z": 0.0 }), 0.2),
        ],
    }));
    assert_eq!(response["status"], json!(0));
    assert_eq!(
        response["result"]["entry"],
        json!({
            "id": "leaf-1:contactCone",
            "entityId": "leaf-1",
            "kind": "leaf",
            "pos": { "x": 0.0, "y": 0.0, "z": 0.0 },
            "normal": { "x": 0.0, "y": 0.0, "z": 1.0 },
            "radiusMm": 0.2,
            "origin": "overhang",
            "isPreExisting": false,
        }),
    );
}

#[test]
fn no_conflict_returns_null_entry() {
    let response = call(json!({
        "op": "find_tip_conflict",
        "pos": { "x": 3.0, "y": 0.0, "z": 0.0 },
        "normal": { "x": 0.0, "y": 0.0, "z": 1.0 },
        "radiusMm": 0.1,
        "entries": [
            entry("a:contactCone", "a", json!({ "x": 0.0, "y": 0.0, "z": 0.0 }), 0.2),
        ],
    }));
    assert_eq!(response["status"], json!(0));
    assert!(response["result"]["entry"].is_null());
}

#[test]
fn excludes_entities_and_honors_packing_options() {
    let base = json!({
        "op": "find_tip_conflict",
        "pos": { "x": 0.4, "y": 0.0, "z": 0.0 },
        "normal": { "x": 0.0, "y": 0.0, "z": 1.0 },
        "radiusMm": 0.1,
        "entries": [
            entry("x:contactCone", "x", json!({ "x": 0.0, "y": 0.0, "z": 0.0 }), 0.4),
        ],
    });
    assert_eq!(
        call(base.clone())["result"]["entry"]["id"],
        json!("x:contactCone")
    );

    let mut excluded = base.clone();
    excluded["options"] = json!({ "excludeEntityIds": ["x"] });
    assert!(call(excluded)["result"]["entry"].is_null());

    let mut relaxed = base.clone();
    relaxed["options"] = json!({ "relaxedProtectedPacking": true });
    assert!(call(relaxed)["result"]["entry"].is_null());

    let mut colocated = base;
    colocated["options"] = json!({ "allowColocatedBrace": true });
    assert!(call(colocated)["result"]["entry"].is_null());
}

#[test]
fn matches_js_normalization_and_opposing_normal_exemption() {
    let mut entries = vec![entry(
        "a:contactCone",
        "a",
        json!({ "x": 0.0, "y": 0.0, "z": 0.0 }),
        0.3,
    )];
    entries[0]["normal"] = json!({ "x": 0.0, "y": 0.0, "z": 0.0 });

    let hit = call(json!({
        "op": "find_tip_conflict",
        "pos": [0.0, 0.0, 0.0],
        "normal": [0.0, 0.0, -4.0],
        "radiusMm": -1.0,
        "entries": entries.clone(),
    }));
    assert_eq!(hit["status"], json!(0));
    assert_eq!(hit["result"]["entry"]["id"], json!("a:contactCone"));
    assert_eq!(
        hit["result"]["entry"]["normal"],
        json!({ "x": 0.0, "y": 0.0, "z": -1.0 }),
    );

    // Query +Z against the normalized -Z tip is exempt (dot < 0.35).
    let opposing = call(json!({
        "op": "find_tip_conflict",
        "pos": [0.0, 0.0, 0.0],
        "normal": [0.0, 0.0, 1.0],
        "radiusMm": 0.1,
        "entries": entries,
    }));
    assert!(opposing["result"]["entry"].is_null());
}

#[test]
fn tie_break_matches_js_locale_compare() {
    let response = call(json!({
        "op": "find_tip_conflict",
        "pos": [0.0, 0.0, 0.0],
        "normal": [0.0, 0.0, 1.0],
        "radiusMm": 0.1,
        "entries": [
            entry("leaf-10:contactCone", "leaf-10", json!({ "x": 0.0, "y": 0.0, "z": 0.0 }), 0.2),
            entry("leaf-1:contactCone", "leaf-1", json!({ "x": 0.0, "y": 0.0, "z": 0.0 }), 0.2),
        ],
    }));
    assert_eq!(
        response["result"]["entry"]["id"],
        json!("leaf-1:contactCone")
    );
}

#[test]
fn malformed_request_returns_bad_request_status() {
    let response = call(json!({
        "op": "find_tip_conflict",
        "pos": [0.0, 0.0, 0.0],
        "normal": [0.0, 0.0, 1.0],
    }));
    assert_eq!(response["status"], json!(2));
    assert!(response["error"].is_string());
}
