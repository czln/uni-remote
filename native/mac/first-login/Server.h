#pragma once
#import "Surface.h"
@class UREnrollment;

// Used only by the ordinary, explicitly enrolled account. The application
// and the system session agent have no listener entry point in common.
@interface URFirstServer : NSObject
- (instancetype)initWithAccess:(UREnrollment *)grant
                       surface:(id<URFirstSurface>)surface
                         ended:(dispatch_block_t)ended;
- (void)start;
- (void)surfaceGone;
@end
