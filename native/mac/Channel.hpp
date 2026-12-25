#pragma once
#import <Foundation/Foundation.h>
#include "Encoder.hpp"
#include "DirectTls.hpp"
#include "InputHistory.hpp"
#include "SourceSkip.hpp"
#include <array>
#include <deque>
#include <memory>
#include <mutex>
#include <optional>
#include <sys/socket.h>
#include <unistd.h>
#if !defined(UR_SYSTEM_LOGIN_ONLY) && !defined(UR_FIXTURE) && !defined(UR_WINDOW_FIXTURE) && \
    !defined(UR_COMPARE) && !defined(UR_RENDER_COMPARE)
#define UR_DESKTOP_LATEST_FRAME
#include "flash/Freshness.hpp"
#endif
#ifdef UR_FLASH_LAB
#include "flash/Trial.hpp"
#endif

namespace ur {
enum Result { waiting=0, running=1, stopped=2, ioError=-1, noCapture=-2, noEncoder=-3,
              noDecoder=-4, noRenderer=-5, badMessage=-6, stalled=-7, blankLogin=-9 };

// A pair of authenticated Apple Silicon peers negotiate version and format
// over the control session before either may create a video endpoint.
// All integers are little endian. No pointer values or variable-size structs.
enum Kind : uint32_t { video=1, ack=2, ping=3, pong=4
#ifdef UR_FLASH_LAB
    , patch=5, canvasReady=6
#endif
};
struct Packet {
    uint32_t magic = 0x31565255; // URV1
    Kind kind;
    uint64_t seq = 0, display = 0, capture = 0, submit = 0, encoded = 0;
    uint32_t sets[3] = {};
    uint32_t size = 0;
    uint64_t input = 0; // Session-local ordinal only. No input data or wall clock.
    bool validFrame(uint64_t expected, bool hevc) const;
};
static_assert(sizeof(Packet)==72 && __BYTE_ORDER__==__ORDER_LITTLE_ENDIAN__);

struct Timing {
    uint64_t capture=0, received=0, decoded=0, submitted=0, input=0;
    uint32_t drawableWidth=0, drawableHeight=0;
#ifdef UR_FLASH_LAB
    uint32_t marker=0;
    double sharpness=-1;
#endif
};

// A session's purpose is fixed before its worker queues start. Login has
// no diagnostic collection, even if a caller mistakenly asks for a report.
enum class Diagnostics { disabled, desktop };

class Metrics {
    const Diagnostics mode;
    using Samples = std::vector<double>;
    struct Counts {
        unsigned captured=0, encoded=0, sent=0, received=0, decoded=0, presented=0, coalesced=0;
        unsigned skipOther=0, skipCredit=0, skipLatest=0, skipEncoder=0, skipAdmission=0, skipCodec=0;
        void skip(SkipCause cause);
        unsigned skipped() const {
            return skipOther+skipCredit+skipLatest+skipEncoder+skipAdmission+skipCodec;
        }
        uint64_t bytes=0;
        bool newPresentation=false;
        uint64_t previousPresentation=0;
        std::optional<int64_t> maxRttUS;
        Samples delay, admission, encode, queue, mediaAck, ackWait, decode, processing, assembly, present, gpu, age, transit;
    } count;
    struct Clock { uint64_t time; int64_t offset, roundtrip; };
    std::deque<Clock> clocks;
    // A reporting desktop viewer opts into the shorter heartbeat interval.
    std::atomic<bool> viewerSampling{false};
    std::vector<std::pair<uint64_t,double>> roundtrips;
    void recordRoundtrip(uint64_t time,int64_t microseconds);
    std::deque<std::pair<uint64_t,double>> ages;
    InputHistory inputHistory;
    std::deque<uint64_t> presentationTimes;
    struct Mark { uint64_t id, time; };
    std::deque<Mark> marks;
    std::mutex mutex;
    const StreamFormat format;
    int targetKbps;
    uint32_t lastWidth=0, lastHeight=0;
    uint64_t lastReport, lastPresent=0, total=0;
    struct CpuBaseline { uint64_t wallUS, cpuUS; };
    std::optional<CpuBaseline> lastCpu;
    std::optional<int64_t> offset(uint64_t now);
public:
    explicit Metrics(StreamFormat format,Diagnostics diagnostics=Diagnostics::desktop)
        : mode(diagnostics),format(format),targetKbps(format.kbps),lastReport(enabled()?nowUS():0) {}
    bool enabled() const noexcept { return mode==Diagnostics::desktop; }
    void capture(uint64_t display,uint64_t arrival,bool skipped,bool coalesced=false,
                 SkipCause cause=SkipCause::other);
    void encode(const Frame& frame);
    void sent(const Packet& packet, uint64_t t);
    void acknowledged(uint64_t encodedUS,uint64_t ackUS);
    void targetRate(int kbps);
    void receive(const Packet& packet,uint64_t first,uint64_t last);
    void ackSent(uint64_t arrivalUS,uint64_t writtenUS);
    void decode(Timing t,uint64_t first);
    void present(Timing t,uint64_t when);
    void skip(SkipCause cause=SkipCause::other);
    uint32_t beginInput();
    void posted(uint32_t marker);
    uint64_t afterInput(uint64_t sourceTime);
    void sync(uint64_t a,uint64_t b,uint64_t c,uint64_t d);
    unsigned heartbeatMs() const {
        return enabled() && viewerSampling.load(std::memory_order_relaxed) ? 211 : 500;
    }
    NSDictionary *report(bool host);
};

class Channel final {
    int fd=-1;
#ifdef UR_DIRECT_TLS
    std::shared_ptr<DirectTls> direct;
#endif
    std::mutex writeLock;
    std::atomic<int> state{waiting};
public:
    const StreamFormat format;
    Metrics stats;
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
    bool openDirectHost(const DirectTlsConfig &cfg, uint16_t *boundPort);
    bool openDirectViewer(const DirectTlsConfig &cfg);
    bool isDirectTls() const noexcept { return direct != nullptr; }
#endif
    bool alive() const { int value=state.load(); return value==running || value==waiting; }
    int status() const { return state.load(); }
    void ready() { int old=waiting; state.compare_exchange_strong(old,running); }
    void stop(int reason=stopped);
    bool read(void *data,size_t length);
    bool header(Packet &packet);
    bool send(Packet packet,const uint8_t *bytes=nullptr);
};
using Link=std::shared_ptr<Channel>;
}
