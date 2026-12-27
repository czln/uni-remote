#pragma once
#include <cstdint>

namespace ur {
// Apple M4 ave.hevc holds full boost clock for ~3 * ExpectedFrameRate frames
// (ExpectedFrameRate = 65535 -> ~196,605 frames, ~27.3 min @ 120 FPS /
// ~54.6 min @ 60 FPS) before stepping down P-state (+4.6 to +7.1 ms/frame).
// Proactively recycle the compression session before that cliff: preferably
// during a >= 250 ms idle gap after softThreshold, or unconditionally once
// hardThreshold is reached during continuous motion.
class EncoderKeepalive {
public:
    static constexpr uint64_t defaultSoftThreshold = 150000;
    static constexpr uint64_t defaultHardThreshold = 185000;
    static constexpr uint64_t defaultIdleGapUs = 250000;

    enum class Action { none, rebuild };

    constexpr EncoderKeepalive(bool hevc = true, bool authentication = false,
                               uint64_t softThreshold = defaultSoftThreshold,
                               uint64_t hardThreshold = defaultHardThreshold,
                               uint64_t idleGapUs = defaultIdleGapUs)
        : eligible_(supported(hevc, authentication)),
          softThreshold_(softThreshold),
          hardThreshold_(hardThreshold && hardThreshold < softThreshold ? softThreshold : hardThreshold),
          idleGapUs_(idleGapUs) {}

    static constexpr bool supported(bool hevc, bool authentication) {
        return hevc && !authentication;
    }

    constexpr bool eligible() const { return eligible_; }
    constexpr uint64_t softThreshold() const { return softThreshold_; }
    constexpr uint64_t hardThreshold() const { return hardThreshold_; }
    constexpr uint64_t idleGapUs() const { return idleGapUs_; }

    constexpr Action evaluate(uint64_t sessionFrames, uint64_t idleUs) const {
        if (!eligible_) return Action::none;
        if (hardThreshold_ && sessionFrames >= hardThreshold_) return Action::rebuild;
        if (softThreshold_ && sessionFrames >= softThreshold_ && idleUs >= idleGapUs_)
            return Action::rebuild;
        return Action::none;
    }

    constexpr Action evaluateAt(uint64_t sessionFrames, uint64_t lastEncodeUs, uint64_t nowUs) const {
        const uint64_t idleUs = (lastEncodeUs && nowUs >= lastEncodeUs) ? (nowUs - lastEncodeUs) : 0;
        return evaluate(sessionFrames, idleUs);
    }

    constexpr bool hardReached(uint64_t sessionFrames) const {
        return eligible_ && hardThreshold_ && sessionFrames >= hardThreshold_;
    }

private:
    bool eligible_;
    uint64_t softThreshold_;
    uint64_t hardThreshold_;
    uint64_t idleGapUs_;
};
} // namespace ur
