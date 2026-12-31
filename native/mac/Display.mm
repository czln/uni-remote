#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
#include <algorithm>
#include <cmath>
#include <memory>
#include <vector>
#include "Display.h"
#include "OutputPower.h"

#if !defined(UR_FIXTURE) && !defined(UR_WINDOW_FIXTURE)
#include "VirtualScreen.h"
#include "DesktopTarget.hpp"

namespace {
struct Placement {
    CGDirectDisplayID id;
    CGRect frame;
    double rotation;
    bool remote;
    uint32_t vendorID,productID,serial;
};
using Layout=std::vector<Placement>;
struct Snapshot {
    Layout active;
    std::vector<CGDirectDisplayID> online;
    CGDirectDisplayID main=0;
    bool fallback=false;
    // Sleeping physical main, possibly with one active Uni Remote companion.
    // Keep the observed power state separate from the layout coordinates.
    Placement sleeping{};
};
// Local metadata only. A wake can change which screens are active, but
// must not let a fresh layout or a different monitor inherit the request.
struct CompanionMode {
    size_t width=0,height=0;
    double hz=0;
    bool operator==(const CompanionMode&) const = default;
};
struct SleepSnapshot {
    Snapshot layout;
    CompanionMode mode;
};
// At most one preparation owns a token. Never dereference an arbitrary
// pointer supplied to the bridge or a pointer already closed by cancellation.
std::unique_ptr<SleepSnapshot> preparing;
struct Promotion {
    // Both layouts include the temporary screen and the sleeping primary.
    // Neither is evidence that WindowServer actually made the switch.
    Snapshot submitted,expected;
    unsigned stableReads=0;
    bool confirmed=false,changed=false,noRetry=false;
};
struct Owner {
    id<URCreatedDisplay> screen;
    Snapshot before;
    Promotion promotion;
    CGPoint shift=CGPointZero;
    CGDirectDisplayID target=0;
    int width=0,height=0,hz=0;
    bool headlessOnly=false,extended=false;
    ur::desktop::Target binding{};
    std::vector<CompanionMode> originalModes{};
};
struct Retirement {
    uint32_t token=0;
    Snapshot before;
    CGDirectDisplayID temporary=0;
    uint32_t headlessSerial=0;
    int error=0;
    std::vector<CompanionMode> originalModes{};
};
Retirement last;
bool occupied=false;
bool waiting=false;
using ur::virtualScreen::vendor;
using ur::virtualScreen::product;
using ur::virtualScreen::modelSerial;
bool ours(CGDirectDisplayID id) {
    return CGDisplayVendorNumber(id)==vendor && CGDisplayModelNumber(id)==product;
}
bool sameDevice(const Placement& p) {
    return CGDisplayIsOnline(p.id) && CGDisplayVendorNumber(p.id)==p.vendorID &&
        CGDisplayModelNumber(p.id)==p.productID && CGDisplaySerialNumber(p.id)==p.serial;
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
    if (count && !result.main) return false;
    if (result.main && std::find(screens,screens+count,result.main)==screens+count) {
        const auto id=result.main;
        if (!count && result.online.size()==1 && result.online.front()==id &&
            CGDisplayModelNumber(id)==0x76697274 && URBareConsole()) {
            result.fallback=true;
            out=std::move(result);
            return true;
        }
        if (count>1 || result.online.size()!=count+1 ||
            !std::binary_search(result.online.begin(),result.online.end(),id) || !CGDisplayIsOnline(id) ||
            CGDisplayIsActive(id) || !CGDisplayIsAsleep(id) || CGDisplayIsInMirrorSet(id)) return false;
        const auto v=CGDisplayVendorNumber(id),p=CGDisplayModelNumber(id);
        const auto frame=CGDisplayBounds(id);
        const auto rotation=CGDisplayRotation(id);
        if (!v || !p || (v==vendor && p==product) || p==0x76697274 ||
            !CGPointEqualToPoint(frame.origin,CGPointZero) || CGRectIsEmpty(frame) ||
            !std::isfinite(frame.size.width) || !std::isfinite(frame.size.height) || !std::isfinite(rotation)) return false;
        result.sleeping={id,frame,rotation,false,v,p,CGDisplaySerialNumber(id)};
        // Creating a virtual display can leave the sleeping TV as main,
        // even when the only active display is the new secondary.
        if (count) {
            const auto candidate=screens[0];
            if (!candidate || !std::binary_search(result.online.begin(),result.online.end(),candidate) ||
                !ours(candidate) || !CGDisplayIsOnline(candidate) || !CGDisplayIsActive(candidate) ||
                CGDisplayIsAsleep(candidate) || CGDisplayIsInMirrorSet(candidate)) return false;
            const auto other=CGDisplayBounds(candidate);
            if (CGRectIsEmpty(other) || !std::isfinite(other.size.width) || !std::isfinite(other.size.height) ||
                !std::isfinite(other.origin.x) || !std::isfinite(other.origin.y) ||
                CGRectIntersectsRect(frame,other)) return false;
        }
    }
    for (uint32_t i=0;i<count;i++) {
        const auto id=screens[i];
        if (CGDisplayIsInMirrorSet(id) || !std::binary_search(result.online.begin(),result.online.end(),id))
            return false;
        const auto v=CGDisplayVendorNumber(id),p=CGDisplayModelNumber(id);
        result.active.push_back({id,CGDisplayBounds(id),CGDisplayRotation(id),v==vendor && p==product,
                                 v,p,CGDisplaySerialNumber(id)});
    }
    // macOS can replace its sole headless 'virt' fallback with the new
    // primary. Recognize it only for read-back, never to modify it.
    result.fallback=count==1 && result.online.size()==1 && CGDisplayModelNumber(result.main)==0x76697274;
    out=std::move(result);
    return true;
}
// A sleeping TV can wake while the virtual display is being registered.
// Its power state may change; its physical identity and geometry may not.
bool sameSource(const Snapshot& before,const Snapshot& current,bool allowTranslation) {
    const auto &s=before.sleeping;
    if (!s.id || !std::binary_search(current.online.begin(),current.online.end(),s.id) ||
        !sameDevice(s) || CGDisplayIsInMirrorSet(s.id))
        return false;
    const auto it=std::find_if(current.active.begin(),current.active.end(),[&](auto p){return p.id==s.id;});
    const bool active=it!=current.active.end();
    if (bool(CGDisplayIsActive(s.id))!=active || bool(CGDisplayIsAsleep(s.id))==active) return false;
    const CGRect frame=CGDisplayBounds(s.id);
    if (active && (it->remote || !CGRectEqualToRect(frame,it->frame) || it->rotation!=s.rotation)) return false;
    return CGDisplayRotation(s.id)==s.rotation && CGSizeEqualToSize(frame.size,s.frame.size) &&
        (allowTranslation || CGPointEqualToPoint(frame.origin,s.frame.origin));
}
bool sameLayout(const Snapshot& a,const Snapshot& b,bool checkPrimary=true) {
    if ((checkPrimary && a.main!=b.main) || a.online!=b.online || a.active.size()!=b.active.size()) return false;
    return std::all_of(a.active.begin(),a.active.end(),[&b](auto p){
        return std::any_of(b.active.begin(),b.active.end(),[p](auto q){
            return p.id==q.id && p.remote==q.remote && p.vendorID==q.vendorID && p.productID==q.productID &&
                p.serial==q.serial && p.rotation==q.rotation && CGRectEqualToRect(p.frame,q.frame);
        });
    });
}
bool restored(const Snapshot &before,const Snapshot &current) {
    if (before.sleeping.id) {
        if (!sameSource(before,current,false)) return false;
        // Only the TV can have changed power state. Any companion must be
        // back at its original origin and still be a Uni Remote display.
        auto comparable=current;
        std::erase_if(comparable.active,[&](auto p){return p.id==before.sleeping.id;});
        return sameLayout(before,comparable);
    }
    if (before.fallback==current.fallback && sameLayout(before,current)) return true;
    if (before.active.empty() || current.active.empty())
        return before.fallback && current.fallback && before.active.empty() && current.active.empty();
    // A new fallback ID can be assigned after the temporary display goes.
    return before.fallback && current.fallback &&
           CGRectEqualToRect(before.active.front().frame,current.active.front().frame) &&
           before.active.front().rotation==current.active.front().rotation;
}
bool companionMode(const Snapshot& before,CompanionMode &out) {
    if (before.active.empty()) return true;
    const auto &p=before.active.front();
    if (before.active.size()!=1 || !p.remote || !sameDevice(p) ||
        !CGDisplayIsActive(p.id) || CGDisplayIsAsleep(p.id) || CGDisplayIsInMirrorSet(p.id) ||
        !CGRectEqualToRect(CGDisplayBounds(p.id),p.frame) || CGDisplayRotation(p.id)!=p.rotation) return false;
    CGDisplayModeRef mode=CGDisplayCopyDisplayMode(p.id);
    // A holding process may lack the mode object. Keep that absence distinct
    // from a read-back mode. The existing serial/independent probe checks
    // are still mandatory when resolving the requested companion.
    if (!mode) return p.serial!=0;
    out={CGDisplayModeGetPixelWidth(mode),CGDisplayModeGetPixelHeight(mode),CGDisplayModeGetRefreshRate(mode)};
    CGDisplayModeRelease(mode);
    return out.width && out.height && std::isfinite(out.hz) && out.hz>0;
}
bool checkSource(const Snapshot& before,const SleepSnapshot *saved) {
    const auto expected=before.sleeping.id;
    Snapshot current;
    if (!expected || !snapshot(current) || !restored(before,current)) return false;
    // The legacy path must still see a sleeping panel at the point of use.
    // The token path additionally accepts the identical, now awake panel.
    if (!saved) return current.sleeping.id==expected && CGMainDisplayID()==expected;
    CompanionMode mode;
    return companionMode(before,mode) && mode==saved->mode && CGMainDisplayID()==expected;
}
// CGGetActiveDisplayList omits sleeping panels even when they own the
// origin. Translate both sets of coordinates together and compare both
// before undoing that translation. Never change power or mirroring.
bool includeSourcePlacement(const Snapshot& before,Snapshot &layout) {
    const auto &s=before.sleeping;
    if (!s.id) return true;
    if (!sameSource(before,layout,true)) return false;
    if (std::none_of(layout.active.begin(),layout.active.end(),[&](auto p){return p.id==s.id;})) {
        auto location=s;
        location.frame=CGDisplayBounds(s.id);
        layout.active.insert(layout.active.begin(),location);
    }
    return true;
}
bool position(const Layout& layout,CGPoint origin,bool headlessOnly) {
    const auto permitted=[=] {
        return URCanChangeLayout() && (!headlessOnly || URReadPhysicalState()==URPhysicalDetached);
    };
    if (!permitted()) return false;
    // ConfigureDisplayOrigin takes signed integer points. Never truncate a
    // fractional/overflowing translation that cannot be reversed exactly.
    const auto representable=[](double value) {
        return value>=INT32_MIN && value<=INT32_MAX && value==std::trunc(value);
    };
    for (const auto &p:layout) {
        if (!sameDevice(p) || !representable(p.frame.origin.x-origin.x) || !representable(p.frame.origin.y-origin.y) ||
            !CGRectEqualToRect(CGDisplayBounds(p.id),p.frame) || CGDisplayIsInMirrorSet(p.id) ||
            CGDisplayRotation(p.id)!=p.rotation || ours(p.id)!=p.remote) return false;
    }
    CGDisplayConfigRef transaction=nullptr;
    if (CGBeginDisplayConfiguration(&transaction)!=kCGErrorSuccess) return false;
    for (const auto &p:layout) {
        if (CGConfigureDisplayOrigin(transaction,p.id,int32_t(p.frame.origin.x-origin.x),
                                    int32_t(p.frame.origin.y-origin.y))!=kCGErrorSuccess) {
            CGCancelDisplayConfiguration(transaction);
            return false;
        }
    }
    if (!permitted()) {
        CGCancelDisplayConfiguration(transaction);
        return false;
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

// WindowServer omits sleeping panels (and mirrored sinks) from the active
// list. Keep a read-only snapshot of all online displays, without translating
// their origins. A power transition alone does not change the layout.
bool extensionSnapshot(Snapshot& out) {
    CGDirectDisplayID ids[64]{};
    uint32_t count=0;
    Snapshot result;
    result.main=CGMainDisplayID();
    if (!result.main || CGGetOnlineDisplayList(64,ids,&count)!=kCGErrorSuccess || count>=64) return false;
    for (uint32_t i=0;i<count;i++) {
        const auto d=ids[i];
        if (!d || !CGDisplayIsOnline(d)) return false;
        result.online.push_back(d);
        const auto v=CGDisplayVendorNumber(d),m=CGDisplayModelNumber(d);
        result.active.push_back({d,CGDisplayBounds(d),CGDisplayRotation(d),v==vendor && m==product,
                                 v,m,CGDisplaySerialNumber(d)});
    }
    std::sort(result.online.begin(),result.online.end());
    if (!std::binary_search(result.online.begin(),result.online.end(),result.main) ||
        std::adjacent_find(result.online.begin(),result.online.end())!=result.online.end() ||
        result.main!=CGMainDisplayID()) return false;
    out=std::move(result);
    return true;
}

// An extension leaves every existing display in its original coordinate
// space. A logical CGRect alone cannot detect a change of Retina mode.
bool originalModes(const Snapshot &layout,std::vector<CompanionMode>& modes) {
    for (const auto& p:layout.active) {
        if (!sameDevice(p) || !CGRectEqualToRect(CGDisplayBounds(p.id),p.frame)) return false;
        // No active mode is required for a sleeping output. Only compare
        // modes when known on both reads, and always compare its geometry.
        CGDisplayModeRef m=CGDisplayCopyDisplayMode(p.id);
        if (!m) {
            if (URDrawableTarget(p.id) && !CGDisplayIsInMirrorSet(p.id)) return false;
            modes.emplace_back();
            continue;
        }
        const CompanionMode mode{CGDisplayModeGetPixelWidth(m),CGDisplayModeGetPixelHeight(m),
                                 CGDisplayModeGetRefreshRate(m)};
        CGDisplayModeRelease(m);
        if (!mode.width || !mode.height || !std::isfinite(mode.hz) || mode.hz<0) return false;
        modes.push_back(mode);
    }
    return !modes.empty();
}
bool unchangedModes(const Snapshot& layout,const std::vector<CompanionMode>& before) {
    std::vector<CompanionMode> current;
    if (!originalModes(layout,current) || current.size()!=before.size()) return false;
    for (size_t i=0;i<current.size();i++)
        if (before[i].width && current[i].width && current[i]!=before[i]) return false;
    return true;
}
int extensionState(Owner& owner) {
    if (!owner.extended || !owner.screen || owner.target!=owner.screen.displayID) return -1;
    const auto target=owner.target;
    Snapshot now;
    if (!extensionSnapshot(now) || now.main!=owner.before.main || !URCanExtendDesktop()) return -1;
    const auto online=std::erase(now.online,target);
    const auto active=std::erase_if(now.active,[&](const auto& p){return p.id==target;});
    if (!sameLayout(owner.before,now) || !unchangedModes(owner.before,owner.originalModes)) return -1;
    if (online!=1 || active!=1 || !CGDisplayIsOnline(target) || !CGDisplayIsActive(target) || CGDisplayIsAsleep(target))
        return owner.binding.epoch ? -1 : 0;
    const auto serial=modelSerial(owner.width,owner.height,owner.hz);
    if (!ours(target) || CGDisplaySerialNumber(target)!=serial || CGDisplayIsInMirrorSet(target) ||
        CGDisplayIsBuiltin(target)) return -1;
    const CGRect rect=CGDisplayBounds(target);
    if (!std::isfinite(rect.origin.x) || !std::isfinite(rect.origin.y) ||
        !std::isfinite(rect.size.width) || !std::isfinite(rect.size.height) ||
        CGRectIsEmpty(rect) || !dimensions(owner) ||
        std::any_of(now.active.begin(),now.active.end(),[&](auto p){return CGRectIntersectsRect(rect,p.frame);}))
        return owner.binding.epoch ? -1 : 0;
    if (!owner.binding.epoch) {
        owner.binding={0,target,now.main,serial,rect};
        ur::desktop::publish(owner.binding);
    }
    return ur::desktop::valid(owner.binding) ? 1 : -1;
}
bool headlessAllowed() {
    return URReadPhysicalState()==URPhysicalDetached && URCanStartVirtual();
}
enum class Readback { pending,original,confirmed,changed };
Readback readPromotion(Owner& owner,Snapshot& current) {
    auto &p=owner.promotion;
    if (p.changed) return Readback::changed;
    if (!snapshot(current)) {
        // An inconsistent inventory is not proof that a submitted change
        // failed. It also breaks the uninterrupted chain needed for a retry.
        p.noRetry=true;
        p.stableReads=0;
        return Readback::pending;
    }
    if (current.online==p.submitted.online && includeSourcePlacement(owner.before,current) &&
        CGDisplayIsActive(owner.target) && !CGDisplayIsAsleep(owner.target) &&
        !CGDisplayIsInMirrorSet(owner.target) && ours(owner.target) &&
        ((p.confirmed && !owner.before.sleeping.id) || dimensions(owner))) {
        if (sameLayout(current,p.expected)) {
            p.confirmed=true;
            return Readback::confirmed;
        }
        if (!p.confirmed && sameLayout(current,p.submitted)) {
            if (current.sleeping.id!=p.submitted.sleeping.id) p.noRetry=true;
            return Readback::original;
        }
        // ID and geometry come from separate CoreGraphics reads. Allow
        // either one to lag if every coordinate still exactly matches one
        // of the two known layouts. No further writes on a partial read.
        if (!p.confirmed &&
            ((current.main==p.expected.main && sameLayout(current,p.submitted,false)) ||
             (current.main==p.submitted.main && sameLayout(current,p.expected,false)))) {
            p.noRetry=true;
            p.stableReads=0;
            return Readback::pending;
        }
    }
    // A third layout, a display replacement, or a previously confirmed
    // layout reverting is an external change. Never reclaim its origin.
    p.changed=true;
    return Readback::changed;
}
int observePromotion(Owner& owner,bool poll) {
    auto &p=owner.promotion;
    Snapshot current;
    switch (readPromotion(owner,current)) {
        case Readback::pending: return 0;
        case Readback::changed: return -1;
        case Readback::confirmed: return dimensions(owner) ? 1 : -1;
        case Readback::original: break;
    }
    if (!poll) return 0;
    // At 50 ms per poll, wait about half a second before a single
    // re-submission, and stop well before the caller's six-second watchdog.
    constexpr unsigned retryAfter=10, unchangedAfter=24;
    if (p.stableReads<unchangedAfter) ++p.stableReads;
    if (p.stableReads>=unchangedAfter) return -2;
    if (p.stableReads!=retryAfter || p.noRetry) return 0;
    p.noRetry=true;
    // Only retry the opt-in single sleeping panel + one known Uni Remote
    // mode. Do not repeat a transaction on a general desktop layout.
    const auto id=owner.before.sleeping.id;
    if (!id || current.sleeping.id!=id || current.main!=id || current.online.size()!=2 ||
        p.submitted.sleeping.id!=id || CGDisplaySerialNumber(owner.target)!=modelSerial(owner.width,owner.height,owner.hz) ||
        existingHz(owner.target,owner.width,owner.height)!=owner.hz) return 0;
    Snapshot verified;
    const auto lastCheck=readPromotion(owner,verified);
    if (lastCheck==Readback::confirmed) return 1;
    if (lastCheck==Readback::changed) return -1;
    if (lastCheck!=Readback::original || verified.sleeping.id!=id || CGMainDisplayID()!=id) return 0;
    if (!position(verified.active,owner.shift,owner.headlessOnly)) return -1;
    return observePromotion(owner,false);
}
}

#define UR_SCREEN extern "C" __attribute__((visibility("default")))
UR_SCREEN bool ur_display_headless() {
    Snapshot screens;
    return NSThread.isMainThread && snapshot(screens) && screens.active.empty() && screens.online.empty();
}
UR_SCREEN bool ur_display_retiring_headless() {
    // An activity request is only appropriate for our own retired, sole
    // virtual primary. A matching mode on a borrowed display is insufficient.
    if (!NSThread.isMainThread) return false;
    const auto target=last.temporary;
    if (occupied || preparing || !target || !last.headlessSerial ||
        last.error || URReadPhysicalState()!=URPhysicalDetached) return false;
    Snapshot now;
    return snapshot(now) && now.main==target && now.online.size()==1 && now.active.size()==1 &&
        now.active.front().id==target && now.active.front().remote &&
        now.active.front().serial==last.headlessSerial && !CGDisplayIsBuiltin(target) &&
        URDrawableTarget(target) && CGMainDisplayID()==target && URReadPorts(true)==URExternalClear;
}
UR_SCREEN bool ur_display_sleeping_primary(uint32_t expected) {
    Snapshot screens;
    return expected && NSThread.isMainThread && !occupied && snapshot(screens) &&
        screens.sleeping.id==expected && CGMainDisplayID()==expected;
}
UR_SCREEN void *ur_display_sleep_snapshot(uint32_t expected) {
    if (!expected || !NSThread.isMainThread || occupied || preparing) return nullptr;
    auto token=std::make_unique<SleepSnapshot>();
    auto &layout=token->layout;
    if (!snapshot(layout) || layout.sleeping.id!=expected ||
        !companionMode(layout,token->mode) || !checkSource(layout,nullptr)) return nullptr;
    preparing=std::move(token);
    return preparing.get();
}
UR_SCREEN void ur_display_sleep_snapshot_close(void *token) {
    if (NSThread.isMainThread && token && token==preparing.get()) preparing.reset();
}
UR_SCREEN bool ur_display_supported() {
    @autoreleasepool { return ur::virtualScreen::supported(); }
}
static void *openDisplay(uint32_t expected,int width,int height,int hz,const SleepSnapshot *saved=nullptr,
                         bool headlessOnly=false,uint32_t extendMain=0) {
    const auto allowed=extendMain ? URCanExtendDesktop : headlessOnly ? headlessAllowed : URCanStartVirtual;
    waiting=false;
    if (!ur_display_supported() || !allowed()) return nullptr;
    if (occupied || (!saved && preparing) || (hz!=60 && hz!=120)) return nullptr;
    if (!((width==1920 && height==1080) || (width==2560 && height==1600) ||
          (width==3024 && height==1964) || (width==3840 && height==2160) ||
          (width==3520 && height==1980))) return nullptr;
    @autoreleasepool {
        Snapshot before;
        if (saved) {
            if (saved->layout.sleeping.id!=expected || !checkSource(saved->layout,saved)) return nullptr;
            // The holder owns its own snapshot, independent of token lifetime.
            before=saved->layout;
        } else if (extendMain) {
            if (!extensionSnapshot(before)) return nullptr;
        } else if (!snapshot(before) || before.sleeping.id!=expected) return nullptr;
        std::vector<CompanionMode> modes;
        if (extendMain && (before.main!=extendMain || before.fallback ||
            before.active.size()!=before.online.size() || !originalModes(before,modes))) return nullptr;
        // A timed-out restore is still a retirement. In particular, a fresh
        // mode readback cannot prove that the display has a live owner.
        if (headlessOnly && last.headlessSerial && std::any_of(before.active.begin(),before.active.end(),
            [](const Placement& p){return p.id==last.temporary && p.remote && p.serial==last.headlessSerial;})) {
            waiting=true;
            return nullptr;
        }
        // Some headless configurations keep the last display online after
        // the owner exits. Reuse a matching online mode. Never allocate a
        // succession of duplicate monitor IDs during reconnect storms.
        CGDirectDisplayID match=0;
        int sourceHz=0;
        for (auto p:before.active) {
            if (!p.remote || extendMain) continue;
            const int existing=existingHz(p.id,width,height);
            if (existing<hz || ((expected || match) && existing!=hz)) continue;
            match=p.id;
            sourceHz=existing;
            if (existing==hz) break; // prefer exact, even after a faster candidate
        }
        if (match) {
            if (expected) {
                if (!checkSource(before,saved) ||
                    existingHz(match,width,height)!=hz || CGMainDisplayID()!=expected) return nullptr;
            }
            occupied=true;
            return new Owner{nil,std::move(before),{},CGPointZero,match,width,height,sourceHz,headlessOnly};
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
            if (expected && !checkSource(before,saved)) return nullptr;
            if (!allowed() || (extendMain && CGMainDisplayID()!=extendMain)) return nullptr;
            id<URCreatedDisplay> screen=ur::virtualScreen::create(width,height,hz,allowed);
            if (!screen || std::binary_search(before.online.begin(),before.online.end(),screen.displayID)) return nullptr;
            auto owner=new Owner{screen,std::move(before),{},CGPointZero,screen.displayID,width,height,hz};
            owner->headlessOnly=headlessOnly;
            owner->extended=extendMain!=0;
            owner->originalModes=std::move(modes);
            occupied=true;
            return owner;
        } @catch(NSException *exception) { return nullptr; }
#endif
    }
}
UR_SCREEN void *ur_display_open(int width,int height,int hz) {
    return openDisplay(0,width,height,hz);
}
UR_SCREEN void *ur_display_open_headless(int width,int height,int hz) {
    return openDisplay(0,width,height,hz,nullptr,true);
}
UR_SCREEN uint32_t ur_display_main() {
    return NSThread.isMainThread ? CGMainDisplayID() : 0;
}
UR_SCREEN void *ur_display_open_extension(uint32_t main,int width,int height,int hz) {
    return main ? openDisplay(0,width,height,hz,nullptr,false,main) : nullptr;
}
UR_SCREEN int ur_display_extension_state(void *holder) {
    if (!holder || !NSThread.isMainThread) return -1;
    return extensionState(*static_cast<Owner*>(holder));
}
// The input path rechecks the bound identity and frame for every event.
// Full topology and display mode enumeration runs on display changes and polls.
UR_SCREEN bool ur_display_extension_bound(void *holder) {
    if (!holder || !NSThread.isMainThread) return false;
    const auto& owner=*static_cast<Owner*>(holder);
    return owner.extended && ur::desktop::valid(owner.binding);
}
UR_SCREEN void *ur_display_open_sleeping(uint32_t expected,int width,int height,int hz) {
    return expected ? openDisplay(expected,width,height,hz) : nullptr;
}
UR_SCREEN void *ur_display_open_checked(void *token,int width,int height,int hz) {
    if (!NSThread.isMainThread || !token || token!=preparing.get()) return nullptr;
    return openDisplay(preparing->layout.sleeping.id,width,height,hz,preparing.get());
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
    auto &owner=*static_cast<Owner*>(holder);
    if (owner.extended) return owner.binding.epoch && extensionState(owner)==1;
    if (owner.headlessOnly && URReadPhysicalState()!=URPhysicalDetached) return false;
    if (!owner.promotion.expected.active.empty()) {
        Snapshot current;
        return readPromotion(owner,current)==Readback::confirmed && dimensions(owner);
    }
    if (owner.before.sleeping.id) {
        Snapshot current;
        if (!snapshot(current) || current.online.size()!=2 || current.main!=owner.target ||
            !sameSource(owner.before,current,true)) return false;
    }
    return CGMainDisplayID()==owner.target && CGDisplayIsActive(owner.target) && ours(owner.target) &&
           !CGDisplayIsInMirrorSet(owner.target) && dimensions(owner);
}
UR_SCREEN int ur_display_promote(void *holder) {
    if (!holder || !NSThread.isMainThread) return -1;
    auto &owner=*static_cast<Owner*>(holder);
    if (owner.extended || (owner.headlessOnly && URReadPhysicalState()!=URPhysicalDetached)) return -1;
    if (!URCanChangeLayout()) {
        if (!owner.screen || !owner.promotion.expected.active.empty()) return -1;
        if (owner.before.fallback && owner.before.active.empty() && URBareConsole()) return 0;
        return URRegisteringOutput(owner.target,modelSerial(owner.width,owner.height,owner.hz),true) ? 0 : -1;
    }
    if (!owner.promotion.expected.active.empty()) return observePromotion(owner,true);
    if (!CGDisplayIsActive(owner.target) || !ours(owner.target) || !dimensions(owner)) return 0;
    if (CGDisplayIsInMirrorSet(owner.target)) return -1;
    if (CGMainDisplayID()==owner.target) return !owner.before.sleeping.id || ur_display_valid(holder) ? 1 : 0;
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
    if (owner.before.sleeping.id ? !restored(owner.before,original) : !sameLayout(original,owner.before)) return -1;
    if (!includeSourcePlacement(owner.before,current)) return -1;
    const auto targetOrigin=CGDisplayBounds(owner.target).origin;
    if (CGMainDisplayID()!=current.main || !CGDisplayIsActive(owner.target) ||
        CGPointEqualToPoint(targetOrigin,CGPointZero) ||
        std::none_of(current.active.begin(),current.active.end(),[&](auto p){
            return p.id==owner.target && CGPointEqualToPoint(p.frame.origin,targetOrigin);
        })) return -1;
    if (!position(current.active,targetOrigin,owner.headlessOnly)) return -1;
    owner.shift=targetOrigin;
    auto &p=owner.promotion;
    p.submitted=std::move(current);
    p.expected=p.submitted;
    p.expected.main=owner.target;
    for (auto &placement:p.expected.active) {
        placement.frame.origin.x-=targetOrigin.x;
        placement.frame.origin.y-=targetOrigin.y;
    }
    return observePromotion(owner,false);
}
UR_SCREEN uint32_t ur_display_retire(void *holder) {
    if (!holder || !NSThread.isMainThread) return 0;
    auto owner=static_cast<Owner*>(holder);
    ur::desktop::revoke(owner->binding);
    if (++last.token==0) ++last.token;
    last.temporary=owner->screen ? owner->target : 0;
    last.headlessSerial=last.temporary && owner->headlessOnly &&
        (owner->before.fallback || owner->before.online.empty()) ?
        modelSerial(owner->width,owner->height,owner->hz) : 0;
    last.error=0;
    // Restore only our common-origin translation. No new position is
    // invented for the temporary screen. Leave external edits untouched.
    if (!owner->promotion.expected.active.empty()) {
        Snapshot current;
        // The expected change can arrive between the last poll and a
        // cancellation. A final exact read is required even in that case.
        const auto result=readPromotion(*owner,current);
        if (result==Readback::changed || result==Readback::pending) last.error=-1;
        else if (result==Readback::confirmed) {
            if (owner->headlessOnly && URReadPhysicalState()!=URPhysicalDetached) last.error=-1;
            else if (CGMainDisplayID()!=owner->target) last.error=-1;
            else if (!position(current.active,CGPointMake(-owner->shift.x,-owner->shift.y),owner->headlessOnly)) last.error=-2;
        }
    }
    last.before=std::move(owner->before);
    last.originalModes=std::move(owner->originalModes);
    delete owner;
    occupied=false;
    return last.token;
}
UR_SCREEN int ur_display_restore_state(uint32_t token) {
    if (!NSThread.isMainThread || occupied || !token || token!=last.token) return -3;
    Snapshot current;
    const bool coherent=last.originalModes.empty() ? snapshot(current) : extensionSnapshot(current);
    // When both the old TV and a retiring display are inactive the layout
    // may be indeterminate. A still-registered temporary is never restored.
    if (last.temporary && (coherent ? std::binary_search(current.online.begin(),current.online.end(),last.temporary)
                                   : CGDisplayIsOnline(last.temporary)) && ours(last.temporary)) {
        // Keep the retirement pending without hiding the original problem.
        // If the system later restores the layout, the next poll can return 1.
        if (last.error==-1) return 3;
        if (last.error==-2) return 4;
        return 2;
    }
    if (coherent) last.headlessSerial=0; // The old identity has gone away. IDs can be recycled.
    if (!coherent || !restored(last.before,current)) return last.error;
    return last.originalModes.empty() || unchangedModes(last.before,last.originalModes) ? 1 : -1;
}
UR_SCREEN void ur_display_close(void *holder) { (void)ur_display_retire(holder); }
#endif
