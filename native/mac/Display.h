#pragma once
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif
// These calls run only on the AppKit main thread. The holder is the sole
// owner of its transient display. Close it after stopping media and input.
bool ur_display_supported(void);
bool ur_display_headless(void);
void *ur_display_open(int width,int height,int hz);
uint32_t ur_display_id(void *holder);
// Nominal source refresh, distinct from the requested transport frame rate.
int ur_display_hz(void *holder);
int ur_display_promote(void *holder);
bool ur_display_valid(void *holder);
// Closing drops the native holder synchronously. The token never references
// it and is safe to poll until the next holder is opened. 1 = restored,
// 0 = settling. -1 = layout changed, -2 = restore failed, -3 = invalid poll.
// While a temporary display remains online, keep polling for all three
// states: 2 = settling, 3 = layout changed, 4 = restore failed.
uint32_t ur_display_retire(void *holder);
int ur_display_restore_state(uint32_t token);
bool ur_display_waiting(void);
void ur_display_close(void *holder);
#ifdef __cplusplus
}
#endif
