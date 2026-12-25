#pragma once
#include <CoreVideo/CVPixelBuffer.h>
#include <cstddef>
#include <cstdint>
#include <vector>

namespace ur::flash {
// Desktop experimental payload. The enclosing authenticated stream owns
// frame order, the base sequence and the switch to a fresh HEVC frame.
inline constexpr uint32_t maxTileCount=256, maxTilePayload=400*1024;
enum class TileResult { fallback, identical, encoded };
struct TileBudget {
    uint32_t maxTiles=128, maxBytes=128*1024; // Includes header and tile IDs.
    bool allowZlib=true;
    uint64_t deadlineUS=0; // Absolute ur::nowUS(), zero disables the deadline.
};
struct TileStats {
    // On early fallback, count/bytes report only the changes observed so far.
    uint32_t count=0, rawBytes=0; // Uncompressed active pixel bytes, no padding.
    bool compressed=false;
    uint64_t elapsedUS=0;
};

// Both sources must remain immutable until return. The output is empty on
// fallback or identical. Never advance the base on fallback.
TileResult encodeTiles(CVPixelBufferRef prev,CVPixelBufferRef current,
                       std::vector<uint8_t>& out,TileBudget budget={},TileStats* stats=nullptr);

// On success returns a new +1 Metal-compatible IOSurface NV12 buffer.
// Replaces complete changed tiles, preserving the decoder's existing
// reference elsewhere, including any earlier losses in the HEVC baseline.
CVPixelBufferRef decodeTiles(CVPixelBufferRef base,const uint8_t* data,size_t size,
                             TileStats* stats=nullptr) CF_RETURNS_RETAINED;
} // namespace ur::flash
