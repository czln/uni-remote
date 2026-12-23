#pragma once
#import <Foundation/Foundation.h>
#include <cstdint>

// Syntax and vocabulary only. The caller must still check the peer, consent,
// session phase and authorization of every operation, including display use.
enum class URWireKind { invalid, hello, ping, pong, bye, start, watching, input, confirmed };
enum class URAction : uint32_t { none, reset, move, press, release, keyDown, keyUp };
struct URDecoded {
    URWireKind kind=URWireKind::invalid;
    URAction action=URAction::none;
    uint32_t key=0;
    double x=0, y=0;
    bool independentDisplay=false;  // hello capability
    bool loginDisplay=false;        // start opt-in
    uint32_t loginMode=0;           // 0 = no display request, 1 = legacy default
};

URDecoded URDecodeLine(NSData *line);
bool URLoginKey(uint32_t macKeyCode);
