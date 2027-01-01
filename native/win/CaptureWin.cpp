#include "CaptureWin.hpp"
#include <shellscalingapi.h>
#include "GpuSelectWin.hpp"
#include "NvidiaPerfBoostWin.hpp"
#include "TimeWin.hpp"

#include <algorithm>
#include <cmath>
#include <cstring>
#include <cwchar>

using Microsoft::WRL::ComPtr;

namespace ur::win {

namespace {

bool isSoftwareOrRemoteAdapter(const DXGI_ADAPTER_DESC1 &desc) noexcept {
    return isSoftwareOrRemoteAdapterDesc(desc);
}

bool isIndirectAdapterDesc(const DXGI_ADAPTER_DESC1 &desc) noexcept {
    if (isSoftwareOrRemoteAdapter(desc)) return true;
    if (desc.VendorId == kVendorMsft) return true;
    if (!isKnownHardwareGpuVendor(desc.VendorId) && desc.DedicatedVideoMemory == 0) return true;
    return false;
}

bool luidEqual(LUID a, LUID b) noexcept {
    return a.LowPart == b.LowPart && a.HighPart == b.HighPart;
}

struct ScopedHandle {
    HANDLE handle = nullptr;

    ScopedHandle() = default;
    explicit ScopedHandle(HANDLE h) noexcept : handle(h) {}
    ~ScopedHandle() {
        reset();
    }

    ScopedHandle(const ScopedHandle &) = delete;
    ScopedHandle &operator=(const ScopedHandle &) = delete;

    void reset(HANDLE h = nullptr) noexcept {
        if (handle != nullptr && handle != INVALID_HANDLE_VALUE) {
            CloseHandle(handle);
        }
        handle = h;
    }

    HANDLE get() const noexcept { return handle; }
};

struct RankedEncodeAdapter {
    ComPtr<IDXGIAdapter1> adapter;
    DXGI_ADAPTER_DESC1 desc{};
    uint32_t adapterIndex = 0;
    int vendorPriority = 0;
};

bool createDxgiFactory(ComPtr<IDXGIFactory1> &outFactory) {
    outFactory.Reset();
    ComPtr<IDXGIFactory6> factory6;
    if (SUCCEEDED(CreateDXGIFactory2(0, IID_PPV_ARGS(&factory6))) && factory6) {
        outFactory = factory6;
        return true;
    }
    return SUCCEEDED(CreateDXGIFactory1(IID_PPV_ARGS(&outFactory))) && outFactory != nullptr;
}

std::vector<RankedEncodeAdapter> enumerateHardwareEncodeAdapters(IDXGIFactory1 *factory) {
    std::vector<RankedEncodeAdapter> result;
    ComPtr<IDXGIFactory1> ownedFactory;
    if (!factory) {
        if (!createDxgiFactory(ownedFactory)) return result;
        factory = ownedFactory.Get();
    }

    const GpuVendorPref vendorPref = preferredGpuVendorFromEnv();
    for (UINT aIdx = 0;; ++aIdx) {
        ComPtr<IDXGIAdapter1> adapter;
        const HRESULT hr = factory->EnumAdapters1(aIdx, &adapter);
        if (hr == DXGI_ERROR_NOT_FOUND) break;
        if (FAILED(hr) || !adapter) continue;

        DXGI_ADAPTER_DESC1 desc{};
        if (FAILED(adapter->GetDesc1(&desc))) continue;
        const int prio = hardwareGpuPriority(desc, vendorPref);
        if (prio < 0) continue;

        RankedEncodeAdapter cand{};
        cand.adapter = std::move(adapter);
        cand.desc = desc;
        cand.adapterIndex = aIdx;
        cand.vendorPriority = prio;
        result.push_back(std::move(cand));
    }

    std::sort(result.begin(), result.end(),
              [](const RankedEncodeAdapter &a, const RankedEncodeAdapter &b) {
                  if (a.vendorPriority != b.vendorPriority) {
                      return a.vendorPriority > b.vendorPriority;
                  }
                  if (a.desc.DedicatedVideoMemory != b.desc.DedicatedVideoMemory) {
                      return a.desc.DedicatedVideoMemory > b.desc.DedicatedVideoMemory;
                  }
                  return a.adapterIndex < b.adapterIndex;
              });
    return result;
}

bool hasHardwareNvidiaAdapter(IDXGIFactory1 *factory) {
    const auto ranked = enumerateHardwareEncodeAdapters(factory);
    for (const auto &cand : ranked) {
        if (cand.desc.VendorId == kVendorNvidia) {
            return true;
        }
    }
    return false;
}

void boostGpuThreadPriority(ID3D11Device *dev) noexcept {
    if (!dev) return;
    ComPtr<IDXGIDevice> dxgiDev;
    if (FAILED(dev->QueryInterface(IID_PPV_ARGS(&dxgiDev))) || !dxgiDev) {
        return;
    }
    // 7 is max real-time GPU priority (-7..7); step down cleanly if E_ACCESSDENIED.
    constexpr INT kPriorities[] = {7, 5, 2};
    for (const INT prio : kPriorities) {
        if (SUCCEEDED(dxgiDev->SetGPUThreadPriority(prio))) {
            return;
        }
    }
}

bool createD3D11DeviceOnAdapter(IDXGIAdapter1 *adapter,
                                bool requireVideoSupport,
                                ComPtr<ID3D11Device> &outDevice,
                                ComPtr<ID3D11DeviceContext> &outContext,
                                bool &outHasVideoSupport) {
    outDevice.Reset();
    outContext.Reset();
    outHasVideoSupport = false;
    if (!adapter) return false;

    const D3D_FEATURE_LEVEL levels[] = {
        D3D_FEATURE_LEVEL_11_1,
        D3D_FEATURE_LEVEL_11_0,
    };

    auto tryCreate = [&](UINT flags, const D3D_FEATURE_LEVEL *lvls, UINT count) -> bool {
        D3D_FEATURE_LEVEL achieved = D3D_FEATURE_LEVEL_11_0;
        ComPtr<ID3D11Device> dev;
        ComPtr<ID3D11DeviceContext> ctx;
        const HRESULT hr = D3D11CreateDevice(
            adapter,
            D3D_DRIVER_TYPE_UNKNOWN,
            nullptr,
            flags,
            lvls,
            count,
            D3D11_SDK_VERSION,
            &dev,
            &achieved,
            &ctx);
        if (SUCCEEDED(hr) && dev && ctx) {
            ComPtr<ID3D10Multithread> mt;
            if (SUCCEEDED(dev.As(&mt)) && mt) {
                mt->SetMultithreadProtected(TRUE);
            }
            outDevice = std::move(dev);
            outContext = std::move(ctx);
            return true;
        }
        return false;
    };

    // Attempt 1: with VIDEO_SUPPORT + BGRA_SUPPORT (11_1 then 11_0).
    const UINT videoFlags = D3D11_CREATE_DEVICE_VIDEO_SUPPORT | D3D11_CREATE_DEVICE_BGRA_SUPPORT;
    if (tryCreate(videoFlags, levels, static_cast<UINT>(ARRAYSIZE(levels))) ||
        tryCreate(videoFlags, &levels[1], 1u)) {
        outHasVideoSupport = true;
        boostGpuThreadPriority(outDevice.Get());
        return true;
    }

    if (requireVideoSupport) {
        return false;
    }

    // Attempt 2: display-only / indirect / software adapter without VIDEO_SUPPORT.
    const UINT bgraFlags = D3D11_CREATE_DEVICE_BGRA_SUPPORT;
    if (tryCreate(bgraFlags, levels, static_cast<UINT>(ARRAYSIZE(levels))) ||
        tryCreate(bgraFlags, &levels[1], 1u) ||
        tryCreate(0u, levels, static_cast<UINT>(ARRAYSIZE(levels))) ||
        tryCreate(0u, &levels[1], 1u)) {
        outHasVideoSupport = false;
        return true;
    }

    return false;
}

bool tryOpenSharedPair(ID3D11Device *creatorDev,
                       ID3D11Device *openerDev,
                       const D3D11_TEXTURE2D_DESC &baseDesc,
                       UINT bindFlags,
                       ComPtr<ID3D11Texture2D> &outCreatorTex,
                       ComPtr<IDXGIKeyedMutex> &outCreatorMutex,
                       ComPtr<ID3D11Texture2D> &outOpenerTex,
                       ComPtr<IDXGIKeyedMutex> &outOpenerMutex) {
    outCreatorTex.Reset();
    outCreatorMutex.Reset();
    outOpenerTex.Reset();
    outOpenerMutex.Reset();
    if (!creatorDev || !openerDev) return false;

    ComPtr<ID3D11Device1> openerDev1;
    if (FAILED(openerDev->QueryInterface(IID_PPV_ARGS(&openerDev1))) || !openerDev1) {
        return false;
    }

    D3D11_TEXTURE2D_DESC sharedDesc{};
    sharedDesc.Width = baseDesc.Width;
    sharedDesc.Height = baseDesc.Height;
    sharedDesc.MipLevels = 1;
    sharedDesc.ArraySize = 1;
    sharedDesc.Format = baseDesc.Format;
    sharedDesc.SampleDesc.Count = 1;
    sharedDesc.SampleDesc.Quality = 0;
    sharedDesc.Usage = D3D11_USAGE_DEFAULT;
    sharedDesc.BindFlags = bindFlags;
    sharedDesc.CPUAccessFlags = 0;
    sharedDesc.MiscFlags = D3D11_RESOURCE_MISC_SHARED_NTHANDLE | D3D11_RESOURCE_MISC_SHARED_KEYEDMUTEX;

    ComPtr<ID3D11Texture2D> creatorTex;
    if (FAILED(creatorDev->CreateTexture2D(&sharedDesc, nullptr, &creatorTex)) || !creatorTex) {
        return false;
    }

    ComPtr<IDXGIKeyedMutex> creatorMutex;
    if (FAILED(creatorTex.As(&creatorMutex)) || !creatorMutex) {
        return false;
    }

    ComPtr<IDXGIResource1> dxgiRes1;
    if (FAILED(creatorTex.As(&dxgiRes1)) || !dxgiRes1) {
        return false;
    }

    HANDLE rawHandle = nullptr;
    const DWORD access =
        static_cast<DWORD>(DXGI_SHARED_RESOURCE_READ) |
        static_cast<DWORD>(DXGI_SHARED_RESOURCE_WRITE);
    if (FAILED(dxgiRes1->CreateSharedHandle(nullptr, access, nullptr, &rawHandle)) ||
        rawHandle == nullptr || rawHandle == INVALID_HANDLE_VALUE) {
        return false;
    }
    ScopedHandle sharedHandle(rawHandle);

    ComPtr<ID3D11Texture2D> openerTex;
    if (FAILED(openerDev1->OpenSharedResource1(sharedHandle.get(), IID_PPV_ARGS(&openerTex))) ||
        !openerTex) {
        return false;
    }

    D3D11_TEXTURE2D_DESC openedDesc{};
    openerTex->GetDesc(&openedDesc);
    if (openedDesc.Width != baseDesc.Width ||
        openedDesc.Height != baseDesc.Height ||
        openedDesc.Format != baseDesc.Format) {
        return false;
    }

    ComPtr<IDXGIKeyedMutex> openerMutex;
    if (FAILED(openerTex.As(&openerMutex)) || !openerMutex) {
        return false;
    }

    outCreatorTex = std::move(creatorTex);
    outCreatorMutex = std::move(creatorMutex);
    outOpenerTex = std::move(openerTex);
    outOpenerMutex = std::move(openerMutex);
    return true;
}

bool querySdrWhiteNitsAndRefresh(const wchar_t *gdiDeviceName, float &outSdrWhiteNits, double &outRefreshHz) {
    uint32_t pathCount = 0;
    uint32_t modeCount = 0;
    if (GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &pathCount, &modeCount) != ERROR_SUCCESS ||
        pathCount == 0) {
        return false;
    }

    std::vector<DISPLAYCONFIG_PATH_INFO> paths(pathCount);
    std::vector<DISPLAYCONFIG_MODE_INFO> modes(modeCount);
    if (QueryDisplayConfig(QDC_ONLY_ACTIVE_PATHS, &pathCount, paths.data(), &modeCount, modes.data(), nullptr) !=
        ERROR_SUCCESS) {
        return false;
    }

    for (uint32_t i = 0; i < pathCount; ++i) {
        const auto &path = paths[i];
        DISPLAYCONFIG_SOURCE_DEVICE_NAME srcName{};
        srcName.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME;
        srcName.header.size = sizeof(srcName);
        srcName.header.adapterId = path.sourceInfo.adapterId;
        srcName.header.id = path.sourceInfo.id;
        if (DisplayConfigGetDeviceInfo(&srcName.header) != ERROR_SUCCESS) continue;
        if (wcscmp(srcName.viewGdiDeviceName, gdiDeviceName) != 0) continue;

        if (path.targetInfo.refreshRate.Denominator > 0 && path.targetInfo.refreshRate.Numerator > 0) {
            const double hz = static_cast<double>(path.targetInfo.refreshRate.Numerator) /
                              static_cast<double>(path.targetInfo.refreshRate.Denominator);
            if (std::isfinite(hz) && hz >= 20.0 && hz <= 500.0) {
                outRefreshHz = hz;
            }
        }

        DISPLAYCONFIG_SDR_WHITE_LEVEL white{};
        white.header.type = DISPLAYCONFIG_DEVICE_INFO_GET_SDR_WHITE_LEVEL;
        white.header.size = sizeof(white);
        white.header.adapterId = path.targetInfo.adapterId;
        white.header.id = path.targetInfo.id;
        if (DisplayConfigGetDeviceInfo(&white.header) == ERROR_SUCCESS && white.SDRWhiteLevel > 0) {
            // Windows encodes SDRWhiteLevel as (nits / 80.0) * 1000.
            const float nits = (static_cast<float>(white.SDRWhiteLevel) / 1000.0f) * 80.0f;
            if (std::isfinite(nits) && nits >= 80.0f && nits <= 1000.0f) {
                outSdrWhiteNits = nits;
            }
        }
        return true;
    }
    return false;
}

bool isDeviceLostHr(HRESULT hr) noexcept {
    return hr == DXGI_ERROR_DEVICE_REMOVED ||
           hr == DXGI_ERROR_DEVICE_RESET ||
           hr == DXGI_ERROR_DEVICE_HUNG ||
           hr == DXGI_ERROR_DRIVER_INTERNAL_ERROR;
}

} // namespace

CaptureWin::~CaptureWin() {
    shutdown();
}

void CaptureWin::setDesktopState(WinDesktopState state) noexcept {
    const int32_t code = static_cast<int32_t>(state);
    desktopState_.store(code, std::memory_order_release);
    if (desktopStateSink_) {
        desktopStateSink_->store(code, std::memory_order_release);
    }
}

bool CaptureWin::init(bool localCursor) {
    shutdown();
    localCursor_ = localCursor;

    initialDesktop_ = GetThreadDesktop(GetCurrentThreadId());
    captureThreadId_ = GetCurrentThreadId();
    lastDesktopProbeUs_ = nowUS();
    const WinDesktopState initState = probeWinDesktopState();
    setDesktopState(initState);
    if (initState == WinDesktopState::Locked) {
        shutdown();
        return false;
    }
    if (initState == WinDesktopState::SecureDesktopActive && isRunningAsSystem()) {
        (void)switchThreadToActiveInputDesktop(attachedDesktop_, /*requireUnlocked=*/true);
    }

    // Ensure the capture thread is Per-Monitor-V2 DPI aware so DXGI reports
    // true physical resolution (e.g. 3840x2160 at 200% DPI) and DuplicateOutput1
    // delivers native R16G16B16A16_FLOAT scRGB HDR frames instead of virtualized BGRA8.
    SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);

    if (!selectPrimaryAdapterAndOutput()) {
        shutdown();
        return false;
    }
    {
        // Hold per-app NVIDIA DRS PREFERRED_PSTATE_PREFER_MAX strictly across
        // D3D11 device creation (reverted immediately before init() returns) so
        // the capture/encode devices hold P0 during active sessions without
        // leaving DRS mutated on disk or affecting sibling Electron GPU processes.
        const GpuVendorPref vendorPref = preferredGpuVendorFromEnv();
        const bool wantNvidiaBoost =
            (vendorPref == GpuVendorPref::Auto || vendorPref == GpuVendorPref::Nvidia) &&
            (isNvidiaVendor(info_.vendorId) || hasHardwareNvidiaAdapter(factory_.Get()));
        ScopedNvidiaPerfBoost gpuBoost(wantNvidiaBoost);
        if (!createD3D11Device()) {
            shutdown();
            return false;
        }
        if (!initEncodeDevice()) {
            shutdown();
            return false;
        }
    }
    refreshDisplayMetadata();
    if (!createDuplication()) {
        shutdown();
        return false;
    }
    if (!isConsoleSessionUnlocked()) {
        shutdown();
        return false;
    }
    return true;
}

void CaptureWin::resetDesktopSurfaces() noexcept {
    captureKeyedMutex_.Reset();
    encodeKeyedMutex_.Reset();
    sharedEncodeTex_.Reset();
    sharedCaptureTex_.Reset();
    captureStagingTex_.Reset();
    encodeDesktopCopy_.Reset();
    desktopCopy_.Reset();
    desktopCopyDesc_ = {};
    transferMode_ = CrossTransferMode::None;
    hasDesktopFrame_ = false;
    desktopCopyFromGdi_ = false;
    firstFrameWaitStartUs_ = 0;
}

void CaptureWin::shutdown() {
    duplication_.Reset();
    resetDesktopSurfaces();
    cursorSrv_.Reset();
    cursorTex_.Reset();
    encodeContext_.Reset();
    encodeDevice_.Reset();
    context_.Reset();
    device_.Reset();
    output_.Reset();
    adapter_.Reset();
    encodeAdapter_.Reset();
    factory_.Reset();
    info_ = {};
    captureHasVideoSupport_ = false;
    encodeHasVideoSupport_ = false;
    forceStagingFallback_ = false;
    consecutiveErrors_ = 0;
    lastCaptureUs_ = 0;
    lastDisplayUs_ = 0;
    cursorVisible_ = false;
    cursorX_ = 0;
    cursorY_ = 0;
    cursorW_ = 0;
    cursorH_ = 0;
    cursorMode_ = CursorMode::None;
    if (attachedDesktop_ != nullptr) {
        const HDESK restoreTarget =
            (captureThreadId_ != 0 && GetCurrentThreadId() == captureThreadId_)
                ? initialDesktop_
                : nullptr;
        restoreInitialDesktop(restoreTarget, attachedDesktop_);
    }
    initialDesktop_ = nullptr;
    captureThreadId_ = 0;
    lastDesktopProbeUs_ = 0;
    setDesktopState(WinDesktopState::Normal);
}

bool CaptureWin::selectPrimaryAdapterAndOutput() {
    ComPtr<IDXGIFactory1> freshFactory;
    if (!createDxgiFactory(freshFactory)) {
        return false;
    }

    // Query OS ground truth for the active primary monitor (HMONITOR + GDI szDevice).
    HMONITOR primaryMon = MonitorFromPoint(POINT{0, 0}, MONITOR_DEFAULTTOPRIMARY);
    MONITORINFOEXW primaryMonInfo{};
    primaryMonInfo.cbSize = sizeof(primaryMonInfo);
    const bool havePrimaryMonitor =
        primaryMon != nullptr &&
        GetMonitorInfoW(primaryMon, static_cast<LPMONITORINFO>(&primaryMonInfo)) != FALSE &&
        ((primaryMonInfo.dwFlags & MONITORINFOF_PRIMARY) != 0);

    struct OutputCandidate {
        ComPtr<IDXGIAdapter1> adapter;
        ComPtr<IDXGIOutput> output;
        DXGI_ADAPTER_DESC1 adapterDesc{};
        DXGI_OUTPUT_DESC outputDesc{};
        uint32_t adapterIndex = 0;
        uint32_t outputIndex = 0;
        uint32_t width = 0;
        uint32_t height = 0;
        bool isPrimary = false;
        bool isIndirect = false;
    };

    OutputCandidate matchedPrimary{};
    OutputCandidate fallback{};

    auto scanPass = [&](bool softwarePass) -> bool {
        for (UINT aIdx = 0;; ++aIdx) {
            ComPtr<IDXGIAdapter1> adapter;
            const HRESULT hr = freshFactory->EnumAdapters1(aIdx, &adapter);
            if (hr == DXGI_ERROR_NOT_FOUND) break;
            if (FAILED(hr) || !adapter) continue;

            DXGI_ADAPTER_DESC1 aDesc{};
            if (FAILED(adapter->GetDesc1(&aDesc))) continue;

            const bool isSw = isSoftwareOrRemoteAdapter(aDesc);
            if (softwarePass != isSw) continue;

            for (UINT oIdx = 0;; ++oIdx) {
                ComPtr<IDXGIOutput> output;
                const HRESULT ohr = adapter->EnumOutputs(oIdx, &output);
                if (ohr == DXGI_ERROR_NOT_FOUND) break;
                if (FAILED(ohr) || !output) continue;

                DXGI_OUTPUT_DESC oDesc{};
                if (FAILED(output->GetDesc(&oDesc))) continue;
                if (!oDesc.AttachedToDesktop) continue;
                if (oDesc.Monitor == nullptr && oDesc.DeviceName[0] == L'\0') continue;

                const uint32_t width = static_cast<uint32_t>(
                    std::max<LONG>(0, oDesc.DesktopCoordinates.right - oDesc.DesktopCoordinates.left));
                const uint32_t height = static_cast<uint32_t>(
                    std::max<LONG>(0, oDesc.DesktopCoordinates.bottom - oDesc.DesktopCoordinates.top));
                if (width == 0 || height == 0) continue;

                bool isPrimary = false;
                if (oDesc.Monitor != nullptr) {
                    MONITORINFOEXW monInfo{};
                    monInfo.cbSize = sizeof(monInfo);
                    if (GetMonitorInfoW(oDesc.Monitor, static_cast<LPMONITORINFO>(&monInfo)) != FALSE &&
                        (monInfo.dwFlags & MONITORINFOF_PRIMARY) != 0) {
                        isPrimary = true;
                    }
                    if (!isPrimary && havePrimaryMonitor && oDesc.Monitor == primaryMon) {
                        isPrimary = true;
                    }
                }
                if (!isPrimary && havePrimaryMonitor &&
                    primaryMonInfo.szDevice[0] != L'\0' &&
                    oDesc.DeviceName[0] != L'\0' &&
                    _wcsicmp(oDesc.DeviceName, primaryMonInfo.szDevice) == 0) {
                    isPrimary = true;
                }

                if (isPrimary) {
                    matchedPrimary.adapter = adapter;
                    matchedPrimary.output = output;
                    matchedPrimary.adapterDesc = aDesc;
                    matchedPrimary.outputDesc = oDesc;
                    matchedPrimary.adapterIndex = aIdx;
                    matchedPrimary.outputIndex = oIdx;
                    matchedPrimary.width = width;
                    matchedPrimary.height = height;
                    matchedPrimary.isPrimary = true;
                    matchedPrimary.isIndirect = isIndirectAdapterDesc(aDesc);
                    return true;
                }

                if (!fallback.adapter) {
                    fallback.adapter = adapter;
                    fallback.output = output;
                    fallback.adapterDesc = aDesc;
                    fallback.outputDesc = oDesc;
                    fallback.adapterIndex = aIdx;
                    fallback.outputIndex = oIdx;
                    fallback.width = width;
                    fallback.height = height;
                    fallback.isPrimary = false;
                    fallback.isIndirect = isIndirectAdapterDesc(aDesc);
                }
            }
        }
        return false;
    };

    // Strict two-pass search for MONITORINFOF_PRIMARY:
    //   Pass 1: Hardware adapters (!(Flags & (SOFTWARE | REMOTE))).
    //   Pass 2: Any remaining software / indirect display adapters.
    OutputCandidate selected{};
    if (scanPass(false) || scanPass(true)) {
        selected = std::move(matchedPrimary);
    } else if (!havePrimaryMonitor && fallback.adapter && fallback.output) {
        // Only fall back to a non-primary output if Windows resolved zero primary monitor.
        selected = std::move(fallback);
    } else {
        // Never silently fall back to a secondary monitor when a MONITORINFOF_PRIMARY
        // display exists elsewhere (e.g. an IddCx virtual primary still enumerating).
        return false;
    }

    factory_ = std::move(freshFactory);
    adapter_ = std::move(selected.adapter);
    output_ = std::move(selected.output);
    info_.adapterIndex = selected.adapterIndex;
    info_.outputIndex = selected.outputIndex;
    info_.vendorId = selected.adapterDesc.VendorId;
    info_.adapterVendorId = selected.adapterDesc.VendorId;
    info_.deviceId = selected.adapterDesc.DeviceId;
    info_.adapterLuid = selected.adapterDesc.AdapterLuid;
    info_.adapterName = selected.adapterDesc.Description;
    info_.outputDeviceName = selected.outputDesc.DeviceName;
    info_.deviceName = selected.outputDesc.DeviceName;
    info_.rotation = selected.outputDesc.Rotation;
    info_.width = selected.width;
    info_.height = selected.height;
    info_.isIndirect = selected.isIndirect;
    info_.isPrimary = selected.isPrimary;
    return info_.width > 0 && info_.height > 0;
}

bool CaptureWin::createD3D11Device() {
    if (!adapter_) return false;

    bool hasVideoSupport = false;
    if (!createD3D11DeviceOnAdapter(adapter_.Get(), /*requireVideoSupport=*/false,
                                    device_, context_, hasVideoSupport)) {
        captureHasVideoSupport_ = false;
        return false;
    }
    captureHasVideoSupport_ = hasVideoSupport;
    if (!captureHasVideoSupport_) {
        info_.isIndirect = true;
    }
    return true;
}

bool CaptureWin::findPreferredEncodeAdapter(ComPtr<IDXGIAdapter1> &outAdapter,
                                            DXGI_ADAPTER_DESC1 &outDesc,
                                            uint32_t *outAdapterIndex) const {
    outAdapter.Reset();
    outDesc = {};
    if (outAdapterIndex) *outAdapterIndex = 0;

    auto ranked = enumerateHardwareEncodeAdapters(factory_.Get());
    if (ranked.empty()) return false;

    outAdapter = std::move(ranked.front().adapter);
    outDesc = ranked.front().desc;
    if (outAdapterIndex) *outAdapterIndex = ranked.front().adapterIndex;
    return outAdapter != nullptr;
}

bool CaptureWin::initEncodeDevice() {
    encodeAdapter_.Reset();
    encodeDevice_.Reset();
    encodeContext_.Reset();
    info_.encodeVendorId = 0;
    info_.encodeAdapterLuid = {};
    info_.encodeAdapterName.clear();
    info_.crossAdapter = false;

    if (!device_ || !context_ || !adapter_) return false;

    auto useSingleDevice = [&]() {
        encodeAdapter_ = adapter_;
        encodeDevice_ = device_;
        encodeContext_ = context_;
        encodeHasVideoSupport_ = captureHasVideoSupport_;
        info_.encodeVendorId = info_.vendorId;
        info_.encodeAdapterLuid = info_.adapterLuid;
        info_.encodeAdapterName = info_.adapterName;
        info_.crossAdapter = false;
    };

    auto tryCreateDedicatedEncodeDevice = [&](const ComPtr<IDXGIAdapter1> &targetAdapter,
                                              uint32_t vendorId,
                                              LUID adapterLuid,
                                              const std::wstring &adapterName) -> bool {
        ComPtr<ID3D11Device> encDev;
        ComPtr<ID3D11DeviceContext> encCtx;
        bool encVideo = false;
        if (!createD3D11DeviceOnAdapter(targetAdapter.Get(), /*requireVideoSupport=*/true,
                                        encDev, encCtx, encVideo) ||
            !encVideo) {
            return false;
        }
        encodeAdapter_ = targetAdapter;
        encodeDevice_ = std::move(encDev);
        encodeContext_ = std::move(encCtx);
        encodeHasVideoSupport_ = true;
        info_.encodeVendorId = vendorId;
        info_.encodeAdapterLuid = adapterLuid;
        info_.encodeAdapterName = adapterName;
        info_.crossAdapter = !luidEqual(info_.adapterLuid, info_.encodeAdapterLuid);
        return true;
    };

    const GpuVendorPref vendorPref = preferredGpuVendorFromEnv();
    const bool captureIsHardwareWithVideo =
        !info_.isIndirect &&
        captureHasVideoSupport_ &&
        isKnownHardwareGpuVendor(info_.vendorId);

    // Explicit UR_WIN_GPU_VENDOR override (e.g. "amd", "intel", "nvidia"):
    // cleanly direct encodeDevice_ to the requested vendor while leaving default
    // Auto behavior untouched.
    if (vendorPref != GpuVendorPref::Auto) {
        if (captureIsHardwareWithVideo && vendorMatchesPref(info_.vendorId, vendorPref)) {
            if (tryCreateDedicatedEncodeDevice(adapter_, info_.vendorId, info_.adapterLuid, info_.adapterName)) {
                return true;
            }
            useSingleDevice();
            return true;
        }
        const auto ranked = enumerateHardwareEncodeAdapters(factory_.Get());
        for (const auto &cand : ranked) {
            if (!vendorMatchesPref(cand.desc.VendorId, vendorPref)) continue;
            if (tryCreateDedicatedEncodeDevice(cand.adapter, cand.desc.VendorId,
                                               cand.desc.AdapterLuid, cand.desc.Description)) {
                return true;
            }
        }
    }

    // Hardware NVIDIA capture adapter: create a dedicated same-adapter encodeDevice_
    // (both devices keep SetMultithreadProtected(TRUE)) so AcquireNextFrame() on device_
    // never stalls async nvEncLockBitstream()/nvEncUnlockBitstream() on encodeDevice_.
    if (captureIsHardwareWithVideo && isNvidiaVendor(info_.vendorId)) {
        if (tryCreateDedicatedEncodeDevice(adapter_, info_.vendorId, info_.adapterLuid, info_.adapterName)) {
            return true;
        }
        useSingleDevice();
        return true;
    }

    // Hardware Intel/AMD capture adapter: prefer a separate NVIDIA GPU for cross-adapter
    // NVENC when present; otherwise create a dedicated same-adapter encodeDevice_.
    if (captureIsHardwareWithVideo) {
        ComPtr<IDXGIAdapter1> preferred;
        DXGI_ADAPTER_DESC1 prefDesc{};
        if (findPreferredEncodeAdapter(preferred, prefDesc) &&
            isNvidiaVendor(prefDesc.VendorId) &&
            !luidEqual(prefDesc.AdapterLuid, info_.adapterLuid)) {
            if (tryCreateDedicatedEncodeDevice(preferred, prefDesc.VendorId,
                                               prefDesc.AdapterLuid, prefDesc.Description)) {
                return true;
            }
        }
        if (tryCreateDedicatedEncodeDevice(adapter_, info_.vendorId, info_.adapterLuid, info_.adapterName)) {
            return true;
        }
        useSingleDevice();
        return true;
    }

    // Capture adapter is indirect / software / Microsoft Basic / lacks video support:
    // select the best hardware encode GPU using unified ranking (NVIDIA > dGPU(VRAM) > iGPU).
    const auto ranked = enumerateHardwareEncodeAdapters(factory_.Get());
    for (const auto &cand : ranked) {
        if (tryCreateDedicatedEncodeDevice(cand.adapter, cand.desc.VendorId,
                                           cand.desc.AdapterLuid, cand.desc.Description)) {
            return true;
        }
    }

    // No separate hardware encode GPU available (e.g. pure software VM): fall back to capture device.
    useSingleDevice();
    return true;
}

void CaptureWin::refreshDisplayMetadata() {
    if (!output_) return;

    DXGI_OUTPUT_DESC oDesc{};
    if (SUCCEEDED(output_->GetDesc(&oDesc))) {
        if (localCursor_) {
            UINT dpiX = 96, dpiY = 96;
            cursorScale_ = SUCCEEDED(GetDpiForMonitor(oDesc.Monitor, MDT_EFFECTIVE_DPI, &dpiX, &dpiY))
                ? float(dpiX)/96.f : 1.f;
            havePointer_ = false;
            localShape_ = {};
        }
        info_.outputDeviceName = oDesc.DeviceName;
        info_.deviceName = oDesc.DeviceName;
        info_.rotation = oDesc.Rotation;
        info_.width = static_cast<uint32_t>(std::max<LONG>(0, oDesc.DesktopCoordinates.right - oDesc.DesktopCoordinates.left));
        info_.height = static_cast<uint32_t>(std::max<LONG>(0, oDesc.DesktopCoordinates.bottom - oDesc.DesktopCoordinates.top));
    }

    info_.isHdr = false;
    info_.colorSpace = DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709;
    info_.maxLuminance = 1000.0f;
    ComPtr<IDXGIOutput6> output6;
    if (SUCCEEDED(output_.As(&output6)) && output6) {
        DXGI_OUTPUT_DESC1 desc1{};
        if (SUCCEEDED(output6->GetDesc1(&desc1))) {
            info_.colorSpace = desc1.ColorSpace;
            info_.isHdr =
                (desc1.ColorSpace == DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020) ||
                (desc1.ColorSpace == DXGI_COLOR_SPACE_RGB_FULL_G10_NONE_P709);
            if (std::isfinite(desc1.MaxLuminance) && desc1.MaxLuminance >= 80.0f) {
                info_.maxLuminance = desc1.MaxLuminance;
            }
        }
    }

    info_.refreshHz = 0.0;
    info_.sdrWhiteNits = 200.0f;
    DEVMODEW dm{};
    dm.dmSize = sizeof(dm);
    if (!info_.outputDeviceName.empty() &&
        EnumDisplaySettingsExW(info_.outputDeviceName.c_str(), ENUM_CURRENT_SETTINGS, &dm, 0)) {
        if (dm.dmPelsWidth > 0 && dm.dmPelsHeight > 0) {
            info_.width = dm.dmPelsWidth;
            info_.height = dm.dmPelsHeight;
        }
        if (dm.dmDisplayFrequency >= 20 && dm.dmDisplayFrequency <= 500) {
            info_.refreshHz = static_cast<double>(dm.dmDisplayFrequency);
        }
    }
    if (!info_.outputDeviceName.empty()) {
        querySdrWhiteNitsAndRefresh(info_.outputDeviceName.c_str(), info_.sdrWhiteNits, info_.refreshHz);
    }
}

bool CaptureWin::createDuplication(HRESULT *outHr) {
    if (outHr) *outHr = S_OK;
    duplication_.Reset();
    if (!output_ || !device_) {
        if (outHr) *outHr = E_POINTER;
        return false;
    }

    HRESULT hr = E_FAIL;
    ComPtr<IDXGIOutput5> output5;
    if (SUCCEEDED(output_.As(&output5)) && output5) {
        const DXGI_FORMAT formats[] = {
            DXGI_FORMAT_R16G16B16A16_FLOAT,
            DXGI_FORMAT_R10G10B10A2_UNORM,
            DXGI_FORMAT_B8G8R8A8_UNORM,
        };
        hr = output5->DuplicateOutput1(
            device_.Get(),
            0,
            static_cast<UINT>(ARRAYSIZE(formats)),
            formats,
            &duplication_);
        if (SUCCEEDED(hr) && duplication_) {
            hasDesktopFrame_ = false;
            desktopCopyFromGdi_ = false;
            firstFrameWaitStartUs_ = 0;
            return true;
        }
    }

    ComPtr<IDXGIOutput1> output1;
    if (SUCCEEDED(output_.As(&output1)) && output1) {
        hr = output1->DuplicateOutput(device_.Get(), &duplication_);
        if (SUCCEEDED(hr) && duplication_) {
            hasDesktopFrame_ = false;
            desktopCopyFromGdi_ = false;
            firstFrameWaitStartUs_ = 0;
            return true;
        }
    }
    if (outHr) *outHr = hr;
    return false;
}

bool CaptureWin::isCaptureDeviceLost() const {
    if (!device_) return true;
    return FAILED(device_->GetDeviceRemovedReason());
}

bool CaptureWin::isEncodeDeviceLost() const {
    ID3D11Device *enc = encodeDevice();
    if (!enc) return true;
    return FAILED(enc->GetDeviceRemovedReason());
}

bool CaptureWin::isDeviceLost() const {
    return isCaptureDeviceLost() || isEncodeDeviceLost();
}

AcquireResult CaptureWin::tryRecoverDuplication() {
    // If the encode GPU (hosting ColorConvertWin + Encoder) was lost, the host must tear down.
    if (isEncodeDeviceLost()) {
        return AcquireResult::Error;
    }

    const WinDesktopState state = probeWinDesktopState();
    lastDesktopProbeUs_ = nowUS();
    setDesktopState(state);

    if (state == WinDesktopState::Locked) {
        // Security boundary: NEVER attach to Winlogon when the console session is locked (Win+L).
        duplication_.Reset();
        if (attachedDesktop_ != nullptr &&
            captureThreadId_ != 0 && GetCurrentThreadId() == captureThreadId_) {
            restoreInitialDesktop(initialDesktop_, attachedDesktop_);
        }
        Sleep(100);
        return AcquireResult::Timeout;
    }

    if (state == WinDesktopState::UacBlocked) {
        // Non-service mode blocked by UAC Secure Desktop:
        // Short-circuit BEFORE resetDesktopSurfaces() so the last valid pre-UAC
        // GPU frame stays intact (zero black frames, zero DXGI/factory churn).
        Sleep(100);
        return AcquireResult::Timeout;
    }

    if (state == WinDesktopState::SecureDesktopActive) {
        if (!isRunningAsSystem()) {
            setDesktopState(WinDesktopState::UacBlocked);
            Sleep(100);
            return AcquireResult::Timeout;
        }
        // SYSTEM service mode with unlocked session: follow WinSta0\Winlogon BEFORE
        // enumerating outputs / creating DXGI duplication so UAC renders live.
        duplication_.Reset();
        if (!switchThreadToActiveInputDesktop(attachedDesktop_, /*requireUnlocked=*/true)) {
            setDesktopState(probeWinDesktopState());
            Sleep(100);
            return AcquireResult::Timeout;
        }
    } else if (isRunningAsSystem()) {
        // Normal (WinSta0\Default): if SYSTEM service mode previously followed Winlogon,
        // switch back cleanly to Default before recreating DXGI duplication.
        duplication_.Reset();
        (void)switchThreadToActiveInputDesktop(attachedDesktop_, /*requireUnlocked=*/true);
    }

    const std::wstring prevDeviceName = info_.outputDeviceName;
    const uint32_t prevWidth = info_.width;
    const uint32_t prevHeight = info_.height;

    if (!selectPrimaryAdapterAndOutput()) {
        // Transient desktop switch (UAC / secure desktop / monitor sleep / virtual display hot-plug).
        Sleep(50);
        return AcquireResult::Timeout;
    }

    // Drop stale capture-side duplication and desktop/shared surfaces before rebinding.
    duplication_.Reset();
    resetDesktopSurfaces();

    const bool matchesEncodeAdapter =
        encodeDevice_ != nullptr &&
        luidEqual(info_.adapterLuid, info_.encodeAdapterLuid);

    bool matchesCaptureDevice = false;
    if (device_ && !isCaptureDeviceLost()) {
        ComPtr<IDXGIDevice> dxgiDev;
        ComPtr<IDXGIAdapter> devAdapter;
        if (SUCCEEDED(device_.As(&dxgiDev)) && dxgiDev &&
            SUCCEEDED(dxgiDev->GetAdapter(&devAdapter)) && devAdapter) {
            DXGI_ADAPTER_DESC d{};
            if (SUCCEEDED(devAdapter->GetDesc(&d))) {
                matchesCaptureDevice = luidEqual(d.AdapterLuid, info_.adapterLuid);
            }
        }
    }

    if (matchesCaptureDevice) {
        // Same healthy capture adapter: keep existing capture device (preserving
        // dedicated encodeDevice_ separation) and recreate transfer surfaces on next frame.
        info_.crossAdapter = encodeDevice_ != nullptr && !matchesEncodeAdapter;
    } else {
        // Capture adapter changed (e.g. virtual primary hot-plugged onto/off an indirect adapter),
        // or capture-only device was reset: recreate capture device while keeping encodeDevice_ intact.
        context_.Reset();
        device_.Reset();
        captureHasVideoSupport_ = false;
        if (!createD3D11Device()) {
            if (matchesEncodeAdapter) {
                // Dedicated same-adapter capture device creation failed: fall back to encodeDevice_.
                device_ = encodeDevice_;
                context_ = encodeContext_;
                captureHasVideoSupport_ = encodeHasVideoSupport_;
            } else {
                if (++consecutiveErrors_ > 20) {
                    return AcquireResult::Error;
                }
                Sleep(50);
                return AcquireResult::Timeout;
            }
        }
        if (!encodeDevice_ && !initEncodeDevice()) {
            return AcquireResult::Error;
        }
        info_.crossAdapter = encodeDevice_ != nullptr &&
                             !luidEqual(info_.adapterLuid, info_.encodeAdapterLuid);
        forceStagingFallback_ = false;
    }

    refreshDisplayMetadata();
    if (info_.outputDeviceName != prevDeviceName ||
        info_.width != prevWidth ||
        info_.height != prevHeight) {
        cursorVisible_ = false;
    }

    HRESULT dupHr = S_OK;
    if (!createDuplication(&dupHr)) {
        if (isEncodeDeviceLost() || (!hasSeparateEncodeDevice() && isDeviceLostHr(dupHr))) {
            return AcquireResult::Error;
        }
        if (hasSeparateEncodeDevice() && isDeviceLostHr(dupHr)) {
            context_.Reset();
            device_.Reset();
            captureHasVideoSupport_ = false;
            if (++consecutiveErrors_ > 20) {
                return AcquireResult::Error;
            }
        }
        // Keep retrying transiently while session is alive (UAC / secure desktop / mode switch).
        const WinDesktopState postFailState = probeWinDesktopState();
        lastDesktopProbeUs_ = nowUS();
        setDesktopState(postFailState);
        Sleep(50);
        return AcquireResult::Timeout;
    }

    consecutiveErrors_ = 0;
    return AcquireResult::Reinitialized;
}

ID3D11Texture2D *CaptureWin::outputDesktopTexture() const noexcept {
    return hasSeparateEncodeDevice() ? encodeDesktopCopy_.Get() : desktopCopy_.Get();
}

bool CaptureWin::captureGdiSnapshot(CapturedFrame &out) {
    ID3D11Device *encDev = encodeDevice();
    ID3D11DeviceContext *encCtx = encodeContext();
    if (!device_ || !context_ || !encDev || !encCtx) return false;

    // Guard before BitBlt: abort if locked, UacBlocked, or active input desktop differs
    // from this thread's desktop (prevents emitting an all-black UAC/secure-desktop frame).
    WinDesktopState preState = WinDesktopState::Normal;
    if (!isCurrentThreadOnActiveInputDesktop(&preState)) {
        setDesktopState(preState);
        return false;
    }
    setDesktopState(preState);

    int srcX = 0;
    int srcY = 0;
    uint32_t w = info_.width;
    uint32_t h = info_.height;
    if (output_) {
        DXGI_OUTPUT_DESC oDesc{};
        if (SUCCEEDED(output_->GetDesc(&oDesc))) {
            srcX = static_cast<int>(oDesc.DesktopCoordinates.left);
            srcY = static_cast<int>(oDesc.DesktopCoordinates.top);
            const LONG rw = oDesc.DesktopCoordinates.right - oDesc.DesktopCoordinates.left;
            const LONG rh = oDesc.DesktopCoordinates.bottom - oDesc.DesktopCoordinates.top;
            if (rw > 0 && rh > 0) {
                w = static_cast<uint32_t>(rw);
                h = static_cast<uint32_t>(rh);
            }
        }
    }
    if (w == 0 || h == 0) {
        const int smW = GetSystemMetrics(SM_CXSCREEN);
        const int smH = GetSystemMetrics(SM_CYSCREEN);
        if (smW <= 0 || smH <= 0) return false;
        w = static_cast<uint32_t>(smW);
        h = static_cast<uint32_t>(smH);
    }
    if (w > 16384 || h > 16384) return false;

    HDC screenDc = GetDC(nullptr);
    if (!screenDc) return false;

    HDC memDc = CreateCompatibleDC(screenDc);
    if (!memDc) {
        ReleaseDC(nullptr, screenDc);
        return false;
    }

    BITMAPINFO bmi{};
    bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    bmi.bmiHeader.biWidth = static_cast<LONG>(w);
    bmi.bmiHeader.biHeight = -static_cast<LONG>(h); // top-down 32bpp BGRA
    bmi.bmiHeader.biPlanes = 1;
    bmi.bmiHeader.biBitCount = 32;
    bmi.bmiHeader.biCompression = BI_RGB;

    void *bits = nullptr;
    HBITMAP dib = CreateDIBSection(memDc, &bmi, DIB_RGB_COLORS, &bits, nullptr, 0);
    if (!dib || !bits) {
        if (dib) DeleteObject(dib);
        DeleteDC(memDc);
        ReleaseDC(nullptr, screenDc);
        return false;
    }

    HGDIOBJ oldObj = SelectObject(memDc, dib);
    if (!oldObj || oldObj == HGDI_ERROR) {
        DeleteObject(dib);
        DeleteDC(memDc);
        ReleaseDC(nullptr, screenDc);
        return false;
    }

    const BOOL bltOk = BitBlt(
        memDc, 0, 0, static_cast<int>(w), static_cast<int>(h),
        screenDc, srcX, srcY, SRCCOPY | CAPTUREBLT);
    bool postDesktopOk = false;
    if (bltOk) {
        GdiFlush();
        // Guard after BitBlt: discard if desktop switched or UAC/Lock appeared mid-BitBlt.
        WinDesktopState postState = WinDesktopState::Normal;
        postDesktopOk = isCurrentThreadOnActiveInputDesktop(&postState);
        setDesktopState(postState);
    }

    bool uploaded = false;
    if (bltOk && postDesktopOk) {
        D3D11_TEXTURE2D_DESC srcDesc{};
        srcDesc.Width = w;
        srcDesc.Height = h;
        srcDesc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
        if (ensureDesktopCopy(srcDesc)) {
            if (ID3D11Texture2D *dstTex = outputDesktopTexture()) {
                // Upload directly onto encodeDevice_ (zero cross-adapter hop needed for GDI bits).
                encCtx->UpdateSubresource(dstTex, 0, nullptr, bits, w * 4u, 0);
                uploaded = true;
            }
        }
    }

    SelectObject(memDc, oldObj);
    DeleteObject(dib);
    DeleteDC(memDc);
    ReleaseDC(nullptr, screenDc);

    ID3D11Texture2D *outTex = outputDesktopTexture();
    if (!uploaded || !outTex) return false;

    const uint64_t captureUs = nowUS();
    hasDesktopFrame_ = true;
    desktopCopyFromGdi_ = true;
    firstFrameWaitStartUs_ = 0;
    lastCaptureUs_ = captureUs;
    lastDisplayUs_ = 0;

    out = {};
    out.texture = outTex;
    out.format = desktopCopyDesc_.Format;
    out.width = desktopCopyDesc_.Width;
    out.height = desktopCopyDesc_.Height;
    out.displayUs = 0;
    out.captureUs = captureUs;
    out.desktopUpdated = true;
    out.cursorUpdated = false;
    out.isHdr = false;
    out.colorSpace = DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709;
    out.sdrWhiteNits = info_.sdrWhiteNits;
    out.maxLuminance = info_.maxLuminance;
    out.rotation = DXGI_MODE_ROTATION_IDENTITY;
    if (!localCursor_ && cursorVisible_ && cursorSrv_) {
        out.cursor.visible = true;
        out.cursor.x = cursorX_;
        out.cursor.y = cursorY_;
        out.cursor.width = cursorW_;
        out.cursor.height = cursorH_;
        out.cursor.mode = cursorMode_;
        out.cursor.srv = cursorSrv_;
    }
    return true;
}

bool CaptureWin::createStagingTransferTexture(const D3D11_TEXTURE2D_DESC &desc) {
    captureStagingTex_.Reset();
    if (!device_) return false;

    D3D11_TEXTURE2D_DESC stg{};
    stg.Width = desc.Width;
    stg.Height = desc.Height;
    stg.MipLevels = 1;
    stg.ArraySize = 1;
    stg.Format = desc.Format;
    stg.SampleDesc.Count = 1;
    stg.SampleDesc.Quality = 0;
    stg.Usage = D3D11_USAGE_STAGING;
    stg.BindFlags = 0;
    stg.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    stg.MiscFlags = 0;

    if (FAILED(device_->CreateTexture2D(&stg, nullptr, &captureStagingTex_)) || !captureStagingTex_) {
        return false;
    }
    transferMode_ = CrossTransferMode::StagingCpu;
    return true;
}

bool CaptureWin::setupCrossAdapterTransfer(const D3D11_TEXTURE2D_DESC &desc) {
    captureKeyedMutex_.Reset();
    encodeKeyedMutex_.Reset();
    sharedEncodeTex_.Reset();
    sharedCaptureTex_.Reset();
    captureStagingTex_.Reset();
    transferMode_ = CrossTransferMode::None;

    if (!forceStagingFallback_) {
        // Preferred GPU-to-GPU path: NT-handle shared texture + KeyedMutex.
        // Try creating on capture device -> opening on encode device first, then
        // reverse direction if an indirect/software capture driver rejects allocation.
        constexpr UINT kBindCandidates[] = {
            D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_RENDER_TARGET,
            D3D11_BIND_SHADER_RESOURCE,
        };
        for (const UINT bindFlags : kBindCandidates) {
            if (tryOpenSharedPair(device_.Get(), encodeDevice_.Get(), desc, bindFlags,
                                  sharedCaptureTex_, captureKeyedMutex_,
                                  sharedEncodeTex_, encodeKeyedMutex_)) {
                transferMode_ = CrossTransferMode::SharedNtHandle;
                return true;
            }
        }
        for (const UINT bindFlags : kBindCandidates) {
            if (tryOpenSharedPair(encodeDevice_.Get(), device_.Get(), desc, bindFlags,
                                  sharedEncodeTex_, encodeKeyedMutex_,
                                  sharedCaptureTex_, captureKeyedMutex_)) {
                transferMode_ = CrossTransferMode::SharedNtHandle;
                return true;
            }
        }
    }

    // Universal fallback: staging-texture CPU copy into encodeDesktopCopy_.
    return createStagingTransferTexture(desc);
}

bool CaptureWin::ensureCaptureDesktopTexture(const D3D11_TEXTURE2D_DESC &desc) {
    if (!device_) return false;
    if (desktopCopy_) return true;
    return SUCCEEDED(device_->CreateTexture2D(&desc, nullptr, &desktopCopy_)) && desktopCopy_ != nullptr;
}

bool CaptureWin::ensureDesktopCopy(const D3D11_TEXTURE2D_DESC &srcDesc) {
    if (!device_ || srcDesc.Width == 0 || srcDesc.Height == 0 ||
        srcDesc.Format == DXGI_FORMAT_UNKNOWN) {
        return false;
    }

    const bool separate = hasSeparateEncodeDevice();
    const bool baseReady = separate ? (encodeDesktopCopy_ != nullptr) : (desktopCopy_ != nullptr);
    const bool transferReady =
        !separate ||
        ((transferMode_ == CrossTransferMode::SharedNtHandle &&
          sharedCaptureTex_ != nullptr && sharedEncodeTex_ != nullptr &&
          captureKeyedMutex_ != nullptr && encodeKeyedMutex_ != nullptr) ||
         (transferMode_ == CrossTransferMode::StagingCpu &&
          desktopCopy_ != nullptr && captureStagingTex_ != nullptr));

    if (baseReady &&
        desktopCopyDesc_.Width == srcDesc.Width &&
        desktopCopyDesc_.Height == srcDesc.Height &&
        desktopCopyDesc_.Format == srcDesc.Format &&
        transferReady) {
        return true;
    }

    resetDesktopSurfaces();

    D3D11_TEXTURE2D_DESC dst{};
    dst.Width = srcDesc.Width;
    dst.Height = srcDesc.Height;
    dst.MipLevels = 1;
    dst.ArraySize = 1;
    dst.Format = srcDesc.Format;
    dst.SampleDesc.Count = 1;
    dst.SampleDesc.Quality = 0;
    dst.Usage = D3D11_USAGE_DEFAULT;
    dst.BindFlags = D3D11_BIND_SHADER_RESOURCE;
    dst.CPUAccessFlags = 0;
    dst.MiscFlags = 0;

    if (separate) {
        if (!encodeDevice_ ||
            FAILED(encodeDevice_->CreateTexture2D(&dst, nullptr, &encodeDesktopCopy_)) ||
            !encodeDesktopCopy_) {
            resetDesktopSurfaces();
            return false;
        }
        if (!setupCrossAdapterTransfer(dst)) {
            resetDesktopSurfaces();
            return false;
        }
        // Only allocate capture-side desktopCopy_ for CPU staging fallback;
        // SharedNtHandle copies directly from acquiredTex -> sharedCaptureTex_.
        if (transferMode_ != CrossTransferMode::SharedNtHandle && !ensureCaptureDesktopTexture(dst)) {
            resetDesktopSurfaces();
            return false;
        }
    } else {
        if (!ensureCaptureDesktopTexture(dst)) {
            resetDesktopSurfaces();
            return false;
        }
    }

    desktopCopyDesc_ = dst;
    return true;
}

bool CaptureWin::transferDesktopToEncodeDevice(bool copiedDirectToShared) {
    if (!hasSeparateEncodeDevice()) return true;
    if (!encodeDesktopCopy_ || !context_ || !encodeContext_) return false;

    if (transferMode_ == CrossTransferMode::SharedNtHandle &&
        sharedCaptureTex_ && sharedEncodeTex_ &&
        captureKeyedMutex_ && encodeKeyedMutex_) {
        constexpr DWORD kSyncTimeoutMs = 250;
        bool captureSideReady = copiedDirectToShared;
        if (!captureSideReady && desktopCopy_) {
            const HRESULT acqCapHr = captureKeyedMutex_->AcquireSync(0, kSyncTimeoutMs);
            if (acqCapHr == S_OK) {
                context_->CopyResource(sharedCaptureTex_.Get(), desktopCopy_.Get());
                captureSideReady = (captureKeyedMutex_->ReleaseSync(1) == S_OK);
            } else if (acqCapHr == static_cast<HRESULT>(WAIT_ABANDONED)) {
                (void)captureKeyedMutex_->ReleaseSync(0);
            }
        }

        if (captureSideReady) {
            const HRESULT acqEncHr = encodeKeyedMutex_->AcquireSync(1, kSyncTimeoutMs);
            if (acqEncHr == S_OK) {
                encodeContext_->CopyResource(encodeDesktopCopy_.Get(), sharedEncodeTex_.Get());
                const HRESULT relEncHr = encodeKeyedMutex_->ReleaseSync(0);
                if (relEncHr == S_OK) {
                    return true;
                }
            } else if (acqEncHr == static_cast<HRESULT>(WAIT_ABANDONED)) {
                (void)encodeKeyedMutex_->ReleaseSync(0);
            }
        }

        // Propagate genuine device loss rather than masking it with CPU fallback.
        if (isDeviceLost()) {
            return false;
        }

        // Runtime keyed-mutex failure on an exotic WDDM driver: drop shared handles
        // and switch cleanly to staging-texture CPU copy.
        captureKeyedMutex_.Reset();
        encodeKeyedMutex_.Reset();
        sharedEncodeTex_.Reset();
        sharedCaptureTex_.Reset();
        forceStagingFallback_ = true;
        transferMode_ = CrossTransferMode::None;
        if (!desktopCopy_ || !createStagingTransferTexture(desktopCopyDesc_)) {
            return false;
        }
    }

    if (transferMode_ == CrossTransferMode::StagingCpu && desktopCopy_ && captureStagingTex_) {
        context_->CopyResource(captureStagingTex_.Get(), desktopCopy_.Get());
        D3D11_MAPPED_SUBRESOURCE mapped{};
        const HRESULT mapHr = context_->Map(captureStagingTex_.Get(), 0, D3D11_MAP_READ, 0, &mapped);
        if (FAILED(mapHr) || !mapped.pData) {
            return false;
        }
        encodeContext_->UpdateSubresource(
            encodeDesktopCopy_.Get(), 0, nullptr, mapped.pData, mapped.RowPitch, 0);
        context_->Unmap(captureStagingTex_.Get(), 0);
        return true;
    }

    return false;
}

bool CaptureWin::uploadCursorTexture(uint32_t width, uint32_t height, const uint8_t *bgra, CursorMode mode) {
    ID3D11Device *targetDev = encodeDevice();
    if (!width || !height || !bgra || !targetDev) return false;
    if (width > 512 || height > 512) return false;

    cursorSrv_.Reset();
    cursorTex_.Reset();

    D3D11_TEXTURE2D_DESC desc{};
    desc.Width = width;
    desc.Height = height;
    desc.MipLevels = 1;
    desc.ArraySize = 1;
    desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
    desc.SampleDesc.Count = 1;
    desc.Usage = D3D11_USAGE_IMMUTABLE;
    desc.BindFlags = D3D11_BIND_SHADER_RESOURCE;

    D3D11_SUBRESOURCE_DATA initData{};
    initData.pSysMem = bgra;
    initData.SysMemPitch = width * 4;

    if (FAILED(targetDev->CreateTexture2D(&desc, &initData, &cursorTex_)) || !cursorTex_) {
        return false;
    }
    if (FAILED(targetDev->CreateShaderResourceView(cursorTex_.Get(), nullptr, &cursorSrv_)) || !cursorSrv_) {
        cursorTex_.Reset();
        return false;
    }

    cursorW_ = width;
    cursorH_ = height;
    cursorMode_ = mode;
    return true;
}

static CursorStd standardCursor(HCURSOR cursor) {
    // IDC_* expands to an integer resource, even in non-UNICODE builds.
    static const struct { HCURSOR handle; CursorStd code; } known[] = {
#define UR_CURSOR(id, code) { LoadCursorW(nullptr, reinterpret_cast<LPCWSTR>(id)), CursorStd::code }
        UR_CURSOR(IDC_ARROW, Arrow), UR_CURSOR(IDC_IBEAM, Text), UR_CURSOR(IDC_HAND, Pointer),
        UR_CURSOR(IDC_SIZEWE, EW), UR_CURSOR(IDC_SIZENS, NS), UR_CURSOR(IDC_SIZENWSE, NWSE),
        UR_CURSOR(IDC_SIZENESW, NESW), UR_CURSOR(IDC_SIZEALL, Move), UR_CURSOR(IDC_CROSS, Crosshair),
        UR_CURSOR(IDC_NO, Forbidden), UR_CURSOR(IDC_WAIT, Wait), UR_CURSOR(IDC_APPSTARTING, Progress),
        UR_CURSOR(IDC_HELP, Help)
#undef UR_CURSOR
    };
    for (const auto &entry : known)
        if (cursor && cursor == entry.handle) return entry.code;
    return CursorStd::Custom;
}

void CaptureWin::syncPointer(const DXGI_OUTDUPL_FRAME_INFO &frameInfo) {
    const bool moved = frameInfo.LastMouseUpdateTime.QuadPart != 0;
    if (!cursorSink_ || (havePointer_ && !moved && !frameInfo.PointerShapeBufferSize)) return;
    CURSORINFO ci{};
    ci.cbSize = sizeof(ci);
    const bool valid = GetCursorInfo(&ci) != FALSE;
    const bool visible = moved ? frameInfo.PointerPosition.Visible != FALSE :
        (havePointer_ ? localShape_.visible : !valid || (ci.flags & CURSOR_SHOWING) != 0);
    const auto code = valid ? standardCursor(ci.hCursor) : CursorStd::Custom;
    const bool visibilityChanged = !havePointer_ || visible != localShape_.visible;
    DXGI_OUTDUPL_POINTER_SHAPE_INFO shape{};
    UINT bytes = 0;
    const bool fresh = frameInfo.PointerShapeBufferSize && readPointerShape(frameInfo, shape, bytes);
    if (code != CursorStd::Custom && visible) {
        if (!visibilityChanged && localShape_.stdCode == code) return;
        localShape_ = {};
        localShape_.stdCode = code;
    } else if (fresh) {
        CursorFormat format;
        switch (shape.Type) {
            case DXGI_OUTDUPL_POINTER_SHAPE_TYPE_COLOR: format = CursorFormat::Color; break;
            case DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MASKED_COLOR: format = CursorFormat::Masked; break;
            case DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MONOCHROME: format = CursorFormat::Mono; break;
            default: return;
        }
        CursorSnapshot next;
        if (!decodeCursor(next, format, pointerRawBuf_.data(), bytes, shape.Width, shape.Height, shape.Pitch))
            return;
        next.hotX = float(shape.HotSpot.x);
        next.hotY = float(shape.HotSpot.y);
        next.scale = cursorScale_;
        finishCursor(next);
        if (!visibilityChanged && next.hash == localShape_.hash && next.scale == localShape_.scale) return;
        localShape_ = std::move(next);
    } else if (!visibilityChanged) {
        return;
    } else if (localShape_.stdCode == CursorStd::Custom && localShape_.rgba.empty()) {
        localShape_.stdCode = CursorStd::Arrow;
    }
    havePointer_ = true;
    localShape_.visible = visible;
    cursorSink_->publish(localShape_);
}

bool CaptureWin::readPointerShape(const DXGI_OUTDUPL_FRAME_INFO &frameInfo,
                                  DXGI_OUTDUPL_POINTER_SHAPE_INFO &shapeInfo, UINT &requiredSize) {
    if (frameInfo.PointerShapeBufferSize == 0 || !duplication_) return false;
    if (frameInfo.PointerShapeBufferSize > 4 * 1024 * 1024) return false;

    pointerRawBuf_.resize(frameInfo.PointerShapeBufferSize);
    const HRESULT hr = duplication_->GetFramePointerShape(
        static_cast<UINT>(pointerRawBuf_.size()),
        pointerRawBuf_.data(),
        &requiredSize,
        &shapeInfo);
    return SUCCEEDED(hr) && shapeInfo.Width && shapeInfo.Height && requiredSize <= pointerRawBuf_.size();
}

bool CaptureWin::updatePointerShape(const DXGI_OUTDUPL_FRAME_INFO &frameInfo) {
    DXGI_OUTDUPL_POINTER_SHAPE_INFO shapeInfo{};
    UINT requiredSize = 0;
    if (!readPointerShape(frameInfo, shapeInfo, requiredSize)) return false;

    if (shapeInfo.Type == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_COLOR ||
        shapeInfo.Type == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MASKED_COLOR) {
        const uint32_t w = shapeInfo.Width;
        const uint32_t h = shapeInfo.Height;
        if (w > 512 || h > 512 || shapeInfo.Pitch < w * 4 ||
            static_cast<size_t>(shapeInfo.Pitch) * h > requiredSize) {
            return false;
        }
        cursorRgbaBuf_.resize(static_cast<size_t>(w) * h * 4);
        for (uint32_t y = 0; y < h; ++y) {
            std::memcpy(cursorRgbaBuf_.data() + static_cast<size_t>(y) * w * 4,
                        pointerRawBuf_.data() + static_cast<size_t>(y) * shapeInfo.Pitch,
                        static_cast<size_t>(w) * 4);
        }
        const CursorMode mode = (shapeInfo.Type == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_COLOR)
                                    ? CursorMode::Color
                                    : CursorMode::MaskedColor;
        return uploadCursorTexture(w, h, cursorRgbaBuf_.data(), mode);
    }

    if (shapeInfo.Type == DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MONOCHROME) {
        const uint32_t w = shapeInfo.Width;
        const uint32_t h = shapeInfo.Height / 2;
        if (w == 0 || h == 0 || w > 512 || h > 512 ||
            static_cast<size_t>(shapeInfo.Pitch) * shapeInfo.Height > requiredSize) {
            return false;
        }
        cursorRgbaBuf_.resize(static_cast<size_t>(w) * h * 4);
        const uint8_t *andMask = pointerRawBuf_.data();
        const uint8_t *xorMask = pointerRawBuf_.data() + static_cast<size_t>(shapeInfo.Pitch) * h;

        for (uint32_t y = 0; y < h; ++y) {
            for (uint32_t x = 0; x < w; ++x) {
                const uint8_t bit = static_cast<uint8_t>(0x80u >> (x & 7u));
                const size_t byteOff = static_cast<size_t>(y) * shapeInfo.Pitch + (x >> 3u);
                const bool andBit = (andMask[byteOff] & bit) != 0;
                const bool xorBit = (xorMask[byteOff] & bit) != 0;
                uint8_t *dst = cursorRgbaBuf_.data() + (static_cast<size_t>(y) * w + x) * 4;
                if (!andBit && !xorBit) {
                    // Opaque black
                    dst[0] = 0; dst[1] = 0; dst[2] = 0; dst[3] = 255;
                } else if (!andBit && xorBit) {
                    // Opaque white
                    dst[0] = 255; dst[1] = 255; dst[2] = 255; dst[3] = 255;
                } else if (andBit && !xorBit) {
                    // Transparent
                    dst[0] = 0; dst[1] = 0; dst[2] = 0; dst[3] = 0;
                } else {
                    // Invert sentinel (alpha == 128)
                    dst[0] = 255; dst[1] = 255; dst[2] = 255; dst[3] = 128;
                }
            }
        }
        return uploadCursorTexture(w, h, cursorRgbaBuf_.data(), CursorMode::Monochrome);
    }

    return false;
}

AcquireResult CaptureWin::acquire(uint32_t timeoutMs, CapturedFrame &out) {
    out = {};
    if (!duplication_) {
        return tryRecoverDuplication();
    }

    DXGI_OUTDUPL_FRAME_INFO frameInfo{};
    ComPtr<IDXGIResource> resource;
    const HRESULT hr = duplication_->AcquireNextFrame(timeoutMs, &frameInfo, &resource);

    if (hr == DXGI_ERROR_WAIT_TIMEOUT) {
        const uint64_t now = nowUS();
        if (lastDesktopProbeUs_ == 0 ||
            (now >= lastDesktopProbeUs_ && (now - lastDesktopProbeUs_) >= 150000ULL)) {
            lastDesktopProbeUs_ = now;
            WinDesktopState st = WinDesktopState::Normal;
            const bool threadMatchesInput = isCurrentThreadOnActiveInputDesktop(&st);
            setDesktopState(st);
            if (st == WinDesktopState::Locked) {
                duplication_.Reset();
                if (attachedDesktop_ != nullptr &&
                    captureThreadId_ != 0 && GetCurrentThreadId() == captureThreadId_) {
                    restoreInitialDesktop(initialDesktop_, attachedDesktop_);
                }
                return AcquireResult::Timeout;
            }
            if (st == WinDesktopState::UacBlocked) {
                return AcquireResult::Timeout;
            }
            if (!threadMatchesInput && isRunningAsSystem() &&
                (st == WinDesktopState::SecureDesktopActive || st == WinDesktopState::Normal)) {
                duplication_.Reset();
                return tryRecoverDuplication();
            }
        }

        // On a completely static Windows desktop (e.g. host window minimized to taskbar),
        // DXGI can return WAIT_TIMEOUT indefinitely. Fall back to a one-shot GDI snapshot
        // after ~200ms so Frame 1 delivers immediately instead of hitting startDeadline.
        if (!hasDesktopFrame_) {
            if (firstFrameWaitStartUs_ == 0) {
                firstFrameWaitStartUs_ = now;
            } else if (now >= firstFrameWaitStartUs_ && (now - firstFrameWaitStartUs_) >= 200000ULL) {
                if (captureGdiSnapshot(out)) {
                    return AcquireResult::Frame;
                }
                firstFrameWaitStartUs_ = now;
            }
        }
        return AcquireResult::Timeout;
    }

    if (isDeviceLostHr(hr)) {
        if (isEncodeDeviceLost() || !hasSeparateEncodeDevice()) {
            return AcquireResult::Error;
        }
        // Capture-only device lost (e.g. indirect display adapter hot-plug): recover capture side.
        duplication_.Reset();
        return tryRecoverDuplication();
    }

    if (hr == DXGI_ERROR_ACCESS_LOST ||
        hr == E_ACCESSDENIED ||
        hr == DXGI_ERROR_INVALID_CALL ||
        hr == DXGI_ERROR_SESSION_DISCONNECTED) {
        duplication_.Reset();
        return tryRecoverDuplication();
    }

    if (FAILED(hr) || !resource) {
        if (isEncodeDeviceLost()) return AcquireResult::Error;
        if (hasSeparateEncodeDevice() && isCaptureDeviceLost()) {
            duplication_.Reset();
            return tryRecoverDuplication();
        }
        if (++consecutiveErrors_ > 20) return AcquireResult::Error;
        Sleep(50);
        return AcquireResult::Timeout;
    }

    const uint64_t captureUs = nowUS();

    // Enforce lock-screen security boundary on every frame whenever desktop state is
    // non-Normal (SecureDesktopActive / Locked / UacBlocked) and periodically (~150ms)
    // during Normal streaming so Lock Screen frames are never emitted.
    const int32_t curDesktopCode = desktopState_.load(std::memory_order_relaxed);
    const bool nonNormalDesktop =
        (curDesktopCode != static_cast<int32_t>(WinDesktopState::Normal));
    const bool onSecureDesktop =
        (curDesktopCode == static_cast<int32_t>(WinDesktopState::SecureDesktopActive));
    const bool duePeriodicLockCheck =
        (lastDesktopProbeUs_ == 0) ||
        (captureUs >= lastDesktopProbeUs_ && (captureUs - lastDesktopProbeUs_) >= 150000ULL);
    if (nonNormalDesktop || duePeriodicLockCheck) {
        if (duePeriodicLockCheck) {
            lastDesktopProbeUs_ = captureUs;
        }
        if (!isConsoleSessionUnlocked()) {
            duplication_->ReleaseFrame();
            duplication_.Reset();
            if (attachedDesktop_ != nullptr &&
                captureThreadId_ != 0 && GetCurrentThreadId() == captureThreadId_) {
                restoreInitialDesktop(initialDesktop_, attachedDesktop_);
            }
            setDesktopState(WinDesktopState::Locked);
            return AcquireResult::Timeout;
        }
        if (!onSecureDesktop && nonNormalDesktop) {
            const WinDesktopState freshState = probeWinDesktopState();
            setDesktopState(freshState);
            if (freshState == WinDesktopState::Locked ||
                freshState == WinDesktopState::UacBlocked) {
                duplication_->ReleaseFrame();
                if (freshState == WinDesktopState::Locked) {
                    duplication_.Reset();
                    if (attachedDesktop_ != nullptr &&
                        captureThreadId_ != 0 && GetCurrentThreadId() == captureThreadId_) {
                        restoreInitialDesktop(initialDesktop_, attachedDesktop_);
                    }
                }
                return AcquireResult::Timeout;
            }
        }
    }

    bool cursorChanged = false;
    if (localCursor_) {
        syncPointer(frameInfo);
    } else {
        if (frameInfo.LastMouseUpdateTime.QuadPart != 0) {
            const bool newVis = frameInfo.PointerPosition.Visible != FALSE;
            const int32_t newX = frameInfo.PointerPosition.Position.x;
            const int32_t newY = frameInfo.PointerPosition.Position.y;
            if (newVis != cursorVisible_ || newX != cursorX_ || newY != cursorY_) {
                cursorVisible_ = newVis;
                cursorX_ = newX;
                cursorY_ = newY;
                cursorChanged = true;
            }
        }
        if (frameInfo.PointerShapeBufferSize > 0) {
            if (updatePointerShape(frameInfo)) {
                cursorChanged = true;
            }
        }
    }

    // CRITICAL DXGI behavior: the very first AcquireNextFrame after DuplicateOutput1
    // returns a valid desktop image even when LastPresentTime == 0 on a static screen.
    const bool desktopChanged =
        !hasDesktopFrame_ ||
        frameInfo.LastPresentTime.QuadPart != 0 ||
        frameInfo.AccumulatedFrames > 0;

    bool copyOk = true;
    bool copiedDirectToShared = false;
    if (desktopChanged) {
        ComPtr<ID3D11Texture2D> acquiredTex;
        if (FAILED(resource.As(&acquiredTex)) || !acquiredTex) {
            copyOk = false;
        } else {
            D3D11_TEXTURE2D_DESC srcDesc{};
            acquiredTex->GetDesc(&srcDesc);
            if (desktopCopyDesc_.Format != DXGI_FORMAT_UNKNOWN &&
                desktopCopyDesc_.Format != srcDesc.Format) {
                refreshDisplayMetadata();
            }
            if (!ensureDesktopCopy(srcDesc)) {
                copyOk = false;
            } else if (hasSeparateEncodeDevice() &&
                       transferMode_ == CrossTransferMode::SharedNtHandle &&
                       sharedCaptureTex_ && captureKeyedMutex_) {
                // Eliminate intermediate desktopCopy_ on separate-device SharedNtHandle:
                // copy directly acquiredTex -> sharedCaptureTex_ under captureKeyedMutex_.
                constexpr DWORD kSyncTimeoutMs = 250;
                const HRESULT acqCapHr = captureKeyedMutex_->AcquireSync(0, kSyncTimeoutMs);
                if (acqCapHr == S_OK) {
                    context_->CopyResource(sharedCaptureTex_.Get(), acquiredTex.Get());
                    if (captureKeyedMutex_->ReleaseSync(1) == S_OK) {
                        copiedDirectToShared = true;
                    }
                } else if (acqCapHr == static_cast<HRESULT>(WAIT_ABANDONED)) {
                    (void)captureKeyedMutex_->ReleaseSync(0);
                }

                if (!copiedDirectToShared) {
                    if (isDeviceLost()) {
                        copyOk = false;
                    } else {
                        // Fall back cleanly to staging copy before releasing DXGI frame.
                        captureKeyedMutex_.Reset();
                        encodeKeyedMutex_.Reset();
                        sharedEncodeTex_.Reset();
                        sharedCaptureTex_.Reset();
                        forceStagingFallback_ = true;
                        transferMode_ = CrossTransferMode::None;
                        if (ensureCaptureDesktopTexture(desktopCopyDesc_) &&
                            createStagingTransferTexture(desktopCopyDesc_)) {
                            context_->CopyResource(desktopCopy_.Get(), acquiredTex.Get());
                        } else {
                            copyOk = false;
                        }
                    }
                }
            } else if (desktopCopy_) {
                context_->CopyResource(desktopCopy_.Get(), acquiredTex.Get());
            } else {
                copyOk = false;
            }
        }
    }

    // Release DXGI duplication frame immediately so DWM never stalls.
    duplication_->ReleaseFrame();

    if (desktopChanged && copyOk) {
        if (hasSeparateEncodeDevice() && !transferDesktopToEncodeDevice(copiedDirectToShared)) {
            copyOk = false;
        } else {
            hasDesktopFrame_ = true;
            desktopCopyFromGdi_ = false;
            firstFrameWaitStartUs_ = 0;
        }
    }

    if (!copyOk) {
        if (isEncodeDeviceLost()) {
            return AcquireResult::Error;
        }
        if (hasSeparateEncodeDevice() && isCaptureDeviceLost()) {
            duplication_.Reset();
            return tryRecoverDuplication();
        }
        if (++consecutiveErrors_ > 20) {
            return AcquireResult::Error;
        }
        return AcquireResult::Timeout;
    }

    consecutiveErrors_ = 0;

    ID3D11Texture2D *outTex = outputDesktopTexture();
    if (!hasDesktopFrame_ || !outTex) {
        return AcquireResult::Timeout;
    }

    if (!desktopChanged && (localCursor_ || !cursorChanged)) {
        // Pure pointer movement in localCursor mode: no frame needed.
        return AcquireResult::Timeout;
    }

    uint64_t displayUs = 0;
    if (frameInfo.LastPresentTime.QuadPart > 0) {
        const uint64_t t = qpcToUS(frameInfo.LastPresentTime.QuadPart);
        displayUs = (t <= captureUs) ? t : 0;
    }

    lastCaptureUs_ = captureUs;
    lastDisplayUs_ = displayUs;

    out.texture = outTex;
    out.format = desktopCopyDesc_.Format;
    out.width = desktopCopyDesc_.Width;
    out.height = desktopCopyDesc_.Height;
    out.displayUs = displayUs;
    out.captureUs = captureUs;
    out.desktopUpdated = desktopChanged;
    out.cursorUpdated = cursorChanged;
    out.isHdr = desktopCopyFromGdi_ ? false : info_.isHdr;
    out.colorSpace = desktopCopyFromGdi_ ? DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709 : info_.colorSpace;
    out.sdrWhiteNits = info_.sdrWhiteNits;
    out.maxLuminance = info_.maxLuminance;
    out.rotation = desktopCopyFromGdi_ ? DXGI_MODE_ROTATION_IDENTITY : info_.rotation;
    if (!localCursor_ && cursorVisible_ && cursorSrv_) {
        out.cursor.visible = true;
        out.cursor.x = cursorX_;
        out.cursor.y = cursorY_;
        out.cursor.width = cursorW_;
        out.cursor.height = cursorH_;
        out.cursor.mode = cursorMode_;
        out.cursor.srv = cursorSrv_;
    }
    return AcquireResult::Frame;
}

bool CaptureWin::latestFrame(CapturedFrame &out) const {
    if (desktopState_.load(std::memory_order_acquire) == static_cast<int32_t>(WinDesktopState::Locked)) {
        return false;
    }
    ID3D11Texture2D *outTex = outputDesktopTexture();
    if (!hasDesktopFrame_ || !outTex) return false;
    out = {};
    out.texture = outTex;
    out.format = desktopCopyDesc_.Format;
    out.width = desktopCopyDesc_.Width;
    out.height = desktopCopyDesc_.Height;
    out.displayUs = lastDisplayUs_;
    out.captureUs = lastCaptureUs_;
    out.desktopUpdated = false;
    out.cursorUpdated = false;
    out.isHdr = desktopCopyFromGdi_ ? false : info_.isHdr;
    out.colorSpace = desktopCopyFromGdi_ ? DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709 : info_.colorSpace;
    out.sdrWhiteNits = info_.sdrWhiteNits;
    out.maxLuminance = info_.maxLuminance;
    out.rotation = desktopCopyFromGdi_ ? DXGI_MODE_ROTATION_IDENTITY : info_.rotation;
    if (!localCursor_ && cursorVisible_ && cursorSrv_) {
        out.cursor.visible = true;
        out.cursor.x = cursorX_;
        out.cursor.y = cursorY_;
        out.cursor.width = cursorW_;
        out.cursor.height = cursorH_;
        out.cursor.mode = cursorMode_;
        out.cursor.srv = cursorSrv_;
    }
    return true;
}

} // namespace ur::win
