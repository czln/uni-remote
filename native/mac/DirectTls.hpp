#pragma once
#if !defined(UR_FIXTURE) && !defined(UR_WINDOW_FIXTURE) && \
    !defined(UR_SYSTEM_LOGIN_ONLY) && !defined(UR_LAN_RECEIVER)
#define UR_DIRECT_TLS
#include <cstddef>
#include <cstdint>
#include <memory>

namespace ur {

// Direct in-process mutual TLS 1.3 media transport configuration.
// All IPv4 addresses are in host byte order.
struct DirectTlsConfig {
    uint32_t localIPv4 = 0;
    uint32_t remoteIPv4 = 0;
    uint16_t port = 0; // 0 for server ephemeral listen; 1024..65535 for client connect
    const uint8_t *certDer = nullptr;
    uint32_t certLen = 0;
    const uint8_t *rawKey = nullptr; // 97-byte uncompressed P-256: 0x04 || X || Y || D
    uint32_t rawKeyLen = 0;
    const uint8_t *peerPin = nullptr; // 32-byte SHA-256 of peer leaf DER
    const uint8_t *proof = nullptr;   // 32-byte control-TLS exporter proof
#ifdef UR_DIRECT_TLS_TEST
    // Test-only loopback override. Never compiled into production targets.
    bool allowLoopback = false;
#endif
};

class DirectTls {
public:
    virtual ~DirectTls() = default;
    virtual bool openServer(const DirectTlsConfig &cfg, uint16_t *boundPort) = 0;
    virtual bool openClient(const DirectTlsConfig &cfg) = 0;
    virtual bool read(void *dst, size_t len, int *errorReason) = 0;
    virtual bool send(const void *hdr, size_t hdrLen, const uint8_t *payload, size_t payloadLen) = 0;
    virtual void stop(int reason) = 0;
    static std::shared_ptr<DirectTls> create();
};

} // namespace ur
#endif
