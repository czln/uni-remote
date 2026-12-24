#import <Metal/Metal.h>
#import <QuartzCore/QuartzCore.h>
#include "Decoder.hpp"
#include "Endpoints.hpp"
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

namespace {
// Viewer construction is restricted to the AppKit main thread. Keep only
// immutable resources across connections, never frames, layers or metrics.
id<MTLRenderPipelineState> videoPipeline(id<MTLDevice> device) {
    static id<MTLDevice> cachedDevice;
    static id<MTLRenderPipelineState> cachedPipeline;
    if (cachedDevice==device && cachedPipeline) return cachedPipeline;
    NSError *error=nil;
    id<MTLLibrary> library=[device newLibraryWithSource:kShader options:nil error:&error];
    if (!library) return nil;
    MTLRenderPipelineDescriptor *pipeline=[MTLRenderPipelineDescriptor new];
    pipeline.vertexFunction=[library newFunctionWithName:@"vs"];
    pipeline.fragmentFunction=[library newFunctionWithName:@"fs"];
    pipeline.colorAttachments[0].pixelFormat=MTLPixelFormatBGRA8Unorm;
    if (!pipeline.vertexFunction || !pipeline.fragmentFunction) return nil;
    id<MTLRenderPipelineState> result=[device newRenderPipelineStateWithDescriptor:pipeline error:&error];
    if (result) {
        cachedDevice=device;
        cachedPipeline=result;
    }
    return result;
}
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
    ur::Timing _timing;
    uint64_t _seq;
    dispatch_queue_t _direct;
    bool _enqueued,_visible,_retryScheduled;
}

- (instancetype)initWithLink:(ur::Link)link view:(NSView*)view {
    if (!(self=[super init]) || !NSThread.isMainThread || !view.window) return nil;
    _link=link;
    _parent=view;
    id<MTLDevice> device=MTLCreateSystemDefaultDevice();
    if (!device) return nil;
    _commands=[device newCommandQueue];
    _pipeline=videoPipeline(device);
    if (!_commands || !_pipeline ||
        CVMetalTextureCacheCreate(NULL,NULL,device,NULL,&_cache) || !_cache) return nil;
    _surface=[[URMetalSurface alloc] initWithFrame:view.bounds];
    _layer=[CAMetalLayer layer];
    _layer.device=device;
    _layer.pixelFormat=MTLPixelFormatBGRA8Unorm;
    _layer.displaySyncEnabled=NO;
    _layer.framebufferOnly=YES;
    _layer.opaque=YES;
    _layer.maximumDrawableCount=2;
    _direct=dispatch_queue_create("local.uniremote.present",
        dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL,QOS_CLASS_USER_INTERACTIVE,0));
    _surface.layer=_layer;
    _surface.wantsLayer=YES;
    [view addSubview:_surface positioned:NSWindowAbove relativeTo:nil];
    _visible=bool(view.window.occlusionState&NSWindowOcclusionStateVisible);
    [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(visibilityChanged:)
        name:NSWindowDidChangeOcclusionStateNotification object:view.window];
    [self layout:NSMakeRect(0,51,view.bounds.size.width,view.bounds.size.height-51) exclude:NSZeroRect];
    return self;
}

- (void)layout:(NSRect)rect exclude:(NSRect)hole {
    NSView *parent=_parent;
    if (!parent || !parent.window || !_link->alive() || NSIsEmptyRect(rect)) return;
    const auto f=_link->format;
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
    if (!parent.isFlipped) image.origin.y=parent.bounds.size.height-NSMaxY(image);
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    _surface.frame=image;
    const CGFloat scale=parent.window.backingScaleFactor;
    _layer.contentsScale=scale;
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

- (void)enableStillRecovery { _still=std::make_shared<ur::StillFeedback>(); }

- (void)start {
#ifdef UR_RENDER_COMPARE
    return; // The renderer-only harness already supplies decoded buffers.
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
        if (!link->send(still ? still->heartbeat(ur::nowUS()) : ur::Packet{.kind=ur::ping})) return;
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
    dispatch_async(global,^{
        // Move the desktop timer's initial pulse here so it always precedes
        // the first video ACK on the same socket, including a static screen.
        if (still && !link->send(still->heartbeat(ur::nowUS()))) return;
        ur::Decoder decoder(link,[weakSelf](ur::Image image,ur::Timing stamp,uint64_t index) {
            URViewer *viewer=weakSelf;
            if (viewer) [viewer publish:std::move(image) stamp:stamp seq:index];
        },still);
        decoder.run();
    });
}

// Acquire a drawable before choosing an image. If the compositor is busy,
// intermediate frames can be replaced while nextDrawable is waiting. Retry
// a transient nil result even if the remote desktop has since become static.
- (void)visibilityChanged:(NSNotification*)note {
    NSWindow *window=note.object;
    std::lock_guard lock(_mutex);
    _visible=bool(window.occlusionState&NSWindowOcclusionStateVisible);
    [self scheduleLocked:false];
}

- (void)scheduleLocked:(bool)retry {
    if (_enqueued || !_visible || !_latest || !_link->alive()) return;
    if (retry) {
        if (!_retryScheduled) {
            _retryScheduled=true;
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW,50*NSEC_PER_MSEC),_direct,^{
                std::lock_guard lock(self->_mutex);
                self->_retryScheduled=false;
                [self scheduleLocked:false];
            });
        }
        return;
    }
    _enqueued=true;
    dispatch_async(_direct,^{
        @autoreleasepool {
            if (!self->_link->alive()) return;
            [self draw:[self->_layer nextDrawable]];
        }
    });
}

- (void)publish:(ur::Image)image stamp:(ur::Timing)stamp seq:(uint64_t)seq {
    std::lock_guard lock(_mutex);
    if (seq<=_seq) { _link->stats.skip(); return; }
    if (_latest) _link->stats.skip();
    _latest=std::move(image);
    _seq=seq;
    _timing=stamp;
    [self scheduleLocked:false];
}

- (void)draw:(id<CAMetalDrawable>)drawable {
    ur::Image image;
    ur::Timing stamp;
    uint64_t seq;
    auto link=_link;
    {
        std::unique_lock lock(_mutex);
        _enqueued=false;
        if (!_visible || !_latest || !link->alive()) return;
        if (!drawable) { [self scheduleLocked:true]; return; }
        image=std::move(_latest);
        stamp=_timing;
        seq=_seq;
    }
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
    pass.colorAttachments[0].loadAction=MTLLoadActionDontCare;
    pass.colorAttachments[0].storeAction=MTLStoreActionStore;
    id<MTLRenderCommandEncoder> enc=[cb renderCommandEncoderWithDescriptor:pass];
    if (!enc || !make(&y,0,MTLPixelFormatR8Unorm) || !make(&uv,1,MTLPixelFormatRG8Unorm)) {
        if (y) CFRelease(y);
        if (uv) CFRelease(uv);
        [enc endEncoding];
        link->stop(ur::noRenderer);
        return;
    }
    [enc setRenderPipelineState:_pipeline];
    [enc setFragmentTexture:CVMetalTextureGetTexture(y) atIndex:0];
    [enc setFragmentTexture:CVMetalTextureGetTexture(uv) atIndex:1];
    [enc drawPrimitives:MTLPrimitiveTypeTriangle vertexStart:0 vertexCount:3];
    [enc endEncoding];
    stamp.submitted=ur::nowUS();
    __weak URViewer *weakSelf=self;
    [drawable addPresentedHandler:^(id<MTLDrawable> presented) {
        if (!link->alive()) return;
#ifdef UR_RENDER_COMPARE
        displayed(stamp.capture,presented.presentedTime);
#endif
        // Check before converting. Discarded drawables can lack a valid time.
        const auto us=presented.presentedTime*1e6+0.5;
        const uint64_t shown=us>=1 && us<double(ur::nowUS()+1001) ? uint64_t(us) : 0;
        if (shown && shown>=stamp.decoded) {
            link->stats.present(stamp,shown);
            link->ready();
        } else {
            // A drawable can be discarded when the window is hidden between
            // commit and presentation. An idle desktop may never send another
            // frame. Retain just this one, unless superseded by a newer frame.
            URViewer *viewer=weakSelf;
            if (!viewer) return;
            std::lock_guard lock(viewer->_mutex);
            if (seq!=viewer->_seq) { link->stats.skip(); return; }
            viewer->_latest=image;
            [viewer scheduleLocked:true];
        }
    }];
    [cb addCompletedHandler:^(id<MTLCommandBuffer> command){
        (void)image;
        CFRelease(y); CFRelease(uv);
        if (command.status==MTLCommandBufferStatusError) link->stop(ur::noRenderer);
    }];
    [cb presentDrawable:drawable];
    [cb commit];
}

- (void)setDisplaySync:(BOOL)enabled { _layer.displaySyncEnabled=enabled; }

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
    [_surface removeFromSuperview];
}
- (void)dealloc {
    if (_cache) CFRelease(_cache);
}
@end
