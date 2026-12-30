#pragma once
#include "ChannelWin.hpp"
#include "DesktopStateWin.hpp"
#include "LoginPacketsWin.hpp"
#include <thread>

namespace ur::win {
// Independent of ordinary desktop/UAC capture. No audio, telemetry, local
// cursor, clipboard, display mode changes or fallback to the user desktop.
class LoginHostWin final {
    LinkWin link_;
    LoginApproval approval_;
    LoginPacketsWin packets_;
    std::thread worker_;
    int run();
public:
    LoginHostWin(LinkWin link,LockTarget target):link_(std::move(link)),approval_{target} {}
    ~LoginHostWin();
    void start();
    bool ready() const;
    bool confirm();
    int receive(const uint8_t *bytes,int length);
    int output(uint8_t *bytes,int capacity);
    int input(int kind,int p1,int p2,int p3,uint32_t flags);
};
} // namespace ur::win
