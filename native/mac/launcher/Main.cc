// Uni Remote's main executable links the pinned Electron framework. Building
// it here gives the app its own linker-generated LC_UUID (TN3178, TN3179).
// Leave Electron's renderer, GPU, and sandbox helper entry points untouched.
#include <cerrno>
#include <cstdio>
#include <cstdlib>
#include <fcntl.h>
#include <unistd.h>

extern "C" int ElectronMain(int, char **);
extern "C" int ElectronInitializeICUandStartNode(int, char **);
namespace electron::fuses { bool IsRunAsNodeEnabled(); }

// Include the app identity in the linked image even for downstream builds
// that use the same framework and compiler.
[[gnu::used]] static const char applicationID[] = UR_APP_ID;

int main(int argc, char **argv) {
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
    const char *node = std::getenv("ELECTRON_RUN_AS_NODE");
    if (node && *node && electron::fuses::IsRunAsNodeEnabled())
        return ElectronInitializeICUandStartNode(argc, argv);
    return ElectronMain(argc, argv);
}
