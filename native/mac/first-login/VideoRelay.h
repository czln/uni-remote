#pragma once
#import <Foundation/Foundation.h>
#import <Network/Network.h>

// Only for the pre-authorized login video stream, after the TLS media
// handshake and its acknowledgement. Keep the relay alive and invoke both
// methods on the supplied serial queue. The caller owns cancellation of
// video. A successful initializer takes ownership of the local handle.
@interface URVideoRelay : NSObject
- (instancetype)initWithVideo:(nw_connection_t)video
                      channel:(NSFileHandle *)channel
                        queue:(dispatch_queue_t)queue
                        ended:(dispatch_block_t)ended;
- (instancetype)init NS_UNAVAILABLE;
- (void)start;
- (uint64_t)acknowledged;
- (void)stop;
@end
