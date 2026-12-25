// Local, one-shot observation. The only output is a fixed status code.
// No input, frame storage, networking, privilege changes or desktop fallback.
#include "MacWindow.h"
#include "../LoginVisibility.hpp"
#import <ScreenCaptureKit/SCScreenshotManager.h>

@interface URPreviewTrial : NSObject<SCStreamOutput,SCStreamDelegate>
- (void)begin:(preview::Strategy)strategy single:(BOOL)single;
- (void)end:(int)result;
- (int)pending;
- (void)inspect:(CMSampleBufferRef)sample;
@end

namespace {
// All mutable state, including the sample callbacks, is on the main queue.
URPreviewTrial *active;
int last=-17;
constexpr auto role=preview::Role::lockedAqua;
int failure(preview::Reason reason) {
    using R=preview::Reason;
    switch (reason) {
        case R::wrongSession: return -1;
        case R::noPermission: return -2;
        case R::missingInventory: return -3;
        case R::noOutput: return -4;
        case R::noWindow: return -5;
        case R::ambiguous: return -6;
        case R::candidate: return -7;
    }
}
uint64_t now() { return clock_gettime_nsec_np(CLOCK_MONOTONIC); }
int errorCode(NSError *error,int fallback) {
    return [error.domain isEqualToString:SCStreamErrorDomain] &&
        error.code<=-3801 && error.code>=-3821 ? int(error.code) : fallback;
}
}

@implementation URPreviewTrial {
    preview::Strategy _strategy;
    std::optional<preview::Source> _target;
    SCShareableContent *_inventory;
    SCStream *_stream;
    dispatch_source_t _timer;
    uint64_t _deadline;
    int _ending;
    bool _starting,_stopping,_flat,_blank,_idle,_overlap,_single,_callback;
}

- (int)pending {
    // Report a stalled start even if the system still owes us its callback.
    // Retain this slot until that stream has actually been stopped.
    return _ending==-27 ? -27 : 0;
}

- (void)publish:(int)result {
    if (active!=self) return;
    _stream=nil;
    _inventory=nil;
    _target.reset();
    last=result;
    active=nil;
}

- (void)stop {
    if (!_ending || _starting || _stopping || active!=self) return;
    if (!_stream) { [self publish:_ending];return; }
    _stopping=true;
    [_stream stopCaptureWithCompletionHandler:^(NSError *error){
        dispatch_async(dispatch_get_main_queue(),^{
            if (active!=self) return;
            [self->_stream removeStreamOutput:self type:SCStreamOutputTypeScreen error:nil];
            [self publish:error && self->_ending>0 ? errorCode(error,-15) : self->_ending];
        });
    }];
}

- (void)end:(int)result {
    if (active!=self || _ending) return;
    _ending=result;
    if (_timer) { dispatch_source_cancel(_timer);_timer=nil; }
    [self stop];
}

- (BOOL)current {
    if (active!=self || _ending) return NO;
    if (now()>=_deadline) {
        [self end:!_target ? -29 : _single ? -30 : _starting ? -27 :
                  _flat ? -10 : _blank ? -11 : _idle ? -12 : _callback ? -28 : -13];
        return NO;
    }
    if (_target) {
        const int state=preview::checkBoundWindow(*_target);
        if (state<=0) { [self end:state];return NO; }
        _overlap|=state==2;
    } else {
        const auto check=preview::observe(role,nil,_strategy);
        if (check.reason!=preview::Reason::missingInventory) {
            [self end:failure(check.reason)];return NO;
        }
    }
    return YES;
}

- (void)configure:(SCShareableContent *)inventory {
    if (![self current]) return;
    if (!inventory) { [self end:-3];return; }
    const auto result=preview::observe(role,inventory,_strategy);
    if (!result.source) { [self end:failure(result.reason)];return; }
    _inventory=inventory;
    _target=result.source;
    SCStreamConfiguration *config=nil;
    SCContentFilter *filter=preview::restrictedFilter(inventory,*_target,&config);
    if (![self current]) return;
    if (!filter || !config) { [self end:-7];return; }
    if (_single) {
        __weak URPreviewTrial *weakSelf=self;
        [SCScreenshotManager captureSampleBufferWithFilter:filter configuration:config
            completionHandler:^(CMSampleBufferRef sample,NSError *error) {
                // A borrowed buffer is only kept alive for this one callback.
                // The identity guard rejects cancelled and late completions.
                id held=(__bridge id)sample;
                const int failureCode=error ? errorCode(error,-31) : 0;
                dispatch_async(dispatch_get_main_queue(),^{
                    URPreviewTrial *trial=weakSelf;
                    if (!trial || active!=trial || ![trial current]) return;
                    if (failureCode) [trial end:failureCode];
                    else [trial inspect:(__bridge CMSampleBufferRef)held];
                });
            }];
        return;
    }
    SCStream *stream=[[SCStream alloc] initWithFilter:filter configuration:config delegate:self];
    if (![stream addStreamOutput:self type:SCStreamOutputTypeScreen
                      sampleHandlerQueue:dispatch_get_main_queue() error:nil]) {
        [self end:-8];return;
    }
    _stream=stream;
    _starting=true;
    [_stream startCaptureWithCompletionHandler:^(NSError *error){
        dispatch_async(dispatch_get_main_queue(),^{
            if (active!=self) return;
            if (!self->_ending && now()>=self->_deadline) [self end:-27];
            self->_starting=false;
            if (error) {
                [self->_stream removeStreamOutput:self type:SCStreamOutputTypeScreen error:nil];
                self->_stream=nil; // No running capture to stop on start failure.
                if (self->_ending) [self publish:self->_ending>0 ? errorCode(error,-9) : self->_ending];
                else [self end:errorCode(error,-9)];
                return;
            }
            if (self->_ending) [self stop];
            else [self current];
        });
    }];
}

- (void)begin:(preview::Strategy)strategy single:(BOOL)single {
    _strategy=strategy;
    _single=single;
    _deadline=now()+3*NSEC_PER_SEC;
    const auto check=preview::observe(role,nil,_strategy);
    if (check.reason!=preview::Reason::missingInventory) {
        [self end:failure(check.reason)];return;
    }
    __weak URPreviewTrial *weakSelf=self;
    _timer=dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER,0,0,dispatch_get_main_queue());
    dispatch_source_set_timer(_timer,DISPATCH_TIME_NOW,75*NSEC_PER_MSEC,5*NSEC_PER_MSEC);
    dispatch_source_set_event_handler(_timer,^{ [weakSelf current]; });
    dispatch_resume(_timer);
    [SCShareableContent getShareableContentExcludingDesktopWindows:NO onScreenWindowsOnly:YES
        completionHandler:^(SCShareableContent *content,NSError *error) {
            const int failureCode=error ? errorCode(error,-3) : 0;
            dispatch_async(dispatch_get_main_queue(),^{
                if (failureCode) [weakSelf end:failureCode];
                else [weakSelf configure:content];
            });
        }];
}

- (void)stream:(SCStream *)stream didOutputSampleBuffer:(CMSampleBufferRef)sample
        ofType:(SCStreamOutputType)type {
    if (stream!=_stream || type!=SCStreamOutputTypeScreen || ![self current]) return;
    _callback=true;
    [self inspect:sample];
}

- (void)inspect:(CMSampleBufferRef)sample {
    if (!sample || !CMSampleBufferIsValid(sample)) {
        if (_single) [self end:-32];
        return;
    }
    NSArray *attachments=(__bridge NSArray *)CMSampleBufferGetSampleAttachmentsArray(sample,false);
    NSNumber *status=attachments.firstObject[SCStreamFrameInfoStatus];
    const bool hasStatus=[status isKindOfClass:NSNumber.class];
    if (!hasStatus && !_single) return;
    if (hasStatus) switch (status.integerValue) {
        case SCFrameStatusComplete: break;
        case SCFrameStatusBlank: _blank=true;if (_single) [self end:-11];return;
        case SCFrameStatusStarted: case SCFrameStatusIdle: _idle=true;if (_single) [self end:-12];return;
        default: [self end:_single ? -34 : -15];return;
    }
    auto image=CMSampleBufferGetImageBuffer(sample);
    const auto size=preview::previewSize(_target->window.bounds);
    if (!image || !size || CVPixelBufferGetPlaneCount(image)!=2 ||
        CVPixelBufferGetWidth(image)!=size_t(size->width) ||
        CVPixelBufferGetHeight(image)!=size_t(size->height) ||
        CVPixelBufferGetPixelFormatType(image)!=kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange) {
        [self end:-19];return;
    }
    const bool detail=ur::loginDetail(image);
    if (![self current]) return;
    if (detail) [self end:(hasStatus ? 1 : 3)+int(_overlap)]; // Never evidence of a sign-in field.
    else if (_single) [self end:hasStatus ? -10 : -33];
    else _flat=true;
}

- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error {
    const int reason=errorCode(error,-15);
    dispatch_async(dispatch_get_main_queue(),^{ if (stream==self->_stream) [self end:reason]; });
}
- (void)streamDidBecomeInactive:(SCStream *)stream {
    dispatch_async(dispatch_get_main_queue(),^{ if (stream==self->_stream) [self end:-26]; });
}
@end

extern "C" __attribute__((visibility("default"))) int ur_preview_trial(int action) {
    @autoreleasepool {
        if (!NSThread.isMainThread) return -17;
        if (!action) return active ? [active pending] : last;
        if (action==3) { [active end:-16];return active ? 0 : last; }
        if (active || (action!=1 && action!=2 && action!=4 && action!=5)) return -17;
        if (@available(macOS 15.2,*)) {
            active=[URPreviewTrial new];
            [active begin:(action==1 || action==4) ? preview::Strategy::singleWindow : preview::Strategy::existingOutput
                   single:action>=4];
            return active ? 0 : last;
        }
        return -18;
    }
}
