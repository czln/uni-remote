#pragma once

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <mutex>
#include <optional>

namespace ur::win {

// A timeout keeps the input in flight. A dropped frame has been consumed
// and its pool slot must be returned. A fatal error ends the stream even
// when no input was in flight (e.g. an asynchronous MFT MEError).
enum class EncodeOutput { Frame, Timeout, Dropped, Stopped, Fatal };

// Shared by the MFT callback, submitter and output thread. An event may arrive
// before submitAsync finishes publishing its input, so wait for both.
struct MfEncoderEvents {
    std::mutex mu;
    std::condition_variable cv;
    uint32_t needInputCount = 0;
    uint32_t haveOutputCount = 0;
    uint32_t activeInvokes = 0;
    bool error = false;
    bool stopped = false;

    // A value completes the pop immediately. Otherwise we reserved one output
    // event and the caller can drain it without holding the event lock.
    template<class Slots>
    std::optional<EncodeOutput> waitForOutput(const Slots &inflight,
                                               std::chrono::steady_clock::time_point deadline) {
        std::unique_lock lock(mu);
        const bool ready = cv.wait_until(lock, deadline, [&] {
            return stopped || error || (!inflight.empty() && haveOutputCount);
        });
        if (stopped) return EncodeOutput::Stopped;
        // Leave queued surfaces pinned through teardown on terminal errors.
        if (error) return EncodeOutput::Fatal;
        if (!ready) return EncodeOutput::Timeout;
        --haveOutputCount;
        return std::nullopt;
    }
};

class AsyncEncodeRecovery final {
public:
    // Output thread only. A second frame may have been submitted before
    // discovering the first was lost. Never forward a broken reference chain.
    bool canDeliver(bool syncWithParameters) const noexcept {
        return !needsSync_ || syncWithParameters;
    }
    void delivered() noexcept {
        needsSync_ = false;
        failures_.store(0, std::memory_order_release);
    }
    bool dropped(uint64_t source) noexcept {
        needsSync_ = true;
        if (!retryAfterFailure()) return false;
        failedSource_.store(source, std::memory_order_release);
        return true;
    }

    // The submitter and the output thread share the existing failure limit.
    // Only a successfully encoded frame replenishes the budget.
    bool retryAfterFailure() noexcept {
        return failures_.fetch_add(1u, std::memory_order_acq_rel) + 1u < 5u;
    }

    // Capture thread only, after checking for a newer desktop image. All
    // backends retire slots in FIFO order so only the newest drop matters.
    // No image references or work items cross threads here.
    bool takeRetry(uint64_t lastSubmitted, bool newerPending) noexcept {
        if (!failedSource_.load(std::memory_order_relaxed)) return false;
        const auto droppedSource = failedSource_.exchange(0, std::memory_order_acquire);
        return !newerPending && lastSubmitted && droppedSource == lastSubmitted;
    }

private:
    std::atomic<uint64_t> failedSource_{0};
    std::atomic<unsigned> failures_{0};
    bool needsSync_ = true;
};

} // namespace ur::win
