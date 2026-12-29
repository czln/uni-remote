#pragma once

namespace ur::win {

// The two planes can share one NV12/P010 texture or use separate Y and UV
// textures. The fitted child maps the entire [0,1] square to the video area.
inline constexpr char viewerShaderSource[] = R"HLSL(
Texture2D<float> luma : register(t0);
Texture2D<float2> chroma : register(t1);
SamplerState linearClamp : register(s0);

struct Vertex {
    float4 pos : SV_Position;
    float2 uv : TEXCOORD0;
};

Vertex fullscreen(uint id : SV_VertexID) {
    Vertex v;
    v.uv = float2((id << 1) & 2, id & 2);
    v.pos = float4(v.uv * float2(2, -2) + float2(-1, 1), 0, 1);
    return v;
}

// BT.709 video-range NV12 -> full-range RGB. The swap chain has no
// implicit sRGB conversion: these values are already display-referred.
float4 sdr(Vertex v) : SV_Target {
    float y = (luma.Sample(linearClamp, v.uv) * 255.0 - 16.0) / 219.0;
    float2 c = (chroma.Sample(linearClamp, v.uv) * 255.0 - 128.0) / 224.0;
    return float4(saturate(float3(y + 1.5748 * c.y,
                                  y - 0.187324 * c.x - 0.468124 * c.y,
                                  y + 1.8556 * c.x)), 1);
}

// P010 carries ten-bit video-range BT.2020 NCL, MSB-aligned in 16 bits.
// Preserve PQ through to the G2084/P2020 swap chain on an active HDR output.
float3 pq2020(float2 uv) {
    float y = (luma.Sample(linearClamp, uv) * (65535.0 / 64.0) - 64.0) / 876.0;
    float2 c = (chroma.Sample(linearClamp, uv) * (65535.0 / 64.0) - 512.0) / 896.0;
    return saturate(float3(y + 1.4746 * c.y,
                           y - 0.16455313 * c.x - 0.57135313 * c.y,
                           y + 1.8814 * c.x));
}

float4 hdr(Vertex v) : SV_Target {
    return float4(pq2020(v.uv), 1);
}

// Moving the window to an SDR display must keep the existing Main10
// stream usable. Apply ST.2084 only here, then convert primaries while
// linear and compress highlights using the same shoulder as ColorConvertWin.
float4 hdrToSdr(Vertex v) : SV_Target {
    float3 n = pow(max(pq2020(v.uv), 1e-12), 32.0 / 2523.0);
    float3 numerator = max(n - 3424.0 / 4096.0, 0.0);
    float3 denominator = max(2413.0 / 128.0 - (2392.0 / 128.0) * n, 1e-7);
    float3 linear2020 = pow(numerator / denominator, 16384.0 / 2610.0) * (10000.0 / 203.0);
    const float3x3 to709 = float3x3(
         1.6604910, -0.5876411, -0.0728499,
        -0.1245505,  1.1328999, -0.0083494,
        -0.0181508, -0.1005789,  1.1187297);
    float3 rgb = max(mul(to709, linear2020), 0.0);
    float luminance = dot(rgb, float3(0.2126, 0.7152, 0.0722));
    if (luminance > 0.90) {
        float over = luminance - 0.90;
        rgb *= (0.90 + 0.10 * over / (over + 0.10)) / luminance;
    }
    rgb = saturate(rgb);
    float3 hi = 1.055 * pow(max(rgb, 1e-6), 1.0 / 2.4) - 0.055;
    return float4(lerp(rgb * 12.92, hi, step(0.0031308, rgb)), 1);
}
)HLSL";

} // namespace ur::win
