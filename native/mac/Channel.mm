#include "Channel.hpp"
#include <cerrno>
#include <fcntl.h>
#include <sys/uio.h>
#ifdef UR_LAN_RECEIVER
#include <sys/stat.h>
#include <sys/un.h>
#endif

namespace ur {
bool Packet::validFrame(uint64_t expected,bool hevc) const {
    const uint64_t prefix=uint64_t(sets[0])+sets[1]+sets[2];
    return magic==Packet{}.magic && kind==video && seq==expected && capture && submit>=capture &&
        encoded>=submit && encoded-submit<30000000 && submit-capture<30000000 &&
        (!display || display<=capture) && size>=prefix+5 && size<=prefix+maxPayload &&
        sets[0]<=maxParameter && sets[1]<=maxParameter && sets[2]<=maxParameter &&
        ((sets[0] && sets[1] && (hevc ? !!sets[2] : !sets[2])) || (!prefix && expected!=1));
}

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
    int old=state.load();
    while (old==waiting || old==running) {
        if (state.compare_exchange_weak(old,reason)) {
#ifdef UR_DIRECT_TLS
            if (direct) direct->stop(reason);
#endif
            if (fd>=0) shutdown(fd,SHUT_RDWR);
            break;
        }
    }
}
bool Channel::read(void *data,size_t length) {
#ifdef UR_DIRECT_TLS
    if (direct) {
        if (!alive()) return false;
        if (!length) return true;
        int reason=ioError;
        if (!direct->read(data,length,&reason)) {
            stop(reason);
            return false;
        }
        return alive();
    }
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
    if (p.magic!=Packet{}.magic || (p.kind!=video && (p.size || p.sets[0] || p.sets[1] || p.sets[2]))) {
        stop(badMessage);
        return false;
    }
    return true;
}
bool Channel::send(Packet p,const uint8_t *bytes) {
    std::lock_guard lock(writeLock);
    if (p.kind==ping) p.seq=nowUS();
    if (p.kind==pong) p.capture=nowUS();
#ifdef UR_DIRECT_TLS
    if (direct) {
        if (!alive()) return false;
        const size_t payloadLen=bytes ? p.size : 0;
        if (!direct->send(&p,sizeof p,bytes,payloadLen)) {
            stop(ioError);
            return false;
        }
        return alive();
    }
#endif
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
}
