#pragma once
#include "AmfAbi.hpp"
#include "EncoderWin.hpp"
#include "HevcBitstream.hpp"

#include <wrl/client.h>
#include <atomic>
#include <condition_variable>
#include <deque>
#include <mutex>
#include <vector>

namespace ur::win {

// Native zero-copy async AMD AMF HEVC hardware encoder (dynamic amfrt64.dll,
// zero static imports, zero external SDK headers).
class EncoderAmf final : public IEncoderWin {
public:
    EncoderAmf() = default;
    ~EncoderAmf() override;

    bool open(ID3D11Device *device, const EncoderConfig &cfg) override;
    bool encode(ID3D11Texture2D *nv12Tex,
                uint64_t ptsUs,
                bool forceIdr,
                uint32_t targetKbps,
                std::vector<uint8_t> &outAnnexB,
                bool &outIsKey) override;
    bool setBitrate(uint32_t kbps) override;
    void close() override;
    const char *backendName() const noexcept override { return "amf"; }

    bool isAsync() const override { return maxInflight_ > 0; }
    int maxInflight() const override { return maxInflight_ > 0 ? maxInflight_ : 1; }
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
    struct InflightSlot {
        amf::AmfPtr<amf::AMFSurface> surface;
        int poolSlot = -1;
        FrameMeta meta{};
        uint64_t submitUs = 0;
    };

    bool applyBitrateLocked(uint32_t kbps);
    bool setBitrateLocked(uint32_t kbps);
    void queryExtradataLocked();
    bool extractOutputBuffer(amf::AMFData *outData,
                             std::vector<uint8_t> &outAnnexB,
                             bool &outIsKey);
    void ensureKeyframeParamSets(std::vector<uint8_t> &annexB, bool &outIsKey);

    HMODULE module_ = nullptr;
    amf::AMFFactory *factory_ = nullptr;
    amf::AmfPtr<amf::AMFContext> context_;
    amf::AmfPtr<amf::AMFComponent> encoder_;
    bool encoderInitialized_ = false;

    Microsoft::WRL::ComPtr<ID3D11Device> device_;
    Microsoft::WRL::ComPtr<ID3D11DeviceContext> immediateContext_;

    EncoderConfig cfg_{};
    uint32_t currentKbps_ = 0;
    bool useCbr_ = false;
    bool firstFrame_ = true;
    int maxInflight_ = 0;

    HevcParamSetCache paramSets_;
    std::vector<uint8_t> seqHeaderAnnexB_;

    // Guards SubmitInput, setBitrate, sync encode, and close.
    // NEVER held across QueryOutput or queueCv_ waits!
    mutable std::mutex apiMu_;

    // Guards inflight_ FIFO and aborted_ state.
    // Disjoint from apiMu_ (never nested inside or around apiMu_ waits).
    mutable std::mutex queueMu_;
    std::condition_variable queueCv_;
    std::deque<InflightSlot> inflight_;
    std::atomic<bool> aborted_{false};
};

} // namespace ur::win
