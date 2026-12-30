#define __STDC_WANT_LIB_EXT1__ 1
#include "DirectTls.hpp"

#ifdef UR_DIRECT_TLS
#if defined(UR_SYSTEM_LOGIN_ONLY) || defined(UR_FIRST_LOOPBACK)
#error DirectTls must not be linked into the login agent
#endif

#include "Channel.hpp"
#include "first-login/LocalNetwork.hpp"
#import <Foundation/Foundation.h>
#import <Network/Network.h>
#import <Security/Security.h>
#include <CommonCrypto/CommonDigest.h>
#include <CommonCrypto/CommonHMAC.h>
#include <algorithm>
#include <array>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <mutex>
#include <new>
#include <vector>

namespace ur {
namespace {

constexpr char kDirectAlpn[] = "uni-remote/video-direct-1";
constexpr size_t kDigestSize = CC_SHA256_DIGEST_LENGTH;
constexpr uint32_t kMaxCertLen = 16384;
constexpr uint32_t kRawKeyLen = 97;
constexpr uint32_t kRecvChunkSize = 256 * 1024;
constexpr size_t kRecvHighWater = 2 * 1024 * 1024;
constexpr size_t kRecvLowWater = 1 * 1024 * 1024;
constexpr unsigned kMaxNwInflight = 2;
constexpr size_t kMaxInflightSends = 8;
constexpr size_t kMaxControlInflightSends = 16;
constexpr uint64_t kListenTimeoutSec = 2;
constexpr uint64_t kHandshakeTimeoutSec = 8;
constexpr uint64_t kReadSilenceTimeoutSec = 8;
constexpr uint64_t kSendTimeoutSec = 2;

using Digest = std::array<uint8_t, kDigestSize>;
using SteadyClock = std::chrono::steady_clock;

bool nonZero(const uint8_t *data) {
    static constexpr Digest empty{};
    return data && timingsafe_bcmp(data, empty.data(), empty.size()) != 0;
}

// Explicit, same-link IPv4 addresses only. No name resolution, wildcard,
// proxy endpoint, peer-to-peer path or address learned from an incoming peer.
bool localPair(uint32_t here, uint32_t there) {
    for (const auto &net : ur::login::networks()) {
        if (net.ip == here && net.contains(there)) return true;
    }
    return false;
}

bool endpointPairAllowed(uint32_t here, uint32_t there
#ifdef UR_DIRECT_TLS_TEST
                         , bool allowLoopback
#endif
) {
#ifdef UR_DIRECT_TLS_TEST
    if (allowLoopback) {
        constexpr uint32_t kLoopback = 0x7f000001u;
        return here == kLoopback && there == kLoopback;
    }
#endif
    return localPair(here, there);
}

nw_endpoint_t makeAddress(uint32_t ip, uint16_t port) {
    sockaddr_in endpoint{};
    endpoint.sin_family = AF_INET;
    endpoint.sin_len = sizeof(endpoint);
    endpoint.sin_addr.s_addr = htonl(ip);
    endpoint.sin_port = htons(port);
    return nw_endpoint_create_address(reinterpret_cast<const sockaddr *>(&endpoint));
}

bool endpointMatches(nw_endpoint_t endpoint, uint32_t ip, uint16_t port = 0) {
    if (!endpoint || nw_endpoint_get_type(endpoint) != nw_endpoint_type_address) return false;
    const auto *addr = reinterpret_cast<const sockaddr_in *>(nw_endpoint_get_address(endpoint));
    return addr && addr->sin_family == AF_INET && addr->sin_len >= sizeof(*addr) &&
           ntohl(addr->sin_addr.s_addr) == ip && (!port || ntohs(addr->sin_port) == port);
}

bool currentLeaf(SecCertificateRef leaf) {
    if (!leaf) return false;
    SecKeyRef key = SecCertificateCopyKey(leaf);
    if (!key) return false;
    NSDictionary *attrs = CFBridgingRelease(SecKeyCopyAttributes(key));
    CFRelease(key);
    if (![attrs[(__bridge id)kSecAttrKeyType] isEqual:(__bridge id)kSecAttrKeyTypeECSECPrimeRandom] ||
        [attrs[(__bridge id)kSecAttrKeySizeInBits] integerValue] != 256) {
        return false;
    }
    NSData *issuer = CFBridgingRelease(SecCertificateCopyNormalizedIssuerSequence(leaf));
    NSData *subject = CFBridgingRelease(SecCertificateCopyNormalizedSubjectSequence(leaf));
    if (!issuer.length || ![issuer isEqualToData:subject]) return false;
    NSArray *fields = @[(__bridge id)kSecOIDX509V1ValidityNotBefore,
                        (__bridge id)kSecOIDX509V1ValidityNotAfter];
    NSDictionary *values = CFBridgingRelease(SecCertificateCopyValues(leaf, (__bridge CFArrayRef)fields, nullptr));
    NSNumber *from = values[fields[0]][(__bridge id)kSecPropertyKeyValue];
    NSNumber *to = values[fields[1]][(__bridge id)kSecPropertyKeyValue];
    const auto now = CFAbsoluteTimeGetCurrent();
    return [from isKindOfClass:NSNumber.class] && [to isKindOfClass:NSNumber.class] &&
           std::isfinite(from.doubleValue) && std::isfinite(to.doubleValue) &&
           from.doubleValue <= now && now <= to.doubleValue;
}

bool pinMatches(SecCertificateRef leaf, const Digest &peer) {
    if (!leaf) return false;
    NSData *der = CFBridgingRelease(SecCertificateCopyData(leaf));
    Digest sha{};
    return der.length && der.length <= kMaxCertLen &&
           CC_SHA256(der.bytes, static_cast<CC_LONG>(der.length), sha.data()) &&
           timingsafe_bcmp(sha.data(), peer.data(), sha.size()) == 0;
}

bool peerMatches(sec_protocol_metadata_t metadata, const Digest &peer) {
    if (!metadata) return false;
    __block unsigned count = 0;
    __block bool accepted = false;
    const bool present = sec_protocol_metadata_access_peer_certificate_chain(metadata, ^(sec_certificate_t entry) {
        if (++count != 1 || !entry) return;
        SecCertificateRef leaf = sec_certificate_copy_ref(entry);
        accepted = pinMatches(leaf, peer) && currentLeaf(leaf);
        if (leaf) CFRelease(leaf);
    });
    return present && count == 1 && accepted;
}

bool keyMatchesCert(SecCertificateRef leaf, SecKeyRef priv) {
    SecKeyRef certPub = SecCertificateCopyKey(leaf);
    SecKeyRef privPub = SecKeyCopyPublicKey(priv);
    if (!certPub || !privPub) {
        if (certPub) CFRelease(certPub);
        if (privPub) CFRelease(privPub);
        return false;
    }
    NSData *a = CFBridgingRelease(SecKeyCopyExternalRepresentation(certPub, nullptr));
    NSData *b = CFBridgingRelease(SecKeyCopyExternalRepresentation(privPub, nullptr));
    CFRelease(certPub);
    CFRelease(privPub);
    return a.length == 65 && b.length == 65 && timingsafe_bcmp(a.bytes, b.bytes, 65) == 0;
}

sec_identity_t importIdentity(const uint8_t *cert, uint32_t length, const uint8_t *key, const Digest &peer) {
    NSData *der = [NSData dataWithBytes:cert length:length];
    SecCertificateRef leaf = SecCertificateCreateWithData(nullptr, (__bridge CFDataRef)der);
    if (!leaf) return nil;
    sec_identity_t result = nil;
    if (!pinMatches(leaf, peer) && currentLeaf(leaf)) {
        // SecIdentityCreate requires no Keychain entry. Immediately wipe our
        // mutable key copy after SecKeyCreateWithData completes.
        NSMutableData *raw = [NSMutableData dataWithLength:kRawKeyLen];
        memcpy(raw.mutableBytes, key, kRawKeyLen);
        NSDictionary *attrs = @{
            (__bridge id)kSecAttrKeyType: (__bridge id)kSecAttrKeyTypeECSECPrimeRandom,
            (__bridge id)kSecAttrKeyClass: (__bridge id)kSecAttrKeyClassPrivate
        };
        SecKeyRef priv = SecKeyCreateWithData((__bridge CFDataRef)raw, (__bridge CFDictionaryRef)attrs, nullptr);
        memset_s(raw.mutableBytes, raw.length, 0, raw.length);
        if (priv) {
            if (keyMatchesCert(leaf, priv)) {
                SecIdentityRef identity = SecIdentityCreate(nullptr, leaf, priv);
                if (identity) {
                    result = sec_identity_create(identity);
                    CFRelease(identity);
                }
            }
            CFRelease(priv);
        }
    }
    CFRelease(leaf);
    return result;
}

nw_parameters_t makeParameters(bool server, sec_identity_t identity, const Digest &peer,
                               dispatch_queue_t queue
#ifdef UR_DIRECT_TLS_TEST
                               , bool allowLoopback
#endif
) {
    __block bool configured = false;
    const Digest peerCopy = peer;
    auto configureTls = ^(nw_protocol_options_t options) {
        auto tls = nw_tls_copy_sec_protocol_options(options);
        if (!tls) return;
        sec_protocol_options_add_tls_application_protocol(tls, kDirectAlpn);
        sec_protocol_options_set_min_tls_protocol_version(tls, tls_protocol_version_TLSv13);
        sec_protocol_options_set_max_tls_protocol_version(tls, tls_protocol_version_TLSv13);
        sec_protocol_options_set_tls_resumption_enabled(tls, false);
        sec_protocol_options_set_tls_tickets_enabled(tls, false);
        sec_protocol_options_set_tls_false_start_enabled(tls, false);
        sec_protocol_options_set_local_identity(tls, identity);
        sec_protocol_options_set_peer_authentication_required(tls, true);
        if (!server) {
            sec_protocol_options_set_challenge_block(
                tls,
                ^(sec_protocol_metadata_t, sec_protocol_challenge_complete_t complete) {
                    complete(identity);
                },
                queue);
        }
        sec_protocol_options_set_verify_block(
            tls,
            ^(sec_protocol_metadata_t metadata, sec_trust_t, sec_protocol_verify_complete_t complete) {
                @autoreleasepool {
                    complete(peerMatches(metadata, peerCopy));
                }
            },
            queue);
        configured = true;
    };
    nw_parameters_t p = nw_parameters_create_secure_tcp(configureTls, ^(nw_protocol_options_t tcp) {
        nw_tcp_options_set_no_delay(tcp, true);
    });
    if (!p || !configured) return nil;
    nw_parameters_set_fast_open_enabled(p, false);
    // Explicitly disable peer-to-peer (AWDL) interface probing so Network.framework
    // stays strictly on infrastructure LAN Wi-Fi/Ethernet without triggering awdl0 scans.
    nw_parameters_set_include_peer_to_peer(p, false);
    // Network.framework maps interactive_video to Wi-Fi AC_VI (no responsive_av enum in SDK).
    nw_parameters_set_service_class(p, nw_service_class_interactive_video);
#ifdef UR_DIRECT_TLS_TEST
    if (!allowLoopback) nw_parameters_set_local_only(p, true);
#else
    nw_parameters_set_local_only(p, true);
#endif
    return p;
}

bool checkTransport(nw_connection_t c, const Digest &peer) {
    auto info = nw_connection_copy_protocol_metadata(c, nw_protocol_copy_tls_definition());
    if (!info || !nw_protocol_metadata_is_tls(info)) return false;
    auto tls = nw_tls_copy_sec_protocol_metadata(info);
    if (!tls) return false;
    if (sec_protocol_metadata_get_negotiated_tls_protocol_version(tls) != tls_protocol_version_TLSv13) return false;
    if (sec_protocol_metadata_get_early_data_accepted(tls)) return false;
    bool alpnMatch = false;
    if (@available(macOS 15.5, *)) {
        const char *protocol = sec_protocol_metadata_copy_negotiated_protocol(tls);
        if (protocol) {
            alpnMatch = strcmp(protocol, kDirectAlpn) == 0;
            free(const_cast<char *>(protocol));
        }
    } else {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
        const char *protocol = sec_protocol_metadata_get_negotiated_protocol(tls);
#pragma clang diagnostic pop
        alpnMatch = protocol && strcmp(protocol, kDirectAlpn) == 0;
    }
    return alpnMatch && peerMatches(tls, peer);
}

bool readClosed(bool complete, nw_content_context_t context) {
    return complete && (!context || nw_content_context_get_is_final(context));
}

// Each side proves the same authenticated control session in a distinct role.
// The control exporter itself is never transmitted.
Digest proofFor(const uint8_t *proof, bool server) {
    const uint8_t context[] = {'U', 'R', 'D', 'T', 1, uint8_t(server)};
    Digest value{};
    CCHmac(kCCHmacAlgSHA256, proof, kDigestSize, context, sizeof(context), value.data());
    return value;
}

size_t copyFromDispatchData(dispatch_data_t data, size_t offset, uint8_t *dst, size_t count) {
    __block size_t copied = 0;
    dispatch_data_apply(data, ^bool(dispatch_data_t, size_t regionOffset, const void *buffer, size_t regionSize) {
        const size_t regionEnd = regionOffset + regionSize;
        if (regionEnd <= offset) return true;
        const size_t start = regionOffset < offset ? (offset - regionOffset) : 0;
        const size_t avail = regionSize - start;
        const size_t take = std::min(avail, count - copied);
        memcpy(dst + copied, static_cast<const uint8_t *>(buffer) + start, take);
        copied += take;
        return copied < count;
    });
    return copied;
}

struct RecvChunk {
    dispatch_data_t data = nil;
    size_t offset = 0;
    size_t size = 0;
};

struct SendItem {
    dispatch_data_t data = nil;
    SendLane lane = SendLane::bulk;
};

dispatch_data_t makeDispatchDataCopy(const void *head, size_t headSize,
                                     const void *body, size_t bodySize) {
    const size_t total = headSize + bodySize;
    if (total == 0) return nil;
    uint8_t *buf = static_cast<uint8_t *>(std::malloc(total));
    if (!buf) return nil;
    if (headSize) std::memcpy(buf, head, headSize);
    if (bodySize) std::memcpy(buf + headSize, body, bodySize);
    dispatch_data_t data = dispatch_data_create(buf, total, nullptr, DISPATCH_DATA_DESTRUCTOR_FREE);
    if (!data) std::free(buf);
    return data;
}

dispatch_data_t makeDispatchDataOwned(std::vector<uint8_t> &&framed) {
    if (framed.empty()) return nil;
    auto *owned = new (std::nothrow) std::vector<uint8_t>(std::move(framed));
    if (!owned) return nil;
    dispatch_data_t data = dispatch_data_create(owned->data(), owned->size(), nullptr, ^{
        delete owned;
    });
    if (!data) delete owned;
    return data;
}

class DirectTlsImpl final : public DirectTls, public std::enable_shared_from_this<DirectTlsImpl> {
    dispatch_queue_t queue_ = nil;

    // Strict lock hierarchy: sendOrderMu_ -> mu_. Queue callbacks never lock sendOrderMu_.
    std::mutex sendOrderMu_;
    std::mutex mu_;
    std::condition_variable cv_;

    nw_listener_t listener_ = nil;
    nw_connection_t connection_ = nil;
    dispatch_source_t handshakeTimer_ = nil;

    bool opened_ = false;
    bool server_ = false;
    bool checking_ = false;
    bool listenDone_ = false;
    bool listenOk_ = false;
    bool handshakeComplete_ = false;
    bool closed_ = false;
    bool failed_ = false;
    bool eof_ = false;
    int failReason_ = 0;

    uint32_t localIPv4_ = 0;
    uint32_t remoteIPv4_ = 0;
    uint16_t port_ = 0;
#ifdef UR_DIRECT_TLS_TEST
    bool allowLoopback_ = false;
#endif
    SteadyClock::time_point handshakeDeadline_{};

    Digest peerPin_{};
    Digest sendProof_{};
    Digest expectedProof_{};
    Digest challenge_{};
    std::array<uint8_t, 2 * kDigestSize> handshakeBuf_{};
    uint32_t handshakeFilled_ = 0;
    uint32_t emptyReads_ = 0;

    std::deque<RecvChunk> recvQueue_;
    size_t recvQueuedBytes_ = 0;
    bool recvArmed_ = false;
    bool recvPaused_ = false;

    std::deque<SendItem> controlQueue_;
    std::deque<SendItem> audioQueue_;
    std::deque<SendItem> bulkQueue_;
    unsigned nwInflight_ = 0;
    unsigned nwInflightBulk_ = 0;
    unsigned nwInflightControl_ = 0;
    unsigned nwInflightAudio_ = 0;
    bool sendDrainScheduled_ = false;
    bool drainingOnQueue_ = false; // Accessed exclusively on serial queue_.

    size_t bulkInflightLocked() const noexcept {
        return bulkQueue_.size() + nwInflightBulk_;
    }

    size_t controlInflightLocked() const noexcept {
        return controlQueue_.size() + nwInflightControl_;
    }

    size_t audioInflightLocked() const noexcept {
        return audioQueue_.size() + nwInflightAudio_;
    }

    void drainSendsOnQueue() {
        if (drainingOnQueue_) return;
        drainingOnQueue_ = true;
        for (;;) {
            nw_connection_t c = nil;
            SendItem item{};
            {
                std::lock_guard<std::mutex> lock(mu_);
                sendDrainScheduled_ = false;
                if (closed_ || failed_ || !handshakeComplete_ || !connection_) break;
                if (nwInflight_ >= kMaxNwInflight) break;
                if (!controlQueue_.empty()) {
                    item = std::move(controlQueue_.front());
                    controlQueue_.pop_front();
                } else if (!audioQueue_.empty()) {
                    item = std::move(audioQueue_.front());
                    audioQueue_.pop_front();
                } else if (!bulkQueue_.empty()) {
                    item = std::move(bulkQueue_.front());
                    bulkQueue_.pop_front();
                } else {
                    break;
                }
                c = connection_;
                ++nwInflight_;
                switch (item.lane) {
                    case SendLane::control: ++nwInflightControl_; break;
                    case SendLane::audio:   ++nwInflightAudio_;   break;
                    case SendLane::bulk:    ++nwInflightBulk_;    break;
                }
            }
            std::weak_ptr<DirectTlsImpl> weak = shared_from_this();
            const SendLane lane = item.lane;
            nw_connection_send(c, item.data, NW_CONNECTION_DEFAULT_STREAM_CONTEXT, false, ^(nw_error_t error) {
                auto self = weak.lock();
                if (!self) return;
                bool shouldDrain = false;
                {
                    std::lock_guard<std::mutex> lock(self->mu_);
                    if (self->nwInflight_ > 0) --self->nwInflight_;
                    switch (lane) {
                        case SendLane::control:
                            if (self->nwInflightControl_ > 0) --self->nwInflightControl_;
                            break;
                        case SendLane::audio:
                            if (self->nwInflightAudio_ > 0) --self->nwInflightAudio_;
                            break;
                        case SendLane::bulk:
                            if (self->nwInflightBulk_ > 0) --self->nwInflightBulk_;
                            break;
                    }
                    shouldDrain = !error && !self->closed_ && !self->failed_ &&
                                  self->handshakeComplete_ && self->connection_ &&
                                  self->nwInflight_ < kMaxNwInflight &&
                                  (!self->controlQueue_.empty() || !self->audioQueue_.empty() ||
                                   !self->bulkQueue_.empty());
                }
                self->cv_.notify_all();
                if (error) {
                    self->fail(ioError);
                } else if (shouldDrain) {
                    self->drainSendsOnQueue();
                }
            });
        }
        drainingOnQueue_ = false;
    }

    void scheduleDrainIfNeeded(bool shouldSchedule) {
        if (!shouldSchedule) return;
        std::weak_ptr<DirectTlsImpl> weak = shared_from_this();
        dispatch_async(queue_, ^{
            if (auto self = weak.lock()) self->drainSendsOnQueue();
        });
    }

    void wipeSecretsLocked() {
        memset_s(sendProof_.data(), sendProof_.size(), 0, sendProof_.size());
        memset_s(expectedProof_.data(), expectedProof_.size(), 0, expectedProof_.size());
        memset_s(challenge_.data(), challenge_.size(), 0, challenge_.size());
        memset_s(handshakeBuf_.data(), handshakeBuf_.size(), 0, handshakeBuf_.size());
    }

    bool pathAllowed(nw_path_t path) const {
        return path &&
               endpointMatches(nw_path_copy_effective_local_endpoint(path), localIPv4_, server_ ? port_ : 0) &&
               endpointMatches(nw_path_copy_effective_remote_endpoint(path), remoteIPv4_, server_ ? 0 : port_) &&
               endpointPairAllowed(localIPv4_, remoteIPv4_
#ifdef UR_DIRECT_TLS_TEST
                                   , allowLoopback_
#endif
               );
    }

    bool terminalWaitingError(nw_error_t error) const {
        if (!error) return false;
        const auto domain = nw_error_get_error_domain(error);
        if (domain == nw_error_domain_tls) return true;
        if (domain == nw_error_domain_posix) {
            const int code = nw_error_get_error_code(error);
            return code == ECONNREFUSED || code == ECONNRESET || code == EPIPE ||
                   code == EHOSTUNREACH || code == ENETUNREACH;
        }
        return false;
    }

    void fail(int reason) {
        nw_listener_t l = nil;
        nw_connection_t c = nil;
        dispatch_source_t timer = nil;
        std::deque<RecvChunk> drained;
        std::deque<SendItem> drainedCtrl, drainedAudio, drainedBulk;
        {
            std::lock_guard<std::mutex> lock(mu_);
            if (closed_ || failed_) return;
            failed_ = true;
            if (!failReason_) failReason_ = reason ? reason : ioError;
            listenDone_ = true;
            l = listener_;
            listener_ = nil;
            c = connection_;
            connection_ = nil;
            timer = handshakeTimer_;
            handshakeTimer_ = nil;
            drained.swap(recvQueue_);
            drainedCtrl.swap(controlQueue_);
            drainedAudio.swap(audioQueue_);
            drainedBulk.swap(bulkQueue_);
            sendDrainScheduled_ = false;
            recvQueuedBytes_ = 0;
            recvArmed_ = false;
            recvPaused_ = false;
            wipeSecretsLocked();
        }
        cv_.notify_all();
        if (timer) dispatch_source_cancel(timer);
        if (l) nw_listener_cancel(l);
        if (c) nw_connection_force_cancel(c);
    }

    void armHandshakeTimer() {
        dispatch_source_t timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, queue_);
        if (!timer) {
            fail(ioError);
            return;
        }
        std::weak_ptr<DirectTlsImpl> weak = shared_from_this();
        dispatch_source_set_timer(timer, dispatch_time(DISPATCH_TIME_NOW, kHandshakeTimeoutSec * NSEC_PER_SEC),
                                  DISPATCH_TIME_FOREVER, 50 * NSEC_PER_MSEC);
        dispatch_source_set_event_handler(timer, ^{
            auto self = weak.lock();
            if (!self) return;
            bool timedOut = false;
            {
                std::lock_guard<std::mutex> lock(self->mu_);
                timedOut = !self->handshakeComplete_ && !self->closed_ && !self->failed_;
            }
            if (timedOut) self->fail(stalled);
        });
        {
            std::lock_guard<std::mutex> lock(mu_);
            if (closed_ || failed_ || handshakeComplete_) {
                dispatch_source_cancel(timer);
                return;
            }
            handshakeTimer_ = timer;
        }
        dispatch_resume(timer);
    }

    void bindConnection(nw_connection_t c) {
        nw_connection_set_queue(c, queue_);
        std::weak_ptr<DirectTlsImpl> weak = shared_from_this();
        nw_connection_set_path_changed_handler(c, ^(nw_path_t path) {
            auto self = weak.lock();
            if (!self) return;
            bool active = false;
            {
                std::lock_guard<std::mutex> lock(self->mu_);
                active = self->checking_ && self->connection_ == c && !self->closed_ && !self->failed_;
            }
            if (active && !self->pathAllowed(path)) self->fail(ioError);
        });
        nw_connection_set_state_changed_handler(c, ^(nw_connection_state_t state, nw_error_t error) {
            auto self = weak.lock();
            if (!self) return;
            bool isCurrent = false;
            bool alreadyChecking = false;
            {
                std::lock_guard<std::mutex> lock(self->mu_);
                isCurrent = (self->connection_ == c && !self->closed_ && !self->failed_);
                alreadyChecking = self->checking_;
                if (isCurrent && state == nw_connection_state_ready && !self->checking_) {
                    self->checking_ = true;
                }
            }
            if (!isCurrent) return;
            if (state == nw_connection_state_ready && !alreadyChecking) {
                if (!self->pathAllowed(nw_connection_copy_current_path(c)) ||
                    !checkTransport(c, self->peerPin_)) {
                    self->fail(ioError);
                    return;
                }
                if (self->server_) self->readHandshake(c, false);
                else self->sendProof(c);
            } else if (state == nw_connection_state_failed || state == nw_connection_state_cancelled ||
                       (state == nw_connection_state_waiting &&
                        (alreadyChecking || self->terminalWaitingError(error)))) {
                self->fail(ioError);
            }
        });
        {
            std::lock_guard<std::mutex> lock(mu_);
            if (closed_ || failed_ || connection_) {
                nw_connection_force_cancel(c);
                return;
            }
            connection_ = c;
        }
        nw_connection_start(c);
    }

    void sendProof(nw_connection_t c) {
        std::array<uint8_t, 2 * kDigestSize> bytes{};
        size_t sendLen = kDigestSize;
        bool randomFailed = false;
        {
            std::lock_guard<std::mutex> lock(mu_);
            if (closed_ || failed_ || connection_ != c) return;
            memcpy(bytes.data(), sendProof_.data(), kDigestSize);
            memset_s(sendProof_.data(), kDigestSize, 0, kDigestSize);
            if (server_) {
                if (SecRandomCopyBytes(kSecRandomDefault, kDigestSize, challenge_.data()) != errSecSuccess) {
                    memset_s(bytes.data(), bytes.size(), 0, bytes.size());
                    randomFailed = true;
                } else {
                    memcpy(bytes.data() + kDigestSize, challenge_.data(), kDigestSize);
                    sendLen = bytes.size();
                }
            }
        }
        if (randomFailed) {
            fail(ioError);
            return;
        }
        dispatch_data_t data = dispatch_data_create(bytes.data(), sendLen, queue_, DISPATCH_DATA_DESTRUCTOR_DEFAULT);
        memset_s(bytes.data(), bytes.size(), 0, bytes.size());
        if (!data) {
            fail(ioError);
            return;
        }
        std::weak_ptr<DirectTlsImpl> weak = shared_from_this();
        nw_connection_send(c, data, NW_CONNECTION_DEFAULT_STREAM_CONTEXT, false, ^(nw_error_t error) {
            auto self = weak.lock();
            if (!self) return;
            if (error) {
                self->fail(ioError);
                return;
            }
            self->readHandshake(c, self->server_);
        });
    }

    void readHandshake(nw_connection_t c, bool echoPhase) {
        const uint32_t target = (server_ || echoPhase) ? kDigestSize : 2 * kDigestSize;
        uint32_t remaining = 0;
        {
            std::lock_guard<std::mutex> lock(mu_);
            if (closed_ || failed_ || connection_ != c || handshakeFilled_ >= target) return;
            remaining = target - handshakeFilled_;
        }
        std::weak_ptr<DirectTlsImpl> weak = shared_from_this();
        nw_connection_receive(c, 1, remaining, ^(dispatch_data_t data, nw_content_context_t context,
                                                 bool complete, nw_error_t error) {
            auto self = weak.lock();
            if (!self) return;
            if (error) {
                self->fail(ioError);
                return;
            }
            const size_t n = data ? dispatch_data_get_size(data) : 0;
            if (n > remaining) {
                self->fail(ioError);
                return;
            }
            if (readClosed(complete, context)) {
                self->fail(ioError);
                return;
            }
            if (n == 0) {
                if (++self->emptyReads_ > 8) {
                    self->fail(ioError);
                    return;
                }
                self->readHandshake(c, echoPhase);
                return;
            }
            self->emptyReads_ = 0;

            bool completePhase = false;
            bool valid = false;
            bool isServer = false;
            bool overflow = false;
            std::array<uint8_t, kDigestSize> echoBytes{};
            {
                std::lock_guard<std::mutex> lock(self->mu_);
                if (self->closed_ || self->failed_ || self->connection_ != c) return;
                if (self->handshakeFilled_ + n > target) {
                    overflow = true;
                } else {
                    copyFromDispatchData(data, 0, self->handshakeBuf_.data() + self->handshakeFilled_, n);
                    self->handshakeFilled_ += static_cast<uint32_t>(n);
                    if (self->handshakeFilled_ == target) {
                        completePhase = true;
                        isServer = self->server_;
                        Digest &expected = echoPhase ? self->challenge_ : self->expectedProof_;
                        valid = timingsafe_bcmp(self->handshakeBuf_.data(), expected.data(), kDigestSize) == 0;
                        memset_s(expected.data(), kDigestSize, 0, kDigestSize);
                        if (valid && !isServer && !echoPhase) {
                            memcpy(echoBytes.data(), self->handshakeBuf_.data() + kDigestSize, kDigestSize);
                        }
                        self->handshakeFilled_ = 0;
                        memset_s(self->handshakeBuf_.data(), self->handshakeBuf_.size(), 0, self->handshakeBuf_.size());
                    }
                }
            }
            if (overflow) {
                self->fail(ioError);
                return;
            }
            if (!completePhase) {
                self->readHandshake(c, echoPhase);
                return;
            }
            if (!valid) {
                memset_s(echoBytes.data(), echoBytes.size(), 0, echoBytes.size());
                self->fail(ioError);
                return;
            }
            if (echoPhase) {
                self->activateMedia(c);
                return;
            }
            if (isServer) {
                self->sendProof(c);
                return;
            }
            dispatch_data_t echoData =
                dispatch_data_create(echoBytes.data(), kDigestSize, self->queue_, DISPATCH_DATA_DESTRUCTOR_DEFAULT);
            memset_s(echoBytes.data(), echoBytes.size(), 0, echoBytes.size());
            if (!echoData) {
                self->fail(ioError);
                return;
            }
            nw_connection_send(c, echoData, NW_CONNECTION_DEFAULT_STREAM_CONTEXT, false, ^(nw_error_t sendErr) {
                auto client = weak.lock();
                if (!client) return;
                if (sendErr) {
                    client->fail(ioError);
                    return;
                }
                client->activateMedia(c);
            });
        });
    }

    void activateMedia(nw_connection_t c) {
        nw_listener_t l = nil;
        dispatch_source_t timer = nil;
        {
            std::lock_guard<std::mutex> lock(mu_);
            if (closed_ || failed_ || connection_ != c || handshakeComplete_) return;
            handshakeComplete_ = true;
            recvArmed_ = true;
            recvPaused_ = false;
            l = listener_;
            listener_ = nil;
            timer = handshakeTimer_;
            handshakeTimer_ = nil;
            wipeSecretsLocked();
        }
        cv_.notify_all();
        if (timer) dispatch_source_cancel(timer);
        if (l) nw_listener_cancel(l);
        receiveLoop(c);
    }

    void receiveLoop(nw_connection_t c) {
        std::weak_ptr<DirectTlsImpl> weak = shared_from_this();
        nw_connection_receive(c, 1, kRecvChunkSize,
                              ^(dispatch_data_t data, nw_content_context_t context, bool complete, nw_error_t error) {
            auto self = weak.lock();
            if (!self) return;
            if (error) {
                self->fail(ioError);
                return;
            }
            const bool streamClosed = readClosed(complete, context);
            const size_t n = data ? dispatch_data_get_size(data) : 0;
            if (n == 0) {
                if (streamClosed) {
                    {
                        std::lock_guard<std::mutex> lock(self->mu_);
                        if (self->closed_ || self->failed_ || self->connection_ != c) return;
                        self->eof_ = true;
                        self->recvArmed_ = false;
                        self->recvPaused_ = false;
                    }
                    self->cv_.notify_all();
                    return;
                }
                if (++self->emptyReads_ > 8) {
                    self->fail(ioError);
                    return;
                }
                bool keepGoing = false;
                {
                    std::lock_guard<std::mutex> lock(self->mu_);
                    keepGoing = !self->closed_ && !self->failed_ && self->connection_ == c;
                }
                if (keepGoing) self->receiveLoop(c);
                return;
            }
            self->emptyReads_ = 0;

            bool rearm = false;
            {
                std::lock_guard<std::mutex> lock(self->mu_);
                if (self->closed_ || self->failed_ || self->connection_ != c) return;
                self->recvQueue_.push_back(RecvChunk{data, 0, n});
                self->recvQueuedBytes_ += n;
                if (streamClosed) {
                    self->eof_ = true;
                    self->recvArmed_ = false;
                    self->recvPaused_ = false;
                } else if (self->recvQueuedBytes_ >= kRecvHighWater) {
                    self->recvArmed_ = false;
                    self->recvPaused_ = true;
                } else {
                    rearm = true;
                }
            }
            self->cv_.notify_all();
            if (rearm) self->receiveLoop(c);
        });
    }

    void resumeReceiveOnQueue() {
        nw_connection_t c = nil;
        {
            std::lock_guard<std::mutex> lock(mu_);
            if (closed_ || failed_ || eof_ || !connection_ || !handshakeComplete_ || !recvArmed_) return;
            c = connection_;
        }
        receiveLoop(c);
    }

    bool validateAndInit(bool server, const DirectTlsConfig &cfg, sec_identity_t *outIdentity,
                         nw_parameters_t *outParams) {
        if ((server ? cfg.port != 0 : cfg.port < 1024) ||
            !cfg.certDer || !cfg.certLen || cfg.certLen > kMaxCertLen ||
            !cfg.rawKey || cfg.rawKeyLen != kRawKeyLen || cfg.rawKey[0] != 0x04 ||
            !nonZero(cfg.peerPin) || !nonZero(cfg.proof)) {
            return false;
        }
#ifdef UR_DIRECT_TLS_TEST
        const bool loopback = cfg.allowLoopback;
        if (!endpointPairAllowed(cfg.localIPv4, cfg.remoteIPv4, loopback)) return false;
#else
        if (!endpointPairAllowed(cfg.localIPv4, cfg.remoteIPv4)) return false;
#endif
        {
            std::lock_guard<std::mutex> lock(mu_);
            if (opened_ || closed_ || failed_) return false;
            opened_ = true;
            server_ = server;
            localIPv4_ = cfg.localIPv4;
            remoteIPv4_ = cfg.remoteIPv4;
            port_ = cfg.port;
#ifdef UR_DIRECT_TLS_TEST
            allowLoopback_ = loopback;
#endif
            memcpy(peerPin_.data(), cfg.peerPin, kDigestSize);
            sendProof_ = proofFor(cfg.proof, server);
            expectedProof_ = proofFor(cfg.proof, !server);
            handshakeDeadline_ = SteadyClock::now() + std::chrono::seconds(kHandshakeTimeoutSec);
        }

        auto identity = importIdentity(cfg.certDer, cfg.certLen, cfg.rawKey, peerPin_);
        if (!identity) {
            stop(ioError);
            return false;
        }
        auto params = makeParameters(server, identity, peerPin_, queue_
#ifdef UR_DIRECT_TLS_TEST
                                     , loopback
#endif
        );
        auto here = makeAddress(cfg.localIPv4, 0);
        if (!params || !here) {
            stop(ioError);
            return false;
        }
        nw_parameters_set_local_endpoint(params, here);
        *outIdentity = identity;
        *outParams = params;
        return true;
    }

public:
    DirectTlsImpl() {
        auto attr = dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL, QOS_CLASS_USER_INTERACTIVE, 0);
        queue_ = dispatch_queue_create(
            "local.uniremote.direct.tls",
            dispatch_queue_attr_make_with_autorelease_frequency(attr, DISPATCH_AUTORELEASE_FREQUENCY_WORK_ITEM));
    }

    ~DirectTlsImpl() override {
        stop(stopped);
        std::lock_guard<std::mutex> lock(mu_);
        wipeSecretsLocked();
    }

    bool openServer(const DirectTlsConfig &cfg, uint16_t *boundPort) override {
        if (!boundPort) return false;
        *boundPort = 0;
        @autoreleasepool {
            sec_identity_t identity = nil;
            nw_parameters_t params = nil;
            if (!validateAndInit(true, cfg, &identity, &params)) return false;

            nw_listener_t l = nw_listener_create(params);
            if (!l) {
                stop(ioError);
                return false;
            }
            {
                std::lock_guard<std::mutex> lock(mu_);
                if (closed_ || failed_) {
                    nw_listener_cancel(l);
                    return false;
                }
                listener_ = l;
            }

            std::weak_ptr<DirectTlsImpl> weak = shared_from_this();
            nw_listener_set_queue(l, queue_);
            nw_listener_set_new_connection_limit(l, 4);
            nw_listener_set_state_changed_handler(l, ^(nw_listener_state_t state, nw_error_t) {
                auto self = weak.lock();
                if (!self) return;
                bool notify = false;
                bool shouldFail = false;
                {
                    std::lock_guard<std::mutex> lock(self->mu_);
                    if (self->listener_ != l || self->closed_ || self->failed_) return;
                    if (state == nw_listener_state_ready && !self->listenDone_) {
                        const uint16_t actual = nw_listener_get_port(l);
                        if (actual >= 1024) {
                            self->port_ = actual;
                            self->listenOk_ = true;
                            self->listenDone_ = true;
                            notify = true;
                        } else {
                            self->listenOk_ = false;
                            self->listenDone_ = true;
                            shouldFail = true;
                        }
                    } else if (state == nw_listener_state_failed || state == nw_listener_state_cancelled) {
                        if (!self->listenDone_) {
                            self->listenOk_ = false;
                            self->listenDone_ = true;
                        }
                        if (!self->handshakeComplete_ && !self->connection_) shouldFail = true;
                        notify = true;
                    }
                }
                if (shouldFail) self->fail(ioError);
                else if (notify) self->cv_.notify_all();
            });
            nw_listener_set_new_connection_handler(l, ^(nw_connection_t c) {
                auto self = weak.lock();
                if (!self) {
                    nw_connection_cancel(c);
                    return;
                }
                bool accept = false;
                {
                    std::lock_guard<std::mutex> lock(self->mu_);
                    accept = (self->listener_ == l && !self->closed_ && !self->failed_ && !self->connection_ &&
                              endpointMatches(nw_connection_copy_endpoint(c), self->remoteIPv4_));
                }
                if (!accept) {
                    nw_connection_cancel(c);
                    return;
                }
                nw_listener_set_new_connection_limit(l, 0);
                self->bindConnection(c);
            });
            nw_listener_start(l);

            bool ok = false;
            uint16_t actualPort = 0;
            {
                std::unique_lock<std::mutex> lock(mu_);
                const auto deadline = SteadyClock::now() + std::chrono::seconds(kListenTimeoutSec);
                cv_.wait_until(lock, deadline, [&] { return listenDone_ || closed_ || failed_; });
                ok = listenOk_ && !closed_ && !failed_ && port_ >= 1024;
                actualPort = port_;
            }
            if (!ok) {
                stop(ioError);
                return false;
            }
            *boundPort = actualPort;
            armHandshakeTimer();
            return true;
        }
    }

    bool openClient(const DirectTlsConfig &cfg) override {
        @autoreleasepool {
            sec_identity_t identity = nil;
            nw_parameters_t params = nil;
            if (!validateAndInit(false, cfg, &identity, &params)) return false;

            auto there = makeAddress(cfg.remoteIPv4, cfg.port);
            if (!there) {
                stop(ioError);
                return false;
            }
            nw_connection_t c = nw_connection_create(there, params);
            if (!c) {
                stop(ioError);
                return false;
            }
            bindConnection(c);
            armHandshakeTimer();
            return true;
        }
    }

    bool read(void *dst, size_t len, int *errorReason) override {
        if (errorReason) *errorReason = ioError;
        if (len == 0) {
            std::lock_guard<std::mutex> lock(mu_);
            return !closed_ && !failed_;
        }
        if (!dst) return false;

        uint8_t *out = static_cast<uint8_t *>(dst);
        size_t remaining = len;
        std::unique_lock<std::mutex> lock(mu_);

        if (!handshakeComplete_) {
            cv_.wait_until(lock, handshakeDeadline_, [&] {
                return handshakeComplete_ || closed_ || failed_;
            });
            if (closed_ || failed_) {
                if (errorReason) *errorReason = failReason_ ? failReason_ : ioError;
                return false;
            }
            if (!handshakeComplete_) {
                if (errorReason) *errorReason = stalled;
                lock.unlock();
                stop(stalled);
                return false;
            }
        }

        while (remaining > 0) {
            if (closed_ || failed_) {
                if (errorReason) *errorReason = failReason_ ? failReason_ : ioError;
                return false;
            }
            if (recvQueue_.empty()) {
                if (eof_) {
                    if (errorReason) *errorReason = ioError;
                    return false;
                }
                const auto deadline = SteadyClock::now() + std::chrono::seconds(kReadSilenceTimeoutSec);
                const bool woke = cv_.wait_until(lock, deadline, [&] {
                    return !recvQueue_.empty() || closed_ || failed_ || eof_;
                });
                if (closed_ || failed_) {
                    if (errorReason) *errorReason = failReason_ ? failReason_ : ioError;
                    return false;
                }
                if (!woke && recvQueue_.empty() && !eof_) {
                    if (errorReason) *errorReason = stalled;
                    lock.unlock();
                    stop(stalled);
                    return false;
                }
                if (recvQueue_.empty() && eof_) {
                    if (errorReason) *errorReason = ioError;
                    return false;
                }
            }

            std::vector<dispatch_data_t> released;
            while (remaining > 0 && !recvQueue_.empty()) {
                auto &front = recvQueue_.front();
                const size_t avail = front.size - front.offset;
                const size_t take = std::min(avail, remaining);
                copyFromDispatchData(front.data, front.offset, out, take);
                front.offset += take;
                recvQueuedBytes_ -= take;
                out += take;
                remaining -= take;
                if (front.offset == front.size) {
                    released.push_back(front.data);
                    recvQueue_.pop_front();
                }
            }

            bool needResume = false;
            if (recvPaused_ && !eof_ && !closed_ && !failed_ && recvQueuedBytes_ < kRecvLowWater) {
                recvPaused_ = false;
                recvArmed_ = true;
                needResume = true;
            }

            if (needResume || !released.empty()) {
                lock.unlock();
                released.clear();
                if (needResume) {
                    std::weak_ptr<DirectTlsImpl> weak = shared_from_this();
                    dispatch_async(queue_, ^{
                        if (auto self = weak.lock()) self->resumeReceiveOnQueue();
                    });
                }
                if (remaining > 0) lock.lock();
            }
        }
        return true;
    }

    bool enqueueBlocking(dispatch_data_t data, SendLane lane) {
        const bool isControl = (lane == SendLane::control);
        std::unique_lock<std::mutex> orderLock(sendOrderMu_, std::defer_lock);
        if (!isControl) {
            orderLock.lock();
        }
        bool shouldSchedule = false;
        {
            std::unique_lock<std::mutex> lock(mu_);
            if (!handshakeComplete_) {
                cv_.wait_until(lock, handshakeDeadline_, [&] {
                    return handshakeComplete_ || closed_ || failed_;
                });
                if (closed_ || failed_) return false;
                if (!handshakeComplete_) {
                    lock.unlock();
                    if (orderLock.owns_lock()) orderLock.unlock();
                    stop(stalled);
                    return false;
                }
            }
            if (!data) return !closed_ && !failed_;
            const size_t limit = isControl ? kMaxControlInflightSends : kMaxInflightSends;
            auto laneCount = [&]() noexcept {
                return isControl ? controlInflightLocked() : bulkInflightLocked();
            };
            if (laneCount() >= limit) {
                const auto deadline = SteadyClock::now() + std::chrono::seconds(kSendTimeoutSec);
                cv_.wait_until(lock, deadline, [&] {
                    return laneCount() < limit || closed_ || failed_;
                });
                if (closed_ || failed_) return false;
                if (laneCount() >= limit) {
                    lock.unlock();
                    if (orderLock.owns_lock()) orderLock.unlock();
                    stop(ioError);
                    return false;
                }
            }
            if (closed_ || failed_ || !connection_) return false;
            if (isControl) {
                controlQueue_.push_back(SendItem{data, SendLane::control});
            } else {
                bulkQueue_.push_back(SendItem{data, SendLane::bulk});
            }
            if (!sendDrainScheduled_ && nwInflight_ < kMaxNwInflight) {
                sendDrainScheduled_ = true;
                shouldSchedule = true;
            }
        }
        scheduleDrainIfNeeded(shouldSchedule);
        return true;
    }

    bool send(const void *hdr, size_t hdrLen, const uint8_t *payload, size_t payloadLen) override {
        if ((hdrLen && !hdr) || (payloadLen && !payload)) return false;
        const size_t total = hdrLen + payloadLen;
        if (total < hdrLen) return false;
        dispatch_data_t data = nil;
        if (total > 0) {
            data = makeDispatchDataCopy(hdr, hdrLen, payload, payloadLen);
            if (!data) return false;
        }
        return enqueueBlocking(data, SendLane::bulk);
    }

    bool sendOwned(std::vector<uint8_t> &&framed, bool priority = false) override {
        dispatch_data_t data = nil;
        if (!framed.empty()) {
            data = makeDispatchDataOwned(std::move(framed));
            if (!data) return false;
        }
        return enqueueBlocking(data, priority ? SendLane::control : SendLane::bulk);
    }

    AudioSendResult trySendAudio(const void *head, size_t headSize,
                                 const void *body, size_t bodySize) override {
        if ((headSize && !head) || (bodySize && !body)) return AudioSendResult::dropped;
        const size_t total = headSize + bodySize;
        if (total < headSize || total == 0) return AudioSendResult::dropped;

        // Non-blocking fast check before allocating so congestion drops perform zero mallocs.
        {
            std::lock_guard<std::mutex> lock(mu_);
            if (closed_ || failed_ || !connection_) return AudioSendResult::closed;
            if (!handshakeComplete_) return AudioSendResult::dropped;
            if (audioInflightLocked() >= direct_tls::maxQueuedAudio) return AudioSendResult::dropped;
        }

        dispatch_data_t data = makeDispatchDataCopy(head, headSize, body, bodySize);
        if (!data) return AudioSendResult::dropped;

        bool shouldSchedule = false;
        {
            std::lock_guard<std::mutex> lock(mu_);
            if (closed_ || failed_ || !connection_) return AudioSendResult::closed;
            if (!handshakeComplete_) return AudioSendResult::dropped;
            if (audioInflightLocked() >= direct_tls::maxQueuedAudio) return AudioSendResult::dropped;
            audioQueue_.push_back(SendItem{data, SendLane::audio});
            if (!sendDrainScheduled_ && nwInflight_ < kMaxNwInflight) {
                sendDrainScheduled_ = true;
                shouldSchedule = true;
            }
        }
        scheduleDrainIfNeeded(shouldSchedule);
        return AudioSendResult::sent;
    }

    AudioSendResult trySendAudioOwned(std::vector<uint8_t> &&framed) override {
        if (framed.empty()) return AudioSendResult::dropped;
        {
            std::lock_guard<std::mutex> lock(mu_);
            if (closed_ || failed_ || !connection_) return AudioSendResult::closed;
            if (!handshakeComplete_) return AudioSendResult::dropped;
            if (audioInflightLocked() >= direct_tls::maxQueuedAudio) return AudioSendResult::dropped;
        }
        dispatch_data_t data = makeDispatchDataOwned(std::move(framed));
        if (!data) return AudioSendResult::dropped;

        bool shouldSchedule = false;
        {
            std::lock_guard<std::mutex> lock(mu_);
            if (closed_ || failed_ || !connection_) return AudioSendResult::closed;
            if (!handshakeComplete_) return AudioSendResult::dropped;
            if (audioInflightLocked() >= direct_tls::maxQueuedAudio) return AudioSendResult::dropped;
            audioQueue_.push_back(SendItem{data, SendLane::audio});
            if (!sendDrainScheduled_ && nwInflight_ < kMaxNwInflight) {
                sendDrainScheduled_ = true;
                shouldSchedule = true;
            }
        }
        scheduleDrainIfNeeded(shouldSchedule);
        return AudioSendResult::sent;
    }

    void stop(int reason) override {
        nw_listener_t l = nil;
        nw_connection_t c = nil;
        dispatch_source_t timer = nil;
        std::deque<RecvChunk> drained;
        std::deque<SendItem> drainedCtrl, drainedAudio, drainedBulk;
        {
            std::lock_guard<std::mutex> lock(mu_);
            if (closed_) return;
            closed_ = true;
            if (!failReason_) failReason_ = reason ? reason : stopped;
            listenDone_ = true;
            l = listener_;
            listener_ = nil;
            c = connection_;
            connection_ = nil;
            timer = handshakeTimer_;
            handshakeTimer_ = nil;
            drained.swap(recvQueue_);
            drainedCtrl.swap(controlQueue_);
            drainedAudio.swap(audioQueue_);
            drainedBulk.swap(bulkQueue_);
            sendDrainScheduled_ = false;
            recvQueuedBytes_ = 0;
            recvArmed_ = false;
            recvPaused_ = false;
            wipeSecretsLocked();
        }
        cv_.notify_all();
        if (timer) dispatch_source_cancel(timer);
        if (l) nw_listener_cancel(l);
        if (c) nw_connection_force_cancel(c);
    }
};

} // namespace

std::shared_ptr<DirectTls> DirectTls::create() {
    return std::make_shared<DirectTlsImpl>();
}

bool Channel::openDirectHost(const DirectTlsConfig &cfg, uint16_t *boundPort) {
    if (fd >= 0 || direct || status() != waiting || !boundPort || !directEligible()) return false;
    auto tls = DirectTls::create();
    if (!tls || !tls->openServer(cfg, boundPort)) return false;
    direct = std::move(tls);
    return true;
}

bool Channel::openDirectViewer(const DirectTlsConfig &cfg) {
    if (fd >= 0 || direct || status() != waiting || !directEligible()) return false;
    auto tls = DirectTls::create();
    if (!tls || !tls->openClient(cfg)) return false;
    direct = std::move(tls);
    return true;
}

} // namespace ur
#endif
