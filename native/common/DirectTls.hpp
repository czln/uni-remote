#pragma once
#if !defined(UR_FIXTURE) && !defined(UR_WINDOW_FIXTURE) && \
    !defined(UR_SYSTEM_LOGIN_ONLY) && !defined(UR_LAN_RECEIVER)
#define UR_DIRECT_TLS
#include <cstddef>
#include <cstdint>
#include <memory>
#include <vector>

namespace ur {

namespace direct_tls {
inline constexpr char alpn[] = "uni-remote/video-direct-1";
inline constexpr size_t digestSize = 32;
inline constexpr uint32_t maxCertLen = 16384;
inline constexpr uint32_t rawKeyLen = 97; // 0x04 || X(32) || Y(32) || D(32)
inline constexpr uint8_t proofPrefix[5] = {'U', 'R', 'D', 'T', 1};
inline constexpr uint64_t listenTimeoutSec = 2;
inline constexpr uint64_t handshakeTimeoutSec = 8;
inline constexpr uint64_t readSilenceTimeoutSec = 8;
inline constexpr uint64_t sendTimeoutSec = 2;
inline constexpr size_t maxQueuedAudio = 4;
} // namespace direct_tls

// Transport priority lanes: control (ping/pong/ack) > audio > bulk (video).
enum class SendLane : uint8_t { bulk = 0, control = 1, audio = 2 };

// Non-blocking audio enqueue result; congestion drops never tear down the link.
enum class AudioSendResult : uint8_t { sent = 0, dropped = 1, closed = 2 };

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
    virtual bool sendOwned(std::vector<uint8_t> &&framed, bool priority = false) {
        (void)priority;
        return send(framed.data(), framed.size(), nullptr, 0);
    }
    virtual AudioSendResult trySendAudio(const void *head, size_t headSize,
                                         const void *body, size_t bodySize) {
        if ((headSize && !head) || (bodySize && !body)) return AudioSendResult::dropped;
        if (headSize + bodySize < headSize) return AudioSendResult::dropped;
        return send(head, headSize, static_cast<const uint8_t *>(body), bodySize)
            ? AudioSendResult::sent
            : AudioSendResult::closed;
    }
    virtual AudioSendResult trySendAudioOwned(std::vector<uint8_t> &&framed) {
        return trySendAudio(framed.data(), framed.size(), nullptr, 0);
    }
    virtual void stop(int reason) = 0;
    static std::shared_ptr<DirectTls> create();
};

} // namespace ur
#endif
