// Pure CPU. Use no hardware codec, system display or live input.
#include "AdmissionTiming.hpp"
#include "EncoderWake.hpp"
#include <cassert>
#include <cstdio>
#include <thread>
#ifdef NDEBUG
#error "Keep timing assertions enabled"
#endif

namespace {
template<unsigned delay> void boundaries() {
    using Gate=ur::AdmissionTiming<delay,false>;
    using C=Gate::Completion;
    Gate gate;
    uint64_t at=0;
    constexpr uint64_t start=10000,ready=19000;
    assert(gate.begin(1,start-500,start,at) && !at);
    assert(!gate.begin(2,start,start+delay-1,at) && at==start+delay);
    assert(gate.begin(3,start+delay,start+delay,at) && !at);
    assert(!gate.begin(4,ready-5,ready-5,at) && !at); // no third slot
    assert(gate.complete(1,ready)==C::recorded);
    assert(!gate.begin(4,ready-5,ready,at) && at==ready+delay);
    assert(!gate.begin(5,ready+1,ready+delay-1,at) && at==ready+delay);
    assert(gate.complete(3,ready+delay-1)==C::wake);
    assert(gate.complete(3,ready+delay-1)==C::invalid);
    // A queue backlog can outlive any number of nominal source ticks.
    assert(gate.begin(5,ready+1,ready+30000,at) && !at);
    assert(!gate.begin(6,ready+30000,ready+30001,at) && at==ready+30000+delay);
    assert(gate.begin(6,ready+30000,at,at) && !at);
    assert(gate.complete(6,60000)==C::recorded); // out of order
    assert(!gate.begin(7,60000,60001,at) && at==60000+delay);
    assert(gate.complete(5,60002)==C::wake);
    assert(gate.begin(7,60000,60002,at) && !at); // idle before timer
    assert(gate.complete(7,60002)==C::recorded); // inline
}

template<unsigned delay> void selective() {
    using Gate=ur::AdmissionTiming<delay,true>;
    using C=Gate::Completion;
    constexpr uint64_t start=10000,mark=20000,limit=mark+delay;
    for (uint64_t arrival:{mark-8000,limit-7500,limit-7499,mark,mark+1}) {
        Gate gate;
        uint64_t at=0;
        assert(gate.begin(1,start,start,at));
        assert(gate.begin(2,start+8000,start+8000,at));
        assert(gate.complete(1,mark)==C::recorded);
        const bool immediate=arrival>limit-7500;
        assert(gate.begin(3,arrival,mark+1,at)==immediate);
        if (!immediate) {
            assert(at==limit);
            assert(gate.begin(4,mark+2,mark+2,at)); // fresh replacement wins
        }
        assert(!at && gate.complete(2,mark+3)==C::recorded);
        assert(gate.complete(immediate?3:4,mark+4)==C::recorded);
    }
}

void finalImage() {
    using Gate=ur::AdmissionTiming<4000,false>;
    using C=Gate::Completion;
    // Drive the same semaphore/wake sequence as Encoder. Never return a
    // real slot twice or count a deferred image towards PTS or ACK credit.
    Gate gate;
    ur::EncoderWake wake;
    unsigned slots=2,posts=0,issued=0;
    uint64_t index=1,at=0,last=0;
    auto release=[&] {
        assert(slots<2);
        ++slots;
        if (wake.released()) ++posts;
    };
    auto pump=[&](uint64_t now) {
        at=0;
        if (!wake.acquire([&] {if (!slots) return false; --slots; return true;})) return;
        if (!gate.begin(index,now,now,at)) {assert(at);release();return;}
        assert(last<index);
        last=index;
        ++issued;
    };
    pump(1000);
    ++index;
    pump(9000);
    ++index;
    pump(17000);
    assert(!slots && issued==2 && !posts && wake.waiting());
    assert(gate.complete(1,20000)==C::recorded);
    release();
    assert(posts==1 && wake.resume());
    pump(20025);
    assert(at==24000 && issued==2 && slots==1);
    ++index; // supersede with the very last image, then no more input
    pump(20500);
    assert(at==24000 && issued==2 && slots==1);
    pump(23999); // early delivery must rearm the absolute deadline
    assert(at==24000 && issued==2 && slots==1);
    pump(at);
    assert(!at && issued==3 && last==4 && !slots);
    assert(gate.complete(2,29000)==C::recorded);
    release();
    assert(gate.complete(4,38000)==C::recorded);
    release();
    assert(posts==1 && slots==2);
}

void completionRace() {
    using Gate=ur::AdmissionTiming<4000,false>;
    using C=Gate::Completion;
    Gate gate;
    uint64_t at=0;
    assert(gate.begin(1,1000,1000,at));
    std::thread done([&] {
        auto result=gate.complete(1,2000);
        assert(result==C::wake || result==C::recorded);
    });
    const bool submitted=gate.begin(2,2000,2000,at);
    done.join();
    if (!submitted) assert(at==5000 && gate.begin(2,2000,2001,at));
    assert(!at && gate.complete(2,3000)==C::recorded);
}
}

int main() {
    static_assert(ur::EncoderWake::supported(3840,2160,120,true,false));
    static_assert(!ur::EncoderWake::supported(3840,2160,120,true,true));
    static_assert(!ur::EncoderWake::supported(3840,2160,60,true,false));
    static_assert(!ur::EncoderWake::supported(3520,1980,120,true,false));
    static_assert(!ur::EncoderWake::supported(3840,2160,120,false,false));
    uint64_t at=0;
    ur::AdmissionTiming<0> original;
    assert(original.begin(1,1,1,at) && original.begin(2,1,1,at) && !at);
    boundaries<4000>(); boundaries<5000>(); boundaries<5500>(); boundaries<6500>(); boundaries<7000>();
    selective<4000>(); selective<5000>(); selective<5500>(); selective<6500>(); selective<7000>();
    finalImage();
    completionRace();
    std::puts("PASS timed second slot, selective replacement, static tail, capacity and completion races");
}
