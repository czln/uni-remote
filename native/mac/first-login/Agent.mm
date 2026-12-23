// System LoginWindow only. This agent has no network code or device keys.
// It never creates a desktop capture filter and never authenticates a user.
#ifndef UR_SYSTEM_LOGIN_ONLY
#error "Build this program only with UR_SYSTEM_LOGIN_ONLY"
#endif
#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#include "Console.h"
#include "Display.h"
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
    return display && CGMainDisplayID()==display && CGDisplayIsOnline(display) &&
        CGDisplayIsActive(display) && !CGDisplayIsInMirrorSet(display) && !CGRectIsEmpty(CGDisplayBounds(display));
}
}

@interface URLoginAgent:NSObject<URFirstSurface>
- (void)run;
@end

@implementation URLoginAgent {
    NSXPCConnection *_connection;
    uint64_t _ticket,_lastTicket,_deadline;
    bool _registered,_playing,_ending;
    void *_temporary;
    CGDirectDisplayID _display;
    CGRect _bounds;
    ur::Link _link;
    URHost *_host;
    URLoginInput _input;
    dispatch_source_t _timer;
}

- (BOOL)valid:(uint64_t)ticket {
    return !_ending && _registered && ticket && ticket==_ticket &&
        ur::nowUS()<_deadline && permitted();
}

- (BOOL)send:(URAction)action key:(uint32_t)key x:(double)x y:(double)y
    shift:(bool)shift drag:(bool)drag {
    // Revalidate the specific signed system target immediately before delivery.
    // A disappearing surface cannot redirect an event to the user desktop.
    if (!_host || !permitted() || !screenReady(_display) ||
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
    if (target>1) CGEventPostToPid(target,event);
    CFRelease(event);
    return target>1;
}

- (void)finish:(uint64_t)ticket {
    if (!ticket || _ticket!=ticket) return;
    _ticket=0;_playing=false;
    _input.reset([self](URAction type,uint32_t key,double x,double y,bool shift,bool drag) {
        return [self send:type key:key x:x y:y shift:shift drag:drag];
    });
    [_host stop];
    _host=nil;
    if (_link) _link->stop();
    _link.reset();
    _display=0;_bounds=CGRectZero;
    if (_temporary) { ur_display_retire(_temporary);_temporary=nullptr; }
}

- (void)end {
    if (_ending) return;
    _ending=true;
    [self finish:_ticket];
    if (_timer) dispatch_source_cancel(_timer);
    [_connection invalidate];
    [NSApp terminate:nil];
}

- (void)waitForDisplay:(uint64_t)ticket attempts:(int)attempts
     reply:(void (^)(NSFileHandle *,uint32_t,uint32_t))reply {
    if (![self valid:ticket]) { [self finish:ticket];reply(nil,0,0);return; }
    const int status=_temporary?ur_display_promote(_temporary):1;
    if (status<0 || !attempts) { [self finish:ticket];reply(nil,0,0);return; }
    if (status==0 || !screenReady(_display)) {
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW,100*NSEC_PER_MSEC),dispatch_get_main_queue(),^{
            [self waitForDisplay:ticket attempts:attempts-1 reply:reply];
        });
        return;
    }
    _bounds=CGDisplayBounds(_display);
    const auto w=_bounds.size.width,h=_bounds.size.height;
    const auto scale=std::min(1920./w,1080./h);
    const int width=2*int(w*scale/2), height=2*int(h*scale/2);
    if (width<16 || height<16 || width>1920 || height>1080) {
        [self finish:ticket];reply(nil,0,0);return;
    }
    _link=std::make_shared<ur::Channel>(ur::StreamFormat{width,height,30,40000,true});
    const int fd=_link->openPair();
    if (fd<0) { [self finish:ticket];reply(nil,0,0);return; }
    NSFileHandle *pipe=[[NSFileHandle alloc] initWithFileDescriptor:fd closeOnDealloc:YES];
    if (!pipe) { ::close(fd);[self finish:ticket];reply(nil,0,0);return; }
    _host=[[URHost alloc] initWithLink:_link display:_display authentication:YES];
    if (!_host) { [self finish:ticket];reply(nil,0,0);return; }
    reply(pipe,width,height);
}

- (void)prepare:(uint64_t)ticket displayMode:(uint32_t)mode
    reply:(void (^)(NSFileHandle *,uint32_t,uint32_t))reply {
    dispatch_async(dispatch_get_main_queue(),^{
        if (!self->_registered || self->_ending || self->_ticket || !ticket ||
            ticket<=self->_lastTicket || mode>8 || !permitted()) {reply(nil,0,0);return;}
        self->_ticket=self->_lastTicket=ticket;
        self->_deadline=ur::nowUS()+120000000ULL;
        self->_display=CGMainDisplayID();
        if (!screenReady(self->_display) && mode && ur_display_headless()) {
            // Pre-create the owner's chosen desktop mode. The screen stream
            // itself is still loginwindow-only with a hard 1080p30 ceiling.
            constexpr int sizes[][2]={{1920,1080},{2560,1600},{3024,1964},{3840,2160}};
            const auto &size=sizes[(mode-1)/2];
            self->_temporary=ur_display_open(size[0],size[1],mode%2?60:120);
            self->_display=ur_display_id(self->_temporary);
        }
        [self waitForDisplay:ticket attempts:30 reply:reply];
    });
}

- (void)start:(uint64_t)ticket reply:(void (^)(BOOL))reply {
    dispatch_async(dispatch_get_main_queue(),^{
        if (![self valid:ticket] || self->_playing || !self->_host || !self->_link ||
            !screenReady(self->_display)) { reply(NO);return; }
        self->_playing=true;
        [self->_host start];
        reply(YES);
    });
}

- (void)input:(uint64_t)ticket action:(uint32_t)action key:(uint32_t)key
    x:(double)x y:(double)y reply:(void (^)(BOOL))reply {
    dispatch_async(dispatch_get_main_queue(),^{
        if (![self valid:ticket] || !self->_playing || !self->_link ||
            self->_link->status()!=ur::running || ![self->_host loginOwnerPID]) { reply(NO);return; }
        bool ok=self->_input.handle(URAction(action),key,x,y,[self](URAction type,uint32_t k,double u,double v,bool shift,bool drag) {
            return [self send:type key:k x:u y:v shift:shift drag:drag];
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
