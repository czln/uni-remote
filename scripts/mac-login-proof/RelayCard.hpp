#pragma once
#if UR_FIRST_LOOPBACK != 1 || UR_TEST_ANONYMOUS_XPC != 1
#error "The generated image may only be used in the anonymous loopback test"
#endif
#include "Preview.hpp"
#include <poll.h>
#include <sys/socket.h>
#include <unistd.h>
#include <vector>

std::vector<uint8_t> URSyntheticPacket(preview::Size size,bool rectangle);
bool URCheckSyntheticPacket(preview::Size size,const std::vector<uint8_t>& bytes,bool rectangle);

namespace preview {
// The two topologies here are hypothetical, not observations about macOS.
// The first-login server is never asked to stand in for an Aqua agent.
class RelayCard {
    std::vector<uint8_t> packet;
    Preview sender,receiver;
    Strategy strategy;
    bool replace;
    Size dimensions{};
    Result snapshot() const {
        constexpr Console first{true,false,{},0,0};
        constexpr Output active{2,{1920,0,2560,1600},true,true,false,false};
        const Window window{50,200,strategy==Strategy::singleWindow?
                            Rect{0,0,1920,1080}:active.bounds,true,true,true};
        std::span<const Output> outputs;
        if (strategy==Strategy::existingOutput) outputs={&active,1};
        return choose(Role::loginWindow,first,outputs,{&window,1},strategy);
    }
public:
    enum class Send { failure, blocked, sent };
    RelayCard(Strategy s,bool change):strategy(s),replace(change) {}
    Size prepare(uint64_t generation) {
        const auto selected=snapshot();
        if (!sender.open(generation,selected) || !receiver.open(generation,selected)) return {};
        dimensions=previewSize(selected.source->window.bounds).value_or(Size{});
        return dimensions;
    }
    Send sendFrame(int fd,uint64_t generation) {
        if (!packet.empty() || !dimensions.width) return Send::failure;
        packet=URSyntheticPacket(dimensions,true);
        if (packet.empty() || packet.size()>65536) return Send::failure;
        auto current=snapshot();
        if (!current.source) return Send::failure;
        if (replace) ++current.source->window.id; // A new window before first write.
        const auto action=sender.receive(generation,current,true,Preview::Event::complete,1,true);
        if (action==Preview::Action::close) return Send::blocked;
        if (action!=Preview::Action::previewOnly) return Send::failure;
        return send(fd,packet.data(),packet.size(),MSG_NOSIGNAL)==ssize_t(packet.size()) ?
               Send::sent : Send::failure;
    }
    bool verifyReturnedBytes(int fd,uint64_t generation) {
        if (packet.empty()) return false;
        // Only the parent fixture can supply this data, on its local control
        // pipe. The expected length and bytes come from our synthetic encoder.
        std::vector<uint8_t> received(packet.size());
        for (size_t pos=0;pos<received.size();) {
            pollfd reader{fd,POLLIN,0};
            if (poll(&reader,1,1500)!=1) return false;
            const auto n=read(fd,received.data()+pos,received.size()-pos);
            if (n<=0) return false;
            pos+=size_t(n);
        }
        const bool detail=received==packet && URCheckSyntheticPacket(dimensions,received,true);
        packet.clear();
        return receiver.receive(generation,snapshot(),true,Preview::Event::complete,1,detail)==
               Preview::Action::previewOnly;
    }
};
} // namespace preview
