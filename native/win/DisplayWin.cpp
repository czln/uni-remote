#include "DisplayWin.hpp"
#include "GpuSelectWin.hpp"
#include "TimeWin.hpp"

#include <dxgi1_6.h>
#include <wrl/client.h>

#include <algorithm>
#include <array>
#include <cmath>
#include <cstring>
#include <cwctype>
#include <limits>
#include <string_view>

using Microsoft::WRL::ComPtr;

namespace ur::win {

namespace {

// Undocumented-but-standard Windows CCD device info types for per-monitor DPI scaling.
constexpr DISPLAYCONFIG_DEVICE_INFO_TYPE kDeviceInfoGetDpiScale =
    static_cast<DISPLAYCONFIG_DEVICE_INFO_TYPE>(-3);
constexpr DISPLAYCONFIG_DEVICE_INFO_TYPE kDeviceInfoSetDpiScale =
    static_cast<DISPLAYCONFIG_DEVICE_INFO_TYPE>(-4);

struct DisplayConfigSourceDpiScaleGet {
    DISPLAYCONFIG_DEVICE_INFO_HEADER header;
    int32_t minScaleRel;
    int32_t curScaleRel;
    int32_t maxScaleRel;
};

struct DisplayConfigSourceDpiScaleSet {
    DISPLAYCONFIG_DEVICE_INFO_HEADER header;
    int32_t scaleRel;
};

static_assert(sizeof(DisplayConfigSourceDpiScaleGet) == 32,
              "Unexpected DisplayConfigSourceDpiScaleGet layout");
static_assert(sizeof(DisplayConfigSourceDpiScaleSet) == 24,
              "Unexpected DisplayConfigSourceDpiScaleSet layout");

// Windows DisplayConfig Advanced Color / HDR device info structs (defined locally
// with exact Win10/Win11 24H2 ABI layout so compilation does not depend on NTDDI_VERSION).
constexpr DISPLAYCONFIG_DEVICE_INFO_TYPE kDeviceInfoGetAdvancedColorInfo =
    static_cast<DISPLAYCONFIG_DEVICE_INFO_TYPE>(9);
constexpr DISPLAYCONFIG_DEVICE_INFO_TYPE kDeviceInfoSetAdvancedColorState =
    static_cast<DISPLAYCONFIG_DEVICE_INFO_TYPE>(10);
constexpr DISPLAYCONFIG_DEVICE_INFO_TYPE kDeviceInfoGetAdvancedColorInfo2 =
    static_cast<DISPLAYCONFIG_DEVICE_INFO_TYPE>(15);
constexpr DISPLAYCONFIG_DEVICE_INFO_TYPE kDeviceInfoSetHdrState =
    static_cast<DISPLAYCONFIG_DEVICE_INFO_TYPE>(16);

constexpr uint32_t kAdvancedColorModeHdr = 2u;

struct DisplayConfigGetAdvancedColorInfo {
    DISPLAYCONFIG_DEVICE_INFO_HEADER header;
    uint32_t value;
    uint32_t colorEncoding;
    uint32_t bitsPerColorChannel;
};

struct DisplayConfigSetAdvancedColorState {
    DISPLAYCONFIG_DEVICE_INFO_HEADER header;
    uint32_t value;
};

struct DisplayConfigGetAdvancedColorInfo2 {
    DISPLAYCONFIG_DEVICE_INFO_HEADER header;
    uint32_t value;
    uint32_t colorEncoding;
    uint32_t bitsPerColorChannel;
    uint32_t activeColorMode;
};

struct DisplayConfigSetHdrState {
    DISPLAYCONFIG_DEVICE_INFO_HEADER header;
    uint32_t value;
};

static_assert(sizeof(DisplayConfigGetAdvancedColorInfo) == 32,
              "Unexpected DisplayConfigGetAdvancedColorInfo layout");
static_assert(sizeof(DisplayConfigSetAdvancedColorState) == 24,
              "Unexpected DisplayConfigSetAdvancedColorState layout");
static_assert(sizeof(DisplayConfigGetAdvancedColorInfo2) == 36,
              "Unexpected DisplayConfigGetAdvancedColorInfo2 layout");
static_assert(sizeof(DisplayConfigSetHdrState) == 24,
              "Unexpected DisplayConfigSetHdrState layout");

constexpr std::array<int, 12> kWindowsDpiSteps = {
    100, 125, 150, 175, 200, 225, 250, 300, 350, 400, 450, 500,
};

constexpr std::array<std::pair<int, int>, 5> kAllowedSizes = {{
    {1920, 1080},
    {2560, 1600},
    {3024, 1964},
    {3840, 2160},
    {3520, 1980},
}};

constexpr uint32_t kOpenPollTimeoutMs = 3000;
constexpr uint32_t kOpenPollSliceMs = 50;
constexpr uint32_t kPromoteInitialWaitMs = 1200;
constexpr uint32_t kPromotePollSliceMs = 50;
constexpr uint32_t kPromoteRetryAfterPolls = 10;
constexpr uint32_t kPromoteUnchangedLimit = 24;
constexpr uint32_t kRetireInitialWaitMs = 300;
constexpr uint64_t kRestoreTimeoutUs = 5000000ULL;
constexpr uint64_t kRestoreRetryGapUs = 250000ULL;
constexpr uint32_t kMaxRestoreRetries = 6;
constexpr double kHzTolerance = 1.5;

class ScopedPerMonitorDpi final {
public:
    ScopedPerMonitorDpi() noexcept
        : prev_(SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)) {}

    ~ScopedPerMonitorDpi() noexcept {
        if (prev_ != nullptr) {
            SetThreadDpiAwarenessContext(prev_);
        }
    }

    ScopedPerMonitorDpi(const ScopedPerMonitorDpi &) = delete;
    ScopedPerMonitorDpi &operator=(const ScopedPerMonitorDpi &) = delete;

private:
    DPI_AWARENESS_CONTEXT prev_ = nullptr;
};

bool wcsEqualsIgnoreCase(std::wstring_view a, std::wstring_view b) noexcept {
    if (a.size() != b.size()) return false;
    for (size_t i = 0; i < a.size(); ++i) {
        if (std::towlower(a[i]) != std::towlower(b[i])) return false;
    }
    return true;
}

double rationalToHz(const DISPLAYCONFIG_RATIONAL &r) noexcept {
    if (r.Denominator == 0 || r.Numerator == 0) return 0.0;
    const double hz = static_cast<double>(r.Numerator) / static_cast<double>(r.Denominator);
    return (std::isfinite(hz) && hz >= 20.0 && hz <= 500.0) ? hz : 0.0;
}

bool queryDisplayConfig(
    UINT32 flags,
    std::vector<DISPLAYCONFIG_PATH_INFO> &paths,
    std::vector<DISPLAYCONFIG_MODE_INFO> &modes) {
    paths.clear();
    modes.clear();

    for (int attempt = 0; attempt < 8; ++attempt) {
        UINT32 pathCount = 0;
        UINT32 modeCount = 0;
        const LONG sizeStatus = GetDisplayConfigBufferSizes(flags, &pathCount, &modeCount);
        if (sizeStatus != ERROR_SUCCESS) return false;
        if (pathCount == 0) {
            paths.clear();
            modes.clear();
            return true;
        }

        paths.resize(pathCount);
        modes.resize(modeCount);
        const LONG queryStatus = QueryDisplayConfig(
            flags,
            &pathCount,
            paths.data(),
            &modeCount,
            modes.empty() ? nullptr : modes.data(),
            nullptr);
        if (queryStatus == ERROR_SUCCESS) {
            paths.resize(pathCount);
            modes.resize(modeCount);
            return true;
        }
        if (queryStatus != ERROR_INSUFFICIENT_BUFFER) {
            paths.clear();
            modes.clear();
            return false;
        }
    }

    paths.clear();
    modes.clear();
    return false;
}

std::wstring querySourceDeviceName(LUID adapterId, uint32_t sourceId) {
    DISPLAYCONFIG_SOURCE_DEVICE_NAME name{};
    name.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME;
    name.header.size = sizeof(name);
    name.header.adapterId = adapterId;
    name.header.id = sourceId;
    if (DisplayConfigGetDeviceInfo(&name.header) != ERROR_SUCCESS) {
        return {};
    }
    return std::wstring(name.viewGdiDeviceName);
}

std::wstring queryTargetFriendlyName(LUID adapterId, uint32_t targetId) {
    DISPLAYCONFIG_TARGET_DEVICE_NAME name{};
    name.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME;
    name.header.size = sizeof(name);
    name.header.adapterId = adapterId;
    name.header.id = targetId;
    if (DisplayConfigGetDeviceInfo(&name.header) != ERROR_SUCCESS) {
        return {};
    }
    return std::wstring(name.monitorFriendlyDeviceName);
}

bool getSourceDpiScale(
    LUID adapterId, uint32_t sourceId, DisplayConfigSourceDpiScaleGet &out) noexcept {
    out = {};
    out.header.type = kDeviceInfoGetDpiScale;
    out.header.size = sizeof(out);
    out.header.adapterId = adapterId;
    out.header.id = sourceId;
    return DisplayConfigGetDeviceInfo(&out.header) == ERROR_SUCCESS;
}

bool setSourceDpiScale(LUID adapterId, uint32_t sourceId, int32_t scaleRel) noexcept {
    DisplayConfigSourceDpiScaleSet req{};
    req.header.type = kDeviceInfoSetDpiScale;
    req.header.size = sizeof(req);
    req.header.adapterId = adapterId;
    req.header.id = sourceId;
    req.scaleRel = scaleRel;
    return DisplayConfigSetDeviceInfo(&req.header) == ERROR_SUCCESS;
}

const DISPLAYCONFIG_SOURCE_MODE *findSourceMode(
    const DISPLAYCONFIG_PATH_INFO &path,
    const std::vector<DISPLAYCONFIG_MODE_INFO> &modes) noexcept {
    const UINT32 idx = path.sourceInfo.modeInfoIdx;
    if (idx == DISPLAYCONFIG_PATH_MODE_IDX_INVALID || idx >= modes.size()) return nullptr;
    if (modes[idx].infoType != DISPLAYCONFIG_MODE_INFO_TYPE_SOURCE) return nullptr;
    return &modes[idx].sourceMode;
}

double extractPathRefreshHz(
    const DISPLAYCONFIG_PATH_INFO &path,
    const std::vector<DISPLAYCONFIG_MODE_INFO> &modes) noexcept {
    const double pathHz = rationalToHz(path.targetInfo.refreshRate);
    if (pathHz > 0.0) return pathHz;

    const UINT32 idx = path.targetInfo.modeInfoIdx;
    if (idx != DISPLAYCONFIG_PATH_MODE_IDX_INVALID &&
        idx < modes.size() &&
        modes[idx].infoType == DISPLAYCONFIG_MODE_INFO_TYPE_TARGET) {
        return rationalToHz(modes[idx].targetMode.targetVideoSignalInfo.vSyncFreq);
    }
    return 0.0;
}

std::vector<std::wstring> enumerateActiveGdiDevices() {
    std::vector<std::wstring> result;
    for (DWORD i = 0;; ++i) {
        DISPLAY_DEVICEW dd{};
        dd.cb = sizeof(dd);
        if (!EnumDisplayDevicesW(nullptr, i, &dd, 0)) break;
        if ((dd.StateFlags & DISPLAY_DEVICE_ATTACHED_TO_DESKTOP) != 0 && dd.DeviceName[0] != L'\0') {
            result.emplace_back(dd.DeviceName);
        }
    }
    return result;
}

struct SourceKey {
    LUID adapterId{};
    uint32_t sourceId = 0;

    bool operator==(const SourceKey &other) const noexcept {
        return luidEqual(adapterId, other.adapterId) && sourceId == other.sourceId;
    }
};

bool containsSourceKey(const std::vector<SourceKey> &keys, LUID adapterId, uint32_t sourceId) noexcept {
    for (const auto &k : keys) {
        if (luidEqual(k.adapterId, adapterId) && k.sourceId == sourceId) return true;
    }
    return false;
}

#ifndef UR_WIN_VDD_BACKEND_IMPL
class NullVddBackend final : public IVddBackend {
public:
    bool isSupported() const override { return false; }
    bool createMonitor(const VddMonitorSpec &, VddMonitorHandle &) override { return false; }
    bool destroyMonitor(const VddMonitorHandle &) override { return false; }
    bool isMonitorAlive(const VddMonitorHandle &) const override { return false; }
};
#endif

} // namespace

#ifndef UR_WIN_VDD_BACKEND_IMPL
std::unique_ptr<IVddBackend> createDefaultVddBackend() {
    return std::make_unique<NullVddBackend>();
}
#endif

DisplayManager::DisplayManager()
    : backend_(createDefaultVddBackend()) {}

DisplayManager::DisplayManager(std::unique_ptr<IVddBackend> backend)
    : backend_(std::move(backend)) {}

DisplayManager::~DisplayManager() {
    std::lock_guard<std::mutex> lock(mu_);
    nextVddHdr_ = false;
    activeVddHdr_ = false;
    if (slots_.empty()) return;

    std::vector<ActiveSlot> leaked;
    leaked.reserve(slots_.size());
    for (auto &kv : slots_) {
        leaked.push_back(std::move(kv.second));
    }
    slots_.clear();

    for (auto &slot : leaked) {
        try {
            (void)retireSlotLocked(std::move(slot), true);
        } catch (...) {
            // Best-effort cleanup on process exit / DLL unload; never throw.
        }
    }
}

bool DisplayManager::isSupportedSize(int width, int height) noexcept {
    for (const auto &[w, h] : kAllowedSizes) {
        if (width == w && height == h) return true;
    }
    return false;
}

int DisplayManager::normalizeFps(int fps) noexcept {
    if (fps == 30 || fps == 60) return 60;
    if (fps == 120) return 120;
    return 0;
}

int DisplayManager::desiredDpiPercent(int width) noexcept {
    return width >= 2560 ? 200 : 100;
}

int32_t DisplayManager::computeRelativeDpiScale(
    int desiredPercent, int32_t minScaleRel, int32_t maxScaleRel) noexcept {
    if (minScaleRel > maxScaleRel) return 0;

    int32_t desiredIdx = -1;
    for (size_t i = 0; i < kWindowsDpiSteps.size(); ++i) {
        if (kWindowsDpiSteps[i] == desiredPercent) {
            desiredIdx = static_cast<int32_t>(i);
            break;
        }
    }
    if (desiredIdx < 0) return 0;

    // In Windows CCD, minScaleRel <= 0 always corresponds to 100% (index 0),
    // so recommendedIdx = -minScaleRel and desiredRel = desiredIdx + minScaleRel.
    const int32_t desiredRel = desiredIdx + minScaleRel;
    return std::clamp(desiredRel, minScaleRel, maxScaleRel);
}

uint64_t DisplayManager::selectPreferredRenderGpuLuid() {
    ComPtr<IDXGIFactory1> factory;
    if (FAILED(CreateDXGIFactory1(IID_PPV_ARGS(&factory))) || !factory) {
        return 0;
    }

    const GpuVendorPref vendorPref = preferredGpuVendorFromEnv();
    bool found = false;
    int bestRank = -1;
    SIZE_T bestVram = 0;
    LUID bestLuid{};

    for (UINT idx = 0;; ++idx) {
        ComPtr<IDXGIAdapter1> adapter;
        const HRESULT hr = factory->EnumAdapters1(idx, &adapter);
        if (hr == DXGI_ERROR_NOT_FOUND) break;
        if (FAILED(hr) || !adapter) continue;

        DXGI_ADAPTER_DESC1 desc{};
        if (FAILED(adapter->GetDesc1(&desc))) continue;
        const int rank = hardwareGpuPriority(desc, vendorPref);
        if (rank < 0) continue;

        if (!found || rank > bestRank ||
            (rank == bestRank && desc.DedicatedVideoMemory > bestVram)) {
            found = true;
            bestRank = rank;
            bestVram = desc.DedicatedVideoMemory;
            bestLuid = desc.AdapterLuid;
        }
    }

    return found ? luidToU64(bestLuid) : 0;
}

bool DisplayManager::supported() const {
    std::lock_guard<std::mutex> lock(mu_);
    return backend_ != nullptr && backend_->isSupported();
}

bool DisplayManager::isWin11_24H2OrNewer() noexcept {
    const HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
    if (!ntdll) return false;

    using RtlGetVersionFn = LONG(WINAPI *)(OSVERSIONINFOW *);
    const FARPROC proc = GetProcAddress(ntdll, "RtlGetVersion");
    if (!proc) return false;

    RtlGetVersionFn rtlGetVersion = nullptr;
    static_assert(sizeof(rtlGetVersion) == sizeof(proc));
    std::memcpy(&rtlGetVersion, &proc, sizeof(rtlGetVersion));

    OSVERSIONINFOW vi{};
    vi.dwOSVersionInfoSize = sizeof(vi);
    if (rtlGetVersion(&vi) != 0) return false;

    return vi.dwMajorVersion > 10u ||
           (vi.dwMajorVersion == 10u && vi.dwBuildNumber >= 26100u);
}

bool DisplayManager::queryTargetHdrActive(LUID adapterId, uint32_t targetId) noexcept {
    // Win11 24H2+: GET_ADVANCED_COLOR_INFO_2 cleanly distinguishes HDR from WCG/ACM.
    DisplayConfigGetAdvancedColorInfo2 info2{};
    info2.header.type = kDeviceInfoGetAdvancedColorInfo2;
    info2.header.size = sizeof(info2);
    info2.header.adapterId = adapterId;
    info2.header.id = targetId;
    if (DisplayConfigGetDeviceInfo(&info2.header) == ERROR_SUCCESS) {
        const bool active = (info2.value & 0x2u) != 0u;
        return active && info2.activeColorMode == kAdvancedColorModeHdr;
    }

    // Fallback for pre-24H2 builds: GET_ADVANCED_COLOR_INFO.
    DisplayConfigGetAdvancedColorInfo info1{};
    info1.header.type = kDeviceInfoGetAdvancedColorInfo;
    info1.header.size = sizeof(info1);
    info1.header.adapterId = adapterId;
    info1.header.id = targetId;
    if (DisplayConfigGetDeviceInfo(&info1.header) == ERROR_SUCCESS) {
        const bool enabled = (info1.value & 0x2u) != 0u;
        const bool wideColorEnforced = (info1.value & 0x4u) != 0u;
        return enabled && !wideColorEnforced;
    }
    return false;
}

bool DisplayManager::enableTargetHdr(LUID adapterId, uint32_t targetId) noexcept {
    if (queryTargetHdrActive(adapterId, targetId)) {
        return true;
    }

    // Win11 24H2+: SET_HDR_STATE toggles HDR cleanly without engaging ACM/WCG.
    DisplayConfigSetHdrState setHdr{};
    setHdr.header.type = kDeviceInfoSetHdrState;
    setHdr.header.size = sizeof(setHdr);
    setHdr.header.adapterId = adapterId;
    setHdr.header.id = targetId;
    setHdr.value = 1u;
    if (DisplayConfigSetDeviceInfo(&setHdr.header) == ERROR_SUCCESS) {
        return true;
    }

    // Fallback for older builds: SET_ADVANCED_COLOR_STATE.
    DisplayConfigSetAdvancedColorState setAc{};
    setAc.header.type = kDeviceInfoSetAdvancedColorState;
    setAc.header.size = sizeof(setAc);
    setAc.header.adapterId = adapterId;
    setAc.header.id = targetId;
    setAc.value = 1u;
    return DisplayConfigSetDeviceInfo(&setAc.header) == ERROR_SUCCESS;
}

bool DisplayManager::isHdrSupported(bool virtualDisplay, uint32_t displayId) const {
    if (virtualDisplay) {
        if (!isWin11_24H2OrNewer()) return false;
        std::lock_guard<std::mutex> lock(mu_);
        return backend_ != nullptr && backend_->isSupported() && backend_->supportsHdr10();
    }

    std::vector<DISPLAYCONFIG_PATH_INFO> activePaths;
    std::vector<DISPLAYCONFIG_MODE_INFO> activeModes;
    if (!queryDisplayConfig(QDC_ONLY_ACTIVE_PATHS, activePaths, activeModes) ||
        activePaths.empty()) {
        return false;
    }

    const DISPLAYCONFIG_PATH_INFO *selected = nullptr;
    if (displayId != 0u) {
        for (const auto &p : activePaths) {
            if (p.targetInfo.id == displayId) {
                selected = &p;
                break;
            }
        }
    }
    if (!selected) {
        for (const auto &p : activePaths) {
            const auto *srcMode = findSourceMode(p, activeModes);
            if (srcMode && srcMode->position.x == 0 && srcMode->position.y == 0) {
                selected = &p;
                break;
            }
        }
    }
    if (!selected) {
        selected = &activePaths[0];
    }

    return queryTargetHdrActive(selected->targetInfo.adapterId, selected->targetInfo.id);
}

void DisplayManager::setNextVddHdr(bool enable) {
    std::lock_guard<std::mutex> lock(mu_);
    nextVddHdr_ = enable;
}

bool DisplayManager::isActiveVddHdr() const {
    std::lock_guard<std::mutex> lock(mu_);
    return activeVddHdr_;
}

bool DisplayManager::captureSnapshot(TopologySnapshot &out) {
    out = {};

    if (!queryDisplayConfig(QDC_ONLY_ACTIVE_PATHS, out.activePaths, out.activeModes)) {
        return false;
    }

    for (const auto &path : out.activePaths) {
        const TargetKey key{path.targetInfo.adapterId, path.targetInfo.id};
        if (std::find(out.activeTargets.begin(), out.activeTargets.end(), key) ==
            out.activeTargets.end()) {
            out.activeTargets.push_back(key);
        }

        const auto *srcMode = findSourceMode(path, out.activeModes);
        if (srcMode && srcMode->position.x == 0 && srcMode->position.y == 0 && !out.hasPrimary) {
            out.hasPrimary = true;
            out.primarySourceAdapterId = path.sourceInfo.adapterId;
            out.primarySourceId = path.sourceInfo.id;
            out.primaryTargetAdapterId = path.targetInfo.adapterId;
            out.primaryTargetId = path.targetInfo.id;
            out.primaryDeviceName = querySourceDeviceName(path.sourceInfo.adapterId, path.sourceInfo.id);

            DisplayConfigSourceDpiScaleGet dpi{};
            if (getSourceDpiScale(path.sourceInfo.adapterId, path.sourceInfo.id, dpi)) {
                out.primaryDpiRel = dpi.curScaleRel;
            }
        }
    }

    std::vector<DISPLAYCONFIG_PATH_INFO> allPaths;
    std::vector<DISPLAYCONFIG_MODE_INFO> allModes;
    if (queryDisplayConfig(QDC_ALL_PATHS, allPaths, allModes)) {
        for (const auto &path : allPaths) {
            if (!path.targetInfo.targetAvailable) continue;
            const TargetKey key{path.targetInfo.adapterId, path.targetInfo.id};
            if (std::find(out.availableTargets.begin(), out.availableTargets.end(), key) ==
                out.availableTargets.end()) {
                out.availableTargets.push_back(key);
            }
        }
    }

    out.activeGdiDevices = enumerateActiveGdiDevices();
    return true;
}

bool DisplayManager::findVirtualTarget(
    const VddMonitorHandle &mon,
    const TopologySnapshot &before,
    LUID &outAdapterId,
    uint32_t &outSourceId,
    uint32_t &outTargetId,
    std::wstring &outDeviceName,
    double &outHz) {
    std::vector<DISPLAYCONFIG_PATH_INFO> allPaths;
    std::vector<DISPLAYCONFIG_MODE_INFO> allModes;
    if (!queryDisplayConfig(QDC_ALL_PATHS, allPaths, allModes)) {
        return false;
    }

    std::vector<SourceKey> activePhysicalSources;
    for (const auto &p : allPaths) {
        if ((p.flags & DISPLAYCONFIG_PATH_ACTIVE) == 0) continue;
        const TargetKey key{p.targetInfo.adapterId, p.targetInfo.id};
        const bool existedBefore =
            std::find(before.activeTargets.begin(), before.activeTargets.end(), key) !=
            before.activeTargets.end();
        if (existedBefore) {
            activePhysicalSources.push_back({p.sourceInfo.adapterId, p.sourceInfo.id});
        }
    }

    auto pickBestPathForTarget = [&](LUID targetAdapter, uint32_t targetId) -> const DISPLAYCONFIG_PATH_INFO * {
        const DISPLAYCONFIG_PATH_INFO *activeMatch = nullptr;
        const DISPLAYCONFIG_PATH_INFO *unusedSourceMatch = nullptr;
        const DISPLAYCONFIG_PATH_INFO *anyAvailableMatch = nullptr;

        for (const auto &p : allPaths) {
            if (!p.targetInfo.targetAvailable) continue;
            if (!luidEqual(p.targetInfo.adapterId, targetAdapter) || p.targetInfo.id != targetId) {
                continue;
            }
            if ((p.flags & DISPLAYCONFIG_PATH_ACTIVE) != 0) {
                activeMatch = &p;
                break;
            }
            if (!unusedSourceMatch &&
                !containsSourceKey(activePhysicalSources, p.sourceInfo.adapterId, p.sourceInfo.id)) {
                unusedSourceMatch = &p;
            }
            if (!anyAvailableMatch) {
                anyAvailableMatch = &p;
            }
        }
        if (activeMatch) return activeMatch;
        if (unusedSourceMatch) return unusedSourceMatch;
        return anyAvailableMatch;
    };

    const DISPLAYCONFIG_PATH_INFO *matched = nullptr;

    // Strategy (a1): Exact adapter LUID + targetId from backend.
    if (!luidIsZero(mon.adapterLuid) && mon.targetId != 0) {
        matched = pickBestPathForTarget(mon.adapterLuid, mon.targetId);
    }

    // Strategy (a2): Exact GDI device name from backend (e.g. \\.\DISPLAY2).
    if (!matched && !mon.deviceName.empty()) {
        for (const auto &p : allPaths) {
            if (!p.targetInfo.targetAvailable) continue;
            if ((p.flags & DISPLAYCONFIG_PATH_ACTIVE) == 0) continue;
            const std::wstring dev = querySourceDeviceName(p.sourceInfo.adapterId, p.sourceInfo.id);
            if (!dev.empty() && wcsEqualsIgnoreCase(dev, mon.deviceName)) {
                matched = &p;
                break;
            }
        }
    }

    // Strategy (a3): Friendly monitor name from backend, preferring newly arrived targets.
    if (!matched && !mon.friendlyName.empty()) {
        for (const auto &p : allPaths) {
            if (!p.targetInfo.targetAvailable) continue;
            const TargetKey key{p.targetInfo.adapterId, p.targetInfo.id};
            const bool existedBefore =
                std::find(before.availableTargets.begin(), before.availableTargets.end(), key) !=
                before.availableTargets.end();
            if (existedBefore) continue;
            const std::wstring friendly = queryTargetFriendlyName(p.targetInfo.adapterId, p.targetInfo.id);
            if (!friendly.empty() && wcsEqualsIgnoreCase(friendly, mon.friendlyName)) {
                matched = pickBestPathForTarget(p.targetInfo.adapterId, p.targetInfo.id);
                break;
            }
        }
    }

    // Strategy (b1a): Diff available CCD targets against pre-open snapshot,
    // preferring the backend's reported adapter LUID when provided.
    if (!matched && !luidIsZero(mon.adapterLuid)) {
        for (const auto &p : allPaths) {
            if (!p.targetInfo.targetAvailable) continue;
            if (!luidEqual(p.targetInfo.adapterId, mon.adapterLuid)) continue;
            const TargetKey key{p.targetInfo.adapterId, p.targetInfo.id};
            const bool existedBefore =
                std::find(before.availableTargets.begin(), before.availableTargets.end(), key) !=
                before.availableTargets.end();
            if (!existedBefore) {
                matched = pickBestPathForTarget(p.targetInfo.adapterId, p.targetInfo.id);
                if (matched) break;
            }
        }
    }

    // Strategy (b1b): Diff available CCD targets across any adapter (handles cases
    // where backend reports render adapter LUID while CCD uses the indirect adapter LUID).
    if (!matched) {
        for (const auto &p : allPaths) {
            if (!p.targetInfo.targetAvailable) continue;
            const TargetKey key{p.targetInfo.adapterId, p.targetInfo.id};
            const bool existedBefore =
                std::find(before.availableTargets.begin(), before.availableTargets.end(), key) !=
                before.availableTargets.end();
            if (!existedBefore) {
                matched = pickBestPathForTarget(p.targetInfo.adapterId, p.targetInfo.id);
                if (matched) break;
            }
        }
    }

    // Strategy (b2): Diff newly active CCD targets against pre-open active targets.
    if (!matched) {
        for (const auto &p : allPaths) {
            if (!p.targetInfo.targetAvailable) continue;
            if ((p.flags & DISPLAYCONFIG_PATH_ACTIVE) == 0) continue;
            const TargetKey key{p.targetInfo.adapterId, p.targetInfo.id};
            const bool wasActiveBefore =
                std::find(before.activeTargets.begin(), before.activeTargets.end(), key) !=
                before.activeTargets.end();
            if (!wasActiveBefore) {
                matched = &p;
                break;
            }
        }
    }

    // Strategy (b3): Diff newly attached GDI display devices via EnumDisplayDevicesW.
    if (!matched) {
        const auto nowDevices = enumerateActiveGdiDevices();
        for (const auto &dev : nowDevices) {
            const bool existedBefore = std::any_of(
                before.activeGdiDevices.begin(),
                before.activeGdiDevices.end(),
                [&](const std::wstring &oldDev) { return wcsEqualsIgnoreCase(oldDev, dev); });
            if (existedBefore) continue;

            for (const auto &p : allPaths) {
                if ((p.flags & DISPLAYCONFIG_PATH_ACTIVE) == 0) continue;
                const std::wstring srcDev = querySourceDeviceName(p.sourceInfo.adapterId, p.sourceInfo.id);
                if (!srcDev.empty() && wcsEqualsIgnoreCase(srcDev, dev)) {
                    matched = &p;
                    break;
                }
            }
            if (matched) break;
        }
    }

    if (!matched) return false;

    outAdapterId = matched->targetInfo.adapterId;
    outSourceId = matched->sourceInfo.id;
    outTargetId = matched->targetInfo.id;
    outDeviceName = querySourceDeviceName(matched->sourceInfo.adapterId, matched->sourceInfo.id);
    if (outDeviceName.empty() && !mon.deviceName.empty()) {
        outDeviceName = mon.deviceName;
    }
    outHz = extractPathRefreshHz(*matched, allModes);
    return true;
}

uint64_t DisplayManager::open(int width, int height, int fps, bool exclusive) {
    if (!isSupportedSize(width, height)) {
        std::lock_guard<std::mutex> lock(mu_);
        nextVddHdr_ = false;
        return 0;
    }
    const int normFps = normalizeFps(fps);
    if (normFps == 0) {
        std::lock_guard<std::mutex> lock(mu_);
        nextVddHdr_ = false;
        return 0;
    }

    std::lock_guard<std::mutex> lock(mu_);
    const bool requestedHdr = nextVddHdr_;
    nextVddHdr_ = false;
    activeVddHdr_ = false;

    if (!backend_ || !backend_->isSupported()) return 0;
    if (!slots_.empty()) return 0;

    // Ensure no prior retirement is still settling before snapshotting topology.
    for (auto &kv : restores_) {
        if (kv.second.status == RestoreStatus::Pending) {
            if (evaluateRestoreLocked(kv.second) == 0) {
                return 0;
            }
        }
    }

    TopologySnapshot before;
    if (!captureSnapshot(before)) return 0;

    const bool wantHdr = requestedHdr && isWin11_24H2OrNewer() && backend_->supportsHdr10();

    VddMonitorSpec spec{};
    spec.width = width;
    spec.height = height;
    spec.fps = normFps;
    spec.renderLuid = selectPreferredRenderGpuLuid();
    spec.hdr10 = wantHdr;

    VddMonitorHandle mon{};
    if (!backend_->createMonitor(spec, mon)) {
        return 0;
    }

    LUID virtAdapterId{};
    uint32_t virtSourceId = 0;
    uint32_t virtTargetId = 0;
    std::wstring virtDeviceName;
    double liveHz = 0.0;

    bool found = false;
    const uint64_t deadlineUs = nowUS() + static_cast<uint64_t>(kOpenPollTimeoutMs) * 1000ULL;
    for (;;) {
        if (!backend_->isMonitorAlive(mon)) {
            break;
        }
        if (findVirtualTarget(
                mon, before, virtAdapterId, virtSourceId, virtTargetId, virtDeviceName, liveHz)) {
            found = true;
            break;
        }
        if (nowUS() >= deadlineUs) {
            break;
        }
        Sleep(kOpenPollSliceMs);
    }

    if (!found) {
        (void)backend_->destroyMonitor(mon);
        return 0;
    }

    uint64_t handle = nextHandle_++;
    if (handle == 0) handle = nextHandle_++;

    ActiveSlot slot{};
    slot.handle = handle;
    slot.width = width;
    slot.height = height;
    slot.fps = normFps;
    slot.exclusive = exclusive;
    slot.renderLuid = spec.renderLuid;
    slot.monitor = std::move(mon);
    slot.before = std::move(before);
    slot.virtualAdapterId = virtAdapterId;
    slot.virtualSourceId = virtSourceId;
    slot.virtualTargetId = virtTargetId;
    slot.deviceName = std::move(virtDeviceName);
    slot.hdrRequested = wantHdr;
    slot.hdrActive = false;
    slot.verifiedHz = (liveHz > 0.0 && std::abs(liveHz - static_cast<double>(normFps)) < kHzTolerance)
                          ? liveHz
                          : 0.0;

    slots_.emplace(handle, std::move(slot));
    return handle;
}

uint32_t DisplayManager::displayId(uint64_t handle) const {
    std::lock_guard<std::mutex> lock(mu_);
    if (handle == 0 || slots_.find(handle) == slots_.end()) return 0;
    // Chromium's Electron display.id on Windows is an internal hash of the GDI
    // device name, not a CCD targetId; return 0 so JS resolves it post-promotion
    // via screen.getPrimaryDisplay().
    return 0;
}

double DisplayManager::refreshHz(uint64_t handle) const {
    std::lock_guard<std::mutex> lock(mu_);
    const auto it = slots_.find(handle);
    if (it == slots_.end()) return 0.0;
    if (it->second.verifiedHz > 0.0) return it->second.verifiedHz;
    return static_cast<double>(it->second.fps);
}

bool DisplayManager::queryLiveVirtualState(
    LUID targetAdapterId,
    uint32_t targetId,
    const std::wstring &knownDeviceName,
    LiveVirtualState &out) {
    out = {};
    ScopedPerMonitorDpi dpiGuard;

    std::vector<DISPLAYCONFIG_PATH_INFO> activePaths;
    std::vector<DISPLAYCONFIG_MODE_INFO> activeModes;
    if (!queryDisplayConfig(QDC_ONLY_ACTIVE_PATHS, activePaths, activeModes)) {
        return false;
    }

    bool hasOtherActiveTarget = false;
    for (const auto &p : activePaths) {
        if (!luidEqual(p.targetInfo.adapterId, targetAdapterId) || p.targetInfo.id != targetId) {
            hasOtherActiveTarget = true;
            continue;
        }
        if (out.pathActive) continue;

        const auto *srcMode = findSourceMode(p, activeModes);
        if (!srcMode) continue;

        out.pathActive = true;
        out.atOrigin = (srcMode->position.x == 0 && srcMode->position.y == 0);
        out.width = srcMode->width;
        out.height = srcMode->height;
        out.refreshHz = extractPathRefreshHz(p, activeModes);
        out.sourceAdapterId = p.sourceInfo.adapterId;
        out.sourceId = p.sourceInfo.id;
        out.deviceName = querySourceDeviceName(p.sourceInfo.adapterId, p.sourceInfo.id);
        if (out.deviceName.empty()) {
            out.deviceName = knownDeviceName;
        }
    }

    if (!out.pathActive) return false;
    out.soleActiveMonitor = !hasOtherActiveTarget;

    const HMONITOR hMon = MonitorFromPoint(POINT{0, 0}, MONITOR_DEFAULTTOPRIMARY);
    if (hMon != nullptr) {
        MONITORINFOEXW mi{};
        mi.cbSize = sizeof(mi);
        if (GetMonitorInfoW(hMon, &mi) != FALSE) {
            const bool primaryFlag = (mi.dwFlags & MONITORINFOF_PRIMARY) != 0;
            const bool rectAtOrigin = (mi.rcMonitor.left == 0 && mi.rcMonitor.top == 0);
            const LONG monW = mi.rcMonitor.right - mi.rcMonitor.left;
            const LONG monH = mi.rcMonitor.bottom - mi.rcMonitor.top;
            const bool dimsMatch =
                monW == static_cast<LONG>(out.width) && monH == static_cast<LONG>(out.height);
            const bool nameMatch =
                out.deviceName.empty() || wcsEqualsIgnoreCase(mi.szDevice, out.deviceName);
            out.isPrimaryMonitor = primaryFlag && rectAtOrigin && dimsMatch && nameMatch;
            if (out.deviceName.empty() && mi.szDevice[0] != L'\0' && out.atOrigin && dimsMatch) {
                out.deviceName = mi.szDevice;
            }
        }
    }

    return true;
}

bool DisplayManager::applyPromotionTopology(ActiveSlot &slot) {
    std::vector<DISPLAYCONFIG_PATH_INFO> allPaths;
    std::vector<DISPLAYCONFIG_MODE_INFO> allModes;
    if (!queryDisplayConfig(QDC_ALL_PATHS, allPaths, allModes)) {
        return false;
    }

    // Collect currently active physical paths only in extended mode (!slot.exclusive).
    // In exclusive mode, physical display paths are omitted from newPaths so
    // SetDisplayConfig transiently deactivates them while keeping the virtual
    // display as the sole active monitor at (0, 0).
    std::vector<const DISPLAYCONFIG_PATH_INFO *> physicalPaths;
    std::vector<SourceKey> physicalSourceKeys;
    bool hasPhysicalBounds = false;
    LONG minPhysX = std::numeric_limits<LONG>::max();

    if (!slot.exclusive) {
        for (const auto &p : allPaths) {
            if ((p.flags & DISPLAYCONFIG_PATH_ACTIVE) == 0) continue;
            if (luidEqual(p.targetInfo.adapterId, slot.virtualAdapterId) &&
                p.targetInfo.id == slot.virtualTargetId) {
                continue;
            }
            const auto *srcMode = findSourceMode(p, allModes);
            if (!srcMode) continue;

            bool duplicate = false;
            for (const auto *existing : physicalPaths) {
                if (luidEqual(existing->sourceInfo.adapterId, p.sourceInfo.adapterId) &&
                    existing->sourceInfo.id == p.sourceInfo.id &&
                    luidEqual(existing->targetInfo.adapterId, p.targetInfo.adapterId) &&
                    existing->targetInfo.id == p.targetInfo.id) {
                    duplicate = true;
                    break;
                }
            }
            if (duplicate) continue;

            physicalPaths.push_back(&p);
            if (!containsSourceKey(physicalSourceKeys, p.sourceInfo.adapterId, p.sourceInfo.id)) {
                physicalSourceKeys.push_back({p.sourceInfo.adapterId, p.sourceInfo.id});
            }
            if (!hasPhysicalBounds || srcMode->position.x < minPhysX) {
                minPhysX = srcMode->position.x;
                hasPhysicalBounds = true;
            }
        }
    }

    // Find the best CCD path for our virtual target (prefer active, then matching/unused sourceId).
    const DISPLAYCONFIG_PATH_INFO *virtualBase = nullptr;
    const DISPLAYCONFIG_PATH_INFO *virtualPreferredSource = nullptr;
    const DISPLAYCONFIG_PATH_INFO *virtualUnusedSource = nullptr;
    const DISPLAYCONFIG_PATH_INFO *virtualFallback = nullptr;
    for (const auto &p : allPaths) {
        if (!p.targetInfo.targetAvailable) continue;
        if (!luidEqual(p.targetInfo.adapterId, slot.virtualAdapterId) ||
            p.targetInfo.id != slot.virtualTargetId) {
            continue;
        }
        const bool sourceConflict =
            !slot.exclusive &&
            containsSourceKey(physicalSourceKeys, p.sourceInfo.adapterId, p.sourceInfo.id);
        if ((p.flags & DISPLAYCONFIG_PATH_ACTIVE) != 0 && !sourceConflict) {
            virtualBase = &p;
            break;
        }
        if (!virtualPreferredSource && !sourceConflict &&
            p.sourceInfo.id == slot.virtualSourceId) {
            virtualPreferredSource = &p;
        }
        if (!virtualUnusedSource && !sourceConflict) {
            virtualUnusedSource = &p;
        }
        if (!virtualFallback) {
            virtualFallback = &p;
        }
    }
    if (!virtualBase) {
        virtualBase = virtualPreferredSource
                          ? virtualPreferredSource
                          : (virtualUnusedSource ? virtualUnusedSource : virtualFallback);
    }
    if (!virtualBase) return false;

    std::vector<DISPLAYCONFIG_PATH_INFO> newPaths;
    std::vector<DISPLAYCONFIG_MODE_INFO> newModes;
    newPaths.reserve(slot.exclusive ? 1u : (physicalPaths.size() + 1u));
    newModes.reserve(slot.exclusive ? 2u : (physicalPaths.size() * 2u + 2u));

    if (!slot.exclusive && !physicalPaths.empty()) {
        // Map physical source keys to shared shifted source mode indices (preserves clone groups).
        struct ShiftedSource {
            SourceKey key;
            UINT32 modeIdx = DISPLAYCONFIG_PATH_MODE_IDX_INVALID;
        };
        std::vector<ShiftedSource> shiftedSources;
        const int64_t shiftX =
            hasPhysicalBounds ? (static_cast<int64_t>(slot.width) - static_cast<int64_t>(minPhysX)) : 0;

        for (const auto *phys : physicalPaths) {
            DISPLAYCONFIG_PATH_INFO pathCopy = *phys;
            pathCopy.flags = DISPLAYCONFIG_PATH_ACTIVE;
            pathCopy.sourceInfo.statusFlags = 0;
            pathCopy.targetInfo.statusFlags = 0;

            UINT32 mappedSrcIdx = DISPLAYCONFIG_PATH_MODE_IDX_INVALID;
            for (const auto &entry : shiftedSources) {
                if (luidEqual(entry.key.adapterId, phys->sourceInfo.adapterId) &&
                    entry.key.sourceId == phys->sourceInfo.id) {
                    mappedSrcIdx = entry.modeIdx;
                    break;
                }
            }
            if (mappedSrcIdx == DISPLAYCONFIG_PATH_MODE_IDX_INVALID) {
                const auto *srcMode = findSourceMode(*phys, allModes);
                if (!srcMode) continue;

                DISPLAYCONFIG_MODE_INFO modeInfo{};
                modeInfo.infoType = DISPLAYCONFIG_MODE_INFO_TYPE_SOURCE;
                modeInfo.id = phys->sourceInfo.id;
                modeInfo.adapterId = phys->sourceInfo.adapterId;
                modeInfo.sourceMode = *srcMode;
                const int64_t newX = static_cast<int64_t>(srcMode->position.x) + shiftX;
                modeInfo.sourceMode.position.x = static_cast<LONG>(std::clamp<int64_t>(
                    newX,
                    static_cast<int64_t>(std::numeric_limits<LONG>::min()),
                    static_cast<int64_t>(std::numeric_limits<LONG>::max())));

                mappedSrcIdx = static_cast<UINT32>(newModes.size());
                newModes.push_back(modeInfo);
                shiftedSources.push_back({{phys->sourceInfo.adapterId, phys->sourceInfo.id}, mappedSrcIdx});
            }
            pathCopy.sourceInfo.modeInfoIdx = mappedSrcIdx;

            const UINT32 origTargetIdx = phys->targetInfo.modeInfoIdx;
            if (origTargetIdx != DISPLAYCONFIG_PATH_MODE_IDX_INVALID &&
                origTargetIdx < allModes.size() &&
                allModes[origTargetIdx].infoType == DISPLAYCONFIG_MODE_INFO_TYPE_TARGET) {
                pathCopy.targetInfo.modeInfoIdx = static_cast<UINT32>(newModes.size());
                newModes.push_back(allModes[origTargetIdx]);
            } else {
                pathCopy.targetInfo.modeInfoIdx = DISPLAYCONFIG_PATH_MODE_IDX_INVALID;
            }

            newPaths.push_back(pathCopy);
        }
    }

    // Add virtual display path at origin (0, 0) as PRIMARY
    // (and SOLE active display when slot.exclusive is true).
    DISPLAYCONFIG_PATH_INFO vPath = *virtualBase;
    vPath.flags = DISPLAYCONFIG_PATH_ACTIVE;
    vPath.sourceInfo.statusFlags = 0;
    vPath.targetInfo.statusFlags = 0;
    vPath.targetInfo.rotation = DISPLAYCONFIG_ROTATION_IDENTITY;
    vPath.targetInfo.scaling = DISPLAYCONFIG_SCALING_IDENTITY;
    vPath.targetInfo.scanLineOrdering = DISPLAYCONFIG_SCANLINE_ORDERING_PROGRESSIVE;
    vPath.targetInfo.refreshRate.Numerator = static_cast<UINT32>(slot.fps);
    vPath.targetInfo.refreshRate.Denominator = 1;

    DISPLAYCONFIG_MODE_INFO vSourceMode{};
    vSourceMode.infoType = DISPLAYCONFIG_MODE_INFO_TYPE_SOURCE;
    vSourceMode.id = vPath.sourceInfo.id;
    vSourceMode.adapterId = vPath.sourceInfo.adapterId;
    vSourceMode.sourceMode.width = static_cast<UINT32>(slot.width);
    vSourceMode.sourceMode.height = static_cast<UINT32>(slot.height);
    vSourceMode.sourceMode.pixelFormat = DISPLAYCONFIG_PIXELFORMAT_32BPP;
    vSourceMode.sourceMode.position = POINTL{0, 0};

    vPath.sourceInfo.modeInfoIdx = static_cast<UINT32>(newModes.size());
    newModes.push_back(vSourceMode);

    // Reuse an exact existing target mode if present in allModes; otherwise leave
    // modeInfoIdx invalid so SDC_ALLOW_CHANGES selects exact driver timing.
    vPath.targetInfo.modeInfoIdx = DISPLAYCONFIG_PATH_MODE_IDX_INVALID;
    bool pushedVirtualTargetMode = false;
    for (const auto &m : allModes) {
        if (m.infoType != DISPLAYCONFIG_MODE_INFO_TYPE_TARGET) continue;
        if (!luidEqual(m.adapterId, vPath.targetInfo.adapterId) ||
            m.id != vPath.targetInfo.id) {
            continue;
        }
        const auto &sig = m.targetMode.targetVideoSignalInfo;
        const double hz = rationalToHz(sig.vSyncFreq);
        if (sig.activeSize.cx == static_cast<UINT32>(slot.width) &&
            sig.activeSize.cy == static_cast<UINT32>(slot.height) &&
            hz > 0.0 &&
            std::abs(hz - static_cast<double>(slot.fps)) < kHzTolerance) {
            vPath.targetInfo.modeInfoIdx = static_cast<UINT32>(newModes.size());
            newModes.push_back(m);
            pushedVirtualTargetMode = true;
            break;
        }
    }

    const size_t virtualPathIdx = newPaths.size();
    newPaths.push_back(vPath);
    slot.virtualSourceId = vPath.sourceInfo.id;

    // CRITICAL: NEVER pass SDC_SAVE_TO_DATABASE so a hard crash + VDD unplug
    // automatically reverts Windows to the user's saved physical primary!
    constexpr UINT32 kTransientApplyFlags =
        SDC_APPLY | SDC_USE_SUPPLIED_DISPLAY_CONFIG | SDC_ALLOW_CHANGES;

    LONG status = SetDisplayConfig(
        static_cast<UINT32>(newPaths.size()),
        newPaths.data(),
        static_cast<UINT32>(newModes.size()),
        newModes.data(),
        kTransientApplyFlags);

    if (status != ERROR_SUCCESS) {
        // Fallback: let Windows negotiate preferred scaling/target mode transiently,
        // after which applyExactModeIfNeeded() pins the exact DEVMODEW.
        // Pop any unreferenced virtual target mode entry so modeInfoArray stays clean.
        auto &vp = newPaths[virtualPathIdx];
        vp.targetInfo.scaling = DISPLAYCONFIG_SCALING_PREFERRED;
        vp.targetInfo.refreshRate.Numerator = 0;
        vp.targetInfo.refreshRate.Denominator = 0;
        vp.targetInfo.modeInfoIdx = DISPLAYCONFIG_PATH_MODE_IDX_INVALID;
        if (pushedVirtualTargetMode) {
            newModes.pop_back();
        }

        status = SetDisplayConfig(
            static_cast<UINT32>(newPaths.size()),
            newPaths.data(),
            static_cast<UINT32>(newModes.size()),
            newModes.data(),
            kTransientApplyFlags);
    }

    if (status != ERROR_SUCCESS && slot.exclusive) {
        // Last-resort exclusive fallback: let Windows transiently activate the sole
        // virtual path with driver-chosen modes, then applyExactModeIfNeeded() pins
        // exact width x height @ fps. Still NEVER passes SDC_SAVE_TO_DATABASE.
        auto &vp = newPaths[virtualPathIdx];
        vp.sourceInfo.modeInfoIdx = DISPLAYCONFIG_PATH_MODE_IDX_INVALID;
        vp.targetInfo.modeInfoIdx = DISPLAYCONFIG_PATH_MODE_IDX_INVALID;
        newModes.clear();

        status = SetDisplayConfig(
            static_cast<UINT32>(newPaths.size()),
            newPaths.data(),
            0,
            nullptr,
            kTransientApplyFlags);
    }

    return status == ERROR_SUCCESS;
}

bool DisplayManager::applyExactModeIfNeeded(ActiveSlot &slot, const LiveVirtualState &live) {
    const bool dimsExact =
        live.width == static_cast<uint32_t>(slot.width) &&
        live.height == static_cast<uint32_t>(slot.height);
    const bool hzExact =
        live.refreshHz > 0.0 &&
        std::abs(live.refreshHz - static_cast<double>(slot.fps)) < kHzTolerance;
    if (dimsExact && hzExact) return true;

    const std::wstring devName = !live.deviceName.empty() ? live.deviceName : slot.deviceName;
    if (devName.empty()) return false;

    bool foundMode = false;
    DEVMODEW bestMode{};
    double bestHzDiff = std::numeric_limits<double>::max();

    for (DWORD modeIdx = 0;; ++modeIdx) {
        DEVMODEW dm{};
        dm.dmSize = sizeof(dm);
        if (!EnumDisplaySettingsExW(devName.c_str(), modeIdx, &dm, 0)) break;
        if (dm.dmPelsWidth != static_cast<DWORD>(slot.width) ||
            dm.dmPelsHeight != static_cast<DWORD>(slot.height)) {
            continue;
        }
        if (dm.dmBitsPerPel != 0 && dm.dmBitsPerPel < 32) continue;

        const double diff =
            std::abs(static_cast<double>(dm.dmDisplayFrequency) - static_cast<double>(slot.fps));
        if (diff < kHzTolerance && diff < bestHzDiff) {
            bestHzDiff = diff;
            bestMode = dm;
            foundMode = true;
            if (diff == 0.0) break;
        }
    }

    if (!foundMode) return false;

    if (bestMode.dmBitsPerPel == 0) {
        bestMode.dmBitsPerPel = 32;
    }
    bestMode.dmFields = DM_PELSWIDTH | DM_PELSHEIGHT | DM_DISPLAYFREQUENCY | DM_BITSPERPEL;
    // CRITICAL: Do NOT pass CDS_UPDATEREGISTRY so this mode stays strictly transient.
    const LONG res = ChangeDisplaySettingsExW(devName.c_str(), &bestMode, nullptr, CDS_RESET, nullptr);
    return res == DISP_CHANGE_SUCCESSFUL;
}

bool DisplayManager::applyDesiredDpi(LUID sourceAdapterId, uint32_t sourceId, int desiredPercent) {
    DisplayConfigSourceDpiScaleGet cur{};
    if (!getSourceDpiScale(sourceAdapterId, sourceId, cur)) {
        return false;
    }

    const int32_t targetRel =
        computeRelativeDpiScale(desiredPercent, cur.minScaleRel, cur.maxScaleRel);
    if (cur.curScaleRel == targetRel) {
        return true;
    }
    if (!setSourceDpiScale(sourceAdapterId, sourceId, targetRel)) {
        return false;
    }

    DisplayConfigSourceDpiScaleGet after{};
    return getSourceDpiScale(sourceAdapterId, sourceId, after) &&
           after.curScaleRel == targetRel;
}

bool DisplayManager::verifyLiveMatchesSlot(
    const ActiveSlot &slot, int expectedW, int expectedH, int expectedFps, double &outHz) {
    outHz = 0.0;

    LiveVirtualState live{};
    if (!queryLiveVirtualState(slot.virtualAdapterId, slot.virtualTargetId, slot.deviceName, live)) {
        return false;
    }

    if (!live.pathActive || !live.atOrigin || !live.isPrimaryMonitor) {
        return false;
    }
    if (slot.exclusive && !live.soleActiveMonitor) {
        return false;
    }
    if (live.width != static_cast<uint32_t>(expectedW) ||
        live.height != static_cast<uint32_t>(expectedH)) {
        return false;
    }
    if (live.refreshHz <= 0.0 ||
        std::abs(live.refreshHz - static_cast<double>(expectedFps)) >= kHzTolerance) {
        return false;
    }

    outHz = live.refreshHz;
    return true;
}

int DisplayManager::promote(uint64_t handle) {
    std::lock_guard<std::mutex> lock(mu_);
    const auto it = slots_.find(handle);
    if (it == slots_.end()) return -1;

    ActiveSlot &slot = it->second;
    if (!backend_ || !backend_->isMonitorAlive(slot.monitor)) return -1;

    auto tryFinalize = [&]() -> bool {
        LiveVirtualState live{};
        if (!queryLiveVirtualState(
                slot.virtualAdapterId, slot.virtualTargetId, slot.deviceName, live)) {
            return false;
        }
        if (!live.pathActive || !live.atOrigin) {
            return false;
        }
        if (slot.exclusive && !live.soleActiveMonitor) {
            return false;
        }
        slot.virtualSourceId = live.sourceId;
        if (!live.deviceName.empty()) {
            slot.deviceName = live.deviceName;
        }

        if (live.width != static_cast<uint32_t>(slot.width) ||
            live.height != static_cast<uint32_t>(slot.height) ||
            live.refreshHz <= 0.0 ||
            std::abs(live.refreshHz - static_cast<double>(slot.fps)) >= kHzTolerance) {
            if (applyExactModeIfNeeded(slot, live)) {
                if (!queryLiveVirtualState(
                        slot.virtualAdapterId, slot.virtualTargetId, slot.deviceName, live) ||
                    !live.pathActive ||
                    !live.atOrigin ||
                    (slot.exclusive && !live.soleActiveMonitor)) {
                    return false;
                }
                slot.virtualSourceId = live.sourceId;
                if (!live.deviceName.empty()) {
                    slot.deviceName = live.deviceName;
                }
            }
        }

        const bool dpiOk = applyDesiredDpi(
            live.sourceAdapterId, live.sourceId, desiredDpiPercent(slot.width));
        if (!dpiOk && slot.dpiRetryCount < 5u) {
            ++slot.dpiRetryCount;
            return false;
        }

        double verifiedHz = 0.0;
        if (verifyLiveMatchesSlot(slot, slot.width, slot.height, slot.fps, verifiedHz)) {
            if (slot.hdrRequested) {
                bool hdrOn = queryTargetHdrActive(slot.virtualAdapterId, slot.virtualTargetId);
                bool invokedToggle = false;
                if (!hdrOn && !slot.hdrAttempted) {
                    slot.hdrAttempted = true;
                    invokedToggle = true;
                    for (int attempt = 0; attempt < 4 && !hdrOn; ++attempt) {
                        (void)enableTargetHdr(slot.virtualAdapterId, slot.virtualTargetId);
                        for (int poll = 0; poll < 5; ++poll) {
                            Sleep(50);
                            if (queryTargetHdrActive(slot.virtualAdapterId, slot.virtualTargetId)) {
                                hdrOn = true;
                                break;
                            }
                        }
                    }
                }

                // Calling SET_HDR_STATE (whether HDR activated or degraded to SDR) can cause
                // Windows CCD to revert transient monitor positions back to the physical primary.
                // Re-verify topology unconditionally after toggling and re-apply promotion if needed.
                double postHdrHz = verifiedHz;
                if (invokedToggle &&
                    !verifyLiveMatchesSlot(slot, slot.width, slot.height, slot.fps, postHdrHz)) {
                    if (applyPromotionTopology(slot)) {
                        for (int poll = 0; poll < 24; ++poll) {
                            LiveVirtualState postLive{};
                            if (queryLiveVirtualState(
                                    slot.virtualAdapterId, slot.virtualTargetId, slot.deviceName, postLive) &&
                                postLive.pathActive &&
                                postLive.atOrigin &&
                                (!slot.exclusive || postLive.soleActiveMonitor)) {
                                slot.virtualSourceId = postLive.sourceId;
                                if (!postLive.deviceName.empty()) {
                                    slot.deviceName = postLive.deviceName;
                                }
                                (void)applyExactModeIfNeeded(slot, postLive);
                                (void)applyDesiredDpi(
                                    postLive.sourceAdapterId,
                                    postLive.sourceId,
                                    desiredDpiPercent(slot.width));
                                if (verifyLiveMatchesSlot(
                                        slot, slot.width, slot.height, slot.fps, postHdrHz)) {
                                    break;
                                }
                            }
                            Sleep(50);
                        }
                    }
                }

                // Require a live topology verification pass before marking promoted = true;
                // otherwise return false so promote() returns 0 and retries cleanly.
                if (!verifyLiveMatchesSlot(slot, slot.width, slot.height, slot.fps, postHdrHz)) {
                    slot.hdrActive = false;
                    activeVddHdr_ = false;
                    return false;
                }

                hdrOn = queryTargetHdrActive(slot.virtualAdapterId, slot.virtualTargetId);
                // Gracefully degrade to SDR without failing the session if Windows refuses HDR.
                slot.hdrActive = hdrOn;
                activeVddHdr_ = hdrOn;
                verifiedHz = postHdrHz;
            } else {
                slot.hdrActive = false;
                activeVddHdr_ = false;
            }
            slot.verifiedHz = verifiedHz;
            slot.promoted = true;
            return true;
        }
        return false;
    };

    if (slot.promoted) {
        double liveHz = 0.0;
        if (verifyLiveMatchesSlot(slot, slot.width, slot.height, slot.fps, liveHz)) {
            slot.verifiedHz = liveHz;
            return 1;
        }
        return -1;
    }

    if (!slot.promoteSubmitted) {
        bool applied = false;
        for (int attempt = 0; attempt < 6; ++attempt) {
            if (!backend_->isMonitorAlive(slot.monitor)) return -1;
            if (applyPromotionTopology(slot)) {
                applied = true;
                break;
            }
            Sleep(80);
        }
        if (!applied) {
            return -1;
        }
        slot.promoteSubmitted = true;

        const uint64_t deadlineUs = nowUS() + static_cast<uint64_t>(kPromoteInitialWaitMs) * 1000ULL;
        for (;;) {
            if (!backend_->isMonitorAlive(slot.monitor)) return -1;
            if (tryFinalize()) return 1;
            if (nowUS() >= deadlineUs) break;
            Sleep(kPromotePollSliceMs);
        }
        return 0;
    }

    if (tryFinalize()) return 1;

    ++slot.unchangedPolls;
    if (slot.unchangedPolls == kPromoteRetryAfterPolls && !slot.retriedOnce) {
        slot.retriedOnce = true;
        if (!applyPromotionTopology(slot)) {
            return -1;
        }
        if (tryFinalize()) return 1;
    }
    if (slot.unchangedPolls >= kPromoteUnchangedLimit) {
        return -2;
    }
    return 0;
}

bool DisplayManager::valid(uint64_t handle) {
    std::lock_guard<std::mutex> lock(mu_);
    const auto it = slots_.find(handle);
    if (it == slots_.end()) return false;

    ActiveSlot &slot = it->second;
    if (!slot.promoted) return false;
    if (!backend_ || !backend_->isMonitorAlive(slot.monitor)) return false;

    double liveHz = 0.0;
    if (!verifyLiveMatchesSlot(slot, slot.width, slot.height, slot.fps, liveHz)) {
        return false;
    }
    slot.verifiedHz = liveHz;
    return true;
}

bool DisplayManager::verify(uint64_t handle, int width, int height, int fps) {
    const int normFps = normalizeFps(fps);
    if (normFps == 0 || !isSupportedSize(width, height)) return false;

    std::lock_guard<std::mutex> lock(mu_);
    const auto it = slots_.find(handle);
    if (it == slots_.end()) return false;

    ActiveSlot &slot = it->second;
    if (slot.width != width || slot.height != height) return false;
    if (!backend_ || !backend_->isMonitorAlive(slot.monitor)) return false;

    double liveHz = 0.0;
    if (!verifyLiveMatchesSlot(slot, width, height, normFps, liveHz)) {
        return false;
    }
    slot.verifiedHz = liveHz;
    return true;
}

bool DisplayManager::applyRestoreTopology(
    const TopologySnapshot &before, bool preferDatabaseFallback) {
    if (!before.hasPrimary || before.activePaths.empty()) {
        return true;
    }

    // Restore pre-session CCD snapshot without modifying the persistent database.
    constexpr UINT32 kRestoreFlags =
        SDC_APPLY | SDC_USE_SUPPLIED_DISPLAY_CONFIG | SDC_ALLOW_CHANGES;

    auto trySuppliedExact = [&]() -> bool {
        std::vector<DISPLAYCONFIG_PATH_INFO> paths = before.activePaths;
        std::vector<DISPLAYCONFIG_MODE_INFO> modes = before.activeModes;
        for (auto &p : paths) {
            p.flags = DISPLAYCONFIG_PATH_ACTIVE;
            p.sourceInfo.statusFlags = 0;
            p.targetInfo.statusFlags = 0;
        }
        return SetDisplayConfig(
                   static_cast<UINT32>(paths.size()),
                   paths.data(),
                   static_cast<UINT32>(modes.size()),
                   modes.empty() ? nullptr : modes.data(),
                   kRestoreFlags) == ERROR_SUCCESS;
    };

    auto trySuppliedFlexibleTarget = [&]() -> bool {
        std::vector<DISPLAYCONFIG_PATH_INFO> paths = before.activePaths;
        std::vector<DISPLAYCONFIG_MODE_INFO> modes;
        modes.reserve(before.activePaths.size());

        // Map pre-session source keys to freshly indexed source modes (preserving
        // clone groups) while allowing Windows to renegotiate target timings.
        struct RestoredSource {
            SourceKey key;
            UINT32 modeIdx = DISPLAYCONFIG_PATH_MODE_IDX_INVALID;
        };
        std::vector<RestoredSource> mappedSources;

        for (auto &p : paths) {
            p.flags = DISPLAYCONFIG_PATH_ACTIVE;
            p.sourceInfo.statusFlags = 0;
            p.targetInfo.statusFlags = 0;
            p.targetInfo.scaling = DISPLAYCONFIG_SCALING_PREFERRED;
            p.targetInfo.refreshRate.Numerator = 0;
            p.targetInfo.refreshRate.Denominator = 0;
            p.targetInfo.modeInfoIdx = DISPLAYCONFIG_PATH_MODE_IDX_INVALID;

            UINT32 mappedSrcIdx = DISPLAYCONFIG_PATH_MODE_IDX_INVALID;
            for (const auto &entry : mappedSources) {
                if (luidEqual(entry.key.adapterId, p.sourceInfo.adapterId) &&
                    entry.key.sourceId == p.sourceInfo.id) {
                    mappedSrcIdx = entry.modeIdx;
                    break;
                }
            }
            if (mappedSrcIdx == DISPLAYCONFIG_PATH_MODE_IDX_INVALID) {
                const auto *srcMode = findSourceMode(p, before.activeModes);
                if (srcMode != nullptr) {
                    DISPLAYCONFIG_MODE_INFO modeInfo{};
                    modeInfo.infoType = DISPLAYCONFIG_MODE_INFO_TYPE_SOURCE;
                    modeInfo.id = p.sourceInfo.id;
                    modeInfo.adapterId = p.sourceInfo.adapterId;
                    modeInfo.sourceMode = *srcMode;
                    mappedSrcIdx = static_cast<UINT32>(modes.size());
                    modes.push_back(modeInfo);
                    mappedSources.push_back(
                        {{p.sourceInfo.adapterId, p.sourceInfo.id}, mappedSrcIdx});
                }
            }
            p.sourceInfo.modeInfoIdx = mappedSrcIdx;
        }

        return SetDisplayConfig(
                   static_cast<UINT32>(paths.size()),
                   paths.data(),
                   static_cast<UINT32>(modes.size()),
                   modes.empty() ? nullptr : modes.data(),
                   kRestoreFlags) == ERROR_SUCCESS;
    };

    auto tryDatabaseCurrent = [&]() -> bool {
        // Fallback: because promote() never passed SDC_SAVE_TO_DATABASE, the Windows
        // CCD database still preserves the user's pre-session physical topology.
        return SetDisplayConfig(
                   0, nullptr, 0, nullptr, SDC_APPLY | SDC_USE_DATABASE_CURRENT) == ERROR_SUCCESS;
    };

    if (preferDatabaseFallback) {
        if (tryDatabaseCurrent()) return true;
        if (trySuppliedExact()) return true;
        return trySuppliedFlexibleTarget();
    }

    if (trySuppliedExact()) return true;
    if (trySuppliedFlexibleTarget()) return true;
    return tryDatabaseCurrent();
}

bool DisplayManager::checkRestoredTopology(const RestoreRecord &rec, bool backendAlive) {
    if (backendAlive) return false;

    std::vector<DISPLAYCONFIG_PATH_INFO> activePaths;
    std::vector<DISPLAYCONFIG_MODE_INFO> activeModes;
    if (!queryDisplayConfig(QDC_ONLY_ACTIVE_PATHS, activePaths, activeModes)) {
        return false;
    }

    // Virtual monitor must no longer be active in CCD.
    for (const auto &p : activePaths) {
        if (luidEqual(p.targetInfo.adapterId, rec.virtualAdapterId) &&
            p.targetInfo.id == rec.virtualTargetId) {
            return false;
        }
    }

    // Headless pre-session state: restored as soon as virtual monitor disappears.
    if (!rec.before.hasPrimary) {
        return true;
    }

    // In exclusive mode with multiple pre-session physical displays, verify every
    // still-connected original physical target has been re-activated in CCD.
    if (rec.exclusive && rec.before.activeTargets.size() > 1u) {
        std::vector<DISPLAYCONFIG_PATH_INFO> allPaths;
        std::vector<DISPLAYCONFIG_MODE_INFO> allModes;
        if (queryDisplayConfig(QDC_ALL_PATHS, allPaths, allModes)) {
            for (const auto &origTarget : rec.before.activeTargets) {
                bool stillAvailable = false;
                for (const auto &p : allPaths) {
                    if (!p.targetInfo.targetAvailable) continue;
                    if (luidEqual(p.targetInfo.adapterId, origTarget.adapterId) &&
                        p.targetInfo.id == origTarget.targetId) {
                        stillAvailable = true;
                        break;
                    }
                }
                if (!stillAvailable) continue;

                bool nowActive = false;
                for (const auto &p : activePaths) {
                    if (luidEqual(p.targetInfo.adapterId, origTarget.adapterId) &&
                        p.targetInfo.id == origTarget.targetId) {
                        nowActive = true;
                        break;
                    }
                }
                if (!nowActive) return false;
            }
        }
    }

    ScopedPerMonitorDpi dpiGuard;
    bool primaryPathAtOrigin = false;
    LUID restoredSrcAdapterId{};
    uint32_t restoredSrcId = 0;
    std::wstring restoredDeviceName;
    for (const auto &p : activePaths) {
        if (!luidEqual(p.targetInfo.adapterId, rec.before.primaryTargetAdapterId) ||
            p.targetInfo.id != rec.before.primaryTargetId) {
            continue;
        }
        const auto *srcMode = findSourceMode(p, activeModes);
        if (srcMode && srcMode->position.x == 0 && srcMode->position.y == 0) {
            primaryPathAtOrigin = true;
            restoredSrcAdapterId = p.sourceInfo.adapterId;
            restoredSrcId = p.sourceInfo.id;
            restoredDeviceName = querySourceDeviceName(p.sourceInfo.adapterId, p.sourceInfo.id);
            break;
        }
    }
    if (!primaryPathAtOrigin) return false;

    const HMONITOR hMon = MonitorFromPoint(POINT{0, 0}, MONITOR_DEFAULTTOPRIMARY);
    if (hMon == nullptr) return false;

    MONITORINFOEXW mi{};
    mi.cbSize = sizeof(mi);
    if (GetMonitorInfoW(hMon, &mi) == FALSE) return false;
    if ((mi.dwFlags & MONITORINFOF_PRIMARY) == 0) return false;
    if (mi.rcMonitor.left != 0 || mi.rcMonitor.top != 0) return false;
    if (!restoredDeviceName.empty() && !wcsEqualsIgnoreCase(mi.szDevice, restoredDeviceName)) {
        return false;
    }

    if (rec.before.primaryDpiRel.has_value()) {
        DisplayConfigSourceDpiScaleGet curDpi{};
        if (getSourceDpiScale(restoredSrcAdapterId, restoredSrcId, curDpi) &&
            curDpi.curScaleRel != *rec.before.primaryDpiRel) {
            const int32_t clampedRel =
                std::clamp(*rec.before.primaryDpiRel, curDpi.minScaleRel, curDpi.maxScaleRel);
            (void)setSourceDpiScale(restoredSrcAdapterId, restoredSrcId, clampedRel);
        }
    }
    return true;
}

uint64_t DisplayManager::retireSlotLocked(ActiveSlot &&slot, bool fastShutdown) {
    nextVddHdr_ = false;
    activeVddHdr_ = false;

    uint64_t token = nextRestoreToken_++;
    if (token == 0) token = nextRestoreToken_++;

    RestoreRecord rec{};
    rec.token = token;
    rec.exclusive = slot.exclusive;
    rec.before = std::move(slot.before);
    rec.monitor = std::move(slot.monitor);
    rec.virtualAdapterId = slot.virtualAdapterId;
    rec.virtualTargetId = slot.virtualTargetId;
    rec.status = RestoreStatus::Pending;
    rec.startedUs = nowUS();
    rec.lastRetryUs = rec.startedUs;

    // 1. Restore saved pre-session CCD snapshot BEFORE unplugging the virtual display.
    //    In exclusive mode this re-activates all original physical displays before
    //    the virtual display departs, avoiding any 0-monitor headless transient state.
    if (rec.before.hasPrimary) {
        (void)applyRestoreTopology(rec.before, false);
    }

    // 2. Unplug the virtual display via the backend.
    if (backend_) {
        (void)backend_->destroyMonitor(rec.monitor);
    }

    if (fastShutdown) {
        rec.status = RestoreStatus::Restored;
        restores_.emplace(token, std::move(rec));
        pruneOldRestoresLocked();
        return token;
    }

    // 3. Briefly observe settling so synchronous retirement often completes immediately.
    const uint64_t waitDeadlineUs = nowUS() + static_cast<uint64_t>(kRetireInitialWaitMs) * 1000ULL;
    for (;;) {
        const int state = evaluateRestoreLocked(rec);
        if (state != 0) break;
        if (nowUS() >= waitDeadlineUs) break;
        Sleep(kOpenPollSliceMs);
    }

    restores_.emplace(token, std::move(rec));
    pruneOldRestoresLocked();
    return token;
}

int DisplayManager::evaluateRestoreLocked(RestoreRecord &rec) {
    if (rec.status == RestoreStatus::Restored) return 1;
    if (rec.status == RestoreStatus::Failed) return -1;

    const bool backendAlive = backend_ != nullptr && backend_->isMonitorAlive(rec.monitor);
    if (checkRestoredTopology(rec, backendAlive)) {
        rec.status = RestoreStatus::Restored;
        return 1;
    }

    const uint64_t now = nowUS();
    if (!backendAlive && rec.before.hasPrimary &&
        rec.retryCount < kMaxRestoreRetries &&
        (now - rec.lastRetryUs) >= kRestoreRetryGapUs) {
        ++rec.retryCount;
        rec.lastRetryUs = now;
        // Alternate supplied-snapshot restore with SDC_USE_DATABASE_CURRENT fallback
        // after virtual monitor departure so recovery succeeds even if a physical
        // display woke from standby after the initial SetDisplayConfig call.
        const bool preferDatabaseFallback = (rec.retryCount % 2u) == 0u;
        (void)applyRestoreTopology(rec.before, preferDatabaseFallback);
        if (checkRestoredTopology(rec, false)) {
            rec.status = RestoreStatus::Restored;
            return 1;
        }
    }

    if ((now - rec.startedUs) >= kRestoreTimeoutUs) {
        rec.status = RestoreStatus::Failed;
        return -1;
    }
    return 0;
}

void DisplayManager::pruneOldRestoresLocked() {
    constexpr size_t kMaxRestoreHistory = 16;
    while (restores_.size() > kMaxRestoreHistory) {
        uint64_t oldestToken = 0;
        uint64_t oldestStarted = std::numeric_limits<uint64_t>::max();
        for (const auto &kv : restores_) {
            if (kv.second.status == RestoreStatus::Pending) continue;
            if (kv.second.startedUs < oldestStarted) {
                oldestStarted = kv.second.startedUs;
                oldestToken = kv.first;
            }
        }
        if (oldestToken == 0) break;
        restores_.erase(oldestToken);
    }
}

uint64_t DisplayManager::retire(uint64_t handle) {
    std::lock_guard<std::mutex> lock(mu_);
    const auto it = slots_.find(handle);
    if (it == slots_.end()) return 0;

    ActiveSlot slot = std::move(it->second);
    slots_.erase(it);
    return retireSlotLocked(std::move(slot), false);
}

int DisplayManager::restoreState(uint64_t token) {
    if (token == 0) return -1;
    std::lock_guard<std::mutex> lock(mu_);
    const auto it = restores_.find(token);
    if (it == restores_.end()) return -1;
    return evaluateRestoreLocked(it->second);
}

bool DisplayManager::waiting(uint64_t token) {
    std::lock_guard<std::mutex> lock(mu_);
    if (token != 0) {
        const auto it = restores_.find(token);
        if (it == restores_.end()) return false;
        return evaluateRestoreLocked(it->second) == 0;
    }

    bool anyPending = false;
    for (auto &kv : restores_) {
        if (kv.second.status == RestoreStatus::Pending) {
            if (evaluateRestoreLocked(kv.second) == 0) {
                anyPending = true;
            }
        }
    }
    return anyPending;
}

DisplayManager &defaultDisplayManager() {
    static DisplayManager instance;
    return instance;
}

bool isHdrSupported(bool virtualDisplay, uint32_t displayId) {
    return defaultDisplayManager().isHdrSupported(virtualDisplay, displayId);
}

void setNextVddHdr(bool enable) {
    defaultDisplayManager().setNextVddHdr(enable);
}

bool isActiveVddHdr() {
    return defaultDisplayManager().isActiveVddHdr();
}

} // namespace ur::win
