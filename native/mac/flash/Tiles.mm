#include "Tiles.hpp"
#include "../Encoder.hpp"
#import <Foundation/Foundation.h>
#include <CoreVideo/CVPixelBufferIOSurface.h>
#include <algorithm>
#include <array>
#include <atomic>
#include <dispatch/dispatch.h>
#include <cstring>
#include <memory>
#include <new>
#include <zlib.h>

#ifdef UR_SYSTEM_LOGIN_ONLY
#error "Desktop tile processing must never be linked into the login agent"
#endif

namespace ur::flash {
namespace {
constexpr uint32_t side=32, maxSide=8192;
constexpr size_t header=16;
constexpr uint8_t magic[]={'U','R','T',1};
constexpr auto format=kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange;
static_assert((maxSide/side)*(maxSide/side)==UINT16_MAX+1u);
static_assert(header+maxTileCount*(2+side*side*3/2)<=maxTilePayload);

// URT1, codec (0=raw, 1=zlib), reserved zero, width/height/count (u16),
// raw pixel length (u32), strictly increasing raster IDs (u16), then
// tightly packed Y and UV rows per tile. Only pixel bytes are compressed.
// Use explicit little-endian access even on unaligned network buffers.
uint32_t read16(const uint8_t* p) { return p[0] | (uint32_t(p[1])<<8); }
void write16(uint8_t* p,uint32_t n) { p[0]=uint8_t(n); p[1]=uint8_t(n>>8); }

struct Tile {
    uint32_t x,y,w,h;
    uint32_t bytes() const { return w*h*3/2; }
};
struct Grid {
    uint32_t width,height,cols,rows;
    bool load(CVPixelBufferRef image) {
        if (!image || CVPixelBufferGetPixelFormatType(image)!=format ||
            CVPixelBufferGetPlaneCount(image)!=2) return false;
        const size_t w=CVPixelBufferGetWidth(image),h=CVPixelBufferGetHeight(image);
        if (!w || !h || ((w|h)&1) || w>maxSide || h>maxSide) return false;
        for (size_t p=0;p<2;++p) {
            const size_t step=CVPixelBufferGetBytesPerRowOfPlane(image,p);
            if (CVPixelBufferGetWidthOfPlane(image,p)!=(w>>p) ||
                CVPixelBufferGetHeightOfPlane(image,p)!=(h>>p) ||
                step<w || step>SIZE_MAX/(h>>p)) return false;
        }
        width=uint32_t(w); height=uint32_t(h);
        cols=(width+side-1)/side; rows=(height+side-1)/side;
        return true;
    }
    Tile tile(uint32_t id) const {
        const uint32_t x=id%cols*side,y=id/cols*side;
        return {x,y,std::min(side,width-x),std::min(side,height-y)};
    }
};

class Planes {
    CVPixelBufferRef locked=nullptr;
    CVPixelBufferLockFlags flags;
    uint8_t* data[2]{};
    size_t stride[2]{};
public:
    explicit Planes(CVPixelBufferRef pb,CVPixelBufferLockFlags access=kCVPixelBufferLock_ReadOnly)
        : flags(access) {
        if (CVPixelBufferLockBaseAddress(pb,flags)!=kCVReturnSuccess) return;
        locked=pb;
        for (size_t p=0;p<2;++p) {
            stride[p]=CVPixelBufferGetBytesPerRowOfPlane(pb,p);
            data[p]=static_cast<uint8_t*>(CVPixelBufferGetBaseAddressOfPlane(pb,p));
            if (!data[p]) {finish();break;}
        }
    }
    bool valid() const {return locked!=nullptr;}
    bool finish() {
        if (!locked) return false;
        auto held=locked; locked=nullptr;
        return CVPixelBufferUnlockBaseAddress(held,flags)==kCVReturnSuccess;
    }
    ~Planes(){if (locked) finish();}
    Planes(const Planes&)=delete;
    Planes& operator=(const Planes&)=delete;
    uint8_t* row(unsigned p,uint32_t y) const { return data[p]+y*stride[p]; }
    void copyFrom(const Planes& base,Grid grid) {
        for (unsigned p=0;p<2;++p) {
            const uint32_t height=grid.height>>p;
            if (stride[p]==grid.width && base.stride[p]==grid.width)
                memcpy(data[p],base.data[p],size_t(height)*grid.width);
            else for (uint32_t y=0;y<height;++y)
                memcpy(row(p,y),base.row(p,y),grid.width);
        }
    }
};

// The last tile row at 2160p is only 16 luma and 8 chroma rows. UV pairs
// share the luma byte offset because origins and extents are even.
template<bool packing,typename Byte>
void transfer(const Planes& image,Tile tile,Byte*& cursor) {
    for (unsigned p=0;p<2;++p) {
        for (uint32_t y=tile.y>>p;y<((tile.y+tile.h)>>p);++y) {
            uint8_t* row=image.row(p,y)+tile.x;
            if constexpr (packing) memcpy(cursor,row,tile.w);
            else memcpy(row,cursor,tile.w);
            cursor+=tile.w;
        }
    }
}

using IDs=std::array<uint16_t,maxTileCount>;
bool expired(const TileBudget& b) {return b.deadlineUS && nowUS()>=b.deadlineUS;}
bool overBudget(const TileBudget& b,const TileStats& stats) {
    const auto meta=header+2*stats.count;
    return stats.count>b.maxTiles || meta>=b.maxBytes ||
        (!b.allowZlib && meta+stats.rawBytes>b.maxBytes);
}
constexpr uint32_t stripes=4;
struct alignas(128) Strip {
    IDs ids;
    TileStats stats;
};
struct Progress {
    std::atomic<uint32_t> count{0};
    std::atomic<bool> cancel{false};
};

// Count only proven changes in distinct tile rows. This can reject a
// full-motion frame before dispatching any parallel work. A sparse sample
// never authorizes a patch: the following scan still checks every byte.
bool dense(const Planes& prev,const Planes& next,Grid grid,const TileBudget& b,TileStats& stats) {
    TileStats observed{};
    for (uint32_t i=0;i<stripes;++i) {
        const auto band=(2*i+1)*grid.rows/(2*stripes);
        const uint32_t y=band*side,h=std::min(side,grid.height-y);
        const auto a=prev.row(0,y),z=next.row(0,y);
        const auto u=prev.row(1,y/2),v=next.row(1,y/2);
        for (uint32_t x=0;x<grid.width;x+=side) {
            const auto w=std::min(side,grid.width-x);
            if (!memcmp(a+x,z+x,w) && !memcmp(u+x,v+x,w)) continue;
            ++observed.count;
            observed.rawBytes+=w*h*3/2;
            if (overBudget(b,observed)) {stats=observed;return true;}
        }
    }
    return false;
}

// One pass over unchanged rows. Only inspect individual spans in a row
// with an actual difference. Skip the remainder of a fully dirty band.
bool scan(const Planes& prev,const Planes& next,Grid grid,const TileBudget& b,
          IDs& ids,TileStats& stats,uint32_t begin,uint32_t limit,Progress* progress) {
    for (uint32_t band=begin;band<limit;++band) {
        if (expired(b) || (progress && progress->cancel.load(std::memory_order_relaxed))) return false;
        std::array<bool,maxSide/side> dirty{};
        const uint32_t start=band*side,end=std::min(start+side,grid.height);
        const uint32_t first=stats.count;
        for (unsigned p=0;p<2 && stats.count-first<grid.cols;++p) {
            for (uint32_t y=start>>p;y<(end>>p) && stats.count-first<grid.cols;++y) {
                const auto a=prev.row(p,y),z=next.row(p,y);
                if (!memcmp(a,z,grid.width)) continue;
                for (uint32_t x=0;x<grid.cols;++x) {
                    if (dirty[x]) continue;
                    const uint32_t offset=x*side,w=std::min(side,grid.width-offset);
                    if (w==side ? !memcmp(a+offset,z+offset,side) : !memcmp(a+offset,z+offset,w)) continue;
                    dirty[x]=true;
                    stats.rawBytes+=w*(end-start)*3/2;
                    ++stats.count;
                    if (overBudget(b,stats)) return false;
                }
            }
        }
        if (stats.count==first) continue;
        const auto found=stats.count-first;
        if (progress && progress->count.fetch_add(found,std::memory_order_relaxed)+found>b.maxTiles)
            return false;
        uint32_t write=first;
        for (uint32_t x=0;x<grid.cols;++x)
            if (dirty[x]) ids[write++]=uint16_t(band*grid.cols+x);
    }
    return !expired(b);
}

bool collect(const Planes& prev,const Planes& next,Grid grid,const TileBudget& b,
             IDs& ids,TileStats& stats) {
    if (grid.width*grid.height<2*1024*1024 || grid.rows<stripes)
        return scan(prev,next,grid,b,ids,stats,0,grid.rows,nullptr);
    if (expired(b) || dense(prev,next,grid,b,stats) || expired(b)) return false;
    // Synchronous dispatch uses the calling thread and libdispatch's
    // existing worker pool. Both read locks outlive the whole group. Each
    // worker writes to private storage and observes cancellation per band.
    Progress progress;
    Strip parts[stripes];
    struct Work {
        const Planes& prev;
        const Planes& next;
        Grid grid;
        const TileBudget& budget;
        Strip* parts;
        Progress& progress;
    } work{prev,next,grid,b,parts,progress};
    dispatch_apply_f(stripes,DISPATCH_APPLY_AUTO,&work,[](void* context,size_t i) {
        const auto& job=*static_cast<Work*>(context);
        auto& part=job.parts[i];
        const auto begin=uint32_t(i*job.grid.rows/stripes);
        const auto limit=uint32_t((i+1)*job.grid.rows/stripes);
        if (!scan(job.prev,job.next,job.grid,job.budget,part.ids,part.stats,begin,limit,&job.progress))
            job.progress.cancel.store(true,std::memory_order_relaxed);
    });
    for (const auto& part:parts) {
        stats.count+=part.stats.count;
        stats.rawBytes+=part.stats.rawBytes;
    }
    if (progress.cancel.load(std::memory_order_relaxed) || overBudget(b,stats) || expired(b)) return false;
    // Ascending strip order restores strict raster order regardless of
    // completion order. Never concatenate a partially cancelled scan.
    auto write=ids.begin();
    for (const auto& part:parts) write=std::copy_n(part.ids.begin(),part.stats.count,write);
    return true;
}

// Look for repeated runs typical of text, selections and solid fills.
// Avoid paying for a full deflate pass on noisy tiles or tiny edge strips.
bool compressible(const uint8_t* data,size_t n) {
    if (n<512) return false;
    size_t hits=0,probes=0;
    for (size_t p=0;p+16<=n;p+=64) {
        hits+=!memcmp(data+p,data+p+8,8);
        ++probes;
    }
    return hits*4>=probes;
}
TileResult encode(CVPixelBufferRef prev,CVPixelBufferRef current,std::vector<uint8_t>& out,
                  TileBudget budget,TileStats& stats) {
    constexpr auto fallback=TileResult::fallback;
    Grid grid{},other{};
    if (!budget.maxTiles || budget.maxBytes<=header+2 || expired(budget) ||
        !grid.load(prev) || !other.load(current) || grid.width!=other.width ||
        grid.height!=other.height) return fallback;
    if (prev==current) return TileResult::identical;
    budget.maxTiles=std::min(budget.maxTiles,maxTileCount);
    budget.maxBytes=std::min(budget.maxBytes,maxTilePayload);
    IDs ids;
    Planes a(prev),b(current);
    if (!a.valid() || !b.valid() || !collect(a,b,grid,budget,ids,stats) || !a.finish()) return fallback;
    if (!stats.count) return b.finish()?TileResult::identical:fallback;
    const size_t meta=header+2*stats.count;
    out.resize(meta+stats.rawBytes);
    memcpy(out.data(),magic,sizeof magic);
    out[4]=0; out[5]=0;
    write16(out.data()+6,grid.width); write16(out.data()+8,grid.height);
    write16(out.data()+10,stats.count);
    write16(out.data()+12,stats.rawBytes); write16(out.data()+14,stats.rawBytes>>16);
    uint8_t* cursor=out.data()+meta;
    for (uint32_t i=0;i<stats.count;++i) {
        write16(out.data()+header+2*i,ids[i]);
        transfer<true>(b,grid.tile(ids[i]),cursor);
    }
    if (!b.finish() || expired(budget)) return fallback;
    if (budget.allowZlib && compressible(out.data()+meta,stats.rawBytes)) {
        // Cap the compressed form at the smaller of the wire budget and
        // 7/8 of the source. Z_BUF_ERROR is an expected raw/HEVC fallback.
        uLongf available=std::min<size_t>(stats.rawBytes*7/8,budget.maxBytes-meta);
        std::vector<uint8_t> zipped(available);
        if (compress2(zipped.data(),&available,out.data()+meta,stats.rawBytes,Z_BEST_SPEED)==Z_OK) {
            out[4]=1;
            memcpy(out.data()+meta,zipped.data(),available);
            out.resize(meta+available);
            stats.compressed=true;
        }
    }
    if (out.size()>budget.maxBytes || expired(budget)) return fallback;
    return TileResult::encoded;
}

CVPixelBufferRef decode(CVPixelBufferRef base,const uint8_t* data,size_t size,TileStats& stats) {
    Grid grid{};
    if (!data || size<=header || size>maxTilePayload || memcmp(data,magic,sizeof magic) ||
        data[4]>1 || data[5] || !grid.load(base) || read16(data+6)!=grid.width ||
        read16(data+8)!=grid.height) return nullptr;
    const uint32_t count=read16(data+10);
    const size_t meta=header+2*count;
    if (!count || count>maxTileCount || count>grid.cols*grid.rows || size<=meta) return nullptr;
    // Derive the exact expansion bound from locally validated geometry.
    // No allocation, decompression or pixel access before validating IDs.
    IDs ids;
    uint32_t raw=0;
    for (uint32_t i=0;i<count;++i) {
        const uint32_t id=read16(data+header+2*i);
        if (id>=grid.cols*grid.rows || (i && id<=ids[i-1])) return nullptr;
        ids[i]=uint16_t(id);
        raw+=grid.tile(id).bytes();
    }
    if (raw!=(read16(data+12)|(read16(data+14)<<16))) return nullptr;
    const uint8_t* cursor=data+meta;
    std::vector<uint8_t> pixels;
    if (data[4]) {
        if (size-meta>=raw) return nullptr;
        uLongf expanded=raw;
        uLong consumed=size-meta;
        pixels.resize(raw);
        if (uncompress2(pixels.data(),&expanded,cursor,&consumed)!=Z_OK ||
            expanded!=raw || consumed!=size-meta) return nullptr;
        cursor=pixels.data();
    } else if (size-meta!=raw) return nullptr;

    CVPixelBufferRef output=nullptr;
    NSDictionary* attrs=@{(__bridge id)kCVPixelBufferIOSurfacePropertiesKey:@{},
                          (__bridge id)kCVPixelBufferMetalCompatibilityKey:@YES};
    if (CVPixelBufferCreate(nullptr,grid.width,grid.height,format,
        (__bridge CFDictionaryRef)attrs,&output)!=kCVReturnSuccess || !output) return nullptr;
    std::unique_ptr<__CVBuffer,decltype(&CVPixelBufferRelease)> owner(output,CVPixelBufferRelease);
    Grid layout{};
    if (!CVPixelBufferGetIOSurface(output) || !layout.load(output) ||
        layout.width!=grid.width || layout.height!=grid.height) return nullptr;
    Planes src(base),dst(output,0);
    if (!src.valid() || !dst.valid()) return nullptr;
    dst.copyFrom(src,grid);
    if (!src.finish()) return nullptr;
    for (uint32_t i=0;i<count;++i) transfer<false>(dst,grid.tile(ids[i]),cursor);
    if (!dst.finish()) return nullptr;
    stats.count=count; stats.rawBytes=raw; stats.compressed=data[4]!=0;
    return owner.release();
}
} // namespace

TileResult encodeTiles(CVPixelBufferRef prev,CVPixelBufferRef current,std::vector<uint8_t>& out,
                       TileBudget budget,TileStats* stats) {
    const auto start=nowUS();
    TileStats local{};
    TileResult result=TileResult::fallback;
    out.clear();
    try {result=encode(prev,current,out,budget,local);}
    catch (const std::bad_alloc&) {}
    if (result!=TileResult::encoded) {out.clear();local.compressed=false;}
    if (stats) {local.elapsedUS=nowUS()-start; *stats=local;}
    return result;
}
CVPixelBufferRef decodeTiles(CVPixelBufferRef base,const uint8_t* data,size_t size,TileStats* stats) {
    const auto start=nowUS();
    TileStats local{};
    CVPixelBufferRef result=nullptr;
    @autoreleasepool {
        try {result=decode(base,data,size,local);}
        catch (const std::bad_alloc&) {}
    }
    if (stats) {local.elapsedUS=nowUS()-start; *stats=local;}
    return result;
}
} // namespace ur::flash
