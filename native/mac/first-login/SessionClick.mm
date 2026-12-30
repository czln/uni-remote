// This is the only translation unit allowed to submit a session event.
// It takes a complete click, never a CGEvent, key code or selected event tap.
#if !defined(UR_SYSTEM_LOGIN_ONLY) || !defined(UR_WINDOW_PREVIEW)
#error "LoginWindow agent only"
#endif
#import <ApplicationServices/ApplicationServices.h>
#include "Console.h"
#include "LoginClick.hpp"
#include <os/log.h>

namespace {
bool hit(AXUIElementRef system,preview::PointerPoint point,pid_t expected) {
    AXUIElementRef element=nullptr;
    const auto result=AXUIElementCopyElementAtPosition(system,point.x,point.y,&element);
    pid_t pid=0;
    const bool ok=result==kAXErrorSuccess && element &&
        AXUIElementGetPid(element,&pid)==kAXErrorSuccess && pid==expected;
    if (element) CFRelease(element);
    return ok;
}
}

namespace ur::login {
bool submitSessionClick(const preview::Window& window,const Click& click,bool (^bound)(void)) {
    if (!NSThread.isMainThread || !bound || !click.matches(window) ||
        !ur_console_matches(true) || !bound()) return false;
    // Ask the OS which process actually owns each hit, without reading
    // labels, field values or the contents of the system notice.
    auto system=AXUIElementCreateSystemWide();
    if (!system) return false;
    const bool matched=hit(system,click.down,click.owner) &&
        (click.down==click.up || hit(system,click.up,click.owner));
    CFRelease(system);
    if (!matched) {
        os_log_error(OS_LOG_DEFAULT,"Uni Remote login click stopped: target not verified");
        return false;
    }

    // LoginWindow can have a usable session connection without access to
    // the shared memory required for a private Quartz source.
    auto source=CGEventSourceCreate(kCGEventSourceStateCombinedSessionState);
    if (!source) {
        os_log_error(OS_LOG_DEFAULT,"Uni Remote login click stopped: session source unavailable");
        return false;
    }
    auto down=CGEventCreateMouseEvent(source,kCGEventLeftMouseDown,
        CGPointMake(click.down.x,click.down.y),kCGMouseButtonLeft);
    auto up=CGEventCreateMouseEvent(source,kCGEventLeftMouseUp,
        CGPointMake(click.up.x,click.up.y),kCGMouseButtonLeft);
    if (down && up) {
        for (auto event:{down,up}) {
            CGEventSetFlags(event,click.shift?kCGEventFlagMaskShift:0);
            CGEventSetIntegerValueField(event,kCGMouseEventClickState,1);
        }
    }
    // Recheck after the potentially blocking AX queries. Submit both
    // transitions together to this login session. Never retry to a PID or
    // the system HID stream, and never infer receipt from the void API.
    const bool send=down && up && bound() && ur_console_matches(true);
    if (send) {
        CGEventPost(kCGSessionEventTap,down);
        CGEventPost(kCGSessionEventTap,up);
    } else if (!down || !up) {
        os_log_error(OS_LOG_DEFAULT,"Uni Remote login click stopped: incomplete event pair");
    } else {
        os_log_error(OS_LOG_DEFAULT,"Uni Remote login click stopped: session changed");
    }
    if (down) CFRelease(down);
    if (up) CFRelease(up);
    CFRelease(source);
    return send;
}
} // namespace ur::login
