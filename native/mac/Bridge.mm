#include "Endpoints.hpp"
#include "DirectTls.hpp"
#ifdef UR_WINDOW_PREVIEW
#include "preview/Lease.h"
#endif
#include <arpa/inet.h>
#include <cmath>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <netinet/tcp_fsm.h>

// Koffi is only used for control-plane calls on Electron's main thread.
// The endpoint owns one end of a socketpair. Node takes ownership of the
// other end and pipes only encoded data into an authenticated TLS connection.
namespace {
struct Endpoint {
    ur::Link link;
    id<URSession> session;
    bool host,authentication;
    bool started=false;
    bool singleSlot=false;
};
}
#define UR_API extern "C" __attribute__((visibility("default")))

UR_API uint32_t ur_version() {
#if defined(UR_SUNSHINE_WINDOW) && defined(UR_FIXTURE)
    return 104;
#elif defined(UR_SUNSHINE_WINDOW) && defined(UR_WINDOW_FIXTURE)
    return 103;
#elif defined(UR_FIXTURE)
    return 101;
#elif defined(UR_WINDOW_FIXTURE)
    return 102;
#else
    return 1;
#endif
}

#if defined(UR_SUNSHINE_WINDOW) && defined(UR_FIXTURE)
// ABI 104 sends continuous generated NV12 frames only. The receiving
// endpoint always belongs to an independent synthetic test receiver.
static constexpr bool syntheticSender(uintptr_t view,uint32_t display,int w,int h,int fps,bool hevc) {
    return !view && display==1 && hevc && (fps==60 || fps==120) &&
        ((w==1920 && h==1080) || (w==2560 && (h==1440 || h==1600)) ||
         (w==3024 && h==1964) || (w==3520 && h==1980 && fps==120) || (w==3840 && h==2160));
}
static_assert(syntheticSender(0,1,1920,1080,60,true) && syntheticSender(0,1,2560,1440,120,true) &&
              syntheticSender(0,1,2560,1600,120,true) && syntheticSender(0,1,3024,1964,60,true) &&
              syntheticSender(0,1,3520,1980,120,true) && syntheticSender(0,1,3840,2160,60,true));
static_assert(!syntheticSender(1,0,1920,1080,60,true) && !syntheticSender(0,2,1920,1080,60,true) &&
              !syntheticSender(0,1,220,160,60,true) && !syntheticSender(0,1,2560,1600,30,true) &&
              !syntheticSender(0,1,3840,2160,120,false));
#endif

static Endpoint *openEndpoint(uintptr_t view,uint32_t display,int w,int h,int fps,int kbps,bool hevc,int *fd,bool authentication) {
    @autoreleasepool {
#if defined(UR_SUNSHINE_WINDOW) && defined(UR_FIXTURE)
        if (authentication || !syntheticSender(view,display,w,h,fps,hevc) ||
            getenv("UR_SINGLE_FRAME") || getenv("UR_DROP_FIRST")) return nullptr;
#endif
        if (!fd || !NSThread.isMainThread || (view==0)==(display==0) ||
            w<16 || h<16 || w>3840 || h>2160 || w%2 || h%2 ||
            (fps!=30 && fps!=60 && fps!=120) || kbps<500 || kbps>160000) return nullptr;
        if (authentication && (w>1920 || h>1080 || fps!=30 || kbps!=40000 || !hevc)) return nullptr;
        auto link=std::make_shared<ur::Channel>(ur::StreamFormat{w,h,fps,kbps,hevc},
            authentication ? ur::Diagnostics::disabled : ur::Diagnostics::desktop);
        int handle=link->openPair();
        if (handle<0) return nullptr;
        id<URSession> session;
        if (view) {
            URViewer *viewer=[[URViewer alloc] initWithLink:link view:(__bridge NSView*)(void*)view];
            if (authentication) [viewer requireLoginSurface];
            session=viewer;
        }
        else session=[[URHost alloc] initWithLink:link display:display authentication:authentication];
        if (!session) { close(handle); return nullptr; }
        *fd=handle;
        return new Endpoint{link,session,display!=0,authentication};
    }
}
UR_API Endpoint *ur_open(uintptr_t view,uint32_t display,int w,int h,int fps,int kbps,bool hevc,int *fd) {
    return openEndpoint(view,display,w,h,fps,kbps,hevc,fd,false);
}
#if defined(UR_DIRECT_TLS) && defined(UR_WINDOW_PREVIEW)
static bool parseIPv4HostOrder(const char *ip,uint32_t &out) {
    if (!ip || !*ip) return false;
    in_addr addr{};
    if (inet_pton(AF_INET,ip,&addr)!=1) return false;
    out=ntohl(addr.s_addr);
    return true;
}

// Desktop-only in-process mutual TLS 1.3 media endpoints (zero socketpair).
// Login/authentication sessions never use this path.
UR_API Endpoint *ur_open_direct_host(uint32_t display,int w,int h,int fps,int kbps,bool hevc,
                                     const char *localIP,const char *remoteIP,
                                     const uint8_t *certDer,uint32_t certLen,
                                     const uint8_t *rawKey,uint32_t rawKeyLen,
                                     const uint8_t *peerPin,const uint8_t *proof,
                                     uint16_t *boundPort) {
    @autoreleasepool {
        if (!NSThread.isMainThread || !display || !boundPort ||
            w<16 || h<16 || w>3840 || h>2160 || w%2 || h%2 ||
            (fps!=30 && fps!=60 && fps!=120) || kbps<500 || kbps>160000 ||
            !certDer || !certLen || certLen>16384 || !rawKey || rawKeyLen!=97 ||
            !peerPin || !proof) return nullptr;
        ur::DirectTlsConfig cfg{};
        if (!parseIPv4HostOrder(localIP,cfg.localIPv4) || !parseIPv4HostOrder(remoteIP,cfg.remoteIPv4))
            return nullptr;
        cfg.port=0;
        cfg.certDer=certDer; cfg.certLen=certLen;
        cfg.rawKey=rawKey; cfg.rawKeyLen=rawKeyLen;
        cfg.peerPin=peerPin; cfg.proof=proof;
        auto link=std::make_shared<ur::Channel>(ur::StreamFormat{w,h,fps,kbps,hevc},ur::Diagnostics::desktop);
        uint16_t port=0;
        if (!link->openDirectHost(cfg,&port) || port<1024) return nullptr;
        URHost *session=[[URHost alloc] initWithLink:link display:display authentication:false];
        if (!session) { link->stop(); return nullptr; }
        *boundPort=port;
        return new Endpoint{link,session,true,false};
    }
}

UR_API Endpoint *ur_open_direct_viewer(uintptr_t view,int w,int h,int fps,int kbps,bool hevc,
                                       const char *localIP,const char *remoteIP,uint16_t port,
                                       const uint8_t *certDer,uint32_t certLen,
                                       const uint8_t *rawKey,uint32_t rawKeyLen,
                                       const uint8_t *peerPin,const uint8_t *proof) {
    @autoreleasepool {
        if (!NSThread.isMainThread || !view || port<1024 ||
            w<16 || h<16 || w>3840 || h>2160 || w%2 || h%2 ||
            (fps!=30 && fps!=60 && fps!=120) || kbps<500 || kbps>160000 ||
            !certDer || !certLen || certLen>16384 || !rawKey || rawKeyLen!=97 ||
            !peerPin || !proof) return nullptr;
        ur::DirectTlsConfig cfg{};
        if (!parseIPv4HostOrder(localIP,cfg.localIPv4) || !parseIPv4HostOrder(remoteIP,cfg.remoteIPv4))
            return nullptr;
        cfg.port=port;
        cfg.certDer=certDer; cfg.certLen=certLen;
        cfg.rawKey=rawKey; cfg.rawKeyLen=rawKeyLen;
        cfg.peerPin=peerPin; cfg.proof=proof;
        auto link=std::make_shared<ur::Channel>(ur::StreamFormat{w,h,fps,kbps,hevc},ur::Diagnostics::desktop);
        if (!link->openDirectViewer(cfg)) return nullptr;
        URViewer *session=[[URViewer alloc] initWithLink:link view:(__bridge NSView*)(void*)view];
        if (!session) { link->stop(); return nullptr; }
        return new Endpoint{link,session,false,false};
    }
}
#endif
#if !defined(UR_FIXTURE) && !defined(UR_WINDOW_FIXTURE)
UR_API Endpoint *ur_open_login(uint32_t display,int w,int h,int *fd) {
#ifdef UR_WINDOW_PREVIEW
    if (!display) {
        @autoreleasepool {
            if (!NSThread.isMainThread) return nullptr;
            const auto source=preview::takePreparedWindow(w,h);
            if (!source || !fd) return nullptr;
            auto link=std::make_shared<ur::Channel>(ur::StreamFormat{w,h,30,40000,true},
                                                     ur::Diagnostics::disabled);
            auto session=[[URHost alloc] initWithLink:link previewSource:*source];
            if (!session) return nullptr;
            const int handle=link->openPair();
            if (handle<0) return nullptr;
            *fd=handle;
            return new Endpoint{link,session,true,true};
        }
    }
#endif
    return openEndpoint(0,display,w,h,30,40000,true,fd,true);
}
// Both ends are classified before any callback can see this channel.
UR_API Endpoint *ur_open_login_viewer(uintptr_t view,int w,int h,int *fd) {
    return openEndpoint(view,0,w,h,30,40000,true,fd,true);
}
UR_API bool ur_login_visible(Endpoint *endpoint) {
    if (!NSThread.isMainThread || !endpoint || !endpoint->started || !endpoint->authentication ||
        endpoint->host || endpoint->link->status()!=ur::running) return false;
    return [(URViewer *)endpoint->session loginVisible];
}
UR_API int ur_login_owner(Endpoint *endpoint) {
    if (!endpoint || !endpoint->host || !NSThread.isMainThread) return 0;
    return [(URHost *)endpoint->session loginOwnerPID];
}
#ifdef UR_WINDOW_PREVIEW
UR_API bool ur_confirm_login_window(Endpoint *endpoint) {
    return NSThread.isMainThread && endpoint && endpoint->started && endpoint->host &&
        endpoint->authentication && endpoint->link->status()==ur::running &&
        [(URHost *)endpoint->session confirmLoginSurface];
}
#endif
// A host that predates the native capture guard must not infer visibility
// from a controller's "watching" message. Key releases need the separate
// ownership check even after this predicate becomes false.
UR_API bool ur_login_source_ready(Endpoint *endpoint) {
    return NSThread.isMainThread && endpoint && endpoint->started && endpoint->host &&
        endpoint->authentication && endpoint->link->status()==ur::running;
}
#endif
// Set once on the main thread, before dispatching capture work. The value
// comes from the host's local display, never from video negotiation.
UR_API void ur_source_hz(Endpoint *endpoint,double hz) {
    if (endpoint && endpoint->host && NSThread.isMainThread)
        [(URHost *)endpoint->session setSourceHz:hz];
}
#if !defined(UR_FIXTURE) && !defined(UR_WINDOW_FIXTURE) && !defined(UR_SYSTEM_LOGIN_ONLY)
// Only the regular desktop host may opt out of capturing the cursor.
UR_API bool ur_use_local_cursor(Endpoint *endpoint) {
    if (!NSThread.isMainThread || !endpoint || !endpoint->host ||
        endpoint->authentication || endpoint->started) return false;
    return [(URHost *)endpoint->session useLocalCursor];
}
UR_API bool ur_use_single_slot_encoder(Endpoint *ep) {
    if (!NSThread.isMainThread || !ep || !ep->host || ep->authentication || ep->started ||
        !ep->link->stats.enabled() || ep->link->status()!=ur::waiting || ep->singleSlot) return false;
#ifdef UR_FLASH_LAB
    if (ep->link->trial) return false;
#endif
    const auto& f=ep->link->format;
    if (!f.hevc || (f.fps!=60 && f.fps!=120)) return false;
    if (![(URHost *)ep->session useSingleSlotEncoder]) return false;
    ep->singleSlot=true;
    return true;
}
#endif
#ifdef UR_DESKTOP_LATEST_FRAME
UR_API bool ur_use_latest_frame(Endpoint *ep) {
    if (!NSThread.isMainThread || !ep || !ep->host || ep->authentication || ep->started ||
        !ep->link->stats.enabled() || ep->link->status()!=ur::waiting || ep->link->freshness) return false;
#ifdef UR_FLASH_LAB
    if (ep->link->trial) return false;
#endif
    const auto& f=ep->link->format;
    if (!f.hevc || (f.fps!=60 && f.fps!=120)) return false;
    ep->link->freshness=std::make_unique<ur::flash::Freshness>();
    return true;
}
#endif
// Recovery is a desktop opt-in. Never signal it on a login channel.
UR_API void ur_enable_still_recovery(Endpoint *endpoint) {
    if (endpoint && !endpoint->authentication && !endpoint->host && NSThread.isMainThread && !endpoint->started)
        [(URViewer *)endpoint->session enableStillRecovery];
}
UR_API void ur_start(Endpoint *endpoint) {
    endpoint->started=true;
    @autoreleasepool { [endpoint->session start]; }
}
#ifdef UR_FLASH_LAB
UR_API bool ur_flash_enable(Endpoint *ep,uint32_t mode) {
    if (!ep || ep->started || ep->authentication || !NSThread.isMainThread ||
        !ep->link->stats.enabled() || ep->link->trial || ep->link->freshness || ep->singleSlot || mode>3) return false;
    const auto& f=ep->link->format;
    if (f.width!=3840 || f.height!=2160 || !f.hevc || (f.fps!=60 && f.fps!=120)) return false;
    ep->link->trial=std::make_unique<ur::flash::Trial>(mode);
    if (ep->host && ep->link->trial->latest())
        ep->link->freshness=std::make_unique<ur::flash::Freshness>();
    return true;
}
UR_API uint32_t ur_flash_visibility(Endpoint *ep) {
    // Check while waiting for the first drawable, too. A running channel
    // already implies at least one valid Metal presentation on this viewer.
    if (!NSThread.isMainThread || !ep || ep->host || ep->authentication ||
        !ep->link->trial || !ep->link->alive()) return 0;
    @autoreleasepool {
        @try { return [(URViewer *)ep->session flashVisibility]; }
        @catch (NSException *exception) { return 0; }
    }
}
UR_API void ur_flash_mark(Endpoint *ep,uint32_t id) {
    if (ep && ep->started && !ep->host && !ep->authentication && ep->link->trial && id)
        ep->link->trial->stats.mark(id);
}
UR_API void ur_flash_reset(Endpoint *ep) {
    if (ep && !ep->authentication && ep->link->trial) ep->link->trial->stats.reset();
}
UR_API int ur_flash_report(Endpoint *ep,void *out,int cap) {
    if (!ep || ep->authentication || !ep->link->trial || !out || cap<1 || cap>65536) return 0;
    @autoreleasepool {
        NSDictionary *summary=ep->link->trial->stats.report();
        NSData *bytes=[NSJSONSerialization dataWithJSONObject:summary options:0 error:nil];
        if (!bytes || bytes.length>NSUInteger(cap)) return 0;
        memcpy(out,bytes.bytes,bytes.length);
        return int(bytes.length);
    }
}
#endif
UR_API int ur_status(Endpoint *endpoint) {
#ifdef UR_FLASH_LAB
    // The JS trial visibility monitor starts only after the first actual
    // presentation. Use its existing startup poll to recover a missed
    // occlusion notification without forcing any window to the front.
    if (NSThread.isMainThread && endpoint->started && !endpoint->host && !endpoint->authentication &&
        endpoint->link->trial && endpoint->link->status()==ur::waiting)
        (void)ur_flash_visibility(endpoint);
#endif
    return endpoint->link->status();
}
UR_API int ur_metrics(Endpoint *endpoint,void *out,int capacity) {
    if (!endpoint || endpoint->authentication || !out || capacity<=0) return 0;
    @autoreleasepool {
        auto stats=endpoint->link->stats.report(endpoint->host);
        if (!stats) return 0;
#ifdef UR_DESKTOP_SYNC_SAMPLE
        // Viewer-local metadata only, outside the per-frame and wire paths.
        if (!endpoint->host && NSThread.isMainThread && endpoint->started &&
            endpoint->link->status()==ur::running) {
            NSNumber *state=nil;
            @try { state=[(URViewer *)endpoint->session sampleDisplaySync]; }
            @catch(NSException *exception) { /* Keep the rest of the report. */ }
            if (state) {
                NSMutableDictionary *sample=[stats mutableCopy];
                sample[@"displaySync"]=state;
                stats=sample;
            }
        }
#endif
        NSData *json=[NSJSONSerialization dataWithJSONObject:stats options:0 error:nil];
        if (!json || json.length>(NSUInteger)capacity) return 0;
        memcpy(out,json.bytes,json.length);
        return (int)json.length;
    }
}
// Apple's responsive multimedia class is intended for screen sharing.
// Only touch our connected TCP media socket. Failure leaves the default QoS.
UR_API bool ur_responsive_media(int fd) {
    if (fd<0) return false;
    tcp_connection_info info{};
    socklen_t size=sizeof(info);
    if (getsockopt(fd,IPPROTO_TCP,TCP_CONNECTION_INFO,&info,&size) || info.tcpi_state!=TCPS_ESTABLISHED)
        return false;
    int type=NET_SERVICE_TYPE_RV;
    if (setsockopt(fd,SOL_SOCKET,SO_NET_SERVICE_TYPE,&type,sizeof(type))) return false;
    size=sizeof(type);
    int applied=-1;
    return !getsockopt(fd,SOL_SOCKET,SO_NET_SERVICE_TYPE,&applied,&size) &&
           applied==NET_SERVICE_TYPE_RV;
}
// Prioritize latency-sensitive control traffic (input, pings) ahead of bulk
// media on Wi-Fi. Prefer interactive voice (VO) and fall back to responsive
// video (RV) if the OS or sandbox declines VO.
UR_API bool ur_control_qos(int fd) {
    if (fd<0) return false;
    tcp_connection_info info{};
    socklen_t size=sizeof(info);
    if (getsockopt(fd,IPPROTO_TCP,TCP_CONNECTION_INFO,&info,&size) || info.tcpi_state!=TCPS_ESTABLISHED)
        return false;
    const int targets[]={NET_SERVICE_TYPE_VO,NET_SERVICE_TYPE_RV};
    for (int target : targets) {
        int type=target;
        if (setsockopt(fd,SOL_SOCKET,SO_NET_SERVICE_TYPE,&type,sizeof(type))) continue;
        socklen_t appliedSize=sizeof(type);
        int applied=-1;
        if (!getsockopt(fd,SOL_SOCKET,SO_NET_SERVICE_TYPE,&applied,&appliedSize) && applied==target)
            return true;
    }
    return false;
}

// Query only the connected media socket passed by the local main process.
// These counters cover the life of that socket. They are not packet loss.
UR_API bool ur_tcp(int socket,uint64_t *out) {
    tcp_connection_info info{};
    socklen_t size=sizeof(info);
    if (socket<0 || !out || getsockopt(socket,IPPROTO_TCP,TCP_CONNECTION_INFO,&info,&size) ||
        size<offsetof(tcp_connection_info,tcpi_txretransmitpackets)+sizeof(info.tcpi_txretransmitpackets)) return false;
    out[0]=info.tcpi_txpackets;
    out[1]=info.tcpi_txretransmitpackets;
    out[2]=info.tcpi_txretransmitbytes;
    out[3]=info.tcpi_snd_sbbytes;
    return true;
}
UR_API void ur_layout(Endpoint *endpoint,double x,double y,double w,double h,double hx,double hy,double hw,double hh) {
    if (!endpoint->host && NSThread.isMainThread) @autoreleasepool {
        [(URViewer*)endpoint->session layout:NSMakeRect(x,y,w,h) exclude:NSMakeRect(hx,hy,hw,hh)];
    }
}
#if !defined(UR_SYSTEM_LOGIN_ONLY)
UR_API void ur_hud_overlay(Endpoint *endpoint,const uint8_t *bgra,int texW,int texH,
                           double x,double y,double w,double h) {
    if (!endpoint || endpoint->host || endpoint->authentication || !NSThread.isMainThread) return;
#ifdef UR_FLASH_LAB
    if (endpoint->link->trial) return;
#endif
    @autoreleasepool {
        if (!bgra || texW<=0 || texH<=0) {
            [(URViewer *)endpoint->session setHudOverlay:nullptr width:0 height:0 rect:NSZeroRect];
            return;
        }
        if (texW>4096 || texH>4096 ||
            !std::isfinite(x) || !std::isfinite(y) || !std::isfinite(w) || !std::isfinite(h) ||
            x<0 || y<0 || w<=0 || h<=0 || x>32768 || y>32768 || w>32768 || h>32768) return;
        [(URViewer *)endpoint->session setHudOverlay:bgra width:texW height:texH rect:NSMakeRect(x,y,w,h)];
    }
}
#endif
UR_API uint32_t ur_input(Endpoint *endpoint,uint32_t marker) {
    if (!endpoint || endpoint->authentication) return 0;
    if (!endpoint->host) return endpoint->link->stats.beginInput();
    endpoint->link->stats.posted(marker);
    return 0;
}
UR_API void ur_sync(Endpoint *endpoint,bool enabled) {
    if (endpoint && !endpoint->host && !endpoint->authentication && NSThread.isMainThread)
        [(URViewer*)endpoint->session setDisplaySync:enabled];
}
UR_API void ur_close(Endpoint *endpoint) {
    if (endpoint) @autoreleasepool {
        [endpoint->session stop];
        delete endpoint;
    }
}
