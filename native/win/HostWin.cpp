#include "HostWin.hpp"
#include "TimeWin.hpp"

#include <mmsystem.h>
#include <objbase.h>
#include <algorithm>
#include <cmath>
#include <cstring>

namespace ur::win {

namespace {

#ifndef CREATE_WAITABLE_TIMER_HIGH_RESOLUTION
constexpr DWORD kCreateWaitableTimerHighResolution = 0x00000002u;
#else
constexpr DWORD kCreateWaitableTimerHighResolution = CREATE_WAITABLE_TIMER_HIGH_RESOLUTION;
#endif

// Local process-information definitions for seamless Win10 / Win11 SDK compatibility.
constexpr int kProcessInformationMemoryPriority = 0;
constexpr ULONG kMemoryPriorityNormal = 5u;
constexpr ULONG kPowerThrottlingCurrentVersion = 1u;
constexpr ULONG kPowerThrottlingExecutionSpeed = 0x1u;
constexpr ULONG kPowerThrottlingIgnoreTimerResolution = 0x4u;
constexpr int kProcessInformationPowerThrottling = 4;

struct MemoryPriorityInfoCompat {
    ULONG memoryPriority;
};

struct PowerThrottlingStateCompat {
    ULONG version;
    ULONG controlMask;
    ULONG stateMask;
};

using PFN_GetProcessInformation = BOOL(WINAPI *)(HANDLE, int, LPVOID, DWORD);
using PFN_SetProcessInformation = BOOL(WINAPI *)(HANDLE, int, LPVOID, DWORD);

using PFN_AvSetMmThreadCharacteristicsW = HANDLE(WINAPI *)(LPCWSTR, LPDWORD);
using PFN_AvSetMmThreadPriority = BOOL(WINAPI *)(HANDLE, int);
using PFN_AvRevertMmThreadCharacteristics = BOOL(WINAPI *)(HANDLE);
constexpr int kAvrtPriorityHigh = 1; // AVRT_PRIORITY_HIGH

template <typename FnPtr>
FnPtr loadProc(HMODULE mod, const char *name) noexcept {
    FnPtr fn = nullptr;
    if (!mod || !name) return fn;
    const FARPROC raw = GetProcAddress(mod, name);
    if (raw) {
        static_assert(sizeof(fn) == sizeof(raw));
        std::memcpy(&fn, &raw, sizeof(fn));
    }
    return fn;
}

class ScopedMmcssThread final {
public:
    ScopedMmcssThread(const wchar_t *taskName, int fallbackPriority) noexcept {
        avrtMod_ = LoadLibraryExW(L"avrt.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
        if (!avrtMod_) {
            avrtMod_ = LoadLibraryW(L"avrt.dll");
        }
        if (avrtMod_) {
            auto *setChar = loadProc<PFN_AvSetMmThreadCharacteristicsW>(
                avrtMod_, "AvSetMmThreadCharacteristicsW");
            auto *setPrio = loadProc<PFN_AvSetMmThreadPriority>(
                avrtMod_, "AvSetMmThreadPriority");
            revertFn_ = loadProc<PFN_AvRevertMmThreadCharacteristics>(
                avrtMod_, "AvRevertMmThreadCharacteristics");
            if (setChar && revertFn_) {
                DWORD taskIdx = 0;
                avrtHandle_ = setChar(taskName, &taskIdx);
                if (avrtHandle_) {
                    if (setPrio) {
                        (void)setPrio(avrtHandle_, kAvrtPriorityHigh);
                    }
                    return;
                }
            }
            FreeLibrary(avrtMod_);
            avrtMod_ = nullptr;
            revertFn_ = nullptr;
        }
        SetThreadPriority(GetCurrentThread(), fallbackPriority);
    }

    ~ScopedMmcssThread() {
        if (avrtHandle_ && revertFn_) {
            (void)revertFn_(avrtHandle_);
            avrtHandle_ = nullptr;
        }
        if (avrtMod_) {
            FreeLibrary(avrtMod_);
            avrtMod_ = nullptr;
        }
    }

    ScopedMmcssThread(const ScopedMmcssThread &) = delete;
    ScopedMmcssThread &operator=(const ScopedMmcssThread &) = delete;

private:
    HMODULE avrtMod_ = nullptr;
    HANDLE avrtHandle_ = nullptr;
    PFN_AvRevertMmThreadCharacteristics revertFn_ = nullptr;
};

class ScopedSrwLock final {
public:
    explicit ScopedSrwLock(SRWLOCK &lock) noexcept : lock_(lock) {
        AcquireSRWLockExclusive(&lock_);
    }
    ~ScopedSrwLock() {
        ReleaseSRWLockExclusive(&lock_);
    }

    ScopedSrwLock(const ScopedSrwLock &) = delete;
    ScopedSrwLock &operator=(const ScopedSrwLock &) = delete;

private:
    SRWLOCK &lock_;
};

class ScopedWinHandle final {
public:
    ScopedWinHandle() = default;
    explicit ScopedWinHandle(HANDLE h) noexcept : handle_(h) {}
    ~ScopedWinHandle() { reset(); }

    ScopedWinHandle(const ScopedWinHandle &) = delete;
    ScopedWinHandle &operator=(const ScopedWinHandle &) = delete;

    void reset(HANDLE h = nullptr) noexcept {
        if (handle_ && handle_ != INVALID_HANDLE_VALUE) {
            CloseHandle(handle_);
        }
        handle_ = h;
    }

    HANDLE get() const noexcept { return handle_; }

private:
    HANDLE handle_ = nullptr;
};

void waitForWakeOrTimer(HANDLE wakeEvent, HANDLE highResTimer, uint64_t waitUs) noexcept {
    if (waitUs == 0) return;
    const uint64_t clampedUs = std::clamp<uint64_t>(waitUs, 50ULL, 1000ULL);
    if (highResTimer && wakeEvent) {
        LARGE_INTEGER dueTime{};
        dueTime.QuadPart = -static_cast<LONGLONG>(clampedUs * 10ULL); // relative 100ns units
        if (SetWaitableTimer(highResTimer, &dueTime, 0, nullptr, nullptr, FALSE)) {
            HANDLE handles[2] = {wakeEvent, highResTimer};
            (void)WaitForMultipleObjects(2u, handles, FALSE, 2u);
            return;
        }
    }
    if (wakeEvent) {
        (void)WaitForSingleObject(wakeEvent, 1u);
    } else {
        Sleep(1u);
    }
}

} // namespace

HostWin::HostWin(LinkWin link)
    : link_(std::move(link)) {
    if (link_) {
        rate_.reset(link_->format.kbps, link_->format.fps);
    }
}

HostWin::~HostWin() {
    stop();
}

void HostWin::setSourceHz(double hz) noexcept {
    if (!started_.load(std::memory_order_acquire) && std::isfinite(hz) && hz > 0.0 && hz <= 500.0) {
        sourceHz_ = hz;
    }
}

bool HostWin::useLocalCursor() noexcept {
    if (started_.load(std::memory_order_acquire) || !link_ || !link_->alive()) return false;
    localCursor_ = true;
    return true;
}

bool HostWin::useSingleSlotEncoder() noexcept {
    if (started_.load(std::memory_order_acquire) || singleSlot_ || !link_ ||
        !link_->stats.enabled() || link_->status() != waiting) {
        return false;
    }
    const auto &f = link_->format;
    if (!f.hevc || (f.fps != 60 && f.fps != 120)) return false;
    singleSlot_ = true;
    return true;
}

bool HostWin::enableAudio() noexcept {
    if (started_.load(std::memory_order_acquire) || audioEnabled_ || !link_ ||
        !link_->stats.enabled() || link_->status() != waiting) {
        return false;
    }
    audioEnabled_ = true;
    link_->stats.enableAudio();
    return true;
}

bool HostWin::enableHdr() noexcept {
    if (started_.load(std::memory_order_acquire) || !link_ ||
        !link_->stats.enabled() || link_->status() != waiting ||
        !link_->format.hevc || link_->format.hdr) {
        return false;
    }
    link_->format.hdr = true;
    return true;
}

int32_t HostWin::desktopState() const noexcept {
    return desktopState_.load(std::memory_order_acquire);
}

void HostWin::applyPowerThrottling(bool enable) noexcept {
    static SRWLOCK sessionBoostLock = SRWLOCK_INIT;
    static int sessionBoostRefs = 0;
    static bool powerThrottlingApplied = false;
    static bool priorityClassApplied = false;
    static DWORD savedPriorityClass = 0;
    static bool memoryPriorityApplied = false;
    static ULONG savedMemoryPriority = kMemoryPriorityNormal;

    ScopedSrwLock guard(sessionBoostLock);
    if (enable) {
        if (powerThrottlingActive_) return;
        if (sessionBoostRefs == 0) {
            const HANDLE proc = GetCurrentProcess();
            HMODULE kernel32 = GetModuleHandleW(L"kernel32.dll");
            auto *getProcInfo = kernel32
                ? loadProc<PFN_GetProcessInformation>(kernel32, "GetProcessInformation")
                : nullptr;
            auto *setProcInfo = kernel32
                ? loadProc<PFN_SetProcessInformation>(kernel32, "SetProcessInformation")
                : nullptr;

            // 1. Opt out of Win11 EcoQoS and background 15.6 ms timer degradation.
            if (setProcInfo) {
                PowerThrottlingStateCompat state{};
                state.version = kPowerThrottlingCurrentVersion;
                state.controlMask = kPowerThrottlingIgnoreTimerResolution | kPowerThrottlingExecutionSpeed;
                state.stateMask = 0;
                bool ok = setProcInfo(proc, kProcessInformationPowerThrottling,
                                      &state, static_cast<DWORD>(sizeof(state))) != FALSE;
                if (!ok) {
                    // Windows 10 (<22000) does not recognize IGNORE_TIMER_RESOLUTION; opt out of ExecutionSpeed.
                    state.controlMask = kPowerThrottlingExecutionSpeed;
                    state.stateMask = 0;
                    ok = setProcInfo(proc, kProcessInformationPowerThrottling,
                                     &state, static_cast<DWORD>(sizeof(state))) != FALSE;
                }
                powerThrottlingApplied = ok;
            }

            // 2. Elevate process priority class to ABOVE_NORMAL_PRIORITY_CLASS (Base=10),
            //    staying safely below dwm.exe (HIGH_PRIORITY_CLASS, Base=13). Only elevate
            //    from IDLE / BELOW_NORMAL / NORMAL so an already-elevated class is preserved.
            const DWORD prevClass = GetPriorityClass(proc);
            if (prevClass == IDLE_PRIORITY_CLASS ||
                prevClass == BELOW_NORMAL_PRIORITY_CLASS ||
                prevClass == NORMAL_PRIORITY_CLASS) {
                if (SetPriorityClass(proc, ABOVE_NORMAL_PRIORITY_CLASS) != FALSE) {
                    savedPriorityClass = prevClass;
                    priorityClassApplied = true;
                }
            }

            // 3. Ensure ProcessMemoryPriority is at least MEMORY_PRIORITY_NORMAL (5),
            //    countering Task Scheduler default low page priority if inherited.
            if (setProcInfo && getProcInfo) {
                MemoryPriorityInfoCompat prevMem{};
                if (getProcInfo(proc, kProcessInformationMemoryPriority,
                                &prevMem, static_cast<DWORD>(sizeof(prevMem))) != FALSE &&
                    prevMem.memoryPriority > 0u &&
                    prevMem.memoryPriority < kMemoryPriorityNormal) {
                    MemoryPriorityInfoCompat targetMem{};
                    targetMem.memoryPriority = kMemoryPriorityNormal;
                    if (setProcInfo(proc, kProcessInformationMemoryPriority,
                                    &targetMem, static_cast<DWORD>(sizeof(targetMem))) != FALSE) {
                        savedMemoryPriority = prevMem.memoryPriority;
                        memoryPriorityApplied = true;
                    }
                }
            }
        }
        ++sessionBoostRefs;
        powerThrottlingActive_ = true;
    } else if (powerThrottlingActive_) {
        powerThrottlingActive_ = false;
        if (sessionBoostRefs > 0 && --sessionBoostRefs == 0) {
            const HANDLE proc = GetCurrentProcess();
            HMODULE kernel32 = GetModuleHandleW(L"kernel32.dll");
            auto *setProcInfo = kernel32
                ? loadProc<PFN_SetProcessInformation>(kernel32, "SetProcessInformation")
                : nullptr;

            if (memoryPriorityApplied) {
                if (setProcInfo) {
                    MemoryPriorityInfoCompat restoreMem{};
                    restoreMem.memoryPriority = savedMemoryPriority;
                    (void)setProcInfo(proc, kProcessInformationMemoryPriority,
                                      &restoreMem, static_cast<DWORD>(sizeof(restoreMem)));
                }
                savedMemoryPriority = kMemoryPriorityNormal;
                memoryPriorityApplied = false;
            }

            if (priorityClassApplied) {
                if (savedPriorityClass != 0) {
                    (void)SetPriorityClass(proc, savedPriorityClass);
                }
                savedPriorityClass = 0;
                priorityClassApplied = false;
            }

            if (powerThrottlingApplied) {
                if (setProcInfo) {
                    PowerThrottlingStateCompat state{};
                    state.version = kPowerThrottlingCurrentVersion;
                    state.controlMask = 0; // Return control of all power-throttling mechanisms to OS default.
                    state.stateMask = 0;
                    (void)setProcInfo(proc, kProcessInformationPowerThrottling,
                                      &state, static_cast<DWORD>(sizeof(state)));
                }
                powerThrottlingApplied = false;
            }
        }
    }
}

void HostWin::signalWake() noexcept {
    if (wakeEvent_) {
        SetEvent(wakeEvent_);
    }
}

void HostWin::start() {
    if (!link_ || started_.exchange(true, std::memory_order_acq_rel)) return;

    const auto &f = link_->format;
    if (f.hevc && (f.fps == 60 || f.fps == 120)) {
        byteCredit_ = std::make_unique<ByteCredit>(
            static_cast<unsigned>(f.fps), static_cast<unsigned>(f.kbps));
    }

    if (timeBeginPeriod(1) == TIMERR_NOERROR) {
        timerPeriodActive_ = true;
    }
    applyPowerThrottling(true);

    wakeEvent_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);

    writerThread_ = std::thread([this]() { runWriterLoop(); });
    feedbackThread_ = std::thread([this]() { runFeedbackLoop(); });
    captureThread_ = std::thread([this]() { runCaptureLoop(); });
    if (audioEnabled_) {
        audio_ = std::make_unique<AudioWin>(link_);
        audio_->start();
    }
}

void HostWin::teardownPipeline() {
    {
        std::lock_guard<std::mutex> lock(activeEncMu_);
        activeEncoder_ = nullptr;
    }
    if (encoder_) {
        encoder_->close();
        encoder_.reset();
    }
    if (converter_) {
        converter_->shutdown();
        converter_.reset();
    }
    if (capture_) {
        capture_->setDesktopStateSink(nullptr);
        capture_->shutdown();
        capture_.reset();
    }
    desktopState_.store(0, std::memory_order_release);
}

void HostWin::stop() {
    stopRequested_.store(true, std::memory_order_release);
    if (audio_) {
        audio_->requestStop();
    }
    if (link_) link_->stop(stopped);

    signalWake();
    {
        std::lock_guard<std::mutex> lock(activeEncMu_);
        if (activeEncoder_) {
            activeEncoder_->abortAsync();
        }
    }

    {
        std::lock_guard<std::mutex> lock(writeMu_);
        writeQueue_.clear();
    }
    writeCv_.notify_all();

    // captureThread_ joins encodeOutThread_ and calls teardownPipeline() while
    // MTA COM is still active; joining captureThread_ first guarantees all COM
    // / Media Foundation / AMF objects shut down cleanly in MTA.
    if (captureThread_.joinable()) captureThread_.join();
    if (encodeOutThread_.joinable()) encodeOutThread_.join();
    if (feedbackThread_.joinable()) feedbackThread_.join();
    if (writerThread_.joinable()) writerThread_.join();
    if (audio_) {
        audio_->stop();
        audio_.reset();
    }

    teardownPipeline();
    if (wakeEvent_) {
        CloseHandle(wakeEvent_);
        wakeEvent_ = nullptr;
    }

    applyPowerThrottling(false);
    if (timerPeriodActive_) {
        timeEndPeriod(1);
        timerPeriodActive_ = false;
    }
}

void HostWin::enqueueWrite(QueuedWrite &&item) {
    {
        std::lock_guard<std::mutex> lock(writeMu_);
        if (stopRequested_.load(std::memory_order_acquire)) return;
        // Coalesce queued pong replies so control traffic never bloats writeQueue_.
        if (item.packet.kind == pong) {
            for (auto &queued : writeQueue_) {
                if (queued.packet.kind == pong) {
                    queued = std::move(item);
                    writeCv_.notify_one();
                    return;
                }
            }
        }
        writeQueue_.push_back(std::move(item));
    }
    writeCv_.notify_one();
}

void HostWin::pushFeedbackEvent(FeedbackEvent &&ev) {
    std::lock_guard<std::mutex> lock(fbMu_);
    if (fbEvents_.size() < 128) {
        fbEvents_.push_back(std::move(ev));
    }
}

void HostWin::runWriterLoop() {
    ScopedMmcssThread mmcss(L"Pro Audio", THREAD_PRIORITY_HIGHEST);
    while (!stopRequested_.load(std::memory_order_acquire) && link_->alive()) {
        QueuedWrite item;
        {
            std::unique_lock<std::mutex> lock(writeMu_);
            writeCv_.wait(lock, [&]() {
                return stopRequested_.load(std::memory_order_acquire) ||
                       !link_->alive() || !writeQueue_.empty();
            });
            if (stopRequested_.load(std::memory_order_acquire) || !link_->alive()) break;
            item = std::move(writeQueue_.front());
            writeQueue_.pop_front();
        }

        const uint8_t *bytes = item.payload.empty() ? nullptr : item.payload.data();
        if (!link_->send(item.packet, bytes)) {
            break;
        }
    }
}

void HostWin::runFeedbackLoop() {
    ScopedMmcssThread mmcss(L"Pro Audio", THREAD_PRIORITY_HIGHEST);
    Packet p{};
    uint64_t epoch = 0;
    uint64_t blocked = 0;
    unsigned count = 0;

    while (!stopRequested_.load(std::memory_order_acquire) && link_->header(p)) {
        const uint64_t now = nowUS();
        const uint64_t curAcked = acked_.load(std::memory_order_acquire);
        const uint64_t curEncoded = encoded_.load(std::memory_order_acquire);

        if (curAcked == curEncoded) {
            blocked = 0;
        } else if (!blocked) {
            blocked = now;
        } else if (now > blocked && now - blocked > 8000000ULL) {
            link_->stop(stalled);
            signalWake();
            return;
        }

        if (now > epoch + 1000000ULL) {
            epoch = now;
            count = 0;
        }
        if (++count > 512) {
            link_->stop(badMessage);
            signalWake();
            return;
        }

        if (p.kind == ack && p.seq > curAcked && p.seq <= curEncoded) {
            blocked = 0;
            if (byteCredit_) byteCredit_->acknowledged(p.seq, now);
            const auto stamp = confirm_.take(p.seq, now);
            acked_.store(p.seq, std::memory_order_release);
            if (stamp) link_->stats.acknowledged(stamp->encoded, now);

            FeedbackEvent ev{};
            ev.type = FeedbackEvent::Type::Ack;
            ev.nowUs = now;
            ev.ackEntry = stamp;
            pushFeedbackEvent(std::move(ev));
            signalWake();
        } else if (p.kind == ping) {
            // Reply immediately via priority control path for accurate RTT and clock calibration.
            QueuedWrite reply{};
            reply.packet.kind = pong;
            reply.packet.seq = p.seq;
            reply.packet.display = now;
            enqueueWrite(std::move(reply));

            FeedbackEvent ev{};
            ev.type = FeedbackEvent::Type::Ping;
            ev.nowUs = now;
            ev.pingPacket = p;
            pushFeedbackEvent(std::move(ev));
            signalWake();
        } else {
            link_->stop(badMessage);
            signalWake();
            return;
        }
    }
    signalWake();
}

void HostWin::runEncodeOutLoop() {
    ScopedMmcssThread mmcss(L"Pro Audio", THREAD_PRIORITY_HIGHEST);
    const HRESULT comHr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    const bool comInit = SUCCEEDED(comHr);
    struct ScopedComUninit {
        bool active = false;
        ~ScopedComUninit() {
            if (active) CoUninitialize();
        }
    } comGuard{comInit};

    HevcParamSetCache psCache;
    if (encoder_) {
        if (const auto &seqHdr = encoder_->sequenceHeaderAnnexB(); !seqHdr.empty()) {
            (void)psCache.updateFromAnnexB(seqHdr.data(), seqHdr.size());
        }
    }

    EncodedFrame encoded{};
    encoded.annexB.reserve(512 * 1024);
    std::vector<uint8_t> framedBuf;
    framedBuf.reserve(512 * 1024);

    auto recordAsyncDrop = [&](const FrameMeta &meta, uint64_t whenUs) {
        if (meta.timedAdmission) {
            (void)admissionTiming_.complete(meta.sourceIndex, whenUs);
        }
        codecDrops_.fetch_add(1u, std::memory_order_release);
        forceNextIdr_.store(true, std::memory_order_release);
        link_->stats.skip(SkipCause::codec);
        if (!recovery_.dropped(meta.sourceIndex)) {
            link_->stop(noEncoder);
        }
        signalWake();
    };

    while (!stopRequested_.load(std::memory_order_acquire) && link_->alive()) {
        int releasedSlot = -1;
        FrameMeta meta{};
        const auto result = encoder_->popEncoded(encoded, releasedSlot, meta, 50u);
        if (releasedSlot >= 0) {
            converter_->releaseSlot(releasedSlot);
        }

        if (result == EncodeOutput::Stopped) break;
        if (result == EncodeOutput::Fatal) {
            if (!stopRequested_.load(std::memory_order_acquire)) link_->stop(noEncoder);
            break;
        }
        if (result == EncodeOutput::Timeout) continue;
        if (result == EncodeOutput::Dropped) {
            recordAsyncDrop(meta, nowUS());
            continue;
        }

        if (stopRequested_.load(std::memory_order_acquire) || !link_->alive()) {
            if (meta.timedAdmission) {
                (void)admissionTiming_.complete(meta.sourceIndex, nowUS());
            }
            break;
        }

        if (!psCache.complete()) {
            const auto &seqHdr = encoder_->sequenceHeaderAnnexB();
            if (!seqHdr.empty()) {
                (void)psCache.updateFromAnnexB(seqHdr.data(), seqHdr.size());
            }
        }

        uint32_t sets[3]{0, 0, 0};
        bool isSync = false;
        if (!annexBToHvccInto(encoded.annexB.data(), encoded.annexB.size(), psCache,
                              sizeof(Packet), framedBuf, sets, isSync) ||
            framedBuf.size() < sizeof(Packet)) {
            recordAsyncDrop(meta, encoded.encodedUs ? encoded.encodedUs : nowUS());
            continue;
        }

        const size_t hvccSize = framedBuf.size() - sizeof(Packet);
        const uint64_t nextSeq = encoded_.load(std::memory_order_acquire) + 1ULL;
        if (!recovery_.canDeliver(isSync && sets[0] && sets[1] && sets[2])) {
            // Require a valid sync frame at startup and after a lost reference.
            recordAsyncDrop(meta, encoded.encodedUs ? encoded.encodedUs : nowUS());
            continue;
        }
        if (hvccSize > static_cast<size_t>(sets[0]) + sets[1] + sets[2] + maxPayload) {
            recordAsyncDrop(meta, encoded.encodedUs ? encoded.encodedUs : nowUS());
            continue;
        }

        const uint64_t encodedUs = std::max(encoded.encodedUs ? encoded.encodedUs : nowUS(), meta.submitUs);
        Packet p{};
        p.magic = packetMagic;
        p.kind = video;
        p.seq = nextSeq;
        p.display = meta.displayUs;
        p.capture = meta.captureUs;
        p.submit = meta.submitUs;
        p.encoded = encodedUs;
        std::memcpy(p.sets, sets, sizeof(p.sets));
        p.size = static_cast<uint32_t>(hvccSize);
        p.input = link_->stats.afterInput(meta.captureUs);

        if (!p.validFrame(nextSeq, true)) {
            recordAsyncDrop(meta, encodedUs);
            continue;
        }

        std::memcpy(framedBuf.data(), &p, sizeof(p));

        recovery_.delivered();

        Frame statsFrame{};
        statsFrame.index = meta.sourceIndex;
        statsFrame.display = meta.displayUs;
        statsFrame.capture = meta.captureUs;
        statsFrame.submit = meta.submitUs;
        statsFrame.encoded = encodedUs;
        std::memcpy(statsFrame.sets, sets, sizeof(statsFrame.sets));
        link_->stats.encode(statsFrame);

        confirm_.remember(p.seq, p.encoded, p.size, meta.sourceIndex);
        if (byteCredit_) {
            byteCredit_->record(p.seq, nowUS(), static_cast<uint64_t>(framedBuf.size()));
        }
        if (meta.timedAdmission) {
            (void)admissionTiming_.complete(meta.sourceIndex, encodedUs);
        }

        encoded_.store(nextSeq, std::memory_order_release);

        // Wake captureThread_ immediately now that slot, encoded_, byteCredit_, and
        // admissionTiming_ are all updated.
        signalWake();

        if (!link_->sendOwned(std::move(framedBuf), false)) {
            signalWake();
            break;
        }
        link_->stats.sent(p, nowUS());
        link_->ready();
    }
    signalWake();
}

void HostWin::runCaptureLoop() {
    ScopedMmcssThread mmcss(L"Pro Audio", THREAD_PRIORITY_HIGHEST);
    const HRESULT comHr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    const bool comInit = SUCCEEDED(comHr);

    auto uninitCom = [&]() {
        if (comInit) CoUninitialize();
    };

    const auto &fmt = link_->format;
    if (!fmt.hevc) {
        link_->stop(noEncoder);
        uninitCom();
        return;
    }

    auto capture = std::make_unique<CaptureWin>();
    capture->setDesktopStateSink(&desktopState_);
    if (localCursor_) capture->setCursorSink(&cursorSlot_);
    if (!capture->init(localCursor_)) {
        capture->setDesktopStateSink(nullptr);
        capture->shutdown();
        desktopState_.store(0, std::memory_order_release);
        link_->stop(noCapture);
        uninitCom();
        return;
    }

    auto configurePacer = [&](double captureHz) {
        configureHostCapturePacer(pacer_, fmt.fps, captureHz, sourceHz_);
    };
    configurePacer(capture->info().refreshHz);

    EncoderConfig encCfg{};
    encCfg.width = static_cast<uint32_t>(fmt.width);
    encCfg.height = static_cast<uint32_t>(fmt.height);
    encCfg.fps = static_cast<uint32_t>(fmt.fps);
    encCfg.bitrateKbps = static_cast<uint32_t>(fmt.kbps);
    encCfg.hevc = true;
    encCfg.hdr10 = fmt.hdr;
    encCfg.vendorId = capture->encodeAdapterVendorId();
    encCfg.asyncSlots = singleSlot_ ? 1 : 2;

    auto encoder = createEncoderWin(capture->encodeDevice(), encCfg);
    if (!encoder) {
        capture->setDesktopStateSink(nullptr);
        capture->shutdown();
        desktopState_.store(0, std::memory_order_release);
        link_->stop(noEncoder);
        uninitCom();
        return;
    }

    const bool isAsync = encoder->isAsync();
    const uint32_t poolSize = isAsync
        ? static_cast<uint32_t>(encoder->maxInflight() + 2)
        : (singleSlot_ ? 2u : 3u);

    auto converter = std::make_unique<ColorConvertWin>();
    if (!converter->init(capture->encodeDevice(), capture->encodeContext(),
                         static_cast<uint32_t>(fmt.width),
                         static_cast<uint32_t>(fmt.height),
                         poolSize,
                         fmt.hdr)) {
        encoder->close();
        capture->setDesktopStateSink(nullptr);
        capture->shutdown();
        desktopState_.store(0, std::memory_order_release);
        link_->stop(noCapture);
        uninitCom();
        return;
    }

    capture_ = std::move(capture);
    converter_ = std::move(converter);
    encoder_ = std::move(encoder);
    {
        std::lock_guard<std::mutex> lock(activeEncMu_);
        activeEncoder_ = encoder_.get();
    }

    codecDrops_.store(0u, std::memory_order_release);
    forceNextIdr_.store(true, std::memory_order_release);
    admissionPressure_.reset();

    const bool useAdmission = isAsync && !singleSlot_ && encoder_->maxInflight() >= 2;

    // Gate first capture & encode on DirectTls handshake completion so we never
    // buffer pre-connect stale frames or inflate initial mediaAckMs / packetQueueMs.
    while (!stopRequested_.load(std::memory_order_acquire) && link_->alive()) {
        const uint64_t waitStart = nowUS();
        if (link_->waitHandshake(50)) break;
        if (!stopRequested_.load(std::memory_order_acquire) && link_->alive() &&
            nowUS() - waitStart < 5000ULL) {
            Sleep(1);
        }
    }

    if (stopRequested_.load(std::memory_order_acquire) || !link_->alive()) {
        teardownPipeline();
        uninitCom();
        return;
    }

    bool encodeOutLaunched = false;
    if (isAsync) {
        std::lock_guard<std::mutex> lock(threadLifecycleMu_);
        if (!stopRequested_.load(std::memory_order_acquire) && link_->alive()) {
            encodeOutThread_ = std::thread([this]() { runEncodeOutLoop(); });
            encodeOutLaunched = true;
        } else {
            teardownPipeline();
            uninitCom();
            return;
        }
    }

    // High-resolution waitable timer for sub-millisecond pacer/credit/slot/admission wakeups.
    ScopedWinHandle highResTimer(CreateWaitableTimerExW(
        nullptr, nullptr, kCreateWaitableTimerHighResolution, TIMER_ALL_ACCESS));
    if (!highResTimer.get()) {
        highResTimer.reset(CreateWaitableTimerExW(nullptr, nullptr, 0u, TIMER_ALL_ACCESS));
    }

    // Sync-fallback scratch buffers (unused in async NVENC mode).
    HevcParamSetCache syncPsCache;
    std::vector<uint8_t> syncAnnexB;
    std::vector<uint8_t> syncFramedBuf;
    if (!isAsync) {
        if (const auto &seqHdr = encoder_->sequenceHeaderAnnexB(); !seqHdr.empty()) {
            (void)syncPsCache.updateFromAnnexB(seqHdr.data(), seqHdr.size());
        }
        syncAnnexB.reserve(512 * 1024);
        syncFramedBuf.reserve(512 * 1024);
    }

    uint32_t currentKbps = static_cast<uint32_t>(fmt.kbps);
    uint64_t sourceId = 0;
    uint64_t submittedFrames = 0;
    uint64_t lastSubmittedSource = 0;
    uint64_t lastArrivalUs = 0;
    int32_t lastCaptureDesktop = 0;
    bool hasPending = false;
    bool pendingStillRefresh = false;
    Packet deferredStillPulse{};
    uint64_t deferredStillAt = 0;

    CapturedFrame pendingFrame{};
    uint64_t pendingSourceId = 0;

    auto processFeedback = [&]() {
        std::deque<FeedbackEvent> batch;
        {
            std::lock_guard<std::mutex> lock(fbMu_);
            batch.swap(fbEvents_);
        }
        for (const auto &ev : batch) {
            if (ev.type == FeedbackEvent::Type::Ack) {
                if (ev.ackEntry) {
                    const auto &s = *ev.ackEntry;
                    if (link_->freshness && ev.nowUs > s.encoded) {
                        link_->freshness->ack(ev.nowUs, ev.nowUs - s.encoded);
                    }
                    still_.ack(s.seq, s.source);
                    if (adaptive_ && ev.nowUs > s.encoded) {
                        const int next = rate_.ack(ev.nowUs, ev.nowUs - s.encoded, s.bytes);
                        if (next > 0) {
                            if (encoder_->setBitrate(static_cast<uint32_t>(next))) {
                                currentKbps = static_cast<uint32_t>(next);
                                link_->stats.targetRate(next);
                            } else {
                                adaptive_ = false;
                            }
                        }
                    }
                }
            } else if (ev.type == FeedbackEvent::Type::Ping) {
                const uint64_t now = nowUS();
                const uint64_t curSource = (!hasPending && lastSubmittedSource) ? lastSubmittedSource : 0;
                const auto action = still_.heartbeat(
                    ev.pingPacket,
                    encoded_.load(std::memory_order_acquire),
                    acked_.load(std::memory_order_acquire),
                    curSource,
                    lastArrivalUs,
                    now);
                if (action == StillSource::Action::retry) {
                    pendingStillRefresh = true;
                    deferredStillPulse = {};
                    deferredStillAt = 0;
                } else if (action == StillSource::Action::defer) {
                    deferredStillPulse = ev.pingPacket;
                    deferredStillAt = now + still_.cooldown(now) + 1000ULL;
                } else if (action == StillSource::Action::release) {
                    deferredStillPulse = {};
                    deferredStillAt = 0;
                }
            }
        }
        if (deferredStillAt && nowUS() >= deferredStillAt) {
            const Packet pulse = deferredStillPulse;
            deferredStillPulse = {};
            deferredStillAt = 0;
            const uint64_t now = nowUS();
            const uint64_t curSource = (!hasPending && lastSubmittedSource) ? lastSubmittedSource : 0;
            const auto action = still_.heartbeat(
                pulse,
                encoded_.load(std::memory_order_acquire),
                acked_.load(std::memory_order_acquire),
                curSource,
                lastArrivalUs,
                now);
            if (action == StillSource::Action::retry) {
                pendingStillRefresh = true;
            }
        }
    };

    auto submitFrameAsync = [&](const CapturedFrame &srcFrame,
                                uint64_t srcIdx,
                                bool forceIdr,
                                bool timedAdmission) -> bool {
        const uint64_t captureUs = srcFrame.captureUs ? srcFrame.captureUs : nowUS();
        const uint64_t displayUs = (srcFrame.displayUs && srcFrame.displayUs <= captureUs) ? srcFrame.displayUs : 0;
        const uint64_t submitUs = std::max(nowUS(), captureUs);

        const ColorConvertWin::AcquiredSurface surf = converter_->convertAcquire(srcFrame);
        if (!surf.texture || surf.slot < 0) {
            return false;
        }

        FrameMeta meta{};
        meta.sourceIndex = srcIdx;
        meta.displayUs = displayUs;
        meta.captureUs = captureUs;
        meta.submitUs = submitUs;
        meta.forceIdr = forceIdr;
        meta.timedAdmission = timedAdmission;

        if (!encoder_->submitAsync(surf.texture, surf.slot, submitUs, forceIdr, meta)) {
            converter_->releaseSlot(surf.slot);
            return false;
        }
        return true;
    };

    enum class SyncEncodeResult : uint8_t {
        Ok = 0,
        CodecFailed = 1,
        SendFailed = 2,
    };

    auto encodeAndSendSync = [&](const CapturedFrame &srcFrame, uint64_t srcIdx, bool forceIdr) -> SyncEncodeResult {
        const uint64_t captureUs = srcFrame.captureUs ? srcFrame.captureUs : nowUS();
        const uint64_t displayUs = (srcFrame.displayUs && srcFrame.displayUs <= captureUs) ? srcFrame.displayUs : 0;
        const uint64_t submitUs = std::max(nowUS(), captureUs);

        ID3D11Texture2D *nv12 = converter_->convert(srcFrame);
        if (!nv12) return SyncEncodeResult::CodecFailed;

        bool isKey = false;
        if (!encoder_->encode(nv12, submitUs, forceIdr, currentKbps, syncAnnexB, isKey)) {
            return SyncEncodeResult::CodecFailed;
        }
        const uint64_t encodedUs = std::max(nowUS(), submitUs);

        if (!syncPsCache.complete()) {
            const auto &seqHdr = encoder_->sequenceHeaderAnnexB();
            if (!seqHdr.empty()) {
                (void)syncPsCache.updateFromAnnexB(seqHdr.data(), seqHdr.size());
            }
        }

        uint32_t sets[3]{0, 0, 0};
        bool isSync = false;
        if (!annexBToHvccInto(syncAnnexB.data(), syncAnnexB.size(), syncPsCache,
                              sizeof(Packet), syncFramedBuf, sets, isSync) ||
            syncFramedBuf.size() < sizeof(Packet)) {
            return SyncEncodeResult::CodecFailed;
        }

        const size_t hvccSize = syncFramedBuf.size() - sizeof(Packet);
        const uint64_t nextSeq = encoded_.load(std::memory_order_acquire) + 1ULL;
        if (nextSeq == 1ULL && (!isSync || !sets[0] || !sets[1] || !sets[2])) {
            return SyncEncodeResult::CodecFailed;
        }
        if (hvccSize > static_cast<size_t>(sets[0]) + sets[1] + sets[2] + maxPayload) {
            return SyncEncodeResult::CodecFailed;
        }

        Packet p{};
        p.magic = packetMagic;
        p.kind = video;
        p.seq = nextSeq;
        p.display = displayUs;
        p.capture = captureUs;
        p.submit = submitUs;
        p.encoded = encodedUs;
        std::memcpy(p.sets, sets, sizeof(p.sets));
        p.size = static_cast<uint32_t>(hvccSize);
        p.input = link_->stats.afterInput(captureUs);

        if (!p.validFrame(nextSeq, true)) {
            return SyncEncodeResult::CodecFailed;
        }

        std::memcpy(syncFramedBuf.data(), &p, sizeof(p));

        Frame statsFrame{};
        statsFrame.index = srcIdx;
        statsFrame.display = displayUs;
        statsFrame.capture = captureUs;
        statsFrame.submit = submitUs;
        statsFrame.encoded = encodedUs;
        std::memcpy(statsFrame.sets, sets, sizeof(statsFrame.sets));
        link_->stats.encode(statsFrame);

        confirm_.remember(p.seq, p.encoded, p.size, srcIdx);
        if (byteCredit_) {
            byteCredit_->record(p.seq, nowUS(), static_cast<uint64_t>(syncFramedBuf.size()));
        }

        encoded_.store(nextSeq, std::memory_order_release);

        if (!link_->sendOwned(std::move(syncFramedBuf), false)) {
            return SyncEncodeResult::SendFailed;
        }
        link_->stats.sent(p, nowUS());
        link_->ready();
        return SyncEncodeResult::Ok;
    };

    const uint32_t idleTimeoutMs = fmt.fps >= 120 ? 4u : (fmt.fps >= 60 ? 8u : 12u);

    while (!stopRequested_.load(std::memory_order_acquire) && link_->alive()) {
        // When a frame is already pending (ready now OR blocked on pacer/credit/slot/admission),
        // use acquireTimeout = 0 (non-blocking ~10 us peek to coalesce newer frames) and
        // handle any sub-millisecond wait via {wakeEvent_, highResTimer} below.
        uint32_t acquireTimeout = idleTimeoutMs;
        if (hasPending || pendingStillRefresh) {
            acquireTimeout = 0u;
        } else if (deferredStillAt) {
            const uint64_t now = nowUS();
            if (now >= deferredStillAt) {
                acquireTimeout = 0u;
            } else {
                const uint64_t remMs = (deferredStillAt - now) / 1000ULL;
                acquireTimeout = static_cast<uint32_t>(std::min<uint64_t>(idleTimeoutMs, std::max<uint64_t>(1ULL, remMs)));
            }
        }

        CapturedFrame acquired{};
        const AcquireResult res = capture_->acquire(acquireTimeout, acquired);
        if (res == AcquireResult::Error) {
            link_->stop(noCapture);
            break;
        }
        if (res == AcquireResult::Reinitialized) {
            converter_->resetSourceCache();
            configurePacer(capture_ ? capture_->info().refreshHz : 0.0);
            forceNextIdr_.store(true, std::memory_order_release);
            hasPending = false;
            pendingFrame = {};
            pendingStillRefresh = false;
            lastSubmittedSource = lastArrivalUs = 0;
            deferredStillPulse = {};
            deferredStillAt = 0;
            continue;
        }
        if (res == AcquireResult::Frame) {
            ++sourceId;
            pacer_.observed(acquired.captureUs);
            const auto prev = sourceWait_.replace(hasPending);
            link_->stats.capture(acquired.displayUs, acquired.captureUs,
                                 prev.skipped, prev.coalesced, prev.cause);
            pendingFrame = std::move(acquired);
            pendingSourceId = sourceId;
            lastArrivalUs = pendingFrame.captureUs;
            lastCaptureDesktop = capture_->desktopState();
            hasPending = true;
            pendingStillRefresh = false;
        }

        // Reset manual-reset wakeEvent_ BEFORE draining feedback and checking
        // admission/credit/slot state so no ACK, slot-free, or stop wakeup can be lost.
        if (wakeEvent_) ResetEvent(wakeEvent_);
        processFeedback();

        if (!link_->alive() || stopRequested_.load(std::memory_order_acquire)) break;

        uint64_t blockedWaitUs = 0;
        const uint64_t tick = nowUS();

        // A failed encode has no wire sequence, so the viewer cannot request
        // its repair. Only retry the last image if DXGI has no newer capture.
        if (isAsync && recovery_.takeRetry(lastSubmittedSource, hasPending)) {
            pendingStillRefresh = true;
        }

        if (hasPending) {
            const uint64_t delay = pacer_.delayUS(tick);
            sourceWait_.beginAttempt(delay != 0);
            if (delay != 0) {
                blockedWaitUs = std::min<uint64_t>(delay, 1000ULL);
            } else {
                // Snapshot acked_ BEFORE encoded_ as required by Freshness::allow.
                const uint64_t curAcked = acked_.load(std::memory_order_acquire);
                const uint64_t curEncoded = encoded_.load(std::memory_order_acquire);
                const uint64_t bound = fmt.fps > 60 ? 5ULL : 3ULL;

                bool baseAllowed = (curEncoded > curAcked ? (curEncoded - curAcked) : 0ULL) < bound;
                if (byteCredit_) baseAllowed = byteCredit_->admit(tick);

                bool allowed = baseAllowed;
                if (link_->freshness && (!byteCredit_ || baseAllowed)) {
                    allowed = link_->freshness->allow(
                        static_cast<unsigned>(fmt.fps), tick, pendingSourceId,
                        pendingFrame.captureUs, curEncoded, curAcked,
                        codecDrops_.load(std::memory_order_acquire));
                }

                if (!allowed) {
                    sourceWait_.blocked(!baseAllowed ? SkipCause::credit : SkipCause::latest);
                    if (useAdmission) {
                        admissionPressure_.reset();
                    }
                    if (baseAllowed && link_->freshness) {
                        const uint64_t tailWait = ur::flash::Freshness::tailDelayUS(
                            static_cast<unsigned>(fmt.fps), tick, pendingFrame.captureUs);
                        blockedWaitUs = tailWait > 0 ? std::min<uint64_t>(tailWait, 1000ULL) : 1000ULL;
                    } else {
                        blockedWaitUs = 1000ULL;
                    }
                } else if (isAsync && (!encoder_->hasFreeSlot() || !converter_->hasFreeSlot())) {
                    sourceWait_.blocked(SkipCause::encoder);
                    blockedWaitUs = 1000ULL;
                } else {
                    bool admissionOk = true;
                    bool timedAdmission = false;
                    if (useAdmission) {
                        const uint64_t submitNow = std::max(nowUS(), pendingFrame.captureUs);
                        uint64_t retryAt = 0;
                        if (admissionTiming_.begin(pendingSourceId, pendingFrame.captureUs, submitNow,
                                                   retryAt, &admissionPressure_)) {
                            timedAdmission = true;
                        } else {
                            admissionOk = false;
                            if (retryAt > 0) {
                                sourceWait_.blocked(SkipCause::admission);
                                const uint64_t now = nowUS();
                                blockedWaitUs = retryAt > now ? std::min<uint64_t>(retryAt - now, 1000ULL) : 50ULL;
                            } else {
                                sourceWait_.blocked(SkipCause::encoder);
                                blockedWaitUs = 1000ULL;
                            }
                        }
                    }

                    if (admissionOk) {
                        const bool wantIdr = (submittedFrames == 0ULL) ||
                                             forceNextIdr_.exchange(false, std::memory_order_acq_rel);
                        bool ok = false;
                        bool sendFailed = false;
                        if (isAsync) {
                            ok = submitFrameAsync(pendingFrame, pendingSourceId, wantIdr, timedAdmission);
                            if (!ok && timedAdmission) {
                                (void)admissionTiming_.complete(pendingSourceId, nowUS());
                            }
                        } else {
                            const SyncEncodeResult syncRes =
                                encodeAndSendSync(pendingFrame, pendingSourceId, wantIdr);
                            ok = (syncRes == SyncEncodeResult::Ok);
                            sendFailed = (syncRes == SyncEncodeResult::SendFailed);
                        }

                        if (ok) {
                            if (link_->freshness) link_->freshness->accepted();
                            pacer_.accepted(tick);
                            ++submittedFrames;
                            lastSubmittedSource = pendingSourceId;
                            hasPending = false;
                            pendingFrame = {};
                            if (!isAsync) {
                                recovery_.delivered();
                            }
                        } else if (sendFailed) {
                            // Frame encoded cleanly; transport send failed (do not count as codec drop).
                            hasPending = false;
                            pendingFrame = {};
                            break;
                        } else {
                            forceNextIdr_.store(true, std::memory_order_release);
                            link_->stats.skip(SkipCause::codec);
                            if (!recovery_.retryAfterFailure()) {
                                link_->stop(noEncoder);
                                break;
                            }
                            blockedWaitUs = 1000ULL;
                        }
                    }
                }
            }
        } else if (pendingStillRefresh) {
            if (!StillSource::remaining(lastArrivalUs, tick)) {
                pendingStillRefresh = false;
            } else if ((isAsync && (!encoder_->hasFreeSlot() || !converter_->hasFreeSlot())) ||
                       (byteCredit_ && !byteCredit_->admit(tick))) {
                blockedWaitUs = 1000ULL;
            } else {
                pendingStillRefresh = false;
                CapturedFrame refreshFrame{};
                // A blocked or transitioning desktop can retain the previous
                // GPU surface. Revalidate only on the rare cached-image path.
                WinDesktopState desktop{};
                if (isCurrentThreadOnActiveInputDesktop(&desktop) &&
                    static_cast<int32_t>(desktop) == lastCaptureDesktop &&
                    capture_->desktopState() == lastCaptureDesktop &&
                    capture_->latestFrame(refreshFrame)) {
                    refreshFrame.captureUs = tick;
                    refreshFrame.displayUs = 0;
                    if (useAdmission) {
                        admissionPressure_.reset();
                    }
                    const uint64_t refreshIdx = ++sourceId;
                    bool ok = false;
                    bool sendFailed = false;
                    forceNextIdr_.store(false, std::memory_order_release);
                    if (isAsync) {
                        ok = submitFrameAsync(refreshFrame, refreshIdx, true, false);
                    } else {
                        const SyncEncodeResult syncRes =
                            encodeAndSendSync(refreshFrame, refreshIdx, true);
                        ok = (syncRes == SyncEncodeResult::Ok);
                        sendFailed = (syncRes == SyncEncodeResult::SendFailed);
                    }
                    if (ok) {
                        if (link_->freshness) link_->freshness->accepted();
                        ++submittedFrames;
                        lastSubmittedSource = refreshIdx;
                        lastArrivalUs = tick;
                        if (!isAsync) {
                            recovery_.delivered();
                        }
                    } else if (sendFailed) {
                        break;
                    } else {
                        forceNextIdr_.store(true, std::memory_order_release);
                        link_->stats.skip(SkipCause::codec);
                        if (!recovery_.retryAfterFailure()) {
                            link_->stop(noEncoder);
                            break;
                        }
                        pendingStillRefresh = true;
                        blockedWaitUs = 1000ULL;
                    }
                }
            }
        }

        if (blockedWaitUs > 0 && !stopRequested_.load(std::memory_order_acquire) && link_->alive()) {
            waitForWakeOrTimer(wakeEvent_, highResTimer.get(), blockedWaitUs);
        }
    }

    pendingFrame = {};
    if (encodeOutLaunched) {
        // Wake encodeOutThread_ and join it on captureThread_ BEFORE closing the
        // encoder and calling CoUninitialize(), keeping COM/MF/AMF teardown MTA-aligned.
        if (encoder_) encoder_->abortAsync();
        if (encodeOutThread_.joinable()) {
            encodeOutThread_.join();
        }
    }
    teardownPipeline();
    uninitCom();
}

} // namespace ur::win
