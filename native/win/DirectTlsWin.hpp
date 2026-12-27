#pragma once
#include "DirectTls.hpp"
#include "Packet.hpp"

#include <cstdint>
#include <memory>

namespace ur::win {

struct TcpTelemetry {
    uint64_t txPackets = 0;
    uint64_t txRetransmits = 0;
    uint64_t txRetransmitBytes = 0;
    uint64_t bufferedBytes = 0;
    bool valid = false;
};

// Queries SIO_TCP_INFO telemetry from a Windows DirectTls instance created by
// ur::DirectTls::create(). Returns false if not connected or unsupported.
bool queryDirectTlsTcpTelemetry(const std::shared_ptr<ur::DirectTls> &tls, TcpTelemetry &out);

// Waits up to timeoutMs for a Windows DirectTls instance to complete its
// TLS 1.3 and exporter-proof application handshake. Returns true once ready
// for media, or false on timeout, error, or stop.
bool waitDirectTlsHandshake(const std::shared_ptr<ur::DirectTls> &tls, uint32_t timeoutMs);

// Helper to parse an IPv4 dotted-quad string into host byte order.
bool parseIPv4HostOrder(const char *ip, uint32_t &out) noexcept;

} // namespace ur::win
