#pragma once
#import <Foundation/Foundation.h>
#import <VideoToolbox/VideoToolbox.h>
#import <mach/mach_time.h>
#import <time.h>

// This is an arm64 Mac-to-Mac test stream, not an externally reachable service.
// Source pixels come from the generator or the app's own test window only.
#define UR_MAGIC 0x52555031u
#define UR_MAX_PAYLOAD (8*1024*1024)
typedef struct {
    uint32_t magic, index, width, height, spsSize, ppsSize, payloadSize, flags;
    uint64_t displayUS, capturedUS, submitUS, encodedUS;
} URHeader;
_Static_assert(sizeof(URHeader)==64, "Unexpected ABI");

static inline uint64_t usNow(void) {
    return clock_gettime_nsec_np(CLOCK_UPTIME_RAW)/1000;
}

static inline uint64_t ticksToUS(uint64_t ticks) {
    mach_timebase_info_data_t tb;
    mach_timebase_info(&tb);
    return (uint64_t)((double)ticks * tb.numer / tb.denom / 1000.0);
}

@interface URProducer : NSObject
- (instancetype)initWithWidth:(int)width height:(int)height fps:(int)fps
                   bitrateMbps:(int)mbps lowDelay:(BOOL)low synthetic:(BOOL)synthetic
                          pipe:(int)fd;
- (void)submit:(CVPixelBufferRef)image displayUS:(uint64_t)displayUS capturedUS:(uint64_t)capturedUS;
- (void)finish;
- (void)generateForSeconds:(int)seconds;
@property(nonatomic,readonly) BOOL failed;
@end
