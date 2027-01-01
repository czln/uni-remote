#pragma once

#include <stdint.h>
#ifndef __cplusplus
#include <stdbool.h>
#endif

// Shared compile-time C ABI contract between macOS (UniVideo.dylib) and
// Windows (UniVideo.dll). Both Bridge.mm and BridgeWin.cpp include this header
// so Clang and MSVC enforce exact symbol and signature parity at compile time
// with zero runtime overhead.
//
// JS FFI bindings:
//   - src/main/native-video.cjs  (shared video & control plane)
//   - src/main/win-display.cjs   (Windows virtual display plane)

#ifdef __cplusplus
#define UR_BRIDGE_EXTERN_C extern "C"
#else
#define UR_BRIDGE_EXTERN_C
#endif

#if defined(_WIN32)
#define UR_BRIDGE_EXPORT __declspec(dllexport)
#elif defined(__APPLE__) || defined(__GNUC__) || defined(__clang__)
#define UR_BRIDGE_EXPORT __attribute__((visibility("default")))
#else
#define UR_BRIDGE_EXPORT
#endif

#define UR_BRIDGE_API UR_BRIDGE_EXTERN_C UR_BRIDGE_EXPORT

// Opaque endpoint handle; each platform defines struct UrEndpoint privately in
// its bridge translation unit (native/mac/Bridge.mm, native/win/BridgeWin.cpp).
#ifdef __cplusplus
struct UrEndpoint;
#else
typedef struct UrEndpoint UrEndpoint;
#endif

// ---------------------------------------------------------------------------
// Cross-platform shared C ABI (implemented on both macOS and Windows)
// ---------------------------------------------------------------------------

UR_BRIDGE_API uint32_t ur_version(void);

UR_BRIDGE_API UrEndpoint *ur_open(
    uint64_t view, uint32_t display,
    int w, int h, int fps, int kbps, bool hevc,
    int *fd);

UR_BRIDGE_API UrEndpoint *ur_open_direct_host(
    uint32_t display,
    int w, int h, int fps, int kbps, bool hevc,
    const char *localIP, const char *remoteIP,
    const uint8_t *certDer, uint32_t certLen,
    const uint8_t *rawKey, uint32_t rawKeyLen,
    const uint8_t *peerPin, const uint8_t *proof,
    uint16_t *boundPort);

UR_BRIDGE_API void ur_start(UrEndpoint *endpoint);
UR_BRIDGE_API int ur_status(UrEndpoint *endpoint);
UR_BRIDGE_API void ur_close(UrEndpoint *endpoint);
UR_BRIDGE_API int ur_metrics(UrEndpoint *endpoint, void *out, int capacity);
UR_BRIDGE_API uint32_t ur_input(UrEndpoint *endpoint, uint32_t marker);

UR_BRIDGE_API void ur_source_hz(UrEndpoint *endpoint, double hz);
// Desktop host only. 0 unchanged, 1 updated, negative on error. Initialize *ioSeq to 0.
// outMeta[7] = visible, CursorStd, pixel width/height, DIP hotspot x/y * 100,
// pixels per DIP * 100. Custom shapes use at most 128*128*4 straight RGBA bytes.
UR_BRIDGE_API int ur_cursor_poll(UrEndpoint *endpoint, uint64_t *ioSeq, int32_t *outMeta,
                                 uint64_t *outHash, uint8_t *outRgba, int rgbaCapacity);
UR_BRIDGE_API bool ur_use_local_cursor(UrEndpoint *endpoint);
UR_BRIDGE_API bool ur_use_latest_frame(UrEndpoint *endpoint);
UR_BRIDGE_API bool ur_use_single_slot_encoder(UrEndpoint *endpoint);
UR_BRIDGE_API void ur_enable_still_recovery(UrEndpoint *endpoint);
UR_BRIDGE_API bool ur_enable_audio(UrEndpoint *endpoint);
UR_BRIDGE_API bool ur_enable_hdr(UrEndpoint *endpoint);

UR_BRIDGE_API bool ur_tcp(int socket, uint64_t *out);
UR_BRIDGE_API void ur_layout(
    UrEndpoint *endpoint,
    double x, double y, double w, double h,
    double hx, double hy, double hw, double hh);
UR_BRIDGE_API void ur_layout_overlays(
    UrEndpoint *endpoint, double x, double y, double width, double height,
    double holeX, double holeY, double holeWidth, double holeHeight,
    double chromeX, double chromeY, double chromeWidth, double chromeHeight);
UR_BRIDGE_API void ur_sync(UrEndpoint *endpoint, bool enabled);

// The view is an NSView* on macOS and the Electron window's HWND on Windows.
UR_BRIDGE_API UrEndpoint *ur_open_direct_viewer(
    uint64_t view,
    int w, int h, int fps, int kbps, bool hevc,
    const char *localIP, const char *remoteIP, uint16_t port,
    const uint8_t *certDer, uint32_t certLen,
    const uint8_t *rawKey, uint32_t rawKeyLen,
    const uint8_t *peerPin, const uint8_t *proof);

UR_BRIDGE_API bool ur_viewer_set_audio(UrEndpoint *endpoint, bool enabled, float volume);
UR_BRIDGE_API bool ur_viewer_hdr(uint64_t view);

// macOS-only C ABI exports (native/mac/Bridge.mm).
#ifdef __APPLE__
UR_BRIDGE_API int ur_window_screen_metrics(void *nsViewHandle, double *out7);
UR_BRIDGE_API bool ur_display_hdr(uint32_t display);

#if !defined(UR_FIXTURE) && !defined(UR_WINDOW_FIXTURE)
UR_BRIDGE_API UrEndpoint *ur_open_login(uint32_t display, int w, int h, int *fd);
UR_BRIDGE_API UrEndpoint *ur_open_login_viewer(uint64_t view, int w, int h, int *fd);
UR_BRIDGE_API bool ur_login_visible(UrEndpoint *endpoint);
UR_BRIDGE_API bool ur_login_layout_pending(UrEndpoint *endpoint);
UR_BRIDGE_API int ur_login_owner(UrEndpoint *endpoint);
UR_BRIDGE_API bool ur_confirm_login_window(UrEndpoint *endpoint);
UR_BRIDGE_API bool ur_login_source_ready(UrEndpoint *endpoint);
#endif

UR_BRIDGE_API bool ur_responsive_media(int fd);
UR_BRIDGE_API bool ur_control_qos(int fd);

#if !defined(UR_SYSTEM_LOGIN_ONLY)
UR_BRIDGE_API void ur_hud_overlay(
    UrEndpoint *endpoint,
    const uint8_t *bgra, int texW, int texH,
    double x, double y, double w, double h);
#endif

#ifdef UR_FLASH_LAB
UR_BRIDGE_API bool ur_flash_enable(UrEndpoint *endpoint, uint32_t mode);
UR_BRIDGE_API uint32_t ur_flash_visibility(UrEndpoint *endpoint);
UR_BRIDGE_API void ur_flash_mark(UrEndpoint *endpoint, uint32_t id);
UR_BRIDGE_API void ur_flash_reset(UrEndpoint *endpoint);
UR_BRIDGE_API int ur_flash_report(UrEndpoint *endpoint, void *out, int capacity);
#endif

#endif // __APPLE__

// ---------------------------------------------------------------------------
// Windows-only virtual display C ABI exports (native/win/BridgeWin.cpp)
// ---------------------------------------------------------------------------
#ifdef _WIN32
// The ordinary viewer and the SYSTEM-only login host use separate endpoints.
// Both use the per-session authenticated TLS media stream in the main process.
UR_BRIDGE_API bool ur_win_login_available(void);
UR_BRIDGE_API UrEndpoint *ur_win_open_login_host(int w, int h);
UR_BRIDGE_API bool ur_login_source_ready(UrEndpoint *endpoint);
UR_BRIDGE_API bool ur_confirm_login_window(UrEndpoint *endpoint);
UR_BRIDGE_API int32_t ur_win_login_input(UrEndpoint *endpoint, int32_t kind, int32_t p1, int32_t p2, int32_t p3, uint32_t flags);
UR_BRIDGE_API UrEndpoint *ur_win_open_login_viewer(uint64_t view, int w, int h);
UR_BRIDGE_API int ur_win_login_receive(UrEndpoint *endpoint, const uint8_t *bytes, int length);
UR_BRIDGE_API int ur_win_login_feedback(UrEndpoint *endpoint, uint8_t *out, int capacity);
UR_BRIDGE_API bool ur_login_visible(UrEndpoint *endpoint);
UR_BRIDGE_API bool ur_win_login_can_control(UrEndpoint *endpoint);
UR_BRIDGE_API bool ur_win_login_layout_pending(UrEndpoint *endpoint);


// macOS declares its own ur_display_* symbols in native/mac/Display.h with
// platform-native pointer handles; Windows exports uint64_t handle/token APIs
// directly from UniVideo.dll for src/main/win-display.cjs.
UR_BRIDGE_API bool ur_display_supported(void);
UR_BRIDGE_API uint64_t ur_display_open(int w, int h, int fps);
UR_BRIDGE_API uint64_t ur_display_open_ex(int w, int h, int fps, bool exclusive);
UR_BRIDGE_API uint32_t ur_display_id(uint64_t handle);
UR_BRIDGE_API double ur_display_hz(uint64_t handle);
UR_BRIDGE_API int ur_display_promote(uint64_t handle);
UR_BRIDGE_API bool ur_display_valid(uint64_t handle);
UR_BRIDGE_API bool ur_display_verify(uint64_t handle, int w, int h, int fps);
UR_BRIDGE_API uint64_t ur_display_retire(uint64_t handle);
UR_BRIDGE_API int ur_display_restore_state(uint64_t token);
UR_BRIDGE_API bool ur_display_waiting(uint64_t token);
UR_BRIDGE_API bool ur_win_hdr_supported(bool virtualDisplay, uint32_t displayId);
UR_BRIDGE_API bool ur_win_vdd_set_hdr(bool enable);

// Windows desktop / UAC / Service Mode / Input / Elevation C ABI exports.
// ur_win_desktop_state returns:
//   0 = Normal, 1 = UacBlocked, 2 = Locked, 3 = SecureDesktopActive
//   (when endpoint == nullptr, probes current process/session state directly).
UR_BRIDGE_API int32_t ur_win_desktop_state(UrEndpoint *endpoint);
UR_BRIDGE_API bool ur_win_is_service_host(void);
UR_BRIDGE_API bool ur_win_input_init(void);
// kind: 1 = mouse (p1=dx, p2=dy, p3=mouseData, flags=dwFlags),
//       2 = key   (p1=wVk, p2=wScan, p3=0, flags=dwFlags).
// Returns: 1 = sent, 0 = dropped/blocked, -1 = locked/not-init.
UR_BRIDGE_API int32_t ur_win_input_send(
    int32_t kind, int32_t p1, int32_t p2, int32_t p3, uint32_t flags);
UR_BRIDGE_API void ur_win_input_shutdown(void);
// Launches exePathUtf8 with argsUtf8 via ShellExecuteExW(L"runas", ...) with
// SEE_MASK_NOCLOSEPROCESS | SEE_MASK_FLAG_NO_UI and waits up to timeoutMs.
// Returns child exit code (>= 0), -2 on ERROR_CANCELLED, -1 on error/timeout.
UR_BRIDGE_API int32_t ur_win_run_elevated(
    const char *exePathUtf8, const char *argsUtf8, uint32_t timeoutMs);

#endif // _WIN32
