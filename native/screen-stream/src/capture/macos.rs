//! macOS 原生采集（CoreGraphics / ScreenCaptureKit 路径）与 Apple VideoToolbox 硬件编码
//! （HEVC / H.264 / 双路 H264Yuv444Dual，零 B 帧实时低延迟输出 Annex-B）。

use std::ffi::{c_char, c_void};
use std::ptr;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Instant;

use crate::capture::cursor::draw_fallback_arrow_bgra;
use crate::capture::{
    calc_qp_bounds, fit_even_dims, pixel_crop_to_logical_rect, static_refinement_rate,
    CapturedBgra, CropRect, DirectCaptureOutcome, DirectEncodedFrame, EncodedUnit, NativeCodec,
    PlatformBackend, StaticRefinementTracker, StreamConfig, ULTRA_LONG_GOP_FRAMES,
};
use crate::wire::{encode_dual_yuv444_payload, WireCodec};
use crate::yuv444::{bgra_to_nv12_into, split_bgra_to_dual_nv12_into, DualNv12Frames, Nv12Frame};

type OSStatus = i32;
type CFTypeRef = *const c_void;
type CFStringRef = *const c_void;
type CFDictionaryRef = *const c_void;
type CFArrayRef = *const c_void;
type CFAllocatorRef = *const c_void;
type CFNumberRef = *const c_void;
type CGImageRef = *mut c_void;
type CGColorSpaceRef = *mut c_void;
type CGContextRef = *mut c_void;
type CGDisplayModeRef = *const c_void;
type CVPixelBufferRef = *mut c_void;
type VTCompressionSessionRef = *mut c_void;
type CMSampleBufferRef = *mut c_void;
type CMBlockBufferRef = *mut c_void;
type CMFormatDescriptionRef = *const c_void;

const K_CF_NUMBER_SINT32_TYPE: isize = 3;
const K_CF_NUMBER_DOUBLE_TYPE: isize = 13;
const K_CV_PIXEL_FORMAT_420V: u32 = 0x3432_3076; // '420v' NV12 video range
const K_CM_VIDEO_CODEC_H264: u32 = 0x6176_6331; // 'avc1'
const K_CM_VIDEO_CODEC_HEVC: u32 = 0x6876_6331; // 'hvc1'
const K_CG_IMAGE_ALPHA_PREMULTIPLIED_FIRST: u32 = 2;
const K_CG_BITMAP_BYTE_ORDER_32_LITTLE: u32 = 2 << 12;

#[repr(C)]
#[derive(Clone, Copy)]
struct CMTime {
    value: i64,
    timescale: i32,
    flags: u32,
    epoch: i64,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct CGPoint {
    x: f64,
    y: f64,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct CGSize {
    width: f64,
    height: f64,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct CGRect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    static kCFAllocatorDefault: CFAllocatorRef;
    static kCFBooleanTrue: CFTypeRef;
    static kCFBooleanFalse: CFTypeRef;
    static kCFTypeDictionaryKeyCallBacks: c_void;
    static kCFTypeDictionaryValueCallBacks: c_void;
    static kCFTypeArrayCallBacks: c_void;

    fn CFRelease(cf: CFTypeRef);
    fn CFNumberCreate(
        allocator: CFAllocatorRef,
        the_type: isize,
        value_ptr: *const c_void,
    ) -> CFNumberRef;
    fn CFArrayCreate(
        allocator: CFAllocatorRef,
        values: *const *const c_void,
        num_values: isize,
        callbacks: *const c_void,
    ) -> CFArrayRef;
    fn CFDictionaryCreate(
        allocator: CFAllocatorRef,
        keys: *const *const c_void,
        values: *const *const c_void,
        num_values: isize,
        key_callbacks: *const c_void,
        value_callbacks: *const c_void,
    ) -> CFDictionaryRef;
    fn CFDictionaryContainsKey(the_dict: CFDictionaryRef, key: *const c_void) -> u8;
    fn CFArrayGetCount(the_array: CFArrayRef) -> isize;
    fn CFArrayGetValueAtIndex(the_array: CFArrayRef, idx: isize) -> *const c_void;
}

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGMainDisplayID() -> u32;
    fn CGDisplayBounds(display: u32) -> CGRect;
    fn CGDisplayCopyDisplayMode(display: u32) -> CGDisplayModeRef;
    fn CGDisplayModeGetPixelWidth(mode: CGDisplayModeRef) -> usize;
    fn CGDisplayModeGetPixelHeight(mode: CGDisplayModeRef) -> usize;
    fn CGDisplayModeRelease(mode: CGDisplayModeRef);
    fn CGDisplayCreateImage(display: u32) -> CGImageRef;
    fn CGImageCreateWithImageInRect(image: CGImageRef, rect: CGRect) -> CGImageRef;
    fn CGEventCreate(source: *const c_void) -> CFTypeRef;
    fn CGEventGetLocation(event: CFTypeRef) -> CGPoint;
    fn CGImageGetWidth(image: CGImageRef) -> usize;
    fn CGImageGetHeight(image: CGImageRef) -> usize;
    fn CGImageRelease(image: CGImageRef);
    fn CGColorSpaceCreateDeviceRGB() -> CGColorSpaceRef;
    fn CGColorSpaceRelease(space: CGColorSpaceRef);
    fn CGBitmapContextCreate(
        data: *mut c_void,
        width: usize,
        height: usize,
        bits_per_component: usize,
        bytes_per_row: usize,
        space: CGColorSpaceRef,
        bitmap_info: u32,
    ) -> CGContextRef;
    fn CGContextDrawImage(c: CGContextRef, rect: CGRect, image: CGImageRef);
    fn CGContextRelease(c: CGContextRef);
}

#[link(name = "AppKit", kind = "framework")]
extern "C" {}

#[link(name = "objc")]
extern "C" {
    fn objc_getClass(name: *const c_char) -> *const c_void;
    fn sel_registerName(name: *const c_char) -> *const c_void;
    fn objc_msgSend();
    fn objc_autoreleasePoolPush() -> *mut c_void;
    fn objc_autoreleasePoolPop(pool: *mut c_void);
}

#[link(name = "CoreVideo", kind = "framework")]
extern "C" {
    fn CVPixelBufferCreate(
        allocator: CFAllocatorRef,
        width: usize,
        height: usize,
        pixel_format_type: u32,
        pixel_buffer_attributes: CFDictionaryRef,
        pixel_buffer_out: *mut CVPixelBufferRef,
    ) -> i32;
    fn CVPixelBufferLockBaseAddress(pixel_buffer: CVPixelBufferRef, lock_flags: u64) -> i32;
    fn CVPixelBufferUnlockBaseAddress(pixel_buffer: CVPixelBufferRef, unlock_flags: u64) -> i32;
    fn CVPixelBufferGetBaseAddressOfPlane(
        pixel_buffer: CVPixelBufferRef,
        plane_index: usize,
    ) -> *mut u8;
    fn CVPixelBufferGetBytesPerRowOfPlane(
        pixel_buffer: CVPixelBufferRef,
        plane_index: usize,
    ) -> usize;
    fn CVPixelBufferGetWidth(pixel_buffer: CVPixelBufferRef) -> usize;
    fn CVPixelBufferGetHeight(pixel_buffer: CVPixelBufferRef) -> usize;
    fn CVPixelBufferRetain(texture: CVPixelBufferRef) -> CVPixelBufferRef;
    fn CVPixelBufferRelease(texture: CVPixelBufferRef);
}

extern "C" {
    fn enso_sck_start_ex(
        display_id: u32,
        width: i32,
        height: i32,
        fps: i32,
        nv12_mode: i32,
        has_crop: i32,
        crop_x: f64,
        crop_y: f64,
        crop_w: f64,
        crop_h: f64,
    ) -> *mut c_void;
    fn enso_sck_update_config(
        handle: *mut c_void,
        width: i32,
        height: i32,
        fps: i32,
        has_crop: i32,
        crop_x: f64,
        crop_y: f64,
        crop_w: f64,
        crop_h: f64,
    ) -> i32;
    fn enso_sck_take_latest(handle: *mut c_void, wait_ms: i32) -> CVPixelBufferRef;
    fn enso_sck_stop(handle: *mut c_void);
}

#[link(name = "CoreMedia", kind = "framework")]
extern "C" {
    static kCMSampleAttachmentKey_NotSync: CFStringRef;
    static kCMFormatDescriptionColorPrimaries_ITU_R_709_2: CFStringRef;
    static kCMFormatDescriptionTransferFunction_sRGB: CFStringRef;
    static kCMFormatDescriptionTransferFunction_ITU_R_709_2: CFStringRef;
    static kCMFormatDescriptionYCbCrMatrix_ITU_R_709_2: CFStringRef;

    fn CMTimeMake(value: i64, timescale: i32) -> CMTime;
    fn CMSampleBufferGetDataBuffer(sbuf: CMSampleBufferRef) -> CMBlockBufferRef;
    fn CMSampleBufferGetFormatDescription(sbuf: CMSampleBufferRef) -> CMFormatDescriptionRef;
    fn CMSampleBufferGetSampleAttachmentsArray(
        sbuf: CMSampleBufferRef,
        create_if_necessary: u8,
    ) -> CFArrayRef;
    fn CMBlockBufferGetDataLength(the_buffer: CMBlockBufferRef) -> usize;
    fn CMBlockBufferCopyDataBytes(
        the_source_buffer: CMBlockBufferRef,
        offset_to_data: usize,
        data_length: usize,
        destination: *mut u8,
    ) -> OSStatus;
    fn CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
        video_desc: CMFormatDescriptionRef,
        parameter_set_index: usize,
        parameter_set_pointer_out: *mut *const u8,
        parameter_set_size_out: *mut usize,
        parameter_set_count_out: *mut usize,
        nal_unit_header_length_out: *mut i32,
    ) -> OSStatus;
    fn CMVideoFormatDescriptionGetHEVCParameterSetAtIndex(
        video_desc: CMFormatDescriptionRef,
        parameter_set_index: usize,
        parameter_set_pointer_out: *mut *const u8,
        parameter_set_size_out: *mut usize,
        parameter_set_count_out: *mut usize,
        nal_unit_header_length_out: *mut i32,
    ) -> OSStatus;
}

type VTCompressionOutputCallback = extern "C" fn(
    output_callback_ref_con: *mut c_void,
    source_frame_ref_con: *mut c_void,
    status: OSStatus,
    info_flags: u32,
    sample_buffer: CMSampleBufferRef,
);

#[link(name = "VideoToolbox", kind = "framework")]
extern "C" {
    static kVTCompressionPropertyKey_RealTime: CFStringRef;
    static kVTCompressionPropertyKey_AllowFrameReordering: CFStringRef;
    static kVTCompressionPropertyKey_AllowOpenGOP: CFStringRef;
    static kVTCompressionPropertyKey_PrioritizeEncodingSpeedOverQuality: CFStringRef;
    static kVTCompressionPropertyKey_ProfileLevel: CFStringRef;
    static kVTCompressionPropertyKey_ColorPrimaries: CFStringRef;
    static kVTCompressionPropertyKey_TransferFunction: CFStringRef;
    static kVTCompressionPropertyKey_YCbCrMatrix: CFStringRef;
    static kVTCompressionPropertyKey_MaxFrameDelayCount: CFStringRef;
    static kVTCompressionPropertyKey_AverageBitRate: CFStringRef;
    static kVTCompressionPropertyKey_DataRateLimits: CFStringRef;
    static kVTCompressionPropertyKey_ExpectedFrameRate: CFStringRef;
    static kVTCompressionPropertyKey_MaxKeyFrameInterval: CFStringRef;
    static kVTEncodeFrameOptionKey_ForceKeyFrame: CFStringRef;
    static kVTProfileLevel_H264_High_AutoLevel: CFStringRef;
    static kVTProfileLevel_H264_Main_AutoLevel: CFStringRef;
    static kVTProfileLevel_HEVC_Main_AutoLevel: CFStringRef;

    fn VTCompressionSessionCreate(
        allocator: CFAllocatorRef,
        width: i32,
        height: i32,
        codec_type: u32,
        encoder_specification: CFDictionaryRef,
        source_image_buffer_attributes: CFDictionaryRef,
        compressed_data_allocator: CFAllocatorRef,
        output_callback: VTCompressionOutputCallback,
        output_callback_ref_con: *mut c_void,
        compression_session_out: *mut VTCompressionSessionRef,
    ) -> OSStatus;
    fn VTCompressionSessionPrepareToEncodeFrames(session: VTCompressionSessionRef) -> OSStatus;
    fn VTCompressionSessionEncodeFrame(
        session: VTCompressionSessionRef,
        image_buffer: CVPixelBufferRef,
        presentation_time_stamp: CMTime,
        duration: CMTime,
        frame_properties: CFDictionaryRef,
        source_frame_ref_con: *mut c_void,
        info_flags_out: *mut u32,
    ) -> OSStatus;
    fn VTCompressionSessionCompleteFrames(
        session: VTCompressionSessionRef,
        complete_until_presentation_time_stamp: CMTime,
    ) -> OSStatus;
    fn VTCompressionSessionInvalidate(session: VTCompressionSessionRef);
    fn VTSessionSetProperty(
        session: VTCompressionSessionRef,
        property_key: CFStringRef,
        property_value: CFTypeRef,
    ) -> OSStatus;
}

struct CallbackState {
    is_hevc: bool,
    output: Arc<Mutex<Vec<EncodedUnit>>>,
}

extern "C" fn vt_output_callback(
    ref_con: *mut c_void,
    _source_ref: *mut c_void,
    status: OSStatus,
    _info_flags: u32,
    sample_buffer: CMSampleBufferRef,
) {
    if status != 0 || sample_buffer.is_null() || ref_con.is_null() {
        return;
    }
    unsafe {
        let state = &*(ref_con as *const CallbackState);
        let attachments = CMSampleBufferGetSampleAttachmentsArray(sample_buffer, 0);
        let mut keyframe = true;
        if !attachments.is_null() && CFArrayGetCount(attachments) > 0 {
            let dict = CFArrayGetValueAtIndex(attachments, 0) as CFDictionaryRef;
            if !dict.is_null() && CFDictionaryContainsKey(dict, kCMSampleAttachmentKey_NotSync) != 0
            {
                keyframe = false;
            }
        }

        let mut annex_b = Vec::new();
        let mut nal_len_size: usize = 4;

        let fmt = CMSampleBufferGetFormatDescription(sample_buffer);
        if !fmt.is_null() {
            let mut count: usize = 0;
            let mut header_len: i32 = 4;
            let st = if state.is_hevc {
                CMVideoFormatDescriptionGetHEVCParameterSetAtIndex(
                    fmt,
                    0,
                    ptr::null_mut(),
                    ptr::null_mut(),
                    &mut count,
                    &mut header_len,
                )
            } else {
                CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
                    fmt,
                    0,
                    ptr::null_mut(),
                    ptr::null_mut(),
                    &mut count,
                    &mut header_len,
                )
            };
            if st == 0 && header_len > 0 {
                nal_len_size = header_len as usize;
                if keyframe {
                    for idx in 0..count {
                        let mut ptr_out: *const u8 = ptr::null();
                        let mut size_out: usize = 0;
                        let ps_st = if state.is_hevc {
                            CMVideoFormatDescriptionGetHEVCParameterSetAtIndex(
                                fmt,
                                idx,
                                &mut ptr_out,
                                &mut size_out,
                                ptr::null_mut(),
                                ptr::null_mut(),
                            )
                        } else {
                            CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
                                fmt,
                                idx,
                                &mut ptr_out,
                                &mut size_out,
                                ptr::null_mut(),
                                ptr::null_mut(),
                            )
                        };
                        if ps_st == 0 && !ptr_out.is_null() && size_out > 0 {
                            annex_b.extend_from_slice(&[0, 0, 0, 1]);
                            annex_b
                                .extend_from_slice(std::slice::from_raw_parts(ptr_out, size_out));
                        }
                    }
                }
            }
        }

        let block = CMSampleBufferGetDataBuffer(sample_buffer);
        if block.is_null() {
            return;
        }
        let total = CMBlockBufferGetDataLength(block);
        if total == 0 {
            return;
        }
        let mut raw = vec![0u8; total];
        if CMBlockBufferCopyDataBytes(block, 0, total, raw.as_mut_ptr()) != 0 {
            return;
        }
        let mut off = 0usize;
        while off + nal_len_size <= raw.len() {
            let nal_len = match nal_len_size {
                4 => u32::from_be_bytes(raw[off..off + 4].try_into().unwrap()) as usize,
                2 => u16::from_be_bytes(raw[off..off + 2].try_into().unwrap()) as usize,
                1 => raw[off] as usize,
                _ => break,
            };
            off += nal_len_size;
            if nal_len == 0 || off + nal_len > raw.len() {
                break;
            }
            annex_b.extend_from_slice(&[0, 0, 0, 1]);
            annex_b.extend_from_slice(&raw[off..off + nal_len]);
            off += nal_len;
        }

        if !annex_b.is_empty() {
            if let Ok(mut guard) = state.output.lock() {
                guard.push(EncodedUnit { annex_b, keyframe });
            }
        }
    }
}

pub struct VtEncoder {
    session: VTCompressionSessionRef,
    width: usize,
    height: usize,
    is_hevc: bool,
    bitrate_kbps: u32,
    static_refinement: bool,
    fps: u16,
    started_at: Instant,
    last_pts_us: Option<i64>,
    callback_box: *mut CallbackState,
    output: Arc<Mutex<Vec<EncodedUnit>>>,
}

impl VtEncoder {
    pub fn new(
        width: usize,
        height: usize,
        is_hevc: bool,
        bitrate_kbps: u32,
        fps: u16,
    ) -> Result<Self, String> {
        let w = (width & !1).max(2);
        let h = (height & !1).max(2);
        let output = Arc::new(Mutex::new(Vec::new()));
        let callback_box = Box::into_raw(Box::new(CallbackState {
            is_hevc,
            output: Arc::clone(&output),
        }));
        let mut session: VTCompressionSessionRef = ptr::null_mut();
        let codec_type = if is_hevc {
            K_CM_VIDEO_CODEC_HEVC
        } else {
            K_CM_VIDEO_CODEC_H264
        };
        let status = unsafe {
            VTCompressionSessionCreate(
                kCFAllocatorDefault,
                w as i32,
                h as i32,
                codec_type,
                ptr::null(),
                ptr::null(),
                kCFAllocatorDefault,
                vt_output_callback,
                callback_box as *mut c_void,
                &mut session,
            )
        };
        if status != 0 || session.is_null() {
            unsafe {
                drop(Box::from_raw(callback_box));
            }
            return Err(format!(
                "VTCompressionSessionCreate failed: status={status}"
            ));
        }

        unsafe {
            VTSessionSetProperty(session, kVTCompressionPropertyKey_RealTime, kCFBooleanTrue);
            VTSessionSetProperty(
                session,
                kVTCompressionPropertyKey_AllowFrameReordering,
                kCFBooleanFalse,
            );
            VTSessionSetProperty(
                session,
                kVTCompressionPropertyKey_AllowOpenGOP,
                kCFBooleanFalse,
            );
            // 质量优先：在大面积滚动时减少粗糙量化，显著降低文字发虚
            VTSessionSetProperty(
                session,
                kVTCompressionPropertyKey_PrioritizeEncodingSpeedOverQuality,
                kCFBooleanFalse,
            );
            // 显式 BT.709 / sRGB 色彩标签，防止跨端解码误按 BT.601 还原导致小字边缘模糊
            VTSessionSetProperty(
                session,
                kVTCompressionPropertyKey_ColorPrimaries,
                kCMFormatDescriptionColorPrimaries_ITU_R_709_2,
            );
            if VTSessionSetProperty(
                session,
                kVTCompressionPropertyKey_TransferFunction,
                kCMFormatDescriptionTransferFunction_sRGB,
            ) != 0
            {
                VTSessionSetProperty(
                    session,
                    kVTCompressionPropertyKey_TransferFunction,
                    kCMFormatDescriptionTransferFunction_ITU_R_709_2,
                );
            }
            VTSessionSetProperty(
                session,
                kVTCompressionPropertyKey_YCbCrMatrix,
                kCMFormatDescriptionYCbCrMatrix_ITU_R_709_2,
            );
            set_cf_i32(session, kVTCompressionPropertyKey_MaxFrameDelayCount, 0);
            if is_hevc {
                VTSessionSetProperty(
                    session,
                    kVTCompressionPropertyKey_ProfileLevel,
                    kVTProfileLevel_HEVC_Main_AutoLevel,
                );
            } else {
                // H.264 High Profile (CABAC + 8x8 DCT) 兼顾零 B 帧，文字清晰度明显高于 Baseline
                if VTSessionSetProperty(
                    session,
                    kVTCompressionPropertyKey_ProfileLevel,
                    kVTProfileLevel_H264_High_AutoLevel,
                ) != 0
                {
                    VTSessionSetProperty(
                        session,
                        kVTCompressionPropertyKey_ProfileLevel,
                        kVTProfileLevel_H264_Main_AutoLevel,
                    );
                }
            }
            apply_rate_and_qp(session, w, h, bitrate_kbps, false);
            set_cf_f64(
                session,
                kVTCompressionPropertyKey_ExpectedFrameRate,
                fps.max(1) as f64,
            );
            set_cf_i32(
                session,
                kVTCompressionPropertyKey_MaxKeyFrameInterval,
                ULTRA_LONG_GOP_FRAMES as i32,
            );
            VTCompressionSessionPrepareToEncodeFrames(session);
        }

        Ok(Self {
            session,
            width: w,
            height: h,
            is_hevc,
            bitrate_kbps,
            static_refinement: false,
            fps: fps.max(1),
            started_at: Instant::now(),
            last_pts_us: None,
            callback_box,
            output,
        })
    }

    pub fn update_rate(&mut self, bitrate_kbps: u32, fps: u16, static_refinement: bool) {
        if bitrate_kbps != self.bitrate_kbps || static_refinement != self.static_refinement {
            self.bitrate_kbps = bitrate_kbps;
            self.static_refinement = static_refinement;
            unsafe {
                apply_rate_and_qp(
                    self.session,
                    self.width,
                    self.height,
                    bitrate_kbps,
                    static_refinement,
                );
            }
        }
        let fps = fps.max(1);
        if fps != self.fps {
            self.fps = fps;
            unsafe {
                set_cf_f64(
                    self.session,
                    kVTCompressionPropertyKey_ExpectedFrameRate,
                    fps as f64,
                );
            }
        }
    }

    /// 零拷贝编码现成的 `CVPixelBufferRef`（如 ScreenCaptureKit GPU 输出的 `'420v'` NV12 帧）。
    unsafe fn encode_pixel_buffer(
        &mut self,
        pb: CVPixelBufferRef,
        force_keyframe: bool,
    ) -> Result<Option<EncodedUnit>, String> {
        // 使用真实单调时钟微秒 PTS，让 VideoToolbox 按实际帧间隔（而非目标满帧率合成节拍）计算码率窗口，
        // 防止 60fps 实滚在 90fps 目标下或 120ms 静态精修帧被压缩进错误窗口导致 QP 飙升发虚
        let now_us = self.started_at.elapsed().as_micros().min(i64::MAX as u128) as i64;
        let pts_us = match self.last_pts_us {
            Some(prev) if now_us <= prev => prev.saturating_add(1_000),
            _ => now_us,
        };
        let dur_us = match self.last_pts_us {
            Some(prev) => (pts_us - prev).clamp(1_000, 1_000_000),
            None => (1_000_000 / self.fps.max(1) as i64).max(1_000),
        };
        self.last_pts_us = Some(pts_us);
        let pts = unsafe { CMTimeMake(pts_us, 1_000_000) };
        let dur = unsafe { CMTimeMake(dur_us, 1_000_000) };

        let frame_props = if force_keyframe {
            unsafe {
                let keys = [kVTEncodeFrameOptionKey_ForceKeyFrame];
                let vals = [kCFBooleanTrue];
                CFDictionaryCreate(
                    kCFAllocatorDefault,
                    keys.as_ptr(),
                    vals.as_ptr(),
                    1,
                    &kCFTypeDictionaryKeyCallBacks,
                    &kCFTypeDictionaryValueCallBacks,
                )
            }
        } else {
            ptr::null()
        };

        let mut flags: u32 = 0;
        let encode_st = unsafe {
            VTCompressionSessionEncodeFrame(
                self.session,
                pb,
                pts,
                dur,
                frame_props,
                ptr::null_mut(),
                &mut flags,
            )
        };
        unsafe {
            if !frame_props.is_null() {
                CFRelease(frame_props);
            }
        }
        if encode_st != 0 {
            return Err(format!(
                "VTCompressionSessionEncodeFrame failed: {encode_st}"
            ));
        }
        unsafe {
            VTCompressionSessionCompleteFrames(self.session, pts);
        }
        let mut guard = self.output.lock().map_err(|_| "vt output lock poisoned")?;
        Ok(guard.pop())
    }

    pub fn encode_nv12(
        &mut self,
        nv12: &Nv12Frame,
        force_keyframe: bool,
    ) -> Result<Option<EncodedUnit>, String> {
        let mut pb: CVPixelBufferRef = ptr::null_mut();
        let st = unsafe {
            CVPixelBufferCreate(
                kCFAllocatorDefault,
                nv12.width,
                nv12.height,
                K_CV_PIXEL_FORMAT_420V,
                ptr::null(),
                &mut pb,
            )
        };
        if st != 0 || pb.is_null() {
            return Err(format!("CVPixelBufferCreate failed: {st}"));
        }

        unsafe {
            CVPixelBufferLockBaseAddress(pb, 0);
            let dst_y = CVPixelBufferGetBaseAddressOfPlane(pb, 0);
            let stride_y = CVPixelBufferGetBytesPerRowOfPlane(pb, 0);
            for row in 0..nv12.height {
                ptr::copy_nonoverlapping(
                    nv12.y.as_ptr().add(row * nv12.width),
                    dst_y.add(row * stride_y),
                    nv12.width,
                );
            }
            let dst_uv = CVPixelBufferGetBaseAddressOfPlane(pb, 1);
            let stride_uv = CVPixelBufferGetBytesPerRowOfPlane(pb, 1);
            for row in 0..(nv12.height / 2) {
                ptr::copy_nonoverlapping(
                    nv12.uv.as_ptr().add(row * nv12.width),
                    dst_uv.add(row * stride_uv),
                    nv12.width,
                );
            }
            CVPixelBufferUnlockBaseAddress(pb, 0);
        }

        let res = unsafe { self.encode_pixel_buffer(pb, force_keyframe) };
        unsafe {
            CVPixelBufferRelease(pb);
        }
        res
    }
}

impl Drop for VtEncoder {
    fn drop(&mut self) {
        unsafe {
            VTCompressionSessionInvalidate(self.session);
            CFRelease(self.session as CFTypeRef);
            drop(Box::from_raw(self.callback_box));
        }
    }
}

unsafe fn set_cf_i32(session: VTCompressionSessionRef, key: CFStringRef, val: i32) {
    let num = CFNumberCreate(
        kCFAllocatorDefault,
        K_CF_NUMBER_SINT32_TYPE,
        &val as *const i32 as *const c_void,
    );
    if !num.is_null() {
        VTSessionSetProperty(session, key, num);
        CFRelease(num);
    }
}

unsafe fn set_cf_f64(session: VTCompressionSessionRef, key: CFStringRef, val: f64) {
    let num = CFNumberCreate(
        kCFAllocatorDefault,
        K_CF_NUMBER_DOUBLE_TYPE,
        &val as *const f64 as *const c_void,
    );
    if !num.is_null() {
        VTSessionSetProperty(session, key, num);
        CFRelease(num);
    }
}

extern "C" {
    fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
}

const RTLD_DEFAULT: *mut c_void = (-2isize) as *mut c_void;

/// 动态解析 macOS 12/13+ 的 QP 上下限属性键，兼容较老系统部署目标不触发 dyld 缺失符号错误
fn vt_qp_prop_keys() -> (CFStringRef, CFStringRef) {
    static KEYS: OnceLock<(usize, usize)> = OnceLock::new();
    let &(min_qp, max_qp) = KEYS.get_or_init(|| unsafe {
        let resolve = |name: &[u8]| -> usize {
            let sym = dlsym(RTLD_DEFAULT, name.as_ptr() as *const c_char);
            if sym.is_null() {
                0
            } else {
                *(sym as *const CFStringRef) as usize
            }
        };
        (
            resolve(b"kVTCompressionPropertyKey_MinAllowedFrameQP\0"),
            resolve(b"kVTCompressionPropertyKey_MaxAllowedFrameQP\0"),
        )
    });
    (min_qp as CFStringRef, max_qp as CFStringRef)
}

/// 统一设置 AverageBitRate、DataRateLimits 与按 BPP 计算的 Min/MaxAllowedFrameQP：
/// 限制 Apple Silicon 硬件码控在全屏快速滚动时把 QP 拉爆，同时对窄带中继保留紧凑突发上限
unsafe fn apply_rate_and_qp(
    session: VTCompressionSessionRef,
    width: usize,
    height: usize,
    bitrate_kbps: u32,
    static_refinement: bool,
) {
    let (eff_kbps, qp) = if static_refinement {
        static_refinement_rate(bitrate_kbps, width, height)
    } else {
        (bitrate_kbps, calc_qp_bounds(width, height, bitrate_kbps))
    };
    let bitrate_bps = (eff_kbps as i64 * 1000).clamp(500_000, 100_000_000) as i32;
    set_cf_i32(
        session,
        kVTCompressionPropertyKey_AverageBitRate,
        bitrate_bps,
    );
    set_data_rate_limits(session, bitrate_bps);
    let (min_qp_key, max_qp_key) = vt_qp_prop_keys();
    if !min_qp_key.is_null() {
        set_cf_i32(session, min_qp_key, qp.min_qp as i32);
    }
    if !max_qp_key.is_null() {
        set_cf_i32(session, max_qp_key, qp.max_qp as i32);
    }
}

/// 突发码率上限：中继窄带（<= 3.5 Mbps）收紧至 1.15x / 0.5s 防止打爆 TURN；
/// 常规/局域网链路给 1.50x / 1.0s 突发余量，避免滚动起步瞬间被窗口掐死导致文字发虚
unsafe fn set_data_rate_limits(session: VTCompressionSessionRef, bitrate_bps: i32) {
    let bps = bitrate_bps.max(500_000) as f64;
    let (period_secs, burst_mult): (f64, f64) = if bps <= 3_500_000.0 {
        (0.5, 1.15)
    } else {
        (1.0, 1.50)
    };
    let bytes_per_window = ((bps / 8.0) * burst_mult * period_secs)
        .round()
        .max(98_304.0) as i32;
    let n_bytes = CFNumberCreate(
        kCFAllocatorDefault,
        K_CF_NUMBER_SINT32_TYPE,
        &bytes_per_window as *const i32 as *const c_void,
    );
    let n_secs = CFNumberCreate(
        kCFAllocatorDefault,
        K_CF_NUMBER_DOUBLE_TYPE,
        &period_secs as *const f64 as *const c_void,
    );
    if !n_bytes.is_null() && !n_secs.is_null() {
        let vals = [n_bytes, n_secs];
        let arr = CFArrayCreate(
            kCFAllocatorDefault,
            vals.as_ptr(),
            2,
            &kCFTypeArrayCallBacks,
        );
        if !arr.is_null() {
            VTSessionSetProperty(session, kVTCompressionPropertyKey_DataRateLimits, arr);
            CFRelease(arr);
        }
    }
    if !n_bytes.is_null() {
        CFRelease(n_bytes);
    }
    if !n_secs.is_null() {
        CFRelease(n_secs);
    }
}

enum ActiveMacEncoder {
    Single(VtEncoder),
    DualYuv444 { main: VtEncoder, aux: VtEncoder },
}

struct SckTargetLayout {
    dst_w: usize,
    dst_h: usize,
    clamped_crop: Option<CropRect>,
    logical_crop: Option<(f64, f64, f64, f64)>,
}

type SckStreamKey = (u32, usize, usize, u16, Option<CropRect>);

pub struct MacosBackend {
    encoder: Option<ActiveMacEncoder>,
    encoder_codec: Option<NativeCodec>,
    encoder_dims: (usize, usize),
    nv12_buf: Nv12Frame,
    dual_buf: DualNv12Frames,
    sck_handle: *mut c_void,
    sck_key: Option<SckStreamKey>,
    sck_failed: bool,
    last_sck_pb: CVPixelBufferRef,
    sck_refinement: StaticRefinementTracker,
}

impl Drop for MacosBackend {
    fn drop(&mut self) {
        self.stop_sck();
    }
}

impl MacosBackend {
    pub fn new() -> Self {
        Self {
            encoder: None,
            encoder_codec: None,
            encoder_dims: (0, 0),
            nv12_buf: Nv12Frame::default(),
            dual_buf: DualNv12Frames::default(),
            sck_handle: ptr::null_mut(),
            sck_key: None,
            sck_failed: false,
            last_sck_pb: ptr::null_mut(),
            sck_refinement: StaticRefinementTracker::new(),
        }
    }

    fn stop_sck(&mut self) {
        if !self.sck_handle.is_null() {
            unsafe {
                enso_sck_stop(self.sck_handle);
            }
            self.sck_handle = ptr::null_mut();
        }
        if !self.last_sck_pb.is_null() {
            unsafe {
                CVPixelBufferRelease(self.last_sck_pb);
            }
            self.last_sck_pb = ptr::null_mut();
        }
        self.sck_key = None;
        self.sck_refinement.reset();
    }

    fn display_pixel_dims(did: u32) -> Option<(usize, usize)> {
        unsafe {
            let mode = CGDisplayCopyDisplayMode(did);
            if !mode.is_null() {
                let pw = CGDisplayModeGetPixelWidth(mode);
                let ph = CGDisplayModeGetPixelHeight(mode);
                CGDisplayModeRelease(mode);
                if pw >= 2 && ph >= 2 {
                    return Some((pw, ph));
                }
            }
            let bounds = CGDisplayBounds(did);
            if bounds.width >= 2.0 && bounds.height >= 2.0 {
                return Some((
                    bounds.width.round() as usize,
                    bounds.height.round() as usize,
                ));
            }
            None
        }
    }

    fn compute_target_dims(
        display_id: u32,
        max_w: usize,
        max_h: usize,
        crop_rect: Option<CropRect>,
    ) -> SckTargetLayout {
        let did = if display_id == 0 {
            unsafe { CGMainDisplayID() }
        } else {
            display_id
        };
        if let Some((src_w, src_h)) = Self::display_pixel_dims(did) {
            if let Some(clamped) = crop_rect.and_then(|c| c.clamp_to_bounds(src_w, src_h)) {
                let (dst_w, dst_h) = fit_even_dims(
                    clamped.width as usize,
                    clamped.height as usize,
                    max_w,
                    max_h,
                );
                let bounds = unsafe { CGDisplayBounds(did) };
                let logical_dims = if bounds.width >= 2.0 && bounds.height >= 2.0 {
                    (bounds.width, bounds.height)
                } else {
                    (src_w as f64, src_h as f64)
                };
                let logical_crop =
                    pixel_crop_to_logical_rect(clamped, (src_w, src_h), logical_dims);
                return SckTargetLayout {
                    dst_w,
                    dst_h,
                    clamped_crop: Some(clamped),
                    logical_crop: Some(logical_crop),
                };
            }
            let (dst_w, dst_h) = fit_even_dims(src_w, src_h, max_w, max_h);
            SckTargetLayout {
                dst_w,
                dst_h,
                clamped_crop: None,
                logical_crop: None,
            }
        } else {
            SckTargetLayout {
                dst_w: (max_w & !1).max(2),
                dst_h: (max_h & !1).max(2),
                clamped_crop: None,
                logical_crop: None,
            }
        }
    }

    fn ensure_encoder(
        &mut self,
        w: usize,
        h: usize,
        cfg: &StreamConfig,
        static_refinement: bool,
    ) -> Result<(), String> {
        let dims = (w & !1, h & !1);
        if self.encoder.is_some()
            && self.encoder_codec == Some(cfg.codec)
            && self.encoder_dims == dims
        {
            if let Some(enc) = self.encoder.as_mut() {
                match enc {
                    ActiveMacEncoder::Single(e) => {
                        e.update_rate(cfg.bitrate_kbps, cfg.fps, static_refinement)
                    }
                    ActiveMacEncoder::DualYuv444 { main, aux } => {
                        main.update_rate((cfg.bitrate_kbps * 65) / 100, cfg.fps, static_refinement);
                        aux.update_rate((cfg.bitrate_kbps * 35) / 100, cfg.fps, static_refinement);
                    }
                }
            }
            return Ok(());
        }
        self.encoder = None;
        let created = match cfg.codec {
            NativeCodec::Hevc => ActiveMacEncoder::Single(VtEncoder::new(
                dims.0,
                dims.1,
                true,
                cfg.bitrate_kbps,
                cfg.fps,
            )?),
            NativeCodec::H264 => ActiveMacEncoder::Single(VtEncoder::new(
                dims.0,
                dims.1,
                false,
                cfg.bitrate_kbps,
                cfg.fps,
            )?),
            NativeCodec::H264Yuv444 => ActiveMacEncoder::DualYuv444 {
                main: VtEncoder::new(
                    dims.0,
                    dims.1,
                    false,
                    (cfg.bitrate_kbps * 65) / 100,
                    cfg.fps,
                )?,
                aux: VtEncoder::new(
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

impl PlatformBackend for MacosBackend {
    fn name(&self) -> &'static str {
        "macos-sck-videotoolbox"
    }

    fn supported_codecs(&self) -> &'static [&'static str] {
        &["hevc", "h264", "h264_yuv444"]
    }

    fn capture_and_encode_direct(
        &mut self,
        cfg: &StreamConfig,
        force_keyframe: bool,
    ) -> Result<DirectCaptureOutcome, String> {
        // Dual YUV 4:4:4 需要 BGRA 拆分双路，走 BGRA 路径；HEVC / H.264 走 ScreenCaptureKit GPU NV12 零拷贝直通
        if cfg.codec == NativeCodec::H264Yuv444 || self.sck_failed {
            return Ok(DirectCaptureOutcome::FallbackBgra);
        }
        let did = cfg.display_id as u32;
        let SckTargetLayout {
            dst_w,
            dst_h,
            clamped_crop,
            logical_crop,
        } = Self::compute_target_dims(did, cfg.width as usize, cfg.height as usize, cfg.crop_rect);
        let key = (did, dst_w, dst_h, cfg.fps, clamped_crop);
        let (has_crop, cx, cy, cw, ch) = match logical_crop {
            Some((x, y, w, h)) => (1i32, x, y, w, h),
            None => (0i32, 0.0, 0.0, 0.0, 0.0),
        };
        if self.sck_handle.is_null() || self.sck_key != Some(key) {
            let same_display = !self.sck_handle.is_null() && self.sck_key.map(|k| k.0) == Some(did);
            let updated_in_place = same_display
                && unsafe {
                    enso_sck_update_config(
                        self.sck_handle,
                        dst_w as i32,
                        dst_h as i32,
                        cfg.fps as i32,
                        has_crop,
                        cx,
                        cy,
                        cw,
                        ch,
                    ) != 0
                };
            if updated_in_place {
                if !self.last_sck_pb.is_null() {
                    unsafe {
                        CVPixelBufferRelease(self.last_sck_pb);
                    }
                    self.last_sck_pb = ptr::null_mut();
                }
                self.sck_key = Some(key);
                self.sck_refinement.reset();
            } else {
                self.stop_sck();
                let handle = unsafe {
                    enso_sck_start_ex(
                        did,
                        dst_w as i32,
                        dst_h as i32,
                        cfg.fps as i32,
                        1,
                        has_crop,
                        cx,
                        cy,
                        cw,
                        ch,
                    )
                };
                if handle.is_null() {
                    self.sck_failed = true;
                    return Ok(DirectCaptureOutcome::FallbackBgra);
                }
                self.sck_handle = handle;
                self.sck_key = Some(key);
            }
        }

        let wait_ms = if self.last_sck_pb.is_null() { 50 } else { 2 };
        let fresh_pb = unsafe { enso_sck_take_latest(self.sck_handle, wait_ms) };
        let now = Instant::now();
        let mut is_static_refine = false;
        let use_pb = if !fresh_pb.is_null() {
            unsafe {
                if !self.last_sck_pb.is_null() {
                    CVPixelBufferRelease(self.last_sck_pb);
                }
                self.last_sck_pb = CVPixelBufferRetain(fresh_pb);
            }
            self.sck_refinement.on_motion(now);
            fresh_pb
        } else if force_keyframe && !self.last_sck_pb.is_null() {
            self.last_sck_pb
        } else if !self.last_sck_pb.is_null() && self.sck_refinement.should_refine(now) {
            is_static_refine = true;
            self.last_sck_pb
        } else {
            return Ok(DirectCaptureOutcome::NoChange);
        };

        let pb_w = unsafe { CVPixelBufferGetWidth(use_pb) };
        let pb_h = unsafe { CVPixelBufferGetHeight(use_pb) };
        let (enc_w, enc_h) = if pb_w >= 2 && pb_h >= 2 {
            (pb_w & !1, pb_h & !1)
        } else {
            (dst_w, dst_h)
        };

        let encode_res = (|| -> Result<Option<DirectEncodedFrame>, String> {
            self.ensure_encoder(enc_w, enc_h, cfg, is_static_refine)?;
            match self.encoder.as_mut() {
                Some(ActiveMacEncoder::Single(vt)) => {
                    let res = unsafe { vt.encode_pixel_buffer(use_pb, force_keyframe) }?;
                    Ok(res.map(|u| {
                        let wire = if vt.is_hevc {
                            WireCodec::HevcAnnexB
                        } else {
                            WireCodec::H264AnnexB
                        };
                        DirectEncodedFrame {
                            width: enc_w,
                            height: enc_h,
                            wire_codec: wire,
                            payload: u.annex_b,
                            keyframe: u.keyframe,
                        }
                    }))
                }
                _ => Ok(None),
            }
        })();

        if !fresh_pb.is_null() {
            unsafe {
                CVPixelBufferRelease(fresh_pb);
            }
        }
        let encoded = encode_res?;
        if is_static_refine {
            self.sck_refinement.on_refined(now);
        }

        Ok(match encoded {
            Some(frame) => DirectCaptureOutcome::Encoded(frame),
            None => DirectCaptureOutcome::NoChange,
        })
    }

    fn capture_bgra(
        &mut self,
        display_id: u64,
        _display_bounds: Option<[i32; 4]>,
        max_width: usize,
        max_height: usize,
        crop_rect: Option<CropRect>,
    ) -> Result<Option<CapturedBgra>, String> {
        let did = if display_id == 0 {
            unsafe { CGMainDisplayID() }
        } else {
            display_id as u32
        };
        let img = unsafe { CGDisplayCreateImage(did) };
        if img.is_null() {
            return Ok(None);
        }
        let full_w = unsafe { CGImageGetWidth(img) };
        let full_h = unsafe { CGImageGetHeight(img) };
        if full_w < 2 || full_h < 2 {
            unsafe { CGImageRelease(img) };
            return Ok(None);
        }

        let clamped_crop = crop_rect.and_then(|c| c.clamp_to_bounds(full_w, full_h));
        let (draw_img, src_w, src_h) = if let Some(c) = clamped_crop {
            let sub = unsafe {
                CGImageCreateWithImageInRect(
                    img,
                    CGRect {
                        x: c.x as f64,
                        y: c.y as f64,
                        width: c.width as f64,
                        height: c.height as f64,
                    },
                )
            };
            unsafe { CGImageRelease(img) };
            if sub.is_null() {
                return Ok(None);
            }
            (sub, c.width as usize, c.height as usize)
        } else {
            (img, full_w, full_h)
        };

        let (dst_w, dst_h) = fit_even_dims(src_w, src_h, max_width, max_height);
        let mut bgra = vec![0u8; dst_w * dst_h * 4];
        let cursor_in_display =
            current_cursor_in_display(did, (full_w, full_h), clamped_crop, (dst_w, dst_h));
        let mut drew_native_cursor = false;
        unsafe {
            let cs = CGColorSpaceCreateDeviceRGB();
            let ctx = CGBitmapContextCreate(
                bgra.as_mut_ptr() as *mut c_void,
                dst_w,
                dst_h,
                8,
                dst_w * 4,
                cs,
                K_CG_IMAGE_ALPHA_PREMULTIPLIED_FIRST | K_CG_BITMAP_BYTE_ORDER_32_LITTLE,
            );
            if !ctx.is_null() {
                CGContextDrawImage(
                    ctx,
                    CGRect {
                        x: 0.0,
                        y: 0.0,
                        width: dst_w as f64,
                        height: dst_h as f64,
                    },
                    draw_img,
                );
                if let Some(pos) = cursor_in_display {
                    drew_native_cursor = draw_system_cursor_into_ctx(ctx, dst_h, pos);
                }
                CGContextRelease(ctx);
            }
            CGColorSpaceRelease(cs);
            CGImageRelease(draw_img);
        }
        if let Some(pos) = cursor_in_display {
            if !drew_native_cursor {
                draw_fallback_arrow_bgra(
                    &mut bgra,
                    dst_w,
                    dst_h,
                    pos.px.round() as i32,
                    pos.py_top.round() as i32,
                    pos.scale_x,
                );
            }
        }
        Ok(Some(CapturedBgra {
            width: dst_w,
            height: dst_h,
            bgra: Arc::new(bgra),
        }))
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
        self.stop_sck();
        self.sck_failed = false;
        self.encoder = None;
        self.encoder_codec = None;
        self.encoder_dims = (0, 0);
    }

    fn reset_capture(&mut self) {
        self.stop_sck();
        self.sck_failed = false;
    }
}

impl MacosBackend {
    fn encode_frame_inner(
        &mut self,
        frame: &CapturedBgra,
        cfg: &StreamConfig,
        force_keyframe: bool,
        static_refinement: bool,
    ) -> Result<Option<(WireCodec, Vec<u8>, bool)>, String> {
        self.ensure_encoder(frame.width, frame.height, cfg, static_refinement)?;
        let enc = self.encoder.as_mut().ok_or("encoder not initialized")?;
        match enc {
            ActiveMacEncoder::Single(vt) => {
                bgra_to_nv12_into(&frame.bgra, frame.width, frame.height, &mut self.nv12_buf);
                let Some(unit) = vt.encode_nv12(&self.nv12_buf, force_keyframe)? else {
                    return Ok(None);
                };
                let wire_codec = if vt.is_hevc {
                    WireCodec::HevcAnnexB
                } else {
                    WireCodec::H264AnnexB
                };
                Ok(Some((wire_codec, unit.annex_b, unit.keyframe)))
            }
            ActiveMacEncoder::DualYuv444 { main, aux } => {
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
                let packed = encode_dual_yuv444_payload(&m.annex_b, &a.annex_b);
                Ok(Some((
                    WireCodec::H264Yuv444Dual,
                    packed,
                    m.keyframe && a.keyframe,
                )))
            }
        }
    }
}

#[derive(Clone, Copy)]
struct CursorInDisplay {
    px: f64,
    py_top: f64,
    scale_x: f64,
    scale_y: f64,
}

fn map_display_cursor_to_output(
    loc: CGPoint,
    bounds: CGRect,
    full_pixel_dims: (usize, usize),
    crop: Option<CropRect>,
    dst_dims: (usize, usize),
) -> Option<CursorInDisplay> {
    if bounds.width <= 0.0 || bounds.height <= 0.0 {
        return None;
    }
    if loc.x < bounds.x
        || loc.x >= bounds.x + bounds.width
        || loc.y < bounds.y
        || loc.y >= bounds.y + bounds.height
    {
        return None;
    }
    let backing_x = full_pixel_dims.0 as f64 / bounds.width;
    let backing_y = full_pixel_dims.1 as f64 / bounds.height;
    let cursor_px_x = (loc.x - bounds.x) * backing_x;
    let cursor_px_y = (loc.y - bounds.y) * backing_y;

    let (crop_x, crop_y, crop_w, crop_h) = match crop {
        Some(c) => (
            c.x as f64,
            c.y as f64,
            c.width.max(1) as f64,
            c.height.max(1) as f64,
        ),
        None => (
            0.0,
            0.0,
            full_pixel_dims.0.max(1) as f64,
            full_pixel_dims.1.max(1) as f64,
        ),
    };
    let out_scale_x = dst_dims.0 as f64 / crop_w;
    let out_scale_y = dst_dims.1 as f64 / crop_h;
    Some(CursorInDisplay {
        px: (cursor_px_x - crop_x) * out_scale_x,
        py_top: (cursor_px_y - crop_y) * out_scale_y,
        scale_x: backing_x * out_scale_x,
        scale_y: backing_y * out_scale_y,
    })
}

fn current_cursor_in_display(
    did: u32,
    full_pixel_dims: (usize, usize),
    crop: Option<CropRect>,
    dst_dims: (usize, usize),
) -> Option<CursorInDisplay> {
    unsafe {
        let bounds = CGDisplayBounds(did);
        let ev = CGEventCreate(ptr::null());
        if ev.is_null() {
            return None;
        }
        let loc = CGEventGetLocation(ev);
        CFRelease(ev);
        map_display_cursor_to_output(loc, bounds, full_pixel_dims, crop, dst_dims)
    }
}

unsafe fn draw_system_cursor_into_ctx(
    ctx: CGContextRef,
    dst_h: usize,
    pos: CursorInDisplay,
) -> bool {
    type MsgSendPtr = unsafe extern "C" fn(*const c_void, *const c_void) -> *const c_void;
    type MsgSendPoint = unsafe extern "C" fn(*const c_void, *const c_void) -> CGPoint;
    type MsgSendSize = unsafe extern "C" fn(*const c_void, *const c_void) -> CGSize;
    type MsgSendCgImage = unsafe extern "C" fn(
        *const c_void,
        *const c_void,
        *mut CGRect,
        *const c_void,
        *const c_void,
    ) -> CGImageRef;

    let pool = objc_autoreleasePoolPush();
    let drew = (|| -> bool {
        let cls = objc_getClass(c"NSCursor".as_ptr());
        if cls.is_null() {
            return false;
        }
        let send_ptr: MsgSendPtr = std::mem::transmute(objc_msgSend as *const ());
        let send_point: MsgSendPoint = std::mem::transmute(objc_msgSend as *const ());
        let send_size: MsgSendSize = std::mem::transmute(objc_msgSend as *const ());
        let send_cg: MsgSendCgImage = std::mem::transmute(objc_msgSend as *const ());

        let cur = send_ptr(cls, sel_registerName(c"currentSystemCursor".as_ptr()));
        if cur.is_null() {
            return false;
        }
        let image = send_ptr(cur, sel_registerName(c"image".as_ptr()));
        if image.is_null() {
            return false;
        }
        let size = send_size(image, sel_registerName(c"size".as_ptr()));
        if size.width <= 0.0 || size.height <= 0.0 || size.width > 512.0 || size.height > 512.0 {
            return false;
        }
        let hotspot = send_point(cur, sel_registerName(c"hotSpot".as_ptr()));
        let cg_img = send_cg(
            image,
            sel_registerName(c"CGImageForProposedRect:context:hints:".as_ptr()),
            ptr::null_mut(),
            ptr::null(),
            ptr::null(),
        );
        if cg_img.is_null() {
            return false;
        }
        let draw_w = size.width * pos.scale_x;
        let draw_h = size.height * pos.scale_y;
        let hot_x = hotspot.x * pos.scale_x;
        let hot_y = hotspot.y * pos.scale_y;
        let rect = CGRect {
            x: pos.px - hot_x,
            y: dst_h as f64 - (pos.py_top - hot_y + draw_h),
            width: draw_w,
            height: draw_h,
        };
        CGContextDrawImage(ctx, rect, cg_img);
        true
    })();
    objc_autoreleasePoolPop(pool);
    drew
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
    fn videotoolbox_encodes_real_h264_hevc_and_dual_yuv444_annex_b() {
        let frame = synthetic_bgra(320, 180);
        let mut backend = MacosBackend::new();

        for (codec, expected_wire) in [
            (NativeCodec::H264, WireCodec::H264AnnexB),
            (NativeCodec::Hevc, WireCodec::HevcAnnexB),
            (NativeCodec::H264Yuv444, WireCodec::H264Yuv444Dual),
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
                crop_rect: None,
            };
            let (wire, bytes, keyframe) = backend
                .encode_frame(&frame, &cfg, true)
                .expect("VideoToolbox encode failed")
                .expect("expected encoded output");
            assert_eq!(wire, expected_wire);
            assert!(
                keyframe,
                "first forced frame should be keyframe for {codec:?}"
            );
            if codec == NativeCodec::H264Yuv444 {
                let main_len = u32::from_le_bytes(bytes[0..4].try_into().unwrap()) as usize;
                assert!(main_len > 16 && 4 + main_len < bytes.len());
                assert_eq!(&bytes[4..8], &[0, 0, 0, 1]);
                assert_eq!(&bytes[4 + main_len..8 + main_len], &[0, 0, 0, 1]);
            } else {
                assert!(bytes.len() > 16);
                assert_eq!(&bytes[0..4], &[0, 0, 0, 1]);
            }
            // Verify steady P-frame + static refinement QP boost + normal restore
            let (_, refine_bytes, _) = backend
                .encode_static_refinement(&frame, &cfg)
                .expect("VideoToolbox static refinement failed")
                .expect("expected static refinement output");
            assert!(refine_bytes.len() > 8);
            let (_, next_bytes, _) = backend
                .encode_frame(&frame, &cfg, false)
                .expect("VideoToolbox post-refinement encode failed")
                .expect("expected post-refinement output");
            assert!(next_bytes.len() > 8);
        }
    }

    #[test]
    fn macos_cursor_composite_writes_visible_pixels() {
        let w = 128usize;
        let h = 128usize;
        let mut bgra = vec![0u8; w * h * 4];
        let pos = CursorInDisplay {
            px: 40.0,
            py_top: 40.0,
            scale_x: 1.0,
            scale_y: 1.0,
        };
        let drew_native = unsafe {
            let cs = CGColorSpaceCreateDeviceRGB();
            let ctx = CGBitmapContextCreate(
                bgra.as_mut_ptr() as *mut c_void,
                w,
                h,
                8,
                w * 4,
                cs,
                K_CG_IMAGE_ALPHA_PREMULTIPLIED_FIRST | K_CG_BITMAP_BYTE_ORDER_32_LITTLE,
            );
            let ok = !ctx.is_null() && draw_system_cursor_into_ctx(ctx, h, pos);
            if !ctx.is_null() {
                CGContextRelease(ctx);
            }
            CGColorSpaceRelease(cs);
            ok
        };
        if !drew_native {
            draw_fallback_arrow_bgra(&mut bgra, w, h, 40, 40, 1.0);
        }
        assert!(
            bgra.iter().any(|&b| b != 0),
            "expected cursor composite (native={drew_native}) to draw visible pixels"
        );
    }
}
