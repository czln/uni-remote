#pragma once
// Common signature and fixed job policy for runtime and the one-shot installer.
#import "PeerCode.h"
#import <Security/Security.h>
#include "../launcher/Entry.hpp"
#include <cerrno>
#include <fcntl.h>
#include <sys/acl.h>
#include <sys/stat.h>
#include <unistd.h>

namespace {
NSString *const desktopID=@"local.uniremote.desktop";
NSString *const agentLabel=@"local.uniremote.firstlogin.agent";
NSString *const brokerID=@"local.uniremote.firstlogin.broker";
#define UR_HELPERS @"/Library/PrivilegedHelperTools/local.uniremote.firstlogin/"
NSString *const agentBundle=@"/Applications/Uni Remote.app";
NSString *const agentPath=@"/Applications/Uni Remote.app/Contents/MacOS/Uni Remote";
NSString *const agentFile=@"/Library/LaunchAgents/local.uniremote.firstlogin.agent.plist";
NSString *const brokerFile=@"/Library/LaunchDaemons/local.uniremote.firstlogin.broker.plist";
NSString *const brokerPath=UR_HELPERS "UniLoginBroker";
#undef UR_HELPERS

// The directories are fixed, with no path or identifier supplied by IPC.
inline bool roleMatches(URComponent role,uid_t real,uid_t effective) {
    return real==effective && ((role==URComponent::agent && real==0) ||
                              (role==URComponent::broker && real>=501));
}

bool safeMetadata(const struct stat &s,bool dir,bool executable,bool applications=false) {
    // Only the system /Applications container is root:admin and group-writable.
    // Both launch jobs pin the actual executable at spawn, before main runs.
    if (applications && dir && s.st_uid==0 && s.st_gid==80 && S_ISDIR(s.st_mode) &&
        !(s.st_mode & 06002)) return true;
    if (s.st_uid!=0 || s.st_gid!=0 || (s.st_mode & 06022)) return false;
    if (dir) return S_ISDIR(s.st_mode);
    return S_ISREG(s.st_mode) && s.st_nlink==1 && !(s.st_mode & (S_ISUID|S_ISGID)) &&
           (!executable || (s.st_mode & S_IXUSR));
}

bool noACL(int fd) {
    acl_t acl=acl_get_fd_np(fd,ACL_TYPE_EXTENDED);
    if (!acl) return errno==ENOENT;
    acl_entry_t entry;
    bool empty=acl_get_entry(acl,ACL_FIRST_ENTRY,&entry)==-1 && errno==EINVAL;
    acl_free(acl);
    return empty;
}

// O_NOFOLLOW_ANY covers every component of each absolute path. Validate all
// ancestors as well, so an unprivileged writer cannot replace a checked file.
bool safePath(NSString *path,bool executable) {
    NSArray<NSString *> *components=path.pathComponents;
    if (![components.firstObject isEqual:@"/"] || components.count<2) return false;
    NSString *current=@"/";
    for (NSUInteger i=1;i<components.count;i++) {
        current=[current stringByAppendingPathComponent:components[i]];
        const bool dir=i+1<components.count;
        const int fd=open(current.fileSystemRepresentation,
            O_RDONLY|O_NONBLOCK|O_NOFOLLOW_ANY|O_CLOEXEC|(dir?O_DIRECTORY:0));
        if (fd<0) return false;
        struct stat s{};
        const bool ok=fstat(fd,&s)==0 && safeMetadata(s,dir,executable,[current isEqual:@"/Applications"]) && noACL(fd);
        close(fd);
        if (!ok) return false;
    }
    return true;
}

bool teamID(NSString *team) {
    if (![team isKindOfClass:NSString.class] || team.length!=10) return false;
    for (NSUInteger i=0;i<team.length;i++) {
        unichar c=[team characterAtIndex:i];
        if (!(('0'<=c && c<='9') || ('A'<=c && c<='Z'))) return false;
    }
    return true;
}

NSString *identityRule(NSString *identifier,NSString *team) {
    if (![identifier isEqual:brokerID] && ![identifier isEqual:desktopID])
        return nil;
    NSString *rule=[NSString stringWithFormat:@"anchor apple generic and identifier \"%@\"",identifier];
    if (!team) return rule;
    if (!teamID(team)) return nil;
    return [rule stringByAppendingFormat:@" and certificate leaf[subject.OU] = \"%@\"",team];
}

NSString *exactRule(NSString *identifier,NSString *team,NSData *hash) {
    NSString *rule=identityRule(identifier,team);
    if (!rule || !teamID(team) || ![hash isKindOfClass:NSData.class] || hash.length!=20) return nil;
    const auto *bytes=static_cast<const unsigned char *>(hash.bytes);
    NSMutableString *hex=[NSMutableString stringWithCapacity:40];
    for (NSUInteger i=0;i<hash.length;i++) [hex appendFormat:@"%02x",unsigned(bytes[i])];
    return [rule stringByAppendingFormat:@" and cdhash H\"%@\"",hex];
}

SecRequirementRef compileRule(NSString *rule) CF_RETURNS_RETAINED {
    SecRequirementRef result=nullptr;
    if (!rule || SecRequirementCreateWithString((__bridge CFStringRef)rule,kSecCSDefaultFlags,&result))
        return nullptr;
    return result;
}

NSDictionary *signingInfo(SecStaticCodeRef code) {
    CFDictionaryRef info=nullptr;
    if (SecCodeCopySigningInformation(code,kSecCSSigningInformation,&info)) return nil;
    return CFBridgingRelease(info);
}

// The same executable also runs V8 on the desktop. Only that signature may
// carry the JIT entitlement. Library validation remains on in both roles.
bool hardened(NSDictionary *info,bool desktop=false) {
    NSNumber *flags=info[(__bridge id)kSecCodeInfoFlags];
    if (![flags isKindOfClass:NSNumber.class] ||
        (flags.unsignedIntValue & (kSecCodeSignatureRuntime|kSecCodeSignatureAdhoc|
                                    kSecCodeSignatureLinkerSigned))!=kSecCodeSignatureRuntime) return false;
    NSDictionary *ent=info[(__bridge id)kSecCodeInfoEntitlementsDict];
    if (!ent) return info[(__bridge id)kSecCodeInfoEntitlements]==nil;
    if (![ent isKindOfClass:NSDictionary.class]) return false;
    if (!ent.count) return true;
    return desktop && ent.count==1 && ent[@"com.apple.security.cs.allow-jit"]==(__bridge id)kCFBooleanTrue;
}

constexpr SecCSFlags localFlags=kSecCSNoNetworkAccess|kSecCSConsiderExpiration;
constexpr SecCSFlags staticFlags=localFlags|kSecCSStrictValidate|kSecCSCheckAllArchitectures|
    kSecCSCheckNestedCode|kSecCSRestrictSymlinks;

// Verify the sealed app bundle (not just its Mach-O) or standalone broker.
// Pin the signing services CDHash after checking hardened runtime. A same-team
// build with different entitlements or flags therefore cannot match the XPC rule.
NSString *installedRule(URComponent role,NSString *team,NSData *expectedHash,bool full) {
    if (!teamID(team) || (role!=URComponent::agent && role!=URComponent::broker)) return nil;
    const bool agent=role==URComponent::agent;
    NSString *identifier=agent?desktopID:brokerID;
    NSString *executable=agent?agentPath:brokerPath;
    if (!safePath(executable,true)) return nil;
    if (agent && (!safePath([agentBundle stringByAppendingString:@"/Contents/Info.plist"],false) ||
                  !safePath([agentBundle stringByAppendingString:@"/Contents/_CodeSignature/CodeResources"],false)))
        return nil;
    NSURL *url=[NSURL fileURLWithPath:agent?agentBundle:brokerPath isDirectory:agent];
    SecStaticCodeRef code=nullptr;
    if (SecStaticCodeCreateWithPath((__bridge CFURLRef)url,kSecCSDefaultFlags,&code)) return nil;
    SecRequirementRef requirement=compileRule(identityRule(identifier,team));
    // The running desktop checks the pinned code without walking hundreds of MB
    // of resources whenever settings open. Both privileged entry and broker
    // independently validate the full bundle before opening their XPC channel.
    const SecCSFlags policy=full || !agent ? staticFlags : localFlags|kSecCSDoNotValidateResources;
    bool valid=requirement && SecStaticCodeCheckValidity(code,policy,requirement)==errSecSuccess;
    NSDictionary *info=valid ? signingInfo(code) : nil;
    if (requirement) CFRelease(requirement);
    CFRelease(code);
    NSURL *main=info[(__bridge id)kSecCodeInfoMainExecutable];
    if (!hardened(info,agent) || ![info[(__bridge id)kSecCodeInfoTeamIdentifier] isEqual:team] ||
        ![info[(__bridge id)kSecCodeInfoUnique] isEqual:expectedHash] ||
        ![main isKindOfClass:NSURL.class] || !main.isFileURL || ![main.path isEqual:executable]) return nil;
    return exactRule(identifier,team,info[(__bridge id)kSecCodeInfoUnique]);
}

inline bool matches(SecCodeRef code,NSString *rule) {
    SecRequirementRef requirement=compileRule(rule);
    if (!requirement) return false;
    bool result=SecCodeCheckValidity(code,localFlags,requirement)==errSecSuccess;
    CFRelease(requirement);
    return result;
}

bool validInstallation(NSString *value) {
    if (![value isKindOfClass:NSString.class] || value.length!=32) return false;
    for (NSUInteger i=0;i<value.length;i++) {
        const unichar c=[value characterAtIndex:i];
        if (!(('0'<=c && c<='9') || ('a'<=c && c<='f'))) return false;
    }
    return true;
}

NSDictionary *launchJob(bool agent,NSString *team,NSString *account,NSData *hash,NSString *installation) {
    if (!teamID(team) || ![hash isKindOfClass:NSData.class] || hash.length!=20) return nil;
    NSString *identifier=agent?desktopID:brokerID;
    NSMutableDictionary *expected=[@{
        @"Label":agent?agentLabel:brokerID,
        @"AssociatedBundleIdentifiers":desktopID,
        @"Umask":@63,
        @"SpawnConstraint":@{@"team-identifier":team,@"signing-identifier":identifier,@"cdhash":hash}
    } mutableCopy];
    if (agent) {
        expected[@"ProgramArguments"]=@[agentPath,@(ur::launcher::loginArgument)];
        expected[@"LimitLoadToSessionType"]=@"LoginWindow";
        expected[@"RunAtLoad"]=@YES;
    } else {
        if (![account isKindOfClass:NSString.class] || !account.length || [account isEqual:@"root"] ||
            !validInstallation(installation)) return nil;
        expected[@"ProgramArguments"]=@[brokerPath];
        expected[@"UserName"]=account;
        expected[@"EnvironmentVariables"]=@{@"UNI_FIRST_LOGIN_INSTALL":installation};
        expected[@"MachServices"]=@{@"local.uniremote.firstlogin.ipc":@YES};
    }
    return expected;
}

// Reject extra arguments and unknown environment variables, even if signed.
inline bool jobMatches(NSDictionary *job,bool agent,NSString *team,NSString *account) {
    if (![job isKindOfClass:NSDictionary.class]) return false;
    NSDictionary *constraint=job[@"SpawnConstraint"], *env=job[@"EnvironmentVariables"];
    if (![constraint isKindOfClass:NSDictionary.class] || (env && ![env isKindOfClass:NSDictionary.class])) return false;
    return [job isEqual:launchJob(agent,team,account,constraint[@"cdhash"],env[@"UNI_FIRST_LOGIN_INSTALL"])];
}

NSDictionary *readJob(NSString *path) {
    if (!safePath(path,false)) return nil;
    return [NSDictionary dictionaryWithContentsOfURL:[NSURL fileURLWithPath:path] error:nil];
}

}
