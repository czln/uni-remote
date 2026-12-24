// No CoreGraphics headers or framework calls are used by this executable.
#include "Inventory.hpp"
#include <cassert>
#include <limits>
#include <string>
#include <vector>

using namespace display_modes;
namespace {
constexpr Mode normal{2560,1600,2560,1600,120,true};
constexpr Mode retina{2560,1600,1280,800,119.88,true};
constexpr Mode large{3840,2160,1920,1080,60,true};
constexpr Mode near{3520,1980,1760,990,120,true};
struct Fake {
    std::vector<ID> active{120534,943811,592840},online{592840,120534,943811};
    Mode first=normal,second=retina;
    bool fail=false,invalid=false,noCurrent=false,noList=false,absent=false;
    bool change=false,swap=false;
    int reads=0,round=0;
    bool list(bool running,List& ids,uint32_t& n) {
        if (fail) return false;
        if (running) ++round;
        auto source=running?active:online;
        if (change && running && round==2) std::reverse(source.begin(),source.end());
        n=source.size();assert(n<=ids.size());
        std::copy(source.begin(),source.end(),ids.begin());
        return true;
    }
    bool eligible(ID id) { return !invalid || id!=943811; }
    Mode current(ID id) {
        ++reads;
        if (id==943811) return noCurrent ? Mode{} : large;
        if (swap && round==2) return id==120534?second:first;
        return id==120534?first:second;
    }
    template<class Visit> bool enumerate(ID id,Visit visit) {
        if (id==943811) {
            if (noList) return false;
            if (!absent) visit(large);
        } else { visit(first);visit(second); }
        visit(near);
        return true;
    }
};
std::string read(Fake& f) {
    char text[192];
    const auto r=inspect(f);
    assert(json(r,text,sizeof(text)));
    char tiny[3];assert(!json(r,tiny,sizeof(tiny)));
    return text;
}
void unknown(Fake& f,const char *reason) {
    const std::string expected=std::string("{\"status\":\"")+reason+
        "\",\"current\":null,\"current2x\":null,\"available\":null,\"available2x\":null}\n";
    assert(read(f)==expected);
}
void masks() {
    Mask all;
    unsigned index=0;
    for (const auto& [w,h]:sizes) {
        for (const double rate:{59.94,120.0}) {
            Mode m{w,h,w/2,h/2,rate,true};
            Mask mask;mask.add(m);
            assert(mask.known && mask.bits==(1u<<index) && mask.bits==mask.twice);
            ++index;all.add(m);all.add(m);
        }
    }
    assert(all.bits==1023 && all.twice==all.bits);
    for (const double hz:{59.,61.,119.,121.,90.,30.}) {
        auto m=large;m.hz=hz;
        Mask x;x.add(m);assert(x.known && !x.bits);
    }
    for (const double hz:{0.,-1.,std::numeric_limits<double>::infinity(),
                          std::numeric_limits<double>::quiet_NaN()}) {
        auto m=large;m.hz=hz;
        Mask x;x.add(m);assert(!x.known);
    }
    for (auto m:{Mode{3520,1980,3520,1980,120,true},Mode{3520,1980,1760,1980,120,true},
                 Mode{3520,1980,1760,990,120,false},Mode{2560,1440,1280,720,60,true},
                 Mode{2560,1600,1280,1600,120,true}}) {
        Mask x;x.add(m);assert(x.known && !x.bits && !x.twice);
    }
    Mask low;low.add(normal);assert(low.known && low.bits==8 && !low.twice);
    Mask bad;bad.add({});assert(!bad.known);
}
void topology() {
    Fake f;
    assert(read(f)=="{\"status\":\"ok\",\"current\":72,\"current2x\":72,\"available\":584,\"available2x\":584}\n");
    f=Fake{};f.fail=true;unknown(f,"missing");
    f=Fake{};f.active.clear();f.online.clear();unknown(f,"empty");
    f=Fake{};f.online.push_back(1111);unknown(f,"unsupported-topology");
    f=Fake{};f.active[0]=0;unknown(f,"unsupported-topology");
    f=Fake{};f.online=f.active={1,2,2};unknown(f,"unsupported-topology");
    f=Fake{};f.active[1]=42;unknown(f,"unsupported-topology");
    f=Fake{};f.invalid=true;unknown(f,"unsupported-topology");assert(!f.reads);
    f=Fake{};f.active.resize(64);unknown(f,"missing");
    f=Fake{};f.change=true;unknown(f,"changed");
    f=Fake{};f.swap=true;unknown(f,"changed");
}
void partial() {
    Fake f;
    f.noCurrent=true;
    assert(read(f)=="{\"status\":\"missing-current\",\"current\":null,\"current2x\":null,\"available\":584,\"available2x\":584}\n");
    f.noList=true;
    assert(read(f).find("\"status\":\"missing\"")!=std::string::npos);
    assert(read(f).find("\"issues\":3,")!=std::string::npos);
    f=Fake{};f.noList=true;
    const std::string unavailable="{\"status\":\"missing-available\",\"current\":72,\"current2x\":72,\"available\":null,\"available2x\":null,";
    assert(read(f)==unavailable+"\"issues\":11,\"observed\":520,\"observed2x\":520}\n");
    f=Fake{};f.absent=true;
    assert(read(f)==unavailable+"\"issues\":8,\"observed\":520,\"observed2x\":520}\n");
    f=Fake{};f.first.hz=0;
    assert(read(f).find("\"issues\":4,")!=std::string::npos);
    f=Fake{};f.first.desktop=false;
    assert(read(f)=="{\"status\":\"missing-current\",\"current\":null,\"current2x\":null,\"available\":584,\"available2x\":584}\n");
}
}
int main() {
    masks();topology();partial();
    std::puts("PASS simulated display inventory, duplicate scales, unstable topology and missing data");
}
