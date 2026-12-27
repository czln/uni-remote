#pragma once
#include "EncoderWin.hpp"
#include "nvEncodeAPI.h"

#include <wrl/client.h>
#include <condition_variable>
#include <mutex>
#include <unordered_map>
#include <vector>

namespace ur::win {

class EncoderNvenc final : public IEncoderWin {
public:
    EncoderNvenc() = default;
    ~EncoderNvenc() override;

    bool open(ID3D11Device *device, const EncoderConfig &cfg) override;
    bool encode(ID3D11Texture2D *nv12Tex,
                uint64_t ptsUs,
                bool forceIdr,
                uint32_t targetKbps,
                std::vector<uint8_t> &outAnnexB,
                bool &outIsKey) override;
    bool setBitrate(uint32_t kbps) override;
    void close() override;
    const char *backendName() const noexcept override { return "nvenc"; }

    bool isAsync() const override { return isAsync_; }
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

private:
    struct AsyncSlot {
        NV_ENC_OUTPUT_PTR bitstreamBuf = nullptr;
        HANDLE event = nullptr;
        bool eventRegistered = false;

        // Valid only while in-flight in NVENC (between submitAsync and popEncoded).
        NV_ENC_INPUT_PTR mappedRes = nullptr;
        int poolSlot = -1;
        FrameMeta meta{};
    };

    NV_ENC_REGISTERED_PTR getOrRegisterTextureLocked(ID3D11Texture2D *tex);
    void applyRateControlLocked(uint32_t kbps);
    bool setBitrateLocked(uint32_t kbps);

    HMODULE module_ = nullptr;
    NV_ENCODE_API_FUNCTION_LIST fn_{};
    void *encoder_ = nullptr;
    Microsoft::WRL::ComPtr<ID3D11Device> device_;

    EncoderConfig cfg_{};
    uint32_t currentKbps_ = 0;
    uint32_t frameIdx_ = 0;
    bool useCbr_ = false;
    bool isAsync_ = false;
    int maxInflight_ = 1;

    NV_ENC_CONFIG encConfig_{};
    NV_ENC_INITIALIZE_PARAMS initParams_{};
    NV_ENC_OUTPUT_PTR bitstreamBuf_ = nullptr;

    // Serializes all NvEncodeAPI calls and registered_ map access.
    // NEVER held while waiting on async completion events or queueCv_.
    mutable std::mutex nvencApiMu_;
    std::unordered_map<ID3D11Texture2D *, NV_ENC_REGISTERED_PTR> registered_;

    // Protects FIFO ring indices (head_, tail_, inflight_, aborted_) and per-slot
    // in-flight metadata. Never acquires nvencApiMu_ while held.
    mutable std::mutex queueMu_;
    std::condition_variable queueCv_;
    std::vector<AsyncSlot> slots_;
    size_t head_ = 0;
    size_t tail_ = 0;
    size_t inflight_ = 0;
    bool aborted_ = false;
    HANDLE abortEvent_ = nullptr;
};

} // namespace ur::win
