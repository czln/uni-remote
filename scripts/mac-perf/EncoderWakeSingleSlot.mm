// CPU-only check of real Encoder.mm single-slot mode and Bridge.mm guards.
// No VideoToolbox hardware, display, capture, or network symbols are imported.
#include "Endpoints.hpp"
#include <atomic>
#include <cassert>
#include <condition_variable>
#include <cstdio>
#include <mutex>
#include <thread>
#include <vector>

#if !defined(UR_ENCODER_WAKE_ACTIVE) || !defined(UR_ADMISSION_ACTIVE) || defined(NDEBUG)
#error "Requires assertions, EncoderWake, and AdmissionTiming active"
#endif

namespace {
CVPixelBufferRef fakeBuffer() {
    static int sentinel=0;
    return reinterpret_cast<CVPixelBufferRef>(&sentinel);
}
}

namespace mock {
std::atomic<uint64_t> now{1000};
std::mutex lock;
struct Shot {
    int64_t tick;
    bool sync;
    VTCompressionOutputHandler output;
};
std::vector<Shot> shots;
unsigned maxConcurrent=0;
unsigned limitConcurrent=2;
enum class Next { hold, inlineDrop, error };
std::atomic<Next> next{Next::hold};

void reset(unsigned maxSlots=2) {
    std::lock_guard guard(lock);
    for (auto& s : shots) assert(!s.output);
    shots.clear();
    maxConcurrent=0;
    limitConcurrent=maxSlots;
    now=1000;
    next=Next::hold;
}
unsigned count() {
    std::lock_guard guard(lock);
    return unsigned(shots.size());
}
unsigned inflight() {
    std::lock_guard guard(lock);
    unsigned pending=0;
    for (const auto& s : shots) pending+=(s.output!=nil);
    return pending;
}
void check(unsigned ordinal,int64_t tick,bool sync) {
    std::lock_guard guard(lock);
    assert(ordinal && ordinal<=shots.size());
    assert(shots[ordinal-1].tick==tick && shots[ordinal-1].sync==sync);
}
void finish(unsigned ordinal,bool drop=false) {
    VTCompressionOutputHandler cb;
    {
        std::lock_guard guard(lock);
        auto& s=shots.at(ordinal-1);
        cb=s.output;
        s.output=nil;
    }
    assert(cb);
    if (drop) { cb(noErr,kVTEncodeInfo_FrameDropped,nullptr); return; }
    uint8_t bytes[16]{};
    CMBlockBufferRef block=nullptr;
    assert(CMBlockBufferCreateWithMemoryBlock(nullptr,bytes,sizeof bytes,kCFAllocatorNull,
        nullptr,0,sizeof bytes,0,&block)==noErr);
    cb(noErr,0,reinterpret_cast<CMSampleBufferRef>(block));
    CFRelease(block);
}
OSStatus flush(VTCompressionSessionRef,CMTime) {
    const auto n=count();
    for (unsigned i=1;i<=n;++i) {
        bool pending=false;
        { std::lock_guard guard(lock); pending=shots.at(i-1).output!=nil; }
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
        unsigned pending=0;
        for (const auto& s : shots) pending+=(s.output!=nil);
        assert(pending<limitConcurrent);
        ++pending;
        if (pending>maxConcurrent) maxConcurrent=pending;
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
OSStatus parameter(CMFormatDescriptionRef,int,const uint8_t **ptr,size_t *length,size_t*,int *nal) {
    static const uint8_t data[2]={1,2};
    *ptr=data; *length=sizeof data; *nal=4;
    return noErr;
}
OSStatus ok(auto...) { return noErr; }
}

namespace ur { uint64_t simulatedSingleSlotNow() { return mock::now.load(); } }

#define nowUS() simulatedSingleSlotNow()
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
#undef nowUS

// Also include Bridge.mm with minimal fake URHost/URViewer to verify
// ur_use_single_slot_encoder guards directly.
#include "Bridge.mm"

namespace {
bool gHostAcceptsSingleSlot=true;
unsigned gHostSingleSlotCalls=0;
}

@implementation URHost
- (instancetype)initWithLink:(ur::Link)link display:(CGDirectDisplayID)display
              authentication:(bool)authentication { return nil; }
- (pid_t)loginOwnerPID { return 0; }
- (BOOL)useLocalCursor { return NO; }
- (BOOL)useSingleSlotEncoder {
    ++gHostSingleSlotCalls;
    return gHostAcceptsSingleSlot ? YES : NO;
}
#ifdef UR_DESKTOP_AUDIO
- (BOOL)enableAudio { return NO; }
#endif
- (void)start {}
- (void)stop {}
@end

@implementation URViewer
- (instancetype)initWithLink:(ur::Link)link view:(NSView*)view { return nil; }
- (void)enableStillRecovery {}
- (void)layout:(NSRect)rect exclude:(NSRect)hole {}
- (BOOL)enableHdr { return NO; }
- (void)setDisplaySync:(BOOL)enabled {}
- (NSNumber *)sampleDisplaySync { return nil; }
#ifdef UR_DESKTOP_AUDIO
- (BOOL)enableAudio { return NO; }
- (BOOL)setAudioEnabled:(BOOL)enabled volume:(float)volume { return NO; }
#endif
- (void)start {}
- (void)stop {}
@end

namespace {
using namespace ur;

void testDefaultTwoSlotsUnchanged() {
    mock::reset(2);
    Encoder enc({3840,2160,120,100000,true},[](Frame&&){});
    assert(!enc.isSingleSlot());
    assert(enc.open());
    // Must refuse setSingleSlot() after open()
    assert(!enc.setSingleSlot());
    assert(!enc.isSingleSlot());
    CVPixelBufferRef image=fakeBuffer();
    assert(enc.encode(image,1,1000,1000,9333));
    assert(enc.encode(image,2,2000,2000,10333));
    assert(mock::inflight()==2 && mock::maxConcurrent==2);
    assert(!enc.encode(image,3,3000,3000,3000));
    mock::finish(1);
    mock::finish(2);
    enc.finish();
    // Must also refuse setSingleSlot() after finish()
    assert(!enc.setSingleSlot());
    assert(!enc.failed());
}

void testSingleSlotZeroOverlapAndImmediateWake(bool deferBefore) {
    mock::reset(1);
    std::mutex mu;
    std::condition_variable cv;
    unsigned wakes=0;
    std::vector<uint64_t> outputs;
    std::vector<uint64_t> drops;
    Encoder enc({3840,2160,120,100000,true},
        [&](Frame&& f) {
            std::lock_guard lk(mu);
            outputs.push_back(f.index);
        },
        [&](uint64_t idx) {
            std::lock_guard lk(mu);
            drops.push_back(idx);
        });
    enc.wakeOnCapacity([&] {
        {
            std::lock_guard lk(mu);
            ++wakes;
        }
        cv.notify_one();
    });
    // Admission deferral must NEVER trigger in single-slot mode regardless of call order.
    if (deferBefore) {
        enc.deferSecondFrame([] { assert(false && "single-slot must not invoke admission idle wake"); });
        assert(enc.setSingleSlot());
    } else {
        assert(enc.setSingleSlot());
        enc.deferSecondFrame([] { assert(false && "single-slot must not invoke admission idle wake"); });
    }
    assert(enc.isSingleSlot());
    assert(enc.open());
    assert(!enc.setSingleSlot());

    CVPixelBufferRef image=fakeBuffer();
    mock::now=10000;
    assert(enc.encode(image,1,10000,10000,18333));
    assert(mock::inflight()==1 && !enc.waitingOnCapacity() && !enc.admissionDeadline());

    // Frame 2 & 3 arrive while frame 1 is still encoding: MUST NOT overlap in VT.
    mock::now=12000;
    assert(!enc.encode(image,2,12000,12000,20333));
    assert(enc.waitingOnCapacity() && !enc.admissionDeadline() && mock::inflight()==1);
    mock::now=14000;
    assert(!enc.encode(image,3,14000,14000,22333));
    assert(enc.waitingOnCapacity() && !enc.admissionDeadline() && mock::inflight()==1);

    // Complete frame 1 from another thread: wake must fire immediately.
    std::thread vt1([&] {
        mock::now=15000;
        mock::finish(1);
    });
    {
        std::unique_lock lk(mu);
        assert(cv.wait_for(lk,std::chrono::seconds(2),[&] { return wakes==1; }));
    }
    vt1.join();
    assert(enc.resumeCapacity() && !enc.waitingOnCapacity());

    // Freshest frame (3) enters VT immediately with ZERO AdmissionTiming deferral.
    assert(enc.encode(image,3,14000,14000,22333));
    assert(mock::inflight()==1 && !enc.admissionDeadline());
    mock::check(2,3,false);
    mock::now=16000;
    mock::finish(2);

    // Synchronous drop + retry in 1-slot mode: releases semaphore and keeps keyframe flag.
    enc.sync();
    mock::next=mock::Next::inlineDrop;
    mock::now=20000;
    assert(enc.encode(image,4,20000,20000,28333));
    mock::check(3,4,true);
    assert(mock::inflight()==0 && enc.drops()==1);
    assert(enc.encode(image,5,20000,20000,28333));
    mock::check(4,5,true);
    // Asynchronous drop releases semaphore and triggers wake for waiting frame.
    assert(!enc.encode(image,6,21000,21000,29333) && enc.waitingOnCapacity());
    std::thread vtDrop([&] { mock::finish(4,true); });
    {
        std::unique_lock lk(mu);
        assert(cv.wait_for(lk,std::chrono::seconds(2),[&] { return wakes==2; }));
    }
    vtDrop.join();
    assert(enc.resumeCapacity() && enc.drops()==2);
    assert(enc.encode(image,6,21000,21000,29333));
    mock::check(5,6,true);

    // Finish while frame 6 is in flight: VTCompressionSessionCompleteFrames flushes cleanly.
    enc.finish();
    assert(!enc.failed() && mock::maxConcurrent==1);
    {
        std::lock_guard lk(mu);
        assert((outputs==std::vector<uint64_t>{1,3}));
        assert((drops==std::vector<uint64_t>{4,5,6}));
    }
}

void testSingleSlotErrorAndStress() {
    // Error during encode must release the single slot and mark failed().
    mock::reset(1);
    {
        Encoder enc({3840,2160,120,100000,true},[](Frame&&){});
        assert(enc.setSingleSlot() && enc.open());
        CVPixelBufferRef image=fakeBuffer();
        mock::next=mock::Next::error;
        assert(!enc.encode(image,1,1000,1000,9333));
        assert(enc.failed() && mock::inflight()==0);
        enc.finish();
    }

    // 100-frame cross-thread stress loop verifying maxConcurrent == 1 under TSan/ASan.
    mock::reset(1);
    std::mutex mu;
    std::condition_variable cv;
    unsigned wakes=0;
    std::atomic<unsigned> produced{0};
    Encoder enc({3840,2160,60,60000,true},[&](Frame&&) { ++produced; });
    enc.wakeOnCapacity([&] {
        {
            std::lock_guard lk(mu);
            ++wakes;
        }
        cv.notify_one();
    });
    assert(enc.setSingleSlot() && enc.open());
    CVPixelBufferRef image=fakeBuffer();
    std::atomic<bool> done{false};
    std::thread completer([&] {
        unsigned finished=0;
        while (finished<100) {
            if (mock::count()>finished) {
                mock::finish(++finished);
            } else {
                std::this_thread::yield();
            }
        }
        done=true;
    });
    unsigned seenWakes=0;
    for (uint64_t idx=1;idx<=100;++idx) {
        for (;;) {
            if (enc.encode(image,idx,idx*1000,idx*1000,idx*1000+16666)) break;
            assert(enc.waitingOnCapacity());
            std::unique_lock lk(mu);
            cv.wait(lk,[&] { return wakes>seenWakes; });
            seenWakes=wakes;
            assert(enc.resumeCapacity());
        }
    }
    completer.join();
    enc.finish();
    assert(done && produced==100 && mock::maxConcurrent==1 && !enc.failed() && !enc.drops());
}

void testBridgeGuards() {
    gHostAcceptsSingleSlot=true;
    gHostSingleSlotCalls=0;
    assert(!ur_use_single_slot_encoder(nullptr));
    for (int fps : {30,60,120}) {
        for (bool hevc : {false,true}) {
            auto ch=std::make_shared<Channel>(StreamFormat{2560,1600,fps,60000,hevc});
            Endpoint desktop{ch,[URHost new],true,false};
            Endpoint login{ch,[URHost new],true,true};
            Endpoint viewer{ch,[URViewer new],false,false};
            assert(!ur_use_single_slot_encoder(&viewer));
            assert(!ur_use_single_slot_encoder(&login));
            std::thread bg([&] { assert(!ur_use_single_slot_encoder(&desktop)); });
            bg.join();
            const bool allowed=hevc && (fps==60 || fps==120);
            assert(ur_use_single_slot_encoder(&desktop)==allowed);
            assert(desktop.singleSlot==allowed);
            // Duplicate call must be rejected.
            assert(!ur_use_single_slot_encoder(&desktop));
        }
    }
    // Disabled stats, non-waiting channel, started endpoint, and host refusal must fail.
    {
        auto disabled=std::make_shared<Channel>(StreamFormat{3840,2160,120,100000,true},Diagnostics::disabled);
        Endpoint ep{disabled,[URHost new],true,false};
        assert(!ur_use_single_slot_encoder(&ep) && !ep.singleSlot);
    }
    {
        auto runningCh=std::make_shared<Channel>(StreamFormat{3840,2160,120,100000,true});
        runningCh->ready();
        Endpoint ep{runningCh,[URHost new],true,false};
        assert(!ur_use_single_slot_encoder(&ep) && !ep.singleSlot);
    }
    {
        auto ch=std::make_shared<Channel>(StreamFormat{3840,2160,120,100000,true});
        Endpoint ep{ch,[URHost new],true,false};
        ur_start(&ep);
        assert(!ur_use_single_slot_encoder(&ep) && !ep.singleSlot);
    }
    {
        gHostAcceptsSingleSlot=false;
        auto ch=std::make_shared<Channel>(StreamFormat{3840,2160,120,100000,true});
        Endpoint ep{ch,[URHost new],true,false};
        assert(!ur_use_single_slot_encoder(&ep) && !ep.singleSlot);
    }
}
}

int main() {
    @autoreleasepool {
        testDefaultTwoSlotsUnchanged();
        testSingleSlotZeroOverlapAndImmediateWake(false);
        testSingleSlotZeroOverlapAndImmediateWake(true);
        testSingleSlotErrorAndStress();
        testBridgeGuards();
    }
    std::puts("PASS single-slot encoder capacity, zero overlap, immediate wake, drop/retry, error/finish, and bridge guards");
}
