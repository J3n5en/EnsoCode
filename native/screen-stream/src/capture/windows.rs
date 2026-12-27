//! Windows 原生采集（DXGI Desktop Duplication + 硬件光标合成）与
//! MediaFoundation 硬件/同步编码（支持异步硬件 MFT 解锁、低延迟模式、HEVC→H.264 自动回退、Dual YUV 4:4:4）。

use std::collections::VecDeque;
use std::time::{Duration, Instant};

use windows::core::Interface;
use windows::Win32::Foundation::HMODULE;
use windows::Win32::Graphics::Direct3D::{D3D_DRIVER_TYPE_HARDWARE, D3D_FEATURE_LEVEL_11_0};
use windows::Win32::Graphics::Direct3D11::{
    D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D, D3D11_CPU_ACCESS_READ,
    D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_MAPPED_SUBRESOURCE, D3D11_MAP_READ, D3D11_SDK_VERSION,
    D3D11_TEXTURE2D_DESC, D3D11_USAGE_STAGING,
};
use windows::Win32::Graphics::Dxgi::{
    IDXGIAdapter, IDXGIDevice, IDXGIOutput1, IDXGIOutputDuplication, IDXGIResource,
    DXGI_ERROR_ACCESS_LOST, DXGI_ERROR_WAIT_TIMEOUT, DXGI_OUTDUPL_FRAME_INFO,
    DXGI_OUTDUPL_POINTER_SHAPE_INFO,
};
use windows::Win32::Media::MediaFoundation::{
    CODECAPI_AVEncCommonLowLatency, CODECAPI_AVEncCommonQualityVsSpeed,
    CODECAPI_AVEncMPVDefaultBPictureCount, CODECAPI_AVEncMPVGOPSize,
    CODECAPI_AVEncVideoForceKeyFrame, CODECAPI_AVLowLatencyMode, ICodecAPI, IMFActivate,
    IMFMediaBuffer, IMFMediaEventGenerator, IMFMediaType, IMFSample, IMFShutdown, IMFTransform,
    METransformHaveOutput, METransformNeedInput, MFCreateMediaType, MFCreateMemoryBuffer,
    MFCreateSample, MFMediaType_Video, MFStartup, MFTEnumEx, MFVideoFormat_H264,
    MFVideoFormat_HEVC, MFVideoFormat_NV12, MFT_CATEGORY_VIDEO_ENCODER, MFT_ENUM_FLAG,
    MFT_ENUM_FLAG_ASYNCMFT, MFT_ENUM_FLAG_HARDWARE, MFT_ENUM_FLAG_SORTANDFILTER,
    MFT_ENUM_FLAG_SYNCMFT, MFT_MESSAGE_COMMAND_FLUSH, MFT_MESSAGE_NOTIFY_BEGIN_STREAMING,
    MFT_MESSAGE_NOTIFY_END_OF_STREAM, MFT_MESSAGE_NOTIFY_END_STREAMING,
    MFT_MESSAGE_NOTIFY_START_OF_STREAM, MFT_OUTPUT_DATA_BUFFER, MFT_OUTPUT_STREAM_PROVIDES_SAMPLES,
    MFT_REGISTER_TYPE_INFO, MF_EVENT_FLAG_NO_WAIT, MF_E_NO_EVENTS_AVAILABLE,
    MF_E_TRANSFORM_NEED_MORE_INPUT, MF_LOW_LATENCY, MF_MT_AVG_BITRATE, MF_MT_FRAME_RATE,
    MF_MT_FRAME_SIZE, MF_MT_INTERLACE_MODE, MF_MT_MAJOR_TYPE, MF_MT_SUBTYPE, MF_TRANSFORM_ASYNC,
    MF_TRANSFORM_ASYNC_UNLOCK, MF_VERSION,
};
use windows::Win32::System::Com::{CoInitializeEx, CoTaskMemFree, COINIT_MULTITHREADED};
use windows::Win32::System::Variant::VARIANT;

use crate::capture::cursor::{composite_dxgi_pointer_bgra, draw_fallback_arrow_bgra};
use crate::capture::{CapturedBgra, EncodedUnit, NativeCodec, PlatformBackend, StreamConfig};
use crate::pool::parallel_for_chunks;
use crate::wire::{encode_dual_yuv444_payload, WireCodec};
use crate::yuv444::{bgra_to_nv12_into, split_bgra_to_dual_nv12_into, DualNv12Frames, Nv12Frame};

const MF_STARTUP_FULL: u32 = 0;

struct CachedPointerShape {
    shape_type: u32,
    width: usize,
    height: usize,
    pitch: usize,
    data: Vec<u8>,
}

struct DxgiCapture {
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    duplication: IDXGIOutputDuplication,
    staging: Option<ID3D11Texture2D>,
    staging_size: (u32, u32),
    has_desktop: bool,
    pointer_visible: bool,
    pointer_pos: (i32, i32),
    pointer_shape: Option<CachedPointerShape>,
    output_index: u32,
}

impl DxgiCapture {
    fn open(output_index: u32) -> Result<Self, String> {
        unsafe {
            let mut device = None;
            let mut context = None;
            let levels = [D3D_FEATURE_LEVEL_11_0];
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
            let output = adapter
                .EnumOutputs(output_index)
                .or_else(|_| adapter.EnumOutputs(0))
                .map_err(|e| format!("EnumOutputs failed: {e}"))?;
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
                has_desktop: false,
                pointer_visible: false,
                pointer_pos: (0, 0),
                pointer_shape: None,
                output_index,
            })
        }
    }

    fn acquire_bgra(&mut self, max_w: usize, max_h: usize) -> Result<Option<CapturedBgra>, String> {
        unsafe {
            let mut info = DXGI_OUTDUPL_FRAME_INFO::default();
            let mut resource: Option<IDXGIResource> = None;
            let timeout_ms = if self.has_desktop { 2 } else { 100 };
            match self
                .duplication
                .AcquireNextFrame(timeout_ms, &mut info, &mut resource)
            {
                Ok(()) => {}
                Err(e) if e.code() == DXGI_ERROR_WAIT_TIMEOUT => return Ok(None),
                Err(e) if e.code() == DXGI_ERROR_ACCESS_LOST => {
                    return Err("dxgi-access-lost".to_string());
                }
                Err(e) => return Err(format!("AcquireNextFrame failed: {e}")),
            }

            let mouse_updated = info.LastMouseUpdateTime != 0;
            if mouse_updated {
                self.pointer_visible = info.PointerPosition.Visible.as_bool();
                self.pointer_pos = (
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
                    self.pointer_shape = Some(CachedPointerShape {
                        shape_type: shape_info.Type,
                        width: shape_info.Width as usize,
                        height: shape_info.Height as usize,
                        pitch: shape_info.Pitch as usize,
                        data: buf,
                    });
                }
            }

            let desktop_updated = info.LastPresentTime != 0 || !self.has_desktop;
            if desktop_updated {
                if let Some(res) = resource {
                    if let Ok(tex) = res.cast::<ID3D11Texture2D>() {
                        let mut desc = D3D11_TEXTURE2D_DESC::default();
                        tex.GetDesc(&mut desc);
                        if self.staging.is_none() || self.staging_size != (desc.Width, desc.Height)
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

            if !self.has_desktop || (!desktop_updated && !mouse_updated) {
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
            let mut scaled = downscale_bgra_box(src_slice, src_w, src_h, row_pitch, max_w, max_h);
            self.context.Unmap(staging, 0);

            if self.pointer_visible {
                let scale_x = scaled.width as f64 / src_w as f64;
                let scale_y = scaled.height as f64 / src_h as f64;
                if let Some(shape) = self.pointer_shape.as_ref() {
                    composite_dxgi_pointer_bgra(
                        &mut scaled.bgra,
                        scaled.width,
                        scaled.height,
                        shape.shape_type,
                        shape.width,
                        shape.height,
                        shape.pitch,
                        &shape.data,
                        self.pointer_pos.0,
                        self.pointer_pos.1,
                        scale_x,
                        scale_y,
                    );
                } else {
                    draw_fallback_arrow_bgra(
                        &mut scaled.bgra,
                        scaled.width,
                        scaled.height,
                        (self.pointer_pos.0 as f64 * scale_x).round() as i32,
                        (self.pointer_pos.1 as f64 * scale_y).round() as i32,
                        scale_x.max(1.0),
                    );
                }
            }

            Ok(Some(scaled))
        }
    }
}

fn downscale_bgra_box(
    src: &[u8],
    src_w: usize,
    src_h: usize,
    row_pitch: usize,
    max_w: usize,
    max_h: usize,
) -> CapturedBgra {
    let scale = (1.0f64)
        .min(max_w as f64 / src_w as f64)
        .min(max_h as f64 / src_h as f64);
    let dst_w = (((src_w as f64 * scale).round() as usize) & !1).max(2);
    let dst_h = (((src_h as f64 * scale).round() as usize) & !1).max(2);
    let mut bgra = vec![0u8; dst_w * dst_h * 4];
    let dst_stride = dst_w * 4;
    if dst_w == src_w && dst_h == src_h {
        for y in 0..dst_h {
            let s = &src[y * row_pitch..y * row_pitch + dst_stride];
            bgra[y * dst_stride..(y + 1) * dst_stride].copy_from_slice(s);
        }
    } else {
        // 预计算列映射表，彻底消灭内层循环的 360 万次整数除法，并复用常驻线程池并行拷贝
        let x_offsets: Vec<usize> = (0..dst_w)
            .map(|x| ((x * src_w / dst_w).min(src_w - 1)) * 4)
            .collect();
        let bgra_base = bgra.as_mut_ptr() as usize;
        let x_map = &x_offsets;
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
                for (dx, &so) in x_map.iter().enumerate() {
                    let doff = dx * 4;
                    d_row[doff] = s_row[so];
                    d_row[doff + 1] = s_row[so + 1];
                    d_row[doff + 2] = s_row[so + 2];
                    d_row[doff + 3] = s_row[so + 3];
                }
            }
        });
    }
    CapturedBgra {
        width: dst_w,
        height: dst_h,
        bgra,
    }
}

struct MfEncoder {
    activate: IMFActivate,
    mft: IMFTransform,
    event_gen: Option<IMFMediaEventGenerator>,
    codec_api: Option<ICodecAPI>,
    is_hevc: bool,
    fps: u16,
    frame_idx: i64,
    provides_samples: bool,
    output_buf_size: u32,
    pending_inputs: usize,
    pending_outputs: VecDeque<EncodedUnit>,
}

impl Drop for MfEncoder {
    fn drop(&mut self) {
        // 硬件 MFT（尤其是 AMD AMF）仅 drop IMFTransform 不会退出后台线程池和显存句柄，
        // 必须显式 END_OF_STREAM + IMFShutdown::Shutdown + IMFActivate::ShutdownObject，
        // 否则每次切编码/分辨率/停止都会永久泄漏 ~95 个线程、~4000 个句柄与 ~220 MB 内存。
        unsafe {
            let _ = self.mft.ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0);
            let _ = self.mft.ProcessMessage(MFT_MESSAGE_NOTIFY_END_STREAMING, 0);
            let _ = self.mft.ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
            self.pending_outputs.clear();
            self.codec_api = None;
            self.event_gen = None;
            if let Ok(shutdown) = self.mft.cast::<IMFShutdown>() {
                let _ = shutdown.Shutdown();
            }
            let _ = self.activate.ShutdownObject();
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

            // 优先硬件编码器（含异步硬件 MFT），全部配置失败再回退同步 MFT；
            // 逐个懒激活并在失败时立刻 ShutdownObject，绝不预先激活全部候选导致 AMF 线程/句柄泄漏。
            let flag_groups = [
                MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_ASYNCMFT | MFT_ENUM_FLAG_SORTANDFILTER,
                MFT_ENUM_FLAG_SYNCMFT | MFT_ENUM_FLAG_SORTANDFILTER,
            ];
            let mut last_err = "no matching MFT encoder".to_string();
            for flags in flag_groups {
                for activate in enum_mft_activates(&out_info, flags) {
                    let Ok(mft) = activate.ActivateObject::<IMFTransform>() else {
                        continue;
                    };
                    match Self::configure(
                        activate.clone(),
                        mft.clone(),
                        subtype,
                        width,
                        height,
                        is_hevc,
                        bitrate_kbps,
                        fps,
                    ) {
                        Ok(enc) => return Ok(enc),
                        Err(err) => {
                            if let Ok(shutdown) = mft.cast::<IMFShutdown>() {
                                let _ = shutdown.Shutdown();
                            }
                            let _ = activate.ShutdownObject();
                            last_err = err;
                        }
                    }
                }
            }
            Err(last_err)
        }
    }

    #[allow(clippy::too_many_arguments)]
    unsafe fn configure(
        activate: IMFActivate,
        mft: IMFTransform,
        subtype: windows::core::GUID,
        width: usize,
        height: usize,
        is_hevc: bool,
        bitrate_kbps: u32,
        fps: u16,
    ) -> Result<Self, String> {
        // 硬件 MFT 在 Windows 上大多是异步 MFT：不解锁会直接报 MF_E_TRANSFORM_ASYNC_LOCKED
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

        // 启用 MFT 级低延迟（消除内部帧缓冲队列）
        if let Ok(attrs) = mft.GetAttributes() {
            let _ = attrs.SetUINT32(&MF_LOW_LATENCY, 1);
        }

        // 启用低延迟模式 + 彻底禁用 B 帧重排 + 偏速度档位，把编码延迟压到单帧以内
        let codec_api = mft.cast::<ICodecAPI>().ok();
        if let Some(api) = codec_api.as_ref() {
            let v_true = VARIANT::from(true);
            let _ = api.SetValue(&CODECAPI_AVLowLatencyMode, &v_true);
            let _ = api.SetValue(&CODECAPI_AVEncCommonLowLatency, &v_true);
            let zero = VARIANT::from(0u32);
            let _ = api.SetValue(&CODECAPI_AVEncMPVDefaultBPictureCount, &zero);
            let _ = api.SetValue(&CODECAPI_AVEncCommonQualityVsSpeed, &zero);
            let gop = VARIANT::from((fps.max(1) as u32).saturating_mul(4));
            let _ = api.SetValue(&CODECAPI_AVEncMPVGOPSize, &gop);
        }

        let out_type: IMFMediaType =
            MFCreateMediaType().map_err(|e| format!("MFCreateMediaType out: {e}"))?;
        out_type
            .SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)
            .map_err(|e| format!("{e}"))?;
        out_type
            .SetGUID(&MF_MT_SUBTYPE, &subtype)
            .map_err(|e| format!("{e}"))?;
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
        mft.SetOutputType(0, &out_type, 0)
            .map_err(|e| format!("SetOutputType: {e}"))?;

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
            activate,
            mft,
            event_gen,
            codec_api,
            is_hevc,
            fps,
            frame_idx: 0,
            provides_samples,
            output_buf_size,
            pending_inputs: 0,
            pending_outputs: VecDeque::new(),
        })
    }

    unsafe fn build_input_sample(&mut self, nv12: &Nv12Frame) -> Result<IMFSample, String> {
        let total_len = (nv12.y.len() + nv12.uv.len()) as u32;
        let buf: IMFMediaBuffer =
            MFCreateMemoryBuffer(total_len).map_err(|e| format!("MFCreateMemoryBuffer: {e}"))?;
        let mut ptr_out = std::ptr::null_mut();
        buf.Lock(&mut ptr_out, None, None)
            .map_err(|e| format!("Lock buf: {e}"))?;
        let dst = std::slice::from_raw_parts_mut(ptr_out, total_len as usize);
        dst[..nv12.y.len()].copy_from_slice(&nv12.y);
        dst[nv12.y.len()..].copy_from_slice(&nv12.uv);
        buf.Unlock().map_err(|e| format!("Unlock buf: {e}"))?;
        buf.SetCurrentLength(total_len)
            .map_err(|e| format!("SetCurrentLength: {e}"))?;

        let sample: IMFSample = MFCreateSample().map_err(|e| format!("MFCreateSample: {e}"))?;
        sample
            .AddBuffer(&buf)
            .map_err(|e| format!("AddBuffer: {e}"))?;
        let dur_hns = 10_000_000i64 / self.fps.max(1) as i64;
        sample
            .SetSampleTime(self.frame_idx * dur_hns)
            .map_err(|e| format!("SetSampleTime: {e}"))?;
        sample
            .SetSampleDuration(dur_hns)
            .map_err(|e| format!("SetSampleDuration: {e}"))?;
        self.frame_idx += 1;
        Ok(sample)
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
        // 取出所有权而不是 clone：ManuallyDrop 的克隆会让 MFT 提供的 sample 每帧泄漏一次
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

    fn encode_nv12(
        &mut self,
        nv12: &Nv12Frame,
        force_keyframe: bool,
    ) -> Result<Option<EncodedUnit>, String> {
        unsafe {
            if force_keyframe {
                if let Some(api) = self.codec_api.as_ref() {
                    let v = VARIANT::from(1u32);
                    let _ = api.SetValue(&CODECAPI_AVEncVideoForceKeyFrame, &v);
                }
            }

            // 异步硬件 MFT 状态机：
            // 1. 每个 METransformNeedInput 都是 MFT 发放的输入令牌，必须记入 pending_inputs，绝不丢弃（丢弃会耗尽令牌池导致 GetEvent 永久死锁）；
            // 2. 只用 MF_EVENT_FLAG_NO_WAIT 非阻塞取事件 + 有界超时轮询，绝不调用无超时阻塞 GetEvent(0)；
            // 3. 每个 METransformHaveOutput 按序收进 pending_outputs，避免丢掉 P 帧造成花屏。
            if let Some(gen) = self.event_gen.clone() {
                let first_or_key = force_keyframe || self.frame_idx == 0;
                let max_feeds = if first_or_key { 4 } else { 1 };
                // 冷启动首帧给 AMD AMF 留足着色器编译时间（400ms），常规帧 40ms 有界返回
                let timeout_ms = if self.frame_idx == 0 {
                    400
                } else if force_keyframe {
                    120
                } else {
                    40
                };
                let deadline = Instant::now() + Duration::from_millis(timeout_ms);
                let mut fed = 0usize;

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
                        let sample = self.build_input_sample(nv12)?;
                        self.mft
                            .ProcessInput(0, &sample, 0)
                            .map_err(|e| format!("ProcessInput(async): {e}"))?;
                        self.pending_inputs -= 1;
                        fed += 1;
                        if !self.pending_outputs.is_empty() {
                            return Ok(self.pending_outputs.pop_front());
                        }
                        continue;
                    }

                    if !self.pending_outputs.is_empty() && (fed > 0 || !first_or_key) {
                        return Ok(self.pending_outputs.pop_front());
                    }

                    if Instant::now() >= deadline {
                        return Ok(self.pending_outputs.pop_front());
                    }
                    std::thread::sleep(Duration::from_millis(1));
                }
            }

            // 同步 MFT：首帧或强关键帧时最多补喂 3 次，把静止桌面首帧顶出编码器队列
            let attempts = if force_keyframe || self.frame_idx == 0 {
                4
            } else {
                1
            };
            for _ in 0..attempts {
                let sample = self.build_input_sample(nv12)?;
                self.mft
                    .ProcessInput(0, &sample, 0)
                    .map_err(|e| format!("ProcessInput: {e}"))?;
                if let Some(unit) = self.drain_output()? {
                    return Ok(Some(unit));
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
    let slice = std::slice::from_raw_parts(activates, count as usize);
    let out: Vec<IMFActivate> = slice.iter().flatten().cloned().collect();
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
            if nal_type == 19 || nal_type == 20 || nal_type == 32 {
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
    encoder_codec: Option<NativeCodec>,
    encoder_dims: (usize, usize),
    consecutive_empty_encodes: u32,
    nv12_buf: Nv12Frame,
    dual_buf: DualNv12Frames,
}

impl WindowsBackend {
    pub fn new() -> Self {
        Self {
            initialized: false,
            capture: None,
            encoder: None,
            encoder_codec: None,
            encoder_dims: (0, 0),
            consecutive_empty_encodes: 0,
            nv12_buf: Nv12Frame::default(),
            dual_buf: DualNv12Frames::default(),
        }
    }

    fn ensure_com_mf(&mut self) -> Result<(), String> {
        if self.initialized {
            return Ok(());
        }
        unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            MFStartup(MF_VERSION, MF_STARTUP_FULL).map_err(|e| format!("MFStartup: {e}"))?;
        }
        self.initialized = true;
        Ok(())
    }

    fn ensure_encoder(&mut self, w: usize, h: usize, cfg: &StreamConfig) -> Result<(), String> {
        let dims = (w & !1, h & !1);
        if self.encoder.is_some()
            && self.encoder_codec == Some(cfg.codec)
            && self.encoder_dims == dims
        {
            return Ok(());
        }
        self.encoder = None;
        let created = match cfg.codec {
            NativeCodec::Hevc => {
                // 部分 Windows 主机未安装 HEVC 编码扩展，自动回退到 H.264，避免 native 握手超时降级 WebRTC
                let enc = MfEncoder::new(dims.0, dims.1, true, cfg.bitrate_kbps, cfg.fps).or_else(
                    |_| MfEncoder::new(dims.0, dims.1, false, cfg.bitrate_kbps, cfg.fps),
                )?;
                ActiveWinEncoder::Single(enc)
            }
            NativeCodec::H264 => ActiveWinEncoder::Single(MfEncoder::new(
                dims.0,
                dims.1,
                false,
                cfg.bitrate_kbps,
                cfg.fps,
            )?),
            NativeCodec::H264Yuv444 => ActiveWinEncoder::DualYuv444 {
                main: MfEncoder::new(
                    dims.0,
                    dims.1,
                    false,
                    (cfg.bitrate_kbps * 65) / 100,
                    cfg.fps,
                )?,
                aux: MfEncoder::new(
                    dims.0,
                    dims.1,
                    false,
                    (cfg.bitrate_kbps * 35) / 100,
                    cfg.fps,
                )?,
            },
        };
        self.encoder = Some(created);
        self.encoder_codec = Some(cfg.codec);
        self.encoder_dims = dims;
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
        display_id: u32,
        max_width: usize,
        max_height: usize,
    ) -> Result<Option<CapturedBgra>, String> {
        self.ensure_com_mf()?;
        if self.capture.as_ref().map(|c| c.output_index) != Some(display_id) {
            self.capture = Some(DxgiCapture::open(display_id)?);
        }
        let res = self
            .capture
            .as_mut()
            .ok_or("capture missing")?
            .acquire_bgra(max_width, max_height);
        if let Err(ref e) = res {
            // DXGI 在切换分辨率、UAC、全屏游戏、GPU TDR 时可能报错，丢弃句柄以便下一拍自动重建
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
        self.ensure_com_mf()?;
        self.ensure_encoder(frame.width, frame.height, cfg)?;
        let result = self.encode_with_current_encoder(frame, force_keyframe)?;
        if result.is_some() {
            self.consecutive_empty_encodes = 0;
            return Ok(result);
        }
        self.consecutive_empty_encodes += 1;
        // 若硬件编码器连续 20 帧无任何输出（驱动异常/TDR），自动重建编码器并强出关键帧自愈
        if self.consecutive_empty_encodes >= 20 {
            self.reset_encoder();
            self.ensure_encoder(frame.width, frame.height, cfg)?;
            let recovered = self.encode_with_current_encoder(frame, true)?;
            if recovered.is_some() {
                self.consecutive_empty_encodes = 0;
            }
            return Ok(recovered);
        }
        Ok(None)
    }

    fn reset_encoder(&mut self) {
        self.encoder = None;
        self.encoder_codec = None;
        self.encoder_dims = (0, 0);
        self.consecutive_empty_encodes = 0;
    }
}

impl WindowsBackend {
    fn encode_with_current_encoder(
        &mut self,
        frame: &CapturedBgra,
        force_keyframe: bool,
    ) -> Result<Option<(WireCodec, Vec<u8>, bool)>, String> {
        let enc = self.encoder.as_mut().ok_or("encoder missing")?;
        match enc {
            ActiveWinEncoder::Single(mf) => {
                bgra_to_nv12_into(&frame.bgra, frame.width, frame.height, &mut self.nv12_buf);
                let Some(u) = mf.encode_nv12(&self.nv12_buf, force_keyframe)? else {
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
            bgra,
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
            // 连续编码 60 帧，防止异步 MFT METransformNeedInput 令牌泄漏死锁回归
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
        }
    }
}
