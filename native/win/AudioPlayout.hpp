#pragma once

#include "MetricsCore.hpp"
#include "Packet.hpp"

#include <algorithm>
#include <array>
#include <atomic>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <cstring>

namespace ur::win::audio {

// One producer on the media receive thread and one consumer on the WASAPI
// render thread. Neither path allocates, locks, waits or calls an OS audio API.
class AudioPlayout final {
public:
    static constexpr uint32_t capacity = 16384;
    static constexpr uint32_t maxPacketFrames = maxAudioPayload / (sizeof(int16_t) * audioChannels);
    static constexpr uint32_t ramp = audioSampleRate / 200;           // 5 ms
    static constexpr uint32_t baseTarget = audioSampleRate * 18 / 1000;
    static constexpr uint32_t maxTarget = audioSampleRate * 30 / 1000;
    static constexpr uint32_t maxBacklog = audioSampleRate * 60 / 1000;
    static_assert(audioChannels == 2 && (capacity & (capacity - 1)) == 0);
    static_assert(maxPacketFrames <= capacity && maxTarget < maxBacklog);

    // Keep receiving metrics during device loss, without queuing old audio for
    // an endpoint that may not exist for several seconds.
    void push(const int16_t *pcm, uint32_t frames, bool discontinuity,
              bool accepting = true) noexcept {
        if (!pcm || !frames || frames > maxPacketFrames) return;
        packets_.fetch_add(1, std::memory_order_relaxed);
        if (!accepting) return;

        const uint64_t w = write_.load(std::memory_order_relaxed);
        const uint64_t r = read_.load(std::memory_order_acquire);
        if (w - r + frames > capacity) {
            overruns_.fetch_add(1, std::memory_order_relaxed);
            // Never overwrite the consumer's live samples. Mark all pending
            // data stale so a stalled endpoint cannot replay an old burst.
            boundary_.store(w, std::memory_order_release);
            return;
        }

        const uint32_t offset = static_cast<uint32_t>(w & (capacity - 1));
        const uint32_t first = std::min(frames, capacity - offset);
        std::memcpy(samples_.data() + offset * 2, pcm, first * 2 * sizeof(int16_t));
        if (first < frames) {
            std::memcpy(samples_.data(), pcm + first * 2, (frames - first) * 2 * sizeof(int16_t));
        }
        if (discontinuity) boundary_.store(w, std::memory_order_release);
        write_.store(w + frames, std::memory_order_release);
    }

    void setMuted(bool muted) noexcept { muted_.store(muted, std::memory_order_relaxed); }
    void setVolume(float gain) noexcept {
        if (std::isfinite(gain)) volume_.store(std::clamp(gain, 0.0f, 1.0f), std::memory_order_relaxed);
    }

    // Consumer only. A fresh device always starts from silence.
    void discard() noexcept {
        read_.store(write_.load(std::memory_order_acquire), std::memory_order_release);
        target_ = baseTarget;
        prime();
    }

    // Output is interleaved stereo IEEE Float32 at the source rate. Return
    // true when at least one output sample is nonzero. Muting still consumes
    // the stream so an unmute never replays audio from the muted period.
    bool render(float *out, uint32_t frames) noexcept {
        if (!out || !frames) return false;
        const uint64_t w = write_.load(std::memory_order_acquire);
        uint64_t r = read_.load(std::memory_order_relaxed);
        const uint64_t boundary = boundary_.load(std::memory_order_acquire);
        if (boundary > r && boundary <= w) {
            r = boundary;
            read_.store(r, std::memory_order_release);
            prime();
        }
        uint32_t available = static_cast<uint32_t>(w - r);
        if (priming_) {
            // A short final packet also gets a turn if its tail never arrives.
            if (available < target_ && (!available || waiting_ < maxTarget)) {
                waiting_ = available ? waiting_ + frames : 0;
                std::fill_n(out, static_cast<size_t>(frames) * 2, 0.0f);
                return false;
            }
            priming_ = false;
        }

        // Bound lag *after* this callback. A large request can consume more
        // than the entire 60 ms budget and must never cause a false underrun.
        if (available > frames && available - frames > maxBacklog) {
            available = frames + target_;
            r = w - available;
            overruns_.fetch_add(1, std::memory_order_relaxed);
            blendFrom_ = last_;
            blendLeft_ = ramp;
            resetDrift();
        }

        const float volume = muted_.load(std::memory_order_relaxed)
            ? 0.0f : volume_.load(std::memory_order_relaxed);
        const uint32_t count = std::min(available, frames);
        // Only interpolate if there is a full look-ahead sample at both ends.
        const bool resample = (step_ != 1.0 || phase_ != 0.0) &&
            static_cast<double>(available) >= phase_ + count * step_ + 2.0;
        if (!resample) phase_ = 0;
        bool audible = false;
        for (uint32_t i = 0; i < count; ++i) {
            const auto pos = index(r);
            const int16_t l = samples_[pos], h = samples_[pos + 1];
            if (std::abs(static_cast<int>(l)) > 1 || std::abs(static_cast<int>(h)) > 1) quiet_ = 0;
            else if (quiet_ < maxTarget) ++quiet_;
            float left = l, right = h;
            if (resample) {
                const auto next = index(r + 1);
                left += (samples_[next] - left) * static_cast<float>(phase_);
                right += (samples_[next + 1] - right) * static_cast<float>(phase_);
                phase_ += step_;
                const auto advance = static_cast<uint32_t>(phase_);
                r += advance;
                phase_ -= advance;
            } else {
                ++r;
            }
            constexpr float gainStep = 1.0f / ramp;
            gain_ += std::clamp(volume - gain_, -gainStep, gainStep);
            left *= gain_ / 32768.0f;
            right *= gain_ / 32768.0f;
            if (blendLeft_) {
                const float old = static_cast<float>(--blendLeft_) / ramp;
                left += (blendFrom_[0] - left) * old;
                right += (blendFrom_[1] - right) * old;
            }
            out[i * 2] = left;
            out[i * 2 + 1] = right;
            audible |= left != 0.0f || right != 0.0f;
        }
        if (count) last_ = {out[count * 2 - 2], out[count * 2 - 1]};
        read_.store(r, std::memory_order_release);
        if (count == frames) {
            trackDrift(frames, static_cast<uint32_t>(w - r));
            return audible;
        }

        // The host emits >=40 ms of zeros before gating idle audio. Only
        // underruns during a recent signal increase the jitter target.
        const auto fade = std::min(frames - count, ramp);
        for (uint32_t i = 0; i < fade; ++i) {
            const float scale = static_cast<float>(fade - 1 - i) / static_cast<float>(fade);
            const auto pos = (count + i) * 2;
            out[pos] = last_[0] * scale;
            out[pos + 1] = last_[1] * scale;
            audible |= out[pos] != 0.0f || out[pos + 1] != 0.0f;
        }
        std::fill(out + (count + fade) * 2, out + static_cast<size_t>(frames) * 2, 0.0f);
        if (quiet_ < maxTarget) {
            underruns_.fetch_add(1, std::memory_order_relaxed);
            target_ = std::min(maxTarget, target_ + ramp);
        }
        prime();
        return audible;
    }

    uint32_t buffered() const noexcept {
        const auto r = read_.load(std::memory_order_acquire);
        const auto w = write_.load(std::memory_order_acquire);
        return static_cast<uint32_t>(std::min<uint64_t>(capacity, w - r));
    }

    ViewerAudioMetrics sampleMetrics(double seconds, bool active) noexcept {
        ViewerAudioMetrics m{};
        m.enabled = true;
        m.active = active;
        const auto packets = packets_.exchange(0, std::memory_order_relaxed);
        if (seconds > 0 && std::isfinite(seconds)) m.rcvPps = static_cast<double>(packets) / seconds;
        if (active) m.bufMs = static_cast<double>(buffered()) * 1000.0 / audioSampleRate;
        m.underruns = underruns_.exchange(0, std::memory_order_relaxed);
        m.overruns = overruns_.exchange(0, std::memory_order_relaxed);
        return m;
    }

private:
    static size_t index(uint64_t position) noexcept {
        return static_cast<size_t>(position & (capacity - 1)) * 2;
    }

    void prime() noexcept {
        priming_ = true;
        quiet_ = maxTarget;
        waiting_ = stable_ = blendLeft_ = 0;
        last_ = {};
        gain_ = 0;
        resetDrift();
    }

    void resetDrift() noexcept {
        phase_ = 0;
        step_ = 1;
        fill_ = target_;
    }

    void trackDrift(uint32_t frames, uint32_t remaining) noexcept {
        // Smooth packet-sized bursts over half a second. Nudge by at most
        // 0.1% when the sender and renderer have slightly different clocks.
        const double alpha = std::min(1.0, static_cast<double>(frames) / (audioSampleRate / 2));
        fill_ += alpha * (remaining - fill_);
        const double error = fill_ - target_;
        if (error > audioFrameSamples) step_ = 1.001;
        else if (error < -static_cast<double>(audioFrameSamples)) step_ = 0.999;
        else if (std::abs(error) < audioFrameSamples / 4) step_ = 1;
        stable_ += frames;
        if (stable_ >= 5 * audioSampleRate) {
            stable_ = 0;
            target_ = std::max(baseTarget, target_ - audioSampleRate / 1000);
        }
    }

    std::array<int16_t, capacity * 2> samples_{};
    alignas(64) std::atomic<uint64_t> write_{0};
    std::atomic<uint64_t> boundary_{0};
    alignas(64) std::atomic<uint64_t> read_{0};
    std::atomic<uint64_t> packets_{0}, underruns_{0}, overruns_{0};
    std::atomic<float> volume_{1};
    std::atomic<bool> muted_{false};

    // Consumer-only state.
    bool priming_ = true;
    uint32_t waiting_ = 0, target_ = baseTarget, quiet_ = maxTarget, stable_ = 0;
    float gain_ = 0;
    std::array<float, 2> last_{}, blendFrom_{};
    uint32_t blendLeft_ = 0;
    double phase_ = 0, step_ = 1, fill_ = baseTarget;
};

} // namespace ur::win::audio
