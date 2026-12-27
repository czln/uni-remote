// UniVddSetup.cpp
// Standalone SetupAPI CLI for managing the Uni Remote Virtual Display Driver (UniVdd).
// Zero third-party dependencies (no devcon / nefcon).
//
// Usage:
//   UniVddSetup.exe status
//   UniVddSetup.exe install <path-to-UniVdd.inf>
//   UniVddSetup.exe uninstall

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif

#include <windows.h>
#include <cfgmgr32.h>
#include <newdev.h>
#include <setupapi.h>

#include "UniVddProtocol.hpp"

#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <cwctype>
#include <string>
#include <string_view>
#include <vector>

#ifdef _MSC_VER
#pragma comment(lib, "setupapi.lib")
#pragma comment(lib, "newdev.lib")
#pragma comment(lib, "cfgmgr32.lib")
#pragma comment(lib, "advapi32.lib")
#endif

namespace {

// Display class GUID: {4d36e968-e325-11ce-bfc1-08002be10318}
constexpr GUID kDisplayClassGuid = {
    0x4d36e968u,
    0xe325u,
    0x11ceu,
    {0xbfu, 0xc1u, 0x08u, 0x00u, 0x2bu, 0xe1u, 0x03u, 0x18u},
};

class ScopedDevInfo final {
public:
    explicit ScopedDevInfo(HDEVINFO set) noexcept : set_(set) {}
    ~ScopedDevInfo() noexcept {
        if (set_ != INVALID_HANDLE_VALUE) {
            SetupDiDestroyDeviceInfoList(set_);
        }
    }
    ScopedDevInfo(const ScopedDevInfo &) = delete;
    ScopedDevInfo &operator=(const ScopedDevInfo &) = delete;

    HDEVINFO get() const noexcept { return set_; }
    explicit operator bool() const noexcept { return set_ != INVALID_HANDLE_VALUE; }

private:
    HDEVINFO set_ = INVALID_HANDLE_VALUE;
};

class ScopedHandle final {
public:
    explicit ScopedHandle(HANDLE h) noexcept : h_(h) {}
    ~ScopedHandle() noexcept {
        if (h_ != INVALID_HANDLE_VALUE && h_ != nullptr) {
            CloseHandle(h_);
        }
    }
    ScopedHandle(const ScopedHandle &) = delete;
    ScopedHandle &operator=(const ScopedHandle &) = delete;

    HANDLE get() const noexcept { return h_; }
    explicit operator bool() const noexcept { return h_ != INVALID_HANDLE_VALUE && h_ != nullptr; }

private:
    HANDLE h_ = INVALID_HANDLE_VALUE;
};

bool equalsIgnoreCase(std::wstring_view a, std::wstring_view b) noexcept {
    if (a.size() != b.size()) return false;
    for (size_t i = 0; i < a.size(); ++i) {
        if (std::towlower(a[i]) != std::towlower(b[i])) return false;
    }
    return true;
}

bool containsIgnoreCaseAscii(std::string_view haystack, std::string_view needle) noexcept {
    if (needle.empty() || needle.size() > haystack.size()) return false;
    for (size_t i = 0; i + needle.size() <= haystack.size(); ++i) {
        bool match = true;
        for (size_t j = 0; j < needle.size(); ++j) {
            const unsigned char a = static_cast<unsigned char>(haystack[i + j]);
            const unsigned char b = static_cast<unsigned char>(needle[j]);
            const unsigned char la = (a >= 'A' && a <= 'Z') ? static_cast<unsigned char>(a + 32) : a;
            const unsigned char lb = (b >= 'A' && b <= 'Z') ? static_cast<unsigned char>(b + 32) : b;
            if (la != lb) {
                match = false;
                break;
            }
        }
        if (match) return true;
    }
    return false;
}

bool deviceMatchesHardwareId(HDEVINFO devInfo, SP_DEVINFO_DATA &devData, std::wstring_view targetHwId) {
    DWORD regType = 0;
    DWORD requiredBytes = 0;
    SetupDiGetDeviceRegistryPropertyW(
        devInfo, &devData, SPDRP_HARDWAREID, &regType, nullptr, 0, &requiredBytes);
    if (requiredBytes < sizeof(wchar_t)) return false;

    std::vector<wchar_t> buf((requiredBytes / sizeof(wchar_t)) + 2, L'\0');
    if (!SetupDiGetDeviceRegistryPropertyW(
            devInfo,
            &devData,
            SPDRP_HARDWAREID,
            &regType,
            reinterpret_cast<PBYTE>(buf.data()),
            static_cast<DWORD>(buf.size() * sizeof(wchar_t)),
            nullptr)) {
        return false;
    }

    const wchar_t *p = buf.data();
    const wchar_t *end = buf.data() + buf.size();
    while (p < end && *p != L'\0') {
        const size_t len = std::wcslen(p);
        if (equalsIgnoreCase(std::wstring_view(p, len), targetHwId)) {
            return true;
        }
        p += len + 1;
    }
    return false;
}

std::wstring findDeviceInterfacePath() {
    ScopedDevInfo devInfo(SetupDiGetClassDevsW(
        &GUID_DEVINTERFACE_UNIVDD,
        nullptr,
        nullptr,
        DIGCF_PRESENT | DIGCF_DEVICEINTERFACE));
    if (!devInfo) return {};

    SP_DEVICE_INTERFACE_DATA ifaceData{};
    ifaceData.cbSize = sizeof(ifaceData);
    if (!SetupDiEnumDeviceInterfaces(
            devInfo.get(), nullptr, &GUID_DEVINTERFACE_UNIVDD, 0, &ifaceData)) {
        return {};
    }

    DWORD requiredBytes = 0;
    SetupDiGetDeviceInterfaceDetailW(
        devInfo.get(), &ifaceData, nullptr, 0, &requiredBytes, nullptr);
    if (requiredBytes < sizeof(SP_DEVICE_INTERFACE_DETAIL_DATA_W)) return {};

    std::vector<BYTE> detailBuf(requiredBytes, 0);
    auto *detail = reinterpret_cast<PSP_DEVICE_INTERFACE_DETAIL_DATA_W>(detailBuf.data());
    detail->cbSize = sizeof(SP_DEVICE_INTERFACE_DETAIL_DATA_W);

    if (!SetupDiGetDeviceInterfaceDetailW(
            devInfo.get(), &ifaceData, detail, requiredBytes, nullptr, nullptr)) {
        return {};
    }

    return std::wstring(detail->DevicePath);
}

bool probeDeviceInterfaceReady() {
    const std::wstring path = findDeviceInterfacePath();
    if (path.empty()) return false;

    ScopedHandle handle(CreateFileW(
        path.c_str(),
        GENERIC_READ | GENERIC_WRITE,
        FILE_SHARE_READ | FILE_SHARE_WRITE,
        nullptr,
        OPEN_EXISTING,
        FILE_ATTRIBUTE_NORMAL,
        nullptr));
    if (!handle) return false;

    UniVddQueryInfoOut info{};
    DWORD returned = 0;
    if (!DeviceIoControl(
            handle.get(),
            IOCTL_UNIVDD_QUERY_INFO,
            nullptr,
            0,
            &info,
            sizeof(info),
            &returned,
            nullptr)) {
        return false;
    }

    return returned >= sizeof(info) &&
           info.version == UNIVDD_PROTOCOL_VERSION &&
           info.maxMonitors > 0u;
}

struct DriverStatus {
    bool installed = false;
    bool running = false;
    bool interfaceReady = false;
};

DriverStatus queryDriverStatus() {
    DriverStatus st{};

    ScopedDevInfo devInfo(SetupDiGetClassDevsW(
        nullptr, nullptr, nullptr, DIGCF_ALLCLASSES | DIGCF_PRESENT));
    if (devInfo) {
        SP_DEVINFO_DATA devData{};
        devData.cbSize = sizeof(devData);
        for (DWORD idx = 0; SetupDiEnumDeviceInfo(devInfo.get(), idx, &devData); ++idx) {
            if (!deviceMatchesHardwareId(devInfo.get(), devData, UNIVDD_HARDWARE_ID)) {
                continue;
            }
            st.installed = true;
            ULONG devStatus = 0;
            ULONG problemCode = 0;
            if (CM_Get_DevNode_Status(&devStatus, &problemCode, devData.DevInst, 0) == CR_SUCCESS) {
                if ((devStatus & DN_STARTED) != 0u && problemCode == 0u) {
                    st.running = true;
                }
            }
        }
    }

    st.interfaceReady = probeDeviceInterfaceReady();
    return st;
}

void printStatusJson(const DriverStatus &st) {
    std::printf(
        "{\"installed\":%s,\"running\":%s,\"interfaceReady\":%s}\n",
        st.installed ? "true" : "false",
        st.running ? "true" : "false",
        st.interfaceReady ? "true" : "false");
}

bool isProcessElevated() {
    HANDLE token = nullptr;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) {
        return false;
    }
    ScopedHandle tokenGuard(token);

    TOKEN_ELEVATION elevation{};
    DWORD size = 0;
    if (!GetTokenInformation(token, TokenElevation, &elevation, sizeof(elevation), &size)) {
        return false;
    }
    return elevation.TokenIsElevated != 0;
}

int removeAllUniVddDeviceNodes() {
    int removed = 0;
    ScopedDevInfo devInfo(SetupDiGetClassDevsW(nullptr, nullptr, nullptr, DIGCF_ALLCLASSES));
    if (!devInfo) return 0;

    SP_DEVINFO_DATA devData{};
    devData.cbSize = sizeof(devData);
    for (DWORD idx = 0; SetupDiEnumDeviceInfo(devInfo.get(), idx, &devData); ++idx) {
        if (!deviceMatchesHardwareId(devInfo.get(), devData, UNIVDD_HARDWARE_ID)) {
            continue;
        }
        if (SetupDiCallClassInstaller(DIF_REMOVE, devInfo.get(), &devData)) {
            ++removed;
        } else {
            std::fprintf(
                stderr,
                "UniVddSetup: failed to remove device node (err=0x%08lX)\n",
                static_cast<unsigned long>(GetLastError()));
        }
    }
    return removed;
}

bool oemInfMatchesUniVdd(const std::wstring &fullPath) {
    ScopedHandle file(CreateFileW(
        fullPath.c_str(),
        GENERIC_READ,
        FILE_SHARE_READ | FILE_SHARE_WRITE,
        nullptr,
        OPEN_EXISTING,
        FILE_ATTRIBUTE_NORMAL,
        nullptr));
    if (!file) return false;

    std::string raw;
    char chunk[4096];
    DWORD bytesRead = 0;
    while (ReadFile(file.get(), chunk, static_cast<DWORD>(sizeof(chunk)), &bytesRead, nullptr) &&
           bytesRead > 0u) {
        raw.append(chunk, bytesRead);
        if (raw.size() > 2u * 1024u * 1024u) break; // Cap at 2 MiB for safety
    }
    if (raw.empty()) return false;

    // Handle UTF-16LE INF files cleanly by stripping NUL bytes for ASCII substring scan.
    std::string normalized;
    normalized.reserve(raw.size());
    for (char ch : raw) {
        if (ch != '\0') normalized.push_back(ch);
    }

    return containsIgnoreCaseAscii(normalized, "Root\\UniRemote\\UniVdd") &&
           containsIgnoreCaseAscii(normalized, "UniVdd.dll");
}

int uninstallMatchingOemInfs() {
    wchar_t winDir[MAX_PATH]{};
    const UINT len = GetWindowsDirectoryW(winDir, MAX_PATH);
    if (len == 0 || len >= MAX_PATH) return 0;

    std::wstring infDir(winDir, len);
    if (!infDir.empty() && infDir.back() != L'\\') infDir.push_back(L'\\');
    infDir += L"INF\\";

    std::wstring pattern = infDir + L"oem*.inf";
    WIN32_FIND_DATAW fd{};
    HANDLE findHandle = FindFirstFileW(pattern.c_str(), &fd);
    if (findHandle == INVALID_HANDLE_VALUE) return 0;

    std::vector<std::wstring> matches;
    do {
        if ((fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) continue;
        const std::wstring fullPath = infDir + fd.cFileName;
        if (oemInfMatchesUniVdd(fullPath)) {
            matches.emplace_back(fd.cFileName);
        }
    } while (FindNextFileW(findHandle, &fd));
    FindClose(findHandle);

    int removed = 0;
    for (const auto &oemFile : matches) {
        if (SetupUninstallOEMInfW(oemFile.c_str(), SUOI_FORCEDELETE, nullptr)) {
            ++removed;
        } else {
            std::fprintf(
                stderr,
                "UniVddSetup: failed to uninstall %ls (err=0x%08lX)\n",
                oemFile.c_str(),
                static_cast<unsigned long>(GetLastError()));
        }
    }
    return removed;
}

int cmdInstall(const wchar_t *infArg) {
    if (!isProcessElevated()) {
        std::fprintf(stderr, "UniVddSetup: install requires Administrator privileges.\n");
        return 5;
    }

    wchar_t fullInfPath[MAX_PATH]{};
    const DWORD pathLen = GetFullPathNameW(infArg, MAX_PATH, fullInfPath, nullptr);
    if (pathLen == 0 || pathLen >= MAX_PATH) {
        std::fprintf(stderr, "UniVddSetup: invalid INF path.\n");
        return 2;
    }
    const DWORD attrs = GetFileAttributesW(fullInfPath);
    if (attrs == INVALID_FILE_ATTRIBUTES || (attrs & FILE_ATTRIBUTE_DIRECTORY) != 0) {
        std::fprintf(stderr, "UniVddSetup: INF file not found: %ls\n", fullInfPath);
        return 2;
    }

    // Ensure idempotent single root device node: reuse existing one if present,
    // remove any accidental duplicates, or create a fresh node if none exists.
    bool hasExistingNode = false;
    bool createdNewNode = false;
    {
        ScopedDevInfo existing(SetupDiGetClassDevsW(
            nullptr, nullptr, nullptr, DIGCF_ALLCLASSES));
        if (existing) {
            SP_DEVINFO_DATA devData{};
            devData.cbSize = sizeof(devData);
            for (DWORD idx = 0; SetupDiEnumDeviceInfo(existing.get(), idx, &devData); ++idx) {
                if (!deviceMatchesHardwareId(existing.get(), devData, UNIVDD_HARDWARE_ID)) {
                    continue;
                }
                if (!hasExistingNode) {
                    hasExistingNode = true;
                } else {
                    (void)SetupDiCallClassInstaller(DIF_REMOVE, existing.get(), &devData);
                }
            }
        }
    }

    if (!hasExistingNode) {
        ScopedDevInfo devInfo(SetupDiCreateDeviceInfoList(&kDisplayClassGuid, nullptr));
        if (!devInfo) {
            std::fprintf(
                stderr,
                "UniVddSetup: SetupDiCreateDeviceInfoList failed (err=0x%08lX)\n",
                static_cast<unsigned long>(GetLastError()));
            return 1;
        }

        SP_DEVINFO_DATA devData{};
        devData.cbSize = sizeof(devData);
        if (!SetupDiCreateDeviceInfoW(
                devInfo.get(),
                L"Display",
                &kDisplayClassGuid,
                L"Uni Remote Virtual Display Adapter",
                nullptr,
                DICD_GENERATE_ID,
                &devData)) {
            std::fprintf(
                stderr,
                "UniVddSetup: SetupDiCreateDeviceInfoW failed (err=0x%08lX)\n",
                static_cast<unsigned long>(GetLastError()));
            return 1;
        }

        // REG_MULTI_SZ requires double NUL terminator.
        std::vector<wchar_t> hwIdMultiSz(
            UNIVDD_HARDWARE_ID, UNIVDD_HARDWARE_ID + std::wcslen(UNIVDD_HARDWARE_ID));
        hwIdMultiSz.push_back(L'\0');
        hwIdMultiSz.push_back(L'\0');

        if (!SetupDiSetDeviceRegistryPropertyW(
                devInfo.get(),
                &devData,
                SPDRP_HARDWAREID,
                reinterpret_cast<const BYTE *>(hwIdMultiSz.data()),
                static_cast<DWORD>(hwIdMultiSz.size() * sizeof(wchar_t)))) {
            std::fprintf(
                stderr,
                "UniVddSetup: SetupDiSetDeviceRegistryPropertyW(SPDRP_HARDWAREID) failed (err=0x%08lX)\n",
                static_cast<unsigned long>(GetLastError()));
            return 1;
        }

        if (!SetupDiCallClassInstaller(DIF_REGISTERDEVICE, devInfo.get(), &devData)) {
            std::fprintf(
                stderr,
                "UniVddSetup: SetupDiCallClassInstaller(DIF_REGISTERDEVICE) failed (err=0x%08lX)\n",
                static_cast<unsigned long>(GetLastError()));
            return 1;
        }
        createdNewNode = true;
    }

    BOOL rebootRequired = FALSE;
    if (!UpdateDriverForPlugAndPlayDevicesW(
            nullptr,
            UNIVDD_HARDWARE_ID,
            fullInfPath,
            INSTALLFLAG_FORCE,
            &rebootRequired)) {
        const DWORD err = GetLastError();
        std::fprintf(
            stderr,
            "UniVddSetup: UpdateDriverForPlugAndPlayDevicesW failed (err=0x%08lX)\n",
            static_cast<unsigned long>(err));
        if (createdNewNode) {
            (void)removeAllUniVddDeviceNodes();
        }
        return 1;
    }

    // Wait briefly for WUDFHost / IddCx to start and publish GUID_DEVINTERFACE_UNIVDD.
    DriverStatus st{};
    for (int i = 0; i < 30; ++i) {
        st = queryDriverStatus();
        if (st.installed && st.running && st.interfaceReady) break;
        Sleep(100);
    }

    printStatusJson(st);
    return (st.installed && st.running) ? 0 : 1;
}

int cmdUninstall() {
    if (!isProcessElevated()) {
        std::fprintf(stderr, "UniVddSetup: uninstall requires Administrator privileges.\n");
        return 5;
    }

    const int removedDevices = removeAllUniVddDeviceNodes();
    const int removedInfs = uninstallMatchingOemInfs();
    std::printf(
        "{\"uninstalled\":true,\"removedDevices\":%d,\"removedInfs\":%d}\n",
        removedDevices,
        removedInfs);
    return 0;
}

void printUsage() {
    std::fprintf(
        stderr,
        "Usage:\n"
        "  UniVddSetup.exe status\n"
        "  UniVddSetup.exe install <path-to-UniVdd.inf>\n"
        "  UniVddSetup.exe uninstall\n");
}

} // namespace

int wmain(int argc, wchar_t *argv[]) {
    if (argc < 2) {
        printUsage();
        return 2;
    }

    const std::wstring_view cmd(argv[1]);
    if (equalsIgnoreCase(cmd, L"status")) {
        printStatusJson(queryDriverStatus());
        return 0;
    }
    if (equalsIgnoreCase(cmd, L"install")) {
        if (argc < 3) {
            printUsage();
            return 2;
        }
        return cmdInstall(argv[2]);
    }
    if (equalsIgnoreCase(cmd, L"uninstall")) {
        return cmdUninstall();
    }

    printUsage();
    return 2;
}
