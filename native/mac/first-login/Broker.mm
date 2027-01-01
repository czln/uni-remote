// Launch-on-demand Mach service, always in the account chosen by the
// administrator. No GUI, event, command or elevated-access APIs here.
#import "Enrollment.h"
#import "PeerCode.h"
#import "Server.h"
#include <sys/resource.h>
#include <unistd.h>

@interface URBroker:NSObject<NSXPCListenerDelegate,URFirstRegistrar>
@end

@implementation URBroker {
    NSXPCConnection *_connection;
    URFirstServer *_server;
    NSXPCListener *_listener;
    bool _registrationAttempted;
}

- (void)endAfter:(dispatch_time_t)exitAfter {
    [_listener invalidate];
    [_connection invalidate];
    if (exitAfter==DISPATCH_TIME_NOW) exit(0);
    dispatch_after(exitAfter,dispatch_get_main_queue(),^{ exit(0); });
}

- (void)end {
    [self endAfter:DISPATCH_TIME_NOW];
}

- (void)start {
    _listener=[[NSXPCListener alloc] initWithMachServiceName:URMachName];
    _listener.delegate=self;
    [_listener resume];
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW,12*NSEC_PER_SEC),dispatch_get_main_queue(),^{
        if (!self->_server) [self end];
    });
}

- (BOOL)listener:(NSXPCListener *)listener shouldAcceptNewConnection:(NSXPCConnection *)connection {
    if (listener!=_listener || connection.effectiveUserIdentifier!=0 ||
        !URRestrictConnection(connection,URComponent::agent)) return NO;
    @synchronized (self) {
        if (_connection) return NO;
        _connection=connection;
    }
    connection.exportedInterface=[NSXPCInterface interfaceWithProtocol:@protocol(URFirstRegistrar)];
    connection.exportedObject=self;
    connection.remoteObjectInterface=[NSXPCInterface interfaceWithProtocol:@protocol(URFirstSurface)];
    __weak URBroker *weakSelf=self;
    void (^gone)()=^{
        dispatch_async(dispatch_get_main_queue(),^{
            URBroker *broker=weakSelf;
            if (!broker) return;
            if (broker->_server) [broker->_server surfaceGone];
            else [broker end];
        });
    };
    connection.interruptionHandler=gone;
    connection.invalidationHandler=gone;
    [connection resume];
    return YES;
}

- (void)registerSurface:(void (^)(BOOL))reply {
    NSXPCConnection *source=NSXPCConnection.currentConnection;
    dispatch_async(dispatch_get_main_queue(),^{
        if (!source || source!=self->_connection || self->_registrationAttempted || source.effectiveUserIdentifier!=0) {
            reply(NO);return;
        }
        // A refusal is final. Let the agent receive it and disconnect instead
        // of racing the reply with exit. The startup watchdog bounds the wait.
        self->_registrationAttempted=true;
        UREnrollment *grant=UREnrollment.readCurrent;
        if (!grant) {reply(NO);return;}
        __weak URBroker *weakSelf=self;
        id<URFirstSurface> remote=[source remoteObjectProxyWithErrorHandler:^(NSError *error){
            dispatch_async(dispatch_get_main_queue(),^{
                URBroker *broker=weakSelf;
                if (broker) [broker->_server surfaceGone];
            });
        }];
        self->_server=[[URFirstServer alloc] initWithAccess:grant surface:remote ended:^(dispatch_time_t exitAfter) {
            [weakSelf endAfter:exitAfter];
        }];
        if (!self->_server) {reply(NO);return;}
        reply(YES);
        [self->_server start];
    });
}
@end

int main(int argc,char **) {
    @autoreleasepool {
        const rlimit none={0,0};
        if (argc!=1 || getppid()!=1 || getuid()<501 || getuid()!=geteuid() || getgid()==0 ||
            setrlimit(RLIMIT_CORE,&none) || !URVerifySelf(URComponent::broker)) return 77;
        static URBroker *broker;
        broker=[URBroker new];
        [broker start];
    }
    dispatch_main();
}
