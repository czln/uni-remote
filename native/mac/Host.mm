#import <ScreenCaptureKit/ScreenCaptureKit.h>
#include <mach/mach_time.h>
#include "Endpoints.hpp"
#include "Console.h"
#include "CaptureRate.hpp"
#include "ConfirmClock.hpp"
#include "AdaptiveRate.hpp"
#if !defined(UR_SYSTEM_LOGIN_ONLY) && !defined(UR_SUNSHINE_WINDOW)
#define UR_DESKTOP_RECOVERY_HOST
#include "StillFrame.hpp"
#endif
#ifdef UR_FIXTURE
#include "Pattern.hpp"
#endif

namespace {
uint64_t displayUS(uint64_t ticks) {
    mach_timebase_info_data_t ratio;
    mach_timebase_info(&ratio);
    return (uint64_t)((__uint128_t)ticks*ratio.numer/ratio.denom/1000);
}
}

#ifdef UR_WINDOW_DIAGNOSTIC
#include "../../scripts/mac-perf/WindowCadence.hpp"
namespace {
// LocalWindow creates exactly one host and exits. Prevent mixing counters
// across hosts. Binding and sampling are main-thread-only; SCStream records
// under the cadence object's short mutex on its serial callback queue.
bool fixtureBound=false;
ur::window_test::Cadence fixtureCadence;
}
extern "C" __attribute__((visibility("default")))
bool ur_test_window_sample(ur::window_test::Snapshot *out,uint32_t capacity) {
    if (!NSThread.isMainThread || !fixtureBound || !out || capacity!=sizeof(*out)) return false;
    fixtureCadence.take(*out,ur::nowUS);
    return out->valid();
}
#endif

@interface URHost () <SCStreamDelegate,SCStreamOutput>
@end

@implementation URHost {
    ur::Link _link;
    CGDirectDisplayID _display;
    bool _authentication;
#if !defined(UR_FIXTURE) && !defined(UR_WINDOW_FIXTURE) && !defined(UR_SYSTEM_LOGIN_ONLY)
    bool _localCursor;
#endif
    unsigned _loginRetries;
    std::atomic<pid_t> _loginOwner;
    std::atomic<CGWindowID> _loginWindow;
    std::atomic<bool> _modeEnded;
    dispatch_queue_t _queue, _writer;
    SCStream *_stream;
    std::unique_ptr<ur::Encoder> _encoder;
    ur::CaptureSlot _latest;
    ur::CapturePacer _pacer;
    ur::ConfirmClock _confirm;
    ur::AdaptiveRate _rate;
#ifdef UR_DESKTOP_RECOVERY_HOST
    ur::StillSource _still;
    ur::Packet _deferredPulse;
    bool _leaseArmed;
    std::atomic<uint64_t> _refreshAttempt;
#endif
    bool _adaptive;
    bool _waitForFrameTime, _pendingWake;
    uint64_t _displayTime,_arrival,_sourceID;
    std::atomic<uint64_t> _encoded,_acked,_lastOutput;
    bool _retry;
#ifdef UR_ADMISSION_ACTIVE
    dispatch_source_t _admissionTimer;
#endif
#ifdef UR_FIXTURE
    std::unique_ptr<URPattern> _fixture;
    dispatch_source_t _timer;
#endif
}

- (instancetype)initWithLink:(ur::Link)link display:(CGDirectDisplayID)display authentication:(bool)authentication {
#ifdef UR_SYSTEM_LOGIN_ONLY
    if (!authentication || !display || link->format.width>1920 || link->format.height>1080 ||
        link->format.fps!=30 || !link->format.hevc) return nil;
#endif
    if (!(self=[super init])) return nil;
#ifdef UR_WINDOW_DIAGNOSTIC
    if (!NSThread.isMainThread || fixtureBound || authentication || !display) return nil;
    fixtureBound=true;
#endif
    _link=link;
    _display=display;
    _authentication=authentication;
    _adaptive=!authentication;
#if defined(UR_WINDOW_FIXTURE) || defined(UR_FIXTURE)
    if (getenv("UR_CONSTANT_TARGET")) _adaptive=false;
#endif
#ifdef UR_SUNSHINE_WINDOW
    _adaptive=false;
#endif
    if (_adaptive) _rate.reset(link->format.kbps,link->format.fps);
    auto qos=dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL,QOS_CLASS_USER_INTERACTIVE,0);
    _queue=dispatch_queue_create("local.uniremote.capture",qos);
    _writer=dispatch_queue_create("local.uniremote.upload",qos);
    return self;
}

#if !defined(UR_FIXTURE) && !defined(UR_WINDOW_FIXTURE) && !defined(UR_SYSTEM_LOGIN_ONLY)
- (BOOL)useLocalCursor {
    if (_authentication || !NSThread.isMainThread || !_link->alive()) return NO;
    _localCursor=true;
    return YES;
}
#endif

- (BOOL)allowed {
#if defined(UR_FIXTURE) || defined(UR_WINDOW_FIXTURE)
    return !_authentication;
#else
    if (_modeEnded.load()) return NO;
    if (!ur_console_matches(_authentication) || CGMainDisplayID()!=_display) {
        _modeEnded=true;
        _link->stop(ur::noCapture);
        return NO;
    }
    return YES;
#endif
}

- (pid_t)loginOwnerPID {
#if defined(UR_FIXTURE) || defined(UR_WINDOW_FIXTURE)
    return 0;
#else
    const pid_t pid=_loginOwner.load();
    if (!_authentication || _modeEnded || !ur_login_target(pid,_loginWindow.load(),_display)) return 0;
    return pid;
#endif
}

- (void)start {
    if (![self allowed]) { _link->stop(ur::noCapture); return; }
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED,0),^{ [self feedback]; });
    dispatch_async(_queue,^{
        if (!self->_link->alive()) return;
        __weak URHost *weakSelf=self;
        self->_encoder=std::make_unique<ur::Encoder>(self->_link->format,[weakSelf](ur::Frame&& frame) {
            URHost *host=weakSelf;
            if (host) [host writeFrame:std::move(frame)];
        },[weakSelf](uint64_t index) {
            URHost *host=weakSelf;
            // Even synchronous VT callbacks must run after accept() below.
            if (host) dispatch_async(host->_queue,^{ [host dropped:index]; });
        });
#ifdef UR_ENCODER_WAKE_ACTIVE
        const auto& output=self->_link->format;
        if (ur::EncoderWake::supported(output.width,output.height,output.fps,output.hevc,self->_authentication)) {
            dispatch_queue_t captureQueue=self->_queue;
            self->_encoder->wakeOnCapacity([weakSelf,captureQueue] {
                // Copy a weak reference into the block itself. The std::function
                // that posts it can already be gone when the queue drains.
                __weak URHost *queuedHost=weakSelf;
                dispatch_async(captureQueue,^{
                    URHost *host=queuedHost;
                    if (host && host->_encoder && host->_encoder->resumeCapacity()) [host pump];
                });
            });
#ifdef UR_ADMISSION_ACTIVE
            // Keep the original immediate policy if no timer is available.
            // Neither the timer nor an early idle wake retains the host.
            self->_admissionTimer=dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER,0,
                                                        DISPATCH_TIMER_STRICT,captureQueue);
            if (self->_admissionTimer) {
                dispatch_block_t retry=^{
                    URHost *host=weakSelf;
                    if (host && host->_encoder && host->_encoder->admissionDeadline()) [host pump];
                };
                dispatch_source_set_event_handler(self->_admissionTimer,retry);
                dispatch_resume(self->_admissionTimer);
                self->_encoder->deferSecondFrame([captureQueue,retry] { dispatch_async(captureQueue,retry); });
            }
#endif
        }
#endif
        if (!self->_encoder->open()) { self->_link->stop(ur::noEncoder); return; }
#ifdef UR_FIXTURE
        const auto format=self->_link->format;
        self->_fixture=std::make_unique<URPattern>(format.width,format.height);
        self->_timer=dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER,0,0,self->_queue);
        uint64_t interval=NSEC_PER_SEC/format.fps;
        unsigned limit=getenv("UR_SINGLE_FRAME") ? 1 : 0;
#ifndef UR_SUNSHINE_WINDOW
        if (const char *fault=getenv("UR_DROP_DECODE")) {
            if (!strcmp(fault,"first")) limit=1;
            if (!strcmp(fault,"last")) { limit=2; interval=600*NSEC_PER_MSEC; }
        }
#endif
        dispatch_source_set_timer(self->_timer,dispatch_time(DISPATCH_TIME_NOW,0),interval,0);
        dispatch_source_set_event_handler(self->_timer,^{
            URHost *host=weakSelf;
            if (host && host->_link->alive()) {
                auto image=host->_fixture->frame((int)host->_sourceID+1);
                [host capture:image.get() time:ur::nowUS()];
                if (limit && host->_sourceID>=limit) dispatch_source_cancel(host->_timer);
            }
        });
        dispatch_resume(self->_timer);
#else
        void (^done)(SCShareableContent *,NSError *)=^(SCShareableContent *content,NSError *error) {
            URHost *host=weakSelf;
            if (!host) return;
            dispatch_async(host->_queue,^{ [host configure:error ? nil : content]; });
        };
#ifdef UR_WINDOW_FIXTURE
        // Redacted inventory for this process only. The fixture must never
        // fall back to whole-display enumeration or request TCC access.
        if (@available(macOS 14.4,*)) {
            [SCShareableContent getCurrentProcessShareableContentWithCompletionHandler:done];
        } else self->_link->stop(ur::noCapture);
#else
        [SCShareableContent getShareableContentExcludingDesktopWindows:NO onScreenWindowsOnly:YES completionHandler:done];
#endif
#endif
    });
}

#if !defined(UR_FIXTURE) && !defined(UR_WINDOW_FIXTURE)
- (void)awaitLoginWindow {
    // During a display transition WindowServer can publish the screen before
    // loginwindow covers it. Retry only an empty inventory; never start a
    // wider content filter or keep a connection alive after a state change.
    if (!_authentication || _loginRetries++>=12 || ![self allowed]) {
        _link->stop(ur::noCapture);
        return;
    }
    __weak URHost *weakSelf=self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW,150*NSEC_PER_MSEC),_queue,^{
        URHost *host=weakSelf;
        if (!host || !host->_link->alive() || ![host allowed]) return;
        if (!CGPreflightScreenCaptureAccess()) { host->_link->stop(ur::noCapture); return; }
        [SCShareableContent getShareableContentExcludingDesktopWindows:NO onScreenWindowsOnly:YES
            completionHandler:^(SCShareableContent *content,NSError *error) {
                URHost *live=weakSelf;
                if (live) dispatch_async(live->_queue,^{ [live configure:error ? nil : content]; });
            }];
    });
}
#endif

#ifndef UR_FIXTURE
- (void)configure:(SCShareableContent*)content {
    if (!_link->alive()) return;
    auto format=_link->format;
#ifdef UR_WINDOW_FIXTURE
    SCWindow *source=nil;
    for (SCWindow *window in content.windows) {
        if (window.windowID==_display && window.owningApplication.processID==getpid()) { source=window; break; }
    }
    if (!source) { _link->stop(ur::noCapture); return; }
    SCContentFilter *filter=[[SCContentFilter alloc] initWithDesktopIndependentWindow:source];
#else
    SCDisplay *source=nil;
    for (SCDisplay *display in content.displays) {
        if (display.displayID==_display) { source=display; break; }
    }
    if (!content || CGMainDisplayID()!=_display) { _link->stop(ur::noCapture); return; }
    if (!source) { [self awaitLoginWindow];return; }
    if (![self allowed]) { _link->stop(ur::noCapture); return; }
    SCContentFilter *filter=nil;
    if (_authentication) {
        pid_t pid=0;
        CGWindowID target=0;
        filter=ur_login_filter(content,source,&pid,&target);
        if (!filter || !pid || !target) { [self awaitLoginWindow];return; }
        _loginWindow=target;
        _loginOwner=pid;
    } else {
#ifdef UR_SYSTEM_LOGIN_ONLY
        _link->stop(ur::noCapture);return;
#else
        filter=[[SCContentFilter alloc] initWithDisplay:source excludingWindows:@[]];
#endif
    }
#endif
    SCStreamConfiguration *config=[SCStreamConfiguration new];
    config.width=format.width;
    config.height=format.height;
    config.scalesToFit=YES;
#ifdef UR_WINDOW_FIXTURE
    config.showsCursor=NO;
    config.ignoreShadowsSingleWindow=YES;
#elif defined(UR_SYSTEM_LOGIN_ONLY)
    config.showsCursor=NO;
#else
    // Local mode only removes the pointer from the captured image. It does
    // not hide it on the host or change input routing or permissions.
    config.showsCursor=!_authentication && !_localCursor;
#endif
    if (@available(macOS 14.2,*)) config.includeChildWindows=NO;
    config.capturesAudio=NO;
    config.shouldBeOpaque=YES;
    config.pixelFormat=kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange;
    config.colorMatrix=kCGDisplayStreamYCbCrMatrix_ITU_R_709_2;
    config.colorSpaceName=kCGColorSpaceITUR_709;
    config.queueDepth=5;
    // SCStream should never repeat a static desktop just to meet a target.
    // A 120 Hz source sampled at 60 also needs a single pacing clock.
    // Keep the system limit on unknown modes and on the login surface.
    const bool adaptive=_pacer.configure(format.fps,self.sourceHz,_authentication);
    config.minimumFrameInterval=adaptive ? kCMTimeZero : CMTimeMake(1,format.fps);
#ifdef UR_WINDOW_FIXTURE
    if (const char *p=getenv("UR_WINDOW_INTERVAL")) {
        _pacer.enable(0); // Benchmark reference, never compiled in the app.
        const int value=std::clamp(atoi(p),0,100);
        config.minimumFrameInterval=value ? CMTimeMake(value,format.fps*100) : kCMTimeZero;
    }
#endif
    _stream=[[SCStream alloc] initWithFilter:filter configuration:config delegate:self];
    NSError *error=nil;
    if (![_stream addStreamOutput:self type:SCStreamOutputTypeScreen sampleHandlerQueue:_queue error:&error]) {
        _link->stop(ur::noCapture);
        return;
    }
    auto link=_link;
    [_stream startCaptureWithCompletionHandler:^(NSError *failure) {
        if (failure) link->stop(ur::noCapture);
    }];
}
#endif

- (void)stream:(SCStream*)stream didOutputSampleBuffer:(CMSampleBufferRef)sample ofType:(SCStreamOutputType)type {
#ifdef UR_WINDOW_DIAGNOSTIC
    using ur::window_test::Status;
    const auto callback=ur::nowUS();
    if (!_link->alive() || type!=SCStreamOutputTypeScreen) return;
    if (!sample || !CMSampleBufferIsValid(sample)) {
        fixtureCadence.record(Status::other,callback,0,false,false);
        return;
    }
#else
    if (!_link->alive() || type!=SCStreamOutputTypeScreen || !CMSampleBufferIsValid(sample)) return;
#endif
    NSArray *attachments=(__bridge NSArray*)CMSampleBufferGetSampleAttachmentsArray(sample,false);
    NSDictionary *attr=attachments.firstObject;
#ifdef UR_WINDOW_DIAGNOSTIC
    NSNumber *statusValue=attr[SCStreamFrameInfoStatus];
    if (![statusValue isKindOfClass:NSNumber.class]) {
        fixtureCadence.record(Status::other,callback,0,false,false);
        return;
    }
    const NSInteger status=statusValue.integerValue;
    if (status!=SCFrameStatusComplete)
        fixtureCadence.record(status==SCFrameStatusIdle ? Status::idle : Status::other,callback);
#else
    if (!attr[SCStreamFrameInfoStatus]) return;
    NSInteger status=[attr[SCStreamFrameInfoStatus] integerValue];
#endif
    if (status==SCFrameStatusStopped || status==SCFrameStatusSuspended) { _link->stop(ur::noCapture); return; }
    if (status!=SCFrameStatusComplete) return;
    // Lock/unlock can arrive between a capture callback and the AppKit
    // notification. Never let the previous screen mode cross that boundary.
    if (![self allowed]) return;
    auto image=CMSampleBufferGetImageBuffer(sample);
#ifdef UR_WINDOW_DIAGNOSTIC
    NSNumber *ticks=attr[SCStreamFrameInfoDisplayTime];
    const uint64_t display=[ticks isKindOfClass:NSNumber.class] ? displayUS(ticks.unsignedLongLongValue) : 0;
    fixtureCadence.record(Status::complete,callback,display,image!=nullptr);
    if (image) [self capture:image time:display];
#else
    if (image) [self capture:image time:displayUS([attr[SCStreamFrameInfoDisplayTime] unsignedLongLongValue])];
#endif
}
- (void)stream:(SCStream*)stream didStopWithError:(NSError*)error { _link->stop(ur::noCapture); }

- (void)capture:(CVPixelBufferRef)image time:(uint64_t)display {
    const auto now=ur::nowUS();
    if (!_link->alive()) return;
    _displayTime=display<=now ? display : 0;
    _arrival=now;
    ++_sourceID;
    _pacer.observed(now);
    const bool combined=_waitForFrameTime && _latest.pending();
    _link->stats.capture(_displayTime,now,_latest.pending() && !combined,combined);
    _latest.replace(image,combined);
    [self pump];
}
- (void)dropped:(uint64_t)index {
    if (!_encoder || !_link->alive()) return;
    const auto result=_latest.drop(index);
    if (result==ur::CaptureSlot::Drop::retry) {
        _encoder->sync();
        [self pump];
    } else {
        _link->stats.skip();
        if (result==ur::CaptureSlot::Drop::exhausted) _link->stop(ur::noEncoder);
    }
}
#ifdef UR_DESKTOP_RECOVERY_HOST
// One weak timer per active stream, never one block or one retained image
// per frame. A newer capture replaces the same slot and its original deadline.
- (void)armStillLease {
    if (_leaseArmed || !_latest.get() || _latest.pending()) return;
    const auto remaining=ur::StillSource::remaining(_arrival,ur::nowUS());
    if (!remaining || !_link->alive()) { _latest.complete(_latest.index()); return; }
    _leaseArmed=true;
    __weak URHost *weakSelf=self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW,remaining*1000),_queue,^{
        URHost *host=weakSelf;
        if (!host) return;
        host->_leaseArmed=false;
        [host armStillLease];
    });
}

- (BOOL)mayRefresh {
    if (_authentication || !_link->alive() || ![self allowed]) return NO;
#if !defined(UR_FIXTURE) && !defined(UR_WINDOW_FIXTURE)
    // The last changed image may precede a permission or console transition.
    // These preflights must never prompt. Repeat immediately before writing.
    if (!CGPreflightScreenCaptureAccess() || !CGPreflightPostEventAccess()) {
        _link->stop(ur::noCapture);
        return NO;
    }
#endif
    return _link->alive() && [self allowed];
}

- (void)handleStillHeartbeat:(const ur::Packet&)pulse {
    if (_authentication || !_link->alive()) return;
    const auto index=_latest.get() && !_latest.pending() ? _latest.index() : 0;
    const auto now=ur::nowUS();
    const auto action=_still.heartbeat(pulse,_encoded.load(),_acked.load(),index,_arrival,now);
    if (action==ur::StillSource::Action::release) { _latest.complete(index); return; }
    if (action==ur::StillSource::Action::defer) {
        // Keep one validated header, never the source, on this queue. A
        // newer request shares the deadline. The callback must go through
        // all matching, expiry and authorization checks again.
        const bool scheduled=_deferredPulse.encoded!=0;
        _deferredPulse=pulse;
        if (scheduled) return;
        __weak URHost *weakSelf=self;
        const auto delay=(_still.cooldown(now)+1000)*1000;
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW,delay),_queue,^{
            URHost *host=weakSelf;
            if (!host) return;
            const auto request=host->_deferredPulse;
            host->_deferredPulse={};
            if (request.encoded) [host handleStillHeartbeat:request];
        });
        return;
    }
    if (action!=ur::StillSource::Action::retry || !_encoder) return;
    // One nonblocking submission. Move the only reference out of the slot
    // even on failure, with no warm-cache lease for another decoder retry.
    auto image=_latest.takeForRefresh(index);
    if (!image || ![self mayRefresh] || !ur::StillSource::remaining(_arrival,ur::nowUS())) return;
    _refreshAttempt=_latest.index();
    _encoder->sync();
    if (!_encoder->encode(image.get(),_latest.index(),_displayTime,_arrival,0)) {
        _link->stats.skip();
        if (_encoder->failed()) _link->stop(ur::noEncoder);
    }
}
#endif

- (void)pump {
    if (!_encoder || !_link->alive()) return;
    if (_encoder->failed()) { _link->stop(ur::noEncoder); return; }
    // Legacy and authentication sessions release the source as soon as the
    // encoder completes. An opted-in desktop retains just the newest slot.
#ifdef UR_DESKTOP_RECOVERY_HOST
    if (_still.active()) {
        if (!_leaseArmed) [self armStillLease];
    } else
#endif
    _latest.complete(_lastOutput.load());
    if (!_latest.pending()) return;
    const uint64_t tick=ur::nowUS();
    const auto delay=_pacer.delayUS(tick);
    _waitForFrameTime=delay!=0;
    if (delay) {
        if (!_pendingWake) {
            _pendingWake=true;
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW,delay*1000),_queue,^{
                self->_pendingWake=false;
                [self pump];
            });
        }
        return;
    }
    // A stalled connection must not accumulate hundreds of milliseconds of
    // frames. Keep at most one fresh unencoded image while awaiting credit.
    const uint64_t bound=_link->format.fps>60 ? 5 : 3;
    if (_encoded.load()-_acked.load()>=bound) {
#ifdef UR_ADMISSION_ACTIVE
        if (_admissionTimer) _encoder->creditBlocked();
#endif
        return;
    }
    if (_encoder->encode(_latest.get(),_latest.index(),_displayTime,_arrival,_arrival+1000000/_link->format.fps)) {
        _latest.accept();
        _pacer.accepted(tick);
#ifdef UR_DESKTOP_RECOVERY_HOST
        if (_still.active() && !_leaseArmed) [self armStillLease];
#endif
#ifdef UR_ADMISSION_ACTIVE
    } else if (const auto at=_encoder->admissionDeadline()) {
        // A newer source can still call pump immediately. An early, stale
        // or displaced wake always rechecks the live candidate and credit.
        const auto now=ur::nowUS();
        dispatch_source_set_timer(_admissionTimer,dispatch_time(DISPATCH_TIME_NOW,
            at>now ? int64_t(at-now)*1000 : 0),DISPATCH_TIME_FOREVER,0);
#endif
#ifdef UR_ENCODER_WAKE_ACTIVE
    } else if (_encoder->waitingOnCapacity()) {
        // Only capacity waits replace the 1 ms retry. A delayed wake comes
        // back through the normal pacing, credit, liveness and error checks.
        return;
#endif
    } else if (!_retry) {
        _retry=true;
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW,NSEC_PER_MSEC),_queue,^{
            self->_retry=false;
            [self pump];
        });
    }
}

- (void)writeFrame:(ur::Frame&&)frame {
    auto link=_link;
    if (!link->alive()) return;
    _lastOutput=frame.index;
    link->stats.encode(frame);
    auto data=std::make_shared<ur::Frame>(std::move(frame));
    ur::Packet p{.kind=ur::video};
    p.seq=++_encoded;
    // SCStream's display timestamp can refer to a *future* refresh. Pair
    // input with the same host callback boundary used for frame age.
    p.input=link->stats.afterInput(data->capture);
    p.display=data->display; p.capture=data->capture;
    p.submit=data->submit; p.encoded=data->encoded;
    memcpy(p.sets,data->sets,sizeof p.sets);
    p.size=(uint32_t)data->bytes.size();
    if (!_authentication) _confirm.remember(p.seq,p.encoded,p.size,data->index);
#ifdef UR_DESKTOP_RECOVERY_HOST
    const bool refresh=_refreshAttempt.load()==data->index;
#endif
    dispatch_async(_writer,^{
        if (![self allowed]) return;
#ifdef UR_DESKTOP_RECOVERY_HOST
        if (refresh) {
            if (![self mayRefresh]) return;
            if (!p.sets[0]) { link->stop(ur::noEncoder); return; }
            if (!ur::StillSource::remaining(p.capture,ur::nowUS())) { link->stop(ur::stalled); return; }
        }
#endif
        if (link->send(p,data->bytes.data())) {
            link->stats.sent(p,ur::nowUS());
            link->ready();
        }
    });
}

- (void)feedback {
    ur::Packet p;
    uint64_t epoch=0, blocked=0;
    unsigned count=0;
    while (_link->header(p)) {
        const auto now=ur::nowUS();
        if (_acked==_encoded) blocked=0;
        else if (!blocked) blocked=now;
        else if (now-blocked>8000000) { _link->stop(ur::stalled); return; }
        if (now-epoch>1000000) { epoch=now; count=0; }
        if (++count>512) { _link->stop(ur::badMessage); return; }
        if (p.kind==ur::ack && p.seq>_acked && p.seq<=_encoded) {
            blocked=0;
            const auto stamp=_authentication ? std::optional<ur::ConfirmClock::Entry>{} : _confirm.take(p.seq,now);
            _acked=p.seq;
            if (stamp) _link->stats.acknowledged(stamp->encoded,now);
            dispatch_async(_queue,^{
#ifdef UR_DESKTOP_RECOVERY_HOST
                if (stamp) self->_still.ack(stamp->seq,stamp->source);
#endif
                if (stamp && self->_adaptive && self->_encoder && self->_link->alive()) {
                    const int next=self->_rate.ack(now,now-stamp->encoded,stamp->bytes);
                    if (next) {
                        if (self->_encoder->setRate(next)) self->_link->stats.targetRate(next);
                        else self->_adaptive=false;
                    }
                }
                [self pump];
            });
        } else if (p.kind==ur::ping) {
            // Surface asynchronous encoder failures even on a static screen.
            dispatch_async(_queue,^{
#ifdef UR_DESKTOP_RECOVERY_HOST
                [self handleStillHeartbeat:p];
#endif
                [self pump];
            });
            ur::Packet reply{.kind=ur::pong,.seq=p.seq,.display=now};
            auto link=_link;
            dispatch_async(_writer,^{ link->send(reply); });
        } else { _link->stop(ur::badMessage); return; }
    }
}

- (void)stop {
    _link->stop();
    dispatch_async(_queue,^{
#ifdef UR_ADMISSION_ACTIVE
        if (self->_admissionTimer) dispatch_source_cancel(self->_admissionTimer);
        self->_admissionTimer=nil;
#endif
#ifdef UR_FIXTURE
        if (self->_timer) dispatch_source_cancel(self->_timer);
        self->_fixture.reset();
#else
        SCStream *stream=self->_stream;
        self->_stream=nil;
        if (stream) {
            [stream removeStreamOutput:self type:SCStreamOutputTypeScreen error:nil];
            [stream stopCaptureWithCompletionHandler:^(NSError *error){}];
        }
#endif
#ifdef UR_DESKTOP_RECOVERY_HOST
        self->_deferredPulse={};
#endif
        self->_latest={};
        self->_encoder.reset();
    });
}
@end
