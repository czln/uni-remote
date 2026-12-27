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
    -fobjc-arc -Inative/mac -mmacosx-version-min=14.0 native/mac/{Channel,Metrics}.mm \
    scripts/mac-perf/SyncStateTests.mm -framework Foundation -framework CoreFoundation \
    -o work/native/sync-state
work/native/sync-state

xcrun clang++ -isysroot "$sdk" -std=c++20 -O2 -Wall -Wextra -Werror -Inative/mac \
    -mmacosx-version-min=14.0 scripts/mac-perf/LoginVisibilityTests.cpp -o work/native/login-visibility
work/native/login-visibility

xcrun clang++ -isysroot "$sdk" -std=c++20 -O2 -Wall -Wextra -Werror -fsanitize=address,undefined \
    -Inative/mac -mmacosx-version-min=14.0 scripts/mac-perf/ByteCreditTests.cpp \
    -o work/native/byte-credit
work/native/byte-credit

xcrun clang++ -isysroot "$sdk" -std=c++20 -O2 -Wall -Wextra -Werror -Wno-unused-parameter \
    -fobjc-arc -fsanitize=address,undefined -fno-omit-frame-pointer -DUR_DIRECT_TLS_TEST \
    -Inative/mac -mmacosx-version-min=14.0 native/mac/{Channel,DirectTls,Metrics}.mm \
    scripts/mac-perf/DirectTlsTests.mm -framework Foundation -framework CoreFoundation \
    -framework Network -framework Security -o work/native/direct-tls-tests
ASAN_OPTIONS=detect_leaks=0 UBSAN_OPTIONS=halt_on_error=1 work/native/direct-tls-tests

# Compile and run Metal shader + HUD overlay GPU readback & bridge guard checks.
xcrun clang++ -isysroot "$sdk" -std=c++20 -O2 -Wall -Wextra -Werror -Wno-unused-parameter \
    -fobjc-arc -Inative/mac -mmacosx-version-min=14.0 -x objective-c++ \
    native/mac/{Channel,Metrics}.mm - -framework Foundation -framework CoreFoundation \
    -framework AppKit -framework Metal -o work/native/hud-overlay-check <<'EOF'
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
}

@implementation URHost
- (instancetype)initWithLink:(ur::Link)link display:(CGDirectDisplayID)display
              authentication:(bool)authentication { return nil; }
- (pid_t)loginOwnerPID { return 0; }
- (BOOL)useLocalCursor { return NO; }
- (void)start {}
- (void)stop {}
@end

@implementation URViewer
- (instancetype)initWithLink:(ur::Link)link view:(NSView*)view { return nil; }
- (void)enableStillRecovery {}
- (void)layout:(NSRect)rect exclude:(NSRect)hole {}
- (void)setDisplaySync:(BOOL)enabled {}
- (NSNumber *)sampleDisplaySync { return nil; }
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
    std::puts("PASS ur_hud_overlay bridge guards");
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
    native/mac/{Channel,Decoder,Metrics}.mm native/mac/flash/{Stats,Tiles}.mm - \
    -lz -framework Foundation -framework CoreFoundation \
    -framework AppKit -framework Metal -framework QuartzCore -framework CoreVideo \
    -framework CoreMedia -framework VideoToolbox -framework CoreGraphics \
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

@interface URTestWindow : NSWindow
@property(nonatomic, assign) BOOL fakeFullScreen;
@end
@implementation URTestWindow
- (NSWindowStyleMask)styleMask {
    NSWindowStyleMask mask = [super styleMask];
    return _fakeFullScreen ? (mask | NSWindowStyleMaskFullScreen) : (mask & ~NSWindowStyleMaskFullScreen);
}
@end

@interface URViewer (URViewerUnitTest)
- (CAMetalLayer *)testLayer;
- (id<MTLTexture>)testHudTexture;
- (int)testHudSlot;
- (id<MTLTexture>)testHudRingAt:(int)idx;
- (void)testSetHudInFlight:(uint32_t)val at:(int)idx;
@end
@implementation URViewer (URViewerUnitTest)
- (CAMetalLayer *)testLayer { return _layer; }
- (id<MTLTexture>)testHudTexture { return _hudTexture; }
- (int)testHudSlot { return _hudSlot; }
- (id<MTLTexture>)testHudRingAt:(int)idx { return _hudRing[idx]; }
- (void)testSetHudInFlight:(uint32_t)val at:(int)idx {
    (*_hudInFlight)[size_t(idx)].store(val, std::memory_order_release);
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

        // 1. Windowed mode invariants: maximumDrawableCount == 2, SDR dynamic range.
        CAMetalLayer *layer = [viewer testLayer];
        assert(layer != nil);
        assert(layer.maximumDrawableCount == 2);
        assert(!layer.displaySyncEnabled);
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

        // 4. Fullscreen Direct-to-Display && displaySync == YES -> strictly 2;
        // toggling displaySync back to NO in fullscreen restores 3.
        [viewer setDisplaySync:YES];
        assert(layer.displaySyncEnabled == YES);
        assert(layer.maximumDrawableCount == 2);
        [viewer layout:win.contentView.bounds exclude:NSZeroRect];
        assert(layer.maximumDrawableCount == 2);
        [viewer setDisplaySync:NO];
        assert(layer.displaySyncEnabled == NO);
        assert(layer.maximumDrawableCount == 3);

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
        [viewer stop];

        // 6. Login surface strictly stays at maximumDrawableCount == 2 even in fullscreen.
        auto loginLink = std::make_shared<ur::Channel>(ur::StreamFormat{1920, 1080, 120, 40000, true});
        URViewer *loginViewer = [[URViewer alloc] initWithLink:loginLink view:win.contentView];
        assert(loginViewer != nil);
        [loginViewer requireLoginSurface];
        CAMetalLayer *loginLayer = [loginViewer testLayer];
        win.fakeFullScreen = YES;
        [loginViewer layout:win.contentView.bounds exclude:NSZeroRect];
        assert(loginLayer.maximumDrawableCount == 2);
        [loginViewer setDisplaySync:NO];
        assert(loginLayer.maximumDrawableCount == 2);
#if defined(__MAC_26_0)
        if (@available(macOS 26.0, *)) {
            assert([loginLayer.preferredDynamicRange isEqualToString:CADynamicRangeStandard]);
            assert(loginLayer.contentsHeadroom == 0.0);
        }
#endif
        [loginViewer stop];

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

        std::puts("PASS URViewer HUD texture ring reuse & drawable/EDR invariants");
    }
    return 0;
}
EOF
work/native/viewer-hud-ring-check
