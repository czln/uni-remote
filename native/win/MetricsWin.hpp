#pragma once
#include "DirectTlsWin.hpp"
#include "MetricsCore.hpp"
#include "Packet.hpp"
#include "SourceSkip.hpp"
#include "TimeWin.hpp"

#include <atomic>
#include <cstdint>
#include <mutex>
#include <string>

namespace ur::win {

// C++20 Windows metrics collector producing the exact JSON schema expected by
// src/main/metrics.cjs and the macOS Metal viewer HUD.
class MetricsWin final {
public:
    explicit MetricsWin(StreamFormat format, Diagnostics diagnostics = Diagnostics::desktop)
        : mode_(diagnostics),
          format_(format),
          targetKbps_(format.kbps),
          lastReport_(enabled() ? nowUS() : 0) {}

    bool enabled() const noexcept { return mode_ == Diagnostics::desktop; }

    void capture(uint64_t display, uint64_t arrival, bool skipped, bool coalesced = false,
                 SkipCause cause = SkipCause::other);
    void encode(const Frame &frame);
    void sent(const Packet &packet, uint64_t whenUs);
    void acknowledged(uint64_t encodedUs, uint64_t ackUs);
    void targetRate(int kbps);
    void skip(SkipCause cause = SkipCause::other);

    void posted(uint32_t marker);
    uint64_t afterInput(uint64_t sourceTime);

    void enableAudio() noexcept;
    void setAudioActive(bool active) noexcept;
    void recordAudioSent() noexcept;
    void recordAudioDropped() noexcept;

    std::string reportHostJson(const TcpTelemetry *tcp = nullptr,
                               const HostAudioMetrics *hostAudioOverride = nullptr);

private:
    const Diagnostics mode_;
    const StreamFormat format_;
    std::mutex mutex_;
    HostCounts count_{};
    int targetKbps_ = 0;
    uint64_t lastReport_ = 0;
    InputMarkerRing marks_{};
    CpuUsageTracker cpu_{};
    std::atomic<bool> audioEnabled_{false};
    std::atomic<bool> audioActive_{false};
    std::atomic<uint64_t> audioSent_{0};
    std::atomic<uint64_t> audioDropped_{0};
};

} // namespace ur::win
