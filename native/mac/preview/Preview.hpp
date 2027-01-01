#pragma once
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <optional>
#include <span>

// The inputs are local observations, never wire fields.
// No "primary" bit, requested desktop mode, credentials or input API here.
namespace preview {
enum class Role { lockedAqua, loginWindow };
enum class Strategy { singleWindow, existingOutput, currentMain };
enum class Owner { loginWindow, securityAgent };
struct Console {
    bool onConsole, loginDone;
    std::optional<bool> locked;
    uint32_t uid, agent;
    // A boot-time LoginWindow may belong to WindowServer in Quartz while
    // both the privileged process and the console device still belong to root.
    uint32_t sessionOwner=uid;
    bool matches(Role role) const {
        if (!onConsole || agent!=uid) return false;
        if (role==Role::loginWindow) return agent==0 && !loginDone;
        return role==Role::lockedAqua && agent>=501 && loginDone && locked==true;
    }
};

struct Rect {
    double x,y,w,h;
    bool valid() const {
        return std::isfinite(x) && std::isfinite(y) && std::abs(x)<=131072 &&
            std::abs(y)<=131072 && w>=16 && w<=16384 && h>=16 && h<=16384;
    }
    bool operator==(const Rect&) const=default;
};
struct Size {
    int width,height;
    bool operator==(const Size&) const=default;
};
inline std::optional<Size> previewSize(Rect bounds) {
    if (!bounds.valid()) return {};
    const double scale=std::min({1920./bounds.w,1080./bounds.h,1.});
    const int w=2*int(scale*bounds.w/2+1e-6),h=2*int(scale*bounds.h/2+1e-6);
    if (w<16 || h<16) return {};
    return Size{w,h};
}
struct Output {
    uint32_t id;
    Rect bounds;
    bool online, active, asleep, mirrored;
    bool operator==(const Output&) const=default;
};
struct Target {
    uint32_t id;
    int32_t pid;
    Rect bounds;
    bool operator==(const Target&) const=default;
};
// The notice and its login window share a display coordinate space.
inline bool noticeFits(const Target& notice,const Target& login) {
    const auto& a=notice.bounds;
    const auto& b=login.bounds;
    return notice.id && notice.pid>1 && notice.id!=login.id && notice.pid!=login.pid &&
        previewSize(a) && b.valid() && a.w<b.w && a.h<b.h &&
        a.x>=b.x && a.y>=b.y && a.x+a.w<=b.x+b.w && a.y+a.h<=b.y+b.h;
}
struct Window {
    uint32_t id;
    int32_t pid;
    Rect bounds;
    bool onScreen, verified, unobscured;
    Owner owner=Owner::loginWindow;
    std::optional<Target> notice{};
    Target login() const { return {id,pid,bounds}; }
    bool matchesFilter(std::span<const Target> included) const {
        if (!notice) return included.size()==1 && included[0]==login();
        return included.size()==2 &&
            ((included[0]==login() && included[1]==*notice) ||
             (included[1]==login() && included[0]==*notice));
    }
    bool eligible(Role role,Strategy strategy) const {
        if (!id || pid<=1 || !verified || !onScreen || !previewSize(bounds) || !unobscured) return false;
        return !notice || (role==Role::loginWindow && strategy!=Strategy::singleWindow &&
            noticeFits(*notice,login()));
    }
    bool operator==(const Window&) const=default;
};
struct PointerPoint {
    double x,y;
    bool operator==(const PointerPoint&) const=default;
};
inline std::optional<PointerPoint> pointerPoint(Rect screen,double x,double y) {
    if (!screen.valid() || !std::isfinite(x) || !std::isfinite(y) ||
        x<0 || x>1 || y<0 || y>1) return {};
    return PointerPoint{screen.x+std::min(screen.w-1,std::floor(x*screen.w)),
                        screen.y+std::min(screen.h-1,std::floor(y*screen.h))};
}
inline bool inside(const Rect& area,PointerPoint point) {
    return point.x>=area.x && point.x<area.x+area.w &&
           point.y>=area.y && point.y<area.y+area.h;
}
// The visible part of either pinned window accepts a new gesture. Keep
// a drag/release with the original mouse-down owner across window edges.
inline int32_t pointerOwner(const Target& login,const std::optional<Target>& notice,
                            PointerPoint point,int32_t pressed=0) {
    if (login.pid<=1 || !inside(login.bounds,point) || (notice && !noticeFits(*notice,login))) return 0;
    if (pressed) return pressed==login.pid || (notice && pressed==notice->pid) ? pressed : 0;
    return notice && inside(notice->bounds,point) ? notice->pid : login.pid;
}
// SecurityAgent can also own unrelated authorization dialogs on a user's
// desktop. A pre-login window must cover exactly the selected output.
inline bool allowedOwner(Owner owner,Role role,Strategy strategy) {
    return owner==Owner::loginWindow ||
        (owner==Owner::securityAgent && role==Role::loginWindow &&
         (strategy==Strategy::currentMain || strategy==Strategy::existingOutput));
}
struct Source {
    Role role;
    uint32_t uid;
    std::optional<Output> output;
    Window window;
    Strategy strategy=Strategy::singleWindow;
    uint32_t sessionOwner=uid;
    bool operator==(const Source&) const=default;
};
enum class Reason { candidate, wrongSession, noPermission, missingInventory, noOutput, noWindow, ambiguous };
struct Result {
    Reason reason;
    std::optional<Source> source;
};

// Two independent experiments. Neither automatically retries with a wider
// filter. For the first, ask if the OS offers ONE live login window without
// requiring a display. For the second, require an exact active-output match.
inline Result choose(Role role,Console console,std::span<const Output> outputs,
                     std::span<const Window> windows,Strategy strategy) {
    if (!console.matches(role)) return {Reason::wrongSession,{}};
    bool usable=strategy==Strategy::singleWindow;
    std::optional<Source> found;
    if (strategy==Strategy::singleWindow) {
        for (const auto& w:windows) {
            if (!w.eligible(role,strategy) || !allowedOwner(w.owner,role,strategy)) continue;
            if (found) return {Reason::ambiguous,{}};
            found=Source{role,console.uid,{},w,strategy,console.sessionOwner};
        }
    } else if (strategy==Strategy::existingOutput || strategy==Strategy::currentMain) {
        for (const auto& output:outputs) {
            if (!output.id || !output.bounds.valid() || !output.online || !output.active ||
                output.asleep || output.mirrored) continue;
            usable=true;
            for (const auto& w:windows) {
                if (!w.eligible(role,strategy) || !allowedOwner(w.owner,role,strategy) || w.bounds!=output.bounds) continue;
                if (found) return {Reason::ambiguous,{}};
                found=Source{role,console.uid,output,w,strategy,console.sessionOwner};
            }
        }
    }
    if (!found) return {usable?Reason::noWindow:Reason::noOutput,{}};
    return {Reason::candidate,found};
}

// Simulates delivery ordering only. This latch cannot authorize input,
// emit a desktop handoff or infer authentication from a rendered picture.
class Preview {
    std::optional<Source> bound;
    uint64_t lastTicket=0,lastFrame=0;
public:
    enum class Event { idle, complete, blank, suspended, stopped };
    enum class Action { discard, previewOnly, close };
    bool open(uint64_t ticket,const Result& selection) {
        if (bound || ticket<=lastTicket || selection.reason!=Reason::candidate || !selection.source)
            return false;
        lastTicket=ticket;
        lastFrame=0;
        bound=selection.source;
        return true;
    }
    Action close(uint64_t ticket) {
        if (!bound || ticket!=lastTicket) return Action::discard;
        bound.reset();
        return Action::close;
    }
    Action receive(uint64_t ticket,const Result& current,bool trusted,Event event,
                   uint64_t sequence,bool detail) {
        if (!bound || ticket!=lastTicket) return Action::discard;
        if (!trusted || current.reason!=Reason::candidate || current.source!=bound) return close(ticket);
        if (event==Event::idle) return Action::discard;
        if (event!=Event::complete || !detail) return close(ticket);
        if (sequence<=lastFrame) return Action::discard;
        lastFrame=sequence;
        return Action::previewOnly;
    }
};
} // namespace preview
