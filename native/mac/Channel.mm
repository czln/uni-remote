#include "Channel.hpp"
#include <cerrno>
#include <fcntl.h>
#include <sys/uio.h>

namespace ur {
bool Packet::validFrame(uint64_t expected,bool hevc) const {
    const uint64_t prefix=uint64_t(sets[0])+sets[1]+sets[2];
    return magic==Packet{}.magic && kind==video && seq==expected && capture && submit>=capture &&
        encoded>=submit && encoded-submit<30000000 && submit-capture<30000000 &&
        (!display || display<=capture) && size>=prefix+5 && size<=prefix+maxPayload &&
        sets[0]<=maxParameter && sets[1]<=maxParameter && sets[2]<=maxParameter &&
        ((sets[0] && sets[1] && (hevc ? !!sets[2] : !sets[2])) || (!prefix && expected!=1));
}

int Channel::openPair() {
    int pair[2];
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

void Channel::stop(int reason) {
    int old=state.load();
    while (old==waiting || old==running) {
        if (state.compare_exchange_weak(old,reason)) {
            if (fd>=0) shutdown(fd,SHUT_RDWR);
            break;
        }
    }
}
bool Channel::read(void *data,size_t length) {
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
