#pragma once

#include <cstring>
#include <sys/types.h>

namespace ur::launcher {
inline constexpr char loginArgument[] = "--uni-login-window";
inline constexpr char installedExecutable[] = "/Applications/Uni Remote.app/Contents/MacOS/Uni Remote";
enum class Entry { reject, login, desktop };

// A flag only selects a role. The privileged entry also verifies its installed
// identity, launch jobs, XPC peer and actual system console before serving.
inline Entry selectEntry(uid_t uid, uid_t effective, gid_t group, gid_t effectiveGroup,
                         pid_t parent, int argc, const char *const *argv, bool node) {
    if (uid != effective || group != effectiveGroup || argc < 1 || !argv || !argv[0])
        return Entry::reject;
    if (uid == 0) {
        if (parent != 1 || group != 0 || node || argc != 2 || !argv[1] ||
            std::strcmp(argv[0], installedExecutable) || std::strcmp(argv[1], loginArgument))
            return Entry::reject;
        return Entry::login;
    }
    if (group == 0) return Entry::reject;
    for (int i = 1; i < argc; ++i) {
        if (!argv[i] || !std::strcmp(argv[i], loginArgument) ||
            !std::strncmp(argv[i], "--uni-login-window=", sizeof(loginArgument)) ||
            !std::strcmp(argv[i], "--check-access")) return Entry::reject;
    }
    return Entry::desktop;
}
}
