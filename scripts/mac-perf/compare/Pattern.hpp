#pragma once
#include <CoreText/CoreText.h>
#include <CoreVideo/CoreVideo.h>
#include <memory>
#include <vector>

// Procedural, scrolling desktop-like content. This fixture never reads
// the real screen, system fonts other than Menlo, or user documents.
class URPattern {
    int w, h;
    CVPixelBufferPoolRef pool = nullptr;
    std::vector<uint8_t> y, uv, texture;
public:
    using Image = std::shared_ptr<__CVBuffer>;
    URPattern(int width,int height) : w(width), h(height), y(w*h*2), uv(w*h) {
        auto attrs = @{(__bridge id)kCVPixelBufferWidthKey:@(w),(__bridge id)kCVPixelBufferHeightKey:@(h),
                       (__bridge id)kCVPixelBufferPixelFormatTypeKey:@(kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange),
                       (__bridge id)kCVPixelBufferIOSurfacePropertiesKey:@{}};
        if (CVPixelBufferPoolCreate(NULL,NULL,(__bridge CFDictionaryRef)attrs,&pool)) abort();
        auto gray = CGColorSpaceCreateDeviceGray();
        CGContextRef ctx = CGBitmapContextCreate(y.data(),w,h,8,w,gray,kCGImageAlphaNone);
        CGColorSpaceRelease(gray);
        if (!ctx) abort();
        CTFontRef font = CTFontCreateWithName(CFSTR("Menlo"),21,NULL);
        NSDictionary *textAttrs = @{(__bridge id)kCTFontAttributeName:(__bridge id)font,
                                     (__bridge id)kCTForegroundColorFromContextAttributeName:@YES};
        for (int r = 0; r <= h/34; ++r) {
            bool dark = (r/11)%2;
            CGContextSetGrayFillColor(ctx,(dark ? 37 : 225) / 255.,1);
            CGContextFillRect(ctx,CGRectMake(0,r*34,w,34));
            CGContextSetGrayFillColor(ctx,(dark ? 57 : 205) / 255.,1);
            CGContextFillRect(ctx,CGRectMake(0,r*34,220+(r*791)%(w-220),32));
            CGContextSetGrayFillColor(ctx,(dark ? 222 : 27) / 255.,1);
            NSString *line = [NSString stringWithFormat:@"%04d   Session %05d     1536 x 864     |     Network   %03d.%d Mb/s     Render   %d ms    ",
                              r, (r*6197)%99991, (r*7)%120, r%10, r%17];
            NSAttributedString *label = [[NSAttributedString alloc] initWithString:line attributes:textAttrs];
            CTLineRef text = CTLineCreateWithAttributedString((__bridge CFAttributedStringRef)label);
            for (int x = 12; x < w; x += 1050) {
                CGContextSetTextPosition(ctx,x,r*34+8);
                CTLineDraw(text,ctx);
            }
            CFRelease(text);
        }
        CFRelease(font);
        CGContextRelease(ctx);
        for (int r = 0; r < h/2; ++r) {
            for (int x = 0; x < w; x += 2) {
                uv[r*w+x] = 128+((r/17 + x/280)%5 - 2)*6;
                uv[r*w+x+1] = 128+((r/17 + x/210)%5 - 2)*5;
            }
        }
        if (getenv("UR_MOTION")) {
            // A second, much harder workload. Text scrolls over textured panes
            // with independent parallax, changing occlusion and scene cuts.
            texture.resize(w*h*2);
            uint32_t seed=0x51ea193;
            for (int r=0;r<h;++r) {
                for (int x=0;x<w;++x) {
                    seed=1664525*seed+1013904223u;
                    const int n=(seed>>26)-32;
                    int b=70 + ((x/6 + r/7 + ((x^r)>>4))%105);
                    texture[r*2*w+x]=texture[r*2*w+x+w]=(uint8_t)(b+n);
                }
            }
        }
        memcpy(y.data()+w*h,y.data(),w*h);
        memcpy(uv.data()+w*h/2,uv.data(),w*h/2);
    }
    ~URPattern() { CFRelease(pool); }
    URPattern(const URPattern&) = delete;
    URPattern& operator=(const URPattern&) = delete;
    Image frame(int index) const {
        CVPixelBufferRef raw = nullptr;
        if (CVPixelBufferPoolCreatePixelBuffer(NULL,pool,&raw)) abort();
        Image image(raw,CVPixelBufferRelease);
        if (CVPixelBufferLockBaseAddress(raw,0)) abort();
        int top = (index*8)%h;
        for (int p=0; p<2; p++) {
            auto base = static_cast<uint8_t*>(CVPixelBufferGetBaseAddressOfPlane(raw,p));
            auto stride = CVPixelBufferGetBytesPerRowOfPlane(raw,p);
            const uint8_t *src = p ? uv.data()+top*w/2 : y.data()+top*w;
            for (int row=0; row<(h>>p); ++row) memcpy(base+row*stride,src+row*w,w);
            if (!p && !texture.empty()) {
                int scene=(index/90)%2;
                int left=w/4;
                for (int r=h/5;r<h;++r) {
                    int band=1+(4*r/h);
                    int dx=(index*(band*4+1)+scene*w/3)%w;
                    int dy=(r+index*band*3+scene*h/2)%h;
                    memcpy(base+r*stride+left,texture.data()+dy*w*2+dx,w*2/3);
                }
            }
            // Fixed toolbar and two independently moving foreground objects.
            for (int row=0; row<(64>>p); ++row) memset(base+row*stride,p?128:72,w);
            const int left = 2*((index*7)%((w-184)/2));
            for (int row=0; row<(156>>p); ++row) {
                auto target = base+(((h/3)>>p)+row)*stride+left;
                memset(target,p?155:169,160);
                if (!p && row>6 && row<149) memset(target+8,44+row,144);
            }
        }
        CVPixelBufferUnlockBaseAddress(raw,0);
        return image;
    }
};
