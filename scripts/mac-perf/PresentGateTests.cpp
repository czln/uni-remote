// Pure-C++ offline unit tests for ur::PresentGate.
// Zero Apple framework dependencies; assertions must remain enabled.
#include "PresentGate.hpp"
#include "HudRedraw.hpp"
#include <cassert>
#include <cstdint>
#include <cstdio>
#include <limits>
#include <optional>
#include <vector>

#ifdef NDEBUG
#error "Run PresentGateTests with assertions enabled"
#endif

using ur::PresentGate;

namespace {

void testIdleImmediateSubmit() {
    PresentGate disabled;
    assert(!disabled.enabled);
    assert(disabled.pendingTicket == 0);
    assert(disabled.canSubmitVideo());
    assert(disabled.canSubmitHud());
    assert(disabled.beginVideoPresent() == 0);
    assert(disabled.pendingTicket == 0);

    PresentGate gate(true);
    assert(gate.enabled);
    assert(gate.canSubmitVideo());
    assert(gate.canSubmitHud());

    const uint64_t t1 = gate.beginVideoPresent();
    assert(t1 == 1);
    assert(gate.pendingTicket == 1);
    assert(!gate.canSubmitVideo());
    assert(!gate.canSubmitHud());

    assert(gate.completePresent(t1));
    assert(gate.pendingTicket == 0);
    assert(gate.canSubmitVideo());
    assert(gate.canSubmitHud());

    const uint64_t t2 = gate.beginVideoPresent();
    assert(t2 == 2);
    assert(gate.completePresent(t2));
    assert(gate.canSubmitVideo());
}

void testTwoFrameBurstHoldAndDrain() {
    PresentGate gate(true);
    std::optional<uint64_t> latest;
    uint64_t inFlightFrame = 0;
    uint64_t inFlightTicket = 0;
    uint64_t droppedOverwrite = 0;
    uint64_t droppedDiscard = 0;
    std::vector<uint64_t> presented;

    auto schedule = [&]() {
        if (!latest || !gate.canSubmitVideo()) return;
        if (inFlightTicket != 0) ++droppedDiscard;
        inFlightFrame = *latest;
        latest.reset();
        inFlightTicket = gate.beginVideoPresent();
    };
    auto publish = [&](uint64_t seq) {
        if (latest) ++droppedOverwrite;
        latest = seq;
        schedule();
    };
    auto onPresented = [&](uint64_t ticket) {
        if (!gate.completePresent(ticket)) return;
        presented.push_back(inFlightFrame);
        inFlightFrame = 0;
        inFlightTicket = 0;
        schedule();
    };

    // Single 2-frame micro-burst: Frame 1 submits immediately, Frame 2 waits
    // in latest, then drains the instant Frame 1's presentedHandler fires.
    publish(1);
    assert(inFlightFrame == 1 && inFlightTicket == 1 && !latest.has_value());
    publish(2);
    assert(inFlightFrame == 1 && inFlightTicket == 1 && latest == 2);
    assert(droppedOverwrite == 0 && droppedDiscard == 0);

    onPresented(1);
    assert(presented.size() == 1 && presented[0] == 1);
    assert(inFlightFrame == 2 && inFlightTicket == 2 && !latest.has_value());

    onPresented(2);
    assert(presented.size() == 2 && presented[1] == 2);
    assert(inFlightTicket == 0 && !latest.has_value());
    assert(droppedOverwrite == 0 && droppedDiscard == 0);

    // 500 back-to-back 2-frame micro-bursts (1000 frames): 0 drops, 0 discards.
    uint64_t seq = 3;
    for (int i = 0; i < 500; ++i) {
        publish(seq++);
        const uint64_t firstTicket = inFlightTicket;
        publish(seq++);
        assert(latest.has_value());
        onPresented(firstTicket);
        const uint64_t secondTicket = inFlightTicket;
        assert(secondTicket > firstTicket && !latest.has_value());
        onPresented(secondTicket);
    }
    assert(presented.size() == 1002);
    assert(droppedOverwrite == 0 && droppedDiscard == 0);
}

void testThreeFrameBurstBoundedLatency() {
    PresentGate gate(true);
    std::optional<uint64_t> latest;
    uint64_t inFlightFrame = 0;
    uint64_t inFlightTicket = 0;
    uint64_t droppedOverwrite = 0;
    std::vector<uint64_t> presented;

    auto schedule = [&]() {
        if (!latest || !gate.canSubmitVideo()) return;
        inFlightFrame = *latest;
        latest.reset();
        inFlightTicket = gate.beginVideoPresent();
    };
    auto publish = [&](uint64_t seq) {
        if (latest) ++droppedOverwrite;
        latest = seq;
        schedule();
    };
    auto onPresented = [&](uint64_t ticket) {
        if (!gate.completePresent(ticket)) return;
        presented.push_back(inFlightFrame);
        inFlightFrame = 0;
        inFlightTicket = 0;
        schedule();
    };

    // Frame 1 is in flight; Frames 2, 3, 4 arrive during a stall.
    // latest keeps only the newest (Frame 4), strictly bounding latency <= 1 frame.
    publish(1);
    publish(2);
    publish(3);
    publish(4);
    assert(inFlightFrame == 1 && latest == 4 && droppedOverwrite == 2);

    onPresented(inFlightTicket);
    assert(inFlightFrame == 4 && !latest.has_value());
    onPresented(inFlightTicket);
    assert(presented.size() == 2 && presented[0] == 1 && presented[1] == 4);
    assert(gate.canSubmitVideo());
}

void testStaleTicketRejection() {
    PresentGate gate(true);

    // Zero and unknown tickets while idle.
    assert(!gate.completePresent(0));
    assert(!gate.completePresent(1));
    assert(!gate.completePresent(42));

    // Unknown/future tickets while pending must NOT clear pendingTicket.
    const uint64_t t1 = gate.beginVideoPresent();
    assert(!gate.completePresent(0));
    assert(!gate.completePresent(t1 + 1));
    assert(!gate.completePresent(999));
    assert(!gate.canSubmitVideo());

    // Post-complete double-completion must return false (immune to underflow).
    assert(gate.completePresent(t1));
    assert(!gate.completePresent(t1));
    assert(gate.pendingTicket == 0);

    // Post-timeout: guard timer completes t2, Frame 3 begins t3, late handler
    // for t2 arrives and MUST be rejected without disturbing t3.
    const uint64_t t2 = gate.beginVideoPresent();
    assert(gate.completePresent(t2)); // guard timeout
    const uint64_t t3 = gate.beginVideoPresent();
    assert(t3 > t2);
    assert(!gate.completePresent(t2)); // late presentedHandler for t2
    assert(!gate.canSubmitVideo() && gate.pendingTicket == t3);
    assert(gate.completePresent(t3));
    assert(gate.canSubmitVideo());

    // Post-reset: reset clears pendingTicket & hudDeferred but keeps nextTicket
    // strictly monotonic so pre-reset tickets can NEVER match post-reset ones.
    const uint64_t t4 = gate.beginVideoPresent();
    gate.deferHud();
    assert(gate.hudDeferred);
    gate.reset();
    assert(gate.pendingTicket == 0 && !gate.hudDeferred && gate.canSubmitVideo());
    assert(!gate.completePresent(t4));
    const uint64_t t5 = gate.beginVideoPresent();
    assert(t5 > t4);
    assert(!gate.completePresent(t4));
    assert(gate.completePresent(t5));

    // Hypothetical uint64_t wraparound must skip 0 and issue a valid non-zero ticket.
    gate.nextTicket = std::numeric_limits<uint64_t>::max();
    const uint64_t wrapped = gate.beginVideoPresent();
    assert(wrapped == 1);
    assert(!gate.canSubmitVideo());
    assert(gate.completePresent(wrapped));
}

void testHudDeferralAndDrain() {
    PresentGate gate(true);

    // While idle, HUD submits immediately; deferHud is a no-op.
    assert(gate.canSubmitHud());
    gate.deferHud();
    assert(!gate.hudDeferred);
    assert(!gate.takeDeferredHud());

    // While video is pending, HUD is blocked and deferred until video completes.
    const uint64_t t1 = gate.beginVideoPresent();
    assert(!gate.canSubmitHud());
    gate.deferHud();
    assert(gate.hudDeferred);
    // Cannot consume deferred HUD while video is still pending (must not lose it).
    assert(!gate.takeDeferredHud());
    assert(gate.hudDeferred);

    assert(gate.completePresent(t1));
    assert(gate.canSubmitHud());
    assert(gate.takeDeferredHud());
    assert(!gate.hudDeferred);
    assert(!gate.takeDeferredHud()); // consumed once

    // If a new video frame supersedes the deferred HUD, beginVideoPresent clears
    // hudDeferred because the new video render pass already composites the HUD.
    const uint64_t t2 = gate.beginVideoPresent();
    gate.deferHud();
    assert(gate.hudDeferred);
    assert(gate.completePresent(t2));
    const uint64_t t3 = gate.beginVideoPresent();
    assert(!gate.hudDeferred);
    assert(gate.completePresent(t3));
    assert(!gate.takeDeferredHud());

    // clearDeferredHud drops stale deferred state (e.g., exiting fullscreen).
    const uint64_t t4 = gate.beginVideoPresent();
    gate.deferHud();
    assert(gate.hudDeferred);
    gate.clearDeferredHud();
    assert(!gate.hudDeferred);
    assert(gate.completePresent(t4));
    assert(!gate.takeDeferredHud());
}

void testDisplaySyncBypassAndToggle() {
    // displaySync == true (or login mode): gate disabled -> full bypass.
    PresentGate gate(false);
    assert(gate.canSubmitVideo() && gate.canSubmitHud());
    assert(gate.beginVideoPresent() == 0);
    assert(gate.canSubmitVideo() && gate.canSubmitHud());
    gate.deferHud();
    assert(!gate.hudDeferred && !gate.takeDeferredHud());
    assert(!gate.completePresent(0) && !gate.completePresent(1));

    // Live toggle: enable -> pending + deferred HUD -> disable -> drains cleanly.
    gate.setEnabled(true);
    const uint64_t t1 = gate.beginVideoPresent();
    assert(t1 == 1 && !gate.canSubmitVideo() && !gate.canSubmitHud());
    gate.deferHud();
    assert(gate.hudDeferred);

    gate.setEnabled(false); // e.g., user enabled displaySync=YES
    assert(gate.pendingTicket == 0);
    assert(gate.canSubmitVideo() && gate.canSubmitHud());
    assert(!gate.completePresent(t1)); // stale ticket from before toggle
    assert(gate.takeDeferredHud());    // deferred HUD drains immediately
    assert(!gate.takeDeferredHud());

    // Re-enable (displaySync=NO): ticket sequence remains monotonic.
    gate.setEnabled(true);
    const uint64_t t2 = gate.beginVideoPresent();
    assert(t2 > t1);
    assert(!gate.completePresent(t1));
    assert(gate.completePresent(t2));
}

void testGuardTimeoutMs() {
    const PresentGate gate(true);
    assert(gate.guardTimeoutMs(144) == 16);
    assert(gate.guardTimeoutMs(120) == 16);
    assert(gate.guardTimeoutMs(100) == 16);
    assert(gate.guardTimeoutMs(99) == 28);
    assert(gate.guardTimeoutMs(60) == 28);
    assert(gate.guardTimeoutMs(30) == 28);
    assert(gate.guardTimeoutMs(0) == 28);
    assert(gate.guardTimeoutMs(-1) == 28);
}

void testStaticHudRemoval() {
    ur::HudRedraw hud;
    // The last frame already contains the HUD. Close it after 10 ms and
    // repeat the clear during a layout update, without receiving more frames.
    auto first = hud.request(110000, 100000);
    assert(first.delayUs == 40000 && !first.redraw);
    auto repeat = hud.request(115000, 100000);
    assert(repeat.delayUs == 0 && !repeat.redraw);
    assert(hud.wake(150000, 100000).redraw);
    assert(!hud.wake(160000, 100000).redraw);

    // A new frame snapshots the latest overlay before the timer fires.
    assert(hud.request(200000, 200000).delayUs == 50000);
    hud.clear();
    auto consumed = hud.wake(250000, 208333);
    assert(!consumed.redraw && consumed.delayUs == 0);

    // A second change races a stale timer. Wait for quiet relative to the
    // newer frame and use only one timer even during rapid HUD updates.
    assert(hud.request(310000, 300000).delayUs == 40000);
    hud.clear();
    assert(hud.request(345000, 340000).delayUs == 0);
    auto rearmed = hud.wake(350000, 340000);
    assert(!rearmed.redraw && rearmed.delayUs == 40000);
    assert(hud.wake(390000, 340000).redraw);

    // Teardown cancels pending work. A long-static stream redraws at once.
    assert(hud.request(410000, 400000).delayUs == 40000);
    hud.clear();
    assert(!hud.wake(450000, 400000).redraw);
    assert(hud.request(500000, 400000).redraw);
}

} // namespace

int main() {
    testIdleImmediateSubmit();
    testTwoFrameBurstHoldAndDrain();
    testThreeFrameBurstBoundedLatency();
    testStaleTicketRejection();
    testHudDeferralAndDrain();
    testDisplaySyncBypassAndToggle();
    testGuardTimeoutMs();
    testStaticHudRemoval();
    std::puts("PASS PresentGate pure-C++ unit tests");
    return 0;
}
