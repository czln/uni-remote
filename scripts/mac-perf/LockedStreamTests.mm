// Real URHost, HEVC encoder and decoder, channel and ACK feedback. In-memory images,
// a mock SCStream and a simulated console. No display or event access.
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#include "Endpoints.hpp"
#include "Decoder.hpp"
#include "Console.h"
#include "OutputPower.h"
#include "preview/Config.h"
#include <cassert>
#include <thread>

namespace {
std::atomic<bool> locked{true},owner{true};
std::atomic<int> starts{0},filters{0},stops{0};
constexpr auto bounds=preview::Rect{0,0,1920,1080};
}
@interface FixtureDisplay:NSObject
@property(readonly) CGRect frame;
@property(readonly) CGDirectDisplayID displayID;
@end
@implementation FixtureDisplay
- (CGRect)frame { return CGRectMake(0,0,1920,1080); }
- (CGDirectDisplayID)displayID { return 11; }
@end
@interface FixtureFilter:NSObject
@property(readonly) NSArray<FixtureDisplay *> *includedDisplays;
@property(readonly) SCShareableContentStyle style;
- (instancetype)initWithDisplay:(FixtureDisplay *)display excludingWindows:(NSArray *)windows;
@end
@implementation FixtureFilter
- (instancetype)initWithDisplay:(FixtureDisplay *)display excludingWindows:(NSArray *)windows {
    assert(!locked && owner && display.displayID==11 && !windows.count);
    return [super init];
}
- (NSArray<FixtureDisplay *> *)includedDisplays { return @[[FixtureDisplay new]]; }
- (SCShareableContentStyle)style { return SCShareableContentStyleDisplay; }
@end
@interface FixtureInventory:NSObject
@property(readonly) NSArray<FixtureDisplay *> *displays;
@end
@implementation FixtureInventory
- (NSArray<FixtureDisplay *> *)displays { abort(); }
+ (void)getShareableContentExcludingDesktopWindows:(BOOL)excluded onScreenWindowsOnly:(BOOL)visible
    completionHandler:(void (^)(FixtureInventory *,NSError *))done {
    assert(!excluded && visible && locked);
    done([FixtureInventory new],nil);
}
@end

@protocol FixtureDelegate @end
@protocol FixtureOutput @end
@interface FixtureStream:NSObject @end
@implementation FixtureStream
- (instancetype)initWithFilter:(FixtureFilter *)filter configuration:(SCStreamConfiguration *)config delegate:(id)delegate {
    assert(locked && filter && config.width==3840 && config.height==2160 && !config.capturesAudio);
    assert(!config.showsCursor && !config.includeChildWindows);
    return [super init];
}
- (BOOL)addStreamOutput:(id)receiver type:(SCStreamOutputType)type sampleHandlerQueue:(dispatch_queue_t)queue error:(NSError **)error {
    assert(type==SCStreamOutputTypeScreen || (!locked && owner));
    return YES;
}
- (BOOL)removeStreamOutput:(id)receiver type:(SCStreamOutputType)type error:(NSError **)error { return YES; }
- (void)startCaptureWithCompletionHandler:(void (^)(NSError *))done { ++starts;done(nil); }
- (void)stopCaptureWithCompletionHandler:(void (^)(NSError *))done { ++stops;done(nil); }
- (void)updateContentFilter:(FixtureFilter *)filter completionHandler:(void (^)(NSError *))done {
    assert(!locked && owner && filter.includedDisplays.firstObject.displayID==11);
    ++filters;done(nil);
}
- (void)updateConfiguration:(SCStreamConfiguration *)config completionHandler:(void (^)(NSError *))done {
    assert(!locked && owner && config.capturesAudio && config.width==3840 && config.height==2160);
    done(getenv("UR_FIXTURE_AUDIO_ERROR") ? [NSError errorWithDomain:@"Fixture" code:1 userInfo:nil] : nil);
}
@end

#define SCDisplay FixtureDisplay
#define SCContentFilter FixtureFilter
#define SCShareableContent FixtureInventory
#define SCStream FixtureStream
#define SCStreamDelegate FixtureDelegate
#define SCStreamOutput FixtureOutput
#define CGDisplayRegisterReconfigurationCallback(f,c) ((void)f,kCGErrorFailure)
#define CGMainDisplayID() 11u
#define URDrawableTarget(d) ((d)==11)
#define CGDisplayIsOnline(d) ((d)==11)
#define CGDisplayIsActive(d) ((d)==11)
#define CGDisplayIsAsleep(d) false
#define CGDisplayIsInMirrorSet(d) false
#define CGDisplayIsBuiltin(d) false
#define CGDisplayVendorNumber(d) 0x5552u
#define CGDisplayModelNumber(d) 0x1001u
#define CGDisplaySerialNumber(d) 3u
#define CGDisplayBounds(d) CGRectMake(0,0,1920,1080)
#define CGPreflightPostEventAccess() true
#define CGPreflightScreenCaptureAccess() true
#define ur_console_matches(auth) (bool(auth)==locked.load())
#define ur_owns_desktop() (owner && !locked)
#define ur_login_filter(...) nullptr
#define ur_login_target(...) false
#include "Host.mm"

namespace preview {
const Source original{Role::lockedAqua,501,Output{11,bounds,true,true,false,false},
                      Window{12,101,bounds,true,true,true},Strategy::currentMain};
int checkBoundWindow(const Source& source) { return locked && source==original ? 1 : -1; }
bool checkWallpaper(const Wallpaper&,const Source&) { abort(); }
FixtureFilter *addLockedWallpaper(FixtureInventory *,const Source&,FixtureFilter *filter,
                                   std::optional<Wallpaper>&) { return filter; }
FixtureFilter *restrictedFilter(FixtureInventory *inventory,const Source& source,SCStreamConfiguration **settings) {
    assert(locked && inventory && source==original);
    *settings=configuration(bounds);
    return [FixtureFilter new];
}
}

@implementation URHost (Fixture)
- (void)drain { dispatch_sync(_queue,^{});dispatch_sync(_writer,^{}); }
- (void)pauseWriter:(bool)paused {
    if (paused) dispatch_suspend(_writer);else dispatch_resume(_writer);
}
- (void)sample:(CVPixelBufferRef)image time:(uint64_t)ticks {
    [self sample:image time:ticks status:SCFrameStatusComplete];
}
- (void)sample:(CVPixelBufferRef)image time:(uint64_t)ticks status:(SCFrameStatus)status {
    CMVideoFormatDescriptionRef format=nullptr;
    assert(!CMVideoFormatDescriptionCreateForImageBuffer(nullptr,image,&format));
    CMSampleBufferRef sample=nullptr;
    const CMSampleTimingInfo timing={kCMTimeInvalid,kCMTimeZero,kCMTimeInvalid};
    assert(!CMSampleBufferCreateReadyWithImageBuffer(nullptr,image,format,&timing,&sample));
    NSArray *list=(__bridge NSArray *)CMSampleBufferGetSampleAttachmentsArray(sample,true);
    NSMutableDictionary *attr=list.firstObject;
    attr[SCStreamFrameInfoStatus]=@(status);
    attr[SCStreamFrameInfoDisplayTime]=@(ticks);
    dispatch_sync(_queue,^{ [self stream:self->_stream didOutputSampleBuffer:sample ofType:SCStreamOutputTypeScreen]; });
    CFRelease(sample);CFRelease(format);
}
@end

static void eventually(auto ok,int line=__builtin_LINE()) {
    for (int i=0;i<3000;++i) { if (ok()) return;usleep(1000); }
    fprintf(stderr,"Locked capture fixture timed out at %d\n",line);abort();
}
static void relay(int fd,int viewer,uint64_t seq,bool key) {
    ur::Packet p{};
    assert(recv(fd,&p,sizeof(p),MSG_WAITALL)==sizeof(p) && p.validFrame(seq,true) && !p.input);
    if (key) assert(p.sets[0] && p.sets[1] && p.sets[2]);
    std::vector<uint8_t> bytes(p.size);
    assert(recv(fd,bytes.data(),bytes.size(),MSG_WAITALL)==ssize_t(bytes.size()));
    assert(send(viewer,&p,sizeof p,MSG_NOSIGNAL)==sizeof p);
    size_t sent=0;
    while (sent<bytes.size()) {
        const auto n=send(viewer,bytes.data()+sent,bytes.size()-sent,MSG_NOSIGNAL);
        assert(n>0);
        sent+=n;
    }
    ur::Packet ack{};
    assert(recv(viewer,&ack,sizeof ack,MSG_WAITALL)==sizeof ack && ack.kind==ur::ack && ack.seq==seq);
    assert(send(fd,&ack,sizeof(ack),MSG_NOSIGNAL)==sizeof(ack));
}
int main() {
    @autoreleasepool {
        ur::LockedStream receiver;
        assert(!receiver.resumeViewer(3,0) && !receiver.resumeViewer(3,3));
        assert(receiver.resumeViewer(4,2) && !receiver.resumeViewer(5,2));
        receiver.ready(3);
        assert(!receiver.ready());
        receiver.ready(4);
        assert(receiver.ready());
        ur::LockedStream source;
        uint64_t seq=0;
        assert(!source.hold() && !source.resumeHost(1));
        using Decision=ur::LockedStream::Decision;
        assert(source.reserve(1,true,seq)==Decision::send && seq==1);
        assert(source.hold()==2 && source.hold()==2);
        assert(source.reserve(2,true,seq)==Decision::discard && source.resumeHost(2));
        assert(source.reserve(2,true,seq)==Decision::discard && source.reserve(3,false,seq)==Decision::invalid);
        assert(source.reserve(4,true,seq)==Decision::send && seq==2);
        CVPixelBufferRef image=nullptr;
        NSDictionary *attrs=@{(__bridge id)kCVPixelBufferIOSurfacePropertiesKey:@{}};
        assert(!CVPixelBufferCreate(nullptr,3840,2160,kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
            (__bridge CFDictionaryRef)attrs,&image));
        assert(!CVPixelBufferLockBaseAddress(image,0));
        for (size_t i=0;i<2;++i) {
            const auto stride=CVPixelBufferGetBytesPerRowOfPlane(image,i);
            auto plane=(uint8_t *)CVPixelBufferGetBaseAddressOfPlane(image,i);
            for (size_t y=0;y<CVPixelBufferGetHeightOfPlane(image,i);++y)
                for (size_t x=0;x<stride;++x) plane[y*stride+x]=i?128:((x/24+y/24)%2?208:32);
        }
        assert(!CVPixelBufferUnlockBaseAddress(image,0));
        assert(!ur::loginDetail(image) && ur::loginDetail(image,true));
        auto link=std::make_shared<ur::Channel>(ur::StreamFormat{3840,2160,120,100000,true},ur::Diagnostics::disabled);
        link->lockedStream=std::make_unique<ur::LockedStream>();
        const int fd=link->openPair();
        timeval timeout{3,0};
        assert(fd>=0 && !setsockopt(fd,SOL_SOCKET,SO_RCVTIMEO,&timeout,sizeof timeout));
        auto viewer=std::make_shared<ur::Channel>(link->format,ur::Diagnostics::disabled);
        viewer->lockedStream=std::make_unique<ur::LockedStream>();
        const int peer=viewer->openPair();
        assert(peer>=0 && !setsockopt(peer,SOL_SOCKET,SO_RCVTIMEO,&timeout,sizeof timeout));
        assert(!setsockopt(peer,SOL_SOCKET,SO_SNDTIMEO,&timeout,sizeof timeout));
        std::atomic<uint64_t> decoded{0};
        std::thread worker([&] {
            @autoreleasepool {
                ur::Decoder decoder(viewer,[&](ur::Image frame,ur::Timing,uint64_t seq){
                    assert(ur::loginDetail(frame.get(),true) && seq==decoded+1);
                    assert(viewer->stats.enabled()==(seq>1));
                    viewer->lockedStream->ready(seq);
                    decoded=seq;
                },std::make_shared<ur::StillFeedback>(),{},true);
                decoder.run();
            }
        });
        URHost *host=[[URHost alloc] initWithLink:link previewSource:preview::original];
        assert(host);
        host.sourceHz=120;
        [host start];
        eventually([&]{return starts==1;});
        [host sample:image time:mach_absolute_time()];
        relay(fd,peer,1,true);
        eventually([&]{return link->status()==ur::running && decoded==1;});
        assert(!viewer->lockedStream->ready());
        assert(!link->stats.enabled() && [host confirmLoginSurface] && [host loginOwnerPID]==101);
        [host pauseWriter:true];
        [host sample:image time:mach_absolute_time()];
        eventually([&]{return link->lockedStream->queued.load()>0;});
        const auto oldTime=mach_absolute_time();
        locked=false;
        [host sample:image time:oldTime status:SCFrameStatusSuspended];
        [host sample:image time:oldTime];
        const auto first=[host holdLockedVideo];
        assert(first==2 && ![host loginOwnerPID] && !link->stats.enabled());
        assert(![host continueOnDesktop:first+1 localCursor:YES audio:YES]);
        owner=false;
        assert(![host continueOnDesktop:first localCursor:YES audio:YES] && !filters);
        owner=true;
        assert(viewer->lockedStream->resumeViewer(first,decoded));
        assert([host continueOnDesktop:first localCursor:YES audio:YES]);
        eventually([&]{return link->lockedStream->desktop();});
        [host pauseWriter:false];
        [host drain];
        [host sample:image time:oldTime];
        [host drain];
        assert(!link->lockedStream->ready() && ![host loginOwnerPID]);
        [host sample:image time:mach_absolute_time()];
        relay(fd,peer,first,true);
        eventually([&]{return link->lockedStream->ready() && viewer->lockedStream->ready() && decoded==first;});
        [host sample:image time:mach_absolute_time()];
        relay(fd,peer,first+1,false);
        eventually([&]{return decoded==first+1;});
        assert(link->stats.enabled() && starts==1 && filters==1 && !stops);
        locked=true;
        [host sample:image time:mach_absolute_time()];
        eventually([&]{return link->status()==ur::noCapture;});
        [host stop];[host drain];
        assert(stops==1);
        viewer->stop();
        worker.join();
        close(peer);close(fd);CVPixelBufferRelease(image);
        puts("PASS 4K120 HEVC configuration: one stream, one filter switch, stale frame discarded, keyframe decoded, ACK and relock");
    }
}
