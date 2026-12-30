// Deterministic in-memory state machines. No service, window or OS input.
#include "LoginInput.hpp"
#include "LocalNetwork.hpp"
#include "Phase.hpp"
#include "ConfirmClock.hpp"
#include <cassert>
#include <cmath>
#include <cstdio>
#include <limits>
#include <tuple>

using namespace ur::login;

static void network() {
    const LAN home{0xc0a80701,0xffffff00};
    assert(home.valid() && home.contains(0xc0a80702));
    for (auto wrong : {home.ip,0xc0a80700u,0xc0a807ffu,0xc0a80801u,0x7f000001u,0x08080808u})
        assert(!home.contains(wrong));
    for (auto mask : {0u,0xffffffffu,0xfffeff00u}) {
        LAN invalid{home.ip,mask};
        assert(!invalid.valid());
        assert(!invalid.contains(home.ip+1));
    }
    assert(!LAN::privateIP(0xac200001));
    assert(LAN::privateIP(0xac1f0001));
    assert(LAN::privateIP(0x0a000001));
    assert(LAN::privateIP(0xa9fe1020));
}

static void transitions() {
    Session state;
    assert(!state.alive(0) && !state.heard(0));
    assert(!state.begin(0,1,0) && !state.begin(1,0,0));
    assert(state.begin(1,1234,900));
    assert(!state.begin(2,1234,901));
    assert(!state.advance(Phase::viewing,1000));
    assert(!state.alive(6900));
    state.reset();
    assert(!state.token && !state.peer && !state.display);
    assert(state.begin(2,1234,0));
    assert(state.advance(Phase::consent,1));
    assert(!state.advance(Phase::proof,3));
    assert(!state.advance(Phase::offered,4));
    assert(state.advance(Phase::preparing,5));
    assert(state.advance(Phase::proof,9));
    assert(state.advance(Phase::starting,10));
    assert(state.advance(Phase::offered,11));
    // Visual confirmation may take longer than a negotiation step. It
    // still requires heartbeats while the user is reading the prompt.
    auto waiting=state;
    assert(waiting.alive(11999) && !waiting.alive(12000));
    assert(!waiting.advance(Phase::leaving,12));
    for (unsigned i=10000;i<=110000;i+=10000) assert(waiting.heard(i));
    auto timedOut=waiting;
    assert(waiting.advance(Phase::viewing,119999) && waiting.alive(120000));
    assert(!timedOut.advance(Phase::viewing,122000));
    assert(state.advance(Phase::viewing,12));
    assert(!state.advance(Phase::confirmed,13));
    for (unsigned i=10000;i<=110000;i+=10000) assert(state.heard(i));
    assert(state.alive(120000));
    assert(state.advance(Phase::leaving,119500));
    assert(state.advance(Phase::confirmed,120000));
    state.reset();
    assert(state.begin(3,1234,0));
    for (int i=0;i<400;i++) assert(state.heard(1));
    assert(!state.heard(2));
    assert(state.heard(1001));
}

static void inputs() {
    // Record only abstract actions with dummy, non-textual controls.
    std::vector<std::tuple<URAction,bool,bool>> seen;
    const auto sink=[&](URAction type,uint32_t,double,double,bool shift,bool drag) {
        seen.emplace_back(type,shift,drag);return true;
    };
    URLoginInput input;
    assert(!input.handle(URAction::none,0,0,0,sink));
    assert(!input.handle(URAction(4096),0,0,0,sink));
    for (uint32_t key:{54u,55u,58u,59u,61u,62u,122u,128u,0xffffffffu})
        assert(!input.handle(URAction::keyDown,key,0,0,sink));
    for (double x:{-0.1,1.1,double(NAN),double(INFINITY)}) {
        assert(!input.handle(URAction::move,0,x,0,sink));
        assert(!input.handle(URAction::press,0,0,x,sink));
    }
    assert(!input.handle(URAction::reset,9,0,0,sink));
    assert(input.handle(URAction::keyUp,56,0,0,sink) && seen.empty());
    assert(input.handle(URAction::keyDown,56,0,0,sink));
    assert(input.handle(URAction::keyDown,56,0,0,sink) && seen.size()==1);
    assert(input.handle(URAction::press,0,.5,.3,sink));
    assert(input.handle(URAction::move,0,.8,.7,sink));
    assert(input.reset(sink));
    assert(seen.size()==5 && std::get<1>(seen[2]) && std::get<2>(seen[2]));
    assert(std::get<0>(seen[3])==URAction::release && std::get<0>(seen[4])==URAction::keyUp);
    assert(input.reset(sink) && seen.size()==5);
    auto fail=[](URAction,uint32_t,double,double,bool,bool){return false;};
    assert(!input.handle(URAction::keyDown,56,0,0,fail));
    assert(input.reset(sink) && seen.size()==5);
}

static void confirmations() {
    ur::ConfirmClock clock;
    assert(!clock.take(1,90));
    clock.remember(1,1000,32000);
    auto first=clock.take(1,1600);
    assert(first && first->encoded==1000 && first->bytes==32000);
    assert(!clock.take(1,1700));
    clock.remember(2,9000,20);
    assert(!clock.take(2,8999));
    clock.remember(3,9001,16);
    assert(!clock.take(3,8009002));
    clock.remember(4,9002,5);
    clock.remember(68,9003,6); // Wrap the shared 64-slot ACK window.
    assert(!clock.take(4,10000));
    assert(clock.take(68,10001)->bytes==6);
}

int main() {
    @autoreleasepool {
        network();transitions();inputs();confirmations();
        puts("PASS: private LAN, session transitions, input release and confirmation timestamps");
    }
}
