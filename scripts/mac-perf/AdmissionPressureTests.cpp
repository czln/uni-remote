#include "AdmissionPressure.hpp"
#include <cassert>
#include <cstdio>
#ifdef NDEBUG
#error "Do not disable admission tests"
#endif

namespace {
struct Samples {
    ur::AdmissionPressure policy;
    uint64_t index=1, arrival=10000, now=10000;
    Samples() { policy.accepted(index,arrival,now,false); }
    void tick(bool replace,bool busy,uint64_t delay,uint64_t period=8333) {
        const auto stride=replace ? 2 : 1;
        index+=stride;
        arrival+=stride*period;
        now=arrival+delay;
        policy.accepted(index,arrival,now,busy);
    }
    void group(unsigned replaced=5,unsigned busy=47,unsigned slow=32,uint64_t period=8333) {
        for (unsigned i=0;i<48;++i)
            tick(i<replaced,i<busy,i<slow ? 2001 : 2000,period);
    }
    bool on() const {return policy.enabled();}
};

void thresholds() {
    // Require a full, rolling-free evaluation interval. A timer retry does
    // not advance the observations, even if the same image waits a long time.
    Samples s;
    for (unsigned i=0;i<47;++i) s.tick(i<4,i<36,i<24?2001:2000);
    assert(!s.on());
    for (int i=0;i<100;++i)
        assert(!s.policy.candidate(s.index+1,s.arrival+8333,s.now+8333));
    s.tick(false,false,0);
    assert(s.on());
    s.group(4,36,0);
    assert(s.on()); // a shorter wait after activation is expected
    s.group(3,48,48);
    assert(!s.on());
    s.group(4,35,35);
    assert(!s.on());
    s.group(5,48,23);
    assert(!s.on());
    s.group(4,36,24);
    assert(s.on());
    s.group(4,35,0);
    assert(!s.on());
    s.group(6,48,48,10000);
    assert(!s.on());
    s.group(6,48,48,6600);
    assert(!s.on());
    s.group(4,36,24,9000);
    assert(s.on());
    s.group(4,36,24,7400);
    assert(s.on());
    s.group(4,36,24,9001);
    assert(!s.on());
}

void discontinuity() {
    for (int i=0;i<9;++i) {
        Samples s;
        s.group();
        assert(s.on());
        if (i==0) s.policy.reset(); // network-credit limit
        if (i==1) s.policy.candidate(s.index+1,s.arrival+25000,s.now+25000);
        if (i==2) s.policy.candidate(s.index,s.arrival+8333,s.now+8333);
        if (i==3) s.policy.candidate(s.index+4,s.arrival+8333,s.now+8333);
        if (i==4) s.policy.candidate(s.index+1,s.arrival,s.now+8000);
        if (i==5) s.policy.candidate(s.index+1,s.arrival+7500,s.now-1);
        if (i==6) s.policy.candidate(s.index+1,s.arrival+20,s.arrival+20);
        if (i==7) s.policy.accepted(s.index+1,0,s.now+1,true);
        if (i==8) s.policy.accepted(0,s.arrival+8333,s.now+8333,true);
        assert(!s.on());
    }
}

void idleAndBursts() {
    Samples s;
    for (unsigned i=0;i<20;++i) {
        s.group(0,48,48); // a deep but fully productive pipeline
        assert(!s.on());
        s.group(1,48,48); // one late wake
        assert(!s.on());
        s.group(8,0,48); // no concurrent work
        assert(!s.on());
        s.group(1,40,38,16666);
        assert(!s.on());
    }
    s.group();
    // The final 60 Hz pair can start a new window, but two healthy
    // intervals are enough to make this check independent of phase.
    s.group();
    assert(s.on());
    s.group(0,0,0);
    s.group(0,0,0);
    assert(!s.on());
}
}
int main() {
    thresholds();
    discontinuity();
    idleAndBursts();
    std::puts("PASS capture overlap, admission pressure, credit and stall boundaries");
}
