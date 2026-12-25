// Only the signed Aqua host can explicitly opt in to recovering a console
// whose physical cable has been removed while WindowServer was asleep.
// Never used by the standby path, GUI diagnostics or the privileged agent.
#if !defined(UR_WINDOW_PREVIEW) || defined(UR_SYSTEM_LOGIN_ONLY)
#error "Detached console refresh is only for a signed-in Aqua host"
#endif
#import <Foundation/Foundation.h>
#import <IOKit/pwr_mgt/IOPMLib.h>
#include <unistd.h>
#include "../Console.h"
#include "../OutputPower.h"

namespace {
IOPMAssertionID held=kIOPMNullAssertionID;
uint32_t generation=0;

// After locking, macOS can keep its no-monitor 'unkn'/'virt' placeholder
// active while supplying only blank loginwindow frames. Never extend this
// exception to another virtual screen, a built-in panel or a real sink.
bool soleFallback() {
    CGDirectDisplayID ids[2]{};
    uint32_t n=0;
    if (!NSThread.isMainThread || CGGetOnlineDisplayList(2,ids,&n)!=kCGErrorSuccess ||
        n!=1 || !ids[0] || ids[0]!=CGMainDisplayID()) return false;
    const auto d=ids[0];
    if (!CGDisplayIsOnline(d) || !CGDisplayIsActive(d) || CGDisplayIsAsleep(d) ||
        CGDisplayIsBuiltin(d) || CGDisplayIsInMirrorSet(d) ||
        CGDisplayVendorNumber(d)!=0x756e6b6e || CGDisplayModelNumber(d)!=0x76697274) return false;
    return CGGetActiveDisplayList(2,ids,&n)==kCGErrorSuccess && n==1 && ids[0]==d &&
        CGMainDisplayID()==d && ur_physically_detached();
}

bool permitted() {
    if (!NSThread.isMainThread || !ur_console_matches(true) ||
        getuid()<501 || getuid()!=geteuid() ||
        ![NSProcessInfo.processInfo.arguments containsObject:@"--detached-host"] ||
        !CGPreflightScreenCaptureAccess() || !CGPreflightPostEventAccess()) return false;
    if (soleFallback()) return true;
    // Otherwise require no drawable screen and at most one stale ID.
    CGDirectDisplayID ids[2]{};
    uint32_t count=0;
    if (CGGetActiveDisplayList(2,ids,&count)!=kCGErrorSuccess || count ||
        CGGetOnlineDisplayList(2,ids,&count)!=kCGErrorSuccess || count>1) return false;
    if (count && (!ids[0] || CGMainDisplayID()!=ids[0] || !CGDisplayIsOnline(ids[0]) ||
                  CGDisplayIsBuiltin(ids[0]) || CGDisplayIsInMirrorSet(ids[0]) ||
                  CGDisplayIsActive(ids[0]) || !CGDisplayIsAsleep(ids[0]))) return false;
    if (!count && CGMainDisplayID()) return false;
    return ur_physically_detached();
}
void closeActivity(uint32_t token) {
    if (!token || token!=generation || held==kIOPMNullAssertionID) return;
    const IOPMAssertionID previous=held;
    held=kIOPMNullAssertionID;
    IOPMAssertionRelease(previous);
}
}

extern "C" __attribute__((visibility("default"))) bool ur_detached_fallback() {
    return soleFallback();
}
extern "C" __attribute__((visibility("default"))) uint32_t ur_detached_refresh() {
    @autoreleasepool {
        if (held!=kIOPMNullAssertionID || !permitted()) return 0;
        IOPMAssertionID assertion=kIOPMNullAssertionID;
        if (IOPMAssertionDeclareUserActivity(CFSTR("Uni Remote detached login"),
            kIOPMUserActiveRemote,&assertion)!=kIOReturnSuccess || assertion==kIOPMNullAssertionID) return 0;
        held=assertion;
        if (++generation==0) ++generation;
        const uint32_t token=generation;
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW,5*NSEC_PER_SEC),dispatch_get_main_queue(),^{
            closeActivity(token);
        });
        return token;
    }
}
extern "C" __attribute__((visibility("default"))) void ur_detached_finish(uint32_t token) {
    if (NSThread.isMainThread) closeActivity(token);
}
extern "C" __attribute__((visibility("default"))) bool ur_detached_drawable() {
    if (!NSThread.isMainThread || !ur_physically_detached() || !URCanUseExistingOutput()) return false;
    CGDirectDisplayID ids[2]{};
    uint32_t n=0;
    if (CGGetOnlineDisplayList(2,ids,&n)!=kCGErrorSuccess || n!=1 || !ids[0] ||
        CGMainDisplayID()!=ids[0] || CGDisplayIsBuiltin(ids[0]) || CGDisplayIsInMirrorSet(ids[0])) return false;
    const auto model=CGDisplayModelNumber(ids[0]);
    return model==0x76697274 || (model==0x1001 && CGDisplayVendorNumber(ids[0])==0x5552);
}
