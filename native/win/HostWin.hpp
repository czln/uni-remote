#pragma once
#include "AdaptiveRate.hpp"
#include "AdmissionPressure.hpp"
#include "AdmissionTiming.hpp"
#include "AudioWin.hpp"
#include "ByteCredit.hpp"
#include "CaptureRate.hpp"
#include "CaptureWin.hpp"
#include "ChannelWin.hpp"
#include "ColorConvertWin.hpp"
#include "ConfirmClock.hpp"
#include "EncoderWin.hpp"
#include "HevcBitstream.hpp"
#include "SourceSkip.hpp"
#include "StillFrame.hpp"

#include <atomic>
#include <cmath>
#include <condition_variable>
#include <cstdint>
#include <deque>
#include <memory>
#include <mutex>
#include <optional>
#include <thread>
#include <vector>

namespace ur::win {

// Shared capture-pacer configuration helper used by HostWin on initial setup
// and on DXGI AcquireResult::Reinitialized (takes captureHz by value so a
// moved-from local CaptureWin pointer can never be dereferenced).
inline void configureHostCapturePacer(
    CapturePacer &pacer, int targetFps, double captureHz, double fallbackSourceHz) noexcept {
    // Prefer exact rational refreshHz from QueryDisplayConfig (e.g. 119.88 Hz)
    // over Electron's integer-truncated displayFrequency (119 Hz). When the
    // display rate does not match targetFps (e.g. 30 FPS on 120 Hz or 60 FPS on
    // 144/165/240 Hz), fall back to CapturePacer::enable(fps, false) so DXGI
    // never floods unpaced frames.
    const double actualHz =
        (std::isfinite(captureHz) && captureHz > 0.0) ? captureHz : fallbackSourceHz;
    if (!pacer.configure(targetFps, actualHz, false) && targetFps > 0) {
        pacer.enable(static_cast<uint32_t>(targetFps), false);
    }
}

class HostWin final {
public:
    explicit HostWin(LinkWin link);
    ~HostWin();

    HostWin(const HostWin &) = delete;
    HostWin &operator=(const HostWin &) = delete;

    void setSourceHz(double hz) noexcept;
    bool useLocalCursor() noexcept;
    int pollCursor(uint64_t *seq, int32_t *meta, uint64_t *hash, uint8_t *rgba, int capacity) {
        return localCursor_ ? cursorSlot_.poll(seq, meta, hash, rgba, capacity) : -1;
    }
    bool useSingleSlotEncoder() noexcept;
    bool enableAudio() noexcept;
    bool enableHdr() noexcept;
    int32_t desktopState() const noexcept;

    void start();
    void stop();

private:
    struct QueuedWrite {
        Packet packet{};
        std::vector<uint8_t> payload;
        bool isVideo = false;
    };

    struct FeedbackEvent {
        enum class Type { Ack, Ping } type = Type::Ack;
        uint64_t nowUs = 0;
        std::optional<ConfirmClock::Entry> ackEntry;
        Packet pingPacket{};
    };

    void runCaptureLoop();
    void runEncodeOutLoop();
    void runFeedbackLoop();
    void runWriterLoop();
    void teardownPipeline();
    void enqueueWrite(QueuedWrite &&item);
    void pushFeedbackEvent(FeedbackEvent &&ev);
    void signalWake() noexcept;
    void applyPowerThrottling(bool enable) noexcept;

    LinkWin link_;
    std::atomic<bool> started_{false};
    std::atomic<bool> stopRequested_{false};
    bool timerPeriodActive_ = false;
    bool powerThrottlingActive_ = false;

    double sourceHz_ = 0.0;
    bool localCursor_ = false;
    CursorSlot cursorSlot_;
    bool singleSlot_ = false;
    bool adaptive_ = true;
    bool audioEnabled_ = false;

    std::unique_ptr<ByteCredit> byteCredit_;
    ConfirmClock confirm_;
    AdaptiveRate rate_;
    CapturePacer pacer_;
    SourceSkip sourceWait_;
    StillSource still_;
    AdmissionTiming<> admissionTiming_;
    AdmissionPressure admissionPressure_;

    std::atomic<uint64_t> encoded_{0};
    std::atomic<uint64_t> acked_{0};
    std::atomic<unsigned> codecDrops_{0};
    AsyncEncodeRecovery recovery_;
    std::atomic<bool> forceNextIdr_{true};
    std::atomic<int32_t> desktopState_{0};

    HANDLE wakeEvent_ = nullptr;

    std::mutex activeEncMu_;
    IEncoderWin *activeEncoder_ = nullptr;

    std::mutex threadLifecycleMu_;
    std::unique_ptr<CaptureWin> capture_;
    std::unique_ptr<ColorConvertWin> converter_;
    std::unique_ptr<IEncoderWin> encoder_;
    std::unique_ptr<AudioWin> audio_;

    std::mutex writeMu_;
    std::condition_variable writeCv_;
    std::deque<QueuedWrite> writeQueue_;

    std::mutex fbMu_;
    std::deque<FeedbackEvent> fbEvents_;

    std::thread captureThread_;
    std::thread encodeOutThread_;
    std::thread feedbackThread_;
    std::thread writerThread_;
};

} // namespace ur::win
