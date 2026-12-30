#pragma once
#include "Wire.h"
#include "preview/Preview.hpp"
#include <cstdint>
#include <optional>

namespace ur::login {
// A session click requires both physical transitions from the same viewer.
// No mouse-down is left with the system if the viewer blurs or disconnects.
struct Click {
    preview::PointerPoint down,up;
    int32_t owner;
    bool shift;

    bool matches(const preview::Window& window) const {
        const auto login=window.login();
        return owner>1 && window.eligible(preview::Role::loginWindow,preview::Strategy::existingOutput) &&
            preview::pointerOwner(login,window.notice,down)==owner &&
            preview::pointerOwner(login,window.notice,up)==owner &&
            std::hypot(up.x-down.x,up.y-down.y)<=6;
    }
};

#ifdef UR_SYSTEM_LOGIN_ONLY
bool submitSessionClick(const preview::Window& window,const Click& click,bool (^bound)(void));
#endif

class LoginPointer {
    struct Press {
        preview::Window window;
        preview::PointerPoint point;
        int32_t owner;
        bool shift;
        uint64_t time;
    };
    std::optional<Press> held;
    bool dragging=false,cancelled=false;
public:
    void clear() { held.reset();dragging=cancelled=false; }
    // Only a drag already sent to the login PID needs a cleanup release.
    bool needsRelease() const { return dragging; }

    template<typename Direct,typename Submit>
    bool handle(const preview::Window& window,URAction action,preview::PointerPoint p,
                bool shift,uint64_t nowUS,const Direct& direct,const Submit& submit) {
        if (!window.eligible(preview::Role::loginWindow,preview::Strategy::existingOutput) ||
            (held && held->window!=window)) return false;
        const auto owner=preview::pointerOwner(window.login(),window.notice,p);
        if (!owner) return false;
        if (action==URAction::press) {
            if (held) return false;
            held=Press{window,p,owner,shift,nowUS};
            return true;
        }
        if (action!=URAction::move && action!=URAction::release) return false;
        if (!held) return action==URAction::move; // the login preview already shows a local pointer
        const auto start=*held;
        const bool release=action==URAction::release;
        const Click click{start.point,p,start.owner,start.shift};
        bool ok=true;
        if (!dragging && !cancelled) {
            if (nowUS<start.time || nowUS-start.time>3000000 || shift!=start.shift) {
                cancelled=true;
            } else if (!click.matches(window)) {
                // A drag may never turn into a click on a notice, including
                // when the pointer crosses its boundary and then comes back.
                if (start.owner!=window.pid || owner!=start.owner || release) cancelled=true;
                else {
                    ok=direct(URAction::press,start.point,start.shift);
                    dragging=ok;
                }
            } else if (release) {
                ok=submit(click);
            }
        }
        if (dragging) ok=direct(action,p,shift);
        if (release) clear();
        return ok;
    }
};
} // namespace ur::login
