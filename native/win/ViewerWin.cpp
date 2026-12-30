#include "ViewerWin.hpp"
#include "AudioOutWin.hpp"
#include "DecoderMfWin.hpp"
#include "DecoderNvWin.hpp"
#include "LoginDetailWin.hpp"
#include "LoginVisibility.hpp"
#include "PresenterWin.hpp"
#include "StillFrame.hpp"
#include "TimeWin.hpp"
#include "ViewerBitstream.hpp"
#include "ViewerMetricsWin.hpp"
#include "ViewerSurfaceWin.hpp"

#include <d3d11_4.h>
#include <dxgi1_2.h>
#include <mfapi.h>

#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <deque>
#include <iterator>
#include <mutex>
#include <optional>
#include <thread>
#include <utility>

namespace ur::win {
namespace {
using Microsoft::WRL::ComPtr;
using namespace std::chrono_literals;

struct Apartment {
    const bool ok = SUCCEEDED(CoInitializeEx(nullptr, COINIT_MULTITHREADED));
    ~Apartment() { if (ok) CoUninitialize(); }
};
struct MediaFoundation {
    const bool ok = SUCCEEDED(MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET));
    ~MediaFoundation() { if (ok) MFShutdown(); }
};

// Cross-adapter presents can be expensive on hybrid laptops. Prefer the
// monitor containing the window, then try other physical adapters.
std::vector<ComPtr<IDXGIAdapter1>> adapters(HWND window) {
    std::vector<ComPtr<IDXGIAdapter1>> out;
    ComPtr<IDXGIFactory1> factory;
    if (FAILED(CreateDXGIFactory1(IID_PPV_ARGS(&factory)))) return out;
    const HMONITOR monitor = window ? MonitorFromWindow(window, MONITOR_DEFAULTTONEAREST) : nullptr;
    for (UINT i = 0; ; ++i) {
        ComPtr<IDXGIAdapter1> adapter;
        if (FAILED(factory->EnumAdapters1(i, &adapter))) break;
        DXGI_ADAPTER_DESC1 desc{};
        if (FAILED(adapter->GetDesc1(&desc)) || (desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE)) continue;
        out.push_back(adapter);
        for (UINT j = 0; monitor; ++j) {
            ComPtr<IDXGIOutput> output;
            if (FAILED(adapter->EnumOutputs(j, &output))) break;
            DXGI_OUTPUT_DESC info{};
            if (SUCCEEDED(output->GetDesc(&info)) && info.Monitor == monitor) {
                std::swap(out.front(), out.back());
                break;
            }
        }
    }
    return out;
}

ComPtr<ID3D11Device> makeDevice(IDXGIAdapter1 *adapter) {
    ComPtr<ID3D11Device> device;
    ComPtr<ID3D11DeviceContext> context;
    ComPtr<ID3D11Multithread> guard;
    constexpr D3D_FEATURE_LEVEL level = D3D_FEATURE_LEVEL_11_0;
    if (FAILED(D3D11CreateDevice(adapter, D3D_DRIVER_TYPE_UNKNOWN, nullptr,
            D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_VIDEO_SUPPORT,
            &level, 1, D3D11_SDK_VERSION, &device, nullptr, &context)) ||
        FAILED(context.As(&guard))) return {};
    guard->SetMultithreadProtected(TRUE);
    return device;
}

struct Stamp {
    uint64_t seq = 0, first = 0;
    Timing timing;
    uint64_t admitted = 0;
};
struct AccessUnit {
    Stamp stamp;
    bool key = false;
    std::vector<uint8_t> bytes;
};
struct Image {
    Timing timing;
    DecodedFrame frame;
};
} // namespace

struct ViewerWin::State {
    explicit State(LinkWin channel) : link(std::move(channel)),
        metrics(link->format, link->stats.enabled() ? Diagnostics::desktop : Diagnostics::disabled) {
        if (link->loginViewer()) login.emplace();
        metrics.setDisplaySync(displaySync.load());
    }

    LinkWin link;
    ViewerMetricsWin metrics;
    ViewerSurfaceWin surface;
    AudioOutWin sound;
    StillFeedback still;
    bool withAudio = false, recovery = false, started = false;
    uint64_t lastReport = nowUS();
    std::atomic<bool> displaySync{true};
    std::thread reader, decoder;
    std::mutex mutex;
    std::condition_variable readable, writable, drawable;
    std::deque<AccessUnit> units;
    std::optional<Image> latest;
    std::optional<LoginVisibility> login;
    uint64_t visibleRevision = 0;
    bool handshake = false;
    bool allowMf = true, allowNv = true;
#ifdef UR_VIEWER_PRESENT_TEST
    Verify verify;
#endif

    void shutdown(int reason) {
        link->stop(reason);
        // Serialize notifications with the test-and-sleep in each worker.
        std::lock_guard lock(mutex);
        readable.notify_all();
        writable.notify_all();
        drawable.notify_all();
    }

    bool heartbeat() {
        return link->send(recovery ? still.heartbeat(nowUS()) : Packet{.kind = ping});
    }

    bool visible(bool forControl, bool pending = false) {
        if (!login || link->status() != running) return false;
#ifdef UR_VIEWER_PRESENT_TEST
        if (verify) {
            if (forControl) return false;
        } else
#endif
        if (!surface.loginSurfaceReady(forControl)) return false;
        std::lock_guard lock(mutex);
        if (!login->visible() || !link->alive() || !visibleRevision) return false;
        if (!forControl) return true;
        // Distinguish an unmasked viewport awaiting its first redraw from
        // loss of a foreground, visible, authenticated window.
        return (visibleRevision != size().revision) == pending;
    }

    int receive() {
        // The capability pulse must precede the first admission ACK.
        if (!link->waitHandshake(8000) || !heartbeat()) return ioError;
        {
            std::lock_guard lock(mutex);
            handshake = true;
            readable.notify_one();
        }
        std::array<int16_t, maxAudioPayload / sizeof(int16_t)> samples;
        std::vector<uint8_t> payload;
        uint64_t next = 1, lastAudio = 0, epoch = 0;
        unsigned audioCount = 0, videoCount = 0;
        Packet p{};
        while (link->header(p)) {
            const uint64_t first = nowUS();
            if (first - epoch > 1'000'000) {
                epoch = first;
                audioCount = videoCount = 0;
            }
            if (p.kind == ur::audio) {
                if (++audioCount > 512 || !withAudio || !p.validAudio() || p.seq <= lastAudio)
                    return badMessage;
                if (!link->read(samples.data(), p.size)) break;
                sound.push(samples.data(), p.size / (audioChannels * sizeof(int16_t)),
                           p.seq != lastAudio + 1 || (p.sets[2] & audioFlagDiscontinuity));
                lastAudio = p.seq;
                continue;
            }
            if (++videoCount > 512) return badMessage;
            if (p.kind == pong) {
                metrics.pong(p, first);
                continue;
            }
            if (!p.validFrame(next++, true)) return badMessage;
            payload.resize(p.size);
            if (!link->read(payload.data(), p.size)) break;
            const uint64_t arrival = nowUS();
            AccessUnit unit;
            if (!viewerAnnexB(p, payload, link->format, unit.bytes)) return badMessage;
            metrics.receive(p, first, arrival);
            unit.key = p.sets[0] != 0;
            unit.stamp = {p.seq, first, {.capture = p.capture, .received = arrival, .input = p.input}};
            // Never shed compressed reference frames. Backpressure here
            // bounds memory and delays ACKs until decoder admission.
            std::unique_lock lock(mutex);
            writable.wait(lock, [&] { return units.size() < 2 || !link->alive(); });
            if (!link->alive()) break;
            units.emplace_back(std::move(unit));
            readable.notify_one();
        }
        return ioError;
    }

    SurfaceSize size() const {
#ifdef UR_VIEWER_PRESENT_TEST
        if (verify) return {UINT(link->format.width), UINT(link->format.height), 1};
#endif
        return surface.size();
    }

    int render(ID3D11Device *device) {
        Apartment com;
        if (!com.ok) return noRenderer;
        PresenterWin presenter;
#ifdef UR_VIEWER_PRESENT_TEST
        if (verify) {
            if (!presenter.openOffscreen(device, link->format)) return noRenderer;
        } else
#endif
        if (!presenter.open(surface.handle(), device, link->format)) return noRenderer;
        SurfaceSize last{};
        bool cached = false, retry = false;
        uint64_t cachedSeq = 0;
        std::optional<Stamp> pending;
        while (link->alive()) {
            std::optional<Image> image;
            {
                std::unique_lock lock(mutex);
                drawable.wait_for(lock, retry && last.width ? 8ms : 50ms,
                    [&] { return latest || !link->alive() || size().revision != last.revision; });
                if (!link->alive()) break;
                image.swap(latest);
            }
            const auto current = size();
            const bool changed = current.revision != last.revision;
            last = current;
            const bool sync = displaySync.load(std::memory_order_relaxed);
            if (image) {
                if (pending) metrics.skip();
                auto &f = image->frame;
                pending = Stamp{f.seq, 0, image->timing};
                cachedSeq = f.seq;
                pending->timing.submitted = nowUS();
                const bool ok = f.chroma ?
                    presenter.presentPlanes(f.texture.Get(), f.chroma.Get(), current.width, current.height, sync) :
                    presenter.present(f.texture.Get(), f.slice, current.width, current.height, sync);
                image.reset(); // GPU copy submitted. The decoder can reuse the surface.
                if (!ok) return noRenderer;
                cached = true;
            } else {
                if (!cached || (!changed && !retry)) continue;
                if (!presenter.redraw(current.width, current.height, sync)) return noRenderer;
            }
            retry = !presenter.lastPresented();
            if (retry) continue;
            if (login && !pending) {
                std::lock_guard lock(mutex);
                if (login->presented(cachedSeq)) visibleRevision = current.revision;
            }
            if (!pending) continue;
            const uint64_t presented = nowUS();
#ifdef UR_VIEWER_PRESENT_TEST
            if (verify && !verify(presenter.offscreenTarget(), pending->seq)) return noRenderer;
#endif
            if (login) {
                std::lock_guard lock(mutex);
                if (login->presented(pending->seq)) {
                    visibleRevision = current.revision;
                    link->ready();
                }
                pending.reset();
                continue;
            }
            pending->timing.drawableWidth = current.width;
            pending->timing.drawableHeight = current.height;
            metrics.present(pending->timing, presented);
            pending.reset();
            link->ready();
        }
        return stopped;
    }

    template<class Decoder>
    int pump(Decoder &backend) {
        std::deque<Stamp> inflight;
        LoginDetailWin detail;
        uint64_t blankToken = 0, blankDeadline = 0;
        bool valid = true;
        const DecodeSink decoded = [&](DecodedFrame frame) {
            const auto it = std::find_if(inflight.begin(), inflight.end(),
                [&](const Stamp &s) { return s.seq == frame.seq; });
            if (it == inflight.end() || !frame.texture) { valid = false; return; }
            auto stamp = *it;
            // Both hosts produce I/P pictures in presentation order. A
            // decoder omitting earlier pictures has retired their timestamps.
            for (auto drop = inflight.begin(); drop != it; ++drop) metrics.skip();
            inflight.erase(inflight.begin(), std::next(it));
            stamp.timing.decoded = nowUS();
            metrics.setHardwareDecoder(backend.hardware());
            metrics.decode(stamp.timing, stamp.first);
            if (recovery) still.finished(frame.seq, true, stamp.timing.decoded);
            const bool usable = !login || detail.hasDetail(frame, link->format.width, link->format.height);
            std::optional<Image> replaced;
            {
                std::lock_guard lock(mutex);
                replaced.swap(latest);
                if (login) {
                    using Action = LoginVisibility::Action;
                    const auto action = login->decoded(frame.seq, usable);
                    if (action != Action::draw) {
                        if (action == Action::stop) link->stop(blankLogin);
                        if (action == Action::startDeadline) {
                            blankToken = frame.seq;
                            blankDeadline = nowUS() + 3'000'000;
                        }
                        return;
                    }
                    blankToken = 0;
                }
                latest.emplace(Image{stamp.timing, std::move(frame)});
                drawable.notify_one();
            }
            if (replaced) metrics.skip();
        };
        {
            std::unique_lock lock(mutex);
            readable.wait(lock, [&] { return handshake || !link->alive(); });
        }
        uint64_t pulse = nowUS() + 200'000;
        while (link->alive()) {
            const uint64_t now = nowUS();
            if (blankToken && now >= blankDeadline) {
                std::lock_guard lock(mutex);
                if (login->expire(blankToken)) return blankLogin;
                blankToken = 0;
            }
            if (now >= pulse) {
                if (!heartbeat()) return ioError;
                pulse = now + metrics.heartbeatMs() * 1000ULL;
            }
            AccessUnit unit;
            {
                std::unique_lock lock(mutex);
                const auto wake = blankToken ? (std::min)(pulse, blankDeadline) : pulse;
                const auto wait = std::chrono::microseconds(inflight.empty() ? wake - now :
                                                          (std::min)(wake - now, uint64_t{5000}));
                readable.wait_for(lock, wait, [&] { return !units.empty() || !link->alive(); });
                if (!link->alive()) break;
                if (!units.empty()) {
                    unit = std::move(units.front());
                    units.pop_front();
                    writable.notify_one();
                }
            }
            if (unit.stamp.seq) {
                if (inflight.size() >= 16) return noDecoder;
                if (recovery) still.received(unit.stamp.seq);
                if (!link->send({.kind = ack, .seq = unit.stamp.seq})) return ioError;
                unit.stamp.admitted = nowUS();
                metrics.ackSent(unit.stamp.timing.received, unit.stamp.admitted);
                inflight.push_back(unit.stamp);
                if (!backend.submit(unit.bytes, unit.stamp.seq, unit.key, decoded)) return noDecoder;
            } else if (!inflight.empty()) {
                if (!backend.poll(decoded)) return noDecoder;
                if (recovery && !inflight.empty()) {
                    const auto &last = inflight.back();
                    const auto at = nowUS();
                    if (at - last.admitted >= 180'000) still.finished(last.seq, false, at);
                }
            }
            if (!valid) return noDecoder;
        }
        return stopped;
    }

    template<class Decoder>
    int run(ID3D11Device *device, Decoder &backend) {
        std::thread renderer([this, device] {
            try { shutdown(render(device)); }
            catch (...) { shutdown(noRenderer); }
        });
        int result = noDecoder;
        try { result = pump(backend); } catch (...) {}
        shutdown(result);
        renderer.join();
        // The render thread and this last slot own all possible leases.
        // Drop them before the decoder releases its pool and COM objects.
        latest.reset();
        return result;
    }

    int decode() {
        Apartment com;
        if (!com.ok) return noDecoder;
        MediaFoundation mf;
        ComPtr<ID3D11Device> softwareDevice;
        DecoderMfWin software;
        for (const auto &adapter : adapters(surface.handle())) {
            if (!link->alive()) return stopped;
            auto device = makeDevice(adapter.Get());
            if (!device) continue;
            DecoderMfWin mft;
            if (allowMf && mf.ok && mft.open(device.Get(), link->format)) {
                // hardware() is verified from the first output texture.
                if (mft.d3dConfigured()) return run(device.Get(), mft);
                if (!softwareDevice) softwareDevice = device;
                mft.close();
            }
            DXGI_ADAPTER_DESC1 desc{};
            if (allowNv && SUCCEEDED(adapter->GetDesc1(&desc)) && desc.VendorId == 0x10de) {
                DecoderNvWin nv;
                if (nv.open(device.Get(), link->format)) return run(device.Get(), nv);
            }
        }
        if (softwareDevice && software.open(softwareDevice.Get(), link->format))
            return run(softwareDevice.Get(), software);
        return noDecoder;
    }
};

ViewerWin::ViewerWin(LinkWin link) : state_(std::make_unique<State>(std::move(link))) {}
ViewerWin::~ViewerWin() { stop(); }

bool ViewerWin::open(uint64_t parent) {
    const auto &fmt = state_->link->format;
    return !state_->started && state_->surface.open(parent, fmt.width, fmt.height);
}

bool ViewerWin::loginVisible() const { return state_->visible(false); }
bool ViewerWin::loginCanControl() const { return state_->visible(true); }
bool ViewerWin::loginLayoutPending() const { return state_->visible(true, true); }

#ifdef UR_VIEWER_PRESENT_TEST
bool ViewerWin::openOffscreen(const std::string &backend, Verify verify) {
    if (!verify || state_->started || state_->surface.handle() ||
        (backend != "auto" && backend != "mf" && backend != "nv")) return false;
    state_->verify = std::move(verify);
    state_->allowMf = backend != "nv";
    state_->allowNv = backend != "mf";
    return true;
}
#endif

void ViewerWin::enableStillRecovery() {
    if (!state_->started && !state_->login) state_->recovery = true;
}

bool ViewerWin::enableAudio() {
    if (state_->started || state_->login) return false;
    state_->withAudio = true;
    return true;
}

bool ViewerWin::enableHdr() {
    if (state_->started || state_->login || !state_->link->format.hevc) return false;
    state_->link->format.hdr = true;
    return true;
}

bool ViewerWin::setAudio(bool enabled, float volume) {
    if (!state_->withAudio || !state_->link->alive() || !std::isfinite(volume)) return false;
    state_->sound.setVolume(std::clamp(volume, 0.0f, 1.0f));
    state_->sound.setMuted(!enabled);
    return true;
}

void ViewerWin::start() {
    auto &s = *state_;
    if (s.started || !s.link->alive()) return;
    s.started = true;
    try {
#ifdef UR_VIEWER_PRESENT_TEST
        if (!s.verify)
#endif
        if (s.withAudio) s.sound.start();
        s.reader = std::thread([&s] {
            try { s.shutdown(s.receive()); }
            catch (...) { s.shutdown(ioError); }
        });
        s.decoder = std::thread([&s] {
            try { s.shutdown(s.decode()); }
            catch (...) { s.shutdown(noDecoder); }
        });
    } catch (...) { s.shutdown(ioError); }
}

void ViewerWin::stop() {
    auto &s = *state_;
    s.shutdown(stopped);
    if (s.reader.joinable()) s.reader.join();
    ViewerSurfaceWin::joinWorker(s.decoder);
    s.sound.stop();
    s.surface.close();
}

void ViewerWin::layout(double x, double y, double w, double h, double hx, double hy,
                       double hw, double hh, double cx, double cy, double cw, double ch) {
    if (state_->login && (y < 40 || hx || hy || hw || hh || cx || cy || cw || ch)) return;
    state_->surface.layout(x, y, w, h, hx, hy, hw, hh, cx, cy, cw, ch);
    state_->drawable.notify_one();
}

void ViewerWin::sync(bool enabled) {
    if (state_->login) return;
    state_->displaySync.store(enabled, std::memory_order_relaxed);
    state_->metrics.setDisplaySync(enabled);
}

uint32_t ViewerWin::input() {
    return !state_->login && state_->link->status() == running ? state_->metrics.input() : 0;
}

std::string ViewerWin::report() {
    if (state_->login) return {};
    if (!state_->withAudio) return state_->metrics.report();
    const auto now = nowUS();
    const auto audio = state_->sound.sampleMetrics(double(now - state_->lastReport) / 1e6);
    state_->lastReport = now;
    return state_->metrics.report(&audio);
}

} // namespace ur::win
