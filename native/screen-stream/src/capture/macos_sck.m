#import <Foundation/Foundation.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <CoreMedia/CoreMedia.h>
#import <CoreVideo/CoreVideo.h>
#import <CoreGraphics/CoreGraphics.h>
#import <stdint.h>

@interface EnsoSckCapture : NSObject <SCStreamOutput, SCStreamDelegate> {
    NSCondition *_cond;
    CVPixelBufferRef _latest;
    BOOL _stopped;
}
@property (nonatomic, strong) SCStream *stream;
@property (nonatomic, strong) dispatch_queue_t queue;
@property (nonatomic) uint32_t displayId;
@property (nonatomic) int width;
@property (nonatomic) int height;
@property (nonatomic) int fps;
@property (nonatomic) int nv12Mode;
@end

@implementation EnsoSckCapture

- (instancetype)init {
    self = [super init];
    if (self) {
        _cond = [[NSCondition alloc] init];
        _latest = NULL;
        _stopped = NO;
    }
    return self;
}

- (void)dealloc {
    [_cond lock];
    if (_latest) {
        CVPixelBufferRelease(_latest);
        _latest = NULL;
    }
    [_cond unlock];
}

- (void)stream:(SCStream *)stream
    didOutputSampleBuffer:(CMSampleBufferRef)sampleBuffer
    ofType:(SCStreamOutputType)type {
    (void)stream;
    if (type != SCStreamOutputTypeScreen || !sampleBuffer) {
        return;
    }
    if (!CMSampleBufferIsValid(sampleBuffer)) {
        return;
    }
    CVImageBufferRef imageBuf = CMSampleBufferGetImageBuffer(sampleBuffer);
    if (!imageBuf) {
        return;
    }
    CVPixelBufferRetain(imageBuf);
    [_cond lock];
    if (_stopped) {
        [_cond unlock];
        CVPixelBufferRelease(imageBuf);
        return;
    }
    if (_latest) {
        CVPixelBufferRelease(_latest);
    }
    _latest = imageBuf;
    [_cond signal];
    [_cond unlock];
}

- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error {
    (void)stream;
    (void)error;
    [_cond lock];
    _stopped = YES;
    [_cond broadcast];
    [_cond unlock];
}

- (CVPixelBufferRef)takeLatestWithWaitMs:(int)waitMs {
    [_cond lock];
    if (!_latest && !_stopped && waitMs > 0) {
        NSDate *until = [NSDate dateWithTimeIntervalSinceNow:((double)waitMs / 1000.0)];
        [_cond waitUntilDate:until];
    }
    CVPixelBufferRef pb = _latest;
    _latest = NULL;
    [_cond unlock];
    return pb;
}

- (void)discardLatest {
    [_cond lock];
    if (_latest) {
        CVPixelBufferRelease(_latest);
        _latest = NULL;
    }
    [_cond unlock];
}

- (void)stopStream {
    [_cond lock];
    _stopped = YES;
    if (_latest) {
        CVPixelBufferRelease(_latest);
        _latest = NULL;
    }
    [_cond broadcast];
    [_cond unlock];

    SCStream *s = self.stream;
    self.stream = nil;
    if (s) {
        dispatch_semaphore_t sem = dispatch_semaphore_create(0);
        [s stopCaptureWithCompletionHandler:^(NSError *err) {
            (void)err;
            dispatch_semaphore_signal(sem);
        }];
        dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, 1500 * NSEC_PER_MSEC));
    }
}

@end

static SCStreamConfiguration *enso_build_video_config(
    int width,
    int height,
    int fps,
    int nv12_mode,
    int has_crop,
    double crop_x,
    double crop_y,
    double crop_w,
    double crop_h
) API_AVAILABLE(macos(12.3)) {
    SCStreamConfiguration *cfg = [[SCStreamConfiguration alloc] init];
    int w = (width & ~1);
    int h = (height & ~1);
    if (w < 2) w = 2;
    if (h < 2) h = 2;
    cfg.width = (size_t)w;
    cfg.height = (size_t)h;
    cfg.pixelFormat = nv12_mode
        ? kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        : kCVPixelFormatType_32BGRA;
    cfg.colorSpaceName = kCGColorSpaceSRGB;
    if (nv12_mode) {
        // 显式指定 BT.709 矩阵，防止 CoreGraphics 回退 BT.601 造成小字边缘发虚/偏色
        cfg.colorMatrix = kCGDisplayStreamYCbCrMatrix_ITU_R_709_2;
    }
#if defined(__MAC_14_0) && __MAC_OS_X_VERSION_MAX_ALLOWED >= __MAC_14_0
    // 仅用 respondsToSelector 运行时检测，避免 @available 生成 ___isPlatformVersionAtLeast（Rust release -nodefaultlibs 缺该 runtime 符号）
    if ([cfg respondsToSelector:@selector(setCaptureResolution:)]) {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wunguarded-availability-new"
        cfg.captureResolution = SCCaptureResolutionBest;
#pragma clang diagnostic pop
    }
#endif
    cfg.showsCursor = YES;
    int clampedFps = fps < 1 ? 1 : (fps > 144 ? 144 : fps);
    cfg.minimumFrameInterval = CMTimeMake(1, clampedFps);
    cfg.queueDepth = 3;
    if (has_crop && crop_w >= 1.0 && crop_h >= 1.0) {
        cfg.sourceRect = CGRectMake(crop_x, crop_y, crop_w, crop_h);
    } else {
        cfg.sourceRect = CGRectZero;
    }
    return cfg;
}

void *enso_sck_start_ex(
    uint32_t display_id,
    int width,
    int height,
    int fps,
    int nv12_mode,
    int has_crop,
    double crop_x,
    double crop_y,
    double crop_w,
    double crop_h
) {
    @autoreleasepool {
        if (@available(macOS 12.3, *)) {
            uint32_t wanted = display_id == 0 ? CGMainDisplayID() : display_id;
            dispatch_semaphore_t sem = dispatch_semaphore_create(0);
            __block SCDisplay *target = nil;
            [SCShareableContent getShareableContentWithCompletionHandler:^(SCShareableContent *content, NSError *err) {
                if (!err && content.displays.count > 0) {
                    for (SCDisplay *d in content.displays) {
                        if (d.displayID == wanted) {
                            target = d;
                            break;
                        }
                    }
                    if (!target) {
                        target = content.displays[0];
                    }
                }
                dispatch_semaphore_signal(sem);
            }];
            if (dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, 2000 * NSEC_PER_MSEC)) != 0 || !target) {
                return NULL;
            }

            SCContentFilter *filter = [[SCContentFilter alloc] initWithDisplay:target excludingWindows:@[]];
            SCStreamConfiguration *cfg = enso_build_video_config(
                width, height, fps, nv12_mode, has_crop, crop_x, crop_y, crop_w, crop_h
            );

            EnsoSckCapture *cap = [[EnsoSckCapture alloc] init];
            cap.displayId = wanted;
            cap.width = (int)cfg.width;
            cap.height = (int)cfg.height;
            cap.fps = fps < 1 ? 1 : (fps > 144 ? 144 : fps);
            cap.nv12Mode = nv12_mode;
            cap.queue = dispatch_queue_create("com.ensocode.screen-stream.sck", DISPATCH_QUEUE_SERIAL);

            SCStream *stream = [[SCStream alloc] initWithFilter:filter configuration:cfg delegate:cap];
            NSError *addErr = nil;
            [stream addStreamOutput:cap type:SCStreamOutputTypeScreen sampleHandlerQueue:cap.queue error:&addErr];
            if (addErr) {
                return NULL;
            }
            cap.stream = stream;

            __block BOOL startedOk = NO;
            [stream startCaptureWithCompletionHandler:^(NSError *err) {
                startedOk = (err == nil);
                dispatch_semaphore_signal(sem);
            }];
            if (dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, 2000 * NSEC_PER_MSEC)) != 0 || !startedOk) {
                [cap stopStream];
                return NULL;
            }
            return (__bridge_retained void *)cap;
        }
        return NULL;
    }
}

void *enso_sck_start(uint32_t display_id, int width, int height, int fps, int nv12_mode) {
    return enso_sck_start_ex(display_id, width, height, fps, nv12_mode, 0, 0.0, 0.0, 0.0, 0.0);
}

int enso_sck_update_config(
    void *handle,
    int width,
    int height,
    int fps,
    int has_crop,
    double crop_x,
    double crop_y,
    double crop_w,
    double crop_h
) {
    if (!handle) return 0;
    @autoreleasepool {
        if (@available(macOS 12.3, *)) {
            EnsoSckCapture *cap = (__bridge EnsoSckCapture *)handle;
            SCStream *stream = cap.stream;
            if (!stream) return 0;
            SCStreamConfiguration *cfg = enso_build_video_config(
                width, height, fps, cap.nv12Mode, has_crop, crop_x, crop_y, crop_w, crop_h
            );
            dispatch_semaphore_t sem = dispatch_semaphore_create(0);
            __block BOOL ok = NO;
            [stream updateConfiguration:cfg completionHandler:^(NSError *err) {
                ok = (err == nil);
                dispatch_semaphore_signal(sem);
            }];
            if (dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, 1500 * NSEC_PER_MSEC)) != 0 || !ok) {
                return 0;
            }
            [cap discardLatest];
            cap.width = (int)cfg.width;
            cap.height = (int)cfg.height;
            cap.fps = fps < 1 ? 1 : (fps > 144 ? 144 : fps);
            return 1;
        }
        return 0;
    }
}

CVPixelBufferRef enso_sck_take_latest(void *handle, int wait_ms) {
    if (!handle) return NULL;
    @autoreleasepool {
        EnsoSckCapture *cap = (__bridge EnsoSckCapture *)handle;
        return [cap takeLatestWithWaitMs:wait_ms];
    }
}

void enso_sck_stop(void *handle) {
    if (!handle) return;
    @autoreleasepool {
        EnsoSckCapture *cap = (__bridge_transfer EnsoSckCapture *)handle;
        [cap stopStream];
    }
}
