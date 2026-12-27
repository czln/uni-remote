#pragma once
#include "VddBackend.hpp"

#include <cstdint>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <unordered_map>
#include <vector>

namespace ur::win {

// Manages the Windows Independent Virtual Display lifecycle:
//   - Snapshots pre-session CCD topology (never writing SDC_SAVE_TO_DATABASE)
//   - Creates/destroys virtual monitors via a pluggable IVddBackend
//   - Promotes the virtual monitor to primary at (0, 0), either shifting physical
//     monitors non-overlappingly to x >= virtualWidth (extended mode) or
//     transiently deactivating physical monitors so the virtual display is the
//     sole active monitor (exclusive mode), and sets exact integer DPI (100%/200%)
//   - Verifies live CCD + GDI primary geometry & rational refresh rate
//   - Restores the saved physical topology cleanly on retire() or destruction
class DisplayManager final {
public:
    DisplayManager();
    explicit DisplayManager(std::unique_ptr<IVddBackend> backend);
    ~DisplayManager();

    DisplayManager(const DisplayManager &) = delete;
    DisplayManager &operator=(const DisplayManager &) = delete;

    // Pure validation & DPI helpers (safe to unit-test without a VDD driver).
    static bool isSupportedSize(int width, int height) noexcept;
    static int normalizeFps(int fps) noexcept;
    static int desiredDpiPercent(int width) noexcept;
    static int32_t computeRelativeDpiScale(
        int desiredPercent, int32_t minScaleRel, int32_t maxScaleRel) noexcept;
    static uint64_t selectPreferredRenderGpuLuid();

    bool supported() const;
    bool isHdrSupported(bool virtualDisplay, uint32_t displayId = 0) const;
    void setNextVddHdr(bool enable);
    bool isActiveVddHdr() const;
    uint64_t open(int width, int height, int fps, bool exclusive = false);
    uint32_t displayId(uint64_t handle) const;
    double refreshHz(uint64_t handle) const;

    // Returns:
    //   1  = promoted & verified primary at (0, 0) with exact mode and integer DPI
    //   0  = promotion applied, still settling (caller may retry)
    //  -1  = failed (invalid handle, SetDisplayConfig failure, monitor departed)
    //  -2  = SetDisplayConfig accepted but readback stayed unchanged across retries
    int promote(uint64_t handle);

    bool valid(uint64_t handle);
    bool verify(uint64_t handle, int width, int height, int fps);

    // Restores original CCD topology and destroys the virtual monitor.
    // Returns a monotonic non-zero restore token (or 0 if handle is invalid).
    uint64_t retire(uint64_t handle);

    // Returns: 1 = restored, 0 = pending, -1 = failed / invalid token.
    int restoreState(uint64_t token);

    // Returns true while restoration for token (or any token when token == 0) is pending.
    bool waiting(uint64_t token);

private:
    struct TargetKey {
        LUID adapterId{};
        uint32_t targetId = 0;

        bool operator==(const TargetKey &other) const noexcept {
            return luidEqual(adapterId, other.adapterId) && targetId == other.targetId;
        }
    };

    struct TopologySnapshot {
        std::vector<DISPLAYCONFIG_PATH_INFO> activePaths;
        std::vector<DISPLAYCONFIG_MODE_INFO> activeModes;
        std::vector<TargetKey> availableTargets;
        std::vector<TargetKey> activeTargets;
        std::vector<std::wstring> activeGdiDevices;

        bool hasPrimary = false;
        LUID primarySourceAdapterId{};
        uint32_t primarySourceId = 0;
        LUID primaryTargetAdapterId{};
        uint32_t primaryTargetId = 0;
        std::wstring primaryDeviceName;
        std::optional<int32_t> primaryDpiRel;
    };

    struct ActiveSlot {
        uint64_t handle = 0;
        int width = 0;
        int height = 0;
        int fps = 60;
        bool exclusive = false;
        uint64_t renderLuid = 0;

        VddMonitorHandle monitor{};
        TopologySnapshot before{};

        LUID virtualAdapterId{};
        uint32_t virtualSourceId = 0;
        uint32_t virtualTargetId = 0;
        std::wstring deviceName;

        bool promoteSubmitted = false;
        bool promoted = false;
        bool retriedOnce = false;
        bool hdrRequested = false;
        bool hdrAttempted = false;
        bool hdrActive = false;
        uint32_t unchangedPolls = 0;
        uint32_t dpiRetryCount = 0;
        double verifiedHz = 0.0;
    };

    enum class RestoreStatus {
        Pending = 0,
        Restored = 1,
        Failed = -1,
    };

    struct RestoreRecord {
        uint64_t token = 0;
        bool exclusive = false;
        TopologySnapshot before{};
        VddMonitorHandle monitor{};
        LUID virtualAdapterId{};
        uint32_t virtualTargetId = 0;
        RestoreStatus status = RestoreStatus::Pending;
        uint64_t startedUs = 0;
        uint64_t lastRetryUs = 0;
        uint32_t retryCount = 0;
    };

    struct LiveVirtualState {
        bool pathActive = false;
        bool atOrigin = false;
        bool isPrimaryMonitor = false;
        bool soleActiveMonitor = false;
        uint32_t width = 0;
        uint32_t height = 0;
        double refreshHz = 0.0;
        LUID sourceAdapterId{};
        uint32_t sourceId = 0;
        std::wstring deviceName;
    };

    static bool captureSnapshot(TopologySnapshot &out);
    static bool findVirtualTarget(
        const VddMonitorHandle &mon,
        const TopologySnapshot &before,
        LUID &outAdapterId,
        uint32_t &outSourceId,
        uint32_t &outTargetId,
        std::wstring &outDeviceName,
        double &outHz);
    static bool queryLiveVirtualState(
        LUID targetAdapterId,
        uint32_t targetId,
        const std::wstring &knownDeviceName,
        LiveVirtualState &out);
    static bool applyPromotionTopology(ActiveSlot &slot);
    static bool applyExactModeIfNeeded(ActiveSlot &slot, const LiveVirtualState &live);
    static bool applyDesiredDpi(LUID sourceAdapterId, uint32_t sourceId, int desiredPercent);
    static bool verifyLiveMatchesSlot(
        const ActiveSlot &slot, int expectedW, int expectedH, int expectedFps, double &outHz);
    static bool isWin11_24H2OrNewer() noexcept;
    static bool queryTargetHdrActive(LUID adapterId, uint32_t targetId) noexcept;
    static bool enableTargetHdr(LUID adapterId, uint32_t targetId) noexcept;
    static bool applyRestoreTopology(
        const TopologySnapshot &before, bool preferDatabaseFallback = false);
    static bool checkRestoredTopology(const RestoreRecord &rec, bool backendAlive);

    uint64_t retireSlotLocked(ActiveSlot &&slot, bool fastShutdown);
    int evaluateRestoreLocked(RestoreRecord &rec);
    void pruneOldRestoresLocked();

    mutable std::mutex mu_;
    std::unique_ptr<IVddBackend> backend_;
    uint64_t nextHandle_ = 1;
    uint64_t nextRestoreToken_ = 1;
    bool nextVddHdr_ = false;
    bool activeVddHdr_ = false;
    std::unordered_map<uint64_t, ActiveSlot> slots_;
    std::unordered_map<uint64_t, RestoreRecord> restores_;
};

DisplayManager &defaultDisplayManager();

bool isHdrSupported(bool virtualDisplay, uint32_t displayId = 0);
void setNextVddHdr(bool enable);
bool isActiveVddHdr();

} // namespace ur::win
