#include "Beacon.h"
#include <unistd.h>

bool URAnnounce(ur::login::LAN local,NSString *ownerPin) {
    if (getuid()<501 || getuid()!=geteuid() || !getgid() || getgid()!=getegid() ||
        !local.valid() || (~local.mask)<2 || ![ownerPin isKindOfClass:NSString.class]) return false;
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
    target.sin_addr.s_addr=htonl(local.ip|~local.mask);

    const int fd=socket(AF_INET,SOCK_DGRAM,IPPROTO_UDP);
    if (fd<0) return false;
    const int broadcast=1;
    // Send a single best-effort subnet directed broadcast datagram. No receive side.
    const bool sent=!bind(fd,(sockaddr *)&source,sizeof(source)) &&
        !setsockopt(fd,SOL_SOCKET,SO_BROADCAST,&broadcast,sizeof(broadcast)) &&
        sendto(fd,packet.bytes,packet.length,MSG_DONTWAIT|MSG_NOSIGNAL,
               (sockaddr *)&target,sizeof(target))==ssize_t(packet.length);
    close(fd);
    return sent;
}
