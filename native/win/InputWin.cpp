#include "InputWin.hpp"
#include "DesktopStateWin.hpp"

#include <bitset>
#include <map>

namespace ur::win {

namespace {

class ScopedSrwExclusive final {
public:
    explicit ScopedSrwExclusive(SRWLOCK &lock) noexcept : lock_(lock) {
        AcquireSRWLockExclusive(&lock_);
    }
    ~ScopedSrwExclusive() {
        ReleaseSRWLockExclusive(&lock_);
    }

    ScopedSrwExclusive(const ScopedSrwExclusive &) = delete;
    ScopedSrwExclusive &operator=(const ScopedSrwExclusive &) = delete;

private:
    SRWLOCK &lock_;
};

class ScopedSrwShared final {
public:
    explicit ScopedSrwShared(SRWLOCK &lock) noexcept : lock_(lock) {
        AcquireSRWLockShared(&lock_);
    }
    ~ScopedSrwShared() {
        ReleaseSRWLockShared(&lock_);
    }

    ScopedSrwShared(const ScopedSrwShared &) = delete;
    ScopedSrwShared &operator=(const ScopedSrwShared &) = delete;

private:
    SRWLOCK &lock_;
};

} // namespace

// This state lives only as long as the session's worker. Check the exact
// desktop name after the thread switch: the console can change between a
// JavaScript desktop probe and delivery, and more than one non-default
// desktop can have the same public state code.
struct InputWin::PressedControls {
    static constexpr size_t kLeft = 512, kRight = 513, kMiddle = 514;
    static constexpr size_t kCount = 515;
    std::map<std::wstring, std::bitset<kCount>> byDesktop;
};

InputWin &InputWin::instance() noexcept {
    // Intentional immortal singleton so DLL_PROCESS_DETACH never blocks on thread teardown under LoaderLock.
    // Callers invoke shutdown() explicitly via ur_win_input_shutdown().
    static InputWin *sInstance = new InputWin();
    return *sInstance;
}

bool InputWin::initialized() const noexcept {
    ScopedSrwShared guard(callLock_);
    return running_ && thread_ != nullptr;
}

bool InputWin::init() noexcept {
    ScopedSrwExclusive guard(callLock_);
    if (running_ && thread_ != nullptr) {
        return true;
    }

    {
        ScopedSrwExclusive qGuard(queueLock_);
        stopRequested_ = false;
        pending_ = nullptr;
    }

    HANDLE hThread = CreateThread(nullptr, 0, &InputWin::threadProc, this, 0, nullptr);
    if (!hThread) {
        return false;
    }

    thread_ = hThread;
    running_ = true;
    return true;
}

int32_t InputWin::send(int32_t kind, int32_t p1, int32_t p2, int32_t p3, uint32_t flags, const LoginApproval *login) noexcept {
    ScopedSrwExclusive guard(callLock_);
    if (!running_ || !thread_) {
        return -1;
    }
    if (kind != kKindMouse && kind != kKindKey) {
        return 0;
    }

    Request req{};
    req.login = login;
    req.kind = kind;
    req.p1 = p1;
    req.p2 = p2;
    req.p3 = p3;
    req.flags = flags;
    req.result = -1;
    req.done = false;

    {
        ScopedSrwExclusive qGuard(queueLock_);
        if (stopRequested_) {
            return -1;
        }
        pending_ = &req;
        WakeConditionVariable(&reqCv_);
        while (!req.done && !stopRequested_) {
            (void)SleepConditionVariableSRW(&doneCv_, &queueLock_, INFINITE, 0);
        }
        if (pending_ == &req) {
            pending_ = nullptr;
        }
    }

    return req.done ? req.result : -1;
}

void InputWin::shutdown() noexcept {
    ScopedSrwExclusive guard(callLock_);
    if (!running_ && !thread_) {
        return;
    }

    {
        ScopedSrwExclusive qGuard(queueLock_);
        stopRequested_ = true;
        WakeAllConditionVariable(&reqCv_);
    }

    HANDLE hThread = thread_;
    thread_ = nullptr;
    running_ = false;

    if (hThread) {
        (void)WaitForSingleObject(hThread, INFINITE);
        CloseHandle(hThread);
    }

    {
        ScopedSrwExclusive qGuard(queueLock_);
        pending_ = nullptr;
        stopRequested_ = false;
    }
}

DWORD WINAPI InputWin::threadProc(LPVOID param) noexcept {
    auto *self = static_cast<InputWin *>(param);
    if (self) {
        self->runLoop();
    }
    return 0;
}

void InputWin::runLoop() noexcept {
    // Pure Win32 thread: NEVER initialize COM, create an HWND, or install hooks,
    // ensuring SetThreadDesktop() cannot fail with ERROR_BUSY (170).
    HDESK initialDesktop = GetThreadDesktop(GetCurrentThreadId());
    HDESK attachedDesktop = nullptr;
    const bool asSystem = isRunningAsSystem();
    PressedControls pressed;

    for (;;) {
        Request *req = nullptr;
        Request localCopy{};
        {
            ScopedSrwExclusive qGuard(queueLock_);
            while (!stopRequested_ && pending_ == nullptr) {
                (void)SleepConditionVariableSRW(&reqCv_, &queueLock_, INFINITE, 0);
            }
            if (stopRequested_) {
                if (pending_ != nullptr) {
                    pending_->result = -1;
                    pending_->done = true;
                    pending_ = nullptr;
                    WakeAllConditionVariable(&doneCv_);
                }
                break;
            }
            req = pending_;
            localCopy = *req;
        }

        const int32_t res = executeOnWorker(localCopy, initialDesktop, attachedDesktop, asSystem, pressed);

        {
            ScopedSrwExclusive qGuard(queueLock_);
            if (req != nullptr) {
                req->result = res;
                req->done = true;
            }
            if (pending_ == req) {
                pending_ = nullptr;
            }
            WakeAllConditionVariable(&doneCv_);
        }
    }

    restoreInitialDesktop(initialDesktop, attachedDesktop);
}

int32_t InputWin::executeOnWorker(const Request &req,
                                  HDESK initialDesktop,
                                  HDESK &attachedDesktop,
                                  bool asSystem,
                                  PressedControls &pressed) noexcept {
    // A normal host (including UAC mode) still cannot submit locked input.
    // A login endpoint carries its own confirmation and WTS logon identity.
    if (req.login) {
        if (!asSystem || !req.login->permitted(false) ||
            !attachLockedTarget(attachedDesktop, req.login->target)) return -1;
    } else if (!isConsoleSessionUnlocked()) {
        if (attachedDesktop != nullptr) {
            restoreInitialDesktop(initialDesktop, attachedDesktop);
        }
        return -1;
    }

    if (asSystem && !req.login) {
        if (!switchThreadToActiveInputDesktop(attachedDesktop, /*requireUnlocked=*/true)) {
            return isConsoleSessionUnlocked() ? 0 : -1;
        }
    }

    INPUT input{};
    size_t control = PressedControls::kCount;
    bool up = false;
    if (req.kind == kKindMouse) {
        if (req.flags & (MOUSEEVENTF_LEFTDOWN | MOUSEEVENTF_LEFTUP)) control = PressedControls::kLeft;
        else if (req.flags & (MOUSEEVENTF_RIGHTDOWN | MOUSEEVENTF_RIGHTUP)) control = PressedControls::kRight;
        else if (req.flags & (MOUSEEVENTF_MIDDLEDOWN | MOUSEEVENTF_MIDDLEUP)) control = PressedControls::kMiddle;
        up = (req.flags & (MOUSEEVENTF_LEFTUP | MOUSEEVENTF_RIGHTUP | MOUSEEVENTF_MIDDLEUP)) != 0;
        input.type = INPUT_MOUSE;
        input.mi.dx = static_cast<LONG>(req.p1);
        input.mi.dy = static_cast<LONG>(req.p2);
        input.mi.mouseData = static_cast<DWORD>(req.p3);
        input.mi.dwFlags = static_cast<DWORD>(req.flags);
        input.mi.time = 0;
        input.mi.dwExtraInfo = 0;
    } else if (req.kind == kKindKey) {
        control = (static_cast<uint32_t>(req.p2) & 0xffu) +
                  ((req.flags & KEYEVENTF_EXTENDEDKEY) ? 256u : 0u);
        up = (req.flags & KEYEVENTF_KEYUP) != 0;
        input.type = INPUT_KEYBOARD;
        input.ki.wVk = static_cast<WORD>(static_cast<uint32_t>(req.p1) & 0xFFFFu);
        input.ki.wScan = static_cast<WORD>(static_cast<uint32_t>(req.p2) & 0xFFFFu);
        input.ki.dwFlags = static_cast<DWORD>(req.flags);
        input.ki.time = 0;
        input.ki.dwExtraInfo = 0;
    } else {
        return 0;
    }

    auto owner = pressed.byDesktop.end();
    if (control < PressedControls::kCount) {
        std::wstring name;
        if (!queryDesktopName(GetThreadDesktop(GetCurrentThreadId()), name)) return 0;
        if (up) {
            owner = pressed.byDesktop.find(name);
            if (owner == pressed.byDesktop.end() || !owner->second.test(control)) return 0;
        } else {
            owner = pressed.byDesktop.try_emplace(name).first;
        }
    }
    if (req.login && !req.login->permitted(true)) return -1;
    SetLastError(0);
    const UINT sent = SendInput(1u, &input, static_cast<int>(sizeof(input)));
    if (owner != pressed.byDesktop.end()) {
        if (sent == 1u) owner->second.set(control, !up);
        if (owner->second.none()) pressed.byDesktop.erase(owner);
    }
    if (sent == 1u) {
        return 1;
    }
    if (!isConsoleSessionUnlocked()) {
        return -1;
    }
    return 0;
}

} // namespace ur::win
