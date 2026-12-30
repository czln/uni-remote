#define __STDC_WANT_LIB_EXT1__ 1
#import "VideoRelay.h"
#include "../Channel.hpp"
#include <algorithm>
#include <cerrno>
#include <cstring>
#include <fcntl.h>
#include <sys/stat.h>
#include <sys/un.h>

namespace {
constexpr size_t chunkLimit=64*1024;
constexpr size_t headerSize=sizeof(ur::Packet);
static_assert(headerSize==72);

bool localStream(int fd) {
    struct stat st{};
    int type=0;
    socklen_t length=sizeof type;
    if (fd<0 || fstat(fd,&st) || !S_ISSOCK(st.st_mode) ||
        getsockopt(fd,SOL_SOCKET,SO_TYPE,&type,&length) || type!=SOCK_STREAM) return false;
    // Both ends must be anonymous local stream sockets, not files, pipes,
    // listeners, filesystem socket names, datagrams or network connections.
    sockaddr_un local{},remote{};
    socklen_t a=sizeof local,b=sizeof remote;
    return !getsockname(fd,(sockaddr *)&local,&a) && !getpeername(fd,(sockaddr *)&remote,&b) &&
        local.sun_family==AF_UNIX && !local.sun_path[0] &&
        remote.sun_family==AF_UNIX && !remote.sun_path[0];
}

void closeChannel(NSFileHandle *handle) {
    [handle closeAndReturnError:nil];
}

// Preserve partial headers until validated. Body bytes go through without
// decompressing them or buffering an entire frame. No login input timing
// marker may be carried on this stream.
struct Frames {
    uint8_t bytes[chunkLimit];
    size_t saved=0;
    uint32_t left=0;
    uint64_t sent=0,acked=0,lastPing=0,lastPong=0,pingEpoch=0;
    unsigned pings=0;

    bool parse(size_t length,size_t& consumed) {
        consumed=0;
        while (consumed<length) {
            if (left) {
                const size_t n=std::min<size_t>(left,length-consumed);
                consumed+=n;
                left-=n;
                if (!left) ++sent;
                continue;
            }
            if (length-consumed<headerSize) break;
            ur::Packet p;
            memcpy(&p,bytes+consumed,headerSize);
            if (p.kind==ur::pong) {
                const ur::Packet expected{.kind=ur::pong,.seq=p.seq,.display=p.display,.capture=p.capture};
                if (!p.display || p.capture<p.display || p.seq<=lastPong || p.seq>lastPing ||
                    memcmp(&p,&expected,headerSize)) return false;
                lastPong=p.seq;
            } else {
                if (p.input || !p.validFrame(sent+1,true)) return false;
                left=p.size;
            }
            consumed+=headerSize;
        }
        return true;
    }

    bool accept(const ur::Packet& p) {
        // Compare the full header, including all unused fields. Do not treat
        // unrecognized traffic as input to the graphical process.
        const ur::Packet expected{.kind=p.kind,.seq=p.seq};
        if (!p.seq || memcmp(&p,&expected,headerSize)) return false;
        if (p.kind==ur::ack) {
            if (p.seq!=acked+1 || p.seq>sent) return false;
            acked=p.seq;
            return true;
        }
        if (p.kind!=ur::ping || p.seq<=lastPing || p.seq>INT64_MAX/2) return false;
        // The viewer pulses twice per second. Leave room for scheduling jitter.
        const auto now=ur::nowUS();
        if (now-pingEpoch>=1000000) { pingEpoch=now;pings=0; }
        if (++pings>12) return false;
        lastPing=p.seq;
        return true;
    }
};
}

@implementation URVideoRelay {
    nw_connection_t _video;
    NSFileHandle *_handle;
    dispatch_queue_t _queue;
    dispatch_block_t _ended;
    dispatch_source_t _reader,_writer;
    int _fd;
    bool _started,_stopped,_readPaused,_writePaused;
    Frames _frames;
    ur::Packet _feedback;
    size_t _received,_written;
}

- (instancetype)initWithVideo:(nw_connection_t)video channel:(NSFileHandle *)channel
                        queue:(dispatch_queue_t)queue ended:(dispatch_block_t)ended {
    if (!(self=[super init])) return nil;
    if (!video || !channel || !queue || !ended) return nil;
    int fd=-1;
    @try { fd=channel.fileDescriptor; } @catch (NSException *) { return nil; }
    if (!localStream(fd)) return nil;
    // Darwin stream socket writes can block on a full AF_UNIX socket even
    // with MSG_DONTWAIT. Never stall the broker queue or prevent cancellation.
    const int flags=fcntl(fd,F_GETFL,0);
    int yes=1;
    if (flags<0 || fcntl(fd,F_SETFL,flags|O_NONBLOCK) ||
        setsockopt(fd,SOL_SOCKET,SO_NOSIGPIPE,&yes,sizeof yes)) return nil;
    _video=video;
    _fd=fd;
    _handle=channel;
    _queue=queue;
    _ended=[ended copy];
    return self;
}

- (void)start {
    if (_started || _stopped) return;
    _started=true;
    _reader=dispatch_source_create(DISPATCH_SOURCE_TYPE_READ,_fd,0,_queue);
    _writer=dispatch_source_create(DISPATCH_SOURCE_TYPE_WRITE,_fd,0,_queue);
    NSFileHandle *handle=_handle;
    __block unsigned remaining=2;
    dispatch_block_t cleanup=^{ if (!--remaining) closeChannel(handle); };
    // Closing before the final cancellation handler can race libdispatch's
    // descriptor monitor with an unrelated recycled file descriptor.
    dispatch_source_set_cancel_handler(_reader,cleanup);
    dispatch_source_set_cancel_handler(_writer,cleanup);
    __weak URVideoRelay *weakSelf=self;
    dispatch_source_set_event_handler(_reader,^{ [weakSelf forwardVideo]; });
    dispatch_source_set_event_handler(_writer,^{ [weakSelf writeFeedback]; });
    _writePaused=true;
    dispatch_activate(_reader);
    // The initially suspended writer is resumed only on local EAGAIN.
    [self receiveFeedback];
}

// Read on the same serial queue that validates consecutive video ACKs.
- (uint64_t)acknowledged { return _frames.acked; }

- (void)forwardVideo {
    if (_stopped || _readPaused) return;
    ssize_t n;
    do {
        n=recv(_fd,_frames.bytes+_frames.saved,chunkLimit-_frames.saved,MSG_DONTWAIT);
    } while (n<0 && errno==EINTR);
    if (n<0 && (errno==EAGAIN || errno==EWOULDBLOCK)) return;
    if (n<=0) return [self finish];
    const size_t length=_frames.saved+size_t(n);
    size_t consumed=0;
    if (!_frames.parse(length,consumed)) return [self finish];
    _frames.saved=length-consumed;
    if (!consumed) return;
    dispatch_data_t bytes=dispatch_data_create(_frames.bytes,consumed,_queue,DISPATCH_DATA_DESTRUCTOR_DEFAULT);
    if (!bytes) return [self finish];
    if (_frames.saved) memmove(_frames.bytes,_frames.bytes+consumed,_frames.saved);
    // At most one bounded send is pending. Do not read any more until
    // Network.framework has processed that chunk.
    _readPaused=true;
    dispatch_suspend(_reader);
    __weak URVideoRelay *weakSelf=self;
    dispatch_queue_t queue=_queue;
    nw_connection_send(_video,bytes,NW_CONNECTION_DEFAULT_MESSAGE_CONTEXT,true,^(nw_error_t error) {
        dispatch_async(queue,^{
            URVideoRelay *relay=weakSelf;
            if (!relay || relay->_stopped) return;
            if (error) return [relay finish];
            relay->_readPaused=false;
            dispatch_resume(relay->_reader);
        });
    });
}

- (void)receiveFeedback {
    if (_stopped) return;
    __weak URVideoRelay *weakSelf=self;
    dispatch_queue_t queue=_queue;
    nw_connection_receive(_video,1,uint32_t(headerSize-_received),
        ^(dispatch_data_t bytes,nw_content_context_t context,bool complete,nw_error_t error){
            const bool eof=complete && (!context || nw_content_context_get_is_final(context));
            dispatch_async(queue,^{
                URVideoRelay *relay=weakSelf;
                if (!relay || relay->_stopped) return;
                if (error || eof || !bytes) return [relay finish];
                const void *data=nullptr;
                size_t n=0;
                __attribute__((objc_precise_lifetime)) dispatch_data_t mapped=dispatch_data_create_map(bytes,&data,&n);
                if (!mapped || !n || n>headerSize-relay->_received) return [relay finish];
                memcpy((uint8_t *)&relay->_feedback+relay->_received,data,n);
                relay->_received+=n;
                if (relay->_received!=headerSize) return [relay receiveFeedback];
                if (!relay->_frames.accept(relay->_feedback)) return [relay finish];
                [relay writeFeedback];
            });
        });
}

- (void)writeFeedback {
    if (_stopped || _received!=headerSize) return;
    while (_written<headerSize) {
        const auto n=send(_fd,(const uint8_t *)&_feedback+_written,headerSize-_written,
                          MSG_DONTWAIT|MSG_NOSIGNAL);
        if (n<0 && errno==EINTR) continue;
        if (n<0 && (errno==EAGAIN || errno==EWOULDBLOCK)) {
            if (_writePaused) {
                _writePaused=false;
                dispatch_resume(_writer);
            }
            return;
        }
        if (n<=0) return [self finish];
        _written+=size_t(n);
    }
    if (!_writePaused) {
        _writePaused=true;
        dispatch_suspend(_writer);
    }
    // Do not request another network packet until this one is fully drained.
    _written=0;
    _received=0;
    [self receiveFeedback];
}

- (void)finish {
    if (_stopped) return;
    dispatch_block_t notify=_ended;
    [self stop];
    notify();
}

- (void)stop {
    if (_stopped) return;
    _stopped=true;
    _ended=nil;
    _video=nil;
    if (_started) {
        shutdown(_fd,SHUT_RDWR);
        dispatch_source_cancel(_reader);
        dispatch_source_cancel(_writer);
        if (_readPaused) dispatch_resume(_reader);
        if (_writePaused) dispatch_resume(_writer);
        _reader=nil;
        _writer=nil;
    } else if (_handle) closeChannel(_handle);
    _handle=nil;
    // Retain no previous login frame fragments after session teardown.
    memset_s(_frames.bytes,sizeof _frames.bytes,0,sizeof _frames.bytes);
    memset_s(&_feedback,sizeof _feedback,0,sizeof _feedback);
}

- (void)dealloc { [self stop]; }
@end
