// The OS owns authentication. This module only checks console state and
// exposes the signed loginwindow surface, never underlying user windows.
#import <AppKit/AppKit.h>
#include "Console.h"
#import <Security/Security.h>
#include <atomic>
#include "OutputPower.h"
#ifdef UR_SYSTEM_LOGIN_ONLY
#include "first-login/LoginConsole.hpp"
#include <pwd.h>
#include <sys/stat.h>
#include <unistd.h>
#endif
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
#ifdef UR_SYSTEM_LOGIN_ONLY
preview::Console ur::login::currentLoginConsole() {
    @autoreleasepool {
        NSDictionary *dict=CFBridgingRelease(CGSessionCopyCurrentDictionary());
        id console=dict[(__bridge id)kCGSessionOnConsoleKey];
        id done=dict[(__bridge id)kCGSessionLoginDoneKey];
        NSNumber *uid=dict[(__bridge id)kCGSessionUserIDKey];
        struct stat device{};
        if (!uid || CFGetTypeID((__bridge CFTypeRef)uid)!=CFNumberGetTypeID() ||
            CFNumberIsFloatType((__bridge CFNumberRef)uid) || uid.longLongValue<0 ||
            uid.unsignedLongLongValue>=UINT32_MAX || lstat("/dev/console",&device) ||
            !S_ISCHR(device.st_mode)) return {};
        // Resolve this specific system account. No general system UID range
        // or ordinary logged-in account is evidence of a login window.
        static const uid_t windowServer=[]() -> uid_t {
            struct passwd entry{},*result=nullptr;
            char buffer[16384];
            if (getpwnam_r("_windowserver",&entry,buffer,sizeof(buffer),&result) || !result) return 0;
            return result->pw_uid;
        }();
        return loginConsole(console==(__bridge id)kCFBooleanTrue,done!=(__bridge id)kCFBooleanFalse,
                            uid.unsignedIntValue,getuid(),geteuid(),device.st_uid,windowServer);
    }
}
#endif
bool ur_console_matches(bool authentication) {
#ifdef UR_SYSTEM_LOGIN_ONLY
    return authentication && ur::login::currentLoginConsole().matches(preview::Role::loginWindow);
#else
    int flags=ur_console_flags();
    return (flags&7)==7 && bool(flags&8)==authentication;
#endif
}

UR_CONSOLE int ur_output_state() { return int(URReadOutputState()); }
UR_CONSOLE bool ur_primary_drawable() { return URDrawableTarget(CGMainDisplayID()); }
UR_CONSOLE int ur_physical_state() { return int(URReadPhysicalState()); }
UR_CONSOLE bool ur_layout_permitted() { return URCanChangeLayout(); }
UR_CONSOLE bool ur_bare_console() { return URBareConsole(); }
UR_CONSOLE bool ur_physically_detached() { return URReadPorts(true)==URExternalClear; }

bool ur_login_target(pid_t pid,CGWindowID window,CGDirectDisplayID primary) {
    @autoreleasepool {
        if (!window || !URCanUseExistingOutput() || !ur_console_matches(true) || primary!=CGMainDisplayID() ||
            !CGDisplayIsActive(primary) || CGDisplayIsAsleep(primary) || !loginOwner(pid)) return false;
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
    // Headless Macs may publish a very large backing window spanning all
    // virtual displays. A covering rectangle alone doesn't identify the
    // interactive surface. Select the foremost, display-sized login window.
    SCWindow *surface=nil;
    for (SCWindow *window in content.windows) {
        if (!window.isOnScreen || !CGRectContainsRect(window.frame,CGRectInset(bounds,2,2))) continue;
        if (!CGRectContainsRect(CGRectInset(bounds,-2,-2),window.frame)) continue;
        SCRunningApplication *app=window.owningApplication;
        if (![app.bundleIdentifier isEqualToString:@"com.apple.loginwindow"] ||
            !ur_login_target(app.processID,window.windowID,source.displayID)) continue;
        if (!surface || window.windowLayer>surface.windowLayer) surface=window;
    }
    if (!surface) return nil;
    const auto pid=surface.owningApplication.processID;
    // Keep only the verified system window on the selected display. Never
    // switch to a whole-display filter on missing/blank login content.
    SCContentFilter *filter=[[SCContentFilter alloc] initWithDisplay:source includingWindows:@[surface]];
    if (!filter || !ur_login_target(pid,surface.windowID,source.displayID)) return nil;
    if (@available(macOS 14.2,*)) filter.includeMenuBar=NO;
    *target=surface.windowID;
    *owner=pid;
    return filter;
}

#ifndef UR_SYSTEM_LOGIN_ONLY
// A locked Aqua host can continue only on its own unlocked console. The
// login selector already matched this process's UID while the user was locked.
UR_CONSOLE bool ur_owns_desktop() {
    @autoreleasepool {
        NSDictionary *state=CFBridgingRelease(CGSessionCopyCurrentDictionary());
        NSNumber *uid=state[(__bridge id)kCGSessionUserIDKey];
        id locked=state[@"CGSSessionScreenIsLocked"];
        return getuid()>=501 && getuid()==geteuid() && uid &&
            CFGetTypeID((__bridge CFTypeRef)uid)==CFNumberGetTypeID() &&
            !CFNumberIsFloatType((__bridge CFNumberRef)uid) && uid.longLongValue==getuid() &&
            state[(__bridge id)kCGSessionOnConsoleKey]==(__bridge id)kCFBooleanTrue &&
            state[(__bridge id)kCGSessionLoginDoneKey]==(__bridge id)kCFBooleanTrue &&
            (!locked || locked==(__bridge id)kCFBooleanFalse);
    }
}

UR_CONSOLE int ur_console_inventory(bool begin) {
    if (!begin) return probe.load();
    @autoreleasepool {
        if (!NSThread.isMainThread || !CGPreflightScreenCaptureAccess()) return -3;
        if (!(ur_console_flags()&8)) return -4;
        if (!URCanUseExistingOutput()) return -5;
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
