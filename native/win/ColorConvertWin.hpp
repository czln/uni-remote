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

#include <algorithm>
#include <array>
#include <atomic>
#include <cmath>
#include <cstdint>
#include <vector>

namespace ur::win {

// Pure C++20 reference color math mirroring the ColorConvertWin HLSL HDR10/P010 pipeline.
// Used directly for input-mode classification and unit-tested in WinUnitTests.
namespace hdr10 {

inline constexpr uint32_t formatToInputMode(DXGI_FORMAT fmt,
                                            DXGI_COLOR_SPACE_TYPE colorSpace) noexcept {
    if (fmt == DXGI_FORMAT_R16G16B16A16_FLOAT) return 1u;
    if (fmt == DXGI_FORMAT_R10G10B10A2_UNORM &&
        colorSpace == DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020) {
        return 2u;
    }
    return 0u;
}

inline constexpr std::array<float, 3> bt709ToBt2020(const std::array<float, 3> &rgb) noexcept {
    return {
        0.6274039f * rgb[0] + 0.3292830f * rgb[1] + 0.0433131f * rgb[2],
        0.0690973f * rgb[0] + 0.9195404f * rgb[1] + 0.0113623f * rgb[2],
        0.0163914f * rgb[0] + 0.0880133f * rgb[1] + 0.8955953f * rgb[2],
    };
}

inline constexpr std::array<float, 3> bt2020ToBt709(const std::array<float, 3> &rgb) noexcept {
    return {
         1.6604910f * rgb[0] - 0.5876411f * rgb[1] - 0.0728499f * rgb[2],
        -0.1245505f * rgb[0] + 1.1328999f * rgb[1] - 0.0083494f * rgb[2],
        -0.0181508f * rgb[0] - 0.1005789f * rgb[1] + 1.1187297f * rgb[2],
    };
}

inline float srgbToLinear(float c) noexcept {
    c = std::clamp(c, 0.0f, 1.0f);
    if (c < 0.04045f) return c / 12.92f;
    return std::pow((c + 0.055f) / 1.055f, 2.4f);
}

inline std::array<float, 3> srgbToLinear(const std::array<float, 3> &rgb) noexcept {
    return {srgbToLinear(rgb[0]), srgbToLinear(rgb[1]), srgbToLinear(rgb[2])};
}

inline float linearNormalizedToPq(float l) noexcept {
    constexpr double kM1 = 2610.0 / 16384.0;
    constexpr double kM2 = 2523.0 / 32.0;
    constexpr double kC1 = 3424.0 / 4096.0;
    constexpr double kC2 = 2413.0 / 128.0;
    constexpr double kC3 = 2392.0 / 128.0;
    const double y = std::clamp(static_cast<double>(l), 0.0, 1.0);
    if (y <= 1e-12) return 0.0f;
    const double ym1 = std::pow(y, kM1);
    const double num = kC1 + kC2 * ym1;
    const double den = 1.0 + kC3 * ym1;
    return static_cast<float>(std::clamp(std::pow(num / den, kM2), 0.0, 1.0));
}

inline std::array<float, 3> linearNormalizedToPq(const std::array<float, 3> &l) noexcept {
    return {linearNormalizedToPq(l[0]), linearNormalizedToPq(l[1]), linearNormalizedToPq(l[2])};
}

inline float pqToLinearNits(float v) noexcept {
    constexpr double kM1 = 2610.0 / 16384.0;
    constexpr double kM2 = 2523.0 / 32.0;
    constexpr double kC1 = 3424.0 / 4096.0;
    constexpr double kC2 = 2413.0 / 128.0;
    constexpr double kC3 = 2392.0 / 128.0;
    const double clamped = std::clamp(static_cast<double>(v), 0.0, 1.0);
    if (clamped <= 0.0) return 0.0f;
    const double p = std::pow(clamped, 1.0 / kM2);
    const double num = std::max(p - kC1, 0.0);
    const double den = std::max(kC2 - kC3 * p, 1e-12);
    return static_cast<float>(std::pow(num / den, 1.0 / kM1) * 10000.0);
}

inline std::array<float, 3> scRgbToPq2020(const std::array<float, 3> &scRgb) noexcept {
    // Apply BT.709 -> BT.2020 matrix BEFORE clamping negative scRGB components
    // so wide-gamut BT.2020 colors outside Rec.709 are preserved accurately.
    const auto lin2020 = bt709ToBt2020(scRgb);
    return {
        linearNormalizedToPq(std::max(lin2020[0], 0.0f) * (80.0f / 10000.0f)),
        linearNormalizedToPq(std::max(lin2020[1], 0.0f) * (80.0f / 10000.0f)),
        linearNormalizedToPq(std::max(lin2020[2], 0.0f) * (80.0f / 10000.0f)),
    };
}

inline std::array<float, 3> srgbToPq2020(const std::array<float, 3> &srgb,
                                         float sdrWhiteNits) noexcept {
    const float scale = std::max(sdrWhiteNits, 80.0f) / 10000.0f;
    const auto lin2020 = bt709ToBt2020(srgbToLinear(srgb));
    return {
        linearNormalizedToPq(std::max(lin2020[0], 0.0f) * scale),
        linearNormalizedToPq(std::max(lin2020[1], 0.0f) * scale),
        linearNormalizedToPq(std::max(lin2020[2], 0.0f) * scale),
    };
}

inline float packP010Unorm16(float v10) noexcept {
    const float q = std::round(std::clamp(v10, 0.0f, 1023.0f));
    return (q * 64.0f) / 65535.0f;
}

inline float pqRgbToP010Y(const std::array<float, 3> &rgb) noexcept {
    const float yFull = 0.2627f * rgb[0] + 0.6780f * rgb[1] + 0.0593f * rgb[2];
    const float y10 = std::clamp(64.0f + 876.0f * yFull, 64.0f, 940.0f);
    return packP010Unorm16(y10);
}

inline std::array<float, 2> pqRgbToP010UV(const std::array<float, 3> &rgb) noexcept {
    const float cbFull = -0.13963006f * rgb[0] - 0.36036994f * rgb[1] + 0.50000000f * rgb[2];
    const float crFull =  0.50000000f * rgb[0] - 0.45978570f * rgb[1] - 0.04021430f * rgb[2];
    const float cb10 = std::clamp(512.0f + 896.0f * cbFull, 64.0f, 960.0f);
    const float cr10 = std::clamp(512.0f + 896.0f * crFull, 64.0f, 960.0f);
    return {packP010Unorm16(cb10), packP010Unorm16(cr10)};
}

} // namespace hdr10

// Pure GPU D3D11 converter:
// Transforms BGRA8 (SDR), R10G10B10A2 (SDR or PQ HDR10), or R16G16B16A16_FLOAT (scRGB HDR)
// desktop textures + optional hardware cursor directly into a pooled BT.709 limited-range
// DXGI_FORMAT_NV12 texture (default SDR) or BT.2020 NCL PQ limited-range DXGI_FORMAT_P010
// texture (opt-in HDR10) on the same ID3D11Device with zero CPU pixel copies.
// Prefers a single-pass cs_5_0 compute shader writing NV12/P010 UAVs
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
              uint32_t dstWidth, uint32_t dstHeight, uint32_t poolSize = 3u,
              bool hdr10 = false);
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
    bool isHdr10() const noexcept { return hdr10_; }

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

    bool probeComputeSupport() const;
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
    bool hdr10_ = false;
    bool useCompute_ = false;

    Microsoft::WRL::ComPtr<ID3D11ComputeShader> csFull_;
    Microsoft::WRL::ComPtr<ID3D11ComputeShader> csSdrFast_;
    Microsoft::WRL::ComPtr<ID3D11ComputeShader> csSdrFast1to1_;
    Microsoft::WRL::ComPtr<ID3D11ComputeShader> csHdrFast1to1_;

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
