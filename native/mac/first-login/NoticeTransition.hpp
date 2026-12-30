#pragma once
#include "../preview/Preview.hpp"
#include <atomic>
#include <cstdint>

namespace ur::login {
// The original source has already passed the console, signing, geometry,
// permissions and display checks. Only its one verified notice may disappear.
inline bool noticeDismissed(const preview::Source& source,int stack,
                            const std::optional<preview::Target>& visible) {
    return stack==1 && !visible && source.role==preview::Role::loginWindow && !source.uid &&
        source.output && source.output->id && source.output->bounds==source.window.bounds &&
        source.window.notice && source.window.eligible(source.role,source.strategy);
}

// One transition per channel. Never select a new login window or display.
// The capture queue publishes the last old encoder attempt before admitting
// any new samples. Only the writer can publish the first clean wire sequence.
class NoticeTransition {
    enum class Stage { original, rebuilding, loginOnly };
    std::atomic<Stage> stage{Stage::original};
    uint64_t lastOldAttempt=0;
    std::atomic<uint64_t> firstClean{0};
public:
    enum class Frame { send, discard, invalid };
    static constexpr uint64_t paused=UINT64_MAX;
    bool begin() {
        auto expected=Stage::original;
        return stage.compare_exchange_strong(expected,Stage::rebuilding);
    }
    bool rebuilding() const { return stage.load()==Stage::rebuilding; }
    preview::Source expected(preview::Source original) const {
        if (stage.load()!=Stage::original) original.window.notice.reset();
        return original;
    }
    void installed(uint64_t lastAttempt) {
        lastOldAttempt=lastAttempt;
        stage.store(Stage::loginOnly);
    }
    Frame frame(uint64_t attempt,bool sync,uint64_t sequence) {
        const auto current=stage.load();
        if (current==Stage::original) return Frame::send;
        if (current==Stage::rebuilding || attempt<=lastOldAttempt) return Frame::discard;
        if (!firstClean.load()) {
            if (!sync || !sequence) return Frame::invalid;
            firstClean.store(sequence);
        }
        return Frame::send;
    }
    uint64_t inputFloor() const {
        if (stage.load()==Stage::original) return 0;
        const auto first=firstClean.load();
        return first ? first : paused;
    }
    // 'ack' is the relay's validated video ACK at input receipt, before
    // XPC dispatch. Queued gestures must never migrate to the password field.
    static bool discardInput(uint64_t floor,uint64_t ack) {
        return floor==paused || ack<floor;
    }
    template<typename Clear>
    static bool reconcile(preview::Window& active,uint64_t floor,uint64_t ack,const Clear& clear) {
        if (!floor) return false;
        const bool discard=discardInput(floor,ack);
        if (active.notice) {
            clear();
            if (!discard) active.notice.reset();
        }
        return discard;
    }
};
} // namespace ur::login
