#include "Relay.hpp"
#include <algorithm>
#include <array>
#include <cassert>
#include <cstdio>
#include <cstring>
#include <thread>

#ifdef NDEBUG
#error "Relay tests require assertions"
#endif
using bench::Relay;
using bench::relay_detail::due;
using bench::relay_detail::nowUS;

namespace {
constexpr uint64_t epoch=40711;
constexpr uint64_t sendTime(uint64_t t) {
    return due(t+epoch,epoch,epoch,true)-epoch;
}
static_assert(sendTime(184999)==184999 && sendTime(185000)==250000);
static_assert(sendTime(249999)==250000 && sendTime(250000)==250000);
static_assert(sendTime(435000)==500000 && sendTime(499999)==500000);
static_assert(sendTime(6039999)==6039999 && sendTime(6040000)==6360000);
static_assert(sendTime(6185000)==6360000 && sendTime(6359999)==6360000);
static_assert(sendTime(6360000)==6360000 && sendTime(18040000)==18360000);
static_assert(due(0,240000,0,false)==240000 && due(202100,1000,0,false)==202100);
static_assert(due(170000,185001,0,true)==250000 && due(40,60,epoch,true)==60);

struct Pair {
    int app=-1,peer=-1;
    explicit Pair(int kind=SOCK_STREAM) {
        int fds[2];
        assert(!socketpair(AF_UNIX,kind,0,fds));
        app=fds[0];peer=fds[1];
        const timeval limit={4,0};
        assert(!setsockopt(app,SOL_SOCKET,SO_RCVTIMEO,&limit,sizeof(limit)));
        assert(!setsockopt(app,SOL_SOCKET,SO_SNDTIMEO,&limit,sizeof(limit)));
    }
    ~Pair(){if (app>=0) close(app);if (peer>=0) close(peer);}
};

void transfer(int src,int dst,uint8_t value) {
    uint8_t out=0;
    const auto before=nowUS();
    assert(send(src,&value,1,MSG_NOSIGNAL)==1);
    assert(recv(dst,&out,1,0)==1 && out==value);
    assert(nowUS()-before>=2000);
}

void testLifetime() {
    Pair first,second,wrong(SOCK_DGRAM);
    Relay r;
    r.stop();
    assert(!r.start(-1,second.peer,0,false) && r.failed());
    assert(!r.start(first.peer,wrong.peer,0,false));
    assert(!r.start(first.peer,first.peer,0,false));
    const int alias=dup(second.peer);
    assert(alias>=0 && !r.start(second.peer,alias,0,false));
    close(alias);
    int channel[2];
    assert(!pipe(channel));
    assert(!r.start(first.peer,channel[0],0,true));
    close(channel[0]);close(channel[1]);
    const int original=fcntl(first.peer,F_GETFL);
    const int previous=fcntl(second.peer,F_GETFL)|O_NONBLOCK;
    assert(fcntl(second.peer,F_SETFL,previous)==0);
    for (int i=0;i<4;i++) {
        assert(r.start(first.peer,second.peer,nowUS(),false));
        assert(!r.failed() && !r.start(first.peer,second.peer,0,false));
        transfer(first.app,second.app,42);
        transfer(second.app,first.app,23);
        std::thread other([&]{r.stop();});
        r.stop();other.join();r.stop();
        assert(!r.failed());
        assert(fcntl(first.peer,F_GETFL)==original && fcntl(second.peer,F_GETFL)==previous);
    }
    assert(r.start(first.peer,second.peer,nowUS(),false));
    close(first.peer);first.peer=-1;
    close(second.peer);second.peer=-1;
    transfer(first.app,second.app,99);
    r.stop();
}

void testPause(bool longPause) {
    Pair first,second;
    Relay relay;
    const auto start=nowUS();
    const auto origin=start-(longPause?6040000:185000);
    const auto resume=origin+(longPause?6360000:250000);
    assert(relay.start(first.peer,second.peer,origin,true));
    const char data[]="abc";
    for(const char c:data) assert(write(first.app,&c,1)==1);
    transfer(second.app,first.app,88);
    // Check the return lane independently before the forward lane reopens.
    assert(nowUS()<resume);
    char received[sizeof data];
    assert(recv(second.app,received,sizeof received,MSG_DONTWAIT)<0 && errno==EAGAIN);
    assert(recv(second.app,received,sizeof received,MSG_WAITALL)==sizeof received);
    assert(nowUS()>=resume && !memcmp(data,received,sizeof data));
    assert(!relay.failed());
}

void bulk(int fd,size_t n,unsigned seed,bool write) {
    std::array<uint8_t,10007> buf{};
    size_t offset=0;
    while (offset<n) {
        const size_t len=std::min(buf.size(),n-offset);
        const auto byte=[&](size_t i){return uint8_t((offset+i)*17+seed+((offset+i)>>8));};
        if (write) for(size_t i=0;i<len;i++) buf[i]=byte(i);
        const auto actual=write ? send(fd,buf.data(),len,MSG_NOSIGNAL) : recv(fd,buf.data(),len,0);
        if (actual<0 && errno==EINTR) continue;
        assert(actual>0);
        if (!write) for(size_t i=0;i<size_t(actual);i++) assert(buf[i]==byte(i));
        offset+=size_t(actual);
    }
}

void testBulk() {
    Pair first,second;
    // A small destination send buffer forces partial writes on the relay.
    int size=4096;
    for(int fd:{first.peer,second.peer}) assert(!setsockopt(fd,SOL_SOCKET,SO_SNDBUF,&size,sizeof(size)));
    Relay relay;
    assert(relay.start(first.peer,second.peer,nowUS(),false));
    const size_t n=4*1024*1024+397;
    std::thread a(bulk,first.app,n,5,true),b(bulk,second.app,n-79,91,true);
    usleep(18000);
    std::thread c(bulk,first.app,n-79,91,false);
    bulk(second.app,n,5,false);
    a.join();b.join();c.join();
    assert(!relay.failed());
}

void testBlockedStop(bool controlled) {
    Pair first,second;
    Relay relay;
    assert(relay.start(first.peer,second.peer,nowUS()-6050000,controlled));
    assert(fcntl(first.app,F_SETFL,fcntl(first.app,F_GETFL)|O_NONBLOCK)==0);
    uint8_t bytes[8192]{};
    size_t sent=0;
    const auto deadline=nowUS()+50000;
    while (nowUS()<deadline) {
        const auto rc=send(first.app,bytes,sizeof(bytes),MSG_DONTWAIT|MSG_NOSIGNAL);
        if (rc<0) {assert(errno==EAGAIN);usleep(100);}
        else {sent+=size_t(rc);assert(sent<2*1024*1024);}
    }
    assert(sent>32768);
    assert(!relay.failed());
    assert(fcntl(first.app,F_SETFL,fcntl(first.app,F_GETFL)&~O_NONBLOCK)==0);
    transfer(second.app,first.app,1);
    const auto before=nowUS();
    relay.stop();
    assert(!relay.failed() && nowUS()-before<150000);
}

void testDisconnect() {
    for(bool host:{false,true}) {
        Pair first,second;
        Relay relay;
        assert(relay.start(first.peer,second.peer,nowUS(),false));
        assert(write(first.app,"payload",7)==7);
        Pair &closing=host?first:second;
        close(closing.app);closing.app=-1;
        const auto deadline=nowUS()+500000;
        while(!relay.failed() && nowUS()<deadline) usleep(500);
        assert(relay.failed());
        if (host) {
            char buf[7]{};
            assert(recv(second.app,buf,sizeof buf,MSG_WAITALL)==sizeof buf && !memcmp(buf,"payload",7));
        }
        relay.stop();
    }
}
}

int main() {
    alarm(12);
    testLifetime();
    testPause(false);testPause(true);
    testBulk();
    testBlockedStop(false);testBlockedStop(true);
    testDisconnect();
    puts("Relay tests passed: local pairs, bidirectional timing, ordering, pressure, stop and disconnect");
}
