// Isolated first-login broker. Synthetic pins and identity come from stdin,
// fixture controls from fd 3. Only fixed test markers can leave on stdout.
#if !defined(UR_FIRST_LOOPBACK) || UR_FIRST_LOOPBACK != 1
#error "The integration test requires the loopback-only server."
#endif
#import "Server.h"
#import "Enrollment.h"
#import "Wire.h"
#include "../Channel.hpp"
#include <cassert>
#include <cstring>
#include <unistd.h>

namespace {
bool fixtureConsoleOwner=false;
void mark(const char *text) {
    puts(text);
    fflush(stdout);
}
}

// The only definition of this fixture hook. Server.mm references it only
// under UR_FIRST_LOOPBACK. No system account or session is queried.
extern "C" bool URFirstTestConsoleOwner(void) {
    dispatch_assert_queue(dispatch_get_main_queue());
    return fixtureConsoleOwner;
}

@interface UREnrollment ()
- (instancetype)initWithFixture:(NSDictionary *)input;
- (void)revoke;
@end

// Enrollment.mm is deliberately excluded from the test target.
@implementation UREnrollment {
    NSData *_fixture;
}
- (instancetype)initWithFixture:(NSDictionary *)input {
    if ((self=[super init])) {
        _owner=[input[@"owner"] copy];
        _peer=[input[@"peer"] copy];
        _fixture=[input[@"identity"] dataUsingEncoding:NSUTF8StringEncoding];
    }
    return self;
}
+ (instancetype)readCurrent { abort(); }
- (BOOL)stillAuthorized { return _fixture!=nil; }
- (NSData *)localIdentity { return _fixture; }
- (void)revoke { _fixture=nil;mark("REVOKED"); }
@end

@interface FixtureSurface : NSObject<URFirstSurface>
- (void)disconnect;
- (void)holdNext;
- (void)finishHeld;
- (void)deferStart;
- (void)finishStart:(BOOL)accepted;
- (void)denyNextPrepare;
- (void)denyNextInput;
@end

@implementation FixtureSurface {
    uint64_t _current,_closed;
    int _source;
    bool _started,_delayed,_denyPrepare,_denyInput;
    dispatch_block_t _held;
    bool _deferStart;
    NSMutableArray *_starts;
}

- (void)denyNextPrepare {
    assert(!_current && !_held && !_delayed);
    _denyPrepare=true;
    mark("DENY_PREPARE");
}
- (void)denyNextInput {
    assert(_current && _started);
    _denyInput=true;
    mark("DENY_INPUT");
}
- (void)holdNext {
    assert(!_current && !_held && !_delayed);
    _delayed=true;
    mark("DEFER");
}
- (void)finishHeld {
    assert(_held);
    _held();
    _held=nil;
    mark("FINISHED");
}

// Hold the start response separately from preparation. A cancelled
// session can still complete its own callback after its successor starts.
- (void)deferStart {
    assert(!_current && !_deferStart && _starts.count<2);
    _deferStart=true;
    mark("DEFER_START");
}
- (void)finishStart:(BOOL)accepted {
    assert(_starts.count);
    void (^reply)(BOOL)=_starts.firstObject;
    [_starts removeObjectAtIndex:0];
    reply(accepted);
    mark(accepted?"START_YES":"START_NO");
}

- (void)prepare:(uint64_t)session displayMode:(uint32_t)mode
          reply:(void (^)(NSFileHandle *,uint32_t,uint32_t))reply {
    assert(!_current && session>_closed);
    if (_denyPrepare) {
        _denyPrepare=false;
        mark("REFUSED");
        reply(nil,0,0);
        return;
    }
    _current=session;
    int pair[2];
    assert(socketpair(AF_UNIX,SOCK_STREAM,0,pair)==0);
    _source=pair[0];
    assert(mode<=URLoginModeCount);
    mark(mode==10?"PREPARE_NEAR120":mode==9?"PREPARE_NEAR60":
         mode==8?"PREPARE_4K120":mode?"PREPARE_DISPLAY":"PREPARE");
    NSFileHandle *pipe=[[NSFileHandle alloc] initWithFileDescriptor:pair[1] closeOnDealloc:YES];
    if (_delayed) {
        _delayed=false;
        _held=^{ reply(pipe,1920,1080); };
    } else reply(pipe,1920,1080);
}

- (void)start:(uint64_t)session reply:(void (^)(BOOL))reply {
    assert(_current==session && !_started);
    _started=true;
    // A syntactically valid transport packet with 32 fixed marker bytes.
    // There is no actual image and the test viewer never decodes the body.
    ur::Packet header{.kind=ur::video,.seq=1,.capture=10,.submit=20,.encoded=30,
                      .sets={4,4,4},.size=32};
    uint8_t bytes[sizeof(header)+32];
    memcpy(bytes,&header,sizeof(header));
    // A second queued response gets a different body so that mistakenly
    // replaying a cancelled session's bytes cannot pass the positive test.
    memset(bytes+sizeof(header),_starts.count?0xa5:0x5a,32);
    assert(send(_source,bytes,sizeof(bytes),MSG_NOSIGNAL)==sizeof(bytes));
    if (_deferStart) {
        _deferStart=false;
        if (!_starts) _starts=[NSMutableArray array];
        [_starts addObject:[reply copy]];
        mark("FRAME_STAGED");
    } else {
        mark("START");
        reply(YES);
    }
    const int fd=dup(_source);
    assert(fd>=0);
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_DEFAULT,0),^{
        ur::Packet ack{};
        ssize_t n=recv(fd,&ack,sizeof(ack),MSG_WAITALL);
        close(fd);
        if (n>0) {
            ur::Packet expected{.kind=ur::ack,.seq=1};
            assert(n==sizeof(ack) && !memcmp(&ack,&expected,sizeof(ack)));
            dispatch_async(dispatch_get_main_queue(),^{ if (self->_current==session) mark("ACK"); });
        }
    });
}

- (void)input:(uint64_t)session action:(uint32_t)action key:(uint32_t)key
            x:(double)x y:(double)y reply:(void (^)(BOOL))reply {
    assert(_current==session && _started && !key);
    if (_denyInput) {
        _denyInput=false;
        mark("INPUT_REFUSED");
        reply(NO);
        return;
    }
    if (action==uint32_t(URAction::reset)) {
        assert(!x && !y);
        mark("RESET");
    } else {
        assert(action==uint32_t(URAction::move) && x==.25 && y==.75);
        mark("MOVE");
    }
    reply(YES);
}

- (void)disconnect {
    if (!_current) return;
    shutdown(_source,SHUT_RDWR);
    close(_source);
    _current=0;
    _started=false;
    _denyInput=false;
}
- (void)close:(uint64_t)session {
    assert(session>_closed && (!_current || _current==session));
    _closed=session;
    mark(_current?"CLOSED":"CANCELLED");
    [self disconnect];
}
@end

int main(int argc,char **) {
    if (argc!=1 || getuid()!=geteuid() || geteuid()<501) return 64;
    alarm(30);
    @autoreleasepool {
        auto data=NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
        NSDictionary *input=[NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
        assert([input isKindOfClass:NSDictionary.class] && input.count==3);
        UREnrollment *grant=[[UREnrollment alloc] initWithFixture:input];
        FixtureSurface *surface=[FixtureSurface new];
        URFirstServer *server=[[URFirstServer alloc] initWithAccess:grant surface:surface
            ended:^{ mark("END");exit(0); }];
        assert(server);
        static dispatch_source_t commands;
        commands=dispatch_source_create(DISPATCH_SOURCE_TYPE_READ,3,0,dispatch_get_main_queue());
        dispatch_source_set_event_handler(commands,^{
            char event;
            if (read(3,&event,1)!=1) exit(65);
            if (event=='R') [grant revoke];
            else if (event=='X') {
                // Publish both changes in a single main queue callback.
                fixtureConsoleOwner=true;
                [grant revoke];
            }
            else if (event=='D') [surface denyNextPrepare];
            else if (event=='I') [surface denyNextInput];
            else if (event=='O') {
                fixtureConsoleOwner=true;
                mark("OWNER");
            }
            else if (event=='H') [surface holdNext];
            else if (event=='L') [surface finishHeld];
            else if (event=='T') [surface deferStart];
            else if (event=='Y') [surface finishStart:YES];
            else if (event=='N') [surface finishStart:NO];
            else if (event=='V') {
                // The positive callback must recheck authorization even
                // when the periodic revocation timer has not run yet.
                [grant revoke];
                [surface finishStart:YES];
            }
            else if (event=='G') {
                [server surfaceGone];
                [surface disconnect];
                mark("GONE");
            } else exit(66);
        });
        dispatch_resume(commands);
        [server start];
    }
    dispatch_main();
}
