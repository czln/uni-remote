#pragma once
#include <stdbool.h>
#include <stdint.h>
#include <CoreVideo/CVPixelBuffer.h>

#ifdef __cplusplus
extern "C" {
#endif

// A single, explicitly approved desktop trial only. The owner must call
// stop on session teardown, before retiring the virtual display. All five
// functions require the AppKit main thread. An event is just an ordinal.
// 1 typing, 2 moving a card, 3 scrolling, 4 continuous graphics.
__attribute__((visibility("default"))) bool ur_flash_scene_start(uint32_t displayID, uint32_t phase, uint32_t hz);
__attribute__((visibility("default"))) bool ur_flash_scene_set(uint32_t phase);
__attribute__((visibility("default"))) bool ur_flash_scene_event(uint32_t eventID);
__attribute__((visibility("default"))) void ur_flash_scene_stop(void);
__attribute__((visibility("default"))) bool ur_flash_scene_live(void);

// Call only on decoded NV12 buffers for this approved experiment. Never
// use on authentication frames or on ordinary desktop sessions. No image
// data is retained. 0 means no event or an invalid marker. Sharpness is
// average 1/2-pixel stripe contrast (percent), -1 if invalid. Sample once
// per new marker, not once per repeated presentation.
__attribute__((visibility("default"))) uint32_t ur_flash_scene_read(CVPixelBufferRef nv12);
__attribute__((visibility("default"))) double ur_flash_scene_sharpness(CVPixelBufferRef nv12);

#ifdef __cplusplus
}
#endif
