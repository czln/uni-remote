#include "../common/CursorCore.hpp"
#include <cstdio>
#include <utility>

static bool testCursorCore() {
    using namespace ur;
    static_assert(int(CursorStd::Help)==27 && int(CursorStd::NWSE)==7);
    CursorSnapshot s;
    for (auto [w,h] : {std::pair<uint16_t,uint16_t>{0,0}, {0,1}, {1,0}}) {
        s.width=w; s.height=h;
        finishCursor(s);
        if (s.hash || s.hotX || s.hotY) return false;
    }
    s.width = s.height = 1;
    s.rgba = {1,2,3,4};
    if (cursorHash(s) != 0xabe872b8da2fb7e5ULL) return false;
    s.hotX = .5f;
    if (cursorHash(s) == 0xabe872b8da2fb7e5ULL) return false;
    s.rgba = {16,32,64,128,1,2,3,0};
    straightenCursor(s.rgba, true);
    if (s.rgba != std::vector<uint8_t>{128,64,32,128,0,0,0,0}) return false;
    const uint8_t mono[] = {0xff,0xff,0xff, 0,0x20,0};
    if (!decodeCursor(s,CursorFormat::Mono,mono,sizeof(mono),5,6,1) ||
        s.height!=3 || s.rgba[7*4]!=0 || s.rgba[7*4+3]!=255 || s.rgba[3]!=0 ||
        s.rgba[1*4]!=255 || s.rgba[6*4+3]!=255 || s.rgba[13*4]!=255 ||
        decodeCursor(s,CursorFormat::Mono,mono,sizeof(mono)-1,5,6,1)) return false;
    const uint8_t color[] = {1,2,3,0, 0,0,0,255, 4,5,6,255, 0,0,0,255, 0,0,0,255};
    if (!decodeCursor(s,CursorFormat::Color,color,sizeof(color),1,1,8) ||
        s.rgba!=std::vector<uint8_t>{3,2,1,0}) return false;
    if (!decodeCursor(s,CursorFormat::Masked,color,sizeof(color),5,1,20) ||
        s.rgba!=std::vector<uint8_t>{3,2,1,255, 255,255,255,255, 6,5,4,255, 255,255,255,255, 0,0,0,0}) return false;
    const uint8_t whiteXor[] = {0,0,0,255, 255,255,255,255, 0,0,0,255};
    if (!decodeCursor(s,CursorFormat::Masked,whiteXor,sizeof(whiteXor),3,1,12) ||
        s.rgba!=std::vector<uint8_t>{0,0,0,255, 255,255,255,255, 0,0,0,255}) return false;
    s.width=256; s.height=96; s.hotX=32; s.hotY=48; s.scale=3;
    s.rgba.assign(256*96*4,200);
    finishCursor(s);
    if (s.width!=128 || s.height!=48 || s.hotX!=16 || s.hotY!=24 ||
        s.scale!=1.5f || s.rgba.size()!=128*48*4 || s.hash!=cursorHash(s)) return false;
    s.seq=1;
    uint64_t seq=0, hash=0;
    int32_t meta[7]{};
    std::vector<uint8_t> out(128*128*4);
    if (copyCursor(s,&seq,meta,&hash,out.data(),1)>=0 || seq ||
        copyCursor(s,&seq,meta,&hash,out.data(),int(out.size()))!=1 ||
        seq!=1 || hash!=s.hash || meta[4]!=1067 || meta[5]!=1600 || meta[6]!=150 ||
        copyCursor(s,&seq,meta,&hash,out.data(),int(out.size()))!=0) return false;
    std::puts("PASS cursor hash, straight alpha, DXGI color/mono/masked halos, scaling and polling");
    return true;
}

#ifdef UR_CURSOR_TEST_ONLY
int main() { return testCursorCore() ? 0 : 1; }
#else
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <winsock2.h>
#include <windows.h>

#include "TestIdentity.hpp"

#include "AudioWin.hpp"
#include "ColorConvertWin.hpp"
#include "DesktopStateWin.hpp"
#include "DirectTls.hpp"
#include "DirectTlsWin.hpp"
#include "DisplayWin.hpp"
#include "ViewerLayout.hpp"
#include "EncoderWin.hpp"
#include "HevcBitstream.hpp"
#include "HostWin.hpp"
#include "InputWin.hpp"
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

using ur::win::test::TestIdentity;
using ur::win::test::generateSelfSignedP256;

bool testDynamicDisplay() {
    using namespace ur::win::viewer_layout;
    using ur::win::DisplayManager;
    const auto fills = [](int w, int h, int cw, int ch, unsigned dpi) {
        const auto placement = fit(w, h, cw, ch, dpi, {0, 0, cw * 96.0 / dpi, ch * 96.0 / dpi}, {}, {});
        return placement && placement->image == PixelRect{0, 0, cw, ch};
    };
    const auto mismatch = fit(2560, 1600, 3024, 1898, 192, {0, 0, 1512, 949}, {}, {});
    const auto wide = fit(3840, 2160, 3024, 1898, 192, {0, 0, 1512, 949}, {}, {});
    const auto windowed = fit(1512, 948, 3024, 2000, 192, {0, 51, 1512, 949}, {}, {});
    const auto inset = fit(1706, 960, 2560, 1440, 144, {0, 0, 1706, 960}, {}, {});
    if (!fills(1920, 1060, 2560, 1415, 96) || !fills(1512, 948, 3024, 1898, 192) ||
        !fills(3024, 1898, 3024, 1898, 192) || !fills(1706, 960, 2560, 1440, 144) ||
        !fills(1462, 822, 2560, 1440, 168) || !fills(1706, 960, 3840, 2160, 216) ||
        !fills(1138, 628, 2560, 1415, 216) || fills(852, 480, 1920, 1080, 216) ||
        !mismatch || mismatch->image != PixelRect{0, 4, 3024, 1894} ||
        !wide || wide->image != PixelRect{0, 99, 3024, 1800} ||
        !windowed || windowed->image != PixelRect{0, 103, 3024, 1999} ||
        !inset || inset->image.right != 2559 ||
        !DisplayManager::isSupportedSize(1512, 948) || !DisplayManager::isSupportedSize(3024, 1898) ||
        !DisplayManager::isSupportedSize(640, 480) || !DisplayManager::isSupportedSize(3840, 2160) ||
        DisplayManager::isSupportedSize(1512, 949) || DisplayManager::isSupportedSize(3023, 1898) ||
        DisplayManager::isSupportedSize(638, 480) || DisplayManager::isSupportedSize(3842, 2160)) {
        std::fprintf(stderr, "FAIL: dynamic display sizes or fullscreen placement\n");
        return false;
    }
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

    // A first sound, or a sound after silence, can end before a full packet
    // arrives. Event capture and polling must both flush it at 25 ms.
    AudioPacketizer shortSounds;
    uint64_t now = t1 + 2000000ULL;
    for (const size_t frames : {200u, 479u, 1u}) {
        emitted.clear();
        const uint64_t nextSeq = shortSounds.lastSeq() + 1u;
        auto click = makeTone(frames, 0);
        click.back() = -2; // Signal only in the very last right-channel sample.
        shortSounds.pushSamples(click.data(), frames, 0, false, false, now, emit);
        if (!emitted.empty() || shortSounds.inSilence() ||
            shortSounds.idleTimeoutMs() != 25u ||
            shortSounds.idleFlushDue(now, now + 24999ULL) ||
            !shortSounds.idleFlushDue(now, now + 25000ULL)) {
            std::fprintf(stderr, "FAIL: short sound did not arm active timeout (%zu frames)\n", frames);
            return false;
        }
        shortSounds.onIdleTimeout(now + 25000ULL, emit);
        click.resize(kAudioPacketSamples, 0);
        if (emitted.size() != 1u + kIdleFlushZeroPackets || emitted[0].pcm != click ||
            !emitted[0].hdr.validAudio() || emitted[0].hdr.seq != nextSeq ||
            (emitted[0].hdr.sets[2] & ur::audioFlagDiscontinuity) == 0u ||
            !shortSounds.inSilence() || shortSounds.bufferedFrames() != 0 ||
            shortSounds.idleFlushDue(now, now + 500000ULL)) {
            std::fprintf(stderr, "FAIL: short sound lost or repeated (%zu frames)\n", frames);
            return false;
        }
        now += 1000000ULL;
    }

    emitted.clear();
    shortSounds.pushSamples(ditherQuiet.data(), 479u, 0, false, false, now, emit);
    if (!shortSounds.inSilence() || shortSounds.idleTimeoutMs() != 500u ||
        shortSounds.idleFlushDue(now, now + 25000ULL) ||
        !shortSounds.idleFlushDue(now, now + 500000ULL)) {
        std::fprintf(stderr, "FAIL: partial dither changed the silence gate\n");
        return false;
    }
    shortSounds.onIdleTimeout(now + 500000ULL, emit);
    if (!emitted.empty() || shortSounds.bufferedFrames() != 0) {
        std::fprintf(stderr, "FAIL: partial dither was emitted or retained across idle\n");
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

bool testHdr10ColorAndSei() {
    using namespace ur::win::hdr10;

    // 1. StreamFormat::hdr defaults to false (both default-init and 5-field aggregate init)
    //    and wire Packet size stays strictly 72 bytes.
    static_assert(sizeof(ur::Packet) == 72u);
    const ur::StreamFormat defFmt{};
    const ur::StreamFormat sdrFmt{3840, 2160, 60, 60000, true};
    const ur::StreamFormat hdrFmt{3840, 2160, 60, 60000, true, true};
    if (defFmt.hdr || sdrFmt.hdr || !hdrFmt.hdr) {
        std::fprintf(stderr, "FAIL: StreamFormat::hdr default/explicit check failed\n");
        return false;
    }

    // 2. Capture format/colorSpace -> inputMode classification (guards G10_NONE_P709 + R10G10B10A2).
    if (formatToInputMode(DXGI_FORMAT_R16G16B16A16_FLOAT, DXGI_COLOR_SPACE_RGB_FULL_G10_NONE_P709) != 1u ||
        formatToInputMode(DXGI_FORMAT_R16G16B16A16_FLOAT, DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709) != 1u ||
        formatToInputMode(DXGI_FORMAT_R10G10B10A2_UNORM, DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020) != 2u ||
        formatToInputMode(DXGI_FORMAT_R10G10B10A2_UNORM, DXGI_COLOR_SPACE_RGB_FULL_G10_NONE_P709) != 0u ||
        formatToInputMode(DXGI_FORMAT_R10G10B10A2_UNORM, DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709) != 0u ||
        formatToInputMode(DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020) != 0u) {
        std::fprintf(stderr, "FAIL: formatToInputMode classification failed\n");
        return false;
    }

    // 3. BT.709 -> BT.2020 matrix: white invariance, inverse roundtrip, and wide-gamut negative scRGB.
    const auto white2020 = bt709ToBt2020({1.0f, 1.0f, 1.0f});
    for (int c = 0; c < 3; ++c) {
        if (std::fabs(white2020[static_cast<size_t>(c)] - 1.0f) > 1e-5f) {
            std::fprintf(stderr, "FAIL: BT709->BT2020 white point drift on channel %d (%f)\n",
                         c, white2020[static_cast<size_t>(c)]);
            return false;
        }
    }
    const std::array<std::array<float, 3>, 4> testColors = {{
        {1.0f, 0.0f, 0.0f},
        {0.0f, 1.0f, 0.0f},
        {0.0f, 0.0f, 1.0f},
        {0.35f, 0.72f, 0.19f},
    }};
    for (const auto &c2020 : testColors) {
        const auto inScRgb = bt2020ToBt709(c2020);
        const auto back2020 = bt709ToBt2020(inScRgb);
        for (int ch = 0; ch < 3; ++ch) {
            if (std::fabs(back2020[static_cast<size_t>(ch)] - c2020[static_cast<size_t>(ch)]) > 1e-4f) {
                std::fprintf(stderr, "FAIL: BT2020<->BT709 matrix roundtrip mismatch on ch %d\n", ch);
                return false;
            }
        }
    }
    // Pure Rec.2020 green at 1000 nits encoded in scRGB (1.0 = 80 nits) has negative R & B!
    const auto pure2020GreenScRgb = bt2020ToBt709({0.0f, 1000.0f / 80.0f, 0.0f});
    if (!(pure2020GreenScRgb[0] < 0.0f && pure2020GreenScRgb[2] < 0.0f)) {
        std::fprintf(stderr, "FAIL: expected negative R/B scRGB components for pure BT.2020 green\n");
        return false;
    }
    const auto pqWideGreen = scRgbToPq2020(pure2020GreenScRgb);
    const float expected1000Pq = linearNormalizedToPq(1000.0f / 10000.0f);
    if (pqWideGreen[0] > 1e-3f || pqWideGreen[2] > 1e-3f ||
        std::fabs(pqWideGreen[1] - expected1000Pq) > 1e-4f) {
        std::fprintf(stderr, "FAIL: scRgbToPq2020 failed to preserve wide-gamut negative scRGB (%f,%f,%f)\n",
                     pqWideGreen[0], pqWideGreen[1], pqWideGreen[2]);
        return false;
    }

    // 4. ST.2084 PQ OETF/EOTF reference values and roundtrip + sRGB EOTF at 203 nits.
    if (linearNormalizedToPq(0.0f) != 0.0f || pqToLinearNits(0.0f) != 0.0f ||
        std::fabs(linearNormalizedToPq(1.0f) - 1.0f) > 1e-6f ||
        std::fabs(linearNormalizedToPq(203.0f / 10000.0f) - 0.580688f) > 1e-4f ||
        std::fabs(linearNormalizedToPq(1000.0f / 10000.0f) - 0.751827f) > 1e-4f) {
        std::fprintf(stderr, "FAIL: ST.2084 PQ reference anchor mismatch\n");
        return false;
    }
    const std::array<float, 9> nitsSamples = {
        0.0001f, 0.01f, 1.0f, 80.0f, 203.0f, 400.0f, 1000.0f, 4000.0f, 10000.0f
    };
    for (const float nits : nitsSamples) {
        const float pq = linearNormalizedToPq(nits / 10000.0f);
        const float recovered = pqToLinearNits(pq);
        const float tol = std::max(1e-4f, nits * 1e-3f);
        if (std::fabs(recovered - nits) > tol) {
            std::fprintf(stderr, "FAIL: PQ roundtrip mismatch at %.4f nits -> %.4f nits\n",
                         nits, recovered);
            return false;
        }
    }
    const auto srgbWhitePq = srgbToPq2020({1.0f, 1.0f, 1.0f}, 203.0f);
    for (int ch = 0; ch < 3; ++ch) {
        if (std::fabs(srgbWhitePq[static_cast<size_t>(ch)] - linearNormalizedToPq(203.0f / 10000.0f)) > 1e-4f) {
            std::fprintf(stderr, "FAIL: srgbToPq2020(white, 203 nits) mismatch on ch %d\n", ch);
            return false;
        }
    }

    // 5. P010 MSB packing & BT.2020 NCL limited-range YCbCr roundtrip.
    for (uint32_t v10 = 0u; v10 <= 1023u; ++v10) {
        const float unorm = packP010Unorm16(static_cast<float>(v10));
        const uint32_t u16 = static_cast<uint32_t>(std::lround(unorm * 65535.0f));
        if (u16 != (v10 << 6u) || (u16 & 0x3Fu) != 0u) {
            std::fprintf(stderr, "FAIL: P010 MSB packing mismatch at v10=%u -> 0x%04X\n", v10, u16);
            return false;
        }
    }
    const auto toU16 = [](float unorm) -> uint16_t {
        return static_cast<uint16_t>(std::lround(unorm * 65535.0f));
    };
    const uint16_t blackY = toU16(pqRgbToP010Y({0.0f, 0.0f, 0.0f}));
    const auto blackUV = pqRgbToP010UV({0.0f, 0.0f, 0.0f});
    const uint16_t whiteY = toU16(pqRgbToP010Y({1.0f, 1.0f, 1.0f}));
    const auto whiteUV = pqRgbToP010UV({1.0f, 1.0f, 1.0f});
    if (blackY != 0x1000u || toU16(blackUV[0]) != 0x8000u || toU16(blackUV[1]) != 0x8000u ||
        whiteY != 0xEB00u || toU16(whiteUV[0]) != 0x8000u || toU16(whiteUV[1]) != 0x8000u) {
        std::fprintf(stderr, "FAIL: P010 limited-range black/white packing mismatch "
                             "(black=0x%04X/0x%04X/0x%04X white=0x%04X/0x%04X/0x%04X)\n",
                     blackY, toU16(blackUV[0]), toU16(blackUV[1]),
                     whiteY, toU16(whiteUV[0]), toU16(whiteUV[1]));
        return false;
    }
    // Verify P010 BT.2020 NCL roundtrip matching macOS Metal Shader.h inverse matrix.
    const std::array<std::array<float, 3>, 5> pqSamples = {{
        {0.58f, 0.58f, 0.58f},
        {0.75f, 0.12f, 0.08f},
        {0.10f, 0.80f, 0.25f},
        {0.20f, 0.30f, 0.90f},
        {0.92f, 0.64f, 0.41f},
    }};
    for (const auto &pqRgb : pqSamples) {
        const float yUnorm = pqRgbToP010Y(pqRgb);
        const auto uvUnorm = pqRgbToP010UV(pqRgb);
        const float y = (yUnorm * 65535.0f / 64.0f - 64.0f) / 876.0f;
        const float cb = (uvUnorm[0] * 65535.0f / 64.0f - 512.0f) / 896.0f;
        const float cr = (uvUnorm[1] * 65535.0f / 64.0f - 512.0f) / 896.0f;
        const float r = std::clamp(y + 1.4746f * cr, 0.0f, 1.0f);
        const float g = std::clamp(y - 0.1645531f * cb - 0.5713531f * cr, 0.0f, 1.0f);
        const float b = std::clamp(y + 1.8814f * cb, 0.0f, 1.0f);
        if (std::fabs(r - pqRgb[0]) > 0.0025f ||
            std::fabs(g - pqRgb[1]) > 0.0025f ||
            std::fabs(b - pqRgb[2]) > 0.0025f) {
            std::fprintf(stderr, "FAIL: BT.2020 NCL P010 roundtrip drift "
                                 "(in=%.4f,%.4f,%.4f out=%.4f,%.4f,%.4f)\n",
                         pqRgb[0], pqRgb[1], pqRgb[2], r, g, b);
            return false;
        }
    }

    // 6. HDR10 MDCV (SEI 137) & CLL (SEI 144) payload layout + HevcBitstream PrefixSEI passthrough.
    const auto mdcv = buildMdcvSeiPayload();
    const auto cll = buildCllSeiPayload();
    auto readBe16 = [](const uint8_t *p) -> uint16_t {
        return static_cast<uint16_t>((static_cast<uint16_t>(p[0]) << 8u) | p[1]);
    };
    auto readBe32 = [](const uint8_t *p) -> uint32_t {
        return (static_cast<uint32_t>(p[0]) << 24u) | (static_cast<uint32_t>(p[1]) << 16u) |
               (static_cast<uint32_t>(p[2]) << 8u) | p[3];
    };
    if (kSeiTypeMdcv != 137u || kSeiTypeCll != 144u ||
        mdcv.size() != 24u || cll.size() != 4u ||
        readBe16(mdcv.data() + 0) != 8500u ||   // BT.2020 Gx
        readBe16(mdcv.data() + 2) != 39850u ||  // BT.2020 Gy
        readBe16(mdcv.data() + 4) != 6550u ||   // BT.2020 Bx
        readBe16(mdcv.data() + 6) != 2300u ||   // BT.2020 By
        readBe16(mdcv.data() + 8) != 35400u ||  // BT.2020 Rx
        readBe16(mdcv.data() + 10) != 14600u || // BT.2020 Ry
        readBe16(mdcv.data() + 12) != 15635u || // D65 Wx
        readBe16(mdcv.data() + 14) != 16450u || // D65 Wy
        readBe32(mdcv.data() + 16) != 10000000u || // 1000.0 nits
        readBe32(mdcv.data() + 20) != 1u ||        // 0.0001 nits
        readBe16(cll.data() + 0) != 1000u ||
        readBe16(cll.data() + 2) != 400u) {
        std::fprintf(stderr, "FAIL: HDR10 MDCV/CLL SEI payload structure mismatch\n");
        return false;
    }

    // Verify HevcBitstream::annexBToHvcc preserves NAL 39 (PrefixSEI: MDCV + CLL) before IDR_W_RADL.
    // Apply ITU-T H.265 RBSP emulation-prevention escaping (00 00 00..03 -> 00 00 03 00..03) just as
    // NVENC does when writing MDCV minLuminance=1 (0x00 0x00 0x00 0x01) into Annex-B NAL 39.
    auto appendRbspEscaped = [](std::vector<uint8_t> &dst, const uint8_t *src, size_t len) {
        unsigned zeros = 0u;
        for (size_t i = 0; i < len; ++i) {
            const uint8_t b = src[i];
            if (zeros == 2u && b <= 3u) {
                dst.push_back(0x03u);
                zeros = 0u;
            }
            dst.push_back(b);
            zeros = (b == 0u) ? (zeros + 1u) : 0u;
        }
    };
    std::vector<uint8_t> hdrIdrAnnexB = {
        0x00, 0x00, 0x00, 0x01, 0x40, 0x01, 0x0c, 0x01, 0xff, 0x80,       // VPS (32)
        0x00, 0x00, 0x00, 0x01, 0x42, 0x01, 0x01, 0x02, 0x60, 0x00, 0x80, // SPS (33)
        0x00, 0x00, 0x00, 0x01, 0x44, 0x01, 0xc0, 0x73,                   // PPS (34)
        0x00, 0x00, 0x00, 0x01, 0x4E, 0x01, 0x89, 0x18,                   // PrefixSEI (39), type=137, size=24
    };
    appendRbspEscaped(hdrIdrAnnexB, mdcv.data(), mdcv.size());
    hdrIdrAnnexB.push_back(0x80u);
    const std::vector<uint8_t> cllHeader = {
        0x00, 0x00, 0x00, 0x01, 0x4E, 0x01, 0x90, 0x04, // PrefixSEI (39), type=144, size=4
    };
    hdrIdrAnnexB.insert(hdrIdrAnnexB.end(), cllHeader.begin(), cllHeader.end());
    appendRbspEscaped(hdrIdrAnnexB, cll.data(), cll.size());
    hdrIdrAnnexB.push_back(0x80u);
    const std::vector<uint8_t> idrSlice = {
        0x00, 0x00, 0x00, 0x01, 0x26, 0x01, 0xaf, 0x55, 0x66, 0x77, // IDR_W_RADL (19)
    };
    hdrIdrAnnexB.insert(hdrIdrAnnexB.end(), idrSlice.begin(), idrSlice.end());

    std::vector<uint8_t> hvcc;
    std::array<uint32_t, 3> sets{};
    bool isSync = false;
    if (!ur::annexBToHvcc(hdrIdrAnnexB.data(), hdrIdrAnnexB.size(), hvcc, sets, isSync) ||
        !isSync || !sets[0] || !sets[1] || !sets[2]) {
        std::fprintf(stderr, "FAIL: annexBToHvcc rejected HDR10 IDR with PrefixSEI 137/144\n");
        return false;
    }
    const size_t psPrefix = static_cast<size_t>(sets[0]) + sets[1] + sets[2];
    if (!ur::validHevcHvccSample(hvcc.data() + psPrefix, hvcc.size() - psPrefix, true)) {
        std::fprintf(stderr, "FAIL: validHevcHvccSample rejected HDR10 IDR with PrefixSEI\n");
        return false;
    }
    // First HVCC NAL in body must be PrefixSEI (39) carrying MDCV (137).
    const uint32_t firstBodyLen = ur::hevc::readBe32(hvcc.data() + psPrefix);
    if (firstBodyLen < 4u ||
        ur::hevc::nalType(hvcc[psPrefix + 4u]) != ur::hevc::nalPrefixSei ||
        hvcc[psPrefix + 6u] != 137u) {
        std::fprintf(stderr, "FAIL: PrefixSEI MDCV (137) not preserved in HVCC body\n");
        return false;
    }

    std::printf("PASS: HDR10 color math (BT.709->BT.2020, ST.2084 PQ, P010 MSB packing, MDCV/CLL SEI)\n");
    return true;
}

bool testDesktopStateWin() {
    static_assert(static_cast<int32_t>(ur::win::WinDesktopState::Normal) == 0);
    static_assert(static_cast<int32_t>(ur::win::WinDesktopState::UacBlocked) == 1);
    static_assert(static_cast<int32_t>(ur::win::WinDesktopState::Locked) == 2);
    static_assert(static_cast<int32_t>(ur::win::WinDesktopState::SecureDesktopActive) == 3);

    const bool sys1 = ur::win::isRunningAsSystem();
    const bool sys2 = ur::win::isRunningAsSystem();
    if (sys1 != sys2) {
        std::fprintf(stderr, "FAIL: isRunningAsSystem() not deterministic\n");
        return false;
    }

    std::wstring dummyName = L"nonempty";
    if (ur::win::queryDesktopName(nullptr, dummyName) || !dummyName.empty()) {
        std::fprintf(stderr, "FAIL: queryDesktopName(nullptr) should return false and clear output\n");
        return false;
    }

    std::wstring threadDeskName;
    if (!ur::win::queryDesktopName(GetThreadDesktop(GetCurrentThreadId()), threadDeskName) ||
        threadDeskName.empty()) {
        std::fprintf(stderr, "FAIL: queryDesktopName(GetThreadDesktop) failed\n");
        return false;
    }

    const bool unlocked = ur::win::isConsoleSessionUnlocked();
    const ur::win::WinDesktopState state = ur::win::probeWinDesktopState();
    const int32_t code = static_cast<int32_t>(state);
    if (code < 0 || code > 3) {
        std::fprintf(stderr, "FAIL: probeWinDesktopState() returned out-of-range code %d\n", code);
        return false;
    }

    if (!unlocked) {
        if (state != ur::win::WinDesktopState::Locked) {
            std::fprintf(stderr, "FAIL: locked/non-active session must report WinDesktopState::Locked (got %d)\n",
                         code);
            return false;
        }
        ur::win::WinDesktopState matchState = ur::win::WinDesktopState::Normal;
        if (ur::win::isCurrentThreadOnActiveInputDesktop(&matchState) ||
            matchState != ur::win::WinDesktopState::Locked) {
            std::fprintf(stderr, "FAIL: isCurrentThreadOnActiveInputDesktop must reject locked session\n");
            return false;
        }
        HDESK attached = nullptr;
        if (ur::win::switchThreadToActiveInputDesktop(attached, /*requireUnlocked=*/true) ||
            attached != nullptr) {
            std::fprintf(stderr, "FAIL: switchThreadToActiveInputDesktop must refuse locked session\n");
            return false;
        }
    } else if (state == ur::win::WinDesktopState::Locked) {
        std::fprintf(stderr, "FAIL: unlocked session reported WinDesktopState::Locked\n");
        return false;
    }

    HDESK nullAttached = nullptr;
    ur::win::restoreInitialDesktop(nullptr, nullAttached);
    if (nullAttached != nullptr) {
        std::fprintf(stderr, "FAIL: restoreInitialDesktop mutated null handle\n");
        return false;
    }

    std::printf("PASS: DesktopStateWin (isSystem=%d, unlocked=%d, state=%d, threadDesk=%ls)\n",
                sys1 ? 1 : 0, unlocked ? 1 : 0, code, threadDeskName.c_str());
    return true;
}

bool testInputWinLifecycleAndValidation() {
    auto &input = ur::win::InputWin::instance();
    input.shutdown();

    if (input.initialized()) {
        std::fprintf(stderr, "FAIL: InputWin should report uninitialized before init\n");
        return false;
    }
    if (input.send(ur::win::InputWin::kKindMouse, 0, 0, 0, MOUSEEVENTF_MOVE) != -1 ||
        input.send(ur::win::InputWin::kKindKey, 0, 0, 0, 0) != -1 ||
        input.send(99, 0, 0, 0, 0) != -1) {
        std::fprintf(stderr, "FAIL: InputWin::send before init must return -1\n");
        return false;
    }

    if (!input.init() || !input.initialized() || !input.init()) {
        std::fprintf(stderr, "FAIL: InputWin::init() or idempotent re-init failed\n");
        input.shutdown();
        return false;
    }

    // Invalid input kinds must return 0 (dropped) without invoking SendInput.
    if (input.send(0, 0, 0, 0, 0) != 0 ||
        input.send(3, 0, 0, 0, 0) != 0 ||
        input.send(-7, 0, 0, 0, 0) != 0) {
        std::fprintf(stderr, "FAIL: InputWin::send invalid kind validation failed\n");
        input.shutdown();
        return false;
    }

    // Harmless zero-delta relative mouse move verifies worker round-trip + lock gate.
    const bool unlocked = ur::win::isConsoleSessionUnlocked();
    const int32_t moveRes = input.send(ur::win::InputWin::kKindMouse, 0, 0, 0, MOUSEEVENTF_MOVE);
    if (!unlocked) {
        if (moveRes != -1) {
            std::fprintf(stderr, "FAIL: InputWin::send must return -1 when session is locked/inactive (got %d)\n",
                         moveRes);
            input.shutdown();
            return false;
        }
    } else if (moveRes != 1 && moveRes != 0) {
        std::fprintf(stderr, "FAIL: InputWin::send returned unexpected %d on unlocked session\n", moveRes);
        input.shutdown();
        return false;
    }

    input.shutdown();
    if (input.initialized()) {
        std::fprintf(stderr, "FAIL: InputWin still initialized after shutdown\n");
        return false;
    }
    input.shutdown(); // idempotent shutdown

    if (input.send(ur::win::InputWin::kKindMouse, 0, 0, 0, MOUSEEVENTF_MOVE) != -1) {
        std::fprintf(stderr, "FAIL: InputWin::send after shutdown must return -1\n");
        return false;
    }

    // Verify clean re-init + shutdown cycle.
    if (!input.init() || !input.initialized()) {
        std::fprintf(stderr, "FAIL: InputWin second init cycle failed\n");
        input.shutdown();
        return false;
    }
    input.shutdown();

    std::printf("PASS: InputWin lifecycle, invalid-kind validation, and lock-gated send (unlocked=%d, moveRes=%d)\n",
                unlocked ? 1 : 0, moveRes);
    return true;
}

bool testHostWinPacerAndReinitSafety() {
    // 1. Exact rational 119.88 Hz capture for 120 FPS (matched mode).
    {
        ur::CapturePacer pacer;
        ur::win::configureHostCapturePacer(pacer, 120, 119.88, 119.0);
        const uint64_t t0 = 1'000'000ULL;
        if (pacer.delayUS(t0) != 0ULL) {
            std::fprintf(stderr, "FAIL: matched 120 FPS pacer delayed initial frame\n");
            return false;
        }
        pacer.accepted(t0);
        // Matched mode permits one startup burst, then paces a rapid third frame.
        pacer.accepted(t0 + 100ULL);
        if (pacer.delayUS(t0 + 200ULL) == 0ULL) {
            std::fprintf(stderr, "FAIL: matched 120 FPS pacer failed to pace burst frames\n");
            return false;
        }
    }

    // 2. Double-source 120 Hz display for 60 FPS target (holds early sub-frame updates).
    {
        ur::CapturePacer pacer;
        ur::win::configureHostCapturePacer(pacer, 60, 119.88, 60.0);
        const uint64_t t0 = 2'000'000ULL;
        if (pacer.delayUS(t0) != 0ULL) {
            std::fprintf(stderr, "FAIL: double-source 60@120 pacer delayed first frame\n");
            return false;
        }
        pacer.accepted(t0);
        pacer.observed(t0 + 4000ULL);
        if (pacer.delayUS(t0 + 4000ULL) == 0ULL) {
            std::fprintf(stderr, "FAIL: double-source 60@120 pacer admitted 4 ms early frame\n");
            return false;
        }
    }

    // 3. Mismatched 144 Hz display for 60 FPS target -> falls back to explicit 60 FPS pacing.
    {
        ur::CapturePacer pacer;
        ur::win::configureHostCapturePacer(pacer, 60, 144.0, 144.0);
        const uint64_t t0 = 3'000'000ULL;
        if (pacer.delayUS(t0) != 0ULL) {
            std::fprintf(stderr, "FAIL: fallback 60@144 pacer delayed first frame\n");
            return false;
        }
        pacer.accepted(t0);
        const uint64_t waitUs = pacer.delayUS(t0 + 2000ULL);
        if (waitUs < 10000ULL) {
            std::fprintf(stderr, "FAIL: fallback 60@144 pacer delay too small (%llu us)\n",
                         static_cast<unsigned long long>(waitUs));
            return false;
        }
    }

    // 4. Zero / NaN / post-move null-capture reinit safety (regression for HostWin.cpp 0xc0000005).
    {
        ur::CapturePacer pacer;
        auto localCaptureInfo = std::make_unique<ur::win::DisplayInfo>();
        localCaptureInfo->refreshHz = 119.88;
        const double sourceHz = 60.0;

        auto configurePacer = [&](double captureHz) {
            ur::win::configureHostCapturePacer(pacer, 60, captureHz, sourceHz);
        };

        // Initial configure before move.
        configurePacer(localCaptureInfo->refreshHz);

        // Move local unique_ptr into member (localCaptureInfo is now nullptr).
        std::unique_ptr<ur::win::DisplayInfo> memberCaptureInfo = std::move(localCaptureInfo);
        if (localCaptureInfo != nullptr || memberCaptureInfo == nullptr) {
            std::fprintf(stderr, "FAIL: move semantics sanity check failed\n");
            return false;
        }

        // Reinit with live memberCaptureInfo, null fallback, and NaN fallback must never crash.
        configurePacer(memberCaptureInfo ? memberCaptureInfo->refreshHz : 0.0);
        configurePacer(localCaptureInfo ? localCaptureInfo->refreshHz : 0.0);
        configurePacer(std::numeric_limits<double>::quiet_NaN());

        // Matched fallback (sourceHz=60.0) paces burst frames cleanly after startup slack.
        const uint64_t t0 = 4'000'000ULL;
        pacer.accepted(t0);
        pacer.accepted(t0 + 100ULL);
        if (pacer.delayUS(t0 + 200ULL) == 0ULL) {
            std::fprintf(stderr, "FAIL: matched fallback pacer after NaN/zero captureHz failed to pace\n");
            return false;
        }

        // Unmatched fallback when both captureHz and sourceHz are invalid -> explicit 60 FPS pacing.
        ur::win::configureHostCapturePacer(pacer, 60, std::numeric_limits<double>::quiet_NaN(), 0.0);
        const uint64_t t1 = 5'000'000ULL;
        pacer.accepted(t1);
        if (pacer.delayUS(t1 + 2000ULL) < 10000ULL) {
            std::fprintf(stderr, "FAIL: explicit fallback pacer after NaN/0 Hz failed to pace\n");
            return false;
        }
    }

    std::printf("PASS: HostWin configureHostCapturePacer math & non-null reinit safety\n");
    return true;
}

} // namespace

int main() {
    if (!testCursorCore()) return 1;
    if (!testDynamicDisplay()) return 1;
    if (!testHevcBitstreamRoundTrip()) return 1;
    if (!testDirectTlsLoopback()) return 1;
    if (!testDirectTlsRejectsBadProof()) return 1;
    if (!testDirectTlsRejectsBadPin()) return 1;
    if (!testWaitDirectTlsHandshake()) return 1;
    if (!testLocalNetworkWin()) return 1;
    if (!testAudioPcmConverter()) return 1;
    if (!testAudioPacketizerAndSilenceGate()) return 1;
    if (!testDirectTlsAudioLane()) return 1;
    if (!testHdr10ColorAndSei()) return 1;
    if (!testDesktopStateWin()) return 1;
    if (!testInputWinLifecycleAndValidation()) return 1;
    if (!testHostWinPacerAndReinitSafety()) return 1;
    std::printf("ALL WIN UNIT TESTS PASSED!\n");
    return 0;
}

#endif // UR_CURSOR_TEST_ONLY
