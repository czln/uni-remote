// Verify a fully expanded installer using the production signature policy.
// No executable from the installer is run. No XPC, account or TCC operations.
#include "../../native/mac/first-login/PeerCode.mm"
#include <cassert>
#include <cstdio>

namespace {
NSDictionary *readFile(NSString *path) {
    return [NSDictionary dictionaryWithContentsOfURL:[NSURL fileURLWithPath:path] error:nil];
}

void checkCode(NSString *item, NSString *expected, NSDictionary *job, bool app) {
    auto url=[NSURL fileURLWithPath:item isDirectory:app];
    SecStaticCodeRef code=nullptr;
    assert(SecStaticCodeCreateWithPath((__bridge CFURLRef)url,kSecCSDefaultFlags,&code)==errSecSuccess);
    NSDictionary *info=signingInfo(code);
    assert(hardened(info,app));
    NSURL *main=info[(__bridge id)kSecCodeInfoMainExecutable];
    assert([main.path isEqual:expected]);
    NSString *team=info[(__bridge id)kSecCodeInfoTeamIdentifier];
    assert(teamID(team));
    NSData *digest=info[(__bridge id)kSecCodeInfoUnique];
    assert([job[@"SpawnConstraint"][@"cdhash"] isEqual:digest]);
    assert([job[@"SpawnConstraint"][@"team-identifier"] isEqual:team]);
    auto rule=compileRule(exactRule(app?desktopID:brokerID,team,digest));
    assert(rule);
    assert(SecStaticCodeCheckValidity(code,staticFlags,rule)==errSecSuccess);
    assert(SecStaticCodeCheckValidity(code,localFlags|kSecCSDoNotValidateResources,rule)==errSecSuccess);
    CFRelease(rule);
    CFRelease(code);
}
}

int main(int argc, const char **argv) {
    @autoreleasepool {
        assert(argc==2 && getuid()>=501);
        NSString *root=[NSString stringWithUTF8String:argv[1]];
        NSString *apps=[root stringByAppendingPathComponent:@"Desktop.pkg/Payload"];
        NSString *library=[root stringByAppendingPathComponent:@"Service.pkg/Payload"];
        assert([agentPath isEqual:@(ur::launcher::installedExecutable)]);
        auto expanded=[&](NSString *path) {
            NSString *prefix=@"/Applications/";
            if ([path hasPrefix:prefix])
                return [apps stringByAppendingPathComponent:[path substringFromIndex:prefix.length]];
            prefix=@"/Library/";
            assert([path hasPrefix:prefix]);
            return [library stringByAppendingPathComponent:[path substringFromIndex:prefix.length]];
        };
        NSDictionary *agent=readFile(expanded(agentFile));
        NSDictionary *broker=readFile(expanded(brokerFile));
        NSString *team=agent[@"SpawnConstraint"][@"team-identifier"];
        NSString *account=broker[@"UserName"];
        assert(jobMatches(agent,true,team,account));
        assert(jobMatches(broker,false,team,account));
        assert(![agent[@"SpawnConstraint"][@"cdhash"] isEqual:broker[@"SpawnConstraint"][@"cdhash"]]);
        checkCode(expanded(agentBundle),expanded(agentPath),agent,true);
        checkCode(expanded(brokerPath),expanded(brokerPath),broker,false);
        puts("PASS: both installed identities, launch jobs, pinned hashes and runtime requirements");
    }
}
