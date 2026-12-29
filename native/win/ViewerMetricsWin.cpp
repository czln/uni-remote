#include "ViewerMetricsWin.hpp"
#include "VisibleAge.hpp"
#ifdef _WIN32
#include "TimeWin.hpp"
#else
#include <chrono>
#endif

#include <algorithm>
#include <utility>

namespace ur::win {
namespace {

constexpr size_t maxIntervals = 2048;
constexpr uint64_t rttWindowUs = 10'000'000, rttStaleUs = 2'500'000;
constexpr uint64_t clockLifetimeUs = 6'000'000, ageFreshUs = 1'500'000;
// Bound both peers' timestamps before adding signed clock differences.
constexpr uint64_t clockLimit = INT64_MAX / 2;
constexpr double ms(uint64_t us) noexcept { return static_cast<double>(us) / 1000.; }

#ifndef _WIN32
// Let the exact collector run in the portable CPU tests without Win32.
uint64_t nowUS() noexcept {
    using namespace std::chrono;
    return static_cast<uint64_t>(duration_cast<microseconds>(steady_clock::now().time_since_epoch()).count());
}
std::optional<uint64_t> processCpuUS() noexcept { return std::nullopt; }
#endif

} // namespace

ViewerMetricsWin::ViewerMetricsWin(StreamFormat format, Diagnostics mode, Clock clock)
    : format_(format), enabled_(mode == Diagnostics::desktop),
      now_(clock ? clock : nowUS), lastReport_(enabled_ ? now_() : 0) {}

uint32_t ViewerMetricsWin::heartbeatMs() const noexcept {
    return sampling_.load(std::memory_order_relaxed) ? 211u : 500u;
}

void ViewerMetricsWin::setDisplaySync(bool enabled) {
    if (!enabled_) return;
    std::lock_guard lock(mutex_);
    displaySync_ = enabled;
}

void ViewerMetricsWin::setHardwareDecoder(bool hardware) {
    if (!enabled_) return;
    std::lock_guard lock(mutex_);
    hardware_ = hardware;
}

void ViewerMetricsWin::pong(const Packet &p, uint64_t nowUs) {
    if (!enabled_ || p.kind != ur::pong || p.magic != packetMagic) return;
    // Viewer send, host arrival, host reply, viewer arrival (all in us).
    const uint64_t a = p.seq, b = p.display, c = p.capture, d = nowUs;
    if (!a || !b || d < a || c < b || d > clockLimit || c > clockLimit ||
        d - a > 8'000'000 || c - b > d - a) return;
    const uint64_t rtt = (d - a) - (c - b);
    std::lock_guard lock(mutex_);
    if (!rtts_.empty() && d < rtts_.back().first) return;
    if (!rtts_.empty() && d - rtts_.back().first >= rttStaleUs) rtts_.clear();
    rtts_.emplace_back(d, ms(rtt));
    if (rtts_.size() > 64) rtts_.pop_front();
    counts_.maxRttUs = (std::max)(counts_.maxRttUs.value_or(0), rtt);
    // A delayed heartbeat can be useful evidence of a network stall, but
    // must not shift the one-way time estimates.
    if (d - a > 1'000'000) return;
    const auto delta = ((int64_t(a) - int64_t(b)) + (int64_t(d) - int64_t(c))) / 2;
    clocks_.push_back({d, rtt, delta});
    if (clocks_.size() > 32) clocks_.pop_front();
}

std::optional<uint64_t> ViewerMetricsWin::Calibration::adjusted(uint64_t hostUs) const noexcept {
    if (!hostUs || hostUs > clockLimit) return std::nullopt;
    const int64_t time = int64_t(hostUs) + offset;
    if (time <= 0) return std::nullopt;
    return static_cast<uint64_t>(time);
}

// Caller owns mutex_. The offset is sampled when a frame arrives or is
// presented. Later calibrations cannot assign ages to unsynchronised frames.
const ViewerMetricsWin::Calibration *ViewerMetricsWin::calibration(uint64_t now) {
    while (!clocks_.empty() && now > clocks_.front().at && now - clocks_.front().at > clockLifetimeUs)
        clocks_.pop_front();
    const auto best = std::min_element(clocks_.begin(), clocks_.end(),
        [](const auto &x, const auto &y) { return x.rtt < y.rtt; });
    return best != clocks_.end() && best->rtt <= 40'000 ? &*best : nullptr;
}

void ViewerMetricsWin::receive(const Packet &p, uint64_t firstUs, uint64_t arrivalUs) {
    if (!enabled_ || p.kind != video) return;
    std::lock_guard lock(mutex_);
    ++counts_.received;
    counts_.bytes += p.size;
    recordDuration(counts_.assembly, firstUs, arrivalUs);
    if (auto clock = calibration(arrivalUs)) {
        if (auto sent = clock->adjusted(p.encoded)) recordDuration(counts_.transit, *sent, arrivalUs);
    }
}

void ViewerMetricsWin::ackSent(uint64_t arrivalUs, uint64_t writtenUs) {
    if (!enabled_) return;
    std::lock_guard lock(mutex_);
    recordDuration(counts_.ackWait, arrivalUs, writtenUs);
}

void ViewerMetricsWin::decode(const Timing &timing, uint64_t firstUs) {
    if (!enabled_) return;
    std::lock_guard lock(mutex_);
    ++counts_.decoded;
    recordDuration(counts_.decode, timing.received, timing.decoded);
    recordDuration(counts_.processing, firstUs, timing.decoded);
}

void ViewerMetricsWin::skip() {
    if (!enabled_) return;
    std::lock_guard lock(mutex_);
    ++counts_.dropped;
}

uint32_t ViewerMetricsWin::input() {
    if (!enabled_) return 0;
    std::lock_guard lock(mutex_);
    return inputs_.begin(now_());
}

void ViewerMetricsWin::present(const Timing &timing, uint64_t when) {
    if (!enabled_) return;
    std::lock_guard lock(mutex_);
    const uint64_t now = now_();
    if (!when || when > now || now - when > presentationWindowUS || when == lastPresent_) return;
    auto at = presentations_.end();
    if (when > lastPresent_) {
        if (!counts_.previousPresentation) counts_.previousPresentation = lastPresent_;
        lastPresent_ = when;
        // DXGI can upscale into a swap chain larger than the negotiated source.
        const bool measured = timing.drawableWidth && timing.drawableHeight &&
            timing.drawableWidth <= 16384 && timing.drawableHeight <= 16384;
        width_ = measured ? timing.drawableWidth : 0;
        height_ = measured ? timing.drawableHeight : 0;
    } else {
        // A duplicate or an evicted callback must not consume another marker.
        if (presentations_.empty() || (presentations_.size() == maxIntervals + 1 &&
                                      when < presentations_.front().at)) return;
        at = std::lower_bound(presentations_.begin(), presentations_.end(), when,
            [](const auto &frame, uint64_t t) { return frame.at < t; });
        if (at != presentations_.end() && at->at == when) return;
    }
    std::optional<double> age;
    if (auto clock = calibration(when)) {
        const auto captured = clock->adjusted(timing.capture);
        if (captured && when >= *captured && when - *captured <= presentationWindowUS) {
            age = ms(when - *captured);
            counts_.measuredAge = true;
        }
    }
    presentations_.insert(at, Presentation{when, age});
    if (presentations_.size() > maxIntervals + 1) presentations_.pop_front();
    ++frames_;
    ++counts_.presented;
    inputs_.presented(timing.input, when);
    recordDuration(counts_.presentWait, timing.decoded, when);
    recordDuration(counts_.render, timing.submitted, when);
}

std::string ViewerMetricsWin::report(const ViewerAudioMetrics *audio) {
    if (!enabled_) return {};
    std::unique_lock lock(mutex_);
    const uint64_t now = now_();
    const double seconds = reportIntervalSeconds(now, lastReport_);
    lastReport_ = now;
    sampling_.store(true, std::memory_order_relaxed);
    const auto cpu = cpu_.sample(now, processCpuUS());
    Counts c = std::exchange(counts_, Counts{});
    const auto markers = inputs_.report(now, c.presented > 0);
    const auto hardware = hardware_, sync = displaySync_;
    const auto width = width_, height = height_;
    const auto latest = lastPresent_, frames = frames_;
    std::optional<double> bound, rtt;
    if (auto clock = calibration(now)) bound = ms(clock->rtt) / 2.;
    if (!rtts_.empty() && (rtts_.back().first > now || now - rtts_.back().first >= rttStaleUs))
        rtts_.clear();
    std::vector<double> heartbeats;
    if (!rtts_.empty()) {
        rtt = rtts_.back().second;
        heartbeats.reserve(rtts_.size());
        for (const auto &[at, delay] : rtts_) if (now - at <= rttWindowUs) heartbeats.push_back(delay);
    }
    // Retain the frame immediately before the left edge for clipped holds.
    const uint64_t cutoff = now > presentationWindowUS ? now - presentationWindowUS : 0;
    while (presentations_.size() > 1 && presentations_[1].at <= cutoff) presentations_.pop_front();
    std::vector<Presentation> timeline;
    if (c.presented) timeline.assign(presentations_.begin(), presentations_.end());
    lock.unlock();

    // Sort and calculate time-weighted distributions off the producer paths.
    std::vector<uint64_t> times;
    std::vector<std::pair<uint64_t, double>> measured;
    std::vector<double> intervals, ages;
    times.reserve(timeline.size());
    measured.reserve(timeline.size());
    ages.reserve(timeline.size());
    for (const auto &frame : timeline) {
        if (c.previousPresentation) times.push_back(frame.at);
        if (bound && c.measuredAge && frame.ageMs &&
            (timeline.size() <= maxIntervals || frame.at > timeline.front().at)) {
            measured.emplace_back(frame.at, *frame.ageMs);
            if (frame.at >= cutoff) ages.push_back(*frame.ageMs);
        }
    }
    if (!measured.empty() && now - measured.back().first > ageFreshUs) ages.clear();
    const auto freeze = c.previousPresentation && c.presented <= times.size()
        ? longestClosedGapMs(times, *c.previousPresentation) : std::nullopt;
    if (times.size() >= 2 && now >= latest && now - latest <= presentationGapUS) {
        intervals.reserve(times.size() - 1);
        for (size_t i = times.size() - 1; i > 0; --i) {
            const auto delta = times[i] - times[i - 1];
            if (delta > presentationGapUS || times[i - 1] < cutoff) break;
            intervals.push_back(ms(delta));
        }
    }
    const auto visible = !ages.empty() && !intervals.empty() ? visibleAge(times, measured, now) : std::nullopt;
    if (!bound) c.transit.clear();
    for (auto *samples : {&heartbeats, &c.ackWait, &c.transit, &ages, &intervals})
        std::sort(samples->begin(), samples->end());

    std::string out;
    out.reserve(2048);
    out.push_back('{');
    appendJsonString(out, "transport", "d3d11", false);
    appendJsonString(out, "codec", format_.hevc ? "H265" : "H264");
    appendJsonUint(out, "width", static_cast<uint64_t>(format_.width));
    appendJsonUint(out, "height", static_cast<uint64_t>(format_.height));
    if (width && height) {
        appendJsonUint(out, "drawableWidth", width);
        appendJsonUint(out, "drawableHeight", height);
    }
    if (hardware) appendJsonBool(out, "powerEfficientDecoder", *hardware);
    if (sync) appendJsonBool(out, "displaySync", *sync);
    appendJsonNumber(out, "viewerCpuPct", cpu);
    appendJsonNumber(out, "intervalMs", seconds * 1000.);
    appendJsonNumber(out, "receiveFps", static_cast<double>(c.received) / seconds);
    appendJsonNumber(out, "fps", static_cast<double>(c.decoded) / seconds);
    appendJsonNumber(out, "presentFps", static_cast<double>(c.presented) / seconds);
    appendJsonNumber(out, "mbps", computeMbps(c.bytes, seconds));
    appendJsonUint(out, "frames", frames);
    appendJsonUint(out, "dropped", c.dropped);
    appendJsonNumber(out, "assemblyMs", computeAverage(c.assembly));
    appendJsonNumber(out, "decodeMs", computeAverage(c.decode));
    appendJsonNumber(out, "processingMs", computeAverage(c.processing));
    appendJsonNumber(out, "presentWaitMs", computeAverage(c.presentWait));
    appendJsonNumber(out, "renderMs", computeAverage(c.render));
    appendJsonNumber(out, "transitMs", computeAverage(c.transit));
    appendJsonNumber(out, "transitP95Ms", computePercentile(c.transit, .95));
    appendJsonNumber(out, "ackWaitP95Ms", computePercentile(c.ackWait, .95));
    appendJsonNumber(out, "clockBoundMs", bound);
    appendJsonNumber(out, "rtt", rtt);
    appendJsonNumber(out, "rttP50Ms", computePercentile(heartbeats, .50));
    appendJsonNumber(out, "rttP95Ms", computePercentile(heartbeats, .95));
    appendJsonNumber(out, "rttMaxMs", computePercentile(heartbeats, 1.));
    appendJsonUint(out, "rttSamples", heartbeats.size());
    appendJsonNumber(out, "videoRttMaxMs", c.maxRttUs ? std::optional(ms(*c.maxRttUs)) : std::nullopt);
    appendJsonNumber(out, "inputFrameMs", computePercentile(markers.delays, .50));
    appendJsonNumber(out, "inputFrameP95Ms", computePercentile(markers.delays, .95));
    appendJsonNumber(out, "inputFrameP99Ms", computePercentile(markers.delays, .99));
    appendJsonUint(out, "inputSamples", markers.delays.size());
    appendJsonUint(out, "inputMatched10s", markers.matched);
    appendJsonUint(out, "inputSuperseded10s", markers.superseded);
    appendJsonUint(out, "inputExpired10s", markers.expired);
    appendJsonUint(out, "inputPending", markers.pending);
    appendJsonNumber(out, "lastFrameAgoMs", latest && now >= latest ? std::optional(ms(now - latest)) : std::nullopt);
    appendJsonNumber(out, "presentIntervalMs", computePercentile(intervals, .50));
    appendJsonNumber(out, "presentIntervalP95Ms", computePercentile(intervals, .95));
    appendJsonNumber(out, "intervalP99Ms", computePercentile(intervals, .99));
    appendJsonNumber(out, "presentIntervalMaxMs", computePercentile(intervals, 1.));
    appendJsonUint(out, "presentIntervalSamples", intervals.size());
    appendJsonNumber(out, "freezeMaxMs", freeze);
    appendJsonNumber(out, "frameAgeMs", computePercentile(ages, .50));
    appendJsonNumber(out, "frameAgeP95Ms", computePercentile(ages, .95));
    appendJsonUint(out, "ageSamples", ages.size());
    appendJsonNumber(out, "visibleAgeP50Ms", visible ? std::optional(visible->p50Ms) : std::nullopt);
    appendJsonNumber(out, "visibleAgeP95Ms", visible ? std::optional(visible->p95Ms) : std::nullopt);
    appendJsonNumber(out, "visibleAgeP99Ms", visible ? std::optional(visible->p99Ms) : std::nullopt);
    appendJsonNumber(out, "visibleAgeDurationMs", visible ? std::optional(visible->durationMs) : std::nullopt);
    appendJsonNumber(out, "visibleAgeOver50Pct", visible ? std::optional(visible->over50Pct) : std::nullopt);
    appendJsonNumber(out, "visibleAgeOver100Pct", visible ? std::optional(visible->over100Pct) : std::nullopt);
    if (audio && audio->enabled && audio->rcvPps >= 0 && audio->rcvPps <= 2000 &&
        audio->bufMs >= 0 && audio->bufMs <= 60'000 && audio->underruns <= 65535 &&
        audio->overruns <= 65535) appendViewerAudioMetricsFields(out, *audio);
    out.push_back('}');
    return out;
}

} // namespace ur::win
