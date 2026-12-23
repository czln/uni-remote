#pragma once
#include <arpa/inet.h>
#include <ifaddrs.h>
#include <net/if.h>
#include <algorithm>
#include <vector>
#include <cstring>

namespace ur::login {
// All addresses below are in host byte order. The login broker binds to
// individual local adapters, never wildcard, VPN, peer-to-peer or public IPs.
struct LAN {
    uint32_t ip,mask;
    static bool privateIP(uint32_t ip) {
        return (ip>>24)==10 || (ip>>20)==0xac1 || (ip>>16)==0xc0a8 || (ip>>16)==0xa9fe;
    }
    bool valid() const {
        const uint32_t hosts=~mask;
        return privateIP(ip) && mask && hosts && !(hosts & (hosts+1)) &&
               (hosts==1 || ((ip&hosts) && (ip&hosts)!=hosts));
    }
    bool contains(uint32_t other) const {
        return valid() && ip!=other && (ip&mask)==(other&mask) && LAN{other,mask}.valid();
    }
    bool operator==(const LAN&) const = default;
};

inline std::vector<LAN> networks() {
    ifaddrs *first=nullptr;
    std::vector<LAN> result;
    if (getifaddrs(&first)) return result;
    for (auto ifa=first;ifa && result.size()<8;ifa=ifa->ifa_next) {
        if (!ifa->ifa_addr || !ifa->ifa_netmask || !ifa->ifa_name ||
            ifa->ifa_addr->sa_family!=AF_INET || ifa->ifa_netmask->sa_family!=AF_INET ||
            !(ifa->ifa_flags&IFF_UP) || !(ifa->ifa_flags&IFF_RUNNING) ||
            (ifa->ifa_flags&(IFF_LOOPBACK|IFF_POINTOPOINT))) continue;
        const char *name=ifa->ifa_name;
        if (strncmp(name,"en",2) || !name[2] || strspn(name+2,"0123456789")!=strlen(name+2)) continue;
        LAN item{ntohl(((sockaddr_in*)ifa->ifa_addr)->sin_addr.s_addr),
                 ntohl(((sockaddr_in*)ifa->ifa_netmask)->sin_addr.s_addr)};
        if (item.valid() && std::find(result.begin(),result.end(),item)==result.end()) result.push_back(item);
    }
    freeifaddrs(first);
    return result;
}
}
