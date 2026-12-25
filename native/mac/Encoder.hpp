#pragma once
#include <VideoToolbox/VideoToolbox.h>
#include <dispatch/dispatch.h>
#include <atomic>
#include <cstdint>
#include <functional>
#include <memory>
#include <vector>
#if !defined(UR_SYSTEM_LOGIN_ONLY) && !defined(UR_POOL_BENCH)
#include "EncoderKeepalive.hpp"
#endif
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
    // Capture queue only. Proactively rebuild the HEVC VTCompressionSession
    // while idle to keep Apple M4 ave.hevc on full boost P-state in multi-hour
    // desktop sessions. Leaves the existing healthy session intact on failure.
    bool recycleSession();
    void setKeepalivePolicy(EncoderKeepalive policy) { keepalivePolicy = policy; }
    // Configure on the capture queue before open(). Fires once when inFlight
    // reaches 0 after waitUntilIdle() returns false.
    void wakeOnIdle(std::function<void()> f) { if (!session) idleWakeNotify = std::move(f); }
    // Capture queue only. Returns true if already idle (inFlight == 0);
    // otherwise arms a one-shot idle wake and returns false.
    bool waitUntilIdle() {
        if (inFlight.load(std::memory_order_seq_cst) == 0) return true;
        idleWakeArmed.store(true, std::memory_order_seq_cst);
        if (inFlight.load(std::memory_order_seq_cst) == 0) {
            idleWakeArmed.exchange(false, std::memory_order_seq_cst);
            return true;
        }
        return false;
    }
    bool needsKeepalive(uint64_t nowUs) const {
        if (!session || error.load() || !format.hevc) return false;
        if (recycleCooldownUntil && nowUs < recycleCooldownUntil) return false;
        return keepalivePolicy.evaluateAt(
            sessionFrames.load(std::memory_order_acquire),
            lastEncodeUs.load(std::memory_order_acquire),
            nowUs) == EncoderKeepalive::Action::rebuild;
    }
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
    uint64_t encodedInSession() const { return sessionFrames.load(std::memory_order_acquire); }
    uint64_t recycleCount() const { return recycles.load(std::memory_order_relaxed); }
    bool isIdle() const { return inFlight.load(std::memory_order_acquire) == 0; }
    unsigned inFlightCount() const { return inFlight.load(std::memory_order_acquire); }
    int rateKbps() const { return currentRateKbps; }
    int64_t lastPts() const { return counter; }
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
    int currentRateKbps = 0;
    VTCompressionSessionRef session = nullptr;
    dispatch_semaphore_t capacity = dispatch_semaphore_create(2);
#if !defined(UR_SYSTEM_LOGIN_ONLY) && !defined(UR_POOL_BENCH)
    bool singleSlot = false;
    EncoderKeepalive keepalivePolicy{};
    uint64_t recycleCooldownUntil = 0;
    std::atomic<bool> idleWakeArmed{false};
    std::function<void()> idleWakeNotify;
    void notifyIdle() {
        if (idleWakeNotify && idleWakeArmed.exchange(false, std::memory_order_seq_cst))
            idleWakeNotify();
    }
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
    std::atomic<unsigned> inFlight{0};
    std::atomic<uint64_t> sessionFrames{0};
    std::atomic<uint64_t> lastEncodeUs{0};
    std::atomic<uint64_t> recycles{0};
    std::atomic<bool> error{false}, requireSync{true};
    int timebase = 0;
    int64_t counter = 0;
    uint64_t lastInput = 0;
    void noteEncodeActivity(uint64_t t) {
        uint64_t prev = lastEncodeUs.load(std::memory_order_relaxed);
        while (t > prev && !lastEncodeUs.compare_exchange_weak(prev, t, std::memory_order_release, std::memory_order_relaxed)) {}
    }
    VTCompressionSessionRef createSession(int rateKbps, int& outTimebase) const;
    bool copy(CMSampleBufferRef sample, Frame &frame);
};
}
