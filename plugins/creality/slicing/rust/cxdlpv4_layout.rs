//! Binary layout, 7-bit grayscale RLE codec, CXDLPv4 CRC-32 checksum, and
//! disk-streaming container assembly for `.cxdlpv4` files.

use crate::engine::SlicerV3Error;
use crate::rle::RleRun;
use crate::types::{LayerAreaStatsV3, SliceJobV3};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::sync::OnceLock;

use super::cxdlpv4_metadata::{
    compute_layer_params, estimate_total_print_time_sec, parse_build_model_from_job,
    parse_timing_model_from_metadata,
};
use super::cxdlpv4_preview::{build_previews, write_preview_record};
use super::cxdlpv4_types::{
    Cxdlpv4BuildModel, Cxdlpv4LayerParams, Cxdlpv4SpooledLayerRecord, Cxdlpv4TimingModel,
    CXDLPV4_LAYER_DEF_EX_SIZE, CXDLPV4_LAYER_DEF_SIZE, CXDLPV4_MAGIC_BYTES,
    CXDLPV4_PREVIEW_RECORD_SIZE, CXDLPV4_PRINT_PARAMETERS_SIZE, CXDLPV4_SLICER_INFO_SIZE,
    CXDLPV4_VERSION, MAX_RLE_RUN_LENGTH,
};

// ── CXDLPv4 CRC-32 (init = 0, poly = 0xEDB88320, NO final XOR, Big-Endian) ──

static CRC32_TABLE: OnceLock<[u32; 256]> = OnceLock::new();

fn crc32_table() -> &'static [u32; 256] {
    CRC32_TABLE.get_or_init(|| {
        let mut table = [0u32; 256];
        for i in 0..256u32 {
            let mut val = i;
            for _ in 0..8 {
                if (val & 1) == 0 {
                    val >>= 1;
                } else {
                    val = (val >> 1) ^ 0xEDB8_8320;
                }
            }
            table[i as usize] = val;
        }
        table
    })
}

/// Incremental CXDLPv4 checksum matching Creality firmware and UVtools
/// `CrealityCXDLPv4File.CalculateCheckSum` (`init = 0`, no final XOR).
#[derive(Debug, Default, Clone, Copy)]
pub(super) struct CxdlpCrc32 {
    state: u32,
}

impl CxdlpCrc32 {
    pub(super) fn new() -> Self {
        Self { state: 0 }
    }

    pub(super) fn update(&mut self, bytes: &[u8]) {
        let table = crc32_table();
        let mut crc = self.state;
        for &b in bytes {
            let idx = (crc as u8) ^ b;
            crc = table[idx as usize] ^ (crc >> 8);
        }
        self.state = crc;
    }

    pub(super) fn finalize(self) -> u32 {
        self.state
    }
}

/// `Write` wrapper that incrementally computes the CXDLPv4 CRC-32 checksum over
/// every byte written through it without retaining the payload in memory.
struct ChecksumWriter<W: Write> {
    inner: W,
    crc: CxdlpCrc32,
}

impl<W: Write> ChecksumWriter<W> {
    fn new(inner: W) -> Self {
        Self {
            inner,
            crc: CxdlpCrc32::new(),
        }
    }

    fn finish_with_checksum(mut self) -> io::Result<()> {
        let checksum = self.crc.finalize();
        self.inner.write_all(&checksum.to_be_bytes())?;
        self.inner.flush()
    }
}

impl<W: Write> Write for ChecksumWriter<W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let written = self.inner.write(buf)?;
        self.crc.update(&buf[..written]);
        Ok(written)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

// ── 7-bit Grayscale RLE Codec (matches CTB / CXDLPv4 CtbRleCodec) ───────────

#[inline]
pub(super) fn push_cxdlp_rle_run(out: &mut Vec<u8>, mut stride: u32, grey7: u8) {
    let base_color = grey7 & 0x7F;
    while stride > 0 {
        let chunk = stride.min(MAX_RLE_RUN_LENGTH);
        stride -= chunk;

        if chunk == 1 {
            out.push(base_color);
            continue;
        }

        out.push(base_color | 0x80);
        if chunk <= 0x7F {
            out.push(chunk as u8);
        } else if chunk <= 0x3FFF {
            out.push(((chunk >> 8) as u8) | 0x80);
            out.push(chunk as u8);
        } else if chunk <= 0x1F_FFFF {
            out.push(((chunk >> 16) as u8) | 0xC0);
            out.push((chunk >> 8) as u8);
            out.push(chunk as u8);
        } else {
            out.push(((chunk >> 24) as u8) | 0xE0);
            out.push((chunk >> 16) as u8);
            out.push((chunk >> 8) as u8);
            out.push(chunk as u8);
        }
    }
}

/// Encodes DragonFruit `RleRun` spans directly into 7-bit CXDLPv4 RLE bytes,
/// coalescing adjacent spans that map to the same 7-bit gray level and returning
/// `(encoded_bytes, lit_pixel_count)`.
pub(super) fn encode_rle_runs_to_cxdlp(
    runs: &[RleRun],
    total_pixels: usize,
    is_anti_aliased: bool,
    threshold: u8,
) -> (Vec<u8>, u64) {
    let mut out = Vec::with_capacity(runs.len().saturating_mul(2).max(16));

    if runs.is_empty() {
        let mut remaining = total_pixels as u64;
        while remaining > 0 {
            let chunk = remaining.min(MAX_RLE_RUN_LENGTH as u64) as u32;
            push_cxdlp_rle_run(&mut out, chunk, 0);
            remaining -= chunk as u64;
        }
        return (out, 0);
    }

    let mut lit_pixels = 0u64;
    let mut pending_grey7: u8 = 0;
    let mut pending_len: u64 = 0;

    let flush_pending = |buf: &mut Vec<u8>, mut len: u64, grey7: u8| {
        while len > 0 {
            let chunk = len.min(MAX_RLE_RUN_LENGTH as u64) as u32;
            push_cxdlp_rle_run(buf, chunk, grey7);
            len -= chunk as u64;
        }
    };

    for run in runs {
        if run.length == 0 {
            continue;
        }
        let val = if is_anti_aliased {
            run.value
        } else if run.value > threshold {
            255
        } else {
            0
        };
        let grey7 = val >> 1;
        if grey7 > 0 {
            lit_pixels = lit_pixels.saturating_add(run.length as u64);
        }

        if pending_len == 0 {
            pending_grey7 = grey7;
            pending_len = run.length as u64;
        } else if grey7 == pending_grey7 {
            pending_len = pending_len.saturating_add(run.length as u64);
        } else {
            flush_pending(&mut out, pending_len, pending_grey7);
            pending_grey7 = grey7;
            pending_len = run.length as u64;
        }
    }

    if pending_len > 0 {
        flush_pending(&mut out, pending_len, pending_grey7);
    }

    (out, lit_pixels)
}

/// Encodes a flat 8-bit grayscale mask into 7-bit CXDLPv4 RLE bytes, returning
/// `(encoded_bytes, lit_pixel_count)`.
pub(super) fn encode_raw_mask_to_cxdlp(
    raw_mask: &[u8],
    is_anti_aliased: bool,
    threshold: u8,
) -> (Vec<u8>, u64) {
    let mut out = Vec::with_capacity((raw_mask.len() / 64).max(16));
    if raw_mask.is_empty() {
        return (out, 0);
    }

    let map_grey7 = |px: u8| -> u8 {
        if is_anti_aliased {
            px >> 1
        } else if px > threshold {
            0x7F
        } else {
            0
        }
    };

    let mut lit_pixels = 0u64;
    let mut current = map_grey7(raw_mask[0]);
    let mut run_len = 1u32;

    for &px in &raw_mask[1..] {
        let g7 = map_grey7(px);
        if g7 == current && run_len < MAX_RLE_RUN_LENGTH {
            run_len += 1;
        } else {
            if current > 0 {
                lit_pixels = lit_pixels.saturating_add(run_len as u64);
            }
            push_cxdlp_rle_run(&mut out, run_len, current);
            current = g7;
            run_len = 1;
        }
    }

    if current > 0 {
        lit_pixels = lit_pixels.saturating_add(run_len as u64);
    }
    push_cxdlp_rle_run(&mut out, run_len, current);
    (out, lit_pixels)
}

/// Decodes 7-bit CXDLPv4 RLE bytes into an 8-bit grayscale buffer of length `expected_pixels`.
pub(super) fn decode_cxdlp_rle(data: &[u8], expected_pixels: usize) -> Result<Vec<u8>, String> {
    let mut pixels = vec![0u8; expected_pixels];
    let mut pos = 0usize;
    let mut i = 0usize;

    while i < data.len() {
        let code = data[i];
        i += 1;

        let grey7 = code & 0x7F;
        let run_len: usize = if (code & 0x80) == 0 {
            1
        } else {
            if i >= data.len() {
                return Err("Corrupted CXDLPv4 RLE data: truncated run length".to_string());
            }
            let b0 = data[i];
            i += 1;
            if (b0 & 0x80) == 0 {
                b0 as usize
            } else if (b0 & 0xC0) == 0x80 {
                if i >= data.len() {
                    return Err("Corrupted CXDLPv4 RLE data: truncated 2-byte run".to_string());
                }
                let b1 = data[i];
                i += 1;
                (((b0 & 0x3F) as usize) << 8) | (b1 as usize)
            } else if (b0 & 0xE0) == 0xC0 {
                if i + 1 >= data.len() {
                    return Err("Corrupted CXDLPv4 RLE data: truncated 3-byte run".to_string());
                }
                let b1 = data[i];
                let b2 = data[i + 1];
                i += 2;
                (((b0 & 0x1F) as usize) << 16) | ((b1 as usize) << 8) | (b2 as usize)
            } else if (b0 & 0xF0) == 0xE0 {
                if i + 2 >= data.len() {
                    return Err("Corrupted CXDLPv4 RLE data: truncated 4-byte run".to_string());
                }
                let b1 = data[i];
                let b2 = data[i + 1];
                let b3 = data[i + 2];
                i += 3;
                (((b0 & 0x0F) as usize) << 24)
                    | ((b1 as usize) << 16)
                    | ((b2 as usize) << 8)
                    | (b3 as usize)
            } else {
                return Err(format!(
                    "Corrupted CXDLPv4 RLE length prefix byte 0x{b0:02X}"
                ));
            }
        };

        if grey7 != 0 {
            let end = pos.saturating_add(run_len);
            if end > expected_pixels {
                return Err(
                    "Corrupted CXDLPv4 RLE data: non-black run exceeds layer size".to_string(),
                );
            }
            let grey8 = (grey7 << 1) | 1;
            pixels[pos..end].fill(grey8);
        }

        pos = pos.saturating_add(run_len);
    }

    Ok(pixels)
}

// ── Binary Section Serializers ──────────────────────────────────────────────

fn header_size_for_model(printer_model: &str) -> u32 {
    // 4 (MagicSize) + 9 (Magic) + 2 (Version) + 4 (ModelSize) + (model_len + 1) + 80 (LE fields)
    (99 + printer_model.len() + 1) as u32
}

#[allow(clippy::too_many_arguments)]
fn serialize_header(
    job: &SliceJobV3,
    build: &Cxdlpv4BuildModel,
    timing: &Cxdlpv4TimingModel,
    layer_count: u32,
    preview_small_offset: u32,
    preview_large_offset: u32,
    print_params_offset: u32,
    slicer_info_offset: u32,
    layers_def_offset: u32,
    print_time_sec: u32,
) -> Result<Vec<u8>, SlicerV3Error> {
    let res_x = u16::try_from(job.source_width_px).map_err(|_| {
        SlicerV3Error::UnsupportedOutput(format!(
            "CXDLPv4 resolution X ({}) exceeds u16::MAX",
            job.source_width_px
        ))
    })?;
    let res_y = u16::try_from(job.source_height_px).map_err(|_| {
        SlicerV3Error::UnsupportedOutput(format!(
            "CXDLPv4 resolution Y ({}) exceeds u16::MAX",
            job.source_height_px
        ))
    })?;

    let model_bytes = build.printer_model.as_bytes();
    let model_size_with_nul = (model_bytes.len() + 1) as u32;
    let print_height_mm = (layer_count as f32) * job.layer_height_mm;

    let mut out = Vec::with_capacity(header_size_for_model(&build.printer_model) as usize);

    // Big-endian prefix matching CrealityCXDLPv4File.Header
    out.extend_from_slice(&(CXDLPV4_MAGIC_BYTES.len() as u32).to_be_bytes());
    out.extend_from_slice(CXDLPV4_MAGIC_BYTES);
    out.extend_from_slice(&CXDLPV4_VERSION.to_be_bytes());
    out.extend_from_slice(&model_size_with_nul.to_be_bytes());
    out.extend_from_slice(model_bytes);
    out.push(0u8);

    // Little-endian header body
    out.extend_from_slice(&res_x.to_le_bytes());
    out.extend_from_slice(&res_y.to_le_bytes());
    out.extend_from_slice(&job.build_width_mm.to_le_bytes());
    out.extend_from_slice(&job.build_depth_mm.to_le_bytes());
    out.extend_from_slice(&build.bed_size_z_mm.to_le_bytes());
    out.extend_from_slice(&print_height_mm.to_le_bytes());
    out.extend_from_slice(&job.layer_height_mm.to_le_bytes());
    out.extend_from_slice(&timing.bottom_layer_count.to_le_bytes());
    out.extend_from_slice(&preview_small_offset.to_le_bytes());
    out.extend_from_slice(&layers_def_offset.to_le_bytes());
    out.extend_from_slice(&layer_count.to_le_bytes());
    out.extend_from_slice(&preview_large_offset.to_le_bytes());
    out.extend_from_slice(&print_time_sec.to_le_bytes());
    out.extend_from_slice(&build.projector_type.to_le_bytes());
    out.extend_from_slice(&print_params_offset.to_le_bytes());
    out.extend_from_slice(&CXDLPV4_PRINT_PARAMETERS_SIZE.to_le_bytes());
    out.extend_from_slice(&build.anti_alias_level.to_le_bytes());
    out.extend_from_slice(&timing.light_pwm.to_le_bytes());
    out.extend_from_slice(&timing.bottom_light_pwm.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes()); // EncryptionKey = 0 (unencrypted)
    out.extend_from_slice(&slicer_info_offset.to_le_bytes());
    out.extend_from_slice(&CXDLPV4_SLICER_INFO_SIZE.to_le_bytes());

    Ok(out)
}

fn serialize_print_parameters(
    timing: &Cxdlpv4TimingModel,
    volume_ml: f32,
    weight_g: f32,
    cost_dollars: f32,
) -> Vec<u8> {
    let mut out = Vec::with_capacity(CXDLPV4_PRINT_PARAMETERS_SIZE as usize);
    // CXDLPv4 stores TOTAL lift distances (stage1 + stage2) in PrintParameters;
    // firmware and UVtools derive stage1 as (total - height2).
    let bottom_lift_total = timing.bottom_lift_distance_mm + timing.bottom_lift_distance2_mm;
    let normal_lift_total = timing.lift_distance_mm + timing.lift_distance2_mm;

    out.extend_from_slice(&bottom_lift_total.to_le_bytes());
    out.extend_from_slice(&timing.bottom_lift_speed_mm_min.to_le_bytes());
    out.extend_from_slice(&normal_lift_total.to_le_bytes());
    out.extend_from_slice(&timing.lift_speed_mm_min.to_le_bytes());
    out.extend_from_slice(&timing.retract_speed_mm_min.to_le_bytes());
    out.extend_from_slice(&volume_ml.to_le_bytes());
    out.extend_from_slice(&weight_g.to_le_bytes());
    out.extend_from_slice(&cost_dollars.to_le_bytes());
    out.extend_from_slice(&timing.bottom_light_off_delay_sec.to_le_bytes());
    out.extend_from_slice(&timing.light_off_delay_sec.to_le_bytes());
    out.extend_from_slice(&timing.bottom_layer_count.to_le_bytes());
    out.extend_from_slice(&timing.normal_exposure_sec.to_le_bytes());
    out.extend_from_slice(&timing.bottom_exposure_sec.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes()); // Padding1
    out.extend_from_slice(&0u32.to_le_bytes()); // Padding2
    out.extend_from_slice(&0u32.to_le_bytes()); // Padding3
    out.extend_from_slice(&0u32.to_le_bytes()); // Padding4
    debug_assert_eq!(out.len(), CXDLPV4_PRINT_PARAMETERS_SIZE as usize);
    out
}

fn serialize_slicer_info(build: &Cxdlpv4BuildModel, timing: &Cxdlpv4TimingModel) -> Vec<u8> {
    let mut out = Vec::with_capacity(CXDLPV4_SLICER_INFO_SIZE as usize);
    out.extend_from_slice(&timing.bottom_lift_distance2_mm.to_le_bytes());
    out.extend_from_slice(&timing.bottom_lift_speed2_mm_min.to_le_bytes());
    out.extend_from_slice(&timing.lift_distance2_mm.to_le_bytes());
    out.extend_from_slice(&timing.lift_speed2_mm_min.to_le_bytes());
    out.extend_from_slice(&timing.retract_distance2_mm.to_le_bytes());
    out.extend_from_slice(&timing.retract_speed2_mm_min.to_le_bytes());
    out.extend_from_slice(&timing.wait_time_after_lift_sec.to_le_bytes());
    out.extend_from_slice(&(u32::from(build.per_layer_settings)).to_le_bytes());
    out.extend_from_slice(&build.modified_timestamp_minutes.to_le_bytes());
    out.extend_from_slice(&build.anti_alias_level.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes()); // SoftwareVersion
    out.extend_from_slice(&timing.wait_time_before_cure_sec.to_le_bytes()); // RestTimeAfterRetract
    out.extend_from_slice(&timing.wait_time_after_cure_sec.to_le_bytes()); // RestTimeBeforeLift
    out.extend_from_slice(&timing.normal_exposure_sec.to_le_bytes());
    out.extend_from_slice(&timing.bottom_exposure_sec.to_le_bytes());
    out.extend_from_slice(&timing.wait_time_after_lift_sec.to_le_bytes()); // RestTimeAfterLift2
    out.extend_from_slice(&timing.transition_layer_count.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes()); // Padding1
    out.extend_from_slice(&0u32.to_le_bytes()); // Padding2
    debug_assert_eq!(out.len(), CXDLPV4_SLICER_INFO_SIZE as usize);
    out
}

fn write_layer_def(
    out: &mut Vec<u8>,
    params: &Cxdlpv4LayerParams,
    data_address: u32,
    data_size: u32,
    largest_area_scaled: u32,
) {
    out.extend_from_slice(&params.position_z.to_le_bytes());
    out.extend_from_slice(&params.exposure_sec.to_le_bytes());
    out.extend_from_slice(&params.light_off_sec.to_le_bytes());
    out.extend_from_slice(&data_address.to_le_bytes());
    out.extend_from_slice(&data_size.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes()); // DataType = 0 (pixel RLE)
    out.extend_from_slice(&0u32.to_le_bytes()); // CentroidDistance
    out.extend_from_slice(&largest_area_scaled.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes()); // Unknown1
    out.extend_from_slice(&0u32.to_le_bytes()); // Unknown2
}

fn serialize_layer_def_ex(params: &Cxdlpv4LayerParams) -> [u8; CXDLPV4_LAYER_DEF_EX_SIZE as usize] {
    let mut buf = [0u8; CXDLPV4_LAYER_DEF_EX_SIZE as usize];
    buf[0..4].copy_from_slice(&params.lift_height_total.to_le_bytes());
    buf[4..8].copy_from_slice(&params.lift_speed.to_le_bytes());
    buf[8..12].copy_from_slice(&params.lift_height2.to_le_bytes());
    buf[12..16].copy_from_slice(&params.lift_speed2.to_le_bytes());
    buf[16..20].copy_from_slice(&params.retract_speed.to_le_bytes());
    buf[20..24].copy_from_slice(&params.retract_height2.to_le_bytes());
    buf[24..28].copy_from_slice(&params.retract_speed2.to_le_bytes());
    buf[28..32].copy_from_slice(&params.rest_time_before_lift.to_le_bytes());
    buf[32..36].copy_from_slice(&params.rest_time_after_lift.to_le_bytes());
    buf[36..40].copy_from_slice(&params.rest_time_after_retract.to_le_bytes());
    buf[40..44].copy_from_slice(&params.light_pwm.to_le_bytes());
    buf
}

fn checked_u32_offset(offset: u64, context: &str) -> Result<u32, SlicerV3Error> {
    u32::try_from(offset).map_err(|_| {
        SlicerV3Error::UnsupportedOutput(format!(
            "CXDLPv4 file exceeds 4 GiB 32-bit offset limit while placing {context}"
        ))
    })
}

/// Streams a complete CXDLPv4 container (header, previews, print parameters,
/// slicer info, layer definitions, per-layer `LayerDefEx` + RLE payloads, and
/// trailing big-endian CRC-32 checksum) to `writer` while reading layer payloads
/// sequentially from a scratch file.
pub(super) fn write_cxdlpv4_container_from_spool<W: Write, R: Read + Seek>(
    writer: W,
    job: &SliceJobV3,
    records: &[Cxdlpv4SpooledLayerRecord],
    spool_reader: &mut R,
    area_stats: &[LayerAreaStatsV3],
    on_progress: Option<&dyn Fn(u32, u32)>,
) -> Result<(), SlicerV3Error> {
    if records.is_empty() {
        return Err(SlicerV3Error::MissingRenderedLayerPayload(
            "no rendered layers were provided for CXDLPv4 encoding".to_string(),
        ));
    }

    let layer_count = records.len() as u32;
    let timing = parse_timing_model_from_metadata(&job.metadata_json);
    let build = parse_build_model_from_job(job, &timing);
    let [small_preview, large_preview] = build_previews(job)?;

    // Compute exact section offsets before writing a single byte.
    let header_len = header_size_for_model(&build.printer_model) as u64;
    let preview_small_offset_u64 = header_len;
    let preview_large_offset_u64 = preview_small_offset_u64
        + CXDLPV4_PREVIEW_RECORD_SIZE as u64
        + small_preview.encoded.len() as u64;
    let print_params_offset_u64 = preview_large_offset_u64
        + CXDLPV4_PREVIEW_RECORD_SIZE as u64
        + large_preview.encoded.len() as u64;
    let slicer_info_offset_u64 = print_params_offset_u64 + CXDLPV4_PRINT_PARAMETERS_SIZE as u64;
    let layers_def_offset_u64 = slicer_info_offset_u64 + CXDLPV4_SLICER_INFO_SIZE as u64;
    let first_layer_data_offset_u64 =
        layers_def_offset_u64 + (layer_count as u64) * (CXDLPV4_LAYER_DEF_SIZE as u64);

    let preview_small_offset = checked_u32_offset(preview_small_offset_u64, "small preview")?;
    let preview_large_offset = checked_u32_offset(preview_large_offset_u64, "large preview")?;
    let print_params_offset = checked_u32_offset(print_params_offset_u64, "print parameters")?;
    let slicer_info_offset = checked_u32_offset(slicer_info_offset_u64, "slicer info")?;
    let layers_def_offset = checked_u32_offset(layers_def_offset_u64, "layer definitions")?;

    // Compute resin volume/weight/cost from accumulated lit pixels across all layers.
    let total_lit_pixels: u64 = records.iter().map(|r| r.lit_pixels).sum();
    let pixel_w_mm = (job.build_width_mm as f64) / (job.source_width_px.max(1) as f64);
    let pixel_h_mm = (job.build_depth_mm as f64) / (job.source_height_px.max(1) as f64);
    let volume_ml =
        ((total_lit_pixels as f64) * pixel_w_mm * pixel_h_mm * (job.layer_height_mm as f64)
            / 1000.0) as f32;
    let weight_g = volume_ml * build.resin_density_g_ml;
    let cost_dollars = if build.bottle_price > 0.0 && build.bottle_capacity_ml > 0.0 {
        volume_ml * (build.bottle_price / build.bottle_capacity_ml)
    } else {
        0.0
    };

    let print_time_sec = estimate_total_print_time_sec(layer_count, job.layer_height_mm, &timing);

    // Precompute LayerDef table & verify every layer address fits in u32.
    let mut layer_params = Vec::with_capacity(records.len());
    let mut layer_def_table = Vec::with_capacity(records.len() * (CXDLPV4_LAYER_DEF_SIZE as usize));
    let mut cursor_u64 = first_layer_data_offset_u64;

    for (idx, rec) in records.iter().enumerate() {
        let params = compute_layer_params(idx as u32, job.layer_height_mm, &timing);
        let data_address = checked_u32_offset(cursor_u64, "layer payload")?;
        let data_size = CXDLPV4_LAYER_DEF_EX_SIZE
            .checked_add(rec.encoded_len)
            .ok_or_else(|| {
                SlicerV3Error::UnsupportedOutput(format!(
                    "CXDLPv4 layer {idx} encoded size overflow"
                ))
            })?;
        let largest_area_scaled = area_stats
            .get(idx)
            .map(|s| {
                (s.largest_area_mm2.max(0.0) * 1000.0)
                    .round()
                    .min(u32::MAX as f64) as u32
            })
            .unwrap_or(0);

        write_layer_def(
            &mut layer_def_table,
            &params,
            data_address,
            data_size,
            largest_area_scaled,
        );
        layer_params.push(params);
        cursor_u64 = cursor_u64.checked_add(data_size as u64).ok_or_else(|| {
            SlicerV3Error::UnsupportedOutput("CXDLPv4 total file size overflow".to_string())
        })?;
    }
    let _ = checked_u32_offset(cursor_u64, "end of layer payloads")?;

    let header_bytes = serialize_header(
        job,
        &build,
        &timing,
        layer_count,
        preview_small_offset,
        preview_large_offset,
        print_params_offset,
        slicer_info_offset,
        layers_def_offset,
        print_time_sec,
    )?;

    let mut small_preview_rec = Vec::with_capacity(CXDLPV4_PREVIEW_RECORD_SIZE as usize);
    write_preview_record(
        &mut small_preview_rec,
        small_preview.width,
        small_preview.height,
        preview_small_offset + CXDLPV4_PREVIEW_RECORD_SIZE,
        small_preview.encoded.len() as u32,
    );

    let mut large_preview_rec = Vec::with_capacity(CXDLPV4_PREVIEW_RECORD_SIZE as usize);
    write_preview_record(
        &mut large_preview_rec,
        large_preview.width,
        large_preview.height,
        preview_large_offset + CXDLPV4_PREVIEW_RECORD_SIZE,
        large_preview.encoded.len() as u32,
    );

    let print_params_bytes = serialize_print_parameters(&timing, volume_ml, weight_g, cost_dollars);
    let slicer_info_bytes = serialize_slicer_info(&build, &timing);

    let mut out = ChecksumWriter::new(writer);
    out.write_all(&header_bytes)?;
    out.write_all(&small_preview_rec)?;
    out.write_all(&small_preview.encoded)?;
    out.write_all(&large_preview_rec)?;
    out.write_all(&large_preview.encoded)?;
    out.write_all(&print_params_bytes)?;
    out.write_all(&slicer_info_bytes)?;
    out.write_all(&layer_def_table)?;

    // Stream each layer's LayerDefEx + RLE payload directly from scratch file.
    let mut copy_buf = vec![0u8; 64 * 1024];
    for (idx, (rec, params)) in records.iter().zip(layer_params.iter()).enumerate() {
        let ex_bytes = serialize_layer_def_ex(params);
        out.write_all(&ex_bytes)?;

        spool_reader.seek(SeekFrom::Start(rec.spool_offset))?;
        let mut remaining = rec.encoded_len as usize;
        while remaining > 0 {
            let to_read = remaining.min(copy_buf.len());
            spool_reader.read_exact(&mut copy_buf[..to_read])?;
            out.write_all(&copy_buf[..to_read])?;
            remaining -= to_read;
        }

        if let Some(progress) = on_progress {
            progress((idx as u32) + 1, layer_count.max(1));
        }
    }

    out.finish_with_checksum()?;
    Ok(())
}

/// In-memory convenience wrapper used by fallback paths and unit tests.
pub(super) fn build_cxdlpv4_container_bytes_from_layers(
    job: &SliceJobV3,
    encoded_layers: &[(Vec<u8>, u64)],
    area_stats: &[LayerAreaStatsV3],
    on_progress: Option<&dyn Fn(u32, u32)>,
) -> Result<Vec<u8>, SlicerV3Error> {
    let total_payload: usize = encoded_layers.iter().map(|(b, _)| b.len()).sum();
    let mut spool = Vec::with_capacity(total_payload);
    let mut records = Vec::with_capacity(encoded_layers.len());

    for (bytes, lit_pixels) in encoded_layers {
        let offset = spool.len() as u64;
        spool.extend_from_slice(bytes);
        records.push(Cxdlpv4SpooledLayerRecord {
            spool_offset: offset,
            encoded_len: bytes.len() as u32,
            lit_pixels: *lit_pixels,
        });
    }

    let mut spool_cursor = io::Cursor::new(spool);
    let mut out_bytes = Vec::with_capacity(total_payload + 64 * 1024);
    write_cxdlpv4_container_from_spool(
        &mut out_bytes,
        job,
        &records,
        &mut spool_cursor,
        area_stats,
        on_progress,
    )?;
    Ok(out_bytes)
}
