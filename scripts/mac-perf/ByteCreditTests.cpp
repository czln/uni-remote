// Offline unit tests for ur::ByteCredit and ur::ConfirmClock 64-slot capacity.
#include "ByteCredit.hpp"
#include "ConfirmClock.hpp"
#include <cassert>
#include <cstdio>

#ifdef NDEBUG
#error "Run ByteCreditTests with assertions enabled"
#endif

using ur::ByteCredit;
using ur::ConfirmClock;

static void checkBudgetAndHorizonBounds() {
    // Budget covers 1.5x VBR peak across horizonUs (20 ms + 2 frame periods):
    // kbps * horizonUs * 3 / 16000, clamped to [224 KiB, 608 KiB] = [229,376, 622,592] bytes.
    ByteCredit zero(60, 0);
    assert(zero.budget() == 224ULL * 1024);
    ByteCredit low(60, 1000);
    assert(low.budget() == 224ULL * 1024);
    assert(low.horizon() == 53333ULL);
    ByteCredit belowFloor(60, 22000); // 219,998 < 224 KiB
    assert(belowFloor.budget() == 224ULL * 1024);

    // Exact scaling across shipping 40 / 60 / 100 Mbps tiers.
    ByteCredit mbps40(60, 40000);
    assert(mbps40.horizon() == 53333ULL);
    assert(mbps40.budget() == 399'997ULL);

    ByteCredit mbps60(60, 60000);
    assert(mbps60.horizon() == 53333ULL);
    assert(mbps60.budget() == 599'996ULL);

    ByteCredit mbps60_120fps(120, 60000);
    assert(mbps60_120fps.horizon() == 36666ULL);
    assert(mbps60_120fps.budget() == 412'492ULL);

    // 4K120 @ 100 Mbps (687,487) clamps cleanly at the proven 608 KiB stall ceiling.
    ByteCredit mbps100(120, 100000);
    assert(mbps100.horizon() == 36666ULL);
    assert(mbps100.budget() == 608ULL * 1024);

    ByteCredit aboveCeiling(120, 110000);
    assert(aboveCeiling.budget() == 608ULL * 1024);
    ByteCredit ceiling(120, 160000);
    assert(ceiling.budget() == 608ULL * 1024);

    // Edge FPS inputs clamp horizon to [30ms, 60ms] without divide-by-zero.
    ByteCredit fps0(0, 60000);
    assert(fps0.horizon() == 60000ULL);
    assert(fps0.budget() == 608ULL * 1024);
    ByteCredit fps30(30, 40000);
    assert(fps30.horizon() == 60000ULL);
    assert(fps30.budget() == 450'000ULL);
    ByteCredit fps1000(1000, 60000);
    assert(fps1000.horizon() == 30000ULL);
    assert(fps1000.budget() == 337'500ULL);
}

static void checkPureAckReleaseNoTimeExpiry() {
    ByteCredit credit(60, 60000); // 599,996 byte budget (~600 KB)
    assert(credit.budget() == 599'996ULL);
    const uint64_t halfOver = credit.budget() / 2 + 1024;
    const uint64_t t0 = 1'000'000ULL;
    assert(credit.admit(t0));

    // A normal 4K60 60-80 Mbps VBR burst (two 200 KB frames overlapping within
    // a 10-13 ms LAN ACK window = 400 KB) must stay admitted without skipCredit.
    credit.record(1, t0, 200'000ULL);
    assert(credit.admit(t0 + 1000));
    credit.record(2, t0 + 16667, 200'000ULL);
    assert(credit.admit(t0 + 17000));
    credit.acknowledged(2, t0 + 25000);

    // Record two frames whose sum exceeds budgetBytes.
    credit.record(3, t0 + 30000, halfOver);
    assert(credit.admit(t0 + 31000));
    credit.record(4, t0 + 46667, halfOver);
    assert(!credit.admit(t0 + 50000));

    // Critical invariant: TCP frames MUST NEVER time-expire into kernel bufferbloat.
    for (uint64_t deltaUs : {50'000ULL, 100'000ULL, 500'000ULL, 5'000'000ULL, 3'600'000'000ULL}) {
        assert(!credit.admit(t0 + 50000 + deltaUs));
    }

    // Only an ACK releases credit.
    credit.acknowledged(3, t0 + 4'000'000'000ULL);
    assert(credit.admit(t0 + 4'000'000'000ULL));

    // Cumulative ACK clears multiple frames at once.
    credit.record(5, t0 + 4'000'010'000ULL, halfOver);
    assert(!credit.admit(t0 + 4'000'020'000ULL));
    credit.acknowledged(5, t0 + 4'000'030'000ULL);
    assert(credit.admit(t0 + 4'000'030'000ULL));

    // Exact budget boundary: budget - 1 still admits, reaching budget blocks until ACK.
    credit.record(6, t0 + 4'000'040'000ULL, credit.budget() - 1);
    assert(credit.admit(t0 + 4'000'041'000ULL));
    credit.record(7, t0 + 4'000'042'000ULL, 1);
    assert(!credit.admit(t0 + 4'000'043'000ULL));
    assert(!credit.admit(t0 + 9'000'000'000ULL));
    credit.acknowledged(6, t0 + 9'000'001'000ULL);
    assert(credit.admit(t0 + 9'000'001'000ULL));
}

static void checkLargeIdrAdmissionWhenEmpty() {
    ByteCredit credit(120, 100000); // 600,000 byte budget
    const uint64_t t0 = 5'000'000ULL;

    // Empty pipe always admits the next frame (including a giant IDR > budget).
    assert(credit.admit(t0));
    credit.record(1, t0, 1500ULL * 1024); // 1.5 MiB IDR
    assert(!credit.admit(t0 + 1000));
    assert(!credit.admit(t0 + 10'000'000ULL));

    // Once the giant IDR is ACKed, the pipe is empty and admits again.
    credit.acknowledged(1, t0 + 10'001'000ULL);
    assert(credit.admit(t0 + 10'001'000ULL));

    // A second giant IDR is also admitted cleanly when empty.
    credit.record(2, t0 + 10'002'000ULL, 2000ULL * 1024);
    assert(!credit.admit(t0 + 10'003'000ULL));
    credit.acknowledged(2, t0 + 10'020'000ULL);
    assert(credit.admit(t0 + 10'020'000ULL));
}

static void checkEightFrameSafetyCap() {
    ByteCredit credit(120, 100000); // 600,000 byte budget, maxInflight = 8
    const uint64_t t0 = 10'000'000ULL;

    // 7 tiny delta frames (70 KiB << 608 KiB) remain under cap.
    for (uint64_t seq = 1; seq <= 7; ++seq) {
        assert(credit.admit(t0 + seq * 8000));
        credit.record(seq, t0 + seq * 8000, 10ULL * 1024);
    }
    assert(credit.admit(t0 + 60'000));

    // 8th tiny frame hits the 8-frame safety cap despite tiny byte volume.
    credit.record(8, t0 + 64'000, 10ULL * 1024);
    assert(!credit.admit(t0 + 64'000));
    assert(!credit.admit(t0 + 60'000'000ULL)); // still never time-expires

    // Stale/duplicate ACKs do not release credit.
    credit.acknowledged(0, t0 + 60'001'000ULL);
    assert(!credit.admit(t0 + 60'001'000ULL));

    // ACKing frame 1 drops inflight to 7 -> immediately admitted.
    credit.acknowledged(1, t0 + 60'002'000ULL);
    assert(credit.admit(t0 + 60'002'000ULL));

    // Stale/duplicate/zero records are ignored safely.
    credit.record(0, t0 + 60'003'000ULL, 500ULL * 1024);
    credit.record(1, t0 + 60'003'000ULL, 500ULL * 1024);
    credit.record(8, t0 + 60'003'000ULL, 500ULL * 1024);
    credit.record(9, t0 + 60'003'000ULL, 0);
    assert(credit.admit(t0 + 60'003'000ULL));
}

static void checkDequeCapAndConfirmClock64() {
    // Recording beyond 64 unacked frames (if caller bypasses admit) stays balanced.
    ByteCredit credit(120, 100000);
    for (uint64_t seq = 1; seq <= 80; ++seq) {
        credit.record(seq, seq * 1000, 20ULL * 1024);
    }
    assert(!credit.admit(100'000));
    credit.acknowledged(80, 101'000);
    assert(credit.admit(101'000));

    // ConfirmClock holds 64 distinct in-flight frames without colliding.
    ConfirmClock clock;
    const uint64_t base = 1'000'000ULL;
    for (uint64_t seq = 1; seq <= 64; ++seq) {
        clock.remember(seq, base + seq * 1000, uint32_t(1000 + seq), seq * 10);
    }
    for (uint64_t seq = 1; seq <= 64; ++seq) {
        auto got = clock.take(seq, base + 200'000);
        assert(got.has_value());
        assert(got->seq == seq);
        assert(got->encoded == base + seq * 1000);
        assert(got->bytes == 1000 + seq);
        assert(got->source == seq * 10);
        assert(!clock.take(seq, base + 200'000).has_value());
    }
}

int main() {
    checkBudgetAndHorizonBounds();
    checkPureAckReleaseNoTimeExpiry();
    checkLargeIdrAdmissionWhenEmpty();
    checkEightFrameSafetyCap();
    checkDequeCapAndConfirmClock64();
    std::puts("PASS ByteCredit and 64-slot ConfirmClock unit tests");
    return 0;
}
