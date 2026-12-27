#include "EncoderMf.hpp"
#include "EncoderAmf.hpp"
#include "EncoderNvenc.hpp"
#include "GpuSelectWin.hpp"
#include "TimeWin.hpp"

#include <dxgi.h>
#include <mferror.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstring>
#include <string>

using Microsoft::WRL::ComPtr;

namespace ur::win {

struct EncoderMf::EventState {
    std::mutex mu;
    std::condition_variable cv;
    uint32_t needInputCount = 0;
    uint32_t haveOutputCount = 0;
    uint32_t activeInvokes = 0;
    bool error = false;
    bool stopped = false;
};

class EncoderMf::EventCallback final : public IMFAsyncCallback {
public:
    EventCallback(std::shared_ptr<EventState> state, ComPtr<IMFMediaEventGenerator> gen) noexcept
        : state_(std::move(state)), eventGen_(std::move(gen)) {}

    EventCallback(const EventCallback &) = delete;
    EventCallback &operator=(const EventCallback &) = delete;

    HRESULT start() {
        ComPtr<IMFMediaEventGenerator> gen;
        {
            std::lock_guard<std::mutex> lock(genMu_);
            gen = eventGen_;
        }
        if (!gen) return E_POINTER;
        return gen->BeginGetEvent(this, nullptr);
    }

    void detach() {
        if (state_) {
            std::unique_lock<std::mutex> lock(state_->mu);
            state_->stopped = true;
            state_->cv.notify_all();
            state_->cv.wait(lock, [&]() { return state_->activeInvokes == 0u; });
        }
        std::lock_guard<std::mutex> gLock(genMu_);
        eventGen_.Reset();
    }

    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void **ppv) override {
        if (!ppv) return E_POINTER;
        if (riid == __uuidof(IUnknown) || riid == __uuidof(IMFAsyncCallback)) {
            *ppv = static_cast<IMFAsyncCallback *>(this);
            AddRef();
            return S_OK;
        }
        *ppv = nullptr;
        return E_NOINTERFACE;
    }

    ULONG STDMETHODCALLTYPE AddRef() override {
        return refCount_.fetch_add(1u, std::memory_order_relaxed) + 1u;
    }

    ULONG STDMETHODCALLTYPE Release() override {
        const ULONG remaining = refCount_.fetch_sub(1u, std::memory_order_acq_rel) - 1u;
        if (remaining == 0u) {
            delete this;
        }
        return remaining;
    }

    HRESULT STDMETHODCALLTYPE GetParameters(DWORD *pdwFlags, DWORD *pdwQueue) override {
        if (pdwFlags) *pdwFlags = 0u;
        if (pdwQueue) *pdwQueue = MFASYNC_CALLBACK_QUEUE_MULTITHREADED;
        return S_OK;
    }

    HRESULT STDMETHODCALLTYPE Invoke(IMFAsyncResult *pAsyncResult) override {
        if (!pAsyncResult || !state_) return S_OK;

        {
            std::lock_guard<std::mutex> lock(state_->mu);
            if (state_->stopped) return S_OK;
            ++state_->activeInvokes;
        }

        struct ActiveGuard {
            EventState &st;
            ~ActiveGuard() {
                std::lock_guard<std::mutex> lock(st.mu);
                if (st.activeInvokes > 0u) {
                    --st.activeInvokes;
                }
                if (st.stopped && st.activeInvokes == 0u) {
                    st.cv.notify_all();
                }
            }
        } activeGuard{*state_};

        ComPtr<IMFMediaEventGenerator> gen;
        {
            std::lock_guard<std::mutex> lock(genMu_);
            gen = eventGen_;
        }
        if (!gen) return S_OK;

        ComPtr<IMFMediaEvent> ev;
        const HRESULT endHr = gen->EndGetEvent(pAsyncResult, &ev);
        if (FAILED(endHr) || !ev) {
            std::lock_guard<std::mutex> lock(state_->mu);
            if (!state_->stopped) {
                state_->error = true;
                state_->cv.notify_all();
            }
            return S_OK;
        }

        MediaEventType type = MEUnknown;
        const HRESULT typeHr = ev->GetType(&type);
        HRESULT evStatus = S_OK;
        (void)ev->GetStatus(&evStatus);

        bool shouldRearm = false;
        {
            std::lock_guard<std::mutex> lock(state_->mu);
            if (state_->stopped) return S_OK;
            if (FAILED(typeHr) || type == MEError || FAILED(evStatus)) {
                state_->error = true;
                state_->cv.notify_all();
                return S_OK;
            }
            if (type == METransformNeedInput) {
                ++state_->needInputCount;
                state_->cv.notify_all();
            } else if (type == METransformHaveOutput) {
                ++state_->haveOutputCount;
                state_->cv.notify_all();
            }
            shouldRearm = !state_->stopped && !state_->error;
        }

        if (shouldRearm) {
            ComPtr<IMFMediaEventGenerator> rearmGen;
            {
                std::lock_guard<std::mutex> lock(genMu_);
                rearmGen = eventGen_;
            }
            if (rearmGen) {
                const HRESULT beginHr = rearmGen->BeginGetEvent(this, nullptr);
                if (FAILED(beginHr)) {
                    std::lock_guard<std::mutex> lock(state_->mu);
                    if (!state_->stopped) {
                        state_->error = true;
                        state_->cv.notify_all();
                    }
                }
            }
        }
        return S_OK;
    }

private:
    ~EventCallback() = default;

    std::atomic<ULONG> refCount_{1u};
    std::shared_ptr<EventState> state_;
    std::mutex genMu_;
    ComPtr<IMFMediaEventGenerator> eventGen_;
};

namespace {

constexpr uint32_t kDefaultGopFrames = 36000u; // Fits Intel QSV mfxU16 (<= 65535); 5 min @ 120 Hz.
constexpr uint32_t kMinVbvBytes = 128000u;

uint32_t computeVbvBytes(uint32_t avgBits, uint32_t fps) noexcept {
    // CODECAPI_AVEncCommonBufferSize is in bytes for HEVC MFTs:
    // 1.25 * (avgBits / 8) / fps = (avgBits * 5) / (32 * fps), floored at 128,000 bytes.
    const uint64_t denom = 32ULL * static_cast<uint64_t>(std::max<uint32_t>(fps, 1u));
    const uint64_t bytes = (static_cast<uint64_t>(avgBits) * 5ULL) / denom;
    const uint64_t clamped = std::min<uint64_t>(bytes, 0x7fffffffULL);
    return std::max<uint32_t>(static_cast<uint32_t>(clamped), kMinVbvBytes);
}

bool trySetU32CodecProp(ICodecAPI *api, const GUID &guid, uint32_t value) noexcept {
    if (!api) return false;
    VARIANT var{};
    var.vt = VT_UI4;
    var.ulVal = value;
    return SUCCEEDED(api->SetValue(&guid, &var));
}

void setU32CodecProp(ICodecAPI *api, const GUID &guid, uint32_t value) noexcept {
    (void)trySetU32CodecProp(api, guid, value);
}

void setBoolCodecProp(ICodecAPI *api, const GUID &guid, bool value) noexcept {
    if (!api) return;
    VARIANT var{};
    var.vt = VT_BOOL;
    var.boolVal = value ? VARIANT_TRUE : VARIANT_FALSE;
    (void)api->SetValue(&guid, &var);
}

uint32_t queryDeviceVendorId(ID3D11Device *device, uint32_t fallbackVendorId) noexcept {
    if (device) {
        ComPtr<IDXGIDevice> dxgiDev;
        if (SUCCEEDED(device->QueryInterface(IID_PPV_ARGS(&dxgiDev))) && dxgiDev) {
            ComPtr<IDXGIAdapter> adapter;
            if (SUCCEEDED(dxgiDev->GetAdapter(&adapter)) && adapter) {
                DXGI_ADAPTER_DESC desc{};
                if (SUCCEEDED(adapter->GetDesc(&desc)) && desc.VendorId != 0u) {
                    return desc.VendorId;
                }
            }
        }
    }
    return fallbackVendorId;
}

wchar_t toUpperAsciiW(wchar_t c) noexcept {
    return (c >= L'a' && c <= L'z') ? static_cast<wchar_t>(c - (L'a' - L'A')) : c;
}

std::wstring formatVenTag(uint32_t vendorId) {
    static constexpr wchar_t kHex[] = L"0123456789ABCDEF";
    std::wstring tag = L"VEN_0000";
    tag[4] = kHex[(vendorId >> 12u) & 0xFu];
    tag[5] = kHex[(vendorId >> 8u) & 0xFu];
    tag[6] = kHex[(vendorId >> 4u) & 0xFu];
    tag[7] = kHex[vendorId & 0xFu];
    return tag;
}

bool wcsContainsIgnoreCase(const std::wstring &haystack, const std::wstring &needle) noexcept {
    if (needle.empty() || haystack.size() < needle.size()) return false;
    for (size_t i = 0u; i + needle.size() <= haystack.size(); ++i) {
        bool match = true;
        for (size_t j = 0u; j < needle.size(); ++j) {
            if (toUpperAsciiW(haystack[i + j]) != toUpperAsciiW(needle[j])) {
                match = false;
                break;
            }
        }
        if (match) return true;
    }
    return false;
}

std::wstring getActivateStringAttr(IMFActivate *act, const GUID &key) {
    if (!act) return {};
    UINT32 len = 0u;
    if (FAILED(act->GetStringLength(key, &len)) || len == 0u || len > 1024u) {
        return {};
    }
    std::wstring str(static_cast<size_t>(len) + 1u, L'\0');
    UINT32 actual = 0u;
    if (FAILED(act->GetString(key, str.data(), len + 1u, &actual))) {
        return {};
    }
    str.resize(static_cast<size_t>(actual));
    return str;
}

bool isHardwareActivate(IMFActivate *act) noexcept {
    if (!act) return false;
    UINT32 mftFlags = 0u;
    if (SUCCEEDED(act->GetUINT32(MF_TRANSFORM_FLAGS_Attribute, &mftFlags))) {
        return (mftFlags & MFT_ENUM_FLAG_HARDWARE) != 0u;
    }
    UINT32 urlLen = 0u;
    return SUCCEEDED(act->GetStringLength(MFT_ENUM_HARDWARE_URL_Attribute, &urlLen)) && urlLen > 0u;
}

bool activateHasVendorTag(IMFActivate *act, const std::wstring &tag) {
    if (!act || tag.empty()) return false;
    const std::wstring venAttr = getActivateStringAttr(act, MFT_ENUM_HARDWARE_VENDOR_ID_Attribute);
    if (!venAttr.empty() && wcsContainsIgnoreCase(venAttr, tag)) {
        return true;
    }
    const std::wstring urlAttr = getActivateStringAttr(act, MFT_ENUM_HARDWARE_URL_Attribute);
    return !urlAttr.empty() && wcsContainsIgnoreCase(urlAttr, tag);
}

bool activateVendorMatches(IMFActivate *act, uint32_t vendorId) {
    if (!act || vendorId == 0u) return false;
    if (activateHasVendorTag(act, formatVenTag(vendorId))) {
        return true;
    }
    if (vendorId == kVendorAmdAlt) {
        return activateHasVendorTag(act, formatVenTag(kVendorAmd));
    }
    return false;
}

bool activateBelongsToOtherGpuVendor(IMFActivate *act, uint32_t deviceVendorId) {
    if (!act || deviceVendorId == 0u) return false;
    static constexpr uint32_t kGpuVendors[] = {kVendorNvidia, kVendorAmd, kVendorIntel};
    for (const uint32_t v : kGpuVendors) {
        if (v == deviceVendorId) continue;
        if (isAmdVendor(deviceVendorId) && isAmdVendor(v)) continue;
        if (activateHasVendorTag(act, formatVenTag(v))) {
            return true;
        }
    }
    return false;
}

bool createOutputMediaType(const EncoderConfig &cfg,
                           bool includeProfileAndColor,
                           ComPtr<IMFMediaType> &outType) {
    outType.Reset();
    if (FAILED(MFCreateMediaType(&outType)) || !outType) return false;

    const uint32_t avgBits = static_cast<uint32_t>(std::min<uint64_t>(
        static_cast<uint64_t>(cfg.bitrateKbps) * 1000ULL, 0x7fffffffULL));

    outType->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
    outType->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_HEVC);
    outType->SetUINT32(MF_MT_AVG_BITRATE, avgBits);
    outType->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
    if (cfg.hdr10) {
        outType->SetUINT32(MF_MT_MPEG2_PROFILE, eAVEncH265VProfile_Main_420_10);
        if (includeProfileAndColor) {
            outType->SetUINT32(MF_MT_VIDEO_PRIMARIES, MFVideoPrimaries_BT2020);
            outType->SetUINT32(MF_MT_TRANSFER_FUNCTION, MFVideoTransFunc_2084);
            outType->SetUINT32(MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT2020_10);
            outType->SetUINT32(MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235);
        }
    } else if (includeProfileAndColor) {
        outType->SetUINT32(MF_MT_MPEG2_PROFILE, eAVEncH265VProfile_Main_420_8);
        outType->SetUINT32(MF_MT_VIDEO_PRIMARIES, MFVideoPrimaries_BT709);
        outType->SetUINT32(MF_MT_TRANSFER_FUNCTION, MFVideoTransFunc_709);
        outType->SetUINT32(MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT709);
        outType->SetUINT32(MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235);
    }
    MFSetAttributeSize(outType.Get(), MF_MT_FRAME_SIZE, cfg.width, cfg.height);
    MFSetAttributeRatio(outType.Get(), MF_MT_FRAME_RATE, cfg.fps, 1u);
    MFSetAttributeRatio(outType.Get(), MF_MT_PIXEL_ASPECT_RATIO, 1u, 1u);
    return true;
}

bool createInputMediaType(const EncoderConfig &cfg,
                          bool includeColor,
                          ComPtr<IMFMediaType> &inType) {
    inType.Reset();
    if (FAILED(MFCreateMediaType(&inType)) || !inType) return false;

    inType->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
    inType->SetGUID(MF_MT_SUBTYPE, cfg.hdr10 ? MFVideoFormat_P010 : MFVideoFormat_NV12);
    inType->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
    if (includeColor) {
        if (cfg.hdr10) {
            inType->SetUINT32(MF_MT_VIDEO_PRIMARIES, MFVideoPrimaries_BT2020);
            inType->SetUINT32(MF_MT_TRANSFER_FUNCTION, MFVideoTransFunc_2084);
            inType->SetUINT32(MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT2020_10);
            inType->SetUINT32(MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235);
        } else {
            inType->SetUINT32(MF_MT_VIDEO_PRIMARIES, MFVideoPrimaries_BT709);
            inType->SetUINT32(MF_MT_TRANSFER_FUNCTION, MFVideoTransFunc_709);
            inType->SetUINT32(MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT709);
            inType->SetUINT32(MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235);
        }
    }
    MFSetAttributeSize(inType.Get(), MF_MT_FRAME_SIZE, cfg.width, cfg.height);
    MFSetAttributeRatio(inType.Get(), MF_MT_FRAME_RATE, cfg.fps, 1u);
    MFSetAttributeRatio(inType.Get(), MF_MT_PIXEL_ASPECT_RATIO, 1u, 1u);
    return true;
}

bool extractSampleBytes(IMFSample *sample, std::vector<uint8_t> &outAnnexB, bool &outIsKey) {
    if (!sample) return false;
    UINT32 cleanPoint = 0u;
    if (SUCCEEDED(sample->GetUINT32(MFSampleExtension_CleanPoint, &cleanPoint))) {
        outIsKey = (cleanPoint != 0u);
    }
    ComPtr<IMFMediaBuffer> buf;
    if (FAILED(sample->ConvertToContiguousBuffer(&buf)) || !buf) return false;
    BYTE *ptr = nullptr;
    DWORD maxLen = 0u;
    DWORD curLen = 0u;
    if (FAILED(buf->Lock(&ptr, &maxLen, &curLen)) || !ptr) return false;
    if (curLen > 0u) {
        outAnnexB.assign(ptr, ptr + curLen);
    }
    buf->Unlock();
    return !outAnnexB.empty();
}

} // namespace

EncoderMf::~EncoderMf() {
    close();
}

void EncoderMf::applyCodecApiPropsLocked(ICodecAPI *api, uint32_t kbps, uint32_t fps) const {
    if (!api) return;

    const uint32_t avgBits = static_cast<uint32_t>(std::min<uint64_t>(
        static_cast<uint64_t>(kbps) * 1000ULL, 0x7fffffffULL));
    const uint32_t maxBits = useCbr_
        ? avgBits
        : static_cast<uint32_t>(std::min<uint64_t>(
              static_cast<uint64_t>(kbps) * 1500ULL, 0x7fffffffULL));
    const uint32_t vbvBytes = computeVbvBytes(avgBits, fps);

    setBoolCodecProp(api, CODECAPI_AVLowLatencyMode, true);
    setU32CodecProp(api, CODECAPI_AVEncMPVDefaultBPictureCount, 0u);

    if (useCbr_) {
        if (!trySetU32CodecProp(api, CODECAPI_AVEncCommonRateControlMode,
                                eAVEncCommonRateControlMode_CBR)) {
            if (!trySetU32CodecProp(api, CODECAPI_AVEncCommonRateControlMode,
                                    eAVEncCommonRateControlMode_PeakConstrainedVBR)) {
                setU32CodecProp(api, CODECAPI_AVEncCommonRateControlMode,
                                eAVEncCommonRateControlMode_UnconstrainedVBR);
            }
        }
    } else {
        if (!trySetU32CodecProp(api, CODECAPI_AVEncCommonRateControlMode,
                                eAVEncCommonRateControlMode_PeakConstrainedVBR)) {
            if (!trySetU32CodecProp(api, CODECAPI_AVEncCommonRateControlMode,
                                    eAVEncCommonRateControlMode_CBR)) {
                setU32CodecProp(api, CODECAPI_AVEncCommonRateControlMode,
                                eAVEncCommonRateControlMode_UnconstrainedVBR);
            }
        }
    }

    setU32CodecProp(api, CODECAPI_AVEncCommonMeanBitRate, avgBits);
    setU32CodecProp(api, CODECAPI_AVEncCommonMaxBitRate, maxBits);
    setU32CodecProp(api, CODECAPI_AVEncCommonBufferSize, vbvBytes);
    setU32CodecProp(api, CODECAPI_AVEncMPVGOPSize, kDefaultGopFrames);
    setU32CodecProp(api, CODECAPI_AVEncVideoMaxKeyframeDistance, kDefaultGopFrames);
    setU32CodecProp(api, CODECAPI_AVEncVideoMaxNumRefFrame, 1u);
    setU32CodecProp(api, CODECAPI_AVEncCommonQualityVsSpeed, 0u);
}

bool EncoderMf::ensureReusableOutSampleLocked() {
    if (outputProvidesSamples_) {
        reusableOutSample_.Reset();
        reusableOutBuf_.Reset();
        return true;
    }

    if (reusableOutSample_ && reusableOutBuf_) {
        DWORD maxLen = 0u;
        if (SUCCEEDED(reusableOutBuf_->GetMaxLength(&maxLen)) && maxLen >= outputBufSize_) {
            return true;
        }
    }

    ComPtr<IMFSample> sample;
    if (FAILED(MFCreateSample(&sample)) || !sample) return false;
    ComPtr<IMFMediaBuffer> buf;
    if (FAILED(MFCreateMemoryBuffer(outputBufSize_, &buf)) || !buf) return false;
    if (FAILED(sample->AddBuffer(buf.Get()))) return false;

    reusableOutSample_ = std::move(sample);
    reusableOutBuf_ = std::move(buf);
    return true;
}

bool EncoderMf::configureTransform(IMFActivate *activate, ID3D11Device *device, const EncoderConfig &cfg) {
    ComPtr<IMFTransform> mft;
    if (FAILED(activate->ActivateObject(IID_PPV_ARGS(&mft))) || !mft) {
        return false;
    }

    ComPtr<IMFDXGIDeviceManager> dxgiMgr;
    ComPtr<ICodecAPI> api;
    ComPtr<IMFMediaEventGenerator> evGen;
    EventCallback *evCb = nullptr;
    std::shared_ptr<EventState> evState;

    auto cleanupActivate = [&]() {
        if (evCb) {
            evCb->detach();
            evCb->Release();
            evCb = nullptr;
        }
        evState.reset();
        evGen.Reset();
        api.Reset();
        if (mft) {
            mft.Reset();
        }
        dxgiMgr.Reset();
        (void)activate->ShutdownObject();
        return false;
    };

    ComPtr<IMFAttributes> attrs;
    bool isAsyncMft = false;
    if (SUCCEEDED(mft->GetAttributes(&attrs)) && attrs) {
        UINT32 asyncFlag = 0u;
        if (SUCCEEDED(attrs->GetUINT32(MF_TRANSFORM_ASYNC, &asyncFlag)) && asyncFlag != 0u) {
            if (FAILED(attrs->SetUINT32(MF_TRANSFORM_ASYNC_UNLOCK, TRUE))) {
                return cleanupActivate();
            }
            isAsyncMft = true;
        }
        (void)attrs->SetUINT32(MF_LOW_LATENCY, TRUE);
    }

    UINT token = 0u;
    if (FAILED(MFCreateDXGIDeviceManager(&token, &dxgiMgr)) || !dxgiMgr) {
        return cleanupActivate();
    }
    if (FAILED(dxgiMgr->ResetDevice(device, token))) {
        return cleanupActivate();
    }
    if (FAILED(mft->ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER,
                                   reinterpret_cast<ULONG_PTR>(dxgiMgr.Get())))) {
        return cleanupActivate();
    }

    (void)mft.As(&api);
    if (api) {
        // Pre-type low-latency + B=0 + initial RC/GOP properties (some HW MFTs inspect
        // these when negotiating output/input media types).
        applyCodecApiPropsLocked(api.Get(), cfg.bitrateKbps, cfg.fps);
    }

    // Configure Output Media Type (HEVC Main + BT.709 VUI, with minimal fallback).
    ComPtr<IMFMediaType> outType;
    if (!createOutputMediaType(cfg, /*includeProfileAndColor=*/true, outType)) {
        return cleanupActivate();
    }
    HRESULT setOutHr = mft->SetOutputType(0u, outType.Get(), 0u);
    if (FAILED(setOutHr)) {
        ComPtr<IMFMediaType> minOutType;
        if (!createOutputMediaType(cfg, /*includeProfileAndColor=*/false, minOutType) ||
            FAILED(mft->SetOutputType(0u, minOutType.Get(), 0u))) {
            return cleanupActivate();
        }
    }

    // Configure Input Media Type (NV12 + BT.709 VUI, with minimal fallback).
    ComPtr<IMFMediaType> inType;
    if (!createInputMediaType(cfg, /*includeColor=*/true, inType)) {
        return cleanupActivate();
    }
    HRESULT setInHr = mft->SetInputType(0u, inType.Get(), 0u);
    if (FAILED(setInHr)) {
        ComPtr<IMFMediaType> minInType;
        if (!createInputMediaType(cfg, /*includeColor=*/false, minInType) ||
            FAILED(mft->SetInputType(0u, minInType.Get(), 0u))) {
            return cleanupActivate();
        }
    }

    // Re-apply low-latency / RC / VBV / GOP / ref-frame / quality properties AFTER
    // SetInputType and BEFORE NOTIFY_BEGIN_STREAMING (AMD/Intel MFTs often reset
    // CodecAPI state during media-type negotiation).
    if (api) {
        applyCodecApiPropsLocked(api.Get(), cfg.bitrateKbps, cfg.fps);
    }

    MFT_OUTPUT_STREAM_INFO outInfo{};
    if (FAILED(mft->GetOutputStreamInfo(0u, &outInfo))) {
        return cleanupActivate();
    }

    const bool outputProvidesSamples =
        (outInfo.dwFlags & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES |
                            MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES)) != 0u;
    const DWORD outputBufSize = std::max<DWORD>(outInfo.cbSize, 1024u * 1024u);

    ComPtr<IMFSample> reusableSample;
    ComPtr<IMFMediaBuffer> reusableBuf;
    if (!outputProvidesSamples) {
        if (FAILED(MFCreateSample(&reusableSample)) || !reusableSample) {
            return cleanupActivate();
        }
        if (FAILED(MFCreateMemoryBuffer(outputBufSize, &reusableBuf)) || !reusableBuf) {
            return cleanupActivate();
        }
        if (FAILED(reusableSample->AddBuffer(reusableBuf.Get()))) {
            return cleanupActivate();
        }
    }

    if (isAsyncMft) {
        if (FAILED(mft.As(&evGen)) || !evGen) {
            return cleanupActivate();
        }
    }

    if (FAILED(mft->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0u)) ||
        FAILED(mft->ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0u))) {
        return cleanupActivate();
    }

    if (isAsyncMft) {
        evState = std::make_shared<EventState>();
        evCb = new EventCallback(evState, evGen);
        if (FAILED(evCb->start())) {
            (void)mft->ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0u);
            (void)mft->ProcessMessage(MFT_MESSAGE_NOTIFY_END_STREAMING, 0u);
            return cleanupActivate();
        }
    }

    ComPtr<ID3D11DeviceContext> devCtx;
    device->GetImmediateContext(&devCtx);

    activate_ = activate;
    device_ = device;
    deviceContext_ = std::move(devCtx);
    mft_ = std::move(mft);
    codecApi_ = std::move(api);
    dxgiManager_ = std::move(dxgiMgr);
    dxgiResetToken_ = token;
    eventGen_ = std::move(evGen);
    eventState_ = std::move(evState);
    eventCb_ = evCb;
    isAsyncMft_ = isAsyncMft;
    const bool wantAsyncPipe = isAsyncMft && cfg.asyncSlots > 0 && !isEncoderAsyncDisabledByEnv();
    isAsyncPipeline_ = wantAsyncPipe;
    maxInflight_ = wantAsyncPipe ? std::clamp(cfg.asyncSlots, 1, 2) : 1;
    inflight_.clear();
    paramSets_.clear();
    seqHeaderAnnexB_.clear();
    outputProvidesSamples_ = outputProvidesSamples;
    outputBufSize_ = outputBufSize;
    reusableOutSample_ = std::move(reusableSample);
    reusableOutBuf_ = std::move(reusableBuf);
    extractSequenceHeaderLocked(nullptr);
    return true;
}

void EncoderMf::extractSequenceHeaderLocked(IMFMediaType *type) {
    ComPtr<IMFMediaType> curType = type;
    if (!curType && mft_) {
        (void)mft_->GetOutputCurrentType(0u, &curType);
    }
    if (!curType) return;

    UINT32 blobSize = 0u;
    if (FAILED(curType->GetBlobSize(MF_MT_MPEG_SEQUENCE_HEADER, &blobSize)) ||
        blobSize < 5u || blobSize > 16384u) {
        return;
    }

    std::vector<uint8_t> blob(static_cast<size_t>(blobSize));
    UINT32 copied = 0u;
    if (SUCCEEDED(curType->GetBlob(MF_MT_MPEG_SEQUENCE_HEADER, blob.data(), blobSize, &copied)) &&
        copied >= 5u) {
        blob.resize(static_cast<size_t>(copied));
        if (paramSets_.updateFromAnnexB(blob.data(), blob.size())) {
            seqHeaderAnnexB_ = std::move(blob);
        }
    }
}

void EncoderMf::ensureKeyframeParamSets(std::vector<uint8_t> &annexB, bool &outIsKey) {
    bool hasVps = false;
    bool hasSps = false;
    bool hasPps = false;
    bool hasIrap = false;

    const bool parsed = hevc::scanAnnexB(annexB.data(), annexB.size(), [&](const uint8_t *nal, size_t len) -> bool {
        const uint8_t type = hevc::nalType(nal[0]);
        if (type == hevc::nalVps && len <= maxParameter) {
            hasVps = true;
            paramSets_.vps.assign(nal, nal + len);
        } else if (type == hevc::nalSps && len <= maxParameter) {
            hasSps = true;
            paramSets_.sps.assign(nal, nal + len);
        } else if (type == hevc::nalPps && len <= maxParameter) {
            hasPps = true;
            paramSets_.pps.assign(nal, nal + len);
        } else if (hevc::isIrap(type)) {
            hasIrap = true;
        }
        return true;
    });
    if (!parsed) return;
    if (hasIrap) outIsKey = true;
    if (!hasIrap || (hasVps && hasSps && hasPps)) return;

    if (!paramSets_.complete()) {
        std::lock_guard<std::mutex> lock(apiMu_);
        extractSequenceHeaderLocked(nullptr);
    }
    if (!paramSets_.complete()) return;

    static constexpr uint8_t kStartCode[4] = {0u, 0u, 0u, 1u};
    std::vector<uint8_t> combined;
    combined.reserve(annexB.size() +
                     (hasVps ? 0u : 4u + paramSets_.vps.size()) +
                     (hasSps ? 0u : 4u + paramSets_.sps.size()) +
                     (hasPps ? 0u : 4u + paramSets_.pps.size()));
    auto appendNal = [&](const std::vector<uint8_t> &nal) {
        combined.insert(combined.end(), kStartCode, kStartCode + 4);
        combined.insert(combined.end(), nal.begin(), nal.end());
    };
    if (!hasVps) appendNal(paramSets_.vps);
    if (!hasSps) appendNal(paramSets_.sps);
    if (!hasPps) appendNal(paramSets_.pps);
    combined.insert(combined.end(), annexB.begin(), annexB.end());
    annexB = std::move(combined);
}

bool EncoderMf::open(ID3D11Device *device, const EncoderConfig &cfg) {
    close();
    if (!device || !cfg.hevc || cfg.width < 16u || cfg.height < 16u ||
        (cfg.width & 1u) != 0u || (cfg.height & 1u) != 0u ||
        cfg.fps == 0u || cfg.bitrateKbps < 500u) {
        return false;
    }

    if (FAILED(MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET))) {
        return false;
    }
    mfStarted_ = true;
    useCbr_ = isCbrRequestedByEnv();

    MFT_REGISTER_TYPE_INFO inInfo{MFMediaType_Video, cfg.hdr10 ? MFVideoFormat_P010 : MFVideoFormat_NV12};
    MFT_REGISTER_TYPE_INFO outInfo{MFMediaType_Video, MFVideoFormat_HEVC};
    IMFActivate **activates = nullptr;
    UINT32 count = 0u;

    const UINT32 flags = MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_ASYNCMFT | MFT_ENUM_FLAG_SORTANDFILTER;
    // In HDR10 (P010) mode, enumerate with pInputType = nullptr so AMDh265Encoder
    // (which omits P010 from its static MFT registry entry despite supporting it at
    // SetInputType) is discovered alongside NVIDIA/Intel/DX12 HEVC MFTs.
    const MFT_REGISTER_TYPE_INFO *enumInInfo = cfg.hdr10 ? nullptr : &inInfo;
    if (FAILED(MFTEnumEx(MFT_CATEGORY_VIDEO_ENCODER, flags, enumInInfo, &outInfo, &activates, &count)) ||
        count == 0u || !activates) {
        close();
        return false;
    }

    const uint32_t deviceVendorId = queryDeviceVendorId(device, cfg.vendorId);

    // Filter strictly to hardware MFTs and order in 2 passes:
    //   Pass 1: MFTs whose vendor/URL attribute matches the D3D11 adapter's VEN_%04X.
    //   Pass 2: Fallback HW MFTs (vendor-neutral / Microsoft DX12 first, then other HW MFTs).
    std::vector<UINT32> pass1;
    std::vector<UINT32> pass2Neutral;
    std::vector<UINT32> pass2Other;
    pass1.reserve(static_cast<size_t>(count));
    pass2Neutral.reserve(static_cast<size_t>(count));
    pass2Other.reserve(static_cast<size_t>(count));

    for (UINT32 i = 0u; i < count; ++i) {
        IMFActivate *act = activates[i];
        if (!act || !isHardwareActivate(act)) continue;
        if (deviceVendorId != 0u && activateVendorMatches(act, deviceVendorId)) {
            pass1.push_back(i);
        } else if (!activateBelongsToOtherGpuVendor(act, deviceVendorId)) {
            pass2Neutral.push_back(i);
        } else {
            pass2Other.push_back(i);
        }
    }

    bool ok = false;
    auto tryList = [&](const std::vector<UINT32> &indices) {
        for (const UINT32 idx : indices) {
            if (ok) return;
            if (configureTransform(activates[idx], device, cfg)) {
                ok = true;
                return;
            }
        }
    };

    tryList(pass1);
    tryList(pass2Neutral);
    tryList(pass2Other);

    for (UINT32 i = 0u; i < count; ++i) {
        if (activates[i]) activates[i]->Release();
    }
    CoTaskMemFree(activates);

    if (!ok) {
        close();
        return false;
    }

    cfg_ = cfg;
    currentKbps_ = cfg.bitrateKbps;
    return true;
}

bool EncoderMf::setBitrateLocked(uint32_t kbps) {
    if (!mft_ || !codecApi_ || kbps < 500u || kbps > 200000u) return false;
    if (kbps == currentKbps_) return true;

    const uint32_t avgBits = static_cast<uint32_t>(std::min<uint64_t>(
        static_cast<uint64_t>(kbps) * 1000ULL, 0x7fffffffULL));
    const uint32_t maxBits = useCbr_
        ? avgBits
        : static_cast<uint32_t>(std::min<uint64_t>(
              static_cast<uint64_t>(kbps) * 1500ULL, 0x7fffffffULL));
    const uint32_t vbvBytes = computeVbvBytes(avgBits, cfg_.fps);

    if (!trySetU32CodecProp(codecApi_.Get(), CODECAPI_AVEncCommonMeanBitRate, avgBits)) {
        return false;
    }
    setU32CodecProp(codecApi_.Get(), CODECAPI_AVEncCommonMaxBitRate, maxBits);
    setU32CodecProp(codecApi_.Get(), CODECAPI_AVEncCommonBufferSize, vbvBytes);
    currentKbps_ = kbps;
    return true;
}

bool EncoderMf::setBitrate(uint32_t kbps) {
    std::lock_guard<std::mutex> lock(apiMu_);
    return setBitrateLocked(kbps);
}

bool EncoderMf::createInputSample(ID3D11Texture2D *nv12Tex,
                                  uint64_t ptsUs,
                                  ComPtr<IMFSample> &outSample) const {
    outSample.Reset();
    if (!nv12Tex) return false;

    ComPtr<IMFMediaBuffer> dxgiBuf;
    if (FAILED(MFCreateDXGISurfaceBuffer(__uuidof(ID3D11Texture2D), nv12Tex, 0u, FALSE, &dxgiBuf)) ||
        !dxgiBuf) {
        return false;
    }

    ComPtr<IMF2DBuffer> buf2d;
    DWORD len = 0u;
    if (SUCCEEDED(dxgiBuf.As(&buf2d)) && buf2d && SUCCEEDED(buf2d->GetContiguousLength(&len))) {
        (void)dxgiBuf->SetCurrentLength(len);
    }

    ComPtr<IMFSample> sample;
    if (FAILED(MFCreateSample(&sample)) || !sample) return false;
    if (FAILED(sample->AddBuffer(dxgiBuf.Get()))) return false;
    (void)sample->SetSampleTime(static_cast<LONGLONG>(ptsUs * 10ULL)); // 100ns units
    (void)sample->SetSampleDuration(
        static_cast<LONGLONG>(10000000ULL / std::max<uint32_t>(cfg_.fps, 1u)));

    outSample = std::move(sample);
    return true;
}

EncoderMf::DrainResult EncoderMf::drainOneOutputLocked(std::vector<uint8_t> &outAnnexB,
                                                       bool &outIsKey) {
    if (!mft_) return DrainResult::Error;

    for (int attempt = 0; attempt < 8; ++attempt) {
        MFT_OUTPUT_DATA_BUFFER outBuf{};
        outBuf.dwStreamID = 0u;
        if (!outputProvidesSamples_) {
            if (!ensureReusableOutSampleLocked() || !reusableOutSample_ || !reusableOutBuf_) {
                return DrainResult::Error;
            }
            (void)reusableOutBuf_->SetCurrentLength(0u);
            outBuf.pSample = reusableOutSample_.Get();
        }

        DWORD status = 0u;
        const HRESULT hr = mft_->ProcessOutput(0u, 1u, &outBuf, &status);
        if (outBuf.pEvents) outBuf.pEvents->Release();

        if (hr == MF_E_TRANSFORM_STREAM_CHANGE) {
            if (outputProvidesSamples_ && outBuf.pSample) outBuf.pSample->Release();
            ComPtr<IMFMediaType> newType;
            if (SUCCEEDED(mft_->GetOutputAvailableType(0u, 0u, &newType)) && newType) {
                if (SUCCEEDED(mft_->SetOutputType(0u, newType.Get(), 0u))) {
                    extractSequenceHeaderLocked(newType.Get());
                }
            }
            extractSequenceHeaderLocked(nullptr);
            MFT_OUTPUT_STREAM_INFO streamInfo{};
            if (SUCCEEDED(mft_->GetOutputStreamInfo(0u, &streamInfo))) {
                outputProvidesSamples_ =
                    (streamInfo.dwFlags & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES |
                                           MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES)) != 0u;
                if (streamInfo.cbSize > outputBufSize_) {
                    outputBufSize_ = streamInfo.cbSize;
                }
            }
            if (!ensureReusableOutSampleLocked()) {
                return DrainResult::Error;
            }
            continue;
        }

        if (hr == MF_E_TRANSFORM_NEED_MORE_INPUT ||
            (attempt > 0 && hr == E_UNEXPECTED && isAsyncMft_)) {
            if (outputProvidesSamples_ && outBuf.pSample) outBuf.pSample->Release();
            return DrainResult::NeedMoreInput;
        }
        if (FAILED(hr) || !outBuf.pSample) {
            if (outputProvidesSamples_ && outBuf.pSample) outBuf.pSample->Release();
            return DrainResult::Error;
        }

        const bool extracted = extractSampleBytes(outBuf.pSample, outAnnexB, outIsKey);
        if (outputProvidesSamples_) outBuf.pSample->Release();
        return extracted ? DrainResult::Frame : DrainResult::Error;
    }
    return DrainResult::Error;
}

bool EncoderMf::hasFreeSlot() const {
    if (!isAsyncPipeline_) return true;
    const auto state = eventState_;
    if (!state) return false;
    std::lock_guard<std::mutex> lock(state->mu);
    if (state->stopped || state->error) return false;
    if (inflight_.size() >= static_cast<size_t>(maxInflight_)) return false;
    return state->needInputCount > 0u || inflight_.empty();
}

bool EncoderMf::submitAsync(ID3D11Texture2D *nv12Tex,
                            int poolSlot,
                            uint64_t timestampUs,
                            bool forceIdr,
                            const FrameMeta &meta) {
    if (!isAsyncPipeline_ || !nv12Tex || poolSlot < 0) return false;
    const auto state = eventState_;
    if (!state) return false;

    ComPtr<IMFSample> sample;
    if (!createInputSample(nv12Tex, timestampUs, sample)) {
        return false;
    }

    const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(200);
    {
        std::unique_lock<std::mutex> lock(state->mu);
        if (state->stopped || state->error ||
            inflight_.size() >= static_cast<size_t>(maxInflight_)) {
            return false;
        }
        const bool ready = state->cv.wait_until(lock, deadline, [&]() {
            return state->stopped || state->error || state->needInputCount > 0u;
        });
        if (!ready || state->stopped || state->error || state->needInputCount == 0u) {
            return false;
        }
        --state->needInputCount;
    }

    HRESULT submitHr = E_FAIL;
    {
        std::lock_guard<std::mutex> apiLock(apiMu_);
        if (!mft_) return false;
        if (deviceContext_) {
            deviceContext_->Flush();
        }
        if (forceIdr && codecApi_) {
            setU32CodecProp(codecApi_.Get(), CODECAPI_AVEncVideoForceKeyFrame, 1u);
        }
        submitHr = mft_->ProcessInput(0u, sample.Get(), 0u);
    }

    if (FAILED(submitHr)) {
        return false;
    }

    {
        std::lock_guard<std::mutex> lock(state->mu);
        InflightSlot slot{};
        slot.sample = std::move(sample);
        slot.poolSlot = poolSlot;
        slot.meta = meta;
        inflight_.push_back(std::move(slot));
        state->cv.notify_all();
    }
    return true;
}

bool EncoderMf::popEncoded(EncodedFrame &out,
                           int &releasedPoolSlot,
                           FrameMeta &meta,
                           uint32_t timeoutMs) {
    out.annexB.clear();
    out.encodedUs = 0u;
    out.isKey = false;
    releasedPoolSlot = -1;
    meta = {};
    if (!isAsyncPipeline_) return false;

    const auto state = eventState_;
    if (!state) return false;

    const auto deadline =
        std::chrono::steady_clock::now() + std::chrono::milliseconds(timeoutMs);

    for (;;) {
        {
            std::unique_lock<std::mutex> lock(state->mu);
            const bool ready = state->cv.wait_until(lock, deadline, [&]() {
                return state->stopped || state->error ||
                       (!inflight_.empty() && state->haveOutputCount > 0u);
            });
            if (state->stopped) {
                return false;
            }
            if (state->error) {
                if (!inflight_.empty()) {
                    InflightSlot dropped = std::move(inflight_.front());
                    inflight_.pop_front();
                    lock.unlock();
                    // Release input IMFSample before releasing the NV12 pool slot.
                    dropped.sample.Reset();
                    releasedPoolSlot = dropped.poolSlot;
                    meta = dropped.meta;
                }
                return false;
            }
            if (!ready || inflight_.empty() || state->haveOutputCount == 0u) {
                return false;
            }
            --state->haveOutputCount;
        }

        out.annexB.clear();
        out.isKey = false;
        DrainResult drainRes = DrainResult::Error;
        {
            std::lock_guard<std::mutex> apiLock(apiMu_);
            drainRes = drainOneOutputLocked(out.annexB, out.isKey);
        }

        if (drainRes == DrainResult::NeedMoreInput) {
            if (std::chrono::steady_clock::now() >= deadline) {
                return false;
            }
            continue;
        }

        InflightSlot completed{};
        bool hadSlot = false;
        {
            std::lock_guard<std::mutex> lock(state->mu);
            if (!inflight_.empty()) {
                completed = std::move(inflight_.front());
                inflight_.pop_front();
                hadSlot = true;
            }
        }

        // Release input IMFSample ref to the D3D11 NV12 texture BEFORE returning
        // releasedPoolSlot to HostWin / ColorConvertWin::releaseSlot().
        completed.sample.Reset();

        if (drainRes != DrainResult::Frame) {
            if (hadSlot) {
                releasedPoolSlot = completed.poolSlot;
                meta = completed.meta;
            }
            return false;
        }

        ensureKeyframeParamSets(out.annexB, out.isKey);
        out.encodedUs = std::max(nowUS(), completed.meta.submitUs);
        if (hadSlot) {
            releasedPoolSlot = completed.poolSlot;
            meta = completed.meta;
        }
        return true;
    }
}

void EncoderMf::abortAsync() {
    const auto state = eventState_;
    if (!state) return;
    std::lock_guard<std::mutex> lock(state->mu);
    state->stopped = true;
    state->cv.notify_all();
}

bool EncoderMf::encodeAsyncSyncPath(IMFSample *inSample,
                                    bool forceIdr,
                                    std::vector<uint8_t> &outAnnexB,
                                    bool &outIsKey) {
    const auto state = eventState_;
    if (!state || !inSample) return false;

    const auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(500);

    // Phase 1: Wait for METransformNeedInput via BeginGetEvent CV (zero Sleep(1) polling).
    // If an output backlog blocks NeedInput, drain stale output first rather than dropping inSample.
    for (;;) {
        bool drainStaleOutput = false;
        {
            std::unique_lock<std::mutex> lock(state->mu);
            if (!inflight_.empty()) return false;
            const bool ready = state->cv.wait_until(lock, deadline, [&]() {
                return state->stopped || state->error ||
                       state->needInputCount > 0u || state->haveOutputCount > 0u;
            });
            if (!ready || state->stopped || state->error) {
                return false;
            }
            if (state->needInputCount > 0u) {
                --state->needInputCount;
                break;
            }
            if (state->haveOutputCount > 0u) {
                --state->haveOutputCount;
                drainStaleOutput = true;
            }
        }
        if (drainStaleOutput) {
            std::vector<uint8_t> staleBuf;
            bool staleKey = false;
            std::lock_guard<std::mutex> apiLock(apiMu_);
            const DrainResult res = drainOneOutputLocked(staleBuf, staleKey);
            if (res == DrainResult::Error) return false;
        }
    }

    // Phase 2: Flush 3D context and submit current input sample.
    {
        std::lock_guard<std::mutex> apiLock(apiMu_);
        if (!mft_) return false;
        if (deviceContext_) {
            deviceContext_->Flush();
        }
        if (forceIdr && codecApi_) {
            setU32CodecProp(codecApi_.Get(), CODECAPI_AVEncVideoForceKeyFrame, 1u);
        }
        if (FAILED(mft_->ProcessInput(0u, inSample, 0u))) {
            return false;
        }
    }

    // Phase 3: Wait for METransformHaveOutput via CV and drain the encoded frame.
    // Extra METransformNeedInput events from multi-slot HW MFTs accumulate cleanly
    // in state->needInputCount without spinning or dropping frames.
    for (;;) {
        {
            std::unique_lock<std::mutex> lock(state->mu);
            const bool ready = state->cv.wait_until(lock, deadline, [&]() {
                return state->stopped || state->error || state->haveOutputCount > 0u;
            });
            if (!ready || state->stopped || state->error || state->haveOutputCount == 0u) {
                return false;
            }
            --state->haveOutputCount;
        }

        outAnnexB.clear();
        outIsKey = false;
        DrainResult res = DrainResult::Error;
        {
            std::lock_guard<std::mutex> apiLock(apiMu_);
            res = drainOneOutputLocked(outAnnexB, outIsKey);
        }
        if (res == DrainResult::Frame) {
            ensureKeyframeParamSets(outAnnexB, outIsKey);
            return true;
        }
        if (res == DrainResult::Error) {
            return false;
        }
        if (std::chrono::steady_clock::now() >= deadline) {
            return false;
        }
    }
}

bool EncoderMf::encode(ID3D11Texture2D *nv12Tex,
                       uint64_t ptsUs,
                       bool forceIdr,
                       uint32_t targetKbps,
                       std::vector<uint8_t> &outAnnexB,
                       bool &outIsKey) {
    outAnnexB.clear();
    outIsKey = false;
    if (!mft_ || !nv12Tex) return false;

    if (targetKbps >= 500u && targetKbps != currentKbps_) {
        (void)setBitrate(targetKbps);
    }

    ComPtr<IMFSample> sample;
    if (!createInputSample(nv12Tex, ptsUs, sample)) {
        return false;
    }

    if (isAsyncMft_) {
        return encodeAsyncSyncPath(sample.Get(), forceIdr, outAnnexB, outIsKey);
    }

    DrainResult res = DrainResult::Error;
    {
        std::lock_guard<std::mutex> apiLock(apiMu_);
        if (!mft_) return false;
        if (deviceContext_) {
            deviceContext_->Flush();
        }
        if (forceIdr && codecApi_) {
            setU32CodecProp(codecApi_.Get(), CODECAPI_AVEncVideoForceKeyFrame, 1u);
        }
        if (FAILED(mft_->ProcessInput(0u, sample.Get(), 0u))) {
            return false;
        }
        res = drainOneOutputLocked(outAnnexB, outIsKey);
    }
    if (res == DrainResult::Frame) {
        ensureKeyframeParamSets(outAnnexB, outIsKey);
        return true;
    }
    return false;
}

void EncoderMf::close() {
    abortAsync();

    if (eventCb_) {
        eventCb_->detach();
        eventCb_->Release();
        eventCb_ = nullptr;
    }

    {
        std::lock_guard<std::mutex> apiLock(apiMu_);
        if (eventState_) {
            std::lock_guard<std::mutex> stLock(eventState_->mu);
            inflight_.clear();
        } else {
            inflight_.clear();
        }
        reusableOutSample_.Reset();
        reusableOutBuf_.Reset();

        if (mft_) {
            (void)mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0u);
            (void)mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_END_STREAMING, 0u);
        }
        eventGen_.Reset();
        codecApi_.Reset();
        mft_.Reset();
        if (activate_) {
            (void)activate_->ShutdownObject();
            activate_.Reset();
        }
        dxgiManager_.Reset();
        deviceContext_.Reset();
        device_.Reset();
        if (mfStarted_) {
            MFShutdown();
            mfStarted_ = false;
        }
    }

    eventState_.reset();
    isAsyncMft_ = false;
    isAsyncPipeline_ = false;
    maxInflight_ = 1;
    outputProvidesSamples_ = false;
    outputBufSize_ = 0u;
    useCbr_ = false;
    currentKbps_ = 0u;
    paramSets_.clear();
    seqHeaderAnnexB_.clear();
}

std::unique_ptr<IEncoderWin> createEncoderWin(ID3D11Device *device, const EncoderConfig &cfg) {
    if (!device) return nullptr;

    const EncoderPref pref = preferredEncoderFromEnv();
    if (pref == EncoderPref::Nvenc) {
        auto nvenc = std::make_unique<EncoderNvenc>();
        return nvenc->open(device, cfg) ? std::move(nvenc) : nullptr;
    }
    if (pref == EncoderPref::Amf) {
        auto amf = std::make_unique<EncoderAmf>();
        return amf->open(device, cfg) ? std::move(amf) : nullptr;
    }
    if (pref == EncoderPref::Mf) {
        auto mf = std::make_unique<EncoderMf>();
        return mf->open(device, cfg) ? std::move(mf) : nullptr;
    }

    const uint32_t vendorId = cfg.vendorId ? cfg.vendorId : queryDeviceVendorId(device, 0u);

    // NVIDIA (or unknown vendor): NVENC -> Media Foundation fallback.
    if (vendorId == 0u || isNvidiaVendor(vendorId)) {
        auto nvenc = std::make_unique<EncoderNvenc>();
        if (nvenc->open(device, cfg)) {
            return nvenc;
        }
        auto mf = std::make_unique<EncoderMf>();
        if (mf->open(device, cfg)) {
            return mf;
        }
        return nullptr;
    }

    // AMD (0x1002 / 0x1022): native AMF -> Media Foundation fallback.
    if (isAmdVendor(vendorId)) {
        auto amf = std::make_unique<EncoderAmf>();
        if (amf->open(device, cfg)) {
            return amf;
        }
        auto mf = std::make_unique<EncoderMf>();
        if (mf->open(device, cfg)) {
            return mf;
        }
        return nullptr;
    }

    // Intel QSV (0x8086) and other hardware vendors: Media Foundation hardware MFT.
    auto mf = std::make_unique<EncoderMf>();
    if (mf->open(device, cfg)) {
        return mf;
    }
    return nullptr;
}

} // namespace ur::win
