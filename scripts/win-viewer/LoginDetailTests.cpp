// Only generated textures. No window, desktop, audio or input device.
#include "DecodedWin.hpp"
#include "GpuSelectWin.hpp"
#include "LoginDetailWin.hpp"
#include "LoginVisibility.hpp"

#include <d3d11_4.h>
#include <cstdio>
#include <stdexcept>
#include <utility>
#include <vector>

using Microsoft::WRL::ComPtr;
using namespace ur::win;

namespace {

void require(bool ok, const char *what) {
    if (!ok) throw std::runtime_error(what);
}

ComPtr<ID3D11Texture2D> make(ID3D11Device *gpu, DXGI_FORMAT format, UINT w, UINT h,
                           UINT pitch, const uint8_t *data, const uint8_t *second = nullptr) {
    D3D11_TEXTURE2D_DESC desc{};
    desc.Width = w;
    desc.Height = h;
    desc.MipLevels = desc.SampleDesc.Count = 1;
    desc.ArraySize = second ? 2u : 1u;
    desc.BindFlags = second ? 0u : D3D11_BIND_SHADER_RESOURCE;
    desc.Format = format;
    D3D11_SUBRESOURCE_DATA initial[] = {{data, pitch, 0}, {second, pitch, 0}};
    ComPtr<ID3D11Texture2D> texture;
    require(SUCCEEDED(gpu->CreateTexture2D(&desc, initial, &texture)), "synthetic texture");
    return texture;
}

void exercise(LoginDetailWin &gate, ID3D11Device *gpu, ID3D11DeviceContext *context) {
    constexpr UINT w = 62, h = 46, stride = 96, rows = 80;
    std::vector<uint8_t> black(stride * rows * 3 / 2, 0), pattern(black.size(), 128);
    for (UINT y = 0; y < rows; ++y) {
        for (UINT x = 0; x < stride; ++x) {
            // Padding and outer borders are high contrast. Both must be ignored.
            if (x < w / 16 || x >= w - w / 16 || y < h / 16 || y >= h - h / 16)
                pattern[y * stride + x] = ((x + y) & 1) ? 235 : 16;
        }
    }
    for (size_t i = stride * rows; i < pattern.size(); ++i) pattern[i] = (i & 1) ? 240 : 16;

    DecodedFrame array;
    array.texture = make(gpu, DXGI_FORMAT_NV12, stride, rows, stride, black.data(), pattern.data());
    require(!gate.hasDetail(array, w, h), "black array slice");
    array.slice = 1;
    require(!gate.hasDetail(array, w, h), "flat gray with padding and bright chroma");
    require(gate.hasDetail(array, stride, rows), "same slice has detailed padding");
    array.slice = 2;
    require(!gate.hasDetail(array, w, h), "invalid array slice");
    array.slice = 1;

    DecodedFrame split;
    split.texture = make(gpu, DXGI_FORMAT_R8_UNORM, stride, rows, stride, pattern.data());
    split.chroma = make(gpu, DXGI_FORMAT_R8G8_UNORM, stride / 2, rows / 2, stride,
                        pattern.data() + stride * rows);
    require(!gate.hasDetail(split, w, h), "two-plane crop");
    ComPtr<ID3D11ShaderResourceView> original;
    require(SUCCEEDED(gpu->CreateShaderResourceView(split.texture.Get(), nullptr, &original)),
            "sentinel view");
    context->PSSetShaderResources(0, 1, original.GetAddressOf());
    context->CSSetShaderResources(0, 1, original.GetAddressOf());

    // Five isolated pixels produce ten transitions per axis. Six produce
    // exactly twelve. Alternate above and below to catch stale readback.
    for (unsigned count : {5u, 6u, 0u, 6u}) {
        for (unsigned i = 0; i < 6; ++i) pattern[16 * stride + 12 + i * 4] = i < count ? 152 : 128;
        const bool expected = ur::loginHasDetail(pattern.data(), stride, w, h);
        require(expected == (count == 6), "reference threshold");
        context->UpdateSubresource(array.texture.Get(), 1, nullptr, pattern.data(), stride, 0);
        require(gate.hasDetail(array, w, h) == expected, "array threshold");
        array.slice = 0;
        require(!gate.hasDetail(array, w, h), "other slice remains black");
        array.slice = 1;
    }
    ComPtr<ID3D11ShaderResourceView> ps, cs;
    context->PSGetShaderResources(0, 1, &ps);
    context->CSGetShaderResources(0, 1, &cs);
    require(ps.Get() == original.Get() && cs.Get() == original.Get(), "preserve context bindings");
    ID3D11ShaderResourceView *empty = nullptr;
    context->PSSetShaderResources(0, 1, &empty);
    context->CSSetShaderResources(0, 1, &empty);

    require(!gate.hasDetail({}, w, h) && !gate.hasDetail(array, w + 1, h) &&
            !gate.hasDetail(array, stride + 2, rows) && !gate.hasDetail(array, 0, h),
            "invalid luma or dimensions");
    DecodedFrame reversed;
    reversed.texture = split.chroma;
    reversed.chroma = split.texture;
    require(!gate.hasDetail(reversed, w, h), "swapped planes");
    split.chroma.Reset();
    require(!gate.hasDetail(split, w, h), "missing UV plane");

    for (const auto &size : {std::pair{16u, 16u}, std::pair{638u, 358u}, std::pair{1920u, 1080u}}) {
        const auto [width, height] = size;
        std::vector<uint8_t> pixels(width * height * 3 / 2, 128);
        for (unsigned mode = 0; mode < 4; ++mode) {
            // Pixel grids are multiples of the sampling step so the full-HD
            // case exercises both floor-divided steps without aliasing.
            for (UINT y = 0; y < height; ++y) {
                for (UINT x = 0; x < width; ++x) {
                    const auto flip = mode == 0 ? x / 6 : mode == 1 ? y / 6 : x / 6 + y / 6;
                    pixels[y * width + x] = static_cast<uint8_t>(16 + (flip & 1) * (mode == 2 ? 23 : 24));
                }
            }
            const bool expected = ur::loginHasDetail(pixels.data(), width, width, height);
            require(expected == (mode == 3), "reference flat, noisy and detailed images");
            DecodedFrame single;
            single.texture = make(gpu, DXGI_FORMAT_NV12, width, height, width, pixels.data());
            require(gate.hasDetail(single, width, height) == expected, "NV12 SRV grid");
            split.texture = make(gpu, DXGI_FORMAT_R8_UNORM, width, height, width, pixels.data());
            split.chroma = make(gpu, DXGI_FORMAT_R8G8_UNORM, width / 2, height / 2, width,
                                pixels.data() + width * height);
            require(gate.hasDetail(split, width, height) == expected, "NVDEC plane grid");
        }
    }
}
} // namespace

int main() {
    try {
        ComPtr<IDXGIFactory1> factory;
        require(SUCCEEDED(CreateDXGIFactory1(IID_PPV_ARGS(&factory))), "adapter factory");
        const auto pref = preferredGpuVendorFromEnv();
        LoginDetailWin gate;
        unsigned tested = 0;
        for (UINT i = 0;; ++i) {
            ComPtr<IDXGIAdapter1> adapter;
            const HRESULT hr = factory->EnumAdapters1(i, &adapter);
            if (hr == DXGI_ERROR_NOT_FOUND) break;
            DXGI_ADAPTER_DESC1 info{};
            require(SUCCEEDED(hr) && SUCCEEDED(adapter->GetDesc1(&info)), "adapter enumeration");
            if (hardwareGpuPriority(info, pref) < 0 ||
                (pref != GpuVendorPref::Auto && !vendorMatchesPref(info.VendorId, pref))) continue;
            ComPtr<ID3D11Device> gpu;
            ComPtr<ID3D11DeviceContext> context;
            const D3D_FEATURE_LEVEL level = D3D_FEATURE_LEVEL_11_0;
            require(SUCCEEDED(D3D11CreateDevice(adapter.Get(), D3D_DRIVER_TYPE_UNKNOWN, nullptr,
                D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
                &level, 1, D3D11_SDK_VERSION, &gpu, nullptr, &context)), "device");
            ComPtr<ID3D11Multithread> lock;
            require(SUCCEEDED(context.As(&lock)), "multithread support");
            lock->SetMultithreadProtected(TRUE);
            exercise(gate, gpu.Get(), context.Get());
            ++tested;
            std::printf("PASS offscreen login detail %04X:%04X\n", info.VendorId, info.DeviceId);
        }
        require(tested > 0, "no hardware adapters");
        return 0;
    } catch (const std::exception &error) {
        std::fprintf(stderr, "LoginDetail test failed: %s\n", error.what());
        return 1;
    }
}
