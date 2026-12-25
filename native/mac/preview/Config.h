#pragma once
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#include "Preview.hpp"

namespace preview {
// Sizing only for the restricted preview. The negotiated desktop profile
// belongs to the next connection and cannot influence this configuration.
inline SCStreamConfiguration *configuration(Rect bounds) {
    const auto size=previewSize(bounds);
    if (!size) return nil;
    SCStreamConfiguration *config=[SCStreamConfiguration new];
    config.width=size->width;
    config.height=size->height;
    config.minimumFrameInterval=CMTimeMake(1,30);
    config.pixelFormat=kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange;
    config.queueDepth=3;
    config.preservesAspectRatio=YES;
    config.showsCursor=NO;
    config.capturesAudio=NO;
    if (@available(macOS 14.2,*)) config.includeChildWindows=NO;
    else return nil;
    config.ignoreShadowsSingleWindow=YES;
    config.ignoreShadowsDisplay=YES;
    if (@available(macOS 15.0,*)) config.captureMicrophone=NO;
    return config;
}
} // namespace preview
