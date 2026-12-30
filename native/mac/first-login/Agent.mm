// System LoginWindow only. This agent has no network code or device keys.
// It never creates a desktop capture filter and never authenticates a user.
#if !defined(UR_SYSTEM_LOGIN_ONLY) || !defined(UR_WINDOW_PREVIEW)
#error "Build this program only with UR_SYSTEM_LOGIN_ONLY"
#endif
#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <IOKit/pwr_mgt/IOPMLib.h>
#include "Console.h"
#include "OutputPower.h"
#include "preview/MacWindow.h"
#include "preview/Headless.h"
#include "Endpoints.hpp"
#include "LoginInput.hpp"
#include "LoginClick.hpp"
#include "NoticeTransition.hpp"
#include "PeerCode.h"
#include "Surface.h"
#include <algorithm>
#include <cstdio>
#include <cstring>
#include <os/log.h>
#include <sys/resource.h>
#include <unistd.h>

namespace {
// Declare the role on the signed LoginWindow executable itself, never on
// the network service or a shared library. WindowServer consults this
// Mach-O section independently of launchd's LimitLoadToSessionType.
[[gnu::used,gnu::section("__CGPreLoginApp,__cgpreloginapp")]]
constexpr unsigned char loginWindowRole=0;

bool permitted() {
    return ur_console_matches(true) && CGPreflightScreenCaptureAccess() &&
           CGPreflightPostEventAccess() && AXIsProcessTrusted();
}

// The owner can open the installed, verified GUI component as an ordinary
// user to review permissions. No XPC or video is possible on this path.
int showPermissions(bool preflightOnly) {
    if (!URConsentUIAllowed() || (ur_console_flags()&15)!=7) return 77;
    if (preflightOnly) {
        const bool screen=CGPreflightScreenCaptureAccess();
        const bool input=AXIsProcessTrusted() && CGPreflightPostEventAccess();
        // Restricted to the logged-in console user. This says nothing about
        // TCC decisions in the separate system LoginWindow environment.
        if ((ur_console_flags()&15)!=7 || !URConsentUIAllowed()) return 77;
        return std::printf("UR_ACCESS %d %d\n",int(screen),int(input))==14 ? 0:74;
    }
    [NSApplication sharedApplication];
    [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
    [NSApp finishLaunching];
    [NSApp activate];
    NSAlert *alert=[NSAlert new];
    alert.messageText=@"Uni Remote 登录窗口权限";
    const bool screen=CGPreflightScreenCaptureAccess();
    const bool input=AXIsProcessTrusted() && CGPreflightPostEventAccess();
    alert.informativeText=[NSString stringWithFormat:
        @"屏幕录制%@，辅助功能%@。这些权限只供受信任并获单独授权的主控设备在首次登录时访问系统登录窗口。是否允许由你和 macOS 决定。此处的状态不能证明重启后系统会接收输入。",
        screen?@"已授权":@"未确认",input?@"已授权":@"未确认"];
    [alert addButtonWithTitle:@"关闭"];
    if (!screen) [alert addButtonWithTitle:@"请求屏幕录制"];
    if (!input) [alert addButtonWithTitle:@"请求辅助功能"];
    auto choice=[alert runModal];
    if (!screen && choice==NSAlertSecondButtonReturn) CGRequestScreenCaptureAccess();
    if (!input && choice==(screen?NSAlertSecondButtonReturn:NSAlertThirdButtonReturn)) {
        NSDictionary *options=@{(__bridge id)kAXTrustedCheckOptionPrompt:@YES};
        AXIsProcessTrustedWithOptions((__bridge CFDictionaryRef)options);
    }
    return 0;
}

bool screenReady(CGDirectDisplayID display) {
    return display && CGDisplayIsOnline(display) &&
        CGDisplayIsActive(display) && !CGDisplayIsAsleep(display) &&
        !CGDisplayIsInMirrorSet(display) && !CGRectIsEmpty(CGDisplayBounds(display));
}

// Never substitute a different active panel for the selected main screen.
// If we own an extension, select it separately by its exact ID and serial.
CGDirectDisplayID loginOutput() {
    const auto main=CGMainDisplayID();
    return screenReady(main) ? main : 0;
}
}

@interface URLoginAgent:NSObject<URFirstSurface>
- (void)run;
@end

@implementation URLoginAgent {
    NSXPCConnection *_connection;
    uint64_t _ticket,_lastTicket,_deadline;
    bool _registered,_playing,_ending,_confirmed,_canOfferWake,_refreshing;
    CGDirectDisplayID _sleepingMain;
    uint64_t _wakeTicket;
    bool _detached;
    IOPMAssertionID _activity;
    URSurfaceReply _pending;
    preview::LoginOutput _headless;
    unsigned _windowRetries;
    CGDirectDisplayID _display;
    CGRect _bounds;
    preview::Window _window;
    ur::login::LoginPointer _pointer;
    ur::Link _link;
    URHost *_host;
    URLoginInput _input;
    dispatch_source_t _timer;
}

- (CGDirectDisplayID)selectedOutput {
    if (_headless.live()) return _headless.idForCapture();
    if (_detached && !URDetachedFallback()) return 0;
    return loginOutput();
}

- (void)releaseActivity {
    if (_activity!=kIOPMNullAssertionID) IOPMAssertionRelease(_activity);
    _activity=kIOPMNullAssertionID;
    _refreshing=false;
}

- (BOOL)valid:(uint64_t)ticket {
    return !_ending && _registered && ticket && ticket==_ticket &&
        permitted() &&
        ((_pending && (_refreshing || _headless.live()) && !_display) ||
         (URDrawableTarget([self selectedOutput]) && (!_display || [self selectedOutput]==_display)));
}

- (BOOL)inputBound {
    // loginOwnerPID rechecks the signed login window, any notice, and
    // their exact position in the current frame's window stack.
    return _host && _confirmed && _window.pid>1 && permitted() &&
        URDrawableTarget(_display) && _display==[self selectedOutput] &&
        CGRectEqualToRect(_bounds,CGDisplayBounds(_display)) &&
        (!_headless.live() || _headless.matches(_display)) && [_host loginOwnerPID]==_window.pid &&
        (!_window.notice || ![_host loginInputFloor]);
}

- (BOOL)send:(URAction)action key:(uint32_t)key x:(double)x y:(double)y shift:(bool)shift {
    // Keys and drags stay pinned to the verified login process. In
    // particular, the session click path cannot receive a keyboard event.
    if (action==URAction::keyDown || action==URAction::keyUp) {
        if (!URLoginKey(key)) return NO;
        auto event=CGEventCreateKeyboardEvent(nullptr,CGKeyCode(key),action==URAction::keyDown);
        if (!event) return NO;
        CGEventSetFlags(event,shift?kCGEventFlagMaskShift:0);
        const bool bound=[self inputBound];
        if (bound) CGEventPostToPid(_window.pid,event);
        CFRelease(event);
        return bound;
    }
    const auto point=preview::pointerPoint(_window.bounds,x,y);
    if (!point || ![self inputBound]) return NO;
    return _pointer.handle(_window,action,*point,shift,ur::nowUS(),
        [self](URAction type,preview::PointerPoint p,bool shifted) {
            const auto kind=type==URAction::press ? kCGEventLeftMouseDown :
                type==URAction::release ? kCGEventLeftMouseUp : kCGEventLeftMouseDragged;
            auto event=CGEventCreateMouseEvent(nullptr,kind,CGPointMake(p.x,p.y),kCGMouseButtonLeft);
            if (!event) return false;
            if (type!=URAction::move) CGEventSetIntegerValueField(event,kCGMouseEventClickState,1);
            CGEventSetFlags(event,shifted?kCGEventFlagMaskShift:0);
            const bool ok=[self inputBound];
            if (ok) CGEventPostToPid(self->_window.pid,event);
            CFRelease(event);
            return ok;
        },[self](const ur::login::Click& click) {
            const auto ticket=self->_ticket,started=ur::nowUS();
            return ur::login::submitSessionClick(self->_window,click,^bool{
                return ticket && self->_ticket==ticket && self->_playing && self->_link &&
                    self->_link->status()==ur::running && [self inputBound] && ur::nowUS()-started<500000;
            });
        });
}

- (void)cancelPendingClick {
    if (_pointer.needsRelease()) return;
    _pointer.clear();
    _input.cancelPointer();
}

- (void)finish:(uint64_t)ticket {
    if (!ticket || _ticket!=ticket) return;
    _ticket=0;_playing=false;
    auto pending=_pending;
    _pending=nil;
    [self cancelPendingClick];
    if (!permitted() || !URDrawableTarget(_display) || (_headless.live() && !_headless.matches(_display)))
        _input.clear();
    else _input.reset([self](URAction type,uint32_t key,double x,double y,bool shift,bool) {
        return [self send:type key:key x:x y:y shift:shift];
    });
    _confirmed=false;
    [_host stop];
    _host=nil;
    if (_link) _link->stop();
    _link.reset();
    _display=0;_bounds=CGRectZero;_window={};_pointer.clear();
    _headless.stop();
    [self releaseActivity];
    if (pending && _canOfferWake && permitted() && URReadPhysicalState()==URPhysicalSleeping &&
        CGMainDisplayID()==_sleepingMain) {
        _wakeTicket=ticket;
        pending(nil,0,URNeedsWake,NO);
    } else if (pending) pending(nil,0,0,NO);
    _canOfferWake=false;
}

- (void)end {
    if (_ending) return;
    _ending=true;
    [self finish:_ticket];
    if (_timer) dispatch_source_cancel(_timer);
    [_connection invalidate];
    [NSApp terminate:nil];
}

- (void)bindWindow:(uint64_t)ticket inventory:(SCShareableContent *)inventory {
    if (ticket!=_ticket || !_pending) return;
    if (!inventory || ![self valid:ticket]) return [self finish:ticket];
    const auto display=[self selectedOutput];
    if (!display || (_headless.live() && !_headless.matches(display))) return [self finish:ticket];
    const auto strategy=display==CGMainDisplayID() ? preview::Strategy::currentMain :
                                                   preview::Strategy::existingOutput;
    const auto choice=preview::observe(preview::Role::loginWindow,inventory,strategy,display);
    if (!choice.source && choice.reason==preview::Reason::noWindow &&
        (_headless.live() || _detached) && _windowRetries<10) {
        ++_windowRetries;
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW,100*NSEC_PER_MSEC),dispatch_get_main_queue(),^{
            if (self->_ticket==ticket && self->_pending) [self selectOutput:ticket attempts:0];
        });
        return;
    }
    if (!choice.source || !choice.source->output || choice.source->output->id!=display ||
        preview::checkBoundWindow(*choice.source)!=1) {
        os_log_error(OS_LOG_DEFAULT,"Uni Remote login selection failed (reason %{public}u)",
                     unsigned(choice.reason));
        return [self finish:ticket];
    }
    const auto bounds=choice.source->window.bounds;
    const auto size=preview::previewSize(bounds);
    if (!size || bounds.x!=std::trunc(bounds.x) || bounds.y!=std::trunc(bounds.y) ||
        bounds.w!=std::trunc(bounds.w) || bounds.h!=std::trunc(bounds.h))
        return [self finish:ticket];
    _display=display;
    _bounds=CGRectMake(bounds.x,bounds.y,bounds.w,bounds.h);
    _window=choice.source->window;
    if ([self selectedOutput]!=display || !CGRectEqualToRect(_bounds,CGDisplayBounds(display)))
        return [self finish:ticket];
    _link=std::make_shared<ur::Channel>(
        ur::StreamFormat{size->width,size->height,30,40000,true},ur::Diagnostics::disabled);
    const int fd=_link->openPair();
    if (fd<0) return [self finish:ticket];
    NSFileHandle *pipe=[[NSFileHandle alloc] initWithFileDescriptor:fd closeOnDealloc:YES];
    if (!pipe) { ::close(fd);return [self finish:ticket]; }
    _host=[[URHost alloc] initWithLink:_link previewSource:*choice.source];
    if (!_host || ![self valid:ticket]) return [self finish:ticket];
    auto reply=_pending;
    _pending=nil;
    reply(pipe,size->width,size->height,_window.notice.has_value());
}

- (void)selectOutput:(uint64_t)ticket attempts:(int)attempts {
    if (![self valid:ticket] || !_pending) return [self finish:ticket];
    if (_headless.live()) {
        const int result=_headless.state();
        if (result<0 || (!result && attempts<=0)) return [self finish:ticket];
        if (!result) {
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW,50*NSEC_PER_MSEC),dispatch_get_main_queue(),^{
                [self selectOutput:ticket attempts:attempts-1];
            });
            return;
        }
    }
    if (!URDrawableTarget([self selectedOutput])) return [self finish:ticket];
    [SCShareableContent getShareableContentExcludingDesktopWindows:NO onScreenWindowsOnly:YES
        completionHandler:^(SCShareableContent *inventory,NSError *error) {
            dispatch_async(dispatch_get_main_queue(),^{
                [self bindWindow:ticket inventory:error ? nil : inventory];
            });
        }];
}

// An unplugged Mac can retain its old sleeping HDMI record or show a
// drawable but blank system placeholder. No controller can request this
// path for an attached sink. Re-read the hardware before and after activity.
- (void)awaitDetached:(uint64_t)ticket mode:(uint32_t)mode stable:(unsigned)stable {
    if (!_pending || _ticket!=ticket) return;
    if (!permitted() || URReadPhysicalState()!=URPhysicalDetached) return [self finish:ticket];
    const bool fallback=URDetachedFallback();
    const unsigned kind=fallback ? 1 : URBareConsole() ? 2 : 0;
    if (kind && stable==kind) {
        [self releaseActivity];
        const auto size=URLoginDisplayForMode(mode);
        if (!fallback && !_headless.start(size.width,size.height,size.hz)) return [self finish:ticket];
        [self selectOutput:ticket attempts:40];
        return;
    }
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW,100*NSEC_PER_MSEC),dispatch_get_main_queue(),^{
        [self awaitDetached:ticket mode:mode stable:kind];
    });
}

- (void)awaitWake:(uint64_t)ticket {
    if (!_pending || _ticket!=ticket) return;
    if (!permitted() || CGMainDisplayID()!=_sleepingMain) return [self finish:ticket];
    if (URReadPhysicalState()==URPhysicalReady && URDrawableTarget(_sleepingMain)) {
        [self releaseActivity];
        [self selectOutput:ticket attempts:40];
        return;
    }
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW,100*NSEC_PER_MSEC),dispatch_get_main_queue(),^{
        [self awaitWake:ticket];
    });
}

- (void)prepare:(uint64_t)ticket displayMode:(uint32_t)mode reply:(URSurfaceReply)reply {
    dispatch_async(dispatch_get_main_queue(),^{
        const bool wake=(mode&URConfirmedWake)!=0;
        const auto selected=mode&~URConfirmedWake;
        if (!self->_registered || self->_ending || self->_ticket || !ticket ||
            ticket<=self->_lastTicket || selected>URLoginModeCount || !permitted() ||
            (wake && (!self->_wakeTicket || self->_wakeTicket!=self->_lastTicket ||
                      self->_sleepingMain!=CGMainDisplayID()))) {reply(nil,0,0,NO);return;}
        self->_wakeTicket=0;
        const auto state=URReadPhysicalState();
        if (!selected && state==URPhysicalDetached) {reply(nil,0,URMissingPhysical,NO);return;}
        if (state==URPhysicalUnknown || state==URPhysicalNoMain) {reply(nil,0,0,NO);return;}
        self->_detached=state==URPhysicalDetached;
        self->_canOfferWake=!wake && state==URPhysicalSleeping;
        self->_sleepingMain=CGMainDisplayID();
        self->_ticket=self->_lastTicket=ticket;
        self->_windowRetries=0;
        self->_pending=[reply copy];
        // Finish below the broker's 7.5 s preparation timeout, even if the
        // OS never returns an inventory. A late callback cannot bind a new ticket.
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW,6*NSEC_PER_SEC),dispatch_get_main_queue(),^{
            if (self->_ticket==ticket && self->_pending) [self finish:ticket];
        });
        if (self->_detached && !URBareConsole()) {
            if (!selected || !permitted() || (!URDetachedFallback() && !URDormantDetachedOutput()) ||
                URReadPhysicalState()!=URPhysicalDetached ||
                IOPMAssertionDeclareUserActivity(CFSTR("Uni Remote detached system login"),
                  kIOPMUserActiveRemote,&self->_activity)!=kIOReturnSuccess) return [self finish:ticket];
            self->_refreshing=true;
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW,250*NSEC_PER_MSEC),dispatch_get_main_queue(),^{
                [self awaitDetached:ticket mode:selected stable:0];
            });
            return;
        }
        if (wake && state==URPhysicalSleeping) {
            if (!permitted() || self->_sleepingMain!=CGMainDisplayID() ||
                URReadPhysicalState()!=URPhysicalSleeping ||
                IOPMAssertionDeclareUserActivity(CFSTR("Uni Remote approved login wake"),
                  kIOPMUserActiveRemote,&self->_activity)!=kIOReturnSuccess) return [self finish:ticket];
            self->_refreshing=true;
            [self awaitWake:ticket];
            return;
        }
        if (state==URPhysicalSleeping || ![self selectedOutput]) {
            const auto requested=URLoginDisplayForMode(selected);
            if (!selected || !self->_headless.start(requested.width,requested.height,requested.hz,
                                                   state==URPhysicalSleeping))
                return [self finish:ticket];
        }
        [self selectOutput:ticket attempts:40];
    });
}

- (void)start:(uint64_t)ticket reply:(void (^)(BOOL))reply {
    dispatch_async(dispatch_get_main_queue(),^{
        if (![self valid:ticket] || self->_playing || !self->_host || !self->_link ||
            !self->_display || self->_display!=[self selectedOutput] ||
            !CGRectEqualToRect(self->_bounds,CGDisplayBounds(self->_display))) {
            [self finish:ticket];reply(NO);return;
        }
        self->_playing=true;
        [self->_host start];
        reply(YES);
    });
}

- (BOOL)discardNoticeInput:(uint64_t)frame {
    return ur::login::NoticeTransition::reconcile(_window,[_host loginInputFloor],frame,[self] {
        // Do not synthesize a release, replay a click, or inherit modifiers
        // from the two-window surface. The signed login PID stays pinned.
        self->_pointer.clear();
        self->_input.clear();
    });
}

- (void)input:(uint64_t)ticket action:(uint32_t)action key:(uint32_t)key
    x:(double)x y:(double)y acknowledged:(uint64_t)frame reply:(void (^)(BOOL))reply {
    dispatch_async(dispatch_get_main_queue(),^{
        if (![self valid:ticket] || !self->_playing || !self->_link ||
            self->_link->status()!=ur::running || !self->_host) { reply(NO);return; }
        if ([self discardNoticeInput:frame]) { reply(YES);return; }
        if (URAction(action)==URAction::reset) [self cancelPendingClick];
        // Only the registered broker can call this endpoint. It requires
        // the viewer's explicit watching confirmation before forwarding input.
        // A reset or malformed event cannot confirm a new surface.
        bool ok=self->_input.handle(URAction(action),key,x,y,[self](URAction type,uint32_t k,double u,double v,bool shift,bool) {
            if (!self->_confirmed) {
                if (![self->_host confirmLoginSurface]) return false;
                self->_confirmed=true;
            }
            return bool([self send:type key:k x:u y:v shift:shift]);
        });
        // The notice may have disappeared during the AX hit test. Recheck
        // the binding without retrying the event or requesting a handoff.
        if (!ok && self->_window.notice && ![self inputBound] && [self discardNoticeInput:frame]) ok=true;
        if (!ok) [self finish:ticket];
        reply(ok);
    });
}
- (void)close:(uint64_t)ticket {
    dispatch_async(dispatch_get_main_queue(),^{
        if (self->_wakeTicket==ticket) self->_wakeTicket=0;
        if (self->_ticket==ticket) self->_canOfferWake=false;
        [self finish:ticket];
    });
}

- (void)run {
    _connection=[[NSXPCConnection alloc] initWithMachServiceName:URMachName options:NSXPCConnectionPrivileged];
    if (!URRestrictConnection(_connection,URComponent::broker)) { [self end];return; }
    _connection.exportedInterface=[NSXPCInterface interfaceWithProtocol:@protocol(URFirstSurface)];
    _connection.exportedObject=self;
    _connection.remoteObjectInterface=[NSXPCInterface interfaceWithProtocol:@protocol(URFirstRegistrar)];
    __weak URLoginAgent *weakSelf=self;
    dispatch_block_t stop=^{dispatch_async(dispatch_get_main_queue(),^{[weakSelf end];});};
    _connection.interruptionHandler=stop;
    _connection.invalidationHandler=stop;
    [_connection resume];
    _deadline=ur::nowUS()+10000000;
    _timer=dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER,0,0,dispatch_get_main_queue());
    dispatch_source_set_timer(_timer,DISPATCH_TIME_NOW,250*NSEC_PER_MSEC,20*NSEC_PER_MSEC);
    dispatch_source_set_event_handler(_timer,^{
        if (!ur_console_matches(true) || (!self->_registered && ur::nowUS()>=self->_deadline)) {
            [self end];return;
        }
        if (self->_registered && !permitted()) { [self end];return; }
        if (self->_ticket && (![self valid:self->_ticket] || (self->_link && !self->_link->alive()))) {
            [self finish:self->_ticket];
        }
    });
    dispatch_resume(_timer);
    id<URFirstRegistrar> broker=[_connection remoteObjectProxyWithErrorHandler:^(NSError *error){stop();}];
    [broker registerSurface:^(BOOL accepted){
        dispatch_async(dispatch_get_main_queue(),^{
            if (!accepted || !permitted()) { [self end];return; }
            self->_registered=true;
            // Non-interactive capability check, once per agent. A private
            // state table probes WindowServer access without creating or
            // posting any input, querying keyboard state or opening a UI.
            auto probe=CGEventSourceCreate(kCGEventSourceStatePrivate);
            os_log(OS_LOG_DEFAULT,"Uni Remote login event source available: %{public}d",int(probe!=nullptr));
            if (probe) CFRelease(probe);
        });
    }];
}
@end

int main(int argc,char **argv) {
    @autoreleasepool {
        const rlimit none={0,0};
        if (setrlimit(RLIMIT_CORE,&none)) return 64;
        if (getuid()!=0 && argc==2 && !std::strcmp(argv[1],"--check-access"))
            return showPermissions(true);
        if (argc!=1) return 64;
        if (getuid()!=0) return showPermissions(false);
        if (getppid()!=1 || !URVerifySelf(URComponent::agent)) return 77;
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyProhibited];
        [NSApp finishLaunching];
        for (int attempt=0;attempt<150 && !ur_console_matches(true);attempt++) {
            [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:.1]];
        }
        if (!permitted()) return 77;
        URLoginAgent *agent=[URLoginAgent new];
        [agent run];
        [NSApp run];
    }
    return 0;
}
