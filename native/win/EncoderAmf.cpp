#include "EncoderAmf.hpp"
#include "TimeWin.hpp"

#include <algorithm>
#include <chrono>
#include <cstring>

#ifndef LOAD_LIBRARY_SEARCH_SYSTEM32
#define LOAD_LIBRARY_SEARCH_SYSTEM32 0x00000800u
#endif

namespace ur::win {

namespace {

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

bool asciiIEquals(const char *a, const char *b) noexcept {
    if (!a || !b) return false;
    while (*a && *b) {
        char ca = *a++;
        char cb = *b++;
        if (ca >= 'A' && ca <= 'Z') ca = static_cast<char>(ca - 'A' + 'a');
        if (cb >= 'A' && cb <= 'Z') cb = static_cast<char>(cb - 'A' + 'a');
        if (ca != cb) return false;
    }
    return *a == '\0' && *b == '\0';
}

bool envRequestsCbr() noexcept {
    char buf[32]{};
    const DWORD len = GetEnvironmentVariableA("UR_WIN_RC", buf, static_cast<DWORD>(sizeof(buf)));
    return len > 0 && len < sizeof(buf) && asciiIEquals(buf, "cbr");
}

bool envDisablesAsync() noexcept {
    char buf[32]{};
    const DWORD len = GetEnvironmentVariableA("UR_WIN_ENC_ASYNC", buf, static_cast<DWORD>(sizeof(buf)));
    if (len == 0u || len >= sizeof(buf)) return false;
    return asciiIEquals(buf, "0") || asciiIEquals(buf, "false") ||
           asciiIEquals(buf, "off") || asciiIEquals(buf, "no");
}

constexpr amf::amf_int64 kQueryTimeoutMs = 50;
constexpr uint32_t kMinBitrateKbps = 500u;
constexpr uint32_t kMaxBitrateKbps = 200000u;

} // namespace

EncoderAmf::~EncoderAmf() {
    close();
}

bool EncoderAmf::applyBitrateLocked(uint32_t kbps) {
    if (!encoder_) return false;

    const amf::amf_int64 targetBps = static_cast<amf::amf_int64>(kbps) * 1000LL;
    const amf::amf_int64 peakBps = useCbr_
        ? targetBps
        : (static_cast<amf::amf_int64>(kbps) * 1250LL);
    const amf::amf_int64 fps = static_cast<amf::amf_int64>(std::max<uint32_t>(cfg_.fps, 1u));
    const amf::amf_int64 vbvBits = std::max<amf::amf_int64>(
        128000LL, (static_cast<amf::amf_int64>(kbps) * 1250LL) / fps);

    // Preserve TargetBitrate <= PeakBitrate across dynamic transitions.
    const bool raising = (kbps >= currentKbps_);
    if (raising) {
        (void)amf::setPropertyInt64(encoder_.get(), amf::kPropHevcPeakBitrate, peakBps);
        (void)amf::setPropertyInt64(encoder_.get(), amf::kPropHevcVbvBufferSize, vbvBits);
        if (amf::setPropertyInt64(encoder_.get(), amf::kPropHevcTargetBitrate, targetBps) != amf::AMF_OK) {
            return false;
        }
    } else {
        if (amf::setPropertyInt64(encoder_.get(), amf::kPropHevcTargetBitrate, targetBps) != amf::AMF_OK) {
            return false;
        }
        (void)amf::setPropertyInt64(encoder_.get(), amf::kPropHevcPeakBitrate, peakBps);
        (void)amf::setPropertyInt64(encoder_.get(), amf::kPropHevcVbvBufferSize, vbvBits);
    }
    return true;
}

bool EncoderAmf::setBitrateLocked(uint32_t kbps) {
    if (!encoder_ || !encoderInitialized_) return false;
    const uint32_t clamped = std::clamp(kbps, kMinBitrateKbps, kMaxBitrateKbps);
    if (clamped == currentKbps_) return true;
    if (!applyBitrateLocked(clamped)) {
        return false;
    }
    currentKbps_ = clamped;
    return true;
}

bool EncoderAmf::setBitrate(uint32_t kbps) {
    std::lock_guard<std::mutex> apiLock(apiMu_);
    return setBitrateLocked(kbps);
}

void EncoderAmf::queryExtradataLocked() {
    if (!encoder_) return;
    amf::AMFVariantStruct var{};
    if (encoder_->pVtbl->GetProperty(encoder_.get(), amf::kPropHevcExtraData, &var) != amf::AMF_OK) {
        return;
    }
    if (var.type != amf::AMF_VARIANT_INTERFACE || !var.pInterface) {
        return;
    }
    amf::AmfPtr<amf::AMFInterface> ifaceGuard(var.pInterface);
    amf::AMFBuffer *rawBuf = nullptr;
    if (!ifaceGuard->pVtbl || !ifaceGuard->pVtbl->QueryInterface ||
        ifaceGuard->pVtbl->QueryInterface(
            ifaceGuard.get(), &amf::kIidAmfBuffer,
            reinterpret_cast<void **>(&rawBuf)) != amf::AMF_OK ||
        !rawBuf) {
        return;
    }
    amf::AmfPtr<amf::AMFBuffer> buf(rawBuf);
    if (!buf->pVtbl || !buf->pVtbl->GetNative || !buf->pVtbl->GetSize) {
        return;
    }
    const auto *ptr = static_cast<const uint8_t *>(buf->pVtbl->GetNative(buf.get()));
    const amf::amf_size sz = buf->pVtbl->GetSize(buf.get());
    if (!ptr || sz < 5u || sz > 16384u) {
        return;
    }
    if (paramSets_.updateFromAnnexB(ptr, static_cast<size_t>(sz))) {
        seqHeaderAnnexB_.assign(ptr, ptr + sz);
    }
}

void EncoderAmf::ensureKeyframeParamSets(std::vector<uint8_t> &annexB, bool &outIsKey) {
    bool hasVps = false;
    bool hasSps = false;
    bool hasPps = false;
    bool hasIrap = false;

    const bool parsed = hevc::scanAnnexB(
        annexB.data(), annexB.size(),
        [&](const uint8_t *nal, size_t len) -> bool {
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

bool EncoderAmf::extractOutputBuffer(amf::AMFData *outData,
                                     std::vector<uint8_t> &outAnnexB,
                                     bool &outIsKey) {
    outAnnexB.clear();
    outIsKey = false;
    if (!outData || !outData->pVtbl || !outData->pVtbl->QueryInterface) {
        return false;
    }

    amf::amf_int64 dataType = -1;
    if (amf::getPropertyInt64(outData, amf::kPropHevcOutputDataType, dataType)) {
        outIsKey = (dataType == amf::AMF_VIDEO_ENCODER_HEVC_OUTPUT_DATA_TYPE_IDR ||
                    dataType == amf::AMF_VIDEO_ENCODER_HEVC_OUTPUT_DATA_TYPE_I);
    }

    amf::AMFBuffer *rawBuf = nullptr;
    if (outData->pVtbl->QueryInterface(
            outData, &amf::kIidAmfBuffer,
            reinterpret_cast<void **>(&rawBuf)) != amf::AMF_OK ||
        !rawBuf) {
        return false;
    }
    amf::AmfPtr<amf::AMFBuffer> buf(rawBuf);
    if (!buf->pVtbl || !buf->pVtbl->GetNative || !buf->pVtbl->GetSize) {
        return false;
    }

    const auto *src = static_cast<const uint8_t *>(buf->pVtbl->GetNative(buf.get()));
    const amf::amf_size sz = buf->pVtbl->GetSize(buf.get());
    if (!src || sz == 0u) {
        return false;
    }

    outAnnexB.assign(src, src + sz);
    ensureKeyframeParamSets(outAnnexB, outIsKey);
    return !outAnnexB.empty();
}

bool EncoderAmf::open(ID3D11Device *device, const EncoderConfig &cfg) {
    close();
    if (!device || !cfg.hevc || cfg.width < 16u || cfg.height < 16u ||
        (cfg.width & 1u) != 0u || (cfg.height & 1u) != 0u ||
        cfg.fps == 0u || cfg.bitrateKbps < kMinBitrateKbps) {
        return false;
    }

    Microsoft::WRL::ComPtr<ID3D11DeviceContext> immCtx;
    device->GetImmediateContext(&immCtx);
    if (!immCtx) {
        return false;
    }

    module_ = LoadLibraryExW(L"amfrt64.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
    if (!module_) {
        module_ = LoadLibraryW(L"amfrt64.dll");
    }
    if (!module_) {
        return false;
    }

    const auto queryVersion = loadProc<amf::PFN_AMFQueryVersion>(module_, "AMFQueryVersion");
    const auto amfInit = loadProc<amf::PFN_AMFInit>(module_, "AMFInit");
    if (!queryVersion || !amfInit) {
        close();
        return false;
    }

    amf::amf_uint64 runtimeVer = 0;
    if (queryVersion(&runtimeVer) != amf::AMF_OK || runtimeVer < amf::kAmfMinVersion) {
        close();
        return false;
    }

    const amf::amf_uint64 initVer = std::min(runtimeVer, amf::kAmfTargetVersion);
    amf::AMFFactory *factory = nullptr;
    amf::AMF_RESULT initRes = amfInit(initVer, &factory);
    if ((initRes != amf::AMF_OK || !factory) && initVer != runtimeVer) {
        factory = nullptr;
        initRes = amfInit(runtimeVer, &factory);
    }
    if (initRes != amf::AMF_OK || !factory || !factory->pVtbl ||
        !factory->pVtbl->CreateContext || !factory->pVtbl->CreateComponent) {
        close();
        return false;
    }
    factory_ = factory;

    device_ = device;
    immediateContext_ = std::move(immCtx);
    cfg_ = cfg;
    currentKbps_ = std::clamp(cfg.bitrateKbps, kMinBitrateKbps, kMaxBitrateKbps);
    useCbr_ = envRequestsCbr();

    amf::AMFContext *rawCtx = nullptr;
    if (factory_->pVtbl->CreateContext(factory_, &rawCtx) != amf::AMF_OK || !rawCtx) {
        close();
        return false;
    }
    context_.attach(rawCtx);
    if (!context_->pVtbl || !context_->pVtbl->InitDX11 ||
        !context_->pVtbl->CreateSurfaceFromDX11Native) {
        close();
        return false;
    }

    if (context_->pVtbl->InitDX11(context_.get(), device_.Get(), amf::AMF_DX11_0) != amf::AMF_OK) {
        close();
        return false;
    }

    amf::AMFComponent *rawEnc = nullptr;
    if (factory_->pVtbl->CreateComponent(
            factory_, context_.get(), amf::kComponentVideoEncoderHevc, &rawEnc) != amf::AMF_OK ||
        !rawEnc) {
        close();
        return false;
    }
    encoder_.attach(rawEnc);
    if (!encoder_->pVtbl || !encoder_->pVtbl->Init ||
        !encoder_->pVtbl->SubmitInput || !encoder_->pVtbl->QueryOutput) {
        close();
        return false;
    }

    // Set USAGE first so driver preset defaults do not overwrite explicit settings below.
    if (amf::setPropertyInt64(
            encoder_.get(), amf::kPropHevcUsage,
            amf::AMF_VIDEO_ENCODER_HEVC_USAGE_ULTRA_LOW_LATENCY) != amf::AMF_OK) {
        (void)amf::setPropertyInt64(
            encoder_.get(), amf::kPropHevcUsage,
            amf::AMF_VIDEO_ENCODER_HEVC_USAGE_LOW_LATENCY);
    }

    (void)amf::setPropertyInt64(
        encoder_.get(), amf::kPropHevcProfile,
        cfg_.hdr10 ? amf::AMF_VIDEO_ENCODER_HEVC_PROFILE_MAIN_10
                   : amf::AMF_VIDEO_ENCODER_HEVC_PROFILE_MAIN);
    if (cfg_.hdr10) {
        (void)amf::setPropertyInt64(
            encoder_.get(), amf::kPropHevcColorBitDepth, amf::AMF_COLOR_BIT_DEPTH_10);
    }
    const amf::amf_int64 tier = (cfg_.bitrateKbps > 35000u || cfg_.fps > 60u)
        ? amf::AMF_VIDEO_ENCODER_HEVC_TIER_HIGH
        : amf::AMF_VIDEO_ENCODER_HEVC_TIER_MAIN;
    (void)amf::setPropertyInt64(encoder_.get(), amf::kPropHevcTier, tier);

    (void)amf::setPropertyInt64(
        encoder_.get(), amf::kPropHevcQualityPreset,
        amf::AMF_VIDEO_ENCODER_HEVC_QUALITY_PRESET_SPEED);
    (void)amf::setPropertyBool(encoder_.get(), amf::kPropHevcLowLatencyMode, true);
    (void)amf::setPropertyInt64(encoder_.get(), amf::kPropHevcMaxNumRefFrames, 1);
    (void)amf::setPropertyInt64(
        encoder_.get(), amf::kPropHevcHeaderInsertionMode,
        amf::AMF_VIDEO_ENCODER_HEVC_HEADER_INSERTION_MODE_IDR_ALIGNED);
    (void)amf::setPropertyInt64(encoder_.get(), amf::kPropHevcGopSize, 0);

    (void)amf::setPropertySize(
        encoder_.get(), amf::kPropHevcFrameSize,
        static_cast<amf::amf_int32>(cfg_.width),
        static_cast<amf::amf_int32>(cfg_.height));
    (void)amf::setPropertyRate(encoder_.get(), amf::kPropHevcFrameRate, cfg_.fps, 1u);

    if (useCbr_) {
        (void)amf::setPropertyInt64(
            encoder_.get(), amf::kPropHevcRateControlMethod,
            amf::AMF_VIDEO_ENCODER_HEVC_RATE_CONTROL_METHOD_CBR);
    } else {
        if (amf::setPropertyInt64(
                encoder_.get(), amf::kPropHevcRateControlMethod,
                amf::AMF_VIDEO_ENCODER_HEVC_RATE_CONTROL_METHOD_LATENCY_CONSTRAINED_VBR) != amf::AMF_OK) {
            if (amf::setPropertyInt64(
                    encoder_.get(), amf::kPropHevcRateControlMethod,
                    amf::AMF_VIDEO_ENCODER_HEVC_RATE_CONTROL_METHOD_PEAK_CONSTRAINED_VBR) != amf::AMF_OK) {
                (void)amf::setPropertyInt64(
                    encoder_.get(), amf::kPropHevcRateControlMethod,
                    amf::AMF_VIDEO_ENCODER_HEVC_RATE_CONTROL_METHOD_CBR);
                useCbr_ = true;
            }
        }
    }

    (void)amf::setPropertyBool(encoder_.get(), amf::kPropHevcEnforceHrd, false);
    (void)amf::setPropertyBool(encoder_.get(), amf::kPropHevcFillerDataEnable, false);
    (void)applyBitrateLocked(currentKbps_);

    // BT.709 (SDR) or BT.2020 + ST.2084 PQ (HDR10) studio-range VUI metadata verified on VCN 3.0.
    // Deliberately omit HevcInputFullRangeColor and HevcOutMatrixCoeff (AMF_INVALID_ARG on VCN 3.0).
    if (cfg_.hdr10) {
        (void)amf::setPropertyInt64(
            encoder_.get(), amf::kPropHevcInColorProfile,
            amf::AMF_VIDEO_CONVERTER_COLOR_PROFILE_2020);
        (void)amf::setPropertyInt64(
            encoder_.get(), amf::kPropHevcOutColorProfile,
            amf::AMF_VIDEO_CONVERTER_COLOR_PROFILE_2020);
        (void)amf::setPropertyInt64(
            encoder_.get(), amf::kPropHevcNominalRange,
            amf::AMF_VIDEO_ENCODER_HEVC_NOMINAL_RANGE_STUDIO);
        (void)amf::setPropertyInt64(
            encoder_.get(), amf::kPropHevcOutColorPrimaries,
            amf::AMF_COLOR_PRIMARIES_BT2020);
        (void)amf::setPropertyInt64(
            encoder_.get(), amf::kPropHevcOutColorTransferChar,
            amf::AMF_COLOR_TRANSFER_CHARACTERISTIC_SMPTE2084);
    } else {
        (void)amf::setPropertyInt64(
            encoder_.get(), amf::kPropHevcInColorProfile,
            amf::AMF_VIDEO_CONVERTER_COLOR_PROFILE_709);
        (void)amf::setPropertyInt64(
            encoder_.get(), amf::kPropHevcOutColorProfile,
            amf::AMF_VIDEO_CONVERTER_COLOR_PROFILE_709);
        (void)amf::setPropertyInt64(
            encoder_.get(), amf::kPropHevcNominalRange,
            amf::AMF_VIDEO_ENCODER_HEVC_NOMINAL_RANGE_STUDIO);
        (void)amf::setPropertyInt64(
            encoder_.get(), amf::kPropHevcOutColorPrimaries,
            amf::AMF_COLOR_PRIMARIES_BT709);
        (void)amf::setPropertyInt64(
            encoder_.get(), amf::kPropHevcOutColorTransferChar,
            amf::AMF_COLOR_TRANSFER_CHARACTERISTIC_BT709);
    }

    // Kernel event wait inside QueryOutput (eliminates polling jitter & CPU spin).
    (void)amf::setPropertyInt64(encoder_.get(), amf::kPropHevcQueryTimeout, kQueryTimeoutMs);

    if (encoder_->pVtbl->Init(
            encoder_.get(),
            cfg_.hdr10 ? amf::AMF_SURFACE_P010 : amf::AMF_SURFACE_NV12,
            static_cast<amf::amf_int32>(cfg_.width),
            static_cast<amf::amf_int32>(cfg_.height)) != amf::AMF_OK) {
        close();
        return false;
    }
    encoderInitialized_ = true;

    paramSets_.clear();
    seqHeaderAnnexB_.clear();
    queryExtradataLocked();

    maxInflight_ = (cfg_.asyncSlots > 0 && !envDisablesAsync())
        ? std::clamp(cfg_.asyncSlots, 1, 2)
        : 0;
    firstFrame_ = true;
    aborted_.store(false, std::memory_order_release);
    return true;
}

bool EncoderAmf::hasFreeSlot() const {
    if (!isAsync()) return true;
    std::lock_guard<std::mutex> lock(queueMu_);
    return !aborted_.load(std::memory_order_acquire) &&
           static_cast<int>(inflight_.size()) < maxInflight_;
}

bool EncoderAmf::submitAsync(ID3D11Texture2D *nv12Tex,
                             int poolSlot,
                             uint64_t timestampUs,
                             bool forceIdr,
                             const FrameMeta &meta) {
    if (!isAsync() || !nv12Tex || poolSlot < 0) return false;

    {
        std::lock_guard<std::mutex> lock(queueMu_);
        if (aborted_.load(std::memory_order_acquire) ||
            static_cast<int>(inflight_.size()) >= maxInflight_) {
            return false;
        }
    }

    amf::AmfPtr<amf::AMFSurface> surface;
    {
        std::lock_guard<std::mutex> apiLock(apiMu_);
        if (aborted_.load(std::memory_order_acquire) ||
            !encoder_ || !encoderInitialized_ || !context_ || !immediateContext_) {
            return false;
        }

        // Flush D3D11 3D/compute queue so ColorConvertWin NV12 writes are visible to VCN.
        immediateContext_->Flush();

        amf::AMFSurface *rawSurface = nullptr;
        if (context_->pVtbl->CreateSurfaceFromDX11Native(
                context_.get(), nv12Tex, &rawSurface, nullptr) != amf::AMF_OK ||
            !rawSurface) {
            return false;
        }
        surface.attach(rawSurface);

        if (surface->pVtbl && surface->pVtbl->SetPts) {
            surface->pVtbl->SetPts(surface.get(), static_cast<amf::amf_pts>(timestampUs * 10ULL));
        }
        if (surface->pVtbl && surface->pVtbl->SetDuration) {
            surface->pVtbl->SetDuration(
                surface.get(),
                static_cast<amf::amf_pts>(10000000ULL / std::max<uint32_t>(cfg_.fps, 1u)));
        }
        if (forceIdr || firstFrame_) {
            (void)amf::setPropertyInt64(
                surface.get(),
                amf::kPropHevcForcePictureType,
                amf::AMF_VIDEO_ENCODER_HEVC_PICTURE_TYPE_IDR);
        }

        const amf::AMF_RESULT res = encoder_->pVtbl->SubmitInput(
            encoder_.get(), amf::asData(surface.get()));
        if (res != amf::AMF_OK) {
            return false;
        }
        firstFrame_ = false;
    }

    {
        std::lock_guard<std::mutex> lock(queueMu_);
        InflightSlot slot{};
        slot.surface = std::move(surface);
        slot.poolSlot = poolSlot;
        slot.meta = meta;
        slot.submitUs = meta.submitUs ? meta.submitUs : nowUS();
        inflight_.push_back(std::move(slot));
    }
    queueCv_.notify_one();
    return true;
}

EncodeOutput EncoderAmf::popEncoded(EncodedFrame &out,
                                    int &releasedPoolSlot,
                                    FrameMeta &meta,
                                    uint32_t timeoutMs) {
    out.annexB.clear();
    out.encodedUs = 0;
    out.isKey = false;
    releasedPoolSlot = -1;
    meta = {};
    if (!isAsync()) return EncodeOutput::Fatal;

    const uint64_t deadlineUs = nowUS() + static_cast<uint64_t>(timeoutMs) * 1000ULL;

    // Never call QueryOutput before a frame has been submitted (prevents premature AMF_EOF).
    {
        std::unique_lock<std::mutex> lock(queueMu_);
        if (inflight_.empty()) {
            if (aborted_.load(std::memory_order_acquire)) return EncodeOutput::Stopped;
            const bool ready = queueCv_.wait_for(
                lock, std::chrono::milliseconds(timeoutMs),
                [&]() {
                    return aborted_.load(std::memory_order_acquire) || !inflight_.empty();
                });
            if (aborted_.load(std::memory_order_acquire)) return EncodeOutput::Stopped;
            if (!ready || inflight_.empty()) {
                return EncodeOutput::Timeout;
            }
        } else if (aborted_.load(std::memory_order_acquire)) {
            return EncodeOutput::Stopped;
        }
    }

    amf::AMFComponent *enc = encoder_.get();
    if (!enc || !enc->pVtbl || !enc->pVtbl->QueryOutput) return EncodeOutput::Fatal;

    // Wait on VCN hardware completion WITHOUT holding apiMu_ or queueMu_ so
    // captureThread_ can overlap next-frame submitAsync() and setBitrate().
    amf::AmfPtr<amf::AMFData> outData;
    for (;;) {
        if (aborted_.load(std::memory_order_acquire)) {
            return EncodeOutput::Stopped;
        }

        const uint64_t callStartUs = nowUS();
        amf::AMFData *raw = nullptr;
        const amf::AMF_RESULT res = enc->pVtbl->QueryOutput(enc, &raw);
        if (res == amf::AMF_OK && raw) {
            outData.attach(raw);
            break;
        }
        if (raw && raw->pVtbl && raw->pVtbl->Release) {
            raw->pVtbl->Release(raw);
        }

        if (res == amf::AMF_REPEAT) {
            const uint64_t now = nowUS();
            if (aborted_.load(std::memory_order_acquire)) return EncodeOutput::Stopped;
            if (now >= deadlineUs) return EncodeOutput::Timeout;
            if (now - callStartUs < 200ULL) {
                Sleep(1);
            }
            continue;
        }
        if (res == amf::AMF_EOF) {
            return EncodeOutput::Fatal;
        }

        // Genuine encoder error for the head in-flight frame: release its AMFSurface
        // BEFORE returning its pool slot so HostWin never leaks converter slots.
        InflightSlot dropped{};
        bool hadSlot = false;
        {
            std::lock_guard<std::mutex> lock(queueMu_);
            if (!inflight_.empty()) {
                dropped = std::move(inflight_.front());
                inflight_.pop_front();
                hadSlot = true;
            }
        }
        if (hadSlot) {
            dropped.surface.reset();
            releasedPoolSlot = dropped.poolSlot;
            meta = dropped.meta;
        }
        return hadSlot ? EncodeOutput::Dropped : EncodeOutput::Fatal;
    }

    if (aborted_.load(std::memory_order_acquire)) {
        outData.reset();
        return EncodeOutput::Stopped;
    }

    const bool extracted = extractOutputBuffer(outData.get(), out.annexB, out.isKey);
    outData.reset();

    InflightSlot slot{};
    bool hadSlot = false;
    {
        std::lock_guard<std::mutex> lock(queueMu_);
        if (!inflight_.empty()) {
            slot = std::move(inflight_.front());
            inflight_.pop_front();
            hadSlot = true;
        }
    }

    // Release AMFSurface ref BEFORE handing releasedPoolSlot back to ColorConvertWin!
    slot.surface.reset();

    if (hadSlot) {
        releasedPoolSlot = slot.poolSlot;
        meta = slot.meta;
    }

    if (!extracted) {
        out.annexB.clear();
        out.encodedUs = 0;
        out.isKey = false;
        return hadSlot ? EncodeOutput::Dropped : EncodeOutput::Fatal;
    }

    const uint64_t doneUs = nowUS();
    const uint64_t baseUs = slot.meta.submitUs ? slot.meta.submitUs : slot.submitUs;
    out.encodedUs = std::max(doneUs, baseUs);
    return hadSlot ? EncodeOutput::Frame : EncodeOutput::Fatal;
}

void EncoderAmf::abortAsync() {
    {
        std::lock_guard<std::mutex> lock(queueMu_);
        aborted_.store(true, std::memory_order_release);
    }
    queueCv_.notify_all();
}

bool EncoderAmf::encode(ID3D11Texture2D *nv12Tex,
                        uint64_t ptsUs,
                        bool forceIdr,
                        uint32_t targetKbps,
                        std::vector<uint8_t> &outAnnexB,
                        bool &outIsKey) {
    outAnnexB.clear();
    outIsKey = false;
    if (!nv12Tex) return false;

    if (isAsync()) {
        std::lock_guard<std::mutex> lock(queueMu_);
        if (aborted_.load(std::memory_order_acquire) || !inflight_.empty()) {
            return false;
        }
    }

    std::lock_guard<std::mutex> apiLock(apiMu_);
    if (!encoder_ || !encoderInitialized_ || !context_ || !immediateContext_) {
        return false;
    }

    if (targetKbps >= kMinBitrateKbps && targetKbps != currentKbps_) {
        (void)setBitrateLocked(targetKbps);
    }

    immediateContext_->Flush();

    amf::AMFSurface *rawSurface = nullptr;
    if (context_->pVtbl->CreateSurfaceFromDX11Native(
            context_.get(), nv12Tex, &rawSurface, nullptr) != amf::AMF_OK ||
        !rawSurface) {
        return false;
    }
    amf::AmfPtr<amf::AMFSurface> surface(rawSurface);

    if (surface->pVtbl && surface->pVtbl->SetPts) {
        surface->pVtbl->SetPts(surface.get(), static_cast<amf::amf_pts>(ptsUs * 10ULL));
    }
    if (surface->pVtbl && surface->pVtbl->SetDuration) {
        surface->pVtbl->SetDuration(
            surface.get(),
            static_cast<amf::amf_pts>(10000000ULL / std::max<uint32_t>(cfg_.fps, 1u)));
    }
    if (forceIdr || firstFrame_) {
        (void)amf::setPropertyInt64(
            surface.get(),
            amf::kPropHevcForcePictureType,
            amf::AMF_VIDEO_ENCODER_HEVC_PICTURE_TYPE_IDR);
    }

    if (encoder_->pVtbl->SubmitInput(encoder_.get(), amf::asData(surface.get())) != amf::AMF_OK) {
        return false;
    }
    firstFrame_ = false;

    const uint64_t deadlineUs = nowUS() + 2000000ULL;
    amf::AmfPtr<amf::AMFData> outData;
    for (;;) {
        const uint64_t callStartUs = nowUS();
        amf::AMFData *raw = nullptr;
        const amf::AMF_RESULT res = encoder_->pVtbl->QueryOutput(encoder_.get(), &raw);
        if (res == amf::AMF_OK && raw) {
            outData.attach(raw);
            break;
        }
        if (raw && raw->pVtbl && raw->pVtbl->Release) {
            raw->pVtbl->Release(raw);
        }
        if (res == amf::AMF_REPEAT) {
            const uint64_t now = nowUS();
            if (now >= deadlineUs) {
                return false;
            }
            if (now - callStartUs < 200ULL) {
                Sleep(1);
            }
            continue;
        }
        return false;
    }

    // Release input surface wrapper before returning so caller may recycle nv12Tex safely.
    surface.reset();
    return extractOutputBuffer(outData.get(), outAnnexB, outIsKey);
}

void EncoderAmf::close() {
    abortAsync();

    std::lock_guard<std::mutex> apiLock(apiMu_);

    std::deque<InflightSlot> pending;
    {
        std::lock_guard<std::mutex> lock(queueMu_);
        pending.swap(inflight_);
        aborted_.store(false, std::memory_order_release);
    }

    // Strict teardown order: flush encoder -> release AMFSurfaces -> terminate & release
    // encoder -> terminate & release context -> clear factory -> release D3D11 -> FreeLibrary.
    if (encoder_) {
        if (encoderInitialized_) {
            if (encoder_->pVtbl && encoder_->pVtbl->Flush) {
                (void)encoder_->pVtbl->Flush(encoder_.get());
            }
            pending.clear();
            if (encoder_->pVtbl && encoder_->pVtbl->Terminate) {
                (void)encoder_->pVtbl->Terminate(encoder_.get());
            }
            encoderInitialized_ = false;
        } else {
            pending.clear();
        }
        encoder_.reset();
    } else {
        pending.clear();
        encoderInitialized_ = false;
    }

    if (context_) {
        if (context_->pVtbl && context_->pVtbl->Terminate) {
            (void)context_->pVtbl->Terminate(context_.get());
        }
        context_.reset();
    }

    factory_ = nullptr;
    immediateContext_.Reset();
    device_.Reset();

    if (module_) {
        FreeLibrary(module_);
        module_ = nullptr;
    }

    cfg_ = {};
    currentKbps_ = 0;
    useCbr_ = false;
    firstFrame_ = true;
    maxInflight_ = 0;
    paramSets_.clear();
    seqHeaderAnnexB_.clear();
}

} // namespace ur::win
