#pragma once
#include <cstdint>

namespace ur::flash {
// Capture queue only. Wire sequence and capture ID advance independently:
// a delayed VT callback, a retry or a superseded capture can separate them.
// Only ConfirmClock's sender-local (wire,source) pair can bind a base.
class CanvasBase {
    uint64_t source=0,wire=0,deadline=0;
public:
    void submitted(uint64_t index,uint64_t until) {
        source=index;
        wire=0;
        deadline=until;
    }
    void acknowledge(uint64_t sequence,uint64_t index) {
        if (source && source==index && sequence>wire) wire=sequence;
    }
    bool matches(uint64_t nextSource,uint64_t sequence,uint64_t published,uint64_t decoded,
                 uint64_t now) const {
        return source && nextSource>source && sequence && sequence==wire &&
               published==wire && decoded==wire && now<deadline;
    }
    bool owns(uint64_t index) const { return source && source==index; }
    uint64_t remaining(uint64_t now) const { return now<deadline ? deadline-now : 0; }
};
} // namespace ur::flash
