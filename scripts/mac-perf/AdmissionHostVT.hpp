#pragma once
// Test translation unit only. Run the actual Encoder.mm, including semaphore
// admission, PTS, callbacks, compressed-data copy, slot release and finish.
// Only codec entry points, the tiny CPU fixture's metadata and time are fakes.
#include "Endpoints.hpp"
#include "Pattern.hpp"
#if !defined(UR_STILL_CPU) || !defined(UR_ADMISSION_ACTIVE) || defined(NDEBUG)
#error "Requires the isolated CPU fixture and active timed admission"
#endif
static_assert(UR_ADMISSION_DELAY_US==6500 && UR_ADMISSION_SELECTIVE==1);

namespace mock {
std::atomic<uint64_t> now{1000};
std::atomic<unsigned> arms{0};
std::mutex lock;
struct Shot {
    int64_t tick;
    bool sync;
    VTCompressionOutputHandler output;
};
std::vector<Shot> shots;
enum class Next { hold, inlineDrop, error };
std::atomic<Next> next{Next::hold};
void reset() {
    std::lock_guard guard(lock);
    for (auto& shot:shots) assert(!shot.output);
    shots.clear();
    assert(live==0);
    now=1000;
    arms=0;
    next=Next::hold;
}
unsigned count() {
    std::lock_guard guard(lock);
    return unsigned(shots.size());
}
void check(unsigned ordinal,int64_t tick,bool sync) {
    std::lock_guard guard(lock);
    assert(ordinal && ordinal<=shots.size());
    const auto& s=shots[ordinal-1];
    assert(s.tick==tick && s.sync==sync);
}
void finish(unsigned ordinal,bool drop=false) {
    VTCompressionOutputHandler callback;
    {
        std::lock_guard guard(lock);
        auto& s=shots.at(ordinal-1);
        callback=s.output;
        s.output=nil;
    }
    assert(callback);
    if (drop) {callback(noErr,kVTEncodeInfo_FrameDropped,nullptr);return;}
    // No codec, sample parser, window or source media. The copy function sees
    // a real block of known bytes and three two-byte test parameter sets.
    uint8_t bytes[16]{};
    CMBlockBufferRef block=nullptr;
    assert(CMBlockBufferCreateWithMemoryBlock(nullptr,bytes,sizeof bytes,kCFAllocatorNull,
        nullptr,0,sizeof bytes,0,&block)==noErr);
    callback(noErr,0,reinterpret_cast<CMSampleBufferRef>(block));
    CFRelease(block);
}
OSStatus flush(VTCompressionSessionRef,CMTime) {
    for (unsigned i=1;i<=count();++i) {
        bool pending;
        {std::lock_guard guard(lock); pending=shots.at(i-1).output!=nil;}
        if (pending) finish(i,true);
    }
    return noErr;
}
OSStatus encode(VTCompressionSessionRef,CVImageBufferRef,CMTime pts,CMTime,
                CFDictionaryRef options,VTEncodeInfoFlags*,VTCompressionOutputHandler output) {
    const auto action=next.exchange(Next::hold);
    if (action==Next::error) return -1;
    unsigned ordinal;
    {
        std::lock_guard guard(lock);
        assert(shots.size()<128 && pts.value>0);
        unsigned pending=0;
        for (const auto& shot:shots) pending+=shot.output!=nil;
        assert(pending<2); // even a timed retry must take a physical slot
        const bool sync=options && CFDictionaryGetValue(options,
            kVTEncodeFrameOptionKey_ForceKeyFrame)==kCFBooleanTrue;
        shots.push_back({pts.value,sync,output});
        ordinal=unsigned(shots.size());
    }
    if (action==Next::inlineDrop) finish(ordinal,true);
    return noErr;
}
OSStatus create(CFAllocatorRef,int32_t w,int32_t h,CMVideoCodecType codec,
                CFDictionaryRef,CFDictionaryRef,CFAllocatorRef,VTCompressionOutputCallback,
                void*,VTCompressionSessionRef *session) {
    assert(w==3840 && h==2160 && codec==kCMVideoCodecType_HEVC);
    *session=reinterpret_cast<VTCompressionSessionRef>(const_cast<void*>(CFRetain(kCFBooleanTrue)));
    return noErr;
}
OSStatus parameter(CMFormatDescriptionRef,int,const uint8_t **ptr,size_t *length,
                   size_t*,int *nal) {
    static const uint8_t data[2]={1,2};
    *ptr=data; *length=sizeof data; *nal=4;
    return noErr;
}
OSStatus ok(auto...) {return noErr;}
void timer(dispatch_source_t source,dispatch_time_t start,uint64_t interval,uint64_t leeway) {
    if (interval==DISPATCH_TIME_FOREVER) ++arms;
    dispatch_source_set_timer(source,start,interval,leeway);
}
}
namespace ur { uint64_t simulatedNow() { return mock::now.load(); } }

#define nowUS() simulatedNow()
#define VTCompressionSessionCreate mock::create
#define VTCompressionSessionPrepareToEncodeFrames mock::ok
#define VTSessionSetProperty mock::ok
#define VTSessionSetProperties mock::ok
#define VTCompressionSessionEncodeFrameWithOutputHandler mock::encode
#define VTCompressionSessionCompleteFrames mock::flush
#define VTCompressionSessionInvalidate mock::ok
#define CVPixelBufferGetWidth(b) size_t(3840)
#define CVPixelBufferGetHeight(b) size_t(2160)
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
#undef VTCompressionSessionInvalidate
#undef VTCompressionSessionCompleteFrames
#undef VTCompressionSessionEncodeFrameWithOutputHandler
#undef VTSessionSetProperties
#undef VTSessionSetProperty
#undef VTCompressionSessionPrepareToEncodeFrames
#undef VTCompressionSessionCreate

#define dispatch_source_set_timer mock::timer
#include "Host.mm"
#undef dispatch_source_set_timer
#undef nowUS
