#pragma once
#import <Foundation/Foundation.h>
#include "../common/Packet.hpp"
#include "Encoder.hpp"
#include "DirectTls.hpp"
#include "../common/ChannelCore.hpp"
#include "InputHistory.hpp"
#include "SourceSkip.hpp"
#include <array>
#include <deque>
#include <memory>
#include <mutex>
#include <optional>
#include <sys/socket.h>
#include <unistd.h>
#include "Metrics.hpp"
#if defined(UR_WINDOW_PREVIEW) && defined(UR_DIRECT_TLS)
#define UR_MAC_LOCKED_STREAM
#include "LockedStream.hpp"
#endif
#if !defined(UR_SYSTEM_LOGIN_ONLY) && !defined(UR_FIXTURE) && !defined(UR_WINDOW_FIXTURE) && \
    !defined(UR_COMPARE) && !defined(UR_RENDER_COMPARE)
#define UR_DESKTOP_LATEST_FRAME
#include "flash/Freshness.hpp"
#endif
#ifdef UR_FLASH_LAB
#include "flash/Trial.hpp"
#endif

namespace ur {

class Channel final {
    int fd=-1;
#ifdef UR_DIRECT_TLS
    std::shared_ptr<DirectTls> direct;
    std::mutex controlWriteLock;
    std::mutex audioWriteLock;
#endif
    std::mutex writeLock;
    ChannelState state;
public:
    // Fixed at open, except format.hdr which may be enabled pre-start on the
    // main thread before any worker queue starts.
    StreamFormat format;
    Metrics stats;
#ifdef UR_MAC_LOCKED_STREAM
    // Set before opening TLS. Immutable ownership once workers start.
    std::unique_ptr<LockedStream> lockedStream;
#endif
#ifdef UR_DESKTOP_LATEST_FRAME
    // Allocated before start only for an opted-in host. Once running, all
    // policy updates are confined to its serial capture queue.
    std::unique_ptr<flash::Freshness> freshness;
#endif
#ifdef UR_FLASH_LAB
    std::unique_ptr<flash::Trial> trial;
#endif
    explicit Channel(StreamFormat format,Diagnostics diagnostics=Diagnostics::desktop)
        : format(format),stats(format,diagnostics) {}
    Channel(const Channel&)=delete;
    Channel& operator=(const Channel&)=delete;
    ~Channel() {
#ifdef UR_DIRECT_TLS
        if (direct) direct->stop(stopped);
#endif
        if (fd>=0) close(fd);
    }
#ifdef UR_LAN_RECEIVER
    // Benchmark child only. Inherit the unnamed stream from its TLS parent.
    bool adoptReceiver();
#else
    int openPair();
#endif
#ifdef UR_DIRECT_TLS
    bool directEligible() const {
#ifdef UR_MAC_LOCKED_STREAM
        if (lockedStream) return !stats.enabled() && !lockedStream->desktop();
#endif
        return stats.enabled();
    }
    bool openDirectHost(const DirectTlsConfig &cfg, uint16_t *boundPort);
    bool openDirectViewer(const DirectTlsConfig &cfg);
    bool isDirectTls() const noexcept { return direct != nullptr; }
#endif
    bool alive() const { return state.alive(); }
    int status() const { return state.status(); }
    void ready() { state.ready(); }
    void stop(int reason=stopped);
    bool read(void *data,size_t length);
    bool header(Packet &packet);
    bool send(Packet packet,const uint8_t *bytes=nullptr);
#ifdef UR_DIRECT_TLS
    AudioSendResult sendAudio(const Packet &packet,const void *bytes);
#endif
};
using Link=std::shared_ptr<Channel>;
}
