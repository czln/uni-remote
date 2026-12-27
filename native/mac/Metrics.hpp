#pragma once
#import <Foundation/Foundation.h>
#include "../common/MetricsCore.hpp"
#include "../common/Packet.hpp"
#include "Encoder.hpp"
#include "InputHistory.hpp"
#include "SourceSkip.hpp"
#include <atomic>
#include <cstdint>
#include <deque>
#include <mutex>
#include <optional>
#include <utility>
#include <vector>

namespace ur {
class Metrics {
    const Diagnostics mode;
    using Samples = std::vector<double>;
    struct Counts : HostCounts {
        unsigned received=0, decoded=0, presented=0;
        bool newPresentation=false;
        uint64_t previousPresentation=0;
        std::optional<int64_t> maxRttUS;
        Samples ackWait, decode, processing, assembly, present, gpu, age, transit;
    } count;
    struct Clock { uint64_t time; int64_t offset, roundtrip; };
    std::deque<Clock> clocks;
    // A reporting desktop viewer opts into the shorter heartbeat interval.
    std::atomic<bool> viewerSampling{false};
    std::vector<std::pair<uint64_t,double>> roundtrips;
    void recordRoundtrip(uint64_t time,int64_t microseconds);
    std::deque<std::pair<uint64_t,double>> ages;
    InputHistory inputHistory;
    std::deque<uint64_t> presentationTimes;
    InputMarkerRing marks;
    std::mutex mutex;
    const StreamFormat format;
    int targetKbps;
    uint32_t lastWidth=0, lastHeight=0;
    uint64_t lastReport, lastPresent=0, total=0;
    CpuUsageTracker cpu;
    std::optional<int64_t> offset(uint64_t now);
public:
    explicit Metrics(StreamFormat format,Diagnostics diagnostics=Diagnostics::desktop)
        : mode(diagnostics),format(format),targetKbps(format.kbps),lastReport(enabled()?nowUS():0) {}
    bool enabled() const noexcept { return mode==Diagnostics::desktop; }
    void capture(uint64_t display,uint64_t arrival,bool skipped,bool coalesced=false,
                 SkipCause cause=SkipCause::other);
    void encode(const Frame& frame);
    void sent(const Packet& packet, uint64_t t);
    void acknowledged(uint64_t encodedUS,uint64_t ackUS);
    void targetRate(int kbps);
    void receive(const Packet& packet,uint64_t first,uint64_t last);
    void ackSent(uint64_t arrivalUS,uint64_t writtenUS);
    void decode(Timing t,uint64_t first);
    void present(Timing t,uint64_t when);
    void skip(SkipCause cause=SkipCause::other);
    uint32_t beginInput();
    void posted(uint32_t marker);
    uint64_t afterInput(uint64_t sourceTime);
    void sync(uint64_t a,uint64_t b,uint64_t c,uint64_t d);
    unsigned heartbeatMs() const {
        return enabled() && viewerSampling.load(std::memory_order_relaxed) ? 211 : 500;
    }
    NSDictionary *report(bool host);
};
}
