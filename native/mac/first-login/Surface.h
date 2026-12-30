#pragma once
#import <Foundation/Foundation.h>

// This is the full XPC surface. No paths, text, credentials, commands,
// process IDs, generic NSEvents or callbacks accepting arbitrary objects.
// The session number is only a generation guard on a verified connection.
static NSString *const URMachName=@"local.uniremote.firstlogin.ipc";

// Only the signed local surface can identify a notification. Neither the
// remote controller nor the broker can select a process or window.
typedef void (^URSurfaceReply)(NSFileHandle *pipe,uint32_t width,uint32_t height,BOOL notice);

@protocol URFirstSurface
- (void)prepare:(uint64_t)session displayMode:(uint32_t)mode
    reply:(URSurfaceReply)reply;
- (void)start:(uint64_t)session reply:(void (^)(BOOL ok))reply;
// A local snapshot from the media relay. Never read this value from the
// controller's input message, or resample it after XPC delivery.
- (void)input:(uint64_t)session action:(uint32_t)action key:(uint32_t)key
    x:(double)x y:(double)y acknowledged:(uint64_t)frame reply:(void (^)(BOOL ok))reply;
- (void)close:(uint64_t)session;
@end

@protocol URFirstRegistrar
- (void)registerSurface:(void (^)(BOOL accepted))reply;
@end
