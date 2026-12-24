#pragma once
#ifndef UR_POOL_BENCH
#error "Pool benchmark only"
#endif
#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <string_view>
#include <vector>

namespace trial {
constexpr unsigned width=3840, height=2160, fps=120, kbps=100000, images=12;
constexpr unsigned warmup=2*fps, measured=6*fps, tail=fps/2, ticks=warmup+measured+tail;
constexpr uint64_t due(unsigned i) { return uint64_t(i)*1000000/fps; }
constexpr uint64_t start=due(warmup), stop=due(warmup+measured);
static_assert(start==2000000 && stop==8000000 && due(ticks)==8500000);

struct Options {
    std::string_view pool;
    unsigned slots;
    bool valid() const {
        return (pool=="baseline" && slots==2) ||
               ((pool=="iosurface" || pool=="vt") && (slots==2 || slots==3));
    }
};
inline Options options(std::string_view pool,std::string_view slots) {
    return {pool,slots=="2"?2u:slots=="3"?3u:0u};
}

// No font files, window server or source pixels. Twelve immutable NV12
// images scroll textured panels at three distinct speeds, with a static
// toolbar and a moving panel over them. Nominal studio-range Y and UV.
inline void pattern(unsigned phase,std::vector<uint8_t>& out) {
    out.resize(width*height*3/2);
    for (unsigned row=0;row<height;++row) {
        auto *y=out.data()+row*width;
        const unsigned band=row*3/height;
        const unsigned r=(row+(band+2)*phase)%height;
        for (unsigned col=0;col<width;++col) {
            const unsigned x=(col+phase*(5+2*band))%width;
            const unsigned texture=((x*59+r*37)^((x>>3)*31+(r>>2)*23))&31;
            const unsigned shade=38+((x/21+r/15+((x^r)>>5))%141)+texture;
            const bool panel=row>=710 && row<1080 && col>=490+phase*13 && col<1200+phase*13;
            y[col]=row<60 ? 89 : panel ? (row%23>15?210:55) : shade;
        }
    }
    for (unsigned r=0;r<height/2;r++) {
        auto *uv=out.data()+(height+r)*width;
        for (unsigned c=0;c<width;c+=2) {
            uv[c]=109+((r/18+c/57+phase)%38);
            uv[c+1]=105+((r/5+c/19+phase)%46);
        }
    }
}

// The visible plane width is in bytes for both Y and interleaved UV.
// Padding belongs to the pool. Never infer a stride from the coded width.
inline bool plane(uint8_t *mapped,size_t stride,const uint8_t *source,unsigned n,bool verify) {
    if (!mapped || !source || stride<width || stride>65536 || n>1) return false;
    for (unsigned y=0;y<(height>>n);++y) {
        if (verify) {
            if (std::memcmp(mapped,source,width)) return false;
        } else std::memcpy(mapped,source,width);
        mapped+=stride;
        source+=width;
    }
    return true;
}

struct Row {
    uint64_t attempt=0, submit=0, encoded=0, ready=0, drop=0;
    size_t bytes=0;
    bool accepted=false, key=false;
};
struct Totals {
    unsigned accepted=0, ready=0, dropped=0, late=0, rejected=0, steadyReady=0;
};
inline bool check(const std::vector<Row>& rows,uint64_t origin,Totals& result) {
    if (rows.size()!=ticks || !origin) return false;
    Totals counts{};
    for (unsigned i=0;i<ticks;++i) {
        const Row& r=rows[i];
        if (r.attempt && (r.attempt<origin+due(i) || r.attempt>=origin+due(i+1))) return false;
        if (!r.accepted) {
            if (r.submit || r.encoded || r.ready || r.drop || r.bytes || r.key) return false;
            if (!r.attempt) ++counts.late;
            else ++counts.rejected;
            continue;
        }
        if (!r.attempt || r.submit<r.attempt) return false;
        ++counts.accepted;
        if (r.drop) {
            if (r.drop<r.submit || r.encoded || r.ready || r.bytes || r.key) return false;
            ++counts.dropped;
        } else {
            if (!r.bytes || r.encoded<r.submit || r.ready<r.encoded) return false;
            if (r.ready>=origin+start && r.ready<origin+stop) ++counts.steadyReady;
            ++counts.ready;
        }
    }
    if (!counts.steadyReady) return false;
    result=counts;
    return true;
}
}
