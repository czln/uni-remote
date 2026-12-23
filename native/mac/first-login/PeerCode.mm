#import "PeerCode.h"
#import <Security/Security.h>
#include <cerrno>
#include <fcntl.h>
#include <sys/acl.h>
#include <sys/stat.h>
#include <unistd.h>

namespace {
NSString *const desktopID=@"local.uniremote.desktop";
NSString *const agentID=@"local.uniremote.firstlogin.agent";
NSString *const brokerID=@"local.uniremote.firstlogin.broker";
#define UR_HELPERS @"/Library/PrivilegedHelperTools/local.uniremote.firstlogin/"
NSString *const agentBundle=UR_HELPERS "UniLoginAgent.app";
NSString *const agentPath=UR_HELPERS "UniLoginAgent.app/Contents/MacOS/UniLoginAgent";
NSString *const brokerPath=UR_HELPERS "UniLoginBroker";
#undef UR_HELPERS

// The directories are fixed, with no path or identifier supplied by IPC.
bool roleMatches(URComponent role,uid_t real,uid_t effective) {
    return real==effective && ((role==URComponent::agent && real==0) ||
                              (role==URComponent::broker && real!=0));
}

bool safeMetadata(const struct stat &s,bool dir,bool executable) {
    if (s.st_uid!=0 || s.st_gid!=0 || (s.st_mode & 0022)) return false;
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
        const bool ok=fstat(fd,&s)==0 && safeMetadata(s,dir,executable) && noACL(fd);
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
    if (![identifier isEqual:agentID] && ![identifier isEqual:brokerID] && ![identifier isEqual:desktopID])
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

// These two small native helpers need no optional capabilities. A malformed
// entitlement blob or any active exception is a hard failure. This policy
// deliberately does not apply to Electron's desktop application.
bool hardened(NSDictionary *info) {
    NSNumber *flags=info[(__bridge id)kSecCodeInfoFlags];
    if (![flags isKindOfClass:NSNumber.class] ||
        (flags.unsignedIntValue & (kSecCodeSignatureRuntime|kSecCodeSignatureAdhoc|
                                    kSecCodeSignatureLinkerSigned))!=kSecCodeSignatureRuntime) return false;
    NSDictionary *ent=info[(__bridge id)kSecCodeInfoEntitlementsDict];
    if (!ent) return info[(__bridge id)kSecCodeInfoEntitlements]==nil;
    return [ent isKindOfClass:NSDictionary.class] && !ent.count;
}

constexpr SecCSFlags localFlags=kSecCSNoNetworkAccess|kSecCSConsiderExpiration;
constexpr SecCSFlags staticFlags=localFlags|kSecCSStrictValidate|kSecCSCheckAllArchitectures|
    kSecCSCheckNestedCode|kSecCSRestrictSymlinks;

// Verify the sealed app bundle (not just its Mach-O) or standalone broker.
// Pin the signing services CDHash after checking hardened runtime. A same-team
// build with different entitlements or flags therefore cannot match the XPC rule.
NSString *installedRule(URComponent role,NSString *team) {
    if (!teamID(team) || (role!=URComponent::agent && role!=URComponent::broker)) return nil;
    const bool agent=role==URComponent::agent;
    NSString *identifier=agent?agentID:brokerID;
    NSString *executable=agent?agentPath:brokerPath;
    if (!safePath(executable,true)) return nil;
    if (agent && (!safePath([agentBundle stringByAppendingString:@"/Contents/Info.plist"],false) ||
                  !safePath([agentBundle stringByAppendingString:@"/Contents/_CodeSignature/CodeResources"],false)))
        return nil;
    NSURL *url=[NSURL fileURLWithPath:agent?agentBundle:brokerPath isDirectory:agent];
    SecStaticCodeRef code=nullptr;
    if (SecStaticCodeCreateWithPath((__bridge CFURLRef)url,kSecCSDefaultFlags,&code)) return nil;
    SecRequirementRef requirement=compileRule(identityRule(identifier,team));
    bool valid=requirement && SecStaticCodeCheckValidity(code,staticFlags,requirement)==errSecSuccess;
    NSDictionary *info=valid ? signingInfo(code) : nil;
    if (requirement) CFRelease(requirement);
    CFRelease(code);
    NSURL *main=info[(__bridge id)kSecCodeInfoMainExecutable];
    if (!hardened(info) || ![info[(__bridge id)kSecCodeInfoTeamIdentifier] isEqual:team] ||
        ![main isKindOfClass:NSURL.class] || !main.isFileURL || ![main.path isEqual:executable]) return nil;
    return exactRule(identifier,team,info[(__bridge id)kSecCodeInfoUnique]);
}

bool matches(SecCodeRef code,NSString *rule) {
    SecRequirementRef requirement=compileRule(rule);
    if (!requirement) return false;
    bool result=SecCodeCheckValidity(code,localFlags,requirement)==errSecSuccess;
    CFRelease(requirement);
    return result;
}

NSString *selfTeam(NSString *identifier) {
    SecCodeRef code=nullptr;
    if (SecCodeCopySelf(kSecCSDefaultFlags,&code)) return nil;
    SecStaticCodeRef file=nullptr;
    bool valid=matches(code,identityRule(identifier,nil)) &&
        SecCodeCopyStaticCode(code,kSecCSDefaultFlags,&file)==errSecSuccess;
    NSDictionary *info=valid ? signingInfo(file) : nil;
    if (file) CFRelease(file);
    NSString *team=info[(__bridge id)kSecCodeInfoTeamIdentifier];
    valid=teamID(team) && matches(code,identityRule(identifier,team));
    if (valid && ![identifier isEqual:desktopID]) {
        const bool agent=[identifier isEqual:agentID];
        NSURL *main=info[(__bridge id)kSecCodeInfoMainExecutable];
        valid=hardened(info) && [main isKindOfClass:NSURL.class] && main.isFileURL &&
            [main.path isEqual:(agent?agentPath:brokerPath)] &&
            matches(code,installedRule(agent?URComponent::agent:URComponent::broker,team));
    }
    CFRelease(code);
    return valid?team:nil;
}

NSString *helperTeam(URComponent role) {
    if (!roleMatches(role,getuid(),geteuid())) return nil;
    return selfTeam(role==URComponent::agent?agentID:brokerID);
}
}

bool URConsentUIAllowed() {
    @autoreleasepool {
        return getuid()>=501 && getuid()==geteuid() && selfTeam(agentID)!=nil;
    }
}
bool URVerifySelf(URComponent role) {
    @autoreleasepool { return helperTeam(role)!=nil; }
}

bool URRestrictConnection(NSXPCConnection *connection,URComponent peer) {
    @autoreleasepool {
        if (!connection || (peer!=URComponent::agent && peer!=URComponent::broker)) return false;
        NSString *team=helperTeam(peer==URComponent::agent?URComponent::broker:URComponent::agent);
        NSString *rule=installedRule(peer,team);
        if (!rule) return false;
        @try { [connection setCodeSigningRequirement:rule]; }
        @catch (NSException *) { return false; }
        return true;
    }
}

bool URInstalledPair() {
    @autoreleasepool {
        NSString *agentFile=@"/Library/LaunchAgents/local.uniremote.firstlogin.agent.plist";
        NSString *brokerFile=@"/Library/LaunchDaemons/local.uniremote.firstlogin.broker.plist";
        if (getuid()<501 || getuid()!=geteuid() || !safePath(agentFile,false) || !safePath(brokerFile,false)) return false;
        NSDictionary *agent=[NSDictionary dictionaryWithContentsOfURL:[NSURL fileURLWithPath:agentFile] error:nil];
        NSDictionary *broker=[NSDictionary dictionaryWithContentsOfURL:[NSURL fileURLWithPath:brokerFile] error:nil];
        if (![agent[@"Label"] isEqual:agentID] || ![broker[@"Label"] isEqual:brokerID] ||
            ![agent[@"ProgramArguments"] isEqual:@[agentPath]] || ![broker[@"ProgramArguments"] isEqual:@[brokerPath]] ||
            ![agent[@"LimitLoadToSessionType"] isEqual:@"LoginWindow"] ||
            ![broker[@"UserName"] isEqual:NSUserName()] ||
            ![broker[@"MachServices"] isEqual:@{@"local.uniremote.firstlogin.ipc":@YES}]) return false;
        NSString *team=selfTeam(desktopID);
        return installedRule(URComponent::agent,team) && installedRule(URComponent::broker,team);
    }
}
