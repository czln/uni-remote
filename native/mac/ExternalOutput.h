#pragma once
#include <CoreFoundation/CoreFoundation.h>
#include <IOKit/IOKitLib.h>
#include <stdbool.h>

// External HDMI can stay physically connected even after disappearing
// from the drawable desktop. Only read published registry properties.
// Never open a user client, query a sink, inspect EDID or send CEC/DDC.
enum URExternalState {
    URExternalUnknown=0, URExternalClear=1, URExternalConnected=2, URExternalHDMI=3
};

static inline bool URRegistryServices(const char *type,io_iterator_t *it) {
    *it=IO_OBJECT_NULL;
    CFMutableDictionaryRef match=IOServiceMatching(type);
    // On a detached M4, IOKit can return success with a null iterator for
    // a proxy class that currently has no instances. Preserve failures.
    return match && IOServiceGetMatchingServices(kIOMainPortDefault,match,it)==KERN_SUCCESS;
}

static inline bool URNoProxy(const char *type) {
    io_iterator_t it=IO_OBJECT_NULL;
    if (!URRegistryServices(type,&it)) return false;
    if (!it) return true;
    io_service_t item=IOIteratorNext(it);
    const bool empty=!item && IOIteratorIsValid(it);
    if (item) IOObjectRelease(item);
    IOObjectRelease(it);
    return empty;
}

static inline CFTypeRef URRegistryProperty(io_registry_entry_t object,CFStringRef key) {
    return IORegistryEntryCreateCFProperty(object,key,kCFAllocatorDefault,0);
}

static inline enum URExternalState URReadPorts(bool requireNoInternal) {
    io_iterator_t it=IO_OBJECT_NULL;
    if (!URRegistryServices("IOMobileFramebuffer",&it) || !it) return URExternalUnknown;
    bool known=false, connected=false, hdmi=false, ambiguous=false;
    io_service_t entry;
    while ((entry=IOIteratorNext(it))!=IO_OBJECT_NULL) {
        CFTypeRef external=URRegistryProperty(entry,CFSTR("external"));
        CFTypeRef attributes=URRegistryProperty(entry,CFSTR("DisplayAttributes"));
        CFTypeRef transport=URRegistryProperty(entry,CFSTR("Transport"));
        if (external==kCFBooleanTrue) {
            known=true;
            if (attributes || transport) connected=true;
        } else if (requireNoInternal || (external && external!=kCFBooleanFalse) || transport) {
            ambiguous=true;
        }
        if (transport && CFGetTypeID(transport)==CFDictionaryGetTypeID()) {
            CFTypeRef sink=CFDictionaryGetValue((CFDictionaryRef)transport,CFSTR("Downstream"));
            if (sink && CFEqual(sink,CFSTR("HDMI"))) hdmi=true;
        }
        if (external) CFRelease(external);
        if (attributes) CFRelease(attributes);
        if (transport) CFRelease(transport);
        IOObjectRelease(entry);
    }
    if (!IOIteratorIsValid(it)) ambiguous=true;
    IOObjectRelease(it);
    if (hdmi) return URExternalHDMI;
    if (connected) return URExternalConnected;
    if (ambiguous || !known || !URRegistryServices("DCPAVServiceProxy",&it)) return URExternalUnknown;
    if (!it) return URNoProxy("DCPDPDeviceProxy") && URNoProxy("DCPAVCECInterfaceProxy")
        ? URExternalClear : URExternalUnknown;
    while ((entry=IOIteratorNext(it))!=IO_OBJECT_NULL) {
        CFTypeRef location=URRegistryProperty(entry,CFSTR("Location"));
        // Apple silicon laptops can publish their panel as Embedded.
        // Never infer a bare console from either internal classification.
        const bool internal=location && (CFEqual(location,CFSTR("Internal")) ||
                                          CFEqual(location,CFSTR("Embedded")));
        if (requireNoInternal || !internal) {
            if (location && CFEqual(location,CFSTR("External"))) connected=true;
            else ambiguous=true;
        }
        if (location) CFRelease(location);
        IOObjectRelease(entry);
    }
    if (!IOIteratorIsValid(it)) ambiguous=true;
    IOObjectRelease(it);
    if (requireNoInternal && !connected && !ambiguous &&
        (!URNoProxy("DCPDPDeviceProxy") || !URNoProxy("DCPAVCECInterfaceProxy")))
        return URExternalUnknown;
    return connected ? URExternalConnected : ambiguous ? URExternalUnknown : URExternalClear;
}

static inline enum URExternalState URReadExternalState(void) {
    return URReadPorts(false);
}
