// Test process only. Register the simulated agent through a private listener
// endpoint, then give the real loopback server only its URFirstSurface proxy.
#pragma once
#if UR_FIRST_LOOPBACK != 1 || UR_TEST_ANONYMOUS_XPC != 1
#error "The anonymous agent requires the isolated loopback fixture"
#endif
#import "Surface.h"
#include <atomic>
#include <cassert>
#include <unistd.h>

@interface URAnonymousSurface : NSObject<NSXPCListenerDelegate,URFirstRegistrar,URFirstSurface>
@property(atomic,strong) NSXPCConnection *peer;
- (id<URFirstSurface>)connect:(id<URFirstSurface>)fixture;
- (void)invalidateAgent:(dispatch_block_t)gone;
@end

@implementation URAnonymousSurface {
    NSXPCListener *_listener;
    NSXPCConnection *_agent;
    id<URFirstSurface> _fixture;
    std::atomic<bool> _invalidating;
    dispatch_block_t _gone; // main queue only
    bool _registered;
}
- (BOOL)listener:(NSXPCListener *)listener shouldAcceptNewConnection:(NSXPCConnection *)peer {
    if (listener!=_listener || self.peer || peer.processIdentifier!=getpid() ||
        peer.effectiveUserIdentifier!=getuid()) return NO;
    self.peer=peer;
    peer.exportedInterface=[NSXPCInterface interfaceWithProtocol:@protocol(URFirstRegistrar)];
    peer.exportedObject=self;
    peer.remoteObjectInterface=[NSXPCInterface interfaceWithProtocol:@protocol(URFirstSurface)];
    // Only the receiving side can report success. Darwin may deliver an
    // interruption, invalidation, or both for a single endpoint loss.
    __weak URAnonymousSurface *weakSelf=self;
    dispatch_block_t observed=^{
        URAnonymousSurface *owner=weakSelf;
        // Check on the XPC queue, before an unrelated later test command
        // on the main queue could turn an unexpected loss into a pass.
        if (!owner || !owner->_invalidating.load()) _exit(71);
        dispatch_async(dispatch_get_main_queue(),^{
            dispatch_block_t gone=owner->_gone;
            owner->_gone=nil;
            if (gone) gone();
        });
    };
    peer.interruptionHandler=observed;
    peer.invalidationHandler=observed;
    [peer activate];
    return YES;
}
- (void)registerSurface:(void (^)(BOOL))reply {
    assert(NSXPCConnection.currentConnection==self.peer && !_registered);
    _registered=true;
    reply(YES);
}
- (id<URFirstSurface>)connect:(id<URFirstSurface>)fixture {
    assert(fixture && !_listener);
    _invalidating.store(false);
    _fixture=fixture;
    _listener=NSXPCListener.anonymousListener;
    _listener.delegate=self;
    [_listener activate];
    _agent=[[NSXPCConnection alloc] initWithListenerEndpoint:_listener.endpoint];
    _agent.exportedInterface=[NSXPCInterface interfaceWithProtocol:@protocol(URFirstSurface)];
    _agent.exportedObject=self;
    _agent.remoteObjectInterface=[NSXPCInterface interfaceWithProtocol:@protocol(URFirstRegistrar)];
    [_agent activate];
    // As in the standalone anonymous XPC test, registration is complete
    // before opening the loopback listener. No named service is involved.
    void (^failed)(NSError *)=^(NSError *) { _exit(69); };
    auto ready=dispatch_semaphore_create(0);
    id<URFirstRegistrar> registrar=[_agent remoteObjectProxyWithErrorHandler:failed];
    [registrar registerSurface:^(BOOL ok) {
        assert(ok);
        dispatch_semaphore_signal(ready);
    }];
    if (dispatch_semaphore_wait(ready,dispatch_time(DISPATCH_TIME_NOW,3*NSEC_PER_SEC))) _exit(70);
    return [self.peer remoteObjectProxyWithErrorHandler:^(NSError *error) {
        // A final in-flight reply may race intentional agent shutdown.
        // A proxy error never substitutes for the peer's own notification.
        if (!self->_invalidating.load() || ![error.domain isEqualToString:NSCocoaErrorDomain] ||
            (error.code!=NSXPCConnectionInterrupted && error.code!=NSXPCConnectionInvalid)) _exit(69);
    }];
}
- (void)invalidateAgent:(dispatch_block_t)gone {
    dispatch_assert_queue(dispatch_get_main_queue());
    if (!gone || !_agent || !self.peer || _invalidating.load()) _exit(71);
    _gone=[gone copy];
    _invalidating.store(true);
    // Keep the original peer pinned so the listener cannot admit a successor.
    [_agent invalidate];
}

// XPC calls arrive on a private serial queue. Confine all fixture state to
// the same main queue as its test commands, including delayed replies.
- (void)prepare:(uint64_t)session displayMode:(uint32_t)mode
    reply:(URSurfaceReply)reply {
    assert(NSXPCConnection.currentConnection==_agent);
    dispatch_async(dispatch_get_main_queue(),^{ [self->_fixture prepare:session displayMode:mode reply:reply]; });
}
- (void)start:(uint64_t)session reply:(void (^)(BOOL))reply {
    assert(NSXPCConnection.currentConnection==_agent);
    dispatch_async(dispatch_get_main_queue(),^{ [self->_fixture start:session reply:reply]; });
}
- (void)input:(uint64_t)session action:(uint32_t)action key:(uint32_t)key
    x:(double)x y:(double)y acknowledged:(uint64_t)frame reply:(void (^)(BOOL))reply {
    assert(NSXPCConnection.currentConnection==_agent);
    dispatch_async(dispatch_get_main_queue(),^{
        [self->_fixture input:session action:action key:key x:x y:y acknowledged:frame reply:reply];
    });
}
- (void)close:(uint64_t)session {
    assert(NSXPCConnection.currentConnection==_agent);
    dispatch_async(dispatch_get_main_queue(),^{ [self->_fixture close:session]; });
}
@end
