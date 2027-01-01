// Only generated luma planes and sequence numbers. No app, screen, socket
// or login service is opened. Run with -std=c++20, assertions enabled.
#include "../../native/mac/LoginVisibility.hpp"
#include "preview/Preview.hpp"
#include <cassert>
#include <cstdio>
#include <vector>
#ifdef NDEBUG
#error "LoginVisibilityTests requires assertions"
#endif

static void surfaces(size_t width,size_t height) {
    const size_t stride=width+37;
    std::vector<uint8_t> plane(stride*height,0);
    const auto check=[&]{ return ur::loginHasDetail(plane.data(),stride,width,height); };
    assert(!check());
    for (int grey:{16,128,235,255}) {
        for (size_t y=0;y<height;++y)
            std::fill_n(plane.data()+y*stride,width,grey);
        assert(!check());  // Contrasting row padding is not visible.
    }
    for (size_t y=0;y<height;++y) for (size_t x=0;x<width;++x)
        plane[y*stride+x]=uint8_t(16+(x*7+y*3)%12);
    plane[(height/2)*stride+width/2]=235;
    assert(!check());  // Noise and an isolated outlier.
    for (size_t y=0;y<height;++y) for (size_t x=0;x<width;++x)
        plane[y*stride+x]=(x<width/4 || x>=width*3/4) ? 16 : 128;
    assert(!check());  // Vertical bars around a uniform field.
    for (size_t y=0;y<height;++y)
        std::fill_n(plane.data()+y*stride,width,(y<height/4 || y>=height*3/4) ? 16 : 128);
    assert(!check());
    for (size_t y=height/4;y<height*3/4;++y)
        std::fill_n(plane.data()+y*stride+width/4,width/2,235);
    assert(check());
    assert(!ur::loginHasDetail(nullptr,stride,width,height));
    assert(!ur::loginHasDetail(plane.data(),width-1,width,height));
    assert(!ur::loginHasDetail(plane.data(),SIZE_MAX,width,height));
    assert(!ur::loginHasDetail(plane.data(),stride,0,height));
    assert(!ur::loginHasDetail(plane.data(),stride,width,1081));
}

static void captureAdmission() {
    using Guard=ur::LoginCaptureGuard;
    using Action=Guard::Action;
    Guard idle;
    assert(!idle.expire());
    assert(idle.observe(false)==Action::startDeadline);
    assert(idle.expire());  // No later frame is necessary.
    assert(!idle.expire() && idle.observe(true)==Action::discard);
    Guard flicker;
    assert(flicker.observe(false)==Action::startDeadline);
    for (int i=0;i<90;++i) assert(flicker.observe(false)==Action::discard);
    assert(flicker.observe(true)==Action::encode);
    assert(!flicker.expire()); // An old timer can't close a recovered session.
    assert(flicker.observe(true)==Action::encode);
    assert(flicker.observe(false)==Action::stop);
    assert(flicker.observe(true)==Action::discard);
    Guard inFlight;
    assert(inFlight.observe(true)==Action::encode);
    assert(inFlight.observe(false)==Action::stop); // Even before writer ready.
    assert(!inFlight.expire() && inFlight.observe(true)==Action::discard);
}

static void fullscreenViewport() {
    using State=ur::LoginViewport::State;
    ur::LoginViewport viewport;
    assert(viewport.state(0,false,true,true)==State::unavailable);
    assert(viewport.state(0,true,true,true)==State::visible);
    assert(viewport.state(0,true,false,false)==State::unavailable);
    viewport.willChange(100000);
    assert(viewport.state(200000,true,true,true)==State::pending);
    assert(viewport.state(200000,false,true,false)==State::unavailable);
    viewport.didChange(600000);
    assert(viewport.state(608000,true,false,false)==State::pending);
    assert(viewport.state(609000,true,true,false)==State::pending);
    assert(viewport.state(610000,true,true,true)==State::visible);
    assert(viewport.state(1600000,true,false,true)==State::unavailable);
    viewport.willChange(2000000);
    // A missing did-change notification cannot unlock an invisible surface.
    assert(viewport.state(4999999,true,true,true)==State::pending);
    assert(viewport.state(5000000,true,true,false)==State::pending);
    assert(viewport.state(5000000,true,false,false)==State::unavailable);
    assert(viewport.state(5000000,true,true,true)==State::visible);
    assert(viewport.state(5000000,false,true,true)==State::unavailable);
    // A subsequent transition supersedes the abandoned one's deadline.
    viewport.willChange(6000000);
    viewport.willChange(8800000);
    assert(viewport.state(9000000,true,true,true)==State::pending);
    assert(viewport.state(9000000,false,true,true)==State::unavailable);
    viewport.didChange(9100000);
    assert(viewport.state(9100000,true,true,true)==State::visible);
}

int main() {
    // Keep the even-pixel fit identical to resolveFormat in native-video.cjs.
    assert((preview::previewSize({0,0,2148,1080})==preview::Size{1920,964}));
    assert((preview::previewSize({0,0,2162,1080})==preview::Size{1920,958}));
    assert((preview::previewSize({0,0,1920,2140})==preview::Size{968,1080}));
    assert((preview::previewSize({0,0,2560,1415})==preview::Size{1920,1060}));
    captureAdmission();
    fullscreenViewport();
    surfaces(16,16);
    surfaces(1728,1080);
    surfaces(1920,1080);
    using Guard=ur::LoginVisibility;
    using Action=Guard::Action;
    Guard idle;
    assert(!idle.visible() && !idle.presented(0) && !idle.presented(1));
    assert(idle.decoded(1,false)==Action::startDeadline);
    assert(idle.decoded(2,false)==Action::discard && !idle.visible());
    assert(!idle.presented(1) && !idle.presented(2));
    assert(!idle.expire(2) && idle.expire(1));  // Blanks don't extend the timer.
    assert(idle.decoded(3,true)==Action::discard && !idle.presented(3));
    Guard transient;
    assert(transient.decoded(1,false)==Action::startDeadline);
    assert(transient.decoded(2,true)==Action::draw && !transient.visible());
    assert(transient.decoded(3,false)==Action::startDeadline);
    assert(!transient.expire(1) && !transient.presented(2));
    assert(transient.decoded(4,true)==Action::draw && !transient.expire(3));
    assert(transient.decoded(5,true)==Action::draw && !transient.presented(2));
    assert(!transient.visible() && transient.presented(4) && transient.visible());
    assert(transient.decoded(3,false)==Action::discard && transient.visible());
    assert(transient.decoded(6,false)==Action::stop && !transient.visible());
    assert(!transient.presented(5) && !transient.visible());
    assert(transient.decoded(7,true)==Action::discard);
    Guard fresh;
    assert(fresh.decoded(1,true)==Action::draw && !fresh.visible());
    assert(fresh.presented(1) && fresh.visible());
    std::puts("PASS synthetic blank surfaces and login presentation lifecycle");
}
