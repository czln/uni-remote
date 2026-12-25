#pragma once
#include <CoreGraphics/CoreGraphics.h>
#include <stdbool.h>
#include "ExternalOutput.h"

// A negative result is authoritative. A positive result only means the
// desktop is already drawable. CoreGraphics cannot acknowledge TV power.
// Do not replace the online list with the active list: a sleeping HDMI sink
// can be absent from the latter, even when a virtual display is active.
enum UROutputState {
    UROutputUnknown=0, UROutputReady=1, UROutputSleeping=2,
    UROutputEmpty=3, UROutputInactive=4
};

static inline enum UROutputState URReadOutputState(void) {
    CGDirectDisplayID outputs[64];
    uint32_t count=0;
    if (CGGetOnlineDisplayList(64,outputs,&count)!=kCGErrorSuccess || count>=64)
        return UROutputUnknown;
    if (!count) return CGMainDisplayID() ? UROutputUnknown : UROutputEmpty;
    const CGDirectDisplayID main=CGMainDisplayID();
    bool found=false, inactive=false;
    for (uint32_t i=0;i<count;++i) {
        const CGDirectDisplayID d=outputs[i];
        if (!d || !CGDisplayIsOnline(d)) return UROutputUnknown;
        if (CGDisplayIsAsleep(d)) return UROutputSleeping;
        if (!CGDisplayIsActive(d)) inactive=true;
        if (d==main) found=true;
    }
    if (!found || main!=CGMainDisplayID()) return UROutputUnknown;
    return inactive ? UROutputInactive : UROutputReady;
}

static inline bool URCanUseExistingOutput(void) {
    return URReadOutputState()==UROutputReady;
}

// No usable desktop at all, no built-in panel and no driver evidence of
// an attached sink. Only the exact macOS 'virt' placeholder may remain.
// This is a prerequisite for a *new* temporary screen, never permission
// to wake, rearrange or enable one that already exists.
static inline bool URBareConsole(void) {
    CGDirectDisplayID outputs[2];
    uint32_t n=0;
    if (CGGetActiveDisplayList(2,outputs,&n)!=kCGErrorSuccess || n ||
        CGGetOnlineDisplayList(2,outputs,&n)!=kCGErrorSuccess || n>1) return false;
    if (!n && CGMainDisplayID()) return false;
    if (n && (!outputs[0] || CGMainDisplayID()!=outputs[0] || !CGDisplayIsOnline(outputs[0]) ||
              CGDisplayIsActive(outputs[0]) || CGDisplayIsBuiltin(outputs[0]) ||
              CGDisplayIsInMirrorSet(outputs[0]) || CGDisplayModelNumber(outputs[0])!=0x76697274))
        return false;
    return URReadPorts(true)==URExternalClear;
}

// Registering, moving or retiring a display can renegotiate an external
// HDMI link. Do not do it on behalf of a remote user while one is attached,
// including when macOS treats a TV in standby as a usable video sink.
static inline bool URCanChangeLayout(void) {
    const enum UROutputState state=URReadOutputState();
    if (state!=UROutputReady && state!=UROutputEmpty) return false;
    CGDirectDisplayID outputs[64];
    uint32_t count=0;
    if (CGGetOnlineDisplayList(64,outputs,&count)!=kCGErrorSuccess || count>=64 ||
        (count==0)!=(state==UROutputEmpty)) return false;
    for (uint32_t i=0;i<count;++i) {
        const CGDirectDisplayID d=outputs[i];
        if (!d || !CGDisplayIsOnline(d) || !CGDisplayIsActive(d) || CGDisplayIsAsleep(d)) return false;
        if (CGDisplayIsBuiltin(d)) continue;
        const uint32_t model=CGDisplayModelNumber(d);
        if (model==0x76697274 || (model==0x1001 && CGDisplayVendorNumber(d)==0x5552)) continue;
        return false;
    }
    return URReadExternalState()==URExternalClear;
}

// An inactive system-only placeholder can return between loginwindow
// shutting down and the newly authenticated Aqua desktop starting up.
// It permits creating a new output, never a layout write or input.
static inline bool URCanStartVirtual(void) {
    return URCanChangeLayout() || URBareConsole();
}

// Only keep waiting for our own output while WindowServer is publishing
// it. This result must never allow capture, input or a layout transaction.
static inline bool URRegisteringOutput(CGDirectDisplayID expected,uint32_t serial,bool allowBuiltin) {
    CGDirectDisplayID outputs[3];
    uint32_t count=0;
    if (!expected || !serial || CGGetOnlineDisplayList(3,outputs,&count)!=kCGErrorSuccess ||
        !count || count>=3) return false;
    bool owned=false;
    for (uint32_t i=0;i<count;i++) {
        const CGDirectDisplayID d=outputs[i];
        if (!d || !CGDisplayIsOnline(d) || CGDisplayIsInMirrorSet(d)) return false;
        if (d==expected) {
            if (owned || CGDisplayIsBuiltin(d) || CGDisplayVendorNumber(d)!=0x5552 ||
                CGDisplayModelNumber(d)!=0x1001 || CGDisplaySerialNumber(d)!=serial) return false;
            owned=true;
        } else if (CGDisplayIsBuiltin(d)) {
            if (!allowBuiltin || !CGDisplayIsActive(d) || CGDisplayIsAsleep(d)) return false;
        } else if (CGDisplayModelNumber(d)!=0x76697274) return false;
    }
    return owned && URReadPorts(!allowBuiltin)==URExternalClear;
}
