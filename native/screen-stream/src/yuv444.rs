//! BT.709 Video-Range BGRA -> 单路/双路 NV12（多线程分片并行），与 TS/WebGL2 端 1:1 互逆。

use std::thread;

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

#[inline(always)]
fn clamp_u8(v: i32) -> u8 {
    v.clamp(0, 255) as u8
}

#[inline(always)]
fn bgra_to_yuv709(b: u8, g: u8, r: u8) -> (u8, u8, u8) {
    let r = r as i32;
    let g = g as i32;
    let b = b as i32;
    let y = clamp_u8(((47 * r + 157 * g + 16 * b + 128) >> 8) + 16);
    let u = clamp_u8(((-26 * r - 87 * g + 112 * b + 128) >> 8) + 128);
    let v = clamp_u8(((112 * r - 102 * g - 10 * b + 128) >> 8) + 128);
    (y, u, v)
}

fn worker_count(pair_rows: usize) -> usize {
    if pair_rows < 64 {
        return 1;
    }
    thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1)
        .clamp(1, 8)
        .min(pair_rows / 32)
        .max(1)
}

fn convert_nv12_band(
    bgra: &[u8],
    src_stride: usize,
    w: usize,
    pair_start: usize,
    pair_count: usize,
    y_out: &mut [u8],
    uv_out: &mut [u8],
) {
    for p in 0..pair_count {
        let row = (pair_start + p) * 2;
        let r0 = &bgra[row * src_stride..row * src_stride + w * 4];
        let r1 = &bgra[(row + 1) * src_stride..(row + 1) * src_stride + w * 4];
        let (y0_row, y1_row) = y_out[(p * 2) * w..(p * 2 + 2) * w].split_at_mut(w);
        let uv_row = &mut uv_out[p * w..(p + 1) * w];

        let mut col = 0usize;
        while col < w {
            let o0 = col * 4;
            let o1 = o0 + 4;
            let (y00, u00, v00) = bgra_to_yuv709(r0[o0], r0[o0 + 1], r0[o0 + 2]);
            let (y10, u10, v10) = bgra_to_yuv709(r0[o1], r0[o1 + 1], r0[o1 + 2]);
            let (y01, u01, v01) = bgra_to_yuv709(r1[o0], r1[o0 + 1], r1[o0 + 2]);
            let (y11, u11, v11) = bgra_to_yuv709(r1[o1], r1[o1 + 1], r1[o1 + 2]);

            y0_row[col] = y00;
            y0_row[col + 1] = y10;
            y1_row[col] = y01;
            y1_row[col + 1] = y11;

            uv_row[col] = ((u00 as u16 + u10 as u16 + u01 as u16 + u11 as u16 + 2) >> 2) as u8;
            uv_row[col + 1] = ((v00 as u16 + v10 as u16 + v01 as u16 + v11 as u16 + 2) >> 2) as u8;
            col += 2;
        }
    }
}

/// 将 BGRA8888 转为标准单路 4:2:0 NV12（供 H.264 / HEVC 单路硬编使用）。
pub fn bgra_to_nv12(bgra: &[u8], width: usize, height: usize) -> Nv12Frame {
    let w = width & !1;
    let h = height & !1;
    let pair_rows = h / 2;
    let src_stride = width * 4;
    let mut y = vec![0u8; w * h];
    let mut uv = vec![0u8; w * pair_rows];

    let workers = worker_count(pair_rows);
    if workers <= 1 {
        convert_nv12_band(bgra, src_stride, w, 0, pair_rows, &mut y, &mut uv);
    } else {
        let pairs_per_chunk = pair_rows.div_ceil(workers);
        thread::scope(|s| {
            let mut y_rem = y.as_mut_slice();
            let mut uv_rem = uv.as_mut_slice();
            let mut start = 0usize;
            while start < pair_rows {
                let count = (pair_rows - start).min(pairs_per_chunk);
                let (y_chunk, y_next) = y_rem.split_at_mut(count * 2 * w);
                let (uv_chunk, uv_next) = uv_rem.split_at_mut(count * w);
                y_rem = y_next;
                uv_rem = uv_next;
                let pair_start = start;
                s.spawn(move || {
                    convert_nv12_band(bgra, src_stride, w, pair_start, count, y_chunk, uv_chunk);
                });
                start += count;
            }
        });
    }

    Nv12Frame {
        width: w,
        height: h,
        y,
        uv,
    }
}

#[allow(clippy::too_many_arguments)]
fn convert_dual_nv12_band(
    bgra: &[u8],
    src_stride: usize,
    w: usize,
    pair_start: usize,
    pair_count: usize,
    main_y: &mut [u8],
    main_uv: &mut [u8],
    aux_y: &mut [u8],
    aux_uv: &mut [u8],
) {
    for p in 0..pair_count {
        let row = (pair_start + p) * 2;
        let r0 = &bgra[row * src_stride..row * src_stride + w * 4];
        let r1 = &bgra[(row + 1) * src_stride..(row + 1) * src_stride + w * 4];
        let (my0, my1) = main_y[(p * 2) * w..(p * 2 + 2) * w].split_at_mut(w);
        let muv = &mut main_uv[p * w..(p + 1) * w];
        let (ay0, ay1) = aux_y[(p * 2) * w..(p * 2 + 2) * w].split_at_mut(w);
        let auv = &mut aux_uv[p * w..(p + 1) * w];

        let mut col = 0usize;
        while col < w {
            let o0 = col * 4;
            let o1 = o0 + 4;
            let (y00, u00, v00) = bgra_to_yuv709(r0[o0], r0[o0 + 1], r0[o0 + 2]);
            let (y10, u10, v10) = bgra_to_yuv709(r0[o1], r0[o1 + 1], r0[o1 + 2]);
            let (y01, u01, v01) = bgra_to_yuv709(r1[o0], r1[o0 + 1], r1[o0 + 2]);
            let (y11, u11, v11) = bgra_to_yuv709(r1[o1], r1[o1 + 1], r1[o1 + 2]);

            my0[col] = y00;
            my0[col + 1] = y10;
            my1[col] = y01;
            my1[col + 1] = y11;

            muv[col] = u00;
            muv[col + 1] = v00;

            ay0[col] = u10;
            ay0[col + 1] = v10;
            ay1[col] = u01;
            ay1[col + 1] = v01;

            auv[col] = u11;
            auv[col + 1] = v11;
            col += 2;
        }
    }
}

/// 将 BGRA8888 拆成 Main + Aux 两帧标准 4:2:0 NV12，前端 GPU Shader 还原全色度 YUV 4:4:4。
pub fn split_bgra_to_dual_nv12(bgra: &[u8], width: usize, height: usize) -> DualNv12Frames {
    let w = width & !1;
    let h = height & !1;
    let pair_rows = h / 2;
    let src_stride = width * 4;
    let mut main_y = vec![0u8; w * h];
    let mut main_uv = vec![0u8; w * pair_rows];
    let mut aux_y = vec![0u8; w * h];
    let mut aux_uv = vec![0u8; w * pair_rows];

    let workers = worker_count(pair_rows);
    if workers <= 1 {
        convert_dual_nv12_band(
            bgra,
            src_stride,
            w,
            0,
            pair_rows,
            &mut main_y,
            &mut main_uv,
            &mut aux_y,
            &mut aux_uv,
        );
    } else {
        let pairs_per_chunk = pair_rows.div_ceil(workers);
        thread::scope(|s| {
            let mut my_rem = main_y.as_mut_slice();
            let mut muv_rem = main_uv.as_mut_slice();
            let mut ay_rem = aux_y.as_mut_slice();
            let mut auv_rem = aux_uv.as_mut_slice();
            let mut start = 0usize;
            while start < pair_rows {
                let count = (pair_rows - start).min(pairs_per_chunk);
                let (my_c, my_n) = my_rem.split_at_mut(count * 2 * w);
                let (muv_c, muv_n) = muv_rem.split_at_mut(count * w);
                let (ay_c, ay_n) = ay_rem.split_at_mut(count * 2 * w);
                let (auv_c, auv_n) = auv_rem.split_at_mut(count * w);
                my_rem = my_n;
                muv_rem = muv_n;
                ay_rem = ay_n;
                auv_rem = auv_n;
                let pair_start = start;
                s.spawn(move || {
                    convert_dual_nv12_band(
                        bgra, src_stride, w, pair_start, count, my_c, muv_c, ay_c, auv_c,
                    );
                });
                start += count;
            }
        });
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

    #[test]
    fn parallel_nv12_matches_expected_layout_on_hd_frame() {
        let (w, h) = (320, 180);
        let mut bgra = vec![0u8; w * h * 4];
        for (i, px) in bgra.as_chunks_mut::<4>().0.iter_mut().enumerate() {
            px[0] = (i & 0xff) as u8;
            px[1] = ((i * 3) & 0xff) as u8;
            px[2] = ((i * 7) & 0xff) as u8;
            px[3] = 255;
        }
        let nv12 = bgra_to_nv12(&bgra, w, h);
        assert_eq!(nv12.y.len(), w * h);
        assert_eq!(nv12.uv.len(), w * (h / 2));
        let dual = split_bgra_to_dual_nv12(&bgra, w, h);
        assert_eq!(dual.main.y, nv12.y);
    }
}
