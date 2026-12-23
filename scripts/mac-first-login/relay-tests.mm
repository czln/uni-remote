#define __STDC_WANT_LIB_EXT1__ 1
// A deterministic substitute at the two network calls lets us hold sends,
// split receives and deliver late callbacks. No IP socket or account needed.
#import "VideoRelay.h"
#include "../Channel.hpp"
#include <cassert>
#include <cerrno>
#include <cstring>
#include <vector>

@interface URFakeStream : NSObject
@property(nonatomic,copy) nw_connection_receive_completion_t receive;
@property(nonatomic,copy) nw_connection_send_completion_t send;
@property(nonatomic,strong) NSMutableData *output;
@property(nonatomic) uint32_t requested;
@property(nonatomic) unsigned ended;
@end
@implementation URFakeStream
@end

static void fakeReceive(nw_connection_t stream,uint32_t min,uint32_t max,
                        nw_connection_receive_completion_t callback) {
    URFakeStream *f=(URFakeStream *)(id)stream;
    assert(!f.receive && min==1 && max && max<=sizeof(ur::Packet));
    f.requested=max;
    f.receive=callback;
}

static void fakeSend(nw_connection_t stream,dispatch_data_t bytes,nw_content_context_t context,
                     bool complete,nw_connection_send_completion_t callback) {
    URFakeStream *f=(URFakeStream *)(id)stream;
    assert(!f.send && complete && context && dispatch_data_get_size(bytes)<=65536);
    f.send=callback;
    dispatch_data_apply(bytes,^(dispatch_data_t, size_t, const void *ptr, size_t n) {
        [f.output appendBytes:ptr length:n];
        return true;
    });
}

#define nw_connection_receive fakeReceive
#define nw_connection_send fakeSend
#include "VideoRelay.mm"
#undef nw_connection_receive
#undef nw_connection_send

namespace {
using Bytes=std::vector<uint8_t>;
using ur::Packet;

Bytes video(uint64_t seq,size_t size=128) {
    Packet frame{.kind=ur::video,.seq=seq,.capture=10,.submit=20,.encoded=30,.size=uint32_t(size)};
    if (seq==1) frame.sets[0]=frame.sets[1]=frame.sets[2]=4;
    Bytes data(sizeof frame+size,0x5a);
    memcpy(data.data(),&frame,sizeof frame);
    return data;
}

void put(int fd,const void *p,size_t n) {
    while (n) {
        auto wrote=send(fd,p,n,MSG_NOSIGNAL);
        assert(wrote>0);
        p=(const uint8_t*)p+wrote;
        n-=size_t(wrote);
    }
}

struct Fixture {
    URFakeStream *wire=[URFakeStream new];
    URVideoRelay *relay;
    dispatch_queue_t q=dispatch_queue_create("test.local.media",DISPATCH_QUEUE_SERIAL);
    int local=-1,peer=-1;

    Fixture(const Fixture&)=delete;
    Fixture(bool start=true) {
        wire.output=[NSMutableData new];
        int pair[2];
        assert(!socketpair(AF_UNIX,SOCK_STREAM,0,pair));
        local=pair[0];
        peer=pair[1];
        const int buffer=256*1024;
        setsockopt(peer,SOL_SOCKET,SO_SNDBUF,&buffer,sizeof buffer);
        const timeval timeout={2,0};
        assert(!setsockopt(peer,SOL_SOCKET,SO_RCVTIMEO,&timeout,sizeof timeout));
        assert(!setsockopt(peer,SOL_SOCKET,SO_SNDTIMEO,&timeout,sizeof timeout));
        NSFileHandle *handle=[[NSFileHandle alloc] initWithFileDescriptor:local closeOnDealloc:YES];
        URFakeStream *stream=wire;
        dispatch_queue_t queue=q;
        relay=[[URVideoRelay alloc] initWithVideo:(nw_connection_t)(id)stream channel:handle
            queue:q ended:^{ dispatch_assert_queue(queue); stream.ended++; }];
        assert(relay);
        if (start) dispatch_sync(q,^{ [relay start]; [relay start]; });
    }
    ~Fixture() {
        stop();
        if (peer>=0) close(peer);
    }
    void stop() {
        dispatch_sync(q,^{ [relay stop]; [relay stop]; [relay start]; });
    }
    void until(bool (^ready)()) {
        for (int i=0;i<1000;i++) {
            __block bool done;
            dispatch_sync(q,^{ done=ready(); });
            if (done) return;
            usleep(1000);
        }
        assert(false && "timeout");
    }
    void waitSend() { until(^bool{ return wire.send!=nil; }); }
    void waitReceive() { until(^bool{ return wire.receive!=nil; }); }
    void begin() { dispatch_sync(q,^{ [relay start]; }); }
    bool drained(size_t length) {
        __block bool result;
        dispatch_sync(q,^{ result=wire.output.length==length && !wire.send; });
        return result;
    }
    void expectEnded() {
        until(^bool{ return wire.ended==1; });
        stop();
        assert(wire.ended==1);
    }
    void deliver(const void *p,size_t n,bool complete=false) {
        dispatch_sync(q,^{
            auto receive=wire.receive;
            assert(receive && n<=wire.requested);
            wire.receive=nil;
            auto part=n ? dispatch_data_create(p,n,q,DISPATCH_DATA_DESTRUCTOR_DEFAULT) : nullptr;
            receive(part,nil,complete,nil);
        });
        dispatch_sync(q,^{});
    }
    void feedback(Packet p) { deliver(&p,sizeof p); }
    void finishSend(bool failed=false) {
        dispatch_sync(q,^{
            auto send=wire.send;
            assert(send);
            wire.send=nil;
            send(failed ? (nw_error_t)(id)wire : nil);
        });
        dispatch_sync(q,^{});
    }
    void expectData(Packet p) {
        Packet actual;
        assert(recv(peer,&actual,sizeof actual,MSG_WAITALL)==sizeof actual);
        assert(!memcmp(&p,&actual,sizeof p));
    }
    void noFeedback() {
        uint8_t b;
        auto count=recv(peer,&b,1,MSG_DONTWAIT);
        assert(!count || (count<0 && (errno==EAGAIN || errno==ECONNRESET)));
    }
};

void checkStream() {
    Fixture f;
    const auto large=video(1,92000),next=video(2);
    put(f.peer,large.data(),21); // partial header
    usleep(4000);
    f.noFeedback();
    put(f.peer,large.data()+21,large.size()-21);
    f.waitSend();
    const auto first=f.wire.output.length;
    put(f.peer,next.data(),next.size());
    usleep(4000);
    assert(first>0 && first<=65536 && f.wire.output.length==first);
    while (true) {
        f.finishSend();
        if (f.drained(large.size()+next.size())) break;
        f.waitSend();
    }
    assert(!memcmp(f.wire.output.bytes,large.data(),large.size()));
    assert(!memcmp((const uint8_t *)f.wire.output.bytes+large.size(),next.data(),next.size()));
    Packet ack{.kind=ur::ack,.seq=1};
    f.deliver(&ack,13);
    f.noFeedback();
    assert(f.wire.requested==sizeof ack-13);
    f.deliver((const uint8_t*)&ack+13,sizeof ack-13);
    f.expectData(ack);
    f.feedback({.kind=ur::ack,.seq=2});
    f.expectData({.kind=ur::ack,.seq=2});
    const Packet ping{.kind=ur::ping,.seq=330};
    f.feedback(ping);
    f.expectData(ping);
    Packet pong{.kind=ur::pong,.seq=330,.display=40,.capture=50};
    put(f.peer,&pong,sizeof pong);
    f.waitSend();
    f.finishSend();
    assert(f.wire.output.length==large.size()+next.size()+sizeof pong);
    f.feedback(ack); // replay
    f.expectEnded();
    f.noFeedback();
}

void checkRejects() {
    const Packet ping{.kind=ur::ping,.seq=9};
    for (int i=0;i<12;i++) {
        Packet p=ping;
        switch (i) {
            case 0: p.magic=0;break;
            case 1: p.kind=ur::video;break;
            case 2: p.kind=ur::pong;break;
            case 3: p.kind=ur::ack;break; // cannot ACK unsent video
            case 4: p.seq=0;break;
            case 5: p.input=1;break;
            case 6: p.size=100;break;
            case 7: p.sets[1]=20;break;
            case 8: p.capture=1;break;
            case 9: p.submit=2;break;
            case 10: p.encoded=3;break;
            case 11: p.display=4;break;
        }
        Fixture f;
        f.feedback(p);
        f.expectEnded();
        f.noFeedback();
    }
    {
        Fixture f;
        f.feedback(ping); f.expectData(ping);
        f.feedback(ping); f.expectEnded(); f.noFeedback();
    }
    {
        Fixture f;
        const auto bytes=video(1);
        put(f.peer,bytes.data(),bytes.size()-1);
        f.waitSend();
        f.feedback({.kind=ur::ack,.seq=1}); // payload has not completed
        f.expectEnded();
        f.noFeedback();
    }
    for (int i=0;i<3;i++) {
        Fixture f;
        Packet p;
        auto b=video(1);
        memcpy(&p,b.data(),sizeof p);
        if (i==0) p.input=9;
        if (i==1) p.kind=ur::ack;
        if (i==2) p.size=UINT32_MAX;
        put(f.peer,&p,sizeof p);
        f.expectEnded();
        assert(!f.wire.output.length);
    }
    for (int type : {SOCK_DGRAM,SOCK_STREAM}) {
        int pair[2];
        assert(!(type==SOCK_DGRAM ? socketpair(AF_UNIX,type,0,pair) : pipe(pair)));
        auto channel=[[NSFileHandle alloc] initWithFileDescriptor:pair[0] closeOnDealloc:YES];
        auto queue=dispatch_queue_create("test.bad.input",DISPATCH_QUEUE_SERIAL);
        assert(![[URVideoRelay alloc] initWithVideo:(nw_connection_t)(id)[URFakeStream new]
            channel:channel queue:queue ended:^{ assert(false); }]);
        close(pair[1]);
    }
}

void checkShutdown() {
    {
        Fixture f(false);
        f.stop();
        assert(!f.wire.ended && !f.wire.receive);
    }
    {
        Fixture f;
        auto bytes=video(1);
        put(f.peer,bytes.data(),bytes.size());
        f.waitSend();
        f.stop();
        f.finishSend(true); // late send error
        f.feedback({.kind=ur::ping,.seq=3}); // late receive
        assert(!f.wire.ended);
        f.noFeedback();
    }
    {
        Fixture f;
        uint8_t b=0;
        f.deliver(&b,1);
        f.deliver(nullptr,0,true);
        f.expectEnded();
        f.noFeedback();
    }
    {
        Fixture f;
        close(f.peer);f.peer=-1;
        f.expectEnded();
        f.deliver(nullptr,0,true); // network ended too
        assert(f.wire.ended==1);
    }
    {
        Fixture f;
        const auto data=video(1);
        put(f.peer,data.data(),data.size());
        f.waitSend();
        f.finishSend(true);
        f.expectEnded();
    }
}

void checkFeedbackPressure(bool cancel) {
    Fixture f(false);
    uint8_t fill[4096]={};
    size_t queued=0;
    for (;;) {
        auto n=send(f.local,fill,sizeof fill,MSG_DONTWAIT|MSG_NOSIGNAL);
        if (n<0) { assert(errno==EAGAIN);break; }
        assert(n>0);queued+=size_t(n);
    }
    assert(queued);
    f.begin();
    Packet ping{.kind=ur::ping,.seq=7};
    f.feedback(ping);
    // The network must stay paused while the local socket is blocked.
    assert(!f.wire.receive);
    if (cancel) f.stop();
    while (queued) {
        auto n=recv(f.peer,fill,std::min(queued,sizeof fill),0);
        assert(n>0);queued-=size_t(n);
    }
    if (cancel) {
        f.noFeedback();
        assert(!f.wire.ended);
        return;
    }
    f.expectData(ping);
    f.waitReceive();
    f.stop();
    assert(!f.wire.ended);
}
}
int main() {
    @autoreleasepool {
        alarm(15);
        checkStream();
        checkRejects();
        checkShutdown();
        checkFeedbackPressure(false);
        checkFeedbackPressure(true);
        puts("Video relay validation, backpressure and closure tests passed (synthetic socketpairs)");
    }
}
