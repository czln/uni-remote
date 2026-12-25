// System LoginWindow only. This agent has no network code or device keys.
// It never creates a desktop capture filter and never authenticates a user.
#if !defined(UR_SYSTEM_LOGIN_ONLY) || !defined(UR_WINDOW_PREVIEW)
#error "Build this program only with UR_SYSTEM_LOGIN_ONLY"
#endif
#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#include "Console.h"
#include "OutputPower.h"
#include "preview/MacWindow.h"
#include "preview/Headless.h"
#include "Endpoints.hpp"
#include "LoginInput.hpp"
#include "PeerCode.h"
#include "Surface.h"
#include <algorithm>
#include <cstdio>
#include <cstring>
#include <sys/resource.h>
#include <unistd.h>

namespace {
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
        @"屏幕录制%@，辅助功能%@。这些权限只供受信任并获单独授权的 Mac 在首次登录时访问系统登录窗口。是否允许由你和 macOS 决定。此处的状态不能证明重启后系统会接收输入。",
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

// Never change the display layout while the system owns authentication.
// If the current main output cannot be used, require one active output,
// independently of which displays ScreenCaptureKit chooses to enumerate.
CGDirectDisplayID loginOutput() {
    const auto main=CGMainDisplayID();
    if (screenReady(main)) return main;
    CGDirectDisplayID active[2]{};
    uint32_t count=0;
    if (CGGetActiveDisplayList(2,active,&count)!=kCGErrorSuccess || count!=1 ||
        !screenReady(active[0])) return 0;
    return active[0];
}
}

@interface URLoginAgent:NSObject<URFirstSurface>
- (void)run;
@end

@implementation URLoginAgent {
    NSXPCConnection *_connection;
    uint64_t _ticket,_lastTicket,_deadline;
    bool _registered,_playing,_ending,_confirmed;
    void (^_pending)(NSFileHandle *,uint32_t,uint32_t);
    preview::LoginOutput _headless;
    unsigned _windowRetries;
    CGDirectDisplayID _display;
    CGRect _bounds;
    ur::Link _link;
    URHost *_host;
    URLoginInput _input;
    dispatch_source_t _timer;
}

- (BOOL)valid:(uint64_t)ticket {
    return !_ending && _registered && ticket && ticket==_ticket &&
        ur::nowUS()<_deadline && permitted() &&
        ((_pending && _headless.live() && !_display) ||
         ((!_headless.live() || _headless.matches(_display)) && URCanUseExistingOutput()));
}

- (BOOL)send:(URAction)action key:(uint32_t)key x:(double)x y:(double)y
    shift:(bool)shift drag:(bool)drag {
    // Revalidate the specific signed system target immediately before delivery.
    // A disappearing surface cannot redirect an event to the user desktop.
    if (!_host || !_confirmed || !permitted() || !URCanUseExistingOutput() || !_display || _display!=loginOutput() ||
        !CGRectEqualToRect(_bounds,CGDisplayBounds(_display))) return NO;
    CGEventRef event=nullptr;
    if (action==URAction::keyDown || action==URAction::keyUp) {
        if (!URLoginKey(key)) return NO;
        event=CGEventCreateKeyboardEvent(nullptr,CGKeyCode(key),action==URAction::keyDown);
    } else {
        const CGPoint point=CGPointMake(_bounds.origin.x+std::min(_bounds.size.width-1,std::floor(x*_bounds.size.width)),
                                       _bounds.origin.y+std::min(_bounds.size.height-1,std::floor(y*_bounds.size.height)));
        const auto type=action==URAction::press ? kCGEventLeftMouseDown :
            action==URAction::release ? kCGEventLeftMouseUp : drag?kCGEventLeftMouseDragged:kCGEventMouseMoved;
        event=CGEventCreateMouseEvent(nullptr,type,point,kCGMouseButtonLeft);
        if (event && action!=URAction::move) CGEventSetIntegerValueField(event,kCGMouseEventClickState,1);
    }
    if (!event) return NO;
    CGEventSetFlags(event,shift?kCGEventFlagMaskShift:0);
    const pid_t target=[_host loginOwnerPID];
    const bool deliver=target>1 && (!_headless.live() || _headless.matches(_display)) && URCanUseExistingOutput();
    if (deliver) CGEventPostToPid(target,event);
    CFRelease(event);
    return deliver;
}

- (void)finish:(uint64_t)ticket {
    if (!ticket || _ticket!=ticket) return;
    _ticket=0;_playing=false;
    auto pending=_pending;
    _pending=nil;
    if (!permitted() || !URCanUseExistingOutput() || (_headless.live() && !_headless.matches(_display)))
        _input.clear();
    else _input.reset([self](URAction type,uint32_t key,double x,double y,bool shift,bool drag) {
        return [self send:type key:key x:x y:y shift:shift drag:drag];
    });
    _confirmed=false;
    [_host stop];
    _host=nil;
    if (_link) _link->stop();
    _link.reset();
    _display=0;_bounds=CGRectZero;
    _headless.stop();
    if (pending) pending(nil,0,0);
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
    const auto display=loginOutput();
    if (!display || (_headless.live() && !_headless.matches(display))) return [self finish:ticket];
    const auto strategy=display==CGMainDisplayID() ? preview::Strategy::currentMain :
                                                   preview::Strategy::existingOutput;
    const auto choice=preview::observe(preview::Role::loginWindow,inventory,strategy);
    if (!choice.source && choice.reason==preview::Reason::noWindow &&
        _headless.live() && _windowRetries<10) {
        ++_windowRetries;
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW,100*NSEC_PER_MSEC),dispatch_get_main_queue(),^{
            if (self->_ticket==ticket && self->_pending) [self selectOutput:ticket attempts:0];
        });
        return;
    }
    if (!choice.source || !choice.source->output || choice.source->output->id!=display ||
        preview::checkBoundWindow(*choice.source)!=1) return [self finish:ticket];
    const auto bounds=choice.source->window.bounds;
    const auto size=preview::previewSize(bounds);
    if (!size || bounds.x!=std::trunc(bounds.x) || bounds.y!=std::trunc(bounds.y) ||
        bounds.w!=std::trunc(bounds.w) || bounds.h!=std::trunc(bounds.h))
        return [self finish:ticket];
    _display=display;
    _bounds=CGRectMake(bounds.x,bounds.y,bounds.w,bounds.h);
    if (loginOutput()!=display || !CGRectEqualToRect(_bounds,CGDisplayBounds(display)))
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
    reply(pipe,size->width,size->height);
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
    if (!URCanUseExistingOutput()) return [self finish:ticket];
    [SCShareableContent getShareableContentExcludingDesktopWindows:NO onScreenWindowsOnly:YES
        completionHandler:^(SCShareableContent *inventory,NSError *error) {
            dispatch_async(dispatch_get_main_queue(),^{
                [self bindWindow:ticket inventory:error ? nil : inventory];
            });
        }];
}

- (void)prepare:(uint64_t)ticket displayMode:(uint32_t)mode
    reply:(void (^)(NSFileHandle *,uint32_t,uint32_t))reply {
    dispatch_async(dispatch_get_main_queue(),^{
        // A mode never authorizes changes to an existing display. A fresh
        // output requires an explicit request AND a positively bare console.
        if (!self->_registered || self->_ending || self->_ticket || !ticket ||
            ticket<=self->_lastTicket || mode>URLoginModeCount || !permitted()) {reply(nil,0,0);return;}
        self->_ticket=self->_lastTicket=ticket;
        self->_windowRetries=0;
        self->_deadline=ur::nowUS()+120000000ULL;
        self->_pending=[reply copy];
        // Finish below the broker's 7.5 s preparation timeout, even if the
        // OS never returns an inventory. A late callback cannot bind a new ticket.
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW,6*NSEC_PER_SEC),dispatch_get_main_queue(),^{
            if (self->_ticket==ticket && self->_pending) [self finish:ticket];
        });
        if (!URCanUseExistingOutput()) {
            const auto requested=URLoginDisplayForMode(mode);
            if (!mode || !self->_headless.start(requested.width,requested.height,requested.hz))
                return [self finish:ticket];
        } else if (mode && !URCanChangeLayout()) return [self finish:ticket];
        [self selectOutput:ticket attempts:40];
    });
}

- (void)start:(uint64_t)ticket reply:(void (^)(BOOL))reply {
    dispatch_async(dispatch_get_main_queue(),^{
        if (![self valid:ticket] || self->_playing || !self->_host || !self->_link ||
            !self->_display || self->_display!=loginOutput() ||
            !CGRectEqualToRect(self->_bounds,CGDisplayBounds(self->_display))) {
            [self finish:ticket];reply(NO);return;
        }
        self->_playing=true;
        [self->_host start];
        reply(YES);
    });
}

- (void)input:(uint64_t)ticket action:(uint32_t)action key:(uint32_t)key
    x:(double)x y:(double)y reply:(void (^)(BOOL))reply {
    dispatch_async(dispatch_get_main_queue(),^{
        if (![self valid:ticket] || !self->_playing || !self->_link ||
            self->_link->status()!=ur::running || !self->_host) { reply(NO);return; }
        // Only the registered broker can call this endpoint. It requires
        // the viewer's explicit watching confirmation before forwarding input.
        // A reset or malformed event cannot confirm a new surface.
        bool ok=self->_input.handle(URAction(action),key,x,y,[self](URAction type,uint32_t k,double u,double v,bool shift,bool drag) {
            if (!self->_confirmed) {
                if (![self->_host confirmLoginSurface]) return false;
                self->_confirmed=true;
            }
            return bool([self send:type key:k x:u y:v shift:shift drag:drag]);
        });
        if (!ok) [self finish:ticket];
        reply(ok);
    });
}
- (void)close:(uint64_t)ticket {
    dispatch_async(dispatch_get_main_queue(),^{ [self finish:ticket]; });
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
