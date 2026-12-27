// UniVddDriver.cpp
// Clean-room Windows UMDF 2 + IddCx 1.10 Indirect Virtual Display Driver for Uni Remote.
//
// Key design properties:
//   - Zero virtual monitors at driver startup / when idle.
//   - Every created IDDCX_MONITOR is strictly bound to the caller's WDFFILEOBJECT:
//     EvtFileCleanup / EvtFileClose automatically departs any monitors owned by that
//     handle (<50 ms crash cleanup on taskkill /F, zero ping thread, zero S3 hang).
//   - Supports explicit GPU render binding via IddCxAdapterSetRenderAdapter before
//     monitor arrival (with bounded re-assertion in EvtMonitorAssignSwapChain).
//   - Dynamically generates spec-valid EDID 1.4 blocks with natural integer DPI physical
//     dimensions (100% for 1080p, 200% for >= 2560) and exact target modes:
//       * Default SDR (flags == 0): exact 128-byte EDID (productCode 0x5501+slot, 8-bit)
//         so Windows never exposes HDR or Auto Color Management in SDR sessions.
//       * Opt-in HDR10 (flags & kUniVddMonitorFlagHdr10): 256-byte EDID (productCode
//         0x5511+slot, 10-bit DP, BT.2020 chromaticity + 128-byte CTA-861 extension with
//         BT.2020 Colorimetry & HDR Static Metadata EOTF SDR+PQ 1000/0.0001 nits) plus
//         IDDCX 1.10 FP16/10-bit target & monitor modes.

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

#ifndef UMDF_VERSION_MAJOR
#define UMDF_VERSION_MAJOR 2
#endif
#ifndef UMDF_VERSION_MINOR
#define UMDF_VERSION_MINOR 33
#endif
#ifndef IDDCX_VERSION_MAJOR
#define IDDCX_VERSION_MAJOR 1
#endif
#ifndef IDDCX_VERSION_MINOR
#define IDDCX_VERSION_MINOR 10
#endif

#define WIN32_NO_STATUS
#include <windows.h>
#undef WIN32_NO_STATUS
#include <ntstatus.h>
#include <winioctl.h>

#include <wdf.h>
#include <iddcx.h>

#include <d3d11_2.h>
#include <dxgi1_5.h>
#include <wrl/client.h>

#include "UniVddProtocol.hpp"

#include <algorithm>
#include <array>
#include <atomic>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <memory>
#include <new>

using Microsoft::WRL::ComPtr;

namespace {

// Lightweight, zero-overhead, noexcept Win32 SRWLOCK wrapper for driver internals.
class SrwLock final {
public:
    constexpr SrwLock() noexcept = default;
    SrwLock(const SrwLock &) = delete;
    SrwLock &operator=(const SrwLock &) = delete;

    void lock() noexcept { AcquireSRWLockExclusive(&lock_); }
    void unlock() noexcept { ReleaseSRWLockExclusive(&lock_); }

private:
    SRWLOCK lock_ = SRWLOCK_INIT;
};

class SrwGuard final {
public:
    explicit SrwGuard(SrwLock &lock) noexcept : lock_(lock) { lock_.lock(); }
    ~SrwGuard() noexcept { lock_.unlock(); }
    SrwGuard(const SrwGuard &) = delete;
    SrwGuard &operator=(const SrwGuard &) = delete;

private:
    SrwLock &lock_;
};

// Unique base GUID for virtual monitor container IDs.
// {5A91E403-8C2D-4F17-B639-2D7E8A41C300}
constexpr GUID kContainerIdBase = {
    0x5a91e403u,
    0x8c2du,
    0x4f17u,
    {0xb6u, 0x39u, 0x2du, 0x7eu, 0x8au, 0x41u, 0xc3u, 0x00u},
};

constexpr bool luidEqual(LUID a, LUID b) noexcept {
    return a.LowPart == b.LowPart && a.HighPart == b.HighPart;
}

constexpr bool luidIsZero(LUID a) noexcept {
    return a.LowPart == 0 && a.HighPart == 0;
}

bool isIddCx110Available() noexcept {
#if IDDCX_VERSION_MINOR >= 10
    return IDD_IS_FIELD_AVAILABLE(IDD_CX_CLIENT_CONFIG, EvtIddCxAdapterQueryTargetInfo) &&
           IDD_IS_FIELD_AVAILABLE(IDD_CX_CLIENT_CONFIG, EvtIddCxParseMonitorDescription2) &&
           IDD_IS_FIELD_AVAILABLE(IDD_CX_CLIENT_CONFIG, EvtIddCxMonitorQueryTargetModes2) &&
           IDD_IS_FIELD_AVAILABLE(IDD_CX_CLIENT_CONFIG, EvtIddCxAdapterCommitModes2) &&
           IDD_IS_FIELD_AVAILABLE(IDD_CX_CLIENT_CONFIG, EvtIddCxMonitorSetDefaultHdrMetaData) &&
           IDD_IS_FUNCTION_AVAILABLE(IddCxSwapChainReleaseAndAcquireBuffer2);
#else
    return false;
#endif
}

#if IDDCX_VERSION_MINOR >= 10
IDDCX_HDR10_METADATA makeDefaultHdr10Metadata() noexcept {
    IDDCX_HDR10_METADATA meta{};
    // ITU-R BT.2020 primaries & D65 white point normalized to 50,000 (1 == 0.00002).
    meta.RedPrimary[0] = 35400u;   // 0.708
    meta.RedPrimary[1] = 14600u;   // 0.292
    meta.GreenPrimary[0] = 8500u;  // 0.170
    meta.GreenPrimary[1] = 39850u; // 0.797
    meta.BluePrimary[0] = 6550u;   // 0.131
    meta.BluePrimary[1] = 2300u;   // 0.046
    meta.WhitePoint[0] = 15635u;   // 0.3127
    meta.WhitePoint[1] = 16450u;   // 0.3290
    meta.MaxMasteringLuminance = 1000u;    // 1000 nits
    meta.MinMasteringLuminance = 1u;       // 0.0001 nits (1 == 0.0001)
    meta.MaxContentLightLevel = 1000u;     // 1000 nits
    meta.MaxFrameAverageLightLevel = 400u; // 400 nits
    return meta;
}
#endif

// ============================================================================
// Dynamic Spec-Valid 128-Byte EDID 1.4 Generator + Mode Tag Parser
// ============================================================================

struct ModeSpec {
    uint32_t width = 1920;
    uint32_t height = 1080;
    uint32_t fps = 60;
};

// Computes physical dimensions in cm so Windows naturally recommends:
//   - 100% DPI for < 2560 (e.g. 1920x1080 -> 53x30 cm / ~24", ~92 PPI)
//   - 200% DPI for >= 2560 (e.g. 2560x1600..3840x2160 -> ~200 PPI HiDPI)
void computePhysicalSizeCm(
    uint32_t width, uint32_t height, uint8_t &outWidthCm, uint8_t &outHeightCm) noexcept {
    const double targetPpi = (width >= 2560u) ? 200.0 : 92.0;
    const double wCm = (static_cast<double>(width) * 2.54) / targetPpi;
    const double hCm = (static_cast<double>(height) * 2.54) / targetPpi;
    const int wRounded = std::clamp(static_cast<int>(std::lround(wCm)), 16, 120);
    const int hRounded = std::clamp(static_cast<int>(std::lround(hCm)), 10, 80);
    outWidthCm = static_cast<uint8_t>(wRounded);
    outHeightCm = static_cast<uint8_t>(hRounded);
}

void writeAsciiDescriptor(uint8_t *desc, uint8_t tag, const char *text) noexcept {
    desc[0] = 0x00;
    desc[1] = 0x00;
    desc[2] = 0x00;
    desc[3] = tag;
    desc[4] = 0x00;

    const size_t len = std::strlen(text);
    for (size_t i = 0; i < 13; ++i) {
        if (i < len) {
            desc[5 + i] = static_cast<uint8_t>(text[i]);
        } else if (i == len) {
            desc[5 + i] = 0x0Au; // EDID text terminator '\n'
        } else {
            desc[5 + i] = 0x20u; // EDID space padding
        }
    }
}

constexpr uint32_t kCvtRbV2HBlank = 80u;
constexpr uint32_t kMinCvtRbV2VBlank = 40u;

// Computes spec-valid CVT-RB v2 vertical blanking lines (>= 460 us VBlank, even, >= 40).
uint32_t computeCvtRbV2VBlank(uint32_t height, uint32_t fps) noexcept {
    constexpr double kMinVBlankSec = 0.00046;
    const double duty = kMinVBlankSec * static_cast<double>(fps);
    if (duty <= 0.0 || duty >= 0.5) {
        return kMinCvtRbV2VBlank;
    }
    const double raw = (static_cast<double>(height) * duty) / (1.0 - duty);
    uint32_t lines = static_cast<uint32_t>(std::ceil(raw));
    if ((lines & 1u) != 0u) {
        ++lines;
    }
    return std::max(kMinCvtRbV2VBlank, lines);
}

std::array<uint8_t, 128> buildEdid14(
    uint32_t width, uint32_t height, uint32_t fps, uint32_t connectorIndex) noexcept {
    std::array<uint8_t, 128> edid{};

    // Bytes 0..7: VESA EDID fixed header.
    constexpr uint8_t kHeader[8] = {0x00, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0x00};
    std::memcpy(edid.data(), kHeader, sizeof(kHeader));

    // Bytes 8..9: Manufacturer ID "UNR" (U=21, N=14, R=18) big-endian.
    constexpr uint16_t kMfgId =
        static_cast<uint16_t>((21u << 10) | (14u << 5) | 18u);
    edid[8] = static_cast<uint8_t>((kMfgId >> 8) & 0xFFu);
    edid[9] = static_cast<uint8_t>(kMfgId & 0xFFu);

    // Bytes 10..11: Product code (little-endian), unique per connector slot.
    const uint16_t productCode = static_cast<uint16_t>(0x5501u + (connectorIndex & 0xFFu));
    edid[10] = static_cast<uint8_t>(productCode & 0xFFu);
    edid[11] = static_cast<uint8_t>((productCode >> 8) & 0xFFu);

    // Bytes 12..15: Serial number (little-endian).
    const uint32_t serial = 0x55520001u + connectorIndex;
    edid[12] = static_cast<uint8_t>(serial & 0xFFu);
    edid[13] = static_cast<uint8_t>((serial >> 8) & 0xFFu);
    edid[14] = static_cast<uint8_t>((serial >> 16) & 0xFFu);
    edid[15] = static_cast<uint8_t>((serial >> 24) & 0xFFu);

    // Bytes 16..17: Manufacture week (1) & year (2026 -> 36).
    edid[16] = 1u;
    edid[17] = 36u;

    // Bytes 18..19: EDID 1.4.
    edid[18] = 1u;
    edid[19] = 4u;

    // Byte 20: Digital input (bit 7), 8 bits/color (bits 6..4 = 010), DisplayPort (bits 3..0 = 0101).
    edid[20] = 0xA5u;

    // Bytes 21..22: Horizontal & vertical screen size in cm.
    uint8_t widthCm = 53;
    uint8_t heightCm = 30;
    computePhysicalSizeCm(width, height, widthCm, heightCm);
    edid[21] = widthCm;
    edid[22] = heightCm;

    // Byte 23: Gamma 2.2 -> (2.2 * 100) - 100 = 120.
    edid[23] = 120u;

    // Byte 24: Feature support -> RGB 4:4:4, sRGB chromaticity (bit 2), preferred timing in DTD 1 (bit 1).
    edid[24] = 0x06u;

    // Bytes 25..34: Standard sRGB chromaticity coordinates.
    constexpr uint8_t kSrgbChroma[10] = {
        0xEE, 0x91, 0xA3, 0x54, 0x4C, 0x99, 0x26, 0x0F, 0x50, 0x54,
    };
    std::memcpy(&edid[25], kSrgbChroma, sizeof(kSrgbChroma));

    // Bytes 35..37: Established timings = none.
    edid[35] = 0x00u;
    edid[36] = 0x00u;
    edid[37] = 0x00u;

    // Bytes 38..53: Standard timings = unused (0x01, 0x01).
    for (size_t i = 38; i < 54; ++i) {
        edid[i] = 0x01u;
    }

    // Bytes 54..71: Descriptor 1 — Detailed Timing Descriptor (DTD) with CVT-RB v2 blanking.
    // Clamp DTD refresh rate to 60 Hz if 120 Hz exceeds the 16-bit 655.35 MHz EDID 1.4 DTD field;
    // EvtParseMonitorDescription + EvtMonitorQueryTargetModes always supply exact (width, height, fps).
    constexpr uint32_t kHFrontPorch = 16u;
    constexpr uint32_t kHSyncWidth = 32u;
    constexpr uint32_t kVFrontPorch = 3u;
    constexpr uint32_t kVSyncWidth = 6u;

    uint32_t vBlank = computeCvtRbV2VBlank(height, fps);
    const uint32_t hTotal = width + kCvtRbV2HBlank;
    uint32_t vTotal = height + vBlank;
    uint64_t pclk10k = (static_cast<uint64_t>(hTotal) * static_cast<uint64_t>(vTotal) * fps) / 10000ULL;
    if (pclk10k == 0ULL || pclk10k > 65535ULL) {
        vBlank = computeCvtRbV2VBlank(height, 60u);
        vTotal = height + vBlank;
        pclk10k = (static_cast<uint64_t>(hTotal) * static_cast<uint64_t>(vTotal) * 60ULL) / 10000ULL;
        if (pclk10k > 65535ULL) pclk10k = 65535ULL;
        if (pclk10k == 0ULL) pclk10k = 14850ULL;
    }

    const uint32_t hSizeMm = static_cast<uint32_t>(widthCm) * 10u;
    const uint32_t vSizeMm = static_cast<uint32_t>(heightCm) * 10u;

    uint8_t *dtd = &edid[54];
    dtd[0] = static_cast<uint8_t>(pclk10k & 0xFFu);
    dtd[1] = static_cast<uint8_t>((pclk10k >> 8) & 0xFFu);
    dtd[2] = static_cast<uint8_t>(width & 0xFFu);
    dtd[3] = static_cast<uint8_t>(kCvtRbV2HBlank & 0xFFu);
    dtd[4] = static_cast<uint8_t>((((width >> 8) & 0x0Fu) << 4) | ((kCvtRbV2HBlank >> 8) & 0x0Fu));
    dtd[5] = static_cast<uint8_t>(height & 0xFFu);
    dtd[6] = static_cast<uint8_t>(vBlank & 0xFFu);
    dtd[7] = static_cast<uint8_t>((((height >> 8) & 0x0Fu) << 4) | ((vBlank >> 8) & 0x0Fu));
    dtd[8] = static_cast<uint8_t>(kHFrontPorch & 0xFFu);
    dtd[9] = static_cast<uint8_t>(kHSyncWidth & 0xFFu);
    dtd[10] = static_cast<uint8_t>(((kVFrontPorch & 0x0Fu) << 4) | (kVSyncWidth & 0x0Fu));
    dtd[11] = static_cast<uint8_t>(
        (((kHFrontPorch >> 8) & 0x03u) << 6) |
        (((kHSyncWidth >> 8) & 0x03u) << 4) |
        (((kVFrontPorch >> 4) & 0x03u) << 2) |
        ((kVSyncWidth >> 4) & 0x03u));
    dtd[12] = static_cast<uint8_t>(hSizeMm & 0xFFu);
    dtd[13] = static_cast<uint8_t>(vSizeMm & 0xFFu);
    dtd[14] = static_cast<uint8_t>((((hSizeMm >> 8) & 0x0Fu) << 4) | ((vSizeMm >> 8) & 0x0Fu));
    dtd[15] = 0x00u; // Horizontal border
    dtd[16] = 0x00u; // Vertical border
    dtd[17] = 0x1Eu; // Non-interlaced, digital separate sync, +H/+V polarity

    // Bytes 72..89: Descriptor 2 — Display Range Limits (0xFD).
    uint8_t *range = &edid[72];
    range[0] = 0x00u;
    range[1] = 0x00u;
    range[2] = 0x00u;
    range[3] = 0xFDu;
    range[4] = 0x08u; // EDID 1.4: bits 3..2 = 10 (+255 kHz max H-rate offset for 4K@120Hz = 275 kHz)
    range[5] = 48u;   // Min V-rate (Hz)
    range[6] = 144u;  // Max V-rate (Hz)
    range[7] = 30u;   // Min H-rate (kHz)
    range[8] = 100u;  // Max H-rate = 100 + 255 = 355 kHz (covers 3840x2160@120Hz cleanly)
    range[9] = 120u;  // Max pixel clock in 10 MHz steps = 1200 MHz (covers 4K@120Hz)
    range[10] = 0x00u; // Default GTF / no secondary timing curve
    range[11] = 0x0Au;
    for (size_t i = 12; i < 18; ++i) {
        range[i] = 0x20u;
    }

    // Bytes 90..107: Descriptor 3 — Display Product Name (0xFC).
    writeAsciiDescriptor(&edid[90], 0xFCu, UNIVDD_EDID_MONITOR_NAME_A);

    // Bytes 108..125: Descriptor 4 — Unspecified Text (0xFE) encoding exact mode "<W>x<H>@<FPS>".
    // Max length for "3840x2160@120" is exactly 13 bytes (fits EDID 13-byte text field exactly).
    char modeTag[24]{};
    std::snprintf(modeTag, sizeof(modeTag), "%ux%u@%u", width, height, fps);
    writeAsciiDescriptor(&edid[108], 0xFEu, modeTag);

    // Byte 126: Extension block count = 0.
    edid[126] = 0x00u;

    // Byte 127: Checksum such that sum(edid[0..127]) mod 256 == 0.
    uint32_t sum = 0;
    for (size_t i = 0; i < 127; ++i) {
        sum += edid[i];
    }
    edid[127] = static_cast<uint8_t>((256u - (sum & 0xFFu)) & 0xFFu);

    return edid;
}

uint8_t computeEdidBlockChecksum(const uint8_t *block) noexcept {
    uint32_t sum = 0;
    for (size_t i = 0; i < 127; ++i) {
        sum += block[i];
    }
    return static_cast<uint8_t>((256u - (sum & 0xFFu)) & 0xFFu);
}

// Builds a spec-valid 256-byte HDR10 EDID (128B EDID 1.4 Block 0 + 128B CTA-861 Rev 3 Block 1).
// Uses distinct productCode (0x5511 + slot) & serial so Windows MonitorDataStore isolates
// HDR/WCG/SDRWhiteLevel settings completely from default SDR (0x5501 + slot).
std::array<uint8_t, 256> buildEdid14Hdr10(
    uint32_t width, uint32_t height, uint32_t fps, uint32_t connectorIndex) noexcept {
    std::array<uint8_t, 256> edid{};
    const std::array<uint8_t, 128> base = buildEdid14(width, height, fps, connectorIndex);
    std::memcpy(edid.data(), base.data(), base.size());

    // Block 0 HDR10 overrides:
    // Bytes 10..11: Product code 0x5511 + slot (little-endian), distinct from SDR 0x5501 + slot.
    const uint16_t productCode = static_cast<uint16_t>(0x5511u + (connectorIndex & 0x0Fu));
    edid[10] = static_cast<uint8_t>(productCode & 0xFFu);
    edid[11] = static_cast<uint8_t>((productCode >> 8) & 0xFFu);

    // Bytes 12..15: Distinct serial number for HDR10 identity isolation.
    const uint32_t serial = 0x55521001u + connectorIndex;
    edid[12] = static_cast<uint8_t>(serial & 0xFFu);
    edid[13] = static_cast<uint8_t>((serial >> 8) & 0xFFu);
    edid[14] = static_cast<uint8_t>((serial >> 16) & 0xFFu);
    edid[15] = static_cast<uint8_t>((serial >> 24) & 0xFFu);

    // Byte 20: Digital input (bit 7), 10 bits/color (bits 6..4 = 011), DisplayPort (bits 3..0 = 0101).
    edid[20] = 0xB5u;

    // Byte 24: Feature support -> RGB 4:4:4, non-sRGB wide gamut (bit 2 = 0), preferred timing in DTD 1 (bit 1 = 1).
    edid[24] = 0x02u;

    // Bytes 25..34: ITU-R BT.2020 chromaticity coordinates + D65 white point:
    //   R=(0.708, 0.292), G=(0.170, 0.797), B=(0.131, 0.046), W=(0.3127, 0.3290).
    constexpr uint8_t kBt2020Chroma[10] = {
        0x78u, 0xB1u, 0xB5u, 0x4Au, 0x2Bu, 0xCCu, 0x21u, 0x0Bu, 0x50u, 0x54u,
    };
    std::memcpy(&edid[25], kBt2020Chroma, sizeof(kBt2020Chroma));

    // Byte 126: 1 extension block (CTA-861).
    edid[126] = 0x01u;
    edid[127] = computeEdidBlockChecksum(&edid[0]);

    // Block 1 (bytes 128..255): CTA-861 Revision 3 Extension.
    uint8_t *cta = &edid[128];
    cta[0] = 0x02u; // CTA-861 Extension Tag
    cta[1] = 0x03u; // Revision 3

    size_t pos = 4u;

    // 1. Minimal Video Data Block (Tag 2, len 2): VIC 16 (1080p60) & VIC 97 (2160p60).
    cta[pos++] = 0x42u;
    cta[pos++] = 0x10u; // VIC 16
    cta[pos++] = 0x61u; // VIC 97

    // 2. Minimal Audio Data Block (Tag 1, len 3): LPCM 2ch, 32/44.1/48 kHz, 16/20/24-bit.
    cta[pos++] = 0x23u;
    cta[pos++] = 0x09u;
    cta[pos++] = 0x07u;
    cta[pos++] = 0x07u;

    // 3. Minimal HDMI Vendor-Specific Data Block (Tag 3, len 5): OUI 00-0C-03, phys addr 1.0.0.0.
    cta[pos++] = 0x65u;
    cta[pos++] = 0x03u;
    cta[pos++] = 0x0Cu;
    cta[pos++] = 0x00u;
    cta[pos++] = 0x10u;
    cta[pos++] = 0x00u;

    // 4. Extended Tag 0x05 — Colorimetry Data Block (Tag 7, len 3): BT.2020 RGB + BT.2020 YCC.
    cta[pos++] = 0xE3u;
    cta[pos++] = 0x05u;
    cta[pos++] = 0xC0u; // Bit 7 = BT2020RGB, Bit 6 = BT2020YCC
    cta[pos++] = 0x00u;

    // 5. Extended Tag 0x06 — HDR Static Metadata Data Block (Tag 7, len 6):
    //    EOTF: Traditional SDR (bit 0) + SMPTE ST 2084 PQ (bit 2) = 0x05
    //    Static Metadata Type 1 (bit 0) = 0x01
    //    Desired Max Luminance: CV=0x8A (138 -> 50 * 2^(138/32) ~= 993.5 nits, ~1000 nits)
    //    Desired Max Frame-Average Luminance: CV=0x60 (96 -> 50 * 2^(96/32) = 400 nits)
    //    Desired Min Luminance: CV=0x01 (1 -> MaxLum * (1/255)^2 / 100 ~= 0.00015 nits)
    cta[pos++] = 0xE6u;
    cta[pos++] = 0x06u;
    cta[pos++] = 0x05u;
    cta[pos++] = 0x01u;
    cta[pos++] = 0x8Au;
    cta[pos++] = 0x60u;
    cta[pos++] = 0x01u;

    cta[2] = static_cast<uint8_t>(pos); // Offset where DTDs/padding start (28)
    cta[3] = 0x00u;                     // 0 native DTDs in extension block
    cta[127] = computeEdidBlockChecksum(cta);

    return edid;
}

bool isHdr10Edid(const uint8_t *data, uint32_t dataSize) noexcept {
    if (!data || dataSize < 256u) return false;
    const uint8_t bpcCode = static_cast<uint8_t>((data[20] >> 4) & 0x07u);
    return bpcCode >= 3u && data[126] >= 1u && data[128] == 0x02u;
}

bool parseUint(const char *&p, const char *end, uint32_t &out) noexcept {
    if (p >= end || *p < '0' || *p > '9') return false;
    uint32_t val = 0;
    while (p < end && *p >= '0' && *p <= '9') {
        const uint32_t digit = static_cast<uint32_t>(*p - '0');
        if (val > 100000u) return false;
        val = val * 10u + digit;
        ++p;
    }
    out = val;
    return true;
}

bool parseModeFromEdid(const uint8_t *data, uint32_t dataSize, ModeSpec &out) noexcept {
    if (!data || dataSize < 128u) return false;

    // Preferred: parse exact "<W>x<H>@<FPS>" tag from Descriptor 4 (or any 0xFE descriptor).
    for (size_t offset = 54; offset <= 108; offset += 18) {
        if (data[offset] == 0x00u && data[offset + 1] == 0x00u &&
            data[offset + 2] == 0x00u && data[offset + 3] == 0xFEu &&
            data[offset + 4] == 0x00u) {
            const char *p = reinterpret_cast<const char *>(data + offset + 5);
            const char *end = p + 13;
            uint32_t w = 0, h = 0, fps = 0;
            if (parseUint(p, end, w) && p < end && *p == 'x') {
                ++p;
                if (parseUint(p, end, h) && p < end && *p == '@') {
                    ++p;
                    if (parseUint(p, end, fps) && uniVddIsValidMonitorSpec(w, h, fps)) {
                        out = {w, h, fps};
                        return true;
                    }
                }
            }
        }
    }

    // Fallback: decode active width & height from Descriptor 1 DTD @ 60 Hz.
    const uint8_t *dtd = data + 54;
    if (dtd[0] != 0u || dtd[1] != 0u) {
        const uint32_t w = static_cast<uint32_t>(dtd[2]) |
                           (static_cast<uint32_t>((dtd[4] >> 4) & 0x0Fu) << 8);
        const uint32_t h = static_cast<uint32_t>(dtd[5]) |
                           (static_cast<uint32_t>((dtd[7] >> 4) & 0x0Fu) << 8);
        if (uniVddIsValidMonitorSpec(w, h, 60u)) {
            out = {w, h, 60u};
            return true;
        }
    }

    return false;
}

void fillVideoSignalInfo(
    DISPLAYCONFIG_VIDEO_SIGNAL_INFO &sig,
    uint32_t width,
    uint32_t height,
    uint32_t fps,
    bool isMonitorMode) noexcept {
    sig = {};

    // Spec-valid CVT-RB v2 blanking (>= 460 us VBlank) with exact integer vSyncFreq = {fps, 1}.
    const uint32_t vBlank = computeCvtRbV2VBlank(height, fps);
    const uint32_t totalW = width + kCvtRbV2HBlank;
    const uint32_t totalH = height + vBlank;

    sig.activeSize.cx = width;
    sig.activeSize.cy = height;
    sig.totalSize.cx = totalW;
    sig.totalSize.cy = totalH;

    sig.vSyncFreq.Numerator = fps;
    sig.vSyncFreq.Denominator = 1u;
    sig.hSyncFreq.Numerator = fps * totalH;
    sig.hSyncFreq.Denominator = 1u;
    sig.pixelRate = static_cast<UINT64>(fps) *
                    static_cast<UINT64>(totalW) *
                    static_cast<UINT64>(totalH);

    // IddCx contract: vSyncFreqDivider MUST be 0 for IDDCX_MONITOR_MODE, and 1 for IDDCX_TARGET_MODE.
    sig.AdditionalSignalInfo.vSyncFreqDivider = isMonitorMode ? 0u : 1u;
    sig.AdditionalSignalInfo.videoStandard = 255u; // D3DKMDT_VSS_OTHER
    sig.scanLineOrdering = DISPLAYCONFIG_SCANLINE_ORDERING_PROGRESSIVE;
}

IDDCX_MONITOR_MODE makeMonitorMode(uint32_t width, uint32_t height, uint32_t fps) noexcept {
    IDDCX_MONITOR_MODE mode{};
    mode.Size = sizeof(mode);
    mode.Origin = IDDCX_MONITOR_MODE_ORIGIN_MONITORDESCRIPTOR;
    fillVideoSignalInfo(mode.MonitorVideoSignalInfo, width, height, fps, true);
    return mode;
}

IDDCX_TARGET_MODE makeTargetMode(uint32_t width, uint32_t height, uint32_t fps) noexcept {
    IDDCX_TARGET_MODE mode{};
    mode.Size = sizeof(mode);
    mode.RequiredBandwidth = 0; // Uncapped so 4K@120Hz always validates cleanly.
    fillVideoSignalInfo(mode.TargetVideoSignalInfo.targetVideoSignalInfo, width, height, fps, false);
    return mode;
}

#if IDDCX_VERSION_MINOR >= 10
IDDCX_WIRE_BITS_PER_COMPONENT makeWireBitsPerComponent(bool hdr10) noexcept {
    IDDCX_WIRE_BITS_PER_COMPONENT bpc{};
    bpc.Rgb = hdr10
                  ? static_cast<IDDCX_BITS_PER_COMPONENT>(
                        IDDCX_BITS_PER_COMPONENT_8 | IDDCX_BITS_PER_COMPONENT_10)
                  : IDDCX_BITS_PER_COMPONENT_8;
    bpc.YCbCr444 = IDDCX_BITS_PER_COMPONENT_NONE;
    bpc.YCbCr422 = IDDCX_BITS_PER_COMPONENT_NONE;
    bpc.YCbCr420 = IDDCX_BITS_PER_COMPONENT_NONE;
    return bpc;
}

IDDCX_MONITOR_MODE2 makeMonitorMode2(
    uint32_t width, uint32_t height, uint32_t fps, bool hdr10) noexcept {
    IDDCX_MONITOR_MODE2 mode{};
    mode.Size = sizeof(mode);
    mode.Origin = IDDCX_MONITOR_MODE_ORIGIN_MONITORDESCRIPTOR;
    fillVideoSignalInfo(mode.MonitorVideoSignalInfo, width, height, fps, true);
    mode.BitsPerComponent = makeWireBitsPerComponent(hdr10);
    return mode;
}

IDDCX_TARGET_MODE2 makeTargetMode2(
    uint32_t width, uint32_t height, uint32_t fps, bool hdr10) noexcept {
    IDDCX_TARGET_MODE2 mode{};
    mode.Size = sizeof(mode);
    mode.RequiredBandwidth = 0; // Uncapped so 4K@120Hz 10-bit HDR always validates cleanly.
    fillVideoSignalInfo(mode.TargetVideoSignalInfo.targetVideoSignalInfo, width, height, fps, false);
    mode.BitsPerComponent = makeWireBitsPerComponent(hdr10);
    return mode;
}
#endif

struct ModeList {
    std::array<ModeSpec, 2> items{};
    UINT count = 0;
};

ModeList buildModeList(const ModeSpec &primary) noexcept {
    ModeList list{};
    list.items[0] = primary;
    list.count = 1u;
    if (primary.fps != 60u) {
        list.items[1] = ModeSpec{primary.width, primary.height, 60u};
        list.count = 2u;
    }
    return list;
}

// Soft-loads avrt.dll at runtime (zero static link dependency) and registers
// the current thread with MMCSS for low-jitter display swapchain processing.
class MmcssThreadGuard final {
public:
    explicit MmcssThreadGuard(LPCWSTR taskName) noexcept {
        if (!taskName) return;
#ifdef LOAD_LIBRARY_SEARCH_SYSTEM32
        module_ = LoadLibraryExW(L"avrt.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
#else
        module_ = LoadLibraryW(L"avrt.dll");
#endif
        if (module_ == nullptr) return;

        using SetFn = HANDLE(WINAPI *)(LPCWSTR, LPDWORD);
        static_assert(sizeof(FARPROC) == sizeof(SetFn));
        static_assert(sizeof(FARPROC) == sizeof(RevertFn));

        const FARPROC setProc = GetProcAddress(module_, "AvSetMmThreadCharacteristicsW");
        const FARPROC revertProc = GetProcAddress(module_, "AvRevertMmThreadCharacteristics");

        SetFn setFn = nullptr;
        if (setProc != nullptr) {
            std::memcpy(&setFn, &setProc, sizeof(setFn));
        }
        if (revertProc != nullptr) {
            std::memcpy(&revertFn_, &revertProc, sizeof(revertFn_));
        }

        if (setFn != nullptr && revertFn_ != nullptr) {
            DWORD taskIdx = 0u;
            handle_ = setFn(taskName, &taskIdx);
        }
        if (handle_ == nullptr) {
            revertFn_ = nullptr;
            FreeLibrary(module_);
            module_ = nullptr;
        }
    }

    ~MmcssThreadGuard() noexcept {
        if (handle_ != nullptr && revertFn_ != nullptr) {
            (void)revertFn_(handle_);
            handle_ = nullptr;
        }
        if (module_ != nullptr) {
            FreeLibrary(module_);
            module_ = nullptr;
        }
    }

    MmcssThreadGuard(const MmcssThreadGuard &) = delete;
    MmcssThreadGuard &operator=(const MmcssThreadGuard &) = delete;

private:
    using RevertFn = BOOL(WINAPI *)(HANDLE);

    HMODULE module_ = nullptr;
    HANDLE handle_ = nullptr;
    RevertFn revertFn_ = nullptr;
};

// ============================================================================
// Swapchain Consumer Thread
// ============================================================================

class SwapChainProcessor final {
public:
    SwapChainProcessor(
        IDDCX_SWAPCHAIN swapChain,
        HANDLE nextSurfaceAvailable,
        LUID renderAdapterLuid) noexcept
        : swapChain_(swapChain),
          availableEvent_(nextSurfaceAvailable),
          renderAdapterLuid_(renderAdapterLuid) {}

    ~SwapChainProcessor() {
        stop();
    }

    SwapChainProcessor(const SwapChainProcessor &) = delete;
    SwapChainProcessor &operator=(const SwapChainProcessor &) = delete;

    bool start() noexcept {
        stopRequested_.store(false, std::memory_order_release);
        terminateEvent_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);
        if (terminateEvent_ == nullptr) {
            return false;
        }
        thread_ = CreateThread(nullptr, 0, &SwapChainProcessor::threadProc, this, 0, nullptr);
        if (thread_ == nullptr) {
            CloseHandle(terminateEvent_);
            terminateEvent_ = nullptr;
            return false;
        }
        return true;
    }

    void stop() noexcept {
        stopRequested_.store(true, std::memory_order_release);
        if (terminateEvent_ != nullptr) {
            SetEvent(terminateEvent_);
        }
        if (thread_ != nullptr) {
            WaitForSingleObject(thread_, INFINITE);
            CloseHandle(thread_);
            thread_ = nullptr;
        }
        if (terminateEvent_ != nullptr) {
            CloseHandle(terminateEvent_);
            terminateEvent_ = nullptr;
        }
    }

private:
    static DWORD WINAPI threadProc(LPVOID param) noexcept {
        auto *self = static_cast<SwapChainProcessor *>(param);
        self->run();
        return 0;
    }

    HRESULT createRenderDevice(
        ComPtr<ID3D11Device> &outDevice,
        ComPtr<ID3D11DeviceContext> &outContext,
        ComPtr<IDXGIDevice> &outDxgiDevice) const noexcept {
        ComPtr<IDXGIAdapter1> adapter;

        ComPtr<IDXGIFactory5> factory5;
        if (SUCCEEDED(CreateDXGIFactory2(0, IID_PPV_ARGS(&factory5))) && factory5) {
            if (!luidIsZero(renderAdapterLuid_)) {
                (void)factory5->EnumAdapterByLuid(renderAdapterLuid_, IID_PPV_ARGS(&adapter));
            }
        }
        if (!adapter && !luidIsZero(renderAdapterLuid_)) {
            ComPtr<IDXGIFactory1> factory1;
            if (SUCCEEDED(CreateDXGIFactory1(IID_PPV_ARGS(&factory1))) && factory1) {
                for (UINT i = 0;; ++i) {
                    ComPtr<IDXGIAdapter1> candidate;
                    if (factory1->EnumAdapters1(i, &candidate) == DXGI_ERROR_NOT_FOUND) break;
                    if (!candidate) continue;
                    DXGI_ADAPTER_DESC1 desc{};
                    if (SUCCEEDED(candidate->GetDesc1(&desc)) &&
                        luidEqual(desc.AdapterLuid, renderAdapterLuid_)) {
                        adapter = candidate;
                        break;
                    }
                }
            }
        }

        constexpr D3D_FEATURE_LEVEL kLevels[] = {
            D3D_FEATURE_LEVEL_11_1,
            D3D_FEATURE_LEVEL_11_0,
            D3D_FEATURE_LEVEL_10_1,
            D3D_FEATURE_LEVEL_10_0,
        };

        HRESULT hr = E_FAIL;
        if (adapter) {
            hr = D3D11CreateDevice(
                adapter.Get(),
                D3D_DRIVER_TYPE_UNKNOWN,
                nullptr,
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                kLevels,
                ARRAYSIZE(kLevels),
                D3D11_SDK_VERSION,
                &outDevice,
                nullptr,
                &outContext);
        }
        // Only fall back to default hardware adapter when no specific renderAdapterLuid_
        // was matched; falling back to a different GPU than DWM's render adapter causes
        // shared swapchain surface opens to fail and churn swapchains.
        if (FAILED(hr) && (!adapter || luidIsZero(renderAdapterLuid_))) {
            hr = D3D11CreateDevice(
                nullptr,
                D3D_DRIVER_TYPE_HARDWARE,
                nullptr,
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                kLevels,
                ARRAYSIZE(kLevels),
                D3D11_SDK_VERSION,
                &outDevice,
                nullptr,
                &outContext);
        }
        if (FAILED(hr)) {
            hr = D3D11CreateDevice(
                nullptr,
                D3D_DRIVER_TYPE_WARP,
                nullptr,
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                kLevels,
                ARRAYSIZE(kLevels),
                D3D11_SDK_VERSION,
                &outDevice,
                nullptr,
                &outContext);
        }
        if (FAILED(hr) || !outDevice) {
            return FAILED(hr) ? hr : E_FAIL;
        }
        return outDevice.As(&outDxgiDevice);
    }

    void run() noexcept {
        (void)SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_TIME_CRITICAL);
        MmcssThreadGuard mmcssGuard(L"DisplayPostProcessing");

        ComPtr<ID3D11Device> d3dDevice;
        ComPtr<ID3D11DeviceContext> d3dContext;
        ComPtr<IDXGIDevice> dxgiDevice;

        HRESULT hr = E_ABORT;
        if (!stopRequested_.load(std::memory_order_acquire)) {
            hr = createRenderDevice(d3dDevice, d3dContext, dxgiDevice);
        }
        if (SUCCEEDED(hr) && dxgiDevice &&
            !stopRequested_.load(std::memory_order_acquire)) {
            IDARG_IN_SWAPCHAINSETDEVICE setDevice{};
            setDevice.pDevice = dxgiDevice.Get();
            hr = IddCxSwapChainSetDevice(swapChain_, &setDevice);
        } else if (stopRequested_.load(std::memory_order_acquire)) {
            hr = E_ABORT;
        }

        if (SUCCEEDED(hr)) {
#if IDDCX_VERSION_MINOR >= 10
            const bool useBuffer2 =
                IDD_IS_FUNCTION_AVAILABLE(IddCxSwapChainReleaseAndAcquireBuffer2);
#endif
            HANDLE waitHandles[2] = {availableEvent_, terminateEvent_};
            for (;;) {
                if (stopRequested_.load(std::memory_order_acquire)) {
                    break;
                }

                ComPtr<IDXGIResource> acquiredSurface;
#if IDDCX_VERSION_MINOR >= 10
                if (useBuffer2) {
                    IDARG_IN_RELEASEANDACQUIREBUFFER2 inArgs{};
                    inArgs.Size = sizeof(inArgs);
                    inArgs.AcquireSystemMemoryBuffer = FALSE;

                    IDARG_OUT_RELEASEANDACQUIREBUFFER2 outArgs{};
                    outArgs.MetaData.Size = sizeof(outArgs.MetaData);

                    hr = IddCxSwapChainReleaseAndAcquireBuffer2(swapChain_, &inArgs, &outArgs);
                    if (SUCCEEDED(hr)) {
                        acquiredSurface.Attach(outArgs.MetaData.pSurface);
                    }
                } else
#endif
                {
                    IDARG_OUT_RELEASEANDACQUIREBUFFER buffer{};
                    buffer.MetaData.Size = sizeof(buffer.MetaData);
                    hr = IddCxSwapChainReleaseAndAcquireBuffer(swapChain_, &buffer);
                    if (SUCCEEDED(hr)) {
                        acquiredSurface.Attach(buffer.MetaData.pSurface);
                    }
                }

                if (hr == E_PENDING) {
                    const DWORD waitRes = WaitForMultipleObjects(2u, waitHandles, FALSE, 1000u);
                    if (waitRes == WAIT_OBJECT_0 || waitRes == WAIT_TIMEOUT) {
                        continue;
                    }
                    break;
                }

                if (FAILED(hr)) {
                    // Covers ERROR_GRAPHICS_INDIRECT_DISPLAY_ABANDON_SWAPCHAIN,
                    // DXGI_ERROR_DEVICE_REMOVED, and swapchain teardown.
                    break;
                }

                // Release the COM reference returned by IddCx immediately:
                // DXGI DuplicateOutput1 captures DWM's composited desktop (BGRA8 or FP16)
                // directly, so draining frames here avoids stalling DWM or leaking VRAM.
                acquiredSurface.Reset();

                hr = IddCxSwapChainFinishedProcessingFrame(swapChain_);
                if (FAILED(hr)) {
                    break;
                }
            }
        }

        dxgiDevice.Reset();
        d3dContext.Reset();
        d3dDevice.Reset();

        // Driver owns swapChain_ once EvtMonitorAssignSwapChain returns STATUS_SUCCESS;
        // deleting it here releases it on both normal unassign and error-triggered abandon.
        if (swapChain_ != nullptr) {
            WdfObjectDelete(reinterpret_cast<WDFOBJECT>(swapChain_));
            swapChain_ = nullptr;
        }
    }

    IDDCX_SWAPCHAIN swapChain_ = nullptr;
    HANDLE availableEvent_ = nullptr; // Owned by IddCx; never closed by driver.
    LUID renderAdapterLuid_{};
    std::atomic<bool> stopRequested_{false};
    HANDLE terminateEvent_ = nullptr;
    HANDLE thread_ = nullptr;
};

// ============================================================================
// Hardware Cursor Support (IddCx 1.4)
// ============================================================================

constexpr UINT kMaxHardwareCursorDim = 512u;
constexpr UINT kHardwareCursorBufferBytes =
    kMaxHardwareCursorDim * kMaxHardwareCursorDim * 4u;

NTSTATUS setupHardwareCursor(IDDCX_MONITOR monitor, HANDLE cursorEvent) noexcept {
    if (monitor == nullptr || cursorEvent == nullptr) {
        return STATUS_INVALID_PARAMETER;
    }

    // Prefer FULL XOR support so monochrome/I-beam/masked cursors also stay on the
    // hardware cursor plane instead of falling back to OS software rendering into the
    // desktop framebuffer. Fall back to EMULATION or smaller max dims if OS rejects.
    constexpr IDDCX_XOR_CURSOR_SUPPORT kXorCandidates[] = {
        IDDCX_XOR_CURSOR_SUPPORT_FULL,
        IDDCX_XOR_CURSOR_SUPPORT_EMULATION,
    };
    constexpr UINT kDimCandidates[] = {kMaxHardwareCursorDim, 256u, 128u};

    NTSTATUS lastStatus = STATUS_UNSUCCESSFUL;
    for (const IDDCX_XOR_CURSOR_SUPPORT xorSupport : kXorCandidates) {
        for (const UINT dim : kDimCandidates) {
            IDARG_IN_SETUP_HWCURSOR setupIn{};
            setupIn.CursorInfo.Size = sizeof(IDDCX_CURSOR_CAPS);
            setupIn.CursorInfo.ColorXorCursorSupport = xorSupport;
            setupIn.CursorInfo.AlphaCursorSupport = TRUE;
            setupIn.CursorInfo.MaxX = dim;
            setupIn.CursorInfo.MaxY = dim;
            setupIn.hNewCursorDataAvailable = cursorEvent;

            lastStatus = IddCxMonitorSetupHardwareCursor(monitor, &setupIn);
            if (NT_SUCCESS(lastStatus)) {
                return lastStatus;
            }
        }
    }
    return lastStatus;
}

class HardwareCursorDrain final {
public:
    HardwareCursorDrain(IDDCX_MONITOR monitor, HANDLE cursorEvent) noexcept
        : monitor_(monitor), cursorEvent_(cursorEvent) {}

    ~HardwareCursorDrain() {
        stop();
    }

    HardwareCursorDrain(const HardwareCursorDrain &) = delete;
    HardwareCursorDrain &operator=(const HardwareCursorDrain &) = delete;

    bool start() noexcept {
        if (monitor_ == nullptr || cursorEvent_ == nullptr) {
            return false;
        }
        terminateEvent_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);
        if (terminateEvent_ == nullptr) {
            return false;
        }
        thread_ = CreateThread(nullptr, 0, &HardwareCursorDrain::threadProc, this, 0, nullptr);
        if (thread_ == nullptr) {
            CloseHandle(terminateEvent_);
            terminateEvent_ = nullptr;
            return false;
        }
        return true;
    }

    void stop() noexcept {
        if (terminateEvent_ != nullptr) {
            SetEvent(terminateEvent_);
        }
        if (thread_ != nullptr) {
            WaitForSingleObject(thread_, INFINITE);
            CloseHandle(thread_);
            thread_ = nullptr;
        }
        if (terminateEvent_ != nullptr) {
            CloseHandle(terminateEvent_);
            terminateEvent_ = nullptr;
        }
    }

private:
    static DWORD WINAPI threadProc(LPVOID param) noexcept {
        static_cast<HardwareCursorDrain *>(param)->run();
        return 0;
    }

    void run() noexcept {
        (void)SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);

        std::unique_ptr<BYTE[]> shapeBuf(new (std::nothrow) BYTE[kHardwareCursorBufferBytes]);
        if (!shapeBuf) {
            return;
        }

        DWORD lastShapeId = 0u;
        HANDLE waitHandles[2] = {cursorEvent_, terminateEvent_};

        for (;;) {
            const DWORD waitRes = WaitForMultipleObjects(2u, waitHandles, FALSE, INFINITE);
            if (waitRes != WAIT_OBJECT_0) {
                break;
            }

            IDARG_IN_QUERY_HWCURSOR queryIn{};
            queryIn.LastShapeId = lastShapeId;
            queryIn.ShapeBufferSizeInBytes = kHardwareCursorBufferBytes;
            queryIn.pShapeBuffer = shapeBuf.get();

            IDARG_OUT_QUERY_HWCURSOR queryOut{};
            const NTSTATUS status =
                IddCxMonitorQueryHardwareCursor(monitor_, &queryIn, &queryOut);
            if (!NT_SUCCESS(status)) {
                if (WaitForSingleObject(terminateEvent_, 0) == WAIT_OBJECT_0) {
                    break;
                }
                continue;
            }

            if (queryOut.IsCursorShapeUpdated &&
                queryOut.CursorShapeInfo.ShapeId != 0u) {
                lastShapeId = static_cast<DWORD>(queryOut.CursorShapeInfo.ShapeId);
            }
        }
    }

    IDDCX_MONITOR monitor_ = nullptr;
    HANDLE cursorEvent_ = nullptr; // Owned by MonitorState; never closed here.
    HANDLE terminateEvent_ = nullptr;
    HANDLE thread_ = nullptr;
};

// ============================================================================
// Device & Monitor State
// ============================================================================

struct DeviceState;

struct MonitorState {
    ~MonitorState() {
        if (cursorEvent != nullptr) {
            CloseHandle(cursorEvent);
            cursorEvent = nullptr;
        }
    }

    DeviceState *device = nullptr;
    ModeSpec mode{};
    uint32_t connectorIndex = 0;
    bool hdr10 = false;
    std::array<uint8_t, 256> edid{};
    uint32_t edidSize = 128u;

    SrwLock swapChainMu;
    HANDLE cursorEvent = nullptr; // Auto-reset Win32 event for hardware cursor notifications.
    std::unique_ptr<HardwareCursorDrain> cursorDrain;
    std::unique_ptr<SwapChainProcessor> swapChain;
    uint32_t renderReassertCount = 0;
#if IDDCX_VERSION_MINOR >= 10
    IDDCX_COLOR_SPACE committedColorSpace = IDDCX_COLOR_SPACE_G22_P709;
    IDDCX_BITS_PER_COMPONENT committedRgbBpc = IDDCX_BITS_PER_COMPONENT_8;
    IDDCX_HDR10_METADATA defaultHdr10 = makeDefaultHdr10Metadata();
#endif
};

enum class SlotPhase : uint8_t {
    Free = 0,
    Creating = 1,
    Active = 2,
    Departing = 3,
};

struct MonitorSlot {
    SlotPhase phase = SlotPhase::Free;
    uint64_t monitorId = 0;
    uint32_t connectorIndex = 0;
    WDFFILEOBJECT ownerFile = nullptr;
    IDDCX_MONITOR monitorObject = nullptr;
    LUID osAdapterLuid{};
    uint32_t osTargetId = 0;
    ModeSpec spec{};
};

struct DeviceState {
    WDFDEVICE wdfDevice = nullptr;
    IDDCX_ADAPTER adapterObject = nullptr;
    bool adapterInitializing = false;
    bool adapterReady = false;

    SrwLock monitorsMu;
    uint64_t nextMonitorId = 1;
    LUID preferredRenderLuid{};
    LUID lastAdapterLuid{};
    std::array<MonitorSlot, UNIVDD_MAX_MONITORS> slots{};
};

struct DeviceContext {
    DeviceState *state;
};
WDF_DECLARE_CONTEXT_TYPE_WITH_NAME(DeviceContext, GetDeviceContext);

struct MonitorContext {
    MonitorState *state;
};
WDF_DECLARE_CONTEXT_TYPE_WITH_NAME(MonitorContext, GetMonitorContext);

// Fixed-capacity registry for safe race-free association between
// IddCxAdapterInitAsync and EvtAdapterInitFinished (zero heap allocation).
constexpr size_t kMaxDevices = 8;
SrwLock gGlobalMu;
std::array<DeviceState *, kMaxDevices> gDevices{};

void registerDeviceState(DeviceState *state) noexcept {
    SrwGuard lock(gGlobalMu);
    for (DeviceState *&entry : gDevices) {
        if (entry == nullptr) {
            entry = state;
            return;
        }
    }
}

void unregisterDeviceState(DeviceState *state) noexcept {
    SrwGuard lock(gGlobalMu);
    for (DeviceState *&entry : gDevices) {
        if (entry == state) {
            entry = nullptr;
        }
    }
}

void stopMonitorCursorDrain(IDDCX_MONITOR monitor) noexcept {
    if (monitor == nullptr) return;
    auto *ctx = GetMonitorContext(monitor);
    if (!ctx || !ctx->state) return;
    std::unique_ptr<HardwareCursorDrain> oldDrain;
    {
        SrwGuard lock(ctx->state->swapChainMu);
        oldDrain = std::move(ctx->state->cursorDrain);
    }
    oldDrain.reset();
}

void departMonitorsOwnedBy(DeviceState *state, WDFFILEOBJECT ownerFile, bool departAll) noexcept {
    if (!state) return;

    struct DepartEntry {
        uint32_t slotIdx = 0;
        IDDCX_MONITOR monitor = nullptr;
    };
    std::array<DepartEntry, UNIVDD_MAX_MONITORS> toDepart{};
    size_t departCount = 0;

    {
        SrwGuard lock(state->monitorsMu);
        for (uint32_t i = 0; i < UNIVDD_MAX_MONITORS; ++i) {
            auto &slot = state->slots[i];
            if (!departAll && slot.ownerFile != ownerFile) continue;

            if (slot.phase == SlotPhase::Active && slot.monitorObject != nullptr) {
                toDepart[departCount++] = DepartEntry{i, slot.monitorObject};
                slot.monitorObject = nullptr;
                slot.phase = SlotPhase::Departing;
            } else if (slot.phase == SlotPhase::Creating) {
                // Signal in-flight ADD_MONITOR to immediately depart after arrival completes.
                slot.phase = SlotPhase::Departing;
            }
        }
    }

    // Stop any hardware cursor drain thread and call IddCxMonitorDeparture strictly
    // outside monitorsMu to avoid re-entrancy deadlocks.
    // Note: IddCxMonitorDeparture destroys the IDDCX_MONITOR object internally; never call
    // WdfObjectDelete on it afterward.
    for (size_t k = 0; k < departCount; ++k) {
        stopMonitorCursorDrain(toDepart[k].monitor);
        (void)IddCxMonitorDeparture(toDepart[k].monitor);
    }

    if (departCount > 0) {
        SrwGuard lock(state->monitorsMu);
        for (size_t k = 0; k < departCount; ++k) {
            const uint32_t idx = toDepart[k].slotIdx;
            auto &slot = state->slots[idx];
            if (slot.phase == SlotPhase::Departing && slot.monitorObject == nullptr) {
                slot = MonitorSlot{};
                slot.connectorIndex = idx;
            }
        }
    }
}

// ============================================================================
// WDF Context Cleanup Callbacks
// ============================================================================

VOID EvtMonitorContextCleanup(_In_ WDFOBJECT MonitorObject) {
    auto *ctx = GetMonitorContext(MonitorObject);
    if (!ctx || !ctx->state) return;
    MonitorState *ms = ctx->state;
    ctx->state = nullptr;
    std::unique_ptr<HardwareCursorDrain> oldDrain;
    std::unique_ptr<SwapChainProcessor> oldProc;
    {
        SrwGuard lock(ms->swapChainMu);
        oldDrain = std::move(ms->cursorDrain);
        oldProc = std::move(ms->swapChain);
    }
    oldDrain.reset();
    oldProc.reset();
    delete ms;
}

VOID EvtDeviceContextCleanup(_In_ WDFOBJECT DeviceObject) {
    auto *ctx = GetDeviceContext(DeviceObject);
    if (!ctx || !ctx->state) return;
    DeviceState *state = ctx->state;
    ctx->state = nullptr;
    departMonitorsOwnedBy(state, nullptr, true);
    unregisterDeviceState(state);
    delete state;
}

// ============================================================================
// File Object Lifecycle (Instant Crash-Safe Monitor Departure)
// ============================================================================

VOID EvtFileCleanup(_In_ WDFFILEOBJECT FileObject) {
    WDFDEVICE device = WdfFileObjectGetDevice(FileObject);
    if (device == nullptr) return;
    auto *ctx = GetDeviceContext(device);
    if (!ctx || !ctx->state) return;
    departMonitorsOwnedBy(ctx->state, FileObject, false);
}

VOID EvtFileClose(_In_ WDFFILEOBJECT FileObject) {
    WDFDEVICE device = WdfFileObjectGetDevice(FileObject);
    if (device == nullptr) return;
    auto *ctx = GetDeviceContext(device);
    if (!ctx || !ctx->state) return;
    departMonitorsOwnedBy(ctx->state, FileObject, false);
}

// ============================================================================
// IddCx Adapter & Monitor Callbacks
// ============================================================================

NTSTATUS EvtAdapterInitFinished(
    _In_ IDDCX_ADAPTER AdapterObject,
    _In_ const IDARG_IN_ADAPTER_INIT_FINISHED *pInArgs) {
    if (!pInArgs) return STATUS_INVALID_PARAMETER;

    SrwGuard lock(gGlobalMu);
    for (DeviceState *state : gDevices) {
        if (state && (state->adapterObject == AdapterObject || state->adapterInitializing)) {
            state->adapterObject = AdapterObject;
            state->adapterInitializing = false;
            state->adapterReady = NT_SUCCESS(pInArgs->AdapterInitStatus);
            break;
        }
    }

    // Zero monitors when idle: intentionally do NOT create or arrive any monitors here.
    return STATUS_SUCCESS;
}

NTSTATUS EvtAdapterCommitModes(
    _In_ IDDCX_ADAPTER AdapterObject,
    _In_ const IDARG_IN_COMMITMODES *pInArgs) {
    UNREFERENCED_PARAMETER(AdapterObject);
    if (!pInArgs) return STATUS_INVALID_PARAMETER;
    return STATUS_SUCCESS;
}

NTSTATUS EvtParseMonitorDescription(
    _In_ const IDARG_IN_PARSEMONITORDESCRIPTION *pInArgs,
    _Out_ IDARG_OUT_PARSEMONITORDESCRIPTION *pOutArgs) {
    if (!pInArgs || !pOutArgs) return STATUS_INVALID_PARAMETER;
    *pOutArgs = {};

    ModeSpec primary{};
    if (!parseModeFromEdid(
            static_cast<const uint8_t *>(pInArgs->MonitorDescription.pData),
            pInArgs->MonitorDescription.DataSize,
            primary)) {
        primary = ModeSpec{1920u, 1080u, 60u};
    }

    const ModeList modes = buildModeList(primary);
    pOutArgs->MonitorModeBufferOutputCount = modes.count;
    pOutArgs->PreferredMonitorModeIdx = 0u;

    if (pInArgs->MonitorModeBufferInputCount == 0u || pInArgs->pMonitorModes == nullptr) {
        return STATUS_SUCCESS;
    }
    if (pInArgs->MonitorModeBufferInputCount < modes.count) {
        return STATUS_BUFFER_TOO_SMALL;
    }

    for (UINT i = 0; i < modes.count; ++i) {
        pInArgs->pMonitorModes[i] =
            makeMonitorMode(modes.items[i].width, modes.items[i].height, modes.items[i].fps);
    }
    return STATUS_SUCCESS;
}

NTSTATUS EvtMonitorGetDefaultDescriptionModes(
    _In_ IDDCX_MONITOR MonitorObject,
    _In_ const IDARG_IN_GETDEFAULTDESCRIPTIONMODES *pInArgs,
    _Out_ IDARG_OUT_GETDEFAULTDESCRIPTIONMODES *pOutArgs) {
    if (!pInArgs || !pOutArgs) return STATUS_INVALID_PARAMETER;
    *pOutArgs = {};

    ModeSpec primary{1920u, 1080u, 60u};
    auto *ctx = GetMonitorContext(MonitorObject);
    if (ctx && ctx->state) {
        primary = ctx->state->mode;
    }

    const ModeList modes = buildModeList(primary);
    pOutArgs->DefaultMonitorModeBufferOutputCount = modes.count;
    pOutArgs->PreferredMonitorModeIdx = 0u;

    if (pInArgs->DefaultMonitorModeBufferInputCount == 0u ||
        pInArgs->pDefaultMonitorModes == nullptr) {
        return STATUS_SUCCESS;
    }
    if (pInArgs->DefaultMonitorModeBufferInputCount < modes.count) {
        return STATUS_BUFFER_TOO_SMALL;
    }

    for (UINT i = 0; i < modes.count; ++i) {
        IDDCX_MONITOR_MODE mode =
            makeMonitorMode(modes.items[i].width, modes.items[i].height, modes.items[i].fps);
        mode.Origin = IDDCX_MONITOR_MODE_ORIGIN_DRIVER;
        pInArgs->pDefaultMonitorModes[i] = mode;
    }
    return STATUS_SUCCESS;
}

NTSTATUS EvtMonitorQueryTargetModes(
    _In_ IDDCX_MONITOR MonitorObject,
    _In_ const IDARG_IN_QUERYTARGETMODES *pInArgs,
    _Out_ IDARG_OUT_QUERYTARGETMODES *pOutArgs) {
    if (!pInArgs || !pOutArgs) return STATUS_INVALID_PARAMETER;
    *pOutArgs = {};

    ModeSpec primary{1920u, 1080u, 60u};
    auto *ctx = GetMonitorContext(MonitorObject);
    if (ctx && ctx->state) {
        primary = ctx->state->mode;
    } else {
        (void)parseModeFromEdid(
            static_cast<const uint8_t *>(pInArgs->MonitorDescription.pData),
            pInArgs->MonitorDescription.DataSize,
            primary);
    }

    const ModeList modes = buildModeList(primary);
    pOutArgs->TargetModeBufferOutputCount = modes.count;

    if (pInArgs->TargetModeBufferInputCount == 0u || pInArgs->pTargetModes == nullptr) {
        return STATUS_SUCCESS;
    }
    if (pInArgs->TargetModeBufferInputCount < modes.count) {
        return STATUS_BUFFER_TOO_SMALL;
    }

    for (UINT i = 0; i < modes.count; ++i) {
        pInArgs->pTargetModes[i] =
            makeTargetMode(modes.items[i].width, modes.items[i].height, modes.items[i].fps);
    }
    return STATUS_SUCCESS;
}

#if IDDCX_VERSION_MINOR >= 10
NTSTATUS EvtAdapterQueryTargetInfo(
    _In_ IDDCX_ADAPTER AdapterObject,
    _In_ IDARG_IN_QUERYTARGET_INFO *pInArgs,
    _Out_ IDARG_OUT_QUERYTARGET_INFO *pOutArgs) {
    UNREFERENCED_PARAMETER(AdapterObject);
    if (!pInArgs || !pOutArgs) return STATUS_INVALID_PARAMETER;
    *pOutArgs = {};

    // Per IddCx 1.10 contract, HIGH_COLOR_SPACE (HDR) must be paired with WIDE_COLOR_SPACE.
    // Default SDR monitors keep 128B sRGB EDID + 8-bit BitsPerComponent.Rgb so Windows does
    // not activate HDR/ACM unless the opt-in 256B HDR10 EDID + 10-bit mode is requested.
    pOutArgs->TargetCaps = static_cast<IDDCX_TARGET_CAPS>(
        IDDCX_TARGET_CAPS_WIDE_COLOR_SPACE | IDDCX_TARGET_CAPS_HIGH_COLOR_SPACE);
    pOutArgs->DitheringSupport.Rgb = IDDCX_BITS_PER_COMPONENT_NONE;
    pOutArgs->DitheringSupport.YCbCr444 = IDDCX_BITS_PER_COMPONENT_NONE;
    pOutArgs->DitheringSupport.YCbCr422 = IDDCX_BITS_PER_COMPONENT_NONE;
    pOutArgs->DitheringSupport.YCbCr420 = IDDCX_BITS_PER_COMPONENT_NONE;
    return STATUS_SUCCESS;
}

NTSTATUS EvtParseMonitorDescription2(
    _In_ const IDARG_IN_PARSEMONITORDESCRIPTION2 *pInArgs,
    _Out_ IDARG_OUT_PARSEMONITORDESCRIPTION *pOutArgs) {
    if (!pInArgs || !pOutArgs) return STATUS_INVALID_PARAMETER;
    *pOutArgs = {};

    const auto *edidBytes = static_cast<const uint8_t *>(pInArgs->MonitorDescription.pData);
    const uint32_t edidSize = pInArgs->MonitorDescription.DataSize;
    const bool hdr10 = isHdr10Edid(edidBytes, edidSize);

    ModeSpec primary{};
    if (!parseModeFromEdid(edidBytes, edidSize, primary)) {
        primary = ModeSpec{1920u, 1080u, 60u};
    }

    const ModeList modes = buildModeList(primary);
    pOutArgs->MonitorModeBufferOutputCount = modes.count;
    pOutArgs->PreferredMonitorModeIdx = 0u;

    if (pInArgs->MonitorModeBufferInputCount == 0u || pInArgs->pMonitorModes == nullptr) {
        return STATUS_SUCCESS;
    }
    if (pInArgs->MonitorModeBufferInputCount < modes.count) {
        return STATUS_BUFFER_TOO_SMALL;
    }

    for (UINT i = 0; i < modes.count; ++i) {
        pInArgs->pMonitorModes[i] = makeMonitorMode2(
            modes.items[i].width, modes.items[i].height, modes.items[i].fps, hdr10);
    }
    return STATUS_SUCCESS;
}

NTSTATUS EvtMonitorQueryTargetModes2(
    _In_ IDDCX_MONITOR MonitorObject,
    _In_ const IDARG_IN_QUERYTARGETMODES2 *pInArgs,
    _Out_ IDARG_OUT_QUERYTARGETMODES *pOutArgs) {
    if (!pInArgs || !pOutArgs) return STATUS_INVALID_PARAMETER;
    *pOutArgs = {};

    const auto *edidBytes = static_cast<const uint8_t *>(pInArgs->MonitorDescription.pData);
    const uint32_t edidSize = pInArgs->MonitorDescription.DataSize;
    ModeSpec primary{1920u, 1080u, 60u};
    bool hdr10 = isHdr10Edid(edidBytes, edidSize);

    auto *ctx = GetMonitorContext(MonitorObject);
    if (ctx && ctx->state) {
        primary = ctx->state->mode;
        hdr10 = ctx->state->hdr10;
    } else {
        (void)parseModeFromEdid(edidBytes, edidSize, primary);
    }

    const ModeList modes = buildModeList(primary);
    pOutArgs->TargetModeBufferOutputCount = modes.count;

    if (pInArgs->TargetModeBufferInputCount == 0u || pInArgs->pTargetModes == nullptr) {
        return STATUS_SUCCESS;
    }
    if (pInArgs->TargetModeBufferInputCount < modes.count) {
        return STATUS_BUFFER_TOO_SMALL;
    }

    for (UINT i = 0; i < modes.count; ++i) {
        pInArgs->pTargetModes[i] = makeTargetMode2(
            modes.items[i].width, modes.items[i].height, modes.items[i].fps, hdr10);
    }
    return STATUS_SUCCESS;
}

NTSTATUS EvtAdapterCommitModes2(
    _In_ IDDCX_ADAPTER AdapterObject,
    _In_ const IDARG_IN_COMMITMODES2 *pInArgs) {
    UNREFERENCED_PARAMETER(AdapterObject);
    if (!pInArgs) return STATUS_INVALID_PARAMETER;

    if (pInArgs->PathCount > 0u && pInArgs->pPaths != nullptr) {
        for (UINT i = 0; i < pInArgs->PathCount; ++i) {
            const IDDCX_PATH2 &path = pInArgs->pPaths[i];
            if (path.MonitorObject == nullptr) continue;
            auto *ctx = GetMonitorContext(path.MonitorObject);
            if (ctx && ctx->state) {
                SrwGuard lock(ctx->state->swapChainMu);
                ctx->state->committedColorSpace = path.WireFormatInfo.ColorSpace;
                ctx->state->committedRgbBpc = path.WireFormatInfo.BitsPerComponent.Rgb;
            }
        }
    }
    return STATUS_SUCCESS;
}

NTSTATUS EvtMonitorSetDefaultHdrMetaData(
    _In_ IDDCX_MONITOR MonitorObject,
    _In_ const IDARG_IN_MONITOR_SET_DEFAULT_HDR_METADATA *pInArgs) {
    if (!pInArgs) return STATUS_INVALID_PARAMETER;

    auto *ctx = GetMonitorContext(MonitorObject);
    if (ctx && ctx->state) {
        SrwGuard lock(ctx->state->swapChainMu);
        if (pInArgs->Type == IDDCX_HDRMETADATA_TYPE_HDR10 &&
            pInArgs->Data.pHdr10 != nullptr &&
            pInArgs->Size >= sizeof(IDDCX_HDR10_METADATA)) {
            ctx->state->defaultHdr10 = *pInArgs->Data.pHdr10;
        } else {
            ctx->state->defaultHdr10 = makeDefaultHdr10Metadata();
        }
    }
    return STATUS_SUCCESS;
}
#endif

NTSTATUS EvtMonitorSetGammaRamp(
    _In_ IDDCX_MONITOR MonitorObject,
    _In_ const IDARG_IN_SET_GAMMARAMP *pInArgs) {
    UNREFERENCED_PARAMETER(MonitorObject);
    if (!pInArgs) return STATUS_INVALID_PARAMETER;
    switch (pInArgs->Type) {
    case IDDCX_GAMMARAMP_TYPE_DEFAULT:
    case IDDCX_GAMMARAMP_TYPE_RGB256x3x16:
#if IDDCX_VERSION_MINOR >= 10
    case IDDCX_GAMMARAMP_TYPE_3x4_COLORSPACE_TRANSFORM:
#endif
        return STATUS_SUCCESS;
    default:
        return STATUS_NOT_SUPPORTED;
    }
}

NTSTATUS EvtMonitorAssignSwapChain(
    _In_ IDDCX_MONITOR MonitorObject,
    _In_ const IDARG_IN_SETSWAPCHAIN *pInArgs) {
    if (!pInArgs || pInArgs->hSwapChain == nullptr) {
        return STATUS_INVALID_PARAMETER;
    }

    auto *ctx = GetMonitorContext(MonitorObject);
    if (!ctx || !ctx->state) {
        return STATUS_INVALID_DEVICE_STATE;
    }
    MonitorState *ms = ctx->state;

    // Re-assert preferred render adapter (bounded to avoid loops if OS refuses that GPU).
    if (ms->device != nullptr) {
        LUID preferred{};
        LUID selfAdapterLuid{};
        IDDCX_ADAPTER adapter = nullptr;
        {
            SrwGuard lock(ms->device->monitorsMu);
            preferred = ms->device->preferredRenderLuid;
            selfAdapterLuid = ms->device->lastAdapterLuid;
        }
        {
            SrwGuard gLock(gGlobalMu);
            adapter = ms->device->adapterObject;
        }
        if (adapter != nullptr &&
            !luidIsZero(preferred) &&
            (luidIsZero(selfAdapterLuid) || !luidEqual(preferred, selfAdapterLuid)) &&
            !luidEqual(pInArgs->RenderAdapterLuid, preferred)) {
            bool shouldReassert = false;
            {
                SrwGuard scLock(ms->swapChainMu);
                if (ms->renderReassertCount < 2u) {
                    ++ms->renderReassertCount;
                    shouldReassert = true;
                }
            }
            if (shouldReassert) {
                IDARG_IN_ADAPTERSETRENDERADAPTER setRender{};
                setRender.PreferredRenderAdapter = preferred;
                IddCxAdapterSetRenderAdapter(adapter, &setRender);
            }
        }
    }

    // Stop and destroy any prior cursor drain & swapchain processor outside swapChainMu
    // BEFORE setting up hardware cursor or starting the new processor so a fast-failing
    // worker cannot delete hSwapChain while EvtMonitorAssignSwapChain is blocked.
    std::unique_ptr<HardwareCursorDrain> oldDrain;
    std::unique_ptr<SwapChainProcessor> oldProc;
    {
        SrwGuard lock(ms->swapChainMu);
        oldDrain = std::move(ms->cursorDrain);
        oldProc = std::move(ms->swapChain);
    }
    oldDrain.reset();
    oldProc.reset();

    // Enable hardware cursor on this active path so Windows DWM delivers the mouse cursor
    // on the hardware cursor plane (DXGI DuplicateOutput1 PointerPosition / PointerShape)
    // rather than software-rendering it into the desktop framebuffer.
    // By default IddCx resets a path to software cursor whenever a mode is committed, so
    // re-configuring here covers initial arrival, mode changes, and swapchain re-binds.
    HANDLE cursorEvt = ms->cursorEvent;
    HardwareCursorDrain *startedDrain = nullptr;
    if (cursorEvt != nullptr) {
        ResetEvent(cursorEvt);
        if (NT_SUCCESS(setupHardwareCursor(MonitorObject, cursorEvt))) {
            std::unique_ptr<HardwareCursorDrain> drain(
                new (std::nothrow) HardwareCursorDrain(MonitorObject, cursorEvt));
            if (drain) {
                HardwareCursorDrain *rawDrain = drain.get();
                {
                    SrwGuard lock(ms->swapChainMu);
                    ms->cursorDrain = std::move(drain);
                }
                if (rawDrain->start()) {
                    startedDrain = rawDrain;
                } else {
                    std::unique_ptr<HardwareCursorDrain> failedDrain;
                    {
                        SrwGuard lock(ms->swapChainMu);
                        if (ms->cursorDrain.get() == rawDrain) {
                            failedDrain = std::move(ms->cursorDrain);
                        }
                    }
                    failedDrain.reset();
                }
            }
        }
    }

    std::unique_ptr<SwapChainProcessor> proc(new (std::nothrow) SwapChainProcessor(
        pInArgs->hSwapChain,
        pInArgs->hNextSurfaceAvailable,
        pInArgs->RenderAdapterLuid));
    if (!proc) {
        if (startedDrain != nullptr) {
            stopMonitorCursorDrain(MonitorObject);
        }
        return STATUS_INSUFFICIENT_RESOURCES;
    }

    SwapChainProcessor *rawProc = proc.get();
    {
        SrwGuard lock(ms->swapChainMu);
        ms->swapChain = std::move(proc);
    }
    if (!rawProc->start()) {
        std::unique_ptr<SwapChainProcessor> failedProc;
        std::unique_ptr<HardwareCursorDrain> failedDrain;
        {
            SrwGuard lock(ms->swapChainMu);
            if (ms->swapChain.get() == rawProc) {
                failedProc = std::move(ms->swapChain);
            }
            if (startedDrain != nullptr && ms->cursorDrain.get() == startedDrain) {
                failedDrain = std::move(ms->cursorDrain);
            }
        }
        failedDrain.reset();
        failedProc.reset();
        return STATUS_INSUFFICIENT_RESOURCES;
    }

    return STATUS_SUCCESS;
}

NTSTATUS EvtMonitorUnassignSwapChain(_In_ IDDCX_MONITOR MonitorObject) {
    auto *ctx = GetMonitorContext(MonitorObject);
    if (!ctx || !ctx->state) {
        return STATUS_SUCCESS;
    }

    std::unique_ptr<HardwareCursorDrain> oldDrain;
    std::unique_ptr<SwapChainProcessor> oldProc;
    {
        SrwGuard lock(ctx->state->swapChainMu);
        oldDrain = std::move(ctx->state->cursorDrain);
        oldProc = std::move(ctx->state->swapChain);
    }
    oldDrain.reset();
    oldProc.reset();
    return STATUS_SUCCESS;
}

// ============================================================================
// Custom Companion IOCTL Handlers (via EvtIddCxDeviceIoControl)
// ============================================================================

void handleQueryInfo(DeviceState *state, WDFREQUEST Request) noexcept {
    void *outBuf = nullptr;
    size_t outLen = 0;
    NTSTATUS status = WdfRequestRetrieveOutputBuffer(
        Request, sizeof(UniVddQueryInfoOut), &outBuf, &outLen);
    if (!NT_SUCCESS(status)) {
        WdfRequestComplete(Request, status);
        return;
    }

    UniVddQueryInfoOut info{};
    info.version = UNIVDD_PROTOCOL_VERSION;
    info.maxMonitors = UNIVDD_MAX_MONITORS;
    info.reserved = isIddCx110Available() ? kUniVddCapHdr10 : 0u;
    {
        SrwGuard lock(state->monitorsMu);
        uint32_t active = 0u;
        for (const auto &slot : state->slots) {
            if (slot.phase == SlotPhase::Active) ++active;
        }
        info.activeMonitors = active;
        info.adapterLuid = !luidIsZero(state->lastAdapterLuid)
                               ? state->lastAdapterLuid
                               : state->preferredRenderLuid;
    }

    std::memcpy(outBuf, &info, sizeof(info));
    WdfRequestCompleteWithInformation(Request, STATUS_SUCCESS, sizeof(info));
}

void handleAddMonitor(DeviceState *state, WDFREQUEST Request) noexcept {
    WDFFILEOBJECT ownerFile = WdfRequestGetFileObject(Request);
    if (ownerFile == nullptr) {
        WdfRequestComplete(Request, STATUS_INVALID_HANDLE);
        return;
    }

    void *inBuf = nullptr;
    size_t inLen = 0;
    NTSTATUS status = WdfRequestRetrieveInputBuffer(
        Request, sizeof(UniVddAddMonitorIn), &inBuf, &inLen);
    if (!NT_SUCCESS(status)) {
        WdfRequestComplete(Request, status);
        return;
    }

    void *outBuf = nullptr;
    size_t outLen = 0;
    status = WdfRequestRetrieveOutputBuffer(
        Request, sizeof(UniVddAddMonitorOut), &outBuf, &outLen);
    if (!NT_SUCCESS(status)) {
        WdfRequestComplete(Request, status);
        return;
    }

    UniVddAddMonitorIn req{};
    std::memcpy(&req, inBuf, sizeof(req));
    if ((req.flags & ~kUniVddMonitorFlagMask) != 0u ||
        !uniVddIsValidMonitorSpec(req.width, req.height, req.fps)) {
        WdfRequestComplete(Request, STATUS_INVALID_PARAMETER);
        return;
    }
    const bool wantHdr10 = (req.flags & kUniVddMonitorFlagHdr10) != 0u;
    if (wantHdr10 && !isIddCx110Available()) {
        WdfRequestComplete(Request, STATUS_NOT_SUPPORTED);
        return;
    }

    IDDCX_ADAPTER adapter = nullptr;
    bool ready = false;
    {
        SrwGuard gLock(gGlobalMu);
        adapter = state->adapterObject;
        ready = state->adapterReady;
    }
    if (!ready || adapter == nullptr) {
        WdfRequestComplete(Request, STATUS_DEVICE_NOT_READY);
        return;
    }

    // Reserve a connector slot under lock, then execute all IddCx calls outside lock.
    uint32_t slotIdx = UNIVDD_MAX_MONITORS;
    uint64_t monitorId = 0;
    LUID effectiveRenderLuid{};
    {
        SrwGuard lock(state->monitorsMu);
        for (uint32_t i = 0; i < UNIVDD_MAX_MONITORS; ++i) {
            if (state->slots[i].phase == SlotPhase::Free) {
                slotIdx = i;
                monitorId = state->nextMonitorId++;
                if (monitorId == 0) monitorId = state->nextMonitorId++;
                auto &slot = state->slots[i];
                slot = MonitorSlot{};
                slot.phase = SlotPhase::Creating;
                slot.monitorId = monitorId;
                slot.connectorIndex = i;
                slot.ownerFile = ownerFile;
                slot.spec = ModeSpec{req.width, req.height, req.fps};
                // Ignore req.renderLuid if caller passed this indirect adapter's own WDDM LUID.
                if (!luidIsZero(req.renderLuid) &&
                    (luidIsZero(state->lastAdapterLuid) ||
                     !luidEqual(req.renderLuid, state->lastAdapterLuid))) {
                    state->preferredRenderLuid = req.renderLuid;
                    effectiveRenderLuid = req.renderLuid;
                }
                break;
            }
        }
    }

    if (slotIdx >= UNIVDD_MAX_MONITORS) {
        WdfRequestComplete(Request, STATUS_INSUFFICIENT_RESOURCES);
        return;
    }

    auto releaseSlotOnError = [&]() noexcept {
        SrwGuard lock(state->monitorsMu);
        auto &slot = state->slots[slotIdx];
        if (slot.monitorId == monitorId) {
            slot = MonitorSlot{};
            slot.connectorIndex = slotIdx;
        }
    };

    // Bind preferred render GPU BEFORE monitor arrival for zero-copy DXGI + NVENC.
    if (!luidIsZero(effectiveRenderLuid)) {
        IDARG_IN_ADAPTERSETRENDERADAPTER setRender{};
        setRender.PreferredRenderAdapter = effectiveRenderLuid;
        IddCxAdapterSetRenderAdapter(adapter, &setRender);
    }

    std::unique_ptr<MonitorState> monState(new (std::nothrow) MonitorState());
    if (!monState) {
        releaseSlotOnError();
        WdfRequestComplete(Request, STATUS_INSUFFICIENT_RESOURCES);
        return;
    }
    monState->device = state;
    monState->mode = ModeSpec{req.width, req.height, req.fps};
    monState->connectorIndex = slotIdx;
    monState->hdr10 = wantHdr10;
    if (wantHdr10) {
        monState->edid = buildEdid14Hdr10(req.width, req.height, req.fps, slotIdx);
        monState->edidSize = 256u;
    } else {
        const std::array<uint8_t, 128> sdrEdid =
            buildEdid14(req.width, req.height, req.fps, slotIdx);
        std::memcpy(monState->edid.data(), sdrEdid.data(), sdrEdid.size());
        monState->edidSize = 128u;
    }
    monState->cursorEvent = CreateEventW(nullptr, FALSE, FALSE, nullptr);
    if (monState->cursorEvent == nullptr) {
        releaseSlotOnError();
        WdfRequestComplete(Request, STATUS_INSUFFICIENT_RESOURCES);
        return;
    }

    GUID containerId = kContainerIdBase;
    containerId.Data4[7] = static_cast<unsigned char>(slotIdx & 0xFFu);

    IDDCX_MONITOR_INFO monInfo{};
    monInfo.Size = sizeof(monInfo);
    monInfo.MonitorType = DISPLAYCONFIG_OUTPUT_TECHNOLOGY_DISPLAYPORT_EXTERNAL;
    monInfo.ConnectorIndex = slotIdx;
    monInfo.MonitorDescription.Size = sizeof(monInfo.MonitorDescription);
    monInfo.MonitorDescription.Type = IDDCX_MONITOR_DESCRIPTION_TYPE_EDID;
    monInfo.MonitorDescription.DataSize = monState->edidSize;
    monInfo.MonitorDescription.pData = monState->edid.data();
    monInfo.MonitorContainerId = containerId;

    WDF_OBJECT_ATTRIBUTES monAttr;
    WDF_OBJECT_ATTRIBUTES_INIT_CONTEXT_TYPE(&monAttr, MonitorContext);
    monAttr.EvtCleanupCallback = EvtMonitorContextCleanup;

    IDARG_IN_MONITORCREATE createIn{};
    createIn.ObjectAttributes = &monAttr;
    createIn.pMonitorInfo = &monInfo;

    IDARG_OUT_MONITORCREATE createOut{};
    status = IddCxMonitorCreate(adapter, &createIn, &createOut);
    if (!NT_SUCCESS(status) || createOut.MonitorObject == nullptr) {
        releaseSlotOnError();
        WdfRequestComplete(Request, NT_SUCCESS(status) ? STATUS_UNSUCCESSFUL : status);
        return;
    }

    // Transfer MonitorState ownership to WDF monitor context before arrival.
    GetMonitorContext(createOut.MonitorObject)->state = monState.release();

    IDARG_OUT_MONITORARRIVAL arrivalOut{};
    status = IddCxMonitorArrival(createOut.MonitorObject, &arrivalOut);
    if (!NT_SUCCESS(status)) {
        // Arrival failed before OS accepted the monitor; delete the unarrived WDF object.
        WdfObjectDelete(reinterpret_cast<WDFOBJECT>(createOut.MonitorObject));
        releaseSlotOnError();
        WdfRequestComplete(Request, status);
        return;
    }

    // Finalize slot state, checking whether ownerFile already closed during arrival.
    bool closedMidCreate = false;
    {
        SrwGuard lock(state->monitorsMu);
        auto &slot = state->slots[slotIdx];
        if (slot.monitorId != monitorId || slot.phase != SlotPhase::Creating) {
            closedMidCreate = true;
            slot = MonitorSlot{};
            slot.connectorIndex = slotIdx;
        } else {
            slot.phase = SlotPhase::Active;
            slot.monitorObject = createOut.MonitorObject;
            slot.osAdapterLuid = arrivalOut.OsAdapterLuid;
            slot.osTargetId = arrivalOut.OsTargetId;
            state->lastAdapterLuid = arrivalOut.OsAdapterLuid;
        }
    }

    if (closedMidCreate) {
        stopMonitorCursorDrain(createOut.MonitorObject);
        (void)IddCxMonitorDeparture(createOut.MonitorObject);
        WdfRequestComplete(Request, STATUS_CANCELLED);
        return;
    }

    UniVddAddMonitorOut resp{};
    resp.monitorId = monitorId;
    resp.adapterLuid = arrivalOut.OsAdapterLuid;
    resp.connectorIndex = slotIdx;
    resp.osTargetId = arrivalOut.OsTargetId;

    std::memcpy(outBuf, &resp, sizeof(resp));
    WdfRequestCompleteWithInformation(Request, STATUS_SUCCESS, sizeof(resp));
}

void handleRemoveMonitor(DeviceState *state, WDFREQUEST Request) noexcept {
    WDFFILEOBJECT ownerFile = WdfRequestGetFileObject(Request);
    if (ownerFile == nullptr) {
        WdfRequestComplete(Request, STATUS_INVALID_HANDLE);
        return;
    }

    void *inBuf = nullptr;
    size_t inLen = 0;
    NTSTATUS status = WdfRequestRetrieveInputBuffer(
        Request, sizeof(UniVddRemoveMonitorIn), &inBuf, &inLen);
    if (!NT_SUCCESS(status)) {
        WdfRequestComplete(Request, status);
        return;
    }

    UniVddRemoveMonitorIn req{};
    std::memcpy(&req, inBuf, sizeof(req));
    if (req.monitorId == 0u) {
        WdfRequestComplete(Request, STATUS_INVALID_PARAMETER);
        return;
    }

    uint32_t foundSlot = UNIVDD_MAX_MONITORS;
    IDDCX_MONITOR monitorToDepart = nullptr;
    {
        SrwGuard lock(state->monitorsMu);
        for (uint32_t i = 0; i < UNIVDD_MAX_MONITORS; ++i) {
            auto &slot = state->slots[i];
            if (slot.phase == SlotPhase::Active &&
                slot.monitorId == req.monitorId &&
                slot.ownerFile == ownerFile) {
                foundSlot = i;
                monitorToDepart = slot.monitorObject;
                slot.monitorObject = nullptr;
                slot.phase = SlotPhase::Departing;
                break;
            }
        }
    }

    if (foundSlot >= UNIVDD_MAX_MONITORS || monitorToDepart == nullptr) {
        WdfRequestComplete(Request, STATUS_NOT_FOUND);
        return;
    }

    stopMonitorCursorDrain(monitorToDepart);
    const NTSTATUS depStatus = IddCxMonitorDeparture(monitorToDepart);

    {
        SrwGuard lock(state->monitorsMu);
        auto &slot = state->slots[foundSlot];
        if (slot.phase == SlotPhase::Departing && slot.monitorObject == nullptr) {
            slot = MonitorSlot{};
            slot.connectorIndex = foundSlot;
        }
    }

    WdfRequestCompleteWithInformation(Request, depStatus, 0);
}

VOID EvtDeviceIoControl(
    _In_ WDFDEVICE Device,
    _In_ WDFREQUEST Request,
    _In_ size_t OutputBufferLength,
    _In_ size_t InputBufferLength,
    _In_ ULONG IoControlCode) {
    UNREFERENCED_PARAMETER(OutputBufferLength);
    UNREFERENCED_PARAMETER(InputBufferLength);

    auto *ctx = GetDeviceContext(Device);
    if (!ctx || !ctx->state) {
        WdfRequestComplete(Request, STATUS_INVALID_DEVICE_STATE);
        return;
    }

    switch (IoControlCode) {
    case IOCTL_UNIVDD_QUERY_INFO:
        handleQueryInfo(ctx->state, Request);
        break;
    case IOCTL_UNIVDD_ADD_MONITOR:
        handleAddMonitor(ctx->state, Request);
        break;
    case IOCTL_UNIVDD_REMOVE_MONITOR:
        handleRemoveMonitor(ctx->state, Request);
        break;
    default:
        WdfRequestComplete(Request, STATUS_INVALID_DEVICE_REQUEST);
        break;
    }
}

// ============================================================================
// WDF PnP Power & DeviceAdd
// ============================================================================

NTSTATUS EvtDeviceD0Entry(
    _In_ WDFDEVICE Device,
    _In_ WDF_POWER_DEVICE_STATE PreviousState) {
    UNREFERENCED_PARAMETER(PreviousState);

    auto *ctx = GetDeviceContext(Device);
    if (!ctx || !ctx->state) {
        return STATUS_INVALID_DEVICE_STATE;
    }
    DeviceState *state = ctx->state;

    // On S3/S4 resume the indirect adapter is already initialized; do not re-create it.
    {
        SrwGuard gLock(gGlobalMu);
        if (state->adapterObject != nullptr || state->adapterInitializing) {
            return STATUS_SUCCESS;
        }
        state->adapterInitializing = true;
    }

    IDDCX_ENDPOINT_VERSION version{};
    version.Size = sizeof(version);
    version.MajorVer = 1u;
    version.MinorVer = 0u;
    version.Build = 0u;
    version.SKU = 0u;

    const bool use110 = isIddCx110Available();

    IDDCX_ADAPTER_CAPS caps{};
    caps.Size = sizeof(caps);
#if IDDCX_VERSION_MINOR >= 10
    caps.Flags = use110 ? IDDCX_ADAPTER_FLAGS_CAN_PROCESS_FP16 : IDDCX_ADAPTER_FLAGS_NONE;
#else
    caps.Flags = IDDCX_ADAPTER_FLAGS_NONE;
#endif
    caps.MaxDisplayPipelineRate = 0u;
    caps.MaxMonitorsSupported = UNIVDD_MAX_MONITORS;

    caps.EndPointDiagnostics.Size = sizeof(caps.EndPointDiagnostics);
    caps.EndPointDiagnostics.TransmissionType = IDDCX_TRANSMISSION_TYPE_WIRED_OTHER;
    caps.EndPointDiagnostics.pEndPointFriendlyName = L"Uni Remote Virtual Display";
    caps.EndPointDiagnostics.pEndPointModelName = use110 ? L"UniVdd 1.10" : L"UniVdd 1.4";
    caps.EndPointDiagnostics.pEndPointManufacturerName = L"Uni Remote";
    caps.EndPointDiagnostics.pHardwareVersion = &version;
    caps.EndPointDiagnostics.pFirmwareVersion = &version;
    caps.EndPointDiagnostics.GammaSupport =
        use110 ? IDDCX_FEATURE_IMPLEMENTATION_SOFTWARE : IDDCX_FEATURE_IMPLEMENTATION_NONE;

    IDARG_IN_ADAPTER_INIT initIn{};
    initIn.WdfDevice = Device;
    initIn.pCaps = &caps;
    initIn.ObjectAttributes = WDF_NO_OBJECT_ATTRIBUTES;

    IDARG_OUT_ADAPTER_INIT initOut{};
    const NTSTATUS status = IddCxAdapterInitAsync(&initIn, &initOut);

    {
        SrwGuard gLock(gGlobalMu);
        if (NT_SUCCESS(status)) {
            state->adapterObject = initOut.AdapterObject;
        } else {
            state->adapterInitializing = false;
            state->adapterReady = false;
        }
    }

    return status;
}

NTSTATUS EvtDeviceD0Exit(
    _In_ WDFDEVICE Device,
    _In_ WDF_POWER_DEVICE_STATE TargetState) {
    if (TargetState == WdfPowerDeviceD3Final) {
        auto *ctx = GetDeviceContext(Device);
        if (ctx && ctx->state) {
            departMonitorsOwnedBy(ctx->state, nullptr, true);
        }
    }
    return STATUS_SUCCESS;
}

NTSTATUS EvtDriverDeviceAdd(
    _In_ WDFDRIVER Driver,
    _Inout_ PWDFDEVICE_INIT DeviceInit) {
    UNREFERENCED_PARAMETER(Driver);

    IDD_CX_CLIENT_CONFIG iddConfig;
    IDD_CX_CLIENT_CONFIG_INIT(&iddConfig);
    iddConfig.EvtIddCxAdapterInitFinished = EvtAdapterInitFinished;
    iddConfig.EvtIddCxAdapterCommitModes = EvtAdapterCommitModes;
    iddConfig.EvtIddCxParseMonitorDescription = EvtParseMonitorDescription;
    iddConfig.EvtIddCxMonitorGetDefaultDescriptionModes = EvtMonitorGetDefaultDescriptionModes;
    iddConfig.EvtIddCxMonitorQueryTargetModes = EvtMonitorQueryTargetModes;
    iddConfig.EvtIddCxMonitorAssignSwapChain = EvtMonitorAssignSwapChain;
    iddConfig.EvtIddCxMonitorUnassignSwapChain = EvtMonitorUnassignSwapChain;
    iddConfig.EvtIddCxMonitorSetGammaRamp = EvtMonitorSetGammaRamp;
    iddConfig.EvtIddCxDeviceIoControl = EvtDeviceIoControl;

#if IDDCX_VERSION_MINOR >= 10
    if (isIddCx110Available()) {
        iddConfig.EvtIddCxAdapterQueryTargetInfo = EvtAdapterQueryTargetInfo;
        iddConfig.EvtIddCxParseMonitorDescription2 = EvtParseMonitorDescription2;
        iddConfig.EvtIddCxMonitorQueryTargetModes2 = EvtMonitorQueryTargetModes2;
        iddConfig.EvtIddCxAdapterCommitModes2 = EvtAdapterCommitModes2;
        iddConfig.EvtIddCxMonitorSetDefaultHdrMetaData = EvtMonitorSetDefaultHdrMetaData;
    }
#endif

    NTSTATUS status = IddCxDeviceInitConfig(DeviceInit, &iddConfig);
    if (!NT_SUCCESS(status)) {
        return status;
    }

    WDF_PNPPOWER_EVENT_CALLBACKS pnpCallbacks;
    WDF_PNPPOWER_EVENT_CALLBACKS_INIT(&pnpCallbacks);
    pnpCallbacks.EvtDeviceD0Entry = EvtDeviceD0Entry;
    pnpCallbacks.EvtDeviceD0Exit = EvtDeviceD0Exit;
    WdfDeviceInitSetPnpPowerEventCallbacks(DeviceInit, &pnpCallbacks);

    // Bind monitor cleanup directly to handle close/crash via EvtFileCleanup & EvtFileClose.
    // Note: WdfDeviceInitAssignSDDLString is KMDF-only; UMDF 2 device ACLs are applied via
    // HKR,,Security in UniVdd.inf (granting Interactive Users IU read/write access).
    WDF_FILEOBJECT_CONFIG fileConfig;
    WDF_FILEOBJECT_CONFIG_INIT(
        &fileConfig,
        WDF_NO_EVENT_CALLBACK,
        EvtFileClose,
        EvtFileCleanup);
    fileConfig.FileObjectClass = static_cast<WDF_FILEOBJECT_CLASS>(
        WdfFileObjectWdfCannotUseFsContexts | WdfFileObjectCanBeOptional);
    fileConfig.AutoForwardCleanupClose = WdfUseDefault;
    WdfDeviceInitSetFileObjectConfig(DeviceInit, &fileConfig, WDF_NO_OBJECT_ATTRIBUTES);

    WDF_OBJECT_ATTRIBUTES devAttr;
    WDF_OBJECT_ATTRIBUTES_INIT_CONTEXT_TYPE(&devAttr, DeviceContext);
    devAttr.EvtCleanupCallback = EvtDeviceContextCleanup;

    WDFDEVICE device = nullptr;
    status = WdfDeviceCreate(&DeviceInit, &devAttr, &device);
    if (!NT_SUCCESS(status)) {
        return status;
    }

    auto *state = new (std::nothrow) DeviceState();
    if (!state) {
        return STATUS_INSUFFICIENT_RESOURCES;
    }
    state->wdfDevice = device;
    for (uint32_t i = 0; i < UNIVDD_MAX_MONITORS; ++i) {
        state->slots[i].connectorIndex = i;
    }
    GetDeviceContext(device)->state = state;
    registerDeviceState(state);

    status = IddCxDeviceInitialize(device);
    if (!NT_SUCCESS(status)) {
        return status;
    }

    status = WdfDeviceCreateDeviceInterface(device, &GUID_DEVINTERFACE_UNIVDD, nullptr);
    if (!NT_SUCCESS(status)) {
        return status;
    }

    return STATUS_SUCCESS;
}

} // namespace

extern "C" BOOL WINAPI DllMain(HINSTANCE instance, DWORD reason, LPVOID reserved) {
    UNREFERENCED_PARAMETER(reserved);
    if (reason == DLL_PROCESS_ATTACH) {
        DisableThreadLibraryCalls(instance);
    }
    return TRUE;
}

extern "C" NTSTATUS DriverEntry(
    _In_ PDRIVER_OBJECT DriverObject,
    _In_ PUNICODE_STRING RegistryPath) {
    WDF_OBJECT_ATTRIBUTES attributes;
    WDF_OBJECT_ATTRIBUTES_INIT(&attributes);

    WDF_DRIVER_CONFIG config;
    WDF_DRIVER_CONFIG_INIT(&config, EvtDriverDeviceAdd);

    return WdfDriverCreate(
        DriverObject,
        RegistryPath,
        &attributes,
        &config,
        WDF_NO_HANDLE);
}
