// This process never runs with GUI or administrative privileges. It only
// accepts explicitly enrolled certificates and has no ability to pair.
#import "Server.h"
#import "Enrollment.h"
#import "TLS.h"
#import "Wire.h"
#import "VideoRelay.h"
#include "Phase.hpp"
#include "BrokerLifetime.hpp"
#include "LocalNetwork.hpp"
#ifndef UR_FIRST_LOOPBACK
#include "Beacon.h"
#endif
#import <SystemConfiguration/SystemConfiguration.h>
#include <unistd.h>

using namespace ur::login;
#ifdef UR_FIRST_LOOPBACK
extern "C" bool URFirstTestConsoleOwner(void);
#endif
namespace {
uint64_t monotonicMS() { return clock_gettime_nsec_np(CLOCK_UPTIME_RAW)/1000000; }
dispatch_data_t copyBytes(const void *bytes,size_t n) {
    return dispatch_data_create(bytes,n,dispatch_get_main_queue(),DISPATCH_DATA_DESTRUCTOR_DEFAULT);
}
uint32_t peerIP(nw_connection_t connection) {
    nw_endpoint_t peer=nw_connection_copy_endpoint(connection);
    if (!peer || nw_endpoint_get_type(peer)!=nw_endpoint_type_address) return 0;
    auto address=(const sockaddr_in *)nw_endpoint_get_address(peer);
    if (!address || address->sin_family!=AF_INET || address->sin_len<sizeof(sockaddr_in)) return 0;
    return ntohl(address->sin_addr.s_addr);
}
bool consoleBelongsToOwner() {
#ifdef UR_FIRST_LOOPBACK
    // Controlled by an isolated in-memory fixture, without any OS login.
    return URFirstTestConsoleOwner();
#else
    uid_t owner=0;
    CFStringRef user=SCDynamicStoreCopyConsoleUser(nullptr,&owner,nullptr);
    if (!user) return false;
    CFRelease(user);
    return owner>=501 && owner==getuid() && owner==geteuid();
#endif
}
bool liveNetwork(LAN network) {
#ifdef UR_FIRST_LOOPBACK
    return network.ip==INADDR_LOOPBACK && network.mask==0xff000000;
#else
    const auto current=networks();
    return std::find(current.begin(),current.end(),network)!=current.end();
#endif
}
bool permitted(LAN local,uint32_t peer) {
#ifdef UR_FIRST_LOOPBACK
    return local.ip==INADDR_LOOPBACK && peer==INADDR_LOOPBACK;
#else
    return local.contains(peer);
#endif
}
}

@implementation URFirstServer {
    UREnrollment *_grant;
    NSString *_controller;
    NSUUID *_wakeChallenge;
    uint32_t _requestedMode;
    id<URFirstSurface> _surface;
    URServerEnded _ended;
    BrokerLifetime _lifetime;
    dispatch_source_t _timer;
    NSMutableDictionary<NSNumber *,nw_listener_t> *_listeners;
    NSMutableSet<nw_connection_t> *_pending;
    NSMutableSet<NSNumber *> *_ready;
    nw_connection_t _control,_video;
    NSMutableData *_line;
    NSFileHandle *_pipe;
    URVideoRelay *_relay;
    NSData *_proof;
    Session _session;
    std::vector<LAN> _bound;
    LAN _local;
    uint64_t _nextRecheck,_epoch,_lastPing,_nextAttempt,_nextBeacon,_checkSurfaceAfter;
    unsigned _inflight,_sends;
    bool _leaving,_closed,_closing;
}
- (instancetype)initWithAccess:(UREnrollment *)grant surface:(id<URFirstSurface>)surface ended:(URServerEnded)ended {
    if (!grant || !surface || !ended || getuid()!=geteuid() || getuid()<501) return nil;
    if ((self=[super init])) {
        _grant=grant;
        _surface=surface;
        _ended=[ended copy];
        _pending=[NSMutableSet set];
        _ready=[NSMutableSet set];
        _listeners=[NSMutableDictionary dictionary];
        _line=[NSMutableData dataWithCapacity:4096];
    }
    return self;
}

// A server FIN on either login channel can reserve the LAN port for ~30 s.
// Even after a reset, exiting as soon as NW reports "cancelled" can strand
// the flow for the same interval. Allow two seconds for kernel cleanup in
// parallel with desktop startup. This never keeps a listener or session open.
- (void)discard:(nw_connection_t)socket {
    if (!socket) return;
    nw_connection_force_cancel(socket);
    _lifetime.discarded(monotonicMS());
}

- (void)stopMedia {
    [_relay stop];
    _relay=nil;
    [_pipe closeAndReturnError:nil];
    _pipe=nil;
    // The authenticated control link still carries the console confirmation.
    [self discard:_video];
    _video=nil;
    _proof=nil;
    _inflight=0;
}

- (void)drop {
    const auto ticket=_session.token;
    _session.reset();
    [self stopMedia];
    if (ticket) [_surface close:ticket];
    // Only an explicit failure has a final reply to deliver. On successful
    // handoff the peer has already acknowledged consoleReady before shutdown.
    if (_control && _closing) nw_connection_cancel(_control);
    else [self discard:_control];
    _control=nil;
    _controller=nil;
    _wakeChallenge=nil;
    _requestedMode=0;
    _checkSurfaceAfter=0;
    _closing=false;
    _sends=0;
    _line.length=0;
    if (_leaving && !_closed) [self shutdown];
}

- (void)stopAccepting {
    for (nw_listener_t listener in _listeners.allValues) nw_listener_cancel(listener);
    [_listeners removeAllObjects];
    _bound.clear();
    [_ready removeAllObjects];
    for (nw_connection_t socket in _pending) [self discard:socket];
    [_pending removeAllObjects];
}

- (void)shutdown {
    if (_closed) return;
    _closed=true;
    if (_timer) dispatch_source_cancel(_timer);
    _timer=nil;
    [self stopAccepting];
    [self drop];
    _surface=nil;
    _grant=nil;
    URServerEnded ended=_ended;
    _ended=nil;
    const auto delay=_lifetime.remaining(monotonicMS());
    if (ended) ended(delay ? dispatch_time(DISPATCH_TIME_NOW,delay*NSEC_PER_MSEC) : DISPATCH_TIME_NOW);
}

- (void)surfaceGone {
    if (_leaving || _closed) return;
    _leaving=true;
    // The GUI agent also exits on a crash or cancellation. Its disappearance
    // alone is NEVER proof of a successful login. Stop accepting and stop
    // input before checking that our own account has the system console.
    [self stopAccepting];
    BOOL waiting=[self beginTransition];
    _surface=nil;
    if (!waiting) [self shutdown];
}

- (BOOL)beginTransition {
    [self stopMedia];
    if (_session.phase==Phase::leaving) return YES;
    const auto now=monotonicMS();
    if (_session.phase!=Phase::viewing || !_session.advance(Phase::leaving,now)) return NO;
    // The media pipe may close before XPC goes away on a real sign-in.
    // A rejected input or a dismissed notice can also end just the pipe.
    // In that case heartbeats must not strand the viewer in handoff.
    if (!_leaving && _surface) _checkSurfaceAfter=now+2000;
    return YES;
}

- (BOOL)valid:(uint64_t)ticket {
    return ticket && !_closed && _session.token==ticket && _session.alive(monotonicMS());
}

- (void)send:(NSDictionary *)message closeAfterSend:(BOOL)closeAfterSend {
    if (!_control || ![self valid:_session.token] || _sends>=32) { [self drop];return; }
    NSMutableData *line=[[NSJSONSerialization dataWithJSONObject:message options:0 error:nil] mutableCopy];
    if (!line || line.length>4096) { [self drop];return; }
    [line appendBytes:"\n" length:1];
    _sends++;
    const auto ticket=_session.token;
    nw_connection_send(_control,copyBytes(line.bytes,line.length),NW_CONNECTION_DEFAULT_MESSAGE_CONTEXT,true,^(nw_error_t error) {
        if (ticket!=self->_session.token) return;
        if (self->_sends) self->_sends--;
        if (error || closeAfterSend) [self drop];
    });
}

- (void)send:(NSDictionary *)message {
    [self send:message closeAfterSend:NO];
}

- (void)sendPayload:(NSDictionary *)payload {
    [self send:@{@"type":@"message",@"payload":payload}];
}

- (void)failAndClose:(NSString *)reason {
    _closing=true;
    [self send:@{@"type":@"message",@"payload":@{@"type":@"failure",@"message":reason}}
        closeAfterSend:YES];
}

- (void)prepare:(uint32_t)displayMode {
    const bool retry=(displayMode&URConfirmedWake)!=0;
    const auto now=monotonicMS();
    if (![_grant stillAuthorized] || !_surface ||
        !(retry ? _session.resumePreparation(++_epoch,now) : _session.advance(Phase::preparing,now))) {
        [self drop];return;
    }
    if (!retry) _requestedMode=displayMode;
    const auto ticket=_session.token;
    [_surface prepare:ticket displayMode:displayMode reply:^(NSFileHandle *pipe,uint32_t width,uint32_t height,BOOL notice) {
        dispatch_async(dispatch_get_main_queue(),^{
            if (ticket!=self->_session.token) { [pipe closeAndReturnError:nil];return; }
            if (!pipe && !width && !retry && self->_surface && [self->_grant stillAuthorized] &&
                height==URNeedsWake && self->_session.waitForWake(monotonicMS())) {
                self->_wakeChallenge=[NSUUID UUID];
                [self sendPayload:@{@"type":@"wakeRequired",@"token":self->_wakeChallenge.UUIDString.lowercaseString}];
                return;
            }
            if (!pipe && !width && (height==URMissingPhysical || height==0) &&
                self->_surface && [self->_grant stillAuthorized]) {
                // Only the enrolled, authenticated controller receives a fixed
                // failure. Do not disclose process names or window metadata.
                NSString *reason=height==URMissingPhysical ?
                    @"No physical display detected. Select Virtual Primary and reconnect." :
                    @"Could not verify a usable macOS login window; connection stopped.";
                [self failAndClose:reason];
                return;
            }
            if (!pipe || !self->_surface || width<16 || height<16 || width>1920 || height>1080 ||
                (width|height)%2 || ![self->_grant stillAuthorized] ||
                !self->_session.advance(Phase::proof,monotonicMS())) {
                [pipe closeAndReturnError:nil];
                [self drop];return;
            }
            self->_pipe=pipe;
            NSMutableDictionary *ready=[@{@"type":@"videoReady",@"authentication":@YES,
                @"format":@{@"width":@(width),@"height":@(height),@"fps":@30,@"kbps":@40000,@"codec":@"H265"}} mutableCopy];
            if (notice) ready[@"systemNotice"]=@YES;
            [self sendPayload:ready];
        });
    }];
}

- (void)message:(URDecoded)event {
    if (_closing) return;
    const auto now=monotonicMS();
    if (!_session.heard(now)) { [self drop];return; }
    if (event.kind==URWireKind::bye) { [self drop];return; }
    if (_session.phase==Phase::hello) {
        if (event.kind!=URWireKind::hello ||
            ![_grant.controllers[_controller] isEqual:(event.windowsController ? @"win32" : @"darwin")] ||
            ![_grant stillAuthorized] ||
            !_session.advance(Phase::consent,now)) { [self drop];return; }
        _session.display=event.independentDisplay;
        _lastPing=now;
        [self send:@{@"type":@"hello",@"name":@"Mac · 系统登录",@"platform":@"darwin",
            @"known":@YES,@"video":@"uni-remote/video-2",@"lockScreen":@YES,
            @"independentDisplay":@YES,@"near4k":@YES,@"loginRequired":@YES,@"firstLogin":@YES}];
        return;
    }
    if (event.kind==URWireKind::ping) { [self send:@{@"type":@"pong"}];return; }
    if (event.kind==URWireKind::pong) return;
    if (_wakeChallenge && _session.phase==Phase::preparing && event.kind==URWireKind::wake) {
        NSUUID *provided=[[NSUUID alloc] initWithUUIDBytes:event.wakeToken.data()];
        if (![_wakeChallenge isEqual:provided]) { [self drop];return; }
        _wakeChallenge=nil;
        [self prepare:_requestedMode|URConfirmedWake];
        return;
    }
    if (_session.phase==Phase::consent && event.kind==URWireKind::start &&
        (!event.loginDisplay || _session.display)) {
        [self prepare:event.loginMode];
        return;
    }
    if (_session.phase==Phase::offered && event.kind==URWireKind::watching &&
        _session.advance(Phase::viewing,now)) return;
    if (event.kind==URWireKind::input && _session.phase==Phase::viewing) {
        if (![_grant stillAuthorized]) { [self shutdown];return; }
        if (!_surface || !_video || _inflight>=48) { [self drop];return; }
        const auto ticket=_session.token;
        _inflight++;
        // Only fixed, checked primitives are passed to the GUI-side agent.
        [_surface input:ticket action:uint32_t(event.action) key:event.key x:event.x y:event.y
            acknowledged:[_relay acknowledged] reply:^(BOOL ok) {
            dispatch_async(dispatch_get_main_queue(),^{
                if (self->_session.token!=ticket || self->_session.phase!=Phase::viewing) return;
                if (self->_inflight) self->_inflight--;
                if (!ok && ![self beginTransition]) [self drop];
            });
        }];
        return;
    }
    if (_session.phase==Phase::leaving || _session.phase==Phase::confirmed) {
        if (event.kind==URWireKind::confirmed && _session.phase==Phase::confirmed) [self shutdown];
        return; // Discard in-flight login events, even after console ownership changes.
    }
    [self drop];
}

- (void)receiveControl {
    nw_connection_t socket=_control;
    if (!socket) return;
    nw_connection_receive(socket,1,4096,^(dispatch_data_t data,nw_content_context_t,bool complete,nw_error_t error) {
        if (self->_control!=socket) return;
        if (error || !data) { [self drop];return; }
        NSData *chunk=(NSData *)data;
        const auto bytes=(const uint8_t *)chunk.bytes;
        for (size_t pos=0;pos<chunk.length && self->_control==socket;) {
            const void *p=memchr(bytes+pos,'\n',chunk.length-pos);
            const auto end=p?(const uint8_t *)p-bytes:chunk.length;
            if (end-pos+self->_line.length>4096) { [self drop];return; }
            [self->_line appendBytes:bytes+pos length:end-pos];
            if (p) {
                const auto message=URDecodeLine(self->_line);
                self->_line.length=0;
                [self message:message];
            }
            pos=end+1;
        }
        if (self->_control!=socket) return;
        if (complete) [self drop]; else [self receiveControl];
    });
}

- (void)authorizeVideo:(nw_connection_t)video {
    if (_session.phase!=Phase::proof || _video || !_pipe || _proof.length!=32 ||
        ![_grant stillAuthorized] || !_session.advance(Phase::starting,monotonicMS())) {
        nw_connection_cancel(video);return;
    }
    _video=video;
    const auto ticket=_session.token;
    nw_connection_receive(video,32,32,^(dispatch_data_t bytes,nw_content_context_t,bool complete,nw_error_t error) {
        if (self->_video!=video || self->_session.token!=ticket) return;
        NSData *proof=(NSData *)bytes;
        if (complete || error || proof.length!=32 || self->_proof.length!=32 ||
            timingsafe_bcmp(proof.bytes,self->_proof.bytes,32) || ![self valid:ticket] ||
            !self->_surface || ![self->_grant stillAuthorized]) { [self drop];return; }
        self->_proof=nil;
        const uint8_t accepted=1;
        nw_connection_send(video,copyBytes(&accepted,1),NW_CONNECTION_DEFAULT_MESSAGE_CONTEXT,true,^(nw_error_t failure) {
            if (self->_video!=video || self->_session.token!=ticket) return;
            if (failure || !self->_surface || ![self valid:ticket] || ![self->_grant stillAuthorized]) {
                [self drop];return;
            }
            __weak URFirstServer *weakSelf=self;
            self->_relay=[[URVideoRelay alloc] initWithVideo:video channel:self->_pipe
                queue:dispatch_get_main_queue() ended:^{
                    URFirstServer *live=weakSelf;
                    if (live && live->_session.token==ticket && live->_video==video &&
                        ![live beginTransition]) [live drop];
                }];
            if (!self->_relay) { [self drop];return; }
            self->_pipe=nil;
            // The agent can already have a frame in its local pipe when
            // its XPC response arrives. Keep that pipe closed to the viewer
            // until both authorization and startup have been reconfirmed.
            [self->_surface start:ticket reply:^(BOOL ok) {
                dispatch_async(dispatch_get_main_queue(),^{
                    if (ticket!=self->_session.token) return;
                    if (!ok || !self->_surface || self->_video!=video || !self->_relay ||
                        ![self->_grant stillAuthorized] ||
                        !self->_session.advance(Phase::offered,monotonicMS())) {
                        [self drop];return;
                    }
                    [self->_relay start];
                });
            }];
        });
    });
}

- (void)accept:(nw_connection_t)socket local:(LAN)network {
    const auto ip=peerIP(socket);
    if (_leaving || _closed || !permitted(network,ip) || _pending.count>=4 || !liveNetwork(network)) {
        nw_connection_cancel(socket);return;
    }
    [_pending addObject:socket];
    nw_connection_set_queue(socket,dispatch_get_main_queue());
    __weak URFirstServer *weakSelf=self;
    __weak nw_connection_t weakSocket=socket;
    nw_connection_set_state_changed_handler(socket,^(nw_connection_state_t state,nw_error_t) {
        nw_connection_t socket=weakSocket;
        if (!socket) return;
        URFirstServer *live=weakSelf;
        if (!live) {nw_connection_cancel(socket);return;}
        if (state==nw_connection_state_failed || state==nw_connection_state_cancelled) {
            if (state==nw_connection_state_failed) nw_connection_force_cancel(socket);
            [live->_pending removeObject:socket];
            if (live->_control==socket) [live drop];
            else if (live->_video==socket && ![live beginTransition]) [live drop];
            return;
        }
        if (state!=nw_connection_state_ready) return;
        if (![live->_pending containsObject:socket] || live->_leaving || live->_closed ||
            !liveNetwork(network) || ![live->_grant stillAuthorized]) { nw_connection_cancel(socket);return; }
        [live->_pending removeObject:socket];
        NSString *pin=URAuthenticatedPeer(socket,live->_grant.controllers.allKeys);
        if (!pin) { nw_connection_cancel(socket);return; }
        NSString *protocol=URApplicationProtocol(socket);
        if ([protocol isEqual:@"uni-remote/1"] && !live->_control) {
            NSData *proof=URVideoProof(socket);
            const uint64_t ticket=++live->_epoch;
            if (proof.length!=32 || !live->_session.begin(ticket,ip,monotonicMS())) {
                nw_connection_cancel(socket);return;
            }
            live->_nextRecheck=0;
            live->_proof=proof;
            live->_local=network;
            live->_controller=pin;
            live->_control=socket;
            [live receiveControl];
        } else if ([protocol isEqual:@"uni-remote/video-2"] && [pin isEqual:live->_controller] &&
                   live->_local==network && ip==live->_session.peer) {
            [live authorizeVideo:socket];
        } else nw_connection_cancel(socket);
    });
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW,5*NSEC_PER_SEC),dispatch_get_main_queue(),^{
        URFirstServer *live=weakSelf;
        nw_connection_t socket=weakSocket;
        if (live && socket && [live->_pending containsObject:socket]) {
            [live->_pending removeObject:socket];nw_connection_cancel(socket);
        }
    });
    nw_connection_start(socket);
}

- (void)listen:(LAN)local {
    SecIdentityRef identity=URIdentityFromJSON(_grant.localIdentity,_grant.owner);
    if (!identity) { [self shutdown];return; }
    auto options=URServerParametersForPeers(identity,_grant.controllers.allKeys,dispatch_get_main_queue());
    CFRelease(identity);
    if (!options) { [self shutdown];return; }
    sockaddr_in addr{};
    addr.sin_family=AF_INET;
    addr.sin_len=sizeof(addr);
    addr.sin_addr.s_addr=htonl(local.ip);
#ifdef UR_FIRST_LOOPBACK
    if (local.ip!=INADDR_LOOPBACK) { [self shutdown];return; }
    nw_parameters_set_required_interface_type(options,nw_interface_type_loopback);
#else
    if (!local.valid()) { [self shutdown];return; }
    addr.sin_port=htons(49762);
#endif
    auto address=nw_endpoint_create_address((const sockaddr *)&addr);
    if (!address) { [self shutdown];return; }
    nw_parameters_set_local_endpoint(options,address);
    nw_listener_t listener=nw_listener_create(options);
    if (!listener) return;
    _listeners[@(local.ip)]=listener;
    _bound.push_back(local);
    nw_listener_set_queue(listener,dispatch_get_main_queue());
    __weak URFirstServer *weakSelf=self;
    __weak nw_listener_t weakListener=listener;
    nw_listener_set_state_changed_handler(listener,^(nw_listener_state_t state,nw_error_t) {
        URFirstServer *live=weakSelf;
        nw_listener_t listener=weakListener;
        if (!listener || !live || live->_listeners[@(local.ip)]!=listener) return;
        if (state==nw_listener_state_ready) [live->_ready addObject:@(local.ip)];
        else [live->_ready removeObject:@(local.ip)];
        if (state==nw_listener_state_failed || state==nw_listener_state_cancelled) {
            [live->_listeners removeObjectForKey:@(local.ip)];
            std::erase(live->_bound,local);
            nw_listener_cancel(listener);
            live->_nextAttempt=monotonicMS()+4000;
        }
#ifdef UR_FIRST_LOOPBACK
        if (state==nw_listener_state_ready) {
            printf("PORT %u\n",nw_listener_get_port(listener));
            fflush(stdout);
        }
#endif
    });
    nw_listener_set_new_connection_handler(listener,^(nw_connection_t socket) {
        URFirstServer *live=weakSelf;
        if (live && weakListener && live->_listeners[@(local.ip)]==weakListener) [live accept:socket local:local];
        else nw_connection_cancel(socket);
    });
    nw_listener_start(listener);
}

- (void)check {
    if (_closed) return;
    const auto now=monotonicMS();
    _lifetime.remaining(now);
    if (now>=_nextRecheck) {
        _nextRecheck=now+(_control?250:1500);
        if (![_grant stillAuthorized]) { [self shutdown];return; }
        if (!_leaving) {
#ifdef UR_FIRST_LOOPBACK
            const std::vector<LAN> current={{INADDR_LOOPBACK,0xff000000}};
#else
            const auto current=networks();
#endif
            if (_control && std::find(current.begin(),current.end(),_local)==current.end()) [self drop];
            std::erase_if(_bound,[&](LAN bound) {
                if (std::find(current.begin(),current.end(),bound)!=current.end()) return false;
                if (auto socket=_listeners[@(bound.ip)]) nw_listener_cancel(socket);
                [_listeners removeObjectForKey:@(bound.ip)];
                [_ready removeObject:@(bound.ip)];
                return true;
            });
            for (auto local:current) if (!_closed && !_listeners[@(local.ip)] && now>=_nextAttempt) [self listen:local];
        }
    }
#ifndef UR_FIRST_LOOPBACK
    if (!_closed && !_leaving && _surface && _ready.count && now>=_nextBeacon) {
        _nextBeacon=now+3000;
        if (![_grant stillAuthorized]) { [self shutdown];return; }
        for (auto local:_bound) if ([_ready containsObject:@(local.ip)]) URAnnounce(local,_grant.owner);
    }
#endif
    if (!_control) return;
    if (!_session.alive(now)) { [self drop];return; }
    if (_closing) return;
    if (!_leaving && _surface && _session.phase==Phase::leaving &&
        _checkSurfaceAfter && now>=_checkSurfaceAfter && !consoleBelongsToOwner()) {
        if (![_grant stillAuthorized]) { [self shutdown];return; }
        [self failAndClose:@"System state changed. Please reconnect."];
        return;
    }
    if (_leaving && _session.phase==Phase::leaving && consoleBelongsToOwner() && [_grant stillAuthorized]) {
        if (!_session.advance(Phase::confirmed,now)) { [self shutdown];return; }
        [self sendPayload:@{@"type":@"consoleReady"}];
    }
    if (_session.phase!=Phase::hello && now-_lastPing>=3000) {
        _lastPing=now;
        [self send:@{@"type":@"ping"}];
    }
}

- (void)start {
    if (_timer || _closed || ![_grant stillAuthorized]) { [self shutdown];return; }
    _timer=dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER,0,0,dispatch_get_main_queue());
    dispatch_source_set_timer(_timer,DISPATCH_TIME_NOW,125*NSEC_PER_MSEC,20*NSEC_PER_MSEC);
    __weak URFirstServer *weakSelf=self;
    dispatch_source_set_event_handler(_timer,^{ [weakSelf check]; });
    dispatch_resume(_timer);
}
@end
