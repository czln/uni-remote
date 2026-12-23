#include "AdaptiveRate.hpp"
#include <cassert>
#include <cstdint>
#include <cstdio>
#include <deque>
#include <initializer_list>
#include <limits>

using ur::AdaptiveRate;

struct Trace {
    int ceiling;
    int fps;
    AdaptiveRate rate;
    uint64_t now=0, lastChange=0;
    unsigned cuts=0, rises=0;
    Trace(int target,int hz):ceiling(target),fps(hz),rate(target,hz) {}

    void frame(uint64_t delay,uint32_t size=0,uint64_t step=0) {
        now+=step ? step : 1000000/fps;
        int before=rate.kbps();
        int next=rate.ack(now,delay,size ? size : uint32_t(before*125/fps));
        assert(rate.kbps()>=ceiling*2/5 && rate.kbps()<=ceiling);
        if (!next) { assert(rate.kbps()==before);return; }
        assert(next==rate.kbps() && next!=before);
        if (lastChange) assert(now-lastChange>=1000000);
        lastChange=now;
        if (next<before) {
            assert(next*100>=before*65);
            assert(next*100<=before*80 || next==ceiling*2/5);
            ++cuts;
        } else {
            assert(next-before<=ceiling/20);
            ++rises;
        }
    }

    void run(unsigned frames,uint64_t delay,uint32_t size=0,uint64_t step=0) {
        for (unsigned n=0;n<frames;++n) frame(delay,size,step);
    }
};

static void healthyStreams(int target,int fps) {
    Trace t(target,fps);
    for (int i=0;i<fps*60;++i) {
        // Busy LAN, a single slow ACK every half second, large keyframes.
        if (i%(fps*2)==0) t.frame(80000,2500000);
        else if (i%(fps/2)==0) t.frame(76000);
        else t.frame(4000+(i%16)*1000);
    }
    assert(t.cuts==0 && t.rises==0 && t.rate.kbps()==target);
    // One oversized keyframe can hold all outstanding ACKs across a
    // decision boundary. Test every phase offset of the burst.
    for (int offset=0;offset<fps;++offset) {
        Trace b(target,fps);
        b.run(offset,5000);
        b.frame(140000,4000000);
        b.run(fps==120?4:2,71000);
        b.run(fps,4000);
        assert(!b.cuts);
    }
}

static void sustainedPressure(int target,int fps) {
    Trace t(target,fps);
    t.run(fps,5500);
    t.run(fps/4,75000);
    assert(t.cuts==0);
    t.run(fps*3/4,70000);
    assert(t.cuts==1 && t.rate.kbps()==target*3/4);
    t.run(fps*12,80000);
    assert(t.rate.kbps()==target*2/5 && t.cuts==3 && t.rises==0);
    t.run(fps*2,5000);
    assert(t.rises==0);
    t.run(fps*30,5000);
    assert(t.rises>=12 && t.rate.kbps()==target);
}

static void sparseAndIdle() {
    Trace t(60000,120);
    t.run(300,230000,1000000,700000);
    t.run(600,500000,500000,200000);
    t.run(1200,80000,250);
    assert(!t.cuts);
    t.run(1200,92000);
    const int low=t.rate.kbps();
    t.run(300,5000); // Less than the first recovery interval.
    t.run(500,4000,600000,1000000); // Periodic static refreshes.
    t.run(1200,4000,500);
    assert(low==24000 && !t.rises);
    t.run(280,4000);
    assert(!t.rises);
    t.run(130,4000);
    assert(t.rises==1 && t.rate.kbps()==low+3000);
}

static void repeatedTailsAndFlapping() {
    Trace tails(40000,60);
    // Typical media stalls affect small recurring groups rather than
    // the median. No control-channel measurements enter the controller.
    for (int n=0;n<120;++n) tails.frame(n%9<2?70000:5200);
    assert(tails.cuts>0);
    Trace flapping(60000,120);
    for (int n=0;n<120*60;++n) flapping.frame(n%4==0?28000:18000);
    assert(!flapping.cuts && !flapping.rises);
    Trace limited(40000,60);
    limited.run(120,76000);
    const unsigned up=limited.rises;
    for (int n=0;n<20;++n) {
        limited.run(75,4300);
        limited.run(25,62000);
    }
    assert(limited.rises==up);
    Trace packed(60000,120);
    for (unsigned i=0;i<12;++i) {
        packed.frame(95000,80000,100000);
        packed.run(4,90000,80000,1); // Delayed transport releases ACKs in batches.
    }
    assert(packed.cuts>0);
}

// A deterministic bottleneck with the same send credits as the host.
// The path stays busy at 25 Mbps between two healthy 200 Mbps phases.
// Repeated blind probes into a saturated path would cause oscillation.
static void capacityStep(int fps) {
    struct Transit { uint64_t sent,returned;uint32_t bytes; };
    const unsigned bound=fps>60?5:3;
    std::deque<Transit> queue;
    uint64_t available=0;
    AdaptiveRate rate(60000,fps);
    int cuts=0, rises=0, completed=0;
    for (int i=0;i<fps*60;++i) {
        const uint64_t now=uint64_t(i)*1000000/fps;
        const int bandwidth=i>=fps*2 && i<fps*25 ? 25000:200000;
        while (!queue.empty() && queue.front().returned<=now) {
            auto item=queue.front();
            queue.pop_front();
            const int before=rate.kbps();
            const int update=rate.ack(item.returned,item.returned-item.sent,item.bytes);
            if (update && update<before) ++cuts;
            else if (update) ++rises;
            ++completed;
        }
        if (i==fps*2) assert(rate.kbps()==60000);
        if (i==fps*6) assert(rate.kbps()==24000);
        if (queue.size()>=bound) continue;
        const uint32_t size=uint32_t(rate.kbps()*125/fps);
        available=std::max(available,now)+size*8000ULL/bandwidth;
        queue.push_back({now,available+4500,size});
    }
    assert(cuts>=3 && cuts<=5);
    assert(rises>=12 && rate.kbps()==60000);
    assert(completed>=fps*57);
}

// Simulate a 65 ms service pause every 250 ms. Queued bytes must still
// cross the bottleneck after service resumes. Vary phase rather than
// depending on an alignment between the pause and decision windows.
static void periodicPauses(int fps,int bandwidth,uint64_t offset) {
    struct Frame {uint64_t sent,ack;uint32_t bytes;};
    const int target=fps==120?60000:40000;
    const unsigned limit=fps==120?5:3;
    std::deque<Frame> pending;
    AdaptiveRate r(target,fps);
    uint64_t freeAt=0,firstCut=0;
    for (int i=0;i<fps*20;++i) {
        const auto now=uint64_t(i)*1000000/fps;
        while (!pending.empty() && pending.front().ack<=now) {
            const auto f=pending.front();
            pending.pop_front();
            if (r.ack(f.ack,f.ack-f.sent,f.bytes) && !firstCut) firstCut=f.ack;
        }
        if (pending.size()>=limit) continue;
        const auto bytes=uint32_t(r.kbps()*125/fps);
        const uint64_t transmission=bytes*8000ULL/bandwidth;
        freeAt=std::max(freeAt,now);
        const auto phase=(freeAt+offset)%250000;
        if (phase<65000) freeAt+=65000-phase;
        else if (transmission>250000-phase) freeAt+=65000;
        freeAt+=transmission;
        pending.push_back({now,freeAt+4500,bytes});
    }
    if (bandwidth==100000) assert(!firstCut && r.kbps()==target);
    else assert(firstCut && firstCut<1000000 && r.kbps()==target*2/5);
}

static void lowUseAndRecovery(int fps) {
    const int target=fps==120?60000:40000;
    Trace t(target,fps);
    // Scattered slow tails above the previous 1/8 busy threshold, but
    // below 1/2 of the cap. A reduced target has little leverage here.
    for (int n=0;n<fps*6;++n) t.frame(n%5==0?82000:4500,uint32_t(target*125/fps/5));
    assert(!t.cuts);
    // When most ACKs are slow, continue to react even at low utilization.
    t.run(fps*6,80000,5000);
    assert(t.cuts==3 && t.rate.kbps()==target*2/5);
    // Fresh sustained 2.4 Mbps (below 1/8 of the original target) must
    // eventually recover the available cap. Sparse refreshes cannot.
    t.run(50,4500,5000,500000);
    assert(!t.rises);
    t.run(fps*24,4500,uint32_t(300000/fps));
    assert(t.rate.kbps()==target);
}

static void loadBoundaryAndClock(int fps) {
    // Neither the recovery path nor tail-only cuts should hinge on crossing
    // the old 1/8 gate by one byte per frame.
    constexpr int target=48000;
    for (int delta:{-1,0,1}) {
        Trace t(target,fps);
        const auto size=uint32_t(target*125/fps/8+delta);
        for (int i=0;i<fps*4;++i) t.frame(i%5 ? 4900:71000,size);
        assert(!t.cuts);
        t.run(fps*6,75000);
        assert(t.cuts==3);
        const auto probe=uint32_t(t.rate.kbps()*125/fps/8+delta);
        t.run(fps*23,5000,probe);
        assert(t.rate.kbps()==target);
    }
    // Roll the clock back while pressure has accumulated. Do not combine
    // samples from opposite sides of the discontinuity or underflow a timer.
    AdaptiveRate rate(target,fps);
    for (int i=0;i<fps/2;++i)
        assert(!rate.ack(10000000+uint64_t(i)*1000000/fps,76000,50000));
    for (int i=0;i<fps/2;++i)
        assert(!rate.ack(uint64_t(i)*1000000/fps,76000,50000));
    for (int i=fps/2;i<2*fps;++i)
        assert(!rate.ack(uint64_t(i)*1000000/fps,4000,50000));
    assert(rate.kbps()==target);
}

static void unchangedACKs(int fps) {
    AdaptiveRate r(60000,fps);
    for (int i=1;i<=fps*10;++i) {
        const auto stamp=uint64_t(i)*1000000/fps;
        // Replaying a single ACK at the same timestamp cannot turn an
        // isolated spike into persistent queue pressure.
        const bool spike=i%20==1;
        for (int repeat=0;repeat<(spike?40:1);++repeat)
            assert(!r.ack(stamp,spike?70000:5300,40000));
    }
    assert(r.kbps()==60000);
}

static void invalidAndReset() {
    AdaptiveRate r;
    assert(r.kbps()==0 && !r.ack(1,1000,5));
    for (const int invalid:{-1,0,499,200001,std::numeric_limits<int>::max()}) {
        r.reset(invalid,60);
        assert(!r.kbps() && !r.ack(2,54000,9000));
    }
    r.reset(60000,0);
    assert(!r.kbps());
    r.reset(40000,60);
    uint64_t now=0;
    for (int n=0;n<150;++n) {
        assert(!r.ack(now+=16667,0,1));
        assert(!r.ack(now+=16667,65000,0));
    }
    assert(!r.ack(std::numeric_limits<uint64_t>::max(),80000,12345));
    for (int n=0;n<20;++n) assert(!r.ack(1000+n*16667,82000,80000));
    for (int n=0;n<20;++n) assert(!r.ack(1+n*16667,82000,80000));
    for (int n=0;n<10000;++n) assert(!r.ack(400000,82000,80000));
    for (int n=0;n<240;++n) r.ack(600000+n*16667,60000,40000);
    assert(r.kbps()<40000);
    r.reset(100000,120);
    assert(r.kbps()==100000);
}

int main() {
    for (const int fps:{30,60,120}) {
        for (const int target:{40000,60000,100000}) {
            healthyStreams(target,fps);
            sustainedPressure(target,fps);
        }
    }
    sparseAndIdle();
    repeatedTailsAndFlapping();
    for (int fps:{60,120}) {
        capacityStep(fps);
        lowUseAndRecovery(fps);
        unchangedACKs(fps);
        loadBoundaryAndClock(fps);
        for (int bandwidth:{25000,100000})
            for (int phase=0;phase<250000;phase+=10000)
                periodicPauses(fps,bandwidth,phase);
    }
    invalidAndReset();
    std::puts("Adaptive rate checks passed");
}
