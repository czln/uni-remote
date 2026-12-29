// Replay a generated HEVC fixture through both real TLS endpoints and the
// offscreen viewer. No desktop capture, window, audio device or OS input.
#if !defined(UR_DIRECT_TLS_TEST) || !defined(UR_VIEWER_PRESENT_TEST)
#error "ViewerSmoke requires test-only loopback TLS and offscreen presentation"
#endif

#include <winsock2.h>
#include <windows.h>
#include <objbase.h>
#include "TestIdentity.hpp"
#include "ChannelWin.hpp"
#include "TimeWin.hpp"
#include "ViewerWin.hpp"

#include <d3d11.h>
#include <wrl/client.h>
#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <memory>
#include <stdexcept>
#include <stop_token>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

namespace {
using namespace std::chrono_literals;
using namespace ur::win;
using Microsoft::WRL::ComPtr;

void require(bool ok, const char *reason) {
    if (!ok) throw std::runtime_error(reason);
}

int number(std::wstring_view text) {
    if (text.empty() || text.size() > 5) return 0;
    int n = 0;
    for (wchar_t c : text) {
        if (c < L'0' || c > L'9') return 0;
        n = n * 10 + (c - L'0');
    }
    return n;
}

struct Loopback {
    test::TestIdentity server, client;
    std::array<uint8_t, 32> proof{};

    ur::DirectTlsConfig config(const test::TestIdentity &own,
                               const test::TestIdentity &peer, uint16_t port) const {
        ur::DirectTlsConfig cfg{};
        cfg.allowLoopback = true;
        cfg.localIPv4 = cfg.remoteIPv4 = 0x7f000001u;
        cfg.port = port;
        cfg.certDer = own.certDer.data();
        cfg.certLen = static_cast<uint32_t>(own.certDer.size());
        cfg.rawKey = own.rawKey.data();
        cfg.rawKeyLen = static_cast<uint32_t>(own.rawKey.size());
        cfg.peerPin = peer.pin.data();
        cfg.proof = proof.data();
        return cfg;
    }

    Loopback() {
        require(test::generateSelfSignedP256("fixture-host", server) &&
                test::generateSelfSignedP256("fixture-viewer", client) &&
                RAND_bytes(proof.data(), static_cast<int>(proof.size())) == 1, "TLS test identities");
    }

    uint16_t listen(ChannelWin &host) const {
        uint16_t port = 0;
        require(host.openDirectHost(config(server, client, 0), &port) && port >= 1024, "listen on loopback");
        return port;
    }

    void open(ChannelWin &host, ChannelWin &viewer) const {
        const auto port = listen(host);
        require(viewer.openDirectViewer(config(client, server, port)), "connect to loopback");
    }

    void connect(ChannelWin &host, ChannelWin &viewer) const {
        open(host, viewer);
        require(host.waitHandshake(8000) && viewer.waitHandshake(8000), "mutual TLS handshake and proof");
    }
};

constexpr ur::StreamFormat testFormat{1280, 720, 60, 60000, true, false};

// Exercise stop() while another owner is waiting in the public channel API.
void cancelWait(ChannelWin &link, bool handshake) {
    std::atomic<bool> entered{};
    bool result = true;
    std::jthread worker([&] {
        ur::Packet p{};
        entered = true;
        result = handshake ? link.waitHandshake(8000) : link.header(p);
    });
    while (!entered) std::this_thread::yield();
    std::this_thread::sleep_for(2ms);
    const auto at = nowUS();
    link.stop();
    worker.join();
    require(!result && link.status() == ur::stopped && nowUS() - at < 2'000'000,
            "stop did not promptly interrupt channel wait");
}

void cancelTests(const Loopback &tls, std::atomic<const char *> &stage) {
    stage = "pending accept";
    {
        ChannelWin host(testFormat);
        tls.listen(host);
        cancelWait(host, true);
    }
    stage = "connect and handshake";
    unsigned pending[2]{};
    for (unsigned i = 0; i < 32; ++i) {
        ChannelWin host(testFormat), viewer(testFormat);
        tls.open(host, viewer);
        // Alternate immediate cancellation with sub-millisecond offsets.
        // Windows Sleep(1) can easily outlast an entire loopback handshake.
        const auto until = nowUS() + ((i / 2) % 8) * 100;
        while (nowUS() < until) std::this_thread::yield();
        auto &first = (i & 1) ? host : viewer;
        auto &second = (i & 1) ? viewer : host;
        if (!first.waitHandshake(0)) ++pending[i & 1];
        first.stop();
        second.stop();
        require(host.status() == ur::stopped && viewer.status() == ur::stopped &&
                !host.waitHandshake(0) && !viewer.waitHandshake(0), "cancel during handshake");
        // Destroy both owners here. DirectTls joins its I/O worker on release.
    }
    require(pending[0] && pending[1], "no in-flight TLS cancellation observed");
    stage = "final proof and release";
    for (unsigned i = 0; i < 48; ++i) {
        ChannelWin host(testFormat), viewer(testFormat);
        tls.open(host, viewer);
        // The client just wrote its last proof. Do not wait for the server
        // to publish handshakeComplete before cancelling its I/O worker.
        require(viewer.waitHandshake(8000), "client final proof");
        host.stop();
        viewer.stop();
        require(!host.alive() && !viewer.alive(), "cancel at final proof");
    }
    stage = "blocked media reads";
    for (bool hostFirst : {false, true}) {
        ChannelWin host(testFormat), viewer(testFormat);
        tls.connect(host, viewer);
        cancelWait(hostFirst ? host : viewer, false);
        host.stop();
        viewer.stop();
        require(host.status() == ur::stopped && viewer.status() == ur::stopped, "cancel after handshake");
    }
    std::printf("PASS TLS cancel accept=1 opening=32 (in-flight viewer=%u host=%u) proof=48 reads=2\n",
                pending[0], pending[1]);
}

void invalidTests(const Loopback &tls, std::atomic<const char *> &stage) {
    const std::array<uint8_t, ur::audioFrameBytes> zeros{};
    auto reject = [&](const char *name, ur::Packet packet) {
        stage = name;
        ChannelWin host(testFormat);
        auto link = std::make_shared<ChannelWin>(testFormat);
        tls.connect(host, *link);
        std::atomic<bool> rendered{};
        ViewerWin viewer(link);
        require(viewer.openOffscreen("auto", [&](ID3D11Texture2D *, uint64_t) {
            rendered = true;
            return false;
        }), "open negative-test viewer");
        // Queue the message before starting the reader. Audio stays disabled.
        require(packet.size <= zeros.size() && host.send(packet, zeros.data()), "send negative fixture");
        viewer.start();
        const auto deadline = nowUS() + 4'000'000;
        while (link->alive() && nowUS() < deadline) std::this_thread::sleep_for(2ms);
        const int result = link->status();
        viewer.stop();
        host.stop();
        if (result != ur::badMessage || rendered || link->status() != result) {
            std::fprintf(stderr, "%s status=%d after stop=%d rendered=%d\n",
                         name, result, link->status(), int(rendered.load()));
            throw std::runtime_error("invalid packet was not rejected as badMessage");
        }
        std::printf("PASS TLS rejection %s\n", name);
    };
    reject("bad magic", {.magic = 0, .kind = ur::pong});
    reject("unexpected ACK", {.kind = ur::ack, .seq = 1});
    ur::Packet pcm{.kind = ur::audio, .seq = 1, .capture = 1, .encoded = 1,
                   .sets = {ur::audioSampleRate, ur::audioChannels, ur::audioCodecPcm16},
                   .size = ur::audioFrameBytes};
    require(pcm.validAudio(), "valid PCM fixture");
    reject("unnegotiated PCM", pcm);
    --pcm.size;
    require(!pcm.validAudio(), "misaligned PCM fixture");
    reject("misaligned PCM", pcm);
    // A valid frame envelope must still fail the HEVC payload parser.
    const ur::Packet video{.kind = ur::video, .seq = 1, .capture = 1, .submit = 1, .encoded = 1,
                           .sets = {3, 3, 3}, .size = 14};
    require(video.validFrame(1, true), "valid video envelope");
    reject("malformed HEVC", video);
}

int standalone(bool cancel) {
    std::atomic<const char *> stage{"setup"};
    const auto deadline = nowUS() + 45'000'000;
    std::jthread watchdog([&](std::stop_token stop) {
        while (!stop.stop_requested()) {
            if (nowUS() > deadline) {
                std::fprintf(stderr, "ViewerSmoke timeout after 45s during %s\n", stage.load());
                std::_Exit(1);
            }
            std::this_thread::sleep_for(100ms);
        }
    });
    try {
        if (cancel) {
            cancelTests(Loopback{}, stage);
        } else {
            require(SUCCEEDED(CoInitializeEx(nullptr, COINIT_MULTITHREADED)), "initialize COM");
            struct ComScope { ~ComScope() { CoUninitialize(); } } com;
            invalidTests(Loopback{}, stage);
        }
        return 0;
    } catch (const std::exception &error) {
        std::fprintf(stderr, "ViewerSmoke failed during %s: %s\n", stage.load(), error.what());
        return 1;
    }
}

bool verifyPixels(ID3D11Texture2D *target, uint64_t seq, const ur::StreamFormat &fmt) {
    if (!target) return false;
    D3D11_TEXTURE2D_DESC desc{};
    target->GetDesc(&desc);
    if (desc.Width != static_cast<UINT>(fmt.width) || desc.Height != static_cast<UINT>(fmt.height) ||
        desc.Format != (fmt.hdr ? DXGI_FORMAT_R10G10B10A2_UNORM : DXGI_FORMAT_B8G8R8A8_UNORM)) {
        std::fprintf(stderr, "frame %llu unexpected target %ux%u format %d\n",
                     seq, desc.Width, desc.Height, static_cast<int>(desc.Format));
        return false;
    }

    // Match the fixed panels and moving stripe of GenerateMac/GenerateWin.
    // Only the first and final images incur a GPU fence and four-pixel readback.
    const UINT w = desc.Width, y = desc.Height / 2;
    const UINT left = (w / 4u) & ~1u, right = w - left;
    const UINT bar = std::max(2u, (w / 16u) & ~1u);
    const UINT slots = (right - left - bar) / 2u + 1u;
    const UINT x = left + 2u * ((static_cast<UINT>(seq - 1) % 24u) * slots / 24u);
    const UINT columns[] = {w / 8u, 7u * w / 8u, x + bar / 2u,
                            x + bar / 2u < w / 2u ? right - bar / 2u : left + bar / 2u};
    ComPtr<ID3D11Device> device;
    ComPtr<ID3D11DeviceContext> context;
    target->GetDevice(&device);
    device->GetImmediateContext(&context);
    desc.Width = 4;
    desc.Height = 1;
    desc.Usage = D3D11_USAGE_STAGING;
    desc.BindFlags = desc.MiscFlags = 0;
    desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    ComPtr<ID3D11Texture2D> staging;
    HRESULT hr = device->CreateTexture2D(&desc, nullptr, &staging);
    if (FAILED(hr)) {
        std::fprintf(stderr, "staging texture HRESULT %08lx\n", static_cast<unsigned long>(hr));
        return false;
    }
    for (UINT i = 0; i < 4; ++i) {
        const D3D11_BOX box{columns[i], y, 0, columns[i] + 1, y + 1, 1};
        context->CopySubresourceRegion(staging.Get(), 0, i, 0, 0, target, 0, &box);
    }
    D3D11_MAPPED_SUBRESOURCE mapped{};
    hr = context->Map(staging.Get(), 0, D3D11_MAP_READ, 0, &mapped);
    if (FAILED(hr)) {
        std::fprintf(stderr, "GPU readback HRESULT %08lx\n", static_cast<unsigned long>(hr));
        return false;
    }
    uint32_t pixels[4]{};
    std::memcpy(pixels, mapped.pData, sizeof(pixels));
    context->Unmap(staging.Get(), 0);

    // Uncompressed 8-bit reference grays after video-range expansion or
    // ST.2084 -> SDR mapping. Allow for quantization by either host encoder.
    constexpr int sdr[] = {19, 226, 191, 102}, hdr[] = {2, 249, 197, 88};
    const unsigned bits = fmt.hdr ? 10u : 8u;
    const unsigned mask = (1u << bits) - 1u;
    for (unsigned i = 0; i < 4; ++i) {
        const int ref = fmt.hdr ? hdr[i] : sdr[i];
        bool ok = (pixels[i] >> (bits * 3)) == (fmt.hdr ? 3u : 255u);
        for (unsigned c = 0; c < 3; ++c) {
            const unsigned value = (pixels[i] >> (bits * c)) & mask;
            if (std::abs(static_cast<int>(value * 255u / mask) - ref) > 24) ok = false;
        }
        if (!ok) {
            std::fprintf(stderr, "frame %llu pixel (%u,%u) got 0x%08x expected gray %d/255\n",
                         seq, columns[i], y, pixels[i], ref);
            return false;
        }
    }
    std::printf("frame %llu dark/bright/stripe/background %08x %08x %08x %08x\n",
                seq, pixels[0], pixels[1], pixels[2], pixels[3]);
    return true;
}

struct Progress {
    std::atomic<uint64_t> sent{}, acked{}, pongs{}, confirmed{}, finalSeq{}, presented{}, last{};
    std::atomic<uint64_t> progressAt{nowUS()};

    void feedback(ChannelWin &host) {
        ur::Packet p{};
        while (host.header(p)) {
            if (p.kind == ur::ack && p.seq == acked + 1 && p.seq <= sent &&
                !p.display && !p.capture && !p.submit && !p.encoded && !p.input) {
                acked = p.seq;
            } else if (p.kind == ur::ping && p.seq && p.display == ur::stillTag &&
                       !p.capture && !p.input && !p.encoded &&
                       (!p.submit || (p.submit > confirmed && p.submit <= sent))) {
                if (!host.send({.kind = ur::pong, .seq = p.seq, .display = nowUS()})) return;
                if (p.submit) confirmed = p.submit;
                ++pongs;
            } else {
                std::fprintf(stderr, "unexpected control kind=%u seq=%llu submit=%llu encoded=%llu\n",
                             static_cast<unsigned>(p.kind), p.seq, p.submit, p.encoded);
                host.stop(ur::badMessage);
                return;
            }
        }
    }

    bool verify(ID3D11Texture2D *target, uint64_t seq, const ur::StreamFormat &fmt) {
        if (seq <= last || seq > sent) {
            std::fprintf(stderr, "unexpected presentation seq=%llu after %llu\n", seq, last.load());
            return false;
        }
        if ((seq == 1 || seq == finalSeq) && !verifyPixels(target, seq, fmt)) return false;
        ++presented;
        last = seq;
        return true;
    }

    void print() const {
        std::fprintf(stderr, "sent=%llu ack=%llu pong=%llu confirmed=%llu presented=%llu last=%llu\n",
                     sent.load(), acked.load(), pongs.load(), confirmed.load(), presented.load(), last.load());
    }
};

// The native metrics report is a flat JSON object with unquoted numeric and boolean fields.
std::string field(const std::string &report, const char *name) {
    const std::string key = std::string("\"") + name + "\":";
    const auto pos = report.find(key);
    require(pos != std::string::npos, "missing viewer report field");
    const auto begin = pos + key.size();
    return report.substr(begin, report.find_first_of(",}", begin) - begin);
}

void replay(std::ifstream &file, const ur::StreamFormat &fmt, const std::string &backend) {
    Progress p;
    // A blocked driver or teardown must also time out, even when the caller
    // cannot make progress to check a normal frame deadline.
    std::jthread watchdog([&](std::stop_token stop) {
        while (!stop.stop_requested()) {
            if (nowUS() > p.progressAt + 25'000'000) {
                std::fprintf(stderr, "ViewerSmoke stalled for 25s\n");
                p.print();
                std::_Exit(1);
            }
            std::this_thread::sleep_for(100ms);
        }
    });
    Loopback tls;
    ChannelWin host(fmt);
    auto link = std::make_shared<ChannelWin>(fmt);
    tls.connect(host, *link);
    ViewerWin viewer(link);
    require(viewer.openOffscreen(backend, [&](ID3D11Texture2D *target, uint64_t seq) {
        return p.verify(target, seq, fmt);
    }), "open offscreen viewer");
    viewer.enableStillRecovery();
    std::jthread feedback([&](std::stop_token stop) {
        std::stop_callback unblock(stop, [&] { host.stop(); });
        p.feedback(host);
    });

    auto wait = [&](const char *what, auto done) {
        const auto deadline = nowUS() + 8'000'000;
        for (;;) {
            require(host.alive() && link->alive() && nowUS() < deadline, what);
            if (done()) return;
            std::this_thread::sleep_for(2ms);
        }
    };
    try {
        viewer.start();
        wait("initial still capability ping", [&] { return p.pongs > 0; });
        require(link->status() == ur::waiting, "viewer ready before first image");
        std::vector<uint8_t> bytes;
        auto next = std::chrono::steady_clock::now();
        for (uint64_t seq = 1; ; ++seq) {
            ur::Packet frame{};
            require(seq <= 36000 && file.read(reinterpret_cast<char *>(&frame), sizeof(frame)) &&
                    frame.validFrame(seq, true), "invalid fixture header or sequence");
            bytes.resize(frame.size);
            require(bool(file.read(reinterpret_cast<char *>(bytes.data()), frame.size)), "truncated frame");
            const bool final = file.peek() == std::ifstream::traits_type::eof();
            require(!file.bad(), "fixture read error");
            if (final) p.finalSeq = seq;
            if (seq > 1) {
                next += std::chrono::microseconds(1'000'000 / fmt.fps);
                std::this_thread::sleep_until(next);
                wait("ACK window", [&] { return seq <= p.acked + 3; });
            }
            // The marker is a timing ordinal. No keyboard or pointer data is generated.
            frame.input = (final && seq > 1) ? viewer.input() : 0;
            require(!final || seq == 1 || frame.input, "viewer input timing ordinal");
            frame.display = 0;
            frame.capture = frame.submit = frame.encoded = nowUS();
            p.progressAt = frame.capture;
            p.sent = seq;
            require(host.send(frame, bytes.data()), "send fixture packet");
            if (seq == 1) {
                // Do not let a second input hide a decoder buffering the first frame.
                wait("single-frame ACK, presentation and still feedback", [&] {
                    return p.acked == 1 && p.last == 1 && p.confirmed == 1 && link->status() == ur::running;
                });
                viewer.sync(false);
                const auto first = viewer.report();
                require(p.presented == 1 && field(first, "frames") == "1" &&
                        field(first, "displaySync") == "false", "first image or sync off");
                viewer.sync(true);
                next = std::chrono::steady_clock::now();
            }
            if (final) break;
        }
        wait("final ACK, presentation and still feedback", [&] {
            return p.acked == p.finalSeq && p.last == p.finalSeq && p.confirmed == p.finalSeq;
        });
        const auto count = p.presented.load(), pongs = p.pongs.load();
        wait("continued heartbeat over static image", [&] { return p.pongs > pongs; });
        const auto report = viewer.report();
        std::printf("viewer %s\n", report.c_str());
        require(host.alive() && link->status() == ur::running, "premature disconnect");
        require(p.presented == count && field(report, "frames") == std::to_string(count),
                "duplicate or uncounted static presentation");
        require(field(report, "displaySync") == "true", "sync on");
        const auto samples = field(report, "rttSamples");
        require(!samples.empty() && samples.front() != '0' &&
                samples.find_first_not_of("0123456789") == std::string::npos, "viewer did not process pong");
        if (p.sent > 1) require(field(report, "inputMatched10s") == "1", "echoed timing ordinal");
    } catch (const std::exception &error) {
        std::fprintf(stderr, "%s host=%d viewer=%d report=%s\n",
                     error.what(), host.status(), link->status(), viewer.report().c_str());
        p.print();
        viewer.stop();
        throw;
    }

    const uint64_t stopping = nowUS();
    viewer.stop();
    host.stop();
    feedback.join();
    const auto elapsed = nowUS() - stopping;
    require(link->status() == ur::stopped && !host.alive() && elapsed < 5'000'000, "stop and join");
    std::printf("PASS %s %dx%d %d fps %s sent=%llu ACK=%llu pong=%llu presented=%llu stop=%llu us\n",
                backend.c_str(), fmt.width, fmt.height, fmt.fps, fmt.hdr ? "HDR" : "SDR",
                p.sent.load(), p.acked.load(), p.pongs.load(), p.presented.load(), elapsed);
}

} // namespace

int wmain(int argc, wchar_t **argv) {
    if (argc == 2 && std::wstring_view(argv[1]) == L"--cancel") return standalone(true);
    if (argc == 2 && std::wstring_view(argv[1]) == L"--invalid") return standalone(false);
    const bool args = argc == 6 || argc == 7;
    const int w = args ? number(argv[2]) : 0, h = args ? number(argv[3]) : 0;
    const int fps = args ? number(argv[4]) : 0;
    const std::wstring_view mode = args ? argv[5] : L"";
    const std::wstring_view backend = argc == 7 ? argv[6] : L"auto";
    if (w < 16 || w > 3840 || h < 16 || h > 2160 || ((w | h) & 1) ||
        (fps != 30 && fps != 60 && fps != 120) || (mode != L"sdr" && mode != L"hdr") ||
        (backend != L"auto" && backend != L"mf" && backend != L"nv")) {
        std::fprintf(stderr, "Usage: ViewerSmoke <path> <width> <height> <fps> <sdr|hdr> [auto|mf|nv]\n"
                             "       ViewerSmoke --cancel | --invalid\n");
        return 2;
    }
    try {
        std::ifstream file(std::filesystem::path(argv[1]), std::ios::binary);
        require(file.is_open(), "open HEVC fixture");
        require(SUCCEEDED(CoInitializeEx(nullptr, COINIT_MULTITHREADED)), "initialize COM");
        struct ComScope { ~ComScope() { CoUninitialize(); } } com;
        replay(file, {w, h, fps, 60000, true, mode == L"hdr"},
               backend == L"nv" ? "nv" : backend == L"mf" ? "mf" : "auto");
        return 0;
    } catch (const std::exception &error) {
        std::fprintf(stderr, "ViewerSmoke failed %dx%d %d fps %ls %ls: %s\n",
                     w, h, fps, mode.data(), backend.data(), error.what());
        return 1;
    }
}
