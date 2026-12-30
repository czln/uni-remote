// Pure-C++ offline unit tests for preview::classifyOverlay.
// Zero Apple framework dependencies; assertions must remain enabled.
#include "preview/OverlayPolicy.hpp"
#include "preview/Wallpaper.hpp"
#include <cassert>
#include <cstdio>
#include <limits>

#ifdef NDEBUG
#error "Run OverlayPolicyTests with assertions enabled"
#endif

using preview::OverlayKind;
using preview::OverlayWindow;
using preview::Rect;
using preview::Role;
using preview::classifyOverlay;

namespace {

constexpr int64_t kCursorLayer = 2147483630;
constexpr int64_t kDockLayer = 20;
constexpr int64_t kStatusLayer = 25;

void testSystemCursor() {
    const Rect hd{0, 0, 1920, 1080};
    const Rect minContent{0, 0, 640, 480};

    // Allowed sizes (1x1..64x64) at cursorLayer on >=640x480 for both roles.
    for (Role role : {Role::lockedAqua, Role::loginWindow}) {
        for (Rect content : {minContent, hd}) {
            for (double sz : {1.0, 15.0, 16.0, 32.0, 64.0}) {
                for (bool onScreen : {true, false}) {
                    const OverlayWindow cursor{{100, 200, sz, sz}, kCursorLayer, onScreen};
                    assert(classifyOverlay(role, cursor, content, kCursorLayer, kDockLayer, kStatusLayer) ==
                           OverlayKind::systemCursor);
                }
            }
            const OverlayWindow rectCursor{{0, 0, 1, 64}, kCursorLayer, true};
            assert(classifyOverlay(role, rectCursor, content, kCursorLayer, kDockLayer, kStatusLayer) ==
                   OverlayKind::systemCursor);
            const OverlayWindow wideCursor{{0, 0, 64, 1}, kCursorLayer, true};
            assert(classifyOverlay(role, wideCursor, content, kCursorLayer, kDockLayer, kStatusLayer) ==
                   OverlayKind::systemCursor);
        }
    }

    // Rejected: size > 64 or < 1, wrong layer, content < 640x480, non-finite coords.
    for (Role role : {Role::lockedAqua, Role::loginWindow}) {
        assert(classifyOverlay(role, {{10, 10, 65, 32}, kCursorLayer, true}, hd,
                               kCursorLayer, kDockLayer, kStatusLayer) == OverlayKind::none);
        assert(classifyOverlay(role, {{10, 10, 32, 65}, kCursorLayer, true}, hd,
                               kCursorLayer, kDockLayer, kStatusLayer) == OverlayKind::none);
        assert(classifyOverlay(role, {{10, 10, 0, 16}, kCursorLayer, true}, hd,
                               kCursorLayer, kDockLayer, kStatusLayer) == OverlayKind::none);
        assert(classifyOverlay(role, {{10, 10, 16, 0}, kCursorLayer, true}, hd,
                               kCursorLayer, kDockLayer, kStatusLayer) == OverlayKind::none);
        assert(classifyOverlay(role, {{10, 10, -16, 16}, kCursorLayer, true}, hd,
                               kCursorLayer, kDockLayer, kStatusLayer) == OverlayKind::none);

        assert(classifyOverlay(role, {{10, 10, 32, 32}, kCursorLayer - 1, true}, hd,
                               kCursorLayer, kDockLayer, kStatusLayer) == OverlayKind::none);
        assert(classifyOverlay(role, {{10, 10, 32, 32}, 21, true}, hd,
                               kCursorLayer, kDockLayer, kStatusLayer) == OverlayKind::none);
        assert(classifyOverlay(role, {{10, 10, 32, 32}, 2004, true}, hd,
                               kCursorLayer, kDockLayer, kStatusLayer) == OverlayKind::none);

        assert(classifyOverlay(role, {{10, 10, 32, 32}, kCursorLayer, true}, {0, 0, 639, 480},
                               kCursorLayer, kDockLayer, kStatusLayer) == OverlayKind::none);
        assert(classifyOverlay(role, {{10, 10, 32, 32}, kCursorLayer, true}, {0, 0, 640, 479},
                               kCursorLayer, kDockLayer, kStatusLayer) == OverlayKind::none);

        const double nan = std::numeric_limits<double>::quiet_NaN();
        const double inf = std::numeric_limits<double>::infinity();
        assert(classifyOverlay(role, {{nan, 10, 32, 32}, kCursorLayer, true}, hd,
                               kCursorLayer, kDockLayer, kStatusLayer) == OverlayKind::none);
        assert(classifyOverlay(role, {{10, inf, 32, 32}, kCursorLayer, true}, hd,
                               kCursorLayer, kDockLayer, kStatusLayer) == OverlayKind::none);
        assert(classifyOverlay(role, {{200000, 10, 32, 32}, kCursorLayer, true}, hd,
                               kCursorLayer, kDockLayer, kStatusLayer) == OverlayKind::none);
    }
}

void testLockScreenNotificationAllowed() {
    const Rect hd{0, 0, 1920, 1080};
    const Rect secondary{1920, 0, 2560, 1440};
    const Rect minContent{0, 0, 640, 480};

    // Allowed on Role::lockedAqua with onScreen=true, exact bounds==content, layers 20..25
    // (covers macOS 26.5.2 layer 21 and macOS 27.3.1 layer 23).
    for (Rect content : {hd, secondary, minContent}) {
        for (int64_t layer : {int64_t{20}, int64_t{21}, int64_t{22}, int64_t{23}, int64_t{24}, int64_t{25}}) {
            const OverlayWindow nc{content, layer, true};
            assert(classifyOverlay(Role::lockedAqua, nc, content, kCursorLayer, kDockLayer, kStatusLayer) ==
                   OverlayKind::lockScreenNotification);
        }
    }
}

void testLockScreenNotificationRejected() {
    const Rect hd{0, 0, 1920, 1080};

    // Never allowed for Role::loginWindow (pre-login / UniLoginAgent).
    for (int64_t layer : {int64_t{20}, int64_t{21}, int64_t{23}, int64_t{24}, int64_t{25}}) {
        const OverlayWindow nc{hd, layer, true};
        assert(classifyOverlay(Role::loginWindow, nc, hd, kCursorLayer, kDockLayer, kStatusLayer) ==
               OverlayKind::none);
    }

    // Rejected when onScreen == false.
    for (int64_t layer : {int64_t{21}, int64_t{23}}) {
        assert(classifyOverlay(Role::lockedAqua, {hd, layer, false}, hd,
                               kCursorLayer, kDockLayer, kStatusLayer) == OverlayKind::none);
    }

    // Rejected on wrong layers (normal, just below dock, just above status, screensaver,
    // shield, loginwindow, desktop widget, cursor).
    for (int64_t badLayer : {int64_t{-2147483601}, int64_t{0}, int64_t{19}, int64_t{26},
                             int64_t{1000}, int64_t{2001}, int64_t{2004}, kCursorLayer}) {
        assert(classifyOverlay(Role::lockedAqua, {hd, badLayer, true}, hd,
                               kCursorLayer, kDockLayer, kStatusLayer) == OverlayKind::none);
    }

    // Rejected on partial, oversized, or shifted bounds.
    const Rect badBounds[] = {
        {0, 0, 960, 1080},
        {0, 0, 1920, 540},
        {258, 38, 180, 180},
        {1500, 30, 360, 180},
        {0, 0, 1921, 1080},
        {0, 0, 1920, 1081},
        {-15000, -15000, 30000, 30000},
        {1, 0, 1920, 1080},
        {0, 1, 1920, 1080},
        {-1, 0, 1920, 1080},
        {1920, 0, 1920, 1080},
    };
    for (const Rect& b : badBounds) {
        assert(classifyOverlay(Role::lockedAqua, {b, 21, true}, hd,
                               kCursorLayer, kDockLayer, kStatusLayer) == OverlayKind::none);
        assert(classifyOverlay(Role::lockedAqua, {b, 23, true}, hd,
                               kCursorLayer, kDockLayer, kStatusLayer) == OverlayKind::none);
    }

    // Rejected when content < 640x480 or invalid.
    const Rect smallContents[] = {
        {0, 0, 639, 480},
        {0, 0, 640, 479},
        {0, 0, 320, 240},
        {0, 0, 0, 0},
        {std::numeric_limits<double>::quiet_NaN(), 0, 1920, 1080},
    };
    for (const Rect& c : smallContents) {
        assert(classifyOverlay(Role::lockedAqua, {c, 21, true}, c,
                               kCursorLayer, kDockLayer, kStatusLayer) == OverlayKind::none);
    }

    // Rejected if caller passes inverted dock/status range.
    assert(classifyOverlay(Role::lockedAqua, {hd, 21, true}, hd, kCursorLayer, 25, 20) ==
           OverlayKind::none);
}

void testLockedWallpaper() {
    using namespace preview;
    constexpr int64_t desktop=-2147483623;
    constexpr Rect bounds{-1920,0,1920,1080};
    const Source original{Role::lockedAqua,501,Output{1,bounds,true,true,false,false},
                          Window{11,101,bounds,true,true,true},Strategy::existingOutput};
    const Wallpaper wallpaper{{22,102,bounds},desktop-2};
    assert(wallpaper.eligible(original,desktop));
    auto source=original;
    source.strategy=Strategy::currentMain;
    assert(wallpaper.eligible(source,desktop));
    source.role=Role::loginWindow;
    assert(!wallpaper.eligible(source,desktop));
    source=original;source.output.reset();
    assert(!wallpaper.eligible(source,desktop));
    source=original;source.window.verified=false;
    assert(!wallpaper.eligible(source,desktop));
    source=original;source.output->bounds.x++;
    assert(!wallpaper.eligible(source,desktop));
    source=original;source.window.owner=Owner::securityAgent;
    assert(!wallpaper.eligible(source,desktop));
    for (const auto wrong:{desktop-3,desktop-1,desktop+1,kDockLayer,kCursorLayer}) {
        auto bad=wallpaper;bad.layer=wrong;
        assert(!bad.eligible(original,desktop));
    }
    auto changed=wallpaper;changed.target.bounds.x++;
    assert(!changed.eligible(original,desktop));
    changed=wallpaper;changed.target.pid=original.window.pid;
    assert(!changed.eligible(original,desktop));
    const auto login=original.window.login(),wall=wallpaper.target;
    const Target both[]{wall,login},reverse[]{login,wall},duplicate[]{wall,wall},third[]{login,wall,login};
    assert(wallpaper.matchesFilter(original,both) && wallpaper.matchesFilter(original,reverse));
    assert(!wallpaper.matchesFilter(original,duplicate) && !wallpaper.matchesFilter(original,third));
    assert(!wallpaper.matchesFilter(original,{both,1}));
    assert(!original.window.matchesFilter(both));
    assert(pointerOwner(login,{},PointerPoint{-200,50})==login.pid);
}

} // namespace

int main() {
    testSystemCursor();
    testLockScreenNotificationAllowed();
    testLockScreenNotificationRejected();
    testLockedWallpaper();
    std::puts("PASS overlay and restricted lock wallpaper policy");
    return 0;
}
