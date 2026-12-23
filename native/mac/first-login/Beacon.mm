#include "Beacon.h"
#include <unistd.h>

bool URAnnounce(ur::login::LAN local,NSString *ownerPin) {
    if (getuid()<501 || getuid()!=geteuid() || !getgid() || getgid()!=getegid() ||
        !local.valid() || ![ownerPin isKindOfClass:NSString.class]) return false;
    // Only an existing public fingerprint, no account name or session state.
    NSString *pin=[ownerPin copy];
    if (pin.length!=64) return false;
    for (NSUInteger i=0;i<64;++i) {
        unichar ch=[pin characterAtIndex:i];
        if (!(('0'<=ch && ch<='9') || ('a'<=ch && ch<='f'))) return false;
    }
    constexpr uint16_t port=49762;
    NSData *packet=[NSJSONSerialization dataWithJSONObject:@{
        @"service":@"uni-remote/1", @"platform":@"darwin", @"name":@"Mac",
        @"port":@(port), @"id":pin
    } options:0 error:nil];
    if (!packet.length || packet.length>480) return false;

    // A ready listener may outlive an adapter change or a DHCP renewal.
    // Match both the address and the mask against the broker's current list.
    const auto current=ur::login::networks();
    if (std::find(current.begin(),current.end(),local)==current.end()) return false;
    sockaddr_in source{},target{};
    source.sin_len=target.sin_len=sizeof(source);
    source.sin_family=target.sin_family=AF_INET;
    source.sin_addr.s_addr=htonl(local.ip);
    target.sin_port=htons(port);
    if (inet_pton(AF_INET,"239.255.71.83",&target.sin_addr)!=1) return false;

    const int fd=socket(AF_INET,SOCK_DGRAM,IPPROTO_UDP);
    if (fd<0) return false;
    const uint8_t ttl=1,loop=0;
    // Send a single best-effort datagram. No receive side or group membership.
    const bool sent=!bind(fd,(sockaddr *)&source,sizeof(source)) &&
        !setsockopt(fd,IPPROTO_IP,IP_MULTICAST_IF,&source.sin_addr,sizeof(source.sin_addr)) &&
        !setsockopt(fd,IPPROTO_IP,IP_MULTICAST_TTL,&ttl,sizeof(ttl)) &&
        !setsockopt(fd,IPPROTO_IP,IP_MULTICAST_LOOP,&loop,sizeof(loop)) &&
        sendto(fd,packet.bytes,packet.length,MSG_DONTWAIT|MSG_NOSIGNAL,
               (sockaddr *)&target,sizeof(target))==ssize_t(packet.length);
    close(fd);
    return sent;
}
