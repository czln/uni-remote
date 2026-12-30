#pragma once
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#include "Preview.hpp"
namespace preview {
// Pinned local probe only. Changed identities always invalidate the stream.
int checkBoundWindow(const Source& expected);
Result observe(Role role,SCShareableContent *inventory,Strategy strategy,CGDirectDisplayID target=0);
SCContentFilter *restrictedFilter(SCShareableContent *inventory,const Source& expected,
                                  SCStreamConfiguration **settings);
}
