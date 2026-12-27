pub mod cursor;
pub mod stub;

#[cfg(target_os = "macos")]
pub mod macos;

#[cfg(target_os = "windows")]
pub mod windows;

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
    pub display_id: u32,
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

pub struct CapturedBgra {
    pub width: usize,
    pub height: usize,
    pub bgra: Vec<u8>,
}

pub trait PlatformBackend {
    fn name(&self) -> &'static str;
    fn supported_codecs(&self) -> &'static [&'static str];
    fn capture_bgra(
        &mut self,
        display_id: u32,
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
