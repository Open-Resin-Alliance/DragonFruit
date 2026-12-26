//! Parity checks for the bounded `probe_angled_bridge` draft snapshot.
//!
//! The JS wrapper trims the draft to the taper-path obstacles whose bounds can
//! intersect `tipPos ± (maxSpanMm + queryPad + epsilon)` and keeps referenced
//! knots/roots (see `nativeCavityBridge.ts::buildAngledProbeDraftSnapshot`).
//! These tests prove the full draft and that bounded/trimmed snapshot produce
//! identical `leaf_cone_crosses_supports` decisions and identical
//! `probe_angled_bridge` protocol responses.

use std::collections::HashSet;

use dragonfruit_auto_support::placement_session::draft::NativeDraft;
use dragonfruit_auto_support::placement_session::geometry;
use dragonfruit_auto_support::placement_session::handle_bytes;
use dragonfruit_auto_support::placement_session::protocol::{DraftSnapshotDto, Vec3};
use dragonfruit_auto_support::{get_or_prepare, ClearanceRequest};
use serde_json::{json, Value};

const TIP: [f64; 3] = [0.0, 0.0, 2.0];
const LANDING: [f64; 3] = [1.2, 0.0, 0.75];
const TWIG_RADIUS: f64 = 0.18;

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

fn prepare(cache_key: &str) {
    // Narrow +X wall: only the +X azimuth reaches it and the only landing is
    // around `LANDING`; a trunk at x = 0.5 blocks the bridge path.
    let mut soup = Vec::new();
    push_box(&mut soup, [1.2, -0.2, -2.0], [2.4, 0.2, 2.0]);
    let _ = get_or_prepare(
        cache_key,
        cache_key,
        &soup,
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

fn probe_request(cache_key: &str, draft: Value) -> Value {
    json!({
        "op": "probe_angled_bridge",
        "cacheKey": cache_key,
        "tipPos": TIP,
        "tipNormal": [0.0, 0.0, -1.0],
        "modelId": "model-a",
        "twigRadiusMm": TWIG_RADIUS,
        "minSpanMm": 0.35,
        "maxSpanMm": 4.5,
        "minDropZMm": 0.40,
        "maxCantDeg": 45.0,
        "extraAnglesDeg": [35.0, 45.0],
        "requireInteriorBacking": true,
        "draft": draft,
        "tipContactDiameterMm": 0.36,
        "origin": "island",
        "idSeed": "snapshot-parity",
        "settings": { "edgeSafeguards": false }
    })
}

fn full_joint(id: &str, pos: [f64; 3], diameter: f64) -> Value {
    json!({ "id": id, "pos": pos, "diameter": diameter })
}

fn full_segment(id: &str, diameter: f64, bottom: [f64; 3], top: [f64; 3]) -> Value {
    json!({
        "id": id,
        "diameter": diameter,
        "bottomJoint": full_joint(&format!("{id}:bottom"), bottom, diameter),
        "topJoint": full_joint(&format!("{id}:top"), top, diameter)
    })
}

fn trimmed_segment(diameter: f64, bottom: [f64; 3], top: [f64; 3]) -> Value {
    json!({
        "id": "",
        "diameter": diameter,
        "bottomJoint": { "id": "", "pos": bottom, "diameter": 0.0 },
        "topJoint": { "id": "", "pos": top, "diameter": 0.0 }
    })
}

fn full_cone(pos: [f64; 3], body: f64, contact: f64) -> Value {
    json!({
        "id": "cone-id",
        "pos": pos,
        "normal": [1.0, 0.0, 0.0],
        "surfaceNormal": [1.0, 0.0, 0.0],
        "capAnchor": {
            "nMean": [1.0, 0.0, 0.0],
            "baseNormal": [1.0, 0.0, 0.0],
            "thetaSpreadRad": 0.1,
            "rimSlackRad": 0.0,
            "thetaCapRad": 0.1,
            "coneAngleLimitRad": 0.2,
            "isConcave": false,
            "downwardTriCount": 0,
            "tipPos": pos
        },
        "profile": {
            "bodyDiameterMm": body,
            "contactDiameterMm": contact,
            "lengthMm": 1.0,
            "penetrationMm": 0.1
        }
    })
}

fn trimmed_cone(pos: [f64; 3], body: f64, contact: f64) -> Value {
    json!({
        "pos": pos,
        "normal": [1.0, 0.0, 0.0],
        "profile": {
            "bodyDiameterMm": body,
            "contactDiameterMm": contact,
            "lengthMm": 0.0,
            "penetrationMm": 0.0
        }
    })
}

fn full_root(id: &str, pos: [f64; 3]) -> Value {
    json!({
        "id": id,
        "modelId": "model-a",
        "pos": pos,
        "diskHeight": 0.2,
        "coneHeight": 0.3
    })
}

fn trimmed_root(id: &str, pos: [f64; 3]) -> Value {
    json!({ "id": id, "pos": pos, "diskHeight": 0.2, "coneHeight": 0.3 })
}

fn full_knot(id: &str, pos: [f64; 3]) -> Value {
    json!({ "id": id, "parentShaftId": "host:segment", "t": 0.5, "pos": pos, "diameter": 0.3 })
}

fn trimmed_knot(id: &str, pos: [f64; 3]) -> Value {
    json!({ "id": id, "parentShaftId": "host:segment", "pos": pos })
}

fn full_host(
    type_id: &str,
    id: &str,
    segments: Vec<Value>,
    cone: Option<Value>,
    root_id: Option<&str>,
    parent_knot_id: Option<&str>,
) -> Value {
    let mut host = json!({
        "typeId": type_id,
        "id": id,
        "modelId": "model-a",
        "generatedBy": "autoSupport",
        "origin": "island",
        "segments": segments
    });
    if let Some(root_id) = root_id {
        host["rootId"] = json!(root_id);
    }
    if let Some(parent_knot_id) = parent_knot_id {
        host["parentKnotId"] = json!(parent_knot_id);
    }
    if let Some(cone) = cone {
        host["contactCone"] = cone;
    }
    host
}

fn trimmed_host(
    id: &str,
    segments: Vec<Value>,
    cone: Option<Value>,
    root_id: Option<&str>,
    parent_knot_id: Option<&str>,
) -> Value {
    let mut host = json!({ "id": id, "segments": segments });
    if let Some(root_id) = root_id {
        host["rootId"] = json!(root_id);
    }
    if let Some(parent_knot_id) = parent_knot_id {
        host["parentKnotId"] = json!(parent_knot_id);
    }
    if let Some(cone) = cone {
        host["contactCone"] = cone;
    }
    host
}

fn full_leaf(id: &str, parent_knot_id: &str, cone: Value) -> Value {
    json!({
        "typeId": "leaf",
        "id": id,
        "modelId": "model-a",
        "origin": "island",
        "generatedBy": "autoSupport",
        "parentKnotId": parent_knot_id,
        "contactCone": cone
    })
}

fn trimmed_leaf(id: &str, parent_knot_id: &str, cone: Value) -> Value {
    json!({
        "id": id,
        "modelId": "",
        "parentKnotId": parent_knot_id,
        "contactCone": cone
    })
}

fn full_brace(id: &str, start: &str, end: &str) -> Value {
    json!({
        "id": id,
        "modelId": "model-a",
        "generatedBy": "autoSupport",
        "startKnotId": start,
        "endKnotId": end,
        "profile": { "diameter": 0.9 }
    })
}

fn trimmed_brace(id: &str, start: &str, end: &str) -> Value {
    json!({
        "id": id,
        "startKnotId": start,
        "endKnotId": end,
        "profile": { "diameter": 0.9 }
    })
}

fn full_kickstand(id: &str) -> Value {
    json!({
        "id": id,
        "typeId": "kickstand",
        "modelId": "model-a",
        "hostKnotId": "k-near-a",
        "segments": [full_segment("K:0", 1.0, [0.5, 0.0, 0.5], [0.5, 0.0, 2.5])]
    })
}

/// Full draft with every taper-obstacle kind near the tip window plus far
/// decoys, unused knots, extra DTO fields, and a kickstand.
fn comprehensive_full_draft() -> Value {
    json!({
        "roots": [
            full_root("root-near", [0.5, 0.0, -1.0]),
            full_root("root-far", [50.0, 0.0, -1.0])
        ],
        "knots": [
            full_knot("k-near-a", [0.5, 0.0, 0.5]),
            full_knot("k-near-b", [0.5, 0.0, 2.5]),
            full_knot("k-leaf-far-parent", [0.5, 10.0, 1.375]),
            full_knot("k-far-a", [50.0, 0.0, 0.0]),
            full_knot("k-far-b", [60.0, 0.0, 0.0]),
            full_knot("k-unused", [0.1, 0.0, 0.1])
        ],
        "hosts": {
            "trunk": [
                full_host(
                    "trunk",
                    "T-near",
                    vec![full_segment("T-near:s0", 0.2, [0.5, 0.0, -1.0], [0.5, 0.0, 3.0])],
                    Some(full_cone([0.5, 0.0, 0.75], 0.2, 0.2)),
                    Some("root-near"),
                    None
                ),
                full_host(
                    "trunk",
                    "T-far",
                    vec![full_segment("T-far:s0", 0.2, [50.0, 0.0, -1.0], [50.0, 0.0, 3.0])],
                    Some(full_cone([50.0, 0.0, 0.75], 0.2, 0.2)),
                    Some("root-far"),
                    None
                )
            ],
            "branch": [
                full_host(
                    "branch",
                    "B-near",
                    vec![full_segment("B-near:s0", 0.9, [0.5, 0.0, 0.4], [0.5, 0.0, 2.6])],
                    Some(full_cone([0.5, 0.0, 2.8], 1.0, 0.3)),
                    None,
                    Some("k-near-a")
                ),
                full_host(
                    "branch",
                    "B-far",
                    vec![full_segment("B-far:s0", 0.9, [50.0, 0.0, 0.4], [50.0, 0.0, 2.6])],
                    Some(full_cone([50.0, 0.0, 2.8], 1.0, 0.3)),
                    None,
                    Some("k-far-a")
                )
            ],
            "twig": [
                full_host(
                    "twig",
                    "W-near",
                    vec![full_segment("W-near:s0", 0.2, [0.5, 0.0, 0.5], [0.5, 0.0, 2.5])],
                    None,
                    None,
                    None
                ),
                full_host(
                    "twig",
                    "W-far",
                    vec![full_segment("W-far:s0", 0.2, [50.0, 0.0, 0.5], [50.0, 0.0, 2.5])],
                    None,
                    None,
                    None
                )
            ],
            "stick": [
                full_host(
                    "stick",
                    "S-near",
                    vec![
                        full_segment("S-near:s0", 1.0, [0.5, 0.0, 0.5], [0.5, 0.0, 1.5]),
                        full_segment("S-near:s1", 1.0, [0.5, 0.0, 1.5], [0.5, 0.0, 2.5])
                    ],
                    None,
                    None,
                    None
                ),
                full_host(
                    "stick",
                    "S-far",
                    vec![full_segment("S-far:s0", 1.0, [50.0, 0.0, 0.5], [50.0, 0.0, 2.5])],
                    None,
                    None,
                    None
                )
            ]
        },
        "leaves": [
            full_leaf("L-near", "k-near-a", full_cone([0.5, 0.0, 1.5], 0.8, 0.28)),
            full_leaf(
                "L-far-parent",
                "k-leaf-far-parent",
                full_cone([0.5, 0.0, 1.375], 0.8, 0.28)
            ),
            full_leaf("L-far", "k-far-a", full_cone([50.0, 0.0, 1.0], 0.8, 0.28))
        ],
        "braces": [
            full_brace("Br-near", "k-near-a", "k-near-b"),
            full_brace("Br-far", "k-far-a", "k-far-b")
        ],
        "kickstands": [full_kickstand("K-near")]
    })
}

/// What `buildAngledProbeDraftSnapshot` emits for `comprehensive_full_draft`:
/// near members trimmed to probe-read fields, referenced knots/roots kept,
/// far entities, unused knots, and kickstands dropped.
fn comprehensive_filtered_draft() -> Value {
    json!({
        "roots": [trimmed_root("root-near", [0.5, 0.0, -1.0])],
        "knots": [
            trimmed_knot("k-near-a", [0.5, 0.0, 0.5]),
            trimmed_knot("k-near-b", [0.5, 0.0, 2.5]),
            trimmed_knot("k-leaf-far-parent", [0.5, 10.0, 1.375])
        ],
        "hosts": {
            "trunk": [
                trimmed_host(
                    "T-near",
                    vec![trimmed_segment(0.2, [0.5, 0.0, -1.0], [0.5, 0.0, 3.0])],
                    Some(trimmed_cone([0.5, 0.0, 0.75], 0.2, 0.2)),
                    Some("root-near"),
                    None
                )
            ],
            "branch": [
                trimmed_host(
                    "B-near",
                    vec![trimmed_segment(0.9, [0.5, 0.0, 0.4], [0.5, 0.0, 2.6])],
                    Some(trimmed_cone([0.5, 0.0, 2.8], 1.0, 0.3)),
                    None,
                    Some("k-near-a")
                )
            ],
            "twig": [
                trimmed_host(
                    "W-near",
                    vec![trimmed_segment(0.2, [0.5, 0.0, 0.5], [0.5, 0.0, 2.5])],
                    None,
                    None,
                    None
                )
            ],
            "stick": [
                trimmed_host(
                    "S-near",
                    vec![
                        trimmed_segment(1.0, [0.5, 0.0, 0.5], [0.5, 0.0, 1.5]),
                        trimmed_segment(1.0, [0.5, 0.0, 1.5], [0.5, 0.0, 2.5])
                    ],
                    None,
                    None,
                    None
                )
            ]
        },
        "leaves": [
            trimmed_leaf("L-near", "k-near-a", trimmed_cone([0.5, 0.0, 1.5], 0.8, 0.28)),
            trimmed_leaf(
                "L-far-parent",
                "k-leaf-far-parent",
                trimmed_cone([0.5, 0.0, 1.375], 0.8, 0.28)
            )
        ],
        "braces": [trimmed_brace("Br-near", "k-near-a", "k-near-b")],
        "kickstands": []
    })
}

fn draft_from_json(value: Value) -> NativeDraft {
    let snapshot: DraftSnapshotDto = serde_json::from_value(value).expect("draft snapshot parses");
    NativeDraft::from_snapshot(&snapshot)
}

fn crosses(draft: &NativeDraft, a: [f64; 3], b: [f64; 3]) -> bool {
    geometry::leaf_cone_crosses_supports(
        draft,
        Vec3::new(a[0], a[1], a[2]),
        Vec3::new(b[0], b[1], b[2]),
        TWIG_RADIUS,
        TWIG_RADIUS,
        None,
        &HashSet::new(),
        None,
        0.05,
    )
}

#[test]
fn filtered_snapshot_matches_full_crossing_for_all_member_kinds() {
    let full = draft_from_json(comprehensive_full_draft());
    let filtered = draft_from_json(comprehensive_filtered_draft());

    assert!(crosses(&full, TIP, LANDING), "near obstacles must block the bridge");
    assert!(crosses(&filtered, TIP, LANDING));
    assert!(!crosses(&full, [3.5, 0.0, 2.0], [3.5, 0.0, 3.0]));
    assert!(!crosses(&filtered, [3.5, 0.0, 2.0], [3.5, 0.0, 3.0]));

    // Every probe endpoint lies within maxSpanMm of TIP, so compare crossing
    // decisions for a grid of such endpoint pairs.
    let points: [[f64; 3]; 14] = [
        [0.5, 0.0, 2.0],
        [0.5, 0.0, 0.5],
        [0.5, 0.0, 1.5],
        [0.0, 0.0, 2.0],
        [1.2, 0.0, 0.75],
        [0.5, 0.0, 3.0],
        [-0.5, 0.0, 2.0],
        [0.5, 4.0, 2.0],
        [1.0, 0.0, 1.0],
        [0.0, 0.0, 0.0],
        [3.5, 0.0, 2.0],
        [0.5, 0.0, -1.5],
        [0.5, 0.0, 4.0],
        [2.5, 2.5, 1.0],
    ];
    let mut saw_true = false;
    let mut saw_false = false;
    for &a in &points {
        for &b in &points {
            let full_result = crosses(&full, a, b);
            let filtered_result = crosses(&filtered, a, b);
            assert_eq!(
                full_result, filtered_result,
                "crossing mismatch for {a:?} -> {b:?}"
            );
            saw_true |= full_result;
            saw_false |= !full_result;
        }
    }
    assert!(saw_true && saw_false, "grid must exercise both outcomes");
}

#[test]
fn filtered_snapshot_keeps_far_parent_knot_for_local_leaf() {
    let knot_pos = [0.5, 10.0, 1.375];
    let leaf_pos = [0.5, 0.0, 1.375];
    let full = json!({
        "knots": [full_knot("k-far-parent", knot_pos)],
        "leaves": [full_leaf(
            "L-far-parent",
            "k-far-parent",
            full_cone(leaf_pos, 0.8, 0.28)
        )]
    });
    let trimmed = json!({
        "knots": [trimmed_knot("k-far-parent", knot_pos)],
        "leaves": [trimmed_leaf(
            "L-far-parent",
            "k-far-parent",
            trimmed_cone(leaf_pos, 0.8, 0.28)
        )]
    });
    // Dropping the far parent knot makes `build_taper_record_leaf` return None.
    let without_knot = json!({
        "leaves": [trimmed_leaf(
            "L-far-parent",
            "k-far-parent",
            trimmed_cone(leaf_pos, 0.8, 0.28)
        )]
    });

    let full_draft = draft_from_json(full);
    let trimmed_draft = draft_from_json(trimmed);
    let without_knot_draft = draft_from_json(without_knot);

    assert!(crosses(&full_draft, TIP, LANDING));
    assert!(crosses(&trimmed_draft, TIP, LANDING));
    assert!(
        !crosses(&without_knot_draft, TIP, LANDING),
        "leaf record requires its parent knot in the snapshot"
    );
}

#[test]
fn probe_protocol_parity_for_full_and_filtered_drafts() {
    let blocker_key = "cavity-bridge-snapshot-parity-blocker";
    prepare(blocker_key);
    let full_blocker = call(probe_request(blocker_key, comprehensive_full_draft()));
    let filtered_blocker = call(probe_request(blocker_key, comprehensive_filtered_draft()));
    assert_eq!(full_blocker["status"], json!(0));
    assert_eq!(filtered_blocker["status"], json!(0));
    assert_eq!(full_blocker["result"], filtered_blocker["result"]);
    assert!(full_blocker["result"]["bridge"].is_null());
    assert!(filtered_blocker["result"]["bridge"].is_null());

    // Far-only full draft vs empty filtered draft: both succeed identically.
    let far_key = "cavity-bridge-snapshot-parity-far-only";
    prepare(far_key);
    let far_only = json!({
        "roots": [full_root("root-far", [50.0, 0.0, -1.0])],
        "knots": [full_knot("k-far", [50.0, 0.0, 0.0])],
        "hosts": {
            "trunk": [full_host(
                "trunk",
                "T-far",
                vec![full_segment("T-far:s0", 0.2, [50.0, 0.0, -1.0], [50.0, 0.0, 3.0])],
                Some(full_cone([50.0, 0.0, 0.75], 0.2, 0.2)),
                Some("root-far"),
                None
            )],
            "branch": [],
            "twig": [],
            "stick": []
        },
        "leaves": [full_leaf("L-far", "k-far", full_cone([50.0, 0.0, 1.0], 0.8, 0.28))],
        "braces": [],
        "kickstands": []
    });
    let empty_filtered = json!({
        "roots": [], "knots": [], "hosts": {}, "leaves": [], "braces": [], "kickstands": []
    });
    let full_far = call(probe_request(far_key, far_only));
    let filtered_far = call(probe_request(far_key, empty_filtered));
    assert_eq!(full_far["status"], json!(0));
    assert_eq!(filtered_far["status"], json!(0));
    assert_eq!(full_far["result"], filtered_far["result"]);
    assert_eq!(full_far["result"]["bridge"]["kind"], json!("twig"));

    // Leaf with a far parent knot: keeping the referenced knot preserves the block.
    let leaf_key = "cavity-bridge-snapshot-parity-leaf-knot";
    prepare(leaf_key);
    let knot_pos = [0.5, 10.0, 1.375];
    let leaf_pos = [0.5, 0.0, 1.375];
    let full_leaf_draft = json!({
        "knots": [full_knot("k-far-parent", knot_pos)],
        "leaves": [full_leaf(
            "L-far-parent",
            "k-far-parent",
            full_cone(leaf_pos, 0.8, 0.28)
        )]
    });
    let filtered_leaf_draft = json!({
        "knots": [trimmed_knot("k-far-parent", knot_pos)],
        "leaves": [trimmed_leaf(
            "L-far-parent",
            "k-far-parent",
            trimmed_cone(leaf_pos, 0.8, 0.28)
        )]
    });
    let full_leaf_resp = call(probe_request(leaf_key, full_leaf_draft));
    let filtered_leaf_resp = call(probe_request(leaf_key, filtered_leaf_draft));
    assert_eq!(full_leaf_resp["status"], json!(0));
    assert_eq!(filtered_leaf_resp["status"], json!(0));
    assert_eq!(full_leaf_resp["result"], filtered_leaf_resp["result"]);
    assert!(full_leaf_resp["result"]["bridge"].is_null());
    assert!(filtered_leaf_resp["result"]["bridge"].is_null());
}
