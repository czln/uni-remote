#pragma once
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif
// These calls run only on the AppKit main thread. The holder is the sole
// owner of its transient display. Close it after stopping media and input.
bool ur_display_supported(void);
bool ur_display_headless(void);
// A display that this process already released can remain drawable until
// WindowServer handles a deferred hotplug. It must not be borrowed again.
bool ur_display_retiring_headless(void);
// A sleeping physical primary is not a headless topology. The optional
// single active Uni Remote companion is reusable only at the requested mode.
bool ur_display_sleeping_primary(uint32_t expected);
void *ur_display_open_sleeping(uint32_t expected,int width,int height,int hz);
// Hold only across the authorized remote-activity request. The checked
// constructor borrows the token and copies its original layout on success.
// Close the token on all paths, including cancellation or failed open.
void *ur_display_sleep_snapshot(uint32_t expected);
void ur_display_sleep_snapshot_close(void *token);
void *ur_display_open_checked(void *token,int width,int height,int hz);
void *ur_display_open(int width,int height,int hz);
// Explicit desktop roles. Only the headless holder may move an origin.
void *ur_display_open_headless(int width,int height,int hz);
uint32_t ur_display_main(void);
void *ur_display_open_extension(uint32_t main,int width,int height,int hz);
int ur_display_extension_state(void *holder);
bool ur_display_extension_bound(void *holder);
uint32_t ur_display_id(void *holder);
// Nominal source refresh, distinct from the requested transport frame rate.
int ur_display_hz(void *holder);
// 1 means verified primary, 0 still pending, -1 failed or externally
// changed, -2 accepted by CoreGraphics but repeatedly read back unchanged.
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
