mod capture;
mod tiles;
mod wire;
mod yuv444;

use std::io::{self, BufRead, Write};
use std::sync::mpsc::{self, TryRecvError};
use std::thread;
use std::time::{Duration, Instant};

use serde::Deserialize;

use crate::capture::{create_platform_backend, NativeCodec, StreamConfig};
use crate::tiles::HybridTileTracker;
use crate::wire::{encode_wire_packet, WireCodec, FLAG_KEYFRAME};

#[derive(Debug, Deserialize)]
#[serde(tag = "cmd", rename_all = "snake_case")]
enum ControlCommand {
    Start {
        #[serde(default)]
        display_id: u32,
        width: u16,
        height: u16,
        fps: u16,
        bitrate_kbps: u32,
        codec: NativeCodec,
        #[serde(default)]
        hybrid_tiles: bool,
    },
    Update {
        #[serde(default)]
        display_id: Option<u32>,
        width: u16,
        height: u16,
        fps: u16,
        bitrate_kbps: u32,
        codec: NativeCodec,
        #[serde(default)]
        hybrid_tiles: bool,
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
            if let Ok(cmd) = serde_json::from_str::<ControlCommand>(trimmed) {
                if tx.send(cmd).is_err() {
                    break;
                }
            }
        }
    });

    let mut active: Option<StreamConfig> = None;
    let mut force_keyframe = false;
    let mut last_frame: Option<crate::capture::CapturedBgra> = None;
    let mut emitted_any = false;
    let mut consecutive_encode_errors: u32 = 0;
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
                        width,
                        height,
                        fps,
                        bitrate_kbps,
                        codec,
                        hybrid_tiles,
                    } => {
                        active = Some(StreamConfig {
                            display_id,
                            width: width.max(2),
                            height: height.max(2),
                            fps: fps.clamp(1, 144),
                            bitrate_kbps: bitrate_kbps.clamp(500, 100_000),
                            codec,
                            hybrid_tiles,
                        });
                        force_keyframe = true;
                        last_frame = None;
                        emitted_any = false;
                        consecutive_encode_errors = 0;
                        tile_tracker.reset();
                    }
                    ControlCommand::Update {
                        display_id,
                        width,
                        height,
                        fps,
                        bitrate_kbps,
                        codec,
                        hybrid_tiles,
                    } => {
                        if let Some(cfg) = active.as_mut() {
                            if let Some(did) = display_id {
                                if cfg.display_id != did {
                                    last_frame = None;
                                }
                                cfg.display_id = did;
                            }
                            let codec_changed = cfg.codec != codec;
                            cfg.width = width.max(2);
                            cfg.height = height.max(2);
                            cfg.fps = fps.clamp(1, 144);
                            cfg.bitrate_kbps = bitrate_kbps.clamp(500, 100_000);
                            cfg.codec = codec;
                            cfg.hybrid_tiles = hybrid_tiles;
                            if codec_changed {
                                force_keyframe = true;
                                tile_tracker.reset();
                            }
                        }
                    }
                    ControlCommand::Keyframe => {
                        force_keyframe = true;
                    }
                    ControlCommand::Stop => {
                        active = None;
                        last_frame = None;
                        emitted_any = false;
                        consecutive_encode_errors = 0;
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
        let captured =
            match backend.capture_bgra(cfg.display_id, cfg.width as usize, cfg.height as usize) {
                Ok(Some(frame)) => {
                    last_frame = Some(frame);
                    true
                }
                Ok(None) => false,
                Err(err) => {
                    emit_diag(&format!(
                        "{{\"event\":\"error\",\"message\":{}}}",
                        serde_json::to_string(&err).unwrap_or_else(|_| "\"capture\"".into())
                    ));
                    false
                }
            };

        if let Some(frame) = last_frame.as_ref() {
            if captured || force_keyframe {
                let (changed, hybrid_patch) = if captured && cfg.hybrid_tiles {
                    tile_tracker.observe_bgra(&frame.bgra, frame.width, frame.height)
                } else {
                    (true, None)
                };

                let ts = started_at.elapsed().as_millis() as u32;
                if changed || force_keyframe {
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
                        }
                    }
                }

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
                }
            }
        }

        let target_frame_ms = Duration::from_micros(1_000_000 / cfg.fps.max(1) as u64);
        let elapsed = tick_start.elapsed();
        if elapsed < target_frame_ms {
            thread::sleep(target_frame_ms - elapsed);
        }
    }
}
