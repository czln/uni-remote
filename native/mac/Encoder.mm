#import <Foundation/Foundation.h>
#include "Encoder.hpp"
#include <algorithm>

namespace ur {
Encoder::Encoder(StreamFormat f, OnFrame onFrame, OnDrop droppedFrame)
    : format(f), callback(std::move(onFrame)), onDrop(std::move(droppedFrame)),
      currentRateKbps(f.kbps)
#if !defined(UR_SYSTEM_LOGIN_ONLY) && !defined(UR_POOL_BENCH)
      , keepalivePolicy(f.hevc, false)
#endif
{}
Encoder::~Encoder() { finish(); }

#if !defined(UR_SYSTEM_LOGIN_ONLY) && !defined(UR_POOL_BENCH)
bool Encoder::setSingleSlot() {
    if (session || timebase) return false;
    dispatch_semaphore_t next = dispatch_semaphore_create(1);
    if (!next) return false;
    capacity = next;
    singleSlot = true;
#ifdef UR_ADMISSION_ACTIVE
    idleNotify = {};
#endif
    return true;
}
#endif

#ifdef UR_POOL_BENCH
bool Encoder::configurePoolTrial(unsigned slots, bool describeInput, std::span<uint64_t> stamps) {
    if (session || !trialStamps.empty() || (slots!=2 && slots!=3) || (!describeInput && slots!=2) ||
        stamps.empty() || stamps.size()>2048) return false;
    capacity=dispatch_semaphore_create(slots);
    if (!capacity) return false;
    describePoolInput=describeInput;
    trialStamps=stamps;
    return true;
}

CVPixelBufferPoolRef Encoder::poolForTrial() const {
    return session ? VTCompressionSessionGetPixelBufferPool(session) : nullptr;
}
#endif

VTCompressionSessionRef Encoder::createSession(int rateKbps, int& outTimebase) const {
    const auto [w, h, fps, kbps, hevc, hdr] = format;
    (void)kbps;
    if (hdr && !hevc) return nullptr;
    auto codec = hevc ? kCMVideoCodecType_HEVC : kCMVideoCodecType_H264;
    // Only the private benchmark build can select alternate rate-control experiments.
    int speed = 2;
    bool low = false;
#ifdef UR_COMPARE
    if (getenv("UR_TEST_SPEED")) speed = std::clamp(atoi(getenv("UR_TEST_SPEED")), 1, 4);
    low = getenv("UR_TEST_RTC") != nullptr;
#endif
    NSMutableDictionary *spec = [@{(__bridge id)kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder:@YES} mutableCopy];
    if (low) spec[(__bridge id)kVTVideoEncoderSpecification_EnableLowLatencyRateControl] = @YES;
    VTCompressionSessionRef next = nullptr;
#ifdef UR_POOL_BENCH
    if (trialStamps.empty() || w != 3840 || h != 2160 || fps != 120 || format.kbps != 100000 || !hevc || hdr)
        return nullptr;
    NSDictionary *attrs = describePoolInput ?
        @{(__bridge id)kCVPixelBufferWidthKey:@(w), (__bridge id)kCVPixelBufferHeightKey:@(h),
          (__bridge id)kCVPixelBufferPixelFormatTypeKey:@(kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange),
          (__bridge id)kCVPixelBufferIOSurfacePropertiesKey:@{}} : nil;
    if (VTCompressionSessionCreate(NULL, w, h, codec, (__bridge CFDictionaryRef)spec,
            (__bridge CFDictionaryRef)attrs, NULL, NULL, NULL, &next) || !next)
        return nullptr;
#else
    if (VTCompressionSessionCreate(NULL, w, h, codec, (__bridge CFDictionaryRef)spec,
            NULL, NULL, NULL, NULL, &next) || !next)
        return nullptr;
#endif
    auto destroy = [&]() -> VTCompressionSessionRef {
        VTCompressionSessionInvalidate(next);
        CFRelease(next);
        return nullptr;
    };
    auto set = [&](CFStringRef key, id value) {
        return VTSessionSetProperty(next, key, (__bridge CFTypeRef)value) == noErr;
    };
    // The encoder's pacing hint is deliberately separate from the original
    // capture clock. Keep timebase, AverageBitRate and DataRateLimits tied to
    // speed * fps so the per-frame bit budget and PTS rate control stay intact.
    // On Apple M4, ave.hevc holds full boost clock for ~3 * ExpectedFrameRate
    // frames before stepping down P-state (+4.6 to +7.1 ms/frame). Request the
    // maximum accepted HEVC ExpectedFrameRate (65535) with fallback to
    // speed * fps on older macOS/encoders while keeping H.264 level 5.2 caps.
    const int tb = speed * fps;
    int expected = tb;
    if (!hevc) {
        const int blocks = ((w + 15) / 16) * ((h + 15) / 16);
        expected = std::min(expected, 2073600 / blocks); // AVC level 5.2 macroblocks/s.
    }
    const int64_t bitrate = int64_t(rateKbps) * 1000 * speed;
    CFStringRef profile = hevc
        ? (hdr ? kVTProfileLevel_HEVC_Main10_AutoLevel : kVTProfileLevel_HEVC_Main_AutoLevel)
        : kVTProfileLevel_H264_High_AutoLevel;
    if (!set(kVTCompressionPropertyKey_RealTime, @YES) ||
        !set(kVTCompressionPropertyKey_AllowFrameReordering, @NO) ||
        !set(kVTCompressionPropertyKey_ProfileLevel, (__bridge id)profile) ||
        (hdr && !set(kVTCompressionPropertyKey_OutputBitDepth, @10)) ||
        !set(kVTCompressionPropertyKey_AverageBitRate, @(bitrate)) ||
        !(hevc ? (set(kVTCompressionPropertyKey_ExpectedFrameRate, @65535) ||
                  set(kVTCompressionPropertyKey_ExpectedFrameRate, @(expected)))
               : set(kVTCompressionPropertyKey_ExpectedFrameRate, @(expected))) ||
        !set(kVTCompressionPropertyKey_MaxKeyFrameInterval, @(INT_MAX))) return destroy();
    if (!low && !set(kVTCompressionPropertyKey_DataRateLimits, @[@(bitrate * 3 / 16), @1])) return destroy();
    if (low && !hevc) set(kVTCompressionPropertyKey_EnableLTR, @NO);
#ifdef UR_COMPARE
    if (getenv("UR_TEST_SPEED_HINT") &&
        !set(kVTCompressionPropertyKey_PrioritizeEncodingSpeedOverQuality, @YES)) return destroy();
    if (getenv("UR_TEST_DELAY_LIMIT") &&
        !set(kVTCompressionPropertyKey_MaxFrameDelayCount, @1)) return destroy();
#endif
    if (hdr) {
        if (!set(kVTCompressionPropertyKey_ColorPrimaries, (__bridge id)kCVImageBufferColorPrimaries_ITU_R_2020) ||
            !set(kVTCompressionPropertyKey_TransferFunction, (__bridge id)kCVImageBufferTransferFunction_SMPTE_ST_2084_PQ) ||
            !set(kVTCompressionPropertyKey_YCbCrMatrix, (__bridge id)kCVImageBufferYCbCrMatrix_ITU_R_2020))
            return destroy();
        if (@available(macOS 14.0, *)) {
            set(kVTCompressionPropertyKey_HDRMetadataInsertionMode, (__bridge id)kVTHDRMetadataInsertionMode_Auto);
        }
    } else {
        set(kVTCompressionPropertyKey_ColorPrimaries, (__bridge id)kCVImageBufferColorPrimaries_ITU_R_709_2);
        set(kVTCompressionPropertyKey_TransferFunction, (__bridge id)kCVImageBufferTransferFunction_ITU_R_709_2);
        set(kVTCompressionPropertyKey_YCbCrMatrix, (__bridge id)kCVImageBufferYCbCrMatrix_ITU_R_709_2);
    }
    if (VTCompressionSessionPrepareToEncodeFrames(next) != noErr) return destroy();
    outTimebase = tb;
    return next;
}

bool Encoder::open() {
    const auto [w, h, fps, kbps, hevc, hdr] = format;
    if (session || w < 16 || h < 16 || w > 3840 || h > 3840 || w % 2 || h % 2 ||
        fps < 1 || fps > 120 || kbps < 500 || kbps > 200000 || (hdr && !hevc)) return false;
    int nextTimebase = 0;
    VTCompressionSessionRef next = createSession(currentRateKbps, nextTimebase);
    if (!next) return false;
    session = next;
    timebase = nextTimebase;
    return true;
}

#if !defined(UR_SYSTEM_LOGIN_ONLY) && !defined(UR_POOL_BENCH)
bool Encoder::recycleSession() {
    if (!session || error.load() || inFlight.load(std::memory_order_acquire) != 0 || !format.hevc)
        return false;
    int nextTimebase = 0;
    VTCompressionSessionRef nextSession = createSession(currentRateKbps, nextTimebase);
    if (!nextSession) {
        // Fail-safe: keep the existing healthy session untouched and back off
        // automatic keepalive probes for 30 s so steady streaming is not stalled.
        recycleCooldownUntil = nowUS() + 30'000'000ULL;
        return false;
    }
    VTCompressionSessionRef oldSession = session;
    session = nextSession;
    timebase = nextTimebase;
    sessionFrames.store(0, std::memory_order_release);
    requireSync.store(true, std::memory_order_release);
    recycles.fetch_add(1, std::memory_order_relaxed);
    recycleCooldownUntil = 0;
#ifdef UR_ADMISSION_ACTIVE
    pressure.reset();
    retryAt = 0;
#endif
    VTCompressionSessionInvalidate(oldSession);
    CFRelease(oldSession);
    return true;
}
#endif

bool Encoder::setRate(int kbps) {
    if (!session || error || kbps<500 || kbps>format.kbps || timebase<format.fps) return false;
    // Keep the same relationship between the VT timebase and the actual
    // frame budget. Do not renegotiate the format or restart the GOP.
    const int64_t limit=int64_t(kbps)*1000*timebase/format.fps;
    NSDictionary *props=@{(__bridge id)kVTCompressionPropertyKey_AverageBitRate:@(limit),
        (__bridge id)kVTCompressionPropertyKey_DataRateLimits:@[@(limit*3/16),@1]};
    if (VTSessionSetProperties(session,(__bridge CFDictionaryRef)props)!=noErr) return false;
    currentRateKbps = kbps;
    return true;
}

bool Encoder::copy(CMSampleBufferRef sample, Frame &frame) {
    CMBlockBufferRef block = CMSampleBufferGetDataBuffer(sample);
    CMFormatDescriptionRef desc = CMSampleBufferGetFormatDescription(sample);
    const size_t size = block ? CMBlockBufferGetDataLength(block) : 0;
    if (!desc || !size || size > maxPayload) return false;
    CFArrayRef atts = CMSampleBufferGetSampleAttachmentsArray(sample,false);
    bool syncFrame = !atts || !CFArrayGetCount(atts) ||
        CFDictionaryGetValue((CFDictionaryRef)CFArrayGetValueAtIndex(atts,0),kCMSampleAttachmentKey_NotSync) != kCFBooleanTrue;
    const uint8_t *data[3] = {};
    size_t prefix = 0;
    if (syncFrame) {
        const int count = format.hevc ? 3 : 2;
        for (int i = 0; i < count; ++i) {
            size_t length = 0;
            int nal = 0;
            OSStatus status = format.hevc
                ? CMVideoFormatDescriptionGetHEVCParameterSetAtIndex(desc,i,&data[i],&length,NULL,&nal)
                : CMVideoFormatDescriptionGetH264ParameterSetAtIndex(desc,i,&data[i],&length,NULL,&nal);
            if (status || !length || length > maxParameter || nal != 4) return false;
            frame.sets[i] = (uint32_t)length;
            prefix += length;
        }
    }
    frame.bytes.resize(prefix + size);
    uint8_t *out = frame.bytes.data();
    for (int i = 0; i < 3 && frame.sets[i]; ++i) {
        memcpy(out,data[i],frame.sets[i]);
        out += frame.sets[i];
    }
    return CMBlockBufferCopyDataBytes(block,0,size,out) == noErr;
}

#ifdef UR_ADMISSION_ACTIVE
void Encoder::releaseTimed(uint64_t index,uint64_t published) {
    using Completion=AdmissionTiming<>::Completion;
    const auto action=timing.complete(index,published);
    if (action==Completion::invalid) { error=true; return; }
    releaseCapacity();
    if (action==Completion::wake) idleNotify();
}
#endif

bool Encoder::encode(CVPixelBufferRef buffer, uint64_t index, uint64_t display, uint64_t capture, uint64_t deadline) {
#ifdef UR_ADMISSION_ACTIVE
    retryAt=0;
#endif
    if (!session || error || !buffer || index<=lastInput) return false;
#ifdef UR_POOL_BENCH
    if (index>trialStamps.size()) {error=true; return false;}
#endif
    const OSType pixelFormat = CVPixelBufferGetPixelFormatType(buffer);
    const bool validPixelFormat = format.hdr
        ? (pixelFormat == kCVPixelFormatType_420YpCbCr10BiPlanarVideoRange ||
           pixelFormat == kCVPixelFormatType_64RGBAHalf)
        : (pixelFormat == kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange);
    if (CVPixelBufferGetWidth(buffer) != size_t(format.width) ||
        CVPixelBufferGetHeight(buffer) != size_t(format.height) ||
        !validPixelFormat) {
        error = true;
        return false;
    }
#ifdef UR_ENCODER_WAKE_ACTIVE
    if (notify && deadline) {
        if (!wake.acquire([this] {return dispatch_semaphore_wait(capacity,DISPATCH_TIME_NOW)==0;}))
            return false;
    } else {
#endif
    uint64_t arrival=nowUS();
    // A short wait keeps the hardware fed without adding a full frame of delay.
    unsigned admission=350000;
#ifdef UR_COMPARE
    if (getenv("UR_TEST_WAIT")) admission=std::clamp(atoi(getenv("UR_TEST_WAIT")),0,100)*10000;
#endif
    const uint64_t wait=deadline>arrival ? std::min<uint64_t>(deadline-arrival,admission/format.fps) : 0;
    if (dispatch_semaphore_wait(capacity,dispatch_time(DISPATCH_TIME_NOW,wait*1000))) return false;
#ifdef UR_ENCODER_WAKE_ACTIVE
    }
#endif
    if (error) {
#ifdef UR_ENCODER_WAKE_ACTIVE
        releaseCapacity();
#else
        dispatch_semaphore_signal(capacity);
#endif
        return false;
    }
    const uint64_t submit = nowUS();
#ifdef UR_ADMISSION_ACTIVE
    // A zero-deadline still refresh is always a single nonblocking try.
    // Single-slot mode has no second overlapping slot in VT to defer.
    // Deferral leaves the PTS, keyframe request and source index untouched.
    const bool timed = deadline && idleNotify && !singleSlot;
    if (!deadline && idleNotify && !singleSlot) creditBlocked();
#if defined(UR_PRESSURE_FORCE_TIMING)
#if !defined(UR_STILL_CPU) || !defined(UR_FIXTURE)
#error "Unconditional timing is only for the synthetic CPU harness"
#endif
    auto *policy=static_cast<AdmissionPressure*>(nullptr);
#else
    auto *policy=&pressure;
#endif
    if (timed && !timing.begin(index,capture,submit,retryAt,policy)) {
        if (!retryAt) error=true;
        releaseCapacity();
        return false;
    }
#endif
    // Preserve elapsed source ticks when an overloaded encoder skips input.
    // Compressing away the missed ticks would also cut the bit budget.
    counter+=std::min<uint64_t>(index-lastInput,format.fps);
    lastInput=index;
    bool key = requireSync.exchange(false);
    NSDictionary *options = key ? @{(__bridge id)kVTEncodeFrameOptionKey_ForceKeyFrame:@YES} : nil;
#ifdef UR_POOL_BENCH
    // Stamp after the semaphore and any keyframe setup, separately from
    // the admission attempt and the original Frame::submit timestamp.
    trialStamps[index-1]=nowUS();
#endif
    inFlight.fetch_add(1, std::memory_order_seq_cst);
    noteEncodeActivity(submit);
    OSStatus result = VTCompressionSessionEncodeFrameWithOutputHandler(
        session,buffer, CMTimeMake(counter,timebase), kCMTimeInvalid,
        (__bridge CFDictionaryRef)options,NULL,^(OSStatus status, VTEncodeInfoFlags flags,CMSampleBufferRef sample) {
            @autoreleasepool {
#ifdef UR_FIXTURE
                // Deterministically exercise the idle desktop recovery path.
                if (index==1 && getenv("UR_SINGLE_FRAME") && getenv("UR_DROP_FIRST"))
                    flags|=kVTEncodeInfo_FrameDropped;
#endif
#ifdef UR_ADMISSION_ACTIVE
                uint64_t published=0;
#endif
                if (status) error = true;
                else if (!sample || (flags & kVTEncodeInfo_FrameDropped)) {
                    ++dropped;
                    if (key) requireSync = true;
#ifdef UR_ADMISSION_ACTIVE
                    if (timed) published=nowUS();
#endif
                    if (onDrop) onDrop(index);
                } else {
                    const uint64_t doneUs = nowUS();
                    Frame frame{index,display,capture,submit,doneUs,{},{}};
                    if (!copy(sample,frame)) error = true;
                    else {
                        sessionFrames.fetch_add(1, std::memory_order_release);
                        noteEncodeActivity(doneUs);
#ifdef UR_ADMISSION_ACTIVE
                        if (timed) published=nowUS();
#endif
                        callback(std::move(frame));
                    }
                }
#ifdef UR_ENCODER_WAKE_ACTIVE
                // Keep the slot through writeFrame/onDrop. In particular,
                // update _encoded before any newly woken pump checks credit.
#ifdef UR_ADMISSION_ACTIVE
                if (timed) {
                    releaseTimed(index,published ? published : nowUS());
                } else
#endif
                releaseCapacity();
#else
                dispatch_semaphore_signal(capacity);
#endif
                const bool becameIdle = inFlight.fetch_sub(1, std::memory_order_seq_cst) == 1;
#if !defined(UR_SYSTEM_LOGIN_ONLY) && !defined(UR_POOL_BENCH)
                if (becameIdle) notifyIdle();
#else
                (void)becameIdle;
#endif
            }
        });
    if (result != noErr) {
        error = true;
#ifdef UR_ADMISSION_ACTIVE
        if (timed) {
            releaseTimed(index,nowUS());
        } else
#endif
#ifdef UR_ENCODER_WAKE_ACTIVE
        releaseCapacity();
#else
        dispatch_semaphore_signal(capacity);
#endif
        const bool becameIdle = inFlight.fetch_sub(1, std::memory_order_seq_cst) == 1;
#if !defined(UR_SYSTEM_LOGIN_ONLY) && !defined(UR_POOL_BENCH)
        if (becameIdle) notifyIdle();
#else
        (void)becameIdle;
#endif
        return false;
    }
    return true;
}

void Encoder::finish() {
    if (!session) return;
#ifdef UR_POOL_BENCH
    if (VTCompressionSessionCompleteFrames(session,kCMTimeInvalid)) error=true;
#else
    VTCompressionSessionCompleteFrames(session,kCMTimeInvalid);
#endif
    VTCompressionSessionInvalidate(session);
    CFRelease(session);
    session = nullptr;
}
}
