#include "../common/BridgeApi.h"
#include "ChannelWin.hpp"
#include "DesktopStateWin.hpp"
#include "DirectTlsWin.hpp"
#include "DisplayWin.hpp"
#include "HostWin.hpp"
#include "LoginHostWin.hpp"
#include "InputWin.hpp"
#include "PresenterWin.hpp"
#include "ViewerWin.hpp"

#include <objbase.h>
#include <shellapi.h>

#include <cstring>
#include <memory>
#include <string>

struct UrEndpoint {
    ur::win::LinkWin link;
    std::unique_ptr<ur::win::HostWin> host;
    std::unique_ptr<ur::win::LoginHostWin> loginHost;
    std::unique_ptr<ur::win::ViewerWin> viewer;
    bool started = false;
    bool singleSlot = false;
};

UR_BRIDGE_API uint32_t ur_version() {
    return 1;
}

namespace {
bool directConfig(
    int w, int h, int fps, int kbps, bool hevc,
    const char *localIP, const char *remoteIP,
    const uint8_t *certDer, uint32_t certLen,
    const uint8_t *rawKey, uint32_t rawKeyLen,
    const uint8_t *peerPin, const uint8_t *proof,
    ur::DirectTlsConfig &cfg) {
    if (!hevc ||
        w < 16 || h < 16 || w > 3840 || h > 2160 || (w % 2) != 0 || (h % 2) != 0 ||
        (fps != 30 && fps != 60 && fps != 120) || kbps < 500 || kbps > 160000 ||
        !certDer || !certLen || certLen > ur::direct_tls::maxCertLen ||
        !rawKey || rawKeyLen != ur::direct_tls::rawKeyLen ||
        !peerPin || !proof) {
        return false;
    }

    if (!ur::win::parseIPv4HostOrder(localIP, cfg.localIPv4) ||
        !ur::win::parseIPv4HostOrder(remoteIP, cfg.remoteIPv4)) {
        return false;
    }
    cfg.certDer = certDer;
    cfg.certLen = certLen;
    cfg.rawKey = rawKey;
    cfg.rawKeyLen = rawKeyLen;
    cfg.peerPin = peerPin;
    cfg.proof = proof;

    return true;
}
} // namespace

UR_BRIDGE_API UrEndpoint *ur_open_direct_host(
    uint32_t display,
    int w, int h, int fps, int kbps, bool hevc,
    const char *localIP, const char *remoteIP,
    const uint8_t *certDer, uint32_t certLen,
    const uint8_t *rawKey, uint32_t rawKeyLen,
    const uint8_t *peerPin, const uint8_t *proof,
    uint16_t *boundPort) try {
    (void)display;
    ur::DirectTlsConfig cfg{};
    if (!boundPort || !directConfig(w, h, fps, kbps, hevc, localIP, remoteIP,
            certDer, certLen, rawKey, rawKeyLen, peerPin, proof, cfg)) return nullptr;
    auto ep = std::make_unique<UrEndpoint>();
    ep->link = std::make_shared<ur::win::ChannelWin>(ur::StreamFormat{w, h, fps, kbps, hevc});
    uint16_t port = 0;
    if (!ep->link->openDirectHost(cfg, &port) || port < 1024) return nullptr;
    ep->host = std::make_unique<ur::win::HostWin>(ep->link);
    *boundPort = port;
    return ep.release();
} catch (...) { return nullptr; }

UR_BRIDGE_API UrEndpoint *ur_open_direct_viewer(
    uint64_t view,
    int w, int h, int fps, int kbps, bool hevc,
    const char *localIP, const char *remoteIP, uint16_t port,
    const uint8_t *certDer, uint32_t certLen,
    const uint8_t *rawKey, uint32_t rawKeyLen,
    const uint8_t *peerPin, const uint8_t *proof) try {
    ur::DirectTlsConfig cfg{};
    if (!view || port < 1024 || ur::win::isRunningAsSystem() ||
        !directConfig(w, h, fps, kbps, hevc, localIP, remoteIP,
            certDer, certLen, rawKey, rawKeyLen, peerPin, proof, cfg)) return nullptr;
    cfg.port = port;
    auto ep = std::make_unique<UrEndpoint>();
    ep->link = std::make_shared<ur::win::ChannelWin>(ur::StreamFormat{w, h, fps, kbps, hevc});
    ep->viewer = std::make_unique<ur::win::ViewerWin>(ep->link);
    if (!ep->viewer->open(view) || !ep->link->openDirectViewer(cfg)) return nullptr;
    return ep.release();
} catch (...) { return nullptr; }

UR_BRIDGE_API bool ur_win_login_available() {
    return ur::win::hasLockedConsole();
}
UR_BRIDGE_API UrEndpoint *ur_win_open_login_host(int w,int h) try {
    const auto target=ur::win::lockedTarget();
    if (!target || w<16 || h<16 || w>1920 || h>1080 || ((w|h)&1)) return nullptr;
    auto ep=std::make_unique<UrEndpoint>();
    ep->link=std::make_shared<ur::win::ChannelWin>(
        ur::StreamFormat{w,h,30,40000,true,false},ur::Diagnostics::disabled);
    ep->loginHost=std::make_unique<ur::win::LoginHostWin>(ep->link,target);
    return ep.release();
} catch (...) {return nullptr;}

UR_BRIDGE_API bool ur_login_source_ready(UrEndpoint *ep) try {
    return ep && ep->started && ep->loginHost && ep->loginHost->ready();
} catch (...) {return false;}
UR_BRIDGE_API bool ur_confirm_login_window(UrEndpoint *ep) try {
    return ep && ep->started && ep->loginHost && ep->loginHost->confirm();
} catch (...) {return false;}
UR_BRIDGE_API int32_t ur_win_login_input(UrEndpoint *ep,int32_t kind,int32_t p1,int32_t p2,
                                         int32_t p3,uint32_t flags) try {
    return ep && ep->started && ep->loginHost ? ep->loginHost->input(kind,p1,p2,p3,flags) : -1;
} catch (...) {return -1;}

UR_BRIDGE_API UrEndpoint *ur_win_open_login_viewer(uint64_t view, int w, int h) try {
    if (!view || ur::win::isRunningAsSystem()) return nullptr;
    auto ep = std::make_unique<UrEndpoint>();
    ep->link = std::make_shared<ur::win::ChannelWin>(
        ur::StreamFormat{w, h, 30, 40000, true, false}, ur::Diagnostics::disabled);
    if (!ep->link->openLoginViewer()) return nullptr;
    ep->viewer = std::make_unique<ur::win::ViewerWin>(ep->link);
    if (!ep->viewer->open(view)) return nullptr;
    return ep.release();
} catch (...) { return nullptr; }

UR_BRIDGE_API int ur_win_login_receive(UrEndpoint *ep, const uint8_t *bytes, int length) try {
    if (ep && ep->started && ep->loginHost) return ep->loginHost->receive(bytes,length);
    return ep && ep->viewer ? ep->link->loginReceive(bytes, length) : -1;
} catch (...) { return -1; }

UR_BRIDGE_API int ur_win_login_feedback(UrEndpoint *ep, uint8_t *out, int capacity) try {
    if (ep && ep->started && ep->loginHost) return ep->loginHost->output(out,capacity);
    return ep && ep->viewer ? ep->link->loginFeedback(out, capacity) : -1;
} catch (...) { return -1; }

UR_BRIDGE_API bool ur_login_visible(UrEndpoint *ep) try {
    return ep && ep->started && ep->viewer && ep->viewer->loginVisible();
} catch (...) { return false; }

UR_BRIDGE_API bool ur_win_login_can_control(UrEndpoint *ep) try {
    return ep && ep->started && ep->viewer && ep->viewer->loginCanControl();
} catch (...) { return false; }

UR_BRIDGE_API bool ur_win_login_layout_pending(UrEndpoint *ep) try {
    return ep && ep->started && ep->viewer && ep->viewer->loginLayoutPending();
} catch (...) { return false; }

UR_BRIDGE_API void ur_start(UrEndpoint *ep) {
    if (!ep || ep->started) return;
    ep->started = true;
    try {
        if (ep->viewer) ep->viewer->start();
        else if (ep->loginHost) ep->loginHost->start();
        else if (ep->host) ep->host->start();
    } catch (...) { ep->link->stop(ur::ioError); }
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

UR_BRIDGE_API int ur_metrics(UrEndpoint *ep, void *out, int capacity) try {
    if (!ep || !ep->link || !ep->link->stats.enabled() || !out || capacity <= 0) return 0;
    ur::win::TcpTelemetry tcp{};
    const bool hasTcp = ep->host && ep->link->queryTcpTelemetry(tcp);
    const std::string json = ep->viewer ? ep->viewer->report() : ep->link->stats.reportHostJson(hasTcp ? &tcp : nullptr);
    if (json.empty() || json.size() > static_cast<size_t>(capacity)) return 0;
    std::memcpy(out, json.data(), json.size());
    return static_cast<int>(json.size());
} catch (...) { return 0; }

UR_BRIDGE_API uint32_t ur_input(UrEndpoint *ep, uint32_t marker) {
    if (!ep || !ep->link) return 0;
    if (ep->viewer) return ep->viewer->input();
    ep->link->stats.posted(marker);
    return 0;
}

UR_BRIDGE_API void ur_source_hz(UrEndpoint *ep, double hz) {
    if (ep && ep->host) {
        ep->host->setSourceHz(hz);
    }
}

UR_BRIDGE_API int ur_cursor_poll(UrEndpoint *ep, uint64_t *seq, int32_t *meta,
                                 uint64_t *hash, uint8_t *rgba, int capacity) try {
    if (!ep || !ep->host || ep->loginHost || !ep->started) return -1;
    return ep->host->pollCursor(seq, meta, hash, rgba, capacity);
} catch (...) { return -1; }

UR_BRIDGE_API bool ur_use_local_cursor(UrEndpoint *ep) {
    if (!ep || ep->started || !ep->host) return false;
    return ep->host->useLocalCursor();
}

UR_BRIDGE_API bool ur_use_latest_frame(UrEndpoint *ep) {
    if (!ep || ep->started || !ep->host || !ep->link || !ep->link->stats.enabled() ||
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
    if (ep && !ep->started && ep->viewer) ep->viewer->enableStillRecovery();
}

UR_BRIDGE_API bool ur_enable_audio(UrEndpoint *ep) {
    if (!ep || ep->started || !ep->link ||
        !ep->link->stats.enabled() || ep->link->status() != ur::waiting) {
        return false;
    }
    return ep->viewer ? ep->viewer->enableAudio() : ep->host && ep->host->enableAudio();
}

UR_BRIDGE_API bool ur_enable_hdr(UrEndpoint *ep) {
    if (!ep || ep->started || !ep->link ||
        !ep->link->stats.enabled() || ep->link->status() != ur::waiting) {
        return false;
    }
    return ep->viewer ? ep->viewer->enableHdr() : ep->host && ep->host->enableHdr();
}

UR_BRIDGE_API bool ur_viewer_set_audio(UrEndpoint *ep, bool enabled, float volume) {
    return ep && ep->viewer && ep->viewer->setAudio(enabled, volume);
}

UR_BRIDGE_API bool ur_viewer_hdr(uint64_t view) {
    return view && !ur::win::isRunningAsSystem() && ur::win::PresenterWin::supportsHdr(view);
}

// The generic legacy descriptor transport is unavailable on Windows.
UR_BRIDGE_API UrEndpoint *ur_open(uint64_t, uint32_t, int, int, int, int, bool, int *) {
    return nullptr;
}

UR_BRIDGE_API bool ur_tcp(int, uint64_t *) {
    return false;
}

UR_BRIDGE_API void ur_layout(UrEndpoint *ep, double x, double y, double w, double h,
                             double hx, double hy, double hw, double hh) {
    if (ep && ep->viewer) ep->viewer->layout(x, y, w, h, hx, hy, hw, hh);
}

UR_BRIDGE_API void ur_layout_overlays(UrEndpoint *ep, double x, double y, double w, double h,
                                      double hx, double hy, double hw, double hh,
                                      double cx, double cy, double cw, double ch) {
    if (ep && ep->viewer) ep->viewer->layout(x, y, w, h, hx, hy, hw, hh, cx, cy, cw, ch);
}

UR_BRIDGE_API void ur_sync(UrEndpoint *ep, bool enabled) {
    if (ep && ep->viewer) ep->viewer->sync(enabled);
}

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

UR_BRIDGE_API bool ur_win_hdr_supported(bool virtualDisplay, uint32_t displayId) {
    return ur::win::isHdrSupported(virtualDisplay, displayId);
}

UR_BRIDGE_API bool ur_win_vdd_set_hdr(bool enable) {
    if (enable && !ur::win::isHdrSupported(true, 0)) {
        ur::win::setNextVddHdr(false);
        return false;
    }
    ur::win::setNextVddHdr(enable);
    return true;
}

namespace {

bool utf8ToWide(const char *utf8, std::wstring &out) noexcept {
    out.clear();
    if (!utf8 || utf8[0] == '\0') {
        return true;
    }
    const int needed = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, utf8, -1, nullptr, 0);
    if (needed <= 1) {
        return false;
    }
    std::wstring buf(static_cast<size_t>(needed), L'\0');
    const int written = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, utf8, -1, buf.data(), needed);
    if (written <= 1) {
        return false;
    }
    buf.resize(static_cast<size_t>(written - 1));
    out = std::move(buf);
    return true;
}

} // namespace

UR_BRIDGE_API int32_t ur_win_desktop_state(UrEndpoint *endpoint) {
    if (endpoint && endpoint->host) {
        return endpoint->host->desktopState();
    }
    return static_cast<int32_t>(ur::win::probeWinDesktopState());
}

UR_BRIDGE_API bool ur_win_is_service_host(void) {
    return ur::win::isRunningAsSystem();
}

UR_BRIDGE_API bool ur_win_input_init(void) {
    return ur::win::InputWin::instance().init();
}

UR_BRIDGE_API int32_t ur_win_input_send(
    int32_t kind, int32_t p1, int32_t p2, int32_t p3, uint32_t flags) {
    return ur::win::InputWin::instance().send(kind, p1, p2, p3, flags);
}

UR_BRIDGE_API void ur_win_input_shutdown(void) {
    ur::win::InputWin::instance().shutdown();
}

UR_BRIDGE_API int32_t ur_win_run_elevated(
    const char *exePathUtf8, const char *argsUtf8, uint32_t timeoutMs) {
    if (!exePathUtf8 || exePathUtf8[0] == '\0') {
        return -1;
    }

    std::wstring exeWide;
    std::wstring argsWide;
    if (!utf8ToWide(exePathUtf8, exeWide) || exeWide.empty()) {
        return -1;
    }
    if (argsUtf8 && argsUtf8[0] != '\0' && !utf8ToWide(argsUtf8, argsWide)) {
        return -1;
    }

    const HRESULT comHr = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
    const bool needCoUninit = (comHr == S_OK || comHr == S_FALSE);
    struct ScopedComUninit {
        bool active = false;
        ~ScopedComUninit() {
            if (active) CoUninitialize();
        }
    } comGuard{needCoUninit};

    SHELLEXECUTEINFOW sei{};
    sei.cbSize = sizeof(sei);
    sei.fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_FLAG_NO_UI | SEE_MASK_NOASYNC;
    sei.hwnd = nullptr;
    sei.lpVerb = L"runas";
    sei.lpFile = exeWide.c_str();
    sei.lpParameters = argsWide.empty() ? nullptr : argsWide.c_str();
    sei.lpDirectory = nullptr;
    sei.nShow = SW_HIDE;

    SetLastError(0);
    if (!ShellExecuteExW(&sei)) {
        const DWORD err = GetLastError();
        if (err == ERROR_CANCELLED) {
            return -2;
        }
        return -1;
    }

    if (!sei.hProcess) {
        return -1;
    }

    const DWORD waitRes = WaitForSingleObject(sei.hProcess, static_cast<DWORD>(timeoutMs));
    if (waitRes != WAIT_OBJECT_0) {
        CloseHandle(sei.hProcess);
        return -1;
    }

    DWORD exitCode = 0;
    const BOOL gotCode = GetExitCodeProcess(sei.hProcess, &exitCode);
    CloseHandle(sei.hProcess);
    if (!gotCode) {
        return -1;
    }
    return static_cast<int32_t>(exitCode);
}
