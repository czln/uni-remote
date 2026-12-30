#include "LoginDetailWin.hpp"
#include "DecodedWin.hpp"

#include <d3dcompiler.h>

#include <cstring>
#include <new>

namespace ur::win {
namespace {
using Microsoft::WRL::ComPtr;

// Match loginHasDetail in native/common/LoginVisibility.hpp. One group walks
// the grid in parallel and returns one bit. No pixels leave the GPU.
constexpr char shaderSource[] = R"HLSL(
Texture2D<float> luma : register(t0);
RWBuffer<uint> answer : register(u0);
groupshared uint horizontal;
groupshared uint vertical;

int code(uint x, uint y) {
    return int(round(255.0 * luma.Load(int3(x, y, 0))));
}

[numthreads(16, 16, 1)]
void detail(uint3 thread : SV_GroupThreadID, uint index : SV_GroupIndex) {
    if (index == 0) {
        horizontal = 0;
        vertical = 0;
    }
    GroupMemoryBarrierWithGroupSync();
    uint w, h;
    luma.GetDimensions(w, h);
    uint dx = max(1u, w / 320u), dy = max(1u, h / 180u);
    uint x0 = w / 16u, y0 = h / 16u;
    uint across = 0, down = 0;
    for (uint y = y0 + (thread.y + 1) * dy; y < h - y0; y += 16 * dy) {
        for (uint x = x0 + (thread.x + 1) * dx; x < w - x0; x += 16 * dx) {
            int current = code(x, y);
            across += abs(current - code(x - dx, y)) >= 24 ? 1u : 0u;
            down += abs(current - code(x, y - dy)) >= 24 ? 1u : 0u;
        }
    }
    InterlockedAdd(horizontal, across);
    InterlockedAdd(vertical, down);
    GroupMemoryBarrierWithGroupSync();
    if (index == 0) answer[0] = horizontal >= 12 && vertical >= 12 ? 1u : 0u;
}
)HLSL";

bool validTexture(ID3D11Texture2D *texture, DXGI_FORMAT format, UINT slice,
                  UINT width, UINT height, D3D11_TEXTURE2D_DESC &desc) noexcept {
    texture->GetDesc(&desc);
    return desc.Format == format && desc.Width >= width && desc.Height >= height &&
        desc.ArraySize > slice && desc.MipLevels == 1 && desc.SampleDesc.Count == 1;
}
} // namespace

struct LoginDetailWin::State {
    ComPtr<ID3D11Device> device;
    ComPtr<ID3D11DeviceContext> immediate, deferred;
    ComPtr<ID3D11ComputeShader> shader;
    ComPtr<ID3D11Buffer> result, staging;
    ComPtr<ID3D11UnorderedAccessView> output;

    bool init(ID3D11Device *gpu) noexcept {
        device = gpu;
        gpu->GetImmediateContext(&immediate);
        ComPtr<ID3DBlob> blob;
        if (!immediate || FAILED(gpu->CreateDeferredContext(0, &deferred)) ||
            FAILED(D3DCompile(shaderSource, sizeof(shaderSource) - 1, "LoginDetail",
                              nullptr, nullptr, "detail", "cs_5_0",
                              D3DCOMPILE_ENABLE_STRICTNESS | D3DCOMPILE_OPTIMIZATION_LEVEL3,
                              0, &blob, nullptr)) ||
            FAILED(gpu->CreateComputeShader(blob->GetBufferPointer(), blob->GetBufferSize(),
                                             nullptr, &shader))) return false;

        D3D11_BUFFER_DESC desc{};
        desc.ByteWidth = sizeof(UINT);
        desc.BindFlags = D3D11_BIND_UNORDERED_ACCESS;
        if (FAILED(gpu->CreateBuffer(&desc, nullptr, &result))) return false;
        D3D11_UNORDERED_ACCESS_VIEW_DESC view{};
        view.Format = DXGI_FORMAT_R32_UINT;
        view.ViewDimension = D3D11_UAV_DIMENSION_BUFFER;
        view.Buffer.NumElements = 1;
        if (FAILED(gpu->CreateUnorderedAccessView(result.Get(), &view, &output))) return false;
        desc.Usage = D3D11_USAGE_STAGING;
        desc.BindFlags = 0;
        desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
        return SUCCEEDED(gpu->CreateBuffer(&desc, nullptr, &staging));
    }

    bool inspect(const DecodedFrame &frame, const D3D11_TEXTURE2D_DESC &source,
                 UINT width, UINT height) noexcept {
        ID3D11Texture2D *texture = frame.texture.Get();
        ComPtr<ID3D11Texture2D> cropped;
        // Many decoder surfaces cannot be sampled directly. Restrict the
        // temporary texture to one visible slice and exclude codec padding.
        if (source.ArraySize != 1 || source.Width != width || source.Height != height ||
            (source.BindFlags & D3D11_BIND_DECODER) || !(source.BindFlags & D3D11_BIND_SHADER_RESOURCE)) {
            D3D11_TEXTURE2D_DESC desc{};
            desc.Width = width;
            desc.Height = height;
            desc.Format = source.Format;
            desc.ArraySize = desc.MipLevels = desc.SampleDesc.Count = 1;
            desc.BindFlags = D3D11_BIND_SHADER_RESOURCE;
            if (FAILED(device->CreateTexture2D(&desc, nullptr, &cropped))) return false;
            texture = cropped.Get();
        }
        D3D11_SHADER_RESOURCE_VIEW_DESC srv{};
        srv.Format = DXGI_FORMAT_R8_UNORM;
        srv.ViewDimension = D3D11_SRV_DIMENSION_TEXTURE2D;
        srv.Texture2D.MipLevels = 1;
        ComPtr<ID3D11ShaderResourceView> luma;
        if (FAILED(device->CreateShaderResourceView(texture, &srv, &luma))) return false;

        // One execution on the multithread-protected immediate context
        // preserves the presenter's bindings even between draw calls.
        if (cropped) {
            const D3D11_BOX box{0, 0, 0, width, height, 1};
            deferred->CopySubresourceRegion(cropped.Get(), 0, 0, 0, 0,
                                            frame.texture.Get(), frame.slice, &box);
        }
        deferred->CSSetShader(shader.Get(), nullptr, 0);
        deferred->CSSetShaderResources(0, 1, luma.GetAddressOf());
        deferred->CSSetUnorderedAccessViews(0, 1, output.GetAddressOf(), nullptr);
        deferred->Dispatch(1, 1, 1);
        ComPtr<ID3D11CommandList> list;
        // FALSE resets the recording context and releases its frame bindings.
        if (FAILED(deferred->FinishCommandList(FALSE, &list))) {
            deferred.Reset();
            return false;
        }
        constexpr UINT zero[4]{};
        immediate->ClearUnorderedAccessViewUint(output.Get(), zero);
        immediate->ExecuteCommandList(list.Get(), TRUE);
        immediate->CopyResource(staging.Get(), result.Get());
        D3D11_MAPPED_SUBRESOURCE mapped{};
        if (FAILED(immediate->Map(staging.Get(), 0, D3D11_MAP_READ, 0, &mapped))) return false;
        UINT value = 0;
        if (mapped.pData) std::memcpy(&value, mapped.pData, sizeof(value));
        immediate->Unmap(staging.Get(), 0);
        return value == 1 && SUCCEEDED(device->GetDeviceRemovedReason());
    }
};

LoginDetailWin::LoginDetailWin() noexcept = default;
LoginDetailWin::~LoginDetailWin() = default;

bool LoginDetailWin::hasDetail(const DecodedFrame &frame, uint32_t width, uint32_t height) noexcept {
    if (!frame.texture || width < 16 || height < 16 || width > 1920 || height > 1080 ||
        ((width | height) & 1u)) return false;
    D3D11_TEXTURE2D_DESC source{};
    const auto expected = frame.chroma ? DXGI_FORMAT_R8_UNORM : DXGI_FORMAT_NV12;
    if (!validTexture(frame.texture.Get(), expected, frame.slice, width, height, source)) return false;
    ComPtr<ID3D11Device> gpu;
    frame.texture->GetDevice(&gpu);
    if (!gpu || gpu->GetFeatureLevel() < D3D_FEATURE_LEVEL_11_0) return false;
    if (frame.chroma) {
        D3D11_TEXTURE2D_DESC uv{};
        ComPtr<ID3D11Device> other;
        frame.chroma->GetDevice(&other);
        if (frame.slice || other.Get() != gpu.Get() ||
            !validTexture(frame.chroma.Get(), DXGI_FORMAT_R8G8_UNORM, 0,
                          width / 2, height / 2, uv)) return false;
    }
    if (!state_ || state_->device.Get() != gpu.Get()) {
        state_.reset(new (std::nothrow) State);
        if (!state_ || !state_->init(gpu.Get())) {
            state_.reset();
            return false;
        }
    }
    return state_->deferred && state_->inspect(frame, source, width, height);
}

} // namespace ur::win
