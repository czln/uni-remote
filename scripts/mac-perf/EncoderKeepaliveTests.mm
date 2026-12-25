#import <Foundation/Foundation.h>
#include <VideoToolbox/VideoToolbox.h>
#include <atomic>
#include <cassert>
#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <cstring>
#include <mutex>
#include <thread>
#include <vector>

#ifndef UR_KEEPALIVE_HOST_TEST

#include "Encoder.hpp"

namespace {
using namespace ur;

void testPolicyBoundaries() {
    static_assert(EncoderKeepalive::defaultSoftThreshold == 150000);
    static_assert(EncoderKeepalive::defaultHardThreshold == 185000);
    static_assert(EncoderKeepalive::defaultIdleGapUs == 250000);
    static_assert(EncoderKeepalive::supported(true, false));
    static_assert(!EncoderKeepalive::supported(false, false));
    static_assert(!EncoderKeepalive::supported(true, true));
    static_assert(!EncoderKeepalive::supported(false, true));

    using Action = EncoderKeepalive::Action;
    const EncoderKeepalive desktop(true, false);
    assert(desktop.eligible());
    assert(desktop.softThreshold() == 150000);
    assert(desktop.hardThreshold() == 185000);
    assert(desktop.idleGapUs() == 250000);

    // Below soft threshold: never rebuild regardless of idle gap.
    for (uint64_t frames : {uint64_t(0), uint64_t(1), uint64_t(149999)}) {
        assert(desktop.evaluate(frames, 0) == Action::none);
        assert(desktop.evaluate(frames, 249999) == Action::none);
        assert(desktop.evaluate(frames, 250000) == Action::none);
        assert(desktop.evaluate(frames, 10000000) == Action::none);
        assert(!desktop.hardReached(frames));
    }

    // At/above soft threshold, below hard threshold: rebuild only once idle >= 250 ms.
    for (uint64_t frames : {uint64_t(150000), uint64_t(160000), uint64_t(184999)}) {
        assert(desktop.evaluate(frames, 0) == Action::none);
        assert(desktop.evaluate(frames, 1) == Action::none);
        assert(desktop.evaluate(frames, 249999) == Action::none);
        assert(desktop.evaluate(frames, 250000) == Action::rebuild);
        assert(desktop.evaluate(frames, 250001) == Action::rebuild);
        assert(desktop.evaluate(frames, 5000000) == Action::rebuild);
        assert(!desktop.hardReached(frames));
    }

    // At/above hard threshold: rebuild even when completely busy (idleUs == 0).
    for (uint64_t frames : {uint64_t(185000), uint64_t(185001), uint64_t(300000)}) {
        assert(desktop.evaluate(frames, 0) == Action::rebuild);
        assert(desktop.evaluate(frames, 100) == Action::rebuild);
        assert(desktop.evaluate(frames, 250000) == Action::rebuild);
        assert(desktop.hardReached(frames));
    }

    // Timestamp helper: never underflow when nowUs < lastEncodeUs or lastEncodeUs == 0.
    assert(desktop.evaluateAt(150000, 0, 1000000) == Action::none);
    assert(desktop.evaluateAt(150000, 500000, 400000) == Action::none);
    assert(desktop.evaluateAt(150000, 500000, 749999) == Action::none);
    assert(desktop.evaluateAt(150000, 500000, 750000) == Action::rebuild);
    assert(desktop.evaluateAt(185000, 500000, 400000) == Action::rebuild);
    assert(desktop.evaluateAt(185000, 0, 0) == Action::rebuild);

    // Non-HEVC and authentication sessions must never trigger keepalive.
    for (auto [hevc, auth] : std::vector<std::pair<bool, bool>>{{false, false}, {true, true}, {false, true}}) {
        const EncoderKeepalive ineligible(hevc, auth);
        assert(!ineligible.eligible());
        assert(!ineligible.hardReached(185000));
        assert(ineligible.evaluate(150000, 500000) == Action::none);
        assert(ineligible.evaluate(185000, 0) == Action::none);
        assert(ineligible.evaluate(1000000, 1000000) == Action::none);
    }

    // Injectable custom thresholds.
    const EncoderKeepalive custom(true, false, 5, 10, 1000);
    assert(custom.softThreshold() == 5 && custom.hardThreshold() == 10 && custom.idleGapUs() == 1000);
    assert(custom.evaluate(4, 5000) == Action::none);
    assert(custom.evaluate(5, 999) == Action::none);
    assert(custom.evaluate(5, 1000) == Action::rebuild);
    assert(custom.evaluate(9, 0) == Action::none);
    assert(custom.evaluate(10, 0) == Action::rebuild);

    // Degenerate clamping: hard < soft clamps hard up to soft; 0/0 disables triggers.
    const EncoderKeepalive clamped(true, false, 20, 10, 500);
    assert(clamped.hardThreshold() == 20);
    assert(clamped.evaluate(19, 0) == Action::none);
    assert(clamped.evaluate(20, 0) == Action::rebuild);

    const EncoderKeepalive disabled(true, false, 0, 0, 0);
    assert(disabled.evaluate(0, 0) == Action::none);
    assert(disabled.evaluate(1000000, 1000000) == Action::none);
}

CVPixelBufferRef createNV12Buffer(int width, int height, int seed) {
    NSDictionary *attrs = @{(__bridge id)kCVPixelBufferIOSurfacePropertiesKey:@{}};
    CVPixelBufferRef buffer = nullptr;
    OSStatus status = CVPixelBufferCreate(kCFAllocatorDefault, width, height,
        kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange, (__bridge CFDictionaryRef)attrs, &buffer);
    assert(status == kCVReturnSuccess && buffer != nullptr);
    assert(CVPixelBufferLockBaseAddress(buffer, 0) == kCVReturnSuccess);

    auto *yPlane = static_cast<uint8_t*>(CVPixelBufferGetBaseAddressOfPlane(buffer, 0));
    const size_t yStride = CVPixelBufferGetBytesPerRowOfPlane(buffer, 0);
    const int barX = (seed * 47) % (width - 64);
    for (int y = 0; y < height; ++y) {
        uint8_t *row = yPlane + size_t(y) * yStride;
        const uint8_t base = uint8_t(32 + ((y + seed * 7) & 127));
        std::memset(row, base, size_t(width));
        std::memset(row + barX, uint8_t(200 + (seed & 31)), 64);
    }

    auto *uvPlane = static_cast<uint8_t*>(CVPixelBufferGetBaseAddressOfPlane(buffer, 1));
    const size_t uvStride = CVPixelBufferGetBytesPerRowOfPlane(buffer, 1);
    const int uvHeight = height / 2;
    for (int y = 0; y < uvHeight; ++y) {
        uint8_t *row = uvPlane + size_t(y) * uvStride;
        for (int x = 0; x < width; x += 2) {
            row[x] = uint8_t(96 + ((x / 8 + seed * 3) & 63));
            row[x + 1] = uint8_t(112 + ((y / 4 + seed * 5) & 63));
        }
    }

    assert(CVPixelBufferUnlockBaseAddress(buffer, 0) == kCVReturnSuccess);
    return buffer;
}

bool validHevcAccessUnit(const Frame& frame, bool expectKey) {
    const size_t prefix = size_t(frame.sets[0]) + frame.sets[1] + frame.sets[2];
    if (expectKey) {
        if (!frame.sets[0] || !frame.sets[1] || !frame.sets[2]) return false;
        const uint8_t *p = frame.bytes.data();
        if (((p[0] >> 1) & 63) != 32) return false; // VPS
        p += frame.sets[0];
        if (((p[0] >> 1) & 63) != 33) return false; // SPS
        p += frame.sets[1];
        if (((p[0] >> 1) & 63) != 34) return false; // PPS
    }
    if (frame.bytes.size() <= prefix) return false;
    const uint8_t *data = frame.bytes.data() + prefix;
    size_t size = frame.bytes.size() - prefix;
    bool video = false, sync = false;
    while (size) {
        if (size < 5) return false;
        uint32_t n = 0;
        std::memcpy(&n, data, sizeof n);
        n = CFSwapInt32BigToHost(n);
        data += 4;
        size -= 4;
        if (n < 2 || n > size || (data[0] & 0x80)) return false;
        const int type = (data[0] >> 1) & 63;
        if (type >= 32 && type <= 34) return false;
        if (type <= 31) video = true;
        if (type >= 16 && type <= 21) sync = true;
        data += n;
        size -= n;
    }
    return video && (!expectKey || sync);
}

class LiveHevcDecoder {
    int width_, height_, fps_;
    CMVideoFormatDescriptionRef desc_ = nullptr;
    VTDecompressionSessionRef session_ = nullptr;
    std::atomic<unsigned> decoded_{0};
    std::atomic<bool> failed_{false};
    int64_t seq_ = 0;

    void reset() {
        if (session_) {
            VTDecompressionSessionWaitForAsynchronousFrames(session_);
            VTDecompressionSessionInvalidate(session_);
            CFRelease(session_);
            session_ = nullptr;
        }
        if (desc_) {
            CFRelease(desc_);
            desc_ = nullptr;
        }
    }

    void configure(const Frame& frame) {
        assert(frame.sets[0] > 0 && frame.sets[1] > 0 && frame.sets[2] > 0);
        const uint8_t *ptrs[3] = {
            frame.bytes.data(),
            frame.bytes.data() + frame.sets[0],
            frame.bytes.data() + frame.sets[0] + frame.sets[1],
        };
        const size_t lengths[3] = {frame.sets[0], frame.sets[1], frame.sets[2]};
        CMVideoFormatDescriptionRef fmt = nullptr;
        OSStatus status = CMVideoFormatDescriptionCreateFromHEVCParameterSets(
            kCFAllocatorDefault, 3, ptrs, lengths, 4, nullptr, &fmt);
        assert(status == noErr && fmt != nullptr);
        const auto dims = CMVideoFormatDescriptionGetDimensions(fmt);
        assert(dims.width == width_ && dims.height == height_);
        if (desc_ && CMFormatDescriptionEqual(desc_, fmt)) {
            CFRelease(fmt);
            return;
        }
        reset();
        desc_ = fmt;
        NSDictionary *spec = @{(__bridge id)kVTVideoDecoderSpecification_RequireHardwareAcceleratedVideoDecoder:@YES};
        NSDictionary *attrs = @{
            (__bridge id)kCVPixelBufferPixelFormatTypeKey:@(kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange),
            (__bridge id)kCVPixelBufferIOSurfacePropertiesKey:@{},
        };
        status = VTDecompressionSessionCreate(kCFAllocatorDefault, desc_,
            (__bridge CFDictionaryRef)spec, (__bridge CFDictionaryRef)attrs, nullptr, &session_);
        assert(status == noErr && session_ != nullptr);
        VTSessionSetProperty(session_, kVTDecompressionPropertyKey_RealTime, kCFBooleanTrue);
    }

public:
    LiveHevcDecoder(int w, int h, int fps) : width_(w), height_(h), fps_(fps) {}
    ~LiveHevcDecoder() { reset(); }

    void decode(const Frame& frame, bool expectKey) {
        assert(validHevcAccessUnit(frame, expectKey));
        if (frame.sets[0]) configure(frame);
        assert(session_ != nullptr && desc_ != nullptr);
        const size_t prefix = size_t(frame.sets[0]) + frame.sets[1] + frame.sets[2];
        const size_t payloadSize = frame.bytes.size() - prefix;
        CMBlockBufferRef block = nullptr;
        assert(CMBlockBufferCreateWithMemoryBlock(kCFAllocatorDefault, nullptr, payloadSize,
            kCFAllocatorDefault, nullptr, 0, payloadSize, kCMBlockBufferAssureMemoryNowFlag, &block) == noErr);
        assert(CMBlockBufferReplaceDataBytes(frame.bytes.data() + prefix, block, 0, payloadSize) == noErr);
        CMSampleBufferRef sample = nullptr;
        CMSampleTimingInfo timing = {kCMTimeInvalid, CMTimeMake(++seq_, fps_), kCMTimeInvalid};
        assert(CMSampleBufferCreateReady(kCFAllocatorDefault, block, desc_, 1, 1, &timing, 1, &payloadSize, &sample) == noErr);
        CFRelease(block);
        OSStatus status = VTDecompressionSessionDecodeFrameWithOutputHandler(
            session_, sample, kVTDecodeFrame_EnableAsynchronousDecompression, nullptr,
            ^(OSStatus err, VTDecodeInfoFlags flags, CVImageBufferRef img, CMTime, CMTime) {
                if (err != noErr || !img || (flags & kVTDecodeInfo_FrameDropped) ||
                    CVPixelBufferGetWidth(img) != size_t(width_) ||
                    CVPixelBufferGetHeight(img) != size_t(height_)) {
                    failed_ = true;
                    return;
                }
                ++decoded_;
            });
        CFRelease(sample);
        assert(status == noErr);
    }

    unsigned finishAndCount() {
        if (session_) assert(VTDecompressionSessionWaitForAsynchronousFrames(session_) == noErr);
        assert(!failed_.load());
        return decoded_.load();
    }
};

void testLiveVideoToolboxRecycle(bool singleSlot) {
    constexpr StreamFormat fmt{1920, 1080, 60, 40000, true};
    std::mutex mu;
    std::condition_variable cv;
    std::vector<Frame> outputs;
    unsigned capacityWakes = 0;
    unsigned idleWakes = 0;
    uint64_t pauseAtIndex = 0;
    bool pausedInCallback = false;
    bool releaseCallback = false;

    Encoder enc(fmt, [&](Frame&& frame) {
        uint64_t idx = frame.index;
        {
            std::unique_lock lk(mu);
            outputs.push_back(std::move(frame));
            if (pauseAtIndex && idx == pauseAtIndex) {
                pausedInCallback = true;
                cv.notify_all();
                cv.wait(lk, [&] { return releaseCallback; });
            }
        }
        cv.notify_all();
    }, [](uint64_t) {
        assert(false && "Unexpected frame drop during live keepalive test");
    });

    // Before open(): recycle must refuse cleanly without error.
    assert(!enc.recycleSession());
    assert(!enc.failed() && enc.recycleCount() == 0 && enc.rateKbps() == 40000 && enc.isIdle());

    enc.wakeOnCapacity([&] {
        {
            std::lock_guard lk(mu);
            ++capacityWakes;
        }
        cv.notify_all();
    });
    enc.wakeOnIdle([&] {
        {
            std::lock_guard lk(mu);
            ++idleWakes;
        }
        cv.notify_all();
    });
    if (singleSlot) {
        assert(enc.setSingleSlot());
        assert(enc.isSingleSlot());
    } else {
        assert(!enc.isSingleSlot());
    }
    enc.setKeepalivePolicy(EncoderKeepalive(true, false, 10, 20, 250000));
    assert(enc.open());

    auto submitSync = [&](uint64_t index, CVPixelBufferRef buf) {
        const uint64_t t = nowUS();
        for (;;) {
            if (enc.encode(buf, index, t, t, t + 16666)) return;
            assert(!enc.failed() && enc.waitingOnCapacity());
            std::unique_lock lk(mu);
            const unsigned seen = capacityWakes;
            assert(cv.wait_for(lk, std::chrono::seconds(5), [&] { return capacityWakes > seen; }));
            assert(enc.resumeCapacity());
        }
    };

    auto waitOutputs = [&](size_t count) {
        std::unique_lock lk(mu);
        assert(cv.wait_for(lk, std::chrono::seconds(5), [&] { return outputs.size() >= count; }));
    };

    auto waitIdle = [&] {
        if (enc.waitUntilIdle()) return;
        std::unique_lock lk(mu);
        assert(cv.wait_for(lk, std::chrono::seconds(5), [&] { return enc.isIdle(); }));
    };

    // Phase 1: Encode 8 frames before soft threshold.
    uint64_t nextIdx = 1;
    int64_t prevPts = 0;
    for (int i = 0; i < 8; ++i, ++nextIdx) {
        CVPixelBufferRef buf = createNV12Buffer(fmt.width, fmt.height, int(nextIdx));
        submitSync(nextIdx, buf);
        CVPixelBufferRelease(buf);
        const int64_t pts = enc.lastPts();
        assert(pts > prevPts);
        prevPts = pts;
    }
    waitOutputs(8);
    waitIdle();
    assert(enc.encodedInSession() == 8 && enc.isIdle() && !enc.failed());
    assert(!enc.needsKeepalive(nowUS() + 1000000)); // below softThreshold (10)

    // Phase 2: Change bitrate via setRate() and verify tracking + invalid rejection.
    assert(enc.setRate(20000));
    assert(enc.rateKbps() == 20000);
    assert(!enc.setRate(499) && enc.rateKbps() == 20000);
    assert(!enc.setRate(fmt.kbps + 1) && enc.rateKbps() == 20000);

    // Encode frames 9 and 10 to hit softThreshold (10).
    for (int i = 0; i < 2; ++i, ++nextIdx) {
        CVPixelBufferRef buf = createNV12Buffer(fmt.width, fmt.height, int(nextIdx));
        submitSync(nextIdx, buf);
        CVPixelBufferRelease(buf);
        const int64_t pts = enc.lastPts();
        assert(pts > prevPts);
        prevPts = pts;
    }
    waitOutputs(10);
    waitIdle();
    assert(enc.encodedInSession() == 10 && enc.isIdle());
    uint64_t lastDoneUs = 0;
    {
        std::lock_guard lk(mu);
        lastDoneUs = outputs.back().encoded;
    }
    assert(!enc.needsKeepalive(lastDoneUs + 100000)); // < 250 ms idle
    assert(enc.needsKeepalive(lastDoneUs + 250000));  // >= 250 ms idle

    // Phase 3: Deterministically verify recycleSession() fails safely when busy (inFlight > 0)
    // and wakeOnIdle fires when that in-flight frame finishes.
    {
        std::lock_guard lk(mu);
        pauseAtIndex = nextIdx;
        pausedInCallback = false;
        releaseCallback = false;
    }
    CVPixelBufferRef busyBuf = createNV12Buffer(fmt.width, fmt.height, int(nextIdx));
    submitSync(nextIdx, busyBuf);
    CVPixelBufferRelease(busyBuf);
    assert(enc.lastPts() > prevPts);
    prevPts = enc.lastPts();
    ++nextIdx;

    {
        std::unique_lock lk(mu);
        assert(cv.wait_for(lk, std::chrono::seconds(5), [&] { return pausedInCallback; }));
    }
    assert(!enc.isIdle() && enc.inFlightCount() >= 1);
    assert(!enc.recycleSession()); // MUST refuse safely while inFlight > 0
    assert(!enc.failed() && enc.recycleCount() == 0);
    const unsigned wakesBefore = [&] { std::lock_guard lk(mu); return idleWakes; }();
    assert(!enc.waitUntilIdle()); // Arms one-shot idle wake

    {
        std::lock_guard lk(mu);
        releaseCallback = true;
    }
    cv.notify_all();
    {
        std::unique_lock lk(mu);
        assert(cv.wait_for(lk, std::chrono::seconds(5), [&] { return idleWakes > wakesBefore; }));
    }
    assert(enc.isIdle() && enc.encodedInSession() == 11);

    // Phase 4: Recycle session while idle.
    const int64_t ptsBeforeRecycle = enc.lastPts();
    assert(enc.recycleSession());
    assert(!enc.failed());
    assert(enc.recycleCount() == 1);
    assert(enc.encodedInSession() == 0);
    assert(enc.rateKbps() == 20000); // Preserved across recycle!
    assert(enc.isIdle());
    assert(enc.lastPts() == ptsBeforeRecycle);
    assert(!enc.needsKeepalive(nowUS() + 1000000));

    // Phase 5: Encode 10 more frames after recycle. First must be IDR with sets[0..2] > 0.
    const size_t firstPostRecycleIdx = outputs.size();
    for (int i = 0; i < 10; ++i, ++nextIdx) {
        CVPixelBufferRef buf = createNV12Buffer(fmt.width, fmt.height, int(nextIdx));
        submitSync(nextIdx, buf);
        CVPixelBufferRelease(buf);
        const int64_t pts = enc.lastPts();
        assert(pts > prevPts);
        prevPts = pts;
    }
    waitOutputs(21);
    waitIdle();
    assert(enc.encodedInSession() == 10 && !enc.failed());

    // Phase 6: Change rate again, perform a second recycle, and encode 4 more frames.
    assert(enc.setRate(30000) && enc.rateKbps() == 30000);
    const int64_t ptsBeforeSecondRecycle = enc.lastPts();
    assert(enc.recycleSession());
    assert(enc.recycleCount() == 2 && enc.encodedInSession() == 0 && enc.rateKbps() == 30000);
    const size_t secondPostRecycleIdx = outputs.size();
    for (int i = 0; i < 4; ++i, ++nextIdx) {
        CVPixelBufferRef buf = createNV12Buffer(fmt.width, fmt.height, int(nextIdx));
        submitSync(nextIdx, buf);
        CVPixelBufferRelease(buf);
        assert(enc.lastPts() > ptsBeforeSecondRecycle);
        assert(enc.lastPts() > prevPts);
        prevPts = enc.lastPts();
    }
    waitOutputs(25);
    waitIdle();
    assert(enc.encodedInSession() == 4 && !enc.failed());

    // Phase 7: Decode ALL 25 frames continuously through ONE VTDecompressionSession!
    LiveHevcDecoder decoder(fmt.width, fmt.height, fmt.fps);
    {
        std::lock_guard lk(mu);
        assert(outputs.size() == 25);
        for (size_t i = 0; i < outputs.size(); ++i) {
            const bool expectKey = (i == 0 || i == firstPostRecycleIdx || i == secondPostRecycleIdx);
            if (expectKey) {
                assert(outputs[i].sets[0] > 0 && outputs[i].sets[1] > 0 && outputs[i].sets[2] > 0);
            }
            decoder.decode(outputs[i], expectKey);
        }
    }
    assert(decoder.finishAndCount() == 25);

    enc.finish();
    assert(!enc.failed());
    assert(!enc.recycleSession()); // Refuses cleanly after finish()
}

void testLiveH264Refused() {
    constexpr StreamFormat fmt{1280, 720, 60, 20000, false};
    std::mutex mu;
    std::condition_variable cv;
    unsigned received = 0;
    Encoder enc(fmt, [&](Frame&&) {
        {
            std::lock_guard lk(mu);
            ++received;
        }
        cv.notify_all();
    });
    assert(enc.open());
    for (uint64_t idx = 1; idx <= 3; ++idx) {
        CVPixelBufferRef buf = createNV12Buffer(fmt.width, fmt.height, int(idx));
        const uint64_t t = nowUS();
        assert(enc.encode(buf, idx, t, t, t + 16666));
        CVPixelBufferRelease(buf);
    }
    {
        std::unique_lock lk(mu);
        assert(cv.wait_for(lk, std::chrono::seconds(5), [&] { return received == 3; }));
    }
    for (int i = 0; i < 200 && !enc.isIdle(); ++i) usleep(1000);
    assert(enc.isIdle() && enc.encodedInSession() == 3);
    assert(!enc.needsKeepalive(nowUS() + 10000000));
    assert(!enc.recycleSession());
    assert(!enc.failed() && enc.recycleCount() == 0);
    enc.finish();
}
} // namespace

int main() {
    @autoreleasepool {
        alarm(60);
        testPolicyBoundaries();
        testLiveVideoToolboxRecycle(false); // 2-slot mode
        testLiveVideoToolboxRecycle(true);  // 1-slot mode
        testLiveH264Refused();
    }
    std::puts("PASS EncoderKeepalive policy boundaries + live VideoToolbox 2-slot/1-slot recycle + VTDecompressionSession continuity");
}

#else // UR_KEEPALIVE_HOST_TEST

// Deterministic mock-VT integration check covering:
// - recycleSession() fail-safe when VTCompressionSessionCreate / Prepare fails
// - exact AverageBitRate, DataRateLimits, ExpectedFrameRate=65535 on recycled session
// - real URHost (Host.mm) soft+idle heartbeat recycle
// - real URHost (Host.mm) hard-threshold busy-defer -> wakeOnIdle -> recycle -> encode
//   in BOTH 4K120 (with wakeOnCapacity) and 1440p60 (without wakeOnCapacity), plus H.264 exclusion
// - 1-slot Encoder hard-threshold busy-defer + recycle without deadlock
#include "Endpoints.hpp"
#include "Pattern.hpp"
#include <poll.h>
#include <sys/socket.h>
#include <unistd.h>

#if !defined(UR_STILL_CPU) || !defined(UR_ADMISSION_ACTIVE) || defined(NDEBUG)
#error "Host keepalive test requires UR_STILL_CPU, UR_ADMISSION_ACTIVE, and assertions"
#endif

namespace mock {
std::atomic<uint64_t> now{1000};
std::mutex lock;
struct SessionRecord {
    int id = 0;
    int width = 0, height = 0;
    CMVideoCodecType codec = 0;
    int64_t averageBitRate = 0;
    int64_t dataRateLimitBytes = 0;
    int expectedFrameRate = 0;
    bool invalidated = false;
    bool released = false;
};
struct Shot {
    int sessionId = 0;
    int64_t tick = 0;
    bool sync = false;
    VTCompressionOutputHandler output = nil;
};
std::vector<SessionRecord*> sessions;
std::vector<Shot> shots;
int nextSessionId = 1;
bool failNextCreate = false;
bool failNextPrepare = false;
int mockWidth = 3840;
int mockHeight = 2160;

void reset(int w = 3840, int h = 2160) {
    std::lock_guard guard(lock);
    for (auto& s : shots) assert(!s.output);
    shots.clear();
    for (auto *rec : sessions) {
        assert(rec->invalidated && rec->released);
        delete rec;
    }
    sessions.clear();
    nextSessionId = 1;
    failNextCreate = false;
    failNextPrepare = false;
    mockWidth = w;
    mockHeight = h;
    now = 1000;
}

unsigned shotCount() {
    std::lock_guard guard(lock);
    return unsigned(shots.size());
}

unsigned liveSessions() {
    std::lock_guard guard(lock);
    unsigned n = 0;
    for (auto *rec : sessions) n += (!rec->invalidated && !rec->released);
    return n;
}

Shot shotAt(unsigned ordinal) {
    std::lock_guard guard(lock);
    assert(ordinal && ordinal <= shots.size());
    return shots[ordinal - 1];
}

void finish(unsigned ordinal, bool drop = false) {
    VTCompressionOutputHandler cb;
    {
        std::lock_guard guard(lock);
        auto& s = shots.at(ordinal - 1);
        cb = s.output;
        s.output = nil;
    }
    assert(cb);
    if (drop) {
        cb(noErr, kVTEncodeInfo_FrameDropped, nullptr);
        return;
    }
    uint8_t bytes[16]{};
    CMBlockBufferRef block = nullptr;
    assert(CMBlockBufferCreateWithMemoryBlock(nullptr, bytes, sizeof bytes, kCFAllocatorNull,
        nullptr, 0, sizeof bytes, 0, &block) == noErr);
    cb(noErr, 0, reinterpret_cast<CMSampleBufferRef>(block));
    CFRelease(block);
}

OSStatus create(CFAllocatorRef, int32_t w, int32_t h, CMVideoCodecType codec,
                CFDictionaryRef, CFDictionaryRef, CFAllocatorRef, VTCompressionOutputCallback,
                void*, VTCompressionSessionRef *session) {
    std::lock_guard guard(lock);
    if (failNextCreate) {
        failNextCreate = false;
        return -12908;
    }
    auto *rec = new SessionRecord{};
    rec->id = nextSessionId++;
    rec->width = w;
    rec->height = h;
    rec->codec = codec;
    sessions.push_back(rec);
    *session = reinterpret_cast<VTCompressionSessionRef>(rec);
    return noErr;
}

OSStatus setProp(VTCompressionSessionRef session, CFStringRef key, CFTypeRef value) {
    std::lock_guard guard(lock);
    auto *rec = reinterpret_cast<SessionRecord*>(session);
    assert(rec && !rec->invalidated);
    if (CFEqual(key, kVTCompressionPropertyKey_AverageBitRate)) {
        rec->averageBitRate = [(__bridge NSNumber*)value longLongValue];
    } else if (CFEqual(key, kVTCompressionPropertyKey_ExpectedFrameRate)) {
        rec->expectedFrameRate = [(__bridge NSNumber*)value intValue];
    } else if (CFEqual(key, kVTCompressionPropertyKey_DataRateLimits)) {
        NSArray *arr = (__bridge NSArray*)value;
        assert(arr.count == 2);
        rec->dataRateLimitBytes = [arr[0] longLongValue];
    }
    return noErr;
}

OSStatus setProps(VTCompressionSessionRef session, CFDictionaryRef dict) {
    NSDictionary *d = (__bridge NSDictionary*)dict;
    for (id key in d) {
        OSStatus st = setProp(session, (__bridge CFStringRef)key, (__bridge CFTypeRef)d[key]);
        if (st != noErr) return st;
    }
    return noErr;
}

OSStatus prepare(VTCompressionSessionRef session) {
    std::lock_guard guard(lock);
    auto *rec = reinterpret_cast<SessionRecord*>(session);
    assert(rec && !rec->invalidated);
    if (failNextPrepare) {
        failNextPrepare = false;
        return -12908;
    }
    return noErr;
}

OSStatus encode(VTCompressionSessionRef session, CVImageBufferRef, CMTime pts, CMTime,
                CFDictionaryRef options, VTEncodeInfoFlags*, VTCompressionOutputHandler output) {
    std::lock_guard guard(lock);
    auto *rec = reinterpret_cast<SessionRecord*>(session);
    assert(rec && !rec->invalidated && !rec->released);
    assert(pts.value > 0);
    const bool sync = options && CFDictionaryGetValue(options,
        kVTEncodeFrameOptionKey_ForceKeyFrame) == kCFBooleanTrue;
    shots.push_back({rec->id, pts.value, sync, output});
    return noErr;
}

OSStatus flush(VTCompressionSessionRef, CMTime) {
    const auto n = shotCount();
    for (unsigned i = 1; i <= n; ++i) {
        bool pending = false;
        {
            std::lock_guard guard(lock);
            pending = shots.at(i - 1).output != nil;
        }
        if (pending) finish(i, true);
    }
    return noErr;
}

void invalidate(VTCompressionSessionRef session) {
    std::lock_guard guard(lock);
    auto *rec = reinterpret_cast<SessionRecord*>(session);
    assert(rec && !rec->invalidated);
    rec->invalidated = true;
}

void releaseSession(CFTypeRef obj) {
    std::lock_guard guard(lock);
    for (auto *rec : sessions) {
        if (reinterpret_cast<CFTypeRef>(rec) == obj) {
            assert(rec->invalidated && !rec->released);
            rec->released = true;
            return;
        }
    }
    CFRelease(obj);
}

OSStatus parameter(CMFormatDescriptionRef, int, const uint8_t **ptr, size_t *length, size_t*, int *nal) {
    static const uint8_t data[2] = {1, 2};
    *ptr = data;
    *length = sizeof data;
    *nal = 4;
    return noErr;
}
} // namespace mock

namespace ur { uint64_t simulatedKeepaliveNow() { return mock::now.load(); } }

#define nowUS() simulatedKeepaliveNow()
#define VTCompressionSessionCreate mock::create
#define VTCompressionSessionPrepareToEncodeFrames mock::prepare
#define VTSessionSetProperty mock::setProp
#define VTSessionSetProperties mock::setProps
#define VTCompressionSessionEncodeFrameWithOutputHandler mock::encode
#define VTCompressionSessionCompleteFrames mock::flush
#define VTCompressionSessionInvalidate mock::invalidate
#define CFRelease mock::releaseSession
#define CVPixelBufferGetWidth(b) size_t(mock::mockWidth)
#define CVPixelBufferGetHeight(b) size_t(mock::mockHeight)
#define CVPixelBufferGetPixelFormatType(b) kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
#define CMSampleBufferGetDataBuffer(b) reinterpret_cast<CMBlockBufferRef>(b)
#define CMSampleBufferGetFormatDescription(b) reinterpret_cast<CMFormatDescriptionRef>(b)
#define CMSampleBufferGetSampleAttachmentsArray(...) nullptr
#define CMVideoFormatDescriptionGetHEVCParameterSetAtIndex mock::parameter
#define CMVideoFormatDescriptionGetH264ParameterSetAtIndex mock::parameter
#include "Encoder.mm"
#undef CMVideoFormatDescriptionGetH264ParameterSetAtIndex
#undef CMVideoFormatDescriptionGetHEVCParameterSetAtIndex
#undef CMSampleBufferGetSampleAttachmentsArray
#undef CMSampleBufferGetFormatDescription
#undef CMSampleBufferGetDataBuffer
#undef CVPixelBufferGetPixelFormatType
#undef CVPixelBufferGetHeight
#undef CVPixelBufferGetWidth
#undef CFRelease
#undef VTCompressionSessionInvalidate
#undef VTCompressionSessionCompleteFrames
#undef VTCompressionSessionEncodeFrameWithOutputHandler
#undef VTSessionSetProperties
#undef VTSessionSetProperty
#undef VTCompressionSessionPrepareToEncodeFrames
#undef VTCompressionSessionCreate

#include "Host.mm"
#undef nowUS

@interface URHost (KeepaliveTest)
- (void)configureKeepaliveSoft:(uint64_t)soft hard:(uint64_t)hard idleUs:(uint64_t)idleUs;
- (void)feedAt:(uint64_t)time;
- (uint64_t)recycleCount;
- (uint64_t)encodedInSession;
- (bool)encoderIdle;
- (void)drainQueue;
- (void)drainStopped;
@end

@implementation URHost (KeepaliveTest)
- (void)configureKeepaliveSoft:(uint64_t)soft hard:(uint64_t)hard idleUs:(uint64_t)idleUs {
    dispatch_sync(_queue, ^{
        assert(self->_encoder);
        self->_encoder->setKeepalivePolicy(
            ur::EncoderKeepalive(self->_link->format.hevc, self->_authentication, soft, hard, idleUs));
    });
}
- (void)feedAt:(uint64_t)time {
    dispatch_sync(_queue, ^{
        assert(self->_encoder && self->_link->alive() && time >= mock::now);
        mock::now = time;
        auto frame = self->_fixture->frame(int(self->_sourceID + 1));
        [self capture:frame.get() time:time];
    });
}
- (uint64_t)recycleCount {
    __block uint64_t n = 0;
    dispatch_sync(_queue, ^{ n = self->_encoder ? self->_encoder->recycleCount() : 0; });
    return n;
}
- (uint64_t)encodedInSession {
    __block uint64_t n = 0;
    dispatch_sync(_queue, ^{ n = self->_encoder ? self->_encoder->encodedInSession() : 0; });
    return n;
}
- (bool)encoderIdle {
    __block bool idle = false;
    dispatch_sync(_queue, ^{ idle = self->_encoder && self->_encoder->isIdle(); });
    return idle;
}
- (void)drainQueue {
    dispatch_sync(_queue, ^{});
}
- (void)drainStopped {
    dispatch_sync(_queue, ^{ assert(!self->_encoder); });
    dispatch_sync(_queue, ^{});
}
@end

namespace {
using namespace ur;

void eventually(auto predicate) {
    for (int i = 0; i < 2000; ++i) {
        if (predicate()) return;
        usleep(1000);
    }
    assert(false && "Timed out waiting for simulated keepalive pipeline");
}

void testMockFailSafeAndProperties() {
    mock::reset(3840, 2160);
    unsigned outputs = 0;
    Encoder enc({3840, 2160, 120, 100000, true}, [&](Frame&&) { ++outputs; });
    enc.setKeepalivePolicy(EncoderKeepalive(true, false, 2, 4, 250000));
    assert(enc.open());
    assert(mock::liveSessions() == 1);
    auto img = URPattern(3840, 2160).frame(1);

    // Encode 4 frames and change rate to 50 Mbps.
    assert(enc.setRate(50000) && enc.rateKbps() == 50000);
    for (uint64_t i = 1; i <= 4; ++i) {
        mock::now = i * 10000;
        assert(enc.encode(img.get(), i, mock::now, mock::now, mock::now + 8333));
        mock::finish(unsigned(i));
    }
    assert(outputs == 4 && enc.encodedInSession() == 4 && enc.isIdle());
    assert(enc.needsKeepalive(mock::now));

    // Fail-safe #1: VTCompressionSessionCreate fails -> keep original healthy session intact!
    mock::failNextCreate = true;
    assert(!enc.recycleSession());
    assert(!enc.failed() && enc.recycleCount() == 0 && enc.encodedInSession() == 4);
    assert(mock::liveSessions() == 1);
    // Automatic keepalive backs off for 30 s after a failed rebuild.
    assert(!enc.needsKeepalive(mock::now + 10'000'000));
    assert(enc.needsKeepalive(mock::now + 30'000'000));
    // Existing healthy session continues encoding normally.
    mock::now += 10000;
    assert(enc.encode(img.get(), 5, mock::now, mock::now, mock::now + 8333));
    assert(mock::shotAt(5).sessionId == 1);
    mock::finish(5);
    assert(enc.encodedInSession() == 5);

    // Fail-safe #2: VTCompressionSessionPrepareToEncodeFrames fails -> temp session cleanly freed!
    mock::failNextPrepare = true;
    assert(!enc.recycleSession());
    assert(!enc.failed() && enc.recycleCount() == 0 && enc.encodedInSession() == 5);
    assert(mock::liveSessions() == 1);
    assert(mock::sessions.back()->invalidated && mock::sessions.back()->released);

    // Succeed now: new session preserves 50 Mbps, speed=2, DataRateLimits=bitrate*3/16, ExpectedFrameRate=65535.
    assert(enc.recycleSession());
    assert(!enc.failed() && enc.recycleCount() == 1 && enc.encodedInSession() == 0);
    assert(mock::liveSessions() == 1);
    const auto *fresh = mock::sessions.back();
    assert(!fresh->invalidated && !fresh->released);
    assert(fresh->averageBitRate == 50000LL * 1000 * 2);
    assert(fresh->dataRateLimitBytes == (50000LL * 1000 * 2) * 3 / 16);
    assert(fresh->expectedFrameRate == 65535);
    // Old session #1 was invalidated & released.
    assert(mock::sessions[0]->invalidated && mock::sessions[0]->released);

    // Next frame goes to new session with ForceKeyFrame=@YES and strictly monotonic PTS!
    mock::now += 10000;
    assert(enc.encode(img.get(), 6, mock::now, mock::now, mock::now + 8333));
    const auto s5 = mock::shotAt(5);
    const auto s6 = mock::shotAt(6);
    assert(s6.sessionId == fresh->id && s6.sync && s6.tick > s5.tick);
    mock::finish(6);

    enc.finish();
    assert(!enc.failed() && mock::liveSessions() == 0);
}

struct HostFixture {
    Link link;
    URHost *host = nil;
    int fd = -1;
    uint64_t pingSeq = 0;

    HostFixture(int w, int h, int fps, bool hevc) {
        mock::reset(w, h);
        unsetenv("UR_DROP_DECODE");
        unsetenv("UR_DROP_FIRST");
        setenv("UR_SINGLE_FRAME", "1", 1);
        link = std::make_shared<Channel>(StreamFormat{w, h, fps, 100000, hevc});
        fd = link->openPair();
        assert(fd >= 0);
        timeval tv{2, 0};
        assert(!setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv));
        host = [[URHost alloc] initWithLink:link display:1 authentication:false];
        [host start];
        eventually([] { return mock::shotCount() == 1; });
    }
    ~HostFixture() {
        [host stop];
        [host drainStopped];
        close(fd);
        host = nil;
        assert(mock::liveSessions() == 0 && live == 0);
    }

    Packet receiveVideo(uint64_t expectedSeq) {
        const uint32_t expectedSize = link->format.hevc ? 22 : 20;
        for (;;) {
            Packet p{};
            assert(recv(fd, &p, sizeof p, MSG_WAITALL) == sizeof p);
            if (p.kind == pong) continue;
            assert(p.kind == video && p.seq == expectedSeq && p.size == expectedSize);
            uint8_t payload[22];
            assert(recv(fd, payload, p.size, MSG_WAITALL) == ssize_t(p.size));
            return p;
        }
    }

    void sendAck(uint64_t seq) {
        Packet p{.kind = ack, .seq = seq};
        assert(write(fd, &p, sizeof p) == sizeof p);
    }

    void sendHeartbeatAndSync() {
        const uint32_t expectedSize = link->format.hevc ? 22 : 20;
        Packet pingPkt{.kind = ping, .seq = ++pingSeq, .display = stillTag};
        assert(write(fd, &pingPkt, sizeof pingPkt) == sizeof pingPkt);
        for (;;) {
            Packet reply{};
            assert(recv(fd, &reply, sizeof reply, MSG_WAITALL) == sizeof reply);
            if (reply.kind == pong && reply.seq == pingSeq) break;
            assert(reply.kind == video && reply.size == expectedSize);
            uint8_t payload[22];
            assert(recv(fd, payload, reply.size, MSG_WAITALL) == ssize_t(reply.size));
        }
        [host drainQueue];
    }
};

void testHostSoftIdleHeartbeatRecycle() {
    HostFixture h(3840, 2160, 120, true);
    [h.host configureKeepaliveSoft:2 hard:10 idleUs:250000];
    // Complete frame 1, feed & complete frame 2 -> sessionFrames == 2 (at softThreshold).
    mock::now = 5000;
    mock::finish(1);
    h.receiveVideo(1);
    h.sendAck(1);

    [h.host feedAt:20000];
    eventually([] { return mock::shotCount() == 2; });
    mock::now = 25000;
    mock::finish(2);
    h.receiveVideo(2);
    h.sendAck(2);
    assert([h.host encoderIdle] && [h.host encodedInSession] == 2 && [h.host recycleCount] == 0);

    // Heartbeat after 100 ms (< 250 ms idle gap): must NOT recycle yet.
    mock::now = 125000;
    h.sendHeartbeatAndSync();
    assert([h.host recycleCount] == 0 && [h.host encodedInSession] == 2);

    // Heartbeat after 250 ms idle gap: handleStillHeartbeat MUST recycle immediately!
    mock::now = 275000;
    h.sendHeartbeatAndSync();
    assert([h.host recycleCount] == 1 && [h.host encodedInSession] == 0);
    assert(mock::liveSessions() == 1);

    // Next motion frame encodes on session #2 with ForceKeyFrame=@YES and monotonic PTS!
    [h.host feedAt:300000];
    eventually([] { return mock::shotCount() == 3; });
    const auto s2 = mock::shotAt(2);
    const auto s3 = mock::shotAt(3);
    assert(s3.sessionId == 2 && s3.sync && s3.tick > s2.tick);
    mock::now = 305000;
    mock::finish(3);
    const auto pkt = h.receiveVideo(3);
    assert(pkt.sets[0] > 0 && pkt.sets[1] > 0 && pkt.sets[2] > 0);
}

void testHostHardThresholdBusyDeferAndWake(int w, int h, int fps) {
    // Exercises BOTH 4K120 (wakeOnCapacity active) AND 1440p60 (NO wakeOnCapacity!)
    HostFixture f(w, h, fps, true);
    [f.host configureKeepaliveSoft:2 hard:3 idleUs:250000];

    // Complete frames 1 & 2 cleanly.
    mock::now = 5000;
    mock::finish(1);
    f.receiveVideo(1);
    f.sendAck(1);

    [f.host feedAt:25000];
    eventually([] { return mock::shotCount() == 2; });
    mock::now = 30000;
    mock::finish(2);
    f.receiveVideo(2);
    f.sendAck(2);
    assert([f.host encodedInSession] == 2 && [f.host recycleCount] == 0);

    // Overlap frame 3 and frame 4 inside VT simultaneously (2-slot inFlight == 2).
    [f.host feedAt:50000];
    eventually([] { return mock::shotCount() == 3; });
    [f.host feedAt:70000];
    eventually([] { return mock::shotCount() == 4; });

    // Frame 3 finishes -> sessionFrames hits hardThreshold (3), while Frame 4 is STILL inFlight (inFlight == 1)!
    mock::now = 75000;
    mock::finish(3);
    f.receiveVideo(3);
    f.sendAck(3);
    [f.host drainQueue];
    assert([f.host encodedInSession] == 3 && ![f.host encoderIdle] && [f.host recycleCount] == 0);

    // Frame 5 arrives during continuous motion while Frame 4 is in flight:
    // pump MUST defer admission cleanly without submitting Frame 5 to session #1!
    [f.host feedAt:90000];
    [f.host drainQueue];
    assert(mock::shotCount() == 4 && [f.host recycleCount] == 0);

    // Frame 4 finishes -> inFlight drops 1 -> 0 -> wakeOnIdle MUST wake pump,
    // recycle session #1 -> #2, and immediately encode waiting Frame 5 as IDR!
    mock::now = 92000;
    mock::finish(4);
    f.receiveVideo(4);
    f.sendAck(4);

    eventually([] { return mock::shotCount() == 5; });
    assert([f.host recycleCount] == 1);
    const auto s4 = mock::shotAt(4);
    const auto s5 = mock::shotAt(5);
    assert(s4.sessionId == 1 && s5.sessionId == 2);
    assert(s5.sync && s5.tick > s4.tick);

    mock::now = 95000;
    mock::finish(5);
    const auto pkt5 = f.receiveVideo(5);
    assert(pkt5.sets[0] > 0 && pkt5.sets[1] > 0 && pkt5.sets[2] > 0);
    assert([f.host encodedInSession] == 1 && [f.host encoderIdle]);
}

void testHostH264NeverRecycles() {
    HostFixture f(3840, 2160, 60, false);
    [f.host configureKeepaliveSoft:1 hard:2 idleUs:1000];
    mock::now = 5000;
    mock::finish(1);
    f.receiveVideo(1);
    f.sendAck(1);
    [f.host feedAt:25000];
    eventually([] { return mock::shotCount() == 2; });
    mock::now = 30000;
    mock::finish(2);
    f.receiveVideo(2);
    f.sendAck(2);
    mock::now = 500000;
    f.sendHeartbeatAndSync();
    assert([f.host recycleCount] == 0);
    [f.host feedAt:520000];
    eventually([] { return mock::shotCount() == 3; });
    assert(mock::shotAt(3).sessionId == 1 && [f.host recycleCount] == 0);
    mock::finish(3);
    f.receiveVideo(3);
}

void testMockSingleSlotBusyDeferAndRecycle() {
    mock::reset(3840, 2160);
    unsigned capWakes = 0, idleWakes = 0, outputs = 0;
    Encoder enc({3840, 2160, 120, 100000, true}, [&](Frame&&) { ++outputs; });
    enc.wakeOnCapacity([&] { ++capWakes; });
    enc.wakeOnIdle([&] { ++idleWakes; });
    assert(enc.setSingleSlot() && enc.isSingleSlot());
    enc.setKeepalivePolicy(EncoderKeepalive(true, false, 2, 3, 250000));
    assert(enc.open());
    auto img = URPattern(3840, 2160).frame(1);

    // Encode 3 frames in 1-slot mode to hit hardThreshold (3).
    for (uint64_t i = 1; i <= 3; ++i) {
        mock::now = i * 10000;
        assert(enc.encode(img.get(), i, mock::now, mock::now, mock::now + 8333));
        assert(!enc.isIdle() && !enc.recycleSession());
        mock::finish(unsigned(i));
        assert(enc.isIdle());
    }
    assert(outputs == 3 && enc.encodedInSession() == 3 && enc.needsKeepalive(mock::now));

    // Simulate a failed recycle, followed by a frame submitted on the old session
    // while still above hardThreshold, then a busy waitUntilIdle() -> wakeOnIdle -> recycle.
    mock::failNextCreate = true;
    assert(!enc.recycleSession() && !enc.failed() && enc.recycleCount() == 0);
    mock::now += 10000;
    assert(enc.encode(img.get(), 4, mock::now, mock::now, mock::now + 8333));
    assert(!enc.isIdle() && !enc.waitUntilIdle());
    mock::finish(4);
    assert(idleWakes == 1 && enc.isIdle() && enc.waitUntilIdle());
    assert(enc.recycleSession() && enc.recycleCount() == 1 && enc.encodedInSession() == 0);

    // Next frame goes to session #2 as IDR with monotonic PTS.
    mock::now += 10000;
    assert(enc.encode(img.get(), 5, mock::now, mock::now, mock::now + 8333));
    const auto s4 = mock::shotAt(4);
    const auto s5 = mock::shotAt(5);
    assert(s4.sessionId == 1 && s5.sessionId == 2 && s5.sync && s5.tick > s4.tick);
    mock::finish(5);
    assert(capWakes == 0 && outputs == 5);
    enc.finish();
    assert(!enc.failed() && mock::liveSessions() == 0);
}
} // namespace

int main() {
    @autoreleasepool {
        alarm(30);
        testMockFailSafeAndProperties();
        testMockSingleSlotBusyDeferAndRecycle();
        testHostSoftIdleHeartbeatRecycle();
        testHostHardThresholdBusyDeferAndWake(3840, 2160, 120); // 4K120 (wakeOnCapacity + admission)
        testHostHardThresholdBusyDeferAndWake(3840, 2160, 60);  // 4K60 (no wakeOnCapacity)
        testHostH264NeverRecycles();
    }
    std::puts("PASS mock-VT fail-safe, rate/property preservation, and URHost soft/hard keepalive integration");
}

#endif // UR_KEEPALIVE_HOST_TEST
