#import "PatternView.h"
#import <QuartzCore/QuartzCore.h>

@implementation URPattern {
    CALayer *_rows, *_cursor;
    NSColor *_background;
    CADisplayLink *_link;
    CFTimeInterval _start;
}

- (instancetype)initWithFrame:(NSRect)frameRect {
    if (!(self=[super initWithFrame:frameRect])) return nil;
    _redrawEachFrame=YES;
    return self;
}

- (instancetype)initWithCoder:(NSCoder *)coder {
    if (!(self=[super initWithCoder:coder])) return nil;
    _redrawEachFrame=YES;
    return self;
}

- (BOOL)isFlipped {return YES;}

- (void)begin {
    self.wantsLayer=YES;
    _background=[NSColor colorWithSRGBRed:.05 green:.14 blue:.2 alpha:1];
    self.layer.backgroundColor=_background.CGColor;
    self.layer.masksToBounds=YES;
    CGFloat width=self.bounds.size.width,height=self.bounds.size.height;
    CGFloat rowHeight=29,cycle=58*16;
    CGFloat total=height+cycle+2;
    NSImage *img=[[NSImage alloc] initWithSize:NSMakeSize(width,total)];
    [img lockFocusFlipped:YES];
    NSDictionary *attrs=@{NSFontAttributeName:[NSFont monospacedDigitSystemFontOfSize:15 weight:NSFontWeightRegular],
                          NSForegroundColorAttributeName:NSColor.whiteColor};
    for(int row=0;row<total/rowHeight+1;row++){
        NSColor *c=row%2?[NSColor colorWithSRGBRed:.12 green:.25 blue:.35 alpha:1]:[NSColor colorWithSRGBRed:.08 green:.19 blue:.27 alpha:1];
        [c setFill];NSRectFill(NSMakeRect(0,row*rowHeight,width,rowHeight-1));
        for(CGFloat x=20;x<width;x+=545){
            NSString *s=[NSString stringWithFormat:@"%03d　 Uni Remote  ·  主屏采集测试　   104.60　   12,305　   局域网",row%32+1];
            [s drawAtPoint:NSMakePoint(x,row*rowHeight+4) withAttributes:attrs];
        }
    }
    [img unlockFocus];
    _rows=[CALayer layer];
    _rows.frame=CGRectMake(0,0,width,total);
    _rows.contents=(__bridge id)[img CGImageForProposedRect:NULL context:nil hints:nil];
    [self.layer addSublayer:_rows];
    _cursor=[CALayer layer];
    _cursor.frame=CGRectMake(0,0,12,height);
    _cursor.backgroundColor=[NSColor colorWithSRGBRed:.2 green:.87 blue:.68 alpha:1].CGColor;
    [self.layer addSublayer:_cursor];
    _link=[self displayLinkWithTarget:self selector:@selector(advance:)];
    [_link addToRunLoop:NSRunLoop.mainRunLoop forMode:NSRunLoopCommonModes];
}
- (void)advance:(CADisplayLink *)link {
    if(!_start)_start=link.timestamp;
    double t=link.timestamp-_start;
    _frames++;
    // Marking the view dirty each frame keeps macOS compositor / ScreenCaptureKit
    // delivering full refresh-rate frames; transform-only sublayer animation can be
    // paced down to 60 Hz after ~20 s on 120 Hz virtual displays.
    if(_redrawEachFrame)[self setNeedsDisplay:YES];
    [CATransaction begin];[CATransaction setDisableActions:YES];
    _rows.transform=CATransform3DMakeTranslation(0,-floor(fmod(t*350.,58.*16.)),0);
    _cursor.transform=CATransform3DMakeTranslation(floor(fmod(t/1.5,1.)*(self.bounds.size.width-12)),0,0);
    [CATransaction commit];
}
- (void)drawRect:(NSRect)dirty {
    if(!_redrawEachFrame || !_background)return;
    [_background setFill];
    NSRectFill(dirty);
}
- (void)end {[_link invalidate];_link=nil;}
@end
