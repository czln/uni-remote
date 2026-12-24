// Explicit, bounded topology test. Never asks for screen or input access.
#import <AppKit/AppKit.h>
#include "Display.h"
#include <unistd.h>

static void tick(double seconds) {
    NSDate *end=[NSDate dateWithTimeIntervalSinceNow:seconds];
    do @autoreleasepool {
        [NSRunLoop.currentRunLoop runMode:NSDefaultRunLoopMode beforeDate:[NSDate dateWithTimeIntervalSinceNow:.03]];
    } while (end.timeIntervalSinceNow>0);
}
static void describe(const char *label,CGDirectDisplayID id) {
    printf("id=%u main=%u online=%d active=%d ours=%d points=%.0fx%.0f ",id,CGMainDisplayID(),CGDisplayIsOnline(id),CGDisplayIsActive(id),
           CGDisplayVendorNumber(id)==0x5552 && CGDisplayModelNumber(id)==0x1001,CGDisplayBounds(id).size.width,CGDisplayBounds(id).size.height);
    CGDisplayModeRef mode=CGDisplayCopyDisplayMode(id);
    if (mode) {
        printf("%s primary=%d active=%d pixels=%zux%zu logical=%zux%zu hz=%.3f\n",
           label,CGMainDisplayID()==id,CGDisplayIsActive(id),CGDisplayModeGetPixelWidth(mode),
           CGDisplayModeGetPixelHeight(mode),CGDisplayModeGetWidth(mode),CGDisplayModeGetHeight(mode),
           CGDisplayModeGetRefreshRate(mode));
        CGDisplayModeRelease(mode);
    } else printf("%s no mode\n",label);
}
#ifdef UR_DISPLAY_EXISTING_ONLY
static bool isolated() {
    NSDictionary *session=CFBridgingRelease(CGSessionCopyCurrentDictionary());
    if (![session[@"CGSSessionScreenIsLocked"] boolValue]) return false;
    CGDirectDisplayID all[64];
    uint32_t count=0;
    if (CGGetOnlineDisplayList(64,all,&count) || count<2 || count>=64) return false;
    for (uint32_t i=0;i<count;i++) if (CGDisplayVendorNumber(all[i])!=0x5552 ||
        CGDisplayModelNumber(all[i])!=0x1001 || CGDisplayIsInMirrorSet(all[i])) return false;
    return true;
}
#endif
int main(int argc,char **argv) {
    @autoreleasepool {
        alarm(15);
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyProhibited];
        [NSApp finishLaunching];
        setbuf(stdout,nullptr);
        bool available=ur_display_supported();
        auto before=CGMainDisplayID();
        describe("original",before);
        printf("virtual API available=%d\n",available);
        if (argc==1) return !available;
#ifdef UR_DISPLAY_EXISTING_ONLY
        if (argc!=3 || !isolated()) return 64;
        const bool keep4K=strcmp(argv[1],"--keep-current-4k")==0;
        if (!keep4K && strcmp(argv[1],"--borrow-high-refresh")) return 64;
        const int seconds=atoi(argv[2]);
        if (seconds<1 || seconds>150) return 64;
        alarm(unsigned(seconds)+15);
#else
        if (argc!=5 || strcmp(argv[1],"--temporary-primary")) return 64;
        const int seconds=2;
#endif
        CGDirectDisplayID existing[64];
        uint32_t count=0;
        if (CGGetOnlineDisplayList(64,existing,&count)) return 1;
#ifdef UR_DISPLAY_EXISTING_ONLY
        void *screen=keep4K ? ur_display_open(3840,2160,60) : ur_display_open(2560,1600,60);
        if (keep4K && screen && ur_display_id(screen)!=before) {
            ur_display_retire(screen);
            return 2;
        }
#else
        void *screen=ur_display_open(atoi(argv[2]),atoi(argv[3]),atoi(argv[4]));
#endif
        if (!screen) { puts("creation failed");return 2; }
        uint32_t display=ur_display_id(screen);
        bool reused=false;
        for (uint32_t i=0;i<count;i++) if (existing[i]==display) reused=true;
        tick(.4);
        describe("created",display);
        int status=0;
        for (int i=0;i<40 && !status;i++) {
            status=ur_display_promote(screen);
            tick(.07);
        }
        tick(.35);
        describe("selected",display);
        bool valid=ur_display_valid(screen);
#ifdef UR_DISPLAY_EXISTING_ONLY
        if (!reused || ur_display_hz(screen)!=(keep4K?60:120)) valid=false;
#endif
        const auto deadline=clock_gettime_nsec_np(CLOCK_UPTIME_RAW)+uint64_t(seconds)*1000000000ULL;
        while (valid && clock_gettime_nsec_np(CLOCK_UPTIME_RAW)<deadline) {
            tick(.2);
            valid=ur_display_valid(screen);
#ifdef UR_DISPLAY_EXISTING_ONLY
            valid=valid && isolated();
#endif
        }
        auto token=ur_display_retire(screen);
        int restored=0;
        for (int i=0;i<40;i++) {
            tick(.1);restored=ur_display_restore_state(token);
            if (restored==1 || restored<0) break;
        }
        printf("restore status=%d\n",restored);
        describe("restored",CGMainDisplayID());
        printf("same ID=%d temporary online=%d confirm=%d\n",before==CGMainDisplayID(),CGDisplayIsOnline(display),valid);
        printf("reused=%d\n",reused);
        return valid && restored==1 && before==CGMainDisplayID() && reused==bool(CGDisplayIsOnline(display)) ? 0:3;
    }
}
