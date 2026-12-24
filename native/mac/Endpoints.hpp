#pragma once
#import <AppKit/AppKit.h>
#include "Channel.hpp"

@protocol URSession <NSObject>
- (void)stop;
- (void)start;
@end

@interface URHost : NSObject<URSession>
- (instancetype)initWithLink:(ur::Link)link display:(CGDirectDisplayID)display authentication:(bool)authentication;
- (pid_t)loginOwnerPID;
#if !defined(UR_FIXTURE) && !defined(UR_WINDOW_FIXTURE) && !defined(UR_SYSTEM_LOGIN_ONLY)
- (BOOL)useLocalCursor;
#endif
@property(nonatomic) double sourceHz;
@end

@interface URViewer : NSObject<URSession>
- (instancetype)initWithLink:(ur::Link)link view:(NSView*)view;
- (void)enableStillRecovery;
- (void)setDisplaySync:(BOOL)enabled;
- (void)layout:(NSRect)rect exclude:(NSRect)hole;
@end
