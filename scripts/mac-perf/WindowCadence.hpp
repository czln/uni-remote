#pragma once
// Only the single-session, offline, own-window experiment may export these
// counts. The ordinary window fixture, app and reference encoder do not.
#if !defined(UR_WINDOW_DIAGNOSTIC) || !defined(UR_WINDOW_FIXTURE) || defined(UR_FIXTURE) || \
    defined(UR_SYSTEM_LOGIN_ONLY) || defined(UR_SUNSHINE_WINDOW)
#error "Window cadence diagnostics require the isolated window fixture"
#endif
#include <cstdint>
#include <mutex>
#include <type_traits>

namespace ur::window_test {
enum class Status { complete, idle, other };

// One fixed-size batch per second. No per-frame allocations or sorting on the
// stream queue. If the sampler stalls, fail rather than publish a partial p95.
struct Intervals {
    static constexpr uint32_t capacity=512;
    uint32_t values[capacity]{};
    uint32_t count=0;
    bool overflow=false;
    void append(uint64_t before,uint64_t now) {
        if (!before) return;
        if (now<before || now-before>UINT32_MAX || count==capacity) {
            overflow=true;
            return;
        }
        values[count++]=uint32_t(now-before);
    }
};
struct Snapshot {
    uint64_t elapsedUS=0;
    uint32_t complete=0,idle=0,other=0,missingStatus=0,withoutImage=0;
    uint32_t validDisplay=0,invalidDisplay=0,futureDisplay=0;
    Intervals callbacks,completeCallbacks,displays;
    uint32_t total() const { return complete+idle+other; }
    bool valid() const {
        return !callbacks.overflow && !completeCallbacks.overflow && !displays.overflow &&
            validDisplay+invalidDisplay==complete && futureDisplay<=validDisplay &&
            withoutImage<=complete && missingStatus<=other &&
            callbacks.count<=total() && completeCallbacks.count<=complete && displays.count<=validDisplay;
    }
};
static_assert(std::is_trivially_copyable_v<Snapshot>);

class Cadence {
    std::mutex mutex;
    Snapshot batch{};
    uint64_t previousSample=0,lastCallback=0,lastComplete=0,lastDisplay=0;
    bool contiguous=false;
public:
    // All times are monotonic microseconds. Keep absolute ticks private.
    // Display time is for complete frames only. SCK can give the next refresh
    // timestamp, so a slightly future timestamp is useful for cadence too.
    void record(Status status,uint64_t arrival,uint64_t display=0,bool hasImage=false,bool hasStatus=true) {
        std::lock_guard lock(mutex);
        batch.callbacks.append(lastCallback,arrival);
        lastCallback=arrival;
        if (status==Status::idle) { ++batch.idle;return; }
        if (status!=Status::complete) { ++batch.other;batch.missingStatus+=!hasStatus;return; }
        ++batch.complete;
        batch.withoutImage+=!hasImage;
        batch.completeCallbacks.append(lastComplete,arrival);
        lastComplete=arrival;
        const auto skew=arrival<display ? display-arrival : arrival-display;
        if (!display || display<=lastDisplay || skew>1000000) {
            ++batch.invalidDisplay;
            // Do not infer missed refreshes across absent or unusable data.
            contiguous=false;
            return;
        }
        ++batch.validDisplay;
        batch.futureDisplay+=display>arrival;
        if (contiguous) batch.displays.append(lastDisplay,display);
        contiguous=true;
        lastDisplay=display;
    }
    // A gap belongs to the sample containing its second endpoint. Retaining
    // the previous endpoint across reports avoids losing one interval/second.
    template<class Clock>
    void take(Snapshot& out,Clock now) {
        std::lock_guard lock(mutex);
        const auto current=now();
        out=batch;
        out.elapsedUS=previousSample && current>previousSample ? current-previousSample : 0;
        previousSample=current;
        batch={};
    }
};
}
