// Isolated first-login broker. Synthetic pins and identity come from stdin,
// fixture controls from fd 3. Only fixed test markers can leave on stdout.
#if !defined(UR_FIRST_LOOPBACK) || UR_FIRST_LOOPBACK != 1
#error "The integration test requires the loopback-only server."
#endif
#import "Server.h"
#import "Enrollment.h"
#import "Wire.h"
#if UR_TEST_ANONYMOUS_XPC
#import "../mac-login-proof/AnonymousSurface.h"
#include "../mac-login-proof/RelayCard.hpp"
#endif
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
        _controllers=@{_peer:input[@"platform"] ?: @"darwin"};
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
#if UR_TEST_ANONYMOUS_XPC
- (void)planPreview:(preview::Strategy)strategy replace:(BOOL)replace;
- (void)checkPreview;
#endif
- (void)finishAfter:(dispatch_time_t)exitAfter;
- (void)disconnect;
- (void)holdNext;
- (void)finishHeld;
- (void)deferStart;
- (void)finishStart:(BOOL)accepted;
- (void)denyNextPrepare;
- (void)showNextNotice;
- (void)denyNextInput;
@end

@implementation FixtureSurface {
    uint64_t _current,_closed;
    dispatch_time_t _exitAfter;
    int _source;
    bool _started,_delayed,_denyPrepare,_denyInput,_ending,_notice;
    uint64_t _noticeFloor;
    dispatch_block_t _held;
    bool _deferStart;
    NSMutableArray *_starts;
#if UR_TEST_ANONYMOUS_XPC
    std::optional<preview::RelayCard> _card;
#endif
}

#if UR_TEST_ANONYMOUS_XPC
- (void)planPreview:(preview::Strategy)strategy replace:(BOOL)replace {
    assert(!_current && !_card);
    _card.emplace(strategy,replace);
    mark("PREVIEW");
}
- (void)checkPreview {
    assert(_current && _started && _card && _card->verifyReturnedBytes(3,_current));
    mark("PREVIEW_ONLY");
}
#endif

- (void)denyNextPrepare {
    assert(!_current && !_held && !_delayed);
    _denyPrepare=true;
    mark("DENY_PREPARE");
}
- (void)showNextNotice {
    assert(!_current && !_held && !_delayed);
    _notice=true;
    mark("NOTICE");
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
          reply:(URSurfaceReply)reply {
    assert(!_current && session>_closed);
    if (_denyPrepare) {
        _denyPrepare=false;
        mark("REFUSED");
        reply(nil,0,0,NO);
        return;
    }
    // Exercise a standby challenge without registering or waking a display.
    if (mode==7) {
        mark("SLEEPING");
        reply(nil,0,URNeedsWake,NO);
        return;
    }
    if (mode&URConfirmedWake) {
        assert(mode==(7|URConfirmedWake));
        mark("WAKE_APPROVED");
        mode&=~URConfirmedWake;
    }
    _current=session;
    int pair[2];
    assert(socketpair(AF_UNIX,SOCK_STREAM,0,pair)==0);
    _source=pair[0];
    assert(mode<=URLoginModeCount);
    mark(mode==10?"PREPARE_NEAR120":mode==9?"PREPARE_NEAR60":
         mode==8?"PREPARE_4K120":mode?"PREPARE_DISPLAY":"PREPARE");
    NSFileHandle *pipe=[[NSFileHandle alloc] initWithFileDescriptor:pair[1] closeOnDealloc:YES];
    if (_notice) {
        reply(pipe,1920,1080,YES);
        return;
    }
#if UR_TEST_ANONYMOUS_XPC
    if (_card) {
        assert(mode==0 && !_delayed);
        const auto dimensions=_card->prepare(session);
        assert(dimensions.width && dimensions.height);
        reply(pipe,dimensions.width,dimensions.height,NO);
        return;
    }
#endif
    if (_delayed) {
        _delayed=false;
        _held=^{ reply(pipe,1920,1080,NO); };
    } else reply(pipe,1920,1080,NO);
}

- (void)sendMarker:(uint64_t)sequence {
    // A transport packet with 32 fixed marker bytes. Distinguish a second
    // frame on this same connection from a cancelled session's bytes.
    ur::Packet header{.kind=ur::video,.seq=sequence,.capture=10,.submit=20,.encoded=30,
                      .sets={4,4,4},.size=32};
    uint8_t bytes[sizeof(header)+32];
    memcpy(bytes,&header,sizeof(header));
    memset(bytes+sizeof(header),sequence==2?0x77:_starts.count?0xa5:0x5a,32);
    assert(send(_source,bytes,sizeof(bytes),MSG_NOSIGNAL)==sizeof(bytes));
}

- (void)awaitACK:(uint64_t)sequence session:(uint64_t)session {
    const int fd=dup(_source);
    assert(fd>=0);
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_DEFAULT,0),^{
        ur::Packet ack{};
        ssize_t n=recv(fd,&ack,sizeof(ack),MSG_WAITALL);
        close(fd);
        if (n>0) {
            ur::Packet expected{.kind=ur::ack,.seq=sequence};
            assert(n==sizeof(ack) && !memcmp(&ack,&expected,sizeof(ack)));
            dispatch_async(dispatch_get_main_queue(),^{ if (self->_current==session) mark("ACK"); });
        }
    });
}

- (void)start:(uint64_t)session reply:(void (^)(BOOL))reply {
    assert(_current==session && !_started);
    _started=true;
#if UR_TEST_ANONYMOUS_XPC
    if (_card) {
        using Send=preview::RelayCard::Send;
        const auto result=_card->sendFrame(_source,session);
        if (result==Send::blocked) { mark("PREVIEW_CHANGED");reply(NO);return; }
        assert(result==Send::sent);
    } else
#endif
    [self sendMarker:1];
    if (_deferStart) {
        _deferStart=false;
        if (!_starts) _starts=[NSMutableArray array];
        [_starts addObject:[reply copy]];
        mark("FRAME_STAGED");
    } else {
        mark("START");
        reply(YES);
    }
    [self awaitACK:1 session:session];
}

- (void)input:(uint64_t)session action:(uint32_t)action key:(uint32_t)key
            x:(double)x y:(double)y acknowledged:(uint64_t)frame reply:(void (^)(BOOL))reply {
    assert(_current==session && _started);
    if (frame<_noticeFloor) {
        assert(frame==1);
        mark("STALE_INPUT");
        reply(YES);return;
    }
    if (_noticeFloor) assert(frame==2);
    if (action==uint32_t(URAction::keyDown) || action==uint32_t(URAction::keyUp)) {
        assert(key==48 && !x && !y);
        mark(action==uint32_t(URAction::keyDown)?"TAB_DOWN":"TAB_UP");
        reply(YES);return;
    }
    assert(!key);
    if (action==uint32_t(URAction::press) || action==uint32_t(URAction::release)) {
        assert(x==.5 && y==(_notice?.4:.9));
        if (_notice && action==uint32_t(URAction::release)) {
            assert(frame==1);
            _notice=false;
            _noticeFloor=2;
            [self sendMarker:2];
            [self awaitACK:2 session:session];
        }
        mark(action==uint32_t(URAction::press)?"PRESS":"RELEASE");
        reply(YES);return;
    }
#if UR_TEST_ANONYMOUS_XPC
    if (_card) { mark("PREVIEW_BLOCKED");reply(NO);return; }
#endif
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

// A close sent by the server during shutdown is one-way. Do not terminate
// the fixture before the simulated agent has processed it and closed its fd.
- (void)finishAfter:(dispatch_time_t)exitAfter {
    dispatch_assert_queue(dispatch_get_main_queue());
    if (_current) { _ending=true;_exitAfter=exitAfter;return; }
    mark("END");
    if (exitAfter==DISPATCH_TIME_NOW) exit(0);
    dispatch_after(exitAfter,dispatch_get_main_queue(),^{ exit(0); });
}
- (void)disconnect {
    if (!_current) return;
    shutdown(_source,SHUT_RDWR);
    close(_source);
    _current=0;
#if UR_TEST_ANONYMOUS_XPC
    _card.reset();
#endif
    _started=false;
    _notice=false;
    _noticeFloor=0;
    _denyInput=false;
    if (_ending) [self finishAfter:_exitAfter];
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
        assert([input isKindOfClass:NSDictionary.class] && input.count==4);
        UREnrollment *grant=[[UREnrollment alloc] initWithFixture:input];
        FixtureSurface *surface=[FixtureSurface new];
#if UR_TEST_ANONYMOUS_XPC
        static URAnonymousSurface *bridge;
        bridge=[URAnonymousSurface new];
        id<URFirstSurface> remote=[bridge connect:surface];
#else
        id<URFirstSurface> remote=surface;
#endif
        URFirstServer *server=[[URFirstServer alloc] initWithAccess:grant surface:remote
            ended:^(dispatch_time_t exitAfter) { [surface finishAfter:exitAfter]; }];
        assert(server);
        static dispatch_source_t commands;
        commands=dispatch_source_create(DISPATCH_SOURCE_TYPE_READ,3,0,dispatch_get_main_queue());
        dispatch_source_set_event_handler(commands,^{
            char event;
            if (read(3,&event,1)!=1) exit(65);
            if (event=='R') [grant revoke];
#if UR_TEST_ANONYMOUS_XPC
            else if (event=='W') [surface planPreview:preview::Strategy::singleWindow replace:NO];
            else if (event=='P'||event=='M') [surface planPreview:preview::Strategy::existingOutput replace:event=='M'];
            else if (event=='F') [surface checkPreview];
#endif
            else if (event=='X') {
                // Publish both changes in a single main queue callback.
                fixtureConsoleOwner=true;
                [grant revoke];
            }
            else if (event=='D') [surface denyNextPrepare];
            else if (event=='Q') [surface showNextNotice];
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
                dispatch_block_t gone=^{
                    // surfaceGone may synchronously end a session which
                    // never confirmed a preview. Report its cause first.
                    mark("GONE");
                    [server surfaceGone];
                    [surface disconnect];
                };
#if UR_TEST_ANONYMOUS_XPC
                [bridge invalidateAgent:gone];
#else
                gone();
#endif
            } else exit(66);
        });
        dispatch_resume(commands);
        [server start];
    }
    dispatch_main();
}
