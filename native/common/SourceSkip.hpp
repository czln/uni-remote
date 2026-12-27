#pragma once
#include <cstdint>

namespace ur {
enum class SkipCause : uint8_t { other, credit, latest, encoder, admission, codec };

// Capture queue only. Pump attempts and timer wakes are not lost images.
// Retain the last gate observed for the current slot across sample boundaries.
class SourceSkip {
    SkipCause cause = SkipCause::other;
    bool pacing = false;
public:
    struct Replacement {
        bool skipped, coalesced;
        SkipCause cause;
    };

    void beginAttempt(bool paced) noexcept {
        cause = SkipCause::other;
        pacing = paced;
    }
    void blocked(SkipCause reason) noexcept { cause = reason; }
    [[nodiscard]] Replacement replace(bool pending) noexcept {
        const bool skipped = pending && !pacing;
        Replacement result{skipped, pending && pacing, skipped ? cause : SkipCause::other};
        beginAttempt(false);
        return result;
    }
};
} // namespace ur
