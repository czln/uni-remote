#pragma once
#if !defined(UR_FIDELITY_BENCH) || defined(UR_POOL_BENCH) || defined(UR_ADMISSION_BENCH)
#error "Isolated quality replay only"
#endif
// Include the exact admission trial's source and timing constants, not the
// pool experiment's encoder. The production Encoder is compiled separately.
#define UR_POOL_BENCH
#include "../pool/Trial.hpp"
#undef UR_POOL_BENCH
#include <array>
#include <cmath>
#include <limits>

namespace fidelity {
using namespace trial;
constexpr uint32_t missing=std::numeric_limits<uint32_t>::max();
constexpr size_t fileLimit=192*1024, payloadLimit=8*1024*1024+3*4096;
constexpr uint64_t pixelCount=uint64_t(width)*height;
constexpr uint32_t edgeThreshold=64;
constexpr std::string_view header="id,dueUs,attemptUs,submitUs,encodedUs,readyUs,dropUs,bytes,key";
static_assert(ticks==1020 && images==12 && width==3840 && height==2160 && fps==120);
enum class ReplayPattern { invalid, motion, text };
constexpr ReplayPattern mode(std::string_view name) {
    if (name=="motion") return ReplayPattern::motion;
    if (name=="text") return ReplayPattern::text;
    return ReplayPattern::invalid;
}
struct Source {
    uint32_t id=0, bytes=0, key=0;
    uint32_t phase() const { return (id-1)%images; }
    bool steady() const { return id>warmup && id<=warmup+measured; }
};
struct Plan {
    std::vector<Source> accepted;
    unsigned scored=0;
};

inline bool number(std::string_view cell,uint32_t& target) {
    if (cell.empty()) {target=missing;return true;}
    if (cell.size()>8 || (cell.size()>1 && cell.front()=='0')) return false;
    target=0;
    for (char c:cell) {
        if (c<'0' || c>'9') return false;
        target=target*10+unsigned(c-'0');
    }
    return true;
}

// Require a complete, canonical admission CSV. In particular, an accepted
// input that failed to produce a frame would change rate-control history
// and cannot be represented as a skipped tick in a clean re-encode.
inline bool parse(std::string_view csv,Plan& out) {
    if (csv.size()>fileLimit || !csv.starts_with(header) ||
        csv.size()==header.size() || csv[header.size()]!='\n') return false;
    csv.remove_prefix(header.size()+1);
    Plan plan;
    uint32_t previous=0;
    for (unsigned i=0;i<ticks;++i) {
        std::array<uint32_t,9> values{};
        for (unsigned j=0;j<values.size();++j) {
            const size_t end=csv.find_first_of(",\n");
            if (end==csv.npos || csv[end]!=(j==8?'\n':',') ||
                !number(csv.substr(0,end),values[j])) return false;
            csv.remove_prefix(end+1);
        }
        auto [id,scheduled,attempt,submit,encoded,ready,drop,size,key]=values;
        if (id!=i+1 || scheduled!=due(i) || drop!=missing || size>payloadLimit || key>1) return false;
        if (attempt!=missing && (attempt<scheduled || attempt>=due(i+1))) return false;
        if (submit==missing) {
            if (encoded!=missing || ready!=missing || size || key) return false;
            continue;
        }
        if (attempt>submit || submit<previous || submit>encoded || encoded>ready ||
            ready>28000000 || !size || (plan.accepted.empty() && !key)) return false;
        previous=submit;
        plan.accepted.push_back({id,size,key});
        plan.scored+=plan.accepted.back().steady();
    }
    if (!csv.empty() || !plan.scored) return false;
    out=std::move(plan);
    return true;
}

// A second synthetic source scrolls regular columns of small, high-contrast
// numeric glyphs over tinted rows and a moving panel. No fonts, APIs drawing
// to the display or external data. Geometry is expressed in NV12 coordinates.
inline void textPattern(unsigned phase,std::vector<uint8_t>& out) {
    constexpr uint8_t digits[10][7]={
        {14,17,19,21,25,17,14},{4,12,4,4,4,4,14},
        {14,17,1,2,4,8,31},{30,1,1,14,1,1,30},
        {2,6,10,18,31,2,2},{31,16,16,30,1,1,30},
        {14,16,16,30,17,17,14},{31,1,2,4,8,8,8},
        {14,17,17,14,17,17,14},{14,17,17,15,1,1,14}
    };
    out.resize(pixelCount*3/2);
    const unsigned left=560+14*phase;
    for (unsigned y=0;y<height;++y) {
        uint8_t *row=out.data()+size_t(y)*width;
        unsigned r=(y+phase*6)%height;
        unsigned band=r/24, line=r%24;
        bool dark=(band/9)%2;
        for (unsigned x=0;x<width;++x) {
            const unsigned col=x/16;
            uint8_t value=dark?uint8_t(32+(band%2)*13):uint8_t(218+(band%2)*8);
            if (line>=4 && line<18 && x%16<10 && col%8<6) {
                const unsigned digit=(band*37+col*19+(col/8)*band)%10;
                if (digits[digit][(line-4)/2] & (16>>(x%16/2))) value=dark?222:28;
            }
            if (y>=540 && y<848 && x>=left && x<left+560)
                value=(x-left<4 || x-left>=556 || y<545 || y>=843) ? 224 :
                    ((y-540)%26<4 && x-left<(y%41)*11+32 ? 178:48);
            row[x]=y<48 ? 72 : value;
        }
        if (!(y%2)) {
            auto *uv=out.data()+pixelCount+size_t(y/2)*width;
            for (unsigned x=0;x<width;x+=2) {
                uv[x]=uint8_t(114+((band+x/128)%6)*5);
                uv[x+1]=uint8_t(132+((band*3+x/160)%7)*4);
            }
        }
    }
}

struct Error {
    uint64_t y=0, uv=0, edges=0, edgeAbs=0;
    Error& operator+=(const Error& v) {
        y+=v.y;uv+=v.uv;edges+=v.edges;edgeAbs+=v.edgeAbs;
        return *this;
    }
};
// Each source pixel belongs to the edge region at most once. A transition
// against either its left or upper neighbour qualifies. A missing neighbour
// is the pixel itself. The reconstructed image never influences the mask.
inline bool score(const uint8_t *reference,size_t refStride,const uint8_t *decoded,
                  size_t decStride,size_t w,size_t h,bool luma,Error& error) {
    if (!reference || !decoded || !w || !h || w>width || h>height ||
        refStride<w || decStride<w || refStride>65536 || decStride>65536) return false;
    static_assert(width*255u*255u<=std::numeric_limits<uint32_t>::max());
    for (size_t i=0;i<h;++i) {
        const auto *a=reference+i*refStride, *b=decoded+i*decStride;
        uint32_t row=0, edge=0, count=0;
        if (luma) {
            const auto *upper=i?a-refStride:a;
            for (size_t x=0;x<w;++x) {
                const int d=a[x]-b[x];
                const unsigned up=std::abs(a[x]-upper[x]);
                const unsigned left=x?std::abs(a[x]-a[x-1]):0;
                const unsigned mask=std::max(up,left)>=edgeThreshold;
                row+=unsigned(d*d);
                count+=mask;
                edge+=mask*unsigned(std::abs(d));
            }
            error.y+=row;
            error.edgeAbs+=edge;
            error.edges+=count;
        } else {
            for (size_t x=0;x<w;++x) {
                const int d=a[x]-b[x];
                row+=unsigned(d*d);
            }
            error.uv+=row;
        }
    }
    return true;
}

inline double psnr(uint64_t count,uint64_t squared) {
    return squared?10*std::log10(255.*255.*double(count)/double(squared)):
                   std::numeric_limits<double>::infinity();
}
}
