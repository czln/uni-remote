#pragma once
#include "DirectTls.hpp"
#include "MetricsCore.hpp"
#include "Packet.hpp"
#ifdef _WIN32
#include "ChannelWin.hpp"
#endif

#include <algorithm>
#include <array>
#include <atomic>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <memory>
#include <thread>
#include <vector>

namespace ur::win {

namespace audio {

inline constexpr uint64_t kAudioPacketDurationUs = 10000ULL; // 480 frames @ 48 kHz
inline constexpr size_t kAudioPacketSamples =
    static_cast<size_t>(ur::audioFrameSamples) * static_cast<size_t>(ur::audioChannels);
inline constexpr uint64_t kMaxAudioTimestampSkewUs = 500000ULL; // +/-500 ms QPC sanity bound
inline constexpr uint32_t kActiveSilenceTrailPackets = 20u;     // 200 ms trailing silence
inline constexpr uint32_t kIdleFlushZeroPackets = 4u;           // 40 ms idle-suspension tail
inline constexpr uint32_t kIdleActiveTimeoutMs = 25u;
inline constexpr uint32_t kIdleSilentTimeoutMs = 500u;
inline constexpr int32_t kSilencePeakThreshold = 1;             // quiet iff maxAbs <= 1
inline constexpr float kInvSqrt2 = 0.7071067811865475244f;      // -3 dB ITU-R BS.775 downmix
inline constexpr uint32_t kMaxInputChannels = 16u;
inline constexpr uint32_t kMinInputSampleRate = 8000u;
inline constexpr uint32_t kMaxInputSampleRate = 384000u;

// Standard Windows ksmedia.h speaker position bitmask constants.
inline constexpr uint32_t kSpeakerFrontLeft = 0x00000001u;
inline constexpr uint32_t kSpeakerFrontRight = 0x00000002u;
inline constexpr uint32_t kSpeakerFrontCenter = 0x00000004u;
inline constexpr uint32_t kSpeakerLowFrequency = 0x00000008u;
inline constexpr uint32_t kSpeakerBackLeft = 0x00000010u;
inline constexpr uint32_t kSpeakerBackRight = 0x00000020u;
inline constexpr uint32_t kSpeakerFrontLeftOfCenter = 0x00000040u;
inline constexpr uint32_t kSpeakerFrontRightOfCenter = 0x00000080u;
inline constexpr uint32_t kSpeakerBackCenter = 0x00000100u;
inline constexpr uint32_t kSpeakerSideLeft = 0x00000200u;
inline constexpr uint32_t kSpeakerSideRight = 0x00000400u;
inline constexpr uint32_t kSpeakerTopCenter = 0x00000800u;
inline constexpr uint32_t kSpeakerTopFrontLeft = 0x00001000u;
inline constexpr uint32_t kSpeakerTopFrontCenter = 0x00002000u;
inline constexpr uint32_t kSpeakerTopFrontRight = 0x00004000u;
inline constexpr uint32_t kSpeakerTopBackLeft = 0x00008000u;
inline constexpr uint32_t kSpeakerTopBackCenter = 0x00010000u;
inline constexpr uint32_t kSpeakerTopBackRight = 0x00020000u;
inline constexpr uint32_t kKnownSpeakerMask = 0x0003FFFFu;

enum class AudioSampleFormat : uint8_t {
    Unknown = 0,
    Int16,
    Int24,
    Int32,
    Float32
};

inline constexpr uint32_t sampleByteWidth(AudioSampleFormat fmt) noexcept {
    switch (fmt) {
        case AudioSampleFormat::Int16:   return 2u;
        case AudioSampleFormat::Int24:   return 3u;
        case AudioSampleFormat::Int32:   return 4u;
        case AudioSampleFormat::Float32: return 4u;
        case AudioSampleFormat::Unknown: return 0u;
    }
    return 0u;
}

struct PcmInputFormat {
    AudioSampleFormat sampleFormat = AudioSampleFormat::Unknown;
    uint32_t sampleRate = 0;
    uint32_t channels = 0;
    uint32_t channelMask = 0;
    uint32_t blockAlign = 0;

    bool valid() const noexcept {
        const uint32_t width = sampleByteWidth(sampleFormat);
        if (width == 0 || channels == 0 || channels > kMaxInputChannels) return false;
        if (sampleRate < kMinInputSampleRate || sampleRate > kMaxInputSampleRate) return false;
        const uint32_t minAlign = width * channels;
        if (blockAlign != 0 && blockAlign < minAlign) return false;
        return true;
    }
};

inline int16_t floatToInt16(float sample) noexcept {
    if (!std::isfinite(sample)) return 0;
    const float clamped = std::clamp(sample, -1.0f, 1.0f);
    const long rounded = std::lround(clamped * 32767.0f);
    return static_cast<int16_t>(std::clamp<long>(rounded, -32768L, 32767L));
}

inline int32_t peakAbsInt16(const int16_t *samples, size_t count) noexcept {
    if (!samples || count == 0) return 0;
    int32_t peak = 0;
    for (size_t i = 0; i < count; ++i) {
        const int32_t v = static_cast<int32_t>(samples[i]);
        const int32_t a = v < 0 ? -v : v;
        if (a > peak) peak = a;
    }
    return peak;
}

// Validates a WASAPI pu64QPCPosition (100 ns QPC units) against nowUs within +/-500 ms.
// Falls back to nowUs - chunkDurationUs on TIMESTAMP_ERROR or out-of-range clock skew.
inline uint64_t sanitizeAudioCaptureUs(uint64_t qpcPos100ns,
                                       bool timestampError,
                                       size_t chunkFrames48k,
                                       uint64_t nowUs) noexcept {
    const uint64_t safeNow = nowUs > 0 ? nowUs : 1ULL;
    if (!timestampError && qpcPos100ns > 0) {
        const uint64_t qpcUs = qpcPos100ns / 10ULL;
        const uint64_t skew = (qpcUs <= safeNow) ? (safeNow - qpcUs) : (qpcUs - safeNow);
        if (qpcUs > 0 && skew <= kMaxAudioTimestampSkewUs) {
            return (std::min)(qpcUs, safeNow);
        }
    }
    const uint64_t durUs = (static_cast<uint64_t>(chunkFrames48k) * 1000000ULL) /
                           static_cast<uint64_t>(ur::audioSampleRate);
    return (safeNow > durUs) ? (safeNow - durUs) : 1ULL;
}

// Pure-CPU format converter, ITU-R BS.775 stereo downmixer, and continuous linear
// resampler converting arbitrary WASAPI mix formats to 48 kHz Int16 stereo.
class AudioPcmConverter final {
public:
    bool configure(const PcmInputFormat &fmt) noexcept {
        if (!fmt.valid()) {
            configured_ = false;
            return false;
        }
        fmt_ = fmt;
        sampleWidth_ = sampleByteWidth(fmt.sampleFormat);
        frameStride_ = fmt.blockAlign ? fmt.blockAlign : (sampleWidth_ * fmt.channels);
        step_ = static_cast<double>(fmt.sampleRate) / static_cast<double>(ur::audioSampleRate);
        buildDownmixMatrix(fmt.channels, fmt.channelMask);
        reset();
        configured_ = true;
        return true;
    }

    void reset() noexcept {
        hasPrev_ = false;
        prevL_ = 0.0f;
        prevR_ = 0.0f;
        resamplePos_ = 0.0;
    }

    bool configured() const noexcept { return configured_; }
    const PcmInputFormat &format() const noexcept { return fmt_; }

    // Converts inFrames from srcData (ignored if isSilent) into 48 kHz interleaved
    // Int16 stereo appended to a freshly cleared outInterleaved. Returns output frame count.
    size_t convert(const uint8_t *srcData,
                   size_t inFrames,
                   bool isSilent,
                   std::vector<int16_t> &outInterleaved) {
        outInterleaved.clear();
        if (!configured_ || inFrames == 0) return 0;

        if (!isSilent && !srcData) return 0;

        // Fast path 1: native 48 kHz 16-bit stereo (including AUTOCONVERTPCM primary tier).
        if (fmt_.sampleRate == ur::audioSampleRate &&
            fmt_.channels == ur::audioChannels &&
            fmt_.sampleFormat == AudioSampleFormat::Int16 &&
            frameStride_ == 4u) {
            outInterleaved.resize(inFrames * 2u);
            if (isSilent) {
                std::fill(outInterleaved.begin(), outInterleaved.end(), int16_t{0});
            } else {
                std::memcpy(outInterleaved.data(), srcData, inFrames * 4u);
            }
            return inFrames;
        }

        // Fast path 2: 48 kHz silent buffer (no resampling needed).
        if (isSilent && fmt_.sampleRate == ur::audioSampleRate) {
            outInterleaved.assign(inFrames * 2u, int16_t{0});
            return inFrames;
        }

        // Fast path 3: 48 kHz any format/channel-layout -> direct downmix to Int16 stereo.
        if (fmt_.sampleRate == ur::audioSampleRate) {
            outInterleaved.resize(inFrames * 2u);
            for (size_t i = 0; i < inFrames; ++i) {
                const uint8_t *framePtr = srcData + i * frameStride_;
                float l = 0.0f;
                float r = 0.0f;
                downmixFrame(framePtr, l, r);
                outInterleaved[i * 2u] = floatToInt16(l);
                outInterleaved[i * 2u + 1u] = floatToInt16(r);
            }
            return inFrames;
        }

        // Resampling path (sampleRate != 48000): downmix to reusable stereo float scratch
        // then linearly resample with seamless cross-chunk boundary interpolation.
        stereoScratch_.resize(inFrames * 2u);
        if (isSilent) {
            std::fill(stereoScratch_.begin(), stereoScratch_.end(), 0.0f);
        } else {
            for (size_t i = 0; i < inFrames; ++i) {
                const uint8_t *framePtr = srcData + i * frameStride_;
                float l = 0.0f;
                float r = 0.0f;
                downmixFrame(framePtr, l, r);
                stereoScratch_[i * 2u] = l;
                stereoScratch_[i * 2u + 1u] = r;
            }
        }

        const double maxPos = static_cast<double>(inFrames) - 1.0;
        const size_t estOutFrames = static_cast<size_t>(
            std::ceil(static_cast<double>(inFrames) / step_)) + 4u;
        outInterleaved.reserve(estOutFrames * 2u);

        while (resamplePos_ < maxPos) {
            int64_t i0 = static_cast<int64_t>(std::floor(resamplePos_));
            float frac = static_cast<float>(resamplePos_ - static_cast<double>(i0));
            if (i0 < -1) {
                i0 = -1;
                frac = 0.0f;
            } else if (i0 < 0 && !hasPrev_) {
                i0 = 0;
                frac = 0.0f;
            }

            float l0 = 0.0f;
            float r0 = 0.0f;
            if (i0 < 0) {
                l0 = prevL_;
                r0 = prevR_;
            } else {
                const size_t idx0 = static_cast<size_t>(i0);
                l0 = stereoScratch_[idx0 * 2u];
                r0 = stereoScratch_[idx0 * 2u + 1u];
            }

            const size_t idx1 = static_cast<size_t>(i0 + 1);
            const float l1 = stereoScratch_[idx1 * 2u];
            const float r1 = stereoScratch_[idx1 * 2u + 1u];

            const float outL = l0 + (l1 - l0) * frac;
            const float outR = r0 + (r1 - r0) * frac;
            outInterleaved.push_back(floatToInt16(outL));
            outInterleaved.push_back(floatToInt16(outR));

            resamplePos_ += step_;
        }

        prevL_ = stereoScratch_[(inFrames - 1u) * 2u];
        prevR_ = stereoScratch_[(inFrames - 1u) * 2u + 1u];
        hasPrev_ = true;
        resamplePos_ -= static_cast<double>(inFrames);
        if (resamplePos_ < -1.0) {
            resamplePos_ = -1.0;
        }
        return outInterleaved.size() / 2u;
    }

private:
    static float readSample(const uint8_t *p, AudioSampleFormat fmt) noexcept {
        switch (fmt) {
            case AudioSampleFormat::Float32: {
                float f = 0.0f;
                std::memcpy(&f, p, sizeof(f));
                return std::isfinite(f) ? f : 0.0f;
            }
            case AudioSampleFormat::Int16: {
                int16_t s = 0;
                std::memcpy(&s, p, sizeof(s));
                return static_cast<float>(s) * (1.0f / 32768.0f);
            }
            case AudioSampleFormat::Int24: {
                const uint32_t u =
                    static_cast<uint32_t>(p[0]) |
                    (static_cast<uint32_t>(p[1]) << 8u) |
                    (static_cast<uint32_t>(p[2]) << 16u);
                const uint32_t extended = (u & 0x00800000u) ? (u | 0xFF000000u) : u;
                int32_t s = 0;
                std::memcpy(&s, &extended, sizeof(s));
                return static_cast<float>(s) * (1.0f / 8388608.0f);
            }
            case AudioSampleFormat::Int32: {
                int32_t s = 0;
                std::memcpy(&s, p, sizeof(s));
                return static_cast<float>(s) * (1.0f / 2147483648.0f);
            }
            case AudioSampleFormat::Unknown:
                return 0.0f;
        }
        return 0.0f;
    }

    void downmixFrame(const uint8_t *framePtr, float &outL, float &outR) const noexcept {
        float l = 0.0f;
        float r = 0.0f;
        for (uint32_t ch = 0; ch < fmt_.channels; ++ch) {
            const float s = readSample(framePtr + static_cast<size_t>(ch) * sampleWidth_,
                                       fmt_.sampleFormat);
            l += s * leftGain_[ch];
            r += s * rightGain_[ch];
        }
        outL = l;
        outR = r;
    }

    void buildDownmixMatrix(uint32_t channels, uint32_t channelMask) noexcept {
        leftGain_.fill(0.0f);
        rightGain_.fill(0.0f);

        if (channels == 1u) {
            leftGain_[0] = 1.0f;
            rightGain_[0] = 1.0f;
            return;
        }
        if (channels == 2u) {
            leftGain_[0] = 1.0f;
            rightGain_[1] = 1.0f;
            return;
        }

        const uint32_t knownBits = channelMask & kKnownSpeakerMask;
        uint32_t maskCount = 0;
        for (uint32_t bit = 0; bit < 18u; ++bit) {
            if ((knownBits & (1u << bit)) != 0u) ++maskCount;
        }

        if (maskCount == channels) {
            uint32_t idx = 0;
            for (uint32_t bit = 0; bit < 18u && idx < channels; ++bit) {
                const uint32_t pos = 1u << bit;
                if ((knownBits & pos) == 0u) continue;
                switch (pos) {
                    case kSpeakerFrontLeft:
                        leftGain_[idx] = 1.0f;
                        break;
                    case kSpeakerFrontRight:
                        rightGain_[idx] = 1.0f;
                        break;
                    case kSpeakerFrontCenter:
                        leftGain_[idx] = kInvSqrt2;
                        rightGain_[idx] = kInvSqrt2;
                        break;
                    case kSpeakerLowFrequency:
                        break;
                    case kSpeakerBackLeft:
                    case kSpeakerFrontLeftOfCenter:
                    case kSpeakerSideLeft:
                        leftGain_[idx] = kInvSqrt2;
                        break;
                    case kSpeakerBackRight:
                    case kSpeakerFrontRightOfCenter:
                    case kSpeakerSideRight:
                        rightGain_[idx] = kInvSqrt2;
                        break;
                    case kSpeakerBackCenter:
                        leftGain_[idx] = 0.5f;
                        rightGain_[idx] = 0.5f;
                        break;
                    case kSpeakerTopFrontLeft:
                    case kSpeakerTopBackLeft:
                        leftGain_[idx] = 0.5f;
                        break;
                    case kSpeakerTopFrontRight:
                    case kSpeakerTopBackRight:
                        rightGain_[idx] = 0.5f;
                        break;
                    case kSpeakerTopCenter:
                    case kSpeakerTopFrontCenter:
                    case kSpeakerTopBackCenter:
                        leftGain_[idx] = 0.35355339f;
                        rightGain_[idx] = 0.35355339f;
                        break;
                    default:
                        break;
                }
                ++idx;
            }
            return;
        }

        // Standard Windows/SMPTE default order when dwChannelMask is unspecified.
        leftGain_[0] = 1.0f;  // FL
        rightGain_[1] = 1.0f; // FR
        if (channels == 3u) {
            leftGain_[2] = kInvSqrt2;  // FC
            rightGain_[2] = kInvSqrt2;
        } else if (channels == 4u) {
            leftGain_[2] = kInvSqrt2;  // BL
            rightGain_[3] = kInvSqrt2; // BR
        } else if (channels == 5u) {
            leftGain_[2] = kInvSqrt2;  // FC
            rightGain_[2] = kInvSqrt2;
            leftGain_[3] = kInvSqrt2;  // BL
            rightGain_[4] = kInvSqrt2; // BR
        } else if (channels == 6u) {
            leftGain_[2] = kInvSqrt2;  // FC
            rightGain_[2] = kInvSqrt2;
            // ch 3 = LFE (0.0)
            leftGain_[4] = kInvSqrt2;  // BL
            rightGain_[5] = kInvSqrt2; // BR
        } else if (channels == 7u) {
            leftGain_[2] = kInvSqrt2;  // FC
            rightGain_[2] = kInvSqrt2;
            // ch 3 = LFE (0.0)
            leftGain_[4] = 0.5f;       // BC
            rightGain_[4] = 0.5f;
            leftGain_[5] = kInvSqrt2;  // SL
            rightGain_[6] = kInvSqrt2; // SR
        } else {
            // 7.1 (8ch+): FL, FR, FC, LFE, BL, BR, SL, SR
            leftGain_[2] = kInvSqrt2;
            rightGain_[2] = kInvSqrt2;
            leftGain_[4] = kInvSqrt2;
            rightGain_[5] = kInvSqrt2;
            leftGain_[6] = kInvSqrt2;
            rightGain_[7] = kInvSqrt2;
        }
    }

    PcmInputFormat fmt_{};
    uint32_t sampleWidth_ = 0;
    uint32_t frameStride_ = 0;
    double step_ = 1.0;
    bool configured_ = false;

    std::array<float, kMaxInputChannels> leftGain_{};
    std::array<float, kMaxInputChannels> rightGain_{};
    std::vector<float> stereoScratch_;

    bool hasPrev_ = false;
    float prevL_ = 0.0f;
    float prevR_ = 0.0f;
    double resamplePos_ = 0.0;
};

// Accumulates variable 48 kHz Int16 stereo chunks into exact 480-frame (1920 B)
// ur::Kind::audio packets with QPC timestamping, discontinuity tracking, and
// dual-trigger silence gating (active-zero 200 ms trail + WASAPI idle 40 ms flush).
class AudioPacketizer final {
public:
    AudioPacketizer() {
        fifo_.reserve(kAudioPacketSamples * 4u);
    }

    // Resets stream accumulator on device hot-swap/reinit without resetting seq_.
    void onStreamReset() noexcept {
        fifo_.clear();
        inSilence_ = true;
        silentStreak_ = 0;
        discontinuity_ = true;
    }

    bool inSilence() const noexcept { return inSilence_; }
    uint32_t idleTimeoutMs() const noexcept {
        return inSilence_ ? kIdleSilentTimeoutMs : kIdleActiveTimeoutMs;
    }
    bool idleFlushDue(uint64_t lastPacketUs, uint64_t nowUs) const noexcept {
        return (!inSilence_ || !fifo_.empty()) && nowUs > lastPacketUs &&
               nowUs - lastPacketUs >= idleTimeoutMs() * 1000ULL;
    }
    uint64_t lastSeq() const noexcept { return seq_; }
    size_t bufferedFrames() const noexcept { return fifo_.size() / 2u; }

    template <typename EmitFn>
    void pushSamples(const int16_t *samples,
                     size_t frameCount,
                     uint64_t qpcPos100ns,
                     bool timestampError,
                     bool dataDiscontinuity,
                     uint64_t nowUs,
                     EmitFn &&emitFn) {
        if (dataDiscontinuity) {
            discontinuity_ = true;
        }
        if (!samples || frameCount == 0) return;

        const uint64_t encodedUs = nowUs > 0 ? nowUs : 1ULL;
        const size_t bufferedBeforeFrames = fifo_.size() / 2u;
        const uint64_t chunkStartUs =
            sanitizeAudioCaptureUs(qpcPos100ns, timestampError, frameCount, encodedUs);

        const size_t sampleCount = frameCount * 2u;
        fifo_.insert(fifo_.end(), samples, samples + sampleCount);

        size_t readPos = 0;
        size_t emittedFrames = 0;
        while (fifo_.size() - readPos >= kAudioPacketSamples) {
            const int16_t *pktSamples = fifo_.data() + readPos;
            readPos += kAudioPacketSamples;

            const int32_t peak = peakAbsInt16(pktSamples, kAudioPacketSamples);
            const bool isQuiet = (peak <= kSilencePeakThreshold);

            bool enterSilenceAfterEmit = false;
            if (isQuiet) {
                if (inSilence_) {
                    emittedFrames += static_cast<size_t>(ur::audioFrameSamples);
                    continue;
                }
                ++silentStreak_;
                if (silentStreak_ >= kActiveSilenceTrailPackets) {
                    enterSilenceAfterEmit = true;
                }
            } else {
                markAudible();
            }

            const int64_t offsetFrames =
                static_cast<int64_t>(emittedFrames) - static_cast<int64_t>(bufferedBeforeFrames);
            const int64_t offsetUs =
                (offsetFrames * 1000000LL) / static_cast<int64_t>(ur::audioSampleRate);
            uint64_t pktCaptureUs = chunkStartUs;
            if (offsetUs < 0) {
                const uint64_t subUs = static_cast<uint64_t>(-offsetUs);
                pktCaptureUs = (chunkStartUs > subUs) ? (chunkStartUs - subUs) : 1ULL;
            } else {
                const uint64_t addUs = static_cast<uint64_t>(offsetUs);
                pktCaptureUs = (std::min)(chunkStartUs + addUs, encodedUs);
            }
            if (pktCaptureUs == 0) pktCaptureUs = 1ULL;
            if (pktCaptureUs > encodedUs) pktCaptureUs = encodedUs;

            const ur::AudioSendResult res =
                emitPacket(pktSamples, pktCaptureUs, encodedUs, emitFn);

            if (enterSilenceAfterEmit) {
                inSilence_ = true;
                silentStreak_ = 0;
                discontinuity_ = true;
            }

            emittedFrames += static_cast<size_t>(ur::audioFrameSamples);
            if (res == ur::AudioSendResult::closed) {
                break;
            }
        }

        if (readPos > 0) {
            if (readPos >= fifo_.size()) {
                fifo_.clear();
            } else {
                fifo_.erase(fifo_.begin(), fifo_.begin() + static_cast<std::ptrdiff_t>(readPos));
            }
        }

        // WASAPI may suspend after a single short sound. Arm the active idle
        // deadline for both event and polling capture even before a full packet
        // exists. Defer padding until timeout so consecutive chunks still join.
        if (inSilence_ && peakAbsInt16(fifo_.data(), fifo_.size()) > kSilencePeakThreshold) {
            markAudible();
        }
    }

    // Trigger 2: WASAPI idle suspension (EVENTCALLBACK timeout 25 ms while !inSilence_).
    // Flushes any partial <480-frame accumulator zero-padded as 1 packet + emits 4
    // synthetic zero packets (40 ms) so AudioOutMac drops smoothly to Priming with
    // zero false underruns, then enters silence (0 bps).
    template <typename EmitFn>
    void onIdleTimeout(uint64_t nowUs, EmitFn &&emitFn) {
        if (inSilence_) {
            fifo_.clear();
            return;
        }

        const uint64_t encodedUs = nowUs > 0 ? nowUs : 1ULL;
        const uint64_t captureUs =
            (encodedUs > kAudioPacketDurationUs) ? (encodedUs - kAudioPacketDurationUs) : 1ULL;

        if (!fifo_.empty()) {
            std::array<int16_t, kAudioPacketSamples> padded{};
            const size_t copyCount = (std::min)(fifo_.size(), kAudioPacketSamples);
            std::memcpy(padded.data(), fifo_.data(), copyCount * sizeof(int16_t));
            fifo_.clear();
            const ur::AudioSendResult res =
                emitPacket(padded.data(), captureUs, encodedUs, emitFn);
            if (res == ur::AudioSendResult::closed) {
                inSilence_ = true;
                silentStreak_ = 0;
                discontinuity_ = true;
                return;
            }
        }

        static constexpr std::array<int16_t, kAudioPacketSamples> kZeroFrame{};
        for (uint32_t i = 0; i < kIdleFlushZeroPackets; ++i) {
            const ur::AudioSendResult res =
                emitPacket(kZeroFrame.data(), captureUs, encodedUs, emitFn);
            if (res == ur::AudioSendResult::closed) {
                break;
            }
        }

        fifo_.clear();
        inSilence_ = true;
        silentStreak_ = 0;
        discontinuity_ = true;
    }

private:
    void markAudible() noexcept {
        if (inSilence_) {
            inSilence_ = false;
            discontinuity_ = true;
        }
        silentStreak_ = 0;
    }

    template <typename EmitFn>
    ur::AudioSendResult emitPacket(const int16_t *pcmSamples,
                                   uint64_t captureUs,
                                   uint64_t encodedUs,
                                   EmitFn &&emitFn) {
        ur::Packet pkt{};
        pkt.magic = ur::packetMagic;
        pkt.kind = ur::audio;
        pkt.seq = ++seq_;
        pkt.display = 0;
        pkt.capture = captureUs;
        pkt.submit = 0;
        pkt.encoded = encodedUs;
        pkt.sets[0] = ur::audioSampleRate;
        pkt.sets[1] = ur::audioChannels;
        pkt.sets[2] = ur::audioCodecPcm16 | (discontinuity_ ? ur::audioFlagDiscontinuity : 0u);
        pkt.size = ur::audioFrameBytes;
        pkt.input = 0;

        const ur::AudioSendResult res = emitFn(pkt, pcmSamples, ur::audioFrameBytes);
        if (res == ur::AudioSendResult::sent) {
            discontinuity_ = false;
        } else {
            discontinuity_ = true;
        }
        return res;
    }

    std::vector<int16_t> fifo_;
    uint64_t seq_ = 0;
    uint32_t silentStreak_ = 0;
    bool inSilence_ = true;
    bool discontinuity_ = true;
};

} // namespace audio

#ifdef _WIN32

// Dedicated Windows WASAPI loopback host audio capture thread.
// Completely isolated from video flow control (ByteCredit / ConfirmClock / writeQueue_);
// audio errors or headless 0-endpoint states never fail or stall video.
class AudioWin final {
public:
    explicit AudioWin(LinkWin link);
    ~AudioWin();

    AudioWin(const AudioWin &) = delete;
    AudioWin &operator=(const AudioWin &) = delete;

    void start();
    void requestStop() noexcept;
    void stop();

    bool active() const noexcept {
        return active_.load(std::memory_order_acquire);
    }

    ur::HostAudioMetrics takeMetrics(double intervalSeconds) noexcept;

private:
    void runAudioLoop();
    void setActiveState(bool active) noexcept;

    LinkWin link_;
    std::atomic<bool> started_{false};
    std::atomic<bool> stopRequested_{false};
    std::atomic<bool> active_{false};
    std::atomic<uint64_t> intervalSent_{0};
    std::atomic<uint64_t> intervalDropped_{0};

    HANDLE stopEvent_ = nullptr;
    std::thread audioThread_;
};

#endif // _WIN32

} // namespace ur::win
