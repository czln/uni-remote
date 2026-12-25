#pragma once
#include <stdint.h>
#include <stdbool.h>

// Desktop trial only. One authenticated control connection owns one handle.
// Calls must be serialized by its owner, outside the Network callback queue.
#ifdef __cplusplus
extern "C" {
#endif
#define UR_FLASH_EXPORT __attribute__((visibility("default")))

// certDER is the self-issued P-256 leaf whose fingerprint was exchanged
// inside the authenticated and session-bound control channel.
// x963 is the corresponding 97-byte private key (04 || x || y || d).
// peerSHA32 is the pinned peer certificate digest. proof32 is a fresh,
// domain-separated control TLS exporter for this mode and this connection.
// The caller can wipe its buffers immediately on return. Server port 0 asks
// the OS for an ephemeral port; convey portOut only over the bound control.
UR_FLASH_EXPORT void *ur_flash_wire_open(bool server, bool quic, const char *localIPv4,
    const char *remoteIPv4, uint16_t port, const uint8_t *certDER, uint32_t certLen,
    const uint8_t *x963, uint32_t keyLen, const uint8_t *peerSHA32, const uint8_t *proof32,
    uint16_t *portOut);

// Transfers the anonymous local stream descriptor once. No application byte
// is forwarded until both TLS authentication and the control proof succeed.
UR_FLASH_EXPORT int ur_flash_wire_fd(void *handle);
// 0 negotiating, 1 open. Negative is terminal: 1 invalid, 2 listener,
// 3 transport, 4 peer, 5 proof, 6 local I/O, 7 deadline, 8 closed, 9 path,
// 10 missing NW metadata, 11 ALPN, 12 wrong protocol type, 13 unknown
// stream direction, 14 non-bidirectional stream, 15 missing TLS metadata,
// 16 wrong TLS version, 17 early data, 18 datagram flow, 19 end of stream
// before proof, 20 challenge, 21 repeated missing contexts, 22 handshake
// receive error, 23 empty context limit, 24 truncated proof/echo at FIN,
// 25 complete proof/echo with FIN, 26 partial handshake timeout, 27 media
// read error, 28 media EOF, 29 oversized chunk. No private details.
UR_FLASH_EXPORT int ur_flash_wire_status(void *handle);
// Required on failure, control close and session revocation. The caller
// closes its transferred descriptor independently. The handle is consumed.
UR_FLASH_EXPORT void ur_flash_wire_close(void *handle);
#undef UR_FLASH_EXPORT
#ifdef __cplusplus
}
#endif
