// Source for a short, synthetic, process-window-only SCStream benchmark.
// No capture, event posting, screen reconfiguration or power assertions here.
#import <AppKit/AppKit.h>
#import <CoreText/CoreText.h>
#import <QuartzCore/QuartzCore.h>
#include <algorithm>
#include <cmath>
#include <cstring>

#ifdef UR_WINDOW_DIAGNOSTIC
#include "WindowCadence.hpp" // compile-time guard for this experiment
#endif

@interface URTestPanel : NSPanel
- (void)displayRefresh:(CADisplayLink *)sender;
@end

namespace {
URTestPanel *panel;
CALayer *rows;
CADisplayLink *displayLink;
NSRect backing;
CGDirectDisplayID display;
NSUInteger updates,transactions;
double startTime, refresh, updateRate, lastRefresh;
bool requirePrimary;
constexpr int rowHeight=28, cycle=20*rowHeight;
#ifdef UR_WINDOW_DIAGNOSTIC
bool continuous;
NSString *const scrollKey=@"fixture-scroll";

// The compositor interpolates one repeating animation. A successful setup
// counts as precisely one commit, regardless of the requested refresh rate.
bool animateScroll() {
    CABasicAnimation *scroll=[CABasicAnimation animationWithKeyPath:@"transform.translation.y"];
    scroll.fromValue=@0;
    scroll.toValue=@(-cycle);
    scroll.duration=cycle/420.;
    scroll.timingFunction=[CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionLinear];
    scroll.repeatCount=HUGE_VALF;
    const float rate=float(std::min(refresh,120.));
    scroll.preferredFrameRateRange=CAFrameRateRangeMake(rate,rate,rate);
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    [rows addAnimation:scroll forKey:scrollKey];
    [CATransaction commit];
    [CATransaction flush];
    if (![rows animationForKey:scrollKey]) return false;
    ++transactions;
    return true;
}
#endif

// Rasterize the strip once at native backing resolution. The strip repeats
// exactly at the scroll boundary, including the background of each row.
CALayer *textStrip(NSSize size,CGFloat scale) {
    const int w=int(size.width*scale), h=int((size.height+cycle)*scale);
    auto space=CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    if (!space) return nil;
    auto ctx=CGBitmapContextCreate(nullptr,w,h,8,0,space,kCGImageAlphaPremultipliedLast);
    CGColorSpaceRelease(space);
    if (!ctx) return nil;
    CGContextScaleCTM(ctx,scale,scale);
    auto font=CTFontCreateWithName(CFSTR("Menlo"),14,nullptr);
    if (!font) {CGContextRelease(ctx);return nil;}
    NSDictionary *attrs=@{(__bridge id)kCTFontAttributeName:(__bridge id)font,
                           (__bridge id)kCTForegroundColorFromContextAttributeName:@YES};
    for (int i=0;i*rowHeight<size.height+cycle;i++) {
        CGFloat y=i*rowHeight;
        if (i%2) CGContextSetRGBFillColor(ctx,.08,.16,.23,1);
        else CGContextSetRGBFillColor(ctx,.13,.22,.31,1);
        CGContextFillRect(ctx,CGRectMake(0,y,size.width,rowHeight));
        NSString *line=[NSString stringWithFormat:@"%02d   Uni Remote    |    Window capture test    |    Temporary animated text",i%20+1];
        NSAttributedString *label=[[NSAttributedString alloc] initWithString:line attributes:attrs];
        CTLineRef glyphs=CTLineCreateWithAttributedString((__bridge CFAttributedStringRef)label);
        CGContextSetRGBFillColor(ctx,.91,.96,1,1);
        for (int x=16;x<size.width;x+=640) {
            CGContextSetTextPosition(ctx,x,y+9);
            CTLineDraw(glyphs,ctx);
        }
        CFRelease(glyphs);
    }
    CFRelease(font);
    CGImageRef image=CGBitmapContextCreateImage(ctx);
    CGContextRelease(ctx);
    if (!image) return nil;
    CALayer *layer=[CALayer layer];
    layer.contentsScale=scale;
    layer.frame=CGRectMake(0,0,size.width,size.height+cycle);
    layer.contents=(__bridge id)image;
    CGImageRelease(image);
    return layer;
}

bool validSource() {
    return panel.windowNumber>0 && CGDisplayIsActive(display) &&
        (!requirePrimary || CGMainDisplayID()==display) &&
        [panel.screen.deviceDescription[@"NSScreenNumber"] unsignedIntValue]==display &&
        NSEqualRects(backing,[panel.contentView convertRectToBacking:panel.contentView.bounds]);
}

// The timestamp determines the scroll position, not the update count. A
// delayed callback advances directly to the current position without filling
// in missing frames or re-submitting an already consumed refresh.
bool acceptRefresh(double target) {
    if (!std::isfinite(target) || target<=lastRefresh) return false;
    lastRefresh=target;
    return true;
}

void submitScroll(double elapsed) {
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    rows.transform=CATransform3DMakeTranslation(0,-std::floor(std::fmod(420.*elapsed,cycle)),0);
    [CATransaction commit];
    ++transactions;
    [NSApp updateWindows];
    [CATransaction flush];
}

void closePanel() {
#ifdef UR_WINDOW_DIAGNOSTIC
    if (continuous) [rows removeAnimationForKey:scrollKey];
    continuous=false;
#endif
    [displayLink invalidate];
    displayLink=nil;
    [panel orderOut:nil];
    [panel close];
    panel=nil;
    rows=nil;
}
}

@implementation URTestPanel
- (BOOL)canBecomeKeyWindow { return NO; }
- (BOOL)canBecomeMainWindow { return NO; }
- (BOOL)canBecomeVisibleWithoutLogin { return NO; }
- (void)displayRefresh:(CADisplayLink *)sender {
    if (!NSThread.isMainThread || sender!=displayLink || self!=panel || !validSource()) return;
    const double target=sender.targetTimestamp;
    if (acceptRefresh(target)) submitScroll(target-startTime);
}
@end

#define TEST_API extern "C" __attribute__((visibility("default")))

TEST_API uint32_t ur_test_window_open(double *info,uint32_t count) {
    @autoreleasepool {
        if (!NSThread.isMainThread || panel || !info || count!=7) return 0;
#ifdef UR_WINDOW_DIAGNOSTIC
        const auto ca=getenv("UR_WINDOW_CA_ANIMATION");
        if (ca && (std::strcmp(ca,"1") || getenv("UR_WINDOW_DISPLAY_LINK") ||
                   getenv("UR_WINDOW_OVERSAMPLE") || !getenv("UR_REQUIRE_PRIMARY"))) return 0;
        continuous=ca!=nullptr;
#endif
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
        [NSApp finishLaunching];
        requirePrimary=getenv("UR_REQUIRE_PRIMARY")!=nullptr;
        const bool high=getenv("UR_WINDOW_120")!=nullptr;
        NSScreen *screen=high?nil:NSScreen.screens.firstObject;
        // A secondary monitor may already provide a high-refresh test mode.
        // Use only this app's pre-existing virtual displays. Never create,
        // reconfigure, promote or capture a display from this process.
        if (high) for (NSScreen *candidate in NSScreen.screens) {
            const auto id=[candidate.deviceDescription[@"NSScreenNumber"] unsignedIntValue];
            if (!CGDisplayIsActive(id) || CGDisplayVendorNumber(id)!=0x5552 ||
                CGDisplayModelNumber(id)!=0x1001) continue;
            auto mode=CGDisplayCopyDisplayMode(id);
            if (!mode) continue;
            const bool exact=CGDisplayModeGetPixelWidth(mode)==2560 &&
                CGDisplayModeGetPixelHeight(mode)==1600 &&
                std::abs(CGDisplayModeGetRefreshRate(mode)-120.)<1;
            CGDisplayModeRelease(mode);
            if (exact) { screen=candidate;break; }
        }
        if (!screen) return 0;
        display=[screen.deviceDescription[@"NSScreenNumber"] unsignedIntValue];
        if (((!high || requirePrimary) && display!=CGMainDisplayID()) || !CGDisplayIsActive(display)) return 0;
        auto mode=CGDisplayCopyDisplayMode(display);
        if (!mode) return 0;
        refresh=CGDisplayModeGetRefreshRate(mode);
        const double scale=screen.backingScaleFactor;
        const double maxWidth=std::min<double>(3840,CGDisplayModeGetPixelWidth(mode));
        const double maxHeight=std::min<double>(2160,CGDisplayModeGetPixelHeight(mode));
        CGDisplayModeRelease(mode);
        if (!std::isfinite(refresh) || refresh<1 || !std::isfinite(scale) || scale<1) return 0;
        const NSRect frame=screen.frame;
        const int aspect=high?10:9;
        const int unit=2*int(std::min({frame.size.width/16,frame.size.height/aspect,
                                      maxWidth/(16*scale),maxHeight/(aspect*scale)})/2);
        if (unit<1) return 0;
        const NSSize size=NSMakeSize(16*unit,aspect*unit);
        NSRect rect=NSMakeRect(std::floor(NSMidX(frame)-size.width/2),
                               std::floor(NSMidY(frame)-size.height/2),size.width,size.height);
        panel=[[URTestPanel alloc] initWithContentRect:rect
            styleMask:NSWindowStyleMaskBorderless|NSWindowStyleMaskNonactivatingPanel
            backing:NSBackingStoreBuffered defer:NO];
        if (!panel) return 0;
        panel.releasedWhenClosed=NO;
        panel.hidesOnDeactivate=NO;
        panel.canBecomeVisibleWithoutLogin=NO;
        panel.ignoresMouseEvents=YES;
        panel.hasShadow=NO;
        panel.opaque=YES;
        panel.excludedFromWindowsMenu=YES;
        panel.title=@"Uni Remote · 滚动文字采集测试";
        panel.contentView.wantsLayer=YES;
        panel.contentView.layer.masksToBounds=YES;
        rows=textStrip(size,scale);
        if (!rows) {closePanel();return 0;}
        [panel.contentView.layer addSublayer:rows];
        [panel orderBack:nil];
        [panel displayIfNeeded];
        [CATransaction flush];
        backing=[panel.contentView convertRectToBacking:panel.contentView.bounds];
        if (panel.windowNumber<=0 || !NSEqualSizes(panel.contentView.bounds.size,size) ||
            backing.size.width!=size.width*scale || backing.size.height!=size.height*scale ||
            panel.backingScaleFactor!=scale || panel.canBecomeVisibleWithoutLogin) {
            closePanel();return 0;
        }
        info[0]=backing.size.width; info[1]=backing.size.height;
        info[2]=size.width; info[3]=size.height; info[4]=scale; info[5]=refresh; info[6]=display==CGMainDisplayID()?1:0;
        updateRate=std::min(refresh,120.)*(getenv("UR_WINDOW_OVERSAMPLE")?2:1);
        updates=0;
        transactions=0;
        startTime=CACurrentMediaTime();
#ifdef UR_WINDOW_DIAGNOSTIC
        if (continuous && !animateScroll()) {closePanel();return 0;}
#endif
        const char *linkMode=getenv("UR_WINDOW_DISPLAY_LINK");
        if (linkMode && std::strcmp(linkMode,"1")==0) {
            lastRefresh=startTime;
            displayLink=[panel.contentView displayLinkWithTarget:panel selector:@selector(displayRefresh:)];
            if (!displayLink) {closePanel();return 0;}
            const float rate=float(std::min(refresh,120.));
            displayLink.preferredFrameRateRange=CAFrameRateRangeMake(rate,rate,rate);
            [displayLink addToRunLoop:NSRunLoop.mainRunLoop forMode:NSRunLoopCommonModes];
        }
        return uint32_t(panel.windowNumber);
    }
}

// Node owns the main thread. Service AppKit in bounded bursts so the test
// cannot starve the independent TLS/control and status callbacks.
TEST_API int ur_test_window_tick() {
    @autoreleasepool {
        if (!NSThread.isMainThread || !panel) return -1;
        CFRunLoopRunInMode(kCFRunLoopDefaultMode,0.0001,displayLink==nil);
        constexpr NSEventMask lifecycle=NSEventMaskAppKitDefined|NSEventMaskApplicationDefined;
        for (int i=0;i<8;i++) {
            NSEvent *event=[NSApp nextEventMatchingMask:lifecycle
                untilDate:NSDate.distantPast inMode:NSDefaultRunLoopMode dequeue:YES];
            if (!event) break;
            [NSApp sendEvent:event];
        }
        if (!validSource()) return -1;
        // In display-link mode tick only pumps AppKit. A hidden view can
        // legitimately have zero callbacks; never fall back to timer frames.
        if (displayLink) return 0;
#ifdef UR_WINDOW_DIAGNOSTIC
        if (continuous) return 0; // No timer fallback or simulated animation ticks.
#endif
        const double elapsed=CACurrentMediaTime()-startTime;
        const auto n=NSUInteger(elapsed*updateRate)+1;
        if (n>updates) {
            updates=n;
            submitScroll(elapsed);
        }
        return 0;
    }
}

TEST_API uint64_t ur_test_window_updates() {
    return NSThread.isMainThread ? transactions : 0;
}

TEST_API void ur_test_window_close() {
    @autoreleasepool { if (NSThread.isMainThread) closePanel(); }
}
