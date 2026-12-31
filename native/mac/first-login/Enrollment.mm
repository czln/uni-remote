#define __STDC_WANT_LIB_EXT1__ 1
#include <string.h>
#import "Enrollment.h"
#include <sys/acl.h>
#include <sys/stat.h>
#include <cerrno>
#include <cstdlib>
#include <cstring>
#include <fcntl.h>
#include <limits.h>
#include <pwd.h>
#include <unistd.h>
#include <string>

namespace {
struct Descriptor {
    int fd;
    explicit Descriptor(int value) : fd(value) {}
    ~Descriptor() { if (fd>=0) close(fd); }
    Descriptor(const Descriptor&)=delete;
    Descriptor& operator=(const Descriptor&)=delete;
    int take() { int out=fd;fd=-1;return out; }
};

bool same(const struct stat &a,const struct stat &b) {
    return a.st_dev==b.st_dev && a.st_ino==b.st_ino && a.st_size==b.st_size &&
        a.st_uid==b.st_uid && a.st_mode==b.st_mode && a.st_nlink==b.st_nlink &&
        a.st_ctimespec.tv_sec==b.st_ctimespec.tv_sec && a.st_ctimespec.tv_nsec==b.st_ctimespec.tv_nsec &&
        a.st_mtimespec.tv_sec==b.st_mtimespec.tv_sec && a.st_mtimespec.tv_nsec==b.st_mtimespec.tv_nsec;
}

// Standard macOS home folders can have a deny-delete ACL. Never accept
// additional grants of access based solely on the UNIX permission bits.
bool noAdditionalGrants(int fd) {
    acl_t acl=acl_get_fd_np(fd,ACL_TYPE_EXTENDED);
    if (!acl) return errno==ENOENT;
    bool ok=false;
    acl_entry_t entry;
    for (int which=ACL_FIRST_ENTRY;;which=ACL_NEXT_ENTRY) {
        if (acl_get_entry(acl,which,&entry)<0) { ok=errno==EINVAL;break; }
        acl_tag_t tag;
        if (acl_get_tag_type(entry,&tag) || tag!=ACL_EXTENDED_DENY) break;
    }
    acl_free(acl);
    return ok;
}

bool accountOK(uid_t uid) {
    return uid>=501 && uid<=INT32_MAX && uid==geteuid() && getgid()==getegid() && getegid()!=0;
}

int openProfile() {
    const uid_t uid=getuid();
    if (!accountOK(uid)) return -1;
    struct passwd record{},*entry=nullptr;
    char buffer[16384];
    if (getpwuid_r(uid,&record,buffer,sizeof(buffer),&entry) || !entry || entry->pw_uid!=uid ||
        !entry->pw_dir || entry->pw_dir[0]!='/' || strlen(entry->pw_dir)>=PATH_MAX) return -1;
    const std::string home(entry->pw_dir);
    if (home.size()<2 || home.back()=='/') return -1;
    constexpr int flags=O_RDONLY|O_CLOEXEC|O_DIRECTORY|O_NOFOLLOW_ANY;
    Descriptor current(open("/",flags));
    if (current.fd<0) return -1;
    const std::string profile=home+"/Library/Application Support/Uni Remote";
    for (size_t at=1;at<profile.size();) {
        const auto slash=profile.find('/',at);
        const std::string part=profile.substr(at,slash-at);
        if (part.empty() || part=="." || part=="..") return -1;
        Descriptor child(openat(current.fd,part.c_str(),flags));
        struct stat state{};
        const uid_t owner=slash<home.size()?0:uid;
        if (child.fd<0 || fstat(child.fd,&state) || !S_ISDIR(state.st_mode) ||
            state.st_uid!=owner || (state.st_mode&0022) || !noAdditionalGrants(child.fd)) return -1;
        close(current.fd);
        current.fd=child.take();
        if (slash==std::string::npos) break;
        at=slash+1;
    }
    return current.take();
}

enum File { grant, sharing, trust, identity, count };
constexpr const char *names[]={"first-login.json","sharing.json","trusted.json","identity.json"};
constexpr off_t limits[]={1024*1024,128,1024*1024,64*1024};
struct Snapshot { struct stat files[count]{}; };

bool validFile(const struct stat &info,File file) {
    return S_ISREG(info.st_mode) && info.st_uid==getuid() && info.st_nlink==1 &&
        (info.st_mode&07777)==0600 && info.st_size>0 && info.st_size<=limits[file];
}

int openFile(int dir,File file,struct stat &info) {
    struct stat before{};
    if (fstatat(dir,names[file],&before,AT_SYMLINK_NOFOLLOW) || !validFile(before,file)) return -1;
    Descriptor f(openat(dir,names[file],O_RDONLY|O_CLOEXEC|O_NONBLOCK|O_NOFOLLOW_ANY));
    if (f.fd<0 || fstat(f.fd,&info) || !same(info,before) || !noAdditionalGrants(f.fd)) return -1;
    return f.take();
}

// Preserve the opaque local identity in memory only for the duration of TLS
// initialization. Do not parse it here or include its bytes in diagnostics.
NSData *contents(int dir,File file,struct stat &info,const struct stat *expected=nullptr) {
    Descriptor f(openFile(dir,file,info));
    if (f.fd<0 || (file==identity && (!expected || !same(*expected,info)))) return nil;
    const auto size=static_cast<size_t>(info.st_size);
    void *bytes=malloc(size);
    if (!bytes) return nil;
    auto dispose=^(void *ptr,NSUInteger n) {
        memset_s(ptr,n,0,n);
        free(ptr);
    };
    struct stat after{};
    if (read(f.fd,bytes,size)!=info.st_size || fstat(f.fd,&after) || !same(info,after)) {
        dispose(bytes,size);
        return nil;
    }
    return [[NSData alloc] initWithBytesNoCopy:bytes length:size deallocator:dispose];
}

bool validPin(id pin) {
    if (![pin isKindOfClass:NSString.class] || [pin length]!=64) return false;
    for (NSUInteger i=0;i<64;++i) {
        const unichar c=[pin characterAtIndex:i];
        if (!(c>='0' && c<='9') && !(c>='a' && c<='f')) return false;
    }
    return true;
}

NSDictionary *dictionary(NSData *json) {
    if (!json) return nil;
    id value=[NSJSONSerialization JSONObjectWithData:json options:0 error:nil];
    return [value isKindOfClass:NSDictionary.class]?value:nil;
}

bool trusted(NSData *json,NSString *owner,NSDictionary<NSString *,NSString *> *controllers) {
    NSDictionary *saved=dictionary(json);
    NSArray *peers=saved[@"peers"];
    if (saved.count!=2 || ![owner isEqual:saved[@"owner"]] || ![peers isKindOfClass:NSArray.class] ||
        peers.count==0 || peers.count>1024) return false;
    // The pairing store emits owner,peers and id,name,platform in that order.
    // A canonical comparison rejects duplicate keys and escaped aliases.
    NSData *canonical=[NSJSONSerialization dataWithJSONObject:saved
        options:NSJSONWritingSortedKeys|NSJSONWritingWithoutEscapingSlashes error:nil];
    if (![json isEqualToData:canonical]) return false;
    NSMutableSet<NSString*> *seen=[NSMutableSet set];
    NSUInteger count=0;
    for (NSDictionary *row in peers) {
        if (![row isKindOfClass:NSDictionary.class] || row.count!=3) return false;
        NSString *pin=row[@"id"], *name=row[@"name"], *platform=row[@"platform"];
        if (!validPin(pin) || [owner isEqual:pin] || [seen containsObject:pin] ||
            ![name isKindOfClass:NSString.class] || name.length>128 ||
            ![name stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet].length ||
            [name rangeOfCharacterFromSet:NSCharacterSet.controlCharacterSet].location!=NSNotFound ||
            [name rangeOfCharacterFromSet:NSCharacterSet.newlineCharacterSet].location!=NSNotFound ||
            (![@"darwin" isEqual:platform] && ![@"win32" isEqual:platform])) return false;
        [seen addObject:pin];
        if ([controllers[pin] isEqual:platform]) ++count;
    }
    return count && count==controllers.count;
}

NSDictionary *verify(int dir,Snapshot &result) {
    if (dir<0) return nil;
    NSData *bytes=contents(dir,grant,result.files[grant]);
    NSDictionary *binding=dictionary(bytes);
    NSString *owner=binding[@"owner"];
    if (!validPin(owner)) return nil;
    NSMutableDictionary<NSString *,NSString *> *controllers=[NSMutableDictionary dictionary];
    NSString *peer=binding[@"peer"];
    NSMutableString *expected=[NSMutableString string];
    if (validPin(peer) && ![owner isEqual:peer]) {
        // Legacy records only granted access to a Mac.
        controllers[peer]=@"darwin";
        [expected appendFormat:@"{\"version\":1,\"owner\":\"%@\",\"peer\":\"%@\"}",owner,peer];
    } else {
        NSArray *peers=binding[@"peers"];
        if (![peers isKindOfClass:NSArray.class] || !peers.count || peers.count>1024) return nil;
        [expected appendFormat:@"{\"version\":2,\"owner\":\"%@\",\"peers\":[",owner];
        for (NSDictionary *row in peers) {
            if (![row isKindOfClass:NSDictionary.class]) return nil;
            NSString *pin=row[@"id"], *platform=row[@"platform"];
            if (!validPin(pin) || [owner isEqual:pin] || controllers[pin] ||
                (![@"darwin" isEqual:platform] && ![@"win32" isEqual:platform])) return nil;
            if (controllers.count) [expected appendString:@","];
            else peer=pin;
            [expected appendFormat:@"{\"id\":\"%@\",\"platform\":\"%@\"}",pin,platform];
            controllers[pin]=platform;
        }
        [expected appendString:@"]}"];
    }
    if (![bytes isEqualToData:[expected dataUsingEncoding:NSUTF8StringEncoding]]) return nil;
    NSData *enabled=contents(dir,sharing,result.files[sharing]);
    // The generation is supplied by the protected launch job and also
    // checked against its plist by PeerCode. A prior install cannot opt in.
    const char *installation=getenv("UNI_FIRST_LOGIN_INSTALL");
    if (!installation || strlen(installation)!=32 || strspn(installation,"0123456789abcdef")!=32) return nil;
    NSString *marker=[NSString stringWithFormat:@"{\"enabled\":true,\"firstLogin\":\"%s\"}",installation];
    if (![enabled isEqualToData:[marker dataUsingEncoding:NSUTF8StringEncoding]]) return nil;
    if (!trusted(contents(dir,trust,result.files[trust]),owner,controllers)) return nil;
    Descriptor local(openFile(dir,identity,result.files[identity]));
    if (local.fd<0) return nil;
    for (int i=0;i<count;i++) {
        struct stat last{};
        if (fstatat(dir,names[i],&last,AT_SYMLINK_NOFOLLOW) || !same(last,result.files[i])) return nil;
    }
    return @{@"owner":owner,@"peer":peer,@"controllers":[controllers copy]};
}
}

@implementation UREnrollment {
    Snapshot _initial;
    BOOL _revoked;
}
- (instancetype)initWithBinding:(NSDictionary *)binding snapshot:(const Snapshot &)original {
    if ((self=[super init])) {
        _owner=[binding[@"owner"] copy];
        _peer=[binding[@"peer"] copy];
        _controllers=[binding[@"controllers"] copy];
        _initial=original;
    }
    return self;
}

+ (instancetype)readCurrent {
    @autoreleasepool {
        Descriptor dir(openProfile());
        Snapshot snapshot;
        NSDictionary *binding=verify(dir.fd,snapshot);
        return binding?[[self alloc] initWithBinding:binding snapshot:snapshot]:nil;
    }
}

- (BOOL)stillAuthorized {
    @synchronized (self) {
        if (_revoked) return NO;
        @autoreleasepool {
            Descriptor dir(openProfile());
            Snapshot current;
            NSDictionary *value=verify(dir.fd,current);
            BOOL ok=value && [_owner isEqual:value[@"owner"]] && [_peer isEqual:value[@"peer"]] && [_controllers isEqual:value[@"controllers"]];
            for (int i=0;i<count && ok;i++) ok=same(_initial.files[i],current.files[i]);
            if (!ok) _revoked=YES;
            return ok;
        }
    }
}

- (NSData *)localIdentity {
    @synchronized (self) {
        if (![self stillAuthorized]) return nil;
        Descriptor dir(openProfile());
        struct stat info{};
        NSData *local=dir.fd>=0?contents(dir.fd,identity,info,&_initial.files[identity]):nil;
        if (!local || !same(_initial.files[identity],info) || ![self stillAuthorized]) {
            _revoked=YES;
            return nil;
        }
        return local;
    }
}
@end
