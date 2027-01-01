#pragma once
#import <AppKit/AppKit.h>
#include "Channel.hpp"
#if !defined(UR_SYSTEM_LOGIN_ONLY) && !defined(UR_FIXTURE) && !defined(UR_WINDOW_FIXTURE) && \
    !defined(UR_COMPARE) && !defined(UR_RENDER_COMPARE) && !defined(UR_LAN_RECEIVER) && \
    !defined(UR_STILL_CPU)
#define UR_DESKTOP_CURSOR
#include "CursorMac.hpp"
#ifndef UR_DESKTOP_AUDIO
#define UR_DESKTOP_AUDIO
#endif
#endif
#ifdef UR_WINDOW_PREVIEW
#if defined(UR_FIXTURE) || defined(UR_WINDOW_FIXTURE)
#error "An isolated login window must not be linked into a fixture"
#endif
namespace preview { struct Source; }
#endif

@protocol URSession <NSObject>
- (void)stop;
- (void)start;
@end

@interface URHost : NSObject<URSession>
- (instancetype)initWithLink:(ur::Link)link display:(CGDirectDisplayID)display authentication:(bool)authentication;
#ifdef UR_WINDOW_PREVIEW
- (instancetype)initWithLink:(ur::Link)link previewSource:(const preview::Source&)source;
- (BOOL)confirmLoginSurface;
#ifdef UR_MAC_LOCKED_STREAM
- (uint64_t)holdLockedVideo;
- (BOOL)continueOnDesktop:(uint64_t)first localCursor:(BOOL)local audio:(BOOL)audio;
#endif
#ifdef UR_SYSTEM_LOGIN_ONLY
- (uint64_t)loginInputFloor;
#endif
#endif
- (pid_t)loginOwnerPID;
#if !defined(UR_FIXTURE) && !defined(UR_WINDOW_FIXTURE) && !defined(UR_SYSTEM_LOGIN_ONLY)
- (BOOL)useLocalCursor;
#endif
#ifdef UR_DESKTOP_AUDIO
- (BOOL)enableAudio;
#endif
@property(nonatomic) double sourceHz;
@end

#if !defined(UR_FIXTURE) && !defined(UR_WINDOW_FIXTURE) && !defined(UR_SYSTEM_LOGIN_ONLY)
@interface URHost (EncoderSlots)
- (BOOL)useSingleSlotEncoder;
@end
#endif

@interface URViewer : NSObject<URSession>
- (instancetype)initWithLink:(ur::Link)link view:(NSView*)view;
#ifdef UR_MAC_LOCKED_STREAM
- (BOOL)continueOnDesktop:(uint64_t)first audio:(BOOL)audio;
#endif
- (void)enableStillRecovery;
- (void)setDisplaySync:(BOOL)enabled;
#ifdef UR_FLASH_LAB
- (uint32_t)flashVisibility;
#endif
#if !defined(UR_SYSTEM_LOGIN_ONLY) && !defined(UR_RENDER_COMPARE) && !defined(UR_COMPARE) && \
    !defined(UR_FIXTURE) && !defined(UR_WINDOW_FIXTURE)
#define UR_DESKTOP_SYNC_SAMPLE
- (NSNumber *)sampleDisplaySync;
#endif
- (void)layout:(NSRect)rect exclude:(NSRect)hole;
- (BOOL)enableHdr;
#ifdef UR_DESKTOP_AUDIO
- (BOOL)enableAudio;
- (BOOL)setAudioEnabled:(BOOL)enabled volume:(float)volume;
#endif
@end

@interface URViewer (LoginVisibility)
- (void)requireLoginSurface;
- (BOOL)loginVisible;
- (BOOL)loginLayoutPending;
@end

@interface URViewer (OverlayLayout)
- (void)layout:(NSRect)rect exclude:(NSRect)hole chrome:(NSRect)chrome;
@end

#if !defined(UR_SYSTEM_LOGIN_ONLY)
@interface URViewer (HudOverlay)
- (void)setHudOverlay:(const uint8_t *)bgra width:(int)width height:(int)height rect:(NSRect)rect;
@end
#endif
