// Runs only on an extracted signed build or in an isolated fixture tree.
// No Installer scripts, dispatch, actual launch jobs or administrative operations.
#define UR_SETUP_TEST
#include "../../native/mac/first-login/Setup.mm"
#include <cassert>
#include <cstdio>
#include <membership.h>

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
    assert(recognizedJobs(@{},user));
    assert(recognizedJobs(@{agentFile:test[agentFile]},user));
    assert(recognizedJobs(@{brokerFile:test[brokerFile]},user));
    assert(recognizedJobs(@{agentFile:test[agentFile],brokerFile:test[brokerFile]},user));
    assert(!recognizedJobs(test,@"other"));
    assert(!recognizedJobs(@{brokerFile:test[agentFile]},user));
    assert(!recognizedJobs(@{agentFile:[NSData data]},user));
    assert(!jobMatches(broker,false,@"BAD0000001",user));
    assert(!jobMatches(agent,true,@"BAD0000001",user));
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
    return file.value>=0 && !fstat(file.value,&root) && sealNode(file.value,{getuid(),root.st_dev,0},true,false);
}

void checkACL(NSString *path) {
    FD file(open(path.fileSystemRepresentation,readFlags));
    assert(file.value>=0);
    acl_t acl=acl_init(2);
    uuid_t user{};
    assert(acl && !mbr_uid_to_uuid(getuid(),user));
    for (acl_tag_t tag : {ACL_EXTENDED_DENY,ACL_EXTENDED_ALLOW}) {
        acl_entry_t entry;
        acl_permset_t permissions;
        assert(!acl_create_entry(&acl,&entry) && !acl_set_tag_type(entry,tag));
        assert(!acl_set_qualifier(entry,user) && !acl_get_permset(entry,&permissions));
        assert(!acl_add_perm(permissions,tag==ACL_EXTENDED_DENY?ACL_DELETE:ACL_WRITE_DATA));
        assert(!acl_set_permset(entry,permissions) && !acl_set_fd_np(file.value,acl,ACL_TYPE_EXTENDED));
        assert(inspect(@"fixture")==(tag==ACL_EXTENDED_DENY));
    }
    acl_free(acl);
    acl=acl_init(0);
    assert(acl && !acl_set_fd_np(file.value,acl,ACL_TYPE_EXTENDED));
    acl_free(acl);
}
void checkSetupLock() {
    const int flags=O_RDWR|O_CREAT|O_NOFOLLOW_ANY|O_CLOEXEC|O_NONBLOCK;
    FD contender(open("setup.lock",flags,0600));
    assert(contender.value>=0);
    const uid_t uid=getuid();
    const gid_t gid=getgid();
    {
        FD owner(open("setup.lock",flags,0600));
        assert(!takeSetupLock(owner.value,0,0));
        assert(!takeSetupLock(owner.value,uid,gid+1));
        assert(!fchmod(owner.value,0644) && !takeSetupLock(owner.value,uid,gid));
        assert(!fchmod(owner.value,0600) && !link("setup.lock","second"));
        assert(!takeSetupLock(owner.value,uid,gid) && !unlink("second"));
        assert(takeSetupLock(owner.value,uid,gid));
        assert(!takeSetupLock(contender.value,uid,gid));
    }
    assert(takeSetupLock(contender.value,uid,gid));
    assert(!unlink("setup.lock"));
}

void checkLoadedBroker() {
    NSString *listing=[NSString stringWithFormat:
        @"system/%@ = {\n\tpath = %@\n\ttype = LaunchDaemon\n\tstate = not running\n"
         "\tprogram = %@\n\targuments = {\n\t\t%@\n\t}\n\tusername = host\n}\n",
         brokerID,brokerFile,brokerPath,brokerPath];
    auto state=[](NSString *text,int status=0,NSString *account=@"host") {
        return brokerState(status,[text dataUsingEncoding:NSUTF8StringEncoding],account);
    };
    // No managed files need remain. A live, matching job can still be retired.
    assert(state(listing)==BrokerState::loaded);
    assert(state(listing,0,@"other")==BrokerState::unknown);
    assert(state(@"",113)==BrokerState::absent);
    assert(state(@"",1)==BrokerState::unknown && state(listing,113)==BrokerState::unknown);
    assert(state(nil,-1)==BrokerState::unknown && state(@"")==BrokerState::unknown);
    for (NSString *part in @[@"system/",brokerFile,@"LaunchDaemon",@"\tprogram = ",@"\targuments = {",
                            @"\t\t/Library/",@"\tusername = host",@"\n}\n"]) {
        assert(state([listing stringByReplacingOccurrencesOfString:part withString:@"?"])==BrokerState::unknown);
    }
    for (NSString *line in @[@"\tusername = host\n",@"\tusername = other\n",@"\tprogram = /tmp/other\n"]) {
        NSString *extra=[listing stringByReplacingOccurrencesOfString:@"\tstate = " withString:line];
        assert(state(extra)==BrokerState::unknown);
    }
    assert(state([listing stringByReplacingOccurrencesOfString:@"\t}\n" withString:@"\t\t--extra\n\t}\n"])==BrokerState::unknown);
}

void checkGroupFile() {
    assert(!mkdir("staging",0700));
    FD parent(open("staging",readFlags|O_DIRECTORY));
    FD writer(openat(parent.value,"resource",O_CREAT|O_EXCL|O_RDWR,0600));
    assert(writer.value>=0 && write(writer.value,"verified",8)==8 && !fchmod(writer.value,0664));
    FD input(openat(parent.value,"resource",readFlags));
    struct stat before{},after{};
    assert(!fstat(input.value,&before));
    const Bundle policy{getuid(),before.st_dev,0};
    assert(sealNode(input.value,policy,false,true,1,parent.value,"resource"));
    assert(!fstatat(parent.value,"resource",&after,AT_SYMLINK_NOFOLLOW));
    assert(before.st_ino!=after.st_ino && (after.st_mode&07777)==0644);
    assert(pwrite(writer.value,"obsolete",8,0)==8);
    assert([readSmall(@"staging/resource") isEqual:[@"verified" dataUsingEncoding:NSUTF8StringEncoding]]);
    assert(!unlinkat(parent.value,"resource",0));
    assert(!rmdir("staging"));
}

void checkFiles() {
    assert(prepareHelperDirectories(@"absent/helpers",true));
    assert(absent(@"absent"));
    assert(!symlink("missing","untrusted"));
    assert(!prepareHelperDirectories(@"untrusted/helpers",true));
    assert(!unlink("untrusted"));
    assert(!mkdir("fixture",0700));
    NSString *path=@"fixture/job";
    NSData *data=[@"test" dataUsingEncoding:NSUTF8StringEncoding];
    assert(publishFile(path,data,0644));
    assert([readSmall(path) isEqual:data]);
    assert(inspect(@"fixture"));
    FD tree(open("fixture",readFlags|O_DIRECTORY));
    struct stat root{};
    assert(!fstat(tree.value,&root) && sameBundle(@"fixture",root));
    const Bundle policy{getuid(),root.st_dev,0};
    assert(sealNode(tree.value,policy,true,false));
    assert(!rename("fixture","original"));
    assert(!mkdir("fixture",0700) && !sameBundle(@"fixture",root));
    assert(!rmdir("fixture") && !rename("original","fixture"));
    assert(!mkfifo("fixture/added",0600));
    assert(!sealNode(tree.value,policy,true,false));
    assert(!unlink("fixture/added"));
    checkACL(path);
    assert(!chmod("fixture",0775));
    assert(!chmod("fixture/job",0664));
    assert(inspect(@"fixture"));
    struct stat entry{};
    assert(!stat("fixture/job",&entry));
    const Bundle launcher{getuid(),root.st_dev,entry.st_ino};
    assert(sealNode(tree.value,launcher,true,false)==(entry.st_gid==0 || entry.st_gid==80));
    entry.st_mode=S_IFREG|02755;
    assert(!sealable(entry,getuid(),false));
    entry.st_mode=S_IFREG|0664;
    entry.st_uid=entry.st_gid=0;
    assert(!sealable(entry,getuid(),false));
    assert(!chmod("fixture/job",0644));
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
    assert(!truncate("fixture/job",4*1024*1024));
    assert(readSmall(path).length==4*1024*1024);
    assert(!truncate("fixture/job",4*1024*1024+1));
    assert(!readSmall(path));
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
    assert(!checkedCode(source,@"BAD0000001",false));
    assert(!checkedCode(source,nil,false));
    assert([inspectCode(source,nil,Inspection::retiringBroker) isEqual:brokerHash]);
    assert(!inspectCode(app,nil,Inspection::retiringBroker));
    checkJobs(team,appHash,brokerHash,readSmall(source));
}
}
int main(int argc,const char **argv) {
    @autoreleasepool {
        assert(getuid()>=501 && getuid()==geteuid());
        checkSetupLock();
        checkLoadedBroker();
        checkGroupFile();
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
