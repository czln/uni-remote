#pragma once
static NSString *const kShader = @"#include <metal_stdlib>\n"
"using namespace metal;\n"
"struct V { float4 p [[position]]; float2 t; };\n"
"vertex V vs(uint i [[vertex_id]]) {\n"
"  float2 uv = float2(float((i << 1) & 2), float(i & 2));\n"
"  V o; o.p = float4(uv * float2(2.0, -2.0) + float2(-1.0, 1.0), 0.0, 1.0); o.t = uv; return o; }\n"
"fragment half4 fs(V in [[stage_in]], texture2d<float> y [[texture(0)]], texture2d<float> c [[texture(1)]]) {\n"
"  constexpr sampler s(filter::linear, address::clamp_to_edge);\n"
"  float l = (y.sample(s, in.t).r - 16.0 / 255.0) * (255.0 / 219.0);\n"
"  float2 uv = (c.sample(s, in.t).rg - 128.0 / 255.0) * (255.0 / 224.0);\n"
"  float3 rgb = float3(l + 1.5748 * uv.y, l - 0.1873 * uv.x - 0.4681 * uv.y, l + 1.8556 * uv.x);\n"
"  return half4(half3(saturate(rgb)), 1.0h); }\n";
