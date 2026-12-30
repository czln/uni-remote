// Offline Windows viewer fixture. Run the real Mac host encoder against
// synthetic IOSurfaces, without opening a window, display or socket.
// Each record contains the 72-byte Packet followed directly by the frame's
// raw parameter sets (sync only) and length-prefixed HEVC sample.
#import <Foundation/Foundation.h>
#include "Encoder.hpp"
#include "HevcBitstream.hpp"

#include <algorithm>
#include <atomic>
#include <charconv>
#include <cstdio>
#include <cstring>
#include <mutex>
#include <string_view>

namespace {

int positive(std::string_view arg) {
    int value = 0;
    const auto end = arg.data() + arg.size();
    const auto result = std::from_chars(arg.data(), end, value);
    return result.ec == std::errc{} && result.ptr == end && value > 0 ? value : 0;
}

// Sample (width/8,height/2) and (7*width/8,height/2) for stable dark
// and bright neutral gray. The center stripe traverses the panel in 24 frames.
template<class T>
void draw(CVPixelBufferRef image, int width, int height, int frame, std::string_view mode) {
    constexpr bool hdr = sizeof(T) == 2;
    constexpr T dark = hdr ? 128 << 6 : 32;
    constexpr T bright = hdr ? 573 << 6 : 210;
    constexpr T middle = hdr ? 376 << 6 : 104;
    constexpr T stripe = hdr ? 520 << 6 : 180;
    constexpr T neutral = hdr ? 512 << 6 : 128;
    const int left = (width / 4) & ~1;
    const int right = width - left;
    const int bar = std::max(2, (width / 16) & ~1);
    const int slots = (right - left - bar) / 2 + 1;
    const int x = left + 2 * ((frame % 24) * slots / 24);
    auto plane = [&](int i) {
        return static_cast<uint8_t *>(CVPixelBufferGetBaseAddressOfPlane(image, i));
    };
    auto *y = plane(0);
    auto *uv = plane(1);
    const auto ys = CVPixelBufferGetBytesPerRowOfPlane(image, 0);
    const auto uvs = CVPixelBufferGetBytesPerRowOfPlane(image, 1);
    for (int row = 0; row < height; ++row) {
        auto *p = reinterpret_cast<T *>(y + row * ys);
        if (mode == "blank") {
            std::fill_n(p, width, T{16});
            continue;
        }
        if (mode == "detail") {
            for (int col = 0; col < width; ++col)
                p[col] = ((row / 48 + col / 48) % 2) ? bright : dark;
            continue;
        }
        std::fill(p, p + left, dark);
        std::fill(p + left, p + right, middle);
        std::fill(p + x, p + x + bar, stripe);
        std::fill(p + right, p + width, bright);
    }
    for (int row = 0; row < height / 2; ++row) {
        std::fill_n(reinterpret_cast<T *>(uv + row * uvs), width, neutral);
    }
}

bool generate(FILE *output, const ur::StreamFormat &fmt, int count, std::string_view mode) {
    std::atomic<bool> failed{false};
    std::mutex writeLock;
    uint64_t written = 0;
    ur::Encoder encoder(fmt, [&](ur::Frame &&frame) {
        std::lock_guard lock(writeLock);
        ur::Packet packet{.kind = ur::video, .seq = frame.index, .display = frame.display,
                          .capture = frame.capture, .submit = frame.submit, .encoded = frame.encoded,
                          .size = static_cast<uint32_t>(frame.bytes.size())};
        std::memcpy(packet.sets, frame.sets, sizeof packet.sets);
        const size_t prefix = packet.sets[0] + packet.sets[1] + packet.sets[2];
        if (!packet.validFrame(written + 1, true) ||
            !ur::validHevcHvccSample(frame.bytes.data() + prefix, packet.size - prefix, prefix > 0) ||
            std::fwrite(&packet, sizeof packet, 1, output) != 1 ||
            std::fwrite(frame.bytes.data(), packet.size, 1, output) != 1) {
            failed = true;
            return;
        }
        ++written;
    });
    if (!encoder.open()) {
        std::fprintf(stderr, "VideoToolbox hardware encoder unavailable\n");
        return false;
    }
    NSDictionary *attrs = @{(__bridge id)kCVPixelBufferIOSurfacePropertiesKey: @{}};
    const auto type = fmt.hdr ? kCVPixelFormatType_420YpCbCr10BiPlanarVideoRange
                              : kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange;
    for (int i = 0; i < count; ++i) {
        @autoreleasepool {
            CVPixelBufferRef image = nullptr;
            if (CVPixelBufferCreate(nullptr, fmt.width, fmt.height, type,
                                    (__bridge CFDictionaryRef)attrs, &image) != kCVReturnSuccess) return false;
            if (CVPixelBufferLockBaseAddress(image, 0) != kCVReturnSuccess) {
                CVPixelBufferRelease(image);
                return false;
            }
            if (fmt.hdr) draw<uint16_t>(image, fmt.width, fmt.height, i, mode);
            else draw<uint8_t>(image, fmt.width, fmt.height, i, mode);
            CVPixelBufferUnlockBaseAddress(image, 0);
            const auto t = ur::nowUS();
            const auto deadline = t + 2'000'000;
            bool accepted = false;
            // Retry only slot contention. No missing reference frame can be
            // hidden by numbering a later submission as the skipped one.
            while (!failed && !encoder.failed() && !encoder.drops() && ur::nowUS() < deadline) {
                if (encoder.encode(image, i + 1, t, t, deadline)) {
                    accepted = true;
                    break;
                }
            }
            CVPixelBufferRelease(image);
            if (!accepted) return false;
        }
    }
    encoder.finish();
    std::lock_guard lock(writeLock);
    return !failed && !encoder.failed() && !encoder.drops() && written == static_cast<uint64_t>(count);
}

} // namespace

int main(int argc, char **argv) {
    @autoreleasepool {
        const int width = argc == 7 ? positive(argv[2]) : 0;
        const int height = argc == 7 ? positive(argv[3]) : 0;
        const int fps = argc == 7 ? positive(argv[4]) : 0;
        const int frames = argc == 7 ? positive(argv[5]) : 0;
        const std::string_view mode = argc == 7 ? argv[6] : "";
        if (width < 16 || width > 3840 || height < 16 || height > 2160 || ((width | height) & 1) ||
            (fps != 30 && fps != 60 && fps != 120) || !frames || frames > 36000 ||
            (mode != "sdr" && mode != "hdr" && mode != "detail" && mode != "blank")) {
            std::fprintf(stderr, "Usage: GenerateMac <new-file> <width> <height> <fps> <frames> <sdr|hdr|detail|blank>\n");
            return 64;
        }
        FILE *output = std::fopen(argv[1], "wbx");
        if (!output) {
            std::perror("Could not create output file");
            return 1;
        }
        const int kbps = width * height > 4400000 ? (fps > 60 ? 100000 : 60000) : (fps > 60 ? 60000 : 40000);
        const bool ok = generate(output, {width, height, fps, kbps, true, mode == "hdr"}, frames, mode);
        if (std::fclose(output) || !ok) {
            std::remove(argv[1]);
            std::fprintf(stderr, "Failed to produce a complete HEVC sequence\n");
            return 1;
        }
        std::printf("Generated %d %s HEVC frames, %dx%d at %d fps\n", frames, argv[6], width, height, fps);
        return 0;
    }
}
