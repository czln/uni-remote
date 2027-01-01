#include "PeerPolicy.hpp"

namespace {
// Return the pinned *other* side's requirement only if this process exactly
// matches its installed image, and both jobs and both binaries agree.
NSString *verifiedPeerRule(URComponent role,bool settings=false,NSString **installation=nullptr) {
    if (settings) {
        if (role!=URComponent::agent || getuid()<501 || getuid()!=geteuid()) return nil;
    } else if (!roleMatches(role,getuid(),geteuid())) return nil;
    NSDictionary *agent=readJob(agentFile), *broker=readJob(brokerFile);
    if (!agent || !broker) return nil;
    const bool graphical=role==URComponent::agent;
    NSString *identifier=graphical?desktopID:brokerID;
    SecCodeRef code=nullptr;
    if (SecCodeCopySelf(kSecCSDefaultFlags,&code)) return nil;
    SecStaticCodeRef file=nullptr;
    bool valid=matches(code,identityRule(identifier,nil)) &&
        SecCodeCopyStaticCode(code,kSecCSDefaultFlags,&file)==errSecSuccess;
    NSDictionary *info=valid ? signingInfo(file) : nil;
    if (file) CFRelease(file);
    NSString *team=info[(__bridge id)kSecCodeInfoTeamIdentifier];
    NSURL *main=info[(__bridge id)kSecCodeInfoMainExecutable];
    NSString *account=graphical && !settings?broker[@"UserName"]:NSUserName();
    valid=teamID(team) && hardened(info,graphical) && [main isKindOfClass:NSURL.class] && main.isFileURL &&
        [main.path isEqual:(graphical?agentPath:brokerPath)] &&
        jobMatches(agent,true,team,account) && jobMatches(broker,false,team,account);
    NSString *token=valid ? broker[@"EnvironmentVariables"][@"UNI_FIRST_LOGIN_INSTALL"] : nil;
    if (valid && !graphical) {
        const char *env=getenv("UNI_FIRST_LOGIN_INSTALL");
        valid=env && [token isEqualToString:[NSString stringWithUTF8String:env]];
    }
    NSString *agentRule=nil,*brokerRule=nil;
    if (valid) {
        agentRule=installedRule(URComponent::agent,team,agent[@"SpawnConstraint"][@"cdhash"],!settings);
        brokerRule=installedRule(URComponent::broker,team,broker[@"SpawnConstraint"][@"cdhash"],!settings);
        valid=agentRule && brokerRule && matches(code,graphical?agentRule:brokerRule);
    }
    CFRelease(code);
    if (valid && installation) *installation=token;
    return valid ? (graphical?brokerRule:agentRule) : nil;
}
}

bool URVerifySelf(URComponent role) {
    @autoreleasepool { return verifiedPeerRule(role)!=nil; }
}

bool URRestrictConnection(NSXPCConnection *connection,URComponent peer) {
    @autoreleasepool {
        if (!connection || (peer!=URComponent::agent && peer!=URComponent::broker)) return false;
        NSString *rule=verifiedPeerRule(peer==URComponent::agent?URComponent::broker:URComponent::agent);
        if (!rule) return false;
        @try { [connection setCodeSigningRequirement:rule]; }
        @catch (NSException *) { return false; }
        return true;
    }
}

bool URInstalledPair() {
    @autoreleasepool { return verifiedPeerRule(URComponent::agent,true)!=nil; }
}

bool URCopyFirstLoginInstallation(char *out,size_t capacity) {
    if (!out || capacity<33) return false;
    out[0]=0;
    @autoreleasepool {
        NSString *installation=nil;
        return verifiedPeerRule(URComponent::agent,true,&installation) && validInstallation(installation) &&
            [installation getCString:out maxLength:capacity encoding:NSASCIIStringEncoding];
    }
}

const char *URFirstLoginInstallation() {
    static thread_local char value[33];
    return URCopyFirstLoginInstallation(value,sizeof(value))?value:nullptr;
}

namespace {
// A writable ancestor can be renamed and restored during the bundle scan.
// Match the actual snapshot against the resource seal of the same signed app.
bool sealedPackage(SecStaticCodeRef file,bool remove,NSData *data) {
    CFStringRef path=remove ? CFSTR("Resources/FirstLogin/Remove.pkg") : CFSTR("Resources/FirstLogin/Enable.pkg");
    return file && data.length && SecCodeValidateFileResource(file,path,(__bridge CFDataRef)data,kSecCSDefaultFlags)==errSecSuccess;
}
}

// Only called on an explicit local request, outside capture and settings refresh.
bool URVerifyFirstLoginPackage(bool remove,const void *bytes,size_t length) {
    @autoreleasepool {
        if (!bytes || !length || length>8*1024*1024 || getuid()<501 || getuid()!=geteuid() ||
            getgid()!=getegid() || getgid()==0) return false;
        SecCodeRef self=nullptr;
        if (SecCodeCopySelf(kSecCSDefaultFlags,&self)) return false;
        SecStaticCodeRef file=nullptr;
        bool ok=SecCodeCopyStaticCode(self,kSecCSDefaultFlags,&file)==errSecSuccess;
        NSDictionary *info=ok ? signingInfo(file) : nil;
        NSURL *main=info[(__bridge id)kSecCodeInfoMainExecutable];
        NSString *team=info[(__bridge id)kSecCodeInfoTeamIdentifier];
        NSString *rule=exactRule(desktopID,team,info[(__bridge id)kSecCodeInfoUnique]);
        ok=ok && hardened(info,true) && [main isKindOfClass:NSURL.class] && [main.path isEqual:agentPath] &&
            matches(self,rule) && SecStaticCodeCheckValidity(file,staticFlags,nullptr)==errSecSuccess &&
            sealedPackage(file,remove,[NSData dataWithBytes:bytes length:length]);
        if (file) CFRelease(file);
        CFRelease(self);
        return ok;
    }
}
