#pragma once
#include <cstdint>

namespace ur::flash {

// Shared by opt-in desktop hosts and the corresponding comparison. No
// ownership of a pixel, timer or compressed packet crosses this boundary.
// Unlike network credit, this policy can only withhold an unencoded source.
// CaptureSlot remains the sole replaceable slot and handles encoder retries.
class Freshness final {
public:
    struct Stats {
        uint64_t blocked = 0;          // distinct candidates held by either cap
        uint64_t replaced = 0;         // a newer complete capture displaced one
        uint64_t staleReplaced = 0;    // displaced after >= one target interval
        uint64_t pressureEntries = 0;  // transitions to a tighter budget
        uint64_t vtBlocked = 0;        // accepted encoder work alone tipped the cap
        uint64_t tailAllowed = 0;      // same held candidate eventually admitted
        uint64_t extraBlocked = 0;     // baseline would still have had credit
    };

    void reset() noexcept { *this = Freshness{}; }
    Stats stats() const noexcept { return counts; }

    // Only the extra pressure gate expires. The caller may arm one trailing
    // wake while normal wire credit is available, then recheck the current
    // candidate in pump(). Never compute an overflowing absolute deadline.
    static uint64_t tailDelayUS(unsigned fps, uint64_t now, uint64_t arrival) noexcept {
        if ((fps != 60 && fps != 120) || !arrival || now < arrival) return 0;
        const uint64_t limit = 2 * ((1000000u + fps - 1) / fps);
        if (arrival > UINT64_MAX - limit) return 0;
        const auto age = now - arrival;
        return age < limit ? limit - age : 0;
    }

    // Use ConfirmClock's validated sender-local encode-to-decoder-ACK time.
    // A single delayed ACK (possibly a large key frame) is not a trend.
    void ack(uint64_t now, uint64_t delay) noexcept {
        if (!delay || delay > 8000000 || now < delay || now <= lastAck) return;
        previousDelay = now - lastAck <= 100000 ? lastDelay : 0;
        lastAck = now;
        lastDelay = delay;
    }

    // Call once per successful encoder admission (including still repair) and
    // once per direct tile submission. Do not count a rejected submission.
    void accepted() noexcept {
        ++submitted;
        if (held) {
            ++counts.tailAllowed;
            held = false;
        }
    }

    // Call after pacing, instead of the standard credit test. Snapshot
    // acked before encoded. Retry on capture, ACK, heartbeat or the tail
    // deadline; an earlier wake must not submit a superseded candidate.
    bool allow(unsigned fps, uint64_t now, uint64_t source, uint64_t arrival,
               uint64_t encoded, uint64_t acked, unsigned drops) noexcept {
        const unsigned normal = fps > 60 ? 5u : 3u;
        const auto wire = encoded > acked ? encoded - acked : 0;
        if (fps != 60 && fps != 120) return wire < normal;
        const auto tick = (1000000u + fps - 1) / fps;

        // Anchor at the first observation, including a mid-session trial.
        // Encoder can publish encoded or drops synchronously, before the capture
        // queue records accepted(). Never rebase submitted on that race.
        // Trust only a feasible difference (the real encoder has two slots).
        const auto settled = encoded + drops;
        if (!started) { submitted = settled; started = true; }
        const auto pending = submitted >= settled && submitted - settled <= 2 ?
            unsigned(submitted - settled) : 0u;

        if (held && (source != heldSource || arrival != heldSince)) {
            ++counts.replaced;
            if (arrival >= heldSince && arrival - heldSince >= 1000000u / fps) ++counts.staleReplaced;
            held = false;
        }
        // At 120 Hz a normal 9-12 ms acknowledgement overlaps the next
        // capture tick. Do not charge the time with just one frame on the
        // wire to a newly formed two-frame backlog. A full window, repeated
        // slow ACKs and an already stalled flight still apply immediately.
        const bool tracking = wire >= (fps == 120 ? 2u : 1u);
        if (!tracking || !trackedFlight || acked != lastCredit || now < wireSince) wireSince = now;
        lastCredit = acked;
        trackedFlight = tracking;
        const bool stalled = wire >= 2 && now - wireSince >= tick * 3 / 4;
        const bool recent = lastAck && now >= lastAck && now - lastAck <= tick * 3;
        const bool slow = recent && lastDelay >= 2 * tick && previousDelay >= 2 * tick;
        const bool burst = wire >= 2 && (wire >= normal || pending >= normal - wire);
        // An unchanged source must not wait indefinitely for the *extra*
        // restriction. The baseline cap and the existing I/O timeout remain.
        const bool tail = tailDelayUS(fps, now, arrival) == 0;
        const bool congested = wire && !tail && (stalled || slow || burst);
        if (congested && !pressure) ++counts.pressureEntries;
        pressure = congested;
        // At 120 Hz leave room for the encoder and a decoder ACK. A fixed
        // two-frame cap has previously depressed throughput on this path.
        const unsigned budget = fps == 60 ? 2u : (stalled || slow ? 3u : 4u);
        if (wire < normal && (!congested || wire + pending < budget)) return true;
        if (!held) {
            held = true;
            heldSource = source;
            heldSince = arrival;
            ++counts.blocked;
            if (wire < normal) {
                ++counts.extraBlocked;
                if (wire < budget) ++counts.vtBlocked;
            }
        }
        return false;
    }

private:
    Stats counts{};
    uint64_t submitted = 0, heldSource = 0, heldSince = 0;
    uint64_t lastAck = 0, lastDelay = 0, previousDelay = 0, lastCredit = 0, wireSince = 0;
    bool held = false, started = false, pressure = false, trackedFlight = false;
};

} // namespace ur::flash
