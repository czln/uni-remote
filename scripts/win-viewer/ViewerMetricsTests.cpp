// CPU-only tests. Link with native/win/ViewerMetricsWin.cpp using C++20.
// --json emits representative reports for the JS schema and export tests.
#include "ViewerMetricsWin.hpp"

#include <atomic>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <stdexcept>
#include <string_view>
#include <thread>

namespace {
using namespace ur;
using ur::win::ViewerMetricsWin;

constexpr StreamFormat format{1920, 1080, 120, 60000, true};
std::atomic<uint64_t> timeUs{100'000'000};
uint64_t now() noexcept { return timeUs.load(); }
bool emit = false;

void check(bool condition) {
    if (!condition) throw std::runtime_error("viewer metrics check failed");
}

std::string report(ViewerMetricsWin &m, const ViewerAudioMetrics *audio = nullptr) {
    auto json = m.report(audio);
    check(!json.empty() && json.size() < 4096 && json.front() == '{' && json.back() == '}');
    if (emit) std::puts(json.c_str());
    return json;
}

std::string_view value(const std::string &json, const char *key) {
    const auto prefix = std::string("\"") + key + "\":";
    const auto begin = json.find(prefix);
    if (begin == std::string::npos) throw std::runtime_error(std::string("missing metric ") + key);
    const auto start = begin + prefix.size();
    check(json.find(prefix, start) == std::string::npos);
    return std::string_view(json).substr(start, json.find_first_of(",}", start) - start);
}

void expect(const std::string &json, const char *key, double expected) {
    const auto field = value(json, key);
    char *end = nullptr;
    const auto number = std::strtod(field.data(), &end);
    if (end != field.data() + field.size() || !std::isfinite(number) || std::abs(number - expected) > .00051)
        throw std::runtime_error(std::string("unexpected ") + key + " in " + json);
}

Packet reply(uint64_t at, uint64_t rttUs, int64_t hostLead = 0) {
    // The host spends 300 us servicing the ping.
    const auto sent = at - rttUs - 300;
    const auto arrived = uint64_t(int64_t(sent + rttUs / 2) + hostLead);
    return Packet{.kind = pong, .seq = sent, .display = arrived, .capture = arrived + 300};
}

void checkFrameMetrics() {
    ViewerMetricsWin m(format, Diagnostics::desktop, now);
    check(m.heartbeatMs() == 500);
    const auto mark = m.input();
    check(mark && m.input() == 0);
    m.pong(reply(now(), 3'000, 25'000), now());
    m.setDisplaySync(false);
    m.setHardwareDecoder(true);
    timeUs += 18'000;
    const auto first = now();
    for (int i = 0; i < 2; ++i) {
        if (i) timeUs += 10'000;
        const auto t = now();
        const auto capture = t + 25'000 - 12'000;
        const auto arrival = t - 4'200;
        const Packet p{.kind = video, .capture = capture, .encoded = t + 25'000 - 5'500, .size = 3500, .input = mark};
        m.receive(p, t - 5'000, arrival);
        m.ackSent(arrival, arrival + 50);
        const Timing timing{capture, arrival, t - 3'100, t - 2'300, mark, 3840, 2160};
        m.decode(timing, t - 5'000);
        m.present(timing, t);
    }
    // Duplicates cannot consume another input, change dimensions or add frames.
    m.present({.drawableWidth = 10, .drawableHeight = 10}, now());
    m.present({}, first);
    m.present({}, UINT64_MAX);
    m.present({}, 0);
    m.present({}, now() - 11'000'000);
    m.skip();
    const ViewerAudioMetrics audio{true, true, 99.2, 14.5, 1, 2};
    auto row = report(m, &audio);
    check(m.heartbeatMs() == 211);
    check(value(row, "codec") == "\"H265\"" && value(row, "transport") == "\"d3d11\"");
    check(value(row, "displaySync") == "false" && value(row, "powerEfficientDecoder") == "true");
    check(value(row, "audioActive") == "true");
    expect(row, "audioRcvPps", 99.2);
    expect(row, "audioBufMs", 14.5);
    expect(row, "audioUnderruns", 1);
    expect(row, "audioOverruns", 2);
    expect(row, "width", 1920);
    expect(row, "height", 1080);
    expect(row, "drawableWidth", 3840);
    expect(row, "drawableHeight", 2160);
    expect(row, "intervalMs", 28);
    expect(row, "receiveFps", 2 / .028);
    expect(row, "fps", 2 / .028);
    expect(row, "presentFps", 2 / .028);
    expect(row, "mbps", 2);
    expect(row, "frames", 2);
    expect(row, "dropped", 1);
    expect(row, "assemblyMs", .8);
    expect(row, "decodeMs", 1.1);
    expect(row, "processingMs", 1.9);
    expect(row, "ackWaitP95Ms", .05);
    expect(row, "presentWaitMs", 3.1);
    expect(row, "renderMs", 2.3);
    expect(row, "transitMs", 1.3);
    expect(row, "transitP95Ms", 1.3);
    expect(row, "ageSamples", 2);
    expect(row, "frameAgeMs", 12);
    expect(row, "frameAgeP95Ms", 12);
    expect(row, "visibleAgeDurationMs", 10);
    expect(row, "visibleAgeP50Ms", 17);
    expect(row, "visibleAgeP95Ms", 21.5);
    expect(row, "visibleAgeP99Ms", 21.9);
    expect(row, "rtt", 3);
    expect(row, "clockBoundMs", 1.5);
    expect(row, "inputSamples", 1);
    expect(row, "inputMatched10s", 1);
    expect(row, "inputFrameMs", 18);
    expect(row, "inputFrameP99Ms", 18);

    timeUs += 1'000'000;
    row = report(m);
    expect(row, "frames", 2);
    expect(row, "dropped", 0);
    expect(row, "lastFrameAgoMs", 1000);
    expect(row, "inputMatched10s", 1);
    for (auto key : {"receiveFps", "fps", "presentFps", "mbps", "ageSamples", "inputSamples"})
        expect(row, key, 0);
    for (auto key : {"frameAgeMs", "visibleAgeP95Ms", "inputFrameMs", "inputFrameP99Ms",
                     "videoRttMaxMs", "ackWaitP95Ms", "renderMs", "freezeMaxMs", "decodeMs"})
        check(value(row, key) == "null");
    check(row.find("\"audioActive\"") == std::string::npos);
    m.present({.capture = UINT64_MAX, .drawableWidth = 16385, .drawableHeight = 10}, now());
    row = report(m);
    check(row.find("\"drawableWidth\"") == std::string::npos);
    check(value(row, "frameAgeMs") == "null");
    expect(row, "freezeMaxMs", 1000);
    expect(row, "presentIntervalSamples", 0);
}

void checkClocks() {
    ViewerMetricsWin m(format, Diagnostics::desktop, now);
    const auto end = now();
    for (const auto &bad : {
        Packet{.kind = pong}, Packet{.kind = ping, .seq = end - 10, .display = 10, .capture = 10},
        Packet{.kind = pong, .seq = end + 1, .display = 1, .capture = 1},
        Packet{.kind = pong, .seq = end - 10, .display = 20, .capture = 10},
        Packet{.kind = pong, .seq = end - 10, .display = 20, .capture = 100},
        Packet{.kind = pong, .seq = end - 10, .display = UINT64_MAX, .capture = UINT64_MAX},
        reply(end, 8'000'001)
    }) m.pong(bad, end);
    auto row = report(m);
    check(value(row, "clockBoundMs") == "null" && value(row, "videoRttMaxMs") == "null");
    expect(row, "rttSamples", 0);
    m.pong(reply(end, 60'000), end);
    row = report(m);
    expect(row, "rtt", 60);
    check(value(row, "clockBoundMs") == "null");
    timeUs += 3'000'000;
    for (unsigned i = 20; i > 0; --i) {
        timeUs += 211'000;
        m.pong(reply(now(), i * 1'000, -16'000), now());
    }
    row = report(m);
    expect(row, "rttSamples", 20);
    expect(row, "rttP50Ms", 10);
    expect(row, "rttP95Ms", 19);
    expect(row, "videoRttMaxMs", 20);
    expect(row, "clockBoundMs", .5);
    timeUs += 2'500'000;
    row = report(m);
    expect(row, "rttSamples", 0);
    check(value(row, "rtt") == "null");
    expect(row, "clockBoundMs", .5);
    m.present({.capture = now() - 28'000}, now());
    expect(report(m), "frameAgeMs", 12);
    timeUs += 3'500'001;
    m.present({.capture = now() - 28'000}, now());
    row = report(m);
    check(value(row, "clockBoundMs") == "null" && value(row, "frameAgeMs") == "null");
    for (unsigned i = 0; i < 100; ++i) {
        timeUs += 1000;
        m.pong(reply(now(), i * 100), now());
    }
    row = report(m);
    expect(row, "rttSamples", 64);
    expect(row, "rttMaxMs", 9.9);
}

void checkHistory() {
    ViewerMetricsWin m(format, Diagnostics::desktop, now);
    m.present({}, now() - 30'000);
    m.present({}, now());
    m.present({}, now() - 20'000);
    auto row = report(m);
    expect(row, "frames", 3);
    expect(row, "presentIntervalSamples", 2);
    expect(row, "freezeMaxMs", 20);
    expect(row, "presentIntervalMs", 10);
    check(value(row, "frameAgeMs") == "null");
    check(m.input() == 1);
    timeUs += 100'000;
    check(m.input() == 2);
    m.present({.input = 2}, now());
    timeUs += 100'000;
    check(m.input() == 3);
    timeUs += 2'000'000;
    row = report(m);
    expect(row, "inputSuperseded10s", 1);
    expect(row, "inputMatched10s", 1);
    expect(row, "inputExpired10s", 1);
    expect(row, "inputSamples", 0);
    timeUs += 11'000'000;
    m.pong(reply(now(), 2'000), now());
    for (int i = 3000; i >= 0; --i) {
        const auto t = now() - uint64_t(i) * 1000;
        m.present({.capture = t - 22'000}, t);
    }
    row = report(m);
    expect(row, "inputMatched10s", 0);
    expect(row, "ageSamples", 2048);
    expect(row, "presentIntervalSamples", 2048);
    expect(row, "visibleAgeDurationMs", 2047);
    expect(row, "visibleAgeP95Ms", 22.95);
    check(value(row, "freezeMaxMs") == "null");
    m.present({}, now() - 2'900'000);
    row = report(m);
    expect(row, "frames", 3005);
    expect(row, "presentFps", 0);
}

void checkConcurrentSampling() {
    ViewerMetricsWin m(format, Diagnostics::desktop, now);
    std::thread inbound([&] {
        for (unsigned i = 0; i < 4000; ++i) {
            m.pong(reply(now(), 1'000), now());
            m.receive(Packet{.kind = video, .size = 512}, now() - 50, now());
        }
    });
    std::thread render([&] {
        for (unsigned i = 0; i < 4000; ++i) {
            timeUs += 1000;
            m.present({.capture = now() - 500, .input = m.input()}, now());
            m.skip();
        }
    });
    unsigned dropped = 0;
    for (int i = 0; i < 20; ++i) dropped += unsigned(std::stoul(std::string(value(report(m), "dropped"))));
    inbound.join();
    render.join();
    auto row = report(m);
    dropped += unsigned(std::stoul(std::string(value(row, "dropped"))));
    check(dropped == 4000);
    expect(row, "frames", 4000);
}
} // namespace

int main(int argc, char **argv) {
    emit = argc == 2 && std::string_view(argv[1]) == "--json";
    ViewerMetricsWin disabled(format, Diagnostics::disabled);
    disabled.pong(reply(now(), 1000), now());
    disabled.present({}, now());
    check(disabled.input() == 0 && disabled.report().empty() && disabled.heartbeatMs() == 500);
    checkFrameMetrics();
    checkClocks();
    checkHistory();
    checkConcurrentSampling();
    if (!emit) std::puts("PASS Windows viewer metrics");
}
