#import <Foundation/Foundation.h>
#include "Encoder.hpp"
#include <algorithm>

namespace ur {
Encoder::Encoder(StreamFormat f, OnFrame onFrame, OnDrop droppedFrame)
    : format(f), callback(std::move(onFrame)), onDrop(std::move(droppedFrame)) {}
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

bool Encoder::open() {
    const auto [w,h,fps,kbps,hevc] = format;
    if (session || w < 16 || h < 16 || w > 3840 || h > 3840 || w%2 || h%2 ||
        fps < 1 || fps > 120 || kbps < 500 || kbps > 200000) return false;
    auto codec = hevc ? kCMVideoCodecType_HEVC : kCMVideoCodecType_H264;
    // Only the private benchmark build can select alternate rate-control experiments.
    int speed = 2;
    bool low = false;
#ifdef UR_COMPARE
    if (getenv("UR_TEST_SPEED")) speed = std::clamp(atoi(getenv("UR_TEST_SPEED")),1,4);
    low = getenv("UR_TEST_RTC") != nullptr;
#endif
    NSMutableDictionary *spec = [@{(__bridge id)kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder:@YES} mutableCopy];
    if (low) spec[(__bridge id)kVTVideoEncoderSpecification_EnableLowLatencyRateControl] = @YES;
#ifdef UR_POOL_BENCH
    if (trialStamps.empty() || w!=3840 || h!=2160 || fps!=120 || kbps!=100000 || !hevc) return false;
    NSDictionary *attrs=describePoolInput ?
        @{(__bridge id)kCVPixelBufferWidthKey:@(w), (__bridge id)kCVPixelBufferHeightKey:@(h),
          (__bridge id)kCVPixelBufferPixelFormatTypeKey:@(kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange),
          (__bridge id)kCVPixelBufferIOSurfacePropertiesKey:@{}} : nil;
    if (VTCompressionSessionCreate(NULL,w,h,codec,(__bridge CFDictionaryRef)spec,
            (__bridge CFDictionaryRef)attrs,NULL,NULL,NULL,&session)) return false;
#else
    if (VTCompressionSessionCreate(NULL, w,h,codec, (__bridge CFDictionaryRef)spec, NULL,NULL,NULL,NULL,&session))
        return false;
#endif
    auto set = [&](CFStringRef key, id value) {
        return VTSessionSetProperty(session,key,(__bridge CFTypeRef)value) == noErr;
    };
    // The encoder's pacing hint is deliberately separate from the original
    // capture clock. Keep timebase, AverageBitRate and DataRateLimits tied to
    // speed * fps so the per-frame bit budget and PTS rate control stay intact.
    // On Apple M4, ave.hevc holds full boost clock for ~3 * ExpectedFrameRate
    // frames before stepping down P-state (+4.6 to +7.1 ms/frame). Request the
    // maximum accepted HEVC ExpectedFrameRate (65535) with fallback to
    // speed * fps on older macOS/encoders while keeping H.264 level 5.2 caps.
    timebase = speed * fps;
    int expected = timebase;
    if (!hevc) {
        const int blocks = ((w+15)/16)*((h+15)/16);
        expected = std::min(expected, 2073600/blocks); // AVC level 5.2 macroblocks/s.
    }
    const int bitrate = kbps * 1000 * speed;
    CFStringRef profile = hevc ? kVTProfileLevel_HEVC_Main_AutoLevel : kVTProfileLevel_H264_High_AutoLevel;
    if (!set(kVTCompressionPropertyKey_RealTime,@YES) ||
        !set(kVTCompressionPropertyKey_AllowFrameReordering,@NO) ||
        !set(kVTCompressionPropertyKey_ProfileLevel,(__bridge id)profile) ||
        !set(kVTCompressionPropertyKey_AverageBitRate,@(bitrate)) ||
        !(hevc ? (set(kVTCompressionPropertyKey_ExpectedFrameRate,@65535) ||
                  set(kVTCompressionPropertyKey_ExpectedFrameRate,@(expected)))
               : set(kVTCompressionPropertyKey_ExpectedFrameRate,@(expected))) ||
        !set(kVTCompressionPropertyKey_MaxKeyFrameInterval,@(INT_MAX))) return false;
    if (!low && !set(kVTCompressionPropertyKey_DataRateLimits,@[@(bitrate*3LL/16),@1])) return false;
    if (low && !hevc) set(kVTCompressionPropertyKey_EnableLTR,@NO);
#ifdef UR_COMPARE
    if (getenv("UR_TEST_SPEED_HINT") &&
        !set(kVTCompressionPropertyKey_PrioritizeEncodingSpeedOverQuality,@YES)) return false;
    if (getenv("UR_TEST_DELAY_LIMIT") &&
        !set(kVTCompressionPropertyKey_MaxFrameDelayCount,@1)) return false;
#endif
    set(kVTCompressionPropertyKey_ColorPrimaries,(__bridge id)kCVImageBufferColorPrimaries_ITU_R_709_2);
    set(kVTCompressionPropertyKey_TransferFunction,(__bridge id)kCVImageBufferTransferFunction_ITU_R_709_2);
    set(kVTCompressionPropertyKey_YCbCrMatrix,(__bridge id)kCVImageBufferYCbCrMatrix_ITU_R_709_2);
    return VTCompressionSessionPrepareToEncodeFrames(session) == noErr;
}

bool Encoder::setRate(int kbps) {
    if (!session || error || kbps<500 || kbps>format.kbps || timebase<format.fps) return false;
    // Keep the same relationship between the VT timebase and the actual
    // frame budget. Do not renegotiate the format or restart the GOP.
    const int64_t limit=int64_t(kbps)*1000*timebase/format.fps;
    NSDictionary *props=@{(__bridge id)kVTCompressionPropertyKey_AverageBitRate:@(limit),
        (__bridge id)kVTCompressionPropertyKey_DataRateLimits:@[@(limit*3/16),@1]};
    return VTSessionSetProperties(session,(__bridge CFDictionaryRef)props)==noErr;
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
    if (CVPixelBufferGetWidth(buffer) != size_t(format.width) ||
        CVPixelBufferGetHeight(buffer) != size_t(format.height) ||
        CVPixelBufferGetPixelFormatType(buffer) != kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange) {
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
                    Frame frame{index,display,capture,submit,nowUS(),{},{}};
                    if (!copy(sample,frame)) error = true;
                    else {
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
                if (timed) { releaseTimed(index,published ? published : nowUS()); return; }
#endif
                releaseCapacity();
#else
                dispatch_semaphore_signal(capacity);
#endif
            }
        });
#ifdef UR_ADMISSION_ACTIVE
    if (timed && result!=noErr) { error=true; releaseTimed(index,nowUS()); return false; }
#endif
    if (result != noErr) {
        error = true;
#ifdef UR_ENCODER_WAKE_ACTIVE
        releaseCapacity();
#else
        dispatch_semaphore_signal(capacity);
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
