#pragma once
#import <ScreenCaptureKit/ScreenCaptureKit.h>

#ifdef __cplusplus
extern "C" {
#endif
int ur_console_flags(void);
#ifndef UR_SYSTEM_LOGIN_ONLY
bool ur_owns_desktop(void);
#endif
bool ur_console_matches(bool authentication);
// Read only. Never ask powerd to declare remote user activity.
int ur_output_state(void);
bool ur_primary_drawable(void);
int ur_physical_state(void);
bool ur_layout_permitted(void);
bool ur_bare_console(void);
bool ur_physically_detached(void);
SCContentFilter *ur_login_filter(SCShareableContent *content,SCDisplay *source,pid_t *owner,CGWindowID *window);
bool ur_login_target(pid_t owner,CGWindowID window,CGDirectDisplayID primary);
#ifdef __cplusplus
}
#endif
