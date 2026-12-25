// Pure CPU. Force release to cross each boundary of the two-probe handshake.
#include "EncoderWake.hpp"
#include <cassert>
#include <chrono>
#include <cstdio>
#include <thread>

namespace {
void boundaries() {
    for (int release=0;release<=3;++release) {
        ur::EncoderWake gate;
        int slots=0,posts=0,attempts=0;
        auto give=[&] { ++slots; if (gate.released()) ++posts; };
        auto take=[&] {
            if (++attempts==1 && !release) give();
            if (attempts==2 && release==2) give();
            if (slots) { --slots; return true; }
            if (attempts==1 && release==1) give();
            return false;
        };
        assert(gate.acquire(take)==(release<3));
        assert(attempts==(release==0 ? 1 : 2));
        assert(gate.waiting()==(release>=2));
        if (release==3) give();
        give();
        if (!gate.waiting()) { assert(!posts); continue; }
        for (unsigned i=0;i<1000;++i)
            assert(!gate.acquire([] {assert(false); return true;}));
        assert(posts==1 && gate.resume() && !gate.resume());
        assert(!gate.waiting() && gate.acquire(take));
    }
}

void stress() {
    // One serial producer. Two completions can race to publish, but never
    // post more than one wake before the producer handles it.
    constexpr unsigned rounds=100000;
    ur::EncoderWake gate;
    std::atomic<unsigned> issued{0},claimed{0},slots{2};
    std::atomic<bool> posted{false};
    auto until=std::chrono::steady_clock::now()+std::chrono::seconds(30);
    auto wait=[&] {
        assert(std::chrono::steady_clock::now()<until);
        std::this_thread::yield();
    };
    auto complete=[&] {
        for (;;) {
            const auto i=claimed.fetch_add(1);
            if (i>=rounds) return;
            while (i>=issued) wait();
            assert(slots.fetch_add(1)<2);
            if (gate.released()) assert(!posted.exchange(true));
        }
    };
    std::thread one(complete),two(complete);
    while (issued<rounds) {
        if (posted.exchange(false)) assert(gate.resume());
        auto take=[&] {
            if (!slots) return false;
            assert(slots.fetch_sub(1)>0);
            return true;
        };
        if (gate.acquire(take)) ++issued;
        else wait();
    }
    one.join(); two.join();
    if (posted.exchange(false)) assert(gate.resume());
    assert(!gate.waiting() && slots==2);
}

void stressSingleSlot() {
    // 1-slot encoder: at most one frame in flight at any moment. Every
    // completion wakes the producer immediately with zero overlap.
    constexpr unsigned rounds=100000;
    ur::EncoderWake gate;
    std::atomic<unsigned> issued{0},claimed{0},slots{1};
    std::atomic<bool> posted{false};
    auto until=std::chrono::steady_clock::now()+std::chrono::seconds(30);
    auto wait=[&] {
        assert(std::chrono::steady_clock::now()<until);
        std::this_thread::yield();
    };
    std::thread worker([&] {
        for (;;) {
            const auto i=claimed.fetch_add(1);
            if (i>=rounds) return;
            while (i>=issued) wait();
            assert(slots.fetch_add(1)==0);
            if (gate.released()) assert(!posted.exchange(true));
        }
    });
    while (issued<rounds) {
        if (posted.exchange(false)) assert(gate.resume());
        auto take=[&] {
            if (!slots) return false;
            assert(slots.fetch_sub(1)==1);
            return true;
        };
        if (gate.acquire(take)) ++issued;
        else wait();
    }
    worker.join();
    if (posted.exchange(false)) assert(gate.resume());
    assert(!gate.waiting() && slots==1);
}
}

int main() {
    static_assert(ur::EncoderWake::supported(3840,2160,120,true,false));
    static_assert(!ur::EncoderWake::supported(3840,2160,120,true,true));
    static_assert(!ur::EncoderWake::supported(3840,2160,60,true,false));
    static_assert(!ur::EncoderWake::supported(3840,2160,120,false,false));
    static_assert(!ur::EncoderWake::supported(3520,1980,120,true,false));
    static_assert(!ur::EncoderWake::supported(2560,1600,120,true,false));
    boundaries();
    stress();
    stressSingleSlot();
    std::puts("PASS two-slot & single-slot admission, release races, wake coalescing and 200000 completions");
}
