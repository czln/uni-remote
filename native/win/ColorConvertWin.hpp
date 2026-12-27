#pragma once
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <d3d11.h>
#include <dxgi1_6.h>
#include <wrl/client.h>

#include "CaptureWin.hpp"

#include <atomic>
#include <cstdint>
#include <vector>

namespace ur::win {

// Pure GPU D3D11 converter:
// Transforms BGRA8 (SDR), R10G10B10A2 (SDR or PQ HDR10), or R16G16B16A16_FLOAT (scRGB HDR)
// desktop textures + optional hardware cursor directly into a pooled BT.709 limited-range
// DXGI_FORMAT_NV12 texture on the same ID3D11Device with zero CPU pixel copies.
// Prefers a single-pass cs_5_0 compute shader writing R8_UNORM + R8G8_UNORM NV12 UAVs
// and automatically falls back to a 2-pass RTV pixel shader pipeline if unsupported.
class ColorConvertWin final {
public:
    static constexpr uint32_t kMaxPoolSize = 8u;

    struct AcquiredSurface {
        ID3D11Texture2D *texture = nullptr;
        int slot = -1;
    };

    ColorConvertWin() = default;
    ~ColorConvertWin();

    ColorConvertWin(const ColorConvertWin &) = delete;
    ColorConvertWin &operator=(const ColorConvertWin &) = delete;

    bool init(ID3D11Device *device, ID3D11DeviceContext *context,
              uint32_t dstWidth, uint32_t dstHeight, uint32_t poolSize = 3u);
    void shutdown();

    // Clears cached source SRV/texture references (e.g. after capture reinitialization).
    void resetSourceCache() noexcept;

    // Sync path: renders `frame` into the next non-busy pooled NV12 slot without pinning it.
    // The returned texture stays valid until poolSize subsequent calls or shutdown().
    ID3D11Texture2D *convert(const CapturedFrame &frame);

    // Async path: acquires a free non-busy NV12 pool slot, marks it in-use, runs GPU
    // conversion, and returns {texture, slot}. Returns {nullptr, -1} if all slots are
    // currently held or if conversion fails (slot is automatically released on failure).
    AcquiredSurface convertAcquire(const CapturedFrame &frame);

    // Releases a slot acquired via convertAcquire(). Thread-safe (lock-free atomic bitmask);
    // safe to call from encodeOutThread_ after nvEncUnmapInputResource or captureThread_.
    // No-op if slot < 0 or out of range.
    void releaseSlot(int slot) noexcept;

    bool hasFreeSlot() const noexcept;
    bool usingCompute() const noexcept { return useCompute_; }

    uint32_t dstWidth() const noexcept { return dstWidth_; }
    uint32_t dstHeight() const noexcept { return dstHeight_; }
    uint32_t poolSize() const noexcept { return poolCount_.load(std::memory_order_acquire); }

private:
    struct ConvertParamsCB {
        float srcSize[2];
        float dstSize[2];
        float invDstSize[2];
        uint32_t uvSize[2];
        uint32_t inputMode;    // 0=SDR, 1=scRGB FP16 HDR, 2=PQ R10G10B10A2 HDR10
        uint32_t rotation;     // 0=identity, 1=90, 2=180, 3=270
        float sdrWhiteScale;   // sdrWhiteNits / 80.0
        float sdrWhiteNits;    // e.g. 240.0
        float cursorRect[4];   // x, y, w, h in source desktop pixels
        uint32_t cursorMode;   // 0=none, 1=color, 2=monochrome, 3=masked_color
        uint32_t is1to1;       // 1 when source texture and frame dims == dst dims
        uint32_t pad[2];
    };
    static_assert(sizeof(ConvertParamsCB) == 80u);
    static_assert((sizeof(ConvertParamsCB) % 16u) == 0u);
    static_assert(kMaxPoolSize <= 32u);

    struct Nv12Slot {
        Microsoft::WRL::ComPtr<ID3D11Texture2D> texture;
        Microsoft::WRL::ComPtr<ID3D11UnorderedAccessView> yUav;
        Microsoft::WRL::ComPtr<ID3D11UnorderedAccessView> uvUav;
        Microsoft::WRL::ComPtr<ID3D11RenderTargetView> yRtv;
        Microsoft::WRL::ComPtr<ID3D11RenderTargetView> uvRtv;
    };

    bool probeComputeNv12Support() const;
    bool compileComputeShaders();
    bool compileRtvShaders();
    bool createRtvPipelineStates();
    bool createPool(uint32_t poolSize, bool computeMode);
    ID3D11ShaderResourceView *getOrCreateSrcSrv(ID3D11Texture2D *srcTex);
    int acquireFreeSlot() noexcept;
    bool uploadParamsIfDirty(const ConvertParamsCB &cb);
    bool convertIntoSlot(const CapturedFrame &frame, uint32_t slotIdx);
    void dispatchCompute(const Nv12Slot &slot, ID3D11ShaderResourceView *srcSrv,
                         ID3D11ShaderResourceView *cursorSrv, bool fastSdr, bool fast1to1);
    void drawRtv(const Nv12Slot &slot, ID3D11ShaderResourceView *srcSrv,
                 ID3D11ShaderResourceView *cursorSrv, bool fastSdr);

    Microsoft::WRL::ComPtr<ID3D11Device> device_;
    Microsoft::WRL::ComPtr<ID3D11DeviceContext> context_;
    uint32_t dstWidth_ = 0;
    uint32_t dstHeight_ = 0;
    bool useCompute_ = false;

    Microsoft::WRL::ComPtr<ID3D11ComputeShader> csFull_;
    Microsoft::WRL::ComPtr<ID3D11ComputeShader> csSdrFast_;
    Microsoft::WRL::ComPtr<ID3D11ComputeShader> csSdrFast1to1_;

    Microsoft::WRL::ComPtr<ID3D11VertexShader> vs_;
    Microsoft::WRL::ComPtr<ID3D11PixelShader> psY_;
    Microsoft::WRL::ComPtr<ID3D11PixelShader> psUV_;
    Microsoft::WRL::ComPtr<ID3D11PixelShader> psYSdrFast_;
    Microsoft::WRL::ComPtr<ID3D11PixelShader> psUVSdrFast_;

    Microsoft::WRL::ComPtr<ID3D11Buffer> constBuf_;
    Microsoft::WRL::ComPtr<ID3D11SamplerState> linearSampler_;
    Microsoft::WRL::ComPtr<ID3D11SamplerState> pointSampler_;
    Microsoft::WRL::ComPtr<ID3D11RasterizerState> rastState_;
    Microsoft::WRL::ComPtr<ID3D11BlendState> blendState_;
    Microsoft::WRL::ComPtr<ID3D11DepthStencilState> depthState_;

    ConvertParamsCB lastCb_{};
    bool hasLastCb_ = false;

    Microsoft::WRL::ComPtr<ID3D11Texture2D> cachedSrcTex_;
    uint32_t cachedSrcW_ = 0;
    uint32_t cachedSrcH_ = 0;
    DXGI_FORMAT cachedSrcFormat_ = DXGI_FORMAT_UNKNOWN;
    Microsoft::WRL::ComPtr<ID3D11ShaderResourceView> cachedSrcSrv_;

    std::vector<Nv12Slot> pool_;
    std::atomic<uint32_t> poolCount_{0u};
    std::atomic<uint32_t> busyMask_{0u};
    uint32_t nextSlot_ = 0;
};

} // namespace ur::win
