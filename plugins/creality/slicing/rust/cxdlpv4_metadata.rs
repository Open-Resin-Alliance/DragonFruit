//! Metadata parsing, printer-model resolution, per-layer parameter interpolation,
//! and print-time estimation for Creality CXDLPv4 jobs.

use crate::types::SliceJobV3;
use serde_json::Value;
use std::time::{SystemTime, UNIX_EPOCH};

use super::cxdlpv4_types::{
    Cxdlpv4BuildModel, Cxdlpv4LayerParams, Cxdlpv4TimingModel, DEFAULT_BINARY_THRESHOLD,
    DEFAULT_PRINTER_MODEL, DEFAULT_RESIN_DENSITY_G_ML,
};

fn json_at<'a>(root: &'a Value, path: &[&str]) -> Option<&'a Value> {
    let mut current = root;
    for key in path {
        current = current.get(*key)?;
    }
    Some(current)
}

fn first_f32(root: &Value, paths: &[&[&str]]) -> Option<f32> {
    for path in paths {
        if let Some(v) = json_at(root, path).and_then(Value::as_f64) {
            if v.is_finite() {
                return Some(v as f32);
            }
        }
    }
    None
}

fn first_u32(root: &Value, paths: &[&[&str]]) -> Option<u32> {
    for path in paths {
        if let Some(val) = json_at(root, path) {
            if let Some(v) = val.as_u64() {
                return Some(v.min(u32::MAX as u64) as u32);
            }
            if let Some(v) = val.as_f64() {
                if v.is_finite() && v >= 0.0 {
                    return Some(v.round().min(u32::MAX as f64) as u32);
                }
            }
        }
    }
    None
}

fn first_string(root: &Value, paths: &[&[&str]]) -> Option<String> {
    for path in paths {
        if let Some(s) = json_at(root, path).and_then(Value::as_str) {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

fn round2(v: f32) -> f32 {
    (v * 100.0).round() / 100.0
}

fn pwm_from_percent(pct: f32) -> u16 {
    let clamped = pct.clamp(0.0, 100.0);
    ((clamped / 100.0) * 255.0).round().clamp(0.0, 255.0) as u16
}

pub(super) fn parse_threshold_from_metadata(metadata_json: &str) -> u8 {
    let root: Value = serde_json::from_str(metadata_json).unwrap_or(Value::Null);
    first_u32(
        &root,
        &[
            &["cxdlpv4", "binaryThreshold"],
            &["export", "cxdlpv4", "binaryThreshold"],
        ],
    )
    .map(|v| v.min(255) as u8)
    .unwrap_or(DEFAULT_BINARY_THRESHOLD)
}

fn resolve_printer_model(root: &Value, job: &SliceJobV3) -> String {
    if let Some(explicit) = first_string(
        root,
        &[
            &["cxdlpv4", "printerModel"],
            &["export", "cxdlpv4", "printerModel"],
            &["cxdlpv4", "machineName"],
            &["export", "cxdlpv4", "machineName"],
        ],
    ) {
        return explicit;
    }

    let name = first_string(root, &[&["printer", "name"]])
        .unwrap_or_default()
        .to_ascii_lowercase();
    let id = first_string(root, &[&["printer", "id"]])
        .unwrap_or_default()
        .to_ascii_lowercase();
    let fingerprint = format!("{name} {id}");

    if fingerprint.contains("cl-103l") {
        return "CL-103L".to_string();
    }
    if fingerprint.contains("mage pro") || fingerprint.contains("cl-103") {
        return "CL-103".to_string();
    }
    if (fingerprint.contains("halot mage") || fingerprint.contains("halot-mage"))
        && !fingerprint.contains("mage s")
    {
        return "CL-103L".to_string();
    }
    if fingerprint.contains("mage") && job.source_width_px == 7680 && job.source_height_px == 4320 {
        return "CL-103L".to_string();
    }
    if !name.is_empty() && name.len() <= 64 {
        return first_string(root, &[&["printer", "name"]])
            .unwrap_or_else(|| DEFAULT_PRINTER_MODEL.to_string());
    }

    DEFAULT_PRINTER_MODEL.to_string()
}

fn parse_anti_alias_level(job: &SliceJobV3) -> u32 {
    if !job.produces_grayscale_output() {
        return 1;
    }
    let steps = job.configured_xy_aa_steps() as u32;
    if steps >= 2 {
        steps.clamp(2, 16)
    } else {
        // Blur or 3DAA without explicit Nx supersampling still writes grayscale layers.
        4
    }
}

pub(super) fn parse_timing_model_from_metadata(metadata_json: &str) -> Cxdlpv4TimingModel {
    let root: Value = serde_json::from_str(metadata_json).unwrap_or(Value::Null);

    let settings_mode = first_string(
        &root,
        &[
            &["printer", "settingsMode"],
            &["export", "cxdlpv4", "settingsMode"],
            &["cxdlpv4", "settingsMode"],
        ],
    )
    .unwrap_or_else(|| "twostage".to_string())
    .to_ascii_lowercase();

    let is_simple_mode = settings_mode == "simple";

    let normal_exposure_sec = round2(
        first_f32(
            &root,
            &[
                &["cxdlpv4", "normalExposureSec"],
                &["export", "cxdlpv4", "normalExposureSec"],
                &["material", "normalExposureSec"],
            ],
        )
        .unwrap_or(2.8)
        .max(0.0),
    );

    let bottom_exposure_sec = round2(
        first_f32(
            &root,
            &[
                &["cxdlpv4", "bottomExposureSec"],
                &["export", "cxdlpv4", "bottomExposureSec"],
                &["material", "bottomExposureSec"],
            ],
        )
        .unwrap_or(40.0)
        .max(0.0),
    );

    let bottom_layer_count = first_u32(
        &root,
        &[
            &["cxdlpv4", "bottomLayerCount"],
            &["export", "cxdlpv4", "bottomLayerCount"],
            &["material", "bottomLayerCount"],
        ],
    )
    .unwrap_or(5);

    let transition_layer_count = first_u32(
        &root,
        &[
            &["cxdlpv4", "transitionLayerCount"],
            &["export", "cxdlpv4", "transitionLayerCount"],
            &["material", "transitionLayerCount"],
        ],
    )
    .unwrap_or(8);

    let lift_distance_mm = round2(
        first_f32(
            &root,
            &[
                &["cxdlpv4", "liftDistanceMm"],
                &["export", "cxdlpv4", "liftDistanceMm"],
                &["material", "liftDistanceMm"],
            ],
        )
        .unwrap_or(if is_simple_mode { 7.0 } else { 3.0 })
        .max(0.0),
    );

    let lift_speed_mm_min = round2(
        first_f32(
            &root,
            &[
                &["cxdlpv4", "liftSpeedMmMin"],
                &["export", "cxdlpv4", "liftSpeedMmMin"],
                &["material", "liftSpeedMmMin"],
            ],
        )
        .unwrap_or(60.0)
        .max(1.0),
    );

    let retract_speed_mm_min = round2(
        first_f32(
            &root,
            &[
                &["cxdlpv4", "retractSpeedMmMin"],
                &["export", "cxdlpv4", "retractSpeedMmMin"],
                &["material", "retractSpeedMmMin"],
            ],
        )
        .unwrap_or(if is_simple_mode { 150.0 } else { 180.0 })
        .max(1.0),
    );

    let bottom_lift_distance_mm = round2(
        first_f32(
            &root,
            &[
                &["cxdlpv4", "bottomLiftDistanceMm"],
                &["export", "cxdlpv4", "bottomLiftDistanceMm"],
                &["material", "bottomLiftDistanceMm"],
            ],
        )
        .unwrap_or(lift_distance_mm)
        .max(0.0),
    );

    let bottom_lift_speed_mm_min = round2(
        first_f32(
            &root,
            &[
                &["cxdlpv4", "bottomLiftSpeedMmMin"],
                &["export", "cxdlpv4", "bottomLiftSpeedMmMin"],
                &["material", "bottomLiftSpeedMmMin"],
            ],
        )
        .unwrap_or(45.0)
        .max(1.0),
    );

    let bottom_retract_speed_mm_min = round2(
        first_f32(
            &root,
            &[
                &["cxdlpv4", "bottomRetractSpeedMmMin"],
                &["export", "cxdlpv4", "bottomRetractSpeedMmMin"],
                &["material", "bottomRetractSpeedMmMin"],
            ],
        )
        .unwrap_or(retract_speed_mm_min)
        .max(1.0),
    );

    let (
        lift_distance2_mm,
        lift_speed2_mm_min,
        retract_distance2_mm,
        retract_speed2_mm_min,
        bottom_lift_distance2_mm,
        bottom_lift_speed2_mm_min,
        bottom_retract_distance2_mm,
        bottom_retract_speed2_mm_min,
    ) = if is_simple_mode {
        (0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0)
    } else {
        let lift2_dist = round2(
            first_f32(
                &root,
                &[
                    &["cxdlpv4", "liftDistance2Mm"],
                    &["export", "cxdlpv4", "liftDistance2Mm"],
                    &["material", "liftDistance2Mm"],
                ],
            )
            .unwrap_or(4.0)
            .max(0.0),
        );
        let lift2_speed = round2(
            first_f32(
                &root,
                &[
                    &["cxdlpv4", "liftSpeed2MmMin"],
                    &["export", "cxdlpv4", "liftSpeed2MmMin"],
                    &["material", "liftSpeed2MmMin"],
                ],
            )
            .unwrap_or(180.0)
            .max(0.0),
        );
        let retract2_dist = round2(
            first_f32(
                &root,
                &[
                    &["cxdlpv4", "retractDistance2Mm"],
                    &["export", "cxdlpv4", "retractDistance2Mm"],
                    &["material", "retractDistance2Mm"],
                ],
            )
            .unwrap_or(2.0)
            .clamp(0.0, lift_distance_mm + lift2_dist),
        );
        let retract2_speed = round2(
            first_f32(
                &root,
                &[
                    &["cxdlpv4", "retractSpeed2MmMin"],
                    &["export", "cxdlpv4", "retractSpeed2MmMin"],
                    &["material", "retractSpeed2MmMin"],
                ],
            )
            .unwrap_or(60.0)
            .max(0.0),
        );
        let b_lift2_dist = round2(
            first_f32(
                &root,
                &[
                    &["cxdlpv4", "bottomLiftDistance2Mm"],
                    &["export", "cxdlpv4", "bottomLiftDistance2Mm"],
                    &["material", "bottomLiftDistance2Mm"],
                ],
            )
            .unwrap_or(lift2_dist)
            .max(0.0),
        );
        let b_lift2_speed = round2(
            first_f32(
                &root,
                &[
                    &["cxdlpv4", "bottomLiftSpeed2MmMin"],
                    &["export", "cxdlpv4", "bottomLiftSpeed2MmMin"],
                    &["material", "bottomLiftSpeed2MmMin"],
                ],
            )
            .unwrap_or(lift2_speed)
            .max(0.0),
        );
        let b_retract2_dist = round2(
            first_f32(
                &root,
                &[
                    &["cxdlpv4", "bottomRetractDistance2Mm"],
                    &["export", "cxdlpv4", "bottomRetractDistance2Mm"],
                    &["material", "bottomRetractDistance2Mm"],
                ],
            )
            .unwrap_or(retract2_dist)
            .clamp(0.0, bottom_lift_distance_mm + b_lift2_dist),
        );
        let b_retract2_speed = round2(
            first_f32(
                &root,
                &[
                    &["cxdlpv4", "bottomRetractSpeed2MmMin"],
                    &["export", "cxdlpv4", "bottomRetractSpeed2MmMin"],
                    &["material", "bottomRetractSpeed2MmMin"],
                ],
            )
            .unwrap_or(retract2_speed)
            .max(0.0),
        );
        (
            lift2_dist,
            lift2_speed,
            retract2_dist,
            retract2_speed,
            b_lift2_dist,
            b_lift2_speed,
            b_retract2_dist,
            b_retract2_speed,
        )
    };

    let wait_time_before_cure_sec = round2(
        first_f32(
            &root,
            &[
                &["cxdlpv4", "waitTimeBeforeCureSec"],
                &["export", "cxdlpv4", "waitTimeBeforeCureSec"],
                &["material", "waitTimeBeforeCureSec"],
            ],
        )
        .unwrap_or(2.0)
        .max(0.0),
    );
    let wait_time_after_cure_sec = round2(
        first_f32(
            &root,
            &[
                &["cxdlpv4", "waitTimeAfterCureSec"],
                &["export", "cxdlpv4", "waitTimeAfterCureSec"],
                &["material", "waitTimeAfterCureSec"],
            ],
        )
        .unwrap_or(0.0)
        .max(0.0),
    );
    let wait_time_after_lift_sec = round2(
        first_f32(
            &root,
            &[
                &["cxdlpv4", "waitTimeAfterLiftSec"],
                &["export", "cxdlpv4", "waitTimeAfterLiftSec"],
                &["material", "waitTimeAfterLiftSec"],
            ],
        )
        .unwrap_or(0.0)
        .max(0.0),
    );

    let raw_light_off_delay = round2(
        first_f32(
            &root,
            &[
                &["cxdlpv4", "lightOffDelaySec"],
                &["export", "cxdlpv4", "lightOffDelaySec"],
                &["material", "lightOffDelaySec"],
            ],
        )
        .unwrap_or(0.0)
        .max(0.0),
    );
    let raw_bottom_light_off_delay = round2(
        first_f32(
            &root,
            &[
                &["cxdlpv4", "bottomLightOffDelaySec"],
                &["export", "cxdlpv4", "bottomLightOffDelaySec"],
                &["material", "bottomLightOffDelaySec"],
            ],
        )
        .unwrap_or(raw_light_off_delay)
        .max(0.0),
    );

    // Match CXDLPv4/UVtools mutual-exclusivity rule: when explicit rest times are
    // configured, LightOffDelay is zeroed so firmware doesn't apply conflicting waits.
    let uses_rest_times = wait_time_before_cure_sec > 0.0
        || wait_time_after_cure_sec > 0.0
        || wait_time_after_lift_sec > 0.0;
    let (light_off_delay_sec, bottom_light_off_delay_sec) = if uses_rest_times {
        (0.0, 0.0)
    } else {
        (raw_light_off_delay, raw_bottom_light_off_delay)
    };

    let light_pwm_pct = first_f32(
        &root,
        &[
            &["cxdlpv4", "projectorPwmPercent"],
            &["export", "cxdlpv4", "projectorPwmPercent"],
        ],
    )
    .unwrap_or(100.0);
    let bottom_light_pwm_pct = first_f32(
        &root,
        &[
            &["cxdlpv4", "bottomProjectorPwmPercent"],
            &["export", "cxdlpv4", "bottomProjectorPwmPercent"],
        ],
    )
    .unwrap_or(light_pwm_pct);

    Cxdlpv4TimingModel {
        normal_exposure_sec,
        bottom_exposure_sec,
        light_off_delay_sec,
        bottom_light_off_delay_sec,
        bottom_layer_count,
        transition_layer_count,
        lift_distance_mm,
        lift_distance2_mm,
        lift_speed_mm_min,
        lift_speed2_mm_min,
        retract_speed_mm_min,
        retract_distance2_mm,
        retract_speed2_mm_min,
        bottom_lift_distance_mm,
        bottom_lift_distance2_mm,
        bottom_lift_speed_mm_min,
        bottom_lift_speed2_mm_min,
        bottom_retract_speed_mm_min,
        bottom_retract_distance2_mm,
        bottom_retract_speed2_mm_min,
        wait_time_before_cure_sec,
        wait_time_after_cure_sec,
        wait_time_after_lift_sec,
        light_pwm: pwm_from_percent(light_pwm_pct),
        bottom_light_pwm: pwm_from_percent(bottom_light_pwm_pct),
    }
}

pub(super) fn parse_build_model_from_job(
    job: &SliceJobV3,
    timing: &Cxdlpv4TimingModel,
) -> Cxdlpv4BuildModel {
    let root: Value = serde_json::from_str(&job.metadata_json).unwrap_or(Value::Null);
    let printer_model = resolve_printer_model(&root, job);

    let bed_size_z_mm = first_f32(
        &root,
        &[
            &["printer", "buildVolumeMm", "height"],
            &["cxdlpv4", "bedSizeZMm"],
        ],
    )
    .unwrap_or(230.0)
    .max(1.0);

    let now_minutes = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| (d.as_secs() / 60).min(u32::MAX as u64) as u32)
        .unwrap_or(0);
    let modified_timestamp_minutes = first_u32(
        &root,
        &[
            &["cxdlpv4", "modifiedTimestampMinutes"],
            &["export", "cxdlpv4", "modifiedTimestampMinutes"],
        ],
    )
    .unwrap_or(now_minutes);

    // LCD printers project mirrored horizontally (ProjectorType = 1 in CXDLPv4 / UVtools).
    let projector_type = first_u32(&root, &[&["cxdlpv4", "projectorType"]])
        .unwrap_or(if job.mirror_x { 1 } else { 0 });

    let has_twostage = timing.lift_distance2_mm > 0.0
        || timing.bottom_lift_distance2_mm > 0.0
        || timing.retract_distance2_mm > 0.0
        || timing.bottom_retract_distance2_mm > 0.0;
    let per_layer_settings =
        has_twostage || timing.transition_layer_count > 0 || timing.bottom_layer_count > 0;

    let bottle_price = first_f32(&root, &[&["material", "bottlePrice"]])
        .unwrap_or(0.0)
        .max(0.0);
    let bottle_capacity_ml = first_f32(&root, &[&["material", "bottleCapacityMl"]])
        .unwrap_or(1000.0)
        .max(1.0);
    let resin_density_g_ml = first_f32(
        &root,
        &[&["cxdlpv4", "resinDensityGMl"], &["material", "density"]],
    )
    .unwrap_or(DEFAULT_RESIN_DENSITY_G_ML)
    .max(0.1);

    Cxdlpv4BuildModel {
        printer_model,
        bed_size_z_mm: round2(bed_size_z_mm),
        modified_timestamp_minutes,
        anti_alias_level: parse_anti_alias_level(job),
        projector_type,
        per_layer_settings,
        bottle_price,
        bottle_capacity_ml,
        resin_density_g_ml,
    }
}

fn lerp(a: f32, b: f32, t: f32) -> f32 {
    a + (b - a) * t
}

/// Computes per-layer exposure, lift, retract, rest, and PWM parameters.
///
/// Transition layers smoothly interpolate from burn-in to normal parameters
/// (linear step `k / (transition_layer_count + 1)` for `k = 1..=N`).
pub(super) fn compute_layer_params(
    layer_index: u32,
    layer_height_mm: f32,
    timing: &Cxdlpv4TimingModel,
) -> Cxdlpv4LayerParams {
    let position_z = ((layer_index + 1) as f32) * layer_height_mm;

    let bottom_total_lift =
        round2(timing.bottom_lift_distance_mm + timing.bottom_lift_distance2_mm);
    let normal_total_lift = round2(timing.lift_distance_mm + timing.lift_distance2_mm);

    if layer_index < timing.bottom_layer_count {
        return Cxdlpv4LayerParams {
            position_z,
            exposure_sec: timing.bottom_exposure_sec,
            light_off_sec: timing.bottom_light_off_delay_sec,
            lift_height_total: bottom_total_lift,
            lift_speed: timing.bottom_lift_speed_mm_min,
            lift_height2: timing.bottom_lift_distance2_mm,
            lift_speed2: timing.bottom_lift_speed2_mm_min,
            retract_speed: timing.bottom_retract_speed_mm_min,
            retract_height2: timing
                .bottom_retract_distance2_mm
                .clamp(0.0, bottom_total_lift),
            retract_speed2: timing.bottom_retract_speed2_mm_min,
            rest_time_before_lift: timing.wait_time_after_cure_sec,
            rest_time_after_lift: timing.wait_time_after_lift_sec,
            rest_time_after_retract: timing.wait_time_before_cure_sec,
            light_pwm: timing.bottom_light_pwm as f32,
        };
    }

    let transition_end = timing
        .bottom_layer_count
        .saturating_add(timing.transition_layer_count);
    if timing.transition_layer_count > 0 && layer_index < transition_end {
        let step = (layer_index - timing.bottom_layer_count + 1) as f32;
        let denom = (timing.transition_layer_count + 1) as f32;
        let t = (step / denom).clamp(0.0, 1.0);

        let lift_height_total = round2(lerp(bottom_total_lift, normal_total_lift, t));
        let retract_height2 = round2(lerp(
            timing.bottom_retract_distance2_mm,
            timing.retract_distance2_mm,
            t,
        ))
        .clamp(0.0, lift_height_total);

        return Cxdlpv4LayerParams {
            position_z,
            exposure_sec: round2(lerp(
                timing.bottom_exposure_sec,
                timing.normal_exposure_sec,
                t,
            )),
            light_off_sec: round2(lerp(
                timing.bottom_light_off_delay_sec,
                timing.light_off_delay_sec,
                t,
            )),
            lift_height_total,
            lift_speed: round2(lerp(
                timing.bottom_lift_speed_mm_min,
                timing.lift_speed_mm_min,
                t,
            )),
            lift_height2: round2(lerp(
                timing.bottom_lift_distance2_mm,
                timing.lift_distance2_mm,
                t,
            )),
            lift_speed2: round2(lerp(
                timing.bottom_lift_speed2_mm_min,
                timing.lift_speed2_mm_min,
                t,
            )),
            retract_speed: round2(lerp(
                timing.bottom_retract_speed_mm_min,
                timing.retract_speed_mm_min,
                t,
            )),
            retract_height2,
            retract_speed2: round2(lerp(
                timing.bottom_retract_speed2_mm_min,
                timing.retract_speed2_mm_min,
                t,
            )),
            rest_time_before_lift: timing.wait_time_after_cure_sec,
            rest_time_after_lift: timing.wait_time_after_lift_sec,
            rest_time_after_retract: timing.wait_time_before_cure_sec,
            light_pwm: lerp(timing.bottom_light_pwm as f32, timing.light_pwm as f32, t).round(),
        };
    }

    Cxdlpv4LayerParams {
        position_z,
        exposure_sec: timing.normal_exposure_sec,
        light_off_sec: timing.light_off_delay_sec,
        lift_height_total: normal_total_lift,
        lift_speed: timing.lift_speed_mm_min,
        lift_height2: timing.lift_distance2_mm,
        lift_speed2: timing.lift_speed2_mm_min,
        retract_speed: timing.retract_speed_mm_min,
        retract_height2: timing.retract_distance2_mm.clamp(0.0, normal_total_lift),
        retract_speed2: timing.retract_speed2_mm_min,
        rest_time_before_lift: timing.wait_time_after_cure_sec,
        rest_time_after_lift: timing.wait_time_after_lift_sec,
        rest_time_after_retract: timing.wait_time_before_cure_sec,
        light_pwm: timing.light_pwm as f32,
    }
}

fn travel_time_sec(distance_mm: f32, speed_mm_min: f32) -> f64 {
    if distance_mm <= 0.0 || speed_mm_min <= 0.0 {
        return 0.0;
    }
    (distance_mm as f64) / ((speed_mm_min as f64) / 60.0)
}

/// Estimates total print duration in seconds for the CXDLPv4 header `PrintTime` field.
pub(super) fn estimate_total_print_time_sec(
    layer_count: u32,
    layer_height_mm: f32,
    timing: &Cxdlpv4TimingModel,
) -> u32 {
    let mut total_sec = 0.0f64;

    for idx in 0..layer_count {
        let p = compute_layer_params(idx, layer_height_mm, timing);
        let stage1_lift = (p.lift_height_total - p.lift_height2).max(0.0);
        let lift_sec = travel_time_sec(stage1_lift, p.lift_speed)
            + travel_time_sec(p.lift_height2, p.lift_speed2);

        let stage1_retract = (p.lift_height_total - p.retract_height2).max(0.0);
        let retract_sec = travel_time_sec(stage1_retract, p.retract_speed)
            + travel_time_sec(p.retract_height2, p.retract_speed2);

        let motion_sec = lift_sec + retract_sec;
        let wait_sec = if p.rest_time_before_lift > 0.0
            || p.rest_time_after_lift > 0.0
            || p.rest_time_after_retract > 0.0
        {
            motion_sec
                + (p.rest_time_before_lift as f64)
                + (p.rest_time_after_lift as f64)
                + (p.rest_time_after_retract as f64)
        } else {
            motion_sec.max(p.light_off_sec as f64)
        };

        total_sec += (p.exposure_sec as f64) + wait_sec;
    }

    total_sec.round().clamp(0.0, u32::MAX as f64) as u32
}
