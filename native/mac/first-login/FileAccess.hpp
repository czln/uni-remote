#pragma once
#include <cerrno>
#include <sys/acl.h>

namespace ur::login {
// Standard macOS directories can have a deny-delete ACL. Never accept
// additional grants of access based solely on the UNIX permission bits.
inline bool noAdditionalGrants(int fd) {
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
}
