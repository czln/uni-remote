#include "DesktopStateWin.hpp"

#include <wtsapi32.h>

#include <cwchar>
#include <vector>

namespace ur::win {

namespace {

bool computeIsRunningAsSystem() noexcept {
    HANDLE token = nullptr;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token) || !token) {
        return false;
    }

    DWORD needed = 0;
    (void)GetTokenInformation(token, TokenUser, nullptr, 0, &needed);
    if (needed == 0 || needed > 65536u) {
        CloseHandle(token);
        return false;
    }

    std::vector<uint8_t> buf(needed);
    if (!GetTokenInformation(token, TokenUser, buf.data(), needed, &needed)) {
        CloseHandle(token);
        return false;
    }
    CloseHandle(token);

    const auto *tokenUser = reinterpret_cast<const TOKEN_USER *>(buf.data());
    if (!tokenUser || !tokenUser->User.Sid) {
        return false;
    }
    return IsWellKnownSid(tokenUser->User.Sid, WinLocalSystemSid) != FALSE;
}

HDESK openActiveInputDesktopForSwitch() noexcept {
    HDESK hDesk = OpenInputDesktop(0, FALSE, GENERIC_ALL);
    if (!hDesk) {
        constexpr ACCESS_MASK kSwitchAccess =
            DESKTOP_READOBJECTS | DESKTOP_WRITEOBJECTS | DESKTOP_SWITCHDESKTOP;
        hDesk = OpenInputDesktop(0, FALSE, kSwitchAccess);
    }
    return hDesk;
}

} // namespace

bool isRunningAsSystem() noexcept {
    static const bool cached = computeIsRunningAsSystem();
    return cached;
}

bool isConsoleSessionUnlocked() noexcept {
    LPWSTR rawBuf = nullptr;
    DWORD bytes = 0;
    if (!WTSQuerySessionInformationW(
            WTS_CURRENT_SERVER_HANDLE,
            WTS_CURRENT_SESSION,
            WTSSessionInfoEx,
            &rawBuf,
            &bytes) ||
        !rawBuf) {
        return false;
    }

    bool unlocked = false;
    if (bytes >= sizeof(WTSINFOEXW)) {
        const auto *info = reinterpret_cast<const WTSINFOEXW *>(rawBuf);
        if (info->Level == 1u) {
            const WTSINFOEX_LEVEL1_W &lvl1 = info->Data.WTSInfoExLevel1;
            // Verified on Win8+/Win11 26H2: WTS_SESSIONSTATE_UNLOCK == 1, LOCK == 0, UNKNOWN == -1.
            unlocked = (lvl1.SessionState == WTSActive) &&
                       (lvl1.SessionFlags == static_cast<LONG>(WTS_SESSIONSTATE_UNLOCK));
        }
    }

    WTSFreeMemory(rawBuf);
    return unlocked;
}

static bool loginDesktop(HDESK desktop) noexcept {
    wchar_t name[32]{};
    DWORD size = 0;
    return desktop && GetUserObjectInformationW(desktop, UOI_NAME, name, sizeof(name), &size) &&
           size <= sizeof(name) && _wcsicmp(name, L"Winlogon") == 0;
}

namespace {
struct LockedConsole {
    DWORD session;
    LONGLONG logon;
};

LockedConsole lockedConsole() noexcept {
    DWORD session = 0;
    if (!isRunningAsSystem() || !ProcessIdToSessionId(GetCurrentProcessId(), &session) ||
        !session || session == 0xffffffffu || session != WTSGetActiveConsoleSessionId()) return {};
    LPWSTR data = nullptr;
    DWORD size = 0;
    if (!WTSQuerySessionInformationW(WTS_CURRENT_SERVER_HANDLE, session, WTSSessionInfoEx, &data, &size) ||
        !data) return {};
    LONGLONG logon = 0;
    if (size >= sizeof(WTSINFOEXW)) {
        const auto &info = *reinterpret_cast<const WTSINFOEXW *>(data);
        const auto &s = info.Data.WTSInfoExLevel1;
        if (info.Level == 1u && s.SessionId == session && s.SessionState == WTSActive &&
            s.SessionFlags == static_cast<LONG>(WTS_SESSIONSTATE_LOCK) && s.UserName[0])
            logon = s.LogonTime.QuadPart;
    }
    WTSFreeMemory(data);
    if (!logon || session != WTSGetActiveConsoleSessionId()) return {};
    return {session, logon};
}
} // namespace

bool hasLockedConsole() noexcept {
    return lockedConsole().session != 0;
}

LockTarget lockedTarget(bool requireCurrentThread) noexcept {
    const auto [session, logon] = lockedConsole();
    if (!session || (requireCurrentThread && !loginDesktop(GetThreadDesktop(GetCurrentThreadId())))) return {};
    HDESK active = OpenInputDesktop(0, FALSE, DESKTOP_READOBJECTS);
    if (!active) return {};
    const bool match = loginDesktop(active);
    CloseDesktop(active);
    if (!match || session != WTSGetActiveConsoleSessionId()) return {};
    DEVMODEW mode{};
    mode.dmSize = sizeof(mode);
    if (EnumDisplaySettingsW(nullptr, ENUM_CURRENT_SETTINGS, &mode) &&
        mode.dmPelsWidth && mode.dmPelsHeight)
        return {session, logon, static_cast<int>(mode.dmPelsWidth), static_cast<int>(mode.dmPelsHeight)};
    // Some drivers temporarily lose ENUM_CURRENT_SETTINGS on Winlogon.
    // Use physical primary geometry only, never coordinates from a viewer.
    const auto previous = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    if (!previous) return {};
    const int width = GetSystemMetrics(SM_CXSCREEN), height = GetSystemMetrics(SM_CYSCREEN);
    SetThreadDpiAwarenessContext(previous);
    if (width <= 0 || height <= 0) return {};
    return {session, logon, width, height};
}

bool attachLockedTarget(HDESK &attached, const LockTarget &target) noexcept {
    if (!target || lockedTarget() != target) return false;
    if (!loginDesktop(GetThreadDesktop(GetCurrentThreadId()))) {
        HDESK next = OpenInputDesktop(0, FALSE, DESKTOP_READOBJECTS | DESKTOP_WRITEOBJECTS | DESKTOP_SWITCHDESKTOP);
        if (!next) return false;
        if (!loginDesktop(next) || !SetThreadDesktop(next)) { CloseDesktop(next); return false; }
        if (attached && attached != next) CloseDesktop(attached);
        attached = next;
    }
    return lockedTarget(true) == target;
}

bool queryDesktopName(HDESK desktop, std::wstring &outName) noexcept {
    outName.clear();
    if (!desktop) return false;

    wchar_t stackBuf[256]{};
    DWORD needed = 0;
    if (GetUserObjectInformationW(
            desktop,
            UOI_NAME,
            stackBuf,
            static_cast<DWORD>(sizeof(stackBuf) - sizeof(wchar_t)),
            &needed)) {
        stackBuf[255] = L'\0';
        outName.assign(stackBuf);
        return !outName.empty();
    }

    if (GetLastError() != ERROR_INSUFFICIENT_BUFFER || needed == 0 || needed > 65536u) {
        return false;
    }

    const size_t wcharCount = (needed + sizeof(wchar_t) - 1u) / sizeof(wchar_t);
    std::vector<wchar_t> dynBuf(wcharCount + 1u, L'\0');
    if (!GetUserObjectInformationW(
            desktop,
            UOI_NAME,
            dynBuf.data(),
            static_cast<DWORD>(wcharCount * sizeof(wchar_t)),
            &needed)) {
        return false;
    }
    dynBuf.back() = L'\0';
    outName.assign(dynBuf.data());
    return !outName.empty();
}

WinDesktopState probeWinDesktopState() noexcept {
    if (!isConsoleSessionUnlocked()) {
        return WinDesktopState::Locked;
    }

    HDESK hInput = OpenInputDesktop(0, FALSE, DESKTOP_READOBJECTS);
    if (!hInput) {
        const DWORD err = GetLastError();
        if (err == ERROR_ACCESS_DENIED) {
            return WinDesktopState::UacBlocked;
        }
        return WinDesktopState::Normal;
    }

    std::wstring name;
    const bool gotName = queryDesktopName(hInput, name);
    CloseDesktop(hInput);

    if (!gotName || _wcsicmp(name.c_str(), L"Default") == 0) {
        return WinDesktopState::Normal;
    }
    return WinDesktopState::SecureDesktopActive;
}

bool isCurrentThreadOnActiveInputDesktop(WinDesktopState *outState) noexcept {
    if (!isConsoleSessionUnlocked()) {
        if (outState) *outState = WinDesktopState::Locked;
        return false;
    }

    HDESK hInput = OpenInputDesktop(0, FALSE, DESKTOP_READOBJECTS);
    if (!hInput) {
        const DWORD err = GetLastError();
        if (outState) {
            *outState = (err == ERROR_ACCESS_DENIED)
                ? WinDesktopState::UacBlocked
                : WinDesktopState::Normal;
        }
        return false;
    }

    std::wstring inputName;
    const bool gotInput = queryDesktopName(hInput, inputName);
    CloseDesktop(hInput);

    if (outState) {
        if (gotInput && _wcsicmp(inputName.c_str(), L"Default") != 0) {
            *outState = WinDesktopState::SecureDesktopActive;
        } else {
            *outState = WinDesktopState::Normal;
        }
    }

    if (!gotInput) {
        return false;
    }

    HDESK hThread = GetThreadDesktop(GetCurrentThreadId());
    std::wstring threadName;
    if (!queryDesktopName(hThread, threadName)) {
        return false;
    }
    return _wcsicmp(inputName.c_str(), threadName.c_str()) == 0;
}

bool switchThreadToActiveInputDesktop(HDESK &attachedDesktop, bool requireUnlocked) noexcept {
    if (requireUnlocked && !isConsoleSessionUnlocked()) {
        return false;
    }

    HDESK hInput = openActiveInputDesktopForSwitch();
    if (!hInput) {
        return false;
    }

    std::wstring inputName;
    const bool gotInput = queryDesktopName(hInput, inputName);

    std::wstring currentName;
    const bool gotCurrent = queryDesktopName(GetThreadDesktop(GetCurrentThreadId()), currentName);

    if (gotInput && gotCurrent && _wcsicmp(inputName.c_str(), currentName.c_str()) == 0) {
        CloseDesktop(hInput);
        return true;
    }

    if (!SetThreadDesktop(hInput)) {
        CloseDesktop(hInput);
        return false;
    }

    if (attachedDesktop != nullptr && attachedDesktop != hInput) {
        CloseDesktop(attachedDesktop);
    }
    attachedDesktop = hInput;
    return true;
}

void restoreInitialDesktop(HDESK initialDesktop, HDESK &attachedDesktop) noexcept {
    if (attachedDesktop == nullptr) {
        return;
    }
    if (initialDesktop != nullptr && initialDesktop != attachedDesktop) {
        (void)SetThreadDesktop(initialDesktop);
    }
    CloseDesktop(attachedDesktop);
    attachedDesktop = nullptr;
}

} // namespace ur::win
