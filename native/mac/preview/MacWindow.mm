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
#include <libproc.h>
#include <unistd.h>
#include <vector>
#ifdef UR_SYSTEM_LOGIN_ONLY
#include "../first-login/LoginConsole.hpp"
#include "../first-login/NoticeTransition.hpp"
#include <pwd.h>
#endif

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
#ifdef UR_SYSTEM_LOGIN_ONLY
    return ur::login::currentLoginConsole();
#else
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
#endif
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
bool verifiedOwner(pid_t pid,Owner owner,Role role,Strategy strategy) {
    if (!allowedOwner(owner,role,strategy)) return false;
    if (owner==Owner::loginWindow)
        return appleSigned(pid,CFSTR("anchor apple and identifier \"com.apple.loginwindow\""));
#ifdef UR_SYSTEM_LOGIN_ONLY
    // macOS can put the entire logged-out UI in SecurityAgent.bundle.
    // Bind the system account as well as the Apple code identity. Never
    // infer ownership from a window title or a process's display name.
    static const uid_t securityUID=[]() -> uid_t {
        struct passwd entry{},*result=nullptr;
        char buf[16384];
        if (getpwnam_r("_securityagent",&entry,buf,sizeof(buf),&result) || !result) return 0;
        return entry.pw_uid;
    }();
    struct proc_bsdinfo info{};
    return owner==Owner::securityAgent && pid>1 && securityUID &&
        proc_pidinfo(pid,PROC_PIDTBSDINFO,0,&info,sizeof(info))==sizeof(info) &&
        info.pbi_uid==securityUID && info.pbi_ruid==securityUID &&
        appleSigned(pid,CFSTR("anchor apple and identifier \"com.apple.SecurityAgent\""));
#else
    return false;
#endif
}

// Only these non-interactive layers can be omitted from the capture.
// Only a small cursor-level layer owned by Apple's signed WindowServer, or
// on a locked Aqua session the full-display lock-screen NotificationCenter
// overlay owned by Apple's signed notificationcenterui, is allowed.
// A blocking notice must be included with its login window, never hidden.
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

#ifdef UR_SYSTEM_LOGIN_ONLY
bool systemNotice(const Target& notice,const Target& login) {
    if (!noticeFits(notice,login)) return false;
    struct proc_bsdinfo info{};
    return proc_pidinfo(notice.pid,PROC_PIDTBSDINFO,0,&info,sizeof(info))==sizeof(info) &&
        !info.pbi_uid && !info.pbi_ruid &&
        appleSigned(notice.pid,CFSTR("anchor apple and identifier \"com.apple.UserNotificationCenter\""));
}
#endif

// Use the same stack check at selection, on every frame, and before input.
// Never inspect window titles or text. At most one verified system notice
// may cover the login view. An unknown or second obstruction blocks both.
int windowStack(const Target& login,Role role,std::optional<Target>& notice) {
    notice.reset();
    const auto b=login.bounds;
    const auto content=CGRectMake(b.x,b.y,b.w,b.h);
    NSArray *above=CFBridgingRelease(CGWindowListCopyWindowInfo(
        kCGWindowListOptionOnScreenAboveWindow|kCGWindowListOptionIncludingWindow,login.id));
    bool found=false;
    for (NSDictionary *item in above) {
        CGRect frame{};
        NSDictionary *bounds=item[(__bridge id)kCGWindowBounds];
        if (!bounds || !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)bounds,&frame))
            return -21;
        const Target entry{[item[(__bridge id)kCGWindowNumber] unsignedIntValue],
                           [item[(__bridge id)kCGWindowOwnerPID] intValue],rect(frame)};
        if (entry.id==login.id) {
            if (found || entry.pid!=login.pid || boolean(item[(__bridge id)kCGWindowIsOnscreen])!=true)
                return -22;
            if (entry.bounds!=login.bounds) return -23;
            found=true;
        } else if (CGRectIntersectsRect(frame,content) && !allowedOverlay(item,frame,content,role)) {
#ifdef UR_SYSTEM_LOGIN_ONLY
            if (role==Role::loginWindow && !notice &&
                boolean(item[(__bridge id)kCGWindowIsOnscreen])==true && systemNotice(entry,login)) {
                notice=entry;
                continue;
            }
#endif
            return 2;
        }
    }
    return found ? 1 : -24;
}

bool visibleNotice(SCShareableContent *inventory,const Target& target) {
    bool found=false;
    for (SCWindow *item in inventory.windows) {
        if (item.windowID!=target.id) continue;
        if (found || !item.onScreen || !item.active || rect(item.frame)!=target.bounds ||
            item.owningApplication.processID!=target.pid) return false;
        found=true;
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
    if (!console.matches(expected.role) || console.uid!=expected.uid ||
        console.sessionOwner!=expected.sessionOwner) return -1;
    if (!CGPreflightScreenCaptureAccess()) return -2;
    if (!verifiedOwner(expected.window.pid,expected.window.owner,expected.role,expected.strategy)) return -20;
    if (expected.role==Role::loginWindow && (!expected.output ||
        expected.output->bounds!=expected.window.bounds)) return -25;
    if (!expected.window.eligible(expected.role,expected.strategy)) return -20;
    std::optional<Target> notice;
    const int stack=windowStack(expected.window.login(),expected.role,notice);
    if (stack<0) return stack;
    if (expected.output) {
        const auto d=expected.output->id;
        if (expected.strategy==Strategy::currentMain && d!=CGMainDisplayID()) return -25;
        if (!CGDisplayIsOnline(d) || !CGDisplayIsActive(d) || CGDisplayIsAsleep(d) ||
            CGDisplayIsInMirrorSet(d) || rect(CGDisplayBounds(d))!=expected.output->bounds) return -25;
    }
#ifdef UR_SYSTEM_LOGIN_ONLY
    if (ur::login::noticeDismissed(expected,stack,notice)) return boundNoticeDismissed;
#endif
    // In the local-only trial a transient overlay is a separate failure
    // classification. No screen bytes ever leave this process.
    if (stack!=1 || notice!=expected.window.notice) { steps|=256;return 2; }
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
        const auto app=item.owningApplication;
        Owner owner=Owner::loginWindow;
        if (![app.bundleIdentifier isEqualToString:@"com.apple.loginwindow"]) {
#ifdef UR_SYSTEM_LOGIN_ONLY
            // A Mach service bundle can lack a bundle ID in SCK. In that
            // case still require the exact signed identifier from SecCode.
            if (!app || (app.bundleIdentifier.length &&
                ![app.bundleIdentifier isEqualToString:@"com.apple.SecurityAgent"])) continue;
            owner=Owner::securityAgent;
#else
            continue;
#endif
        }
        steps|=1;
        if (!item.onScreen || !item.windowID || !rect(item.frame).valid()) continue;
        steps|=2;
        const auto pid=app.processID;
        if (!verifiedOwner(pid,owner,role,strategy)) continue;
        steps|=4;
        if (item.active) steps|=8;
        Window candidate{item.windowID,pid,rect(item.frame),true,true,false,owner};
        candidate.unobscured=windowStack(candidate.login(),role,candidate.notice)==1 &&
            (!candidate.notice || visibleNotice(inventory,*candidate.notice));
        if (candidate.unobscured) steps|=16;
        if (item.active) windows.push_back(candidate);
    }
    return choose(role,console,outputs,windows,strategy);
}

#ifndef UR_SYSTEM_LOGIN_ONLY
bool checkWallpaper(const Wallpaper& background,const Source& source) {
    const auto& target=background.target;
    if (!background.eligible(source,CGWindowLevelForKey(kCGDesktopWindowLevelKey)) ||
        getuid()!=source.uid || geteuid()!=source.uid) return false;
    struct proc_bsdinfo info{};
    if (proc_pidinfo(target.pid,PROC_PIDTBSDINFO,0,&info,sizeof(info))!=sizeof(info) ||
        info.pbi_uid!=source.uid || info.pbi_ruid!=source.uid ||
        !appleSigned(target.pid,CFSTR("anchor apple and identifier \"com.apple.wallpaper.agent\""))) return false;
    NSArray *items=CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionIncludingWindow,target.id));
    if (items.count!=1) return false;
    NSDictionary *item=items.firstObject;
    CGRect frame{};
    NSDictionary *bounds=item[(__bridge id)kCGWindowBounds];
    return [item[(__bridge id)kCGWindowNumber] unsignedIntValue]==target.id &&
        [item[(__bridge id)kCGWindowOwnerPID] intValue]==target.pid &&
        [item[(__bridge id)kCGWindowLayer] longLongValue]==background.layer &&
        boolean(item[(__bridge id)kCGWindowIsOnscreen])==true && bounds &&
        CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)bounds,&frame) &&
        rect(frame)==target.bounds;
}

// Start from an already verified login-only filter. Missing, ambiguous or
// unsupported wallpapers keep that filter unchanged. Do not include the
// desktop, Dock, other displays, child windows or notification overlays.
SCContentFilter *addLockedWallpaper(SCShareableContent *inventory,const Source& source,
                                    SCContentFilter *original,std::optional<Wallpaper>& selected) {
    selected.reset();
    if (@available(macOS 15.2,*)) {
        if (!original || !source.output || source.role!=Role::lockedAqua ||
            original.includedWindows.count!=1 || original.includedDisplays.count!=1) return original;
        SCDisplay *screen=original.includedDisplays.firstObject;
        SCWindow *login=original.includedWindows.firstObject;
        if (screen.displayID!=source.output->id || login.windowID!=source.window.id) return original;
        SCWindow *wall=nil;
        Wallpaper candidate{};
        for (SCWindow *item in inventory.windows) {
            const auto app=item.owningApplication;
            if (!item.onScreen || ![app.bundleIdentifier isEqualToString:@"com.apple.wallpaper.agent"]) continue;
            const Wallpaper next{{item.windowID,app.processID,rect(item.frame)},item.windowLayer};
            if (!next.eligible(source,CGWindowLevelForKey(kCGDesktopWindowLevelKey))) continue;
            if (wall || !checkWallpaper(next,source)) return original;
            wall=item;
            candidate=next;
        }
        if (!wall) return original;
        SCContentFilter *combined=[[SCContentFilter alloc] initWithDisplay:screen includingWindows:@[wall,login]];
        combined.includeMenuBar=NO;
        if (combined.style!=SCShareableContentStyleDisplay || combined.includedDisplays.count!=1 ||
            combined.includedDisplays.firstObject.displayID!=source.output->id) return original;
        std::vector<Target> included;
        for (SCWindow *item in combined.includedWindows)
            included.push_back({item.windowID,item.owningApplication.processID,rect(item.frame)});
        if (!candidate.matchesFilter(source,included) || !checkWallpaper(candidate,source)) return original;
        selected=candidate;
        return combined;
    }
    return original;
}
#endif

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
        const auto target=expected.window.login();
        SCWindow *notice=nil;
        if (expected.window.notice) {
            if (!expected.output || expected.role!=Role::loginWindow) return nil;
            for (SCWindow *item in inventory.windows) {
                if (item.windowID==expected.window.notice->id) notice=item;
            }
            if (!notice) return nil;
        }
        for (SCWindow *window in inventory.windows) {
            if (window.windowID!=target.id) continue;
            SCContentFilter *filter=nil;
            if (expected.output) {
                for (SCDisplay *output in inventory.displays) {
                    if (output.displayID!=expected.output->id) continue;
                    // Use the system compositor for the original positions and
                    // scale. No desktop, unrelated windows or other displays.
                    NSArray<SCWindow *> *windows=notice ? @[window,notice] : @[window];
                    filter=[[SCContentFilter alloc] initWithDisplay:output includingWindows:windows];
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
            std::vector<Target> included;
            for (SCWindow *item in filter.includedWindows)
                included.push_back({item.windowID,item.owningApplication.processID,rect(item.frame)});
            if (!expected.window.matchesFilter(included) ||
                observe(expected.role,inventory,strategy,expected.output ? expected.output->id : 0).source!=expected) return nil;
            steps|=128;
            *settings=configuration(target.bounds);
            return *settings ? filter : nil;
        }
    }
    return nil;
}
} // namespace preview
