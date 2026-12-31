// One-shot component of the macOS Installer packages. No listener, IPC,
// password handling, remote input, arbitrary commands or user-provided paths.
#include "PeerPolicy.hpp"
#include <dirent.h>
#include <pwd.h>
#include <sys/file.h>
#include <sys/resource.h>
#include <string>

#if !defined(UR_BUILD_INPUT) || !defined(UR_BROKER_PIN)
#error "Setup must be bound to a specific release"
#endif

namespace {
constexpr int readFlags=O_RDONLY|O_NOFOLLOW_ANY|O_CLOEXEC|O_NONBLOCK;
NSString *const setupID=@"local.uniremote.firstlogin.setup";
NSString *const oldAgent=@"/Library/PrivilegedHelperTools/local.uniremote.firstlogin/UniLoginAgent.app/Contents/MacOS/UniLoginAgent";
struct FD {
    int value;
    explicit FD(int fd):value(fd) {}
    ~FD() { if (value>=0) close(value); }
    FD(const FD &)=delete;
    FD &operator=(const FD &)=delete;
};

bool trustedDirectory(NSString *path) {
    FD fd(open(path.fileSystemRepresentation,readFlags|O_DIRECTORY));
    struct stat s{};
    return fd.value>=0 && !fstat(fd.value,&s) && safeMetadata(s,true,false,[path isEqual:@"/Applications"]) && ur::login::noAdditionalGrants(fd.value);
}

bool consoleUser(uid_t &uid,NSString **account) {
    struct stat st{};
    if (lstat("/dev/console",&st) || !S_ISCHR(st.st_mode) || st.st_uid<501 || st.st_uid>INT32_MAX) return false;
    struct passwd record{},*entry=nullptr;
    char buffer[16384];
    if (getpwuid_r(st.st_uid,&record,buffer,sizeof(buffer),&entry) || !entry || entry->pw_uid!=st.st_uid ||
        !entry->pw_gid || !entry->pw_name) return false;
    NSString *name=[NSString stringWithUTF8String:entry->pw_name];
    if (!name || [name rangeOfString:@"^[a-z][a-z0-9_-]{0,31}$" options:NSRegularExpressionSearch].location!=0 ||
        [name isEqual:@"root"] || [name isEqual:@"guest"] || [name isEqual:@"nobody"]) return false;
    uid=st.st_uid;
    *account=name;
    return true;
}

bool sameConsole(uid_t uid) {
    uid_t now=0;
    NSString *user=nil;
    return consoleUser(now,&user) && now==uid;
}

// Installer extracts the signed setup tool and Broker into its private script
// directory. Authenticate this copy before using its signing team as the anchor.
NSString *setupTeam(NSString **source) {
    SecCodeRef self=nullptr;
    if (SecCodeCopySelf(kSecCSDefaultFlags,&self)) return nil;
    SecStaticCodeRef file=nullptr;
    bool ok=SecCodeCopyStaticCode(self,kSecCSDefaultFlags,&file)==errSecSuccess;
    NSDictionary *info=ok?signingInfo(file):nil;
    if (file) CFRelease(file);
    NSString *team=info[(__bridge id)kSecCodeInfoTeamIdentifier];
    NSURL *main=info[(__bridge id)kSecCodeInfoMainExecutable];
    ok=ok && hardened(info) && teamID(team) && [main isKindOfClass:NSURL.class] && main.isFileURL &&
        [main.lastPathComponent isEqual:@"UniLoginSetup"] &&
        matches(self,[NSString stringWithFormat:@"anchor apple generic and identifier \"%@\" and certificate leaf[subject.OU] = \"%@\"",setupID,team]);
    CFRelease(self);
    if (!ok) return nil;
    *source=[main.path.stringByDeletingLastPathComponent stringByAppendingPathComponent:@"UniLoginBroker"];
    return team;
}

// Only the signed, running build is eligible. Never run anything from the
// application during setup, including its desktop JavaScript or native tools.
NSData *checkedCode(NSString *path,NSString *team,bool app) {
    NSURL *url=[NSURL fileURLWithPath:path isDirectory:app];
    SecStaticCodeRef code=nullptr;
    if (SecStaticCodeCreateWithPath((__bridge CFURLRef)url,kSecCSDefaultFlags,&code)) return nil;
    auto rule=compileRule(identityRule(app?desktopID:brokerID,team));
    const bool valid=rule && SecStaticCodeCheckValidity(code,staticFlags,rule)==errSecSuccess;
    NSDictionary *info=valid?signingInfo(code):nil;
    if (rule) CFRelease(rule);
    CFRelease(code);
    NSURL *executable=info[(__bridge id)kSecCodeInfoMainExecutable];
    NSData *hash=info[(__bridge id)kSecCodeInfoUnique];
    if (!hardened(info,app) || ![hash isKindOfClass:NSData.class] || hash.length!=20 ||
        ![executable isKindOfClass:NSURL.class] || ![executable.path isEqual:app?[path stringByAppendingPathComponent:@"Contents/MacOS/Uni Remote"]:path])
        return nil;
    if (app) {
        NSDictionary *plist=info[(__bridge id)kSecCodeInfoPList];
        if (![plist isKindOfClass:NSDictionary.class] || ![plist[@"UniRemoteBuildInputSHA256"] isEqual:@UR_BUILD_INPUT] ||
            ![plist[@"CFBundleIdentifier"] isEqual:desktopID] || ![plist[@"CFBundleExecutable"] isEqual:@"Uni Remote"]) return nil;
    }
    return hash;
}

bool matchingBroker(NSData *digest) {
    if (digest.length!=20) return false;
    const auto *bytes=static_cast<const unsigned char *>(digest.bytes);
    char hex[41]={};
    for (int i=0;i<20;i++) snprintf(hex+2*i,3,"%02x",bytes[i]);
    return strcmp(hex,UR_BROKER_PIN)==0;
}

bool sealable(const struct stat &st,uid_t owner,bool directory) {
    // A copy made under umask 0002 may have group write. Only the console
    // owner's nodes can be normalized. Already-sealed nodes must remain safe.
    if (st.st_uid!=owner) return safeMetadata(st,directory,false);
    return !(st.st_mode & 06002) &&
        (directory ? S_ISDIR(st.st_mode) : S_ISREG(st.st_mode) && st.st_nlink==1);
}

// Seal the existing bundle in place, preserving its executable inode, path,
// login item and TCC identity. Only the console owner's ordinary single-link
// files or already-protected root nodes may occur. Never follow framework links.
bool sealNode(int fd,uid_t owner,dev_t device,bool directory,bool apply,unsigned depth=0) {
    struct stat st{};
    if (fd<0 || depth>48 || fstat(fd,&st) || st.st_dev!=device ||
        !sealable(st,owner,directory) || !ur::login::noAdditionalGrants(fd)) return false;
    if (apply && st.st_uid==owner) {
        if (fchown(fd,0,0) || fchmod(fd,directory || (st.st_mode & S_IXUSR)?0755:0644) ||
            fstat(fd,&st) || !safeMetadata(st,directory,false) || !ur::login::noAdditionalGrants(fd)) return false;
    }
    if (!directory) return true;
    int copy=dup(fd);
    if (copy<0) return false;
    DIR *children=fdopendir(copy);
    if (!children) {close(copy);return false;}
    bool ok=true;
    for (;;) {
        errno=0;
        auto item=readdir(children);
        if (!item) {ok=errno==0;break;}
        const char *name=item->d_name;
        if (!strcmp(name,".") || !strcmp(name,"..")) continue;
        struct stat child{};
        if (fstatat(fd,name,&child,AT_SYMLINK_NOFOLLOW)) {ok=false;break;}
        if (S_ISLNK(child.st_mode)) continue; // validated by kSecCSRestrictSymlinks on both sides of the change
        bool dir=S_ISDIR(child.st_mode);
        if (!dir && !S_ISREG(child.st_mode)) {ok=false;break;}
        FD next(openat(fd,name,readFlags|(dir?O_DIRECTORY:0)));
        if (!sealNode(next.value,owner,device,dir,apply,depth+1)) {ok=false;break;}
    }
    closedir(children);
    return ok;
}

bool sealApplication(uid_t owner,NSString *team,NSData *hash) {
    for (bool apply : {false,true}) {
        FD bundle(open(agentBundle.fileSystemRepresentation,readFlags|O_DIRECTORY));
        struct stat source{},parent{};
        if (!sameConsole(owner) || bundle.value<0 || fstat(bundle.value,&source) || stat("/Applications",&parent) ||
            !sealNode(bundle.value,owner,parent.st_dev,true,apply) ||
            ![checkedCode(agentBundle,team,true) isEqual:hash]) return false;
    }
    return installedRule(URComponent::agent,team,hash,true)!=nil;
}

NSData *readSmall(NSString *path) {
    FD file(open(path.fileSystemRepresentation,readFlags));
    struct stat value{};
    if (file.value<0 || fstat(file.value,&value) || !S_ISREG(value.st_mode) || value.st_nlink!=1 ||
        value.st_size<1 || value.st_size>4*1024*1024) return nil;
    NSMutableData *data=[NSMutableData dataWithLength:(NSUInteger)value.st_size];
    if (read(file.value,data.mutableBytes,data.length)!=value.st_size) return nil;
    return data;
}

bool absent(NSString *path) {
    struct stat value{};
    return lstat(path.fileSystemRepresentation,&value) && errno==ENOENT;
}

bool ours(NSDictionary *job,bool agent,NSString *account) {
    if (![job isKindOfClass:NSDictionary.class] || ![job[@"Label"] isEqual:agent?agentLabel:brokerID]) return false;
    if (agent) return [job[@"LimitLoadToSessionType"] isEqual:@"LoginWindow"] &&
        ([job[@"ProgramArguments"] isEqual:@[oldAgent]] ||
         [job[@"ProgramArguments"] isEqual:@[agentPath,@(ur::launcher::loginArgument)]]);
    return [job[@"UserName"] isEqual:account] && [job[@"ProgramArguments"] isEqual:@[brokerPath]];
}

NSArray<NSString *> *managedFiles() {
    return @[brokerPath,brokerFile,agentFile];
}

NSDictionary *snapshot(NSString *account,NSString *team) {
    NSMutableDictionary *result=[NSMutableDictionary dictionary];
    for (NSString *path in managedFiles()) {
        if (absent(path)) continue;
        if (!safePath(path,[path isEqual:brokerPath])) return nil;
        if ([path isEqual:brokerPath]) {
            if (!checkedCode(path,team,false)) return nil;
        } else if (!ours(readJob(path),[path isEqual:agentFile],account)) return nil;
        NSData *data=readSmall(path);
        if (!data) return nil;
        result[path]=data;
    }
    return result;
}

NSData *serialize(NSDictionary *job) {
    if (!job) return nil;
    return [NSPropertyListSerialization dataWithPropertyList:job format:NSPropertyListXMLFormat_v1_0 options:0 error:nil];
}

NSDictionary *payload(NSString *account,NSString *team,NSData *appHash,NSData *brokerHash,NSData *broker) {
    if (!broker || [appHash isEqual:brokerHash]) return nil;
    NSString *token=[NSUUID.UUID.UUIDString.lowercaseString stringByReplacingOccurrencesOfString:@"-" withString:@""];
    NSData *agent=serialize(launchJob(true,team,account,appHash,nil));
    NSData *daemon=serialize(launchJob(false,team,account,brokerHash,token));
    if (!agent || !daemon) return nil;
    return @{agentFile:agent,brokerFile:daemon,brokerPath:broker};
}

// All parents were checked for root ownership, no ACL grants, links or writable
// groups. Rename complete files in the same directory, never in-place writes.
bool publishFile(NSString *path,NSData *data,mode_t mode) {
    if (!data) return absent(path) || unlink(path.fileSystemRepresentation)==0;
    std::string tmp=std::string(path.fileSystemRepresentation)+".tmp.XXXXXX";
    FD out(mkstemp(tmp.data()));
    if (out.value<0) return false;
    bool ok=write(out.value,data.bytes,data.length)==(ssize_t)data.length &&
        fchmod(out.value,mode)==0 && fsync(out.value)==0 &&
        rename(tmp.c_str(),path.fileSystemRepresentation)==0;
    if (!ok) unlink(tmp.c_str());
    return ok;
}

bool replaceFiles(NSDictionary *contents) {
    bool ok=true;
    NSArray *files=managedFiles();
    for (NSString *path in contents.count ? files : files.reverseObjectEnumerator) {
        if (!publishFile(path,contents[path],[path isEqual:brokerPath]?0755:0644)) ok=false;
    }
    return ok;
}

bool launchctl(NSArray *arguments) {
    NSTask *task=[NSTask new];
    task.executableURL=[NSURL fileURLWithPath:@"/bin/launchctl"];
    task.arguments=arguments;
    task.environment=@{@"PATH":@"/usr/bin:/bin:/usr/sbin:/sbin"};
    task.standardOutput=task.standardError=task.standardInput=NSFileHandle.fileHandleWithNullDevice;
    if (![task launchAndReturnError:nil]) return false;
    [task waitUntilExit];
    return task.terminationReason==NSTaskTerminationReasonExit && task.terminationStatus==0;
}

bool configure(bool remove) {
    uid_t uid=0;
    NSString *account=nil,*source=nil;
    NSString *team=setupTeam(&source);
    if (!team || !consoleUser(uid,&account) || !trustedDirectory(@"/Applications") ||
        !trustedDirectory(@"/Library") || !trustedDirectory(@"/Library/LaunchDaemons") ||
        !trustedDirectory(@"/Library/LaunchAgents")) return false;
    NSData *appHash=checkedCode(agentBundle,team,true);
    if (!appHash) return false;
    NSString *base=brokerPath.stringByDeletingLastPathComponent;
    for (NSString *dir in @[base.stringByDeletingLastPathComponent,base]) {
        if (absent(dir)) {
            if (remove) return false;
            if (mkdir(dir.fileSystemRepresentation,[dir isEqual:base]?0755:01755)) return false;
        }
        if (!trustedDirectory(dir)) return false;
    }
    FD lock(open(base.fileSystemRepresentation,readFlags|O_DIRECTORY));
    if (lock.value<0 || flock(lock.value,LOCK_EX|LOCK_NB)) return false;
    NSDictionary *prior=snapshot(account,team);
    if (!prior) return false;
    NSData *brokerHash=nil;
    NSDictionary *next=@{};
    if (!remove) {
        brokerHash=checkedCode(source,team,false);
        if (!matchingBroker(brokerHash)) return false;
        next=payload(account,team,appHash,brokerHash,readSmall(source));
        if (!next || !sealApplication(uid,team,appHash)) return false;
    }
    if (!sameConsole(uid) || ![prior isEqual:snapshot(account,team)]) return false;
    NSString *label=[@"system/" stringByAppendingString:brokerID];
    bool loaded=launchctl(@[@"print",label]);
    if (loaded && (!prior[brokerFile] || !launchctl(@[@"bootout",label]))) return false;
    bool ok=replaceFiles(next) && sameConsole(uid) && [next isEqual:snapshot(account,team)];
    if (!remove && ok) {
        ok=installedRule(URComponent::broker,team,brokerHash,true) &&
            installedRule(URComponent::agent,team,appHash,true) &&
            launchctl(@[@"bootstrap",@"system",brokerFile]);
    }
    if (!ok) {
        if (replaceFiles(prior) && loaded) launchctl(@[@"bootstrap",@"system",brokerFile]);
        return false;
    }
    return true;
}
}

#ifndef UR_SETUP_TEST
int main(int argc,const char **argv) {
    @autoreleasepool {
        if (argc!=2 || (strcmp(argv[1],"enable") && strcmp(argv[1],"remove")) ||
            getuid()!=0 || geteuid()!=0 || getgid()!=0 || getegid()!=0) return 77;
        umask(0022);
        const rlimit none={0,0};
        if (setrlimit(RLIMIT_CORE,&none)) return 77;
        return configure(!strcmp(argv[1],"remove"))?0:1;
    }
}
#endif
