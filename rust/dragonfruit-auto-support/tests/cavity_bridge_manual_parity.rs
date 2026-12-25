//! Protocol-level checks for the manual cavity-bridge modes served by the
//! stateless `build_cavity_bridge` op (`mode: manualNarrowEscape` /
//! `manualBroadCavity`). Verifies the extended request DTO parses through the
//! existing registration arm and that preview flags, origin defaults, residual
//! flank caps and the grazed steep-flank fallback reach the native builder.

use dragonfruit_auto_support::placement_session::handle_bytes;
use dragonfruit_auto_support::{get_or_prepare, ClearanceRequest};
use serde_json::{json, Value};

fn add_quad(soup: &mut Vec<f32>, a: [f32; 3], b: [f32; 3], c: [f32; 3], d: [f32; 3]) {
    for p in [a, b, c, a, c, d] {
        soup.extend_from_slice(&p);
    }
}

fn push_box(soup: &mut Vec<f32>, min: [f32; 3], max: [f32; 3]) {
    let [x0, y0, z0] = min;
    let [x1, y1, z1] = max;
    add_quad(soup, [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]);
    add_quad(soup, [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [x1, y0, z0]);
    add_quad(soup, [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]);
    add_quad(soup, [x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0]);
    add_quad(soup, [x0, y1, z0], [x0, y1, z1], [x1, y1, z1], [x1, y1, z0]);
    add_quad(soup, [x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]);
}

fn prepare(cache_key: &str, soup: &[f32]) {
    let _ = get_or_prepare(
        cache_key,
        cache_key,
        soup,
        0.5,
        2,
        1_000_000,
        1.0,
        &[] as &[ClearanceRequest],
    );
}

fn call(request: Value) -> Value {
    let bytes = serde_json::to_vec(&request).expect("encode request");
    let response = handle_bytes(&bytes);
    serde_json::from_slice(&response).expect("decode response JSON")
}

#[test]
fn manual_broad_cavity_preview_builds_floor_twig_with_origin() {
    let mut soup = Vec::new();
    push_box(&mut soup, [-3.0, -3.0, -2.0], [3.0, 3.0, 0.0]);
    let key = "cavity-bridge-manual-broad-protocol";
    prepare(key, &soup);
    let response = call(json!({
        "op": "build_cavity_bridge",
        "cacheKey": key,
        "tipPos": { "x": 0.0, "y": 0.0, "z": 2.0 },
        "tipNormal": { "x": 0.0, "y": 0.0, "z": -1.0 },
        "modelId": "model-a",
        "mode": "manualBroadCavity",
        "isPreview": true,
        "origin": "island",
        "idSeed": "manual-broad-protocol"
    }));
    assert_eq!(response["status"], json!(0));
    let bridge = &response["result"]["bridge"];
    assert_eq!(bridge["kind"], json!("twig"));
    assert_eq!(bridge["entity"]["id"], json!("manual-broad-protocol"));
    assert_eq!(bridge["entity"]["origin"], json!("island"));
    assert!(
        (bridge["entity"]["contactDiskA"]["pos"]["z"]
            .as_f64()
            .unwrap())
        .abs()
            < 1e-9
    );
    assert!(
        (bridge["entity"]["contactDiskB"]["pos"]["z"]
            .as_f64()
            .unwrap()
            - 2.0)
            .abs()
            < 1e-12
    );
}

#[test]
fn manual_narrow_escape_protocol_defaults_origin_and_applies_residual_cap() {
    let mut soup = Vec::new();
    push_box(&mut soup, [-3.0, -3.0, -2.0], [3.0, 3.0, 0.0]);
    let key = "cavity-bridge-manual-narrow-protocol";
    prepare(key, &soup);
    let response = call(json!({
        "op": "build_cavity_bridge",
        "cacheKey": key,
        "tipPos": { "x": 0.0, "y": 0.0, "z": 2.0 },
        "tipNormal": { "x": 0.0, "y": 0.0, "z": -1.0 },
        "probeNormal": { "x": 0.0, "y": 0.0, "z": -1.0 },
        "modelId": "model-a",
        "mode": "manualNarrowEscape",
        "isPreview": false,
        "residualFlankCapMm": 0.25,
        "hasWarmSdfCache": true,
        "idSeed": "manual-narrow-protocol"
    }));
    assert_eq!(response["status"], json!(0));
    let bridge = &response["result"]["bridge"];
    assert_eq!(bridge["kind"], json!("twig"));
    assert_eq!(bridge["entity"]["origin"], json!("spike"));
    // Swap puts the tip contact in disk B; the residual cap clamps it.
    let tip_disk = &bridge["entity"]["contactDiskB"];
    assert!((tip_disk["pos"]["z"].as_f64().unwrap() - 2.0).abs() < 1e-12);
    assert!(
        (tip_disk["profile"]["maxSafePenetrationMm"]
            .as_f64()
            .unwrap()
            - 0.25)
            .abs()
            < 1e-12
    );
}

#[test]
fn manual_narrow_escape_protocol_grazed_fallback_uses_broad_floor_search() {
    // 0.1 mm plate: the narrow probe rejects every top-face landing, so the
    // grazed flag must fall back to the broad vertical search.
    let mut soup = Vec::new();
    push_box(&mut soup, [-3.0, -3.0, 0.9], [3.0, 3.0, 1.0]);
    let key = "cavity-bridge-manual-grazed-protocol";
    prepare(key, &soup);
    let response = call(json!({
        "op": "build_cavity_bridge",
        "cacheKey": key,
        "tipPos": { "x": 0.0, "y": 0.0, "z": 2.0 },
        "tipNormal": { "x": 0.0, "y": 0.0, "z": -1.0 },
        "modelId": "model-a",
        "mode": "manualNarrowEscape",
        "isPreview": true,
        "wasGrazedSteepFlank": true,
        "hasWarmSdfCache": true,
        "idSeed": "manual-grazed-protocol"
    }));
    assert_eq!(response["status"], json!(0));
    let bridge = &response["result"]["bridge"];
    assert_eq!(bridge["kind"], json!("twig"));
    // The broad fallback forwards sizing.origin only (none here).
    assert!(bridge["entity"].get("origin").is_none());
    assert!(
        (bridge["entity"]["contactDiskA"]["pos"]["z"]
            .as_f64()
            .unwrap()
            - 1.0)
            .abs()
            < 1e-9
    );
}
