#pragma once
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <vector>

namespace ur {
// Wire indices in src/shared/cursor.mjs.
enum class CursorStd : int32_t {
    Custom, Arrow, Text, VerticalText, Pointer, EW, NS, NWSE, NESW, North, South,
    East, West, Column, Row, Crosshair, Move, Grab, Grabbing, Forbidden, Wait,
    Progress, Copy, Alias, ContextMenu, ZoomIn, ZoomOut, Help
};

struct CursorSnapshot {
    uint64_t seq = 0;
    bool visible = true;
    CursorStd stdCode = CursorStd::Custom;
    uint64_t hash = 0;
    uint16_t width = 0, height = 0;
    float hotX = 0, hotY = 0, scale = 1; // bitmap pixels, pixels per DIP
    std::vector<uint8_t> rgba;
};

inline uint64_t cursorHash(const CursorSnapshot &s) {
    uint64_t hash = 14695981039346656037ULL;
    const auto byte = [&](uint8_t v) { hash = (hash ^ v) * 1099511628211ULL; };
    // Little endian uint16 dimensions and 16.16 fixed point hotspots.
    for (auto n : {s.width, s.height}) { byte(uint8_t(n)); byte(uint8_t(n >> 8)); }
    for (float v : {s.hotX, s.hotY}) {
        const auto n = uint32_t(std::round(v * 65536));
        for (int i = 0; i < 32; i += 8) byte(uint8_t(n >> i));
    }
    for (auto v : s.rgba) byte(v);
    return hash;
}

inline void straightenCursor(std::vector<uint8_t> &pixels, bool bgra) {
    for (size_t i = 0; i + 3 < pixels.size(); i += 4) {
        const int a = pixels[i + 3];
        if (bgra) std::swap(pixels[i], pixels[i + 2]);
        for (int c = 0; c < 3; ++c)
            pixels[i+c] = a ? uint8_t(std::min(255, (pixels[i+c]*255 + a/2)/a)) : 0;
    }
}

enum class CursorFormat { Color, Mono, Masked };
inline bool decodeCursor(CursorSnapshot &s, CursorFormat format, const uint8_t *src,
                         size_t size, unsigned w, unsigned rows, unsigned pitch) {
    const bool mono = format == CursorFormat::Mono;
    const unsigned h = mono ? rows/2 : rows;
    if (!src || !w || !h || w > 1024 || h > 1024 || (mono && rows%2) ||
        pitch < (mono ? (w+7)/8 : w*4) || size/pitch < rows) return false;
    s.width = uint16_t(w);
    s.height = uint16_t(h);
    s.rgba.resize(w*h*4);
    std::vector<unsigned> invert;
    for (unsigned y = 0; y < h; ++y) {
        const auto *row = src + size_t(y)*pitch;
        for (unsigned x = 0; x < w; ++x) {
            const unsigned i = y*w+x;
            auto *p = s.rgba.data()+4*i;
            if (mono) {
                const unsigned bit = 128 >> (x%8);
                const bool mask = row[x/8] & bit;
                const bool flip = row[size_t(h)*pitch+x/8] & bit;
                p[0] = p[1] = p[2] = !mask && flip ? 255 : 0;
                p[3] = mask && !flip ? 0 : 255;
                if (mask && flip) invert.push_back(i);
            } else {
                const auto *b = row+4*x;
                p[0] = b[2]; p[1] = b[1]; p[2] = b[0]; p[3] = b[3];
                if (format == CursorFormat::Masked) {
                    const bool color = b[0] || b[1] || b[2];
                    p[3] = !b[3] || color ? 255 : 0;
                    if (b[3] && color) invert.push_back(i);
                }
            }
        }
    }
    // CSS cannot XOR the desktop. Outline only the original invert pixels.
    for (unsigned i : invert) {
        const unsigned x = i%w, y = i/w;
        const auto *core = s.rgba.data()+4*i;
        const uint8_t halo = 299*core[0] + 587*core[1] + 114*core[2] >= 128000 ? 0 : 255;
        for (unsigned j = y ? y-1 : 0; j <= y+1 && j < h; ++j)
            for (unsigned k = x ? x-1 : 0; k <= x+1 && k < w; ++k) {
                auto *p = s.rgba.data()+4*(j*w+k);
                if (!p[3]) {
                    p[0] = p[1] = p[2] = halo;
                    p[3] = 255;
                }
            }
    }
    return true;
}

inline void finishCursor(CursorSnapshot &s) {
    if (!s.width || !s.height) return;
    const float ratio = 128.f/std::max(s.width, s.height);
    if (ratio < 1) {
        const auto w = uint16_t(std::max(1L, std::lround(s.width*ratio)));
        const auto h = uint16_t(std::max(1L, std::lround(s.height*ratio)));
        std::vector<uint8_t> pixels(w*h*4);
        for (int y = 0; y < h; ++y) {
            const int sy = (2*y+1)*s.height/(2*h);
            for (int x = 0; x < w; ++x) {
                const int sx = (2*x+1)*s.width/(2*w);
                std::memcpy(pixels.data()+4*(y*w+x), s.rgba.data()+4*(sy*s.width+sx), 4);
            }
        }
        s.rgba.swap(pixels);
        s.width = w; s.height = h;
        s.hotX *= ratio; s.hotY *= ratio;
        s.scale *= ratio;
    }
    // Chromium also limits the logical size to 128 DIPs.
    s.scale = std::clamp(s.scale, 1.f, 4.f);
    s.hotX = std::clamp(s.hotX, 0.f, s.width-1.f);
    s.hotY = std::clamp(s.hotY, 0.f, s.height-1.f);
    s.hash = cursorHash(s);
}

inline int copyCursor(const CursorSnapshot &s, uint64_t *seq, int32_t *meta,
                      uint64_t *hash, uint8_t *rgba, int capacity) {
    if (!seq || !meta || !hash) return -1;
    if (*seq == s.seq || !s.seq) return 0;
    if (s.visible && s.stdCode == CursorStd::Custom) {
        if (!rgba || capacity < 0 || size_t(capacity) < s.rgba.size() || s.rgba.empty()) return -1;
        std::memcpy(rgba, s.rgba.data(), s.rgba.size());
    }
    meta[0] = s.visible; meta[1] = int32_t(s.stdCode);
    meta[2] = s.width; meta[3] = s.height;
    meta[4] = int32_t(std::lround(s.hotX*100/s.scale));
    meta[5] = int32_t(std::lround(s.hotY*100/s.scale));
    meta[6] = int32_t(std::lround(s.scale*100));
    *hash = s.hash;
    *seq = s.seq;
    return 1;
}
} // namespace ur
