#[allow(dead_code)]
use crate::capture::{CapturedBgra, CropRect, PlatformBackend, StreamConfig};
#[allow(dead_code)]
use crate::wire::WireCodec;

#[allow(dead_code)]
pub struct StubBackend;

impl PlatformBackend for StubBackend {
    fn name(&self) -> &'static str {
        "unsupported"
    }

    fn supported_codecs(&self) -> &'static [&'static str] {
        &[]
    }

    fn capture_bgra(
        &mut self,
        _display_id: u64,
        _display_bounds: Option<[i32; 4]>,
        _max_width: usize,
        _max_height: usize,
        _crop_rect: Option<CropRect>,
    ) -> Result<Option<CapturedBgra>, String> {
        Err("native screen-stream is not supported on this platform".to_string())
    }

    fn encode_frame(
        &mut self,
        _frame: &CapturedBgra,
        _cfg: &StreamConfig,
        _force_keyframe: bool,
    ) -> Result<Option<(WireCodec, Vec<u8>, bool)>, String> {
        Err("native screen-stream is not supported on this platform".to_string())
    }

    fn reset_encoder(&mut self) {}
}
