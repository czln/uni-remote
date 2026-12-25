#pragma once
#import <Foundation/Foundation.h>
#include <cstdint>
#include <memory>

namespace ur::flash {
// Each authorized desktop trial endpoint owns one collector. It stores only
// bounded numeric observations and private, trial-local sequence fences.
class Stats final {
    struct Impl;
    std::unique_ptr<Impl> impl;
public:
    using Clock = uint64_t (*)();
    explicit Stats(Clock clock=nullptr);
    ~Stats();
    Stats(const Stats&)=delete;
    Stats& operator=(const Stats&)=delete;

    // Keep recent valid clock observations, discard all phase measurements.
    void reset();
    // Non-consuming, JSON-compatible snapshot. The caller supplies constant
    // ASCII field names only, never a value derived from an input or a peer.
    NSDictionary *report();
    void sample(const char *key,double value);
    void count(const char *key,uint64_t n=1);
    // Local benchmark stimulus only. A marker must not be reused in flight.
    void mark(uint32_t id);
    void presented(uint64_t seq,uint64_t captureUS,uint64_t decodedUS,
                   uint64_t shownUS,uint32_t marker,double sharpness);
    void sync(uint64_t a,uint64_t b,uint64_t c,uint64_t d);
};
} // namespace ur::flash
