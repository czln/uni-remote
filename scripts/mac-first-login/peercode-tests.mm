// Local model and ad-hoc negative tests. This target never creates an XPC
// connection, starts a service, uses a developer identity, or installs files.
#include "../../native/mac/first-login/PeerCode.mm"
#include <cassert>
#include <initializer_list>

namespace {
void checkRules() {
    NSString *team=@"A1B2C3D4E5";
    NSData *hash=[NSMutableData dataWithLength:20];
    for (NSString *value in @[@"", @"12345678", @"12345678901", @"a123456789",
                             @"A12345678\"", @"A12345678 ", @"Ａ123456789", @"A12345678\n"]) {
        assert(!teamID(value));
        assert(!identityRule(agentID,value));
        assert(!exactRule(agentID,value,hash));
    }
    assert(!exactRule(agentID,nil,hash));
    assert(!exactRule(agentID,team,nil));
    assert(!exactRule(@"bad",team,hash));
    assert(!exactRule(brokerID,team,[NSMutableData dataWithLength:19]));
    assert(!exactRule(brokerID,team,[NSMutableData dataWithLength:21]));
    for (NSString *identifier in @[agentID,brokerID]) {
        NSString *text=exactRule(identifier,team,hash);
        assert([text containsString:@"anchor apple generic"]);
        assert(([text containsString:[NSString stringWithFormat:@"identifier \"%@\"",identifier]]));
        assert([text containsString:@"certificate leaf[subject.OU] = \"A1B2C3D4E5\""]);
        assert([text hasSuffix:@"cdhash H\"0000000000000000000000000000000000000000\""]);
        auto rule=compileRule(text);
        assert(rule);
        CFRelease(rule);
    }
}

void checkRolesAndFiles() {
    assert(roleMatches(URComponent::agent,0,0));
    assert(roleMatches(URComponent::broker,501,501));
    assert(!roleMatches(URComponent::agent,501,501));
    assert(!roleMatches(URComponent::broker,0,0));
    assert(!roleMatches(URComponent::broker,501,502));
    assert(!roleMatches(URComponent::agent,501,0));
    assert(!roleMatches(URComponent(42),0,0));
    struct stat s{};
    s.st_mode=S_IFDIR|01755;
    assert(safeMetadata(s,true,false));
    assert(!safeMetadata(s,false,false));
    s.st_mode=S_IFREG|0755;
    s.st_nlink=1;
    assert(safeMetadata(s,false,true));
    assert(!safeMetadata(s,true,false));
    for (int mode : {S_IFREG|0775,S_IFREG|0777,S_IFREG|04755,S_IFREG|02755,
                     S_IFREG|0644,S_IFIFO|0755,S_IFLNK|0755}) {
        s.st_mode=mode;
        assert(!safeMetadata(s,false,true));
    }
    s.st_mode=S_IFREG|0644;
    assert(safeMetadata(s,false,false));
    s.st_nlink=2;
    assert(!safeMetadata(s,false,false));
    s.st_nlink=1;
    s.st_uid=501;
    assert(!safeMetadata(s,false,false));
    s.st_uid=0;
    s.st_gid=20;
    assert(!safeMetadata(s,false,false));
    int fd=open(".",O_RDONLY|O_CLOEXEC|O_DIRECTORY);
    assert(fd>=0 && noACL(fd));
    close(fd);
}

void checkHardened() {
    NSString *flags=(__bridge id)kSecCodeInfoFlags;
    NSString *ent=(__bridge id)kSecCodeInfoEntitlementsDict;
    NSDictionary *plain=@{flags:@(kSecCodeSignatureRuntime)};
    assert(hardened(plain));
    assert(!hardened(nil));
    assert(!hardened(@{flags:@0}));
    assert(!hardened(@{flags:@"65536"}));
    assert(!hardened(@{flags:@(kSecCodeSignatureRuntime|kSecCodeSignatureAdhoc)}));
    assert(!hardened(@{flags:@(kSecCodeSignatureRuntime|kSecCodeSignatureLinkerSigned)}));
    assert(!hardened(@{flags:@(kSecCodeSignatureRuntime),
                       (__bridge id)kSecCodeInfoEntitlements:[NSData data]}));
    for (id exception in @[@{@"com.apple.security.get-task-allow":@YES},
                           @{@"com.apple.security.cs.disable-library-validation":@YES},
                           @{@"com.apple.security.cs.allow-dyld-environment-variables":@YES},
                           @{@"com.apple.security.cs.allow-unsigned-executable-memory":@YES},
                           @[]]) {
        assert(!hardened(@{flags:@(kSecCodeSignatureRuntime),ent:exception}));
    }
}

void checkLocalAdHoc() {
    // A locally ad-hoc-signed copy with the exact expected broker identifier
    // and hardened runtime must still fail the Apple anchor and team checks.
    SecCodeRef current=nullptr;
    assert(!SecCodeCopySelf(kSecCSDefaultFlags,&current));
    assert(!SecCodeCheckValidity(current,kSecCSNoNetworkAccess,nullptr));
    SecStaticCodeRef file=nullptr;
    assert(!SecCodeCopyStaticCode(current,kSecCSDefaultFlags,&file));
    assert(!SecStaticCodeCheckValidity(file,staticFlags,nullptr));
    NSDictionary *info=signingInfo(file);
    NSURL *main=info[(__bridge id)kSecCodeInfoMainExecutable];
    assert(main.isFileURL && [main.lastPathComponent isEqual:@"check"]);
    assert(!safePath(main.path,true));
    assert(!info[(__bridge id)kSecCodeInfoTeamIdentifier]);
    assert([info[(__bridge id)kSecCodeInfoIdentifier] isEqual:brokerID]);
    const unsigned flags=[info[(__bridge id)kSecCodeInfoFlags] unsignedIntValue];
    assert((flags & kSecCodeSignatureAdhoc) && (flags & kSecCodeSignatureRuntime));
    assert(!hardened(info));
    assert(!matches(current,identityRule(brokerID,nil)));
    NSString *pin=exactRule(brokerID,@"A1B2C3D4E5",info[(__bridge id)kSecCodeInfoUnique]);
    assert(pin && !matches(current,pin));
    // Check the public requirement parser and CDHash representation without
    // printing any signing metadata.
    NSRange hash=[pin rangeOfString:@"cdhash H"];
    assert(hash.location!=NSNotFound && matches(current,[pin substringFromIndex:hash.location]));
    CFRelease(file);
    CFRelease(current);
    assert(!URVerifySelf(URComponent::agent));
    assert(!URVerifySelf(URComponent::broker));
    assert(!URInstalledPair());
    assert(!URRestrictConnection(nil,URComponent::broker));
    assert(!URRestrictConnection(nil,URComponent::agent));
}
}

int main() {
    @autoreleasepool {
        checkRules();
        checkRolesAndFiles();
        checkHardened();
        checkLocalAdHoc();
        puts("Local component requirements and ad-hoc rejection passed");
    }
}
