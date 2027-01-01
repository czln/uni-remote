#pragma once

#include <algorithm>
#include <cmath>
#include <optional>

namespace ur::win::viewer_layout {

struct DipRect {
    double x = 0, y = 0, width = 0, height = 0;

    bool valid() const noexcept {
        // Same bounds as validLayout() at the IPC boundary. Reject non-finite
        // inputs before arithmetic or conversion to Win32 coordinates.
        return x >= 0 && y >= 0 && width >= 0 && height >= 0 &&
               x <= 32768 && y <= 32768 && width <= 32768 && height <= 32768;
    }
};

struct PixelRect {
    int left = 0, top = 0, right = 0, bottom = 0;
    int width() const noexcept { return right - left; }
    int height() const noexcept { return bottom - top; }
    bool empty() const noexcept { return left >= right || top >= bottom; }
    bool operator==(const PixelRect &) const = default;
};

struct Placement {
    PixelRect image;  // Relative to the Electron client area.
    PixelRect hud;    // Exclusions relative to the borderless child window.
    PixelRect chrome;
    bool operator==(const Placement &) const = default;
};

// Cut holes out of the fitted image without shifting it, even if a DOM
// overlay straddles a letterbox. Round exclusions outwards at fractional DPI.
inline PixelRect exclusion(const DipRect &rect, const PixelRect &image, double scale) noexcept {
    if (rect.width == 0 || rect.height == 0) return {};
    const PixelRect clipped{
        (std::max)(image.left, static_cast<int>(std::floor(rect.x * scale))) - image.left,
        (std::max)(image.top, static_cast<int>(std::floor(rect.y * scale))) - image.top,
        (std::min)(image.right, static_cast<int>(std::ceil((rect.x + rect.width) * scale))) - image.left,
        (std::min)(image.bottom, static_cast<int>(std::ceil((rect.y + rect.height) * scale))) - image.top
    };
    return clipped.empty() ? PixelRect{} : clipped;
}

inline std::optional<Placement> fit(int width, int height, int clientWidth, int clientHeight,
                                    unsigned dpi, DipRect viewport, DipRect hud, DipRect chrome) noexcept {
    if (width <= 0 || height <= 0 || clientWidth <= 0 || clientHeight <= 0 ||
        !dpi || dpi > 960 || !viewport.valid() || viewport.width < 1 || viewport.height < 1 ||
        !hud.valid() || !chrome.valid()) return std::nullopt;

    const double scale = static_cast<double>(dpi) / 96.0;
    const auto px = [scale](double value) { return static_cast<int>(std::round(value * scale)); };
    // The parent can shrink before Chromium's ResizeObserver sends the next
    // bounds. Fit to the remaining viewport to preserve the aspect ratio.
    if (px(viewport.x + viewport.width) > clientWidth) viewport.width = clientWidth / scale - viewport.x;
    if (px(viewport.y + viewport.height) > clientHeight) viewport.height = clientHeight / scale - viewport.y;
    if (viewport.width <= 0 || viewport.height <= 0) return std::nullopt;

    // Match src/renderer/pointer.mjs::mapPoint. Fit in CSS coordinates and
    // round both edges once, avoiding a half-DIP shift at 125% or 150%.
    const double zoom = (std::min)(viewport.width / width, viewport.height / height);
    const double left = viewport.x + (viewport.width - width * zoom) / 2.0;
    const double top = viewport.y + (viewport.height - height * zoom) / 2.0;
    PixelRect image{
        (std::max)(0, px(left)), (std::max)(0, px(top)),
        (std::min)(clientWidth, px(left + width * zoom)),
        (std::min)(clientHeight, px(top + height * zoom))
    };
    if (image.empty()) return std::nullopt;
    // Compare the unrounded gap, as in Metal and mapPoint. Rounding both
    // edges first can turn a real gap larger than 2.5 pixels into two pixels.
    const double dw = viewport.width - width * zoom, dh = viewport.height - height * zoom;
    if (px(viewport.x) == 0 && px(viewport.y) == 0 &&
        px(viewport.width) == clientWidth && px(viewport.height) == clientHeight &&
        dw * scale <= 2.5 && dh * scale <= 2.5 &&
        dw <= viewport.width * 0.0025 && dh <= viewport.height * 0.0025) {
        image = {0, 0, clientWidth, clientHeight};
    }
    return Placement{image, exclusion(hud, image, scale), exclusion(chrome, image, scale)};
}

inline std::optional<Placement> initial(int width, int height, int clientWidth, int clientHeight,
                                        unsigned dpi) noexcept {
    if (!dpi) return std::nullopt;
    const double w = clientWidth * 96.0 / dpi;
    const double h = clientHeight * 96.0 / dpi;
    const double bar = h > 52.0 ? 51.0 : 0.0;
    auto placement = fit(width, height, clientWidth, clientHeight, dpi,
                         {0, bar, w, h - bar}, {}, {});
    if (placement) {
        // The first renderer layout follows the first successful Present.
        // Keep the swap chain at its actual drawable size and a nonempty
        // region while leaving the connecting dialog and Cancel accessible.
        const int imageWidth = placement->image.width();
        if (imageWidth > 2) placement->hud = {1, 0, imageWidth - 1, placement->image.height()};
    }
    return placement;
}

} // namespace ur::win::viewer_layout
