// A standalone, read-only experiment. Never bundled in the host or agent.
// The only process output is the fixed inventory object from Inventory.hpp.
#include "Inventory.hpp"
#include <CoreGraphics/CoreGraphics.h>
#include <cstring>

namespace {
using namespace display_modes;
Mode describe(CGDisplayModeRef mode) {
    if (!mode) return {};
    return {CGDisplayModeGetPixelWidth(mode),CGDisplayModeGetPixelHeight(mode),
            CGDisplayModeGetWidth(mode),CGDisplayModeGetHeight(mode),
            CGDisplayModeGetRefreshRate(mode),CGDisplayModeIsUsableForDesktopGUI(mode)};
}
struct Reader {
    CFDictionaryRef options=nullptr;
    bool list(bool active,List& ids,uint32_t& count) {
        auto query=active?CGGetActiveDisplayList:CGGetOnlineDisplayList;
        return query(ids.size(),ids.data(),&count)==kCGErrorSuccess;
    }
    bool eligible(ID id) {
        return CGDisplayVendorNumber(id)==0x5552 && CGDisplayModelNumber(id)==0x1001 &&
               CGDisplayIsOnline(id) && CGDisplayIsActive(id) &&
               !CGDisplayIsInMirrorSet(id) && CGDisplayRotation(id)==0;
    }
    Mode current(ID id) {
        CGDisplayModeRef mode=CGDisplayCopyDisplayMode(id);
        const auto result=describe(mode);
        if (mode) CGDisplayModeRelease(mode);
        return result;
    }
    template<class Visit> bool enumerate(ID id,Visit visit) {
        CFArrayRef modes=CGDisplayCopyAllDisplayModes(id,options);
        if (!modes) return false;
        const auto count=CFArrayGetCount(modes);
        bool valid=count>0 && count<=4096;
        for (CFIndex i=0;valid && i<count;++i) {
            const void *item=CFArrayGetValueAtIndex(modes,i);
            if (!item || CFGetTypeID(item)!=CGDisplayModeGetTypeID()) { valid=false; break; }
            visit(describe((CGDisplayModeRef)item));
        }
        CFRelease(modes);
        return valid;
    }
};
}

int main(int argc,char **argv) {
    if (argc!=2) return 64;
    Reader reader;
    if (!std::strcmp(argv[1],"--inspect-duplicates")) {
        // Optional, read-only comparison. The documented default is NULL.
        // Application decisions never depend on this alternate listing.
        const void *key=kCGDisplayShowDuplicateLowResolutionModes;
        const void *value=kCFBooleanTrue;
        reader.options=CFDictionaryCreate(nullptr,&key,&value,1,
            &kCFTypeDictionaryKeyCallBacks,&kCFTypeDictionaryValueCallBacks);
        if (!reader.options) return 2;
    } else if (std::strcmp(argv[1],"--inspect")) return 64;
    char result[192];
    const auto snapshot=display_modes::inspect(reader);
    if (reader.options) CFRelease(reader.options);
    if (!display_modes::json(snapshot,result,sizeof(result))) return 2;
    return std::fputs(result,stdout)<0 || std::fflush(stdout)!=0?3:0;
}
