// Generated NV12 only. The optional loopback test returns our own packet
// for decoding, byte-checked before it reaches the hardware decoder.
#include "Decoder.hpp"
#include "LoginVisibility.hpp"
#include "Preview.hpp"
#include <cstdio>
#include <fcntl.h>
#include <unistd.h>

namespace {
ur::Image synthetic(ur::StreamFormat format,bool rectangle) {
    CVPixelBufferRef buffer=nullptr;
    NSDictionary *attrs=@{(__bridge id)kCVPixelBufferIOSurfacePropertiesKey:@{}};
    if (CVPixelBufferCreate(nullptr,format.width,format.height,
            kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
            (__bridge CFDictionaryRef)attrs,&buffer)) return {};
    ur::Image image(buffer,CVPixelBufferRelease);
    if (CVPixelBufferLockBaseAddress(buffer,0)) return {};
    for (size_t plane=0;plane<2;++plane) {
        auto base=static_cast<uint8_t *>(CVPixelBufferGetBaseAddressOfPlane(buffer,plane));
        const auto stride=CVPixelBufferGetBytesPerRowOfPlane(buffer,plane);
        const auto height=CVPixelBufferGetHeightOfPlane(buffer,plane);
        memset(base,128,stride*height);
        if (rectangle && plane==0)
            for (size_t y=height/4;y<3*height/4;++y)
                memset(base+y*stride+format.width/4,220,format.width/2);
    }
    if (CVPixelBufferUnlockBaseAddress(buffer,0)) return {};
    return image;
}

} // namespace

std::vector<uint8_t> URSyntheticPacket(preview::Size size,bool rectangle) {
    const ur::StreamFormat format{size.width,size.height,30,40000,true};
    const auto image=synthetic(format,rectangle);
    if (!image) return {};
    ur::LoginCaptureGuard source;
    const auto decision=source.observe(ur::loginDetail(image.get()));
    using Capture=ur::LoginCaptureGuard::Action;
    if (rectangle ? decision!=Capture::encode :
        (decision!=Capture::startDeadline || !source.expire())) return {};

    // Deliberately replay even the rejected synthetic gray sample to check
    // the viewer independently. No rejected image is forwarded in the app.
    ur::Frame frame;
    ur::Encoder encoder(format,[&](ur::Frame&& encoded){ frame=std::move(encoded); });
    if (!encoder.open() || !encoder.encode(image.get(),1,0,ur::nowUS(),0)) return {};
    encoder.finish();
    if (encoder.failed() || encoder.drops() || frame.index!=1 || frame.bytes.empty()) return {};
    ur::Packet p{.kind=ur::video,.seq=frame.index,.capture=frame.capture,
                 .submit=frame.submit,.encoded=frame.encoded,.size=uint32_t(frame.bytes.size())};
    memcpy(p.sets,frame.sets,sizeof p.sets);
    if (!p.validFrame(1,true)) return {};

    std::vector<uint8_t> bytes(sizeof p+frame.bytes.size());
    memcpy(bytes.data(),&p,sizeof p);
    memcpy(bytes.data()+sizeof p,frame.bytes.data(),frame.bytes.size());
    return bytes;
}

bool URCheckSyntheticPacket(preview::Size size,const std::vector<uint8_t>& bytes,bool rectangle) {
    if (bytes.size()<=sizeof(ur::Packet) || bytes.size()>65536) return false;
    const ur::StreamFormat format{size.width,size.height,30,40000,true};
    auto link=std::make_shared<ur::Channel>(format,ur::Diagnostics::disabled);
    const int peer=link->openPair(); // AF_UNIX socketpair, no bind/listen/connect.
    if (peer<0) return false;
    const bool sent=fcntl(peer,F_SETFL,O_NONBLOCK)==0 &&
                    write(peer,bytes.data(),bytes.size())==ssize_t(bytes.size());
    std::atomic<bool> checked=false;
    if (sent) {
        ur::Decoder decoder(link,[&](ur::Image decoded,ur::Timing,uint64_t seq){
            ur::LoginVisibility viewer;
            const auto action=viewer.decoded(seq,ur::loginDetail(decoded.get()));
            using View=ur::LoginVisibility::Action;
            checked=seq==1 && !viewer.visible() && (rectangle ? action==View::draw :
                (action==View::startDeadline && viewer.expire(seq)));
            link->stop(); // Wake Decoder::run even on an unexpected result.
        });
        decoder.run();
    } // Decoder drains its asynchronous callbacks before the channel closes.
    close(peer);
    return checked && link->status()==ur::stopped;
}

#if !UR_TEST_ANONYMOUS_XPC
int main() {
    alarm(12); // A missing asynchronous decoder callback must not hang the proof.
    @autoreleasepool {
        constexpr preview::Size size{1920,1080};
        for (bool rectangle:{false,true}) {
            if (!URCheckSyntheticPacket(size,URSyntheticPacket(size,rectangle),rectangle)) {
                std::fputs("FAIL synthetic HEVC replay\n",stderr);
                return 1;
            }
        }
        std::puts("PASS synthetic HEVC gray blocked, plain rectangle eligible to draw. "
                  "No real login, password field, presentation or input verified.");
    }
}
#endif
