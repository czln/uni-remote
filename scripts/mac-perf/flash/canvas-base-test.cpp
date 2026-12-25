#include "../../../native/mac/flash/CanvasBase.hpp"
#include "../../../native/mac/ConfirmClock.hpp"
#include <cassert>

int main() {
    ur::ConfirmClock ledger;
    ur::flash::CanvasBase base;
    base.submitted(23,8000);
    ledger.remember(8,100,512,23);
    const auto ack=ledger.take(8,200);
    assert(ack && !base.matches(24,8,8,8,200));
    base.acknowledge(ack->seq,ack->source);
    assert(base.matches(24,8,8,8,201));
    assert(!base.matches(23,8,8,8,201));
    assert(!base.matches(24,8,8,7,201));
    assert(!base.matches(24,8,9,8,201));
    // A new source has entered VT, but it has not published a frame yet.
    // Replaying the old ACK may not validate it against the old canvas.
    base.submitted(26,9000);
    base.acknowledge(8,23);
    assert(!base.matches(27,8,8,8,301));
    assert(!base.matches(27,9,9,9,301));
    ledger.remember(9,400,512,26);
    const auto next=ledger.take(9,500);
    assert(next);
    base.acknowledge(next->seq,next->source);
    assert(base.matches(30,9,9,9,501));
    assert(base.remaining(501)==8499 && base.owns(26));
    assert(!base.matches(30,9,9,9,9000));
    assert(base.remaining(9000)==0);
    base={};
    base.acknowledge(9,26);
    assert(!base.owns(26) && !base.matches(30,9,9,9,601));
}
