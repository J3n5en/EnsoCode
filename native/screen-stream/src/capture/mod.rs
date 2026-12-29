pub mod cursor;
pub mod stub;

#[cfg(target_os = "macos")]
pub mod macos;

#[cfg(target_os = "windows")]
pub mod windows;

use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::Deserialize;

use crate::pool::parallel_for_chunks;

pub const MIN_CROP_DIM: u32 = 16;

/// Sub-rectangle in captured display pixel coordinates (`0..display_width`, `0..display_height`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
pub struct CropRect {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

impl CropRect {
    /// Clamps this rectangle inside `(src_w, src_h)` ensuring `width >= 16` and `height >= 16`
    /// (bounded by `src_w`/`src_h` if smaller than 16). Returns `None` if `src_w < 2 || src_h < 2`.
    pub fn clamp_to_bounds(self, src_w: usize, src_h: usize) -> Option<Self> {
        if src_w < 2 || src_h < 2 {
            return None;
        }
        let min_w = (MIN_CROP_DIM as usize).min(src_w);
        let min_h = (MIN_CROP_DIM as usize).min(src_h);
        let x = (self.x as usize).min(src_w - min_w);
        let y = (self.y as usize).min(src_h - min_h);
        let width = (self.width as usize).max(min_w).min(src_w - x);
        let height = (self.height as usize).max(min_h).min(src_h - y);
        Some(Self {
            x: x as u32,
            y: y as u32,
            width: width as u32,
            height: height as u32,
        })
    }
}

/// 超长封闭 GOP：省下周期性 IDR 的码率大脉冲，把预算留给滚动 P 帧；丢包由观看端 PLI 在 <1 RTT 内按需补关键帧
#[allow(dead_code)]
pub(crate) const ULTRA_LONG_GOP_FRAMES: u32 = 7_200;

/// 停滚后的静止精修帧参数（对齐 kuku-remote：每 ~120ms 发 1 帧残差精修 P 帧，最多 3 轮后归零 0 KB/s）
pub(crate) const STATIC_REFINE_MAX_PASSES: u8 = 3;
pub(crate) const STATIC_REFINE_INTERVAL: Duration = Duration::from_millis(120);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[allow(dead_code)]
pub(crate) struct QpBounds {
    pub min_qp: u32,
    pub max_qp: u32,
    pub quality_pct: u32,
}

/// 按分辨率和目标码率动态计算 H.264/HEVC 的 `(min_qp, max_qp, quality_pct)`：
/// 高码率（局域网/2K/4K）压到 `max_qp = 22..26` 保文字锐度；窄带/中继平滑放宽到 `40..42` 防止 VBV 溢出花屏。
#[allow(dead_code)]
pub(crate) fn calc_qp_bounds(width: usize, height: usize, bitrate_kbps: u32) -> QpBounds {
    let pixels = (width.max(16) as u64).saturating_mul(height.max(16) as u64);
    let base_kbps = ((pixels * 6_000) / (1920 * 1080)).clamp(800, 24_000) as f32;
    let ratio = (bitrate_kbps.max(200) as f32 / base_kbps).clamp(0.0, 2.5);
    let t = (ratio / 2.0).clamp(0.0, 1.0);
    let min_qp = ((24.0 + (12.0 - 24.0) * t).round() as u32).clamp(10, 26);
    let max_qp = ((42.0 + (22.0 - 42.0) * t).round() as u32).clamp(min_qp + 6, 44);
    let quality_pct = ((40.0 + 55.0 * t).round() as u32).clamp(40, 96);
    QpBounds {
        min_qp,
        max_qp,
        quality_pct,
    }
}

/// 静止残差精修帧专用码率与 QP：零运动低频脉冲，不冲击带宽，快速把滚动残影锐化到 QP <= 24
#[allow(dead_code)]
pub(crate) fn static_refinement_rate(
    normal_kbps: u32,
    width: usize,
    height: usize,
) -> (u32, QpBounds) {
    let boosted_kbps = normal_kbps
        .saturating_mul(3)
        .clamp(8_000, 45_000)
        .max(normal_kbps);
    let base = calc_qp_bounds(width, height, boosted_kbps);
    let qp = QpBounds {
        min_qp: base.min_qp.min(14),
        max_qp: base.max_qp.min(24).max(base.min_qp.min(14) + 4),
        quality_pct: base.quality_pct.max(90),
    };
    (boosted_kbps, qp)
}

/// 跟踪运动→静止过渡，在画面停稳后按固定节奏安排最多 3 轮精修 P 帧，随后完全静默（0 KB/s）
#[derive(Debug, Clone)]
pub(crate) struct StaticRefinementTracker {
    active: bool,
    passes_sent: u8,
    last_event_at: Instant,
}

impl Default for StaticRefinementTracker {
    fn default() -> Self {
        Self::new()
    }
}

impl StaticRefinementTracker {
    pub(crate) fn new() -> Self {
        Self {
            active: false,
            passes_sent: 0,
            last_event_at: Instant::now(),
        }
    }

    pub(crate) fn reset(&mut self) {
        self.active = false;
        self.passes_sent = 0;
    }

    pub(crate) fn on_motion(&mut self, now: Instant) {
        self.active = true;
        self.passes_sent = 0;
        self.last_event_at = now;
    }

    pub(crate) fn should_refine(&self, now: Instant) -> bool {
        self.active
            && self.passes_sent < STATIC_REFINE_MAX_PASSES
            && now.saturating_duration_since(self.last_event_at) >= STATIC_REFINE_INTERVAL
    }

    pub(crate) fn on_refined(&mut self, now: Instant) {
        self.passes_sent = self.passes_sent.saturating_add(1);
        self.last_event_at = now;
        if self.passes_sent >= STATIC_REFINE_MAX_PASSES {
            self.active = false;
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NativeCodec {
    Hevc,
    H264,
    H264Yuv444,
}

#[derive(Debug, Clone)]
pub struct StreamConfig {
    pub display_id: u64,
    pub display_bounds: Option<[i32; 4]>,
    pub width: u16,
    pub height: u16,
    pub fps: u16,
    pub bitrate_kbps: u32,
    pub codec: NativeCodec,
    pub hybrid_tiles: bool,
    pub crop_rect: Option<CropRect>,
}

pub struct EncodedUnit {
    pub annex_b: Vec<u8>,
    pub keyframe: bool,
}

#[derive(Clone)]
pub struct CapturedBgra {
    pub width: usize,
    pub height: usize,
    pub bgra: Arc<Vec<u8>>,
}

/// Monotonic presentation timestamp clock in 100-nanosecond ticks (`10_000_000` ticks/sec).
/// Accumulates `next_pts_hns += dur_hns` so mid-stream FPS switches never jump PTS backwards.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub(crate) struct PtsClock {
    next_pts_hns: i64,
    frame_count: u64,
}

#[allow(dead_code)]
impl PtsClock {
    pub(crate) const TIMESCALE: i64 = 10_000_000;

    pub(crate) const fn new() -> Self {
        Self {
            next_pts_hns: 0,
            frame_count: 0,
        }
    }

    pub(crate) fn next_frame(&mut self, fps: u16) -> (i64, i64) {
        let dur_hns = (Self::TIMESCALE / fps.max(1) as i64).max(1);
        let pts_hns = self.next_pts_hns;
        self.next_pts_hns = self.next_pts_hns.saturating_add(dur_hns);
        self.frame_count += 1;
        (pts_hns, dur_hns)
    }

    pub(crate) fn frame_count(&self) -> u64 {
        self.frame_count
    }
}

/// Scales `(src_w, src_h)` to fit within `(max_w, max_h)` without upscaling, rounding to even dimensions `>= 2`.
/// Aligns `(max_w, max_h)` orientation with `(src_w, src_h)` so portrait displays are never crushed by a landscape ceiling.
#[allow(dead_code)]
pub(crate) fn fit_even_dims(
    src_w: usize,
    src_h: usize,
    max_w: usize,
    max_h: usize,
) -> (usize, usize) {
    if src_w < 2 || src_h < 2 {
        return ((max_w & !1).max(2), (max_h & !1).max(2));
    }
    let (eff_max_w, eff_max_h) = if (src_h > src_w) != (max_h > max_w) {
        (max_h, max_w)
    } else {
        (max_w, max_h)
    };
    let scale = (1.0f64)
        .min(eff_max_w as f64 / src_w as f64)
        .min(eff_max_h as f64 / src_h as f64);
    let dst_w = (((src_w as f64 * scale).round() as usize) & !1).max(2);
    let dst_h = (((src_h as f64 * scale).round() as usize) & !1).max(2);
    (dst_w, dst_h)
}

/// Resolves an optional `CropRect` against `(src_w, src_h)` into `(crop_x, crop_y, crop_w, crop_h)`.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
#[inline]
pub(crate) fn resolve_crop_bounds(
    src_w: usize,
    src_h: usize,
    crop: Option<CropRect>,
) -> (usize, usize, usize, usize) {
    match crop.and_then(|c| c.clamp_to_bounds(src_w, src_h)) {
        Some(c) => (
            c.x as usize,
            c.y as usize,
            c.width as usize,
            c.height as usize,
        ),
        None => (0, 0, src_w, src_h),
    }
}

/// Copies or downscales a BGRA source (or clamped `crop` sub-rectangle) into `dst` (`dst_w * dst_h * 4`).
/// Reuses `x_offsets` across frames when `(crop_x, crop_w, dst_w)` is unchanged.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
#[allow(clippy::too_many_arguments)]
pub(crate) fn crop_and_scale_bgra_into(
    src: &[u8],
    src_dims: (usize, usize),
    row_pitch: usize,
    crop: Option<CropRect>,
    dst_dims: (usize, usize),
    dst: &mut [u8],
    x_offsets: &mut Vec<usize>,
    x_offsets_key: &mut (usize, usize, usize),
) {
    let (src_w, src_h) = src_dims;
    let (dst_w, dst_h) = dst_dims;
    if src_w == 0 || src_h == 0 || dst_w == 0 || dst_h == 0 {
        return;
    }
    let (crop_x, crop_y, crop_w, crop_h) = resolve_crop_bounds(src_w, src_h, crop);
    let dst_stride = dst_w * 4;
    debug_assert!(dst.len() >= dst_h * dst_stride);
    debug_assert!(src.len() >= (crop_y + crop_h - 1) * row_pitch + (crop_x + crop_w) * 4);

    if dst_w == crop_w && dst_h == crop_h {
        if crop_x == 0 && crop_y == 0 && row_pitch == dst_stride {
            dst[..dst_h * dst_stride].copy_from_slice(&src[..dst_h * dst_stride]);
        } else {
            let dst_base = dst.as_mut_ptr() as usize;
            let src_x_bytes = crop_x * 4;
            parallel_for_chunks(dst_h, 128, move |y0, count| {
                // SAFETY: each worker writes disjoint `[y0..y0+count]` rows.
                let out = unsafe {
                    std::slice::from_raw_parts_mut(
                        (dst_base as *mut u8).add(y0 * dst_stride),
                        count * dst_stride,
                    )
                };
                for local_y in 0..count {
                    let sy = crop_y + y0 + local_y;
                    let start = sy * row_pitch + src_x_bytes;
                    let s = &src[start..start + dst_stride];
                    out[local_y * dst_stride..(local_y + 1) * dst_stride].copy_from_slice(s);
                }
            });
        }
        return;
    }

    let key = (crop_x, crop_w, dst_w);
    if *x_offsets_key != key {
        x_offsets.clear();
        x_offsets.reserve(dst_w);
        for x in 0..dst_w {
            x_offsets.push(crop_x + (x * crop_w / dst_w).min(crop_w - 1));
        }
        *x_offsets_key = key;
    }

    let bgra_base = dst.as_mut_ptr() as usize;
    let x_map = x_offsets.as_slice();
    parallel_for_chunks(dst_h, 64, move |y0, count| {
        // SAFETY: each worker writes disjoint `[y0..y0+count]` rows.
        let out = unsafe {
            std::slice::from_raw_parts_mut(
                (bgra_base as *mut u8).add(y0 * dst_stride),
                count * dst_stride,
            )
        };
        for local_y in 0..count {
            let y = y0 + local_y;
            let sy = crop_y + (y * crop_h / dst_h).min(crop_h - 1);
            let s_row = &src[sy * row_pitch..sy * row_pitch + src_w * 4];
            let d_row = &mut out[local_y * dst_stride..(local_y + 1) * dst_stride];
            for (dst_pixel, &sx) in d_row.as_chunks_mut::<4>().0.iter_mut().zip(x_map.iter()) {
                let so = sx * 4;
                dst_pixel.copy_from_slice(&s_row[so..so + 4]);
            }
        }
    });
}

/// Adjusts display-space cursor coordinates by `(-crop_x, -crop_y)` and returns
/// `(rel_x, rel_y, scale_x, scale_y)` relative to the cropped output dimensions.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
#[inline]
pub(crate) fn cropped_cursor_transform(
    pos_x: i32,
    pos_y: i32,
    crop_origin: (usize, usize),
    crop_dims: (usize, usize),
    dst_dims: (usize, usize),
) -> (i32, i32, f64, f64) {
    let rel_x = pos_x - crop_origin.0 as i32;
    let rel_y = pos_y - crop_origin.1 as i32;
    let scale_x = dst_dims.0 as f64 / crop_dims.0.max(1) as f64;
    let scale_y = dst_dims.1 as f64 / crop_dims.1.max(1) as f64;
    (rel_x, rel_y, scale_x, scale_y)
}

/// Converts a backing-pixel `CropRect` into display-local logical points `(x, y, width, height)`
/// suitable for `SCStreamConfiguration.sourceRect`.
#[allow(dead_code)]
#[inline]
pub(crate) fn pixel_crop_to_logical_rect(
    crop: CropRect,
    pixel_dims: (usize, usize),
    logical_dims: (f64, f64),
) -> (f64, f64, f64, f64) {
    let sx = if pixel_dims.0 > 0 {
        logical_dims.0 / pixel_dims.0 as f64
    } else {
        1.0
    };
    let sy = if pixel_dims.1 > 0 {
        logical_dims.1 / pixel_dims.1 as f64
    } else {
        1.0
    };
    (
        crop.x as f64 * sx,
        crop.y as f64 * sy,
        crop.width as f64 * sx,
        crop.height as f64 * sy,
    )
}

/// 零拷贝直通硬编产物（如 macOS ScreenCaptureKit GPU NV12 -> VideoToolbox）
#[allow(dead_code)]
pub struct DirectEncodedFrame {
    pub width: usize,
    pub height: usize,
    pub wire_codec: crate::wire::WireCodec,
    pub payload: Vec<u8>,
    pub keyframe: bool,
}

#[allow(dead_code)]
pub enum DirectCaptureOutcome {
    /// 后端支持零拷贝直通并产出编码帧
    Encoded(DirectEncodedFrame),
    /// 后端支持零拷贝直通，但本拍屏幕无新变化
    NoChange,
    /// 后端不支持零拷贝直通（或需要走 BGRA / Dual 4:4:4 路径）
    FallbackBgra,
}

pub trait PlatformBackend {
    fn name(&self) -> &'static str;
    fn supported_codecs(&self) -> &'static [&'static str];
    /// 优先尝试零拷贝硬件直通编码（默认回退到 `capture_bgra` + `encode_frame`）。
    fn capture_and_encode_direct(
        &mut self,
        _cfg: &StreamConfig,
        _force_keyframe: bool,
    ) -> Result<DirectCaptureOutcome, String> {
        Ok(DirectCaptureOutcome::FallbackBgra)
    }
    fn capture_bgra(
        &mut self,
        display_id: u64,
        display_bounds: Option<[i32; 4]>,
        max_width: usize,
        max_height: usize,
        crop_rect: Option<CropRect>,
    ) -> Result<Option<CapturedBgra>, String>;
    fn encode_frame(
        &mut self,
        frame: &CapturedBgra,
        cfg: &StreamConfig,
        force_keyframe: bool,
    ) -> Result<Option<(crate::wire::WireCodec, Vec<u8>, bool)>, String>;
    /// 停滚后的静止残差精修编码（默认走 boost 码率的普通 P 帧，平台后端可覆写更紧的 QP 钳位）
    fn encode_static_refinement(
        &mut self,
        frame: &CapturedBgra,
        cfg: &StreamConfig,
    ) -> Result<Option<(crate::wire::WireCodec, Vec<u8>, bool)>, String> {
        let (boost_kbps, _) = static_refinement_rate(cfg.bitrate_kbps, frame.width, frame.height);
        let mut boosted = cfg.clone();
        boosted.bitrate_kbps = boost_kbps;
        self.encode_frame(frame, &boosted, false)
    }
    fn reset_encoder(&mut self);
    /// 停止会话时释放采集句柄（如 Windows IDXGIOutputDuplication / macOS SCStream），
    /// 防止空闲进程继续占住输出或与后续显示拓扑切换冲突。
    fn reset_capture(&mut self) {}
}

pub fn create_platform_backend() -> Box<dyn PlatformBackend> {
    #[cfg(target_os = "macos")]
    {
        Box::new(macos::MacosBackend::new())
    }
    #[cfg(target_os = "windows")]
    {
        Box::new(windows::WindowsBackend::new())
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        Box::new(stub::StubBackend)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pts_clock_is_strictly_monotonic_across_fps_switches() {
        let mut clock = PtsClock::new();
        let mut last = -1;
        for &fps in &[30u16, 30, 60, 60, 90, 30] {
            let (pts, dur) = clock.next_frame(fps);
            assert!(pts > last, "PTS must be strictly increasing");
            assert!(dur > 0);
            last = pts;
        }
        assert_eq!(clock.frame_count(), 6);
    }

    #[test]
    fn fit_even_dims_never_upscales_and_rounds_even() {
        assert_eq!(fit_even_dims(1920, 1080, 3840, 2160), (1920, 1080));
        assert_eq!(fit_even_dims(3840, 2160, 2560, 1440), (2560, 1440));
        assert_eq!(fit_even_dims(1921, 1081, 1921, 1081), (1920, 1080));
        // Portrait 2x virtual display with landscape ceiling swaps ceiling sides instead of crushing to 576x1200
        assert_eq!(fit_even_dims(1056, 2196, 1920, 1200), (922, 1920));
        // Area-matched portrait ceiling keeps exact 1:1 native Retina pixels
        assert_eq!(fit_even_dims(1056, 2196, 1056, 2208), (1056, 2196));
    }

    #[test]
    fn qp_bounds_tighten_at_high_bitrate_and_relax_on_narrow_links() {
        let lan_1080 = calc_qp_bounds(1920, 1080, 16_000);
        assert!(lan_1080.max_qp <= 24);
        assert!(lan_1080.quality_pct >= 90);

        let relay_4k = calc_qp_bounds(3840, 2160, 4_000);
        assert!(relay_4k.max_qp >= 38);
        assert!(relay_4k.max_qp > lan_1080.max_qp);

        let (boost_kbps, refine_qp) = static_refinement_rate(3_000, 2560, 1440);
        assert!(boost_kbps >= 8_000);
        assert!(refine_qp.max_qp <= 24);
        assert!(refine_qp.quality_pct >= 90);
    }

    #[test]
    fn static_refinement_emits_bounded_passes_then_stops() {
        let mut tracker = StaticRefinementTracker::new();
        let t0 = Instant::now();
        assert!(!tracker.should_refine(t0));

        tracker.on_motion(t0);
        assert!(!tracker.should_refine(t0 + Duration::from_millis(60)));
        assert!(tracker.should_refine(t0 + STATIC_REFINE_INTERVAL));

        let mut now = t0;
        for _ in 0..STATIC_REFINE_MAX_PASSES {
            now += STATIC_REFINE_INTERVAL;
            assert!(tracker.should_refine(now));
            tracker.on_refined(now);
            assert!(!tracker.should_refine(now + Duration::from_millis(50)));
        }
        assert!(!tracker.should_refine(now + Duration::from_secs(5)));
    }

    #[test]
    fn crop_rect_clamps_safely_within_display_bounds_with_min_16px() {
        assert_eq!(
            CropRect {
                x: 100,
                y: 200,
                width: 800,
                height: 600
            }
            .clamp_to_bounds(1920, 1080),
            Some(CropRect {
                x: 100,
                y: 200,
                width: 800,
                height: 600
            })
        );
        assert_eq!(
            CropRect {
                x: 50,
                y: 60,
                width: 4,
                height: 8
            }
            .clamp_to_bounds(1920, 1080),
            Some(CropRect {
                x: 50,
                y: 60,
                width: 16,
                height: 16
            })
        );
        assert_eq!(
            CropRect {
                x: 1800,
                y: 1000,
                width: 500,
                height: 500
            }
            .clamp_to_bounds(1920, 1080),
            Some(CropRect {
                x: 1800,
                y: 1000,
                width: 120,
                height: 80
            })
        );
        assert_eq!(
            CropRect {
                x: 5000,
                y: 4000,
                width: 200,
                height: 200
            }
            .clamp_to_bounds(1920, 1080),
            Some(CropRect {
                x: 1904,
                y: 1064,
                width: 16,
                height: 16
            })
        );
        assert_eq!(
            CropRect {
                x: 0,
                y: 0,
                width: 100,
                height: 100
            }
            .clamp_to_bounds(1, 100),
            None
        );
    }

    #[test]
    fn crop_and_scale_bgra_extracts_exact_subrect_pixels_and_cursor_offset() {
        let src_w = 80usize;
        let src_h = 60usize;
        let row_pitch = src_w * 4 + 16;
        let mut src = vec![0u8; row_pitch * src_h];
        for y in 0..src_h {
            for x in 0..src_w {
                let off = y * row_pitch + x * 4;
                src[off] = x as u8;
                src[off + 1] = y as u8;
                src[off + 2] = ((x + y) & 0xff) as u8;
                src[off + 3] = 255;
            }
        }
        let crop = CropRect {
            x: 16,
            y: 20,
            width: 32,
            height: 24,
        };
        let mut x_offsets = Vec::new();
        let mut x_key = (0, 0, 0);

        let mut dst_1to1 = vec![0u8; 32 * 24 * 4];
        crop_and_scale_bgra_into(
            &src,
            (src_w, src_h),
            row_pitch,
            Some(crop),
            (32, 24),
            &mut dst_1to1,
            &mut x_offsets,
            &mut x_key,
        );
        for y in 0..24 {
            for x in 0..32 {
                let off = (y * 32 + x) * 4;
                let sx = x + 16;
                let sy = y + 20;
                assert_eq!(
                    &dst_1to1[off..off + 4],
                    &[sx as u8, sy as u8, ((sx + sy) & 0xff) as u8, 255]
                );
            }
        }

        let (rx, ry, sx, sy) = cropped_cursor_transform(24, 28, (16, 20), (32, 24), (16, 12));
        assert_eq!((rx, ry), (8, 8));
        assert!((sx - 0.5).abs() < 1e-9 && (sy - 0.5).abs() < 1e-9);

        let mut dst_half = vec![0u8; 16 * 12 * 4];
        crop_and_scale_bgra_into(
            &src,
            (src_w, src_h),
            row_pitch,
            Some(crop),
            (16, 12),
            &mut dst_half,
            &mut x_offsets,
            &mut x_key,
        );
        assert_eq!(x_key, (16, 32, 16));
        assert_eq!(&dst_half[0..4], &[16, 20, 36, 255]);
        let br = (11 * 16 + 15) * 4;
        assert_eq!(&dst_half[br..br + 4], &[46, 42, 88, 255]);
    }

    #[test]
    fn pixel_crop_to_logical_rect_scales_retina_and_1x_correctly() {
        let crop = CropRect {
            x: 200,
            y: 100,
            width: 1200,
            height: 800,
        };
        let (x, y, w, h) = pixel_crop_to_logical_rect(crop, (3024, 1964), (1512.0, 982.0));
        assert!((x - 100.0).abs() < 1e-9);
        assert!((y - 50.0).abs() < 1e-9);
        assert!((w - 600.0).abs() < 1e-9);
        assert!((h - 400.0).abs() < 1e-9);
    }
}
