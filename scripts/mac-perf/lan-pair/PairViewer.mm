// Synthetic LAN comparison only. The parent owns the authenticated TLS
// session. This child has one inherited video stream and an output protocol.
#if !defined(UR_LAN_RECEIVER) || !defined(UR_RENDER_COMPARE) || defined(UR_FIXTURE) || defined(UR_WINDOW_FIXTURE) || defined(UR_SYSTEM_LOGIN_ONLY)
#error "Build the receiver-only benchmark with its dedicated build.sh"
#endif
#import <Cocoa/Cocoa.h>
#import <Metal/Metal.h>
#import <QuartzCore/CAMetalLayer.h>
#include <SDL.h>
#include <SDL_syswm.h>
#include <cmath>
#include <cstdio>
#include <thread>
#include "Decoder.hpp"
#include "Endpoints.hpp"
#include "PairProfiles.hpp"

extern "C" bool startMoon(SDL_Window *,int,bool);
extern "C" void renderMoon(CVPixelBufferRef,uint64_t);
extern "C" void stopMoon();

@interface URViewer (PairProbe)
- (void)draw:(id<CAMetalDrawable>)drawable;
- (void)publish:(ur::Image)image stamp:(ur::Timing)stamp seq:(uint64_t)seq;
@end

namespace {
using pairbench::Options;
constexpr unsigned maxPending=16;
constexpr uint64_t second=1'000'000,markPeriod=193'000,tail=400'000;
struct Frame {
    uint64_t seq=0;
    ur::Timing timing;
};
// With display sync off, the pinned Moonlight renderer obtains and renders
// the drawable synchronously. Only the presentation callback is asynchronous.
thread_local Frame *drawing=nullptr;
struct Trial {
    const ur::Link link;
    const Options options;
    std::array<Frame,64> inFlight{};
    std::atomic<unsigned> pending{0};
    std::atomic<uint64_t> lastShown{0};
    std::atomic<bool> invalid{false};
    bool matches(uint32_t w,uint32_t h) const {
        return w==2*Options::width && h==uint32_t(2*options.height());
    }
    void fail() { invalid=true; link->stop(ur::noRenderer); }
};
std::mutex callbacks;
Trial *active=nullptr; // Protected by callbacks, detached before destruction.

bool pump() {
    SDL_Event event;
    while (SDL_PollEvent(&event)) {
        if (event.type==SDL_QUIT || event.type==SDL_RENDER_DEVICE_RESET ||
            (event.type==SDL_WINDOWEVENT && event.window.event==SDL_WINDOWEVENT_CLOSE)) return false;
    }
    [NSRunLoop.currentRunLoop runMode:NSDefaultRunLoopMode
        beforeDate:[NSDate dateWithTimeIntervalSinceNow:0.002]];
    return true;
}
bool visible(SDL_Window *window,NSView *view,NSNumber *screen,const Options& opt) {
    int pixelsW=0,pixelsH=0;
    SDL_Metal_GetDrawableSize(window,&pixelsW,&pixelsH);
    NSWindow *win=view.window;
    NSScreen *monitor=win.screen;
    return win && monitor && !win.miniaturized && win.visible && win.ignoresMouseEvents &&
        (win.occlusionState&NSWindowOcclusionStateVisible) && win.backingScaleFactor==2 &&
        SDL_GetWindowDisplayIndex(window)==0 && pixelsW==2*opt.width && pixelsH==2*opt.height() &&
        [monitor.deviceDescription[@"NSScreenNumber"] isEqual:screen] &&
        NSContainsRect(monitor.visibleFrame,win.frame) &&
        NSEqualSizes(view.bounds.size,NSMakeSize(opt.width,opt.height()));
}
}

extern "C" void observeTexture(uint32_t width,uint32_t height) {
    std::lock_guard lock(callbacks);
    if (!active) return;
    if (!active->matches(width,height)) { active->fail(); return; }
    if (!active->options.moon) return;
    if (!drawing || drawing->timing.submitted) { active->fail(); return; }
    auto& slot=active->inFlight[drawing->seq%active->inFlight.size()];
    if (slot.seq) { active->fail(); return; }
    // This is entry to Moonlight's renderFrameIntoDrawable, after drawable
    // acquisition. Uni takes its own timestamp just before command submission.
    drawing->timing.submitted=ur::nowUS();
    drawing->timing.drawableWidth=width;
    drawing->timing.drawableHeight=height;
    slot=*drawing;
}

extern "C" void displayed(uint64_t id,double seconds) {
    std::lock_guard lock(callbacks);
    if (!active || !active->link->alive()) return;
    const auto link=active->link;
    const auto us=seconds*1e6+0.5;
    const uint64_t now=ur::nowUS();
    const uint64_t shown=std::isfinite(us) && us>=1 && us<double(now+1001) ? uint64_t(us) : 0;
    if (active->options.moon) {
        auto& slot=active->inFlight[id%active->inFlight.size()];
        if (!id || slot.seq!=id) return; // Ignore duplicate callbacks.
        const auto t=slot.timing;
        slot={};
        if (!shown || shown<t.submitted) { link->stats.skip(); return; }
        link->stats.present(t,shown);
        link->ready();
    }
    // Uni already records the timing and marks ready in its own handler.
    // Never double count it or compare a remote capture to the local clock.
    if (shown && shown>active->lastShown.load()) active->lastShown=shown;
}

@interface URPairViewer : URViewer
@end
@implementation URPairViewer
- (void)draw:(id<CAMetalDrawable>)drawable {
    if (drawable) {
        id<MTLTexture> texture=drawable.texture;
        observeTexture(uint32_t(texture.width),uint32_t(texture.height));
    }
    [super draw:drawable];
}
@end

namespace {
ur::Display deliverTo(const std::shared_ptr<Trial>& trial,URPairViewer *viewer) {
    const auto attr=dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL,QOS_CLASS_USER_INTERACTIVE,0);
    const auto queue=dispatch_queue_create("local.uniremote.pair.submit",attr);
    return [trial,viewer,queue](ur::Image image,ur::Timing timing,uint64_t seq) {
        // Both arms get the same finite queue. No drawable acquisition or
        // waiting for GPU completion on the VideoToolbox output callback.
        if (trial->pending.fetch_add(1)>=maxPending) {
            --trial->pending;
            trial->link->stop(ur::stalled);
            return;
        }
        auto state=trial;
        URPairViewer *front=viewer;
        dispatch_async(queue,^{
            @autoreleasepool {
                if (state->link->alive()) {
                    if (state->options.moon) {
                        Frame frame{seq,timing};
                        drawing=&frame;
                        renderMoon(image.get(),seq);
                        drawing=nullptr;
                        if (!frame.timing.submitted) state->link->stats.skip();
                    } else [front publish:image stamp:timing seq:seq];
                }
                --state->pending;
            }
        });
    };
}

bool sample(Trial& trial) {
    NSDictionary *values=trial.link->stats.report(false);
    // Only desktop metrics. No packet, image, clock reading or event content.
    if (![values[@"drawableWidth"] isEqual:@(2*Options::width)] ||
        ![values[@"drawableHeight"] isEqual:@(2*trial.options.height())] ||
        ![values[@"frames"] unsignedLongLongValue] || ![NSJSONSerialization isValidJSONObject:values]) return false;
    NSData *data=[NSJSONSerialization dataWithJSONObject:values options:0 error:nil];
    if (!data.length || data.length>4096) return false;
    return printf("SAMPLE %.*s\n",int(data.length),static_cast<const char*>(data.bytes))>0 && !fflush(stdout);
}

int measure(SDL_Window *window,NSView *view,NSNumber *screen,Trial& trial,uint64_t pulse) {
    const auto& opt=trial.options;
    const auto link=trial.link;
    uint64_t check=0,nextSample=0,nextMark=0,finish=0;
    const auto firstDeadline=ur::nowUS()+8*second;
    unsigned samples=0;
    for (;;) @autoreleasepool {
        if (!pump()) return 130;
        uint64_t now=ur::nowUS();
        if (!link->alive() || trial.invalid) return 7;
        if (now>=check || (finish && now>=finish)) {
            if (!visible(window,view,screen,opt)) return 8;
            check=now+100'000;
        }
        if (finish && now>=finish) return 0;
        if (now>=pulse) {
            if (!link->send({.kind=ur::ping})) return 7;
            pulse=ur::nowUS()+link->stats.heartbeatMs()*1000ULL;
        }
        const auto shown=trial.lastShown.load();
        if (!nextSample) {
            if (now>=firstDeadline) return 9;
            if (!shown || link->status()!=ur::running) continue;
            if (!visible(window,view,screen,opt)) return 8;
            if (puts("READY")==EOF || fflush(stdout)) return 10;
            now=ur::nowUS();
            nextSample=now+second;
            nextMark=now+markPeriod;
        }
        if (now>shown+2*second) return 9;
        if (finish) continue;
        if (now>=nextMark) {
            const uint32_t marker=link->stats.beginInput();
            if (!marker || printf("MARK %u\n",marker)<0 || fflush(stdout)) return 10;
            nextMark=now+markPeriod;
        }
        if (now>=nextSample) {
            if (now-nextSample>250'000 || !visible(window,view,screen,opt) || !sample(trial)) return 11;
            nextSample+=second;
            if (++samples==opt.seconds) finish=ur::nowUS()+tail;
        }
    }
}

int run(SDL_Window *window,const Options& opt,const ur::Link& link) {
    SDL_SysWMinfo wm;
    SDL_VERSION(&wm.version);
    if (!SDL_GetWindowWMInfo(window,&wm) || wm.subsystem!=SDL_SYSWM_COCOA) return 3;
    NSWindow *win=wm.info.cocoa.window;
    NSView *view=win.contentView;
    if (!win || !view) return 3;
    // SDL2's normal show path can make the window key. Order the hidden
    // Cocoa window directly so the user keeps focus and all mouse events.
    win.ignoresMouseEvents=YES;
    [win orderFrontRegardless];
    NSNumber *screen=win.screen.deviceDescription[@"NSScreenNumber"];
    const auto waitUntil=ur::nowUS()+second;
    while (!screen || !visible(window,view,screen,opt)) @autoreleasepool {
        if (!pump() || ur::nowUS()>=waitUntil) return 4;
        if (!screen) screen=win.screen.deviceDescription[@"NSScreenNumber"];
    }
    URPairViewer *viewer=nil;
    if (opt.moon) {
        if (!startMoon(window,opt.format.fps,false)) { stopMoon(); return 5; }
    } else {
        viewer=[[URPairViewer alloc] initWithLink:link view:view];
        if (!viewer) return 5;
        [viewer layout:NSMakeRect(0,0,opt.width,opt.height()) exclude:NSZeroRect];
        [viewer setDisplaySync:NO];
        [viewer start]; // UR_RENDER_COMPARE disables its own decoder and timer.
    }
    // First pulse precedes even the first decoder ACK. Continue at 500 ms
    // until the first desktop report switches Metrics to its 211 ms period.
    if (!link->send({.kind=ur::ping})) {
        if (opt.moon) stopMoon();
        else [viewer stop];
        return 7;
    }
    const auto pulse=ur::nowUS()+link->stats.heartbeatMs()*1000ULL;
    auto trial=std::make_shared<Trial>(link,opt);
    {
        std::lock_guard lock(callbacks);
        active=trial.get();
    }
    const auto deliver=deliverTo(trial,viewer);
    std::thread reader([link,deliver]{
        @autoreleasepool {
            ur::Decoder decoder(link,deliver);
            decoder.run();
        }
    });
    int status=measure(window,view,screen,*trial,pulse);
    link->stop();
    reader.join(); // Decoder drains all asynchronous VT completions.
    if (!status && link->status()!=ur::stopped) status=7;
    const auto deadline=ur::nowUS()+2*second;
    while (trial->pending) @autoreleasepool {
        if (!pump()) status=130;
        if (ur::nowUS()>=deadline) _exit(12);
    }
    if (opt.moon) stopMoon();
    else [viewer stop];
    {
        std::lock_guard lock(callbacks);
        active=nullptr;
    }
    if (!status && trial->invalid) status=8;
    return status;
}
}

int main(int argc,char **argv) {
    @autoreleasepool {
        Options opt;
        if (argc!=4 || !pairbench::parse(opt,argv[1],argv[2],argv[3])) return 64;
        alarm(opt.seconds+16);
        const auto link=std::make_shared<ur::Channel>(opt.format);
        if (!link->adoptReceiver()) return 65;
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
        SDL_SetHint(SDL_HINT_MAC_BACKGROUND_APP,"1");
        SDL_SetHint("SDL_WINDOW_ACTIVATE_WHEN_SHOWN","0");
        if (SDL_Init(SDL_INIT_VIDEO)!=0) return 1;
        [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
        SDL_Rect bounds;
        const int w=opt.width,h=opt.height();
        if (SDL_GetDisplayUsableBounds(0,&bounds)!=0 || bounds.w<w || bounds.h<h) {
            SDL_Quit();
            return 2;
        }
        auto window=SDL_CreateWindow("Uni Remote · 双机原生对照",
            bounds.x+(bounds.w-w)/2,bounds.y+(bounds.h-h)/2,w,h,
            SDL_WINDOW_ALLOW_HIGHDPI|SDL_WINDOW_METAL|SDL_WINDOW_ALWAYS_ON_TOP|SDL_WINDOW_BORDERLESS|SDL_WINDOW_HIDDEN);
        if (!window) { SDL_Quit(); return 2; }
        const int status=run(window,opt,link);
        SDL_DestroyWindow(window);
        SDL_Quit();
        if (status) {
            fprintf(stderr,"PairViewer failed code=%d channel=%d\n",status,link->status());
            return status;
        }
        if (puts("DONE")==EOF || fflush(stdout)) return 10;
        alarm(0);
        return 0;
    }
}
