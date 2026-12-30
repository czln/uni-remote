#pragma once
#include "ChannelCore.hpp"
#include "DirectTls.hpp"
#include "DirectTlsWin.hpp"
#include "Freshness.hpp"
#include "LoginRelayWin.hpp"
#include "MetricsWin.hpp"
#include "Packet.hpp"

#include <cstddef>
#include <cstdint>
#include <memory>
#include <mutex>
#include <vector>

namespace ur::win {

class ChannelWin final {
public:
    explicit ChannelWin(StreamFormat fmt, Diagnostics diagnostics = Diagnostics::desktop)
        : format(fmt), stats(fmt, diagnostics) {}

    ChannelWin(const ChannelWin &) = delete;
    ChannelWin &operator=(const ChannelWin &) = delete;

    ~ChannelWin() {
        stop(stopped);
    }

    StreamFormat format;
    MetricsWin stats;
    std::unique_ptr<ur::flash::Freshness> freshness;

    bool openDirectHost(const DirectTlsConfig &cfg, uint16_t *boundPort);
    bool openDirectViewer(const DirectTlsConfig &cfg);
    bool openLoginViewer();
    bool loginViewer() const noexcept { return login_ != nullptr; }
    int loginReceive(const uint8_t *bytes, int length);
    int loginFeedback(uint8_t *out, int capacity);

    bool alive() const noexcept {
        return state_.alive();
    }

    int status() const noexcept {
        return state_.status();
    }

    void ready() noexcept {
        state_.ready();
    }

    void stop(int reason = stopped);
    bool read(void *data, size_t length);
    bool header(Packet &packet);
    bool send(Packet packet, const uint8_t *bytes = nullptr);
    bool sendOwned(std::vector<uint8_t> &&framed, bool priority = false);
    AudioSendResult sendAudio(const Packet &packet, const void *bytes);
    AudioSendResult sendAudioOwned(std::vector<uint8_t> &&framed);
    bool waitHandshake(uint32_t timeoutMs) const;
    bool queryTcpTelemetry(TcpTelemetry &out) const;

private:
    std::shared_ptr<DirectTls> direct_;
    std::unique_ptr<LoginRelayWin> login_;
    std::mutex writeLock_;
    std::mutex controlWriteLock_;
    std::mutex audioWriteLock_;
    ChannelState state_;
};

using LinkWin = std::shared_ptr<ChannelWin>;

} // namespace ur::win
