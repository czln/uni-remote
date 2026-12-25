#pragma once
#include "../OutputPower.h"
#include "../VirtualScreen.h"
#include "../Console.h"
#include "../first-login/Wire.h"

namespace preview {
// Sole owner in this graphical session. No promotion, display mode writes
// or fallback to physical screen capture. Never used for an attached TV.
class LoginOutput {
    id<URCreatedDisplay> screen=nil;
    CGDirectDisplayID expected=0;
    uint32_t serial=0;
    static bool allowed() {
        return NSThread.isMainThread && ur_console_matches(true) &&
            CGPreflightScreenCaptureAccess() && CGPreflightPostEventAccess();
    }
public:
    bool live() const { return expected!=0; }
    static bool eligible() { return allowed() && URBareConsole() && ur::virtualScreen::supported(); }
    bool start(int width,int height,int hz) {
        if (live() || !eligible() || (hz!=60 && hz!=120)) return false;
        bool accepted=false;
        for (const auto& size:URLoginDisplaySizes)
            if (width==size[0] && height==size[1]) accepted=true;
        if (!accepted) return false;
        @try {
            id<URCreatedDisplay> created=ur::virtualScreen::create(width,height,hz,eligible);
            if (!created || !created.displayID || !allowed()) return false;
            expected=created.displayID;
            serial=ur::virtualScreen::modelSerial(width,height,hz);
            screen=created;
            return true;
        } @catch (NSException *exception) { return false; }
    }
    // 0 is only a short, bounded registration wait. No substitute output,
    // stale project ID or other app's virtual screen is ever selected.
    int state() const {
        if (!live() || !allowed() || URReadPorts(true)!=URExternalClear) return -1;
        CGDirectDisplayID all[3];
        uint32_t count=0;
        if (CGGetOnlineDisplayList(3,all,&count)!=kCGErrorSuccess || count>=3) return -1;
        if (count==2) return URRegisteringOutput(expected,serial,false)?0:-1;
        if (!count) return 0;
        const auto d=all[0];
        if (d!=expected) return URBareConsole()?0:-1;
        if (!CGDisplayIsOnline(d) || !CGDisplayIsActive(d) || CGDisplayIsAsleep(d)) return 0;
        if (CGDisplayIsBuiltin(d) || CGDisplayIsInMirrorSet(d) ||
            CGDisplayVendorNumber(d)!=ur::virtualScreen::vendor ||
            CGDisplayModelNumber(d)!=ur::virtualScreen::product ||
            CGDisplaySerialNumber(d)!=serial) return -1;
        return URCanUseExistingOutput() ? 1 : 0;
    }
    bool matches(CGDirectDisplayID display) const { return display==expected && state()==1; }
    void stop() { expected=0;serial=0;screen=nil; }
};
} // namespace preview
