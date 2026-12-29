#include "DecoderMfWin.hpp"

#include <objbase.h>
#include <strmif.h>
#include <codecapi.h>
#include <mfapi.h>
#include <mferror.h>
#include <mftransform.h>

#include <algorithm>
#include <bit>
#include <cstring>
#include <deque>
#include <limits>
#include <utility>

using Microsoft::WRL::ComPtr;

namespace ur::win {
namespace {

struct Decoders {
    IMFActivate **items = nullptr;
    UINT32 count = 0;
    ~Decoders() {
        for (UINT32 i = 0; i < count; ++i) items[i]->Release();
        CoTaskMemFree(items);
    }
};

// The decoder may pad its coded raster, e.g. 1080 to 1088. The presenter
// copies the negotiated rectangle at (0, 0) from either kind of output.
bool visibleSize(IMFMediaType *type, const StreamFormat &format, UINT32 &width, UINT32 &height) {
    if (FAILED(MFGetAttributeSize(type, MF_MT_FRAME_SIZE, &width, &height)) ||
        width < UINT32(format.width) || height < UINT32(format.height) ||
        width > 4096 || height > 2304 || ((width | height) & 1u)) return false;

    for (const GUID *key : {&MF_MT_MINIMUM_DISPLAY_APERTURE, &MF_MT_GEOMETRIC_APERTURE}) {
        MFVideoArea area{};
        UINT32 size = 0;
        HRESULT hr = type->GetBlob(*key, reinterpret_cast<UINT8 *>(&area), sizeof(area), &size);
        if (hr == MF_E_ATTRIBUTENOTFOUND) continue;
        return SUCCEEDED(hr) && size == sizeof(area) &&
               !area.OffsetX.value && !area.OffsetX.fract && !area.OffsetY.value && !area.OffsetY.fract &&
               area.Area.cx == format.width && area.Area.cy == format.height;
    }
    return width == UINT32(format.width) && height == UINT32(format.height);
}

void lowLatency(IMFTransform *decoder) {
    ComPtr<ICodecAPI> api;
    if (FAILED(decoder->QueryInterface(IID_PPV_ARGS(&api)))) return;
    VARIANT value{};
    value.vt = VT_BOOL;
    value.boolVal = VARIANT_TRUE;
    if (FAILED(api->SetValue(&CODECAPI_AVLowLatencyMode, &value))) {
        value.vt = VT_UI4;
        value.ulVal = 1;
        api->SetValue(&CODECAPI_AVLowLatencyMode, &value);
    }
}

} // namespace

struct DecoderMfWin::State {
    ComPtr<ID3D11Device> device;
    ComPtr<IMFActivate> activation;
    ComPtr<IMFDXGIDeviceManager> manager;
    ComPtr<IMFTransform> decoder;
    ComPtr<IMFMediaBuffer> outputBuffer;
    StreamFormat format;
    UINT32 width = 0, height = 0, stride = 0;
    LONGLONG duration = 0;
    bool accelerated = false;
    uint64_t lastSeq = 0;
    struct Input { LONGLONG time; uint64_t seq; };
    std::deque<Input> pending;

    ~State() {
        if (decoder) {
            decoder->ProcessMessage(MFT_MESSAGE_COMMAND_FLUSH, 0);
            decoder->ProcessMessage(MFT_MESSAGE_NOTIFY_END_STREAMING, 0);
            if (manager) decoder->ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, 0);
            decoder.Reset();
        }
        if (activation) activation->ShutdownObject();
    }

    DXGI_FORMAT pixelFormat() const {
        return format.hdr ? DXGI_FORMAT_P010 : DXGI_FORMAT_NV12;
    }

    bool configure(IMFActivate *candidate, bool useD3D) {
        if (FAILED(candidate->ActivateObject(IID_PPV_ARGS(&decoder)))) return false;
        activation = candidate;
        ComPtr<IMFAttributes> attrs;
        decoder->GetAttributes(&attrs);
        if (attrs) {
            if (MFGetAttributeUINT32(attrs.Get(), MF_TRANSFORM_ASYNC, FALSE)) return false;
            attrs->SetUINT32(MF_LOW_LATENCY, TRUE);
            attrs->SetUINT32(MF_SA_MINIMUM_OUTPUT_SAMPLE_COUNT, 3);
            attrs->SetUINT32(MF_SA_MINIMUM_OUTPUT_SAMPLE_COUNT_PROGRESSIVE, 3);
        }
        if (useD3D) {
            UINT token = 0;
            if (!attrs || !MFGetAttributeUINT32(attrs.Get(), MF_SA_D3D11_AWARE, FALSE) ||
                FAILED(MFCreateDXGIDeviceManager(&token, &manager)) ||
                FAILED(manager->ResetDevice(device.Get(), token)) ||
                FAILED(decoder->ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER,
                                                reinterpret_cast<ULONG_PTR>(manager.Get())))) return false;
        }
        lowLatency(decoder.Get());
        ComPtr<IMFMediaType> input;
        const UINT32 profile = format.hdr ? eAVEncH265VProfile_Main_420_10 : eAVEncH265VProfile_Main_420_8;
        if (FAILED(MFCreateMediaType(&input)) ||
            FAILED(input->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video)) ||
            FAILED(input->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_HEVC)) ||
            FAILED(input->SetUINT32(MF_MT_MPEG2_PROFILE, profile)) ||
            FAILED(input->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive)) ||
            FAILED(input->SetUINT32(MF_MT_VIDEO_NO_FRAME_ORDERING, TRUE)) ||
            FAILED(MFSetAttributeSize(input.Get(), MF_MT_FRAME_SIZE, format.width, format.height)) ||
            FAILED(MFSetAttributeRatio(input.Get(), MF_MT_FRAME_RATE, format.fps, 1)) ||
            FAILED(MFSetAttributeRatio(input.Get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1)) ||
            FAILED(decoder->SetInputType(0, input.Get(), 0)) || !setOutput()) return false;
        lowLatency(decoder.Get());
        duration = 10'000'000 / format.fps;
        return SUCCEEDED(decoder->ProcessMessage(MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0)) &&
               SUCCEEDED(decoder->ProcessMessage(MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0));
    }

    bool setOutput() {
        const GUID &wanted = format.hdr ? MFVideoFormat_P010 : MFVideoFormat_NV12;
        outputBuffer.Reset();
        for (DWORD index = 0; index < 32; ++index) {
            ComPtr<IMFMediaType> type;
            if (FAILED(decoder->GetOutputAvailableType(0, index, &type))) return false;
            GUID subtype{}, major{};
            if (FAILED(type->GetGUID(MF_MT_SUBTYPE, &subtype)) || subtype != wanted ||
                FAILED(type->GetGUID(MF_MT_MAJOR_TYPE, &major)) || major != MFMediaType_Video ||
                !visibleSize(type.Get(), format, width, height) ||
                FAILED(decoder->SetOutputType(0, type.Get(), 0))) continue;

            ComPtr<IMFMediaType> current;
            MFT_OUTPUT_STREAM_INFO info{};
            if (FAILED(decoder->GetOutputCurrentType(0, &current)) ||
                FAILED(current->GetGUID(MF_MT_SUBTYPE, &subtype)) || subtype != wanted ||
                !visibleSize(current.Get(), format, width, height) ||
                FAILED(decoder->GetOutputStreamInfo(0, &info))) return false;
            const UINT32 row = width * (format.hdr ? 2u : 1u);
            stride = MFGetAttributeUINT32(current.Get(), MF_MT_DEFAULT_STRIDE, row);
            if (!stride) stride = row;
            if (info.dwFlags & (MFT_OUTPUT_STREAM_PROVIDES_SAMPLES | MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES))
                return true;

            if (stride < row || stride > 16384 || (stride & 1u)) return false;
            const DWORD size = std::max<DWORD>(info.cbSize, stride * height * 3 / 2);
            if (size > 64 * 1024 * 1024 || info.cbAlignment > 65536) return false;
            const DWORD alignment = std::bit_ceil(std::max<DWORD>(64, info.cbAlignment)) - 1;
            return SUCCEEDED(MFCreateAlignedMemoryBuffer(size, alignment, &outputBuffer));
        }
        return false;
    }

    bool upload(IMFMediaBuffer *buffer, ID3D11Texture2D **texture) const {
        // When DXVA isn't available, a native decoder can return contiguous
        // NV12/P010. Initial data is copied into a new, independently owned texture.
        // Lock on an IMF2DBuffer exposes a contiguous copy without the
        // internal row padding. A plain media buffer uses the type's stride.
        ComPtr<IMF2DBuffer> image;
        const UINT32 row = width * (format.hdr ? 2u : 1u);
        const UINT32 pitch = SUCCEEDED(buffer->QueryInterface(IID_PPV_ARGS(&image))) ? row : stride;
        if (pitch < row || pitch > 16384 || (pitch & 1u)) return false;
        BYTE *data = nullptr;
        DWORD length = 0;
        if (FAILED(buffer->Lock(&data, nullptr, &length))) return false;
        D3D11_TEXTURE2D_DESC desc{};
        desc.Width = width;
        desc.Height = height;
        desc.MipLevels = desc.ArraySize = desc.SampleDesc.Count = 1;
        desc.Format = pixelFormat();
        desc.Usage = D3D11_USAGE_DEFAULT;
        const D3D11_SUBRESOURCE_DATA pixels{data, pitch, 0};
        const bool ok = data && length >= pitch * height * 3 / 2 &&
                        SUCCEEDED(device->CreateTexture2D(&desc, &pixels, texture));
        return SUCCEEDED(buffer->Unlock()) && ok;
    }

    bool deliver(IMFSample *sample, const DecodeSink &sink) {
        if (pending.empty()) return false;
        // No B-frames. Prefer PTS to avoid shifting acknowledgements if the
        // decoder dropped a picture. Some synchronous MFTs omit timestamps.
        LONGLONG time = 0;
        if (SUCCEEDED(sample->GetSampleTime(&time))) {
            const auto match = std::find_if(pending.begin(), pending.end(),
                                            [time](const Input &in) { return in.time == time; });
            if (match == pending.end()) return false;
            pending.erase(pending.begin(), match);
        }
        DecodedFrame frame;
        frame.seq = pending.front().seq;
        pending.pop_front();
        ComPtr<IMFMediaBuffer> buffer;
        ComPtr<IMFDXGIBuffer> gpu;
        DWORD count = 0;
        if (FAILED(sample->GetBufferCount(&count)) || count != 1 ||
            FAILED(sample->GetBufferByIndex(0, &buffer))) return false;
        if (SUCCEEDED(buffer.As(&gpu))) {
            UINT subresource = 0;
            if (FAILED(gpu->GetResource(IID_PPV_ARGS(&frame.texture))) ||
                FAILED(gpu->GetSubresourceIndex(&subresource))) return false;
            D3D11_TEXTURE2D_DESC desc{};
            frame.texture->GetDesc(&desc);
            ComPtr<ID3D11Device> owner;
            frame.texture->GetDevice(&owner);
            if (owner.Get() != device.Get() || desc.Format != pixelFormat() ||
                desc.Width < width || desc.Height < height || desc.Width > 4096 || desc.Height > 2304 ||
                desc.MipLevels != 1 || desc.SampleDesc.Count != 1 || subresource >= desc.ArraySize) return false;
            frame.slice = subresource;
            frame.sample = sample; // Hold the MFT lease until the presenter's copy is queued.
            accelerated = manager && (desc.BindFlags & D3D11_BIND_DECODER);
        } else {
            if (!upload(buffer.Get(), &frame.texture)) return false;
            accelerated = false;
        }
        sink(std::move(frame));
        return true;
    }

    bool pull(const DecodeSink &sink) {
        // A synchronous decoder signals NEED_MORE_INPUT instead of providing
        // events. Bound the loop even for a transform stuck in STREAM_CHANGE.
        for (unsigned attempt = 0; attempt < 32; ++attempt) {
            ComPtr<IMFSample> sample;
            if (outputBuffer && (FAILED(outputBuffer->SetCurrentLength(0)) ||
                                 FAILED(MFCreateSample(&sample)) ||
                                 FAILED(sample->AddBuffer(outputBuffer.Get())))) return false;
            MFT_OUTPUT_DATA_BUFFER out{};
            out.pSample = sample.Get();
            DWORD status = 0;
            const HRESULT hr = decoder->ProcessOutput(0, 1, &out, &status);
            if (out.pEvents) out.pEvents->Release();
            if (out.pSample != sample.Get()) sample.Attach(out.pSample);
            if (hr == MF_E_TRANSFORM_NEED_MORE_INPUT) return true;
            if (hr == MF_E_TRANSFORM_STREAM_CHANGE) {
                if (!setOutput()) return false;
                continue;
            }
            if (FAILED(hr) || (status & MFT_PROCESS_OUTPUT_STATUS_NEW_STREAMS)) return false;
            if ((out.dwStatus & MFT_OUTPUT_DATA_BUFFER_NO_SAMPLE) == MFT_OUTPUT_DATA_BUFFER_NO_SAMPLE)
                continue;
            if (!sample || !deliver(sample.Get(), sink)) return false;
            if (pending.empty() && !(out.dwStatus & MFT_OUTPUT_DATA_BUFFER_INCOMPLETE)) return true;
        }
        return false;
    }

    bool submit(std::span<const uint8_t> bytes, uint64_t seq, bool key, const DecodeSink &sink) {
        if (bytes.empty() || bytes.size() > maxPayload + 3 * (maxParameter + 4) ||
            (!lastSeq && !key) || seq <= lastSeq || pending.size() >= 16 ||
            seq > uint64_t(std::numeric_limits<LONGLONG>::max() / duration)) return false;
        const auto length = static_cast<DWORD>(bytes.size());
        const LONGLONG time = static_cast<LONGLONG>(seq - 1) * duration;
        ComPtr<IMFSample> sample;
        ComPtr<IMFMediaBuffer> buffer;
        BYTE *data = nullptr;
        if (FAILED(MFCreateSample(&sample)) ||
            FAILED(MFCreateAlignedMemoryBuffer(length, MF_64_BYTE_ALIGNMENT, &buffer)) ||
            FAILED(buffer->Lock(&data, nullptr, nullptr))) return false;
        std::memcpy(data, bytes.data(), length);
        if (FAILED(buffer->Unlock()) || FAILED(buffer->SetCurrentLength(length)) ||
            FAILED(sample->AddBuffer(buffer.Get())) || FAILED(sample->SetSampleTime(time)) ||
            FAILED(sample->SetSampleDuration(duration)) ||
            FAILED(sample->SetUINT32(MFSampleExtension_CleanPoint, key)) ||
            (!lastSeq && FAILED(sample->SetUINT32(MFSampleExtension_Discontinuity, TRUE)))) return false;

        HRESULT hr = decoder->ProcessInput(0, sample.Get(), 0);
        if (hr == MF_E_NOTACCEPTING) {
            if (!pull(sink)) return false;
            hr = decoder->ProcessInput(0, sample.Get(), 0);
        }
        if (FAILED(hr)) return false;
        pending.push_back({time, seq});
        lastSeq = seq;
        return pull(sink);
    }
};

DecoderMfWin::DecoderMfWin() noexcept = default;
DecoderMfWin::~DecoderMfWin() = default;

bool DecoderMfWin::open(ID3D11Device *device, const StreamFormat &format) {
    close();
    if (!device || !format.hevc || format.width < 16 || format.height < 16 ||
        format.width > 3840 || format.height > 2160 || ((format.width | format.height) & 1) ||
        format.fps <= 0 || format.fps > 120) return false;
    MFT_REGISTER_TYPE_INFO input{MFMediaType_Video, MFVideoFormat_HEVC};
    Decoders decoders;
    // The Microsoft HEVC decoder is a synchronous MFT even in DXVA mode.
    constexpr UINT32 flags = MFT_ENUM_FLAG_SYNCMFT | MFT_ENUM_FLAG_LOCALMFT | MFT_ENUM_FLAG_SORTANDFILTER;
    if (FAILED(MFTEnumEx(MFT_CATEGORY_VIDEO_DECODER, flags, &input, nullptr,
                         &decoders.items, &decoders.count))) return false;
    for (UINT32 i = 0; i < decoders.count; ++i) {
        GUID clsid{};
        if (SUCCEEDED(decoders.items[i]->GetGUID(MFT_TRANSFORM_CLSID_Attribute, &clsid)) &&
            clsid == CLSID_MSH265DecoderMFT) {
            std::swap(decoders.items[0], decoders.items[i]);
            break;
        }
    }
    for (bool useD3D : {true, false}) {
        for (UINT32 i = 0; i < decoders.count; ++i) {
            auto state = std::make_unique<State>();
            state->device = device;
            state->format = format;
            if (!state->configure(decoders.items[i], useD3D)) continue;
            state_ = std::move(state);
            return true;
        }
    }
    return false;
}

bool DecoderMfWin::submit(std::span<const uint8_t> annexB, uint64_t seq, bool key, const DecodeSink &sink) {
    return state_ && sink && state_->submit(annexB, seq, key, sink);
}

bool DecoderMfWin::poll(const DecodeSink &sink) {
    return state_ && sink && (state_->pending.empty() || state_->pull(sink));
}

bool DecoderMfWin::d3dConfigured() const noexcept { return state_ && state_->manager; }
bool DecoderMfWin::hardware() const noexcept { return state_ && state_->accelerated; }
void DecoderMfWin::close() noexcept { state_.reset(); }

} // namespace ur::win
