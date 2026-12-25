#include "Stats.hpp"
#include "../Encoder.hpp"
#include "../VisibleAge.hpp"
#include <algorithm>
#include <array>
#include <cmath>
#include <cstring>
#include <deque>
#include <limits>
#include <map>
#include <mutex>
#include <numeric>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <vector>

namespace ur::flash {
namespace {
constexpr size_t fieldLimit=64, sampleLimit=4096, clockLimit=32;
constexpr uint64_t maxCount=(uint64_t{1}<<53)-1, clockWindow=6000000;
constexpr uint32_t unavailable=UINT32_MAX;
using Values=std::vector<double>;
struct Calibration { uint64_t at,rtt; int64_t offset; };
struct Presentation { uint64_t when,wait; uint32_t age,uncertainty; };
struct Marker { uint64_t sent,shown=0; double contrast=-1; };
struct Field { Values samples; std::optional<uint64_t> count; };
struct Snapshot {
    uint64_t start=0,bad=0,late=0,duplicate=0,dropped=0,ignored=0;
    std::map<std::string,Field,std::less<>> fields;
    std::vector<Presentation> frames;
    std::map<uint32_t,Marker> marks;
    Values rtt;
};

void increment(uint64_t& current,uint64_t n=1) {
    current+=std::min(maxCount-current,n);
}
bool validKey(const char *s) {
    if (!s) return false;
    const size_t n=strnlen(s,41);
    if (!n || n>40) return false;
    const auto letter=[](char c){return (c>='a' && c<='z') || (c>='A' && c<='Z');};
    if (!letter(s[0])) return false;
    for (size_t i=1;i<n;++i) if (!letter(s[i]) && !(s[i]>='0' && s[i]<='9') && s[i]!='_') return false;
    const std::string_view key(s,n);
    return key!="constructor" && key!="prototype";
}
void distribution(NSMutableDictionary *out,NSString *name,Values& v) {
    if (v.empty()) return;
    std::sort(v.begin(),v.end());
    auto q=[&](size_t percent) {return v[(v.size()*percent-1)/100];};
    out[name]=@{@"n":@(v.size()),@"sum":@(std::accumulate(v.begin(),v.end(),0.0)),
                @"p50":@(q(50)),@"p95":@(q(95)),@"p99":@(q(99)),@"max":@(v.back())};
}

// A frame of age A displayed for H contributes ages [A,A+H), not H
// copies of A. Integrate a linear ramp on each closed, calibrated hold.
// The final frame's eventual hold duration is unknown at report time.
struct VisibleDistribution {
    struct Edge { uint32_t age; int change; };
    std::vector<Edge> edges;
    uint64_t duration=0;
    double integral=0;
    void add(uint32_t age,uint32_t hold) {
        edges.push_back({age,1});
        edges.push_back({age+hold,-1});
        duration+=hold;
        integral+=(age+hold/2.0)*hold/1e6;
    }
    void emit(NSMutableDictionary *out) {
        if (!duration) return;
        std::sort(edges.begin(),edges.end(),[](Edge a,Edge b){return a.age<b.age;});
        constexpr std::array<unsigned,3> percent{50,95,99};
        std::array<double,3> quantile{};
        size_t index=0;
        uint64_t active=0,elapsed=0,previous=0;
        for (const auto& e:edges) {
            const auto next=elapsed+(e.age-previous)*active;
            while (active && index<percent.size() && 100*next>=duration*percent[index]) {
                const auto target=duration*percent[index];
                quantile[index++]=(previous+(target-100*elapsed)/(100.0*active))/1000.;
            }
            elapsed=next;
            previous=e.age;
            if (e.change>0) ++active; else --active;
        }
        // n counts complete holds. sum is the integral in ms²; divide
        // by visibleDurationMs to get the time-weighted mean in ms.
        out[@"visibleAgeMs"]=@{@"n":@(edges.size()/2),@"sum":@(integral),
            @"p50":@(quantile[0]),@"p95":@(quantile[1]),@"p99":@(quantile[2]),
            @"max":@(edges.back().age/1000.)};
    }
};
}

struct Stats::Impl {
    const Clock clock;
    std::mutex mutex;
    Snapshot data;
    std::set<uint64_t> seen;
    std::deque<Calibration> clocks;
    explicit Impl(Clock now):clock(now?now:ur::nowUS) { data.start=clock(); }
    Field *field(const char *key) {
        if (!validKey(key)) return nullptr;
        auto it=data.fields.find(key);
        if (it!=data.fields.end()) return &it->second;
        if (data.fields.size()>=fieldLimit) return nullptr;
        return &data.fields[key];
    }
    const Calibration *best(uint64_t when) const {
        const Calibration *value=nullptr;
        for (const auto& x:clocks) {
            if (x.at>when || when-x.at>clockWindow || x.rtt>40000) continue;
            if (!value || x.rtt<=value->rtt) value=&x;
        }
        return value;
    }
};

Stats::Stats(Clock clock):impl(std::make_unique<Impl>(clock)) {}
Stats::~Stats()=default;

void Stats::reset() {
    Snapshot old;
    std::set<uint64_t> seen;
    std::lock_guard lock(impl->mutex);
    const uint64_t now=impl->clock();
    std::swap(impl->data,old);
    std::swap(impl->seen,seen);
    impl->data.start=now;
    std::erase_if(impl->clocks,[now](const Calibration& c){
        return c.at>now || now-c.at>clockWindow;
    });
}
void Stats::sample(const char *key,double value) {
    const auto now=impl->clock();
    std::lock_guard lock(impl->mutex);
    if (now<impl->data.start) return;
    auto *f=impl->field(key);
    if (!f || !std::isfinite(value) || value<0 || value>1e12 || f->samples.size()>=sampleLimit) {
        increment(impl->data.dropped); return;
    }
    f->samples.push_back(value);
}
void Stats::count(const char *key,uint64_t n) {
    const auto now=impl->clock();
    std::lock_guard lock(impl->mutex);
    if (now<impl->data.start) return;
    auto *f=impl->field(key);
    if (!f) {increment(impl->data.dropped);return;}
    if (!f->count) f->count=0;
    increment(*f->count,n);
}
void Stats::mark(uint32_t id) {
    const auto now=impl->clock();
    std::lock_guard lock(impl->mutex);
    auto& s=impl->data;
    if (now<s.start) return;
    if (!id || s.marks.size()>=sampleLimit || !s.marks.try_emplace(id,Marker{now}).second)
        increment(s.ignored);
}
void Stats::sync(uint64_t a,uint64_t b,uint64_t c,uint64_t d) {
    if (!a || !b || d<a || d-a>8000000 || c<b || c-b>d-a ||
        d>INT64_MAX/2 || c>INT64_MAX/2) return;
    const auto rtt=(d-a)-(c-b);
    std::lock_guard lock(impl->mutex);
    auto& s=impl->data;
    if (a<s.start || d>impl->clock()) return;
    if (s.rtt.size()<sampleLimit) s.rtt.push_back(rtt/1000.);
    else increment(s.dropped);
    if (d-a>1000000 || rtt>40000 || (!impl->clocks.empty() && d<=impl->clocks.back().at)) return;
    const auto delta=((int64_t(a)-int64_t(b))+(int64_t(d)-int64_t(c)))/2;
    impl->clocks.push_back({d,rtt,delta});
    if (impl->clocks.size()>clockLimit) impl->clocks.pop_front();
}
void Stats::presented(uint64_t seq,uint64_t captureUS,uint64_t decodedUS,
                      uint64_t shownUS,uint32_t marker,double sharpness) {
    std::lock_guard lock(impl->mutex);
    auto& s=impl->data;
    const auto now=impl->clock();
    if (!seq || !shownUS || !decodedUS || decodedUS>shownUS ||
        (shownUS>now && shownUS-now>1000)) {increment(s.bad);return;}
    if (decodedUS<s.start || (now>shownUS && now-shownUS>presentationWindowUS)) {
        increment(s.late);return;
    }
    const auto pos=std::lower_bound(s.frames.begin(),s.frames.end(),shownUS,
        [](const Presentation& p,uint64_t t){return p.when<t;});
    if ((pos!=s.frames.end() && pos->when==shownUS) || impl->seen.contains(seq)) {
        increment(s.duplicate);return;
    }
    if (s.frames.size()>=sampleLimit) {increment(s.dropped);return;}
    Presentation p{shownUS,shownUS-decodedUS,unavailable,0};
    const auto *clock=impl->best(shownUS);
    if (clock && captureUS && captureUS<=INT64_MAX/2) {
        const auto adjusted=int64_t(captureUS)+clock->offset;
        if (adjusted>0 && uint64_t(adjusted)<s.start) {increment(s.late);return;}
        if (adjusted>0 && uint64_t(adjusted)<=shownUS && shownUS-adjusted<=10000000) {
            p.age=uint32_t(shownUS-adjusted);
            p.uncertainty=uint32_t(clock->rtt);
        }
    }
    impl->seen.insert(seq);
    s.frames.insert(pos,p);
    if (!marker) return;
    auto it=s.marks.find(marker);
    if (it==s.marks.end() || it->second.sent>decodedUS) {increment(s.ignored);return;}
    auto& mark=it->second;
    if (!mark.shown || shownUS<mark.shown) {
        mark.shown=shownUS;
        mark.contrast=(std::isfinite(sharpness) && sharpness>=0 && sharpness<=100)?sharpness:-1;
    }
}

NSDictionary *Stats::report() {
    Snapshot s;
    uint64_t now=0;
    {
        std::lock_guard lock(impl->mutex);
        now=impl->clock();
        s=impl->data;
    }
    NSMutableDictionary *counts=[NSMutableDictionary dictionary];
    NSMutableDictionary *samples=[NSMutableDictionary dictionary];
    for (auto& [key,f]:s.fields) {
        NSString *name=[NSString stringWithUTF8String:key.c_str()];
        if (f.count) counts[name]=@(*f.count);
        distribution(samples,name,f.samples);
    }
    VisibleDistribution visible;
    Values intervals,age,delay,uncertainty,echo,contrast;
    const Presentation *prior=nullptr;
    for (const auto& frame:s.frames) {
        if (prior) {
            const auto gap=frame.when-prior->when;
            intervals.push_back(gap/1000.);
            if (gap<=presentationGapUS && prior->age!=unavailable)
                visible.add(prior->age,uint32_t(gap));
        }
        if (frame.age!=unavailable) {
            age.push_back(frame.age/1000.);
            uncertainty.push_back(frame.uncertainty/2000.);
        }
        delay.push_back(frame.wait/1000.);
        prior=&frame;
    }
    for (const auto& entry:s.marks) {
        const auto& m=entry.second;
        if (!m.shown) continue;
        echo.push_back((m.shown-m.sent)/1000.);
        if (m.contrast>=0) contrast.push_back(m.contrast);
    }
    distribution(samples,@"frameIntervalMs",intervals);
    distribution(samples,@"frameAgeMs",age);
    distribution(samples,@"decodeToPresentMs",delay);
    distribution(samples,@"clockUncertaintyMs",uncertainty);
    distribution(samples,@"rttMs",s.rtt);
    distribution(samples,@"echoMs",echo);
    distribution(samples,@"sharpness",contrast);
    visible.emit(samples);
    counts[@"presented"]=@(s.frames.size());
    counts[@"intervals"]=@(intervals.size());
    counts[@"partialIntervals"]=@(intervals.size()-visible.edges.size()/2);
    counts[@"ageValid"]=@(age.size());
    counts[@"ageMissing"]=@(s.frames.size()-age.size());
    counts[@"marks"]=@(s.marks.size());
    counts[@"echoed"]=@(echo.size());
    counts[@"echoMissed"]=@(s.marks.size()-echo.size());
    counts[@"invalidPresent"]=@(s.bad);
    counts[@"duplicatePresent"]=@(s.duplicate);
    counts[@"latePresent"]=@(s.late);
    counts[@"ignoredMarker"]=@(s.ignored);
    counts[@"droppedSamples"]=@(s.dropped);
    NSMutableDictionary *out=[@{@"ms":@((now>=s.start?now-s.start:0)/1000.),
        @"visibleDurationMs":@(visible.duration/1000.),@"counts":[counts copy],
        @"samples":[samples copy]} mutableCopy];
    if (!s.marks.empty()) out[@"echoCoverage"]=@(double(echo.size())/s.marks.size());
    if (!s.frames.empty()) out[@"clockCoverage"]=@(double(age.size())/s.frames.size());
    return [out copy];
}
} // namespace ur::flash
