// The OS owns authentication. This module only checks console state and
// exposes the signed loginwindow surface, never underlying user windows.
#import <AppKit/AppKit.h>
#include "Console.h"
#import <Security/Security.h>
#include <atomic>
#if !defined(UR_FIXTURE) && !defined(UR_WINDOW_FIXTURE)

namespace {
#ifndef UR_SYSTEM_LOGIN_ONLY
std::atomic<int> probe{-1};
#endif
bool loginOwner(pid_t pid) {
    if (pid<=1) return false;
    NSDictionary *attributes=@{(__bridge id)kSecGuestAttributePid:@(pid)};
    SecCodeRef code=nullptr;
    SecRequirementRef requirement=nullptr;
    if (SecCodeCopyGuestWithAttributes(nullptr,(__bridge CFDictionaryRef)attributes,kSecCSDefaultFlags,&code)!=errSecSuccess)
        return false;
    OSStatus status=SecRequirementCreateWithString(
        CFSTR("anchor apple and identifier \"com.apple.loginwindow\""),kSecCSDefaultFlags,&requirement);
    if (status==errSecSuccess) status=SecCodeCheckValidity(code,kSecCSDefaultFlags,requirement);
    if (requirement) CFRelease(requirement);
    CFRelease(code);
    return status==errSecSuccess;
}
}
#define UR_CONSOLE extern "C" __attribute__((visibility("default")))
UR_CONSOLE int ur_console_flags() {
    @autoreleasepool {
        NSDictionary *state=CFBridgingRelease(CGSessionCopyCurrentDictionary());
        if (!state) return 0;
        int flags=1;
        if ([state[(__bridge NSString*)kCGSessionOnConsoleKey] boolValue]) flags|=2;
        if ([state[(__bridge NSString*)kCGSessionLoginDoneKey] boolValue]) flags|=4;
        // Optional signal. An absent key must never overrule a lock event.
        if ([state[@"CGSSessionScreenIsLocked"] boolValue]) flags|=8;
        return flags;
    }
}
bool ur_console_matches(bool authentication) {
#ifdef UR_SYSTEM_LOGIN_ONLY
    // A privileged LoginWindow process has exactly one legal target and
    // never inherits authority over the Aqua desktop after a login.
    if (!authentication || getuid()!=0 || geteuid()!=0) return false;
    @autoreleasepool {
        NSDictionary *dict=CFBridgingRelease(CGSessionCopyCurrentDictionary());
        id console=dict[(__bridge id)kCGSessionOnConsoleKey];
        id done=dict[(__bridge id)kCGSessionLoginDoneKey];
        id uid=dict[(__bridge id)kCGSessionUserIDKey];
        return console==(__bridge id)kCFBooleanTrue && done==(__bridge id)kCFBooleanFalse &&
            [uid isKindOfClass:NSNumber.class] && CFGetTypeID((__bridge CFTypeRef)uid)==CFNumberGetTypeID() &&
            [uid longLongValue]==0;
    }
#else
    int flags=ur_console_flags();
    return (flags&7)==7 && bool(flags&8)==authentication;
#endif
}

bool ur_login_target(pid_t pid,CGWindowID window,CGDirectDisplayID primary) {
    @autoreleasepool {
        if (!window || !ur_console_matches(true) || primary!=CGMainDisplayID() || !loginOwner(pid)) return false;
        // Re-read just the verified window's owner and geometry. An old PID
        // or a replacement application never inherits an active input route.
        NSArray *info=CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionIncludingWindow,window));
        NSDictionary *item=info.firstObject;
        CGRect frame=CGRectZero;
        NSDictionary *bounds=item[(__bridge id)kCGWindowBounds];
        return info.count==1 && bounds && [item[(__bridge id)kCGWindowIsOnscreen] boolValue] &&
            [item[(__bridge id)kCGWindowOwnerPID] intValue]==pid &&
            [item[(__bridge id)kCGWindowNumber] unsignedIntValue]==window &&
            CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)bounds,&frame) &&
            CGRectContainsRect(frame,CGRectInset(CGDisplayBounds(primary),2,2)) && ur_console_matches(true);
    }
}

SCContentFilter *ur_login_filter(SCShareableContent *content,SCDisplay *source,pid_t *owner,CGWindowID *target) {
    if (!target || !source || !owner || !ur_console_matches(true) || CGMainDisplayID()!=source.displayID) return nil;
    const auto bounds=CGDisplayBounds(source.displayID);
    if (CGRectIsEmpty(bounds)) return nil;
    for (SCWindow *window in content.windows) {
        if (!window.isOnScreen || !CGRectContainsRect(window.frame,CGRectInset(bounds,2,2))) continue;
        SCRunningApplication *app=window.owningApplication;
        if (![app.bundleIdentifier isEqualToString:@"com.apple.loginwindow"] ||
            !ur_login_target(app.processID,window.windowID,source.displayID)) continue;
        // Inclusion is intentionally at Apple process scope. The lock UI can
        // add/remove windows while the system handles user interaction.
        SCContentFilter *filter=[[SCContentFilter alloc] initWithDisplay:source
            includingApplications:@[app] exceptingWindows:@[]];
        if (!filter || !ur_console_matches(true)) return nil;
        if (@available(macOS 14.2,*)) filter.includeMenuBar=NO;
        *target=window.windowID;
        *owner=app.processID;
        return filter;
    }
    return nil;
}

#ifndef UR_SYSTEM_LOGIN_ONLY
UR_CONSOLE int ur_console_inventory(bool begin) {
    if (!begin) return probe.load();
    @autoreleasepool {
        if (!NSThread.isMainThread || !CGPreflightScreenCaptureAccess()) return -3;
        if (!(ur_console_flags()&8)) return -4;
        probe=-1;
        const CGDirectDisplayID primary=CGMainDisplayID();
        CGRect bounds=CGDisplayBounds(primary);
        [SCShareableContent getShareableContentExcludingDesktopWindows:NO onScreenWindowsOnly:YES
            completionHandler:^(SCShareableContent *content,NSError *error) {
                if (error || !content) { probe=-2; return; }
                int flags=0;
                for (SCDisplay *display in content.displays) if (display.displayID==primary) flags|=1;
                for (SCWindow *window in content.windows) {
                    if (!window.isOnScreen || !window.owningApplication ||
                        ![window.owningApplication.bundleIdentifier isEqualToString:@"com.apple.loginwindow"]) continue;
                    flags|=2;
                    if (!loginOwner(window.owningApplication.processID)) continue;
                    flags|=4;
                    if (CGRectContainsRect(window.frame,CGRectInset(bounds,2,2))) flags|=8;
                    if (ur_login_target(window.owningApplication.processID,window.windowID,primary)) flags|=16;
                }
                if (!(ur_console_flags()&8) || primary!=CGMainDisplayID()) { probe=-4; return; }
                probe=flags;
            }];
        return -1;
    }
}
#endif
#endif
