#import <stdatomic.h>
#import "Probe.h"
#import "PatternView.h"
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <sys/stat.h>
#import <signal.h>
#import <fcntl.h>
#import <unistd.h>

static int outputFD=-1;
static int width,height,fps,seconds,rate;
static BOOL low;
static BOOL validSettings(int argc,const char *argv[]) {
    if(argc<6 || argc>8)return NO;
    width=atoi(argv[2]);
    if(width!=1920&&width!=2560&&width!=3840)return NO;
    height=width*9/16;fps=atoi(argv[3]);seconds=atoi(argv[4]);
    if((fps!=30&&fps!=60&&fps!=90&&fps!=120)||seconds<2||seconds>45)return NO;
    low=strcmp(argv[5],"low")==0;
    if(!low&&strcmp(argv[5],"standard"))return NO;
    rate=argc>=7?atoi(argv[6]):width==3840?70:40;
    if(rate<4||rate>150)return NO;
    if(argc==8) {
        // Test transport only. Never open a file for captured packets or accept
        // inbound network requests. Only a private, user-owned FIFO is allowed.
        struct stat info={};
        if(lstat(argv[7],&info)||!S_ISFIFO(info.st_mode)||info.st_uid!=getuid()||(info.st_mode&077))return NO;
        outputFD=open(argv[7],O_WRONLY|O_CLOEXEC|O_NOFOLLOW|O_NONBLOCK);
        if(outputFD<0 || fstat(outputFD,&info) || !S_ISFIFO(info.st_mode) || info.st_uid!=getuid() || (info.st_mode&077))return NO;
    }
    return YES;
}

@interface URApp : NSObject <NSApplicationDelegate,NSWindowDelegate,SCStreamDelegate,SCStreamOutput>
@property(nonatomic) BOOL shouldMeasure;
@end

@implementation URApp {
    NSWindow *_window;
    URPattern *_pattern;
    SCStream *_stream;
    URProducer *_producer;
    dispatch_queue_t _queue;
    BOOL _stopping;
    _Atomic(bool) _active;
}

- (void)applicationDidFinishLaunching:(NSNotification*)note {
    if(!self.shouldMeasure) {
        BOOL ok=CGPreflightScreenCaptureAccess();
        NSAlert *a=[NSAlert new];
        a.messageText=ok?@"录屏权限已就绪":@"允许 Uni Remote Bench 采集测试窗口";
        a.informativeText=ok?@"可以关闭此窗口。测试将在独立进程中短时运行。":
        @"macOS 要求录屏权限。此诊断程序只选择自己创建的滚动测试窗口，使用原生硬件编解码计时，不访问键鼠。测试帧可经本次加密连接传到主控，程序不保存画面。";
        [a addButtonWithTitle:ok?@"关闭":@"打开系统设置"];
        if(!ok)[a addButtonWithTitle:@"取消"];
        [NSApp activateIgnoringOtherApps:YES];
        if([a runModal]==NSAlertFirstButtonReturn && !ok){
            CGRequestScreenCaptureAccess();
            if(!CGPreflightScreenCaptureAccess()) {
                [NSWorkspace.sharedWorkspace openURL:[NSURL URLWithString:@"x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"]];
            }
        }
        [NSApp terminate:nil];
        return;
    }
    if(!CGPreflightScreenCaptureAccess()){fprintf(stderr,"Permission needed\n");[NSApp terminate:nil];return;}
    _queue=dispatch_queue_create("local.uniremote.capture",DISPATCH_QUEUE_SERIAL);
    NSScreen *desktop=NSScreen.screens.firstObject;
    NSRect f=desktop.frame;
    NSRect r=NSInsetRect(f,round(f.size.width*.10),round(f.size.height*.12));
    _window=[[NSWindow alloc]initWithContentRect:r styleMask:NSWindowStyleMaskTitled|NSWindowStyleMaskClosable
                                         backing:NSBackingStoreBuffered defer:NO screen:desktop];
    _window.releasedWhenClosed=NO;
    _window.title=[NSString stringWithFormat:@"Uni Remote Bench　·　原生画面测试　%d × %d　·　%d 秒后结束　·　关闭窗口可停止",width,height,seconds];
    _window.delegate=self;
    _window.level=NSFloatingWindowLevel;
    _pattern=[[URPattern alloc]initWithFrame:NSMakeRect(0,0,r.size.width,r.size.height)];
    _window.contentView=_pattern;
    [_window orderFrontRegardless];
    [_pattern begin];
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW,400*NSEC_PER_MSEC),dispatch_get_main_queue(),^{[self start];});
}
- (void)start {
    if(_stopping)return;
    [SCShareableContent getShareableContentExcludingDesktopWindows:YES onScreenWindowsOnly:YES
        completionHandler:^(SCShareableContent *contents,NSError *error) {
        dispatch_async(dispatch_get_main_queue(),^{
            if(self->_stopping)return;
            SCDisplay *display=nil;
            SCWindow *source=nil;
            for(SCDisplay *d in contents.displays)if(d.displayID==CGMainDisplayID())display=d;
            for(SCWindow *w in contents.windows)
                if(w.windowID==(CGWindowID)self->_window.windowNumber && w.owningApplication.processID==getpid())source=w;
            if(!source||!display||error){
                fprintf(stderr,"Test-only source unavailable %ld\n",(long)error.code);
                [self stop];return;
            }
            // Fail closed if the synthetic test window is absent. Never capture
            // other apps, even when macOS grants permission for all screens.
            SCContentFilter *filter=[[SCContentFilter alloc]initWithDisplay:display includingWindows:@[source]];
            SCStreamConfiguration *cfg=[SCStreamConfiguration new];
            cfg.width=width; cfg.height=height;
            cfg.scalesToFit=YES;
            cfg.pixelFormat=kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange;
            cfg.queueDepth=3;
            cfg.minimumFrameInterval=CMTimeMake(1,fps);
            cfg.showsCursor=NO;
            cfg.capturesAudio=NO;
            cfg.shouldBeOpaque=YES;
            self->_producer=[[URProducer alloc] initWithWidth:width height:height fps:fps bitrateMbps:rate lowDelay:low synthetic:NO pipe:outputFD];
            if(!self->_producer){[self stop];return;}
            NSError *failure=nil;
            self->_stream=[[SCStream alloc]initWithFilter:filter configuration:cfg delegate:self];
            if(![self->_stream addStreamOutput:self type:SCStreamOutputTypeScreen sampleHandlerQueue:self->_queue error:&failure]){
                fprintf(stderr,"Stream output failed %ld\n",(long)failure.code);[self stop];return;
            }
            [self->_stream startCaptureWithCompletionHandler:^(NSError *startError){
                dispatch_async(dispatch_get_main_queue(),^{
                    if(self->_stopping)return;
                    if(startError){fprintf(stderr,"Stream start failed %ld\n",(long)startError.code);[self stop];return;}
                    atomic_store(&self->_active,true);
                    NSUInteger initial=self->_pattern.frames;
                    fprintf(stderr,"START %dx%d @%ld Hz, window only\n",width,height,(long)NSScreen.screens.firstObject.maximumFramesPerSecond);
                    dispatch_after(dispatch_time(DISPATCH_TIME_NOW,(int64_t)seconds*NSEC_PER_SEC),dispatch_get_main_queue(),^{
                        fprintf(stderr,"Drawn %lu\n",(unsigned long)(self->_pattern.frames-initial));
                        [self stop];
                    });
                });
            }];
        });
    }];
}
- (void)stream:(SCStream *)s didOutputSampleBuffer:(CMSampleBufferRef)sample ofType:(SCStreamOutputType)type {
    const uint64_t captured=usNow();
    if(!atomic_load(&_active) || type!=SCStreamOutputTypeScreen || !CMSampleBufferIsValid(sample))return;
    NSArray *items=(__bridge NSArray *)CMSampleBufferGetSampleAttachmentsArray(sample,false);
    NSDictionary *attrs=items.firstObject;
    if(!attrs[SCStreamFrameInfoStatus] || [attrs[SCStreamFrameInfoStatus] integerValue]!=SCFrameStatusComplete)return;
    uint64_t display=ticksToUS([attrs[SCStreamFrameInfoDisplayTime] unsignedLongLongValue]);
    [_producer submit:CMSampleBufferGetImageBuffer(sample) displayUS:display capturedUS:captured];
    if(_producer.failed)dispatch_async(dispatch_get_main_queue(),^{[self stop];});
}
- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error {
    fprintf(stderr,"Stream stopped %ld\n",(long)error.code);
    dispatch_async(dispatch_get_main_queue(),^{[self stop];});
}
- (void)stop {
    if(_stopping)return;
    _stopping=YES;atomic_store(&_active,false);
    [_pattern end];[_window orderOut:nil];
    void (^finish)(void)=^{
        dispatch_async(self->_queue,^{
            [self->_producer finish];
            if(outputFD>=0){close(outputFD);outputFD=-1;}
            dispatch_async(dispatch_get_main_queue(),^{[NSApp terminate:nil];});
        });
    };
    if(_stream)[_stream stopCaptureWithCompletionHandler:^(NSError *err){finish();}];
    else finish();
}
- (void)windowWillClose:(NSNotification *)note {[self stop];}
@end

int main(int argc,const char *argv[]) {
    @autoreleasepool {
        signal(SIGPIPE,SIG_IGN);
        BOOL generated=argc>1&&!strcmp(argv[1],"--generated");
        BOOL measuring=argc>1&&!strcmp(argv[1],"--measure");
        if(generated||measuring) {
            if(!validSettings(argc,argv))return 64;
            // Independent of the UI run loop, including a closed pipe or stream.
            alarm((unsigned int)seconds+12);
        }
        if(generated) {
            URProducer *p=[[URProducer alloc]initWithWidth:width height:height fps:fps bitrateMbps:rate lowDelay:low synthetic:YES pipe:outputFD];
            if(!p)return 1;
            [p generateForSeconds:seconds];[p finish];
            return p.failed?1:0;
        }
        [NSApplication sharedApplication];
        URApp *delegate=[URApp new]; delegate.shouldMeasure=measuring;
        NSApp.delegate=delegate;
        [NSApp setActivationPolicy:measuring?NSApplicationActivationPolicyAccessory:NSApplicationActivationPolicyRegular];
        [NSApp run];
    }
    return 0;
}
