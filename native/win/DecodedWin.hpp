#pragma once
#include "Packet.hpp"

#include <d3d11.h>
#include <mfidl.h>
#include <wrl/client.h>

#include <cstdint>
#include <functional>
#include <memory>

namespace ur::win {

// A decoder can reuse a surface as soon as its output sample is released.
// Carry the sample alongside the texture until the GPU copy is submitted.
struct DecodedFrame {
    uint64_t seq = 0;
    Microsoft::WRL::ComPtr<ID3D11Texture2D> texture;
    uint32_t slice = 0;
    Microsoft::WRL::ComPtr<IMFSample> sample;
    // The NVDEC interop path uses separate Y/UV resources. The lease pins
    // the pair in its pool until the renderer has copied both planes.
    Microsoft::WRL::ComPtr<ID3D11Texture2D> chroma;
    std::shared_ptr<void> lease;
};

using DecodeSink = std::function<void(DecodedFrame)>;

} // namespace ur::win
