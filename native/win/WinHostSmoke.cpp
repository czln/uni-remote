#include "CaptureWin.hpp"
#include "ColorConvertWin.hpp"
#include "EncoderWin.hpp"
#include "GpuSelectWin.hpp"
#include "HevcBitstream.hpp"
#include "Packet.hpp"
#include "TimeWin.hpp"

#include <objbase.h>
#include <algorithm>
#include <array>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

namespace {

const char *dxgiFormatName(DXGI_FORMAT fmt) {
    switch (fmt) {
        case DXGI_FORMAT_B8G8R8A8_UNORM:     return "B8G8R8A8_UNORM";
        case DXGI_FORMAT_R10G10B10A2_UNORM:  return "R10G10B10A2_UNORM";
        case DXGI_FORMAT_R16G16B16A16_FLOAT: return "R16G16B16A16_FLOAT (scRGB HDR)";
        default: return "OTHER";
    }
}

} // namespace

int main(int argc, char **argv) {
    uint32_t dstW = 0;
    uint32_t dstH = 0;
    uint32_t fps = 60;
    uint32_t kbps = 60000;
    uint32_t numFrames = 5;
    int asyncSlots = 0;

    for (int i = 1; i + 1 < argc; i += 2) {
        if (std::strcmp(argv[i], "--width") == 0) dstW = static_cast<uint32_t>(std::atoi(argv[i + 1]));
        else if (std::strcmp(argv[i], "--height") == 0) dstH = static_cast<uint32_t>(std::atoi(argv[i + 1]));
        else if (std::strcmp(argv[i], "--fps") == 0) fps = static_cast<uint32_t>(std::atoi(argv[i + 1]));
        else if (std::strcmp(argv[i], "--kbps") == 0) kbps = static_cast<uint32_t>(std::atoi(argv[i + 1]));
        else if (std::strcmp(argv[i], "--frames") == 0) numFrames = static_cast<uint32_t>(std::atoi(argv[i + 1]));
        else if (std::strcmp(argv[i], "--async") == 0) asyncSlots = std::atoi(argv[i + 1]);
    }

    std::printf("Env overrides: UR_WIN_GPU_VENDOR=%s UR_WIN_ENCODER=%s asyncSlots=%d\n",
                ur::win::gpuVendorPrefName(ur::win::preferredGpuVendorFromEnv()),
                ur::win::encoderPrefName(ur::win::preferredEncoderFromEnv()),
                asyncSlots);

    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    const HRESULT comHr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);

    ur::win::CaptureWin capture;
    if (!capture.init(true)) {
        std::fprintf(stderr, "FAIL: CaptureWin::init failed (note: must run in interactive Console Session 1, not Session 0!)\n");
        if (SUCCEEDED(comHr)) CoUninitialize();
        return 1;
    }

    const auto &info = capture.info();
    std::wprintf(L"Selected DXGI[%u] Output[%u]: %ls (%ls, Vendor=0x%04X Device=0x%04X, indirect=%d, primary=%d, crossAdapter=%d, separateEncodeDev=%d)\n",
                 info.adapterIndex, info.outputIndex, info.adapterName.c_str(),
                 info.deviceName.c_str(), info.vendorId, info.deviceId,
                 info.isIndirect ? 1 : 0, info.isPrimary ? 1 : 0,
                 capture.isCrossAdapter() ? 1 : 0,
                 capture.hasSeparateEncodeDevice() ? 1 : 0);
    std::wprintf(L"Encode GPU: %ls (Vendor=0x%04X)\n",
                 info.encodeAdapterName.c_str(), capture.encodeAdapterVendorId());
    std::printf("Desktop: %ux%u @ %.2f Hz | HDR=%s | SDRWhite=%.1f nits | MaxLum=%.1f nits\n",
                info.width, info.height, info.refreshHz,
                info.isHdr ? "ON" : "OFF", info.sdrWhiteNits, info.maxLuminance);

    if (dstW == 0) dstW = info.width & ~1u;
    if (dstH == 0) dstH = info.height & ~1u;

    const uint32_t poolSize = asyncSlots > 0
        ? static_cast<uint32_t>(std::clamp(asyncSlots, 1, 2) + 2)
        : 3u;
    ur::win::ColorConvertWin converter;
    if (!converter.init(capture.encodeDevice(), capture.encodeContext(), dstW, dstH, poolSize)) {
        std::fprintf(stderr, "FAIL: ColorConvertWin::init(%ux%u) failed\n", dstW, dstH);
        capture.shutdown();
        if (SUCCEEDED(comHr)) CoUninitialize();
        return 1;
    }

    ur::win::EncoderConfig encCfg{};
    encCfg.width = dstW;
    encCfg.height = dstH;
    encCfg.fps = fps;
    encCfg.bitrateKbps = kbps;
    encCfg.hevc = true;
    encCfg.vendorId = capture.encodeAdapterVendorId();
    encCfg.asyncSlots = asyncSlots;

    auto encoder = ur::win::createEncoderWin(capture.encodeDevice(), encCfg);
    if (!encoder) {
        std::fprintf(stderr, "FAIL: createEncoderWin(%ux%u @ %u fps, %u kbps) failed\n",
                     dstW, dstH, fps, kbps);
        converter.shutdown();
        capture.shutdown();
        if (SUCCEEDED(comHr)) CoUninitialize();
        return 1;
    }
    std::printf("Encoder backend: %s (vendorId=0x%04X, isAsync=%d, maxInflight=%d, %ux%u @ %u fps, %u kbps)\n",
                encoder->backendName(), encCfg.vendorId,
                encoder->isAsync() ? 1 : 0, encoder->maxInflight(),
                dstW, dstH, fps, kbps);

    // Acquire at least 1 real desktop frame (retry up to 3s for initial frame).
    ur::win::CapturedFrame frame{};
    bool gotInitial = false;
    for (int attempt = 0; attempt < 60 && !gotInitial; ++attempt) {
        const auto res = capture.acquire(50, frame);
        if (res == ur::win::AcquireResult::Frame) {
            gotInitial = true;
            std::printf("Captured frame: %ux%u format=%s\n",
                        frame.width, frame.height, dxgiFormatName(frame.format));
        } else if (res == ur::win::AcquireResult::Error) {
            std::fprintf(stderr, "FAIL: CaptureWin::acquire returned Error\n");
            break;
        }
    }
    if (!gotInitial) {
        std::fprintf(stderr, "FAIL: Did not acquire initial desktop frame within 3s\n");
        encoder->close();
        converter.shutdown();
        capture.shutdown();
        if (SUCCEEDED(comHr)) CoUninitialize();
        return 1;
    }

    ur::HevcParamSetCache psCache;
    if (const auto &seqHdr = encoder->sequenceHeaderAnnexB(); !seqHdr.empty()) {
        (void)psCache.updateFromAnnexB(seqHdr.data(), seqHdr.size());
    }
    std::vector<uint8_t> annexB;
    std::vector<uint8_t> hvcc;

    uint32_t lastKbps = kbps;
    for (uint32_t i = 1; i <= numFrames; ++i) {
        ur::win::CapturedFrame next{};
        if (i > 1 && capture.acquire(16, next) == ur::win::AcquireResult::Frame) {
            frame = next;
        } else {
            capture.latestFrame(frame);
            frame.captureUs = ur::win::nowUS();
            frame.displayUs = 0;
        }

        const bool forceIdr = (i == 1);
        const uint32_t frameKbps = (i == 3) ? (kbps * 3 / 4) : kbps; // Test dynamic bitrate change on frame 3!

        const uint64_t t0 = ur::win::nowUS();
        uint64_t t1 = t0;
        uint64_t t2 = t0;
        bool isKey = false;

        if (encoder->isAsync()) {
            if (frameKbps != lastKbps) {
                if (!encoder->setBitrate(frameKbps)) {
                    std::fprintf(stderr, "FAIL: encoder->setBitrate(%u) failed on frame %u\n", frameKbps, i);
                    return 1;
                }
                lastKbps = frameKbps;
            }
            const auto surf = converter.convertAcquire(frame);
            if (!surf.texture || surf.slot < 0) {
                std::fprintf(stderr, "FAIL: ColorConvertWin::convertAcquire failed on frame %u\n", i);
                return 1;
            }
            t1 = ur::win::nowUS();

            ur::win::FrameMeta meta{};
            meta.sourceIndex = i;
            meta.displayUs = frame.displayUs;
            meta.captureUs = frame.captureUs;
            meta.submitUs = t1;
            meta.forceIdr = forceIdr;
            if (!encoder->submitAsync(surf.texture, surf.slot, t1, forceIdr, meta)) {
                converter.releaseSlot(surf.slot);
                std::fprintf(stderr, "FAIL: encoder->submitAsync failed on frame %u\n", i);
                return 1;
            }

            ur::win::EncodedFrame encoded{};
            int releasedSlot = -1;
            ur::win::FrameMeta outMeta{};
            bool popped = false;
            for (int waitIter = 0; waitIter < 20 && !popped; ++waitIter) {
                const auto result = encoder->popEncoded(encoded, releasedSlot, outMeta, 50u);
                if (releasedSlot >= 0) {
                    converter.releaseSlot(releasedSlot);
                    releasedSlot = -1;
                }
                popped = result == ur::win::EncodeOutput::Frame;
                if (result != ur::win::EncodeOutput::Timeout) break;
            }
            if (!popped) {
                std::fprintf(stderr, "FAIL: encoder->popEncoded failed on frame %u\n", i);
                return 1;
            }
            t2 = ur::win::nowUS();
            annexB = std::move(encoded.annexB);
            isKey = encoded.isKey;
        } else {
            ID3D11Texture2D *nv12 = converter.convert(frame);
            if (!nv12) {
                std::fprintf(stderr, "FAIL: ColorConvertWin::convert failed on frame %u\n", i);
                return 1;
            }
            t1 = ur::win::nowUS();

            if (!encoder->encode(nv12, t1, forceIdr, frameKbps, annexB, isKey)) {
                std::fprintf(stderr, "FAIL: encoder->encode failed on frame %u\n", i);
                return 1;
            }
            t2 = ur::win::nowUS();
        }
        (void)isKey;

        std::array<uint32_t, 3> sets{};
        bool isSync = false;
        if (!ur::annexBToHvcc(annexB.data(), annexB.size(), hvcc, sets, isSync, &psCache)) {
            std::fprintf(stderr, "FAIL: annexBToHvcc failed on frame %u (annexB=%zu bytes)\n",
                         i, annexB.size());
            return 1;
        }

        const size_t prefix = static_cast<size_t>(sets[0]) + sets[1] + sets[2];
        if (!ur::validHevcHvccSample(hvcc.data() + prefix, hvcc.size() - prefix, isSync)) {
            std::fprintf(stderr, "FAIL: validHevcHvccSample rejected frame %u\n", i);
            return 1;
        }

        ur::Packet pkt{};
        pkt.kind = ur::video;
        pkt.seq = i;
        pkt.display = frame.displayUs;
        pkt.capture = frame.captureUs <= t1 ? frame.captureUs : t1;
        pkt.submit = t1;
        pkt.encoded = t2 >= t1 ? t2 : t1;
        std::memcpy(pkt.sets, sets.data(), sizeof(pkt.sets));
        pkt.size = static_cast<uint32_t>(hvcc.size());
        if (!pkt.validFrame(i, true)) {
            std::fprintf(stderr, "FAIL: Packet::validFrame rejected frame %u\n", i);
            return 1;
        }

        std::printf("Frame %u: sync=%d sets={%u,%u,%u} bytes=%zu convert=%.2fms encode=%.2fms total=%.2fms\n",
                    i, isSync ? 1 : 0, sets[0], sets[1], sets[2], hvcc.size(),
                    static_cast<double>(t1 - t0) / 1000.0,
                    static_cast<double>(t2 - t1) / 1000.0,
                    static_cast<double>(t2 - t0) / 1000.0);
    }

    encoder->close();
    converter.shutdown();
    capture.shutdown();
    if (SUCCEEDED(comHr)) CoUninitialize();

    std::printf("WIN HOST SMOKE TEST PASSED!\n");
    return 0;
}
