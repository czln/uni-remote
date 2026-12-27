#pragma once
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <d3d11.h>

#include <array>
#include <cstdint>
#include <memory>
#include <vector>

namespace ur::win {

namespace hdr10 {

// ITU-T H.265 Annex D SEI payload types for static HDR10 signaling.
inline constexpr uint32_t kSeiTypeMdcv = 137u; // mastering_display_colour_volume
inline constexpr uint32_t kSeiTypeCll = 144u;  // content_light_level_info

inline constexpr uint16_t kDefaultMaxCll = 1000u;  // cd/m^2
inline constexpr uint16_t kDefaultMaxFall = 400u;  // cd/m^2
inline constexpr uint32_t kDefaultMaxMasteringLum = 10000000u; // 1000.0 cd/m^2 (0.0001 units)
inline constexpr uint32_t kDefaultMinMasteringLum = 1u;        // 0.0001 cd/m^2 (0.0001 units)

inline constexpr void writeBe16(uint8_t *dst, uint16_t v) noexcept {
    dst[0] = static_cast<uint8_t>((v >> 8u) & 0xFFu);
    dst[1] = static_cast<uint8_t>(v & 0xFFu);
}

inline constexpr void writeBe32(uint8_t *dst, uint32_t v) noexcept {
    dst[0] = static_cast<uint8_t>((v >> 24u) & 0xFFu);
    dst[1] = static_cast<uint8_t>((v >> 16u) & 0xFFu);
    dst[2] = static_cast<uint8_t>((v >> 8u) & 0xFFu);
    dst[3] = static_cast<uint8_t>(v & 0xFFu);
}

// Builds ITU-T H.265 D.2.28 Mastering Display Colour Volume (24 bytes, big-endian)
// for BT.2020 primaries (in HEVC G, B, R order), D65 white point, 1000/0.0001 nits.
inline constexpr std::array<uint8_t, 24> buildMdcvSeiPayload(
    uint32_t maxLum0001Nits = kDefaultMaxMasteringLum,
    uint32_t minLum0001Nits = kDefaultMinMasteringLum) noexcept {
    std::array<uint8_t, 24> out{};
    // HEVC display_primaries ordering: c=0 Green, c=1 Blue, c=2 Red (0.00002 units = * 50000)
    writeBe16(out.data() + 0u,  8500u);  // Gx = 0.170
    writeBe16(out.data() + 2u,  39850u); // Gy = 0.797
    writeBe16(out.data() + 4u,  6550u);  // Bx = 0.131
    writeBe16(out.data() + 6u,  2300u);  // By = 0.046
    writeBe16(out.data() + 8u,  35400u); // Rx = 0.708
    writeBe16(out.data() + 10u, 14600u); // Ry = 0.292
    writeBe16(out.data() + 12u, 15635u); // Wx = 0.3127 (D65)
    writeBe16(out.data() + 14u, 16450u); // Wy = 0.3290 (D65)
    writeBe32(out.data() + 16u, maxLum0001Nits);
    writeBe32(out.data() + 20u, minLum0001Nits);
    return out;
}

// Builds ITU-T H.265 D.2.35 Content Light Level Information (4 bytes, big-endian).
inline constexpr std::array<uint8_t, 4> buildCllSeiPayload(
    uint16_t maxCll = kDefaultMaxCll,
    uint16_t maxFall = kDefaultMaxFall) noexcept {
    std::array<uint8_t, 4> out{};
    writeBe16(out.data() + 0u, maxCll);
    writeBe16(out.data() + 2u, maxFall);
    return out;
}

} // namespace hdr10

struct EncoderConfig {
    uint32_t width = 0;
    uint32_t height = 0;
    uint32_t fps = 60;
    uint32_t bitrateKbps = 60000;
    bool hevc = true;
    bool hdr10 = false;
    uint32_t vendorId = 0; // PCI vendor ID (0x10DE = NVIDIA)
    int asyncSlots = 0;    // 0 = sync mode; 1..4 = async pipelined slots (1 = single-slot overlap, 2 = 2-slot)
};

struct FrameMeta {
    uint64_t sourceIndex = 0;
    uint64_t displayUs = 0;
    uint64_t captureUs = 0;
    uint64_t submitUs = 0;
    bool forceIdr = false;
    bool timedAdmission = false;
};

struct EncodedFrame {
    std::vector<uint8_t> annexB;
    uint64_t encodedUs = 0;
    bool isKey = false;
};

class IEncoderWin {
public:
    virtual ~IEncoderWin() = default;

    virtual bool open(ID3D11Device *device, const EncoderConfig &cfg) = 0;
    virtual bool encode(ID3D11Texture2D *nv12Tex,
                        uint64_t ptsUs,
                        bool forceIdr,
                        uint32_t targetKbps,
                        std::vector<uint8_t> &outAnnexB,
                        bool &outIsKey) = 0;
    virtual bool setBitrate(uint32_t kbps) = 0;
    virtual void close() = 0;
    virtual const char *backendName() const noexcept = 0;

    // Async pipelining interface (implemented by NVENC when async encode is supported;
    // falls back cleanly to synchronous encode() on Media Foundation or legacy GPUs).
    virtual bool isAsync() const { return false; }
    virtual int maxInflight() const { return 1; }
    virtual bool hasFreeSlot() const { return true; }
    virtual bool submitAsync(ID3D11Texture2D * /*nv12Tex*/,
                             int /*poolSlot*/,
                             uint64_t /*timestampUs*/,
                             bool /*forceIdr*/,
                             const FrameMeta & /*meta*/) {
        return false;
    }
    virtual bool popEncoded(EncodedFrame & /*out*/,
                            int &releasedPoolSlot,
                            FrameMeta & /*meta*/,
                            uint32_t /*timeoutMs*/) {
        releasedPoolSlot = -1;
        return false;
    }
    virtual void abortAsync() {}

    // Optional out-of-band Annex-B sequence header (e.g. MF_MT_MPEG_SEQUENCE_HEADER)
    // so callers can seed HevcParamSetCache before annexBToHvcc().
    virtual const std::vector<uint8_t> &sequenceHeaderAnnexB() const noexcept {
        static const std::vector<uint8_t> empty;
        return empty;
    }
};

// Creates and initializes the best available hardware HEVC encoder on `device`:
// 1. NVENC (direct nvEncodeAPI64.dll zero-copy D3D11 NV12) on NVIDIA adapters.
// 2. Media Foundation Hardware HEVC MFT (zero-copy IMFDXGIDeviceManager) fallback.
std::unique_ptr<IEncoderWin> createEncoderWin(ID3D11Device *device, const EncoderConfig &cfg);

} // namespace ur::win
