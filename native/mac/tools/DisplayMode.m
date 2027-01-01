// Query in a fresh process: the creator may still see the display list
// from before a virtual display was attached. No capture or configuration.
#import <CoreGraphics/CoreGraphics.h>
#include <inttypes.h>
#include <math.h>
#include <stdbool.h>
#include <stdio.h>
#include <string.h>
#include "../OutputPower.h"

static bool usable(CGDirectDisplayID display,CGDirectDisplayID primary,bool extended) {
    if (!primary || primary!=CGMainDisplayID() || !CGDisplayIsOnline(display) ||
        !CGDisplayIsActive(display) || CGDisplayIsAsleep(display) || CGDisplayIsInMirrorSet(display)) return false;
    if (!extended) return display==primary;
    return display!=primary && URCanExtendDesktop() && !CGDisplayIsBuiltin(display) &&
        CGDisplayVendorNumber(display)==0x5552 && CGDisplayModelNumber(display)==0x1001 &&
        !CGRectIntersectsRect(CGDisplayBounds(primary),CGDisplayBounds(display));
}

// A bit per supported width/height and refresh rate. Do not print screen
// names, identifiers, the layout or information about physical monitors.
static int reusableModes(void) {
    static const size_t sizes[][2]={{1920,1080},{2560,1600},{3024,1964},{3840,2160},{3520,1980}};
    CGDirectDisplayID ids[64];
    uint32_t count=0, mask=0;
    if (CGGetActiveDisplayList(64,ids,&count)!=kCGErrorSuccess || count>=64) return 2;
    for (uint32_t i=0;i<count;i++) {
        const CGDirectDisplayID id=ids[i];
        if (CGDisplayIsInMirrorSet(id)) return 2;
        if (CGDisplayVendorNumber(id)!=0x5552 || CGDisplayModelNumber(id)!=0x1001) continue;
        CGDisplayModeRef mode=CGDisplayCopyDisplayMode(id);
        if (!mode) continue;
        const double rate=CGDisplayModeGetRefreshRate(mode);
        for (unsigned j=0;j<sizeof(sizes)/sizeof(*sizes);j++) {
            if (CGDisplayModeGetPixelWidth(mode)!=sizes[j][0] ||
                CGDisplayModeGetPixelHeight(mode)!=sizes[j][1]) continue;
            const size_t scale=sizes[j][0]>=2560 ? 2 : 1;
            if (CGDisplayModeGetWidth(mode)!=sizes[j][0]/scale ||
                CGDisplayModeGetHeight(mode)!=sizes[j][1]/scale) continue;
            if (fabs(rate-60)<1) mask|=1u<<(2*j);
            if (fabs(rate-120)<1) mask|=2u<<(2*j);
        }
        CGDisplayModeRelease(mode);
    }
    return printf("%u\n",mask)<0 || fflush(stdout)!=0?3:0;
}

int main(int argc, const char *argv[]) {
    if (argc==2 && !strcmp(argv[1],"--physical-state"))
        return printf("%d\n",(int)URReadPhysicalState())<0 || fflush(stdout)!=0 ? 3 : 0;
    if (argc==2 && !strcmp(argv[1],"--output-policy")) {
        const enum UROutputState state=URReadOutputState();
        const enum URExternalState sink=URReadExternalState();
        const bool layout=URCanChangeLayout();
        const bool bare=URBareConsole();
        if (state!=URReadOutputState() || sink!=URReadExternalState() || bare!=URBareConsole()) return 2;
        return printf("{\"state\":%d,\"external\":%d,\"canCapture\":%s,\"canChangeLayout\":%s,\"bare\":%s}\n",
                      (int)state,(int)sink,state==UROutputReady?"true":"false",layout?"true":"false",bare?"true":"false")<0 ||
               fflush(stdout)!=0 ? 3 : 0;
    }
    if (argc==2 && !strcmp(argv[1],"--reusable")) return reusableModes();
    const bool extended=argc==3 && !strcmp(argv[1],"--extension");
    if (!extended && argc!=2) return 64;
    const char *arg=argv[extended?2:1];
    if (*arg<'1' || *arg>'9') return 64;
    uint32_t display = 0;
    for (const char *p = arg; *p; p++) {
        if (*p < '0' || *p > '9') return 64;
        uint32_t digit = (uint32_t)(*p - '0');
        if (display > (UINT32_MAX - digit) / 10) return 64;
        display = display * 10 + digit;
    }

    const CGDirectDisplayID mainDisplay=CGMainDisplayID();
    if (!usable(display,mainDisplay,extended)) return 1;
    const CGRect frame=CGDisplayBounds(display);
    CGDisplayModeRef mode = CGDisplayCopyDisplayMode(display);
    if (!mode) return 2;
    size_t width = CGDisplayModeGetPixelWidth(mode);
    size_t height = CGDisplayModeGetPixelHeight(mode);
    size_t pointWidth = CGDisplayModeGetWidth(mode);
    size_t pointHeight = CGDisplayModeGetHeight(mode);
    double hz = CGDisplayModeGetRefreshRate(mode);
    CGDisplayModeRelease(mode);

    // A changing or unknown mode must never be mistaken for the request.
    if (!width || !height || !pointWidth || !pointHeight || !isfinite(hz) || hz <= 0) return 2;
    if (!usable(display,mainDisplay,extended) || !CGRectEqualToRect(frame,CGDisplayBounds(display))) return 1;
    if (extended && (!isfinite(frame.origin.x) || !isfinite(frame.origin.y) ||
        frame.size.width!=pointWidth || frame.size.height!=pointHeight)) return 1;
    if (printf("{\"id\":%" PRIu32 ",\"width\":%zu,\"height\":%zu,"
               "\"main\":%" PRIu32 ",\"x\":%.17g,\"y\":%.17g,"
               "\"pointWidth\":%zu,\"pointHeight\":%zu,\"hz\":%.17g}\n",
               display, width, height,mainDisplay,frame.origin.x,frame.origin.y,pointWidth,pointHeight,hz) < 0) return 3;
    return fflush(stdout) == 0 ? 0 : 3;
}
