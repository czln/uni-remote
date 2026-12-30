#pragma once
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>

#include <atomic>
#include <cstdint>
#include <string>

namespace ur::win {

// Wire / C-ABI values for ur_win_desktop_state():
//   0 = Normal              (WinSta0\Default, session unlocked)
//   1 = UacBlocked          (non-service process denied OpenInputDesktop while unlocked)
//   2 = Locked              (console session locked or inactive via WTS)
//   3 = SecureDesktopActive (WinSta0\Winlogon or non-Default desktop while unlocked, e.g. SYSTEM viewing UAC)
enum class WinDesktopState : int32_t {
    Normal = 0,
    UacBlocked = 1,
    Locked = 2,
    SecureDesktopActive = 3,
};

// Returns true iff the current process primary token user SID is NT AUTHORITY\SYSTEM (WinLocalSystemSid).
bool isRunningAsSystem() noexcept;

// Returns true iff the current WTS session is WTSActive and WTS_SESSIONSTATE_UNLOCK (1).
// Returns false on WTS_SESSIONSTATE_LOCK (0), WTS_SESSIONSTATE_UNKNOWN (-1), inactive sessions, or errors.
bool isConsoleSessionUnlocked() noexcept;

// The login endpoint alone may bind to a known locked, signed-in console.
// Unknown WTS state, a logged-off user and UAC do not qualify. A changed
// logon session cannot inherit the previous connection's consent.
struct LockTarget {
    DWORD session = 0;
    LONGLONG logon = 0;
    int width = 0;
    int height = 0;
    bool operator==(const LockTarget&) const = default;
    explicit operator bool() const noexcept { return session && logon && width>0 && height>0; }
};
// A display driver may report no current mode while the panel sleeps.
// Discovery and TLS admission need only a real, signed-in, locked console.
// Video, input and their last-moment rechecks always require lockedTarget().
bool hasLockedConsole() noexcept;
LockTarget lockedTarget(bool requireCurrentThread = false) noexcept;
bool attachLockedTarget(HDESK &attached, const LockTarget &target) noexcept;
struct LoginApproval {
    const LockTarget target;
    std::atomic<bool> detailed{false}, confirmed{false};
    bool permitted(bool worker) const noexcept {
        return target && confirmed.load() && detailed.load() && lockedTarget(worker)==target;
    }
};

// Queries UOI_NAME for a desktop handle (e.g. L"Default", L"Winlogon").
bool queryDesktopName(HDESK desktop, std::wstring &outName) noexcept;

// Probes current process/session desktop state without mutating thread desktop affinity.
WinDesktopState probeWinDesktopState() noexcept;

// Returns true iff the session is unlocked, OpenInputDesktop succeeds, and the active input desktop
// UOI_NAME matches the calling thread's current desktop UOI_NAME. Optionally reports the probed state.
bool isCurrentThreadOnActiveInputDesktop(WinDesktopState *outState = nullptr) noexcept;

// Switches the calling thread to the active input desktop when its name differs from the thread's
// current desktop. When requireUnlocked is true (default), strictly refuses to follow Winlogon if
// isConsoleSessionUnlocked() is false (Lock Screen boundary). On switch, closes any previous
// attachedDesktop AFTER SetThreadDesktop succeeds and stores the new handle in attachedDesktop.
bool switchThreadToActiveInputDesktop(HDESK &attachedDesktop, bool requireUnlocked = true) noexcept;

// Restores initialDesktop (if non-null) and closes attachedDesktop (if non-null).
void restoreInitialDesktop(HDESK initialDesktop, HDESK &attachedDesktop) noexcept;

} // namespace ur::win
