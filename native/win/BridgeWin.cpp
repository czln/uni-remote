#include "../common/BridgeApi.h"
#include "ChannelWin.hpp"
#include "DirectTlsWin.hpp"
#include "DisplayWin.hpp"
#include "HostWin.hpp"

#include <cstring>
#include <memory>
#include <string>

struct UrEndpoint {
    ur::win::LinkWin link;
    std::unique_ptr<ur::win::HostWin> host;
    bool started = false;
    bool singleSlot = false;
};

UR_BRIDGE_API uint32_t ur_version() {
    return 1;
}

UR_BRIDGE_API UrEndpoint *ur_open_direct_host(
    uint32_t display,
    int w, int h, int fps, int kbps, bool hevc,
    const char *localIP, const char *remoteIP,
    const uint8_t *certDer, uint32_t certLen,
    const uint8_t *rawKey, uint32_t rawKeyLen,
    const uint8_t *peerPin, const uint8_t *proof,
    uint16_t *boundPort) {
    (void)display;
    if (!boundPort || !hevc ||
        w < 16 || h < 16 || w > 3840 || h > 2160 || (w % 2) != 0 || (h % 2) != 0 ||
        (fps != 30 && fps != 60 && fps != 120) || kbps < 500 || kbps > 160000 ||
        !certDer || !certLen || certLen > ur::direct_tls::maxCertLen ||
        !rawKey || rawKeyLen != ur::direct_tls::rawKeyLen ||
        !peerPin || !proof) {
        return nullptr;
    }

    ur::DirectTlsConfig cfg{};
    if (!ur::win::parseIPv4HostOrder(localIP, cfg.localIPv4) ||
        !ur::win::parseIPv4HostOrder(remoteIP, cfg.remoteIPv4)) {
        return nullptr;
    }
    cfg.port = 0;
    cfg.certDer = certDer;
    cfg.certLen = certLen;
    cfg.rawKey = rawKey;
    cfg.rawKeyLen = rawKeyLen;
    cfg.peerPin = peerPin;
    cfg.proof = proof;

    auto link = std::make_shared<ur::win::ChannelWin>(
        ur::StreamFormat{w, h, fps, kbps, hevc}, ur::Diagnostics::desktop);
    uint16_t port = 0;
    if (!link->openDirectHost(cfg, &port) || port < 1024) {
        return nullptr;
    }

    auto host = std::make_unique<ur::win::HostWin>(link);
    *boundPort = port;
    return new UrEndpoint{std::move(link), std::move(host), false, false};
}

UR_BRIDGE_API void ur_start(UrEndpoint *ep) {
    if (!ep || ep->started || !ep->host) return;
    ep->started = true;
    ep->host->start();
}

UR_BRIDGE_API int ur_status(UrEndpoint *ep) {
    if (!ep || !ep->link) return ur::ioError;
    return ep->link->status();
}

UR_BRIDGE_API void ur_close(UrEndpoint *ep) {
    if (!ep) return;
    if (ep->host) ep->host->stop();
    if (ep->link) ep->link->stop(ur::stopped);
    delete ep;
}

UR_BRIDGE_API int ur_metrics(UrEndpoint *ep, void *out, int capacity) {
    if (!ep || !ep->link || !out || capacity <= 0) return 0;
    ur::win::TcpTelemetry tcp{};
    const bool hasTcp = ep->link->queryTcpTelemetry(tcp);
    const std::string json = ep->link->stats.reportHostJson(hasTcp ? &tcp : nullptr);
    if (json.empty() || json.size() > static_cast<size_t>(capacity)) return 0;
    std::memcpy(out, json.data(), json.size());
    return static_cast<int>(json.size());
}

UR_BRIDGE_API uint32_t ur_input(UrEndpoint *ep, uint32_t marker) {
    if (!ep || !ep->link) return 0;
    ep->link->stats.posted(marker);
    return 0;
}

UR_BRIDGE_API void ur_source_hz(UrEndpoint *ep, double hz) {
    if (ep && ep->host) {
        ep->host->setSourceHz(hz);
    }
}

UR_BRIDGE_API bool ur_use_local_cursor(UrEndpoint *ep) {
    if (!ep || ep->started || !ep->host) return false;
    return ep->host->useLocalCursor();
}

UR_BRIDGE_API bool ur_use_latest_frame(UrEndpoint *ep) {
    if (!ep || ep->started || !ep->link || !ep->link->stats.enabled() ||
        ep->link->status() != ur::waiting || ep->link->freshness) {
        return false;
    }
    const auto &f = ep->link->format;
    if (!f.hevc || (f.fps != 60 && f.fps != 120)) return false;
    ep->link->freshness = std::make_unique<ur::flash::Freshness>();
    return true;
}

UR_BRIDGE_API bool ur_use_single_slot_encoder(UrEndpoint *ep) {
    if (!ep || ep->started || ep->singleSlot || !ep->host) return false;
    if (!ep->host->useSingleSlotEncoder()) return false;
    ep->singleSlot = true;
    return true;
}

UR_BRIDGE_API void ur_enable_still_recovery(UrEndpoint *ep) {
    // Still recovery is viewer-initiated via heartbeat pulses; host always
    // supports it automatically when the viewer opts in.
    (void)ep;
}

UR_BRIDGE_API bool ur_enable_audio(UrEndpoint *ep) {
    if (!ep || ep->started || !ep->host || !ep->link ||
        !ep->link->stats.enabled() || ep->link->status() != ur::waiting) {
        return false;
    }
    return ep->host->enableAudio();
}

// Safe stubs for koffi unconditional / optional bindings on Milestone 1 host DLL.
// Note: ur_open_direct_viewer is deliberately omitted until Milestone 2 so
// native-video.cjs sets directTlsHost=true and directTlsViewer=false.
UR_BRIDGE_API UrEndpoint *ur_open(uint64_t, uint32_t, int, int, int, int, bool, int *) {
    return nullptr;
}

UR_BRIDGE_API bool ur_tcp(int, uint64_t *) {
    return false;
}

UR_BRIDGE_API void ur_layout(UrEndpoint *, double, double, double, double, double, double, double, double) {}

UR_BRIDGE_API void ur_sync(UrEndpoint *, bool) {}

// Windows Independent Virtual Display (VDD + CCD topology) C ABI exports.
UR_BRIDGE_API bool ur_display_supported() {
    return ur::win::defaultDisplayManager().supported();
}

UR_BRIDGE_API uint64_t ur_display_open(int w, int h, int fps) {
    return ur::win::defaultDisplayManager().open(w, h, fps, false);
}

UR_BRIDGE_API uint64_t ur_display_open_ex(int w, int h, int fps, bool exclusive) {
    return ur::win::defaultDisplayManager().open(w, h, fps, exclusive);
}

UR_BRIDGE_API uint32_t ur_display_id(uint64_t handle) {
    return ur::win::defaultDisplayManager().displayId(handle);
}

UR_BRIDGE_API double ur_display_hz(uint64_t handle) {
    return ur::win::defaultDisplayManager().refreshHz(handle);
}

UR_BRIDGE_API int ur_display_promote(uint64_t handle) {
    return ur::win::defaultDisplayManager().promote(handle);
}

UR_BRIDGE_API bool ur_display_valid(uint64_t handle) {
    return ur::win::defaultDisplayManager().valid(handle);
}

UR_BRIDGE_API bool ur_display_verify(uint64_t handle, int w, int h, int fps) {
    return ur::win::defaultDisplayManager().verify(handle, w, h, fps);
}

UR_BRIDGE_API uint64_t ur_display_retire(uint64_t handle) {
    return ur::win::defaultDisplayManager().retire(handle);
}

UR_BRIDGE_API int ur_display_restore_state(uint64_t token) {
    return ur::win::defaultDisplayManager().restoreState(token);
}

UR_BRIDGE_API bool ur_display_waiting(uint64_t token) {
    return ur::win::defaultDisplayManager().waiting(token);
}
