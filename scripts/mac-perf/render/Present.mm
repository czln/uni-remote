#import <Cocoa/Cocoa.h>
#import <Metal/Metal.h>
#import <QuartzCore/CAMetalLayer.h>
#include <SDL.h>
#include <SDL_syswm.h>
#include <mach/mach_time.h>
#include <atomic>
#include <cmath>
#include <mutex>
#include <vector>
#include "Pattern.hpp"
#include "Decoder.hpp"
#include "Endpoints.hpp"
extern "C" bool startMoon(SDL_Window *window,int fps,bool sync);
extern "C" void renderMoon(CVPixelBufferRef image,uint64_t index);
extern "C" void stopMoon();

@interface URViewer (Benchmark)
- (void)draw:(id<CAMetalDrawable>)drawable;
- (void)publish:(ur::Image)image stamp:(ur::Timing)stamp seq:(uint64_t)seq;
@end
namespace {
struct Sample { uint64_t due=0, start=0, shown=0; };
std::mutex mutex;
std::vector<Sample> samples;
std::atomic<bool> done(false);
std::atomic<uint64_t> textureSize(0);
std::atomic<bool> changed(false);
uint64_t sizeKey(uint32_t w,uint32_t h) { return (uint64_t(w)<<32)|h; }
}

// Compare the actual render targets, not just the configured size of the
// NSWindow. The code under test and the pinned upstream sources are untouched.
extern "C" void observeTexture(uint32_t width,uint32_t height) {
    const auto key=sizeKey(width,height);
    uint64_t first=textureSize.load(std::memory_order_relaxed);
    if (!first && textureSize.compare_exchange_strong(first,key)) return;
    if (first!=key) changed=true;
}

@interface URBenchmarkViewer : URViewer
@end
@implementation URBenchmarkViewer
- (void)draw:(id<CAMetalDrawable>)drawable {
    if (drawable) {
        id<MTLTexture> texture=drawable.texture;
        observeTexture(uint32_t(texture.width),uint32_t(texture.height));
    }
    [super draw:drawable];
}
@end

extern "C" void displayed(uint64_t index,double time) {
    if (time<=0 || time>ur::nowUS()/1000000.0+0.001) return;
    std::lock_guard guard(mutex);
    auto &s=samples.at(index);
    uint64_t shown=(uint64_t)(time*1000000.0+0.5);
    if (shown>=s.start && s.start) s.shown=shown;
}

int main(int argc,char **argv) {
    @autoreleasepool {
        const bool retina=argc==7 && !strcmp(argv[6],"--retina");
        if (!retina && argc!=6) return 64;
        bool moon=!strcmp(argv[1],"moonlight"),sync=!strcmp(argv[2],"sync");
        int width=atoi(argv[3]),fps=atoi(argv[4]),seconds=atoi(argv[5]);
        const int height=retina ? (width==3024?1964:1600) : (width==3840?2160:1440);
        if ((!moon && strcmp(argv[1],"uni")) || (!sync && strcmp(argv[2],"direct")) ||
            (width!=2560 && width!=(retina?3024:3840)) || (fps!=60 && fps!=120) ||
            (retina && sync) || seconds<3 || seconds>30) return 64;
        alarm(seconds+15);
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
        SDL_SetHint(SDL_HINT_MAC_BACKGROUND_APP,"1");
        SDL_SetHint("SDL_WINDOW_ACTIVATE_WHEN_SHOWN","0");
        if (SDL_Init(SDL_INIT_VIDEO)!=0) return 1;
        [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
        SDL_Rect bounds;
        if (SDL_GetDisplayUsableBounds(0,&bounds)!=0) return 2;
        const int w=retina?1280:(getenv("UR_BIG")?1152:640);
        const int h=retina ? int(std::lround(double(w)*height/width)) : w*9/16;
        if (retina && (bounds.w<w || bounds.h<h)) {
            fprintf(stderr,"Insufficient usable workspace for %d x %d pt, refusing to rescale.\n",w,h);
            return 8;
        }
        const auto x=bounds.x+(retina?(bounds.w-w)/2:bounds.w-w-20);
        const auto y=bounds.y+(retina?(bounds.h-h)/2:bounds.h-h-40);
        auto window=SDL_CreateWindow("Uni Remote · Metal 呈现对照",x,y,w,h,
            SDL_WINDOW_ALLOW_HIGHDPI|SDL_WINDOW_METAL|SDL_WINDOW_ALWAYS_ON_TOP|
            (retina?SDL_WINDOW_BORDERLESS:0));
        if (!window) { fprintf(stderr,"%s\n",SDL_GetError()); return 2; }
        SDL_SysWMinfo wm;
        SDL_VERSION(&wm.version);
        if (!SDL_GetWindowWMInfo(window,&wm) || wm.subsystem!=SDL_SYSWM_COCOA) return 3;
        auto view=wm.info.cocoa.window.contentView;
        if (!view) return 4;
        int pixelsW=0,pixelsH=0;
        SDL_Metal_GetDrawableSize(window,&pixelsW,&pixelsH);
        fprintf(stderr,"Drawable %dx%d, panel max %ld Hz\n",pixelsW,pixelsH,(long)view.window.screen.maximumFramesPerSecond);
        if (retina && (pixelsW!=2*w || pixelsH!=2*h || SDL_GetWindowDisplayIndex(window)!=0)) {
            fprintf(stderr,"Expected a 2x drawable on display 0, refusing a mismatched comparison.\n");
            return 8;
        }
        auto link=std::make_shared<ur::Channel>(ur::StreamFormat{width,height,fps,60000,true});
        URViewer *viewer=nil;
        int fd=-1;
        if (moon) {
            if (!startMoon(window,fps,sync)) return 5;
        } else {
            fd=link->openPair();
            viewer=[[URBenchmarkViewer alloc]initWithLink:link view:view];
            if (!viewer || fd<0) return 6;
            [viewer layout:NSMakeRect(0,0,w,h) exclude:NSZeroRect];
            [viewer setDisplaySync:sync];
            [viewer start];
        }
        const int frames=fps*seconds;
        samples.resize(frames+1);
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INTERACTIVE,0),^{
            URPattern pattern(width,height);
            mach_timebase_info_data_t scale;
            mach_timebase_info(&scale);
            const uint64_t start=ur::nowUS()+100000;
            for (int i=1; i<=frames; ++i) @autoreleasepool {
                auto image=pattern.frame(i);
                uint64_t due=start+uint64_t(i-1)*1000000/fps;
                if (ur::nowUS()<due) mach_wait_until((uint64_t)((__uint128_t)due*1000*scale.denom/scale.numer));
                {
                    std::lock_guard guard(mutex);
                    samples[i]={due,ur::nowUS(),0};
                }
                if (moon) renderMoon(image.get(),i);
                else [viewer publish:image stamp:ur::Timing{uint64_t(i),0,ur::nowUS(),0} seq:i];
            }
            usleep(300000);
            done=true;
        });
        auto checkAfter=ur::nowUS()+1000000;
        while (!done.load()) @autoreleasepool {
            SDL_Event event;
            while (SDL_PollEvent(&event)) {
                if (event.type==SDL_QUIT || event.type==SDL_RENDER_DEVICE_RESET ||
                    (event.type==SDL_WINDOWEVENT && event.window.event==SDL_WINDOWEVENT_CLOSE)) _exit(130);
            }
            if (retina && ur::nowUS()>=checkAfter) {
                if (!(view.window.occlusionState&NSWindowOcclusionStateVisible) || view.window.miniaturized ||
                    SDL_GetWindowDisplayIndex(window)!=0) changed=true;
                checkAfter=ur::nowUS()+100000;
            }
            [NSRunLoop.currentRunLoop runMode:NSDefaultRunLoopMode beforeDate:[NSDate dateWithTimeIntervalSinceNow:0.002]];
        }
        int finalW=0,finalH=0;
        SDL_Metal_GetDrawableSize(window,&finalW,&finalH);
        if (moon) stopMoon();
        else { [viewer stop]; close(fd); }
        SDL_DestroyWindow(window);
        SDL_Quit();
        if (retina) {
            const auto actual=textureSize.load();
            if (changed || actual!=sizeKey(pixelsW,pixelsH) || finalW!=pixelsW || finalH!=pixelsH) {
                fprintf(stderr,"Incomparable or hidden render target, SDL %dx%d, Metal %ux%u.\n",
                        pixelsW,pixelsH,uint32_t(actual>>32),uint32_t(actual));
                return 8;
            }
            fprintf(stderr,"Verified texture %ux%u for %dx%d\n",
                    uint32_t(actual>>32),uint32_t(actual),width,height);
        }
        std::lock_guard guard(mutex);
        puts("id,due_us,start_us,shown_us");
        int good=0;
        for (int i=1;i<=frames;i++) {
            auto s=samples[i];
            printf("%d,%llu,%llu,%llu\n",i,s.due,s.start,s.shown);
            if (s.shown) ++good;
        }
        return good ? 0 : 7;
    }
}
