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

#include <deque>
#include <memory>
#include <mutex>
#include <vector>

namespace ur::win {

// Media Foundation Hardware HEVC MFT encoder (zero-copy IMFDXGIDeviceManager).
// Primary hardware encoder on Intel QSV and fallback on AMD/NVIDIA when native
// AMF/NVENC runtimes are unavailable. Supports event-driven BeginGetEvent async
// pipelining (1-2 inflight slots) as well as synchronous encode().
class EncoderMf final : public IEncoderWin {
public:
    EncoderMf() = default;
    ~EncoderMf() override;

    EncoderMf(const EncoderMf &) = delete;
    EncoderMf &operator=(const EncoderMf &) = delete;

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

    bool isAsync() const override { return isAsyncPipeline_; }
    int maxInflight() const override { return maxInflight_; }
    bool hasFreeSlot() const override;
    bool submitAsync(ID3D11Texture2D *nv12Tex,
                     int poolSlot,
                     uint64_t timestampUs,
                     bool forceIdr,
                     const FrameMeta &meta) override;
    EncodeOutput popEncoded(EncodedFrame &out,
                            int &releasedPoolSlot,
                            FrameMeta &meta,
                            uint32_t timeoutMs) override;
    void abortAsync() override;

    const std::vector<uint8_t> &sequenceHeaderAnnexB() const noexcept override {
        return seqHeaderAnnexB_;
    }

private:
    using EventState = MfEncoderEvents;
    class EventCallback;

    struct InflightSlot {
        Microsoft::WRL::ComPtr<IMFSample> sample;
        int poolSlot = -1;
        FrameMeta meta{};
    };

    enum class DrainResult : uint8_t {
        Frame = 0,
        NeedMoreInput = 1,
        Error = 2,
    };

    bool configureTransform(IMFActivate *activate, ID3D11Device *device, const EncoderConfig &cfg);
    void applyCodecApiPropsLocked(ICodecAPI *api, uint32_t kbps, uint32_t fps) const;
    bool setBitrateLocked(uint32_t kbps);
    bool ensureReusableOutSampleLocked();
    bool createInputSample(ID3D11Texture2D *nv12Tex,
                           uint64_t ptsUs,
                           Microsoft::WRL::ComPtr<IMFSample> &outSample) const;
    DrainResult drainOneOutputLocked(std::vector<uint8_t> &outAnnexB, bool &outIsKey);
    bool encodeAsyncSyncPath(IMFSample *inSample,
                             bool forceIdr,
                             std::vector<uint8_t> &outAnnexB,
                             bool &outIsKey);
    void extractSequenceHeaderLocked(IMFMediaType *type);
    void ensureKeyframeParamSets(std::vector<uint8_t> &annexB, bool &outIsKey);

    bool mfStarted_ = false;
    bool isAsyncMft_ = false;
    bool isAsyncPipeline_ = false;
    int maxInflight_ = 1;
    bool outputProvidesSamples_ = false;
    DWORD outputBufSize_ = 0;
    bool useCbr_ = false;
    EncoderConfig cfg_{};
    uint32_t currentKbps_ = 0;
    HevcParamSetCache paramSets_;
    std::vector<uint8_t> seqHeaderAnnexB_;

    // Serializes short non-blocking MFT/CodecAPI calls (SetValue, ProcessInput,
    // ProcessOutput, GetOutputCurrentType). NEVER held while waiting on CV.
    mutable std::mutex apiMu_;

    Microsoft::WRL::ComPtr<ID3D11Device> device_;
    Microsoft::WRL::ComPtr<ID3D11DeviceContext> deviceContext_;
    Microsoft::WRL::ComPtr<IMFDXGIDeviceManager> dxgiManager_;
    UINT dxgiResetToken_ = 0;
    Microsoft::WRL::ComPtr<IMFActivate> activate_;
    Microsoft::WRL::ComPtr<IMFTransform> mft_;
    Microsoft::WRL::ComPtr<ICodecAPI> codecApi_;
    Microsoft::WRL::ComPtr<IMFMediaEventGenerator> eventGen_;

    // Reusable output sample/buffer when !outputProvidesSamples_.
    Microsoft::WRL::ComPtr<IMFSample> reusableOutSample_;
    Microsoft::WRL::ComPtr<IMFMediaBuffer> reusableOutBuf_;

    // Shared event state & async BeginGetEvent callback (only active when isAsyncMft_).
    std::shared_ptr<EventState> eventState_;
    EventCallback *eventCb_ = nullptr;
    std::deque<InflightSlot> inflight_;
};

} // namespace ur::win
