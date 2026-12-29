#pragma once

#include "DecodedWin.hpp"

#include <memory>
#include <span>

namespace ur::win {

// Synchronous HEVC MFT. The caller owns the MTA and MF lifetime, and calls
// all methods (including close) on the same decode thread.
class DecoderMfWin final {
public:
    DecoderMfWin() noexcept;
    ~DecoderMfWin();
    DecoderMfWin(const DecoderMfWin &) = delete;
    DecoderMfWin &operator=(const DecoderMfWin &) = delete;

    bool open(ID3D11Device *device, const StreamFormat &format);
    bool submit(std::span<const uint8_t> annexB, uint64_t seq, bool key, const DecodeSink &sink);
    bool poll(const DecodeSink &sink);
    bool d3dConfigured() const noexcept;
    // Confirm acceleration using the actual output surface, including when
    // a D3D-aware MFT silently falls back to system memory.
    bool hardware() const noexcept;
    void close() noexcept;

private:
    struct State;
    std::unique_ptr<State> state_;
};

} // namespace ur::win
