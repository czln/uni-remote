// Only the protocol declarations are shared with the real components.
// The endpoints here are two ordinary objects in the same test process.
#import "Surface.h"
#include "Wire.h"
#include <poll.h>
#include <sys/socket.h>
#include <unistd.h>

namespace {
[[noreturn]] void failed(int line) {
    fprintf(stderr,"Anonymous XPC fixture failed at line %d\n",line);
    _exit(1);
}
#define CHECK(condition) do { if (!(condition)) failed(__LINE__); } while (0)
void waitFor(dispatch_semaphore_t signal, int line=__builtin_LINE()) {
    if (dispatch_semaphore_wait(signal,dispatch_time(DISPATCH_TIME_NOW,3*NSEC_PER_SEC))) failed(line);
}
void receive(int fd,int expected) {
    pollfd event{fd,POLLIN,0};
    CHECK(poll(&event,1,1500)==1);
    uint8_t byte=0;
    auto count=recv(fd,&byte,1,MSG_DONTWAIT);
    if (expected<0) CHECK(count==0);
    else CHECK(count==1 && byte==expected);
}
void sendByte(int fd,uint8_t byte) {
    CHECK(send(fd,&byte,1,MSG_DONTWAIT)==1);
}
constexpr uint64_t first=0x1'0000'0001ULL; // Guard against truncating a generation to 32 bits.
constexpr uint64_t next=first+1;
}

@interface TestSurface : NSObject<URFirstSurface>
- (void)invalidate;
@end

@implementation TestSurface {
    uint64_t _last, _active;
    bool _started;
    unsigned _steps;
    NSFileHandle *_other;
}
- (void)prepare:(uint64_t)generation displayMode:(uint32_t)mode
    reply:(URSurfaceReply)reply {
    if (!generation || generation<=_last || _active) {reply(nil,0,0,NO);return;}
    CHECK(generation==first || generation==next);
    CHECK(mode==(generation==next?7U:0U));
    int fds[2];
    CHECK(socketpair(AF_UNIX,SOCK_STREAM,0,fds)==0);
    _other=[[NSFileHandle alloc] initWithFileDescriptor:fds[0] closeOnDealloc:YES];
    NSFileHandle *handle=[[NSFileHandle alloc] initWithFileDescriptor:fds[1] closeOnDealloc:YES];
    CHECK(_other && handle);
    _last=_active=generation;
    _steps=0;
    sendByte(_other.fileDescriptor,41);
    reply(handle,960,540,generation==next);
}
- (void)start:(uint64_t)generation reply:(void (^)(BOOL))reply {
    if (!generation || generation!=_active || _started) {reply(NO);return;}
    receive(_other.fileDescriptor,42);
    _started=true;
    reply(YES);
}
- (void)input:(uint64_t)generation action:(uint32_t)action key:(uint32_t)key
    x:(double)x y:(double)y acknowledged:(uint64_t)frame reply:(void (^)(BOOL))reply {
    if (!_started || generation!=_active) {reply(NO);return;}
    CHECK(!key && frame==0x100000000ULL+_steps);
    if (_steps==0) CHECK(action==uint32_t(URAction::move) && x==.25 && y==.75);
    else CHECK(_steps==1 && action==uint32_t(URAction::reset) && x==0 && y==0);
    _steps++;
    reply(YES);
}
- (void)close:(uint64_t)generation {
    if (generation && generation==_active) [self invalidate];
}
- (void)invalidate {
    if (_active) {
        CHECK(_steps==2 && [_other closeAndReturnError:nil]);
        _active=0;
        _started=false;
        _other=nil;
    }
}
@end

@interface TestRegistrar : NSObject<URFirstRegistrar,NSXPCListenerDelegate>
@property(atomic,strong) NSXPCConnection *peer;
@property(nonatomic,strong) dispatch_semaphore_t disconnected;
@property(atomic) BOOL deny;
@end
@implementation TestRegistrar {
    bool _registered;
}
- (BOOL)listener:(NSXPCListener *)listener shouldAcceptNewConnection:(NSXPCConnection *)peer {
    CHECK(!self.peer && listener && peer);
    CHECK(peer.processIdentifier==getpid() && peer.effectiveUserIdentifier==getuid());
    self.peer=peer;
    peer.exportedInterface=[NSXPCInterface interfaceWithProtocol:@protocol(URFirstRegistrar)];
    peer.exportedObject=self;
    peer.remoteObjectInterface=[NSXPCInterface interfaceWithProtocol:@protocol(URFirstSurface)];
    auto signal=self.disconnected;
    __weak NSXPCConnection *weakPeer=peer;
    peer.interruptionHandler=^{[weakPeer invalidate];};
    peer.invalidationHandler=^{ dispatch_semaphore_signal(signal); };
    [peer activate];
    return YES;
}
- (void)registerSurface:(void (^)(BOOL))reply {
    CHECK(NSXPCConnection.currentConnection==self.peer);
    if (_registered) {reply(NO);return;}
    _registered=true;
    reply(!self.deny);
}
@end

static void run(bool closeClient,bool deny=false) {
    auto ready=dispatch_semaphore_create(0);
    auto invalidated=dispatch_semaphore_create(0);
    TestRegistrar *registrar=[TestRegistrar new];
    registrar.deny=deny;
    registrar.disconnected=dispatch_semaphore_create(0);
    TestSurface *surface=[TestSurface new];
    NSXPCListener *listener=NSXPCListener.anonymousListener;
    listener.delegate=registrar;
    [listener activate];
    NSXPCConnection *client=[[NSXPCConnection alloc] initWithListenerEndpoint:listener.endpoint];
    client.exportedInterface=[NSXPCInterface interfaceWithProtocol:@protocol(URFirstSurface)];
    client.exportedObject=surface;
    client.remoteObjectInterface=[NSXPCInterface interfaceWithProtocol:@protocol(URFirstRegistrar)];
    // On Darwin the endpoint may report a remote close as an interruption.
    // Invalidate locally rather than allowing another request on the same peer.
    __weak NSXPCConnection *weakClient=client;
    client.interruptionHandler=^{[weakClient invalidate];};
    client.invalidationHandler=^{
        [surface invalidate];
        dispatch_semaphore_signal(invalidated);
    };
    [client activate];
    void (^failure)(NSError *)=^(NSError *) {failed(__LINE__);};
    id<URFirstRegistrar> registration=[client remoteObjectProxyWithErrorHandler:failure];
    [registration registerSurface:^(BOOL ok) {CHECK(ok==!deny);dispatch_semaphore_signal(ready);}];
    waitFor(ready);
    registrar.deny=NO;
    [registration registerSurface:^(BOOL ok) {CHECK(!ok);dispatch_semaphore_signal(ready);}];
    waitFor(ready);
    if (deny) {
        [client invalidate];
        waitFor(invalidated);
        waitFor(registrar.disconnected);
        [listener invalidate];
        registrar.peer=nil;
        return;
    }
    id<URFirstSurface> remote=[registrar.peer remoteObjectProxyWithErrorHandler:failure];
    __block NSFileHandle *channel=nil;
    __block BOOL expectedNotice=NO;
    URSurfaceReply accepted=^(NSFileHandle *pipe,uint32_t width,uint32_t height,BOOL notice){
        CHECK(pipe && width==960 && height==540 && notice==expectedNotice);
        channel=pipe;
        dispatch_semaphore_signal(ready);
    };
    URSurfaceReply rejected=^(NSFileHandle *pipe,uint32_t width,uint32_t height,BOOL notice){
        CHECK(!pipe && !width && !height && !notice);
        dispatch_semaphore_signal(ready);
    };
    auto yes=^(BOOL ok){CHECK(ok);dispatch_semaphore_signal(ready);};
    auto no=^(BOOL ok){CHECK(!ok);dispatch_semaphore_signal(ready);};
    for (uint64_t generation=first;generation<=next;++generation) {
        expectedNotice=generation==next;
        [remote prepare:generation displayMode:(generation==next?7U:0U) reply:accepted];
        waitFor(ready);
        receive(channel.fileDescriptor,41);
        sendByte(channel.fileDescriptor,42);
        [remote input:generation action:uint32_t(URAction::reset) key:0 x:0 y:0 acknowledged:0 reply:no];
        [remote start:generation reply:yes];
        waitFor(ready);waitFor(ready);
        // Queue without waiting. A stale close/input must not affect the current generation.
        [remote close:generation-1];
        [remote input:generation-1 action:uint32_t(URAction::reset) key:0 x:0 y:0 acknowledged:0 reply:no];
        [remote input:generation action:uint32_t(URAction::move) key:0 x:.25 y:.75 acknowledged:0x100000000ULL reply:yes];
        [remote input:generation action:uint32_t(URAction::reset) key:0 x:0 y:0 acknowledged:0x100000001ULL reply:yes];
        waitFor(ready);waitFor(ready);waitFor(ready);
        if (generation==first) {
            [remote close:first];
            [remote prepare:first displayMode:0 reply:rejected];
            waitFor(ready);
        } else {
            if (closeClient) [client invalidate];
            else [registrar.peer invalidate];
            waitFor(invalidated);
            waitFor(registrar.disconnected);
        }
        receive(channel.fileDescriptor,-1);
        CHECK([channel closeAndReturnError:nil]);
        channel=nil;
    }
    [listener invalidate];
    registrar.peer=nil;
}

int main(int argc,char **) {
    if (argc!=1 || geteuid()==0 || geteuid()!=getuid()) return 77;
    alarm(15);
    @autoreleasepool { run(false); }
    @autoreleasepool { run(true); }
    @autoreleasepool { run(true,true); }
    puts("PASS anonymous XPC registration, final refusal, handle transfer, order, stale generation and invalidation");
    return 0;
}
