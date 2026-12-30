#ifndef UR_WINDOW_PREVIEW
#error "Only the signed-in user build can prepare an Aqua preview"
#endif
#include "Lease.h"
#include "Headless.h"
#include "../DesktopTarget.hpp"

namespace {
using namespace preview;
constexpr auto role=Role::lockedAqua;
constexpr uint64_t lifetime=8ULL*NSEC_PER_SEC;
uint64_t now() { return clock_gettime_nsec_np(CLOCK_MONOTONIC); }

// Only the main queue mutates the slot. An obsolete enumeration completion
// can neither publish a new source nor cancel its successor.
struct Slot {
    uint64_t generation=0,deadline=0;
    std::optional<Source> source;
    bool reported=false;
    int status=-17;
    int clear(int result) {
        ++generation;
        source.reset();
        deadline=0;
        reported=false;
        return status=result;
    }
};
Slot slot;
LoginOutput headless;
uint32_t token=0;

int failure(Reason reason) {
    switch (reason) {
        case Reason::wrongSession:return -1;
        case Reason::noPermission:return -2;
        case Reason::missingInventory:return -3;
        case Reason::noOutput:return -4;
        case Reason::noWindow:return -5;
        case Reason::ambiguous:return -6;
        case Reason::candidate:return -7;
    }
}

int begin(Strategy strategy,CGDirectDisplayID target=0) {
    if (slot.status>=0 && now()<slot.deadline) return -17;
    slot.clear(0);
    const auto check=observe(role,nil,strategy,target);
    if (check.reason!=Reason::missingInventory) return slot.clear(failure(check.reason));
    const uint64_t generation=slot.generation;
    slot.deadline=now()+lifetime;
    [SCShareableContent getShareableContentExcludingDesktopWindows:NO onScreenWindowsOnly:YES
        completionHandler:^(SCShareableContent *inventory,NSError *error){
            dispatch_async(dispatch_get_main_queue(),^{
                if (slot.generation!=generation || slot.status!=0) return;
                if (now()>=slot.deadline) {slot.clear(-13);return;}
                const auto choice=observe(role,error ? nil : inventory,strategy,target);
                if (!choice.source) {slot.clear(failure(choice.reason));return;}
                if (headless.live() && (!choice.source->output ||
                    !headless.matches(choice.source->output->id))) {slot.clear(-14);return;}
                const auto r=choice.source->window.bounds;
                if (r.x!=std::trunc(r.x) || r.y!=std::trunc(r.y) ||
                    r.w!=std::trunc(r.w) || r.h!=std::trunc(r.h) ||
                    checkBoundWindow(*choice.source)!=1) {slot.clear(-14);return;}
                slot.source=choice.source;
                slot.status=1;
            });
        }];
    return 0;
}
}

#define UR_HEADLESS extern "C" __attribute__((visibility("default")))
// Availability only. Negotiation must never enumerate windows, request a
// permission or touch the process-wide selection slot.
UR_HEADLESS bool ur_login_window_supported() {
    if (@available(macOS 15.2,*)) return true;
    return false;
}
UR_HEADLESS bool ur_login_output_eligible() {
    return ur_login_window_supported() && NSThread.isMainThread && !headless.live() &&
           preview::LoginOutput::eligible();
}
UR_HEADLESS uint32_t ur_login_output_open(int width,int height,int hz) {
    if (!ur_login_output_eligible() || !headless.start(width,height,hz)) return 0;
    if (!++token) ++token;
    return token;
}
UR_HEADLESS int ur_login_output_state(uint32_t owner) {
    return NSThread.isMainThread && owner && owner==token ? headless.state() : -1;
}
UR_HEADLESS void ur_login_output_close(uint32_t owner) {
    if (NSThread.isMainThread && owner && owner==token) headless.stop();
}

extern "C" __attribute__((visibility("default"))) int ur_prepare_window(int action,int *rect) {
    @autoreleasepool {
        if (!NSThread.isMainThread) return -17;
        if (action==3) return slot.clear(-16);
        if (!rect) return -17;
        std::fill_n(rect,4,0);
        if (ur_login_window_supported()) {
            if (action==1 || action==2)
                return begin(action==1 ? Strategy::singleWindow : Strategy::existingOutput);
            if (action==4) return begin(Strategy::currentMain);
            if (action==5) {
                // Only the locally verified holder can name this output.
                const auto lease=ur::desktop::extension;
                if (!ur::desktop::valid(lease) || lease.display==lease.main) return -4;
                return begin(Strategy::existingOutput,lease.display);
            }
            if (action!=0) return -17;
            if (slot.status<0) return slot.status;
            if (now()>=slot.deadline) return slot.clear(-13);
            if (!slot.status) return 0;
            if (!slot.source || checkBoundWindow(*slot.source)!=1) return slot.clear(-14);
            const auto r=slot.source->window.bounds;
            rect[0]=int(r.x);rect[1]=int(r.y);rect[2]=int(r.w);rect[3]=int(r.h);
            if (!slot.reported) { slot.reported=true;slot.deadline=now()+lifetime; }
            return 1;
        }
        return -18;
    }
}

namespace {
std::optional<preview::Source> takeSource() {
    if (!NSThread.isMainThread || !slot.reported || slot.status!=1 || !slot.source) return {};
    const auto choice=*slot.source;
    const auto deadline=slot.deadline;
    slot.clear(-17);
    if (now()>=deadline || choice.role!=Role::lockedAqua || checkBoundWindow(choice)!=1) return {};
    if (headless.live() && (!choice.output || !headless.matches(choice.output->id))) return {};
    return choice;
}
}
std::optional<preview::Source> preview::takePreparedWindow(int width,int height) {
    auto source=takeSource();
    if (!source || previewSize(source->window.bounds)!=Size{width,height}) return {};
    return source;
}

std::optional<preview::Source> preview::takeLockedDisplay(CGDirectDisplayID display,int width,int height) {
    // The desktop display owner outlives this short window lease. Do not
    // inherit a login-only display, an extension, or an arbitrary new main.
    auto source=takeSource();
    if (!source || headless.live() || !source->output || source->strategy!=Strategy::currentMain ||
        source->output->id!=display || display!=CGMainDisplayID() ||
        source->window.bounds!=source->output->bounds) return {};
    auto mode=CGDisplayCopyDisplayMode(display);
    if (!mode) return {};
    const auto w=CGDisplayModeGetPixelWidth(mode),h=CGDisplayModeGetPixelHeight(mode);
    CGDisplayModeRelease(mode);
    if (width<16 || height<16 || width>3840 || height>2160 || size_t(width)>w || size_t(height)>h ||
        std::abs(double(width)*h-double(height)*w)>2*double(std::max(w,h))) return {};
    return source;
}
