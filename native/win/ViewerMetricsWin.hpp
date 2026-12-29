#pragma once

#include "InputHistory.hpp"
#include "MetricsCore.hpp"
#include "Packet.hpp"

#include <atomic>
#include <cstdint>
#include <deque>
#include <mutex>
#include <optional>
#include <string>
#include <utility>
#include <vector>

namespace ur::win {

// One instance per viewer session. Only durations and per-session ordinals
// are exported. The control connection supplies host statistics separately.
class ViewerMetricsWin final {
public:
    using Clock = uint64_t (*)() noexcept;
    explicit ViewerMetricsWin(StreamFormat format, Diagnostics mode = Diagnostics::desktop,
                              Clock clock = nullptr);

    void pong(const Packet &packet, uint64_t nowUs);
    void receive(const Packet &packet, uint64_t firstUs, uint64_t arrivalUs);
    void ackSent(uint64_t arrivalUs, uint64_t writtenUs);
    void decode(const Timing &timing, uint64_t firstUs);
    // Call once per new frame successfully presented. A redraw of the same
    // static texture, an occluded swap chain, or a failed Present is not a frame.
    void present(const Timing &timing, uint64_t whenUs);
    void skip();
    uint32_t input();
    uint32_t heartbeatMs() const noexcept;
    void setDisplaySync(bool enabled);
    void setHardwareDecoder(bool hardware);
    std::string report(const ViewerAudioMetrics *audio = nullptr);

private:
    struct Counts {
        uint64_t received = 0, decoded = 0, presented = 0, dropped = 0, bytes = 0;
        bool measuredAge = false;
        std::optional<uint64_t> previousPresentation;
        std::optional<uint64_t> maxRttUs;
        std::vector<double> assembly, ackWait, decode, processing, presentWait, render, transit;
    };
    struct Calibration {
        uint64_t at, rtt;
        int64_t offset;
        std::optional<uint64_t> adjusted(uint64_t hostUs) const noexcept;
    };
    struct Presentation {
        uint64_t at;
        std::optional<double> ageMs;
    };
    const Calibration *calibration(uint64_t now);

    const StreamFormat format_;
    const bool enabled_;
    const Clock now_;
    std::atomic<bool> sampling_{false};
    std::mutex mutex_;
    Counts counts_;
    std::deque<Calibration> clocks_;
    std::deque<std::pair<uint64_t, double>> rtts_;
    std::deque<Presentation> presentations_;
    InputHistory inputs_;
    CpuUsageTracker cpu_;
    uint64_t lastReport_, lastPresent_ = 0, frames_ = 0;
    uint32_t width_ = 0, height_ = 0;
    std::optional<bool> displaySync_, hardware_;
};

} // namespace ur::win
