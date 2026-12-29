mod capture;
mod pool;
mod tiles;
mod wire;
mod yuv444;

use std::io::{self, BufRead, Write};
use std::sync::mpsc::{self, TryRecvError};
use std::thread;
use std::time::{Duration, Instant};

use serde::Deserialize;

use crate::capture::{
    create_platform_backend, CropRect, DirectCaptureOutcome, NativeCodec, StaticRefinementTracker,
    StreamConfig,
};
use crate::tiles::HybridTileTracker;
use crate::wire::{encode_wire_packet, WireCodec, FLAG_KEYFRAME};

#[cfg(target_os = "windows")]
pub(crate) mod win_timer {
    use std::sync::Once;

    use windows::Win32::System::Threading::{
        GetCurrentProcess, ProcessPowerThrottling, SetProcessInformation,
        PROCESS_POWER_THROTTLING_CURRENT_VERSION, PROCESS_POWER_THROTTLING_EXECUTION_SPEED,
        PROCESS_POWER_THROTTLING_IGNORE_TIMER_RESOLUTION, PROCESS_POWER_THROTTLING_STATE,
    };

    #[link(name = "winmm")]
    extern "system" {
        fn timeBeginPeriod(uperiod: u32) -> u32;
        fn timeEndPeriod(uperiod: u32) -> u32;
    }

    /// 关闭 Win11 后台 EcoQoS 定时器节流，防止最小化/托盘后 sleep 被拉长到 15.6ms 导致帧率腰斩。
    pub fn disable_windows_timer_throttling() {
        static ONCE: Once = Once::new();
        ONCE.call_once(|| unsafe {
            let proc_handle = GetCurrentProcess();
            for mask in [
                PROCESS_POWER_THROTTLING_IGNORE_TIMER_RESOLUTION,
                PROCESS_POWER_THROTTLING_EXECUTION_SPEED,
            ] {
                let state = PROCESS_POWER_THROTTLING_STATE {
                    Version: PROCESS_POWER_THROTTLING_CURRENT_VERSION,
                    ControlMask: mask,
                    StateMask: 0,
                };
                let _ = SetProcessInformation(
                    proc_handle,
                    ProcessPowerThrottling,
                    &state as *const _ as *const std::ffi::c_void,
                    std::mem::size_of::<PROCESS_POWER_THROTTLING_STATE>() as u32,
                );
            }
        });
    }

    pub struct HighResTimerGuard;

    impl HighResTimerGuard {
        pub fn enable() -> Self {
            disable_windows_timer_throttling();
            unsafe {
                timeBeginPeriod(1);
            }
            Self
        }
    }

    impl Drop for HighResTimerGuard {
        fn drop(&mut self) {
            unsafe {
                timeEndPeriod(1);
            }
        }
    }
}

/// 精准帧节拍等待：Windows 开启 1ms 定时器后先 sleep 到提前 2ms，最后自旋对齐避免 15.6ms 掉帧天花板。
fn sleep_until_precise(deadline: Instant) {
    let now = Instant::now();
    if now >= deadline {
        return;
    }
    let rem = deadline - now;
    let spin_margin = Duration::from_millis(2);
    if rem > spin_margin {
        thread::sleep(rem - spin_margin);
    }
    while Instant::now() < deadline {
        std::hint::spin_loop();
    }
}

fn deserialize_some<'de, T, D>(deserializer: D) -> Result<Option<T>, D::Error>
where
    T: Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}

fn parse_crop_rect(raw: Option<[u32; 4]>) -> Option<CropRect> {
    let [x, y, width, height] = raw?;
    if width == 0 || height == 0 {
        return None;
    }
    Some(CropRect {
        x,
        y,
        width,
        height,
    })
}

#[derive(Debug, Deserialize)]
#[serde(tag = "cmd", rename_all = "snake_case")]
enum ControlCommand {
    Start {
        #[serde(default)]
        display_id: u64,
        #[serde(default)]
        display_bounds: Option<[i32; 4]>,
        width: u16,
        height: u16,
        fps: u16,
        bitrate_kbps: u32,
        codec: NativeCodec,
        #[serde(default)]
        hybrid_tiles: bool,
        #[serde(default)]
        crop_rect: Option<[u32; 4]>,
    },
    Update {
        #[serde(default)]
        display_id: Option<u64>,
        #[serde(default)]
        display_bounds: Option<[i32; 4]>,
        width: u16,
        height: u16,
        fps: u16,
        bitrate_kbps: u32,
        codec: NativeCodec,
        #[serde(default)]
        hybrid_tiles: bool,
        /// Omitted = keep current crop; `null` = clear crop; `[x,y,w,h]` = set crop.
        #[serde(default, deserialize_with = "deserialize_some")]
        crop_rect: Option<Option<[u32; 4]>>,
    },
    Keyframe,
    Stop,
}

fn emit_diag(json: &str) {
    let mut err = io::stderr().lock();
    let _ = writeln!(err, "{json}");
    let _ = err.flush();
}

fn main() {
    if matches!(
        std::env::args().nth(1).as_deref(),
        Some("--version" | "-V" | "version")
    ) {
        println!("{} {}", env!("CARGO_PKG_NAME"), env!("CARGO_PKG_VERSION"));
        return;
    }

    #[cfg(target_os = "windows")]
    let _high_res_timer = win_timer::HighResTimerGuard::enable();

    let mut backend = create_platform_backend();
    let codecs_json =
        serde_json::to_string(backend.supported_codecs()).unwrap_or_else(|_| "[]".into());
    emit_diag(&format!(
        "{{\"event\":\"ready\",\"backend\":\"{}\",\"codecs\":{}}}",
        backend.name(),
        codecs_json
    ));

    let (tx, rx) = mpsc::channel::<ControlCommand>();
    thread::spawn(move || {
        let stdin = io::stdin();
        for line in stdin.lock().lines() {
            let Ok(text) = line else {
                break;
            };
            let trimmed = text.trim();
            if trimmed.is_empty() {
                continue;
            }
            match serde_json::from_str::<ControlCommand>(trimmed) {
                Ok(cmd) => {
                    if tx.send(cmd).is_err() {
                        break;
                    }
                }
                Err(err) => {
                    emit_diag(&format!(
                        "{{\"event\":\"error\",\"message\":{}}}",
                        serde_json::to_string(&format!("invalid control command: {err}"))
                            .unwrap_or_else(|_| "\"invalid control command\"".into())
                    ));
                }
            }
        }
    });

    let mut active: Option<StreamConfig> = None;
    let mut force_keyframe = false;
    let mut last_frame: Option<crate::capture::CapturedBgra> = None;
    let mut last_motion_at = Instant::now();
    let mut tiles_need_settle = false;
    let mut bgra_refinement = StaticRefinementTracker::new();
    let mut emitted_any = false;
    let mut consecutive_encode_errors: u32 = 0;
    let mut consecutive_capture_errors: u32 = 0;
    let mut seq: u32 = 0;
    let mut tile_tracker = HybridTileTracker::new();
    let started_at = Instant::now();
    let mut stdout = io::stdout();

    loop {
        loop {
            let msg = if active.is_some() {
                match rx.try_recv() {
                    Ok(c) => Some(c),
                    Err(TryRecvError::Empty) => break,
                    Err(TryRecvError::Disconnected) => return,
                }
            } else {
                match rx.recv() {
                    Ok(c) => Some(c),
                    Err(_) => return,
                }
            };
            if let Some(cmd) = msg {
                match cmd {
                    ControlCommand::Start {
                        display_id,
                        display_bounds,
                        width,
                        height,
                        fps,
                        bitrate_kbps,
                        codec,
                        hybrid_tiles,
                        crop_rect,
                    } => {
                        active = Some(StreamConfig {
                            display_id,
                            display_bounds,
                            width: width.max(2),
                            height: height.max(2),
                            fps: fps.clamp(1, 144),
                            bitrate_kbps: bitrate_kbps.clamp(500, 100_000),
                            codec,
                            hybrid_tiles,
                            crop_rect: parse_crop_rect(crop_rect),
                        });
                        force_keyframe = true;
                        last_frame = None;
                        tiles_need_settle = false;
                        bgra_refinement.reset();
                        emitted_any = false;
                        consecutive_encode_errors = 0;
                        consecutive_capture_errors = 0;
                        tile_tracker.reset();
                    }
                    ControlCommand::Update {
                        display_id,
                        display_bounds,
                        width,
                        height,
                        fps,
                        bitrate_kbps,
                        codec,
                        hybrid_tiles,
                        crop_rect,
                    } => {
                        if let Some(cfg) = active.as_mut() {
                            let mut source_changed = false;
                            if let Some(did) = display_id {
                                if cfg.display_id != did {
                                    source_changed = true;
                                }
                                cfg.display_id = did;
                            }
                            if display_bounds.is_some() && cfg.display_bounds != display_bounds {
                                cfg.display_bounds = display_bounds;
                                source_changed = true;
                            }
                            if let Some(raw_crop) = crop_rect {
                                let next_crop = parse_crop_rect(raw_crop);
                                if cfg.crop_rect != next_crop {
                                    cfg.crop_rect = next_crop;
                                    source_changed = true;
                                }
                            }
                            let codec_changed = cfg.codec != codec;
                            let new_w = width.max(2);
                            let new_h = height.max(2);
                            let dims_changed = cfg.width != new_w || cfg.height != new_h;
                            let new_fps = fps.clamp(1, 144);
                            let fps_changed = cfg.fps != new_fps;
                            cfg.width = new_w;
                            cfg.height = new_h;
                            cfg.fps = new_fps;
                            cfg.bitrate_kbps = bitrate_kbps.clamp(500, 100_000);
                            cfg.codec = codec;
                            cfg.hybrid_tiles = hybrid_tiles;
                            if source_changed || dims_changed {
                                last_frame = None;
                            }
                            if source_changed || codec_changed || dims_changed || fps_changed {
                                force_keyframe = true;
                                tile_tracker.reset();
                                bgra_refinement.reset();
                            }
                        }
                    }
                    ControlCommand::Keyframe => {
                        force_keyframe = true;
                    }
                    ControlCommand::Stop => {
                        active = None;
                        last_frame = None;
                        tiles_need_settle = false;
                        bgra_refinement.reset();
                        emitted_any = false;
                        consecutive_encode_errors = 0;
                        consecutive_capture_errors = 0;
                        backend.reset_capture();
                        backend.reset_encoder();
                        tile_tracker.reset();
                    }
                }
            }
        }

        let Some(cfg) = active.clone() else {
            continue;
        };

        let tick_start = Instant::now();
        let target_frame_dur = Duration::from_micros(1_000_000 / cfg.fps.max(1) as u64);

        // 优先走零拷贝直通（如 macOS ScreenCaptureKit GPU NV12 -> VideoToolbox）
        match backend.capture_and_encode_direct(&cfg, force_keyframe) {
            Ok(DirectCaptureOutcome::Encoded(f)) => {
                emitted_any = true;
                consecutive_encode_errors = 0;
                if f.keyframe {
                    force_keyframe = false;
                }
                seq = seq.wrapping_add(1);
                let flags = if f.keyframe { FLAG_KEYFRAME } else { 0 };
                let ts = started_at.elapsed().as_millis() as u32;
                let pkt = encode_wire_packet(
                    f.wire_codec,
                    flags,
                    seq,
                    f.width as u16,
                    f.height as u16,
                    ts,
                    &f.payload,
                );
                if stdout.write_all(&pkt).is_err() || stdout.flush().is_err() {
                    return;
                }
                sleep_until_precise(tick_start + target_frame_dur);
                continue;
            }
            Ok(DirectCaptureOutcome::NoChange) => {
                sleep_until_precise(tick_start + target_frame_dur);
                continue;
            }
            Ok(DirectCaptureOutcome::FallbackBgra) => {}
            Err(err) => {
                consecutive_encode_errors += 1;
                emit_diag(&format!(
                    "{{\"event\":\"error\",\"message\":{}}}",
                    serde_json::to_string(&err).unwrap_or_else(|_| "\"direct\"".into())
                ));
                if !emitted_any && consecutive_encode_errors >= 3 {
                    return;
                }
                sleep_until_precise(tick_start + target_frame_dur);
                continue;
            }
        }

        let captured = match backend.capture_bgra(
            cfg.display_id,
            cfg.display_bounds,
            cfg.width as usize,
            cfg.height as usize,
            cfg.crop_rect,
        ) {
            Ok(Some(frame)) => {
                consecutive_capture_errors = 0;
                last_frame = Some(frame);
                true
            }
            Ok(None) => {
                consecutive_capture_errors = 0;
                false
            }
            Err(err) => {
                consecutive_capture_errors += 1;
                emit_diag(&format!(
                    "{{\"event\":\"error\",\"message\":{}}}",
                    serde_json::to_string(&err).unwrap_or_else(|_| "\"capture\"".into())
                ));
                if !emitted_any && consecutive_capture_errors >= 60 {
                    return;
                }
                false
            }
        };

        if let Some(frame) = last_frame.as_ref() {
            let ts = started_at.elapsed().as_millis() as u32;
            if captured || force_keyframe {
                if captured {
                    let now = Instant::now();
                    last_motion_at = now;
                    bgra_refinement.on_motion(now);
                    if cfg.hybrid_tiles {
                        tiles_need_settle = true;
                    }
                }
                // 高帧率连续运动期直接直通硬编（跳过 14MB 全图 tile 哈希），画面停稳后再补无损块
                match backend.encode_frame(frame, &cfg, force_keyframe) {
                    Ok(Some((wire_codec, payload, is_key))) => {
                        emitted_any = true;
                        consecutive_encode_errors = 0;
                        if is_key {
                            force_keyframe = false;
                        }
                        seq = seq.wrapping_add(1);
                        let flags = if is_key { FLAG_KEYFRAME } else { 0 };
                        let pkt = encode_wire_packet(
                            wire_codec,
                            flags,
                            seq,
                            frame.width as u16,
                            frame.height as u16,
                            ts,
                            &payload,
                        );
                        if stdout.write_all(&pkt).is_err() || stdout.flush().is_err() {
                            return;
                        }
                    }
                    Ok(None) => {}
                    Err(err) => {
                        consecutive_encode_errors += 1;
                        emit_diag(&format!(
                            "{{\"event\":\"error\",\"message\":{}}}",
                            serde_json::to_string(&err).unwrap_or_else(|_| "\"encode\"".into())
                        ));
                        // 启动阶段连续编码失败直接退出，让宿主毫秒级降级 WebRTC 而不白等看门狗超时
                        if !emitted_any && consecutive_encode_errors >= 3 {
                            return;
                        }
                        // 运行期偶发编码错误（如驱动 TDR / 分辨率切换）立即重建编码器并强出关键帧恢复
                        backend.reset_encoder();
                        force_keyframe = true;
                    }
                }
            } else if bgra_refinement.should_refine(Instant::now()) {
                let now = Instant::now();
                if let Ok(Some((wire_codec, payload, is_key))) =
                    backend.encode_static_refinement(frame, &cfg)
                {
                    seq = seq.wrapping_add(1);
                    let flags = if is_key { FLAG_KEYFRAME } else { 0 };
                    let pkt = encode_wire_packet(
                        wire_codec,
                        flags,
                        seq,
                        frame.width as u16,
                        frame.height as u16,
                        ts,
                        &payload,
                    );
                    if stdout.write_all(&pkt).is_err() || stdout.flush().is_err() {
                        return;
                    }
                }
                bgra_refinement.on_refined(now);
            } else if cfg.hybrid_tiles
                && tiles_need_settle
                && last_motion_at.elapsed() >= Duration::from_millis(120)
            {
                let (changed, hybrid_patch) =
                    tile_tracker.observe_bgra(&frame.bgra, frame.width, frame.height);
                if let Some(patch_payload) = hybrid_patch {
                    seq = seq.wrapping_add(1);
                    let pkt = encode_wire_packet(
                        WireCodec::TilePatchBatch,
                        0,
                        seq,
                        frame.width as u16,
                        frame.height as u16,
                        ts,
                        &patch_payload,
                    );
                    if stdout.write_all(&pkt).is_err() || stdout.flush().is_err() {
                        return;
                    }
                } else if !changed {
                    tiles_need_settle = false;
                }
            }
        }

        sleep_until_precise(tick_start + target_frame_dur);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn update_command_distinguishes_omitted_null_and_some_crop_rect() {
        let omitted: ControlCommand = serde_json::from_str(
            r#"{"cmd":"update","width":1920,"height":1080,"fps":60,"bitrate_kbps":6000,"codec":"hevc"}"#,
        )
        .unwrap();
        assert!(matches!(
            omitted,
            ControlCommand::Update {
                crop_rect: None,
                ..
            }
        ));

        let cleared: ControlCommand = serde_json::from_str(
            r#"{"cmd":"update","width":1920,"height":1080,"fps":60,"bitrate_kbps":6000,"codec":"hevc","crop_rect":null}"#,
        )
        .unwrap();
        assert!(matches!(
            cleared,
            ControlCommand::Update {
                crop_rect: Some(None),
                ..
            }
        ));

        let set: ControlCommand = serde_json::from_str(
            r#"{"cmd":"update","width":1920,"height":1080,"fps":60,"bitrate_kbps":6000,"codec":"hevc","crop_rect":[10,20,800,600]}"#,
        )
        .unwrap();
        assert!(matches!(
            set,
            ControlCommand::Update {
                crop_rect: Some(Some([10, 20, 800, 600])),
                ..
            }
        ));
    }
}
