#pragma once
#include "ChannelWin.hpp"

#include <memory>
#include <string>
#ifdef UR_VIEWER_PRESENT_TEST
#include <functional>
struct ID3D11Texture2D;
#endif

namespace ur::win {

// Owned by the Electron UI thread. Input travels on the paired control
// channel. This endpoint only associates timing ordinals with video frames.
class ViewerWin final {
public:
    explicit ViewerWin(LinkWin link);
    ~ViewerWin();
    ViewerWin(const ViewerWin &) = delete;
    ViewerWin &operator=(const ViewerWin &) = delete;

    bool open(uint64_t parent);
    bool loginVisible() const;
    bool loginCanControl() const;
    bool loginLayoutPending() const;
    void enableStillRecovery();
    bool enableAudio();
    bool enableHdr();
    bool setAudio(bool enabled, float volume);
    void start();
    void stop();
    void layout(double x, double y, double w, double h,
                double hx, double hy, double hw, double hh,
                double cx = 0, double cy = 0, double cw = 0, double ch = 0);
    void sync(bool enabled);
    uint32_t input();
    std::string report();

#ifdef UR_VIEWER_PRESENT_TEST
    using Verify = std::function<bool(ID3D11Texture2D *, uint64_t)>;
    bool openOffscreen(const std::string &backend, Verify verify);
#endif

private:
    struct State;
    std::unique_ptr<State> state_;
};

} // namespace ur::win
