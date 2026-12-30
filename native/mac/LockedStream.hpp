#pragma once
#include <atomic>
#include <cstdint>
#include <mutex>

namespace ur {
// Only the Mac desktop app can opt into this lifetime. The host announces
// the first desktop sequence on its pinned control link while the video
// writer is paused. Never infer approval from missing frames or an ACK.
class LockedStream {
    enum class Phase { locked, held, desktop };
    mutable std::mutex writer;
    std::atomic<Phase> phase{Phase::locked};
    std::atomic<uint64_t> first{0};
    uint64_t assigned=0, lastLockedAttempt=0;
    std::atomic<bool> usable{false};
public:
    enum class Decision { send, discard, invalid };
    std::atomic<unsigned> queued{0};
    std::atomic<bool> audio{false};
    bool held() const { return phase.load()==Phase::held; }
    bool desktop() const { return phase.load()==Phase::desktop; }
    uint64_t boundary() const { return first.load(); }
    bool desktopFrame(uint64_t seq) const {
        const auto n=boundary();
        return desktop() && n && seq>=n;
    }
    uint64_t hold() {
        std::lock_guard lock(writer);
        if (desktop() || !assigned) return 0;
        first=assigned+1;
        phase=Phase::held;
        return first.load();
    }
    bool resumeHost(uint64_t lastAttempt) {
        std::lock_guard lock(writer);
        if (!held() || !first.load()) return false;
        lastLockedAttempt=lastAttempt;
        phase=Phase::desktop;
        return true;
    }
    Decision reserve(uint64_t attempt,bool keyframe,uint64_t& seq) {
        std::lock_guard lock(writer);
        if (held() || attempt<=lastLockedAttempt) return Decision::discard;
        if (desktop() && assigned+1==first.load() && !keyframe) return Decision::invalid;
        seq=++assigned;
        return Decision::send;
    }
    bool resumeViewer(uint64_t next,uint64_t decoded) {
        std::lock_guard lock(writer);
        if (phase.load()!=Phase::locked || !decoded || next<=decoded) return false;
        first=next;
        phase=Phase::desktop;
        return true;
    }
    void ready(uint64_t seq) { if (desktopFrame(seq)) usable=true; }
    bool ready() const { return usable.load(); }
};
}
