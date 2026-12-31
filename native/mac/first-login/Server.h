#pragma once
#import "Surface.h"
@class UREnrollment;

// Called as soon as all access is revoked. Only process termination should
// wait until the supplied time, while Network.framework retires LAN flows.
typedef void (^URServerEnded)(dispatch_time_t exitAfter);

// Used only by the ordinary, explicitly enrolled account. The application
// and the system session agent have no listener entry point in common.
@interface URFirstServer : NSObject
- (instancetype)initWithAccess:(UREnrollment *)grant
                       surface:(id<URFirstSurface>)surface
                         ended:(URServerEnded)ended;
- (void)start;
- (void)surfaceGone;
@end
