#import <ScreenCaptureKit/ScreenCaptureKit.h>
#include <algorithm>
#include <array>
#include <cmath>
#include <cstddef>
#include <cstring>
#include <mach/mach_time.h>
#include "Endpoints.hpp"
#include "Console.h"
#include "OutputPower.h"
#include "CaptureRate.hpp"
#include "ConfirmClock.hpp"
#include "AdaptiveRate.hpp"
#ifdef UR_WINDOW_PREVIEW
#include "preview/MacWindow.h"
#ifdef UR_SYSTEM_LOGIN_ONLY
#define UR_LOGIN_NOTICE
#include "first-login/NoticeTransition.hpp"
#else
#include <os/log.h>
#endif
#endif
#if !defined(UR_FIXTURE) && !defined(UR_WINDOW_FIXTURE)
#include "LoginVisibility.hpp"
#endif
#if !defined(UR_SYSTEM_LOGIN_ONLY) && !defined(UR_SUNSHINE_WINDOW)
#define UR_DESKTOP_RECOVERY_HOST
#include "StillFrame.hpp"
#endif
#if !defined(UR_SYSTEM_LOGIN_ONLY) && !defined(UR_FIXTURE) && !defined(UR_WINDOW_FIXTURE) && \
    !defined(UR_COMPARE) && !defined(UR_RENDER_COMPARE)
#define UR_DESKTOP_BYTE_CREDIT
#include "ByteCredit.hpp"
#endif
#ifdef UR_FIXTURE
#include "Pattern.hpp"
#endif
#if !defined(UR_FIXTURE) && !defined(UR_WINDOW_FIXTURE) && !defined(UR_SYSTEM_LOGIN_ONLY)
#define UR_DESKTOP_ALLOWED_CACHE
#include "DesktopTarget.hpp"
#endif
#if (!defined(UR_SYSTEM_LOGIN_ONLY) && !defined(UR_POOL_BENCH) && \
     !defined(UR_SUNSHINE_WINDOW) && !defined(UR_STILL_CPU)) || \
    defined(UR_KEEPALIVE_HOST_TEST)
#define UR_DESKTOP_KEEPALIVE
#endif

namespace {
#if defined(UR_LOGIN_NOTICE) || defined(UR_MAC_LOCKED_STREAM)
bool captureRevoked(NSError *error) {
    if (![error.domain isEqualToString:SCStreamErrorDomain]) return false;
    if (error.code==SCStreamErrorUserDeclined || error.code==SCStreamErrorUserStopped) return true;
    if (@available(macOS 15.0,*)) return error.code==SCStreamErrorSystemStoppedStream;
    return false;
}
#endif
uint64_t displayUS(uint64_t ticks) {
    mach_timebase_info_data_t ratio;
    mach_timebase_info(&ratio);
    return (uint64_t)((__uint128_t)ticks*ratio.numer/ratio.denom/1000);
}
#ifdef UR_DESKTOP_AUDIO
inline int16_t floatSampleToInt16(float x) noexcept {
    if (!std::isfinite(x)) return 0;
    if (x>=1.0f) return 32767;
    if (x<=-1.0f) return -32767;
    return static_cast<int16_t>(std::lrintf(x*32767.0f));
}
inline int32_t absInt16(int16_t v) noexcept {
    return v<0 ? -static_cast<int32_t>(v) : static_cast<int32_t>(v);
}
#endif
#ifdef UR_DESKTOP_ALLOWED_CACHE
// Process-wide invalidation epoch for desktop _writer [self allowed] checks.
// Live [self allowed] still runs on every capture callback, authentication
// frame, and still-frame refresh. Any display reconfiguration, console resign,
// sleep, screen lock, or screensaver start bumps this epoch immediately so
// _writer falls back to live CG checks with zero stale window.
std::atomic<uint64_t> gDesktopAllowedEpoch{1};
std::atomic<bool> gDesktopGuardReady{false};
constexpr uint64_t kDesktopAllowedCacheUS=40000;

void desktopDisplayChanged(CGDirectDisplayID,CGDisplayChangeSummaryFlags,void *) {
    gDesktopAllowedEpoch.fetch_add(1,std::memory_order_release);
}
void desktopDistributedChanged(CFNotificationCenterRef,void *,CFNotificationName,const void *,CFDictionaryRef) {
    gDesktopAllowedEpoch.fetch_add(1,std::memory_order_release);
}
void ensureDesktopAllowedGuard() {
    if (gDesktopGuardReady.load(std::memory_order_acquire)) return;
    dispatch_block_t install=^{
        static dispatch_once_t once;
        dispatch_once(&once,^{
            if (CGDisplayRegisterReconfigurationCallback(desktopDisplayChanged,nullptr)!=kCGErrorSuccess) return;
            auto bump=^(NSNotification *) {
                gDesktopAllowedEpoch.fetch_add(1,std::memory_order_release);
            };
            NSNotificationCenter *workspace=NSWorkspace.sharedWorkspace.notificationCenter;
            for (NSNotificationName name in @[NSWorkspaceSessionDidResignActiveNotification,
                                              NSWorkspaceWillSleepNotification,
                                              NSWorkspaceScreensDidSleepNotification]) {
                [workspace addObserverForName:name object:nil queue:nil usingBlock:bump];
            }
            CFNotificationCenterRef distributed=CFNotificationCenterGetDistributedCenter();
            for (CFStringRef name : {CFSTR("com.apple.screenIsLocked"),CFSTR("com.apple.screensaver.didstart")}) {
                CFNotificationCenterAddObserver(distributed,nullptr,desktopDistributedChanged,
                    name,nullptr,CFNotificationSuspensionBehaviorDeliverImmediately);
            }
            gDesktopGuardReady.store(true,std::memory_order_release);
        });
    };
    if (NSThread.isMainThread) install();
    else dispatch_async(dispatch_get_main_queue(),install);
}
#endif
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
#ifndef UR_FIXTURE
- (void)installFilter:(SCContentFilter *)filter configuration:(SCStreamConfiguration *)config;
#endif
#ifdef UR_LOGIN_NOTICE
- (void)replaceNoticeStream;
#endif
@end

@implementation URHost {
    ur::Link _link;
    CGDirectDisplayID _display;
    std::atomic<bool> _authentication;
#ifdef UR_DESKTOP_ALLOWED_CACHE
    ur::desktop::Target _desktopTarget;
#endif
#ifdef UR_WINDOW_PREVIEW
    // Immutable once init returns. The capture queue and writer independently
    // revalidate this exact binding, including the current console and TCC.
    std::optional<preview::Source> _windowSource;
    std::atomic<bool> _controlConfirmed;
    dispatch_source_t _windowGuard;
#ifdef UR_LOGIN_NOTICE
    ur::login::NoticeTransition _notice;
    std::atomic<uint64_t> _queuedVideo;
#else
    // Published once before starting the stream. Keep it out of the
    // primary window binding and the input target selection.
    std::optional<preview::Wallpaper> _lockedWallpaper;
    std::atomic<bool> _hasWallpaper;
#ifdef UR_MAC_LOCKED_STREAM
    SCDisplay *_boundOutput;
    SCStreamConfiguration *_boundConfig;
    uint32_t _boundVendor,_boundModel,_boundSerial;
    uint64_t _desktopAfter;
#endif
#endif
#endif
#if !defined(UR_FIXTURE) && !defined(UR_WINDOW_FIXTURE) && !defined(UR_SYSTEM_LOGIN_ONLY)
    bool _localCursor;
    bool _singleSlot;
    bool _started;
#endif
    unsigned _loginRetries;
#if !defined(UR_FIXTURE) && !defined(UR_WINDOW_FIXTURE)
    ur::LoginCaptureGuard _loginCapture;
#endif
    std::atomic<pid_t> _loginOwner;
    std::atomic<CGWindowID> _loginWindow;
    std::atomic<bool> _modeEnded;
#ifdef UR_DESKTOP_ALLOWED_CACHE
    std::atomic<uint64_t> _allowedEpoch;
    std::atomic<uint64_t> _allowedAt;
#endif
    dispatch_queue_t _queue, _writer;
    SCStream *_stream;
    std::unique_ptr<ur::Encoder> _encoder;
    ur::CaptureSlot _latest;
    ur::CapturePacer _pacer;
    ur::ConfirmClock _confirm;
#ifdef UR_DESKTOP_BYTE_CREDIT
    std::unique_ptr<ur::ByteCredit> _byteCredit;
#endif
#ifdef UR_DESKTOP_LATEST_FRAME
    bool _tailWake;
#endif
#ifdef UR_FLASH_LAB
    ur::flash::PatchSource _patches;
    bool _patchLeaseArmed;
#endif
    ur::AdaptiveRate _rate;
#ifdef UR_DESKTOP_RECOVERY_HOST
    ur::StillSource _still;
    ur::Packet _deferredPulse;
    bool _leaseArmed;
    std::atomic<uint64_t> _refreshAttempt;
#endif
    bool _adaptive;
    ur::SourceSkip _sourceWait;
    bool _pendingWake;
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
#ifdef UR_DESKTOP_AUDIO
    bool _audioEnabled;
    bool _audioFallbackAttempted;
    std::atomic<bool> _audioActive;
    dispatch_queue_t _audioQueue;
    // Accessed exclusively on serial _audioQueue:
    std::array<int16_t,ur::audioFrameSamples*ur::audioChannels> _audioAccum;
    uint32_t _audioAccumFrames;
    int32_t _audioAccumPeak;
    uint64_t _audioSeq;
    unsigned _audioSilentPackets;
    bool _audioGated;
    bool _audioDiscontinuity;
    double _audioResamplePhase;
    float _audioPrevL;
    float _audioPrevR;
    bool _audioHasPrev;
#endif
}

- (instancetype)initWithLink:(ur::Link)link display:(CGDirectDisplayID)display authentication:(bool)authentication {
#ifdef UR_SYSTEM_LOGIN_ONLY
    if (!authentication || !display || link->format.width>1920 || link->format.height>1080 ||
        link->format.fps!=30 || !link->format.hevc || link->format.hdr) return nil;
#endif
    if (!(self=[super init])) return nil;
#ifdef UR_WINDOW_DIAGNOSTIC
    if (!NSThread.isMainThread || fixtureBound || authentication || !display) return nil;
    fixtureBound=true;
#endif
    _link=link;
    _display=display;
    _authentication=authentication;
#ifdef UR_DESKTOP_ALLOWED_CACHE
    if (!authentication
#ifdef UR_MAC_LOCKED_STREAM
        || link->lockedStream
#endif
        ) {
        if (!NSThread.isMainThread) return nil;
        _desktopTarget=ur::desktop::bind(display);
        if (!ur::desktop::valid(_desktopTarget)) return nil;
#ifdef UR_MAC_LOCKED_STREAM
        if (link->lockedStream) {
            _boundVendor=CGDisplayVendorNumber(display);
            _boundModel=CGDisplayModelNumber(display);
            _boundSerial=CGDisplaySerialNumber(display);
        }
#endif
    }
#endif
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
#ifdef UR_DESKTOP_AUDIO
    _audioGated=true;
    _audioDiscontinuity=true;
#endif
    return self;
}

#if !defined(UR_FIXTURE) && !defined(UR_WINDOW_FIXTURE) && !defined(UR_SYSTEM_LOGIN_ONLY)
- (BOOL)useLocalCursor {
    if (_authentication || !NSThread.isMainThread || !_link->alive()) return NO;
    _localCursor=true;
    return YES;
}
- (BOOL)useSingleSlotEncoder {
    if (!NSThread.isMainThread || _started || _singleSlot || _encoder || _stream ||
        _link->status()!=ur::waiting) return NO;
    if (_authentication || !_link->stats.enabled()) {
#ifdef UR_MAC_LOCKED_STREAM
        if (!_link->lockedStream) return NO;
#else
        return NO;
#endif
    }
#ifdef UR_FLASH_LAB
    if (_link->trial) return NO;
#endif
    const auto& f=_link->format;
    if (!f.hevc || (f.fps!=60 && f.fps!=120)) return NO;
    _singleSlot=true;
    return YES;
}
#endif
#ifdef UR_DESKTOP_AUDIO
- (BOOL)enableAudio {
    if (!NSThread.isMainThread || _authentication || _started || _stream || _audioEnabled ||
        !_link->stats.enabled() || _link->status()!=ur::waiting) return NO;
#ifdef UR_WINDOW_PREVIEW
    if (_windowSource) return NO;
#endif
#ifdef UR_FLASH_LAB
    if (_link->trial) return NO;
#endif
    _audioEnabled=true;
    _link->stats.setHostAudioEnabled(true);
    return YES;
}
#endif

#ifdef UR_WINDOW_PREVIEW
- (instancetype)initWithLink:(ur::Link)link previewSource:(const preview::Source&)source {
#ifdef UR_SYSTEM_LOGIN_ONLY
    constexpr auto role=preview::Role::loginWindow;
    if (!source.output || !source.output->id || !ur_console_matches(true)) return nil;
#else
    constexpr auto role=preview::Role::lockedAqua;
#endif
    if (!NSThread.isMainThread || !link || link->stats.enabled() ||
        source.role!=role || preview::checkBoundWindow(source)!=1) return nil;
    const auto format=link->format;
#ifdef UR_MAC_LOCKED_STREAM
    if (link->lockedStream) {
        if (!source.output || !source.output->id || source.strategy!=preview::Strategy::currentMain ||
            !format.hevc || format.hdr || source.output->id!=CGMainDisplayID()) return nil;
    } else
#endif
    if (!format.hevc || format.hdr || format.fps!=30 || format.kbps!=40000 ||
        preview::previewSize(source.window.bounds)!=preview::Size{format.width,format.height}) return nil;
    if ((self=[self initWithLink:link display:(source.output ? source.output->id : 0)
                   authentication:true])) _windowSource=source;
    return self;
}
- (BOOL)confirmLoginSurface {
    if (!NSThread.isMainThread || !_authentication || !_windowSource ||
        _link->status()!=ur::running || ![self allowed] || !ur_console_matches(true) ||
        !CGPreflightPostEventAccess()) return NO;
    _controlConfirmed=true;
    return YES;
}
#ifdef UR_LOGIN_NOTICE
- (uint64_t)loginInputFloor { return _notice.inputFloor(); }
#endif

- (BOOL)checkLoginBinding {
#ifdef UR_LOGIN_NOTICE
    const auto expected=_notice.expected(*_windowSource);
    const auto result=preview::checkBoundWindow(expected);
    if (result==1) return YES;
    if (result!=preview::boundNoticeDismissed || _link->status()!=ur::running) return NO;
    // The timer, a frame, the writer or the user's next input can notice
    // dismissal first. Suspend input immediately, schedule just one rebuild.
    if (_notice.begin()) dispatch_async(_queue,^{ [self replaceNoticeStream]; });
    return YES;
#else
    return preview::checkBoundWindow(*_windowSource)==1 &&
        (!_hasWallpaper.load() || preview::checkWallpaper(*_lockedWallpaper,*_windowSource));
#endif
}
#endif

#ifdef UR_MAC_LOCKED_STREAM
- (BOOL)sameLockedDisplay {
    return _link->alive() && !_modeEnded.load() && ur::desktop::valid(_desktopTarget) &&
        !CGDisplayIsInMirrorSet(_display) && _boundVendor==CGDisplayVendorNumber(_display) &&
        _boundModel==CGDisplayModelNumber(_display) && _boundSerial==CGDisplaySerialNumber(_display);
}
- (BOOL)verifiedDesktop {
    return [self sameLockedDisplay] && ur_owns_desktop();
}
// May run on the capture queue, writer, or main thread. A failed login
// observation stops new frames; only the authenticated controller can resume.
- (uint64_t)holdLockedVideo {
    auto gate=_link->lockedStream.get();
    if (!gate || !_controlConfirmed || !_authentication || ![self sameLockedDisplay] ||
        !CGPreflightScreenCaptureAccess() || !CGPreflightPostEventAccess()) return 0;
    if (gate->held()) return gate->boundary();
    const auto next=gate->hold();
    if (!next) return 0;
    __weak URHost *weakSelf=self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW,6*NSEC_PER_SEC),_queue,^{
        URHost *host=weakSelf;
        if (host && host->_link->alive() && !host->_link->lockedStream->ready())
            host->_link->stop(ur::noCapture);
    });
    return next;
}

- (void)applyDesktopFilter {
    if (![self verifiedDesktop] || !_boundOutput || _boundOutput.displayID!=_display ||
        !CGRectEqualToRect(_boundOutput.frame,_desktopTarget.frame) ||
        !CGPreflightScreenCaptureAccess() || !CGPreflightPostEventAccess()) {
        _link->stop(ur::noCapture);return;
    }
    if (@available(macOS 15.2,*)) {
        SCContentFilter *desktop=[[SCContentFilter alloc] initWithDisplay:_boundOutput excludingWindows:@[]];
        if (desktop.style!=SCShareableContentStyleDisplay || desktop.includedDisplays.count!=1 ||
            desktop.includedDisplays.firstObject.displayID!=_display) { _link->stop(ur::noCapture);return; }
        // No old callbacks are admitted during either update. On the far
        // side of the fence force an IDR on the same VT compression session.
        _desktopAfter=mach_absolute_time();
        [_stream updateContentFilter:desktop completionHandler:^(NSError *error) {
            dispatch_async(self->_queue,^{
                auto link=self->_link;
                if (!link->alive()) return;
                if (error || ![self verifiedDesktop] || !self->_encoder || !self->_stream ||
                    !CGPreflightScreenCaptureAccess() || !CGPreflightPostEventAccess()) {
                    link->stop(ur::noCapture);return;
                }
                self->_latest.discard();
                self->_encoder->sync();
                self->_adaptive=true;
                self->_rate.reset(link->format.kbps,link->format.fps);
                self->_authentication=false;
                if (!link->lockedStream->resumeHost(self->_latest.index())) { link->stop(ur::noCapture);return; }
                link->stats.beginDesktop();
                link->stats.setHostAudioEnabled(self->_audioEnabled);
                link->stats.setHostAudioActive(self->_audioEnabled);
                self->_audioActive=self->_audioEnabled;
                os_log(OS_LOG_DEFAULT,"Uni Remote switched locked capture in place");
            });
        }];
    } else _link->stop(ur::noCapture);
}

- (void)applyDesktopConfiguration {
    if (![self verifiedDesktop] || !_stream || !_boundConfig) { _link->stop(ur::noCapture);return; }
    if (!_boundConfig.showsCursor && !_boundConfig.capturesAudio) { [self applyDesktopFilter];return; }
    [_stream updateConfiguration:_boundConfig completionHandler:^(NSError *error) {
        dispatch_async(self->_queue,^{
            if (!self->_link->alive()) return;
            if (!error) { [self applyDesktopFilter];return; }
            // Audio is optional on a desktop. Retry the same capture without
            // audio once, never after a system or operator stop.
            if (captureRevoked(error) || !self->_audioEnabled || ![self verifiedDesktop] ||
                !CGPreflightScreenCaptureAccess() || !CGPreflightPostEventAccess()) {
                self->_link->stop(ur::noCapture);return;
            }
            self->_audioEnabled=false;
            self->_boundConfig.capturesAudio=NO;
            [self->_stream removeStreamOutput:self type:SCStreamOutputTypeAudio error:nil];
            [self applyDesktopConfiguration];
        });
    }];
}

- (BOOL)continueOnDesktop:(uint64_t)first localCursor:(BOOL)local audio:(BOOL)audio {
    if (!NSThread.isMainThread || !_authentication || !_controlConfirmed || !_link->lockedStream ||
        !_link->lockedStream->held() || _link->lockedStream->boundary()!=first ||
        ![self verifiedDesktop]) return NO;
    _controlConfirmed=false;
    dispatch_async(_queue,^{
        auto config=self->_boundConfig;
        if (![self verifiedDesktop] || !self->_stream || !config) { self->_link->stop(ur::noCapture);return; }
        self->_latest.discard();
        config.showsCursor=!local;
        if (audio) {
            auto qos=dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL,QOS_CLASS_USER_INTERACTIVE,0);
            self->_audioQueue=dispatch_queue_create("local.uniremote.audio.capture",qos);
            NSError *error=nil;
            self->_audioEnabled=[self->_stream addStreamOutput:self type:SCStreamOutputTypeAudio
                sampleHandlerQueue:self->_audioQueue error:&error];
            if (self->_audioEnabled) {
                config.capturesAudio=YES;
                config.excludesCurrentProcessAudio=YES;
                config.sampleRate=ur::audioSampleRate;
                config.channelCount=ur::audioChannels;
            }
        }
        [self applyDesktopConfiguration];
    });
    return YES;
}
#endif

- (BOOL)allowed {
#if defined(UR_FIXTURE) || defined(UR_WINDOW_FIXTURE)
    return !_authentication;
#else
    if (_modeEnded.load(std::memory_order_acquire)) return NO;
#ifdef UR_MAC_LOCKED_STREAM
    if (_link->lockedStream && _link->lockedStream->held()) return NO;
#endif
#ifdef UR_DESKTOP_ALLOWED_CACHE
    const uint64_t epoch=!_authentication ? gDesktopAllowedEpoch.load(std::memory_order_acquire) : 0;
    const uint64_t checkedAt=epoch ? ur::nowUS() : 0;
#endif
    // The selected output can be active beside an asleep physical screen.
    // A window-only preview has its own content/ownership checks below.
    if (!URDrawableTarget(_display)
#ifdef UR_WINDOW_PREVIEW
        && !_windowSource
#endif
    ) {
        _modeEnded.store(true,std::memory_order_release);
#ifdef UR_DESKTOP_ALLOWED_CACHE
        _allowedEpoch.store(0,std::memory_order_release);
#endif
        _link->stop(ur::noCapture);
        return NO;
    }
#ifdef UR_WINDOW_PREVIEW
    if (_windowSource && _authentication) {
        if (_authentication && _link->alive() && [self checkLoginBinding])
            return !_modeEnded.load(std::memory_order_acquire) && _link->alive();
#ifdef UR_MAC_LOCKED_STREAM
        if (_link->lockedStream && (_link->lockedStream->held() ||
            _link->lockedStream->desktop() || [self holdLockedVideo])) return NO;
#endif
        _modeEnded.store(true,std::memory_order_release);
        _link->stop(ur::noCapture);
        return NO;
    }
#endif
    const bool displayMatches=
#ifdef UR_DESKTOP_ALLOWED_CACHE
        !_authentication ? ur::desktop::valid(_desktopTarget) :
#endif
        CGMainDisplayID()==_display;
    if (!ur_console_matches(_authentication) || !displayMatches
#ifdef UR_MAC_LOCKED_STREAM
        || (_link->lockedStream && ![self verifiedDesktop])
#endif
        ) {
        _modeEnded.store(true,std::memory_order_release);
#ifdef UR_DESKTOP_ALLOWED_CACHE
        _allowedEpoch.store(0,std::memory_order_release);
#endif
        _link->stop(ur::noCapture);
        return NO;
    }
#ifdef UR_DESKTOP_ALLOWED_CACHE
    if (!_authentication && epoch && checkedAt && gDesktopGuardReady.load(std::memory_order_acquire) &&
        !_modeEnded.load(std::memory_order_acquire) &&
        gDesktopAllowedEpoch.load(std::memory_order_acquire)==epoch) {
        _allowedAt.store(checkedAt,std::memory_order_release);
        _allowedEpoch.store(epoch,std::memory_order_release);
    }
#endif
    return YES;
#endif
}

- (BOOL)allowedForWriter:(BOOL)refresh {
#ifdef UR_DESKTOP_ALLOWED_CACHE
    if (!_authentication && !refresh) {
        if (_modeEnded.load(std::memory_order_acquire) || !_link->alive()) return NO;
        const uint64_t epoch=gDesktopAllowedEpoch.load(std::memory_order_acquire);
        if (epoch && ur::desktop::current(_desktopTarget) && gDesktopGuardReady.load(std::memory_order_acquire) &&
            _allowedEpoch.load(std::memory_order_acquire)==epoch) {
            const uint64_t verified=_allowedAt.load(std::memory_order_acquire);
            const uint64_t now=ur::nowUS();
            if (verified && now>=verified && now-verified<=kDesktopAllowedCacheUS &&
                !_modeEnded.load(std::memory_order_acquire) && _link->alive() &&
                gDesktopAllowedEpoch.load(std::memory_order_acquire)==epoch) {
                return YES;
            }
        }
    }
#else
    (void)refresh;
#endif
    return [self allowed];
}

- (pid_t)loginOwnerPID {
#if defined(UR_FIXTURE) || defined(UR_WINDOW_FIXTURE)
    return 0;
#else
#ifdef UR_WINDOW_PREVIEW
    if (_windowSource) {
        // Never redirect an event to the desktop, another PID or a new window.
#ifdef UR_MAC_LOCKED_STREAM
        if (_link->lockedStream && _link->lockedStream->held()) return 0;
#endif
        if (!NSThread.isMainThread || !_controlConfirmed || !_authentication ||
            _modeEnded.load() || !ur_console_matches(true) || !CGPreflightPostEventAccess()) return 0;
#ifdef UR_LOGIN_NOTICE
        if (![self allowed] || _notice.inputFloor()==ur::login::NoticeTransition::paused) return 0;
#else
        if (![self checkLoginBinding]) return 0;
#endif
        return _windowSource->window.pid;
    }
#endif
    const pid_t pid=_loginOwner.load();
    if (!_authentication || _modeEnded || !ur_login_target(pid,_loginWindow.load(),_display)) return 0;
    return pid;
#endif
}

- (void)start {
#if !defined(UR_FIXTURE) && !defined(UR_WINDOW_FIXTURE) && !defined(UR_SYSTEM_LOGIN_ONLY)
    _started=true;
#endif
#ifdef UR_DESKTOP_ALLOWED_CACHE
    if (!_authentication
#ifdef UR_MAC_LOCKED_STREAM
        || _link->lockedStream
#endif
        ) ensureDesktopAllowedGuard();
#endif
    if (![self allowed]) { _link->stop(ur::noCapture); return; }
#ifdef UR_DESKTOP_BYTE_CREDIT
    {
        const auto& f=_link->format;
        bool eligible=!_authentication;
#ifdef UR_MAC_LOCKED_STREAM
        eligible=eligible || bool(_link->lockedStream);
#endif
        eligible=eligible && f.hevc && (f.fps==60 || f.fps==120);
#ifdef UR_FLASH_LAB
        if (_link->trial) eligible=false;
#endif
        if (eligible && !_byteCredit)
            _byteCredit=std::make_unique<ur::ByteCredit>(unsigned(f.fps),unsigned(f.kbps));
    }
#endif
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED,0),^{ [self feedback]; });
    dispatch_async(_queue,^{
        if (!self->_link->alive()) return;
        __weak URHost *weakSelf=self;
        if (self->_authentication && ![self allowed]) return;
        if (self->_authentication && self->_link->format.hdr) {
            self->_link->stop(ur::noCapture);
            return;
        }
#ifdef UR_FLASH_LAB
        if (self->_link->trial && self->_link->format.hdr) {
            self->_link->stop(ur::noCapture);
            return;
        }
#endif
        self->_encoder=std::make_unique<ur::Encoder>(self->_link->format,[weakSelf](ur::Frame&& frame) {
            URHost *host=weakSelf;
            if (host) [host writeFrame:std::move(frame)];
        },[weakSelf](uint64_t index) {
            URHost *host=weakSelf;
            // Even synchronous VT callbacks must run after accept() below.
            if (host) dispatch_async(host->_queue,^{ [host dropped:index]; });
        });
#if !defined(UR_FIXTURE) && !defined(UR_WINDOW_FIXTURE) && !defined(UR_SYSTEM_LOGIN_ONLY)
        const bool singleSlot=self->_singleSlot;
        if (singleSlot && !self->_encoder->setSingleSlot()) {
            self->_link->stop(ur::noEncoder);
            return;
        }
#else
        const bool singleSlot=false;
#endif
#ifdef UR_ENCODER_WAKE_ACTIVE
        const auto& output=self->_link->format;
        bool loginOnly=self->_authentication;
#ifdef UR_MAC_LOCKED_STREAM
        if (self->_link->lockedStream) loginOnly=false;
#endif
        if (singleSlot || ur::EncoderWake::supported(output.width,output.height,output.fps,output.hevc,loginOnly)) {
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
            if (!singleSlot) {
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
            }
#endif
        }
#else
        (void)singleSlot;
#endif
#ifdef UR_DESKTOP_KEEPALIVE
        {
            const auto& output=self->_link->format;
            bool keepalive=ur::EncoderKeepalive::supported(output.hevc,loginOnly);
#ifdef UR_FLASH_LAB
            if (self->_link->trial) keepalive=false;
#endif
            if (keepalive) {
                dispatch_queue_t captureQueue=self->_queue;
                self->_encoder->wakeOnIdle([weakSelf,captureQueue] {
                    __weak URHost *queuedHost=weakSelf;
                    dispatch_async(captureQueue,^{
                        URHost *host=queuedHost;
                        if (host && host->_encoder) [host pump];
                    });
                });
            }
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
        if (![self allowed]) return;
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

#ifdef UR_LOGIN_NOTICE
// Capture queue only. Retiring the old SCStream gives the new filter a
// fresh first frame even on a stationary login screen. Keep the encoder,
// channel, transport and the viewer's explicit control confirmation.
- (void)replaceNoticeStream {
    if (!_link->alive() || ![self allowed]) return;
    if (!_stream || !_windowGuard || !_encoder || !_notice.rebuilding()) {
        _link->stop(ur::noCapture);
        return;
    }
    SCStream *old=_stream;
    _stream=nil;
    _latest.discard();
    [old removeStreamOutput:self type:SCStreamOutputTypeScreen error:nil];
    __weak URHost *weakSelf=self;
    // Bound only the filter transition, never the user's time to sign in.
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW,5*NSEC_PER_SEC),_queue,^{
        URHost *host=weakSelf;
        if (host && host->_link->alive() &&
            ur::login::NoticeTransition::discardInput(host->_notice.inputFloor(),host->_acked.load()))
            host->_link->stop(ur::noCapture);
    });
    [old stopCaptureWithCompletionHandler:^(NSError *error) {
        URHost *host=weakSelf;
        if (!host || !host->_link->alive()) return;
        if (captureRevoked(error)) { host->_link->stop(ur::noCapture); return; }
        if (![host allowed]) return;
        [SCShareableContent getShareableContentExcludingDesktopWindows:NO onScreenWindowsOnly:YES
            completionHandler:^(SCShareableContent *content,NSError *error) {
                URHost *live=weakSelf;
                if (live) dispatch_async(live->_queue,^{ [live configure:error ? nil : content]; });
            }];
    }];
}
#endif

#ifndef UR_FIXTURE
- (void)configure:(SCShareableContent*)content {
    if (!_link->alive()) return;
    auto format=_link->format;
#ifdef UR_WINDOW_PREVIEW
    if (_windowSource) {
        if (![self allowed]) return;
        SCStreamConfiguration *config=nil;
#ifdef UR_LOGIN_NOTICE
        const auto expected=_notice.expected(*_windowSource);
#else
        const auto& expected=*_windowSource;
#endif
        SCContentFilter *filter=preview::restrictedFilter(content,expected,&config);
#ifndef UR_LOGIN_NOTICE
        if (filter && expected.role==preview::Role::lockedAqua) {
            filter=preview::addLockedWallpaper(content,expected,filter,_lockedWallpaper);
            _hasWallpaper.store(_lockedWallpaper.has_value());
            os_log(OS_LOG_DEFAULT,"Uni Remote locked wallpaper included: %{public}d",int(_hasWallpaper.load()));
        }
#endif
#ifdef UR_MAC_LOCKED_STREAM
        if (_link->lockedStream && filter && config) {
            if (@available(macOS 15.2,*)) {
                _boundOutput=filter.includedDisplays.firstObject;
                if (_boundOutput.displayID!=_display || ![self sameLockedDisplay]) {
                    _link->stop(ur::noCapture);return;
                }
                _boundConfig=config;
                config.width=format.width;
                config.height=format.height;
                config.scalesToFit=YES;
                config.shouldBeOpaque=YES;
                config.colorMatrix=kCGDisplayStreamYCbCrMatrix_ITU_R_709_2;
                config.colorSpaceName=kCGColorSpaceITUR_709;
                config.queueDepth=_link->freshness ? 4 : 5;
                config.minimumFrameInterval=_pacer.configure(format.fps,self.sourceHz,false)
                    ? kCMTimeZero : CMTimeMake(1,format.fps);
                os_log(OS_LOG_DEFAULT,"Uni Remote shared lock capture %{public}d x %{public}d at %{public}d",
                    format.width,format.height,format.fps);
            } else { _link->stop(ur::noCapture);return; }
        }
#endif
        if (!filter || !config || config.width!=size_t(format.width) ||
            config.height!=size_t(format.height) || ![self allowed]) {
            _link->stop(ur::noCapture);return;
        }
#ifdef UR_LOGIN_NOTICE
        if (_notice.rebuilding()) {
            if (_stream || expected.window.notice) { _link->stop(ur::noCapture);return; }
            _encoder->sync();
            _notice.installed(_latest.index());
            [self installFilter:filter configuration:config];
            return;
        }
#endif
        // A stationary login window may emit no more samples. Revoke its
        // channel on changes even if neither the reader nor writer wakes.
        __weak URHost *weakSelf=self;
        _windowGuard=dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER,0,0,_queue);
        if (!_windowGuard) { _link->stop(ur::noCapture);return; }
        dispatch_source_set_timer(_windowGuard,DISPATCH_TIME_NOW,150*NSEC_PER_MSEC,5*NSEC_PER_MSEC);
        dispatch_source_set_event_handler(_windowGuard,^{ [weakSelf allowed]; });
        dispatch_resume(_windowGuard);
        [self installFilter:filter configuration:config];
        return;
    }
#endif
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
    if (!content || (_authentication && CGMainDisplayID()!=_display)) { _link->stop(ur::noCapture); return; }
    if (!source) { [self awaitLoginWindow];return; }
    if (![self allowed]) { _link->stop(ur::noCapture); return; }
    SCContentFilter *filter=nil;
    if (_authentication) {
        if (!CGDisplayIsActive(_display) || CGDisplayIsAsleep(_display)) {
            [self awaitLoginWindow];
            return;
        }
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
        if (!CGRectEqualToRect(source.frame,_desktopTarget.frame)) { _link->stop(ur::noCapture); return; }
        filter=[[SCContentFilter alloc] initWithDisplay:source excludingWindows:@[]];
        if (@available(macOS 15.2,*)) {
            if (filter.includedDisplays.count!=1 || filter.includedDisplays.firstObject.displayID!=_display) {
                _link->stop(ur::noCapture);
                return;
            }
        }
#endif
    }
#endif
#ifdef UR_SYSTEM_LOGIN_ONLY
    SCStreamConfiguration *config=[SCStreamConfiguration new];
#else
#ifdef UR_FLASH_LAB
    if (_link->trial && format.hdr) {
        _link->stop(ur::noCapture);
        return;
    }
    const bool hdr=format.hdr && !_authentication && !_link->trial;
#else
    const bool hdr=format.hdr && !_authentication;
#endif
    SCStreamConfiguration *config=nil;
    if (hdr) {
#if defined(__MAC_26_0)
        if (@available(macOS 26.0,*)) {
            config=[SCStreamConfiguration streamConfigurationWithPreset:
                SCStreamConfigurationPresetCaptureHDRRecordingPreservedSDRHDR10];
        } else
#endif
        if (@available(macOS 15.0,*)) {
            config=[SCStreamConfiguration new];
            config.pixelFormat=kCVPixelFormatType_420YpCbCr10BiPlanarVideoRange;
            config.colorSpaceName=kCGColorSpaceITUR_2100_PQ;
            config.colorMatrix=kCVImageBufferYCbCrMatrix_ITU_R_2020;
            config.captureDynamicRange=SCCaptureDynamicRangeHDRCanonicalDisplay;
        } else {
            _link->stop(ur::noCapture);
            return;
        }
        if (!config) {
            _link->stop(ur::noCapture);
            return;
        }
    } else {
        config=[SCStreamConfiguration new];
    }
#endif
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
    if (@available(macOS 14.2,*)) config.includeChildWindows=_authentication;
#ifdef UR_DESKTOP_AUDIO
    if (_audioEnabled && !_authentication) {
        config.capturesAudio=YES;
        config.excludesCurrentProcessAudio=YES;
        config.sampleRate=ur::audioSampleRate;
        config.channelCount=ur::audioChannels;
        if (@available(macOS 15.0,*)) config.captureMicrophone=NO;
    } else {
        config.capturesAudio=NO;
        if (@available(macOS 15.0,*)) config.captureMicrophone=NO;
    }
#else
    config.capturesAudio=NO;
#endif
    config.shouldBeOpaque=YES;
#ifdef UR_SYSTEM_LOGIN_ONLY
    config.pixelFormat=kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange;
    config.colorMatrix=kCGDisplayStreamYCbCrMatrix_ITU_R_709_2;
    config.colorSpaceName=kCGColorSpaceITUR_709;
#else
    if (!hdr) {
        config.pixelFormat=kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange;
        config.colorMatrix=kCGDisplayStreamYCbCrMatrix_ITU_R_709_2;
        config.colorSpaceName=kCGColorSpaceITUR_709;
    }
#endif
    config.queueDepth=5;
#ifdef UR_DESKTOP_LATEST_FRAME
    if (_link->freshness) config.queueDepth=4;
#endif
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
    [self installFilter:filter configuration:config];
}

- (void)installFilter:(SCContentFilter *)filter configuration:(SCStreamConfiguration *)config {
    _stream=[[SCStream alloc] initWithFilter:filter configuration:config delegate:self];
    NSError *error=nil;
    if (![_stream addStreamOutput:self type:SCStreamOutputTypeScreen sampleHandlerQueue:_queue error:&error]) {
        _link->stop(ur::noCapture);
        return;
    }
#ifdef UR_DESKTOP_AUDIO
    const bool wantAudio=config.capturesAudio && _audioEnabled && !_authentication;
    if (wantAudio) {
        if (!_audioQueue) {
            auto audioQos=dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL,QOS_CLASS_USER_INTERACTIVE,0);
            _audioQueue=dispatch_queue_create("local.uniremote.audio.capture",audioQos);
        }
        NSError *audioError=nil;
        if ([_stream addStreamOutput:self type:SCStreamOutputTypeAudio sampleHandlerQueue:_audioQueue error:&audioError]) {
            _audioActive.store(true,std::memory_order_release);
            _link->stats.setHostAudioActive(true);
        } else {
            // Fail-safe: audio output registration failed; retry once video-only
            // so capturesAudio=YES cannot also cause startCapture to fail (-3818).
            _audioActive.store(false,std::memory_order_release);
            _link->stats.setHostAudioActive(false);
            if (!_audioFallbackAttempted) {
                _audioFallbackAttempted=true;
                [_stream removeStreamOutput:self type:SCStreamOutputTypeScreen error:nil];
                _stream=nil;
                config.capturesAudio=NO;
                if (@available(macOS 15.0,*)) config.captureMicrophone=NO;
                [self installFilter:filter configuration:config];
                return;
            }
        }
    }
#endif
    auto link=_link;
    if (![self allowed]) return;
#ifdef UR_DESKTOP_AUDIO
    __weak URHost *weakSelf=self;
    SCStream *startedStream=_stream;
    [_stream startCaptureWithCompletionHandler:^(NSError *failure) {
        if (!failure) return;
        URHost *host=weakSelf;
        if (wantAudio && host && !host->_audioFallbackAttempted) {
            dispatch_async(host->_queue,^{
                if (!host->_link->alive() || host->_stream!=startedStream || host->_audioFallbackAttempted) return;
                host->_audioFallbackAttempted=true;
                host->_audioActive.store(false,std::memory_order_release);
                host->_link->stats.setHostAudioActive(false);
                [startedStream removeStreamOutput:host type:SCStreamOutputTypeAudio error:nil];
                [startedStream removeStreamOutput:host type:SCStreamOutputTypeScreen error:nil];
                host->_stream=nil;
                config.capturesAudio=NO;
                if (@available(macOS 15.0,*)) config.captureMicrophone=NO;
                [host installFilter:filter configuration:config];
            });
            return;
        }
        link->stop(ur::noCapture);
    }];
#else
    [_stream startCaptureWithCompletionHandler:^(NSError *failure) {
        if (failure) link->stop(ur::noCapture);
    }];
#endif
}
#endif

#ifdef UR_DESKTOP_AUDIO
- (void)handleAudioSample:(CMSampleBufferRef)sample {
    if (!_audioActive.load(std::memory_order_acquire) || !_link->alive()) return;
#ifdef UR_MAC_LOCKED_STREAM
    if (_link->lockedStream && !_link->lockedStream->ready()) return;
#endif
    if (![self allowedForWriter:NO]) return;
    if (!sample || !CMSampleBufferIsValid(sample) || !CMSampleBufferDataIsReady(sample)) return;
    const CMItemCount rawCount=CMSampleBufferGetNumSamples(sample);
    if (rawCount<=0 || rawCount>65536) return;
    const uint32_t rawFrames=static_cast<uint32_t>(rawCount);

    CMFormatDescriptionRef fmt=CMSampleBufferGetFormatDescription(sample);
    if (!fmt) return;
    const AudioStreamBasicDescription *asbd=CMAudioFormatDescriptionGetStreamBasicDescription(fmt);
    if (!asbd || asbd->mFormatID!=kAudioFormatLinearPCM || asbd->mChannelsPerFrame==0) return;
    if (!(asbd->mSampleRate>=8000.0 && asbd->mSampleRate<=384000.0)) return;

    const bool isFloat=(asbd->mFormatFlags&kAudioFormatFlagIsFloat)!=0 && asbd->mBitsPerChannel==32;
    const bool isInt16=!isFloat && (asbd->mFormatFlags&kAudioFormatFlagIsSignedInteger)!=0 && asbd->mBitsPerChannel==16;
    if (!isFloat && !isInt16) return;
    const bool isNonInterleaved=(asbd->mFormatFlags&kAudioFormatFlagIsNonInterleaved)!=0;
    const uint32_t channels=asbd->mChannelsPerFrame;

    // Stack-allocate up to 8 AudioBuffers, querying the exact required size first:
    // CoreMedia rejects oversized bufferListSize values with -12737.
    alignas(AudioBufferList) uint8_t ablStorage[offsetof(AudioBufferList,mBuffers)+sizeof(AudioBuffer)*8];
    size_t neededSize=0;
    const OSStatus sizeStatus=CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
        sample,&neededSize,nullptr,0,nullptr,nullptr,0,nullptr);
    if (sizeStatus!=noErr || neededSize<sizeof(AudioBufferList) || neededSize>sizeof(ablStorage)) return;

    auto *abl=reinterpret_cast<AudioBufferList *>(ablStorage);
    CMBlockBufferRef blockBuf=nullptr;
    const OSStatus status=CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
        sample,nullptr,abl,neededSize,nullptr,nullptr,
        kCMSampleBufferFlag_AudioBufferList_Assure16ByteAlignment,&blockBuf);
    struct BlockGuard {
        CMBlockBufferRef buf;
        ~BlockGuard() { if (buf) CFRelease(buf); }
    } blockGuard{blockBuf};
    if (status!=noErr || abl->mNumberBuffers==0) return;

    const float *fL=nullptr, *fR=nullptr, *fInter=nullptr;
    const int16_t *iL=nullptr, *iR=nullptr, *iInter=nullptr;
    if (isFloat && isNonInterleaved) {
        const size_t need=static_cast<size_t>(rawFrames)*sizeof(float);
        if (channels>=2 && abl->mNumberBuffers>=2) {
            if (!abl->mBuffers[0].mData || !abl->mBuffers[1].mData ||
                abl->mBuffers[0].mDataByteSize<need || abl->mBuffers[1].mDataByteSize<need) return;
            fL=static_cast<const float *>(abl->mBuffers[0].mData);
            fR=static_cast<const float *>(abl->mBuffers[1].mData);
        } else {
            if (!abl->mBuffers[0].mData || abl->mBuffers[0].mDataByteSize<need) return;
            fL=fR=static_cast<const float *>(abl->mBuffers[0].mData);
        }
    } else if (isFloat && !isNonInterleaved) {
        const size_t need=static_cast<size_t>(rawFrames)*channels*sizeof(float);
        if (!abl->mBuffers[0].mData || abl->mBuffers[0].mDataByteSize<need) return;
        fInter=static_cast<const float *>(abl->mBuffers[0].mData);
    } else if (isInt16 && isNonInterleaved) {
        const size_t need=static_cast<size_t>(rawFrames)*sizeof(int16_t);
        if (channels>=2 && abl->mNumberBuffers>=2) {
            if (!abl->mBuffers[0].mData || !abl->mBuffers[1].mData ||
                abl->mBuffers[0].mDataByteSize<need || abl->mBuffers[1].mDataByteSize<need) return;
            iL=static_cast<const int16_t *>(abl->mBuffers[0].mData);
            iR=static_cast<const int16_t *>(abl->mBuffers[1].mData);
        } else {
            if (!abl->mBuffers[0].mData || abl->mBuffers[0].mDataByteSize<need) return;
            iL=iR=static_cast<const int16_t *>(abl->mBuffers[0].mData);
        }
    } else {
        const size_t need=static_cast<size_t>(rawFrames)*channels*sizeof(int16_t);
        if (!abl->mBuffers[0].mData || abl->mBuffers[0].mDataByteSize<need) return;
        iInter=static_cast<const int16_t *>(abl->mBuffers[0].mData);
    }

    const uint64_t callbackNow=ur::nowUS();
    auto flushPacket=[&](uint64_t tailFrames48k) {
        const bool silent=(_audioAccumPeak<=1);
        bool sendNow=false;
        if (!silent) {
            _audioGated=false;
            _audioSilentPackets=0;
            sendNow=true;
        } else if (!_audioGated) {
            // 200 ms trailing silence holdover (20 x 10 ms packets) preserves
            // natural decay and ensures viewer drains on zeros (zero false underrun).
            if (++_audioSilentPackets<=20u) {
                sendNow=true;
            } else {
                _audioGated=true;
                _audioDiscontinuity=true;
            }
        }
        if (sendNow) {
            const uint64_t ageFrames=tailFrames48k+ur::audioFrameSamples;
            const uint64_t ageUs=std::min<uint64_t>(ageFrames*1000000ULL/ur::audioSampleRate,500000ULL);
            const uint64_t captureUs=(callbackNow>ageUs) ? (callbackNow-ageUs) : 1ULL;
            const uint64_t encodedUs=std::max(captureUs,ur::nowUS());
            ur::Packet pkt{};
            pkt.kind=ur::audio;
            pkt.seq=++_audioSeq;
            pkt.capture=captureUs ? captureUs : 1ULL;
            pkt.encoded=encodedUs;
            pkt.display=0;
            pkt.submit=0;
            pkt.input=0;
            pkt.sets[0]=ur::audioSampleRate;
            pkt.sets[1]=ur::audioChannels;
            pkt.sets[2]=ur::audioCodecPcm16|(_audioDiscontinuity ? ur::audioFlagDiscontinuity : 0u);
            pkt.size=ur::audioFrameBytes;
            const auto res=_link->sendAudio(pkt,_audioAccum.data());
            if (res==ur::AudioSendResult::sent) {
                _audioDiscontinuity=false;
                _link->stats.recordAudioSent();
            } else if (res==ur::AudioSendResult::dropped) {
                _audioDiscontinuity=true;
                _link->stats.recordAudioDropped();
            }
        }
        _audioAccumFrames=0;
        _audioAccumPeak=0;
    };

    auto pushStereo=[&](int16_t l,int16_t r,uint64_t tailFrames48k) {
        const uint32_t idx=_audioAccumFrames++;
        _audioAccum[static_cast<size_t>(idx)*2u]=l;
        _audioAccum[static_cast<size_t>(idx)*2u+1u]=r;
        const int32_t pk=std::max(absInt16(l),absInt16(r));
        if (pk>_audioAccumPeak) _audioAccumPeak=pk;
        if (_audioAccumFrames==ur::audioFrameSamples) {
            flushPacket(tailFrames48k);
        }
    };

    if (std::fabs(asbd->mSampleRate-static_cast<double>(ur::audioSampleRate))<=1.0) {
        _audioHasPrev=false;
        _audioResamplePhase=0.0;
        if (fL) {
            for (uint32_t i=0;i<rawFrames;++i) {
                pushStereo(floatSampleToInt16(fL[i]),floatSampleToInt16(fR[i]),rawFrames-1u-i);
            }
        } else if (fInter) {
            for (uint32_t i=0;i<rawFrames;++i) {
                const float l=fInter[static_cast<size_t>(i)*channels];
                const float r=channels>=2 ? fInter[static_cast<size_t>(i)*channels+1u] : l;
                pushStereo(floatSampleToInt16(l),floatSampleToInt16(r),rawFrames-1u-i);
            }
        } else if (iL) {
            for (uint32_t i=0;i<rawFrames;++i) {
                pushStereo(iL[i],iR[i],rawFrames-1u-i);
            }
        } else if (iInter) {
            for (uint32_t i=0;i<rawFrames;++i) {
                const int16_t l=iInter[static_cast<size_t>(i)*channels];
                const int16_t r=channels>=2 ? iInter[static_cast<size_t>(i)*channels+1u] : l;
                pushStereo(l,r,rawFrames-1u-i);
            }
        }
        return;
    }

    // Rare off-rate fallback (e.g. transient Bluetooth HFP 16 kHz / 44.1 kHz):
    // zero-allocation linear resampler to 48 kHz so viewer never pitch-shifts.
    const double ratio=asbd->mSampleRate/static_cast<double>(ur::audioSampleRate);
    constexpr float kInt16ToFloat=1.0f/32768.0f;
    auto readFloatFrame=[&](uint32_t i,float &fl,float &fr) noexcept {
        if (fL) { fl=fL[i]; fr=fR[i]; }
        else if (fInter) {
            fl=fInter[static_cast<size_t>(i)*channels];
            fr=channels>=2 ? fInter[static_cast<size_t>(i)*channels+1u] : fl;
        } else if (iL) {
            fl=static_cast<float>(iL[i])*kInt16ToFloat;
            fr=static_cast<float>(iR[i])*kInt16ToFloat;
        } else {
            fl=static_cast<float>(iInter[static_cast<size_t>(i)*channels])*kInt16ToFloat;
            fr=static_cast<float>(channels>=2 ? iInter[static_cast<size_t>(i)*channels+1u] : iInter[static_cast<size_t>(i)*channels])*kInt16ToFloat;
        }
    };

    for (uint32_t i=0;i<rawFrames;++i) {
        float curL=0.0f, curR=0.0f;
        readFloatFrame(i,curL,curR);
        if (!_audioHasPrev) {
            _audioPrevL=curL;
            _audioPrevR=curR;
            _audioHasPrev=true;
            _audioResamplePhase=0.0;
            continue;
        }
        const uint64_t rem48k=static_cast<uint64_t>(static_cast<double>(rawFrames-1u-i)/ratio);
        while (_audioResamplePhase<1.0) {
            const float t=static_cast<float>(_audioResamplePhase);
            const float outL=_audioPrevL*(1.0f-t)+curL*t;
            const float outR=_audioPrevR*(1.0f-t)+curR*t;
            pushStereo(floatSampleToInt16(outL),floatSampleToInt16(outR),rem48k);
            _audioResamplePhase+=ratio;
        }
        _audioResamplePhase-=1.0;
        _audioPrevL=curL;
        _audioPrevR=curR;
    }
}
#endif

- (void)stream:(SCStream*)stream didOutputSampleBuffer:(CMSampleBufferRef)sample ofType:(SCStreamOutputType)type {
#ifdef UR_LOGIN_NOTICE
    if (stream!=_stream || _notice.rebuilding()) return;
#endif
#ifdef UR_DESKTOP_AUDIO
    if (type==SCStreamOutputTypeAudio) {
        [self handleAudioSample:sample];
        return;
    }
#endif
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
    if (status==SCFrameStatusStopped || status==SCFrameStatusSuspended) {
#ifdef UR_MAC_LOCKED_STREAM
        // A temporary suspension while loginwindow disappears may precede
        // the console signal. Never ignore a stop or restart a revoked stream.
        if (status==SCFrameStatusSuspended && _link->lockedStream &&
            (_link->lockedStream->held() || [self holdLockedVideo])) return;
#endif
#ifdef UR_LOGIN_NOTICE
        if ([self allowed] && _notice.rebuilding()) return;
#endif
        _link->stop(ur::noCapture); return;
    }
    if (status!=SCFrameStatusComplete && !(_authentication && status==SCFrameStatusBlank)) return;
    // Lock/unlock can arrive between a capture callback and the AppKit
    // notification. Never let the previous screen mode cross that boundary.
    if (![self allowed]) return;
#ifdef UR_MAC_LOCKED_STREAM
    if (_link->lockedStream && _link->lockedStream->desktop() && !_link->lockedStream->ready() &&
        [attr[SCStreamFrameInfoDisplayTime] unsignedLongLongValue]<_desktopAfter) return;
#endif
#ifdef UR_LOGIN_NOTICE
    if (_notice.rebuilding()) return;
#endif
    auto image=status==SCFrameStatusComplete ? CMSampleBufferGetImageBuffer(sample) : nullptr;
#if !defined(UR_FIXTURE) && !defined(UR_WINDOW_FIXTURE)
    if (_authentication) {
        // A "complete" SCK frame can still be solid black. Neither that
        // frame nor an explicit Blank may enter CaptureSlot or the encoder.
        using Action=ur::LoginCaptureGuard::Action;
        const bool highResolution=
#ifdef UR_MAC_LOCKED_STREAM
            bool(_link->lockedStream);
#else
            false;
#endif
        const auto action=_loginCapture.observe(ur::loginDetail(image,highResolution));
        if (action!=Action::encode) {
#ifdef UR_MAC_LOCKED_STREAM
            if (action==Action::stop && [self holdLockedVideo]) return;
#endif
            if (action==Action::stop) _link->stop(ur::blankLogin);
            if (action==Action::startDeadline) {
                // A static surface can send one blank followed only by idle.
                // No capture, frame or sample is retained by the timer.
                __weak URHost *weakSelf=self;
                dispatch_after(dispatch_time(DISPATCH_TIME_NOW,3*NSEC_PER_SEC),_queue,^{
                    URHost *host=weakSelf;
                    if (host && host->_link->alive() && host->_loginCapture.expire())
                        host->_link->stop(ur::blankLogin);
                });
            }
            return;
        }
    }
#endif
#ifdef UR_WINDOW_DIAGNOSTIC
    NSNumber *ticks=attr[SCStreamFrameInfoDisplayTime];
    const uint64_t display=[ticks isKindOfClass:NSNumber.class] ? displayUS(ticks.unsignedLongLongValue) : 0;
    fixtureCadence.record(Status::complete,callback,display,image!=nullptr);
    if (image) [self capture:image time:display];
#else
    if (image) [self capture:image time:displayUS([attr[SCStreamFrameInfoDisplayTime] unsignedLongLongValue])];
#endif
}
- (void)stream:(SCStream*)stream didStopWithError:(NSError*)error {
#ifdef UR_LOGIN_NOTICE
    // A user or system stop is authoritative even during filter replacement.
    if (captureRevoked(error)) { _link->stop(ur::noCapture); return; }
    dispatch_async(_queue,^{
        if (stream!=self->_stream || !self->_link->alive()) return;
        if ([self allowed] && self->_notice.rebuilding()) return;
        self->_link->stop(ur::noCapture);
    });
#else
    _link->stop(ur::noCapture);
#endif
}

- (void)capture:(CVPixelBufferRef)image time:(uint64_t)display {
    const auto now=ur::nowUS();
    if (!_link->alive()) return;
    _displayTime=display<=now ? display : 0;
    _arrival=now;
    ++_sourceID;
    _pacer.observed(now);
#ifdef UR_FLASH_LAB
    if (auto trial=_link->trial.get()) {
        trial->stats.count("captured");
        if (_latest.pending()) trial->stats.count("replaced");
        if (_displayTime) trial->stats.sample("captureMs",(now-_displayTime)/1000.0);
    }
#endif
    const auto previous=_sourceWait.replace(_latest.pending());
    _link->stats.capture(_displayTime,now,previous.skipped,previous.coalesced,previous.cause);
    _latest.replace(image,previous.coalesced);
    [self pump];
}
- (void)dropped:(uint64_t)index {
    if (!_encoder || !_link->alive()) return;
#ifdef UR_FLASH_LAB
    if (_link->trial) {
        _link->trial->stats.count("codecDropped");
        _patches.expire(index);
    }
#endif
    const auto result=_latest.drop(index);
    if (result==ur::CaptureSlot::Drop::retry) {
        _encoder->sync();
        [self pump];
    } else {
        // A retry is still the same capture. Count only an unrecoverable
        // asynchronous codec drop, even if another slot is now blocked.
        _link->stats.skip(ur::SkipCause::codec);
        if (result==ur::CaptureSlot::Drop::exhausted) _link->stop(ur::noEncoder);
    }
}
#ifdef UR_DESKTOP_RECOVERY_HOST
// One weak timer per active stream, never one block or one retained image
// per frame. A newer capture replaces the same slot and its original deadline.
- (void)armStillLease {
    if (_leaseArmed || !_latest.get() || _latest.pending()) return;
    const auto remaining=ur::StillSource::remaining(_arrival,ur::nowUS());
    if (!remaining || !_link->alive()) {
#ifdef UR_FLASH_LAB
        if (_link->trial) _patches.expire(_latest.index());
#endif
        _latest.complete(_latest.index()); return;
    }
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

#ifdef UR_DESKTOP_KEEPALIVE
- (BOOL)keepaliveEnabled {
    if (_authentication || !_encoder || !_link->format.hevc) return NO;
#ifdef UR_FLASH_LAB
    if (_link->trial) return NO;
#endif
    return YES;
}
#endif

- (void)handleStillHeartbeat:(const ur::Packet&)pulse {
    if (_authentication || !_link->alive()) return;
    const auto index=_latest.get() && !_latest.pending() ? _latest.index() : 0;
    const auto now=ur::nowUS();
#ifdef UR_DESKTOP_KEEPALIVE
    if ([self keepaliveEnabled] && _encoder->isIdle() && _encoder->needsKeepalive(now))
        _encoder->recycleSession();
#endif
    const auto action=_still.heartbeat(pulse,_encoded.load(),_acked.load(),index,_arrival,now);
    if (action==ur::StillSource::Action::release) {
#ifdef UR_FLASH_LAB
        _patches.expire(index);
#endif
        _latest.complete(index);
        return;
    }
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
#ifdef UR_FLASH_LAB
    _patches.expire(index);
#endif
    if (!image || ![self mayRefresh] || !ur::StillSource::remaining(_arrival,ur::nowUS())) return;
    _refreshAttempt=_latest.index();
    _encoder->sync();
    if (!_encoder->encode(image.get(),_latest.index(),_displayTime,_arrival,0)) {
        _link->stats.skip();
        if (_encoder->failed()) _link->stop(ur::noEncoder);
        return;
    }
#ifdef UR_DESKTOP_LATEST_FRAME
    if (_link->freshness) _link->freshness->accepted();
#endif
#ifdef UR_FLASH_LAB
    if (auto trial=_link->trial.get()) trial->stats.count("stillRepairs");
#endif
}
#endif

#ifdef UR_FLASH_LAB
// One weak timer bounds the independent patch reference even when a peer
// has already released the still-frame slot or did not negotiate repairs.
- (void)armPatchLease {
    if (_patchLeaseArmed) return;
    const uint64_t delay=_patches.reap(ur::nowUS());
    if (!delay) return;
    _patchLeaseArmed=true;
    __weak URHost *weakSelf=self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW,delay*1000),_queue,^{
        URHost *host=weakSelf;
        if (!host) return;
        host->_patchLeaseArmed=false;
        [host armPatchLease];
    });
}
#endif

- (void)pump {
    if (!_encoder || !_link->alive()) return;
#ifdef UR_LOGIN_NOTICE
    if (_notice.rebuilding()) return;
#endif
#ifdef UR_MAC_LOCKED_STREAM
    if (_link->lockedStream && _link->lockedStream->held()) return;
#endif
    if (_encoder->failed()) { _link->stop(ur::noEncoder); return; }
    // Legacy and authentication sessions release the source as soon as the
    // encoder completes. An opted-in desktop retains just the newest slot.
#ifdef UR_DESKTOP_RECOVERY_HOST
    if (_still.active()) {
        if (!_leaseArmed) [self armStillLease];
    } else
#endif
    _latest.complete(_lastOutput.load());
    if (!_latest.pending()) {
#ifdef UR_DESKTOP_KEEPALIVE
        if ([self keepaliveEnabled] && _encoder->isIdle() &&
            _encoder->encodedInSession() && _encoder->needsKeepalive(ur::nowUS()))
            _encoder->recycleSession();
#endif
        return;
    }
    const uint64_t tick=ur::nowUS();
    const auto delay=_pacer.delayUS(tick);
    _sourceWait.beginAttempt(delay!=0);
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
    const auto acknowledged=_acked.load();
#ifdef UR_LOGIN_NOTICE
    // Reserve credit for encoder callbacks until the serial writer either
    // discards their old source or assigns the next gapless wire sequence.
    const auto queued=_queuedVideo.load();
    const auto encoded=_encoded.load()+queued;
#elif defined(UR_MAC_LOCKED_STREAM)
    const auto queued=_link->lockedStream ? _link->lockedStream->queued.load() : 0;
    const auto encoded=_encoded.load()+queued;
#else
    const auto encoded=_encoded.load();
#endif
    bool baseAllowed=encoded-acknowledged<bound;
#ifdef UR_DESKTOP_BYTE_CREDIT
    if (_byteCredit) baseAllowed=_byteCredit->admit(tick);
#ifdef UR_MAC_LOCKED_STREAM
    if (queued>=bound) baseAllowed=false;
#endif
#endif
    bool allowed=baseAllowed;
#ifdef UR_FLASH_LAB
    auto trial=_link->trial.get();
#endif
#ifdef UR_DESKTOP_LATEST_FRAME
    auto fresh=_link->freshness.get();
    if (fresh && (
#ifdef UR_DESKTOP_BYTE_CREDIT
        !_byteCredit || baseAllowed
#else
        true
#endif
    )) {
#ifdef UR_FLASH_LAB
        const auto before=fresh->stats();
#endif
        allowed=fresh->allow(_link->format.fps,tick,_sourceID,_arrival,encoded,acknowledged,_encoder->drops());
#ifdef UR_FLASH_LAB
        if (trial) {
            const auto after=fresh->stats();
            if (after.blocked>before.blocked) trial->stats.count("creditBlockedCandidates");
            if (after.replaced>before.replaced) trial->stats.count("creditReplaced");
            if (after.extraBlocked>before.extraBlocked) trial->stats.count("extraBlocked");
            if (after.vtBlocked>before.vtBlocked) trial->stats.count("vtBlocked");
            if (after.pressureEntries>before.pressureEntries) trial->stats.count("pressureEntries");
            if (after.staleReplaced>before.staleReplaced) trial->stats.count("staleReplaced");
        }
#endif
        // Revisit the final candidate when the extra restriction expires,
        // even if no capture, ACK or heartbeat arrives in the meantime.
        if (!allowed && baseAllowed && !_tailWake) {
            const auto wait=ur::flash::Freshness::tailDelayUS(_link->format.fps,tick,_arrival);
            if (wait) {
                _tailWake=true;
                __weak URHost *weakSelf=self;
                dispatch_after(dispatch_time(DISPATCH_TIME_NOW,wait*1000),_queue,^{
                    URHost *host=weakSelf;
                    if (!host) return;
                    host->_tailWake=false;
                    [host pump];
                });
            }
        }
    }
#endif
    if (!allowed) {
        // Use the snapshot that made the admission decision. An ACK can
        // arrive on the feedback thread before this candidate is replaced.
        _sourceWait.blocked(!baseAllowed ? ur::SkipCause::credit : ur::SkipCause::latest);
#ifdef UR_ADMISSION_ACTIVE
        if (_admissionTimer) _encoder->creditBlocked();
#endif
        return;
    }
    bool direct=false;
#ifdef UR_FLASH_LAB
    if (trial && trial->patches() && encoded==acknowledged) {
        ur::Frame frame;
        frame.index=_latest.index();frame.display=_displayTime;frame.capture=_arrival;
        if (_patches.prepare(*trial,frame,_latest.get(),encoded,_link->format.fps)) {
            // No outstanding HEVC output may race this insertion. Both
            // peers leave their VT references alone, modifying only the
            // separate receiver canvas. The next HEVC frame replaces it.
            if (![self allowed] || _encoded.load()!=encoded || trial->decoded.load()!=encoded) return;
            frame.isPatch=true;
            [self writeFrame:std::move(frame)];
            direct=true;
        }
    }
#endif
#ifdef UR_DESKTOP_KEEPALIVE
    if (!direct && [self keepaliveEnabled] && _encoder->needsKeepalive(tick)) {
        if (_encoder->waitUntilIdle()) {
            _encoder->recycleSession();
        } else {
            _sourceWait.blocked(ur::SkipCause::encoder);
            return;
        }
    }
#endif
    if (direct || _encoder->encode(_latest.get(),_latest.index(),_displayTime,_arrival,_arrival+1000000/_link->format.fps)) {
#ifdef UR_DESKTOP_LATEST_FRAME
        if (fresh) {
#ifdef UR_FLASH_LAB
            const auto before=fresh->stats().tailAllowed;
#endif
            fresh->accepted();
#ifdef UR_FLASH_LAB
            if (trial && fresh->stats().tailAllowed>before) trial->stats.count("tailAllowed");
#endif
        }
#endif
#ifdef UR_FLASH_LAB
        if (trial) {
            trial->stats.sample("unacked",double(encoded-acknowledged));
            if (trial->patches()) {
                _patches.submitted(_latest.get(),_latest.index(),_arrival+ur::stillLeaseUS);
                [self armPatchLease];
            }
        }
#endif
        _latest.accept();
        _pacer.accepted(tick);
#ifdef UR_DESKTOP_RECOVERY_HOST
        if (_still.active() && !_leaseArmed) [self armStillLease];
#endif
#ifdef UR_ADMISSION_ACTIVE
    } else if (const auto at=_encoder->admissionDeadline()) {
        _sourceWait.blocked(ur::SkipCause::admission);
        // A newer source can still call pump immediately. An early, stale
        // or displaced wake always rechecks the live candidate and credit.
        const auto now=ur::nowUS();
        dispatch_source_set_timer(_admissionTimer,dispatch_time(DISPATCH_TIME_NOW,
            at>now ? int64_t(at-now)*1000 : 0),DISPATCH_TIME_FOREVER,0);
#endif
#ifdef UR_ENCODER_WAKE_ACTIVE
    } else if (_encoder->waitingOnCapacity()) {
        _sourceWait.blocked(ur::SkipCause::encoder);
        // Only capacity waits replace the 1 ms retry. A delayed wake comes
        // back through the normal pacing, credit, liveness and error checks.
        return;
#endif
    } else {
        // The non-wake path uses a bounded semaphore wait. With a valid
        // pending slot, a live encoder and no admission deferral, a busy
        // semaphore is its only nonfatal refusal, even on a queued retry.
        if (!_encoder->failed()) _sourceWait.blocked(ur::SkipCause::encoder);
        if (_retry) return;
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
#ifdef UR_LOGIN_NOTICE
    ++_queuedVideo;
#elif defined(UR_MAC_LOCKED_STREAM)
    if (link->lockedStream) ++link->lockedStream->queued;
    else p.seq=++_encoded;
#else
    p.seq=++_encoded;
#endif
    // SCStream's display timestamp can refer to a *future* refresh. Pair
    // input with the same host callback boundary used for frame age.
    p.input=link->stats.afterInput(data->capture);
    p.display=data->display; p.capture=data->capture;
    p.submit=data->submit; p.encoded=data->encoded;
    memcpy(p.sets,data->sets,sizeof p.sets);
    p.size=(uint32_t)data->bytes.size();
#ifdef UR_FLASH_LAB
    if (auto trial=link->trial.get()) {
        if (data->isPatch) {
            if (!trial->patches() || p.seq<2 || trial->decoded.load()!=p.seq-1) {
                link->stop(ur::badMessage);return;
            }
            p.kind=ur::patch;
            p.sets[0]=uint32_t(p.seq-1);p.sets[1]=uint32_t((p.seq-1)>>32);
            trial->stats.count("patches");trial->stats.count("patchBytes",p.size);
        } else {
            trial->stats.count("hevc");
            trial->stats.sample("hevcMs",(p.encoded-p.submit)/1000.0);
            if (p.sets[0]) trial->stats.count("keyframes");
            if (trial->patches()) {
                const auto elapsed=p.encoded-p.submit;
                const auto bytes=p.size;
                dispatch_async(_queue,^{self->_patches.estimateCodec(elapsed,bytes);});
            }
        }
        trial->stats.sample("admissionMs",(p.submit-p.capture)/1000.0);
        trial->published=p.seq;
    }
#endif
    if (!_authentication && p.seq) _confirm.remember(p.seq,p.encoded,p.size,data->index);
#ifdef UR_DESKTOP_BYTE_CREDIT
    if (_byteCredit && p.seq) _byteCredit->record(p.seq,ur::nowUS(),sizeof(p)+p.size);
#endif
#ifdef UR_DESKTOP_RECOVERY_HOST
    const bool refresh=_refreshAttempt.load()==data->index;
#else
    const bool refresh=false;
#endif
    dispatch_async(_writer,^{
        if (![self allowedForWriter:refresh]) {
#ifdef UR_MAC_LOCKED_STREAM
            if (link->lockedStream) --link->lockedStream->queued;
#endif
            return;
        }
#ifdef UR_LOGIN_NOTICE
        auto packet=p;
        packet.seq=self->_encoded.load()+1;
        using Frame=ur::login::NoticeTransition::Frame;
        const auto decision=self->_notice.frame(data->index,packet.sets[0]!=0,packet.seq);
        if (decision!=Frame::send) {
            --self->_queuedVideo;
            if (decision==Frame::invalid) link->stop(ur::noEncoder);
            else dispatch_async(self->_queue,^{ [self pump]; });
            return;
        }
        self->_encoded=packet.seq;
        --self->_queuedVideo;
#elif defined(UR_MAC_LOCKED_STREAM)
        auto packet=p;
        if (auto gate=link->lockedStream.get()) {
            using Decision=ur::LockedStream::Decision;
            const auto result=gate->reserve(data->index,p.sets[0]!=0,packet.seq);
            if (result!=Decision::send) {
                --gate->queued;
                if (result==Decision::invalid) link->stop(ur::noEncoder);
                else dispatch_async(self->_queue,^{ [self pump]; });
                return;
            }
            self->_encoded=packet.seq;
            --gate->queued;
            if (gate->desktopFrame(packet.seq))
                self->_confirm.remember(packet.seq,p.encoded,p.size,data->index);
            if (self->_byteCredit) self->_byteCredit->record(packet.seq,ur::nowUS(),sizeof(p)+p.size);
        }
#else
        const auto& packet=p;
#endif
#ifdef UR_DESKTOP_RECOVERY_HOST
        if (refresh) {
            if (![self mayRefresh]) return;
            if (!p.sets[0]) { link->stop(ur::noEncoder); return; }
            if (!ur::StillSource::remaining(p.capture,ur::nowUS())) { link->stop(ur::stalled); return; }
        }
#endif
        if (link->send(packet,data->bytes.data())) {
#ifdef UR_FLASH_LAB
            if (auto trial=link->trial.get()) {
                trial->stats.count("sent");
                trial->stats.count("bytes",sizeof(p)+p.size);
                trial->stats.sample("writeMs",(ur::nowUS()-p.encoded)/1000.0);
            }
#endif
            link->stats.sent(packet,ur::nowUS());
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
#ifdef UR_FLASH_LAB
        if (p.kind==ur::canvasReady && _link->trial && _link->trial->patches() &&
            p.seq && p.seq<=_acked && !p.display && !p.capture && !p.submit && !p.encoded && !p.input) {
            if (p.seq>_link->trial->decoded.load()) _link->trial->decoded=p.seq;
            continue;
        }
#endif
        if (p.kind==ur::ack && p.seq>_acked && p.seq<=_encoded) {
            blocked=0;
#ifdef UR_DESKTOP_BYTE_CREDIT
            if (_byteCredit) _byteCredit->acknowledged(p.seq,now);
#endif
            const auto stamp=_authentication ? std::optional<ur::ConfirmClock::Entry>{} : _confirm.take(p.seq,now);
            _acked=p.seq;
#ifdef UR_MAC_LOCKED_STREAM
            if (_link->lockedStream) _link->lockedStream->ready(p.seq);
#endif
            if (stamp) _link->stats.acknowledged(stamp->encoded,now);
            dispatch_async(_queue,^{
#ifdef UR_DESKTOP_LATEST_FRAME
                if (stamp && self->_link->freshness) self->_link->freshness->ack(now,now-stamp->encoded);
#endif
#ifdef UR_FLASH_LAB
                if (stamp && self->_link->trial) {
                    auto trial=self->_link->trial.get();
                    trial->stats.sample("ackMs",(now-stamp->encoded)/1000.0);
                    if (trial->patches()) {
                        self->_patches.acknowledge(stamp->seq,stamp->source);
                        self->_patches.estimateDelivery(now-stamp->encoded,stamp->bytes);
                    }
                }
#endif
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
#ifdef UR_DIRECT_TLS
            if (link->isDirectTls()) link->send(reply);
            else
#endif
            dispatch_async(_writer,^{ link->send(reply); });
        } else { _link->stop(ur::badMessage); return; }
    }
}

- (void)stop {
#ifdef UR_DESKTOP_AUDIO
    _audioActive.store(false,std::memory_order_release);
    _link->stats.setHostAudioActive(false);
#endif
#ifdef UR_DESKTOP_ALLOWED_CACHE
    _allowedEpoch.store(0,std::memory_order_release);
#endif
    _link->stop();
    dispatch_async(_queue,^{
#ifdef UR_WINDOW_PREVIEW
        if (self->_windowGuard) dispatch_source_cancel(self->_windowGuard);
        self->_windowGuard=nil;
#endif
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
#ifdef UR_DESKTOP_AUDIO
            if (self->_audioEnabled) [stream removeStreamOutput:self type:SCStreamOutputTypeAudio error:nil];
#endif
            [stream removeStreamOutput:self type:SCStreamOutputTypeScreen error:nil];
            [stream stopCaptureWithCompletionHandler:^(NSError *error){}];
        }
#endif
#ifdef UR_DESKTOP_RECOVERY_HOST
        self->_deferredPulse={};
#endif
        self->_latest={};
#ifdef UR_FLASH_LAB
        self->_patches.clear();
#endif
        self->_encoder.reset();
    });
}
@end
