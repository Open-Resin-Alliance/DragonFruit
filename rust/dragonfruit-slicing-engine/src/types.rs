//! Shared data contracts for the DragonFruit V3 slicing pipeline.

use serde::{Deserialize, Serialize};
use std::sync::Arc;

use crate::metrics::SlicingPerfV3;

fn default_png_compression_strategy() -> String {
    "balanced".to_string()
}

fn default_container_compression_level() -> u8 {
    2
}

fn default_anti_aliasing_level() -> String {
    "Off".to_string()
}

fn default_blur_brush_radius_px() -> u32 {
    1
}

fn default_blur_brush_kernel() -> String {
    "gaussian".to_string()
}

fn default_blur_brush_sigma_x() -> f64 {
    0.5
}

fn default_blur_brush_sigma_y() -> f64 {
    0.5
}

fn default_z_blur_radius_layers() -> u32 {
    0
}

fn default_z_blur_kernel() -> String {
    "box".to_string()
}

fn default_z_blur_sigma() -> f64 {
    0.5
}

fn default_anti_aliasing_mode() -> String {
    "Blur".to_string()
}

fn default_minimum_aa_alpha_percent() -> f32 {
    35.0
}

fn default_false() -> bool {
    false
}

fn default_true() -> bool {
    true
}

fn default_x_packing_mode() -> String {
    "none".to_string()
}

fn default_z_blend_look_back() -> u32 {
    2
}

fn default_z_blend_minimum_alpha_percent() -> f32 {
    0.0
}

fn default_z_blend_max_alpha_percent() -> f32 {
    90.0
}

fn default_model_triangle_count() -> u32 {
    0
}

fn default_tank_count() -> u32 {
    1
}

fn default_dither_device_gamma() -> f64 {
    3.0
}

fn default_support_halo_radius_mm() -> f32 {
    0.0
}

fn default_support_halo_inverse_scale_percent() -> f32 {
    100.0
}

fn default_support_halo_max_intensity_percent() -> f32 {
    25.0
}

fn default_support_halo_profile() -> String {
    "donut".to_string()
}

fn default_support_halo_scope() -> String {
    "tips_only".to_string()
}

fn default_support_halo_max_tip_diameter_mm() -> f32 {
    0.80
}

fn dynamic_minimum_alpha_lut(percent: f32) -> Option<[u8; 256]> {
    let min_alpha = ((percent.clamp(0.0, 100.0) / 100.0) * 255.0).round() as u8;
    if min_alpha == 0 {
        return None;
    }

    let mut lut = [0u8; 256];
    lut[0] = 0;
    lut[255] = 255;
    let span = 255u16.saturating_sub(min_alpha as u16) as f32;
    for idx in 1..255 {
        let t = (idx - 1) as f32 / 254.0;
        lut[idx] = (min_alpha as f32 + span * t).round().clamp(0.0, 255.0) as u8;
    }
    Some(lut)
}

fn anti_aliasing_level_steps(level: &str) -> u8 {
    let normalized = level.trim().to_ascii_lowercase();
    if normalized == "off" {
        return 0;
    }

    if let Some(raw_steps) = normalized.strip_suffix('x') {
        if let Ok(parsed) = raw_steps.parse::<u16>() {
            let clamped = parsed.clamp(1, 64);
            return clamped as u8;
        }
    }

    0
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SliceJobV3 {
    /// Target output extension selected from registered encoders.
    pub output_format: String,
    /// Optional encoder-specific format version tag (e.g. `v4v5`, `v5enc`).
    #[serde(default)]
    pub format_version: Option<String>,
    /// Source raster resolution used for layer PNG generation.
    pub source_width_px: u32,
    pub source_height_px: u32,
    /// Optional logical/output dimensions retained for metadata parity.
    pub width_px: u32,
    pub height_px: u32,
    /// X-axis pixel packing mode (`none`, `rgb8_div3`, `gray3_div2`).
    ///
    /// - `none` (default): raw grayscale at source resolution.
    /// - `rgb8_div3`: 3 physical sub-pixels packed into 1 RGB pixel; render
    ///   at `width_px × height_px` and write Truecolor PNG with pHYs 3:1.
    /// - `gray3_div2`: 2 physical sub-pixels packed into 1 grayscale pixel;
    ///   render at `width_px × height_px` and write grayscale PNG with pHYs 2:1.
    #[serde(default = "default_x_packing_mode")]
    pub x_packing_mode: String,
    /// Build plate dimensions in millimeters.
    pub build_width_mm: f32,
    pub build_depth_mm: f32,
    /// Slice step in millimeters.
    pub layer_height_mm: f32,
    /// Total number of layers to evaluate.
    pub total_layers: u32,
    /// Optional captured preview thumbnail (`3d.png`) as base64 PNG bytes.
    #[serde(default)]
    pub export_thumbnail_png_base64: Option<String>,
    /// PNG compression strategy hint (`fastest`, `balanced`, `smallest`, `optimal`).
    #[serde(default = "default_png_compression_strategy")]
    pub png_compression_strategy: String,
    /// ZIP deflate level for metadata entries.
    #[serde(default = "default_container_compression_level")]
    pub container_compression_level: u8,
    /// Raster anti-aliasing quality hint (`Off` or `<n>x`, e.g. `2x`, `4x`, `8x`, `16x`).
    #[serde(default = "default_anti_aliasing_level")]
    pub anti_aliasing_level: String,
    /// Anti-aliasing mode hint (`Blur`, `Coverage`).
    #[serde(default = "default_anti_aliasing_mode")]
    pub anti_aliasing_mode: String,
    /// Blur brush radius in pixels for the blur AA mode.
    #[serde(default = "default_blur_brush_radius_px")]
    pub blur_brush_radius_px: u32,
    /// Optional blur kernel for XY blur / custom blur-radius modes.
    #[serde(default = "default_blur_brush_kernel")]
    pub blur_brush_kernel: String,
    /// Gaussian sigma used on the X axis when XY blur kernel is set to Gaussian.
    #[serde(default = "default_blur_brush_sigma_x", alias = "blur_brush_sigma")]
    pub blur_brush_sigma_x: f64,
    /// Gaussian sigma used on the Y axis when XY blur kernel is set to Gaussian.
    #[serde(default = "default_blur_brush_sigma_y")]
    pub blur_brush_sigma_y: f64,
    /// Optional Gaussian blur radius across neighboring Z layers.
    ///
    /// - Unit: layers
    /// - `0` disables the pass
    /// - Only applied by vertical/3DAA post-processing paths.
    #[serde(default = "default_z_blur_radius_layers")]
    pub z_blur_radius_layers: u32,
    /// Optional blur kernel for Z blur / custom depth modes.
    #[serde(default = "default_z_blur_kernel")]
    pub z_blur_kernel: String,
    /// Gaussian sigma used when Z blur kernel is set to Gaussian.
    #[serde(default = "default_z_blur_sigma")]
    pub z_blur_sigma: f64,
    /// Whether AA should apply to support geometry when model/support split
    /// metadata is available.
    #[serde(default)]
    pub aa_on_supports: bool,
    /// Keep internal boundaries between touching materials unaffected by
    /// anti-aliasing in multi-tank jobs, applying AA only on outside
    /// (material-to-void) boundaries.
    #[serde(default = "default_true")]
    pub aa_preserve_material_boundaries: bool,
    /// How many resin tanks the machine feeds this job from.
    ///
    /// `1` is a single-material machine and the historical behaviour. A job with
    /// more tanks must carry `triangle_tank_index` so every model triangle names
    /// the tank it prints from; support geometry is always Tank 1.
    #[serde(default = "default_tank_count")]
    pub tank_count: u32,
    /// Tank index per triangle, aligned with `triangles_xyz`.
    ///
    /// Empty means "every triangle in tank 0", which is what a single-material
    /// job sends. Entries for support triangles are ignored: support geometry
    /// always prints from Tank 1 (index 0).
    #[serde(default)]
    pub triangle_tank_index: Vec<u32>,
    /// Number of model triangles at the front of `triangles_xyz`.
    ///
    /// Triangles after this index are treated as support/raft geometry.
    /// `0` means "unspecified" (no geometry split metadata).
    #[serde(default = "default_model_triangle_count")]
    pub model_triangle_count: u32,
    /// Internal flag set on per-tank sub-jobs when all triangles in the buffer
    /// are support geometry (`model_triangle_count == 0` with pure supports).
    #[serde(skip)]
    #[doc(hidden)]
    pub all_triangles_are_supports: bool,
    /// Enable Euclidean radial grayscale cure halo around support cross-sections.
    #[serde(default)]
    pub support_halo_enabled: bool,
    /// Outer Euclidean radius of the support halo in output pixels (legacy fallback, 0..=16).
    #[serde(default)]
    pub support_halo_radius_px: u32,
    /// Reference outer Euclidean radius of the support halo in millimeters at a 0.40 mm tip (0.02..=0.50).
    #[serde(default = "default_support_halo_radius_mm")]
    pub support_halo_radius_mm: f32,
    /// Inverse tip-diameter scaling strength in percent (0..=200; 100% = full dynamic scaling, 0% = fixed radius).
    #[serde(default = "default_support_halo_inverse_scale_percent")]
    pub support_halo_inverse_scale_percent: f32,
    /// Peak grayscale intensity at the first halo ring as a percentage of 255 (0..=100).
    #[serde(default = "default_support_halo_max_intensity_percent")]
    pub support_halo_max_intensity_percent: f32,
    /// Radial falloff curve (`donut`, `linear`, `exponential`, `gaussian`).
    #[serde(default = "default_support_halo_profile")]
    pub support_halo_profile: String,
    /// Target support geometry scope (`tips_only`, `full_supports`).
    #[serde(default = "default_support_halo_scope")]
    pub support_halo_scope: String,
    /// Maximum cross-section diameter (in millimeters) for `tips_only` support halo gating.
    #[serde(default = "default_support_halo_max_tip_diameter_mm")]
    pub support_halo_max_tip_diameter_mm: f32,
    /// Minimum grayscale alpha (0-100%) for non-zero AA pixels.
    ///
    /// When no explicit custom cure LUT is provided, the engine turns this
    /// into a dynamic tail LUT that maps non-zero grayscale input into
    /// `minimum_aa_alpha_percent..100%` while preserving `0 = void` and
    /// `255 = solid`. For example, 35% maps input `1` to `89` and input `255`
    /// to `255`.
    #[serde(default = "default_minimum_aa_alpha_percent")]
    pub minimum_aa_alpha_percent: f32,
    /// Mirror output image across X axis.
    #[serde(default = "default_false")]
    pub mirror_x: bool,
    /// Mirror output image across Y axis.
    #[serde(default = "default_false")]
    pub mirror_y: bool,
    /// Number of prior layers to compare against for 3DAA inter-layer blending.
    /// Higher values smooth shallower surface angles but cost more memory.
    #[serde(default = "default_z_blend_look_back")]
    pub z_blend_look_back: u32,
    /// Minimum gray level (0–100 %) for vertical/3DAA grayscale output.
    ///
    /// When no explicit custom cure LUT is provided, vertical/3DAA uses this
    /// value to generate the same kind of final tail LUT as
    /// `minimum_aa_alpha_percent` uses for 2D Blur/Coverage AA.
    #[serde(default = "default_z_blend_minimum_alpha_percent")]
    pub z_blend_minimum_alpha_percent: f32,
    /// Maximum gray level (0–100 %) for z-blend gradient pixels at the inner
    /// boundary (closest to the solid region).  Together with
    /// `z_blend_minimum_alpha_percent` this defines the cure-window: the
    /// gradient linearly maps from `min` (outermost receding pixel) to `max`
    /// (innermost receding pixel adjacent to solid).  Defaults to 90 %.
    #[serde(default = "default_z_blend_max_alpha_percent")]
    pub z_blend_max_alpha_percent: f32,
    /// Optional custom grayscale cure LUT (256 u8 values).
    ///
    /// - In 3DAA this overrides the linear cure-window ramp generated from
    ///   `z_blend_minimum_alpha_percent` / `z_blend_max_alpha_percent`.
    /// - In 2D Blur AA this remaps the post-blur grayscale output directly,
    ///   replacing the simpler minimum-grey threshold workflow.
    ///
    /// The engine always forces index 0 to 0 (void) and index 255 to 255
    /// (solid).
    #[serde(default)]
    pub z_blend_custom_lut: Option<Vec<u8>>,
    /// Optional override for the active ZAA kernel.
    #[serde(default)]
    pub zaa_kernel: Option<String>,
    /// Optional override for the active perturbation pattern.
    #[serde(default)]
    pub zaa_pattern: Option<String>,
    /// Optional duplicate-terminal-Z toggle for perturbation sampling.
    #[serde(default)]
    pub zaa_duplicate_z: Option<bool>,
    /// Enable Floyd-Steinberg energy-based dithering for low-bit-depth display systems
    #[serde(default = "default_false")]
    pub dither_enabled: bool,
    /// Target bit-depth for dithering (2 to 7)
    pub dither_bit_depth: Option<u32>,
    /// Device panel gamma used to translate grayscale values to physical energy space
    #[serde(default = "default_dither_device_gamma")]
    pub dither_device_gamma: f64,
    /// Flat triangle buffer (`x,y,z` * 3 vertices per triangle).
    pub triangles_xyz: Vec<f32>,
    /// Opaque metadata JSON passed through from app layer.
    pub metadata_json: String,
}

impl Default for SliceJobV3 {
    fn default() -> Self {
        Self {
            output_format: String::new(),
            format_version: None,
            source_width_px: 0,
            source_height_px: 0,
            width_px: 0,
            height_px: 0,
            x_packing_mode: String::new(),
            build_width_mm: 0.0,
            build_depth_mm: 0.0,
            layer_height_mm: 0.0,
            total_layers: 0,
            export_thumbnail_png_base64: None,
            png_compression_strategy: String::new(),
            container_compression_level: 0,
            anti_aliasing_level: String::new(),
            anti_aliasing_mode: String::new(),
            blur_brush_radius_px: 0,
            blur_brush_kernel: String::new(),
            blur_brush_sigma_x: 0.0,
            blur_brush_sigma_y: 0.0,
            z_blur_radius_layers: 0,
            z_blur_kernel: String::new(),
            z_blur_sigma: 0.0,
            aa_on_supports: false,
            aa_preserve_material_boundaries: false,
            tank_count: default_tank_count(),
            triangle_tank_index: Vec::new(),
            model_triangle_count: 0,
            all_triangles_are_supports: false,
            support_halo_enabled: false,
            support_halo_radius_px: 0,
            support_halo_radius_mm: default_support_halo_radius_mm(),
            support_halo_inverse_scale_percent: default_support_halo_inverse_scale_percent(),
            support_halo_max_intensity_percent: default_support_halo_max_intensity_percent(),
            support_halo_profile: default_support_halo_profile(),
            support_halo_scope: default_support_halo_scope(),
            support_halo_max_tip_diameter_mm: default_support_halo_max_tip_diameter_mm(),
            minimum_aa_alpha_percent: 0.0,
            mirror_x: false,
            mirror_y: false,
            z_blend_look_back: 0,
            z_blend_minimum_alpha_percent: 0.0,
            z_blend_max_alpha_percent: 0.0,
            z_blend_custom_lut: None,
            zaa_kernel: None,
            zaa_pattern: None,
            zaa_duplicate_z: None,
            dither_enabled: false,
            dither_bit_depth: None,
            dither_device_gamma: 0.0,
            triangles_xyz: Vec::new(),
            metadata_json: String::new(),
        }
    }
}

impl SliceJobV3 {
    /// Effective render width in pixels.
    ///
    /// Always uses the full physical sub-pixel resolution so that adjacent
    /// sub-pixels carry independent exposure values.  For `rgb8_div3` the
    /// rasteriser works at `source_width_px` (e.g. 11520) and the encoder
    /// packs every 3 grayscale bytes into one RGB pixel at `width_px`
    /// (e.g. 3840).
    #[inline]
    pub fn effective_render_width_px(&self) -> u32 {
        self.source_width_px
    }

    /// Physical XY pixel pitch in millimeters (width axis).
    ///
    /// Uses the source (physical sub-pixel) width so that high-resolution
    /// sub-pixel packing modes (e.g. `rgb8_div3`) report the true pixel pitch,
    /// not the packed-pixel pitch.
    #[inline]
    pub fn xy_pixel_pitch_mm(&self) -> f32 {
        if self.source_width_px == 0 || self.build_width_mm <= 0.0 {
            return 1.0; // fallback: 1 mm/px to avoid division-by-zero
        }
        self.build_width_mm / self.source_width_px as f32
    }

    #[inline]
    pub fn anti_aliasing_mode_is_blur(&self) -> bool {
        self.anti_aliasing_mode.trim().eq_ignore_ascii_case("blur")
    }

    #[inline]
    pub fn anti_aliasing_mode_is_vertical(&self) -> bool {
        let mode = self.anti_aliasing_mode.trim();
        mode.eq_ignore_ascii_case("3daa")
            || mode.eq_ignore_ascii_case("vertical")
            || mode.eq_ignore_ascii_case("vertical2")
    }

    #[inline]
    pub fn configured_xy_aa_steps(&self) -> u8 {
        anti_aliasing_level_steps(&self.anti_aliasing_level)
    }

    #[inline]
    pub fn effective_xy_aa_steps(&self) -> u8 {
        if self.anti_aliasing_mode_is_blur() {
            0
        } else {
            self.configured_xy_aa_steps()
        }
    }

    #[inline]
    pub fn effective_support_halo_inverse_scale_percent(&self) -> f32 {
        if self.support_halo_inverse_scale_percent.is_finite() {
            self.support_halo_inverse_scale_percent.clamp(0.0, 200.0)
        } else {
            default_support_halo_inverse_scale_percent()
        }
    }

    #[inline]
    pub fn effective_support_halo_radius_px(&self) -> u32 {
        if !self.support_halo_enabled {
            return 0;
        }
        if self.support_halo_radius_mm.is_finite() && self.support_halo_radius_mm > 0.0 {
            let (px, py) = self.effective_output_pixel_pitch_mm();
            let ref_mm = self.support_halo_radius_mm.clamp(0.02, 0.50);
            let max_scale = if self.support_halo_is_tips_only() {
                (1.0 + (1.0 / 3.0) * (self.effective_support_halo_inverse_scale_percent() / 100.0))
                    .clamp(1.0, 2.5)
            } else {
                1.0
            };
            return ((ref_mm * max_scale / px.min(py).max(1e-4)).ceil() as u32).clamp(1, 48);
        }
        self.support_halo_radius_px.clamp(0, 16)
    }

    #[inline]
    pub fn effective_support_halo_max_intensity_percent(&self) -> f32 {
        if self.support_halo_max_intensity_percent.is_finite() {
            self.support_halo_max_intensity_percent.clamp(0.0, 100.0)
        } else {
            default_support_halo_max_intensity_percent()
        }
    }

    #[inline]
    pub fn effective_support_halo_max_intensity_u8(&self) -> u8 {
        let pct = self.effective_support_halo_max_intensity_percent();
        ((pct / 100.0) * 255.0).round().clamp(0.0, 255.0) as u8
    }

    #[inline]
    pub fn effective_support_halo_gamma(&self) -> f32 {
        if self.dither_device_gamma.is_finite() && self.dither_device_gamma >= 1.0 {
            (self.dither_device_gamma as f32).clamp(1.0, 5.0)
        } else {
            3.0
        }
    }

    #[inline]
    pub fn support_halo_active(&self) -> bool {
        self.support_halo_enabled
            && self.effective_support_halo_ref_radius_mm() > 0.0
            && self.effective_support_halo_max_intensity_u8() > 0
    }

    #[inline]
    pub fn support_halo_is_tips_only(&self) -> bool {
        !self
            .support_halo_scope
            .trim()
            .eq_ignore_ascii_case("full_supports")
    }

    #[inline]
    pub fn effective_support_halo_max_tip_diameter_mm(&self) -> f32 {
        if self.support_halo_max_tip_diameter_mm.is_finite() {
            self.support_halo_max_tip_diameter_mm.clamp(0.10, 5.0)
        } else {
            default_support_halo_max_tip_diameter_mm()
        }
    }

    #[inline]
    pub fn effective_output_pixel_pitch_mm(&self) -> (f32, f32) {
        let ssaa_factor = if self.height_px > 0 && self.source_height_px >= self.height_px {
            (self.source_height_px / self.height_px).max(1)
        } else {
            1
        };
        let out_w = (self.source_width_px / ssaa_factor) as f32;
        let out_h = (self.source_height_px / ssaa_factor) as f32;
        let pitch_x = if self.build_width_mm > 0.0 && out_w > 0.0 {
            self.build_width_mm / out_w
        } else {
            0.05
        };
        let pitch_y = if self.build_depth_mm > 0.0 && out_h > 0.0 {
            self.build_depth_mm / out_h
        } else {
            pitch_x
        };
        (pitch_x.max(0.001), pitch_y.max(0.001))
    }

    #[inline]
    pub fn effective_output_pixel_pitch_xy_mm(&self) -> (f32, f32) {
        self.effective_output_pixel_pitch_mm()
    }

    #[inline]
    pub fn effective_support_halo_max_tip_diameter_px_xy(&self) -> Option<(u32, u32)> {
        if !self.support_halo_is_tips_only() {
            return None;
        }
        let d_mm = self.effective_support_halo_max_tip_diameter_mm();
        let (pitch_x, pitch_y) = self.effective_output_pixel_pitch_mm();
        let max_dx = (d_mm / pitch_x).ceil().max(1.0) as u32;
        let max_dy = (d_mm / pitch_y).ceil().max(1.0) as u32;
        Some((max_dx, max_dy))
    }

    #[inline]
    pub fn effective_support_halo_max_tip_diameter_px(&self) -> Option<u32> {
        self.effective_support_halo_max_tip_diameter_px_xy()
            .map(|(dx, dy)| dx.max(dy))
    }

    #[inline]
    pub fn effective_support_halo_ref_radius_mm(&self) -> f32 {
        if !self.support_halo_enabled {
            return 0.0;
        }
        if self.support_halo_radius_mm.is_finite() && self.support_halo_radius_mm > 0.0 {
            return self.support_halo_radius_mm.clamp(0.0, 0.50);
        }
        if self.support_halo_radius_px > 0 {
            let (px, py) = self.effective_output_pixel_pitch_mm();
            return (self.support_halo_radius_px.min(16) as f32) * px.min(py);
        }
        0.0
    }

    /// Computes `model_triangle_count` when support triangles require a
    /// separate binary and/or Euclidean radial halo pass.
    ///
    /// - `[0 .. model_tri)`: Model pass (uses job AA / blur / 3DAA settings)
    /// - `[model_tri .. total_triangles)`: Unified support pass (`255` core + optional radial halo)
    #[inline]
    pub fn support_split_triangle_bounds(
        &self,
        total_triangles: usize,
        model_aa_active: bool,
    ) -> Option<usize> {
        let split_active = (model_aa_active && !self.aa_on_supports) || self.support_halo_active();
        if !split_active {
            return None;
        }
        if self.all_triangles_are_supports && total_triangles > 0 {
            return Some(0);
        }
        let model_tri = self.model_triangle_count as usize;
        if model_tri == 0 || model_tri >= total_triangles {
            return None;
        }
        Some(model_tri)
    }

    /// True when model anti-aliasing (XY SSAA, 2D Blur, or Vertical 3DAA)
    /// produces grayscale edge pixels, independent of Support Halo.
    #[inline]
    pub fn model_produces_grayscale_output(&self) -> bool {
        if self.anti_aliasing_mode_is_vertical() {
            return true;
        }

        if self.anti_aliasing_mode_is_blur() {
            return self.blur_brush_radius_px > 0;
        }

        self.effective_xy_aa_steps() > 1
    }

    #[inline]
    pub fn produces_grayscale_output(&self) -> bool {
        self.support_halo_active() || self.model_produces_grayscale_output()
    }

    #[inline]
    pub fn produces_binary_output(&self) -> bool {
        !self.produces_grayscale_output()
    }

    #[inline]
    pub fn effective_z_blur_radius_layers(&self) -> usize {
        if !self.anti_aliasing_mode_is_vertical() {
            return 0;
        }
        self.z_blur_radius_layers.min(8) as usize
    }

    #[inline]
    pub fn blur_brush_kernel_is_gaussian(&self) -> bool {
        self.blur_brush_kernel.trim().eq_ignore_ascii_case("gaussian")
    }

    #[inline]
    pub fn z_blur_kernel_is_gaussian(&self) -> bool {
        self.z_blur_kernel.trim().eq_ignore_ascii_case("gaussian")
    }

    #[inline]
    pub fn blur_brush_sigma_x(&self) -> f64 {
        self.blur_brush_sigma_x.max(0.05)
    }

    #[inline]
    pub fn blur_brush_sigma_y(&self) -> f64 {
        self.blur_brush_sigma_y.max(0.05)
    }

    #[inline]
    pub fn z_blur_sigma(&self) -> f64 {
        self.z_blur_sigma.max(0.05)
    }

    /// Bit depth the dither palette should target, or `None` when dithering must
    /// not run at all.
    ///
    /// Dithering exists to fake grey levels the panel cannot emit, so it is only
    /// meaningful below 8 bits. A job that declares 8 bits or more gets `None`
    /// instead of a palette clamped down to 7, which would quantize the layer
    /// *below* the panel's own resolution. A missing bit depth also disables it:
    /// substituting a default would silently quantize to a depth nobody asked for.
    #[inline]
    pub fn effective_dither_bit_depth(&self) -> Option<u32> {
        if !self.dither_enabled {
            return None;
        }
        match self.dither_bit_depth {
            Some(bits) if bits >= 8 => None,
            Some(bits) => Some(bits.max(2)),
            None => None,
        }
    }

    /// Triangles in the job.
    #[inline]
    pub fn triangle_count(&self) -> usize {
        self.triangles_xyz.len() / 9
    }

    /// True when the job draws more than one tank's film.
    #[inline]
    pub fn is_multi_tank(&self) -> bool {
        self.tank_count > 1
    }

    /// Whether `index` is support geometry, given the model/support split.
    #[inline]
    pub fn is_support_triangle(&self, index: usize) -> bool {
        self.all_triangles_are_supports
            || (self.model_triangle_count > 0 && index >= self.model_triangle_count as usize)
    }

    /// The tank a triangle prints from.
    ///
    /// Support geometry always prints from Tank 1, whatever the model assignment
    /// says; a missing assignment also falls back to Tank 1.
    #[inline]
    pub fn tank_for_triangle(&self, index: usize) -> u32 {
        if self.is_support_triangle(index) || self.triangle_tank_index.is_empty() {
            return 0;
        }
        self.triangle_tank_index
            .get(index)
            .copied()
            .unwrap_or(0)
            .min(self.tank_count.saturating_sub(1))
    }

    #[inline]
    pub fn normalized_custom_cure_lut(&self) -> Option<[u8; 256]> {
        let custom = self.z_blend_custom_lut.as_ref()?;
        let mut lut = [0u8; 256];
        for (idx, &value) in custom.iter().take(256).enumerate() {
            lut[idx] = value;
        }
        // Preserve the invariant used throughout the engine: 0 = void, 255 = solid.
        lut[0] = 0;
        lut[255] = 255;
        Some(lut)
    }

    #[inline]
    pub fn normalized_tail_cure_lut(&self) -> Option<[u8; 256]> {
        let minimum_alpha_percent = if self.anti_aliasing_mode_is_vertical() {
            self.z_blend_minimum_alpha_percent
        } else {
            self.minimum_aa_alpha_percent
        };
        self.normalized_custom_cure_lut()
            .or_else(|| dynamic_minimum_alpha_lut(minimum_alpha_percent))
    }
}

#[cfg(test)]
mod tests {
    use super::{dynamic_minimum_alpha_lut, SliceJobV3};

    fn dither_job(enabled: bool, bit_depth: Option<u32>) -> SliceJobV3 {
        SliceJobV3 {
            dither_enabled: enabled,
            dither_bit_depth: bit_depth,
            ..Default::default()
        }
    }

    #[test]
    fn effective_dither_bit_depth_passes_through_low_bit_depths() {
        assert_eq!(dither_job(true, Some(3)).effective_dither_bit_depth(), Some(3));
        assert_eq!(dither_job(true, Some(7)).effective_dither_bit_depth(), Some(7));
        // Below the 2-bit floor there is no meaningful palette; clamp up rather
        // than build one with a single level.
        assert_eq!(dither_job(true, Some(1)).effective_dither_bit_depth(), Some(2));
    }

    #[test]
    fn effective_dither_bit_depth_refuses_to_dither_at_8_bits_or_deeper() {
        // Clamping 8 down to 7 would quantize a panel that can already emit
        // every grey level, so the whole dither pass is skipped instead.
        assert_eq!(dither_job(true, Some(8)).effective_dither_bit_depth(), None);
        assert_eq!(dither_job(true, Some(10)).effective_dither_bit_depth(), None);
        assert_eq!(dither_job(true, Some(12)).effective_dither_bit_depth(), None);
    }

    #[test]
    fn effective_dither_bit_depth_refuses_to_guess_a_missing_depth() {
        assert_eq!(dither_job(true, None).effective_dither_bit_depth(), None);
    }

    #[test]
    fn effective_dither_bit_depth_is_none_when_dithering_is_off() {
        assert_eq!(dither_job(false, Some(3)).effective_dither_bit_depth(), None);
    }

    #[test]
    fn dynamic_minimum_alpha_lut_maps_nonzero_to_minimum_window() {
        let lut = dynamic_minimum_alpha_lut(35.0).expect("35% should create a LUT");
        assert_eq!(lut[0], 0);
        assert_eq!(lut[1], 89);
        assert_eq!(lut[255], 255);
        assert!(lut.windows(2).all(|pair| pair[0] <= pair[1]));
    }

    #[test]
    fn dynamic_minimum_alpha_lut_is_none_for_zero_percent() {
        assert!(dynamic_minimum_alpha_lut(0.0).is_none());
    }

    #[test]
    fn slice_job_v3_default_preserves_single_tank_and_support_halo_invariants() {
        let job = SliceJobV3::default();
        assert!(!job.aa_preserve_material_boundaries);
        assert_eq!(job.tank_count, 1);
        assert!(job.triangle_tank_index.is_empty());
        assert!(!job.is_multi_tank());
        assert!(!job.all_triangles_are_supports);
        assert!(!job.support_halo_enabled);
        assert_eq!(job.support_halo_radius_px, 0);
        assert_eq!(job.support_halo_radius_mm, 0.0);
        assert_eq!(job.support_halo_inverse_scale_percent, 100.0);
        assert_eq!(job.support_halo_max_intensity_percent, 25.0);
        assert_eq!(job.support_halo_profile, "donut");
        assert_eq!(job.support_halo_scope, "tips_only");
        assert_eq!(job.support_halo_max_tip_diameter_mm, 0.80);

        let raw_halo_job = SliceJobV3 {
            anti_aliasing_level: "Off".to_string(),
            anti_aliasing_mode: "Coverage".to_string(),
            support_halo_enabled: true,
            support_halo_radius_mm: 0.15,
            ..Default::default()
        };
        assert!(!raw_halo_job.model_produces_grayscale_output());
        assert!(raw_halo_job.produces_grayscale_output());
        assert!(!raw_halo_job.produces_binary_output());
    }
}

#[derive(Debug, Clone)]
pub struct SliceArtifactV3 {
    /// Final archive bytes.
    pub bytes: Vec<u8>,
    /// Accumulated performance counters for diagnostics/telemetry.
    pub perf: SlicingPerfV3,
}

/// Rendered layer payloads produced by the raster/encode stage.
///
/// Encoders can request either PNG layers, raw mask layers, or both.
#[derive(Debug, Clone, Default)]
pub struct RenderedLayersV3 {
    /// Optional grayscale PNG bytes per layer.
    pub png_layers: Option<Vec<Vec<u8>>>,
    /// Optional raw 8-bit grayscale raster masks per layer.
    pub raw_mask_layers: Option<Vec<Vec<u8>>>,
}

impl RenderedLayersV3 {
    pub fn layer_count(&self) -> usize {
        self.png_layers
            .as_ref()
            .map(|v| v.len())
            .or_else(|| self.raw_mask_layers.as_ref().map(|v| v.len()))
            .unwrap_or(0)
    }
}

/// Per-layer solid area metrics computed during rasterization.
///
/// Values are kept lightweight to enable near-zero-overhead aggregation in the
/// hot scanline fill path.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LayerAreaStatsV3 {
    pub total_solid_pixels: u32,
    pub total_solid_area_mm2: f64,
    pub largest_area_mm2: f64,
    pub smallest_area_mm2: f64,
    pub min_x: i32,
    pub min_y: i32,
    pub max_x: i32,
    pub max_y: i32,
    pub area_count: u32,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum SliceProgressPhaseV3 {
    Slicing,
    Encoding,
    Finalizing,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SliceProgressUpdateV3 {
    pub done: u32,
    pub total: u32,
    pub phase: SliceProgressPhaseV3,
}

/// Progress callback signature for full end-to-end slicing lifecycle.
pub type ProgressCallbackV3 = Arc<dyn Fn(SliceProgressUpdateV3) + Send + Sync>;
