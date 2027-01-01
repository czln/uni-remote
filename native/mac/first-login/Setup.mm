// One-shot component of the macOS Installer packages. No listener, IPC,
// password handling, remote input, arbitrary commands or user-provided paths.
#include "PeerPolicy.hpp"
#include <copyfile.h>
#include <dirent.h>
#include <pwd.h>
#include <sys/file.h>
#include <sys/resource.h>
#include <string>
#include <vector>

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

// Never execute the inspected code. Retirement recognizes a protected old
// Broker without making its signing team or its certificate a new trust anchor.
enum class Inspection { desktop, broker, retiringBroker };
NSData *inspectCode(NSString *path,NSString *team,Inspection purpose) {
    const bool app=purpose==Inspection::desktop;
    const bool retiring=purpose==Inspection::retiringBroker;
    if (retiring ? team!=nil : !teamID(team)) return nil;
    NSURL *url=[NSURL fileURLWithPath:path isDirectory:app];
    SecStaticCodeRef code=nullptr;
    if (SecStaticCodeCreateWithPath((__bridge CFURLRef)url,kSecCSDefaultFlags,&code)) return nil;
    auto rule=compileRule(identityRule(app?desktopID:brokerID,team));
    const SecCSFlags flags=retiring ? staticFlags & ~kSecCSConsiderExpiration : staticFlags;
    const bool valid=rule && SecStaticCodeCheckValidity(code,flags,rule)==errSecSuccess;
    NSDictionary *info=valid?signingInfo(code):nil;
    if (rule) CFRelease(rule);
    CFRelease(code);
    NSURL *executable=info[(__bridge id)kSecCodeInfoMainExecutable];
    NSData *hash=info[(__bridge id)kSecCodeInfoUnique];
    if (!hardened(info,app) || !teamID(info[(__bridge id)kSecCodeInfoTeamIdentifier]) ||
        ![hash isKindOfClass:NSData.class] || hash.length!=20 ||
        ![executable isKindOfClass:NSURL.class] || ![executable.path isEqual:app?[path stringByAppendingPathComponent:@"Contents/MacOS/Uni Remote"]:path])
        return nil;
    if (app) {
        NSDictionary *plist=info[(__bridge id)kSecCodeInfoPList];
        if (![plist isKindOfClass:NSDictionary.class] || ![plist[@"UniRemoteBuildInputSHA256"] isEqual:@UR_BUILD_INPUT] ||
            ![plist[@"CFBundleIdentifier"] isEqual:desktopID] || ![plist[@"CFBundleExecutable"] isEqual:@"Uni Remote"]) return nil;
    }
    return hash;
}

NSData *checkedCode(NSString *path,NSString *team,bool app) {
    return inspectCode(path,team,app?Inspection::desktop:Inspection::broker);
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

// chmod/chown cannot recall a descriptor another group member already opened.
// Recreate the file in its now-protected parent, preserving data and metadata
// but never inheriting the source's ownership or writable mode.
bool replaceGroupFile(int parent,const char *name,int source,const struct stat &original) {
    std::string tmp=std::string(".uni-seal-")+NSUUID.UUID.UUIDString.UTF8String;
    FD out(openat(parent,tmp.c_str(),O_RDWR|O_CREAT|O_EXCL|O_NOFOLLOW_ANY|O_CLOEXEC,0600));
    if (out.value<0) return false;
    struct stat copy{},current{};
    const mode_t mode=(original.st_mode&S_IXUSR)?0755:0644;
    const bool ok=!fcopyfile(source,out.value,nullptr,COPYFILE_DATA|COPYFILE_XATTR|COPYFILE_ACL) &&
        !fchmod(out.value,mode) && !fstat(out.value,&copy) && S_ISREG(copy.st_mode) &&
        copy.st_uid==geteuid() && copy.st_gid==getegid() && (copy.st_mode&07777)==mode &&
        copy.st_nlink==1 && copy.st_size==original.st_size && ur::login::noAdditionalGrants(out.value) &&
        !fstatat(parent,name,&current,AT_SYMLINK_NOFOLLOW) && current.st_dev==original.st_dev &&
        current.st_ino==original.st_ino && current.st_ctimespec.tv_sec==original.st_ctimespec.tv_sec &&
        current.st_ctimespec.tv_nsec==original.st_ctimespec.tv_nsec &&
        !renameat(parent,tmp.c_str(),parent,name);
    if (!ok) unlinkat(parent,tmp.c_str(),0);
    return ok;
}

struct Bundle {
    uid_t owner;
    dev_t device;
    ino_t launcher;
};

// Seal the existing bundle in place, preserving its executable inode, path,
// login item and TCC identity. Only the console owner's ordinary single-link
// files or already-protected root nodes may occur. Never follow framework links.
bool sealNode(int fd,const Bundle &bundle,bool directory,bool apply,unsigned depth=0,
              int parent=-1,const char *name=nullptr) {
    struct stat st{};
    if (fd<0 || depth>48 || fstat(fd,&st) || st.st_dev!=bundle.device ||
        !sealable(st,bundle.owner,directory) || !ur::login::noAdditionalGrants(fd)) return false;
    if (!directory && (st.st_mode&S_IWGRP)) {
        // The running launcher must keep its inode. Only wheel/admin can
        // share write access to it, as for the /Applications container.
        if (st.st_ino==bundle.launcher) {
            if (st.st_gid!=0 && st.st_gid!=80) return false;
        } else if (apply) return parent>=0 && name && replaceGroupFile(parent,name,fd,st);
    }
    if (apply && st.st_uid==bundle.owner) {
        if (fchown(fd,0,0) || fchmod(fd,directory || (st.st_mode & S_IXUSR)?0755:0644) ||
            fstat(fd,&st) || !safeMetadata(st,directory,false) || !ur::login::noAdditionalGrants(fd)) return false;
    }
    if (!directory) return true;
    // Preflight and apply may share the same directory descriptor. dup()
    // would also share its readdir offset and could skip the entire second pass.
    int copy=openat(fd,".",readFlags|O_DIRECTORY);
    if (copy<0) return false;
    DIR *children=fdopendir(copy);
    if (!children) {close(copy);return false;}
    // Finish enumeration before replacing any directory entry.
    std::vector<std::string> names;
    for (;;) {
        errno=0;
        auto item=readdir(children);
        if (!item) break;
        if (strcmp(item->d_name,".") && strcmp(item->d_name,"..")) names.emplace_back(item->d_name);
    }
    const bool complete=errno==0;
    if (closedir(children) || !complete) return false;
    for (const auto &entry:names) {
        const char *name=entry.c_str();
        struct stat child{};
        if (fstatat(fd,name,&child,AT_SYMLINK_NOFOLLOW)) return false;
        if (S_ISLNK(child.st_mode)) continue; // validated by kSecCSRestrictSymlinks on both sides of the change
        bool dir=S_ISDIR(child.st_mode);
        if (!dir && !S_ISREG(child.st_mode)) return false;
        FD next(openat(fd,name,readFlags|(dir?O_DIRECTORY:0)));
        if (!sealNode(next.value,bundle,dir,apply,depth+1,fd,name)) return false;
    }
    return true;
}

bool sameBundle(NSString *path,const struct stat &source) {
    struct stat current{};
    return !lstat(path.fileSystemRepresentation,&current) && S_ISDIR(current.st_mode) &&
        current.st_dev==source.st_dev && current.st_ino==source.st_ino;
}

NSData *sealApplication(uid_t owner,NSString *team) {
    FD bundle(open(agentBundle.fileSystemRepresentation,readFlags|O_DIRECTORY));
    FD launcher(open(agentPath.fileSystemRepresentation,readFlags));
    struct stat source{},parent{},main{};
    if (bundle.value<0 || fstat(bundle.value,&source) || stat("/Applications",&parent) ||
        launcher.value<0 || fstat(launcher.value,&main) || !S_ISREG(main.st_mode) || main.st_dev!=parent.st_dev) return nil;
    const Bundle policy{owner,parent.st_dev,main.st_ino};
    if (!sealNode(bundle.value,policy,true,false)) return nil;
    // Validate the build once before changing ownership. Pin the very same
    // open directory for both passes, then validate the sealed bundle once.
    NSData *hash=checkedCode(agentBundle,team,true);
    if (!hash || !sameConsole(owner) || !sameBundle(agentBundle,source) ||
        !sealNode(bundle.value,policy,true,true) || !sameBundle(agentBundle,source) ||
        lstat(agentPath.fileSystemRepresentation,&main) || main.st_dev!=policy.device || main.st_ino!=policy.launcher ||
        !installedRule(URComponent::agent,team,hash,true)) return nil;
    return hash;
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

bool recognizedJobs(NSDictionary *files,NSString *account) {
    for (NSString *path in @[agentFile,brokerFile]) {
        NSData *bytes=files[path];
        if (!bytes) continue;
        id job=[NSPropertyListSerialization propertyListWithData:bytes options:0 format:nil error:nil];
        if (!ours(job,[path isEqual:agentFile],account)) return false;
    }
    return true;
}

NSDictionary *snapshot(NSString *account) {
    NSMutableDictionary *result=[NSMutableDictionary dictionary];
    for (NSString *path in managedFiles()) {
        if (absent(path)) continue;
        if (!safePath(path,[path isEqual:brokerPath])) return nil;
        NSData *data=readSmall(path);
        if (!data) return nil;
        if ([path isEqual:brokerPath] && !inspectCode(path,nil,Inspection::retiringBroker)) return nil;
        result[path]=data;
    }
    return recognizedJobs(result,account) ? result : nil;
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

int runLaunchctl(NSArray *arguments,NSData **output=nullptr) {
    NSTask *task=[NSTask new];
    task.executableURL=[NSURL fileURLWithPath:@"/bin/launchctl"];
    task.arguments=arguments;
    task.environment=@{@"PATH":@"/usr/bin:/bin:/usr/sbin:/sbin"};
    NSPipe *pipe=output?[NSPipe pipe]:nil;
    task.standardInput=task.standardError=NSFileHandle.fileHandleWithNullDevice;
    task.standardOutput=pipe ?: NSFileHandle.fileHandleWithNullDevice;
    if (![task launchAndReturnError:nil]) return -1;
    if (output) *output=[pipe.fileHandleForReading readDataToEndOfFileAndReturnError:nil];
    [task waitUntilExit];
    return task.terminationReason==NSTaskTerminationReasonExit ? task.terminationStatus : -1;
}

enum class BrokerState { absent, loaded, unknown };

// A missing plist does not unload its job. Never boot out a label alone.
// Reject ambiguous or unfamiliar launchctl output rather than guessing.
BrokerState brokerState(int status,NSData *output,NSString *account) {
    if (status==113 && output && !output.length) return BrokerState::absent; // service not found
    if (status!=0 || !output.length || output.length>65536) return BrokerState::unknown;
    NSString *text=[[NSString alloc] initWithData:output encoding:NSUTF8StringEncoding];
    NSString *header=[NSString stringWithFormat:@"system/%@ = {\n",brokerID];
    if (![text hasPrefix:header] || ![text hasSuffix:@"\n}\n"]) return BrokerState::unknown;
    NSArray<NSString *> *lines=[text componentsSeparatedByString:@"\n"];
    NSDictionary *fields=@{@"\tpath = ":brokerFile,@"\ttype = ":@"LaunchDaemon",
        @"\tprogram = ":brokerPath,@"\tusername = ":account,@"\targuments = ":@"{"};
    for (NSString *prefix in fields) {
        NSString *expected=[prefix stringByAppendingString:fields[prefix]];
        bool found=false;
        for (NSString *line in lines) {
            if (![line hasPrefix:prefix]) continue;
            if (found || ![line isEqual:expected]) return BrokerState::unknown;
            found=true;
        }
        if (!found) return BrokerState::unknown;
    }
    NSString *args=[NSString stringWithFormat:@"\n\targuments = {\n\t\t%@\n\t}\n",brokerPath];
    return [text containsString:args] ? BrokerState::loaded : BrokerState::unknown;
}

BrokerState queryBroker(NSString *label,NSString *account) {
    NSData *output=nil;
    const int status=runLaunchctl(@[@"print",label],&output);
    return brokerState(status,output,account);
}

bool takeSetupLock(int fd,uid_t owner,gid_t group) {
    struct stat st{};
    return fd>=0 && !fstat(fd,&st) && S_ISREG(st.st_mode) && st.st_nlink==1 &&
        st.st_uid==owner && st.st_gid==group && (st.st_mode&07777)==0600 &&
        ur::login::noAdditionalGrants(fd) && !flock(fd,LOCK_EX|LOCK_NB);
}

bool canRestart(NSString *team,NSString *account) {
    NSDictionary *broker=readJob(brokerFile),*agent=readJob(agentFile);
    return jobMatches(broker,false,team,account) && jobMatches(agent,true,team,account) &&
        installedRule(URComponent::broker,team,broker[@"SpawnConstraint"][@"cdhash"],true) &&
        installedRule(URComponent::agent,team,agent[@"SpawnConstraint"][@"cdhash"],true);
}

bool prepareHelperDirectories(NSString *base,bool remove) {
    for (NSString *dir in @[base.stringByDeletingLastPathComponent,base]) {
        if (absent(dir)) {
            if (remove) continue;
            if (mkdir(dir.fileSystemRepresentation,[dir isEqual:base]?0755:01755)) return false;
        }
        if (!trustedDirectory(dir)) return false;
    }
    return true;
}

bool configure(bool remove) {
    uid_t uid=0;
    NSString *account=nil,*source=nil;
    NSString *team=setupTeam(&source);
    if (!team || !consoleUser(uid,&account) || (!remove && !trustedDirectory(@"/Applications")) ||
        !trustedDirectory(@"/Library") || !trustedDirectory(@"/Library/LaunchDaemons") ||
        !trustedDirectory(@"/Library/LaunchAgents") || !trustedDirectory(@"/private/var/db")) return false;
    // Keep one root-only inode across installs, including removals where the
    // helper directory has gone away. Unlinking a lock would split contenders.
    FD lock(open("/private/var/db/local.uniremote.firstlogin.setup.lock",
                 O_RDWR|O_CREAT|O_NOFOLLOW_ANY|O_CLOEXEC|O_NONBLOCK,0600));
    if (!takeSetupLock(lock.value,0,0)) return false;
    if (!prepareHelperDirectories(brokerPath.stringByDeletingLastPathComponent,remove)) return false;
    NSDictionary *prior=snapshot(account);
    if (!prior) return false;
    NSString *label=[@"system/" stringByAppendingString:brokerID];
    const auto state=queryBroker(label,account);
    if (state==BrokerState::unknown) return false;
    NSData *appHash=nil,*brokerHash=nil;
    NSDictionary *next=@{};
    if (!remove) {
        brokerHash=checkedCode(source,team,false);
        if (!matchingBroker(brokerHash)) return false;
        NSData *broker=readSmall(source);
        if (!broker || !(appHash=sealApplication(uid,team))) return false;
        next=payload(account,team,appHash,brokerHash,broker);
        if (!next) return false;
    }
    // Recheck after the potentially lengthy bundle seal, before touching jobs.
    if ((!remove && queryBroker(label,account)!=state) || !sameConsole(uid) ||
        ![prior isEqual:snapshot(account)]) return false;
    const bool loaded=state==BrokerState::loaded;
    if (loaded && runLaunchctl(@[@"bootout",label])!=0) return false;
    bool ok=replaceFiles(next) && sameConsole(uid) && [next isEqual:snapshot(account)];
    if (!remove && ok) {
        ok=installedRule(URComponent::broker,team,brokerHash,true) &&
            installedRule(URComponent::agent,team,appHash,false) &&
            runLaunchctl(@[@"bootstrap",@"system",brokerFile])==0;
    }
    if (!ok) {
        // Restoring the previous bytes must never make a retired pair runnable.
        if (replaceFiles(prior) && loaded && sameConsole(uid) && canRestart(team,account))
            runLaunchctl(@[@"bootstrap",@"system",brokerFile]);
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
