#pragma once
#include "Preview.hpp"

namespace preview {
// Presentation only. The password field, pointer and keyboard always
// belong to the original signed login window, never the wallpaper.
struct Wallpaper {
    Target target;
    int64_t layer;
    bool eligible(const Source& source,int64_t desktopLayer) const {
        // macOS 26 places WallpaperAgent two levels below the desktop
        // (the intermediate level can be the Dock). Match the full output.
        return source.role==Role::lockedAqua && source.uid>=501 &&
            (source.strategy==Strategy::currentMain || source.strategy==Strategy::existingOutput) &&
            source.output && source.output->id && source.output->bounds==source.window.bounds &&
            source.window.owner==Owner::loginWindow && !source.window.notice &&
            source.window.eligible(source.role,source.strategy) &&
            target.id && target.pid>1 && target.id!=source.window.id && target.pid!=source.window.pid &&
            target.bounds==source.window.bounds && (layer==desktopLayer-2 || layer==desktopLayer);
    }
    bool matchesFilter(const Source& source,std::span<const Target> windows) const {
        const auto login=source.window.login();
        return windows.size()==2 && ((windows[0]==login && windows[1]==target) ||
                                    (windows[1]==login && windows[0]==target));
    }
};
}
