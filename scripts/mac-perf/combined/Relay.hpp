#pragma once
// Test-only byte stream between two already-open local socketpairs.
// No parsing, message boundaries, persistence or access to IP sockets.
#include <atomic>
#include <cerrno>
#include <cstdint>
#include <fcntl.h>
#include <memory>
#include <mutex>
#include <new>
#include <poll.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <thread>
#include <time.h>
#include <unistd.h>

namespace bench {
namespace relay_detail {
inline uint64_t nowUS() { return clock_gettime_nsec_np(CLOCK_UPTIME_RAW)/1000; }

// Match replay-delay.cjs. Each delay starts at the end of recv(). Recheck
// the actual send time as a wakeup can itself arrive during a blackout.
constexpr uint64_t due(uint64_t ready,uint64_t now,uint64_t origin,bool controlled) {
    const auto t=ready>now?ready:now;
    if (!controlled || t<origin) return t;
    const auto cycle=(t-origin)%12000000;
    if (cycle>=6040000 && cycle<6360000) return t+(6360000-cycle);
    const auto slot=cycle%250000;
    return slot<185000?t:t+(250000-slot);
}

inline bool localStream(int fd,struct stat &id) {
    int kind=0;
    socklen_t len=sizeof(kind);
    sockaddr_storage peer{};
    socklen_t size=sizeof(peer);
    return fd>=0 && !fstat(fd,&id) && S_ISSOCK(id.st_mode) &&
        !getsockopt(fd,SOL_SOCKET,SO_TYPE,&kind,&len) && kind==SOCK_STREAM &&
        !getpeername(fd,reinterpret_cast<sockaddr*>(&peer),&size) && peer.ss_family==AF_UNIX;
}

inline bool transient() { return errno==EAGAIN || errno==EWOULDBLOCK || errno==EINTR; }

// Each lane owns exactly 1 MiB of payload space. At the limit pause reads
// until space becomes available, retaining order even across partial writes.
struct Lane {
    struct Block { uint8_t bytes[32768]; size_t pos,size; uint64_t ready; };
    static constexpr unsigned slots=32;
    Block ring[slots];
    unsigned head=0,count=0;
    bool eof=false;

    bool receive(int fd) {
        auto &b=ring[(head+count)%slots];
        const auto n=recv(fd,b.bytes,sizeof b.bytes,MSG_DONTWAIT);
        if (n<0) return transient();
        if (!n) {eof=true;return true;}
        b.ready=nowUS()+2000;
        b.pos=0;b.size=size_t(n);
        ++count;
        return true;
    }
    bool sendReady(int fd,uint64_t origin,bool controlled) {
        while (count) {
            auto &b=ring[head];
            const auto now=nowUS();
            if (due(b.ready,now,origin,controlled)>now) break;
            const auto n=send(fd,b.bytes+b.pos,b.size-b.pos,MSG_DONTWAIT|MSG_NOSIGNAL);
            if (n<0) return transient();
            if (!n) return false;
            b.pos+=size_t(n);
            if (b.pos!=b.size) break;
            head=(head+1)%slots;
            --count;
        }
        return true;
    }
};
}

class Relay {
    std::mutex lifecycle;
    std::thread worker;
    std::atomic<bool> stopping=false,bad=false;
    int endpoint[2]={-1,-1},wake[2]={-1,-1},flags[2]={-1,-1};
    std::unique_ptr<relay_detail::Lane[]> lanes;

    void release() {
        for (int i=0;i<2;i++) {
            if (flags[i]>=0 && !(flags[i]&O_NONBLOCK)) fcntl(endpoint[i],F_SETFL,flags[i]);
            if (endpoint[i]>=0) close(endpoint[i]);
            flags[i]=endpoint[i]=-1;
        }
        for (int &fd:wake) {if (fd>=0) close(fd);fd=-1;}
        lanes.reset();
    }

    bool pump(uint64_t origin,bool controlled) {
        using namespace relay_detail;
        while (!stopping) {
            pollfd io[3]={{endpoint[0],0,0},{endpoint[1],0,0},{wake[0],POLLIN,0}};
            int timeout=-1;
            const auto now=nowUS();
            for (int i=0;i<2;i++) {
                const auto &lane=lanes[i];
                if (!lane.eof && lane.count<Lane::slots) io[i].events|=POLLIN;
                if (!lane.count) {
                    if (lane.eof) return false;
                    continue;
                }
                const auto at=due(lane.ring[lane.head].ready,now,origin,controlled && !i);
                if (at<=now) io[1-i].events|=POLLOUT;
                else {
                    const int ms=int((at-now+999)/1000);
                    if (timeout<0 || ms<timeout) timeout=ms;
                }
            }
            const int rc=poll(io,3,timeout);
            if (stopping || io[2].revents) return true;
            if (rc<0) {if (errno==EINTR) continue;return false;}
            for (int i=0;i<2;i++) {
                const auto events=io[i].revents;
                if (events&(POLLERR|POLLNVAL)) return false;
                if ((events&POLLOUT) && !lanes[1-i].sendReady(endpoint[i],origin,controlled && i==1)) return false;
                if ((events&(POLLIN|POLLHUP)) && (io[i].events&POLLIN) && !lanes[i].receive(endpoint[i])) return false;
                if ((events&POLLHUP) && !(io[i].events&POLLIN)) return false;
            }
        }
        return true;
    }
public:
    // No ownership transfer. The caller must not concurrently use the
    // original descriptors for I/O. The caller's status flags are restored
    // on stop, including after a partial startup failure.
    bool start(int hostPeer,int viewerPeer,uint64_t originUs,bool controlled) {
        std::lock_guard lock(lifecycle);
        if (worker.joinable()) return false;
        stopping=false;
        bad=true;
        endpoint[0]=fcntl(hostPeer,F_DUPFD_CLOEXEC,3);
        endpoint[1]=fcntl(viewerPeer,F_DUPFD_CLOEXEC,3);
        struct stat a{},b{};
        if (!relay_detail::localStream(endpoint[0],a) || !relay_detail::localStream(endpoint[1],b) ||
            (a.st_dev==b.st_dev && a.st_ino==b.st_ino) || pipe(wake) ||
            fcntl(wake[0],F_SETFD,FD_CLOEXEC)<0 || fcntl(wake[1],F_SETFD,FD_CLOEXEC)<0) {
            release();return false;
        }
        // Darwin AF_UNIX send can block despite MSG_DONTWAIT. Set the
        // open file description to nonblocking for the worker's lifetime.
        for (int i=0;i<2;i++) {
            flags[i]=fcntl(endpoint[i],F_GETFL);
            if (flags[i]<0 || fcntl(endpoint[i],F_SETFL,flags[i]|O_NONBLOCK)<0) {
                release();return false;
            }
        }
        lanes.reset(new(std::nothrow) relay_detail::Lane[2]);
        if (!lanes) {release();return false;}
        bad=false;
        try {
            worker=std::thread([this,originUs,controlled]{
                if (!pump(originUs,controlled) && !stopping) bad=true;
            });
        } catch (...) {bad=true;release();return false;}
        return true;
    }
    bool failed() const { return bad.load(); }
    void stop() {
        std::lock_guard lock(lifecycle);
        if (!worker.joinable()) return;
        stopping=true;
        const uint8_t signal=1;
        while (write(wake[1],&signal,1)<0 && errno==EINTR) {}
        worker.join();
        release();
    }
    ~Relay() { stop(); }
};
}
