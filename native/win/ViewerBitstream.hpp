#pragma once

#include "HevcBitstream.hpp"

#include <array>
#include <cstddef>
#include <cstdint>
#include <span>
#include <vector>

namespace ur::win {
namespace viewer_hevc {

// Read just the parameter-set fields needed before handing the sample to
// a decoder. All offsets below refer to the RBSP, without escape bytes.
class SpsBits {
public:
    explicit SpsBits(std::span<const uint8_t> rbsp) : data_(rbsp) {}

    bool skip(size_t count) noexcept {
        if (count > data_.size() * 8 - pos_) return false;
        pos_ += count;
        return true;
    }

    bool read(unsigned count, uint32_t &value) noexcept {
        if (count > 32 || count > data_.size() * 8 - pos_) return false;
        value = 0;
        for (unsigned i = 0; i < count; ++i, ++pos_) {
            value = (value << 1) | ((data_[pos_ / 8] >> (7 - pos_ % 8)) & 1u);
        }
        return true;
    }

    bool ue(uint32_t &value) noexcept {
        unsigned zeros = 0;
        uint32_t bit;
        do {
            if (!read(1, bit)) return false;
            if (!bit && ++zeros >= 32) return false;
        } while (!bit);
        if (!read(zeros, value)) return false;
        value += (uint32_t{1} << zeros) - 1;
        return true;
    }

private:
    std::span<const uint8_t> data_;
    size_t pos_ = 0;
};

inline bool skipProfileTierLevel(SpsBits &bits, uint32_t layersMinusOne) noexcept {
    // Each profile, including its constraints, occupies 88 bits. The level
    // occupies another 8. Sub-layer profiles and levels are independently optional.
    if (layersMinusOne > 6 || !bits.skip(88 + 8)) return false;
    if (!layersMinusOne) return true;
    uint32_t flags;
    if (!bits.read(16, flags)) return false; // Includes reserved_zero_2bits.
    for (uint32_t i = 0; i < layersMinusOne; ++i) {
        if ((flags & 0x8000u) && !bits.skip(88)) return false;
        if ((flags & 0x4000u) && !bits.skip(8)) return false;
        flags <<= 2;
    }
    return true;
}

inline bool matchesSps(std::span<const uint8_t> nal, const StreamFormat &format) noexcept {
    if (nal.size() < 3 || nal.size() > maxParameter) return false;
    std::array<uint8_t, maxParameter> rbsp;
    size_t size = 0;
    for (size_t i = 2; i < nal.size(); ++i) {
        if (i >= 4 && !nal[i - 2] && !nal[i - 1] && nal[i] == 3) {
            if (i + 1 == nal.size() || nal[i + 1] > 3) return false;
            continue;
        }
        rbsp[size++] = nal[i];
    }

    SpsBits bits({rbsp.data(), size});
    uint32_t layers, id, chroma, width, height, crop, lumaDepth, chromaDepth;
    if (!bits.skip(4) || !bits.read(3, layers) || !bits.skip(1) ||
        !skipProfileTierLevel(bits, layers) || !bits.ue(id) || id > 15 ||
        !bits.ue(chroma) || chroma != 1 ||
        !bits.ue(width) || !bits.ue(height) || !bits.read(1, crop)) return false;

    // Allow alignment of the coded surface, but bound allocations even when
    // an oversized coded image claims to crop down to the negotiated size.
    if (width > 4096 || height > 2304) return false;
    uint32_t left = 0, right = 0, top = 0, bottom = 0;
    if (crop && (!bits.ue(left) || !bits.ue(right) || !bits.ue(top) || !bits.ue(bottom))) return false;
    const uint32_t depthMinus8 = format.hdr ? 2u : 0u;
    // The presenter copies from (0,0). Accept right/bottom alignment padding
    // only, in units of two luma samples for 4:2:0.
    return left == 0 && top == 0 &&
           width == uint64_t(format.width) + 2 * uint64_t(right) &&
           height == uint64_t(format.height) + 2 * uint64_t(bottom) &&
           bits.ue(lumaDepth) && bits.ue(chromaDepth) &&
           lumaDepth == depthMinus8 && chromaDepth == depthMinus8;
}

} // namespace viewer_hevc

// The caller checks continuity against its expected wire sequence before
// reading the payload. Keep the vector reusable, but never leave stale bytes
// in it after rejecting a sample, including a mid-stream format change.
inline bool viewerAnnexB(const Packet &packet, std::span<const uint8_t> payload,
                         const StreamFormat &format, std::vector<uint8_t> &annexB) {
    if (!format.hevc || format.width < 16 || format.height < 16 ||
        format.width > 3840 || format.height > 2160 || format.width % 2 || format.height % 2 ||
        !packet.seq || !packet.validFrame(packet.seq, true) || packet.size != payload.size()) {
        annexB.clear();
        return false;
    }
    const std::array<uint32_t, 3> sets{packet.sets[0], packet.sets[1], packet.sets[2]};
    if (!hvccToAnnexB(payload.data(), payload.size(), sets, annexB)) return false;

    // Validate the decoder's view of the byte stream too. The wire prefix
    // must be the only source of parameter sets, with one picture per packet.
    const bool key = sets[0] != 0;
    size_t index = 0;
    bool hasSlice = false;
    const bool valid = hevc::scanAnnexB(annexB.data(), annexB.size(), [&](const uint8_t *nal, size_t n) {
        if (n < 3 || (nal[0] & 1u) || (nal[1] & 0xf8u)) return false; // Single layer.
        const uint8_t type = hevc::nalType(nal[0]);
        if (key && index < sets.size()) {
            if (n != sets[index] || type != hevc::nalVps + index) return false;
            ++index;
            return type != hevc::nalSps || viewer_hevc::matchesSps({nal, n}, format);
        }
        if (hevc::isParamSet(type) || ++index > hevc::maxNalsPerSample + (key ? 3u : 0u)) return false;
        if (hevc::isVcl(type)) {
            const bool firstSlice = (nal[2] & 0x80u) != 0;
            if (hevc::isIrap(type) != key || firstSlice == hasSlice) return false;
            hasSlice = true;
        }
        return true;
    });
    if (valid && hasSlice) return true;
    annexB.clear();
    return false;
}

} // namespace ur::win
