#import <AppKit/AppKit.h>

@interface URPattern : NSView
- (void)begin;
- (void)end;
@property(nonatomic,readonly) NSUInteger frames;
@end
