#pragma once
#import <Foundation/Foundation.h>

// Account-local explicit opt-ins for previously paired controllers. No paths,
// credential arguments or account selectors cross this boundary.
NS_ASSUME_NONNULL_BEGIN
@interface UREnrollment : NSObject
@property(nonatomic,readonly,copy) NSString *owner;
@property(nonatomic,readonly,copy) NSString *peer;
@property(nonatomic,readonly,copy) NSDictionary<NSString *,NSString *> *controllers;
+ (nullable instancetype)readCurrent;
- (BOOL)stillAuthorized;
- (nullable NSData *)localIdentity;
- (instancetype)init NS_UNAVAILABLE;
+ (instancetype)new NS_UNAVAILABLE;
@end
NS_ASSUME_NONNULL_END
