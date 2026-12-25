#pragma once
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#include "Preview.hpp"
namespace preview {
// Pinned local probe only. Changed identities always invalidate the stream.
int checkBoundWindow(const Source& expected);
Result observe(Role role,SCShareableContent *inventory,Strategy strategy);
SCContentFilter *restrictedFilter(SCShareableContent *inventory,const Source& expected,
                                  SCStreamConfiguration **settings);
}
