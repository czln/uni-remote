#pragma once
#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <limits>
#ifdef __OBJC__
#include <CoreVideo/CoreVideo.h>
#endif

namespace ur {
// A conservative blank-frame guard, never evidence of a password field,
// system identity or successful authentication. Inspect luma in place and
// return only a boolean. Ignore padding, compression noise and flat bars.
inline bool loginHasDetail(const uint8_t *plane,size_t stride,size_t width,size_t height) noexcept {
    if (!plane || width<16 || height<16 || width>1920 || height>1080 || stride<width ||
        stride>std::numeric_limits<size_t>::max()/height) return false;
    const size_t dx=std::max<size_t>(1,width/320),dy=std::max<size_t>(1,height/180);
    const size_t x0=width/16,y0=height/16;
    unsigned horizontal=0,vertical=0;
    const auto contrast=[](int a,int b) { return a-b>=24 || b-a>=24; };
    for (size_t y=y0+dy;y<height-y0;y+=dy) {
        const auto row=plane+y*stride,above=plane+(y-dy)*stride;
        for (size_t x=x0+dx;x<width-x0;x+=dx) {
            horizontal+=contrast(row[x],row[x-dx]);
            vertical+=contrast(row[x],above[x]);
            if (horizontal>=12 && vertical>=12) return true;
        }
    }
    return false;
}

#ifdef __OBJC__
// Only the verified login capture and its matching viewer call this. Never
// copy a plane, derive a report, or leave a buffer locked while encoding it.
inline bool loginDetail(CVPixelBufferRef image) {
    constexpr auto access=kCVPixelBufferLock_ReadOnly;
    if (!image || CVPixelBufferGetPlaneCount(image)!=2 ||
        CVPixelBufferGetPixelFormatType(image)!=kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange ||
        CVPixelBufferLockBaseAddress(image,access)!=kCVReturnSuccess) return false;
    const bool detail=loginHasDetail(
        static_cast<const uint8_t *>(CVPixelBufferGetBaseAddressOfPlane(image,0)),
        CVPixelBufferGetBytesPerRowOfPlane(image,0),CVPixelBufferGetWidthOfPlane(image,0),
        CVPixelBufferGetHeightOfPlane(image,0));
    return CVPixelBufferUnlockBaseAddress(image,access)==kCVReturnSuccess && detail;
}
#endif

// Serialized on the SCStream capture queue. The first accepted image can
// already be in flight on the encoder or writer when a blank arrives.
// Never grant a second startup grace period after admitting any image.
class LoginCaptureGuard {
    enum class State { initial, waiting, admitted, ended };
    State state=State::initial;
public:
    enum class Action { startDeadline, discard, encode, stop };
    Action observe(bool detail) noexcept {
        if (state==State::ended) return Action::discard;
        if (detail) {
            state=State::admitted;
            return Action::encode;
        }
        if (state==State::admitted) {
            state=State::ended;
            return Action::stop;
        }
        if (state==State::waiting) return Action::discard;
        state=State::waiting;
        return Action::startDeadline;
    }
    bool expire() noexcept {
        if (state!=State::waiting) return false;
        state=State::ended;
        return true;
    }
};

// Accessed under the viewer lock. Only sequence fences and lifecycle flags
// survive a frame. An earlier Metal completion cannot undo a later blank.
class LoginVisibility {
    uint64_t newest=0,lastBlank=0,awaiting=0;
    bool shown=false,ended=false;
public:
    enum class Action { discard, draw, startDeadline, stop };
    Action decoded(uint64_t seq,bool detail) noexcept {
        if (ended || seq<=newest) return Action::discard;
        newest=seq;
        if (detail) {
            awaiting=0;
            return Action::draw;
        }
        lastBlank=seq;
        if (shown) {
            ended=true;
            return Action::stop;
        }
        if (awaiting) return Action::discard;
        awaiting=seq;
        return Action::startDeadline;
    }
    bool expire(uint64_t token) noexcept {
        if (!token || ended || awaiting!=token) return false;
        ended=true;
        return true;
    }
    bool presented(uint64_t seq) noexcept {
        if (ended || seq<=lastBlank || seq>newest) return false;
        shown=true;
        return true;
    }
    bool visible() const noexcept { return shown && !ended; }
};
}
