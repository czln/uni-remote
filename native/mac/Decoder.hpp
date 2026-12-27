#pragma once
#include "StillFrame.hpp"

namespace ur {
using Image=std::shared_ptr<__CVBuffer>;
using Display=std::function<void(Image,Timing,uint64_t)>;
using OnAudio=std::function<void(const Packet&,const uint8_t*,size_t)>;

// Wait for one completion, never drain the entire decoder to admit a frame.
// The short polling interval lets a closed session wake a blocked reader.
class DecodeSlots {
    dispatch_semaphore_t slots=dispatch_semaphore_create(3);
public:
    bool acquire(const Channel& channel) {
        const auto limit=nowUS()+2000000;
        while (channel.alive() && nowUS()<limit) {
            if (!dispatch_semaphore_wait(slots,dispatch_time(DISPATCH_TIME_NOW,20*NSEC_PER_MSEC))) {
                if (channel.alive()) return true;
                release();
                return false;
            }
        }
        return false;
    }
    void release() { dispatch_semaphore_signal(slots); }
};

// Entire receiver loop lives on one worker. Frame pointers never cross IPC.
class Decoder final {
    Link link;
    Display display;
    std::shared_ptr<StillFeedback> still;
    OnAudio onAudio;
    std::array<uint8_t,maxAudioPayload> audioBuf{};
    bool authentication=false;
    VTDecompressionSessionRef session=nullptr;
    CMVideoFormatDescriptionRef desc=nullptr;
    DecodeSlots capacity;
#ifdef UR_FLASH_LAB
    std::mutex canvasMutex;
    uint64_t canvasSeq=0;
    Image canvas;
    void decoded(Image image,Timing timing,uint64_t seq,uint64_t first,bool patchFrame);
    bool readPatch(const Packet& p,uint64_t first);
#endif
    bool useHdr() const noexcept;
    bool configure(const Packet &p);
    bool readFrame(const Packet &p,uint64_t first);
    bool readAudio(const Packet &p);
    bool accept(const Packet &p,uint64_t first,CMBlockBufferRef block,size_t bytes);
    void reset();
public:
    Decoder(Link link,Display display,std::shared_ptr<StillFeedback> still={},OnAudio onAudio={},
            bool authentication=false)
        : link(link),display(std::move(display)),still(std::move(still)),onAudio(std::move(onAudio)),
          authentication(authentication) {}
    ~Decoder() { reset(); }
    Decoder(const Decoder&)=delete;
    Decoder& operator=(const Decoder&)=delete;
    void run();
};
bool validSample(const uint8_t *data,size_t size,bool hevc,bool key);
}
