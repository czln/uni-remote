// Compile-only adapter for a trusted graphical agent. Takes an already
// authorized SCK inventory. It cannot request SCK content, start a stream,
// send input, request permissions, start an application or change displays.
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <Security/Security.h>
#include "Config.h"
#include <unistd.h>
#include <vector>

namespace preview {
namespace {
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

bool appleLogin(pid_t pid) {
    if (pid<=1) return false;
    NSDictionary *attributes=@{(__bridge id)kSecGuestAttributePid:@(pid)};
    SecCodeRef code=nullptr;
    SecRequirementRef rule=nullptr;
    OSStatus status=SecCodeCopyGuestWithAttributes(nullptr,(__bridge CFDictionaryRef)attributes,
                                                   kSecCSDefaultFlags,&code);
    if (status==errSecSuccess)
        status=SecRequirementCreateWithString(CFSTR("anchor apple and identifier \"com.apple.loginwindow\""),
                                              kSecCSDefaultFlags,&rule);
    if (status==errSecSuccess) status=SecCodeCheckValidity(code,kSecCSDefaultFlags,rule);
    if (rule) CFRelease(rule);
    if (code) CFRelease(code);
    return status==errSecSuccess;
}

// Read geometry and ownership only. Never inspect window titles or UI text.
// An intersecting window in front, including another system overlay, blocks
// this conservative experiment. Do not infer contents from a layer number.
bool isolated(SCWindow *window) {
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
        } else if (CGRectIntersectsRect(frame,window.frame)) return false;
    }
    return found;
}

} // namespace

Result observe(Role role,SCShareableContent *inventory,Strategy strategy) {
    const auto console=consoleState();
    if (!console.matches(role)) return {Reason::wrongSession,{}};
    if (!CGPreflightScreenCaptureAccess()) return {Reason::noPermission,{}};
    if (!inventory) return {Reason::missingInventory,{}};
    std::vector<Output> outputs;
    if (strategy==Strategy::existingOutput) {
        for (SCDisplay *display in inventory.displays) {
            const auto id=display.displayID;
            if (!id || !CGRectEqualToRect(display.frame,CGDisplayBounds(id))) continue;
            outputs.push_back({id,rect(display.frame),bool(CGDisplayIsOnline(id)),bool(CGDisplayIsActive(id)),
                               bool(CGDisplayIsAsleep(id)),bool(CGDisplayIsInMirrorSet(id))});
        }
    }
    std::vector<Window> windows;
    for (SCWindow *item in inventory.windows) {
        if (!item.onScreen || !item.active || !item.windowID || !rect(item.frame).valid() ||
            ![item.owningApplication.bundleIdentifier isEqualToString:@"com.apple.loginwindow"]) continue;
        const auto pid=item.owningApplication.processID;
        if (!appleLogin(pid)) continue;
        windows.push_back({item.windowID,pid,rect(item.frame),true,true,isolated(item)});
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
        const auto strategy=expected.output?Strategy::existingOutput:Strategy::singleWindow;
        if (!inventory || observe(expected.role,inventory,strategy).source!=expected) return nil;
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
            SCWindow *only=filter.includedWindows.firstObject;
            if (filter.includedWindows.count!=1 ||
                only.windowID!=expected.window.id || only.owningApplication.processID!=expected.window.pid ||
                rect(only.frame)!=expected.window.bounds ||
                observe(expected.role,inventory,strategy).source!=expected) return nil;
            *settings=configuration(expected.window.bounds);
            return *settings ? filter : nil;
        }
    }
    return nil;
}
} // namespace preview
