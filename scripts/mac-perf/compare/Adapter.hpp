#pragma once
// Stand-ins for Sunshine's non-encoder dependencies. This shim is only
// included by the standalone reference tool, never by the application.
#include <CoreMedia/CoreMedia.h>
#include <CoreVideo/CoreVideo.h>
#include <cstdint>
#include <functional>
#include <iostream>
#include <memory>
#include <vector>
using namespace std::literals;

struct SS_HDR_METADATA {
    struct { uint16_t x, y; } displayPrimaries[3], whitePoint;
    uint16_t maxDisplayLuminance, minDisplayLuminance, maxContentLightLevel, maxFrameAverageLightLevel;
};
namespace logging {
    template<class T> struct min_max_avg_periodic_logger {
        min_max_avg_periodic_logger(int, const char*, const char*) {}
        void collect_and_log(T) {}
    };
}
inline constexpr int debug = 0;
#define BOOST_LOG(level) (std::cerr << "\n" #level " ")
namespace util {
    template<class Fn> struct fail_guard {
        Fn fn;
        bool active = true;
        void disable() { active = false; }
        ~fail_guard() { if (active) fn(); }
    };
}
namespace config {
    struct Settings {
        struct { int vt_realtime = 1; int vt_coder = -1; } vt;
        int max_bitrate = 0;
    };
    inline Settings video;
}
namespace video {
    enum class colorspace_e { rec601, rec709, bt2020sdr, bt2020 };
    struct sunshine_colorspace_t {
        colorspace_e colorspace = colorspace_e::rec709;
        int bit_depth = 8;
    };
    struct config_t { int width, height, framerate, bitrate, videoFormat; };
    inline bool colorspace_is_hdr(const sunshine_colorspace_t &c) {
        return c.colorspace == colorspace_e::bt2020;
    }
}
namespace platf {
    struct img_t {};
    struct av_pixel_buf_t { CVPixelBufferRef buf; };
    struct av_sample_buf_t {};
    struct av_img_t : img_t {
        std::shared_ptr<av_pixel_buf_t> pixel_buffer;
        std::shared_ptr<av_sample_buf_t> sample_buffer;
    };
    enum class pix_fmt_e { nv12, p010 };
    struct vt_encoded_frame { std::vector<uint8_t> data; uint64_t frame_index; bool idr; };
    using vt_frame_sink_t = std::function<void(vt_encoded_frame&&)>;
    struct vt_encode_device_t {
        virtual ~vt_encode_device_t() = default;
        virtual int convert(img_t&) = 0;
        virtual void set_hdr_metadata(const SS_HDR_METADATA&) = 0;
        virtual bool init_encoder(const video::config_t&, const video::sunshine_colorspace_t&) = 0;
        virtual bool encode_frame(uint64_t, bool, vt_frame_sink_t) = 0;
    };
}
