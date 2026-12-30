#pragma once
#include "../common/LoginVisibility.hpp"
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
