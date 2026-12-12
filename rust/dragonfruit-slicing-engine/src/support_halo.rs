//! Support Halo calibration, read from `src/config/supportHalo.json`.
//!
//! The app and both CLIs read the same file (`src/features/slicing/supportHalo.ts`),
//! so the defaults a job falls back to and the bounds it is held to cannot drift
//! from the ones the UI shows. Change a value in the JSON, not here.

use serde::Deserialize;
use std::sync::OnceLock;

const CALIBRATION_JSON: &str = include_str!("../../../src/config/supportHalo.json");

/// A numeric halo setting: its default and the range it is clamped to.
#[derive(Debug, Clone, Copy, Deserialize)]
pub struct HaloBound {
    pub default: f32,
    pub min: f32,
    pub max: f32,
}

impl HaloBound {
    /// `value` held to the range; a non-finite value takes the default.
    pub fn clamp(&self, value: f32) -> f32 {
        if value.is_finite() {
            value.clamp(self.min, self.max)
        } else {
            self.default
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SupportHaloCalibration {
    pub radius_mm: HaloBound,
    pub inverse_scale_percent: HaloBound,
    pub max_intensity_percent: HaloBound,
    pub max_tip_diameter_mm: HaloBound,
    pub profile: String,
    pub scope: String,
}

/// The calibration embedded at compile time. The file is part of this
/// repository and checked by the test below, so a parse failure is a build bug.
pub fn calibration() -> &'static SupportHaloCalibration {
    static CALIBRATION: OnceLock<SupportHaloCalibration> = OnceLock::new();
    CALIBRATION.get_or_init(|| {
        serde_json::from_str(CALIBRATION_JSON).expect("src/config/supportHalo.json is valid")
    })
}

pub fn default_radius_mm() -> f32 {
    calibration().radius_mm.default
}

pub fn default_inverse_scale_percent() -> f32 {
    calibration().inverse_scale_percent.default
}

pub fn default_max_intensity_percent() -> f32 {
    calibration().max_intensity_percent.default
}

pub fn default_max_tip_diameter_mm() -> f32 {
    calibration().max_tip_diameter_mm.default
}

pub fn default_profile() -> String {
    calibration().profile.clone()
}

pub fn default_scope() -> String {
    calibration().scope.clone()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn calibration_parses_and_each_default_is_inside_its_bounds() {
        let c = calibration();
        for (name, bound) in [
            ("radiusMm", c.radius_mm),
            ("inverseScalePercent", c.inverse_scale_percent),
            ("maxIntensityPercent", c.max_intensity_percent),
            ("maxTipDiameterMm", c.max_tip_diameter_mm),
        ] {
            assert!(
                bound.min <= bound.default && bound.default <= bound.max,
                "{name}: {bound:?}"
            );
        }
    }

    #[test]
    fn clamp_holds_to_the_range_and_replaces_non_finite_values() {
        let bound = calibration().radius_mm;
        assert_eq!(bound.clamp(bound.max + 1.0), bound.max);
        assert_eq!(bound.clamp(bound.min - 1.0), bound.min);
        assert_eq!(bound.clamp(f32::NAN), bound.default);
    }
}
