#pragma once
#include <algorithm>
#include <cmath>
#include <cstdint>

namespace ur {
// The display is already the pacing source when rates agree. A second
// minimum interval can reject valid refreshes whose callbacks arrive early.
// Allow standard 59.94/119.88 modes. Never uncap login or unknown modes.
inline bool displayPacesCapture(int targetFPS, double hz, bool authentication) noexcept {
    return !authentication && (targetFPS == 60 || targetFPS == 120) &&
           std::isfinite(hz) && std::abs(hz - targetFPS) <= targetFPS * 0.005;
}

// Time is represented in microseconds multiplied by frames/sec, so 60 and
// 120 Hz need no rounded period. Admit near-deadline callbacks immediately,
// coalesce earlier updates and arm a trailing wake for a static final image.
class CapturePacer {
    static constexpr uint64_t period = 1000000, trailingUS = 800;
    uint64_t next = 0, anchor = 0, holdUntil = 0;
    uint32_t rate = 0, observations = 0;
    bool matched = false, doubleSource = false;
public:
    void enable(uint32_t fps, bool displayRateMatches = false) {
        rate = fps;
        next = anchor = holdUntil = 0;
        observations = 0;
        matched = displayRateMatches;
        doubleSource = false;
    }
    bool configure(int targetFPS, double hz, bool authentication) {
        const bool same = displayPacesCapture(targetFPS, hz, authentication);
        const bool twice = targetFPS == 60 && displayPacesCapture(120, hz, authentication);
        enable((same || twice) ? uint32_t(targetFPS) : 0u, same);
        doubleSource = twice;
        return rate != 0;
    }
    // Count actual capture callbacks only. A startup burst can leave a matched
    // stream permanently one frame ahead of an otherwise correct schedule.
    // Forget that phase after half a second of nominal source cadence.
    // ACKs, retry timers and the encoder's output cannot trigger a reset.
    void observed(uint64_t now) {
        if (!rate) return;
        const auto tick = now * rate;
        if (doubleSource) {
            // A 120 Hz callback can land just after every 60 Hz wake. Allow
            // a fresh update nearly one source interval early. Only a real
            // callback qualifies, never an ACK or a retry. If the expected
            // update is missing, bound the wake from the last admission too:
            // a prior early admission must not stretch this interval to 25 ms.
            const auto grace = trailingUS * rate;
            // Round the eligibility boundary down to the input clock's
            // whole microseconds so a 1/120 s tick keeps the same phase.
            const auto early = (period - grace) / 2 + rate - 1;
            // Leave up to 1.5 ms for callback jitter after a full period
            // since the last submission, never past the absolute deadline
            // plus grace, or more than one period on a static update.
            const uint64_t jitter = 1500ULL * rate;
            holdUntil = tick + early >= next ? 0 : (std::min)({next + grace, anchor + period + jitter, tick + period});
            return;
        }
        if (!matched) return;
        if (!anchor || tick < anchor) { anchor = tick; observations = 0; return; }
        if (++observations < rate / 2) return;
        if (tick - anchor + rate >= observations * period && tick < next) next = tick;
        anchor = tick;
        observations = 0;
    }
    uint64_t delayUS(uint64_t now) const {
        if (!rate) return 0;
        const auto tick = now * rate;
        if (doubleSource)
            return tick >= holdUntil ? 0 : (holdUntil - tick + rate - 1) / rate;
        if (matched) {
            // A callback can arrive early after a single late delivery.
            // Allow a startup frame and sub-frame jitter, then advance the same deadline
            // on each admission. No burst history accumulates while idle.
            // A trailing static change gets its own wake even on a burst.
            const auto slack = period + period * 7 / 8;
            return tick + slack >= next ? 0 : (next - tick - slack + rate - 1) / rate;
        }
        if (tick + period / 4 >= next) return 0;
        return (next - tick + rate - 1) / rate + trailingUS;
    }
    void accepted(uint64_t now) {
        const auto tick = now * rate;
        // Do not build up unused credit when a desktop is idle or when the
        // encoder/transport is slow. A short late callback may catch up.
        if (!next || tick > next + period / 2) next = tick;
        next += period;
        // A retry without a new source callback still consumes a tick.
        if (doubleSource) { anchor = tick; holdUntil = next; }
    }
};
} // namespace ur
