//! Windows 原生采集（DXGI Desktop Duplication）与 MediaFoundation 硬件编码（H.264 / HEVC / Dual YUV 4:4:4）。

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
};
use windows::Win32::Media::MediaFoundation::{
    IMFMediaBuffer, IMFMediaType, IMFSample, IMFTransform, MFCreateMediaType, MFCreateMemoryBuffer,
    MFCreateSample, MFMediaType_Video, MFStartup, MFTEnumEx, MFVideoFormat_H264,
    MFVideoFormat_HEVC, MFVideoFormat_NV12, MFT_CATEGORY_VIDEO_ENCODER, MFT_ENUM_FLAG_HARDWARE,
    MFT_ENUM_FLAG_SORTANDFILTER, MFT_ENUM_FLAG_SYNCMFT, MFT_OUTPUT_DATA_BUFFER,
    MFT_OUTPUT_STREAM_PROVIDES_SAMPLES, MFT_REGISTER_TYPE_INFO, MF_E_TRANSFORM_NEED_MORE_INPUT,
    MF_MT_AVG_BITRATE, MF_MT_FRAME_RATE, MF_MT_FRAME_SIZE, MF_MT_INTERLACE_MODE, MF_MT_MAJOR_TYPE,
    MF_MT_SUBTYPE, MF_VERSION,
};
use windows::Win32::System::Com::{CoInitializeEx, COINIT_MULTITHREADED};

use crate::capture::{CapturedBgra, EncodedUnit, NativeCodec, PlatformBackend, StreamConfig};
use crate::wire::{encode_dual_yuv444_payload, WireCodec};
use crate::yuv444::{bgra_to_nv12, split_bgra_to_dual_nv12, Nv12Frame};

const MF_STARTUP_FULL: u32 = 0;

struct DxgiCapture {
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    duplication: IDXGIOutputDuplication,
    staging: Option<ID3D11Texture2D>,
    staging_size: (u32, u32),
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
                output_index,
            })
        }
    }

    fn acquire_bgra(&mut self, max_w: usize, max_h: usize) -> Result<Option<CapturedBgra>, String> {
        unsafe {
            let mut info = DXGI_OUTDUPL_FRAME_INFO::default();
            let mut resource: Option<IDXGIResource> = None;
            match self
                .duplication
                .AcquireNextFrame(16, &mut info, &mut resource)
            {
                Ok(()) => {}
                Err(e) if e.code() == DXGI_ERROR_WAIT_TIMEOUT => return Ok(None),
                Err(e) if e.code() == DXGI_ERROR_ACCESS_LOST => {
                    return Err("dxgi-access-lost".to_string());
                }
                Err(e) => return Err(format!("AcquireNextFrame failed: {e}")),
            }
            let Some(res) = resource else {
                let _ = self.duplication.ReleaseFrame();
                return Ok(None);
            };
            let tex: ID3D11Texture2D = match res.cast() {
                Ok(t) => t,
                Err(e) => {
                    let _ = self.duplication.ReleaseFrame();
                    return Err(format!("cast ID3D11Texture2D: {e}"));
                }
            };
            let mut desc = D3D11_TEXTURE2D_DESC::default();
            tex.GetDesc(&mut desc);
            if self.staging.is_none() || self.staging_size != (desc.Width, desc.Height) {
                let mut sdesc = desc;
                sdesc.Usage = D3D11_USAGE_STAGING;
                sdesc.BindFlags = 0;
                sdesc.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
                sdesc.MiscFlags = 0;
                let mut stex = None;
                self.device
                    .CreateTexture2D(&sdesc, None, Some(&mut stex))
                    .map_err(|e| format!("CreateTexture2D staging: {e}"))?;
                self.staging = stex;
                self.staging_size = (desc.Width, desc.Height);
            }
            let staging = self.staging.as_ref().ok_or("missing staging texture")?;
            self.context.CopyResource(staging, &tex);
            let _ = self.duplication.ReleaseFrame();

            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            self.context
                .Map(staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
                .map_err(|e| format!("Map staging failed: {e}"))?;

            let src_w = desc.Width as usize;
            let src_h = desc.Height as usize;
            let row_pitch = mapped.RowPitch as usize;
            let src_slice =
                std::slice::from_raw_parts(mapped.pData as *const u8, row_pitch * src_h);
            let scaled = downscale_bgra_box(src_slice, src_w, src_h, row_pitch, max_w, max_h);
            self.context.Unmap(staging, 0);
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
    if dst_w == src_w && dst_h == src_h {
        for y in 0..dst_h {
            let s = &src[y * row_pitch..y * row_pitch + dst_w * 4];
            bgra[y * dst_w * 4..(y + 1) * dst_w * 4].copy_from_slice(s);
        }
    } else {
        for y in 0..dst_h {
            let sy = (y * src_h / dst_h).min(src_h - 1);
            let s_row = sy * row_pitch;
            for x in 0..dst_w {
                let sx = (x * src_w / dst_w).min(src_w - 1);
                let so = s_row + sx * 4;
                let doff = (y * dst_w + x) * 4;
                bgra[doff..doff + 4].copy_from_slice(&src[so..so + 4]);
            }
        }
    }
    CapturedBgra {
        width: dst_w,
        height: dst_h,
        bgra,
    }
}

struct MfEncoder {
    mft: IMFTransform,
    is_hevc: bool,
    fps: u16,
    frame_idx: i64,
    provides_samples: bool,
    output_buf_size: u32,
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
            let mft = activate_mft(
                &out_info,
                MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER,
            )
            .or_else(|_| {
                activate_mft(
                    &out_info,
                    MFT_ENUM_FLAG_SYNCMFT | MFT_ENUM_FLAG_SORTANDFILTER,
                )
            })?;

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
                .map_err(|e| format!("{e}"))?; // Progressive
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

            Ok(Self {
                mft,
                is_hevc,
                fps,
                frame_idx: 0,
                provides_samples,
                output_buf_size,
            })
        }
    }

    fn encode_nv12(
        &mut self,
        nv12: &Nv12Frame,
        _force_keyframe: bool,
    ) -> Result<Option<EncodedUnit>, String> {
        unsafe {
            let total_len = (nv12.y.len() + nv12.uv.len()) as u32;
            let buf: IMFMediaBuffer = MFCreateMemoryBuffer(total_len)
                .map_err(|e| format!("MFCreateMemoryBuffer: {e}"))?;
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

            self.mft
                .ProcessInput(0, &sample, 0)
                .map_err(|e| format!("ProcessInput: {e}"))?;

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
    }
}

unsafe fn activate_mft(
    out_info: &MFT_REGISTER_TYPE_INFO,
    flags: windows::Win32::Media::MediaFoundation::MFT_ENUM_FLAG,
) -> Result<IMFTransform, String> {
    let mut activates = std::ptr::null_mut();
    let mut count = 0u32;
    MFTEnumEx(
        MFT_CATEGORY_VIDEO_ENCODER,
        flags,
        None,
        Some(out_info),
        &mut activates,
        &mut count,
    )
    .map_err(|e| format!("MFTEnumEx: {e}"))?;
    if count == 0 || activates.is_null() {
        return Err("no matching MFT encoder".to_string());
    }
    let slice = std::slice::from_raw_parts(activates, count as usize);
    let mut found: Option<IMFTransform> = None;
    for act in slice {
        if found.is_none() {
            if let Some(a) = act {
                if let Ok(t) = a.ActivateObject::<IMFTransform>() {
                    found = Some(t);
                }
            }
        }
    }
    // 保留激活表清理
    windows::Win32::System::Com::CoTaskMemFree(Some(activates as *const _));
    found.ok_or_else(|| "failed to activate MFT encoder".to_string())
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
}

impl WindowsBackend {
    pub fn new() -> Self {
        Self {
            initialized: false,
            capture: None,
            encoder: None,
            encoder_codec: None,
            encoder_dims: (0, 0),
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
            NativeCodec::Hevc => ActiveWinEncoder::Single(MfEncoder::new(
                dims.0,
                dims.1,
                true,
                cfg.bitrate_kbps,
                cfg.fps,
            )?),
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
            if e == "dxgi-access-lost" {
                self.capture = None;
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
        let enc = self.encoder.as_mut().ok_or("encoder missing")?;
        match enc {
            ActiveWinEncoder::Single(mf) => {
                let nv12 = bgra_to_nv12(&frame.bgra, frame.width, frame.height);
                let Some(u) = mf.encode_nv12(&nv12, force_keyframe)? else {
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
                let dual = split_bgra_to_dual_nv12(&frame.bgra, frame.width, frame.height);
                let Some(m) = main.encode_nv12(&dual.main, force_keyframe)? else {
                    return Ok(None);
                };
                let Some(a) = aux.encode_nv12(&dual.aux, force_keyframe || m.keyframe)? else {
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

    fn reset_encoder(&mut self) {
        self.encoder = None;
        self.encoder_codec = None;
        self.encoder_dims = (0, 0);
    }
}
