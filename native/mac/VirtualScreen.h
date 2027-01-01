#pragma once
#import <Foundation/Foundation.h>
#import <CoreGraphics/CoreGraphics.h>

// Only the transient factory is shared. The login agent has no entry point
// for moving, enabling, disabling or changing modes on an existing screen.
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

namespace ur::virtualScreen {
constexpr uint32_t vendor=0x5552, product=0x1001;
inline uint32_t modelSerial(int width,int height,int hz) {
    return (((uint32_t(width)>>1)&0xFFFu)<<20) |
           (((uint32_t(height)>>1)&0xFFFu)<<8) | (uint32_t(hz)&0xFFu);
}

inline bool supportedSize(int width,int height) {
    return width>=640 && width<=3840 && height>=480 && height<=2160 && !(width%2) && !(height%2);
}

inline bool has(NSString *name,NSArray<NSString*> *selectors) {
    Class type=NSClassFromString(name);
    if (!type) return false;
    for (NSString *method in selectors) if (![type instancesRespondToSelector:NSSelectorFromString(method)]) return false;
    return true;
}

inline bool supported() {
        return NSThread.isMainThread &&
          has(@"CGVirtualDisplayDescriptor",@[@"setVendorID:",@"setProductID:",@"setSerialNum:",@"setQueue:",
              @"setMaxPixelsWide:",@"setMaxPixelsHigh:",@"setSizeInMillimeters:",@"setName:",@"setWhitePoint:",
              @"setRedPrimary:",@"setGreenPrimary:",@"setBluePrimary:"]) &&
          has(@"CGVirtualDisplayMode",@[@"initWithWidth:height:refreshRate:"]) &&
          has(@"CGVirtualDisplaySettings",@[@"setHiDPI:",@"setModes:"]) &&
          has(@"CGVirtualDisplay",@[@"initWithDescriptor:",@"applySettings:",@"displayID"]);
}

#ifndef UR_DISPLAY_EXISTING_ONLY
inline id<URCreatedDisplay> create(int width,int height,int hz,bool (*permitted)()) {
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
    const int scale=width>=2560 ? 2 : 1;
    // WindowServer also uses physical density to select the requested HiDPI mode.
    desc.sizeInMillimeters=scale==2 ? CGSizeMake(width*25.4/220.0,height*25.4/220.0) :
        width>=height ? CGSizeMake(600.,600.*height/width) : CGSizeMake(600.*width/height,600.);
    desc.whitePoint=CGPointMake(.3127,.3290);
    desc.redPrimary=CGPointMake(.64,.33);
    desc.greenPrimary=CGPointMake(.30,.60);
    desc.bluePrimary=CGPointMake(.15,.06);
    id<URScreenMode> mode=[(id<URScreenMode>)[NSClassFromString(@"CGVirtualDisplayMode") alloc]
        initWithWidth:width/scale height:height/scale refreshRate:hz];
    if (!mode) return nil;
    id<URScreenSettings> config=[NSClassFromString(@"CGVirtualDisplaySettings") new];
    config.hiDPI=(scale==2) ? 1 : 0;
    config.modes=@[mode];
    if (!permitted || !permitted()) return nil;
    id<URCreatedDisplay> screen=[(id<URCreatedDisplay>)[NSClassFromString(@"CGVirtualDisplay") alloc] initWithDescriptor:desc];
    if (!screen || ![screen applySettings:config] || !screen.displayID) return nil;
    return screen;
}

#endif
} // namespace ur::virtualScreen
