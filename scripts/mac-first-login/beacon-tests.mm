// Entirely synthetic. All adapter, credential and network functions are
// replaced below before either LocalNetwork.hpp or Beacon.mm is included.
#import <Foundation/Foundation.h>
#include <arpa/inet.h>
#include <ifaddrs.h>
#include <net/if.h>
#include <unistd.h>
#include <algorithm>
#include <cassert>
#include <cstring>
#include <vector>

namespace {
constexpr uint32_t address=0xc0a82b25,mask=0xffffff00;
constexpr int descriptor=71;
const char *const pin="0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
enum Step { ok,inventory,openSocket,bindSource,chooseInterface,setTTL,setLoop,sendPacket,shortWrite };
struct Model {
    ifaddrs adapter{};
    sockaddr_in ip{},netmask{};
    uid_t uid=501,euid=501;
    gid_t gid=20,egid=20;
    Step failure=ok;
    int queries=0,frees=0,opens=0,closes=0,sends=0,options=0,binds=0;
    NSData *sent=nil;
};
Model model;

void reset() {
    model=Model{};
    auto &entry=model.adapter;
    entry.ifa_name=const_cast<char *>("en13");
    entry.ifa_flags=IFF_UP|IFF_RUNNING|IFF_MULTICAST;
    entry.ifa_addr=(sockaddr *)&model.ip;
    entry.ifa_netmask=(sockaddr *)&model.netmask;
    model.ip.sin_family=model.netmask.sin_family=AF_INET;
    model.ip.sin_addr.s_addr=htonl(address);
    model.netmask.sin_addr.s_addr=htonl(mask);
}
int fakeGetifaddrs(ifaddrs **result) {
    ++model.queries;
    if (model.failure==inventory) return -1;
    *result=&model.adapter;
    return 0;
}
void fakeFreeifaddrs(ifaddrs *list) {
    assert(list==&model.adapter);
    ++model.frees;
}
int fakeSocket(int domain,int type,int protocol) {
    assert(domain==AF_INET && type==SOCK_DGRAM && protocol==IPPROTO_UDP);
    ++model.opens;
    return model.failure==openSocket?-1:descriptor;
}
int fakeBind(int fd,const sockaddr *sa,socklen_t length) {
    const auto src=(const sockaddr_in *)sa;
    assert(fd==descriptor && length==sizeof(*src) && src->sin_len==length);
    assert(src->sin_family==AF_INET && !src->sin_port && ntohl(src->sin_addr.s_addr)==address);
    ++model.binds;
    return model.failure==bindSource?-1:0;
}
int fakeOption(int fd,int level,int option,const void *value,socklen_t n) {
    assert(fd==descriptor && level==IPPROTO_IP && model.binds==1);
    switch (++model.options) {
    case 1:
        assert(option==IP_MULTICAST_IF && n==sizeof(in_addr));
        assert(ntohl(((const in_addr *)value)->s_addr)==address);
        return model.failure==chooseInterface?-1:0;
    case 2:
        assert(option==IP_MULTICAST_TTL && n==1 && *(const uint8_t *)value==1);
        return model.failure==setTTL?-1:0;
    case 3:
        assert(option==IP_MULTICAST_LOOP && n==1 && *(const uint8_t *)value==0);
        return model.failure==setLoop?-1:0;
    default:
        abort();
    }
}
ssize_t fakeSend(int fd,const void *buf,size_t count,int flags,const sockaddr *sa,socklen_t length) {
    const auto dst=(const sockaddr_in *)sa;
    assert(fd==descriptor && model.options==3 && length==sizeof(*dst) && dst->sin_len==length);
    assert(dst->sin_family==AF_INET && ntohs(dst->sin_port)==49762);
    assert(ntohl(dst->sin_addr.s_addr)==0xefff4753 && (flags & MSG_DONTWAIT));
    assert(count>0 && count<=480 && !model.sends);
    ++model.sends;
    model.sent=[NSData dataWithBytes:buf length:count];
    if (model.failure==sendPacket) return -1;
    return model.failure==shortWrite?ssize_t(count-1):ssize_t(count);
}
int fakeClose(int fd) {
    assert(fd==descriptor);
    ++model.closes;
    return 0;
}
}

#define getuid() model.uid
#define geteuid() model.euid
#define getgid() model.gid
#define getegid() model.egid
#define getifaddrs fakeGetifaddrs
#define freeifaddrs fakeFreeifaddrs
#define socket fakeSocket
#define bind fakeBind
#define setsockopt fakeOption
#define sendto fakeSend
#define close fakeClose
#include "../../native/mac/first-login/Beacon.mm"

int main() {
    @autoreleasepool {
        constexpr ur::login::LAN local{address,mask};
        NSString *sample=@(pin);
        assert(sample.length==64);
        reset();
        for (NSString *bad in @[@"",sample.uppercaseString,[sample substringFromIndex:1],
                [sample stringByAppendingString:@"a"],[sample stringByReplacingOccurrencesOfString:@"b" withString:@" "],
                [sample stringByReplacingOccurrencesOfString:@"1" withString:@"\n"],
                [sample stringByReplacingOccurrencesOfString:@"2" withString:@"\uFF12"]])
            assert(!URAnnounce(local,bad));
        assert(!URAnnounce(local,nil) && !URAnnounce(local,(NSString *)@42));
        for (uid_t uid : {0,1,500}) {
            model.uid=model.euid=uid;
            assert(!URAnnounce(local,sample));
        }
        model.uid=501;
        model.euid=0;
        assert(!URAnnounce(local,sample));
        model.euid=501;
        model.egid=0;
        assert(!URAnnounce(local,sample));
        model.gid=0;
        assert(!URAnnounce(local,sample));
        assert(!model.queries && !model.opens && !model.sends);
        reset();
        for (auto ip : {0U,0x08080808U,0x7f000001U,0xeaff0001U,0xc0a82b00U,0xc0a82bffU}) {
            model.ip.sin_addr.s_addr=htonl(ip);
            assert(!URAnnounce({ip,mask},sample));
        }
        assert(!model.opens);
        for (const auto name : {"en","EN0","en01x","en0.1","awdl0","lo0","utun3","bridge0"}) {
            reset();
            model.adapter.ifa_name=const_cast<char *>(name);
            assert(!URAnnounce(local,sample) && !model.opens && model.frees==1);
        }
        for (auto flags : {IFF_RUNNING,IFF_UP,IFF_UP|IFF_RUNNING|IFF_LOOPBACK,IFF_UP|IFF_RUNNING|IFF_POINTOPOINT}) {
            reset();
            model.adapter.ifa_flags=flags;
            assert(!URAnnounce(local,sample) && !model.opens);
        }
        reset();
        assert(!URAnnounce({address+1,mask},sample) && !model.opens);
        assert(!URAnnounce({address,0xffff0000},sample) && !model.opens);
        model.adapter.ifa_addr=nullptr;
        assert(!URAnnounce(local,sample) && !model.opens);
        for (auto fail : {inventory,openSocket,bindSource,chooseInterface,setTTL,setLoop,sendPacket,shortWrite}) {
            reset();
            model.failure=fail;
            assert(!URAnnounce(local,sample));
            assert(model.queries==1 && model.frees==(fail!=inventory));
            assert(model.opens==(fail>=openSocket) && model.closes==(fail>openSocket));
            assert(model.sends==(fail>=sendPacket));
        }
        reset();
        assert(URAnnounce(local,sample));
        assert(model.sends==1 && model.opens==1 && model.binds==1 && model.closes==1);
        assert(model.queries==1 && model.frees==1);
        assert(fwrite(model.sent.bytes,1,model.sent.length,stdout)==model.sent.length);
    }
}
