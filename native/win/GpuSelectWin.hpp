#pragma once
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <dxgi1_6.h>

#include <cstddef>
#include <cstdint>

namespace ur::win {

constexpr uint32_t kVendorNvidia = 0x10DEu;
constexpr uint32_t kVendorAmd    = 0x1002u;
constexpr uint32_t kVendorAmdAlt = 0x1022u;
constexpr uint32_t kVendorIntel  = 0x8086u;
constexpr uint32_t kVendorMsft   = 0x1414u;

inline bool isNvidiaVendor(uint32_t vendorId) noexcept {
    return vendorId == kVendorNvidia;
}

inline bool isAmdVendor(uint32_t vendorId) noexcept {
    return vendorId == kVendorAmd || vendorId == kVendorAmdAlt;
}

inline bool isIntelVendor(uint32_t vendorId) noexcept {
    return vendorId == kVendorIntel;
}

inline bool isKnownHardwareGpuVendor(uint32_t vendorId) noexcept {
    return isNvidiaVendor(vendorId) || isAmdVendor(vendorId) || isIntelVendor(vendorId);
}

enum class GpuVendorPref : uint8_t {
    Auto = 0,
    Nvidia = 1,
    Amd = 2,
    Intel = 3,
};

enum class EncoderPref : uint8_t {
    Auto = 0,
    Nvenc = 1,
    Amf = 2,
    Mf = 3,
};

namespace detail {

inline char toLowerAscii(char c) noexcept {
    return (c >= 'A' && c <= 'Z') ? static_cast<char>(c + ('a' - 'A')) : c;
}

inline bool isSpaceAscii(char c) noexcept {
    return c == ' ' || c == '\t' || c == '\r' || c == '\n';
}

inline bool asciiEqualsIgnoreCase(const char *a, const char *b) noexcept {
    if (!a || !b) return false;
    while (*a != '\0' && *b != '\0') {
        if (toLowerAscii(*a) != toLowerAscii(*b)) return false;
        ++a;
        ++b;
    }
    return *a == '\0' && *b == '\0';
}

inline const char *readEnvTrimmed(const char *name, char *buf, size_t cap) noexcept {
    if (!name || !buf || cap < 2u) return nullptr;
    const DWORD len = GetEnvironmentVariableA(name, buf, static_cast<DWORD>(cap));
    if (len == 0u || static_cast<size_t>(len) >= cap) return nullptr;

    size_t start = 0u;
    size_t end = static_cast<size_t>(len);
    while (start < end && isSpaceAscii(buf[start])) ++start;
    while (end > start && isSpaceAscii(buf[end - 1u])) --end;
    buf[end] = '\0';
    return (end > start) ? (buf + start) : nullptr;
}

} // namespace detail

// Optional override: UR_WIN_GPU_VENDOR=nvidia|amd|intel (unset/auto = default ranking).
inline GpuVendorPref preferredGpuVendorFromEnv() noexcept {
    char buf[64]{};
    const char *val = detail::readEnvTrimmed("UR_WIN_GPU_VENDOR", buf, sizeof(buf));
    if (!val) return GpuVendorPref::Auto;
    if (detail::asciiEqualsIgnoreCase(val, "nvidia") ||
        detail::asciiEqualsIgnoreCase(val, "nv")) {
        return GpuVendorPref::Nvidia;
    }
    if (detail::asciiEqualsIgnoreCase(val, "amd") ||
        detail::asciiEqualsIgnoreCase(val, "ati")) {
        return GpuVendorPref::Amd;
    }
    if (detail::asciiEqualsIgnoreCase(val, "intel")) {
        return GpuVendorPref::Intel;
    }
    return GpuVendorPref::Auto;
}

// Optional override: UR_WIN_ENCODER=nvenc|amf|mf (unset/auto = vendor dispatch).
inline EncoderPref preferredEncoderFromEnv() noexcept {
    char buf[64]{};
    const char *val = detail::readEnvTrimmed("UR_WIN_ENCODER", buf, sizeof(buf));
    if (!val) return EncoderPref::Auto;
    if (detail::asciiEqualsIgnoreCase(val, "nvenc")) {
        return EncoderPref::Nvenc;
    }
    if (detail::asciiEqualsIgnoreCase(val, "amf")) {
        return EncoderPref::Amf;
    }
    if (detail::asciiEqualsIgnoreCase(val, "mf")) {
        return EncoderPref::Mf;
    }
    return EncoderPref::Auto;
}

// Optional override: UR_WIN_ENC_ASYNC=0 disables async pipelining for A/B testing.
inline bool isEncoderAsyncDisabledByEnv() noexcept {
    char buf[32]{};
    const char *val = detail::readEnvTrimmed("UR_WIN_ENC_ASYNC", buf, sizeof(buf));
    if (!val) return false;
    return detail::asciiEqualsIgnoreCase(val, "0") ||
           detail::asciiEqualsIgnoreCase(val, "false") ||
           detail::asciiEqualsIgnoreCase(val, "off") ||
           detail::asciiEqualsIgnoreCase(val, "no");
}

// Optional override: UR_WIN_RC=cbr forces CBR rate control.
inline bool isCbrRequestedByEnv() noexcept {
    char buf[32]{};
    const char *val = detail::readEnvTrimmed("UR_WIN_RC", buf, sizeof(buf));
    return val != nullptr && detail::asciiEqualsIgnoreCase(val, "cbr");
}

inline bool vendorMatchesPref(uint32_t vendorId, GpuVendorPref pref) noexcept {
    switch (pref) {
        case GpuVendorPref::Nvidia: return isNvidiaVendor(vendorId);
        case GpuVendorPref::Amd:    return isAmdVendor(vendorId);
        case GpuVendorPref::Intel:  return isIntelVendor(vendorId);
        case GpuVendorPref::Auto:
        default:
            return false;
    }
}

inline bool isSoftwareOrRemoteAdapterDesc(const DXGI_ADAPTER_DESC1 &desc) noexcept {
    return (desc.Flags & (DXGI_ADAPTER_FLAG_SOFTWARE | DXGI_ADAPTER_FLAG_REMOTE)) != 0u;
}

// Unified GPU hardware ranking shared by DisplayWin (UniVdd renderAdapterLuid)
// and CaptureWin (encodeDevice_):
//   - Returns -1 for software/remote adapters, Microsoft Basic Render Driver, or
//     unknown zero-VRAM adapters.
//   - Explicit UR_WIN_GPU_VENDOR match gets top tier (4).
//   - Default (Auto): NVIDIA (3) > AMD/Intel tied (2, broken by DedicatedVideoMemory
//     so any discrete dGPU beats any iGPU) > other hardware with VRAM (1).
inline int hardwareGpuPriority(const DXGI_ADAPTER_DESC1 &desc,
                               GpuVendorPref pref = GpuVendorPref::Auto) noexcept {
    if (isSoftwareOrRemoteAdapterDesc(desc)) return -1;
    if (desc.VendorId == kVendorMsft) return -1;

    if (pref != GpuVendorPref::Auto && vendorMatchesPref(desc.VendorId, pref)) {
        return 4;
    }
    if (isNvidiaVendor(desc.VendorId)) {
        return 3;
    }
    if (isAmdVendor(desc.VendorId) || isIntelVendor(desc.VendorId)) {
        return 2;
    }
    return desc.DedicatedVideoMemory > 0u ? 1 : -1;
}

inline const char *gpuVendorPrefName(GpuVendorPref pref) noexcept {
    switch (pref) {
        case GpuVendorPref::Nvidia: return "nvidia";
        case GpuVendorPref::Amd:    return "amd";
        case GpuVendorPref::Intel:  return "intel";
        case GpuVendorPref::Auto:
        default:
            return "auto";
    }
}

inline const char *encoderPrefName(EncoderPref pref) noexcept {
    switch (pref) {
        case EncoderPref::Nvenc: return "nvenc";
        case EncoderPref::Amf:   return "amf";
        case EncoderPref::Mf:    return "mf";
        case EncoderPref::Auto:
        default:
            return "auto";
    }
}

} // namespace ur::win
