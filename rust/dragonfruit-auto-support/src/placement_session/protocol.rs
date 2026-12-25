//! JSON protocol types for the persistent native placement session.
//!
//! Request/response messages are UTF-8 JSON objects. Entities emitted in
//! deltas match the TypeScript `types.ts` shapes so the JS draft applies them
//! verbatim. Input vectors accept both `[x, y, z]` arrays and `{x, y, z}`
//! objects; output vectors serialize as `{x, y, z}`.

use std::fmt;
use std::ops::{Add, Mul, Sub};

use serde::de::{self, MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize, Serializer};

/// `f64` 3-vector matching the JS `Vec3` number semantics.
#[derive(Clone, Copy, Debug, PartialEq, Default)]
pub struct Vec3 {
    pub x: f64,
    pub y: f64,
    pub z: f64,
}

impl Vec3 {
    #[inline]
    pub const fn new(x: f64, y: f64, z: f64) -> Self {
        Self { x, y, z }
    }

    #[inline]
    pub fn zero() -> Self {
        Self::new(0.0, 0.0, 0.0)
    }

    #[inline]
    pub fn dot(self, other: Self) -> f64 {
        self.x * other.x + self.y * other.y + self.z * other.z
    }

    #[inline]
    pub fn cross(self, other: Self) -> Self {
        Self::new(
            self.y * other.z - self.z * other.y,
            self.z * other.x - self.x * other.z,
            self.x * other.y - self.y * other.x,
        )
    }

    #[inline]
    pub fn len_sq(self) -> f64 {
        self.dot(self)
    }

    #[inline]
    pub fn len(self) -> f64 {
        self.len_sq().sqrt()
    }

    /// `Math.hypot(x, y, z)` has overflow-safe scaling; coordinates here are
    /// millimetres, so the plain Euclidean norm is identical for every value
    /// the planner produces.
    #[inline]
    pub fn hypot(self) -> f64 {
        self.len()
    }

    #[inline]
    pub fn distance(self, other: Self) -> f64 {
        self.sub(other).len()
    }

    #[inline]
    pub fn normalized(self, fallback: Self) -> Self {
        let len_sq = self.len_sq();
        if len_sq < 1e-12 {
            let fallback_len = fallback.len();
            if fallback_len > 0.0 {
                return fallback.scale(1.0 / fallback_len);
            }
            return Self::new(0.0, 0.0, 1.0);
        }
        let inv = 1.0 / len_sq.sqrt();
        self.scale(inv)
    }

    #[inline]
    pub fn scale(self, s: f64) -> Self {
        Self::new(self.x * s, self.y * s, self.z * s)
    }

    #[inline]
    pub fn to_array(self) -> [f64; 3] {
        [self.x, self.y, self.z]
    }

    #[inline]
    pub fn from_array(values: [f64; 3]) -> Self {
        Self::new(values[0], values[1], values[2])
    }
}

impl Add for Vec3 {
    type Output = Vec3;
    #[inline]
    fn add(self, rhs: Vec3) -> Vec3 {
        Vec3::new(self.x + rhs.x, self.y + rhs.y, self.z + rhs.z)
    }
}

impl Sub for Vec3 {
    type Output = Vec3;
    #[inline]
    fn sub(self, rhs: Vec3) -> Vec3 {
        Vec3::new(self.x - rhs.x, self.y - rhs.y, self.z - rhs.z)
    }
}

impl Mul<f64> for Vec3 {
    type Output = Vec3;
    #[inline]
    fn mul(self, rhs: f64) -> Vec3 {
        Vec3::new(self.x * rhs, self.y * rhs, self.z * rhs)
    }
}

impl Serialize for Vec3 {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeStruct;
        let mut state = serializer.serialize_struct("Vec3", 3)?;
        state.serialize_field("x", &self.x)?;
        state.serialize_field("y", &self.y)?;
        state.serialize_field("z", &self.z)?;
        state.end()
    }
}

impl<'de> Deserialize<'de> for Vec3 {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Vec3Visitor;

        impl<'de> Visitor<'de> for Vec3Visitor {
            type Value = Vec3;

            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("a 3-vector [x, y, z] or {x, y, z}")
            }

            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Vec3, A::Error> {
                let x: f64 = seq
                    .next_element()?
                    .ok_or_else(|| de::Error::invalid_length(0, &self))?;
                let y: f64 = seq
                    .next_element()?
                    .ok_or_else(|| de::Error::invalid_length(1, &self))?;
                let z: f64 = seq
                    .next_element()?
                    .ok_or_else(|| de::Error::invalid_length(2, &self))?;
                Ok(Vec3::new(x, y, z))
            }

            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Vec3, A::Error> {
                let mut x: Option<f64> = None;
                let mut y: Option<f64> = None;
                let mut z: Option<f64> = None;
                while let Some(key) = map.next_key::<String>()? {
                    match key.as_str() {
                        "x" => x = Some(map.next_value()?),
                        "y" => y = Some(map.next_value()?),
                        "z" => z = Some(map.next_value()?),
                        _ => {
                            let _: de::IgnoredAny = map.next_value()?;
                        }
                    }
                }
                Ok(Vec3::new(
                    x.ok_or_else(|| de::Error::missing_field("x"))?,
                    y.ok_or_else(|| de::Error::missing_field("y"))?,
                    z.ok_or_else(|| de::Error::missing_field("z"))?,
                ))
            }
        }

        deserializer.deserialize_any(Vec3Visitor)
    }
}

/// Request/response status codes.
pub const STATUS_OK: u32 = 0;
pub const STATUS_SESSION: u32 = 1;
pub const STATUS_BAD_REQUEST: u32 = 2;
pub const STATUS_GEOMETRY: u32 = 3;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct LeafCapAnchorDto {
    pub n_mean: Vec3,
    pub base_normal: Vec3,
    pub theta_spread_rad: f64,
    pub rim_slack_rad: f64,
    pub theta_cap_rad: f64,
    pub cone_angle_limit_rad: f64,
    pub is_concave: bool,
    pub downward_tri_count: u32,
    pub tip_pos: Vec3,
}

#[derive(Clone, Debug, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SupportTipProfile {
    #[serde(rename = "type", default, skip_serializing_if = "Option::is_none")]
    pub profile_type: Option<String>,
    #[serde(default)]
    pub contact_diameter_mm: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_contact_diameter_mm: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_body_diameter_mm: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_safe_penetration_mm: Option<f64>,
    #[serde(default)]
    pub body_diameter_mm: f64,
    #[serde(default)]
    pub length_mm: f64,
    #[serde(default)]
    pub penetration_mm: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disk_thickness_mm: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_standoff_mm: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub standoff_angle_threshold: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sphere_radius_ratio: Option<f64>,
}

impl SupportTipProfile {
    pub fn is_disk(&self) -> bool {
        self.profile_type.as_deref() == Some("disk")
    }

    pub fn is_sphere(&self) -> bool {
        self.profile_type.as_deref() == Some("sphere")
    }
}

#[derive(Clone, Debug, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContactConeEntity {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub pos: Vec3,
    #[serde(default = "fallback_cone_normal")]
    pub normal: Vec3,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub surface_normal: Option<Vec3>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cap_anchor: Option<LeafCapAnchorDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disk_length_override: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub placement_surface: Option<String>,
    #[serde(default)]
    pub profile: SupportTipProfile,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub socket_joint_id: Option<String>,
}

fn fallback_cone_normal() -> Vec3 {
    Vec3::new(0.0, 0.0, -1.0)
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JointEntity {
    pub id: String,
    pub pos: Vec3,
    #[serde(default)]
    pub diameter: f64,
}

#[derive(Clone, Debug, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SegmentEntity {
    pub id: String,
    #[serde(default)]
    pub diameter: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bottom_joint: Option<JointEntity>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub top_joint: Option<JointEntity>,
    #[serde(rename = "type", default, skip_serializing_if = "Option::is_none")]
    pub segment_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub control_point1: Option<Vec3>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub control_point2: Option<Vec3>,
}

#[derive(Clone, Debug, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RootEntity {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(default)]
    pub pos: Vec3,
    #[serde(default)]
    pub disk_height: f64,
    #[serde(default)]
    pub cone_height: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diameter: Option<f64>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnotEntity {
    pub id: String,
    pub parent_shaft_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub t: Option<f64>,
    pub pos: Vec3,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diameter: Option<f64>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostEntity {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub type_id: Option<String>,
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generated_by: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_knot_id: Option<String>,
    #[serde(default)]
    pub segments: Vec<SegmentEntity>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub contact_cone: Option<ContactConeEntity>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settings_code_hex: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostsSnapshotDto {
    #[serde(default)]
    pub trunk: Vec<HostEntity>,
    #[serde(default)]
    pub branch: Vec<HostEntity>,
    #[serde(default)]
    pub stick: Vec<HostEntity>,
    #[serde(default)]
    pub twig: Vec<HostEntity>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LeafEntity {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub type_id: Option<String>,
    pub id: String,
    #[serde(default)]
    pub model_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generated_by: Option<String>,
    pub parent_knot_id: String,
    pub contact_cone: ContactConeEntity,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settings_code_hex: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BraceEntity {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generated_by: Option<String>,
    pub start_knot_id: String,
    pub end_knot_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile: Option<BraceProfileDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub debug_section: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BraceProfileDto {
    #[serde(default)]
    pub diameter: f64,
}

#[derive(Clone, Debug, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KickstandEntity {
    pub id: String,
    #[serde(rename = "typeId", default, skip_serializing_if = "Option::is_none")]
    pub type_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generated_by: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_knot_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_segment_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root_id: Option<String>,
    #[serde(default)]
    pub segments: Vec<SegmentEntity>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_min_t: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile: Option<KickstandProfileDto>,
}

#[derive(Clone, Debug, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KickstandProfileDto {
    #[serde(default)]
    pub body_diameter_mm: f64,
    #[serde(default)]
    pub terminal_start_diameter_mm: f64,
    #[serde(default)]
    pub terminal_end_diameter_mm: f64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftSnapshotDto {
    #[serde(default)]
    pub roots: Vec<RootEntity>,
    #[serde(default)]
    pub knots: Vec<KnotEntity>,
    #[serde(default)]
    pub hosts: HostsSnapshotDto,
    #[serde(default)]
    pub leaves: Vec<LeafEntity>,
    #[serde(default)]
    pub braces: Vec<BraceEntity>,
    #[serde(default)]
    pub kickstands: Vec<KickstandEntity>,
}

/// Per-point sizing override stored on a delta op so JS can stamp the exact
/// `settingsCodeHex` the JS builder would have produced.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SizingOverridesDto {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shaft_diameter_mm: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tip_contact_diameter_mm: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tip_body_diameter_mm: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tip_length_mm: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tip_penetration_mm: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub roots_diameter_mm: Option<f64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeltaOpDto {
    pub kind: String,
    #[serde(default)]
    pub collection_key: Option<String>,
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub type_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entity: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settings_override: Option<SizingOverridesDto>,
}

impl DeltaOpDto {
    pub fn remove_entity(collection_key: &str, id: &str) -> Self {
        let type_id = match collection_key {
            "leaves" => Some("leaf"),
            "branches" => Some("branch"),
            "trunks" => Some("trunk"),
            "sticks" => Some("stick"),
            "twigs" => Some("twig"),
            "braces" => Some("brace"),
            "kickstands" => Some("kickstand"),
            _ => None,
        };
        Self {
            kind: "removeEntity".into(),
            collection_key: Some(collection_key.into()),
            id: id.into(),
            type_id: type_id.map(str::to_string),
            entity: None,
            settings_override: None,
        }
    }

    pub fn remove_primitive(collection_key: &str, id: &str) -> Self {
        Self {
            kind: "removePrimitive".into(),
            collection_key: Some(collection_key.into()),
            id: id.into(),
            type_id: None,
            entity: None,
            settings_override: None,
        }
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftDeltaDto {
    pub version: u64,
    #[serde(default)]
    pub ops: Vec<DeltaOpDto>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoSettingsBandDto {
    pub shaft_diameter_mm: f64,
    pub tip_contact_diameter_mm: f64,
    pub tip_length_mm: f64,
    pub tip_penetration_mm: f64,
    pub root_diameter_mm: f64,
}

/// `rescueSpanOverrideMm`: absent falls back to derived reach; explicit `null`
/// means `Number.POSITIVE_INFINITY`; a number is used verbatim.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum RescueSpanOverride {
    Absent,
    Infinity,
    Finite(f64),
}

impl Default for RescueSpanOverride {
    fn default() -> Self {
        Self::Absent
    }
}

impl<'de> Deserialize<'de> for RescueSpanOverride {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = Option::<f64>::deserialize(deserializer)?;
        Ok(match value {
            None => RescueSpanOverride::Infinity,
            Some(v) if v.is_infinite() && v > 0.0 => RescueSpanOverride::Infinity,
            Some(v) => RescueSpanOverride::Finite(v),
        })
    }
}

impl Serialize for RescueSpanOverride {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            RescueSpanOverride::Absent => serializer.serialize_none(),
            RescueSpanOverride::Infinity => serializer.serialize_none(),
            RescueSpanOverride::Finite(v) => serializer.serialize_f64(*v),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FanShaftPointDto {
    pub host_type_id: String,
    pub host_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub segment_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub t: Option<f64>,
    pub pos: Vec3,
    pub diameter: f64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TipOptionsDto {
    #[serde(default)]
    pub tip_index: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exclude_entity_ids: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exclude_candidate_host_ids: Option<Vec<String>>,
    #[serde(default)]
    pub allow_colocated_brace: bool,
    #[serde(default)]
    pub relaxed_protected_packing: bool,
    #[serde(default)]
    pub defer_tip_index_update: bool,
    #[serde(default)]
    pub allow_supersede: Option<bool>,
    #[serde(default)]
    pub pre_resolved_tip: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pre_resolved_normal: Option<Vec3>,
    #[serde(default)]
    pub skip_surface_raycast: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub min_knot_z: Option<f64>,
    #[serde(default)]
    pub reject_non_leaf: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_accepted_span_mm: Option<f64>,
    #[serde(default)]
    pub validate_leaf_frustum: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FanPlaceJobDto {
    pub model_id: String,
    pub target: Vec3,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tip_normal: Option<Vec3>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tip_diameter_mm: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shaft_points: Option<Vec<FanShaftPointDto>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shaft_pool_radius_mm: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preferred_host_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback_shaft_pool_radius_mm: Option<f64>,
    #[serde(default)]
    pub include_branches: bool,
    #[serde(default)]
    pub grid_host_ids: Vec<String>,
    pub knot_id_prefix: String,
    pub fan_radius_mm: f64,
    pub grid_host_fan_radius_mm: f64,
    pub max_angle_deg: f64,
    pub max_attachments: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_order: Option<String>,
    #[serde(default, deserialize_with = "deserialize_rescue_span_field")]
    pub rescue_span_override_mm: RescueSpanOverride,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exclude_host_ids: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exclude_member_id: Option<String>,
    pub auto_settings_band: AutoSettingsBandDto,
    #[serde(default)]
    pub leaf_cap_orbit: bool,
    #[serde(default)]
    pub leaf_rim_slack_deg: f64,
    #[serde(default)]
    pub edge_safeguards: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub normal_synthesis_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub member_host_shaft_ratio: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tip_options: Option<TipOptionsDto>,
}

fn deserialize_rescue_span_field<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<RescueSpanOverride, D::Error> {
    let value = Option::<serde_json::Value>::deserialize(deserializer)?;
    match value {
        None => Ok(RescueSpanOverride::Absent),
        Some(serde_json::Value::Null) => Ok(RescueSpanOverride::Infinity),
        Some(serde_json::Value::Number(number)) => number
            .as_f64()
            .map(|v| {
                if v.is_infinite() && v > 0.0 {
                    RescueSpanOverride::Infinity
                } else {
                    RescueSpanOverride::Finite(v)
                }
            })
            .ok_or_else(|| de::Error::custom("rescueSpanOverrideMm must be a finite number or null")),
        Some(_) => Err(de::Error::custom(
            "rescueSpanOverrideMm must be a number or null",
        )),
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FanPlaceResultDto {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_type_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entity_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dist_mm: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub angle_deg: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nearest_host_mm: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nearest_steep_mm: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub steep_angle_deg: Option<f64>,
}

impl FanPlaceResultDto {
    pub fn refusal(reason: &str) -> Self {
        Self {
            ok: false,
            kind: None,
            host_type_id: None,
            host_id: None,
            entity_id: None,
            dist_mm: None,
            angle_deg: None,
            reason: Some(reason.to_string()),
            nearest_host_mm: None,
            nearest_steep_mm: None,
            steep_angle_deg: None,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RootMergeOptionsDto {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_root_distance_mm: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_shaft_distance_mm: Option<f64>,
    pub max_angle_deg: f64,
    pub max_attachments: f64,
    pub fan_radius_mm: f64,
    pub grid_host_fan_radius_mm: f64,
    #[serde(default)]
    pub grid_host_ids: Vec<String>,
    #[serde(default)]
    pub preserve_grid_columns: bool,
    #[serde(default)]
    pub preserve_manual: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub world_grid_spacing_mm: Option<f64>,
    pub auto_settings_band: AutoSettingsBandDto,
    #[serde(default)]
    pub leaf_cap_orbit: bool,
    #[serde(default)]
    pub leaf_rim_slack_deg: f64,
    #[serde(default)]
    pub edge_safeguards: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub normal_synthesis_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub member_host_shaft_ratio: Option<f64>,
    #[serde(default)]
    pub use_tip_index: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blocked_triangle_indices: Option<Vec<u32>>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RootMergeResponseDto {
    pub status: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub merged: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub merged_trunk_ids: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub refusals: Option<serde_json::Map<String, serde_json::Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delta: Option<DraftDeltaDto>,
}

// ---------------------------------------------------------------------------
// Whole-phase session op DTOs (rehost, cross-repair, consolidation)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RehostLongLeavesOptionsDto {
    #[serde(default)]
    pub preserve_manual: bool,
    pub rehost_radius_mm: f64,
    #[serde(default = "default_min_span_to_consider_mm")]
    pub min_span_to_consider_mm: f64,
    #[serde(default = "default_min_span_reduction_mm")]
    pub min_span_reduction_mm: f64,
    pub max_angle_deg: f64,
    pub max_attachments: f64,
    #[serde(default)]
    pub grid_host_ids: Vec<String>,
    pub auto_settings_band: AutoSettingsBandDto,
    #[serde(default)]
    pub leaf_cap_orbit: bool,
    #[serde(default)]
    pub leaf_rim_slack_deg: f64,
    #[serde(default)]
    pub edge_safeguards: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub normal_synthesis_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub member_host_shaft_ratio: Option<f64>,
    #[serde(default)]
    pub use_tip_index: bool,
}

fn default_min_span_to_consider_mm() -> f64 {
    3.2
}

fn default_min_span_reduction_mm() -> f64 {
    0.5
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RehostReplacementDto {
    pub old_id: String,
    pub new_kind: String,
    pub new_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CrossOrphanInputDto {
    pub id: String,
    pub kind: String,
    #[serde(default)]
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub knot_id: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveCrossOrphansOptionsDto {
    pub orphans: Vec<CrossOrphanInputDto>,
    #[serde(default)]
    pub preserve_manual: bool,
    pub cross_rehost_radius_mm: f64,
    pub cross_max_angle_deg: f64,
    pub max_attachments: f64,
    #[serde(default)]
    pub grid_host_ids: Vec<String>,
    pub auto_settings_band: AutoSettingsBandDto,
    #[serde(default)]
    pub leaf_cap_orbit: bool,
    #[serde(default)]
    pub leaf_rim_slack_deg: f64,
    #[serde(default)]
    pub edge_safeguards: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub normal_synthesis_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub member_host_shaft_ratio: Option<f64>,
    #[serde(default)]
    pub use_tip_index: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CrossOrphanContactDto {
    pub id: String,
    pub kind: String,
    pub tip_pos: Vec3,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tip_normal: Option<Vec3>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tip_diameter_mm: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub knot_id: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CrossOrphanResolvedDto {
    pub old_id: String,
    pub new_kind: String,
    pub new_id: String,
    pub contact: CrossOrphanContactDto,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsolidateTrunkCandidateDto {
    pub host_id: String,
    pub host_type_id: String,
    pub origin_kind: String,
    pub host_con_radius_mm: f64,
    pub host_max_chunk: f64,
    pub consolidated_origin: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsolidateTrunksOptionsDto {
    pub candidates: Vec<ConsolidateTrunkCandidateDto>,
    pub con_fan_radius_mm: f64,
    pub con_fan_max_angle_deg: f64,
    #[serde(default)]
    pub grid_host_ids: Vec<String>,
    pub auto_settings_band: AutoSettingsBandDto,
    #[serde(default)]
    pub leaf_cap_orbit: bool,
    #[serde(default)]
    pub leaf_rim_slack_deg: f64,
    #[serde(default)]
    pub edge_safeguards: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub normal_synthesis_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub member_host_shaft_ratio: Option<f64>,
    #[serde(default)]
    pub use_tip_index: bool,
    #[serde(default = "default_consolidation_passes")]
    pub max_passes: u32,
}

fn default_consolidation_passes() -> u32 {
    3
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsolidateConvertedDto {
    pub host_id: String,
    pub host_type_id: String,
    pub origin_kind: String,
    pub new_kind: String,
    pub new_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsolidateFailedDto {
    pub host_id: String,
    pub host_type_id: String,
    pub origin_kind: String,
    pub consolidated_origin: String,
    pub reason: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrphanInfoDto {
    pub id: String,
    pub kind: String,
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub knot_id: Option<String>,
    pub detail: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_culled: Option<bool>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StressBraceRequestDto {
    pub a_entity_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub b_entity_id: Option<String>,
    pub at_z_mm: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub near: Option<Vec3>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_span_mm: Option<f64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddStressBracesOptionsDto {
    pub requests: Vec<StressBraceRequestDto>,
    pub brace_diameter_mm: f64,
    pub max_brace_length_mm: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed_model_ids: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub brace_max_z: Option<f64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoBracingSettingsDto {
    pub brace_diameter_mm: f64,
    pub initial_pattern: String,
    pub initial_distance_mm: f64,
    pub repeating_pattern: String,
    pub pattern_interval_mm: f64,
    pub seed_spacing_mm: f64,
    pub seed_jitter_mm: f64,
    pub max_brace_length_mm: f64,
    #[serde(default = "default_true")]
    pub remove_existing_bracing: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoBracingGridDto {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub spacing_mm: f64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoBracingOptionsDto {
    #[serde(default)]
    pub model_id: Option<String>,
    #[serde(default)]
    pub grid: Option<AutoBracingGridDto>,
    #[serde(default)]
    pub brace_max_z: Option<f64>,
    #[serde(default)]
    pub root_diameter_mm: Option<f64>,
    #[serde(default)]
    pub root_disk_height_mm: Option<f64>,
    #[serde(default)]
    pub root_cone_height_mm: Option<f64>,
}
