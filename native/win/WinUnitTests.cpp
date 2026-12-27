#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <winsock2.h>
#include <windows.h>

#ifdef X509_NAME
#undef X509_NAME
#endif
#ifdef X509_EXTENSIONS
#undef X509_EXTENSIONS
#endif
#ifdef X509_CERT_PAIR
#undef X509_CERT_PAIR
#endif

#include <openssl/bn.h>
#include <openssl/ec.h>
#include <openssl/evp.h>
#include <openssl/nid.h>
#include <openssl/rand.h>
#include <openssl/sha.h>
#include <openssl/x509.h>

#include "AudioWin.hpp"
#include "DirectTls.hpp"
#include "DirectTlsWin.hpp"
#include "HevcBitstream.hpp"
#include "LocalNetworkWin.hpp"
#include "MetricsCore.hpp"
#include "Packet.hpp"

#include <array>
#include <cassert>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <limits>
#include <string>
#include <thread>
#include <vector>

namespace {

struct TestIdentity {
    std::vector<uint8_t> certDer;
    std::array<uint8_t, 97> rawKey{};
    std::array<uint8_t, 32> pin{};
};

bool generateSelfSignedP256(const char *cn, TestIdentity &out) {
    EC_KEY *ec = EC_KEY_new_by_curve_name(NID_X9_62_prime256v1);
    if (!ec || EC_KEY_generate_key(ec) != 1) {
        if (ec) EC_KEY_free(ec);
        return false;
    }

    const EC_GROUP *grp = EC_KEY_get0_group(ec);
    const EC_POINT *pub = EC_KEY_get0_public_key(ec);
    const BIGNUM *priv = EC_KEY_get0_private_key(ec);
    if (!grp || !pub || !priv) {
        EC_KEY_free(ec);
        return false;
    }

    const size_t octLen = EC_POINT_point2oct(
        grp, pub, POINT_CONVERSION_UNCOMPRESSED, out.rawKey.data(), 65, nullptr);
    if (octLen != 65 || out.rawKey[0] != 0x04) {
        EC_KEY_free(ec);
        return false;
    }
    if (BN_bn2bin_padded(out.rawKey.data() + 65, 32, priv) != 1) {
        EC_KEY_free(ec);
        return false;
    }

    EVP_PKEY *pkey = EVP_PKEY_new();
    if (!pkey || EVP_PKEY_assign_EC_KEY(pkey, ec) != 1) {
        if (!pkey) EC_KEY_free(ec);
        else EVP_PKEY_free(pkey);
        return false;
    }

    X509 *x = X509_new();
    if (!x) {
        EVP_PKEY_free(pkey);
        return false;
    }

    X509_set_version(x, 2);
    ASN1_INTEGER_set(X509_get_serialNumber(x), 1);
    X509_gmtime_adj(X509_get_notBefore(x), -60);
    X509_gmtime_adj(X509_get_notAfter(x), 86400);
    X509_set_pubkey(x, pkey);

    X509_NAME *name = X509_get_subject_name(x);
    X509_NAME_add_entry_by_txt(
        name, "CN", MBSTRING_ASC,
        reinterpret_cast<const unsigned char *>(cn), -1, -1, 0);
    X509_set_issuer_name(x, name);

    if (X509_sign(x, pkey, EVP_sha256()) <= 0) {
        X509_free(x);
        EVP_PKEY_free(pkey);
        return false;
    }

    const int derLen = i2d_X509(x, nullptr);
    if (derLen <= 0) {
        X509_free(x);
        EVP_PKEY_free(pkey);
        return false;
    }
    out.certDer.resize(static_cast<size_t>(derLen));
    uint8_t *p = out.certDer.data();
    i2d_X509(x, &p);

    SHA256(out.certDer.data(), out.certDer.size(), out.pin.data());

    X509_free(x);
    EVP_PKEY_free(pkey);
    return true;
}

bool testHevcBitstreamRoundTrip() {
    // Minimal synthetic HEVC VPS(32), SPS(33), PPS(34), AUD(35), IDR_W_RADL(19) with 3-byte & 4-byte start codes.
    const std::vector<uint8_t> idrAnnexB = {
        0x00, 0x00, 0x00, 0x01, 0x46, 0x01, 0x50,                         // AUD (35) - must be stripped
        0x00, 0x00, 0x00, 0x01, 0x40, 0x01, 0x0c, 0x01, 0xff, 0x80,       // VPS (32)
        0x00, 0x00, 0x01,       0x42, 0x01, 0x01, 0x01, 0x60, 0x00, 0x80, // SPS (33)
        0x00, 0x00, 0x01,       0x44, 0x01, 0xc0, 0x73,                   // PPS (34)
        0x00, 0x00, 0x00, 0x01, 0x26, 0x01, 0xaf, 0x11, 0x22, 0x33,       // IDR_W_RADL (19)
    };

    ur::HevcParamSetCache cache;
    std::vector<uint8_t> hvcc;
    std::array<uint32_t, 3> sets{};
    bool isSync = false;

    if (!ur::annexBToHvcc(idrAnnexB.data(), idrAnnexB.size(), hvcc, sets, isSync, &cache)) {
        std::fprintf(stderr, "FAIL: annexBToHvcc(IDR) returned false\n");
        return false;
    }
    if (!isSync || sets[0] != 6 || sets[1] != 7 || sets[2] != 4) {
        std::fprintf(stderr, "FAIL: unexpected IDR sets {%u,%u,%u} isSync=%d\n",
                     sets[0], sets[1], sets[2], isSync ? 1 : 0);
        return false;
    }

    const size_t prefix = static_cast<size_t>(sets[0]) + sets[1] + sets[2];
    if (!ur::validHevcHvccSample(hvcc.data() + prefix, hvcc.size() - prefix, true)) {
        std::fprintf(stderr, "FAIL: validHevcHvccSample rejected IDR body\n");
        return false;
    }

    // Round-trip back to Annex-B and back to HVCC.
    std::vector<uint8_t> roundTripAnnexB;
    if (!ur::hvccToAnnexB(hvcc.data(), hvcc.size(), sets, roundTripAnnexB)) {
        std::fprintf(stderr, "FAIL: hvccToAnnexB(IDR) returned false\n");
        return false;
    }
    std::vector<uint8_t> hvcc2;
    std::array<uint32_t, 3> sets2{};
    bool isSync2 = false;
    if (!ur::annexBToHvcc(roundTripAnnexB.data(), roundTripAnnexB.size(), hvcc2, sets2, isSync2)) {
        std::fprintf(stderr, "FAIL: second annexBToHvcc(IDR) failed\n");
        return false;
    }
    if (hvcc != hvcc2 || sets != sets2 || !isSync2) {
        std::fprintf(stderr, "FAIL: IDR round-trip mismatch\n");
        return false;
    }

    // Non-sync TRAIL_R (type 1) delta frame.
    const std::vector<uint8_t> deltaAnnexB = {
        0x00, 0x00, 0x01, 0x02, 0x01, 0xde, 0xad, 0xbe, 0xef,
    };
    std::vector<uint8_t> deltaHvcc;
    std::array<uint32_t, 3> deltaSets{};
    bool deltaSync = true;
    if (!ur::annexBToHvcc(deltaAnnexB.data(), deltaAnnexB.size(), deltaHvcc, deltaSets, deltaSync, &cache)) {
        std::fprintf(stderr, "FAIL: annexBToHvcc(delta) failed\n");
        return false;
    }
    if (deltaSync || deltaSets[0] || deltaSets[1] || deltaSets[2] ||
        !ur::validHevcHvccSample(deltaHvcc.data(), deltaHvcc.size(), false)) {
        std::fprintf(stderr, "FAIL: delta HVCC validation failed\n");
        return false;
    }

    // Verify ur::Packet validation on seq 1 (IDR) and seq 2 (delta).
    ur::Packet p1{};
    p1.kind = ur::video;
    p1.seq = 1;
    p1.capture = 1000;
    p1.submit = 1100;
    p1.encoded = 2500;
    std::memcpy(p1.sets, sets.data(), sizeof(p1.sets));
    p1.size = static_cast<uint32_t>(hvcc.size());
    if (!p1.validFrame(1, true)) {
        std::fprintf(stderr, "FAIL: Packet::validFrame rejected valid IDR packet\n");
        return false;
    }

    ur::Packet p2{};
    p2.kind = ur::video;
    p2.seq = 2;
    p2.capture = 17667;
    p2.submit = 17700;
    p2.encoded = 19100;
    p2.size = static_cast<uint32_t>(deltaHvcc.size());
    if (!p2.validFrame(2, true)) {
        std::fprintf(stderr, "FAIL: Packet::validFrame rejected valid delta packet\n");
        return false;
    }

    std::printf("PASS: HevcBitstream Annex-B <-> HVCC round-trip + Packet validation\n");
    return true;
}

bool testDirectTlsLoopback() {
    TestIdentity hostId, viewerId;
    if (!generateSelfSignedP256("UniRemoteTestHost", hostId) ||
        !generateSelfSignedP256("UniRemoteTestViewer", viewerId)) {
        std::fprintf(stderr, "FAIL: generateSelfSignedP256 failed\n");
        return false;
    }

    std::array<uint8_t, 32> proof{};
    if (RAND_bytes(proof.data(), static_cast<int>(proof.size())) != 1) return false;

    auto server = ur::DirectTls::create();
    auto client = ur::DirectTls::create();

    ur::DirectTlsConfig sCfg{};
    sCfg.localIPv4 = 0x7f000001u;
    sCfg.remoteIPv4 = 0x7f000001u;
    sCfg.port = 0;
    sCfg.certDer = hostId.certDer.data();
    sCfg.certLen = static_cast<uint32_t>(hostId.certDer.size());
    sCfg.rawKey = hostId.rawKey.data();
    sCfg.rawKeyLen = static_cast<uint32_t>(hostId.rawKey.size());
    sCfg.peerPin = viewerId.pin.data();
    sCfg.proof = proof.data();
    sCfg.allowLoopback = true;

    uint16_t port = 0;
    if (!server->openServer(sCfg, &port) || port < 1024) {
        std::fprintf(stderr, "FAIL: DirectTls::openServer failed\n");
        return false;
    }

    ur::DirectTlsConfig cCfg{};
    cCfg.localIPv4 = 0x7f000001u;
    cCfg.remoteIPv4 = 0x7f000001u;
    cCfg.port = port;
    cCfg.certDer = viewerId.certDer.data();
    cCfg.certLen = static_cast<uint32_t>(viewerId.certDer.size());
    cCfg.rawKey = viewerId.rawKey.data();
    cCfg.rawKeyLen = static_cast<uint32_t>(viewerId.rawKey.size());
    cCfg.peerPin = hostId.pin.data();
    cCfg.proof = proof.data();
    cCfg.allowLoopback = true;

    if (!client->openClient(cCfg)) {
        std::fprintf(stderr, "FAIL: DirectTls::openClient failed\n");
        server->stop(ur::stopped);
        return false;
    }

    // Exchange ur::Packet (72 bytes) + 128 KB payload server->client and ACK client->server.
    const std::vector<uint8_t> payload(128 * 1024, 0x5Au);
    ur::Packet txFrame{};
    txFrame.kind = ur::video;
    txFrame.seq = 1;
    txFrame.capture = 10000;
    txFrame.submit = 10100;
    txFrame.encoded = 12000;
    txFrame.sets[0] = 24;
    txFrame.sets[1] = 48;
    txFrame.sets[2] = 16;
    txFrame.size = static_cast<uint32_t>(payload.size());
    txFrame.input = 42;

    bool serverOk = false;
    std::thread serverThread([&]() {
        if (!server->send(&txFrame, sizeof(txFrame), payload.data(), payload.size())) return;
        ur::Packet rxAck{};
        int reason = 0;
        if (!server->read(&rxAck, sizeof(rxAck), &reason)) return;
        serverOk = (rxAck.magic == ur::packetMagic && rxAck.kind == ur::ack && rxAck.seq == 1);
    });

    ur::Packet rxFrame{};
    std::vector<uint8_t> rxPayload(payload.size());
    int errReason = 0;
    bool clientOk = client->read(&rxFrame, sizeof(rxFrame), &errReason) &&
                    rxFrame.magic == ur::packetMagic &&
                    rxFrame.kind == ur::video &&
                    rxFrame.seq == 1 &&
                    rxFrame.size == payload.size() &&
                    rxFrame.input == 42 &&
                    client->read(rxPayload.data(), rxPayload.size(), &errReason) &&
                    rxPayload == payload;

    if (clientOk) {
        ur::Packet txAck{};
        txAck.kind = ur::ack;
        txAck.seq = 1;
        clientOk = client->send(&txAck, sizeof(txAck), nullptr, 0);
    }

    serverThread.join();

    ur::win::TcpTelemetry tcp{};
    const bool gotTcp = ur::win::queryDirectTlsTcpTelemetry(server, tcp);

    client->stop(ur::stopped);
    server->stop(ur::stopped);

    if (!clientOk || !serverOk) {
        std::fprintf(stderr, "FAIL: DirectTls loopback packet exchange failed (client=%d server=%d)\n",
                     clientOk ? 1 : 0, serverOk ? 1 : 0);
        return false;
    }

    std::printf("PASS: DirectTls TLS 1.3 mTLS loopback handshake + 128KB packet exchange (port=%u, tcpInfo=%d)\n",
                port, gotTcp ? 1 : 0);
    return true;
}

bool testDirectTlsRejectsBadProof() {
    TestIdentity hostId, viewerId;
    if (!generateSelfSignedP256("UniRemoteHostNeg", hostId) ||
        !generateSelfSignedP256("UniRemoteViewerNeg", viewerId)) {
        return false;
    }

    std::array<uint8_t, 32> proofA{}, proofB{};
    RAND_bytes(proofA.data(), 32);
    proofB = proofA;
    proofB[0] ^= 0xFF;

    auto server = ur::DirectTls::create();
    auto client = ur::DirectTls::create();

    ur::DirectTlsConfig sCfg{};
    sCfg.localIPv4 = 0x7f000001u;
    sCfg.remoteIPv4 = 0x7f000001u;
    sCfg.certDer = hostId.certDer.data();
    sCfg.certLen = static_cast<uint32_t>(hostId.certDer.size());
    sCfg.rawKey = hostId.rawKey.data();
    sCfg.rawKeyLen = 97;
    sCfg.peerPin = viewerId.pin.data();
    sCfg.proof = proofA.data();
    sCfg.allowLoopback = true;

    uint16_t port = 0;
    if (!server->openServer(sCfg, &port)) return false;

    ur::DirectTlsConfig cCfg{};
    cCfg.localIPv4 = 0x7f000001u;
    cCfg.remoteIPv4 = 0x7f000001u;
    cCfg.port = port;
    cCfg.certDer = viewerId.certDer.data();
    cCfg.certLen = static_cast<uint32_t>(viewerId.certDer.size());
    cCfg.rawKey = viewerId.rawKey.data();
    cCfg.rawKeyLen = 97;
    cCfg.peerPin = hostId.pin.data();
    cCfg.proof = proofB.data();
    cCfg.allowLoopback = true;

    if (!client->openClient(cCfg)) {
        server->stop(ur::stopped);
        return false;
    }

    ur::Packet dummy{};
    int sErr = 0, cErr = 0;
    std::thread t([&]() {
        const bool ok = server->read(&dummy, sizeof(dummy), &sErr);
        if (ok) sErr = 0;
    });
    const bool cOk = client->read(&dummy, sizeof(dummy), &cErr);
    t.join();

    client->stop(ur::stopped);
    server->stop(ur::stopped);

    if (cOk || sErr == 0) {
        std::fprintf(stderr, "FAIL: DirectTls accepted mismatched exporter proof!\n");
        return false;
    }
    std::printf("PASS: DirectTls rejected mismatched exporter proof (sErr=%d cErr=%d)\n", sErr, cErr);
    return true;
}

bool testDirectTlsRejectsBadPin() {
    TestIdentity hostId, viewerId, rogueId;
    if (!generateSelfSignedP256("UniRemoteHostPin", hostId) ||
        !generateSelfSignedP256("UniRemoteViewerPin", viewerId) ||
        !generateSelfSignedP256("UniRemoteRoguePin", rogueId)) {
        return false;
    }

    std::array<uint8_t, 32> proof{};
    RAND_bytes(proof.data(), 32);

    auto server = ur::DirectTls::create();
    auto client = ur::DirectTls::create();

    ur::DirectTlsConfig sCfg{};
    sCfg.localIPv4 = 0x7f000001u;
    sCfg.remoteIPv4 = 0x7f000001u;
    sCfg.certDer = hostId.certDer.data();
    sCfg.certLen = static_cast<uint32_t>(hostId.certDer.size());
    sCfg.rawKey = hostId.rawKey.data();
    sCfg.rawKeyLen = 97;
    sCfg.peerPin = viewerId.pin.data(); // Expects viewerId, NOT rogueId
    sCfg.proof = proof.data();
    sCfg.allowLoopback = true;

    uint16_t port = 0;
    if (!server->openServer(sCfg, &port)) return false;

    ur::DirectTlsConfig cCfg{};
    cCfg.localIPv4 = 0x7f000001u;
    cCfg.remoteIPv4 = 0x7f000001u;
    cCfg.port = port;
    cCfg.certDer = rogueId.certDer.data();
    cCfg.certLen = static_cast<uint32_t>(rogueId.certDer.size());
    cCfg.rawKey = rogueId.rawKey.data();
    cCfg.rawKeyLen = 97;
    cCfg.peerPin = hostId.pin.data();
    cCfg.proof = proof.data();
    cCfg.allowLoopback = true;

    if (!client->openClient(cCfg)) {
        server->stop(ur::stopped);
        return false;
    }

    ur::Packet dummy{};
    int sErr = 0, cErr = 0;
    std::thread t([&]() {
        if (server->read(&dummy, sizeof(dummy), &sErr)) sErr = 0;
    });
    const bool cOk = client->read(&dummy, sizeof(dummy), &cErr);
    t.join();

    client->stop(ur::stopped);
    server->stop(ur::stopped);

    if (cOk || sErr == 0) {
        std::fprintf(stderr, "FAIL: DirectTls accepted mismatched peer certificate pin!\n");
        return false;
    }
    std::printf("PASS: DirectTls rejected mismatched peer pin (sErr=%d cErr=%d)\n", sErr, cErr);
    return true;
}

bool testWaitDirectTlsHandshake() {
    std::shared_ptr<ur::DirectTls> empty;
    if (ur::win::waitDirectTlsHandshake(empty, 10)) {
        std::fprintf(stderr, "FAIL: waitDirectTlsHandshake(nullptr) returned true\n");
        return false;
    }

    TestIdentity hostId, viewerId;
    if (!generateSelfSignedP256("UniRemoteHostWait", hostId) ||
        !generateSelfSignedP256("UniRemoteViewerWait", viewerId)) {
        std::fprintf(stderr, "FAIL: generateSelfSignedP256 failed in waitHandshake test\n");
        return false;
    }

    std::array<uint8_t, 32> proof{};
    if (RAND_bytes(proof.data(), static_cast<int>(proof.size())) != 1) return false;

    auto server = ur::DirectTls::create();
    auto client = ur::DirectTls::create();

    ur::DirectTlsConfig sCfg{};
    sCfg.localIPv4 = 0x7f000001u;
    sCfg.remoteIPv4 = 0x7f000001u;
    sCfg.port = 0;
    sCfg.certDer = hostId.certDer.data();
    sCfg.certLen = static_cast<uint32_t>(hostId.certDer.size());
    sCfg.rawKey = hostId.rawKey.data();
    sCfg.rawKeyLen = static_cast<uint32_t>(hostId.rawKey.size());
    sCfg.peerPin = viewerId.pin.data();
    sCfg.proof = proof.data();
    sCfg.allowLoopback = true;

    uint16_t port = 0;
    if (!server->openServer(sCfg, &port) || port < 1024) {
        std::fprintf(stderr, "FAIL: openServer failed in waitHandshake test\n");
        return false;
    }

    // Before any client connects, a short wait must time out cleanly without closing server.
    if (ur::win::waitDirectTlsHandshake(server, 40)) {
        std::fprintf(stderr, "FAIL: waitDirectTlsHandshake succeeded before client connected\n");
        server->stop(ur::stopped);
        return false;
    }

    ur::DirectTlsConfig cCfg{};
    cCfg.localIPv4 = 0x7f000001u;
    cCfg.remoteIPv4 = 0x7f000001u;
    cCfg.port = port;
    cCfg.certDer = viewerId.certDer.data();
    cCfg.certLen = static_cast<uint32_t>(viewerId.certDer.size());
    cCfg.rawKey = viewerId.rawKey.data();
    cCfg.rawKeyLen = static_cast<uint32_t>(viewerId.rawKey.size());
    cCfg.peerPin = hostId.pin.data();
    cCfg.proof = proof.data();
    cCfg.allowLoopback = true;

    if (!client->openClient(cCfg)) {
        std::fprintf(stderr, "FAIL: openClient failed in waitHandshake test\n");
        server->stop(ur::stopped);
        return false;
    }

    if (!ur::win::waitDirectTlsHandshake(server, 5000) ||
        !ur::win::waitDirectTlsHandshake(client, 5000) ||
        !ur::win::waitDirectTlsHandshake(server, 0)) {
        std::fprintf(stderr, "FAIL: waitDirectTlsHandshake failed after client connected\n");
        client->stop(ur::stopped);
        server->stop(ur::stopped);
        return false;
    }

    // After stop(), waitDirectTlsHandshake must immediately return false.
    server->stop(ur::stopped);
    client->stop(ur::stopped);
    if (ur::win::waitDirectTlsHandshake(server, 100)) {
        std::fprintf(stderr, "FAIL: waitDirectTlsHandshake returned true after stop\n");
        return false;
    }

    // Stopping while another thread is blocked inside waitDirectTlsHandshake must wake promptly.
    auto server2 = ur::DirectTls::create();
    uint16_t port2 = 0;
    if (!server2->openServer(sCfg, &port2) || port2 < 1024) {
        std::fprintf(stderr, "FAIL: openServer(2) failed in waitHandshake test\n");
        return false;
    }
    std::thread stopper([&]() {
        Sleep(40);
        server2->stop(ur::stopped);
    });
    const auto t0 = std::chrono::steady_clock::now();
    const bool waited = ur::win::waitDirectTlsHandshake(server2, 5000);
    const auto elapsedMs = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::steady_clock::now() - t0).count();
    stopper.join();

    if (waited || elapsedMs >= 2000) {
        std::fprintf(stderr, "FAIL: waitDirectTlsHandshake did not wake cleanly on stop (ok=%d elapsed=%lldms)\n",
                     waited ? 1 : 0, static_cast<long long>(elapsedMs));
        return false;
    }

    std::printf("PASS: waitDirectTlsHandshake timeout, connect, and prompt stop wakeup (%lldms)\n",
                static_cast<long long>(elapsedMs));
    return true;
}

bool testLocalNetworkWin() {
    const ur::win::LAN lan{0xC0A8006Au, 0xFFFFFF00u}; // 192.168.0.106/24
    if (!lan.valid() || !lan.contains(0xC0A8006Eu) || lan.contains(0xC0A8006Au) || lan.contains(0x08080808u)) {
        std::fprintf(stderr, "FAIL: LAN subnet validation failed\n");
        return false;
    }

    const int phys192 = ur::win::adapterPriority(
        L"Ethernet", L"Intel(R) Ethernet Controller (3) I225-V", IF_TYPE_ETHERNET_CSMACD, 0xC0A8006Au);
    const int phys10 = ur::win::adapterPriority(
        L"WLAN", L"Intel(R) Wi-Fi 6E AX211 160MHz", IF_TYPE_IEEE80211, 0x0A000005u);
    const int phys172 = ur::win::adapterPriority(
        L"Ethernet 2", L"Realtek PCIe 2.5GbE Family Controller", IF_TYPE_ETHERNET_CSMACD, 0xAC100105u);
    const int virtWsl = ur::win::adapterPriority(
        L"vEthernet (WSL)", L"Hyper-V Virtual Ethernet Adapter", IF_TYPE_ETHERNET_CSMACD, 0xAC181001u);
    const int virtClash = ur::win::adapterPriority(
        L"Clash", L"Wintun Userspace Tunnel", IF_TYPE_PROP_VIRTUAL, 0xC6120001u);
    const int virtVmware = ur::win::adapterPriority(
        L"VMware Network Adapter VMnet8", L"VMware Virtual Ethernet Adapter for VMnet8",
        IF_TYPE_ETHERNET_CSMACD, 0xC0A8EA01u);
    const int linkLocal = ur::win::adapterPriority(
        L"Ethernet 3", L"Realtek USB GbE Family Controller", IF_TYPE_ETHERNET_CSMACD, 0xA9FE0102u);

    if (!(phys192 < phys10 && phys10 < phys172 && phys172 < virtWsl &&
          virtWsl == virtClash && virtClash == virtVmware && virtVmware < linkLocal)) {
        std::fprintf(stderr, "FAIL: unexpected adapter priority order (%d,%d,%d,%d,%d,%d,%d)\n",
                     phys192, phys10, phys172, virtWsl, virtClash, virtVmware, linkLocal);
        return false;
    }

    const auto nets = ur::win::localNetworks();
    if (nets.size() > ur::win::kMaxLocalNetworks) {
        std::fprintf(stderr, "FAIL: localNetworks() exceeded kMaxLocalNetworks (%zu)\n", nets.size());
        return false;
    }
    for (const auto &net : nets) {
        if (!net.valid()) {
            std::fprintf(stderr, "FAIL: localNetworks() returned invalid LAN entry\n");
            return false;
        }
    }

    std::printf("PASS: LocalNetworkWin adapter prioritization & enumeration (count=%zu, cap=%zu)\n",
                nets.size(), ur::win::kMaxLocalNetworks);
    return true;
}

bool testAudioPcmConverter() {
    using namespace ur::win::audio;

    // 1. Native 48 kHz Int16 stereo fast path.
    AudioPcmConverter conv;
    PcmInputFormat fmt{};
    fmt.sampleFormat = AudioSampleFormat::Int16;
    fmt.sampleRate = 48000u;
    fmt.channels = 2u;
    fmt.blockAlign = 4u;
    if (!conv.configure(fmt)) {
        std::fprintf(stderr, "FAIL: configure(Int16 48k stereo) failed\n");
        return false;
    }
    const std::array<int16_t, 8> src16 = {0, 1, -1, 12345, -12345, 32767, -32768, 500};
    std::vector<int16_t> out;
    const size_t n16 = conv.convert(
        reinterpret_cast<const uint8_t *>(src16.data()), 4u, false, out);
    if (n16 != 4u || out.size() != src16.size() ||
        std::memcmp(out.data(), src16.data(), sizeof(src16)) != 0) {
        std::fprintf(stderr, "FAIL: Int16 48k fast path mismatch\n");
        return false;
    }
    // Silent flag must ignore nullptr srcData and output exact zeros.
    const size_t nSil = conv.convert(nullptr, 4u, true, out);
    if (nSil != 4u || out.size() != 8u || peakAbsInt16(out.data(), out.size()) != 0) {
        std::fprintf(stderr, "FAIL: Int16 silent fast path mismatch\n");
        return false;
    }

    // 2. Float32 stereo clamping (including >1.0, <-1.0, NaN, +Inf, -Inf).
    fmt.sampleFormat = AudioSampleFormat::Float32;
    fmt.sampleRate = 48000u;
    fmt.channels = 2u;
    fmt.blockAlign = 8u;
    if (!conv.configure(fmt)) return false;
    const float nanVal = std::numeric_limits<float>::quiet_NaN();
    const float infVal = std::numeric_limits<float>::infinity();
    const std::array<float, 8> srcF32 = {
        1.75f, -2.5f,
        0.5f, -0.5f,
        nanVal, infVal,
        -infVal, 0.0f
    };
    const size_t nF32 = conv.convert(
        reinterpret_cast<const uint8_t *>(srcF32.data()), 4u, false, out);
    if (nF32 != 4u || out.size() != 8u ||
        out[0] != 32767 || out[1] != -32767 ||
        std::abs(static_cast<int32_t>(out[2]) - 16384) > 1 ||
        std::abs(static_cast<int32_t>(out[3]) + 16384) > 1 ||
        out[4] != 0 || out[5] != 0 || out[6] != 0 || out[7] != 0) {
        std::fprintf(stderr, "FAIL: Float32 stereo clamping mismatch (%d,%d,%d,%d,%d,%d,%d,%d)\n",
                     out[0], out[1], out[2], out[3], out[4], out[5], out[6], out[7]);
        return false;
    }

    // 3. Packed 24-bit signed little-endian PCM stereo.
    fmt.sampleFormat = AudioSampleFormat::Int24;
    fmt.sampleRate = 48000u;
    fmt.channels = 2u;
    fmt.blockAlign = 6u;
    if (!conv.configure(fmt)) return false;
    const std::array<uint8_t, 12> src24 = {
        0xFFu, 0xFFu, 0x7Fu,  // +8388607 -> +32767
        0x00u, 0x00u, 0x80u,  // -8388608 -> -32767
        0x00u, 0x00u, 0x40u,  // +4194304 (+0.5) -> +16384
        0xFFu, 0xFFu, 0xFFu   // -1 -> 0
    };
    const size_t n24 = conv.convert(src24.data(), 2u, false, out);
    if (n24 != 2u || out.size() != 4u ||
        out[0] != 32767 || out[1] != -32767 ||
        std::abs(static_cast<int32_t>(out[2]) - 16384) > 1 || out[3] != 0) {
        std::fprintf(stderr, "FAIL: Int24 conversion mismatch (%d,%d,%d,%d)\n",
                     out[0], out[1], out[2], out[3]);
        return false;
    }

    // 4. 5.1 ITU-R BS.775 stereo downmix + overflow clamping.
    fmt.sampleFormat = AudioSampleFormat::Float32;
    fmt.sampleRate = 48000u;
    fmt.channels = 6u;
    fmt.channelMask = kSpeakerFrontLeft | kSpeakerFrontRight | kSpeakerFrontCenter |
                      kSpeakerLowFrequency | kSpeakerBackLeft | kSpeakerBackRight;
    fmt.blockAlign = 24u;
    if (!conv.configure(fmt)) return false;
    const std::array<float, 18> src51 = {
        // Frame 0: Center-only 0.5 -> L=R=0.5*0.707107*32767 ~= 11585
        0.0f, 0.0f, 0.5f, 0.9f, 0.0f, 0.0f,
        // Frame 1: BackLeft=0.5, BackRight=-0.5 -> L ~= +11585, R ~= -11585
        0.0f, 0.0f, 0.0f, 0.0f, 0.5f, -0.5f,
        // Frame 2: Full-scale sum (FL+BL > 1.0, FR+BR < -1.0) -> clamp +/-32767
        0.9f, -0.9f, 0.0f, 1.0f, 0.9f, -0.9f
    };
    const size_t n51 = conv.convert(
        reinterpret_cast<const uint8_t *>(src51.data()), 3u, false, out);
    const int32_t expectC = static_cast<int32_t>(std::lround(0.5f * kInvSqrt2 * 32767.0f));
    if (n51 != 3u || out.size() != 6u ||
        std::abs(static_cast<int32_t>(out[0]) - expectC) > 2 ||
        std::abs(static_cast<int32_t>(out[1]) - expectC) > 2 ||
        std::abs(static_cast<int32_t>(out[2]) - expectC) > 2 ||
        std::abs(static_cast<int32_t>(out[3]) + expectC) > 2 ||
        out[4] != 32767 || out[5] != -32767) {
        std::fprintf(stderr, "FAIL: 5.1 ITU downmix mismatch (%d,%d,%d,%d,%d,%d)\n",
                     out[0], out[1], out[2], out[3], out[4], out[5]);
        return false;
    }

    // 5. Continuous linear resampling: 44100 Hz -> 48000 Hz across 10 x 441-frame chunks.
    fmt.sampleFormat = AudioSampleFormat::Float32;
    fmt.sampleRate = 44100u;
    fmt.channels = 2u;
    fmt.channelMask = kSpeakerFrontLeft | kSpeakerFrontRight;
    fmt.blockAlign = 8u;
    if (!conv.configure(fmt)) return false;

    size_t totalResampled441 = 0;
    bool rampContinuous = true;
    int16_t prevRampL = -1;
    for (size_t chunk = 0; chunk < 10u; ++chunk) {
        std::vector<float> inChunk(441u * 2u);
        for (size_t i = 0; i < 441u; ++i) {
            const float v = static_cast<float>(chunk * 441u + i) / 5000.0f;
            inChunk[i * 2u] = v;
            inChunk[i * 2u + 1u] = -v;
        }
        const size_t produced = conv.convert(
            reinterpret_cast<const uint8_t *>(inChunk.data()), 441u, false, out);
        totalResampled441 += produced;
        for (size_t i = 0; i < produced; ++i) {
            if (out[i * 2u] < prevRampL) {
                rampContinuous = false;
            }
            prevRampL = out[i * 2u];
        }
    }
    if (!rampContinuous || totalResampled441 < 4798u || totalResampled441 > 4801u) {
        std::fprintf(stderr, "FAIL: 44.1k->48k resampler continuous=%d total=%zu\n",
                     rampContinuous ? 1 : 0, totalResampled441);
        return false;
    }

    // 6. Downsampling: 96000 Hz -> 48000 Hz (960 frames -> 480 frames).
    fmt.sampleRate = 96000u;
    if (!conv.configure(fmt)) return false;
    std::vector<float> in96k(960u * 2u, 0.25f);
    const size_t n96 = conv.convert(
        reinterpret_cast<const uint8_t *>(in96k.data()), 960u, false, out);
    if (n96 != 480u || std::abs(static_cast<int32_t>(out[0]) - 8192) > 2) {
        std::fprintf(stderr, "FAIL: 96k->48k downsampler mismatch (n=%zu s0=%d)\n",
                     n96, out.empty() ? 0 : out[0]);
        return false;
    }

    std::printf("PASS: AudioPcmConverter (Int16/Float32/Int24/5.1 downmix/clamping/44.1k&96k SRC)\n");
    return true;
}

bool testAudioPacketizerAndSilenceGate() {
    using namespace ur::win::audio;

    struct CapturedPkt {
        ur::Packet hdr{};
        std::vector<int16_t> pcm;
    };

    AudioPacketizer pktz;
    std::vector<CapturedPkt> emitted;
    ur::AudioSendResult nextResult = ur::AudioSendResult::sent;

    auto emit = [&](const ur::Packet &pkt, const int16_t *pcm, size_t byteLen) -> ur::AudioSendResult {
        CapturedPkt item{};
        item.hdr = pkt;
        item.pcm.assign(pcm, pcm + byteLen / sizeof(int16_t));
        emitted.push_back(std::move(item));
        return nextResult;
    };

    auto makeTone = [](size_t frames, int16_t val) {
        return std::vector<int16_t>(frames * 2u, val);
    };

    // 1. Variable chunk accumulation: 200 + 280 + 500 + 460 = 1440 frames -> 3 x 480-frame packets.
    const uint64_t t0 = 10'000'000ULL;
    auto c200 = makeTone(200u, 1000);
    auto c280 = makeTone(280u, 2000);
    auto c500 = makeTone(500u, 3000);
    auto c460 = makeTone(460u, 4000);

    // Chunk 1: 200 frames -> buffered only, 0 packets emitted.
    pktz.pushSamples(c200.data(), 200u, (t0 - 4166ULL) * 10ULL, false, false, t0, emit);
    if (!emitted.empty() || pktz.bufferedFrames() != 200u) {
        std::fprintf(stderr, "FAIL: unexpected emission after 200 frames\n");
        return false;
    }

    // Chunk 2: 280 frames -> completes 480 frames, emits seq=1 with discontinuity flag.
    // QPC back-dates by 200 buffered frames (~4166 us).
    const uint64_t t1 = t0 + 5833ULL;
    const uint64_t chunk2StartUs = t1 - 5833ULL;
    pktz.pushSamples(c280.data(), 280u, chunk2StartUs * 10ULL, false, false, t1, emit);
    if (emitted.size() != 1u || !emitted[0].hdr.validAudio() ||
        emitted[0].hdr.seq != 1u || emitted[0].hdr.size != ur::audioFrameBytes ||
        (emitted[0].hdr.sets[2] & ur::audioFlagDiscontinuity) == 0u ||
        emitted[0].hdr.capture >= chunk2StartUs) {
        std::fprintf(stderr, "FAIL: packet 1 validation/QPC back-date failed\n");
        return false;
    }

    // Chunk 3 & 4: 500 + 460 frames -> emits seq=2 (no disc) and seq=3 (TIMESTAMP_ERROR fallback).
    pktz.pushSamples(c500.data(), 500u, (t1 + 10000ULL - 10416ULL) * 10ULL,
                     false, false, t1 + 10000ULL, emit);
    pktz.pushSamples(c460.data(), 460u, 999ULL /*garbage*/, true /*tsError*/,
                     false, t1 + 20000ULL, emit);
    if (emitted.size() != 3u ||
        !emitted[1].hdr.validAudio() || emitted[1].hdr.seq != 2u ||
        (emitted[1].hdr.sets[2] & ur::audioFlagDiscontinuity) != 0u ||
        !emitted[2].hdr.validAudio() || emitted[2].hdr.seq != 3u ||
        emitted[2].hdr.capture == 99ULL) {
        std::fprintf(stderr, "FAIL: packet 2/3 validation or tsError fallback failed\n");
        return false;
    }

    // 2. Dropped send sets discontinuity on the next delivered packet; DATA_DISCONTINUITY does too.
    auto c480 = makeTone(480u, 5000);
    nextResult = ur::AudioSendResult::dropped;
    pktz.pushSamples(c480.data(), 480u, 0ULL, false, false, t1 + 30000ULL, emit); // seq=4 dropped
    nextResult = ur::AudioSendResult::sent;
    pktz.pushSamples(c480.data(), 480u, 0ULL, false, false, t1 + 40000ULL, emit); // seq=5 must carry disc
    pktz.pushSamples(c480.data(), 480u, 0ULL, false, true /*dataDisc*/, t1 + 50000ULL, emit); // seq=6 disc
    if (emitted.size() != 6u ||
        (emitted[4].hdr.sets[2] & ur::audioFlagDiscontinuity) == 0u ||
        (emitted[5].hdr.sets[2] & ur::audioFlagDiscontinuity) == 0u) {
        std::fprintf(stderr, "FAIL: drop/DATA_DISCONTINUITY flag propagation failed\n");
        return false;
    }

    // 3. Dual-Trigger Silence Gate — Trigger 1 (active-zero 20-packet / 200 ms trail).
    emitted.clear();
    auto ditherQuiet = makeTone(480u, 1); // abs == 1 <= kSilencePeakThreshold -> quiet!
    for (uint32_t i = 0; i < 25u; ++i) {
        pktz.pushSamples(ditherQuiet.data(), 480u, 0ULL, false, false,
                         t1 + 60000ULL + i * 10000ULL, emit);
    }
    if (emitted.size() != kActiveSilenceTrailPackets || !pktz.inSilence()) {
        std::fprintf(stderr, "FAIL: active-zero silence gate emitted %zu (want %u), inSilence=%d\n",
                     emitted.size(), kActiveSilenceTrailPackets, pktz.inSilence() ? 1 : 0);
        return false;
    }

    // Wake from silence with abs(sample) == 2 (> 1) -> must emit with discontinuity!
    emitted.clear();
    auto wakeTone = makeTone(480u, -2);
    pktz.pushSamples(wakeTone.data(), 480u, 0ULL, false, false, t1 + 400000ULL, emit);
    if (emitted.size() != 1u || pktz.inSilence() ||
        (emitted[0].hdr.sets[2] & ur::audioFlagDiscontinuity) == 0u) {
        std::fprintf(stderr, "FAIL: wake from active silence gate failed\n");
        return false;
    }

    // 4. Dual-Trigger Silence Gate — Trigger 2 (WASAPI idle suspension flush).
    // Feed 200 partial audible frames -> call onIdleTimeout -> 1 zero-padded + 4 zero packets.
    emitted.clear();
    auto partial200 = makeTone(200u, 7777);
    pktz.pushSamples(partial200.data(), 200u, 0ULL, false, false, t1 + 410000ULL, emit);
    if (!emitted.empty() || pktz.bufferedFrames() != 200u) {
        std::fprintf(stderr, "FAIL: partial 200 frames should stay buffered before idle timeout\n");
        return false;
    }
    pktz.onIdleTimeout(t1 + 435000ULL, emit);
    if (emitted.size() != 1u + kIdleFlushZeroPackets || !pktz.inSilence() ||
        pktz.bufferedFrames() != 0u) {
        std::fprintf(stderr, "FAIL: idle suspension flush emitted %zu (want %u), inSilence=%d\n",
                     emitted.size(), 1u + kIdleFlushZeroPackets, pktz.inSilence() ? 1 : 0);
        return false;
    }
    // Verify first flush packet preserved all 200 audible frames and zero-padded the remaining 280.
    bool padOk = true;
    for (size_t i = 0; i < 400u; ++i) {
        if (emitted[0].pcm[i] != 7777) padOk = false;
    }
    for (size_t i = 400u; i < kAudioPacketSamples; ++i) {
        if (emitted[0].pcm[i] != 0) padOk = false;
    }
    for (size_t k = 1u; k < emitted.size(); ++k) {
        if (!emitted[k].hdr.validAudio() ||
            peakAbsInt16(emitted[k].pcm.data(), emitted[k].pcm.size()) != 0) {
            padOk = false;
        }
    }
    if (!padOk) {
        std::fprintf(stderr, "FAIL: idle flush zero-padding or synthetic zero packets corrupted\n");
        return false;
    }

    // Repeated idle timeout while already silent must emit 0 packets.
    emitted.clear();
    pktz.onIdleTimeout(t1 + 935000ULL, emit);
    if (!emitted.empty()) {
        std::fprintf(stderr, "FAIL: idle timeout while inSilence emitted %zu packets\n", emitted.size());
        return false;
    }

    // Stream reset (hot-swap) preserves monotonic seq and arms discontinuity.
    const uint64_t seqBeforeReset = pktz.lastSeq();
    pktz.onStreamReset();
    pktz.pushSamples(wakeTone.data(), 480u, 0ULL, false, false, t1 + 1000000ULL, emit);
    if (emitted.size() != 1u || emitted[0].hdr.seq != seqBeforeReset + 1ULL ||
        (emitted[0].hdr.sets[2] & ur::audioFlagDiscontinuity) == 0u) {
        std::fprintf(stderr, "FAIL: hot-swap stream reset broke monotonic seq or discontinuity\n");
        return false;
    }

    // 5. HostAudioMetrics JSON formatting check.
    ur::HostCounts hc{};
    ur::HostAudioMetrics am{};
    am.enabled = true;
    am.active = true;
    am.sendPps = 100.0;
    am.sendDropped = 3;
    const std::string json = ur::formatHostMetricsJson(hc, 1.0, 20000, std::nullopt, nullptr, true, &am);
    if (json.find("\"audioHostActive\":true") == std::string::npos ||
        json.find("\"audioSendPps\":100.000") == std::string::npos ||
        json.find("\"audioSendDropped\":3") == std::string::npos) {
        std::fprintf(stderr, "FAIL: formatHostMetricsJson missing audio fields: %s\n", json.c_str());
        return false;
    }

    std::printf("PASS: AudioPacketizer (480f framing, QPC timestamp, dual-trigger silence gate, metrics JSON)\n");
    return true;
}

bool testDirectTlsAudioLane() {
    TestIdentity hostId, viewerId;
    if (!generateSelfSignedP256("UniRemoteAudioHost", hostId) ||
        !generateSelfSignedP256("UniRemoteAudioViewer", viewerId)) {
        return false;
    }

    std::array<uint8_t, 32> proof{};
    if (RAND_bytes(proof.data(), static_cast<int>(proof.size())) != 1) return false;

    auto server = ur::DirectTls::create();
    auto client = ur::DirectTls::create();

    ur::DirectTlsConfig sCfg{};
    sCfg.localIPv4 = 0x7f000001u;
    sCfg.remoteIPv4 = 0x7f000001u;
    sCfg.certDer = hostId.certDer.data();
    sCfg.certLen = static_cast<uint32_t>(hostId.certDer.size());
    sCfg.rawKey = hostId.rawKey.data();
    sCfg.rawKeyLen = 97;
    sCfg.peerPin = viewerId.pin.data();
    sCfg.proof = proof.data();
    sCfg.allowLoopback = true;

    uint16_t port = 0;
    if (!server->openServer(sCfg, &port) || port < 1024) return false;

    // Pre-handshake trySendAudio must drop non-blockingly without killing the listener.
    ur::Packet audioPkt{};
    audioPkt.kind = ur::audio;
    audioPkt.seq = 1;
    audioPkt.capture = 10000;
    audioPkt.encoded = 20000;
    audioPkt.sets[0] = ur::audioSampleRate;
    audioPkt.sets[1] = ur::audioChannels;
    audioPkt.sets[2] = ur::audioCodecPcm16 | ur::audioFlagDiscontinuity;
    audioPkt.size = ur::audioFrameBytes;
    const std::vector<uint8_t> pcmBytes(ur::audioFrameBytes, 0x33u);

    if (server->trySendAudio(&audioPkt, sizeof(audioPkt), pcmBytes.data(), pcmBytes.size()) !=
        ur::AudioSendResult::dropped) {
        std::fprintf(stderr, "FAIL: pre-handshake trySendAudio did not return dropped\n");
        server->stop(ur::stopped);
        return false;
    }

    ur::DirectTlsConfig cCfg{};
    cCfg.localIPv4 = 0x7f000001u;
    cCfg.remoteIPv4 = 0x7f000001u;
    cCfg.port = port;
    cCfg.certDer = viewerId.certDer.data();
    cCfg.certLen = static_cast<uint32_t>(viewerId.certDer.size());
    cCfg.rawKey = viewerId.rawKey.data();
    cCfg.rawKeyLen = 97;
    cCfg.peerPin = hostId.pin.data();
    cCfg.proof = proof.data();
    cCfg.allowLoopback = true;

    if (!client->openClient(cCfg) ||
        !ur::win::waitDirectTlsHandshake(server, 5000) ||
        !ur::win::waitDirectTlsHandshake(client, 5000)) {
        client->stop(ur::stopped);
        server->stop(ur::stopped);
        return false;
    }

    const ur::AudioSendResult sendRes =
        server->trySendAudio(&audioPkt, sizeof(audioPkt), pcmBytes.data(), pcmBytes.size());
    ur::Packet rxHdr{};
    std::vector<uint8_t> rxBody(ur::audioFrameBytes);
    int errReason = 0;
    const bool rxOk = sendRes == ur::AudioSendResult::sent &&
                      client->read(&rxHdr, sizeof(rxHdr), &errReason) &&
                      rxHdr.validAudio() && rxHdr.seq == 1u &&
                      client->read(rxBody.data(), rxBody.size(), &errReason) &&
                      rxBody == pcmBytes;

    server->stop(ur::stopped);
    client->stop(ur::stopped);

    const ur::AudioSendResult closedRes =
        server->trySendAudio(&audioPkt, sizeof(audioPkt), pcmBytes.data(), pcmBytes.size());
    if (!rxOk || closedRes != ur::AudioSendResult::closed) {
        std::fprintf(stderr, "FAIL: DirectTls audio lane send/receive or closed check failed\n");
        return false;
    }

    std::printf("PASS: DirectTls 3-lane trySendAudio (pre-handshake drop, live delivery, post-stop closed)\n");
    return true;
}

} // namespace

int main() {
    if (!testHevcBitstreamRoundTrip()) return 1;
    if (!testDirectTlsLoopback()) return 1;
    if (!testDirectTlsRejectsBadProof()) return 1;
    if (!testDirectTlsRejectsBadPin()) return 1;
    if (!testWaitDirectTlsHandshake()) return 1;
    if (!testLocalNetworkWin()) return 1;
    if (!testAudioPcmConverter()) return 1;
    if (!testAudioPacketizerAndSilenceGate()) return 1;
    if (!testDirectTlsAudioLane()) return 1;
    std::printf("ALL WIN UNIT TESTS PASSED!\n");
    return 0;
}
