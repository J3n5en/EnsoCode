//! BT.709 Video-Range BGRA -> 单路/双路 NV12（常驻线程池并行 + 缓冲区复用）。

use crate::pool::parallel_for_chunks;

#[derive(Debug, Clone, Default)]
pub struct Nv12Frame {
    #[allow(dead_code)]
    pub width: usize,
    #[allow(dead_code)]
    pub height: usize,
    pub y: Vec<u8>,
    pub uv: Vec<u8>,
}

#[derive(Debug, Clone, Default)]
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

#[inline(always)]
fn bgra_to_nv12_row_pair_scalar(
    r0: &[u8],
    r1: &[u8],
    y0_row: &mut [u8],
    y1_row: &mut [u8],
    uv_row: &mut [u8],
    start_col: usize,
    w: usize,
) {
    let mut col = start_col;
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

#[cfg(any(target_arch = "x86", target_arch = "x86_64"))]
#[target_feature(enable = "avx2")]
unsafe fn bgra_to_nv12_row_pair_avx2(
    r0: &[u8],
    r1: &[u8],
    y0_row: &mut [u8],
    y1_row: &mut [u8],
    uv_row: &mut [u8],
    w: usize,
) {
    #[cfg(target_arch = "x86")]
    use std::arch::x86::*;
    #[cfg(target_arch = "x86_64")]
    use std::arch::x86_64::*;

    let mask_ff = _mm256_set1_epi32(0xFF);
    let c_yr = _mm256_set1_epi16(47);
    let c_yg = _mm256_set1_epi16(157);
    let c_yb = _mm256_set1_epi16(16);
    let c_ur = _mm256_set1_epi16(-26);
    let c_ug = _mm256_set1_epi16(-87);
    let c_ub = _mm256_set1_epi16(112);
    let c_vr = _mm256_set1_epi16(112);
    let c_vg = _mm256_set1_epi16(-102);
    let c_vb = _mm256_set1_epi16(-10);
    let c_128 = _mm256_set1_epi16(128);
    let c_16 = _mm256_set1_epi16(16);
    let c_2 = _mm256_set1_epi16(2);
    let perm_y = _mm256_setr_epi32(0, 4, 1, 5, 2, 6, 3, 7);
    let shuf_uv = _mm_setr_epi8(0, 4, 1, 5, 8, 12, 9, 13, 2, 6, 3, 7, 10, 14, 11, 15);

    let r0_ptr = r0.as_ptr();
    let r1_ptr = r1.as_ptr();
    let y0_ptr = y0_row.as_mut_ptr();
    let y1_ptr = y1_row.as_mut_ptr();
    let uv_ptr = uv_row.as_mut_ptr();

    let mut col = 0usize;
    let simd_end = w & !15;
    while col < simd_end {
        let byte_off = col * 4;
        let a0 = _mm256_loadu_si256(r0_ptr.add(byte_off) as *const __m256i);
        let a1 = _mm256_loadu_si256(r0_ptr.add(byte_off + 32) as *const __m256i);
        let b0 = _mm256_packus_epi32(_mm256_and_si256(a0, mask_ff), _mm256_and_si256(a1, mask_ff));
        let g0 = _mm256_packus_epi32(
            _mm256_and_si256(_mm256_srli_epi32::<8>(a0), mask_ff),
            _mm256_and_si256(_mm256_srli_epi32::<8>(a1), mask_ff),
        );
        let r_0 = _mm256_packus_epi32(
            _mm256_and_si256(_mm256_srli_epi32::<16>(a0), mask_ff),
            _mm256_and_si256(_mm256_srli_epi32::<16>(a1), mask_ff),
        );

        let c0 = _mm256_loadu_si256(r1_ptr.add(byte_off) as *const __m256i);
        let c1 = _mm256_loadu_si256(r1_ptr.add(byte_off + 32) as *const __m256i);
        let b1 = _mm256_packus_epi32(_mm256_and_si256(c0, mask_ff), _mm256_and_si256(c1, mask_ff));
        let g1 = _mm256_packus_epi32(
            _mm256_and_si256(_mm256_srli_epi32::<8>(c0), mask_ff),
            _mm256_and_si256(_mm256_srli_epi32::<8>(c1), mask_ff),
        );
        let r_1 = _mm256_packus_epi32(
            _mm256_and_si256(_mm256_srli_epi32::<16>(c0), mask_ff),
            _mm256_and_si256(_mm256_srli_epi32::<16>(c1), mask_ff),
        );

        // Y uses unsigned 16-bit arithmetic: max 220*255 + 128 = 56,228 <= 65,535.
        let y0_sum = _mm256_add_epi16(
            _mm256_add_epi16(_mm256_mullo_epi16(r_0, c_yr), _mm256_mullo_epi16(g0, c_yg)),
            _mm256_add_epi16(_mm256_mullo_epi16(b0, c_yb), c_128),
        );
        let y0_i16 = _mm256_add_epi16(_mm256_srli_epi16::<8>(y0_sum), c_16);

        let y1_sum = _mm256_add_epi16(
            _mm256_add_epi16(_mm256_mullo_epi16(r_1, c_yr), _mm256_mullo_epi16(g1, c_yg)),
            _mm256_add_epi16(_mm256_mullo_epi16(b1, c_yb), c_128),
        );
        let y1_i16 = _mm256_add_epi16(_mm256_srli_epi16::<8>(y1_sum), c_16);

        let y01 = _mm256_permutevar8x32_epi32(_mm256_packus_epi16(y0_i16, y1_i16), perm_y);
        _mm_storeu_si128(y0_ptr.add(col) as *mut __m128i, _mm256_castsi256_si128(y01));
        _mm_storeu_si128(
            y1_ptr.add(col) as *mut __m128i,
            _mm256_extracti128_si256::<1>(y01),
        );

        // U and V fit inside signed i16 ([-28687, +28688]).
        let u0_sum = _mm256_add_epi16(
            _mm256_add_epi16(_mm256_mullo_epi16(r_0, c_ur), _mm256_mullo_epi16(g0, c_ug)),
            _mm256_add_epi16(_mm256_mullo_epi16(b0, c_ub), c_128),
        );
        let u0 = _mm256_add_epi16(_mm256_srai_epi16::<8>(u0_sum), c_128);

        let u1_sum = _mm256_add_epi16(
            _mm256_add_epi16(_mm256_mullo_epi16(r_1, c_ur), _mm256_mullo_epi16(g1, c_ug)),
            _mm256_add_epi16(_mm256_mullo_epi16(b1, c_ub), c_128),
        );
        let u1 = _mm256_add_epi16(_mm256_srai_epi16::<8>(u1_sum), c_128);

        let v0_sum = _mm256_add_epi16(
            _mm256_add_epi16(_mm256_mullo_epi16(r_0, c_vr), _mm256_mullo_epi16(g0, c_vg)),
            _mm256_add_epi16(_mm256_mullo_epi16(b0, c_vb), c_128),
        );
        let v0 = _mm256_add_epi16(_mm256_srai_epi16::<8>(v0_sum), c_128);

        let v1_sum = _mm256_add_epi16(
            _mm256_add_epi16(_mm256_mullo_epi16(r_1, c_vr), _mm256_mullo_epi16(g1, c_vg)),
            _mm256_add_epi16(_mm256_mullo_epi16(b1, c_vb), c_128),
        );
        let v1 = _mm256_add_epi16(_mm256_srai_epi16::<8>(v1_sum), c_128);

        let u_vsum = _mm256_add_epi16(u0, u1);
        let v_vsum = _mm256_add_epi16(v0, v1);
        let uv_hsum = _mm256_hadd_epi16(u_vsum, v_vsum);
        let uv_avg = _mm256_srli_epi16::<2>(_mm256_add_epi16(uv_hsum, c_2));

        let uv_lo = _mm256_castsi256_si128(uv_avg);
        let uv_hi = _mm256_extracti128_si256::<1>(uv_avg);
        let uv_packed = _mm_shuffle_epi8(_mm_packus_epi16(uv_lo, uv_hi), shuf_uv);
        _mm_storeu_si128(uv_ptr.add(col) as *mut __m128i, uv_packed);

        col += 16;
    }

    if col < w {
        bgra_to_nv12_row_pair_scalar(r0, r1, y0_row, y1_row, uv_row, col, w);
    }
}

/// 将 BGRA8888 直接写入调用方提供的 Y / UV 平面（例如复用的 `IMFMediaBuffer`），
/// 在 x86/x86_64 支持 AVX2 时自动派发 AVX2 向量化路径，否则回退标量路径。
pub fn bgra_to_nv12_planes(
    bgra: &[u8],
    width: usize,
    height: usize,
    y_dst: &mut [u8],
    uv_dst: &mut [u8],
) {
    let w = width & !1;
    let h = height & !1;
    let pair_rows = h / 2;
    let src_stride = width * 4;

    assert!(y_dst.len() >= w * h, "y_dst too small");
    assert!(uv_dst.len() >= w * pair_rows, "uv_dst too small");

    #[cfg(any(target_arch = "x86", target_arch = "x86_64"))]
    let use_avx2 = is_x86_feature_detected!("avx2");

    let y_base = y_dst.as_mut_ptr() as usize;
    let uv_base = uv_dst.as_mut_ptr() as usize;

    parallel_for_chunks(pair_rows, 32, move |pair_start, pair_count| {
        // SAFETY: 各 worker 仅写各自互不重叠的 `[pair_start..pair_start+pair_count]` 行区间
        let y_slice = unsafe {
            std::slice::from_raw_parts_mut(
                (y_base as *mut u8).add(pair_start * 2 * w),
                pair_count * 2 * w,
            )
        };
        let uv_slice = unsafe {
            std::slice::from_raw_parts_mut((uv_base as *mut u8).add(pair_start * w), pair_count * w)
        };
        for p in 0..pair_count {
            let row = (pair_start + p) * 2;
            let r0 = &bgra[row * src_stride..row * src_stride + w * 4];
            let r1 = &bgra[(row + 1) * src_stride..(row + 1) * src_stride + w * 4];
            let (y0_row, y1_row) = y_slice[(p * 2) * w..(p * 2 + 2) * w].split_at_mut(w);
            let uv_row = &mut uv_slice[p * w..(p + 1) * w];

            #[cfg(any(target_arch = "x86", target_arch = "x86_64"))]
            if use_avx2 {
                // SAFETY: `use_avx2` verified via `is_x86_feature_detected!("avx2")`.
                unsafe {
                    bgra_to_nv12_row_pair_avx2(r0, r1, y0_row, y1_row, uv_row, w);
                }
                continue;
            }
            bgra_to_nv12_row_pair_scalar(r0, r1, y0_row, y1_row, uv_row, 0, w);
        }
    });
}

/// 复用 `out` 缓冲区将 BGRA8888 转为标准单路 4:2:0 NV12（零每帧堆分配）。
pub fn bgra_to_nv12_into(bgra: &[u8], width: usize, height: usize, out: &mut Nv12Frame) {
    let w = width & !1;
    let h = height & !1;
    let pair_rows = h / 2;

    out.width = w;
    out.height = h;
    let y_len = w * h;
    let uv_len = w * pair_rows;
    if out.y.len() != y_len {
        out.y.resize(y_len, 0);
    }
    if out.uv.len() != uv_len {
        out.uv.resize(uv_len, 0);
    }

    bgra_to_nv12_planes(bgra, width, height, &mut out.y, &mut out.uv);
}

/// 将 BGRA8888 转为标准单路 4:2:0 NV12。
#[allow(dead_code)]
pub fn bgra_to_nv12(bgra: &[u8], width: usize, height: usize) -> Nv12Frame {
    let mut out = Nv12Frame::default();
    bgra_to_nv12_into(bgra, width, height, &mut out);
    out
}

/// 复用 `out` 缓冲区将 BGRA8888 拆成 Main + Aux 两帧标准 4:2:0 NV12。
pub fn split_bgra_to_dual_nv12_into(
    bgra: &[u8],
    width: usize,
    height: usize,
    out: &mut DualNv12Frames,
) {
    let w = width & !1;
    let h = height & !1;
    let pair_rows = h / 2;
    let src_stride = width * 4;
    let y_len = w * h;
    let uv_len = w * pair_rows;

    for slot in [&mut out.main, &mut out.aux] {
        slot.width = w;
        slot.height = h;
        if slot.y.len() != y_len {
            slot.y.resize(y_len, 0);
        }
        if slot.uv.len() != uv_len {
            slot.uv.resize(uv_len, 0);
        }
    }

    let my_base = out.main.y.as_mut_ptr() as usize;
    let muv_base = out.main.uv.as_mut_ptr() as usize;
    let ay_base = out.aux.y.as_mut_ptr() as usize;
    let auv_base = out.aux.uv.as_mut_ptr() as usize;

    parallel_for_chunks(pair_rows, 32, move |pair_start, pair_count| {
        // SAFETY: 各 worker 写入互不重叠的行区间
        let my_slice = unsafe {
            std::slice::from_raw_parts_mut(
                (my_base as *mut u8).add(pair_start * 2 * w),
                pair_count * 2 * w,
            )
        };
        let muv_slice = unsafe {
            std::slice::from_raw_parts_mut(
                (muv_base as *mut u8).add(pair_start * w),
                pair_count * w,
            )
        };
        let ay_slice = unsafe {
            std::slice::from_raw_parts_mut(
                (ay_base as *mut u8).add(pair_start * 2 * w),
                pair_count * 2 * w,
            )
        };
        let auv_slice = unsafe {
            std::slice::from_raw_parts_mut(
                (auv_base as *mut u8).add(pair_start * w),
                pair_count * w,
            )
        };
        for p in 0..pair_count {
            let row = (pair_start + p) * 2;
            let r0 = &bgra[row * src_stride..row * src_stride + w * 4];
            let r1 = &bgra[(row + 1) * src_stride..(row + 1) * src_stride + w * 4];
            let (my0, my1) = my_slice[(p * 2) * w..(p * 2 + 2) * w].split_at_mut(w);
            let muv = &mut muv_slice[p * w..(p + 1) * w];
            let (ay0, ay1) = ay_slice[(p * 2) * w..(p * 2 + 2) * w].split_at_mut(w);
            let auv = &mut auv_slice[p * w..(p + 1) * w];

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
    });
}

#[allow(dead_code)]
pub fn split_bgra_to_dual_nv12(bgra: &[u8], width: usize, height: usize) -> DualNv12Frames {
    let mut out = DualNv12Frames::default();
    split_bgra_to_dual_nv12_into(bgra, width, height, &mut out);
    out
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

    fn bgra_to_nv12_scalar_ref(bgra: &[u8], width: usize, height: usize) -> Nv12Frame {
        let w = width & !1;
        let h = height & !1;
        let pair_rows = h / 2;
        let src_stride = width * 4;
        let mut y = vec![0u8; w * h];
        let mut uv = vec![0u8; w * pair_rows];
        for p in 0..pair_rows {
            let row = p * 2;
            let r0 = &bgra[row * src_stride..row * src_stride + w * 4];
            let r1 = &bgra[(row + 1) * src_stride..(row + 1) * src_stride + w * 4];
            let (y0_row, y1_row) = y[row * w..(row + 2) * w].split_at_mut(w);
            let uv_row = &mut uv[p * w..(p + 1) * w];
            bgra_to_nv12_row_pair_scalar(r0, r1, y0_row, y1_row, uv_row, 0, w);
        }
        Nv12Frame {
            width: w,
            height: h,
            y,
            uv,
        }
    }

    #[test]
    fn bgra_to_nv12_avx2_matches_scalar() {
        for &(width, height) in &[
            (2, 2),
            (3, 3),
            (14, 6),
            (16, 4),
            (17, 5),
            (18, 6),
            (30, 8),
            (32, 8),
            (33, 9),
            (50, 68),
            (318, 132),
            (516, 130),
        ] {
            let mut bgra = vec![0u8; width * height * 4];
            for (i, px) in bgra.as_chunks_mut::<4>().0.iter_mut().enumerate() {
                px[0] = ((i * 13 + 7) & 0xff) as u8;
                px[1] = ((i * 29 + 19) & 0xff) as u8;
                px[2] = ((i * 53 + 211) & 0xff) as u8;
                px[3] = 255;
            }
            // Also inject extreme black & white pixels to stress i16/u16 bounds.
            if bgra.len() >= 16 {
                bgra[0..4].copy_from_slice(&[0, 0, 0, 255]);
                bgra[4..8].copy_from_slice(&[255, 255, 255, 255]);
                bgra[8..12].copy_from_slice(&[255, 0, 0, 255]);
                bgra[12..16].copy_from_slice(&[0, 0, 255, 255]);
            }

            let expected = bgra_to_nv12_scalar_ref(&bgra, width, height);
            let actual = bgra_to_nv12(&bgra, width, height);
            assert_eq!(actual.width, expected.width);
            assert_eq!(actual.height, expected.height);
            assert_eq!(actual.y.len(), expected.y.len());
            assert_eq!(actual.uv.len(), expected.uv.len());
            for (i, (&a, &e)) in actual.y.iter().zip(expected.y.iter()).enumerate() {
                assert!(
                    (a as i16 - e as i16).abs() <= 1,
                    "Y mismatch at {width}x{height} idx={i}: actual={a} expected={e}"
                );
            }
            for (i, (&a, &e)) in actual.uv.iter().zip(expected.uv.iter()).enumerate() {
                assert!(
                    (a as i16 - e as i16).abs() <= 1,
                    "UV mismatch at {width}x{height} idx={i}: actual={a} expected={e}"
                );
            }
        }
    }
}
