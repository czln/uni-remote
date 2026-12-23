#import <Cocoa/Cocoa.h>
#include <SDL.h>
#include <SDL_syswm.h>
#include <mach/mach_time.h>
#include <atomic>
#include <mutex>
#include <vector>
#include "Pattern.hpp"
#include "Decoder.hpp"
#include "Endpoints.hpp"
extern "C" bool startMoon(SDL_Window *window,int fps,bool sync);
extern "C" void renderMoon(CVPixelBufferRef image,uint64_t index);
extern "C" void stopMoon();

@interface URViewer (Benchmark)
- (void)publish:(ur::Image)image stamp:(ur::Timing)stamp seq:(uint64_t)seq;
@end
namespace {
struct Sample { uint64_t due=0, start=0, shown=0; };
std::mutex mutex;
std::vector<Sample> samples;
std::atomic<bool> done(false);
}

extern "C" void displayed(uint64_t index,double time) {
    if (time<=0 || time>ur::nowUS()/1000000.0+0.001) return;
    std::lock_guard guard(mutex);
    auto &s=samples.at(index);
    uint64_t shown=(uint64_t)(time*1000000.0+0.5);
    if (shown>=s.start && s.start) s.shown=shown;
}

int main(int argc,char **argv) {
    @autoreleasepool {
        if (argc!=6) return 64;
        bool moon=!strcmp(argv[1],"moonlight"),sync=!strcmp(argv[2],"sync");
        int width=atoi(argv[3]),height=width==3840?2160:1440,fps=atoi(argv[4]),seconds=atoi(argv[5]);
        if ((!moon && strcmp(argv[1],"uni")) || (!sync && strcmp(argv[2],"direct")) ||
            (width!=3840 && width!=2560) || (fps!=60 && fps!=120) || seconds<3 || seconds>30) return 64;
        alarm(seconds+15);
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
        SDL_SetHint(SDL_HINT_MAC_BACKGROUND_APP,"1");
        SDL_SetHint("SDL_WINDOW_ACTIVATE_WHEN_SHOWN","0");
        if (SDL_Init(SDL_INIT_VIDEO)!=0) return 1;
        [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
        SDL_Rect bounds;
        SDL_GetDisplayUsableBounds(0,&bounds);
        int w=getenv("UR_BIG")?1152:640,h=w*9/16;
        auto window=SDL_CreateWindow("Uni Remote · Metal 呈现对照",bounds.x+bounds.w-w-20,bounds.y+bounds.h-h-40,w,h,
            SDL_WINDOW_ALLOW_HIGHDPI|SDL_WINDOW_METAL|SDL_WINDOW_ALWAYS_ON_TOP);
        if (!window) { fprintf(stderr,"%s\n",SDL_GetError()); return 2; }
        SDL_SysWMinfo wm;
        SDL_VERSION(&wm.version);
        if (!SDL_GetWindowWMInfo(window,&wm) || wm.subsystem!=SDL_SYSWM_COCOA) return 3;
        auto view=wm.info.cocoa.window.contentView;
        if (!view) return 4;
        int pixelsW=0,pixelsH=0;
        SDL_Metal_GetDrawableSize(window,&pixelsW,&pixelsH);
        fprintf(stderr,"Drawable %dx%d, panel max %ld Hz\n",pixelsW,pixelsH,(long)view.window.screen.maximumFramesPerSecond);
        auto link=std::make_shared<ur::Channel>(ur::StreamFormat{width,height,fps,60000,true});
        URViewer *viewer=nil;
        int fd=-1;
        if (moon) {
            if (!startMoon(window,fps,sync)) return 5;
        } else {
            fd=link->openPair();
            viewer=[[URViewer alloc]initWithLink:link view:view];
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
        while (!done.load()) @autoreleasepool {
            SDL_Event event;
            while (SDL_PollEvent(&event)) {
                if (event.type==SDL_QUIT || event.type==SDL_RENDER_DEVICE_RESET ||
                    (event.type==SDL_WINDOWEVENT && event.window.event==SDL_WINDOWEVENT_CLOSE)) _exit(130);
            }
            [NSRunLoop.currentRunLoop runMode:NSDefaultRunLoopMode beforeDate:[NSDate dateWithTimeIntervalSinceNow:0.002]];
        }
        if (moon) stopMoon();
        else { [viewer stop]; close(fd); }
        SDL_DestroyWindow(window);
        SDL_Quit();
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
