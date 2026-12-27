#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <objbase.h>
#include <mmreg.h>
#include <mmdeviceapi.h>
#include <audioclient.h>

#include "AudioWin.hpp"
#include "TimeWin.hpp"

#include <algorithm>
#include <atomic>
#include <cstdint>
#include <cstring>
#include <memory>
#include <vector>

namespace ur::win {

namespace {

// Local GUID constants avoid linking mmdevapi.lib or ksguid.lib.
constexpr GUID kClsidMMDeviceEnumerator = {
    0xBCDE0395u, 0xE52Fu, 0x467Cu,
    {0x8Eu, 0x3Du, 0xC4u, 0x57u, 0x92u, 0x91u, 0x69u, 0x2Eu}
};
constexpr GUID kIidIMMDeviceEnumerator = {
    0xA95664D2u, 0x9614u, 0x4F35u,
    {0xA7u, 0x46u, 0xDEu, 0x8Du, 0xB6u, 0x36u, 0x17u, 0xE6u}
};
constexpr GUID kIidIAudioClient = {
    0x1CB9AD4Cu, 0xDBFAu, 0x4C32u,
    {0xB1u, 0x78u, 0xC2u, 0xF5u, 0x68u, 0xA7u, 0x03u, 0xB2u}
};
constexpr GUID kIidIAudioCaptureClient = {
    0xC8ADBD64u, 0xE71Eu, 0x48A0u,
    {0xA4u, 0xDEu, 0x18u, 0x5Cu, 0x39u, 0x5Cu, 0xD3u, 0x17u}
};
constexpr GUID kIidIMMNotificationClient = {
    0x7991EEC9u, 0x7E89u, 0x4D85u,
    {0x83u, 0x90u, 0x6Cu, 0x70u, 0x3Cu, 0xECu, 0x60u, 0xC0u}
};
constexpr GUID kIidIUnknown = {
    0x00000000u, 0x0000u, 0x0000u,
    {0xC0u, 0x00u, 0x00u, 0x00u, 0x00u, 0x00u, 0x00u, 0x46u}
};
constexpr GUID kKsSubtypePcm = {
    0x00000001u, 0x0000u, 0x0010u,
    {0x80u, 0x00u, 0x00u, 0xAAu, 0x00u, 0x38u, 0x9Bu, 0x71u}
};
constexpr GUID kKsSubtypeIeeeFloat = {
    0x00000003u, 0x0000u, 0x0010u,
    {0x80u, 0x00u, 0x00u, 0xAAu, 0x00u, 0x38u, 0x9Bu, 0x71u}
};

constexpr DWORD kStreamFlagLoopback = 0x00020000u;
constexpr DWORD kStreamFlagEventCallback = 0x00040000u;
constexpr DWORD kStreamFlagAutoConvertPcm = 0x80000000u;
constexpr DWORD kStreamFlagSrcDefaultQuality = 0x08000000u;

constexpr DWORD kBufFlagDataDiscontinuity = 0x00000001u;
constexpr DWORD kBufFlagSilent = 0x00000002u;
constexpr DWORD kBufFlagTimestampError = 0x00000004u;

constexpr HRESULT kAudclntSBufferEmpty = static_cast<HRESULT>(0x08890001L);
constexpr HRESULT kHrNotFound = static_cast<HRESULT>(0x80070490L); // E_NOTFOUND

constexpr REFERENCE_TIME kWasapiBufferDuration100ns = 200000; // 20 ms
constexpr DWORD kIdleActiveTimeoutMs = 25u;
constexpr DWORD kIdleSilentTimeoutMs = 500u;
constexpr DWORD kDormantRetryMs = 2000u;
constexpr DWORD kReinitDebounceMs = 50u;
constexpr DWORD kMaxBackoffMs = 2000u;
constexpr DWORD kPollActiveMs = 5u;
constexpr DWORD kPollSilentMs = 15u;
constexpr uint64_t kIdleSuspensionUs = 25000ULL;

#ifndef CREATE_WAITABLE_TIMER_HIGH_RESOLUTION
constexpr DWORD kCreateWaitableTimerHighResolution = 0x00000002u;
#else
constexpr DWORD kCreateWaitableTimerHighResolution = CREATE_WAITABLE_TIMER_HIGH_RESOLUTION;
#endif

bool guidEquals(const GUID &a, const GUID &b) noexcept {
    return std::memcmp(&a, &b, sizeof(GUID)) == 0;
}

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

// Dynamic MMCSS boost ("Pro Audio" + AVRT_PRIORITY_HIGH), falling back to
// THREAD_PRIORITY_HIGHEST with zero static avrt.lib import.
class ScopedAudioMmcss final {
public:
    ScopedAudioMmcss() noexcept {
        using SetCharsFn = HANDLE(WINAPI *)(LPCWSTR, LPDWORD);
        using SetPrioFn = BOOL(WINAPI *)(HANDLE, int);

#ifdef LOAD_LIBRARY_SEARCH_SYSTEM32
        HMODULE mod = LoadLibraryExW(L"avrt.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
        if (!mod) mod = LoadLibraryW(L"avrt.dll");
#else
        HMODULE mod = LoadLibraryW(L"avrt.dll");
#endif
        if (mod) {
            auto setChars = loadProc<SetCharsFn>(mod, "AvSetMmThreadCharacteristicsW");
            auto setPrio = loadProc<SetPrioFn>(mod, "AvSetMmThreadPriority");
            auto revertFn = loadProc<RevertFn>(mod, "AvRevertMmThreadCharacteristics");
            if (setChars && revertFn) {
                DWORD taskIdx = 0;
                HANDLE h = setChars(L"Pro Audio", &taskIdx);
                if (h) {
                    if (setPrio) {
                        constexpr int kAvrtPriorityHigh = 1; // AVRT_PRIORITY_HIGH
                        (void)setPrio(h, kAvrtPriorityHigh);
                    }
                    module_ = mod;
                    mmcssHandle_ = h;
                    revertFn_ = revertFn;
                    return;
                }
            }
            FreeLibrary(mod);
        }

        prevPriority_ = GetThreadPriority(GetCurrentThread());
        if (SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_HIGHEST)) {
            fallbackBoosted_ = true;
        }
    }

    ~ScopedAudioMmcss() {
        if (mmcssHandle_ && revertFn_) {
            (void)revertFn_(mmcssHandle_);
            mmcssHandle_ = nullptr;
        }
        revertFn_ = nullptr;
        if (module_) {
            FreeLibrary(module_);
            module_ = nullptr;
        }
        if (fallbackBoosted_ && prevPriority_ != THREAD_PRIORITY_ERROR_RETURN) {
            SetThreadPriority(GetCurrentThread(), prevPriority_);
        }
    }

    ScopedAudioMmcss(const ScopedAudioMmcss &) = delete;
    ScopedAudioMmcss &operator=(const ScopedAudioMmcss &) = delete;

private:
    using RevertFn = BOOL(WINAPI *)(HANDLE);

    HMODULE module_ = nullptr;
    HANDLE mmcssHandle_ = nullptr;
    RevertFn revertFn_ = nullptr;
    int prevPriority_ = THREAD_PRIORITY_ERROR_RETURN;
    bool fallbackBoosted_ = false;
};

class ScopedHandle final {
public:
    ScopedHandle() = default;
    explicit ScopedHandle(HANDLE h) noexcept : h_(h) {}
    ~ScopedHandle() { reset(); }

    ScopedHandle(const ScopedHandle &) = delete;
    ScopedHandle &operator=(const ScopedHandle &) = delete;

    void reset(HANDLE h = nullptr) noexcept {
        if (h_ && h_ != INVALID_HANDLE_VALUE) {
            CloseHandle(h_);
        }
        h_ = h;
    }

    HANDLE get() const noexcept { return h_; }

private:
    HANDLE h_ = nullptr;
};

template <typename T>
void safeRelease(T *&ptr) noexcept {
    if (ptr) {
        ptr->Release();
        ptr = nullptr;
    }
}

// Shared lifetime-safe hot-plug signal owned jointly by AudioWin and AudioNotifClient
// (never holds a raw AudioWin* so late MMDevApi RPC callbacks are 100% UAF-free).
struct DeviceSignal final {
    std::atomic<bool> reinit{false};
    std::atomic<bool> dormant{false};
    HANDLE event = nullptr;

    DeviceSignal() noexcept {
        event = CreateEventW(nullptr, FALSE, FALSE, nullptr);
    }

    ~DeviceSignal() {
        if (event) {
            CloseHandle(event);
            event = nullptr;
        }
    }

    DeviceSignal(const DeviceSignal &) = delete;
    DeviceSignal &operator=(const DeviceSignal &) = delete;
};

// Refcounted IMMNotificationClient that only sets an atomic flag + wakes an event
// (zero re-entrant MMDevApi calls on Windows's RPC notification thread).
class AudioNotifClient final : public IMMNotificationClient {
public:
    explicit AudioNotifClient(std::shared_ptr<DeviceSignal> signal) noexcept
        : signal_(std::move(signal)) {}

    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void **ppvObject) override {
        if (!ppvObject) return E_POINTER;
        if (guidEquals(riid, kIidIUnknown) || guidEquals(riid, kIidIMMNotificationClient)) {
            *ppvObject = static_cast<IMMNotificationClient *>(this);
            AddRef();
            return S_OK;
        }
        *ppvObject = nullptr;
        return E_NOINTERFACE;
    }

    ULONG STDMETHODCALLTYPE AddRef() override {
        return refCount_.fetch_add(1u, std::memory_order_relaxed) + 1u;
    }

    ULONG STDMETHODCALLTYPE Release() override {
        const ULONG remaining = refCount_.fetch_sub(1u, std::memory_order_acq_rel) - 1u;
        if (remaining == 0u) {
            delete this;
        }
        return remaining;
    }

    HRESULT STDMETHODCALLTYPE OnDeviceStateChanged(LPCWSTR, DWORD dwNewState) override {
        if (dwNewState == DEVICE_STATE_ACTIVE && signal_ &&
            signal_->dormant.load(std::memory_order_acquire)) {
            signal_->reinit.store(true, std::memory_order_release);
            if (signal_->event) SetEvent(signal_->event);
        }
        return S_OK;
    }

    HRESULT STDMETHODCALLTYPE OnDeviceAdded(LPCWSTR) override {
        return S_OK;
    }

    HRESULT STDMETHODCALLTYPE OnDeviceRemoved(LPCWSTR) override {
        return S_OK;
    }

    HRESULT STDMETHODCALLTYPE OnDefaultDeviceChanged(EDataFlow flow,
                                                     ERole role,
                                                     LPCWSTR) override {
        if (flow == eRender && (role == eConsole || role == eMultimedia) && signal_) {
            signal_->reinit.store(true, std::memory_order_release);
            if (signal_->event) SetEvent(signal_->event);
        }
        return S_OK;
    }

    HRESULT STDMETHODCALLTYPE OnPropertyValueChanged(LPCWSTR, const PROPERTYKEY) override {
        return S_OK;
    }

private:
    ~AudioNotifClient() = default;

    std::atomic<ULONG> refCount_{1u};
    std::shared_ptr<DeviceSignal> signal_;
};

bool parseWaveFormat(const WAVEFORMATEX *wf, audio::PcmInputFormat &out) noexcept {
    out = {};
    if (!wf || wf->nChannels == 0 || wf->nChannels > audio::kMaxInputChannels) return false;
    if (wf->nSamplesPerSec < audio::kMinInputSampleRate ||
        wf->nSamplesPerSec > audio::kMaxInputSampleRate) {
        return false;
    }

    audio::AudioSampleFormat fmt = audio::AudioSampleFormat::Unknown;
    uint32_t channelMask = 0;

    if (wf->wFormatTag == WAVE_FORMAT_PCM) {
        if (wf->wBitsPerSample == 16u) fmt = audio::AudioSampleFormat::Int16;
        else if (wf->wBitsPerSample == 24u) fmt = audio::AudioSampleFormat::Int24;
        else if (wf->wBitsPerSample == 32u) fmt = audio::AudioSampleFormat::Int32;
    } else if (wf->wFormatTag == WAVE_FORMAT_IEEE_FLOAT) {
        if (wf->wBitsPerSample == 32u) fmt = audio::AudioSampleFormat::Float32;
    } else if (wf->wFormatTag == WAVE_FORMAT_EXTENSIBLE &&
               wf->cbSize >= (sizeof(WAVEFORMATEXTENSIBLE) - sizeof(WAVEFORMATEX))) {
        WAVEFORMATEXTENSIBLE ext{};
        std::memcpy(&ext, wf, sizeof(ext));
        channelMask = ext.dwChannelMask;
        if (guidEquals(ext.SubFormat, kKsSubtypeIeeeFloat)) {
            if (wf->wBitsPerSample == 32u) fmt = audio::AudioSampleFormat::Float32;
        } else if (guidEquals(ext.SubFormat, kKsSubtypePcm)) {
            if (wf->wBitsPerSample == 16u) fmt = audio::AudioSampleFormat::Int16;
            else if (wf->wBitsPerSample == 24u) fmt = audio::AudioSampleFormat::Int24;
            else if (wf->wBitsPerSample == 32u) fmt = audio::AudioSampleFormat::Int32;
        }
    }

    out.sampleFormat = fmt;
    out.sampleRate = wf->nSamplesPerSec;
    out.channels = wf->nChannels;
    out.channelMask = channelMask;
    out.blockAlign = wf->nBlockAlign;
    return out.valid();
}

enum class OpenOutcome : uint8_t {
    Opened = 0,
    NoDevice,
    RetryableError
};

struct ActiveWasapiStream {
    IMMDevice *device = nullptr;
    IAudioClient *client = nullptr;
    IAudioCaptureClient *capture = nullptr;
    audio::PcmInputFormat inputFormat{};
    bool useEventCallback = false;

    void close() noexcept {
        if (client) {
            (void)client->Stop();
        }
        safeRelease(capture);
        safeRelease(client);
        safeRelease(device);
        inputFormat = {};
        useEventCallback = false;
    }
};

bool tryInitializeClient(IMMDevice *device,
                         DWORD streamFlags,
                         const WAVEFORMATEX *wf,
                         bool useEventCallback,
                         HANDLE sampleEvent,
                         IAudioClient *&outClient,
                         IAudioCaptureClient *&outCapture) noexcept {
    outClient = nullptr;
    outCapture = nullptr;

    IAudioClient *client = nullptr;
    HRESULT hr = device->Activate(
        kIidIAudioClient, CLSCTX_ALL, nullptr, reinterpret_cast<void **>(&client));
    if (FAILED(hr) || !client) return false;

    hr = client->Initialize(
        AUDCLNT_SHAREMODE_SHARED, streamFlags, kWasapiBufferDuration100ns, 0, wf, nullptr);
    if (FAILED(hr)) {
        safeRelease(client);
        return false;
    }

    if (useEventCallback) {
        if (!sampleEvent || FAILED(client->SetEventHandle(sampleEvent))) {
            safeRelease(client);
            return false;
        }
    }

    IAudioCaptureClient *capture = nullptr;
    hr = client->GetService(kIidIAudioCaptureClient, reinterpret_cast<void **>(&capture));
    if (FAILED(hr) || !capture) {
        safeRelease(client);
        return false;
    }

    hr = client->Start();
    if (FAILED(hr)) {
        safeRelease(capture);
        safeRelease(client);
        return false;
    }

    outClient = client;
    outCapture = capture;
    return true;
}

OpenOutcome openWasapiLoopback(IMMDeviceEnumerator *enumerator,
                               HANDLE sampleEvent,
                               ActiveWasapiStream &out) noexcept {
    out.close();
    if (!enumerator) return OpenOutcome::RetryableError;

    IMMDevice *device = nullptr;
    HRESULT hr = enumerator->GetDefaultAudioEndpoint(eRender, eConsole, &device);
    if (FAILED(hr) || !device) {
        hr = enumerator->GetDefaultAudioEndpoint(eRender, eMultimedia, &device);
    }
    if (FAILED(hr) || !device) {
        // Safety fallback for SYSTEM Session 1 where HKCU (.DEFAULT) may lack a
        // per-user default render endpoint: pick the first active render endpoint.
        IMMDeviceCollection *coll = nullptr;
        const HRESULT enumHr = enumerator->EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE, &coll);
        if (SUCCEEDED(enumHr) && coll) {
            UINT count = 0;
            if (SUCCEEDED(coll->GetCount(&count)) && count > 0u) {
                hr = coll->Item(0u, &device);
            } else {
                hr = kHrNotFound;
            }
            safeRelease(coll);
        }
    }
    if (FAILED(hr) || !device) {
        return (hr == kHrNotFound) ? OpenOutcome::NoDevice : OpenOutcome::RetryableError;
    }

    WAVEFORMATEX targetPcm{};
    targetPcm.wFormatTag = WAVE_FORMAT_PCM;
    targetPcm.nChannels = static_cast<WORD>(ur::audioChannels);
    targetPcm.nSamplesPerSec = ur::audioSampleRate;
    targetPcm.wBitsPerSample = 16u;
    targetPcm.nBlockAlign = 4u;
    targetPcm.nAvgBytesPerSec = ur::audioSampleRate * 4u;
    targetPcm.cbSize = 0;

    audio::PcmInputFormat directFmt{};
    directFmt.sampleFormat = audio::AudioSampleFormat::Int16;
    directFmt.sampleRate = ur::audioSampleRate;
    directFmt.channels = ur::audioChannels;
    directFmt.channelMask = audio::kSpeakerFrontLeft | audio::kSpeakerFrontRight;
    directFmt.blockAlign = 4u;

    IAudioClient *client = nullptr;
    IAudioCaptureClient *capture = nullptr;

    // Tier 1 (Primary): Loopback + EventCallback + AutoConvertPCM -> 48 kHz 16-bit stereo.
    constexpr DWORD kTier1Flags =
        kStreamFlagLoopback | kStreamFlagEventCallback |
        kStreamFlagAutoConvertPcm | kStreamFlagSrcDefaultQuality;
    if (sampleEvent &&
        tryInitializeClient(device, kTier1Flags, &targetPcm, true, sampleEvent, client, capture)) {
        out.device = device;
        out.client = client;
        out.capture = capture;
        out.inputFormat = directFmt;
        out.useEventCallback = true;
        return OpenOutcome::Opened;
    }

    // Tier 2 (Fallback 1): Loopback + AutoConvertPCM without EventCallback (5 ms polling).
    constexpr DWORD kTier2Flags =
        kStreamFlagLoopback | kStreamFlagAutoConvertPcm | kStreamFlagSrcDefaultQuality;
    if (tryInitializeClient(device, kTier2Flags, &targetPcm, false, nullptr, client, capture)) {
        out.device = device;
        out.client = client;
        out.capture = capture;
        out.inputFormat = directFmt;
        out.useEventCallback = false;
        return OpenOutcome::Opened;
    }

    // Tier 3 (Fallback 2): Plain Loopback with native GetMixFormat() + pure-C++ converter.
    IAudioClient *probeClient = nullptr;
    hr = device->Activate(
        kIidIAudioClient, CLSCTX_ALL, nullptr, reinterpret_cast<void **>(&probeClient));
    if (SUCCEEDED(hr) && probeClient) {
        WAVEFORMATEX *mixFmt = nullptr;
        hr = probeClient->GetMixFormat(&mixFmt);
        safeRelease(probeClient);

        if (SUCCEEDED(hr) && mixFmt) {
            audio::PcmInputFormat nativeFmt{};
            const bool fmtOk = parseWaveFormat(mixFmt, nativeFmt);
            if (fmtOk) {
                if (sampleEvent &&
                    tryInitializeClient(device,
                                        kStreamFlagLoopback | kStreamFlagEventCallback,
                                        mixFmt, true, sampleEvent, client, capture)) {
                    CoTaskMemFree(mixFmt);
                    out.device = device;
                    out.client = client;
                    out.capture = capture;
                    out.inputFormat = nativeFmt;
                    out.useEventCallback = true;
                    return OpenOutcome::Opened;
                }
                if (tryInitializeClient(device, kStreamFlagLoopback,
                                        mixFmt, false, nullptr, client, capture)) {
                    CoTaskMemFree(mixFmt);
                    out.device = device;
                    out.client = client;
                    out.capture = capture;
                    out.inputFormat = nativeFmt;
                    out.useEventCallback = false;
                    return OpenOutcome::Opened;
                }
            }
            CoTaskMemFree(mixFmt);
        }
    }

    safeRelease(device);
    return OpenOutcome::RetryableError;
}

void waitForPollingInterval(HANDLE stopEvent,
                            HANDLE deviceEvent,
                            HANDLE pollTimer,
                            DWORD pollMs) noexcept {
    if (pollTimer) {
        LARGE_INTEGER dueTime{};
        dueTime.QuadPart = -static_cast<LONGLONG>(pollMs) * 10000LL; // relative 100 ns units
        if (SetWaitableTimer(pollTimer, &dueTime, 0, nullptr, nullptr, FALSE)) {
            if (deviceEvent) {
                HANDLE handles[3] = {stopEvent, deviceEvent, pollTimer};
                (void)WaitForMultipleObjects(3u, handles, FALSE, pollMs + 10u);
            } else {
                HANDLE handles[2] = {stopEvent, pollTimer};
                (void)WaitForMultipleObjects(2u, handles, FALSE, pollMs + 10u);
            }
            return;
        }
    }
    if (deviceEvent) {
        HANDLE handles[2] = {stopEvent, deviceEvent};
        (void)WaitForMultipleObjects(2u, handles, FALSE, pollMs);
    } else {
        (void)WaitForSingleObject(stopEvent, pollMs);
    }
}

} // namespace

AudioWin::AudioWin(LinkWin link)
    : link_(std::move(link)) {}

AudioWin::~AudioWin() {
    stop();
}

void AudioWin::start() {
    if (!link_ || started_.exchange(true, std::memory_order_acq_rel)) return;
    stopRequested_.store(false, std::memory_order_release);
    stopEvent_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (!stopEvent_) return; // Audio failure never stalls or kills video.
    audioThread_ = std::thread([this]() { runAudioLoop(); });
}

void AudioWin::requestStop() noexcept {
    stopRequested_.store(true, std::memory_order_release);
    if (stopEvent_) {
        SetEvent(stopEvent_);
    }
}

void AudioWin::stop() {
    requestStop();
    if (audioThread_.joinable()) {
        audioThread_.join();
    }
    setActiveState(false);
    if (stopEvent_) {
        CloseHandle(stopEvent_);
        stopEvent_ = nullptr;
    }
}

ur::HostAudioMetrics AudioWin::takeMetrics(double intervalSeconds) noexcept {
    ur::HostAudioMetrics m{};
    m.enabled = true;
    m.active = active_.load(std::memory_order_acquire);
    const uint64_t sentDelta = intervalSent_.exchange(0ULL, std::memory_order_acq_rel);
    const uint64_t dropDelta = intervalDropped_.exchange(0ULL, std::memory_order_acq_rel);
    m.sendPps = (intervalSeconds > 0.0) ? (static_cast<double>(sentDelta) / intervalSeconds) : 0.0;
    m.sendDropped = dropDelta;
    return m;
}

void AudioWin::setActiveState(bool active) noexcept {
    active_.store(active, std::memory_order_release);
    if (link_) {
        link_->stats.setAudioActive(active);
    }
}

void AudioWin::runAudioLoop() {
    ScopedAudioMmcss mmcss;

    const HRESULT comHr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    const bool comInit = SUCCEEDED(comHr);
    struct ScopedComUninit {
        bool active = false;
        ~ScopedComUninit() {
            if (active) CoUninitialize();
        }
    } comGuard{comInit};

    // Gate audio capture on DirectTls handshake so pre-connect audio is never
    // buffered and initial video bring-up is never delayed.
    while (!stopRequested_.load(std::memory_order_acquire) && link_->alive()) {
        const uint64_t waitStart = nowUS();
        if (link_->waitHandshake(50u)) break;
        if (stopRequested_.load(std::memory_order_acquire) || !link_->alive()) break;
        if (nowUS() - waitStart < 5000ULL) {
            (void)WaitForSingleObject(stopEvent_, 5u);
        }
    }
    if (stopRequested_.load(std::memory_order_acquire) || !link_->alive()) {
        setActiveState(false);
        return;
    }

    IMMDeviceEnumerator *enumerator = nullptr;
    const HRESULT enumHr = CoCreateInstance(
        kClsidMMDeviceEnumerator, nullptr, CLSCTX_ALL,
        kIidIMMDeviceEnumerator, reinterpret_cast<void **>(&enumerator));
    if (FAILED(enumHr) || !enumerator) {
        // Audio service unavailable; remain completely silent without touching video.
        setActiveState(false);
        return;
    }

    auto deviceSignal = std::make_shared<DeviceSignal>();
    AudioNotifClient *notifClient = new AudioNotifClient(deviceSignal);
    const bool notifRegistered =
        SUCCEEDED(enumerator->RegisterEndpointNotificationCallback(notifClient));

    ScopedHandle sampleEvent(CreateEventW(nullptr, FALSE, FALSE, nullptr));
    ScopedHandle pollTimer(CreateWaitableTimerExW(
        nullptr, nullptr, kCreateWaitableTimerHighResolution, TIMER_ALL_ACCESS));
    if (!pollTimer.get()) {
        pollTimer.reset(CreateWaitableTimerExW(nullptr, nullptr, 0u, TIMER_ALL_ACCESS));
    }

    audio::AudioPcmConverter converter;
    audio::AudioPacketizer packetizer;
    std::vector<int16_t> pcmScratch;
    pcmScratch.reserve(audio::kAudioPacketSamples * 4u);

    auto emitAudioPacket = [&](const ur::Packet &pkt,
                               const int16_t *pcm,
                               size_t /*byteLen*/) -> ur::AudioSendResult {
        const ur::AudioSendResult res = link_->sendAudio(pkt, pcm);
        if (res == ur::AudioSendResult::sent) {
            intervalSent_.fetch_add(1ULL, std::memory_order_relaxed);
            link_->stats.recordAudioSent();
        } else if (res == ur::AudioSendResult::dropped) {
            intervalDropped_.fetch_add(1ULL, std::memory_order_relaxed);
            link_->stats.recordAudioDropped();
        }
        return res;
    };

    DWORD backoffMs = kReinitDebounceMs;
    ActiveWasapiStream stream{};

    while (!stopRequested_.load(std::memory_order_acquire) && link_->alive()) {
        deviceSignal->reinit.store(false, std::memory_order_release);
        if (sampleEvent.get()) {
            ResetEvent(sampleEvent.get());
        }

        const OpenOutcome outcome = openWasapiLoopback(enumerator, sampleEvent.get(), stream);
        if (outcome == OpenOutcome::NoDevice) {
            // Headless host with 0 active render endpoints: sleep at ~0% CPU until
            // an endpoint becomes ACTIVE or the session stops.
            setActiveState(false);
            deviceSignal->dormant.store(true, std::memory_order_release);
            backoffMs = kReinitDebounceMs;
            if (deviceSignal->event) {
                HANDLE waitHandles[2] = {stopEvent_, deviceSignal->event};
                (void)WaitForMultipleObjects(2u, waitHandles, FALSE, kDormantRetryMs);
            } else {
                (void)WaitForSingleObject(stopEvent_, kDormantRetryMs);
            }
            continue;
        }

        if (outcome != OpenOutcome::Opened || !converter.configure(stream.inputFormat)) {
            stream.close();
            setActiveState(false);
            if (deviceSignal->event) {
                HANDLE waitHandles[2] = {stopEvent_, deviceSignal->event};
                const DWORD w = WaitForMultipleObjects(2u, waitHandles, FALSE, backoffMs);
                if (w == WAIT_OBJECT_0 + 1u) {
                    backoffMs = kReinitDebounceMs;
                    continue;
                }
            } else {
                (void)WaitForSingleObject(stopEvent_, backoffMs);
            }
            backoffMs = (std::min)(backoffMs * 2u, kMaxBackoffMs);
            continue;
        }

        deviceSignal->dormant.store(false, std::memory_order_release);
        backoffMs = kReinitDebounceMs;
        packetizer.onStreamReset();
        setActiveState(true);

        uint64_t lastPacketUs = nowUS();
        bool needReinit = false;

        while (!stopRequested_.load(std::memory_order_acquire) &&
               link_->alive() &&
               !deviceSignal->reinit.load(std::memory_order_acquire)) {
            for (int iter = 0; iter < 32; ++iter) {
                UINT32 nextFrames = 0;
                HRESULT hr = stream.capture->GetNextPacketSize(&nextFrames);
                if (FAILED(hr)) {
                    needReinit = true;
                    break;
                }
                if (nextFrames == 0u) break;

                BYTE *data = nullptr;
                UINT32 numFrames = 0;
                DWORD flags = 0;
                UINT64 devPos = 0;
                UINT64 qpcPos = 0;
                hr = stream.capture->GetBuffer(&data, &numFrames, &flags, &devPos, &qpcPos);
                if (hr == kAudclntSBufferEmpty) break;
                if (FAILED(hr)) {
                    needReinit = true;
                    break;
                }

                if (numFrames == 0u) {
                    const HRESULT relHr = stream.capture->ReleaseBuffer(0u);
                    if (FAILED(relHr)) {
                        needReinit = true;
                    }
                    break;
                }

                const bool isSilent = (flags & kBufFlagSilent) != 0u;
                const bool isDiscontinuity = (flags & kBufFlagDataDiscontinuity) != 0u;
                const bool tsError = (flags & kBufFlagTimestampError) != 0u;

                const size_t outFrames =
                    converter.convert(data, static_cast<size_t>(numFrames), isSilent, pcmScratch);

                const HRESULT relHr = stream.capture->ReleaseBuffer(numFrames);
                if (FAILED(relHr)) {
                    needReinit = true;
                    break;
                }

                lastPacketUs = nowUS();
                if (outFrames > 0u) {
                    packetizer.pushSamples(pcmScratch.data(), outFrames, qpcPos,
                                           tsError, isDiscontinuity, lastPacketUs,
                                           emitAudioPacket);
                }
            }

            if (needReinit || stopRequested_.load(std::memory_order_acquire) ||
                !link_->alive() || deviceSignal->reinit.load(std::memory_order_acquire)) {
                break;
            }

            if (stream.useEventCallback) {
                const DWORD waitMs =
                    packetizer.inSilence() ? kIdleSilentTimeoutMs : kIdleActiveTimeoutMs;
                DWORD waitRes = WAIT_TIMEOUT;
                if (deviceSignal->event) {
                    HANDLE waitHandles[3] = {stopEvent_, deviceSignal->event, sampleEvent.get()};
                    waitRes = WaitForMultipleObjects(3u, waitHandles, FALSE, waitMs);
                    if (waitRes == WAIT_OBJECT_0) break;
                    if (waitRes == WAIT_OBJECT_0 + 1u) {
                        needReinit = true;
                        break;
                    }
                } else {
                    HANDLE waitHandles[2] = {stopEvent_, sampleEvent.get()};
                    waitRes = WaitForMultipleObjects(2u, waitHandles, FALSE, waitMs);
                    if (waitRes == WAIT_OBJECT_0) break;
                }

                const uint64_t waitDoneUs = nowUS();
                if (waitRes == WAIT_TIMEOUT ||
                    (!packetizer.inSilence() && waitDoneUs > lastPacketUs &&
                     (waitDoneUs - lastPacketUs) >= kIdleSuspensionUs)) {
                    packetizer.onIdleTimeout(waitDoneUs, emitAudioPacket);
                }
            } else {
                const uint64_t now = nowUS();
                if (!packetizer.inSilence() && now > lastPacketUs &&
                    (now - lastPacketUs) >= kIdleSuspensionUs) {
                    packetizer.onIdleTimeout(now, emitAudioPacket);
                }
                const DWORD pollMs = packetizer.inSilence() ? kPollSilentMs : kPollActiveMs;
                waitForPollingInterval(stopEvent_, deviceSignal->event, pollTimer.get(), pollMs);
            }
        }

        stream.close();
        setActiveState(false);

        if ((needReinit || deviceSignal->reinit.load(std::memory_order_acquire)) &&
            !stopRequested_.load(std::memory_order_acquire) && link_->alive()) {
            // Brief 50 ms debounce while Windows settles default-endpoint hot-swap.
            (void)WaitForSingleObject(stopEvent_, kReinitDebounceMs);
        }
    }

    stream.close();
    setActiveState(false);

    if (notifRegistered) {
        (void)enumerator->UnregisterEndpointNotificationCallback(notifClient);
    }
    safeRelease(notifClient);
    safeRelease(enumerator);
}

} // namespace ur::win
