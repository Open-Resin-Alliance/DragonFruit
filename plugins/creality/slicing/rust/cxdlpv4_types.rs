//! Constants and data models for the Creality CXDLPv4 binary container format.

pub(super) const CXDLPV4_MAGIC_BYTES: &[u8; 9] = b"CXSW3DV2\0";
pub(super) const CXDLPV4_VERSION: u16 = 4;

pub(super) const DEFAULT_PRINTER_MODEL: &str = "CL-103L";
pub(super) const DEFAULT_BINARY_THRESHOLD: u8 = 127;
pub(super) const DEFAULT_RESIN_DENSITY_G_ML: f32 = 1.1;

pub(super) const CXDLPV4_PREVIEW_RECORD_SIZE: u32 = 32;
pub(super) const CXDLPV4_PRINT_PARAMETERS_SIZE: u32 = 68;
pub(super) const CXDLPV4_SLICER_INFO_SIZE: u32 = 76;
pub(super) const CXDLPV4_LAYER_DEF_SIZE: u32 = 40;
pub(super) const CXDLPV4_LAYER_DEF_EX_SIZE: u32 = 44;

/// Creality Halot Mage / CXDLPv4 touchscreen preview dimensions (matches UVtools).
pub(super) const PREVIEW_SMALL_W: u32 = 120;
pub(super) const PREVIEW_SMALL_H: u32 = 120;
pub(super) const PREVIEW_LARGE_W: u32 = 300;
pub(super) const PREVIEW_LARGE_H: u32 = 300;

pub(super) const PREVIEW_REPEAT_RGB15_MASK: u16 = 0x20;
pub(super) const PREVIEW_RLE16_ENCODING_LIMIT: u32 = 0x0FFF;

/// Maximum run length representable in a single 7-bit CTB/CXDLPv4 RLE token.
pub(super) const MAX_RLE_RUN_LENGTH: u32 = 0x0FFF_FFFF;

#[derive(Debug, Clone, Copy)]
pub(super) struct Cxdlpv4TimingModel {
    pub normal_exposure_sec: f32,
    pub bottom_exposure_sec: f32,
    pub light_off_delay_sec: f32,
    pub bottom_light_off_delay_sec: f32,
    pub bottom_layer_count: u32,
    pub transition_layer_count: u32,
    pub lift_distance_mm: f32,
    pub lift_distance2_mm: f32,
    pub lift_speed_mm_min: f32,
    pub lift_speed2_mm_min: f32,
    pub retract_speed_mm_min: f32,
    pub retract_distance2_mm: f32,
    pub retract_speed2_mm_min: f32,
    pub bottom_lift_distance_mm: f32,
    pub bottom_lift_distance2_mm: f32,
    pub bottom_lift_speed_mm_min: f32,
    pub bottom_lift_speed2_mm_min: f32,
    pub bottom_retract_speed_mm_min: f32,
    pub bottom_retract_distance2_mm: f32,
    pub bottom_retract_speed2_mm_min: f32,
    pub wait_time_before_cure_sec: f32,
    pub wait_time_after_cure_sec: f32,
    pub wait_time_after_lift_sec: f32,
    pub light_pwm: u16,
    pub bottom_light_pwm: u16,
}

#[derive(Debug, Clone)]
pub(super) struct Cxdlpv4BuildModel {
    pub printer_model: String,
    pub bed_size_z_mm: f32,
    pub modified_timestamp_minutes: u32,
    pub anti_alias_level: u32,
    pub projector_type: u32,
    pub per_layer_settings: bool,
    pub bottle_price: f32,
    pub bottle_capacity_ml: f32,
    pub resin_density_g_ml: f32,
}

#[derive(Debug, Clone, Copy)]
pub(super) struct Cxdlpv4LayerParams {
    pub position_z: f32,
    pub exposure_sec: f32,
    pub light_off_sec: f32,
    /// Total lift height (`stage1 + stage2`), matching CXDLPv4/UVtools layout.
    pub lift_height_total: f32,
    pub lift_speed: f32,
    pub lift_height2: f32,
    pub lift_speed2: f32,
    pub retract_speed: f32,
    pub retract_height2: f32,
    pub retract_speed2: f32,
    pub rest_time_before_lift: f32,
    pub rest_time_after_lift: f32,
    pub rest_time_after_retract: f32,
    pub light_pwm: f32,
}

#[derive(Debug, Clone)]
pub(super) struct Cxdlpv4PreviewBlob {
    pub width: u32,
    pub height: u32,
    pub encoded: Vec<u8>,
}

/// Lightweight per-layer record kept in memory when spooling encoded payloads to disk.
#[derive(Debug, Clone, Copy)]
pub(super) struct Cxdlpv4SpooledLayerRecord {
    pub spool_offset: u64,
    pub encoded_len: u32,
    pub lit_pixels: u64,
}
