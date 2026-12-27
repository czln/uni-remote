#pragma once
#include <cstdint>

namespace ur {

// Pure-C++ ticket-based single-in-flight-present gate for displaySync=NO
// Metal presentation on non-login desktop streaming sessions.
//
// With displaySyncEnabled=NO and maximumDrawableCount=3, submitting a second
// presentDrawable: before the prior drawable scans out triggers CoreAnimation/
// DCP mailbox discard (presentedTime==0) or duplicate presentedTime merge.
// Keeping at most one video present in flight while retaining 3 drawables
// prevents mailbox discards on 2-frame micro-bursts with +0.00 ms steady-state
// latency, while Viewer's 1-slot _latest still caps latency to <= 1 frame.
struct PresentGate {
    bool enabled = false;
    uint64_t pendingTicket = 0;
    uint64_t nextTicket = 0;
    bool hudDeferred = false;

    constexpr PresentGate() noexcept = default;
    constexpr explicit PresentGate(bool on) noexcept : enabled(on) {}

    constexpr void setEnabled(bool on) noexcept {
        if (enabled == on) return;
        enabled = on;
        pendingTicket = 0;
    }

    constexpr bool canSubmitVideo() const noexcept {
        return !enabled || pendingTicket == 0;
    }

    constexpr uint64_t beginVideoPresent() noexcept {
        if (!enabled) return 0;
        if (++nextTicket == 0) ++nextTicket;
        pendingTicket = nextTicket;
        hudDeferred = false;
        return pendingTicket;
    }

    constexpr bool completePresent(uint64_t ticket) noexcept {
        if (ticket == 0 || pendingTicket != ticket) return false;
        pendingTicket = 0;
        return true;
    }

    constexpr bool canSubmitHud() const noexcept {
        return !enabled || pendingTicket == 0;
    }

    constexpr void deferHud() noexcept {
        if (!canSubmitHud()) hudDeferred = true;
    }

    constexpr void clearDeferredHud() noexcept {
        hudDeferred = false;
    }

    constexpr bool takeDeferredHud() noexcept {
        if (!canSubmitHud() || !hudDeferred) return false;
        hudDeferred = false;
        return true;
    }

    // Clears in-flight state while keeping nextTicket strictly monotonic so
    // stale handlers/timers from before reset can never match a later ticket.
    constexpr void reset() noexcept {
        pendingTicket = 0;
        hudDeferred = false;
    }

    // Safety guard timeout: clears ProMotion 11.73 ms LTPO slots + ~0.5 ms
    // Metal callback lag without false-firing while staying < 2 VSyncs so a
    // lost presentedHandler can never stall presentation.
    constexpr uint64_t guardTimeoutMs(int fps) const noexcept {
        return fps >= 100 ? 16ULL : 28ULL;
    }
};

} // namespace ur
