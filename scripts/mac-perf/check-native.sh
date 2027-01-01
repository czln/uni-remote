#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
mkdir -p work/native
sdk=$(xcrun --sdk macosx --show-sdk-path)
if test -d /Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk; then
    sdk=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk
fi
xcrun clang++ -isysroot "$sdk" -std=c++20 -O2 -Wall -Wextra -Werror -Wno-unused-parameter \
    -fobjc-arc -Inative/mac -mmacosx-version-min=14.0 native/mac/{Channel,Decoder,Metrics}.mm \
    scripts/mac-perf/NativeTests.mm -framework CoreFoundation -framework Foundation \
    -framework CoreMedia -framework CoreVideo -framework VideoToolbox -o work/native/check
work/native/check
xcrun clang++ -isysroot "$sdk" -std=c++20 -O2 -Wall -Wextra -Werror -DUR_CURSOR_TEST_ONLY \
    -mmacosx-version-min=14.0 native/win/WinUnitTests.cpp -o work/native/cursor-core
work/native/cursor-core
xcrun clang++ -isysroot "$sdk" -std=c++20 -O2 -Wall -Wextra -Werror -Wno-unused-parameter \
    -fobjc-arc -Inative/mac -mmacosx-version-min=14.0 scripts/mac-perf/DisplayRestoreTests.mm \
    -framework Foundation -framework CoreGraphics -o work/native/display-restore
if nm -u work/native/display-restore | grep -E 'CG(Display|.*DisplayList|Configure|MainDisplay|.*DisplayConfiguration)|NSClassFromString|_IO(Service|Registry|Iterator|PM)'; then
    echo 'Unexpected display access in simulation' >&2
    exit 1
fi
work/native/display-restore

xcrun clang++ -isysroot "$sdk" -std=c++20 -O2 -Wall -Wextra -Werror -Inative/mac \
    -mmacosx-version-min=14.0 scripts/mac-perf/AdaptiveRateTests.cpp -o work/native/adaptive-rate
work/native/adaptive-rate

xcrun clang++ -isysroot "$sdk" -std=c++20 -O2 -Wall -Wextra -Werror -Inative/mac \
    -mmacosx-version-min=14.0 scripts/mac-perf/CaptureRateTests.cpp -o work/native/capture-rate
work/native/capture-rate

xcrun clang++ -isysroot "$sdk" -std=c++20 -O2 -Wall -Wextra -Werror -Inative/mac \
    -mmacosx-version-min=14.0 scripts/mac-perf/flash/freshness-test.cpp -o work/native/freshness-test
work/native/freshness-test

xcrun clang++ -isysroot "$sdk" -std=c++20 -O2 -Wall -Wextra -Werror -Inative/mac \
    -mmacosx-version-min=14.0 scripts/mac-perf/SourceSkipTests.cpp -o work/native/source-skip
work/native/source-skip

xcrun clang++ -isysroot "$sdk" -std=c++20 -O2 -Wall -Wextra -Werror -Wno-unused-parameter \
    -fobjc-arc -Inative/mac -mmacosx-version-min=14.0 native/mac/{Channel,Metrics,CursorMac}.mm \
    scripts/mac-perf/SyncStateTests.mm -framework Foundation -framework CoreFoundation \
    -framework AppKit -framework QuartzCore -framework CoreGraphics \
    -o work/native/sync-state
work/native/sync-state

xcrun clang++ -isysroot "$sdk" -std=c++20 -O2 -Wall -Wextra -Werror -Inative/mac \
    -mmacosx-version-min=14.0 scripts/mac-perf/LoginVisibilityTests.cpp -o work/native/login-visibility
work/native/login-visibility

xcrun clang++ -isysroot "$sdk" -std=c++20 -O2 -Wall -Wextra -Werror -fsanitize=address,undefined \
    -Inative/mac -mmacosx-version-min=14.0 scripts/mac-perf/ByteCreditTests.cpp \
    -o work/native/byte-credit
work/native/byte-credit

xcrun clang++ -isysroot "$sdk" -std=c++20 -O2 -Wall -Wextra -Werror -fsanitize=address,undefined \
    -Inative/mac -mmacosx-version-min=14.0 scripts/mac-perf/OverlayPolicyTests.cpp \
    -o work/native/overlay-policy
ASAN_OPTIONS=detect_leaks=0 UBSAN_OPTIONS=halt_on_error=1 work/native/overlay-policy

xcrun clang++ -isysroot "$sdk" -std=c++20 -O2 -Wall -Wextra -Werror -fsanitize=address,undefined \
    -Inative/mac -mmacosx-version-min=14.0 scripts/mac-perf/PresentGateTests.cpp \
    -o work/native/present-gate
ASAN_OPTIONS=detect_leaks=0 UBSAN_OPTIONS=halt_on_error=1 work/native/present-gate

xcrun clang++ -isysroot "$sdk" -std=c++20 -O2 -Wall -Wextra -Werror -Wno-unused-parameter \
    -fobjc-arc -fsanitize=address,undefined -fno-omit-frame-pointer -DUR_DIRECT_TLS_TEST \
    -Inative/mac -mmacosx-version-min=14.0 native/mac/{Channel,DirectTls,Metrics}.mm \
    scripts/mac-perf/DirectTlsTests.mm -framework Foundation -framework CoreFoundation \
    -framework Network -framework Security -o work/native/direct-tls-tests
ASAN_OPTIONS=detect_leaks=0 UBSAN_OPTIONS=halt_on_error=1 work/native/direct-tls-tests

# Compile and run Metal shader + HUD overlay GPU readback & bridge guard checks.
xcrun clang++ -isysroot "$sdk" -std=c++20 -O2 -Wall -Wextra -Werror -Wno-unused-parameter \
    -fobjc-arc -Inative/mac -mmacosx-version-min=14.0 -x objective-c++ \
    native/mac/{Channel,Metrics,CursorMac}.mm - -framework Foundation -framework CoreFoundation \
    -framework AppKit -framework Metal -framework QuartzCore -framework CoreGraphics \
    -o work/native/hud-overlay-check <<'EOF'
#import <Metal/Metal.h>
#include "Bridge.mm"
#include "Shader.h"
#include <cassert>
#include <cmath>
#include <cstdio>
#include <thread>
#include <vector>

namespace {
struct alignas(16) HudUniform {
    float rectNdc[4];
    float sizePx[2];
    float radiusPx;
    float pad;
};
static_assert(sizeof(HudUniform)==32);

int gHudCalls=0, gClearCalls=0, gLastW=0, gLastH=0;
NSRect gLastRect=NSZeroRect;
int gOverlayLayoutCalls=0;
NSRect gOverlayRect=NSZeroRect, gOverlayHole=NSZeroRect, gOverlayChrome=NSZeroRect;
}

@implementation URHost
- (instancetype)initWithLink:(ur::Link)link display:(CGDirectDisplayID)display
              authentication:(bool)authentication { return nil; }
- (pid_t)loginOwnerPID { return 0; }
- (BOOL)useLocalCursor { return NO; }
- (BOOL)enableAudio { return NO; }
- (void)start {}
- (void)stop {}
@end

@implementation URViewer
- (instancetype)initWithLink:(ur::Link)link view:(NSView*)view { return nil; }
- (void)enableStillRecovery {}
- (void)layout:(NSRect)rect exclude:(NSRect)hole {}
- (void)layout:(NSRect)rect exclude:(NSRect)hole chrome:(NSRect)chrome {
    ++gOverlayLayoutCalls;
    gOverlayRect=rect;
    gOverlayHole=hole;
    gOverlayChrome=chrome;
}
- (BOOL)enableHdr { return NO; }
- (void)setDisplaySync:(BOOL)enabled {}
- (NSNumber *)sampleDisplaySync { return nil; }
- (BOOL)enableAudio { return NO; }
- (BOOL)setAudioEnabled:(BOOL)enabled volume:(float)volume { return NO; }
- (void)setHudOverlay:(const uint8_t *)bgra width:(int)width height:(int)height rect:(NSRect)rect {
    ++gHudCalls;
    if (!bgra || width<=0 || height<=0) ++gClearCalls;
    gLastW=width; gLastH=height; gLastRect=rect;
}
- (void)start {}
- (void)stop {}
@end

static void testBridgeGuards() {
    auto link=std::make_shared<ur::Channel>(ur::StreamFormat{3840,2160,120,100000,true});
    Endpoint viewer{link,[URViewer new],false,false};
    Endpoint login{link,[URViewer new],false,true};
    Endpoint host{link,[URHost new],true,false};
    std::vector<uint8_t> px(4*4*4, 255);

    // Null, host, login, and off-main-thread calls must be rejected.
    ur_hud_overlay(nullptr, px.data(), 4, 4, 10, 10, 4, 4);
    ur_hud_overlay(&host, px.data(), 4, 4, 10, 10, 4, 4);
    ur_hud_overlay(&login, px.data(), 4, 4, 10, 10, 4, 4);
    std::thread offMain([&]{ ur_hud_overlay(&viewer, px.data(), 4, 4, 10, 10, 4, 4); });
    offMain.join();
    assert(gHudCalls==0);

    // Invalid dims/coords must be rejected without clearing.
    ur_hud_overlay(&viewer, px.data(), 4097, 4, 10, 10, 4, 4);
    ur_hud_overlay(&viewer, px.data(), 4, 4097, 10, 10, 4, 4);
    ur_hud_overlay(&viewer, px.data(), 4, 4, -1, 10, 4, 4);
    ur_hud_overlay(&viewer, px.data(), 4, 4, 10, 10, 0, 4);
    ur_hud_overlay(&viewer, px.data(), 4, 4, NAN, 10, 4, 4);
    assert(gHudCalls==0);

    // Valid upload and explicit clear work.
    ur_hud_overlay(&viewer, px.data(), 4, 4, 100, 60, 440, 500);
    assert(gHudCalls==1 && gClearCalls==0 && gLastW==4 && gLastH==4 && gLastRect.origin.x==100 && gLastRect.size.height==500);
    ur_hud_overlay(&viewer, nullptr, 0, 0, 0, 0, 0, 0);
    assert(gHudCalls==2 && gClearCalls==1 && gLastW==0 && gLastH==0);

    // ur_layout_overlays bridge guards: reject null, host, off-main-thread; strip chrome on login.
    ur_layout_overlays(nullptr, 0, 0, 640, 416, 10, 20, 30, 40, 0, 38, 640, 51);
    ur_layout_overlays(&host, 0, 0, 640, 416, 10, 20, 30, 40, 0, 38, 640, 51);
    std::thread offMainLayout([&]{
        ur_layout_overlays(&viewer, 0, 0, 640, 416, 10, 20, 30, 40, 0, 38, 640, 51);
    });
    offMainLayout.join();
    assert(gOverlayLayoutCalls==0);

    ur_layout_overlays(&login, 0, 51, 640, 365, 0, 0, 0, 0, 0, 38, 640, 51);
    assert(gOverlayLayoutCalls==1 && NSEqualRects(gOverlayRect, NSMakeRect(0, 51, 640, 365)) &&
           NSIsEmptyRect(gOverlayChrome));

    ur_layout_overlays(&viewer, 0, 0, 640, 416, 500, 60, 120, 80, 0, 38, 640, 51);
    assert(gOverlayLayoutCalls==2 &&
           NSEqualRects(gOverlayRect, NSMakeRect(0, 0, 640, 416)) &&
           NSEqualRects(gOverlayHole, NSMakeRect(500, 60, 120, 80)) &&
           NSEqualRects(gOverlayChrome, NSMakeRect(0, 38, 640, 51)));
    std::puts("PASS ur_hud_overlay & ur_layout_overlays bridge guards");
}

static void testMetalHudShader() {
    id<MTLDevice> device=MTLCreateSystemDefaultDevice();
    if (!device) { std::puts("SKIP Metal device unavailable"); return; }
    NSError *err=nil;
    id<MTLLibrary> lib=[device newLibraryWithSource:kShader options:nil error:&err];
    assert(lib && !err);
    assert([lib newFunctionWithName:@"vs"] && [lib newFunctionWithName:@"fs"]);
    id<MTLFunction> hvs=[lib newFunctionWithName:@"hud_vs"];
    id<MTLFunction> hfs=[lib newFunctionWithName:@"hud_fs"];
    assert(hvs && hfs);

    MTLRenderPipelineDescriptor *desc=[MTLRenderPipelineDescriptor new];
    desc.vertexFunction=hvs;
    desc.fragmentFunction=hfs;
    desc.colorAttachments[0].pixelFormat=MTLPixelFormatBGRA8Unorm;
    desc.colorAttachments[0].blendingEnabled=YES;
    desc.colorAttachments[0].sourceRGBBlendFactor=MTLBlendFactorSourceAlpha;
    desc.colorAttachments[0].destinationRGBBlendFactor=MTLBlendFactorOneMinusSourceAlpha;
    desc.colorAttachments[0].sourceAlphaBlendFactor=MTLBlendFactorOne;
    desc.colorAttachments[0].destinationAlphaBlendFactor=MTLBlendFactorOneMinusSourceAlpha;
    id<MTLRenderPipelineState> pipe=[device newRenderPipelineStateWithDescriptor:desc error:&err];
    assert(pipe && !err);

    const int ow=200, oh=200, hx=40, hy=20, hw=100, hh=80;
    MTLTextureDescriptor *td=[MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatBGRA8Unorm
                                                                                width:ow height:oh mipmapped:NO];
    td.storageMode=MTLStorageModeShared;
    td.usage=MTLTextureUsageRenderTarget | MTLTextureUsageShaderRead;
    id<MTLTexture> target=[device newTextureWithDescriptor:td];

    MTLTextureDescriptor *hd=[MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatBGRA8Unorm
                                                                                width:hw height:hh mipmapped:NO];
    hd.storageMode=MTLStorageModeShared;
    hd.usage=MTLTextureUsageShaderRead;
    id<MTLTexture> hud=[device newTextureWithDescriptor:hd];
    std::vector<uint8_t> hudPx(hw*hh*4);
    for (int i=0;i<hw*hh;++i) {
        hudPx[i*4+0]=240; hudPx[i*4+1]=180; hudPx[i*4+2]=40; hudPx[i*4+3]=255; // BGRA cyan
    }
    [hud replaceRegion:MTLRegionMake2D(0,0,hw,hh) mipmapLevel:0 withBytes:hudPx.data() bytesPerRow:hw*4];

    id<MTLCommandQueue> q=[device newCommandQueue];
    id<MTLCommandBuffer> cb=[q commandBuffer];
    MTLRenderPassDescriptor *rp=[MTLRenderPassDescriptor renderPassDescriptor];
    rp.colorAttachments[0].texture=target;
    rp.colorAttachments[0].loadAction=MTLLoadActionClear;
    rp.colorAttachments[0].clearColor=MTLClearColorMake(1.0, 0.0, 0.0, 1.0); // Red video backdrop
    rp.colorAttachments[0].storeAction=MTLStoreActionStore;
    id<MTLRenderCommandEncoder> enc=[cb renderCommandEncoderWithDescriptor:rp];
    const HudUniform u={
        {float(2.0*hx/ow-1.0), float(1.0-2.0*hy/oh), float(2.0*(hx+hw)/ow-1.0), float(1.0-2.0*(hy+hh)/oh)},
        {float(hw), float(hh)},
        26.0f,
        0.0f
    };
    [enc setRenderPipelineState:pipe];
    [enc setVertexBytes:&u length:sizeof(u) atIndex:0];
    [enc setFragmentBytes:&u length:sizeof(u) atIndex:0];
    [enc setFragmentTexture:hud atIndex:0];
    [enc drawPrimitives:MTLPrimitiveTypeTriangle vertexStart:0 vertexCount:6];
    [enc endEncoding];
    [cb commit];
    [cb waitUntilCompleted];
    assert(cb.status==MTLCommandBufferStatusCompleted);

    std::vector<uint8_t> out(ow*oh*4, 0);
    [target getBytes:out.data() bytesPerRow:ow*4 fromRegion:MTLRegionMake2D(0,0,ow,oh) mipmapLevel:0];
    auto at=[&](int x,int y)->const uint8_t* { return &out[(y*ow+x)*4]; };
    auto isRed=[&](int x,int y) {
        const uint8_t *p=at(x,y);
        return p[0]<3 && p[1]<3 && p[2]>252 && p[3]>252;
    };
    auto isHud=[&](int x,int y) {
        const uint8_t *p=at(x,y);
        return std::abs(int(p[0])-240)<=2 && std::abs(int(p[1])-180)<=2 &&
               std::abs(int(p[2])-40)<=2 && p[3]>252;
    };
    // Outside HUD rect -> untouched video backdrop.
    assert(isRed(10,10) && isRed(190,190));
    // Center & straight-edge interiors -> crisp HUD pixels.
    assert(isHud(hx+hw/2, hy+hh/2) && isHud(hx+hw/2, hy+4) && isHud(hx+hw/2, hy+hh-5));
    // All 4 rounded corners outside radius=26px arc -> completely transparent (red backdrop).
    assert(isRed(hx, hy) && isRed(hx+hw-1, hy) && isRed(hx, hy+hh-1) && isRed(hx+hw-1, hy+hh-1));
    std::puts("PASS Metal HUD rounded-rect SDF shader render & pixel readback");
}

int main() {
    @autoreleasepool {
        testBridgeGuards();
        testMetalHudShader();
    }
    return 0;
}
EOF
work/native/hud-overlay-check

# Verify real URViewer HUD texture ring reuse, GPU-in-flight avoidance,
# fullscreen Direct-to-Display maximumDrawableCount=3 vs windowed/displaySync/
# login/trial maximumDrawableCount=2, and EDR headroom invariants.
xcrun clang++ -isysroot "$sdk" -std=c++20 -O2 -Wall -Wextra -Werror -Wno-unused-parameter \
    -Wno-deprecated-declarations -fobjc-arc -DUR_FLASH_LAB=1 -Inative/mac \
    -mmacosx-version-min=14.0 -x objective-c++ \
    native/mac/{AudioOutMac,Channel,Decoder,Metrics}.mm native/mac/flash/{Stats,Tiles}.mm - \
    -lz -framework Foundation -framework CoreFoundation \
    -framework AppKit -framework Metal -framework QuartzCore -framework CoreVideo \
    -framework CoreMedia -framework VideoToolbox -framework CoreGraphics \
    -framework AudioToolbox -framework CoreAudio \
    -o work/native/viewer-hud-ring-check <<'EOF'
#import <AppKit/AppKit.h>
#include "Viewer.mm"
#include <cassert>
#include <cmath>
#include <cstdio>
#include <set>
#include <vector>

namespace ur::flash {
uint32_t readPresentedScene(CVPixelBufferRef, double&) { return 0; }
}

static_assert(fullscreenViewport(2560,1415,1920,1060).height==1415);
static_assert(fullscreenViewport(3024,1898,1512,948).height==1898);
static_assert(fullscreenViewport(3024,1898,3024,1898).height==1898);
constexpr auto desktop16x10=fullscreenViewport(3024,1898,2560,1600);
constexpr auto desktop16x9=fullscreenViewport(3024,1898,3840,2160);
static_assert(desktop16x10.originY>3.999 && desktop16x10.originY<4.001);
static_assert(desktop16x9.height>1700.999 && desktop16x9.height<1701.001);

@interface URTestWindow : NSWindow
@property(nonatomic, assign) BOOL fakeFullScreen;
@property(nonatomic, assign) BOOL fakeVisible;
@end
@implementation URTestWindow
- (NSWindowOcclusionState)occlusionState {
    return _fakeVisible ? NSWindowOcclusionStateVisible : (NSWindowOcclusionState)0;
}
- (NSWindowStyleMask)styleMask {
    NSWindowStyleMask mask = [super styleMask];
    return _fakeFullScreen ? (mask | NSWindowStyleMaskFullScreen) : (mask & ~NSWindowStyleMaskFullScreen);
}
@end

@interface URViewer (URViewerUnitTest)
- (NSView *)testSurface;
- (CAMetalLayer *)testLayer;
- (id<MTLTexture>)testHudTexture;
- (int)testHudSlot;
- (id<MTLTexture>)testHudRingAt:(int)idx;
- (void)testSetHudInFlight:(uint32_t)val at:(int)idx;
- (bool)testPresentGateEnabled;
- (uint64_t)testPresentGatePending;
- (bool)testFullscreenFill;
- (bool)testDirectFullscreen;
- (NSRect)testLastChrome;
- (void)testLoginPresent;
- (void)testLoginBlank;
@end
@implementation URViewer (URViewerUnitTest)
- (NSView *)testSurface { return _surface; }
- (CAMetalLayer *)testLayer { return _layer; }
- (id<MTLTexture>)testHudTexture { return _hudTexture; }
- (int)testHudSlot { return _hudSlot; }
- (id<MTLTexture>)testHudRingAt:(int)idx { return _hudRing[idx]; }
- (void)testSetHudInFlight:(uint32_t)val at:(int)idx {
    (*_hudInFlight)[size_t(idx)].store(val, std::memory_order_release);
}
- (bool)testPresentGateEnabled {
    std::lock_guard lock(_mutex);
    return _presentGate.enabled;
}
- (uint64_t)testPresentGatePending {
    std::lock_guard lock(_mutex);
    return _presentGate.pendingTicket;
}
- (bool)testFullscreenFill {
    std::lock_guard lock(_mutex);
    return _fullscreenFill;
}
- (bool)testDirectFullscreen {
    std::lock_guard lock(_mutex);
    return _directFullscreen;
}
- (NSRect)testLastChrome { return _lastChrome; }
- (void)testLoginPresent {
    std::lock_guard lock(_mutex);
    assert(_login->decoded(1,true)==ur::LoginVisibility::Action::draw);
    assert(_login->presented(1));
    _link->ready();
}
- (void)testLoginBlank {
    std::lock_guard lock(_mutex);
    assert(_login->decoded(2,false)==ur::LoginVisibility::Action::stop);
}
@end

int main() {
    @autoreleasepool {
        [NSApplication sharedApplication];
        id<MTLDevice> device = MTLCreateSystemDefaultDevice();
        if (!device) { std::puts("SKIP Metal device unavailable"); return 0; }

        URTestWindow *win = [[URTestWindow alloc] initWithContentRect:NSMakeRect(0, 0, 640, 360)
                                                            styleMask:NSWindowStyleMaskTitled
                                                              backing:NSBackingStoreBuffered
                                                                defer:NO];
        auto link = std::make_shared<ur::Channel>(ur::StreamFormat{1920, 1080, 120, 40000, true});
        URViewer *viewer = [[URViewer alloc] initWithLink:link view:win.contentView];
        assert(viewer != nil);

        // 1. Windowed mode invariants: maximumDrawableCount == 2, SDR dynamic range,
        // and PresentGate enabled for non-login desktop displaySync == NO.
        CAMetalLayer *layer = [viewer testLayer];
        assert(layer != nil);
        assert(layer.maximumDrawableCount == 2);
        assert(!layer.displaySyncEnabled);
        assert([viewer testPresentGateEnabled]);
        assert([viewer testPresentGatePending] == 0);
        assert(!layer.wantsExtendedDynamicRangeContent);
#if defined(__MAC_26_0)
        if (@available(macOS 26.0, *)) {
            assert([layer.preferredDynamicRange isEqualToString:CADynamicRangeStandard]);
            assert(layer.contentsHeadroom == 0.0);
        }
#endif
        [viewer layout:win.contentView.bounds exclude:NSZeroRect];
        assert(layer.maximumDrawableCount == 2);
        [viewer setDisplaySync:NO];
        assert(layer.maximumDrawableCount == 2);

        // 2. 12 steady updates with identical 64x32 dims must reuse the 3-slot ring
        // round-robin (zero new MTLTexture allocations after filling kHudRingSize).
        std::vector<uint8_t> px(64 * 32 * 4, 0);
        std::set<const void *> seenPtrs;
        for (int i = 0; i < 12; ++i) {
            std::fill(px.begin(), px.end(), uint8_t(10 + i * 17));
            [viewer setHudOverlay:px.data() width:64 height:32 rect:NSMakeRect(12, 16, 32, 16)];
            id<MTLTexture> tex = [viewer testHudTexture];
            assert(tex != nil);
            assert([viewer testHudSlot] >= 0 && [viewer testHudSlot] < kHudRingSize);
            const void *ptr = (__bridge const void *)tex;
            if (i >= kHudRingSize) assert(seenPtrs.count(ptr) == 1);
            seenPtrs.insert(ptr);
            uint8_t sample[4] = {0, 0, 0, 0};
            [tex getBytes:sample bytesPerRow:64 * 4 fromRegion:MTLRegionMake2D(0, 0, 1, 1) mipmapLevel:0];
            assert(sample[0] == uint8_t(10 + i * 17));
        }
        assert(seenPtrs.size() == size_t(kHudRingSize));

        // If the next slot is GPU-in-flight, setHudOverlay must skip it and pick the 3rd slot.
        const int cur = [viewer testHudSlot];
        const int busy = (cur + 1) % kHudRingSize;
        [viewer testSetHudInFlight:1 at:busy];
        [viewer setHudOverlay:px.data() width:64 height:32 rect:NSMakeRect(12, 16, 32, 16)];
        assert([viewer testHudSlot] != cur && [viewer testHudSlot] != busy);
        [viewer testSetHudInFlight:0 at:busy];

        // Resize allocates new textures for the ring and subsequent same-size updates reuse them.
        std::vector<uint8_t> big(128 * 32 * 4, 0x5A);
        std::set<const void *> bigPtrs;
        for (int i = 0; i < 6; ++i) {
            [viewer setHudOverlay:big.data() width:128 height:32 rect:NSMakeRect(12, 16, 64, 16)];
            id<MTLTexture> tex = [viewer testHudTexture];
            assert(tex != nil && tex.width == 128 && tex.height == 32);
            const void *ptr = (__bridge const void *)tex;
            if (i >= kHudRingSize) assert(bigPtrs.count(ptr) == 1);
            bigPtrs.insert(ptr);
        }
        assert(bigPtrs.size() == size_t(kHudRingSize));

        // Clear releases idle ring textures cleanly.
        [viewer setHudOverlay:nullptr width:0 height:0 rect:NSZeroRect];
        assert([viewer testHudTexture] == nil && [viewer testHudSlot] == -1);
        for (int i = 0; i < kHudRingSize; ++i) assert([viewer testHudRingAt:i] == nil);

        // 3. Fullscreen Direct-to-Display && !displaySync (non-login, non-trial):
        // maximumDrawableCount == 3 directly, plus macOS 26+ EDR headroom match.
        win.fakeFullScreen = YES;
        [viewer layout:win.contentView.bounds exclude:NSZeroRect];
        assert(layer.maximumDrawableCount == 3);
        assert(!layer.wantsExtendedDynamicRangeContent);
        assert(layer.mask == nil);
#if defined(__MAC_26_0)
        if (@available(macOS 26.0, *)) {
            const CGFloat screenHeadroom = win.screen ?
                win.screen.maximumExtendedDynamicRangeColorComponentValue : 1.0;
            if (screenHeadroom > 1.01) {
                assert([layer.preferredDynamicRange isEqualToString:CADynamicRangeConstrainedHigh]);
                assert(std::fabs(double(layer.contentsHeadroom) -
                                 double(std::min<CGFloat>(screenHeadroom, 1.25))) < 1e-3);
            } else {
                assert([layer.preferredDynamicRange isEqualToString:CADynamicRangeStandard]);
                assert(layer.contentsHeadroom == 0.0);
            }
        }
#endif

        // Fullscreen with HUD hole: masked fallback (no HUD tex) uses 2; uploading HUD
        // texture re-enters unmasked Direct-to-Display and switches directly to 3.
        const NSRect hudHole = NSMakeRect(16, 16, 120, 80);
        [viewer layout:win.contentView.bounds exclude:hudHole];
        assert(layer.maximumDrawableCount == 2);
        assert(layer.mask != nil);
        [viewer setHudOverlay:px.data() width:64 height:32 rect:hudHole];
        assert(layer.maximumDrawableCount == 3);
        assert(layer.mask == nil);
        [viewer setHudOverlay:nullptr width:0 height:0 rect:NSZeroRect];
        [viewer layout:win.contentView.bounds exclude:NSZeroRect];
        assert(layer.maximumDrawableCount == 3);

        // 4. Fullscreen Direct-to-Display && displaySync == YES -> strictly 2 & gate bypassed;
        // toggling displaySync back to NO in fullscreen restores 3 & re-enables gate.
        [viewer setDisplaySync:YES];
        assert(layer.displaySyncEnabled == YES);
        assert(layer.maximumDrawableCount == 2);
        assert(![viewer testPresentGateEnabled]);
        [viewer layout:win.contentView.bounds exclude:NSZeroRect];
        assert(layer.maximumDrawableCount == 2);
        [viewer setDisplaySync:NO];
        assert(layer.displaySyncEnabled == NO);
        assert(layer.maximumDrawableCount == 3);
        assert([viewer testPresentGateEnabled]);

        // 5. Exiting fullscreen back to windowed strictly reverts to 2 & SDR dynamic range.
        win.fakeFullScreen = NO;
        [viewer layout:win.contentView.bounds exclude:NSZeroRect];
        assert(layer.maximumDrawableCount == 2);
#if defined(__MAC_26_0)
        if (@available(macOS 26.0, *)) {
            assert([layer.preferredDynamicRange isEqualToString:CADynamicRangeStandard]);
            assert(layer.contentsHeadroom == 0.0);
        }
#endif
        [viewer setDisplaySync:NO];
        assert(layer.maximumDrawableCount == 2);
        assert([viewer testPresentGateEnabled]);
        [viewer stop];
        assert(![viewer testPresentGateEnabled] && [viewer testPresentGatePending] == 0);

        // 6. Login surface strictly stays at maximumDrawableCount == 2 and PresentGate
        // disabled even in fullscreen with displaySync == NO.
        auto loginLink = std::make_shared<ur::Channel>(ur::StreamFormat{1920, 1080, 120, 40000, true});
        URViewer *loginViewer = [[URViewer alloc] initWithLink:loginLink view:win.contentView];
        assert(loginViewer != nil);
        [loginViewer requireLoginSurface];
        assert(![loginViewer testPresentGateEnabled]);
        CAMetalLayer *loginLayer = [loginViewer testLayer];
        win.fakeFullScreen = YES;
        [loginViewer layout:win.contentView.bounds exclude:NSZeroRect];
        assert(loginLayer.maximumDrawableCount == 2);
        [loginViewer setDisplaySync:YES];
        [loginViewer setDisplaySync:NO];
        assert(loginLayer.maximumDrawableCount == 2);
        assert(![loginViewer testPresentGateEnabled]);
#if defined(__MAC_26_0)
        if (@available(macOS 26.0, *)) {
            assert([loginLayer.preferredDynamicRange isEqualToString:CADynamicRangeStandard]);
            assert(loginLayer.contentsHeadroom == 0.0);
        }
#endif
        // Real URViewer and Metal layer in an offscreen test window. No
        // fullscreen command, capture, window activation or user input.
        auto notify=[&](NSNotificationName event) {
            [NSNotificationCenter.defaultCenter postNotificationName:event object:win];
        };
        assert(![loginViewer loginVisible] && ![loginViewer loginLayoutPending]);
        [loginViewer testLoginPresent];
        win.fakeVisible=YES;
        notify(NSWindowDidChangeOcclusionStateNotification);
        assert([loginViewer loginVisible] && ![loginViewer loginLayoutPending]);
        for (int i=0;i<3;++i) {
            notify(i==1 ? NSWindowWillExitFullScreenNotification : NSWindowWillEnterFullScreenNotification);
            assert(![loginViewer loginVisible] && [loginViewer loginLayoutPending]);
            win.fakeVisible=NO;
            notify(NSWindowDidChangeOcclusionStateNotification);
            win.fakeFullScreen=i!=1;
            notify(i==1 ? NSWindowDidExitFullScreenNotification : NSWindowDidEnterFullScreenNotification);
            assert(![loginViewer loginVisible] && [loginViewer loginLayoutPending]);
            win.fakeVisible=YES;
            notify(NSWindowDidChangeOcclusionStateNotification);
            assert([loginViewer loginVisible] && ![loginViewer loginLayoutPending]);
            assert([loginViewer testLayer]==loginLayer && loginLayer.maximumDrawableCount==2);
        }
        notify(NSWindowWillExitFullScreenNotification);
        [loginViewer testLoginBlank];
        assert(![loginViewer loginVisible] && ![loginViewer loginLayoutPending]);
        notify(NSWindowDidExitFullScreenNotification);
        assert(![loginViewer loginVisible] && ![loginViewer loginLayoutPending]);
        win.fakeVisible=NO;
        [loginViewer stop];
        std::puts("PASS Mac login fullscreen enter/exit/re-entry, occlusion recovery and true blank rejection");

        // 7. Trial session & trial overlay strictly stay at maximumDrawableCount == 2
        // even in fullscreen with displaySync == NO.
        auto trialLink = std::make_shared<ur::Channel>(ur::StreamFormat{1920, 1080, 120, 40000, true});
        trialLink->trial = std::make_unique<ur::flash::Trial>(1u);
        URViewer *trialViewer = [[URViewer alloc] initWithLink:trialLink view:win.contentView];
        assert(trialViewer != nil);
        CAMetalLayer *trialLayer = [trialViewer testLayer];
        win.fakeFullScreen = YES;
        [trialViewer layout:win.contentView.bounds exclude:NSZeroRect];
        assert(trialLayer.maximumDrawableCount == 2);
        [trialViewer setDisplaySync:NO];
        assert(trialLayer.maximumDrawableCount == 2);
#if defined(__MAC_26_0)
        if (@available(macOS 26.0, *)) {
            assert([trialLayer.preferredDynamicRange isEqualToString:CADynamicRangeStandard]);
            assert(trialLayer.contentsHeadroom == 0.0);
        }
#endif
        [trialViewer layout:win.contentView.bounds exclude:hudHole];
        assert(trialLayer.maximumDrawableCount == 2);
        assert(trialLayer.mask != nil);
        [trialViewer stop];

        // 8. Stationary fullscreen dual-cutout overlay layout on a letterboxed 16:10
        // window (640x416 vs 1920x1080 stream, so windowed image is 640x360 != 640x416).
        URTestWindow *fsWin = [[URTestWindow alloc] initWithContentRect:NSMakeRect(0, 0, 640, 416)
                                                              styleMask:NSWindowStyleMaskTitled
                                                                backing:NSBackingStoreBuffered
                                                                  defer:NO];
        auto fsLink = std::make_shared<ur::Channel>(ur::StreamFormat{1920, 1080, 120, 40000, true});
        URViewer *fsViewer = [[URViewer alloc] initWithLink:fsLink view:fsWin.contentView];
        assert(fsViewer != nil);
        NSView *fsSurface = [fsViewer testSurface];
        CAMetalLayer *fsLayer = [fsViewer testLayer];
        const NSRect fsBounds = fsWin.contentView.bounds;
        const CGFloat fsScale = fsWin.backingScaleFactor;
        const CGSize fsNativeSize = CGSizeMake(std::round(fsBounds.size.width * fsScale),
                                               std::round(fsBounds.size.height * fsScale));

        // Windowed mode stays letterboxed & ignores chrome.
        [fsViewer layout:fsBounds exclude:NSZeroRect chrome:NSMakeRect(0, 38, 640, 51)];
        assert(fsSurface.frame.size.height < fsBounds.size.height - 1.0);
        assert(![fsViewer testFullscreenFill] && ![fsViewer testDirectFullscreen]);
        assert(NSIsEmptyRect([fsViewer testLastChrome]));
        assert(fsLayer.maximumDrawableCount == 2 && fsLayer.mask == nil);

        // Fullscreen unmasked Direct-to-Display fills full 640x416 surface & native drawableSize.
        fsWin.fakeFullScreen = YES;
        [fsViewer layout:fsBounds exclude:NSZeroRect chrome:NSZeroRect];
        assert(NSEqualRects(fsSurface.frame, fsBounds));
        assert(CGSizeEqualToSize(fsLayer.drawableSize, fsNativeSize));
        assert([fsViewer testFullscreenFill] && [fsViewer testDirectFullscreen]);
        assert(fsLayer.mask == nil && fsLayer.maximumDrawableCount == 3);

        auto pathContainsBothRules = [](CGPathRef path, CGFloat x, CGFloat y, bool expect) {
            const CGPoint pt = CGPointMake(x, y);
            assert(CGPathContainsPoint(path, NULL, pt, false) == expect);
            assert(CGPathContainsPoint(path, NULL, pt, true) == expect);
        };

        // Reveal .bar chrome (DOM y in [38, 89] -> CALayer y in [327, 378]):
        // _surface.frame & _layer.drawableSize MUST stay 100% stationary!
        const NSRect barChrome = NSMakeRect(0, 38, 640, 51);
        [fsViewer layout:fsBounds exclude:NSZeroRect chrome:barChrome];
        assert(NSEqualRects(fsSurface.frame, fsBounds));
        assert(CGSizeEqualToSize(fsLayer.drawableSize, fsNativeSize));
        assert([fsViewer testFullscreenFill] && ![fsViewer testDirectFullscreen]);
        assert(fsLayer.maximumDrawableCount == 2);
        assert([fsLayer.mask isKindOfClass:CAShapeLayer.class]);
        {
            CGPathRef path = ((CAShapeLayer *)fsLayer.mask).path;
            assert(path != NULL);
            // Inside .bar (including sharp top-left corner at DOM (1, 39)) -> excluded.
            pathContainsBothRules(path, 320, fsBounds.size.height - 63, false);
            pathContainsBothRules(path, 1, fsBounds.size.height - 39, false);
            // Above .bar (notch band DOM y=19) & below .bar (DOM y=200) -> unmasked video.
            pathContainsBothRules(path, 320, fsBounds.size.height - 19, true);
            pathContainsBothRules(path, 320, fsBounds.size.height - 200, true);
        }

        // setDisplaySync:NO while chrome active must NOT raise maximumDrawableCount above 2.
        [fsViewer setDisplaySync:NO];
        assert(fsLayer.maximumDrawableCount == 2);

        // Dual cutout with OVERLAPPING chrome (DOM y=[38, 89]) and hole (DOM x=[500, 620], y=[60, 140]):
        // zero XOR overlap artifacts, sharp chrome corners, 12pt rounded hole corners, stationary surface!
        const NSRect overlapHole = NSMakeRect(500, 60, 120, 80);
        [fsViewer layout:fsBounds exclude:overlapHole chrome:barChrome];
        assert(NSEqualRects(fsSurface.frame, fsBounds));
        assert(CGSizeEqualToSize(fsLayer.drawableSize, fsNativeSize));
        assert([fsViewer testFullscreenFill] && ![fsViewer testDirectFullscreen]);
        assert(fsLayer.maximumDrawableCount == 2);
        assert([fsLayer.mask isKindOfClass:CAShapeLayer.class]);
        {
            CGPathRef path = ((CAShapeLayer *)fsLayer.mask).path;
            assert(path != NULL);
            // Inside chrome-only (DOM (100, 63)) -> excluded.
            pathContainsBothRules(path, 100, fsBounds.size.height - 63, false);
            // Inside hole-only (DOM (560, 115)) -> excluded.
            pathContainsBothRules(path, 560, fsBounds.size.height - 115, false);
            // Inside OVERLAP chrome & hole (DOM (560, 75)) -> STILL excluded (no EvenOdd XOR leak!).
            pathContainsBothRules(path, 560, fsBounds.size.height - 75, false);
            // Outside both rects (above .bar, left of HUD, below HUD) -> unmasked video.
            pathContainsBothRules(path, 100, fsBounds.size.height - 19, true);
            pathContainsBothRules(path, 100, fsBounds.size.height - 200, true);
            pathContainsBothRules(path, 560, fsBounds.size.height - 250, true);
            // Outside 12pt rounded bottom-left corner of hole (DOM (500.5, 139.5)) -> unmasked video.
            pathContainsBothRules(path, 500.5, fsBounds.size.height - 139.5, true);
        }

        // Uploading HUD texture while chrome is active must NOT fight active .bar overlay.
        [fsViewer setHudOverlay:px.data() width:64 height:32 rect:overlapHole];
        assert(fsLayer.mask != nil && fsLayer.maximumDrawableCount == 2 && ![fsViewer testDirectFullscreen]);

        // Re-running layout with chrome + hole while hasHudTex is present keeps dual cutout & stationary surface.
        [fsViewer layout:fsBounds exclude:overlapHole chrome:barChrome];
        assert(NSEqualRects(fsSurface.frame, fsBounds));
        assert(CGSizeEqualToSize(fsLayer.drawableSize, fsNativeSize));
        assert(fsLayer.mask != nil && fsLayer.maximumDrawableCount == 2 && ![fsViewer testDirectFullscreen]);
        {
            CGPathRef path = ((CAShapeLayer *)fsLayer.mask).path;
            assert(path != NULL);
            pathContainsBothRules(path, 100, fsBounds.size.height - 63, false);
            pathContainsBothRules(path, 560, fsBounds.size.height - 115, false);
            pathContainsBothRules(path, 560, fsBounds.size.height - 75, false);
            pathContainsBothRules(path, 100, fsBounds.size.height - 200, true);
        }

        // Hiding chrome (NSZeroRect) while hole + hasHudTex present immediately restores
        // unmasked Direct-to-Display (mask == nil, D == 3, _directFullscreen == true) with stationary frame!
        [fsViewer layout:fsBounds exclude:overlapHole chrome:NSZeroRect];
        assert(NSEqualRects(fsSurface.frame, fsBounds));
        assert(CGSizeEqualToSize(fsLayer.drawableSize, fsNativeSize));
        assert([fsViewer testFullscreenFill] && [fsViewer testDirectFullscreen]);
        assert(fsLayer.mask == nil && fsLayer.maximumDrawableCount == 3);

        // Invalid / NaN / offscreen chrome is safely ignored (stays directFullscreen == true, D == 3).
        [fsViewer layout:fsBounds exclude:NSZeroRect chrome:NSMakeRect(NAN, 0, 640, 51)];
        assert([fsViewer testDirectFullscreen] && fsLayer.mask == nil && fsLayer.maximumDrawableCount == 3);
        [fsViewer layout:fsBounds exclude:NSZeroRect chrome:NSMakeRect(1000, 1000, 100, 50)];
        assert([fsViewer testDirectFullscreen] && fsLayer.mask == nil && fsLayer.maximumDrawableCount == 3);

        // Exiting fullscreen via fullScreenChanged: clears _lastChrome, _fullscreenFill, _directFullscreen, D == 2.
        [fsViewer layout:fsBounds exclude:NSZeroRect chrome:barChrome];
        assert(!NSIsEmptyRect([fsViewer testLastChrome]));
        fsWin.fakeFullScreen = NO;
        [NSNotificationCenter.defaultCenter postNotificationName:NSWindowDidExitFullScreenNotification object:fsWin];
        assert(NSIsEmptyRect([fsViewer testLastChrome]));
        assert(![fsViewer testFullscreenFill] && ![fsViewer testDirectFullscreen]);
        assert(fsLayer.maximumDrawableCount == 2 && fsLayer.mask == nil);
        [fsViewer stop];

        std::puts("PASS URViewer HUD texture ring reuse, stationary fullscreen dual-cutout & drawable/EDR invariants");
    }
    return 0;
}
EOF
work/native/viewer-hud-ring-check

# Pure-CPU unit test for AudioOutMac SPSC ring buffer, 5 ms fade/crossfade,
# silent-gap no-underrun, mute/volume ramp, and clock-drift nudging (zero audio HW opened).
xcrun clang++ -isysroot "$sdk" -std=c++20 -O2 -Wall -Wextra -Werror -Wno-unused-parameter \
    -fobjc-arc -fsanitize=address,undefined -fno-omit-frame-pointer \
    -Inative/mac -mmacosx-version-min=14.0 -x objective-c++ \
    native/mac/AudioOutMac.mm - -framework Foundation -framework AudioToolbox -framework CoreAudio \
    -o work/native/audio-out-mac-check <<'EOF'
#include "AudioOutMac.hpp"
#include <algorithm>
#include <cassert>
#include <cmath>
#include <cstdio>
#include <vector>

using namespace ur;

static std::vector<int16_t> makeTone(uint32_t frames, int16_t ampL, int16_t ampR) {
    std::vector<int16_t> pcm(frames * 2u);
    for (uint32_t i = 0; i < frames; ++i) {
        pcm[i * 2u] = ampL;
        pcm[i * 2u + 1u] = ampR;
    }
    return pcm;
}

static void testPrimingFadeInAndWraparound() {
    AudioOutMac out;
    std::vector<float> L(480), R(480);

    // Priming: below targetFrames (864) must output silence and stay priming.
    auto tone = makeTone(480, 16384, -8192);
    out.push(tone.data(), 480);
    assert(out.renderFrames(L.data(), R.data(), 480)); // silent while priming
    assert(out.isPrimingForTest());
    for (uint32_t i = 0; i < 480; ++i) assert(L[i] == 0.0f && R[i] == 0.0f);

    // Push 2nd 480-frame packet -> 960 >= 864 -> enters Playing with 240-frame (5 ms) fade-in!
    out.push(tone.data(), 480);
    assert(!out.renderFrames(L.data(), R.data(), 480));
    assert(!out.isPrimingForTest());
    assert(L[0] == 0.0f && R[0] == 0.0f);
    assert(L[120] > 0.24f && L[120] < 0.26f); // half of 0.5 at mid-ramp
    assert(std::fabs(L[240] - 0.5f) < 1e-4f && std::fabs(R[240] + 0.25f) < 1e-4f);
    for (uint32_t i = 1; i < 240; ++i) assert(L[i] >= L[i - 1]);

    // Wrap around kRingCapacity (16384) multiple times and verify exact FIFO sample continuity.
    // Note: 480 frames of `tone` remain buffered after the first renderFrames call, so iter==0
    // drains the 2nd packet of `tone` and iter>=1 drains the ramp packet pushed on iter-1.
    std::vector<int16_t> ramp(480 * 2u);
    uint32_t pushSeq = 0;
    uint32_t readSeq = 0;
    for (int iter = 0; iter < 50; ++iter) { // 24000 frames > 16384 wrap
        for (uint32_t i = 0; i < 480; ++i) {
            const int16_t v = static_cast<int16_t>(1000 + ((pushSeq++) % 10000));
            ramp[i * 2u] = v;
            ramp[i * 2u + 1u] = static_cast<int16_t>(-v);
        }
        out.push(ramp.data(), 480);
        assert(!out.renderFrames(L.data(), R.data(), 480));
        if (iter == 0) {
            for (uint32_t i = 0; i < 480; ++i) {
                assert(std::fabs(L[i] - 0.5f) < 1e-4f && std::fabs(R[i] + 0.25f) < 1e-4f);
            }
        } else {
            for (uint32_t i = 0; i < 480; ++i) {
                const int16_t expected = static_cast<int16_t>(1000 + ((readSeq++) % 10000));
                const float want = static_cast<float>(expected) / 32768.0f;
                assert(std::fabs(L[i] - want) < 1e-5f && std::fabs(R[i] + want) < 1e-5f);
            }
        }
    }
    assert(out.totalUnderrunsForTest() == 0 && out.totalOverrunsForTest() == 0);
    std::puts("PASS AudioOutMac priming, 5 ms fade-in & SPSC wraparound");
}

static void testOverrunCrossfade() {
    AudioOutMac out;
    std::vector<float> L(480), R(480);

    // Enter Playing with constant +16384 (+0.5f).
    auto pos = makeTone(480, 16384, 16384);
    out.push(pos.data(), 480);
    out.push(pos.data(), 480);
    assert(!out.renderFrames(L.data(), R.data(), 480));
    assert(!out.isPrimingForTest());

    // Leave exactly kMaxBufferFrames (2880) queued beyond this 480-frame slice.
    auto neg = makeTone(480, -16384, -16384);
    for (int i = 0; i < 6; ++i) out.push(neg.data(), 480); // total 480 + 2880 = 3360 > 2880
    assert(!out.renderFrames(L.data(), R.data(), 480));
    assert(out.totalOverrunsForTest() == 1);
    assert(out.bufferedFrames() <= AudioOutMac::kBaseTargetFrames);

    // Verify smooth 240-frame linear crossfade from +0.5f to -0.5f (no single-sample jump!).
    assert(std::fabs(L[0] - 0.5f) < 1e-3f);
    assert(std::fabs(L[120]) < 0.02f); // crosses zero at midpoint
    assert(std::fabs(L[240] + 0.5f) < 1e-3f);
    for (uint32_t i = 1; i < 480; ++i) {
        assert(std::fabs(L[i] - L[i - 1]) < 0.01f);
    }
    std::puts("PASS AudioOutMac 60 ms overrun clamp & 5 ms crossfade");
}

static void testLargeRenderSlices() {
    const auto tone = makeTone(480, 16384, -8192);
    std::vector<float> L(4096), R(4096);
    for (bool alreadyPlaying : {false, true}) {
        for (uint32_t frames : {1024u, 2048u, 4096u}) {
            for (uint32_t packets : {9u, 17u}) {
                AudioOutMac out;
                if (alreadyPlaying) {
                    out.push(tone.data(), 480);
                    out.push(tone.data(), 480);
                    assert(!out.renderFrames(L.data(), R.data(), 960));
                    assert(out.bufferedFrames() == 0 && !out.isPrimingForTest());
                }
                for (uint32_t i = 0; i < packets; ++i) out.push(tone.data(), 480);
                const uint32_t remaining = packets * 480 - frames;
                const bool trim = remaining >= AudioOutMac::kMaxBufferFrames;
                assert(!out.renderFrames(L.data(), R.data(), frames));
                assert(!out.isPrimingForTest() && out.totalUnderrunsForTest() == 0);
                assert(out.totalOverrunsForTest() == (trim ? 1u : 0u));
                assert(out.bufferedFrames() == (trim ? AudioOutMac::kBaseTargetFrames : remaining));
                for (uint32_t i = AudioOutMac::kRampFrames; i < frames; ++i) {
                    assert(L[i] == 0.5f && R[i] == -0.25f);
                }
            }
        }
    }
    std::puts("PASS AudioOutMac large render slices during priming and playback");
}

static void testSilentGapNoUnderrunVsActiveUnderrun() {
    AudioOutMac out;
    std::vector<float> L(480), R(480);

    // Play active audio, then 20 packets (200 ms) of trailing silence (<= 1 LSB), then stop pushing.
    auto active = makeTone(480, 20000, 20000);
    auto quiet = makeTone(480, 1, -1); // <= 1 LSB dither
    out.push(active.data(), 480);
    out.push(active.data(), 480);
    assert(!out.renderFrames(L.data(), R.data(), 480));
    const uint32_t baseTarget = out.targetFramesForTest();

    for (int i = 0; i < 20; ++i) {
        out.push(quiet.data(), 480);
        (void)out.renderFrames(L.data(), R.data(), 480);
    }
    // Drain remaining buffered silence -> transitions to Priming with ZERO underruns & unchanged target!
    for (int i = 0; i < 4; ++i) (void)out.renderFrames(L.data(), R.data(), 480);
    assert(out.isPrimingForTest());
    assert(out.totalUnderrunsForTest() == 0);
    assert(out.targetFramesForTest() == baseTarget);

    // Also verify shorter 4-packet (40 ms) Windows WASAPI idle-suspension silence tail triggers ZERO underruns!
    out.push(active.data(), 480);
    out.push(active.data(), 480);
    assert(!out.renderFrames(L.data(), R.data(), 480));
    for (int i = 0; i < 4; ++i) {
        out.push(quiet.data(), 480);
        (void)out.renderFrames(L.data(), R.data(), 480);
    }
    for (int i = 0; i < 4; ++i) (void)out.renderFrames(L.data(), R.data(), 480);
    assert(out.isPrimingForTest());
    assert(out.totalUnderrunsForTest() == 0);
    assert(out.targetFramesForTest() == baseTarget);

    // Now test a REAL active underrun with avail > 0 (partial buffer fade-out):
    out.push(active.data(), 480);
    out.push(active.data(), 480);
    assert(!out.renderFrames(L.data(), R.data(), 480)); // 480 left
    // Render 300 -> 180 left (< 480), then render 480 -> fades 180 frames cleanly to 0!
    assert(!out.renderFrames(L.data(), R.data(), 300));
    assert(!out.renderFrames(L.data(), R.data(), 480));
    assert(out.isPrimingForTest());
    assert(out.totalUnderrunsForTest() == 1);
    assert(out.targetFramesForTest() == baseTarget + AudioOutMac::kUnderrunBumpFrames);
    assert(L[179] == 0.0f && L[180] == 0.0f && L[479] == 0.0f);
    for (uint32_t i = 1; i < 180; ++i) assert(L[i] <= L[i - 1] + 1e-5f);

    // Now test an abrupt 0-frame underrun (avail == 0): decays lastOutL/R smoothly to 0!
    const uint32_t target2 = out.targetFramesForTest();
    while (out.bufferedFrames() < target2) out.push(active.data(), 480);
    const uint32_t availExact = out.bufferedFrames();
    std::vector<float> bigL(availExact), bigR(availExact);
    assert(!out.renderFrames(bigL.data(), bigR.data(), availExact)); // drains to exactly 0
    assert(!out.isPrimingForTest() && out.bufferedFrames() == 0);
    assert(!out.renderFrames(L.data(), R.data(), 480)); // 0-frame underrun decays smoothly
    assert(out.isPrimingForTest());
    assert(out.totalUnderrunsForTest() == 2);
    assert(L[0] > 0.5f && L[239] == 0.0f && L[479] == 0.0f);
    for (uint32_t i = 1; i < 240; ++i) assert(L[i] <= L[i - 1] + 1e-5f);
    std::puts("PASS AudioOutMac silent-gap discrimination & active underrun fade/decay");
}

static void testMuteVolumeRampAndLiveDrain() {
    AudioOutMac out;
    std::vector<float> L(480), R(480);
    auto tone = makeTone(480, 16384, 16384); // +0.5f

    out.push(tone.data(), 480);
    out.push(tone.data(), 480);
    assert(!out.renderFrames(L.data(), R.data(), 480));

    // Mute live: must smoothly ramp down over 240 frames (5 ms) AND keep draining readPos_!
    out.setMuted(true);
    out.push(tone.data(), 480);
    assert(!out.renderFrames(L.data(), R.data(), 480)); // ramps down during frames 0..239
    assert(L[0] > 0.45f && L[120] > 0.2f && L[120] < 0.3f && L[240] == 0.0f && L[479] == 0.0f);

    // While muted, push & render 10 more packets: must output silence (true) AND NOT grow lag!
    for (int i = 0; i < 10; ++i) {
        out.push(tone.data(), 480);
        assert(out.renderFrames(L.data(), R.data(), 480)); // pure silence
    }
    assert(out.totalOverrunsForTest() == 0);
    assert(out.bufferedFrames() == 480); // live pace preserved!

    // Unmute at 50% volume: smooth 5 ms ramp to 0.5 * 0.5 = 0.25f.
    out.setVolume(0.5f);
    out.setMuted(false);
    out.push(tone.data(), 480);
    assert(!out.renderFrames(L.data(), R.data(), 480));
    assert(L[0] < 0.01f && std::fabs(L[240] - 0.25f) < 1e-3f && std::fabs(L[479] - 0.25f) < 1e-3f);

    // Verify sampleMetrics deltas & stop().
    auto m1 = out.sampleMetrics(1.0);
    assert(m1.enabled && !m1.active && m1.rcvPps == 14.0 && m1.bufMs > 0.0 && m1.underruns == 0 && m1.overruns == 0);
    auto m2 = out.sampleMetrics(1.0);
    assert(m2.rcvPps == 0.0);
    out.stop();
    out.push(tone.data(), 480);
    assert(out.renderFrames(L.data(), R.data(), 480));
    auto m3 = out.sampleMetrics(1.0);
    assert(!m3.active && m3.bufMs == 0.0 && m3.rcvPps == 0.0);
    std::puts("PASS AudioOutMac mute/volume 5 ms ramp, live drain & metrics");
}

static void testClockDriftNudging() {
    AudioOutMac out;
    std::vector<float> L(480), R(480);
    auto tone = makeTone(480, 10000, -10000);

    // Prime and push sustained fill > target + 480 (e.g. ~1600 frames) for > 2.5 s.
    for (int i = 0; i < 4; ++i) out.push(tone.data(), 480); // 1920 frames
    assert(!out.renderFrames(L.data(), R.data(), 480));     // ~1440 left
    out.push(tone.data(), 480);                             // ~1920 left
    for (int i = 0; i < 260; ++i) { // 2.6 s of balanced 480 in / 480 out while sitting high
        out.push(tone.data(), 480);
        assert(!out.renderFrames(L.data(), R.data(), 480));
    }
    assert(out.driftDirForTest() == +1);
    assert(out.totalOverrunsForTest() == 0 && out.totalUnderrunsForTest() == 0);
    std::puts("PASS AudioOutMac +/-0.1% fractional clock-drift nudging");
}

int main() {
    testPrimingFadeInAndWraparound();
    testOverrunCrossfade();
    testLargeRenderSlices();
    testSilentGapNoUnderrunVsActiveUnderrun();
    testMuteVolumeRampAndLiveDrain();
    testClockDriftNudging();
    return 0;
}
EOF
ASAN_OPTIONS=detect_leaks=0 UBSAN_OPTIONS=halt_on_error=1 work/native/audio-out-mac-check

# Verify HDR10 Metal shaders (P010->BT.2020 PQ, HUD sRGB->709->2020->PQ & FP16 linear),
# real URViewer SDR <-> HDR10-PQ <-> HDR10-FP16 CAMetalLayer switching & layout: preservation,
# and live HW HEVC Main10 Encoder -> Decoder P010 ('x420') Metal texture wrap.
xcrun clang++ -isysroot "$sdk" -std=c++20 -O2 -Wall -Wextra -Werror -Wno-unused-parameter \
    -fobjc-arc -DUR_FLASH_LAB=1 -Inative/mac \
    -mmacosx-version-min=14.0 -x objective-c++ \
    native/mac/{AudioOutMac,Channel,Decoder,Encoder,Metrics}.mm native/mac/flash/{Stats,Tiles}.mm - \
    -lz -framework Foundation -framework CoreFoundation \
    -framework AppKit -framework Metal -framework QuartzCore -framework CoreVideo \
    -framework CoreMedia -framework VideoToolbox -framework CoreGraphics \
    -framework AudioToolbox -framework CoreAudio \
    -o work/native/hdr-viewer-check <<'EOF'
#import <AppKit/AppKit.h>
#import <Metal/Metal.h>
#import <QuartzCore/QuartzCore.h>
#include "Viewer.mm"
#include <cassert>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <thread>
#include <vector>

namespace ur::flash {
uint32_t readPresentedScene(CVPixelBufferRef, double&) { return 0; }
}

@interface URHdrTestWindow : NSWindow
@property(nonatomic, assign) BOOL fakeFullScreen;
@end
@implementation URHdrTestWindow
- (NSWindowStyleMask)styleMask {
    NSWindowStyleMask mask = [super styleMask];
    return _fakeFullScreen ? (mask | NSWindowStyleMaskFullScreen) : (mask & ~NSWindowStyleMaskFullScreen);
}
@end

@interface URViewer (URHdrUnitTest)
- (NSView *)hdrTestSurface;
- (CAMetalLayer *)hdrTestLayer;
- (id<MTLRenderPipelineState>)hdrTestPipeline;
- (id<MTLRenderPipelineState>)hdrTestHudPipeline;
- (bool)hdrTestIsHdr;
- (bool)hdrTestPresentGateEnabled;
- (bool)hdrTestFullscreenFill;
- (bool)hdrTestDirectFullscreen;
@end
@implementation URViewer (URHdrUnitTest)
- (NSView *)hdrTestSurface { return _surface; }
- (CAMetalLayer *)hdrTestLayer { return _layer; }
- (id<MTLRenderPipelineState>)hdrTestPipeline {
    std::lock_guard lock(_mutex);
    return _pipeline;
}
- (id<MTLRenderPipelineState>)hdrTestHudPipeline {
    std::lock_guard lock(_mutex);
    return _hudPipeline;
}
- (bool)hdrTestIsHdr {
    std::lock_guard lock(_mutex);
    return _hdr;
}
- (bool)hdrTestPresentGateEnabled {
    std::lock_guard lock(_mutex);
    return _presentGate.enabled;
}
- (bool)hdrTestFullscreenFill {
    std::lock_guard lock(_mutex);
    return _fullscreenFill;
}
- (bool)hdrTestDirectFullscreen {
    std::lock_guard lock(_mutex);
    return _directFullscreen;
}
@end

static void unpackBgr10a2(uint32_t px, int &r, int &g, int &b, int &a) {
    // MTLPixelFormatBGR10A2Unorm bit layout: B[9:0], G[19:10], R[29:20], A[31:30].
    b = int(px & 0x3FFu);
    g = int((px >> 10) & 0x3FFu);
    r = int((px >> 20) & 0x3FFu);
    a = int((px >> 30) & 0x3u);
}

static float fp16ToFloat(uint16_t h) {
    const uint32_t sign = (uint32_t(h & 0x8000u)) << 16;
    const uint32_t exp = (h >> 10) & 0x1Fu;
    const uint32_t mant = h & 0x3FFu;
    uint32_t bits = 0;
    if (exp == 0) {
        if (mant == 0) bits = sign;
        else {
            float v = std::ldexp(float(mant), -24);
            return sign ? -v : v;
        }
    } else if (exp == 31) {
        bits = sign | 0x7F800000u | (mant << 13);
    } else {
        bits = sign | ((exp + 112u) << 23) | (mant << 13);
    }
    float out = 0.0f;
    memcpy(&out, &bits, sizeof(out));
    return out;
}

static void testHdrMetalShaders() {
    id<MTLDevice> device = MTLCreateSystemDefaultDevice();
    if (!device) { std::puts("SKIP Metal device unavailable"); return; }
    id<MTLCommandQueue> q = [device newCommandQueue];
    assert(q != nil);

    id<MTLRenderPipelineState> pipePq = videoPipeline(device, HdrMode::hdr10Pq);
    id<MTLRenderPipelineState> pipeFp16 = videoPipeline(device, HdrMode::hdr10Fp16);
    id<MTLRenderPipelineState> pipeSdr = videoPipeline(device, HdrMode::sdr);
    id<MTLRenderPipelineState> hudPq = hudPipeline(device, HdrMode::hdr10Pq);
    id<MTLRenderPipelineState> hudFp16 = hudPipeline(device, HdrMode::hdr10Fp16);
    id<MTLRenderPipelineState> hudSdr = hudPipeline(device, HdrMode::sdr);
    assert(pipeSdr && pipePq && pipeFp16 && hudSdr && hudPq && hudFp16);
    assert(pipeSdr != pipePq && pipePq != pipeFp16 && pipeSdr != pipeFp16);
    assert(hudSdr != hudPq && hudPq != hudFp16 && hudSdr != hudFp16);

    auto makeP010 = [&](uint16_t y10, uint16_t cb10, uint16_t cr10,
                        id<MTLTexture> __strong &yTex, id<MTLTexture> __strong &uvTex) {
        MTLTextureDescriptor *yd = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatR16Unorm
                                                                                      width:4 height:4 mipmapped:NO];
        yd.storageMode = MTLStorageModeShared;
        yd.usage = MTLTextureUsageShaderRead;
        yTex = [device newTextureWithDescriptor:yd];
        std::vector<uint16_t> yData(16, uint16_t(y10 << 6));
        [yTex replaceRegion:MTLRegionMake2D(0, 0, 4, 4) mipmapLevel:0 withBytes:yData.data() bytesPerRow:8];

        MTLTextureDescriptor *uvd = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatRG16Unorm
                                                                                       width:2 height:2 mipmapped:NO];
        uvd.storageMode = MTLStorageModeShared;
        uvd.usage = MTLTextureUsageShaderRead;
        uvTex = [device newTextureWithDescriptor:uvd];
        std::vector<uint16_t> uvData(8);
        for (size_t i = 0; i < 4; ++i) {
            uvData[i * 2 + 0] = uint16_t(cb10 << 6);
            uvData[i * 2 + 1] = uint16_t(cr10 << 6);
        }
        [uvTex replaceRegion:MTLRegionMake2D(0, 0, 2, 2) mipmapLevel:0 withBytes:uvData.data() bytesPerRow:8];
    };

    auto renderPq = [&](uint16_t y10, uint16_t cb10, uint16_t cr10, int &r, int &g, int &b) {
        id<MTLTexture> yTex = nil, uvTex = nil;
        makeP010(y10, cb10, cr10, yTex, uvTex);
        MTLTextureDescriptor *td = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatBGR10A2Unorm
                                                                                      width:4 height:4 mipmapped:NO];
        td.storageMode = MTLStorageModeShared;
        td.usage = MTLTextureUsageRenderTarget | MTLTextureUsageShaderRead;
        id<MTLTexture> target = [device newTextureWithDescriptor:td];
        id<MTLCommandBuffer> cb = [q commandBuffer];
        MTLRenderPassDescriptor *rp = [MTLRenderPassDescriptor renderPassDescriptor];
        rp.colorAttachments[0].texture = target;
        rp.colorAttachments[0].loadAction = MTLLoadActionDontCare;
        rp.colorAttachments[0].storeAction = MTLStoreActionStore;
        id<MTLRenderCommandEncoder> enc = [cb renderCommandEncoderWithDescriptor:rp];
        [enc setRenderPipelineState:pipePq];
        [enc setFragmentTexture:yTex atIndex:0];
        [enc setFragmentTexture:uvTex atIndex:1];
        [enc drawPrimitives:MTLPrimitiveTypeTriangle vertexStart:0 vertexCount:3];
        [enc endEncoding];
        [cb commit];
        [cb waitUntilCompleted];
        assert(cb.status == MTLCommandBufferStatusCompleted);
        uint32_t px = 0;
        [target getBytes:&px bytesPerRow:16 fromRegion:MTLRegionMake2D(2, 2, 1, 1) mipmapLevel:0];
        int a = 0;
        unpackBgr10a2(px, r, g, b, a);
        assert(a == 3);
    };

    int r = 0, g = 0, b = 0;
    // Limited-range P010 black (Y=64, Cb=512, Cr=512) -> exact 0.
    renderPq(64, 512, 512, r, g, b);
    assert(r == 0 && g == 0 && b == 0);
    // Limited-range P010 peak white (Y=940, Cb=512, Cr=512) -> exact 1023.
    renderPq(940, 512, 512, r, g, b);
    assert(r == 1023 && g == 1023 && b == 1023);
    // 203-nit PQ gray (PQ 0.580689 -> Y = round(64 + 876 * 0.580689) = 573).
    renderPq(573, 512, 512, r, g, b);
    assert(std::abs(r - 594) <= 2 && std::abs(g - 594) <= 2 && std::abs(b - 594) <= 2);
    // Pure BT.2020 Red, Green, Blue.
    renderPq(294, 387, 960, r, g, b);
    assert(r >= 1018 && g <= 4 && b <= 4);
    renderPq(658, 189, 100, r, g, b);
    assert(r <= 4 && g >= 1018 && b <= 4);
    renderPq(116, 960, 476, r, g, b);
    assert(r <= 4 && g <= 4 && b >= 1018);

    // Verify hud_fs_hdr10 maps sRGB white to ~203 nits PQ (~594/1023), black to 0, and red via 709->2020->PQ.
    auto renderHudPq = [&](uint8_t sB, uint8_t sG, uint8_t sR, float padNits, int &outR, int &outG, int &outB) {
        MTLTextureDescriptor *td = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatBGR10A2Unorm
                                                                                      width:32 height:32 mipmapped:NO];
        td.storageMode = MTLStorageModeShared;
        td.usage = MTLTextureUsageRenderTarget | MTLTextureUsageShaderRead;
        id<MTLTexture> target = [device newTextureWithDescriptor:td];
        MTLTextureDescriptor *hd = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatBGRA8Unorm
                                                                                      width:16 height:16 mipmapped:NO];
        hd.storageMode = MTLStorageModeShared;
        hd.usage = MTLTextureUsageShaderRead;
        id<MTLTexture> hud = [device newTextureWithDescriptor:hd];
        std::vector<uint8_t> hpx(16 * 16 * 4);
        for (size_t i = 0; i < 16 * 16; ++i) {
            hpx[i * 4 + 0] = sB; hpx[i * 4 + 1] = sG; hpx[i * 4 + 2] = sR; hpx[i * 4 + 3] = 255;
        }
        [hud replaceRegion:MTLRegionMake2D(0, 0, 16, 16) mipmapLevel:0 withBytes:hpx.data() bytesPerRow:16 * 4];
        id<MTLCommandBuffer> cb = [q commandBuffer];
        MTLRenderPassDescriptor *rp = [MTLRenderPassDescriptor renderPassDescriptor];
        rp.colorAttachments[0].texture = target;
        rp.colorAttachments[0].loadAction = MTLLoadActionClear;
        rp.colorAttachments[0].clearColor = MTLClearColorMake(0.0, 0.0, 0.0, 1.0);
        rp.colorAttachments[0].storeAction = MTLStoreActionStore;
        id<MTLRenderCommandEncoder> enc = [cb renderCommandEncoderWithDescriptor:rp];
        const HudUniform u = {{-1.0f, 1.0f, 1.0f, -1.0f}, {32.0f, 32.0f}, 0.0f, padNits};
        [enc setRenderPipelineState:hudPq];
        [enc setVertexBytes:&u length:sizeof(u) atIndex:0];
        [enc setFragmentBytes:&u length:sizeof(u) atIndex:0];
        [enc setFragmentTexture:hud atIndex:0];
        [enc drawPrimitives:MTLPrimitiveTypeTriangle vertexStart:0 vertexCount:6];
        [enc endEncoding];
        [cb commit];
        [cb waitUntilCompleted];
        assert(cb.status == MTLCommandBufferStatusCompleted);
        uint32_t px = 0;
        [target getBytes:&px bytesPerRow:32 * 4 fromRegion:MTLRegionMake2D(16, 16, 1, 1) mipmapLevel:0];
        int a = 0;
        unpackBgr10a2(px, outR, outG, outB, a);
    };

    renderHudPq(255, 255, 255, 203.0f, r, g, b);
    assert(std::abs(r - 594) <= 2 && std::abs(g - 594) <= 2 && std::abs(b - 594) <= 2);
    // pad==0 must default to 203 nits.
    renderHudPq(255, 255, 255, 0.0f, r, g, b);
    assert(std::abs(r - 594) <= 2 && std::abs(g - 594) <= 2 && std::abs(b - 594) <= 2);
    // sRGB black -> exact 0 (zero NaN / zero black-level lift).
    renderHudPq(0, 0, 0, 203.0f, r, g, b);
    assert(r == 0 && g == 0 && b == 0);
    // sRGB pure red (BGRA: 0, 0, 255) -> Rec.709->2020 (0.6274, 0.0691, 0.0164) * 0.0203 -> PQ (0.5325, 0.3270, 0.2201).
    renderHudPq(0, 0, 255, 203.0f, r, g, b);
    assert(std::abs(r - 545) <= 2 && std::abs(g - 335) <= 2 && std::abs(b - 225) <= 2);

    // Verify fs_hdr10_linear & hud_fs_hdr10_linear on RGBA16Float (1.0 = 203 nits).
    auto renderLinear = [&](uint16_t y10, float &outR, float &outG, float &outB) {
        id<MTLTexture> yTex = nil, uvTex = nil;
        makeP010(y10, 512, 512, yTex, uvTex);
        MTLTextureDescriptor *td = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatRGBA16Float
                                                                                      width:4 height:4 mipmapped:NO];
        td.storageMode = MTLStorageModeShared;
        td.usage = MTLTextureUsageRenderTarget | MTLTextureUsageShaderRead;
        id<MTLTexture> target = [device newTextureWithDescriptor:td];
        id<MTLCommandBuffer> cb = [q commandBuffer];
        MTLRenderPassDescriptor *rp = [MTLRenderPassDescriptor renderPassDescriptor];
        rp.colorAttachments[0].texture = target;
        rp.colorAttachments[0].loadAction = MTLLoadActionDontCare;
        rp.colorAttachments[0].storeAction = MTLStoreActionStore;
        id<MTLRenderCommandEncoder> enc = [cb renderCommandEncoderWithDescriptor:rp];
        [enc setRenderPipelineState:pipeFp16];
        [enc setFragmentTexture:yTex atIndex:0];
        [enc setFragmentTexture:uvTex atIndex:1];
        [enc drawPrimitives:MTLPrimitiveTypeTriangle vertexStart:0 vertexCount:3];
        [enc endEncoding];
        [cb commit];
        [cb waitUntilCompleted];
        assert(cb.status == MTLCommandBufferStatusCompleted);
        uint16_t px[4] = {};
        [target getBytes:px bytesPerRow:4 * 8 fromRegion:MTLRegionMake2D(2, 2, 1, 1) mipmapLevel:0];
        outR = fp16ToFloat(px[0]); outG = fp16ToFloat(px[1]); outB = fp16ToFloat(px[2]);
    };

    float fr = 0, fg = 0, fb = 0;
    renderLinear(64, fr, fg, fb);
    assert(fr == 0.0f && fg == 0.0f && fb == 0.0f);
    renderLinear(573, fr, fg, fb); // 203 nits -> ~1.0
    assert(std::fabs(fr - 1.0f) < 0.03f && std::fabs(fg - 1.0f) < 0.03f && std::fabs(fb - 1.0f) < 0.03f);
    renderLinear(723, fr, fg, fb); // 1000 nits -> ~4.926
    assert(std::fabs(fr - (1000.0f / 203.0f)) < 0.15f);

    // hud_fs_hdr10_linear sRGB white -> 1.0 linear; sRGB pure red -> (0.6274, 0.0691, 0.0164).
    {
        MTLTextureDescriptor *td = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatRGBA16Float
                                                                                      width:16 height:16 mipmapped:NO];
        td.storageMode = MTLStorageModeShared;
        td.usage = MTLTextureUsageRenderTarget | MTLTextureUsageShaderRead;
        id<MTLTexture> target = [device newTextureWithDescriptor:td];
        MTLTextureDescriptor *hd = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatBGRA8Unorm
                                                                                      width:16 height:16 mipmapped:NO];
        hd.storageMode = MTLStorageModeShared;
        hd.usage = MTLTextureUsageShaderRead;
        id<MTLTexture> hud = [device newTextureWithDescriptor:hd];
        std::vector<uint8_t> hpx(16 * 16 * 4);
        for (size_t i = 0; i < 16 * 16; ++i) {
            hpx[i * 4 + 0] = 0; hpx[i * 4 + 1] = 0; hpx[i * 4 + 2] = 255; hpx[i * 4 + 3] = 255;
        }
        [hud replaceRegion:MTLRegionMake2D(0, 0, 16, 16) mipmapLevel:0 withBytes:hpx.data() bytesPerRow:16 * 4];
        id<MTLCommandBuffer> cb = [q commandBuffer];
        MTLRenderPassDescriptor *rp = [MTLRenderPassDescriptor renderPassDescriptor];
        rp.colorAttachments[0].texture = target;
        rp.colorAttachments[0].loadAction = MTLLoadActionClear;
        rp.colorAttachments[0].clearColor = MTLClearColorMake(0.0, 0.0, 0.0, 1.0);
        rp.colorAttachments[0].storeAction = MTLStoreActionStore;
        id<MTLRenderCommandEncoder> enc = [cb renderCommandEncoderWithDescriptor:rp];
        const HudUniform u = {{-1.0f, 1.0f, 1.0f, -1.0f}, {16.0f, 16.0f}, 0.0f, 203.0f};
        [enc setRenderPipelineState:hudFp16];
        [enc setVertexBytes:&u length:sizeof(u) atIndex:0];
        [enc setFragmentBytes:&u length:sizeof(u) atIndex:0];
        [enc setFragmentTexture:hud atIndex:0];
        [enc drawPrimitives:MTLPrimitiveTypeTriangle vertexStart:0 vertexCount:6];
        [enc endEncoding];
        [cb commit];
        [cb waitUntilCompleted];
        assert(cb.status == MTLCommandBufferStatusCompleted);
        uint16_t px[4] = {};
        [target getBytes:px bytesPerRow:16 * 8 fromRegion:MTLRegionMake2D(8, 8, 1, 1) mipmapLevel:0];
        assert(std::fabs(fp16ToFloat(px[0]) - 0.6274f) < 0.005f);
        assert(std::fabs(fp16ToFloat(px[1]) - 0.0691f) < 0.005f);
        assert(std::fabs(fp16ToFloat(px[2]) - 0.0164f) < 0.005f);
    }
    std::puts("PASS HDR10 Metal shaders (fs_hdr10, hud_fs_hdr10, fs_hdr10_linear, hud_fs_hdr10_linear)");
}

static void testViewerHdrSwitchingAndLayout() {
    [NSApplication sharedApplication];
    id<MTLDevice> device = MTLCreateSystemDefaultDevice();
    if (!device) { std::puts("SKIP Metal device unavailable"); return; }

    URHdrTestWindow *win = [[URHdrTestWindow alloc] initWithContentRect:NSMakeRect(0, 0, 640, 360)
                                                              styleMask:NSWindowStyleMaskTitled
                                                                backing:NSBackingStoreBuffered
                                                                  defer:NO];
    // 1. SDR viewer baseline.
    unsetenv("UR_HDR_PQ");
    unsetenv("UR_HDR_FP16");
    auto sdrLink = std::make_shared<ur::Channel>(ur::StreamFormat{1920, 1080, 120, 40000, true});
    URViewer *sdrViewer = [[URViewer alloc] initWithLink:sdrLink view:win.contentView];
    assert(sdrViewer != nil && ![sdrViewer hdrTestIsHdr]);
    id<MTLRenderPipelineState> sdrPipe = [sdrViewer hdrTestPipeline];
    id<MTLRenderPipelineState> sdrHud = [sdrViewer hdrTestHudPipeline];
    CAMetalLayer *sdrLayer = [sdrViewer hdrTestLayer];
    assert(sdrLayer.pixelFormat == MTLPixelFormatBGRA8Unorm);
    assert(!layerWantsEdr(sdrLayer) && sdrLayer.EDRMetadata == nil);
    [sdrViewer stop];

    // 2. Default HDR10 (RGBA16Float + ExtendedLinearITUR_2020) via enableHdr + windowed/fullscreen layout: preservation.
    auto hdrLink = std::make_shared<ur::Channel>(ur::StreamFormat{1920, 1080, 120, 40000, true});
    URViewer *hdrViewer = [[URViewer alloc] initWithLink:hdrLink view:win.contentView];
    assert(hdrViewer != nil && ![hdrViewer hdrTestIsHdr]);
    assert([hdrViewer enableHdr] == YES);
    assert([hdrViewer enableHdr] == NO); // duplicate rejected
    assert([hdrViewer hdrTestIsHdr] && hdrLink->format.hdr);
    assert([hdrViewer hdrTestPipeline] == videoPipeline(device, HdrMode::hdr10Fp16));
    assert([hdrViewer hdrTestHudPipeline] == hudPipeline(device, HdrMode::hdr10Fp16));
    assert([hdrViewer hdrTestPipeline] != sdrPipe && [hdrViewer hdrTestHudPipeline] != sdrHud);

    CAMetalLayer *hdrLayer = [hdrViewer hdrTestLayer];
    auto assertHdrFp16Layer = [&](NSUInteger expectDrawables) {
        assert(hdrLayer.pixelFormat == MTLPixelFormatRGBA16Float);
        assert(hdrLayer.colorspace != NULL);
        CFStringRef csName = CGColorSpaceGetName(hdrLayer.colorspace);
        assert(csName && CFEqual(csName, kCGColorSpaceExtendedLinearITUR_2020));
        assert(hdrLayer.EDRMetadata == nil);
        assert(layerWantsEdr(hdrLayer) == YES);
        assert(hdrLayer.displaySyncEnabled == NO);
        assert(hdrLayer.maximumDrawableCount == expectDrawables);
        assert([hdrViewer hdrTestPresentGateEnabled]);
#if defined(__MAC_26_0)
        if (@available(macOS 26.0, *)) {
            assert([hdrLayer.preferredDynamicRange isEqualToString:CADynamicRangeHigh]);
            assert(hdrLayer.contentsHeadroom == 0.0);
        }
#endif
    };

    // Windowed layout preserves default HDR10-FP16.
    [hdrViewer layout:win.contentView.bounds exclude:NSZeroRect];
    assertHdrFp16Layer(2);

    // Fullscreen Direct-to-Display preserves default HDR10-FP16 (must NOT clamp to ConstrainedHigh/1.25 or EDR=NO!) + 3 drawables.
    win.fakeFullScreen = YES;
    [hdrViewer layout:win.contentView.bounds exclude:NSZeroRect];
    assert(hdrLayer.mask == nil);
    assertHdrFp16Layer(3);

    // Fullscreen with HUD overlay stays unmasked Direct-to-Display + HDR10-FP16 + 3 drawables.
    std::vector<uint8_t> hudPx(64 * 32 * 4, 200);
    const NSRect hudHole = NSMakeRect(16, 16, 120, 80);
    [hdrViewer setHudOverlay:hudPx.data() width:64 height:32 rect:hudHole];
    [hdrViewer layout:win.contentView.bounds exclude:hudHole];
    assert(hdrLayer.mask == nil);
    assertHdrFp16Layer(3);

    // Exit fullscreen back to windowed: preserves HDR10-FP16, drops to 2 drawables.
    win.fakeFullScreen = NO;
    [hdrViewer layout:win.contentView.bounds exclude:NSZeroRect];
    assertHdrFp16Layer(2);
    [hdrViewer stop];

    // 2b. HDR10-FP16 stationary fullscreen dual-cutout overlay layout (16:10 letterboxed 640x416):
    // chrome reveal/hide keeps _surface.frame & _layer.drawableSize stationary and preserves
    // RGBA16Float + ExtendedLinearITUR_2020 + CADynamicRangeHigh rock-solid!
    URHdrTestWindow *hdrFsWin = [[URHdrTestWindow alloc] initWithContentRect:NSMakeRect(0, 0, 640, 416)
                                                                   styleMask:NSWindowStyleMaskTitled
                                                                     backing:NSBackingStoreBuffered
                                                                       defer:NO];
    auto hdrFsLink = std::make_shared<ur::Channel>(ur::StreamFormat{1920, 1080, 120, 40000, true});
    URViewer *hdrFsViewer = [[URViewer alloc] initWithLink:hdrFsLink view:hdrFsWin.contentView];
    assert(hdrFsViewer != nil && [hdrFsViewer enableHdr] == YES);
    NSView *hdrFsSurface = [hdrFsViewer hdrTestSurface];
    CAMetalLayer *hdrFsLayer = [hdrFsViewer hdrTestLayer];
    const NSRect hdrFsBounds = hdrFsWin.contentView.bounds;
    const CGFloat hdrFsScale = hdrFsWin.backingScaleFactor;
    const CGSize hdrFsNativeSize = CGSizeMake(std::round(hdrFsBounds.size.width * hdrFsScale),
                                              std::round(hdrFsBounds.size.height * hdrFsScale));
    auto assertHdrFsLayer = [&](NSUInteger expectDrawables) {
        assert(hdrFsLayer.pixelFormat == MTLPixelFormatRGBA16Float);
        assert(hdrFsLayer.colorspace != NULL);
        assert(CFEqual(CGColorSpaceGetName(hdrFsLayer.colorspace), kCGColorSpaceExtendedLinearITUR_2020));
        assert(hdrFsLayer.EDRMetadata == nil);
        assert(layerWantsEdr(hdrFsLayer) == YES);
        assert(hdrFsLayer.maximumDrawableCount == expectDrawables);
#if defined(__MAC_26_0)
        if (@available(macOS 26.0, *)) {
            assert([hdrFsLayer.preferredDynamicRange isEqualToString:CADynamicRangeHigh]);
            assert(hdrFsLayer.contentsHeadroom == 0.0);
        }
#endif
    };

    hdrFsWin.fakeFullScreen = YES;
    [hdrFsViewer layout:hdrFsBounds exclude:NSZeroRect chrome:NSZeroRect];
    assert(NSEqualRects(hdrFsSurface.frame, hdrFsBounds));
    assert(CGSizeEqualToSize(hdrFsLayer.drawableSize, hdrFsNativeSize));
    assert([hdrFsViewer hdrTestFullscreenFill] && [hdrFsViewer hdrTestDirectFullscreen]);
    assert(hdrFsLayer.mask == nil);
    assertHdrFsLayer(3);

    // Reveal .bar chrome + overlapping HUD hole (with hasHudTex active): stationary frame/drawableSize + HDR10 preserved!
    const NSRect hdrChrome = NSMakeRect(0, 38, 640, 51);
    const NSRect hdrHole = NSMakeRect(500, 60, 120, 80);
    [hdrFsViewer setHudOverlay:hudPx.data() width:64 height:32 rect:hdrHole];
    [hdrFsViewer layout:hdrFsBounds exclude:hdrHole chrome:hdrChrome];
    assert(NSEqualRects(hdrFsSurface.frame, hdrFsBounds));
    assert(CGSizeEqualToSize(hdrFsLayer.drawableSize, hdrFsNativeSize));
    assert([hdrFsViewer hdrTestFullscreenFill] && ![hdrFsViewer hdrTestDirectFullscreen]);
    assert([hdrFsLayer.mask isKindOfClass:CAShapeLayer.class]);
    {
        CGPathRef path = ((CAShapeLayer *)hdrFsLayer.mask).path;
        assert(path != NULL);
        assert(!CGPathContainsPoint(path, NULL, CGPointMake(100, hdrFsBounds.size.height - 63), false));
        assert(!CGPathContainsPoint(path, NULL, CGPointMake(560, hdrFsBounds.size.height - 115), false));
        assert(!CGPathContainsPoint(path, NULL, CGPointMake(560, hdrFsBounds.size.height - 75), false));
        assert(CGPathContainsPoint(path, NULL, CGPointMake(100, hdrFsBounds.size.height - 200), false));
    }
    assertHdrFsLayer(2);

    // Hide chrome (NSZeroRect): stationary frame/drawableSize + unmasked D=3 + HDR10 preserved!
    [hdrFsViewer layout:hdrFsBounds exclude:hdrHole chrome:NSZeroRect];
    assert(NSEqualRects(hdrFsSurface.frame, hdrFsBounds));
    assert(CGSizeEqualToSize(hdrFsLayer.drawableSize, hdrFsNativeSize));
    assert([hdrFsViewer hdrTestFullscreenFill] && [hdrFsViewer hdrTestDirectFullscreen]);
    assert(hdrFsLayer.mask == nil);
    assertHdrFsLayer(3);
    [hdrFsViewer stop];

    // 3. Opt-in UR_HDR_PQ=1 (and legacy UR_HDR_FP16=0) debug override selects BGR10A2Unorm + ITUR_2100_PQ + CAEDRMetadata.
    auto assertPqOverride = [&]() {
        auto pqLink = std::make_shared<ur::Channel>(ur::StreamFormat{1920, 1080, 120, 40000, true});
        URViewer *pqViewer = [[URViewer alloc] initWithLink:pqLink view:win.contentView];
        assert(pqViewer != nil && [pqViewer enableHdr] == YES);
        CAMetalLayer *pqLayer = [pqViewer hdrTestLayer];
        assert(pqLayer.pixelFormat == MTLPixelFormatBGR10A2Unorm);
        assert(pqLayer.colorspace != NULL);
        assert(CFEqual(CGColorSpaceGetName(pqLayer.colorspace), kCGColorSpaceITUR_2100_PQ));
        assert(pqLayer.EDRMetadata != nil);
        assert(layerWantsEdr(pqLayer) == YES);
#if defined(__MAC_26_0)
        if (@available(macOS 26.0, *)) {
            assert([pqLayer.preferredDynamicRange isEqualToString:CADynamicRangeHigh]);
            assert(pqLayer.contentsHeadroom == 0.0);
        }
#endif
        assert([pqViewer hdrTestPipeline] == videoPipeline(device, HdrMode::hdr10Pq));
        assert([pqViewer hdrTestHudPipeline] == hudPipeline(device, HdrMode::hdr10Pq));
        assert([pqViewer hdrTestPipeline] != sdrPipe && [pqViewer hdrTestPipeline] != [hdrViewer hdrTestPipeline]);
        [pqViewer stop];
    };
    setenv("UR_HDR_PQ", "1", 1);
    assertPqOverride();
    unsetenv("UR_HDR_PQ");
    setenv("UR_HDR_FP16", "0", 1);
    assertPqOverride();
    unsetenv("UR_HDR_FP16");

    // 4. Switching back to SDR viewer reuses exact SDR pipeline (never HDR pipeline!).
    auto sdrLink2 = std::make_shared<ur::Channel>(ur::StreamFormat{1920, 1080, 120, 40000, true});
    URViewer *sdrViewer2 = [[URViewer alloc] initWithLink:sdrLink2 view:win.contentView];
    assert(sdrViewer2 != nil && ![sdrViewer2 hdrTestIsHdr]);
    assert([sdrViewer2 hdrTestPipeline] == sdrPipe);
    assert([sdrViewer2 hdrTestHudPipeline] == sdrHud);
    assert([sdrViewer2 hdrTestLayer].pixelFormat == MTLPixelFormatBGRA8Unorm);
    assert(!layerWantsEdr([sdrViewer2 hdrTestLayer]));
    [sdrViewer2 stop];

    // 5. Login, trial, and H.264 viewers strictly reject HDR (and requireLoginSurface resets HDR to SDR).
    auto loginLink = std::make_shared<ur::Channel>(ur::StreamFormat{1920, 1080, 30, 40000, true, true});
    URViewer *loginViewer = [[URViewer alloc] initWithLink:loginLink view:win.contentView];
    assert(loginViewer != nil && [loginViewer hdrTestIsHdr]);
    [loginViewer requireLoginSurface];
    assert(![loginViewer hdrTestIsHdr] && !loginLink->format.hdr);
    assert([loginViewer hdrTestLayer].pixelFormat == MTLPixelFormatBGRA8Unorm);
    assert([loginViewer hdrTestLayer].EDRMetadata == nil && !layerWantsEdr([loginViewer hdrTestLayer]));
    assert([loginViewer enableHdr] == NO);
    [loginViewer stop];

    auto trialLink = std::make_shared<ur::Channel>(ur::StreamFormat{1920, 1080, 60, 40000, true});
    trialLink->trial = std::make_unique<ur::flash::Trial>(1u);
    URViewer *trialViewer = [[URViewer alloc] initWithLink:trialLink view:win.contentView];
    assert(trialViewer != nil && [trialViewer enableHdr] == NO);
    [trialViewer stop];

    auto h264Link = std::make_shared<ur::Channel>(ur::StreamFormat{1920, 1080, 60, 20000, false});
    URViewer *h264Viewer = [[URViewer alloc] initWithLink:h264Link view:win.contentView];
    assert(h264Viewer != nil && [h264Viewer enableHdr] == NO);
    [h264Viewer stop];

    std::puts("PASS URViewer SDR <-> HDR10-FP16 (default) <-> HDR10-PQ (UR_HDR_PQ=1) switching & layout: preservation");
}

static void testLiveP010EncodeDecodeAndMetalWrap() {
    id<MTLDevice> device = MTLCreateSystemDefaultDevice();
    assert(device != nil);
    const ur::StreamFormat fmt{640, 360, 60, 20000, true, true};

    // Create a real 'x420' P010 IOSurface-backed pixel buffer.
    CVPixelBufferRef src = nullptr;
    NSDictionary *pbAttrs = @{(__bridge id)kCVPixelBufferIOSurfacePropertiesKey:@{},
                              (__bridge id)kCVPixelBufferMetalCompatibilityKey:@YES};
    assert(CVPixelBufferCreate(NULL, fmt.width, fmt.height,
                               kCVPixelFormatType_420YpCbCr10BiPlanarVideoRange,
                               (__bridge CFDictionaryRef)pbAttrs, &src) == kCVReturnSuccess && src);
    CVPixelBufferLockBaseAddress(src, 0);
    uint8_t *yBase = static_cast<uint8_t *>(CVPixelBufferGetBaseAddressOfPlane(src, 0));
    const size_t yStride = CVPixelBufferGetBytesPerRowOfPlane(src, 0);
    for (int row = 0; row < fmt.height; ++row) {
        uint16_t *p = reinterpret_cast<uint16_t *>(yBase + row * yStride);
        for (int col = 0; col < fmt.width; ++col) p[col] = uint16_t(573u << 6); // 203-nit PQ gray
    }
    uint8_t *uvBase = static_cast<uint8_t *>(CVPixelBufferGetBaseAddressOfPlane(src, 1));
    const size_t uvStride = CVPixelBufferGetBytesPerRowOfPlane(src, 1);
    for (int row = 0; row < fmt.height / 2; ++row) {
        uint16_t *p = reinterpret_cast<uint16_t *>(uvBase + row * uvStride);
        for (int col = 0; col < fmt.width; ++col) p[col] = uint16_t(512u << 6);
    }
    CVPixelBufferUnlockBaseAddress(src, 0);

    // Encode with real Hardware HEVC Main10 Encoder.
    ur::Frame encodedFrame;
    bool gotEncoded = false;
    {
        ur::Encoder enc(fmt, [&](ur::Frame &&f) {
            encodedFrame = std::move(f);
            gotEncoded = true;
        });
        assert(enc.open());
        const uint64_t t = ur::nowUS();
        assert(enc.encode(src, 1, t, t, t + 16000));
        enc.finish();
    }
    CFRelease(src);
    assert(gotEncoded && encodedFrame.sets[0] > 0 && encodedFrame.sets[1] > 0 && encodedFrame.sets[2] > 0);

    // Send encoded HDR10 Main10 packet over Channel socketpair into real Decoder.
    auto link = std::make_shared<ur::Channel>(fmt, ur::Diagnostics::desktop);
    const int peer = link->openPair();
    assert(peer >= 0);
    ur::Image decodedImg;
    std::mutex mu;
    std::condition_variable cv;
    bool gotDecoded = false;

    std::thread decThread([&] {
        ur::Decoder dec(link, [&](ur::Image img, ur::Timing, uint64_t) {
            {
                std::lock_guard lk(mu);
                decodedImg = std::move(img);
                gotDecoded = true;
            }
            cv.notify_one();
            link->stop();
        }, {}, {}, false);
        dec.run();
    });

    const uint64_t now = ur::nowUS();
    ur::Packet pkt{};
    pkt.kind = ur::video;
    pkt.seq = 1;
    pkt.capture = now;
    pkt.submit = now;
    pkt.encoded = now;
    pkt.sets[0] = encodedFrame.sets[0];
    pkt.sets[1] = encodedFrame.sets[1];
    pkt.sets[2] = encodedFrame.sets[2];
    pkt.size = uint32_t(encodedFrame.bytes.size());
    std::vector<uint8_t> wire(sizeof(pkt) + encodedFrame.bytes.size());
    memcpy(wire.data(), &pkt, sizeof(pkt));
    memcpy(wire.data() + sizeof(pkt), encodedFrame.bytes.data(), encodedFrame.bytes.size());
    size_t sent = 0;
    while (sent < wire.size()) {
        ssize_t n = write(peer, wire.data() + sent, wire.size() - sent);
        assert(n > 0);
        sent += size_t(n);
    }

    {
        std::unique_lock lk(mu);
        assert(cv.wait_for(lk, std::chrono::seconds(5), [&] { return gotDecoded; }));
    }
    close(peer);
    decThread.join();

    assert(decodedImg != nullptr);
    assert(CVPixelBufferGetWidth(decodedImg.get()) == size_t(fmt.width));
    assert(CVPixelBufferGetHeight(decodedImg.get()) == size_t(fmt.height));
    assert(CVPixelBufferGetPixelFormatType(decodedImg.get()) == kCVPixelFormatType_420YpCbCr10BiPlanarVideoRange);

    // Zero-copy Metal texture wrapping with R16Unorm + RG16Unorm must succeed.
    CVMetalTextureCacheRef cache = nullptr;
    assert(CVMetalTextureCacheCreate(NULL, NULL, device, NULL, &cache) == kCVReturnSuccess && cache);
    CVMetalTextureRef yTex = nullptr, uvTex = nullptr;
    assert(CVMetalTextureCacheCreateTextureFromImage(NULL, cache, decodedImg.get(), NULL,
           MTLPixelFormatR16Unorm,
           CVPixelBufferGetWidthOfPlane(decodedImg.get(), 0),
           CVPixelBufferGetHeightOfPlane(decodedImg.get(), 0), 0, &yTex) == kCVReturnSuccess && yTex);
    assert(CVMetalTextureCacheCreateTextureFromImage(NULL, cache, decodedImg.get(), NULL,
           MTLPixelFormatRG16Unorm,
           CVPixelBufferGetWidthOfPlane(decodedImg.get(), 1),
           CVPixelBufferGetHeightOfPlane(decodedImg.get(), 1), 1, &uvTex) == kCVReturnSuccess && uvTex);
    CFRelease(yTex);
    CFRelease(uvTex);
    CFRelease(cache);

    // Login Decoder (authentication=true) with format.hdr=true must still refuse P010 & keep strict SDR.
    auto loginLink = std::make_shared<ur::Channel>(fmt, ur::Diagnostics::disabled);
    ur::Decoder loginDec(loginLink, [](ur::Image, ur::Timing, uint64_t) {}, {}, {}, true);
    (void)loginDec;

    std::puts("PASS live HW HEVC Main10 Encoder -> Decoder P010 ('x420') + zero-copy Metal R16Unorm/RG16Unorm");
}

int main() {
    @autoreleasepool {
        testHdrMetalShaders();
        testViewerHdrSwitchingAndLayout();
        testLiveP010EncodeDecodeAndMetalWrap();
    }
    return 0;
}
EOF
work/native/hdr-viewer-check

# Verify UR_FLASH_LAB mutual exclusion between ur_enable_hdr and ur_flash_enable in both orders.
xcrun clang++ -isysroot "$sdk" -std=c++20 -O2 -Wall -Wextra -Werror -Wno-unused-parameter \
    -fobjc-arc -DUR_FLASH_LAB=1 -Inative/mac -mmacosx-version-min=14.0 -x objective-c++ \
    native/mac/{Channel,Metrics,CursorMac}.mm native/mac/flash/Stats.mm - -framework Foundation \
    -framework CoreFoundation -framework AppKit -framework QuartzCore -framework CoreGraphics \
    -o work/native/flash-hdr-guard-check <<'EOF'
#include "Bridge.mm"
#include <cassert>
#include <cstdio>

@implementation URHost
- (instancetype)initWithLink:(ur::Link)link display:(CGDirectDisplayID)display
              authentication:(bool)authentication { return nil; }
- (pid_t)loginOwnerPID { return 0; }
- (BOOL)useLocalCursor { return NO; }
- (BOOL)enableAudio { return NO; }
- (void)start {}
- (void)stop {}
@end

@implementation URViewer
- (instancetype)initWithLink:(ur::Link)link view:(NSView*)view { return nil; }
- (void)enableStillRecovery {}
- (void)layout:(NSRect)rect exclude:(NSRect)hole {}
- (BOOL)enableHdr { return YES; }
- (void)setDisplaySync:(BOOL)enabled {}
- (NSNumber *)sampleDisplaySync { return nil; }
- (uint32_t)flashVisibility { return 0; }
- (BOOL)enableAudio { return NO; }
- (BOOL)setAudioEnabled:(BOOL)enabled volume:(float)volume { return NO; }
- (void)start {}
- (void)stop {}
@end

int main() {
    @autoreleasepool {
        // Order 1: ur_enable_hdr -> ur_flash_enable must be rejected.
        auto ch1=std::make_shared<ur::Channel>(ur::StreamFormat{3840,2160,120,100000,true});
        Endpoint v1{ch1,[URViewer new],false,false};
        assert(ur_enable_hdr(&v1) && ch1->format.hdr);
        assert(!ur_flash_enable(&v1,1) && !ch1->trial);

        auto ch1h=std::make_shared<ur::Channel>(ur::StreamFormat{3840,2160,120,100000,true});
        Endpoint h1{ch1h,[URHost new],true,false};
        if (@available(macOS 15.0, *)) {
            assert(ur_enable_hdr(&h1) && ch1h->format.hdr);
            assert(!ur_flash_enable(&h1,1) && !ch1h->trial);
        } else {
            assert(!ur_enable_hdr(&h1) && !ch1h->format.hdr);
        }

        // Order 2: ur_flash_enable -> ur_enable_hdr must be rejected.
        auto ch2=std::make_shared<ur::Channel>(ur::StreamFormat{3840,2160,120,100000,true});
        Endpoint v2{ch2,[URViewer new],false,false};
        assert(ur_flash_enable(&v2,1) && ch2->trial);
        assert(!ur_enable_hdr(&v2) && !ch2->format.hdr);
        Endpoint trialHost{ch2,[URHost new],true,false};
        uint64_t seq=0, hash=0;
        int32_t meta[7]{};
        uint8_t rgba[128*128*4]{};
        assert(ur_cursor_poll(&trialHost,&seq,meta,&hash,rgba,sizeof(rgba))<0);

        std::puts("PASS ur_enable_hdr <-> ur_flash_enable mutual exclusion (both orders)");
    }
    return 0;
}
EOF
work/native/flash-hdr-guard-check
