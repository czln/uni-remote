#pragma once

#if !defined(UR_SYSTEM_LOGIN_ONLY) && !defined(UR_FIXTURE) && !defined(UR_WINDOW_FIXTURE) && \
    !defined(UR_COMPARE) && !defined(UR_RENDER_COMPARE) && !defined(UR_LAN_RECEIVER) && \
    !defined(UR_STILL_CPU)
#ifndef UR_DESKTOP_AUDIO
#define UR_DESKTOP_AUDIO
#endif
#endif

#ifdef UR_DESKTOP_AUDIO

#include "../common/MetricsCore.hpp"
#include "../common/Packet.hpp"

#include <array>
#include <atomic>
#include <cstdint>
#include <mutex>

namespace ur {

// Lock-free CoreAudio viewer audio renderer.
// Producer (Decoder::run) pushes 48 kHz stereo Int16 frames via push();
// Consumer (CoreAudio RT render callback or CPU test via renderFrames())
// drains into Float32 non-interleaved stereo with zero locks, zero ObjC,
// and zero allocations on the real-time audio thread.
class AudioOutMac final {
public:
    static constexpr uint32_t kSampleRate = audioSampleRate;     // 48000 Hz
    static constexpr uint32_t kChannels = audioChannels;         // 2 (stereo)
    static constexpr uint32_t kRingCapacity = 16384u;            // ~341.3 ms @ 48 kHz (power of 2)
    static constexpr uint32_t kRingMask = kRingCapacity - 1u;
    static constexpr uint32_t kBaseTargetFrames = 864u;          // 18.0 ms initial adaptive target
    static constexpr uint32_t kMaxTargetFrames = 1440u;          // 30.0 ms adaptive target ceiling
    static constexpr uint32_t kMaxBufferFrames = 2880u;          // 60.0 ms hard overrun clamp
    static constexpr uint32_t kRampFrames = 240u;                // 5.0 ms fade / crossfade / gain ramp
    static constexpr uint32_t kUnderrunBumpFrames = 240u;        // +5.0 ms on real active underrun
    static constexpr uint32_t kDecayStepFrames = 48u;            // -1.0 ms per 5 s clean playback
    static constexpr uint64_t kDecayIntervalFrames = 240000ULL;  // 5.0 s @ 48 kHz
    static constexpr uint32_t kPeakWindowFrames = 720u;          // 15 ms per rolling peak half-window (30 ms total; clears within Windows 40 ms & macOS 200 ms silence tails)
    static constexpr double kDriftThresholdFrames = 480.0;       // 10.0 ms sustained drift trigger
    static constexpr double kDriftHysteresisFrames = 96.0;       // 2.0 ms drift release hysteresis
    static constexpr uint64_t kDriftSustainFrames = 96000ULL;    // 2.0 s @ 48 kHz
    static constexpr double kDriftRateDelta = 0.001;             // +/-0.1% gentle clock-drift nudge

    static_assert((kRingCapacity & (kRingCapacity - 1u)) == 0, "Ring capacity must be power of two");
    static_assert(kBaseTargetFrames > kRampFrames && kMaxBufferFrames > kMaxTargetFrames);

    AudioOutMac() noexcept = default;
    ~AudioOutMac();

    AudioOutMac(const AudioOutMac &) = delete;
    AudioOutMac &operator=(const AudioOutMac &) = delete;

    // Starts the CoreAudio DefaultOutput unit. Fail-soft: returns false and
    // leaves active=false if no output device is available (never fails video).
    bool start();

    // Synchronous teardown barrier: stops CoreAudio callback, uninitializes
    // and disposes the AudioUnit. Safe to call multiple times from any thread.
    void stop();

    // Producer-only (Decoder::run): wait-free push of interleaved stereo Int16 PCM.
    void push(const int16_t *pcm, uint32_t numFrames, bool discontinuity = false) noexcept;

    // Lock-free runtime mute and volume controls (5 ms smooth ramp in RT callback).
    void setMuted(bool muted) noexcept;
    void setVolume(float volume) noexcept;

    // Consumer-only (CoreAudio RT callback, or deterministic CPU unit tests):
    // renders numFrames into non-interleaved Float32 outL/outR.
    // Returns true if the rendered output is completely silent (all 0.0f).
    bool renderFrames(float *outL, float *outR, uint32_t numFrames) noexcept;

    // Control-plane metrics snapshot (computes per-interval pps & underrun/overrun deltas).
    ViewerAudioMetrics sampleMetrics(double intervalSec);

    // Inspection accessors for CPU unit tests (safe to read when consumer is idle).
    uint32_t targetFramesForTest() const noexcept { return targetFrames_; }
    uint32_t bufferedFrames() const noexcept {
        const uint64_t w = writePos_.load(std::memory_order_acquire);
        const uint64_t r = readPos_.load(std::memory_order_acquire);
        return static_cast<uint32_t>(w >= r ? (w - r) : 0ULL);
    }
    bool isPrimingForTest() const noexcept { return state_ == State::priming; }
    int driftDirForTest() const noexcept { return driftDir_; }
    uint64_t totalUnderrunsForTest() const noexcept { return underruns_.load(std::memory_order_relaxed); }
    uint64_t totalOverrunsForTest() const noexcept {
        return consumerOverruns_.load(std::memory_order_relaxed) +
               producerOverruns_.load(std::memory_order_relaxed);
    }

private:
    enum class State : uint8_t { priming = 0, playing = 1 };

    void readInt16Sample(uint64_t idx, int16_t &l, int16_t &r) const noexcept {
        const size_t slot = static_cast<size_t>(idx & kRingMask) * 2u;
        l = ring_[slot];
        r = ring_[slot + 1u];
    }

    void updatePeak(int16_t l, int16_t r) noexcept {
        const int32_t al = l < 0 ? -static_cast<int32_t>(l) : static_cast<int32_t>(l);
        const int32_t ar = r < 0 ? -static_cast<int32_t>(r) : static_cast<int32_t>(r);
        const int32_t p = al > ar ? al : ar;
        if (p > peakCur_) peakCur_ = p;
        if (++peakFrames_ >= kPeakWindowFrames) {
            peakPrev_ = peakCur_;
            peakCur_ = 0;
            peakFrames_ = 0;
        }
    }

    // SPSC ring storage (64 KiB, stereo interleaved Int16 pairs).
    std::array<int16_t, kRingCapacity * kChannels> ring_{};
    alignas(64) std::atomic<uint64_t> writePos_{0};
    alignas(64) std::atomic<uint64_t> readPos_{0};

    // Lock-free control parameters read by RT consumer.
    std::atomic<bool> stopped_{false};
    std::atomic<bool> active_{false};
    std::atomic<bool> muted_{false};
    std::atomic<float> volume_{1.0f};

    // Lock-free telemetry counters (producer/consumer monotonic -> delta in sampleMetrics).
    std::atomic<uint64_t> packetsReceived_{0};
    std::atomic<uint64_t> underruns_{0};
    std::atomic<uint64_t> consumerOverruns_{0};
    std::atomic<uint64_t> producerOverruns_{0};
    std::atomic<uint32_t> bufFrames_{0};

    // Consumer-local DSP state (touched ONLY by RT callback / renderFrames).
    State state_ = State::priming;
    uint32_t targetFrames_ = kBaseTargetFrames;
    uint64_t cleanFrames_ = 0;
    uint32_t fadeInRemaining_ = 0;
    float userGain_ = 1.0f;
    float lastOutL_ = 0.0f;
    float lastOutR_ = 0.0f;
    int32_t peakCur_ = 0;
    int32_t peakPrev_ = 0;
    uint32_t peakFrames_ = 0;

    std::array<int16_t, kRampFrames * kChannels> xfadeOldBuf_{};
    uint32_t xfadePos_ = 0;
    uint32_t xfadeRemaining_ = 0;

    double fillEwma_ = static_cast<double>(kBaseTargetFrames);
    uint64_t driftHighFrames_ = 0;
    uint64_t driftLowFrames_ = 0;
    int driftDir_ = 0; // -1 = 0.999x, 0 = 1.000x, +1 = 1.001x
    double fracPos_ = 0.0;

    // Control-plane only (NEVER locked by RT audio thread or push()).
    std::mutex ctrlMu_;
    void *unit_ = nullptr; // AudioComponentInstance

    std::mutex statsMu_;
    uint64_t prevPackets_ = 0;
    uint64_t prevUnderruns_ = 0;
    uint64_t prevOverruns_ = 0;
};

} // namespace ur

#endif // UR_DESKTOP_AUDIO
