// Same-process, non-privileged check of NSXPCConnection requirements.
// No installed helper, bootstrap lookup, session, or real event is involved.
#import <Foundation/Foundation.h>
#import <Security/Security.h>
#include <unistd.h>

namespace {
[[noreturn]] void fail(int line) {
    fprintf(stderr,"FAIL anonymous XPC signing requirement at line %d\n",line);
    _exit(1);
}
#define CHECK(value) do { if (!(value)) fail(__LINE__); } while (0)

void waitFor(dispatch_semaphore_t sem,int line=__builtin_LINE()) {
    if (dispatch_semaphore_wait(sem,dispatch_time(DISPATCH_TIME_NOW,3*NSEC_PER_SEC))) fail(line);
}

NSString *requirement(SecCodeRef code,NSDictionary *info,bool matching) {
    NSData *hash=info[(__bridge id)kSecCodeInfoUnique];
    CHECK([hash isKindOfClass:NSData.class]);
    CHECK(hash.length==20);
    auto bytes=static_cast<const uint8_t *>(hash.bytes);
    NSMutableString *rule=[NSMutableString stringWithString:
        @"identifier \"local.uniremote.tests.xpc-requirement\" and cdhash H\""];
    for (NSUInteger i=0;i<hash.length;++i)
        [rule appendFormat:@"%02x",unsigned(bytes[i] ^ (!matching && i==0))];
    [rule appendString:@"\""];
    NSNumber *flags=info[(__bridge id)kSecCodeInfoFlags];
    CHECK(flags.unsignedIntValue & kSecCodeSignatureRuntime);
#ifdef UR_XPC_APPLE_SIGNED_CHECK
    CHECK(!(flags.unsignedIntValue & kSecCodeSignatureAdhoc));
    NSString *team=info[(__bridge id)kSecCodeInfoTeamIdentifier];
    CHECK([team isKindOfClass:NSString.class] && team.length==10);
    for (NSUInteger i=0;i<team.length;i++) {
        unichar c=[team characterAtIndex:i];
        CHECK((c>='A' && c<='Z') || (c>='0' && c<='9'));
    }
    [rule appendFormat:@" and anchor apple generic and certificate leaf[subject.OU] = \"%@\"",team];
#else
    CHECK(flags.unsignedIntValue & kSecCodeSignatureAdhoc);
#endif
    // A malformed requirement or unrelated validation error must never
    // count as a successful rejection by XPC.
    SecRequirementRef req=nullptr;
    CHECK(SecRequirementCreateWithString((__bridge CFStringRef)rule,kSecCSDefaultFlags,&req)==errSecSuccess);
    const auto status=SecCodeCheckValidity(code,kSecCSNoNetworkAccess,req);
    CFRelease(req);
    CHECK(matching ? status==errSecSuccess : status==errSecCSReqFailed);
    return [rule copy];
}

void restrictPeer(NSXPCConnection *connection,NSString *rule) {
    @try { [connection setCodeSigningRequirement:rule]; }
    @catch (NSException *) { fail(__LINE__); }
    __weak NSXPCConnection *weak=connection;
    connection.interruptionHandler=^{ [weak invalidate]; };
}
}

@protocol URMockMessage
- (void)join;
- (void)count:(uint32_t)token reply:(void (^)(uint32_t))reply;
@end

@interface MockPeer : NSObject<URMockMessage>
@property(nonatomic,strong) dispatch_semaphore_t joined;
@property(atomic) unsigned events;
@end
@implementation MockPeer
- (void)join {dispatch_semaphore_signal(self.joined);}
- (void)count:(uint32_t)token reply:(void (^)(uint32_t))reply {
    CHECK(token==41);
    self.events=1;
    reply(token+1);
}
@end

@interface MockListener : NSObject<NSXPCListenerDelegate>
@property(atomic,strong) NSXPCConnection *incoming;
@property(nonatomic,strong) MockPeer *peer;
@property(nonatomic,copy) NSString *rule;
@property(nonatomic,strong) dispatch_semaphore_t closed;
@end

@implementation MockListener
- (BOOL)listener:(NSXPCListener *)listener shouldAcceptNewConnection:(NSXPCConnection *)connection {
    CHECK(listener && !self.incoming && connection.effectiveUserIdentifier==getuid() &&
          connection.processIdentifier==getpid());
    self.incoming=connection;
    restrictPeer(connection,self.rule);
    connection.exportedInterface=[NSXPCInterface interfaceWithProtocol:@protocol(URMockMessage)];
    connection.exportedObject=self.peer;
    connection.remoteObjectInterface=[NSXPCInterface interfaceWithProtocol:@protocol(URMockMessage)];
    auto closed=self.closed;
    connection.invalidationHandler=^{dispatch_semaphore_signal(closed);};
    [connection activate];
    return YES;
}
@end

enum class Case { accepted, rejectOperation, rejectReply };
static void exchange(NSString *valid,NSString *other,bool reverse,Case which) {
    const bool match=which==Case::accepted;
    const bool wrongReply=which==Case::rejectReply;
    const auto label=reverse?(wrongReply?"callback reply":"callback"):(wrongReply?"request reply":"request");
    const bool rejectAtListener=!match && (reverse==wrongReply);
    const bool rejectAtClient=!match && !rejectAtListener;
    // Each direction and pin gets a fresh connection. Do not send an
    // operation on an already-invalidated connection to test rejection.
    MockListener *delegate=[MockListener new];
    delegate.rule=rejectAtListener?other:valid;
    delegate.closed=dispatch_semaphore_create(0);
    delegate.peer=[MockPeer new];
    delegate.peer.joined=dispatch_semaphore_create(0);
    NSXPCListener *listener=NSXPCListener.anonymousListener;
    listener.delegate=delegate;
    [listener activate];
    MockPeer *clientPeer=[MockPeer new];
    NSXPCConnection *client=[[NSXPCConnection alloc] initWithListenerEndpoint:listener.endpoint];
    restrictPeer(client,rejectAtClient?other:valid);
    client.exportedInterface=[NSXPCInterface interfaceWithProtocol:@protocol(URMockMessage)];
    client.exportedObject=clientPeer;
    client.remoteObjectInterface=[NSXPCInterface interfaceWithProtocol:@protocol(URMockMessage)];
    auto closed=dispatch_semaphore_create(0);
    client.invalidationHandler=^{dispatch_semaphore_signal(closed);};
    [client activate];
    if (reverse) {
        // Open the connection with a content-free, one-way notification.
        // Its first reverse message must pass the client's requirement.
        id<URMockMessage> gate=[client remoteObjectProxyWithErrorHandler:^(NSError *) {fail(__LINE__);}];
        [gate join];
        waitFor(delegate.peer.joined);
    }
    auto done=dispatch_semaphore_create(0);
    __block bool replied=false,errored=false;
    __block NSInteger errorCode=0;
    NSXPCConnection *source=reverse?delegate.incoming:client;
    id<URMockMessage> remote=[source remoteObjectProxyWithErrorHandler:^(NSError *error) {
        CHECK([error.domain isEqualToString:NSCocoaErrorDomain]);
        errorCode=error.code;
        errored=true;
        dispatch_semaphore_signal(done);
    }];
    [remote count:41 reply:^(uint32_t value) {
        CHECK(value==42);
        replied=true;
        dispatch_semaphore_signal(done);
    }];
    waitFor(done);
    if (!delegate.incoming || replied!=match || errored==match) {
        fprintf(stderr,"Unexpected %s, matching=%d connected=%d reply=%d error=%ld received=%u/%u\n",
            label,match,delegate.incoming!=nil,replied,(long)errorCode,delegate.peer.events,clientPeer.events);
        fail(__LINE__);
    }
    // A mismatch on a reply may call only the error handler. Check its
    // specific code and tear down explicitly, as the application's caller does.
    if (wrongReply && errorCode!=NSXPCConnectionCodeSigningRequirementFailure) {
        fprintf(stderr,"Unexpected reply rejection code %ld\n",(long)errorCode);
        fail(__LINE__);
    }
    if (match || wrongReply) [client invalidate];
    // A rejected inbound operation must independently invalidate both
    // endpoints. Neither a timeout nor the sender's error can pass this check.
    waitFor(closed);
    waitFor(delegate.closed);
    const bool delivered=match || wrongReply;
    CHECK(delegate.peer.events==unsigned(delivered && !reverse));
    CHECK(clientPeer.events==unsigned(delivered && reverse));
    [listener invalidate];
    printf("PASS %s %s\n",label,match?"accepted":"rejected");
    fflush(stdout);
}

int main(int argc,char **) {
    if (argc!=1 || geteuid()==0 || geteuid()!=getuid()) return 77;
    alarm(25);
    @autoreleasepool {
        SecCodeRef code=nullptr;
        SecStaticCodeRef file=nullptr;
        CFDictionaryRef dictionary=nullptr;
        CHECK(SecCodeCopySelf(kSecCSDefaultFlags,&code)==errSecSuccess);
        CHECK(SecCodeCopyStaticCode(code,kSecCSDefaultFlags,&file)==errSecSuccess);
        CHECK(SecCodeCopySigningInformation(file,kSecCSSigningInformation,&dictionary)==errSecSuccess);
        NSDictionary *info=CFBridgingRelease(dictionary);
        NSString *valid=requirement(code,info,true), *other=requirement(code,info,false);
        CFRelease(file);
        CFRelease(code);
        exchange(valid,other,false,Case::accepted);
        exchange(valid,other,true,Case::accepted);
        exchange(valid,other,false,Case::rejectOperation);
        exchange(valid,other,true,Case::rejectOperation);
        // The caller deliberately expects a different responder. The
        // content-free request can reach its peer, but its reply must fail.
        exchange(valid,other,false,Case::rejectReply);
    }
}
