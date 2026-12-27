#include "Channel.hpp"
#include <cerrno>
#include <fcntl.h>
#include <sys/uio.h>
#ifdef UR_LAN_RECEIVER
#include <sys/stat.h>
#include <sys/un.h>
#endif

namespace ur {
#ifdef UR_LAN_RECEIVER
bool Channel::adoptReceiver() {
    constexpr int stream=3;
    struct stat info{};
    int type=0;
    socklen_t len=sizeof(type);
    sockaddr_un local{},peer{};
    socklen_t here=sizeof(local),there=sizeof(peer);
    // Both ends of socketpair are unnamed. Reject listening sockets, FIFO,
    // named Unix sockets, datagrams and IP streams before reading any bytes.
    if (fd>=0 || status()!=waiting || !stats.enabled() ||
        fstat(stream,&info) || !S_ISSOCK(info.st_mode) ||
        getsockopt(stream,SOL_SOCKET,SO_TYPE,&type,&len) || len!=sizeof(type) || type!=SOCK_STREAM ||
        getsockname(stream,reinterpret_cast<sockaddr*>(&local),&here) ||
        getpeername(stream,reinterpret_cast<sockaddr*>(&peer),&there) ||
        local.sun_family!=AF_UNIX || peer.sun_family!=AF_UNIX ||
        local.sun_path[0] || peer.sun_path[0]) return false;
    const int flags=fcntl(stream,F_GETFL);
    int yes=1,buffer=256*1024;
    timeval timeout{2,0},silence{8,0};
    if (flags<0 || (flags&O_ACCMODE)!=O_RDWR ||
        fcntl(stream,F_SETFD,FD_CLOEXEC) || fcntl(stream,F_SETFL,flags&~O_NONBLOCK) ||
        setsockopt(stream,SOL_SOCKET,SO_NOSIGPIPE,&yes,sizeof yes) ||
        setsockopt(stream,SOL_SOCKET,SO_SNDTIMEO,&timeout,sizeof timeout) ||
        setsockopt(stream,SOL_SOCKET,SO_RCVTIMEO,&silence,sizeof silence)) return false;
    setsockopt(stream,SOL_SOCKET,SO_SNDBUF,&buffer,sizeof buffer);
    setsockopt(stream,SOL_SOCKET,SO_RCVBUF,&buffer,sizeof buffer);
    fd=stream;
    return true;
}
#else
int Channel::openPair() {
    int pair[2];
#ifdef UR_DIRECT_TLS
    if (direct) return -1;
#endif
    if (fd>=0 || socketpair(AF_UNIX,SOCK_STREAM,0,pair)) return -1;
    int yes=1, buffer=256*1024;
    struct timeval timeout={2,0}, silence={8,0};
    fd=pair[0];
    for (int s : pair) {
        fcntl(s,F_SETFD,FD_CLOEXEC);
        setsockopt(s,SOL_SOCKET,SO_SNDBUF,&buffer,sizeof buffer);
        setsockopt(s,SOL_SOCKET,SO_RCVBUF,&buffer,sizeof buffer);
    }
    if (setsockopt(fd,SOL_SOCKET,SO_NOSIGPIPE,&yes,sizeof yes) ||
        setsockopt(fd,SOL_SOCKET,SO_SNDTIMEO,&timeout,sizeof timeout) ||
        setsockopt(fd,SOL_SOCKET,SO_RCVTIMEO,&silence,sizeof silence)) {
        close(pair[1]);
        return -1;
    }
    return pair[1];
}
#endif

void Channel::stop(int reason) {
    if (state.transitionStop(reason)) {
#ifdef UR_DIRECT_TLS
        if (direct) direct->stop(reason);
#endif
        if (fd>=0) shutdown(fd,SHUT_RDWR);
    }
}
bool Channel::read(void *data,size_t length) {
#ifdef UR_DIRECT_TLS
    if (direct) return readDirectExact(*direct,state,data,length);
#endif
    uint8_t *dst=static_cast<uint8_t*>(data);
    while (length && alive()) {
        ssize_t n=::read(fd,dst,length);
        if (n<0 && errno==EINTR) continue;
        if (n<=0) { stop(n<0 && errno==EAGAIN ? stalled : ioError); return false; }
        dst+=n;
        length-=n;
    }
    return !length && alive();
}
bool Channel::header(Packet &p) {
#if defined(UR_DIRECT_TLS) && !defined(UR_FLASH_LAB) && !defined(UR_LAN_RECEIVER)
    if (direct) return readDirectHeader(*direct,state,p);
#endif
    if (!read(&p,sizeof p)) return false;
#ifdef UR_LAN_RECEIVER
    // A desktop fixture never carries recovery or login packets. Decoder
    // validates frame order, size, parameter sets and the complete sample.
    if ((p.kind!=video && p.kind!=pong) || p.input>UINT32_MAX || p.encoded>INT64_MAX/2 ||
        (p.kind==pong && (!p.seq || p.seq>nowUS() || !p.display || p.capture<p.display ||
            p.capture>INT64_MAX/2 || p.submit || p.encoded || p.input))) {
        stop(badMessage);
        return false;
    }
#endif
#ifdef UR_FLASH_LAB
    if (p.kind==patch) {
      if (trial && trial->patches() && p.magic==Packet{}.magic &&
        p.size>=16 && p.size<=flash::maxTilePayload && p.seq>1 &&
        (uint64_t(p.sets[0])|(uint64_t(p.sets[1])<<32))==p.seq-1 && !p.sets[2] &&
        p.capture && p.submit>=p.capture && p.encoded>=p.submit &&
        p.encoded-p.capture<30000000 && (!p.display || p.display<=p.capture) && !p.input) return true;
      stop(badMessage);
      return false;
    }
#endif
    if (!validPacketHeader(p)) {
        stop(badMessage);
        return false;
    }
    return true;
}
bool Channel::send(Packet p,const uint8_t *bytes) {
#ifdef UR_DIRECT_TLS
    if (direct) {
        const bool control=(p.kind==ping || p.kind==pong || p.kind==ack
#ifdef UR_FLASH_LAB
                            || p.kind==canvasReady
#endif
        );
        if (control) {
            const size_t payloadLen=bytes ? static_cast<size_t>(p.size) : 0;
            std::vector<uint8_t> framed(sizeof(Packet)+payloadLen);
            std::lock_guard<std::mutex> lock(controlWriteLock);
            if (!state.alive()) return false;
            if (needsControlTimestamp(p.kind)) stampControlPacket(p,nowUS());
            std::memcpy(framed.data(),&p,sizeof(p));
            if (payloadLen) std::memcpy(framed.data()+sizeof(p),bytes,payloadLen);
            if (!direct->sendOwned(std::move(framed),/*priority=*/true)) {
                stopDirect(*direct,state,ioError);
                return false;
            }
            return state.alive();
        }
        return sendDirectPacket(*direct,state,writeLock,p,bytes,nowUS);
    }
#endif
    std::lock_guard lock(writeLock);
    if (needsControlTimestamp(p.kind)) stampControlPacket(p,nowUS());
    struct iovec vec[]={{&p,sizeof p},{const_cast<uint8_t*>(bytes),p.size}};
    int count=bytes ? 2:1, index=0;
    while (alive() && index<count) {
        ssize_t written=writev(fd,vec+index,count-index);
        if (written<0 && errno==EINTR) continue;
        if (written<=0) { stop(ioError); return false; }
        size_t n=written;
        while (index<count && n>=vec[index].iov_len) n-=vec[index++].iov_len;
        if (index<count && n) {
            vec[index].iov_base=static_cast<uint8_t*>(vec[index].iov_base)+n;
            vec[index].iov_len-=n;
        }
    }
    return index==count;
}
#ifdef UR_DIRECT_TLS
AudioSendResult Channel::sendAudio(const Packet &p,const void *bytes) {
    if (!p.validAudio() || !bytes) return AudioSendResult::dropped;
    if (direct) return sendDirectAudio(*direct,state,audioWriteLock,p,bytes);
    if (!state.alive() || fd<0) return AudioSendResult::closed;
    // Legacy AF_UNIX socketpair fallback: drop without blocking if the video
    // writer currently holds writeLock or if the socket send buffer is backed up.
    std::unique_lock<std::mutex> lock(writeLock,std::try_to_lock);
    if (!lock.owns_lock()) return AudioSendResult::dropped;
    if (!state.alive() || fd<0) return AudioSendResult::closed;
    int queued=0;
    socklen_t qlen=sizeof(queued);
    if (getsockopt(fd,SOL_SOCKET,SO_NWRITE,&queued,&qlen)==0 && queued>64*1024) {
        return AudioSendResult::dropped;
    }
    Packet hdr=p;
    struct iovec vec[]={{&hdr,sizeof hdr},{const_cast<void*>(bytes),hdr.size}};
    int index=0;
    while (alive() && index<2) {
        ssize_t written=writev(fd,vec+index,2-index);
        if (written<0 && errno==EINTR) continue;
        if (written<=0) {
            if (index==0 && vec[0].iov_len==sizeof(hdr) && (errno==EAGAIN || errno==EWOULDBLOCK)) {
                return AudioSendResult::dropped;
            }
            stop(ioError);
            return AudioSendResult::closed;
        }
        size_t n=static_cast<size_t>(written);
        while (index<2 && n>=vec[index].iov_len) n-=vec[index++].iov_len;
        if (index<2 && n) {
            vec[index].iov_base=static_cast<uint8_t*>(vec[index].iov_base)+n;
            vec[index].iov_len-=n;
        }
    }
    return index==2 ? AudioSendResult::sent : AudioSendResult::closed;
}
#endif
}
