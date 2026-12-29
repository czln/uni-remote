#pragma once

#include "AudioPlayout.hpp"

#include <atomic>
#include <mutex>
#include <thread>

namespace ur::win {

// A single desktop viewer owns one output for its lifetime. No endpoint
// operations or COM work run on the media receive thread or in Electron.
class AudioOutWin final {
public:
    AudioOutWin() noexcept = default;
    ~AudioOutWin();
    AudioOutWin(const AudioOutWin &) = delete;
    AudioOutWin &operator=(const AudioOutWin &) = delete;

    // A true result means the worker was launched. The actual device state
    // is reported asynchronously by sampleMetrics(). A stop is terminal.
    bool start() noexcept;
    void stop() noexcept;
    void push(const int16_t *pcm, uint32_t frames, bool discontinuity = false) noexcept {
        if (!stopped_.load(std::memory_order_acquire)) {
            queue_.push(pcm, frames, discontinuity, accepting_.load(std::memory_order_acquire));
        }
    }
    void setMuted(bool muted) noexcept { queue_.setMuted(muted); }
    void setVolume(float volume) noexcept { queue_.setVolume(volume); }
    ViewerAudioMetrics sampleMetrics(double intervalSec) noexcept {
        return queue_.sampleMetrics(intervalSec, active_.load(std::memory_order_acquire));
    }

private:
    void run() noexcept;
    audio::AudioPlayout queue_;
    std::atomic<bool> stopped_{false}, active_{false}, accepting_{false};
    std::mutex lifecycle_;
    std::thread worker_;
    void *stopEvent_ = nullptr; // HANDLE; closed only after the worker joins
};

} // namespace ur::win
