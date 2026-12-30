#pragma once
// Shared HEVC path for single-surface NV12/P010 frames. No window, network
// or input dependencies. The GPU object owns the registered texture.
#include "EncoderMf.hpp"
#include "EncoderAmf.hpp"
#include "EncoderNvenc.hpp"
#include "GpuSelectWin.hpp"
#include "Packet.hpp"
#include <d3d11_1.h>
#include <memory>
#include <string_view>

namespace ur::win {
struct FrameEncoderWin {
    Microsoft::WRL::ComPtr<ID3D11Device> device;
    Microsoft::WRL::ComPtr<ID3D11DeviceContext> context;
    Microsoft::WRL::ComPtr<ID3D11Texture2D> texture;
    // Destruction order matters: NVENC unregisters texture before its release.
    std::unique_ptr<IEncoderWin> encoder;

    bool open(EncoderConfig& cfg, std::wstring_view backend) {
        Microsoft::WRL::ComPtr<IDXGIFactory1> factory;
        if (FAILED(CreateDXGIFactory1(IID_PPV_ARGS(&factory)))) return false;
        for (UINT index = 0; ; ++index) {
            Microsoft::WRL::ComPtr<IDXGIAdapter1> adapter;
            if (FAILED(factory->EnumAdapters1(index, &adapter))) return false;
            DXGI_ADAPTER_DESC1 desc{};
            if (FAILED(adapter->GetDesc1(&desc)) || isSoftwareOrRemoteAdapterDesc(desc)) continue;
            if (backend == L"nvenc" && !isNvidiaVendor(desc.VendorId)) continue;
            if (backend == L"amf" && !isAmdVendor(desc.VendorId)) continue;

            constexpr UINT flags = D3D11_CREATE_DEVICE_VIDEO_SUPPORT | D3D11_CREATE_DEVICE_BGRA_SUPPORT;
            if (FAILED(D3D11CreateDevice(adapter.Get(), D3D_DRIVER_TYPE_UNKNOWN, nullptr, flags,
                                         nullptr, 0, D3D11_SDK_VERSION, &device, nullptr, &context))) continue;
            Microsoft::WRL::ComPtr<ID3D10Multithread> mt;
            if (SUCCEEDED(device.As(&mt))) mt->SetMultithreadProtected(TRUE);
            D3D11_TEXTURE2D_DESC tex{};
            tex.Width = cfg.width;
            tex.Height = cfg.height;
            tex.MipLevels = tex.ArraySize = tex.SampleDesc.Count = 1;
            tex.Format = cfg.hdr10 ? DXGI_FORMAT_P010 : DXGI_FORMAT_NV12;
            tex.Usage = D3D11_USAGE_DEFAULT;
            tex.BindFlags = D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE;
            if (FAILED(device->CreateTexture2D(&tex, nullptr, &texture))) {
                tex.BindFlags = 0;
                if (FAILED(device->CreateTexture2D(&tex, nullptr, &texture))) continue;
            }
            cfg.vendorId = desc.VendorId;
            if (backend == L"nvenc") encoder = std::make_unique<EncoderNvenc>();
            else if (backend == L"amf") encoder = std::make_unique<EncoderAmf>();
            else encoder = std::make_unique<EncoderMf>();
            if (encoder->open(device.Get(), cfg)) return true;
            encoder.reset();
        }
    }
};

inline bool encodeOne(const FrameEncoderWin& gpu, const EncoderConfig& cfg, const ur::Packet& p, EncodedFrame& out) {
    auto& enc = *gpu.encoder;
    const bool key = p.seq == 1;
    const uint64_t pts = p.seq * 1000000ULL / cfg.fps;
    if (!enc.isAsync())
        return enc.encode(gpu.texture.Get(), pts, key, cfg.bitrateKbps, out.annexB, out.isKey);

    // A single GPU input surface is reused only after the encoder releases it.
    const FrameMeta meta{p.seq, 0, p.capture, p.submit, key, false};
    if (!enc.submitAsync(gpu.texture.Get(), 0, pts, key, meta)) return false;
    int slot = -1;
    FrameMeta completed{};
    return enc.popEncoded(out, slot, completed, 3000) == EncodeOutput::Frame
        && slot == 0 && completed.sourceIndex == p.seq;
}

 } // namespace ur::win
