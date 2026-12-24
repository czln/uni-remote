#ifndef UR_FIDELITY_BENCH
#error "Stand-alone quality test only"
#endif
#import <Foundation/Foundation.h>
#include "Encoder.hpp"
#include "Fidelity.hpp"
#include <cstdio>
#include <mutex>
#include <unistd.h>
#if !defined(UR_ENCODER_WAKE_ACTIVE) || defined(UR_COMPARE) || defined(UR_FIXTURE) || defined(UR_WINDOW_FIXTURE)
#error "Use only the ordinary Encoder and generated NV12 buffers"
#endif

namespace {
using namespace fidelity;
using Image=std::shared_ptr<__CVBuffer>;
using Images=std::array<Image,images>;
constexpr size_t encodedLimit=256*1024*1024;
static_assert(payloadLimit==ur::maxPayload+3*ur::maxParameter);

bool dimensions(CVPixelBufferRef image) {
    if (!image || CVPixelBufferGetPixelFormatType(image)!=kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange ||
        CVPixelBufferGetWidth(image)!=width || CVPixelBufferGetHeight(image)!=height ||
        CVPixelBufferGetPlaneCount(image)!=2) return false;
    for (unsigned p=0;p<2;++p)
        if (CVPixelBufferGetWidthOfPlane(image,p)!=(width>>p) ||
            CVPixelBufferGetHeightOfPlane(image,p)!=(height>>p)) return false;
    return true;
}

bool fill(CVPixelBufferPoolRef pool,ReplayPattern type,Images& frames) {
    std::vector<uint8_t> data;
    for (unsigned i=0;i<images;++i) {
        CVPixelBufferRef image=nullptr;
        if (CVPixelBufferPoolCreatePixelBuffer(nullptr,pool,&image) || !image) return false;
        frames[i]=Image(image,CVPixelBufferRelease);
        if (!dimensions(image) || !CVPixelBufferGetIOSurface(image)) return false;
        for (unsigned j=0;j<i;++j)
            if (CVPixelBufferGetIOSurface(image)==CVPixelBufferGetIOSurface(frames[j].get())) return false;
        if (type==ReplayPattern::motion) pattern(i,data);
        else textPattern(i,data);
        if (data.size()!=pixelCount*3/2 || CVPixelBufferLockBaseAddress(image,0)) return false;
        bool ok=true;
        for (unsigned p=0;p<2 && ok;++p) {
            auto *base=static_cast<uint8_t*>(CVPixelBufferGetBaseAddressOfPlane(image,p));
            auto stride=CVPixelBufferGetBytesPerRowOfPlane(image,p);
            auto *source=data.data()+p*pixelCount;
            ok=plane(base,stride,source,p,false) && plane(base,stride,source,p,true);
        }
        if (CVPixelBufferUnlockBaseAddress(image,0) || !ok) return false;
    }
    return true;
}

bool generate(ReplayPattern type,Images& frames) {
    NSDictionary *attrs=@{(__bridge id)kCVPixelBufferWidthKey:@(width),
        (__bridge id)kCVPixelBufferHeightKey:@(height),
        (__bridge id)kCVPixelBufferPixelFormatTypeKey:@(kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange),
        (__bridge id)kCVPixelBufferIOSurfacePropertiesKey:@{}};
    CVPixelBufferPoolRef pool=nullptr;
    if (CVPixelBufferPoolCreate(nullptr,nullptr,(__bridge CFDictionaryRef)attrs,&pool) || !pool)
        return false;
    bool result=fill(pool,type,frames);
    CVPixelBufferPoolRelease(pool);
    return result;
}

using Frames=std::vector<ur::Frame>;
// Preserve source IDs (and therefore the ordinary Encoder's rate-control
// timestamps), but do not attempt to replicate wall-clock or queue timings.
// Keep compressed frames in memory. No decoding or scoring until VT drains.
bool encode(const Plan& plan,const Images& inputs,Frames& frames) {
    std::mutex guard;
    size_t bytes=0, total=0;
    std::atomic<bool> invalid{false};
    ur::Encoder encoder({width,height,fps,kbps,true},[&](ur::Frame&& frame) {
        std::lock_guard lock(guard);
        if (!frame.index || frame.index>ticks || frames[frame.index-1].index ||
            frame.bytes.empty() || frame.bytes.size()>payloadLimit ||
            frame.bytes.capacity()>encodedLimit-bytes) {invalid=true;return;}
        bytes+=frame.bytes.capacity();
        ++total;
        frames[frame.index-1]=std::move(frame);
    },[&](uint64_t) { invalid=true; });
    if (!encoder.open()) return false;
    for (auto input:plan.accepted) @autoreleasepool {
        if (input.key) encoder.sync();
        const auto limit=ur::nowUS()+2000000;
        while (!encoder.encode(inputs[input.phase()].get(),input.id,0,0,limit)) {
            if (encoder.failed() || invalid || ur::nowUS()>=limit) return false;
        }
    }
    encoder.finish();
    std::lock_guard lock(guard);
    if (encoder.failed() || encoder.drops() || invalid || total!=plan.accepted.size()) return false;
    for (auto input:plan.accepted) {
        auto& f=frames[input.id-1];
        if (f.index!=input.id || (input.key && !f.sets[0])) return false;
    }
    return true;
}

bool measure(CVPixelBufferRef ref,CVPixelBufferRef result,Error& error) {
    if (!dimensions(ref) || !dimensions(result) || ref==result) return false;
    constexpr auto flag=kCVPixelBufferLock_ReadOnly;
    if (CVPixelBufferLockBaseAddress(ref,flag)) return false;
    bool ok=!CVPixelBufferLockBaseAddress(result,flag);
    if (ok) {
        for (unsigned p=0;p<2 && ok;++p) {
            auto *a=static_cast<uint8_t*>(CVPixelBufferGetBaseAddressOfPlane(ref,p));
            auto *b=static_cast<uint8_t*>(CVPixelBufferGetBaseAddressOfPlane(result,p));
            ok=score(a,CVPixelBufferGetBytesPerRowOfPlane(ref,p),
                     b,CVPixelBufferGetBytesPerRowOfPlane(result,p),width,height>>p,p==0,error);
        }
        if (CVPixelBufferUnlockBaseAddress(result,flag)) ok=false;
    }
    return !CVPixelBufferUnlockBaseAddress(ref,flag) && ok && error.edges;
}

// Deliberately independent of Decoder's network reader and timing feedback.
// Reconstruct the same HEVC format using only this run's encoder output.
class HardwareDecoder {
    VTDecompressionSessionRef session=nullptr;
    CMVideoFormatDescriptionRef format=nullptr;

    void reset() {
        if (session) {
            VTDecompressionSessionInvalidate(session);
            CFRelease(session);
            session=nullptr;
        }
        if (format) {CFRelease(format);format=nullptr;}
    }
    bool configure(const ur::Frame& f,size_t& prefix) {
        if (!f.sets[0]) return session && !f.sets[1] && !f.sets[2];
        const uint8_t *data[3]{};
        size_t sizes[3]{};
        for (unsigned i=0;i<3;++i) {
            sizes[i]=f.sets[i];
            if (sizes[i]<2 || sizes[i]>ur::maxParameter || prefix+sizes[i]>=f.bytes.size()) return false;
            data[i]=f.bytes.data()+prefix;
            if (((data[i][0]>>1)&63)!=32+i) return false;
            prefix+=sizes[i];
        }
        CMVideoFormatDescriptionRef next=nullptr;
        if (CMVideoFormatDescriptionCreateFromHEVCParameterSets(nullptr,3,data,sizes,4,nullptr,&next) ||
            !next) return false;
        if (format && CMFormatDescriptionEqual(format,next)) {CFRelease(next);return session!=nullptr;}
        reset();
        format=next;
        auto size=CMVideoFormatDescriptionGetDimensions(next);
        if (size.width!=int(width) || size.height!=int(height)) return false;
        NSDictionary *spec=@{(__bridge id)kVTVideoDecoderSpecification_RequireHardwareAcceleratedVideoDecoder:@YES};
        NSDictionary *attrs=@{(__bridge id)kCVPixelBufferPixelFormatTypeKey:@(kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange),
            (__bridge id)kCVPixelBufferIOSurfacePropertiesKey:@{},
            (__bridge id)kCVPixelBufferMetalCompatibilityKey:@YES};
        return !VTDecompressionSessionCreate(nullptr,format,(__bridge CFDictionaryRef)spec,
            (__bridge CFDictionaryRef)attrs,nullptr,&session) && session;
    }
public:
    HardwareDecoder()=default;
    HardwareDecoder(const HardwareDecoder&)=delete;
    HardwareDecoder& operator=(const HardwareDecoder&)=delete;
    ~HardwareDecoder() {reset();}

    bool decode(ur::Frame& f,CVPixelBufferRef original,Error *metric) {
        size_t prefix=0;
        if (!configure(f,prefix) || prefix>=f.bytes.size()) return false;
        const size_t n=f.bytes.size()-prefix;
        CMBlockBufferRef block=nullptr;
        // 'frames' outlives the decoder and these bytes are never altered.
        if (CMBlockBufferCreateWithMemoryBlock(nullptr,f.bytes.data()+prefix,n,kCFAllocatorNull,
                                               nullptr,0,n,0,&block) || !block) return false;
        CMSampleBufferRef sample=nullptr;
        const auto expected=CMTimeMake(int64_t(f.index),fps);
        const CMSampleTimingInfo timing{kCMTimeInvalid,expected,kCMTimeInvalid};
        auto create=CMSampleBufferCreateReady(nullptr,block,format,1,1,&timing,1,&n,&sample);
        CFRelease(block);
        if (create || !sample) return false;
        __block unsigned calls=0;
        __block bool ok=false;
        // Both async and temporal processing flags are clear. The synchronous
        // output handler must deliver this one input before the call returns.
        auto result=VTDecompressionSessionDecodeFrameWithOutputHandler(session,sample,0,nullptr,
            ^(OSStatus status,VTDecodeInfoFlags flags,CVImageBufferRef image,CMTime pts,CMTime) {
                ++calls;
                if (status || (flags&kVTDecodeInfo_FrameDropped) || !CMTIME_IS_NUMERIC(pts) ||
                    CMTimeCompare(pts,expected) || !dimensions(image)) return;
                ok=!metric || measure(original,image,*metric);
            });
        CFRelease(sample);
        return !result && calls==1 && ok;
    }
};

int replay(const char *name,ReplayPattern type,const Plan& plan) {
    Images inputs;
    if (!generate(type,inputs)) return 2;
    Frames frames(ticks);
    if (!encode(plan,inputs,frames)) return 3;
    HardwareDecoder decoder;
    std::vector<Error> data(ticks);
    Error total;
    unsigned count=0;
    for (auto item:plan.accepted) @autoreleasepool {
        auto& e=data[item.id-1];
        if (!decoder.decode(frames[item.id-1],inputs[item.phase()].get(),item.steady()?&e:nullptr))
            return 4;
        if (item.steady()) {total+=e;++count;}
    }
    if (!count || count!=plan.scored || !total.edges) return 5;
    const auto luma=psnr(count*pixelCount,total.y);
    const auto chroma=psnr(count*pixelCount/2,total.uv);
    if (!std::isfinite(luma) || !std::isfinite(chroma)) return 5;
    puts("pattern,id,phase,originalBytes,originalKey,replayBytes,replayKey,ySquared,uvSquared,edges,edgeAbs");
    for (auto item:plan.accepted) if (item.steady()) {
        const auto& f=frames[item.id-1];
        const auto& e=data[item.id-1];
        printf("%s,%u,%u,%u,%u,%zu,%d,%llu,%llu,%llu,%llu\n",
               name,item.id,item.phase(),item.bytes,item.key,f.bytes.size(),int(f.sets[0]!=0),
               e.y,e.uv,e.edges,e.edgeAbs);
    }
    if (fflush(stdout) || ferror(stdout)) return 6;
    fprintf(stderr,"FIDELITY pattern=%s accepted=%zu scored=%u yPsnr=%.6f uvPsnr=%.6f edgeMAE=%.6f\n",
            name,plan.accepted.size(),count,luma,chroma,double(total.edgeAbs)/total.edges);
    return fflush(stderr) || ferror(stderr) ? 6:0;
}
}

int main(int argc,char **argv) {
    if (argc!=2 || mode(argv[1])==ReplayPattern::invalid) return 64;
    alarm(150);
    std::vector<char> raw(fileLimit+1);
    size_t bytes=fread(raw.data(),1,raw.size(),stdin);
    Plan plan;
    if (ferror(stdin) || !feof(stdin) || !parse({raw.data(),bytes},plan)) return 65;
    @autoreleasepool {return replay(argv[1],mode(argv[1]),plan);}
}
