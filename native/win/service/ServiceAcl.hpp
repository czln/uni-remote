#pragma once

// ServiceAcl.hpp
// Pure Win32 ACL, reparse-point defense, and bounded config-file copy helpers
// for the Uni Remote Windows System Service (NT AUTHORITY\SYSTEM).
//
// Security invariants:
//   1. %ProgramData%\Uni Remote and all subdirectories are locked with an
//      explicit protected DACL: D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)
//      (SYSTEM + Administrators FullControl ONLY; BUILTIN\Users stripped).
//   2. Symlinks, mount points, and NTFS junctions (FILE_ATTRIBUTE_REPARSE_POINT)
//      are rejected on BOTH source and destination directories and files using
//      FILE_FLAG_OPEN_REPARSE_POINT handle validation (TOCTOU-resistant).
//   3. Hardlinks (nNumberOfLinks > 1) and non-disk objects are rejected.
//   4. Imported/exported JSON config files are strictly bounded to <= 64 KB
//      and validated as non-empty JSON object payloads without NUL bytes.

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

#include <windows.h>
#include <aclapi.h>
#include <sddl.h>

#include <cstdint>
#include <cstring>
#include <string>
#include <string_view>
#include <vector>

namespace ur::service {

// Protected DACL: SYSTEM + Administrators FullControl only, inheritance blocked.
inline constexpr wchar_t kProtectedDirSddl[] =
    L"D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)";
inline constexpr wchar_t kProtectedFileSddl[] =
    L"D:P(A;;FA;;;SY)(A;;FA;;;BA)";

// Maximum allowed byte size for identity.json, trusted.json, and sharing.json.
inline constexpr uint64_t kMaxConfigFileBytes = 64u * 1024u;

// Exact default sharing.json content (must match src/main/sharing-preference.cjs:
// no trailing newline).
inline constexpr std::string_view kDefaultSharingJson = "{\"enabled\":true}";

enum class CopyAclMode {
    ProtectedServiceOnly, // Lock destination file to SYSTEM + Administrators only.
    InheritDestination,   // Inherit destination directory DACL (for userData export).
};

enum class CopyResult {
    Copied,
    SourceNotFound,
    Error,
};

struct ServicePaths {
    std::wstring baseDir;         // C:\ProgramData\Uni Remote
    std::wstring hostDir;         // C:\ProgramData\Uni Remote\host (or custom ServiceDataDir)
    std::wstring envDir;          // C:\ProgramData\Uni Remote\env
    std::wstring appDataDir;      // C:\ProgramData\Uni Remote\env\AppData
    std::wstring localAppDataDir; // C:\ProgramData\Uni Remote\env\LocalAppData
    std::wstring tempDir;         // C:\ProgramData\Uni Remote\env\Temp
};

class ScopedWinHandle final {
public:
    ScopedWinHandle() noexcept = default;
    explicit ScopedWinHandle(HANDLE h) noexcept : h_(h) {}
    ~ScopedWinHandle() noexcept { reset(); }

    ScopedWinHandle(const ScopedWinHandle &) = delete;
    ScopedWinHandle &operator=(const ScopedWinHandle &) = delete;

    ScopedWinHandle(ScopedWinHandle &&other) noexcept : h_(other.h_) {
        other.h_ = nullptr;
    }
    ScopedWinHandle &operator=(ScopedWinHandle &&other) noexcept {
        if (this != &other) {
            reset();
            h_ = other.h_;
            other.h_ = nullptr;
        }
        return *this;
    }

    void reset(HANDLE next = nullptr) noexcept {
        if (h_ != nullptr && h_ != INVALID_HANDLE_VALUE) {
            CloseHandle(h_);
        }
        h_ = next;
    }

    HANDLE release() noexcept {
        HANDLE tmp = h_;
        h_ = nullptr;
        return tmp;
    }

    HANDLE get() const noexcept { return h_; }
    explicit operator bool() const noexcept {
        return h_ != nullptr && h_ != INVALID_HANDLE_VALUE;
    }

private:
    HANDLE h_ = nullptr;
};

class ScopedSecurityDescriptor final {
public:
    ScopedSecurityDescriptor() noexcept = default;
    ~ScopedSecurityDescriptor() noexcept { reset(); }

    ScopedSecurityDescriptor(const ScopedSecurityDescriptor &) = delete;
    ScopedSecurityDescriptor &operator=(const ScopedSecurityDescriptor &) = delete;

    bool parse(const wchar_t *sddl) noexcept {
        reset();
        if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl, SDDL_REVISION_1, &sd_, nullptr)) {
            sd_ = nullptr;
            return false;
        }
        return true;
    }

    void reset() noexcept {
        if (sd_ != nullptr) {
            LocalFree(sd_);
            sd_ = nullptr;
        }
    }

    PSECURITY_DESCRIPTOR get() const noexcept { return sd_; }

    PACL dacl() const noexcept {
        if (sd_ == nullptr) return nullptr;
        BOOL present = FALSE;
        BOOL defaulted = FALSE;
        PACL acl = nullptr;
        if (!GetSecurityDescriptorDacl(sd_, &present, &acl, &defaulted) || !present) {
            return nullptr;
        }
        return acl;
    }

    SECURITY_ATTRIBUTES attributes(BOOL inherit = FALSE) const noexcept {
        SECURITY_ATTRIBUTES sa{};
        sa.nLength = sizeof(sa);
        sa.lpSecurityDescriptor = sd_;
        sa.bInheritHandle = inherit;
        return sa;
    }

private:
    PSECURITY_DESCRIPTOR sd_ = nullptr;
};

inline std::wstring trimTrailingSeparators(std::wstring path) {
    while (path.size() > 3 && (path.back() == L'\\' || path.back() == L'/')) {
        path.pop_back();
    }
    return path;
}

inline std::wstring joinPath(std::wstring_view base, std::wstring_view child) {
    std::wstring out(base);
    if (!out.empty() && out.back() != L'\\' && out.back() != L'/') {
        out.push_back(L'\\');
    }
    out.append(child);
    return out;
}

inline std::wstring parentDirectory(std::wstring_view path) {
    std::wstring trimmed = trimTrailingSeparators(std::wstring(path));
    const size_t sep = trimmed.find_last_of(L"\\/");
    if (sep == std::wstring::npos) return {};
    if (sep == 2 && trimmed.size() >= 3 && trimmed[1] == L':') {
        return trimmed.substr(0, 3);
    }
    return trimmed.substr(0, sep);
}

inline std::wstring getProgramDataDir() {
    wchar_t buf[MAX_PATH]{};
    const DWORD len = GetEnvironmentVariableW(L"ProgramData", buf, MAX_PATH);
    if (len > 0 && len < MAX_PATH) {
        return trimTrailingSeparators(std::wstring(buf, len));
    }
    return L"C:\\ProgramData";
}

inline ServicePaths makeServicePaths(std::wstring_view customHostDir = {}) {
    ServicePaths p{};
    p.baseDir = joinPath(getProgramDataDir(), L"Uni Remote");
    p.hostDir = customHostDir.empty()
        ? joinPath(p.baseDir, L"host")
        : trimTrailingSeparators(std::wstring(customHostDir));
    p.envDir = joinPath(p.baseDir, L"env");
    p.appDataDir = joinPath(p.envDir, L"AppData");
    p.localAppDataDir = joinPath(p.envDir, L"LocalAppData");
    p.tempDir = joinPath(p.envDir, L"Temp");
    return p;
}

inline bool isSafeSimpleFileName(std::wstring_view name) noexcept {
    if (name.empty() || name == L"." || name == L"..") return false;
    for (wchar_t ch : name) {
        if (ch == L'\\' || ch == L'/' || ch == L':' || ch == L'\0' ||
            ch == L'*' || ch == L'?' || ch == L'"' || ch == L'<' ||
            ch == L'>' || ch == L'|') {
            return false;
        }
    }
    return true;
}

inline bool isReparsePointPath(const std::wstring &path) noexcept {
    const DWORD attrs = GetFileAttributesW(path.c_str());
    return attrs != INVALID_FILE_ATTRIBUTES &&
           (attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0u;
}

inline bool queryHandleAttributes(HANDLE h, DWORD &attrsOut) noexcept {
    FILE_ATTRIBUTE_TAG_INFO info{};
    if (!GetFileInformationByHandleEx(h, FileAttributeTagInfo, &info, sizeof(info))) {
        return false;
    }
    attrsOut = info.FileAttributes;
    return true;
}

// Verify an existing regular file path (e.g. ElectronExe) is a real disk file
// and NOT a directory or symlink/reparse point.
inline bool verifyRegularFileNoReparse(const std::wstring &filePath, std::wstring *errOut = nullptr) {
    if (filePath.empty()) {
        if (errOut) *errOut = L"File path is empty";
        return false;
    }
    if (isReparsePointPath(filePath)) {
        if (errOut) *errOut = L"Refusing symlink/reparse point: " + filePath;
        return false;
    }
    ScopedWinHandle h(CreateFileW(
        filePath.c_str(),
        FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        nullptr,
        OPEN_EXISTING,
        FILE_FLAG_OPEN_REPARSE_POINT,
        nullptr));
    if (!h) {
        if (errOut) *errOut = L"File does not exist or cannot be opened: " + filePath;
        return false;
    }
    DWORD attrs = 0;
    if (!queryHandleAttributes(h.get(), attrs)) {
        if (errOut) *errOut = L"Unable to inspect file attributes: " + filePath;
        return false;
    }
    if ((attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0u) {
        if (errOut) *errOut = L"Refusing symlink/reparse point: " + filePath;
        return false;
    }
    if ((attrs & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_DEVICE)) != 0u) {
        if (errOut) *errOut = L"Path is not a regular file: " + filePath;
        return false;
    }
    if (GetFileType(h.get()) != FILE_TYPE_DISK) {
        if (errOut) *errOut = L"Path is not a disk file: " + filePath;
        return false;
    }
    return true;
}

// Verify an existing directory path is a real directory and NOT a symlink/junction.
inline bool verifyDirectoryNoReparse(const std::wstring &dirPath, std::wstring *errOut = nullptr) {
    if (dirPath.empty()) {
        if (errOut) *errOut = L"Directory path is empty";
        return false;
    }
    if (isReparsePointPath(dirPath)) {
        if (errOut) *errOut = L"Refusing directory symlink/reparse point: " + dirPath;
        return false;
    }
    ScopedWinHandle h(CreateFileW(
        dirPath.c_str(),
        FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        nullptr,
        OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
        nullptr));
    if (!h) {
        if (errOut) *errOut = L"Directory does not exist or cannot be opened: " + dirPath;
        return false;
    }
    DWORD attrs = 0;
    if (!queryHandleAttributes(h.get(), attrs)) {
        if (errOut) *errOut = L"Unable to inspect directory attributes: " + dirPath;
        return false;
    }
    if ((attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0u) {
        if (errOut) *errOut = L"Refusing directory symlink/reparse point: " + dirPath;
        return false;
    }
    if ((attrs & FILE_ATTRIBUTE_DIRECTORY) == 0u) {
        if (errOut) *errOut = L"Path is not a directory: " + dirPath;
        return false;
    }
    return true;
}

inline bool enableProcessPrivilege(const wchar_t *privilegeName) noexcept {
    HANDLE rawToken = nullptr;
    if (!OpenProcessToken(
            GetCurrentProcess(), TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY, &rawToken)) {
        return false;
    }
    ScopedWinHandle token(rawToken);

    LUID luid{};
    if (!LookupPrivilegeValueW(nullptr, privilegeName, &luid)) {
        return false;
    }
    TOKEN_PRIVILEGES tp{};
    tp.PrivilegeCount = 1;
    tp.Privileges[0].Luid = luid;
    tp.Privileges[0].Attributes = SE_PRIVILEGE_ENABLED;
    if (!AdjustTokenPrivileges(token.get(), FALSE, &tp, sizeof(tp), nullptr, nullptr)) {
        return false;
    }
    return GetLastError() == ERROR_SUCCESS;
}

inline void enableAclOwnershipPrivileges() noexcept {
    (void)enableProcessPrivilege(SE_TAKE_OWNERSHIP_NAME);
    (void)enableProcessPrivilege(SE_RESTORE_NAME);
    (void)enableProcessPrivilege(SE_BACKUP_NAME);
}

inline bool buildWellKnownSid(WELL_KNOWN_SID_TYPE sidType, std::vector<BYTE> &bufOut) noexcept {
    DWORD size = SECURITY_MAX_SID_SIZE;
    bufOut.assign(size, 0);
    if (!CreateWellKnownSid(sidType, nullptr, bufOut.data(), &size)) {
        bufOut.clear();
        return false;
    }
    bufOut.resize(size);
    return true;
}

inline bool isTrustedAdminOrSystemOwner(HANDLE h) noexcept {
    PSID ownerSid = nullptr;
    PSECURITY_DESCRIPTOR sd = nullptr;
    if (GetSecurityInfo(
            h,
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION,
            &ownerSid,
            nullptr,
            nullptr,
            nullptr,
            &sd) != ERROR_SUCCESS) {
        return false;
    }
    const bool trusted =
        ownerSid != nullptr &&
        (IsWellKnownSid(ownerSid, WinBuiltinAdministratorsSid) != FALSE ||
         IsWellKnownSid(ownerSid, WinLocalSystemSid) != FALSE);
    if (sd != nullptr) {
        LocalFree(sd);
    }
    return trusted;
}

inline bool setTrustedOwnerOnHandle(HANDLE h, DWORD &errOut) noexcept {
    std::vector<BYTE> adminSid;
    if (buildWellKnownSid(WinBuiltinAdministratorsSid, adminSid)) {
        errOut = SetSecurityInfo(
            h,
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION,
            adminSid.data(),
            nullptr,
            nullptr,
            nullptr);
        if (errOut == ERROR_SUCCESS) return true;
    }
    std::vector<BYTE> systemSid;
    if (buildWellKnownSid(WinLocalSystemSid, systemSid)) {
        errOut = SetSecurityInfo(
            h,
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION,
            systemSid.data(),
            nullptr,
            nullptr,
            nullptr);
        if (errOut == ERROR_SUCCESS) return true;
    }
    return false;
}

inline bool sameFileObject(
    const BY_HANDLE_FILE_INFORMATION &a, const BY_HANDLE_FILE_INFORMATION &b) noexcept {
    return a.dwVolumeSerialNumber == b.dwVolumeSerialNumber &&
           a.nFileIndexHigh == b.nFileIndexHigh &&
           a.nFileIndexLow == b.nFileIndexLow;
}

// Create (if missing) and explicitly lock a directory with Owner=Administrators/SYSTEM
// and protected DACL D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA), rejecting reparse points.
inline bool ensureProtectedDirectory(const std::wstring &dirPath, std::wstring *errOut = nullptr) {
    if (dirPath.empty()) {
        if (errOut) *errOut = L"Target directory path is empty";
        return false;
    }

    enableAclOwnershipPrivileges();

    ScopedSecurityDescriptor sd;
    if (!sd.parse(kProtectedDirSddl)) {
        if (errOut) *errOut = L"Failed to parse protected directory SDDL";
        return false;
    }
    PACL dacl = sd.dacl();
    if (dacl == nullptr) {
        if (errOut) *errOut = L"Protected directory DACL is null";
        return false;
    }

    if (isReparsePointPath(dirPath)) {
        if (errOut) *errOut = L"Refusing reparse point directory: " + dirPath;
        return false;
    }

    SECURITY_ATTRIBUTES sa = sd.attributes(FALSE);
    if (!CreateDirectoryW(dirPath.c_str(), &sa)) {
        const DWORD err = GetLastError();
        if (err != ERROR_ALREADY_EXISTS) {
            if (errOut) {
                *errOut = L"CreateDirectoryW failed for " + dirPath +
                          L" (err=" + std::to_wstring(err) + L")";
            }
            return false;
        }
    }

    // Step 1: Take ownership first with WRITE_OWNER (works even if a non-admin pre-created
    // the directory with a restrictive DACL, and strips the user's implicit Owner WRITE_DAC).
    ScopedWinHandle hOwner(CreateFileW(
        dirPath.c_str(),
        WRITE_OWNER | FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        nullptr,
        OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
        nullptr));
    if (!hOwner) {
        if (errOut) {
            *errOut = L"Failed to open directory for ownership enforcement: " + dirPath +
                      L" (err=" + std::to_wstring(GetLastError()) + L")";
        }
        return false;
    }

    DWORD ownerAttrs = 0;
    if (!queryHandleAttributes(hOwner.get(), ownerAttrs)) {
        if (errOut) *errOut = L"Failed to query directory attributes: " + dirPath;
        return false;
    }
    if ((ownerAttrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0u) {
        if (errOut) *errOut = L"Refusing reparse point directory: " + dirPath;
        return false;
    }
    if ((ownerAttrs & FILE_ATTRIBUTE_DIRECTORY) == 0u) {
        if (errOut) *errOut = L"Target path exists but is not a directory: " + dirPath;
        return false;
    }

    BY_HANDLE_FILE_INFORMATION ownerFileInfo{};
    if (!GetFileInformationByHandle(hOwner.get(), &ownerFileInfo)) {
        if (errOut) *errOut = L"Failed to inspect directory identity: " + dirPath;
        return false;
    }

    DWORD ownerErr = ERROR_ACCESS_DENIED;
    if (!setTrustedOwnerOnHandle(hOwner.get(), ownerErr)) {
        if (errOut) {
            *errOut = L"SetSecurityInfo(OWNER) failed on " + dirPath +
                      L" (err=" + std::to_wstring(ownerErr) + L")";
        }
        return false;
    }

    // Step 2: Re-open with READ_CONTROL | WRITE_DAC on the verified same directory object
    // and enforce protected DACL D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA).
    ScopedWinHandle hDacl(CreateFileW(
        dirPath.c_str(),
        READ_CONTROL | WRITE_DAC | FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        nullptr,
        OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
        nullptr));
    if (!hDacl) {
        if (errOut) {
            *errOut = L"Failed to open directory for ACL enforcement: " + dirPath +
                      L" (err=" + std::to_wstring(GetLastError()) + L")";
        }
        return false;
    }

    DWORD daclAttrs = 0;
    BY_HANDLE_FILE_INFORMATION daclFileInfo{};
    if (!queryHandleAttributes(hDacl.get(), daclAttrs) ||
        (daclAttrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0u ||
        (daclAttrs & FILE_ATTRIBUTE_DIRECTORY) == 0u ||
        !GetFileInformationByHandle(hDacl.get(), &daclFileInfo) ||
        !sameFileObject(ownerFileInfo, daclFileInfo)) {
        if (errOut) *errOut = L"Directory changed or became unsafe during ACL enforcement: " + dirPath;
        return false;
    }

    const DWORD secErr = SetSecurityInfo(
        hDacl.get(),
        SE_FILE_OBJECT,
        DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
        nullptr,
        nullptr,
        dacl,
        nullptr);
    if (secErr != ERROR_SUCCESS) {
        if (errOut) {
            *errOut = L"SetSecurityInfo(DACL) failed on " + dirPath +
                      L" (err=" + std::to_wstring(secErr) + L")";
        }
        return false;
    }

    if (!isTrustedAdminOrSystemOwner(hDacl.get())) {
        if (errOut) *errOut = L"Directory owner verification failed on " + dirPath;
        return false;
    }

    return true;
}

// Ensure C:\ProgramData\Uni Remote and all service subdirectories exist and
// are locked with D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA).
inline bool ensureServiceDirectories(const ServicePaths &paths, std::wstring *errOut = nullptr) {
    const std::wstring programData = getProgramDataDir();
    if (!verifyDirectoryNoReparse(programData, errOut)) {
        return false;
    }

    const std::wstring dirs[] = {
        paths.baseDir,
        paths.hostDir,
        paths.envDir,
        paths.appDataDir,
        paths.localAppDataDir,
        paths.tempDir,
    };
    for (const auto &dir : dirs) {
        if (!ensureProtectedDirectory(dir, errOut)) {
            return false;
        }
    }
    return true;
}

// Basic structural JSON object sanity check + NUL rejection + <= 64 KB bound.
inline bool validateJsonConfigPayload(std::string_view payload, std::wstring *errOut = nullptr) {
    if (payload.empty()) {
        if (errOut) *errOut = L"Config JSON file is empty";
        return false;
    }
    if (payload.size() > kMaxConfigFileBytes) {
        if (errOut) *errOut = L"Config JSON file exceeds 64 KB limit";
        return false;
    }
    if (payload.find('\0') != std::string_view::npos) {
        if (errOut) *errOut = L"Config JSON file contains NUL bytes";
        return false;
    }

    size_t start = 0;
    while (start < payload.size() &&
           (payload[start] == ' ' || payload[start] == '\t' ||
            payload[start] == '\r' || payload[start] == '\n')) {
        ++start;
    }
    size_t end = payload.size();
    while (end > start &&
           (payload[end - 1] == ' ' || payload[end - 1] == '\t' ||
            payload[end - 1] == '\r' || payload[end - 1] == '\n')) {
        --end;
    }

    if (end <= start || payload[start] != '{' || payload[end - 1] != '}') {
        if (errOut) *errOut = L"Config file is not a valid JSON object";
        return false;
    }
    return true;
}

// Atomically write validated JSON bytes to dstDir\fileName, rejecting reparse points
// and hardlinks on destination directory and file.
inline bool safeWriteConfigFile(
    const std::wstring &dstDir,
    std::wstring_view fileName,
    std::string_view payload,
    CopyAclMode aclMode,
    std::wstring *errOut = nullptr) {
    if (!isSafeSimpleFileName(fileName)) {
        if (errOut) *errOut = L"Invalid config file name";
        return false;
    }
    if (!validateJsonConfigPayload(payload, errOut)) {
        return false;
    }
    if (!verifyDirectoryNoReparse(dstDir, errOut)) {
        return false;
    }

    const std::wstring dstPath = joinPath(dstDir, fileName);

    // If destination file already exists, reject symlinks/reparse points, directories, and hardlinks.
    const DWORD existingAttrs = GetFileAttributesW(dstPath.c_str());
    if (existingAttrs != INVALID_FILE_ATTRIBUTES) {
        if ((existingAttrs & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY)) != 0u) {
            if (errOut) *errOut = L"Refusing unsafe destination file: " + dstPath;
            return false;
        }
        ScopedWinHandle hDst(CreateFileW(
            dstPath.c_str(),
            FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            nullptr,
            OPEN_EXISTING,
            FILE_FLAG_OPEN_REPARSE_POINT,
            nullptr));
        if (hDst) {
            DWORD dstAttrs = 0;
            if (!queryHandleAttributes(hDst.get(), dstAttrs) ||
                (dstAttrs & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY)) != 0u) {
                if (errOut) *errOut = L"Refusing destination reparse point: " + dstPath;
                return false;
            }
            BY_HANDLE_FILE_INFORMATION dstInfo{};
            if (!GetFileInformationByHandle(hDst.get(), &dstInfo) || dstInfo.nNumberOfLinks > 1u) {
                if (errOut) *errOut = L"Refusing destination hardlink: " + dstPath;
                return false;
            }
        }
    }

    ScopedSecurityDescriptor fileSd;
    SECURITY_ATTRIBUTES fileSa{};
    LPSECURITY_ATTRIBUTES saPtr = nullptr;
    if (aclMode == CopyAclMode::ProtectedServiceOnly) {
        if (!fileSd.parse(kProtectedFileSddl)) {
            if (errOut) *errOut = L"Failed to parse protected file SDDL";
            return false;
        }
        fileSa = fileSd.attributes(FALSE);
        saPtr = &fileSa;
    }

    // Create a fresh unique temp file in dstDir (CREATE_NEW never follows existing links).
    static volatile LONG g_tmpCounter = 0;
    const LONG seq = InterlockedIncrement(&g_tmpCounter);
    const std::wstring tempPath = dstPath + L".tmp." +
        std::to_wstring(GetCurrentProcessId()) + L"." +
        std::to_wstring(GetTickCount64()) + L"." +
        std::to_wstring(seq);

    const DWORD tmpAccess =
        (aclMode == CopyAclMode::ProtectedServiceOnly)
            ? (GENERIC_WRITE | READ_CONTROL | WRITE_DAC | WRITE_OWNER)
            : GENERIC_WRITE;

    if (aclMode == CopyAclMode::ProtectedServiceOnly) {
        enableAclOwnershipPrivileges();
    }

    ScopedWinHandle hTmp(CreateFileW(
        tempPath.c_str(),
        tmpAccess,
        0,
        saPtr,
        CREATE_NEW,
        FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT,
        nullptr));
    if (!hTmp) {
        if (errOut) {
            *errOut = L"Failed to create temp config file: " + tempPath +
                      L" (err=" + std::to_wstring(GetLastError()) + L")";
        }
        return false;
    }

    if (aclMode == CopyAclMode::ProtectedServiceOnly) {
        DWORD tmpOwnerErr = ERROR_ACCESS_DENIED;
        if (!setTrustedOwnerOnHandle(hTmp.get(), tmpOwnerErr)) {
            hTmp.reset();
            DeleteFileW(tempPath.c_str());
            if (errOut) {
                *errOut = L"Failed to set owner on temp config file (err=" +
                          std::to_wstring(tmpOwnerErr) + L")";
            }
            return false;
        }
        const DWORD secErr = SetSecurityInfo(
            hTmp.get(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            nullptr,
            nullptr,
            fileSd.dacl(),
            nullptr);
        if (secErr != ERROR_SUCCESS) {
            hTmp.reset();
            DeleteFileW(tempPath.c_str());
            if (errOut) {
                *errOut = L"Failed to lock temp config file ACL (err=" +
                          std::to_wstring(secErr) + L")";
            }
            return false;
        }
    }

    size_t totalWritten = 0;
    while (totalWritten < payload.size()) {
        DWORD written = 0;
        const DWORD chunk = static_cast<DWORD>(payload.size() - totalWritten);
        if (!WriteFile(hTmp.get(), payload.data() + totalWritten, chunk, &written, nullptr) ||
            written == 0u) {
            const DWORD err = GetLastError();
            hTmp.reset();
            DeleteFileW(tempPath.c_str());
            if (errOut) {
                *errOut = L"WriteFile failed on temp config file (err=" +
                          std::to_wstring(err) + L")";
            }
            return false;
        }
        totalWritten += written;
    }

    (void)FlushFileBuffers(hTmp.get());
    hTmp.reset();

    if (!MoveFileExW(
            tempPath.c_str(),
            dstPath.c_str(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
        const DWORD err = GetLastError();
        DeleteFileW(tempPath.c_str());
        if (errOut) {
            *errOut = L"MoveFileExW failed replacing " + dstPath +
                      L" (err=" + std::to_wstring(err) + L")";
        }
        return false;
    }

    return true;
}

// Safely copy a single JSON config file (identity.json / trusted.json / sharing.json)
// between srcDir and dstDir, rejecting reparse points, hardlinks, and > 64 KB payloads.
inline CopyResult safeCopyConfigFile(
    const std::wstring &srcDir,
    const std::wstring &dstDir,
    std::wstring_view fileName,
    CopyAclMode aclMode,
    std::wstring *errOut = nullptr) {
    if (!isSafeSimpleFileName(fileName)) {
        if (errOut) *errOut = L"Invalid config file name";
        return CopyResult::Error;
    }
    if (!verifyDirectoryNoReparse(srcDir, errOut)) {
        return CopyResult::Error;
    }
    if (!verifyDirectoryNoReparse(dstDir, errOut)) {
        return CopyResult::Error;
    }

    const std::wstring srcPath = joinPath(srcDir, fileName);
    if (isReparsePointPath(srcPath)) {
        if (errOut) *errOut = L"Refusing source reparse point: " + srcPath;
        return CopyResult::Error;
    }

    ScopedWinHandle hSrc(CreateFileW(
        srcPath.c_str(),
        GENERIC_READ,
        FILE_SHARE_READ,
        nullptr,
        OPEN_EXISTING,
        FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_SEQUENTIAL_SCAN,
        nullptr));
    if (!hSrc) {
        const DWORD err = GetLastError();
        if (err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND) {
            return CopyResult::SourceNotFound;
        }
        if (errOut) {
            *errOut = L"Failed to open source config file: " + srcPath +
                      L" (err=" + std::to_wstring(err) + L")";
        }
        return CopyResult::Error;
    }

    DWORD srcAttrs = 0;
    if (!queryHandleAttributes(hSrc.get(), srcAttrs)) {
        if (errOut) *errOut = L"Failed to inspect source config file: " + srcPath;
        return CopyResult::Error;
    }
    if ((srcAttrs & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_DEVICE)) != 0u) {
        if (errOut) *errOut = L"Refusing non-regular or reparse source file: " + srcPath;
        return CopyResult::Error;
    }
    if (GetFileType(hSrc.get()) != FILE_TYPE_DISK) {
        if (errOut) *errOut = L"Refusing non-disk source file: " + srcPath;
        return CopyResult::Error;
    }

    BY_HANDLE_FILE_INFORMATION srcInfo{};
    if (!GetFileInformationByHandle(hSrc.get(), &srcInfo)) {
        if (errOut) *errOut = L"Failed to stat source config file: " + srcPath;
        return CopyResult::Error;
    }
    if (srcInfo.nNumberOfLinks > 1u) {
        if (errOut) *errOut = L"Refusing hardlinked source config file: " + srcPath;
        return CopyResult::Error;
    }

    const uint64_t declaredSize =
        (static_cast<uint64_t>(srcInfo.nFileSizeHigh) << 32u) |
        static_cast<uint64_t>(srcInfo.nFileSizeLow);
    if (declaredSize == 0u || declaredSize > kMaxConfigFileBytes) {
        if (errOut) *errOut = L"Source config file outside allowed size (1..65536 bytes): " + srcPath;
        return CopyResult::Error;
    }

    std::string payload;
    payload.reserve(static_cast<size_t>(declaredSize));
    char buf[4096];
    for (;;) {
        DWORD readBytes = 0;
        if (!ReadFile(hSrc.get(), buf, static_cast<DWORD>(sizeof(buf)), &readBytes, nullptr)) {
            if (errOut) {
                *errOut = L"ReadFile failed on source config file: " + srcPath +
                          L" (err=" + std::to_wstring(GetLastError()) + L")";
            }
            return CopyResult::Error;
        }
        if (readBytes == 0u) break;
        if (payload.size() + readBytes > kMaxConfigFileBytes) {
            if (errOut) *errOut = L"Source config file grew beyond 64 KB limit: " + srcPath;
            return CopyResult::Error;
        }
        payload.append(buf, readBytes);
    }
    hSrc.reset();

    if (!safeWriteConfigFile(dstDir, fileName, payload, aclMode, errOut)) {
        return CopyResult::Error;
    }
    return CopyResult::Copied;
}

enum class HardenResult {
    Hardened,
    NotFound,
    Error,
};

// Validate an existing config file inside hostDir (non-reparse, regular disk file,
// nNumberOfLinks == 1, size in 1..64 KB) and enforce trusted Owner (BA/SY) +
// protected DACL D:P(A;;FA;;;SY)(A;;FA;;;BA).
inline HardenResult hardenExistingConfigFile(
    const std::wstring &hostDir,
    std::wstring_view fileName,
    std::wstring *errOut = nullptr) {
    if (!isSafeSimpleFileName(fileName)) {
        if (errOut) *errOut = L"Invalid config file name";
        return HardenResult::Error;
    }
    if (!verifyDirectoryNoReparse(hostDir, errOut)) {
        return HardenResult::Error;
    }

    enableAclOwnershipPrivileges();

    const std::wstring filePath = joinPath(hostDir, fileName);
    if (isReparsePointPath(filePath)) {
        if (errOut) *errOut = L"Refusing reparse point config file: " + filePath;
        return HardenResult::Error;
    }

    // Step 1: Open with WRITE_OWNER + FILE_READ_ATTRIBUTES (no reparse follow).
    ScopedWinHandle hOwner(CreateFileW(
        filePath.c_str(),
        WRITE_OWNER | FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        nullptr,
        OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
        nullptr));
    if (!hOwner) {
        const DWORD err = GetLastError();
        if (err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND) {
            return HardenResult::NotFound;
        }
        if (errOut) {
            *errOut = L"Failed to open existing config file for ownership enforcement: " + filePath +
                      L" (err=" + std::to_wstring(err) + L")";
        }
        return HardenResult::Error;
    }

    DWORD attrs = 0;
    if (!queryHandleAttributes(hOwner.get(), attrs) ||
        (attrs & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_DEVICE)) != 0u ||
        GetFileType(hOwner.get()) != FILE_TYPE_DISK) {
        if (errOut) *errOut = L"Refusing unsafe existing config file: " + filePath;
        return HardenResult::Error;
    }

    BY_HANDLE_FILE_INFORMATION ownerInfo{};
    if (!GetFileInformationByHandle(hOwner.get(), &ownerInfo)) {
        if (errOut) *errOut = L"Failed to inspect existing config file: " + filePath;
        return HardenResult::Error;
    }
    if (ownerInfo.nNumberOfLinks > 1u) {
        if (errOut) *errOut = L"Refusing hardlinked existing config file: " + filePath;
        return HardenResult::Error;
    }
    const uint64_t fileSize =
        (static_cast<uint64_t>(ownerInfo.nFileSizeHigh) << 32u) |
        static_cast<uint64_t>(ownerInfo.nFileSizeLow);
    if (fileSize == 0u || fileSize > kMaxConfigFileBytes) {
        if (errOut) *errOut = L"Existing config file outside allowed size (1..65536 bytes): " + filePath;
        return HardenResult::Error;
    }

    DWORD ownerErr = ERROR_ACCESS_DENIED;
    if (!setTrustedOwnerOnHandle(hOwner.get(), ownerErr)) {
        if (errOut) {
            *errOut = L"SetSecurityInfo(OWNER) failed on " + filePath +
                      L" (err=" + std::to_wstring(ownerErr) + L")";
        }
        return HardenResult::Error;
    }

    // Step 2: Re-open with READ_CONTROL | WRITE_DAC and apply kProtectedFileSddl.
    ScopedSecurityDescriptor fileSd;
    if (!fileSd.parse(kProtectedFileSddl) || fileSd.dacl() == nullptr) {
        if (errOut) *errOut = L"Failed to parse protected file SDDL";
        return HardenResult::Error;
    }

    ScopedWinHandle hDacl(CreateFileW(
        filePath.c_str(),
        READ_CONTROL | WRITE_DAC | FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        nullptr,
        OPEN_EXISTING,
        FILE_FLAG_OPEN_REPARSE_POINT,
        nullptr));
    if (!hDacl) {
        if (errOut) {
            *errOut = L"Failed to open existing config file for ACL enforcement: " + filePath +
                      L" (err=" + std::to_wstring(GetLastError()) + L")";
        }
        return HardenResult::Error;
    }

    DWORD daclAttrs = 0;
    BY_HANDLE_FILE_INFORMATION daclInfo{};
    if (!queryHandleAttributes(hDacl.get(), daclAttrs) ||
        (daclAttrs & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_DEVICE)) != 0u ||
        !GetFileInformationByHandle(hDacl.get(), &daclInfo) ||
        daclInfo.nNumberOfLinks > 1u ||
        !sameFileObject(ownerInfo, daclInfo)) {
        if (errOut) *errOut = L"Existing config file changed or became unsafe: " + filePath;
        return HardenResult::Error;
    }

    const DWORD secErr = SetSecurityInfo(
        hDacl.get(),
        SE_FILE_OBJECT,
        DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
        nullptr,
        nullptr,
        fileSd.dacl(),
        nullptr);
    if (secErr != ERROR_SUCCESS) {
        if (errOut) {
            *errOut = L"SetSecurityInfo(DACL) failed on " + filePath +
                      L" (err=" + std::to_wstring(secErr) + L")";
        }
        return HardenResult::Error;
    }

    if (!isTrustedAdminOrSystemOwner(hDacl.get())) {
        if (errOut) *errOut = L"Config file owner verification failed on " + filePath;
        return HardenResult::Error;
    }

    return HardenResult::Hardened;
}

// Validate and lock any pre-existing identity.json / trusted.json / sharing.json in hostDir.
inline bool hardenExistingHostConfigFiles(const std::wstring &hostDir, std::wstring *errOut = nullptr) {
    const wchar_t *kHostConfigFiles[] = {L"identity.json", L"trusted.json", L"sharing.json"};
    for (const wchar_t *fileName : kHostConfigFiles) {
        const HardenResult res = hardenExistingConfigFile(hostDir, fileName, errOut);
        if (res == HardenResult::Error) {
            return false;
        }
    }
    return true;
}

// Ensure sharing.json exists in hostDir (hardens existing file or writes exact '{"enabled":true}' if absent).
inline bool ensureDefaultSharingJson(const std::wstring &hostDir, std::wstring *errOut = nullptr) {
    if (!verifyDirectoryNoReparse(hostDir, errOut)) {
        return false;
    }
    const HardenResult res = hardenExistingConfigFile(hostDir, L"sharing.json", errOut);
    if (res == HardenResult::Hardened) {
        return true;
    }
    if (res == HardenResult::Error) {
        return false;
    }
    return safeWriteConfigFile(
        hostDir,
        L"sharing.json",
        kDefaultSharingJson,
        CopyAclMode::ProtectedServiceOnly,
        errOut);
}

// Recursively delete a directory tree without ever following reparse points.
inline bool safeDeleteDirectoryTree(const std::wstring &dirPath, std::wstring *errOut = nullptr) {
    const DWORD attrs = GetFileAttributesW(dirPath.c_str());
    if (attrs == INVALID_FILE_ATTRIBUTES) {
        const DWORD err = GetLastError();
        if (err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND) {
            return true;
        }
        if (errOut) *errOut = L"Failed to inspect directory for purge: " + dirPath;
        return false;
    }
    if ((attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0u) {
        if (errOut) *errOut = L"Refusing to traverse reparse point during purge: " + dirPath;
        return false;
    }
    if ((attrs & FILE_ATTRIBUTE_DIRECTORY) == 0u) {
        return DeleteFileW(dirPath.c_str()) != FALSE;
    }

    const std::wstring pattern = joinPath(dirPath, L"*");
    WIN32_FIND_DATAW fd{};
    HANDLE findHandle = FindFirstFileW(pattern.c_str(), &fd);
    if (findHandle != INVALID_HANDLE_VALUE) {
        bool ok = true;
        do {
            if (std::wcscmp(fd.cFileName, L".") == 0 || std::wcscmp(fd.cFileName, L"..") == 0) {
                continue;
            }
            const std::wstring child = joinPath(dirPath, fd.cFileName);
            if ((fd.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0u) {
                // Remove reparse point entry itself without recursing into its target.
                if ((fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0u) {
                    (void)RemoveDirectoryW(child.c_str());
                } else {
                    (void)DeleteFileW(child.c_str());
                }
                continue;
            }
            if ((fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0u) {
                if (!safeDeleteDirectoryTree(child, errOut)) ok = false;
            } else {
                if ((fd.dwFileAttributes & FILE_ATTRIBUTE_READONLY) != 0u) {
                    SetFileAttributesW(child.c_str(), fd.dwFileAttributes & ~FILE_ATTRIBUTE_READONLY);
                }
                if (!DeleteFileW(child.c_str())) ok = false;
            }
        } while (FindNextFileW(findHandle, &fd));
        FindClose(findHandle);
        if (!ok) {
            if (errOut && errOut->empty()) {
                *errOut = L"Failed to delete one or more entries inside " + dirPath;
            }
            return false;
        }
    }

    if (!RemoveDirectoryW(dirPath.c_str())) {
        if (errOut) {
            *errOut = L"RemoveDirectoryW failed for " + dirPath +
                      L" (err=" + std::to_wstring(GetLastError()) + L")";
        }
        return false;
    }
    return true;
}

} // namespace ur::service
