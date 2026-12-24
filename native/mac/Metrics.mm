#include "Channel.hpp"
#include <algorithm>
#include <cmath>
#include <numeric>

namespace ur {
// Gap policy for the continuous-presentation distribution only. Keep longer
// gaps visible in FPS and lastFrameAgoMs, without assigning a cause to them.
static constexpr uint64_t presentationGapUS=500000, presentationWindowUS=10000000;
static constexpr size_t maxIntervals=2048;
static constexpr uint64_t rttWindowUS=10000000, rttStaleUS=2500000;
static constexpr size_t maxRoundtrips=64;

static void duration(std::vector<double>& out,uint64_t start,uint64_t end) {
    if (out.size()<512 && start && end>=start && end-start<=30000000)
        out.push_back((end-start)/1000.0);
}
static id average(const std::vector<double>& samples) {
    if (samples.empty()) return NSNull.null;
    return @(std::accumulate(samples.begin(),samples.end(),0.0)/samples.size());
}
static id percentile(const std::vector<double>& sorted,double q) {
    if (sorted.empty()) return NSNull.null;
    return @(sorted[size_t(ceil(q*sorted.size()))-1]);
}
void Metrics::capture(uint64_t display,uint64_t arrival,bool skipped,bool coalesced) {
    if (!enabled()) return;
    std::lock_guard lock(mutex);
    count.captured++;
    if (skipped) count.skipped++;
    if (coalesced) count.coalesced++;
    duration(count.delay,display,arrival);
}
void Metrics::encode(const Frame& frame) {
    if (!enabled()) return;
    std::lock_guard lock(mutex);
    count.encoded++;
    duration(count.admission,frame.capture,frame.submit);
    duration(count.encode,frame.submit,frame.encoded);
}
void Metrics::sent(const Packet& p, uint64_t when) {
    if (!enabled()) return;
    std::lock_guard lock(mutex);
    count.sent++;
    count.bytes+=p.size;
    duration(count.queue,p.encoded,when);
}
// Both endpoints of this interval are on the encoder's monotonic clock.
// It includes TLS queues and the receiver returning a frame acknowledgement.
void Metrics::acknowledged(uint64_t encodedUS,uint64_t ackUS) {
    if (!enabled()) return;
    std::lock_guard lock(mutex);
    duration(count.mediaAck,encodedUS,ackUS);
}
void Metrics::targetRate(int kbps) {
    if (!enabled()) return;
    // Only a successful change to the encoder budget reaches this method.
    // The rate is a gauge, so it survives idle periods and sample resets.
    if (kbps<500 || kbps>format.kbps) return;
    std::lock_guard lock(mutex);
    targetKbps=kbps;
}
void Metrics::receive(const Packet& p,uint64_t first,uint64_t last) {
    if (!enabled()) return;
    std::lock_guard lock(mutex);
    count.received++;
    count.bytes+=p.size;
    duration(count.assembly,first,last);
    if (auto diff=offset(last)) duration(count.transit,p.encoded+*diff,last);
}
void Metrics::decode(Timing t,uint64_t first) {
    if (!enabled()) return;
    std::lock_guard lock(mutex);
    count.decoded++;
    duration(count.decode,t.received,t.decoded);
    duration(count.processing,first,t.decoded);
}
void Metrics::skip() {
    if (!enabled()) return;
    std::lock_guard lock(mutex);
    count.skipped++;
}
// Time at most one event every 100 ms. Match the first presented frame
// whose capture callback followed local event delivery. This cannot prove
// an application reacted, and the image could already have been queued.
uint32_t Metrics::beginInput() {
    if (!enabled()) return 0;
    std::lock_guard lock(mutex);
    return inputHistory.begin(nowUS());
}
void Metrics::posted(uint32_t marker) {
    if (!enabled()) return;
    std::lock_guard lock(mutex);
    if (!marker || (!marks.empty() && marker<=marks.back().id)) return;
    marks.push_back({marker,nowUS()});
    if (marks.size()>32) marks.pop_front();
}
uint64_t Metrics::afterInput(uint64_t sourceTime) {
    if (!enabled()) return 0;
    std::lock_guard lock(mutex);
    for (auto it=marks.rbegin();it!=marks.rend();++it) {
        if (it->time<=sourceTime && sourceTime-it->time<2000000) return it->id;
    }
    return 0;
}
void Metrics::present(Timing t,uint64_t when) {
    if (!enabled()) return;
    std::lock_guard lock(mutex);
    // The same Metal presentation can complete twice, even across reports.
    // Admit each exact local microsecond once for all metrics and markers.
    const auto now=nowUS();
    if (!when || when==lastPresent || (when>now ? when-now>1000 : now-when>presentationWindowUS)) return;
    if (when>lastPresent) {
        const bool measured=t.drawableWidth && t.drawableHeight &&
            t.drawableWidth<=uint32_t(format.width) && t.drawableHeight<=uint32_t(format.height);
        lastWidth=measured ? t.drawableWidth : 0;
        lastHeight=measured ? t.drawableHeight : 0;
        count.newPresentation=true;
        presentationTimes.push_back(when);
        lastPresent=when;
    } else {
        // A very late callback may already have aged out of the bounded
        // history. Don't let it re-enter as a new presentation.
        if (presentationTimes.empty() || lastPresent-when>presentationWindowUS ||
            (presentationTimes.size()==maxIntervals+1 && when<presentationTimes.front())) return;
        auto it=std::lower_bound(presentationTimes.begin(),presentationTimes.end(),when);
        if (it==presentationTimes.end() || *it==when) return;
        presentationTimes.insert(it,when);
    }
    if (presentationTimes.size()>maxIntervals+1) presentationTimes.pop_front();
    total++;
    count.presented++;
    inputHistory.presented(t.input,when);
    duration(count.present,t.decoded,when);
    duration(count.gpu,t.submitted,when);
    if (auto diff=offset(when)) {
        const uint64_t adjusted=t.capture+*diff;
        if (adjusted && when>=adjusted && when-adjusted<=10000000) {
            // Expiry and freshness both use presentation order, not callback order.
            auto at=ages.end();
            if (!ages.empty() && when<ages.back().first)
                at=std::lower_bound(ages.begin(),ages.end(),when,
                    [](const auto& age,uint64_t time){return age.first<time;});
            ages.emplace(at,when,(when-adjusted)/1000.0);
            if (ages.size()>2048) ages.pop_front();
        }
    }
}

// Called with the metrics lock held. A gap starts a new interval even when
// JS reporting was suspended long enough to miss the expiry notification.
void Metrics::recordRoundtrip(uint64_t time,int64_t microseconds) {
    if (!roundtrips.empty()) {
        const auto last=roundtrips.back().first;
        if (time<last) return;
        if (time-last>=rttStaleUS) roundtrips.clear();
        if (roundtrips.size()>=maxRoundtrips) roundtrips.erase(roundtrips.begin());
    }
    roundtrips.emplace_back(time,microseconds/1000.);
}

// Four timestamps on a single authenticated video channel. Use the minimum
// RTT over a short window to reduce queue bias. A large RTT or an expired
// calibration leaves one-way estimates unavailable, even during playback.
void Metrics::sync(uint64_t a,uint64_t b,uint64_t c,uint64_t d) {
    if (!enabled()) return;
    if (!a || d<a || d-a>8000000 || b>INT64_MAX/2 || c<b || c-b>d-a) return;
    int64_t rtt=(d-a)-(c-b);
    std::lock_guard lock(mutex);
    if (viewerSampling.load(std::memory_order_relaxed)) recordRoundtrip(d,rtt);
    // Keep slow returns for diagnostics up to the channel timeout while
    // preserving the existing one-second calibration admission limit.
    if (d-a>1000000) return;
    int64_t delta=((int64_t(a)-int64_t(b))+(int64_t(d)-int64_t(c)))/2;
    clocks.push_back({d,delta,rtt});
    if (clocks.size()>32) clocks.pop_front();
}
static bool older(uint64_t now,uint64_t then) { return now>then && now-then>6000000; }
std::optional<int64_t> Metrics::offset(uint64_t now) {
    while (!clocks.empty() && older(now,clocks.front().time)) clocks.pop_front();
    auto best=std::min_element(clocks.begin(),clocks.end(),[](auto &a,auto &b){return a.roundtrip<b.roundtrip;});
    if (best==clocks.end() || best->roundtrip>40000) return std::nullopt;
    return best->offset;
}
NSDictionary *Metrics::report(bool host) {
    if (!enabled()) return nil;
    std::lock_guard lock(mutex);
    const uint64_t now=nowUS();
    const double seconds=std::max(0.001,(now-lastReport)/1000000.0);
    lastReport=now;
    Counts c=std::move(count);
    count=Counts{};
    const double mbps=c.bytes*8.0/1000000.0/seconds;
    while (!marks.empty() && marks.front().time+2000000<now) marks.pop_front();
    if (host) {
        std::sort(c.mediaAck.begin(),c.mediaAck.end());
        return @{@"hostIntervalMs":seconds<=60 ? @(seconds*1000) : NSNull.null,
                 @"captureFps":@(c.captured/seconds),@"encodeFps":@(c.encoded/seconds),
                 @"sendFps":@(c.sent/seconds),@"sendMbps":@(mbps),
                 @"encodeMs":average(c.encode),@"packetQueueMs":average(c.queue),
                 @"captureMs":average(c.delay),@"captureQueueMs":average(c.admission),@"captureDropped":@(c.skipped),
                 @"captureCoalesced":@(c.coalesced),
                 @"mediaAckMs":average(c.mediaAck),@"mediaAckP95Ms":percentile(c.mediaAck,.95),
                 @"targetKbps":@(targetKbps),
                 @"powerEfficientEncoder":@YES};
    }
    id uncertainty=NSNull.null, rtt=NSNull.null;
    if (offset(now)) {
        int64_t minRTT=INT64_MAX;
        for (auto &sample:clocks) minRTT=std::min(minRTT,sample.roundtrip);
        uncertainty=@(minRTT/2000.0);
    }
    // Seed the first desktop report with the standard startup heartbeats.
    if (!viewerSampling.exchange(true,std::memory_order_relaxed)) {
        roundtrips.reserve(maxRoundtrips);
        for (const auto &clock:clocks) recordRoundtrip(clock.time,clock.roundtrip);
    }
    if (!roundtrips.empty() && (now<roundtrips.back().first || now-roundtrips.back().first>=rttStaleUS))
        roundtrips.clear();
    Samples heartbeats;
    if (!roundtrips.empty()) {
        rtt=@(roundtrips.back().second);
        heartbeats.reserve(roundtrips.size());
        for (const auto &sample:roundtrips)
            if (now-sample.first<=rttWindowUS) heartbeats.push_back(sample.second);
        std::sort(heartbeats.begin(),heartbeats.end());
    }
    while (!ages.empty() && ages.front().first+10000000<now) ages.pop_front();
    if (c.presented && offset(now) && !ages.empty() && ages.back().first+1500000>=now) {
        for (const auto &entry:ages) c.age.push_back(entry.second);
    }
    std::sort(c.transit.begin(),c.transit.end());
    std::sort(c.age.begin(),c.age.end());
    const auto markers=inputHistory.report(now,c.presented>0);
    const auto& input=markers.delays;
    Samples intervals;
    const uint64_t cutoff=now>presentationWindowUS ? now-presentationWindowUS : 0;
    while (!presentationTimes.empty() && presentationTimes.front()<cutoff) presentationTimes.pop_front();
    if (c.newPresentation && lastPresent+presentationGapUS>=now && presentationTimes.size()>1) {
        intervals.reserve(presentationTimes.size()-1);
        for (size_t i=presentationTimes.size()-1;i>0;--i) {
            const auto delta=presentationTimes[i]-presentationTimes[i-1];
            if (delta>presentationGapUS) break;
            intervals.push_back(delta/1000.0);
        }
        std::sort(intervals.begin(),intervals.end());
    }
    return @{@"intervalMs":@(seconds*1000),@"width":@(format.width),@"height":@(format.height),
             @"drawableWidth":lastWidth ? @(lastWidth) : NSNull.null,
             @"drawableHeight":lastHeight ? @(lastHeight) : NSNull.null,
             @"codec":format.hevc?@"H265":@"H264",@"transport":@"metal",
             @"receiveFps":@(c.received/seconds),@"fps":@(c.decoded/seconds),
             @"presentFps":@(c.presented/seconds),@"mbps":@(mbps),@"frames":@(total),
             @"presentIntervalMs":percentile(intervals,.50),@"presentIntervalP95Ms":percentile(intervals,.95),
             @"presentIntervalMaxMs":percentile(intervals,1.),@"presentIntervalSamples":@(intervals.size()),
             @"powerEfficientDecoder":@YES,@"rtt":rtt,@"clockBoundMs":uncertainty,
             @"rttP50Ms":percentile(heartbeats,.50),@"rttP95Ms":percentile(heartbeats,.95),
             @"rttMaxMs":percentile(heartbeats,1.),@"rttSamples":@(heartbeats.size()),
             @"inputFrameMs":percentile(input,.50),@"inputFrameP95Ms":percentile(input,.95),
             @"inputSamples":@(input.size()),@"inputMatched10s":@(markers.matched),
             @"inputSuperseded10s":@(markers.superseded),@"inputExpired10s":@(markers.expired),
             @"inputPending":@(markers.pending),
             @"ageSamples":@(c.age.size()),@"dropped":@(c.skipped),
             @"lastFrameAgoMs":lastPresent && now>=lastPresent ? @((now-lastPresent)/1000.0) : NSNull.null,
             @"frameAgeMs":percentile(c.age,.50),@"frameAgeP95Ms":percentile(c.age,.95),
             @"presentWaitMs":average(c.present),@"renderMs":average(c.gpu),@"transitMs":average(c.transit),
             @"transitP95Ms":percentile(c.transit,.95),
             @"assemblyMs":average(c.assembly),@"decodeMs":average(c.decode),@"processingMs":average(c.processing)};
}
}
