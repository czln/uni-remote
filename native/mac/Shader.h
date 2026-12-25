#pragma once
static NSString *const kShader = @"#include <metal_stdlib>\n"
"using namespace metal;\n"
"struct V { float4 p [[position]]; float2 t; };\n"
"vertex V vs(uint i [[vertex_id]]) {\n"
"  float2 uv = float2(float((i << 1) & 2), float(i & 2));\n"
"  V o; o.p = float4(uv * float2(2.0, -2.0) + float2(-1.0, 1.0), 0.0, 1.0); o.t = uv; return o; }\n"
"fragment half4 fs(V in [[stage_in]], texture2d<half> y [[texture(0)]], texture2d<half> c [[texture(1)]]) {\n"
"  constexpr sampler s(filter::linear, address::clamp_to_edge);\n"
"  half l = (y.sample(s, in.t).r - (16.0h / 255.0h)) * (255.0h / 219.0h);\n"
"  half2 uv = (c.sample(s, in.t).rg - (128.0h / 255.0h)) * (255.0h / 224.0h);\n"
"  half3 rgb = half3(l + 1.5748h * uv.y, l - 0.1873h * uv.x - 0.4681h * uv.y, l + 1.8556h * uv.x);\n"
"  return half4(saturate(rgb), 1.0h); }\n";
