//! Numeric settings snapshot resolved on the JS side for one placement run.
//!
//! Every value is the exact number the JS kernels read (`getSettings()` /
//! `resolveEffectiveAutoNormalSynthesis` / factory constraints). The Rust
//! kernels never re-derive a setting from defaults unless a caller omitted the
//! whole document.

use serde::{Deserialize, Serialize};

fn d_zero() -> f64 {
    0.0
}
fn d_one() -> f64 {
    1.0
}
fn d_true() -> bool {
    true
}
fn d_mode() -> String {
    "bisector".into()
}
fn d_normal() -> String {
    "normal".into()
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SessionSettings {
    pub shaft_diameter_mm: f64,
    pub tip_contact_diameter_mm: f64,
    pub tip_body_diameter_mm: f64,
    pub tip_length_mm: f64,
    pub tip_penetration_mm: f64,
    pub roots_diameter_mm: f64,
    pub roots_disk_height_mm: f64,
    pub roots_cone_height_mm: f64,
    pub tip_cone_angle_mode: String,
    pub tip_adaptive_cone_angle_offset_deg: f64,
    pub member_host_shaft_ratio: f64,
    pub normal_synthesis_mode: String,
    pub leaf_cap_orbit: bool,
    pub leaf_rim_slack_deg: f64,
    pub edge_safeguards: bool,
    pub grid_enabled: bool,
    pub grid_min_branch_angle_deg: f64,
    pub max_member_angle_from_vertical_deg: f64,
    pub normal_sample_radius_scale: Option<f64>,
    pub normal_flat_threshold_deg: Option<f64>,
    pub normal_crease_threshold_deg: Option<f64>,
    pub normal_deadband_scale: Option<f64>,
    pub blocked_triangle_indices: Vec<u32>,
}

impl Default for SessionSettings {
    fn default() -> Self {
        Self {
            shaft_diameter_mm: d_one(),
            tip_contact_diameter_mm: 0.28,
            tip_body_diameter_mm: 1.0,
            tip_length_mm: 2.5,
            tip_penetration_mm: 0.05,
            roots_diameter_mm: 2.4,
            roots_disk_height_mm: 0.4,
            roots_cone_height_mm: 1.2,
            tip_cone_angle_mode: d_normal(),
            tip_adaptive_cone_angle_offset_deg: 30.0,
            member_host_shaft_ratio: 0.7,
            normal_synthesis_mode: d_mode(),
            leaf_cap_orbit: true,
            leaf_rim_slack_deg: d_zero(),
            edge_safeguards: true,
            grid_enabled: true,
            grid_min_branch_angle_deg: 60.0,
            max_member_angle_from_vertical_deg: 30.0,
            normal_sample_radius_scale: None,
            normal_flat_threshold_deg: None,
            normal_crease_threshold_deg: None,
            normal_deadband_scale: None,
            blocked_triangle_indices: Vec::new(),
        }
    }
}

impl SessionSettings {
    pub fn has_blocked_triangles(&self) -> bool {
        !self.blocked_triangle_indices.is_empty()
    }

    pub fn is_blocked_triangle(&self, index: u32) -> bool {
        self.blocked_triangle_indices.contains(&index)
    }
}

#[allow(dead_code)]
fn _assert_default_bool() -> bool {
    d_true()
}
