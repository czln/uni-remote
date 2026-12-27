#pragma once
#include <atomic>
#include <utility>

namespace ur {
// One consumer (the capture queue), one or more encoder completions. The
// semaphore is the sole source of encoder slots. Never count a callback as
// an admission: a newer capture or a lost network credit may supersede it.
class EncoderWake {
    std::atomic<bool> armed{false};
    bool pending = false; // capture queue only, includes a queued notification
public:
    // Enable only for the saturated 4K120 HEVC profile measured end-to-end.
    // A change to the frame budget should be evaluated separately.
    static constexpr bool supported(int width, int height, int fps, bool hevc, bool authentication) {
        return width == 3840 && height == 2160 && fps == 120 && hevc && !authentication;
    }
    template<class TryNow> bool acquire(TryNow tryNow) {
        if (pending) return false;
        if (tryNow()) return true;
        pending = true;
        armed.exchange(true);
        // A callback could have released a slot before we armed. Probe again
        // after registering. If the callback already won the exchange, keep
        // its single queued wake reserved until the capture queue handles it.
        if (!tryNow()) return false;
        if (armed.exchange(false)) pending = false;
        return true;
    }
    bool waiting() const { return pending; }
    bool resume() { return std::exchange(pending, false); }
    // Called on the completion thread AFTER publishing output and signaling
    // the semaphore. Do not run the pump inline, even on synchronous output.
    bool released() { return armed.exchange(false); }
};
} // namespace ur
