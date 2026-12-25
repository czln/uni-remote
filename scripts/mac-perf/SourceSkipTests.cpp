// Pure policy test. No capture session, app, clock, socket or display.
#include "../../native/mac/SourceSkip.hpp"
#include <cassert>
#include <initializer_list>

using ur::SkipCause;
using ur::SourceSkip;

int main() {
    SourceSkip slot;
    auto expect=[&](bool pending,bool skipped,bool coalesced,SkipCause reason) {
        const auto result=slot.replace(pending);
        assert(result.skipped==skipped && result.coalesced==coalesced && result.cause==reason);
    };
    expect(false,false,false,SkipCause::other);
    for (const auto cause:{SkipCause::credit,SkipCause::latest,SkipCause::encoder,SkipCause::admission}) {
        // Multiple wakes with changing constraints still replace only one image.
        for (int i=0;i<50;++i) {
            slot.beginAttempt(false);
            slot.blocked(SkipCause::credit);
        }
        slot.beginAttempt(false);
        slot.blocked(cause);
        expect(true,true,false,cause);
        expect(true,true,false,SkipCause::other); // new image, no inherited cause

        slot.beginAttempt(false);
        slot.blocked(cause);
        slot.beginAttempt(true);
        expect(true,false,true,SkipCause::other);

        slot.beginAttempt(true);
        slot.beginAttempt(false);
        slot.blocked(cause);
        expect(true,true,false,cause);

        // A held image was eventually accepted. A subsequent asynchronous
        // codec drop is accounted for separately by the completion callback.
        slot.beginAttempt(false);
        slot.blocked(cause);
        slot.beginAttempt(false);
        expect(false,false,false,SkipCause::other);
    }
    slot.beginAttempt(true);
    expect(false,false,false,SkipCause::other);
}
