#pragma once
#import <Foundation/Foundation.h>
#include <cstdint>
#include <array>
#include <iterator>

// Append-only pairs match LOGIN_MODES in src/main/session.cjs. These size
// only the explicitly requested headless display, never the login stream.
inline constexpr int URLoginDisplaySizes[][2]={
    {1920,1080},{2560,1600},{3024,1964},{3840,2160},{3520,1980}
};
inline constexpr uint32_t URLoginModeCount=2*std::size(URLoginDisplaySizes);
struct URLoginDisplayMode { int width,height,hz; };
constexpr URLoginDisplayMode URLoginDisplayForMode(uint32_t mode) {
    if (!mode || mode>URLoginModeCount) return {};
    const auto &size=URLoginDisplaySizes[(mode-1)/2];
    return {size[0],size[1],mode%2?60:120};
}

// Syntax and vocabulary only. The caller must still check the peer, consent,
// session phase and authorization of every operation, including display use.
// Only the broker sets the XPC wake bit after consuming a one-use challenge.
// No network display mode may contain it. A nil pipe with one of these
// statuses is a preparation result, never a valid video size.
inline constexpr uint32_t URConfirmedWake=0x80000000u, URNeedsWake=1, URMissingPhysical=2;
enum class URWireKind { invalid, hello, ping, pong, bye, start, watching, input, confirmed, wake };
enum class URAction : uint32_t { none, reset, move, press, release, keyDown, keyUp };
struct URDecoded {
    URWireKind kind=URWireKind::invalid;
    URAction action=URAction::none;
    uint32_t key=0;
    double x=0, y=0;
    std::array<unsigned char,16> wakeToken{};
    bool windowsController=false;
    bool independentDisplay=false;  // hello capability
    bool loginDisplay=false;        // start opt-in
    uint32_t loginMode=0;           // 0 = no display request, 1 = legacy default
};

URDecoded URDecodeLine(NSData *line);
bool URLoginKey(uint32_t macKeyCode);
