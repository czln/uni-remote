// Replay synthetic HEVC through the login-only in-memory channel and decoder.
// No OS input, network, audio device, desktop access or pixel readback.
#ifndef UR_VIEWER_PRESENT_TEST
#error "LoginViewerSmoke requires the test-only offscreen presenter"
#endif

#include "ViewerWin.hpp"
#include "TimeWin.hpp"
#include <objbase.h>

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
#include <string>
#include <string_view>
#include <thread>
#include <vector>

namespace {
using namespace ur::win;
using namespace std::chrono_literals;

void require(bool ok, const char *message) {
    if (!ok) throw std::runtime_error(message);
}

int dimension(std::wstring_view value) {
    if (value.empty() || value.size() > 4) return 0;
    int n = 0;
    for (const auto ch : value) {
        if (ch < L'0' || ch > L'9') return 0;
        n = n * 10 + (ch - L'0');
    }
    return n;
}

// Only the initial independent picture from each generated fixture is used.
// Re-numbering these sync frames leaves their reference chains intact.
struct Picture {
    ur::Packet packet{};
    std::vector<uint8_t> bytes;

    explicit Picture(const wchar_t *path) {
        std::ifstream in(std::filesystem::path(path), std::ios::binary);
        require(in.read(reinterpret_cast<char *>(&packet), sizeof(packet)) &&
                packet.validFrame(1, true) && !packet.input, "invalid synthetic keyframe");
        bytes.resize(packet.size);
        require(bool(in.read(reinterpret_cast<char *>(bytes.data()), packet.size)), "truncated fixture");
    }
};

LinkWin openLogin(ur::StreamFormat format) {
    auto link = std::make_shared<ChannelWin>(format, ur::Diagnostics::disabled);
    require(link->openLoginViewer() && !link->openLoginViewer(), "exclusive login channel");
    return link;
}

struct Session {
    std::atomic<uint64_t> presented{0};
    std::atomic<unsigned> draws{0};
    uint64_t sent = 0, ack = 0, ping = 0;
    LinkWin link;
    ViewerWin viewer; // Destroy and join before the callback's counters.

    Session(ur::StreamFormat format, const std::string &backend)
        : link(openLogin(format)), viewer(link) {
        require(viewer.openOffscreen(backend, [this](ID3D11Texture2D *target, uint64_t seq) {
            ++draws;
            if (!target || !seq || seq <= presented.load()) return false;
            presented = seq;
            return true;
        }), "offscreen setup");
        require(!viewer.enableAudio() && !viewer.enableHdr(), "login enabled desktop media");
        viewer.enableStillRecovery(); // Must be inert even when requested explicitly.
        viewer.sync(false);
        isolated();
        viewer.start();
        waitFor("initial ping", [&] { return ping != 0; });
        hidden();
    }

    void isolated() {
        // A synthetic presentation may be inspectable, but it can never
        // prove a focused, interactive login window for real input.
        require(!viewer.loginCanControl(), "headless preview authorized OS input");
        require(!link->stats.enabled() && !link->format.hdr && viewer.report().empty() &&
                viewer.input() == 0 && !viewer.setAudio(true, 0.5f), "desktop feature on login stream");
    }

    void hidden() {
        require(link->status() == ur::waiting && !viewer.loginVisible() && !viewer.loginCanControl() && !draws,
                "visible before a detailed frame");
    }

    void feed(const void *source, size_t length) {
        auto data = static_cast<const uint8_t *>(source);
        const auto deadline = nowUS() + 4'000'000;
        while (length) {
            const int n = static_cast<int>((std::min)(length, size_t{65536}));
            const int used = link->loginReceive(data, n);
            require(nowUS() < deadline && (used == n || used == 0), "receive failure or stalled relay");
            if (!used) { std::this_thread::sleep_for(1ms); continue; }
            data += used;
            length -= static_cast<size_t>(used);
        }
    }

    void send(const Picture &picture) {
        auto header = picture.packet;
        header.seq = ++sent;
        header.display = 0;
        header.capture = header.submit = header.encoded = nowUS();
        // Split a header and the HEVC prefix as TLS reads may do.
        feed(&header, 1);
        feed(reinterpret_cast<const uint8_t *>(&header) + 1, sizeof(header) - 1);
        feed(picture.bytes.data(), 3);
        feed(picture.bytes.data() + 3, picture.bytes.size() - 3);
    }

    void feedback() {
        std::array<uint8_t, 8 * sizeof(ur::Packet)> bytes{};
        const int count = link->loginFeedback(bytes.data(), static_cast<int>(bytes.size()));
        require(count >= 0 && static_cast<size_t>(count) <= bytes.size() &&
                count % static_cast<int>(sizeof(ur::Packet)) == 0, "invalid feedback size");
        for (size_t i = 0; i < static_cast<size_t>(count); i += sizeof(ur::Packet)) {
            ur::Packet packet{};
            std::memcpy(&packet, bytes.data() + i, sizeof(packet));
            const ur::Packet expected{.kind = packet.kind, .seq = packet.seq};
            require(packet.seq && !std::memcmp(&packet, &expected, sizeof(packet)),
                    "nonzero login feedback padding");
            if (packet.kind == ur::ack) {
                require(packet.seq == ack + 1 && packet.seq <= sent, "unexpected ACK");
                ack = packet.seq;
            } else {
                require(packet.kind == ur::ping && packet.seq > ping, "unexpected login feedback");
                ping = packet.seq;
                const ur::Packet pong{.kind = ur::pong, .seq = ping, .display = nowUS(), .capture = nowUS()};
                feed(&pong, sizeof(pong));
            }
        }
    }

    template<class Done>
    void waitFor(const char *what, Done done) {
        const auto deadline = nowUS() + 7'000'000;
        for (;;) {
            require(link->alive() && nowUS() < deadline, what);
            feedback();
            if (done()) return;
            std::this_thread::sleep_for(2ms);
        }
    }

    void preview(const Picture &picture) {
        send(picture);
        waitFor("visible login frame", [&] {
            return ack == sent && presented == sent && link->status() == ur::running && viewer.loginVisible();
        });
        const auto previous = ping;
        waitFor("static preview heartbeat", [&] { return previous != ping; });
        require(draws == 1 && viewer.loginVisible(), "duplicate or lost static preview");
        isolated();
    }

    void finish(int expected, unsigned expectedDraws) {
        if (expected != ur::stopped) {
            const auto deadline = nowUS() + 6'000'000;
            while (link->alive() && nowUS() < deadline) std::this_thread::sleep_for(2ms);
            require(link->status() == expected && !viewer.loginVisible() && !viewer.loginCanControl(),
                    "wrong terminal status or stale visibility");
        }
        const auto start = nowUS();
        viewer.stop();
        viewer.stop();
        require(nowUS() - start < 5'000'000 && link->status() == expected && !viewer.loginVisible() &&
                draws == expectedDraws, "shutdown, stale visibility or invalid presentation");
        std::array<uint8_t, sizeof(ur::Packet)> bytes{};
        require(link->loginReceive(bytes.data(), 1) < 0 &&
                link->loginFeedback(bytes.data(), static_cast<int>(bytes.size())) < 0, "relay remained open");
        isolated();
    }
};

void run(const Picture &detail, const Picture &blank, ur::StreamFormat format,
         const std::string &backend, std::atomic<const char *> &stage) {
    stage = "format isolation";
    require(!ChannelWin(format).openLoginViewer(), "desktop channel accepted login relay");
    auto invalid = format;
    invalid.hdr = true;
    require(!ChannelWin(invalid, ur::Diagnostics::disabled).openLoginViewer(), "HDR login channel");
    invalid = format;
    invalid.fps = 60;
    require(!ChannelWin(invalid, ur::Diagnostics::disabled).openLoginViewer(), "60 FPS login channel");
    stage = "first detail then blank";
    {
        Session s(format, backend);
        s.preview(detail);
        s.send(blank);
        s.finish(ur::blankLogin, 1);
    }
    stage = "initial blank then detail";
    {
        Session s(format, backend);
        s.send(blank);
        const auto previous = s.ping;
        s.waitFor("initial blank ACK and heartbeat", [&] { return s.ack == 1 && previous != s.ping; });
        s.hidden();
        s.preview(detail);
        s.finish(ur::stopped, 1);
    }
    stage = "sole blank expires";
    {
        Session s(format, backend);
        s.send(blank);
        s.waitFor("blank admission", [&] { return s.ack == 1; });
        s.hidden();
        s.finish(ur::blankLogin, 0);
    }
    stage = "forbidden audio";
    {
        Session s(format, backend);
        const ur::Packet pcm{.kind = ur::audio, .seq = 1, .capture = 1, .encoded = 1,
                             .sets = {ur::audioSampleRate, ur::audioChannels, ur::audioCodecPcm16},
                             .size = ur::audioFrameBytes};
        require(pcm.validAudio(), "invalid PCM test header");
        s.feed(&pcm, sizeof(pcm)); // Reject before waiting for a body.
        s.finish(ur::badMessage, 0);
    }
    stage = "forbidden desktop timing marker";
    {
        Session s(format, backend);
        auto marked = detail.packet;
        marked.input = 1;
        s.feed(&marked, sizeof(marked));
        s.finish(ur::badMessage, 0);
    }
    stage = "cancel during incomplete access unit";
    {
        Session s(format, backend);
        s.feed(&detail.packet, sizeof(detail.packet));
        s.feed(detail.bytes.data(), 1);
        s.finish(ur::stopped, 0);
    }
}
} // namespace

int wmain(int argc, wchar_t **argv) {
    const bool valid = argc == 5 || argc == 6;
    const int w = valid ? dimension(argv[3]) : 0;
    const int h = valid ? dimension(argv[4]) : 0;
    const std::wstring_view backend = argc == 6 ? argv[5] : L"auto";
    if (w < 16 || w > 1920 || h < 16 || h > 1080 || ((w | h) & 1) ||
        (backend != L"auto" && backend != L"mf" && backend != L"nv")) {
        std::fprintf(stderr, "Usage: LoginViewerSmoke <detail.urv> <blank.urv> <width> <height> [auto|mf|nv]\n");
        return 2;
    }
    std::atomic<const char *> stage{"setup"};
    const auto deadline = nowUS() + 75'000'000;
    std::jthread watchdog([&](std::stop_token stop) {
        while (!stop.stop_requested()) {
            if (nowUS() >= deadline) {
                std::fprintf(stderr, "LoginViewerSmoke timed out during %s\n", stage.load());
                std::_Exit(1);
            }
            std::this_thread::sleep_for(50ms);
        }
    });
    try {
        require(SUCCEEDED(CoInitializeEx(nullptr, COINIT_MULTITHREADED)), "initialize COM");
        struct ComScope { ~ComScope() { CoUninitialize(); } } com;
        run(Picture(argv[1]), Picture(argv[2]), {w, h, 30, 40000, true, false},
            std::string(backend.begin(), backend.end()), stage);
        std::printf("PASS login viewer %ls %dx%d, visibility, blank transitions, isolation and shutdown\n",
                    backend.data(), w, h);
        return 0;
    } catch (const std::exception &error) {
        std::fprintf(stderr, "LoginViewerSmoke failed during %s: %s\n", stage.load(), error.what());
        return 1;
    }
}
