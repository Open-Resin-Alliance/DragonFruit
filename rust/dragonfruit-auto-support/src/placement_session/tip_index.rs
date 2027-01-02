//! Native mirror of `PlacedTipSpatialIndex` and its entity tip registration.
//!
//! Mirrors `src/supports/autoSupport/placedTipSpatialIndex.ts`: a spatial hash
//! of placed contact tips used for radius-scaled coplanar duplicate checks.

use std::collections::{HashMap, HashSet};

use serde_json::Value;

use super::protocol::Vec3;

pub const CELL_SIZE_MM: f64 = 0.5;
const FALLBACK_NORMAL: Vec3 = Vec3::new(0.0, 0.0, -1.0);

#[derive(Clone, Debug)]
pub struct PlacedTipEntry {
    pub id: String,
    pub entity_id: Option<String>,
    pub kind: String,
    pub pos: Vec3,
    pub normal: Vec3,
    pub radius_mm: f64,
    pub origin: Option<String>,
    pub is_pre_existing: bool,
}

#[derive(Clone, Debug, Default)]
pub struct TipConflictOptions {
    pub exclude_entity_ids: HashSet<String>,
    pub allow_colocated_brace: bool,
    pub relaxed_protected_packing: bool,
}

#[derive(Clone, Debug)]
struct StoredTip {
    seq: u64,
    entry: PlacedTipEntry,
}

/// Exact port of `PlacedTipSpatialIndex`.
#[derive(Clone, Debug, Default)]
pub struct TipSpatialIndex {
    grid: HashMap<String, Vec<StoredTip>>,
    by_entity_id: HashMap<String, Vec<(String, StoredTip)>>,
    max_radius_mm: f64,
    entry_count: usize,
    next_seq: u64,
}

#[inline]
pub fn is_finite_vec3(v: Vec3) -> bool {
    v.x.is_finite() && v.y.is_finite() && v.z.is_finite()
}

pub fn normalize_vec3(v: Option<Vec3>) -> Vec3 {
    let Some(v) = v else {
        return FALLBACK_NORMAL;
    };
    if !is_finite_vec3(v) {
        return FALLBACK_NORMAL;
    }
    let len = (v.x * v.x + v.y * v.y + v.z * v.z).sqrt();
    if !(len >= 1e-9) {
        return FALLBACK_NORMAL;
    }
    Vec3::new(v.x / len, v.y / len, v.z / len)
}

fn cell_key(cx: i64, cy: i64) -> String {
    format!("{cx}:{cy}")
}

impl TipSpatialIndex {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn size(&self) -> usize {
        self.entry_count
    }

    pub fn len(&self) -> usize {
        self.entry_count
    }

    pub fn is_empty(&self) -> bool {
        self.entry_count == 0
    }

    pub fn max_radius_mm(&self) -> f64 {
        self.max_radius_mm
    }

    pub fn max_tip_radius_mm(&self) -> f64 {
        self.max_radius_mm
    }

    pub fn insert(&mut self, entry: PlacedTipEntry) {
        if !is_finite_vec3(entry.pos) {
            return;
        }
        let radius_mm = if entry.radius_mm.is_finite() && entry.radius_mm > 0.0 {
            entry.radius_mm
        } else {
            0.0
        };
        let stored = PlacedTipEntry {
            id: entry.id,
            entity_id: entry.entity_id,
            kind: entry.kind,
            pos: entry.pos,
            normal: normalize_vec3(Some(entry.normal)),
            radius_mm,
            origin: entry.origin,
            is_pre_existing: entry.is_pre_existing,
        };
        let cx = (stored.pos.x / CELL_SIZE_MM).floor() as i64;
        let cy = (stored.pos.y / CELL_SIZE_MM).floor() as i64;
        let key = cell_key(cx, cy);
        let seq = self.next_seq;
        self.next_seq += 1;
        let stored_tip = StoredTip {
            seq,
            entry: stored.clone(),
        };
        self.grid
            .entry(key.clone())
            .or_default()
            .push(stored_tip.clone());
        if let Some(entity_id) = stored.entity_id.clone() {
            self.by_entity_id
                .entry(entity_id)
                .or_default()
                .push((key, stored_tip));
        }
        if radius_mm > self.max_radius_mm {
            self.max_radius_mm = radius_mm;
        }
        self.entry_count += 1;
    }

    pub fn remove_by_entity_id(&mut self, entity_id: &str) -> bool {
        match self.by_entity_id.get(entity_id) {
            Some(records) if !records.is_empty() => {}
            _ => return false,
        }
        let records = self.by_entity_id.remove(entity_id).unwrap_or_default();
        let mut removed_max = false;
        for (key, stored) in records {
            let mut emptied = false;
            if let Some(bucket) = self.grid.get_mut(&key) {
                if let Some(idx) = bucket.iter().position(|item| item.seq == stored.seq) {
                    let removed = bucket.remove(idx);
                    self.entry_count = self.entry_count.saturating_sub(1);
                    if removed.entry.radius_mm >= self.max_radius_mm - 1e-12 {
                        removed_max = true;
                    }
                }
                emptied = bucket.is_empty();
            }
            if emptied {
                self.grid.remove(&key);
            }
        }
        if removed_max {
            let mut next_max = 0.0_f64;
            for bucket in self.grid.values() {
                for item in bucket {
                    if item.entry.radius_mm > next_max {
                        next_max = item.entry.radius_mm;
                    }
                }
            }
            self.max_radius_mm = next_max;
        }
        true
    }

    pub fn find_conflict(
        &self,
        pos: Vec3,
        normal: Vec3,
        radius_mm: f64,
        options: &TipConflictOptions,
    ) -> Option<PlacedTipEntry> {
        if options.allow_colocated_brace {
            return None;
        }
        if self.entry_count == 0 || !is_finite_vec3(pos) {
            return None;
        }
        let r2 = if radius_mm.is_finite() && radius_mm > 0.0 {
            radius_mm
        } else {
            0.0
        };
        let n2 = normalize_vec3(Some(normal));
        let max_sum = r2 + self.max_radius_mm;
        let raw_span = 0.24_f64.max(1.10 * max_sum) + 0.22_f64.max(0.75 * max_sum);
        let cell_span = (raw_span / CELL_SIZE_MM).ceil().max(1.0) as i64;
        let cx = (pos.x / CELL_SIZE_MM).floor() as i64;
        let cy = (pos.y / CELL_SIZE_MM).floor() as i64;

        let mut best: Option<PlacedTipEntry> = None;
        let mut best_tan = f64::INFINITY;
        let mut best_d_sq = f64::INFINITY;

        for dx in -cell_span..=cell_span {
            for dy in -cell_span..=cell_span {
                let key = cell_key(cx + dx, cy + dy);
                let Some(bucket) = self.grid.get(&key) else {
                    continue;
                };
                for stored in bucket {
                    let entry = &stored.entry;
                    if let Some(entity_id) = entry.entity_id.as_deref() {
                        if !entity_id.is_empty() && options.exclude_entity_ids.contains(entity_id) {
                            continue;
                        }
                    }
                    let r1 = entry.radius_mm;
                    let n1 = entry.normal;
                    let dot = n1.x * n2.x + n1.y * n2.y + n1.z * n2.z;
                    if dot < 0.35 {
                        continue;
                    }
                    let n_avg = normalize_vec3(Some(Vec3::new(
                        n1.x + n2.x,
                        n1.y + n2.y,
                        n1.z + n2.z,
                    )));
                    let vx = pos.x - entry.pos.x;
                    let vy = pos.y - entry.pos.y;
                    let vz = pos.z - entry.pos.z;
                    let d_sq = vx * vx + vy * vy + vz * vz;
                    let d_perp = vx * n_avg.x + vy * n_avg.y + vz * n_avg.z;
                    if d_perp.abs() > 0.22_f64.max(0.75 * (r1 + r2)) {
                        continue;
                    }
                    let d_tan = (d_sq - d_perp * d_perp).max(0.0).sqrt();
                    let tan_threshold = if options.relaxed_protected_packing {
                        0.14_f64.max(0.60 * (r1 + r2))
                    } else {
                        0.24_f64.max(1.10 * (r1 + r2))
                    };
                    if d_tan < tan_threshold {
                        let tan_better = d_tan < best_tan - 1e-12
                            || ((d_tan - best_tan).abs() <= 1e-12
                                && (d_sq < best_d_sq - 1e-12
                                    || ((d_sq - best_d_sq).abs() <= 1e-12
                                        && best.as_ref().map_or(false, |b| {
                                            entry.id.as_str() < b.id.as_str()
                                        }))));
                        if tan_better {
                            best = Some(entry.clone());
                            best_tan = d_tan;
                            best_d_sq = d_sq;
                        }
                    }
                }
            }
        }
        best
    }

    /// Exact port of `registerEntityTips`: remove previously registered tips
    /// for the entity id first, then insert this entity's contact endpoints.
    pub fn register_entity_json(
        &mut self,
        type_id: &str,
        entity: &Value,
        default_tip_mm: f64,
    ) {
        if !entity.is_object() {
            return;
        }
        if let Some(id) = entity.get("id").and_then(Value::as_str) {
            self.remove_by_entity_id(id);
        }
        for entry in extract_entity_tip_entries(type_id, entity, default_tip_mm, false) {
            self.insert(entry);
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct ContactEndpoint {
    pub end: &'static str,
    pub kind: &'static str,
    pub field: &'static str,
}

/// Mirror of `contactEndpointsFor(typeId)`: lower end first.
pub fn contact_endpoints_for(type_id: &str) -> &'static [ContactEndpoint] {
    const TRUNK: &[ContactEndpoint] = &[ContactEndpoint {
        end: "upper",
        kind: "cone",
        field: "contactCone",
    }];
    const TWIG: &[ContactEndpoint] = &[
        ContactEndpoint {
            end: "lower",
            kind: "disk",
            field: "contactDiskA",
        },
        ContactEndpoint {
            end: "upper",
            kind: "disk",
            field: "contactDiskB",
        },
    ];
    const STICK: &[ContactEndpoint] = &[
        ContactEndpoint {
            end: "lower",
            kind: "cone",
            field: "contactConeA",
        },
        ContactEndpoint {
            end: "upper",
            kind: "cone",
            field: "contactConeB",
        },
    ];
    match type_id {
        "trunk" | "branch" | "leaf" | "stump" => TRUNK,
        "twig" => TWIG,
        "stick" => STICK,
        _ => &[],
    }
}

fn json_vec3(value: &Value) -> Option<Vec3> {
    if let Some(object) = value.as_object() {
        let x = object.get("x")?.as_f64()?;
        let y = object.get("y")?.as_f64()?;
        let z = object.get("z")?.as_f64()?;
        return Some(Vec3::new(x, y, z));
    }
    if let Some(array) = value.as_array() {
        if array.len() >= 3 {
            let x = array[0].as_f64()?;
            let y = array[1].as_f64()?;
            let z = array[2].as_f64()?;
            return Some(Vec3::new(x, y, z));
        }
    }
    None
}

/// `value ?? fallback`: missing and JSON null both fall through.
fn nullish<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    match value.get(key) {
        None | Some(Value::Null) => None,
        Some(other) => Some(other),
    }
}

/// Exact port of `extractEntityTipEntries`.
pub fn extract_entity_tip_entries(
    type_id: &str,
    entity: &Value,
    default_tip_mm: f64,
    is_pre_existing: bool,
) -> Vec<PlacedTipEntry> {
    if !entity.is_object() {
        return Vec::new();
    }
    let Some(entity_id) = entity.get("id").and_then(Value::as_str) else {
        return Vec::new();
    };
    let origin = entity
        .get("origin")
        .and_then(Value::as_str)
        .map(str::to_string);

    let mut entries = Vec::new();
    for endpoint in contact_endpoints_for(type_id) {
        let Some(contact) = entity.get(endpoint.field) else {
            continue;
        };
        if !contact.is_object() {
            continue;
        }
        let Some(pos) = contact.get("pos").and_then(json_vec3) else {
            continue;
        };
        if !is_finite_vec3(pos) {
            continue;
        }
        let (normal, dia_mm): (Option<&Value>, Option<f64>) = if endpoint.kind == "cone" {
            let normal_value = nullish(contact, "surfaceNormal").or_else(|| nullish(contact, "normal"));
            let profile = nullish(contact, "profile");
            let dia = profile.and_then(|profile| {
                nullish(profile, "contactDiameterMm")
                    .or_else(|| nullish(profile, "maxContactDiameterMm"))
                    .and_then(Value::as_f64)
            });
            (normal_value, dia)
        } else {
            let normal_value = nullish(contact, "surfaceNormal").or_else(|| nullish(contact, "coneAxis"));
            let dia = nullish(contact, "contactDiameterMm").and_then(|value| {
                if value.is_number() {
                    value.as_f64()
                } else {
                    None
                }
            });
            (normal_value, dia)
        };
        let normal = normal_vec3(normal);
        let effective_dia = match dia_mm {
            Some(dia) if dia.is_finite() && dia > 0.0 => dia,
            _ => default_tip_mm,
        };
        entries.push(PlacedTipEntry {
            id: format!("{entity_id}:{}", endpoint.field),
            entity_id: Some(entity_id.to_string()),
            kind: type_id.to_string(),
            pos,
            normal: normalize_vec3(normal),
            radius_mm: 0.01_f64.max(effective_dia * 0.5),
            origin: origin.clone(),
            is_pre_existing,
        });
    }
    entries
}

type NormalValue = Option<Vec3>;

fn normal_vec3(value: Option<&Value>) -> NormalValue {
    value.and_then(|value| json_vec3(value))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn entry(id: &str, entity_id: &str, pos: Vec3, radius: f64) -> PlacedTipEntry {
        PlacedTipEntry {
            id: id.to_string(),
            entity_id: Some(entity_id.to_string()),
            kind: "leaf".to_string(),
            pos,
            normal: Vec3::new(0.0, 0.0, 1.0),
            radius_mm: radius,
            origin: None,
            is_pre_existing: false,
        }
    }

    #[test]
    fn conflict_tie_break_prefers_smaller_id() {
        let mut index = TipSpatialIndex::new();
        index.insert(entry("e:contactCone", "e", Vec3::new(1.0, 1.0, 0.0), 0.3));
        index.insert(entry("a:contactCone", "a", Vec3::new(1.0, 1.0, 0.0), 0.3));
        let hit = index
            .find_conflict(
                Vec3::new(1.0, 1.0, 0.0),
                Vec3::new(0.0, 0.0, 1.0),
                0.1,
                &TipConflictOptions::default(),
            )
            .expect("conflict");
        assert_eq!(hit.id, "a:contactCone");
    }

    #[test]
    fn conflict_relaxed_packing_and_exclude() {
        let mut index = TipSpatialIndex::new();
        index.insert(entry("x:contactCone", "x", Vec3::new(0.0, 0.0, 0.0), 0.4));
        let query_pos = Vec3::new(0.4, 0.0, 0.0);
        let query_normal = Vec3::new(0.0, 0.0, 1.0);
        assert!(index
            .find_conflict(query_pos, query_normal, 0.1, &TipConflictOptions::default())
            .is_some());
        let relaxed = TipConflictOptions {
            relaxed_protected_packing: true,
            ..Default::default()
        };
        assert!(index
            .find_conflict(query_pos, query_normal, 0.1, &relaxed)
            .is_none());
        let mut excluded = TipConflictOptions::default();
        excluded.exclude_entity_ids.insert("x".to_string());
        assert!(index
            .find_conflict(query_pos, query_normal, 0.1, &excluded)
            .is_none());
        let mut colocated = TipConflictOptions::default();
        colocated.allow_colocated_brace = true;
        assert!(index
            .find_conflict(query_pos, query_normal, 0.1, &colocated)
            .is_none());
    }

    #[test]
    fn remove_by_entity_id_clears_tips_and_recomputes_max() {
        let mut index = TipSpatialIndex::new();
        index.insert(entry("x:contactCone", "x", Vec3::new(0.0, 0.0, 0.0), 0.4));
        index.insert(entry("y:contactCone", "y", Vec3::new(8.0, 8.0, 0.0), 0.2));
        assert_eq!(index.size(), 2);
        assert_eq!(index.max_radius_mm(), 0.4);
        assert!(index.remove_by_entity_id("x"));
        assert!(!index.remove_by_entity_id("x"));
        assert_eq!(index.size(), 1);
        assert_eq!(index.max_radius_mm(), 0.2);
        assert!(index
            .find_conflict(
                Vec3::new(0.0, 0.0, 0.0),
                Vec3::new(0.0, 0.0, 1.0),
                0.1,
                &TipConflictOptions::default(),
            )
            .is_none());
    }

    #[test]
    fn register_entity_json_uses_cone_and_disk_fields() {
        let mut index = TipSpatialIndex::new();
        let leaf = json!({
            "id": "leaf-1",
            "typeId": "leaf",
            "modelId": "m",
            "contactCone": {
                "pos": {"x": 1.0, "y": 2.0, "z": 3.0},
                "normal": {"x": 0.0, "y": 0.0, "z": -1.0},
                "surfaceNormal": {"x": 0.0, "y": 0.0, "z": 2.0},
                "profile": {"bodyDiameterMm": 1.0, "contactDiameterMm": 0.6}
            }
        });
        index.register_entity_json("leaf", &leaf, 0.28);
        assert_eq!(index.size(), 1);
        let hit = index
            .find_conflict(
                Vec3::new(1.0, 2.0, 3.0),
                Vec3::new(0.0, 0.0, 1.0),
                0.05,
                &TipConflictOptions::default(),
            )
            .expect("tip registered");
        assert_eq!(hit.id, "leaf-1:contactCone");
        assert!((hit.radius_mm - 0.3).abs() < 1e-12);
        assert!((hit.normal.z - 1.0).abs() < 1e-12);
        // Missing diameter falls back to the default tip diameter.
        let leaf_default = json!({
            "id": "leaf-2",
            "contactCone": {
                "pos": {"x": 5.0, "y": 5.0, "z": 0.0},
                "normal": {"x": 0.0, "y": 0.0, "z": -1.0}
            }
        });
        index.register_entity_json("leaf", &leaf_default, 0.28);
        let hit = index
            .find_conflict(
                Vec3::new(5.0, 5.0, 0.0),
                Vec3::new(0.0, 0.0, -1.0),
                0.05,
                &TipConflictOptions::default(),
            )
            .expect("default tip");
        assert!((hit.radius_mm - 0.14).abs() < 1e-12);
        // Re-registering replaces the previous tips of the same entity.
        index.register_entity_json("leaf", &leaf_default, 0.28);
        assert_eq!(index.size(), 2);
    }
}
