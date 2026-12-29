#pragma once
#include "DecodedWin.hpp"

#include <memory>
#include <span>

namespace ur::win {

// All calls, including destruction, belong on one decoder worker. The
// immediate context must be multithread-protected for the upload fallback.
// The sink may pass frames to the presenter. Drain its queue before close().
class DecoderNvWin final {
public:
    DecoderNvWin() noexcept;
    ~DecoderNvWin();
    DecoderNvWin(const DecoderNvWin &) = delete;
    DecoderNvWin &operator=(const DecoderNvWin &) = delete;

    bool open(ID3D11Device *device, const StreamFormat &format);
    bool submit(std::span<const uint8_t> annexB, uint64_t seq, bool key, const DecodeSink &sink);
    bool poll(const DecodeSink &sink);
    bool hardware() const noexcept;
    bool interop() const noexcept;
    void close() noexcept;

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

} // namespace ur::win
