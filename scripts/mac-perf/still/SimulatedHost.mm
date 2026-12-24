#include "Endpoints.hpp"
#include "StillFrame.hpp"
#include "Pattern.hpp"
#include <poll.h>


// A synchronous fake validates that the host actually requests a new sync
// sample and keeps the original capture time. No VideoToolbox calls here.
namespace ur {
Encoder::Encoder(StreamFormat f,OnFrame onFrame,OnDrop d):format(f),callback(std::move(onFrame)),onDrop(std::move(d)) {}
Encoder::~Encoder()=default;
bool Encoder::open() {return true;}
bool Encoder::setRate(int) {return true;}
bool Encoder::encode(CVPixelBufferRef image,uint64_t index,uint64_t display,uint64_t capture,uint64_t deadline) {
    assert(image && lastInput<index);
    lastInput=index;
    auto t=nowUS();
    Frame next{index,display,capture,t,t,{},{}};
    if (requireSync.exchange(false)) next.sets[0]=next.sets[1]=next.sets[2]=2;
    next.bytes.assign(16,0);
    callback(std::move(next));
    return true;
}
}
using namespace ur;
struct Host {
    Link link=std::make_shared<Channel>(StreamFormat{16,16,60,40000,true});
    URHost *host=nil;
    int peer;
    uint64_t clock=100;
    explicit Host(bool old=false,bool auth=false) {
        assert(live==0);
        peer=link->openPair();
        assert(peer>=0);
        timeval timeout{2,0};
        assert(!setsockopt(peer,SOL_SOCKET,SO_RCVTIMEO,&timeout,sizeof timeout));
        host=[[URHost alloc] initWithLink:link display:1 authentication:auth];
        if (!auth) send({.kind=ping,.seq=clock,.display=old ? 0 : stillTag});
        [host start];
    }
    ~Host() {
        [host stop];
        close(peer);
        host=nil;
        waitLive(0);
    }
    static void waitLive(unsigned n) {
        for (int i=0;i<400 && live!=n;i++) usleep(5000);
        assert(live==n);
    }
    void send(Packet p) {assert(write(peer,&p,sizeof p)==sizeof p);}
    void ack(uint64_t seq) {send({.kind=ur::ack,.seq=seq});}
    void ok(uint64_t seq) {send({.kind=ping,.seq=++clock,.display=stillTag,.submit=seq});}
    void retry(uint64_t seq) {send({.kind=ping,.seq=++clock,.display=stillTag,.encoded=seq});}
    Packet receive(int ms=1200) {
        for (;;) {
            pollfd item{peer,POLLIN,0};
            const int result=poll(&item,1,ms);
            assert(result>=0);
            if (!result) return Packet{.kind=ping};
            Packet p{};
            assert(recv(peer,&p,sizeof p,MSG_WAITALL)==sizeof p);
            if (p.kind==pong) {assert(!p.input && !p.submit && !p.encoded); continue;}
            assert(p.kind==video && p.size==16 && p.validFrame(p.seq,true));
            uint8_t data[16];
            assert(recv(peer,data,16,MSG_WAITALL)==16);
            return p;
        }
    }
};
int main() {
    @autoreleasepool {
        unsetenv("UR_DROP_DECODE");
        setenv("UR_SINGLE_FRAME","1",1);
        {
            Host h(true);
            assert(h.receive().seq==1);
            h.ack(1);
            Host::waitLive(0);
            h.retry(1);
            assert(h.receive(75).seq==0);
        }
        {
            Host h(false,true);
            assert(h.link->status()==noCapture && live==0);
        }
        {
            Host h;
            auto first=h.receive();
            assert(first.seq==1);
            h.ack(1);
            usleep(15000);
            assert(live==1);
            h.ok(1);
            Host::waitLive(0);
        }
        {
            Host h;
            auto first=h.receive();
            assert(first.seq==1);
            h.ack(1);
            usleep(300000);
            assert(live==1);
            h.retry(1);
            auto second=h.receive();
            assert(second.seq==2 && second.capture==first.capture && second.sets[0]==2);
            assert(second.submit-first.capture>=stillQuietUS);
            Host::waitLive(0);
            h.ack(2);
            h.retry(1);
            h.retry(2);
            assert(!h.receive(100).seq);
        }
        {
            Host h;
            auto first=h.receive();
            assert(first.seq==1);
            h.ack(1);
            usleep(50000);
            assert(live==1);
            Host::waitLive(0);
            assert(nowUS()-first.capture>=stillLeaseUS);
            h.retry(1);
            assert(!h.receive(100).seq);
        }
        {
            Host h;
            auto first=h.receive();
            assert(first.seq==1);
            h.ack(1);
            usleep(20000);
            assert(live==1);
        }
        {
            unsetenv("UR_SINGLE_FRAME");
            setenv("UR_DROP_DECODE","last",1);
            Host h;
            auto first=h.receive();
            assert(first.seq==1);
            h.ack(1);
            h.ok(1);
            auto second=h.receive();
            assert(second.seq==2 && !second.sets[0]);
            h.ack(2);
            usleep(300000);
            assert(live==1);
            h.retry(1);
            h.retry(2);
            auto third=h.receive();
            assert(third.seq==3 && third.sets[0]==2 && third.capture==second.capture);
            h.ack(3);
            Host::waitLive(0);
        }
        // The second static source is emitted after 600 ms. Request its
        // refresh 422 ms after the first retry. It must arrive once when the
        // 500 ms cooldown expires, without a second request or new capture.
        for (int mode=0;mode<3;mode++) {
            Host h;
            auto first=h.receive();
            assert(first.seq==1);
            h.ack(1);
            usleep(480000);
            h.retry(1);
            auto second=h.receive();
            assert(second.seq==2 && second.capture==first.capture && second.sets[0]);
            h.ack(2);
            auto third=h.receive();
            assert(third.seq==3 && third.capture>first.capture && !third.sets[0]);
            h.ack(3);
            const auto time=nowUS();
            if (time<second.submit+422000) usleep(useconds_t(second.submit+422000-time));
            h.retry(3);
            if (mode==1) {
                // A later success cancels the pending recovery.
                h.ok(3);
                Host::waitLive(0);
                assert(!h.receive(150).seq);
            } else if (mode==2) {
                // Session teardown must release the source during cooldown.
                usleep(10000);
                [h.host stop];
                Host::waitLive(0);
            } else {
                const auto fourth=h.receive();
                assert(fourth.seq==4 && fourth.capture==third.capture && fourth.sets[0]);
                assert(fourth.submit>second.submit+490000);
                h.ack(4);
                Host::waitLive(0);
                h.retry(3);
                h.retry(4);
                assert(!h.receive(100).seq);
            }
        }
    }
    puts("Static host CPU checks passed: lifetime, legacy, first, last, cooldown and cancellation");
}
