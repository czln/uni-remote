#pragma once
#include "Packet.hpp"
#include <cstdint>
#include <mutex>

#ifdef UR_SYSTEM_LOGIN_ONLY
#error "Static desktop recovery must never be built into the login agent"
#endif

namespace ur {
// Only an opted-in desktop viewer uses these fields on the existing heartbeat.
// The older desktop host just echoes ping.seq. Neither the 72-byte envelope,
// the timestamp field nor the decoder-admission ACK changes. No image is held
// by these state machines. A new session starts with no history or capability.
inline constexpr uint64_t stillQuietUS = 250000, stillLeaseUS = 1250000, stillCooldownUS = 500000;

class StillFeedback {
    std::mutex mutex;
    uint64_t newest = 0, completed = 0;
    enum class State { waiting, decoded, missed, sent } state = State::waiting;
public:
    // Called only after we have a complete valid access unit. Decoder
    // completions can be reordered or synchronous with submission.
    void received(uint64_t seq) {
        std::lock_guard lock(mutex);
        if (seq <= newest) return;
        newest = seq;
        state = State::waiting;
    }
    void finished(uint64_t seq, bool success, uint64_t now) {
        std::lock_guard lock(mutex);
        if (!seq || seq != newest || state != State::waiting) return;
        completed = now;
        state = success ? State::decoded : State::missed;
    }
    Packet heartbeat(uint64_t now) {
        std::lock_guard lock(mutex);
        Packet p{.kind = ping, .display = stillTag};
        if (state == State::decoded) p.submit = newest;
        else if (state == State::missed && now >= completed && now - completed >= stillQuietUS)
            p.encoded = newest;
        else return p;
        state = State::sent;
        return p;
    }
};

// Accessed only on the capture queue. A wire sequence is *not* a source
// index. The association comes from the sender's local ACK bookkeeping.
class StillSource {
    bool enabled = false;
    uint64_t confirmed = 0, source = 0, lastRetry = 0;
public:
    enum class Action { ignore, release, defer, retry };
    bool active() const { return enabled; }
    void ack(uint64_t seq, uint64_t index) {
        if (seq <= confirmed) return;
        confirmed = seq;
        source = index;
    }
    static uint64_t remaining(uint64_t captured, uint64_t now) {
        if (!captured || now < captured || now - captured >= stillLeaseUS) return 0;
        return stillLeaseUS - (now - captured);
    }
    uint64_t cooldown(uint64_t now) const {
        if (!lastRetry || now < lastRetry || now - lastRetry >= stillCooldownUS) return 0;
        return stillCooldownUS - (now - lastRetry);
    }
    Action heartbeat(const Packet& p, uint64_t sent, uint64_t acked, uint64_t index,
                     uint64_t captured, uint64_t now) {
        if (p.kind != ping || p.magic != Packet{}.magic || !p.seq || p.display != stillTag ||
            p.capture || p.input || p.size || p.sets[0] || p.sets[1] || p.sets[2] ||
            (p.submit && p.encoded)) return Action::ignore;
        // Require an empty capability pulse before the first ACK. Legacy
        // viewers never opt in and keep the original buffer release rule.
        if (!confirmed && !p.submit && !p.encoded) enabled = true;
        if (!enabled || !confirmed || !index || source != index || sent != confirmed ||
            acked != confirmed || (p.submit != confirmed && p.encoded != confirmed))
            return Action::ignore;
        if (p.submit || !remaining(captured, now)) return Action::release;
        if (now - captured < stillQuietUS || now < lastRetry) return Action::ignore;
        // A second distinct static image can be lost before the minimum
        // retry interval elapses. The viewer reports each loss just once.
        if (const auto wait = cooldown(now))
            return wait < remaining(captured, now) ? Action::defer : Action::release;
        lastRetry = now;
        source = 0;
        return Action::retry;
    }
};
} // namespace ur
