#pragma once
#include <cstdint>

namespace ur::login {
// State transitions may only be made on the broker's serial queue. The
// transport watchdog runs even while the user is reading the login screen.
enum class Phase { idle, hello, consent, preparing, proof, starting, offered, viewing, leaving, confirmed };
class Session {
    uint64_t idle=0,step=0,rateWindow=0;
    unsigned messages=0;
public:
    Phase phase=Phase::idle;
    uint64_t token=0;
    uint32_t peer=0;
    bool display=false;

    bool alive(uint64_t now) const {
        return phase!=Phase::idle && now<idle && (!step || now<step);
    }
    bool begin(uint64_t session,uint32_t address,uint64_t now) {
        if (!session || !address || phase!=Phase::idle) return false;
        token=session;peer=address;
        rateWindow=now;messages=0;display=false;
        idle=now+12000;step=now+6000;
        phase=Phase::hello;
        return true;
    }
    bool heard(uint64_t now) {
        if (!alive(now)) return false;
        if (now-rateWindow>=1000) {rateWindow=now;messages=0;}
        if (++messages>400) return false;
        idle=now+12000;
        return true;
    }
    bool advance(Phase next,uint64_t now) {
        if (!alive(now) || unsigned(next)!=unsigned(phase)+1) return false;
        phase=next;
        // A responsive, pinned connection may wait for the operator. No
        // automatic approval or lifetime extension of a disconnected link.
        if (phase==Phase::consent || phase==Phase::offered || phase==Phase::viewing ||
            phase==Phase::leaving) step=0;
        else if (phase==Phase::confirmed) step=now+1000;
        else step=now+7500;
        return true;
    }
    bool waitForWake(uint64_t now) {
        if (!alive(now) || phase!=Phase::preparing || !step) return false;
        step=0;
        return true;
    }
    bool resumePreparation(uint64_t next,uint64_t now) {
        if (!alive(now) || phase!=Phase::preparing || step || next<=token) return false;
        token=next;
        step=now+7500;
        return true;
    }
    void reset() { *this=Session{}; }
};
}
