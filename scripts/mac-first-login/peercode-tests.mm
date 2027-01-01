// Local model and ad-hoc negative tests. This target never creates an XPC
// connection, starts a service, uses a developer identity, or installs files.
#include "../../native/mac/first-login/PeerCode.mm"
#include <cassert>
#include <initializer_list>

namespace {
void checkLauncher() {
    using namespace ur::launcher;
    const char *normal[]={installedExecutable};
    const char *requested[]={installedExecutable,loginArgument};
    const char *unexpected[]={installedExecutable,loginArgument,"--other"};
    const char *legacy[]={installedExecutable,"--check-access"};
    const char *fake[]={"/tmp/Uni Remote",loginArgument};
    const char *suffix[]={installedExecutable,"--uni-login-window=1"};
    const char *desktop[]={installedExecutable,"--user-data-dir=test","--diagnose"};
    assert([agentPath isEqual:@(installedExecutable)]);
    assert(selectEntry(501,501,20,20,1,1,normal,false)==Entry::desktop);
    assert(selectEntry(501,501,20,20,7,3,desktop,false)==Entry::desktop);
    assert(selectEntry(501,501,20,20,7,3,desktop,true)==Entry::desktop);
    assert(selectEntry(0,0,0,0,1,2,requested,false)==Entry::login);
    assert(selectEntry(0,0,0,0,1,2,requested,true)==Entry::reject);
    assert(selectEntry(0,0,0,0,1,1,normal,false)==Entry::reject);
    assert(selectEntry(0,0,0,0,1,3,unexpected,false)==Entry::reject);
    assert(selectEntry(0,0,0,0,1,2,legacy,false)==Entry::reject);
    assert(selectEntry(0,0,0,0,1,2,fake,false)==Entry::reject);
    assert(selectEntry(0,0,0,0,42,2,requested,false)==Entry::reject);
    assert(selectEntry(0,0,20,20,1,2,requested,false)==Entry::reject);
    assert(selectEntry(501,0,0,0,1,2,requested,false)==Entry::reject);
    assert(selectEntry(0,501,0,0,1,1,normal,false)==Entry::reject);
    assert(selectEntry(501,501,20,0,1,1,normal,false)==Entry::reject);
    for (bool node:{false,true}) {
        assert(selectEntry(501,501,20,20,1,2,requested,node)==Entry::reject);
        assert(selectEntry(501,501,20,20,1,2,suffix,node)==Entry::reject);
        assert(selectEntry(501,501,20,20,1,2,legacy,node)==Entry::reject);
        assert(selectEntry(501,501,20,20,1,3,unexpected,node)==Entry::reject);
    }
}

void checkJobs() {
    NSString *team=@"A1B2C3D4E5";
    NSData *hash=[NSMutableData dataWithLength:20];
    NSDictionary *agent=@{@"Label":agentLabel,@"ProgramArguments":@[agentPath,@"--uni-login-window"],
        @"LimitLoadToSessionType":@"LoginWindow",@"RunAtLoad":@YES,@"Umask":@63,
        @"AssociatedBundleIdentifiers":desktopID,
        @"SpawnConstraint":@{@"team-identifier":team,@"signing-identifier":desktopID,@"cdhash":hash}};
    NSDictionary *broker=@{@"Label":brokerID,@"ProgramArguments":@[brokerPath],@"UserName":@"user",
        @"MachServices":@{@"local.uniremote.firstlogin.ipc":@YES},@"Umask":@63,
        @"EnvironmentVariables":@{@"UNI_FIRST_LOGIN_INSTALL":@"0123456789abcdef0123456789abcdef"},
        @"AssociatedBundleIdentifiers":desktopID,
        @"SpawnConstraint":@{@"team-identifier":team,@"signing-identifier":brokerID,@"cdhash":hash}};
    assert(jobMatches(agent,true,team,@"user"));
    assert(jobMatches(broker,false,team,@"user"));
    assert(!jobMatches(agent,true,@"Z1B2C3D4E5",@"user"));
    assert(!jobMatches(broker,false,team,@"other"));
    assert(!jobMatches(broker,true,team,@"user"));
    assert(!jobMatches(agent,false,team,@"user"));
    for (id bad in @[@{}, @1, @"", @{@"UNI_FIRST_LOGIN_INSTALL":@YES},
                     @{@"UNI_FIRST_LOGIN_INSTALL":@"0123456789abcdef0123456789abcdef",@"OTHER":@"X"},
                     @{@"UNI_FIRST_LOGIN_INSTALL":@"fffffffffffffffffffffffffffffff!"}]) {
        NSMutableDictionary *change=[broker mutableCopy];
        change[@"EnvironmentVariables"]=bad;
        assert(!jobMatches(change,false,team,@"user"));
    }
    assert(!identityRule(agentLabel,team));
    for (NSDictionary *bad in @[@{@"ProgramArguments":@[agentPath]},
                                 @{@"LimitLoadToSessionType":@[@"Aqua",@"LoginWindow"]},
                                 @{@"ProgramArguments":@[agentPath,@"--uni-login-window",@"--foo"]},
                                 @{@"SpawnConstraint":broker[@"SpawnConstraint"]},
                                 @{@"SpawnConstraint":@{}},@{@"RunAtLoad":@NO},
                                 @{@"EnvironmentVariables":@{@"ELECTRON_RUN_AS_NODE":@"1"}}]) {
        NSMutableDictionary *change=[agent mutableCopy];
        [change addEntriesFromDictionary:bad];
        assert(!jobMatches(change,true,team,@"user"));
    }
}

void checkRules() {
    NSString *team=@"A1B2C3D4E5";
    NSData *hash=[NSMutableData dataWithLength:20];
    for (NSString *value in @[@"", @"12345678", @"12345678901", @"a123456789",
                             @"A12345678\"", @"A12345678 ", @"Ａ123456789", @"A12345678\n"]) {
        assert(!teamID(value));
        assert(!identityRule(desktopID,value));
        assert(!exactRule(desktopID,value,hash));
    }
    assert(!exactRule(desktopID,nil,hash));
    assert(!exactRule(desktopID,team,nil));
    assert(!exactRule(@"bad",team,hash));
    assert(!exactRule(brokerID,team,[NSMutableData dataWithLength:19]));
    assert(!exactRule(brokerID,team,[NSMutableData dataWithLength:21]));
    for (NSString *identifier in @[desktopID,brokerID]) {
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
    assert(!roleMatches(URComponent::broker,1,1));
    assert(!roleMatches(URComponent::broker,501,502));
    assert(!roleMatches(URComponent::agent,501,0));
    assert(!roleMatches(URComponent(42),0,0));
    struct stat s{};
    s.st_mode=S_IFDIR|01755;
    assert(safeMetadata(s,true,false));
    assert(!safeMetadata(s,false,false));
    s.st_mode=S_IFDIR|0775;
    s.st_gid=80;
    assert(safeMetadata(s,true,false,true));
    assert(!safeMetadata(s,true,false));
    s.st_mode=S_IFDIR|0777;
    assert(!safeMetadata(s,true,false,true));
    s.st_gid=0;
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
    assert(fd>=0 && ur::login::noAdditionalGrants(fd));
    close(fd);
}

void checkHardened() {
    NSString *flags=(__bridge id)kSecCodeInfoFlags;
    NSString *ent=(__bridge id)kSecCodeInfoEntitlementsDict;
    NSDictionary *plain=@{flags:@(kSecCodeSignatureRuntime)};
    NSDictionary *v8=@{flags:@(kSecCodeSignatureRuntime),ent:@{@"com.apple.security.cs.allow-jit":@YES}};
    assert(hardened(v8,true) && !hardened(v8));
    assert(!hardened(@{flags:@(kSecCodeSignatureRuntime),ent:@{@"com.apple.security.cs.allow-jit":@1}},true));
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
        assert(!hardened(@{flags:@(kSecCodeSignatureRuntime),ent:exception},true));
    }
}

void checkPackageSeal() {
    auto url=[NSURL fileURLWithPath:@"Fixture.app" isDirectory:YES];
    SecStaticCodeRef file=nullptr;
    assert(!SecStaticCodeCreateWithPath((__bridge CFURLRef)url,kSecCSDefaultFlags,&file));
    assert(!SecStaticCodeCheckValidity(file,staticFlags,nullptr));
    NSData *enable=[@"enable" dataUsingEncoding:NSASCIIStringEncoding];
    NSData *remove=[@"remove" dataUsingEncoding:NSASCIIStringEncoding];
    assert(sealedPackage(file,false,enable) && sealedPackage(file,true,remove));
    assert(!sealedPackage(file,false,remove) && !sealedPackage(file,true,enable));
    assert(!sealedPackage(file,true,[@"removE" dataUsingEncoding:NSASCIIStringEncoding]));
    assert(!sealedPackage(file,false,nil));
    CFRelease(file);
    assert(!URVerifyFirstLoginPackage(false,nullptr,6));
    assert(!URVerifyFirstLoginPackage(false,enable.bytes,0));
    assert(!URVerifyFirstLoginPackage(false,enable.bytes,8*1024*1024+1));
    assert(!URVerifyFirstLoginPackage(false,enable.bytes,enable.length));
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
    char installation[33]="stale";
    assert(!URCopyFirstLoginInstallation(nullptr,33));
    assert(!URCopyFirstLoginInstallation(installation,32) && installation[0]=='s');
    assert(!URCopyFirstLoginInstallation(installation,sizeof(installation)) && !installation[0]);
    assert(!URFirstLoginInstallation());
    assert(!URRestrictConnection(nil,URComponent::broker));
    assert(!URRestrictConnection(nil,URComponent::agent));
}
}

int main() {
    @autoreleasepool {
        checkLauncher();
        checkJobs();
        checkRules();
        checkRolesAndFiles();
        checkHardened();
        checkPackageSeal();
        checkLocalAdHoc();
        puts("Local component requirements and ad-hoc rejection passed");
    }
}
