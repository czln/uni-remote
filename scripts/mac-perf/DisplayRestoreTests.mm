// Exercise the production topology and retirement logic without opening a
// WindowServer session. Every display query, mutation and factory is a fake.
#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
#include "ExternalOutput.h"
#include <algorithm>
#include <cassert>
#include <cstdio>
#include <map>
#include <vector>

static bool allowCreation=false;
static unsigned created=0;
static CGSize lastMillimeters;
static unsigned lastScaleFlag;
@interface FakeDisplayType : NSObject
@property(nonatomic) unsigned int vendorID,productID,serialNum,serialNumber,maxPixelsWide,maxPixelsHigh,hiDPI;
@property(nonatomic) CGSize sizeInMillimeters;
@property(nonatomic) CGPoint redPrimary,greenPrimary,bluePrimary,whitePoint;
@property(nonatomic,strong) NSString *name;
@property(nonatomic,strong) id queue;
@property(nonatomic,strong) NSArray *modes;
@end
@implementation FakeDisplayType
+ (BOOL)instancesRespondToSelector:(SEL)selector { return YES; }
+ (instancetype)new { assert(allowCreation); return [super new]; }
- (instancetype)initWithWidth:(unsigned int)w height:(unsigned int)h refreshRate:(double)hz {
    return [super init];
}
- (instancetype)initWithDescriptor:(id)descriptor {
    assert(allowCreation);
    ++created;
    lastMillimeters=[descriptor sizeInMillimeters];
    return [super init];
}
- (BOOL)applySettings:(id)settings { lastScaleFlag=[settings hiDPI]; return YES; }
- (CGDirectDisplayID)displayID { return 8; }
@end

namespace simulated {
using ID=CGDirectDisplayID;
struct Screen {
    CGRect frame;
    bool remote=false,active=true,mirror=false,fallback=false;
    double rotation=0;
    uint32_t serial=0;
    bool asleep=false;
    uint32_t model=2;
    bool builtin=false;
};
std::map<ID,Screen> screens,transaction;
struct Mode {size_t width=3840,height=2160; double hz=60.;};
std::map<ID,Mode> modes;
Mode currentMode;
bool refuse=false;
int transactions=0;
int commits=0,cancellations=0;
URExternalState external=URExternalClear;
bool connectDuringSnapshot=false,connectDuringMove=false;
unsigned deferCommits=0;
std::map<ID,Screen> deferred;
bool unavailable=false;
ID idleMain=0;
ID primaryOverride=0;
ID primary() {
    if (primaryOverride) return primaryOverride;
    for (auto [key,s]:screens) if (s.active && CGPointEqualToPoint(s.frame.origin,CGPointZero)) return key;
    return idleMain;
}
CGError list(bool active,uint32_t max,ID *items,uint32_t *count) {
    if (unavailable) return kCGErrorFailure;
    if (active && connectDuringSnapshot) {
        external=URExternalHDMI;
        connectDuringSnapshot=false;
    }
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
    if (connectDuringMove) {
        external=URExternalHDMI;
        connectDuringMove=false;
    }
    transaction.at(key).frame.origin=CGPointMake(x,y);
    return kCGErrorSuccess;
}
CGError complete(CGDisplayConfigRef,CGConfigureOption option) {
    assert(option==kCGConfigureForAppOnly);
    ++commits;
    if (deferCommits) {
        --deferCommits;
        deferred=transaction;
        return kCGErrorSuccess;
    }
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
#define URReadExternalState() (simulated::external)
#define URReadPorts(requireNoInternal) (simulated::external)
#define CGGetOnlineDisplayList(...) simulated::list(false,__VA_ARGS__)
#define CGGetActiveDisplayList(...) simulated::list(true,__VA_ARGS__)
#define CGMainDisplayID simulated::primary
#define CGDisplayBounds(i) (simulated::screens.at(i).frame)
#define CGDisplayIsActive(i) (simulated::screens.contains(i) && simulated::screens.at(i).active)
#define CGDisplayIsOnline(i) (simulated::screens.contains(i))
#define CGDisplayIsAsleep(i) (simulated::screens.at(i).asleep)
#define CGDisplayIsBuiltin(i) (simulated::screens.at(i).builtin)
#define CGDisplayIsInMirrorSet(i) (simulated::screens.at(i).mirror)
#define CGDisplayRotation(i) (simulated::screens.at(i).rotation)
#define CGDisplayVendorNumber(i) (simulated::screens.at(i).remote ? 0x5552U : simulated::screens.at(i).fallback ? 0x756e6b6eU : 1U)
#define CGDisplayModelNumber(i) (simulated::screens.at(i).remote ? 0x1001U : simulated::screens.at(i).fallback ? 0x76697274U : simulated::screens.at(i).model)
#define CGDisplaySerialNumber(i) (simulated::screens.at(i).serial)
#define CGDisplayCopyDisplayMode(i) simulated::mode(i)
#define CGDisplayModeGetPixelWidth(m) simulated::currentMode.width
#define CGDisplayModeGetPixelHeight(m) simulated::currentMode.height
#define CGDisplayModeGetRefreshRate(m) simulated::currentMode.hz
#define CGDisplayModeRelease CFRelease
#define CGBeginDisplayConfiguration simulated::begin
#define CGConfigureDisplayOrigin simulated::move
#define CGCancelDisplayConfiguration(t) ((void)++simulated::cancellations)
#define CGCompleteDisplayConfiguration simulated::complete
#include "Display.mm"

using namespace simulated;
static Screen physical(int x=0) {return {CGRectMake(x,0,1920,1080)};}
static Screen panel(int x=0) {
    auto s=physical(x);
    s.builtin=true;
    return s;
}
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
    screens={{1,panel()}};
    auto *owner=prepareNew();
    screens[8]=remote(-1920);
    assert(ur_display_promote(owner)==1 && primary()==8);
    assert(screens.at(1).frame.origin.x==1920);
    auto token=ur_display_retire(owner);
    assert(primary()==1 && screens.at(8).frame.origin.x==-1920);
    assert(ur_display_restore_state(token)==2);
    screens.at(8).active=false; // inactive but still registered
    assert(ur_display_restore_state(token)==2);
    assert(!URCanChangeLayout() && !ur_display_open(3840,2160,60));
    screens.erase(8);
    assert(ur_display_restore_state(token)==1);
}
static void sleepScenario() {
    screens={{1,physical()}};
    screens.at(1).active=false;
    screens.at(1).asleep=true;
    idleMain=1;
}
static void sleepPreflight() {
    sleepScenario();
    assert(!ur_display_headless());
    assert(ur_display_sleeping_primary(1));
    assert(!ur_display_sleeping_primary(2) && !ur_display_sleeping_primary(0));
    assert(!ur_display_open_sleeping(0,3840,2160,60));
    assert(!ur_display_open_sleeping(2,3840,2160,60));
    assert(!ur_display_open(3840,2160,60));
    for (int mode=0;mode<9;++mode) {
        sleepScenario();
        auto &s=screens.at(1);
        switch(mode) {
            case 0: s.active=true;s.asleep=false;break;
            case 1: s.asleep=false;break; // inactive for unknown reason
            case 2: s.remote=true;break;
            case 3: s.mirror=true;break;
            case 4: s.fallback=true;break;
            case 5: s.model=0;break;
            case 6: screens[9]=remote(1920);screens[9].active=false;break;
            case 7: idleMain=3;break;
            case 8: screens[9]=physical(1920);break;
        }
        assert(!ur_display_sleeping_primary(1));
        assert(!ur_display_open_sleeping(1,3840,2160,60));
    }
    assert(created==0);
}
static void retainedCompanion() {
    // A retained, active virtual display never hides a sleeping physical
    // output. Enumeration may describe it, but opening or moving it is unsafe.
    sleepScenario();
    screens[8]=remote(1920);
    screens[8].frame.size=CGSizeMake(2560,1600);
    screens[8].serial=modelSerial(2560,1600,60);
    modes[8]={2560,1600,60};
    assert(ur_display_sleeping_primary(1) && !ur_display_headless());
    assert(URReadOutputState()==UROutputSleeping && !URCanUseExistingOutput());
    assert(!URCanChangeLayout());
    const auto allocations=created;
    const auto moves=transactions;
    assert(!ur_display_open_sleeping(1,2560,1600,60));
    assert(!ur_display_open(2560,1600,60));
    primaryOverride=8;
    assert(!URCanChangeLayout() && !URCanUseExistingOutput());
    primaryOverride=0;
    assert(created==allocations && transactions==moves && primary()==1);
    screens[9]=remote(4480);
    assert(!ur_display_sleeping_primary(1));
    assert(!ur_display_open_sleeping(1,2560,1600,60));
    screens.erase(9);
    screens[8].mirror=true;
    assert(!ur_display_sleeping_primary(1));
    screens[8].mirror=false;
    screens[8].frame.origin.x=10; // overlapping layouts are not safe to translate
    assert(!ur_display_sleeping_primary(1));
    modes.clear();
    idleMain=0;
}
static void checkedWake() {
    const auto attach=[]{
        screens[8]=remote(1920);
        screens[8].frame.size=CGSizeMake(2560,1600);
        screens[8].serial=modelSerial(2560,1600,60);
        modes[8]={2560,1600,60};
    };
    screens.clear();
    assert(!ur_display_sleep_snapshot(1));
    screens={{1,physical()}};
    assert(!ur_display_sleep_snapshot(1)); // no prior sleep observation
    sleepScenario();
    assert(!ur_display_sleep_snapshot(0) && !ur_display_sleep_snapshot(9));
    assert(!ur_display_open_checked(nullptr,2560,1600,60));
    ur_display_sleep_snapshot_close(nullptr);
    // A read-only snapshot may be cancelled without granting layout access.
    auto *cancelled=ur_display_sleep_snapshot(1);
    assert(cancelled && !ur_display_sleep_snapshot(1));
    ur_display_sleep_snapshot_close(cancelled);
    assert(!ur_display_open_checked(cancelled,2560,1600,60));
    // Even a previously checked token cannot authorize an external panel,
    // whether that panel is still sleeping or has since woken independently.
    for (bool reuse:{false,true}) for (bool wake:{false,true}) {
        sleepScenario();
        if (reuse) attach();
        const auto allocations=created;
        const auto moves=transactions;
        auto *token=ur_display_sleep_snapshot(1);
        assert(token && !ur_display_open_checked(token,0,0,60));
        if (wake) screens[1]=physical();
        assert(!ur_display_open_checked(token,2560,1600,60));
        assert(!ur_display_open_sleeping(1,2560,1600,60));
        ur_display_sleep_snapshot_close(token);
        assert(!ur_display_open(2560,1600,60));
        assert(!occupied && created==allocations && transactions==moves);
        modes.clear();
    }
    const auto count=created;
    const auto moves=transactions;
    // Same primary ID alone is never enough to authorize a replacement,
    // a layout change, or a new/changed candidate during the wake.
    for (int change=0;change<17;++change) {
        sleepScenario();
        if (change>=7 && change<=15) attach();
        auto *token=ur_display_sleep_snapshot(1);
        assert(token);
        screens[1]=physical();
        switch (change) {
            case 0: screens[1].serial++;break;
            case 1: screens[1].model++;break;
            case 2: screens[1].rotation=90;break;
            case 3: screens[1].frame.size.width++;break;
            case 4: screens[1].mirror=true;break;
            case 5: screens[1].frame.origin.x+=10;primaryOverride=1;break;
            case 6: screens={{2,physical()}};break;
            case 7: screens.erase(8);break;
            case 8: screens[8].frame.origin.y++;break;
            case 9: screens[8].serial++;break;
            case 10: screens[8].mirror=true;break;
            case 11: screens[8].active=false;break;
            case 12: screens[8].asleep=true;break;
            case 13: screens[8].remote=false;break;
            case 14: modes[8].hz=120;break;
            case 15: modes[8].height=1440;break;
            case 16: attach();break;
        }
        // Check identity and mode validation independently of the veto on
        // external layouts, which must also reject this public entry point.
        auto *saved=static_cast<SleepSnapshot*>(token);
        assert(!checkSource(saved->layout,saved));
        assert(!ur_display_open_checked(token,2560,1600,change==14?120:60));
        ur_display_sleep_snapshot_close(token);
        primaryOverride=0;
        modes.clear();
    }
    assert(transactions==moves && created==count);
    // A changed candidate mode must not be mistaken for the old one,
    // even when ID, bounds, scale, rotation and rounded rate all match.
    sleepScenario();
    attach();
    auto *token=ur_display_sleep_snapshot(1);
    assert(token);
    modes[8].hz=59.94;
    auto *saved=static_cast<SleepSnapshot*>(token);
    assert(!checkSource(saved->layout,saved));
    assert(!ur_display_open_checked(token,2560,1600,60));
    ur_display_sleep_snapshot_close(token);
    modes.clear();
    // A missing mode may be pinned by a known project serial before the
    // independent helper verifies it. An unknown serial does not qualify.
    screens.at(8).serial=0;
    assert(!ur_display_sleep_snapshot(1));
    screens.at(8).serial=modelSerial(2560,1600,60);
    token=ur_display_sleep_snapshot(1);
    assert(token);
    screens[1]=physical();
    assert(!ur_display_open_checked(token,2560,1600,60));
    ur_display_sleep_snapshot_close(token);
    assert(created==count && transactions==moves);
    idleMain=0;
}
static void delayedPromotion() {
    // Delayed commits still matter on an awake built-in display. No
    // transaction in these cases depends on waking a sleeping output.
    const auto open=[] {
        screens={{1,panel()},{8,remote(1920)}};
        modes={{8,{}}};
        deferCommits=1;
        deferred.clear();
        auto *owner=ur_display_open(3840,2160,60);
        assert(owner && ur_display_promote(owner)==0);
        assert(!ur_display_valid(owner) && primary()==1 && !deferred.empty());
        return owner;
    };
    // An accepted transaction is still only a proposal. No repeated
    // promotion on a delayed commit and no reversal of an unapplied one.
    for (int release=0;release<3;++release) {
        const int n=transactions;
        auto *owner=open();
        for (int i=0;i<5;++i) assert(ur_display_promote(owner)==0);
        assert(transactions==n+1 && !ur_display_valid(owner));
        if (release!=0) screens=deferred;
        if (release==1) assert(ur_display_promote(owner)==1 && ur_display_valid(owner));
        // release==2 simulates a late commit just before cancellation.
        const auto token=ur_display_retire(owner);
        assert(ur_display_restore_state(token)==1 && primary()==1);
        assert(transactions==n+(release?2:1));
    }
    // Stable, unchanged layouts time out without another submission.
    for (bool late:{false,true}) {
        const auto n=transactions;
        auto *owner=open();
        for (int i=0;i<23;++i) assert(ur_display_promote(owner)==0);
        for (int i=0;i<80;++i) assert(ur_display_promote(owner)==-2);
        assert(transactions==n+1 && !ur_display_valid(owner));
        if (late) screens=deferred;
        assert(ur_display_restore_state(ur_display_retire(owner))==1 && primary()==1);
        assert(transactions==n+(late?2:1));
    }
    for (int change=0;change<6;++change) {
        const int n=transactions;
        auto *owner=open();
        const auto original=screens;
        switch (change) {
            case 0: screens[8].frame.origin.y=10;break;
            case 1: screens[8].serial++;break;
            case 2: screens[1].model++;break;
            case 3: screens[1].rotation=90;break;
            case 4: screens[9]=remote(-1920);break; // new layout, still safe to inspect
            case 5: modes[8].hz=120;break;
        }
        assert(ur_display_promote(owner)==-1 && !ur_display_valid(owner));
        screens=original;
        modes[8].hz=60;
        assert(ur_display_promote(owner)==-1);
        screens=deferred; // owner has lost the right to revert even an exact match
        assert(ur_display_restore_state(ur_display_retire(owner))==-1 && primary()==8);
        assert(transactions==n+1);
    }
    {
        const auto n=transactions;
        auto *owner=open();
        primaryOverride=8; // ID updated before either origin.
        assert(ur_display_promote(owner)==0 && !ur_display_valid(owner));
        primaryOverride=0;
        screens=deferred;
        assert(ur_display_promote(owner)==1 && ur_display_valid(owner));
        assert(ur_display_restore_state(ur_display_retire(owner))==1 && transactions==n+2);
    }
    modes.clear();
    deferred.clear();
}
static void guardedLayouts() {
    const int moves=transactions;
    const auto allocations=created;
    // CoreGraphics can lose track of the physical sink before the driver
    // does, or the driver can be unavailable. Neither grants permission.
    for (auto state:{URExternalUnknown,URExternalConnected,URExternalHDMI}) {
        external=state;
        for (int kind=0;kind<4;++kind) {
            screens.clear();
            if (kind==1) screens[1]=panel();
            if (kind==2) screens[1]=remote(0);
            if (kind==3) {screens[1]=physical();screens.at(1).fallback=true;}
            assert(!URCanChangeLayout() && !ur_display_open(3840,2160,60));
        }
    }
    external=URExternalClear;
    screens={{1,physical()}};
    assert(URReadOutputState()==UROutputReady);
    assert(!URCanChangeLayout() && !ur_display_open(3840,2160,60));
    screens={{1,panel()}};
    screens.at(1).active=false;
    idleMain=1;
    assert(URReadOutputState()==UROutputInactive && !URCanChangeLayout());
    screens.at(1).asleep=true;
    assert(URReadOutputState()==UROutputSleeping && !URCanChangeLayout());
    idleMain=0;
    screens={{1,panel()}};
    unavailable=true;
    assert(URReadOutputState()==UROutputUnknown && !ur_display_open(3840,2160,60));
    unavailable=false;
    for (unsigned id=2;id<=64;++id) screens[id]=remote(1920*int(id-1));
    assert(URReadOutputState()==UROutputUnknown && !ur_display_open(3840,2160,60));
    screens={{1,panel()}};
    // A cable arrives after checking the initial output list but before
    // allocating the virtual display.
    connectDuringSnapshot=true;
    assert(!ur_display_open(3840,2160,60) && external==URExternalHDMI);
    assert(!connectDuringSnapshot && transactions==moves && created==allocations);
    external=URExternalClear;
    screens[8]=remote(1920);
    for (int change=0;change<4;++change) {
        auto *owner=ur_display_open(3840,2160,60);
        assert(owner);
        if (change==0) external=URExternalHDMI;
        if (change==1) screens.at(1).asleep=true;
        if (change==2) unavailable=true;
        if (change==3) screens.at(1).builtin=false;
        assert(ur_display_promote(owner)==-1 && transactions==moves);
        unavailable=false;
        external=URExternalClear;
        screens.at(1)=panel();
        ur_display_close(owner);
    }
    // Plugging a cable into the adapter during the transaction must cancel
    // the pending translation before CoreGraphics commits it.
    const int committed=commits,cancelled=cancellations;
    auto *owner=ur_display_open(3840,2160,60);
    assert(owner);
    connectDuringMove=true;
    assert(ur_display_promote(owner)==-1 && !connectDuringMove);
    assert(cancellations==cancelled+1 && commits==committed && primary()==1);
    ur_display_close(owner);
    external=URExternalClear;
    // An already applied layout must not trigger a second transaction on
    // disconnect if a hidden HDMI sink appears during sharing.
    owner=ur_display_open(3840,2160,60);
    assert(owner && ur_display_promote(owner)==1 && primary()==8);
    const auto beforeRelease=transactions;
    external=URExternalHDMI;
    auto token=ur_display_retire(owner);
    assert(ur_display_restore_state(token)<0 && primary()==8 && transactions==beforeRelease);
    external=URExternalClear;
    assert(!occupied && created==allocations);
}
static void headlessCreation() {
    screens.clear();
    const auto count=created;
    const int moves=transactions;
    assert(URReadOutputState()==UROutputEmpty && URCanChangeLayout());
    allowCreation=true;
    auto *owner=ur_display_open(3840,2160,60);
    allowCreation=false;
    assert(owner && ur_display_id(owner)==8 && created==count+1);
    assert(ur_display_promote(owner)==0); // not yet registered
    screens[8]=remote(0);
    assert(ur_display_promote(owner)==1 && ur_display_valid(owner));
    const auto token=ur_display_retire(owner);
    assert(ur_display_restore_state(token)==2);
    screens.clear();
    assert(ur_display_restore_state(token)==1 && transactions==moves);
}
static void deferredHeadlessRemoval() {
    idleMain=primaryOverride=0;
    external=URExternalClear;
    const int moves=transactions;
    screens={{3,physical()}};
    screens.at(3).fallback=true;
    allowCreation=true;
    auto *owner=ur_display_open_headless(3840,2160,120);
    allowCreation=false;
    assert(owner && ur_display_id(owner)==8);
    screens={{8,remote(0)}};
    screens.at(8).serial=modelSerial(3840,2160,120);
    modes[8]={3840,2160,120};
    assert(ur_display_promote(owner)==1 && !ur_display_retiring_headless());
    const auto token=ur_display_retire(owner);
    // WindowServer has deferred the unplug. Both mode and output still
    // look good, even after the caller's restore watchdog has expired.
    assert(ur_display_restore_state(token)==2 && URDrawableTarget(8));
    assert(ur_display_retiring_headless());
    assert(!ur_display_open_headless(3840,2160,120) && ur_display_waiting());
    assert(!ur_display_open_headless(3840,2160,60) && ur_display_waiting());
    for (auto port:{URExternalHDMI,URExternalUnknown}) {
        external=port;
        assert(!ur_display_retiring_headless());
    }
    external=URExternalClear;
    screens.at(8).serial++;
    assert(!ur_display_retiring_headless());
    screens.at(8).serial--;
    screens.at(8).mirror=true;
    assert(!ur_display_retiring_headless());
    screens.at(8).mirror=false;
    screens[9]=remote(1920);
    assert(!ur_display_retiring_headless());
    screens.erase(9);
    assert(ur_display_retiring_headless());
    screens={{19,physical()}};
    screens.at(19).fallback=true;
    assert(!ur_display_retiring_headless() && ur_display_restore_state(token)==1);
    // A genuine borrowed output can later use the same ID and mode.
    screens={{8,remote(0)}};
    screens.at(8).serial=modelSerial(3840,2160,120);
    auto *borrowed=ur_display_open_headless(3840,2160,120);
    assert(borrowed && ur_display_promote(borrowed)==1);
    ur_display_close(borrowed);
    assert(!ur_display_retiring_headless() && transactions==moves);
    screens.clear();
    modes.clear();
}
static void reused() {
    screens={{1,panel()},{8,remote(1920)},{9,remote(3840)}};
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
    screens={{1,panel()},{8,remote(1920)},{9,remote(3200)}};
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
    screens={{1,panel()}};
    auto *created=prepareNew();
    screens[8]=remote(1920);
    modes[8]={3840,2160,120};
    assert(ur_display_hz(created)==60 && ur_display_promote(created)==0);
    ur_display_close(created);
    modes.clear();
}
static void dormantFallback() {
    const int moves=transactions;
    screens={{9,physical()}};
    screens.at(9).fallback=true;
    screens.at(9).active=false;
    screens.at(9).asleep=true;
    idleMain=9;
    external=URExternalHDMI;
    assert(!URBareConsole() && !ur_display_open(3840,2160,60));
    external=URExternalClear;
    assert(URBareConsole() && !URCanUseExistingOutput() && !URCanChangeLayout());
    allowCreation=true;
    auto owner=ur_display_open(3840,2160,60);
    allowCreation=false;
    assert(owner && ur_display_promote(owner)==0);
    screens[8]=remote(0);
    screens.at(8).active=false;
    assert(ur_display_promote(owner)==0 && !URCanUseExistingOutput());
    assert(URRegisteringOutput(8,modelSerial(3840,2160,60),false));
    assert(!URRegisteringOutput(8,modelSerial(3840,2160,120),false));
    external=URExternalHDMI;
    assert(ur_display_promote(owner)==-1 && !URRegisteringOutput(8,modelSerial(3840,2160,60),false));
    external=URExternalClear;
    screens={{8,remote(0)}};
    idleMain=0;
    assert(ur_display_promote(owner)==1 && transactions==moves);
    const auto token=ur_display_retire(owner);
    screens={{10,physical()}};
    screens.at(10).fallback=true;
    screens.at(10).active=false;
    screens.at(10).asleep=true;
    idleMain=10;
    assert(ur_display_restore_state(token)==1 && transactions==moves);
    idleMain=0;
    screens.clear();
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
    screens={{1,panel()},{8,remote(1920)}};
    auto holder=ur_display_open(3840,2160,60);
    assert(holder && ur_display_promote(holder)==1);
    int count=transactions;
    screens.at(1).rotation=90;
    auto token=ur_display_retire(holder);
    assert(transactions==count && primary()==8 && ur_display_restore_state(token)==-1);
    screens={{1,panel()},{8,remote(1920)}};
    holder=ur_display_open(3840,2160,60);
    assert(holder && ur_display_promote(holder)==1);
    count=transactions;
    screens.at(8).remote=false; // replacement occupying the same position and ID
    assert(!ur_display_valid(holder));
    token=ur_display_retire(holder);
    assert(transactions==count && ur_display_restore_state(token)==-1);
    screens={{1,panel()},{8,remote(1920)}};
    holder=ur_display_open(3840,2160,60);
    screens[3]=physical(-1920);
    assert(ur_display_promote(holder)==-1 && transactions==count);
    ur_display_close(holder);
    screens.at(1).mirror=true;
    assert(!ur_display_open(3840,2160,60) && transactions==count);
}
static void restoreFailure() {
    screens={{1,panel()},{8,remote(1920)}};
    auto holder=ur_display_open(3840,2160,60);
    assert(holder && ur_display_promote(holder)==1);
    refuse=true;
    auto token=ur_display_retire(holder);
    assert(ur_display_restore_state(token)==-2 && primary()==8);
    refuse=false;
}
static void retainedAfterError() {
    for (bool changed:{true,false}) {
        screens={{1,panel()}};
        auto *owner=prepareNew();
        screens[8]=remote(1920);
        assert(ur_display_promote(owner)==1 && primary()==8);
        const int moved=transactions;
        if (changed) screens.at(1).rotation=90;
        else refuse=true;
        const auto token=ur_display_retire(owner);
        refuse=false;
        const int expected=moved+(changed?0:1);
        assert(transactions==expected && primary()==8);
        assert(ur_display_restore_state(token)==(changed?3:4));
        // The temporary display is gone. The old arrangement has not
        // returned yet, so only the original failure should remain.
        screens={{1,panel()}};
        screens.at(1).rotation=90;
        assert(ur_display_restore_state(token)==(changed?-1:-2));
        screens.at(1).rotation=0;
        assert(ur_display_restore_state(token)==1);
        assert(transactions==expected); // polling never retries the move
    }
}
static void automaticRouting() {
    idleMain=primaryOverride=0;
    modes.clear();
    screens.clear();
    external=URExternalClear;
    assert(URReadPhysicalState()==URPhysicalDetached);
    screens[1]=physical();
    screens[1].fallback=true;
    assert(URReadPhysicalState()==URPhysicalDetached && URDetachedFallback() && !URDormantDetachedOutput());
    external=URExternalHDMI;
    assert(!URDetachedFallback());
    external=URExternalClear;
    sleepScenario();
    // The same stale sleeping record on a Mac mini, before/after unplug.
    assert(URReadPhysicalState()==URPhysicalDetached && URDormantDetachedOutput() && !URDetachedFallback());
    external=URExternalHDMI;
    assert(URReadPhysicalState()==URPhysicalSleeping && !URDormantDetachedOutput());
    assert(!ur_display_open_headless(3840,2160,60) && URCanExtendDesktop());
    const int before=transactions;
    allowCreation=true;
    auto extension=ur_display_open_extension(1,3840,2160,60);
    allowCreation=false;
    assert(extension);
    screens[8]=remote(1920);
    assert(ur_display_extension_state(extension)==1 && ur_display_valid(extension));
    assert(!URDrawableTarget(1) && URDrawableTarget(8) && ur_display_extension_bound(extension));
    assert(primary()==1 && screens[1].asleep && transactions==before);
    const auto token=ur_display_retire(extension);
    screens.erase(8);
    assert(ur_display_restore_state(token)==1 && primary()==1 && screens[1].asleep && transactions==before);
    external=URExternalUnknown;
    assert(URReadPhysicalState()==URPhysicalUnknown);
    screens={{1,physical()}};
    idleMain=0;
    external=URExternalClear;
    assert(URReadPhysicalState()==URPhysicalUnknown);
    screens[1]=panel();
    assert(URReadPhysicalState()==URPhysicalReady);
    screens[1].asleep=true;
    assert(URReadPhysicalState()==URPhysicalSleeping);
    screens[1]=panel();
    external=URExternalHDMI;
    assert(URReadPhysicalState()==URPhysicalReady && URCanExtendDesktop());
    screens[2]=physical(1920);
    screens[2].active=false;screens[2].asleep=true;
    assert(URReadPhysicalState()==URPhysicalReady && URDrawableTarget(1));
    screens.erase(2);
    screens[1]=remote(0);
    external=URExternalConnected;
    assert(URReadPhysicalState()==URPhysicalSleeping);
    screens[2]=physical(1920);
    assert(URReadPhysicalState()==URPhysicalNoMain);
    external=URExternalClear;
}
static void parallelExtension() {
    const int moves=transactions;
    ur::desktop::Target previous{};
    for (bool builtin:{true,false}) {
        external=builtin ? URExternalClear : URExternalHDMI;
        screens={{1,builtin ? panel() : physical()}};
        modes={{1,{1920,1080,60.}}};
        assert(URReadPhysicalState()==URPhysicalReady);
        assert(!ur_display_open_headless(3840,2160,60));
        assert(!ur_display_open_extension(2,3840,2160,60));
        allowCreation=true;
        auto holder=ur_display_open_extension(1,3840,2160,60);
        allowCreation=false;
        assert(holder && !ur_display_valid(holder) && ur_display_extension_state(holder)==0);
        screens[8]=remote(-1920);
        assert(ur_display_extension_state(holder)==1 && ur_display_valid(holder));
        assert(ur_display_promote(holder)==-1 && primary()==1 && ur_display_extension_bound(holder));
        const auto target=ur::desktop::bind(8);
        assert(ur::desktop::valid(target) && !ur::desktop::valid(previous));
        assert(!ur::desktop::valid(ur::desktop::bind(1)) && !ur::desktop::valid(ur::desktop::bind(9)));
        screens[8].frame.origin.y=1;
        assert(!ur_display_valid(holder) && !ur_display_extension_bound(holder));
        screens[8]=remote(-1920);
        screens[8].serial++;
        assert(!ur_display_valid(holder) && !ur_display_extension_bound(holder));
        screens[8]=remote(-1920);
        screens[8].mirror=true;
        assert(!ur_display_valid(holder) && !ur::desktop::valid(target));
        screens[8]=remote(-1920);
        modes[1].hz=120;
        assert(!ur_display_valid(holder));
        modes[1].hz=60;
        screens[2]=physical(1920);
        assert(!ur_display_valid(holder));
        screens.erase(2);
        screens[1].frame.size.width=1280;
        assert(!ur_display_valid(holder));
        screens[1].frame.size.width=1920;
        primaryOverride=8;
        assert(!ur_display_valid(holder) && !ur_display_extension_bound(holder));
        primaryOverride=0;
        assert(ur_display_valid(holder));
        const auto token=ur_display_retire(holder);
        assert(!ur::desktop::valid(target) && ur_display_restore_state(token)==2);
        screens.erase(8);
        assert(primary()==1 && ur_display_restore_state(token)==1 && transactions==moves);
        previous=target;
    }
    external=URExternalClear;
}
static void dynamicModes() {
    using namespace ur::virtualScreen;
    assert(supportedSize(1512,948) && supportedSize(3024,1898));
    assert(!supportedSize(1512,949) && !supportedSize(3023,1898) && !supportedSize(3842,2160));
    // These sizes collide when width and height overlap at bit 16.
    assert(modelSerial(1512,1080,60)!=modelSerial(1514,1592,60));
    allowCreation=true;
    const auto permit=[] {return true;};
    for (int width:{2560,3024}) {
        assert(create(width,1898,60,permit));
        assert(lastScaleFlag==1 && lastMillimeters.width==width*25.4/220.0 &&
               lastMillimeters.height==1898*25.4/220.0);
    }
    assert(create(1512,948,120,permit));
    assert(lastScaleFlag==0 && lastMillimeters.width==600 && lastMillimeters.height<600);
    assert(create(1080,1920,60,permit));
    assert(lastScaleFlag==0 && lastMillimeters.height==600 && lastMillimeters.width<600);
    allowCreation=false;
}

int main() {
    @autoreleasepool {
        fresh();
        sleepPreflight();
        retainedCompanion();
        checkedWake();
        guardedLayouts();
        headlessCreation();
        delayedPromotion();
        reused();
        highRefresh();
        dormantFallback();
        headless();
        externalChange();
        restoreFailure();
        retainedAfterError();
        automaticRouting();
        parallelExtension();
        deferredHeadlessRemoval();
        dynamicModes();
        puts("Display restoration tests passed (simulated topology)");
    }
}
