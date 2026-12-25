#pragma once
#include "Stats.hpp"
#include "Tiles.hpp"
#include "Freshness.hpp"
#include "CanvasBase.hpp"
#include "../Encoder.hpp"
#include <algorithm>
#include <atomic>
#include <memory>

#if !defined(UR_FLASH_LAB) || defined(UR_SYSTEM_LOGIN_ONLY)
#error "Desktop measurements must never be linked into the privileged agent"
#endif

namespace ur::flash {
// Allocated only for an authenticated, explicitly selected desktop trial.
struct Trial {
    const unsigned mode;
    Stats stats;
    explicit Trial(unsigned value):mode(value) {}
    bool latest() const {return (mode&1)!=0;}
    bool patches() const {return (mode&2)!=0;}
    // Fence application-level patches behind the last *decoded* frame.
    // Codec admission ACK alone is insufficient when VT drops an output.
    std::atomic<uint64_t> decoded{0};
    std::atomic<uint64_t> published{0};
};

// Only the capture queue can mutate source references and cost estimates.
// One retained complete NV12 source is compared with the current candidate.
// A failed, stale or unacknowledged candidate continues via ordinary HEVC.
class PatchSource {
    std::shared_ptr<__CVBuffer> previous;
    CanvasBase base;
    uint64_t examined=0,examinedAt=0;
    double bandwidth=0,codecTime=0,codecBytes=0;
    static double smooth(double old,double next) { return old>0?0.8*old+0.2*next:next; }
public:
    void submitted(CVPixelBufferRef source,uint64_t sourceId,uint64_t deadline) {
        previous.reset(CVPixelBufferRetain(source),CVPixelBufferRelease);
        base.submitted(sourceId,deadline);
    }
    void acknowledge(uint64_t seq,uint64_t sourceId) {base.acknowledge(seq,sourceId);}
    void clear() {previous.reset();base={};}
    uint64_t reap(uint64_t now) {
        const auto wait=base.remaining(now);
        if (!wait) clear();
        return wait;
    }
    void expire(uint64_t current) {
        if (base.owns(current)) clear();
    }
    void estimateCodec(uint64_t us,uint32_t bytes) {
        if (!us || !bytes || us>100000) return;
        codecTime=smooth(codecTime,double(us));
        codecBytes=smooth(codecBytes,double(bytes));
    }
    void estimateDelivery(uint64_t us,uint32_t bytes) {
        if (!us || bytes<8192 || us>500000) return;
        const double useful=std::clamp(double(bytes)/us,0.125,125.0);
        // Packet/ACK elapsed time includes propagation. Use a decaying peak
        // goodput, not the NIC's nominal link speed, for the break-even test.
        bandwidth=std::max(useful,bandwidth*0.9);
    }
    bool prepare(Trial& trial,Frame& frame,CVPixelBufferRef candidate,
                 uint64_t sequence,unsigned fps) {
        if (!previous || !base.matches(frame.index,sequence,trial.published.load(),trial.decoded.load(),nowUS()) ||
            (frame.index==examined && frame.capture==examinedAt)) return false;
        examined=frame.index;examinedAt=frame.capture;
        if (bandwidth<=0 || codecTime<=0 || codecBytes<=0) return false;
        const double cost=codecTime+codecBytes/bandwidth;
        const auto maxUs=uint64_t(std::min(cost,500000.0/fps));
        if (maxUs<200) return false;
        const uint32_t bytes=uint32_t(std::clamp(cost*bandwidth,1024.0,131072.0));
        frame.submit=nowUS();
        TileStats result;
        const auto outcome=encodeTiles(previous.get(),candidate,frame.bytes,
            {128,bytes,true,frame.submit+maxUs},&result);
        frame.encoded=nowUS();
        trial.stats.count("tileAttempts");
        trial.stats.sample("tileCompareMs",(frame.encoded-frame.submit)/1000.0);
        if (outcome!=TileResult::encoded) {
            trial.stats.count(outcome==TileResult::identical?"tileIdentical":"tileFallback");
            return false;
        }
        trial.stats.sample("tileCount",double(result.count));
        trial.stats.sample("deliveryMBps",bandwidth);
        if (double(frame.encoded-frame.submit)+frame.bytes.size()/bandwidth>=cost) {
            trial.stats.count("tileCostFallback");
            return false;
        }
        trial.stats.count("tileRawBytes",result.rawBytes);
        if (result.compressed) trial.stats.count("tileZlib");
        return true;
    }
};
} // namespace ur::flash
