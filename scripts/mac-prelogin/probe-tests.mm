// Pure parser / formatting tests. Never start the actual entry point, sample
// the current session, inspect live permissions, change settings or write files.
#define main unusedReadinessMain
#include "../../native/mac/tools/SessionReadiness.mm"
#undef main
#include <cassert>
#include <cstring>

int main() {
    assert(!sessionState(nullptr).available);
    const void *keys[] = {kCGSessionOnConsoleKey, kCGSessionLoginDoneKey};
    const void *fields[] = {kCFBooleanTrue, kCFBooleanFalse};
    const auto read = [&](CFIndex count) {
        auto dict = CFDictionaryCreate(nullptr, keys, fields, count,
                                       &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
        assert(dict);
        const auto result = sessionState(dict);
        CFRelease(dict);
        return result;
    };
    assert(!read(1).available);
    const auto before = read(2);
    assert(before.available && before.prelogin() && before.console && !before.loginDone);
    fields[1] = kCFBooleanTrue;
    assert(read(2).available && !read(2).prelogin());
    fields[0] = kCFBooleanFalse;
    fields[1] = kCFBooleanFalse;
    assert(!read(2).prelogin());
    fields[1] = CFSTR("false");
    assert(!read(2).available);
    char result[192];
    const int n = serialize(before, result);
    assert(n > 0 && size_t(n) == strlen(result) && size_t(n) < sizeof(result));
    assert(strcmp(result, "{\"available\":true,\"console\":true,\"loginDone\":false,\"screen\":false,"
                "\"canPost\":false,\"accessibility\":false,\"display\":false}\n") == 0);
    // Exercise the ACL parser on an anonymous temporary directory descriptor
    // supplied by the build environment, without requesting OS permissions.
    const int dir = open(".", O_RDONLY|O_DIRECTORY|O_CLOEXEC);
    assert(dir >= 0);
    assert(noExtraGrants(dir));
    assert(!owned(dir, true));  // build.sh requires a non-root development tree
    close(dir);
    return 0;
}
