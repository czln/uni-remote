// Offline host-format fixture. Only generated pixels are uploaded to D3D11.
// No desktop, window, network, audio device or input subsystem is required.
#include "EncoderMf.hpp"
#include "EncoderAmf.hpp"
#include "EncoderNvenc.hpp"
#include "GpuSelectWin.hpp"
#include "HevcBitstream.hpp"
#include "Packet.hpp"
#include "TimeWin.hpp"

#include <d3d11_1.h>
#include <algorithm>
#include <cstdio>
#include <cstring>
#include <memory>
#include <string_view>
#include <vector>

namespace {
using namespace ur::win;
using Microsoft::WRL::ComPtr;

uint32_t number(std::wstring_view text) {
    if (text.empty() || text.size() > 5) return 0;
    uint32_t result = 0;
    for (const wchar_t digit : text) {
        if (digit < L'0' || digit > L'9') return 0;
        result = result * 10u + static_cast<uint32_t>(digit - L'0');
    }
    return result;
}

// Never truncate an existing file or leave a partial fixture on encode failure.
struct Output {
    HANDLE file = INVALID_HANDLE_VALUE;
    bool complete = false;

    ~Output() {
        if (file == INVALID_HANDLE_VALUE) return;
        if (!complete) {
            FILE_DISPOSITION_INFO remove{TRUE};
            SetFileInformationByHandle(file, FileDispositionInfo, &remove, sizeof(remove));
        }
        CloseHandle(file);
    }

    bool write(const std::vector<uint8_t>& data) const {
        DWORD written = 0;
        return WriteFile(file, data.data(), static_cast<DWORD>(data.size()), &written, nullptr)
            && written == data.size();
    }
};

struct Gpu {
    ComPtr<ID3D11Device> device;
    ComPtr<ID3D11DeviceContext> context;
    ComPtr<ID3D11Texture2D> texture;
    // Destruction order matters: NVENC unregisters texture before its release.
    std::unique_ptr<IEncoderWin> encoder;

    bool open(EncoderConfig& cfg, std::wstring_view backend) {
        ComPtr<IDXGIFactory1> factory;
        if (FAILED(CreateDXGIFactory1(IID_PPV_ARGS(&factory)))) return false;
        for (UINT index = 0; ; ++index) {
            ComPtr<IDXGIAdapter1> adapter;
            if (FAILED(factory->EnumAdapters1(index, &adapter))) return false;
            DXGI_ADAPTER_DESC1 desc{};
            if (FAILED(adapter->GetDesc1(&desc)) || isSoftwareOrRemoteAdapterDesc(desc)) continue;
            if (backend == L"nvenc" && !isNvidiaVendor(desc.VendorId)) continue;
            if (backend == L"amf" && !isAmdVendor(desc.VendorId)) continue;

            constexpr UINT flags = D3D11_CREATE_DEVICE_VIDEO_SUPPORT | D3D11_CREATE_DEVICE_BGRA_SUPPORT;
            if (FAILED(D3D11CreateDevice(adapter.Get(), D3D_DRIVER_TYPE_UNKNOWN, nullptr, flags,
                                         nullptr, 0, D3D11_SDK_VERSION, &device, nullptr, &context))) continue;
            ComPtr<ID3D10Multithread> mt;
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

// Match the macOS fixture: neutral chroma, fixed outer quarters, and a gray
// bar sweeping across the middle every 24 frames. P010 is MSB aligned.
template<class T>
void draw(std::vector<T>& pixels, uint32_t w, uint32_t h, uint32_t seq) {
    const auto code = [](unsigned sdr, unsigned hdr) {
        return static_cast<T>(sizeof(T) == 1 ? sdr : hdr << 6);
    };
    const uint32_t left = (w / 4u) & ~1u;
    const uint32_t right = w - left;
    const uint32_t bar = std::max(2u, (w / 16u) & ~1u);
    const uint32_t steps = (right - left - bar) / 2u + 1u;
    const uint32_t x = left + 2u * (((seq - 1u) % 24u) * steps / 24u);
    auto* row = pixels.data();
    std::fill(row, row + left, code(32, 128));
    std::fill(row + left, row + right, code(104, 376));
    std::fill(row + x, row + x + bar, code(180, 520));
    std::fill(row + right, row + w, code(210, 573));
    for (uint32_t y = 1; y < h; ++y) std::memcpy(row + y * w, row, sizeof(T) * w);
    if (seq == 1) std::fill(row + w * h, row + pixels.size(), code(128, 512));
}

bool encodeOne(const Gpu& gpu, const EncoderConfig& cfg, const ur::Packet& p, EncodedFrame& out) {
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

template<class T>
bool generate(const Gpu& gpu, const EncoderConfig& cfg, uint32_t count, Output& output) {
    std::vector<T> pixels(static_cast<size_t>(cfg.width) * cfg.height * 3u / 2u);
    std::vector<uint8_t> framed;
    ur::HevcParamSetCache params;
    EncodedFrame encoded;
    for (uint32_t seq = 1; seq <= count; ++seq) {
        ur::Packet p{};
        p.kind = ur::video;
        p.seq = seq;
        p.capture = nowUS();
        draw(pixels, cfg.width, cfg.height, seq);
        gpu.context->UpdateSubresource(gpu.texture.Get(), 0, nullptr, pixels.data(),
                                       static_cast<UINT>(cfg.width * sizeof(T)), 0);
        gpu.context->Flush();
        p.submit = nowUS();
        if (!encodeOne(gpu, cfg, p, encoded)) {
            std::fprintf(stderr, "HEVC encoding failed on frame %u\n", seq);
            return false;
        }
        p.encoded = nowUS();
        if (!params.complete()) {
            const auto& header = gpu.encoder->sequenceHeaderAnnexB();
            if (!header.empty()) params.updateFromAnnexB(header.data(), header.size());
        }
        bool sync = false;
        if (!ur::annexBToHvccInto(encoded.annexB.data(), encoded.annexB.size(), params,
                                 sizeof(p), framed, p.sets, sync)) return false;
        p.size = static_cast<uint32_t>(framed.size() - sizeof(p));
        if (!p.validFrame(seq, true)) return false;
        std::memcpy(framed.data(), &p, sizeof(p));
        if (!output.write(framed)) return false;
    }
    return FlushFileBuffers(output.file) != FALSE;
}
} // namespace

int wmain(int argc, wchar_t** argv) {
    EncoderConfig cfg{};
    if (argc == 8) {
        cfg.width = number(argv[2]);
        cfg.height = number(argv[3]);
        cfg.fps = number(argv[4]);
    }
    const uint32_t count = argc == 8 ? number(argv[5]) : 0;
    const std::wstring_view mode = argc == 8 ? argv[6] : L"";
    const std::wstring_view backend = argc == 8 ? argv[7] : L"";
    if (cfg.width < 16 || cfg.width > 3840 || cfg.height < 16 || cfg.height > 2160 ||
        ((cfg.width | cfg.height) & 1u) || !count || count > 36000 ||
        (cfg.fps != 30 && cfg.fps != 60 && cfg.fps != 120) ||
        (mode != L"sdr" && mode != L"hdr") ||
        (backend != L"nvenc" && backend != L"mf" && backend != L"amf")) {
        std::fprintf(stderr, "Usage: GenerateWin <new-file> <width> <height> <fps> <frames> <sdr|hdr> <nvenc|mf|amf>\n");
        return 2;
    }
    cfg.hdr10 = mode == L"hdr";
    cfg.bitrateKbps = cfg.width * cfg.height > 4400000u
        ? (cfg.fps > 60 ? 100000u : 60000u) : (cfg.fps > 60 ? 60000u : 40000u);
    cfg.asyncSlots = 1;
    if (FAILED(CoInitializeEx(nullptr, COINIT_MULTITHREADED))) return 1;
    struct ComScope { ~ComScope() { CoUninitialize(); } } com;
    Gpu gpu;
    if (!gpu.open(cfg, backend)) {
        std::fprintf(stderr, "No matching hardware encoder for %ls %ls %ux%u\n",
                     argv[7], argv[6], cfg.width, cfg.height);
        return 1;
    }
    Output output;
    output.file = CreateFileW(argv[1], GENERIC_WRITE | DELETE, 0, nullptr, CREATE_NEW,
                              FILE_ATTRIBUTE_NORMAL, nullptr);
    if (output.file == INVALID_HANDLE_VALUE || GetFileType(output.file) != FILE_TYPE_DISK) {
        std::fprintf(stderr, "Cannot create new fixture file (error %lu)\n", GetLastError());
        return 1;
    }
    output.complete = cfg.hdr10 ? generate<uint16_t>(gpu, cfg, count, output)
                                : generate<uint8_t>(gpu, cfg, count, output);
    if (!output.complete) {
        std::fprintf(stderr, "Failed to generate or save complete fixture\n");
        return 1;
    }
    std::printf("Generated %u %ux%u %u fps %ls frames via %s (vendor 0x%04X)\n",
                count, cfg.width, cfg.height, cfg.fps, argv[6], gpu.encoder->backendName(), cfg.vendorId);
    return 0;
}
