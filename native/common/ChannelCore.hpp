#pragma once
#include "DirectTls.hpp"
#include "Packet.hpp"

#include <atomic>
#include <cstddef>
#include <cstdint>
#ifdef UR_DIRECT_TLS
#include <concepts>
#include <cstring>
#include <mutex>
#include <type_traits>
#include <utility>
#include <vector>
#endif

namespace ur {

// Lock-free atomic lifecycle state shared by macOS Channel and Windows ChannelWin.
// Transitions monotonically: waiting -> running -> terminal reason (or waiting -> terminal reason).
class ChannelState final {
public:
    ChannelState() noexcept = default;
    ChannelState(const ChannelState &) = delete;
    ChannelState &operator=(const ChannelState &) = delete;

    int status() const noexcept {
        return state_.load(std::memory_order_acquire);
    }

    bool alive() const noexcept {
        const int v = state_.load(std::memory_order_acquire);
        return v == running || v == waiting;
    }

    bool ready() noexcept {
        int old = waiting;
        return state_.compare_exchange_strong(
            old, running, std::memory_order_acq_rel, std::memory_order_acquire);
    }

    // Atomically transitions from waiting/running to reason.
    // Returns true ONLY on the winning transition so callers run teardown once.
    bool transitionStop(int reason) noexcept {
        int old = state_.load(std::memory_order_acquire);
        while (old == waiting || old == running) {
            if (state_.compare_exchange_weak(
                    old, reason, std::memory_order_acq_rel, std::memory_order_acquire)) {
                return true;
            }
        }
        return false;
    }

private:
    std::atomic<int> state_{waiting};
};

// Shared wire header validation: magic must match "URV1"; video packets carry
// frame payloads validated by Packet::validFrame(), audio packets must satisfy
// Packet::validAudio(), and control/ack packets must carry zero payload length
// and zero parameter-set lengths.
inline constexpr bool validPacketHeader(const Packet &p) noexcept {
    return p.magic == packetMagic &&
           (p.kind == video || p.validAudio() ||
            (p.kind != audio && !p.size && !p.sets[0] && !p.sets[1] && !p.sets[2]));
}

inline constexpr bool needsControlTimestamp(Kind kind) noexcept {
    return kind == ping || kind == pong;
}

// Stamps sender-local microsecond clock into ping/pong control packets.
inline constexpr void stampControlPacket(Packet &p, uint64_t nowUs) noexcept {
    if (p.kind == ping) p.seq = nowUs;
    else if (p.kind == pong) p.capture = nowUs;
}

#ifdef UR_DIRECT_TLS

inline bool stopDirect(DirectTls &tls, ChannelState &state, int reason) {
    if (state.transitionStop(reason)) {
        tls.stop(reason);
        return true;
    }
    return false;
}

inline bool readDirectExact(DirectTls &tls, ChannelState &state, void *data, size_t length) {
    if (!state.alive()) return false;
    if (length == 0) return true;
    int reason = ioError;
    if (!tls.read(data, length, &reason)) {
        stopDirect(tls, state, reason);
        return false;
    }
    return state.alive();
}

inline bool readDirectHeader(DirectTls &tls, ChannelState &state, Packet &p) {
    if (!readDirectExact(tls, state, &p, sizeof(p))) return false;
    if (!validPacketHeader(p)) {
        stopDirect(tls, state, badMessage);
        return false;
    }
    return true;
}

namespace detail {

inline bool sendDirectLocked(DirectTls &tls,
                             ChannelState &state,
                             const Packet &p,
                             const uint8_t *bytes) {
    const size_t payloadLen = bytes ? static_cast<size_t>(p.size) : 0;
    if (!tls.send(&p, sizeof(p), bytes, payloadLen)) {
        stopDirect(tls, state, ioError);
        return false;
    }
    return state.alive();
}

} // namespace detail

inline bool sendDirectPacket(DirectTls &tls,
                             ChannelState &state,
                             std::mutex &writeLock,
                             Packet p,
                             const uint8_t *bytes,
                             uint64_t nowUs) {
    std::lock_guard<std::mutex> lock(writeLock);
    if (!state.alive()) return false;
    stampControlPacket(p, nowUs);
    return detail::sendDirectLocked(tls, state, p, bytes);
}

// Lazy-clock overload: samples the monotonic clock under writeLock and only for
// ping/pong packets, avoiding mutex-wait jitter in RTT and clock calls on video/ack.
template <typename NowFn>
    requires(std::invocable<NowFn> &&
             std::convertible_to<std::invoke_result_t<NowFn>, uint64_t>)
inline bool sendDirectPacket(DirectTls &tls,
                             ChannelState &state,
                             std::mutex &writeLock,
                             Packet p,
                             const uint8_t *bytes,
                             NowFn &&nowFn) {
    std::lock_guard<std::mutex> lock(writeLock);
    if (!state.alive()) return false;
    if (needsControlTimestamp(p.kind)) {
        stampControlPacket(p, static_cast<uint64_t>(std::forward<NowFn>(nowFn)()));
    }
    return detail::sendDirectLocked(tls, state, p, bytes);
}

// Non-blocking audio send helpers shared by macOS Channel and Windows ChannelWin.
// Callers MUST serialize with a dedicated audioWriteLock (distinct from video
// writeLock and controlWriteLock) so audio never contends with video or control
// writes. Congestion drops (AudioSendResult::dropped) and closed checks NEVER
// call stopDirect() so audio backpressure can never stall or kill video.
inline AudioSendResult sendDirectAudio(DirectTls &tls,
                                       ChannelState &state,
                                       std::mutex &audioWriteLock,
                                       const Packet &p,
                                       const void *bytes) {
    if (!p.validAudio() || !bytes) return AudioSendResult::dropped;
    std::lock_guard<std::mutex> lock(audioWriteLock);
    if (!state.alive()) return AudioSendResult::closed;
    return tls.trySendAudio(&p, sizeof(p), bytes, static_cast<size_t>(p.size));
}

inline AudioSendResult sendDirectAudioOwned(DirectTls &tls,
                                            ChannelState &state,
                                            std::mutex &audioWriteLock,
                                            std::vector<uint8_t> &&framed) {
    if (framed.size() < sizeof(Packet)) return AudioSendResult::dropped;
    Packet p{};
    std::memcpy(&p, framed.data(), sizeof(p));
    if (!p.validAudio() || framed.size() != sizeof(Packet) + static_cast<size_t>(p.size)) {
        return AudioSendResult::dropped;
    }
    std::lock_guard<std::mutex> lock(audioWriteLock);
    if (!state.alive()) return AudioSendResult::closed;
    return tls.trySendAudioOwned(std::move(framed));
}

#endif // UR_DIRECT_TLS

} // namespace ur
