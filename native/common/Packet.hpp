#pragma once
#include <bit>
#include <cstddef>
#include <cstdint>
#include <type_traits>
#include <vector>

namespace ur {

enum Result {
    waiting = 0,
    running = 1,
    stopped = 2,
    ioError = -1,
    noCapture = -2,
    noEncoder = -3,
    noDecoder = -4,
    noRenderer = -5,
    badMessage = -6,
    stalled = -7,
    blankLogin = -9
};

inline constexpr uint32_t maxPayload = 8 * 1024 * 1024;
inline constexpr uint32_t maxParameter = 4096;
inline constexpr uint32_t packetMagic = 0x31565255u;         // "URV1" little endian
inline constexpr uint64_t stillTag = 0x31524C4954535255ULL;  // "URSTILR1" little endian
inline constexpr uint64_t StillTag = stillTag;

struct StreamFormat {
    int width = 0, height = 0, fps = 0, kbps = 0;
    bool hevc = false;
};

struct Frame {
    uint64_t index = 0, display = 0, capture = 0, submit = 0, encoded = 0;
    // Parameter sets precede the length-prefixed access unit, only at a sync frame.
    uint32_t sets[3] = {};
    std::vector<uint8_t> bytes;
#ifdef UR_FLASH_LAB
    bool isPatch = false;
#endif
};

// Authenticated peers negotiate version and format over the control session
// before either may create a video endpoint.
// All integers are little endian. No pointer values or variable-size structs.
enum Kind : uint32_t {
    video = 1,
    ack = 2,
    ping = 3,
    pong = 4
#ifdef UR_FLASH_LAB
    , patch = 5,
    canvasReady = 6
#endif
};

struct Packet {
    uint32_t magic = packetMagic; // URV1
    Kind kind{};
    uint64_t seq = 0, display = 0, capture = 0, submit = 0, encoded = 0;
    uint32_t sets[3] = {};
    uint32_t size = 0;
    uint64_t input = 0; // Session-local ordinal only. No input data or wall clock.

    bool validFrame(uint64_t expected, bool hevc) const noexcept {
        const uint64_t prefix = uint64_t(sets[0]) + sets[1] + sets[2];
        return magic == packetMagic && kind == video && seq == expected && capture && submit >= capture &&
            encoded >= submit && encoded - submit < 30000000 && submit - capture < 30000000 &&
            (!display || display <= capture) && size >= prefix + 5 && size <= prefix + maxPayload &&
            sets[0] <= maxParameter && sets[1] <= maxParameter && sets[2] <= maxParameter &&
            ((sets[0] && sets[1] && (hevc ? !!sets[2] : !sets[2])) || (!prefix && expected != 1));
    }
};

static_assert(sizeof(Packet) == 72 && std::endian::native == std::endian::little);
static_assert(std::is_standard_layout_v<Packet>);
static_assert(std::is_trivially_copyable_v<Packet>);
static_assert(std::has_unique_object_representations_v<Packet>);
static_assert(offsetof(Packet, magic) == 0);
static_assert(offsetof(Packet, kind) == 4);
static_assert(offsetof(Packet, seq) == 8);
static_assert(offsetof(Packet, display) == 16);
static_assert(offsetof(Packet, capture) == 24);
static_assert(offsetof(Packet, submit) == 32);
static_assert(offsetof(Packet, encoded) == 40);
static_assert(offsetof(Packet, sets) == 48);
static_assert(offsetof(Packet, size) == 60);
static_assert(offsetof(Packet, input) == 64);

struct Timing {
    uint64_t capture = 0, received = 0, decoded = 0, submitted = 0, input = 0;
    uint32_t drawableWidth = 0, drawableHeight = 0;
#ifdef UR_FLASH_LAB
    uint32_t marker = 0;
    double sharpness = -1;
#endif
};

// A session's purpose is fixed before its worker queues start. Login has
// no diagnostic collection, even if a caller mistakenly asks for a report.
enum class Diagnostics { disabled, desktop };

} // namespace ur
