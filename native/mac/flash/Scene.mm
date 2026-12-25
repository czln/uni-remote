// An in-app load for a real, opted-in 4K desktop stream. Only this panel's
// model changes. No global event injection, cursor moves or window capture.
#include "Scene.h"
#include "../Console.h"
#include "../VirtualScreen.h"
#import <AppKit/AppKit.h>
#import <QuartzCore/QuartzCore.h>
#include <algorithm>
#include <array>
#include <cmath>
#include <unistd.h>

#if defined(UR_SYSTEM_LOGIN_ONLY)
#error "Do not link desktop scenes into the system login agent"
#endif

namespace {
constexpr int margin=80, width=1920-2*margin, height=1080-2*margin;
constexpr int head=48, foot=36, body=height-head-foot;
constexpr int barX=32, barY=16, cell=4, barHeight=12, chartX=320, chartWidth=128;
constexpr int tailX=width-32-32*cell, tailY=height-24;
constexpr uint32_t trailer=0x75CAB396;
constexpr uint16_t header=0xD35A;
constexpr double maxIdle=600, maxLife=1800;
enum class SceneState { pending, ready, expired };
static_assert(2*margin+width==1920 && 2*margin+height==1080 && body%4==0);
static_assert(barX+64*cell<=chartX && chartX+chartWidth<=width && barY+barHeight<=head);
static_assert(tailX+32*cell<=width && tailY>=height-foot && tailY+barHeight<=height);

uint16_t check(uint32_t id) {
    uint16_t crc=0xffff;
    for (int shift=24;shift>=0;shift-=8) {
        crc^=uint16_t((id>>shift)&255)<<8;
        for (int bit=0;bit<8;bit++)
            crc=uint16_t((crc<<1)^((crc&0x8000)?0x1021:0));
    }
    return crc;
}
uint64_t label(uint32_t id) {return (uint64_t(header)<<48)|(uint64_t(id)<<16)|check(id);}

// Verify the panel at opposite corners and reject intermediate grey cells.
// The only decoded parts read are the fixed synthetic marker and chart.
struct Sample {
    uint32_t id=0;
    double contrast=-1;
};
Sample measure(CVPixelBufferRef image,bool quality) {
    constexpr auto access=kCVPixelBufferLock_ReadOnly;
    if (!image || CVPixelBufferGetPixelFormatType(image)!=kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange ||
        CVPixelBufferGetPlaneCount(image)!=2 ||
        CVPixelBufferGetWidthOfPlane(image,0)!=3840 || CVPixelBufferGetHeightOfPlane(image,0)!=2160 ||
        CVPixelBufferLockBaseAddress(image,access)!=kCVReturnSuccess) return {};
    struct Unlock {
        CVPixelBufferRef buffer;
        ~Unlock(){CVPixelBufferUnlockBaseAddress(buffer,kCVPixelBufferLock_ReadOnly);}
    } unlock{image};
    const size_t stride=CVPixelBufferGetBytesPerRowOfPlane(image,0);
    auto y=static_cast<const uint8_t*>(CVPixelBufferGetBaseAddressOfPlane(image,0));
    if (!y || stride<3840 || stride>65536) return {};
    auto bits=[&](int x,int top,int count,uint64_t& out) {
        const auto center=y+(2*(margin+top)+barHeight)*stride+2*(margin+x)+cell;
        out=0;
        for (int n=0;n<count;n++) {
            auto p=center+2*cell*n;
            int sum=0;
            for (int j=0;j<3;j++) {
                const auto row=p-3*stride+j*3*stride;
                sum+=row[-1]+row[0]+row[1];
            }
            if (sum>9*85 && sum<9*165) return false;
            out=(out<<1)|(sum>=9*165);
        }
        return true;
    };
    uint64_t sentinel,word;
    if (!bits(tailX,tailY,32,sentinel) || sentinel!=trailer ||
        !bits(barX,barY,64,word) || (word>>48)!=header) return {};
    const auto id=uint32_t(word>>16);
    if (uint16_t(word)!=check(id) || !id) return {};
    if (!quality) return {id,-1};
    // Ignore the chart edges. The phase-independent absolute difference
    // across one stroke is robust to the periodic polarity reversal.
    double total=0;
    unsigned count=0;
    for (int r=4;r<2*barHeight-4;r+=3) {
        auto row=y+(2*(margin+barY)+r)*stride+2*(margin+chartX);
        for (int pitch:{1,2}) {
            const auto half=row+chartWidth*(pitch-1);
            for (int i=6;i<chartWidth-6-pitch;i++) {
                total+=std::abs(int(half[i])-int(half[i+pitch]));
                count++;
            }
        }
    }
    return {id,std::min(100.,100.*total/(count*219.))};
}

// The OS may omit the mode in its creating process. The normal desktop
// negotiation already obtained independent mode evidence. Also check the
// project's own serial, screen scale, active main and physical topology.
bool correctOutput(CGDirectDisplayID d,uint32_t rate) {
    if (!d || (rate!=60 && rate!=120) || !ur_console_matches(false) ||
        CGMainDisplayID()!=d || !CGDisplayIsOnline(d) || !CGDisplayIsActive(d) ||
        CGDisplayIsAsleep(d) || CGDisplayIsBuiltin(d) || CGDisplayIsInMirrorSet(d) ||
        CGDisplayRotation(d)!=0 || CGDisplayVendorNumber(d)!=ur::virtualScreen::vendor ||
        CGDisplayModelNumber(d)!=ur::virtualScreen::product ||
        !CGRectEqualToRect(CGDisplayBounds(d),CGRectMake(0,0,1920,1080))) return false;
    CGDirectDisplayID list[2]{};
    uint32_t n=0;
    if (CGGetOnlineDisplayList(2,list,&n)!=kCGErrorSuccess || n!=1 || list[0]!=d) return false;
    const auto serial=CGDisplaySerialNumber(d);
    const bool fast=serial==ur::virtualScreen::modelSerial(3840,2160,120);
    if (!fast && (rate!=60 || serial!=ur::virtualScreen::modelSerial(3840,2160,60))) return false;
    if (auto mode=CGDisplayCopyDisplayMode(d)) {
        const bool ok=CGDisplayModeGetPixelWidth(mode)==3840 && CGDisplayModeGetPixelHeight(mode)==2160 &&
            std::abs(CGDisplayModeGetRefreshRate(mode)-(fast?120.:60.))<1.;
        CGDisplayModeRelease(mode);
        if (!ok) return false;
    }
    return ur_physically_detached();
}

NSRect panelFrame() {return NSMakeRect(margin,margin,width,height);}
bool sameScreen(NSScreen *screen,CGDirectDisplayID d) {
    return screen && [screen.deviceDescription[@"NSScreenNumber"] unsignedIntValue]==d &&
        screen.backingScaleFactor==2 && NSEqualRects(screen.frame,NSMakeRect(0,0,1920,1080));
}
NSColor *color(uint32_t rgb) {
    return [NSColor colorWithSRGBRed:((rgb>>16)&255)/255. green:((rgb>>8)&255)/255.
                               blue:(rgb&255)/255. alpha:1];
}
void fill(double x,double y,double w,double h,uint32_t rgb) {
    [color(rgb) setFill];
    NSRectFill(NSMakeRect(x,y,w,h));
}

NSDictionary *fontStyle(double size,uint32_t ink,bool bold=false) {
    return @{ NSFontAttributeName:[NSFont systemFontOfSize:size weight:bold?NSFontWeightSemibold:NSFontWeightRegular],
              NSForegroundColorAttributeName:color(ink) };
}
void text(NSString *s,double x,double y,double size,uint32_t ink,bool bold=false) {
    [s drawAtPoint:NSMakePoint(x,y) withAttributes:fontStyle(size,ink,bold)];
}

// Build the static pieces at device resolution. CA moves these images
// between refreshes; text, paths and the table are not redrawn each frame.
id bitmap(int w,int h,void (^draw)(void)) {
    auto space=CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    if (!space) return nil;
    auto context=CGBitmapContextCreate(nullptr,2*w,2*h,8,0,space,
        uint32_t(kCGBitmapByteOrder32Little)|uint32_t(kCGImageAlphaPremultipliedFirst));
    CGColorSpaceRelease(space);
    if (!context) return nil;
    CGContextScaleCTM(context,2,2);
    [NSGraphicsContext saveGraphicsState];
    id result=nil;
    @try {
        NSGraphicsContext.currentContext=[NSGraphicsContext graphicsContextWithCGContext:context flipped:NO];
        draw();
        result=CFBridgingRelease(CGBitmapContextCreateImage(context));
    } @finally {
        [NSGraphicsContext restoreGraphicsState];
        CGContextRelease(context);
    }
    return result;
}

CALayer *add(CALayer *parent,CGRect frame,id contents=nil) {
    CALayer *layer=[CALayer layer];
    layer.contentsScale=2;
    layer.frame=frame;
    layer.contents=contents;
    [parent addSublayer:layer];
    return layer;
}
void animate(CALayer *layer,CAAnimation *animation,double length,uint32_t rate) {
    animation.duration=length;
    animation.repeatCount=HUGE_VALF;
    animation.timingFunction=[CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionLinear];
    animation.preferredFrameRateRange=CAFrameRateRangeMake(60,rate,rate);
    [layer addAnimation:animation forKey:@"motion"];
}
void slide(CALayer *layer,int x,int y,double seconds,uint32_t rate) {
    auto movement=[CABasicAnimation animationWithKeyPath:@"position"];
    movement.fromValue=[NSValue valueWithPoint:layer.position];
    movement.toValue=[NSValue valueWithPoint:NSMakePoint(layer.position.x+x,layer.position.y+y)];
    animate(layer,movement,seconds,rate);
}

id tableImage(int w,int rows) {
    return bitmap(w,rows*32,^{
        for (int n=0;n<rows;n++) {
            const int y=(rows-n-1)*32;
            fill(0,y,w,32,n%2?0xF1F5FC:0xFFFFFF);
            fill(0,y,w,1,0xDBE3F0);
            for (int col=0;col<4;col++) {
                const int k=n*4+col;
                const int x=18+col*w/4;
                text([NSString stringWithFormat:@"%03d",k+1],x,y+7,13,0x5A718E);
                text(@[@"设计稿 Layout",@"打包 Build",@"源文件 Source",@"缓存 Cache"][(n+col)%4],
                     x+52,y+6,15,0x1E3554);
                text([NSString stringWithFormat:@"%d.%02d MB",7+k*11%229,k*7%100],x+209,y+6,15,0x243954);
                fill(x+320,y+13,91,6,0xD8E3F4);
                fill(x+320,y+13,6+k*47%86,6,k%3?0x3477CD:0x009B84);
            }
        }
    });
}
id chart(bool reversed) {
    return bitmap(chartWidth,barHeight,^{
        for (int i=0;i<chartWidth*2;i++) {
            const int gap=i<chartWidth?1:2;
            fill(i*.5,0,.5,barHeight,(((i/gap)&1)!=0)^reversed?0xFFFFFF:0);
        }
    });
}
NSString *phrase() {return @"修改文档 · Screen update  3840 × 2160   当窗口移动时，观察文本、边线和输入反馈。";}
} // namespace

uint32_t ur_flash_scene_read(CVPixelBufferRef nv12) {return measure(nv12,false).id;}
double ur_flash_scene_sharpness(CVPixelBufferRef nv12) {return measure(nv12,true).contrast;}

namespace ur::flash {
// Internal viewer path: one read-only lock, with both results drawn from
// the exact same frame. Do not reuse contrast across presentation times.
uint32_t readPresentedScene(CVPixelBufferRef image,double& contrast) {
    const auto sample=measure(image,true);
    contrast=sample.contrast;
    return sample.id;
}
} // namespace ur::flash

@interface URFlashPanel : NSPanel
@end
@implementation URFlashPanel
- (BOOL)canBecomeKeyWindow {return NO;}
- (BOOL)canBecomeMainWindow {return NO;}
@end

@interface URFlashScene : NSObject
- (BOOL)start:(uint32_t)display phase:(uint32_t)phase rate:(uint32_t)rate;
- (BOOL)selectPhase:(uint32_t)phase;
- (BOOL)step:(uint32_t)event;
- (SceneState)state;
- (void)finish;
@end

static URFlashScene *currentScene;

@implementation URFlashScene {
    URFlashPanel *_panel;
    CALayer *_root,*_stage,*_indicator,*_line,*_clip,*_caret;
    CALayer *_cells[64];
    id _pattern[2],_table,_paper,_words,_card,_flow,_heading;
    NSTimer *_watch;
    BOOL _hasBeenVisible;
    uint32_t _display,_rate,_phase,_events;
    CFTimeInterval _started,_last;
    std::array<CGFloat,128> _advances;
}
- (BOOL)build {
    _table=tableImage(width,28);
    _pattern[0]=chart(false);
    _pattern[1]=chart(true);
    _heading=bitmap(width,head,^{
        fill(0,0,width,head,0x142741);
        text(@"Uni Remote     /     独立主屏视频测试",499,14,15,0xDFE8FA,true);
        NSArray *items=@[@"01    文字",@"02    拖动",@"03    滚动",@"04    动态"];
        for (int i=0;i<4;i++) text(items[i],width-446+110*i,15,14,0xD5E4F5);
    });
    _paper=bitmap(1376,664,^{
        fill(0,0,1376,664,0xFFFFFF);
        fill(0,613,1376,51,0xF5F8FC);
        text(@"文档    /    草稿    /    远程协作",34,629,14,0x415A78);
        text(@"跨设备编辑",74,511,36,0x173453,true);
        text(@"编辑器示例      /      DOCUMENT  01",76,470,15,0x69809E);
        fill(76,437,1224,1,0xDBE4F0);
        text(@"在同一份文档里，连续输入中英文，观察插入点附近的小范围更新。",76,366,22,0x344C69);
        for (int i=0;i<4;i++) {
            fill(76,203-i*33,1026-i*75,10,0xEEF2F7);
            fill(1188,203-i*33,110,10,0xE1EAF6);
        }
        text(@"本地生成的示例内容，不需要键盘输入",76,36,14,0x647A99);
    });
    auto style=fontStyle(22,0x173453);
    if (phrase().length>=_advances.size()) return NO;
    for (NSUInteger i=0;i<=phrase().length;i++)
        _advances[i]=ceil([[phrase() substringToIndex:i] sizeWithAttributes:style].width);
    if (_advances[phrase().length]>1216) return NO;
    _words=bitmap(1224,44,^{
        fill(0,0,1224,44,0xFFFFFF);
        [phrase() drawAtPoint:NSMakePoint(0,8) withAttributes:style];
    });
    _card=bitmap(1024,560,^{
        fill(0,0,1024,560,0xF7FAFE);
        fill(0,504,1024,56,0x142741);
        text(@"概览    /    桌面负载",30,520,18,0xF1F8FF,true);
        text(@"活动记录",44,422,30,0x142741,true);
        text(@"最近 24 小时     ·     示例数据",44,390,15,0x70839B);
        for (int i=0;i<6;i++) fill(44,94+i*48,936,1,0xDCE6F3);
        for (int i=0;i<42;i++) {
            const int h=40+(i*137)%86+int(68+60*std::sin(i*.29));
            fill(46+i*22,95,14,h,i<28?0x4F81EE:0x0AA28A);
        }
        for (int i=0;i<6;i++)
            text([NSString stringWithFormat:@"%02d:00",4*i],44+i*163,59,14,0x455C78);
        // A glyph in the card, never a modification of the system cursor.
        auto arrow=[NSBezierPath bezierPath];
        [arrow moveToPoint:NSMakePoint(510,544)];
        [arrow lineToPoint:NSMakePoint(514,511)];
        [arrow lineToPoint:NSMakePoint(521,522)];
        [arrow lineToPoint:NSMakePoint(536,524)];
        [arrow closePath];
        [NSColor.whiteColor setFill]; [arrow fill];
    });
    // A repeating texture with thousands of independent edges. CA animates
    // it at a constant speed even when the application thread is occupied.
    _flow=bitmap(width/2,body,^{
        fill(0,0,width/2,body,0x0D1B39);
        for (int i=0;i<166;i++) {
            auto path=[NSBezierPath bezierPath];
            for (int x=0;x<=width/2;x+=4) {
                const double a=x*(2*M_PI/(width/2));
                const double h=i*6-80+44*std::sin(a+i*.073)+
                    18*std::cos(3*a+i*.17)+6*std::sin(9*a+i*.12);
                if (x) [path lineToPoint:NSMakePoint(x,h)];
                else [path moveToPoint:NSMakePoint(x,h)];
            }
            [[NSColor colorWithSRGBRed:.25+.24*std::sin(i*.13)
                green:.66+.25*std::cos(i*.12) blue:.85+.14*std::sin(i*.09) alpha:.9] setStroke];
            path.lineWidth=1+(i%3)*.5;
            [path stroke];
        }
        for (int i=0;i<780;i++) {
            int r=2+i%7;
            fill(6+i*541%(width/2-16),i*317%body,r,r,i%3?0xF4F7FB:0xFFBB42);
        }
    });
    return _table && _pattern[0] && _pattern[1] && _heading && _paper && _words && _card && _flow;
}

- (void)compose:(uint32_t)phase {
    [_stage removeFromSuperlayer];
    _stage=add(_root,CGRectMake(0,foot,width,body));
    _stage.masksToBounds=YES;
    _stage.backgroundColor=color(0xDFE8F4).CGColor;
    _clip=nil; _caret=nil;
    _indicator.position=CGPointMake(width-410+110*(phase-1),height-head+2);
    if (phase==1) {
        auto page=add(_stage,CGRectMake(192,86,1376,664),_paper);
        _clip=add(page,CGRectMake(76,298,0,44));
        _clip.masksToBounds=YES;
        add(_clip,CGRectMake(0,0,1224,44),_words);
        _caret=add(page,CGRectMake(77,305,2,29));
        _caret.backgroundColor=color(0x2768DE).CGColor;
    } else if (phase==2) {
        add(_stage,CGRectMake(0,0,width,896),_table);
        auto tint=add(_stage,_stage.bounds);
        tint.backgroundColor=color(0x23385E).CGColor;
        tint.opacity=.2;
        auto card=add(_stage,CGRectMake(0,0,1024,560),_card);
        card.cornerRadius=14; card.masksToBounds=YES;
        auto path=[NSMutableArray arrayWithCapacity:241];
        for (int i=0;i<=240;i++) {
            const auto a=2*M_PI*i/240.;
            [path addObject:[NSValue valueWithPoint:NSMakePoint(
                width*.5+325*std::sin(a), body*.5+112*std::sin(2*a))]];
        }
        card.position=NSMakePoint(width*.5,body*.5);
        auto motion=[CAKeyframeAnimation animationWithKeyPath:@"position"];
        motion.values=path;
        animate(card,motion,3.6,_rate);
    } else if (phase==3) {
        for (int i=0;i<2;i++) {
            auto tile=add(_stage,CGRectMake(0,(i-1)*896,width,896),_table);
            slide(tile,0,896,1.4,_rate);
        }
    } else {
        // Adjacent bands scroll in opposite directions, so a single
        // full-width motion vector cannot describe the whole animation.
        for (int i=0;i<4;i++) {
            constexpr int h=body/4;
            auto stripe=add(_stage,CGRectMake(0,i*h,width,h));
            stripe.masksToBounds=YES;
            for (int j=0;j<3;j++) {
                auto tile=add(stripe,CGRectMake((j-i%2)*(width/2),-i*h,width/2,body),_flow);
                slide(tile,i%2?width/2:-width/2,0,1.3-.14*i,_rate);
            }
        }
    }
    _phase=phase;
    _events=0;
    [self mark:0];
}

- (void)mark:(uint32_t)value {
    const auto code=label(value);
    for (int i=0;i<64;i++) {
        auto tone=((code>>(63-i))&1)?NSColor.whiteColor.CGColor:NSColor.blackColor.CGColor;
        if (_cells[i].backgroundColor!=tone) _cells[i].backgroundColor=tone;
    }
    _line.contents=_pattern[(_events/2)&1];
    if (_phase==1) {
        auto prefix=_advances[_events%(phrase().length+1)];
        _clip.frame=CGRectMake(76,298,prefix,44);
        _caret.frame=CGRectMake(77+prefix,305,2,29);
    }
}

- (BOOL)start:(uint32_t)d phase:(uint32_t)phase rate:(uint32_t)rate {
    if (!NSApp || NSApp.isHidden || getuid()<501 || getuid()!=geteuid() || !correctOutput(d,rate)) return NO;
    NSScreen *screen=NSScreen.screens.firstObject;
    if (!sameScreen(screen,d) || ![self build]) return NO;
    _display=d; _rate=rate;
    _panel=[[URFlashPanel alloc] initWithContentRect:panelFrame()
        styleMask:NSWindowStyleMaskBorderless|NSWindowStyleMaskNonactivatingPanel
        backing:NSBackingStoreBuffered defer:NO screen:screen];
    if (!_panel) return NO;
    _panel.releasedWhenClosed=NO;
    _panel.hidesOnDeactivate=NO;
    _panel.movable=NO;
    _panel.ignoresMouseEvents=YES;
    _panel.hasShadow=NO;
    _panel.opaque=YES;
    _panel.animationBehavior=NSWindowAnimationBehaviorNone;
    _panel.excludedFromWindowsMenu=YES;
    _panel.level=NSFloatingWindowLevel;
    _panel.collectionBehavior=NSWindowCollectionBehaviorTransient|NSWindowCollectionBehaviorIgnoresCycle|
        NSWindowCollectionBehaviorCanJoinAllApplications;
    NSView *canvas=[[NSView alloc] initWithFrame:NSMakeRect(0,0,width,height)];
    _root=[CALayer layer];
    _root.frame=canvas.bounds;
    _root.contentsScale=2;
    _root.backgroundColor=color(0x142741).CGColor;
    canvas.layer=_root;
    canvas.wantsLayer=YES;
    _panel.contentView=canvas;
    [CATransaction begin];
    @try {
        [CATransaction setDisableActions:YES];
        add(_root,CGRectMake(0,height-head,width,head),_heading);
        _indicator=add(_root,CGRectMake(0,0,92,4));
        _indicator.backgroundColor=color(0x50D6BF).CGColor;
        for (int i=0;i<64;i++)
            _cells[i]=add(_root,CGRectMake(barX+cell*i,height-barY-barHeight,cell,barHeight));
        _line=add(_root,CGRectMake(chartX,height-barY-barHeight,chartWidth,barHeight));
        _line.magnificationFilter=kCAFilterNearest;
        _line.minificationFilter=kCAFilterNearest;
        id caption=bitmap(1000,foot,^{
            fill(0,0,1000,foot,0x142741);
            text(@"测试面板只更新示例内容。请勿在面板上操作，停止测试或断开连接即可移除。",0,9,13,0xD5E4F5);
        });
        if (!caption) return NO;
        add(_root,CGRectMake(32,0,1000,foot),caption);
        for (int i=0;i<32;i++) {
            auto bar=add(_root,CGRectMake(tailX+cell*i,height-tailY-barHeight,cell,barHeight));
            bar.backgroundColor=((trailer>>(31-i))&1)?NSColor.whiteColor.CGColor:NSColor.blackColor.CGColor;
        }
        [self compose:phase];
    } @finally {[CATransaction commit];}
    if (!correctOutput(d,rate) || !sameScreen(screen,d) || !NSEqualRects(_panel.frame,panelFrame())) return NO;
    _started=_last=CACurrentMediaTime();
    // NSPanel is nonactivating and cannot become key/main. No application
    // activation, Space switch, simulated input or changes to other windows.
    [_panel orderFront:nil];
    if ([self state]==SceneState::expired) return NO;
    [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(conditionChanged:)
        name:NSApplicationDidChangeScreenParametersNotification object:nil];
    [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(conditionChanged:)
        name:NSWindowDidChangeOcclusionStateNotification object:_panel];
    auto notifications=NSWorkspace.sharedWorkspace.notificationCenter;
    for (NSString *name in @[NSWorkspaceSessionDidResignActiveNotification,
                             NSWorkspaceWillSleepNotification,NSWorkspaceScreensDidSleepNotification])
        [notifications addObserver:self selector:@selector(conditionChanged:) name:name object:nil];
    __weak URFlashScene *weakSelf=self;
    _watch=[NSTimer timerWithTimeInterval:.25 repeats:YES block:^(NSTimer *timer) {
        URFlashScene *scene=weakSelf;
        if (!scene || currentScene!=scene) { [timer invalidate];return; }
        (void)ur_flash_scene_live();
    }];
    [NSRunLoop.mainRunLoop addTimer:_watch forMode:NSRunLoopCommonModes];
    return YES;
}

- (SceneState)state {
    const double now=CACurrentMediaTime();
    if (!_panel || NSApp.isHidden || _panel.isKeyWindow || _panel.isMainWindow ||
        now-_started>=maxLife || now-_last>=maxIdle ||
        !NSEqualRects(_panel.frame,panelFrame()) || !sameScreen(_panel.screen,_display) ||
        !correctOutput(_display,_rate)) return SceneState::expired;
    // AppKit can deliver the first occlusion update on the next run-loop
    // turn. Never wait through a later loss of visibility or a display change.
    if (_panel.isVisible && _panel.isOnActiveSpace && (_panel.occlusionState&NSWindowOcclusionStateVisible)) {
        _hasBeenVisible=YES;
        return SceneState::ready;
    }
    return !_hasBeenVisible && now-_started<1.0 ? SceneState::pending : SceneState::expired;
}
- (BOOL)selectPhase:(uint32_t)phase {
    if ([self state]!=SceneState::ready) return NO;
    [CATransaction begin];
    @try {
        [CATransaction setDisableActions:YES];
        [self compose:phase];
    } @finally {[CATransaction commit];}
    _last=CACurrentMediaTime();
    return YES;
}
- (BOOL)step:(uint32_t)value {
    if ([self state]!=SceneState::ready) return NO;
    [CATransaction begin];
    @try {
        [CATransaction setDisableActions:YES];
        _events++;
        [self mark:value];
    } @finally {[CATransaction commit];}
    _last=CACurrentMediaTime();
    return YES;
}
- (void)conditionChanged:(NSNotification *)note {
    // Workspace notifications need not originate on AppKit's main thread.
    // Recheck redundant layout notifications, but always stop on sleep or
    // session loss. A delayed notification can only affect its original panel.
    const bool revalidate=[note.name isEqualToString:NSApplicationDidChangeScreenParametersNotification] ||
        [note.name isEqualToString:NSWindowDidChangeOcclusionStateNotification];
    __weak URFlashScene *weakSelf=self;
    void (^handle)(void)=^{
        URFlashScene *scene=weakSelf;
        if (!scene || currentScene!=scene) return;
        if (revalidate) (void)ur_flash_scene_live();
        else ur_flash_scene_stop();
    };
    if (NSThread.isMainThread) handle();
    else dispatch_async(dispatch_get_main_queue(),handle);
}
- (void)finish {
    [_watch invalidate];
    _watch=nil;
    [NSNotificationCenter.defaultCenter removeObserver:self];
    [NSWorkspace.sharedWorkspace.notificationCenter removeObserver:self];
    [_panel orderOut:nil];
    [_panel close];
    _panel=nil;
}
@end

void ur_flash_scene_stop(void) {
    if (!NSThread.isMainThread || !currentScene) return;
    @autoreleasepool {
        URFlashScene *old=currentScene;
        currentScene=nil;
        [old finish];
    }
}

bool ur_flash_scene_start(uint32_t display,uint32_t phase,uint32_t hz) {
    if (!NSThread.isMainThread || currentScene || phase<1 || phase>4) return false;
    @autoreleasepool {
        @try {
            currentScene=[URFlashScene new];
            if ([currentScene start:display phase:phase rate:hz]) return true;
        } @catch (NSException *exception) {}
        ur_flash_scene_stop();
        return false;
    }
}
bool ur_flash_scene_set(uint32_t phase) {
    if (!NSThread.isMainThread || !currentScene || phase<1 || phase>4) return false;
    @autoreleasepool {
        @try { if ([currentScene selectPhase:phase]) return true; } @catch (NSException *exception) {}
        ur_flash_scene_stop();
        return false;
    }
}
bool ur_flash_scene_event(uint32_t event) {
    if (!NSThread.isMainThread || !currentScene || !event) return false;
    @autoreleasepool {
        @try { if ([currentScene step:event]) return true; } @catch (NSException *exception) {}
        ur_flash_scene_stop();
        return false;
    }
}
bool ur_flash_scene_live(void) {
    if (!NSThread.isMainThread || !currentScene) return false;
    @autoreleasepool {
        @try {
            const auto state=[currentScene state];
            if (state!=SceneState::expired) return state==SceneState::ready;
        } @catch (NSException *exception) {}
        ur_flash_scene_stop();
        return false;
    }
}
