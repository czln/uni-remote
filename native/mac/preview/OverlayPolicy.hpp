#pragma once
#include "Preview.hpp"
#include <cmath>
#include <cstdint>

namespace preview {

enum class OverlayKind { none, systemCursor, lockScreenNotification };

struct OverlayWindow {
    Rect bounds;
    int64_t layer;
    bool onScreen;
};

// Pure geometry/role/layer policy evaluated before code-signature checks.
// Never inspects window titles, sharing state, or UI text.
inline OverlayKind classifyOverlay(Role role, const OverlayWindow& overlay, Rect content,
                                   int64_t cursorLayer, int64_t dockLayer, int64_t statusLayer) {
    if (!content.valid() || content.w < 640 || content.h < 480) return OverlayKind::none;
    if (!std::isfinite(overlay.bounds.x) || !std::isfinite(overlay.bounds.y) ||
        !std::isfinite(overlay.bounds.w) || !std::isfinite(overlay.bounds.h) ||
        std::abs(overlay.bounds.x) > 131072 || std::abs(overlay.bounds.y) > 131072) {
        return OverlayKind::none;
    }
    if (overlay.layer == cursorLayer &&
        overlay.bounds.w >= 1 && overlay.bounds.h >= 1 &&
        overlay.bounds.w <= 64 && overlay.bounds.h <= 64) {
        return OverlayKind::systemCursor;
    }
    if (!overlay.bounds.valid()) return OverlayKind::none;
    if (role == Role::lockedAqua && overlay.onScreen &&
        overlay.bounds == content &&
        dockLayer <= statusLayer &&
        overlay.layer != cursorLayer &&
        overlay.layer >= dockLayer && overlay.layer <= statusLayer) {
        return OverlayKind::lockScreenNotification;
    }
    return OverlayKind::none;
}

} // namespace preview
