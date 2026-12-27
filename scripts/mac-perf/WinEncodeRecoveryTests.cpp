#include "AsyncEncode.hpp"

#include <cassert>
#include <deque>
#include <thread>

using namespace ur::win;
using namespace std::chrono_literals;
using Clock = std::chrono::steady_clock;

static void testMfError() {
    for (int count = 0; count <= 2; ++count) {
        MfEncoderEvents events;
        const std::deque<int> queue(count, 1);
        events.error = true;
        events.haveOutputCount = 1;
        // A terminal callback wins over any queued output, never masquerades
        // as a timeout, and cannot hand GPU surfaces back for reuse.
        assert(events.waitForOutput(queue, Clock::now()) == EncodeOutput::Fatal);
        assert(events.haveOutputCount == 1);
        assert(queue.size() == static_cast<size_t>(count));
        events.stopped = true;
        assert(events.waitForOutput(queue, Clock::now()) == EncodeOutput::Stopped);
    }

    MfEncoderEvents events;
    std::deque<int> queue;
    events.haveOutputCount = 1;
    // The MFT callback can precede publication of the corresponding sample.
    assert(events.waitForOutput(queue, Clock::now()) == EncodeOutput::Timeout);
    assert(events.haveOutputCount == 1);
    queue.push_back(1);
    assert(!events.waitForOutput(queue, Clock::now()).has_value());
    assert(events.haveOutputCount == 0);
    assert(events.waitForOutput(queue, Clock::now()) == EncodeOutput::Timeout);

    std::thread callback([&] {
        std::lock_guard lock(events.mu);
        events.error = true;
        events.cv.notify_all();
    });
    assert(events.waitForOutput(queue, Clock::now() + 2s) == EncodeOutput::Fatal);
    callback.join();
}

static void testStaticRetry() {
    AsyncEncodeRecovery recovery;
    assert(!recovery.canDeliver(false));
    assert(recovery.canDeliver(true));
    // First capture, no wire sequence or viewer ACK is available.
    assert(recovery.dropped(1));
    assert(recovery.takeRetry(1, false));
    assert(!recovery.takeRetry(1, false));
    recovery.delivered();
    assert(recovery.canDeliver(false));

    // Two-slot overlap: frame 3 fails, making dependent frame 4 invalid too.
    assert(recovery.dropped(3));
    assert(!recovery.canDeliver(false));
    assert(recovery.dropped(4));
    assert(recovery.takeRetry(4, false));
    assert(!recovery.takeRetry(4, false));
    assert(recovery.canDeliver(true));
    recovery.delivered();
    assert(recovery.canDeliver(false));

    // New capture, newer submission and reset of the source each invalidate
    // a delayed failure. None may cause a stale cached-image retry.
    assert(recovery.dropped(5));
    assert(!recovery.takeRetry(5, true));
    assert(!recovery.takeRetry(5, false));
    assert(recovery.dropped(6));
    assert(!recovery.takeRetry(7, false));
    assert(recovery.dropped(7));
    assert(!recovery.takeRetry(0, false));
    recovery.delivered();

    // Failed resubmissions cannot reset the error budget or spin indefinitely.
    assert(recovery.dropped(8));
    assert(recovery.takeRetry(8, false));
    assert(recovery.retryAfterFailure());
    assert(recovery.retryAfterFailure());
    assert(recovery.dropped(11));
    assert(recovery.takeRetry(11, false));
    assert(!recovery.dropped(12));
    assert(!recovery.takeRetry(12, false));
}

int main() {
    testMfError();
    testStaticRetry();
}
