#include "AudioOutWin.hpp"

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
#include <avrt.h>
#include <wrl/client.h>

#include <algorithm>
#include <new>
#include <utility>

namespace ur::win {
namespace {

using Microsoft::WRL::ComPtr;

// No pointer back into the session. Late callbacks can only signal an event
// whose lifetime is tied to this COM object.
class EndpointChange final : public IMMNotificationClient {
public:
    HANDLE event = CreateEventW(nullptr, FALSE, FALSE, nullptr);
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID iid, void **out) override {
        if (!out) return E_POINTER;
        *out = nullptr;
        if (iid != __uuidof(IUnknown) && iid != __uuidof(IMMNotificationClient)) return E_NOINTERFACE;
        *out = static_cast<IMMNotificationClient *>(this);
        AddRef();
        return S_OK;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return ++refs_; }
    ULONG STDMETHODCALLTYPE Release() override {
        const ULONG remaining = --refs_;
        if (!remaining) delete this;
        return remaining;
    }
    HRESULT STDMETHODCALLTYPE OnDefaultDeviceChanged(EDataFlow flow, ERole role, LPCWSTR) override {
        if (flow == eRender && (role == eConsole || role == eMultimedia)) SetEvent(event);
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE OnDeviceStateChanged(LPCWSTR, DWORD) override { return S_OK; }
    HRESULT STDMETHODCALLTYPE OnDeviceAdded(LPCWSTR) override { return S_OK; }
    HRESULT STDMETHODCALLTYPE OnDeviceRemoved(LPCWSTR) override { return S_OK; }
    HRESULT STDMETHODCALLTYPE OnPropertyValueChanged(LPCWSTR, const PROPERTYKEY) override { return S_OK; }

private:
    ~EndpointChange() { if (event) CloseHandle(event); }
    std::atomic<ULONG> refs_{1};
};

enum class Mode { fast, shared, poll };

class OutputStream final {
public:
    OutputStream() = default;
    OutputStream(const OutputStream &) = delete;
    OutputStream &operator=(const OutputStream &) = delete;
    ~OutputStream() {
        if (client_) (void)client_->Stop();
        render_.Reset();
        client_.Reset();
        if (samples) CloseHandle(samples);
    }

    HANDLE samples = CreateEventW(nullptr, FALSE, FALSE, nullptr);
    bool polling = false;

    bool open(IMMDeviceEnumerator *devices, bool forcePoll) noexcept {
        ComPtr<IMMDevice> device;
        if (FAILED(devices->GetDefaultAudioEndpoint(eRender, eConsole, device.GetAddressOf())) &&
            FAILED(devices->GetDefaultAudioEndpoint(eRender, eMultimedia, device.ReleaseAndGetAddressOf()))) {
            return false;
        }
        if (!device) return false;
        // Each failed Initialize needs a new IAudioClient.
        if (samples && !forcePoll &&
            (start(device.Get(), Mode::fast) || start(device.Get(), Mode::shared))) return true;
        return start(device.Get(), Mode::poll);
    }

    bool fill(audio::AudioPlayout &queue) noexcept {
        UINT32 padding = 0;
        if (FAILED(client_->GetCurrentPadding(&padding)) || padding > capacity_) return false;
        const UINT32 count = capacity_ - padding;
        if (!count) return true;
        BYTE *data = nullptr;
        if (FAILED(render_->GetBuffer(count, &data))) return false;
        const bool audible = queue.render(reinterpret_cast<float *>(data), count);
        return SUCCEEDED(render_->ReleaseBuffer(count, audible ? 0 : AUDCLNT_BUFFERFLAGS_SILENT));
    }

private:
    bool start(IMMDevice *device, Mode mode) noexcept {
        ComPtr<IAudioClient> client;
        if (FAILED(device->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr,
                                    reinterpret_cast<void **>(client.GetAddressOf()))) || !client) return false;
        WAVEFORMATEX format{};
        format.wFormatTag = WAVE_FORMAT_IEEE_FLOAT;
        format.nChannels = audioChannels;
        format.nSamplesPerSec = audioSampleRate;
        format.wBitsPerSample = 32;
        format.nBlockAlign = sizeof(float) * audioChannels;
        format.nAvgBytesPerSec = format.nBlockAlign * format.nSamplesPerSec;

        if (mode == Mode::fast) {
            // Ask for a legal engine period near 5 ms only when the engine
            // already supports our format. Never request exclusive access.
            ComPtr<IAudioClient3> fast;
            UINT32 normal = 0, unit = 0, lo = 0, hi = 0;
            if (FAILED(client.As(&fast)) ||
                FAILED(fast->GetSharedModeEnginePeriod(&format, &normal, &unit, &lo, &hi)) ||
                !unit || !lo || normal < lo || normal > hi) return false;
            const auto desired = (audioSampleRate / 200 + unit - 1) / unit * unit;
            const auto period = std::clamp(desired, lo, normal);
            if (FAILED(fast->InitializeSharedAudioStream(AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
                                                         period, &format, nullptr))) return false;
        } else {
            // WASAPI maps stereo and resamples to the actual shared mix format
            // (e.g. 44.1 kHz, mono Bluetooth or a multichannel HDMI device).
            DWORD flags = AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
            if (mode != Mode::poll) flags |= AUDCLNT_STREAMFLAGS_EVENTCALLBACK;
            const REFERENCE_TIME duration = mode == Mode::poll ? 300000 : 0;
            if (FAILED(client->Initialize(AUDCLNT_SHAREMODE_SHARED, flags, duration, 0,
                                          &format, nullptr))) return false;
        }
        if (mode != Mode::poll && FAILED(client->SetEventHandle(samples))) return false;
        ComPtr<IAudioRenderClient> render;
        if (FAILED(client->GetService(IID_PPV_ARGS(render.GetAddressOf()))) || !render ||
            FAILED(client->GetBufferSize(&capacity_)) || !capacity_ || capacity_ > audioSampleRate) {
            return false;
        }
        BYTE *initial = nullptr;
        if (FAILED(render->GetBuffer(capacity_, &initial)) ||
            FAILED(render->ReleaseBuffer(capacity_, AUDCLNT_BUFFERFLAGS_SILENT)) ||
            FAILED(client->Start())) return false;
        polling = mode == Mode::poll;
        client_ = std::move(client);
        render_ = std::move(render);
        return true;
    }

    UINT32 capacity_ = 0;
    ComPtr<IAudioClient> client_;
    ComPtr<IAudioRenderClient> render_;
};

} // namespace

AudioOutWin::~AudioOutWin() { stop(); }

bool AudioOutWin::start() noexcept {
    std::lock_guard lock(lifecycle_);
    if (stopped_.load(std::memory_order_acquire)) return false;
    if (worker_.joinable()) return true;
    stopEvent_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (!stopEvent_) return false;
    accepting_.store(true, std::memory_order_release);
    try {
        worker_ = std::thread([this] {
            run();
            active_.store(false, std::memory_order_release);
            accepting_.store(false, std::memory_order_release);
        });
    } catch (...) {
        accepting_.store(false, std::memory_order_release);
        CloseHandle(stopEvent_);
        stopEvent_ = nullptr;
        return false;
    }
    return true;
}

void AudioOutWin::stop() noexcept {
    std::lock_guard lock(lifecycle_);
    if (stopped_.exchange(true, std::memory_order_acq_rel)) return;
    if (stopEvent_) SetEvent(stopEvent_);
    if (worker_.joinable()) worker_.join();
    if (stopEvent_) CloseHandle(stopEvent_);
    stopEvent_ = nullptr;
}

void AudioOutWin::run() noexcept {
    if (FAILED(CoInitializeEx(nullptr, COINIT_MULTITHREADED))) return;
    struct Apartment {
        ~Apartment() { CoUninitialize(); }
    } apartment;
    ComPtr<IMMDeviceEnumerator> devices;
    if (FAILED(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL,
                                IID_PPV_ARGS(devices.GetAddressOf()))) || !devices) return;

    ComPtr<EndpointChange> changes;
    changes.Attach(new (std::nothrow) EndpointChange());
    if (!changes || !changes.Get()->event) return;
    const bool registered = SUCCEEDED(devices->RegisterEndpointNotificationCallback(changes.Get()));
    DWORD task = 0;
    HANDLE mmcss = AvSetMmThreadCharacteristicsW(L"Audio", &task);
    DWORD retry = 50;
    bool forcePoll = false;
    while (!stopped_.load(std::memory_order_acquire)) {
        HANDLE wake[] = {stopEvent_, changes.Get()->event, nullptr};
        {
            OutputStream stream;
            if (stream.open(devices.Get(), forcePoll)) {
                if (!accepting_.load(std::memory_order_acquire)) queue_.discard();
                accepting_.store(true, std::memory_order_release);
                active_.store(true, std::memory_order_release);
                wake[2] = stream.samples;
                while (!stopped_.load(std::memory_order_acquire)) {
                    const DWORD reason = WaitForMultipleObjects(stream.polling ? 2 : 3, wake, FALSE,
                                                                 stream.polling ? 5 : 500);
                    if (reason == WAIT_OBJECT_0 + 1) {
                        forcePoll = false;
                        retry = 50;
                        break;
                    }
                    if (!stream.polling && reason == WAIT_TIMEOUT) {
                        // Some endpoint drivers accept event mode without
                        // ever signaling. Reopen that device in timer mode.
                        forcePoll = true;
                        break;
                    }
                    if (reason != (stream.polling ? WAIT_TIMEOUT : WAIT_OBJECT_0 + 2)) break;
                    if (!stream.fill(queue_)) break;
                    retry = 50;
                }
            }
            active_.store(false, std::memory_order_release);
            accepting_.store(false, std::memory_order_release);
        }
        queue_.discard();
        const auto reason = WaitForMultipleObjects(2, wake, FALSE, retry);
        if (reason == WAIT_OBJECT_0 || reason == WAIT_FAILED) break;
        if (reason == WAIT_OBJECT_0 + 1) {
            forcePoll = false;
            retry = 50;
        } else {
            retry = std::min<DWORD>(retry * 2, 2000);
        }
    }
    if (mmcss) (void)AvRevertMmThreadCharacteristics(mmcss);
    if (registered) (void)devices->UnregisterEndpointNotificationCallback(changes.Get());
}

} // namespace ur::win
