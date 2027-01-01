#pragma once
#import <Foundation/Foundation.h>

enum class URComponent { agent, broker };

// Each helper checks itself at startup. On both ends of every new connection,
// call URRestrictConnection exactly once, before resume/activate. A false
// result requires dropping the connection without using any remote object.
bool URVerifySelf(URComponent role);
bool URRestrictConnection(NSXPCConnection *connection,URComponent peer);

// For the signed desktop UI. Component presence is not enrollment or consent.
extern "C" __attribute__((visibility("default"))) bool URInstalledPair(void);
extern "C" __attribute__((visibility("default"))) const char *URFirstLoginInstallation(void);
extern "C" __attribute__((visibility("default"))) bool URCopyFirstLoginInstallation(char *out,size_t capacity);
extern "C" __attribute__((visibility("default"))) bool URVerifyFirstLoginPackage(bool remove,const void *bytes,size_t length);
