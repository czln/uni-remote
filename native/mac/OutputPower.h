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

// Existing streams depend on their exact source. An unrelated panel in
// standby is never a reason to stop a drawable, independently bound source.
static inline bool URDrawableTarget(CGDirectDisplayID d) {
    return d && CGDisplayIsOnline(d) && CGDisplayIsActive(d) &&
           !CGDisplayIsAsleep(d) && !CGRectIsEmpty(CGDisplayBounds(d));
}

// CGMainDisplayID can name an active 'virt' placeholder, or even the
// sleeping TV left behind after unplugging its cable. Check the transport
// separately. An internal panel is positive evidence even with no HDMI.
enum URPhysicalState {
    URPhysicalUnknown=0, URPhysicalDetached=1, URPhysicalReady=2,
    URPhysicalSleeping=3, URPhysicalNoMain=4
};
static inline bool URVirtualIdentity(CGDirectDisplayID d) {
    return CGDisplayModelNumber(d)==0x76697274 ||
        (CGDisplayVendorNumber(d)==0x5552 && CGDisplayModelNumber(d)==0x1001);
}
static inline enum URPhysicalState URReadPhysicalState(void) {
    CGDirectDisplayID ids[64];
    uint32_t n=0;
    if (CGGetOnlineDisplayList(64,ids,&n)!=kCGErrorSuccess || n>=64) return URPhysicalUnknown;
    const CGDirectDisplayID main=CGMainDisplayID();
    bool builtin=false,physicalMain=false,externalActive=false,sleeping=false;
    for (uint32_t i=0;i<n;i++) {
        const CGDirectDisplayID d=ids[i];
        if (!d || !CGDisplayIsOnline(d)) return URPhysicalUnknown;
        const bool panel=CGDisplayIsBuiltin(d);
        builtin|=panel;
        if (!panel && URVirtualIdentity(d)) continue;
        if (d==main) physicalMain=true;
        if (CGDisplayIsAsleep(d) || !CGDisplayIsActive(d)) sleeping=true;
        else if (!panel) externalActive=true;
    }
    if (main!=CGMainDisplayID()) return URPhysicalUnknown;
    const enum URExternalState ports=URReadPorts(!builtin);
    if (main!=CGMainDisplayID()) return URPhysicalUnknown;
    // Positive hardware evidence wins over a missing external transport
    // read on a laptop. Detached recovery still requires a clear inventory.
    if (builtin && physicalMain) return URDrawableTarget(main) ? URPhysicalReady : URPhysicalSleeping;
    if (ports==URExternalUnknown) return URPhysicalUnknown;
    if (ports==URExternalClear) {
        if (externalActive || (!n && main)) return URPhysicalUnknown;
        if (!builtin) return URPhysicalDetached;
    } else if (!externalActive) {
        // A laptop's active panel must not hide a standby HDMI sink that
        // the transport still sees but Quartz omits from its online list.
        return URPhysicalSleeping;
    }
    if (physicalMain && URDrawableTarget(main)) return URPhysicalReady;
    return sleeping ? URPhysicalSleeping : URPhysicalNoMain;
}

static inline bool URCanExtendDesktop(void) {
    const enum URPhysicalState state=URReadPhysicalState();
    const CGDirectDisplayID main=CGMainDisplayID();
    return (state==URPhysicalReady || state==URPhysicalSleeping) &&
        main && CGDisplayIsOnline(main) && !URVirtualIdentity(main);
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

// After locking, macOS can keep its no-monitor 'unkn'/'virt' placeholder
// active while supplying only blank loginwindow frames. Never extend this
// exception to another virtual screen, a built-in panel or a real sink.
static inline bool URDetachedFallback(void) {
    CGDirectDisplayID ids[2]={0};
    uint32_t n=0;
    if (CGGetOnlineDisplayList(2,ids,&n)!=kCGErrorSuccess ||
        n!=1 || !ids[0] || ids[0]!=CGMainDisplayID()) return false;
    const CGDirectDisplayID d=ids[0];
    if (!CGDisplayIsOnline(d) || !CGDisplayIsActive(d) || CGDisplayIsAsleep(d) ||
        CGDisplayIsBuiltin(d) || CGDisplayIsInMirrorSet(d) ||
        CGDisplayVendorNumber(d)!=0x756e6b6e || CGDisplayModelNumber(d)!=0x76697274) return false;
    return CGGetActiveDisplayList(2,ids,&n)==kCGErrorSuccess && n==1 && ids[0]==d &&
        CGMainDisplayID()==d && URReadPorts(true)==URExternalClear;
}

static inline bool URDormantDetachedOutput(void) {
    // Otherwise require no drawable screen and at most one stale ID.
    CGDirectDisplayID ids[2]={0};
    uint32_t count=0;
    if (CGGetActiveDisplayList(2,ids,&count)!=kCGErrorSuccess || count ||
        CGGetOnlineDisplayList(2,ids,&count)!=kCGErrorSuccess || count>1) return false;
    if (count && (!ids[0] || CGMainDisplayID()!=ids[0] || !CGDisplayIsOnline(ids[0]) ||
                  CGDisplayIsBuiltin(ids[0]) || CGDisplayIsInMirrorSet(ids[0]) ||
                  CGDisplayIsActive(ids[0]) || !CGDisplayIsAsleep(ids[0]))) return false;
    if (!count && CGMainDisplayID()) return false;
    return URReadPorts(true)==URExternalClear;
}

// Origin changes and promotion are prohibited with an attached external
// sink, even when macOS calls it usable. An extension uses a separate
// read-only layout check and never invokes a configuration transaction.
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
