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

bool Decoder::useHdr() const noexcept {
    if (authentication || !link->stats.enabled()) return false;
#ifdef UR_FLASH_LAB
    if (link->trial) return false;
#endif
    return link->format.hdr && link->format.hevc;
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
    const OSType pixelFormat=useHdr()
        ? kCVPixelFormatType_420YpCbCr10BiPlanarVideoRange
        : kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange;
    NSDictionary *spec=@{(__bridge id)kVTVideoDecoderSpecification_RequireHardwareAcceleratedVideoDecoder:@YES};
    NSDictionary *attrs=@{(__bridge id)kCVPixelBufferPixelFormatTypeKey:@(pixelFormat),
                           (__bridge id)kCVPixelBufferIOSurfacePropertiesKey:@{},
                           (__bridge id)kCVPixelBufferMetalCompatibilityKey:@YES};
    if (VTDecompressionSessionCreate(NULL,fmt,(__bridge CFDictionaryRef)spec,
                                     (__bridge CFDictionaryRef)attrs,NULL,&session)) return false;
    VTSessionSetProperty(session,kVTDecompressionPropertyKey_RealTime,kCFBooleanTrue);
    (void)VTSessionSetProperty(session,kVTDecompressionPropertyKey_MaximizePowerEfficiency,kCFBooleanFalse);
    return true;
}

bool Decoder::accept(const Packet &p,uint64_t first,CMBlockBufferRef block,size_t bytes) {
    char *data=nullptr;
    if (CMBlockBufferGetDataPointer(block,0,NULL,NULL,&data) || !link->read(data,bytes)) return false;
    const auto arrival=nowUS();
    if (!validSample((uint8_t*)data,bytes,link->format.hevc,p.sets[0]!=0)) return false;
#ifdef UR_FLASH_LAB
    if (auto t=link->trial.get()) {
        t->stats.count("received");
        t->stats.count("bytes",p.size+sizeof(p));
        t->stats.sample("assemblyMs",(arrival-first)/1000.0);
    }
#endif
    const bool trackStill=still && link->stats.enabled();
    if (trackStill) still->received(p.seq);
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
    if (link->stats.enabled()
#ifdef UR_FLASH_LAB
        && !link->trial
#endif
    ) link->stats.ackSent(arrival,nowUS());
    const uint64_t captured=p.capture, seq=p.seq, marker=p.input;
    const OSType expectedFormat=useHdr()
        ? kCVPixelFormatType_420YpCbCr10BiPlanarVideoRange
        : kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange;
#if defined(UR_FIXTURE) && !defined(UR_SUNSHINE_WINDOW)
    // Simulate the callback only after VT actually consumed the input.
    // The fixture produces one or two distinct source frames respectively.
    const char *fault=seq<=2 ? getenv("UR_DROP_DECODE") : nullptr;
    const bool injected=fault && ((seq==1 && !strcmp(fault,"first")) || (seq==2 && !strcmp(fault,"last")));
#endif
    OSStatus result=VTDecompressionSessionDecodeFrameWithOutputHandler(session,sample,
        kVTDecodeFrame_EnableAsynchronousDecompression,NULL,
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
#ifdef UR_FLASH_LAB
                    if (link->trial) link->trial->stats.count("decoderDropped");
#endif
                    if (trackStill) still->finished(seq,false,nowUS());
                    link->stats.skip();
                    link->stats.recordViewerDropDecode();
                    return;
                }
                if (CVPixelBufferGetWidth(img)!=size_t(link->format.width) ||
                    CVPixelBufferGetHeight(img)!=size_t(link->format.height) ||
                    CVPixelBufferGetPixelFormatType(img)!=expectedFormat) {
                    link->stop(noDecoder); return;
                }
                Timing timing{captured,arrival,nowUS(),0,marker};
#ifdef UR_FLASH_LAB
                if (link->trial) {
                    decoded(Image(CVPixelBufferRetain(img),CVPixelBufferRelease),timing,seq,first,false);
                    return;
                }
#endif
                if (trackStill) still->finished(seq,true,timing.decoded);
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
#ifdef UR_MAC_LOCKED_STREAM
    if (link->lockedStream && link->lockedStream->desktopFrame(p.seq) && !link->stats.enabled()) {
        if (p.seq!=link->lockedStream->boundary() || !p.sets[0] || p.input) return false;
        link->stats.beginDesktop();
    }
#endif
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

#ifdef UR_FLASH_LAB
void Decoder::decoded(Image image,Timing timing,uint64_t seq,uint64_t first,bool patchFrame) {
    auto& run=*link->trial;
    run.stats.count("decoded");
    run.stats.sample(patchFrame?"patchDecodeMs":"hevcDecodeMs",(timing.decoded-timing.received)/1000.0);
    if (still) still->finished(seq,true,timing.decoded);
    link->stats.decode(timing,first);
    bool advance=false;
    if (run.patches()) {
        std::lock_guard lock(canvasMutex);
        if (seq>canvasSeq) {
            canvas=image;
            canvasSeq=seq;
            advance=true;
        }
    }
    display(std::move(image),timing,seq);
    if (advance) link->send({.kind=canvasReady,.seq=seq});
}

bool Decoder::readPatch(const Packet& p,uint64_t first) {
    // Channel::header has validated all lengths, timestamps and the explicit
    // predecessor before allocating. Never read an unacknowledged base.
    if (!link->trial || !link->trial->patches() || !session || p.size>flash::maxTilePayload) return false;
    Image base;
    {
        std::lock_guard lock(canvasMutex);
        if (!canvas || canvasSeq+1!=p.seq) return false;
        base=canvas;
    }
    std::vector<uint8_t> payload(p.size);
    if (!link->read(payload.data(),payload.size())) return false;
    const auto arrival=nowUS();
    auto& stats=link->trial->stats;
    stats.count("received");
    stats.count("patches");
    stats.count("bytes",p.size+sizeof(p));
    stats.sample("assemblyMs",(arrival-first)/1000.0);
    if (still) still->received(p.seq);
    link->stats.receive(p,first,arrival);
    Image output(flash::decodeTiles(base.get(),payload.data(),payload.size()),CVPixelBufferRelease);
    if (!output || !link->alive()) return false;
    Timing timing{p.capture,arrival,nowUS(),0,0};
    if (!link->send({.kind=ack,.seq=p.seq})) return false;
    decoded(std::move(output),timing,p.seq,first,true);
    return true;
}
#endif

bool Decoder::readAudio(const Packet& p) {
    // Reused fixed-capacity member buffer: zero per-packet heap allocation.
    // Audio packets NEVER send ACK, NEVER acquire DecodeSlots, and NEVER touch
    // video Metrics::receive() or StillFeedback.
    if (!link->read(audioBuf.data(),p.size)) return false;
    onAudio(p,audioBuf.data(),p.size);
    return true;
}

void Decoder::run() {
    Packet p;
    uint64_t next=1, lastAudioSeq=0, epoch=0;
    unsigned videoCtrlMessages=0, audioMessages=0;
    while (link->header(p)) @autoreleasepool {
        uint64_t first=nowUS();
        if (first-epoch>1000000) { epoch=first; videoCtrlMessages=0; audioMessages=0; }
        if (p.kind==audio) {
#ifdef UR_MAC_LOCKED_STREAM
            if (link->lockedStream && (!link->lockedStream->audio || !link->stats.enabled())) {
                link->stop(badMessage);return;
            }
#endif
            if (++audioMessages>512) { link->stop(badMessage); return; }
            if (!onAudio || !p.validAudio() || p.seq<=lastAudioSeq) { link->stop(badMessage); return; }
            lastAudioSeq=p.seq;
            if (!readAudio(p)) return;
            continue;
        }
        if (++videoCtrlMessages>512) { link->stop(badMessage); return; }
        if (p.kind==pong) {
            link->stats.sync(p.seq,p.display,p.capture,first);
#ifdef UR_FLASH_LAB
            if (link->trial) link->trial->stats.sync(p.seq,p.display,p.capture,first);
        } else if (p.kind==patch && p.seq==next && link->trial && link->trial->patches()) {
            ++next;
            if (!readPatch(p,first)) {link->stop(badMessage);return;}
#endif
        } else if (p.validFrame(next++,link->format.hevc)) {
            if (!readFrame(p,first)) { link->stop(noDecoder); return; }
        } else { link->stop(badMessage); return; }
    }
}
}
