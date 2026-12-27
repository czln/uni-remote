#pragma once
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <winioctl.h>

#include <cstdint>

// Shared user-mode <-> UMDF 2 / IddCx 1.10 IOCTL contract for Uni Remote's
// clean-room Windows Virtual Display Driver (UniVdd).

// Unique device interface GUID published by UniVddDriver.cpp via
// WdfDeviceCreateDeviceInterface and discovered by UniVddBackend / UniVddSetup.
// {7E4C9A12-3B6F-4D85-9C21-8A4F6E2D5B91}
inline constexpr GUID GUID_DEVINTERFACE_UNIVDD = {
    0x7e4c9a12u,
    0x3b6fu,
    0x4d85u,
    {0x9cu, 0x21u, 0x8au, 0x4fu, 0x6eu, 0x2du, 0x5bu, 0x91u},
};

inline constexpr wchar_t UNIVDD_HARDWARE_ID[] = L"Root\\UniRemote\\UniVdd";
inline constexpr wchar_t UNIVDD_EDID_MONITOR_NAME_W[] = L"UniRemoteVDD";
inline constexpr char UNIVDD_EDID_MONITOR_NAME_A[] = "UniRemoteVDD";

inline constexpr uint32_t UNIVDD_PROTOCOL_VERSION = 1u;
inline constexpr uint32_t UNIVDD_MAX_MONITORS = 4u;

// Optional capability bits returned in UniVddQueryInfoOut::reserved (0 on legacy 1.4 driver).
inline constexpr uint32_t kUniVddCapHdr10 = 0x1u;

// Optional monitor creation flags passed in UniVddAddMonitorIn::flags (0 = default 128B SDR EDID).
inline constexpr uint32_t kUniVddMonitorFlagHdr10 = 0x1u;
inline constexpr uint32_t kUniVddMonitorFlagMask = kUniVddMonitorFlagHdr10;

inline constexpr uint32_t UNIVDD_MIN_WIDTH = 640u;
inline constexpr uint32_t UNIVDD_MAX_WIDTH = 3840u;
inline constexpr uint32_t UNIVDD_MIN_HEIGHT = 480u;
inline constexpr uint32_t UNIVDD_MAX_HEIGHT = 2160u;

// METHOD_BUFFERED IOCTLs (FILE_DEVICE_UNKNOWN, function codes 0x800+).
inline constexpr DWORD IOCTL_UNIVDD_QUERY_INFO = static_cast<DWORD>(
    CTL_CODE(FILE_DEVICE_UNKNOWN, 0x800u, METHOD_BUFFERED, FILE_ANY_ACCESS));

inline constexpr DWORD IOCTL_UNIVDD_ADD_MONITOR = static_cast<DWORD>(
    CTL_CODE(FILE_DEVICE_UNKNOWN, 0x801u, METHOD_BUFFERED, FILE_READ_ACCESS | FILE_WRITE_ACCESS));

inline constexpr DWORD IOCTL_UNIVDD_REMOVE_MONITOR = static_cast<DWORD>(
    CTL_CODE(FILE_DEVICE_UNKNOWN, 0x802u, METHOD_BUFFERED, FILE_READ_ACCESS | FILE_WRITE_ACCESS));

// Output of IOCTL_UNIVDD_QUERY_INFO.
struct UniVddQueryInfoOut {
    uint32_t version;         // UNIVDD_PROTOCOL_VERSION (1)
    uint32_t maxMonitors;     // UNIVDD_MAX_MONITORS
    uint32_t activeMonitors;  // Number of currently arrived virtual monitors
    uint32_t reserved;        // Capability bitmask (e.g. kUniVddCapHdr10; 0 on legacy 1.4)
    LUID     adapterLuid;     // Last reported OS adapter LUID (or {0,0} if idle)
};
static_assert(sizeof(UniVddQueryInfoOut) == 24, "Unexpected UniVddQueryInfoOut layout");

// Input to IOCTL_UNIVDD_ADD_MONITOR.
struct UniVddAddMonitorIn {
    uint32_t width;           // Even, [640..3840]
    uint32_t height;          // Even, [480..2160]
    uint32_t fps;             // 60 or 120
    uint32_t flags;           // Bitmask: 0 = SDR (default), kUniVddMonitorFlagHdr10 = opt-in HDR10
    LUID     renderLuid;      // Preferred GPU LUID for IddCxAdapterSetRenderAdapter ({0,0} = OS default)
};
static_assert(sizeof(UniVddAddMonitorIn) == 24, "Unexpected UniVddAddMonitorIn layout");

// Output of IOCTL_UNIVDD_ADD_MONITOR.
struct UniVddAddMonitorOut {
    uint64_t monitorId;       // Monotonic non-zero virtual monitor ID
    LUID     adapterLuid;     // IDARG_OUT_MONITORARRIVAL::OsAdapterLuid
    uint32_t connectorIndex;  // Zero-based connector slot index on UniVdd adapter
    uint32_t osTargetId;      // IDARG_OUT_MONITORARRIVAL::OsTargetId (VidPn target ID for CCD)
};
static_assert(sizeof(UniVddAddMonitorOut) == 24, "Unexpected UniVddAddMonitorOut layout");

// Input to IOCTL_UNIVDD_REMOVE_MONITOR.
struct UniVddRemoveMonitorIn {
    uint64_t monitorId;       // Monitor ID previously returned by IOCTL_UNIVDD_ADD_MONITOR
};
static_assert(sizeof(UniVddRemoveMonitorIn) == 8, "Unexpected UniVddRemoveMonitorIn layout");

inline constexpr bool uniVddIsValidMonitorSpec(
    uint32_t width, uint32_t height, uint32_t fps) noexcept {
    if (width < UNIVDD_MIN_WIDTH || width > UNIVDD_MAX_WIDTH) return false;
    if (height < UNIVDD_MIN_HEIGHT || height > UNIVDD_MAX_HEIGHT) return false;
    if ((width & 1u) != 0u || (height & 1u) != 0u) return false;
    if (fps != 60u && fps != 120u) return false;
    return true;
}
