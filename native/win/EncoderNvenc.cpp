#include "EncoderNvenc.hpp"
#include "TimeWin.hpp"

#include <algorithm>
#include <chrono>
#include <cstring>

namespace ur::win {

namespace {

using PFN_NvEncodeAPICreateInstance = NVENCSTATUS(NVENCAPI *)(NV_ENCODE_API_FUNCTION_LIST *);
using PFN_NvEncodeAPIGetMaxSupportedVersion = NVENCSTATUS(NVENCAPI *)(uint32_t *);

template <typename FnPtr>
FnPtr loadProc(HMODULE mod, const char *name) noexcept {
    FnPtr fn = nullptr;
    if (!mod || !name) return fn;
    const FARPROC raw = GetProcAddress(mod, name);
    if (raw) {
        static_assert(sizeof(fn) == sizeof(raw));
        std::memcpy(&fn, &raw, sizeof(fn));
    }
    return fn;
}

bool envRequestsCbr() noexcept {
    char buf[32]{};
    const DWORD len = GetEnvironmentVariableA("UR_WIN_RC", buf, static_cast<DWORD>(sizeof(buf)));
    return len > 0 && len < sizeof(buf) && _stricmp(buf, "cbr") == 0;
}

NV_ENC_SEI_PAYLOAD *hdr10IdrSeiPayloads() noexcept {
    static auto mdcv = hdr10::buildMdcvSeiPayload();
    static auto cll = hdr10::buildCllSeiPayload();
    static NV_ENC_SEI_PAYLOAD payloads[2] = {
        {static_cast<uint32_t>(mdcv.size()), hdr10::kSeiTypeMdcv, mdcv.data()},
        {static_cast<uint32_t>(cll.size()), hdr10::kSeiTypeCll, cll.data()},
    };
    return payloads;
}

} // namespace

EncoderNvenc::~EncoderNvenc() {
    close();
}

void EncoderNvenc::applyRateControlLocked(uint32_t kbps) {
    const uint64_t avgBits = static_cast<uint64_t>(kbps) * 1000ULL;
    const uint64_t maxBits = static_cast<uint64_t>(kbps) * 1500ULL;
    const uint32_t avgClamped = static_cast<uint32_t>(std::min<uint64_t>(avgBits, 0x7fffffffULL));
    const uint32_t maxClamped = static_cast<uint32_t>(std::min<uint64_t>(maxBits, 0x7fffffffULL));
    const uint32_t fps = std::max<uint32_t>(cfg_.fps, 1u);

    // Tighten VBV to 1.25 * avgBits / fps (~130 KB @ 4K120 100M, ~156 KB @ 4K60 60M)
    // to curb IDR/motion spikes that exceed ByteCredit or stall Wi-Fi while leaving
    // a safe 128 Kbit floor for low-bitrate fallback profiles.
    const uint32_t vbvBits = std::max<uint32_t>(
        static_cast<uint32_t>((static_cast<uint64_t>(avgClamped) * 5ULL) / (4ULL * fps)),
        128u * 1024u);

    auto &rc = encConfig_.rcParams;
    if (useCbr_) {
        rc.rateControlMode = NV_ENC_PARAMS_RC_CBR;
        rc.averageBitRate = avgClamped;
        rc.maxBitRate = avgClamped;
    } else {
        rc.rateControlMode = NV_ENC_PARAMS_RC_VBR;
        rc.averageBitRate = avgClamped;
        rc.maxBitRate = maxClamped;
    }
    rc.vbvBufferSize = vbvBits;
    rc.vbvInitialDelay = vbvBits;
    rc.multiPass = NV_ENC_MULTI_PASS_DISABLED;
    rc.zeroReorderDelay = 1;
    rc.enableLookahead = 0;
    rc.lookaheadDepth = 0;
    rc.enableAQ = 0;
    rc.enableTemporalAQ = 0;
    rc.enableNonRefP = 0;
    rc.strictGOPTarget = 0;
    rc.lowDelayKeyFrameScale = 1;
    rc.targetQuality = 0;
    encConfig_.encodeCodecConfig.hevcConfig.enableFillerDataInsertion = 0;
}

bool EncoderNvenc::open(ID3D11Device *device, const EncoderConfig &cfg) {
    close();
    if (!device || !cfg.hevc || cfg.width < 16 || cfg.height < 16 ||
        (cfg.width & 1u) != 0 || (cfg.height & 1u) != 0 ||
        cfg.fps == 0 || cfg.bitrateKbps < 500) {
        return false;
    }

    module_ = LoadLibraryW(L"nvEncodeAPI64.dll");
    if (!module_) return false;

    auto *getMaxVer = loadProc<PFN_NvEncodeAPIGetMaxSupportedVersion>(
        module_, "NvEncodeAPIGetMaxSupportedVersion");
    auto *createInst = loadProc<PFN_NvEncodeAPICreateInstance>(
        module_, "NvEncodeAPICreateInstance");
    if (!getMaxVer || !createInst) {
        close();
        return false;
    }

    uint32_t maxVer = 0;
    const uint32_t requiredVer = (NVENCAPI_MAJOR_VERSION << 4) | NVENCAPI_MINOR_VERSION;
    if (getMaxVer(&maxVer) != NV_ENC_SUCCESS || maxVer < requiredVer) {
        close();
        return false;
    }

    std::memset(&fn_, 0, sizeof(fn_));
    fn_.version = NV_ENCODE_API_FUNCTION_LIST_VER;
    if (createInst(&fn_) != NV_ENC_SUCCESS || !fn_.nvEncOpenEncodeSessionEx ||
        !fn_.nvEncGetEncodePresetConfigEx || !fn_.nvEncInitializeEncoder ||
        !fn_.nvEncRegisterResource || !fn_.nvEncUnregisterResource ||
        !fn_.nvEncMapInputResource || !fn_.nvEncUnmapInputResource ||
        !fn_.nvEncCreateBitstreamBuffer || !fn_.nvEncDestroyBitstreamBuffer ||
        !fn_.nvEncEncodePicture || !fn_.nvEncLockBitstream ||
        !fn_.nvEncUnlockBitstream || !fn_.nvEncDestroyEncoder) {
        close();
        return false;
    }

    device_ = device;
    cfg_ = cfg;
    currentKbps_ = cfg.bitrateKbps;
    useCbr_ = envRequestsCbr();

    NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS openParams{};
    openParams.version = NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS_VER;
    openParams.deviceType = NV_ENC_DEVICE_TYPE_DIRECTX;
    openParams.device = device_.Get();
    openParams.apiVersion = NVENCAPI_VERSION;

    if (fn_.nvEncOpenEncodeSessionEx(&openParams, &encoder_) != NV_ENC_SUCCESS || !encoder_) {
        encoder_ = nullptr;
        close();
        return false;
    }

    auto queryCap = [&](NV_ENC_CAPS cap) -> int {
        if (!fn_.nvEncGetEncodeCaps) return 0;
        NV_ENC_CAPS_PARAM capsParam{};
        capsParam.version = NV_ENC_CAPS_PARAM_VER;
        capsParam.capsToQuery = cap;
        int val = 0;
        if (fn_.nvEncGetEncodeCaps(encoder_, NV_ENC_CODEC_HEVC_GUID, &capsParam, &val) != NV_ENC_SUCCESS) {
            return 0;
        }
        return val;
    };

    if (cfg_.hdr10 && queryCap(NV_ENC_CAPS_SUPPORT_10BIT_ENCODE) <= 0) {
        close();
        return false;
    }

    bool useAsync = false;
    if (cfg.asyncSlots > 0 &&
        fn_.nvEncGetEncodeCaps &&
        fn_.nvEncRegisterAsyncEvent &&
        fn_.nvEncUnregisterAsyncEvent) {
        useAsync = queryCap(NV_ENC_CAPS_ASYNC_ENCODE_SUPPORT) > 0;
    }

    NV_ENC_PRESET_CONFIG presetCfg{};
    presetCfg.version = NV_ENC_PRESET_CONFIG_VER;
    presetCfg.presetCfg.version = NV_ENC_CONFIG_VER;
    if (fn_.nvEncGetEncodePresetConfigEx(
            encoder_,
            NV_ENC_CODEC_HEVC_GUID,
            NV_ENC_PRESET_P1_GUID,
            NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY,
            &presetCfg) != NV_ENC_SUCCESS) {
        close();
        return false;
    }

    encConfig_ = presetCfg.presetCfg;
    encConfig_.version = NV_ENC_CONFIG_VER;
    encConfig_.profileGUID = cfg_.hdr10 ? NV_ENC_HEVC_PROFILE_MAIN10_GUID : NV_ENC_HEVC_PROFILE_MAIN_GUID;
    encConfig_.gopLength = NVENC_INFINITE_GOPLENGTH;
    encConfig_.frameIntervalP = 1; // IPP, zero B-frames
    encConfig_.frameFieldMode = NV_ENC_PARAMS_FRAME_FIELD_MODE_FRAME;

    auto &hevc = encConfig_.encodeCodecConfig.hevcConfig;
    hevc.level = NV_ENC_LEVEL_AUTOSELECT;
    // Level 5.1 Main Tier caps at 40 Mbps (with VBR maxBitRate at 1.5x); promote to High Tier
    // for >35 Mbps or >60 fps (mid/high-range 4K60 and 4K120 100-150 Mbps).
    hevc.tier = (cfg_.bitrateKbps > 35000u || cfg_.fps > 60u) ? NV_ENC_TIER_HEVC_HIGH : NV_ENC_TIER_HEVC_MAIN;
    hevc.chromaFormatIDC = 1;
    hevc.pixelBitDepthMinus8 = cfg_.hdr10 ? 2u : 0u;
    hevc.idrPeriod = NVENC_INFINITE_GOPLENGTH;
    hevc.repeatSPSPPS = 1;
    hevc.disableSPSPPS = 0;
    hevc.outputAUD = 0;
    hevc.outputBufferingPeriodSEI = 0;
    hevc.outputPictureTimingSEI = 0;
    hevc.enableIntraRefresh = 0;
    hevc.enableFillerDataInsertion = 0;
    hevc.sliceMode = 0;
    hevc.sliceModeData = 0;
    hevc.maxNumRefFramesInDPB = 1;
    if (queryCap(NV_ENC_CAPS_SUPPORT_MULTIPLE_REF_FRAMES) > 0) {
        hevc.numRefL0 = NV_ENC_NUM_REF_FRAMES_1;
    }

    // Signal BT.709 (SDR) or BT.2020 NCL + ST.2084 PQ (HDR10) limited range.
    auto &vui = hevc.hevcVUIParameters;
    vui.videoSignalTypePresentFlag = 1;
    vui.videoFormat = NV_ENC_VUI_VIDEO_FORMAT_UNSPECIFIED;
    vui.videoFullRangeFlag = 0;
    vui.colourDescriptionPresentFlag = 1;
    if (cfg_.hdr10) {
        vui.colourPrimaries = NV_ENC_VUI_COLOR_PRIMARIES_BT2020;
        vui.transferCharacteristics = NV_ENC_VUI_TRANSFER_CHARACTERISTIC_SMPTE2084;
        vui.colourMatrix = NV_ENC_VUI_MATRIX_COEFFS_BT2020_NCL;
    } else {
        vui.colourPrimaries = NV_ENC_VUI_COLOR_PRIMARIES_BT709;
        vui.transferCharacteristics = NV_ENC_VUI_TRANSFER_CHARACTERISTIC_BT709;
        vui.colourMatrix = NV_ENC_VUI_MATRIX_COEFFS_BT709;
    }

    applyRateControlLocked(currentKbps_);

    std::memset(&initParams_, 0, sizeof(initParams_));
    initParams_.version = NV_ENC_INITIALIZE_PARAMS_VER;
    initParams_.encodeGUID = NV_ENC_CODEC_HEVC_GUID;
    initParams_.presetGUID = NV_ENC_PRESET_P1_GUID;
    initParams_.tuningInfo = NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY;
    initParams_.encodeWidth = cfg_.width;
    initParams_.encodeHeight = cfg_.height;
    initParams_.darWidth = cfg_.width;
    initParams_.darHeight = cfg_.height;
    initParams_.frameRateNum = cfg_.fps;
    initParams_.frameRateDen = 1;
    initParams_.enableEncodeAsync = useAsync ? 1u : 0u;
    initParams_.enablePTD = 1;
    initParams_.enableWeightedPrediction = 0;
    initParams_.encodeConfig = &encConfig_;
    initParams_.maxEncodeWidth = cfg_.width;
    initParams_.maxEncodeHeight = cfg_.height;

    if (fn_.nvEncInitializeEncoder(encoder_, &initParams_) != NV_ENC_SUCCESS) {
        if (useAsync) {
            // Automatic fallback to synchronous NVENC if driver rejects async init.
            useAsync = false;
            initParams_.enableEncodeAsync = 0;
            if (fn_.nvEncInitializeEncoder(encoder_, &initParams_) != NV_ENC_SUCCESS) {
                close();
                return false;
            }
        } else {
            close();
            return false;
        }
    }

    if (useAsync) {
        const int numSlots = std::clamp(cfg.asyncSlots, 1, 4);
        abortEvent_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);
        if (!abortEvent_) {
            close();
            return false;
        }

        slots_.resize(static_cast<size_t>(numSlots));
        for (auto &slot : slots_) {
            NV_ENC_CREATE_BITSTREAM_BUFFER createBs{};
            createBs.version = NV_ENC_CREATE_BITSTREAM_BUFFER_VER;
            if (fn_.nvEncCreateBitstreamBuffer(encoder_, &createBs) != NV_ENC_SUCCESS ||
                !createBs.bitstreamBuffer) {
                close();
                return false;
            }
            slot.bitstreamBuf = createBs.bitstreamBuffer;

            slot.event = CreateEventW(nullptr, FALSE, FALSE, nullptr);
            if (!slot.event) {
                close();
                return false;
            }

            NV_ENC_EVENT_PARAMS evParams{};
            evParams.version = NV_ENC_EVENT_PARAMS_VER;
            evParams.completionEvent = slot.event;
            if (fn_.nvEncRegisterAsyncEvent(encoder_, &evParams) != NV_ENC_SUCCESS) {
                close();
                return false;
            }
            slot.eventRegistered = true;
        }

        isAsync_ = true;
        maxInflight_ = numSlots;
        head_ = 0;
        tail_ = 0;
        inflight_ = 0;
        aborted_ = false;
    } else {
        NV_ENC_CREATE_BITSTREAM_BUFFER createBs{};
        createBs.version = NV_ENC_CREATE_BITSTREAM_BUFFER_VER;
        if (fn_.nvEncCreateBitstreamBuffer(encoder_, &createBs) != NV_ENC_SUCCESS ||
            !createBs.bitstreamBuffer) {
            close();
            return false;
        }
        bitstreamBuf_ = createBs.bitstreamBuffer;
        isAsync_ = false;
        maxInflight_ = 1;
    }

    frameIdx_ = 0;
    return true;
}

NV_ENC_REGISTERED_PTR EncoderNvenc::getOrRegisterTextureLocked(ID3D11Texture2D *tex) {
    if (!tex || !encoder_) return nullptr;
    if (auto it = registered_.find(tex); it != registered_.end()) {
        return it->second;
    }

    NV_ENC_REGISTER_RESOURCE reg{};
    reg.version = NV_ENC_REGISTER_RESOURCE_VER;
    reg.resourceType = NV_ENC_INPUT_RESOURCE_TYPE_DIRECTX;
    reg.width = cfg_.width;
    reg.height = cfg_.height;
    reg.pitch = 0;
    reg.subResourceIndex = 0;
    reg.resourceToRegister = tex;
    reg.bufferFormat = cfg_.hdr10 ? NV_ENC_BUFFER_FORMAT_YUV420_10BIT : NV_ENC_BUFFER_FORMAT_NV12;
    reg.bufferUsage = NV_ENC_INPUT_IMAGE;

    if (fn_.nvEncRegisterResource(encoder_, &reg) != NV_ENC_SUCCESS || !reg.registeredResource) {
        return nullptr;
    }
    registered_.emplace(tex, reg.registeredResource);
    return reg.registeredResource;
}

bool EncoderNvenc::setBitrateLocked(uint32_t kbps) {
    if (!encoder_ || !fn_.nvEncReconfigureEncoder || kbps < 500 || kbps > 200000) {
        return false;
    }
    if (kbps == currentKbps_) return true;

    const uint32_t prevKbps = currentKbps_;
    applyRateControlLocked(kbps);

    NV_ENC_RECONFIGURE_PARAMS reconf{};
    reconf.version = NV_ENC_RECONFIGURE_PARAMS_VER;
    reconf.reInitEncodeParams = initParams_;
    reconf.reInitEncodeParams.encodeConfig = &encConfig_;
    reconf.resetEncoder = 0;
    reconf.forceIDR = 0;

    if (fn_.nvEncReconfigureEncoder(encoder_, &reconf) != NV_ENC_SUCCESS) {
        applyRateControlLocked(prevKbps);
        return false;
    }
    currentKbps_ = kbps;
    return true;
}

bool EncoderNvenc::setBitrate(uint32_t kbps) {
    std::lock_guard<std::mutex> apiLock(nvencApiMu_);
    return setBitrateLocked(kbps);
}

bool EncoderNvenc::hasFreeSlot() const {
    if (!isAsync_) return true;
    std::lock_guard<std::mutex> lock(queueMu_);
    return !aborted_ && inflight_ < slots_.size();
}

bool EncoderNvenc::submitAsync(ID3D11Texture2D *nv12Tex,
                               int poolSlot,
                               uint64_t timestampUs,
                               bool forceIdr,
                               const FrameMeta &meta) {
    if (!isAsync_ || !nv12Tex || poolSlot < 0) return false;

    size_t slotIdx = 0;
    HANDLE compEvent = nullptr;
    NV_ENC_OUTPUT_PTR outBs = nullptr;
    {
        std::lock_guard<std::mutex> lock(queueMu_);
        if (aborted_ || inflight_ >= slots_.size()) {
            return false;
        }
        slotIdx = tail_;
        compEvent = slots_[slotIdx].event;
        outBs = slots_[slotIdx].bitstreamBuf;
    }

    if (!compEvent || !outBs) return false;
    ResetEvent(compEvent);

    NV_ENC_INPUT_PTR mappedResource = nullptr;
    {
        std::lock_guard<std::mutex> apiLock(nvencApiMu_);
        if (!encoder_) return false;

        NV_ENC_REGISTERED_PTR regHandle = getOrRegisterTextureLocked(nv12Tex);
        if (!regHandle) return false;

        NV_ENC_MAP_INPUT_RESOURCE mapRes{};
        mapRes.version = NV_ENC_MAP_INPUT_RESOURCE_VER;
        mapRes.registeredResource = regHandle;
        if (fn_.nvEncMapInputResource(encoder_, &mapRes) != NV_ENC_SUCCESS || !mapRes.mappedResource) {
            return false;
        }

        NV_ENC_PIC_PARAMS pic{};
        pic.version = NV_ENC_PIC_PARAMS_VER;
        pic.inputWidth = cfg_.width;
        pic.inputHeight = cfg_.height;
        pic.inputPitch = cfg_.width;
        pic.inputBuffer = mapRes.mappedResource;
        pic.outputBitstream = outBs;
        pic.completionEvent = compEvent;
        pic.bufferFmt = mapRes.mappedBufferFmt;
        pic.pictureStruct = NV_ENC_PIC_STRUCT_FRAME;
        pic.frameIdx = frameIdx_++;
        pic.inputTimeStamp = timestampUs;
        pic.inputDuration = 1000000ULL / std::max<uint32_t>(cfg_.fps, 1u);
        const bool emitIdr = forceIdr || (pic.frameIdx == 0u);
        if (forceIdr) {
            pic.encodePicFlags = NV_ENC_PIC_FLAG_FORCEIDR | NV_ENC_PIC_FLAG_OUTPUT_SPSPPS;
        }
        if (cfg_.hdr10 && emitIdr) {
            pic.codecPicParams.hevcPicParams.seiPayloadArrayCnt = 2u;
            pic.codecPicParams.hevcPicParams.seiPayloadArray = hdr10IdrSeiPayloads();
        }

        const NVENCSTATUS encStatus = fn_.nvEncEncodePicture(encoder_, &pic);
        if (encStatus != NV_ENC_SUCCESS) {
            fn_.nvEncUnmapInputResource(encoder_, mapRes.mappedResource);
            return false;
        }
        mappedResource = mapRes.mappedResource;
    }

    {
        std::lock_guard<std::mutex> lock(queueMu_);
        AsyncSlot &slot = slots_[slotIdx];
        slot.mappedRes = mappedResource;
        slot.poolSlot = poolSlot;
        slot.meta = meta;
        tail_ = (tail_ + 1u) % slots_.size();
        ++inflight_;
    }
    queueCv_.notify_one();
    return true;
}

EncodeOutput EncoderNvenc::popEncoded(EncodedFrame &out,
                                      int &releasedPoolSlot,
                                      FrameMeta &meta,
                                      uint32_t timeoutMs) {
    out.annexB.clear();
    out.encodedUs = 0;
    out.isKey = false;
    releasedPoolSlot = -1;
    meta = {};
    if (!isAsync_) return EncodeOutput::Fatal;

    size_t slotIdx = 0;
    HANDLE compEvent = nullptr;
    HANDLE abortEvt = nullptr;
    NV_ENC_OUTPUT_PTR outBs = nullptr;
    NV_ENC_INPUT_PTR mappedRes = nullptr;
    int slotPoolIdx = -1;
    FrameMeta slotMeta{};

    {
        std::unique_lock<std::mutex> lock(queueMu_);
        if (inflight_ == 0) {
            if (aborted_) return EncodeOutput::Stopped;
            const bool ready = queueCv_.wait_for(
                lock, std::chrono::milliseconds(timeoutMs),
                [&]() { return aborted_ || inflight_ > 0; });
            if (!ready || inflight_ == 0) {
                return aborted_ ? EncodeOutput::Stopped : EncodeOutput::Timeout;
            }
        }
        if (aborted_) return EncodeOutput::Stopped;

        slotIdx = head_;
        const AsyncSlot &slot = slots_[slotIdx];
        compEvent = slot.event;
        abortEvt = abortEvent_;
        outBs = slot.bitstreamBuf;
        mappedRes = slot.mappedRes;
        slotPoolIdx = slot.poolSlot;
        slotMeta = slot.meta;
    }

    if (!compEvent || !abortEvt || !outBs) return EncodeOutput::Fatal;

    // Wait on NVENC hardware completion WITHOUT holding nvencApiMu_ or queueMu_
    // so captureThread_ can overlap next-frame submit and setBitrate freely.
    HANDLE waitHandles[2] = {abortEvt, compEvent};
    const DWORD waitRes = WaitForMultipleObjects(2u, waitHandles, FALSE, timeoutMs);
    if (waitRes != WAIT_OBJECT_0 + 1u) {
        // Keep the slot pinned until completion or close().
        if (waitRes == WAIT_TIMEOUT) return EncodeOutput::Timeout;
        if (waitRes == WAIT_OBJECT_0) return EncodeOutput::Stopped;
        return EncodeOutput::Fatal;
    }

    bool ok = false;
    {
        std::lock_guard<std::mutex> apiLock(nvencApiMu_);
        if (encoder_) {
            NV_ENC_LOCK_BITSTREAM lock{};
            lock.version = NV_ENC_LOCK_BITSTREAM_VER;
            lock.outputBitstream = outBs;
            lock.doNotWait = 0;

            if (fn_.nvEncLockBitstream(encoder_, &lock) == NV_ENC_SUCCESS) {
                const uint64_t doneUs = std::max(nowUS(), slotMeta.submitUs);
                if (lock.bitstreamBufferPtr && lock.bitstreamSizeInBytes > 0) {
                    const auto *src = static_cast<const uint8_t *>(lock.bitstreamBufferPtr);
                    out.annexB.assign(src, src + lock.bitstreamSizeInBytes);
                    out.encodedUs = doneUs;
                    out.isKey = (lock.pictureType == NV_ENC_PIC_TYPE_IDR ||
                                 lock.pictureType == NV_ENC_PIC_TYPE_I);
                    ok = true;
                }
                fn_.nvEncUnlockBitstream(encoder_, outBs);
            }
            if (mappedRes) {
                fn_.nvEncUnmapInputResource(encoder_, mappedRes);
            }
        }
    }

    {
        std::lock_guard<std::mutex> lock(queueMu_);
        AsyncSlot &slot = slots_[slotIdx];
        slot.mappedRes = nullptr;
        slot.poolSlot = -1;
        slot.meta = {};
        head_ = (head_ + 1u) % slots_.size();
        if (inflight_ > 0) --inflight_;
    }

    releasedPoolSlot = slotPoolIdx;
    meta = slotMeta;
    return ok ? EncodeOutput::Frame : EncodeOutput::Dropped;
}

void EncoderNvenc::abortAsync() {
    HANDLE evt = nullptr;
    {
        std::lock_guard<std::mutex> lock(queueMu_);
        aborted_ = true;
        evt = abortEvent_;
    }
    if (evt) {
        SetEvent(evt);
    }
    queueCv_.notify_all();
}

bool EncoderNvenc::encode(ID3D11Texture2D *nv12Tex,
                          uint64_t ptsUs,
                          bool forceIdr,
                          uint32_t targetKbps,
                          std::vector<uint8_t> &outAnnexB,
                          bool &outIsKey) {
    outAnnexB.clear();
    outIsKey = false;
    if (!nv12Tex) return false;

    NV_ENC_OUTPUT_PTR outBs = nullptr;
    HANDLE compEvent = nullptr;
    if (isAsync_) {
        std::lock_guard<std::mutex> lock(queueMu_);
        if (aborted_ || inflight_ > 0 || slots_.empty()) return false;
        outBs = slots_[0].bitstreamBuf;
        compEvent = slots_[0].event;
        if (!outBs || !compEvent) return false;
        ResetEvent(compEvent);
    } else {
        outBs = bitstreamBuf_;
        if (!outBs) return false;
    }

    std::lock_guard<std::mutex> apiLock(nvencApiMu_);
    if (!encoder_) return false;

    if (targetKbps >= 500 && targetKbps != currentKbps_) {
        (void)setBitrateLocked(targetKbps);
    }

    NV_ENC_REGISTERED_PTR regHandle = getOrRegisterTextureLocked(nv12Tex);
    if (!regHandle) return false;

    NV_ENC_MAP_INPUT_RESOURCE mapRes{};
    mapRes.version = NV_ENC_MAP_INPUT_RESOURCE_VER;
    mapRes.registeredResource = regHandle;
    if (fn_.nvEncMapInputResource(encoder_, &mapRes) != NV_ENC_SUCCESS || !mapRes.mappedResource) {
        return false;
    }

    NV_ENC_PIC_PARAMS pic{};
    pic.version = NV_ENC_PIC_PARAMS_VER;
    pic.inputWidth = cfg_.width;
    pic.inputHeight = cfg_.height;
    pic.inputPitch = cfg_.width;
    pic.inputBuffer = mapRes.mappedResource;
    pic.outputBitstream = outBs;
    pic.completionEvent = compEvent;
    pic.bufferFmt = mapRes.mappedBufferFmt;
    pic.pictureStruct = NV_ENC_PIC_STRUCT_FRAME;
    pic.frameIdx = frameIdx_++;
    pic.inputTimeStamp = ptsUs;
    pic.inputDuration = 1000000ULL / std::max<uint32_t>(cfg_.fps, 1u);
    const bool emitIdr = forceIdr || (pic.frameIdx == 0u);
    if (forceIdr) {
        pic.encodePicFlags = NV_ENC_PIC_FLAG_FORCEIDR | NV_ENC_PIC_FLAG_OUTPUT_SPSPPS;
    }
    if (cfg_.hdr10 && emitIdr) {
        pic.codecPicParams.hevcPicParams.seiPayloadArrayCnt = 2u;
        pic.codecPicParams.hevcPicParams.seiPayloadArray = hdr10IdrSeiPayloads();
    }

    const NVENCSTATUS encStatus = fn_.nvEncEncodePicture(encoder_, &pic);
    if (encStatus != NV_ENC_SUCCESS) {
        fn_.nvEncUnmapInputResource(encoder_, mapRes.mappedResource);
        return false;
    }

    if (compEvent) {
        if (WaitForSingleObject(compEvent, 2000u) != WAIT_OBJECT_0) {
            fn_.nvEncUnmapInputResource(encoder_, mapRes.mappedResource);
            return false;
        }
    }

    NV_ENC_LOCK_BITSTREAM lock{};
    lock.version = NV_ENC_LOCK_BITSTREAM_VER;
    lock.outputBitstream = outBs;
    lock.doNotWait = 0;

    if (fn_.nvEncLockBitstream(encoder_, &lock) != NV_ENC_SUCCESS) {
        fn_.nvEncUnmapInputResource(encoder_, mapRes.mappedResource);
        return false;
    }

    bool ok = false;
    if (lock.bitstreamBufferPtr && lock.bitstreamSizeInBytes > 0) {
        const auto *src = static_cast<const uint8_t *>(lock.bitstreamBufferPtr);
        outAnnexB.assign(src, src + lock.bitstreamSizeInBytes);
        outIsKey = (lock.pictureType == NV_ENC_PIC_TYPE_IDR || lock.pictureType == NV_ENC_PIC_TYPE_I);
        ok = true;
    }

    fn_.nvEncUnlockBitstream(encoder_, outBs);
    fn_.nvEncUnmapInputResource(encoder_, mapRes.mappedResource);
    return ok;
}

void EncoderNvenc::close() {
    abortAsync();

    std::lock_guard<std::mutex> apiLock(nvencApiMu_);
    size_t startHead = 0;
    {
        std::lock_guard<std::mutex> lock(queueMu_);
        startHead = head_;
    }
    if (encoder_) {
        // Drain any still-in-flight async slots in FIFO order before unregistering
        // resources/events so the NVIDIA driver tears down cleanly with zero leaks.
        for (size_t i = 0; i < slots_.size(); ++i) {
            const size_t idx = (startHead + i) % slots_.size();
            AsyncSlot &slot = slots_[idx];
            if (slot.mappedRes) {
                if (slot.event && WaitForSingleObject(slot.event, 200u) == WAIT_OBJECT_0 &&
                    slot.bitstreamBuf && fn_.nvEncLockBitstream && fn_.nvEncUnlockBitstream) {
                    NV_ENC_LOCK_BITSTREAM lock{};
                    lock.version = NV_ENC_LOCK_BITSTREAM_VER;
                    lock.outputBitstream = slot.bitstreamBuf;
                    lock.doNotWait = 0;
                    if (fn_.nvEncLockBitstream(encoder_, &lock) == NV_ENC_SUCCESS) {
                        fn_.nvEncUnlockBitstream(encoder_, slot.bitstreamBuf);
                    }
                }
                if (fn_.nvEncUnmapInputResource) {
                    fn_.nvEncUnmapInputResource(encoder_, slot.mappedRes);
                }
                slot.mappedRes = nullptr;
                slot.poolSlot = -1;
            }
        }

        for (auto &[tex, reg] : registered_) {
            (void)tex;
            if (reg && fn_.nvEncUnregisterResource) {
                fn_.nvEncUnregisterResource(encoder_, reg);
            }
        }
        registered_.clear();

        for (auto &slot : slots_) {
            if (slot.eventRegistered && slot.event && fn_.nvEncUnregisterAsyncEvent) {
                NV_ENC_EVENT_PARAMS evParams{};
                evParams.version = NV_ENC_EVENT_PARAMS_VER;
                evParams.completionEvent = slot.event;
                fn_.nvEncUnregisterAsyncEvent(encoder_, &evParams);
                slot.eventRegistered = false;
            }
            if (slot.bitstreamBuf && fn_.nvEncDestroyBitstreamBuffer) {
                fn_.nvEncDestroyBitstreamBuffer(encoder_, slot.bitstreamBuf);
                slot.bitstreamBuf = nullptr;
            }
            if (slot.event) {
                CloseHandle(slot.event);
                slot.event = nullptr;
            }
        }

        if (bitstreamBuf_ && fn_.nvEncDestroyBitstreamBuffer) {
            fn_.nvEncDestroyBitstreamBuffer(encoder_, bitstreamBuf_);
        }
        bitstreamBuf_ = nullptr;

        if (fn_.nvEncDestroyEncoder) {
            fn_.nvEncDestroyEncoder(encoder_);
        }
        encoder_ = nullptr;
    } else {
        registered_.clear();
        bitstreamBuf_ = nullptr;
        for (auto &slot : slots_) {
            if (slot.event) {
                CloseHandle(slot.event);
                slot.event = nullptr;
            }
            slot.bitstreamBuf = nullptr;
            slot.eventRegistered = false;
            slot.mappedRes = nullptr;
            slot.poolSlot = -1;
        }
    }

    {
        std::lock_guard<std::mutex> lock(queueMu_);
        slots_.clear();
        head_ = 0;
        tail_ = 0;
        inflight_ = 0;
        aborted_ = false;
        if (abortEvent_) {
            CloseHandle(abortEvent_);
            abortEvent_ = nullptr;
        }
    }

    isAsync_ = false;
    maxInflight_ = 1;
    useCbr_ = false;
    currentKbps_ = 0;
    frameIdx_ = 0;
    device_.Reset();
    std::memset(&fn_, 0, sizeof(fn_));
    if (module_) {
        FreeLibrary(module_);
        module_ = nullptr;
    }
}

} // namespace ur::win
