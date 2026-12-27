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

#include "DirectTls.hpp"
#include "DirectTlsWin.hpp"
#include "HevcBitstream.hpp"
#include "LocalNetworkWin.hpp"
#include "Packet.hpp"

#include <array>
#include <cassert>
#include <chrono>
#include <cstdio>
#include <cstring>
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

} // namespace

int main() {
    if (!testHevcBitstreamRoundTrip()) return 1;
    if (!testDirectTlsLoopback()) return 1;
    if (!testDirectTlsRejectsBadProof()) return 1;
    if (!testDirectTlsRejectsBadPin()) return 1;
    if (!testWaitDirectTlsHandshake()) return 1;
    if (!testLocalNetworkWin()) return 1;
    std::printf("ALL WIN UNIT TESTS PASSED!\n");
    return 0;
}
