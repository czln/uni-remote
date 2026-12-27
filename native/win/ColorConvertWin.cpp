#include "ColorConvertWin.hpp"

#include <d3dcompiler.h>
#include <algorithm>
#include <cmath>
#include <cstddef>
#include <cstring>

using Microsoft::WRL::ComPtr;

namespace ur::win {

namespace {

constexpr const char kShaderSource[] = R"HLSL(
cbuffer ConvertParams : register(b0) {
    float2 srcSize;
    float2 dstSize;
    float2 invDstSize;
    uint2  uvSize;
    uint   inputMode;
    uint   rotation;
    float  sdrWhiteScale;
    float  sdrWhiteNits;
    float4 cursorRect;
    uint   cursorMode;
    uint   is1to1;
    uint2  _pad;
};

Texture2D<float4> srcTex    : register(t0);
#if !defined(UR_SDR_FAST) || (UR_SDR_FAST == 0)
Texture2D<float4> cursorTex : register(t1);
#endif
#if !defined(UR_FAST_1TO1) || (UR_FAST_1TO1 == 0)
SamplerState linearSampler  : register(s0);
#endif
#if !defined(UR_SDR_FAST) || (UR_SDR_FAST == 0)
SamplerState pointSampler   : register(s1);
#endif

// ITU-R BT.709 limited-range (video range: Y in [16..235], Cb/Cr in [16..240]).
float rgbToY(float3 rgb) {
    float yFull = dot(rgb, float3(0.2126, 0.7152, 0.0722));
    return saturate((16.0 + 219.0 * yFull) / 255.0);
}

float2 rgbToUV(float3 rgb) {
    float cbFull = dot(rgb, float3(-0.1145721, -0.3854279,  0.5000000));
    float crFull = dot(rgb, float3( 0.5000000, -0.4541529, -0.0458471));
    float cb = (128.0 + 224.0 * cbFull) / 255.0;
    float cr = (128.0 + 224.0 * crFull) / 255.0;
    return float2(saturate(cb), saturate(cr));
}

#if !defined(UR_SDR_FAST) || (UR_SDR_FAST == 0)
float2 applyRotation(float2 uv) {
    if (rotation == 1u) return float2(uv.y, 1.0 - uv.x);
    if (rotation == 2u) return float2(1.0 - uv.x, 1.0 - uv.y);
    if (rotation == 3u) return float2(1.0 - uv.y, uv.x);
    return uv;
}

float3 pqToLinearNits(float3 v) {
    const float m1 = 2610.0 / 16384.0;
    const float m2 = 2523.0 / 32.0;
    const float c1 = 3424.0 / 4096.0;
    const float c2 = 2413.0 / 128.0;
    const float c3 = 2392.0 / 128.0;
    float3 p = pow(max(saturate(v), 1e-6), 1.0 / m2);
    float3 num = max(p - c1, 0.0);
    float3 den = max(c2 - c3 * p, 1e-6);
    return pow(num / den, 1.0 / m1) * 10000.0;
}

float3 toneMapLinear(float3 rgb) {
    rgb = max(rgb, 0.0);
    // Luminance-preserving C1 soft shoulder above 0.90:
    // Preserves SDR desktop [0, 0.90] identically, keeps SDR white crisp (~0.978 sRGB),
    // and smoothly compresses >1.0 HDR highlights without hard clipping or hue shift.
    float luma = dot(rgb, float3(0.2126, 0.7152, 0.0722));
    if (luma > 0.90) {
        float over = luma - 0.90;
        float mapped = 0.90 + 0.10 * (over / (over + 0.10));
        rgb *= (mapped / luma);
    }
    return saturate(rgb);
}

float3 linearToSrgb(float3 c) {
    c = saturate(c);
    float3 lo = c * 12.92;
    float3 hi = 1.055 * pow(max(c, 1e-6), 1.0 / 2.4) - 0.055;
    return lerp(lo, hi, step(0.0031308, c));
}

float3 sampleDisplaySrgb(float2 uv) {
    float2 sampleUv = applyRotation(uv);
    float3 rgb = srcTex.SampleLevel(linearSampler, sampleUv, 0.0).rgb;

    if (inputMode == 1u) {
        // scRGB FP16 linear: (1.0 = 80 nits), normalize by Windows SDR white level.
        float scale = max(sdrWhiteScale, 1.0);
        rgb = linearToSrgb(toneMapLinear(rgb / scale));
    } else if (inputMode == 2u) {
        // ST.2084 PQ BT.2020 -> linear BT.709 -> SDR-white normalized -> sRGB.
        float3 nits2020 = pqToLinearNits(rgb);
        static const float3x3 BT2020_TO_BT709 = float3x3(
             1.6604910, -0.5876411, -0.0728499,
            -0.1245505,  1.1328999, -0.0083494,
            -0.0181508, -0.1005789,  1.1187297
        );
        float3 linear709 = mul(BT2020_TO_BT709, nits2020) / max(sdrWhiteNits, 80.0);
        rgb = linearToSrgb(toneMapLinear(linear709));
    } else {
        rgb = saturate(rgb);
    }

    if (cursorMode != 0u) {
        float2 px = uv * srcSize;
        float2 cuv = (px - cursorRect.xy) / max(cursorRect.zw, float2(1.0, 1.0));
        if (all(cuv >= 0.0) && all(cuv < 1.0)) {
            float4 cur = cursorTex.SampleLevel(pointSampler, cuv, 0.0);
            if (cursorMode == 1u) {
                rgb = lerp(rgb, cur.rgb, cur.a);
            } else if (cursorMode == 2u) {
                if (cur.a > 0.75) {
                    rgb = cur.rgb;
                } else if (cur.a > 0.25) {
                    rgb = 1.0 - rgb;
                }
            } else if (cursorMode == 3u) {
                if (cur.a < 0.5) {
                    rgb = cur.rgb;
                } else {
                    uint3 a = uint3(round(saturate(rgb) * 255.0));
                    uint3 b = uint3(round(saturate(cur.rgb) * 255.0));
                    rgb = float3(a ^ b) / 255.0;
                }
            }
        }
    }

    return rgb;
}
#endif

#if defined(UR_COMPUTE) && (UR_COMPUTE != 0)
RWTexture2D<unorm float>  outY  : register(u0);
RWTexture2D<unorm float2> outUV : register(u1);

[numthreads(16, 16, 1)]
void csMain(uint3 dtid : SV_DispatchThreadID) {
    uint2 uvCoord = dtid.xy;
    if (uvCoord.x >= uvSize.x || uvCoord.y >= uvSize.y) {
        return;
    }

    uint2 base = uvCoord * 2u;
    uint2 p00 = base;
    uint2 p10 = base + uint2(1u, 0u);
    uint2 p01 = base + uint2(0u, 1u);
    uint2 p11 = base + uint2(1u, 1u);

#if defined(UR_SDR_FAST) && (UR_SDR_FAST != 0)
#if defined(UR_FAST_1TO1) && (UR_FAST_1TO1 != 0)
    float3 c00 = saturate(srcTex.Load(int3(int2(p00), 0)).rgb);
    float3 c10 = saturate(srcTex.Load(int3(int2(p10), 0)).rgb);
    float3 c01 = saturate(srcTex.Load(int3(int2(p01), 0)).rgb);
    float3 c11 = saturate(srcTex.Load(int3(int2(p11), 0)).rgb);
#else
    float2 uv00 = (float2(p00) + 0.5) * invDstSize;
    float2 uv10 = (float2(p10) + 0.5) * invDstSize;
    float2 uv01 = (float2(p01) + 0.5) * invDstSize;
    float2 uv11 = (float2(p11) + 0.5) * invDstSize;
    float3 c00 = saturate(srcTex.SampleLevel(linearSampler, uv00, 0.0).rgb);
    float3 c10 = saturate(srcTex.SampleLevel(linearSampler, uv10, 0.0).rgb);
    float3 c01 = saturate(srcTex.SampleLevel(linearSampler, uv01, 0.0).rgb);
    float3 c11 = saturate(srcTex.SampleLevel(linearSampler, uv11, 0.0).rgb);
#endif
#else
    float2 uv00 = (float2(p00) + 0.5) * invDstSize;
    float2 uv10 = (float2(p10) + 0.5) * invDstSize;
    float2 uv01 = (float2(p01) + 0.5) * invDstSize;
    float2 uv11 = (float2(p11) + 0.5) * invDstSize;
    float3 c00 = sampleDisplaySrgb(uv00);
    float3 c10 = sampleDisplaySrgb(uv10);
    float3 c01 = sampleDisplaySrgb(uv01);
    float3 c11 = sampleDisplaySrgb(uv11);
#endif

    outY[p00] = rgbToY(c00);
    outY[p10] = rgbToY(c10);
    outY[p01] = rgbToY(c01);
    outY[p11] = rgbToY(c11);

    float3 rgbAvg = 0.25 * (c00 + c10 + c01 + c11);
    outUV[uvCoord] = rgbToUV(rgbAvg);
}
#else
struct VSOut {
    float4 pos : SV_Position;
    float2 uv  : TEXCOORD0;
};

VSOut vsMain(uint id : SV_VertexID) {
    VSOut o;
    o.uv = float2((id << 1) & 2, id & 2);
    o.pos = float4(o.uv * float2(2.0, -2.0) + float2(-1.0, 1.0), 0.0, 1.0);
    return o;
}

float psY(VSOut inp) : SV_Target {
#if defined(UR_SDR_FAST) && (UR_SDR_FAST != 0)
    float3 rgb = saturate(srcTex.SampleLevel(linearSampler, inp.uv, 0.0).rgb);
#else
    float3 rgb = sampleDisplaySrgb(inp.uv);
#endif
    return rgbToY(rgb);
}

float2 psUV(VSOut inp) : SV_Target {
#if defined(UR_SDR_FAST) && (UR_SDR_FAST != 0)
    float3 rgb;
    if (is1to1 != 0u) {
        rgb = saturate(srcTex.SampleLevel(linearSampler, inp.uv, 0.0).rgb);
    } else {
        float2 halfTexel = 0.5 * invDstSize;
        float3 c00 = saturate(srcTex.SampleLevel(linearSampler, inp.uv + float2(-halfTexel.x, -halfTexel.y), 0.0).rgb);
        float3 c10 = saturate(srcTex.SampleLevel(linearSampler, inp.uv + float2( halfTexel.x, -halfTexel.y), 0.0).rgb);
        float3 c01 = saturate(srcTex.SampleLevel(linearSampler, inp.uv + float2(-halfTexel.x,  halfTexel.y), 0.0).rgb);
        float3 c11 = saturate(srcTex.SampleLevel(linearSampler, inp.uv + float2( halfTexel.x,  halfTexel.y), 0.0).rgb);
        rgb = 0.25 * (c00 + c10 + c01 + c11);
    }
    return rgbToUV(rgb);
#else
    float3 rgb;
    if (inputMode == 0u && cursorMode == 0u && rotation == 0u && is1to1 != 0u) {
        rgb = saturate(srcTex.SampleLevel(linearSampler, inp.uv, 0.0).rgb);
    } else {
        float2 halfTexel = 0.5 * invDstSize;
        float3 c00 = sampleDisplaySrgb(inp.uv + float2(-halfTexel.x, -halfTexel.y));
        float3 c10 = sampleDisplaySrgb(inp.uv + float2( halfTexel.x, -halfTexel.y));
        float3 c01 = sampleDisplaySrgb(inp.uv + float2(-halfTexel.x,  halfTexel.y));
        float3 c11 = sampleDisplaySrgb(inp.uv + float2( halfTexel.x,  halfTexel.y));
        rgb = 0.25 * (c00 + c10 + c01 + c11);
    }
    return rgbToUV(rgb);
#endif
}
#endif
)HLSL";

constexpr const char kHdr10ShaderSource[] = R"HLSL(
cbuffer ConvertParams : register(b0) {
    float2 srcSize;
    float2 dstSize;
    float2 invDstSize;
    uint2  uvSize;
    uint   inputMode;
    uint   rotation;
    float  sdrWhiteScale;
    float  sdrWhiteNits;
    float4 cursorRect;
    uint   cursorMode;
    uint   is1to1;
    uint2  _pad;
};

Texture2D<float4> srcTex    : register(t0);
#if !defined(UR_HDR_FAST_1TO1) || (UR_HDR_FAST_1TO1 == 0)
Texture2D<float4> cursorTex : register(t1);
SamplerState linearSampler  : register(s0);
SamplerState pointSampler   : register(s1);
#endif

static const float3x3 BT709_TO_BT2020 = float3x3(
    0.6274039, 0.3292830, 0.0433131,
    0.0690973, 0.9195404, 0.0113623,
    0.0163914, 0.0880133, 0.8955953
);

float3 srgbToLinear(float3 c) {
    c = saturate(c);
    float3 lo = c / 12.92;
    float3 hi = pow(max((c + 0.055) / 1.055, 1e-6), 2.4);
    return lerp(lo, hi, step(0.04045, c));
}

float3 linearNormalizedToPq(float3 l) {
    const float m1 = 2610.0 / 16384.0;
    const float m2 = 2523.0 / 32.0;
    const float c1 = 3424.0 / 4096.0;
    const float c2 = 2413.0 / 128.0;
    const float c3 = 2392.0 / 128.0;
    float3 y = saturate(l);
    float3 ym1 = pow(max(y, 1e-12), m1);
    float3 num = c1 + c2 * ym1;
    float3 den = 1.0 + c3 * ym1;
    float3 pq = saturate(pow(max(num / den, 1e-6), m2));
    return lerp(float3(0.0, 0.0, 0.0), pq, step(1e-12, y));
}

float3 srgbToPq2020(float3 srgb) {
    float3 lin2020 = max(mul(BT709_TO_BT2020, srgbToLinear(srgb)), 0.0);
    float scale = max(sdrWhiteNits, 80.0) / 10000.0;
    return linearNormalizedToPq(lin2020 * scale);
}

float3 inputRgbToPq2020(float3 rgb) {
    if (inputMode == 1u) {
        // scRGB FP16 linear (1.0 = 80 nits): apply BT.709 -> BT.2020 matrix BEFORE
        // clamping negative components to preserve wide-gamut scRGB colors, then
        // scale by 80 / 10000 without tone-mapping to preserve DWM HDR + SDR white calibration.
        float3 lin2020 = mul(BT709_TO_BT2020, rgb);
        return linearNormalizedToPq(max(lin2020, 0.0) * (80.0 / 10000.0));
    }
    if (inputMode == 2u) {
        // R10G10B10A2_UNORM + G2084_NONE_P2020: direct PQ passthrough (zero double EOTF/OETF).
        return saturate(rgb);
    }
    // inputMode == 0: B8G8R8A8_UNORM GDI Frame-1 fallback or SDR surface.
    return srgbToPq2020(rgb);
}

// ITU-R BT.2020 NCL limited-range 10-bit (Y in [64..940], Cb/Cr in [64..960])
// packed into MSB-aligned P010 UNORM16: (round(v10) * 64.0) / 65535.0.
float pqRgbToP010Y(float3 rgb) {
    float yFull = dot(rgb, float3(0.2627, 0.6780, 0.0593));
    float y10 = round(clamp(64.0 + 876.0 * yFull, 64.0, 940.0));
    return (y10 * 64.0) / 65535.0;
}

float2 pqRgbToP010UV(float3 rgb) {
    float cbFull = dot(rgb, float3(-0.13963006, -0.36036994,  0.50000000));
    float crFull = dot(rgb, float3( 0.50000000, -0.45978570, -0.04021430));
    float cb10 = round(clamp(512.0 + 896.0 * cbFull, 64.0, 960.0));
    float cr10 = round(clamp(512.0 + 896.0 * crFull, 64.0, 960.0));
    return float2((cb10 * 64.0) / 65535.0, (cr10 * 64.0) / 65535.0);
}

#if !defined(UR_HDR_FAST_1TO1) || (UR_HDR_FAST_1TO1 == 0)
float2 applyRotation(float2 uv) {
    if (rotation == 1u) return float2(uv.y, 1.0 - uv.x);
    if (rotation == 2u) return float2(1.0 - uv.x, 1.0 - uv.y);
    if (rotation == 3u) return float2(1.0 - uv.y, uv.x);
    return uv;
}

float3 sampleDisplayPq(float2 uv) {
    float2 sampleUv = applyRotation(uv);
    float3 pq = inputRgbToPq2020(srcTex.SampleLevel(linearSampler, sampleUv, 0.0).rgb);

    if (cursorMode != 0u) {
        float2 px = uv * srcSize;
        float2 cuv = (px - cursorRect.xy) / max(cursorRect.zw, float2(1.0, 1.0));
        if (all(cuv >= 0.0) && all(cuv < 1.0)) {
            float4 cur = cursorTex.SampleLevel(pointSampler, cuv, 0.0);
            if (cursorMode == 1u) {
                if (cur.a > 0.0) {
                    float3 curPq = srgbToPq2020(cur.rgb);
                    pq = lerp(pq, curPq, cur.a);
                }
            } else if (cursorMode == 2u) {
                if (cur.a > 0.75) {
                    pq = srgbToPq2020(cur.rgb);
                } else if (cur.a > 0.25) {
                    float3 whitePq = srgbToPq2020(float3(1.0, 1.0, 1.0));
                    float3 sdrEst = saturate(pq / max(whitePq, 1e-4));
                    pq = srgbToPq2020(1.0 - sdrEst);
                }
            } else if (cursorMode == 3u) {
                if (cur.a < 0.5) {
                    pq = srgbToPq2020(cur.rgb);
                } else if (any(cur.rgb > 0.0)) {
                    float3 whitePq = srgbToPq2020(float3(1.0, 1.0, 1.0));
                    uint3 a = uint3(round(saturate(pq / max(whitePq, 1e-4)) * 255.0));
                    uint3 b = uint3(round(saturate(cur.rgb) * 255.0));
                    pq = srgbToPq2020(float3(a ^ b) / 255.0);
                }
            }
        }
    }

    return pq;
}
#endif

#if defined(UR_COMPUTE) && (UR_COMPUTE != 0)
RWTexture2D<unorm float>  outY  : register(u0);
RWTexture2D<unorm float2> outUV : register(u1);

[numthreads(16, 16, 1)]
void csMain(uint3 dtid : SV_DispatchThreadID) {
    uint2 uvCoord = dtid.xy;
    if (uvCoord.x >= uvSize.x || uvCoord.y >= uvSize.y) {
        return;
    }

    uint2 base = uvCoord * 2u;
    uint2 p00 = base;
    uint2 p10 = base + uint2(1u, 0u);
    uint2 p01 = base + uint2(0u, 1u);
    uint2 p11 = base + uint2(1u, 1u);

#if defined(UR_HDR_FAST_1TO1) && (UR_HDR_FAST_1TO1 != 0)
    float3 c00 = inputRgbToPq2020(srcTex.Load(int3(int2(p00), 0)).rgb);
    float3 c10 = inputRgbToPq2020(srcTex.Load(int3(int2(p10), 0)).rgb);
    float3 c01 = inputRgbToPq2020(srcTex.Load(int3(int2(p01), 0)).rgb);
    float3 c11 = inputRgbToPq2020(srcTex.Load(int3(int2(p11), 0)).rgb);
#else
    float2 uv00 = (float2(p00) + 0.5) * invDstSize;
    float2 uv10 = (float2(p10) + 0.5) * invDstSize;
    float2 uv01 = (float2(p01) + 0.5) * invDstSize;
    float2 uv11 = (float2(p11) + 0.5) * invDstSize;
    float3 c00 = sampleDisplayPq(uv00);
    float3 c10 = sampleDisplayPq(uv10);
    float3 c01 = sampleDisplayPq(uv01);
    float3 c11 = sampleDisplayPq(uv11);
#endif

    outY[p00] = pqRgbToP010Y(c00);
    outY[p10] = pqRgbToP010Y(c10);
    outY[p01] = pqRgbToP010Y(c01);
    outY[p11] = pqRgbToP010Y(c11);

    float3 rgbAvg = 0.25 * (c00 + c10 + c01 + c11);
    outUV[uvCoord] = pqRgbToP010UV(rgbAvg);
}
#else
struct VSOut {
    float4 pos : SV_Position;
    float2 uv  : TEXCOORD0;
};

VSOut vsMain(uint id : SV_VertexID) {
    VSOut o;
    o.uv = float2((id << 1) & 2, id & 2);
    o.pos = float4(o.uv * float2(2.0, -2.0) + float2(-1.0, 1.0), 0.0, 1.0);
    return o;
}

float psY(VSOut inp) : SV_Target {
    float3 rgb = sampleDisplayPq(inp.uv);
    return pqRgbToP010Y(rgb);
}

float2 psUV(VSOut inp) : SV_Target {
    float2 halfTexel = 0.5 * invDstSize;
    float3 c00 = sampleDisplayPq(inp.uv + float2(-halfTexel.x, -halfTexel.y));
    float3 c10 = sampleDisplayPq(inp.uv + float2( halfTexel.x, -halfTexel.y));
    float3 c01 = sampleDisplayPq(inp.uv + float2(-halfTexel.x,  halfTexel.y));
    float3 c11 = sampleDisplayPq(inp.uv + float2( halfTexel.x,  halfTexel.y));
    float3 rgb = 0.25 * (c00 + c10 + c01 + c11);
    return pqRgbToP010UV(rgb);
}
#endif
)HLSL";

uint32_t rotationToIndex(DXGI_MODE_ROTATION rot) noexcept {
    switch (rot) {
        case DXGI_MODE_ROTATION_ROTATE90:  return 1u;
        case DXGI_MODE_ROTATION_ROTATE180: return 2u;
        case DXGI_MODE_ROTATION_ROTATE270: return 3u;
        default: return 0u;
    }
}

bool isComputeDisabledByEnv() noexcept {
    char buf[8]{};
    const DWORD len = GetEnvironmentVariableA("UR_WIN_COLOR_RTV", buf, static_cast<DWORD>(sizeof(buf)));
    return len == 1u && buf[0] == '1';
}

bool compileShaderSourceBlob(const char *source, const char *sourceName,
                             const char *entry, const char *target,
                             const D3D_SHADER_MACRO *defines,
                             ComPtr<ID3DBlob> &outBlob) {
    constexpr UINT flags = D3DCOMPILE_OPTIMIZATION_LEVEL3;
    const size_t srcLen = std::strlen(source);
    ComPtr<ID3DBlob> errBlob;
    return SUCCEEDED(D3DCompile(source, srcLen, sourceName,
                                defines, nullptr, entry, target, flags, 0u,
                                &outBlob, &errBlob)) &&
           outBlob != nullptr;
}

bool compileShaderBlob(const char *entry, const char *target,
                       const D3D_SHADER_MACRO *defines,
                       ComPtr<ID3DBlob> &outBlob) {
    return compileShaderSourceBlob(kShaderSource, "ColorConvertWin.hlsl",
                                   entry, target, defines, outBlob);
}

bool compileHdr10ShaderBlob(const char *entry, const char *target,
                            const D3D_SHADER_MACRO *defines,
                            ComPtr<ID3DBlob> &outBlob) {
    return compileShaderSourceBlob(kHdr10ShaderSource, "ColorConvertWinHdr10.hlsl",
                                   entry, target, defines, outBlob);
}

} // namespace

ColorConvertWin::~ColorConvertWin() {
    shutdown();
}

bool ColorConvertWin::init(ID3D11Device *device, ID3D11DeviceContext *context,
                           uint32_t dstWidth, uint32_t dstHeight, uint32_t poolSize,
                           bool hdr10) {
    static_assert(offsetof(ConvertParamsCB, srcSize) == 0u);
    static_assert(offsetof(ConvertParamsCB, dstSize) == 8u);
    static_assert(offsetof(ConvertParamsCB, invDstSize) == 16u);
    static_assert(offsetof(ConvertParamsCB, uvSize) == 24u);
    static_assert(offsetof(ConvertParamsCB, inputMode) == 32u);
    static_assert(offsetof(ConvertParamsCB, rotation) == 36u);
    static_assert(offsetof(ConvertParamsCB, sdrWhiteScale) == 40u);
    static_assert(offsetof(ConvertParamsCB, sdrWhiteNits) == 44u);
    static_assert(offsetof(ConvertParamsCB, cursorRect) == 48u);
    static_assert(offsetof(ConvertParamsCB, cursorMode) == 64u);
    static_assert(offsetof(ConvertParamsCB, is1to1) == 68u);

    shutdown();
    if (!device || !context || dstWidth < 16u || dstHeight < 16u ||
        (dstWidth & 1u) != 0u || (dstHeight & 1u) != 0u ||
        poolSize == 0u || poolSize > kMaxPoolSize) {
        return false;
    }

    device_ = device;
    context_ = context;
    dstWidth_ = dstWidth;
    dstHeight_ = dstHeight;
    hdr10_ = hdr10;

    D3D11_BUFFER_DESC cbDesc{};
    cbDesc.ByteWidth = static_cast<UINT>(sizeof(ConvertParamsCB));
    cbDesc.Usage = D3D11_USAGE_DYNAMIC;
    cbDesc.BindFlags = D3D11_BIND_CONSTANT_BUFFER;
    cbDesc.CPUAccessFlags = D3D11_CPU_ACCESS_WRITE;
    if (FAILED(device_->CreateBuffer(&cbDesc, nullptr, &constBuf_))) {
        shutdown();
        return false;
    }

    D3D11_SAMPLER_DESC samp{};
    samp.Filter = D3D11_FILTER_MIN_MAG_MIP_LINEAR;
    samp.AddressU = D3D11_TEXTURE_ADDRESS_CLAMP;
    samp.AddressV = D3D11_TEXTURE_ADDRESS_CLAMP;
    samp.AddressW = D3D11_TEXTURE_ADDRESS_CLAMP;
    samp.ComparisonFunc = D3D11_COMPARISON_NEVER;
    samp.MinLOD = 0.0f;
    samp.MaxLOD = D3D11_FLOAT32_MAX;
    if (FAILED(device_->CreateSamplerState(&samp, &linearSampler_))) {
        shutdown();
        return false;
    }

    samp.Filter = D3D11_FILTER_MIN_MAG_MIP_POINT;
    if (FAILED(device_->CreateSamplerState(&samp, &pointSampler_))) {
        shutdown();
        return false;
    }

    // Prefer single-pass cs_5_0 compute NV12/P010 converter when driver supports UAVs.
    bool computeReady = false;
    if (!isComputeDisabledByEnv() && probeComputeSupport() && compileComputeShaders()) {
        if (createPool(poolSize, true)) {
            computeReady = true;
        } else {
            pool_.clear();
            poolCount_.store(0u, std::memory_order_release);
            busyMask_.store(0u, std::memory_order_release);
            csFull_.Reset();
            csSdrFast_.Reset();
            csSdrFast1to1_.Reset();
            csHdrFast1to1_.Reset();
        }
    }

    if (computeReady) {
        useCompute_ = true;
        return true;
    }

    // Automatic fallback: 2-pass RTV pixel shader pipeline (with SDR fast variants + psUV short-circuit).
    useCompute_ = false;
    if (!compileRtvShaders() || !createRtvPipelineStates() || !createPool(poolSize, false)) {
        shutdown();
        return false;
    }
    return true;
}

void ColorConvertWin::resetSourceCache() noexcept {
    cachedSrcSrv_.Reset();
    cachedSrcTex_.Reset();
    cachedSrcW_ = 0u;
    cachedSrcH_ = 0u;
    cachedSrcFormat_ = DXGI_FORMAT_UNKNOWN;
}

void ColorConvertWin::shutdown() {
    poolCount_.store(0u, std::memory_order_release);
    busyMask_.store(0u, std::memory_order_release);
    pool_.clear();
    nextSlot_ = 0u;
    hasLastCb_ = false;
    lastCb_ = {};
    hdr10_ = false;
    useCompute_ = false;
    resetSourceCache();
    depthState_.Reset();
    blendState_.Reset();
    rastState_.Reset();
    pointSampler_.Reset();
    linearSampler_.Reset();
    constBuf_.Reset();
    psUVSdrFast_.Reset();
    psYSdrFast_.Reset();
    psUV_.Reset();
    psY_.Reset();
    vs_.Reset();
    csHdrFast1to1_.Reset();
    csSdrFast1to1_.Reset();
    csSdrFast_.Reset();
    csFull_.Reset();
    context_.Reset();
    device_.Reset();
    dstWidth_ = 0u;
    dstHeight_ = 0u;
}

bool ColorConvertWin::probeComputeSupport() const {
    if (!device_ || device_->GetFeatureLevel() < D3D_FEATURE_LEVEL_11_0) {
        return false;
    }

    const DXGI_FORMAT texFmt = hdr10_ ? DXGI_FORMAT_P010 : DXGI_FORMAT_NV12;
    const DXGI_FORMAT yFmt = hdr10_ ? DXGI_FORMAT_R16_UNORM : DXGI_FORMAT_R8_UNORM;
    const DXGI_FORMAT uvFmt = hdr10_ ? DXGI_FORMAT_R16G16_UNORM : DXGI_FORMAT_R8G8_UNORM;

    UINT texSupport = 0u;
    if (FAILED(device_->CheckFormatSupport(texFmt, &texSupport)) ||
        (texSupport & D3D11_FORMAT_SUPPORT_TEXTURE2D) == 0u) {
        return false;
    }

    UINT ySupport = 0u;
    UINT uvSupport = 0u;
    if (FAILED(device_->CheckFormatSupport(yFmt, &ySupport)) ||
        (ySupport & D3D11_FORMAT_SUPPORT_TYPED_UNORDERED_ACCESS_VIEW) == 0u) {
        return false;
    }
    if (FAILED(device_->CheckFormatSupport(uvFmt, &uvSupport)) ||
        (uvSupport & D3D11_FORMAT_SUPPORT_TYPED_UNORDERED_ACCESS_VIEW) == 0u) {
        return false;
    }

    D3D11_FEATURE_DATA_FORMAT_SUPPORT2 yFmt2{yFmt, 0u};
    D3D11_FEATURE_DATA_FORMAT_SUPPORT2 uvFmt2{uvFmt, 0u};
    if (SUCCEEDED(device_->CheckFeatureSupport(D3D11_FEATURE_FORMAT_SUPPORT2, &yFmt2,
                                               static_cast<UINT>(sizeof(yFmt2)))) &&
        (yFmt2.OutFormatSupport2 & D3D11_FORMAT_SUPPORT2_UAV_TYPED_STORE) == 0u) {
        return false;
    }
    if (SUCCEEDED(device_->CheckFeatureSupport(D3D11_FEATURE_FORMAT_SUPPORT2, &uvFmt2,
                                               static_cast<UINT>(sizeof(uvFmt2)))) &&
        (uvFmt2.OutFormatSupport2 & D3D11_FORMAT_SUPPORT2_UAV_TYPED_STORE) == 0u) {
        return false;
    }

    // Live probe: create a minimal 16x16 NV12/P010 texture with UAV+SRV bind flags
    // and verify both plane UAVs succeed.
    D3D11_TEXTURE2D_DESC desc{};
    desc.Width = 16u;
    desc.Height = 16u;
    desc.MipLevels = 1u;
    desc.ArraySize = 1u;
    desc.Format = texFmt;
    desc.SampleDesc.Count = 1u;
    desc.SampleDesc.Quality = 0u;
    desc.Usage = D3D11_USAGE_DEFAULT;
    desc.BindFlags = D3D11_BIND_UNORDERED_ACCESS | D3D11_BIND_SHADER_RESOURCE;

    ComPtr<ID3D11Texture2D> probeTex;
    if (FAILED(device_->CreateTexture2D(&desc, nullptr, &probeTex)) || !probeTex) {
        return false;
    }

    D3D11_UNORDERED_ACCESS_VIEW_DESC yDesc{};
    yDesc.Format = yFmt;
    yDesc.ViewDimension = D3D11_UAV_DIMENSION_TEXTURE2D;
    yDesc.Texture2D.MipSlice = 0u;
    ComPtr<ID3D11UnorderedAccessView> yUav;
    if (FAILED(device_->CreateUnorderedAccessView(probeTex.Get(), &yDesc, &yUav)) || !yUav) {
        return false;
    }

    D3D11_UNORDERED_ACCESS_VIEW_DESC uvDesc{};
    uvDesc.Format = uvFmt;
    uvDesc.ViewDimension = D3D11_UAV_DIMENSION_TEXTURE2D;
    uvDesc.Texture2D.MipSlice = 0u;
    ComPtr<ID3D11UnorderedAccessView> uvUav;
    if (FAILED(device_->CreateUnorderedAccessView(probeTex.Get(), &uvDesc, &uvUav)) || !uvUav) {
        return false;
    }

    return true;
}

bool ColorConvertWin::compileComputeShaders() {
    if (hdr10_) {
        static constexpr D3D_SHADER_MACRO kCsHdrFullDefs[] = {
            {"UR_COMPUTE", "1"},
            {nullptr, nullptr},
        };
        static constexpr D3D_SHADER_MACRO kCsHdrFast1to1Defs[] = {
            {"UR_COMPUTE", "1"},
            {"UR_HDR_FAST_1TO1", "1"},
            {nullptr, nullptr},
        };

        ComPtr<ID3DBlob> fullBlob, fast1to1Blob;
        if (!compileHdr10ShaderBlob("csMain", "cs_5_0", kCsHdrFullDefs, fullBlob) ||
            !compileHdr10ShaderBlob("csMain", "cs_5_0", kCsHdrFast1to1Defs, fast1to1Blob)) {
            return false;
        }
        if (FAILED(device_->CreateComputeShader(fullBlob->GetBufferPointer(),
                                                fullBlob->GetBufferSize(), nullptr, &csFull_)) ||
            FAILED(device_->CreateComputeShader(fast1to1Blob->GetBufferPointer(),
                                                fast1to1Blob->GetBufferSize(), nullptr, &csHdrFast1to1_))) {
            csFull_.Reset();
            csHdrFast1to1_.Reset();
            return false;
        }
        return true;
    }

    static constexpr D3D_SHADER_MACRO kCsFullDefs[] = {
        {"UR_COMPUTE", "1"},
        {nullptr, nullptr},
    };
    static constexpr D3D_SHADER_MACRO kCsFastDefs[] = {
        {"UR_COMPUTE", "1"},
        {"UR_SDR_FAST", "1"},
        {nullptr, nullptr},
    };
    static constexpr D3D_SHADER_MACRO kCsFast1to1Defs[] = {
        {"UR_COMPUTE", "1"},
        {"UR_SDR_FAST", "1"},
        {"UR_FAST_1TO1", "1"},
        {nullptr, nullptr},
    };

    ComPtr<ID3DBlob> fullBlob, fastBlob, fast1to1Blob;
    if (!compileShaderBlob("csMain", "cs_5_0", kCsFullDefs, fullBlob) ||
        !compileShaderBlob("csMain", "cs_5_0", kCsFastDefs, fastBlob) ||
        !compileShaderBlob("csMain", "cs_5_0", kCsFast1to1Defs, fast1to1Blob)) {
        return false;
    }

    if (FAILED(device_->CreateComputeShader(fullBlob->GetBufferPointer(),
                                            fullBlob->GetBufferSize(), nullptr, &csFull_)) ||
        FAILED(device_->CreateComputeShader(fastBlob->GetBufferPointer(),
                                            fastBlob->GetBufferSize(), nullptr, &csSdrFast_)) ||
        FAILED(device_->CreateComputeShader(fast1to1Blob->GetBufferPointer(),
                                            fast1to1Blob->GetBufferSize(), nullptr, &csSdrFast1to1_))) {
        csFull_.Reset();
        csSdrFast_.Reset();
        csSdrFast1to1_.Reset();
        return false;
    }
    return true;
}

bool ColorConvertWin::compileRtvShaders() {
    if (hdr10_) {
        ComPtr<ID3DBlob> vsBlob, psYBlob, psUVBlob;
        if (!compileHdr10ShaderBlob("vsMain", "vs_5_0", nullptr, vsBlob) ||
            !compileHdr10ShaderBlob("psY", "ps_5_0", nullptr, psYBlob) ||
            !compileHdr10ShaderBlob("psUV", "ps_5_0", nullptr, psUVBlob)) {
            return false;
        }
        if (FAILED(device_->CreateVertexShader(vsBlob->GetBufferPointer(), vsBlob->GetBufferSize(), nullptr, &vs_)) ||
            FAILED(device_->CreatePixelShader(psYBlob->GetBufferPointer(), psYBlob->GetBufferSize(), nullptr, &psY_)) ||
            FAILED(device_->CreatePixelShader(psUVBlob->GetBufferPointer(), psUVBlob->GetBufferSize(), nullptr, &psUV_))) {
            return false;
        }
        return true;
    }

    static constexpr D3D_SHADER_MACRO kPsFastDefs[] = {
        {"UR_SDR_FAST", "1"},
        {nullptr, nullptr},
    };

    ComPtr<ID3DBlob> vsBlob, psYBlob, psUVBlob, psYFastBlob, psUVFastBlob;
    if (!compileShaderBlob("vsMain", "vs_5_0", nullptr, vsBlob) ||
        !compileShaderBlob("psY", "ps_5_0", nullptr, psYBlob) ||
        !compileShaderBlob("psUV", "ps_5_0", nullptr, psUVBlob) ||
        !compileShaderBlob("psY", "ps_5_0", kPsFastDefs, psYFastBlob) ||
        !compileShaderBlob("psUV", "ps_5_0", kPsFastDefs, psUVFastBlob)) {
        return false;
    }

    if (FAILED(device_->CreateVertexShader(vsBlob->GetBufferPointer(), vsBlob->GetBufferSize(), nullptr, &vs_)) ||
        FAILED(device_->CreatePixelShader(psYBlob->GetBufferPointer(), psYBlob->GetBufferSize(), nullptr, &psY_)) ||
        FAILED(device_->CreatePixelShader(psUVBlob->GetBufferPointer(), psUVBlob->GetBufferSize(), nullptr, &psUV_)) ||
        FAILED(device_->CreatePixelShader(psYFastBlob->GetBufferPointer(), psYFastBlob->GetBufferSize(), nullptr, &psYSdrFast_)) ||
        FAILED(device_->CreatePixelShader(psUVFastBlob->GetBufferPointer(), psUVFastBlob->GetBufferSize(), nullptr, &psUVSdrFast_))) {
        return false;
    }
    return true;
}

bool ColorConvertWin::createRtvPipelineStates() {
    D3D11_RASTERIZER_DESC rast{};
    rast.FillMode = D3D11_FILL_SOLID;
    rast.CullMode = D3D11_CULL_NONE;
    rast.DepthClipEnable = FALSE;
    if (FAILED(device_->CreateRasterizerState(&rast, &rastState_))) {
        return false;
    }

    D3D11_BLEND_DESC blend{};
    blend.RenderTarget[0].BlendEnable = FALSE;
    blend.RenderTarget[0].RenderTargetWriteMask = D3D11_COLOR_WRITE_ENABLE_ALL;
    if (FAILED(device_->CreateBlendState(&blend, &blendState_))) {
        return false;
    }

    D3D11_DEPTH_STENCIL_DESC ds{};
    ds.DepthEnable = FALSE;
    ds.StencilEnable = FALSE;
    if (FAILED(device_->CreateDepthStencilState(&ds, &depthState_))) {
        return false;
    }
    return true;
}

bool ColorConvertWin::createPool(uint32_t poolSize, bool computeMode) {
    poolCount_.store(0u, std::memory_order_release);
    busyMask_.store(0u, std::memory_order_release);
    pool_.clear();
    pool_.reserve(poolSize);

    const DXGI_FORMAT texFmt = hdr10_ ? DXGI_FORMAT_P010 : DXGI_FORMAT_NV12;
    const DXGI_FORMAT yFmt = hdr10_ ? DXGI_FORMAT_R16_UNORM : DXGI_FORMAT_R8_UNORM;
    const DXGI_FORMAT uvFmt = hdr10_ ? DXGI_FORMAT_R16G16_UNORM : DXGI_FORMAT_R8G8_UNORM;

    for (uint32_t i = 0; i < poolSize; ++i) {
        Nv12Slot slot{};
        D3D11_TEXTURE2D_DESC desc{};
        desc.Width = dstWidth_;
        desc.Height = dstHeight_;
        desc.MipLevels = 1u;
        desc.ArraySize = 1u;
        desc.Format = texFmt;
        desc.SampleDesc.Count = 1u;
        desc.SampleDesc.Quality = 0u;
        desc.Usage = D3D11_USAGE_DEFAULT;
        desc.BindFlags = computeMode
                             ? (D3D11_BIND_UNORDERED_ACCESS | D3D11_BIND_SHADER_RESOURCE)
                             : (D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE);
        desc.CPUAccessFlags = 0u;
        desc.MiscFlags = 0u;

        if (FAILED(device_->CreateTexture2D(&desc, nullptr, &slot.texture)) || !slot.texture) {
            return false;
        }

        if (computeMode) {
            D3D11_UNORDERED_ACCESS_VIEW_DESC yDesc{};
            yDesc.Format = yFmt;
            yDesc.ViewDimension = D3D11_UAV_DIMENSION_TEXTURE2D;
            yDesc.Texture2D.MipSlice = 0u;
            if (FAILED(device_->CreateUnorderedAccessView(slot.texture.Get(), &yDesc, &slot.yUav)) ||
                !slot.yUav) {
                return false;
            }

            D3D11_UNORDERED_ACCESS_VIEW_DESC uvDesc{};
            uvDesc.Format = uvFmt;
            uvDesc.ViewDimension = D3D11_UAV_DIMENSION_TEXTURE2D;
            uvDesc.Texture2D.MipSlice = 0u;
            if (FAILED(device_->CreateUnorderedAccessView(slot.texture.Get(), &uvDesc, &slot.uvUav)) ||
                !slot.uvUav) {
                return false;
            }
        } else {
            D3D11_RENDER_TARGET_VIEW_DESC yDesc{};
            yDesc.Format = yFmt;
            yDesc.ViewDimension = D3D11_RTV_DIMENSION_TEXTURE2D;
            yDesc.Texture2D.MipSlice = 0u;
            if (FAILED(device_->CreateRenderTargetView(slot.texture.Get(), &yDesc, &slot.yRtv)) ||
                !slot.yRtv) {
                return false;
            }

            D3D11_RENDER_TARGET_VIEW_DESC uvDesc{};
            uvDesc.Format = uvFmt;
            uvDesc.ViewDimension = D3D11_RTV_DIMENSION_TEXTURE2D;
            uvDesc.Texture2D.MipSlice = 0u;
            if (FAILED(device_->CreateRenderTargetView(slot.texture.Get(), &uvDesc, &slot.uvRtv)) ||
                !slot.uvRtv) {
                return false;
            }
        }

        pool_.push_back(std::move(slot));
    }

    poolCount_.store(static_cast<uint32_t>(pool_.size()), std::memory_order_release);
    return true;
}

ID3D11ShaderResourceView *ColorConvertWin::getOrCreateSrcSrv(ID3D11Texture2D *srcTex) {
    if (!srcTex || !device_) return nullptr;

    D3D11_TEXTURE2D_DESC td{};
    srcTex->GetDesc(&td);

    if (srcTex == cachedSrcTex_.Get() &&
        cachedSrcSrv_ &&
        td.Width == cachedSrcW_ &&
        td.Height == cachedSrcH_ &&
        td.Format == cachedSrcFormat_) {
        return cachedSrcSrv_.Get();
    }

    resetSourceCache();

    // Guard against cross-device textures so we never bind a foreign resource.
    ComPtr<ID3D11Device> srcDevice;
    srcTex->GetDevice(&srcDevice);
    if (!srcDevice || srcDevice.Get() != device_.Get()) {
        return nullptr;
    }

    D3D11_SHADER_RESOURCE_VIEW_DESC srvDesc{};
    srvDesc.Format = td.Format;
    srvDesc.ViewDimension = D3D11_SRV_DIMENSION_TEXTURE2D;
    srvDesc.Texture2D.MostDetailedMip = 0u;
    srvDesc.Texture2D.MipLevels = 1u;

    if (FAILED(device_->CreateShaderResourceView(srcTex, &srvDesc, &cachedSrcSrv_)) || !cachedSrcSrv_) {
        return nullptr;
    }
    cachedSrcTex_ = srcTex;
    cachedSrcW_ = td.Width;
    cachedSrcH_ = td.Height;
    cachedSrcFormat_ = td.Format;
    return cachedSrcSrv_.Get();
}

bool ColorConvertWin::hasFreeSlot() const noexcept {
    const uint32_t count = poolCount_.load(std::memory_order_acquire);
    if (count == 0u) return false;
    const uint32_t fullMask = (1u << count) - 1u;
    const uint32_t busy = busyMask_.load(std::memory_order_acquire) & fullMask;
    return busy != fullMask;
}

int ColorConvertWin::acquireFreeSlot() noexcept {
    const uint32_t count = static_cast<uint32_t>(pool_.size());
    if (count == 0u) return -1;

    uint32_t mask = busyMask_.load(std::memory_order_acquire);
    for (;;) {
        int chosen = -1;
        for (uint32_t offset = 0u; offset < count; ++offset) {
            const uint32_t idx = (nextSlot_ + offset) % count;
            if ((mask & (1u << idx)) == 0u) {
                chosen = static_cast<int>(idx);
                break;
            }
        }
        if (chosen < 0) {
            return -1;
        }
        const uint32_t bit = 1u << static_cast<uint32_t>(chosen);
        if (busyMask_.compare_exchange_weak(
                mask, mask | bit,
                std::memory_order_acq_rel, std::memory_order_acquire)) {
            nextSlot_ = (static_cast<uint32_t>(chosen) + 1u) % count;
            return chosen;
        }
    }
}

void ColorConvertWin::releaseSlot(int slot) noexcept {
    if (slot < 0) return;
    const uint32_t idx = static_cast<uint32_t>(slot);
    const uint32_t count = poolCount_.load(std::memory_order_acquire);
    if (idx >= count || idx >= kMaxPoolSize) return;
    busyMask_.fetch_and(~(1u << idx), std::memory_order_release);
}

bool ColorConvertWin::uploadParamsIfDirty(const ConvertParamsCB &cb) {
    if (hasLastCb_ && std::memcmp(&cb, &lastCb_, sizeof(cb)) == 0) {
        return true;
    }

    D3D11_MAPPED_SUBRESOURCE mapped{};
    if (FAILED(context_->Map(constBuf_.Get(), 0u, D3D11_MAP_WRITE_DISCARD, 0u, &mapped)) ||
        !mapped.pData) {
        return false;
    }
    std::memcpy(mapped.pData, &cb, sizeof(cb));
    context_->Unmap(constBuf_.Get(), 0u);
    lastCb_ = cb;
    hasLastCb_ = true;
    return true;
}

bool ColorConvertWin::convertIntoSlot(const CapturedFrame &frame, uint32_t slotIdx) {
    if (!device_ || !context_ || !frame.texture || slotIdx >= pool_.size()) {
        return false;
    }

    ID3D11ShaderResourceView *srcSrv = getOrCreateSrcSrv(frame.texture.Get());
    if (!srcSrv) return false;

    const uint32_t srcW = frame.width ? frame.width : dstWidth_;
    const uint32_t srcH = frame.height ? frame.height : dstHeight_;

    ConvertParamsCB cb{};
    cb.srcSize[0] = static_cast<float>(srcW);
    cb.srcSize[1] = static_cast<float>(srcH);
    cb.dstSize[0] = static_cast<float>(dstWidth_);
    cb.dstSize[1] = static_cast<float>(dstHeight_);
    cb.invDstSize[0] = 1.0f / cb.dstSize[0];
    cb.invDstSize[1] = 1.0f / cb.dstSize[1];
    cb.uvSize[0] = dstWidth_ / 2u;
    cb.uvSize[1] = dstHeight_ / 2u;
    cb.inputMode = hdr10::formatToInputMode(frame.format, frame.colorSpace);
    cb.rotation = rotationToIndex(frame.rotation);
    const float clampedNits = std::isfinite(frame.sdrWhiteNits)
                                  ? std::clamp(frame.sdrWhiteNits, 80.0f, 1000.0f)
                                  : 200.0f;
    cb.sdrWhiteNits = clampedNits;
    cb.sdrWhiteScale = clampedNits / 80.0f;

    ID3D11ShaderResourceView *cursorSrv = nullptr;
    if (frame.cursor.visible && frame.cursor.srv && frame.cursor.width > 0u && frame.cursor.height > 0u &&
        frame.cursor.mode != CursorMode::None) {
        ComPtr<ID3D11Device> curDevice;
        frame.cursor.srv->GetDevice(&curDevice);
        if (curDevice && curDevice.Get() == device_.Get()) {
            cb.cursorRect[0] = static_cast<float>(frame.cursor.x);
            cb.cursorRect[1] = static_cast<float>(frame.cursor.y);
            cb.cursorRect[2] = static_cast<float>(frame.cursor.width);
            cb.cursorRect[3] = static_cast<float>(frame.cursor.height);
            cb.cursorMode = static_cast<uint32_t>(frame.cursor.mode);
            cursorSrv = frame.cursor.srv.Get();
        }
    }

    const bool exact1to1 = (srcW == dstWidth_ && srcH == dstHeight_ &&
                            cachedSrcW_ == dstWidth_ && cachedSrcH_ == dstHeight_);
    cb.is1to1 = exact1to1 ? 1u : 0u;

    if (!uploadParamsIfDirty(cb)) {
        return false;
    }

    const bool fastPath = hdr10_
        ? (cb.rotation == 0u && cb.cursorMode == 0u)
        : (cb.inputMode == 0u && cb.rotation == 0u && cb.cursorMode == 0u);
    const Nv12Slot &slot = pool_[static_cast<size_t>(slotIdx)];

    if (useCompute_) {
        dispatchCompute(slot, srcSrv, cursorSrv, fastPath, exact1to1);
    } else {
        drawRtv(slot, srcSrv, cursorSrv, fastPath);
    }
    return true;
}

void ColorConvertWin::dispatchCompute(const Nv12Slot &slot,
                                      ID3D11ShaderResourceView *srcSrv,
                                      ID3D11ShaderResourceView *cursorSrv,
                                      bool fastSdr,
                                      bool fast1to1) {
    ID3D11Buffer *cbs[1] = {constBuf_.Get()};
    ID3D11UnorderedAccessView *uavs[2] = {slot.yUav.Get(), slot.uvUav.Get()};

    context_->CSSetConstantBuffers(0u, 1u, cbs);
    context_->CSSetUnorderedAccessViews(0u, 2u, uavs, nullptr);

    if (hdr10_) {
        if (fastSdr && fast1to1 && csHdrFast1to1_) {
            ID3D11ShaderResourceView *srvs[1] = {srcSrv};
            context_->CSSetShaderResources(0u, 1u, srvs);
            context_->CSSetShader(csHdrFast1to1_.Get(), nullptr, 0u);
        } else {
            ID3D11ShaderResourceView *srvs[2] = {srcSrv, cursorSrv};
            ID3D11SamplerState *samps[2] = {linearSampler_.Get(), pointSampler_.Get()};
            context_->CSSetShaderResources(0u, 2u, srvs);
            context_->CSSetSamplers(0u, 2u, samps);
            context_->CSSetShader(csFull_.Get(), nullptr, 0u);
        }
    } else if (fastSdr && fast1to1) {
        ID3D11ShaderResourceView *srvs[1] = {srcSrv};
        context_->CSSetShaderResources(0u, 1u, srvs);
        context_->CSSetShader(csSdrFast1to1_.Get(), nullptr, 0u);
    } else if (fastSdr) {
        ID3D11ShaderResourceView *srvs[1] = {srcSrv};
        ID3D11SamplerState *samps[1] = {linearSampler_.Get()};
        context_->CSSetShaderResources(0u, 1u, srvs);
        context_->CSSetSamplers(0u, 1u, samps);
        context_->CSSetShader(csSdrFast_.Get(), nullptr, 0u);
    } else {
        ID3D11ShaderResourceView *srvs[2] = {srcSrv, cursorSrv};
        ID3D11SamplerState *samps[2] = {linearSampler_.Get(), pointSampler_.Get()};
        context_->CSSetShaderResources(0u, 2u, srvs);
        context_->CSSetSamplers(0u, 2u, samps);
        context_->CSSetShader(csFull_.Get(), nullptr, 0u);
    }

    const uint32_t uvW = dstWidth_ / 2u;
    const uint32_t uvH = dstHeight_ / 2u;
    const uint32_t groupsX = (uvW + 15u) / 16u;
    const uint32_t groupsY = (uvH + 15u) / 16u;
    context_->Dispatch(groupsX, groupsY, 1u);

    // Unbind UAV/SRV cleanly so NVENC/AMF/MF reads the NV12/P010 texture and CaptureWin writes
    // the next source frame with zero D3D11 resource hazards.
    ID3D11UnorderedAccessView *nullUavs[2] = {nullptr, nullptr};
    ID3D11ShaderResourceView *nullSrvs[2] = {nullptr, nullptr};
    context_->CSSetUnorderedAccessViews(0u, 2u, nullUavs, nullptr);
    context_->CSSetShaderResources(0u, 2u, nullSrvs);
}

void ColorConvertWin::drawRtv(const Nv12Slot &slot,
                              ID3D11ShaderResourceView *srcSrv,
                              ID3D11ShaderResourceView *cursorSrv,
                              bool fastSdr) {
    ID3D11Buffer *cbs[1] = {constBuf_.Get()};
    ID3D11ShaderResourceView *srvs[2] = {srcSrv, cursorSrv};
    ID3D11SamplerState *samps[2] = {linearSampler_.Get(), pointSampler_.Get()};

    context_->IASetInputLayout(nullptr);
    context_->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
    context_->RSSetState(rastState_.Get());
    context_->OMSetBlendState(blendState_.Get(), nullptr, 0xffffffffu);
    context_->OMSetDepthStencilState(depthState_.Get(), 0u);
    context_->VSSetShader(vs_.Get(), nullptr, 0u);
    context_->PSSetConstantBuffers(0u, 1u, cbs);
    context_->PSSetShaderResources(0u, 2u, srvs);
    context_->PSSetSamplers(0u, 2u, samps);

    const bool useFastPs = !hdr10_ && fastSdr;

    // Pass 1: Luma (Y) plane -> R8_UNORM (NV12) or R16_UNORM (P010) RTV (dstWidth x dstHeight)
    D3D11_VIEWPORT vpY{};
    vpY.Width = static_cast<float>(dstWidth_);
    vpY.Height = static_cast<float>(dstHeight_);
    vpY.MaxDepth = 1.0f;
    ID3D11RenderTargetView *yRtv = slot.yRtv.Get();
    context_->RSSetViewports(1u, &vpY);
    context_->OMSetRenderTargets(1u, &yRtv, nullptr);
    context_->PSSetShader(useFastPs ? psYSdrFast_.Get() : psY_.Get(), nullptr, 0u);
    context_->Draw(3u, 0u);

    // Pass 2: Chroma (UV) plane -> R8G8_UNORM (NV12) or R16G16_UNORM (P010) RTV (dstWidth/2 x dstHeight/2)
    D3D11_VIEWPORT vpUV{};
    vpUV.Width = static_cast<float>(dstWidth_ / 2u);
    vpUV.Height = static_cast<float>(dstHeight_ / 2u);
    vpUV.MaxDepth = 1.0f;
    ID3D11RenderTargetView *uvRtv = slot.uvRtv.Get();
    context_->RSSetViewports(1u, &vpUV);
    context_->OMSetRenderTargets(1u, &uvRtv, nullptr);
    context_->PSSetShader(useFastPs ? psUVSdrFast_.Get() : psUV_.Get(), nullptr, 0u);
    context_->Draw(3u, 0u);

    // Unbind RTV/SRV cleanly so NVENC/AMF/MF reads the NV12/P010 texture with no D3D11 resource hazard.
    ID3D11RenderTargetView *nullRtv[1] = {nullptr};
    ID3D11ShaderResourceView *nullSrvs[2] = {nullptr, nullptr};
    context_->OMSetRenderTargets(1u, nullRtv, nullptr);
    context_->PSSetShaderResources(0u, 2u, nullSrvs);
}

ID3D11Texture2D *ColorConvertWin::convert(const CapturedFrame &frame) {
    if (!device_ || !context_ || !frame.texture || pool_.empty()) return nullptr;

    const uint32_t count = static_cast<uint32_t>(pool_.size());
    const uint32_t mask = busyMask_.load(std::memory_order_acquire);
    int chosen = -1;
    for (uint32_t offset = 0u; offset < count; ++offset) {
        const uint32_t idx = (nextSlot_ + offset) % count;
        if ((mask & (1u << idx)) == 0u) {
            chosen = static_cast<int>(idx);
            break;
        }
    }
    if (chosen < 0) return nullptr;

    if (!convertIntoSlot(frame, static_cast<uint32_t>(chosen))) {
        return nullptr;
    }
    nextSlot_ = (static_cast<uint32_t>(chosen) + 1u) % count;
    return pool_[static_cast<size_t>(chosen)].texture.Get();
}

ColorConvertWin::AcquiredSurface ColorConvertWin::convertAcquire(const CapturedFrame &frame) {
    if (!device_ || !context_ || !frame.texture || pool_.empty()) {
        return {};
    }

    const int slotIdx = acquireFreeSlot();
    if (slotIdx < 0) {
        return {};
    }

    if (!convertIntoSlot(frame, static_cast<uint32_t>(slotIdx))) {
        releaseSlot(slotIdx);
        return {};
    }
    return {pool_[static_cast<size_t>(slotIdx)].texture.Get(), slotIdx};
}

} // namespace ur::win
