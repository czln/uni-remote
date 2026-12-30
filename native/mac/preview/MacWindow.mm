// Restricted adapter for a trusted graphical agent. Takes an already
// authorized SCK inventory. It cannot request SCK content, start a stream,
// send input, request permissions, start an application or change displays.
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <Security/Security.h>
#include "Config.h"
#include "MacWindow.h"
#include "OverlayPolicy.hpp"
#include "../OutputPower.h"
#include <atomic>
#include <unistd.h>
#include <vector>

namespace preview {
namespace {
std::atomic<unsigned> steps{0};
Rect rect(CGRect r) { return {r.origin.x,r.origin.y,r.size.width,r.size.height}; }

std::optional<bool> boolean(id value) {
    if (value==(__bridge id)kCFBooleanTrue) return true;
    if (value==(__bridge id)kCFBooleanFalse) return false;
    return {};
}

Console consoleState() {
    NSDictionary *info=CFBridgingRelease(CGSessionCopyCurrentDictionary());
    auto on=boolean(info[(__bridge id)kCGSessionOnConsoleKey]);
    auto done=boolean(info[(__bridge id)kCGSessionLoginDoneKey]);
    NSNumber *uid=info[(__bridge id)kCGSessionUserIDKey];
    if (!on || !done || !uid || CFGetTypeID((__bridge CFTypeRef)uid)!=CFNumberGetTypeID() ||
        CFNumberIsFloatType((__bridge CFNumberRef)uid) || uid.longLongValue<0 ||
        uid.unsignedLongLongValue>=UINT32_MAX || getuid()!=geteuid()) return {};
    // An optional observation also used in Console.mm. A missing lock flag
    // cannot identify a locked Aqua session or prove that it unlocked.
    return {*on,*done,boolean(info[@"CGSSessionScreenIsLocked"]),uid.unsignedIntValue,getuid()};
}

bool appleSigned(pid_t pid,CFStringRef requirement) {
    if (pid<=1) return false;
    NSDictionary *attributes=@{(__bridge id)kSecGuestAttributePid:@(pid)};
    SecCodeRef code=nullptr;
    SecRequirementRef rule=nullptr;
    OSStatus status=SecCodeCopyGuestWithAttributes(nullptr,(__bridge CFDictionaryRef)attributes,
                                                   kSecCSDefaultFlags,&code);
    if (status==errSecSuccess)
        status=SecRequirementCreateWithString(requirement,
                                              kSecCSDefaultFlags,&rule);
    if (status==errSecSuccess) status=SecCodeCheckValidity(code,kSecCSDefaultFlags,rule);
    if (rule) CFRelease(rule);
    if (code) CFRelease(code);
    return status==errSecSuccess;
}
bool appleLogin(pid_t pid) {
    return appleSigned(pid,CFSTR("anchor apple and identifier \"com.apple.loginwindow\""));
}

// SCK excludes the pointer and filters to the verified loginwindow only.
// Only a small cursor-level layer owned by Apple's signed WindowServer, or
// on a locked Aqua session the full-display lock-screen NotificationCenter
// overlay owned by Apple's signed notificationcenterui, is allowed.
// Sleep shields, security dialogs, TCC prompts, and all other windows still
// stop selection and delivery. Never inspect window titles or UI text.
bool allowedOverlay(NSDictionary *item,CGRect f,CGRect content,Role role) {
    NSNumber *layerNum=item[(__bridge id)kCGWindowLayer];
    if (!layerNum || CFGetTypeID((__bridge CFTypeRef)layerNum)!=CFNumberGetTypeID() ||
        CFNumberIsFloatType((__bridge CFNumberRef)layerNum)) return false;
    const OverlayWindow overlay{
        rect(f),
        static_cast<int64_t>(layerNum.longLongValue),
        boolean(item[(__bridge id)kCGWindowIsOnscreen])==true
    };
    const auto kind=classifyOverlay(
        role,overlay,rect(content),
        static_cast<int64_t>(CGWindowLevelForKey(kCGCursorWindowLevelKey)),
        static_cast<int64_t>(CGWindowLevelForKey(kCGDockWindowLevelKey)),
        static_cast<int64_t>(CGWindowLevelForKey(kCGStatusWindowLevelKey)));
    if (kind==OverlayKind::none) return false;
    const auto pid=[item[(__bridge id)kCGWindowOwnerPID] intValue];
    if (kind==OverlayKind::systemCursor) {
        if (!appleSigned(pid,CFSTR("anchor apple and identifier \"com.apple.WindowServer\""))) return false;
        steps|=512;
        return true;
    }
    if (kind==OverlayKind::lockScreenNotification) {
        if (!appleSigned(pid,CFSTR("anchor apple and identifier \"com.apple.notificationcenterui\""))) return false;
        steps|=1024;
        return true;
    }
    return false;
}

// Read geometry and ownership only. Never inspect window titles or UI text.
// Reject overlap except the verified system overlays above.
bool isolated(SCWindow *window,Role role) {
    NSArray *above=CFBridgingRelease(CGWindowListCopyWindowInfo(
        kCGWindowListOptionOnScreenAboveWindow|kCGWindowListOptionIncludingWindow,window.windowID));
    bool found=false;
    for (NSDictionary *item in above) {
        CGRect frame{};
        NSDictionary *bounds=item[(__bridge id)kCGWindowBounds];
        if (!bounds || !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)bounds,&frame))
            return false;
        if ([item[(__bridge id)kCGWindowNumber] unsignedIntValue]==window.windowID) {
            if (found || !CGRectEqualToRect(frame,window.frame) ||
                [item[(__bridge id)kCGWindowOwnerPID] intValue]!=window.owningApplication.processID ||
                boolean(item[(__bridge id)kCGWindowIsOnscreen])!=true) return false;
            found=true;
        } else if (CGRectIntersectsRect(frame,window.frame) &&
                   !allowedOverlay(item,frame,window.frame,role)) return false;
    }
    return found;
}

} // namespace

// Coarse, non-content milestones only. A successful lookup is not proof
// of a nonblank frame, an interactive control or successful authentication.
extern "C" __attribute__((visibility("default"))) unsigned ur_preview_steps(bool reset) {
    return reset ? steps.exchange(0) : steps.load();
}

extern "C" __attribute__((visibility("default"))) int ur_preview_topology() {
    if (!consoleState().matches(Role::lockedAqua)) return -1;
    CGDirectDisplayID ids[16]{};
    uint32_t n=0;
    if (CGGetOnlineDisplayList(16,ids,&n)!=kCGErrorSuccess || n>=16) return -2;
    unsigned active=0,sleep=0,project=0;
    for (uint32_t i=0;i<n;++i) {
        active+=CGDisplayIsActive(ids[i])!=0;
        sleep+=CGDisplayIsAsleep(ids[i])!=0;
        project+=CGDisplayVendorNumber(ids[i])==0x5552 && CGDisplayModelNumber(ids[i])==0x1001;
    }
    const auto main=CGMainDisplayID();
    return int(n|(active<<4)|(sleep<<8)|(project<<12)|
               ((main && CGDisplayIsActive(main) && !CGDisplayIsAsleep(main))?65536u:0u));
}

int checkBoundWindow(const Source& expected) {
    if (expected.output ? !URDrawableTarget(expected.output->id) : !URCanUseExistingOutput()) return -25;
    const auto console=consoleState();
    if (!console.matches(expected.role) || console.uid!=expected.uid) return -1;
    if (!CGPreflightScreenCaptureAccess()) return -2;
    if (!appleLogin(expected.window.pid)) return -20;
    const auto w=expected.window.id;
    NSArray *list=CFBridgingRelease(CGWindowListCopyWindowInfo(
        kCGWindowListOptionOnScreenAboveWindow|kCGWindowListOptionIncludingWindow,w));
    bool seen=false,overlap=false;
    for (NSDictionary *item in list) {
        CGRect f{};
        NSDictionary *b=item[(__bridge id)kCGWindowBounds];
        if (!b || !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)b,&f)) return -21;
        if ([item[(__bridge id)kCGWindowNumber] unsignedIntValue]==w) {
            if (seen || [item[(__bridge id)kCGWindowOwnerPID] intValue]!=expected.window.pid ||
                boolean(item[(__bridge id)kCGWindowIsOnscreen])!=true) return -22;
            if (rect(f)!=expected.window.bounds) return -23;
            seen=true;
        } else {
            const auto r=expected.window.bounds;
            const auto bounds=CGRectMake(r.x,r.y,r.w,r.h);
            if (CGRectIntersectsRect(f,bounds) && !allowedOverlay(item,f,bounds,expected.role)) overlap=true;
        }
    }
    if (!seen) return -24;
    if (expected.output) {
        const auto d=expected.output->id;
        if (expected.strategy==Strategy::currentMain && d!=CGMainDisplayID()) return -25;
        if (!CGDisplayIsOnline(d) || !CGDisplayIsActive(d) || CGDisplayIsAsleep(d) ||
            CGDisplayIsInMirrorSet(d) || rect(CGDisplayBounds(d))!=expected.output->bounds) return -25;
    }
    // In the local-only trial a transient overlay is a separate failure
    // classification. No screen bytes ever leave this process.
    if (overlap) { steps|=256;return 2; }
    return 1;
}

Result observe(Role role,SCShareableContent *inventory,Strategy strategy,CGDirectDisplayID target) {
    const auto console=consoleState();
    if (!console.matches(role)) return {Reason::wrongSession,{}};
    if ((target && !URDrawableTarget(target)) ||
        (strategy==Strategy::currentMain && !URDrawableTarget(CGMainDisplayID())) ||
        (strategy==Strategy::singleWindow && !URCanUseExistingOutput())) return {Reason::noOutput,{}};
    if (!CGPreflightScreenCaptureAccess()) return {Reason::noPermission,{}};
    if (!inventory) return {Reason::missingInventory,{}};
    std::vector<Output> outputs;
    if (strategy==Strategy::existingOutput || strategy==Strategy::currentMain) {
        for (SCDisplay *display in inventory.displays) {
            const auto id=display.displayID;
            if ((target && id!=target) || (strategy==Strategy::currentMain && id!=CGMainDisplayID())) continue;
            if (!id || !CGRectEqualToRect(display.frame,CGDisplayBounds(id))) continue;
            outputs.push_back({id,rect(display.frame),bool(CGDisplayIsOnline(id)),bool(CGDisplayIsActive(id)),
                               bool(CGDisplayIsAsleep(id)),bool(CGDisplayIsInMirrorSet(id))});
        }
    }
    std::vector<Window> windows;
    for (SCWindow *item in inventory.windows) {
        if (![item.owningApplication.bundleIdentifier isEqualToString:@"com.apple.loginwindow"]) continue;
        steps|=1;
        if (!item.onScreen || !item.windowID || !rect(item.frame).valid()) continue;
        steps|=2;
        const auto pid=item.owningApplication.processID;
        if (!appleLogin(pid)) continue;
        steps|=4;
        if (item.active) steps|=8;
        const bool clear=isolated(item,role);
        if (clear) steps|=16;
        if (item.active) windows.push_back({item.windowID,pid,rect(item.frame),true,true,clear});
    }
    return choose(role,console,outputs,windows,strategy);
}

// No whole-display fallback if the exact window or its identity disappears.
// For this experiment, require the filter's explicit window list (15.2+).
SCContentFilter *restrictedFilter(SCShareableContent *inventory,const Source& expected,
                                  SCStreamConfiguration **settings) {
    if (!settings) return nil;
    *settings=nil;
    if (@available(macOS 15.2,*)) {
        const auto strategy=expected.strategy;
        if (!inventory || observe(expected.role,inventory,strategy,expected.output ? expected.output->id : 0).source!=expected) return nil;
        steps|=32;
        for (SCWindow *window in inventory.windows) {
            if (window.windowID!=expected.window.id) continue;
            SCContentFilter *filter=nil;
            if (expected.output) {
                for (SCDisplay *output in inventory.displays) {
                    if (output.displayID!=expected.output->id) continue;
                    filter=[[SCContentFilter alloc] initWithDisplay:output includingWindows:@[window]];
                    filter.includeMenuBar=NO;
                    break;
                }
                if (filter.style!=SCShareableContentStyleDisplay || filter.includedDisplays.count!=1 ||
                    filter.includedDisplays.firstObject.displayID!=expected.output->id) return nil;
            } else {
                filter=[[SCContentFilter alloc] initWithDesktopIndependentWindow:window];
                if (filter.style!=SCShareableContentStyleWindow) return nil;
            }
            steps|=64;
            SCWindow *only=filter.includedWindows.firstObject;
            if (filter.includedWindows.count!=1 ||
                only.windowID!=expected.window.id || only.owningApplication.processID!=expected.window.pid ||
                rect(only.frame)!=expected.window.bounds ||
                observe(expected.role,inventory,strategy,expected.output ? expected.output->id : 0).source!=expected) return nil;
            steps|=128;
            *settings=configuration(expected.window.bounds);
            return *settings ? filter : nil;
        }
    }
    return nil;
}
} // namespace preview
