// Compile with Channel.mm and Metrics.mm only. The bridge is real, both
// endpoint classes below are fakes. No application, window or socket opens.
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

int main() {
    @autoreleasepool {
        testLatestFrame();
        testAudioBridgeGuards();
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
