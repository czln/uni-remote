// Viewer: low-latency hardware H.264 viewer for the local URHeader benchmark pipe.
// CLI:  Encoder ... | Viewer [--size WxH] [--drawables 2|3]
//   --size WxH      optional: requires the stream to use exactly these dimensions
//   --drawables N   CAMetalLayer maximumDrawableCount (default 2, for the lowest latency)
// stdout: CSV "index,displayUS,capturedUS,submitUS,encodedUS,receivedUS,decodedUS,presentedUS"
//         with one row for each presented frame (all times are CLOCK_UPTIME_RAW microseconds).
// stderr: RESULT JSON with the skip, drop and error counts.
// Exit codes: 0 ok, 1 stream/setup error, 2 no frame presented, 64 usage, 130 cancelled.
// The app quits on stdin EOF, Esc (when the window is focused) or when the window closes.
// Build: xcrun clang -fobjc-arc -mmacosx-version-min=14.0 -arch arm64 -Werror Viewer.m -o Viewer
//        -framework AppKit -framework Metal -framework QuartzCore -framework CoreVideo
//        -framework CoreMedia -framework VideoToolbox
#import "Probe.h"
#import <AppKit/AppKit.h>
#import <Metal/Metal.h>
#import <QuartzCore/QuartzCore.h>
#import <CoreVideo/CoreVideo.h>
#import <os/lock.h>
#import <stdatomic.h>
#include <errno.h>
#include <signal.h>
#include <unistd.h>

#if __BYTE_ORDER__ != __ORDER_LITTLE_ENDIAN__
#error "URHeader stream is little endian"
#endif

#define MAX_DECODE_INFLIGHT 2
#define MAX_GPU_INFLIGHT 2

typedef struct { URHeader h; uint64_t receivedUS, decodedUS; } URTiming;

@interface URFrame : NSObject { @public CVPixelBufferRef buf; URTiming t; }
@end
@implementation URFrame
- (void)dealloc { if (buf) CVPixelBufferRelease(buf); }
@end

static id<MTLDevice> gDevice; static id<MTLCommandQueue> gQueue; static id<MTLRenderPipelineState> gPipe;
static CAMetalLayer *gLayer; static CVMetalTextureCacheRef gCache; static dispatch_queue_t gRenderQ;
static NSWindow *gWindow; static id gObserver, gMonitor;
static os_unfair_lock gLock = OS_UNFAIR_LOCK_INIT; static URFrame *gLatest; static uint32_t gLastPublished;
static VTDecompressionSessionRef gSession; static uint32_t gW, gH, gExpW, gExpH; static int gHardware = -1;
static uint64_t gFirstCaptureUS, gLastCaptureUS;
static atomic_bool gScheduled; static atomic_flag gDone = ATOMIC_FLAG_INIT;
static _Atomic int gDecIn, gGpuIn, gPresentPending;
static _Atomic uint32_t gReceived, gDecoded, gPresented, gStale, gNotShown, gDecDrop, gDecErr, gWaitKey,
    gThrottled, gDrawTimeout, gRenderErr, gGaps, gInvalidPresentationTime;

static NSString *const kShader = @"#include <metal_stdlib>\n"
"using namespace metal;\n"
"struct V { float4 p [[position]]; float2 t; };\n"
"vertex V vs(uint i [[vertex_id]]) {\n"
"  float2 uv = float2(float((i << 1) & 2), float(i & 2));\n"
"  V o; o.p = float4(uv * float2(2.0, -2.0) + float2(-1.0, 1.0), 0.0, 1.0); o.t = uv; return o; }\n"
"fragment half4 fs(V in [[stage_in]], texture2d<float> y [[texture(0)]], texture2d<float> c [[texture(1)]]) {\n"
"  constexpr sampler s(filter::linear, address::clamp_to_edge);\n"
"  float l = (y.sample(s, in.t).r - 16.0 / 255.0) * (255.0 / 219.0);\n"
"  float2 uv = (c.sample(s, in.t).rg - 128.0 / 255.0) * (255.0 / 224.0);\n"
"  float3 rgb = float3(l + 1.5748 * uv.y, l - 0.1873 * uv.x - 0.4681 * uv.y, l + 1.8556 * uv.x);\n"
"  return half4(half3(saturate(rgb)), 1.0h); }\n";

// Closing while the reader is draining must not turn an error into a success
// or interrupt the final counters. An early close is a cancelled measurement.
static void cancelViewer(void) {
    if (!atomic_flag_test_and_set(&gDone)) _exit(130);
}
static void finish(int code) __attribute__((noreturn));
static void fatal(const char *msg) __attribute__((noreturn));
static void fatal(const char *msg) { fprintf(stderr, "Viewer error: %s\n", msg); finish(1); }

static void finish(int code) {
    if (atomic_flag_test_and_set(&gDone)) _exit(130);
    if (gSession) VTDecompressionSessionWaitForAsynchronousFrames(gSession);
    const uint64_t until = usNow() + 1500000;
    while (usNow() < until) {
        os_unfair_lock_lock(&gLock); BOOL pending = gLatest != nil; os_unfair_lock_unlock(&gLock);
        if (!pending && !atomic_load(&gGpuIn) && !atomic_load(&gPresentPending)) {
            dispatch_sync(gRenderQ, ^{});
            if (!atomic_load(&gGpuIn) && !atomic_load(&gPresentPending)) break;
        }
        usleep(2000);
    }
    if (code < 0) code = !atomic_load(&gReceived) ? 1 : (!atomic_load(&gPresented) ? 2 : 0);
    fflush(stdout);
    fprintf(stderr, "RESULT {\"sourceStartUS\":%llu,\"sourceEndUS\":%llu,\"width\":%u,\"height\":%u,\"received\":%u,\"decoded\":%u,\"presented\":%u,"
        "\"staleSkipped\":%u,\"notDisplayed\":%u,\"decodeDropped\":%u,\"decodeErrors\":%u,\"waitKeyframe\":%u,"
        "\"throttled\":%u,\"drawableTimeouts\":%u,\"renderErrors\":%u,\"sourceGaps\":%u,\"invalidPresentationTime\":%u,"
        "\"hardwareDecoder\":%d,\"exit\":%d}\n", (unsigned long long)gFirstCaptureUS, (unsigned long long)gLastCaptureUS, gW, gH, atomic_load(&gReceived), atomic_load(&gDecoded),
        atomic_load(&gPresented), atomic_load(&gStale), atomic_load(&gNotShown), atomic_load(&gDecDrop),
        atomic_load(&gDecErr), atomic_load(&gWaitKey), atomic_load(&gThrottled), atomic_load(&gDrawTimeout),
        atomic_load(&gRenderErr), atomic_load(&gGaps), atomic_load(&gInvalidPresentationTime), gHardware, code);
    fflush(stderr);
    _exit(code);
}

static void render(void);
static void schedule(void) {
    if (!atomic_exchange(&gScheduled, true)) dispatch_async(gRenderQ, ^{ render(); });
}

static void render(void) {
    atomic_store(&gScheduled, false);
    if (atomic_load(&gGpuIn) >= MAX_GPU_INFLIGHT) return;  // the completion handler reschedules
    os_unfair_lock_lock(&gLock); BOOL have = gLatest != nil; os_unfair_lock_unlock(&gLock);
    if (!have) return;
    @autoreleasepool {
        id<CAMetalDrawable> d = [gLayer nextDrawable];  // may block; newer frames replace gLatest meanwhile
        if (!d) { gDrawTimeout++; return; }
        os_unfair_lock_lock(&gLock); URFrame *f = gLatest; gLatest = nil; os_unfair_lock_unlock(&gLock);
        if (!f) return;
        CVPixelBufferRef pb = f->buf; CVMetalTextureRef ty = NULL, tc = NULL;
        if (CVMetalTextureCacheCreateTextureFromImage(kCFAllocatorDefault, gCache, pb, NULL, MTLPixelFormatR8Unorm,
                CVPixelBufferGetWidthOfPlane(pb, 0), CVPixelBufferGetHeightOfPlane(pb, 0), 0, &ty) || !ty ||
            CVMetalTextureCacheCreateTextureFromImage(kCFAllocatorDefault, gCache, pb, NULL, MTLPixelFormatRG8Unorm,
                CVPixelBufferGetWidthOfPlane(pb, 1), CVPixelBufferGetHeightOfPlane(pb, 1), 1, &tc) || !tc) {
            if (ty) CFRelease(ty);
            if (tc) CFRelease(tc);
            gRenderErr++; return;
        }
        atomic_fetch_add(&gGpuIn, 1); atomic_fetch_add(&gPresentPending, 1);
        id<MTLCommandBuffer> cb = [gQueue commandBuffer];
        MTLRenderPassDescriptor *rp = [MTLRenderPassDescriptor renderPassDescriptor];
        rp.colorAttachments[0].texture = d.texture;
        rp.colorAttachments[0].loadAction = MTLLoadActionDontCare;
        rp.colorAttachments[0].storeAction = MTLStoreActionStore;
        id<MTLRenderCommandEncoder> enc = [cb renderCommandEncoderWithDescriptor:rp];
        [enc setRenderPipelineState:gPipe];
        [enc setFragmentTexture:CVMetalTextureGetTexture(ty) atIndex:0];
        [enc setFragmentTexture:CVMetalTextureGetTexture(tc) atIndex:1];
        [enc drawPrimitives:MTLPrimitiveTypeTriangle vertexStart:0 vertexCount:3];
        [enc endEncoding];
        const URTiming t = f->t;
        [d addPresentedHandler:^(id<MTLDrawable> dr) {
            const CFTimeInterval pt = dr.presentedTime;  // mach_absolute_time base == CLOCK_UPTIME_RAW
            if (pt > 0) {
                uint64_t p = (uint64_t)(pt * 1e6 + 0.5);
                const uint64_t now = usNow();
                if (p > now + 1000 || p < t.decodedUS || p + 1000000 < now) { gInvalidPresentationTime++; atomic_fetch_sub(&gPresentPending, 1); return; }
                gPresented++;
                printf("%u,%llu,%llu,%llu,%llu,%llu,%llu,%llu\n", t.h.index,
                       (unsigned long long)t.h.displayUS, (unsigned long long)t.h.capturedUS,
                       (unsigned long long)t.h.submitUS, (unsigned long long)t.h.encodedUS,
                       (unsigned long long)t.receivedUS, (unsigned long long)t.decodedUS, (unsigned long long)p);
            } else gNotShown++;
            atomic_fetch_sub(&gPresentPending, 1);
        }];
        [cb presentDrawable:d];
        CVPixelBufferRetain(pb);
        [cb addCompletedHandler:^(id<MTLCommandBuffer> c) {
            CFRelease(ty); CFRelease(tc); CVPixelBufferRelease(pb);
            atomic_fetch_sub(&gGpuIn, 1);
            schedule();
        }];
        [cb commit];
    }
}

static void publish(URFrame *f) {
    URFrame *old = nil; BOOL stale = NO;
    os_unfair_lock_lock(&gLock);
    if (f->t.h.index <= gLastPublished) stale = YES;
    else { old = gLatest; gLatest = f; gLastPublished = f->t.h.index; }
    os_unfair_lock_unlock(&gLock);
    if (stale || old) gStale++;
    if (!stale) schedule();
}

static void onDecoded(URHeader h, uint64_t received, OSStatus st, VTDecodeInfoFlags fl, CVImageBufferRef img) {
    const uint64_t decoded = usNow();
    if (st || !img || (fl & kVTDecodeInfo_FrameDropped)) { gDecDrop++; if (st) gDecErr++; }
    else if (CVPixelBufferGetWidth(img) != gW || CVPixelBufferGetHeight(img) != gH || !CVPixelBufferGetIOSurface(img) ||
             CVPixelBufferGetPixelFormatType(img) != kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange) gDecDrop++;
    else {
        gDecoded++;
        URFrame *f = [URFrame new];
        f->buf = CVPixelBufferRetain(img);
        f->t = (URTiming){h, received, decoded};
        publish(f);
    }
    atomic_fetch_sub(&gDecIn, 1);
}

static void destroySession(void) {
    if (!gSession) return;
    VTDecompressionSessionWaitForAsynchronousFrames(gSession);
    VTDecompressionSessionInvalidate(gSession);
    CFRelease(gSession); gSession = NULL;
    atomic_store(&gDecIn, 0);
}

static BOOL makeSession(CMVideoFormatDescriptionRef fmt) {
    NSDictionary *spec = @{(__bridge id)kVTVideoDecoderSpecification_RequireHardwareAcceleratedVideoDecoder: @YES};
    NSDictionary *attrs = @{(__bridge id)kCVPixelBufferPixelFormatTypeKey: @(kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange),
                            (__bridge id)kCVPixelBufferWidthKey: @(gW), (__bridge id)kCVPixelBufferHeightKey: @(gH),
                            (__bridge id)kCVPixelBufferIOSurfacePropertiesKey: @{},
                            (__bridge id)kCVPixelBufferMetalCompatibilityKey: @YES};
    OSStatus e = VTDecompressionSessionCreate(kCFAllocatorDefault, fmt, (__bridge CFDictionaryRef)spec,
                                              (__bridge CFDictionaryRef)attrs, NULL, &gSession);
    if (e || !gSession) { fprintf(stderr, "Decoder creation failed %d\n", (int)e); gSession = NULL; return NO; }
    e = VTSessionSetProperty(gSession, kVTDecompressionPropertyKey_RealTime, kCFBooleanTrue);
    if (e) fprintf(stderr, "Decoder realtime hint unavailable %d\n", (int)e);
    CFTypeRef hw = NULL;
    if (!VTSessionCopyProperty(gSession, kVTDecompressionPropertyKey_UsingHardwareAcceleratedVideoDecoder,
                               kCFAllocatorDefault, &hw) && hw && CFGetTypeID(hw) == CFBooleanGetTypeID())
        gHardware = CFBooleanGetValue((CFBooleanRef)hw) ? 1 : 0;
    if (hw) CFRelease(hw);
    fprintf(stderr, "H264 decoder %ux%u hardwareRequired=1 reported=%d\n", gW, gH, gHardware);
    if (gHardware == 0) { destroySession(); return NO; }
    return YES;
}

static int readFull(int fd, void *dst, size_t n) {  // 1 complete, 0 clean EOF, -1 short read or error
    uint8_t *p = dst; size_t got = 0;
    while (got < n) {
        ssize_t r = read(fd, p + got, n - got);
        if (r > 0) { got += (size_t)r; continue; }
        if (r < 0 && errno == EINTR) continue;
        return (got == 0 && r == 0) ? 0 : -1;
    }
    return 1;
}

static BOOL parseAVCC(const uint8_t *p, size_t n, BOOL *idr) {
    size_t o = 0; int count = 0; *idr = NO;
    while (o < n) {
        if (n - o < 5) return NO;
        uint32_t l = ((uint32_t)p[o] << 24) | ((uint32_t)p[o+1] << 16) | ((uint32_t)p[o+2] << 8) | p[o+3];
        o += 4;
        if (!l || l > n - o || (p[o] & 0x80)) return NO;
        if ((p[o] & 0x1f) == 5) *idr = YES;
        o += l; count++;
    }
    return count > 0;
}

static void readerMain(void) {
    static uint8_t sps[4096], pps[4096], curS[4096], curP[4096];
    size_t curSN = 0, curPN = 0; CMVideoFormatDescriptionRef fmt = NULL; BOOL needIDR = YES; uint32_t lastIdx = 0;
    for (;;) { @autoreleasepool {
        URHeader h; int r = readFull(0, &h, sizeof h);
        if (r == 0) break;
        if (r < 0) fatal("truncated header");
        if (h.magic != UR_MAGIC) fatal("bad magic");
        if ((h.width != 1920 && h.width != 2560 && h.width != 3840) || h.height != h.width*9/16 || !h.index) fatal("bad dimensions");
        if (!h.spsSize || h.spsSize > 4096 || !h.ppsSize || h.ppsSize > 4096 || !h.payloadSize || h.payloadSize > UR_MAX_PAYLOAD)
            fatal("bad section sizes");
        if (!gW) {
            if (gExpW && (h.width != gExpW || h.height != gExpH)) fatal("stream size differs from --size");
            gW = h.width; gH = h.height;
        } else if (h.width != gW || h.height != gH) fatal("dimension change");
        if (lastIdx && h.index <= lastIdx) fatal("index not increasing");
        if (lastIdx) gGaps += h.index - lastIdx - 1;
        lastIdx = h.index;
        if (readFull(0, sps, h.spsSize) != 1 || readFull(0, pps, h.ppsSize) != 1) fatal("truncated parameter sets");
        CMBlockBufferRef bb = NULL; char *data = NULL; size_t at = 0;
        if (CMBlockBufferCreateWithMemoryBlock(kCFAllocatorDefault, NULL, h.payloadSize, kCFAllocatorDefault, NULL, 0,
                h.payloadSize, kCMBlockBufferAssureMemoryNowFlag, &bb) || !bb ||
            CMBlockBufferGetDataPointer(bb, 0, &at, NULL, &data) || !data || at != h.payloadSize) fatal("allocation failed");
        if (readFull(0, data, h.payloadSize) != 1) fatal("truncated payload");
        const uint64_t received = usNow();
        if (!gFirstCaptureUS) gFirstCaptureUS = h.capturedUS;
        gLastCaptureUS = h.capturedUS;
        gReceived++;
        BOOL idr = NO;
        if (!parseAVCC((const uint8_t *)data, h.payloadSize, &idr)) fatal("bad AVCC payload");
        if (!fmt || h.spsSize != curSN || h.ppsSize != curPN || memcmp(sps, curS, curSN) || memcmp(pps, curP, curPN)) {
            const uint8_t *sets[2] = {sps, pps}; const size_t sizes[2] = {h.spsSize, h.ppsSize};
            CMVideoFormatDescriptionRef nf = NULL;
            if (CMVideoFormatDescriptionCreateFromH264ParameterSets(kCFAllocatorDefault, 2, sets, sizes, 4, &nf) || !nf)
                fatal("invalid SPS/PPS");
            CMVideoDimensions d = CMVideoFormatDescriptionGetDimensions(nf);
            if ((uint32_t)d.width != gW || (uint32_t)d.height != gH) fatal("SPS dimensions differ from header");
            if (gSession && !VTDecompressionSessionCanAcceptFormatDescription(gSession, nf)) destroySession();
            if (fmt) CFRelease(fmt);
            fmt = nf;
            memcpy(curS, sps, h.spsSize); curSN = h.spsSize; memcpy(curP, pps, h.ppsSize); curPN = h.ppsSize;
        }
        if (!gSession) needIDR = YES;
        if (needIDR && !idr) { gWaitKey++; CFRelease(bb); continue; }
        if (!gSession && !makeSession(fmt)) fatal("hardware decoder unavailable");
        needIDR = NO;
        if (atomic_load(&gDecIn) >= MAX_DECODE_INFLIGHT) { gThrottled++; VTDecompressionSessionWaitForAsynchronousFrames(gSession); }
        CMSampleBufferRef sb = NULL; const size_t ss = h.payloadSize;
        OSStatus e = CMSampleBufferCreateReady(kCFAllocatorDefault, bb, fmt, 1, 0, NULL, 1, &ss, &sb);
        CFRelease(bb);
        if (e || !sb) fatal("sample buffer creation failed");
        atomic_fetch_add(&gDecIn, 1);
        VTDecodeInfoFlags info = 0;
        e = VTDecompressionSessionDecodeFrameWithOutputHandler(gSession, sb,
                kVTDecodeFrame_EnableAsynchronousDecompression | kVTDecodeFrame_1xRealTimePlayback, &info,
                ^(OSStatus st, VTDecodeInfoFlags fl, CVImageBufferRef img, CMTime pts, CMTime dur) {
                    onDecoded(h, received, st, fl, img);
                });
        CFRelease(sb);
        if (e) {
            gDecErr++;
            fprintf(stderr, "Decode submit %d\n", (int)e);
            if (e == kVTInvalidSessionErr) destroySession();
            else { VTDecompressionSessionWaitForAsynchronousFrames(gSession); atomic_store(&gDecIn, 0); }
            needIDR = YES;
        }
    } }
    if (fmt) CFRelease(fmt);
    finish(-1);
}

static int usage(void) {
    fprintf(stderr, "usage: Viewer [--size WxH] [--drawables 2|3] [--immediate] < urstream\n");
    return 64;
}

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        BOOL sync=YES;
        NSUInteger drawables = 2;
        for (int i = 1; i < argc; i++) {
            if (!strcmp(argv[i], "--immediate")) sync=NO;
            else if (!strcmp(argv[i], "--size") && i + 1 < argc) {
                if (sscanf(argv[++i], "%ux%u", &gExpW, &gExpH) != 2 || !gExpW || !gExpH) return usage();
            } else if (!strcmp(argv[i], "--drawables") && i + 1 < argc) {
                drawables = strtoul(argv[++i], NULL, 10);
                if (drawables < 2 || drawables > 3) return usage();
            } else return usage();
        }
        alarm(68);
        signal(SIGPIPE, SIG_IGN);
        setvbuf(stdout, NULL, _IOLBF, 0);
        gDevice = MTLCreateSystemDefaultDevice();
        if (!gDevice) { fprintf(stderr, "Viewer error: no Metal device\n"); return 1; }
        gQueue = [gDevice newCommandQueue];
        NSError *err = nil;
        id<MTLLibrary> lib = [gDevice newLibraryWithSource:kShader options:nil error:&err];
        MTLRenderPipelineDescriptor *pd = [MTLRenderPipelineDescriptor new];
        pd.vertexFunction = [lib newFunctionWithName:@"vs"];
        pd.fragmentFunction = [lib newFunctionWithName:@"fs"];
        pd.colorAttachments[0].pixelFormat = MTLPixelFormatBGRA8Unorm;
        if (lib) gPipe = [gDevice newRenderPipelineStateWithDescriptor:pd error:&err];  // compiled before any input
        if (!gQueue || !gPipe) { fprintf(stderr, "Viewer error: shader %s\n", err.localizedDescription.UTF8String); return 1; }
        if (CVMetalTextureCacheCreate(kCFAllocatorDefault, NULL, gDevice, NULL, &gCache) || !gCache) {
            fprintf(stderr, "Viewer error: texture cache\n"); return 1;
        }
        gRenderQ = dispatch_queue_create("ur.viewer.render",
            dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL, QOS_CLASS_USER_INTERACTIVE, 0));
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
        gWindow = [[NSWindow alloc] initWithContentRect:NSMakeRect(40, 40, 384, 216)
            styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskMiniaturizable
            backing:NSBackingStoreBuffered defer:NO];
        gWindow.title = @"Uni Remote · 原生显示测试 · 关闭窗口可停止";
        gWindow.releasedWhenClosed = NO;
        gWindow.hidesOnDeactivate = NO;
        gWindow.level = NSFloatingWindowLevel;
        gWindow.collectionBehavior = NSWindowCollectionBehaviorCanJoinAllSpaces | NSWindowCollectionBehaviorFullScreenAuxiliary;
        NSRect screen = NSScreen.mainScreen.visibleFrame;
        [gWindow setFrameOrigin:NSMakePoint(NSMaxX(screen) - 400, NSMinY(screen) + 16)];
        const CGFloat scale = gWindow.backingScaleFactor;
        gLayer = [CAMetalLayer layer];
        gLayer.device = gDevice;
        gLayer.pixelFormat = MTLPixelFormatBGRA8Unorm;
        gLayer.displaySyncEnabled = sync;
        gLayer.framebufferOnly = YES;
        gLayer.opaque = YES;
        gLayer.maximumDrawableCount = drawables;
        gLayer.allowsNextDrawableTimeout = YES;
        gLayer.contentsScale = scale;
        gLayer.drawableSize = CGSizeMake(384 * scale, 216 * scale);
        gWindow.contentView.layer = gLayer;
        gWindow.contentView.wantsLayer = YES;
        [NSApp finishLaunching];
        [gWindow orderFrontRegardless];  // visible without activating or taking focus
        gObserver = [NSNotificationCenter.defaultCenter addObserverForName:NSWindowWillCloseNotification
            object:gWindow queue:nil usingBlock:^(NSNotification *n) { cancelViewer(); }];
        gMonitor = [NSEvent addLocalMonitorForEventsMatchingMask:NSEventMaskKeyDown handler:^NSEvent *(NSEvent *e) {
            if (e.keyCode == 53) cancelViewer();
            return e;
        }];
        printf("index,displayUS,capturedUS,submitUS,encodedUS,receivedUS,decodedUS,presentedUS\n");
        NSThread *reader = [[NSThread alloc] initWithBlock:^{ readerMain(); }];
        reader.qualityOfService = NSQualityOfServiceUserInteractive;
        [reader start];
        [NSApp run];
    }
    return 0;
}
