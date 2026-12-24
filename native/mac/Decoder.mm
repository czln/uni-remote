#include "Decoder.hpp"

namespace ur {
bool validSample(const uint8_t *data,size_t size,bool hevc,bool key) {
    // Parameter sets are only supplied out of band, where we can validate the
    // format description against the negotiated coded size before decoding.
    unsigned count=0;
    bool video=false, sync=false;
    while (size) {
        if (size<5 || ++count>4096) return false;
        uint32_t n;
        memcpy(&n,data,sizeof n);
        n=CFSwapInt32BigToHost(n);
        data+=4; size-=4;
        if (n<(hevc?2u:1u) || n>size || (data[0]&0x80)) return false;
        if (hevc) {
            int type=(data[0]>>1)&63;
            if (type>=32 && type<=34) return false;
            if (type<=31) video=true;
            if (type>=16 && type<=21) sync=true;
        } else {
            int type=data[0]&31;
            if (!type || type==7 || type==8 || type>=13) return false;
            if (type>=1 && type<=5) video=true;
            if (type==5) sync=true;
        }
        data+=n; size-=n;
    }
    return video && (!key || sync);
}

void Decoder::reset() {
    if (session) {
        VTDecompressionSessionWaitForAsynchronousFrames(session);
        VTDecompressionSessionInvalidate(session);
        CFRelease(session);
        session=nullptr;
    }
    if (desc) { CFRelease(desc); desc=nullptr; }
}

bool Decoder::configure(const Packet& p) {
    const auto f=link->format;
    std::array<uint8_t,maxParameter*3> sets;
    const uint8_t *data[]={sets.data(),sets.data()+p.sets[0],sets.data()+p.sets[0]+p.sets[1]};
    size_t lengths[]={p.sets[0],p.sets[1],p.sets[2]};
    if (!link->read(sets.data(),lengths[0]+lengths[1]+lengths[2])) return false;
    for (int i=0;i<(f.hevc?3:2);++i) {
        if (lengths[i]<2) return false;
        if (f.hevc ? (((data[i][0]>>1)&63)!=32+i) : ((data[i][0]&31)!=7+i)) return false;
    }
    CMVideoFormatDescriptionRef fmt=nullptr;
    OSStatus status=f.hevc
        ? CMVideoFormatDescriptionCreateFromHEVCParameterSets(NULL,3,data,lengths,4,NULL,&fmt)
        : CMVideoFormatDescriptionCreateFromH264ParameterSets(NULL,2,data,lengths,4,&fmt);
    if (status || !fmt) return false;
    auto dimensions=CMVideoFormatDescriptionGetDimensions(fmt);
    if (dimensions.width!=f.width || dimensions.height!=f.height) { CFRelease(fmt); return false; }
    if (desc && CMFormatDescriptionEqual(desc,fmt)) { CFRelease(fmt); return true; }
    reset();
    desc=fmt;
    NSDictionary *spec=@{(__bridge id)kVTVideoDecoderSpecification_RequireHardwareAcceleratedVideoDecoder:@YES};
    NSDictionary *attrs=@{(__bridge id)kCVPixelBufferPixelFormatTypeKey:@(kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange),
                           (__bridge id)kCVPixelBufferIOSurfacePropertiesKey:@{},
                           (__bridge id)kCVPixelBufferMetalCompatibilityKey:@YES};
    if (VTDecompressionSessionCreate(NULL,fmt,(__bridge CFDictionaryRef)spec,
                                     (__bridge CFDictionaryRef)attrs,NULL,&session)) return false;
    VTSessionSetProperty(session,kVTDecompressionPropertyKey_RealTime,kCFBooleanTrue);
    return true;
}

bool Decoder::accept(const Packet &p,uint64_t first,CMBlockBufferRef block,size_t bytes) {
    char *data=nullptr;
    if (CMBlockBufferGetDataPointer(block,0,NULL,NULL,&data) || !link->read(data,bytes)) return false;
    const auto arrival=nowUS();
    if (!validSample((uint8_t*)data,bytes,link->format.hevc,p.sets[0]!=0)) return false;
    if (still) still->received(p.seq);
    link->stats.receive(p,first,arrival);
    CMSampleBufferRef sample=nullptr;
    CMSampleTimingInfo time={kCMTimeInvalid,CMTimeMake((int64_t)p.seq,link->format.fps),kCMTimeInvalid};
    if (CMSampleBufferCreateReady(NULL,block,desc,1,1,&time,1,&bytes,&sample)) return false;
    // Only return credit once this frame has a decoder slot. Reference
    // frames must stay in order even under a burst of network traffic.
    if (!capacity.acquire(*link)) {
        CFRelease(sample);
        link->stop(stalled);
        return false;
    }
    if (!link->send({.kind=ack,.seq=p.seq})) {
        capacity.release();
        CFRelease(sample);
        return false;
    }
    const uint64_t captured=p.capture, seq=p.seq, marker=p.input;
#if defined(UR_FIXTURE) && !defined(UR_SUNSHINE_WINDOW)
    // Simulate the callback only after VT actually consumed the input.
    // The fixture produces one or two distinct source frames respectively.
    const char *fault=seq<=2 ? getenv("UR_DROP_DECODE") : nullptr;
    const bool injected=fault && ((seq==1 && !strcmp(fault,"first")) || (seq==2 && !strcmp(fault,"last")));
#endif
    OSStatus result=VTDecompressionSessionDecodeFrameWithOutputHandler(session,sample,
        kVTDecodeFrame_EnableAsynchronousDecompression | kVTDecodeFrame_1xRealTimePlayback,NULL,
        ^(OSStatus error,VTDecodeInfoFlags flags,CVImageBufferRef img,CMTime pts,CMTime duration) {
            @autoreleasepool {
                capacity.release();
                if (!link->alive()) return;
                if (error) { link->stop(noDecoder); return; }
                bool missed=!img || (flags&kVTDecodeInfo_FrameDropped);
#if defined(UR_FIXTURE) && !defined(UR_SUNSHINE_WINDOW)
                missed=missed || injected;
#endif
                if (missed) {
                    if (still) still->finished(seq,false,nowUS());
                    link->stats.skip();
                    return;
                }
                if (CVPixelBufferGetWidth(img)!=size_t(link->format.width) ||
                    CVPixelBufferGetHeight(img)!=size_t(link->format.height) ||
                    CVPixelBufferGetPixelFormatType(img)!=kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange) {
                    link->stop(noDecoder); return;
                }
                Timing timing{captured,arrival,nowUS(),0,marker};
                if (still) still->finished(seq,true,timing.decoded);
                link->stats.decode(timing,first);
                display(Image(CVPixelBufferRetain(img),CVPixelBufferRelease),timing,seq);
            }
        });
    CFRelease(sample);
    // VideoToolbox does not invoke the handler on synchronous failure.
    if (result) capacity.release();
    return !result;
}

bool Decoder::readFrame(const Packet& p,uint64_t first) {
    // A login session cannot have a desktop input-timing marker.
    if (p.input && !link->stats.enabled()) return false;
    if (p.sets[0] && !configure(p)) return false;
    if (!session) return false;
    size_t size=p.size-p.sets[0]-p.sets[1]-p.sets[2];
    CMBlockBufferRef block=nullptr;
    if (CMBlockBufferCreateWithMemoryBlock(NULL,NULL,size,kCFAllocatorDefault,NULL,0,size,
                                           kCMBlockBufferAssureMemoryNowFlag,&block)) return false;
    bool result=accept(p,first,block,size);
    CFRelease(block);
    return result;
}

void Decoder::run() {
    Packet p;
    uint64_t next=1, epoch=0;
    unsigned messages=0;
    while (link->header(p)) @autoreleasepool {
        uint64_t first=nowUS();
        if (first-epoch>1000000) { epoch=first; messages=0; }
        if (++messages>512) { link->stop(badMessage); return; }
        if (p.kind==pong) {
            link->stats.sync(p.seq,p.display,p.capture,first);
        } else if (p.validFrame(next++,link->format.hevc)) {
            if (!readFrame(p,first)) { link->stop(noDecoder); return; }
        } else { link->stop(badMessage); return; }
    }
}
}
