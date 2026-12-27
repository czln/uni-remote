#include "MetricsWin.hpp"

#include <utility>

namespace ur::win {

void MetricsWin::capture(uint64_t display, uint64_t arrival, bool skipped, bool coalesced, SkipCause cause) {
    if (!enabled()) return;
    std::lock_guard<std::mutex> lock(mutex_);
    count_.recordCapture(display, arrival, skipped, coalesced, cause);
}

void MetricsWin::encode(const Frame &frame) {
    if (!enabled()) return;
    std::lock_guard<std::mutex> lock(mutex_);
    count_.recordEncode(frame);
}

void MetricsWin::sent(const Packet &packet, uint64_t whenUs) {
    if (!enabled()) return;
    std::lock_guard<std::mutex> lock(mutex_);
    count_.recordSent(packet, whenUs);
}

void MetricsWin::acknowledged(uint64_t encodedUs, uint64_t ackUs) {
    if (!enabled()) return;
    std::lock_guard<std::mutex> lock(mutex_);
    count_.recordAcknowledged(encodedUs, ackUs);
}

void MetricsWin::targetRate(int kbps) {
    if (!enabled()) return;
    if (!validTargetKbps(kbps, format_.kbps)) return;
    std::lock_guard<std::mutex> lock(mutex_);
    targetKbps_ = kbps;
}

void MetricsWin::skip(SkipCause cause) {
    if (!enabled()) return;
    std::lock_guard<std::mutex> lock(mutex_);
    count_.recordSkip(cause);
}

void MetricsWin::posted(uint32_t marker) {
    if (!enabled()) return;
    std::lock_guard<std::mutex> lock(mutex_);
    marks_.posted(marker, nowUS());
}

uint64_t MetricsWin::afterInput(uint64_t sourceTime) {
    if (!enabled()) return 0;
    std::lock_guard<std::mutex> lock(mutex_);
    return marks_.afterInput(sourceTime);
}

std::string MetricsWin::reportHostJson(const TcpTelemetry *tcp) {
    if (!enabled()) return {};

    std::unique_lock<std::mutex> lock(mutex_);
    const uint64_t now = nowUS();
    const double seconds = reportIntervalSeconds(now, lastReport_);
    lastReport_ = now;
    const auto cpuPct = cpu_.sample(now, processCpuUS());

    HostCounts c = std::move(count_);
    count_ = HostCounts{};
    const int target = targetKbps_;
    marks_.prune(now);
    lock.unlock();

    ur::TcpTelemetry commonTcp{};
    if (tcp && tcp->valid) {
        commonTcp.txPackets = tcp->txPackets;
        commonTcp.txRetransmits = tcp->txRetransmits;
        commonTcp.txRetransmitBytes = tcp->txRetransmitBytes;
        commonTcp.bufferedBytes = tcp->bufferedBytes;
        commonTcp.valid = true;
    }
    return formatHostMetricsJson(c, seconds, target, cpuPct, commonTcp.valid ? &commonTcp : nullptr);
}

} // namespace ur::win
