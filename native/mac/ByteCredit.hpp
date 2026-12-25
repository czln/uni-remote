#pragma once
#include <algorithm>
#include <cstdint>
#include <deque>
#include <mutex>

namespace ur {

// Thread-safe TCP byte-credit tracker for desktop Mac native 60/120 H265 sessions.
// Replaces fixed frame-count backpressure with a strict ACK-driven BDP byte budget
// to avoid kernel TCP bufferbloat during Wi-Fi stalls while keeping 60/120 FPS
// delta flow unobstructed.
class ByteCredit final {
    struct Entry {
        uint64_t seq, start, bytes;
    };
    const uint64_t horizonUs, budgetBytes;
    static constexpr size_t maxInflight = 8;
    mutable std::mutex lock;
    std::deque<Entry> inflight;
    uint64_t inflightBytes = 0;
    uint64_t acked = 0;

    void pruneLocked() {
        // TCP is reliable: frames remain in the kernel send queue until
        // acknowledged. Never time-expire unacked frames into bufferbloat.
        while (!inflight.empty() && inflight.front().seq <= acked) {
            inflightBytes -= inflight.front().bytes;
            inflight.pop_front();
        }
    }

public:
    ByteCredit(unsigned fps, unsigned kbps)
        : horizonUs(std::clamp<uint64_t>(20000ULL + 2000000ULL / std::max(fps, 1u), 30000ULL, 60000ULL)),
          // 48 ms of wire bitrate in bytes (kbps * 1000 bits/s * 0.048 s / 8).
          budgetBytes(std::clamp<uint64_t>(uint64_t(kbps) * 48000ULL / 8000ULL,
                                           224ULL * 1024, 608ULL * 1024)) {}

    uint64_t horizon() const noexcept { return horizonUs; }
    uint64_t budget() const noexcept { return budgetBytes; }

    void record(uint64_t seq, uint64_t nowUs, uint64_t bytes) {
        if (!seq || !bytes) return;
        std::lock_guard guard(lock);
        pruneLocked();
        if (seq <= acked) return;
        if (!inflight.empty() && seq <= inflight.back().seq) return;
        while (inflight.size() >= 64) {
            inflightBytes -= inflight.front().bytes;
            inflight.pop_front();
        }
        inflight.push_back({seq, nowUs, bytes});
        inflightBytes += bytes;
    }

    void acknowledged(uint64_t seq, uint64_t /*nowUs*/) {
        std::lock_guard guard(lock);
        if (seq > acked) acked = seq;
        pruneLocked();
    }

    bool admit(uint64_t /*nowUs*/) {
        std::lock_guard guard(lock);
        pruneLocked();
        return inflight.empty() || (inflight.size() < maxInflight && inflightBytes < budgetBytes);
    }
};

} // namespace ur
