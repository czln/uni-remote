#include "PresenterWin.hpp"
#include "ViewerShaderWin.hpp"

#include <d3dcompiler.h>
#include <dxgi1_6.h>
#include <wrl/client.h>

#include <utility>

using Microsoft::WRL::ComPtr;

namespace ur::win {
namespace {

constexpr auto hdrSpace = DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020;
constexpr auto sdrSpace = DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709;

bool ourWindow(HWND window) noexcept {
    DWORD pid = 0;
    return window && GetWindowThreadProcessId(window, &pid) && pid == GetCurrentProcessId();
}

// Enumerate all adapters: the display driving the window can differ from
// the GPU decoding the stream, especially on hybrid graphics laptops.
bool activeHdr(IDXGIFactory1 *factory, HMONITOR monitor) noexcept {
    if (!factory || !monitor) return false;
    for (UINT i = 0;; ++i) {
        ComPtr<IDXGIAdapter1> adapter;
        if (FAILED(factory->EnumAdapters1(i, &adapter))) return false;
        for (UINT j = 0;; ++j) {
            ComPtr<IDXGIOutput> output;
            if (FAILED(adapter->EnumOutputs(j, &output))) break;
            ComPtr<IDXGIOutput6> advanced;
            DXGI_OUTPUT_DESC1 info{};
            if (SUCCEEDED(output.As(&advanced)) && SUCCEEDED(advanced->GetDesc1(&info)) &&
                info.AttachedToDesktop && info.Monitor == monitor) {
                return info.ColorSpace == hdrSpace;
            }
        }
    }
}

bool compile(const char *entry, const char *profile, ComPtr<ID3DBlob> &blob) {
    return SUCCEEDED(D3DCompile(viewerShaderSource, sizeof(viewerShaderSource) - 1u,
        "UniRemoteViewer", nullptr, nullptr, entry, profile,
        D3DCOMPILE_ENABLE_STRICTNESS | D3DCOMPILE_OPTIMIZATION_LEVEL3, 0,
        blob.ReleaseAndGetAddressOf(), nullptr));
}

bool canTear(IDXGIFactory2 *factory) {
    ComPtr<IDXGIFactory5> modern;
    BOOL allow = FALSE;
    return SUCCEEDED(factory->QueryInterface(IID_PPV_ARGS(&modern))) &&
           SUCCEEDED(modern->CheckFeatureSupport(DXGI_FEATURE_PRESENT_ALLOW_TEARING,
                                                  &allow, sizeof(allow))) && allow;
}

} // namespace

struct PresenterWin::State {
    HWND child = nullptr;
    HWND parent = nullptr;
    ComPtr<ID3D11Device> device;
    ComPtr<ID3D11DeviceContext> context;
    ComPtr<ID3D11VertexShader> vertex;
    ComPtr<ID3D11PixelShader> normal;
    ComPtr<ID3D11PixelShader> toneMap;
    ComPtr<ID3D11SamplerState> sampler;

    // Decoder arrays often lack SRV bind flags. Keep one frame on the GPU
    // for immediate sample return and redraw, either in a single NV12/P010
    // texture (Media Foundation) or two separate Y/UV textures (NVDEC).
    ComPtr<ID3D11Texture2D> image;
    ComPtr<ID3D11Texture2D> splitUv;
    ComPtr<ID3D11ShaderResourceView> yView;
    ComPtr<ID3D11ShaderResourceView> uvView;
    D3D11_TEXTURE2D_DESC imageDesc{};
    bool haveImage = false;

    ComPtr<IDXGISwapChain3> swap;
    ComPtr<ID3D11RenderTargetView> target;
    ComPtr<IDXGIFactory1> outputFactory;
    HMONITOR monitor = nullptr;
    HANDLE latency = nullptr;
    UINT flags = 0;
    UINT width = 0, height = 0;
    bool needCredit = true;
    bool occluded = false;
    bool hdr = false;
    bool outputHdr = false;
    bool presented = false;
#ifdef UR_VIEWER_PRESENT_TEST
    ComPtr<ID3D11Texture2D> offscreen;
#endif

    ~State() {
        if (latency) CloseHandle(latency);
        target.Reset();
        swap.Reset();
        // D3D11 defers resource destruction. Drain commands without waiting for
        // a fence or holding our own mutex across a window-system operation.
        if (context) {
            context->VSSetShader(nullptr, nullptr, 0);
            context->PSSetShader(nullptr, nullptr, 0);
            ID3D11SamplerState *empty = nullptr;
            context->PSSetSamplers(0, 1, &empty);
            context->Flush();
        }
    }

    bool init(ID3D11Device *gpu, const StreamFormat &format) {
        if (!gpu || gpu->GetFeatureLevel() < D3D_FEATURE_LEVEL_11_0 ||
            format.width < 16 || format.width > 3840 || (format.width & 1) ||
            format.height < 16 || format.height > 2160 || (format.height & 1)) return false;
        device = gpu;
        gpu->GetImmediateContext(&context);
        if (!context) return false;
        hdr = format.hdr;
        imageDesc.Width = static_cast<UINT>(format.width);
        imageDesc.Height = static_cast<UINT>(format.height);
        imageDesc.MipLevels = 1;
        imageDesc.ArraySize = 1;
        imageDesc.Format = hdr ? DXGI_FORMAT_P010 : DXGI_FORMAT_NV12;
        imageDesc.SampleDesc.Count = 1;
        imageDesc.BindFlags = D3D11_BIND_SHADER_RESOURCE;

        ComPtr<ID3DBlob> blob;
        if (!compile("fullscreen", "vs_5_0", blob) ||
            FAILED(gpu->CreateVertexShader(blob->GetBufferPointer(), blob->GetBufferSize(),
                                           nullptr, &vertex))) return false;
        if (!compile(hdr ? "hdr" : "sdr", "ps_5_0", blob) ||
            FAILED(gpu->CreatePixelShader(blob->GetBufferPointer(), blob->GetBufferSize(),
                                          nullptr, &normal))) return false;
        if (hdr && (!compile("hdrToSdr", "ps_5_0", blob) ||
            FAILED(gpu->CreatePixelShader(blob->GetBufferPointer(), blob->GetBufferSize(),
                                          nullptr, &toneMap)))) return false;
        D3D11_SAMPLER_DESC desc{};
        desc.Filter = D3D11_FILTER_MIN_MAG_LINEAR_MIP_POINT;
        desc.AddressU = desc.AddressV = desc.AddressW = D3D11_TEXTURE_ADDRESS_CLAMP;
        desc.ComparisonFunc = D3D11_COMPARISON_NEVER;
        desc.MaxAnisotropy = 1;
        desc.MaxLOD = D3D11_FLOAT32_MAX;
        return SUCCEEDED(gpu->CreateSamplerState(&desc, &sampler));
    }

    DXGI_FORMAT yFormat() const noexcept {
        return hdr ? DXGI_FORMAT_R16_UNORM : DXGI_FORMAT_R8_UNORM;
    }

    DXGI_FORMAT uvFormat() const noexcept {
        return hdr ? DXGI_FORMAT_R16G16_UNORM : DXGI_FORMAT_R8G8_UNORM;
    }

    bool ensureStorage(bool split) {
        if (image && (splitUv.Get() != nullptr) == split) return true;
        D3D11_TEXTURE2D_DESC desc = imageDesc;
        if (split) desc.Format = yFormat();
        ComPtr<ID3D11Texture2D> first, second;
        ComPtr<ID3D11ShaderResourceView> y, uv;
        if (FAILED(device->CreateTexture2D(&desc, nullptr, &first))) return false;
        if (split) {
            desc.Width /= 2;
            desc.Height /= 2;
            desc.Format = uvFormat();
            if (FAILED(device->CreateTexture2D(&desc, nullptr, &second))) return false;
        }
        D3D11_SHADER_RESOURCE_VIEW_DESC view{};
        view.ViewDimension = D3D11_SRV_DIMENSION_TEXTURE2D;
        view.Texture2D.MipLevels = 1;
        view.Format = yFormat();
        if (FAILED(device->CreateShaderResourceView(first.Get(), &view, &y))) return false;
        view.Format = uvFormat();
        if (FAILED(device->CreateShaderResourceView(split ? second.Get() : first.Get(),
                                                     &view, &uv))) return false;
        image = std::move(first);
        splitUv = std::move(second);
        yView = std::move(y);
        uvView = std::move(uv);
        return true;
    }

    bool validSource(ID3D11Texture2D *texture, UINT slice, DXGI_FORMAT expected,
                     UINT w, UINT h) const {
        if (!texture) return false;
        D3D11_TEXTURE2D_DESC source{};
        texture->GetDesc(&source);
        if (source.Format != expected || source.Width < w ||
            source.Height < h || source.SampleDesc.Count != 1 ||
            source.MipLevels != 1 || slice >= source.ArraySize) return false;
        ComPtr<ID3D11Device> owner;
        texture->GetDevice(&owner);
        return owner.Get() == device.Get();
    }

    bool cache(ID3D11Texture2D *texture, uint32_t slice) {
        if (!validSource(texture, slice, imageDesc.Format, imageDesc.Width, imageDesc.Height) ||
            !ensureStorage(false)) return false;
        const D3D11_BOX crop{0, 0, 0, imageDesc.Width, imageDesc.Height, 1};
        // Both video planes occupy a single D3D11 subresource per array slice.
        context->CopySubresourceRegion(image.Get(), 0, 0, 0, 0, texture, slice, &crop);
        haveImage = true;
        return true;
    }

    bool cachePlanes(ID3D11Texture2D *luma, ID3D11Texture2D *chroma) {
        const UINT w = imageDesc.Width, h = imageDesc.Height;
        if (!validSource(luma, 0, yFormat(), w, h) ||
            !validSource(chroma, 0, uvFormat(), w / 2, h / 2) ||
            !ensureStorage(true)) return false;
        const D3D11_BOX yCrop{0, 0, 0, w, h, 1};
        const D3D11_BOX uvCrop{0, 0, 0, w / 2, h / 2, 1};
        context->CopySubresourceRegion(image.Get(), 0, 0, 0, 0, luma, 0, &yCrop);
        context->CopySubresourceRegion(splitUv.Get(), 0, 0, 0, 0, chroma, 0, &uvCrop);
        haveImage = true;
        return true;
    }

    DXGI_FORMAT backFormat() const noexcept {
        return hdr ? DXGI_FORMAT_R10G10B10A2_UNORM : DXGI_FORMAT_B8G8R8A8_UNORM;
    }

    bool createSwap(UINT w, UINT h) {
        ComPtr<IDXGIDevice> dxgi;
        ComPtr<IDXGIAdapter> adapter;
        ComPtr<IDXGIFactory2> factory;
        if (FAILED(device.As(&dxgi)) || FAILED(dxgi->GetAdapter(&adapter)) ||
            FAILED(adapter->GetParent(IID_PPV_ARGS(&factory)))) return false;

        DXGI_SWAP_CHAIN_DESC1 desc{};
        desc.Width = w;
        desc.Height = h;
        desc.Format = backFormat();
        desc.SampleDesc.Count = 1;
        desc.BufferUsage = DXGI_USAGE_RENDER_TARGET_OUTPUT;
        desc.BufferCount = 2;
        desc.Scaling = DXGI_SCALING_STRETCH;
        desc.SwapEffect = DXGI_SWAP_EFFECT_FLIP_DISCARD;
        desc.AlphaMode = DXGI_ALPHA_MODE_IGNORE;
        desc.Flags = DXGI_SWAP_CHAIN_FLAG_FRAME_LATENCY_WAITABLE_OBJECT;
        if (canTear(factory.Get())) desc.Flags |= DXGI_SWAP_CHAIN_FLAG_ALLOW_TEARING;
        ComPtr<IDXGISwapChain1> chain;
        auto create = [&] {
            return SUCCEEDED(factory->CreateSwapChainForHwnd(device.Get(), child, &desc,
                              nullptr, nullptr, chain.ReleaseAndGetAddressOf()));
        };
        if (!create()) {
            // Some older drivers restrict waitable or tearing chains.
            desc.Flags = 0;
            if (!create()) return false;
        }
        if (FAILED(chain.As(&swap))) return false;
        flags = desc.Flags;
        (void)factory->MakeWindowAssociation(child, DXGI_MWA_NO_ALT_ENTER | DXGI_MWA_NO_WINDOW_CHANGES);
        if (flags & DXGI_SWAP_CHAIN_FLAG_FRAME_LATENCY_WAITABLE_OBJECT) {
            (void)swap->SetMaximumFrameLatency(1);
            latency = swap->GetFrameLatencyWaitableObject();
        } else {
            ComPtr<IDXGIDevice1> limited;
            if (SUCCEEDED(dxgi.As(&limited))) (void)limited->SetMaximumFrameLatency(1);
        }
        return true;
    }

    bool updateColor(bool resized) {
        if (!hdr) return true;
        const HMONITOR next = MonitorFromWindow(parent, MONITOR_DEFAULTTONEAREST);
        const bool refresh = !outputFactory || !outputFactory->IsCurrent();
        if (!refresh && !resized && monitor == next) return true;
        if (refresh) {
            outputFactory.Reset();
            (void)CreateDXGIFactory1(IID_PPV_ARGS(&outputFactory));
        }
        monitor = next;
        UINT support = 0;
        if (activeHdr(outputFactory.Get(), next) &&
            SUCCEEDED(swap->CheckColorSpaceSupport(hdrSpace, &support)) &&
            (support & DXGI_SWAP_CHAIN_COLOR_SPACE_SUPPORT_FLAG_PRESENT) &&
            SUCCEEDED(swap->SetColorSpace1(hdrSpace))) {
            outputHdr = true;
            return true;
        }
        outputHdr = false;
        return SUCCEEDED(swap->SetColorSpace1(sdrSpace));
    }

    bool resize(UINT w, UINT h) {
        // Both the backbuffer and its RTV must be unbound before ResizeBuffers.
        // Every draw releases its OM binding before Present.
        target.Reset();
        ComPtr<ID3D11Texture2D> back;
#ifdef UR_VIEWER_PRESENT_TEST
        if (!child) {
            D3D11_TEXTURE2D_DESC desc{};
            desc.Width = w;
            desc.Height = h;
            desc.MipLevels = 1;
            desc.ArraySize = 1;
            desc.Format = backFormat();
            desc.SampleDesc.Count = 1;
            desc.BindFlags = D3D11_BIND_RENDER_TARGET;
            if (FAILED(device->CreateTexture2D(&desc, nullptr, &back))) return false;
            offscreen = back;
        } else
#endif
        {
            if (!swap) {
                if (!createSwap(w, h)) return false;
            } else if (FAILED(swap->ResizeBuffers(0, w, h, DXGI_FORMAT_UNKNOWN, flags))) {
                return false;
            }
            if (FAILED(swap->GetBuffer(0, IID_PPV_ARGS(&back)))) return false;
        }
        if (FAILED(device->CreateRenderTargetView(back.Get(), nullptr, &target))) return false;
        width = w;
        height = h;
        return true;
    }

    void draw() {
        ID3D11ShaderResourceView *planes[] = {yView.Get(), uvView.Get()};
        const D3D11_VIEWPORT vp{0.0f, 0.0f, static_cast<float>(width),
                                static_cast<float>(height), 0.0f, 1.0f};
        context->RSSetState(nullptr);
        context->RSSetViewports(1, &vp);
        context->IASetInputLayout(nullptr);
        context->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
        context->VSSetShader(vertex.Get(), nullptr, 0);
        context->GSSetShader(nullptr, nullptr, 0);
        context->HSSetShader(nullptr, nullptr, 0);
        context->DSSetShader(nullptr, nullptr, 0);
        context->PSSetShader(hdr && !outputHdr ? toneMap.Get() : normal.Get(), nullptr, 0);
        context->PSSetSamplers(0, 1, sampler.GetAddressOf());
        context->PSSetShaderResources(0, 2, planes);
        context->OMSetBlendState(nullptr, nullptr, 0xffffffffu);
        context->OMSetDepthStencilState(nullptr, 0);
        context->OMSetRenderTargets(1, target.GetAddressOf(), nullptr);
        context->Draw(3, 0);
        ID3D11ShaderResourceView *empty[2]{};
        context->PSSetShaderResources(0, 2, empty);
        context->OMSetRenderTargets(0, nullptr, nullptr);
    }

    bool render(UINT w, UINT h, bool sync) {
        presented = false;
        if (!haveImage || !w || !h) return true;
        if (w > D3D11_REQ_TEXTURE2D_U_OR_V_DIMENSION ||
            h > D3D11_REQ_TEXTURE2D_U_OR_V_DIMENSION) return false;
        if (child && (!ourWindow(child) || GetAncestor(child, GA_ROOT) != parent)) return false;
        const bool resized = !target || w != width || h != height;
        if (resized && !resize(w, h)) return false;
#ifdef UR_VIEWER_PRESENT_TEST
        if (!child) {
            draw();
            presented = SUCCEEDED(device->GetDeviceRemovedReason());
            return presented;
        }
#endif
        if (!updateColor(resized)) return false;
        if (occluded) {
            const HRESULT probe = swap->Present(0, DXGI_PRESENT_TEST);
            if (probe == DXGI_STATUS_OCCLUDED) return true;
            if (FAILED(probe)) return false;
            occluded = false;
        }
        // Do not build a queue behind VBlank. A busy presentation leaves
        // the latest image in GPU memory for a delayed retry or replacement.
        if (latency && needCredit) {
            const DWORD wait = WaitForSingleObject(latency, sync ? 16u : 1u);
            if (wait == WAIT_TIMEOUT) return SUCCEEDED(device->GetDeviceRemovedReason());
            if (wait != WAIT_OBJECT_0) return false;
            needCredit = false;
        }
        draw();
        UINT options = DXGI_PRESENT_DO_NOT_WAIT;
        if (!sync && (flags & DXGI_SWAP_CHAIN_FLAG_ALLOW_TEARING)) {
            options |= DXGI_PRESENT_ALLOW_TEARING;
        }
        const HRESULT hr = swap->Present(sync ? 1u : 0u, options);
        if (hr == DXGI_ERROR_WAS_STILL_DRAWING || hr == DXGI_STATUS_MODE_CHANGE_IN_PROGRESS) {
            return true;
        }
        if (hr == DXGI_STATUS_OCCLUDED) {
            occluded = true;
            return true;
        }
        if (FAILED(hr)) return false;
        needCredit = true;
        presented = true;
        return true;
    }
};

PresenterWin::PresenterWin() noexcept = default;
PresenterWin::~PresenterWin() = default;

bool PresenterWin::supportsHdr(uint64_t parentHwnd) noexcept {
    const HWND parent = reinterpret_cast<HWND>(static_cast<uintptr_t>(parentHwnd));
    if (!ourWindow(parent)) return false;
    const HMONITOR monitor = MonitorFromWindow(parent, MONITOR_DEFAULTTONEAREST);
    ComPtr<IDXGIFactory1> factory;
    return monitor && SUCCEEDED(CreateDXGIFactory1(IID_PPV_ARGS(&factory))) &&
           activeHdr(factory.Get(), monitor);
}

bool PresenterWin::open(HWND child, ID3D11Device *device, const StreamFormat &format) {
    close();
    if (!ourWindow(child) || !(GetWindowLongPtrW(child, GWL_STYLE) & WS_CHILD)) return false;
    auto next = std::make_unique<State>();
    next->child = child;
    next->parent = GetAncestor(child, GA_ROOT);
    if (!ourWindow(next->parent) || !next->init(device, format)) return false;
    state_ = std::move(next);
    return true;
}

void PresenterWin::close() noexcept {
    state_.reset();
}

bool PresenterWin::present(ID3D11Texture2D *texture, uint32_t slice,
                           uint32_t width, uint32_t height, bool sync) {
    if (!state_) return false;
    state_->presented = false;
    return state_->cache(texture, slice) && state_->render(width, height, sync);
}

bool PresenterWin::presentPlanes(ID3D11Texture2D *luma, ID3D11Texture2D *chroma,
                                 uint32_t width, uint32_t height, bool sync) {
    if (!state_) return false;
    state_->presented = false;
    return state_->cachePlanes(luma, chroma) && state_->render(width, height, sync);
}

bool PresenterWin::redraw(uint32_t width, uint32_t height, bool sync) {
    return state_ && state_->render(width, height, sync);
}

bool PresenterWin::lastPresented() const noexcept {
    return state_ && state_->presented;
}

bool PresenterWin::outputHdr() const noexcept {
    return state_ && state_->outputHdr;
}

#ifdef UR_VIEWER_PRESENT_TEST
bool PresenterWin::openOffscreen(ID3D11Device *device, const StreamFormat &format,
                                 bool outputHdr) {
    close();
    auto next = std::make_unique<State>();
    if (!next->init(device, format) || (outputHdr && !format.hdr)) return false;
    next->outputHdr = outputHdr;
    state_ = std::move(next);
    return true;
}

ID3D11Texture2D *PresenterWin::offscreenTarget() const noexcept {
    return state_ ? state_->offscreen.Get() : nullptr;
}
#endif

} // namespace ur::win
