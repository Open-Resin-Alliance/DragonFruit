//! JS-vs-native parity checks for the persistent placement session.
//!
//! Fixtures are exported by `scripts/export-placement-session-fixture.ts` from
//! the JS planner (same mesh soup, draft snapshot, job/options and expected
//! normalized delta). This test prepares the mesh through the real native
//! precompute cache, runs the session ops over JSON, and compares outcomes and
//! normalized geometry deltas.

use std::collections::{BTreeSet, HashMap};
use std::path::PathBuf;

use dragonfruit_auto_support::placement_session::handle_bytes;
use dragonfruit_auto_support::{get_or_prepare, ClearanceRequest};
use serde_json::{json, Value};

const TYPE_BY_COLLECTION: &[(&str, &str)] = &[
    ("leaves", "leaf"),
    ("branches", "branch"),
    ("trunks", "trunk"),
    ("sticks", "stick"),
    ("twigs", "twig"),
    ("braces", "brace"),
    ("kickstands", "kickstand"),
];

fn fixture_path(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests")
        .join("fixtures")
        .join(name)
}

fn load_fixture(name: &str) -> Value {
    let path = fixture_path(name);
    let text = std::fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("read {}: {error}", path.display()));
    serde_json::from_str(&text).expect("fixture JSON")
}

fn call(request: Value) -> Value {
    let bytes = serde_json::to_vec(&request).expect("encode request");
    let response = handle_bytes(&bytes);
    serde_json::from_slice(&response).expect("decode response JSON")
}

fn prepare_mesh(mesh: &Value) {
    let cache_key = mesh["cacheKey"].as_str().expect("cacheKey");
    let soup: Vec<f32> = mesh["soup"]
        .as_array()
        .expect("soup")
        .iter()
        .map(|v| v.as_f64().expect("soup number") as f32)
        .collect();
    let clearances: Vec<ClearanceRequest> = mesh["clearances"]
        .as_array()
        .map(|entries| {
            entries
                .iter()
                .map(|entry| ClearanceRequest {
                    clearance_mm: entry["clearanceMm"].as_f64().unwrap_or(0.98) as f32,
                    cell_mm: entry["cellMm"].as_f64().unwrap_or(0.2) as f32,
                })
                .collect()
        })
        .unwrap_or_default();
    let _ = get_or_prepare(
        cache_key,
        cache_key,
        &soup,
        mesh["cellSizeMm"].as_f64().unwrap_or(0.5) as f32,
        mesh["marginCells"].as_i64().unwrap_or(2) as i32,
        mesh["maxSdfCells"].as_u64().unwrap_or(200_000) as usize,
        mesh["determinantSign"].as_f64().unwrap_or(1.0) as f32,
        &clearances,
    );
}

fn compare_json(expected: &Value, actual: &Value, path: &str) {
    match (expected, actual) {
        (Value::Number(expected_number), Value::Number(actual_number)) => {
            let expected = expected_number.as_f64().expect("number");
            let actual = actual_number.as_f64().expect("number");
            assert!(
                (expected - actual).abs() <= 1e-9,
                "{path}: expected {expected}, got {actual} (diff {})",
                (expected - actual).abs()
            );
        }
        (Value::Object(expected_object), Value::Object(actual_object)) => {
            let expected_keys: BTreeSet<&String> = expected_object.keys().collect();
            let actual_keys: BTreeSet<&String> = actual_object.keys().collect();
            assert_eq!(
                expected_keys, actual_keys,
                "{path}: object keys differ (expected {expected_keys:?}, got {actual_keys:?})"
            );
            for key in expected_keys {
                compare_json(
                    &expected_object[key],
                    &actual_object[key],
                    &format!("{path}.{key}"),
                );
            }
        }
        (Value::Array(expected_items), Value::Array(actual_items)) => {
            assert_eq!(
                expected_items.len(),
                actual_items.len(),
                "{path}: array length (expected {}, got {})",
                expected_items.len(),
                actual_items.len()
            );
            for (index, (expected, actual)) in
                expected_items.iter().zip(actual_items).enumerate()
            {
                compare_json(expected, actual, &format!("{path}[{index}]"));
            }
        }
        (Value::String(expected), Value::String(actual)) => {
            assert_eq!(expected, actual, "{path}: string");
        }
        (Value::Bool(expected), Value::Bool(actual)) => {
            assert_eq!(expected, actual, "{path}: bool");
        }
        (Value::Null, Value::Null) => {}
        _ => panic!("{path}: expected {expected}, got {actual}"),
    }
}

/// Normalize one native entity's random UUID ids to the same stable labels the
/// fixture exporter assigned (`op<index>:<typeId>` and role-based descendants).
fn normalize_entity(entity: &mut Value, label: &str) {
    let Some(object) = entity.as_object_mut() else {
        return;
    };
    object.insert("id".into(), json!(label));
    object.remove("settingsCodeHex");

    let mut joint_labels: HashMap<String, String> = HashMap::new();
    if let Some(segments) = object.get_mut("segments").and_then(Value::as_array_mut) {
        for (index, segment) in segments.iter_mut().enumerate() {
            let Some(segment_object) = segment.as_object_mut() else {
                continue;
            };
            segment_object.insert("id".into(), json!(format!("{label}:seg:{index}")));
            for field in ["bottomJoint", "topJoint"] {
                let Some(joint) = segment_object.get_mut(field).and_then(Value::as_object_mut)
                else {
                    continue;
                };
                let Some(raw_id) = joint.get("id").and_then(Value::as_str).map(str::to_string)
                else {
                    continue;
                };
                let joint_label = if let Some(existing) = joint_labels.get(&raw_id) {
                    existing.clone()
                } else {
                    let next_label = format!("{label}:joint:{}", joint_labels.len());
                    joint_labels.insert(raw_id, next_label.clone());
                    next_label
                };
                joint.insert("id".into(), json!(joint_label));
            }
        }
    }

    if let Some(cone) = object.get_mut("contactCone").and_then(Value::as_object_mut) {
        if cone.contains_key("id") {
            cone.insert("id".into(), json!(format!("{label}:cone")));
        }
        if let Some(raw_socket) = cone
            .get("socketJointId")
            .and_then(Value::as_str)
            .map(str::to_string)
        {
            let mapped = joint_labels
                .get(&raw_socket)
                .cloned()
                .unwrap_or_else(|| format!("{label}:socketJoint"));
            cone.insert("socketJointId".into(), json!(mapped));
        }
    }
}

struct NormalizedDelta {
    ops: Vec<Value>,
    entity_labels: HashMap<String, String>,
}

fn normalize_actual_ops(raw_ops: &[Value]) -> NormalizedDelta {
    let mut ops = Vec::new();
    let mut entity_labels: HashMap<String, String> = HashMap::new();
    for (index, op) in raw_ops.iter().enumerate() {
        let kind = op["kind"].as_str().expect("op kind");
        let collection = op["collectionKey"].as_str().unwrap_or("");
        let type_id = match kind {
            "addEntity" | "replaceEntity" | "removeEntity" => Some(
                op["typeId"]
                    .as_str()
                    .unwrap_or_else(|| panic!("op {index} ({kind}:{collection}) missing typeId")),
            ),
            _ => TYPE_BY_COLLECTION
                .iter()
                .find(|(key, _)| *key == collection)
                .map(|(_, type_id)| *type_id),
        };
        match kind {
            "addEntity" | "replaceEntity" => {
                let label = format!("op{index}:{}", type_id.unwrap_or(collection));
                let raw_id = op["id"].as_str().expect("entity op id").to_string();
                if kind == "addEntity" {
                    entity_labels.insert(raw_id, label.clone());
                }
                if collection == "leaves" || collection == "branches" {
                    assert!(
                        op.get("settingsOverride")
                            .is_some_and(|override_value| override_value.is_object()),
                        "op {index} ({kind}:{collection}) must carry settingsOverride"
                    );
                }
                let mut entity = op["entity"].clone();
                normalize_entity(&mut entity, &label);
                ops.push(json!({
                    "kind": kind,
                    "collectionKey": collection,
                    "id": label,
                    "typeId": type_id,
                    "entity": entity,
                }));
            }
            "removeEntity" => {
                let raw_id = op["id"].as_str().expect("removeEntity id");
                let id = entity_labels
                    .get(raw_id)
                    .cloned()
                    .unwrap_or_else(|| raw_id.to_string());
                ops.push(json!({
                    "kind": kind,
                    "collectionKey": collection,
                    "id": id,
                    "typeId": type_id,
                }));
            }
            "addPrimitive" | "replacePrimitive" => {
                let mut entity = op["entity"].clone();
                if let Some(object) = entity.as_object_mut() {
                    object.remove("settingsCodeHex");
                }
                ops.push(json!({
                    "kind": kind,
                    "collectionKey": collection,
                    "id": op["id"],
                    "entity": entity,
                }));
            }
            "removePrimitive" => {
                ops.push(json!({
                    "kind": kind,
                    "collectionKey": collection,
                    "id": op["id"],
                }));
            }
            other => panic!("unexpected native delta op kind '{other}' at op {index}"),
        }
    }
    NormalizedDelta {
        ops,
        entity_labels,
    }
}

fn normalize_actual_results(results: &Value, labels: &HashMap<String, String>) -> Vec<Value> {
    let Some(items) = results.as_array() else {
        panic!("results must be an array");
    };
    items
        .iter()
        .map(|result| {
            let mut normalized = result.clone();
            if normalized["ok"] == Value::Bool(true) {
                if let Some(raw_id) = normalized["entityId"].as_str().map(str::to_string) {
                    let mapped = labels.get(&raw_id).cloned().unwrap_or(raw_id);
                    normalized["entityId"] = json!(mapped);
                }
            }
            normalized
        })
        .collect()
}

fn create_session(cache_key: &str, model_id: &str, settings: &Value, draft: &Value, version: u64) -> u64 {
    let response = call(json!({
        "op": "create",
        "cacheKey": cache_key,
        "modelId": model_id,
        "settings": settings,
        "gridHostIds": [],
        "draft": draft,
        "version": version,
    }));
    assert_eq!(
        response["status"], 0,
        "create should succeed: {response}"
    );
    response["sessionId"].as_u64().expect("sessionId")
}

fn destroy_session(session_id: u64) {
    let response = call(json!({"op": "destroy", "sessionId": session_id}));
    assert_eq!(response["status"], 0, "destroy should succeed: {response}");
}

fn is_uuid_like(value: &str) -> bool {
    value.len() == 36
        && value.chars().filter(|&c| c == '-').count() == 4
        && value
            .chars()
            .all(|c| c == '-' || c.is_ascii_hexdigit())
}

fn assert_unique_generated_ids(ops: &[Value], case_name: &str) {
    let mut all = BTreeSet::new();
    for op in ops {
        if op["kind"] != "addEntity" {
            continue;
        }
        let entity = &op["entity"];
        let mut ids = Vec::new();
        if let Some(id) = entity["id"].as_str() {
            ids.push(id.to_string());
        }
        if let Some(id) = entity.pointer("/contactCone/id").and_then(Value::as_str) {
            ids.push(id.to_string());
        }
        let mut joints = BTreeSet::new();
        if let Some(segments) = entity["segments"].as_array() {
            for segment in segments {
                if let Some(id) = segment["id"].as_str() {
                    ids.push(id.to_string());
                }
                for field in ["bottomJoint", "topJoint"] {
                    if let Some(id) = segment[field]["id"].as_str() {
                        joints.insert(id.to_string());
                    }
                }
            }
        }
        ids.extend(joints);
        for id in ids {
            assert!(
                is_uuid_like(&id),
                "case {case_name}: expected a fresh UUID id, got {id}"
            );
            assert!(
                all.insert(id.clone()),
                "case {case_name}: duplicate generated id {id}"
            );
        }
    }
}

#[test]
fn fan_place_parity_matches_js_fixture() {
    let fixture = load_fixture("fan_parity.json");
    let default_settings = &fixture["settings"];
    let model_id = fixture["modelId"].as_str().expect("modelId");
    let meshes = fixture["meshes"].as_object().expect("meshes");
    let cases = fixture["cases"].as_array().expect("cases");
    assert!(!cases.is_empty(), "fixture must contain fan cases");

    for (key, mesh) in meshes {
        prepare_mesh(mesh);
        assert!(
            mesh["cacheKey"].is_string(),
            "mesh {key} missing cacheKey"
        );
    }

    for case in cases {
        let name = case["name"].as_str().expect("case name");
        let mesh_key = case["mesh"].as_str().expect("case mesh key");
        let mesh = meshes
            .get(mesh_key)
            .unwrap_or_else(|| panic!("case {name} references unknown mesh {mesh_key}"));
        let cache_key = mesh["cacheKey"].as_str().expect("mesh cacheKey");
        let settings = case.get("settings").unwrap_or(default_settings);
        let version = case["version"].as_u64().unwrap_or(0);
        let session_id = create_session(
            cache_key,
            model_id,
            settings,
            &case["draft"],
            version,
        );
        let jobs: Vec<Value> = match case.get("jobs") {
            Some(value) => value.as_array().expect("jobs array").clone(),
            None => vec![case["job"].clone()],
        };
        let response = call(json!({
            "op": "fan_place_batch",
            "sessionId": session_id,
            "jobs": jobs,
        }));
        assert_eq!(response["status"], 0, "case {name}: fan_place_batch failed: {response}");
        let raw_ops = response["delta"]["ops"].as_array().expect("delta ops");
        let normalized = normalize_actual_ops(raw_ops);
        let expected_ops = case["expected"]["ops"].as_array().expect("expected ops");
        assert_eq!(
            normalized.ops.len(),
            expected_ops.len(),
            "case {name}: delta op count"
        );
        for (index, (expected, actual)) in expected_ops
            .iter()
            .zip(&normalized.ops)
            .enumerate()
        {
            compare_json(expected, actual, &format!("{name}: delta op {index}"));
        }
        let expected_version = version + raw_ops.len() as u64;
        assert_eq!(
            response["version"].as_u64(),
            Some(expected_version),
            "case {name}: delta version"
        );
        assert_unique_generated_ids(raw_ops, name);
        let actual_results = normalize_actual_results(&response["results"], &normalized.entity_labels);
        let expected_results = case["expected"]["results"].as_array().expect("expected results");
        assert_eq!(
            actual_results.len(),
            expected_results.len(),
            "case {name}: result count"
        );
        for (index, (expected, actual)) in expected_results
            .iter()
            .zip(&actual_results)
            .enumerate()
        {
            compare_json(expected, actual, &format!("{name}: result {index}"));
        }
        destroy_session(session_id);
    }
}

#[test]
fn root_merge_parity_matches_js_fixture() {
    let fixture = load_fixture("root_merge_parity.json");
    let default_settings = &fixture["settings"];
    let model_id = fixture["modelId"].as_str().expect("modelId");
    let meshes = fixture["meshes"].as_object().expect("meshes");
    let cases = fixture["cases"].as_array().expect("cases");
    assert!(!cases.is_empty(), "fixture must contain root merge cases");

    for (key, mesh) in meshes {
        prepare_mesh(mesh);
        assert!(
            mesh["cacheKey"].is_string(),
            "mesh {key} missing cacheKey"
        );
    }

    for case in cases {
        let name = case["name"].as_str().expect("case name");
        let mesh_key = case["meshKey"].as_str().expect("case mesh key");
        let mesh = meshes
            .get(mesh_key)
            .unwrap_or_else(|| panic!("case {name} references unknown mesh {mesh_key}"));
        let cache_key = mesh["cacheKey"].as_str().expect("mesh cacheKey");
        let settings = case.get("settings").unwrap_or(default_settings);
        let version = case["version"].as_u64().unwrap_or(0);
        let session_id = create_session(
            cache_key,
            model_id,
            settings,
            &case["draft"],
            version,
        );
        let response = call(json!({
            "op": "root_merge",
            "sessionId": session_id,
            "options": case["options"],
        }));
        assert_eq!(response["status"], 0, "case {name}: root_merge failed: {response}");
        let expected = &case["expected"];
        assert_eq!(
            response["merged"].as_u64(),
            expected["merged"].as_u64(),
            "case {name}: merged count"
        );
        compare_json(
            &expected["mergedTrunkIds"],
            &response["mergedTrunkIds"],
            &format!("{name}: mergedTrunkIds"),
        );
        compare_json(
            &expected["refusals"],
            &response["refusals"],
            &format!("{name}: refusals"),
        );
        let raw_ops = response["delta"]["ops"].as_array().expect("delta ops");
        let normalized = normalize_actual_ops(raw_ops);
        let expected_ops = expected["ops"].as_array().expect("expected ops");
        if response["merged"].as_u64() == Some(0) && name == "multi_contact_partial_refusal_rollback" {
            assert_eq!(
                normalized.ops.len(),
                0,
                "case {name}: refused merge must not emit rolled-back delta ops"
            );
            assert_eq!(response["version"].as_u64(), Some(version));
            continue;
        }
        assert_eq!(
            normalized.ops.len(),
            expected_ops.len(),
            "case {name}: delta op count"
        );
        for (index, (expected_op, actual_op)) in expected_ops
            .iter()
            .zip(&normalized.ops)
            .enumerate()
        {
            compare_json(
                expected_op,
                actual_op,
                &format!("{name}: delta op {index}"),
            );
        }
        assert_eq!(
            response["version"].as_u64(),
            Some(version + raw_ops.len() as u64),
            "case {name}: delta version"
        );
        destroy_session(session_id);
    }
}

#[test]
fn resident_fan_batch_matches_after_draft_reset() {
    let fixture = load_fixture("fan_parity.json");
    let default_settings = &fixture["settings"];
    let model_id = fixture["modelId"].as_str().expect("modelId");
    let meshes = fixture["meshes"].as_object().expect("meshes");
    let cases = fixture["cases"].as_array().expect("cases");
    let case = &cases[0];
    let mesh_key = case["mesh"].as_str().expect("case mesh key");
    let mesh = meshes
        .get(mesh_key)
        .unwrap_or_else(|| panic!("unknown mesh {mesh_key}"));
    prepare_mesh(mesh);
    let cache_key = mesh["cacheKey"].as_str().expect("mesh cacheKey");
    let settings = case.get("settings").unwrap_or(default_settings);
    let version = case["version"].as_u64().unwrap_or(0);
    let session_id = create_session(cache_key, model_id, settings, &case["draft"], version);
    let jobs: Vec<Value> = match case.get("jobs") {
        Some(value) => value.as_array().expect("jobs array").clone(),
        None => vec![case["job"].clone()],
    };
    let run_once = || {
        let response = call(json!({
            "op": "fan_place_batch",
            "sessionId": session_id,
            "jobs": jobs,
        }));
        assert_eq!(response["status"], 0, "fan_place_batch failed: {response}");
        let raw_ops = response["delta"]["ops"].as_array().expect("delta ops");
        let normalized = normalize_actual_ops(raw_ops);
        let results = normalize_actual_results(&response["results"], &normalized.entity_labels);
        (normalized.ops, results, response["version"].clone())
    };
    let first = run_once();
    let reset = call(json!({
        "op": "reset_draft",
        "sessionId": session_id,
        "draft": case["draft"],
        "version": version,
    }));
    assert_eq!(reset["status"], 0, "reset_draft failed: {reset}");
    let second = run_once();
    assert_eq!(
        first.0, second.0,
        "resident reset must reproduce the same normalized delta ops"
    );
    assert_eq!(
        first.1, second.1,
        "resident reset must reproduce the same placement results"
    );
    assert_eq!(first.2, second.2, "resident reset version parity");
    destroy_session(session_id);
}

#[test]
fn native_placement_geometry_ops_work_on_box_fixture() {
    let fixture = load_fixture("fan_parity.json");
    let mesh = &fixture["meshes"]["box"];
    prepare_mesh(mesh);
    let cache_key = mesh["cacheKey"].as_str().expect("cacheKey");

    let contact = call(json!({
        "op": "check_surface_contact",
        "cacheKey": cache_key,
        "pos": [0.0, 0.0, 20.0],
        "normal": [0.0, 0.0, 1.0],
    }));
    assert_eq!(contact["status"], 0, "{contact}");
    assert_eq!(contact["result"]["valid"], true);

    let buried = call(json!({
        "op": "check_surface_contact",
        "cacheKey": cache_key,
        "pos": [0.0, 0.0, 15.0],
        "normal": [0.0, 0.0, 1.0],
    }));
    assert_eq!(buried["result"]["valid"], false);

    let blocked_contact = call(json!({
        "op": "check_contact_blocked",
        "cacheKey": cache_key,
        "pos": [0.0, 0.0, 20.0],
        "blockedTriangleIndices": [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
    }));
    assert_eq!(blocked_contact["status"], 0, "{blocked_contact}");
    assert_eq!(blocked_contact["result"]["blocked"], true);
    let unblocked_contact = call(json!({
        "op": "check_contact_blocked",
        "cacheKey": cache_key,
        "pos": [0.0, 0.0, 20.0],
        "blockedTriangleIndices": [],
    }));
    assert_eq!(unblocked_contact["result"]["blocked"], false);

    let tip_inside = call(json!({
        "op": "check_unresolved_tip",
        "cacheKey": cache_key,
        "pos": [0.0, 0.0, 15.0],
        "isMinima": false,
    }));
    assert_eq!(tip_inside["result"]["inside"], true);
    let tip_outside = call(json!({
        "op": "check_unresolved_tip",
        "cacheKey": cache_key,
        "pos": [0.0, 0.0, 9.0],
        "isMinima": false,
    }));
    assert_eq!(tip_outside["result"]["inside"], false);

    let blocked = call(json!({
        "op": "check_trunk_blocked",
        "cacheKey": cache_key,
        "segments": [{ "start": [0.0, 0.0, 22.0], "end": [0.0, 0.0, 8.0] }],
        "shaftDiameterMm": 1.0,
    }));
    assert_eq!(blocked["status"], 0, "{blocked}");
    assert_eq!(blocked["result"]["blocked"], true);

    let clear_cone = call(json!({
        "op": "check_cone_frustum",
        "cacheKey": cache_key,
        "start": [0.0, 0.0, 25.0],
        "end": [0.0, 0.0, 23.0],
        "startRadiusMm": 0.1,
        "endRadiusMm": 0.2,
    }));
    assert_eq!(clear_cone["status"], 0, "{clear_cone}");
    assert_eq!(clear_cone["result"]["clear"], true);
    let blocked_inside_cone = call(json!({
        "op": "check_cone_frustum",
        "cacheKey": cache_key,
        "start": [0.0, 0.0, 15.0],
        "end": [0.0, 0.0, 13.0],
        "startRadiusMm": 0.1,
        "endRadiusMm": 0.2,
    }));
    assert_eq!(blocked_inside_cone["result"]["clear"], false);

    let thin_wall = call(json!({
        "op": "compute_thin_wall_probe",
        "cacheKey": cache_key,
        "pos": [0.0, 0.0, 20.0],
        "normal": [0.0, 0.0, 1.0],
        "maxProbeMm": 1.0,
    }));
    assert_eq!(thin_wall["status"], 0, "{thin_wall}");
    assert!(thin_wall["result"].get("value").is_some());

    let cap_anchor = call(json!({
        "op": "extract_leaf_cap_anchor",
        "cacheKey": cache_key,
        "tipPos": [0.0, 0.0, 10.0],
        "normal": [0.0, 0.0, -1.0],
        "contactRadiusMm": 0.15,
        "leafRimSlackDeg": 0.0,
    }));
    assert_eq!(cap_anchor["status"], 0, "{cap_anchor}");
    assert!(cap_anchor["result"].get("anchor").is_some());

    let leaf = call(json!({
        "op": "build_leaf",
        "cacheKey": cache_key,
        "modelId": "box",
        "tipPos": [0.0, 0.0, 10.0],
        "surfaceNormal": [0.0, 0.0, -1.0],
        "parentKnot": { "id": "k1", "pos": [1.0, 0.0, 8.0] },
        "hostDiameterMm": 0.8,
        "settingsTipContactDiameterMm": 0.28,
        "settingsTipLengthMm": 2.0,
        "settingsTipPenetrationMm": 0.05,
    }));
    assert_eq!(leaf["status"], 0, "{leaf}");
    assert_eq!(leaf["result"]["leaf"]["parentKnotId"], "k1");
    assert!(leaf["result"]["leaf"]["contactCone"].is_object());

    let orbited_leaf = call(json!({
        "op": "build_leaf",
        "cacheKey": cache_key,
        "modelId": "box",
        "tipPos": [0.0, 0.0, 10.0],
        "surfaceNormal": [0.0, 0.0, -1.0],
        "parentKnot": { "id": "k1", "pos": [1.0, 0.0, 8.0] },
        "hostDiameterMm": 0.8,
        "settingsTipContactDiameterMm": 0.28,
        "settingsTipLengthMm": 2.0,
        "settingsTipPenetrationMm": 0.05,
        "capAnchor": {
            "nMean": [0.0, 0.0, -1.0],
            "baseNormal": [0.0, 0.0, -1.0],
            "thetaSpreadRad": 0.2,
            "rimSlackRad": 0.0,
            "thetaCapRad": 0.4,
            "coneAngleLimitRad": 0.7853981633974483,
            "isConcave": false,
            "downwardTriCount": 1,
            "tipPos": [0.0, 0.0, 10.0],
        },
        "orbitCapAnchorTowardParent": true,
    }));
    assert_eq!(orbited_leaf["status"], 0, "{orbited_leaf}");
    assert!(orbited_leaf["result"]["leaf"]["contactCone"].is_object());

    let grid_leaf = call(json!({
        "op": "try_build_grid_leaf",
        "cacheKey": cache_key,
        "modelId": "box",
        "tipPos": [0.0, 0.0, 10.0],
        "tipNormal": [0.0, 0.0, -1.0],
        "knotId": "k1",
        "knotPos": [1.0, 0.0, 8.0],
        "shaftDiameterMm": 1.0,
        "maxAngleDeg": 80.0,
        "settingsTipContactDiameterMm": 0.28,
        "settingsTipLengthMm": 2.0,
        "settingsTipPenetrationMm": 0.05,
    }));
    assert_eq!(grid_leaf["status"], 0, "{grid_leaf}");
    assert!(grid_leaf["result"].get("leaf").is_some());

    let grid_candidates_request = json!({
        "op": "generate_grid_candidates",
        "cacheKey": cache_key,
        "islands": [{
            "id": "o1",
            "source": "overhang",
            "contact": [0.0, 0.0, 20.0],
            "baseZ": 20.0,
            "areaMm2": 16.0,
            "overhangAngleDeg": 0.0,
            "surfaceNormal": [0.0, 0.0, -1.0],
            "contactVoxels": {
                "count": 4,
                "xy": [-1.0, -1.0, 1.0, -1.0, -1.0, 1.0, 1.0, 1.0],
            },
        }],
        "settings": {
            "areaPerSupportMm2": 4.0,
            "gridAreaThresholdMm2": 4.0,
            "overhangSelfSupportAngleDeg": 45.0,
            "flatDensityBoost": 0.85,
            "slopeRelaxFactor": 1.3,
            "suctionAreaExponent": 0.0,
            "tipInfluenceRadiusMm": 0.5,
            "bandTipDiameterMm": 0.28,
            "supportAllIslands": false,
            "suppressTrivialOverhangLedges": true,
            "sOverhang": 0.5,
            "layerHeightMm": 0.05,
            "resinModulusMpa": 850.0,
            "slenderPart": false,
            "partThicknessMm": 0.0,
            "modelMinZ": 0.0,
            "baseWindowMm": 3.0,
        },
    });
    let grid_candidates = call(grid_candidates_request.clone());
    assert_eq!(grid_candidates["status"], 0, "{grid_candidates}");
    assert!(
        grid_candidates["result"]["candidates"]
            .as_array()
            .is_some_and(|items| !items.is_empty()),
        "{grid_candidates}"
    );
    assert_eq!(grid_candidates["result"]["candidates"][0]["gridPoint"], true);

    let mut triangle_request = grid_candidates_request.clone();
    triangle_request["islands"][0]["triangleIds"] =
        json!([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    triangle_request["islands"][0]["perimeterLoops"] = json!([[
        [-1.0, -1.0, 20.0],
        [1.0, -1.0, 20.0],
        [1.0, 1.0, 20.0],
        [-1.0, 1.0, 20.0]
    ]]);
    let triangle_candidates = call(triangle_request);
    assert_eq!(triangle_candidates["status"], 0, "{triangle_candidates}");
    assert!(
        triangle_candidates["result"]["candidates"]
            .as_array()
            .is_some_and(|items| !items.is_empty()),
        "{triangle_candidates}"
    );
    assert_eq!(triangle_candidates["result"]["candidates"][0]["preResolved"], true);

    let encode_f32_b64 = |values: &[f32]| -> String {
        const TABLE: &[u8; 64] =
            b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let bytes: Vec<u8> = values.iter().flat_map(|v| v.to_le_bytes()).collect();
        let mut out = String::with_capacity(((bytes.len() + 2) / 3) * 4);
        for chunk in bytes.chunks(3) {
            let b0 = chunk[0] as usize;
            let b1 = chunk.get(1).copied().unwrap_or(0) as usize;
            let b2 = chunk.get(2).copied().unwrap_or(0) as usize;
            out.push(TABLE[b0 >> 2] as char);
            out.push(TABLE[((b0 & 0x03) << 4) | (b1 >> 4)] as char);
            out.push(if chunk.len() > 1 {
                TABLE[((b1 & 0x0f) << 2) | (b2 >> 6)] as char
            } else {
                '='
            });
            out.push(if chunk.len() > 2 {
                TABLE[b2 & 0x3f] as char
            } else {
                '='
            });
        }
        out
    };
    let mut interior_request = grid_candidates_request.clone();
    interior_request["islands"][0]["id"] = json!("o12");
    interior_request["islands"][0]["interior"] = json!(true);
    interior_request["islands"][0]["areaMm2"] = json!(16.29);
    interior_request["islands"][0]["overhangAngleDeg"] = json!(28.0);
    interior_request["islands"][0]["baseZ"] = json!(20.0);
    interior_request["islands"][0]["contact"] = json!([0.0, 0.0, 20.0]);
    interior_request["islands"][0]["triangleIds"] =
        json!([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    interior_request["islands"][0]["perimeterLoops"] = json!([[
        [-2.25, -2.25, 20.0],
        [2.25, -2.25, 20.0],
        [2.25, 2.25, 20.0],
        [-2.25, 2.25, 20.0]
    ]]);
    interior_request["islands"][0]["contactVoxels"] = json!({
        "count": 4,
        "xyBase64": encode_f32_b64(&[-2.25, -2.25, 2.25, -2.25, 2.25, 2.25, -2.25, 2.25]),
        "zBase64": encode_f32_b64(&[20.0, 20.0, 20.0, 20.0]),
    });
    let interior_candidates = call(interior_request);
    assert_eq!(interior_candidates["status"], 0, "{interior_candidates}");
    let interior_fill_count = interior_candidates["result"]["candidates"]
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter(|c| {
                    c["id"]
                        .as_str()
                        .is_some_and(|id| id.starts_with("fill-o12-"))
                })
                .count()
        })
        .unwrap_or(0);
    assert!(
        interior_fill_count >= 3,
        "expected >= 3 fill-o12-* boundary points, got {interior_fill_count}: {interior_candidates}"
    );

    let grid_attachment = call(json!({
        "op": "select_grid_attachment",
        "cacheKey": cache_key,
        "hostEntity": {
            "id": "t1",
            "modelId": "box",
            "segments": [{
                "id": "s1",
                "diameter": 1.0,
                "bottomJoint": { "id": "j0", "pos": [0.0, 0.0, 0.0], "diameter": 1.0 },
                "topJoint": { "id": "j1", "pos": [0.0, 0.0, 8.0], "diameter": 1.0 },
            }],
        },
        "hostRootPos": [0.0, 0.0, 0.0],
        "tipPos": [0.0, 0.0, 10.0],
        "tipNormal": [0.0, 0.0, -1.0],
        "modelId": "box",
        "minAngleDeg": 60.0,
        "attachStepMm": 2.0,
        "occupiedPoint": false,
        "settings": {
            "shaftDiameterMm": 1.0,
            "shaftMaxAngleDeg": 80.0,
            "memberHostShaftRatio": 0.7,
            "tipContactDiameterMm": 0.28,
            "tipBodyDiameterMm": 1.0,
            "tipLengthMm": 2.5,
            "tipPenetrationMm": 0.05,
            "tipConeAngleMode": "normal",
            "tipAdaptiveConeAngleOffsetDeg": 30.0,
            "rootsDiskHeightMm": 0.4,
            "rootsConeHeightMm": 1.2,
            "baseFlareEnabled": false,
            "leafCapOrbit": true,
            "leafRimSlackDeg": 0.0,
        },
    }));
    assert_eq!(grid_attachment["status"], 0, "{grid_attachment}");
    assert_eq!(grid_attachment["result"]["decision"]["memberKind"], "leaf", "{grid_attachment}");

    let grid_attachment_batch = call(json!({
        "op": "select_grid_attachment_batch",
        "cacheKey": cache_key,
        "hosts": [{
            "hostTypeId": "trunk",
            "hostId": "t1",
            "hostEntity": {
                "id": "t1",
                "modelId": "box",
                "segments": [{
                    "id": "s1",
                    "diameter": 1.0,
                    "bottomJoint": { "id": "j0", "pos": [0.0, 0.0, 0.0], "diameter": 1.0 },
                    "topJoint": { "id": "j1", "pos": [0.0, 0.0, 8.0], "diameter": 1.0 },
                }],
            },
            "hostRootPos": [0.0, 0.0, 0.0],
        }],
        "tipPos": [0.0, 0.0, 10.0],
        "tipNormal": [0.0, 0.0, -1.0],
        "modelId": "box",
        "minAngleDeg": 60.0,
        "attachStepMm": 2.0,
        "occupiedPoint": false,
        "settings": {
            "shaftDiameterMm": 1.0,
            "shaftMaxAngleDeg": 80.0,
            "memberHostShaftRatio": 0.7,
            "tipContactDiameterMm": 0.28,
            "tipBodyDiameterMm": 1.0,
            "tipLengthMm": 2.5,
            "tipPenetrationMm": 0.05,
            "tipConeAngleMode": "normal",
            "tipAdaptiveConeAngleOffsetDeg": 30.0,
            "rootsDiskHeightMm": 0.4,
            "rootsConeHeightMm": 1.2,
            "baseFlareEnabled": false,
            "leafCapOrbit": true,
            "leafRimSlackDeg": 0.0,
        },
    }));
    assert_eq!(grid_attachment_batch["status"], 0, "{grid_attachment_batch}");
    assert_eq!(grid_attachment_batch["result"]["hostTypeId"], "trunk");
    assert_eq!(grid_attachment_batch["result"]["hostId"], "t1");
    assert_eq!(
        grid_attachment_batch["result"]["decision"]["memberKind"],
        "leaf",
        "{grid_attachment_batch}"
    );

    let grid_attachment_nearby = call(json!({
        "op": "select_grid_nearby_attachment_batch",
        "cacheKey": cache_key,
        "groups": [{
            "nodeKey": "0,0",
            "hosts": [{
                "hostTypeId": "trunk",
                "hostId": "t1",
                "hostEntity": {
                    "id": "t1",
                    "modelId": "box",
                    "segments": [{
                        "id": "s1",
                        "diameter": 1.0,
                        "bottomJoint": { "id": "j0", "pos": [0.0, 0.0, 0.0], "diameter": 1.0 },
                        "topJoint": { "id": "j1", "pos": [0.0, 0.0, 8.0], "diameter": 1.0 },
                    }],
                },
                "hostRootPos": [0.0, 0.0, 0.0],
            }],
        }],
        "tipPos": [0.0, 0.0, 10.0],
        "tipNormal": [0.0, 0.0, -1.0],
        "modelId": "box",
        "minAngleDeg": 60.0,
        "attachStepMm": 2.0,
        "occupiedPoint": false,
        "settings": {
            "shaftDiameterMm": 1.0,
            "shaftMaxAngleDeg": 80.0,
            "memberHostShaftRatio": 0.7,
            "tipContactDiameterMm": 0.28,
            "tipBodyDiameterMm": 1.0,
            "tipLengthMm": 2.5,
            "tipPenetrationMm": 0.05,
            "tipConeAngleMode": "normal",
            "tipAdaptiveConeAngleOffsetDeg": 30.0,
            "rootsDiskHeightMm": 0.4,
            "rootsConeHeightMm": 1.2,
            "baseFlareEnabled": false,
            "leafCapOrbit": true,
            "leafRimSlackDeg": 0.0,
        },
    }));
    assert_eq!(grid_attachment_nearby["status"], 0, "{grid_attachment_nearby}");
    assert_eq!(grid_attachment_nearby["result"]["nodeKey"], "0,0");
    assert_eq!(grid_attachment_nearby["result"]["hostId"], "t1");
    assert_eq!(
        grid_attachment_nearby["result"]["decision"]["memberKind"],
        "leaf",
        "{grid_attachment_nearby}"
    );

    let clear_trunk_collision = call(json!({
        "op": "check_grid_trunk_collision",
        "cacheKey": cache_key,
        "trunk": {
            "id": "t1",
            "segments": [{
                "id": "s1",
                "diameter": 1.0,
                "bottomJoint": { "id": "j0", "pos": [0.0, 0.0, 0.0], "diameter": 1.0 },
                "topJoint": { "id": "j1", "pos": [0.0, 0.0, 8.0], "diameter": 1.0 },
            }],
        },
        "rootPos": [0.0, 0.0, 0.0],
        "shaftDiameterMm": 1.0,
        "diskHeightMm": 0.4,
        "coneHeightMm": 1.2,
    }));
    assert_eq!(clear_trunk_collision["status"], 0, "{clear_trunk_collision}");
    assert_eq!(clear_trunk_collision["result"]["blocked"], false);

    let blocked_trunk_collision = call(json!({
        "op": "check_grid_trunk_collision",
        "cacheKey": cache_key,
        "trunk": {
            "id": "t2",
            "segments": [{
                "id": "s1",
                "diameter": 1.0,
                "bottomJoint": { "id": "j0", "pos": [0.0, 0.0, 0.0], "diameter": 1.0 },
                "topJoint": { "id": "j1", "pos": [0.0, 0.0, 15.0], "diameter": 1.0 },
            }],
        },
        "rootPos": [0.0, 0.0, 0.0],
        "shaftDiameterMm": 1.0,
        "diskHeightMm": 0.4,
        "coneHeightMm": 1.2,
    }));
    assert_eq!(blocked_trunk_collision["status"], 0, "{blocked_trunk_collision}");
    assert_eq!(blocked_trunk_collision["result"]["blocked"], true);

    let perturbations = call(json!({
        "op": "generate_contact_perturbations",
        "cacheKey": cache_key,
        "originPos": [0.0, 0.0, 10.0],
        "tipDiameterMm": 0.28,
        "maxCandidates": 4,
        "tipEntries": [],
        "synthesisOptions": {
            "mode": "hybrid",
            "contactRadiusMm": 0.14,
        },
    }));
    assert_eq!(perturbations["status"], 0, "{perturbations}");
    assert!(
        perturbations["result"]["candidates"]
            .as_array()
            .is_some_and(|items| !items.is_empty()),
        "{perturbations}"
    );

    let clusters = call(json!({
        "op": "cluster_uncovered_cells",
        "regionOverhangAngleDeg": 0.0,
        "regionBaseZ": 10.0,
        "cells": [
            { "x": 0.0, "y": 0.0, "z": 10.0 },
            { "x": 0.25, "y": 0.0, "z": 10.0 },
            { "x": 0.5, "y": 0.0, "z": 10.0 },
            { "x": 3.0, "y": 3.0, "z": 10.0 }
        ],
        "minClusterMm2": 0.1,
        "layerHeightMm": 0.05,
        "minClusterSpanMm": 0.0,
    }));
    assert_eq!(clusters["status"], 0, "{clusters}");
    assert_eq!(
        clusters["result"]["clusters"].as_array().map(|items| items.len()),
        Some(2),
        "{clusters}"
    );
    assert_eq!(clusters["result"]["clusters"][0]["x"], 0.25);
    assert_eq!(clusters["result"]["clusters"][0]["y"], 0.0);
    assert_eq!(clusters["result"]["clusters"][1]["x"], 3.0);

    let profile_branch = call(json!({
        "op": "build_branch",
        "cacheKey": cache_key,
        "modelId": "box",
        "tipPos": [0.0, 0.0, 10.0],
        "tipNormal": [0.0, 0.0, -1.0],
        "parentKnot": { "id": "k1", "pos": [2.0, 0.0, 8.0] },
        "shaftDiameterMm": 1.0,
        "settingsTipContactDiameterMm": 0.28,
        "settingsTipBodyDiameterMm": 1.0,
        "settingsTipLengthMm": 2.0,
        "settingsTipPenetrationMm": 0.05,
        "settingsTipConeAngleMode": "normal",
        "settingsTipAdaptiveConeAngleOffsetDeg": 30.0,
        "tipProfile": {
            "type": "disk",
            "contactDiameterMm": 0.28,
            "bodyDiameterMm": 0.8,
            "lengthMm": 2.0,
            "penetrationMm": 0.05,
            "diskThicknessMm": 0.1,
            "maxStandoffMm": 1.5,
            "standoffAngleThreshold": 0.7853981633974483,
        },
        "manual": true,
    }));
    assert_eq!(profile_branch["status"], 0, "{profile_branch}");
    assert!(profile_branch["result"]["branch"]["contactCone"].is_object());

    let branch = call(json!({
        "op": "build_branch",
        "cacheKey": cache_key,
        "modelId": "box",
        "tipPos": [0.0, 0.0, 10.0],
        "tipNormal": [0.0, 0.0, -1.0],
        "parentKnot": { "id": "k1", "pos": [2.0, 0.0, 8.0] },
        "shaftDiameterMm": 1.0,
        "settingsTipContactDiameterMm": 0.28,
        "settingsTipBodyDiameterMm": 1.0,
        "settingsTipLengthMm": 2.0,
        "settingsTipPenetrationMm": 0.05,
        "settingsTipConeAngleMode": "normal",
        "settingsTipAdaptiveConeAngleOffsetDeg": 30.0,
        "manual": true,
    }));
    assert_eq!(branch["status"], 0, "{branch}");
    assert!(
        branch["result"]["branch"]["segments"]
            .as_array()
            .is_some_and(|segments| !segments.is_empty()),
        "{branch}"
    );
    assert!(branch["result"]["branch"]["contactCone"].is_object());
}

#[test]
fn native_gap_fill_candidates_cover_clusters_micro_snap_span_perimeter_recipe() {
    let fixture = load_fixture("fan_parity.json");
    let mesh = &fixture["meshes"]["box"];
    prepare_mesh(mesh);
    let cache_key = mesh["cacheKey"].as_str().expect("cacheKey");

    let mut xy = Vec::new();
    let mut z = Vec::new();
    for iy in -4..=4 {
        for ix in -4..=4 {
            xy.push(ix as f64 * 0.25);
            xy.push(iy as f64 * 0.25);
            z.push(10.0);
        }
    }
    let count = xy.len() / 2;
    let footprint = json!({ "count": count, "xy": xy, "z": z });
    let surface_normal = json!({ "x": 0.0, "y": 0.0, "z": -1.0 });

    let region = |id: &str, interior: bool, loops: Value| {
        json!({
            "id": id,
            "source": "overhang",
            "contact": { "x": 0.0, "y": 0.0, "z": 10.0 },
            "baseZ": 10.0,
            "interior": interior,
            "areaMm2": 4.0,
            "overhangAngleDeg": 0.0,
            "surfaceNormal": surface_normal,
            "contactVoxels": footprint,
            "perimeterLoops": loops,
        })
    };

    let first = call(json!({
        "op": "build_gap_fill_candidates",
        "cacheKey": cache_key,
        "regions": [
            {
                "island": region("o0", false, json!([[
                    [-1.0, -1.0, 10.0],
                    [1.0, -1.0, 10.0],
                    [1.0, 1.0, 10.0],
                    [-1.0, 1.0, 10.0],
                ]])),
                "radiusMm": 1.6,
                "checkPerPointStandoff": false,
                "regionStandoffLimit": 0.0,
                "spanCacheHas": false,
            },
            {
                "island": region("int0", true, json!([])),
                "radiusMm": 1.6,
                "checkPerPointStandoff": false,
                "regionStandoffLimit": 0.0,
                "spanCacheHas": false,
            },
        ],
        "tips": [],
        "settings": {
            "areaPerSupportMm2": 20.0,
            "coverageTarget": 0.95,
            "minCandidatesPerRegion": 0,
            "includeNonOverhang": false,
            "source": "overhang",
            "layerHeightMm": 0.05,
            "microAttractors": [{
                "id": "m1",
                "source": "minima",
                "contact": { "x": 0.25, "y": 0.25, "z": 10.0 },
                "baseZ": 10.0,
                "coveredByOverhangId": "o0",
            }],
            "claimedMicroIds": [],
        },
    }));
    assert_eq!(first["status"], 0, "{first}");
    let result = &first["result"];
    let candidates = result["candidates"].as_array().expect("candidates");
    assert_eq!(result["claimedMicroIds"], json!(["m1"]), "{result}");
    assert_eq!(
        result["regions"].as_array().map(|items| items.len()),
        Some(2),
        "{result}"
    );
    assert_eq!(result["regions"][0]["emitted"], true, "{result}");
    assert_eq!(result["regions"][1]["emitted"], false, "{result}");
    assert_eq!(result["regions"][1]["id"], "int0", "{result}");
    assert_eq!(
        result["regions"][0]["spanCacheWrite"]["entry"],
        json!({
            "tipCount": 0,
            "cell": { "x": -1.0, "y": -1.0, "z": 10.0 },
            "spanMm": 10.0,
        }),
        "{result}"
    );

    let snapped = &candidates[0];
    assert_eq!(snapped["id"], "gap-o0-0.25-0.25", "{snapped}");
    assert_eq!(snapped["snappedMicroIslandId"], "m1", "{snapped}");
    assert_eq!(snapped["gridPoint"], true, "{snapped}");
    assert_eq!(snapped["priority"], 0.0, "{snapped}");
    assert_eq!(snapped["modelId"], "", "{snapped}");
    assert_eq!(snapped["islandAreaMm2"], 20.0, "{snapped}");
    assert_eq!(snapped["tipNormal"], surface_normal, "{snapped}");
    assert_eq!(
        snapped["tipPos"],
        json!({ "x": 0.25, "y": 0.25, "z": 10.0 }),
        "{snapped}"
    );

    let span = candidates
        .iter()
        .find(|candidate| candidate["id"] == "span-o0--1.00--1.00")
        .unwrap_or_else(|| panic!("missing span candidate in {result}"));
    assert_eq!(
        span["tipPos"],
        json!({ "x": -1.0, "y": -1.0, "z": 10.0 }),
        "{span}"
    );
    assert!(
        candidates
            .iter()
            .any(|candidate| candidate["id"].as_str().is_some_and(|id| id.starts_with("perim-o0-"))),
        "perimeter stage should emit on the rectangle loop: {result}"
    );

    let recipe = call(json!({
        "op": "build_gap_fill_candidates",
        "cacheKey": cache_key,
        "regions": [{
            "island": region("r1", false, json!([])),
            "radiusMm": 1.6,
            "checkPerPointStandoff": false,
            "regionStandoffLimit": 0.0,
            "spanCacheHas": false,
        }],
        "tips": [],
        "settings": {
            "areaPerSupportMm2": 20.0,
            "coverageTarget": 0.0,
            "minCandidatesPerRegion": 3,
            "includeNonOverhang": false,
            "source": "overhang",
            "layerHeightMm": 0.05,
        },
    }));
    assert_eq!(recipe["status"], 0, "{recipe}");
    let recipe_candidates = recipe["result"]["candidates"].as_array().expect("candidates");
    assert_eq!(recipe_candidates.len(), 3, "{recipe}");
    assert_eq!(recipe_candidates[0]["id"], "span-r1--1.00--1.00", "{recipe}");
    assert_eq!(
        recipe_candidates
            .iter()
            .filter(|candidate| candidate["id"].as_str().is_some_and(|id| id.starts_with("recipe-r1-")))
            .count(),
        2,
        "{recipe}"
    );

    let settled = call(json!({
        "op": "build_gap_fill_candidates",
        "cacheKey": cache_key,
        "regions": [{
            "island": region("r2", false, json!([])),
            "radiusMm": 1.6,
            "checkPerPointStandoff": false,
            "regionStandoffLimit": 0.0,
            "spanCacheHas": true,
            "spanCacheEntry": {
                "tipCount": 0,
                "cell": { "x": 5.0, "y": 5.0, "z": 10.0 },
                "spanMm": 3.0,
            },
        }],
        "tips": [],
        "settings": {
            "areaPerSupportMm2": 20.0,
            "coverageTarget": 0.95,
            "minCandidatesPerRegion": 0,
            "includeNonOverhang": false,
            "source": "overhang",
            "layerHeightMm": 0.05,
        },
    }));
    assert_eq!(settled["status"], 0, "{settled}");
    let settled_candidates = settled["result"]["candidates"].as_array().expect("candidates");
    assert_eq!(settled_candidates.len(), 1, "{settled}");
    assert_eq!(settled_candidates[0]["id"], "gap-r2-0.00-0.00", "{settled}");
    assert!(
        settled["result"]["regions"][0].get("spanCacheWrite").is_none(),
        "settled short span cache must not trigger a rewrite: {settled}"
    );

    let missing_geometry = call(json!({
        "op": "build_gap_fill_candidates",
        "cacheKey": "missing-cache-key",
        "regions": [],
        "tips": [],
        "settings": {
            "areaPerSupportMm2": 20.0,
            "coverageTarget": 0.95,
            "source": "overhang",
        },
    }));
    assert_eq!(missing_geometry["status"], 3, "{missing_geometry}");
}

#[test]
fn malformed_and_unknown_requests_return_json_status_two() {
    let malformed: Value = serde_json::from_slice(&handle_bytes(b"{not json")).unwrap();
    assert_eq!(malformed["status"], 2);
    assert!(malformed["error"].is_string());
    let unknown = call(json!({"op": "no_such_op"}));
    assert_eq!(unknown["status"], 2);
    assert!(unknown["error"].is_string());
    let missing = call(json!({"op": "sync", "sessionId": 999_999, "fromVersion": 0, "toVersion": 1, "ops": []}));
    assert_eq!(missing["status"], 1);
    assert!(missing["error"].is_string());
}
