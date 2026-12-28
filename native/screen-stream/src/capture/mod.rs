pub mod cursor;
pub mod stub;

#[cfg(target_os = "macos")]
pub mod macos;

#[cfg(target_os = "windows")]
pub mod windows;

use std::sync::Arc;

use serde::Deserialize;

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

impl PtsClock {
    #[allow(dead_code)]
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

    #[allow(dead_code)]
    pub(crate) fn frame_count(&self) -> u64 {
        self.frame_count
    }
}

/// Scales `(src_w, src_h)` to fit within `(max_w, max_h)` without upscaling, rounding to even dimensions `>= 2`.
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
    let scale = (1.0f64)
        .min(max_w as f64 / src_w as f64)
        .min(max_h as f64 / src_h as f64);
    let dst_w = (((src_w as f64 * scale).round() as usize) & !1).max(2);
    let dst_h = (((src_h as f64 * scale).round() as usize) & !1).max(2);
    (dst_w, dst_h)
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
    ) -> Result<Option<CapturedBgra>, String>;
    fn encode_frame(
        &mut self,
        frame: &CapturedBgra,
        cfg: &StreamConfig,
        force_keyframe: bool,
    ) -> Result<Option<(crate::wire::WireCodec, Vec<u8>, bool)>, String>;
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
    }
}
