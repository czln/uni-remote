#pragma once

#include <CoreGraphics/CoreGraphics.h>
#include <atomic>
#include <cstdint>

namespace ur::desktop {
// The main thread publishes only an independently checked extension. Copy
// its identity into the media endpoint so reusing a display ID cannot make
// an old stream valid again. Worker threads only read their copy and epoch.
struct Target {
    uint64_t epoch=0;
    CGDirectDisplayID display=0,main=0;
    uint32_t serial=0;
    CGRect frame{};
};

inline Target extension{};
inline std::atomic<uint64_t> epoch{1};

inline void publish(Target& value) {
    value.epoch=epoch.fetch_add(1,std::memory_order_acq_rel)+1;
    extension=value;
}
inline void revoke(const Target& value) {
    if (!value.epoch || value.epoch!=extension.epoch) return;
    epoch.fetch_add(1,std::memory_order_acq_rel);
    extension={};
}
inline Target bind(CGDirectDisplayID display) {
    if (extension.epoch) return extension.display==display ? extension : Target{};
    if (!display || display!=CGMainDisplayID()) return {};
    return {epoch.load(std::memory_order_acquire),display,display,0,CGDisplayBounds(display)};
}
inline bool current(const Target& value) {
    return value.epoch && epoch.load(std::memory_order_acquire)==value.epoch;
}
inline bool valid(const Target& value) {
    const auto d=value.display;
    if (!current(value) || !d || value.main!=CGMainDisplayID() ||
        !CGDisplayIsOnline(d) || !CGDisplayIsActive(d) || CGDisplayIsAsleep(d) ||
        !CGRectEqualToRect(CGDisplayBounds(d),value.frame)) return false;
    if (d!=value.main && (!value.serial || CGDisplayIsBuiltin(d) || CGDisplayIsInMirrorSet(d) ||
        CGDisplayVendorNumber(d)!=0x5552 || CGDisplayModelNumber(d)!=0x1001 ||
        CGDisplaySerialNumber(d)!=value.serial || !CGDisplayIsOnline(value.main) ||
        CGRectIntersectsRect(value.frame,CGDisplayBounds(value.main)))) return false;
    return current(value);
}
} // namespace ur::desktop
