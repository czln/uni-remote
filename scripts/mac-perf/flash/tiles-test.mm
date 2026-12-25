// CPU-only. Uses caller-owned NV12 planes and IOSurface memory; no view,
// screen capture, Metal device, encoder, decoder, input or network access.
// clang++ -std=c++20 -O2 -fobjc-arc -I native/mac native/mac/flash/Tiles.mm \
//   scripts/mac-perf/flash/tiles-test.mm -framework Foundation -framework CoreVideo -lz -o /tmp/tiles-test
#include "flash/Tiles.hpp"
#import <Foundation/Foundation.h>
#include <CoreVideo/CVPixelBufferIOSurface.h>
#include <algorithm>
#include <array>
#include <cassert>
#include <cstring>
#include <cstdio>
#include <memory>
#include <zlib.h>

namespace {
using namespace ur::flash;
using Bytes=std::vector<uint8_t>;
using Image=std::unique_ptr<__CVBuffer,decltype(&CVPixelBufferRelease)>;
constexpr auto format=kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange;

// Deliberately choose different strides between planes and between images.
// A detector comparing padding will interpret unchanged content as motion.
struct Source {
    size_t width,height;
    size_t stride[2];
    Bytes y,uv;
    CVPixelBufferRef buffer=nullptr;
    Source(size_t w,size_t h,size_t pad=0,OSType fmt=format)
        : width(w),height(h),stride{w+pad,w+pad+(pad?16:0)},
          y(h*stride[0],uint8_t(pad+1)),uv((h/2)*stride[1],uint8_t(pad+2)) {
        void* base[]={y.data(),uv.data()};
        size_t widths[]={w,w/2},heights[]={h,h/2};
        for (size_t r=0;r<h;++r) memset(y.data()+r*stride[0],76,w);
        for (size_t r=0;r<h/2;++r) memset(uv.data()+r*stride[1],134,w);
        const auto result=CVPixelBufferCreateWithPlanarBytes(nullptr,w,h,fmt,nullptr,0,2,
            base,widths,heights,stride,nullptr,nullptr,nullptr,&buffer);
        assert(result==kCVReturnSuccess && buffer);
    }
    Source(const Source&)=delete;
    ~Source(){CVPixelBufferRelease(buffer);}
    void expect(CVPixelBufferRef result) const {
        assert(result && CVPixelBufferGetPixelFormatType(result)==format);
        assert(CVPixelBufferGetWidth(result)==width && CVPixelBufferGetHeight(result)==height);
        assert(CVPixelBufferLockBaseAddress(result,kCVPixelBufferLock_ReadOnly)==kCVReturnSuccess);
        for (size_t p=0;p<2;p++) {
            const auto data=static_cast<const uint8_t*>(CVPixelBufferGetBaseAddressOfPlane(result,p));
            const auto pitch=CVPixelBufferGetBytesPerRowOfPlane(result,p);
            for (size_t r=0;r<(height>>p);++r)
                assert(!memcmp(data+r*pitch,(p?uv:y).data()+r*stride[p],width));
        }
        assert(CVPixelBufferUnlockBaseAddress(result,kCVPixelBufferLock_ReadOnly)==kCVReturnSuccess);
    }
};

Image restore(CVPixelBufferRef base,const Bytes& data,TileStats* stats=nullptr) {
    Image image(decodeTiles(base,data.data(),data.size(),stats),CVPixelBufferRelease);
    assert(image && CVPixelBufferGetIOSurface(image.get()) &&
           CVPixelBufferGetIOSurface(base)!=CVPixelBufferGetIOSurface(image.get()));
    return image;
}

void edge(uint32_t w,uint32_t h) {
    Source a(w,h,8),b(w,h,24);
    Bytes packet={1,2,3};
    TileStats stats{};
    assert(encodeTiles(a.buffer,b.buffer,packet,{},&stats)==TileResult::identical);
    assert(packet.empty() && stats.count==0 && stats.rawBytes==0);
    assert(encodeTiles(a.buffer,a.buffer,packet)==TileResult::identical);
    b.y[(h-1)*b.stride[0]+w-1]^=1;
    b.uv[(h/2-1)*b.stride[1]+w-1]^=1;
    assert(encodeTiles(a.buffer,b.buffer,packet,{.allowZlib=false},&stats)==TileResult::encoded);
    const uint32_t active=((w-1)%32+1)*((h-1)%32+1)*3/2;
    assert(stats.count==1 && !stats.compressed && stats.rawBytes==active && packet.size()==18+active);
    auto image=restore(a.buffer,packet);
    b.expect(image.get());
    // The next delta changes only chroma at a different corner. Keep all
    // outstanding references live to catch accidental in-place mutation.
    Source c(w,h);
    c.y.back()^=1;c.uv.back()^=1;c.uv.front()^=1;
    assert(encodeTiles(b.buffer,c.buffer,packet,{},&stats)==TileResult::encoded && stats.count==1);
    auto last=restore(image.get(),packet);
    c.expect(last.get()); b.expect(image.get());
    assert(a.y.front()==76 && a.y[(h-1)*a.stride[0]+w-1]==76 && a.uv.front()==134);
}

void limits() {
    Source a(544,512),b(544,512),bad(64,64),full(544,512,0,kCVPixelFormatType_420YpCbCr8BiPlanarFullRange);
    Bytes packet{4,5,6};
    TileStats stats;
    auto fallback=[&](TileBudget budget){
        assert(encodeTiles(a.buffer,b.buffer,packet,budget,&stats)==TileResult::fallback);
        assert(packet.empty() && !stats.compressed);
    };
    assert(encodeTiles(a.buffer,bad.buffer,packet)==TileResult::fallback && packet.empty());
    assert(encodeTiles(a.buffer,full.buffer,packet)==TileResult::fallback);
    assert(encodeTiles(nullptr,b.buffer,packet)==TileResult::fallback);
    assert(encodeTiles(a.buffer,nullptr,packet)==TileResult::fallback);
    b.y[0]^=1;
    fallback({.deadlineUS=1});fallback({.maxTiles=0});fallback({.maxBytes=18});
    fallback({.maxBytes=1553,.allowZlib=false});
    assert(encodeTiles(a.buffer,b.buffer,packet,{.maxBytes=1554,.allowZlib=false})==TileResult::encoded);
    b.y[32]^=1;
    fallback({.maxTiles=1});
    assert(stats.count==2);
    for (unsigned t=2;t<256;t++) b.y[(t/17)*32*b.width+(t%17)*32]^=1;
    assert(encodeTiles(a.buffer,b.buffer,packet,{.maxTiles=UINT32_MAX,.maxBytes=UINT32_MAX,
        .allowZlib=false},&stats)==TileResult::encoded);
    assert(stats.count==maxTileCount && packet.size()<=maxTilePayload);
    auto image=restore(a.buffer,packet);
    b.expect(image.get());
    b.y[15*32*b.width+32]^=1;
    fallback({.maxTiles=UINT32_MAX,.maxBytes=UINT32_MAX});
    assert(stats.count==maxTileCount+1);
}

void stripes() {
    // A non-divisible number of bands, partial right and bottom tiles and
    // differences on both sides of every stripe boundary. Change only the
    // final row in each band, never the rows used by the early reject.
    constexpr uint32_t w=3838,h=2114,rows=(h+31)/32,cols=(w+31)/32;
    Source a(w,h,8),b(w,h,96);
    Bytes packet;
    TileStats stats;
    for (uint32_t band=0;band<rows;++band) {
        const auto end=std::min((band+1)*32,h);
        b.y[(end-1)*b.stride[0]+w-1]^=1;
        b.uv[(end/2-1)*b.stride[1]+1]^=1;
    }
    const TileBudget exact{2*rows,maxTilePayload,false};
    assert(encodeTiles(a.buffer,b.buffer,packet,exact,&stats)==TileResult::encoded);
    assert(stats.count==2*rows && stats.rawBytes==(32+30)*h*3/2);
    const auto id=[&](size_t n){return packet[16+2*n]+(uint32_t(packet[17+2*n])<<8);};
    for (uint32_t band=0;band<rows;++band) {
        assert(id(2*band)==band*cols);
        assert(id(2*band+1)==band*cols+cols-1);
    }
    auto image=restore(a.buffer,packet);
    b.expect(image.get());
    const uint32_t rawSize=uint32_t(packet.size());
    for (const auto budget : {TileBudget{exact.maxTiles-1,maxTilePayload,false},
                              TileBudget{exact.maxTiles,rawSize-1,false}}) {
        assert(encodeTiles(a.buffer,b.buffer,packet,budget,&stats)==TileResult::fallback);
        assert(packet.empty());
    }
    assert(encodeTiles(a.buffer,b.buffer,packet,{exact.maxTiles,rawSize,true},&stats)==TileResult::encoded);
    assert(stats.compressed);
    auto zipped=restore(a.buffer,packet);
    b.expect(zipped.get());
    // Enough chroma-only changes for a conclusive dense rejection.
    std::fill(b.uv.begin(),b.uv.end(),0);
    assert(encodeTiles(a.buffer,b.buffer,packet,{},&stats)==TileResult::fallback);
    assert(packet.empty() && stats.count==129);
    // Many changes between probes must still abort the complete scan.
    std::fill(b.uv.begin(),b.uv.end(),134);
    for (uint32_t y=3;y<h;y+=32) memset(b.y.data()+y*b.stride[0],0,w);
    assert(encodeTiles(a.buffer,b.buffer,packet,{},&stats)==TileResult::fallback);
    assert(packet.empty() && stats.count>128);
}

void malformed() {
    Source a(66,66),b(66,66);
    b.y[32]^=1;b.y.back()^=1;
    // An earlier tile can be discovered late in the band via the UV pass.
    b.uv[0]^=1;
    Bytes raw,packed;
    TileStats stats;
    assert(encodeTiles(a.buffer,b.buffer,raw,{.allowZlib=false},&stats)==TileResult::encoded);
    assert(stats.count==3 && !stats.compressed && raw[16]==0 && raw[18]==1 && raw[20]==8);
    assert(encodeTiles(a.buffer,b.buffer,packed,{.maxBytes=300},&stats)==TileResult::encoded);
    assert(packed.size()<=300 && stats.compressed);
    auto image=restore(a.buffer,packed,&stats);
    assert(stats.compressed && stats.count==3 && stats.rawBytes==3078);
    b.expect(image.get());
    const auto reject=[&](const Bytes& packet) {
        assert(!decodeTiles(a.buffer,packet.data(),packet.size(),&stats));
        assert(!stats.count && !stats.rawBytes && !stats.compressed);
    };
    assert(!decodeTiles(nullptr,raw.data(),raw.size()));
    assert(!decodeTiles(a.buffer,nullptr,raw.size()));
    assert(!decodeTiles(a.buffer,raw.data(),maxTilePayload+1));
    for (size_t i=0;i<packed.size();++i) assert(!decodeTiles(a.buffer,packed.data(),i));
    for (size_t i=0;i<raw.size();++i) assert(!decodeTiles(a.buffer,raw.data(),i));
    for (auto bad : {raw,packed}) {
        bad.push_back(0);reject(bad);
    }
    for (size_t i=0;i<16;++i) {auto bad=raw;bad[i]^=0xff;reject(bad);}
    auto bad=raw;bad[18]=0;reject(bad); // repeated
    bad=raw;std::swap(bad[16],bad[18]);reject(bad); // descending
    bad=raw;bad[20]=9;reject(bad); // outside the image
    bad=raw;bad[20]=4;reject(bad); // interior tile has a different byte count
    bad=packed;bad.back()^=1;reject(bad); // broken checksum
    bad=packed;bad.insert(bad.end(),packed.begin()+22,packed.end());reject(bad); // two streams
    for (unsigned expanded : {3077,3079,1024*1024}) {
        Bytes extra(expanded,0);
        bad=packed; bad.resize(22+compressBound(extra.size()));
        uLongf size=bad.size()-22;
        assert(compress2(bad.data()+22,&size,extra.data(),extra.size(),Z_BEST_COMPRESSION)==Z_OK);
        bad.resize(22+size);reject(bad);
    }
}
} // namespace

int main() {
    @autoreleasepool {
        edge(2,2);edge(32,32);edge(34,34);edge(64,96);edge(3024,1964);edge(3840,2160);
        limits();stripes();malformed();
        puts("NV12 tile round trips, clipping, strides, budgets and malformed inputs passed");
    }
}
