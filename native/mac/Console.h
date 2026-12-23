#pragma once
#import <ScreenCaptureKit/ScreenCaptureKit.h>

#ifdef __cplusplus
extern "C" {
#endif
int ur_console_flags(void);
bool ur_console_matches(bool authentication);
SCContentFilter *ur_login_filter(SCShareableContent *content,SCDisplay *source,pid_t *owner,CGWindowID *window);
bool ur_login_target(pid_t owner,CGWindowID window,CGDirectDisplayID primary);
#ifdef __cplusplus
}
#endif
