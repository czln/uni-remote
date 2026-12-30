#pragma once
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>

#include <cstdint>

namespace ur::win {
struct LoginApproval;

// Dedicated windowless pure-Win32 input injection thread (zero HWND / hooks / COM)
// so SetThreadDesktop() never fails with ERROR_BUSY (170) when following WinSta0\Winlogon
// during UAC in SYSTEM Service Mode.
class InputWin final {
public:
    static constexpr int32_t kKindMouse = 1;
    static constexpr int32_t kKindKey = 2;

    static InputWin &instance() noexcept;

    bool init() noexcept;
    // kind:
    //   1 = mouse (p1=dx, p2=dy, p3=mouseData, flags=dwFlags)
    //   2 = key   (p1=wVk, p2=wScan, p3=0, flags=dwFlags)
    // Returns:
    //    1 = sent
    //    0 = dropped / blocked (e.g. UIPI, invalid kind, non-system UAC)
    //   -1 = locked or not initialized
    int32_t send(int32_t kind, int32_t p1, int32_t p2, int32_t p3, uint32_t flags, const LoginApproval *login = nullptr) noexcept;
    void shutdown() noexcept;
    bool initialized() const noexcept;

private:
    struct PressedControls;
    struct Request {
        const LoginApproval *login = nullptr; // synchronous, never retained by the worker
        int32_t kind = 0;
        int32_t p1 = 0;
        int32_t p2 = 0;
        int32_t p3 = 0;
        uint32_t flags = 0;
        int32_t result = -1;
        bool done = false;
    };

    InputWin() = default;
    ~InputWin() = default;

    InputWin(const InputWin &) = delete;
    InputWin &operator=(const InputWin &) = delete;

    static DWORD WINAPI threadProc(LPVOID param) noexcept;
    void runLoop() noexcept;
    int32_t executeOnWorker(const Request &req,
                            HDESK initialDesktop,
                            HDESK &attachedDesktop,
                            bool asSystem,
                            PressedControls &pressed) noexcept;

    mutable SRWLOCK callLock_ = SRWLOCK_INIT;
    SRWLOCK queueLock_ = SRWLOCK_INIT;
    CONDITION_VARIABLE reqCv_ = CONDITION_VARIABLE_INIT;
    CONDITION_VARIABLE doneCv_ = CONDITION_VARIABLE_INIT;

    HANDLE thread_ = nullptr;
    bool running_ = false;
    bool stopRequested_ = false;
    Request *pending_ = nullptr;
};

} // namespace ur::win
