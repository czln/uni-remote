// In-memory synthetic bytes only. No desktop, credentials or sockets.
#ifdef NDEBUG
#error "LoginRelayTests requires assertions"
#endif
#include "LoginRelayWin.hpp"

#include <algorithm>
#include <array>
#include <atomic>
#include <cassert>
#include <chrono>
#include <cstdio>
#include <cstring>
#include <thread>
#include <vector>

namespace {
using ur::Packet;
using ur::win::LoginRelayWin;
using namespace std::chrono_literals;
using Clock = std::chrono::steady_clock;
constexpr int packetSize = static_cast<int>(sizeof(Packet));

Packet feedbackPacket(uint64_t seq) {
    return {.kind = seq % 2 ? ur::ack : ur::ping, .seq = seq};
}

void testFeedback() {
    LoginRelayWin relay;
    std::array<uint8_t, 65536> out{};
    assert(relay.feedback(nullptr, packetSize) == -1);
    for (int bad : {-1, 0, packetSize - 1, 65537}) assert(relay.feedback(out.data(), bad) == -1);
    for (auto kind : {ur::ack, ur::ping}) {
        assert(!relay.send({.kind = kind}));
        assert(!relay.send({.kind = kind, .seq = 1, .display = ur::stillTag}));
        for (size_t i = 0; i < sizeof(Packet); ++i) {
            if (i >= offsetof(Packet, seq) && i < offsetof(Packet, display)) continue;
            Packet invalid{.kind = kind, .seq = 1};
            reinterpret_cast<uint8_t *>(&invalid)[i] ^= 0x80;
            assert(!relay.send(invalid));
        }
    }
    for (auto kind : {ur::pong, ur::video, ur::audio}) assert(!relay.send({.kind = kind, .seq = 1}));
    assert(relay.feedback(out.data(), 65536) == 0);
    uint64_t next = 1;
    while (relay.send(feedbackPacket(next))) {
        ++next;
        assert(next <= 1025); // No unbounded queue when TLS is blocked.
    }
    const auto depth = next - 1;
    assert(depth >= 3);
    out.fill(0xa5);
    assert(relay.feedback(out.data() + 1, 2 * packetSize - 1) == packetSize);
    const auto first = feedbackPacket(1);
    assert(std::memcmp(out.data() + 1, &first, sizeof(Packet)) == 0);
    assert(out[0] == 0xa5 && out[packetSize + 1] == 0xa5);
    assert(relay.send(feedbackPacket(next)));
    const int n = relay.feedback(out.data(), 65536);
    assert(static_cast<size_t>(n) == depth * sizeof(Packet));
    for (size_t i = 0; i < depth; ++i) {
        const auto expected = feedbackPacket(i + 2);
        assert(std::memcmp(out.data() + i * sizeof(Packet), &expected, sizeof(Packet)) == 0);
    }
    assert(relay.feedback(out.data(), 65536) == 0);
}

void testBackpressure() {
    LoginRelayWin relay;
    std::vector<uint8_t> block(65536, 1);
    assert(relay.read(nullptr, 0));
    assert(!relay.read(nullptr, 1));
    assert(!relay.read(block.data(), SIZE_MAX));
    assert(relay.receive(nullptr, 1) == -1);
    for (int bad : {-1, 0, 65537}) assert(relay.receive(block.data(), bad) == -1);
    size_t count = 0;
    while (relay.receive(block.data(), 65536) == 65536) assert(++count <= 32);
    assert(count > 0);
    uint8_t first = 0;
    assert(relay.read(&first, 1) && first == 1);
    block.front() = 2;
    assert(relay.receive(block.data(), 2) == 0); // Only one byte of space.
    assert(relay.receive(block.data(), 1) == 1);
    block.front() = 3; // The queue owns a copy.
    std::vector<uint8_t> received(count * 65536);
    assert(relay.read(received.data(), received.size()));
    assert(received.back() == 2);
    received.pop_back();
    for (auto b : received) assert(b == 1);
}

void testStreaming() {
    LoginRelayWin relay;
    constexpr size_t maxFrame = ur::maxPayload + 3 * ur::maxParameter;
    constexpr size_t frames = 1600, fragment = 16389;
    std::vector<uint8_t> src(maxFrame + frames * fragment);
    for (size_t i = 0; i < src.size(); ++i) src[i] = static_cast<uint8_t>(i * 13 + (i >> 7));
    std::thread reader([&] {
        std::vector<uint8_t> buf(maxFrame);
        assert(relay.read(buf.data(), maxFrame));
        assert(std::memcmp(buf.data(), src.data(), maxFrame) == 0);
        for (size_t i = 0; i < frames; ++i) {
            assert(relay.read(buf.data(), fragment));
            assert(std::memcmp(buf.data(), src.data() + maxFrame + i * fragment, fragment) == 0);
            assert(relay.send(feedbackPacket(i + 1)));
        }
    });
    constexpr std::array<size_t, 8> chunks{1, 71, 72, 73, 4097, 32768, 65535, 65536};
    std::array<uint8_t, 11 * packetSize + 1> out{};
    size_t offset = 0, replies = 0, index = 0;
    const auto deadline = Clock::now() + 15s;
    while (offset < src.size() || replies < frames) {
        assert(Clock::now() < deadline);
        int written = 0;
        if (offset < src.size()) {
            const auto n = (std::min)(chunks[index % chunks.size()], src.size() - offset);
            written = relay.receive(src.data() + offset, static_cast<int>(n));
            assert(written == 0 || written == static_cast<int>(n));
            if (written) { offset += n; ++index; }
        }
        const int got = relay.feedback(out.data(), static_cast<int>(out.size()));
        assert(got >= 0 && got % packetSize == 0);
        for (int i = 0; i < got; i += packetSize) {
            const auto expected = feedbackPacket(++replies);
            assert(std::memcmp(out.data() + i, &expected, sizeof(Packet)) == 0);
        }
        if (!written && !got) std::this_thread::yield();
    }
    reader.join();
    assert(replies == frames);
}

void assertStopped(LoginRelayWin &relay) {
    std::array<uint8_t, packetSize> buf{};
    assert(!relay.read(buf.data(), 1));
    assert(!relay.send(feedbackPacket(1)));
    assert(relay.feedback(buf.data(), packetSize) == -1);
    assert(relay.receive(buf.data(), 1) == -1);
    relay.stop();
}

void testStop() {
    for (int i = 0; i < 50; ++i) {
        LoginRelayWin relay;
        assert(relay.send(feedbackPacket(42)));
        const uint8_t byte = 3;
        assert(relay.receive(&byte, 1) == 1);
        std::atomic<bool> started{false};
        std::thread reader([&] {
            std::array<uint8_t, 2> buf{};
            started = true;
            assert(!relay.read(buf.data(), 2));
        });
        while (!started) std::this_thread::yield();
        if (i % 2) std::this_thread::sleep_for(1ms);
        const auto before = Clock::now();
        relay.stop();
        reader.join();
        assert(Clock::now() - before < 2s);
        assertStopped(relay);
    }
}

void testStopDuringTransfers() {
    LoginRelayWin relay;
    std::atomic<unsigned> delivered{0};
    std::thread native([&] {
        std::array<uint8_t, 4096> in{};
        uint64_t seq = 0;
        while (relay.read(in.data(), in.size())) {
            if (!relay.send(feedbackPacket(++seq))) break;
        }
    });
    std::thread ui([&] {
        std::array<uint8_t, 4096> data{};
        std::array<uint8_t, packetSize * 2> feedback{};
        for (;;) {
            const auto n = relay.receive(data.data(), static_cast<int>(data.size()));
            if (n < 0) return;
            const auto bytes = relay.feedback(feedback.data(), static_cast<int>(feedback.size()));
            if (bytes < 0) return;
            delivered += static_cast<unsigned>(bytes / packetSize);
            if (!n && !bytes) std::this_thread::yield();
        }
    });
    const auto end = Clock::now() + 5s;
    while (delivered < 16) {
        assert(Clock::now() < end);
        std::this_thread::yield();
    }
    relay.stop();
    native.join();
    ui.join();
    assertStopped(relay);
}

void testTimeout() {
    LoginRelayWin relay;
    uint8_t byte{};
    const auto start = Clock::now();
    assert(!relay.read(&byte, 1));
    assert(Clock::now() - start >= 8s);
    assertStopped(relay);
}
} // namespace

int main() {
    testFeedback();
    testBackpressure();
    testStreaming();
    testStop();
    testStopDuringTransfers();
    testTimeout();
    std::puts("PASS Windows login relay fragmentation, backpressure, feedback, timeout and cancellation");
}
