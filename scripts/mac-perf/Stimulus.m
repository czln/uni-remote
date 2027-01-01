// Optional repeatable load for a normal, already authorized desktop session.
// There are no capture, networking, event injection or logging APIs here.
#import <AppKit/AppKit.h>
#import "PatternView.h"
#include <string.h>
#import <unistd.h>

int main(int argc,const char *argv[]) {
    @autoreleasepool {
        if (argc!=2 && !(argc==3 && strcmp(argv[2],"--transform-only")==0)) return 64;
        BOOL transformOnly=(argc==3);
        int seconds=atoi(argv[1]);
        if (seconds<3 || seconds>180) return 64;
        alarm(seconds+4);
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
        NSScreen *screen=NSScreen.screens.firstObject;
        if (!screen) return 1;
        NSRect area=screen.visibleFrame;
        NSRect frame=NSInsetRect(area,floor(area.size.width*.06),floor(area.size.height*.09));
        NSWindow *window=[[NSWindow alloc] initWithContentRect:frame
            styleMask:NSWindowStyleMaskTitled|NSWindowStyleMaskClosable backing:NSBackingStoreBuffered defer:NO screen:screen];
        window.releasedWhenClosed=NO;
        window.title=[NSString stringWithFormat:@"Uni Remote  ·  滚动测试  ·  最多 %d 秒  ·  关闭窗口可提前结束",seconds];
        window.level=NSFloatingWindowLevel;
        URPattern *pattern=[[URPattern alloc] initWithFrame:NSMakeRect(0,0,frame.size.width,frame.size.height)];
        pattern.redrawEachFrame=!transformOnly;
        window.contentView=pattern;
        [window orderFrontRegardless];
        [pattern begin];
        id observer=[NSNotificationCenter.defaultCenter addObserverForName:NSWindowWillCloseNotification object:window
            queue:NSOperationQueue.mainQueue usingBlock:^(NSNotification *note) { [NSApp terminate:nil]; }];
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW,seconds*NSEC_PER_SEC),dispatch_get_main_queue(),^{
            [pattern end];
            [window close];
        });
        [NSApp run];
        [NSNotificationCenter.defaultCenter removeObserver:observer];
    }
    return 0;
}
