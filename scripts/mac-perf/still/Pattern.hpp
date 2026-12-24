#pragma once
// Only this CPU test target uses a release-counted, synthetic 16 x 16 buffer.
#if !defined(UR_STILL_CPU) || !defined(UR_FIXTURE) || defined(UR_SYSTEM_LOGIN_ONLY) || defined(NDEBUG)
#error "Select the CPU-only static-frame test target with assertions enabled"
#endif
#include <atomic>
#include <cassert>
#include <cstdlib>
#include <memory>
#include <CoreVideo/CoreVideo.h>

inline std::atomic<unsigned> live=0;
struct URPattern {
    URPattern(int w,int h) { assert(w==16 && h==16); }
    std::shared_ptr<__CVBuffer> frame(int) const {
        CVPixelBufferRef image=nullptr;
        auto bytes=calloc(1,16*16);
        assert(bytes);
        ++live;
        assert(CVPixelBufferCreateWithBytes(NULL,16,16,kCVPixelFormatType_OneComponent8,bytes,16,
            [](void *,const void *p){free(const_cast<void*>(p));--live;},nullptr,nullptr,&image)==kCVReturnSuccess);
        return {image,CVPixelBufferRelease};
    }
};
