// Offline replay of the actual trigger. stdin is normalized by admission/replay.py.
// This program never creates a stream or calls the hardware encoder.
#include "AdmissionPressure.hpp"
#include <cstdint>
#include <iostream>

int main() {
    ur::AdmissionPressure detector;
    uint64_t id=0,arrival=0,submit=0,prevId=0,prevSubmit=0;
    unsigned busy=0, count=0, starts=0, stops=0, active=0;
    uint64_t first=0;
    while (std::cin>>id>>arrival>>submit>>busy) {
        if (!arrival || arrival>submit || id<=prevId || submit<prevSubmit ||
            busy>1 || id>4096 || submit>30000000 || ++count>2048) return 1;
        const bool before=detector.enabled();
        detector.accepted(id,arrival,submit,busy==1);
        if (detector.enabled()) {
            if (!before) {
                if (!first) first=submit;
                ++starts;
            }
            ++active;
        } else if (before) ++stops;
        prevId=id;
        prevSubmit=submit;
    }
    if (!std::cin.eof() || !count) return 2;
    std::cout<<count<<' '<<starts<<' '<<stops<<' '<<first<<' '<<active<<'\n';
}
