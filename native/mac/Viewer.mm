#import <Metal/Metal.h>
#import <QuartzCore/QuartzCore.h>
#include <algorithm>
#include <array>
#include <atomic>
#include <cmath>
#include <memory>
#include "Decoder.hpp"
#include "Endpoints.hpp"
#ifdef UR_DESKTOP_AUDIO
#include "AudioOutMac.hpp"
#endif
#ifdef UR_FLASH_LAB
namespace ur::flash {
uint32_t readPresentedScene(CVPixelBufferRef image,double& contrast);
}
#endif
#include "LoginVisibility.hpp"
#include "PresentGate.hpp"
#include "HudRedraw.hpp"
#include "Shader.h"
#ifdef UR_RENDER_COMPARE
extern "C" void displayed(uint64_t index,double time);
#endif

@interface URMetalSurface : NSView
@end
@implementation URMetalSurface
// Leave all pointer and keyboard handling to the existing, session-scoped
// controller underneath, including drag capture and black-bar hit testing.
- (NSView*)hitTest:(NSPoint)point { return nil; }
- (BOOL)acceptsFirstResponder { return NO; }
- (BOOL)acceptsFirstMouse:(NSEvent*)event { return NO; }
@end

#ifndef UR_RENDER_COMPARE
// Derive the ObjC class name from URViewer so synthetic comparison builds
// that macro-rename URViewer never collide in the process-wide runtime.
#define UR_DISPLAY_LINK_JOIN_IMPL(a,b) a##b
#define UR_DISPLAY_LINK_JOIN(a,b) UR_DISPLAY_LINK_JOIN_IMPL(a,b)
#define URDisplayLinkProxy UR_DISPLAY_LINK_JOIN(URViewer,DisplayLinkProxy)

@interface URDisplayLinkProxy : NSObject
@property(nonatomic,weak) id target;
- (instancetype)initWithTarget:(id)target;
- (void)tick:(CADisplayLink *)link;
@end
@implementation URDisplayLinkProxy
- (instancetype)initWithTarget:(id)target {
    if (!(self=[super init])) return nil;
    _target=target;
    return self;
}
- (void)tick:(CADisplayLink *)link {}
@end
#endif

namespace {
constexpr MTLViewport fullscreenViewport(double ow,double oh,double width,double height) {
    const MTLViewport full={0,0,ow,oh,0,1};
    if (ow<=0 || oh<=0 || width<=0 || height<=0) return full;
    const double k=std::min(ow/width,oh/height);
    const double vw=std::min(ow,width*k), vh=std::min(oh,height*k);
    // Absorb only the tiny gap left by even-aligned 4:2:0 dimensions.
    if (ow-vw<=2.5 && oh-vh<=2.5 && (ow-vw)/ow<=0.0025 && (oh-vh)/oh<=0.0025)
        return full;
    return {(ow-vw)*0.5,(oh-vh)*0.5,vw,vh,0,1};
}

enum class HdrMode : uint8_t {
    sdr = 0,       // BGRA8Unorm (default SDR)
    hdr10Pq = 1,   // BGR10A2Unorm + kCGColorSpaceITUR_2100_PQ + CAEDRMetadata (UR_HDR_PQ=1 or UR_HDR_FP16=0)
    hdr10Fp16 = 2  // RGBA16Float + kCGColorSpaceExtendedLinearITUR_2020 (default HDR10)
};
static constexpr size_t kHdrModeCount=3;
#if !defined(UR_SYSTEM_LOGIN_ONLY)
static constexpr float kHudWhiteNits=203.0f;
#endif

#if !defined(UR_SYSTEM_LOGIN_ONLY) && !defined(UR_FIXTURE) && !defined(UR_WINDOW_FIXTURE)
static inline bool preferPqMode() {
    const char *pq=getenv("UR_HDR_PQ");
    if (pq && !strcmp(pq,"1")) return true;
    const char *fp16=getenv("UR_HDR_FP16");
    if (fp16 && !strcmp(fp16,"0")) return true;
    return false;
}
static inline HdrMode resolveHdrMode(bool enable) {
    if (!enable) return HdrMode::sdr;
    return preferPqMode() ? HdrMode::hdr10Pq : HdrMode::hdr10Fp16;
}
#endif

static inline MTLPixelFormat layerPixelFormatFor(HdrMode mode) {
    switch (mode) {
        case HdrMode::hdr10Pq: return MTLPixelFormatBGR10A2Unorm;
        case HdrMode::hdr10Fp16: return MTLPixelFormatRGBA16Float;
        case HdrMode::sdr:
        default: return MTLPixelFormatBGRA8Unorm;
    }
}

#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
static inline BOOL layerWantsEdr(CAMetalLayer *layer) {
    return layer.wantsExtendedDynamicRangeContent;
}
static inline void setLayerWantsEdr(CAMetalLayer *layer,BOOL enabled) {
    layer.wantsExtendedDynamicRangeContent=enabled;
}
#pragma clang diagnostic pop

#if !defined(UR_SYSTEM_LOGIN_ONLY)
static constexpr int kHudRingSize=3;
struct alignas(16) HudUniform {
    float rectNdc[4];
    float sizePx[2];
    float radiusPx;
    float pad;
};
static_assert(sizeof(HudUniform)==32);
#endif

// Viewer construction is restricted to the AppKit main thread. Keep only
// immutable resources across connections, never frames, layers or metrics.
id<MTLLibrary> shaderLibrary(id<MTLDevice> device) {
    static id<MTLDevice> cachedDevice;
    static id<MTLLibrary> cachedLibrary;
    if (cachedDevice==device && cachedLibrary) return cachedLibrary;
    NSError *error=nil;
    id<MTLLibrary> library=[device newLibraryWithSource:kShader options:nil error:&error];
    if (library) {
        cachedDevice=device;
        cachedLibrary=library;
    }
    return library;
}
id<MTLRenderPipelineState> videoPipeline(id<MTLDevice> device,HdrMode mode) {
    static id<MTLDevice> cachedDevice;
    static id<MTLRenderPipelineState> cachedPipelines[kHdrModeCount];
    const size_t idx=size_t(mode);
    if (idx>=kHdrModeCount) return nil;
    if (cachedDevice!=device) {
        for (size_t i=0;i<kHdrModeCount;++i) cachedPipelines[i]=nil;
        cachedDevice=device;
    }
    if (cachedPipelines[idx]) return cachedPipelines[idx];
    id<MTLLibrary> library=shaderLibrary(device);
    if (!library) return nil;
    NSError *error=nil;
    MTLRenderPipelineDescriptor *pipeline=[MTLRenderPipelineDescriptor new];
    pipeline.vertexFunction=[library newFunctionWithName:@"vs"];
    NSString *fsName=@"fs";
    if (mode==HdrMode::hdr10Pq) fsName=@"fs_hdr10";
    else if (mode==HdrMode::hdr10Fp16) fsName=@"fs_hdr10_linear";
    pipeline.fragmentFunction=[library newFunctionWithName:fsName];
    pipeline.colorAttachments[0].pixelFormat=layerPixelFormatFor(mode);
    if (!pipeline.vertexFunction || !pipeline.fragmentFunction) return nil;
    id<MTLRenderPipelineState> result=[device newRenderPipelineStateWithDescriptor:pipeline error:&error];
    if (result) cachedPipelines[idx]=result;
    return result;
}
#if !defined(UR_SYSTEM_LOGIN_ONLY)
id<MTLRenderPipelineState> hudPipeline(id<MTLDevice> device,HdrMode mode) {
    static id<MTLDevice> cachedDevice;
    static id<MTLRenderPipelineState> cachedPipelines[kHdrModeCount];
    const size_t idx=size_t(mode);
    if (idx>=kHdrModeCount) return nil;
    if (cachedDevice!=device) {
        for (size_t i=0;i<kHdrModeCount;++i) cachedPipelines[i]=nil;
        cachedDevice=device;
    }
    if (cachedPipelines[idx]) return cachedPipelines[idx];
    id<MTLLibrary> library=shaderLibrary(device);
    if (!library) return nil;
    NSError *error=nil;
    MTLRenderPipelineDescriptor *pipeline=[MTLRenderPipelineDescriptor new];
    pipeline.vertexFunction=[library newFunctionWithName:@"hud_vs"];
    NSString *fsName=@"hud_fs";
    if (mode==HdrMode::hdr10Pq) fsName=@"hud_fs_hdr10";
    else if (mode==HdrMode::hdr10Fp16) fsName=@"hud_fs_hdr10_linear";
    pipeline.fragmentFunction=[library newFunctionWithName:fsName];
    MTLRenderPipelineColorAttachmentDescriptor *color=pipeline.colorAttachments[0];
    color.pixelFormat=layerPixelFormatFor(mode);
    color.blendingEnabled=YES;
    color.rgbBlendOperation=MTLBlendOperationAdd;
    color.alphaBlendOperation=MTLBlendOperationAdd;
    color.sourceRGBBlendFactor=MTLBlendFactorSourceAlpha;
    color.destinationRGBBlendFactor=MTLBlendFactorOneMinusSourceAlpha;
    color.sourceAlphaBlendFactor=MTLBlendFactorOne;
    color.destinationAlphaBlendFactor=MTLBlendFactorOneMinusSourceAlpha;
    if (!pipeline.vertexFunction || !pipeline.fragmentFunction) return nil;
    id<MTLRenderPipelineState> result=[device newRenderPipelineStateWithDescriptor:pipeline error:&error];
    if (result) cachedPipelines[idx]=result;
    return result;
}
#endif
}

@interface URViewer ()
@end
@implementation URViewer {
    ur::Link _link;
    std::shared_ptr<ur::StillFeedback> _still;
    __weak NSView *_parent;
    URMetalSurface *_surface;
    CAMetalLayer *_layer;
    id<MTLCommandQueue> _commands;
    id<MTLRenderPipelineState> _pipeline;
    CVMetalTextureCacheRef _cache;
    dispatch_source_t _pulse;
    std::mutex _mutex;
    ur::Image _latest;
    ur::PresentGate _presentGate;
    std::optional<ur::LoginVisibility> _login;
    ur::LoginViewport _loginViewport;
    __weak NSWindow *_loginWindow;
    ur::Timing _timing;
    uint64_t _seq;
    dispatch_queue_t _direct;
    uint64_t _drawCount;
    bool _enqueued,_visible,_retryScheduled,_fullscreenFill,_directFullscreen,_displaySyncEnabled;
    NSRect _lastRect,_lastHole,_lastChrome;
    bool _hasLayout;
    HdrMode _hdrMode;
    bool _hdr;
    CGColorSpaceRef _colorSpace;
#if !defined(UR_SYSTEM_LOGIN_ONLY)
    id<MTLRenderPipelineState> _hudPipeline;
    id<MTLTexture> _hudTexture;
    id<MTLTexture> _hudRing[kHudRingSize];
    std::shared_ptr<std::array<std::atomic<uint32_t>,kHudRingSize>> _hudInFlight;
    int _hudSlot;
    NSRect _hudRect,_hudHole;
    CGSize _boundsSize;
    bool _hudRedraw;
#ifndef UR_RENDER_COMPARE
    ur::Image _lastImage;
    uint64_t _lastVideoUs;
    ur::HudRedraw _hudDelay;
#endif
#endif
#ifndef UR_RENDER_COMPARE
    CADisplayLink *_promotionLink;
    float _promotionRate;
    bool _streaming;
#endif
#ifdef UR_FLASH_LAB
    __weak NSWindow *_observedWindow;
    uint32_t _flashVisibilityEpoch;
#endif
#ifdef UR_DESKTOP_AUDIO
    std::shared_ptr<ur::AudioOutMac> _audio;
    bool _audioEnabled;
#endif
}

- (instancetype)initWithLink:(ur::Link)link view:(NSView*)view {
    if (!(self=[super init]) || !NSThread.isMainThread || !view.window) return nil;
    _link=link;
    _parent=view;
    id<MTLDevice> device=MTLCreateSystemDefaultDevice();
    if (!device) return nil;
    _commands=[device newCommandQueue];
    _hdrMode=HdrMode::sdr;
    _hdr=false;
    _colorSpace=nullptr;
    _pipeline=videoPipeline(device,HdrMode::sdr);
#if !defined(UR_SYSTEM_LOGIN_ONLY)
    _hudPipeline=hudPipeline(device,HdrMode::sdr);
    _hudInFlight=std::make_shared<std::array<std::atomic<uint32_t>,kHudRingSize>>();
    for (auto& count : *_hudInFlight) count.store(0,std::memory_order_relaxed);
    _hudSlot=-1;
#endif
    if (!_commands || !_pipeline ||
        CVMetalTextureCacheCreate(NULL,NULL,device,NULL,&_cache) || !_cache) return nil;
    _surface=[[URMetalSurface alloc] initWithFrame:view.bounds];
    _layer=[CAMetalLayer layer];
    _layer.device=device;
    _layer.pixelFormat=MTLPixelFormatBGRA8Unorm;
    _layer.displaySyncEnabled=NO;
    _layer.framebufferOnly=YES;
    _layer.opaque=YES;
    setLayerWantsEdr(_layer,NO);
    _layer.maximumDrawableCount=2;
#if !defined(UR_SYSTEM_LOGIN_ONLY) && !defined(UR_FIXTURE) && !defined(UR_WINDOW_FIXTURE)
    bool initTrial=false;
#ifdef UR_FLASH_LAB
    initTrial=bool(link->trial);
#endif
    if (link->format.hdr && link->format.hevc && link->stats.enabled() && !initTrial) {
        if (![self applyHdrMode:resolveHdrMode(true)]) return nil;
    }
#endif
    _presentGate.setEnabled(true);
    _direct=dispatch_queue_create("local.uniremote.present",
        dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL,QOS_CLASS_USER_INTERACTIVE,0));
    _surface.layer=_layer;
    _surface.wantsLayer=YES;
    [view addSubview:_surface positioned:NSWindowAbove relativeTo:nil];
    _visible=bool(view.window.occlusionState&NSWindowOcclusionStateVisible);
#ifdef UR_FLASH_LAB
    _observedWindow=view.window;
#endif
    [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(visibilityChanged:)
        name:NSWindowDidChangeOcclusionStateNotification object:view.window];
    [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(fullScreenChanged:)
        name:NSWindowDidEnterFullScreenNotification object:view.window];
    [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(fullScreenChanged:)
        name:NSWindowDidExitFullScreenNotification object:view.window];
#ifndef UR_RENDER_COMPARE
    [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(screenChanged:)
        name:NSWindowDidChangeScreenNotification object:view.window];
    [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(screenChanged:)
        name:NSApplicationDidChangeScreenParametersNotification object:nil];
#endif
    [self layout:NSMakeRect(0,51,view.bounds.size.width,view.bounds.size.height-51) exclude:NSZeroRect];
    return self;
}

- (BOOL)applyHdrMode:(HdrMode)mode {
    if (!NSThread.isMainThread || !_layer || !_layer.device) return NO;
    id<MTLDevice> device=_layer.device;
    id<MTLRenderPipelineState> nextPipe=videoPipeline(device,mode);
    if (!nextPipe) return NO;
#if !defined(UR_SYSTEM_LOGIN_ONLY)
    id<MTLRenderPipelineState> nextHudPipe=hudPipeline(device,mode);
    if (!nextHudPipe) return NO;
#endif
    CGColorSpaceRef nextSpace=nullptr;
    CAEDRMetadata *nextMeta=nil;
    if (mode==HdrMode::hdr10Pq) {
        nextSpace=CGColorSpaceCreateWithName(kCGColorSpaceITUR_2100_PQ);
        if (!nextSpace) return NO;
        nextMeta=[CAEDRMetadata HDR10MetadataWithMinLuminance:0.0001f
                                                 maxLuminance:1000.0f
                                           opticalOutputScale:10000.0f];
        if (!nextMeta) { CGColorSpaceRelease(nextSpace); return NO; }
    } else if (mode==HdrMode::hdr10Fp16) {
        nextSpace=CGColorSpaceCreateWithName(kCGColorSpaceExtendedLinearITUR_2020);
        if (!nextSpace) return NO;
    }
    const bool enableHdr=(mode!=HdrMode::sdr);
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    _layer.pixelFormat=layerPixelFormatFor(mode);
    _layer.colorspace=nextSpace;
    _layer.EDRMetadata=nextMeta;
    setLayerWantsEdr(_layer,enableHdr ? YES : NO);
#if defined(__MAC_26_0)
    if (@available(macOS 26.0, *)) {
        _layer.preferredDynamicRange=enableHdr ? CADynamicRangeHigh : CADynamicRangeStandard;
        _layer.contentsHeadroom=0.0;
    }
#endif
    [CATransaction commit];
    if (_colorSpace) CGColorSpaceRelease(_colorSpace);
    _colorSpace=nextSpace;
    {
        std::lock_guard lock(_mutex);
        _pipeline=nextPipe;
#if !defined(UR_SYSTEM_LOGIN_ONLY)
        _hudPipeline=nextHudPipe;
#endif
        _hdrMode=mode;
        _hdr=enableHdr;
    }
    return YES;
}

- (BOOL)enableHdr {
#if defined(UR_SYSTEM_LOGIN_ONLY) || defined(UR_FIXTURE) || defined(UR_WINDOW_FIXTURE)
    return NO;
#else
    if (!NSThread.isMainThread || _login || _hdr ||
        !_link->stats.enabled() || _link->status()!=ur::waiting || !_link->format.hevc) return NO;
#ifndef UR_RENDER_COMPARE
    if (_streaming) return NO;
#endif
#ifdef UR_FLASH_LAB
    if (_link->trial) return NO;
#endif
    if (![self applyHdrMode:resolveHdrMode(true)]) return NO;
    _link->format.hdr=true;
    if (_hasLayout) [self layout:_lastRect exclude:_lastHole chrome:_lastChrome];
    return YES;
#endif
}

- (void)layout:(NSRect)rect exclude:(NSRect)hole {
    [self layout:rect exclude:hole chrome:NSZeroRect];
}

#if !defined(UR_SYSTEM_LOGIN_ONLY) && !defined(UR_RENDER_COMPARE)
// Caller holds _mutex. A video draw takes its HUD snapshot under the same
// lock, so an update following that snapshot always gets another chance.
- (void)scheduleHudLocked:(bool)timerFired {
    const uint64_t now=ur::nowUS();
    const auto plan=timerFired ? _hudDelay.wake(now,_lastVideoUs) : _hudDelay.request(now,_lastVideoUs);
    if (plan.redraw) {
        _hudRedraw=true;
        [self scheduleLocked:false];
    } else if (plan.delayUs) {
        __weak URViewer *weakSelf=self;
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW,int64_t(plan.delayUs*NSEC_PER_USEC)),_direct,^{
            URViewer *viewer=weakSelf;
            if (!viewer) return;
            std::lock_guard lock(viewer->_mutex);
            if (viewer->_link->alive()) [viewer scheduleHudLocked:true];
        });
    }
}
#endif

- (void)layout:(NSRect)rect exclude:(NSRect)hole chrome:(NSRect)chrome {
    NSView *parent=_parent;
    auto validRect=[](NSRect r) -> bool {
        return std::isfinite(r.origin.x) && std::isfinite(r.origin.y) &&
               std::isfinite(r.size.width) && std::isfinite(r.size.height) &&
               r.size.width>0.0 && r.size.height>0.0;
    };
    if (!parent || !parent.window || !_link->alive() || !validRect(rect)) return;
    if (!validRect(hole)) hole=NSZeroRect;
    const auto f=_link->format;
    const NSRect bounds=parent.bounds;
    const NSRect viewportBounds=NSMakeRect(0,0,bounds.size.width,bounds.size.height);
    const CGFloat scale=parent.window.backingScaleFactor;
    // Exclusive fullscreen Direct-to-Display scanout: cover 100% of the
    // native display surface with an unmasked opaque framebuffer-only Metal
    // layer sized to exact native display pixels. When #perf-hud is visible
    // and its captured Metal texture is ready (and no top chrome overlay is
    // active), composite the HUD inside the same render pass instead of
    // installing a CAShapeLayer mask. When fullscreen chrome (.bar / notices)
    // or DOM #perf-hud is active, keep _surface.frame and _layer.drawableSize
    // completely stationary and punch exact boolean-subtracted cutouts in a
    // single CAShapeLayer mask. Never alter login surfaces or flash-lab trial
    // sessions with a visible HUD.
    bool isTrial=false;
#ifdef UR_FLASH_LAB
    isTrial=bool(_link->trial);
#endif
    bool hasHudTex=false;
#if !defined(UR_SYSTEM_LOGIN_ONLY)
    {
        std::lock_guard lock(_mutex);
        hasHudTex=(_hudTexture!=nil && _hudPipeline!=nil);
    }
#endif
    const bool fullscreenBounds=!_login &&
        (parent.window.styleMask & NSWindowStyleMaskFullScreen)!=0 &&
        !NSIsEmptyRect(bounds) &&
        rect.origin.x<=0.5 && rect.origin.y<=0.5 &&
        rect.size.width>=bounds.size.width-1.0 &&
        rect.size.height>=bounds.size.height-1.0;
    NSRect clampedChrome=NSZeroRect;
    if (fullscreenBounds && validRect(chrome) && !NSIsEmptyRect(viewportBounds)) {
        const NSRect clipped=NSIntersectionRect(chrome,viewportBounds);
        if (validRect(clipped)) clampedChrome=clipped;
    }
    _lastRect=rect;
    _lastHole=hole;
    _lastChrome=clampedChrome;
    _hasLayout=true;
    const bool hasChrome=!NSIsEmptyRect(clampedChrome);
    const NSRect fsHole=(fullscreenBounds && !NSIsEmptyRect(hole) && !NSIsEmptyRect(viewportBounds) &&
                         NSIntersectsRect(hole,viewportBounds)) ? hole : NSZeroRect;
    const bool directFullscreen=fullscreenBounds && !hasChrome &&
        (NSIsEmptyRect(fsHole) || (!isTrial && hasHudTex));
    if (fullscreenBounds) {
        const CGSize nativeSize=CGSizeMake(std::max<CGFloat>(1,std::round(bounds.size.width*scale)),
                                           std::max<CGFloat>(1,std::round(bounds.size.height*scale)));
        bool changed=false;
        NSUInteger wantDrawables=2;
        {
            std::lock_guard lock(_mutex);
            changed=!_fullscreenFill || (_directFullscreen!=directFullscreen);
            _fullscreenFill=true;
            _directFullscreen=directFullscreen;
            // Exclusive Direct-to-Display with displaySync=NO uses 3 drawables
            // directly so brief 14-76 ms trackpad/OS DCP ASync->Sync kicks,
            // 11.4 ms ProMotion sawtooth beats, and external brightness ramps
            // are absorbed on frame #1 with zero mid-stream CATransaction
            // switches. Strictly keep 2 in masked, windowed, login, trial, and
            // displaySync=YES modes to preserve lowest latency.
            wantDrawables=(directFullscreen && !_displaySyncEnabled && !_login && !isTrial) ? 3u : 2u;
#if !defined(UR_SYSTEM_LOGIN_ONLY)
            const bool hadHudHole=!NSIsEmptyRect(_hudHole);
            const NSRect nextHole=(directFullscreen && !NSIsEmptyRect(fsHole)) ? fsHole : NSZeroRect;
            const bool hudChanged=!NSEqualRects(_hudHole,nextHole) || !CGSizeEqualToSize(_boundsSize,bounds.size);
            _hudHole=nextHole;
            _boundsSize=bounds.size;
#ifndef UR_RENDER_COMPARE
            // A masked layout may need to remove a previously composited HUD.
            // Repeated layout notifications must not discard that pending erase.
            if ((directFullscreen ? (changed || hudChanged) : hadHudHole) &&
                !isTrial && _lastImage && !_latest) [self scheduleHudLocked:false];
#else
            (void)hadHudHole;
            (void)hudChanged;
#endif
#else
            if (!directFullscreen) _presentGate.clearDeferredHud();
#endif
        }
        const bool isHdr=_hdr;
        bool dynamicRangeDiffers=false;
        bool edrDiffers=false;
#if defined(__MAC_26_0)
        NSString *wantDynamicRange=nil;
        CGFloat wantHeadroom=0.0;
#endif
        if (!isHdr) {
            edrDiffers=bool(layerWantsEdr(_layer));
#if defined(__MAC_26_0)
            // On macOS 26+ Liquid Retina XDR, the desktop Space runs at headroom ~1.20.
            // Leaving an unmasked fullscreen CAMetalLayer at CADynamicRangeStandard causes
            // WindowServer to drop headroom 1.20 -> 1.00 after 15.0 s via a 2.0 s
            // commitBrightness animation that forces Apple DCP from ASync to Sync.
            // Match the display's existing SDR/Liquid-Glass headroom (capped at 1.25)
            // while keeping BGRA8Unorm + wantsExtendedDynamicRangeContent=NO so SDR
            // brightness/color and Direct-to-Display ASync swap stay identical.
            // When HDR10 is active (_hdr == true), never overwrite pixelFormat,
            // colorspace, EDR, preferredDynamicRange, or contentsHeadroom.
            if (@available(macOS 26.0, *)) {
                const CGFloat screenHeadroom=parent.window.screen ?
                    parent.window.screen.maximumExtendedDynamicRangeColorComponentValue : 1.0;
                const bool matchDesktopHeadroom=directFullscreen && !isTrial && screenHeadroom>1.01;
                wantDynamicRange=matchDesktopHeadroom ? CADynamicRangeConstrainedHigh : CADynamicRangeStandard;
                wantHeadroom=matchDesktopHeadroom ? std::min<CGFloat>(screenHeadroom,1.25) : 0.0;
                dynamicRangeDiffers=![_layer.preferredDynamicRange isEqualToString:wantDynamicRange] ||
                    std::fabs(double(_layer.contentsHeadroom)-double(wantHeadroom))>1e-3;
            }
#endif
        }
        if (directFullscreen) {
            if (changed || dynamicRangeDiffers || edrDiffers || !NSEqualRects(_surface.frame,bounds) ||
                _layer.mask!=nil || !_layer.opaque || !_layer.framebufferOnly ||
                _layer.maximumDrawableCount!=wantDrawables ||
                _layer.contentsScale!=scale || !CGSizeEqualToSize(_layer.drawableSize,nativeSize)) {
                [CATransaction begin];
                [CATransaction setDisableActions:YES];
                if (!NSEqualRects(_surface.frame,bounds)) _surface.frame=bounds;
                if (_layer.mask!=nil) _layer.mask=nil;
                if (!_layer.opaque) _layer.opaque=YES;
                if (!_layer.framebufferOnly) _layer.framebufferOnly=YES;
                if (!isHdr) {
                    if (edrDiffers) setLayerWantsEdr(_layer,NO);
#if defined(__MAC_26_0)
                    if (@available(macOS 26.0, *)) {
                        if (wantDynamicRange && ![_layer.preferredDynamicRange isEqualToString:wantDynamicRange])
                            _layer.preferredDynamicRange=wantDynamicRange;
                        if (std::fabs(double(_layer.contentsHeadroom)-double(wantHeadroom))>1e-3)
                            _layer.contentsHeadroom=wantHeadroom;
                    }
#endif
                }
                if (_layer.maximumDrawableCount!=wantDrawables) _layer.maximumDrawableCount=wantDrawables;
                if (_layer.contentsScale!=scale) _layer.contentsScale=scale;
                if (!CGSizeEqualToSize(_layer.drawableSize,nativeSize)) _layer.drawableSize=nativeSize;
                [CATransaction commit];
            }
            return;
        }
        const CGRect layerBounds=CGRectMake(0,0,bounds.size.width,bounds.size.height);
        CGPathRef maskPath=CGPathCreateWithRect(layerBounds,NULL);
        if (hasChrome && maskPath) {
            const CGRect flippedChrome=CGRectMake(
                clampedChrome.origin.x,
                bounds.size.height-NSMaxY(clampedChrome),
                clampedChrome.size.width,
                clampedChrome.size.height);
            CGPathRef chromePath=CGPathCreateWithRect(flippedChrome,NULL);
            if (chromePath) {
                CGPathRef next=CGPathCreateCopyBySubtractingPath(maskPath,chromePath,false);
                CGPathRelease(chromePath);
                if (next) {
                    CGPathRelease(maskPath);
                    maskPath=next;
                }
            }
        }
        if (!NSIsEmptyRect(fsHole) && maskPath) {
            const NSRect expanded=NSInsetRect(fsHole,-0.5,-0.5);
            const CGRect flippedHole=CGRectMake(
                expanded.origin.x,
                bounds.size.height-NSMaxY(expanded),
                expanded.size.width,
                expanded.size.height);
            const CGFloat radius=std::max<CGFloat>(
                0.0,
                std::min<CGFloat>(12.0,std::min(flippedHole.size.width,flippedHole.size.height)*0.5-1e-3));
            CGPathRef holePath=(radius>0.0)
                ? CGPathCreateWithRoundedRect(flippedHole,radius,radius,NULL)
                : CGPathCreateWithRect(flippedHole,NULL);
            if (holePath) {
                CGPathRef next=CGPathCreateCopyBySubtractingPath(maskPath,holePath,false);
                CGPathRelease(holePath);
                if (next) {
                    CGPathRelease(maskPath);
                    maskPath=next;
                }
            }
        }
        CAShapeLayer *clip=nil;
        if (maskPath) {
            clip=[CAShapeLayer layer];
            clip.frame=layerBounds;
            clip.path=maskPath;
            clip.fillRule=kCAFillRuleEvenOdd;
            CGPathRelease(maskPath);
        }
        [CATransaction begin];
        [CATransaction setDisableActions:YES];
        if (!NSEqualRects(_surface.frame,bounds)) _surface.frame=bounds;
        if (!_layer.opaque) _layer.opaque=YES;
        if (!_layer.framebufferOnly) _layer.framebufferOnly=YES;
        if (!isHdr) {
            if (edrDiffers) setLayerWantsEdr(_layer,NO);
#if defined(__MAC_26_0)
            if (@available(macOS 26.0, *)) {
                if (wantDynamicRange && ![_layer.preferredDynamicRange isEqualToString:wantDynamicRange])
                    _layer.preferredDynamicRange=wantDynamicRange;
                if (std::fabs(double(_layer.contentsHeadroom)-double(wantHeadroom))>1e-3)
                    _layer.contentsHeadroom=wantHeadroom;
            }
#endif
        }
        if (_layer.maximumDrawableCount!=wantDrawables) _layer.maximumDrawableCount=wantDrawables;
        if (_layer.contentsScale!=scale) _layer.contentsScale=scale;
        if (!CGSizeEqualToSize(_layer.drawableSize,nativeSize)) _layer.drawableSize=nativeSize;
        _layer.mask=clip;
        [CATransaction commit];
        return;
    }
    {
        std::lock_guard lock(_mutex);
        _fullscreenFill=false;
        _directFullscreen=false;
#if !defined(UR_SYSTEM_LOGIN_ONLY)
#ifndef UR_RENDER_COMPARE
        // A windowed layer can still contain the last full-screen composited
        // frame. Allow the pending removal to finish even after leaving full screen.
        const bool hadHudHole=!NSIsEmptyRect(_hudHole);
#endif
        _hudHole=NSZeroRect;
#ifndef UR_RENDER_COMPARE
        if (hadHudHole && !_login && !isTrial && _lastImage && !_latest) [self scheduleHudLocked:false];
#endif
#endif
    }
    const CGFloat k=std::min(rect.size.width/f.width,rect.size.height/f.height);
    NSRect image=NSMakeRect(NSMidX(rect)-f.width*k/2,NSMidY(rect)-f.height*k/2,f.width*k,f.height*k);
    // The HUD can straddle a letterbox. Keep its original rounded corners
    // and let the layer bounds clip the mask, avoiding extra curved notches.
    if (!NSIntersectsRect(hole,image)) hole=NSZeroRect;
    if (!NSIsEmptyRect(hole)) {
        hole=NSInsetRect(hole,-0.5,-0.5);
        hole.origin.x-=image.origin.x;
        hole.origin.y=NSMaxY(image)-NSMaxY(hole);
    }
    if (!parent.isFlipped) image.origin.y=bounds.size.height-NSMaxY(image);
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    _surface.frame=image;
    _layer.contentsScale=scale;
    if (_layer.maximumDrawableCount!=2) _layer.maximumDrawableCount=2;
    const bool isHdr=_hdr;
    if (bool(layerWantsEdr(_layer))!=isHdr) setLayerWantsEdr(_layer,isHdr ? YES : NO);
#if defined(__MAC_26_0)
    if (@available(macOS 26.0, *)) {
        NSString *wantRange=isHdr ? CADynamicRangeHigh : CADynamicRangeStandard;
        if (![_layer.preferredDynamicRange isEqualToString:wantRange])
            _layer.preferredDynamicRange=wantRange;
        if (_layer.contentsHeadroom!=0.0) _layer.contentsHeadroom=0.0;
    }
#endif
    // Render at the visible physical size, bounded by the negotiated frame.
    _layer.drawableSize=CGSizeMake(std::min<CGFloat>(f.width,ceil(image.size.width*scale)),
                                  std::min<CGFloat>(f.height,ceil(image.size.height*scale)));
    if (!NSIsEmptyRect(hole)) {
        CAShapeLayer *clip=[CAShapeLayer layer];
        clip.frame=_layer.bounds;
        CGMutablePathRef path=CGPathCreateMutable();
        CGPathAddRect(path,NULL,clip.bounds);
        CGPathAddRoundedRect(path,NULL,hole,12,12);
        clip.path=path;
        CGPathRelease(path);
        clip.fillRule=kCAFillRuleEvenOdd;
        _layer.mask=clip;
    } else _layer.mask=nil;
    [CATransaction commit];
}

- (void)loginFullScreenChanging:(NSNotification*)note {
    if (NSThread.isMainThread && _login && note.object==_loginWindow)
        _loginViewport.willChange(ur::nowUS());
}

- (void)fullScreenChanged:(NSNotification*)note {
    if (!NSThread.isMainThread) return;
    if (_login) {
        if (note.object==_loginWindow) {
            _loginViewport.didChange(ur::nowUS());
            // The last occlusion notification can precede the Space change.
            [self visibilityChanged:note];
        }
        return;
    }
    if (!_hasLayout) return;
    NSView *parent=_parent;
    if (!parent || !parent.window || !_link->alive()) return;
    NSRect rect=_lastRect;
    if ((parent.window.styleMask & NSWindowStyleMaskFullScreen)==0) {
        {
            std::lock_guard lock(_mutex);
            _fullscreenFill=false;
            _directFullscreen=false;
        }
        _lastChrome=NSZeroRect;
        rect=NSIntersectionRect(rect,parent.bounds);
        if (NSIsEmptyRect(rect) && _layer.maximumDrawableCount!=2) {
            [CATransaction begin];
            [CATransaction setDisableActions:YES];
            _layer.maximumDrawableCount=2;
            [CATransaction commit];
        }
    }
    if (!NSIsEmptyRect(rect)) [self layout:rect exclude:_lastHole chrome:_lastChrome];
}

- (void)enableStillRecovery { _still=std::make_shared<ur::StillFeedback>(); }

#ifdef UR_MAC_LOCKED_STREAM
- (BOOL)continueOnDesktop:(uint64_t)first audio:(BOOL)audio {
    if (!NSThread.isMainThread || !_link->lockedStream || !_link->alive()) return NO;
    {
        std::lock_guard lock(_mutex);
        if (!_streaming || !_login || !_login->visible() ||
            !_link->lockedStream->resumeViewer(first,_seq)) return NO;
        _login.reset();
        _latest.reset();
        _presentGate.reset();
        _presentGate.setEnabled(!_displaySyncEnabled);
    }
    // Preserve the existing Metal layer. Queued login callbacks may finish
    // but only a presented desktop sequence can reopen input.
    if (audio && _audio) {
        _audioEnabled=true;
        (void)_audio->start();
        _link->lockedStream->audio=true;
    }
    [self syncPromotionLock];
    return YES;
}
#endif

#ifdef UR_DESKTOP_AUDIO
- (BOOL)enableAudio {
    if (!NSThread.isMainThread || _login || _streaming || _audioEnabled ||
        !_link->stats.enabled() || _link->status()!=ur::waiting) return NO;
#ifdef UR_FLASH_LAB
    if (_link->trial) return NO;
#endif
    auto audio=std::make_shared<ur::AudioOutMac>();
    {
        std::lock_guard lock(_mutex);
        if (_streaming || _audioEnabled) return NO;
        _audioEnabled=true;
        _audio=audio;
    }
    _link->stats.setViewerAudioSampler([audio](double seconds) {
        return audio->sampleMetrics(seconds);
    });
    return YES;
}

- (BOOL)setAudioEnabled:(BOOL)enabled volume:(float)volume {
    if (!NSThread.isMainThread || _login || !_link->alive()) return NO;
    std::shared_ptr<ur::AudioOutMac> audio;
    {
        std::lock_guard lock(_mutex);
        audio=_audio;
    }
    if (!audio) return NO;
    const float clamped=std::isfinite(volume) ? std::clamp(volume,0.0f,1.0f) : 1.0f;
    audio->setVolume(clamped);
    audio->setMuted(!enabled);
    return YES;
}
#endif

// Called only by the login viewer bridge, before workers start.
- (void)requireLoginSurface {
    {
        std::lock_guard lock(_mutex);
        _fullscreenFill=false;
        _directFullscreen=false;
#if !defined(UR_SYSTEM_LOGIN_ONLY)
        _hudTexture=nil;
        _hudSlot=-1;
        for (int i=0;i<kHudRingSize;++i) _hudRing[i]=nil;
        _hudRect=NSZeroRect;
        _hudHole=NSZeroRect;
        _hudRedraw=false;
#ifndef UR_RENDER_COMPARE
        _lastImage.reset();
        _lastVideoUs=0;
        _hudDelay.clear();
#endif
#endif
        _login.emplace();
        _presentGate.reset();
        _presentGate.setEnabled(false);
#ifdef UR_DESKTOP_AUDIO
        _audioEnabled=false;
        _audio.reset();
#endif
    }
    if (NSThread.isMainThread) {
        _lastChrome=NSZeroRect;
        _loginWindow=_parent.window;
        if (_loginWindow) {
            for (NSNotificationName name in @[NSWindowWillEnterFullScreenNotification,NSWindowWillExitFullScreenNotification])
                [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(loginFullScreenChanging:)
                    name:name object:_loginWindow];
        }
    }
    if (NSThread.isMainThread && _layer) {
        if (_hdr || _hdrMode!=HdrMode::sdr) (void)[self applyHdrMode:HdrMode::sdr];
        _link->format.hdr=false;
        if (_layer.maximumDrawableCount!=2) {
            [CATransaction begin];
            [CATransaction setDisableActions:YES];
            _layer.maximumDrawableCount=2;
            [CATransaction commit];
        }
    }
}

#if !defined(UR_SYSTEM_LOGIN_ONLY)
- (void)setHudOverlay:(const uint8_t *)bgra width:(int)width height:(int)height rect:(NSRect)rect {
    if (!NSThread.isMainThread || _login || !_link->alive()) return;
#ifdef UR_FLASH_LAB
    if (_link->trial) return;
#endif
    // Reuse a non-active, GPU-idle slot from a 3-texture ring via replaceRegion:
    // whenever dimensions & format match, avoiding per-second Metal texture
    // allocations while remaining 100% free of CPU-GPU data races and never
    // blocking either the AppKit main thread or the video render queue.
    id<MTLTexture> tex=nil;
    int nextSlot=-1;
    NSRect nextRect=NSZeroRect;
    if (bgra && width>0 && height>0 && width<=4096 && height<=4096 &&
        std::isfinite(rect.origin.x) && std::isfinite(rect.origin.y) &&
        std::isfinite(rect.size.width) && std::isfinite(rect.size.height) &&
        rect.origin.x>=0 && rect.origin.y>=0 && rect.size.width>0 && rect.size.height>0 &&
        _hudPipeline && _layer.device) {
        const NSUInteger wantW=NSUInteger(width);
        const NSUInteger wantH=NSUInteger(height);
        int activeSlot=-1;
        {
            std::lock_guard lock(_mutex);
            activeSlot=_hudSlot;
        }
        int chosen=-1;
        for (int step=1;step<=kHudRingSize;++step) {
            const int candidate=(activeSlot>=0 ? (activeSlot+step) : (step-1))%kHudRingSize;
            if (candidate==activeSlot) continue;
            if ((*_hudInFlight)[size_t(candidate)].load(std::memory_order_acquire)==0) {
                chosen=candidate;
                break;
            }
        }
        if (chosen>=0) {
            id<MTLTexture> existing=_hudRing[chosen];
            if (existing && existing.width==wantW && existing.height==wantH &&
                existing.pixelFormat==MTLPixelFormatBGRA8Unorm) {
                tex=existing;
            } else {
                MTLTextureDescriptor *desc=[MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatBGRA8Unorm
                                                                                              width:wantW
                                                                                             height:wantH
                                                                                          mipmapped:NO];
                desc.storageMode=MTLStorageModeShared;
                desc.usage=MTLTextureUsageShaderRead;
                tex=[_layer.device newTextureWithDescriptor:desc];
                _hudRing[chosen]=tex;
            }
            if (tex) nextSlot=chosen;
        } else {
            // All ring slots are momentarily in flight on the GPU: allocate a
            // one-off immutable texture instead of waiting or racing.
            MTLTextureDescriptor *desc=[MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatBGRA8Unorm
                                                                                          width:wantW
                                                                                         height:wantH
                                                                                      mipmapped:NO];
            desc.storageMode=MTLStorageModeShared;
            desc.usage=MTLTextureUsageShaderRead;
            tex=[_layer.device newTextureWithDescriptor:desc];
        }
        if (tex) {
            [tex replaceRegion:MTLRegionMake2D(0,0,wantW,wantH)
                   mipmapLevel:0
                     withBytes:bgra
                   bytesPerRow:wantW*4u];
            nextRect=rect;
        }
    }
    bool presenceChanged=false;
    {
        std::lock_guard lock(_mutex);
        const bool hadTex=(_hudTexture!=nil);
        const bool hasTex=(tex!=nil);
        presenceChanged=(hadTex!=hasTex);
        _hudTexture=tex;
        _hudSlot=tex ? nextSlot : -1;
        _hudRect=nextRect;
#ifndef UR_RENDER_COMPARE
        if (_directFullscreen && (hasTex || hadTex) && _lastImage && !_latest)
            [self scheduleHudLocked:false];
#endif
    }
    if (!tex) {
        for (int i=0;i<kHudRingSize;++i) {
            if ((*_hudInFlight)[size_t(i)].load(std::memory_order_acquire)==0) _hudRing[i]=nil;
        }
    }
    if (presenceChanged && _hasLayout && !NSIsEmptyRect(_lastHole) && NSIsEmptyRect(_lastChrome)) {
        [self layout:_lastRect exclude:_lastHole chrome:_lastChrome];
    }
}
#endif

- (ur::LoginViewport::State)loginViewportState {
    if (!NSThread.isMainThread || !_login) return ur::LoginViewport::State::unavailable;
    NSWindow *window=_loginWindow;
    NSView *parent=_parent;
    const bool attached=window && parent && parent.window==window && _surface.window==window &&
        _surface.superview==parent && _surface.layer==_layer;
    const bool drawable=attached && !_surface.hiddenOrHasHiddenAncestor && !NSIsEmptyRect(_surface.visibleRect) &&
        (window.occlusionState&NSWindowOcclusionStateVisible);
    std::lock_guard lock(_mutex);
    return _loginViewport.state(ur::nowUS(),_login->visible() && _link->status()==ur::running,
                                attached,drawable && _visible);
}

- (BOOL)loginVisible { return [self loginViewportState]==ur::LoginViewport::State::visible; }
- (BOOL)loginLayoutPending { return [self loginViewportState]==ur::LoginViewport::State::pending; }

- (void)start {
#ifdef UR_RENDER_COMPARE
    return; // The renderer-only harness already supplies decoded buffers.
#else
    {
        std::lock_guard lock(_mutex);
        _streaming=true;
    }
    [self syncPromotionLock];
#endif
#ifdef UR_DESKTOP_AUDIO
    std::shared_ptr<ur::AudioOutMac> audio;
    {
        std::lock_guard lock(_mutex);
#ifdef UR_MAC_LOCKED_STREAM
        if (_link->lockedStream) _audio=std::make_shared<ur::AudioOutMac>();
#endif
        audio=_audio;
    }
    // Fail-soft: leaves active=false if no output device exists so video never fails.
    if (audio && _audioEnabled) (void)audio->start();
#endif
    auto link=_link;
    auto global=dispatch_get_global_queue(QOS_CLASS_USER_INTERACTIVE,0);
    _pulse=dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER,0,0,global);
    __weak dispatch_source_t weakPulse=_pulse;
    __block unsigned period=link->stats.heartbeatMs();
    auto still=_still;
    const auto first=still ? dispatch_time(DISPATCH_TIME_NOW,period*NSEC_PER_MSEC) : DISPATCH_TIME_NOW;
    dispatch_source_set_timer(_pulse,first,period*NSEC_PER_MSEC,5*NSEC_PER_MSEC);
    dispatch_source_set_event_handler(_pulse,^{
        if (!link->send(still && link->stats.enabled() ? still->heartbeat(ur::nowUS()) : ur::Packet{.kind=ur::ping})) return;
        // Keep a single heartbeat timer. Desktop reports request a period
        // that drifts relative to 1 s sampling and common Wi-Fi scan cycles.
        const auto next=link->stats.heartbeatMs();
        if (next==period) return;
        dispatch_source_t pulse=weakPulse;
        if (!pulse || dispatch_source_testcancel(pulse)) return;
        period=next;
        const auto interval=period*NSEC_PER_MSEC;
        dispatch_source_set_timer(pulse,dispatch_time(DISPATCH_TIME_NOW,interval),interval,2*NSEC_PER_MSEC);
    });
    dispatch_resume(_pulse);
    __weak URViewer *weakSelf=self;
    const bool isLogin=_login.has_value();
    dispatch_async(global,^{
        // Move the desktop timer's initial pulse here so it always precedes
        // the first video ACK on the same socket, including a static screen.
        if (still && link->stats.enabled() && !link->send(still->heartbeat(ur::nowUS()))) return;
#ifdef UR_DESKTOP_AUDIO
        ur::OnAudio onAudio;
        if (audio) {
            onAudio=[audio](const ur::Packet& pkt,const uint8_t *bytes,size_t size) {
                const uint32_t frames=static_cast<uint32_t>(size/(ur::audioChannels*sizeof(int16_t)));
                const bool disc=(pkt.sets[2]&ur::audioFlagDiscontinuity)!=0;
                audio->push(reinterpret_cast<const int16_t *>(bytes),frames,disc);
            };
        }
        ur::Decoder decoder(link,[weakSelf](ur::Image image,ur::Timing stamp,uint64_t index) {
            URViewer *viewer=weakSelf;
            if (viewer) [viewer publish:std::move(image) stamp:stamp seq:index];
        },still,std::move(onAudio),isLogin);
#else
        ur::Decoder decoder(link,[weakSelf](ur::Image image,ur::Timing stamp,uint64_t index) {
            URViewer *viewer=weakSelf;
            if (viewer) [viewer publish:std::move(image) stamp:stamp seq:index];
        },still,{},isLogin);
#endif
        decoder.run();
    });
}

#ifdef UR_FLASH_LAB
// AppKit reports occlusion for a window, not individual pixels. Verify the
// attached view and its layer separately. Never inspect other windows, require
// keyboard focus, or promote a background window to get an eligible sample.
- (BOOL)flashSurfaceVisible {
    NSWindow *window=_observedWindow;
    NSView *parent=_parent;
    if (!window || !parent || !NSApp || NSApp.isHidden || !window.isVisible ||
        window.isMiniaturized || !window.isOnActiveSpace || !(window.alphaValue>0) ||
        !(window.occlusionState&NSWindowOcclusionStateVisible) || !window.screen ||
        parent.window!=window || _surface.window!=window || _surface.superview!=parent ||
        _surface.hiddenOrHasHiddenAncestor || _surface.layer!=_layer || !_layer ||
        NSIsEmptyRect(_surface.visibleRect) || CGRectIsEmpty(_layer.bounds) ||
        !(_layer.drawableSize.width>0 && _layer.drawableSize.height>0)) return NO;
    for (NSView *v=_surface;v;v=v.superview) if (!(v.alphaValue>0)) return NO;
    for (CALayer *layer=_layer;layer;layer=layer.superlayer)
        if (layer.isHidden || !(layer.opacity>0)) return NO;
    const NSRect area=[_surface convertRect:_surface.visibleRect toView:nil];
    return NSIntersectsRect([window convertRectToScreen:area],window.screen.frame);
}

- (uint32_t)refreshFlashVisibility:(BOOL)notification {
    if (!NSThread.isMainThread || _login || !_link->trial || !_link->alive()) return 0;
    bool visible=false;
    @try { visible=[self flashSurfaceVisible]; }
    @catch (NSException *exception) { visible=false; }
    uint32_t result=0;
    {
        std::lock_guard lock(_mutex);
        if (!_link->alive()) return 0;
        // Keep every occlusion notification, even a hide/show pair between
        // polls. Also count transitions observed only by the synchronous check.
        if (notification || visible!=_visible) _flashVisibilityEpoch+=2u;
        _visible=visible;
        if (_visible) [self scheduleLocked:false];
        result=_flashVisibilityEpoch | uint32_t(_visible);
    }
#ifndef UR_RENDER_COMPARE
    [self updatePromotionLock];
#endif
    return result;
}

- (uint32_t)flashVisibility { return [self refreshFlashVisibility:NO]; }
#endif

#ifndef UR_RENDER_COMPARE
// Purely passive ProMotion 120 Hz refresh hint while a desktop viewer is
// visible and streaming. Frame submission stays immediate on _direct.
- (void)updatePromotionLock {
    if (!NSThread.isMainThread) return;
    bool active=false;
    {
        std::lock_guard lock(_mutex);
        active=_streaming && _visible && !_login && _link->alive();
    }
    if (@available(macOS 14.0, *)) {
        NSView *view=_parent;
        NSScreen *screen=(view && _surface.window) ? view.window.screen : nil;
        const NSInteger maxFps=screen ? screen.maximumFramesPerSecond : 0;
        if (!active || maxFps<120) {
            if (_promotionLink && !_promotionLink.paused) _promotionLink.paused=YES;
            return;
        }
        const float rate=std::min(120.f,float(maxFps));
        if (!_promotionLink) {
            URDisplayLinkProxy *proxy=[[URDisplayLinkProxy alloc] initWithTarget:self];
            _promotionLink=[view displayLinkWithTarget:proxy selector:@selector(tick:)];
            if (!_promotionLink) return;
            _promotionLink.preferredFrameRateRange=CAFrameRateRangeMake(rate,rate,rate);
            _promotionRate=rate;
            [_promotionLink addToRunLoop:NSRunLoop.mainRunLoop forMode:NSRunLoopCommonModes];
        } else {
            if (_promotionRate!=rate) {
                _promotionLink.preferredFrameRateRange=CAFrameRateRangeMake(rate,rate,rate);
                _promotionRate=rate;
            }
            if (_promotionLink.paused) _promotionLink.paused=NO;
        }
    }
}

- (void)syncPromotionLock {
    if (NSThread.isMainThread) [self updatePromotionLock];
    else {
        __weak URViewer *weakSelf=self;
        dispatch_async(dispatch_get_main_queue(),^{
            URViewer *viewer=weakSelf;
            if (viewer) [viewer updatePromotionLock];
        });
    }
}

- (void)screenChanged:(NSNotification*)note {
    [self syncPromotionLock];
    if (NSThread.isMainThread && _hasLayout && !_login) {
        NSView *parent=_parent;
        if (parent && parent.window && (parent.window.styleMask & NSWindowStyleMaskFullScreen)!=0)
            [self layout:_lastRect exclude:_lastHole chrome:_lastChrome];
    }
}
#endif

- (void)visibilityChanged:(NSNotification*)note {
#ifdef UR_FLASH_LAB
    if (_link->trial && !_login) {
        if (NSThread.isMainThread) (void)[self refreshFlashVisibility:YES];
        else dispatch_async(dispatch_get_main_queue(),^{ (void)[self refreshFlashVisibility:YES]; });
        return;
    }
#endif
    NSWindow *window=note.object;
    {
        std::lock_guard lock(_mutex);
        _visible=bool(window.occlusionState&NSWindowOcclusionStateVisible);
        [self scheduleLocked:false];
    }
#ifndef UR_RENDER_COMPARE
    [self syncPromotionLock];
#endif
}

- (void)restoreDeferredHudLocked {
#if !defined(UR_SYSTEM_LOGIN_ONLY) && !defined(UR_RENDER_COMPARE)
    bool isTrial=false;
#ifdef UR_FLASH_LAB
    isTrial=bool(_link->trial);
#endif
    if (_presentGate.takeDeferredHud() && bool(_lastImage) && !_login && !isTrial)
        _hudRedraw=true;
#else
    (void)_presentGate.takeDeferredHud();
#endif
}

- (void)completePresentTicket:(uint64_t)ticket fromGuard:(bool)fromGuard {
    if (!ticket) return;
    std::lock_guard lock(_mutex);
    if (!_presentGate.completePresent(ticket)) return;
    if (fromGuard) _link->stats.recordViewerGateGuardTimeout();
    [self restoreDeferredHudLocked];
    [self scheduleLocked:false];
}

// Acquire a drawable before choosing an image. If the compositor is busy,
// intermediate frames can be replaced while nextDrawable is waiting. Retry
// a transient nil result even if the remote desktop has since become static.
- (void)scheduleLocked:(bool)retry {
    const bool haveVideo=bool(_latest);
#if !defined(UR_SYSTEM_LOGIN_ONLY) && !defined(UR_RENDER_COMPARE)
    bool isTrial=false;
#ifdef UR_FLASH_LAB
    isTrial=bool(_link->trial);
#endif
    const bool haveHud=!haveVideo && _hudRedraw &&
        bool(_lastImage) && !_login && !isTrial;
#else
    const bool haveHud=false;
#endif
    if (_enqueued || !_visible || (!haveVideo && !haveHud) || !_link->alive()) return;
    if (haveVideo && !_presentGate.canSubmitVideo()) {
        _link->stats.recordViewerGateHeld();
        return;
    }
    if (haveHud && !_presentGate.canSubmitHud()) {
        if (!_presentGate.hudDeferred) _link->stats.recordViewerHudDeferred();
        _presentGate.deferHud();
        return;
    }
    if (retry) {
        if (!_retryScheduled) {
            _retryScheduled=true;
            const int64_t retryMs=_link->format.fps>=100 ? 4 : 8;
            __weak URViewer *weakSelf=self;
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW,retryMs*NSEC_PER_MSEC),_direct,^{
                URViewer *viewer=weakSelf;
                if (!viewer) return;
                std::lock_guard lock(viewer->_mutex);
                viewer->_retryScheduled=false;
                [viewer scheduleLocked:false];
            });
        }
        return;
    }
    _enqueued=true;
    dispatch_async(_direct,^{
        @autoreleasepool {
            if (!self->_link->alive()) return;
            const uint64_t t0=ur::nowUS();
            id<CAMetalDrawable> drawable=[self->_layer nextDrawable];
            self->_link->stats.recordViewerNextDrawableUS(ur::nowUS()-t0);
            [self draw:drawable];
        }
    });
}

- (void)publish:(ur::Image)image stamp:(ur::Timing)stamp seq:(uint64_t)seq {
    std::lock_guard lock(_mutex);
#ifdef UR_MAC_LOCKED_STREAM
    if (_link->lockedStream && _link->lockedStream->desktop() && !_link->lockedStream->desktopFrame(seq)) return;
    const bool highResolution=bool(_link->lockedStream);
#else
    const bool highResolution=false;
#endif
    if (seq<=_seq) { _link->stats.skip(); _link->stats.recordViewerDropOutOfOrder(); return; }
    if (_login) {
        if (!_link->alive()) return;
        using Action=ur::LoginVisibility::Action;
        const auto action=_login->decoded(seq,ur::loginDetail(image.get(),highResolution));
        if (action!=Action::draw) {
            _seq=seq;
            _latest.reset();
            if (action==Action::stop) _link->stop(ur::blankLogin);
            if (action==Action::startDeadline) {
                // An idle lock screen may produce only a single blank frame.
                __weak URViewer *weakSelf=self;
                dispatch_after(dispatch_time(DISPATCH_TIME_NOW,3*NSEC_PER_SEC),
                    dispatch_get_global_queue(QOS_CLASS_USER_INITIATED,0),^{
                    URViewer *viewer=weakSelf;
                    if (!viewer) return;
                    std::lock_guard guard(viewer->_mutex);
                    if (viewer->_login && viewer->_login->expire(seq)) viewer->_link->stop(ur::blankLogin);
                });
            }
            return;
        }
    }
    if (_latest) {
        _link->stats.skip();
        _link->stats.recordViewerDropOverwrite();
#ifdef UR_FLASH_LAB
        if (_link->trial) _link->trial->stats.count("skippedPresent");
#endif
    }
    _latest=std::move(image);
    _seq=seq;
    _timing=stamp;
#if !defined(UR_SYSTEM_LOGIN_ONLY) && !defined(UR_RENDER_COMPARE)
    if (!_login) _lastVideoUs=ur::nowUS();
#endif
    [self scheduleLocked:false];
}

- (void)draw:(id<CAMetalDrawable>)drawable {
    ur::Image image;
    ur::Timing stamp;
    uint64_t seq=0;
    uint64_t presentTicket=0;
    uint64_t guardTimeoutMs=0;
    bool fullscreenFill=false;
    bool hudOnly=false;
    bool hdr=false,login=false;
    id<MTLRenderPipelineState> pipe=nil;
#if !defined(UR_SYSTEM_LOGIN_ONLY)
    bool directFullscreen=false;
    id<MTLRenderPipelineState> hudPipe=nil;
    id<MTLTexture> hudTex=nil;
    int hudSlot=-1;
    std::shared_ptr<std::array<std::atomic<uint32_t>,kHudRingSize>> hudInFlight=_hudInFlight;
    NSRect hudRect=NSZeroRect;
    NSRect hudHole=NSZeroRect;
    CGSize boundsSize=CGSizeZero;
#endif
    auto link=_link;
#if !defined(UR_SYSTEM_LOGIN_ONLY)
    bool isTrial=false;
#ifdef UR_FLASH_LAB
    isTrial=bool(link->trial);
#endif
#endif
    {
        std::unique_lock lock(_mutex);
        _enqueued=false;
        login=_login.has_value();
        const bool haveLatest=bool(_latest);
#if !defined(UR_SYSTEM_LOGIN_ONLY) && !defined(UR_RENDER_COMPARE)
        const bool haveHudRedraw=!haveLatest && _hudRedraw &&
            bool(_lastImage) && !_login && !isTrial;
#else
        const bool haveHudRedraw=false;
#endif
        if (!_visible || (!haveLatest && !haveHudRedraw) || !link->alive()) return;
        if (haveLatest && !_presentGate.canSubmitVideo()) return;
        if (!haveLatest && haveHudRedraw && !_presentGate.canSubmitHud()) {
            _presentGate.deferHud();
            return;
        }
        if (!drawable) {
            link->stats.recordViewerNilDrawable();
            [self scheduleLocked:true];
            return;
        }
#if !defined(UR_SYSTEM_LOGIN_ONLY) && !defined(UR_RENDER_COMPARE)
        _hudDelay.clear();
#endif
        if (haveLatest) {
            image=std::move(_latest);
            stamp=_timing;
            seq=_seq;
            presentTicket=_presentGate.beginVideoPresent();
            guardTimeoutMs=_presentGate.guardTimeoutMs(link->format.fps);
#if !defined(UR_SYSTEM_LOGIN_ONLY) && !defined(UR_RENDER_COMPARE)
            if (!_login && !isTrial) _lastImage=image;
            _hudRedraw=false;
#endif
        } else {
#if !defined(UR_SYSTEM_LOGIN_ONLY) && !defined(UR_RENDER_COMPARE)
            image=_lastImage;
            _hudRedraw=false;
            hudOnly=true;
#endif
        }
        fullscreenFill=_fullscreenFill;
        hdr=_hdr;
        pipe=_pipeline;
#if !defined(UR_SYSTEM_LOGIN_ONLY)
        directFullscreen=_directFullscreen;
        hudPipe=_hudPipeline;
        hudTex=_hudTexture;
        if (hudTex && _hudSlot>=0 && _hudSlot<kHudRingSize && hudInFlight) {
            hudSlot=_hudSlot;
            (*hudInFlight)[size_t(hudSlot)].fetch_add(1,std::memory_order_acq_rel);
        }
        hudRect=_hudRect;
        hudHole=_hudHole;
        boundsSize=_boundsSize;
#endif
    }
    struct PresentTicketGuard {
        URViewer *viewer;
        uint64_t ticket;
        void dismiss() noexcept { ticket=0; }
        ~PresentTicketGuard() {
            if (ticket && viewer) [viewer completePresentTicket:ticket fromGuard:false];
        }
    } ticketGuard{self, presentTicket};
    auto raw=image.get();
    CVMetalTextureRef y=nullptr,uv=nullptr;
    auto make=[&](CVMetalTextureRef *dst,int plane,MTLPixelFormat type) {
        return !CVMetalTextureCacheCreateTextureFromImage(NULL,_cache,raw,NULL,type,
            CVPixelBufferGetWidthOfPlane(raw,plane),CVPixelBufferGetHeightOfPlane(raw,plane),
            plane,dst) && *dst;
    };
    id<MTLCommandBuffer> cb=[_commands commandBuffer];
    auto pass=[MTLRenderPassDescriptor renderPassDescriptor];
    // A resized CAMetalLayer can still have older drawables in flight.
    // Report the output texture only when this exact drawable is presented.
    id<MTLTexture> output=drawable.texture;
    pass.colorAttachments[0].texture=output;
    stamp.drawableWidth=uint32_t(output.width);
    stamp.drawableHeight=uint32_t(output.height);
    // Re-compute the aspect-preserving viewport against this exact drawable
    // texture so mid-resize drawables never draw out-of-bounds and pointer
    // mapping matches pointer.mjs mapPoint() identically.
    bool letterbox=false;
    MTLViewport viewport{};
    if (fullscreenFill) {
        const auto f=link->format;
        viewport=fullscreenViewport(stamp.drawableWidth,stamp.drawableHeight,f.width,f.height);
        letterbox=viewport.width<stamp.drawableWidth || viewport.height<stamp.drawableHeight;
    }
    if (letterbox) {
        pass.colorAttachments[0].loadAction=MTLLoadActionClear;
        pass.colorAttachments[0].clearColor=MTLClearColorMake(0.0,0.0,0.0,1.0);
    } else {
        pass.colorAttachments[0].loadAction=MTLLoadActionDontCare;
    }
    pass.colorAttachments[0].storeAction=MTLStoreActionStore;
    id<MTLRenderCommandEncoder> enc=[cb renderCommandEncoderWithDescriptor:pass];
    const MTLPixelFormat yFmt=hdr ? MTLPixelFormatR16Unorm : MTLPixelFormatR8Unorm;
    const MTLPixelFormat uvFmt=hdr ? MTLPixelFormatRG16Unorm : MTLPixelFormatRG8Unorm;
    if (!enc || !pipe || !make(&y,0,yFmt) || !make(&uv,1,uvFmt)) {
        if (y) CFRelease(y);
        if (uv) CFRelease(uv);
#if !defined(UR_SYSTEM_LOGIN_ONLY)
        if (hudSlot>=0 && hudInFlight)
            (*hudInFlight)[size_t(hudSlot)].fetch_sub(1,std::memory_order_release);
#endif
        [enc endEncoding];
        link->stop(ur::noRenderer);
        return;
    }
    if (letterbox) [enc setViewport:viewport];
    [enc setRenderPipelineState:pipe];
    [enc setFragmentTexture:CVMetalTextureGetTexture(y) atIndex:0];
    [enc setFragmentTexture:CVMetalTextureGetTexture(uv) atIndex:1];
    [enc drawPrimitives:MTLPrimitiveTypeTriangle vertexStart:0 vertexCount:3];
#if !defined(UR_SYSTEM_LOGIN_ONLY)
    if (directFullscreen && !login && !isTrial && hudTex && hudPipe &&
        !NSIsEmptyRect(hudHole) && !NSIsEmptyRect(hudRect) &&
        boundsSize.width>0 && boundsSize.height>0 && output.width>0 && output.height>0) {
        const double ow=double(output.width);
        const double oh=double(output.height);
        const double sx=ow/boundsSize.width;
        const double sy=oh/boundsSize.height;
        const double scale=0.5*(sx+sy);
        const double hx=hudRect.origin.x*sx;
        const double hy=hudRect.origin.y*sy;
        const double hw=hudRect.size.width*sx;
        const double hh=hudRect.size.height*sy;
        if (hw>0.0 && hh>0.0) {
            const HudUniform hudUniform={
                {
                    float(2.0*hx/ow-1.0),
                    float(1.0-2.0*hy/oh),
                    float(2.0*(hx+hw)/ow-1.0),
                    float(1.0-2.0*(hy+hh)/oh)
                },
                {float(hw),float(hh)},
                float(13.0*scale),
                hdr ? kHudWhiteNits : 0.0f
            };
            [enc setViewport:MTLViewport{0.0,0.0,ow,oh,0.0,1.0}];
            [enc setRenderPipelineState:hudPipe];
            [enc setVertexBytes:&hudUniform length:sizeof(hudUniform) atIndex:0];
            [enc setFragmentBytes:&hudUniform length:sizeof(hudUniform) atIndex:0];
            [enc setFragmentTexture:hudTex atIndex:0];
            [enc drawPrimitives:MTLPrimitiveTypeTriangle vertexStart:0 vertexCount:6];
        }
    }
#endif
    [enc endEncoding];
    if (!hudOnly) {
        stamp.submitted=ur::nowUS();
        __weak URViewer *weakSelf=self;
        [drawable addPresentedHandler:^(id<MTLDrawable> presented) {
            if (!link->alive()) return;
#ifdef UR_RENDER_COMPARE
            displayed(stamp.capture,presented.presentedTime);
#endif
            // Check before converting. Discarded drawables can lack a valid time.
            const uint64_t cbNowUS=ur::nowUS();
            const auto us=presented.presentedTime*1e6+0.5;
            const uint64_t shown=us>=1 && us<double(cbNowUS+1001) ? uint64_t(us) : 0;
            if (shown && shown>=stamp.decoded) {
                if (login) {
                    URViewer *viewer=weakSelf;
                    if (!viewer) return;
                    std::lock_guard lock(viewer->_mutex);
                    if (viewer->_login && viewer->_login->presented(seq)) link->ready();
                    return;
                }
#ifdef UR_MAC_LOCKED_STREAM
                if (link->lockedStream) link->lockedStream->ready(seq);
#endif
                if (cbNowUS>=shown) link->stats.recordViewerCbLagUS(cbNowUS-shown);
                link->stats.present(stamp,shown);
#ifdef UR_FLASH_LAB
                if (auto t=link->trial.get()) {
                    // Sample the decoded source of a confirmed, non-login Metal
                    // presentation. Stats selects the earliest shown time per ID,
                    // even when these callbacks arrive out of order.
                    double contrast=-1;
                    const auto marker=ur::flash::readPresentedScene(image.get(),contrast);
                    t->stats.presented(seq,stamp.capture,stamp.decoded,shown,marker,contrast);
                    t->stats.sample("drawableW",stamp.drawableWidth);
                    t->stats.sample("drawableH",stamp.drawableHeight);
                    if (shown>=stamp.submitted)
                        t->stats.sample("renderMs",(shown-stamp.submitted)/1000.0);
                }
#endif
                link->ready();
                if (presentTicket) {
                    URViewer *viewer=weakSelf;
                    if (viewer) [viewer completePresentTicket:presentTicket fromGuard:false];
                }
            } else {
                // A drawable can be discarded when the window is hidden between
                // commit and presentation. An idle desktop may never send another
                // frame. Retain just this one, unless superseded by a newer frame.
                URViewer *viewer=weakSelf;
                if (!viewer) return;
                std::lock_guard lock(viewer->_mutex);
                const bool superseded=(seq!=viewer->_seq);
                if (superseded) {
                    link->stats.skip();
                    link->stats.recordViewerDropDiscard();
                } else {
                    viewer->_latest=image;
                }
                const bool released=viewer->_presentGate.completePresent(presentTicket);
                if (superseded) {
                    if (released) {
                        [viewer restoreDeferredHudLocked];
                        [viewer scheduleLocked:false];
                    }
                } else {
                    [viewer scheduleLocked:true];
                }
            }
        }];
    }
    __weak URViewer *weakCompletedSelf=self;
    [cb addCompletedHandler:^(id<MTLCommandBuffer> command){
        (void)image;
#if !defined(UR_SYSTEM_LOGIN_ONLY)
        (void)hudTex;
        if (hudSlot>=0 && hudInFlight)
            (*hudInFlight)[size_t(hudSlot)].fetch_sub(1,std::memory_order_release);
#endif
        if (command.status==MTLCommandBufferStatusCompleted &&
            command.GPUEndTime>command.GPUStartTime && command.GPUStartTime>0) {
            const double gpuMs=(command.GPUEndTime-command.GPUStartTime)*1000.0;
            link->stats.recordViewerGpuUS(uint64_t(gpuMs*1000.0+0.5));
#ifdef UR_FLASH_LAB
            if (link->trial) link->trial->stats.sample("gpuMs",gpuMs);
#endif
        }
        CFRelease(y); CFRelease(uv);
        if (command.status==MTLCommandBufferStatusError) {
            link->stop(ur::noRenderer);
            URViewer *viewer=weakCompletedSelf;
            if (viewer) [viewer completePresentTicket:presentTicket fromGuard:false];
        }
    }];
    ticketGuard.dismiss();
    [cb presentDrawable:drawable];
    [cb commit];
    if (presentTicket) {
        __weak URViewer *weakGuardSelf=self;
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW,int64_t(guardTimeoutMs*NSEC_PER_MSEC)),_direct,^{
            URViewer *viewer=weakGuardSelf;
            if (!viewer || !link->alive()) return;
            [viewer completePresentTicket:presentTicket fromGuard:true];
        });
    }
    if (++_drawCount%60==0) CVMetalTextureCacheFlush(_cache,0);
}

- (void)setDisplaySync:(BOOL)enabled {
    _layer.displaySyncEnabled=enabled;
    bool wantThree=false;
    {
        std::lock_guard lock(_mutex);
        const bool nextSync=bool(enabled);
        const bool toggled=(_displaySyncEnabled!=nextSync);
        _displaySyncEnabled=nextSync;
        bool isTrial=false;
#ifdef UR_FLASH_LAB
        isTrial=bool(_link->trial);
#endif
        if (toggled) {
            const bool hadDeferredHud=_presentGate.hudDeferred;
            _presentGate.reset();
            _presentGate.setEnabled(!_displaySyncEnabled && !_login);
#if !defined(UR_SYSTEM_LOGIN_ONLY) && !defined(UR_RENDER_COMPARE)
            if (hadDeferredHud && bool(_lastImage) && !_login && !isTrial)
                _hudRedraw=true;
#else
            (void)hadDeferredHud;
#endif
            [self scheduleLocked:false];
        }
        wantThree=!enabled && _directFullscreen && !_login && !isTrial;
    }
    const NSUInteger wantDrawables=wantThree ? 3u : 2u;
    if (_layer.maximumDrawableCount!=wantDrawables) {
        [CATransaction begin];
        [CATransaction setDisableActions:YES];
        _layer.maximumDrawableCount=wantDrawables;
        [CATransaction commit];
    }
}

#ifdef UR_DESKTOP_SYNC_SAMPLE
// Sample the attached layer at report time. A request made by the UI may
// not have taken effect, and a detached layer has no state worth reporting.
- (NSNumber *)sampleDisplaySync {
    if (!NSThread.isMainThread || !_link->stats.enabled() || !_layer ||
        !_surface.window || _surface.layer!=_layer) return nil;
    return _layer.displaySyncEnabled ? @YES : @NO;
}
#endif

- (void)stop {
    _link->stop();
    if (_pulse) dispatch_source_cancel(_pulse);
    [NSNotificationCenter.defaultCenter removeObserver:self];
#ifdef UR_DESKTOP_AUDIO
    std::shared_ptr<ur::AudioOutMac> audio;
#endif
    {
        std::lock_guard lock(_mutex);
#ifndef UR_RENDER_COMPARE
        _streaming=false;
#endif
#ifdef UR_DESKTOP_AUDIO
        audio=std::move(_audio);
#endif
        _fullscreenFill=false;
        _directFullscreen=false;
        _presentGate.reset();
        _presentGate.setEnabled(false);
#if !defined(UR_SYSTEM_LOGIN_ONLY)
        _hudTexture=nil;
        _hudSlot=-1;
        _hudRect=NSZeroRect;
        _hudHole=NSZeroRect;
        _hudRedraw=false;
#ifndef UR_RENDER_COMPARE
        _lastImage.reset();
        _hudDelay.clear();
#endif
#endif
    }
#ifdef UR_DESKTOP_AUDIO
    if (audio) audio->stop();
#endif
#ifndef UR_RENDER_COMPARE
    auto teardown=^{
        self->_lastChrome=NSZeroRect;
        if (self->_promotionLink) {
            [self->_promotionLink invalidate];
            self->_promotionLink=nil;
        }
#if !defined(UR_SYSTEM_LOGIN_ONLY)
        for (int i=0;i<kHudRingSize;++i) self->_hudRing[i]=nil;
#endif
        [self->_surface removeFromSuperview];
    };
    if (NSThread.isMainThread) teardown();
    else dispatch_async(dispatch_get_main_queue(),teardown);
#else
    auto teardown=^{
        self->_lastChrome=NSZeroRect;
#if !defined(UR_SYSTEM_LOGIN_ONLY)
        for (int i=0;i<kHudRingSize;++i) self->_hudRing[i]=nil;
#endif
        [self->_surface removeFromSuperview];
    };
    if (NSThread.isMainThread) teardown();
    else dispatch_async(dispatch_get_main_queue(),teardown);
#endif
}
- (void)dealloc {
#ifndef UR_RENDER_COMPARE
    if (_promotionLink) {
        CADisplayLink *link=_promotionLink;
        _promotionLink=nil;
        if (NSThread.isMainThread) [link invalidate];
        else dispatch_async(dispatch_get_main_queue(),^{ [link invalidate]; });
    }
#endif
    if (_colorSpace) {
        CGColorSpaceRelease(_colorSpace);
        _colorSpace=nullptr;
    }
    if (_cache) CFRelease(_cache);
}
@end
