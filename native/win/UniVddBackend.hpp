#pragma once
#include "VddBackend.hpp"

#include <cstdint>
#include <mutex>
#include <string>
#include <unordered_map>

namespace ur::win {

// User-mode IOCTL backend talking to Uni Remote's clean-room UMDF 2 + IddCx 1.4
// virtual display driver (UniVdd) via GUID_DEVINTERFACE_UNIVDD.
//
// Crash-safety: Each created virtual monitor holds its own persistent file HANDLE
// to GUID_DEVINTERFACE_UNIVDD. If UniVideo.dll / Electron crashes or is terminated
// with taskkill /F, Windows immediately closes the handle and UniVddDriver's
// EvtFileCleanup departs the virtual monitor in <50 ms.
class UniVddBackend final : public IVddBackend {
public:
    UniVddBackend() = default;
    ~UniVddBackend() override;

    UniVddBackend(const UniVddBackend &) = delete;
    UniVddBackend &operator=(const UniVddBackend &) = delete;

    bool isSupported() const override;
    bool supportsHdr10() const override;
    bool createMonitor(const VddMonitorSpec &spec, VddMonitorHandle &out) override;
    bool destroyMonitor(const VddMonitorHandle &handle) override;
    bool isMonitorAlive(const VddMonitorHandle &handle) const override;

private:
    static std::wstring findDeviceInterfacePath();
    static HANDLE openDeviceHandle(const std::wstring &devicePath);

    mutable std::mutex mu_;
    std::unordered_map<uint64_t, HANDLE> handles_;
};

} // namespace ur::win
