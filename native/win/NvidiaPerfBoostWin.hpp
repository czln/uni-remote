#pragma once
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>

#include <algorithm>
#include <cstdint>
#include <cstring>
#include <cwchar>
#include <memory>
#include <string>

namespace ur::win {

#if defined(_MSC_VER)
#define UR_NVAPI_CALL __cdecl
#else
#define UR_NVAPI_CALL
#endif

// Session-scoped NVIDIA GPU P-state boost (transient per-application DRS window).
//
// Why this exists:
//   Under NVIDIA's factory default `PREFERRED_PSTATE_OPTIMAL_POWER`, desktop idle
//   pauses (2-8s) and steady 60 FPS drop GeForce GPUs (e.g. RTX 3080 Ti) to P8
//   (210/405/555 MHz) or P5 (900/810/780 MHz), causing 17-55 ms wake-frame encode
//   cliffs and 5.3 -> 12.1 ms 60 FPS drift.
//
// How it works (empirically verified on RTX 3080 Ti Driver 621.47, RunLevel Limited):
//   NVIDIA's D3D11 UMD (`nvwgf2umx.dll`) reads the executable's DRS `PREFERRED_PSTATE`
//   during `D3D11CreateDevice` and scopes `PREFERRED_PSTATE_PREFER_MAX` (0x01) to the
//   created D3D11 device lifetime (full P0 clocks, zero CUDA P2 VRAM cap).
//   Therefore this RAII guard applies `PREFERRED_PSTATE_PREFER_MAX` strictly for the
//   ~30-80 ms window surrounding `CaptureWin`'s D3D11 device creation and IMMEDIATELY
//   reverts DRS before `CaptureWin::init()` even returns:
//     - Zero static imports (`nvapi64.dll` loaded dynamically; silent no-op on AMD/Intel/VM).
//     - Zero Admin privileges, zero Developer Mode, zero process restart needed.
//     - Virtually zero crash-leak window (DRS is already clean on disk during streaming;
//       any orphaned temporary profile from a crash inside the init window is cleaned
//       up automatically on the next session).
//     - Does not contaminate Electron's sibling Chromium GPU process.
//     - Preserves and restores any user-customized NVIDIA Control Panel profile.
//     - Returns cleanly to P8 (~19-27 W) ~2-3s after `HostWin::stop()` releases devices.
//     - Escape hatch: set `UR_WIN_GPU_BOOST=0` (or `false`/`off`) to bypass completely.
class ScopedNvidiaPerfBoost final {
public:
    explicit ScopedNvidiaPerfBoost(bool enable) noexcept {
        if (!enable || !isEnabledByEnv()) {
            return;
        }
        acquireAndApply();
    }

    ~ScopedNvidiaPerfBoost() {
        revertAndRelease();
    }

    ScopedNvidiaPerfBoost(const ScopedNvidiaPerfBoost &) = delete;
    ScopedNvidiaPerfBoost &operator=(const ScopedNvidiaPerfBoost &) = delete;

    bool active() const noexcept { return active_; }

    static bool isEnabledByEnv() noexcept {
        char buf[32]{};
        const DWORD len = GetEnvironmentVariableA(
            "UR_WIN_GPU_BOOST", buf, static_cast<DWORD>(sizeof(buf)));
        if (len == 0u || len >= static_cast<DWORD>(sizeof(buf))) {
            return true;
        }
        std::string val(buf, static_cast<size_t>(len));
        for (char &c : val) {
            if (c >= 'A' && c <= 'Z') {
                c = static_cast<char>(c - 'A' + 'a');
            }
        }
        return !(val == "0" || val == "false" || val == "off" || val == "no");
    }

private:
#pragma pack(push, 8)
    static constexpr uint32_t kNvApiUnicodeMax = 2048u;
    static constexpr uint32_t kNvApiBinaryMax = 4096u;

    using NvAPI_Status = int32_t;
    static constexpr NvAPI_Status kNvApiOk = 0;
    static constexpr NvAPI_Status kNvApiIncompatibleStructVersion = -9;
    static constexpr NvAPI_Status kNvApiSettingNotFound = -160;
    static constexpr NvAPI_Status kNvApiProfileNotFound = -163;
    static constexpr NvAPI_Status kNvApiExecutableNotFound = -166;
    static constexpr NvAPI_Status kNvApiExecutableAlreadyInUse = -167;

    static constexpr uint32_t kPreferredPstateId = 0x1057EB71u;
    static constexpr uint32_t kPreferredPstatePreferMax = 0x00000001u;
    static constexpr uint32_t kDrsDwordType = 0u;
    static constexpr uint32_t kDrsCurrentProfileLocation = 0u;

    using NvDRSSessionHandle = void *;
    using NvDRSProfileHandle = void *;

    struct NvDrsProfileV1 {
        uint32_t version;
        uint16_t profileName[kNvApiUnicodeMax];
        uint32_t gpuSupport;
        uint32_t isPredefined;
        uint32_t numOfApps;
        uint32_t numOfSettings;
    };

    struct NvDrsApplicationV1 {
        uint32_t version;
        uint32_t isPredefined;
        uint16_t appName[kNvApiUnicodeMax];
        uint16_t userFriendlyName[kNvApiUnicodeMax];
        uint16_t launcher[kNvApiUnicodeMax];
    };

    struct NvDrsApplicationV4 {
        uint32_t version;
        uint32_t isPredefined;
        uint16_t appName[kNvApiUnicodeMax];
        uint16_t userFriendlyName[kNvApiUnicodeMax];
        uint16_t launcher[kNvApiUnicodeMax];
        uint16_t fileInFolder[kNvApiUnicodeMax];
        uint32_t flags;
        uint16_t commandLine[kNvApiUnicodeMax];
    };

    struct NvDrsBinarySetting {
        uint32_t valueLength;
        uint8_t valueData[kNvApiBinaryMax];
    };

    union NvDrsSettingValue {
        uint32_t u32;
        NvDrsBinarySetting binary;
        uint16_t wsz[kNvApiUnicodeMax];
    };

    struct NvDrsSettingV1 {
        uint32_t version;
        uint16_t settingName[kNvApiUnicodeMax];
        uint32_t settingId;
        uint32_t settingType;
        uint32_t settingLocation;
        uint32_t isCurrentPredefined;
        uint32_t isPredefinedValid;
        NvDrsSettingValue predefined;
        NvDrsSettingValue current;
    };
#pragma pack(pop)

    static_assert(sizeof(NvDrsProfileV1) == 4116u);
    static_assert(sizeof(NvDrsApplicationV1) == 12296u);
    static_assert(sizeof(NvDrsApplicationV4) == 20492u);
    static_assert(sizeof(NvDrsSettingV1) == 12320u);

    using PFN_QueryInterface = void *(UR_NVAPI_CALL *)(uint32_t);
    using PFN_Initialize = NvAPI_Status(UR_NVAPI_CALL *)();
    using PFN_Unload = NvAPI_Status(UR_NVAPI_CALL *)();
    using PFN_CreateSession = NvAPI_Status(UR_NVAPI_CALL *)(NvDRSSessionHandle *);
    using PFN_DestroySession = NvAPI_Status(UR_NVAPI_CALL *)(NvDRSSessionHandle);
    using PFN_LoadSettings = NvAPI_Status(UR_NVAPI_CALL *)(NvDRSSessionHandle);
    using PFN_SaveSettings = NvAPI_Status(UR_NVAPI_CALL *)(NvDRSSessionHandle);
    using PFN_GetProfileInfo = NvAPI_Status(UR_NVAPI_CALL *)(NvDRSSessionHandle, NvDRSProfileHandle, NvDrsProfileV1 *);
    using PFN_FindProfileByName = NvAPI_Status(UR_NVAPI_CALL *)(NvDRSSessionHandle, uint16_t *, NvDRSProfileHandle *);
    using PFN_CreateProfile = NvAPI_Status(UR_NVAPI_CALL *)(NvDRSSessionHandle, NvDrsProfileV1 *, NvDRSProfileHandle *);
    using PFN_DeleteProfile = NvAPI_Status(UR_NVAPI_CALL *)(NvDRSSessionHandle, NvDRSProfileHandle);
    using PFN_FindApplicationByName = NvAPI_Status(UR_NVAPI_CALL *)(NvDRSSessionHandle, uint16_t *, NvDRSProfileHandle *, void *);
    using PFN_CreateApplication = NvAPI_Status(UR_NVAPI_CALL *)(NvDRSSessionHandle, NvDRSProfileHandle, void *);
    using PFN_GetSetting = NvAPI_Status(UR_NVAPI_CALL *)(NvDRSSessionHandle, NvDRSProfileHandle, uint32_t, NvDrsSettingV1 *);
    using PFN_SetSetting = NvAPI_Status(UR_NVAPI_CALL *)(NvDRSSessionHandle, NvDRSProfileHandle, NvDrsSettingV1 *);
    using PFN_DeleteProfileSetting = NvAPI_Status(UR_NVAPI_CALL *)(NvDRSSessionHandle, NvDRSProfileHandle, uint32_t);
    using PFN_RestoreProfileDefaultSetting = NvAPI_Status(UR_NVAPI_CALL *)(NvDRSSessionHandle, NvDRSProfileHandle, uint32_t);

    static constexpr const wchar_t *kTempProfileName = L"UniRemoteSessionPStateBoost";

    static constexpr uint32_t makeVer(size_t sz, uint32_t ver) noexcept {
        return static_cast<uint32_t>(sz) | (ver << 16u);
    }

    static SRWLOCK &processLock() noexcept {
        static SRWLOCK lock = SRWLOCK_INIT;
        return lock;
    }

    template <typename FnPtr>
    static bool queryFn(PFN_QueryInterface qi, uint32_t id, FnPtr &out) noexcept {
        out = nullptr;
        void *raw = qi ? qi(id) : nullptr;
        if (!raw) return false;
        static_assert(sizeof(out) == sizeof(raw));
        std::memcpy(&out, &raw, sizeof(out));
        return true;
    }

    static void copyToNvUnicode(uint16_t dst[kNvApiUnicodeMax], const std::wstring &src) noexcept {
        std::memset(dst, 0, sizeof(uint16_t) * kNvApiUnicodeMax);
        const size_t n = std::min<size_t>(src.size(), static_cast<size_t>(kNvApiUnicodeMax - 1u));
        for (size_t i = 0; i < n; ++i) {
            dst[i] = static_cast<uint16_t>(src[i]);
        }
    }

    static std::wstring copyFromNvUnicode(const uint16_t src[kNvApiUnicodeMax]) {
        size_t len = 0;
        while (len < kNvApiUnicodeMax && src[len] != 0u) {
            ++len;
        }
        std::wstring out;
        out.reserve(len);
        for (size_t i = 0; i < len; ++i) {
            out.push_back(static_cast<wchar_t>(src[i]));
        }
        return out;
    }

    static bool equalsIgnoreCaseAscii(const std::wstring &a, const wchar_t *b) noexcept {
        if (!b) return false;
        size_t i = 0;
        for (; i < a.size() && b[i] != L'\0'; ++i) {
            wchar_t ca = a[i];
            wchar_t cb = b[i];
            if (ca >= L'A' && ca <= L'Z') ca = static_cast<wchar_t>(ca - L'A' + L'a');
            if (cb >= L'A' && cb <= L'Z') cb = static_cast<wchar_t>(cb - L'A' + L'a');
            if (ca != cb) return false;
        }
        return i == a.size() && b[i] == L'\0';
    }

    static std::wstring currentExeName() {
        wchar_t path[MAX_PATH]{};
        const DWORD n = GetModuleFileNameW(nullptr, path, static_cast<DWORD>(MAX_PATH));
        if (n == 0u || n >= static_cast<DWORD>(MAX_PATH)) {
            return {};
        }
        std::wstring full(path, static_cast<size_t>(n));
        const size_t sep = full.find_last_of(L"\\/");
        return (sep == std::wstring::npos) ? full : full.substr(sep + 1u);
    }

    bool loadApi() noexcept {
        module_ = LoadLibraryExW(L"nvapi64.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
        if (!module_) {
            module_ = LoadLibraryW(L"nvapi64.dll");
        }
        if (!module_) return false;

        PFN_QueryInterface qi = nullptr;
        const FARPROC rawQi = GetProcAddress(module_, "nvapi_QueryInterface");
        if (!rawQi) {
            unloadApi();
            return false;
        }
        static_assert(sizeof(qi) == sizeof(rawQi));
        std::memcpy(&qi, &rawQi, sizeof(qi));

        bool ok = true;
        ok = ok && queryFn(qi, 0x0150E828u, fnInit_);
        ok = ok && queryFn(qi, 0xD22BDD7Eu, fnUnload_);
        ok = ok && queryFn(qi, 0x0694D52Eu, fnCreateSession_);
        ok = ok && queryFn(qi, 0xDAD9CFF8u, fnDestroySession_);
        ok = ok && queryFn(qi, 0x375DBD6Bu, fnLoadSettings_);
        ok = ok && queryFn(qi, 0xFCBC7E14u, fnSaveSettings_);
        ok = ok && queryFn(qi, 0x61CD6FD6u, fnGetProfileInfo_);
        ok = ok && queryFn(qi, 0x7E4A9A0Bu, fnFindProfileByName_);
        ok = ok && queryFn(qi, 0xCC176068u, fnCreateProfile_);
        ok = ok && queryFn(qi, 0x17093206u, fnDeleteProfile_);
        ok = ok && queryFn(qi, 0xEEE566B2u, fnFindAppByName_);
        ok = ok && queryFn(qi, 0x4347A9DEu, fnCreateApp_);
        ok = ok && queryFn(qi, 0x73BF8338u, fnGetSetting_);
        ok = ok && queryFn(qi, 0x577DD202u, fnSetSetting_);
        ok = ok && queryFn(qi, 0xE4A26362u, fnDeleteSetting_);
        ok = ok && queryFn(qi, 0x53F0381Eu, fnRestoreDefaultSetting_);
        if (!ok || fnInit_() != kNvApiOk) {
            unloadApi();
            return false;
        }
        nvapiInitialized_ = true;
        return true;
    }

    void unloadApi() noexcept {
        if (nvapiInitialized_ && fnUnload_) {
            (void)fnUnload_();
            nvapiInitialized_ = false;
        }
        if (module_) {
            FreeLibrary(module_);
            module_ = nullptr;
        }
    }

    NvAPI_Status findAppByName(NvDRSSessionHandle sess,
                               uint16_t appName[kNvApiUnicodeMax],
                               NvDRSProfileHandle &outProfile) noexcept {
        outProfile = nullptr;
        auto appV1 = std::make_unique<NvDrsApplicationV1>();
        appV1->version = makeVer(sizeof(NvDrsApplicationV1), 1u);
        NvAPI_Status st = fnFindAppByName_(sess, appName, &outProfile, appV1.get());
        if (st == kNvApiIncompatibleStructVersion) {
            auto appV4 = std::make_unique<NvDrsApplicationV4>();
            appV4->version = makeVer(sizeof(NvDrsApplicationV4), 4u);
            st = fnFindAppByName_(sess, appName, &outProfile, appV4.get());
        }
        return st;
    }

    NvAPI_Status attachApp(NvDRSSessionHandle sess,
                           NvDRSProfileHandle profile,
                           const std::wstring &exeName) noexcept {
        auto appV1 = std::make_unique<NvDrsApplicationV1>();
        appV1->version = makeVer(sizeof(NvDrsApplicationV1), 1u);
        copyToNvUnicode(appV1->appName, exeName);
        copyToNvUnicode(appV1->userFriendlyName, kTempProfileName);
        NvAPI_Status st = fnCreateApp_(sess, profile, appV1.get());
        if (st == kNvApiIncompatibleStructVersion) {
            auto appV4 = std::make_unique<NvDrsApplicationV4>();
            appV4->version = makeVer(sizeof(NvDrsApplicationV4), 4u);
            copyToNvUnicode(appV4->appName, exeName);
            copyToNvUnicode(appV4->userFriendlyName, kTempProfileName);
            st = fnCreateApp_(sess, profile, appV4.get());
        }
        return st;
    }

    bool setPreferredPstate(NvDRSSessionHandle sess,
                            NvDRSProfileHandle profile,
                            uint32_t value) noexcept {
        auto setting = std::make_unique<NvDrsSettingV1>();
        setting->version = makeVer(sizeof(NvDrsSettingV1), 1u);
        setting->settingId = kPreferredPstateId;
        setting->settingType = kDrsDwordType;
        setting->settingLocation = kDrsCurrentProfileLocation;
        setting->current.u32 = value;
        return fnSetSetting_(sess, profile, setting.get()) == kNvApiOk;
    }

    void acquireAndApply() noexcept {
        try {
            const std::wstring exeName = currentExeName();
            if (exeName.empty()) return;

            AcquireSRWLockExclusive(&processLock());
            srwLocked_ = true;

            crossProcMutex_ = CreateMutexW(nullptr, FALSE, L"Local\\UniRemoteNvDrsBoostMutex");
            if (crossProcMutex_) {
                const DWORD wr = WaitForSingleObject(crossProcMutex_, 2000u);
                if (wr == WAIT_OBJECT_0 || wr == WAIT_ABANDONED) {
                    crossProcLocked_ = true;
                } else {
                    // Another instance is currently inside its ~50 ms DRS init window;
                    // skip silently rather than racing DRS or delaying startup.
                    releaseLocks();
                    return;
                }
            }

            if (!loadApi()) {
                releaseLocks();
                return;
            }

            NvDRSSessionHandle sess = nullptr;
            if (fnCreateSession_(&sess) != kNvApiOk || !sess) {
                unloadApi();
                releaseLocks();
                return;
            }

            auto closeSess = [&]() {
                if (sess) {
                    (void)fnDestroySession_(sess);
                    sess = nullptr;
                }
            };

            if (fnLoadSettings_(sess) != kNvApiOk) {
                closeSess();
                unloadApi();
                releaseLocks();
                return;
            }

            auto appNameW = std::make_unique<uint16_t[]>(kNvApiUnicodeMax);
            copyToNvUnicode(appNameW.get(), exeName);

            NvDRSProfileHandle existingProfile = nullptr;
            const NvAPI_Status findSt = findAppByName(sess, appNameW.get(), existingProfile);

            if (findSt == kNvApiOk && existingProfile) {
                auto pinfo = std::make_unique<NvDrsProfileV1>();
                pinfo->version = makeVer(sizeof(NvDrsProfileV1), 1u);
                if (fnGetProfileInfo_(sess, existingProfile, pinfo.get()) != kNvApiOk) {
                    closeSess();
                    unloadApi();
                    releaseLocks();
                    return;
                }
                const std::wstring profName = copyFromNvUnicode(pinfo->profileName);
                if (equalsIgnoreCaseAscii(profName, kTempProfileName)) {
                    // Recover an orphaned temp profile left by an abnormal exit during
                    // a previous init window; always delete it on destructor exit.
                    createdTempProfile_ = true;
                    needsRevert_ = true;
                    if (setPreferredPstate(sess, existingProfile, kPreferredPstatePreferMax) &&
                        fnSaveSettings_(sess) == kNvApiOk) {
                        active_ = true;
                    }
                    closeSess();
                    return;
                }

                // Existing user/driver profile owns this exe: inspect without clobbering.
                auto cur = std::make_unique<NvDrsSettingV1>();
                cur->version = makeVer(sizeof(NvDrsSettingV1), 1u);
                const NvAPI_Status getSt = fnGetSetting_(sess, existingProfile, kPreferredPstateId, cur.get());
                const bool hasExplicit =
                    (getSt == kNvApiOk &&
                     cur->settingLocation == kDrsCurrentProfileLocation &&
                     cur->isCurrentPredefined == 0u);
                if (hasExplicit && cur->current.u32 == kPreferredPstatePreferMax) {
                    // User already configured Prefer Maximum Performance; leave untouched.
                    active_ = true;
                    closeSess();
                    unloadApi();
                    releaseLocks();
                    return;
                }

                existingProfileName_ = profName;
                hadPrevSetting_ = hasExplicit;
                prevSettingValue_ = hasExplicit ? cur->current.u32 : 0u;

                if (setPreferredPstate(sess, existingProfile, kPreferredPstatePreferMax) &&
                    fnSaveSettings_(sess) == kNvApiOk) {
                    active_ = true;
                    needsRevert_ = true;
                }
                closeSess();
                if (!needsRevert_) {
                    unloadApi();
                    releaseLocks();
                }
                return;
            }

            if (findSt != kNvApiExecutableNotFound) {
                closeSess();
                unloadApi();
                releaseLocks();
                return;
            }

            // No profile owns this exe: create (or reuse orphaned) temporary profile.
            auto tempNameW = std::make_unique<uint16_t[]>(kNvApiUnicodeMax);
            copyToNvUnicode(tempNameW.get(), kTempProfileName);

            NvDRSProfileHandle tempProfile = nullptr;
            if (fnFindProfileByName_(sess, tempNameW.get(), &tempProfile) != kNvApiOk || !tempProfile) {
                auto pinfo = std::make_unique<NvDrsProfileV1>();
                pinfo->version = makeVer(sizeof(NvDrsProfileV1), 1u);
                copyToNvUnicode(pinfo->profileName, kTempProfileName);
                pinfo->gpuSupport = 1u; // GeForce
                if (fnCreateProfile_(sess, pinfo.get(), &tempProfile) != kNvApiOk || !tempProfile) {
                    closeSess();
                    unloadApi();
                    releaseLocks();
                    return;
                }
            }

            const NvAPI_Status appSt = attachApp(sess, tempProfile, exeName);
            if ((appSt == kNvApiOk || appSt == kNvApiExecutableAlreadyInUse) &&
                setPreferredPstate(sess, tempProfile, kPreferredPstatePreferMax) &&
                fnSaveSettings_(sess) == kNvApiOk) {
                createdTempProfile_ = true;
                active_ = true;
                needsRevert_ = true;
            }
            closeSess();
            if (!needsRevert_) {
                unloadApi();
                releaseLocks();
            }
        } catch (...) {
            unloadApi();
            releaseLocks();
        }
    }

    void revertAndRelease() noexcept {
        if (needsRevert_ && nvapiInitialized_) {
            try {
                NvDRSSessionHandle sess = nullptr;
                if (fnCreateSession_(&sess) == kNvApiOk && sess) {
                    if (fnLoadSettings_(sess) == kNvApiOk) {
                        if (createdTempProfile_) {
                            auto tempNameW = std::make_unique<uint16_t[]>(kNvApiUnicodeMax);
                            copyToNvUnicode(tempNameW.get(), kTempProfileName);
                            NvDRSProfileHandle tempProfile = nullptr;
                            if (fnFindProfileByName_(sess, tempNameW.get(), &tempProfile) == kNvApiOk &&
                                tempProfile) {
                                if (fnDeleteProfile_(sess, tempProfile) == kNvApiOk) {
                                    (void)fnSaveSettings_(sess);
                                }
                            }
                        } else if (!existingProfileName_.empty()) {
                            auto profNameW = std::make_unique<uint16_t[]>(kNvApiUnicodeMax);
                            copyToNvUnicode(profNameW.get(), existingProfileName_);
                            NvDRSProfileHandle prof = nullptr;
                            if (fnFindProfileByName_(sess, profNameW.get(), &prof) == kNvApiOk && prof) {
                                bool ok = false;
                                if (hadPrevSetting_) {
                                    ok = setPreferredPstate(sess, prof, prevSettingValue_);
                                } else {
                                    const NvAPI_Status delSt = fnDeleteSetting_(sess, prof, kPreferredPstateId);
                                    ok = (delSt == kNvApiOk || delSt == kNvApiSettingNotFound);
                                    if (!ok) {
                                        ok = (fnRestoreDefaultSetting_(sess, prof, kPreferredPstateId) == kNvApiOk);
                                    }
                                }
                                if (ok) {
                                    (void)fnSaveSettings_(sess);
                                }
                            }
                        }
                    }
                    (void)fnDestroySession_(sess);
                }
            } catch (...) {
            }
        }
        needsRevert_ = false;
        unloadApi();
        releaseLocks();
    }

    void releaseLocks() noexcept {
        if (crossProcMutex_) {
            if (crossProcLocked_) {
                ReleaseMutex(crossProcMutex_);
                crossProcLocked_ = false;
            }
            CloseHandle(crossProcMutex_);
            crossProcMutex_ = nullptr;
        }
        if (srwLocked_) {
            ReleaseSRWLockExclusive(&processLock());
            srwLocked_ = false;
        }
    }

    HMODULE module_ = nullptr;
    bool nvapiInitialized_ = false;
    bool srwLocked_ = false;
    bool crossProcLocked_ = false;
    HANDLE crossProcMutex_ = nullptr;

    bool active_ = false;
    bool needsRevert_ = false;
    bool createdTempProfile_ = false;
    bool hadPrevSetting_ = false;
    uint32_t prevSettingValue_ = 0u;
    std::wstring existingProfileName_;

    PFN_Initialize fnInit_ = nullptr;
    PFN_Unload fnUnload_ = nullptr;
    PFN_CreateSession fnCreateSession_ = nullptr;
    PFN_DestroySession fnDestroySession_ = nullptr;
    PFN_LoadSettings fnLoadSettings_ = nullptr;
    PFN_SaveSettings fnSaveSettings_ = nullptr;
    PFN_GetProfileInfo fnGetProfileInfo_ = nullptr;
    PFN_FindProfileByName fnFindProfileByName_ = nullptr;
    PFN_CreateProfile fnCreateProfile_ = nullptr;
    PFN_DeleteProfile fnDeleteProfile_ = nullptr;
    PFN_FindApplicationByName fnFindAppByName_ = nullptr;
    PFN_CreateApplication fnCreateApp_ = nullptr;
    PFN_GetSetting fnGetSetting_ = nullptr;
    PFN_SetSetting fnSetSetting_ = nullptr;
    PFN_DeleteProfileSetting fnDeleteSetting_ = nullptr;
    PFN_RestoreProfileDefaultSetting fnRestoreDefaultSetting_ = nullptr;
};

#undef UR_NVAPI_CALL

} // namespace ur::win
