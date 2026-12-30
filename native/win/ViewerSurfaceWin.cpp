#include "ViewerSurfaceWin.hpp"
#include "ViewerLayout.hpp"

#include <commctrl.h>
#include <atomic>
#include <mutex>
#include <utility>

namespace ur::win {
namespace {

using namespace viewer_layout;
constexpr wchar_t className[] = L"UniRemote.D3D11Viewer";
constexpr UINT refreshSurface = WM_APP + 0x143;
constexpr UINT disposeSurface = WM_APP + 0x144;

// Observe only our own BrowserWindow. Never replace Chromium's window proc,
// change its styles, or resize the child synchronously inside a parent message.
LRESULT CALLBACK observeParent(HWND window, UINT message, WPARAM wParam, LPARAM lParam,
                               UINT_PTR id, DWORD_PTR) {
    if (message == WM_NCDESTROY) {
        RemoveWindowSubclass(window, observeParent, id);
    } else if (message == WM_WINDOWPOSCHANGED || message == WM_DPICHANGED ||
               message == WM_DISPLAYCHANGE || message == WM_SHOWWINDOW) {
        const auto child = reinterpret_cast<HWND>(id);
        PostMessageW(child, refreshSurface, message == WM_DISPLAYCHANGE || message == WM_SHOWWINDOW, 0);
    }
    return DefSubclassProc(window, message, wParam, lParam);
}

bool applyRegion(HWND window, const Placement &p) noexcept {
    if (p.hud.empty() && p.chrome.empty()) return SetWindowRgn(window, nullptr, TRUE) != 0;

    HRGN region = CreateRectRgn(0, 0, p.image.width(), p.image.height());
    if (!region) return false;
    for (const auto &r : {p.hud, p.chrome}) {
        if (r.empty()) continue;
        HRGN cutout = CreateRectRgn(r.left, r.top, r.right, r.bottom);
        const bool ok = cutout && CombineRgn(region, region, cutout, RGN_DIFF) != ERROR;
        if (cutout) DeleteObject(cutout);
        if (!ok) {
            DeleteObject(region);
            return false;
        }
    }
    // Ownership of the final HRGN transfers to the window only on success.
    if (SetWindowRgn(window, region, TRUE)) return true;
    DeleteObject(region);
    return false;
}

} // namespace

struct ViewerSurfaceWin::State {
    HWND parent = nullptr;
    HINSTANCE module = nullptr;
    DWORD threadId = 0;
    int videoWidth = 0, videoHeight = 0;
    DipRect viewport{}, hud{}, chrome{};
    std::optional<Placement> placement;
    HMONITOR monitor = nullptr;
    unsigned dpi = 0;
    bool minimized = false;

    // Win32 can destroy a child independently while tearing down its parent.
    // Keep no lock held across calls to USER32, GDI or DXGI.
    std::atomic<HWND> child{nullptr};
    std::mutex snapshotLock;
    SurfaceSize snapshot{};

    void publish(int w, int h) noexcept {
        std::lock_guard lock(snapshotLock);
        snapshot = {static_cast<uint32_t>(w), static_cast<uint32_t>(h), snapshot.revision + 1};
    }

    bool refresh(bool force) noexcept {
        const HWND window = child.load();
        RECT client{};
        if (!window || !GetClientRect(parent, &client)) return false;
        // A minimized Electron window can have an empty client rect even on
        // initial connection. Keep the latest texture, defer Present until
        // restore, and invalidate it even if the restored bounds are unchanged.
        if (IsIconic(parent)) {
            if (!minimized) publish(0, 0);
            minimized = true;
            return true;
        }
        const auto screen = MonitorFromWindow(parent, MONITOR_DEFAULTTONEAREST);
        const auto scaleDpi = GetDpiForWindow(parent);

        const int width = static_cast<int>(client.right);
        const int height = static_cast<int>(client.bottom);
        const auto next = viewport.width > 0
            ? fit(videoWidth, videoHeight, width, height, scaleDpi, viewport, hud, chrome)
            : initial(videoWidth, videoHeight, width, height, scaleDpi);
        if (!next) return false;
        const bool changed = placement != next;
        if (!changed && !force && !minimized && dpi == scaleDpi && monitor == screen) return true;

        const auto &image = next->image;
        if (changed) {
            if (!applyRegion(window, *next) || child.load() != window) return false;
            if (!SetWindowPos(window, HWND_TOP, image.left, image.top, image.width(), image.height(),
                              SWP_NOACTIVATE | SWP_NOOWNERZORDER | SWP_NOCOPYBITS | SWP_SHOWWINDOW) ||
                child.load() != window) return false;
        }
        placement = next;
        monitor = screen;
        dpi = scaleDpi;
        minimized = false;
        publish(image.width(), image.height());
        return true;
    }

    static LRESULT CALLBACK windowProc(HWND window, UINT message, WPARAM wParam, LPARAM lParam) {
        switch (message) {
        case WM_NCHITTEST:
            return HTTRANSPARENT;
        case WM_MOUSEACTIVATE:
            return MA_NOACTIVATE;
        case WM_ERASEBKGND:
            return TRUE; // Only DXGI paints this surface.
        case WM_PAINT: {
            PAINTSTRUCT paint{};
            BeginPaint(window, &paint);
            EndPaint(window, &paint);
            return 0;
        }
        case refreshSurface:
        case disposeSurface:
        case WM_NCDESTROY: {
            auto *owner = reinterpret_cast<std::shared_ptr<State> *>(GetWindowLongPtrW(window, GWLP_USERDATA));
            if (!owner) break;
            // Hold a reference through any nested window destruction.
            const auto state = *owner;
            if (message == refreshSurface) {
                state->refresh(wParam != 0);
                return 0;
            }
            if (message == disposeSurface) {
                if (reinterpret_cast<WPARAM>(state.get()) == wParam) {
                    DestroyWindow(window);
                    UnregisterClassW(className, state->module);
                }
                return 0;
            }
            SetWindowLongPtrW(window, GWLP_USERDATA, 0);
            delete owner;
            state->child.store(nullptr);
            RemoveWindowSubclass(state->parent, observeParent, reinterpret_cast<UINT_PTR>(window));
            state->publish(0, 0);
            break;
        }
        }
        return DefWindowProcW(window, message, wParam, lParam);
    }
};

ViewerSurfaceWin::~ViewerSurfaceWin() {
    close();
}

bool ViewerSurfaceWin::open(uint64_t parent, int videoWidth, int videoHeight) noexcept {
    if (state_ || !parent || videoWidth <= 0 || videoHeight <= 0) return false;
    const auto target = reinterpret_cast<HWND>(static_cast<uintptr_t>(parent));
    DWORD processId = 0;
    const DWORD threadId = GetWindowThreadProcessId(target, &processId);
    if (threadId != GetCurrentThreadId() || processId != GetCurrentProcessId()) return false;

    std::shared_ptr<State> state;
    std::unique_ptr<std::shared_ptr<State>> owner;
    try {
        state = std::make_shared<State>();
        owner = std::make_unique<std::shared_ptr<State>>(state);
    } catch (...) {
        return false;
    }
    state->parent = target;
    state->threadId = threadId;
    state->videoWidth = videoWidth;
    state->videoHeight = videoHeight;
    if (!GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                            className, &state->module)) return false;
    WNDCLASSEXW wc{};
    wc.cbSize = sizeof(wc);
    wc.lpfnWndProc = State::windowProc;
    wc.hInstance = state->module;
    wc.lpszClassName = className;
    if (!RegisterClassExW(&wc) &&
        (GetLastError() != ERROR_CLASS_ALREADY_EXISTS ||
         !GetClassInfoExW(state->module, className, &wc) || wc.lpfnWndProc != State::windowProc)) return false;

    // A disabled child passes input through to the parent. In particular the
    // Chromium renderer retains DOM pointer capture, keyboard focus and wheel.
    const HWND window = CreateWindowExW(WS_EX_NOACTIVATE | WS_EX_NOPARENTNOTIFY | WS_EX_TRANSPARENT,
                                        className, L"", WS_CHILD | WS_DISABLED | WS_CLIPSIBLINGS,
                                        0, 0, 1, 1, target, nullptr, state->module, nullptr);
    if (window) {
        SetLastError(ERROR_SUCCESS);
        const auto previous = SetWindowLongPtrW(window, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(owner.get()));
        if (previous != 0 || GetLastError() == ERROR_SUCCESS) {
            (void)owner.release(); // WM_NCDESTROY releases the window's reference.
            state->child.store(window);
            if (SetWindowSubclass(target, observeParent, reinterpret_cast<UINT_PTR>(window), 0) &&
                state->refresh(true)) {
                state_ = std::move(state);
                return true;
            }
        }
        if (owner || state->child.load()) DestroyWindow(window);
    }
    UnregisterClassW(className, state->module);
    return false;
}

void ViewerSurfaceWin::close() noexcept {
    const auto state = std::move(state_);
    if (!state) return;
    if (const auto window = state->child.load()) {
        if (state->threadId != GetCurrentThreadId()) {
            // Defensive fallback during process cleanup. A stale handle must
            // never result in a WM_CLOSE to a different window.
            PostMessageW(window, disposeSurface, reinterpret_cast<WPARAM>(state.get()), 0);
            return;
        }
        DestroyWindow(window);
    }
    UnregisterClassW(className, state->module);
}

HWND ViewerSurfaceWin::handle() const noexcept {
    return state_ ? state_->child.load() : nullptr;
}

SurfaceSize ViewerSurfaceWin::size() const noexcept {
    if (!state_) return {};
    std::lock_guard lock(state_->snapshotLock);
    return state_->snapshot;
}

bool ViewerSurfaceWin::loginSurfaceReady(bool forControl) const noexcept {
    const auto state = state_;
    if (!state || state->threadId != GetCurrentThreadId()) return false;
    const auto window = state->child.load();
    const auto parent = state->parent;
    if (!window || !IsWindowVisible(window) || GetAncestor(window, GA_ROOT) != parent ||
        IsIconic(parent) || state->minimized || !state->placement) return false;
    const auto &image = state->placement->image;
    if (image.width() < 16 || image.height() < 16) return false;
    if (!forControl) return true;
    // Cover the gap between the first successful Present and the renderer
    // making room for the preview. Never allow input through a masked frame.
    if (GetForegroundWindow() != parent || state->viewport.y < 40 ||
        !state->placement->hud.empty() || !state->placement->chrome.empty()) return false;
    RECT actual{}, client{};
    if (!GetClientRect(parent, &client) || !GetWindowRect(window, &actual) ||
        !MonitorFromRect(&actual, MONITOR_DEFAULTTONULL)) return false;
    POINT origin{actual.left, actual.top};
    return ScreenToClient(parent, &origin) && origin.x == image.left && origin.y == image.top &&
        image.right <= client.right && image.bottom <= client.bottom &&
        actual.right - actual.left == image.width() && actual.bottom - actual.top == image.height();
}

void ViewerSurfaceWin::layout(double x, double y, double w, double h,
                              double hx, double hy, double hw, double hh,
                              double cx, double cy, double cw, double ch) noexcept {
    const auto state = state_;
    if (!state || state->threadId != GetCurrentThreadId()) return;
    const DipRect view{x, y, w, h}, hud{hx, hy, hw, hh}, chrome{cx, cy, cw, ch};
    if (!view.valid() || w < 1 || h < 1 || !hud.valid() || !chrome.valid()) return;
    state->viewport = view;
    state->hud = hud;
    state->chrome = chrome;
    state->refresh(false);
}

void ViewerSurfaceWin::joinWorker(std::thread &worker) {
    if (!worker.joinable() || worker.get_id() == std::this_thread::get_id()) return;
    // DXGI may synchronously send messages to the HWND owner during Present,
    // resizing or swap-chain teardown. Take the join handle before the first
    // reentrancy point and service only such sent messages, never dequeue
    // input, timers, posted application callbacks, or WM_QUIT.
    auto joining = std::move(worker);
    const HANDLE handle = joining.native_handle();
    for (;;) {
        const DWORD result = MsgWaitForMultipleObjectsEx(1, &handle, INFINITE,
                                                         QS_SENDMESSAGE, MWMO_INPUTAVAILABLE);
        if (result == WAIT_OBJECT_0) break;
        MSG ignored{};
        PeekMessageW(&ignored, nullptr, 0, 0, PM_NOREMOVE | PM_QS_SENDMESSAGE | PM_NOYIELD);
        if (result == WAIT_FAILED && WaitForSingleObject(handle, 1) != WAIT_TIMEOUT) break;
    }
    joining.join();
}

} // namespace ur::win
