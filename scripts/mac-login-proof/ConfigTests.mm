// SCStreamConfiguration is a settings object only. No content or permission
// query. No SCStream, application, display or input device is opened.
#include "Config.h"
#include <cassert>
#include <cstdio>
#ifdef NDEBUG
#error "Assertions required"
#endif

static void check(preview::Rect rect,size_t w,size_t h) {
    auto c=preview::configuration(rect);
    assert(c && c.width==w && c.height==h && c.preservesAspectRatio);
    assert(!c.showsCursor && !c.capturesAudio && !c.includeChildWindows);
    if (@available(macOS 15.0,*)) assert(!c.captureMicrophone);
    assert(c.ignoreShadowsSingleWindow && c.ignoreShadowsDisplay);
    assert(c.pixelFormat==kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange);
    assert(CMTimeCompare(c.minimumFrameInterval,CMTimeMake(1,30))==0);
}

int main() {
    @autoreleasepool {
        check({1920,0,2560,1600},1728,1080);
        check({-3840,0,3840,2160},1920,1080);
        check({0,0,1280,720},1280,720);
        assert(!preview::configuration({0,0,0,1024}));
        assert(!preview::configuration({0,0,16,16384}));
        puts("PASS ScreenCaptureKit settings readback, bounded preview without audio or child windows");
    }
}
