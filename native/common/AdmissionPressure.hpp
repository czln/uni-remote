#pragma once
#include <cstdint>

namespace ur {
// One capture queue, one stream. The measured 4K120 improvement appears
// only when the encoder cannot keep up with fresh source frames. Leave a
// fast encoder alone. Never infer load from an isolated late wake or ACK.
class AdmissionPressure {
    static constexpr unsigned window = 48;
    uint64_t lastId = 0, lastArrival = 0, lastSubmit = 0, firstId = 0, firstArrival = 0;
    unsigned sent = 0, replaced = 0, overlapping = 0, delayed = 0;
    bool active = false;
public:
    void reset() { *this = AdmissionPressure{}; }
    bool enabled() const { return active; }

    // Called before each candidate, including early wakes. Never count
    // these retries as work. A gap of three source ticks starts a new run.
    bool candidate(uint64_t id, uint64_t arrival, uint64_t now) {
        if (!arrival || now < arrival || now - arrival >= 25000 ||
            (lastId && (id <= lastId || id - lastId > 3 || arrival <= lastArrival ||
                        arrival - lastArrival >= 25000 || now < lastSubmit || now - lastSubmit >= 25000))) reset();
        return active;
    }

    // Count only successful admissions. One heavily coalesced or missing
    // burst counts at most once. PTS jumps alone are not encoder pressure.
    void accepted(uint64_t id, uint64_t arrival, uint64_t now, bool occupied) {
        candidate(id, arrival, now);
        if (!id || !arrival || now < arrival || now - arrival >= 25000) { reset(); return; }
        if (lastId) {
            ++sent;
            replaced += id - lastId > 1;
            overlapping += occupied;
            delayed += occupied && now - arrival > 2000;
        }
        if (!lastId || sent == window) {
            if (lastId) {
                // At least four replacements and 75% overlap at a source
                // rate above 111 Hz. Once active, a shorter wait is the
                // desired outcome, so don't require it to remain long.
                const auto span = arrival - firstArrival, inputs = id - firstId;
                active = replaced >= 4 && overlapping >= 36 &&
                         span >= inputs * 7400 && span <= inputs * 9000 &&
                         (active || delayed >= 24);
            }
            firstArrival = arrival;
            firstId = id;
            sent = replaced = overlapping = delayed = 0;
        }
        lastId = id;
        lastArrival = arrival;
        lastSubmit = now;
    }
};
} // namespace ur
