#pragma once
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>

#include <cstdint>
#include <optional>

namespace ur::win {

inline int64_t qpcFrequency() noexcept {
    static const int64_t freq = []() noexcept {
        LARGE_INTEGER li{};
        QueryPerformanceFrequency(&li);
        return li.QuadPart > 0 ? li.QuadPart : 10000000LL;
    }();
    return freq;
}

inline uint64_t qpcToUS(int64_t ticks) noexcept {
    if (ticks <= 0) return 0;
    const uint64_t t = static_cast<uint64_t>(ticks);
    const uint64_t f = static_cast<uint64_t>(qpcFrequency());
    const uint64_t sec = t / f;
    const uint64_t rem = t % f;
    return sec * 1000000ULL + (rem * 1000000ULL) / f;
}

inline uint64_t nowUS() noexcept {
    LARGE_INTEGER li{};
    QueryPerformanceCounter(&li);
    return qpcToUS(li.QuadPart);
}

inline std::optional<uint64_t> processCpuUS() noexcept {
    FILETIME create{}, exit{}, kernel{}, user{};
    if (!GetProcessTimes(GetCurrentProcess(), &create, &exit, &kernel, &user)) {
        return std::nullopt;
    }
    const auto to100ns = [](const FILETIME &ft) noexcept -> uint64_t {
        return (static_cast<uint64_t>(ft.dwHighDateTime) << 32) |
               static_cast<uint64_t>(ft.dwLowDateTime);
    };
    return (to100ns(kernel) + to100ns(user)) / 10ULL;
}

} // namespace ur::win
