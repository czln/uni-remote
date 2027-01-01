#pragma once
#include "../common/CursorCore.hpp"

namespace ur {
struct CursorMac {
    CursorSnapshot current;
    int seed = 0;
    uint64_t generation = 0;
    bool seenVisible = false, wasVisible = false;

    // Headless desktops may report invisible until the first physical mouse event.
    bool visibility(bool visible, bool changed) {
        seenVisible |= visible;
        const bool hide = wasVisible && !visible;
        wasVisible = visible;
        return !seenVisible || visible || (!hide && (current.visible || changed));
    }
    int poll(uint64_t *seq, int32_t *meta, uint64_t *hash, uint8_t *rgba, int capacity);
};
}
