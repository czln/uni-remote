// Local benchmark only. Both streams are generated in this process; there
// is no device discovery, permission prompt, physical input or screen read.
#if !defined(UR_FIXTURE) || !defined(UR_RENDER_COMPARE) || defined(UR_WINDOW_FIXTURE) || defined(UR_SYSTEM_LOGIN_ONLY)
#error "The combined comparison requires the synthetic sender and renderer-only receiver"
#endif

#import <Cocoa/Cocoa.h>
#import <Metal/Metal.h>
#import <QuartzCore/CAMetalLayer.h>
#include <SDL.h>
#include <SDL_syswm.h>
#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <map>
#include <mutex>
#include <thread>
#include <vector>
#include "Decoder.hpp"
#include "Endpoints.hpp"
#include "Relay.hpp"

extern "C" bool startMoon(SDL_Window *,int,bool);
extern "C" void renderMoon(CVPixelBufferRef,uint64_t);
extern "C" void stopMoon();

@interface URViewer (CombinedProbe)
- (void)draw:(id<CAMetalDrawable>)drawable;
- (void)publish:(ur::Image)image stamp:(ur::Timing)stamp seq:(uint64_t)seq;
@end

namespace {
constexpr uint64_t duration=16'000'000, tail=400'000;
constexpr unsigned maxPending=16;
#ifdef UR_SUNSHINE_WINDOW
constexpr const char *encoder="sunshine";
#else
constexpr const char *encoder="uni";
#endif

struct Row {
    uint64_t capture,received,decoded,submitted,shown;
};
struct Trace {
    std::map<uint64_t,Row> frames;
    std::atomic<unsigned> pending{0}, peak{0}, decoded{0};
    std::atomic<bool> overflow{false};
    uint64_t origin=0;
    unsigned invalid=0,duplicates=0;
    bool badTime=false;
};

// The renderer callbacks carry only the original monotonic capture time.
// Detach before teardown, so late Metal callbacks cannot access a dead trial.
std::mutex traceLock;
Trace *active=nullptr;
std::atomic<uint64_t> texture{0};
std::atomic<bool> changed{false};
uint64_t sizeKey(uint32_t width,uint32_t height) {
    return (uint64_t(width)<<32)|height;
}

bool registerFrame(ur::Timing t) {
    std::lock_guard lock(traceLock);
    if (!active) return false;
    const auto now=ur::nowUS();
    if (t.capture<active->origin || t.received<t.capture || t.decoded<t.received || now<t.decoded ||
        t.input || active->frames.size()>=4096) {
        active->badTime=true;
        return false;
    }
    const auto inserted=active->frames.emplace(t.capture,Row{t.capture,t.received,t.decoded,now,0}).second;
    if (!inserted) active->badTime=true;
    return inserted;
}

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

bool visible(SDL_Window *window,NSView *view,NSNumber *screen,int w,int h) {
    int pixelsW=0,pixelsH=0;
    SDL_Metal_GetDrawableSize(window,&pixelsW,&pixelsH);
    auto win=view.window;
    auto monitor=win.screen;
    return SDL_GetWindowDisplayIndex(window)==0 && pixelsW==2*w && pixelsH==2*h &&
        win && monitor && !win.miniaturized && win.visible &&
        (win.occlusionState&NSWindowOcclusionStateVisible) &&
        [monitor.deviceDescription[@"NSScreenNumber"] isEqual:screen] &&
        NSContainsRect(monitor.visibleFrame,win.frame) &&
        NSEqualSizes(view.bounds.size,NSMakeSize(w,h));
}

int writeTrace(const Trace& trace,uint64_t end,size_t& frames) {
    std::vector<Row> rows;
    for (const auto& [capture,row]:trace.frames) {
        if (row.shown && row.shown<=end) rows.push_back(row);
    }
    std::sort(rows.begin(),rows.end(),[](const Row& a,const Row& b) {
        return a.shown!=b.shown ? a.shown<b.shown : a.capture<b.capture;
    });
    fprintf(stderr,"frames submitted=%zu shown=%zu invalid=%u duplicate=%u peakPending=%u\n",
            trace.frames.size(),rows.size(),trace.invalid,trace.duplicates,trace.peak.load());
    if (trace.overflow || trace.badTime || rows.empty() || rows.front().shown>=trace.origin+2'000'000 ||
        rows.back().shown<trace.origin+duration) {
        fprintf(stderr,"Missing coverage, overflow or invalid timing; no trace exported.\n");
        return 10;
    }
    frames=rows.size();
    puts("captureUs,receivedUs,decodedUs,submittedUs,shownUs");
    for (const auto& r:rows) {
        printf("%llu,%llu,%llu,%llu,%llu\n",r.capture-trace.origin,r.received-trace.origin,
               r.decoded-trace.origin,r.submitted-trace.origin,r.shown-trace.origin);
    }
    return fflush(stdout)==0 && !ferror(stdout) ? 0:11;
}
}

extern "C" void observeTexture(uint32_t width,uint32_t height) {
    const auto size=sizeKey(width,height);
    uint64_t first=0;
    if (!width || !height || (!texture.compare_exchange_strong(first,size) && first!=size)) changed=true;
}
extern "C" void displayed(uint64_t capture,double seconds) {
    std::lock_guard lock(traceLock);
    if (!active) return;
    auto it=active->frames.find(capture);
    if (it==active->frames.end()) { active->badTime=true; return; }
    // A zero time denotes an unpresented drawable. A later successful
    // callback for the same source is still eligible.
    if (!std::isfinite(seconds) || seconds<=0 || seconds>double(ur::nowUS()+1000)/1e6) {
        ++active->invalid;
        return;
    }
    auto& r=it->second;
    const auto when=uint64_t(seconds*1e6+0.5);
    if (when<r.submitted) { ++active->invalid; return; }
    if (r.shown) ++active->duplicates;
    if (!r.shown || when<r.shown) r.shown=when;
}

@interface URBenchmarkViewer : URViewer
@end
@implementation URBenchmarkViewer
- (void)draw:(id<CAMetalDrawable>)drawable {
    if (drawable) {
        id<MTLTexture> target=drawable.texture;
        observeTexture(uint32_t(target.width),uint32_t(target.height));
    }
    [super draw:drawable];
}
@end

namespace {
int trial(SDL_Window *window,bool moon,bool controlled,const ur::StreamFormat& format,int w,int h) {
    SDL_SysWMinfo wm;
    SDL_VERSION(&wm.version);
    if (!SDL_GetWindowWMInfo(window,&wm) || wm.subsystem!=SDL_SYSWM_COCOA) return 3;
    NSView *view=wm.info.cocoa.window.contentView;
    NSNumber *screen=view.window.screen.deviceDescription[@"NSScreenNumber"];
    if (!view || !screen) return 3;
    const auto waitUntil=ur::nowUS()+1'000'000;
    while (!visible(window,view,screen,w,h)) @autoreleasepool {
        if (!pump() || ur::nowUS()>waitUntil) {
            fprintf(stderr,"Window hidden, moved or missing the required 2x drawable.\n");
            return 4;
        }
    }

    const auto sender=std::make_shared<ur::Channel>(format);
    const auto receiver=std::make_shared<ur::Channel>(format);
    URHost *host=[[URHost alloc] initWithLink:sender display:1 authentication:NO];
    if (!host) return 5;
    URBenchmarkViewer *viewer=nil;
    if (moon) {
        if (!startMoon(window,format.fps,false)) { stopMoon(); return 5; }
    } else {
        viewer=[[URBenchmarkViewer alloc] initWithLink:receiver view:view];
        if (!viewer) return 5;
        [viewer layout:NSMakeRect(0,0,w,h) exclude:NSZeroRect];
        [viewer setDisplaySync:NO];
        [viewer start]; // UR_RENDER_COMPARE has no decoder or timer of its own.
    }
    const auto attrs=dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL,QOS_CLASS_USER_INTERACTIVE,0);
    const auto submit=dispatch_queue_create("local.uniremote.bench.submit",attrs);
    auto trace=std::make_shared<Trace>();
    // Never wait for the renderer on the VT output callback. Both arms get
    // the same serial submit boundary and the same finite failure threshold.
    const auto deliver=[trace,receiver,submit,viewer,moon](ur::Image image,ur::Timing timing,uint64_t seq) {
        ++trace->decoded;
        const unsigned count=trace->pending.fetch_add(1)+1;
        if (count>maxPending) {
            --trace->pending;
            trace->overflow=true;
            receiver->stop(ur::stalled);
            return;
        }
        unsigned previous=trace->peak.load();
        while (previous<count && !trace->peak.compare_exchange_weak(previous,count)) {}
        // Explicit locals avoid retaining a pointer to the decoder's lambda.
        auto state=trace;
        auto link=receiver;
        URBenchmarkViewer *front=viewer;
        const bool useMoon=moon;
        dispatch_async(submit,^{
            @autoreleasepool {
                if (link->alive() && registerFrame(timing)) {
                    if (useMoon) renderMoon(image.get(),timing.capture);
                    else [front publish:image stamp:timing seq:seq];
                }
                --state->pending;
            }
        });
    };

    const int hostPeer=sender->openPair();
    const int viewerPeer=receiver->openPair();
    bench::Relay relay;
    std::thread readThread;
    int result=0;
    auto origin=uint64_t(0);
    if (!submit || hostPeer<0 || viewerPeer<0) result=6;
    if (!result) {
        fprintf(stderr,"encoder=%s renderer=%s link=%s input=%dx%d fps=%d kbps=%d "
                "SDL=%dx%d panelMax=%ld durationUs=%llu tailUs=%llu\n",
                encoder,moon?"moonlight":"uni",controlled?"controlled":"normal",
                format.width,format.height,format.fps,format.kbps,2*w,2*h,
                (long)view.window.screen.maximumFramesPerSecond,duration,tail);
        readThread=std::thread([receiver,deliver] {
            @autoreleasepool {
                ur::Decoder decoder(receiver,deliver);
                decoder.run();
            }
        });
        {
            std::lock_guard lock(traceLock);
            active=trace.get();
            origin=trace->origin=ur::nowUS();
        }
        if (!relay.start(hostPeer,viewerPeer,origin,controlled)) result=7;
        else [host start];
    }
    auto nextCheck=origin, nextPulse=origin;
    const auto end=origin+duration+tail;
    while (!result && ur::nowUS()<end) @autoreleasepool {
        if (!pump()) result=130;
        else if (relay.failed() || !sender->alive() || !receiver->alive() || trace->overflow) result=7;
        else if (ur::nowUS()>=nextCheck) {
            if (changed || !visible(window,view,screen,w,h)) result=8;
            nextCheck=ur::nowUS()+100'000;
        }
        // UR_RENDER_COMPARE suppresses the default viewer timer. A plain
        // heartbeat also wakes host.pump() if an asynchronous VT error occurs.
        if (!result && ur::nowUS()>=nextPulse) {
            if (!receiver->send({.kind=ur::ping})) result=7;
            nextPulse=ur::nowUS()+211'000;
        }
    }
    if (!result && (relay.failed() || !sender->alive() || !receiver->alive() || trace->overflow)) result=7;
    if (!result && (!visible(window,view,screen,w,h) || texture!=sizeKey(2*w,2*h) || changed)) result=8;
    if (result) fprintf(stderr,"Trial failed code=%d host=%d viewer=%d overflow=%d changed=%d\n",
                       result,sender->status(),receiver->status(),int(trace->overflow.load()),int(changed.load()));

    relay.stop();
    [host stop];
    receiver->stop();
    if (readThread.joinable()) readThread.join(); // VT callbacks have finished.
    if (hostPeer>=0) close(hostPeer);
    if (viewerPeer>=0) close(viewerPeer);
    // An SDL drawable acquisition may need the main run loop to progress.
    // Never destroy a renderer below a queued submission.
    const auto cleanupDeadline=ur::nowUS()+2'000'000;
    while (trace->pending) @autoreleasepool {
        if (!pump() && !result) result=130;
        if (ur::nowUS()>cleanupDeadline) {
            fprintf(stderr,"Renderer did not drain before shutdown.\n");
            _exit(9);
        }
    }
    if (moon) stopMoon();
    else [viewer stop];
    {
        std::lock_guard lock(traceLock);
        active=nullptr;
    }
    if (!result && changed) result=8;
    if (result) return result;
    fprintf(stderr,"Verified Metal drawable %dx%d\n",2*w,2*h);
    size_t frames=0;
    result=writeTrace(*trace,end,frames);
    if (!result) fprintf(stderr,"\nCOMBINED encoder=%s renderer=%s scenario=%s profile=%s fps=%d "
                         "drawable=%dx%d decoded=%u frames=%zu\n",encoder,moon?"moonlight":"uni",
                         controlled?"controlled":"normal",format.width==3840?"4k":"1600",format.fps,
                         2*w,2*h,trace->decoded.load(),frames);
    return result;
}
}

int main(int argc,char **argv) {
    @autoreleasepool {
        if (argc!=5) return 64;
        const bool moon=!strcmp(argv[1],"moonlight"),controlled=!strcmp(argv[2],"controlled");
        const bool high=!strcmp(argv[3],"120"),wide=!strcmp(argv[4],"4k");
        if ((!moon && strcmp(argv[1],"uni")) || (!controlled && strcmp(argv[2],"normal")) ||
            (!high && strcmp(argv[3],"60")) || (!wide && strcmp(argv[4],"1600"))) return 64;
        if (setenv("UR_CONSTANT_TARGET","1",1) || setenv("UR_MOTION","1",1) ||
            unsetenv("UR_SINGLE_FRAME") || unsetenv("UR_DROP_FIRST") || unsetenv("UR_DROP_DECODE")) return 65;
        const ur::StreamFormat format{wide?3840:2560,wide?2160:1600,high?120:60,
            wide?(high?100000:60000):(high?60000:40000),true};
        constexpr int w=1280;
        const int h=wide?720:800;
        alarm(32);
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
        SDL_SetHint(SDL_HINT_MAC_BACKGROUND_APP,"1");
        SDL_SetHint("SDL_WINDOW_ACTIVATE_WHEN_SHOWN","0");
        if (SDL_Init(SDL_INIT_VIDEO)!=0) return 1;
        [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
        SDL_Rect bounds;
        if (SDL_GetDisplayUsableBounds(0,&bounds)!=0 || bounds.w<w || bounds.h<h) {
            fprintf(stderr,"Required 1280-point test window does not fit.\n");
            SDL_Quit();
            return 2;
        }
        auto window=SDL_CreateWindow("Uni Remote · 原生链路对照",
            bounds.x+(bounds.w-w)/2,bounds.y+(bounds.h-h)/2,w,h,
            SDL_WINDOW_ALLOW_HIGHDPI|SDL_WINDOW_METAL|SDL_WINDOW_ALWAYS_ON_TOP|SDL_WINDOW_BORDERLESS);
        if (!window) { SDL_Quit(); return 2; }
        const int result=trial(window,moon,controlled,format,w,h);
        SDL_DestroyWindow(window);
        SDL_Quit();
        alarm(0);
        return result;
    }
}
