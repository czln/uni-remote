// Compiled only by build.sh --test. This target never links the renderers,
// decoder, SDL or network code. All bytes stay inside a local socketpair.
#pragma once
#include "PairProfiles.hpp"
#include <cassert>
#include <cerrno>
#include <fcntl.h>

namespace {
void formats() {
    pairbench::Options opt;
    for (auto [name,w,h,hz,kbps]:std::initializer_list<
          std::tuple<const char*,int,int,int,int>>{
        {"1600p60",2560,1600,60,40000},{"1600p120",2560,1600,120,60000},
        {"1440p60",2560,1440,60,40000},{"1440p120",2560,1440,120,60000},
        {"1980p120",3520,1980,120,100000},{"4k60",3840,2160,60,60000},
        {"4k120",3840,2160,120,100000}}) {
        for (auto arm:{"uni","moonlight"}) {
            assert(pairbench::parse(opt,arm,name,"12"));
            assert(opt.seconds==12 && opt.moon==(std::string_view(arm)=="moonlight"));
            assert(opt.format.width==w && opt.format.height==h && opt.format.hevc);
            assert(opt.format.fps==hz && opt.format.kbps==kbps);
            assert(opt.width==1280 && opt.height()==(h==1600?800:720));
            for (unsigned i=12;i<=40;i++) {
                assert(pairbench::parse(opt,arm,name,std::to_string(i)));
                assert(opt.seconds==i);
            }
        }
    }
    for (auto bad:{"","11","41","00","120","012"," 12","12 ","1e1","-4","2x","1/"})
        assert(!pairbench::parse(opt,"uni","4k120",bad));
    for (auto bad:{"","4K120","1980p60","1600","4k120 ","1440p30"})
        assert(!pairbench::parse(opt,"uni",bad,"20"));
    for (auto bad:{"","sunshine","moon","Uni"})
        assert(!pairbench::parse(opt,bad,"1440p60","40"));
}
constexpr ur::StreamFormat format{2560,1600,60,40000,true};
void malformed(ur::Packet packet) {
    int pair[2];
    assert(!socketpair(AF_UNIX,SOCK_STREAM,0,pair) && pair[0]==3);
    ur::Channel c(format);
    assert(c.adoptReceiver());
    assert(write(pair[1],&packet,sizeof packet)==sizeof packet);
    ur::Packet got;
    assert(!c.header(got) && c.status()==ur::badMessage);
    close(pair[1]);
}
void channels() {
    int pair[2];
    {
        ur::Channel c(format);
        assert(!c.adoptReceiver());
        assert(!pipe(pair) && pair[0]==3);
        assert(!c.adoptReceiver());
        close(pair[0]);
        close(pair[1]);
        assert(!socketpair(AF_UNIX,SOCK_DGRAM,0,pair) && pair[0]==3);
        assert(!c.adoptReceiver());
        close(pair[0]);
        close(pair[1]);
    }
    {
        assert(!socketpair(AF_UNIX,SOCK_STREAM,0,pair) && pair[0]==3);
        assert(!fcntl(3,F_SETFL,O_NONBLOCK));
        ur::Channel disabled(format,ur::Diagnostics::disabled);
        assert(!disabled.adoptReceiver());
        ur::Channel c(format);
        assert(c.adoptReceiver() && !c.adoptReceiver());
        assert(!(fcntl(3,F_GETFL)&O_NONBLOCK) && (fcntl(3,F_GETFD)&FD_CLOEXEC));
        assert(c.send({.kind=ur::ping}));
        ur::Packet packet;
        assert(read(pair[1],&packet,sizeof packet)==sizeof packet);
        assert(packet.kind==ur::ping && packet.seq && !packet.input && !packet.size);
        const auto seq=packet.seq;
        packet={.kind=ur::pong,.seq=seq,.display=42,.capture=43};
        assert(write(pair[1],&packet,9)==9);
        assert(write(pair[1],reinterpret_cast<char*>(&packet)+9,sizeof packet-9)==sizeof packet-9);
        ur::Packet received;
        assert(c.header(received) && received.kind==ur::pong && received.seq==seq);
        packet={.kind=ur::video,.seq=1,.capture=42,.submit=43,.encoded=44,.sets={2,2,2},.size=12,.input=1};
        assert(write(pair[1],&packet,sizeof packet)==sizeof packet);
        assert(c.header(received) && received.validFrame(1,true) && !received.validFrame(2,true));
        assert(c.send({.kind=ur::ack,.seq=1}));
        assert(read(pair[1],&packet,sizeof packet)==sizeof packet);
        assert(packet.kind==ur::ack && packet.seq==1);
        close(pair[1]);
        assert(!c.header(received) && c.status()==ur::ioError && !c.alive());
    }
    malformed({.kind=ur::ack,.seq=1});
    malformed({.kind=ur::ping,.seq=1});
    malformed({.kind=ur::pong,.seq=1,.display=17,.capture=16});
    malformed({.kind=ur::pong,.seq=1,.display=17,.capture=18,.size=1});
    malformed({.kind=ur::pong,.seq=1,.display=17,.capture=18,.input=1});
    malformed({.kind=ur::pong,.seq=UINT64_MAX,.display=17,.capture=18});
    malformed({.kind=ur::video,.seq=1,.input=UINT64_MAX});
    malformed({.magic=1,.kind=ur::video,.seq=1});
}
void diagnostics() {
    ur::Metrics stats(format);
    assert(stats.heartbeatMs()==500);
    const auto now=ur::nowUS();
    stats.sync(now-1000,now-550,now-500,now);
    const auto marker=stats.beginInput();
    assert(marker && !stats.beginInput());
    const auto shown=ur::nowUS();
    ur::Timing timing{shown-3000,shown-2000,shown-1200,shown-900,marker,2560,1600};
    stats.present(timing,shown);
    stats.present(timing,shown);
    auto report=stats.report(false);
    assert(stats.heartbeatMs()==211 && report.count==46);
    assert([report[@"frames"] isEqual:@1] && [report[@"inputSamples"] isEqual:@1]);
    assert([report[@"drawableWidth"] isEqual:@2560] && [report[@"drawableHeight"] isEqual:@1600]);
    assert([report[@"rttSamples"] isEqual:@1] && [report[@"ageSamples"] isEqual:@1]);
    assert([NSJSONSerialization isValidJSONObject:report]);
}
}
int main() {
    @autoreleasepool {
        assert(fcntl(3,F_GETFD)<0 && errno==EBADF);
        channels();
        formats();
        diagnostics();
        puts("PairViewer CPU checks passed");
    }
}
