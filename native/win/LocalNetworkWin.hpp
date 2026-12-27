#pragma once
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <winsock2.h>
#include <ws2tcpip.h>
#include <iphlpapi.h>

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <string>
#include <vector>

namespace ur::win {

inline constexpr size_t kMaxLocalNetworks = 64;

// Host-byte-order private IPv4 LAN subnet matching native/mac/first-login/LocalNetwork.hpp.
struct LAN {
    uint32_t ip = 0;
    uint32_t mask = 0;

    static constexpr bool privateIP(uint32_t addr) noexcept {
        return (addr >> 24) == 10u ||
               (addr >> 20) == 0xac1u ||
               (addr >> 16) == 0xc0a8u ||
               (addr >> 16) == 0xa9feu;
    }

    constexpr bool valid() const noexcept {
        const uint32_t hosts = ~mask;
        return privateIP(ip) && mask != 0 && hosts != 0 && !(hosts & (hosts + 1u)) &&
               (hosts == 1u || ((ip & hosts) != 0 && (ip & hosts) != hosts));
    }

    constexpr bool contains(uint32_t other) const noexcept {
        return valid() && ip != other && (ip & mask) == (other & mask) &&
               LAN{other, mask}.valid();
    }

    bool operator==(const LAN &) const = default;
};

namespace detail {

inline wchar_t asciiLowerW(wchar_t c) noexcept {
    return (c >= L'A' && c <= L'Z') ? static_cast<wchar_t>(c - L'A' + L'a') : c;
}

inline bool isTokenDelimW(wchar_t c) noexcept {
    return c == L' ' || c == L'\t' || c == L'-' || c == L'_' ||
           c == L'(' || c == L')' || c == L'/' || c == L'.' ||
           c == L'[' || c == L']';
}

inline std::wstring toAsciiLowerW(const wchar_t *s) {
    std::wstring out;
    if (!s) return out;
    for (const wchar_t *p = s; *p; ++p) {
        out.push_back(asciiLowerW(*p));
    }
    return out;
}

inline bool containsTokenW(const std::wstring &haystack, const wchar_t *needle) {
    if (!needle || !*needle || haystack.empty()) return false;
    size_t needleLen = 0;
    while (needle[needleLen]) ++needleLen;
    size_t pos = 0;
    while ((pos = haystack.find(needle, pos)) != std::wstring::npos) {
        const bool leftOk = (pos == 0) || isTokenDelimW(haystack[pos - 1]);
        const size_t end = pos + needleLen;
        const bool rightOk = (end == haystack.size()) ||
                             isTokenDelimW(haystack[end]) ||
                             (haystack[end] >= L'0' && haystack[end] <= L'9');
        if (leftOk && rightOk) return true;
        ++pos;
    }
    return false;
}

inline bool isVirtualAdapterText(const wchar_t *text) {
    if (!text || !*text) return false;
    const std::wstring lower = toAsciiLowerW(text);
    static constexpr const wchar_t *kSubstrings[] = {
        L"vethernet", L"hyper-v", L"docker", L"vmware", L"virtualbox",
        L"virtual", L"wintun", L"wireguard", L"tailscale", L"zerotier",
        L"mihomo", L"hamachi", L"radmin", L"loopback",
    };
    for (const wchar_t *sub : kSubstrings) {
        if (lower.find(sub) != std::wstring::npos) return true;
    }
    static constexpr const wchar_t *kTokens[] = {
        L"wsl", L"vmnet", L"vbox", L"utun", L"tun", L"tap",
        L"wg", L"meta", L"clash", L"bridge", L"vnic",
    };
    for (const wchar_t *tok : kTokens) {
        if (containsTokenW(lower, tok)) return true;
    }
    return false;
}

} // namespace detail

inline bool isVirtualAdapter(const wchar_t *friendlyName, const wchar_t *description, ULONG ifType) {
    if (ifType == IF_TYPE_PROP_VIRTUAL || ifType == IF_TYPE_OTHER) return true;
    return detail::isVirtualAdapterText(friendlyName) ||
           detail::isVirtualAdapterText(description);
}

inline int adapterPriority(const wchar_t *friendlyName, const wchar_t *description,
                           ULONG ifType, uint32_t ip) {
    const bool virt = isVirtualAdapter(friendlyName, description, ifType);
    if ((ip >> 16) == 0xa9feu) return virt ? 5 : 4; // 169.254.0.0/16 link-local
    if (virt) return 3;
    if ((ip >> 16) == 0xc0a8u) return 0; // 192.168.0.0/16 physical
    if ((ip >> 24) == 10u) return 1;     // 10.0.0.0/8 physical
    return 2;                            // 172.16.0.0/12 physical
}

inline std::vector<LAN> localNetworks() {
    std::vector<LAN> result;
    ULONG bufLen = 32 * 1024;
    std::vector<uint8_t> buffer(bufLen);
    ULONG ret = ERROR_BUFFER_OVERFLOW;

    for (int attempt = 0; attempt < 3; ++attempt) {
        ret = GetAdaptersAddresses(
            AF_INET,
            GAA_FLAG_INCLUDE_PREFIX | GAA_FLAG_SKIP_ANYCAST |
                GAA_FLAG_SKIP_MULTICAST | GAA_FLAG_SKIP_DNS_SERVER,
            nullptr,
            reinterpret_cast<PIP_ADAPTER_ADDRESSES>(buffer.data()),
            &bufLen);
        if (ret == ERROR_BUFFER_OVERFLOW) {
            buffer.resize(bufLen);
            continue;
        }
        break;
    }
    if (ret != NO_ERROR) return result;

    struct RankedLan {
        LAN lan;
        int priority = 0;
        size_t order = 0;
    };
    std::vector<RankedLan> ranked;
    size_t order = 0;

    const auto *adapter = reinterpret_cast<const IP_ADAPTER_ADDRESSES *>(buffer.data());
    for (; adapter; adapter = adapter->Next) {
        if (adapter->OperStatus != IfOperStatusUp) continue;
        if (adapter->IfType == IF_TYPE_SOFTWARE_LOOPBACK ||
            adapter->IfType == IF_TYPE_TUNNEL ||
            adapter->IfType == IF_TYPE_PPP) {
            continue;
        }
        for (const auto *ua = adapter->FirstUnicastAddress; ua; ua = ua->Next) {
            if (!ua->Address.lpSockaddr || ua->Address.lpSockaddr->sa_family != AF_INET) continue;
            const uint8_t prefixLen = ua->OnLinkPrefixLength;
            if (prefixLen == 0 || prefixLen >= 32) continue;
            const auto *sin = reinterpret_cast<const sockaddr_in *>(ua->Address.lpSockaddr);
            const uint32_t ip = ntohl(sin->sin_addr.s_addr);
            const uint32_t mask = ~0u << (32u - prefixLen);
            const LAN item{ip, mask};
            if (!item.valid()) continue;
            const int prio = adapterPriority(adapter->FriendlyName, adapter->Description,
                                             adapter->IfType, ip);
            ranked.push_back(RankedLan{item, prio, order++});
        }
    }

    std::sort(ranked.begin(), ranked.end(), [](const RankedLan &a, const RankedLan &b) {
        if (a.priority != b.priority) return a.priority < b.priority;
        return a.order < b.order;
    });

    result.reserve((std::min)(ranked.size(), kMaxLocalNetworks));
    for (const auto &entry : ranked) {
        if (result.size() >= kMaxLocalNetworks) break;
        if (std::find(result.begin(), result.end(), entry.lan) == result.end()) {
            result.push_back(entry.lan);
        }
    }
    return result;
}

inline bool isSameLocalSubnet(uint32_t here, uint32_t there) {
    for (const auto &net : localNetworks()) {
        if (net.ip == here && net.contains(there)) return true;
    }
    return false;
}

} // namespace ur::win
