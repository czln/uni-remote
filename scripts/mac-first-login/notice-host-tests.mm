// Real URHost, encoder, writer, feedback and channel. The only images are
// generated checkerboards. No WindowServer, live inventory or OS events.
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#include "Endpoints.hpp"
#include "Console.h"
#include "OutputPower.h"
#include "preview/Config.h"
#include "first-login/NoticeTransition.hpp"
#include <cassert>

@interface TestInventory : NSObject
@property(nonatomic,readonly) NSArray<SCDisplay *> *displays;
+ (void)getShareableContentExcludingDesktopWindows:(BOOL)exclude onScreenWindowsOnly:(BOOL)visible
    completionHandler:(void (^)(TestInventory *,NSError *))done;
@end
@implementation TestInventory
- (NSArray<SCDisplay *> *)displays { abort(); }
+ (void)getShareableContentExcludingDesktopWindows:(BOOL)exclude onScreenWindowsOnly:(BOOL)visible
    completionHandler:(void (^)(TestInventory *,NSError *))done {
    assert(!exclude && visible);
    done([TestInventory new],nil);
}
@end
@protocol TestDelegate @end
@protocol TestOutput @end
@interface TestStream : NSObject
@property(nonatomic) BOOL retired;
@end
@implementation TestStream
- (instancetype)initWithFilter:(SCContentFilter *)filter configuration:(SCStreamConfiguration *)config
                      delegate:(id)delegate {
    assert(filter && config.width==640 && config.height==360 && delegate && !config.capturesAudio);
    return [super init];
}
- (BOOL)addStreamOutput:(id)receiver type:(SCStreamOutputType)type sampleHandlerQueue:(dispatch_queue_t)queue
                  error:(NSError **)error {
    return receiver && queue && type==SCStreamOutputTypeScreen;
}
- (BOOL)removeStreamOutput:(id)receiver type:(SCStreamOutputType)type error:(NSError **)error {
    assert(!_retired && receiver && type==SCStreamOutputTypeScreen);
    _retired=YES;
    return YES;
}
- (void)startCaptureWithCompletionHandler:(void (^)(NSError *))done { done(nil); }
- (void)stopCaptureWithCompletionHandler:(void (^)(NSError *))done { assert(_retired);done(nil); }
@end

#define SCShareableContent TestInventory
#define SCStream TestStream
#define SCStreamDelegate TestDelegate
#define SCStreamOutput TestOutput
#define URDrawableTarget(d) ((d)==1)
#define CGDisplayIsActive(d) ((d)==1)
#define CGDisplayIsAsleep(d) false
#define CGMainDisplayID() 1u
#define CGPreflightPostEventAccess() true
#define CGPreflightScreenCaptureAccess() true
#define ur_console_matches(auth) (auth)
#define ur_login_filter(...) nullptr
#define ur_login_target(...) false
#include "Host.mm"

namespace preview {
constexpr Rect screen{0,0,640,360};
const Source original{Role::loginWindow,0,Output{1,screen,true,true,false,false},
                      Window{11,101,screen,true,true,true,Owner::securityAgent,Target{12,102,{280,80,80,90}}},
                      Strategy::currentMain};
enum class Surface { notice, login, blocked };
std::atomic<Surface> surface{Surface::notice};
std::atomic<unsigned> filters{0};
int checkBoundWindow(const Source& expected) {
    auto current=original;
    const auto state=surface.load();
    if (state==Surface::blocked) return 2;
    if (state==Surface::login) current.window.notice.reset();
    if (expected==current) return 1;
    return ur::login::noticeDismissed(expected,1,current.window.notice) ? boundNoticeDismissed : 2;
}
SCContentFilter *restrictedFilter(TestInventory *inventory,const Source& expected,SCStreamConfiguration **settings) {
    assert(inventory && checkBoundWindow(expected)==1);
    const auto count=++filters;
    assert(count<=2 && expected.window.notice.has_value()==(count==1));
    *settings=configuration(screen);
    return (SCContentFilter *)[NSObject new];
}
}

@implementation URHost (NoticeFixture)
- (TestStream *)currentStream {
    __block TestStream *result=nil;
    dispatch_sync(_queue,^{result=self->_stream;});
    return result;
}
- (void)drain {
    dispatch_sync(_queue,^{});
    dispatch_sync(_writer,^{});
}
- (void)holdWriter:(BOOL)hold {
    if (hold) dispatch_suspend(_writer); else dispatch_resume(_writer);
}
- (uint64_t)queued { return _queuedVideo.load(); }
- (uint64_t)receivedACK { return _acked.load(); }
- (void)sample:(TestStream *)stream status:(SCFrameStatus)status {
    CVPixelBufferRef image=nullptr;
    NSDictionary *attrs=@{(__bridge id)kCVPixelBufferIOSurfacePropertiesKey:@{}};
    assert(!CVPixelBufferCreate(nullptr,640,360,kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
        (__bridge CFDictionaryRef)attrs,&image));
    assert(!CVPixelBufferLockBaseAddress(image,0));
    for (size_t i=0;i<2;++i) {
        const auto stride=CVPixelBufferGetBytesPerRowOfPlane(image,i);
        auto plane=(uint8_t *)CVPixelBufferGetBaseAddressOfPlane(image,i);
        for (size_t y=0;y<CVPixelBufferGetHeightOfPlane(image,i);++y)
            for (size_t x=0;x<stride;++x) plane[y*stride+x]=i?128:((x/16+y/16)%2?208:32);
    }
    assert(!CVPixelBufferUnlockBaseAddress(image,0));
    CMVideoFormatDescriptionRef format=nullptr;
    assert(!CMVideoFormatDescriptionCreateForImageBuffer(nullptr,image,&format));
    CMSampleBufferRef sample=nullptr;
    const CMSampleTimingInfo timing={kCMTimeInvalid,kCMTimeZero,kCMTimeInvalid};
    assert(!CMSampleBufferCreateReadyWithImageBuffer(nullptr,image,format,&timing,&sample));
    NSArray *attachments=(__bridge NSArray *)CMSampleBufferGetSampleAttachmentsArray(sample,true);
    NSMutableDictionary *info=attachments.firstObject;
    info[SCStreamFrameInfoStatus]=@(status);
    dispatch_sync(_queue,^{ [self stream:stream didOutputSampleBuffer:sample ofType:SCStreamOutputTypeScreen]; });
    CFRelease(sample);CFRelease(format);CVPixelBufferRelease(image);
}
@end

static void eventually(auto ready,int line=__builtin_LINE()) {
    for (int i=0;i<2000;++i) {
        if (ready()) return;
        usleep(1000);
    }
    fprintf(stderr,"Notice fixture timed out at line %d\n",line);
    abort();
}

static void receiveKey(int fd,uint64_t sequence,bool acknowledge=true) {
    ur::Packet packet{};
    assert(recv(fd,&packet,sizeof(packet),MSG_WAITALL)==sizeof(packet));
    assert(packet.validFrame(sequence,true) && packet.sets[0] && packet.sets[1] && packet.sets[2]);
    std::vector<uint8_t> bytes(packet.size);
    assert(recv(fd,bytes.data(),bytes.size(),MSG_WAITALL)==ssize_t(bytes.size()));
    if (!acknowledge) return;
    const ur::Packet ack{.kind=ur::ack,.seq=sequence};
    assert(send(fd,&ack,sizeof(ack),MSG_NOSIGNAL)==sizeof(ack));
}

enum class Trigger { input, capture, writer, idle, stopped };

static void test(Trigger trigger,bool acknowledge=true) {
    @autoreleasepool {
        using namespace preview;
        surface=Surface::notice;
        filters=0;
        auto link=std::make_shared<ur::Channel>(ur::StreamFormat{640,360,30,40000,true},ur::Diagnostics::disabled);
        const int fd=link->openPair();
        timeval timeout{3,0};
        assert(fd>=0 && !setsockopt(fd,SOL_SOCKET,SO_RCVTIMEO,&timeout,sizeof(timeout)));
        URHost *host=[[URHost alloc] initWithLink:link previewSource:original];
        assert(host);
        [host start];
        eventually([&] {return [host currentStream]!=nil || !link->alive();});
        if (!link->alive()) fprintf(stderr,"Synthetic stream failed to start (%d)\n",link->status());
        assert(link->alive());
        TestStream *old=[host currentStream];
        [host sample:old status:SCFrameStatusComplete];
        receiveKey(fd,1);
        eventually([&] {return [host receivedACK]==1 && link->status()==ur::running;});
        assert([host confirmLoginSurface] && [host loginOwnerPID]==101);
        [host holdWriter:YES];
        [host sample:old status:SCFrameStatusComplete];
        eventually([&] {return [host queued]!=0;});
        surface=Surface::login;
        switch (trigger) {
            case Trigger::input: assert(![host loginOwnerPID]);break;
            case Trigger::capture: [host sample:old status:SCFrameStatusComplete];break;
            case Trigger::writer: [host holdWriter:NO];break;
            case Trigger::idle: break; // the periodic window check must be sufficient
            case Trigger::stopped: [host sample:old status:SCFrameStatusStopped];break;
        }
        eventually([&] {return [host currentStream] && [host currentStream]!=old;});
        assert(old.retired && filters==2 && [host loginInputFloor]==ur::login::NoticeTransition::paused);
        [host stream:old didStopWithError:nil];
        [host sample:old status:SCFrameStatusStopped];
        if (trigger!=Trigger::writer) [host holdWriter:NO];
        [host drain];
        assert(link->status()==ur::running && ![host queued] && ![host loginOwnerPID]);
        [host sample:[host currentStream] status:SCFrameStatusComplete];
        receiveKey(fd,2,acknowledge);
        if (!acknowledge) {
            // No new input or video is needed to fire the five-second guard.
            // An unacknowledged first clean frame must never enable input.
            assert([host receivedACK]==1 && ur::login::NoticeTransition::discardInput([host loginInputFloor],1));
            for (int i=0;i<700 && link->alive();++i) usleep(10000);
            assert(link->status()==ur::noCapture && ![host loginOwnerPID] && filters==2);
            [host stop];[host drain];
            close(fd);
            return;
        }
        eventually([&] {return [host receivedACK]==2;});
        assert([host loginInputFloor]==2 && [host loginOwnerPID]==101 && link->status()==ur::running);
        if (trigger==Trigger::input) {
            // A late explicit privacy stop wins, even on the retired stream.
            [host stream:old didStopWithError:[NSError errorWithDomain:SCStreamErrorDomain
                code:SCStreamErrorUserStopped userInfo:nil]];
        } else {
            // No replacement or new obstruction, even the same notice.
            surface=trigger==Trigger::capture?Surface::blocked:Surface::notice;
        }
        eventually([&] {return link->status()==ur::noCapture;});
        assert(![host loginOwnerPID] && filters==2);
        [host stop];[host drain];
        close(fd);
    }
}

int main() {
    for (auto trigger:{Trigger::input,Trigger::capture,Trigger::writer,Trigger::idle,Trigger::stopped})
        test(trigger);
    test(Trigger::idle,false);
    puts("PASS: five dismissal paths, old HEVC discarded, fresh keyframe and ACK, missing ACK and privacy stops enforced");
}
