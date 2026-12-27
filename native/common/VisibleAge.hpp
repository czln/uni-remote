#pragma once
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <optional>
#include <span>
#include <utility>
#include <vector>

namespace ur {
// Shared with the continuous presentation interval distribution. A long
// pause may mean a static desktop. FPS and lastFrameAgoMs still reflect it.
inline constexpr uint64_t presentationGapUS = 500000, presentationWindowUS = 10000000;
struct VisibleAge {
    double p95Ms, over50Pct, over100Pct, durationMs;
    double p50Ms = 0, p99Ms = 0;
};

// Only gaps closed by a new presentation in this report count. The anchor
// can predate the rolling history after a long static desktop. A reordered
// callback may split a gap, so measure the sorted snapshot, not arrival order.
inline std::optional<double> longestClosedGapMs(std::span<const uint64_t> times,
        uint64_t previous) {
    uint64_t longest = 0;
    auto it = std::upper_bound(times.begin(), times.end(), previous);
    for (; it != times.end(); ++it) {
        if (previous) longest = (std::max)(longest, *it - previous);
        previous = *it;
    }
    if (!longest || longest > 60000000) return std::nullopt;
    return longest / 1000.;
}

// Both snapshots are sorted by distinct presentation microseconds. Calibrated
// ages (ms) are a subset, so join by timestamp, never by position. Only a
// successor can close a hold. The open tail is never projected to 'now'.
inline std::optional<VisibleAge> visibleAge(std::span<const uint64_t> times,
        std::span<const std::pair<uint64_t, double>> ages, uint64_t now) {
    if (times.size() < 2 || ages.empty() || times.back() > now ||
        now - times.back() > presentationGapUS) return std::nullopt;
    const uint64_t cutoff = now > presentationWindowUS ? now - presentationWindowUS : 0;
    struct Edge { uint32_t age; int delta; };
    std::vector<Edge> edges;
    edges.reserve(2 * (std::min)(times.size() - 1, ages.size()));
    uint64_t total = 0, over50 = 0, over100 = 0;
    size_t j = ages.size();
    for (size_t i = times.size() - 1; i > 0; --i) {
        const auto start = times[i - 1], end = times[i];
        if (end <= cutoff || end <= start || end - start > presentationGapUS) break;
        while (j && ages[j - 1].first > start) --j;
        if (!j) break;
        if (ages[j - 1].first != start) continue;
        const double ageMs = ages[--j].second;
        if (!(ageMs >= 0 && ageMs <= 10000)) continue;
        const auto age = uint32_t(std::llround(ageMs * 1000));
        const auto lo = age + uint32_t((std::max)(start, cutoff) - start);
        const auto hi = age + uint32_t(end - start);
        total += hi - lo;
        if (hi > 50000) over50 += hi - (std::max)(lo, 50000u);
        if (hi > 100000) over100 += hi - (std::max)(lo, 100000u);
        edges.push_back({lo, 1});
        edges.push_back({hi, -1});
    }
    if (!total) return std::nullopt;
    // Each us on screen adds exactly one us of age. Between successive
    // endpoints the cumulative visible duration grows at 'active' us/us.
    // Interpolate in that segment, keeping the percentile target integral.
    std::sort(edges.begin(), edges.end(), [](Edge a, Edge b) { return a.age < b.age; });
    constexpr uint64_t ranks[] = {50, 95, 99};
    double values[3]{};
    size_t rank = 0;
    uint64_t cumulative = 0, active = 0;
    uint32_t previous = 0;
    for (const auto& edge : edges) {
        const auto next = cumulative + active * (edge.age - previous);
        while (active && 100 * next >= ranks[rank] * total) {
            values[rank] = (previous + (ranks[rank] * total - 100 * cumulative) / (100. * active)) / 1000.;
            if (++rank == 3)
                return VisibleAge{values[1], 100. * over50 / total, 100. * over100 / total, total / 1000.,
                                  values[0], values[2]};
        }
        cumulative = next;
        previous = edge.age;
        if (edge.delta > 0) ++active; else --active;
    }
    return std::nullopt;
}
} // namespace ur
