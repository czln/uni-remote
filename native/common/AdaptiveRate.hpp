#pragma once
#include <algorithm>
#include <cstdint>

namespace ur {
// Confined to the host capture queue. Each sample is one completed video
// frame, timed on the sender from encode completion to the decoder's ACK.
// No timer, synchronized clocks, pixel inspection or queue expansion.
class AdaptiveRate {
    static constexpr uint64_t windowUS = 300000, gapUS = 250000;
    static constexpr uint64_t initialRecoveryUS = 3000000, maxRecoveryUS = 12000000;
    struct Window {
        uint64_t start = 0, bytes = 0, firstSlow = 0, lastSlow = 0;
        unsigned count = 0, fast = 0, slow = 0, severe = 0, slowGroups = 0;
    } window;
    int target = 0, rate = 0, fps = 0;
    uint64_t last = 0, changed = 0, healthyUS = 0, pressureStart = 0;
    uint64_t recoveryUS = initialRecoveryUS;
    uint64_t lastDelay = 0;
    uint32_t lastBytes = 0;
    bool active = false, pressure = false, probing = false, cooldown = false;

    void clearHistory(uint64_t now) {
        window = {now};
        pressure = false;
        healthyUS = 0;
    }

    int evaluate(uint64_t now) {
        const auto duration = now - window.start;
        // Demand can be far below the encoder ceiling. A continuous stream
        // of small frames can still establish recovery under light load.
        const auto budget = uint64_t(rate) * duration;
        const bool flowing = window.count >= 5 && window.count * 4000000ULL >= duration * uint64_t(fps) &&
            (window.bytes * 64000 >= budget || window.bytes >= 1024ULL * window.count);
        // A busy stream can justify a cut from recurring tails. A single
        // transport pause releases several slow ACKs together, so count
        // independent groups. Broad pressure remains actionable at any load.
        const bool tails = window.bytes * 16000 >= budget && window.slowGroups >= 3 &&
            (window.slow * 3 >= window.count || window.severe * 10 >= window.count);
        const bool overloaded = flowing && (window.slow * 2 >= window.count || tails);
        int next = rate;
        if (overloaded) {
            healthyUS = 0;
            if (!pressure) pressureStart = window.firstSlow;
            // Ignore a single clump of ACKs straddling the window boundary.
            if (pressure && window.lastSlow - pressureStart >= windowUS / 2 &&
                (!cooldown || now - changed >= 1000000)) {
                const int floor = (std::max)(500, target * 2 / 5);
                next = (std::max)(floor, rate * 3 / 4);
                if (next <= floor * 11 / 10) next = floor;
            }
        } else if (flowing && window.fast * 5 >= window.count * 4 && window.slow * 10 <= window.count) {
            healthyUS = (std::min)(recoveryUS, healthyUS + duration);
            if (rate < target && healthyUS >= recoveryUS && now - changed >= 1200000)
                next = (std::min)(target, rate + target / 20);
        } else {
            healthyUS = 0;
        }
        pressure = overloaded;
        if (next == rate) return 0;
        // If the last upward probe promptly reintroduced queue pressure,
        // require longer healthy runs before probing again. Do not count
        // an idle period towards that run.
        if (next < rate) {
            recoveryUS = probing && now - changed < initialRecoveryUS
                ? (std::min)(maxRecoveryUS, recoveryUS * 2)
                : initialRecoveryUS;
        }
        probing = next > rate;
        changed = now;
        cooldown = true;
        rate = next;
        return rate;
    }

public:
    AdaptiveRate() = default;
    AdaptiveRate(int targetKbps, int framesPerSecond) { reset(targetKbps, framesPerSecond); }

    void reset(int targetKbps, int framesPerSecond) {
        *this = AdaptiveRate{};
        if (targetKbps < 500 || targetKbps > 200000 ||
            (framesPerSecond != 30 && framesPerSecond != 60 && framesPerSecond != 120)) return;
        target = rate = targetKbps;
        fps = framesPerSecond;
    }
    int kbps() const { return rate; }

    // Zero means keep the current encoder settings. Apply any nonzero
    // result as the new absolute kbps cap, with the same resolution and FPS.
    int ack(uint64_t nowUS, uint64_t roundTripUS, uint32_t bytes) {
        if (!rate || (active && nowUS == last && roundTripUS == lastDelay && bytes == lastBytes)) return 0;
        if (nowUS < last) {
            // A clock restart, including a return to zero, starts a fresh
            // cooldown without carrying prior pressure into the new epoch.
            changed = nowUS;
            cooldown = true;
            probing = false;
        }
        if (!active || nowUS < last || nowUS - last > gapUS || window.count >= 256)
            clearHistory(nowUS);
        last = nowUS;
        active = bytes && roundTripUS && roundTripUS <= 8000000;
        if (!active) return 0;
        lastDelay = roundTripUS;
        lastBytes = bytes;
        ++window.count;
        // Limit evidence from any one unusually large keyframe.
        window.bytes += std::min<uint32_t>(bytes, uint32_t(rate * 250 / fps));
        const uint64_t slowUS = uint64_t(std::clamp(1800000 / fps, 25000, 45000));
        if (roundTripUS <= slowUS * 2 / 3) ++window.fast;
        if (roundTripUS >= slowUS) {
            if (!window.slow) window.firstSlow = nowUS;
            // Compare adjacent arrivals, so a long train draining one
            // backlog is not split on a fixed time boundary.
            if (!window.slow || nowUS - window.lastSlow >= 750000U / unsigned(fps)) ++window.slowGroups;
            ++window.slow;
            window.lastSlow = nowUS;
            if (roundTripUS >= slowUS * 2) ++window.severe;
        }
        if (nowUS - window.start < windowUS) return 0;
        const int result = evaluate(nowUS);
        window = {nowUS};
        return result;
    }
};
} // namespace ur
