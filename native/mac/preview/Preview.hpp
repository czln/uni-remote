#pragma once
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <optional>
#include <span>

// Non-shipping proof. The inputs are local observations, never wire fields.
// No "primary" bit, requested desktop mode, credentials or input API here.
namespace preview {
enum class Role { lockedAqua, loginWindow };
enum class Strategy { singleWindow, existingOutput, currentMain };
struct Console {
    bool onConsole, loginDone;
    std::optional<bool> locked;
    uint32_t uid, agent;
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
    const int w=2*int(scale*bounds.w/2),h=2*int(scale*bounds.h/2);
    if (w<16 || h<16) return {};
    return Size{w,h};
}
struct Output {
    uint32_t id;
    Rect bounds;
    bool online, active, asleep, mirrored;
    bool operator==(const Output&) const=default;
};
struct Window {
    uint32_t id;
    int32_t pid;
    Rect bounds;
    bool onScreen, verified, unobscured;
    bool eligible() const { return id && pid>1 && verified && onScreen && previewSize(bounds) && unobscured; }
    bool operator==(const Window&) const=default;
};
struct Source {
    Role role;
    uint32_t uid;
    std::optional<Output> output;
    Window window;
    Strategy strategy=Strategy::singleWindow;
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
            if (!w.eligible()) continue;
            if (found) return {Reason::ambiguous,{}};
            found=Source{role,console.uid,{},w};
        }
    } else if (strategy==Strategy::existingOutput || strategy==Strategy::currentMain) {
        for (const auto& output:outputs) {
            if (!output.id || !output.bounds.valid() || !output.online || !output.active ||
                output.asleep || output.mirrored) continue;
            usable=true;
            for (const auto& w:windows) {
                if (!w.eligible() || w.bounds!=output.bounds) continue;
                if (found) return {Reason::ambiguous,{}};
                found=Source{role,console.uid,output,w,strategy};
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
