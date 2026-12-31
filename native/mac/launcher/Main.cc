// Single signed executable for the desktop and the system login window.
// Never link the Electron framework at launch: dyld would run its initializers
// before main, even in the root LoginWindow session.
#include "Entry.hpp"
#include <cerrno>
#include <cstdlib>
#include <dlfcn.h>
#include <fcntl.h>
#include <unistd.h>

int URLoginWindowMain();

static int desktopMain(int argc, char **argv, bool node) {
    // The archive smoke test exercises the pinned framework's entry points
    // and loads native Node add-ons. Keep their Node symbols globally visible.
    void *framework = dlopen("@executable_path/../Frameworks/Electron Framework.framework/Electron Framework",
                             RTLD_LAZY | RTLD_GLOBAL | RTLD_FIRST);
    if (!framework) return 70;
    using Start = int (*)(int, char **);
    auto start = reinterpret_cast<Start>(dlsym(framework, "ElectronMain"));
    if (node) {
        auto enabled = reinterpret_cast<bool (*)()>(
            dlsym(framework, "_ZN8electron5fuses18IsRunAsNodeEnabledEv"));
        if (!enabled || !enabled()) return 77;
        start = reinterpret_cast<Start>(dlsym(framework, "ElectronInitializeICUandStartNode"));
    }
    return start ? start(argc, argv) : 70;
}

// Include the app identity in the linked image even for downstream builds
// that use the same framework and compiler.
[[gnu::used]] static const char applicationID[] = UR_APP_ID;

int main(int argc, char **argv) {
    const char *flag = std::getenv("ELECTRON_RUN_AS_NODE");
    const bool node = flag && *flag;
    using namespace ur::launcher;
    const auto entry = selectEntry(getuid(), geteuid(), getgid(), getegid(), getppid(), argc, argv, node);
    if (entry == Entry::reject) return 77;
    // Launch Services can start an application without standard streams.
    // Reserve any missing descriptors before libuv allocates a socket.
    for (int fd = 0; fd < 3; ++fd) {
        if (fcntl(fd, F_GETFD) != -1 || errno != EBADF) continue;
        const int replacement = open("/dev/null", fd == 0 ? O_RDONLY : O_WRONLY);
        if (replacement == -1) return EXIT_FAILURE;
        if (replacement != fd) {
            const int result = dup2(replacement, fd);
            close(replacement);
            if (result == -1) return EXIT_FAILURE;
        }
    }
    if (entry == Entry::login) {
        if (__builtin_available(macOS 14.4, *)) return URLoginWindowMain();
        return 77;
    }
    return desktopMain(argc, argv, node);
}
