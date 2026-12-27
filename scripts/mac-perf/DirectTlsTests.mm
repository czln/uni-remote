#include "Channel.hpp"
#include "DirectTls.hpp"
#import <Foundation/Foundation.h>
#import <Security/Security.h>
#include <CommonCrypto/CommonDigest.h>
#include <algorithm>
#include <array>
#include <atomic>
#include <cassert>
#include <chrono>
#include <cstdio>
#include <cstring>
#include <ctime>
#include <mutex>
#include <thread>
#include <vector>

#if !defined(UR_DIRECT_TLS) || !defined(UR_DIRECT_TLS_TEST)
#error "DirectTlsTests must be compiled with UR_DIRECT_TLS and UR_DIRECT_TLS_TEST"
#endif

namespace {

constexpr uint32_t kLoopback = 0x7f000001u;
constexpr ur::StreamFormat kFormat{3840, 2160, 60, 40000, true};

// Minimal ASN.1 DER helpers for self-signed EC P-256 test certificates.
using Bytes = std::vector<uint8_t>;

void appendLength(Bytes &out, size_t len) {
    if (len < 0x80) {
        out.push_back(uint8_t(len));
    } else if (len < 0x100) {
        out.push_back(0x81);
        out.push_back(uint8_t(len));
    } else {
        out.push_back(0x82);
        out.push_back(uint8_t((len >> 8) & 0xff));
        out.push_back(uint8_t(len & 0xff));
    }
}

Bytes derTag(uint8_t tag, const Bytes &content) {
    Bytes out;
    out.push_back(tag);
    appendLength(out, content.size());
    out.insert(out.end(), content.begin(), content.end());
    return out;
}

Bytes derConcat(std::initializer_list<Bytes> parts) {
    Bytes out;
    for (const auto &p : parts) out.insert(out.end(), p.begin(), p.end());
    return out;
}

Bytes derSeq(std::initializer_list<Bytes> parts) { return derTag(0x30, derConcat(parts)); }
Bytes derSet(std::initializer_list<Bytes> parts) { return derTag(0x31, derConcat(parts)); }

Bytes derInt(uint64_t val) {
    Bytes b;
    do {
        b.push_back(uint8_t(val & 0xff));
        val >>= 8;
    } while (val);
    std::reverse(b.begin(), b.end());
    if (b[0] & 0x80) b.insert(b.begin(), 0x00);
    return derTag(0x02, b);
}

Bytes derBitString(const uint8_t *data, size_t len) {
    Bytes content;
    content.reserve(len + 1);
    content.push_back(0x00); // unused bits
    content.insert(content.end(), data, data + len);
    return derTag(0x03, content);
}

Bytes derOid(std::initializer_list<uint8_t> encoded) {
    return derTag(0x06, Bytes(encoded));
}

Bytes derUtcTime(time_t t) {
    struct tm gmt{};
    gmtime_r(&t, &gmt);
    char buf[16];
    snprintf(buf, sizeof(buf), "%02d%02d%02d%02d%02d%02dZ",
             gmt.tm_year % 100, gmt.tm_mon + 1, gmt.tm_mday, gmt.tm_hour, gmt.tm_min, gmt.tm_sec);
    return derTag(0x17, Bytes(buf, buf + 13));
}

Bytes derName(const char *cn) {
    // OID 2.5.4.3 (commonName)
    Bytes oid = derOid({0x55, 0x04, 0x03});
    Bytes str = derTag(0x0c, Bytes(cn, cn + strlen(cn)));
    return derSeq({derSet({derSeq({oid, str})})});
}

struct TestIdentity {
    Bytes certDer;
    std::array<uint8_t, 97> rawKey{};
    std::array<uint8_t, 32> pin{};

    static TestIdentity generate(const char *cn, uint64_t serial, bool expired = false) {
        TestIdentity identity;
        NSDictionary *params = @{
            (__bridge id)kSecAttrKeyType: (__bridge id)kSecAttrKeyTypeECSECPrimeRandom,
            (__bridge id)kSecAttrKeySizeInBits: @256,
        };
        CFErrorRef err = nullptr;
        SecKeyRef priv = SecKeyCreateRandomKey((__bridge CFDictionaryRef)params, &err);
        assert(priv && !err);
        NSData *x963 = CFBridgingRelease(SecKeyCopyExternalRepresentation(priv, &err));
        assert(x963 && !err && x963.length == 97);
        memcpy(identity.rawKey.data(), x963.bytes, 97);
        assert(identity.rawKey[0] == 0x04);

        // ecdsa-with-SHA256: 1.2.840.10045.4.3.2
        Bytes sigAlg = derSeq({derOid({0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02})});
        // id-ecPublicKey (1.2.840.10045.2.1) + prime256v1 (1.2.840.10045.3.1.7)
        Bytes pubAlg = derSeq({
            derOid({0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01}),
            derOid({0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07}),
        });
        Bytes spki = derSeq({pubAlg, derBitString(identity.rawKey.data(), 65)});

        const time_t now = time(nullptr);
        const time_t notBefore = expired ? (now - 7200) : (now - 3600);
        const time_t notAfter = expired ? (now - 3600) : (now + 86400);
        Bytes validity = derSeq({derUtcTime(notBefore), derUtcTime(notAfter)});
        Bytes name = derName(cn);

        // X.509 v3: [0] EXPLICIT INTEGER 2
        Bytes version = derTag(0xa0, derInt(2));
        Bytes tbs = derSeq({version, derInt(serial), sigAlg, name, validity, name, spki});

        NSData *tbsData = [NSData dataWithBytes:tbs.data() length:tbs.size()];
        NSData *sig = CFBridgingRelease(
            SecKeyCreateSignature(priv, kSecKeyAlgorithmECDSASignatureMessageX962SHA256,
                                  (__bridge CFDataRef)tbsData, &err));
        CFRelease(priv);
        assert(sig && !err && sig.length > 0);

        identity.certDer = derSeq({
            tbs,
            sigAlg,
            derBitString(static_cast<const uint8_t *>(sig.bytes), sig.length),
        });
        SecCertificateRef parsed = SecCertificateCreateWithData(
            nullptr, (__bridge CFDataRef)[NSData dataWithBytes:identity.certDer.data() length:identity.certDer.size()]);
        assert(parsed != nullptr);
        CFRelease(parsed);

        CC_SHA256(identity.certDer.data(), static_cast<CC_LONG>(identity.certDer.size()), identity.pin.data());
        return identity;
    }
};

std::array<uint8_t, 32> makeProof(uint8_t seed) {
    std::array<uint8_t, 32> p{};
    for (size_t i = 0; i < p.size(); ++i) p[i] = uint8_t((seed + i * 17) | 1);
    return p;
}

ur::DirectTlsConfig makeConfig(const TestIdentity &local, const std::array<uint8_t, 32> &peerPin,
                               const std::array<uint8_t, 32> &proof, uint16_t port, bool loopback = true) {
    ur::DirectTlsConfig cfg{};
    cfg.localIPv4 = kLoopback;
    cfg.remoteIPv4 = kLoopback;
    cfg.port = port;
    cfg.certDer = local.certDer.data();
    cfg.certLen = static_cast<uint32_t>(local.certDer.size());
    cfg.rawKey = local.rawKey.data();
    cfg.rawKeyLen = static_cast<uint32_t>(local.rawKey.size());
    cfg.peerPin = peerPin.data();
    cfg.proof = proof.data();
    cfg.allowLoopback = loopback;
    return cfg;
}

void testLoopbackThroughputAndIntegrity(const TestIdentity &hostId, const TestIdentity &viewerId) {
    const auto proof = makeProof(0x42);
    auto host = std::make_shared<ur::Channel>(kFormat);
    auto viewer = std::make_shared<ur::Channel>(kFormat);

    uint16_t boundPort = 0;
    const auto hostCfg = makeConfig(hostId, viewerId.pin, proof, 0, true);
    assert(host->openDirectHost(hostCfg, &boundPort));
    assert(boundPort >= 1024);
    assert(host->isDirectTls());
    assert(host->openPair() == -1); // Cannot mix socketpair with DirectTls.

    // Mirror Host.mm: start Host reader thread BEFORE viewer dials!
    constexpr uint64_t kFrames = 200;
    constexpr uint32_t kPayloadSize = 64 * 1024;
    constexpr unsigned kPings = 10;

    std::atomic<uint64_t> acksReceived{0};
    std::atomic<unsigned> pingsReceived{0};
    std::atomic<unsigned> pongsReceived{0};

    std::thread hostReader([&] {
        ur::Packet p{};
        while (acksReceived.load() < kFrames || pingsReceived.load() < kPings) {
            assert(host->header(p));
            if (p.kind == ur::ack) {
                const uint64_t expected = acksReceived.load() + 1;
                assert(p.seq == expected);
                acksReceived.store(expected);
            } else if (p.kind == ur::ping) {
                assert(p.seq > 0);
                pingsReceived.fetch_add(1);
                ur::Packet reply{.kind = ur::pong, .seq = p.seq, .display = ur::nowUS()};
                assert(host->send(reply));
            } else {
                assert(false && "unexpected packet kind on host");
            }
        }
    });

    // Delay viewer dial slightly so host reader genuinely waits on handshake completion.
    std::this_thread::sleep_for(std::chrono::milliseconds(20));

    const auto startTime = std::chrono::steady_clock::now();
    const auto viewerCfg = makeConfig(viewerId, hostId.pin, proof, boundPort, true);
    assert(viewer->openDirectViewer(viewerCfg));
    assert(viewer->isDirectTls());

    std::thread hostWriter([&] {
        std::vector<uint8_t> payload(kPayloadSize);
        for (uint64_t seq = 1; seq <= kFrames; ++seq) {
            for (size_t i = 0; i < payload.size(); ++i) {
                payload[i] = static_cast<uint8_t>((seq * 31 + i * 7) & 0xff);
            }
            const auto now = ur::nowUS();
            ur::Packet p{.kind = ur::video, .seq = seq, .display = now, .capture = now,
                         .submit = now, .encoded = now, .size = kPayloadSize};
            if (seq == 1) {
                p.sets[0] = 16;
                p.sets[1] = 16;
                p.sets[2] = 16;
            }
            assert(host->send(p, payload.data()));
        }
    });

    std::thread viewerPinger([&] {
        for (unsigned i = 0; i < kPings; ++i) {
            assert(viewer->send(ur::Packet{.kind = ur::ping}));
            std::this_thread::sleep_for(std::chrono::milliseconds(2));
        }
    });

    std::thread viewerReader([&] {
        std::vector<uint8_t> payload(kPayloadSize);
        uint64_t framesReceived = 0;
        ur::Packet p{};
        while (framesReceived < kFrames || pongsReceived.load() < kPings) {
            assert(viewer->header(p));
            if (p.kind == ur::video) {
                const uint64_t expectedSeq = framesReceived + 1;
                assert(p.validFrame(expectedSeq, true));
                assert(p.size == kPayloadSize);
                assert(viewer->read(payload.data(), p.size));
                for (size_t i = 0; i < payload.size(); ++i) {
                    const uint8_t want = static_cast<uint8_t>((expectedSeq * 31 + i * 7) & 0xff);
                    assert(payload[i] == want);
                }
                framesReceived = expectedSeq;
                assert(viewer->send(ur::Packet{.kind = ur::ack, .seq = expectedSeq}));
            } else if (p.kind == ur::pong) {
                assert(p.seq > 0 && p.display > 0 && p.capture >= p.display);
                pongsReceived.fetch_add(1);
            } else {
                assert(false && "unexpected packet kind on viewer");
            }
        }
    });

    hostWriter.join();
    viewerPinger.join();
    viewerReader.join();
    hostReader.join();

    const double elapsedMs =
        std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - startTime).count();
    assert(acksReceived.load() == kFrames);
    assert(pingsReceived.load() == kPings);
    assert(pongsReceived.load() == kPings);

    host->stop();
    viewer->stop();
    assert(!host->alive() && !viewer->alive());
    std::printf("PASS DirectTls loopback: %llu x 64 KB + %llu ACKs + %u ping/pong in %.1f ms\n",
                kFrames, kFrames, kPings, elapsedMs);
}

void testWrongPeerPin(const TestIdentity &hostId, const TestIdentity &viewerId) {
    const auto proof = makeProof(0x55);
    auto wrongPin = hostId.pin;
    wrongPin[0] ^= 0x01;

    // Case A: viewer has wrong pin for host
    {
        auto host = std::make_shared<ur::Channel>(kFormat);
        auto viewer = std::make_shared<ur::Channel>(kFormat);
        uint16_t port = 0;
        assert(host->openDirectHost(makeConfig(hostId, viewerId.pin, proof, 0), &port));
        assert(viewer->openDirectViewer(makeConfig(viewerId, wrongPin, proof, port)));

        const auto t0 = std::chrono::steady_clock::now();
        ur::Packet p{};
        std::thread hostWait([&] { assert(!host->header(p)); });
        assert(!viewer->send(ur::Packet{.kind = ur::ping}) || !viewer->header(p));
        hostWait.join();
        const double ms = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count();
        assert(ms < 5000.0);
        host->stop();
        viewer->stop();
    }

    // Case B: host has wrong pin for viewer
    {
        auto wrongViewerPin = viewerId.pin;
        wrongViewerPin[31] ^= 0x80;
        auto host = std::make_shared<ur::Channel>(kFormat);
        auto viewer = std::make_shared<ur::Channel>(kFormat);
        uint16_t port = 0;
        assert(host->openDirectHost(makeConfig(hostId, wrongViewerPin, proof, 0), &port));
        assert(viewer->openDirectViewer(makeConfig(viewerId, hostId.pin, proof, port)));

        const auto t0 = std::chrono::steady_clock::now();
        ur::Packet p{};
        std::thread viewerWait([&] { assert(!viewer->header(p)); });
        assert(!host->header(p));
        viewerWait.join();
        const double ms = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count();
        assert(ms < 5000.0);
        host->stop();
        viewer->stop();
    }
    std::puts("PASS DirectTls wrong peerPin rejected on both roles");
}

void testWrongProof(const TestIdentity &hostId, const TestIdentity &viewerId) {
    const auto hostProof = makeProof(0x77);
    auto viewerProof = hostProof;
    viewerProof[15] ^= 0x04;

    auto host = std::make_shared<ur::Channel>(kFormat);
    auto viewer = std::make_shared<ur::Channel>(kFormat);
    uint16_t port = 0;
    assert(host->openDirectHost(makeConfig(hostId, viewerId.pin, hostProof, 0), &port));
    assert(viewer->openDirectViewer(makeConfig(viewerId, hostId.pin, viewerProof, port)));

    const auto t0 = std::chrono::steady_clock::now();
    ur::Packet p{};
    std::thread viewerWait([&] {
        assert(!viewer->header(p));
    });
    assert(!host->header(p));
    viewerWait.join();
    const double ms = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count();
    assert(ms < 5000.0);
    host->stop();
    viewer->stop();
    std::puts("PASS DirectTls mismatched HMAC proof rejected before media");
}

void testConfigAndPolicyRejections(const TestIdentity &hostId, const TestIdentity &viewerId) {
    const auto proof = makeProof(0x91);
    uint16_t port = 0;

    // Self-pin (cert == peerPin) must be rejected synchronously on both roles.
    {
        auto host = std::make_shared<ur::Channel>(kFormat);
        assert(!host->openDirectHost(makeConfig(hostId, hostId.pin, proof, 0), &port));
        assert(!host->isDirectTls());

        auto viewer = std::make_shared<ur::Channel>(kFormat);
        assert(!viewer->openDirectViewer(makeConfig(viewerId, viewerId.pin, proof, 45000)));
        assert(!viewer->isDirectTls());
    }

    // Login / Diagnostics::disabled channel must refuse DirectTls.
    {
        auto loginHost = std::make_shared<ur::Channel>(kFormat, ur::Diagnostics::disabled);
        assert(!loginHost->openDirectHost(makeConfig(hostId, viewerId.pin, proof, 0), &port));
        auto loginViewer = std::make_shared<ur::Channel>(kFormat, ur::Diagnostics::disabled);
        assert(!loginViewer->openDirectViewer(makeConfig(viewerId, hostId.pin, proof, 45000)));
    }

    // Loopback without allowLoopback must be rejected.
    {
        auto host = std::make_shared<ur::Channel>(kFormat);
        assert(!host->openDirectHost(makeConfig(hostId, viewerId.pin, proof, 0, false), &port));
    }

    // Wildcard 0.0.0.0 must be rejected even with allowLoopback=true.
    {
        auto cfg = makeConfig(hostId, viewerId.pin, proof, 0, true);
        cfg.localIPv4 = 0;
        auto host = std::make_shared<ur::Channel>(kFormat);
        assert(!host->openDirectHost(cfg, &port));
    }

    // Expired cert must be rejected synchronously.
    {
        const auto expired = TestIdentity::generate("Uni Remote Expired", 99, true);
        auto host = std::make_shared<ur::Channel>(kFormat);
        assert(!host->openDirectHost(makeConfig(expired, viewerId.pin, proof, 0), &port));
    }

    // Mismatched private key for cert must be rejected synchronously.
    {
        auto cfg = makeConfig(hostId, viewerId.pin, proof, 0);
        cfg.rawKey = viewerId.rawKey.data();
        auto host = std::make_shared<ur::Channel>(kFormat);
        assert(!host->openDirectHost(cfg, &port));
    }

    // Invalid ports, zero proof, zero pin, bad key length.
    {
        auto host = std::make_shared<ur::Channel>(kFormat);
        assert(!host->openDirectHost(makeConfig(hostId, viewerId.pin, proof, 45000), &port)); // server port must be 0
        auto viewer = std::make_shared<ur::Channel>(kFormat);
        assert(!viewer->openDirectViewer(makeConfig(viewerId, hostId.pin, proof, 80))); // client port < 1024
        std::array<uint8_t, 32> zeros{};
        assert(!host->openDirectHost(makeConfig(hostId, zeros, proof, 0), &port));
        assert(!host->openDirectHost(makeConfig(hostId, viewerId.pin, zeros, 0), &port));
        auto badKey = makeConfig(hostId, viewerId.pin, proof, 0);
        badKey.rawKeyLen = 96;
        assert(!host->openDirectHost(badKey, &port));
    }

    std::puts("PASS DirectTls self-pin, login isolation, expired cert, and config rejections");
}

void testMidStreamStopWakesBlockedReadAndSend(const TestIdentity &hostId, const TestIdentity &viewerId) {
    const auto proof = makeProof(0xab);

    // 1) Wake blocked read() and blocked send() during pre-handshake wait.
    {
        auto host = std::make_shared<ur::Channel>(kFormat);
        uint16_t port = 0;
        assert(host->openDirectHost(makeConfig(hostId, viewerId.pin, proof, 0), &port));

        std::atomic<bool> readDone{false}, sendDone{false};
        std::thread reader([&] {
            ur::Packet p{};
            assert(!host->header(p));
            readDone.store(true);
        });
        std::thread writer([&] {
            assert(!host->send(ur::Packet{.kind = ur::ping}));
            sendDone.store(true);
        });

        std::this_thread::sleep_for(std::chrono::milliseconds(50));
        const auto t0 = std::chrono::steady_clock::now();
        host->stop(ur::stopped);
        reader.join();
        writer.join();
        const double wakeMs = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count();
        assert(readDone.load() && sendDone.load() && wakeMs < 500.0);
    }

    // 2) Wake blocked mid-stream read() AND blocked mid-stream send() on stop().
    {
        auto host = std::make_shared<ur::Channel>(kFormat);
        auto viewer = std::make_shared<ur::Channel>(kFormat);
        uint16_t port = 0;
        assert(host->openDirectHost(makeConfig(hostId, viewerId.pin, proof, 0), &port));
        assert(viewer->openDirectViewer(makeConfig(viewerId, hostId.pin, proof, port)));

        // Complete handshake with one ping/pong exchange.
        assert(viewer->send(ur::Packet{.kind = ur::ping}));
        ur::Packet p{};
        assert(host->header(p) && p.kind == ur::ping);
        assert(host->send(ur::Packet{.kind = ur::pong, .seq = p.seq, .display = ur::nowUS()}));
        assert(viewer->header(p) && p.kind == ur::pong);

        // Viewer stops reading (stays silent), so:
        // - hostReader genuinely blocks waiting in read()
        // - hostBurstWriter fills the receive window + TCP buffers and blocks in send()
        std::atomic<bool> hostReadExited{false};
        std::thread hostBlockedRead([&] {
            ur::Packet next{};
            assert(!host->header(next));
            hostReadExited.store(true);
        });

        std::atomic<bool> hostSendExited{false};
        std::thread hostBurstWriter([&] {
            std::vector<uint8_t> big(256 * 1024, 0x5a);
            for (uint64_t seq = 1; seq <= 2000; ++seq) {
                ur::Packet frame{.kind = ur::video, .seq = seq, .display = 1, .capture = 1,
                                 .submit = 1, .encoded = 1, .size = uint32_t(big.size())};
                if (!host->send(frame, big.data())) break;
            }
            hostSendExited.store(true);
        });

        std::this_thread::sleep_for(std::chrono::milliseconds(60));
        const auto t0 = std::chrono::steady_clock::now();
        host->stop(ur::stopped);
        viewer->stop(ur::stopped);
        // Idempotent duplicate stop from concurrent caller.
        host->stop(ur::ioError);
        viewer->stop(ur::ioError);

        hostBlockedRead.join();
        hostBurstWriter.join();
        const double wakeMs = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count();
        assert(hostReadExited.load() && hostSendExited.load() && wakeMs < 500.0);
    }

    std::puts("PASS DirectTls mid-stream stop() wakes blocked read() and send() cleanly");
}

void testAudioLanePriorityAndNonBlockingDrop(const TestIdentity &hostId, const TestIdentity &viewerId) {
    const auto proof = makeProof(0xcd);
    auto host = std::make_shared<ur::Channel>(kFormat);
    auto viewer = std::make_shared<ur::Channel>(kFormat);

    uint16_t port = 0;
    assert(host->openDirectHost(makeConfig(hostId, viewerId.pin, proof, 0), &port));
    assert(viewer->openDirectViewer(makeConfig(viewerId, hostId.pin, proof, port)));

    // Establish handshake before testing lanes.
    assert(viewer->send(ur::Packet{.kind = ur::ping}));
    ur::Packet p{};
    assert(host->header(p) && p.kind == ur::ping);
    assert(host->send(ur::Packet{.kind = ur::pong, .seq = p.seq, .display = ur::nowUS()}));
    assert(viewer->header(p) && p.kind == ur::pong);

    auto makeAudio = [](uint64_t seq) {
        const uint64_t now = ur::nowUS();
        ur::Packet pkt{};
        pkt.kind = ur::audio;
        pkt.seq = seq;
        pkt.capture = now;
        pkt.encoded = now;
        pkt.sets[0] = ur::audioSampleRate;
        pkt.sets[1] = ur::audioChannels;
        pkt.sets[2] = ur::audioCodecPcm16 | (seq == 1 ? ur::audioFlagDiscontinuity : 0u);
        pkt.size = ur::audioFrameBytes;
        assert(pkt.validAudio());
        return pkt;
    };

    // 1. Clean-pipe audio delivery integrity alongside video.
    {
        std::vector<uint8_t> pcm(ur::audioFrameBytes);
        for (size_t i = 0; i < pcm.size(); ++i) pcm[i] = uint8_t((i * 19 + 3) & 0xff);
        for (uint64_t seq = 1; seq <= 4; ++seq) {
            assert(host->sendAudio(makeAudio(seq), pcm.data()) == ur::AudioSendResult::sent);
        }
        std::vector<uint8_t> rx(ur::audioFrameBytes);
        for (uint64_t seq = 1; seq <= 4; ++seq) {
            ur::Packet hdr{};
            assert(viewer->header(hdr) && hdr.kind == ur::audio && hdr.validAudio() && hdr.seq == seq);
            assert(viewer->read(rx.data(), hdr.size));
            assert(std::memcmp(rx.data(), pcm.data(), pcm.size()) == 0);
        }
    }

    // 2. Saturate TCP send buffer while viewer pauses reading so bulk video frames queue
    //    behind kMaxNwInflight=2. Verify:
    //    (a) control (pong) & audio jump ahead of queued bulk frames,
    //    (b) >4 audio packets drop immediately WITHOUT blocking and WITHOUT killing the link!
    constexpr uint32_t kBigFrameBytes = 512 * 1024;
    std::vector<uint8_t> bigFrame(kBigFrameBytes, 0x3c);
    std::vector<uint8_t> audioBytes(ur::audioFrameBytes, 0x7a);

    // Fill socket buffers + DirectTls bulkQueue_ from a background writer so the writer blocks
    // at kMaxInflightSends (8) with 2 in nw_connection_send and 6 queued in bulkQueue_.
    std::atomic<uint64_t> bulkAttempted{0};
    std::atomic<bool> stopBulk{false};
    std::thread bulkFlood([&] {
        for (uint64_t seq = 1; seq <= 64 && !stopBulk.load(); ++seq) {
            const uint64_t now = ur::nowUS();
            ur::Packet frame{.kind = ur::video, .seq = seq, .display = now, .capture = now,
                             .submit = now, .encoded = now, .size = kBigFrameBytes};
            if (seq == 1) { frame.sets[0] = 16; frame.sets[1] = 16; frame.sets[2] = 16; }
            bulkAttempted.store(seq, std::memory_order_release);
            if (!host->send(frame, bigFrame.data())) break;
        }
    });

    // Wait briefly for the TCP send window + kRecvHighWater + bulkQueue_ to saturate.
    std::this_thread::sleep_for(std::chrono::milliseconds(150));

    // Send 12 audio packets back-to-back while bulk is stalled:
    // MUST return in milliseconds (zero blocking), hit AudioSendResult::dropped on cap-4,
    // and MUST NOT kill the link!
    unsigned audioSent = 0, audioDropped = 0;
    const auto audioT0 = std::chrono::steady_clock::now();
    for (uint64_t i = 0; i < 12; ++i) {
        const auto res = host->sendAudio(makeAudio(100 + i), audioBytes.data());
        assert(res != ur::AudioSendResult::closed);
        if (res == ur::AudioSendResult::sent) ++audioSent;
        else if (res == ur::AudioSendResult::dropped) ++audioDropped;
    }
    const double audioElapsedMs =
        std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - audioT0).count();
    assert(audioElapsedMs < 100.0);
    assert(audioSent >= 1 && audioSent <= ur::direct_tls::maxQueuedAudio);
    assert(audioDropped >= 12 - ur::direct_tls::maxQueuedAudio);
    assert(host->alive());

    // Enqueue a high-priority control pong AFTER bulk video frames are already queued.
    const uint64_t priorityTag = 0x12345678ULL;
    assert(host->send(ur::Packet{.kind = ur::pong, .seq = priorityTag, .display = ur::nowUS()}));

    // Tell bulkFlood to stop queuing new frames after its current blocked send completes,
    // then drain everything on the viewer and verify ordering + zero corruption!
    stopBulk.store(true);
    std::vector<uint8_t> drainBuf(kBigFrameBytes);
    uint64_t videosSeen = 0;
    uint64_t videoBeforePong = UINT64_MAX;
    uint64_t videoBeforeFirstAudio = UINT64_MAX;
    unsigned audioSeen = 0;
    bool pongSeen = false;

    std::thread viewerDrainer([&] {
        ur::Packet hdr{};
        while (!pongSeen || audioSeen < audioSent || videosSeen < bulkAttempted.load(std::memory_order_acquire)) {
            assert(viewer->header(hdr));
            if (hdr.kind == ur::video) {
                assert(hdr.size == kBigFrameBytes);
                assert(viewer->read(drainBuf.data(), hdr.size));
                ++videosSeen;
            } else if (hdr.kind == ur::audio) {
                assert(hdr.validAudio() && hdr.size == ur::audioFrameBytes);
                assert(viewer->read(drainBuf.data(), hdr.size));
                if (audioSeen == 0) videoBeforeFirstAudio = videosSeen;
                ++audioSeen;
            } else if (hdr.kind == ur::pong) {
                if (hdr.seq == priorityTag) {
                    pongSeen = true;
                    videoBeforePong = videosSeen;
                }
            } else {
                assert(false && "unexpected packet kind during priority drain");
            }
        }
    });

    bulkFlood.join();
    viewerDrainer.join();

    const uint64_t totalVideos = bulkAttempted.load(std::memory_order_acquire);
    assert(pongSeen && audioSeen == audioSent && videosSeen == totalVideos);
    // Priority proof: both control pong and audio overtook queued bulk frames!
    assert(videoBeforePong < totalVideos);
    assert(videoBeforeFirstAudio < totalVideos);
    assert(videoBeforePong <= videoBeforeFirstAudio);
    assert(host->alive() && viewer->alive());

    // Link remains healthy after congestion drops: verify fresh ping/pong + audio.
    assert(viewer->send(ur::Packet{.kind = ur::ping}));
    assert(host->header(p) && p.kind == ur::ping);
    assert(host->send(ur::Packet{.kind = ur::pong, .seq = p.seq, .display = ur::nowUS()}));
    assert(viewer->header(p) && p.kind == ur::pong);
    assert(host->sendAudio(makeAudio(999), audioBytes.data()) == ur::AudioSendResult::sent);
    assert(viewer->header(p) && p.kind == ur::audio && p.seq == 999);
    assert(viewer->read(drainBuf.data(), p.size));

    host->stop(ur::stopped);
    viewer->stop(ur::stopped);
    assert(host->sendAudio(makeAudio(1000), audioBytes.data()) == ur::AudioSendResult::closed);
    std::printf("PASS DirectTls 3-lane priority (pong@vid %llu, audio@vid %llu / %llu) & cap-4 drop (%u sent, %u dropped in %.2f ms)\n",
                videoBeforePong, videoBeforeFirstAudio, totalVideos, audioSent, audioDropped, audioElapsedMs);
}

} // namespace

int main() {
    @autoreleasepool {
        const auto hostId = TestIdentity::generate("Uni Remote Direct Host", 1);
        const auto viewerId = TestIdentity::generate("Uni Remote Direct Viewer", 2);

        testConfigAndPolicyRejections(hostId, viewerId);
        testLoopbackThroughputAndIntegrity(hostId, viewerId);
        testWrongPeerPin(hostId, viewerId);
        testWrongProof(hostId, viewerId);
        testMidStreamStopWakesBlockedReadAndSend(hostId, viewerId);
        testAudioLanePriorityAndNonBlockingDrop(hostId, viewerId);
    }
    return 0;
}
