// In-memory sign-in host and viewer transport, independent of WTS and GDI.
#include "LoginPacketsWin.hpp"
#include "LoginPixelsWin.hpp"
#include "LoginRelayWin.hpp"
#include "LoginVisibility.hpp"
#include <array>
#include <cassert>
#include <cstdio>
#include <vector>

namespace {
using namespace ur;
using namespace ur::win;
std::vector<uint8_t> frame(uint64_t seq,uint64_t input=0) {
    const Packet p{.kind=video,.seq=seq,.capture=11,.submit=12,.encoded=13,
                   .sets={2,2,2},.size=13071,.input=input};
    std::vector<uint8_t> v(sizeof(p)+p.size,0x37);
    std::memcpy(v.data(),&p,sizeof(p));
    return v;
}
void stream() {
    LoginPacketsWin host;
    LoginRelayWin viewer;
    std::array<uint8_t,121> bytes{};
    assert(!host.frame({}));
    assert(!host.frame(frame(2)));
    assert(!host.frame(frame(1,1)));
    auto shortFrame=frame(1);
    shortFrame.pop_back();
    assert(!host.frame(std::move(shortFrame)));
    for (uint64_t i=1;i<=4;i++) {
        const auto f=frame(i);
        assert(host.writable() && host.frame(f));
        assert(!host.frame(frame(i)));
        int n=0;
        while ((n=host.read(bytes.data(),int(bytes.size())))>0)
            assert(viewer.receive(bytes.data(),n)==n);
        assert(n==0);
        std::vector<uint8_t> out(f.size());
        assert(viewer.read(out.data(),out.size()));
        assert(out==f);
        assert(viewer.send({.kind=ack,.seq=i}));
    }
    assert(!host.writable());
    assert(viewer.send({.kind=ping,.seq=100}));
    std::array<uint8_t,sizeof(Packet)*5> replies{};
    assert(viewer.feedback(replies.data(),int(replies.size()))==int(replies.size()));
    assert(host.receive(replies.data(),1,123)==1);
    assert(!host.writable());
    assert(host.receive(replies.data()+1,int(replies.size()-1),123)==int(replies.size()-1));
    assert(host.writable());
    assert(host.read(bytes.data(),int(bytes.size()))==int(sizeof(Packet)));
    const Packet expected{.kind=pong,.seq=100,.display=123,.capture=123};
    assert(!std::memcmp(bytes.data(),&expected,sizeof(expected)));
    assert(host.receive(replies.data(),int(sizeof(Packet)),123)<0);
}
void reject() {
    for (const Packet p : {Packet{.kind=ack,.seq=0},Packet{.kind=ack,.seq=2},
            Packet{.kind=ack,.seq=1,.capture=99},Packet{.kind=ping,.seq=7,.size=1},
            Packet{.kind=video,.seq=1},Packet{.magic=0,.kind=ack,.seq=1}}) {
        LoginPacketsWin host;
        assert(host.frame(frame(1)));
        assert(host.receive(reinterpret_cast<const uint8_t*>(&p),int(sizeof(p)),99)<0);
    }
}
void pixels() {
    constexpr size_t edge=256;
    std::vector<uint8_t> bgra(edge*edge*4),yuv;
    for (size_t i=3;i<bgra.size();i+=4) bgra[i]=uint8_t(i);
    loginNv12(bgra.data(),edge,edge,yuv);
    assert(yuv.size()==edge*edge*3/2 && yuv[0]==16 && yuv.back()==128);
    assert(!loginHasDetail(yuv.data(),edge,edge,edge));
    for (size_t y=0;y<edge;y++) for (size_t x=0;x<edge;x++)
        if ((x/16+y/16)%2) std::fill_n(bgra.data()+4*(y*edge+x),3,255);
    loginNv12(bgra.data(),edge,edge,yuv);
    assert(yuv[16]==235 && yuv.back()==128 && loginHasDetail(yuv.data(),edge,edge,edge));
}
}

int main() {
    stream();
    reject();
    pixels();
    std::puts("Login host transport and BGRA conversion passed");
}
