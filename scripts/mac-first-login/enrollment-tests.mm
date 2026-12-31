// Only temporary synthetic profiles. No account lookup or access to a real
// home folder. The production object has no alternate account/path API.
#define __STDC_WANT_LIB_EXT1__ 1
#include <string.h>
#import "../../native/mac/first-login/Enrollment.h"
#include <cassert>
#include <fcntl.h>
#include <pwd.h>
#include <sys/acl.h>
#include <sys/stat.h>
#include <unistd.h>
#include <string>

namespace {
uid_t fakeUid=501, fakeEffective=501;
const char *fakeHome="/mock";
int testLookup(uid_t uid,struct passwd *out,char *buf,size_t cap,struct passwd **result) {
    assert(uid==fakeUid && cap>strlen(fakeHome));
    out->pw_uid=uid;
    out->pw_dir=strcpy(buf,fakeHome);
    *result=out;
    return 0;
}
int openMockRoot(const char *path,int flags) {
    assert(strcmp(path,"/")==0);
    return open(".",flags);
}
}
#define getpwuid_r testLookup
#define getuid() fakeUid
#define geteuid() fakeEffective
#define open openMockRoot
#include "../../native/mac/first-login/Enrollment.mm"
#undef getpwuid_r
#undef getuid
#undef geteuid
#undef open

namespace {
const std::string dir="mock/Library/Application Support/Uni Remote/";
const std::string host(64,'a'), mac(64,'b'), alt(64,'c');
const std::string binding="{\"version\":1,\"owner\":\""+host+"\",\"peer\":\""+mac+"\"}";
const std::string peer="{\"id\":\""+mac+"\",\"name\":\"测试 / Mac 🖥\",\"platform\":\"darwin\"}";
const std::string consent="{\"owner\":\""+host+"\",\"peers\":["+peer+"]}";
const std::string filesOK[]={binding,"{\"enabled\":true,\"firstLogin\":\"0123456789abcdef0123456789abcdef\"}",consent,"opaque-test-fixture"};
std::string fileName(File key) { return dir+names[key]; }
void put(File key,const std::string &data) {
    Descriptor out(open(fileName(key).c_str(),O_WRONLY|O_CREAT|O_EXCL,0600));
    assert(out.fd>=0 && write(out.fd,data.data(),data.size())==ssize_t(data.size()));
}
void replace(File key,const std::string &data) {
    assert(!unlink(fileName(key).c_str()));
    put(key,data);
}
void valid() {
    UREnrollment *entry=[UREnrollment readCurrent];
    assert(entry && [entry.owner isEqualToString:@(host.c_str())] && [entry.peer isEqualToString:@(mac.c_str())]);
    assert([entry stillAuthorized]);
    NSData *data=[entry localIdentity];
    assert(data && data.length==filesOK[identity].size() && !memcmp(data.bytes,filesOK[identity].data(),data.length));
}
void deny(File key,const std::string &bad) {
    UREnrollment *entry=[UREnrollment readCurrent];
    assert(entry);
    replace(key,bad);
    assert(![UREnrollment readCurrent] && ![entry stillAuthorized] && ![entry localIdentity]);
    replace(key,filesOK[key]);
    assert(![entry stillAuthorized]);
}
void checkFiles() {
    for (File key:{grant,trust,sharing,identity}) {
        auto path=fileName(key);
        UREnrollment *entry=[UREnrollment readCurrent];
        assert(entry);
        replace(key,filesOK[key]);
        assert(![entry stillAuthorized] && ![entry localIdentity]); // replacement with identical bytes
        assert(!chmod(path.c_str(),0644));
        assert(![UREnrollment readCurrent]);
        assert(!chmod(path.c_str(),0600));
        assert(!link(path.c_str(),"duplicate"));
        assert(![UREnrollment readCurrent]);
        assert(!unlink("duplicate"));
        assert(!rename(path.c_str(),"moved"));
        assert(!symlink("../../../../moved",path.c_str()));
        assert(![UREnrollment readCurrent]);
        assert(!unlink(path.c_str()));
        assert(!mkfifo(path.c_str(),0600));
        assert(![UREnrollment readCurrent]);
        assert(!unlink(path.c_str()));
        assert(![UREnrollment readCurrent]);
        assert(!rename("moved",path.c_str()));
        deny(key,"");
        deny(key,std::string(limits[key]+1,'x'));
        valid();
    }
}
void checkAccount() {
    const auto uid=getuid();
    fakeUid=0;
    fakeEffective=0;
    assert(![UREnrollment readCurrent]);
    fakeUid=uid;
    assert(![UREnrollment readCurrent]);
    fakeEffective=uid;
    for (auto home:{"mock","/","/mock/","/mock/..","/mock/.","//mock"}) {
        fakeHome=home;
        assert(![UREnrollment readCurrent]);
    }
    fakeHome="/mock";
    assert(!rename("mock/Library","mock/other"));
    assert(!symlink("other","mock/Library"));
    assert(![UREnrollment readCurrent]);
    assert(!unlink("mock/Library"));
    assert(!rename("mock/other","mock/Library"));
    assert(!chmod("mock/Library",0770));
    assert(![UREnrollment readCurrent]);
    assert(!chmod("mock/Library",0700));
    valid();
}
}

int main(int argc,const char *argv[]) {
    @autoreleasepool {
        fakeUid=getuid();fakeEffective=geteuid();
        assert(fakeUid>=501 && fakeUid==fakeEffective);
        if (argc==2 && !strcmp(argv[1],"--check-js-profile")) {
            valid();
            puts("Read JS opt-in and synthetic pairing in the native client");
            return 0;
        }
        assert(argc==1);
        assert(!mkdir("mock",0700));
        assert(!mkdir("mock/Library",0700));
        assert(!mkdir("mock/Library/Application Support",0700));
        assert(!mkdir(dir.c_str(),0700));
        assert(![UREnrollment readCurrent]);
        for (File key:{grant,trust,sharing,identity}) put(key,filesOK[key]);
        valid();
        checkFiles();
        checkAccount();
        deny(grant,binding+"\n");
        deny(grant,"{\"version\":true,\"owner\":\""+host+"\",\"peer\":\""+mac+"\"}");
        deny(grant,"{\"version\":1,\"owner\":\""+mac+"\",\"peer\":\""+mac+"\"}");
        deny(grant,"{\"version\":1,\"owner\":\""+host+"\",\"peer\":\""+alt+"\"}");
        deny(sharing,"{\"enabled\":true,\"firstLogin\":true}"); // old service authorization
        deny(sharing,"{\"enabled\":true,\"firstLoginSetup\":\"0123456789abcdef0123456789abcdef\"}");
        deny(sharing,"{\"enabled\":true,\"firstLogin\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\"}");
        unsetenv("UNI_FIRST_LOGIN_INSTALL");
        assert(![UREnrollment readCurrent]);
        setenv("UNI_FIRST_LOGIN_INSTALL","bad",1);
        assert(![UREnrollment readCurrent]);
        setenv("UNI_FIRST_LOGIN_INSTALL","0123456789abcdef0123456789abcdef",1);
        deny(sharing,"{\"enabled\":true}"); // a normal sharing restart cannot revive a saved grant
        deny(sharing,"{\"enabled\":true,\"firstLogin\":false}");
        deny(sharing,"{\"enabled\":true,\"firstLogin\":1}");
        deny(sharing,"{\"enabled\":false,\"firstLogin\":true}");
        deny(sharing,"{\"enabled\":false}");
        deny(sharing,"{\"enabled\":1}");
        deny(sharing,"{\"enabled\":true,\"enabled\":true}");
        deny(trust,"{\"owner\":\""+alt+"\",\"peers\":["+peer+"]}");
        deny(trust,"{\"owner\":\""+host+"\",\"peers\":["+peer+","+peer+"]}");
        deny(trust,"{\"owner\":\""+host+"\",\"peers\":[]}");
        std::string win=consent;
        win.replace(win.find("darwin"),6,"win32");
        deny(trust,win); // A version-1 grant must never become a Windows approval.
        const auto windowsGrant="{\"version\":2,\"owner\":\""+host+"\",\"peers\":[{\"id\":\""+mac+"\",\"platform\":\"win32\"}]}";
        deny(grant,windowsGrant);
        replace(grant,windowsGrant);
        replace(trust,win);
        UREnrollment *windows=[UREnrollment readCurrent];
        assert(windows && [windows.controllers[@(mac.c_str())] isEqual:@"win32"]);
        replace(grant,filesOK[grant]);
        replace(trust,filesOK[trust]);
        assert(![windows stillAuthorized]);
        const auto both="{\"version\":2,\"owner\":\""+host+"\",\"peers\":[{\"id\":\""+mac+
            "\",\"platform\":\"darwin\"},{\"id\":\""+alt+"\",\"platform\":\"win32\"}]}";
        replace(grant,both);
        replace(trust,"{\"owner\":\""+host+"\",\"peers\":["+peer+",{\"id\":\""+alt+"\",\"name\":\"PC\",\"platform\":\"win32\"}]}");
        assert([UREnrollment readCurrent].controllers.count==2);
        replace(grant,filesOK[grant]);
        replace(trust,filesOK[trust]);
        deny(trust,"[]");
        deny(trust,"{\"owner\":\""+host+"\",\"peers\":[null]}");
        UREnrollment *prior=[UREnrollment readCurrent];
        assert(!rename(fileName(sharing).c_str(),"hold"));
        assert(![prior stillAuthorized]);
        assert(!rename("hold",fileName(sharing).c_str()));
        assert(![prior stillAuthorized] && ![prior localIdentity]);
        valid();
        puts("Enrollment checks passed with isolated synthetic profiles");
    }
}
