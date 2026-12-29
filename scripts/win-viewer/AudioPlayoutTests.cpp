// Pure CPU tests. No COM, device playback, screen, or system input.
#ifdef NDEBUG
#undef NDEBUG
#endif
#include "AudioPlayout.hpp"

#include <algorithm>
#include <array>
#include <cassert>
#include <cmath>
#include <cstdio>
#include <limits>
#include <thread>
#include <vector>

namespace {
using ur::win::audio::AudioPlayout;
using Tone = std::array<int16_t, ur::audioFrameSamples * 2>;
using Block = std::array<float, ur::audioFrameSamples * 2>;

Tone signal(int16_t level = 16384) {
    Tone value{};
    for (size_t i = 0; i < value.size(); i += 2) {
        value[i] = level;
        value[i + 1] = static_cast<int16_t>(-level);
    }
    return value;
}

void expectSilent(const Block &samples) {
    assert(std::all_of(samples.begin(), samples.end(), [](float v) { return v == 0; }));
}

void testPrimingAndGains() {
    AudioPlayout queue;
    Block block{};
    block.fill(1.0f);
    const auto tone = signal();
    queue.push(nullptr, 480, false);
    queue.push(tone.data(), 0, false);
    queue.push(tone.data(), AudioPlayout::maxPacketFrames + 1, false);
    queue.push(tone.data(), 480, true);
    assert(!queue.render(block.data(), 480));
    expectSilent(block);
    assert(queue.buffered() == 480);
    queue.push(tone.data(), 480, false);
    assert(queue.render(block.data(), 480));
    assert(block[0] > 0 && block[0] < 0.01f);
    assert(block[958] == 0.5f && block[959] == -0.5f);
    const auto m = queue.sampleMetrics(0.5, true);
    assert(m.enabled && m.active && m.rcvPps == 4 && m.bufMs == 10);
    assert(!m.underruns && !m.overruns);
    assert(queue.sampleMetrics(1, true).rcvPps == 0);

    queue.setMuted(true);
    assert(queue.render(block.data(), 480));
    assert(block[0] > 0 && block[958] == 0);
    for (int i = 0; i < 3; ++i) {
        queue.push(tone.data(), 480, false);
        assert(!queue.render(block.data(), 480));
        expectSilent(block);
        assert(queue.buffered() == 0);
    }
    queue.setMuted(false);
    queue.setVolume(0.25f);
    queue.setVolume(std::numeric_limits<float>::quiet_NaN());
    const auto other = signal(-8192);
    queue.push(other.data(), 480, false);
    assert(queue.render(block.data(), 480));
    assert(block[958] == -0.0625f && block[959] == 0.0625f);
    queue.setVolume(9.0f);
    queue.push(tone.data(), 480, false);
    assert(queue.render(block.data(), 480));
    assert(block[958] == 0.5f);
    queue.setVolume(-1.0f);
    queue.push(tone.data(), 480, false);
    assert(queue.render(block.data(), 480));
    assert(block[958] == 0.0f);
}

void testIdleAndDeviceRecovery() {
    AudioPlayout queue;
    const auto tone = signal();
    const Tone zeros{};
    Block block{};
    for (int i = 0; i < 2; ++i) queue.push(tone.data(), 480, i == 0);
    for (int i = 0; i < 4; ++i) queue.push(zeros.data(), 480, false);
    for (int i = 0; i < 2; ++i) assert(queue.render(block.data(), 480));
    for (int i = 0; i < 12; ++i) {
        assert(!queue.render(block.data(), 480));
        expectSilent(block);
    }
    assert(!queue.sampleMetrics(1, true).underruns);
    for (int i = 0; i < 2; ++i) queue.push(tone.data(), 480, i == 0);
    for (int i = 0; i < 2; ++i) assert(queue.render(block.data(), 480));
    assert(queue.render(block.data(), 480)); // decay from the last audible sample
    assert(block.front() > 0 && block.back() == 0);
    assert(!queue.render(block.data(), 480));
    assert(queue.sampleMetrics(1, true).underruns == 1);
    assert(queue.sampleMetrics(1, true).underruns == 0);

    // Endpoint invalidation followed by a long gap with no available device.
    queue.push(tone.data(), 480, false);
    queue.discard();
    for (int i = 0; i < 100; ++i) queue.push(tone.data(), 480, false, false);
    const auto dormant = queue.sampleMetrics(1, false);
    assert(!dormant.active && !dormant.overruns && dormant.rcvPps == 101 && dormant.bufMs == 0);
    queue.push(zeros.data(), 480, true);
    queue.push(zeros.data(), 480, false);
    assert(!queue.render(block.data(), 480));
    expectSilent(block);

    // Discontinuous input discards any old buffered audio. Even a lone
    // sub-packet sound with no following silence cannot remain queued forever.
    queue.push(tone.data(), 200, true);
    for (int i = 0; i < 3; ++i) assert(!queue.render(block.data(), 480));
    assert(queue.render(block.data(), 480));
    assert(block[390] > 0 && block[391] < 0 && queue.buffered() == 0);
}

void testBacklog() {
    const auto tone = signal();
    for (uint32_t request : {480u, 1024u, 2048u, 4096u}) {
        AudioPlayout queue;
        std::vector<float> block(request * 2);
        for (uint32_t packets : {9u, 17u}) {
            for (uint32_t i = 0; i < packets; ++i) queue.push(tone.data(), 480, false);
            const uint32_t initial = queue.buffered();
            const bool clipped = initial - request > AudioPlayout::maxBacklog;
            assert(queue.render(block.data(), request));
            assert(block.back() == -0.5f);
            assert(queue.buffered() == (clipped ? AudioPlayout::baseTarget : initial - request));
            const auto m = queue.sampleMetrics(1, true);
            assert(m.underruns == 0 && m.overruns == (clipped ? 1u : 0u));
        }
    }
    AudioPlayout queue;
    for (int i = 0; i < 35; ++i) queue.push(tone.data(), 480, false);
    Block block{};
    assert(!queue.render(block.data(), 480));
    assert(queue.buffered() == 0);
    assert(queue.sampleMetrics(1, true).overruns == 1);
    queue.push(tone.data(), 480, false);
    queue.push(tone.data(), 480, false);
    assert(queue.render(block.data(), 480));
}

void testClockCorrection() {
    // Simulate slightly faster and slower capture clocks. The correction
    // must keep latency bounded without throwing away complete packets.
    for (int correction : {-1, 1}) {
        AudioPlayout queue;
        const auto tone = signal();
        Block block{};
        for (int i = 0; i < 3; ++i) queue.push(tone.data(), 480, false);
        for (int i = 0; i < 20000; ++i) {
            const bool adjust = i % 25 == 0;
            const auto count = (adjust && correction < 0) ? 479u : 480u;
            queue.push(tone.data(), count, false);
            if (adjust && correction > 0) queue.push(tone.data(), 1, false);
            assert(queue.render(block.data(), 480));
            assert(block[958] == 0.5f && block[959] == -0.5f);
        }
        assert(queue.buffered() > 0 && queue.buffered() <= AudioPlayout::maxBacklog);
        const auto m = queue.sampleMetrics(200, true);
        assert(!m.underruns && !m.overruns);
    }
}

void testConcurrentQueue() {
    AudioPlayout queue;
    std::atomic<bool> done{false};
    std::thread producer([&] {
        for (unsigned i = 0; i < 12000; ++i) {
            const auto tone = signal(static_cast<int16_t>(1000 + i));
            queue.push(tone.data(), 480, i % 151 == 0);
            if (i % 16 == 0) std::this_thread::yield();
        }
        done.store(true, std::memory_order_release);
    });
    Block output{};
    do {
        queue.render(output.data(), 480);
        for (unsigned i = 0; i < output.size(); i += 2) {
            assert(std::isfinite(output[i]) && std::abs(output[i]) <= 1.0f);
            assert(output[i] == -output[i + 1]);
        }
        assert(queue.buffered() <= AudioPlayout::capacity);
    } while (!done.load(std::memory_order_acquire) || queue.buffered());
    producer.join();
    assert(queue.sampleMetrics(1, true).rcvPps == 12000);
}
} // namespace

int main() {
    testPrimingAndGains();
    testIdleAndDeviceRecovery();
    testBacklog();
    testClockCorrection();
    testConcurrentQueue();
    std::puts("PASS Windows viewer audio playout (CPU only)");
}
