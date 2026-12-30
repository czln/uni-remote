#pragma once

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>

#include <cstdint>
#include <memory>
#include <thread>

namespace ur::win {

struct SurfaceSize {
    // Zero while minimized. The child handle remains valid until destruction.
    uint32_t width = 0;
    uint32_t height = 0;
    uint64_t revision = 0; // Includes mask and output changes at constant size.
};

// Created, laid out and destroyed on the Electron HWND's UI thread. The
// render thread can read handle() and size() until it is joined before close().
class ViewerSurfaceWin final {
public:
    ViewerSurfaceWin() noexcept = default;
    ~ViewerSurfaceWin();
    ViewerSurfaceWin(const ViewerSurfaceWin &) = delete;
    ViewerSurfaceWin &operator=(const ViewerSurfaceWin &) = delete;

    bool open(uint64_t parent, int videoWidth, int videoHeight) noexcept;
    void close() noexcept;
    HWND handle() const noexcept;
    SurfaceSize size() const noexcept;
    // UI thread only. The initial waiting mask permits a preview transition,
    // but must never qualify the child for a user's input confirmation.
    bool loginSurfaceReady(bool forControl) const noexcept;

    void layout(double x, double y, double w, double h,
                double hx, double hy, double hw, double hh,
                double cx = 0, double cy = 0, double cw = 0, double ch = 0) noexcept;

    // Signal shutdown first. The caller must not hold a lock needed by DXGI.
    static void joinWorker(std::thread &worker);

private:
    struct State;
    std::shared_ptr<State> state_;
};

} // namespace ur::win
