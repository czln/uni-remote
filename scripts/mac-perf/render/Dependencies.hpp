#pragma once
// Test-only interfaces for the GUI, resource reader and overlay manager.
// The benchmark renders a 16:9 NV12 video without HDR, metadata or overlays.
#import <AppKit/AppKit.h>
#include <SDL.h>
#include <array>
#include <algorithm>
#include <string>
#include <simd/simd.h>
#include <atomic>
#include <memory>
#include <cmath>
extern "C" {
#include <libavcodec/avcodec.h>
#include <libavutil/hwcontext.h>
}
constexpr int COLORSPACE_REC_601=0, COLORSPACE_REC_709=1, COLORSPACE_REC_2020=2;
constexpr int VIDEO_FORMAT_MASK_10BIT=2, VIDEO_FORMAT_MASK_YUV444=4, COLOR_RANGE_FULL=1;
constexpr int CAPABILITY_REFERENCE_FRAME_INVALIDATION_HEVC=4, CAPABILITY_REFERENCE_FRAME_INVALIDATION_AV1=8;
constexpr int WINDOW_STATE_CHANGE_SIZE=1, WINDOW_STATE_CHANGE_DISPLAY=2;
struct TestParameters { SDL_Window *window; int frameRate, videoFormat; bool testOnly,enableVsync; };
using PDECODER_PARAMETERS=TestParameters*;
struct WindowInfo { int stateChangeFlags; };
using PWINDOW_STATE_CHANGE_INFO=WindowInfo*;
namespace Overlay {
    enum OverlayType { OverlayDebug, OverlayStatusUpdate, OverlayMax };
    struct IOverlayRenderer { virtual void notifyOverlayUpdated(OverlayType)=0; };
}
struct Session {
    static Session *get() { static Session stub; return &stub; }
    Session& getOverlayManager() { return *this; }
    bool isOverlayEnabled(Overlay::OverlayType) {return false;}
    SDL_Surface *getUpdatedOverlaySurface(Overlay::OverlayType) {return nullptr;}
};
static inline std::string qgetenv(const char *key) {
    return std::string(getenv(key)?getenv(key):"");
}
#define qMin std::min
struct QString {
    NSString *data;
    static QString fromUtf8(NSString* s) {return {s};}
    NSString *toNSString() {return data;}
};
struct Path {
    static NSString *readDataFile(const char *file) {
        return [NSString stringWithContentsOfFile:[NSString stringWithUTF8String:file]
                                         encoding:NSUTF8StringEncoding error:nullptr];
    }
};
struct StreamUtils {
    static void scaleSourceToDestinationSurface(SDL_Rect *src,SDL_Rect *dst) {
        const double scale=std::min(double(dst->w)/src->w,double(dst->h)/src->h);
        int w=(int)lround(src->w*scale),h=(int)lround(src->h*scale);
        *dst={(dst->w-w)/2,(dst->h-h)/2,w,h};
    }
    static void screenSpaceToNormalizedDeviceCoords(SDL_FRect *r,int w,int h) {
        *r={r->x*2/w-1,1-(r->y+r->h)*2/h,r->w*2/w,r->h*2/h};
    }
    static void screenSpaceToNormalizedDeviceCoords(SDL_Rect *src,SDL_FRect *dst,int w,int h) {
        *dst={float(src->x),float(src->y),float(src->w),float(src->h)};
        screenSpaceToNormalizedDeviceCoords(dst,w,h);
    }
};
