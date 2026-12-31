// Runs only on an extracted signed build or in an isolated fixture tree.
// No Installer scripts, dispatch, actual launch jobs or administrative operations.
#define UR_SETUP_TEST
#include "../../native/mac/first-login/Setup.mm"
#include <cassert>
#include <cstdio>

namespace {
NSDictionary *parse(NSData *data) {
    return [NSPropertyListSerialization propertyListWithData:data options:0 format:nil error:nil];
}

void checkJobs(NSString *team,NSData *appHash,NSData *brokerHash,NSData *brokerData) {
    NSString *user=@"host";
    NSDictionary *test=payload(user,team,appHash,brokerHash,brokerData);
    assert(test.count==3 && [test[brokerPath] isEqual:brokerData]);
    NSDictionary *agent=parse(test[agentFile]),*broker=parse(test[brokerFile]);
    assert(jobMatches(agent,true,team,user) && jobMatches(broker,false,team,user));
    assert(ours(agent,true,user) && ours(broker,false,user));
    assert(!ours(broker,false,@"other"));
    assert(!ours(agent,false,user));
    assert(!ours(@{@"Label":agentLabel,@"ProgramArguments":@[@"/tmp/unknown"],@"LimitLoadToSessionType":@"LoginWindow"},true,user));
    assert(ours(@{@"Label":agentLabel,@"ProgramArguments":@[oldAgent],@"LimitLoadToSessionType":@"LoginWindow"},true,user));
    assert(!payload(@"root",team,appHash,brokerHash,brokerData));
    assert(!payload(user,team,appHash,appHash,brokerData));
    assert(!payload(user,team,appHash,brokerHash,nil));
    assert(!payload(user,@"",appHash,brokerHash,brokerData));
    assert([agent[@"SpawnConstraint"][@"cdhash"] isEqual:appHash]);
    assert([broker[@"SpawnConstraint"][@"cdhash"] isEqual:brokerHash]);
    NSString *first=broker[@"EnvironmentVariables"][@"UNI_FIRST_LOGIN_INSTALL"];
    assert(validInstallation(first));
    NSDictionary *again=payload(user,team,appHash,brokerHash,brokerData);
    assert(![first isEqual:parse(again[brokerFile])[@"EnvironmentVariables"][@"UNI_FIRST_LOGIN_INSTALL"]]);
    assert(![agent objectForKey:@"EnvironmentVariables"]);
}

bool inspect(NSString *path) {
    FD file(open(path.fileSystemRepresentation,readFlags|O_DIRECTORY));
    struct stat root{};
    return file.value>=0 && !fstat(file.value,&root) && sealNode(file.value,getuid(),root.st_dev,true,false);
}
void checkFiles() {
    assert(!mkdir("fixture",0700));
    NSString *path=@"fixture/job";
    NSData *data=[@"test" dataUsingEncoding:NSUTF8StringEncoding];
    assert(publishFile(path,data,0644));
    assert([readSmall(path) isEqual:data]);
    assert(inspect(@"fixture"));
    assert(!link("fixture/job","second"));
    assert(!inspect(@"fixture"));
    assert(!unlink("second"));
    assert(!chmod("fixture/job",0666));
    assert(!inspect(@"fixture"));
    assert(!chmod("fixture/job",0644));
    assert(!mkfifo("fixture/bad",0600));
    assert(!inspect(@"fixture"));
    assert(!unlink("fixture/bad"));
    assert(inspect(@"fixture"));
    assert(publishFile(path,nil,0644) && absent(path));
    assert(!rmdir("fixture"));
}

void checkSigned(NSString *app,NSString *source,NSString *team) {
    assert(inspect(app));
    NSData *appHash=checkedCode(app,team,true);
    NSData *brokerHash=checkedCode(source,team,false);
    assert(appHash && matchingBroker(brokerHash) && !matchingBroker(appHash));
    assert(!checkedCode(source,team,true));
    assert(!checkedCode(app,team,false));
    assert(!checkedCode(app,@"BAD0000001",true));
    checkJobs(team,appHash,brokerHash,readSmall(source));
}
}
int main(int argc,const char **argv) {
    @autoreleasepool {
        assert(getuid()>=501 && getuid()==geteuid());
        checkFiles();
        NSData *app=[@"00000000000000000000" dataUsingEncoding:NSASCIIStringEncoding];
        NSData *broker=[@"11111111111111111111" dataUsingEncoding:NSASCIIStringEncoding];
        checkJobs(@"A1B2C3D4E5",app,broker,broker);
        assert(argc==1 || argc==4);
        if (argc==4) checkSigned(@(argv[1]),@(argv[2]),@(argv[3]));
        else assert(matchingBroker(broker) && !matchingBroker(app));
        puts("PASS setup manifests, fresh installation IDs, file constraints, owner and legacy migration checks");
    }
}
