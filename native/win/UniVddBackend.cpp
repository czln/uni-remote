#include "UniVddBackend.hpp"
#include "vdd/UniVddProtocol.hpp"

#include <setupapi.h>

#include <vector>

#ifdef _MSC_VER
#pragma comment(lib, "setupapi.lib")
#endif

namespace ur::win {

namespace {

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

bool queryInfo(HANDLE h, UniVddQueryInfoOut &out) noexcept {
    if (h == INVALID_HANDLE_VALUE || h == nullptr) return false;
    out = {};
    DWORD returned = 0;
    if (!DeviceIoControl(
            h,
            IOCTL_UNIVDD_QUERY_INFO,
            nullptr,
            0,
            &out,
            sizeof(out),
            &returned,
            nullptr)) {
        return false;
    }
    return returned >= sizeof(out) && out.version == UNIVDD_PROTOCOL_VERSION;
}

void sendRemoveAndClose(uint64_t monitorId, HANDLE h) noexcept {
    if (h == INVALID_HANDLE_VALUE || h == nullptr) return;
    if (monitorId != 0u) {
        UniVddRemoveMonitorIn req{};
        req.monitorId = monitorId;
        DWORD returned = 0;
        (void)DeviceIoControl(
            h,
            IOCTL_UNIVDD_REMOVE_MONITOR,
            &req,
            sizeof(req),
            nullptr,
            0,
            &returned,
            nullptr);
    }
    // Closing the handle also triggers EvtFileCleanup in UniVddDriver (double guarantee).
    CloseHandle(h);
}

} // namespace

UniVddBackend::~UniVddBackend() {
    std::unordered_map<uint64_t, HANDLE> leaked;
    {
        std::lock_guard<std::mutex> lock(mu_);
        leaked.swap(handles_);
    }
    for (const auto &kv : leaked) {
        sendRemoveAndClose(kv.first, kv.second);
    }
}

std::wstring UniVddBackend::findDeviceInterfacePath() {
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

HANDLE UniVddBackend::openDeviceHandle(const std::wstring &devicePath) {
    if (devicePath.empty()) return INVALID_HANDLE_VALUE;
    return CreateFileW(
        devicePath.c_str(),
        GENERIC_READ | GENERIC_WRITE,
        FILE_SHARE_READ | FILE_SHARE_WRITE,
        nullptr,
        OPEN_EXISTING,
        FILE_ATTRIBUTE_NORMAL,
        nullptr);
}

bool UniVddBackend::isSupported() const {
    const std::wstring path = findDeviceInterfacePath();
    if (path.empty()) return false;

    const HANDLE h = openDeviceHandle(path);
    if (h == INVALID_HANDLE_VALUE) return false;

    UniVddQueryInfoOut info{};
    const bool ok = queryInfo(h, info) && info.maxMonitors > 0u;
    CloseHandle(h);
    return ok;
}

bool UniVddBackend::supportsHdr10() const {
    const std::wstring path = findDeviceInterfacePath();
    if (path.empty()) return false;

    const HANDLE h = openDeviceHandle(path);
    if (h == INVALID_HANDLE_VALUE) return false;

    UniVddQueryInfoOut info{};
    const bool ok = queryInfo(h, info) && info.maxMonitors > 0u &&
                    (info.reserved & kUniVddCapHdr10) != 0u;
    CloseHandle(h);
    return ok;
}

bool UniVddBackend::createMonitor(const VddMonitorSpec &spec, VddMonitorHandle &out) {
    out = {};
    if (spec.width <= 0 || spec.height <= 0 || spec.fps <= 0) return false;

    const uint32_t w = static_cast<uint32_t>(spec.width);
    const uint32_t hPx = static_cast<uint32_t>(spec.height);
    const uint32_t fps = static_cast<uint32_t>(spec.fps);
    if (!uniVddIsValidMonitorSpec(w, hPx, fps)) return false;

    const std::wstring path = findDeviceInterfacePath();
    if (path.empty()) return false;

    const HANDLE h = openDeviceHandle(path);
    if (h == INVALID_HANDLE_VALUE) return false;

    UniVddAddMonitorIn req{};
    req.width = w;
    req.height = hPx;
    req.fps = fps;
    req.flags = spec.hdr10 ? kUniVddMonitorFlagHdr10 : 0u;
    req.renderLuid = u64ToLuid(spec.renderLuid);

    UniVddAddMonitorOut resp{};
    DWORD returned = 0;
    const BOOL ok = DeviceIoControl(
        h,
        IOCTL_UNIVDD_ADD_MONITOR,
        &req,
        sizeof(req),
        &resp,
        sizeof(resp),
        &returned,
        nullptr);
    if (!ok || returned < sizeof(resp) || resp.monitorId == 0u) {
        CloseHandle(h);
        return false;
    }

    {
        std::lock_guard<std::mutex> lock(mu_);
        auto it = handles_.find(resp.monitorId);
        if (it != handles_.end() && it->second != INVALID_HANDLE_VALUE) {
            CloseHandle(it->second);
        }
        handles_[resp.monitorId] = h;
    }

    out.backendId = resp.monitorId;
    out.adapterLuid = resp.adapterLuid;
    // Pass exact VidPn OsTargetId returned by IddCxMonitorArrival; if 0, DisplayWin
    // cleanly falls back to friendly-name / CCD target diff matching.
    out.targetId = resp.osTargetId;
    out.friendlyName = UNIVDD_EDID_MONITOR_NAME_W;
    return true;
}

bool UniVddBackend::destroyMonitor(const VddMonitorHandle &handle) {
    if (handle.backendId == 0u) return false;

    HANDLE h = INVALID_HANDLE_VALUE;
    {
        std::lock_guard<std::mutex> lock(mu_);
        const auto it = handles_.find(handle.backendId);
        if (it == handles_.end()) return false;
        h = it->second;
        handles_.erase(it);
    }

    sendRemoveAndClose(handle.backendId, h);
    return true;
}

bool UniVddBackend::isMonitorAlive(const VddMonitorHandle &handle) const {
    if (handle.backendId == 0u) return false;

    std::lock_guard<std::mutex> lock(mu_);
    const auto it = handles_.find(handle.backendId);
    if (it == handles_.end() || it->second == INVALID_HANDLE_VALUE) {
        return false;
    }

    UniVddQueryInfoOut info{};
    return queryInfo(it->second, info) && info.activeMonitors > 0u;
}

std::unique_ptr<IVddBackend> createDefaultVddBackend() {
    return std::make_unique<UniVddBackend>();
}

} // namespace ur::win
