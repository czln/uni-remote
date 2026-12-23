// One-shot, administrator-installed LoginWindow diagnostic. No arguments,
// no IPC, no prompts, no GUI, and no collection of screen or input contents.
#import <ApplicationServices/ApplicationServices.h>
#import <CoreGraphics/CoreGraphics.h>
#include <cerrno>
#include <cstdio>
#include <fcntl.h>
#include <initializer_list>
#include <sys/acl.h>
#include <sys/stat.h>
#include <unistd.h>

namespace {
constexpr char output[] = "result.json";
constexpr char pending[] = ".pending";

struct State {
    bool available = false, console = false, loginDone = false;
    bool screen = false, canPost = false, accessibility = false, display = false;

    bool prelogin() const { return available && console && !loginDone; }
};

bool readBool(CFDictionaryRef dict, CFStringRef key, bool &value) {
    const void *field = dict ? CFDictionaryGetValue(dict, key) : nullptr;
    if (!field || CFGetTypeID(field) != CFBooleanGetTypeID()) return false;
    value = CFBooleanGetValue(static_cast<CFBooleanRef>(field));
    return true;
}

State sessionState(CFDictionaryRef dict) {
    State flags;
    if (!readBool(dict, kCGSessionOnConsoleKey, flags.console) ||
        !readBool(dict, kCGSessionLoginDoneKey, flags.loginDone)) return {};
    flags.available = true;
    return flags;
}

State session() {
    CFDictionaryRef dict = CGSessionCopyCurrentDictionary();
    const auto flags = sessionState(dict);
    if (dict) CFRelease(dict);
    return flags;
}

bool noExtraGrants(int fd) {
    acl_t acl = acl_get_fd_np(fd, ACL_TYPE_EXTENDED);
    if (!acl) return errno == ENOENT;
    acl_entry_t entry;
    const bool empty = acl_get_entry(acl, ACL_FIRST_ENTRY, &entry) == -1 && errno == EINVAL;
    acl_free(acl);
    return empty;
}

bool owned(int fd, bool directory) {
    struct stat st{};
    if (fstat(fd, &st) != 0 || st.st_uid || st.st_gid || (st.st_mode & 0022) || !noExtraGrants(fd))
        return false;
    return directory ? S_ISDIR(st.st_mode)
                     : (S_ISREG(st.st_mode) && st.st_nlink == 1 && (st.st_mode & 07777) == 0600);
}

int openDirectory() {
    int parent = AT_FDCWD;
    // Traverse only fixed, root-owned components, retaining each directory
    // descriptor while opening its child. Never follow even a parent symlink.
    for (const auto name : {"/Library", "PrivilegedHelperTools", "local.uniremote.readiness"}) {
        const int child = openat(parent, name, O_RDONLY | O_CLOEXEC | O_DIRECTORY | O_NOFOLLOW_ANY);
        if (parent != AT_FDCWD) close(parent);
        if (child < 0) return -1;
        if (!owned(child, true)) { close(child); return -1; }
        parent = child;
    }
    return parent;
}

const char *json(bool flag) { return flag ? "true" : "false"; }

int serialize(const State &s, char (&line)[192]) {
    return snprintf(line, sizeof(line),
        "{\"available\":%s,\"console\":%s,\"loginDone\":%s,\"screen\":%s,"
        "\"canPost\":%s,\"accessibility\":%s,\"display\":%s}\n",
        json(s.available), json(s.console), json(s.loginDone), json(s.screen),
        json(s.canPost), json(s.accessibility), json(s.display));
}

int sample(int dir) {
    struct stat info{};
    if (fstatat(dir, output, &info, AT_SYMLINK_NOFOLLOW) == 0) return 0;
    if (errno != ENOENT) return 1;

    // No retry on the next boot or fast user switch. A partial run requires
    // an administrator to remove the marker before a fresh measurement.
    const int fd = openat(dir, pending, O_CREAT | O_EXCL | O_WRONLY | O_CLOEXEC | O_NOFOLLOW_ANY, 0600);
    if (fd < 0) return errno == EEXIST ? 0 : 1;
    if (!owned(fd, false)) { close(fd); return 1; }

    State flags;
    // launchd can start the agent before the console dictionary is ready.
    for (int attempt = 0; attempt < 16; ++attempt) {
        flags = session();
        if (flags.available) break;
        usleep(125000);
    }
    if (flags.prelogin()) {
        flags.screen = CGPreflightScreenCaptureAccess();
        flags.canPost = CGPreflightPostEventAccess();
        flags.accessibility = AXIsProcessTrusted();
        const auto display = CGMainDisplayID();
        flags.display = display != kCGNullDirectDisplay && CGDisplayIsActive(display);
        // Reject a sample spanning a change of session.
        if (!session().prelogin()) flags = {};
    }
    char line[192];
    const int length = serialize(flags, line);
    const bool complete = length > 0 && static_cast<size_t>(length) < sizeof(line) &&
        write(fd, line, length) == length && fsync(fd) == 0 && fchmod(fd, 0644) == 0;
    const bool closed = close(fd) == 0;
    if (!complete || !closed) return 1;
    return renameatx_np(dir, pending, dir, output, RENAME_EXCL | RENAME_NOFOLLOW_ANY) == 0 ? 0 : 1;
}
}  // namespace

int main(int argc, char *[]) {
    if (argc != 1) return 64;
    if (getuid() != 0 || geteuid() != 0 || getppid() != 1) return 77;
    umask(0077);
    alarm(8);
    const int dir = openDirectory();
    if (dir < 0) return 1;
    const int result = sample(dir);
    close(dir);
    return result;
}
