#pragma once
#include "MacWindow.h"

namespace preview {
// Main thread only. Polling conveys geometry, never authority to choose a
// PID or window ID. Opening the media endpoint consumes this slot once.
std::optional<Source> takePreparedWindow(int width,int height);
std::optional<Source> takeLockedDisplay(CGDirectDisplayID display,int width,int height);
}
