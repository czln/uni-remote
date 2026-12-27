#pragma once
#include "EncoderWin.hpp"
#include "HevcBitstream.hpp"

#include <objbase.h>
#include <strmif.h>
#include <codecapi.h>
#include <mfapi.h>
#include <mfidl.h>
#include <mftransform.h>
#include <wrl/client.h>

namespace ur::win {

// Media Foundation Hardware HEVC MFT fallback encoder (zero-copy IMFDXGIDeviceManager).
// Automatically selected on AMD/Intel GPUs or if nvEncodeAPI64.dll is unavailable.
class EncoderMf final : public IEncoderWin {
public:
    EncoderMf() = default;
    ~EncoderMf() override;

    bool open(ID3D11Device *device, const EncoderConfig &cfg) override;
    bool encode(ID3D11Texture2D *nv12Tex,
                uint64_t ptsUs,
                bool forceIdr,
                uint32_t targetKbps,
                std::vector<uint8_t> &outAnnexB,
                bool &outIsKey) override;
    bool setBitrate(uint32_t kbps) override;
    void close() override;
    const char *backendName() const noexcept override { return "mf-hw-hevc"; }
    const std::vector<uint8_t> &sequenceHeaderAnnexB() const noexcept override {
        return seqHeaderAnnexB_;
    }

private:
    bool configureTransform(IMFActivate *activate, ID3D11Device *device, const EncoderConfig &cfg);
    bool drainSyncOutput(std::vector<uint8_t> &outAnnexB, bool &outIsKey);
    bool encodeAsync(IMFSample *inSample, std::vector<uint8_t> &outAnnexB, bool &outIsKey);
    void extractSequenceHeader(IMFMediaType *type);
    void ensureKeyframeParamSets(std::vector<uint8_t> &annexB, bool &outIsKey);

    bool mfStarted_ = false;
    bool isAsync_ = false;
    bool outputProvidesSamples_ = false;
    DWORD outputBufSize_ = 0;
    uint32_t pendingInputRequests_ = 0;
    EncoderConfig cfg_{};
    uint32_t currentKbps_ = 0;
    HevcParamSetCache paramSets_;
    std::vector<uint8_t> seqHeaderAnnexB_;

    Microsoft::WRL::ComPtr<ID3D11Device> device_;
    Microsoft::WRL::ComPtr<IMFDXGIDeviceManager> dxgiManager_;
    UINT dxgiResetToken_ = 0;
    Microsoft::WRL::ComPtr<IMFTransform> mft_;
    Microsoft::WRL::ComPtr<ICodecAPI> codecApi_;
    Microsoft::WRL::ComPtr<IMFMediaEventGenerator> eventGen_;
};

} // namespace ur::win
