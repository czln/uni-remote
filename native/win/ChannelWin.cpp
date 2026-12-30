#include "ChannelWin.hpp"
#include "TimeWin.hpp"

#include <cstring>
#include <utility>

namespace ur::win {

bool ChannelWin::openDirectHost(const DirectTlsConfig &cfg, uint16_t *boundPort) {
    if (direct_ || status() != waiting || !stats.enabled() || !boundPort) return false;
    auto tls = DirectTls::create();
    if (!tls || !tls->openServer(cfg, boundPort)) return false;
    direct_ = std::move(tls);
    return true;
}

bool ChannelWin::openDirectViewer(const DirectTlsConfig &cfg) {
    if (direct_ || status() != waiting || !stats.enabled() || cfg.port < 1024) return false;
    auto tls = DirectTls::create();
    if (!tls || !tls->openClient(cfg)) return false;
    direct_ = std::move(tls);
    return true;
}

bool ChannelWin::openLoginViewer() {
    if (direct_ || login_ || status() != waiting || stats.enabled() ||
        !format.hevc || format.hdr || format.fps != 30 || format.kbps != 40000 ||
        format.width < 16 || format.height < 16 || format.width > 1920 ||
        format.height > 1080 || ((format.width | format.height) & 1)) return false;
    login_ = std::make_unique<LoginRelayWin>();
    return true;
}

int ChannelWin::loginReceive(const uint8_t *bytes, int length) {
    return login_ && alive() ? login_->receive(bytes, length) : -1;
}

int ChannelWin::loginFeedback(uint8_t *out, int capacity) {
    return login_ && alive() ? login_->feedback(out, capacity) : -1;
}

void ChannelWin::stop(int reason) {
    if (state_.transitionStop(reason)) {
        if (login_) login_->stop();
        if (direct_) direct_->stop(reason);
    }
}

bool ChannelWin::read(void *data, size_t length) {
    if (login_) {
        if (!login_->read(data, length)) stop(ioError);
        return alive();
    }
    if (!direct_) return false;
    return readDirectExact(*direct_, state_, data, length);
}

bool ChannelWin::header(Packet &p) {
    if (login_) {
        if (!read(&p, sizeof(p))) return false;
        if (!validPacketHeader(p) || p.input || (p.kind != video && p.kind != pong) ||
            (p.kind == pong && (!p.seq || p.submit || p.encoded))) stop(badMessage);
        return alive();
    }
    if (!direct_) return false;
    return readDirectHeader(*direct_, state_, p);
}

bool ChannelWin::send(Packet p, const uint8_t *bytes) {
    if (login_) {
        if (!alive()) return false;
        stampControlPacket(p, nowUS());
        if (bytes || !login_->send(p)) stop(ioError);
        return alive();
    }
    if (!direct_) return false;
    // A still-image heartbeat refers to the most recent ACK. Both must
    // use one FIFO so a priority ping cannot overtake that ACK.
    if (p.kind == ack || needsControlTimestamp(p.kind)) {
        const size_t payloadLen = bytes ? static_cast<size_t>(p.size) : 0;
        std::vector<uint8_t> framed(sizeof(Packet) + payloadLen);
        std::lock_guard<std::mutex> lock(controlWriteLock_);
        if (!state_.alive()) return false;
        stampControlPacket(p, nowUS());
        std::memcpy(framed.data(), &p, sizeof(p));
        if (payloadLen) std::memcpy(framed.data() + sizeof(p), bytes, payloadLen);
        if (!direct_->sendOwned(std::move(framed), /*priority=*/true)) {
            stopDirect(*direct_, state_, ioError);
            return false;
        }
        return state_.alive();
    }
    return sendDirectPacket(*direct_, state_, writeLock_, p, bytes, nowUS);
}

bool ChannelWin::sendOwned(std::vector<uint8_t> &&framed, bool priority) {
    if (!direct_ || framed.size() < sizeof(Packet)) return false;

    Packet p{};
    std::memcpy(&p, framed.data(), sizeof(p));
    const bool urgent = priority || p.kind == ack || needsControlTimestamp(p.kind);
    std::lock_guard<std::mutex> lock(urgent ? controlWriteLock_ : writeLock_);
    if (!state_.alive()) return false;

    if (needsControlTimestamp(p.kind)) {
        stampControlPacket(p, nowUS());
        std::memcpy(framed.data(), &p, sizeof(p));
    }
    if (!direct_->sendOwned(std::move(framed), urgent)) {
        stopDirect(*direct_, state_, ioError);
        return false;
    }
    return state_.alive();
}

AudioSendResult ChannelWin::sendAudio(const Packet &p, const void *bytes) {
    if (!direct_) return AudioSendResult::closed;
    return sendDirectAudio(*direct_, state_, audioWriteLock_, p, bytes);
}

AudioSendResult ChannelWin::sendAudioOwned(std::vector<uint8_t> &&framed) {
    if (!direct_) return AudioSendResult::closed;
    return sendDirectAudioOwned(*direct_, state_, audioWriteLock_, std::move(framed));
}

bool ChannelWin::waitHandshake(uint32_t timeoutMs) const {
    // The login stream is attached only after the control connection has
    // verified the peer and its bound, mutually authenticated media socket.
    if (login_) return alive();
    if (!direct_ || !alive()) return false;
    return waitDirectTlsHandshake(direct_, timeoutMs);
}

bool ChannelWin::queryTcpTelemetry(TcpTelemetry &out) const {
    if (!direct_) return false;
    return queryDirectTlsTcpTelemetry(direct_, out);
}

} // namespace ur::win
