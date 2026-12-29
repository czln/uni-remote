// UniRemoteService.cpp
// Windows Session 0 NT AUTHORITY\SYSTEM Service & CLI for Uni Remote.
//
// Responsibilities:
//   - SCM Service (`--service` or invoked by SCM):
//       Supervises the headless Uni Remote host (`--background-host --service-host`)
//       inside the active interactive console session (WinSta0\Default) using a
//       duplicated SYSTEM primary token, ACL-locked %ProgramData%\Uni Remote
//       environment, Win32 Job Object (KILL_ON_JOB_CLOSE), named manual-reset
//       stop event (`--stop-event=Global\UniRemoteServiceStop_...`), and bounded
//       exponential backoff restarts.
//   - CLI Subcommands (single-line UTF-8 JSON to stdout):
//       UniRemoteService.exe status
//       UniRemoteService.exe install [--electron <exe>] [--app <dir>]
//                                    [--import-from <userDataDir>] [--start]
//       UniRemoteService.exe start   (enable automatic startup)
//       UniRemoteService.exe stop [--export-to <userDataDir>]   (return to manual startup)
//       UniRemoteService.exe uninstall [--export-to <userDataDir>] [--purge]

#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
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

#include "ServiceAcl.hpp"

#include <windows.h>
#include <shlwapi.h>
#include <userenv.h>
#include <winsvc.h>
#include <wtsapi32.h>

#include <algorithm>
#include <atomic>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <cwchar>
#include <cwctype>
#include <iterator>
#include <map>
#include <string>
#include <string_view>
#include <vector>

#ifdef _MSC_VER
#pragma comment(lib, "advapi32.lib")
#pragma comment(lib, "wtsapi32.lib")
#pragma comment(lib, "userenv.lib")
#pragma comment(lib, "shlwapi.lib")
#endif

namespace {

using ur::service::CopyAclMode;
using ur::service::CopyResult;
using ur::service::ScopedSecurityDescriptor;
using ur::service::ScopedWinHandle;
using ur::service::ServicePaths;
using ur::service::ensureDefaultSharingJson;
using ur::service::ensureServiceDirectories;
using ur::service::hardenExistingHostConfigFiles;
using ur::service::joinPath;
using ur::service::makeServicePaths;
using ur::service::parentDirectory;
using ur::service::safeCopyConfigFile;
using ur::service::safeDeleteDirectoryTree;
using ur::service::trimTrailingSeparators;
using ur::service::verifyDirectoryNoReparse;
using ur::service::verifyRegularFileNoReparse;

constexpr wchar_t kServiceName[] = L"UniRemoteService";
constexpr wchar_t kServiceDisplayName[] = L"Uni Remote Host Service";
constexpr wchar_t kServiceDescription[] =
    L"Uni Remote 局域网远程桌面系统服务（支持 UAC 安全桌面）";

constexpr wchar_t kRegistryParentPath[] = L"SOFTWARE\\UniRemote";
constexpr wchar_t kRegistryKeyPath[] = L"SOFTWARE\\UniRemote\\Service";

constexpr wchar_t kValAppDir[] = L"AppDir";
constexpr wchar_t kValElectronExe[] = L"ElectronExe";
constexpr wchar_t kValServiceDataDir[] = L"ServiceDataDir";
constexpr wchar_t kValHostPid[] = L"HostPid";

constexpr wchar_t kStopEventSddl[] = L"D:P(A;;GA;;;SY)(A;;GA;;;BA)";

constexpr DWORD kGracefulStopTimeoutMs = 5000u;
constexpr DWORD kScmTransitionTimeoutMs = 10000u;
constexpr ULONGLONG kBackoffResetUptimeMs = 30000u;
constexpr DWORD kBackoffScheduleMs[] = {1000u, 2000u, 5000u, 10000u};
constexpr uint64_t kMaxServiceLogBytes = 256u * 1024u;

// ---------------------------------------------------------------------------
// RAII Wrappers
// ---------------------------------------------------------------------------

class ScopedScHandle final {
public:
    ScopedScHandle() noexcept = default;
    explicit ScopedScHandle(SC_HANDLE h) noexcept : h_(h) {}
    ~ScopedScHandle() noexcept { reset(); }

    ScopedScHandle(const ScopedScHandle &) = delete;
    ScopedScHandle &operator=(const ScopedScHandle &) = delete;

    void reset(SC_HANDLE next = nullptr) noexcept {
        if (h_ != nullptr) {
            CloseServiceHandle(h_);
        }
        h_ = next;
    }

    SC_HANDLE get() const noexcept { return h_; }
    explicit operator bool() const noexcept { return h_ != nullptr; }

private:
    SC_HANDLE h_ = nullptr;
};

class ScopedRegKey final {
public:
    ScopedRegKey() noexcept = default;
    explicit ScopedRegKey(HKEY k) noexcept : k_(k) {}
    ~ScopedRegKey() noexcept { reset(); }

    ScopedRegKey(const ScopedRegKey &) = delete;
    ScopedRegKey &operator=(const ScopedRegKey &) = delete;

    void reset(HKEY next = nullptr) noexcept {
        if (k_ != nullptr) {
            RegCloseKey(k_);
        }
        k_ = next;
    }

    HKEY *put() noexcept {
        reset();
        return &k_;
    }

    HKEY get() const noexcept { return k_; }
    explicit operator bool() const noexcept { return k_ != nullptr; }

private:
    HKEY k_ = nullptr;
};

class ScopedEnvBlock final {
public:
    ScopedEnvBlock() noexcept = default;
    explicit ScopedEnvBlock(LPVOID env) noexcept : env_(env) {}
    ~ScopedEnvBlock() noexcept { reset(); }

    ScopedEnvBlock(const ScopedEnvBlock &) = delete;
    ScopedEnvBlock &operator=(const ScopedEnvBlock &) = delete;

    void reset(LPVOID next = nullptr) noexcept {
        if (env_ != nullptr) {
            DestroyEnvironmentBlock(env_);
        }
        env_ = next;
    }

    LPVOID *put() noexcept {
        reset();
        return &env_;
    }

    LPVOID get() const noexcept { return env_; }
    explicit operator bool() const noexcept { return env_ != nullptr; }

private:
    LPVOID env_ = nullptr;
};

// ---------------------------------------------------------------------------
// String / UTF-8 / JSON / Path Utilities
// ---------------------------------------------------------------------------

bool equalsIgnoreCase(std::wstring_view a, std::wstring_view b) noexcept {
    if (a.size() != b.size()) return false;
    for (size_t i = 0; i < a.size(); ++i) {
        if (std::towlower(a[i]) != std::towlower(b[i])) return false;
    }
    return true;
}

struct CaseInsensitiveLess {
    bool operator()(const std::wstring &a, const std::wstring &b) const noexcept {
        return CompareStringOrdinal(
                   a.c_str(), static_cast<int>(a.size()),
                   b.c_str(), static_cast<int>(b.size()),
                   TRUE) == CSTR_LESS_THAN;
    }
};

std::string wideToUtf8(std::wstring_view ws) {
    if (ws.empty()) return {};
    const int needed = WideCharToMultiByte(
        CP_UTF8, 0, ws.data(), static_cast<int>(ws.size()), nullptr, 0, nullptr, nullptr);
    if (needed <= 0) return {};
    std::string out(static_cast<size_t>(needed), '\0');
    WideCharToMultiByte(
        CP_UTF8, 0, ws.data(), static_cast<int>(ws.size()), out.data(), needed, nullptr, nullptr);
    return out;
}

std::string jsonEscape(std::string_view utf8) {
    std::string out;
    out.reserve(utf8.size() + 8u);
    for (unsigned char ch : utf8) {
        switch (ch) {
            case '"': out += "\\\""; break;
            case '\\': out += "\\\\"; break;
            case '\b': out += "\\b"; break;
            case '\f': out += "\\f"; break;
            case '\n': out += "\\n"; break;
            case '\r': out += "\\r"; break;
            case '\t': out += "\\t"; break;
            default:
                if (ch < 0x20u) {
                    char buf[8];
                    std::snprintf(buf, sizeof(buf), "\\u%04x", static_cast<unsigned int>(ch));
                    out += buf;
                } else {
                    out.push_back(static_cast<char>(ch));
                }
                break;
        }
    }
    return out;
}

std::string jsonQuote(std::wstring_view ws) {
    return "\"" + jsonEscape(wideToUtf8(ws)) + "\"";
}

std::string jsonQuoteUtf8(std::string_view utf8) {
    return "\"" + jsonEscape(utf8) + "\"";
}

void writeStdoutUtf8Line(const std::string &line) {
    std::fwrite(line.data(), 1, line.size(), stdout);
    std::fputc('\n', stdout);
    std::fflush(stdout);
}

// Quote an argument following Windows CommandLineToArgvW rules.
std::wstring quoteWinArg(std::wstring_view arg) {
    std::wstring out;
    out.reserve(arg.size() + 4u);
    out.push_back(L'"');
    size_t backslashes = 0;
    for (wchar_t ch : arg) {
        if (ch == L'\\') {
            ++backslashes;
        } else if (ch == L'"') {
            out.append(backslashes * 2u + 1u, L'\\');
            out.push_back(L'"');
            backslashes = 0;
        } else {
            if (backslashes > 0) {
                out.append(backslashes, L'\\');
                backslashes = 0;
            }
            out.push_back(ch);
        }
    }
    if (backslashes > 0) {
        out.append(backslashes * 2u, L'\\');
    }
    out.push_back(L'"');
    return out;
}

bool getFullPath(std::wstring_view input, std::wstring &fullOut) {
    if (input.empty()) return false;
    const std::wstring raw(input);
    const DWORD needed = GetFullPathNameW(raw.c_str(), 0, nullptr, nullptr);
    if (needed == 0) return false;
    std::vector<wchar_t> buf(static_cast<size_t>(needed) + 2u, L'\0');
    const DWORD written = GetFullPathNameW(
        raw.c_str(), static_cast<DWORD>(buf.size()), buf.data(), nullptr);
    if (written == 0 || written >= buf.size()) return false;
    fullOut = trimTrailingSeparators(std::wstring(buf.data(), written));
    return !fullOut.empty() && !PathIsRelativeW(fullOut.c_str());
}

std::wstring getSelfExecutablePath() {
    std::vector<wchar_t> buf(MAX_PATH, L'\0');
    for (;;) {
        const DWORD len = GetModuleFileNameW(
            nullptr, buf.data(), static_cast<DWORD>(buf.size()));
        if (len == 0) return {};
        if (len < buf.size() - 1u) {
            return std::wstring(buf.data(), len);
        }
        if (buf.size() >= 32768u) return {};
        buf.resize(buf.size() * 2u, L'\0');
    }
}

bool fileExistsRegular(const std::wstring &path) noexcept {
    const DWORD attrs = GetFileAttributesW(path.c_str());
    return attrs != INVALID_FILE_ATTRIBUTES &&
           (attrs & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)) == 0u;
}

bool isProcessElevated() {
    HANDLE rawToken = nullptr;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &rawToken)) {
        return false;
    }
    ScopedWinHandle token(rawToken);
    TOKEN_ELEVATION elevation{};
    DWORD size = 0;
    if (!GetTokenInformation(token.get(), TokenElevation, &elevation, sizeof(elevation), &size)) {
        return false;
    }
    return elevation.TokenIsElevated != 0;
}

// ---------------------------------------------------------------------------
// Bounded Service Diagnostic Logger (ACL-protected %ProgramData%\Uni Remote\env\Temp\service.log)
// ---------------------------------------------------------------------------

void logServiceLine(const std::wstring &msg) {
    OutputDebugStringW((L"[UniRemoteService] " + msg + L"\n").c_str());

    const ServicePaths paths = makeServicePaths();
    if (!verifyDirectoryNoReparse(paths.tempDir)) return;

    const std::wstring logPath = joinPath(paths.tempDir, L"service.log");
    const DWORD attrs = GetFileAttributesW(logPath.c_str());
    if (attrs != INVALID_FILE_ATTRIBUTES &&
        (attrs & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY)) != 0u) {
        return;
    }

    ScopedWinHandle hFile(CreateFileW(
        logPath.c_str(),
        FILE_APPEND_DATA | FILE_READ_ATTRIBUTES | GENERIC_WRITE,
        FILE_SHARE_READ | FILE_SHARE_WRITE,
        nullptr,
        OPEN_ALWAYS,
        FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT,
        nullptr));
    if (!hFile) return;

    DWORD hAttrs = 0;
    BY_HANDLE_FILE_INFORMATION logInfo{};
    if (!ur::service::queryHandleAttributes(hFile.get(), hAttrs) ||
        (hAttrs & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY)) != 0u ||
        !GetFileInformationByHandle(hFile.get(), &logInfo) ||
        logInfo.nNumberOfLinks > 1u) {
        return;
    }

    LARGE_INTEGER fileSize{};
    if (GetFileSizeEx(hFile.get(), &fileSize) &&
        static_cast<uint64_t>(fileSize.QuadPart) > kMaxServiceLogBytes) {
        LARGE_INTEGER zero{};
        if (SetFilePointerEx(hFile.get(), zero, nullptr, FILE_BEGIN)) {
            (void)SetEndOfFile(hFile.get());
        }
    } else {
        LARGE_INTEGER zero{};
        (void)SetFilePointerEx(hFile.get(), zero, nullptr, FILE_END);
    }

    SYSTEMTIME st{};
    GetLocalTime(&st);
    char prefix[64];
    std::snprintf(
        prefix,
        sizeof(prefix),
        "%04u-%02u-%02u %02u:%02u:%02u.%03u [pid=%lu] ",
        static_cast<unsigned int>(st.wYear),
        static_cast<unsigned int>(st.wMonth),
        static_cast<unsigned int>(st.wDay),
        static_cast<unsigned int>(st.wHour),
        static_cast<unsigned int>(st.wMinute),
        static_cast<unsigned int>(st.wSecond),
        static_cast<unsigned int>(st.wMilliseconds),
        static_cast<unsigned long>(GetCurrentProcessId()));

    const std::string line = std::string(prefix) + wideToUtf8(msg) + "\r\n";
    DWORD written = 0;
    (void)WriteFile(hFile.get(), line.data(), static_cast<DWORD>(line.size()), &written, nullptr);
}

// ---------------------------------------------------------------------------
// Registry Configuration (HKLM\SOFTWARE\UniRemote\Service)
// ---------------------------------------------------------------------------

struct ServiceConfig {
    std::wstring electronExe;
    std::wstring appDir;
    std::wstring serviceDataDir;
    uint32_t hostPid = 0;
};

bool readRegString(HKEY key, const wchar_t *valueName, std::wstring &out) {
    DWORD type = 0;
    DWORD bytes = 0;
    LSTATUS st = RegQueryValueExW(key, valueName, nullptr, &type, nullptr, &bytes);
    if (st != ERROR_SUCCESS || (type != REG_SZ && type != REG_EXPAND_SZ) || bytes < sizeof(wchar_t)) {
        return false;
    }
    std::vector<wchar_t> buf((bytes / sizeof(wchar_t)) + 2u, L'\0');
    DWORD bufBytes = static_cast<DWORD>(buf.size() * sizeof(wchar_t));
    st = RegQueryValueExW(
        key, valueName, nullptr, &type, reinterpret_cast<LPBYTE>(buf.data()), &bufBytes);
    if (st != ERROR_SUCCESS) return false;
    out.assign(buf.data());
    return true;
}

bool readRegDword(HKEY key, const wchar_t *valueName, uint32_t &out) {
    DWORD type = 0;
    DWORD value = 0;
    DWORD bytes = sizeof(value);
    const LSTATUS st = RegQueryValueExW(
        key, valueName, nullptr, &type, reinterpret_cast<LPBYTE>(&value), &bytes);
    if (st != ERROR_SUCCESS || type != REG_DWORD || bytes != sizeof(DWORD)) {
        return false;
    }
    out = static_cast<uint32_t>(value);
    return true;
}

ServiceConfig readServiceConfig() {
    ServiceConfig cfg{};
    cfg.serviceDataDir = makeServicePaths().hostDir;

    ScopedRegKey key;
    if (RegOpenKeyExW(
            HKEY_LOCAL_MACHINE,
            kRegistryKeyPath,
            0,
            KEY_READ | KEY_WOW64_64KEY,
            key.put()) != ERROR_SUCCESS) {
        return cfg;
    }

    std::wstring tmp;
    if (readRegString(key.get(), kValElectronExe, tmp)) cfg.electronExe = tmp;
    if (readRegString(key.get(), kValAppDir, tmp)) cfg.appDir = tmp;
    if (readRegString(key.get(), kValServiceDataDir, tmp) && !tmp.empty()) {
        cfg.serviceDataDir = trimTrailingSeparators(tmp);
    }
    (void)readRegDword(key.get(), kValHostPid, cfg.hostPid);
    return cfg;
}

bool writeRegString(HKEY key, const wchar_t *valueName, const std::wstring &val) {
    const DWORD bytes = static_cast<DWORD>((val.size() + 1u) * sizeof(wchar_t));
    return RegSetValueExW(
               key,
               valueName,
               0,
               REG_SZ,
               reinterpret_cast<const BYTE *>(val.c_str()),
               bytes) == ERROR_SUCCESS;
}

bool writeServiceConfig(const ServiceConfig &cfg, bool writeHostPid, std::wstring *errOut = nullptr) {
    ScopedRegKey key;
    const LSTATUS st = RegCreateKeyExW(
        HKEY_LOCAL_MACHINE,
        kRegistryKeyPath,
        0,
        nullptr,
        REG_OPTION_NON_VOLATILE,
        KEY_WRITE | KEY_WOW64_64KEY,
        nullptr,
        key.put(),
        nullptr);
    if (st != ERROR_SUCCESS) {
        if (errOut) {
            *errOut = L"Failed to open/create HKLM\\SOFTWARE\\UniRemote\\Service (err=" +
                      std::to_wstring(st) + L")";
        }
        return false;
    }

    if (!writeRegString(key.get(), kValElectronExe, cfg.electronExe) ||
        !writeRegString(key.get(), kValAppDir, cfg.appDir) ||
        !writeRegString(key.get(), kValServiceDataDir, cfg.serviceDataDir)) {
        if (errOut) *errOut = L"Failed to write service configuration values to HKLM";
        return false;
    }

    if (writeHostPid) {
        const DWORD pid = static_cast<DWORD>(cfg.hostPid);
        if (RegSetValueExW(
                key.get(),
                kValHostPid,
                0,
                REG_DWORD,
                reinterpret_cast<const BYTE *>(&pid),
                sizeof(pid)) != ERROR_SUCCESS) {
            if (errOut) *errOut = L"Failed to write HostPid to HKLM";
            return false;
        }
    }
    return true;
}

void writeLiveHostPid(uint32_t pid) {
    ScopedRegKey key;
    if (RegCreateKeyExW(
            HKEY_LOCAL_MACHINE,
            kRegistryKeyPath,
            0,
            nullptr,
            REG_OPTION_NON_VOLATILE,
            KEY_WRITE | KEY_WOW64_64KEY,
            nullptr,
            key.put(),
            nullptr) != ERROR_SUCCESS) {
        return;
    }
    const DWORD dwordPid = static_cast<DWORD>(pid);
    (void)RegSetValueExW(
        key.get(),
        kValHostPid,
        0,
        REG_DWORD,
        reinterpret_cast<const BYTE *>(&dwordPid),
        sizeof(dwordPid));
}

void deleteServiceRegistryConfig() {
    (void)RegDeleteKeyExW(HKEY_LOCAL_MACHINE, kRegistryKeyPath, KEY_WOW64_64KEY, 0);
    // Remove parent key only if empty (RegDeleteKeyExW fails harmlessly if subkeys exist).
    (void)RegDeleteKeyExW(HKEY_LOCAL_MACHINE, kRegistryParentPath, KEY_WOW64_64KEY, 0);
}

// ---------------------------------------------------------------------------
// Service Status Query (Unprivileged-Safe)
// ---------------------------------------------------------------------------

struct ServiceStatusInfo {
    bool statusKnown = false;
    bool installed = false;
    bool running = false;
    std::string startType = "unknown";
    uint32_t hostPid = 0;
    int32_t consoleSession = -1;
    std::wstring serviceDataDir;
    std::wstring appDir;
    std::wstring electronExe;
};

std::string mapStartType(DWORD startType) {
    switch (startType) {
        case SERVICE_AUTO_START: return "auto";
        case SERVICE_DEMAND_START: return "manual";
        case SERVICE_DISABLED: return "disabled";
        default: return "unknown";
    }
}

DWORD readStartType(SC_HANDLE svc) {
    DWORD needed = 0;
    QueryServiceConfigW(svc, nullptr, 0, &needed);
    if (needed < sizeof(QUERY_SERVICE_CONFIGW)) return SERVICE_NO_CHANGE;
    std::vector<BYTE> buffer(needed);
    auto *config = reinterpret_cast<LPQUERY_SERVICE_CONFIGW>(buffer.data());
    if (!QueryServiceConfigW(svc, config, needed, &needed)) return SERVICE_NO_CHANGE;
    return config->dwStartType;
}

ServiceStatusInfo queryServiceStatus() {
    ServiceStatusInfo info{};
    const ServiceConfig cfg = readServiceConfig();
    info.serviceDataDir = cfg.serviceDataDir;
    info.appDir = cfg.appDir;
    info.electronExe = cfg.electronExe;

    const DWORD activeSid = WTSGetActiveConsoleSessionId();
    info.consoleSession = (activeSid == 0xFFFFFFFFu) ? -1 : static_cast<int32_t>(activeSid);

    ScopedScHandle scm(OpenSCManagerW(nullptr, nullptr, SC_MANAGER_CONNECT));
    if (scm) {
        ScopedScHandle svc(OpenServiceW(
            scm.get(), kServiceName, SERVICE_QUERY_STATUS | SERVICE_QUERY_CONFIG));
        if (!svc && GetLastError() == ERROR_ACCESS_DENIED)
            svc.reset(OpenServiceW(scm.get(), kServiceName, SERVICE_QUERY_STATUS));
        if (!svc && GetLastError() == ERROR_SERVICE_DOES_NOT_EXIST) info.statusKnown = true;
        if (svc) {
            info.installed = true;

            SERVICE_STATUS_PROCESS ssp{};
            DWORD bytesNeeded = 0;
            if (QueryServiceStatusEx(
                    svc.get(),
                    SC_STATUS_PROCESS_INFO,
                    reinterpret_cast<LPBYTE>(&ssp),
                    sizeof(ssp),
                    &bytesNeeded)) {
                info.running = (ssp.dwCurrentState == SERVICE_RUNNING);
                info.statusKnown = info.running || ssp.dwCurrentState == SERVICE_STOPPED;
            }

            info.startType = mapStartType(readStartType(svc.get()));
        }
    }

    info.hostPid = info.running ? cfg.hostPid : 0u;
    return info;
}

std::string formatStatusJsonFields(const ServiceStatusInfo &st) {
    std::string out;
    out += "\"installed\":";
    out += st.installed ? "true" : "false";
    out += ",\"running\":";
    out += st.running ? "true" : "false";
    out += ",\"statusKnown\":";
    out += st.statusKnown ? "true" : "false";
    out += ",\"startType\":";
    out += jsonQuoteUtf8(st.startType);
    out += ",\"hostPid\":";
    out += std::to_string(st.hostPid);
    out += ",\"consoleSession\":";
    out += std::to_string(st.consoleSession);
    out += ",\"serviceDataDir\":";
    out += jsonQuote(st.serviceDataDir);
    out += ",\"appDir\":";
    out += jsonQuote(st.appDir);
    out += ",\"electronExe\":";
    out += jsonQuote(st.electronExe);
    return out;
}

void printStatusJson(const ServiceStatusInfo &st) {
    writeStdoutUtf8Line("{" + formatStatusJsonFields(st) + "}");
}

void printActionOkJson(const ServiceStatusInfo &st) {
    writeStdoutUtf8Line("{\"ok\":true," + formatStatusJsonFields(st) + "}");
}

void printErrorJson(const std::wstring &err) {
    const std::string utf8 = wideToUtf8(err);
    std::fprintf(stderr, "UniRemoteService: %s\n", utf8.c_str());
    writeStdoutUtf8Line("{\"ok\":false,\"error\":" + jsonQuoteUtf8(utf8) + "}");
}

// ---------------------------------------------------------------------------
// Packaged vs Dev Mode Detection
// ---------------------------------------------------------------------------

bool shouldPassAppDirArg(const ServiceConfig &cfg) {
    if (cfg.appDir.empty()) return false;
    const std::wstring exeDir = parentDirectory(cfg.electronExe);
    if (!exeDir.empty()) {
        // Packaged Electron puts app under <exeDir>\resources\app\package.json.
        const std::wstring packagedPkg = joinPath(exeDir, L"resources\\app\\package.json");
        if (fileExistsRegular(packagedPkg)) {
            return false;
        }
    }
    return true;
}

bool autoDetectElectronAndApp(std::wstring &electronExeOut, std::wstring &appDirOut) {
    const std::wstring selfPath = getSelfExecutablePath();
    if (selfPath.empty()) return false;
    const std::wstring selfDir = parentDirectory(selfPath);

    // 1. Packaged layouts: <install>\resources\UniRemoteService.exe -> <install>\Uni Remote.exe
    const std::wstring packagedCandidates[] = {
        joinPath(parentDirectory(selfDir), L"Uni Remote.exe"),
        joinPath(selfDir, L"Uni Remote.exe"),
    };
    for (const auto &cand : packagedCandidates) {
        if (!cand.empty() && fileExistsRegular(cand)) {
            electronExeOut = cand;
            appDirOut.clear();
            return true;
        }
    }

    // 2. Dev layouts: work\native\UniRemoteService.exe or work\native\win-build\UniRemoteService.exe
    const std::wstring dir2 = parentDirectory(parentDirectory(selfDir));
    const std::wstring dir3 = parentDirectory(dir2);
    const std::wstring dir4 = parentDirectory(dir3);
    const std::wstring devRoots[] = {dir2, dir3, dir4};
    for (const auto &root : devRoots) {
        if (root.empty()) continue;
        const std::wstring electronCand = joinPath(root, L"node_modules\\electron\\dist\\electron.exe");
        const std::wstring pkgCand = joinPath(root, L"package.json");
        if (fileExistsRegular(electronCand) && fileExistsRegular(pkgCand)) {
            electronExeOut = electronCand;
            if (appDirOut.empty()) appDirOut = root;
            return true;
        }
    }
    return false;
}

// ---------------------------------------------------------------------------
// SCM Service Runtime (Session 0 SYSTEM -> Active Console Session Launcher)
// ---------------------------------------------------------------------------

SERVICE_STATUS_HANDLE g_statusHandle = nullptr;
SERVICE_STATUS g_serviceStatus{};
std::atomic<DWORD> g_checkPoint{0};
HANDLE g_serviceStopEvent = nullptr;
HANDLE g_sessionChangeEvent = nullptr;
std::atomic<bool> g_serviceStopping{false};

void reportServiceStatus(DWORD currentState, DWORD win32ExitCode, DWORD waitHintMs) {
    if (g_statusHandle == nullptr) return;

    g_serviceStatus.dwServiceType = SERVICE_WIN32_OWN_PROCESS;
    g_serviceStatus.dwCurrentState = currentState;
    g_serviceStatus.dwWin32ExitCode = win32ExitCode;
    g_serviceStatus.dwServiceSpecificExitCode = 0;
    g_serviceStatus.dwWaitHint = waitHintMs;

    if (currentState == SERVICE_START_PENDING) {
        g_serviceStatus.dwControlsAccepted = 0;
    } else if (currentState == SERVICE_RUNNING) {
        g_serviceStatus.dwControlsAccepted =
            SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_SHUTDOWN | SERVICE_ACCEPT_SESSIONCHANGE;
    } else {
        g_serviceStatus.dwControlsAccepted = 0;
    }

    if (currentState == SERVICE_RUNNING || currentState == SERVICE_STOPPED) {
        g_serviceStatus.dwCheckPoint = 0;
    } else {
        g_serviceStatus.dwCheckPoint = g_checkPoint.fetch_add(1u) + 1u;
    }

    SetServiceStatus(g_statusHandle, &g_serviceStatus);
}

DWORD WINAPI serviceCtrlHandler(
    DWORD control, DWORD eventType, LPVOID eventData, LPVOID context) {
    (void)eventData;
    (void)context;

    switch (control) {
        case SERVICE_CONTROL_INTERROGATE:
            if (g_statusHandle != nullptr) {
                SetServiceStatus(g_statusHandle, &g_serviceStatus);
            }
            return NO_ERROR;

        case SERVICE_CONTROL_STOP:
        case SERVICE_CONTROL_SHUTDOWN:
            g_serviceStopping.store(true);
            reportServiceStatus(SERVICE_STOP_PENDING, NO_ERROR, 10000u);
            if (g_serviceStopEvent != nullptr) {
                SetEvent(g_serviceStopEvent);
            }
            return NO_ERROR;

        case SERVICE_CONTROL_SESSIONCHANGE:
            if (eventType == WTS_CONSOLE_CONNECT ||
                eventType == WTS_CONSOLE_DISCONNECT ||
                eventType == WTS_SESSION_LOGON ||
                eventType == WTS_SESSION_LOGOFF) {
                if (g_sessionChangeEvent != nullptr) {
                    SetEvent(g_sessionChangeEvent);
                }
            }
            return NO_ERROR;

        default:
            return ERROR_CALL_NOT_IMPLEMENTED;
    }
}

bool enableTokenPrivilege(HANDLE token, const wchar_t *privilegeName) {
    LUID luid{};
    if (!LookupPrivilegeValueW(nullptr, privilegeName, &luid)) {
        return false;
    }
    TOKEN_PRIVILEGES tp{};
    tp.PrivilegeCount = 1;
    tp.Privileges[0].Luid = luid;
    tp.Privileges[0].Attributes = SE_PRIVILEGE_ENABLED;
    if (!AdjustTokenPrivileges(token, FALSE, &tp, sizeof(tp), nullptr, nullptr)) {
        return false;
    }
    return GetLastError() == ERROR_SUCCESS;
}

bool buildCleanEnvironmentBlock(
    HANDLE sessionToken,
    const ServicePaths &paths,
    std::vector<wchar_t> &envBlockOut) {
    std::map<std::wstring, std::wstring, CaseInsensitiveLess> envMap;

    ScopedEnvBlock rawEnv;
    if (CreateEnvironmentBlock(rawEnv.put(), sessionToken, FALSE) && rawEnv) {
        const wchar_t *p = static_cast<const wchar_t *>(rawEnv.get());
        while (p != nullptr && *p != L'\0') {
            const size_t len = std::wcslen(p);
            const std::wstring_view entry(p, len);
            const size_t eq = entry.find(L'=');
            if (eq != std::wstring_view::npos && eq > 0) {
                envMap[std::wstring(entry.substr(0, eq))] = std::wstring(entry.substr(eq + 1u));
            }
            p += len + 1u;
        }
    } else if (LPWCH procEnv = GetEnvironmentStringsW(); procEnv != nullptr) {
        const wchar_t *p = procEnv;
        while (*p != L'\0') {
            const size_t len = std::wcslen(p);
            const std::wstring_view entry(p, len);
            const size_t eq = entry.find(L'=');
            if (eq != std::wstring_view::npos && eq > 0) {
                envMap[std::wstring(entry.substr(0, eq))] = std::wstring(entry.substr(eq + 1u));
            }
            p += len + 1u;
        }
        FreeEnvironmentStringsW(procEnv);
    }

    // Override profile & cache locations into ACL-locked %ProgramData%\Uni Remote\env.
    envMap[L"USERPROFILE"] = paths.envDir;
    envMap[L"APPDATA"] = paths.appDataDir;
    envMap[L"LOCALAPPDATA"] = paths.localAppDataDir;
    envMap[L"TEMP"] = paths.tempDir;
    envMap[L"TMP"] = paths.tempDir;

    if (paths.envDir.size() >= 3u && paths.envDir[1] == L':') {
        envMap[L"HOMEDRIVE"] = paths.envDir.substr(0, 2);
        envMap[L"HOMEPATH"] = paths.envDir.substr(2);
    } else {
        envMap[L"HOMEDRIVE"] = L"C:";
        envMap[L"HOMEPATH"] = L"\\ProgramData\\Uni Remote\\env";
    }

    envBlockOut.clear();
    for (const auto &kv : envMap) {
        envBlockOut.insert(envBlockOut.end(), kv.first.begin(), kv.first.end());
        envBlockOut.push_back(L'=');
        envBlockOut.insert(envBlockOut.end(), kv.second.begin(), kv.second.end());
        envBlockOut.push_back(L'\0');
    }
    if (envBlockOut.empty()) {
        envBlockOut.push_back(L'\0');
    }
    envBlockOut.push_back(L'\0');
    return true;
}

uint32_t generateNonce32() noexcept {
    LARGE_INTEGER qpc{};
    QueryPerformanceCounter(&qpc);
    uint64_t x = static_cast<uint64_t>(qpc.QuadPart) ^
                 (static_cast<uint64_t>(GetTickCount64()) << 17u) ^
                 (static_cast<uint64_t>(GetCurrentProcessId()) << 33u);
    x += 0x9e3779b97f4a7c15ull;
    x = (x ^ (x >> 30u)) * 0xbf58476d1ce4e5b9ull;
    x = (x ^ (x >> 27u)) * 0x94d049bb133111ebull;
    x = x ^ (x >> 31u);
    return static_cast<uint32_t>(x & 0xffffffffull);
}

struct ChildProcess {
    ScopedWinHandle process;
    ScopedWinHandle job;
    ScopedWinHandle stopEvent;
    DWORD pid = 0;
    DWORD sessionId = 0xFFFFFFFFu;
    ULONGLONG startedAtMs = 0;

    bool active() const noexcept { return static_cast<bool>(process); }

    void closeAll() noexcept {
        // Close Job first so KILL_ON_JOB_CLOSE tears down any remaining children.
        job.reset();
        process.reset();
        stopEvent.reset();
        pid = 0;
        sessionId = 0xFFFFFFFFu;
        startedAtMs = 0;
    }
};

bool launchHostInConsoleSession(
    const ServiceConfig &cfg,
    DWORD consoleSessionId,
    uint32_t launchSeq,
    ChildProcess &outChild) {
    outChild.closeAll();

    std::wstring err;
    const ServicePaths paths = makeServicePaths(cfg.serviceDataDir);
    if (!ensureServiceDirectories(paths, &err)) {
        logServiceLine(L"ensureServiceDirectories failed: " + err);
        return false;
    }
    if (!hardenExistingHostConfigFiles(paths.hostDir, &err)) {
        logServiceLine(L"hardenExistingHostConfigFiles failed: " + err);
        return false;
    }

    if (!verifyRegularFileNoReparse(cfg.electronExe, &err)) {
        logServiceLine(L"ElectronExe validation failed: " + err);
        return false;
    }

    const bool passAppDir = shouldPassAppDirArg(cfg);
    if (passAppDir && !verifyDirectoryNoReparse(cfg.appDir, &err)) {
        logServiceLine(L"AppDir validation failed: " + err);
        return false;
    }

    // Duplicate our own NT AUTHORITY\SYSTEM primary token and bind to consoleSessionId.
    HANDLE rawSelfToken = nullptr;
    if (!OpenProcessToken(
            GetCurrentProcess(),
            TOKEN_DUPLICATE | TOKEN_QUERY | TOKEN_ADJUST_PRIVILEGES | TOKEN_ASSIGN_PRIMARY,
            &rawSelfToken)) {
        logServiceLine(L"OpenProcessToken failed err=" + std::to_wstring(GetLastError()));
        return false;
    }
    ScopedWinHandle selfToken(rawSelfToken);

    (void)enableTokenPrivilege(selfToken.get(), SE_TCB_NAME);
    (void)enableTokenPrivilege(selfToken.get(), SE_ASSIGNPRIMARYTOKEN_NAME);
    (void)enableTokenPrivilege(selfToken.get(), SE_INCREASE_QUOTA_NAME);

    HANDLE rawSessionToken = nullptr;
    if (!DuplicateTokenEx(
            selfToken.get(),
            MAXIMUM_ALLOWED,
            nullptr,
            SecurityIdentification,
            TokenPrimary,
            &rawSessionToken)) {
        logServiceLine(L"DuplicateTokenEx failed err=" + std::to_wstring(GetLastError()));
        return false;
    }
    ScopedWinHandle sessionToken(rawSessionToken);

    DWORD targetSid = consoleSessionId;
    if (!SetTokenInformation(sessionToken.get(), TokenSessionId, &targetSid, sizeof(targetSid))) {
        logServiceLine(L"SetTokenInformation(TokenSessionId) failed err=" +
                       std::to_wstring(GetLastError()));
        return false;
    }

    // Create ACL-protected manual-reset stop event BEFORE CreateProcessAsUserW (zero PID race).
    ScopedSecurityDescriptor evSd;
    if (!evSd.parse(kStopEventSddl)) {
        logServiceLine(L"Failed to parse stop-event SDDL");
        return false;
    }
    SECURITY_ATTRIBUTES evSa = evSd.attributes(FALSE);

    wchar_t evNameBuf[128]{};
    std::swprintf(
        evNameBuf,
        std::size(evNameBuf),
        L"Global\\UniRemoteServiceStop_%08lx_%08x_%08x",
        static_cast<unsigned long>(GetCurrentProcessId()),
        static_cast<unsigned int>(launchSeq),
        static_cast<unsigned int>(generateNonce32()));
    const std::wstring stopEventName(evNameBuf);

    ScopedWinHandle stopEvent(CreateEventW(&evSa, TRUE, FALSE, stopEventName.c_str()));
    if (!stopEvent) {
        logServiceLine(L"CreateEventW failed err=" + std::to_wstring(GetLastError()));
        return false;
    }
    if (GetLastError() == ERROR_ALREADY_EXISTS) {
        logServiceLine(L"Stop event name unexpectedly already existed: " + stopEventName);
        return false;
    }

    // Create Job Object with KILL_ON_JOB_CLOSE so Chromium subprocesses can never orphan.
    ScopedWinHandle job(CreateJobObjectW(nullptr, nullptr));
    if (!job) {
        logServiceLine(L"CreateJobObjectW failed err=" + std::to_wstring(GetLastError()));
        return false;
    }
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION jeli{};
    jeli.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (!SetInformationJobObject(
            job.get(), JobObjectExtendedLimitInformation, &jeli, sizeof(jeli))) {
        logServiceLine(L"SetInformationJobObject failed err=" + std::to_wstring(GetLastError()));
        return false;
    }

    std::vector<wchar_t> envBlock;
    buildCleanEnvironmentBlock(sessionToken.get(), paths, envBlock);

    // Build exact child command line.
    std::wstring cmd = quoteWinArg(cfg.electronExe);
    if (passAppDir) {
        cmd += L" ";
        cmd += quoteWinArg(cfg.appDir);
    }
    cmd += L" --background-host --service-host --user-data-dir=";
    cmd += quoteWinArg(paths.hostDir);
    cmd += L" --stop-event=";
    cmd += stopEventName;

    std::vector<wchar_t> cmdBuf(cmd.begin(), cmd.end());
    cmdBuf.push_back(L'\0');

    const std::wstring workDir = passAppDir ? cfg.appDir : parentDirectory(cfg.electronExe);

    wchar_t desktopName[] = L"winsta0\\default";
    STARTUPINFOW si{};
    si.cb = sizeof(si);
    si.lpDesktop = desktopName;
    si.dwFlags = STARTF_USESHOWWINDOW;
    si.wShowWindow = SW_HIDE;

    PROCESS_INFORMATION pi{};
    const DWORD creationFlags =
        CREATE_NO_WINDOW |
        CREATE_UNICODE_ENVIRONMENT |
        NORMAL_PRIORITY_CLASS |
        CREATE_SUSPENDED;

    if (!CreateProcessAsUserW(
            sessionToken.get(),
            cfg.electronExe.c_str(),
            cmdBuf.data(),
            nullptr,
            nullptr,
            FALSE,
            creationFlags,
            envBlock.data(),
            workDir.empty() ? nullptr : workDir.c_str(),
            &si,
            &pi)) {
        logServiceLine(L"CreateProcessAsUserW failed err=" + std::to_wstring(GetLastError()) +
                       L" session=" + std::to_wstring(consoleSessionId));
        return false;
    }

    ScopedWinHandle childProc(pi.hProcess);
    ScopedWinHandle childThread(pi.hThread);

    if (!AssignProcessToJobObject(job.get(), childProc.get())) {
        const DWORD assignErr = GetLastError();
        logServiceLine(L"AssignProcessToJobObject failed err=" + std::to_wstring(assignErr));
        (void)TerminateProcess(childProc.get(), 1u);
        return false;
    }

    if (ResumeThread(childThread.get()) == static_cast<DWORD>(-1)) {
        const DWORD resumeErr = GetLastError();
        logServiceLine(L"ResumeThread failed err=" + std::to_wstring(resumeErr));
        (void)TerminateJobObject(job.get(), 1u);
        return false;
    }
    childThread.reset();

    outChild.process = std::move(childProc);
    outChild.job = std::move(job);
    outChild.stopEvent = std::move(stopEvent);
    outChild.pid = pi.dwProcessId;
    outChild.sessionId = consoleSessionId;
    outChild.startedAtMs = GetTickCount64();

    logServiceLine(L"Launched headless service host pid=" + std::to_wstring(outChild.pid) +
                   L" session=" + std::to_wstring(consoleSessionId));
    return true;
}

void stopChildGracefully(ChildProcess &child, DWORD graceMs) {
    if (!child.active()) {
        child.closeAll();
        return;
    }

    logServiceLine(L"Stopping headless service host pid=" + std::to_wstring(child.pid));
    if (child.stopEvent) {
        (void)SetEvent(child.stopEvent.get());
    }

    const ULONGLONG deadline = GetTickCount64() + graceMs;
    bool exitedCleanly = false;
    for (;;) {
        const ULONGLONG now = GetTickCount64();
        if (now >= deadline) break;
        const DWORD slice = static_cast<DWORD>(std::min<ULONGLONG>(500u, deadline - now));
        const DWORD waitRes = WaitForSingleObject(child.process.get(), slice);
        if (waitRes == WAIT_OBJECT_0) {
            exitedCleanly = true;
            break;
        }
        if (g_serviceStopping.load()) {
            reportServiceStatus(SERVICE_STOP_PENDING, NO_ERROR, 5000u);
        }
    }

    if (!exitedCleanly) {
        logServiceLine(L"Host pid=" + std::to_wstring(child.pid) +
                       L" did not exit within grace period; terminating Job Object");
        if (child.job) {
            (void)TerminateJobObject(child.job.get(), 0u);
        }
        if (child.process) {
            (void)TerminateProcess(child.process.get(), 0u);
            (void)WaitForSingleObject(child.process.get(), 2000u);
        }
    } else {
        DWORD exitCode = 0;
        (void)GetExitCodeProcess(child.process.get(), &exitCode);
        logServiceLine(L"Host pid=" + std::to_wstring(child.pid) +
                       L" exited cleanly code=" + std::to_wstring(exitCode));
    }

    child.closeAll();
    writeLiveHostPid(0u);
}

void runServiceSupervisor() {
    ChildProcess child;
    size_t backoffIndex = 0;
    ULONGLONG nextLaunchAtMs = 0;
    uint32_t launchSeq = 0;

    writeLiveHostPid(0u);
    logServiceLine(L"Service supervisor started");

    while (WaitForSingleObject(g_serviceStopEvent, 0) != WAIT_OBJECT_0) {
        const DWORD activeSession = WTSGetActiveConsoleSessionId();

        if (child.active()) {
            if (activeSession == 0xFFFFFFFFu || activeSession != child.sessionId) {
                logServiceLine(L"Console session changed (child=" + std::to_wstring(child.sessionId) +
                               L", active=" + std::to_wstring(activeSession) + L")");
                stopChildGracefully(child, kGracefulStopTimeoutMs);
                backoffIndex = 0;
                nextLaunchAtMs = 0;
                continue;
            }

            HANDLE waitHandles[3] = {g_serviceStopEvent, g_sessionChangeEvent, child.process.get()};
            const DWORD waitRes = WaitForMultipleObjects(3u, waitHandles, FALSE, 5000u);
            if (waitRes == WAIT_OBJECT_0) {
                break; // Service stop requested.
            }
            if (waitRes == WAIT_OBJECT_0 + 1u) {
                continue; // Re-evaluate active console session.
            }
            if (waitRes == WAIT_OBJECT_0 + 2u) {
                DWORD exitCode = 0;
                (void)GetExitCodeProcess(child.process.get(), &exitCode);
                const ULONGLONG uptimeMs = GetTickCount64() - child.startedAtMs;
                logServiceLine(L"Host pid=" + std::to_wstring(child.pid) +
                               L" exited unexpectedly code=" + std::to_wstring(exitCode) +
                               L" uptimeMs=" + std::to_wstring(uptimeMs));
                child.closeAll();
                writeLiveHostPid(0u);

                if (uptimeMs >= kBackoffResetUptimeMs) {
                    backoffIndex = 0;
                }
                const DWORD delayMs =
                    kBackoffScheduleMs[std::min(backoffIndex, std::size(kBackoffScheduleMs) - 1u)];
                if (backoffIndex + 1u < std::size(kBackoffScheduleMs)) {
                    ++backoffIndex;
                }
                nextLaunchAtMs = GetTickCount64() + delayMs;
            }
            continue;
        }

        // Child is not running.
        if (activeSession == 0xFFFFFFFFu) {
            HANDLE waitHandles[2] = {g_serviceStopEvent, g_sessionChangeEvent};
            const DWORD waitRes = WaitForMultipleObjects(2u, waitHandles, FALSE, 2000u);
            if (waitRes == WAIT_OBJECT_0) break;
            continue;
        }

        const ULONGLONG now = GetTickCount64();
        if (now < nextLaunchAtMs) {
            const DWORD waitMs = static_cast<DWORD>(std::min<ULONGLONG>(2000u, nextLaunchAtMs - now));
            HANDLE waitHandles[2] = {g_serviceStopEvent, g_sessionChangeEvent};
            const DWORD waitRes = WaitForMultipleObjects(2u, waitHandles, FALSE, waitMs);
            if (waitRes == WAIT_OBJECT_0) break;
            continue;
        }

        const ServiceConfig cfg = readServiceConfig();
        ++launchSeq;
        if (launchHostInConsoleSession(cfg, activeSession, launchSeq, child)) {
            writeLiveHostPid(child.pid);
            nextLaunchAtMs = 0;
        } else {
            const DWORD delayMs =
                kBackoffScheduleMs[std::min(backoffIndex, std::size(kBackoffScheduleMs) - 1u)];
            if (backoffIndex + 1u < std::size(kBackoffScheduleMs)) {
                ++backoffIndex;
            }
            nextLaunchAtMs = GetTickCount64() + delayMs;
        }
    }

    reportServiceStatus(SERVICE_STOP_PENDING, NO_ERROR, 10000u);
    stopChildGracefully(child, kGracefulStopTimeoutMs);
    writeLiveHostPid(0u);
    logServiceLine(L"Service supervisor stopped");
}

void WINAPI serviceMain(DWORD argc, LPWSTR *argv) {
    (void)argc;
    (void)argv;

    g_serviceStopping.store(false);
    g_checkPoint.store(0u);
    g_statusHandle = RegisterServiceCtrlHandlerExW(kServiceName, serviceCtrlHandler, nullptr);
    if (g_statusHandle == nullptr) {
        return;
    }

    reportServiceStatus(SERVICE_START_PENDING, NO_ERROR, 5000u);

    ScopedWinHandle stopEv(CreateEventW(nullptr, TRUE, FALSE, nullptr));
    ScopedWinHandle sessionEv(CreateEventW(nullptr, FALSE, FALSE, nullptr));
    if (!stopEv || !sessionEv) {
        reportServiceStatus(SERVICE_STOPPED, GetLastError(), 0u);
        return;
    }

    g_serviceStopEvent = stopEv.get();
    g_sessionChangeEvent = sessionEv.get();

    reportServiceStatus(SERVICE_RUNNING, NO_ERROR, 0u);
    runServiceSupervisor();

    g_serviceStopEvent = nullptr;
    g_sessionChangeEvent = nullptr;
    reportServiceStatus(SERVICE_STOPPED, NO_ERROR, 0u);
}

int runAsScmService(bool printUsageOnNoScm) {
    wchar_t svcNameBuf[] = L"UniRemoteService";
    SERVICE_TABLE_ENTRYW table[] = {
        {svcNameBuf, serviceMain},
        {nullptr, nullptr},
    };
    if (!StartServiceCtrlDispatcherW(table)) {
        const DWORD err = GetLastError();
        if (printUsageOnNoScm && err == ERROR_FAILED_SERVICE_CONTROLLER_CONNECT) {
            return -1;
        }
        std::fprintf(
            stderr,
            "UniRemoteService: StartServiceCtrlDispatcherW failed (err=%lu)\n",
            static_cast<unsigned long>(err));
        return 1;
    }
    return 0;
}

// ---------------------------------------------------------------------------
// SCM Wait / Control Helpers for CLI Subcommands
// ---------------------------------------------------------------------------

bool ensureStartType(SC_HANDLE svc, DWORD desired, std::wstring *errOut) {
    const DWORD current = readStartType(svc);
    if (current == SERVICE_NO_CHANGE) {
        if (errOut) *errOut = L"Could not read service startup type";
        return false;
    }
    // Stopping a service that an administrator disabled must leave it disabled.
    if (current == desired || (current == SERVICE_DISABLED && desired == SERVICE_DEMAND_START)) {
        return true;
    }
    if (!ChangeServiceConfigW(svc, SERVICE_NO_CHANGE, desired, SERVICE_NO_CHANGE,
                              nullptr, nullptr, nullptr, nullptr, nullptr, nullptr, nullptr)) {
        if (errOut) {
            *errOut = L"Could not change service startup type (err=" +
                      std::to_wstring(GetLastError()) + L")";
        }
        return false;
    }
    if (readStartType(svc) != desired) {
        if (errOut) *errOut = L"Could not confirm service startup type";
        return false;
    }
    return true;
}

bool stopServiceAndWait(SC_HANDLE svc, DWORD timeoutMs, std::wstring *errOut,
                        bool *stoppedRunning = nullptr) {
    if (stoppedRunning) *stoppedRunning = false;
    SERVICE_STATUS_PROCESS ssp{};
    DWORD bytesNeeded = 0;
    if (!QueryServiceStatusEx(
            svc, SC_STATUS_PROCESS_INFO, reinterpret_cast<LPBYTE>(&ssp), sizeof(ssp), &bytesNeeded)) {
        if (errOut) {
            *errOut = L"QueryServiceStatusEx failed (err=" + std::to_wstring(GetLastError()) + L")";
        }
        return false;
    }
    if (ssp.dwCurrentState == SERVICE_STOPPED) {
        return true;
    }

    if (ssp.dwCurrentState != SERVICE_STOP_PENDING) {
        SERVICE_STATUS ctrlStatus{};
        if (!ControlService(svc, SERVICE_CONTROL_STOP, &ctrlStatus)) {
            const DWORD err = GetLastError();
            if (err != ERROR_SERVICE_NOT_ACTIVE) {
                if (errOut) {
                    *errOut = L"ControlService(STOP) failed (err=" + std::to_wstring(err) + L")";
                }
                return false;
            }
            return true;
        }
        // Only the caller that stopped the live host owns the profile handoff.
        // A repeated stop or later uninstall must preserve newer local edits.
        if (stoppedRunning) *stoppedRunning = (ssp.dwCurrentState == SERVICE_RUNNING);
    }

    const ULONGLONG deadline = GetTickCount64() + timeoutMs;
    while (GetTickCount64() < deadline) {
        if (!QueryServiceStatusEx(
                svc, SC_STATUS_PROCESS_INFO, reinterpret_cast<LPBYTE>(&ssp), sizeof(ssp), &bytesNeeded)) {
            if (errOut) {
                *errOut = L"QueryServiceStatusEx failed while stopping (err=" +
                          std::to_wstring(GetLastError()) + L")";
            }
            return false;
        }
        if (ssp.dwCurrentState == SERVICE_STOPPED) {
            return true;
        }
        Sleep(150u);
    }

    if (errOut) *errOut = L"Timed out waiting for UniRemoteService to stop";
    return false;
}

bool startServiceAndWait(SC_HANDLE svc, DWORD timeoutMs, bool &started, std::wstring *errOut) {
    started = StartServiceW(svc, 0, nullptr) != FALSE;
    if (!started) {
        const DWORD err = GetLastError();
        if (err != ERROR_SERVICE_ALREADY_RUNNING) {
            if (errOut) {
                *errOut = L"StartServiceW failed (err=" + std::to_wstring(err) + L")";
            }
            return false;
        }
    }

    const ULONGLONG deadline = GetTickCount64() + timeoutMs;
    bool runningSeen = false;
    while (GetTickCount64() < deadline) {
        SERVICE_STATUS_PROCESS ssp{};
        DWORD bytesNeeded = 0;
        if (!QueryServiceStatusEx(
                svc, SC_STATUS_PROCESS_INFO, reinterpret_cast<LPBYTE>(&ssp), sizeof(ssp), &bytesNeeded)) {
            if (errOut) {
                *errOut = L"QueryServiceStatusEx failed while starting (err=" +
                          std::to_wstring(GetLastError()) + L")";
            }
            return false;
        }
        if (ssp.dwCurrentState == SERVICE_RUNNING) {
            runningSeen = true;
            const DWORD consoleSid = WTSGetActiveConsoleSessionId();
            if (consoleSid == 0xFFFFFFFFu) {
                return true;
            }
            const ServiceConfig cfg = readServiceConfig();
            if (cfg.hostPid != 0u) {
                return true;
            }
        } else if (ssp.dwCurrentState == SERVICE_STOPPED && runningSeen) {
            if (errOut) *errOut = L"UniRemoteService stopped unexpectedly right after starting";
            return false;
        }
        Sleep(150u);
    }

    if (runningSeen) {
        // Service is RUNNING even if console host took slightly longer to spawn.
        return true;
    }
    if (errOut) *errOut = L"Timed out waiting for UniRemoteService to reach SERVICE_RUNNING";
    return false;
}

bool enableService(SC_HANDLE svc, std::wstring *errOut) {
    bool started = false;
    if (startServiceAndWait(svc, kScmTransitionTimeoutMs, started, errOut) &&
        ensureStartType(svc, SERVICE_AUTO_START, errOut)) {
        return true;
    }
    if (started) {
        // Never stop an already-running host after an idempotent start.
        (void)ensureStartType(svc, SERVICE_DEMAND_START, nullptr);
        (void)stopServiceAndWait(svc, kScmTransitionTimeoutMs, nullptr);
    }
    return false;
}

bool exportPublicConfigFiles(
    const std::wstring &serviceDataDir,
    const std::wstring &exportDirRaw,
    std::wstring *errOut) {
    std::wstring exportDir;
    if (!getFullPath(exportDirRaw, exportDir)) {
        if (errOut) *errOut = L"Invalid --export-to directory path";
        return false;
    }
    if (!verifyDirectoryNoReparse(exportDir, errOut)) {
        return false;
    }
    if (!verifyDirectoryNoReparse(serviceDataDir)) {
        // ServiceDataDir may not exist if never populated; nothing to export.
        return true;
    }

    // Export ONLY public trust/sharing files; NEVER export identity.json private key.
    const wchar_t *kExportFiles[] = {L"trusted.json", L"sharing.json"};
    for (const wchar_t *fileName : kExportFiles) {
        const CopyResult res = safeCopyConfigFile(
            serviceDataDir, exportDir, fileName, CopyAclMode::InheritDestination, errOut);
        if (res == CopyResult::Error) {
            return false;
        }
    }
    return true;
}

// ---------------------------------------------------------------------------
// CLI Subcommand Handlers
// ---------------------------------------------------------------------------

int cmdStatus() {
    printStatusJson(queryServiceStatus());
    return 0;
}

int cmdInstall(int argc, wchar_t *argv[]) {
    if (!isProcessElevated()) {
        printErrorJson(L"install requires Administrator privileges");
        return 5;
    }

    std::wstring electronArg;
    std::wstring appArg;
    std::wstring importFromArg;
    bool startAfter = false;

    for (int i = 2; i < argc; ++i) {
        const std::wstring_view arg(argv[i]);
        if (equalsIgnoreCase(arg, L"--electron")) {
            if (i + 1 >= argc) {
                printErrorJson(L"Missing value for --electron");
                return 2;
            }
            electronArg = argv[++i];
        } else if (equalsIgnoreCase(arg, L"--app")) {
            if (i + 1 >= argc) {
                printErrorJson(L"Missing value for --app");
                return 2;
            }
            appArg = argv[++i];
        } else if (equalsIgnoreCase(arg, L"--import-from")) {
            if (i + 1 >= argc) {
                printErrorJson(L"Missing value for --import-from");
                return 2;
            }
            importFromArg = argv[++i];
        } else if (equalsIgnoreCase(arg, L"--start")) {
            startAfter = true;
        } else {
            printErrorJson(L"Unknown install option: " + std::wstring(arg));
            return 2;
        }
    }

    std::wstring electronExe;
    std::wstring appDir;
    if (electronArg.empty()) {
        if (!autoDetectElectronAndApp(electronExe, appDir)) {
            printErrorJson(L"Unable to auto-detect Electron executable; specify --electron <exe>");
            return 2;
        }
        if (!appArg.empty()) {
            if (!getFullPath(appArg, appDir)) {
                printErrorJson(L"Invalid --app directory path");
                return 2;
            }
        }
    } else {
        if (!getFullPath(electronArg, electronExe)) {
            printErrorJson(L"Invalid --electron path");
            return 2;
        }
        if (!appArg.empty()) {
            if (!getFullPath(appArg, appDir)) {
                printErrorJson(L"Invalid --app directory path");
                return 2;
            }
        }
    }

    std::wstring err;
    if (!verifyRegularFileNoReparse(electronExe, &err)) {
        printErrorJson(err);
        return 1;
    }

    const std::wstring selfPath = getSelfExecutablePath();
    if (!verifyRegularFileNoReparse(selfPath, &err)) {
        printErrorJson(L"Invalid UniRemoteService.exe path: " + err);
        return 1;
    }

    ServiceConfig cfg{};
    cfg.electronExe = electronExe;
    cfg.appDir = appDir;
    cfg.serviceDataDir = makeServicePaths().hostDir;
    cfg.hostPid = 0u;

    if (shouldPassAppDirArg(cfg) && !verifyDirectoryNoReparse(cfg.appDir, &err)) {
        printErrorJson(err);
        return 1;
    }

    // Open SCM first and stop any currently running instance before mutating config files.
    ScopedScHandle scm(OpenSCManagerW(nullptr, nullptr, SC_MANAGER_ALL_ACCESS));
    if (!scm) {
        printErrorJson(L"OpenSCManagerW failed (err=" + std::to_wstring(GetLastError()) + L")");
        return 1;
    }

    ScopedScHandle existingSvc(OpenServiceW(scm.get(), kServiceName, SERVICE_ALL_ACCESS));
    if (existingSvc) {
        if (!ensureStartType(existingSvc.get(), SERVICE_DEMAND_START, &err) ||
            !stopServiceAndWait(existingSvc.get(), kScmTransitionTimeoutMs, &err)) {
            printErrorJson(err);
            return 1;
        }
    }

    // Create & ACL-lock %ProgramData%\Uni Remote and all subdirs.
    const ServicePaths paths = makeServicePaths(cfg.serviceDataDir);
    if (!ensureServiceDirectories(paths, &err)) {
        printErrorJson(err);
        return 1;
    }

    // Safely import identity.json, trusted.json, sharing.json if --import-from provided.
    if (!importFromArg.empty()) {
        std::wstring importDir;
        if (!getFullPath(importFromArg, importDir)) {
            printErrorJson(L"Invalid --import-from path");
            return 2;
        }
        if (!verifyDirectoryNoReparse(importDir, &err)) {
            printErrorJson(err);
            return 1;
        }
        const wchar_t *kImportFiles[] = {L"identity.json", L"trusted.json", L"sharing.json"};
        for (const wchar_t *fileName : kImportFiles) {
            const CopyResult res = safeCopyConfigFile(
                importDir, paths.hostDir, fileName, CopyAclMode::ProtectedServiceOnly, &err);
            if (res == CopyResult::Error) {
                printErrorJson(err);
                return 1;
            }
        }
    }

    // Ensure sharing.json exists (exact '{"enabled":true}' if absent) and harden all
    // existing hostDir config files (rejecting hardlinks/reparse points and locking Owner+DACL).
    if (!ensureDefaultSharingJson(paths.hostDir, &err)) {
        printErrorJson(err);
        return 1;
    }
    if (!hardenExistingHostConfigFiles(paths.hostDir, &err)) {
        printErrorJson(err);
        return 1;
    }

    // Persist pinned service config in HKLM\SOFTWARE\UniRemote\Service.
    if (!writeServiceConfig(cfg, true, &err)) {
        printErrorJson(err);
        return 1;
    }

    // Stage in manual mode. A failed install or start must not reactivate
    // the imported profile on the next reboot after the GUI has rolled back.
    const std::wstring binPath = quoteWinArg(selfPath) + L" --service";
    ScopedScHandle createdSvc;
    if (existingSvc) {
        if (!ChangeServiceConfigW(
                existingSvc.get(),
                SERVICE_WIN32_OWN_PROCESS,
                SERVICE_DEMAND_START,
                SERVICE_ERROR_NORMAL,
                binPath.c_str(),
                nullptr,
                nullptr,
                nullptr,
                L"LocalSystem",
                L"",
                kServiceDisplayName)) {
            printErrorJson(L"ChangeServiceConfigW failed (err=" +
                           std::to_wstring(GetLastError()) + L")");
            return 1;
        }
    } else {
        DWORD lastCreateErr = 0;
        for (int attempt = 0; attempt < 5; ++attempt) {
            createdSvc.reset(CreateServiceW(
                scm.get(),
                kServiceName,
                kServiceDisplayName,
                SERVICE_ALL_ACCESS,
                SERVICE_WIN32_OWN_PROCESS,
                SERVICE_DEMAND_START,
                SERVICE_ERROR_NORMAL,
                binPath.c_str(),
                nullptr,
                nullptr,
                nullptr,
                nullptr, // LocalSystem
                nullptr));
            if (createdSvc) break;
            lastCreateErr = GetLastError();
            if (lastCreateErr != ERROR_SERVICE_MARKED_FOR_DELETE) break;
            Sleep(200u);
        }
        if (!createdSvc) {
            printErrorJson(L"CreateServiceW failed (err=" +
                           std::to_wstring(lastCreateErr) + L")");
            return 1;
        }
    }

    SC_HANDLE activeSvc = existingSvc ? existingSvc.get() : createdSvc.get();

    // Set service description.
    std::vector<wchar_t> descBuf(
        kServiceDescription, kServiceDescription + std::wcslen(kServiceDescription) + 1u);
    SERVICE_DESCRIPTIONW desc{};
    desc.lpDescription = descBuf.data();
    (void)ChangeServiceConfig2W(activeSvc, SERVICE_CONFIG_DESCRIPTION, &desc);

    // Configure automatic SCM restart recovery (5s, 5s, 10s; reset 60s).
    SC_ACTION actions[3] = {
        {SC_ACTION_RESTART, 5000u},
        {SC_ACTION_RESTART, 5000u},
        {SC_ACTION_RESTART, 10000u},
    };
    SERVICE_FAILURE_ACTIONSW failureActions{};
    failureActions.dwResetPeriod = 60u;
    failureActions.lpRebootMsg = nullptr;
    failureActions.lpCommand = nullptr;
    failureActions.cActions = 3u;
    failureActions.lpsaActions = actions;
    (void)ChangeServiceConfig2W(activeSvc, SERVICE_CONFIG_FAILURE_ACTIONS, &failureActions);

    SERVICE_FAILURE_ACTIONS_FLAG failureFlag{};
    failureFlag.fFailureActionsOnNonCrashFailures = TRUE;
    (void)ChangeServiceConfig2W(activeSvc, SERVICE_CONFIG_FAILURE_ACTIONS_FLAG, &failureFlag);

    if (startAfter && !enableService(activeSvc, &err)) {
        printErrorJson(err);
        return 1;
    }

    printActionOkJson(queryServiceStatus());
    return 0;
}

int cmdStart() {
    if (!isProcessElevated()) {
        printErrorJson(L"start requires Administrator privileges");
        return 5;
    }

    ScopedScHandle scm(OpenSCManagerW(nullptr, nullptr, SC_MANAGER_CONNECT));
    if (!scm) {
        printErrorJson(L"OpenSCManagerW failed (err=" + std::to_wstring(GetLastError()) + L")");
        return 1;
    }
    ScopedScHandle svc(OpenServiceW(scm.get(), kServiceName,
        SERVICE_START | SERVICE_STOP | SERVICE_QUERY_STATUS | SERVICE_CHANGE_CONFIG | SERVICE_QUERY_CONFIG));
    if (!svc) {
        printErrorJson(L"OpenServiceW failed (err=" + std::to_wstring(GetLastError()) + L")");
        return 1;
    }

    std::wstring err;
    if (!enableService(svc.get(), &err)) {
        printErrorJson(err);
        return 1;
    }

    printActionOkJson(queryServiceStatus());
    return 0;
}

int cmdStop(int argc, wchar_t *argv[]) {
    if (!isProcessElevated()) {
        printErrorJson(L"stop requires Administrator privileges");
        return 5;
    }

    std::wstring exportToArg;
    for (int i = 2; i < argc; ++i) {
        const std::wstring_view arg(argv[i]);
        if (equalsIgnoreCase(arg, L"--export-to")) {
            if (i + 1 >= argc) {
                printErrorJson(L"Missing value for --export-to");
                return 2;
            }
            exportToArg = argv[++i];
        } else {
            printErrorJson(L"Unknown stop option: " + std::wstring(arg));
            return 2;
        }
    }

    const ServiceConfig cfg = readServiceConfig();
    ScopedScHandle scm(OpenSCManagerW(nullptr, nullptr, SC_MANAGER_CONNECT));
    if (!scm) {
        printErrorJson(L"OpenSCManagerW failed (err=" + std::to_wstring(GetLastError()) + L")");
        return 1;
    }

    ScopedScHandle svc(OpenServiceW(scm.get(), kServiceName,
        SERVICE_STOP | SERVICE_QUERY_STATUS | SERVICE_CHANGE_CONFIG | SERVICE_QUERY_CONFIG));
    std::wstring err;
    bool stoppedRunning = false;
    if (svc) {
        // Disable automatic startup before releasing the service profile to the GUI.
        if (!ensureStartType(svc.get(), SERVICE_DEMAND_START, &err) ||
            !stopServiceAndWait(svc.get(), kScmTransitionTimeoutMs, &err, &stoppedRunning)) {
            printErrorJson(err);
            return 1;
        }
    } else if (GetLastError() != ERROR_SERVICE_DOES_NOT_EXIST) {
        printErrorJson(L"OpenServiceW failed (err=" + std::to_wstring(GetLastError()) + L")");
        return 1;
    }

    writeLiveHostPid(0u);

    if (stoppedRunning && !exportToArg.empty()) {
        if (!exportPublicConfigFiles(cfg.serviceDataDir, exportToArg, &err)) {
            printErrorJson(err);
            return 1;
        }
    }

    printActionOkJson(queryServiceStatus());
    return 0;
}

int cmdUninstall(int argc, wchar_t *argv[]) {
    if (!isProcessElevated()) {
        printErrorJson(L"uninstall requires Administrator privileges");
        return 5;
    }

    std::wstring exportToArg;
    bool purge = false;
    for (int i = 2; i < argc; ++i) {
        const std::wstring_view arg(argv[i]);
        if (equalsIgnoreCase(arg, L"--export-to")) {
            if (i + 1 >= argc) {
                printErrorJson(L"Missing value for --export-to");
                return 2;
            }
            exportToArg = argv[++i];
        } else if (equalsIgnoreCase(arg, L"--purge")) {
            purge = true;
        } else {
            printErrorJson(L"Unknown uninstall option: " + std::wstring(arg));
            return 2;
        }
    }

    const ServiceConfig cfg = readServiceConfig();
    const ServicePaths paths = makeServicePaths(cfg.serviceDataDir);
    std::wstring err;

    ScopedScHandle scm(OpenSCManagerW(nullptr, nullptr, SC_MANAGER_ALL_ACCESS));
    if (!scm) {
        printErrorJson(L"OpenSCManagerW failed (err=" + std::to_wstring(GetLastError()) + L")");
        return 1;
    }

    ScopedScHandle svc(OpenServiceW(scm.get(), kServiceName, SERVICE_ALL_ACCESS));
    bool stoppedRunning = false;
    if (svc) {
        if (!stopServiceAndWait(svc.get(), kScmTransitionTimeoutMs, &err, &stoppedRunning)) {
            printErrorJson(err);
            return 1;
        }
        if (!DeleteService(svc.get())) {
            const DWORD delErr = GetLastError();
            if (delErr != ERROR_SERVICE_MARKED_FOR_DELETE) {
                printErrorJson(L"DeleteService failed (err=" + std::to_wstring(delErr) + L")");
                return 1;
            }
        }
        svc.reset();
    } else if (GetLastError() != ERROR_SERVICE_DOES_NOT_EXIST) {
        printErrorJson(L"OpenServiceW failed (err=" + std::to_wstring(GetLastError()) + L")");
        return 1;
    }

    if (stoppedRunning && !exportToArg.empty()) {
        if (!exportPublicConfigFiles(cfg.serviceDataDir, exportToArg, &err)) {
            printErrorJson(err);
            return 1;
        }
    }

    deleteServiceRegistryConfig();

    if (purge) {
        if (!safeDeleteDirectoryTree(paths.baseDir, &err)) {
            printErrorJson(err);
            return 1;
        }
    }

    printActionOkJson(queryServiceStatus());
    return 0;
}

void printUsage() {
    std::fprintf(
        stderr,
        "Usage:\n"
        "  UniRemoteService.exe status\n"
        "  UniRemoteService.exe install [--electron <exe>] [--app <dir>] [--import-from <dir>] [--start]\n"
        "  UniRemoteService.exe start\n"
        "  UniRemoteService.exe stop [--export-to <dir>]\n"
        "  UniRemoteService.exe uninstall [--export-to <dir>] [--purge]\n"
        "  UniRemoteService.exe --service\n");
}

} // namespace

int wmain(int argc, wchar_t *argv[]) {
    if (argc < 2) {
        const int rc = runAsScmService(true);
        if (rc >= 0) return rc;
        printUsage();
        return 2;
    }

    const std::wstring_view cmd(argv[1]);
    if (equalsIgnoreCase(cmd, L"--service")) {
        return runAsScmService(false);
    }
    if (equalsIgnoreCase(cmd, L"status")) {
        return cmdStatus();
    }
    if (equalsIgnoreCase(cmd, L"install")) {
        return cmdInstall(argc, argv);
    }
    if (equalsIgnoreCase(cmd, L"start")) {
        return cmdStart();
    }
    if (equalsIgnoreCase(cmd, L"stop")) {
        return cmdStop(argc, argv);
    }
    if (equalsIgnoreCase(cmd, L"uninstall")) {
        return cmdUninstall(argc, argv);
    }

    printUsage();
    return 2;
}
