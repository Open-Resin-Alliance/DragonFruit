//! Stateless native tip-conflict query for `PlacedTipSpatialIndex.findConflict`
//! (`src/supports/autoSupport/placedTipSpatialIndex.ts`).
//!
//! The JS spatial hash still owns the stored tips and selects the bounded set
//! of entries in the cells its `findConflict` scan would visit. This op rebuilds
//! a temporary `TipSpatialIndex` from that nearby snapshot and runs the exact
//! `TipSpatialIndex::find_conflict` arithmetic and options; no session state is
//! involved, so no stale-index version check is required.
//!
//! ```text
//! request  { op: "find_tip_conflict",
//!            pos: {x,y,z} | [x,y,z],
//!            normal: {x,y,z} | [x,y,z],
//!            radiusMm: number,
//!            options?: { excludeEntityIds?: [string],
//!                        allowColocatedBrace?: boolean,
//!                        relaxedProtectedPacking?: boolean },
//!            entries: [{ id, entityId?, kind, pos, normal, radiusMm,
//!                        origin?, isPreExisting? }] }
//! response { status: 0,
//!            result: { entry: null | { id, entityId?, kind, pos, normal,
//!                                      radiusMm, origin?, isPreExisting } } }
//! ```
//!
//! The response `entry` carries the same fields as the JS `PlacedTipEntry`. The
//! JS caller maps it back to its original stored entry, so normalized floats and
//! optional-property presence stay identical to the JS index. Supersede
//! eligibility (`canSupersedeOverhangLeaf`) needs the full draft's dependency
//! graph and stays JS-owned.

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::protocol::{Vec3, STATUS_OK};
use super::tip_index::{PlacedTipEntry, TipConflictOptions, TipSpatialIndex};

/// One nearby entry passed from the JS spatial hash in JS scan order.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TipConflictEntryDto {
    pub id: String,
    #[serde(default)]
    pub entity_id: Option<String>,
    pub kind: String,
    pub pos: Vec3,
    pub normal: Vec3,
    #[serde(default)]
    pub radius_mm: f64,
    #[serde(default)]
    pub origin: Option<String>,
    #[serde(default)]
    pub is_pre_existing: bool,
}

/// `TipConflictFindOptions` from the JS `findConflict` call.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TipConflictOptionsDto {
    pub exclude_entity_ids: Vec<String>,
    pub allow_colocated_brace: bool,
    pub relaxed_protected_packing: bool,
}

/// Request for the stateless `find_tip_conflict` op.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FindTipConflictRequest {
    pub pos: Vec3,
    pub normal: Vec3,
    pub radius_mm: f64,
    #[serde(default)]
    pub options: TipConflictOptionsDto,
    #[serde(default)]
    pub entries: Vec<TipConflictEntryDto>,
}

/// Matching placed tip returned to JS, or `null` when nothing conflicts.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TipConflictEntryResultDto {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub entity_id: Option<String>,
    pub kind: String,
    pub pos: Vec3,
    pub normal: Vec3,
    pub radius_mm: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
    pub is_pre_existing: bool,
}

impl From<&PlacedTipEntry> for TipConflictEntryResultDto {
    fn from(entry: &PlacedTipEntry) -> Self {
        Self {
            id: entry.id.clone(),
            entity_id: entry.entity_id.clone(),
            kind: entry.kind.clone(),
            pos: entry.pos,
            normal: entry.normal,
            radius_mm: entry.radius_mm,
            origin: entry.origin.clone(),
            is_pre_existing: entry.is_pre_existing,
        }
    }
}

fn map_entry(entry: &TipConflictEntryDto) -> PlacedTipEntry {
    PlacedTipEntry {
        id: entry.id.clone(),
        entity_id: entry.entity_id.clone(),
        kind: entry.kind.clone(),
        pos: entry.pos,
        normal: entry.normal,
        radius_mm: entry.radius_mm,
        origin: entry.origin.clone(),
        is_pre_existing: entry.is_pre_existing,
    }
}

/// Primary weights for printable ASCII in the default JS `localeCompare`
/// (ICU root) order: punctuation, digits, then letters case-folded.
const JS_PRIMARY_ORDER: &[u8] = &[
    32, 95, 45, 44, 59, 58, 33, 63, 46, 39, 34, 40, 41, 91, 93, 123, 125, 64, 42, 47, 92, 38, 35,
    37, 96, 94, 43, 60, 61, 62, 124, 126, 36, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 97, 98, 99,
    100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 111, 112, 113, 114, 115, 116, 117, 118,
    119, 120, 121, 122,
];

/// ICU-style collation key for a printable-ASCII ID.
///
/// JS tie-breaks with `entry.id.localeCompare(best.id) < 0`, which is not byte
/// order (e.g. ``leaf-1:contactCone` < `leaf-10:contactCone``). Encoding the
/// primary weights followed by a NUL terminator and the case (tertiary) weights
/// makes Rust `String` ordering match `localeCompare` for printable ASCII, so
/// the existing `TipSpatialIndex::find_conflict` tie-break stays untouched and
/// still picks the same entry as JS. Non-ASCII IDs fall back to raw IDs.
fn js_collation_key(id: &str) -> Option<String> {
    let mut key = String::with_capacity(id.len() * 4 + 1);
    let mut tertiary = String::with_capacity(id.len() * 2);
    for ch in id.chars() {
        let code = ch as u32;
        if !(32..=126).contains(&code) {
            return None;
        }
        let byte = code as u8;
        let base = if byte.is_ascii_uppercase() {
            byte + 32
        } else {
            byte
        };
        let rank = JS_PRIMARY_ORDER
            .iter()
            .position(|&candidate| candidate == base)?;
        key.push(char::from_u32(0x0100 + rank as u32)?);
        let case_weight = u32::from(byte.is_ascii_uppercase());
        tertiary.push(char::from_u32(0x0100 + case_weight)?);
    }
    // U+0000 sorts before every U+0100+ weight, so a primary prefix sorts first
    // and identical primary sequences proceed to the case level.
    key.push('\0');
    key.push_str(&tertiary);
    Some(key)
}

/// Resolve the conflict over the nearby entry snapshot using the exact native
/// `TipSpatialIndex::find_conflict` implementation.
pub fn find_tip_conflict(request: &FindTipConflictRequest) -> Option<PlacedTipEntry> {
    let mut index = TipSpatialIndex::new();
    let transformed = request
        .entries
        .iter()
        .all(|entry| js_collation_key(&entry.id).is_some());
    let mut original_ids: HashMap<String, String> = HashMap::new();
    for source in &request.entries {
        let mut entry = map_entry(source);
        if transformed {
            let key = js_collation_key(&entry.id).expect("checked above");
            original_ids.insert(key.clone(), entry.id.clone());
            entry.id = key;
        }
        index.insert(entry);
    }
    let options = TipConflictOptions {
        exclude_entity_ids: request
            .options
            .exclude_entity_ids
            .iter()
            .cloned()
            .collect::<HashSet<_>>(),
        allow_colocated_brace: request.options.allow_colocated_brace,
        relaxed_protected_packing: request.options.relaxed_protected_packing,
    };
    let mut matched =
        index.find_conflict(request.pos, request.normal, request.radius_mm, &options)?;
    if transformed {
        if let Some(original) = original_ids.get(&matched.id) {
            matched.id = original.clone();
        }
    }
    Some(matched)
}

pub(crate) fn handle_find_tip_conflict(request: FindTipConflictRequest) -> Value {
    let entry = find_tip_conflict(&request);
    json!({
        "status": STATUS_OK,
        "result": { "entry": entry.as_ref().map(TipConflictEntryResultDto::from) },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(id: &str, entity_id: Option<&str>, pos: Vec3, radius_mm: f64) -> TipConflictEntryDto {
        TipConflictEntryDto {
            id: id.to_string(),
            entity_id: entity_id.map(str::to_string),
            kind: "leaf".to_string(),
            pos,
            normal: Vec3::new(0.0, 0.0, 1.0),
            radius_mm,
            origin: Some("overhang".to_string()),
            is_pre_existing: false,
        }
    }

    fn request(
        pos: Vec3,
        normal: Vec3,
        radius_mm: f64,
        entries: Vec<TipConflictEntryDto>,
    ) -> FindTipConflictRequest {
        FindTipConflictRequest {
            pos,
            normal,
            radius_mm,
            options: TipConflictOptionsDto::default(),
            entries,
        }
    }

    #[test]
    fn finds_matching_entry_and_returns_full_fields() {
        let req = request(
            Vec3::new(0.0, 0.0, 0.0),
            Vec3::new(0.0, 0.0, 1.0),
            0.1,
            vec![entry(
                "leaf-1:contactCone",
                Some("leaf-1"),
                Vec3::new(0.0, 0.0, 0.0),
                0.2,
            )],
        );
        let hit = find_tip_conflict(&req).expect("conflict");
        assert_eq!(hit.id, "leaf-1:contactCone");
        assert_eq!(hit.entity_id.as_deref(), Some("leaf-1"));
        assert_eq!(hit.kind, "leaf");
        assert_eq!(hit.origin.as_deref(), Some("overhang"));
        assert!(!hit.is_pre_existing);
        assert_eq!(hit.normal, Vec3::new(0.0, 0.0, 1.0));
        assert_eq!(hit.radius_mm, 0.2);
    }

    #[test]
    fn no_conflict_returns_none() {
        let req = request(
            Vec3::new(5.0, 0.0, 0.0),
            Vec3::new(0.0, 0.0, 1.0),
            0.1,
            vec![entry("a", Some("leaf"), Vec3::new(0.0, 0.0, 0.0), 0.2)],
        );
        assert!(find_tip_conflict(&req).is_none());
    }

    #[test]
    fn options_match_js_semantics() {
        let pos = Vec3::new(0.4, 0.0, 0.0);
        let normal = Vec3::new(0.0, 0.0, 1.0);
        let entries = vec![entry(
            "x:contactCone",
            Some("x"),
            Vec3::new(0.0, 0.0, 0.0),
            0.4,
        )];

        let base = request(pos, normal, 0.1, entries.clone());
        assert!(find_tip_conflict(&base).is_some());

        let mut excluded = base.clone();
        excluded.options.exclude_entity_ids = vec!["x".to_string()];
        assert!(find_tip_conflict(&excluded).is_none());

        let mut relaxed = base.clone();
        relaxed.options.relaxed_protected_packing = true;
        assert!(find_tip_conflict(&relaxed).is_none());

        let mut colocated = base;
        colocated.options.allow_colocated_brace = true;
        assert!(find_tip_conflict(&colocated).is_none());
    }

    #[test]
    fn normalizes_query_normal_radius_and_entry_normal() {
        let mut bad_normal = entry("a:contactCone", Some("a"), Vec3::new(0.0, 0.0, 0.0), 0.3);
        bad_normal.normal = Vec3::new(0.0, 0.0, 0.0);
        let req = request(
            Vec3::new(0.0, 0.0, 0.0),
            Vec3::new(0.0, 0.0, -4.0),
            f64::NAN,
            vec![bad_normal],
        );
        let hit = find_tip_conflict(&req).expect("zero normals fall back to -Z on both sides");
        assert_eq!(hit.normal, Vec3::new(0.0, 0.0, -1.0));

        // Opposing normals are exempt (dot < 0.35).
        let opposing = request(
            Vec3::new(0.0, 0.0, 0.0),
            Vec3::new(0.0, 0.0, 1.0),
            0.1,
            vec![entry(
                "a:contactCone",
                Some("a"),
                Vec3::new(0.0, 0.0, 0.0),
                0.2,
            )],
        );
        let mut opposing = opposing;
        opposing.entries[0].normal = Vec3::new(0.0, 0.0, -1.0);
        assert!(find_tip_conflict(&opposing).is_none());
    }

    #[test]
    fn tie_break_matches_js_locale_compare() {
        // Same pos/radius -> identical dTan and dSq; JS localeCompare orders
        // "leaf-1:contactCone" before "leaf-10:contactCone", unlike byte order.
        let req = request(
            Vec3::new(0.0, 0.0, 0.0),
            Vec3::new(0.0, 0.0, 1.0),
            0.1,
            vec![
                entry(
                    "leaf-10:contactCone",
                    Some("leaf-10"),
                    Vec3::new(0.0, 0.0, 0.0),
                    0.2,
                ),
                entry(
                    "leaf-1:contactCone",
                    Some("leaf-1"),
                    Vec3::new(0.0, 0.0, 0.0),
                    0.2,
                ),
            ],
        );
        let hit = find_tip_conflict(&req).expect("tie");
        assert_eq!(hit.id, "leaf-1:contactCone");
    }

    #[test]
    fn handler_serializes_result_entry_and_null() {
        let response = handle_find_tip_conflict(request(
            Vec3::new(0.0, 0.0, 0.0),
            Vec3::new(0.0, 0.0, 1.0),
            0.1,
            vec![entry(
                "a:contactCone",
                Some("a"),
                Vec3::new(0.0, 0.0, 0.0),
                0.2,
            )],
        ));
        assert_eq!(response["status"], json!(STATUS_OK));
        assert_eq!(response["result"]["entry"]["id"], json!("a:contactCone"));
        assert_eq!(
            response["result"]["entry"]["normal"],
            json!({ "x": 0.0, "y": 0.0, "z": 1.0 })
        );

        let miss = handle_find_tip_conflict(request(
            Vec3::new(9.0, 0.0, 0.0),
            Vec3::new(0.0, 0.0, 1.0),
            0.1,
            vec![],
        ));
        assert_eq!(miss["status"], json!(STATUS_OK));
        assert!(miss["result"]["entry"].is_null());
    }
}
