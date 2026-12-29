#include "DecoderNvWin.hpp"
#include "NvdecAbi.hpp"

#include <algorithm>
#include <array>
#include <atomic>
#include <cstring>
#include <new>
#include <utility>

namespace ur::win {
namespace {

using Microsoft::WRL::ComPtr;

template <typename Fn>
bool resolve(HMODULE module, Fn &fn, const char *name) noexcept {
    const FARPROC proc = GetProcAddress(module, name);
    static_assert(sizeof(fn) == sizeof(proc));
    std::memcpy(&fn, &proc, sizeof(proc));
    return fn != nullptr;
}

template <typename... Args>
using DriverFn = int (__stdcall *)(Args...);

struct Driver {
    HMODULE cuda = nullptr;
    HMODULE video = nullptr;

    DriverFn<unsigned> cuInit{};
    DriverFn<int *, IDXGIAdapter *> cuD3D11GetDevice{};
    DriverFn<void **, unsigned, int> cuCtxCreate_v2{};
    DriverFn<void *> cuCtxDestroy_v2{};
    DriverFn<const nv::Copy2D *> cuMemcpy2D_v2{};
    DriverFn<void *> cuStreamSynchronize{};
    DriverFn<void **, ID3D11Resource *, unsigned> cuGraphicsD3D11RegisterResource{};
    DriverFn<void *> cuGraphicsUnregisterResource{};
    DriverFn<unsigned, void **, void *> cuGraphicsMapResources{};
    DriverFn<unsigned, void **, void *> cuGraphicsUnmapResources{};
    DriverFn<void **, void *, unsigned, unsigned> cuGraphicsSubResourceGetMappedArray{};

    DriverFn<nv::DecodeCaps *> cuvidGetDecoderCaps{};
    DriverFn<void **, nv::CreateInfo *> cuvidCreateDecoder{};
    DriverFn<void *> cuvidDestroyDecoder{};
    DriverFn<void *, nv::PicturePrefix *> cuvidDecodePicture{};
    DriverFn<void *, int, nv::DecodeStatus *> cuvidGetDecodeStatus{};
    DriverFn<void *, int, uint64_t *, unsigned *, nv::ProcParams *> cuvidMapVideoFrame64{};
    DriverFn<void *, uint64_t> cuvidUnmapVideoFrame64{};
    DriverFn<void **, nv::ParserParams *> cuvidCreateVideoParser{};
    DriverFn<void *, nv::SourcePacket *> cuvidParseVideoData{};
    DriverFn<void *> cuvidDestroyVideoParser{};

    ~Driver() {
        if (video) FreeLibrary(video);
        if (cuda) FreeLibrary(cuda);
    }

    bool load(bool &graphics) {
        cuda = LoadLibraryExW(L"nvcuda.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
        video = LoadLibraryExW(L"nvcuvid.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
        if (!cuda || !video) return false;

#define CUDA_FN(fn) resolve(cuda, fn, #fn)
#define CUVID_FN(fn) resolve(video, fn, #fn)
        graphics = CUDA_FN(cuGraphicsD3D11RegisterResource) && CUDA_FN(cuGraphicsUnregisterResource) &&
                   CUDA_FN(cuGraphicsMapResources) && CUDA_FN(cuGraphicsUnmapResources) &&
                   CUDA_FN(cuGraphicsSubResourceGetMappedArray);
        CUVID_FN(cuvidGetDecodeStatus); // Not supported by every driver.
        return CUDA_FN(cuInit) && CUDA_FN(cuD3D11GetDevice) &&
               CUDA_FN(cuCtxCreate_v2) && CUDA_FN(cuCtxDestroy_v2) &&
               CUDA_FN(cuMemcpy2D_v2) && CUDA_FN(cuStreamSynchronize) &&
               CUVID_FN(cuvidGetDecoderCaps) && CUVID_FN(cuvidCreateDecoder) &&
               CUVID_FN(cuvidDestroyDecoder) && CUVID_FN(cuvidDecodePicture) &&
               CUVID_FN(cuvidMapVideoFrame64) && CUVID_FN(cuvidUnmapVideoFrame64) &&
               CUVID_FN(cuvidCreateVideoParser) && CUVID_FN(cuvidParseVideoData) &&
               CUVID_FN(cuvidDestroyVideoParser);
#undef CUVID_FN
#undef CUDA_FN
    }
};

struct Surface {
    ComPtr<ID3D11Texture2D> planes[2];
    void *resources[2]{};
    std::shared_ptr<std::atomic<bool>> busy = std::make_shared<std::atomic<bool>>(false);

    // Only the decoder claims surfaces. The render thread signals completion
    // after submitting both D3D copies, without ever calling into CUDA.
    std::shared_ptr<void> acquire() {
        busy->store(true, std::memory_order_relaxed);
        return {busy.get(), [flag = busy](void *) noexcept {
            flag->store(false, std::memory_order_release);
            flag->notify_one();
        }};
    }
};

} // namespace

struct DecoderNvWin::Impl {
    Driver driver;
    void *context = nullptr;
    void *parser = nullptr;
    void *decoder = nullptr;
    nv::DecodeCaps caps{};
    nv::CreateInfo config{};
    unsigned width = 0, height = 0, rowBytes = 0;
    bool graphics = false;
    int picture = -1;
    std::array<Surface, 4> surfaces;
    size_t next = 0;
    ComPtr<ID3D11DeviceContext> immediate;
    std::unique_ptr<uint8_t[]> staging;

    ~Impl() {
        if (parser) driver.cuvidDestroyVideoParser(parser);
        for (auto &surface : surfaces) surface.busy->wait(true, std::memory_order_acquire);
        for (auto &surface : surfaces) {
            for (void *resource : surface.resources)
                if (resource) driver.cuGraphicsUnregisterResource(resource);
        }
        if (decoder) driver.cuvidDestroyDecoder(decoder);
        if (context) driver.cuCtxDestroy_v2(context);
    }

    bool init(ID3D11Device *device, const StreamFormat &format) {
        ComPtr<IDXGIDevice> dxgi;
        ComPtr<IDXGIAdapter> adapter;
        DXGI_ADAPTER_DESC adapterDesc{};
        if (FAILED(device->QueryInterface(IID_PPV_ARGS(&dxgi))) ||
            FAILED(dxgi->GetAdapter(&adapter)) || FAILED(adapter->GetDesc(&adapterDesc)) ||
            adapterDesc.VendorId != 0x10de || !driver.load(graphics)) return false;

        // Keep this context current on the dedicated worker for its lifetime.
        // The DXGI adapter selects the same GPU even in multi-adapter systems.
        int ordinal = -1;
        if (driver.cuInit(0) || driver.cuD3D11GetDevice(&ordinal, adapter.Get()) ||
            driver.cuCtxCreate_v2(&context, 0, ordinal) || !context) return false;

        width = static_cast<unsigned>(format.width);
        height = static_cast<unsigned>(format.height);
        rowBytes = width * (format.hdr ? 2u : 1u);
        config.OutputFormat = format.hdr ? nv::p016 : nv::nv12;
        caps.eCodecType = nv::hevc;
        caps.eChromaFormat = nv::chroma420;
        caps.nBitDepthMinus8 = format.hdr ? 2u : 0u;
        if (driver.cuvidGetDecoderCaps(&caps) || !caps.bIsSupported ||
            !(caps.nOutputFormatMask & (1u << config.OutputFormat)) ||
            width > caps.nMaxWidth || height > caps.nMaxHeight) return false;

        device->GetImmediateContext(&immediate);
        if (!immediate) return false;
        for (auto &surface : surfaces) {
            D3D11_TEXTURE2D_DESC desc{};
            desc.Width = width;
            desc.Height = height;
            desc.MipLevels = desc.ArraySize = desc.SampleDesc.Count = 1;
            desc.BindFlags = D3D11_BIND_SHADER_RESOURCE;
            desc.Format = format.hdr ? DXGI_FORMAT_R16_UNORM : DXGI_FORMAT_R8_UNORM;
            if (FAILED(device->CreateTexture2D(&desc, nullptr, &surface.planes[0]))) return false;
            desc.Width /= 2;
            desc.Height /= 2;
            desc.Format = format.hdr ? DXGI_FORMAT_R16G16_UNORM : DXGI_FORMAT_R8G8_UNORM;
            if (FAILED(device->CreateTexture2D(&desc, nullptr, &surface.planes[1]))) return false;
            // CUDA graphics interop supports single- and dual-channel
            // textures. Register once, never register the swap chain.
            for (unsigned i = 0; graphics && i < 2; ++i) {
                void *resource = nullptr;
                if (driver.cuGraphicsD3D11RegisterResource(&resource, surface.planes[i].Get(), 0) ||
                    !resource) graphics = false;
                else surface.resources[i] = resource;
            }
        }

        nv::ParserParams params{};
        params.CodecType = nv::hevc;
        params.ulMaxNumDecodeSurfaces = 1; // Set the real DPB size in sequence().
        params.ulMaxDisplayDelay = 0;
        params.pUserData = this;
        params.pfnSequenceCallback = sequence;
        params.pfnDecodePicture = decode;
        return !driver.cuvidCreateVideoParser(&parser, &params) && parser;
    }

    static int __stdcall sequence(void *user, nv::VideoFormat *fmt) noexcept {
        auto &self = *static_cast<Impl *>(user);
        const auto &limits = self.caps;
        if (!fmt || fmt->codec != nv::hevc || fmt->chroma_format != nv::chroma420 ||
            fmt->bit_depth_luma_minus8 != limits.nBitDepthMinus8 ||
            fmt->bit_depth_chroma_minus8 != limits.nBitDepthMinus8 ||
            fmt->min_num_decode_surfaces == 0 || fmt->min_num_decode_surfaces > 20 ||
            fmt->display_area.left || fmt->display_area.top ||
            fmt->display_area.right != static_cast<int>(self.width) ||
            fmt->display_area.bottom != static_cast<int>(self.height)) return 0;

        const auto w = fmt->coded_width, h = fmt->coded_height;
        if (w < self.width || h < self.height || w > 4096 || h > 2304 || (w | h) % 2 ||
            w < limits.nMinWidth || w > limits.nMaxWidth ||
            h < limits.nMinHeight || h > limits.nMaxHeight ||
            ((w + 15) / 16) * ((h + 15) / 16) > limits.nMaxMBCount) return 0;

        auto &info = self.config;
        if (self.decoder) {
            if (info.ulWidth != w || info.ulHeight != h ||
                fmt->min_num_decode_surfaces > info.ulNumDecodeSurfaces) return 0;
            return static_cast<int>(info.ulNumDecodeSurfaces);
        }
        info.ulWidth = info.ulMaxWidth = w;
        info.ulHeight = info.ulMaxHeight = h;
        info.ulNumDecodeSurfaces = std::max(2u, unsigned(fmt->min_num_decode_surfaces));
        info.CodecType = nv::hevc;
        info.ChromaFormat = nv::chroma420;
        info.ulCreationFlags = nv::preferCuvid;
        info.bitDepthMinus8 = limits.nBitDepthMinus8;
        info.display_area = {0, 0, static_cast<short>(self.width), static_cast<short>(self.height)};
        info.ulTargetWidth = self.width;
        info.ulTargetHeight = self.height;
        info.ulNumOutputSurfaces = 1;
        if (self.driver.cuvidCreateDecoder(&self.decoder, &info) || !self.decoder) return 0;
        return static_cast<int>(info.ulNumDecodeSurfaces);
    }

    static int __stdcall decode(void *user, nv::PicturePrefix *pic) noexcept {
        auto &self = *static_cast<Impl *>(user);
        if (!pic || !self.decoder || self.picture >= 0 || pic->field_pic_flag ||
            pic->CurrPicIdx < 0 || static_cast<unsigned>(pic->CurrPicIdx) >= self.config.ulNumDecodeSurfaces ||
            self.driver.cuvidDecodePicture(self.decoder, pic)) return 0;
        self.picture = pic->CurrPicIdx;
        return 1;
    }

    bool copyPlanes(Surface &surface, uint64_t source, unsigned pitch) {
        nv::Copy2D copy{};
        copy.srcMemoryType = nv::deviceMemory;
        copy.srcPitch = pitch;
        copy.WidthInBytes = rowBytes;
        if (graphics && !driver.cuGraphicsMapResources(2, surface.resources, nullptr)) {
            copy.dstMemoryType = nv::arrayMemory;
            bool ok = true;
            for (unsigned i = 0; i < 2 && ok; ++i) {
                copy.srcDevice = source + uint64_t(i) * pitch * height;
                copy.Height = i ? height / 2 : height;
                ok = !driver.cuGraphicsSubResourceGetMappedArray(&copy.dstArray, surface.resources[i], 0, 0) &&
                     !driver.cuMemcpy2D_v2(&copy);
            }
            // The default stream must finish reading the mapped NVDEC
            // surface before it can be returned to the decoder. CUDA's
            // graphics unmap orders subsequent D3D accesses to both planes.
            const int sync = driver.cuStreamSynchronize(nullptr);
            if (driver.cuGraphicsUnmapResources(2, surface.resources, nullptr) || sync) return false;
            if (ok) return true;
        }

        // Some drivers reject graphics registration or mapping. Keep NVDEC
        // and upload via the viewer's multithread-protected immediate context.
        graphics = false;
        const size_t lumaBytes = size_t(rowBytes) * height;
        if (!staging) staging.reset(new (std::nothrow) uint8_t[lumaBytes + lumaBytes / 2]);
        if (!staging) return false;
        copy.srcDevice = source;
        copy.Height = height + height / 2;
        copy.dstMemoryType = nv::hostMemory;
        copy.dstArray = nullptr;
        copy.dstHost = staging.get();
        copy.dstPitch = rowBytes;
        if (driver.cuMemcpy2D_v2(&copy)) return false;
        immediate->UpdateSubresource(surface.planes[0].Get(), 0, nullptr, staging.get(), rowBytes, 0);
        immediate->UpdateSubresource(surface.planes[1].Get(), 0, nullptr, staging.get() + lumaBytes, rowBytes, 0);
        return true;
    }

    bool output(uint64_t seq, const DecodeSink &sink) {
        Surface *surface = nullptr;
        for (size_t i = 0; i < surfaces.size(); ++i) {
            auto &candidate = surfaces[next];
            next = (next + 1) % surfaces.size();
            if (!candidate.busy->load(std::memory_order_acquire)) {
                surface = &candidate;
                break;
            }
        }
        if (!surface) return true; // Preserve decode references, drop stale presentation work.

        nv::ProcParams proc{};
        proc.progressive_frame = proc.unpaired_field = 1;
        uint64_t source = 0;
        unsigned pitch = 0;
        if (driver.cuvidMapVideoFrame64(decoder, picture, &source, &pitch, &proc)) return false;
        nv::DecodeStatus status{};
        const bool corrupt = driver.cuvidGetDecodeStatus &&
            !driver.cuvidGetDecodeStatus(decoder, picture, &status) &&
            (status.decodeStatus == nv::decodeError || status.decodeStatus == nv::decodeErrorConcealed);
        const bool copied = !corrupt && source && pitch >= rowBytes && copyPlanes(*surface, source, pitch);
        if (driver.cuvidUnmapVideoFrame64(decoder, source) || !copied) return false;

        DecodedFrame frame;
        frame.seq = seq;
        frame.texture = surface->planes[0];
        frame.chroma = surface->planes[1];
        frame.lease = surface->acquire();
        sink(std::move(frame));
        return true;
    }
};

DecoderNvWin::DecoderNvWin() noexcept = default;
DecoderNvWin::~DecoderNvWin() = default;

bool DecoderNvWin::open(ID3D11Device *device, const StreamFormat &format) {
    close();
    if (!device || !format.hevc || format.width < 16 || format.width > 3840 ||
        format.height < 16 || format.height > 2160 || format.width % 2 || format.height % 2) return false;
    auto state = std::make_unique<Impl>();
    if (!state->init(device, format)) return false;
    impl_ = std::move(state);
    return true;
}

bool DecoderNvWin::submit(std::span<const uint8_t> annexB, uint64_t seq, bool key, const DecodeSink &sink) {
    if (!impl_ || !sink || !seq || (!key && !impl_->decoder) || annexB.empty() ||
        annexB.size() > maxPayload + 3 * (maxParameter + 4)) return false;
    // viewerAnnexB already checked a complete access unit. Our hosts send
    // progressive I/P frames in presentation order. Request immediate decode
    // and map that exact picture without waiting for another parser packet.
    nv::SourcePacket packet{nv::endOfPicture, static_cast<unsigned>(annexB.size()), annexB.data(), 0};
    impl_->picture = -1;
    if (impl_->driver.cuvidParseVideoData(impl_->parser, &packet) || impl_->picture < 0) return false;
    return impl_->output(seq, sink);
}

bool DecoderNvWin::poll(const DecodeSink &) { return impl_ != nullptr; }
bool DecoderNvWin::hardware() const noexcept { return impl_ != nullptr; }
bool DecoderNvWin::interop() const noexcept { return impl_ && impl_->graphics; }
void DecoderNvWin::close() noexcept { impl_.reset(); }

} // namespace ur::win
