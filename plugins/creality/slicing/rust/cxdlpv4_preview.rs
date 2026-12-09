//! Touchscreen preview image decoding, cropping, letterboxing, and Chitu RGB15 RLE
//! encoding for CXDLPv4 (`120×120` small + `300×300` large previews).

use crate::engine::SlicerV3Error;
use crate::types::SliceJobV3;
use base64::Engine;
use std::io::Cursor;

use super::cxdlpv4_types::{
    Cxdlpv4PreviewBlob, PREVIEW_LARGE_H, PREVIEW_LARGE_W, PREVIEW_REPEAT_RGB15_MASK,
    PREVIEW_RLE16_ENCODING_LIMIT, PREVIEW_SMALL_H, PREVIEW_SMALL_W,
};

pub(super) fn decode_base64_data_url_or_plain(input: &str) -> Result<Vec<u8>, SlicerV3Error> {
    let payload = input
        .split_once(',')
        .map(|(_, rhs)| rhs)
        .unwrap_or(input)
        .trim();

    base64::engine::general_purpose::STANDARD
        .decode(payload)
        .map_err(|e| SlicerV3Error::Png(format!("invalid base64 preview payload: {e}")))
}

fn decode_png_rgba8(png_bytes: &[u8]) -> Result<(u32, u32, Vec<u8>), SlicerV3Error> {
    let cursor = Cursor::new(png_bytes);
    let mut decoder = png::Decoder::new(cursor);
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);

    let mut reader = decoder
        .read_info()
        .map_err(|e| SlicerV3Error::Png(format!("png decode header failed: {e}")))?;

    let mut buf = vec![0u8; reader.output_buffer_size()];
    let info = reader
        .next_frame(&mut buf)
        .map_err(|e| SlicerV3Error::Png(format!("png decode frame failed: {e}")))?;

    let src = &buf[..info.buffer_size()];
    let mut out = Vec::with_capacity((info.width as usize) * (info.height as usize) * 4);

    match info.color_type {
        png::ColorType::Rgb => {
            for px in src.chunks_exact(3) {
                out.push(px[0]);
                out.push(px[1]);
                out.push(px[2]);
                out.push(255);
            }
        }
        png::ColorType::Rgba => {
            out.extend_from_slice(src);
        }
        png::ColorType::Grayscale => {
            for &g in src {
                out.push(g);
                out.push(g);
                out.push(g);
                out.push(255);
            }
        }
        png::ColorType::GrayscaleAlpha => {
            for px in src.chunks_exact(2) {
                let g = px[0];
                out.push(g);
                out.push(g);
                out.push(g);
                out.push(px[1]);
            }
        }
        png::ColorType::Indexed => {
            return Err(SlicerV3Error::Png(
                "indexed PNG preview is not supported after decode transforms".to_string(),
            ));
        }
    }

    Ok((info.width, info.height, out))
}

fn crop_transparent_border(w: u32, h: u32, rgba: &[u8]) -> (u32, u32, Vec<u8>) {
    if rgba.is_empty() || w == 0 || h == 0 {
        return (w, h, rgba.to_vec());
    }

    let pixel_alpha = |x: u32, y: u32| -> u8 { rgba[((y * w + x) as usize) * 4 + 3] };

    let min_x = (0..w).find(|&x| (0..h).any(|y| pixel_alpha(x, y) > 0));
    let max_x = (0..w)
        .rev()
        .find(|&x| (0..h).any(|y| pixel_alpha(x, y) > 0));
    let min_y = (0..h).find(|&y| (0..w).any(|x| pixel_alpha(x, y) > 0));
    let max_y = (0..h)
        .rev()
        .find(|&y| (0..w).any(|x| pixel_alpha(x, y) > 0));

    let (Some(min_x), Some(max_x), Some(min_y), Some(max_y)) = (min_x, max_x, min_y, max_y) else {
        return (w, h, rgba.to_vec());
    };

    let crop_w = max_x - min_x + 1;
    let crop_h = max_y - min_y + 1;
    let margin = ((crop_w.min(crop_h) as f32) * 0.05).round() as u32;
    let x0 = min_x.saturating_sub(margin);
    let y0 = min_y.saturating_sub(margin);
    let x1 = (max_x + margin + 1).min(w);
    let y1 = (max_y + margin + 1).min(h);

    let out_w = x1 - x0;
    let out_h = y1 - y0;
    let mut out = Vec::with_capacity((out_w * out_h * 4) as usize);
    for y in y0..y1 {
        let row_start = ((y * w + x0) as usize) * 4;
        out.extend_from_slice(&rgba[row_start..row_start + (out_w as usize) * 4]);
    }
    (out_w, out_h, out)
}

fn resize_and_blend_rgba_to_rgb(
    src_w: u32,
    src_h: u32,
    src_rgba: &[u8],
    dst_w: u32,
    dst_h: u32,
) -> Vec<u8> {
    let (src_w, src_h, cropped) = crop_transparent_border(src_w, src_h, src_rgba);
    let src_rgba = &cropped;
    let mut out = vec![0u8; (dst_w as usize) * (dst_h as usize) * 3];

    let src_w_nz = src_w.max(1);
    let src_h_nz = src_h.max(1);
    let dst_w_nz = dst_w.max(1);
    let dst_h_nz = dst_h.max(1);

    let src_ratio_left = src_w_nz as u64 * dst_h_nz as u64;
    let dst_ratio_right = dst_w_nz as u64 * src_h_nz as u64;

    let (inner_w, inner_h) = if src_ratio_left > dst_ratio_right {
        let h = ((dst_w_nz as u64) * (src_h_nz as u64) / (src_w_nz as u64)) as u32;
        (dst_w_nz, h.max(1))
    } else {
        let w = ((dst_h_nz as u64) * (src_w_nz as u64) / (src_h_nz as u64)) as u32;
        (w.max(1), dst_h_nz)
    };

    let offset_x = dst_w_nz.saturating_sub(inner_w) / 2;
    let offset_y = dst_h_nz.saturating_sub(inner_h) / 2;

    let gradient_start = [28u32, 16u32, 42u32];
    let gradient_end = [16u32, 32u32, 26u32];
    let bayer4x4: [[i32; 4]; 4] = [[0, 8, 2, 10], [12, 4, 14, 6], [3, 11, 1, 9], [15, 7, 13, 5]];

    let dither_u8 = |v: u32, d: i32| -> u8 {
        let dither_offset = (d - 8) * 3 / 8;
        (v as i32 + dither_offset).clamp(0, 255) as u8
    };

    for y in 0..dst_h {
        let mut out_idx = ((y as usize) * (dst_w as usize)) * 3;
        for x in 0..dst_w {
            let dither = bayer4x4[(y as usize) & 3][(x as usize) & 3];
            let denom = (dst_w_nz as u64 + dst_h_nz as u64).max(1);
            let t = ((x as u64 + y as u64) * 255 / denom) as u32;
            let bg_r = (gradient_start[0] * (255 - t) + gradient_end[0] * t) / 255;
            let bg_g = (gradient_start[1] * (255 - t) + gradient_end[1] * t) / 255;
            let bg_b = (gradient_start[2] * (255 - t) + gradient_end[2] * t) / 255;

            let bg_r8 = dither_u8(bg_r, dither);
            let bg_g8 = dither_u8(bg_g, dither);
            let bg_b8 = dither_u8(bg_b, dither);

            if x >= offset_x && x < offset_x + inner_w && y >= offset_y && y < offset_y + inner_h {
                let local_x = x - offset_x;
                let local_y = y - offset_y;

                let sx = (((local_x as u64) * (src_w_nz as u64) / (inner_w as u64)) as u32)
                    .min(src_w.saturating_sub(1));
                let sy = (((local_y as u64) * (src_h_nz as u64) / (inner_h as u64)) as u32)
                    .min(src_h.saturating_sub(1));

                let src_idx = ((sy as usize) * (src_w as usize) + (sx as usize)) * 4;
                let r = src_rgba[src_idx] as u32;
                let g = src_rgba[src_idx + 1] as u32;
                let b = src_rgba[src_idx + 2] as u32;
                let a = src_rgba[src_idx + 3] as u32;

                if a == 255 {
                    out[out_idx] = r as u8;
                    out[out_idx + 1] = g as u8;
                    out[out_idx + 2] = b as u8;
                } else if a == 0 {
                    out[out_idx] = bg_r8;
                    out[out_idx + 1] = bg_g8;
                    out[out_idx + 2] = bg_b8;
                } else {
                    let inv_a = 255 - a;
                    out[out_idx] = dither_u8((r * a + bg_r * inv_a) / 255, dither);
                    out[out_idx + 1] = dither_u8((g * a + bg_g * inv_a) / 255, dither);
                    out[out_idx + 2] = dither_u8((b * a + bg_b * inv_a) / 255, dither);
                }
            } else {
                out[out_idx] = bg_r8;
                out[out_idx + 1] = bg_g8;
                out[out_idx + 2] = bg_b8;
            }
            out_idx += 3;
        }
    }

    out
}

#[inline]
fn rgb888_to_rgb15_word(r: u8, g: u8, b: u8) -> u16 {
    ((r as u16 >> 3) << 11) | ((g as u16 >> 3) << 6) | (b as u16 >> 3)
}

#[inline]
fn push_u16_le(out: &mut Vec<u8>, v: u16) {
    out.push((v & 0xFF) as u8);
    out.push((v >> 8) as u8);
}

pub(super) fn encode_preview_rgb15_rle(rgb: &[u8]) -> Vec<u8> {
    if rgb.len() < 3 {
        return Vec::new();
    }

    let mut out = Vec::with_capacity(rgb.len() / 2);
    let mut i = 0usize;
    let mut current = rgb888_to_rgb15_word(rgb[0], rgb[1], rgb[2]);
    let mut run: u32 = 1;
    i += 3;

    let flush = |buf: &mut Vec<u8>, color: u16, rep: u32| {
        if rep == 0 {
            return;
        }
        if rep == 1 {
            push_u16_le(buf, color & !PREVIEW_REPEAT_RGB15_MASK);
            return;
        }
        if rep == 2 {
            let word = color & !PREVIEW_REPEAT_RGB15_MASK;
            push_u16_le(buf, word);
            push_u16_le(buf, word);
            return;
        }
        let repeat_word = color | PREVIEW_REPEAT_RGB15_MASK;
        push_u16_le(buf, repeat_word);
        let rep_minus_1 = (rep - 1).min(PREVIEW_RLE16_ENCODING_LIMIT) as u16;
        let count_word = 0x3000 | (rep_minus_1 & 0x0FFF);
        push_u16_le(buf, count_word);
    };

    while i + 2 < rgb.len() {
        let next = rgb888_to_rgb15_word(rgb[i], rgb[i + 1], rgb[i + 2]);
        i += 3;

        if next == current && run < PREVIEW_RLE16_ENCODING_LIMIT + 1 {
            run += 1;
            continue;
        }

        flush(&mut out, current, run);
        current = next;
        run = 1;
    }

    flush(&mut out, current, run);
    out
}

/// Builds `[small_preview (120×120), large_preview (300×300)]` matching CXDLPv4 layout.
pub(super) fn build_previews(job: &SliceJobV3) -> Result<[Cxdlpv4PreviewBlob; 2], SlicerV3Error> {
    let source_rgba = if let Some(base64_png) = job.export_thumbnail_png_base64.as_ref() {
        let png_bytes = decode_base64_data_url_or_plain(base64_png)?;
        let (w, h, rgba) = decode_png_rgba8(&png_bytes)?;
        Some((w, h, rgba))
    } else {
        None
    };

    let build_one = |dst_w: u32, dst_h: u32| -> Cxdlpv4PreviewBlob {
        let rgb = if let Some((src_w, src_h, src_rgba)) = source_rgba.as_ref() {
            resize_and_blend_rgba_to_rgb(*src_w, *src_h, src_rgba, dst_w, dst_h)
        } else {
            resize_and_blend_rgba_to_rgb(1, 1, &[0, 0, 0, 0], dst_w, dst_h)
        };

        Cxdlpv4PreviewBlob {
            width: dst_w,
            height: dst_h,
            encoded: encode_preview_rgb15_rle(&rgb),
        }
    };

    Ok([
        build_one(PREVIEW_SMALL_W, PREVIEW_SMALL_H),
        build_one(PREVIEW_LARGE_W, PREVIEW_LARGE_H),
    ])
}

pub(super) fn write_preview_record(
    out: &mut Vec<u8>,
    width: u32,
    height: u32,
    image_offset: u32,
    image_length: u32,
) {
    out.extend_from_slice(&width.to_le_bytes());
    out.extend_from_slice(&height.to_le_bytes());
    out.extend_from_slice(&image_offset.to_le_bytes());
    out.extend_from_slice(&image_length.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());
}
