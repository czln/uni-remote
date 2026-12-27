#pragma once
#include <cstdint>

namespace ur {

// One fallback timer per viewer. Live video normally incorporates HUD changes
// on its next draw. A final, static frame needs its own redraw after quietUs.
class HudRedraw {
    static constexpr uint64_t quietUs = 50000;
    bool dirty_ = false;
    bool armed_ = false;

public:
    struct Plan {
        bool redraw = false;
        uint64_t delayUs = 0;
    };

    Plan request(uint64_t now, uint64_t lastVideoUs) noexcept {
        dirty_ = true;
        return plan(now, lastVideoUs);
    }

    Plan wake(uint64_t now, uint64_t lastVideoUs) noexcept {
        armed_ = false;
        return plan(now, lastVideoUs);
    }

    // A previously queued timer still owns its wake. If another change arrives
    // first, that wake rechecks the new video's timestamp before drawing.
    void clear() noexcept { dirty_ = false; }

private:
    Plan plan(uint64_t now, uint64_t lastVideoUs) noexcept {
        if (!dirty_) return {};
        if (!lastVideoUs || now < lastVideoUs || now - lastVideoUs >= quietUs) {
            dirty_ = false;
            return {.redraw = true};
        }
        if (armed_) return {};
        armed_ = true;
        return {.delayUs = quietUs - (now - lastVideoUs)};
    }
};

} // namespace ur
