#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <winsock2.h>
#include <ws2tcpip.h>
#include <mstcpip.h>
#include <windows.h>

// Guard against Win32 macro collisions with BoringSSL X509 headers.
#ifdef X509_NAME
#undef X509_NAME
#endif
#ifdef X509_EXTENSIONS
#undef X509_EXTENSIONS
#endif
#ifdef X509_CERT_PAIR
#undef X509_CERT_PAIR
#endif
#ifdef PKCS7_ISSUER_AND_SERIAL
#undef PKCS7_ISSUER_AND_SERIAL
#endif
#ifdef OCSP_REQUEST
#undef OCSP_REQUEST
#endif
#ifdef OCSP_RESPONSE
#undef OCSP_RESPONSE
#endif

#include <openssl/bio.h>
#include <openssl/bn.h>
#include <openssl/crypto.h>
#include <openssl/ec.h>
#include <openssl/evp.h>
#include <openssl/hmac.h>
#include <openssl/mem.h>
#include <openssl/nid.h>
#include <openssl/pool.h>
#include <openssl/rand.h>
#include <openssl/sha.h>
#include <openssl/ssl.h>
#include <openssl/x509.h>

#include "DirectTlsWin.hpp"
#include "LocalNetworkWin.hpp"

#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstring>
#include <deque>
#include <mutex>
#include <thread>
#include <vector>

namespace ur {
namespace {

constexpr size_t kDigestSize = direct_tls::digestSize;
constexpr uint32_t kMaxCertLen = direct_tls::maxCertLen;
constexpr uint32_t kRawKeyLen = direct_tls::rawKeyLen;
constexpr size_t kRecvChunkSize = 256 * 1024;
constexpr size_t kRecvRingInitialCapacity = 64 * 1024;
constexpr size_t kRecvHighWater = 2 * 1024 * 1024;
constexpr size_t kRecvLowWater = 1 * 1024 * 1024;
constexpr size_t kMaxInflightSends = 8;
constexpr size_t kMaxPriorityInflightSends = kMaxInflightSends + 8;

using Digest = std::array<uint8_t, kDigestSize>;
using SteadyClock = std::chrono::steady_clock;

bool ensureWinsock() {
    static const bool ok = []() {
        WSADATA wsa{};
        return WSAStartup(MAKEWORD(2, 2), &wsa) == 0;
    }();
    return ok;
}

int sslExDataIndex() {
    static const int idx = SSL_get_ex_new_index(0, nullptr, nullptr, nullptr, nullptr);
    return idx;
}

bool nonZero(const uint8_t *data) noexcept {
    static constexpr Digest empty{};
    return data && CRYPTO_memcmp(data, empty.data(), empty.size()) != 0;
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
    return win::isSameLocalSubnet(here, there);
}

// Byte-for-byte identical to native/mac/DirectTls.mm::proofFor.
Digest proofFor(const uint8_t *proof, bool server) {
    const uint8_t context[] = {
        direct_tls::proofPrefix[0], direct_tls::proofPrefix[1],
        direct_tls::proofPrefix[2], direct_tls::proofPrefix[3],
        direct_tls::proofPrefix[4], static_cast<uint8_t>(server ? 1 : 0)
    };
    Digest out{};
    unsigned int outLen = 0;
    HMAC(EVP_sha256(), proof, static_cast<int>(kDigestSize),
         context, sizeof(context), out.data(), &outLen);
    return out;
}

bool currentLeaf(X509 *leaf) {
    if (!leaf) return false;

    EVP_PKEY *pub = X509_get0_pubkey(leaf);
    if (!pub || EVP_PKEY_id(pub) != EVP_PKEY_EC) return false;
    const EC_KEY *ec = EVP_PKEY_get0_EC_KEY(pub);
    if (!ec) return false;
    const EC_GROUP *grp = EC_KEY_get0_group(ec);
    if (!grp || EC_GROUP_get_curve_name(grp) != NID_X9_62_prime256v1) return false;

    X509_NAME *issuer = X509_get_issuer_name(leaf);
    X509_NAME *subject = X509_get_subject_name(leaf);
    if (!issuer || !subject || X509_NAME_entry_count(issuer) <= 0 ||
        X509_NAME_cmp(issuer, subject) != 0) {
        return false;
    }

    const ASN1_TIME *notBefore = X509_get0_notBefore(leaf);
    const ASN1_TIME *notAfter = X509_get0_notAfter(leaf);
    if (!notBefore || !notAfter) return false;
    // X509_cmp_current_time returns -1 if <= now, +1 if > now, 0 on error.
    if (X509_cmp_current_time(notBefore) >= 0) return false;
    if (X509_cmp_current_time(notAfter) <= 0) return false;
    return true;
}

bool derPinMatches(const uint8_t *der, size_t derLen, const Digest &pin) {
    if (!der || derLen == 0 || derLen > kMaxCertLen) return false;
    Digest sha{};
    SHA256(der, derLen, sha.data());
    return CRYPTO_memcmp(sha.data(), pin.data(), sha.size()) == 0;
}

bool verifyPeerChain(SSL *ssl, const Digest &expectedPin) {
    if (!ssl) return false;
    const STACK_OF(CRYPTO_BUFFER) *chain = SSL_get0_peer_certificates(ssl);
    if (!chain || sk_CRYPTO_BUFFER_num(chain) != 1) return false;

    const CRYPTO_BUFFER *leafBuf = sk_CRYPTO_BUFFER_value(chain, 0);
    if (!leafBuf) return false;
    const uint8_t *der = CRYPTO_BUFFER_data(leafBuf);
    const size_t derLen = CRYPTO_BUFFER_len(leafBuf);
    if (!derPinMatches(der, derLen, expectedPin)) return false;

    const uint8_t *p = der;
    X509 *leaf = d2i_X509(nullptr, &p, static_cast<long>(derLen));
    if (!leaf) return false;
    const bool ok = (p == der + derLen) && currentLeaf(leaf);
    X509_free(leaf);
    return ok;
}

int alpnSelectCb(SSL *, const uint8_t **out, uint8_t *outLen,
                 const uint8_t *in, unsigned int inLen, void *) {
    const size_t wantLen = std::strlen(direct_tls::alpn);
    const uint8_t *p = in;
    const uint8_t *end = in + inLen;
    while (p < end) {
        const uint8_t protoLen = *p++;
        if (static_cast<size_t>(end - p) < protoLen) return SSL_TLSEXT_ERR_ALERT_FATAL;
        if (protoLen == wantLen && std::memcmp(p, direct_tls::alpn, wantLen) == 0) {
            *out = p;
            *outLen = protoLen;
            return SSL_TLSEXT_ERR_OK;
        }
        p += protoLen;
    }
    return SSL_TLSEXT_ERR_ALERT_FATAL;
}

// Outgoing packets are dispatched strictly in lane priority order:
// SendLane::control -> SendLane::audio -> SendLane::bulk.
// Active packet transmission (activeBuf/activeOffset) completes atomically
// before popping the next lane so packets never interleave mid-frame.

// Contiguous power-of-two circular byte ring buffer. Eliminates per-read heap
// allocations for high-frequency 72B ACK/Ping traffic while growing cleanly up
// to kRecvHighWater if a viewer/test receives large bursts.
class ByteRingBuffer final {
public:
    size_t size() const noexcept { return size_; }
    bool empty() const noexcept { return size_ == 0; }

    void release() noexcept {
        buf_.clear();
        buf_.shrink_to_fit();
        head_ = 0;
        size_ = 0;
    }

    void push(const uint8_t *src, size_t n) {
        if (n == 0) return;
        ensureSpace(n);
        const size_t cap = buf_.size();
        const size_t mask = cap - 1;
        const size_t tail = (head_ + size_) & mask;
        const size_t first = (std::min)(n, cap - tail);
        std::memcpy(buf_.data() + tail, src, first);
        if (n > first) {
            std::memcpy(buf_.data(), src + first, n - first);
        }
        size_ += n;
    }

    size_t pop(uint8_t *dst, size_t maxBytes) noexcept {
        const size_t take = (std::min)(maxBytes, size_);
        if (take == 0) return 0;
        const size_t cap = buf_.size();
        const size_t mask = cap - 1;
        const size_t first = (std::min)(take, cap - head_);
        std::memcpy(dst, buf_.data() + head_, first);
        if (take > first) {
            std::memcpy(dst + first, buf_.data(), take - first);
        }
        head_ = (head_ + take) & mask;
        size_ -= take;
        if (size_ == 0) head_ = 0;
        return take;
    }

private:
    void ensureSpace(size_t add) {
        const size_t needed = size_ + add;
        if (needed <= buf_.size()) return;
        size_t nextCap = buf_.empty() ? kRecvRingInitialCapacity : buf_.size();
        while (nextCap < needed && nextCap <= (SIZE_MAX >> 1)) {
            nextCap <<= 1;
        }
        std::vector<uint8_t> grown(nextCap);
        if (size_ > 0) {
            const size_t cap = buf_.size();
            const size_t first = (std::min)(size_, cap - head_);
            std::memcpy(grown.data(), buf_.data() + head_, first);
            if (size_ > first) {
                std::memcpy(grown.data() + first, buf_.data(), size_ - first);
            }
        }
        buf_ = std::move(grown);
        head_ = 0;
    }

    std::vector<uint8_t> buf_;
    size_t head_ = 0;
    size_t size_ = 0;
};

template <typename Fn>
Fn loadProc(HMODULE mod, const char *name) noexcept {
    const FARPROC proc = GetProcAddress(mod, name);
    if (!proc) return nullptr;
    Fn fn = nullptr;
    static_assert(sizeof(fn) == sizeof(proc));
    std::memcpy(&fn, &proc, sizeof(fn));
    return fn;
}

// Dynamic MMCSS boost ("Pro Audio" + AVRT_PRIORITY_HIGH) for ioThread_,
// falling back to THREAD_PRIORITY_HIGHEST if avrt.dll / MMCSS is unavailable.
class ScopedMmcssBoost final {
public:
    ScopedMmcssBoost() {
        using SetCharsFn = HANDLE(WINAPI *)(LPCWSTR, LPDWORD);
        using SetPrioFn = BOOL(WINAPI *)(HANDLE, int);

#ifdef LOAD_LIBRARY_SEARCH_SYSTEM32
        HMODULE mod = LoadLibraryExW(L"avrt.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
        if (!mod) mod = LoadLibraryW(L"avrt.dll");
#else
        HMODULE mod = LoadLibraryW(L"avrt.dll");
#endif
        if (mod) {
            auto setChars = loadProc<SetCharsFn>(mod, "AvSetMmThreadCharacteristicsW");
            auto setPrio = loadProc<SetPrioFn>(mod, "AvSetMmThreadPriority");
            auto revertFn = loadProc<RevertFn>(mod, "AvRevertMmThreadCharacteristics");
            if (setChars && revertFn) {
                DWORD taskIndex = 0;
                HANDLE h = setChars(L"Pro Audio", &taskIndex);
                if (h) {
                    if (setPrio) {
                        constexpr int kAvrtPriorityHigh = 1; // AVRT_PRIORITY_HIGH
                        setPrio(h, kAvrtPriorityHigh);
                    }
                    module_ = mod;
                    mmcssHandle_ = h;
                    revertFn_ = revertFn;
                    return;
                }
            }
            FreeLibrary(mod);
        }

        prevPriority_ = GetThreadPriority(GetCurrentThread());
        if (SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_HIGHEST)) {
            fallbackBoosted_ = true;
        }
    }

    ~ScopedMmcssBoost() {
        if (mmcssHandle_ && revertFn_) {
            revertFn_(mmcssHandle_);
            mmcssHandle_ = nullptr;
        }
        revertFn_ = nullptr;
        if (module_) {
            FreeLibrary(module_);
            module_ = nullptr;
        }
        if (fallbackBoosted_ && prevPriority_ != THREAD_PRIORITY_ERROR_RETURN) {
            SetThreadPriority(GetCurrentThread(), prevPriority_);
        }
    }

    ScopedMmcssBoost(const ScopedMmcssBoost &) = delete;
    ScopedMmcssBoost &operator=(const ScopedMmcssBoost &) = delete;

private:
    using RevertFn = BOOL(WINAPI *)(HANDLE);

    HMODULE module_ = nullptr;
    HANDLE mmcssHandle_ = nullptr;
    RevertFn revertFn_ = nullptr;
    int prevPriority_ = THREAD_PRIORITY_ERROR_RETURN;
    bool fallbackBoosted_ = false;
};

// Dynamic qWave (qwave.dll) Wi-Fi WMM AC_VI flow registration. Silent no-op if
// qWave is unavailable or declines the socket (e.g. loopback in unit tests).
class ScopedQosFlow final {
public:
    ScopedQosFlow() = default;
    ~ScopedQosFlow() { detach(INVALID_SOCKET); }

    ScopedQosFlow(const ScopedQosFlow &) = delete;
    ScopedQosFlow &operator=(const ScopedQosFlow &) = delete;

    void attach(SOCKET s) {
        if (s == INVALID_SOCKET || module_) return;
#ifdef LOAD_LIBRARY_SEARCH_SYSTEM32
        HMODULE mod = LoadLibraryExW(L"qwave.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
        if (!mod) mod = LoadLibraryW(L"qwave.dll");
#else
        HMODULE mod = LoadLibraryW(L"qwave.dll");
#endif
        if (!mod) return;

        auto createFn = loadProc<QosCreateHandleFn>(mod, "QOSCreateHandle");
        auto closeFn = loadProc<QosCloseHandleFn>(mod, "QOSCloseHandle");
        auto addFn = loadProc<QosAddSocketToFlowFn>(mod, "QOSAddSocketToFlow");
        auto removeFn = loadProc<QosRemoveSocketFromFlowFn>(mod, "QOSRemoveSocketFromFlow");

        if (!createFn || !closeFn || !addFn) {
            FreeLibrary(mod);
            return;
        }

        QosVersion ver{1, 0};
        HANDLE handle = nullptr;
        if (!createFn(&ver, &handle) || !handle) {
            FreeLibrary(mod);
            return;
        }

        QosFlowId flowId = 0;
        if (!addFn(handle, s, nullptr, kQosTrafficTypeAudioVideo,
                   kQosNonAdaptiveFlow, &flowId) || flowId == 0) {
            closeFn(handle);
            FreeLibrary(mod);
            return;
        }

        module_ = mod;
        qosHandle_ = handle;
        flowId_ = flowId;
        closeFn_ = closeFn;
        removeFn_ = removeFn;
    }

    void detach(SOCKET s) {
        if (qosHandle_) {
            if (flowId_ != 0 && removeFn_ && s != INVALID_SOCKET) {
                removeFn_(qosHandle_, s, flowId_, 0);
            }
            if (closeFn_) {
                closeFn_(qosHandle_);
            }
            qosHandle_ = nullptr;
            flowId_ = 0;
        }
        closeFn_ = nullptr;
        removeFn_ = nullptr;
        if (module_) {
            FreeLibrary(module_);
            module_ = nullptr;
        }
    }

private:
    struct QosVersion {
        USHORT majorVersion;
        USHORT minorVersion;
    };
    using QosFlowId = ULONG;
    static constexpr int kQosTrafficTypeAudioVideo = 3; // QOSTrafficTypeAudioVideo
    static constexpr DWORD kQosNonAdaptiveFlow = 0x00000002u;

    using QosCreateHandleFn = BOOL(WINAPI *)(QosVersion *, PHANDLE);
    using QosCloseHandleFn = BOOL(WINAPI *)(HANDLE);
    using QosAddSocketToFlowFn = BOOL(WINAPI *)(HANDLE, SOCKET, const sockaddr *, int, DWORD, QosFlowId *);
    using QosRemoveSocketFromFlowFn = BOOL(WINAPI *)(HANDLE, SOCKET, QosFlowId, DWORD);

    HMODULE module_ = nullptr;
    HANDLE qosHandle_ = nullptr;
    QosFlowId flowId_ = 0;
    QosCloseHandleFn closeFn_ = nullptr;
    QosRemoveSocketFromFlowFn removeFn_ = nullptr;
};

struct WaiterGuard final {
    size_t &count;
    explicit WaiterGuard(size_t &c) noexcept : count(c) { ++count; }
    ~WaiterGuard() { --count; }
};

class DirectTlsWinImpl final : public DirectTls {
public:
    DirectTlsWinImpl() {
        wakeEvent_ = WSACreateEvent();
        sockEvent_ = WSACreateEvent();
    }

    ~DirectTlsWinImpl() override {
        stop(stopped);
        if (ioThread_.joinable()) {
            ioThread_.join();
        }
        cleanupHandles();
        std::lock_guard<std::mutex> lock(mu_);
        wipeSecretsLocked();
    }

    bool openServer(const DirectTlsConfig &cfg, uint16_t *boundPort) override {
        if (!boundPort) return false;
        *boundPort = 0;
        if (!ensureWinsock() || wakeEvent_ == WSA_INVALID_EVENT || sockEvent_ == WSA_INVALID_EVENT) {
            return false;
        }
        if (!validateAndBuildCtx(true, cfg)) return false;

        SOCKET ls = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
        if (ls == INVALID_SOCKET) {
            stop(ioError);
            return false;
        }

        const int exclusive = 1;
        setsockopt(ls, SOL_SOCKET, SO_EXCLUSIVEADDRUSE,
                   reinterpret_cast<const char *>(&exclusive), sizeof(exclusive));

        u_long nonBlocking = 1;
        if (ioctlsocket(ls, FIONBIO, &nonBlocking) != 0) {
            closesocket(ls);
            stop(ioError);
            return false;
        }

        sockaddr_in bindAddr{};
        bindAddr.sin_family = AF_INET;
        bindAddr.sin_addr.s_addr = htonl(cfg.localIPv4);
        bindAddr.sin_port = 0;

        if (bind(ls, reinterpret_cast<const sockaddr *>(&bindAddr), sizeof(bindAddr)) != 0 ||
            listen(ls, 4) != 0) {
            closesocket(ls);
            stop(ioError);
            return false;
        }

        sockaddr_in actual{};
        int actualLen = sizeof(actual);
        if (getsockname(ls, reinterpret_cast<sockaddr *>(&actual), &actualLen) != 0) {
            closesocket(ls);
            stop(ioError);
            return false;
        }
        const uint16_t port = ntohs(actual.sin_port);
        if (port < 1024) {
            closesocket(ls);
            stop(ioError);
            return false;
        }

        {
            std::lock_guard<std::mutex> lock(mu_);
            if (closed_ || failed_) {
                closesocket(ls);
                return false;
            }
            listenSock_ = ls;
            port_ = port;
        }

        *boundPort = port;
        ioThread_ = std::thread([this]() { runIoThread(); });
        return true;
    }

    bool openClient(const DirectTlsConfig &cfg) override {
        if (!ensureWinsock() || wakeEvent_ == WSA_INVALID_EVENT || sockEvent_ == WSA_INVALID_EVENT) {
            return false;
        }
        if (!validateAndBuildCtx(false, cfg)) return false;

        SOCKET s = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
        if (s == INVALID_SOCKET) {
            stop(ioError);
            return false;
        }

        u_long nonBlocking = 1;
        if (ioctlsocket(s, FIONBIO, &nonBlocking) != 0) {
            closesocket(s);
            stop(ioError);
            return false;
        }

        sockaddr_in localAddr{};
        localAddr.sin_family = AF_INET;
        localAddr.sin_addr.s_addr = htonl(cfg.localIPv4);
        localAddr.sin_port = 0;
        if (bind(s, reinterpret_cast<const sockaddr *>(&localAddr), sizeof(localAddr)) != 0) {
            closesocket(s);
            stop(ioError);
            return false;
        }

        configureMediaSocket(s);

        sockaddr_in remoteAddr{};
        remoteAddr.sin_family = AF_INET;
        remoteAddr.sin_addr.s_addr = htonl(cfg.remoteIPv4);
        remoteAddr.sin_port = htons(cfg.port);

        const int rc = connect(s, reinterpret_cast<const sockaddr *>(&remoteAddr), sizeof(remoteAddr));
        bool connectedNow = (rc == 0);
        if (!connectedNow) {
            const int err = WSAGetLastError();
            if (err != WSAEWOULDBLOCK && err != WSAEINPROGRESS) {
                closesocket(s);
                stop(ioError);
                return false;
            }
        }

        {
            std::lock_guard<std::mutex> lock(mu_);
            if (closed_ || failed_) {
                closesocket(s);
                return false;
            }
            sock_ = s;
            connectDone_ = connectedNow;
        }

        ioThread_ = std::thread([this]() { runIoThread(); });
        return true;
    }

    bool read(void *dst, size_t len, int *errorReason) override {
        if (errorReason) *errorReason = ioError;
        if (len == 0) {
            std::lock_guard<std::mutex> lock(mu_);
            return !closed_ && !failed_;
        }
        if (!dst) return false;

        auto *out = static_cast<uint8_t *>(dst);
        size_t remaining = len;
        std::unique_lock<std::mutex> lock(mu_);

        if (!handshakeComplete_) {
            recvCv_.wait_until(lock, handshakeDeadline_, [&] {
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
            if (recvRing_.empty()) {
                if (eof_) {
                    if (errorReason) *errorReason = ioError;
                    return false;
                }
                const auto deadline = SteadyClock::now() + std::chrono::seconds(direct_tls::readSilenceTimeoutSec);
                const bool woke = recvCv_.wait_until(lock, deadline, [&] {
                    return !recvRing_.empty() || closed_ || failed_ || eof_;
                });
                if (closed_ || failed_) {
                    if (errorReason) *errorReason = failReason_ ? failReason_ : ioError;
                    return false;
                }
                if (!woke && recvRing_.empty() && !eof_) {
                    if (errorReason) *errorReason = stalled;
                    lock.unlock();
                    stop(stalled);
                    return false;
                }
                if (recvRing_.empty() && eof_) {
                    if (errorReason) *errorReason = ioError;
                    return false;
                }
            }

            const size_t taken = recvRing_.pop(out, remaining);
            out += taken;
            remaining -= taken;

            if (recvPaused_ && !eof_ && !closed_ && !failed_ && recvRing_.size() < kRecvLowWater) {
                recvPaused_ = false;
                recvResumed_ = true;
                signalWake();
            }
        }
        return true;
    }

    bool send(const void *hdr, size_t hdrLen, const uint8_t *payload, size_t payloadLen) override {
        if ((hdrLen && !hdr) || (payloadLen && !payload)) return false;
        const size_t total = hdrLen + payloadLen;
        if (total < hdrLen) return false;
        if (total == 0) {
            std::vector<uint8_t> empty;
            return sendOwned(std::move(empty), false);
        }

        std::vector<uint8_t> framed(total);
        if (hdrLen) std::memcpy(framed.data(), hdr, hdrLen);
        if (payloadLen) std::memcpy(framed.data() + hdrLen, payload, payloadLen);
        return sendOwned(std::move(framed), false);
    }

    bool sendOwned(std::vector<uint8_t> &&framed, bool priority = false) override {
        std::unique_lock<std::mutex> orderLock(sendOrderMu_, std::defer_lock);
        if (!priority) {
            orderLock.lock();
        }
        std::unique_lock<std::mutex> lock(mu_);

        if (!handshakeComplete_) {
            {
                WaiterGuard wg(sendWaiters_);
                sendCv_.wait_until(lock, handshakeDeadline_, [&] {
                    return handshakeComplete_ || closed_ || failed_;
                });
            }
            if (closed_ || failed_) return false;
            if (!handshakeComplete_) {
                lock.unlock();
                if (orderLock.owns_lock()) orderLock.unlock();
                stop(stalled);
                return false;
            }
        }
        if (framed.empty()) return !closed_ && !failed_;

        const size_t maxInflight = priority ? kMaxPriorityInflightSends : kMaxInflightSends;
        if (inflightSendsLocked() >= maxInflight) {
            const auto deadline = SteadyClock::now() + std::chrono::seconds(direct_tls::sendTimeoutSec);
            {
                WaiterGuard wg(sendWaiters_);
                sendCv_.wait_until(lock, deadline, [&] {
                    return inflightSendsLocked() < maxInflight || closed_ || failed_;
                });
            }
            if (closed_ || failed_) return false;
            if (inflightSendsLocked() >= maxInflight) {
                lock.unlock();
                if (orderLock.owns_lock()) orderLock.unlock();
                stop(ioError);
                return false;
            }
        }
        if (closed_ || failed_) return false;

        const SendLane lane = priority ? SendLane::control : SendLane::bulk;
        queueForLaneLocked(lane).push_back(std::move(framed));
        lock.unlock();

        signalWake();
        return true;
    }

    AudioSendResult trySendAudio(const void *head, size_t headSize,
                                 const void *body, size_t bodySize) override {
        if ((headSize && !head) || (bodySize && !body)) return AudioSendResult::dropped;
        const size_t total = headSize + bodySize;
        if (total < headSize) return AudioSendResult::dropped;
        if (total == 0) {
            std::lock_guard<std::mutex> lock(mu_);
            if (closed_ || failed_) return AudioSendResult::closed;
            if (!handshakeComplete_) return AudioSendResult::dropped;
            return AudioSendResult::sent;
        }

        std::vector<uint8_t> framed(total);
        if (headSize) std::memcpy(framed.data(), head, headSize);
        if (bodySize) std::memcpy(framed.data() + headSize, body, bodySize);
        return trySendAudioOwned(std::move(framed));
    }

    AudioSendResult trySendAudioOwned(std::vector<uint8_t> &&framed) override {
        // Skip sendOrderMu_ so audio never waits behind blocked video sends.
        // Never blocks and never calls stop(ioError) on audio congestion.
        {
            std::lock_guard<std::mutex> lock(mu_);
            if (closed_ || failed_) return AudioSendResult::closed;
            if (!handshakeComplete_) return AudioSendResult::dropped;
            if (framed.empty()) return AudioSendResult::sent;
            auto &audioQueue = queueForLaneLocked(SendLane::audio);
            if (audioQueue.size() >= direct_tls::maxQueuedAudio) {
                return AudioSendResult::dropped;
            }
            audioQueue.push_back(std::move(framed));
        }
        signalWake();
        return AudioSendResult::sent;
    }

    void stop(int reason) override {
        {
            std::lock_guard<std::mutex> lock(mu_);
            if (closed_) return;
            closed_ = true;
            if (!failReason_) failReason_ = reason ? reason : stopped;
            recvRing_.release();
            clearSendQueuesLocked();
            // The I/O worker can still be inside the application handshake.
            // It clears both proofs before exit, or the destructor does if
            // the worker never started.
        }
        signalWake();
        recvCv_.notify_all();
        sendCv_.notify_all();
    }

    bool waitHandshake(uint32_t timeoutMs) {
        std::unique_lock<std::mutex> lock(mu_);
        if (!opened_ || closed_ || failed_) return false;
        if (handshakeComplete_) return true;
        if (timeoutMs == 0) return false;
        const auto waitEnd = SteadyClock::now() + std::chrono::milliseconds(timeoutMs);
        const auto deadline = (std::min)(waitEnd, handshakeDeadline_);
        recvCv_.wait_until(lock, deadline, [&] {
            return handshakeComplete_ || closed_ || failed_;
        });
        return handshakeComplete_ && !closed_ && !failed_;
    }

    bool queryTcpTelemetry(win::TcpTelemetry &out) const {
        out = {};
#ifdef SIO_TCP_INFO
        std::lock_guard<std::mutex> sockLock(sockCloseMu_);
        SOCKET s = INVALID_SOCKET;
        {
            std::lock_guard<std::mutex> lock(mu_);
            if (closed_ || failed_ || !handshakeComplete_ || sock_ == INVALID_SOCKET) {
                return false;
            }
            s = sock_;
        }
        DWORD ver = 0;
        TCP_INFO_v0 info{};
        DWORD bytesReturned = 0;
        if (WSAIoctl(s, SIO_TCP_INFO, &ver, sizeof(ver),
                     &info, sizeof(info), &bytesReturned, nullptr, nullptr) != 0) {
            return false;
        }
        const uint64_t mss = info.Mss ? static_cast<uint64_t>(info.Mss) : 1460ULL;
        out.txPackets = (info.BytesOut + mss - 1ULL) / mss;
        out.txRetransmits = static_cast<uint64_t>(info.FastRetrans) +
                            static_cast<uint64_t>(info.TimeoutEpisodes);
        out.txRetransmitBytes = info.BytesRetrans;
        out.bufferedBytes = info.BytesInFlight;
        out.valid = true;
        return true;
#else
        (void)out;
        return false;
#endif
    }

    const Digest &peerPin() const noexcept { return peerPin_; }

private:
    static enum ssl_verify_result_t customVerifyCb(SSL *ssl, uint8_t *outAlert) {
        auto *self = static_cast<DirectTlsWinImpl *>(SSL_get_ex_data(ssl, sslExDataIndex()));
        if (!self || !verifyPeerChain(ssl, self->peerPin_)) {
            if (outAlert) *outAlert = SSL_AD_BAD_CERTIFICATE;
            return ssl_verify_invalid;
        }
        return ssl_verify_ok;
    }

    static void configureMediaSocket(SOCKET s) {
        const int yes = 1;
        setsockopt(s, IPPROTO_TCP, TCP_NODELAY, reinterpret_cast<const char *>(&yes), sizeof(yes));
        const int sndBufBytes = 1024 * 1024;
        const int rcvBufBytes = 512 * 1024;
        setsockopt(s, SOL_SOCKET, SO_SNDBUF, reinterpret_cast<const char *>(&sndBufBytes), sizeof(sndBufBytes));
        setsockopt(s, SOL_SOCKET, SO_RCVBUF, reinterpret_cast<const char *>(&rcvBufBytes), sizeof(rcvBufBytes));
    }

    void signalWake() noexcept {
        if (wakeEvent_ != WSA_INVALID_EVENT) {
            WSASetEvent(wakeEvent_);
        }
    }

    void wipeSecretsLocked() noexcept {
        OPENSSL_cleanse(sendProof_.data(), sendProof_.size());
        OPENSSL_cleanse(expectedProof_.data(), expectedProof_.size());
        OPENSSL_cleanse(challenge_.data(), challenge_.size());
    }

    std::deque<std::vector<uint8_t>> &queueForLaneLocked(SendLane lane) noexcept {
        switch (lane) {
            case SendLane::control: return controlSendQueue_;
            case SendLane::audio:   return audioSendQueue_;
            case SendLane::bulk:    return bulkSendQueue_;
        }
        return bulkSendQueue_;
    }

    bool hasQueuedSendsLocked() const noexcept {
        return !controlSendQueue_.empty() || !audioSendQueue_.empty() || !bulkSendQueue_.empty();
    }

    void clearSendQueuesLocked() noexcept {
        controlSendQueue_.clear();
        audioSendQueue_.clear();
        bulkSendQueue_.clear();
    }

    size_t inflightSendsLocked() const noexcept {
        return controlSendQueue_.size() + bulkSendQueue_.size() + (sendActive_ ? 1u : 0u);
    }

    void failInternal(int reason) {
        {
            std::lock_guard<std::mutex> lock(mu_);
            if (!failed_) {
                failed_ = true;
                if (!failReason_) failReason_ = reason ? reason : ioError;
            }
            recvRing_.release();
            clearSendQueuesLocked();
            sendActive_ = false;
            wipeSecretsLocked();
        }
        recvCv_.notify_all();
        sendCv_.notify_all();
    }

    bool shouldStop() const {
        std::lock_guard<std::mutex> lock(mu_);
        return closed_ || failed_;
    }

    bool validateAndBuildCtx(bool server, const DirectTlsConfig &cfg) {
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
            std::memcpy(peerPin_.data(), cfg.peerPin, kDigestSize);
            sendProof_ = proofFor(cfg.proof, server);
            expectedProof_ = proofFor(cfg.proof, !server);
            handshakeDeadline_ = SteadyClock::now() + std::chrono::seconds(direct_tls::handshakeTimeoutSec);
        }

        // Parse & validate local certificate (must not match peer pin, must be valid P-256 self-signed).
        const uint8_t *p = cfg.certDer;
        X509 *leaf = d2i_X509(nullptr, &p, static_cast<long>(cfg.certLen));
        if (!leaf) {
            stop(ioError);
            return false;
        }
        if (p != cfg.certDer + cfg.certLen ||
            derPinMatches(cfg.certDer, cfg.certLen, peerPin_) ||
            !currentLeaf(leaf)) {
            X509_free(leaf);
            stop(ioError);
            return false;
        }

        // Load 97-byte uncompressed raw EC P-256 key directly in memory (0x04 || X(32) || Y(32) || D(32)).
        EC_KEY *ec = EC_KEY_new_by_curve_name(NID_X9_62_prime256v1);
        if (!ec) {
            X509_free(leaf);
            stop(ioError);
            return false;
        }
        const EC_GROUP *grp = EC_KEY_get0_group(ec);
        EC_POINT *pubPt = grp ? EC_POINT_new(grp) : nullptr;
        BIGNUM *privBn = BN_bin2bn(cfg.rawKey + 65, 32, nullptr);
        const bool keyLoaded =
            grp && pubPt && privBn &&
            EC_POINT_oct2point(grp, pubPt, cfg.rawKey, 65, nullptr) == 1 &&
            EC_KEY_set_public_key(ec, pubPt) == 1 &&
            EC_KEY_set_private_key(ec, privBn) == 1 &&
            EC_KEY_check_key(ec) == 1;
        if (pubPt) EC_POINT_free(pubPt);
        if (privBn) BN_clear_free(privBn);

        EVP_PKEY *pkey = keyLoaded ? EVP_PKEY_new() : nullptr;
        if (!pkey || EVP_PKEY_assign_EC_KEY(pkey, ec) != 1) {
            if (!pkey) EC_KEY_free(ec);
            else EVP_PKEY_free(pkey);
            X509_free(leaf);
            stop(ioError);
            return false;
        }

        if (X509_check_private_key(leaf, pkey) != 1) {
            EVP_PKEY_free(pkey);
            X509_free(leaf);
            stop(ioError);
            return false;
        }

        SSL_CTX *ctx = SSL_CTX_new(server ? TLS_server_method() : TLS_client_method());
        if (!ctx) {
            EVP_PKEY_free(pkey);
            X509_free(leaf);
            stop(ioError);
            return false;
        }

        bool ctxOk =
            SSL_CTX_set_min_proto_version(ctx, TLS1_3_VERSION) == 1 &&
            SSL_CTX_set_max_proto_version(ctx, TLS1_3_VERSION) == 1 &&
            SSL_CTX_use_certificate(ctx, leaf) == 1 &&
            SSL_CTX_use_PrivateKey(ctx, pkey) == 1 &&
            SSL_CTX_check_private_key(ctx) == 1;

        SSL_CTX_set_options(ctx, SSL_OP_NO_TICKET);
        SSL_CTX_set_mode(ctx, SSL_MODE_ENABLE_PARTIAL_WRITE | SSL_MODE_ACCEPT_MOVING_WRITE_BUFFER);
        SSL_CTX_set_session_cache_mode(ctx, SSL_SESS_CACHE_OFF);
        SSL_CTX_set_custom_verify(ctx, SSL_VERIFY_PEER | SSL_VERIFY_FAIL_IF_NO_PEER_CERT, customVerifyCb);

        if (ctxOk) {
            if (server) {
                SSL_CTX_set_alpn_select_cb(ctx, alpnSelectCb, nullptr);
            } else {
                const size_t alpnLen = std::strlen(direct_tls::alpn);
                std::vector<uint8_t> wire(1 + alpnLen);
                wire[0] = static_cast<uint8_t>(alpnLen);
                std::memcpy(wire.data() + 1, direct_tls::alpn, alpnLen);
                // SSL_CTX_set_alpn_protos returns 0 on success!
                ctxOk = (SSL_CTX_set_alpn_protos(ctx, wire.data(), static_cast<unsigned int>(wire.size())) == 0);
            }
        }

        EVP_PKEY_free(pkey);
        X509_free(leaf);

        if (!ctxOk) {
            SSL_CTX_free(ctx);
            stop(ioError);
            return false;
        }

        ctx_ = ctx;
        return true;
    }

    DWORD remainingWaitMs(SteadyClock::time_point deadline) const {
        const auto now = SteadyClock::now();
        if (now >= deadline) return 0;
        const auto ms = std::chrono::duration_cast<std::chrono::milliseconds>(deadline - now).count();
        return static_cast<DWORD>(std::clamp<int64_t>(ms, 1, 25));
    }

    bool waitSocketOrWake(SOCKET s, DWORD timeoutMs) {
        WSAEVENT events[2] = {sockEvent_, wakeEvent_};
        const DWORD rc = WSAWaitForMultipleEvents(2, events, FALSE, timeoutMs, FALSE);
        if (rc == WSA_WAIT_EVENT_0) {
            WSANETWORKEVENTS netEvents{};
            WSAEnumNetworkEvents(s, sockEvent_, &netEvents);
        } else if (rc == WSA_WAIT_EVENT_0 + 1) {
            WSAResetEvent(wakeEvent_);
        }
        return !shouldStop();
    }

    bool acceptMatchingPeer() {
        if (WSAEventSelect(listenSock_, sockEvent_, FD_ACCEPT | FD_CLOSE) != 0) {
            return false;
        }

        while (!shouldStop()) {
            if (SteadyClock::now() >= handshakeDeadline_) {
                failInternal(stalled);
                return false;
            }

            sockaddr_in peer{};
            int peerLen = sizeof(peer);
            SOCKET accepted = accept(listenSock_, reinterpret_cast<sockaddr *>(&peer), &peerLen);
            if (accepted != INVALID_SOCKET) {
                if (peer.sin_family != AF_INET || ntohl(peer.sin_addr.s_addr) != remoteIPv4_) {
                    // Reject stray LAN peer without disturbing our listener.
                    closesocket(accepted);
                    continue;
                }
                u_long nonBlocking = 1;
                if (ioctlsocket(accepted, FIONBIO, &nonBlocking) != 0) {
                    closesocket(accepted);
                    return false;
                }
                configureMediaSocket(accepted);

                // Verify effective local endpoint matches configured localIPv4_:port_.
                sockaddr_in local{};
                int localLen = sizeof(local);
                if (getsockname(accepted, reinterpret_cast<sockaddr *>(&local), &localLen) != 0 ||
                    local.sin_family != AF_INET ||
                    ntohl(local.sin_addr.s_addr) != localIPv4_ ||
                    ntohs(local.sin_port) != port_) {
                    closesocket(accepted);
                    return false;
                }

                // Close listening socket immediately after accepting our peer.
                WSAEventSelect(listenSock_, sockEvent_, 0);
                closesocket(listenSock_);
                listenSock_ = INVALID_SOCKET;

                {
                    std::lock_guard<std::mutex> lock(mu_);
                    sock_ = accepted;
                }
                return true;
            }

            const int err = WSAGetLastError();
            if (err != WSAEWOULDBLOCK) return false;

            waitSocketOrWake(listenSock_, remainingWaitMs(handshakeDeadline_));
        }
        return false;
    }

    bool waitClientConnected() {
        if (connectDone_) return true;
        if (WSAEventSelect(sock_, sockEvent_, FD_CONNECT | FD_READ | FD_WRITE | FD_CLOSE) != 0) {
            return false;
        }
        while (!shouldStop()) {
            if (SteadyClock::now() >= handshakeDeadline_) {
                failInternal(stalled);
                return false;
            }
            // Check immediate completion (common on loopback / fast LAN before WSAEventSelect).
            fd_set wfds, efds;
            FD_ZERO(&wfds);
            FD_ZERO(&efds);
            FD_SET(sock_, &wfds);
            FD_SET(sock_, &efds);
            timeval tv{0, 0};
            if (select(0, nullptr, &wfds, &efds, &tv) > 0) {
                if (FD_ISSET(sock_, &efds)) return false;
                if (FD_ISSET(sock_, &wfds)) {
                    int soErr = 0;
                    int optLen = sizeof(soErr);
                    if (getsockopt(sock_, SOL_SOCKET, SO_ERROR,
                                   reinterpret_cast<char *>(&soErr), &optLen) != 0 ||
                        soErr != 0) {
                        return false;
                    }
                    return true;
                }
            }
            WSANETWORKEVENTS netEvents{};
            WSAEVENT events[2] = {sockEvent_, wakeEvent_};
            const DWORD rc = WSAWaitForMultipleEvents(2, events, FALSE, remainingWaitMs(handshakeDeadline_), FALSE);
            if (rc == WSA_WAIT_EVENT_0) {
                if (WSAEnumNetworkEvents(sock_, sockEvent_, &netEvents) != 0) return false;
                if (netEvents.lNetworkEvents & FD_CONNECT) {
                    if (netEvents.iErrorCode[FD_CONNECT_BIT] != 0) return false;
                    return true;
                }
                if (netEvents.lNetworkEvents & FD_CLOSE) return false;
            } else if (rc == WSA_WAIT_EVENT_0 + 1) {
                WSAResetEvent(wakeEvent_);
            }
        }
        return false;
    }

    bool driveTlsHandshake() {
        if (WSAEventSelect(sock_, sockEvent_, FD_READ | FD_WRITE | FD_CLOSE) != 0) {
            return false;
        }

        ssl_ = SSL_new(ctx_);
        if (!ssl_) return false;
        SSL_set_ex_data(ssl_, sslExDataIndex(), this);

        BIO *bio = BIO_new_socket(static_cast<int>(sock_), BIO_NOCLOSE);
        if (!bio) return false;
        SSL_set_bio(ssl_, bio, bio);

        if (server_) SSL_set_accept_state(ssl_);
        else SSL_set_connect_state(ssl_);

        while (!shouldStop()) {
            if (SteadyClock::now() >= handshakeDeadline_) {
                failInternal(stalled);
                return false;
            }
            const int rc = SSL_do_handshake(ssl_);
            if (rc == 1) {
                // Belt-and-suspenders post-TLS verification matching DirectTls.mm::checkTransport.
                if (SSL_version(ssl_) != TLS1_3_VERSION) return false;
                if (SSL_session_reused(ssl_)) return false;
                if (SSL_in_early_data(ssl_) || SSL_early_data_accepted(ssl_)) return false;

                const uint8_t *alpn = nullptr;
                unsigned int alpnLen = 0;
                SSL_get0_alpn_selected(ssl_, &alpn, &alpnLen);
                const size_t wantLen = std::strlen(direct_tls::alpn);
                if (!alpn || alpnLen != wantLen ||
                    std::memcmp(alpn, direct_tls::alpn, wantLen) != 0) {
                    return false;
                }
                if (!verifyPeerChain(ssl_, peerPin_)) return false;
                return true;
            }
            const int err = SSL_get_error(ssl_, rc);
            if (err == SSL_ERROR_WANT_READ || err == SSL_ERROR_WANT_WRITE) {
                waitSocketOrWake(sock_, remainingWaitMs(handshakeDeadline_));
                continue;
            }
            return false;
        }
        return false;
    }

    bool sslWriteExactHandshake(const uint8_t *data, size_t len) {
        size_t sent = 0;
        while (sent < len && !shouldStop()) {
            if (SteadyClock::now() >= handshakeDeadline_) {
                failInternal(stalled);
                return false;
            }
            const int n = SSL_write(ssl_, data + sent, static_cast<int>(len - sent));
            if (n > 0) {
                sent += static_cast<size_t>(n);
                continue;
            }
            const int err = SSL_get_error(ssl_, n);
            if (err == SSL_ERROR_WANT_READ || err == SSL_ERROR_WANT_WRITE) {
                waitSocketOrWake(sock_, remainingWaitMs(handshakeDeadline_));
                continue;
            }
            return false;
        }
        return sent == len;
    }

    bool sslReadExactHandshake(uint8_t *dst, size_t len) {
        size_t got = 0;
        while (got < len && !shouldStop()) {
            if (SteadyClock::now() >= handshakeDeadline_) {
                failInternal(stalled);
                return false;
            }
            const int n = SSL_read(ssl_, dst + got, static_cast<int>(len - got));
            if (n > 0) {
                got += static_cast<size_t>(n);
                continue;
            }
            const int err = SSL_get_error(ssl_, n);
            if (err == SSL_ERROR_WANT_READ || err == SSL_ERROR_WANT_WRITE) {
                waitSocketOrWake(sock_, remainingWaitMs(handshakeDeadline_));
                continue;
            }
            return false;
        }
        return got == len;
    }

    bool driveAppHandshake() {
        if (server_) {
            // 1. Read 32-byte client proof (proofFor(proof, false))
            Digest peerProof{};
            if (!sslReadExactHandshake(peerProof.data(), peerProof.size())) {
                OPENSSL_cleanse(peerProof.data(), peerProof.size());
                return false;
            }
            const bool proofOk = CRYPTO_memcmp(peerProof.data(), expectedProof_.data(), kDigestSize) == 0;
            OPENSSL_cleanse(peerProof.data(), peerProof.size());
            OPENSSL_cleanse(expectedProof_.data(), expectedProof_.size());
            if (!proofOk) return false;

            // 2. Write 64 bytes: proofFor(proof, true) || random_challenge[32]
            if (RAND_bytes(challenge_.data(), static_cast<int>(challenge_.size())) != 1) {
                return false;
            }
            std::array<uint8_t, 2 * kDigestSize> msg{};
            std::memcpy(msg.data(), sendProof_.data(), kDigestSize);
            std::memcpy(msg.data() + kDigestSize, challenge_.data(), kDigestSize);
            OPENSSL_cleanse(sendProof_.data(), sendProof_.size());
            const bool writeOk = sslWriteExactHandshake(msg.data(), msg.size());
            OPENSSL_cleanse(msg.data(), msg.size());
            if (!writeOk) return false;

            // 3. Read & verify 32-byte echoed challenge
            Digest echoed{};
            if (!sslReadExactHandshake(echoed.data(), echoed.size())) {
                OPENSSL_cleanse(echoed.data(), echoed.size());
                return false;
            }
            const bool echoOk = CRYPTO_memcmp(echoed.data(), challenge_.data(), kDigestSize) == 0;
            OPENSSL_cleanse(echoed.data(), echoed.size());
            OPENSSL_cleanse(challenge_.data(), challenge_.size());
            return echoOk;
        } else {
            // Client:
            // 1. Write 32-byte client proof (proofFor(proof, false))
            Digest myProof = sendProof_;
            OPENSSL_cleanse(sendProof_.data(), sendProof_.size());
            const bool writeOk = sslWriteExactHandshake(myProof.data(), myProof.size());
            OPENSSL_cleanse(myProof.data(), myProof.size());
            if (!writeOk) return false;

            // 2. Read 64 bytes: serverProof(32) || challenge(32)
            std::array<uint8_t, 2 * kDigestSize> msg{};
            if (!sslReadExactHandshake(msg.data(), msg.size())) {
                OPENSSL_cleanse(msg.data(), msg.size());
                return false;
            }
            const bool proofOk = CRYPTO_memcmp(msg.data(), expectedProof_.data(), kDigestSize) == 0;
            OPENSSL_cleanse(expectedProof_.data(), expectedProof_.size());
            if (!proofOk) {
                OPENSSL_cleanse(msg.data(), msg.size());
                return false;
            }

            // 3. Echo 32-byte challenge back to server
            const bool echoWriteOk = sslWriteExactHandshake(msg.data() + kDigestSize, kDigestSize);
            OPENSSL_cleanse(msg.data(), msg.size());
            return echoWriteOk;
        }
    }

    void runMediaLoop() {
        std::vector<uint8_t> readScratch(kRecvChunkSize);
        std::vector<uint8_t> activeBuf;
        size_t activeOffset = 0;

        while (!shouldStop()) {
            WSAResetEvent(wakeEvent_);
            bool madeProgress = false;
            bool writeBlocked = false;

            // 1. Drain incoming decrypted bytes via SSL_read BEFORE SSL_write so
            //    tiny 72B ACKs/Pings are never delayed behind 200 KB video frames.
            bool readAny = false;
            bool hitEof = false;
            for (;;) {
                size_t maxRead = 0;
                {
                    std::lock_guard<std::mutex> lock(mu_);
                    if (closed_ || failed_) return;
                    recvResumed_ = false;
                    if (!eof_ && !recvPaused_) {
                        const size_t queued = recvRing_.size();
                        if (queued >= kRecvHighWater) {
                            recvPaused_ = true;
                        } else {
                            maxRead = (std::min)(readScratch.size(), kRecvHighWater - queued);
                        }
                    }
                }
                if (maxRead == 0) break;

                const int n = SSL_read(ssl_, readScratch.data(), static_cast<int>(maxRead));
                if (n > 0) {
                    madeProgress = true;
                    readAny = true;
                    {
                        std::lock_guard<std::mutex> lock(mu_);
                        if (closed_ || failed_) return;
                        recvRing_.push(readScratch.data(), static_cast<size_t>(n));
                        if (recvRing_.size() >= kRecvHighWater) {
                            recvPaused_ = true;
                        }
                    }
                    continue;
                }

                const int err = SSL_get_error(ssl_, n);
                if (err == SSL_ERROR_WANT_READ || err == SSL_ERROR_WANT_WRITE) {
                    break;
                }
                if (err == SSL_ERROR_ZERO_RETURN || (err == SSL_ERROR_SYSCALL && n == 0)) {
                    {
                        std::lock_guard<std::mutex> lock(mu_);
                        eof_ = true;
                    }
                    hitEof = true;
                    break;
                }
                failInternal(ioError);
                return;
            }
            if (hitEof) {
                recvCv_.notify_all();
            } else if (readAny) {
                recvCv_.notify_one();
            }

            // 2. Drain at most one outgoing packet per outer-loop iteration in strict
            //    lane priority (control -> audio -> bulk) so newly arrived ACKs/Pings
            //    and low-latency audio packets jump ahead of queued bulk video frames.
            if (activeBuf.empty()) {
                std::lock_guard<std::mutex> lock(mu_);
                if (closed_ || failed_) return;
                for (SendLane lane : {SendLane::control, SendLane::audio, SendLane::bulk}) {
                    auto &q = queueForLaneLocked(lane);
                    if (!q.empty()) {
                        activeBuf = std::move(q.front());
                        activeOffset = 0;
                        q.pop_front();
                        sendActive_ = true;
                        break;
                    }
                }
            }

            if (!activeBuf.empty()) {
                bool blocked = false;
                while (activeOffset < activeBuf.size()) {
                    const size_t remain = activeBuf.size() - activeOffset;
                    const int chunk = static_cast<int>((std::min)(remain, size_t{256 * 1024}));
                    const int n = SSL_write(ssl_, activeBuf.data() + activeOffset, chunk);
                    if (n > 0) {
                        activeOffset += static_cast<size_t>(n);
                        madeProgress = true;
                        continue;
                    }
                    const int err = SSL_get_error(ssl_, n);
                    if (err == SSL_ERROR_WANT_WRITE || err == SSL_ERROR_WANT_READ) {
                        blocked = true;
                        break;
                    }
                    failInternal(ioError);
                    return;
                }

                if (blocked) {
                    // Keep activeBuf/activeOffset outside sendQueue_ while sendActive_ == true
                    // so priority control packets pushed to the front of sendQueue_ can never
                    // interleave inside a partially written frame.
                    writeBlocked = true;
                } else {
                    activeBuf = {};
                    activeOffset = 0;
                    bool wakeSenders = false;
                    {
                        std::lock_guard<std::mutex> lock(mu_);
                        sendActive_ = false;
                        wakeSenders = (sendWaiters_ > 0);
                    }
                    // Notify sendCv_ ONLY when a sender is actually waiting (kills 120+/s
                    // spurious wakeups on feedbackThread_).
                    if (wakeSenders) {
                        sendCv_.notify_all();
                    }
                }
            }

            if (madeProgress) continue;

            // Check if new work arrived before sleeping on WSAWaitForMultipleEvents.
            bool hasPendingWork = false;
            {
                std::lock_guard<std::mutex> lock(mu_);
                if (closed_ || failed_) return;
                hasPendingWork = ((!activeBuf.empty() || hasQueuedSendsLocked()) && !writeBlocked) ||
                                 (!eof_ && !recvPaused_ && (recvResumed_ || SSL_pending(ssl_) > 0));
            }
            if (hasPendingWork) continue;

            waitSocketOrWake(sock_, 25);
        }
    }

    void runIoThread() {
        ScopedMmcssBoost mmcssBoost;

        bool ok = server_ ? acceptMatchingPeer() : waitClientConnected();
        ok = ok && !shouldStop();
        if (ok) {
            qosFlow_.attach(sock_);
            ok = driveTlsHandshake();
        }
        if (ok) ok = !shouldStop() && driveAppHandshake();

        if (!ok) {
            failInternal(ioError);
            cleanupNetworkOnIoThread();
            return;
        }

        {
            std::lock_guard<std::mutex> lock(mu_);
            ok = !closed_ && !failed_;
            handshakeComplete_ = ok;
            wipeSecretsLocked();
        }
        recvCv_.notify_all();
        sendCv_.notify_all();

        // Cleanup also takes mu_. A cancel racing the last proof must
        // release it before closing sockets or the owner can never join.
        if (ok) runMediaLoop();
        cleanupNetworkOnIoThread();
    }

    void cleanupNetworkOnIoThread() {
        if (ssl_) {
            SSL_shutdown(ssl_);
            SSL_free(ssl_);
            ssl_ = nullptr;
        }
        if (ctx_) {
            SSL_CTX_free(ctx_);
            ctx_ = nullptr;
        }
        SOCKET s = INVALID_SOCKET;
        SOCKET ls = INVALID_SOCKET;
        {
            std::lock_guard<std::mutex> sockLock(sockCloseMu_);
            {
                std::lock_guard<std::mutex> lock(mu_);
                s = sock_;
                sock_ = INVALID_SOCKET;
                ls = listenSock_;
                listenSock_ = INVALID_SOCKET;
                sendActive_ = false;
            }
            if (s != INVALID_SOCKET) {
                qosFlow_.detach(s);
                WSAEventSelect(s, sockEvent_, 0);
                shutdown(s, SD_BOTH);
                closesocket(s);
            } else {
                qosFlow_.detach(INVALID_SOCKET);
            }
        }
        if (ls != INVALID_SOCKET) {
            WSAEventSelect(ls, sockEvent_, 0);
            closesocket(ls);
        }
    }

    void cleanupHandles() {
        if (ssl_) {
            SSL_free(ssl_);
            ssl_ = nullptr;
        }
        if (ctx_) {
            SSL_CTX_free(ctx_);
            ctx_ = nullptr;
        }
        if (sock_ != INVALID_SOCKET) {
            closesocket(sock_);
            sock_ = INVALID_SOCKET;
        }
        if (listenSock_ != INVALID_SOCKET) {
            closesocket(listenSock_);
            listenSock_ = INVALID_SOCKET;
        }
        if (sockEvent_ != WSA_INVALID_EVENT) {
            WSACloseEvent(sockEvent_);
            sockEvent_ = WSA_INVALID_EVENT;
        }
        if (wakeEvent_ != WSA_INVALID_EVENT) {
            WSACloseEvent(wakeEvent_);
            wakeEvent_ = WSA_INVALID_EVENT;
        }
    }

    // Strict lock order: sendOrderMu_ -> sockCloseMu_ -> mu_.
    std::mutex sendOrderMu_;
    mutable std::mutex sockCloseMu_;
    mutable std::mutex mu_;
    std::condition_variable recvCv_;
    std::condition_variable sendCv_;
    std::thread ioThread_;

    WSAEVENT wakeEvent_ = WSA_INVALID_EVENT;
    WSAEVENT sockEvent_ = WSA_INVALID_EVENT;
    SOCKET listenSock_ = INVALID_SOCKET;
    SOCKET sock_ = INVALID_SOCKET;
    SSL_CTX *ctx_ = nullptr;
    SSL *ssl_ = nullptr;
    ScopedQosFlow qosFlow_;

    bool opened_ = false;
    bool server_ = false;
    bool connectDone_ = false;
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

    std::deque<std::vector<uint8_t>> controlSendQueue_;
    std::deque<std::vector<uint8_t>> audioSendQueue_;
    std::deque<std::vector<uint8_t>> bulkSendQueue_;
    bool sendActive_ = false;
    size_t sendWaiters_ = 0;
    ByteRingBuffer recvRing_;
    bool recvPaused_ = false;
    bool recvResumed_ = false;
};

} // namespace

std::shared_ptr<DirectTls> DirectTls::create() {
    return std::make_shared<DirectTlsWinImpl>();
}

namespace win {

bool queryDirectTlsTcpTelemetry(const std::shared_ptr<ur::DirectTls> &tls, TcpTelemetry &out) {
    auto *impl = dynamic_cast<const DirectTlsWinImpl *>(tls.get());
    if (!impl) return false;
    return impl->queryTcpTelemetry(out);
}

bool waitDirectTlsHandshake(const std::shared_ptr<ur::DirectTls> &tls, uint32_t timeoutMs) {
    auto *impl = dynamic_cast<DirectTlsWinImpl *>(tls.get());
    if (!impl) return false;
    return impl->waitHandshake(timeoutMs);
}

bool parseIPv4HostOrder(const char *ip, uint32_t &out) noexcept {
    if (!ip || !*ip) return false;
    in_addr addr{};
    if (inet_pton(AF_INET, ip, &addr) != 1) return false;
    out = ntohl(addr.s_addr);
    return true;
}

} // namespace win
} // namespace ur
