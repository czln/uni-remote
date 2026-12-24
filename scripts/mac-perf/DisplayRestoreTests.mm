// Exercise the production topology and retirement logic without opening a
// WindowServer session. Every display query, mutation and factory is a fake.
#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
#include <algorithm>
#include <cassert>
#include <cstdio>
#include <map>
#include <vector>

@interface FakeDisplayType : NSObject
@end
@implementation FakeDisplayType
+ (BOOL)instancesRespondToSelector:(SEL)selector { return YES; }
+ (instancetype)new { abort(); } // a residual must never reach creation
@end

namespace simulated {
using ID=CGDirectDisplayID;
struct Screen {
    CGRect frame;
    bool remote=false,active=true,mirror=false,fallback=false;
    double rotation=0;
    uint32_t serial=0;
};
std::map<ID,Screen> screens,transaction;
struct Mode {size_t width=3840,height=2160; double hz=60.;};
std::map<ID,Mode> modes;
Mode currentMode;
bool refuse=false;
int transactions=0;
ID primary() {
    for (auto [key,s]:screens) if (s.active && CGPointEqualToPoint(s.frame.origin,CGPointZero)) return key;
    return 0;
}
CGError list(bool active,uint32_t max,ID *items,uint32_t *count) {
    *count=0;
    for (auto [key,s]:screens) if ((!active || s.active) && *count<max) items[(*count)++]=key;
    return kCGErrorSuccess;
}
CGError begin(CGDisplayConfigRef *out) {
    ++transactions;
    transaction=screens;
    *out=reinterpret_cast<CGDisplayConfigRef>(&transaction);
    return kCGErrorSuccess;
}
CGError move(CGDisplayConfigRef,ID key,int x,int y) {
    if (refuse) return kCGErrorFailure;
    transaction.at(key).frame.origin=CGPointMake(x,y);
    return kCGErrorSuccess;
}
CGError complete(CGDisplayConfigRef,CGConfigureOption option) {
    assert(option==kCGConfigureForAppOnly);
    screens=transaction;
    return kCGErrorSuccess;
}
CGDisplayModeRef mode(ID id) {
    if (!modes.contains(id)) return nullptr;
    currentMode=modes.at(id);
    return (CGDisplayModeRef)CFRetain(kCFBooleanTrue);
}
} // namespace simulated

#define NSClassFromString(name) FakeDisplayType.class
#define CGGetOnlineDisplayList(...) simulated::list(false,__VA_ARGS__)
#define CGGetActiveDisplayList(...) simulated::list(true,__VA_ARGS__)
#define CGMainDisplayID simulated::primary
#define CGDisplayBounds(i) (simulated::screens.at(i).frame)
#define CGDisplayIsActive(i) (simulated::screens.contains(i) && simulated::screens.at(i).active)
#define CGDisplayIsInMirrorSet(i) (simulated::screens.at(i).mirror)
#define CGDisplayRotation(i) (simulated::screens.at(i).rotation)
#define CGDisplayVendorNumber(i) (simulated::screens.at(i).remote ? 0x5552U : 1U)
#define CGDisplayModelNumber(i) (simulated::screens.at(i).remote ? 0x1001U : simulated::screens.at(i).fallback ? 0x76697274U : 2U)
#define CGDisplaySerialNumber(i) (simulated::screens.at(i).serial)
#define CGDisplayCopyDisplayMode(i) simulated::mode(i)
#define CGDisplayModeGetPixelWidth(m) simulated::currentMode.width
#define CGDisplayModeGetPixelHeight(m) simulated::currentMode.height
#define CGDisplayModeGetRefreshRate(m) simulated::currentMode.hz
#define CGDisplayModeRelease CFRelease
#define CGBeginDisplayConfiguration simulated::begin
#define CGConfigureDisplayOrigin simulated::move
#define CGCancelDisplayConfiguration(t) ((void)0)
#define CGCompleteDisplayConfiguration simulated::complete
#include "Display.mm"

using namespace simulated;
static Screen physical(int x=0) {return {CGRectMake(x,0,1920,1080)};}
static Screen remote(int x) {
    return {CGRectMake(x,0,1920,1080),true,true,false,false,0,modelSerial(3840,2160,60)};
}
static Owner *prepareNew() {
    assert(!occupied);
    Snapshot initial;
    assert(snapshot(initial));
    occupied=true;
    return new Owner{(id<URCreatedDisplay>)[NSObject new],std::move(initial),{},CGPointZero,8,3840,2160,60};
}
static void fresh() {
    screens={{1,physical()}};
    auto *owner=prepareNew();
    screens[8]=remote(-1920);
    assert(ur_display_promote(owner)==1 && primary()==8);
    assert(screens.at(1).frame.origin.x==1920);
    auto token=ur_display_retire(owner);
    assert(primary()==1 && screens.at(8).frame.origin.x==-1920);
    assert(ur_display_restore_state(token)==2);
    screens.at(8).active=false; // inactive but still registered
    assert(ur_display_restore_state(token)==2);
    assert(!ur_display_open(3840,2160,60) && ur_display_waiting());
    screens.erase(8);
    assert(ur_display_restore_state(token)==1);
}
static void reused() {
    screens={{1,physical()},{8,remote(1920)},{9,remote(3840)}};
    screens.at(8).serial=modelSerial(2560,1600,120);
    auto holder=ur_display_open(3840,2160,60);
    assert(holder && ur_display_id(holder)==9);
    assert(ur_display_promote(holder)==1 && primary()==9);
    auto token=ur_display_retire(holder);
    assert(primary()==1 && screens.size()==3 && ur_display_restore_state(token)==1);
    assert(!ur_display_open(1920,1080,60) && ur_display_waiting());
    modes={{8,{}},{9,{}}}; // an actual mode wins over an obsolete serial
    assert(!ur_display_open(2560,1600,120) && ur_display_waiting());
    holder=ur_display_open(3840,2160,60);
    assert(holder && ur_display_id(holder)==8 && !ur_display_waiting());
    assert(ur_display_restore_state(token)<0);
    ur_display_close(holder);
    assert(ur_display_restore_state(token)<0);
    modes.clear();
}
static void highRefresh() {
    screens={{1,physical()},{8,remote(1920)},{9,remote(3200)}};
    screens.at(8).frame.size=screens.at(9).frame.size=CGSizeMake(1280,800);
    screens.at(8).serial=modelSerial(2560,1600,120);
    screens.at(9).serial=modelSerial(2560,1600,60);
    // Prefer the exact source even when the faster display appears first.
    auto holder=ur_display_open(2560,1600,60);
    assert(holder && ur_display_id(holder)==9 && ur_display_hz(holder)==60);
    ur_display_close(holder);
    screens.erase(9);
    for (int pass=0;pass<2;pass++) {
        if (pass) modes[8]={2560,1600,119.88};
        holder=ur_display_open(2560,1600,60);
        assert(holder && ur_display_id(holder)==8 && ur_display_hz(holder)==120);
        assert(ur_display_promote(holder)==1 && ur_display_valid(holder));
        if (pass) {
            modes[8].hz=60;
            assert(!ur_display_valid(holder));
        }
        const auto token=ur_display_retire(holder);
        assert(primary()==1 && screens.size()==2 && ur_display_restore_state(token)==1);
    }
    assert(!ur_display_open(2560,1600,120) && ur_display_waiting());
    modes[8]={2560,1440,120};
    assert(!ur_display_open(2560,1600,60) && ur_display_waiting());
    modes[8]={2560,1600,90};
    assert(!ur_display_open(2560,1600,60) && ur_display_waiting());
    modes.clear();
    screens.at(8).serial=modelSerial(2560,1600,60);
    assert(!ur_display_open(2560,1600,120) && ur_display_waiting());
    // A new 60 Hz holder must still reject a faster, unexpected mode.
    screens={{1,physical()}};
    auto *created=prepareNew();
    screens[8]=remote(1920);
    modes[8]={3840,2160,120};
    assert(ur_display_hz(created)==60 && ur_display_promote(created)==0);
    ur_display_close(created);
    modes.clear();
}
static void headless() {
    int count=transactions;
    screens={{3,physical()}};
    screens.at(3).fallback=true;
    auto *owner=prepareNew();
    screens={{8,remote(0)}}; // system automatically retired its headless fallback
    assert(ur_display_promote(owner)==1);
    auto token=ur_display_retire(owner);
    assert(ur_display_restore_state(token)==2);
    screens.clear();
    assert(ur_display_restore_state(token)==0);
    screens={{4,physical()}};
    assert(ur_display_restore_state(token)==0); // a physical replacement is different
    screens.at(4).fallback=true;
    assert(ur_display_restore_state(token)==1 && transactions==count);
    screens={{8,physical()}}; // WindowServer may recycle the old ID
    screens.at(8).fallback=true;
    assert(ur_display_restore_state(token)==1 && transactions==count);
}
static void externalChange() {
    screens={{1,physical()},{8,remote(1920)}};
    auto holder=ur_display_open(3840,2160,60);
    assert(holder && ur_display_promote(holder)==1);
    int count=transactions;
    screens.at(1).rotation=90;
    auto token=ur_display_retire(holder);
    assert(transactions==count && primary()==8 && ur_display_restore_state(token)==-1);
    screens={{1,physical()},{8,remote(1920)}};
    holder=ur_display_open(3840,2160,60);
    assert(holder && ur_display_promote(holder)==1);
    count=transactions;
    screens.at(8).remote=false; // replacement occupying the same position and ID
    assert(!ur_display_valid(holder));
    token=ur_display_retire(holder);
    assert(transactions==count && ur_display_restore_state(token)==-1);
    screens={{1,physical()},{8,remote(1920)}};
    holder=ur_display_open(3840,2160,60);
    screens[3]=physical(-1920);
    assert(ur_display_promote(holder)==-1 && transactions==count);
    ur_display_close(holder);
    screens.at(1).mirror=true;
    assert(!ur_display_open(3840,2160,60) && transactions==count);
}
static void restoreFailure() {
    screens={{1,physical()},{8,remote(1920)}};
    auto holder=ur_display_open(3840,2160,60);
    assert(holder && ur_display_promote(holder)==1);
    refuse=true;
    auto token=ur_display_retire(holder);
    assert(ur_display_restore_state(token)==-2 && primary()==8);
    refuse=false;
}
static void retainedAfterError() {
    for (bool external:{true,false}) {
        screens={{1,physical()}};
        auto *owner=prepareNew();
        screens[8]=remote(1920);
        assert(ur_display_promote(owner)==1 && primary()==8);
        const int moved=transactions;
        if (external) screens.at(1).rotation=90;
        else refuse=true;
        const auto token=ur_display_retire(owner);
        refuse=false;
        const int expected=moved+(external?0:1);
        assert(transactions==expected && primary()==8);
        assert(ur_display_restore_state(token)==(external?3:4));
        // The temporary display is gone. The old arrangement has not
        // returned yet, so only the original failure should remain.
        screens={{1,physical()}};
        screens.at(1).rotation=90;
        assert(ur_display_restore_state(token)==(external?-1:-2));
        screens.at(1).rotation=0;
        assert(ur_display_restore_state(token)==1);
        assert(transactions==expected); // polling never retries the move
    }
}
int main() {
    @autoreleasepool {
        fresh();
        reused();
        highRefresh();
        headless();
        externalChange();
        restoreFailure();
        retainedAfterError();
        puts("Display restoration tests passed (simulated topology)");
    }
}
