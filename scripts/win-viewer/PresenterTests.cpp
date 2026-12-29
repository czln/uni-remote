// Console-only D3D11 test. All inputs are synthetic, all outputs are private
// textures. No HWND, desktop capture, swap-chain presentation or user input.
#ifndef UR_VIEWER_PRESENT_TEST
#error "Build only with the offscreen presenter test target"
#endif

#include "PresenterWin.hpp"
#include "GpuSelectWin.hpp"

#include <wrl/client.h>
#include <array>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <stdexcept>
#include <vector>

using Microsoft::WRL::ComPtr;
using namespace ur::win;

namespace {

// Deliberately include both horizontal and vertical decoder padding, and
// choose a visible size that does not end on a macroblock boundary.
constexpr UINT imageWidth = 22, imageHeight = 18;
constexpr UINT codedWidth = 32, codedHeight = 32;
constexpr UINT cutX = 10, cutY = 8;

void require(bool value, const char *what) {
    if (!value) throw std::runtime_error(what);
}

void check(HRESULT hr, const char *what) {
    if (FAILED(hr)) {
        std::fprintf(stderr, "%s HRESULT 0x%08lx\n", what, static_cast<unsigned long>(hr));
        throw std::runtime_error(what);
    }
}

struct Yuv { unsigned y, u, v; };
struct Rgb { int r, g, b; };

// Upper row black/white, lower row red and either blue or 100-nit gray.
// Values are independent BT.709 and BT.2020 NCL video-range reference codes.
constexpr std::array<Yuv, 4> nv12{{
    {16, 128, 128}, {235, 128, 128}, {63, 102, 240}, {32, 240, 118}
}};
constexpr std::array<Yuv, 4> p010{{
    {64, 512, 512}, {940, 512, 512}, {294, 387, 960}, {509, 512, 512}
}};

template<class T>
std::vector<T> makePattern(bool uniform, UINT w, UINT h) {
    constexpr bool hdr = sizeof(T) == 2;
    const auto &colors = hdr ? p010 : nv12;
    constexpr unsigned shift = hdr ? 6u : 0u;
    // Saturated green padding makes a missing crop or half-height UV copy fail.
    std::vector<T> data(w * h * 3 / 2, T{0});
    for (UINT y = 0; y < imageHeight; ++y) {
        for (UINT x = 0; x < imageWidth; ++x) {
            const unsigned index = (y >= cutY ? 2u : 0u) + (x >= cutX ? 1u : 0u);
            const Yuv color = colors[uniform ? 1u : index];
            data[y * w + x] = static_cast<T>(color.y << shift);
            if (!(x & 1u) && !(y & 1u)) {
                const UINT uv = w * h + (y / 2) * w + x;
                data[uv] = static_cast<T>(color.u << shift);
                data[uv + 1] = static_cast<T>(color.v << shift);
            }
        }
    }
    return data;
}

ComPtr<ID3D11Texture2D> makeTexture(ID3D11Device *device, DXGI_FORMAT format,
                                     UINT w, UINT h, UINT pitch,
                                     const void *data, const void *slice1 = nullptr) {
    D3D11_TEXTURE2D_DESC desc{};
    desc.Width = w;
    desc.Height = h;
    desc.ArraySize = slice1 ? 2u : 1u;
    desc.MipLevels = 1;
    desc.Format = format;
    desc.SampleDesc.Count = 1;
    desc.BindFlags = slice1 ? 0u : D3D11_BIND_SHADER_RESOURCE;
    D3D11_SUBRESOURCE_DATA init[] = {{data, pitch, 0}, {slice1, pitch, 0}};
    ComPtr<ID3D11Texture2D> texture;
    check(device->CreateTexture2D(&desc, init, &texture), "create synthetic input");
    return texture;
}

void verify(ID3D11Device *device, ID3D11DeviceContext *context, PresenterWin &presenter,
            UINT scale, bool hdr, bool outputHdr, bool uniform = false) {
    require(presenter.lastPresented() && presenter.outputHdr() == outputHdr, "draw state");
    auto *target = presenter.offscreenTarget();
    require(target != nullptr, "missing render target");
    D3D11_TEXTURE2D_DESC desc{};
    target->GetDesc(&desc);
    require(desc.Width == imageWidth * scale && desc.Height == imageHeight * scale,
            "incorrect render size");
    require(desc.Format == (hdr ? DXGI_FORMAT_R10G10B10A2_UNORM : DXGI_FORMAT_B8G8R8A8_UNORM),
            "incorrect render format");
    desc.BindFlags = 0;
    desc.Usage = D3D11_USAGE_STAGING;
    desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    ComPtr<ID3D11Texture2D> staging;
    check(device->CreateTexture2D(&desc, nullptr, &staging), "create test readback");
    context->CopyResource(staging.Get(), target);
    D3D11_MAPPED_SUBRESOURCE mapped{};
    check(context->Map(staging.Get(), 0, D3D11_MAP_READ, 0, &mapped), "test readback");
    const int white = hdr ? 1023 : 255;
    // 509 maps to PQ 0.508 or to sRGB ~0.730 after 100 / 203 nit normalization.
    const int gray = outputHdr ? 520 : 747;
    const std::array<Rgb, 4> expected{{
        {0, 0, 0}, {white, white, white}, {white, 0, 0},
        hdr ? Rgb{gray, gray, gray} : Rgb{0, 0, white}
    }};
    bool passed = true;
    for (UINT y = 0; y < desc.Height && passed; ++y) {
        for (UINT x = 0; x < desc.Width; ++x) {
            // Skip the known chroma interpolation band at the color steps.
            // Always check the four outermost edges for decoder padding bleed.
            if (!uniform && ((x >= (cutX - 2) * scale && x < (cutX + 2) * scale) ||
                             (y >= (cutY - 2) * scale && y < (cutY + 2) * scale))) continue;
            const unsigned index = (y >= cutY * scale ? 2u : 0u) + (x >= cutX * scale ? 1u : 0u);
            const Rgb ref = expected[uniform ? 1u : index];
            uint32_t px = 0;
            std::memcpy(&px, static_cast<const uint8_t *>(mapped.pData) +
                        y * mapped.RowPitch + x * 4u, sizeof(px));
            const Rgb got = hdr
                ? Rgb{int(px & 1023u), int((px >> 10) & 1023u), int((px >> 20) & 1023u)}
                : Rgb{int((px >> 16) & 255u), int((px >> 8) & 255u), int(px & 255u)};
            const int tolerance = hdr ? 5 : 2;
            if (std::abs(ref.r - got.r) > tolerance || std::abs(ref.g - got.g) > tolerance ||
                std::abs(ref.b - got.b) > tolerance ||
                (hdr ? (px >> 30) != 3u : (px >> 24) != 255u)) {
                std::fprintf(stderr, "pixel (%u,%u) expected %d/%d/%d got %d/%d/%d\n",
                             x, y, ref.r, ref.g, ref.b, got.r, got.g, got.b);
                passed = false;
                break;
            }
        }
    }
    context->Unmap(staging.Get(), 0);
    require(passed, "pixel comparison");
}

template<class T>
void exercise(ID3D11Device *device, ID3D11DeviceContext *context, bool outputHdr) {
    constexpr bool hdr = sizeof(T) == 2;
    const ur::StreamFormat format{imageWidth, imageHeight, 120, 40000, true, hdr};
    PresenterWin presenter;
    auto odd = format;
    ++odd.height;
    require(!presenter.openOffscreen(device, odd), "odd 4:2:0 frame size accepted");
    require(presenter.openOffscreen(device, format, outputHdr), "open offscreen GPU");
    require(presenter.redraw(imageWidth, imageHeight, false) && !presenter.lastPresented(),
            "redraw before first frame");
    const auto pattern = makePattern<T>(false, codedWidth, codedHeight);
    const auto white = makePattern<T>(true, codedWidth, codedHeight);
    constexpr UINT pitch = codedWidth * sizeof(T);
    auto array = makeTexture(device, hdr ? DXGI_FORMAT_P010 : DXGI_FORMAT_NV12,
                             codedWidth, codedHeight, pitch, white.data(), pattern.data());
    require(!presenter.present(array.Get(), 2, imageWidth, imageHeight, false),
            "out-of-bounds array slice accepted");
    require(presenter.present(array.Get(), 1, imageWidth, imageHeight, false), "decoder array draw");
    verify(device, context, presenter, 1, hdr, outputHdr);
    // Overwrite the decoder-owned surface. Redraw must use the old private copy.
    context->UpdateSubresource(array.Get(), 1, nullptr, white.data(), pitch, 0);
    require(presenter.redraw(0, 0, false) && !presenter.lastPresented(),
            "redraw while minimized");
    require(presenter.redraw(2 * imageWidth, 2 * imageHeight, true), "static resize");
    verify(device, context, presenter, 2, hdr, outputHdr);
    require(presenter.present(array.Get(), 0, 0, 0, false) && !presenter.lastPresented(),
            "zero-sized layout");
    require(presenter.redraw(imageWidth, imageHeight, false), "restore from zero-sized layout");
    verify(device, context, presenter, 1, hdr, outputHdr, true);

    constexpr UINT planePitch = imageWidth * sizeof(T);
    const auto planes = makePattern<T>(false, imageWidth, imageHeight);
    auto luma = makeTexture(device, hdr ? DXGI_FORMAT_R16_UNORM : DXGI_FORMAT_R8_UNORM,
                            imageWidth, imageHeight, planePitch, planes.data());
    auto chroma = makeTexture(device, hdr ? DXGI_FORMAT_R16G16_UNORM : DXGI_FORMAT_R8G8_UNORM,
                              imageWidth / 2, imageHeight / 2, planePitch,
                              planes.data() + imageWidth * imageHeight);
    require(!presenter.presentPlanes(chroma.Get(), luma.Get(), imageWidth, imageHeight, false),
            "reversed planes accepted");
    require(!presenter.lastPresented() && presenter.redraw(imageWidth, imageHeight, false),
            "lost cached frame on invalid input");
    verify(device, context, presenter, 1, hdr, outputHdr, true);
    require(presenter.presentPlanes(luma.Get(), chroma.Get(), imageWidth, imageHeight, false),
            "separate planes draw");
    verify(device, context, presenter, 1, hdr, outputHdr);
    const auto overwrite = makePattern<T>(true, imageWidth, imageHeight);
    context->UpdateSubresource(luma.Get(), 0, nullptr, overwrite.data(), planePitch, 0);
    context->UpdateSubresource(chroma.Get(), 0, nullptr,
                               overwrite.data() + imageWidth * imageHeight, planePitch, 0);
    luma.Reset();
    chroma.Reset();
    require(presenter.redraw(3 * imageWidth, 3 * imageHeight, false), "plane cache resize");
    verify(device, context, presenter, 3, hdr, outputHdr);
    presenter.close();
    presenter.close();
    require(!presenter.offscreenTarget() && !presenter.lastPresented() &&
            !presenter.redraw(imageWidth, imageHeight, false), "stale state after close");
    std::printf("PASS %s to %s array, planes, crop, cache and resize\n",
                hdr ? "P010" : "NV12", outputHdr ? "HDR" : "SDR");
}

} // namespace

int main() {
    try {
        ComPtr<IDXGIFactory1> factory;
        check(CreateDXGIFactory1(IID_PPV_ARGS(&factory)), "create hardware factory");
        const auto pref = preferredGpuVendorFromEnv();
        unsigned tested = 0;
        for (UINT i = 0;; ++i) {
            ComPtr<IDXGIAdapter1> adapter;
            const HRESULT hr = factory->EnumAdapters1(i, &adapter);
            if (hr == DXGI_ERROR_NOT_FOUND) break;
            check(hr, "enumerate hardware adapter");
            DXGI_ADAPTER_DESC1 info{};
            check(adapter->GetDesc1(&info), "read adapter capabilities");
            if (hardwareGpuPriority(info, pref) < 0 ||
                (pref != GpuVendorPref::Auto && !vendorMatchesPref(info.VendorId, pref))) continue;
            std::printf("Hardware adapter %04X:%04X\n", info.VendorId, info.DeviceId);
            ComPtr<ID3D11Device> device;
            ComPtr<ID3D11DeviceContext> context;
            const D3D_FEATURE_LEVEL level = D3D_FEATURE_LEVEL_11_0;
            check(D3D11CreateDevice(adapter.Get(), D3D_DRIVER_TYPE_UNKNOWN, nullptr,
                D3D11_CREATE_DEVICE_BGRA_SUPPORT, &level, 1, D3D11_SDK_VERSION,
                &device, nullptr, &context), "create hardware device");
            exercise<uint8_t>(device.Get(), context.Get(), false);
            exercise<uint16_t>(device.Get(), context.Get(), true);
            exercise<uint16_t>(device.Get(), context.Get(), false);
            ++tested;
        }
        require(tested != 0, "no eligible hardware adapter for presenter tests");
        return 0;
    } catch (const std::exception &error) {
        std::fprintf(stderr, "Presenter test failed: %s\n", error.what());
        return 1;
    }
}
