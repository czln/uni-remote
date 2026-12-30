#pragma once

#include "Packet.hpp"

#include <algorithm>
#include <array>
#include <chrono>
#include <condition_variable>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <mutex>
#include <vector>

namespace ur::win {

// One authenticated login video stream. The UI owns the existing TLS socket
// and retries a busy transfer without changing its offset. A single native
// reader consumes the byte stream, and workers enqueue only ACKs and pings.
// No socket handles, callbacks, or pointers into JS memory survive a call.
class LoginRelayWin final {
public:
    LoginRelayWin() : bytes_(inputLimit) {}
    LoginRelayWin(const LoginRelayWin &) = delete;
    LoginRelayWin &operator=(const LoginRelayWin &) = delete;
    ~LoginRelayWin() { stop(); }

    int receive(const uint8_t *data, int length) {
        if (!data || length <= 0 || length > maxTransfer) return -1;
        std::unique_lock lock(mutex_, std::try_to_lock);
        if (!lock) return 0;
        if (stopped_) return -1;
        const auto n = static_cast<size_t>(length);
        if (n > inputLimit - buffered_) return 0;
        const size_t tail = (head_ + buffered_) % inputLimit;
        const auto first = (std::min)(n, inputLimit - tail);
        std::memcpy(bytes_.data() + tail, data, first);
        if (first < n) std::memcpy(bytes_.data(), data + first, n - first);
        buffered_ += n;
        lock.unlock();
        readable_.notify_one();
        return length;
    }

    // A full access unit can be larger than the queue. Drain as bytes
    // arrive so the UI can resume feeding the remainder of the same frame.
    bool read(void *out, size_t length) {
        if ((!out && length) || length > maxPayload + 3 * maxParameter + sizeof(Packet)) return false;
        auto *dest = static_cast<uint8_t *>(out);
        std::unique_lock lock(mutex_);
        if (stopped_) return false;
        while (length) {
            if (!readable_.wait_for(lock, std::chrono::seconds(8),
                                    [&] { return stopped_ || buffered_; })) {
                clearLocked();
                return false;
            }
            if (stopped_) return false;
            const size_t n = (std::min)({length, buffered_, inputLimit - head_});
            std::memcpy(dest, bytes_.data() + head_, n);
            std::memset(bytes_.data() + head_, 0, n);
            dest += n;
            length -= n;
            buffered_ -= n;
            head_ = (head_ + n) % inputLimit;
        }
        return true;
    }

    bool send(const Packet &packet) {
        if ((packet.kind != ack && packet.kind != ping) || !packet.seq) return false;
        // Packet's wire representation has no padding. Enforce a zero
        // payload, no timing markers and no desktop recovery extensions.
        const Packet allowed{.kind = packet.kind, .seq = packet.seq};
        if (std::memcmp(&packet, &allowed, sizeof(Packet)) != 0) return false;
        std::lock_guard lock(mutex_);
        // Never stall the decoder behind a blocked TLS writer. On overflow
        // the channel closes instead of dropping or reordering feedback.
        if (stopped_ || count_ == replies_.size()) return false;
        replies_[(front_ + count_) % replies_.size()] = allowed;
        ++count_;
        return true;
    }

    int feedback(uint8_t *out, int capacity) {
        if (!out || capacity < static_cast<int>(sizeof(Packet)) || capacity > maxTransfer) return -1;
        std::unique_lock lock(mutex_, std::try_to_lock);
        if (!lock) return 0;
        if (stopped_) return -1;
        const size_t packets = (std::min)(count_, static_cast<size_t>(capacity) / sizeof(Packet));
        for (size_t i = 0; i < packets; ++i) {
            std::memcpy(out + i * sizeof(Packet), &replies_[front_], sizeof(Packet));
            replies_[front_] = {};
            front_ = (front_ + 1) % replies_.size();
        }
        count_ -= packets;
        return static_cast<int>(packets * sizeof(Packet));
    }

    void stop() noexcept {
        std::lock_guard lock(mutex_);
        if (!stopped_) clearLocked();
    }

private:
    void clearLocked() noexcept {
        stopped_ = true;
        std::fill(bytes_.begin(), bytes_.end(), uint8_t{0});
        replies_.fill({});
        buffered_ = count_ = 0;
        readable_.notify_all();
    }

    static constexpr int maxTransfer = 64 * 1024;
    static constexpr size_t inputLimit = 512 * 1024;
    std::mutex mutex_;
    std::condition_variable readable_;
    bool stopped_ = false;
    std::vector<uint8_t> bytes_;
    size_t head_ = 0, buffered_ = 0;
    std::array<Packet, 128> replies_{};
    size_t front_ = 0, count_ = 0;
};

} // namespace ur::win
