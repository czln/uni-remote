// Private A/B fixture. The pinned upstream translation unit is compiled
// verbatim from a temporary checkout snapshot. Never part of an app bundle.
#if !defined(UR_SUNSHINE_WINDOW) || (defined(UR_WINDOW_FIXTURE) == defined(UR_FIXTURE)) || defined(UR_SYSTEM_LOGIN_ONLY)
#error "Sunshine reference requires exactly one test source: owned window or synthetic NV12"
#endif
#import <Foundation/Foundation.h>
#include "src/platform/macos/vt_encoder.mm"
#include "Encoder.hpp"
#include <cstring>

namespace ur {
namespace {
// The pinned append_annexb() emits a four-byte prefix on EVERY HEVC NAL,
// including SEI. Reject unexpected three-byte prefixes, malformed headers
// and incomplete/duplicate parameter sets instead of losing a reference
// picture. Escaped 00 00 03 01 data and trailing payload zeros are preserved.
bool fromAnnexB(platf::vt_encoded_frame&& access,Frame& out) {
    auto& bytes=access.data;
    constexpr uint8_t marker[]={0,0,0,1};
    if (bytes.size()<7 || bytes.size()>maxPayload+3*(maxParameter+4) ||
        std::memcmp(bytes.data(),marker,sizeof(marker))) return false;
    uint32_t sets[3]={};
    size_t prefix=0,body=0,nals=0;
    unsigned expected=access.idr?3:0;
    bool video=false;
    for (size_t at=0;at<bytes.size();) {
        const size_t first=at+4;
        if (bytes.size()-at<7) return false;
        size_t next=bytes.size();
        for (size_t pos=first+2;pos<bytes.size();) {
            auto one=static_cast<uint8_t *>(std::memchr(bytes.data()+pos,1,bytes.size()-pos));
            if (!one) break;
            const size_t offset=size_t(one-bytes.data());
            if (!one[-1] && !one[-2]) {
                if (offset<first+3 || one[-3]) return false;
                next=offset-3;
                break;
            }
            pos=offset+1;
        }
        const size_t n=next-first;
        if (n<3 || (bytes[first]&0x80) || !(bytes[first+1]&7)) return false;
        const auto type=(bytes[first]>>1)&63u;
        if (expected) {
            const auto slot=3-expected;
            if (type!=32+slot || n>maxParameter) return false;
            sets[slot]=uint32_t(n);
            std::memmove(bytes.data()+prefix,bytes.data()+first,n);
            prefix+=n;
            --expected;
        } else {
            if (++nals>4096 || (type>=32 && type<=34)) return false;
            if (type<=31) {
                if (access.idr!=(type>=16 && type<=21)) return false;
                video=true;
            }
            body+=4+n;
            if (body>maxPayload) return false;
            const auto length=CFSwapInt32HostToBig(uint32_t(n));
            std::memcpy(bytes.data()+at,&length,sizeof(length));
        }
        at=next;
    }
    if (expected || !video) return false;
    // Non-IDR frames need no additional payload copy. For IDR frames the
    // three discarded prefixes leave one 12-byte hole before the picture.
    if (prefix) {
        std::memmove(bytes.data()+prefix,bytes.data()+prefix+12,body);
        bytes.resize(prefix+body);
    }
    std::memcpy(out.sets,sets,sizeof(sets));
    out.bytes=std::move(bytes);
    return true;
}

// The tracker can deliver inline, deliver later, discard its sink on failure,
// or silently invalidate outstanding sinks on stop. One shared ticket owns
// one admission slot across every copy of the callback.
struct Output {
    std::atomic<bool>& failed;
    std::atomic<unsigned>& dropped;
    OnFrame& send;
    OnDrop& drop;
    dispatch_semaphore_t capacity;
    std::atomic<bool> stopping{false};
};
struct Ticket {
    Output& state;
    Frame timing;
    bool forceSync;
    bool received=false;
    Ticket(Output& output,Frame frame,bool key):state(output),timing(std::move(frame)),forceSync(key){}
    ~Ticket() {
        if (!received && !state.stopping) {
            ++state.dropped;
            // A dropped output is terminal for the upstream tracker. Never
            // fabricate a packet, retry it with another encoder or hang on
            // a static screen that won't generate a subsequent input.
            if (!state.failed.exchange(true) && state.drop) state.drop(timing.index);
        }
        dispatch_semaphore_signal(state.capacity);
    }
    void receive(platf::vt_encoded_frame&& access) {
        if (received || state.stopping || state.failed || access.frame_index!=timing.index ||
            (forceSync && !access.idr)) return;
        timing.encoded=nowUS();
        if (!fromAnnexB(std::move(access),timing)) return;
        received=true;
        state.send(std::move(timing));
    }
};
platf::vt_frame_sink_t makeSink(Output& state,Frame timing,bool key) {
    return [ticket=std::make_shared<Ticket>(state,std::move(timing),key)](platf::vt_encoded_frame&& access) {
        @autoreleasepool {ticket->receive(std::move(access));}
    };
}
}

#ifndef UR_REFERENCE_CPU_TESTS
struct Encoder::Reference {
    // Destruction order matters: upstream discards pending sinks, drains VT
    // and invalidates its session before the callback state is destroyed.
    Output output;
    vt_compression_session_t upstream;
    explicit Reference(Encoder& owner)
        :output{owner.error,owner.dropped,owner.callback,owner.onDrop,owner.capacity} {}
    ~Reference() {output.stopping=true;}
};

Encoder::Encoder(StreamFormat f,OnFrame send,OnDrop drop)
    :format(f),callback(std::move(send)),onDrop(std::move(drop)) {}
Encoder::~Encoder() {finish();}

bool Encoder::open() {
    const auto [w,h,fps,kbps,hevc,hdr]=format;
    if (reference || !hevc || hdr || !callback || error || lastInput ||
        w<16 || h<16 || w>3840 || h>2160 || w%2 || h%2 ||
        (fps!=60 && fps!=120) || kbps<500 || kbps>160000) return false;
    auto state=std::make_unique<Reference>(*this);
    if (!state->upstream.init(kCMVideoCodecType_HEVC,{w,h,fps,kbps,1},{},std::nullopt)) return false;
    reference=std::move(state);
    return true;
}

bool Encoder::encode(CVPixelBufferRef image,uint64_t index,uint64_t display,uint64_t capture,uint64_t deadline) {
    if (!reference || error || !image || index<=lastInput) return false;
    if (CVPixelBufferGetWidth(image)!=size_t(format.width) ||
        CVPixelBufferGetHeight(image)!=size_t(format.height) ||
        CVPixelBufferGetPixelFormatType(image)!=kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange) {
        error=true;
        return false;
    }

    // Use the same external two-slot admission policy as Encoder.mm. Once
    // admitted, Sunshine controls its own timeline, in-flight limit, rate
    // control, keyframe policy and synchronous first-frame confirmation.
    const auto now=nowUS();
    const auto wait=deadline>now?std::min<uint64_t>(deadline-now,350000/format.fps):0;
    if (dispatch_semaphore_wait(capacity,dispatch_time(DISPATCH_TIME_NOW,wait*1000))) return false;
    if (error) {dispatch_semaphore_signal(capacity);return false;}
    const auto submit=nowUS();
    lastInput=index;
    const bool key=requireSync.exchange(false);
    auto sink=makeSink(reference->output,{index,display,capture,submit,0,{},{}},key);
    cv_pixel_buffer_ptr retained(CVPixelBufferRetain(image),CVPixelBufferRelease);
    const bool accepted=reference->upstream.encode(nullptr,nullptr,std::move(retained),index,key,std::move(sink));
    if (!accepted) error=true;
    return accepted && !error;
}

bool Encoder::setRate(int) {return false;}
void Encoder::finish() {reference.reset();}
#endif
}
