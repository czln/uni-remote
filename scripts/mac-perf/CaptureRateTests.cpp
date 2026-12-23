#include "CaptureRate.hpp"
#include <cassert>
#include <cstdio>
#include <initializer_list>

using ur::CapturePacer;
int main() {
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
