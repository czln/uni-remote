#pragma once
#include <algorithm>
#include <cstdint>
#include <mutex>
#include "AdmissionPressure.hpp"

#ifndef UR_ADMISSION_DELAY_US
#define UR_ADMISSION_DELAY_US 6500
#endif
#ifndef UR_ADMISSION_SELECTIVE
#define UR_ADMISSION_SELECTIVE 1
#endif
static_assert(UR_ADMISSION_DELAY_US == 0 || UR_ADMISSION_DELAY_US == 4000 ||
              UR_ADMISSION_DELAY_US == 5000 || UR_ADMISSION_DELAY_US == 5500 ||
              UR_ADMISSION_DELAY_US == 6500 || UR_ADMISSION_DELAY_US == 7000);
static_assert(UR_ADMISSION_SELECTIVE == 0 || UR_ADMISSION_SELECTIVE == 1);

namespace ur {
// This gate never owns a frame or reserves capacity. Only the capture queue
// may submit, and only after taking a real semaphore slot. The short lock
// protects two stamps against concurrent completions. Never hold it across
// an encode, an output callback, a timer operation or a semaphore operation.
template<unsigned DelayUS = UR_ADMISSION_DELAY_US, bool Selective = UR_ADMISSION_SELECTIVE>
class AdmissionTiming {
    struct Entry { uint64_t index, submit; };
    Entry active[2]{};
    unsigned count = 0;
    uint64_t published = 0;
    bool waiting = false;
    std::mutex guard;
public:
    enum class Completion { recorded, wake, invalid };

    // False with a nonzero retryAt leaves the latest capture replaceable.
    // Keep the same absolute wake on retries. A nominal source tick must
    // never expire the last image of a desktop that has become static.
    bool begin(uint64_t index, uint64_t arrival, uint64_t now, uint64_t& retryAt,
               AdmissionPressure *pressure = nullptr) {
        std::lock_guard lock(guard);
        retryAt = 0;
        if (!index || count == 2 || (count && active[0].index >= index)) return false;
        waiting = false;
        const bool armed = !pressure || pressure->candidate(index, arrival, now);
        if (armed && count && DelayUS) {
            const auto mark = (std::max)(active[0].submit, published);
            const auto limit = mark + DelayUS;
            if (now < limit && (!Selective || (arrival < mark && limit - arrival >= 7500))) {
                waiting = true;
                retryAt = limit;
                return false;
            }
        }
        if (pressure) pressure->accepted(index, arrival, now, count != 0);
        active[count++] = {index, now};
        return true;
    }

    Completion complete(uint64_t index, uint64_t when) {
        std::lock_guard lock(guard);
        for (unsigned i = 0; i < count; ++i) {
            if (active[i].index != index) continue;
            active[i] = active[--count];
            published = (std::max)(published, when);
            if (!count && waiting) {
                waiting = false;
                return Completion::wake;
            }
            return Completion::recorded;
        }
        return Completion::invalid;
    }
};
} // namespace ur
