#include "EncoderMf.hpp"
#include "EncoderNvenc.hpp"
#include "TimeWin.hpp"

#include <mferror.h>
#include <algorithm>
#include <cstring>

using Microsoft::WRL::ComPtr;

namespace ur::win {

namespace {

bool extractSampleBytes(IMFSample *sample, std::vector<uint8_t> &outAnnexB, bool &outIsKey) {
    if (!sample) return false;
    UINT32 cleanPoint = 0;
    if (SUCCEEDED(sample->GetUINT32(MFSampleExtension_CleanPoint, &cleanPoint))) {
        outIsKey = (cleanPoint != 0);
    }
    ComPtr<IMFMediaBuffer> buf;
    if (FAILED(sample->ConvertToContiguousBuffer(&buf)) || !buf) return false;
    BYTE *ptr = nullptr;
    DWORD maxLen = 0, curLen = 0;
    if (FAILED(buf->Lock(&ptr, &maxLen, &curLen)) || !ptr) return false;
    if (curLen > 0) {
        outAnnexB.assign(ptr, ptr + curLen);
    }
    buf->Unlock();
    return !outAnnexB.empty();
}

void setU32CodecProp(ICodecAPI *api, const GUID &guid, uint32_t value) {
    if (!api) return;
    VARIANT var{};
    var.vt = VT_UI4;
    var.ulVal = value;
    (void)api->SetValue(&guid, &var);
}

void setBoolCodecProp(ICodecAPI *api, const GUID &guid, bool value) {
    if (!api) return;
    VARIANT var{};
    var.vt = VT_BOOL;
    var.boolVal = value ? VARIANT_TRUE : VARIANT_FALSE;
    (void)api->SetValue(&guid, &var);
}

} // namespace

EncoderMf::~EncoderMf() {
    close();
}

bool EncoderMf::configureTransform(IMFActivate *activate, ID3D11Device *device, const EncoderConfig &cfg) {
    ComPtr<IMFTransform> mft;
    if (FAILED(activate->ActivateObject(IID_PPV_ARGS(&mft))) || !mft) {
        return false;
    }

    auto cleanupActivate = [&]() {
        mft.Reset();
        activate->ShutdownObject();
        return false;
    };

    ComPtr<IMFAttributes> attrs;
    bool isAsync = false;
    if (SUCCEEDED(mft->GetAttributes(&attrs)) && attrs) {
        UINT32 asyncFlag = 0;
        if (SUCCEEDED(attrs->GetUINT32(MF_TRANSFORM_ASYNC, &asyncFlag)) && asyncFlag != 0) {
            if (FAILED(attrs->SetUINT32(MF_TRANSFORM_ASYNC_UNLOCK, TRUE))) {
                return cleanupActivate();
            }
            isAsync = true;
        }
    }

    ComPtr<IMFDXGIDeviceManager> dxgiMgr;
    UINT token = 0;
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

    ComPtr<ICodecAPI> api;
    (void)mft.As(&api);
    if (api) {
        const uint32_t avgBits = static_cast<uint32_t>(std::min<uint64_t>(
            static_cast<uint64_t>(cfg.bitrateKbps) * 1000ULL, 0x7fffffffULL));
        const uint32_t maxBits = static_cast<uint32_t>(std::min<uint64_t>(
            static_cast<uint64_t>(cfg.bitrateKbps) * 1500ULL, 0x7fffffffULL));
        const uint32_t vbvBytes = std::max<uint32_t>(
            static_cast<uint32_t>((static_cast<uint64_t>(maxBits) * 3ULL) / (16ULL * std::max(cfg.fps, 1u))),
            64u * 1024u);

        setBoolCodecProp(api.Get(), CODECAPI_AVLowLatencyMode, true);
        setU32CodecProp(api.Get(), CODECAPI_AVEncCommonRateControlMode, eAVEncCommonRateControlMode_UnconstrainedVBR);
        setU32CodecProp(api.Get(), CODECAPI_AVEncCommonMeanBitRate, avgBits);
        setU32CodecProp(api.Get(), CODECAPI_AVEncCommonMaxBitRate, maxBits);
        setU32CodecProp(api.Get(), CODECAPI_AVEncCommonBufferSize, vbvBytes);
        setU32CodecProp(api.Get(), CODECAPI_AVEncMPVDefaultBPictureCount, 0);
        setU32CodecProp(api.Get(), CODECAPI_AVEncMPVGOPSize, 0x7fffffffu);
        setU32CodecProp(api.Get(), CODECAPI_AVEncCommonQualityVsSpeed, 0);
    }

    // Configure Output Media Type (HEVC Main, BT.709 limited range)
    ComPtr<IMFMediaType> outType;
    if (FAILED(MFCreateMediaType(&outType))) return cleanupActivate();
    outType->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
    outType->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_HEVC);
    outType->SetUINT32(MF_MT_AVG_BITRATE, cfg.bitrateKbps * 1000u);
    outType->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
    outType->SetUINT32(MF_MT_MPEG2_PROFILE, eAVEncH265VProfile_Main_420_8);
    outType->SetUINT32(MF_MT_VIDEO_PRIMARIES, MFVideoPrimaries_BT709);
    outType->SetUINT32(MF_MT_TRANSFER_FUNCTION, MFVideoTransFunc_709);
    outType->SetUINT32(MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT709);
    outType->SetUINT32(MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235);
    MFSetAttributeSize(outType.Get(), MF_MT_FRAME_SIZE, cfg.width, cfg.height);
    MFSetAttributeRatio(outType.Get(), MF_MT_FRAME_RATE, cfg.fps, 1);
    MFSetAttributeRatio(outType.Get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1);

    if (FAILED(mft->SetOutputType(0, outType.Get(), 0))) {
        return cleanupActivate();
    }

    // Configure Input Media Type (NV12, BT.709 limited range)
    ComPtr<IMFMediaType> inType;
    if (FAILED(MFCreateMediaType(&inType))) return cleanupActivate();
    inType->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
    inType->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_NV12);
    inType->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
    inType->SetUINT32(MF_MT_VIDEO_PRIMARIES, MFVideoPrimaries_BT709);
    inType->SetUINT32(MF_MT_TRANSFER_FUNCTION, MFVideoTransFunc_709);
    inType->SetUINT32(MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT709);
    inType->SetUINT32(MF_MT_VIDEO_NOMINAL_RANGE, MFNominalRange_16_235);
    MFSetAttributeSize(inType.Get(), MF_MT_FRAME_SIZE, cfg.width, cfg.height);
    MFSetAttributeRatio(inType.Get(), MF_MT_FRAME_RATE, cfg.fps, 1);
    MFSetAttributeRatio(inType.Get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1);

    if (FAILED(mft->SetInputType(0, inType.Get(), 0))) {
        return cleanupActivate();
    }

    MFT_OUTPUT_STREAM_INFO outInfo{};
    if (FAILED(mft->GetOutputStreamInfo(0, &outInfo))) {
        return cleanupActivate();
    }

    ComPtr<IMFMediaEventGenerator> evGen;
    if (isAsync) {
        if (FAILED(mft.As(&evGen)) || !evGen) {
            return cleanupActivate();
        }
    }

    if (FAILED(mft->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0)) ||
        FAILED(mft->ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0))) {
        return cleanupActivate();
    }

    mft_ = mft;
    codecApi_ = api;
    dxgiManager_ = dxgiMgr;
    dxgiResetToken_ = token;
    eventGen_ = evGen;
    isAsync_ = isAsync;
    pendingInputRequests_ = 0;
    paramSets_.clear();
    seqHeaderAnnexB_.clear();
    outputProvidesSamples_ =
        (outInfo.dwFlags & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES | MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES)) != 0;
    outputBufSize_ = std::max<DWORD>(outInfo.cbSize, 1024u * 1024u);
    extractSequenceHeader(nullptr);
    return true;
}

void EncoderMf::extractSequenceHeader(IMFMediaType *type) {
    ComPtr<IMFMediaType> curType = type;
    if (!curType && mft_) {
        (void)mft_->GetOutputCurrentType(0, &curType);
    }
    if (!curType) return;

    UINT32 blobSize = 0;
    if (FAILED(curType->GetBlobSize(MF_MT_MPEG_SEQUENCE_HEADER, &blobSize)) ||
        blobSize < 5 || blobSize > 16384) {
        return;
    }

    std::vector<uint8_t> blob(blobSize);
    UINT32 copied = 0;
    if (SUCCEEDED(curType->GetBlob(MF_MT_MPEG_SEQUENCE_HEADER, blob.data(), blobSize, &copied)) &&
        copied >= 5) {
        blob.resize(copied);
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
        extractSequenceHeader(nullptr);
    }
    if (!paramSets_.complete()) return;

    static constexpr uint8_t kStartCode[4] = {0, 0, 0, 1};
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
    if (!device || !cfg.hevc || cfg.width < 16 || cfg.height < 16 ||
        (cfg.width & 1u) != 0 || (cfg.height & 1u) != 0 ||
        cfg.fps == 0 || cfg.bitrateKbps < 500) {
        return false;
    }

    if (FAILED(MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET))) {
        return false;
    }
    mfStarted_ = true;

    MFT_REGISTER_TYPE_INFO inInfo{MFMediaType_Video, MFVideoFormat_NV12};
    MFT_REGISTER_TYPE_INFO outInfo{MFMediaType_Video, MFVideoFormat_HEVC};
    IMFActivate **activates = nullptr;
    UINT32 count = 0;

    const UINT32 flags = MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_ASYNCMFT | MFT_ENUM_FLAG_SORTANDFILTER;
    if (FAILED(MFTEnumEx(MFT_CATEGORY_VIDEO_ENCODER, flags, &inInfo, &outInfo, &activates, &count)) ||
        count == 0 || !activates) {
        close();
        return false;
    }

    bool ok = false;
    for (UINT32 i = 0; i < count; ++i) {
        if (!activates[i]) continue;
        if (!ok && configureTransform(activates[i], device, cfg)) {
            ok = true;
        }
        activates[i]->Release();
    }
    CoTaskMemFree(activates);

    if (!ok) {
        close();
        return false;
    }

    device_ = device;
    cfg_ = cfg;
    currentKbps_ = cfg.bitrateKbps;
    return true;
}

bool EncoderMf::setBitrate(uint32_t kbps) {
    if (!mft_ || !codecApi_ || kbps < 500 || kbps > 200000) return false;
    if (kbps == currentKbps_) return true;

    const uint32_t avgBits = static_cast<uint32_t>(std::min<uint64_t>(
        static_cast<uint64_t>(kbps) * 1000ULL, 0x7fffffffULL));
    const uint32_t maxBits = static_cast<uint32_t>(std::min<uint64_t>(
        static_cast<uint64_t>(kbps) * 1500ULL, 0x7fffffffULL));

    VARIANT vAvg{};
    vAvg.vt = VT_UI4;
    vAvg.ulVal = avgBits;
    if (FAILED(codecApi_->SetValue(&CODECAPI_AVEncCommonMeanBitRate, &vAvg))) {
        return false;
    }
    setU32CodecProp(codecApi_.Get(), CODECAPI_AVEncCommonMaxBitRate, maxBits);
    currentKbps_ = kbps;
    return true;
}

bool EncoderMf::drainSyncOutput(std::vector<uint8_t> &outAnnexB, bool &outIsKey) {
    for (int attempt = 0; attempt < 8; ++attempt) {
        MFT_OUTPUT_DATA_BUFFER outBuf{};
        outBuf.dwStreamID = 0;
        ComPtr<IMFSample> allocSample;
        if (!outputProvidesSamples_) {
            if (FAILED(MFCreateSample(&allocSample))) return false;
            ComPtr<IMFMediaBuffer> memBuf;
            if (FAILED(MFCreateMemoryBuffer(outputBufSize_, &memBuf))) return false;
            allocSample->AddBuffer(memBuf.Get());
            outBuf.pSample = allocSample.Get();
        }

        DWORD status = 0;
        const HRESULT hr = mft_->ProcessOutput(0, 1, &outBuf, &status);
        if (outBuf.pEvents) outBuf.pEvents->Release();

        if (hr == MF_E_TRANSFORM_STREAM_CHANGE) {
            if (outputProvidesSamples_ && outBuf.pSample) outBuf.pSample->Release();
            ComPtr<IMFMediaType> newType;
            if (SUCCEEDED(mft_->GetOutputAvailableType(0, 0, &newType)) && newType) {
                if (SUCCEEDED(mft_->SetOutputType(0, newType.Get(), 0))) {
                    extractSequenceHeader(newType.Get());
                }
            }
            extractSequenceHeader(nullptr);
            MFT_OUTPUT_STREAM_INFO streamInfo{};
            if (SUCCEEDED(mft_->GetOutputStreamInfo(0, &streamInfo))) {
                outputProvidesSamples_ =
                    (streamInfo.dwFlags & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES |
                                           MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES)) != 0;
                if (streamInfo.cbSize > outputBufSize_) {
                    outputBufSize_ = streamInfo.cbSize;
                }
            }
            continue;
        }
        if (hr == MF_E_TRANSFORM_NEED_MORE_INPUT) {
            if (outputProvidesSamples_ && outBuf.pSample) outBuf.pSample->Release();
            return false;
        }
        if (FAILED(hr) || !outBuf.pSample) {
            if (outputProvidesSamples_ && outBuf.pSample) outBuf.pSample->Release();
            return false;
        }

        const bool extracted = extractSampleBytes(outBuf.pSample, outAnnexB, outIsKey);
        if (outputProvidesSamples_) outBuf.pSample->Release();
        if (extracted) {
            ensureKeyframeParamSets(outAnnexB, outIsKey);
        }
        return extracted;
    }
    return false;
}

bool EncoderMf::encodeAsync(IMFSample *inSample, std::vector<uint8_t> &outAnnexB, bool &outIsKey) {
    if (!eventGen_ || !mft_ || !inSample) return false;

    bool inputSubmitted = false;
    if (pendingInputRequests_ > 0) {
        --pendingInputRequests_;
        if (FAILED(mft_->ProcessInput(0, inSample, 0))) return false;
        inputSubmitted = true;
    }

    // Never block indefinitely in GetEvent(0): poll with MF_EVENT_FLAG_NO_WAIT
    // in 1ms increments up to a 500ms deadline so ur_close()/captureThread_.join()
    // can never deadlock if a driver MFT stalls.
    const uint64_t deadlineUs = nowUS() + 500000ULL;

    for (uint32_t eventCount = 0; eventCount < 256; ) {
        ComPtr<IMFMediaEvent> ev;
        const HRESULT hr = eventGen_->GetEvent(MF_EVENT_FLAG_NO_WAIT, &ev);
        if (hr == MF_E_NO_EVENTS_AVAILABLE) {
            if (nowUS() >= deadlineUs) return false;
            Sleep(1);
            continue;
        }
        if (FAILED(hr) || !ev) return false;
        ++eventCount;

        MediaEventType type = MEUnknown;
        if (FAILED(ev->GetType(&type))) return false;

        if (type == METransformNeedInput) {
            if (!inputSubmitted) {
                if (FAILED(mft_->ProcessInput(0, inSample, 0))) return false;
                inputSubmitted = true;
            } else {
                // Preserve extra input demand from multi-slot async HW MFTs.
                ++pendingInputRequests_;
            }
        } else if (type == METransformHaveOutput) {
            if (drainSyncOutput(outAnnexB, outIsKey)) {
                return true;
            }
        } else if (type == MEError) {
            return false;
        }

        if (nowUS() >= deadlineUs) return false;
    }
    return false;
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

    if (targetKbps >= 500 && targetKbps != currentKbps_) {
        (void)setBitrate(targetKbps);
    }
    if (forceIdr && codecApi_) {
        setU32CodecProp(codecApi_.Get(), CODECAPI_AVEncVideoForceKeyFrame, 1);
    }

    ComPtr<IMFMediaBuffer> dxgiBuf;
    if (FAILED(MFCreateDXGISurfaceBuffer(__uuidof(ID3D11Texture2D), nv12Tex, 0, FALSE, &dxgiBuf)) || !dxgiBuf) {
        return false;
    }

    ComPtr<IMF2DBuffer> buf2d;
    DWORD len = 0;
    if (SUCCEEDED(dxgiBuf.As(&buf2d)) && buf2d && SUCCEEDED(buf2d->GetContiguousLength(&len))) {
        dxgiBuf->SetCurrentLength(len);
    }

    ComPtr<IMFSample> sample;
    if (FAILED(MFCreateSample(&sample)) || !sample) return false;
    if (FAILED(sample->AddBuffer(dxgiBuf.Get()))) return false;
    sample->SetSampleTime(static_cast<LONGLONG>(ptsUs * 10ULL)); // 100ns units
    sample->SetSampleDuration(static_cast<LONGLONG>(10000000ULL / std::max<uint32_t>(cfg_.fps, 1u)));

    if (isAsync_) {
        return encodeAsync(sample.Get(), outAnnexB, outIsKey);
    }

    if (FAILED(mft_->ProcessInput(0, sample.Get(), 0))) {
        return false;
    }
    return drainSyncOutput(outAnnexB, outIsKey);
}

void EncoderMf::close() {
    if (mft_) {
        (void)mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_END_OF_STREAM, 0);
        (void)mft_->ProcessMessage(MFT_MESSAGE_NOTIFY_END_STREAMING, 0);
    }
    eventGen_.Reset();
    codecApi_.Reset();
    mft_.Reset();
    dxgiManager_.Reset();
    device_.Reset();
    if (mfStarted_) {
        MFShutdown();
        mfStarted_ = false;
    }
    isAsync_ = false;
    outputProvidesSamples_ = false;
    outputBufSize_ = 0;
    pendingInputRequests_ = 0;
    paramSets_.clear();
    seqHeaderAnnexB_.clear();
}

std::unique_ptr<IEncoderWin> createEncoderWin(ID3D11Device *device, const EncoderConfig &cfg) {
    if (!device) return nullptr;

    // Prefer native NVENC on NVIDIA GPUs (vendorId == 0x10DE or unknown).
    if (cfg.vendorId == 0 || cfg.vendorId == 0x10DEu) {
        auto nvenc = std::make_unique<EncoderNvenc>();
        if (nvenc->open(device, cfg)) {
            return nvenc;
        }
    }

    auto mf = std::make_unique<EncoderMf>();
    if (mf->open(device, cfg)) {
        return mf;
    }
    return nullptr;
}

} // namespace ur::win
