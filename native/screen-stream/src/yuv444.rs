//! BT.709 Video-Range BGRA -> 双路 NV12 (Main + Aux) 拆分，与 TS/WebGL2 端 1:1 互逆。

#[derive(Debug, Clone)]
pub struct Nv12Frame {
    #[allow(dead_code)]
    pub width: usize,
    #[allow(dead_code)]
    pub height: usize,
    pub y: Vec<u8>,
    pub uv: Vec<u8>,
}

#[derive(Debug, Clone)]
pub struct DualNv12Frames {
    pub main: Nv12Frame,
    pub aux: Nv12Frame,
}

#[inline]
fn clamp_u8(v: i32) -> u8 {
    v.clamp(0, 255) as u8
}

#[inline]
fn bgra_to_yuv709(b: u8, g: u8, r: u8) -> (u8, u8, u8) {
    let r = r as i32;
    let g = g as i32;
    let b = b as i32;
    let y = clamp_u8(((47 * r + 157 * g + 16 * b + 128) >> 8) + 16);
    let u = clamp_u8(((-26 * r - 87 * g + 112 * b + 128) >> 8) + 128);
    let v = clamp_u8(((112 * r - 102 * g - 10 * b + 128) >> 8) + 128);
    (y, u, v)
}

/// 将 BGRA8888 转为标准单路 4:2:0 NV12（供 H.264 / HEVC 单路硬编使用）。
pub fn bgra_to_nv12(bgra: &[u8], width: usize, height: usize) -> Nv12Frame {
    let w = width & !1;
    let h = height & !1;
    let mut y = vec![0u8; w * h];
    let mut uv = vec![0u8; w * (h / 2)];
    for row in (0..h).step_by(2) {
        let uv_row = (row / 2) * w;
        for col in (0..w).step_by(2) {
            let i00 = (row * width + col) * 4;
            let i10 = i00 + 4;
            let i01 = ((row + 1) * width + col) * 4;
            let i11 = i01 + 4;

            let (y00, u00, v00) = bgra_to_yuv709(bgra[i00], bgra[i00 + 1], bgra[i00 + 2]);
            let (y10, u10, v10) = bgra_to_yuv709(bgra[i10], bgra[i10 + 1], bgra[i10 + 2]);
            let (y01, u01, v01) = bgra_to_yuv709(bgra[i01], bgra[i01 + 1], bgra[i01 + 2]);
            let (y11, u11, v11) = bgra_to_yuv709(bgra[i11], bgra[i11 + 1], bgra[i11 + 2]);

            let p0 = row * w + col;
            let p1 = (row + 1) * w + col;
            y[p0] = y00;
            y[p0 + 1] = y10;
            y[p1] = y01;
            y[p1 + 1] = y11;

            uv[uv_row + col] = ((u00 as u16 + u10 as u16 + u01 as u16 + u11 as u16 + 2) >> 2) as u8;
            uv[uv_row + col + 1] =
                ((v00 as u16 + v10 as u16 + v01 as u16 + v11 as u16 + 2) >> 2) as u8;
        }
    }
    Nv12Frame {
        width: w,
        height: h,
        y,
        uv,
    }
}

/// 将 BGRA8888 拆成 Main + Aux 两帧标准 4:2:0 NV12，前端 GPU Shader 还原全色度 YUV 4:4:4。
pub fn split_bgra_to_dual_nv12(bgra: &[u8], width: usize, height: usize) -> DualNv12Frames {
    let w = width & !1;
    let h = height & !1;
    let mut main_y = vec![0u8; w * h];
    let mut main_uv = vec![0u8; w * (h / 2)];
    let mut aux_y = vec![0u8; w * h];
    let mut aux_uv = vec![0u8; w * (h / 2)];

    for row in (0..h).step_by(2) {
        let uv_row = (row / 2) * w;
        for col in (0..w).step_by(2) {
            let i00 = (row * width + col) * 4;
            let i10 = i00 + 4;
            let i01 = ((row + 1) * width + col) * 4;
            let i11 = i01 + 4;

            let (y00, u00, v00) = bgra_to_yuv709(bgra[i00], bgra[i00 + 1], bgra[i00 + 2]);
            let (y10, u10, v10) = bgra_to_yuv709(bgra[i10], bgra[i10 + 1], bgra[i10 + 2]);
            let (y01, u01, v01) = bgra_to_yuv709(bgra[i01], bgra[i01 + 1], bgra[i01 + 2]);
            let (y11, u11, v11) = bgra_to_yuv709(bgra[i11], bgra[i11 + 1], bgra[i11 + 2]);

            let p0 = row * w + col;
            let p1 = (row + 1) * w + col;
            main_y[p0] = y00;
            main_y[p0 + 1] = y10;
            main_y[p1] = y01;
            main_y[p1 + 1] = y11;

            main_uv[uv_row + col] = u00;
            main_uv[uv_row + col + 1] = v00;

            aux_y[p0] = u10;
            aux_y[p0 + 1] = v10;
            aux_y[p1] = u01;
            aux_y[p1 + 1] = v01;

            aux_uv[uv_row + col] = u11;
            aux_uv[uv_row + col + 1] = v11;
        }
    }

    DualNv12Frames {
        main: Nv12Frame {
            width: w,
            height: h,
            y: main_y,
            uv: main_uv,
        },
        aux: Nv12Frame {
            width: w,
            height: h,
            y: aux_y,
            uv: aux_uv,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn yuv709_to_rgba(y: u8, u: u8, v: u8) -> [u8; 4] {
        let c = y as i32 - 16;
        let d = u as i32 - 128;
        let e = v as i32 - 128;
        let ys = 298 * c;
        [
            clamp_u8((ys + 459 * e + 128) >> 8),
            clamp_u8((ys - 55 * d - 136 * e + 128) >> 8),
            clamp_u8((ys + 541 * d + 128) >> 8),
            255,
        ]
    }

    #[test]
    fn dual_nv12_preserves_full_chroma_for_single_pixel_stripes() {
        // BGRA 4x2 高对比单像素红/蓝/绿/白条纹
        let bgra: Vec<u8> = vec![
            20, 20, 240, 255, 240, 20, 20, 255, 20, 220, 20, 255, 235, 235, 235, 255, 20, 220, 240,
            255, 220, 20, 220, 255, 220, 220, 20, 255, 25, 25, 25, 255,
        ];
        let dual = split_bgra_to_dual_nv12(&bgra, 4, 2);
        for row in (0..2).step_by(2) {
            for col in (0..4).step_by(2) {
                let p00 = row * 4 + col;
                let p01 = (row + 1) * 4 + col;
                let uv = (row / 2) * 4 + col;
                let restored = [
                    yuv709_to_rgba(dual.main.y[p00], dual.main.uv[uv], dual.main.uv[uv + 1]),
                    yuv709_to_rgba(dual.main.y[p00 + 1], dual.aux.y[p00], dual.aux.y[p00 + 1]),
                    yuv709_to_rgba(dual.main.y[p01], dual.aux.y[p01], dual.aux.y[p01 + 1]),
                    yuv709_to_rgba(dual.main.y[p01 + 1], dual.aux.uv[uv], dual.aux.uv[uv + 1]),
                ];
                let expected_idx = [p00, p00 + 1, p01, p01 + 1];
                for (k, &idx) in expected_idx.iter().enumerate() {
                    let b = bgra[idx * 4];
                    let g = bgra[idx * 4 + 1];
                    let r = bgra[idx * 4 + 2];
                    assert!((restored[k][0] as i32 - r as i32).abs() <= 6);
                    assert!((restored[k][1] as i32 - g as i32).abs() <= 6);
                    assert!((restored[k][2] as i32 - b as i32).abs() <= 6);
                }
            }
        }
    }
}
