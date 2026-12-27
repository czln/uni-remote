#pragma once
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>

#include <cstdint>
#include <memory>
#include <string>

namespace ur::win {

inline constexpr uint64_t luidToU64(LUID luid) noexcept {
    return (static_cast<uint64_t>(static_cast<uint32_t>(luid.HighPart)) << 32) |
           static_cast<uint64_t>(luid.LowPart);
}

inline constexpr LUID u64ToLuid(uint64_t value) noexcept {
    LUID luid{};
    luid.LowPart = static_cast<DWORD>(value & 0xFFFFFFFFULL);
    luid.HighPart = static_cast<LONG>(static_cast<uint32_t>(value >> 32));
    return luid;
}

inline constexpr bool luidEqual(LUID a, LUID b) noexcept {
    return a.LowPart == b.LowPart && a.HighPart == b.HighPart;
}

inline constexpr bool luidIsZero(LUID luid) noexcept {
    return luid.LowPart == 0 && luid.HighPart == 0;
}

struct VddMonitorSpec {
    int width = 0;
    int height = 0;
    int fps = 60;            // 60 or 120
    uint64_t renderLuid = 0; // LUID of preferred GPU (e.g. RTX 3080 Ti) for IddCxAdapterSetRenderAdapter
    bool hdr10 = false;      // Opt-in HDR10 virtual monitor (false = default 128B SDR EDID)
};

struct VddMonitorHandle {
    uint64_t backendId = 0;
    LUID adapterLuid{};
    uint32_t targetId = 0;       // CCD targetId if known, else 0
    std::wstring deviceName;     // e.g. \\.\DISPLAY2 if known
    std::wstring friendlyName;   // optional matcher
};

class IVddBackend {
public:
    virtual ~IVddBackend() = default;
    virtual bool isSupported() const = 0;
    virtual bool supportsHdr10() const { return false; }
    virtual bool createMonitor(const VddMonitorSpec &spec, VddMonitorHandle &out) = 0;
    virtual bool destroyMonitor(const VddMonitorHandle &handle) = 0;
    virtual bool isMonitorAlive(const VddMonitorHandle &handle) const = 0;
};

std::unique_ptr<IVddBackend> createDefaultVddBackend();

} // namespace ur::win
