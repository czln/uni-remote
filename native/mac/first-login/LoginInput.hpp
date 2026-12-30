#pragma once
#include "Wire.h"
#include <bitset>
#include <cmath>

// Session-local state only. No text, clipboard, application selection,
// system shortcuts or automatic retries are part of this interface.
class URLoginInput {
    std::bitset<128> held;
    bool button=false;
    double lastX=0,lastY=0;
    bool shift() const { return held[56] || held[60]; }
public:
    template<typename Emit> bool reset(const Emit& emit) {
        bool ok=true;
        if (button && !emit(URAction::release,0,lastX,lastY,shift(),false)) ok=false;
        for (size_t key=0;key<held.size();++key) if (held[key]) {
            held.reset(key);
            if (!emit(URAction::keyUp,key,0,0,shift(),false)) ok=false;
        }
        clear();
        return ok;
    }
    void cancelPointer() { button=false;lastX=lastY=0; }
    void clear() { held.reset();cancelPointer(); }
    template<typename Emit> bool handle(URAction action,uint32_t key,double x,double y,const Emit& emit) {
        if (action==URAction::reset) return !key && x==0 && y==0 && reset(emit);
        if (action==URAction::keyDown || action==URAction::keyUp) {
            if (key>=held.size() || !URLoginKey(key) || x!=0 || y!=0) return false;
            const bool down=action==URAction::keyDown;
            if (held[key]==down) return true;
            held[key]=down;
            if (emit(action,key,0,0,shift(),false)) return true;
            held[key]=!down;
            return false;
        }
        if (key || !std::isfinite(x) || !std::isfinite(y) || x<0 || y<0 || x>1 || y>1) return false;
        if (action!=URAction::move && action!=URAction::press && action!=URAction::release) return false;
        if ((action==URAction::press && button) || (action==URAction::release && !button)) return true;
        if (!emit(action,0,x,y,shift(),button)) return false;
        if (action!=URAction::move) button=(action==URAction::press);
        lastX=x;lastY=y;
        return true;
    }
};
