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
#include <functional>
#include <mutex>
#include <optional>
#include <utility>
#include <vector>

namespace ur {
struct ViewerDiagSnapshot {
    uint64_t dropDecode=0;
    uint64_t dropOutOfOrder=0;
    uint64_t dropOverwrite=0;
    uint64_t dropDiscard=0;
    uint64_t dropDedup=0;
    uint64_t gateHeld=0;
    uint64_t gateGuardTimeouts=0;
    uint64_t hudDeferred=0;
    uint64_t nilDrawable=0;
    uint64_t gpuCount=0;
    uint64_t gpuSumUs=0;
    uint64_t gpuMaxUs=0;
    uint64_t nextDrawableCount=0;
    uint64_t nextDrawableSumUs=0;
    uint64_t nextDrawableMaxUs=0;
    uint64_t cbLagCount=0;
    uint64_t cbLagSumUs=0;
    uint64_t cbLagMaxUs=0;
};

class Metrics {
    const Diagnostics mode;
#if defined(UR_WINDOW_PREVIEW) && !defined(UR_SYSTEM_LOGIN_ONLY)
    std::atomic<bool> unlocked{false};
#endif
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
    std::atomic<bool> hostAudioEnabled_{false};
    std::atomic<bool> hostAudioActive_{false};
    std::atomic<uint64_t> hostAudioSent_{0};
    std::atomic<uint64_t> hostAudioDropped_{0};
    uint64_t prevHostAudioSent_=0;
    uint64_t prevHostAudioDropped_=0;
    struct ViewerDiagAtomic {
        std::atomic<uint64_t> dropDecode{0};
        std::atomic<uint64_t> dropOutOfOrder{0};
        std::atomic<uint64_t> dropOverwrite{0};
        std::atomic<uint64_t> dropDiscard{0};
        std::atomic<uint64_t> dropDedup{0};
        std::atomic<uint64_t> gateHeld{0};
        std::atomic<uint64_t> gateGuardTimeouts{0};
        std::atomic<uint64_t> hudDeferred{0};
        std::atomic<uint64_t> nilDrawable{0};
        std::atomic<uint64_t> gpuCount{0};
        std::atomic<uint64_t> gpuSumUs{0};
        std::atomic<uint64_t> gpuMaxUs{0};
        std::atomic<uint64_t> nextDrawableCount{0};
        std::atomic<uint64_t> nextDrawableSumUs{0};
        std::atomic<uint64_t> nextDrawableMaxUs{0};
        std::atomic<uint64_t> cbLagCount{0};
        std::atomic<uint64_t> cbLagSumUs{0};
        std::atomic<uint64_t> cbLagMaxUs{0};
    } viewerDiag_;
    ViewerDiagSnapshot prevViewerDiag_{};
    std::function<ViewerAudioMetrics(double)> viewerAudioSampler_;
    std::optional<int64_t> offset(uint64_t now);
    static void atomicMax(std::atomic<uint64_t>& dst,uint64_t val) noexcept {
        uint64_t cur=dst.load(std::memory_order_relaxed);
        while (val>cur && !dst.compare_exchange_weak(cur,val,std::memory_order_relaxed)) {}
    }
public:
    explicit Metrics(StreamFormat format,Diagnostics diagnostics=Diagnostics::desktop)
        : mode(diagnostics),format(format),targetKbps(format.kbps),lastReport(enabled()?nowUS():0) {}
    bool enabled() const noexcept {
#if defined(UR_WINDOW_PREVIEW) && !defined(UR_SYSTEM_LOGIN_ONLY)
        return mode==Diagnostics::desktop || unlocked.load();
#else
        return mode==Diagnostics::desktop;
#endif
    }
#if defined(UR_WINDOW_PREVIEW) && !defined(UR_SYSTEM_LOGIN_ONLY)
    void beginDesktop() {
        std::lock_guard lock(mutex);
        if (enabled()) return;
        lastReport=nowUS();
        unlocked=true;
    }
#endif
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
    void recordViewerDropDecode() noexcept {
        if (!enabled()) return;
        viewerDiag_.dropDecode.fetch_add(1,std::memory_order_relaxed);
    }
    void recordViewerDropOutOfOrder() noexcept {
        if (!enabled()) return;
        viewerDiag_.dropOutOfOrder.fetch_add(1,std::memory_order_relaxed);
    }
    void recordViewerDropOverwrite() noexcept {
        if (!enabled()) return;
        viewerDiag_.dropOverwrite.fetch_add(1,std::memory_order_relaxed);
    }
    void recordViewerDropDiscard() noexcept {
        if (!enabled()) return;
        viewerDiag_.dropDiscard.fetch_add(1,std::memory_order_relaxed);
    }
    void recordViewerGateHeld() noexcept {
        if (!enabled()) return;
        viewerDiag_.gateHeld.fetch_add(1,std::memory_order_relaxed);
    }
    void recordViewerGateGuardTimeout() noexcept {
        if (!enabled()) return;
        viewerDiag_.gateGuardTimeouts.fetch_add(1,std::memory_order_relaxed);
    }
    void recordViewerHudDeferred() noexcept {
        if (!enabled()) return;
        viewerDiag_.hudDeferred.fetch_add(1,std::memory_order_relaxed);
    }
    void recordViewerNilDrawable() noexcept {
        if (!enabled()) return;
        viewerDiag_.nilDrawable.fetch_add(1,std::memory_order_relaxed);
    }
    void recordViewerGpuUS(uint64_t us) noexcept {
        if (!enabled() || us>maxDurationUS) return;
        viewerDiag_.gpuCount.fetch_add(1,std::memory_order_relaxed);
        viewerDiag_.gpuSumUs.fetch_add(us,std::memory_order_relaxed);
        atomicMax(viewerDiag_.gpuMaxUs,us);
    }
    void recordViewerNextDrawableUS(uint64_t us) noexcept {
        if (!enabled() || us>maxDurationUS) return;
        viewerDiag_.nextDrawableCount.fetch_add(1,std::memory_order_relaxed);
        viewerDiag_.nextDrawableSumUs.fetch_add(us,std::memory_order_relaxed);
        atomicMax(viewerDiag_.nextDrawableMaxUs,us);
    }
    void recordViewerCbLagUS(uint64_t us) noexcept {
        if (!enabled() || us>maxDurationUS) return;
        viewerDiag_.cbLagCount.fetch_add(1,std::memory_order_relaxed);
        viewerDiag_.cbLagSumUs.fetch_add(us,std::memory_order_relaxed);
        atomicMax(viewerDiag_.cbLagMaxUs,us);
    }
    ViewerDiagSnapshot viewerDiagTotals() const noexcept {
        ViewerDiagSnapshot s;
        s.dropDecode=viewerDiag_.dropDecode.load(std::memory_order_relaxed);
        s.dropOutOfOrder=viewerDiag_.dropOutOfOrder.load(std::memory_order_relaxed);
        s.dropOverwrite=viewerDiag_.dropOverwrite.load(std::memory_order_relaxed);
        s.dropDiscard=viewerDiag_.dropDiscard.load(std::memory_order_relaxed);
        s.dropDedup=viewerDiag_.dropDedup.load(std::memory_order_relaxed);
        s.gateHeld=viewerDiag_.gateHeld.load(std::memory_order_relaxed);
        s.gateGuardTimeouts=viewerDiag_.gateGuardTimeouts.load(std::memory_order_relaxed);
        s.hudDeferred=viewerDiag_.hudDeferred.load(std::memory_order_relaxed);
        s.nilDrawable=viewerDiag_.nilDrawable.load(std::memory_order_relaxed);
        s.gpuCount=viewerDiag_.gpuCount.load(std::memory_order_relaxed);
        s.gpuSumUs=viewerDiag_.gpuSumUs.load(std::memory_order_relaxed);
        s.gpuMaxUs=viewerDiag_.gpuMaxUs.load(std::memory_order_relaxed);
        s.nextDrawableCount=viewerDiag_.nextDrawableCount.load(std::memory_order_relaxed);
        s.nextDrawableSumUs=viewerDiag_.nextDrawableSumUs.load(std::memory_order_relaxed);
        s.nextDrawableMaxUs=viewerDiag_.nextDrawableMaxUs.load(std::memory_order_relaxed);
        s.cbLagCount=viewerDiag_.cbLagCount.load(std::memory_order_relaxed);
        s.cbLagSumUs=viewerDiag_.cbLagSumUs.load(std::memory_order_relaxed);
        s.cbLagMaxUs=viewerDiag_.cbLagMaxUs.load(std::memory_order_relaxed);
        return s;
    }
    uint32_t beginInput();
    void posted(uint32_t marker);
    uint64_t afterInput(uint64_t sourceTime);
    void sync(uint64_t a,uint64_t b,uint64_t c,uint64_t d);
    void setHostAudioEnabled(bool on) noexcept {
        if (!enabled()) return;
        hostAudioEnabled_.store(on,std::memory_order_release);
    }
    void setHostAudioActive(bool on) noexcept {
        if (!enabled()) return;
        hostAudioActive_.store(on,std::memory_order_release);
    }
    void recordAudioSent() noexcept {
        if (!enabled()) return;
        hostAudioSent_.fetch_add(1,std::memory_order_relaxed);
    }
    void recordAudioDropped() noexcept {
        if (!enabled()) return;
        hostAudioDropped_.fetch_add(1,std::memory_order_relaxed);
    }
    void setViewerAudioSampler(std::function<ViewerAudioMetrics(double)> sampler) {
        if (!enabled()) return;
        std::lock_guard lock(mutex);
        viewerAudioSampler_=std::move(sampler);
    }
    unsigned heartbeatMs() const {
        return enabled() && viewerSampling.load(std::memory_order_relaxed) ? 211 : 500;
    }
    NSDictionary *report(bool host);
};
}
