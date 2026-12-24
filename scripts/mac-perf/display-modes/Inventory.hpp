#pragma once
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <cstdio>

namespace display_modes {
// Bit 0 is loginMode 1 (1080p60). Each size has a 60/120 pair, in the
// append-only order of src/main/host-display.cjs and first-login/Wire.h.
constexpr unsigned sizes[][2]={{1920,1080},{2560,1600},{3024,1964},{3840,2160},{3520,1980}};
struct Mode {
    size_t pixelsX=0,pixelsY=0,pointsX=0,pointsY=0;
    double hz=0;
    bool desktop=false;
};
struct Mask {
    unsigned bits=0,twice=0;
    bool known=true;
    bool operator==(const Mask&) const=default;
    void add(const Mode& m) {
        if (!m.pixelsX || !m.pixelsY || !m.pointsX || !m.pointsY) { known=false; return; }
        if (!m.desktop) return;
        for (unsigned i=0; i<std::size(sizes); ++i) {
            if (m.pixelsX!=sizes[i][0] || m.pixelsY!=sizes[i][1]) continue;
            const bool high=m.pointsX==m.pixelsX/2 && m.pointsY==m.pixelsY/2;
            if (!high && (m.pixelsX==3520 || m.pointsX!=m.pixelsX || m.pointsY!=m.pixelsY)) return;
            if (!std::isfinite(m.hz) || m.hz<=0) { known=false; return; }
            const bool fast=std::abs(m.hz-120)<1;
            if (!fast && std::abs(m.hz-60)>=1) return;
            const unsigned bit=1u<<(2*i+fast);
            bits|=bit;
            if (high) twice|=bit;
            return;
        }
    }
    void merge(const Mask& other) {
        known=known && other.known;
        bits|=other.bits;
        twice|=other.twice;
    }
};

// IDs are process-local only. Compare per-display masks in case two
// displays swap modes while the aggregate bits happen to stay the same.
using ID=uint32_t;
using List=std::array<ID,64>;
// Diagnosis only. An incomplete listing never qualifies a display mode.
enum Issue : unsigned { enumerationFailed=1, noDesktop=2, incomplete=4, omittedCurrent=8 };
struct Entry {
    ID id=0;
    Mask current,available;
    unsigned issues=0;
    bool operator==(const Entry&) const=default;
};
enum class State { ok, empty, unsafe, missing, changed };
struct Snapshot {
    State state=State::missing;
    ID main=0;
    std::array<Entry,std::tuple_size_v<List>> entries{};
    bool operator==(const Snapshot&) const=default;
};

template<class API> Snapshot sample(API& api) {
    List active{},online{};
    uint32_t n=0,count=0;
    if (!api.list(true,active,n) || !api.list(false,online,count) ||
        n>=active.size() || count>=online.size()) return {};
    if (!n && !count) return {State::empty};
    if (n!=count) return {State::unsafe};
    Snapshot out{State::ok,active[0]};
    std::sort(active.begin(),active.begin()+n);
    std::sort(online.begin(),online.begin()+count);
    if (!active[0] || active!=online || std::adjacent_find(active.begin(),active.begin()+n)!=active.begin()+n)
        return {State::unsafe};
    // Refuse the entire topology before reading a single mode if it
    // includes anything other than active, unrotated project displays.
    for (uint32_t i=0;i<n;++i) if (!api.eligible(active[i])) return {State::unsafe};
    for (uint32_t i=0;i<n;++i) {
        auto& e=out.entries[i];
        e.id=active[i];
        Mode current=api.current(e.id);
        if (!current.desktop) e.current.known=false;
        else e.current.add(current);
        bool foundDesktop=false;
        if (!api.enumerate(e.id,[&](Mode mode) {
                foundDesktop|=mode.desktop;
                e.available.add(mode);
            })) e.issues|=enumerationFailed;
        if (!foundDesktop) e.issues|=noDesktop;
        if (!e.available.known) e.issues|=incomplete;
        // Some drivers omit the current mode from the public list. Treat
        // this as an incomplete list, never as proof that a mode is absent.
        if (e.current.known && ((e.current.bits & ~e.available.bits) ||
                               (e.current.twice & ~e.available.twice))) e.issues|=omittedCurrent;
        if (e.issues) e.available.known=false;
    }
    return out;
}

template<class API> Snapshot inspect(API& api) {
    const auto first=sample(api);
    if (first.state!=State::ok) return first;
    return first==sample(api) ? first : Snapshot{State::changed};
}

inline bool json(const Snapshot& snapshot,char *out,size_t capacity) {
    Mask current,available;
    unsigned issues=0;
    const char *state="missing";
    if (snapshot.state==State::ok) {
        for (const auto& e:snapshot.entries) {
            current.merge(e.current);
            available.merge(e.available);
            issues|=e.issues;
        }
        state=current.known ? (available.known?"ok":"missing-available") :
                            (available.known?"missing-current":"missing");
    } else {
        current.known=available.known=false;
        if (snapshot.state==State::empty) state="empty";
        if (snapshot.state==State::unsafe) state="unsupported-topology";
        if (snapshot.state==State::changed) state="changed";
    }
    auto value=[](bool known,unsigned bits) {
        std::array<char,12> s{};
        if (known) std::snprintf(s.data(),s.size(),"%u",bits);
        else std::snprintf(s.data(),s.size(),"null");
        return s;
    };
    // When evidence is partial, report which groups could not be
    // verified. No display IDs, counts or coordinates leave this process.
    std::array<char,64> details{};
    if (issues) std::snprintf(details.data(),details.size(),
        ",\"issues\":%u,\"observed\":%u,\"observed2x\":%u",issues,available.bits,available.twice);
    const int n=std::snprintf(out,capacity,
        "{\"status\":\"%s\",\"current\":%s,\"current2x\":%s,\"available\":%s,\"available2x\":%s%s}\n",
        state,value(current.known,current.bits).data(),value(current.known,current.twice).data(),
        value(available.known,available.bits).data(),value(available.known,available.twice).data(),details.data());
    return n>0 && size_t(n)<capacity;
}
}
