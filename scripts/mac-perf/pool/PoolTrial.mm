#ifndef UR_POOL_BENCH
#error "Only for the isolated synthetic hardware test"
#endif
#import <Foundation/Foundation.h>
#import <IOSurface/IOSurface.h>
#include <array>
#include <cstdio>
#include <mach/mach_time.h>
#include <mutex>
#include <pthread.h>
#include <unistd.h>
#include "Encoder.hpp"
#include "Trial.hpp"

namespace {
using namespace trial;
using Image=std::shared_ptr<__CVBuffer>;
using Images=std::array<Image,images>;

bool transfer(CVPixelBufferRef image,const std::vector<uint8_t>& data,bool verify) {
    if (!image || !CVPixelBufferGetIOSurface(image) ||
        CVPixelBufferGetWidth(image)!=width || CVPixelBufferGetHeight(image)!=height ||
        CVPixelBufferGetPixelFormatType(image)!=kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange ||
        CVPixelBufferGetPlaneCount(image)!=2 || data.size()!=width*height*3/2) return false;
    const auto flags=verify ? kCVPixelBufferLock_ReadOnly : CVPixelBufferLockFlags(0);
    if (CVPixelBufferLockBaseAddress(image,flags)!=kCVReturnSuccess) return false;
    bool ok=true;
    for (unsigned p=0;p<2 && ok;++p) {
        ok=CVPixelBufferGetWidthOfPlane(image,p)==(width>>p) &&
           CVPixelBufferGetHeightOfPlane(image,p)==(height>>p) &&
           plane(static_cast<uint8_t*>(CVPixelBufferGetBaseAddressOfPlane(image,p)),
                 CVPixelBufferGetBytesPerRowOfPlane(image,p),data.data()+p*width*height,p,verify);
    }
    return CVPixelBufferUnlockBaseAddress(image,flags)==kCVReturnSuccess && ok;
}

bool fill(CVPixelBufferPoolRef pool,Images& frames) {
    if (!pool) return false;
    std::vector<uint8_t> generated;
    for (unsigned i=0;i<images;i++) @autoreleasepool {
        CVPixelBufferRef image=nullptr;
        if (CVPixelBufferPoolCreatePixelBuffer(nullptr,pool,&image) || !image) return false;
        frames[i]=Image(image,CVPixelBufferRelease);
        pattern(i,generated);
        if (!transfer(image,generated,false) || !transfer(image,generated,true)) return false;
        for (unsigned j=0;j<i;++j) {
            if (CVPixelBufferGetIOSurface(image)==CVPixelBufferGetIOSurface(frames[j].get())) return false;
        }
    }
    return true;
}

bool waitUntil(uint64_t target,mach_timebase_info_data_t scale) {
    while (ur::nowUS()<target) {
        const uint64_t tick=uint64_t((__uint128_t(target)*1000*scale.denom+scale.numer-1)/scale.numer);
        if (mach_wait_until(tick)!=KERN_SUCCESS) return false;
    }
    return true;
}

int fail(const char *reason) {
    fprintf(stderr,"Pool trial failed: %s\n",reason);
    return 1;
}

int run(const Options& mode) {
    std::mutex guard;
    bool invalid=false;
    std::vector<Row> rows(ticks);
    std::vector<uint64_t> stamps(ticks);
    Images frames;
    // VT can complete inline. Only the calling thread writes .attempt and
    // .accepted. All terminal callback writes are serialized independently.
    ur::Encoder encoder({width,height,fps,kbps,true},[&](ur::Frame&& frame) {
        const auto ready=ur::nowUS();
        std::lock_guard lock(guard);
        if (!frame.index || frame.index>ticks) {invalid=true;return;}
        auto& r=rows[frame.index-1];
        if (r.ready || r.drop || frame.encoded<frame.submit) {invalid=true;return;}
        r.encoded=frame.encoded;
        r.ready=ready;
        r.bytes=frame.bytes.size();
        r.key=frame.sets[0]!=0;
    },[&](uint64_t index) {
        const auto when=ur::nowUS();
        std::lock_guard lock(guard);
        if (!index || index>ticks) {invalid=true;return;}
        auto& r=rows[index-1];
        if (r.ready || r.drop) {invalid=true;return;}
        r.drop=when;
    });
    if (!encoder.configurePoolTrial(mode.slots,mode.pool!="baseline",stamps) || !encoder.open())
        return fail("could not prepare required hardware HEVC session");
    if (mode.pool=="vt") {
        auto pool=encoder.poolForTrial();
        if (!pool) return fail("VTCompressionSessionGetPixelBufferPool returned no pool");
        if (!fill(pool,frames)) return fail("VT pool NV12 allocation, mapping or byte verification");
    } else {
        NSDictionary *attrs=@{(__bridge id)kCVPixelBufferWidthKey:@(width),
            (__bridge id)kCVPixelBufferHeightKey:@(height),
            (__bridge id)kCVPixelBufferPixelFormatTypeKey:@(kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange),
            (__bridge id)kCVPixelBufferIOSurfacePropertiesKey:@{}};
        CVPixelBufferPoolRef pool=nullptr;
        if (CVPixelBufferPoolCreate(nullptr,nullptr,(__bridge CFDictionaryRef)attrs,&pool) || !pool)
            return fail("IOSurface pool creation");
        const bool filled=fill(pool,frames);
        CVPixelBufferPoolRelease(pool);
        if (!filled) return fail("IOSurface NV12 allocation, mapping or byte verification");
    }
    mach_timebase_info_data_t scale{};
    if (mach_timebase_info(&scale)!=KERN_SUCCESS || !scale.numer || !scale.denom ||
        pthread_set_qos_class_self_np(QOS_CLASS_USER_INTERACTIVE,0))
        return fail("clock or sender QoS");
    const auto origin=ur::nowUS()+30000;
    for (unsigned i=0;i<ticks;i++) @autoreleasepool {
        const uint64_t target=origin+due(i),deadline=origin+due(i+1);
        if (!waitUntil(target,scale)) return fail("absolute deadline");
        const uint64_t attempt=ur::nowUS();
        if (attempt>=deadline) continue; // No catch-up or duplicated source IDs.
        rows[i].attempt=attempt;
        rows[i].accepted=encoder.encode(frames[i%images].get(),i+1,target,attempt,deadline);
        if (encoder.failed()) return fail("encoder rejected a frame with an error");
    }
    encoder.finish();
    std::lock_guard lock(guard);
    if (invalid || encoder.failed()) return fail("output callback or drain error");
    for (unsigned i=0;i<ticks;i++) rows[i].submit=stamps[i];
    Totals total{};
    if (!check(rows,origin,total) || total.dropped!=encoder.drops()) return fail("inconsistent output");
    puts("id,dueUs,attemptUs,submitUs,encodedUs,readyUs,dropUs,bytes,key");
    for (unsigned i=0;i<ticks;i++) {
        const auto& r=rows[i];
        printf("%u,%llu",i+1,due(i));
        for (uint64_t t:{r.attempt,r.submit,r.encoded,r.ready,r.drop}) {
            putchar(',');
            if (t) printf("%llu",t-origin);
        }
        printf(",%zu,%d\n",r.bytes,int(r.key));
    }
    if (fflush(stdout) || ferror(stdout)) return fail("CSV output");
    fprintf(stderr,"POOL source=%s slots=%u codec=hevc width=%u height=%u fps=%u kbps=%u "
            "images=%u ticks=%u warmupUs=%llu stopUs=%llu accepted=%u ready=%u dropped=%u "
            "late=%u rejected=%u steadyReady=%u\n",mode.pool.data(),mode.slots,width,height,fps,kbps,
            images,ticks,start,stop,total.accepted,total.ready,total.dropped,total.late,
            total.rejected,total.steadyReady);
    return fflush(stderr) || ferror(stderr) ? 2:0;
}
}

int main(int argc,char **argv) {
    if (argc!=3 || !trial::options(argv[1],argv[2]).valid()) {
        fputs("Usage: PoolTrial baseline 2 | PoolTrial (iosurface|vt) (2|3)\n",stderr);
        return 64;
    }
    alarm(28);
    @autoreleasepool { return run(trial::options(argv[1],argv[2])); }
}
