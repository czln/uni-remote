#import "Probe.h"
#import <stdatomic.h>
#include <errno.h>
#include <unistd.h>
#include <poll.h>

static BOOL writeAll(int fd,const void *data,size_t length) {
    const uint8_t *ptr=data;
    while (length) {
        ssize_t n=write(fd,ptr,length);
        if (n>0) {ptr+=n;length-=n;continue;}
        if (n<0 && errno==EINTR) continue;
        if (n<0 && errno==EAGAIN) {
            struct pollfd p={fd,POLLOUT,0};
            if (poll(&p,1,150)>0 && (p.revents&POLLOUT))continue;
        }
        return NO;
    }
    return YES;
}

static BOOL payload(int fd,URHeader h,CMSampleBufferRef sample) {
    CMBlockBufferRef data=CMSampleBufferGetDataBuffer(sample);
    CMVideoFormatDescriptionRef desc=CMSampleBufferGetFormatDescription(sample);
    const uint8_t *sps=NULL,*pps=NULL;
    size_t sn=0,pn=0;
    int nalBytes=0;
    if (!data || !desc ||
        CMVideoFormatDescriptionGetH264ParameterSetAtIndex(desc,0,&sps,&sn,NULL,&nalBytes) ||
        CMVideoFormatDescriptionGetH264ParameterSetAtIndex(desc,1,&pps,&pn,NULL,NULL) ||
        !sn || sn>4096 || !pn || pn>4096 || nalBytes!=4) return NO;
    size_t total=CMBlockBufferGetDataLength(data);
    if (!total || total>UR_MAX_PAYLOAD)return NO;
    h.spsSize=(uint32_t)sn;h.ppsSize=(uint32_t)pn;h.payloadSize=(uint32_t)total;
    if (!writeAll(fd,&h,sizeof h) || !writeAll(fd,sps,sn) || !writeAll(fd,pps,pn))return NO;
    size_t off=0;
    while(off<total) {
        size_t n=0;char *bytes=NULL;
        if(CMBlockBufferGetDataPointer(data,off,&n,NULL,&bytes) || !n || !writeAll(fd,bytes,n))return NO;
        off+=n;
    }
    return YES;
}

static double percentile(NSArray<NSNumber*> *values,double q) {
    if(!values.count)return -1;
    NSArray<NSNumber*> *ordered=[values sortedArrayUsingSelector:@selector(compare:)];
    return ordered[(NSUInteger)ceil(q*ordered.count)-1].doubleValue/1000.;
}

@implementation URProducer {
    VTCompressionSessionRef _session;
    int _width,_height,_fps,_fd;
    BOOL _synthetic, _verified;
    _Atomic(int) _pending;
    _Atomic(bool) _invalid;
    uint32_t _input,_skipped,_dropped,_output;
    uint64_t _bytes,_start,_last,_firstOutput,_firstBytes;
    NSMutableArray<NSNumber*> *_durations;
    NSMutableArray<NSNumber*> *_capture;
}

- (BOOL)failed { return atomic_load(&_invalid); }

- (instancetype)initWithWidth:(int)width height:(int)height fps:(int)fps
                   bitrateMbps:(int)mbps lowDelay:(BOOL)low synthetic:(BOOL)synthetic pipe:(int)fd {
    if (!(self=[super init]))return nil;
    _width=width;_height=height;_fps=fps;_fd=fd;_synthetic=synthetic;
    _durations=[NSMutableArray array];_capture=[NSMutableArray array];
    NSDictionary *spec=@{(__bridge id)kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder:@YES,
                         (__bridge id)kVTVideoEncoderSpecification_EnableLowLatencyRateControl:@(low)};
    NSDictionary *attributes=@{(__bridge id)kCVPixelBufferPixelFormatTypeKey:@(kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange),
                               (__bridge id)kCVPixelBufferIOSurfacePropertiesKey:@{}};
    OSStatus err=VTCompressionSessionCreate(kCFAllocatorDefault,width,height,kCMVideoCodecType_H264,
        (__bridge CFDictionaryRef)spec,(__bridge CFDictionaryRef)attributes,NULL,NULL,NULL,&_session);
    if(err){fprintf(stderr,"Encoder creation failed %d\n",(int)err);return nil;}
    NSDictionary *options=@{(__bridge id)kVTCompressionPropertyKey_RealTime:@YES,
                            (__bridge id)kVTCompressionPropertyKey_ExpectedFrameRate:@(fps),
                            (__bridge id)kVTCompressionPropertyKey_AverageBitRate:@(mbps*1000000),
                            (__bridge id)kVTCompressionPropertyKey_AllowFrameReordering:@NO,
                            (__bridge id)kVTCompressionPropertyKey_MaxKeyFrameInterval:@(fps*2)};
    for(id key in options) {
        err=VTSessionSetProperty(_session,(__bridge CFStringRef)key,(__bridge CFTypeRef)options[key]);
        if(err){fprintf(stderr,"Setting %s failed %d\n",[(NSString *)key UTF8String],(int)err);return nil;}
    }
    if(low) {
        err=VTSessionSetProperty(_session,kVTCompressionPropertyKey_PrioritizeEncodingSpeedOverQuality,kCFBooleanTrue);
        if(err)fprintf(stderr,"Encoder speed hint unavailable %d\n",(int)err);
    }
    err=VTCompressionSessionPrepareToEncodeFrames(_session);
    CFTypeRef hw=NULL;
    OSStatus status=VTSessionCopyProperty(_session,kVTCompressionPropertyKey_UsingHardwareAcceleratedVideoEncoder,NULL,&hw);
    BOOL hardware=hw && [(__bridge NSNumber*)hw boolValue];
    CFTypeRef name=NULL;
    VTSessionCopyProperty(_session,kVTCompressionPropertyKey_EncoderID,NULL,&name);
    NSString *selected=CFBridgingRelease(name);
    fprintf(stderr,"EncoderID=%s, hardware query %d, result=%s\n",selected.UTF8String,(int)status,
        hw?[[(__bridge id)hw description] UTF8String]:"none");
    if(!hardware && selected) {
        CFArrayRef entries=NULL;
        if(!VTCopyVideoEncoderList(NULL,&entries) && entries) {
            for(NSDictionary *item in (__bridge NSArray*)entries){
                if ([selected isEqual:item[(__bridge id)kVTVideoEncoderList_EncoderID]])
                    hardware=[item[(__bridge id)kVTVideoEncoderList_IsHardwareAccelerated] boolValue];
            }
            CFRelease(entries);
        }
    }
    if(hw)CFRelease(hw);
    if(err || (!hardware && status==noErr)) {fprintf(stderr,"Encoder unavailable: %d\n",(int)err);return nil;}
    _verified=hardware;
    fprintf(stderr,"H264 hardwareRequired=1 verified=%d lowDelay=%d %dx%d@%d %dMbps synthetic=%d\n",hardware,low,width,height,fps,mbps,synthetic);
    return self;
}

- (void)submit:(CVPixelBufferRef)image displayUS:(uint64_t)displayUS capturedUS:(uint64_t)capturedUS {
    if (!_session || self.failed || !image)return;
    if(CVPixelBufferGetWidth(image)!=(size_t)_width || CVPixelBufferGetHeight(image)!=(size_t)_height ||
       CVPixelBufferGetPixelFormatType(image)!=kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange){
        fprintf(stderr,"Unexpected source format %zux%zu (%u)\n",CVPixelBufferGetWidth(image),CVPixelBufferGetHeight(image),(unsigned)CVPixelBufferGetPixelFormatType(image));
        atomic_store(&_invalid,true);return;
    }
    if(!_start)_start=capturedUS;
    const uint32_t index=++_input;
    // Do not queue unbounded raw frames if the encoder or receiver is slow.
    if(atomic_load(&_pending)>=3){_skipped++;return;}
    atomic_fetch_add(&_pending,1);
    URHeader header={UR_MAGIC,index,_width,_height,0,0,0,_synthetic?1u:0u,displayUS,capturedUS,usNow(),0};
    CMTime pts=CMTimeMake((int64_t)(capturedUS-_start),1000000);
    OSStatus err=VTCompressionSessionEncodeFrameWithOutputHandler(_session,image,pts,CMTimeMake(1,_fps),NULL,NULL,
        ^(OSStatus result, VTEncodeInfoFlags flags,CMSampleBufferRef sample) {
            const uint64_t done=usNow();
            @autoreleasepool {
                URHeader h=header;
                h.encodedUS=done;
                if(result || !sample || (flags&kVTEncodeInfo_FrameDropped)){
                    self->_dropped++;
                    if(result)fprintf(stderr,"Encoder callback %d\n",(int)result);
                } else {
                    const size_t bytes=CMSampleBufferGetTotalSampleSize(sample);
                    if(!self->_output){self->_firstOutput=done;self->_firstBytes=bytes;}
                    self->_output++;self->_last=done;
                    self->_bytes+=bytes;
                    [self->_durations addObject:@(done-h.submitUS)];
                    if(h.displayUS && h.capturedUS>=h.displayUS)[self->_capture addObject:@(h.capturedUS-h.displayUS)];
                    if(self->_fd>=0 && !self.failed && !payload(self->_fd,h,sample))atomic_store(&self->_invalid,true);
                }
                atomic_fetch_sub(&self->_pending,1);
            }
        });
    if(err) {
        atomic_fetch_sub(&_pending,1);atomic_store(&_invalid,true);
        fprintf(stderr,"Encode frame %d\n",(int)err);
    }
}

- (void)generateForSeconds:(int)seconds {
    CVPixelBufferPoolRef pool=VTCompressionSessionGetPixelBufferPool(_session);
    if (!pool){atomic_store(&_invalid,true);return;}
    const uint64_t start=usNow();
    const int frames=seconds*_fps;
    for(int i=0;i<frames && !self.failed;i++) {
        @autoreleasepool {
            uint64_t due=start+(uint64_t)i*1000000/_fps;
            uint64_t now=usNow();
            if(now<due)usleep((useconds_t)(due-now));
            CVPixelBufferRef image=NULL;
            if(CVPixelBufferPoolCreatePixelBuffer(NULL,pool,&image)) {atomic_store(&_invalid,true);return;}
            CVPixelBufferLockBaseAddress(image,0);
            uint8_t *y=CVPixelBufferGetBaseAddressOfPlane(image,0);
            size_t stride=CVPixelBufferGetBytesPerRowOfPlane(image,0);
            // Moving high-contrast lines, fine detail and a sliding vertical bar.
            for(int row=0;row<_height;row++) {
                const int ry=(row+i*5)%68;
                memset(y+row*stride,ry<2?166:(ry<34?42:55),_width);
                if(ry%34>9 && ry%34<25) {
                    for(int col=20;col<_width-50;col+=80)memset(y+row*stride+col,188,48);
                }
                memset(y+row*stride+(i*19)%(_width-32),226,32);
            }
            memset(CVPixelBufferGetBaseAddressOfPlane(image,1),128,
                   CVPixelBufferGetBytesPerRowOfPlane(image,1)*CVPixelBufferGetHeightOfPlane(image,1));
            CVPixelBufferUnlockBaseAddress(image,0);
            [self submit:image displayUS:0 capturedUS:usNow()];
            CVPixelBufferRelease(image);
        }
    }
}

- (void)finish {
    if(!_session)return;
    VTCompressionSessionCompleteFrames(_session,kCMTimeInvalid);
    VTCompressionSessionInvalidate(_session);
    CFRelease(_session);_session=NULL;
    // Use the same output-to-output interval for rate and byte counts.
    double elapsed=_last>_firstOutput?(_last-_firstOutput)/1e6:0;
    // Do not summarize only non-negative display offsets. Some display modes
    // report the upcoming refresh even when the capture is already available.
    NSArray<NSNumber *> *validCapture = _capture.count == _output ? _capture : nil;
    fprintf(stderr,"RESULT {\"width\":%d,\"height\":%d,\"target\":%d,\"input\":%u,\"output\":%u,\"skipped\":%u,\"dropped\":%u,\"fps\":%.2f,\"mbps\":%.2f,\"displayValidCount\":%lu,\"captureP50\":%.3f,\"captureP95\":%.3f,\"encodeP50\":%.3f,\"encodeP95\":%.3f,\"hardwareRequired\":true,\"hardwareReported\":%s,\"synthetic\":%s}\n",
        _width,_height,_fps,_input,_output,_skipped,_dropped,elapsed&&_output>1?(_output-1)/elapsed:0,
        elapsed?((_bytes-_firstBytes)*8/1e6)/elapsed:0,(unsigned long)_capture.count,
        percentile(validCapture,.50),percentile(validCapture,.95),
        percentile(_durations,.50),percentile(_durations,.95),_verified?"true":"null",_synthetic?"true":"false");
    if(!_output)atomic_store(&_invalid,true);
}

- (void)dealloc {
    if(_session){VTCompressionSessionInvalidate(_session);CFRelease(_session);}
}
@end
