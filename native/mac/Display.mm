#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
#include <algorithm>
#include <cmath>
#include <vector>
#include "Display.h"

#if !defined(UR_FIXTURE) && !defined(UR_WINDOW_FIXTURE)
// CoreGraphics has no public display-creation API. Only the experimental,
// opt-in Mac feature uses these runtime classes. Resolve their selectors
// before use so a missing API does not prevent normal physical sharing.
@protocol URScreenDescriptor <NSObject>
@property(nonatomic) unsigned int vendorID,productID,serialNum,serialNumber,maxPixelsWide,maxPixelsHigh;
@property(nonatomic) CGSize sizeInMillimeters;
@property(nonatomic) CGPoint redPrimary,greenPrimary,bluePrimary,whitePoint;
@property(nonatomic,strong) NSString *name;
@property(nonatomic,strong) id queue;
@end
@protocol URScreenMode <NSObject>
- (instancetype)initWithWidth:(unsigned int)w height:(unsigned int)h refreshRate:(double)hz;
@end
@protocol URScreenSettings <NSObject>
@property(nonatomic,strong) NSArray *modes;
@property(nonatomic) unsigned int hiDPI;
@end
@protocol URCreatedDisplay <NSObject>
- (instancetype)initWithDescriptor:(id)descriptor;
- (BOOL)applySettings:(id)settings;
@property(nonatomic,readonly) CGDirectDisplayID displayID;
@end

namespace {
struct Placement { CGDirectDisplayID id; CGRect frame; double rotation; bool remote; };
using Layout=std::vector<Placement>;
struct Snapshot {
    Layout active;
    std::vector<CGDirectDisplayID> online;
    CGDirectDisplayID main=0;
    bool fallback=false;
};
struct Owner {
    id<URCreatedDisplay> screen;
    Snapshot before,applied;
    CGPoint shift=CGPointZero;
    CGDirectDisplayID target=0;
    int width=0,height=0,hz=0;
};
struct Retirement {
    uint32_t token=0;
    Snapshot before;
    CGDirectDisplayID temporary=0;
    int error=0;
};
Retirement last;
bool occupied=false;
bool waiting=false;
constexpr uint32_t vendor=0x5552, product=0x1001;
uint32_t modelSerial(int width,int height,int hz) {
    return (uint32_t(width)<<15)^(uint32_t(height)<<7)^uint32_t(hz);
}
bool ours(CGDirectDisplayID id) {
    return CGDisplayVendorNumber(id)==vendor && CGDisplayModelNumber(id)==product;
}
bool snapshot(Snapshot &out) {
    CGDirectDisplayID screens[64];
    uint32_t count=0;
    if (CGGetOnlineDisplayList(64,screens,&count)!=kCGErrorSuccess || count>=64) return false;
    Snapshot result;
    result.online.assign(screens,screens+count);
    std::sort(result.online.begin(),result.online.end());
    if (CGGetActiveDisplayList(64,screens,&count)!=kCGErrorSuccess || count>=64) return false;
    result.main=CGMainDisplayID();
    if (count ? std::find(screens,screens+count,result.main)==screens+count : result.main!=0) return false;
    for (uint32_t i=0;i<count;i++) {
        const auto id=screens[i];
        if (CGDisplayIsInMirrorSet(id) || !std::binary_search(result.online.begin(),result.online.end(),id))
            return false;
        result.active.push_back({id,CGDisplayBounds(id),CGDisplayRotation(id),ours(id)});
    }
    // macOS can replace its sole headless 'virt' fallback with the new
    // primary. Recognize it only for read-back, never to modify it.
    result.fallback=count==1 && result.online.size()==1 && CGDisplayModelNumber(result.main)==0x76697274;
    out=std::move(result);
    return true;
}
bool sameLayout(const Snapshot& a,const Snapshot& b) {
    if (a.main!=b.main || a.online!=b.online || a.active.size()!=b.active.size()) return false;
    return std::all_of(a.active.begin(),a.active.end(),[&b](auto p){
        return std::any_of(b.active.begin(),b.active.end(),[p](auto q){
            return p.id==q.id && p.remote==q.remote && p.rotation==q.rotation && CGRectEqualToRect(p.frame,q.frame);
        });
    });
}
bool restored(const Snapshot &before,const Snapshot &current) {
    if (before.fallback==current.fallback && sameLayout(before,current)) return true;
    // A new fallback ID can be assigned after the temporary display goes.
    return before.fallback && current.fallback &&
           CGRectEqualToRect(before.active.front().frame,current.active.front().frame) &&
           before.active.front().rotation==current.active.front().rotation;
}
bool position(const Layout& layout,CGPoint origin) {
    CGDisplayConfigRef transaction=nullptr;
    if (CGBeginDisplayConfiguration(&transaction)!=kCGErrorSuccess) return false;
    for (const auto &p:layout) {
        if (CGConfigureDisplayOrigin(transaction,p.id,int32_t(p.frame.origin.x-origin.x),
                                    int32_t(p.frame.origin.y-origin.y))!=kCGErrorSuccess) {
            CGCancelDisplayConfiguration(transaction);
            return false;
        }
    }
    // Never persist a new arrangement across logout or application exit.
    return CGCompleteDisplayConfiguration(transaction,kCGConfigureForAppOnly)==kCGErrorSuccess;
}
// The near-4K option is a 2x virtual desktop. A retained 1x mode of the
// same pixel size would change both the UI scale and the input coordinate space.
bool matchingPoints(CGDirectDisplayID id,int width) {
    if (width!=3520) return true;
    const auto points=CGDisplayBounds(id).size;
    return points.width==1760 && points.height==990;
}
bool dimensions(const Owner& owner) {
    if (!matchingPoints(owner.target,owner.width)) return false;
    CGDisplayModeRef mode=CGDisplayCopyDisplayMode(owner.target);
    // CoreGraphics may not expose modes created after the first topology
    // query in this process. An independent mode probe must still confirm
    // pixel resolution and Hz before the caller may start the stream.
    if (!mode) return true;
    double hz=CGDisplayModeGetRefreshRate(mode);
    bool valid=CGDisplayModeGetPixelWidth(mode)==size_t(owner.width) &&
               CGDisplayModeGetPixelHeight(mode)==size_t(owner.height) &&
               std::isfinite(hz) && std::abs(hz-owner.hz)<1.0;
    CGDisplayModeRelease(mode);
    return valid;
}
int existingHz(CGDirectDisplayID id,int width,int height) {
    if (!matchingPoints(id,width)) return 0;
    CGDisplayModeRef mode=CGDisplayCopyDisplayMode(id);
    if (!mode) {
        // A serial only nominates a candidate. The independent probe must
        // still read the actual pixel dimensions and rate before use.
        const auto serial=CGDisplaySerialNumber(id);
        for (int hz:{60,120}) if (serial==modelSerial(width,height,hz)) return hz;
        return 0;
    }
    int result=0;
    if (CGDisplayModeGetPixelWidth(mode)==size_t(width) && CGDisplayModeGetPixelHeight(mode)==size_t(height)) {
        const double actual=CGDisplayModeGetRefreshRate(mode);
        for (int hz:{60,120}) if (std::abs(actual-hz)<1.0) result=hz;
    }
    CGDisplayModeRelease(mode);
    return result;
}
bool has(NSString *name,NSArray<NSString*> *selectors) {
    Class type=NSClassFromString(name);
    if (!type) return false;
    for (NSString *method in selectors) if (![type instancesRespondToSelector:NSSelectorFromString(method)]) return false;
    return true;
}
#ifndef UR_DISPLAY_EXISTING_ONLY
id<URCreatedDisplay> create(int width,int height,int hz) {
    id<URScreenDescriptor> desc=[NSClassFromString(@"CGVirtualDisplayDescriptor") new];
    desc.name=@"Uni Remote";
    // Fixed, non-device-derived model identifiers. Only one holder per app.
    desc.vendorID=vendor;
    desc.productID=product;
    const uint32_t serial=modelSerial(width,height,hz);
    desc.serialNum=serial;
    if ([desc respondsToSelector:@selector(setSerialNumber:)]) desc.serialNumber=serial;
    desc.queue=dispatch_get_global_queue(QOS_CLASS_USER_INITIATED,0);
    desc.maxPixelsWide=width;
    desc.maxPixelsHigh=height;
    desc.sizeInMillimeters=CGSizeMake(600.,600.*height/width);
    desc.whitePoint=CGPointMake(.3127,.3290);
    desc.redPrimary=CGPointMake(.64,.33);
    desc.greenPrimary=CGPointMake(.30,.60);
    desc.bluePrimary=CGPointMake(.15,.06);
    const int scale=width>=2560 ? 2 : 1;
    id<URScreenMode> mode=[(id<URScreenMode>)[NSClassFromString(@"CGVirtualDisplayMode") alloc]
        initWithWidth:width/scale height:height/scale refreshRate:hz];
    if (!mode) return nil;
    id<URScreenSettings> config=[NSClassFromString(@"CGVirtualDisplaySettings") new];
    config.hiDPI=scale==2;
    config.modes=@[mode];
    id<URCreatedDisplay> screen=[(id<URCreatedDisplay>)[NSClassFromString(@"CGVirtualDisplay") alloc] initWithDescriptor:desc];
    if (!screen || ![screen applySettings:config] || !screen.displayID) return nil;
    return screen;
}
#endif
}

#define UR_SCREEN extern "C" __attribute__((visibility("default")))
UR_SCREEN bool ur_display_headless() {
    Snapshot screens;
    return NSThread.isMainThread && snapshot(screens) && screens.active.empty() && screens.online.empty();
}
UR_SCREEN bool ur_display_supported() {
    @autoreleasepool {
        return NSThread.isMainThread &&
          has(@"CGVirtualDisplayDescriptor",@[@"setVendorID:",@"setProductID:",@"setSerialNum:",@"setQueue:",
              @"setMaxPixelsWide:",@"setMaxPixelsHigh:",@"setSizeInMillimeters:",@"setName:",@"setWhitePoint:",
              @"setRedPrimary:",@"setGreenPrimary:",@"setBluePrimary:"]) &&
          has(@"CGVirtualDisplayMode",@[@"initWithWidth:height:refreshRate:"]) &&
          has(@"CGVirtualDisplaySettings",@[@"setHiDPI:",@"setModes:"]) &&
          has(@"CGVirtualDisplay",@[@"initWithDescriptor:",@"applySettings:",@"displayID"]);
    }
}
UR_SCREEN void *ur_display_open(int width,int height,int hz) {
    if (!ur_display_supported()) return nullptr;
    waiting=false;
    if (occupied || (hz!=60 && hz!=120)) return nullptr;
    if (!((width==1920 && height==1080) || (width==2560 && height==1600) ||
          (width==3024 && height==1964) || (width==3840 && height==2160) ||
          (width==3520 && height==1980))) return nullptr;
    @autoreleasepool {
        Snapshot before;
        if (!snapshot(before)) return nullptr;
        // Some headless configurations keep the last display online after
        // the owner exits. Reuse a matching online mode. Never allocate a
        // succession of duplicate monitor IDs during reconnect storms.
        CGDirectDisplayID match=0;
        int sourceHz=0;
        for (auto p:before.active) {
            if (!p.remote) continue;
            const int existing=existingHz(p.id,width,height);
            if (existing<hz || (match && existing!=hz)) continue;
            match=p.id;
            sourceHz=existing;
            if (existing==hz) break; // prefer exact, even after a faster candidate
        }
        if (match) {
            occupied=true;
            return new Owner{nil,std::move(before),{},CGPointZero,match,width,height,sourceHz};
        }
        // Online includes inactive, sleeping and retiring displays. A
        // reconnect must not pile up one new monitor per requested mode.
        if (std::any_of(before.online.begin(),before.online.end(),ours)) {
            waiting=true;
            return nullptr;
        }
#ifdef UR_DISPLAY_EXISTING_ONLY
        // The bounded lab executable can borrow, but can never allocate.
        return nullptr;
#else
        @try {
            id<URCreatedDisplay> screen=create(width,height,hz);
            if (!screen || std::binary_search(before.online.begin(),before.online.end(),screen.displayID)) return nullptr;
            auto owner=new Owner{screen,std::move(before),{},CGPointZero,screen.displayID,width,height,hz};
            occupied=true;
            return owner;
        } @catch(NSException *exception) { return nullptr; }
#endif
    }
}
UR_SCREEN bool ur_display_waiting() { return NSThread.isMainThread && waiting; }
UR_SCREEN uint32_t ur_display_id(void *holder) {
    return holder && NSThread.isMainThread ? static_cast<Owner*>(holder)->target : 0;
}
UR_SCREEN int ur_display_hz(void *holder) {
    return holder && NSThread.isMainThread ? static_cast<Owner*>(holder)->hz : 0;
}
UR_SCREEN bool ur_display_valid(void *holder) {
    if (!holder || !NSThread.isMainThread) return false;
    const auto &owner=*static_cast<Owner*>(holder);
    return CGMainDisplayID()==owner.target && CGDisplayIsActive(owner.target) && ours(owner.target) &&
           !CGDisplayIsInMirrorSet(owner.target) && dimensions(owner);
}
UR_SCREEN int ur_display_promote(void *holder) {
    if (!holder || !NSThread.isMainThread) return -1;
    auto &owner=*static_cast<Owner*>(holder);
    if (!CGDisplayIsActive(owner.target) || !ours(owner.target) || !dimensions(owner)) return 0;
    if (CGDisplayIsInMirrorSet(owner.target)) return -1;
    if (CGMainDisplayID()==owner.target) return 1;
    if (!owner.applied.active.empty()) return 0;
    Snapshot current;
    if (!snapshot(current)) return 0;
    if (std::none_of(current.active.begin(),current.active.end(),[&](auto p){return p.id==owner.target;})) return 0;
    // Only translate an intact, original layout. A sole headless fallback
    // can disappear automatically, in which case the target is already main
    // and no transaction is needed.
    Snapshot original=current;
    if (owner.screen) {
        std::erase_if(original.active,[&](auto p){return p.id==owner.target;});
        std::erase(original.online,owner.target);
    }
    if (!sameLayout(original,owner.before)) return -1;
    auto targetOrigin=CGDisplayBounds(owner.target).origin;
    if (!position(current.active,targetOrigin)) return -1;
    owner.shift=targetOrigin;
    owner.applied=std::move(current);
    owner.applied.main=owner.target;
    for (auto &p:owner.applied.active) {
        p.frame.origin.x-=targetOrigin.x;
        p.frame.origin.y-=targetOrigin.y;
    }
    return ur_display_valid(holder)?1:0;
}
UR_SCREEN uint32_t ur_display_retire(void *holder) {
    if (!holder || !NSThread.isMainThread) return 0;
    auto owner=static_cast<Owner*>(holder);
    if (++last.token==0) ++last.token;
    last.before=std::move(owner->before);
    last.temporary=owner->screen ? owner->target : 0;
    last.error=0;
    // Restore only our common-origin translation. No new position is
    // invented for the temporary screen. Leave external edits untouched.
    if (!owner->applied.active.empty()) {
        Snapshot current;
        if (!snapshot(current) || !sameLayout(current,owner->applied)) last.error=-1;
        else if (!position(current.active,CGPointMake(-owner->shift.x,-owner->shift.y))) last.error=-2;
    }
    delete owner;
    occupied=false;
    return last.token;
}
UR_SCREEN int ur_display_restore_state(uint32_t token) {
    if (!NSThread.isMainThread || occupied || !token || token!=last.token) return -3;
    Snapshot current;
    if (!snapshot(current)) return last.error;
    if (last.temporary && std::binary_search(current.online.begin(),current.online.end(),last.temporary) &&
        ours(last.temporary)) {
        // Keep the retirement pending without hiding the original problem.
        // If the system later restores the layout, the next poll can return 1.
        if (last.error==-1) return 3;
        if (last.error==-2) return 4;
        return 2;
    }
    return restored(last.before,current) ? 1 : last.error;
}
UR_SCREEN void ur_display_close(void *holder) { (void)ur_display_retire(holder); }
#endif
