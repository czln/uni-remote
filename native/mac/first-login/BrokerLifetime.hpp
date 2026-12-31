#pragma once
#include <cstdint>

namespace ur::login {
// A pending TCP close belongs to the process, even if a new controller
// connects before the old sockets finish draining. Do not extend it on idle.
struct BrokerLifetime {
    static constexpr uint64_t drainMS=2000;
    uint64_t until=0;
    void discarded(uint64_t now) { until=now+drainMS; }
    uint64_t remaining(uint64_t now) {
        if (now>=until) until=0;
        return until ? until-now : 0;
    }
    // One retry can outlive the previous broker, inside the original 10 s
    // registration deadline. Never reconnect an established login session.
    static constexpr uint64_t retryUS=(drainMS+250)*1000;
    static bool canRetry(unsigned attempt,bool registered,uint64_t now,uint64_t deadline) {
        return attempt==1 && !registered && now<deadline && deadline-now>retryUS;
    }
};
}
