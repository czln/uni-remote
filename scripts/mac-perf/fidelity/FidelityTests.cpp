#include "Fidelity.hpp"
#include <cassert>
#include <string>
#ifdef NDEBUG
#error "Enable the CPU checks"
#endif

namespace {
using namespace fidelity;

std::string trace() {
    std::string result=std::string(header)+"\n";
    for (unsigned i=0;i<ticks;++i) {
        auto t=due(i);
        result+=std::to_string(i+1)+","+std::to_string(t)+",";
        if (i==3) result+=",,,,,0,0\n"; // late tick
        else if (i==warmup+1) result+=std::to_string(t+15)+",,,,,0,0\n"; // rejected
        else result+=std::to_string(t+5)+","+std::to_string(t+20)+","+
            std::to_string(t+4500)+","+std::to_string(t+4507)+",,100,"+(!i?"1\n":"0\n");
    }
    return result;
}

void inputs() {
    static_assert(mode("motion")==ReplayPattern::motion && mode("text")==ReplayPattern::text);
    static_assert(mode("Motion")==ReplayPattern::invalid && mode("a")==ReplayPattern::invalid);
    auto csv=trace();
    Plan plan;
    assert(parse(csv,plan));
    assert(plan.accepted.size()==ticks-2 && plan.scored==measured-1);
    assert(plan.accepted[3].id==5 && plan.accepted[3].phase()==4);
    assert(plan.accepted[11].id==13 && plan.accepted[11].phase()==0);
    assert(!plan.accepted[warmup-2].steady() && plan.accepted[warmup-1].steady());
    assert(plan.accepted[warmup].id==warmup+3 && plan.accepted[warmup].phase()==2);
    assert(plan.accepted[warmup+measured-3].steady() && !plan.accepted[warmup+measured-2].steady());
    auto bad=[&](const std::string& from,const std::string& to) {
        auto copy=csv;
        auto pos=copy.find(from);
        assert(pos!=std::string::npos);
        copy.replace(pos,from.size(),to);
        assert(!parse(copy,plan));
    };
    bad("dueUs","due");
    bad("1,0,5","01,0,5");
    bad("1,0,5","1,1,5");
    bad("1,0,5","1,0,8333");
    bad("1,0,5","1,0,");
    bad("5,20,4500","5,4,4500");
    bad("20,4500,4507","20,4500,4501,4507");
    bad("20,4500,4507","20,4500,4400");
    bad("20,4500,4507,,100,1","20,,,4507,0,0"); // asynchronous hardware drop
    bad("4507,,100,1","4507,,100,0");
    bad("4507,,100,1","4507,,0,1");
    bad("4507,,100,1","4507,,99999999,1");
    bad("4507,,100,1","4507,,1e2,1");
    bad("4507,,100,1",std::string("4507,,1\0,1",10));
    bad(",,,,,0,0",",,,,,1,0");
    assert(!parse("",plan) && !parse(csv+"\n",plan) && !parse(csv.substr(0,csv.size()-1),plan));
    assert(!parse(std::string(fileLimit+1,'0'),plan));
}

void errors() {
    const uint8_t ref[]={0,63,127,255,255,0,64,64,255,255};
    const uint8_t out[]={1,62,124,0,10,64,65,0};
    Error actual;
    // (2,0) is exactly threshold. (1,1) is above threshold against the
    // left neighbour only. Vertical and horizontal transitions never add
    // a second count for the same pixel, padding is ignored.
    assert(score(ref,5,out,4,3,2,true,actual));
    assert(actual.edges==2 && actual.edgeAbs==3 && actual.y==112 && actual.uv==0);
    assert(score(ref,5,out,4,3,2,false,actual));
    assert(actual.uv==112 && actual.y==112 && actual.edgeAbs==3 && actual.edges==2);
    Error copy=actual;
    copy+=actual;
    assert(copy.edges==4 && copy.uv==224 && copy.edgeAbs==6 && copy.y==224);
    Error exact;
    assert(score(ref,5,ref,5,3,2,true,exact));
    assert(exact.edges==actual.edges && !exact.edgeAbs && !exact.y);
    assert(std::isinf(psnr(1,0)) && std::abs(psnr(1,65025))<1e-9);
    assert(std::abs(psnr(1,1)-48.1308036086791)<1e-9);
    assert(!score(nullptr,5,out,4,3,2,true,actual));
    assert(!score(ref,5,out,2,3,2,false,actual));
    assert(!score(ref,5,out,4,0,2,true,actual));
    assert(!score(ref,5,out,4,3,9999,true,actual));
    const uint8_t steps[]={0,0,0,255};
    const uint8_t black[]={0,0,0,0};
    Error high;
    assert(score(steps,2,black,2,2,2,true,high));
    assert(high.edges==1 && high.edgeAbs==255 && high.y==65025);
}

void patternCheck() {
    std::vector<uint8_t> a,b;
    textPattern(0,a);
    textPattern(1,b);
    assert(a.size()==pixelCount*3/2 && b.size()==a.size() && a!=b);
    assert(a[0]==72 && b[0]==72);
    assert(std::all_of(a.begin(),a.end(),[](uint8_t x){return x>=16 && x<=235;}));
    Error motion;
    assert(score(a.data(),width,b.data(),width,width,height,true,motion));
    assert(motion.y && motion.edges && motion.edgeAbs && motion.edges<=pixelCount);
}
}

int main() {
    inputs();
    errors();
    patternCheck();
}
