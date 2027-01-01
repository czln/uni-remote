#pragma once
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <d3d11.h>
#include <d3d11_1.h>
#include <dxgi1_6.h>
#include <wrl/client.h>

#include "DesktopStateWin.hpp"
#include "../common/CursorCore.hpp"
#include <mutex>

#include <atomic>
#include <cstdint>
#include <string>
#include <vector>

namespace ur::win {

// One capture-thread producer, polled by the Electron main thread.
class CursorSlot {
    std::atomic<uint64_t> cursorSeq_{0};
    std::mutex mutex_;
    CursorSnapshot snapshot_;
public:
    void publish(const CursorSnapshot &value) {
        std::lock_guard lock(mutex_);
        const auto seq = snapshot_.seq + 1;
        snapshot_ = value;
        snapshot_.seq = seq;
        cursorSeq_.store(seq, std::memory_order_release);
    }
    int poll(uint64_t *seq, int32_t *meta, uint64_t *hash, uint8_t *rgba, int capacity) {
        if (!seq || !meta || !hash) return -1;
        if (*seq == cursorSeq_.load(std::memory_order_acquire)) return 0;
        std::lock_guard lock(mutex_);
        return copyCursor(snapshot_, seq, meta, hash, rgba, capacity);
    }
};

struct DisplayInfo {
    uint32_t width = 0;
    uint32_t height = 0;
    double refreshHz = 0.0;
    DXGI_MODE_ROTATION rotation = DXGI_MODE_ROTATION_IDENTITY;
    DXGI_COLOR_SPACE_TYPE colorSpace = DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709;
    bool isHdr = false;
    float sdrWhiteNits = 200.0f;
    float maxLuminance = 1000.0f;
    uint32_t vendorId = 0;
    uint32_t adapterVendorId = 0;
    uint32_t deviceId = 0;
    LUID adapterLuid{};
    uint32_t adapterIndex = 0;
    uint32_t outputIndex = 0;
    std::wstring adapterName;
    std::wstring outputDeviceName;
    std::wstring deviceName;
    bool isIndirect = false;
    bool isPrimary = false;
    bool crossAdapter = false;
    uint32_t encodeVendorId = 0;
    LUID encodeAdapterLuid{};
    std::wstring encodeAdapterName;
};

enum class CursorMode : uint32_t {
    None = 0,
    Color = 1,       // Straight-alpha BGRA
    Monochrome = 2,  // Encoded AND/XOR mask (alpha >0.75 opaque, 0.25..0.75 invert, <0.25 transparent)
    MaskedColor = 3, // Alpha 0 = opaque RGB, Alpha 1 = XOR RGB
};

struct CursorState {
    bool visible = false;
    int32_t x = 0;
    int32_t y = 0;
    uint32_t width = 0;
    uint32_t height = 0;
    CursorMode mode = CursorMode::None;
    Microsoft::WRL::ComPtr<ID3D11ShaderResourceView> srv;
};

struct CapturedFrame {
    Microsoft::WRL::ComPtr<ID3D11Texture2D> texture;
    DXGI_FORMAT format = DXGI_FORMAT_UNKNOWN;
    uint32_t width = 0;
    uint32_t height = 0;
    uint64_t displayUs = 0;
    uint64_t captureUs = 0;
    bool desktopUpdated = false;
    bool cursorUpdated = false;
    bool isHdr = false;
    DXGI_COLOR_SPACE_TYPE colorSpace = DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709;
    float sdrWhiteNits = 200.0f;
    float maxLuminance = 1000.0f;
    DXGI_MODE_ROTATION rotation = DXGI_MODE_ROTATION_IDENTITY;
    CursorState cursor{};
};

enum class AcquireResult {
    Frame,
    Timeout,
    Reinitialized,
    Error,
};

// Selects the DXGI adapter owning the primary active desktop output (including
// IddCx indirect/virtual primary displays via a strict two-pass search),
// creates a multithread-protected D3D11 capture device, creates a dedicated
// hardware D3D11 encode device (decoupling ID3D10Multithread lock contention
// between AcquireNextFrame and async NVENC bitstream lock/unlock, and preferring
// NVIDIA NVENC across adapters when capture is indirect/software/non-NVIDIA),
// and captures desktop frames via IDXGIOutput5::DuplicateOutput1 with
// HDR/SDR-white-level awareness.
//
// Invariant: CapturedFrame::texture and CapturedFrame::cursor.srv returned by
// acquire() and latestFrame() are ALWAYS owned by encodeDevice().
class CaptureWin final {
public:
    CaptureWin() = default;
    ~CaptureWin();

    CaptureWin(const CaptureWin &) = delete;
    CaptureWin &operator=(const CaptureWin &) = delete;

    bool init(bool localCursor);
    void setCursorSink(CursorSlot *sink) noexcept { cursorSink_ = sink; }
    void shutdown();

    void setLocalCursor(bool enabled) noexcept { localCursor_ = enabled; }
    bool localCursor() const noexcept { return localCursor_; }

    ID3D11Device *device() const noexcept { return device_.Get(); }
    ID3D11DeviceContext *context() const noexcept { return context_.Get(); }
    IDXGIAdapter1 *adapter() const noexcept { return adapter_.Get(); }

    ID3D11Device *encodeDevice() const noexcept {
        return encodeDevice_ ? encodeDevice_.Get() : device_.Get();
    }
    ID3D11DeviceContext *encodeContext() const noexcept {
        return encodeContext_ ? encodeContext_.Get() : context_.Get();
    }
    IDXGIAdapter1 *encodeAdapter() const noexcept {
        return encodeAdapter_ ? encodeAdapter_.Get() : adapter_.Get();
    }
    uint32_t encodeAdapterVendorId() const noexcept {
        return info_.encodeVendorId ? info_.encodeVendorId : info_.vendorId;
    }
    bool hasSeparateEncodeDevice() const noexcept {
        return encodeDevice_ != nullptr && device_ != nullptr &&
               encodeDevice_.Get() != device_.Get();
    }
    bool isCrossAdapter() const noexcept {
        return info_.crossAdapter;
    }

    const DisplayInfo &info() const noexcept { return info_; }

    int32_t desktopState() const noexcept {
        return desktopState_.load(std::memory_order_acquire);
    }
    void setDesktopStateSink(std::atomic<int32_t> *sink) noexcept {
        desktopStateSink_ = sink;
    }

    AcquireResult acquire(uint32_t timeoutMs, CapturedFrame &out);

    // Re-exposes the cached GPU desktop frame (for still-frame recovery or cursor redraw).
    bool latestFrame(CapturedFrame &out) const;

private:
    enum class CrossTransferMode : uint8_t {
        None = 0,
        SharedNtHandle = 1,
        StagingCpu = 2,
    };

    bool selectPrimaryAdapterAndOutput();
    bool createD3D11Device();
    bool findPreferredEncodeAdapter(Microsoft::WRL::ComPtr<IDXGIAdapter1> &outAdapter,
                                    DXGI_ADAPTER_DESC1 &outDesc,
                                    uint32_t *outAdapterIndex = nullptr) const;
    bool initEncodeDevice();
    bool createDuplication(HRESULT *outHr = nullptr);
    bool isCaptureDeviceLost() const;
    bool isEncodeDeviceLost() const;
    bool isDeviceLost() const;
    AcquireResult tryRecoverDuplication();
    bool captureGdiSnapshot(CapturedFrame &out);
    void refreshDisplayMetadata();
    void resetDesktopSurfaces() noexcept;
    bool ensureDesktopCopy(const D3D11_TEXTURE2D_DESC &srcDesc);
    bool ensureCaptureDesktopTexture(const D3D11_TEXTURE2D_DESC &desc);
    bool setupCrossAdapterTransfer(const D3D11_TEXTURE2D_DESC &desc);
    bool createStagingTransferTexture(const D3D11_TEXTURE2D_DESC &desc);
    bool transferDesktopToEncodeDevice(bool copiedDirectToShared);
    ID3D11Texture2D *outputDesktopTexture() const noexcept;
    void syncPointer(const DXGI_OUTDUPL_FRAME_INFO &frameInfo);
    bool readPointerShape(const DXGI_OUTDUPL_FRAME_INFO &frameInfo,
                          DXGI_OUTDUPL_POINTER_SHAPE_INFO &shapeInfo, UINT &requiredSize);
    bool updatePointerShape(const DXGI_OUTDUPL_FRAME_INFO &frameInfo);
    bool uploadCursorTexture(uint32_t width, uint32_t height, const uint8_t *bgra, CursorMode mode);
    void setDesktopState(WinDesktopState state) noexcept;

    std::atomic<int32_t> desktopState_{0};
    std::atomic<int32_t> *desktopStateSink_ = nullptr;
    HDESK initialDesktop_ = nullptr;
    HDESK attachedDesktop_ = nullptr;
    DWORD captureThreadId_ = 0;
    uint64_t lastDesktopProbeUs_ = 0;

    bool localCursor_ = false;
    CursorSlot *cursorSink_ = nullptr;
    CursorSnapshot localShape_;
    float cursorScale_ = 1;
    bool havePointer_ = false;
    bool captureHasVideoSupport_ = false;
    bool encodeHasVideoSupport_ = false;
    bool hasDesktopFrame_ = false;
    bool desktopCopyFromGdi_ = false;
    bool forceStagingFallback_ = false;
    CrossTransferMode transferMode_ = CrossTransferMode::None;
    uint32_t consecutiveErrors_ = 0;
    uint64_t firstFrameWaitStartUs_ = 0;
    uint64_t lastCaptureUs_ = 0;
    uint64_t lastDisplayUs_ = 0;

    DisplayInfo info_{};
    Microsoft::WRL::ComPtr<IDXGIFactory1> factory_;
    Microsoft::WRL::ComPtr<IDXGIAdapter1> adapter_;
    Microsoft::WRL::ComPtr<IDXGIOutput> output_;
    Microsoft::WRL::ComPtr<ID3D11Device> device_;
    Microsoft::WRL::ComPtr<ID3D11DeviceContext> context_;
    Microsoft::WRL::ComPtr<IDXGIOutputDuplication> duplication_;

    // Dedicated encode GPU device (same-adapter dedicated D3D11 video device on
    // hardware GPUs to decouple ID3D10Multithread locks, cross-adapter hardware
    // GPU when capture is indirect/non-NVIDIA, or aliased to device_ on fallback).
    Microsoft::WRL::ComPtr<IDXGIAdapter1> encodeAdapter_;
    Microsoft::WRL::ComPtr<ID3D11Device> encodeDevice_;
    Microsoft::WRL::ComPtr<ID3D11DeviceContext> encodeContext_;

    // Capture-side desktop copy (also the output texture on single-device fallback).
    Microsoft::WRL::ComPtr<ID3D11Texture2D> desktopCopy_;
    D3D11_TEXTURE2D_DESC desktopCopyDesc_{};

    // Separate-device transfer resources (populated whenever encodeDevice_ != device_).
    Microsoft::WRL::ComPtr<ID3D11Texture2D> encodeDesktopCopy_;
    Microsoft::WRL::ComPtr<ID3D11Texture2D> sharedCaptureTex_;
    Microsoft::WRL::ComPtr<ID3D11Texture2D> sharedEncodeTex_;
    Microsoft::WRL::ComPtr<IDXGIKeyedMutex> captureKeyedMutex_;
    Microsoft::WRL::ComPtr<IDXGIKeyedMutex> encodeKeyedMutex_;
    Microsoft::WRL::ComPtr<ID3D11Texture2D> captureStagingTex_;

    // Hardware cursor state (always uploaded onto encodeDevice_; only used when localCursor_ == false).
    bool cursorVisible_ = false;
    int32_t cursorX_ = 0;
    int32_t cursorY_ = 0;
    uint32_t cursorW_ = 0;
    uint32_t cursorH_ = 0;
    CursorMode cursorMode_ = CursorMode::None;
    std::vector<uint8_t> pointerRawBuf_;
    std::vector<uint8_t> cursorRgbaBuf_;
    Microsoft::WRL::ComPtr<ID3D11Texture2D> cursorTex_;
    Microsoft::WRL::ComPtr<ID3D11ShaderResourceView> cursorSrv_;
};

} // namespace ur::win
