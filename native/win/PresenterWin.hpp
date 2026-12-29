#pragma once

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <d3d11.h>

#include "Packet.hpp"

#include <cstdint>
#include <memory>

namespace ur::win {

// The render worker exclusively owns the presenter. The window thread owns
// the child HWND and must continue pumping messages during DXGI teardown.
class PresenterWin final {
public:
    PresenterWin() noexcept;
    ~PresenterWin();
    PresenterWin(const PresenterWin &) = delete;
    PresenterWin &operator=(const PresenterWin &) = delete;

    static bool supportsHdr(uint64_t parentHwnd) noexcept;

    bool open(HWND child, ID3D11Device *device, const StreamFormat &format);
    void close() noexcept;

    // Width and height describe the aspect-fitted child in physical pixels.
    // A deferred draw (occlusion, resize, or backpressure) is recoverable.
    // Retrying redraw needs neither the decoder's sample nor another packet.
    bool present(ID3D11Texture2D *texture, uint32_t slice,
                 uint32_t width, uint32_t height, bool sync);
    bool presentPlanes(ID3D11Texture2D *luma, ID3D11Texture2D *chroma,
                       uint32_t width, uint32_t height, bool sync);
    bool redraw(uint32_t width, uint32_t height, bool sync);
    bool lastPresented() const noexcept;
    bool outputHdr() const noexcept;

#ifdef UR_VIEWER_PRESENT_TEST
    // Run the production copy and shader pipeline with no window or display.
    // The borrowed render target is invalidated on resize or close.
    bool openOffscreen(ID3D11Device *device, const StreamFormat &format,
                       bool outputHdr = false);
    ID3D11Texture2D *offscreenTarget() const noexcept;
#endif

private:
    struct State;
    std::unique_ptr<State> state_;
};

} // namespace ur::win
