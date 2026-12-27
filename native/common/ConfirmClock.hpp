#pragma once
#include <array>
#include <cstdint>
#include <mutex>
#include <optional>

namespace ur {
// Sampling survives an intervening ping and a cumulative ACK. A slot is a
// sender-local timestamp and byte count, never a pixel, key or network ID.
class ConfirmClock {
public:
    struct Entry { uint64_t seq, encoded; uint32_t bytes; uint64_t source; };
    void remember(uint64_t seq, uint64_t encoded, uint32_t bytes, uint64_t source = 0) {
        std::lock_guard lock(mutex);
        window[seq % window.size()] = {seq, encoded, bytes, source};
    }
    std::optional<Entry> take(uint64_t seq, uint64_t now) {
        std::lock_guard lock(mutex);
        auto &entry = window[seq % window.size()];
        if (!seq || seq != entry.seq) return {};
        Entry result = entry;
        entry = {};
        if (!result.encoded || !result.bytes || result.encoded >= now || now - result.encoded > 8000000) return {};
        return result;
    }
private:
    std::array<Entry, 64> window{};
    std::mutex mutex;
};
} // namespace ur
