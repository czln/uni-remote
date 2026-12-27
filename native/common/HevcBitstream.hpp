#pragma once
#include "Packet.hpp"
#include <array>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <vector>

namespace ur {

namespace hevc {
inline constexpr uint8_t nalVps = 32;
inline constexpr uint8_t nalSps = 33;
inline constexpr uint8_t nalPps = 34;
inline constexpr uint8_t nalAud = 35;
inline constexpr uint8_t nalEos = 36;
inline constexpr uint8_t nalEob = 37;
inline constexpr uint8_t nalFd = 38;
inline constexpr uint8_t nalPrefixSei = 39;
inline constexpr uint8_t nalSuffixSei = 40;
inline constexpr size_t maxNalsPerSample = 4096;

inline constexpr uint8_t nalType(uint8_t headerByte0) noexcept {
    return (headerByte0 >> 1) & 0x3Fu;
}
inline constexpr bool isVcl(uint8_t type) noexcept {
    return type <= 31u;
}
inline constexpr bool isIrap(uint8_t type) noexcept {
    return type >= 16u && type <= 21u;
}
inline constexpr bool isParamSet(uint8_t type) noexcept {
    return type >= nalVps && type <= nalPps;
}
inline constexpr bool isSkippedNonVcl(uint8_t type) noexcept {
    return type == nalAud || type == nalEos || type == nalEob || type == nalFd;
}

inline uint32_t readBe32(const uint8_t *p) noexcept {
    return (uint32_t(p[0]) << 24) |
           (uint32_t(p[1]) << 16) |
           (uint32_t(p[2]) << 8) |
           uint32_t(p[3]);
}

inline void writeBe32(uint8_t *p, uint32_t v) noexcept {
    p[0] = uint8_t((v >> 24) & 0xFFu);
    p[1] = uint8_t((v >> 16) & 0xFFu);
    p[2] = uint8_t((v >> 8) & 0xFFu);
    p[3] = uint8_t(v & 0xFFu);
}

struct NalSlice {
    const uint8_t *ptr = nullptr;
    size_t len = 0;
};

inline constexpr size_t inlineNalCapacity = 16;

// Stack-backed small vector for parsed HEVC NAL slices. Typical IDR/P frames
// carry 1-5 NALs, avoiding per-frame heap allocation while transparently
// overflowing to std::vector for rare >16-NAL multi-slice frames.
struct SmallNalList {
    std::array<NalSlice, inlineNalCapacity> inlineNals{};
    size_t inlineCount = 0;
    std::vector<NalSlice> overflow;

    size_t size() const noexcept {
        return inlineCount + overflow.size();
    }

    void push_back(NalSlice s) {
        if (inlineCount < inlineNalCapacity) {
            inlineNals[inlineCount++] = s;
        } else {
            if (overflow.empty()) overflow.reserve(32);
            overflow.push_back(s);
        }
    }

    template <class Fn>
    void forEach(Fn &&fn) const {
        for (size_t i = 0; i < inlineCount; ++i) {
            fn(inlineNals[i]);
        }
        for (const auto &s : overflow) {
            fn(s);
        }
    }
};

inline bool validNalHeader(const uint8_t *nal, size_t len) noexcept {
    // HEVC NAL header is 2 bytes:
    //   forbidden_zero_bit (1) == 0
    //   nal_unit_type      (6)
    //   nuh_layer_id       (6)
    //   nuh_temporal_id_plus1 (3) != 0
    return nal && len >= 2 && (nal[0] & 0x80u) == 0 && (nal[1] & 0x07u) != 0;
}

// Scans all NAL units in an Annex-B byte stream (supporting both 3-byte
// `00 00 01` and 4-byte `00 00 00 01` start codes, plus optional leading zero
// bytes before the first start code). Preserves emulation-prevention bytes and
// trailing payload zeros before 4-byte start codes. Rejects non-zero leading
// garbage, empty/truncated NAL units, dangling trailing start codes, and
// invalid HEVC NAL headers.
template<class Fn>
inline bool scanAnnexB(const uint8_t *data, size_t len, Fn &&onNal) {
    if (!data || len < 5) return false;

    size_t pos = 0;
    while (pos < len && data[pos] == 0) ++pos;
    if (pos < 2 || pos >= len || data[pos] != 1) return false;
    size_t nalStart = pos + 1;
    if (nalStart >= len) return false;

    while (nalStart < len) {
        size_t nalEnd = len;
        size_t nextNalStart = len;
        bool foundNext = false;

        for (size_t search = nalStart + 2; search < len; ) {
            const auto *onePtr = static_cast<const uint8_t *>(
                std::memchr(data + search, 1, len - search));
            if (!onePtr) break;
            const size_t one = static_cast<size_t>(onePtr - data);
            if (data[one - 1] == 0 && data[one - 2] == 0) {
                nalEnd = (one >= nalStart + 3 && data[one - 3] == 0) ? (one - 3) : (one - 2);
                nextNalStart = one + 1;
                foundNext = true;
                break;
            }
            search = one + 1;
        }

        const size_t nalLen = nalEnd - nalStart;
        if (!validNalHeader(data + nalStart, nalLen)) return false;
        if (foundNext && nextNalStart >= len) return false;
        if (!onNal(data + nalStart, nalLen)) return false;

        nalStart = nextNalStart;
    }
    return true;
}

inline bool buffersOverlap(const uint8_t *src, size_t srcLen, const std::vector<uint8_t> &dst) noexcept {
    if (!src || !srcLen || !dst.data() || !dst.capacity()) return false;
    const auto a0 = reinterpret_cast<std::uintptr_t>(src);
    const auto a1 = a0 + srcLen;
    const auto b0 = reinterpret_cast<std::uintptr_t>(dst.data());
    const auto b1 = b0 + dst.capacity();
    return a0 < b1 && b0 < a1;
}
} // namespace hevc

// Optional per-encoder parameter set cache so sync frames still carry
// `[VPS][SPS][PPS]` even if an encoder (such as Media Foundation) only emits
// sequence headers once or out-of-band instead of repeating them on every IDR.
struct HevcParamSetCache {
    std::vector<uint8_t> vps;
    std::vector<uint8_t> sps;
    std::vector<uint8_t> pps;

    void clear() noexcept {
        vps.clear();
        sps.clear();
        pps.clear();
    }

    bool complete() const noexcept {
        return vps.size() >= 2 && vps.size() <= maxParameter &&
               sps.size() >= 2 && sps.size() <= maxParameter &&
               pps.size() >= 2 && pps.size() <= maxParameter;
    }

    // Parse raw Annex-B sequence header blob (e.g. MF_MT_MPEG_SEQUENCE_HEADER)
    // and store any valid VPS/SPS/PPS found. Rejects malformed byte streams
    // without modifying existing cached parameter sets.
    bool updateFromAnnexB(const uint8_t *data, size_t len) {
        hevc::NalSlice nextVps{}, nextSps{}, nextPps{};
        bool foundAny = false;
        const bool ok = hevc::scanAnnexB(data, len, [&](const uint8_t *nal, size_t nalLen) -> bool {
            const uint8_t type = hevc::nalType(nal[0]);
            if (type == hevc::nalVps) {
                if (nalLen > maxParameter) return false;
                nextVps = {nal, nalLen};
                foundAny = true;
            } else if (type == hevc::nalSps) {
                if (nalLen > maxParameter) return false;
                nextSps = {nal, nalLen};
                foundAny = true;
            } else if (type == hevc::nalPps) {
                if (nalLen > maxParameter) return false;
                nextPps = {nal, nalLen};
                foundAny = true;
            }
            return true;
        });
        if (!ok || !foundAny) return false;
        if (nextVps.ptr) vps.assign(nextVps.ptr, nextVps.ptr + nextVps.len);
        if (nextSps.ptr) sps.assign(nextSps.ptr, nextSps.ptr + nextSps.len);
        if (nextPps.ptr) pps.assign(nextPps.ptr, nextPps.ptr + nextPps.len);
        return true;
    }
};

// Pure C++20 mirror of macOS `Decoder.mm::validSample(data, size, true, key)`.
// Validates a length-prefixed (4-byte BE) HVCC HEVC sample body (AFTER any
// out-of-band `[VPS][SPS][PPS]` prefix).
inline bool validHevcHvccSample(const uint8_t *data, size_t size, bool key) noexcept {
    if (!data && size) return false;
    unsigned count = 0;
    bool video = false, sync = false;
    while (size) {
        if (size < 5 || ++count > hevc::maxNalsPerSample) return false;
        const uint32_t n = hevc::readBe32(data);
        data += 4;
        size -= 4;
        if (n < 2u || n > size || (data[0] & 0x80u)) return false;
        const uint8_t type = hevc::nalType(data[0]);
        if (hevc::isParamSet(type)) return false;
        if (hevc::isVcl(type)) video = true;
        if (hevc::isIrap(type)) sync = true;
        data += n;
        size -= n;
    }
    return video && (!key || sync);
}

namespace hevc {

inline bool annexBToHvccImpl(const uint8_t *data, size_t len,
                             size_t reservePrefixBytes,
                             std::vector<uint8_t> &out,
                             uint32_t sets[3],
                             bool &isSync,
                             HevcParamSetCache *cache) {
    auto fail = [&]() -> bool {
        out.clear();
        if (sets) {
            sets[0] = 0;
            sets[1] = 0;
            sets[2] = 0;
        }
        isSync = false;
        return false;
    };

    if (!sets) return fail();

    NalSlice auVps{}, auSps{}, auPps{};
    SmallNalList bodyNals;
    size_t bodyBytes = 0;
    bool hasVcl = false;
    bool hasIrap = false;
    bool hasNonIrapVcl = false;

    const bool parsed = scanAnnexB(data, len, [&](const uint8_t *nal, size_t nalLen) -> bool {
        const uint8_t type = nalType(nal[0]);
        if (type == nalVps) {
            if (nalLen > maxParameter) return false;
            auVps = {nal, nalLen};
            return true;
        }
        if (type == nalSps) {
            if (nalLen > maxParameter) return false;
            auSps = {nal, nalLen};
            return true;
        }
        if (type == nalPps) {
            if (nalLen > maxParameter) return false;
            auPps = {nal, nalLen};
            return true;
        }
        if (isSkippedNonVcl(type)) {
            return true;
        }
        if (bodyNals.size() >= maxNalsPerSample) return false;
        if (nalLen > maxPayload - 4 || bodyBytes > maxPayload - 4 - nalLen) return false;
        if (isVcl(type)) {
            hasVcl = true;
            if (isIrap(type)) hasIrap = true;
            else hasNonIrapVcl = true;
        }
        bodyNals.push_back({nal, nalLen});
        bodyBytes += 4 + nalLen;
        return true;
    });

    if (!parsed || !hasVcl || (hasIrap && hasNonIrapVcl) || bodyBytes < 5 || bodyBytes > maxPayload) {
        return fail();
    }

    NalSlice useVps = auVps;
    NalSlice useSps = auSps;
    NalSlice usePps = auPps;
    if (cache) {
        if (!useVps.ptr && !cache->vps.empty()) useVps = {cache->vps.data(), cache->vps.size()};
        if (!useSps.ptr && !cache->sps.empty()) useSps = {cache->sps.data(), cache->sps.size()};
        if (!usePps.ptr && !cache->pps.empty()) usePps = {cache->pps.data(), cache->pps.size()};
    }

    uint32_t nextSets[3] = {0, 0, 0};
    size_t psBytes = 0;
    if (hasIrap) {
        if (!validNalHeader(useVps.ptr, useVps.len) || useVps.len > maxParameter ||
            nalType(useVps.ptr[0]) != nalVps ||
            !validNalHeader(useSps.ptr, useSps.len) || useSps.len > maxParameter ||
            nalType(useSps.ptr[0]) != nalSps ||
            !validNalHeader(usePps.ptr, usePps.len) || usePps.len > maxParameter ||
            nalType(usePps.ptr[0]) != nalPps) {
            return fail();
        }
        nextSets[0] = uint32_t(useVps.len);
        nextSets[1] = uint32_t(useSps.len);
        nextSets[2] = uint32_t(usePps.len);
        psBytes = useVps.len + useSps.len + usePps.len;
    }

    const size_t hvccBytes = psBytes + bodyBytes;
    if (reservePrefixBytes > SIZE_MAX - hvccBytes) {
        return fail();
    }
    const size_t totalBytes = reservePrefixBytes + hvccBytes;

    auto emit = [&](std::vector<uint8_t> &target) {
        target.resize(totalBytes);
        uint8_t *dst = target.data();
        if (reservePrefixBytes) {
            std::memset(dst, 0, reservePrefixBytes);
            dst += reservePrefixBytes;
        }
        if (hasIrap) {
            std::memcpy(dst, useVps.ptr, useVps.len);
            dst += useVps.len;
            std::memcpy(dst, useSps.ptr, useSps.len);
            dst += useSps.len;
            std::memcpy(dst, usePps.ptr, usePps.len);
            dst += usePps.len;
        }
        bodyNals.forEach([&](const NalSlice &nal) {
            writeBe32(dst, uint32_t(nal.len));
            dst += 4;
            std::memcpy(dst, nal.ptr, nal.len);
            dst += nal.len;
        });
    };

    auto updateCache = [&]() {
        if (!cache) return;
        if (auVps.ptr) cache->vps.assign(auVps.ptr, auVps.ptr + auVps.len);
        if (auSps.ptr) cache->sps.assign(auSps.ptr, auSps.ptr + auSps.len);
        if (auPps.ptr) cache->pps.assign(auPps.ptr, auPps.ptr + auPps.len);
    };

    if (buffersOverlap(data, len, out)) {
        std::vector<uint8_t> temp;
        emit(temp);
        updateCache();
        out = std::move(temp);
    } else {
        emit(out);
        updateCache();
    }

    sets[0] = nextSets[0];
    sets[1] = nextSets[1];
    sets[2] = nextSets[2];
    isSync = hasIrap;
    return true;
}

} // namespace hevc

// Converts an HEVC Annex-B access unit (3-byte `00 00 01` or 4-byte `00 00 00 01`
// start codes) into the Uni Remote wire format expected by macOS VideoToolbox:
//   - Sync (IRAP: BLA/IDR/CRA, NAL types 16..21) frames:
//       `out` = `[raw VPS][raw SPS][raw PPS][4-byte BE len + NAL]...`
//       `sets` = `{vpsLen, spsLen, ppsLen}`
//       `isSync = true`
//   - Non-sync (delta) frames:
//       `out` = `[4-byte BE len + NAL]...`
//       `sets` = `{0, 0, 0}`
//       `isSync = false`
// Strips in-band VPS/SPS/PPS (32..34) and AUD/EOS/EOB/FD (35..38) from the
// HVCC body so every produced packet passes macOS `Decoder::validSample()`.
// Pass an optional `HevcParamSetCache` to reuse parameter sets across frames.
inline bool annexBToHvcc(const uint8_t *data, size_t len,
                         std::vector<uint8_t> &out,
                         std::array<uint32_t, 3> &sets,
                         bool &isSync,
                         HevcParamSetCache *cache = nullptr) {
    return hevc::annexBToHvccImpl(data, len, 0, out, sets.data(), isSync, cache);
}

// Single-buffer framed variant: reserves `reservePrefixBytes` leading zero bytes
// (e.g. sizeof(ur::Packet) == 72) and writes the HVCC payload directly after
// the prefix so the caller can stamp the packet header in-place and move `out`
// straight into DirectTls::sendOwned() with zero extra copy.
inline bool annexBToHvccInto(const uint8_t *data, size_t len,
                             HevcParamSetCache &cache,
                             size_t reservePrefixBytes,
                             std::vector<uint8_t> &out,
                             uint32_t sets[3],
                             bool &isSync) {
    return hevc::annexBToHvccImpl(data, len, reservePrefixBytes, out, sets, isSync, &cache);
}

// Converts Uni Remote wire format (`sets[0..2]` raw VPS/SPS/PPS prefix +
// 4-byte big-endian length-prefixed HVCC NALUs) into 4-byte start-code Annex-B
// (`00 00 00 01`) suitable for Windows hardware HEVC decoders (D3D11/MF/NVDEC).
inline bool hvccToAnnexB(const uint8_t *data, size_t len,
                         const std::array<uint32_t, 3> &sets,
                         std::vector<uint8_t> &out) {
    auto fail = [&]() -> bool {
        out.clear();
        return false;
    };

    const uint64_t prefix = uint64_t(sets[0]) + sets[1] + sets[2];
    const bool hasSets = prefix != 0;
    if (hasSets) {
        if (sets[0] < 2 || sets[0] > maxParameter ||
            sets[1] < 2 || sets[1] > maxParameter ||
            sets[2] < 2 || sets[2] > maxParameter) {
            return fail();
        }
    }
    if (!data || len < prefix + 5 || len - prefix > maxPayload) {
        return fail();
    }

    if (hasSets) {
        size_t off = 0;
        for (size_t i = 0; i < 3; ++i) {
            const uint8_t *ps = data + off;
            if (!hevc::validNalHeader(ps, sets[i]) ||
                hevc::nalType(ps[0]) != uint8_t(hevc::nalVps + i)) {
                return fail();
            }
            off += sets[i];
        }
    }

    // First pass: validate entire HVCC body strictly before writing output.
    size_t bodyOff = static_cast<size_t>(prefix);
    size_t nalCount = 0;
    bool hasVcl = false;
    bool hasIrap = false;
    while (bodyOff < len) {
        if (len - bodyOff < 5 || ++nalCount > hevc::maxNalsPerSample) return fail();
        const uint32_t n = hevc::readBe32(data + bodyOff);
        bodyOff += 4;
        if (n < 2u || n > len - bodyOff) return fail();
        const uint8_t *nal = data + bodyOff;
        if (!hevc::validNalHeader(nal, n)) return fail();
        const uint8_t type = hevc::nalType(nal[0]);
        if (hevc::isParamSet(type)) return fail();
        if (hevc::isVcl(type)) hasVcl = true;
        if (hevc::isIrap(type)) hasIrap = true;
        bodyOff += n;
    }
    if (!hasVcl || (hasSets && !hasIrap)) return fail();

    // Exact output size: each of the 3 raw parameter sets gets a 4-byte start
    // code (+12 bytes), and each HVCC NAL replaces its 4-byte BE length prefix
    // with a 4-byte start code (+0 bytes).
    const size_t totalOut = len + (hasSets ? 12u : 0u);
    auto emit = [&](std::vector<uint8_t> &target) {
        static constexpr uint8_t startCode[4] = {0, 0, 0, 1};
        target.resize(totalOut);
        uint8_t *dst = target.data();
        size_t srcOff = 0;
        if (hasSets) {
            for (size_t i = 0; i < 3; ++i) {
                std::memcpy(dst, startCode, 4);
                dst += 4;
                std::memcpy(dst, data + srcOff, sets[i]);
                dst += sets[i];
                srcOff += sets[i];
            }
        }
        while (srcOff < len) {
            const uint32_t n = hevc::readBe32(data + srcOff);
            srcOff += 4;
            std::memcpy(dst, startCode, 4);
            dst += 4;
            std::memcpy(dst, data + srcOff, n);
            dst += n;
            srcOff += n;
        }
    };

    if (hevc::buffersOverlap(data, len, out)) {
        std::vector<uint8_t> temp;
        emit(temp);
        out = std::move(temp);
    } else {
        emit(out);
    }
    return true;
}

} // namespace ur
