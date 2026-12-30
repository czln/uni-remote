#pragma once
#include "Packet.hpp"
#include <algorithm>
#include <cstring>
#include <deque>
#include <mutex>

namespace ur::win {
// Login media travels over the authenticated, ordered TLS socket. The only
// return traffic is one cumulative stream of header-only ACKs and pings.
// Never drop a fragment of an access unit. Apply backpressure before capture.
class LoginPacketsWin {
    std::mutex mutex_;
    std::deque<std::vector<uint8_t>> queue_;
    size_t offset_=0, received_=0;
    Packet header_{};
    uint64_t sent_=0, acked_=0, ping_=0;
public:
    bool writable() {
        std::lock_guard lock(mutex_);
        return queue_.size()<2 && sent_-acked_<4;
    }
    bool frame(std::vector<uint8_t> bytes) {
        if (bytes.size()<sizeof(Packet)) return false;
        Packet p;
        std::memcpy(&p,bytes.data(),sizeof(p));
        std::lock_guard lock(mutex_);
        if (!p.validFrame(sent_+1,true) || p.input || bytes.size()!=sizeof(p)+p.size ||
            queue_.size()>=4) return false;
        queue_.push_back(std::move(bytes));
        ++sent_;
        return true;
    }
    int read(uint8_t* out,int capacity) {
        if (!out || capacity<1 || capacity>262144) return -1;
        std::lock_guard lock(mutex_);
        if (queue_.empty()) return 0;
        auto &first=queue_.front();
        const auto n=(std::min)(first.size()-offset_,size_t(capacity));
        std::memcpy(out,first.data()+offset_,n);
        std::fill_n(first.data()+offset_,n,0);
        offset_+=n;
        if (offset_==first.size()) { queue_.pop_front();offset_=0; }
        return static_cast<int>(n);
    }
    int receive(const uint8_t* data,int length,uint64_t now) {
        if (!data || length<1 || length>65536) return -1;
        std::lock_guard lock(mutex_);
        for (size_t at=0;at<size_t(length);) {
            const auto count=(std::min)(sizeof(header_)-received_,size_t(length)-at);
            std::memcpy(reinterpret_cast<uint8_t*>(&header_)+received_,data+at,count);
            at+=count;
            received_+=count;
            if (received_!=sizeof(header_)) continue;
            received_=0;
            const auto &p=header_;
            const Packet expected{.kind=p.kind,.seq=p.seq};
            if (!p.seq || std::memcmp(&p,&expected,sizeof(p))) return -1;
            if (p.kind==ack && p.seq==acked_+1 && p.seq<=sent_) {
                acked_=p.seq;
            } else if (p.kind==ping && p.seq>ping_ && queue_.size()<3) {
                ping_=p.seq;
                const Packet reply{.kind=pong,.seq=p.seq,.display=now,.capture=now};
                auto &bytes=queue_.emplace_back(sizeof(reply));
                std::memcpy(bytes.data(),&reply,sizeof(reply));
            } else return -1;
        }
        return length;
    }
};
} // namespace ur::win
