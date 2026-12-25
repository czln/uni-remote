// One decoded sample from the app's authenticated, read-only login channel.
// The calling app owns the returned descriptor. No rendering or input API.
#include "../Decoder.hpp"
#include "../LoginVisibility.hpp"
#include <new>

namespace {
struct Receiver {
    ur::Link channel;
    std::atomic<int> result{0};
    std::atomic_flag claimed=ATOMIC_FLAG_INIT;

    explicit Receiver(ur::StreamFormat format)
        :channel(std::make_shared<ur::Channel>(format,ur::Diagnostics::disabled)) {}

    void finish(int value) {
        int pending=0;
        if (result.compare_exchange_strong(pending,value))
            channel->stop(); // Wake a blocked reader only after publishing its result.
    }
};
using PreviewReceiverHandle=std::shared_ptr<Receiver>;
// The main thread owns the handle. Only the worker holds the receiver
// during asynchronous VT shutdown. Never wait on that worker from the UI.
PreviewReceiverHandle *active=nullptr;
}

#define UR_RECEIVER extern "C" __attribute__((visibility("default")))
UR_RECEIVER void *ur_preview_receiver(int width,int height,int *fd) {
    if (!fd) return nullptr;
    *fd=-1;
    if (!NSThread.isMainThread || active || width<16 || width>1920 || height<16 ||
        height>1080 || (width&1) || (height&1)) return nullptr;
    PreviewReceiverHandle receiver;
    try {
        receiver=std::make_shared<Receiver>(ur::StreamFormat{width,height,30,40000,true});
    } catch (const std::bad_alloc&) { return nullptr; }
    auto holder=std::unique_ptr<PreviewReceiverHandle>(new(std::nothrow) PreviewReceiverHandle(receiver));
    if (!holder) return nullptr;
    *fd=receiver->channel->openPair();
    if (*fd<0) return nullptr;
    active=holder.release();
    auto queue=dispatch_get_global_queue(QOS_CLASS_USER_INITIATED,0);
    const std::weak_ptr<Receiver> weak=receiver;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW,8*NSEC_PER_SEC),queue,^{
        if (auto pending=weak.lock()) pending->finish(ur::stalled);
    });
    dispatch_async(queue,^{
        @autoreleasepool {
            ur::Decoder decoder(receiver->channel,[receiver](ur::Image image,ur::Timing,uint64_t){
                if (receiver->claimed.test_and_set() || receiver->result.load()) return;
                // Decoder already checked the stream format and NV12 dimensions.
                receiver->finish(ur::loginDetail(image.get()) ? 1 : ur::blankLogin);
            });
            decoder.run();
            const int status=receiver->channel->status();
            receiver->finish(status<0 ? status : ur::ioError);
        }
    });
    return active;
}

UR_RECEIVER int ur_preview_received(void *ptr) {
    if (!NSThread.isMainThread || !ptr || ptr!=active) return ur::ioError;
    return (*active)->result.load();
}

UR_RECEIVER void ur_preview_release(void *ptr) {
    if (!NSThread.isMainThread || !ptr || ptr!=active) return;
    (*active)->finish(ur::ioError);
    delete active;
    active=nullptr;
}
