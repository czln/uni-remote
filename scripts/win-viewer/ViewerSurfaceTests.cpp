// Exercise HWND ownership and masking without ever displaying a window.
// All HWNDs belong to this test. Neither input nor focus is requested.
#ifdef NDEBUG
#error "These checks require assertions"
#endif
#include "ViewerSurfaceWin.hpp"

#include <cassert>
#include <cstdio>
#include <thread>

using ur::win::ViewerSurfaceWin;

int main() {
    const HWND parent = CreateWindowExW(WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
        L"STATIC", L"", WS_POPUP | WS_DISABLED | WS_CLIPCHILDREN,
        0, 0, 1280, 720, nullptr, nullptr, nullptr, nullptr);
    assert(parent && !IsWindowVisible(parent) && !IsWindowEnabled(parent));
    const auto owner = reinterpret_cast<uint64_t>(parent);

    // Opening a child over a window owned by another thread must fail.
    std::thread wrongOwner([&] {
        ViewerSurfaceWin other;
        assert(!other.open(owner, 1920, 1080));
    });
    wrongOwner.join();

    ViewerSurfaceWin surface;
    assert(!surface.open(0, 1920, 1080));
    for (int i = 0; i < 2; ++i) {
        assert(surface.open(owner, 1920, 1080));
        assert(!surface.open(owner, 1920, 1080));
        const HWND child = surface.handle();
        assert(child && GetParent(child) == parent);
        assert(!IsWindowVisible(child) && !IsWindowEnabled(child));
        const auto style = GetWindowLongPtrW(child, GWL_EXSTYLE);
        assert((style & WS_EX_NOACTIVATE) && (style & WS_EX_TRANSPARENT));
        const auto initial = surface.size();
        assert(initial.width && initial.height);
        const double dip = 96.0 / GetDpiForWindow(parent);
        surface.layout(0, 0, 1280 * dip, 720 * dip, 60 * dip, 120 * dip,
                       200 * dip, 120 * dip, 0, 0, 1280 * dip, 48 * dip);
        const auto sized = surface.size();
        assert(sized.width == 1280 && sized.height == 720 && sized.revision > initial.revision);
        const HRGN mask = CreateRectRgn(0, 0, 0, 0);
        assert(mask && GetWindowRgn(child, mask) != ERROR);
        assert(!PtInRegion(mask, 120, 160)); // HUD
        assert(!PtInRegion(mask, 900, 25));  // full-screen toolbar
        assert(PtInRegion(mask, 400, 400));
        DeleteObject(mask);
        surface.layout(0, 0, 1280 * dip, 720 * dip, 0, 0, 0, 0);
        assert(surface.size().revision > sized.revision);

        // DXGI can synchronously query the child while the UI joins the
        // render thread. WM_NULL is a no-op sent only to this private HWND.
        std::thread worker([&] {
            DWORD_PTR result = 0;
            assert(SendMessageTimeoutW(child, WM_NULL, 0, 0, SMTO_BLOCK, 3000, &result));
        });
        ViewerSurfaceWin::joinWorker(worker);
        assert(!worker.joinable());
        if (i) {
            assert(DestroyWindow(parent));
            assert(!surface.handle() && !surface.size().width && !surface.size().height);
        }
        surface.close();
        surface.close();
        assert(!IsWindow(child));
    }
    std::puts("PASS hidden video surface, input transparency, mask, UI join and parent teardown");
}
