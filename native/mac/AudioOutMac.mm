#include "AudioOutMac.hpp"

#ifdef UR_DESKTOP_AUDIO

#import <AudioToolbox/AudioToolbox.h>

#include <algorithm>
#include <cmath>
#include <cstring>

namespace ur {
namespace {

constexpr float kInvInt16 = 1.0f / 32768.0f;
constexpr float kGainStep = 1.0f / static_cast<float>(AudioOutMac::kRampFrames);

void zeroBuffers(AudioBufferList *ioData) noexcept {
    if (!ioData) return;
    for (UInt32 b = 0; b < ioData->mNumberBuffers; ++b) {
        if (ioData->mBuffers[b].mData && ioData->mBuffers[b].mDataByteSize > 0) {
            std::memset(ioData->mBuffers[b].mData, 0, ioData->mBuffers[b].mDataByteSize);
        }
    }
}

OSStatus coreAudioRenderCallback(void *inRefCon,
                                 AudioUnitRenderActionFlags *ioActionFlags,
                                 const AudioTimeStamp *,
                                 UInt32,
                                 UInt32 inNumberFrames,
                                 AudioBufferList *ioData) noexcept {
    if (!ioData || inNumberFrames == 0) return noErr;
    auto *self = static_cast<AudioOutMac *>(inRefCon);
    if (!self) {
        zeroBuffers(ioData);
        if (ioActionFlags) *ioActionFlags |= kAudioUnitRenderAction_OutputIsSilence;
        return noErr;
    }

    const size_t needBytes = static_cast<size_t>(inNumberFrames) * sizeof(float);
    if (ioData->mNumberBuffers >= 2 &&
        ioData->mBuffers[0].mData && ioData->mBuffers[1].mData &&
        ioData->mBuffers[0].mDataByteSize >= needBytes &&
        ioData->mBuffers[1].mDataByteSize >= needBytes) {
        auto *outL = static_cast<float *>(ioData->mBuffers[0].mData);
        auto *outR = static_cast<float *>(ioData->mBuffers[1].mData);
        const bool silent = self->renderFrames(outL, outR, inNumberFrames);
        for (UInt32 b = 2; b < ioData->mNumberBuffers; ++b) {
            if (ioData->mBuffers[b].mData && ioData->mBuffers[b].mDataByteSize > 0) {
                std::memset(ioData->mBuffers[b].mData, 0, ioData->mBuffers[b].mDataByteSize);
            }
        }
        if (silent && ioActionFlags) {
            *ioActionFlags |= kAudioUnitRenderAction_OutputIsSilence;
        }
        return noErr;
    }

    zeroBuffers(ioData);
    if (ioActionFlags) *ioActionFlags |= kAudioUnitRenderAction_OutputIsSilence;
    return noErr;
}

} // namespace

AudioOutMac::~AudioOutMac() {
    stop();
}

bool AudioOutMac::start() {
    std::lock_guard<std::mutex> lock(ctrlMu_);
    if (stopped_.load(std::memory_order_acquire)) return false;
    if (unit_) return active_.load(std::memory_order_acquire);

    AudioComponentDescription desc{};
    desc.componentType = kAudioUnitType_Output;
    desc.componentSubType = kAudioUnitSubType_DefaultOutput;
    desc.componentManufacturer = kAudioUnitManufacturer_Apple;

    AudioComponent comp = AudioComponentFindNext(nullptr, &desc);
    if (!comp) return false;

    AudioComponentInstance unit = nullptr;
    if (AudioComponentInstanceNew(comp, &unit) != noErr || !unit) return false;

    // 48 kHz stereo Float32 non-interleaved input into DefaultOutput AUConverter.
    // Leave kAudioUnitProperty_MaximumFramesPerSlice at CoreAudio default (4096)
    // and never touch global HAL buffer size so AirPods / Bluetooth headsets work cleanly.
    AudioStreamBasicDescription asbd{};
    asbd.mSampleRate = static_cast<Float64>(kSampleRate);
    asbd.mFormatID = kAudioFormatLinearPCM;
    asbd.mFormatFlags = kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked |
                        kAudioFormatFlagIsNonInterleaved;
    asbd.mBitsPerChannel = 32;
    asbd.mChannelsPerFrame = kChannels;
    asbd.mFramesPerPacket = 1;
    asbd.mBytesPerFrame = sizeof(float);
    asbd.mBytesPerPacket = sizeof(float);

    if (AudioUnitSetProperty(unit, kAudioUnitProperty_StreamFormat,
                             kAudioUnitScope_Input, 0, &asbd, sizeof(asbd)) != noErr) {
        AudioComponentInstanceDispose(unit);
        return false;
    }

    AURenderCallbackStruct cb{};
    cb.inputProc = &coreAudioRenderCallback;
    cb.inputProcRefCon = this;
    if (AudioUnitSetProperty(unit, kAudioUnitProperty_SetRenderCallback,
                             kAudioUnitScope_Input, 0, &cb, sizeof(cb)) != noErr) {
        AudioComponentInstanceDispose(unit);
        return false;
    }

    if (AudioUnitInitialize(unit) != noErr) {
        AudioComponentInstanceDispose(unit);
        return false;
    }

    if (AudioOutputUnitStart(unit) != noErr) {
        AudioUnitUninitialize(unit);
        AudioComponentInstanceDispose(unit);
        return false;
    }

    if (stopped_.load(std::memory_order_acquire)) {
        AudioOutputUnitStop(unit);
        AudioUnitUninitialize(unit);
        AudioComponentInstanceDispose(unit);
        return false;
    }

    unit_ = unit;
    active_.store(true, std::memory_order_release);
    return true;
}

void AudioOutMac::stop() {
    stopped_.store(true, std::memory_order_release);
    active_.store(false, std::memory_order_release);
    std::lock_guard<std::mutex> lock(ctrlMu_);
    auto unit = static_cast<AudioComponentInstance>(unit_);
    unit_ = nullptr;
    if (unit) {
        AudioOutputUnitStop(unit); // Synchronous barrier: no RT callback running after return.
        AudioUnitUninitialize(unit);
        AudioComponentInstanceDispose(unit);
    }
    bufFrames_.store(0, std::memory_order_relaxed);
}

void AudioOutMac::push(const int16_t *pcm, uint32_t numFrames, bool /*discontinuity*/) noexcept {
    if (stopped_.load(std::memory_order_acquire) || !pcm || numFrames == 0) return;
    packetsReceived_.fetch_add(1, std::memory_order_relaxed);

    const uint64_t w = writePos_.load(std::memory_order_relaxed);
    const uint64_t r = readPos_.load(std::memory_order_acquire);
    const uint64_t used = w >= r ? (w - r) : kRingCapacity;

    // Strict SPSC ownership: producer NEVER mutates readPos_. Drop only if the
    // entire 341 ms ring is saturated (e.g. OS sleep or halted audio device).
    if (used + numFrames > kRingCapacity) {
        producerOverruns_.fetch_add(1, std::memory_order_relaxed);
        return;
    }

    const uint32_t writeIdx = static_cast<uint32_t>(w & kRingMask);
    const uint32_t first = std::min(numFrames, kRingCapacity - writeIdx);
    std::memcpy(&ring_[static_cast<size_t>(writeIdx) * kChannels],
                pcm,
                static_cast<size_t>(first) * kChannels * sizeof(int16_t));
    if (numFrames > first) {
        const uint32_t second = numFrames - first;
        std::memcpy(ring_.data(),
                    pcm + static_cast<size_t>(first) * kChannels,
                    static_cast<size_t>(second) * kChannels * sizeof(int16_t));
    }

    writePos_.store(w + numFrames, std::memory_order_release);
}

void AudioOutMac::setMuted(bool muted) noexcept {
    muted_.store(muted, std::memory_order_release);
}

void AudioOutMac::setVolume(float volume) noexcept {
    if (!std::isfinite(volume)) return;
    const float clamped = std::clamp(volume, 0.0f, 1.0f);
    volume_.store(clamped, std::memory_order_release);
}

bool AudioOutMac::renderFrames(float *outL, float *outR, uint32_t numFrames) noexcept {
    if (!outL || !outR || numFrames == 0) return true;

    if (stopped_.load(std::memory_order_acquire)) {
        std::memset(outL, 0, static_cast<size_t>(numFrames) * sizeof(float));
        std::memset(outR, 0, static_cast<size_t>(numFrames) * sizeof(float));
        return true;
    }

    const bool muted = muted_.load(std::memory_order_acquire);
    const float targetGain = muted ? 0.0f : volume_.load(std::memory_order_acquire);

    const uint64_t w = writePos_.load(std::memory_order_acquire);
    uint64_t r = readPos_.load(std::memory_order_relaxed);
    uint64_t avail = (w >= r) ? (w - r) : 0ULL;
    bufFrames_.store(static_cast<uint32_t>(std::min<uint64_t>(avail, kRingCapacity)),
                     std::memory_order_relaxed);

    // A CoreAudio slice can itself exceed the 60 ms queue limit. Only trim
    // excess audio beyond this slice, leaving the adaptive reserve for jitter.
    const uint64_t backlog = avail > numFrames ? avail - numFrames : 0;
    const uint64_t drop = backlog >= kMaxBufferFrames ? backlog - targetFrames_ : 0;
    if (state_ == State::priming) {
        if (avail < targetFrames_) {
            std::memset(outL, 0, static_cast<size_t>(numFrames) * sizeof(float));
            std::memset(outR, 0, static_cast<size_t>(numFrames) * sizeof(float));
            // Safe to jump userGain_ directly while silent so talkspurt onset has exact gain.
            userGain_ = targetGain;
            lastOutL_ = 0.0f;
            lastOutR_ = 0.0f;
            return true;
        }
        // While silent we can discard the excess before fading in.
        if (drop) {
            r += drop;
            avail -= drop;
            consumerOverruns_.fetch_add(1, std::memory_order_relaxed);
        }
        state_ = State::playing;
        fadeInRemaining_ = kRampFrames;
        xfadeRemaining_ = 0;
        xfadePos_ = 0;
        cleanFrames_ = 0;
        fillEwma_ = static_cast<double>(avail);
        driftHighFrames_ = 0;
        driftLowFrames_ = 0;
        driftDir_ = 0;
        fracPos_ = 0.0;
    } else if (drop && xfadeRemaining_ == 0) {
        // During playback preserve the next 5 ms for a smooth crossfade.
        for (uint32_t i = 0; i < kRampFrames; ++i) {
            const size_t slot = static_cast<size_t>((r + i) & kRingMask) * kChannels;
            xfadeOldBuf_[static_cast<size_t>(i) * kChannels] = ring_[slot];
            xfadeOldBuf_[static_cast<size_t>(i) * kChannels + 1u] = ring_[slot + 1u];
        }
        r += drop;
        avail -= drop;
        xfadePos_ = 0;
        xfadeRemaining_ = kRampFrames;
        fracPos_ = 0.0;
        driftDir_ = 0;
        driftHighFrames_ = 0;
        driftLowFrames_ = 0;
        fillEwma_ = static_cast<double>(avail);
        consumerOverruns_.fetch_add(1, std::memory_order_relaxed);
    }

    double step = 1.0;
    if (driftDir_ > 0) step = 1.0 + kDriftRateDelta;
    else if (driftDir_ < 0) step = 1.0 - kDriftRateDelta;

    bool useFractional = (driftDir_ != 0) || (fracPos_ > 0.0);
    if (useFractional) {
        const uint64_t maxNeed =
            static_cast<uint64_t>(std::ceil(fracPos_ + static_cast<double>(numFrames) * step)) + 2ULL;
        if (avail < maxNeed) {
            // Near buffer floor: revert cleanly to exact 1:1 stepping.
            driftDir_ = 0;
            fracPos_ = 0.0;
            step = 1.0;
            useFractional = false;
        }
    }

    const auto stepUserGain = [&]() noexcept -> float {
        if (userGain_ < targetGain) {
            userGain_ = std::min(targetGain, userGain_ + kGainStep);
        } else if (userGain_ > targetGain) {
            userGain_ = std::max(targetGain, userGain_ - kGainStep);
        }
        return userGain_;
    };

    const auto applyXfadeAndFadeIn = [&](float &sL, float &sR) noexcept {
        if (xfadeRemaining_ > 0) {
            const float oldL = static_cast<float>(xfadeOldBuf_[static_cast<size_t>(xfadePos_) * kChannels]) * kInvInt16;
            const float oldR = static_cast<float>(xfadeOldBuf_[static_cast<size_t>(xfadePos_) * kChannels + 1u]) * kInvInt16;
            const float t = static_cast<float>(xfadePos_) / static_cast<float>(kRampFrames);
            sL = oldL * (1.0f - t) + sL * t;
            sR = oldR * (1.0f - t) + sR * t;
            ++xfadePos_;
            --xfadeRemaining_;
        }
        if (fadeInRemaining_ > 0) {
            const float edge = static_cast<float>(kRampFrames - fadeInRemaining_) /
                               static_cast<float>(kRampFrames);
            --fadeInRemaining_;
            sL *= edge;
            sR *= edge;
        }
    };

    if (avail >= numFrames) {
        bool allZero = true;
        for (uint32_t i = 0; i < numFrames; ++i) {
            float sL = 0.0f;
            float sR = 0.0f;
            if (!useFractional) {
                int16_t il = 0, ir = 0;
                readInt16Sample(r++, il, ir);
                updatePeak(il, ir);
                sL = static_cast<float>(il) * kInvInt16;
                sR = static_cast<float>(ir) * kInvInt16;
            } else {
                int16_t l0 = 0, r0 = 0, l1 = 0, r1 = 0;
                readInt16Sample(r, l0, r0);
                readInt16Sample(r + 1ULL, l1, r1);
                updatePeak(l0, r0);
                const float f = static_cast<float>(fracPos_);
                sL = (static_cast<float>(l0) * (1.0f - f) + static_cast<float>(l1) * f) * kInvInt16;
                sR = (static_cast<float>(r0) * (1.0f - f) + static_cast<float>(r1) * f) * kInvInt16;
                fracPos_ += step;
                const uint64_t whole = static_cast<uint64_t>(fracPos_);
                r += whole;
                fracPos_ -= static_cast<double>(whole);
            }

            applyXfadeAndFadeIn(sL, sR);
            const float g = stepUserGain();
            const float oL = sL * g;
            const float oR = sR * g;
            outL[i] = oL;
            outR[i] = oR;
            if (oL != 0.0f || oR != 0.0f) allZero = false;
        }

        if (driftDir_ == 0 && fracPos_ > 0.0) {
            if (fracPos_ < 0.002) {
                fracPos_ = 0.0;
            } else if (fracPos_ > 0.998 && r < w) {
                ++r;
                fracPos_ = 0.0;
            }
        }

        lastOutL_ = outL[numFrames - 1u];
        lastOutR_ = outR[numFrames - 1u];
        readPos_.store(r, std::memory_order_release);

        const uint64_t rem = (w >= r) ? (w - r) : 0ULL;
        bufFrames_.store(static_cast<uint32_t>(std::min<uint64_t>(rem, kRingCapacity)),
                         std::memory_order_relaxed);

        // Gradually decay adaptive target back toward base after sustained clean playback.
        cleanFrames_ += numFrames;
        if (cleanFrames_ >= kDecayIntervalFrames) {
            cleanFrames_ = 0;
            if (targetFrames_ > kBaseTargetFrames) {
                targetFrames_ = std::max(kBaseTargetFrames, targetFrames_ - kDecayStepFrames);
            }
        }

        // Gentle +/-0.1% clock-drift detector (~0.5 s EWMA, 2 s sustain threshold).
        const double alpha = std::min(1.0, static_cast<double>(numFrames) / 24000.0);
        fillEwma_ = fillEwma_ * (1.0 - alpha) + static_cast<double>(rem) * alpha;
        const double tgt = static_cast<double>(targetFrames_);
        if (fillEwma_ > tgt + kDriftThresholdFrames) {
            driftHighFrames_ += numFrames;
            driftLowFrames_ = 0;
            if (driftHighFrames_ >= kDriftSustainFrames) driftDir_ = +1;
        } else if (fillEwma_ < std::max(96.0, tgt - kDriftThresholdFrames)) {
            driftLowFrames_ += numFrames;
            driftHighFrames_ = 0;
            if (driftLowFrames_ >= kDriftSustainFrames) driftDir_ = -1;
        } else {
            driftHighFrames_ = 0;
            driftLowFrames_ = 0;
            if ((driftDir_ > 0 && fillEwma_ <= tgt + kDriftHysteresisFrames) ||
                (driftDir_ < 0 && fillEwma_ >= tgt - kDriftHysteresisFrames)) {
                driftDir_ = 0;
            }
        }

        return allZero;
    }

    // Underrun or host silence-gap end (avail < numFrames):
    // Ramp smoothly down to 0.0f so there is never an audible click or DC step.
    driftDir_ = 0;
    fracPos_ = 0.0;
    driftHighFrames_ = 0;
    driftLowFrames_ = 0;

    bool allZero = true;
    if (avail > 0) {
        const uint32_t count = static_cast<uint32_t>(avail);
        const uint32_t fadeLen = std::min(count, kRampFrames);
        const uint32_t fadeStart = count - fadeLen;
        for (uint32_t i = 0; i < count; ++i) {
            int16_t il = 0, ir = 0;
            readInt16Sample(r++, il, ir);
            updatePeak(il, ir);
            float sL = static_cast<float>(il) * kInvInt16;
            float sR = static_cast<float>(ir) * kInvInt16;
            applyXfadeAndFadeIn(sL, sR);
            if (i >= fadeStart) {
                const float fadeOut = static_cast<float>(count - 1u - i) /
                                      static_cast<float>(fadeLen);
                sL *= fadeOut;
                sR *= fadeOut;
            }
            const float g = stepUserGain();
            const float oL = sL * g;
            const float oR = sR * g;
            outL[i] = oL;
            outR[i] = oR;
            if (oL != 0.0f || oR != 0.0f) allZero = false;
        }
        if (count < numFrames) {
            const size_t tail = static_cast<size_t>(numFrames - count) * sizeof(float);
            std::memset(outL + count, 0, tail);
            std::memset(outR + count, 0, tail);
        }
        readPos_.store(r, std::memory_order_release);
    } else {
        // 0 frames available: decay last rendered sample smoothly to 0.0f.
        const uint32_t decayLen = std::min(numFrames, kRampFrames);
        const bool hadSignal = (lastOutL_ != 0.0f || lastOutR_ != 0.0f);
        if (hadSignal) {
            for (uint32_t i = 0; i < decayLen; ++i) {
                const float decay = static_cast<float>(decayLen - 1u - i) /
                                    static_cast<float>(decayLen);
                const float oL = lastOutL_ * decay;
                const float oR = lastOutR_ * decay;
                outL[i] = oL;
                outR[i] = oR;
                if (oL != 0.0f || oR != 0.0f) allZero = false;
            }
            if (decayLen < numFrames) {
                const size_t tail = static_cast<size_t>(numFrames - decayLen) * sizeof(float);
                std::memset(outL + decayLen, 0, tail);
                std::memset(outR + decayLen, 0, tail);
            }
        } else {
            std::memset(outL, 0, static_cast<size_t>(numFrames) * sizeof(float));
            std::memset(outR, 0, static_cast<size_t>(numFrames) * sizeof(float));
        }
    }

    lastOutL_ = 0.0f;
    lastOutR_ = 0.0f;
    xfadeRemaining_ = 0;
    xfadePos_ = 0;
    fadeInRemaining_ = 0;

    // Silent-gap discrimination: host sends 200 ms of trailing silence (<= 1 LSB)
    // before gating, so recentPeak <= 1 means a deliberate silence gap rather than
    // a network/playback underrun. Do NOT count underrun or inflate targetFrames_.
    const int32_t recentPeak = std::max(peakCur_, peakPrev_);
    if (recentPeak > 1) {
        underruns_.fetch_add(1, std::memory_order_relaxed);
        targetFrames_ = std::min(kMaxTargetFrames, targetFrames_ + kUnderrunBumpFrames);
    }

    peakCur_ = 0;
    peakPrev_ = 0;
    peakFrames_ = 0;
    cleanFrames_ = 0;
    state_ = State::priming;
    bufFrames_.store(0, std::memory_order_relaxed);
    return allZero;
}

ViewerAudioMetrics AudioOutMac::sampleMetrics(double intervalSec) {
    std::lock_guard<std::mutex> lock(statsMu_);
    const uint64_t curPackets = packetsReceived_.load(std::memory_order_relaxed);
    const uint64_t curUnderruns = underruns_.load(std::memory_order_relaxed);
    const uint64_t curOverruns = consumerOverruns_.load(std::memory_order_relaxed) +
                                 producerOverruns_.load(std::memory_order_relaxed);
    const uint64_t dPackets = curPackets - prevPackets_;
    const uint64_t dUnderruns = curUnderruns - prevUnderruns_;
    const uint64_t dOverruns = curOverruns - prevOverruns_;
    prevPackets_ = curPackets;
    prevUnderruns_ = curUnderruns;
    prevOverruns_ = curOverruns;

    const bool isStopped = stopped_.load(std::memory_order_acquire);
    const bool isActive = !isStopped && active_.load(std::memory_order_acquire);

    ViewerAudioMetrics m{};
    m.enabled = true;
    m.active = isActive;
    m.rcvPps = (intervalSec > 0.0) ? (static_cast<double>(dPackets) / intervalSec) : 0.0;
    m.bufMs = isStopped ? 0.0
                        : (static_cast<double>(bufFrames_.load(std::memory_order_relaxed)) *
                           1000.0 / static_cast<double>(kSampleRate));
    m.underruns = dUnderruns;
    m.overruns = dOverruns;
    return m;
}

} // namespace ur

#endif // UR_DESKTOP_AUDIO
