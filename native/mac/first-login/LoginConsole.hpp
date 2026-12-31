#pragma once
#include "../preview/Preview.hpp"

namespace ur::login {
preview::Console currentLoginConsole();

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
