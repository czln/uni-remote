// Standalone CPU test. No windows, graphics device or codec library required.
#ifdef NDEBUG
#undef NDEBUG
#endif
#include "ViewerBitstream.hpp"

#include <bit>
#include <cassert>
#include <cstdio>
#include <utility>

namespace {
using namespace ur;
using Bytes = std::vector<uint8_t>;

struct Sample {
    Packet packet{.kind = video, .seq = 1, .capture = 1, .submit = 2, .encoded = 3};
    Bytes payload;

    void append(const Bytes &nal) {
        const auto pos = payload.size();
        payload.resize(pos + 4);
        hevc::writeBe32(payload.data() + pos, uint32_t(nal.size()));
        payload.insert(payload.end(), nal.begin(), nal.end());
        packet.size = uint32_t(payload.size());
    }

    void reject(StreamFormat format) const {
        Bytes out{0xAA};
        assert(!win::viewerAnnexB(packet, payload, format, out));
        assert(out.empty());
    }
};

// One 62 x 46 blue frame, libx265 Main, zerolatency, info=0. The decoder
// must use the conformance window on the coded 64 x 48 surface.
void testRealAccessUnit() {
    const Bytes source{
        0,0,0,1,0x40,1,0x0c,1,0xff,0xff,1,0x60,0,0,3,0,0x90,0,0,3,0,0,3,0,0x1e,0xba,2,0x40,
        0,0,0,1,0x42,1,1,1,0x60,0,0,3,0,0x90,0,0,3,0,0,3,0,0x1e,0xa0,0x20,0x83,0x1d,0x56,
        0x5b,0xa4,0xa4,0xc2,0xf0,0x16,0x80,0x80,0,0,3,0,0x80,0,0,0x1e,0x04,
        0,0,0,1,0x44,1,0xc0,0x71,0x81,0x12,
        0,0,0,1,0x28,1,0xad,0xe0,0xc7,0xa7,0xff,0xbc,0x85,0xa0,0xea,0xb4,0x0f,0xbc,0xda,
        0x48,0xc5,0xa8,0x37,0xc0
    };
    Sample frame;
    bool sync = false;
    std::array<uint32_t, 3> sets{};
    assert(annexBToHvcc(source.data(), source.size(), frame.payload, sets, sync) && sync);
    for (size_t i = 0; i < sets.size(); ++i) frame.packet.sets[i] = sets[i];
    frame.packet.size = uint32_t(frame.payload.size());
    const StreamFormat fmt{62, 46, 60, 40000, true, false};
    Bytes out;
    assert(win::viewerAnnexB(frame.packet, frame.payload, fmt, out) && out == source);
    out = frame.payload;
    assert(win::viewerAnnexB(frame.packet, out, fmt, out) && out == source);
    frame.reject({64, 48, 60, 40000, true, false});
    frame.reject({62, 46, 60, 40000, true, true});
    frame.reject({62, 46, 60, 40000, false, false});
    auto broken = frame;
    std::swap(broken.payload[0], broken.payload[sets[0]]);
    broken.reject(fmt);
    broken = frame;
    broken.packet.sets[1] = 0;
    broken.reject(fmt);
    broken = frame;
    ++broken.packet.size;
    broken.reject(fmt);
    broken = frame;
    broken.packet.seq = 34; // Format changes are checked on later sync frames as well.
    broken.reject({62, 44, 60, 40000, true, false});
    broken.payload[sets[0] + sets[1] + sets[2] + 4] = 2; // TRAIL_R under a sync prefix.
    broken.reject(fmt);
    for (size_t n = 0; n < frame.payload.size(); ++n) {
        broken = frame;
        broken.payload.resize(n);
        broken.packet.size = uint32_t(n);
        broken.reject(fmt);
    }
}

// Build just the SPS prefix under test, including escaped profile constraints
// and optional profiles and levels for two temporal sub-layers.
Bytes sps(uint32_t width, uint32_t height, uint32_t depthY, uint32_t depthC,
          uint32_t chroma = 1, std::array<uint32_t, 4> crop = {}) {
    Bytes rbsp;
    unsigned pos = 0;
    auto write = [&](uint32_t value, unsigned bits) {
        while (bits) {
            if (pos % 8 == 0) rbsp.push_back(0);
            rbsp.back() |= uint8_t(((value >> --bits) & 1) << (7 - pos++ % 8));
        }
    };
    auto ue = [&](uint32_t value) {
        const auto size = unsigned(std::bit_width(value + 1));
        write(0, size - 1);
        write(value + 1, size);
    };
    write(5, 8); // vps=0, max_sub_layers_minus1=2, temporal_id_nesting=1
    for (int i = 0; i < 12; ++i) write(0, 8);
    write(0x9000, 16); // Profile only for layer 0, level only for layer 1.
    for (int i = 0; i < 12; ++i) write(0, 8);
    ue(0);
    ue(chroma);
    ue(width);
    ue(height);
    const bool cropped = crop != std::array<uint32_t, 4>{};
    write(cropped, 1);
    if (cropped) for (const auto offset : crop) ue(offset);
    ue(depthY);
    ue(depthC);
    write(1, 1);
    Bytes nal{0x42, 1};
    for (const auto byte : rbsp) {
        if (byte < 4 && nal.back() == 0 && nal[nal.size() - 2] == 0) nal.push_back(3);
        nal.push_back(byte);
    }
    return nal;
}

Sample irap(const Bytes &spsNal) {
    Sample frame;
    frame.payload = {0x40, 1, 0x0c};
    frame.payload.insert(frame.payload.end(), spsNal.begin(), spsNal.end());
    frame.payload.insert(frame.payload.end(), {0x44, 1, 0xc0});
    frame.packet.sets[0] = 3;
    frame.packet.sets[1] = uint32_t(spsNal.size());
    frame.packet.sets[2] = 3;
    frame.append({0x4e, 1, 0x80}); // prefix SEI
    frame.append({0x2a, 1, 0x80}); // CRA first slice
    frame.append({0x2a, 1, 0x40}); // CRA additional slice
    return frame;
}

void testSps() {
    const StreamFormat hdr{3840, 2160, 120, 100000, true, true};
    Bytes out;
    const auto full = sps(3840, 2160, 2, 2);
    const auto direct = irap(full);
    assert(win::viewerAnnexB(direct.packet, direct.payload, hdr, out));
    const auto cropped = irap(sps(3856, 2176, 2, 2, 1, {0, 8, 0, 8}));
    assert(win::viewerAnnexB(cropped.packet, cropped.payload, hdr, out));
    irap(sps(3856, 2176, 2, 2, 1, {2, 6, 0, 8})).reject(hdr);
    irap(sps(3856, 2176, 2, 2, 1, {0, 8, 3, 5})).reject(hdr);
    irap(sps(3840, 2160, 2, 0)).reject(hdr);
    irap(sps(3840, 2160, 0, 2)).reject(hdr);
    irap(sps(3840, 2160, 2, 2, 2)).reject(hdr);
    irap(sps(3840, 2160, 2, 2, 1, {0, 0x80000000u, 0, 0})).reject(hdr);
    irap(sps(16384, 2160, 2, 2, 1, {0, 6272, 0, 0})).reject(hdr);
    irap({0x42, 1, 1, 0, 0, 3, 4}).reject(hdr);
    irap({0x42, 1, 1, 0, 0, 3}).reject(hdr);
    irap({0x42, 1, 1, 0, 0, 1, 0x42, 1, 1}).reject(hdr);
    auto invalid = full;
    invalid[2] = 15; // Reserved max_sub_layers_minus1.
    irap(invalid).reject(hdr);
    invalid.resize(4);
    irap(invalid).reject(hdr);
    auto mixed = cropped;
    mixed.append({2, 1, 0x40});
    mixed.reject(hdr);
}

void testInter() {
    const StreamFormat fmt{1920, 1080, 60, 40000, true, false};
    Sample p;
    p.append({2, 1, 0x80, 0, 0, 3, 1});
    p.reject(fmt); // Sequence 1 must carry parameter sets.
    p.packet.seq = 2;
    Bytes out;
    assert(win::viewerAnnexB(p.packet, p.payload, fmt, out));
    assert(out == Bytes({0, 0, 0, 1, 2, 1, 0x80, 0, 0, 3, 1}));
    auto broken = p;
    broken.payload[4] = 0x28;
    broken.reject(fmt); // An IRAP requires its parameter sets.
    broken = p;
    broken.append({2, 1, 0x80});
    broken.reject(fmt); // Two pictures cannot share one sequence.
    broken = p;
    broken.append({0x42, 1, 0x80});
    broken.reject(fmt); // In-band SPS.
    broken = p;
    broken.append({0x50, 1, 0x80, 0, 0, 1, 0x42, 1, 0x80});
    broken.reject(fmt); // Embedded start code cannot smuggle a second SPS.
    broken = p;
    broken.payload[5] = 0;
    broken.reject(fmt);
    broken.payload[5] = 9;
    broken.reject(fmt); // Nonzero layer ID.
    broken = p;
    broken.payload[0] = 0xff;
    broken.reject(fmt);
}
} // namespace

int main() {
    testRealAccessUnit();
    testSps();
    testInter();
    std::puts("PASS Windows viewer HEVC access-unit validation");
}
