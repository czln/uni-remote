#pragma once
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#include "Preview.hpp"
#ifndef UR_SYSTEM_LOGIN_ONLY
#include "Wallpaper.hpp"
#endif
namespace preview {
#ifdef UR_SYSTEM_LOGIN_ONLY
// Distinct from a match. Only an already streaming login host may narrow
// its filter after this result. All other callers require an exact match.
inline constexpr int boundNoticeDismissed=3;
#else
SCContentFilter *addLockedWallpaper(SCShareableContent *inventory,const Source& source,
                                    SCContentFilter *original,std::optional<Wallpaper>& selected);
bool checkWallpaper(const Wallpaper& background,const Source& source);
#endif
// Pinned local probe only. Changed identities always invalidate the stream.
int checkBoundWindow(const Source& expected);
Result observe(Role role,SCShareableContent *inventory,Strategy strategy,CGDirectDisplayID target=0);
SCContentFilter *restrictedFilter(SCShareableContent *inventory,const Source& expected,
                                  SCStreamConfiguration **settings);
}
