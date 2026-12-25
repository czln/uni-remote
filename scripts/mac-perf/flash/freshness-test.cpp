// CPU only. Does not link CoreGraphics, VideoToolbox or the desktop app.
#include "../../../native/mac/flash/Freshness.hpp"
#include <cassert>
#include <cstdint>
#include <initializer_list>
#include <type_traits>

using ur::flash::Freshness;
static_assert(std::is_trivially_copyable_v<Freshness>);
static_assert(noexcept(Freshness::tailDelayUS(60,1,1)));

static void tailDeadline() {
    constexpr uint64_t t=1000000;
    for (unsigned fps : {0u,30u,59u,119u,121u,UINT32_MAX})
        assert(!Freshness::tailDelayUS(fps,t,t));
    for (unsigned fps : {60u,120u}) {
        const uint64_t limit=fps==60 ? 33334 : 16668;
        const uint64_t cap=fps==60 ? 3 : 5;
        const uint64_t inFlight=fps==60 ? 2 : 3;
        assert(!Freshness::tailDelayUS(fps,0,0));
        assert(!Freshness::tailDelayUS(fps,t,0));
        assert(!Freshness::tailDelayUS(fps,t-1,t));
        assert(Freshness::tailDelayUS(fps,t,t)==limit);
        assert(Freshness::tailDelayUS(fps,t+limit-1,t)==1);
        assert(!Freshness::tailDelayUS(fps,t+limit,t));
        assert(!Freshness::tailDelayUS(fps,t+limit+1,t));
        assert(!Freshness::tailDelayUS(fps,UINT64_MAX,t));
        assert(!Freshness::tailDelayUS(fps,UINT64_MAX-1,UINT64_MAX-1));
        assert(Freshness::tailDelayUS(fps,UINT64_MAX-1,UINT64_MAX-limit)==1);
        Freshness f;
        f.ack(t-2000,40000);
        f.ack(t-1,40000);
        assert(!f.allow(fps,t,1,t,inFlight,0,0));
        assert(!f.allow(fps,t+limit-1,1,t,inFlight,0,0));
        // A newer capture makes the first trailing wake too early.
        const auto next=t+limit-1;
        assert(!f.allow(fps,t+limit,2,next,inFlight,0,0));
        assert(Freshness::tailDelayUS(fps,t+limit,next)==limit-1);
        assert(f.allow(fps,next+limit,2,next,inFlight,0,0));
        assert(!f.allow(fps,next+limit,2,next,cap,0,0));
        // Invalid stamps cannot strand a candidate behind an unarmed gate.
        assert(f.allow(fps,next+limit,3,0,inFlight,0,0));
        assert(f.allow(fps,next+limit,4,next+limit+1,inFlight,0,0));
    }
}

static void baselineAndTail() {
    for (unsigned fps : {30u,60u,120u}) {
        const uint64_t cap=fps>60 ? 5 : 3;
        Freshness f;
        assert(f.allow(fps,100000,1,100000,0,0,0));
        assert(!f.allow(fps,101000,2,101000,cap,0,0));
        assert(!f.allow(fps,501000,2,101000,cap,0,0));
        assert(f.allow(fps,502000,2,101000,cap,1,0));
        f.accepted();
        if (fps==30) {assert(f.stats().blocked==0);continue;}
        assert(f.stats().blocked==1 && f.stats().tailAllowed==1);
        assert(f.stats().replaced==0 && f.stats().extraBlocked==0);
        f.reset();
        assert(!f.stats().blocked && !f.stats().pressureEntries);
    }
}

// One source arrives every 8.33 ms. One remaining VT slot and two completed
// frames on the wire. A delayed candidate can be replaced, never a HEVC AU.
static void stallAndRecover() {
    Freshness f;
    for (unsigned i=0;i<4;++i) {
        const auto now=100000ull+i*8333;
        assert(f.allow(120,now,i+1,now,i<2 ? 0 : i-1,i==3 ? 1 : 0,0));
        f.accepted();
    }
    // The first observation of a second frame is not yet a stall. If the
    // encoder doesn't take this candidate it is checked again, never queued.
    assert(f.allow(120,133332,5,133332,3,1,0));
    assert(f.allow(120,139581,5,133332,3,1,0));
    assert(!f.allow(120,139582,5,133332,3,1,0));
    assert(!f.allow(120,139600,5,133332,3,1,0));
    assert(!f.allow(120,141665,6,141665,4,1,0));
    const auto s=f.stats();
    assert(s.blocked==2 && s.replaced==1 && s.staleReplaced==1);
    assert(s.extraBlocked==2 && s.vtBlocked==1 && s.pressureEntries==1);
    // Cumulative ACKs and VT completions can arrive in a single burst.
    assert(f.allow(120,142000,6,141665,4,4,0));
    f.accepted();
    assert(f.stats().tailAllowed==1 && f.stats().replaced==1);
}

static void newlyPairedFlight() {
    Freshness f;
    f.ack(99000,9700);
    assert(f.allow(120,100000,1,100000,19,18,0));
    f.accepted();
    assert(f.allow(120,103000,2,103000,19,18,0));
    f.accepted();
    assert(f.allow(120,108334,3,108334,20,18,0));
    f.accepted();
    // An ACK restores credit. Later, two late replies immediately impose
    // the tighter cap even when the latest flight has just become a pair.
    f.ack(110000,10700);
    assert(f.allow(120,110000,4,110000,21,19,0));
    f.accepted();
    assert(f.allow(120,114000,5,114000,22,19,0));
    f.accepted();
    f.ack(150000,42000);
    f.ack(151000,41000);
    assert(!f.allow(120,151000,6,151000,23,21,0));
}

static void ackPressure() {
    Freshness f;
    // One delayed ACK is insufficient to throttle an otherwise good path.
    f.ack(100000,40000);
    assert(f.allow(60,101000,1,101000,9,8,0));
    f.accepted();
    f.ack(100000,70000); // duplicate / invalid / stale samples ignored
    f.ack(100001,8000001);
    f.ack(99000,40000);
    f.ack(100001,0);
    assert(f.allow(60,102000,2,102000,9,8,0));
    f.ack(103000,40000);
    assert(!f.allow(60,104000,2,102000,9,8,0));
    assert(f.stats().extraBlocked==1 && f.stats().vtBlocked==1);
    // An ACK does not imply the descriptor is lost: the old source remains
    // eligible after it ages out, even if the link still reports activity.
    assert(f.allow(60,135334,2,102000,9,8,0));
    f.accepted();
    assert(f.stats().tailAllowed==1);
    assert(f.allow(60,160000,3,160000,9,8,0)); // old ACK samples expired
    f.ack(300000,42000);
    assert(f.allow(60,301000,3,301000,9,8,0)); // gap reset
}

static void callbackRaces() {
    Freshness f;
    assert(f.allow(60,100000,1,100000,0,0,0));
    // Completion can happen synchronously before accepted() is recorded.
    assert(f.allow(60,100001,1,100000,1,0,0));
    f.accepted();
    assert(f.allow(60,100002,2,100002,2,0,0));
    f.accepted();
    // The same can happen with a discarded VT input: no stale debt.
    assert(f.allow(60,100003,3,100003,2,0,1));
    f.accepted();
    assert(f.allow(60,100004,4,100004,2,0,1));
    // If rebased on any of the early completions this last call would have
    // been blocked by a phantom slot. There is now one real slot in flight.
    f.accepted();
    assert(!f.allow(60,100005,5,100005,2,0,1));
    assert(f.allow(60,100006,5,100005,3,3,1));
    f.accepted();
    assert(f.stats().extraBlocked==1 && f.stats().tailAllowed==1);
    // Impossible read order or stale counters must not unsigned-wrap.
    assert(f.allow(120,100007,6,100007,3,4,1));
    assert(f.allow(120,100008,6,100007,8,8,2));
    // Even if a caller miscounts submissions VT alone cannot block a tail.
    for (int i=0;i<15;++i) f.accepted();
    assert(f.allow(120,150000,8,150000,8,8,2));
}

static void boundedAndIsolated() {
    // A credit-only policy should never add pressure in the absence of
    // delayed ACKs, VT overlap, or a non-draining flight. It should never
    // weaken base credit limits, on any callback ordering or source age.
    for (unsigned fps : {60u,120u}) {
        const uint64_t cap=fps>60 ? 5 : 3;
        for (uint64_t wire=0;wire<=cap+2;++wire) {
            for (unsigned pending=0;pending<=2;++pending) {
                Freshness f;
                const uint64_t t=100000;
                assert(f.allow(fps,t,1,t,20,20,4)); // enable midstream
                for (uint64_t i=0;i<wire+pending;++i) f.accepted();
                const bool first=f.allow(fps,t+1,2,t+1,20+wire,20,4);
                if (!pending && wire<cap) assert(first);
                if (wire>=cap) assert(!first);
                const bool second=f.allow(fps,t+17000,3,t+17000,20+wire,20,4);
                if (wire>=cap) assert(!second);
                if (!wire) assert(second);
                assert(f.allow(fps,t+200000,3,t+17000,20+wire,20,4)==(wire<cap));
                assert(f.allow(fps,t+200001,3,t+17000,20+wire,20+wire,4));
            }
        }
    }
}

int main() {
    tailDeadline();
    baselineAndTail();
    stallAndRecover();
    newlyPairedFlight();
    ackPressure();
    callbackRaces();
    boundedAndIsolated();
}
