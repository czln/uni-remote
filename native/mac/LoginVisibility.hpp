#pragma once
#include "../common/LoginVisibility.hpp"

namespace ur {
// AppKit moves the content view between Spaces during native fullscreen.
// Window visibility is independent of whether the remote frame is valid.
// Called on the main thread, with no images or input retained here.
class LoginViewport {
    uint64_t movingUntil=0,settlingUntil=0;
public:
    enum class State { unavailable, pending, visible };
    void willChange(uint64_t now) {
        // AppKit reports fullscreen failure to the NSWindow delegate (owned
        // by Electron), not via a did-fail notification. Keep a bounded pause
        // if the matching did-change notification never arrives.
        movingUntil=now+3000000;
        settlingUntil=0;
    }
    void didChange(uint64_t now) {
        movingUntil=0;
        settlingUntil=now+1000000;
    }
    State state(uint64_t now,bool frameValid,bool attached,bool drawable) const {
        if (!frameValid) return State::unavailable;
        if (now<movingUntil) return State::pending;
        // AppKit may finish moving the window before reattaching its view.
        if (!attached) return now<settlingUntil ? State::pending : State::unavailable;
        return drawable ? State::visible : State::pending;
    }
};
}

#ifdef __OBJC__
#include <CoreVideo/CoreVideo.h>

namespace ur {
// Only the verified login capture and its matching viewer call this. Never
// copy a plane, derive a report, or leave a buffer locked while encoding it.
inline bool loginDetail(CVPixelBufferRef image,bool highResolution=false) {
    constexpr auto access=kCVPixelBufferLock_ReadOnly;
    if (!image || CVPixelBufferGetPlaneCount(image)!=2 ||
        CVPixelBufferGetPixelFormatType(image)!=kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange ||
        CVPixelBufferLockBaseAddress(image,access)!=kCVReturnSuccess) return false;
    const bool detail=loginHasDetail(
        static_cast<const uint8_t *>(CVPixelBufferGetBaseAddressOfPlane(image,0)),
        CVPixelBufferGetBytesPerRowOfPlane(image,0),CVPixelBufferGetWidthOfPlane(image,0),
        CVPixelBufferGetHeightOfPlane(image,0),highResolution);
    return CVPixelBufferUnlockBaseAddress(image,access)==kCVReturnSuccess && detail;
}
} // namespace ur
#endif
