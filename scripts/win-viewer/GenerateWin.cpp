// Offline host-format fixture. Only generated pixels are uploaded to D3D11.
// No desktop, window, network, audio device or input subsystem is required.
#include "FrameEncoderWin.hpp"
#include "LoginPixelsWin.hpp"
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

using Gpu = FrameEncoderWin;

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

template<class T>
bool generate(const Gpu& gpu, const EncoderConfig& cfg, uint32_t count, Output& output, bool login = false) {
    std::vector<T> pixels(static_cast<size_t>(cfg.width) * cfg.height * 3u / 2u);
    std::vector<uint8_t> framed;
    ur::HevcParamSetCache params;
    EncodedFrame encoded;
    for (uint32_t seq = 1; seq <= count; ++seq) {
        ur::Packet p{};
        p.kind = ur::video;
        p.seq = seq;
        p.capture = nowUS();
        if constexpr (sizeof(T) == 1) {
            if (login) {
                std::vector<uint8_t> bgra(size_t(cfg.width)*cfg.height*4, 255);
                for (uint32_t y=0; y<cfg.height; ++y) for (uint32_t x=0; x<cfg.width; ++x) {
                    const uint8_t gray = ((x/64+y/64+seq)%2) ? 216 : 42;
                    std::fill_n(bgra.data()+4*(size_t(y)*cfg.width+x),3,gray);
                }
                loginNv12(bgra.data(),cfg.width,cfg.height,pixels);
            } else draw(pixels, cfg.width, cfg.height, seq);
        } else draw(pixels, cfg.width, cfg.height, seq);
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
        (mode != L"sdr" && mode != L"hdr" && mode != L"login") ||
        (backend != L"nvenc" && backend != L"mf" && backend != L"amf")) {
        std::fprintf(stderr, "Usage: GenerateWin <new-file> <width> <height> <fps> <frames> <sdr|hdr|login> <nvenc|mf|amf>\n");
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
                                : generate<uint8_t>(gpu, cfg, count, output, mode == L"login");
    if (!output.complete) {
        std::fprintf(stderr, "Failed to generate or save complete fixture\n");
        return 1;
    }
    std::printf("Generated %u %ux%u %u fps %ls frames via %s (vendor 0x%04X)\n",
                count, cfg.width, cfg.height, cfg.fps, argv[6], gpu.encoder->backendName(), cfg.vendorId);
    return 0;
}
