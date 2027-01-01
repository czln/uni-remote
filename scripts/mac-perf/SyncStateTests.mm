// The bridge and read-only cursor sampler are real. Endpoint classes are fakes.
// No socket opens and no window is presented.
#include "Bridge.mm"
#include <cassert>
#include <cstdio>
#include <thread>
#if defined(NDEBUG) || !defined(UR_DESKTOP_SYNC_SAMPLE)
#error "Run with assertions and the desktop bridge configuration"
#endif

namespace {
int reads=0,writes=0;
bool failRead=false;
NSNumber *observed=nil;
int hostAudioEnableCalls=0, viewerAudioEnableCalls=0, viewerSetAudioCalls=0;
int viewerHdrEnableCalls=0;
bool viewerHdrAccept=true;
bool lastAudioEnabled=false;
float lastAudioVolume=-1.0f;

NSDictionary *sample(Endpoint& endpoint) {
    char raw[4096];
    const auto n=ur_metrics(&endpoint,raw,sizeof(raw));
    if (!n) return nil;
    NSData *json=[NSData dataWithBytes:raw length:n];
    id value=[NSJSONSerialization JSONObjectWithData:json options:0 error:nil];
    assert([value isKindOfClass:NSDictionary.class]);
    return value;
}
}

@implementation URHost
- (instancetype)initWithLink:(ur::Link)link display:(CGDirectDisplayID)display
              authentication:(bool)authentication { return nil; }
- (pid_t)loginOwnerPID { return 0; }
- (BOOL)useLocalCursor { return NO; }
- (BOOL)enableAudio { ++hostAudioEnableCalls; return YES; }
- (void)start {}
- (void)stop {}
@end

@implementation URViewer
- (instancetype)initWithLink:(ur::Link)link view:(NSView*)view { return nil; }
- (void)enableStillRecovery {}
- (void)layout:(NSRect)rect exclude:(NSRect)hole {}
- (BOOL)enableHdr { ++viewerHdrEnableCalls; return viewerHdrAccept ? YES : NO; }
- (void)setDisplaySync:(BOOL)enabled { ++writes; } // a request is not read-back
- (NSNumber *)sampleDisplaySync {
    ++reads;
    if (failRead) [NSException raise:NSInternalInconsistencyException format:@"Test read failure"];
    return observed;
}
- (BOOL)enableAudio { ++viewerAudioEnableCalls; return YES; }
- (BOOL)setAudioEnabled:(BOOL)enabled volume:(float)volume {
    ++viewerSetAudioCalls;
    lastAudioEnabled=bool(enabled);
    lastAudioVolume=volume;
    return YES;
}
- (void)start {}
- (void)stop {}
@end

static void testLatestFrame() {
    assert(!ur_use_latest_frame(nullptr));
    for (int fps : {30,60,120}) {
        auto channel=std::make_shared<ur::Channel>(ur::StreamFormat{2560,1600,fps,60000,true});
        Endpoint desktop{channel,[URHost new],true,false};
        Endpoint login{channel,[URHost new],true,true};
        Endpoint viewer{channel,[URViewer new],false,false};
        assert(!ur_use_latest_frame(&viewer) && !ur_use_latest_frame(&login));
        std::thread wrongThread([&]{assert(!ur_use_latest_frame(&desktop));});
        wrongThread.join();
        assert(!channel->freshness);
        assert(ur_use_latest_frame(&desktop)==(fps!=30));
        assert(bool(channel->freshness)==(fps!=30));
        assert(!ur_use_latest_frame(&desktop));
    }
    std::puts("PASS opt-in latest frame host and login isolation");
}

static void testAudioBridgeGuards() {
    hostAudioEnableCalls=0;
    viewerAudioEnableCalls=0;
    viewerSetAudioCalls=0;
    assert(!ur_enable_audio(nullptr));
    assert(!ur_viewer_set_audio(nullptr,true,1.0f));

    auto ch=std::make_shared<ur::Channel>(ur::StreamFormat{2560,1600,120,60000,true});
    auto disabledCh=std::make_shared<ur::Channel>(ur::StreamFormat{1920,1080,30,40000,true},ur::Diagnostics::disabled);
    Endpoint host{ch,[URHost new],true,false};
    Endpoint viewer{ch,[URViewer new],false,false};
    Endpoint loginHost{ch,[URHost new],true,true};
    Endpoint loginViewer{ch,[URViewer new],false,true};
    Endpoint disabledHost{disabledCh,[URHost new],true,false};

    // Login, disabled-stats, and off-main-thread calls must be rejected.
    assert(!ur_enable_audio(&loginHost) && !ur_enable_audio(&loginViewer) && !ur_enable_audio(&disabledHost));
    assert(!ur_viewer_set_audio(&host,true,1.0f) && !ur_viewer_set_audio(&loginViewer,true,1.0f));
    std::thread bg([&] {
        assert(!ur_enable_audio(&host));
        assert(!ur_enable_audio(&viewer));
        assert(!ur_viewer_set_audio(&viewer,true,0.5f));
    });
    bg.join();
    assert(hostAudioEnableCalls==0 && viewerAudioEnableCalls==0 && viewerSetAudioCalls==0);

    // Pre-start desktop host & viewer succeed.
    assert(ur_enable_audio(&host) && hostAudioEnableCalls==1);
    assert(ur_enable_audio(&viewer) && viewerAudioEnableCalls==1);

    // Non-finite volume is rejected; finite volume clamps to [0, 1].
    assert(!ur_viewer_set_audio(&viewer,true,NAN));
    assert(!ur_viewer_set_audio(&viewer,true,INFINITY));
    assert(viewerSetAudioCalls==0);
    assert(ur_viewer_set_audio(&viewer,false,-0.5f) && viewerSetAudioCalls==1 && !lastAudioEnabled && lastAudioVolume==0.0f);
    assert(ur_viewer_set_audio(&viewer,true,2.5f) && viewerSetAudioCalls==2 && lastAudioEnabled && lastAudioVolume==1.0f);
    assert(ur_viewer_set_audio(&viewer,true,0.4f) && viewerSetAudioCalls==3 && lastAudioEnabled && std::abs(lastAudioVolume-0.4f)<1e-6f);

    // Post-start ur_enable_audio is rejected; live ur_viewer_set_audio stays allowed until stopped.
    ur_start(&host);
    ur_start(&viewer);
    assert(!ur_enable_audio(&host) && !ur_enable_audio(&viewer));
    assert(ur_viewer_set_audio(&viewer,false,0.25f) && viewerSetAudioCalls==4 && !lastAudioEnabled);
    ch->stop();
    assert(!ur_viewer_set_audio(&viewer,true,1.0f) && viewerSetAudioCalls==4);
    std::puts("PASS ur_enable_audio & ur_viewer_set_audio bridge guards");
}

static void testWindowScreenMetrics() {
    double out[7]={};
    NSView *view=[NSView new];
    assert(!ur_window_screen_metrics(nullptr,out));
    assert(!ur_window_screen_metrics((__bridge void *)view,nullptr));
    assert(!ur_window_screen_metrics((__bridge void *)view,out));
    [NSApplication sharedApplication];
    [NSApp setActivationPolicy:NSApplicationActivationPolicyProhibited];
    if (NSScreen *target=NSScreen.screens.firstObject) {
        // Attach to an invisible window. Never order it on screen or make it key.
        NSWindow *window=[[NSWindow alloc] initWithContentRect:NSMakeRect(32,32,200,100)
            styleMask:NSWindowStyleMaskBorderless backing:NSBackingStoreBuffered defer:NO screen:target];
        window.contentView=view;
        NSScreen *screen=window.screen;
        assert(screen && !window.visible);
        void *handle=(__bridge void *)view;
        std::thread bg([&] { assert(!ur_window_screen_metrics(handle,out)); });
        bg.join();
        assert(ur_window_screen_metrics(handle,out)==1);
        assert(out[6]==[screen.deviceDescription[@"NSScreenNumber"] unsignedIntValue]);
        assert(out[0]==screen.frame.size.width && out[1]==screen.frame.size.height);
        assert(out[2]==screen.backingScaleFactor && out[3]==screen.safeAreaInsets.top);
        assert(out[4]==std::max(0.0,NSMaxY(screen.frame)-NSMaxY(screen.visibleFrame)));
        assert(out[5]==0 || out[5]==1);
    }
    std::puts("PASS window screen metrics, display ID, detached view and thread guards");
}

static void testHdrBridgeGuards() {
    viewerHdrEnableCalls=0;
    viewerHdrAccept=true;
    assert(!ur_enable_hdr(nullptr));
    assert(!ur_display_hdr(0));
    assert(!ur_display_hdr(0xDEADBEEFu));

    auto hostCh=std::make_shared<ur::Channel>(ur::StreamFormat{2560,1600,120,60000,true});
    auto viewerCh=std::make_shared<ur::Channel>(ur::StreamFormat{2560,1600,120,60000,true});
    auto h264Ch=std::make_shared<ur::Channel>(ur::StreamFormat{1920,1080,60,20000,false});
    auto disabledCh=std::make_shared<ur::Channel>(ur::StreamFormat{1920,1080,30,40000,true},ur::Diagnostics::disabled);
    Endpoint host{hostCh,[URHost new],true,false};
    Endpoint viewer{viewerCh,[URViewer new],false,false};
    Endpoint loginHost{hostCh,[URHost new],true,true};
    Endpoint loginViewer{viewerCh,[URViewer new],false,true};
    Endpoint h264Host{h264Ch,[URHost new],true,false};
    Endpoint h264Viewer{h264Ch,[URViewer new],false,false};
    Endpoint disabledHost{disabledCh,[URHost new],true,false};

    // Login, disabled-stats, H.264, and off-main-thread calls must be rejected.
    assert(!ur_enable_hdr(&loginHost) && !ur_enable_hdr(&loginViewer));
    assert(!ur_enable_hdr(&disabledHost) && !ur_enable_hdr(&h264Host) && !ur_enable_hdr(&h264Viewer));
    std::thread bg([&] {
        assert(!ur_enable_hdr(&host));
        assert(!ur_enable_hdr(&viewer));
        assert(!ur_display_hdr(CGMainDisplayID()));
        assert(!ur_viewer_hdr(0));
    });
    bg.join();
    assert(viewerHdrEnableCalls==0 && !hostCh->format.hdr && !viewerCh->format.hdr);

    // Viewer rejection leaves format.hdr false.
    viewerHdrAccept=false;
    assert(!ur_enable_hdr(&viewer) && viewerHdrEnableCalls==1 && !viewerCh->format.hdr);
    viewerHdrAccept=true;

    // Pre-start desktop host (macOS 15+) & viewer succeed once; duplicate call rejected.
    bool hostHdrAvail=false;
    if (@available(macOS 15.0, *)) hostHdrAvail=true;
    assert(ur_enable_hdr(&host)==hostHdrAvail && hostCh->format.hdr==hostHdrAvail);
    assert(!ur_enable_hdr(&host));
    assert(ur_enable_hdr(&viewer) && viewerHdrEnableCalls==2 && viewerCh->format.hdr);
    assert(!ur_enable_hdr(&viewer) && viewerHdrEnableCalls==2);

    // Post-start ur_enable_hdr must be rejected.
    auto startedCh=std::make_shared<ur::Channel>(ur::StreamFormat{2560,1600,60,40000,true});
    Endpoint startedViewer{startedCh,[URViewer new],false,false};
    ur_start(&startedViewer);
    assert(!ur_enable_hdr(&startedViewer) && !startedCh->format.hdr);

    // Display & viewer capability probes must agree with NSScreen/CAEDRMetadata.
    bool anyPhysicalHdr=false;
    for (NSScreen *screen in NSScreen.screens) {
        NSNumber *num=screen.deviceDescription[@"NSScreenNumber"];
        if (![num isKindOfClass:NSNumber.class]) continue;
        const CGDirectDisplayID sid=CGDirectDisplayID(num.unsignedIntValue);
        const bool isVirt=(CGDisplayVendorNumber(sid)==0x5552u && CGDisplayModelNumber(sid)==0x1001u) ||
                          CGDisplayModelNumber(sid)==0x76697274u;
        const bool screenHdr=!isVirt && screen.maximumPotentialExtendedDynamicRangeColorComponentValue>1.01;
        assert(ur_display_hdr(uint32_t(sid))==(hostHdrAvail && screenHdr));
        if (screenHdr) anyPhysicalHdr=true;
    }
    const bool expectViewer=[CAEDRMetadata isAvailable] && anyPhysicalHdr;
    assert(ur_viewer_hdr(0)==expectViewer);
    std::puts("PASS ur_enable_hdr, ur_display_hdr & ur_viewer_hdr bridge guards");
}

static void testCursorPolling() {
    ur::CursorMac visibility;
    assert(visibility.visibility(false,false));
    assert(visibility.visibility(true,false));
    assert(!visibility.visibility(false,false));
    visibility.current.visible=false;
    assert(!visibility.visibility(false,false));
    assert(visibility.visibility(false,true));
    assert(visibility.visibility(true,false));

    auto link=std::make_shared<ur::Channel>(ur::StreamFormat{1920,1080,60,40000,true});
    Endpoint viewer{link,[URViewer new],false,false};
    Endpoint login{link,[URHost new],true,true};
    Endpoint host{link,[URHost new],true,false};
    uint64_t seq=0,hash=0;
    int32_t meta[7]{};
    uint8_t bitmap[128*128*4]{};
    auto poll=[&](Endpoint *ep){return ur_cursor_poll(ep,&seq,meta,&hash,bitmap,sizeof(bitmap));};
    assert(poll(nullptr)<0 && poll(&login)<0 && poll(&viewer)<0);
    std::thread other([&]{assert(poll(&host)<0);});
    other.join();
    assert(!seq && poll(&host)==1 && seq && meta[0] && hash);
    assert(meta[1]>=0 && meta[1]<=27 && meta[2]>0 && meta[2]<=128 && meta[3]>0 && meta[3]<=128);
    // A real cursor can change between samples, so allow a new seed.
    for (int i=0;i<5;++i) {
        if (poll(&host)==0) {
            std::printf("PASS live macOS cursor polling (code %d, %dx%d), visibility and endpoint guards\n",
                        meta[1],meta[2],meta[3]);
            return;
        }
    }
    assert(false);
}

int main() {
    @autoreleasepool {
        testLatestFrame();
        testAudioBridgeGuards();
        testWindowScreenMetrics();
        testCursorPolling();
        testHdrBridgeGuards();
        auto link=std::make_shared<ur::Channel>(ur::StreamFormat{2560,1600,120,60000,true});
        Endpoint viewer{link,[URViewer new],false,false};
        Endpoint host{link,[URHost new],true,false};
        ur_start(&viewer);
        ur_start(&host);
        assert(!ur_use_latest_frame(&host) && !link->freshness);
        assert(!sample(viewer)[@"displaySync"]); // waiting for first presentation
        link->ready();
        Endpoint unopened{link,viewer.session,false,false};
        assert(!sample(unopened)[@"displaySync"]);
        assert(!sample(host)[@"displaySync"]);
        ur_sync(&host,true);
        ur_sync(nullptr,true);
        std::thread other([&] {
            @autoreleasepool {
                assert(!sample(viewer)[@"displaySync"]);
                ur_sync(&viewer,true);
            }
        });
        other.join();
        for (bool sender:{true,false}) {
            // A disabled channel already drops all statistics. Use a live
            // metrics source here to verify the bridge's own login guard.
            Endpoint login{link,viewer.session,sender,true,true};
            assert(!sample(login));
            ur_sync(&login,true);
        }
        assert(!reads && !writes);
        NSDictionary *unknown=sample(viewer);
        assert(unknown && !unknown[@"displaySync"] && reads==1);
        observed=@NO;
        ur_sync(&viewer,true);
        assert(writes==1 && (__bridge CFTypeRef)sample(viewer)[@"displaySync"]==kCFBooleanFalse);
        observed=@YES;
        assert((__bridge CFTypeRef)sample(viewer)[@"displaySync"]==kCFBooleanTrue);
        failRead=true;
        NSDictionary *failed=sample(viewer);
        assert(failed && !failed[@"displaySync"]);
        failRead=false;
        link->stop();
        assert(!sample(viewer)[@"displaySync"] && reads==4);
        std::puts("PASS local display sync read-back and login isolation");
    }
}
