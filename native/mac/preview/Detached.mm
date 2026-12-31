// Only the signed-in Aqua host can recover a detached console. A request
// for an independent display is checked again against live hardware here.
#if !defined(UR_WINDOW_PREVIEW) || defined(UR_SYSTEM_LOGIN_ONLY)
#error "Detached console refresh is only for a signed-in Aqua host"
#endif
#import <Foundation/Foundation.h>
#import <IOKit/pwr_mgt/IOPMLib.h>
#include <unistd.h>
#include "../Console.h"
#include "../Display.h"
#include "../OutputPower.h"

namespace {
IOPMAssertionID held=kIOPMNullAssertionID;
uint32_t generation=0;

bool permitted(bool locked) {
    if (!NSThread.isMainThread || !ur_console_matches(locked) ||
        getuid()<501 || getuid()!=geteuid() ||
        URReadPhysicalState()!=URPhysicalDetached ||
        !CGPreflightScreenCaptureAccess() || !CGPreflightPostEventAccess()) return false;
    if (URDetachedFallback()) return locked;
    return URDormantDetachedOutput() || ur_display_retiring_headless();
}
void closeActivity(uint32_t token) {
    if (!token || token!=generation || held==kIOPMNullAssertionID) return;
    const IOPMAssertionID previous=held;
    held=kIOPMNullAssertionID;
    IOPMAssertionRelease(previous);
}
}

extern "C" __attribute__((visibility("default"))) bool ur_detached_fallback() {
    return NSThread.isMainThread && URDetachedFallback();
}
static uint32_t activity(CFStringRef reason) {
    @autoreleasepool {
        if (held!=kIOPMNullAssertionID) return 0;
        IOPMAssertionID assertion=kIOPMNullAssertionID;
        if (IOPMAssertionDeclareUserActivity(reason,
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
extern "C" __attribute__((visibility("default"))) uint32_t ur_detached_refresh() {
    return permitted(true) ? activity(CFSTR("Uni Remote detached login")) : 0;
}
extern "C" __attribute__((visibility("default"))) uint32_t ur_detached_desktop_refresh() {
    return permitted(false) ? activity(CFSTR("Uni Remote detached desktop")) : 0;
}
// Called only for a fresh, explicit wake choice on the current connection.
// Re-check the display and console after the human confirmation.
extern "C" __attribute__((visibility("default"))) uint32_t ur_wake_physical(uint32_t main,bool locked) {
    if (!NSThread.isMainThread || !ur_console_matches(locked) ||
        !CGPreflightScreenCaptureAccess() || !CGPreflightPostEventAccess() ||
        main!=CGMainDisplayID() || URReadPhysicalState()!=URPhysicalSleeping ||
        main!=CGMainDisplayID()) return 0;
    return activity(CFSTR("Uni Remote approved display wake"));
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
