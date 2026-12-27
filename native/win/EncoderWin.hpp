#pragma once
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <d3d11.h>

#include <cstdint>
#include <memory>
#include <vector>

namespace ur::win {

struct EncoderConfig {
    uint32_t width = 0;
    uint32_t height = 0;
    uint32_t fps = 60;
    uint32_t bitrateKbps = 60000;
    bool hevc = true;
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
