//! Windows 原生采集（DXGI Desktop Duplication + 硬件光标合成）与
//! MediaFoundation 硬件/同步编码（支持异步硬件 MFT 解锁、低延迟模式、HEVC→H.264 自动回退、Dual YUV 4:4:4）。

use std::collections::VecDeque;
use std::sync::Arc;
use std::time::{Duration, Instant};

use windows::core::Interface;
use windows::Win32::Foundation::HMODULE;
use windows::Win32::Graphics::Direct3D::{
    D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_UNKNOWN, D3D_FEATURE_LEVEL_11_0,
};
use windows::Win32::Graphics::Direct3D11::{
    D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D, D3D11_CPU_ACCESS_READ,
    D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_MAPPED_SUBRESOURCE, D3D11_MAP_READ, D3D11_SDK_VERSION,
    D3D11_TEXTURE2D_DESC, D3D11_USAGE_STAGING,
};
use windows::Win32::Graphics::Dxgi::{
    CreateDXGIFactory1, IDXGIAdapter, IDXGIDevice, IDXGIFactory1, IDXGIOutput, IDXGIOutput1,
    IDXGIOutputDuplication, IDXGIResource, DXGI_ERROR_ACCESS_LOST, DXGI_ERROR_WAIT_TIMEOUT,
    DXGI_OUTDUPL_FRAME_INFO, DXGI_OUTDUPL_POINTER_SHAPE_INFO,
};
use windows::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GetDC, ReleaseDC,
    SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, SRCCOPY,
};
use windows::Win32::Media::MediaFoundation::{
    eAVEncH264VProfile_High, CODECAPI_AVEncCommonBufferSize, CODECAPI_AVEncCommonLowLatency,
    CODECAPI_AVEncCommonMaxBitRate, CODECAPI_AVEncCommonMeanBitRate, CODECAPI_AVEncCommonQuality,
    CODECAPI_AVEncCommonQualityVsSpeed, CODECAPI_AVEncMPVDefaultBPictureCount,
    CODECAPI_AVEncMPVGOPSize, CODECAPI_AVEncVideoForceKeyFrame, CODECAPI_AVEncVideoMaxQP,
    CODECAPI_AVEncVideoMinQP, CODECAPI_AVLowLatencyMode, ICodecAPI, IMFActivate, IMFMediaBuffer,
    IMFMediaEventGenerator, IMFMediaType, IMFSample, IMFShutdown, IMFTransform,
    METransformHaveOutput, METransformNeedInput, MFCreateMediaType, MFCreateMemoryBuffer,
    MFCreateSample, MFMediaType_Video, MFStartup, MFTEnumEx, MFVideoFormat_H264,
    MFVideoFormat_HEVC, MFVideoFormat_NV12, MFVideoPrimaries_BT709, MFVideoTransFunc_709,
    MFVideoTransferMatrix_BT709, MFT_CATEGORY_VIDEO_ENCODER, MFT_ENUM_FLAG, MFT_ENUM_FLAG_ASYNCMFT,
    MFT_ENUM_FLAG_HARDWARE, MFT_ENUM_FLAG_SORTANDFILTER, MFT_ENUM_FLAG_SYNCMFT,
    MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, MFT_MESSAGE_NOTIFY_END_OF_STREAM,
    MFT_MESSAGE_NOTIFY_END_STREAMING, MFT_MESSAGE_NOTIFY_START_OF_STREAM, MFT_OUTPUT_DATA_BUFFER,
    MFT_OUTPUT_STREAM_PROVIDES_SAMPLES, MFT_REGISTER_TYPE_INFO, MF_EVENT_FLAG_NONE,
    MF_EVENT_FLAG_NO_WAIT, MF_E_NO_EVENTS_AVAILABLE, MF_E_TRANSFORM_NEED_MORE_INPUT,
    MF_LOW_LATENCY, MF_MT_AVG_BITRATE, MF_MT_FRAME_RATE, MF_MT_FRAME_SIZE, MF_MT_INTERLACE_MODE,
    MF_MT_MAJOR_TYPE, MF_MT_MPEG2_PROFILE, MF_MT_SUBTYPE, MF_MT_TRANSFER_FUNCTION,
    MF_MT_VIDEO_PRIMARIES, MF_MT_YUV_MATRIX, MF_TRANSFORM_ASYNC, MF_TRANSFORM_ASYNC_UNLOCK,
    MF_VERSION,
};
use windows::Win32::System::Com::{CoInitializeEx, CoTaskMemFree, COINIT_MULTITHREADED};
use windows::Win32::System::Variant::VARIANT;

use crate::capture::cursor::{composite_dxgi_pointer_bgra, draw_fallback_arrow_bgra};
use crate::capture::{
    calc_qp_bounds, fit_even_dims, static_refinement_rate, CapturedBgra, EncodedUnit, NativeCodec,
    PlatformBackend, PtsClock, QpBounds, StreamConfig, ULTRA_LONG_GOP_FRAMES,
};
use crate::pool::parallel_for_chunks;
use crate::win_timer::disable_windows_timer_throttling;
use crate::wire::{encode_dual_yuv444_payload, WireCodec};
use crate::yuv444::{bgra_to_nv12_planes, split_bgra_to_dual_nv12_into, DualNv12Frames, Nv12Frame};

const MF_STARTUP_FULL: u32 = 0;
const BGRA_POOL_SLOTS: usize = 3;
const INPUT_BUFFER_SLOTS: usize = 4;

struct CachedPointerShape {
    shape_type: u32,
    width: usize,
    height: usize,
    pitch: usize,
    data: Vec<u8>,
}

struct PointerState {
    visible: bool,
    pos: (i32, i32),
    shape: Option<CachedPointerShape>,
}

impl PointerState {
    fn composite_onto_slice(
        &self,
        bgra: &mut [u8],
        dst_w: usize,
        dst_h: usize,
        src_w: usize,
        src_h: usize,
    ) {
        if !self.visible {
            return;
        }
        let scale_x = dst_w as f64 / src_w.max(1) as f64;
        let scale_y = dst_h as f64 / src_h.max(1) as f64;
        if let Some(shape) = self.shape.as_ref() {
            composite_dxgi_pointer_bgra(
                bgra,
                dst_w,
                dst_h,
                shape.shape_type,
                shape.width,
                shape.height,
                shape.pitch,
                &shape.data,
                self.pos.0,
                self.pos.1,
                scale_x,
                scale_y,
            );
        } else {
            draw_fallback_arrow_bgra(
                bgra,
                dst_w,
                dst_h,
                (self.pos.0 as f64 * scale_x).round() as i32,
                (self.pos.1 as f64 * scale_y).round() as i32,
                scale_x.max(1.0),
            );
        }
    }
}

struct BgraPool {
    slots: Vec<Arc<Vec<u8>>>,
    x_offsets: Vec<usize>,
    x_offsets_key: (usize, usize),
}

impl BgraPool {
    fn new() -> Self {
        Self {
            slots: Vec::with_capacity(BGRA_POOL_SLOTS),
            x_offsets: Vec::new(),
            x_offsets_key: (0, 0),
        }
    }

    fn copy_or_downscale(
        &mut self,
        src: &[u8],
        src_dims: (usize, usize),
        row_pitch: usize,
        max_dims: (usize, usize),
        pointer: &PointerState,
    ) -> CapturedBgra {
        let (src_w, src_h) = src_dims;
        let (max_w, max_h) = max_dims;
        let (dst_w, dst_h) = fit_even_dims(src_w, src_h, max_w, max_h);
        let dst_len = dst_w * dst_h * 4;
        let slot_idx = self
            .slots
            .iter_mut()
            .position(|arc| Arc::get_mut(arc).is_some());
        let arc_ref = match slot_idx {
            Some(idx) => &mut self.slots[idx],
            None => {
                let buf = Arc::new(vec![0u8; dst_len]);
                if self.slots.len() < BGRA_POOL_SLOTS {
                    self.slots.push(buf);
                    self.slots.last_mut().unwrap()
                } else {
                    let mut standalone = buf;
                    let vec = Arc::get_mut(&mut standalone).unwrap();
                    downscale_bgra_into(
                        src,
                        (src_w, src_h),
                        row_pitch,
                        (dst_w, dst_h),
                        vec,
                        &mut self.x_offsets,
                        &mut self.x_offsets_key,
                    );
                    pointer.composite_onto_slice(vec, dst_w, dst_h, src_w, src_h);
                    return CapturedBgra {
                        width: dst_w,
                        height: dst_h,
                        bgra: standalone,
                    };
                }
            }
        };
        let vec = Arc::get_mut(arc_ref).unwrap();
        if vec.len() != dst_len {
            vec.resize(dst_len, 0);
        }
        downscale_bgra_into(
            src,
            (src_w, src_h),
            row_pitch,
            (dst_w, dst_h),
            vec,
            &mut self.x_offsets,
            &mut self.x_offsets_key,
        );
        pointer.composite_onto_slice(vec, dst_w, dst_h, src_w, src_h);
        CapturedBgra {
            width: dst_w,
            height: dst_h,
            bgra: Arc::clone(arc_ref),
        }
    }
}

type DesktopRect = (i32, i32, i32, i32);
type DxgiOutputEntry = (IDXGIAdapter, IDXGIOutput, DesktopRect);

struct DxgiCapture {
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    duplication: IDXGIOutputDuplication,
    staging: Option<ID3D11Texture2D>,
    staging_size: (u32, u32),
    desktop_rect: DesktopRect,
    has_desktop: bool,
    emitted_initial_gdi: bool,
    pointer: PointerState,
    bgra_pool: BgraPool,
    capture_key: (u64, Option<[i32; 4]>),
}

/// Picks the DXGI output matching the requested physical bounds or display index.
/// When Electron passes a Windows display hash ID (larger than `rects.len()`), prefer the
/// primary output `(0, 0)` instead of clamping to the last enumerated (often virtual) monitor.
fn select_dxgi_output_index(
    rects: &[DesktopRect],
    display_id: u64,
    display_bounds: Option<[i32; 4]>,
) -> usize {
    if rects.is_empty() {
        return 0;
    }
    if let Some([x, y, w, h]) = display_bounds {
        if let Some(idx) = rects.iter().position(|&r| r == (x, y, w, h)) {
            return idx;
        }
        if let Some(idx) = rects.iter().position(|&(rx, ry, _, _)| rx == x && ry == y) {
            return idx;
        }
    }
    if let Ok(idx) = usize::try_from(display_id) {
        if idx < rects.len() {
            return idx;
        }
    }
    rects
        .iter()
        .position(|&(rx, ry, _, _)| rx == 0 && ry == 0)
        .unwrap_or(0)
}

/// Returns `true` only when DXGI reports a real desktop surface presentation (`LastPresentTime != 0`).
/// Mouse-only or initial metadata-only frames have `LastPresentTime == 0` with an uninitialized
/// all-zero `[0, 0, 0, 0]` desktop texture that must never be copied into the staging surface.
#[inline]
fn dxgi_has_desktop_present(last_present_time: i64) -> bool {
    last_present_time != 0
}

impl DxgiCapture {
    fn open(display_id: u64, display_bounds: Option<[i32; 4]>) -> Result<Self, String> {
        unsafe {
            let levels = [D3D_FEATURE_LEVEL_11_0];
            let mut chosen: Option<(IDXGIAdapter, IDXGIOutput)> = None;
            if let Ok(factory) = CreateDXGIFactory1::<IDXGIFactory1>() {
                let mut attached_outputs: Vec<DxgiOutputEntry> = Vec::new();
                let mut fallback_outputs: Vec<DxgiOutputEntry> = Vec::new();
                let mut ai = 0u32;
                while let Ok(adapter1) = factory.EnumAdapters1(ai) {
                    let adapter: IDXGIAdapter = adapter1.into();
                    let mut oi = 0u32;
                    while let Ok(output) = adapter.EnumOutputs(oi) {
                        let (attached, rect) = output
                            .GetDesc()
                            .map(|d| {
                                let r = d.DesktopCoordinates;
                                (
                                    d.AttachedToDesktop.as_bool(),
                                    (r.left, r.top, r.right - r.left, r.bottom - r.top),
                                )
                            })
                            .unwrap_or((true, (0, 0, 0, 0)));
                        if attached {
                            attached_outputs.push((adapter.clone(), output, rect));
                        } else {
                            fallback_outputs.push((adapter.clone(), output, rect));
                        }
                        oi += 1;
                    }
                    ai += 1;
                }
                let mut outputs = if !attached_outputs.is_empty() {
                    attached_outputs
                } else {
                    fallback_outputs
                };
                if !outputs.is_empty() {
                    let rects: Vec<(i32, i32, i32, i32)> =
                        outputs.iter().map(|(_, _, r)| *r).collect();
                    let idx = select_dxgi_output_index(&rects, display_id, display_bounds);
                    let (adapter, output, _) = outputs.swap_remove(idx);
                    chosen = Some((adapter, output));
                }
            }

            let mut device = None;
            let mut context = None;
            let (device, context, output) = if let Some((adapter, output)) = chosen {
                D3D11CreateDevice(
                    &adapter,
                    D3D_DRIVER_TYPE_UNKNOWN,
                    HMODULE::default(),
                    D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                    Some(&levels),
                    D3D11_SDK_VERSION,
                    Some(&mut device),
                    None,
                    Some(&mut context),
                )
                .map_err(|e| format!("D3D11CreateDevice(adapter) failed: {e}"))?;
                (
                    device.ok_or("missing D3D11 device")?,
                    context.ok_or("missing D3D11 context")?,
                    output,
                )
            } else {
                D3D11CreateDevice(
                    None,
                    D3D_DRIVER_TYPE_HARDWARE,
                    HMODULE::default(),
                    D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                    Some(&levels),
                    D3D11_SDK_VERSION,
                    Some(&mut device),
                    None,
                    Some(&mut context),
                )
                .map_err(|e| format!("D3D11CreateDevice failed: {e}"))?;
                let device = device.ok_or("missing D3D11 device")?;
                let context = context.ok_or("missing D3D11 context")?;
                let dxgi_dev: IDXGIDevice = device
                    .cast()
                    .map_err(|e| format!("cast IDXGIDevice: {e}"))?;
                let adapter: IDXGIAdapter = dxgi_dev
                    .GetAdapter()
                    .map_err(|e| format!("GetAdapter failed: {e}"))?;
                let fallback_idx = u32::try_from(display_id).unwrap_or(0);
                let output = adapter
                    .EnumOutputs(fallback_idx)
                    .or_else(|_| adapter.EnumOutputs(0))
                    .map_err(|e| format!("EnumOutputs failed: {e}"))?;
                (device, context, output)
            };

            let desktop_rect = output
                .GetDesc()
                .map(|d| {
                    let r = d.DesktopCoordinates;
                    (r.left, r.top, r.right - r.left, r.bottom - r.top)
                })
                .unwrap_or((0, 0, 0, 0));

            let output1: IDXGIOutput1 = output
                .cast()
                .map_err(|e| format!("cast IDXGIOutput1: {e}"))?;
            let duplication = output1
                .DuplicateOutput(&device)
                .map_err(|e| format!("DuplicateOutput failed: {e}"))?;
            Ok(Self {
                device,
                context,
                duplication,
                staging: None,
                staging_size: (0, 0),
                desktop_rect,
                has_desktop: false,
                emitted_initial_gdi: false,
                pointer: PointerState {
                    visible: false,
                    pos: (0, 0),
                    shape: None,
                },
                bgra_pool: BgraPool::new(),
                capture_key: (display_id, display_bounds),
            })
        }
    }

    fn acquire_bgra(&mut self, max_w: usize, max_h: usize) -> Result<Option<CapturedBgra>, String> {
        unsafe {
            // Before the first valid desktop image arrives, DXGI frequently returns an immediate
            // mouse-only frame with LastPresentTime == 0 and an uninitialized all-zero texture,
            // or WAIT_TIMEOUT on a completely static desktop. Drain mouse-only frames briefly;
            // if DWM still hasn't presented, fall back once to a GDI BitBlt snapshot so the
            // viewer immediately receives a real non-black initial keyframe.
            let max_attempts = if self.has_desktop || self.emitted_initial_gdi {
                1
            } else {
                4
            };
            let deadline = Instant::now() + Duration::from_millis(60);
            let mut desktop_updated = false;
            let mut mouse_updated = false;

            for _ in 0..max_attempts {
                let mut info = DXGI_OUTDUPL_FRAME_INFO::default();
                let mut resource: Option<IDXGIResource> = None;
                let timeout_ms = if self.has_desktop || self.emitted_initial_gdi {
                    2
                } else {
                    25
                };
                match self
                    .duplication
                    .AcquireNextFrame(timeout_ms, &mut info, &mut resource)
                {
                    Ok(()) => {}
                    Err(e) if e.code() == DXGI_ERROR_WAIT_TIMEOUT => break,
                    Err(e) if e.code() == DXGI_ERROR_ACCESS_LOST => {
                        return Err("dxgi-access-lost".to_string());
                    }
                    Err(e) => return Err(format!("AcquireNextFrame failed: {e}")),
                }

                mouse_updated = info.LastMouseUpdateTime != 0;
                if mouse_updated {
                    self.pointer.visible = info.PointerPosition.Visible.as_bool();
                    self.pointer.pos = (
                        info.PointerPosition.Position.x,
                        info.PointerPosition.Position.y,
                    );
                }
                if info.PointerShapeBufferSize > 0 {
                    let mut buf = vec![0u8; info.PointerShapeBufferSize as usize];
                    let mut required = 0u32;
                    let mut shape_info = DXGI_OUTDUPL_POINTER_SHAPE_INFO::default();
                    if self
                        .duplication
                        .GetFramePointerShape(
                            info.PointerShapeBufferSize,
                            buf.as_mut_ptr() as *mut _,
                            &mut required,
                            &mut shape_info,
                        )
                        .is_ok()
                    {
                        buf.truncate(required as usize);
                        self.pointer.shape = Some(CachedPointerShape {
                            shape_type: shape_info.Type,
                            width: shape_info.Width as usize,
                            height: shape_info.Height as usize,
                            pitch: shape_info.Pitch as usize,
                            data: buf,
                        });
                    }
                }

                desktop_updated = dxgi_has_desktop_present(info.LastPresentTime);
                if desktop_updated {
                    if let Some(res) = resource {
                        if let Ok(tex) = res.cast::<ID3D11Texture2D>() {
                            let mut desc = D3D11_TEXTURE2D_DESC::default();
                            tex.GetDesc(&mut desc);
                            if self.staging.is_none()
                                || self.staging_size != (desc.Width, desc.Height)
                            {
                                let mut sdesc = desc;
                                sdesc.Usage = D3D11_USAGE_STAGING;
                                sdesc.BindFlags = 0;
                                sdesc.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
                                sdesc.MiscFlags = 0;
                                let mut stex = None;
                                if self
                                    .device
                                    .CreateTexture2D(&sdesc, None, Some(&mut stex))
                                    .is_ok()
                                {
                                    self.staging = stex;
                                    self.staging_size = (desc.Width, desc.Height);
                                }
                            }
                            if let Some(staging) = self.staging.as_ref() {
                                self.context.CopyResource(staging, &tex);
                                self.has_desktop = true;
                            }
                        }
                    }
                }
                let _ = self.duplication.ReleaseFrame();

                if self.has_desktop {
                    break;
                }
                if Instant::now() >= deadline {
                    break;
                }
            }

            if !self.has_desktop {
                if !self.emitted_initial_gdi {
                    if let Some(gdi_frame) = capture_gdi_bgra(
                        self.desktop_rect,
                        max_w,
                        max_h,
                        &mut self.bgra_pool,
                        &self.pointer,
                    ) {
                        self.emitted_initial_gdi = true;
                        return Ok(Some(gdi_frame));
                    }
                }
                return Ok(None);
            }

            if !desktop_updated && !mouse_updated {
                return Ok(None);
            }
            let staging = self.staging.as_ref().ok_or("missing staging texture")?;
            let (src_w, src_h) = (self.staging_size.0 as usize, self.staging_size.1 as usize);
            if src_w < 2 || src_h < 2 {
                return Ok(None);
            }

            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            self.context
                .Map(staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
                .map_err(|e| format!("Map staging failed: {e}"))?;
            let row_pitch = mapped.RowPitch as usize;
            let src_slice =
                std::slice::from_raw_parts(mapped.pData as *const u8, row_pitch * src_h);
            let scaled = self.bgra_pool.copy_or_downscale(
                src_slice,
                (src_w, src_h),
                row_pitch,
                (max_w, max_h),
                &self.pointer,
            );
            self.context.Unmap(staging, 0);

            Ok(Some(scaled))
        }
    }
}

/// Captures a single desktop snapshot of `(x, y, width, height)` via Win32 GDI `BitBlt`.
/// Used only when DXGI Desktop Duplication has not yet received a DWM presentation on a static
/// desktop, ensuring the initial keyframe contains the real desktop rather than black.
unsafe fn capture_gdi_bgra(
    rect: (i32, i32, i32, i32),
    max_w: usize,
    max_h: usize,
    bgra_pool: &mut BgraPool,
    pointer: &PointerState,
) -> Option<CapturedBgra> {
    let (x, y, w, h) = rect;
    if w < 2 || h < 2 {
        return None;
    }
    let screen_dc = GetDC(None);
    if screen_dc.is_invalid() {
        return None;
    }
    let mem_dc = CreateCompatibleDC(Some(screen_dc));
    if mem_dc.is_invalid() {
        let _ = ReleaseDC(None, screen_dc);
        return None;
    }

    let bmi = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: w,
            biHeight: -h, // top-down DIB matching DXGI BGRA layout
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };

    let mut bits_ptr: *mut std::ffi::c_void = std::ptr::null_mut();
    let hbm = match CreateDIBSection(Some(mem_dc), &bmi, DIB_RGB_COLORS, &mut bits_ptr, None, 0) {
        Ok(h) if !h.is_invalid() && !bits_ptr.is_null() => h,
        _ => {
            let _ = DeleteDC(mem_dc);
            let _ = ReleaseDC(None, screen_dc);
            return None;
        }
    };

    let prev = SelectObject(mem_dc, hbm.into());
    let ok = BitBlt(mem_dc, 0, 0, w, h, Some(screen_dc), x, y, SRCCOPY).is_ok();
    let result = if ok {
        let src_w = w as usize;
        let src_h = h as usize;
        let row_pitch = src_w * 4;
        let src_slice = std::slice::from_raw_parts(bits_ptr as *const u8, row_pitch * src_h);
        Some(bgra_pool.copy_or_downscale(
            src_slice,
            (src_w, src_h),
            row_pitch,
            (max_w, max_h),
            pointer,
        ))
    } else {
        None
    };

    let _ = SelectObject(mem_dc, prev);
    let _ = DeleteObject(hbm.into());
    let _ = DeleteDC(mem_dc);
    let _ = ReleaseDC(None, screen_dc);
    result
}

fn downscale_bgra_into(
    src: &[u8],
    src_dims: (usize, usize),
    row_pitch: usize,
    dst_dims: (usize, usize),
    dst: &mut [u8],
    x_offsets: &mut Vec<usize>,
    x_offsets_key: &mut (usize, usize),
) {
    let (src_w, src_h) = src_dims;
    let (dst_w, dst_h) = dst_dims;
    let dst_stride = dst_w * 4;
    if dst_w == src_w && dst_h == src_h {
        if row_pitch == dst_stride {
            dst[..dst_h * dst_stride].copy_from_slice(&src[..dst_h * dst_stride]);
        } else {
            let dst_base = dst.as_mut_ptr() as usize;
            parallel_for_chunks(dst_h, 128, move |y0, count| {
                // SAFETY: each worker writes disjoint `[y0..y0+count]` rows.
                let out = unsafe {
                    std::slice::from_raw_parts_mut(
                        (dst_base as *mut u8).add(y0 * dst_stride),
                        count * dst_stride,
                    )
                };
                for local_y in 0..count {
                    let y = y0 + local_y;
                    let s = &src[y * row_pitch..y * row_pitch + dst_stride];
                    out[local_y * dst_stride..(local_y + 1) * dst_stride].copy_from_slice(s);
                }
            });
        }
        return;
    }

    if *x_offsets_key != (src_w, dst_w) {
        x_offsets.clear();
        x_offsets.reserve(dst_w);
        for x in 0..dst_w {
            x_offsets.push((x * src_w / dst_w).min(src_w - 1));
        }
        *x_offsets_key = (src_w, dst_w);
    }

    let bgra_base = dst.as_mut_ptr() as usize;
    let x_map = x_offsets.as_slice();
    parallel_for_chunks(dst_h, 64, move |y0, count| {
        // SAFETY: 各 worker 写入互不重叠的 `[y0..y0+count]` 行区间
        let out = unsafe {
            std::slice::from_raw_parts_mut(
                (bgra_base as *mut u8).add(y0 * dst_stride),
                count * dst_stride,
            )
        };
        for local_y in 0..count {
            let y = y0 + local_y;
            let sy = (y * src_h / dst_h).min(src_h - 1);
            let s_row = &src[sy * row_pitch..sy * row_pitch + src_w * 4];
            let d_row = &mut out[local_y * dst_stride..(local_y + 1) * dst_stride];
            for (dst_pixel, &sx) in d_row.as_chunks_mut::<4>().0.iter_mut().zip(x_map.iter()) {
                let so = sx * 4;
                dst_pixel.copy_from_slice(&s_row[so..so + 4]);
            }
        }
    });
}

unsafe fn shutdown_mft(mft: &IMFTransform, activate: Option<&IMFActivate>) {
    let _ = mft.ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0);
    let _ = mft.ProcessMessage(MFT_MESSAGE_NOTIFY_END_STREAMING, 0);
    if let Ok(sd) = mft.cast::<IMFShutdown>() {
        let _ = sd.Shutdown();
    }
    if let Some(act) = activate {
        let _ = act.ShutdownObject();
    }
}

struct MfEncoder {
    mft: IMFTransform,
    activate: Option<IMFActivate>,
    event_gen: Option<IMFMediaEventGenerator>,
    codec_api: Option<ICodecAPI>,
    width: usize,
    height: usize,
    is_hevc: bool,
    bitrate_kbps: u32,
    static_refinement: bool,
    fps: u16,
    pts_clock: PtsClock,
    provides_samples: bool,
    output_buf_size: u32,
    input_buffers: Vec<IMFMediaBuffer>,
    input_buf_cursor: usize,
    pending_inputs: usize,
    pending_outputs: VecDeque<EncodedUnit>,
    keyframe_pending_frames: u8,
}

impl Drop for MfEncoder {
    fn drop(&mut self) {
        unsafe {
            shutdown_mft(&self.mft, self.activate.as_ref());
        }
    }
}

impl MfEncoder {
    fn new(
        width: usize,
        height: usize,
        is_hevc: bool,
        bitrate_kbps: u32,
        fps: u16,
    ) -> Result<Self, String> {
        unsafe {
            let subtype = if is_hevc {
                MFVideoFormat_HEVC
            } else {
                MFVideoFormat_H264
            };
            let out_info = MFT_REGISTER_TYPE_INFO {
                guidMajorType: MFMediaType_Video,
                guidSubtype: subtype,
            };

            let flag_groups = [
                MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_ASYNCMFT | MFT_ENUM_FLAG_SORTANDFILTER,
                MFT_ENUM_FLAG_SYNCMFT | MFT_ENUM_FLAG_SORTANDFILTER,
            ];
            let mut last_err = "no matching MFT encoder".to_string();
            for flags in flag_groups {
                for activate in enum_mft_activates(&out_info, flags) {
                    let mft = match activate.ActivateObject::<IMFTransform>() {
                        Ok(t) => t,
                        Err(e) => {
                            last_err = format!("ActivateObject: {e}");
                            continue;
                        }
                    };
                    match Self::configure(
                        mft,
                        Some(activate),
                        subtype,
                        width,
                        height,
                        is_hevc,
                        bitrate_kbps,
                        fps,
                    ) {
                        Ok(enc) => return Ok(enc),
                        Err(err) => last_err = err,
                    }
                }
            }
            Err(last_err)
        }
    }

    #[allow(clippy::too_many_arguments)]
    unsafe fn configure(
        mft: IMFTransform,
        activate: Option<IMFActivate>,
        subtype: windows::core::GUID,
        width: usize,
        height: usize,
        is_hevc: bool,
        bitrate_kbps: u32,
        fps: u16,
    ) -> Result<Self, String> {
        let configure_inner = || -> Result<Self, String> {
            let is_async = mft
                .GetAttributes()
                .and_then(|attrs| attrs.GetUINT32(&MF_TRANSFORM_ASYNC))
                .unwrap_or(0)
                != 0;
            let event_gen = if is_async {
                if let Ok(attrs) = mft.GetAttributes() {
                    attrs
                        .SetUINT32(&MF_TRANSFORM_ASYNC_UNLOCK, 1)
                        .map_err(|e| format!("MF_TRANSFORM_ASYNC_UNLOCK: {e}"))?;
                }
                Some(
                    mft.cast::<IMFMediaEventGenerator>()
                        .map_err(|e| format!("cast IMFMediaEventGenerator: {e}"))?,
                )
            } else {
                None
            };

            if let Ok(attrs) = mft.GetAttributes() {
                let _ = attrs.SetUINT32(&MF_LOW_LATENCY, 1);
            }

            let codec_api = mft.cast::<ICodecAPI>().ok();
            let init_qp = calc_qp_bounds(width, height, bitrate_kbps);
            if let Some(api) = codec_api.as_ref() {
                let v_true = VARIANT::from(true);
                let _ = api.SetValue(&CODECAPI_AVLowLatencyMode, &v_true);
                let _ = api.SetValue(&CODECAPI_AVEncCommonLowLatency, &v_true);
                let zero = VARIANT::from(0u32);
                let _ = api.SetValue(&CODECAPI_AVEncMPVDefaultBPictureCount, &zero);
                // 33 为画质与低延迟均衡档（原 0 为最差画质，滚动小字极易发虚）
                let qvs = VARIANT::from(33u32);
                let _ = api.SetValue(&CODECAPI_AVEncCommonQualityVsSpeed, &qvs);
                let gop = VARIANT::from(ULTRA_LONG_GOP_FRAMES);
                let _ = api.SetValue(&CODECAPI_AVEncMPVGOPSize, &gop);
                Self::apply_codec_api_rate_qp(api, bitrate_kbps, init_qp, false);
            }

            let out_type: IMFMediaType =
                MFCreateMediaType().map_err(|e| format!("MFCreateMediaType out: {e}"))?;
            out_type
                .SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)
                .map_err(|e| format!("{e}"))?;
            out_type
                .SetGUID(&MF_MT_SUBTYPE, &subtype)
                .map_err(|e| format!("{e}"))?;
            if !is_hevc {
                let _ = out_type.SetUINT32(&MF_MT_MPEG2_PROFILE, eAVEncH264VProfile_High.0 as u32);
            }
            let _ = out_type.SetUINT32(&MF_MT_VIDEO_PRIMARIES, MFVideoPrimaries_BT709.0 as u32);
            let _ = out_type.SetUINT32(&MF_MT_TRANSFER_FUNCTION, MFVideoTransFunc_709.0 as u32);
            let _ = out_type.SetUINT32(&MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT709.0 as u32);
            out_type
                .SetUINT32(&MF_MT_AVG_BITRATE, bitrate_kbps.saturating_mul(1000))
                .map_err(|e| format!("{e}"))?;
            out_type
                .SetUINT32(&MF_MT_INTERLACE_MODE, 2)
                .map_err(|e| format!("{e}"))?;
            out_type
                .SetUINT64(&MF_MT_FRAME_SIZE, ((width as u64) << 32) | (height as u64))
                .map_err(|e| format!("{e}"))?;
            out_type
                .SetUINT64(&MF_MT_FRAME_RATE, ((fps.max(1) as u64) << 32) | 1)
                .map_err(|e| format!("{e}"))?;
            if mft.SetOutputType(0, &out_type, 0).is_err() {
                // 部分旧版驱动 / 软件 MFT 可能拒绝附加的 High Profile 或 BT.709 色彩标签，回退至最小集合重试
                let _ = out_type.DeleteItem(&MF_MT_MPEG2_PROFILE);
                let _ = out_type.DeleteItem(&MF_MT_VIDEO_PRIMARIES);
                let _ = out_type.DeleteItem(&MF_MT_TRANSFER_FUNCTION);
                let _ = out_type.DeleteItem(&MF_MT_YUV_MATRIX);
                mft.SetOutputType(0, &out_type, 0)
                    .map_err(|e| format!("SetOutputType: {e}"))?;
            }

            let in_type: IMFMediaType =
                MFCreateMediaType().map_err(|e| format!("MFCreateMediaType in: {e}"))?;
            in_type
                .SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)
                .map_err(|e| format!("{e}"))?;
            in_type
                .SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_NV12)
                .map_err(|e| format!("{e}"))?;
            in_type
                .SetUINT32(&MF_MT_INTERLACE_MODE, 2)
                .map_err(|e| format!("{e}"))?;
            in_type
                .SetUINT64(&MF_MT_FRAME_SIZE, ((width as u64) << 32) | (height as u64))
                .map_err(|e| format!("{e}"))?;
            in_type
                .SetUINT64(&MF_MT_FRAME_RATE, ((fps.max(1) as u64) << 32) | 1)
                .map_err(|e| format!("{e}"))?;
            mft.SetInputType(0, &in_type, 0)
                .map_err(|e| format!("SetInputType: {e}"))?;

            let stream_info = mft
                .GetOutputStreamInfo(0)
                .map_err(|e| format!("GetOutputStreamInfo: {e}"))?;
            let provides_samples =
                (stream_info.dwFlags & MFT_OUTPUT_STREAM_PROVIDES_SAMPLES.0 as u32) != 0;
            let output_buf_size = stream_info.cbSize.max((width * height) as u32);

            let _ = mft.ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0);
            let _ = mft.ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0);

            Ok(Self {
                mft: mft.clone(),
                activate: activate.clone(),
                event_gen,
                codec_api,
                width,
                height,
                is_hevc,
                bitrate_kbps,
                static_refinement: false,
                fps: fps.max(1),
                pts_clock: PtsClock::new(),
                provides_samples,
                output_buf_size,
                input_buffers: Vec::with_capacity(INPUT_BUFFER_SLOTS),
                input_buf_cursor: 0,
                pending_inputs: 0,
                pending_outputs: VecDeque::new(),
                keyframe_pending_frames: 0,
            })
        };

        match configure_inner() {
            Ok(enc) => Ok(enc),
            Err(err) => {
                shutdown_mft(&mft, activate.as_ref());
                Err(err)
            }
        }
    }

    unsafe fn apply_codec_api_rate_qp(
        api: &ICodecAPI,
        bitrate_kbps: u32,
        qp: QpBounds,
        static_refinement: bool,
    ) {
        let mean_bps = bitrate_kbps.saturating_mul(1000);
        let max_bps = (mean_bps as u64 * 5 / 4).min(u32::MAX as u64) as u32;
        let vbv_bytes = ((mean_bps as u64 / 8).clamp(128 * 1024, 4 * 1024 * 1024) as u32)
            .max(if static_refinement { 384 * 1024 } else { 0 });
        let _ = api.SetValue(&CODECAPI_AVEncCommonMeanBitRate, &VARIANT::from(mean_bps));
        let _ = api.SetValue(&CODECAPI_AVEncCommonMaxBitRate, &VARIANT::from(max_bps));
        let _ = api.SetValue(&CODECAPI_AVEncCommonBufferSize, &VARIANT::from(vbv_bytes));
        let _ = api.SetValue(&CODECAPI_AVEncVideoMinQP, &VARIANT::from(qp.min_qp));
        let _ = api.SetValue(&CODECAPI_AVEncVideoMaxQP, &VARIANT::from(qp.max_qp));
        let _ = api.SetValue(&CODECAPI_AVEncCommonQuality, &VARIANT::from(qp.quality_pct));
    }

    fn update_rate(&mut self, bitrate_kbps: u32, static_refinement: bool) -> bool {
        if bitrate_kbps == self.bitrate_kbps && static_refinement == self.static_refinement {
            return true;
        }
        let Some(api) = self.codec_api.as_ref() else {
            return false;
        };
        let (eff_kbps, qp) = if static_refinement {
            static_refinement_rate(bitrate_kbps, self.width, self.height)
        } else {
            (
                bitrate_kbps,
                calc_qp_bounds(self.width, self.height, bitrate_kbps),
            )
        };
        let v = VARIANT::from(eff_kbps.saturating_mul(1000));
        if unsafe { api.SetValue(&CODECAPI_AVEncCommonMeanBitRate, &v) }.is_ok() {
            unsafe {
                Self::apply_codec_api_rate_qp(api, eff_kbps, qp, static_refinement);
            }
            self.bitrate_kbps = bitrate_kbps;
            self.static_refinement = static_refinement;
            true
        } else {
            false
        }
    }

    unsafe fn acquire_input_buffer(&mut self, total_len: u32) -> Result<IMFMediaBuffer, String> {
        if self.input_buffers.len() < INPUT_BUFFER_SLOTS {
            let buf = MFCreateMemoryBuffer(total_len)
                .map_err(|e| format!("MFCreateMemoryBuffer: {e}"))?;
            self.input_buffers.push(buf.clone());
            self.input_buf_cursor = self.input_buffers.len() % INPUT_BUFFER_SLOTS;
            return Ok(buf);
        }
        let idx = self.input_buf_cursor;
        self.input_buf_cursor = (idx + 1) % self.input_buffers.len();
        let existing = &self.input_buffers[idx];
        let max_len = existing.GetMaxLength().unwrap_or(0);
        if max_len >= total_len {
            Ok(existing.clone())
        } else {
            let buf = MFCreateMemoryBuffer(total_len)
                .map_err(|e| format!("MFCreateMemoryBuffer: {e}"))?;
            self.input_buffers[idx] = buf.clone();
            Ok(buf)
        }
    }

    unsafe fn wrap_input_sample(&mut self, buf: &IMFMediaBuffer) -> Result<IMFSample, String> {
        let sample: IMFSample = MFCreateSample().map_err(|e| format!("MFCreateSample: {e}"))?;
        sample
            .AddBuffer(buf)
            .map_err(|e| format!("AddBuffer: {e}"))?;
        let (pts_hns, dur_hns) = self.pts_clock.next_frame(self.fps);
        sample
            .SetSampleTime(pts_hns)
            .map_err(|e| format!("SetSampleTime: {e}"))?;
        sample
            .SetSampleDuration(dur_hns)
            .map_err(|e| format!("SetSampleDuration: {e}"))?;
        Ok(sample)
    }

    unsafe fn build_input_sample_from_nv12(
        &mut self,
        nv12: &Nv12Frame,
    ) -> Result<IMFSample, String> {
        let total_len = (nv12.y.len() + nv12.uv.len()) as u32;
        let buf = self.acquire_input_buffer(total_len)?;
        let mut ptr_out = std::ptr::null_mut();
        buf.Lock(&mut ptr_out, None, None)
            .map_err(|e| format!("Lock buf: {e}"))?;
        let dst = std::slice::from_raw_parts_mut(ptr_out, total_len as usize);
        dst[..nv12.y.len()].copy_from_slice(&nv12.y);
        dst[nv12.y.len()..].copy_from_slice(&nv12.uv);
        buf.Unlock().map_err(|e| format!("Unlock buf: {e}"))?;
        buf.SetCurrentLength(total_len)
            .map_err(|e| format!("SetCurrentLength: {e}"))?;
        self.wrap_input_sample(&buf)
    }

    unsafe fn build_input_sample_from_bgra(
        &mut self,
        bgra: &[u8],
        width: usize,
        height: usize,
    ) -> Result<IMFSample, String> {
        let w = width & !1;
        let h = height & !1;
        let y_len = w * h;
        let uv_len = w * (h / 2);
        let total_len = (y_len + uv_len) as u32;
        let buf = self.acquire_input_buffer(total_len)?;
        let mut ptr_out = std::ptr::null_mut();
        buf.Lock(&mut ptr_out, None, None)
            .map_err(|e| format!("Lock buf: {e}"))?;
        let dst = std::slice::from_raw_parts_mut(ptr_out, total_len as usize);
        let (y_dst, uv_dst) = dst.split_at_mut(y_len);
        bgra_to_nv12_planes(bgra, width, height, y_dst, uv_dst);
        buf.Unlock().map_err(|e| format!("Unlock buf: {e}"))?;
        buf.SetCurrentLength(total_len)
            .map_err(|e| format!("SetCurrentLength: {e}"))?;
        self.wrap_input_sample(&buf)
    }

    unsafe fn drain_output(&self) -> Result<Option<EncodedUnit>, String> {
        let mut out_sample = None;
        if !self.provides_samples {
            let s = MFCreateSample().map_err(|e| format!("out MFCreateSample: {e}"))?;
            let ob = MFCreateMemoryBuffer(self.output_buf_size)
                .map_err(|e| format!("out MFCreateMemoryBuffer: {e}"))?;
            s.AddBuffer(&ob)
                .map_err(|e| format!("out AddBuffer: {e}"))?;
            out_sample = Some(s);
        }
        let mut buffers = [MFT_OUTPUT_DATA_BUFFER {
            dwStreamID: 0,
            pSample: std::mem::ManuallyDrop::new(out_sample),
            dwStatus: 0,
            pEvents: std::mem::ManuallyDrop::new(None),
        }];
        let mut status = 0u32;
        let res = self.mft.ProcessOutput(0, &mut buffers, &mut status);
        let sample_out = std::mem::ManuallyDrop::take(&mut buffers[0].pSample);
        let events = std::mem::ManuallyDrop::take(&mut buffers[0].pEvents);
        drop(events);
        match res {
            Ok(()) => {}
            Err(e) if e.code() == MF_E_TRANSFORM_NEED_MORE_INPUT => return Ok(None),
            Err(e) => return Err(format!("ProcessOutput: {e}")),
        }
        let Some(s) = sample_out else {
            return Ok(None);
        };
        let mb = s
            .ConvertToContiguousBuffer()
            .map_err(|e| format!("ConvertToContiguousBuffer: {e}"))?;
        let mut out_ptr = std::ptr::null_mut();
        let mut cur_len = 0u32;
        mb.Lock(&mut out_ptr, None, Some(&mut cur_len))
            .map_err(|e| format!("Lock out: {e}"))?;
        let annex_b = std::slice::from_raw_parts(out_ptr, cur_len as usize).to_vec();
        mb.Unlock().map_err(|e| format!("Unlock out: {e}"))?;
        let keyframe = is_annex_b_keyframe(&annex_b, self.is_hevc);
        Ok(Some(EncodedUnit { annex_b, keyframe }))
    }

    fn encode_bgra(
        &mut self,
        bgra: &[u8],
        width: usize,
        height: usize,
        force_keyframe: bool,
    ) -> Result<Option<EncodedUnit>, String> {
        self.encode_with_builder(force_keyframe, |enc| unsafe {
            enc.build_input_sample_from_bgra(bgra, width, height)
        })
    }

    fn encode_nv12(
        &mut self,
        nv12: &Nv12Frame,
        force_keyframe: bool,
    ) -> Result<Option<EncodedUnit>, String> {
        self.encode_with_builder(force_keyframe, |enc| unsafe {
            enc.build_input_sample_from_nv12(nv12)
        })
    }

    fn encode_with_builder<F>(
        &mut self,
        force_keyframe: bool,
        mut build_sample: F,
    ) -> Result<Option<EncodedUnit>, String>
    where
        F: FnMut(&mut Self) -> Result<IMFSample, String>,
    {
        unsafe {
            // Avoid issuing duplicate CODECAPI_AVEncVideoForceKeyFrame calls while an async
            // hardware MFT is still draining the 1-frame pipeline ahead of the requested IDR;
            // otherwise AMD MFT emits two back-to-back ~500KB keyframes on every request.
            if force_keyframe && self.keyframe_pending_frames == 0 {
                if let Some(api) = self.codec_api.as_ref() {
                    let v = VARIANT::from(1u32);
                    let _ = api.SetValue(&CODECAPI_AVEncVideoForceKeyFrame, &v);
                }
                self.keyframe_pending_frames = 8;
            }

            let finish_unit =
                |pending_kf: &mut u8, unit: Option<EncodedUnit>| -> Option<EncodedUnit> {
                    if let Some(ref u) = unit {
                        if u.keyframe {
                            *pending_kf = 0;
                        } else if *pending_kf > 0 {
                            *pending_kf -= 1;
                        }
                    }
                    unit
                };

            if let Some(gen) = self.event_gen.clone() {
                let initial_prime = self.pts_clock.frame_count() == 0;
                let max_feeds = if initial_prime { 4 } else { 1 };
                let mut fed = 0usize;
                let mut blocking_waits = 0usize;

                loop {
                    loop {
                        match gen.GetEvent(MF_EVENT_FLAG_NO_WAIT) {
                            Ok(ev) => {
                                let ev_type = ev.GetType().map_err(|e| format!("GetType: {e}"))?;
                                if ev_type == METransformNeedInput.0 as u32 {
                                    self.pending_inputs += 1;
                                } else if ev_type == METransformHaveOutput.0 as u32 {
                                    if let Some(unit) = self.drain_output()? {
                                        self.pending_outputs.push_back(unit);
                                    }
                                }
                            }
                            Err(e) if e.code() == MF_E_NO_EVENTS_AVAILABLE => break,
                            Err(e) => return Err(format!("GetEvent(NO_WAIT): {e}")),
                        }
                    }

                    if self.pending_inputs > 0 && fed < max_feeds {
                        let sample = build_sample(self)?;
                        self.mft
                            .ProcessInput(0, &sample, 0)
                            .map_err(|e| format!("ProcessInput(async): {e}"))?;
                        self.pending_inputs -= 1;
                        fed += 1;
                        if !self.pending_outputs.is_empty() {
                            return Ok(finish_unit(
                                &mut self.keyframe_pending_frames,
                                self.pending_outputs.pop_front(),
                            ));
                        }
                        continue;
                    }

                    if !self.pending_outputs.is_empty() && (fed > 0 || !initial_prime) {
                        return Ok(finish_unit(
                            &mut self.keyframe_pending_frames,
                            self.pending_outputs.pop_front(),
                        ));
                    }

                    if (fed >= max_feeds && self.pending_inputs >= 3) || blocking_waits >= 32 {
                        return Ok(finish_unit(
                            &mut self.keyframe_pending_frames,
                            self.pending_outputs.pop_front(),
                        ));
                    }

                    // Event-driven blocking wait eliminates 1ms sleep polling and Win11 EcoQoS jitter.
                    blocking_waits += 1;
                    let ev = gen
                        .GetEvent(MF_EVENT_FLAG_NONE)
                        .map_err(|e| format!("GetEvent(blocking): {e}"))?;
                    let ev_type = ev.GetType().map_err(|e| format!("GetType: {e}"))?;
                    if ev_type == METransformNeedInput.0 as u32 {
                        self.pending_inputs += 1;
                    } else if ev_type == METransformHaveOutput.0 as u32 {
                        if let Some(unit) = self.drain_output()? {
                            self.pending_outputs.push_back(unit);
                        }
                    }
                }
            }

            let attempts = if self.pts_clock.frame_count() == 0 {
                4
            } else {
                1
            };
            for _ in 0..attempts {
                let sample = build_sample(self)?;
                self.mft
                    .ProcessInput(0, &sample, 0)
                    .map_err(|e| format!("ProcessInput: {e}"))?;
                if let Some(unit) = self.drain_output()? {
                    return Ok(finish_unit(&mut self.keyframe_pending_frames, Some(unit)));
                }
            }
            Ok(None)
        }
    }
}

unsafe fn enum_mft_activates(
    out_info: &MFT_REGISTER_TYPE_INFO,
    flags: MFT_ENUM_FLAG,
) -> Vec<IMFActivate> {
    let mut activates: *mut Option<IMFActivate> = std::ptr::null_mut();
    let mut count = 0u32;
    if MFTEnumEx(
        MFT_CATEGORY_VIDEO_ENCODER,
        flags,
        None,
        Some(out_info),
        &mut activates,
        &mut count,
    )
    .is_err()
        || count == 0
        || activates.is_null()
    {
        return Vec::new();
    }
    let mut out = Vec::with_capacity(count as usize);
    for i in 0..count as usize {
        if let Some(act) = std::ptr::read(activates.add(i)) {
            out.push(act);
        }
    }
    CoTaskMemFree(Some(activates as *const _));
    out
}

fn is_annex_b_keyframe(data: &[u8], is_hevc: bool) -> bool {
    let mut i = 0;
    while i + 4 < data.len() {
        let sc = if data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 1 {
            3
        } else if data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 0 && data[i + 3] == 1 {
            4
        } else {
            i += 1;
            continue;
        };
        let hdr = data[i + sc];
        if is_hevc {
            let nal_type = (hdr >> 1) & 0x3f;
            if (16..=21).contains(&nal_type) || nal_type == 32 {
                return true;
            }
        } else {
            let nal_type = hdr & 0x1f;
            if nal_type == 5 || nal_type == 7 {
                return true;
            }
        }
        i += sc + 1;
    }
    false
}

enum ActiveWinEncoder {
    Single(MfEncoder),
    DualYuv444 { main: MfEncoder, aux: MfEncoder },
}

pub struct WindowsBackend {
    initialized: bool,
    capture: Option<DxgiCapture>,
    encoder: Option<ActiveWinEncoder>,
    encoder_key: Option<(NativeCodec, usize, usize, u16)>,
    consecutive_empty_encodes: u32,
    force_next_keyframe: bool,
    dual_buf: DualNv12Frames,
}

impl Default for WindowsBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl WindowsBackend {
    pub fn new() -> Self {
        Self {
            initialized: false,
            capture: None,
            encoder: None,
            encoder_key: None,
            consecutive_empty_encodes: 0,
            force_next_keyframe: false,
            dual_buf: DualNv12Frames::default(),
        }
    }

    fn ensure_com_mf(&mut self) -> Result<(), String> {
        if self.initialized {
            return Ok(());
        }
        disable_windows_timer_throttling();
        unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            MFStartup(MF_VERSION, MF_STARTUP_FULL).map_err(|e| format!("MFStartup: {e}"))?;
        }
        self.initialized = true;
        Ok(())
    }

    fn ensure_encoder(
        &mut self,
        w: usize,
        h: usize,
        cfg: &StreamConfig,
        static_refinement: bool,
    ) -> Result<(), String> {
        let dims = (w & !1, h & !1);
        let fps = cfg.fps.max(1);
        let key = (cfg.codec, dims.0, dims.1, fps);
        if self.encoder.is_some() && self.encoder_key == Some(key) {
            let updated = match self.encoder.as_mut() {
                Some(ActiveWinEncoder::Single(e)) => {
                    e.update_rate(cfg.bitrate_kbps, static_refinement)
                }
                Some(ActiveWinEncoder::DualYuv444 { main, aux }) => {
                    main.update_rate((cfg.bitrate_kbps * 65) / 100, static_refinement)
                        && aux.update_rate((cfg.bitrate_kbps * 35) / 100, static_refinement)
                }
                None => false,
            };
            if updated {
                return Ok(());
            }
        }
        // Dropping the old encoder triggers IMFShutdown::Shutdown() before allocating a new one.
        self.encoder = None;
        self.encoder_key = None;
        let created = match cfg.codec {
            NativeCodec::Hevc => {
                let enc = MfEncoder::new(dims.0, dims.1, true, cfg.bitrate_kbps, fps)
                    .or_else(|_| MfEncoder::new(dims.0, dims.1, false, cfg.bitrate_kbps, fps))?;
                ActiveWinEncoder::Single(enc)
            }
            NativeCodec::H264 => ActiveWinEncoder::Single(MfEncoder::new(
                dims.0,
                dims.1,
                false,
                cfg.bitrate_kbps,
                fps,
            )?),
            NativeCodec::H264Yuv444 => ActiveWinEncoder::DualYuv444 {
                main: MfEncoder::new(dims.0, dims.1, false, (cfg.bitrate_kbps * 65) / 100, fps)?,
                aux: MfEncoder::new(dims.0, dims.1, false, (cfg.bitrate_kbps * 35) / 100, fps)?,
            },
        };
        self.encoder = Some(created);
        self.encoder_key = Some(key);
        Ok(())
    }
}

impl PlatformBackend for WindowsBackend {
    fn name(&self) -> &'static str {
        "windows-dxgi-mediafoundation"
    }

    fn supported_codecs(&self) -> &'static [&'static str] {
        &["hevc", "h264", "h264_yuv444"]
    }

    fn capture_bgra(
        &mut self,
        display_id: u64,
        display_bounds: Option<[i32; 4]>,
        max_width: usize,
        max_height: usize,
    ) -> Result<Option<CapturedBgra>, String> {
        self.ensure_com_mf()?;
        let key = (display_id, display_bounds);
        if self.capture.as_ref().map(|c| c.capture_key) != Some(key) {
            // Release the previous IDXGIOutputDuplication BEFORE calling DuplicateOutput:
            // Windows fails with E_INVALIDARG if the same process duplicates the same output
            // twice (e.g. after a virtual display driver swaps outputs and changes display_id).
            self.capture = None;
            self.capture = Some(DxgiCapture::open(display_id, display_bounds)?);
            self.force_next_keyframe = true;
        }
        let res = self
            .capture
            .as_mut()
            .ok_or("capture missing")?
            .acquire_bgra(max_width, max_height);
        if let Err(ref e) = res {
            self.capture = None;
            if e == "dxgi-access-lost" {
                return Ok(None);
            }
        }
        res
    }

    fn encode_frame(
        &mut self,
        frame: &CapturedBgra,
        cfg: &StreamConfig,
        force_keyframe: bool,
    ) -> Result<Option<(WireCodec, Vec<u8>, bool)>, String> {
        self.encode_frame_inner(frame, cfg, force_keyframe, false)
    }

    fn encode_static_refinement(
        &mut self,
        frame: &CapturedBgra,
        cfg: &StreamConfig,
    ) -> Result<Option<(WireCodec, Vec<u8>, bool)>, String> {
        self.encode_frame_inner(frame, cfg, false, true)
    }

    fn reset_encoder(&mut self) {
        self.encoder = None;
        self.encoder_key = None;
        self.consecutive_empty_encodes = 0;
    }

    fn reset_capture(&mut self) {
        self.capture = None;
        self.force_next_keyframe = true;
    }
}

impl WindowsBackend {
    fn encode_frame_inner(
        &mut self,
        frame: &CapturedBgra,
        cfg: &StreamConfig,
        force_keyframe: bool,
        static_refinement: bool,
    ) -> Result<Option<(WireCodec, Vec<u8>, bool)>, String> {
        self.ensure_com_mf()?;
        self.ensure_encoder(frame.width, frame.height, cfg, static_refinement)?;
        let need_keyframe = force_keyframe || self.force_next_keyframe;
        let result = self.encode_with_current_encoder(frame, need_keyframe)?;
        if let Some((_, _, is_key)) = result.as_ref() {
            self.consecutive_empty_encodes = 0;
            if *is_key {
                self.force_next_keyframe = false;
            }
            return Ok(result);
        }
        self.consecutive_empty_encodes += 1;
        if self.consecutive_empty_encodes >= 20 {
            self.reset_encoder();
            self.ensure_encoder(frame.width, frame.height, cfg, static_refinement)?;
            let recovered = self.encode_with_current_encoder(frame, true)?;
            if let Some((_, _, is_key)) = recovered.as_ref() {
                self.consecutive_empty_encodes = 0;
                if *is_key {
                    self.force_next_keyframe = false;
                }
            }
            return Ok(recovered);
        }
        Ok(None)
    }

    fn encode_with_current_encoder(
        &mut self,
        frame: &CapturedBgra,
        force_keyframe: bool,
    ) -> Result<Option<(WireCodec, Vec<u8>, bool)>, String> {
        let enc = self.encoder.as_mut().ok_or("encoder missing")?;
        match enc {
            ActiveWinEncoder::Single(mf) => {
                let Some(u) =
                    mf.encode_bgra(&frame.bgra, frame.width, frame.height, force_keyframe)?
                else {
                    return Ok(None);
                };
                let wire = if mf.is_hevc {
                    WireCodec::HevcAnnexB
                } else {
                    WireCodec::H264AnnexB
                };
                Ok(Some((wire, u.annex_b, u.keyframe)))
            }
            ActiveWinEncoder::DualYuv444 { main, aux } => {
                split_bgra_to_dual_nv12_into(
                    &frame.bgra,
                    frame.width,
                    frame.height,
                    &mut self.dual_buf,
                );
                let Some(m) = main.encode_nv12(&self.dual_buf.main, force_keyframe)? else {
                    return Ok(None);
                };
                let Some(a) = aux.encode_nv12(&self.dual_buf.aux, force_keyframe || m.keyframe)?
                else {
                    return Ok(None);
                };
                Ok(Some((
                    WireCodec::H264Yuv444Dual,
                    encode_dual_yuv444_payload(&m.annex_b, &a.annex_b),
                    m.keyframe && a.keyframe,
                )))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn synthetic_bgra(w: usize, h: usize) -> CapturedBgra {
        let mut bgra = vec![0u8; w * h * 4];
        for y in 0..h {
            for x in 0..w {
                let off = (y * w + x) * 4;
                bgra[off] = ((x * 3) & 0xff) as u8;
                bgra[off + 1] = ((y * 5) & 0xff) as u8;
                bgra[off + 2] = (((x + y) * 7) & 0xff) as u8;
                bgra[off + 3] = 255;
            }
        }
        CapturedBgra {
            width: w,
            height: h,
            bgra: Arc::new(bgra),
        }
    }

    #[test]
    fn mediafoundation_encodes_real_h264_and_hevc_fallback() {
        let frame = synthetic_bgra(320, 180);
        let mut backend = WindowsBackend::new();

        for codec in [
            NativeCodec::H264,
            NativeCodec::Hevc,
            NativeCodec::H264Yuv444,
        ] {
            let cfg = StreamConfig {
                display_id: 0,
                display_bounds: None,
                width: 320,
                height: 180,
                fps: 30,
                bitrate_kbps: 4000,
                codec,
                hybrid_tiles: false,
            };
            let (wire, bytes, keyframe) = backend
                .encode_frame(&frame, &cfg, true)
                .expect("MediaFoundation encode failed")
                .expect("expected encoded output on first forced keyframe");
            assert!(keyframe, "first frame must be keyframe for {codec:?}");
            match codec {
                NativeCodec::H264Yuv444 => {
                    assert_eq!(wire, WireCodec::H264Yuv444Dual);
                    let main_len = u32::from_le_bytes(bytes[0..4].try_into().unwrap()) as usize;
                    assert!(main_len > 16 && 4 + main_len < bytes.len());
                    assert_eq!(&bytes[4..8], &[0, 0, 0, 1]);
                }
                NativeCodec::Hevc => {
                    assert!(
                        wire == WireCodec::HevcAnnexB || wire == WireCodec::H264AnnexB,
                        "HEVC must encode HEVC or auto-fallback to H.264"
                    );
                    assert!(bytes.len() > 16);
                    assert_eq!(&bytes[0..4], &[0, 0, 0, 1]);
                }
                NativeCodec::H264 => {
                    assert_eq!(wire, WireCodec::H264AnnexB);
                    assert!(bytes.len() > 16);
                    assert_eq!(&bytes[0..4], &[0, 0, 0, 1]);
                }
            }
            let mut produced = 0usize;
            for _ in 0..60 {
                if backend
                    .encode_frame(&frame, &cfg, false)
                    .expect("MediaFoundation steady encode failed")
                    .is_some()
                {
                    produced += 1;
                }
            }
            assert!(
                produced >= 50,
                "expected >= 50 steady frames without MFT stall for {codec:?}, got {produced}"
            );
            // Verify static refinement rate/QP boost + restore does not stall or error the MFT.
            backend
                .encode_static_refinement(&frame, &cfg)
                .expect("MediaFoundation static refinement failed");
            backend
                .encode_frame(&frame, &cfg, false)
                .expect("MediaFoundation post-refinement encode failed");
        }
    }

    #[test]
    fn dxgi_rejects_uninitialized_zero_present_time_frames() {
        assert!(!dxgi_has_desktop_present(0));
        assert!(dxgi_has_desktop_present(1));
        assert!(dxgi_has_desktop_present(964_586_839_325));
    }

    #[test]
    fn select_dxgi_output_matches_bounds_or_primary_instead_of_clamping_hash_to_last() {
        let rects = [
            (1920, 0, 2560, 1440),
            (0, 0, 3840, 2160),
            (-1920, 0, 1920, 1080),
        ];
        // Exact bounds match selects the requested display regardless of hash display_id.
        assert_eq!(
            select_dxgi_output_index(&rects, 2_528_732_444, Some([-1920, 0, 1920, 1080])),
            2
        );
        // Origin match tolerates resolution drift during mode switch.
        assert_eq!(
            select_dxgi_output_index(&rects, 2_528_732_444, Some([1920, 0, 1920, 1080])),
            0
        );
        // Large Windows Electron display_id without matching bounds falls back to primary (0, 0).
        assert_eq!(select_dxgi_output_index(&rects, 2_528_732_444, None), 1);
        // Explicit 0-based index still works when no bounds are provided.
        assert_eq!(select_dxgi_output_index(&rects, 0, None), 0);
        assert_eq!(select_dxgi_output_index(&rects, 2, None), 2);
    }

    #[test]
    fn bgra_pool_reuses_arc_buffer_without_realloc() {
        let src = vec![0x5Au8; 64 * 32 * 4];
        let ptr_state = PointerState {
            visible: false,
            pos: (0, 0),
            shape: None,
        };
        let mut pool = BgraPool::new();
        let f1 = pool.copy_or_downscale(&src, (64, 32), 64 * 4, (64, 32), &ptr_state);
        let p1 = f1.bgra.as_ptr();
        drop(f1);
        let f2 = pool.copy_or_downscale(&src, (64, 32), 64 * 4, (64, 32), &ptr_state);
        assert_eq!(
            f2.bgra.as_ptr(),
            p1,
            "pool must reuse released Arc<Vec<u8>>"
        );
    }
}
