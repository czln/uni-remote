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
#include <condition_variable>
#include <cstdint>
#include <deque>
#include <memory>
#include <mutex>
#include <optional>
#include <thread>
#include <vector>

namespace ur::win {

class HostWin final {
public:
    explicit HostWin(LinkWin link);
    ~HostWin();

    HostWin(const HostWin &) = delete;
    HostWin &operator=(const HostWin &) = delete;

    void setSourceHz(double hz) noexcept;
    bool useLocalCursor() noexcept;
    bool useSingleSlotEncoder() noexcept;
    bool enableAudio() noexcept;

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
    std::atomic<unsigned> consecutiveCodecFailures_{0};
    std::atomic<bool> forceNextIdr_{true};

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
