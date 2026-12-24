#include "CaptureRate.hpp"
#include <cassert>
#include <cstdio>
#include <initializer_list>
#include <random>
#include <vector>

using ur::CapturePacer;

// Model the host's latest-image slot and one outstanding dispatch_after.
// All times are simulated. ACKs can run the pump between display callbacks.
struct Pump {
    struct Admission { uint64_t at,wait; };
    std::vector<Admission> *trace=nullptr;
    static constexpr uint64_t start=1000000;
    CapturePacer clock;
    uint64_t pending=0,wake=0,shown=0,age=0,peak=0;
    unsigned frames=0,lag=0;
    bool blocked=false;
    explicit Pump(double source=120,bool legacy=false) {
        if (legacy) clock.enable(60);
        else assert(clock.configure(60,source,false));
        capture(start);
    }
    void pump(uint64_t now) {
        if (!pending) return;
        const auto delay=clock.delayUS(now);
        if (delay) {
            if (!wake) wake=now+delay+lag;
            return;
        }
        if (blocked) return;
        if (trace) trace->push_back({now,now-pending});
        age+=now-pending;
        peak=std::max(peak,now-pending);
        shown=pending;
        pending=0;
        clock.accepted(now);
        ++frames;
        // At most half a tick of phase tolerance, even after an idle gap.
        assert(uint64_t(frames-1)*1000000<=(now-start)*60+500000);
    }
    void advance(uint64_t now) {
        while (wake && wake<=now) {
            const auto at=wake;
            wake=0;
            pump(at);
        }
    }
    void capture(uint64_t now) {
        advance(now);
        pending=now;
        clock.observed(now);
        pump(now);
    }
    void ack(uint64_t now) { advance(now);pump(now); }
    void finish(uint64_t last) {
        advance(last+16667+lag);
        assert(!pending && shown==last);
    }
};

static uint64_t percentile(std::vector<uint64_t>& values,unsigned pct) {
    assert(!values.empty());
    auto result=values.begin()+(values.size()*pct+99)/100-1;
    std::nth_element(values.begin(),result,values.end());
    return *result;
}

// A 120 Hz display need not deliver all 120 callbacks. Compare admissions
// after one second of warmup, excluding the final static wake. Report the
// median of per-second P95s, not a single pooled percentile.
struct WindowStats {
    uint64_t count=0,wait=0;
    std::vector<uint64_t> queue95,interval95;
    void add(const std::vector<Pump::Admission>& events) {
        auto p=events.begin();
        for (unsigned second=1;second<=8;++second) {
            const auto start=Pump::start+second*1000000ULL;
            while (p!=events.end() && p->at<start) ++p;
            std::vector<uint64_t> ages,gaps;
            while (p!=events.end() && p->at<start+1000000) {
                ages.push_back(p->wait);
                gaps.push_back(p->at-(p-1)->at);
                wait+=p->wait;
                ++p;
            }
            assert(ages.size()<=62);
            count+=ages.size();
            queue95.push_back(percentile(ages,95));
            interval95.push_back(percentile(gaps,95));
        }
    }
    double fps() const { return double(count)/queue95.size(); }
};

static void checkMissingCallbacks() {
    for (unsigned loss:{6u,7u,13u,15u}) {
        WindowStats current,legacy;
        for (unsigned spread:{500u,1000u,1500u}) for (unsigned phase=0;phase<16;++phase) {
            Pump modern,old(120,true);
            std::vector<Pump::Admission> a,b;
            modern.trace=&a;
            old.trace=&b;
            modern.lag=old.lag=250;
            std::mt19937 rng(spread+phase*101);
            uint64_t t=0;
            for (unsigned i=0;i<10*120;++i) {
                const unsigned slot=(i+phase)%loss;
                // Drop 1 in 6, 1 in 7, alternating 6/7, or random 15%.
                const bool drop=loss==15 ? rng()%100<15 : slot==0 || (loss==13 && slot==6);
                const int jitter=int(rng()%(spread*2+1))-int(spread);
                if (drop) continue;
                t=Pump::start+250+phase*500+i*1000000ULL/120+jitter;
                if (t<=Pump::start) continue;
                for (auto p:{&modern,&old}) {
                    p->capture(t);
                    p->ack(t+4700);
                }
            }
            modern.finish(t);
            current.add(a);
            legacy.add(b);
        }
        const auto queue=percentile(current.queue95,50),gap=percentile(current.interval95,50);
        printf("Missing %u, %.3f FPS (prior %.3f), mean %.3f ms, median of 1s P95 queue %.3f ms, gap %.3f ms\n",
               loss,current.fps(),legacy.fps(),current.wait/(1000.*current.count),queue/1000.,gap/1000.);
        assert(current.fps()>=(loss==15?59.4:59.8));
        assert(current.fps()+0.05>=legacy.fps());
        assert(queue<=11000 && gap<=18500);
    }
}

static void checkDoubleSource() {
    CapturePacer mode;
    for (double hz:{119.88,120./1.001,120.,120.48}) {
        assert(mode.configure(60,hz,false));
        mode.observed(Pump::start);
        mode.accepted(Pump::start);
        mode.observed(Pump::start+8333);
        assert(mode.delayUS(Pump::start+8333));
        // A timer or feedback pulse must not promote the half-tick update.
        assert(mode.delayUS(Pump::start+13900));
        assert(!mode.configure(60,hz,true));
        assert(!mode.delayUS(Pump::start+13900));
        assert(!mode.configure(30,hz,false));
    }
    for (double hz:{59.94,60.,119.88,120.}) {
        int target=hz<100?60:120;
        assert(mode.configure(target,hz,false));
        assert(!mode.configure(target,hz,true));
    }
    for (double hz:{0.,-1.,30.,59.,61.,90.,118.,121.,144.,double(NAN),double(INFINITY)})
        assert(!mode.configure(60,hz,false));

    // Every possible integral start phase of a nominal 120 Hz source.
    // A fraction of a period after the initial snapshot is typical.
    uint64_t oldAge=0,oldCount=0;
    for (unsigned phase=1;phase<=8334;++phase) {
        Pump current,previous(120,true);
        uint64_t t=0;
        for (unsigned i=0;i<120;++i) {
            t=Pump::start+phase+i*1000000ULL/120;
            current.capture(t);
            previous.capture(t);
            current.ack(t+4100);
            previous.ack(t+4100);
        }
        assert(current.frames>=60 && current.frames<=61);
        assert(!current.age);
        oldAge+=previous.age;
        oldCount+=previous.frames;
        current.finish(t);
    }
    assert(oldAge>oldCount*1000);
    printf("120 to 60, 8334 phases, callback wait %.3f -> 0 ms before tail\n",oldAge/(1000.*oldCount));

    for (double hz:{119.88,120.,120.48}) {
        Pump current(hz),previous(hz,true);
        current.lag=previous.lag=250;
        uint64_t t=0;
        for (unsigned i=0;i<3600;++i) {
            const int jitter=int(i*7919%1601)-800;
            t=Pump::start+3000+uint64_t(i*1000000./hz)+jitter;
            if (i%97==13) continue;
            for (auto p:{&current,&previous}) {
                p->capture(t);
                p->ack(t+4700);
            }
        }
        current.finish(t);
        previous.advance(t+20000);
        assert(current.frames>=1780 && current.age*2<previous.age);
        assert(current.peak<=16667+current.lag);
        printf("%.2f Hz jitter, mean wait %.3f -> %.3f ms, %u admissions\n",hz,
               previous.age/(1000.*previous.frames),current.age/(1000.*current.frames),current.frames);
    }
    for (unsigned multiple:{3u,4u,10u}) {
        Pump burst;
        for (unsigned i=1;i<=600*multiple;++i)
            burst.capture(Pump::start+i*1000000ULL/(60*multiple));
        assert(burst.frames==601);
        burst.finish(Pump::start+10000000);
        assert(burst.frames==602 && burst.peak<=16667); // Trailing static update.
    }
    Pump idle;
    for (unsigned i=1;i<=30;++i) idle.capture(Pump::start+i*250000ULL);
    assert(idle.frames==31 && !idle.age);
    idle.blocked=true;
    const auto resume=Pump::start+8000000;
    for (unsigned i=1;i<=30;++i) idle.capture(resume-250000+i*1000000ULL/120);
    assert(idle.frames==31);
    idle.blocked=false;
    idle.ack(resume+1);
    assert(idle.frames==32 && idle.shown==resume);
    idle.capture(resume+2);
    assert(idle.frames==32);
    idle.finish(resume+2);
    assert(idle.frames==33);
}

int main() {
    checkDoubleSource();
    checkMissingCallbacks();
    for (unsigned hz:{60u,120u}) {
        CapturePacer clock;
        clock.enable(hz,true);
        // An occasional late callback followed by an early one must not
        // impose an extra fixed latency on all following frames.
        for (unsigned i=0;i<hz*60;++i) {
            const uint64_t tick=1000000ULL+(i*1000000ULL+(i%11==3?720000:0))/hz;
            clock.observed(tick);
            assert(!clock.delayUS(tick));
            clock.accepted(tick);
        }
        // A transient double snapshot must not cause a permanent delay
        // while the raw callback cadence is exactly nominal.
        clock.enable(hz,true);
        for (unsigned i=0;i<3;++i) {
            clock.observed(1000000+i);
            clock.accepted(1000000+i+clock.delayUS(1000000+i));
        }
        bool delayed=false;
        for (unsigned i=1;i<=hz*3;i++) {
            const auto tick=1000002ULL+i*1000000ULL/hz;
            clock.observed(tick);
            auto delay=clock.delayUS(tick);
            if (i<hz/3 && delay) delayed=true;
            if (i>=hz) assert(!delay);
            clock.accepted(tick+delay);
        }
        assert(delayed);
        for (unsigned multiple:{2u,3u,4u,10u}) {
            clock.enable(hz,true);
            unsigned admitted=0;
            const auto frequency=hz*multiple;
            for (unsigned i=0;i<frequency*60;++i) {
                const uint64_t t=5000000ULL+i*1000000ULL/frequency;
                clock.observed(t);
                const auto delay=clock.delayUS(t);
                if (!delay) {
                    clock.accepted(t);
                    ++admitted;
                } else {
                    assert(delay<=1000000/hz+1 && !clock.delayUS(t+delay));
                }
                assert(admitted<=i/multiple+3);
            }
            assert(admitted>=hz*60 && admitted<=hz*60+2);
            assert(!clock.delayUS(90000000));
            clock.accepted(90000000);
            // The first snapshot is generated independently from the first
            // display update. A third immediate frame waits at most 1/8 tick.
            assert(!clock.delayUS(90000001));
            clock.accepted(90000001);
            const auto last=clock.delayUS(90000002);
            assert(last>0 && last<=125000/hz+1);
            assert(!clock.delayUS(90000002+last));
            clock.enable(hz);
            clock.accepted(1000000);
            assert(clock.delayUS(1000000+500000/hz)>0);
        }
    }
    puts("Matched-rate jitter, oversampling bounds and final-frame delivery passed");
}
