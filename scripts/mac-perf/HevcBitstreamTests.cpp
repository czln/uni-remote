// Pure C++20 verification of native/common headers and HEVC Annex-B <-> HVCC conversion.
// Can be compiled standalone with `-Inative/common` (zero macOS frameworks) OR with
// `-DUR_TEST_MAC_DECODER_CROSSCHECK -Inative/mac` linked with Decoder.mm to cross-check
// against macOS `ur::validSample()`.
#ifdef NDEBUG
#undef NDEBUG
#endif

#include "AdaptiveRate.hpp"
#include "AdmissionPressure.hpp"
#include "AdmissionTiming.hpp"
#include "ByteCredit.hpp"
#include "CaptureRate.hpp"
#include "ConfirmClock.hpp"
#include "DirectTls.hpp"
#include "EncoderKeepalive.hpp"
#include "EncoderWake.hpp"
#include "Freshness.hpp"
#include "HevcBitstream.hpp"
#include "InputHistory.hpp"
#include "Packet.hpp"
#include "SourceSkip.hpp"
#include "StillFrame.hpp"
#include "VisibleAge.hpp"

#include <array>
#include <cassert>
#include <cstdio>
#include <cstring>
#include <vector>

#ifdef UR_TEST_MAC_DECODER_CROSSCHECK
namespace ur {
bool validSample(const uint8_t *data, size_t size, bool hevc, bool key);
}
#endif

namespace {
using namespace ur;
using Bytes = std::vector<uint8_t>;

void appendNal(Bytes &buf, uint8_t type, const Bytes &payload = {0x81}, bool startCode3 = false, uint8_t tidPlus1 = 1) {
    if (!startCode3) buf.push_back(0);
    buf.push_back(0);
    buf.push_back(0);
    buf.push_back(1);
    buf.push_back(uint8_t(type << 1));
    buf.push_back(tidPlus1);
    buf.insert(buf.end(), payload.begin(), payload.end());
}

void assertMatchesMacDecoder(const Bytes &hvcc, const std::array<uint32_t, 3> &sets, bool isSync) {
    const size_t prefix = size_t(sets[0]) + sets[1] + sets[2];
    assert(hvcc.size() >= prefix + 5);
    assert(validHevcHvccSample(hvcc.data() + prefix, hvcc.size() - prefix, isSync));
#ifdef UR_TEST_MAC_DECODER_CROSSCHECK
    assert(validSample(hvcc.data() + prefix, hvcc.size() - prefix, true, isSync));
#endif
    Packet p{.kind = video, .seq = isSync ? 1u : 2u, .display = 98, .capture = 100, .submit = 105, .encoded = 112,
             .sets = {sets[0], sets[1], sets[2]}, .size = uint32_t(hvcc.size())};
    assert(p.validFrame(p.seq, true));
}

void testPacketWireLayout() {
    static_assert(sizeof(Packet) == 72);
    Packet p{};
    assert(std::memcmp(&p.magic, "URV1", 4) == 0);
    const uint64_t tag = stillTag;
    assert(std::memcmp(&tag, "URSTILR1", 8) == 0);
    assert(StillTag == stillTag);
    assert(direct_tls::rawKeyLen == 97);
    assert(direct_tls::digestSize == 32);
    assert(std::strcmp(direct_tls::alpn, "uni-remote/video-direct-1") == 0);
}

void testIdrAndDeltaRoundTrip() {
    // 4-byte start code IDR with VPS, SPS, PPS, PREFIX_SEI, multi-slice IDR,
    // emulation-prevention sequences, and trailing payload zeros.
    Bytes idr;
    appendNal(idr, 32, {0x0C, 0x01, 0xFF, 0xFF});
    appendNal(idr, 33, {0x01, 0x01, 0x60, 0x00, 0x00, 0x03, 0x00, 0x90});
    appendNal(idr, 34, {0xC1, 0x72, 0xB4, 0x62, 0x40});
    appendNal(idr, 39, {0x02, 0x00, 0x00, 0x03, 0x01, 0x00, 0x00}); // trailing zeros + EPB
    appendNal(idr, 19, {0x80, 0x00, 0x00});                          // trailing zeros
    appendNal(idr, 19, {0x90, 0x00, 0x00, 0x03, 0x00, 0x01, 0x00, 0x00});

    Bytes hvcc;
    std::array<uint32_t, 3> sets{};
    bool isSync = false;
    assert(annexBToHvcc(idr.data(), idr.size(), hvcc, sets, isSync));
    assert(isSync);
    assert(sets[0] == 6 && sets[1] == 10 && sets[2] == 7);
    assert(hvcc.size() == idr.size() - 12);
    assertMatchesMacDecoder(hvcc, sets, true);

    // Parameter sets placed raw at front in VPS/SPS/PPS order.
    assert(hevc::nalType(hvcc[0]) == 32);
    assert(hevc::nalType(hvcc[sets[0]]) == 33);
    assert(hevc::nalType(hvcc[sets[0] + sets[1]]) == 34);

    // Round-trip back to Annex-B must match original byte-for-byte.
    Bytes roundTrip;
    assert(hvccToAnnexB(hvcc.data(), hvcc.size(), sets, roundTrip));
    assert(roundTrip == idr);

    // Delta (P-frame) with TRAIL_R + SUFFIX_SEI.
    Bytes delta;
    appendNal(delta, 1, {0x00, 0x00, 0x03, 0x01, 0x02, 0x00, 0x00, 0x00, 0x04});
    appendNal(delta, 40, {0x05, 0xAA, 0xBB});

    assert(annexBToHvcc(delta.data(), delta.size(), hvcc, sets, isSync));
    assert(!isSync);
    assert(sets[0] == 0 && sets[1] == 0 && sets[2] == 0);
    assert(hvcc.size() == delta.size());
    assertMatchesMacDecoder(hvcc, sets, false);

    assert(hvccToAnnexB(hvcc.data(), hvcc.size(), sets, roundTrip));
    assert(roundTrip == delta);
}

void testThreeByteStartCodesAndStripping() {
    // Mixed 3-byte & 4-byte start codes, extra leading zero byte, AUD(35),
    // EOS(36), EOB(37), FD(38), out-of-order & repeated parameter sets.
    Bytes src = {0x00}; // leading_zero_8bits
    appendNal(src, 35, {0x10}, /*startCode3=*/true);       // AUD (stripped)
    appendNal(src, 34, {0xAA, 0xBB}, /*startCode3=*/true); // PPS (out of order)
    appendNal(src, 32, {0x11, 0x22}, /*startCode3=*/true); // old VPS
    appendNal(src, 32, {0x33, 0x44, 0x55}, /*startCode3=*/false); // newer VPS
    appendNal(src, 33, {0x66, 0x77, 0x88, 0x99}, /*startCode3=*/true); // SPS
    appendNal(src, 38, {0xFF, 0xFF, 0x80}, /*startCode3=*/true); // Filler (stripped)
    appendNal(src, 20, {0xAB, 0xCD, 0xEF}, /*startCode3=*/true); // IDR_N_LP
    appendNal(src, 36, {}, /*startCode3=*/true);           // 2-byte EOS (stripped)
    appendNal(src, 37, {}, /*startCode3=*/false);          // 2-byte EOB (stripped)

    Bytes hvcc;
    std::array<uint32_t, 3> sets{};
    bool isSync = false;
    assert(annexBToHvcc(src.data(), src.size(), hvcc, sets, isSync));
    assert(isSync);
    assert(sets[0] == 5 && sets[1] == 6 && sets[2] == 4);
    // Body should contain ONLY the 5-byte IDR_N_LP with 4-byte length prefix = 9 bytes.
    assert(hvcc.size() == 5 + 6 + 4 + 4 + 5);
    assert(hvcc[2] == 0x33 && hvcc[3] == 0x44 && hvcc[4] == 0x55); // newer VPS kept
    assertMatchesMacDecoder(hvcc, sets, true);

    // Round-trip emits canonical 4-byte start codes in [VPS][SPS][PPS][IDR_N_LP] order.
    Bytes annexB;
    assert(hvccToAnnexB(hvcc.data(), hvcc.size(), sets, annexB));
    Bytes expected;
    appendNal(expected, 32, {0x33, 0x44, 0x55});
    appendNal(expected, 33, {0x66, 0x77, 0x88, 0x99});
    appendNal(expected, 34, {0xAA, 0xBB});
    appendNal(expected, 20, {0xAB, 0xCD, 0xEF});
    assert(annexB == expected);
}

void testAllIrapAndNonIrapVclTypes() {
    Bytes ps;
    appendNal(ps, 32, {0x10});
    appendNal(ps, 33, {0x20});
    appendNal(ps, 34, {0x30});

    for (uint8_t irap = 16; irap <= 21; ++irap) {
        Bytes frame = ps;
        appendNal(frame, irap, {0x55, 0x66});
        Bytes hvcc;
        std::array<uint32_t, 3> sets{};
        bool isSync = false;
        assert(annexBToHvcc(frame.data(), frame.size(), hvcc, sets, isSync));
        assert(isSync && sets[0] == 3 && sets[1] == 3 && sets[2] == 3);
        assertMatchesMacDecoder(hvcc, sets, true);
    }

    for (uint8_t vcl : {uint8_t(0), uint8_t(1), uint8_t(2), uint8_t(8), uint8_t(9)}) {
        Bytes frame;
        appendNal(frame, vcl, {0x77, 0x88}, /*startCode3=*/true);
        Bytes hvcc;
        std::array<uint32_t, 3> sets{};
        bool isSync = true;
        assert(annexBToHvcc(frame.data(), frame.size(), hvcc, sets, isSync));
        assert(!isSync && sets[0] == 0 && sets[1] == 0 && sets[2] == 0);
        assertMatchesMacDecoder(hvcc, sets, false);
    }
}

void testParamSetCacheAndInBandDeltaSets() {
    HevcParamSetCache cache;
    assert(!cache.complete());

    // Simulate Media Foundation MF_MT_MPEG_SEQUENCE_HEADER at encoder init.
    Bytes seqHdr;
    appendNal(seqHdr, 32, {0xA1, 0xA2});
    appendNal(seqHdr, 33, {0xB1, 0xB2, 0xB3});
    appendNal(seqHdr, 34, {0xC1});
    assert(cache.updateFromAnnexB(seqHdr.data(), seqHdr.size()));
    assert(cache.complete());

    // IDR without in-band parameter sets pulls them from cache.
    Bytes idrNoPs;
    appendNal(idrNoPs, 19, {0x99, 0x88}, /*startCode3=*/true);
    Bytes hvcc;
    std::array<uint32_t, 3> sets{};
    bool isSync = false;
    assert(!annexBToHvcc(idrNoPs.data(), idrNoPs.size(), hvcc, sets, isSync)); // fails without cache
    assert(annexBToHvcc(idrNoPs.data(), idrNoPs.size(), hvcc, sets, isSync, &cache));
    assert(isSync && sets[0] == 4 && sets[1] == 5 && sets[2] == 3);
    assertMatchesMacDecoder(hvcc, sets, true);

    // Non-sync P-frame carrying unexpected in-band VPS/SPS/PPS must strip them
    // from HVCC body, set sets={0,0,0}, isSync=false, AND refresh cache!
    Bytes deltaWithNewPs;
    appendNal(deltaWithNewPs, 32, {0xD1, 0xD2, 0xD3});
    appendNal(deltaWithNewPs, 33, {0xE1, 0xE2});
    appendNal(deltaWithNewPs, 34, {0xF1, 0xF2});
    appendNal(deltaWithNewPs, 1, {0x42, 0x43});
    assert(annexBToHvcc(deltaWithNewPs.data(), deltaWithNewPs.size(), hvcc, sets, isSync, &cache));
    assert(!isSync && sets[0] == 0 && sets[1] == 0 && sets[2] == 0);
    assertMatchesMacDecoder(hvcc, sets, false);
    assert(cache.vps.size() == 5 && cache.sps.size() == 4 && cache.pps.size() == 4);

    // Malformed frame must NOT poison cache.
    Bytes bad;
    appendNal(bad, 32, {0x01});
    bad.push_back(0); bad.push_back(0); bad.push_back(0); bad.push_back(1); // dangling start code
    assert(!annexBToHvcc(bad.data(), bad.size(), hvcc, sets, isSync, &cache));
    assert(cache.vps.size() == 5 && cache.vps[2] == 0xD1);

    // Subsequent IDR uses updated cache!
    assert(annexBToHvcc(idrNoPs.data(), idrNoPs.size(), hvcc, sets, isSync, &cache));
    assert(isSync && sets[0] == 5 && sets[1] == 4 && sets[2] == 4);
    assert(hvcc[2] == 0xD1);
    assertMatchesMacDecoder(hvcc, sets, true);
}

void testAliasingInPlace() {
    Bytes orig;
    appendNal(orig, 32, {0x11, 0x22});
    appendNal(orig, 33, {0x33, 0x44, 0x55});
    appendNal(orig, 34, {0x66});
    appendNal(orig, 19, {0x77, 0x88, 0x99});

    Bytes buf = orig;
    std::array<uint32_t, 3> sets{};
    bool isSync = false;
    assert(annexBToHvcc(buf.data(), buf.size(), buf, sets, isSync));
    assert(isSync && sets[0] == 4 && sets[1] == 5 && sets[2] == 3);
    assertMatchesMacDecoder(buf, sets, true);

    assert(hvccToAnnexB(buf.data(), buf.size(), sets, buf));
    assert(buf == orig);
}

void testMalformedAndBoundaries() {
    auto expectFailAnnexB = [](const Bytes &in) {
        Bytes out = {0xDE, 0xAD};
        std::array<uint32_t, 3> sets = {1, 2, 3};
        bool isSync = true;
        assert(!annexBToHvcc(in.empty() ? nullptr : in.data(), in.size(), out, sets, isSync));
        assert(out.empty() && sets[0] == 0 && sets[1] == 0 && sets[2] == 0 && !isSync);
    };

    expectFailAnnexB({});
    expectFailAnnexB({0, 0, 1, 2});                                // < 5 bytes
    expectFailAnnexB({0, 1, 2, 1, 3});                             // invalid start code
    expectFailAnnexB({0xFF, 0, 0, 1, 2, 1, 3});                    // non-zero leading garbage
    expectFailAnnexB({0, 0, 0, 0, 0, 0});                          // all zeros
    expectFailAnnexB({0, 0, 0, 1, 0x82, 1, 0x80});                 // forbidden_zero_bit == 1
    expectFailAnnexB({0, 0, 0, 1, 2, 0, 0x80});                    // temporal_id_plus1 == 0
    expectFailAnnexB({0, 0, 0, 1, 0, 0, 0, 1, 2, 1, 3});           // empty first NAL
    expectFailAnnexB({0, 0, 0, 1, 0, 0, 1, 2, 1, 3});              // empty first NAL (3-byte SC)
    expectFailAnnexB({0, 0, 0, 1, 2, 1, 4, 0, 0, 0, 1});           // dangling trailing 4-byte SC
    expectFailAnnexB({0, 0, 0, 1, 2, 1, 4, 0, 0, 1});              // dangling trailing 3-byte SC
    expectFailAnnexB({0, 0, 0, 1, 2, 1, 4, 0, 0, 1, 2});           // 1-byte trailing NAL

    // Incomplete parameter sets on IRAP, or no VCL, or mixed IRAP + non-IRAP VCL.
    for (auto types : {std::initializer_list<uint8_t>{32, 33, 19},
                       std::initializer_list<uint8_t>{32, 34, 19},
                       std::initializer_list<uint8_t>{33, 34, 19},
                       std::initializer_list<uint8_t>{19},
                       std::initializer_list<uint8_t>{32, 33, 34},
                       std::initializer_list<uint8_t>{32, 33, 34, 35},
                       std::initializer_list<uint8_t>{32, 33, 34, 39},
                       std::initializer_list<uint8_t>{32, 33, 34, 19, 1}}) {
        Bytes b;
        for (uint8_t t : types) appendNal(b, t);
        expectFailAnnexB(b);
    }

    // Parameter set > maxParameter (4096).
    {
        Bytes b;
        appendNal(b, 32, Bytes(maxParameter - 1, 0x80)); // 2 header + 4095 = 4097
        appendNal(b, 33);
        appendNal(b, 34);
        appendNal(b, 19);
        expectFailAnnexB(b);
    }

    // > 4096 body NAL units.
    {
        Bytes b;
        for (size_t i = 0; i <= 4096; ++i) appendNal(b, 1, {0x42}, /*startCode3=*/true);
        expectFailAnnexB(b);
    }

    // Exact maxPayload boundary passes; maxPayload + 1 fails.
    {
        Bytes b;
        appendNal(b, 1, Bytes(maxPayload - 6, 0x42)); // 4-byte BE len + 2-byte hdr + (maxPayload-6) == maxPayload
        Bytes out;
        std::array<uint32_t, 3> sets{};
        bool isSync = false;
        assert(annexBToHvcc(b.data(), b.size(), out, sets, isSync));
        assert(out.size() == maxPayload && !isSync);
        assertMatchesMacDecoder(out, sets, false);

        b.push_back(0x42);
        expectFailAnnexB(b);
    }

    // hvccToAnnexB malformed cases.
    auto expectFailHvcc = [](const Bytes &in, const std::array<uint32_t, 3> &sets) {
        Bytes out = {0xAB};
        assert(!hvccToAnnexB(in.empty() ? nullptr : in.data(), in.size(), sets, out));
        assert(out.empty());
    };

    expectFailHvcc({}, {0, 0, 0});
    expectFailHvcc({0, 0, 0, 3, 2, 1, 0x80}, {3, 3, 0});                       // partial sets
    expectFailHvcc({0, 0, 0, 3, 2, 1, 0x80}, {1, 3, 3});                       // set < 2 bytes
    expectFailHvcc({0, 0, 0, 4, 2, 1, 0x80}, {0, 0, 0});                       // length exceeds buffer
    expectFailHvcc({0, 0, 0, 1, 2}, {0, 0, 0});                                // NAL len < 2
    expectFailHvcc({0, 0, 0, 3, 0x82, 1, 0x80}, {0, 0, 0});                    // forbidden bit
    expectFailHvcc({0, 0, 0, 3, 2, 0, 0x80}, {0, 0, 0});                       // temporal id 0
    expectFailHvcc({0, 0, 0, 3, uint8_t(32 << 1), 1, 0x80}, {0, 0, 0});        // in-band VPS
    expectFailHvcc({0, 0, 0, 3, uint8_t(39 << 1), 1, 0x80}, {0, 0, 0});        // SEI only, no VCL
    // Non-IRAP with non-zero sets must be rejected.
    expectFailHvcc({uint8_t(32 << 1), 1, 9, uint8_t(33 << 1), 1, 9, uint8_t(34 << 1), 1, 9,
                    0, 0, 0, 3, uint8_t(1 << 1), 1, 0x80}, {3, 3, 3});
    // Swapped VPS/SPS in sets must be rejected.
    expectFailHvcc({uint8_t(33 << 1), 1, 9, uint8_t(32 << 1), 1, 9, uint8_t(34 << 1), 1, 9,
                    0, 0, 0, 3, uint8_t(19 << 1), 1, 0x80}, {3, 3, 3});
}

} // namespace

int main() {
    testPacketWireLayout();
    testIdrAndDeltaRoundTrip();
    testThreeByteStartCodesAndStripping();
    testAllIrapAndNonIrapVclTypes();
    testParamSetCacheAndInBandDeltaSets();
    testAliasingInPlace();
    testMalformedAndBoundaries();
#ifdef UR_TEST_MAC_DECODER_CROSSCHECK
    std::puts("PASS HevcBitstreamTests (with macOS Decoder::validSample cross-check)");
#else
    std::puts("PASS HevcBitstreamTests (standalone pure C++20)");
#endif
    return 0;
}
