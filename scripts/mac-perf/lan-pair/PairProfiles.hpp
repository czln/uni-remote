#pragma once
#include "Channel.hpp"
#include <string_view>

namespace pairbench {
struct Options {
    bool moon=false;
    ur::StreamFormat format{};
    unsigned seconds=0;
    static constexpr int width=1280;
    int height() const { return format.height==1600 ? 800 : 720; }
};

inline bool parse(Options& result,std::string_view arm,std::string_view name,std::string_view duration) {
    if ((arm!="uni" && arm!="moonlight") || duration.size()!=2 ||
        duration[0]<'1' || duration[0]>'4' || duration[1]<'0' || duration[1]>'9') return false;
    const unsigned seconds=10*(duration[0]-'0')+(duration[1]-'0');
    if (seconds<12 || seconds>40) return false;
    static constexpr struct { std::string_view name; int w,h,hz; } profiles[]={
        {"1600p60",2560,1600,60},{"1600p120",2560,1600,120},
        {"1440p60",2560,1440,60},{"1440p120",2560,1440,120},
        {"1980p120",3520,1980,120},{"4k60",3840,2160,60},{"4k120",3840,2160,120}
    };
    for (auto [profile,w,h,hz]:profiles) if (name==profile) {
        // Same HEVC setting as src/main/native-video.cjs.
        const int kbps=w*h>4400000 ? (hz>60 ? 100000 : 60000) : (hz>60 ? 60000 : 40000);
        result={arm=="moonlight",{w,h,hz,kbps,true},seconds};
        return true;
    }
    return false;
}
}
