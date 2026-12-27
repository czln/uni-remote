#pragma once
#include <algorithm>
#include <cstdint>
#include <deque>
#include <vector>

namespace ur {
// Viewer only, protected by Metrics' existing lock. Keep no coordinates,
// keyboard data, event type or absolute clock. An echoed marker is only a
// timing observation, never proof that the target app reacted to the input.
class InputHistory {
    static constexpr uint64_t ttl = 2000000, window = 10000000, fresh = 1500000;
    struct Pending { uint32_t id; uint64_t time; };
    enum class Outcome { matched, superseded, expired };
    struct Completed { uint64_t time; Outcome outcome; uint32_t delay; };
    std::deque<Pending> pending;
    std::deque<Completed> completed;
    uint64_t last = 0;
    uint32_t ordinal = 0;

    void record(uint64_t time, Outcome outcome, uint32_t delay = 0) {
        completed.push_back({time, outcome, delay});
        // At 10 marks/s, even the 2 s pending tail fits alongside 10 s
        // of outcomes. Marks are retired exactly once.
        if (completed.size() > 128) completed.pop_front();
    }
    void expire(uint64_t now) {
        while (!pending.empty() && now >= pending.front().time && now - pending.front().time >= ttl) {
            record(pending.front().time + ttl, Outcome::expired);
            pending.pop_front();
        }
    }
public:
    struct Result {
        unsigned matched = 0, superseded = 0, expired = 0, pending = 0;
        std::vector<double> delays;
    };
    uint32_t begin(uint64_t now) {
        if (!now || ordinal == UINT32_MAX || (last && (now < last || now - last < 100000))) return 0;
        expire(now);
        if (pending.size() >= 32) return 0;
        last = now;
        pending.push_back({++ordinal, now});
        return ordinal;
    }
    void presented(uint64_t id, uint64_t when) {
        if (!id || id > ordinal || pending.empty()) return;
        expire(when);
        if (pending.empty() || id < pending.front().id) return;
        // Out-of-order presentation callbacks must not consume a marker that
        // didn't exist at presentation time.
        auto index = id - pending.front().id;
        if (index >= pending.size() || pending[index].id != id || when < pending[index].time) return;
        while (pending.front().id < id) {
            record(when, Outcome::superseded);
            pending.pop_front();
        }
        record(when, Outcome::matched, uint32_t(when - pending.front().time));
        pending.pop_front();
    }
    Result report(uint64_t now, bool hasPresentation) {
        expire(now);
        const auto cutoff = now > window ? now - window : 0;
        // A display callback can complete after the event that followed it.
        std::erase_if(completed, [cutoff](const auto& e) { return e.time < cutoff; });
        Result result;
        result.pending = unsigned(pending.size());
        uint64_t newest = 0;
        for (const auto& event : completed) {
            switch (event.outcome) {
                case Outcome::matched:
                    ++result.matched;
                    newest = (std::max)(newest, event.time);
                    result.delays.push_back(event.delay / 1000.);
                    break;
                case Outcome::superseded: ++result.superseded; break;
                case Outcome::expired: ++result.expired; break;
            }
        }
        if (!hasPresentation || (newest < now && now - newest > fresh)) result.delays.clear();
        else std::sort(result.delays.begin(), result.delays.end());
        return result;
    }
};
} // namespace ur
