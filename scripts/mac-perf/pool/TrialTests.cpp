#include "Trial.hpp"
#include <array>
#include <cassert>
#include <cstdio>

using namespace trial;
int main() {
    assert(options("baseline","2").valid());
    for (auto name:{"iosurface","vt"}) for (auto n:{"2","3"}) assert(options(name,n).valid());
    for (auto n:{"3","02","2 ","+2","0","-1","4","" ,"2.0"}) assert(!options("baseline",n).valid());
    for (auto n:{"02","2 ","+2","0","-1","4","" ,"2.0"}) assert(!options("vt",n).valid());
    for (auto s:{"VT","iOSurface","base","xx","vt "}) assert(!options(s,"2").valid());
    std::vector<uint8_t> source, first;
    pattern(0,source);
    first=source;
    assert(source.size()==width*height*3/2);
    const auto stride=width+64;
    std::vector<uint8_t> mapped(stride*height,0xaa);
    for (unsigned p=0;p<2;p++) {
        const auto *src=source.data()+p*width*height;
        assert(!plane(nullptr,stride,src,p,false));
        assert(!plane(mapped.data(),stride-65,src,p,false));
        assert(!plane(mapped.data(),stride,nullptr,p,false));
        assert(!plane(mapped.data(),stride,src,3,false));
        assert(plane(mapped.data(),stride,src,p,false));
        assert(plane(mapped.data(),stride,src,p,true));
        for (unsigned r=0;r<height>>p;r++) assert(mapped[r*stride+width]==0xaa);
        mapped[(height>>p)*stride-65]^=1;
        assert(!plane(mapped.data(),stride,src,p,true));
    }
    std::array<uint8_t,images> colors{};
    for (unsigned i=0;i<images;i++) {
        pattern(i,source);
        colors[i]=source[width*height];
        assert(colors[i]==109+i);
        assert((source==first)==(i==0));
    }
    constexpr uint64_t base=40000000;
    std::vector<Row> rows(ticks);
    for (unsigned i=0;i<ticks;i++) {
        const auto t=base+due(i);
        assert(due(i+1)-due(i)==8333 || due(i+1)-due(i)==8334);
        rows[i]=Row{t,t+10,t+9050,t+9100,0,1024,true,i==0};
    }
    Totals counts{};
    assert(check(rows,base,counts));
    assert(counts.steadyReady==measured && counts.ready==ticks && counts.accepted==ticks);
    // Completion in the window includes an input before the warmup boundary.
    rows[warmup-1]={};
    rows[warmup+2]=Row{.attempt=base+due(warmup+2)};
    auto& dropped=rows[warmup+3];
    dropped.drop=dropped.ready;
    dropped.encoded=dropped.ready=dropped.bytes=0;
    assert(check(rows,base,counts));
    assert(counts.steadyReady==measured-3 && counts.accepted==ticks-2);
    assert(counts.ready==ticks-3 && counts.late==1 && counts.rejected==1 && counts.dropped==1);
    for (unsigned k=0;k<8;k++) {
        auto copy=rows;
        auto& broken=copy[1];
        switch (k) {
            case 0: broken.accepted=false;break;
            case 1: broken.submit=broken.attempt-1;break;
            case 2: broken.ready=broken.encoded-1;break;
            case 3: broken.encoded=broken.submit-1;break;
            case 4: broken.drop=broken.ready;break;
            case 5: broken.bytes=0;break;
            case 6: broken.attempt=base+due(2);break;
            default: copy.pop_back();
        }
        assert(!check(copy,base,counts));
    }
    const std::vector<Row> empty(ticks);
    assert(!check(empty,base,counts));
    puts("PASS: CLI, NV12 stride and visible bytes, time windows, late and rejected frames, VT drops");
}
