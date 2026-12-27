//! 光标像素合成：供 macOS（兜底箭头）与 Windows（DXGI 硬件光标与兜底箭头）共用。

/// 12×19 经典高对比度箭头（0=透明, 1=黑色描边, 2=白色填充），热点在 (0, 0)。
const ARROW_W: usize = 12;
const ARROW_H: usize = 19;
#[rustfmt::skip]
const ARROW_MASK: [u8; ARROW_W * ARROW_H] = [
    1,0,0,0,0,0,0,0,0,0,0,0,
    1,1,0,0,0,0,0,0,0,0,0,0,
    1,2,1,0,0,0,0,0,0,0,0,0,
    1,2,2,1,0,0,0,0,0,0,0,0,
    1,2,2,2,1,0,0,0,0,0,0,0,
    1,2,2,2,2,1,0,0,0,0,0,0,
    1,2,2,2,2,2,1,0,0,0,0,0,
    1,2,2,2,2,2,2,1,0,0,0,0,
    1,2,2,2,2,2,2,2,1,0,0,0,
    1,2,2,2,2,2,2,2,2,1,0,0,
    1,2,2,2,2,2,2,2,2,2,1,0,
    1,2,2,2,2,2,2,1,1,1,1,1,
    1,2,2,2,1,2,2,1,0,0,0,0,
    1,2,2,1,0,1,2,2,1,0,0,0,
    1,2,1,0,0,1,2,2,1,0,0,0,
    1,1,0,0,0,0,1,2,2,1,0,0,
    1,0,0,0,0,0,1,2,2,1,0,0,
    0,0,0,0,0,0,0,1,2,1,0,0,
    0,0,0,0,0,0,0,0,1,1,0,0,
];

/// 在 BGRA 缓冲的 `(tip_x, tip_y)` 处绘制经典黑边白芯箭头（自动按 `scale` 缩放与裁剪边界）。
pub fn draw_fallback_arrow_bgra(
    bgra: &mut [u8],
    width: usize,
    height: usize,
    tip_x: i32,
    tip_y: i32,
    scale: f64,
) {
    if width == 0 || height == 0 || bgra.len() < width * height * 4 {
        return;
    }
    let s = scale.clamp(1.0, 3.0);
    let draw_w = (ARROW_W as f64 * s).round().max(ARROW_W as f64) as usize;
    let draw_h = (ARROW_H as f64 * s).round().max(ARROW_H as f64) as usize;

    for dy in 0..draw_h {
        let py = tip_y + dy as i32;
        if py < 0 || py as usize >= height {
            continue;
        }
        let sy = ((dy as f64 / s) as usize).min(ARROW_H - 1);
        for dx in 0..draw_w {
            let px = tip_x + dx as i32;
            if px < 0 || px as usize >= width {
                continue;
            }
            let sx = ((dx as f64 / s) as usize).min(ARROW_W - 1);
            let cell = ARROW_MASK[sy * ARROW_W + sx];
            if cell == 0 {
                continue;
            }
            let off = (py as usize * width + px as usize) * 4;
            if cell == 1 {
                bgra[off] = 16;
                bgra[off + 1] = 16;
                bgra[off + 2] = 16;
                bgra[off + 3] = 255;
            } else {
                bgra[off] = 255;
                bgra[off + 1] = 255;
                bgra[off + 2] = 255;
                bgra[off + 3] = 255;
            }
        }
    }
}

/// DXGI `DXGI_OUTDUPL_POINTER_SHAPE_TYPE` 常量。
#[allow(dead_code)]
pub const DXGI_POINTER_MONOCHROME: u32 = 1;
#[allow(dead_code)]
pub const DXGI_POINTER_COLOR: u32 = 2;
#[allow(dead_code)]
pub const DXGI_POINTER_MASKED_COLOR: u32 = 4;

/// 将 DXGI 硬件光标（Monochrome / Color / MaskedColor）按缩放比合成到目标 BGRA 帧上。
#[allow(dead_code, clippy::too_many_arguments)]
pub fn composite_dxgi_pointer_bgra(
    bgra: &mut [u8],
    dst_w: usize,
    dst_h: usize,
    shape_type: u32,
    shape_w: usize,
    shape_h: usize,
    shape_pitch: usize,
    shape_data: &[u8],
    pos_x: i32,
    pos_y: i32,
    scale_x: f64,
    scale_y: f64,
) {
    if dst_w == 0 || dst_h == 0 || shape_w == 0 || shape_h == 0 || shape_pitch == 0 {
        return;
    }
    let vis_h = if shape_type == DXGI_POINTER_MONOCHROME {
        shape_h / 2
    } else {
        shape_h
    };
    if vis_h == 0 {
        return;
    }
    let sx_scale = scale_x.max(0.05);
    let sy_scale = scale_y.max(0.05);
    let out_x0 = (pos_x as f64 * sx_scale).round() as i32;
    let out_y0 = (pos_y as f64 * sy_scale).round() as i32;
    let draw_w = ((shape_w as f64 * sx_scale).round() as usize).max(1);
    let draw_h = ((vis_h as f64 * sy_scale).round() as usize).max(1);

    for dy in 0..draw_h {
        let py = out_y0 + dy as i32;
        if py < 0 || py as usize >= dst_h {
            continue;
        }
        let sy = ((dy * vis_h) / draw_h).min(vis_h - 1);
        for dx in 0..draw_w {
            let px = out_x0 + dx as i32;
            if px < 0 || px as usize >= dst_w {
                continue;
            }
            let sx = ((dx * shape_w) / draw_w).min(shape_w - 1);
            let doff = (py as usize * dst_w + px as usize) * 4;
            match shape_type {
                DXGI_POINTER_MONOCHROME => {
                    let byte_idx = sx / 8;
                    let mask = 0x80u8 >> (sx & 7);
                    let and_off = sy * shape_pitch + byte_idx;
                    let xor_off = (sy + vis_h) * shape_pitch + byte_idx;
                    if xor_off >= shape_data.len() || and_off >= shape_data.len() {
                        continue;
                    }
                    let and_bit = (shape_data[and_off] & mask) != 0;
                    let xor_bit = (shape_data[xor_off] & mask) != 0;
                    match (and_bit, xor_bit) {
                        (true, false) => {} // 透明
                        (true, true) => {
                            // 反色（如文本 I-beam 光标）
                            bgra[doff] = 255 - bgra[doff];
                            bgra[doff + 1] = 255 - bgra[doff + 1];
                            bgra[doff + 2] = 255 - bgra[doff + 2];
                            bgra[doff + 3] = 255;
                        }
                        (false, false) => {
                            bgra[doff] = 0;
                            bgra[doff + 1] = 0;
                            bgra[doff + 2] = 0;
                            bgra[doff + 3] = 255;
                        }
                        (false, true) => {
                            bgra[doff] = 255;
                            bgra[doff + 1] = 255;
                            bgra[doff + 2] = 255;
                            bgra[doff + 3] = 255;
                        }
                    }
                }
                DXGI_POINTER_COLOR => {
                    let soff = sy * shape_pitch + sx * 4;
                    if soff + 4 > shape_data.len() {
                        continue;
                    }
                    let a = shape_data[soff + 3] as u32;
                    if a == 0 {
                        continue;
                    }
                    if a == 255 {
                        bgra[doff..doff + 4].copy_from_slice(&shape_data[soff..soff + 4]);
                    } else {
                        let inv = 255 - a;
                        for c in 0..3 {
                            bgra[doff + c] = ((shape_data[soff + c] as u32 * a
                                + bgra[doff + c] as u32 * inv)
                                / 255) as u8;
                        }
                        bgra[doff + 3] = 255;
                    }
                }
                DXGI_POINTER_MASKED_COLOR => {
                    let soff = sy * shape_pitch + sx * 4;
                    if soff + 4 > shape_data.len() {
                        continue;
                    }
                    let mask_byte = shape_data[soff + 3];
                    if mask_byte != 0 {
                        // XOR 掩码模式
                        bgra[doff] ^= shape_data[soff];
                        bgra[doff + 1] ^= shape_data[soff + 1];
                        bgra[doff + 2] ^= shape_data[soff + 2];
                        bgra[doff + 3] = 255;
                    } else {
                        bgra[doff] = shape_data[soff];
                        bgra[doff + 1] = shape_data[soff + 1];
                        bgra[doff + 2] = shape_data[soff + 2];
                        bgra[doff + 3] = 255;
                    }
                }
                _ => {}
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fallback_arrow_draws_outline_and_white_interior_with_bounds_clipping() {
        let mut bgra = vec![100u8; 64 * 64 * 4];
        draw_fallback_arrow_bgra(&mut bgra, 64, 64, 10, 12, 1.0);
        // (10, 12) 是箭头尖端（黑色描边）
        let tip = (12 * 64 + 10) * 4;
        assert_eq!(&bgra[tip..tip + 4], &[16, 16, 16, 255]);
        // (11, 14) 是箭头内部（白色填充）
        let inside = (14 * 64 + 11) * 4;
        assert_eq!(&bgra[inside..inside + 4], &[255, 255, 255, 255]);
        // 靠边缘裁剪不 panic
        draw_fallback_arrow_bgra(&mut bgra, 64, 64, 60, 60, 2.0);
        draw_fallback_arrow_bgra(&mut bgra, 64, 64, -5, -5, 1.0);
    }

    #[test]
    fn dxgi_pointer_composites_color_and_monochrome_invert() {
        let mut bgra = vec![50u8; 32 * 32 * 4];
        // 2x2 COLOR：半透明红 + 不透明白
        let color = [
            0, 0, 255, 128, 255, 255, 255, 255, 0, 0, 0, 0, 0, 255, 0, 255,
        ];
        composite_dxgi_pointer_bgra(
            &mut bgra,
            32,
            32,
            DXGI_POINTER_COLOR,
            2,
            2,
            8,
            &color,
            4,
            4,
            1.0,
            1.0,
        );
        let p01 = (4 * 32 + 5) * 4;
        assert_eq!(&bgra[p01..p01 + 4], &[255, 255, 255, 255]);
        let p10 = (5 * 32 + 4) * 4;
        assert_eq!(&bgra[p10..p10 + 3], &[50, 50, 50]); // 透明像素保持背景

        // 1x1 MONOCHROME（shape_h=2）：AND=1, XOR=1 -> 反色
        let mono = [0x80u8, 0x80u8];
        composite_dxgi_pointer_bgra(
            &mut bgra,
            32,
            32,
            DXGI_POINTER_MONOCHROME,
            1,
            2,
            1,
            &mono,
            10,
            10,
            1.0,
            1.0,
        );
        let inv = (10 * 32 + 10) * 4;
        assert_eq!(&bgra[inv..inv + 4], &[205, 205, 205, 255]);
    }
}
