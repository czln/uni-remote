#pragma once
#include "Packet.hpp"
#include "SourceSkip.hpp"

#include <algorithm>
#include <array>
#include <charconv>
#include <cmath>
#include <concepts>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <numeric>
#include <optional>
#include <span>
#include <string>
#include <vector>

namespace ur {

inline constexpr size_t maxDurationSamples = 512;
inline constexpr uint64_t maxDurationUS = 30000000ULL;
inline constexpr int minTargetKbps = 500;
inline constexpr double minReportIntervalSec = 0.001;
inline constexpr double maxHostIntervalSec = 60.0;
inline constexpr size_t hostJsonReserveBytes = 1024;

// Records a bounded non-negative duration (microseconds -> milliseconds).
// Shared by both host and viewer metric pipelines.
inline void recordDuration(std::vector<double> &out, uint64_t start, uint64_t end) {
    if (out.size() < maxDurationSamples && start && end >= start && end - start <= maxDurationUS) {
        out.push_back(static_cast<double>(end - start) / 1000.0);
    }
}

inline std::optional<double> computeAverage(std::span<const double> samples) noexcept {
    if (samples.empty()) return std::nullopt;
    const double sum = std::accumulate(samples.begin(), samples.end(), 0.0);
    return sum / static_cast<double>(samples.size());
}

inline std::optional<double> computePercentile(std::span<const double> sorted, double q) noexcept {
    if (sorted.empty()) return std::nullopt;
    if (!(q > 0.0)) return sorted.front();
    if (q >= 1.0) return sorted.back();
    const size_t idx = static_cast<size_t>(std::ceil(q * static_cast<double>(sorted.size())));
    const size_t clamped = std::clamp<size_t>(idx > 0 ? idx - 1 : 0, 0, sorted.size() - 1);
    return sorted[clamped];
}

inline double reportIntervalSeconds(uint64_t nowUs, uint64_t lastReportUs) noexcept {
    const uint64_t elapsedUs = nowUs >= lastReportUs ? (nowUs - lastReportUs) : 0ULL;
    return (std::max)(minReportIntervalSec, static_cast<double>(elapsedUs) / 1000000.0);
}

inline double computeMbps(uint64_t bytes, double seconds) noexcept {
    return static_cast<double>(bytes) * 8.0 / 1000000.0 / seconds;
}

inline bool validTargetKbps(int kbps, int maxKbps) noexcept {
    return kbps >= minTargetKbps && kbps <= maxKbps;
}

// Host-side per-interval counters and duration sample buckets.
// Zero virtual dispatch; callers hold their own mutex.
struct HostCounts {
    unsigned captured = 0;
    unsigned encoded = 0;
    unsigned sent = 0;
    unsigned coalesced = 0;
    unsigned skipOther = 0;
    unsigned skipCredit = 0;
    unsigned skipLatest = 0;
    unsigned skipEncoder = 0;
    unsigned skipAdmission = 0;
    unsigned skipCodec = 0;
    uint64_t bytes = 0;
    std::vector<double> delay;
    std::vector<double> admission;
    std::vector<double> encode;
    std::vector<double> queue;
    std::vector<double> mediaAck;

    void recordSkip(SkipCause cause) noexcept {
        switch (cause) {
            case SkipCause::credit:    ++skipCredit; break;
            case SkipCause::latest:    ++skipLatest; break;
            case SkipCause::encoder:   ++skipEncoder; break;
            case SkipCause::admission: ++skipAdmission; break;
            case SkipCause::codec:     ++skipCodec; break;
            case SkipCause::other:     ++skipOther; break;
        }
    }

    unsigned skipped() const noexcept {
        return skipOther + skipCredit + skipLatest + skipEncoder + skipAdmission + skipCodec;
    }

    void recordCapture(uint64_t display, uint64_t arrival, bool skipped,
                       bool isCoalesced = false, SkipCause cause = SkipCause::other) {
        ++captured;
        if (isCoalesced) ++coalesced;
        else if (skipped) recordSkip(cause);
        recordDuration(delay, display, arrival);
    }

    void recordEncode(const Frame &frame) {
        ++encoded;
        recordDuration(admission, frame.capture, frame.submit);
        recordDuration(encode, frame.submit, frame.encoded);
    }

    void recordSent(const Packet &packet, uint64_t whenUs) {
        ++sent;
        bytes += packet.size;
        recordDuration(queue, packet.encoded, whenUs);
    }

    void recordAcknowledged(uint64_t encodedUs, uint64_t ackUs) {
        recordDuration(mediaAck, encodedUs, ackUs);
    }
};

// Fixed-capacity, zero-allocation ring buffer of recent host-side input markers.
// Retains at most 32 strictly increasing marker IDs over a 2-second matching window.
class InputMarkerRing {
public:
    static constexpr size_t capacity = 32;
    static constexpr uint64_t windowUs = 2000000ULL;

    void posted(uint32_t marker, uint64_t nowUs) noexcept {
        if (!marker) return;
        if (count_ > 0 && marker <= ring_[(head_ + count_ - 1) & (capacity - 1)].id) return;
        if (count_ == capacity) {
            head_ = (head_ + 1) & (capacity - 1);
            --count_;
        }
        ring_[(head_ + count_) & (capacity - 1)] = Mark{marker, nowUs};
        ++count_;
    }

    uint64_t afterInput(uint64_t sourceTime) const noexcept {
        for (size_t i = count_; i > 0; --i) {
            const Mark &mark = ring_[(head_ + i - 1) & (capacity - 1)];
            if (mark.time <= sourceTime && sourceTime - mark.time < windowUs) {
                return mark.id;
            }
        }
        return 0;
    }

    void prune(uint64_t nowUs) noexcept {
        while (count_ > 0) {
            const Mark &oldest = ring_[head_];
            if (nowUs > oldest.time && nowUs - oldest.time > windowUs) {
                head_ = (head_ + 1) & (capacity - 1);
                --count_;
            } else {
                break;
            }
        }
    }

    size_t size() const noexcept { return count_; }
    bool empty() const noexcept { return count_ == 0; }
    void clear() noexcept { head_ = 0; count_ = 0; }

private:
    static_assert((capacity & (capacity - 1)) == 0, "InputMarkerRing capacity must be power of two");
    struct Mark {
        uint64_t id = 0;
        uint64_t time = 0;
    };
    std::array<Mark, capacity> ring_{};
    size_t head_ = 0;
    size_t count_ = 0;
};

// Computes process CPU usage percentage across reporting intervals from OS CPU-time readings.
// Returns std::nullopt on the first baseline sample or out-of-range wall intervals.
class CpuUsageTracker {
public:
    static constexpr uint64_t minWallUs = 1000ULL;
    static constexpr uint64_t maxWallUs = 60000000ULL;
    static constexpr double maxCpuPct = 6400.0;

    std::optional<double> sample(uint64_t nowUs, uint64_t cpuNowUs) noexcept {
        std::optional<double> pct;
        if (baseline_ && nowUs > baseline_->wallUs) {
            const uint64_t wallUs = nowUs - baseline_->wallUs;
            if (wallUs >= minWallUs && wallUs <= maxWallUs && cpuNowUs >= baseline_->cpuUs) {
                const double raw = static_cast<double>(cpuNowUs - baseline_->cpuUs) * 100.0 /
                                   static_cast<double>(wallUs);
                if (std::isfinite(raw)) {
                    pct = std::clamp(raw, 0.0, maxCpuPct);
                }
            }
        }
        baseline_ = Baseline{nowUs, cpuNowUs};
        return pct;
    }

    std::optional<double> sample(uint64_t nowUs, std::optional<uint64_t> cpuNowUs) noexcept {
        if (!cpuNowUs) return std::nullopt;
        return sample(nowUs, *cpuNowUs);
    }

    void reset() noexcept { baseline_.reset(); }

private:
    struct Baseline {
        uint64_t wallUs = 0;
        uint64_t cpuUs = 0;
    };
    std::optional<Baseline> baseline_;
};

// Cross-platform TCP socket telemetry counters matching src/main/metrics.cjs.
struct TcpTelemetry {
    uint64_t txPackets = 0;
    uint64_t txRetransmits = 0;
    uint64_t txRetransmitBytes = 0;
    uint64_t bufferedBytes = 0;
    bool valid = false;
};

// Zero-allocation host-side audio telemetry matching src/main/metrics.cjs.
struct HostAudioMetrics {
    bool enabled = false;
    bool active = false;
    double sendPps = 0.0;
    uint64_t sendDropped = 0;
};

// Zero-allocation viewer-side audio telemetry matching src/main/metrics.cjs.
struct ViewerAudioMetrics {
    bool enabled = false;
    bool active = false;
    double rcvPps = 0.0;
    double bufMs = 0.0;
    uint64_t underruns = 0;
    uint64_t overruns = 0;
};

// Computed host metrics snapshot for one reporting interval.
struct HostMetricsSnapshot {
    std::optional<double> hostIntervalMs;
    double captureFps = 0.0;
    double encodeFps = 0.0;
    double sendFps = 0.0;
    double sendMbps = 0.0;
    std::optional<double> encodeMs;
    std::optional<double> packetQueueMs;
    std::optional<double> encodeP95Ms;
    std::optional<double> packetQueueP95Ms;
    std::optional<double> captureMs;
    std::optional<double> captureQueueMs;
    uint64_t captureDropped = 0;
    uint64_t skipOther = 0;
    uint64_t skipCredit = 0;
    uint64_t skipLatest = 0;
    uint64_t skipEncoder = 0;
    uint64_t skipAdmission = 0;
    uint64_t skipCodec = 0;
    uint64_t captureCoalesced = 0;
    std::optional<double> mediaAckMs;
    std::optional<double> mediaAckP95Ms;
    uint64_t targetKbps = 0;
    bool powerEfficientEncoder = true;
    std::optional<double> hostCpuPct;
};

inline HostMetricsSnapshot computeHostMetricsSnapshot(
    HostCounts &counts,
    double seconds,
    int targetKbps,
    std::optional<double> cpuPct = std::nullopt,
    bool powerEfficientEncoder = true) {
    std::sort(counts.mediaAck.begin(), counts.mediaAck.end());
    std::sort(counts.encode.begin(), counts.encode.end());
    std::sort(counts.queue.begin(), counts.queue.end());

    HostMetricsSnapshot s{};
    if (seconds <= maxHostIntervalSec) {
        s.hostIntervalMs = seconds * 1000.0;
    }
    s.captureFps = static_cast<double>(counts.captured) / seconds;
    s.encodeFps = static_cast<double>(counts.encoded) / seconds;
    s.sendFps = static_cast<double>(counts.sent) / seconds;
    s.sendMbps = computeMbps(counts.bytes, seconds);
    s.encodeMs = computeAverage(counts.encode);
    s.packetQueueMs = computeAverage(counts.queue);
    s.encodeP95Ms = computePercentile(counts.encode, 0.95);
    s.packetQueueP95Ms = computePercentile(counts.queue, 0.95);
    s.captureMs = computeAverage(counts.delay);
    s.captureQueueMs = computeAverage(counts.admission);
    s.captureDropped = counts.skipped();
    s.skipOther = counts.skipOther;
    s.skipCredit = counts.skipCredit;
    s.skipLatest = counts.skipLatest;
    s.skipEncoder = counts.skipEncoder;
    s.skipAdmission = counts.skipAdmission;
    s.skipCodec = counts.skipCodec;
    s.captureCoalesced = counts.coalesced;
    s.mediaAckMs = computeAverage(counts.mediaAck);
    s.mediaAckP95Ms = computePercentile(counts.mediaAck, 0.95);
    s.targetKbps = static_cast<uint64_t>((std::max)(targetKbps, 0));
    s.powerEfficientEncoder = powerEfficientEncoder;
    s.hostCpuPct = cpuPct;
    return s;
}

// Locale-independent, zero-heap-churn JSON formatting primitives.
// Reusable for both host reports and viewer reports (e.g. Milestone 2 Windows Viewer).
inline void appendJsonNumber(std::string &out, const char *key, std::optional<double> val, bool comma = true) {
    if (comma) out.push_back(',');
    out.push_back('"');
    out.append(key);
    out.append("\":");
    if (!val || !std::isfinite(*val)) {
        out.append("null");
        return;
    }
    const double v = (*val == 0.0) ? 0.0 : *val;
    char buf[64];
    const auto [ptr, ec] = std::to_chars(buf, buf + sizeof(buf), v, std::chars_format::fixed, 3);
    if (ec == std::errc{}) {
        out.append(buf, static_cast<size_t>(ptr - buf));
        return;
    }
    const int n = std::snprintf(buf, sizeof(buf), "%.3f", v);
    if (n > 0 && static_cast<size_t>(n) < sizeof(buf)) {
        out.append(buf, static_cast<size_t>(n));
    } else {
        out.append("null");
    }
}

inline void appendJsonUint(std::string &out, const char *key, uint64_t val, bool comma = true) {
    if (comma) out.push_back(',');
    out.push_back('"');
    out.append(key);
    out.append("\":");
    char buf[32];
    const auto [ptr, ec] = std::to_chars(buf, buf + sizeof(buf), val);
    if (ec == std::errc{}) {
        out.append(buf, static_cast<size_t>(ptr - buf));
    } else {
        out.push_back('0');
    }
}

inline void appendJsonBool(std::string &out, const char *key, bool val, bool comma = true) {
    if (comma) out.push_back(',');
    out.push_back('"');
    out.append(key);
    out.append("\":");
    out.append(val ? "true" : "false");
}

inline void appendJsonString(std::string &out, const char *key, const char *val, bool comma = true) {
    if (comma) out.push_back(',');
    out.push_back('"');
    out.append(key);
    out.append("\":");
    if (!val) {
        out.append("null");
        return;
    }
    out.push_back('"');
    static constexpr char hex[] = "0123456789abcdef";
    for (const unsigned char *p = reinterpret_cast<const unsigned char *>(val); *p; ++p) {
        const unsigned char c = *p;
        switch (c) {
            case '"':  out.append("\\\""); break;
            case '\\': out.append("\\\\"); break;
            case '\b': out.append("\\b"); break;
            case '\f': out.append("\\f"); break;
            case '\n': out.append("\\n"); break;
            case '\r': out.append("\\r"); break;
            case '\t': out.append("\\t"); break;
            default:
                if (c < 0x20u) {
                    out.append("\\u00");
                    out.push_back(hex[(c >> 4) & 0x0Fu]);
                    out.push_back(hex[c & 0x0Fu]);
                } else {
                    out.push_back(static_cast<char>(c));
                }
                break;
        }
    }
    out.push_back('"');
}

inline void appendHostAudioMetricsFields(std::string &out,
                                         const HostAudioMetrics &audio,
                                         bool comma = true) {
    if (!audio.enabled) return;
    appendJsonBool(out, "audioHostActive", audio.active, comma);
    appendJsonNumber(out, "audioSendPps", audio.sendPps);
    appendJsonUint(out, "audioSendDropped", audio.sendDropped);
}

inline void appendViewerAudioMetricsFields(std::string &out,
                                           const ViewerAudioMetrics &audio,
                                           bool comma = true) {
    if (!audio.enabled) return;
    appendJsonBool(out, "audioActive", audio.active, comma);
    appendJsonNumber(out, "audioRcvPps", audio.rcvPps);
    appendJsonNumber(out, "audioBufMs", audio.bufMs);
    appendJsonUint(out, "audioUnderruns", audio.underruns);
    appendJsonUint(out, "audioOverruns", audio.overruns);
}

inline void appendHostMetricsFields(std::string &out,
                                    const HostMetricsSnapshot &s,
                                    const TcpTelemetry *tcp = nullptr,
                                    const HostAudioMetrics *hostAudio = nullptr) {
    appendJsonNumber(out, "hostIntervalMs", s.hostIntervalMs, false);
    appendJsonNumber(out, "captureFps", s.captureFps);
    appendJsonNumber(out, "encodeFps", s.encodeFps);
    appendJsonNumber(out, "sendFps", s.sendFps);
    appendJsonNumber(out, "sendMbps", s.sendMbps);
    appendJsonNumber(out, "encodeMs", s.encodeMs);
    appendJsonNumber(out, "packetQueueMs", s.packetQueueMs);
    appendJsonNumber(out, "encodeP95Ms", s.encodeP95Ms);
    appendJsonNumber(out, "packetQueueP95Ms", s.packetQueueP95Ms);
    appendJsonNumber(out, "captureMs", s.captureMs);
    appendJsonNumber(out, "captureQueueMs", s.captureQueueMs);
    appendJsonUint(out, "captureDropped", s.captureDropped);
    appendJsonUint(out, "skipOther", s.skipOther);
    appendJsonUint(out, "skipCredit", s.skipCredit);
    appendJsonUint(out, "skipLatest", s.skipLatest);
    appendJsonUint(out, "skipEncoder", s.skipEncoder);
    appendJsonUint(out, "skipAdmission", s.skipAdmission);
    appendJsonUint(out, "skipCodec", s.skipCodec);
    appendJsonUint(out, "captureCoalesced", s.captureCoalesced);
    appendJsonNumber(out, "mediaAckMs", s.mediaAckMs);
    appendJsonNumber(out, "mediaAckP95Ms", s.mediaAckP95Ms);
    appendJsonUint(out, "targetKbps", s.targetKbps);
    // Reflects hardware-accelerated encoding, not MaximizePowerEfficiency.
    appendJsonBool(out, "powerEfficientEncoder", s.powerEfficientEncoder);
    if (s.hostCpuPct) {
        appendJsonNumber(out, "hostCpuPct", s.hostCpuPct);
    }
    if (tcp && tcp->valid) {
        appendJsonUint(out, "tcpPackets", tcp->txPackets);
        appendJsonUint(out, "tcpRetransmits", tcp->txRetransmits);
        appendJsonUint(out, "tcpRetransmitBytes", tcp->txRetransmitBytes);
        appendJsonUint(out, "tcpBufferedBytes", tcp->bufferedBytes);
    }
    if (hostAudio && hostAudio->enabled) {
        appendHostAudioMetricsFields(out, *hostAudio);
    }
}

template <typename AppendExtras>
    requires std::invocable<AppendExtras, std::string &>
inline std::string formatHostMetricsJson(const HostMetricsSnapshot &s,
                                         const TcpTelemetry *tcp,
                                         const HostAudioMetrics *hostAudio,
                                         AppendExtras &&appendExtras) {
    std::string out;
    out.reserve(hostJsonReserveBytes);
    out.push_back('{');
    appendHostMetricsFields(out, s, tcp, hostAudio);
    appendExtras(out);
    out.push_back('}');
    return out;
}

template <typename AppendExtras>
    requires std::invocable<AppendExtras, std::string &>
inline std::string formatHostMetricsJson(const HostMetricsSnapshot &s,
                                         const TcpTelemetry *tcp,
                                         AppendExtras &&appendExtras) {
    return formatHostMetricsJson(s, tcp, nullptr, static_cast<AppendExtras &&>(appendExtras));
}

inline std::string formatHostMetricsJson(const HostMetricsSnapshot &s,
                                         const TcpTelemetry *tcp = nullptr,
                                         const HostAudioMetrics *hostAudio = nullptr) {
    return formatHostMetricsJson(s, tcp, hostAudio, [](std::string &) noexcept {});
}

template <typename AppendExtras>
    requires std::invocable<AppendExtras, std::string &>
inline std::string formatHostMetricsJson(HostCounts &counts,
                                         double seconds,
                                         int targetKbps,
                                         std::optional<double> cpuPct,
                                         const TcpTelemetry *tcp,
                                         bool powerEfficientEncoder,
                                         const HostAudioMetrics *hostAudio,
                                         AppendExtras &&appendExtras) {
    const HostMetricsSnapshot s =
        computeHostMetricsSnapshot(counts, seconds, targetKbps, cpuPct, powerEfficientEncoder);
    return formatHostMetricsJson(s, tcp, hostAudio, static_cast<AppendExtras &&>(appendExtras));
}

template <typename AppendExtras>
    requires std::invocable<AppendExtras, std::string &>
inline std::string formatHostMetricsJson(HostCounts &counts,
                                         double seconds,
                                         int targetKbps,
                                         std::optional<double> cpuPct,
                                         const TcpTelemetry *tcp,
                                         bool powerEfficientEncoder,
                                         AppendExtras &&appendExtras) {
    const HostMetricsSnapshot s =
        computeHostMetricsSnapshot(counts, seconds, targetKbps, cpuPct, powerEfficientEncoder);
    return formatHostMetricsJson(s, tcp, nullptr, static_cast<AppendExtras &&>(appendExtras));
}

inline std::string formatHostMetricsJson(HostCounts &counts,
                                         double seconds,
                                         int targetKbps,
                                         std::optional<double> cpuPct = std::nullopt,
                                         const TcpTelemetry *tcp = nullptr,
                                         bool powerEfficientEncoder = true,
                                         const HostAudioMetrics *hostAudio = nullptr) {
    const HostMetricsSnapshot s =
        computeHostMetricsSnapshot(counts, seconds, targetKbps, cpuPct, powerEfficientEncoder);
    return formatHostMetricsJson(s, tcp, hostAudio);
}

} // namespace ur
