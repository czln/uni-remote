#pragma once
#include "../preview/Preview.hpp"
#include <atomic>
#include <pwd.h>

namespace ur::login {
preview::Console currentLoginConsole();

// Directory services can be unavailable on the first polls after boot. Pin
// only a successful system-account lookup, shared by capture and input checks.
class SystemAccount {
    const char *name;
    std::atomic<uid_t> cached{0};
    static uid_t lookup(const char *name) {
        struct passwd entry{},*result=nullptr;
        char buffer[16384];
        if (getpwnam_r(name,&entry,buffer,sizeof(buffer),&result) || !result) return 0;
        return result->pw_uid;
    }
public:
    explicit constexpr SystemAccount(const char *name):name(name) {}
    uid_t resolve(uid_t (*find)(const char *)=lookup) {
        uid_t current=cached.load();
        if (current) return current;
        const uid_t value=find(name);
        if (!value || value>=501) return 0;
        return cached.compare_exchange_strong(current,value) ? value : current;
    }
};

// The caller supplies observations from this process, the physical console
// device, the system account database and the current Quartz session only.
inline preview::Console loginConsole(bool onConsole,bool loginDone,uint32_t sessionOwner,
                                     uint32_t real,uint32_t effective,uint32_t consoleOwner,
                                     uint32_t windowServer) {
    if (!onConsole || loginDone || real!=0 || effective!=0 || consoleOwner!=0) return {};
    if (sessionOwner!=0 && (sessionOwner!=windowServer || windowServer>=501)) return {};
    return {true,false,{},consoleOwner,real,sessionOwner};
}
}
