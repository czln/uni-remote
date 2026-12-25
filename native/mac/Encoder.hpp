#pragma once
#include <VideoToolbox/VideoToolbox.h>
#include <dispatch/dispatch.h>
#include <atomic>
#include <cstdint>
#include <functional>
#include <memory>
#include <vector>
#if !defined(UR_SYSTEM_LOGIN_ONLY) && !defined(UR_COMPARE) && \
    !defined(UR_SUNSHINE_WINDOW) && !defined(UR_POOL_BENCH)
#define UR_ENCODER_WAKE_ACTIVE
#include "EncoderWake.hpp"
#ifndef UR_RENDER_COMPARE
#include "AdmissionTiming.hpp"
#if UR_ADMISSION_DELAY_US
#define UR_ADMISSION_ACTIVE
#endif
#endif
#endif
#ifdef UR_POOL_BENCH
#if defined(UR_COMPARE) || defined(UR_FIXTURE) || defined(UR_WINDOW_FIXTURE) || defined(UR_SUNSHINE_WINDOW) || defined(UR_SYSTEM_LOGIN_ONLY)
#error "The synthetic pool trial must not be linked to another fixture or login target"
#endif
#include <span>
#endif

namespace ur {
inline uint64_t nowUS() { return clock_gettime_nsec_np(CLOCK_UPTIME_RAW) / 1000; }
constexpr uint32_t maxPayload = 8 * 1024 * 1024;
constexpr uint32_t maxParameter = 4096;
struct StreamFormat {
    int width, height, fps, kbps;
    bool hevc;
};
struct Frame {
    uint64_t index = 0, display = 0, capture = 0, submit = 0, encoded = 0;
    // Parameter sets precede the length-prefixed access unit, only at a sync frame.
    uint32_t sets[3] = {};
    std::vector<uint8_t> bytes;
#ifdef UR_FLASH_LAB
    bool isPatch=false;
#endif
};
using OnFrame = std::function<void(Frame&&)>;
using OnDrop = std::function<void(uint64_t)>;

// Confined to the capture queue. VT may accept a frame and then discard it
// asynchronously. Keep the latest source until it is encoded or superseded.
// A retry advances the encoder's PTS without creating a new capture sample.
class CaptureSlot {
    std::shared_ptr<__CVBuffer> image;
    uint64_t attempt=0;
    unsigned retries=0;
    bool submitted=false;
public:
    enum class Drop { superseded, retry, exhausted };
    bool pending() const { return image && !submitted; }
    uint64_t index() const { return attempt; }
    CVPixelBufferRef get() const { return image.get(); }
    void replace(CVPixelBufferRef source,bool coalesced=false) {
        if (!coalesced || !pending()) ++attempt;
        image.reset(CVPixelBufferRetain(source),CVPixelBufferRelease);
        retries=0;
        submitted=false;
    }
    void accept() { submitted=true; }
    void complete(uint64_t index) {
        if (submitted && attempt==index) image.reset();
    }
#ifndef UR_SYSTEM_LOGIN_ONLY
    // A successful wire ACK maps this exact submitted source. Move, do not
    // copy, its one remaining reference. A second request cannot reuse it.
    std::shared_ptr<__CVBuffer> takeForRefresh(uint64_t index) {
        if (!submitted || !image || attempt!=index) return {};
        ++attempt;
        return std::move(image);
    }
#endif
    Drop drop(uint64_t index) {
        if (!submitted || !image || attempt!=index) return Drop::superseded;
        if (retries>=2) {
            image.reset();
            return Drop::exhausted;
        }
        ++attempt;
        ++retries;
        submitted=false;
        return Drop::retry;
    }
};

class Encoder final {
public:
    explicit Encoder(StreamFormat format, OnFrame callback, OnDrop onDrop={});
    ~Encoder();
    Encoder(const Encoder&) = delete;
    Encoder& operator=(const Encoder&) = delete;
    bool open();
#if !defined(UR_SYSTEM_LOGIN_ONLY) && !defined(UR_POOL_BENCH)
    // Opt into single-slot (zero overlap) hardware encoding before open().
    bool setSingleSlot();
    bool isSingleSlot() const { return singleSlot; }
#endif
#ifdef UR_ENCODER_WAKE_ACTIVE
    // Configure on the capture queue, before open(). Never change the
    // callback while VT may be using it, including during finish().
    void wakeOnCapacity(std::function<void()> f) { if (!session) notify=std::move(f); }
    bool waitingOnCapacity() const { return wake.waiting(); }
    bool resumeCapacity() { return wake.resume(); }
#endif
#ifdef UR_ADMISSION_ACTIVE
    // Enable only after a supported host has its one-shot timer ready.
    void deferSecondFrame(std::function<void()> f) { if (!session && notify && !singleSlot) idleNotify=std::move(f); }
    uint64_t admissionDeadline() const { return retryAt; } // capture queue only
    // Credit pressure must never be classified as a slow hardware queue.
    void creditBlocked() { pressure.reset(); retryAt=0; }
#endif
#ifdef UR_POOL_BENCH
    // Exclusive to the standalone NV12 trial. The stamp array and the
    // borrowed pool never outlive the calling benchmark and this session.
    bool configurePoolTrial(unsigned slots, bool describeInput, std::span<uint64_t> stamps);
    CVPixelBufferPoolRef poolForTrial() const;
#endif
    // Bound admission by the next source deadline and keep at most two frames
    // inside VT. Never drop a compressed reference frame in isolation.
    bool encode(CVPixelBufferRef buffer, uint64_t index, uint64_t display, uint64_t capture, uint64_t deadline);
    bool setRate(int kbps);
    void finish();
    bool failed() const { return error.load(); }
    unsigned drops() const { return dropped.load(); }
    void sync() { requireSync = true; }
private:
#if defined(UR_SUNSHINE_WINDOW)
#if (defined(UR_WINDOW_FIXTURE) == defined(UR_FIXTURE)) || defined(UR_SYSTEM_LOGIN_ONLY)
#error "Select exactly one test-only source for the Sunshine encoder"
#endif
    struct Reference;
    std::unique_ptr<Reference> reference;
#endif
#ifdef UR_POOL_BENCH
    bool describePoolInput = false;
    std::span<uint64_t> trialStamps;
#endif
    StreamFormat format;
    OnFrame callback;
    OnDrop onDrop;
    VTCompressionSessionRef session = nullptr;
    dispatch_semaphore_t capacity = dispatch_semaphore_create(2);
#if !defined(UR_SYSTEM_LOGIN_ONLY) && !defined(UR_POOL_BENCH)
    bool singleSlot = false;
#endif
#ifdef UR_ENCODER_WAKE_ACTIVE
    EncoderWake wake;
    std::function<void()> notify;
    void releaseCapacity() {
        dispatch_semaphore_signal(capacity);
        if (notify && wake.released()) notify();
    }
#endif
#ifdef UR_ADMISSION_ACTIVE
    AdmissionTiming<> timing;
    AdmissionPressure pressure;
    uint64_t retryAt=0;
    std::function<void()> idleNotify;
    void releaseTimed(uint64_t index,uint64_t published);
#endif
    std::atomic<unsigned> dropped{0};
    std::atomic<bool> error{false}, requireSync{true};
    int timebase = 0;
    int64_t counter = 0;
    uint64_t lastInput = 0;
    bool copy(CMSampleBufferRef sample, Frame &frame);
};
}
