// Real Host.mm, its serial queues, release-counted CPU images and a local
// socketpair. No VideoToolbox, display, network or event injection.
#include "Endpoints.hpp"
#include "Pattern.hpp"
#include <poll.h>
#include <thread>
#ifndef UR_ENCODER_WAKE_ACTIVE
#error "This test requires the completion-driven encoder"
#endif

namespace {
enum class Case { retry, timer, replace, cancelled, credit };
Case scenario;
std::thread completion;
std::atomic<unsigned> attempts,blockedRequests,accepted,firstIndex;
std::atomic<bool> allowRelease,draining,destroyed;
void until(auto predicate) {
    for (int i=0;i<2000 && !predicate();++i) usleep(1000);
    assert(predicate());
}
}

namespace ur {
Encoder::Encoder(StreamFormat f,OnFrame frame,OnDrop drop)
    :format(f),callback(std::move(frame)),onDrop(std::move(drop)) {}
Encoder::~Encoder() {
    draining=true;
    completion.join();
    destroyed=true;
}
bool Encoder::open() {
    assert(notify && !completion.joinable());
    // Both hardware slots are busy when the first capture arrives.
    for (int i=0;i<2;++i) assert(!dispatch_semaphore_wait(capacity,DISPATCH_TIME_NOW));
    completion=std::thread([this] {
        @autoreleasepool {
            until([] {return allowRelease || draining;});
            releaseCapacity();
            releaseCapacity();
        }
    });
    return true;
}
bool Encoder::setRate(int) { return true; }
bool Encoder::encode(CVPixelBufferRef image,uint64_t index,uint64_t display,uint64_t capture,uint64_t deadline) {
    assert(image && index>lastInput && deadline);
    const auto attempt=++attempts;
    // After the only capacity wake, simulate a transient rejection unrelated
    // to pressure. The unchanged timer must retry without a new capture.
    if (scenario==Case::timer && attempt==2) return false;
    if (!wake.acquire([this] {return dispatch_semaphore_wait(capacity,DISPATCH_TIME_NOW)==0;})) {
        ++blockedRequests;
        return false;
    }
    lastInput=index;
    const auto ordinal=++accepted;
    if (ordinal==1) firstIndex=unsigned(index);
    // The drop notification and a subsequent successful output are both
    // synchronous. The host must still accept the slot before retrying it.
    if (ordinal==1 && scenario==Case::retry) {
        requireSync=true;
        onDrop(index);
    } else {
        auto t=nowUS();
        Frame frame{index,display,capture,t,t,{},{}};
        if (requireSync.exchange(false)) frame.sets[0]=frame.sets[1]=frame.sets[2]=2;
        frame.bytes.assign(16,0);
        callback(std::move(frame));
    }
    releaseCapacity();
    return true;
}
}

namespace {
void run(Case test) {
    using namespace ur;
    scenario=test;
    attempts=blockedRequests=accepted=firstIndex=0;
    allowRelease=draining=destroyed=false;
    unsetenv("UR_SINGLE_FRAME");
    unsetenv("UR_DROP_DECODE");
    if (test==Case::replace) setenv("UR_DROP_DECODE","last",1); // two captures, 600 ms apart
    else if (test!=Case::credit) setenv("UR_SINGLE_FRAME","1",1);
    Link link=std::make_shared<Channel>(StreamFormat{3840,2160,120,100000,true});
    const int peer=link->openPair();
    assert(peer>=0);
    timeval timeout{2,0};
    assert(!setsockopt(peer,SOL_SOCKET,SO_RCVTIMEO,&timeout,sizeof timeout));
    URHost *host=[[URHost alloc] initWithLink:link display:1 authentication:false];
    [host start];
    const unsigned expected=test==Case::replace ? 2 : 1;
    until([&] {return blockedRequests>=expected;});
    usleep(30000);
    if (test!=Case::credit) assert(attempts==expected); // no polling timer
    assert(!accepted && (test==Case::credit || live==1));
    auto receive=[&](uint64_t seq) {
        Packet p{};
        assert(recv(peer,&p,sizeof p,MSG_WAITALL)==sizeof p);
        assert(p.kind==video && p.size==16 && p.validFrame(seq,true));
        uint8_t data[16];
        assert(recv(peer,data,16,MSG_WAITALL)==16);
    };
    if (test!=Case::cancelled) {
        allowRelease=true;
        receive(1);
        if (test==Case::credit) {
            for (unsigned i=2;i<=5;++i) receive(i);
            pollfd item{peer,POLLIN,0};
            assert(!poll(&item,1,75) && accepted==5);
            Packet ack{.kind=ur::ack,.seq=5};
            assert(write(peer,&ack,sizeof ack)==sizeof ack);
            receive(6);
        } else {
            assert(firstIndex==expected && accepted==(test==Case::retry ? 2u : 1u));
            if (test==Case::timer) assert(attempts==3);
        }
    }
    // In the cancel case the only wake is posted while finish() drains the
    // mock encoder. Its queued block must not dereference the old encoder.
    [host stop];
    close(peer);
    host=nil;
    until([] {return destroyed && live==0;});
    if (test==Case::cancelled) assert(!accepted);
}
}
int main() {
    @autoreleasepool {
        run(Case::retry);
        run(Case::timer);
        run(Case::replace);
        run(Case::credit);
        for (int i=0;i<10;++i) run(Case::cancelled);
    }
    std::puts("PASS host wake, synchronous drops, timer retry, newest source, ACK limit and shutdown");
}
