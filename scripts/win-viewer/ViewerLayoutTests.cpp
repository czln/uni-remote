// Pure CPU tests. No windows, monitor access or input events.
#ifdef NDEBUG
#undef NDEBUG
#endif
#include "ViewerLayout.hpp"

#include <cassert>
#include <cmath>
#include <cstdio>
#include <initializer_list>
#include <limits>

using namespace ur::win::viewer_layout;

namespace {

void testVisibleWhileNegotiating() {
    const auto first = initial(1920, 1080, 1440, 960, 144);
    assert(first && first->image.width() == 1440 && first->image.height() == 810);
    assert(first->hud.left == 1 && first->hud.right == 1439);
    assert(first->hud.height() == first->image.height());
    assert(first->chrome.empty());
    const auto live = fit(1920, 1080, 1440, 960, 144, {0,51,960,589}, {}, {});
    assert(live && live->image == first->image);
    assert(live->hud.empty() && live->chrome.empty());
}

void testLetterboxAndCutouts() {
    const DipRect full{0,0,1280,720};
    // 16:10 desktop on a 16:9 monitor. The left bar is 64 DIP (80 pixels).
    const auto base = fit(2560, 1600, 1600, 900, 120, full, {}, {});
    assert(base && (base->image == PixelRect{80,0,1520,900}));
    const auto overlays = fit(2560, 1600, 1600, 900, 120, full,
                              {880.5,60.5,387.5,616.7}, {0,0,1280,51.5});
    assert(overlays && overlays->image == base->image);
    assert((overlays->hud == PixelRect{1020,75,1440,847}));
    assert((overlays->chrome == PixelRect{0,0,1440,65}));
    const auto outside = fit(2560, 1600, 1600, 900, 120, full, {0,0,60,500}, {1216,2,64,4});
    assert(outside && outside == base);

    // A chrome strip fully inside the top black bar has no intersection.
    const auto shortVideo = fit(3840,2160,1280,1024,96,{0,0,1280,1024},
                                {100,142,110,60},{0,0,1280,100});
    assert(shortVideo && (shortVideo->image == PixelRect{0,152,1280,872}));
    assert(shortVideo->chrome.empty());
    assert((shortVideo->hud == PixelRect{100,0,210,50}));
}

void testParentResizedBeforeLayout() {
    const DipRect previous{0,51,1280,720};
    const auto narrower = fit(1920,1080,960,771,96,previous,{},{});
    assert(narrower && (narrower->image == PixelRect{0,141,960,681}));
    const auto shorter = fit(1920,1080,1280,591,96,previous,{},{});
    assert(shorter && (shorter->image == PixelRect{160,51,1120,591}));
    const auto scaled = fit(1920,1080,1920,1230,192,previous,{},{});
    assert(scaled && (scaled->image == PixelRect{0,126,1920,1206}));
}

void testMapping() {
    constexpr int sources[][2] = {{1920,1080},{2560,1600},{3024,1964},{3840,2160},
                                  {3520,1980},{1080,1920}};
    for (const auto &source : sources) {
        for (unsigned dpi : {96u,120u,144u,168u,192u,240u,288u,384u}) {
            const double ratio = dpi/96.0;
            for (const DipRect view : {DipRect{0,0,1920,1080}, DipRect{0,51,1229.75,775.25},
                                       DipRect{5.25,82.5,993.375,530.625}}) {
                const int w = static_cast<int>(std::ceil((view.x+view.width)*ratio));
                const int h = static_cast<int>(std::ceil((view.y+view.height)*ratio));
                const auto p = fit(source[0],source[1],w,h,dpi,view,{}, {});
                assert(p && !p->image.empty());
                const auto image = p->image;
                assert(image.left>=0 && image.right<=w && image.top>=0 && image.bottom<=h);
                // Compare the normalized pointer model to child-window pixels
                // across both image axes, including both distant edges.
                const double fitScale = std::min(view.width/source[0],view.height/source[1]);
                for (const double f : {0.,0.25,0.5,0.75,1.}) {
                    const double cssX = view.x + view.width/2 + (f-0.5)*fitScale*source[0];
                    const double cssY = view.y + view.height/2 + (f-0.5)*fitScale*source[1];
                    assert(std::abs(cssX*ratio - (image.left + f*image.width())) <= 0.500001);
                    assert(std::abs(cssY*ratio - (image.top + f*image.height())) <= 0.500001);
                }
            }
        }
    }
}

void testInvalid() {
    const DipRect good{0,51,960,589};
    assert(!initial(1920,1080,960,640,0));
    assert(!initial(1920,1080,0,640,96));
    assert(!fit(0,1080,960,640,96,good,{},{}));
    assert(!fit(1920,1080,960,640,9999,good,{},{}));
    assert(!fit(1920,1080,960,640,96,{1000,0,960,589},{},{}));
    assert(!fit(1920,1080,960,640,96,{0,0,0,320},{},{}));
    for (const auto invalid : {-1.0, 32769.0, std::numeric_limits<double>::quiet_NaN(),
                               std::numeric_limits<double>::infinity()}) {
        const DipRect bad{invalid,0,25,200};
        assert(!fit(1920,1080,960,640,96,bad,{},{}));
        assert(!fit(1920,1080,960,640,96,good,bad,{}));
        assert(!fit(1920,1080,960,640,96,good,{},bad));
    }
}

} // namespace

int main() {
    testVisibleWhileNegotiating();
    testLetterboxAndCutouts();
    testParentResizedBeforeLayout();
    testMapping();
    testInvalid();
    std::puts("PASS Windows viewer layout, overlays, pointer alignment and fractional DPI");
}
