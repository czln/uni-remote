// Opt-in desktop media transport. No discovery, pairing, login or input API.
// A separate per-link Network queue owns every asynchronous transition.
#define __STDC_WANT_LIB_EXT1__ 1
#include "Wire.h"
#include "../first-login/LocalNetwork.hpp"
#import <Foundation/Foundation.h>
#import <Network/Network.h>
#import <Security/Security.h>
#include <CommonCrypto/CommonDigest.h>
#include <CommonCrypto/CommonHMAC.h>
#include <array>
#include <atomic>
#include <cerrno>
#include <cmath>
#include <fcntl.h>
#include <memory>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

#if defined(UR_SYSTEM_LOGIN_ONLY) || defined(UR_FIRST_LOOPBACK)
#error Flash transport must not be linked into the login agent
#endif

namespace {
constexpr uint32_t chunk=64*1024, maxWrites=4;
constexpr size_t digestSize=CC_SHA256_DIGEST_LENGTH;
using Digest=std::array<uint8_t,digestSize>;
constexpr char alpn[]="uni-remote/flash-1";
struct Pipe {
    int fd=-1;
    ~Pipe() {if (fd>=0) close(fd);}
};
bool nonZero(const uint8_t *data) {
    static constexpr Digest empty{};
    return data && timingsafe_bcmp(data,empty.data(),empty.size())!=0;
}

// Explicit, same-link IPv4 addresses only. No name resolution, wildcard,
// proxy endpoint, peer-to-peer path or address learned from an incoming peer.
bool localPair(uint32_t here,uint32_t there) {
    for (const auto& net:ur::login::networks())
        if (net.ip==here && net.contains(there)) return true;
    return false;
}
nw_endpoint_t address(uint32_t ip,uint16_t port) {
    sockaddr_in endpoint{};
    endpoint.sin_family=AF_INET;
    endpoint.sin_len=sizeof endpoint;
    endpoint.sin_addr.s_addr=htonl(ip);
    endpoint.sin_port=htons(port);
    return nw_endpoint_create_address(reinterpret_cast<const sockaddr*>(&endpoint));
}
bool matches(nw_endpoint_t endpoint,uint32_t ip,uint16_t port=0) {
    if (!endpoint || nw_endpoint_get_type(endpoint)!=nw_endpoint_type_address) return false;
    const auto *addr=reinterpret_cast<const sockaddr_in*>(nw_endpoint_get_address(endpoint));
    return addr && addr->sin_family==AF_INET && addr->sin_len>=sizeof(*addr) &&
        ntohl(addr->sin_addr.s_addr)==ip && (!port || ntohs(addr->sin_port)==port);
}

bool currentLeaf(SecCertificateRef leaf) {
    if (!leaf) return false;
    auto key=SecCertificateCopyKey(leaf);
    if (!key) return false;
    NSDictionary *attrs=CFBridgingRelease(SecKeyCopyAttributes(key));
    CFRelease(key);
    if (![attrs[(__bridge id)kSecAttrKeyType] isEqual:(__bridge id)kSecAttrKeyTypeECSECPrimeRandom] ||
        [attrs[(__bridge id)kSecAttrKeySizeInBits] integerValue]!=256) return false;
    NSData *issuer=CFBridgingRelease(SecCertificateCopyNormalizedIssuerSequence(leaf));
    NSData *subject=CFBridgingRelease(SecCertificateCopyNormalizedSubjectSequence(leaf));
    if (!issuer.length || ![issuer isEqualToData:subject]) return false;
    // The authenticated control exchange pinned the whole self-issued DER.
    // Reject expired leaves even if that exchange has not yet ended.
    NSArray *fields=@[(__bridge id)kSecOIDX509V1ValidityNotBefore,(__bridge id)kSecOIDX509V1ValidityNotAfter];
    NSDictionary *values=CFBridgingRelease(SecCertificateCopyValues(leaf,(__bridge CFArrayRef)fields,nullptr));
    NSNumber *from=values[fields[0]][(__bridge id)kSecPropertyKeyValue];
    NSNumber *to=values[fields[1]][(__bridge id)kSecPropertyKeyValue];
    const auto now=CFAbsoluteTimeGetCurrent();
    return [from isKindOfClass:NSNumber.class] && [to isKindOfClass:NSNumber.class] &&
        std::isfinite(from.doubleValue) && std::isfinite(to.doubleValue) &&
        from.doubleValue<=now && now<=to.doubleValue;
}

bool pinMatches(SecCertificateRef leaf,const Digest& peer) {
    if (!leaf) return false;
    NSData *der=CFBridgingRelease(SecCertificateCopyData(leaf));
    Digest sha{};
    return der.length && der.length<=16384 &&
        CC_SHA256(der.bytes,static_cast<CC_LONG>(der.length),sha.data()) &&
        !timingsafe_bcmp(sha.data(),peer.data(),sha.size());
}

bool peerMatches(sec_protocol_metadata_t metadata,Digest peer) {
    if (!metadata) return false;
    __block unsigned count=0;
    __block bool accepted=false;
    bool present=sec_protocol_metadata_access_peer_certificate_chain(metadata,^(sec_certificate_t entry) {
        if (++count!=1 || !entry) return;
        auto leaf=sec_certificate_copy_ref(entry);
        accepted=pinMatches(leaf,peer) && currentLeaf(leaf);
        if (leaf) CFRelease(leaf);
    });
    return present && count==1 && accepted;
}

sec_identity_t importIdentity(const uint8_t *cert,uint32_t length,const uint8_t *key,Digest peer) {
    NSData *der=[NSData dataWithBytes:cert length:length];
    SecCertificateRef leaf=SecCertificateCreateWithData(nullptr,(__bridge CFDataRef)der);
    if (!leaf) return nil;
    sec_identity_t result=nil;
    if (!pinMatches(leaf,peer) && currentLeaf(leaf)) {
        // SecIdentityCreate does not require a Keychain entry. Avoid retaining
        // the caller's key buffer past this synchronous import.
        NSMutableData *raw=[NSMutableData dataWithLength:97];
        memcpy(raw.mutableBytes,key,97);
        NSDictionary *attrs=@{(__bridge id)kSecAttrKeyType:(__bridge id)kSecAttrKeyTypeECSECPrimeRandom,
            (__bridge id)kSecAttrKeyClass:(__bridge id)kSecAttrKeyClassPrivate};
        SecKeyRef priv=SecKeyCreateWithData((__bridge CFDataRef)raw,(__bridge CFDictionaryRef)attrs,nullptr);
        memset_s(raw.mutableBytes,raw.length,0,raw.length);
        if (priv) {
            SecIdentityRef identity=SecIdentityCreate(nullptr,leaf,priv);
            if (identity) {result=sec_identity_create(identity);CFRelease(identity);}
            CFRelease(priv);
        }
    }
    CFRelease(leaf);
    return result;
}

nw_parameters_t parameters(bool server,bool quic,sec_identity_t identity,Digest peer,dispatch_queue_t queue) {
    __block bool configured=false;
    auto configure=^(nw_protocol_options_t options) {
        auto tls=quic?nw_quic_copy_sec_protocol_options(options):nw_tls_copy_sec_protocol_options(options);
        if (!tls) return;
        if (quic) {
            nw_quic_add_tls_application_protocol(options,alpn);
            nw_quic_set_stream_is_datagram(options,false);
            nw_quic_set_max_datagram_frame_size(options,0);
            nw_quic_set_stream_is_unidirectional(options,false);
            nw_quic_set_initial_max_streams_bidirectional(options,1);
            nw_quic_set_initial_max_streams_unidirectional(options,0);
            nw_quic_set_initial_max_stream_data_unidirectional(options,0);
            nw_quic_set_initial_max_data(options,1024*1024);
            nw_quic_set_initial_max_stream_data_bidirectional_local(options,1024*1024);
            nw_quic_set_initial_max_stream_data_bidirectional_remote(options,1024*1024);
            nw_quic_set_idle_timeout(options,12000);
            if (nw_quic_get_stream_is_datagram(options) || nw_quic_get_max_datagram_frame_size(options) ||
                nw_quic_get_stream_is_unidirectional(options) ||
                nw_quic_get_initial_max_streams_unidirectional(options)) return;
        } else sec_protocol_options_add_tls_application_protocol(tls,alpn);
        sec_protocol_options_set_min_tls_protocol_version(tls,tls_protocol_version_TLSv13);
        sec_protocol_options_set_max_tls_protocol_version(tls,tls_protocol_version_TLSv13);
        sec_protocol_options_set_tls_resumption_enabled(tls,false);
        sec_protocol_options_set_tls_tickets_enabled(tls,false);
        sec_protocol_options_set_tls_false_start_enabled(tls,false);
        sec_protocol_options_set_local_identity(tls,identity);
        sec_protocol_options_set_peer_authentication_required(tls,true);
        if (!server) sec_protocol_options_set_challenge_block(tls,
            ^(sec_protocol_metadata_t,sec_protocol_challenge_complete_t complete){complete(identity);},queue);
        sec_protocol_options_set_verify_block(tls,^(sec_protocol_metadata_t metadata,sec_trust_t,
                                                     sec_protocol_verify_complete_t complete) {
            @autoreleasepool {complete(peerMatches(metadata,peer));}
        },queue);
        configured=true;
    };
    nw_parameters_t p=quic?nw_parameters_create_quic(configure):
        nw_parameters_create_secure_tcp(configure,^(nw_protocol_options_t tcp){
            nw_tcp_options_set_no_delay(tcp,true);
        });
    if (!p || !configured) return nil;
    nw_parameters_set_fast_open_enabled(p,false);
    nw_parameters_set_service_class(p,nw_service_class_interactive_video);
    if (server) nw_parameters_set_local_only(p,true);
    return p;
}

int checkTransport(nw_connection_t c,bool quic,const Digest& peer,bool inbound=false,nw_content_context_t first=nil) {
    auto def=quic?nw_protocol_copy_quic_definition():nw_protocol_copy_tls_definition();
    auto info=nw_connection_copy_protocol_metadata(c,def);
    auto onStream=first && quic ? nw_content_context_copy_protocol_metadata(first,def) : nil;
    if (!info) info=onStream;
    if (!info) return -10;
    if (quic ? !nw_protocol_metadata_is_quic(info) : !nw_protocol_metadata_is_tls(info)) return -12;
    if (onStream && !nw_protocol_metadata_is_quic(onStream)) return -12;
    if (quic) {
        // Validate on the stream accepted from the QUIC connection group.
        // An incoming multiplexed connection is not itself a media stream.
        auto stream=inbound && onStream ? onStream : info;
        const auto direction=nw_quic_get_stream_type(stream);
        if (direction==nw_quic_stream_type_datagram) return -18;
        if (direction==nw_quic_stream_type_unknown) return -13;
        if (direction!=nw_quic_stream_type_bidirectional) return -14;
    }
    auto tls=quic?nw_quic_copy_sec_protocol_metadata(info):nw_tls_copy_sec_protocol_metadata(info);
    if (!tls && onStream) tls=nw_quic_copy_sec_protocol_metadata(onStream);
    if (!tls) return -15;
    if (sec_protocol_metadata_get_negotiated_tls_protocol_version(tls)!=tls_protocol_version_TLSv13) return -16;
    if (sec_protocol_metadata_get_early_data_accepted(tls)) return -17;
    const char *protocol=sec_protocol_metadata_get_negotiated_protocol(tls);
    if (!protocol || strcmp(protocol,alpn)) return -11;
    return peerMatches(tls,peer)?0:-4;
}

// A completed logical context is not a stream FIN. In particular, QUIC can
// surface an empty context boundary before the next application bytes.
bool readClosed(bool complete,nw_content_context_t context) {
    return complete && context && nw_content_context_get_is_final(context);
}

// Each side proves the same already authenticated control session in a
// different role. The control exporter itself is never transmitted.
Digest proofFor(const uint8_t *proof,bool server,bool quic) {
    const uint8_t context[]={'U','R','F',1,uint8_t(server),uint8_t(quic)};
    Digest value{};
    CCHmac(kCCHmacAlgSHA256,proof,digestSize,context,sizeof context,value.data());
    return value;
}
}

@interface URFlashWire : NSObject
- (bool)open:(bool)server quic:(bool)quic local:(uint32_t)local remote:(uint32_t)remote
        port:(uint16_t)port identity:(sec_identity_t)identity peer:(Digest)peer
        proof:(const uint8_t *)proof bound:(uint16_t *)bound;
- (void)end;
- (int)take;
- (int)status;
@end

@implementation URFlashWire {
    dispatch_queue_t _queue;
    dispatch_semaphore_t _listening;
    nw_listener_t _listener;
    nw_connection_group_t _group;
    nw_connection_t _connection;
    dispatch_source_t _deadline;
    std::atomic<int> _status,_other;
    std::shared_ptr<Pipe> _pipe;
    dispatch_source_t _reader,_writer;
    bool _readPaused,_writePaused,_server,_quic,_checking;
    unsigned _inflight;
    uint32_t _local,_remote;
    uint16_t _port;
    Digest _peer,_send,_expected,_challenge;
    std::array<uint8_t,2*digestSize> _handshake;
    uint32_t _filled,_emptyReads;
    bool _lastChunk;
    dispatch_data_t _pending;
    size_t _written;
    uint64_t _lastRead;
}

- (instancetype)init {
    if ((self=[super init])) {
        _other=-1;
        _status=0;
        auto attr=dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL,QOS_CLASS_USER_INTERACTIVE,0);
        _queue=dispatch_queue_create("local.uniremote.flash.wire",
            dispatch_queue_attr_make_with_autorelease_frequency(attr,DISPATCH_AUTORELEASE_FREQUENCY_WORK_ITEM));
    }
    return self;
}

- (int)status {return _status.load();}
- (int)take {return _other.exchange(-1);}
- (void)end {dispatch_sync(_queue,^{[self fail:-8];});}
- (void)fail:(int)reason {
    if (_status<0) return;
    _status=reason;
    if (_listening) {dispatch_semaphore_signal(_listening);_listening=nil;}
    if (_deadline) {dispatch_source_cancel(_deadline);_deadline=nil;}
    if (_listener) {nw_listener_cancel(_listener);_listener=nil;}
    if (_connection) {nw_connection_force_cancel(_connection);_connection=nil;}
    if (_group) {nw_connection_group_cancel(_group);_group=nil;}
    if (_reader) {
        dispatch_source_cancel(_reader);
        if (_readPaused) dispatch_resume(_reader);
        _reader=nil;
    }
    if (_writer) {
        dispatch_source_cancel(_writer);
        if (_writePaused) dispatch_resume(_writer);
        _writer=nil;
    }
    if (_pipe && _pipe->fd>=0) shutdown(_pipe->fd,SHUT_RDWR);
    _pipe.reset();
    _pending=nil;
    const int other=_other.exchange(-1);
    if (other>=0) close(other);
    memset_s(_send.data(),digestSize,0,digestSize);
    memset_s(_expected.data(),digestSize,0,digestSize);
    memset_s(_challenge.data(),digestSize,0,digestSize);
    memset_s(_handshake.data(),_handshake.size(),0,_handshake.size());
}

- (bool)open:(bool)server quic:(bool)quic local:(uint32_t)local remote:(uint32_t)remote
        port:(uint16_t)port identity:(sec_identity_t)identity peer:(Digest)peer
        proof:(const uint8_t *)proof bound:(uint16_t *)bound {
    _server=server;_quic=quic;_local=local;_remote=remote;_peer=peer;_port=port;
    _send=proofFor(proof,server,quic);
    _expected=proofFor(proof,!server,quic);
    auto params=parameters(server,quic,identity,peer,_queue);
    auto here=address(local,server?port:0);
    if (!params || !here) return false;
    nw_parameters_set_local_endpoint(params,here);
    _pipe=std::make_shared<Pipe>();
    int pair[2];
    if (socketpair(AF_UNIX,SOCK_STREAM,0,pair)) return false;
    _pipe->fd=pair[0];_other=pair[1];
    int yes=1,buffer=256*1024;
    for (int fd:pair) {
        if (fcntl(fd,F_SETFD,FD_CLOEXEC)<0 ||
            setsockopt(fd,SOL_SOCKET,SO_NOSIGPIPE,&yes,sizeof yes)) return false;
        // Match the existing Channel::openPair capacity. Kernel limits can
        // reduce this hint; the application buffers have independent caps.
        setsockopt(fd,SOL_SOCKET,SO_SNDBUF,&buffer,sizeof buffer);
        setsockopt(fd,SOL_SOCKET,SO_RCVBUF,&buffer,sizeof buffer);
    }
    const int flags=fcntl(pair[0],F_GETFL);
    if (flags<0 || fcntl(pair[0],F_SETFL,flags|O_NONBLOCK)<0) return false;
    __weak URFlashWire *weak=self;
    if (server) {
        _listener=nw_listener_create(params);
        if (!_listener) return false;
        dispatch_semaphore_t gate=dispatch_semaphore_create(0);
        _listening=gate;
        nw_listener_set_queue(_listener,_queue);
        nw_listener_set_new_connection_limit(_listener,4);
        nw_listener_set_state_changed_handler(_listener,^(nw_listener_state_t state,nw_error_t) {
            URFlashWire *wire=weak;
            if (!wire || !wire->_listener) return;
            if (state==nw_listener_state_ready && wire->_listening) {
                const auto actual=nw_listener_get_port(wire->_listener);
                if (!actual || (wire->_port && wire->_port!=actual)) { [wire fail:-2];return; }
                wire->_port=actual;
                dispatch_semaphore_signal(wire->_listening);
                wire->_listening=nil;
            } else if (state==nw_listener_state_failed || state==nw_listener_state_cancelled)
                [wire fail:-2];
        });
        auto acceptStream=^(nw_connection_t c) {
            URFlashWire *wire=weak;
            if (!wire || !wire->_listener || wire->_connection ||
                !matches(nw_connection_copy_endpoint(c),wire->_remote)) {
                nw_connection_cancel(c);return;
            }
            // First accepted connection owns the reservation until teardown.
            // Queued callbacks are additionally excluded by _connection above.
            if (!wire->_quic) nw_listener_set_new_connection_limit(wire->_listener,0);
            [wire bind:c];
        };
        if (!quic) nw_listener_set_new_connection_handler(_listener,acceptStream);
        else nw_listener_set_new_connection_group_handler(_listener,^(nw_connection_group_t group) {
            URFlashWire *wire=weak;
            if (!wire || !wire->_listener || wire->_group) {
                nw_connection_group_cancel(group);return;
            }
            wire->_group=group;
            nw_connection_group_set_queue(group,wire->_queue);
            nw_connection_group_set_state_changed_handler(group,^(nw_connection_group_state_t state,nw_error_t error) {
                URFlashWire *owner=weak;
                if (owner && owner->_group && (state==nw_connection_group_state_failed ||
                    state==nw_connection_group_state_cancelled)) [owner fail:-3];
            });
            nw_connection_group_set_new_connection_handler(group,acceptStream);
            nw_connection_group_set_receive_handler(group,1,true,^(dispatch_data_t content,nw_content_context_t context,bool complete){
                URFlashWire *owner=weak;
                if (owner && owner->_group) [owner fail:-18];
            });
            nw_connection_group_start(group);
        });
        nw_listener_start(_listener);
        if (dispatch_semaphore_wait(gate,dispatch_time(DISPATCH_TIME_NOW,2*NSEC_PER_SEC)) ||
            _status<0 || !_port) return false;
    } else {
        auto there=address(remote,port);
        if (!there) return false;
        auto c=nw_connection_create(there,params);
        if (!c) return false;
        [self bind:c];
    }
    *bound=_port;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW,8*NSEC_PER_SEC),_queue,^{
        URFlashWire *wire=weak;
        if (wire && [wire status]==0) [wire fail:wire->_filled?-26:-7];
    });
    return true;
}

- (BOOL)pathAllowed:(nw_path_t)path {
    return path && matches(nw_path_copy_effective_local_endpoint(path),_local,_server?_port:0) &&
        matches(nw_path_copy_effective_remote_endpoint(path),_remote,_server?0:_port) &&
        localPair(_local,_remote);
}

- (void)bind:(nw_connection_t)c {
    _connection=c;
    nw_connection_set_queue(c,_queue);
    __weak URFlashWire *weak=self;
    nw_connection_set_path_changed_handler(c,^(nw_path_t path) {
        URFlashWire *wire=weak;
        if (wire && wire->_checking && wire->_connection && ![wire pathAllowed:path]) [wire fail:-9];
    });
    nw_connection_set_state_changed_handler(c,^(nw_connection_state_t state,nw_error_t) {
        URFlashWire *wire=weak;
        if (!wire || !wire->_connection) return;
        if (state==nw_connection_state_ready && !wire->_checking) {
            wire->_checking=true;
            if (![wire pathAllowed:nw_connection_copy_current_path(wire->_connection)]) {
                [wire fail:-9];return;
            }
            // A QUIC listener hands us an inbound stream. Inspect its first
            // content context as well as the connection before accepting
            // the proof. Read no media bytes and send nothing until verified.
            if (wire->_server && wire->_quic) { [wire readHandshake:NO];return; }
            const int error=checkTransport(wire->_connection,wire->_quic,wire->_peer);
            if (error) { [wire fail:error];return; }
            if (wire->_server) [wire readHandshake:NO];else [wire sendProof];
        } else if (state==nw_connection_state_failed || state==nw_connection_state_cancelled ||
                   (state==nw_connection_state_waiting && wire->_checking)) [wire fail:-3];
    });
    nw_connection_start(c);
}

- (void)sendProof {
    // A successful local NW send only means bytes were queued. Require the
    // client to echo a fresh server nonce after verifying the server proof.
    // Both native paths pay the same setup cost. No media crosses this gate.
    std::array<uint8_t,2*digestSize> bytes{};
    memcpy(bytes.data(),_send.data(),digestSize);
    if (_server) {
        if (SecRandomCopyBytes(kSecRandomDefault,digestSize,_challenge.data())!=errSecSuccess) {
            [self fail:-20];return;
        }
        memcpy(bytes.data()+digestSize,_challenge.data(),digestSize);
    }
    auto data=dispatch_data_create(bytes.data(),_server?bytes.size():digestSize,_queue,DISPATCH_DATA_DESTRUCTOR_DEFAULT);
    memset_s(bytes.data(),bytes.size(),0,bytes.size());
    memset_s(_send.data(),digestSize,0,digestSize);
    __weak URFlashWire *weak=self;
    nw_connection_send(_connection,data,NW_CONNECTION_DEFAULT_STREAM_CONTEXT,false,^(nw_error_t error) {
        URFlashWire *wire=weak;
        if (!wire || !wire->_connection) return;
        if (error) { [wire fail:-5];return; }
        [wire readHandshake:wire->_server];
    });
}

- (void)readHandshake:(BOOL)echoPhase {
    __weak URFlashWire *weak=self;
    const uint32_t target=(_server || echoPhase)?digestSize:2*digestSize;
    const uint32_t remaining=target-_filled;
    nw_connection_receive(_connection,1,remaining,^(dispatch_data_t data,nw_content_context_t context,bool complete,nw_error_t error){
        URFlashWire *wire=weak;
        if (!wire || !wire->_connection) return;
        if (error) { [wire fail:-22];return; }
        NSData *bytes=(NSData *)data;
        const size_t n=bytes.length;
        if (n>remaining) { [wire fail:-29];return; }
        if (readClosed(complete,context)) {
            const size_t total=wire->_filled+n;
            [wire fail:!total?-19:(total<target?-24:-25)];return;
        }
        if (!n) {
            if (++wire->_emptyReads>8) { [wire fail:context?-23:-21];return; }
            [wire readHandshake:echoPhase];return;
        }
        wire->_emptyReads=0;
        if (!echoPhase && !wire->_filled && wire->_server && wire->_quic) {
            const int code=checkTransport(wire->_connection,true,wire->_peer,true,context);
            if (code) { [wire fail:code];return; }
        }
        memcpy(wire->_handshake.data()+wire->_filled,bytes.bytes,n);
        wire->_filled+=uint32_t(n);
        if (wire->_filled!=target) { [wire readHandshake:echoPhase];return; }
        auto& expected=echoPhase?wire->_challenge:wire->_expected;
        const bool valid=!timingsafe_bcmp(wire->_handshake.data(),expected.data(),digestSize);
        memset_s(expected.data(),digestSize,0,digestSize);
        if (!valid) { [wire fail:echoPhase?-20:-5];return; }
        auto echo=wire->_server?nil:dispatch_data_create(wire->_handshake.data()+digestSize,
            digestSize,wire->_queue,DISPATCH_DATA_DESTRUCTOR_DEFAULT);
        wire->_filled=0;
        memset_s(wire->_handshake.data(),wire->_handshake.size(),0,wire->_handshake.size());
        if (echoPhase) { [wire relay];return; }
        if (wire->_server) { [wire sendProof];return; }
        nw_connection_send(wire->_connection,echo,NW_CONNECTION_DEFAULT_STREAM_CONTEXT,false,^(nw_error_t failure) {
            URFlashWire *client=weak;
            if (!client || !client->_connection) return;
            if (failure) { [client fail:-20];return; }
            [client relay];
        });
    });
}

- (void)relay {
    if (_status!=0 || !_connection || !_pipe) return;
    __weak URFlashWire *weak=self;
    // Desktop video also carries authenticated ping/pong messages. Bound
    // half-open TCP and local backpressure stalls even without OS timeouts.
    _deadline=dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER,0,0,_queue);
    if (!_deadline) { [self fail:-6];return; }
    _lastRead=clock_gettime_nsec_np(CLOCK_UPTIME_RAW);
    dispatch_source_set_timer(_deadline,dispatch_time(DISPATCH_TIME_NOW,NSEC_PER_SEC),
                              NSEC_PER_SEC,100*NSEC_PER_MSEC);
    dispatch_source_set_event_handler(_deadline,^{
        URFlashWire *wire=weak;
        if (wire && wire->_status==1 &&
            clock_gettime_nsec_np(CLOCK_UPTIME_RAW)-wire->_lastRead>=12*NSEC_PER_SEC) [wire fail:-7];
    });
    dispatch_resume(_deadline);
    // A dispatch source's fd must outlive its cancellation handler.
    auto keep=_pipe;
    _reader=dispatch_source_create(DISPATCH_SOURCE_TYPE_READ,keep->fd,0,_queue);
    _writer=dispatch_source_create(DISPATCH_SOURCE_TYPE_WRITE,keep->fd,0,_queue);
    _readPaused=_writePaused=true;
    if (!_reader || !_writer) { [self fail:-6];return; }
    dispatch_source_set_cancel_handler(_reader,^{(void)keep;});
    dispatch_source_set_cancel_handler(_writer,^{(void)keep;});
    dispatch_source_set_event_handler(_reader,^{[weak upload];});
    dispatch_source_set_event_handler(_writer,^{[weak flush];});
    _status=1;
    dispatch_resume(_reader);_readPaused=false;
    [self receive];
}

- (void)upload {
    if (_status!=1 || _readPaused) return;
    uint8_t bytes[chunk];
    ssize_t n;
    do {n=read(_pipe->fd,bytes,sizeof bytes);} while (n<0 && errno==EINTR);
    if (n<0 && (errno==EAGAIN || errno==EWOULDBLOCK)) return;
    if (n<=0) { [self fail:-6];return; }
    auto data=dispatch_data_create(bytes,size_t(n),_queue,DISPATCH_DATA_DESTRUCTOR_DEFAULT);
    if (++_inflight==maxWrites) {dispatch_suspend(_reader);_readPaused=true;}
    __weak URFlashWire *weak=self;
    nw_connection_send(_connection,data,NW_CONNECTION_DEFAULT_STREAM_CONTEXT,false,^(nw_error_t error) {
        URFlashWire *wire=weak;
        if (!wire || wire->_status!=1) return;
        if (error) { [wire fail:-3];return; }
        --wire->_inflight;
        if (wire->_readPaused) { dispatch_resume(wire->_reader);wire->_readPaused=false; }
    });
}

- (void)receive {
    __weak URFlashWire *weak=self;
    nw_connection_receive(_connection,1,chunk,^(dispatch_data_t data,nw_content_context_t context,bool complete,nw_error_t error) {
        URFlashWire *wire=weak;
        if (!wire || wire->_status!=1) return;
        if (error) { [wire fail:-27];return; }
        wire->_lastChunk=readClosed(complete,context);
        if (!data || !dispatch_data_get_size(data)) {
            if (wire->_lastChunk || ++wire->_emptyReads>8) {
                [wire fail:wire->_lastChunk?-28:-23];return;
            }
            [wire receive];return;
        }
        wire->_emptyReads=0;
        wire->_lastRead=clock_gettime_nsec_np(CLOCK_UPTIME_RAW);
        wire->_pending=data;
        wire->_written=0;
        [wire flush];
    });
}

- (void)flush {
    if (_status!=1 || !_pending) return;
    NSData *bytes=(NSData *)_pending;
    const auto *p=static_cast<const uint8_t*>(bytes.bytes);
    while (_written<bytes.length) {
        const ssize_t n=write(_pipe->fd,p+_written,bytes.length-_written);
        if (n<0 && errno==EINTR) continue;
        if (n<0 && (errno==EAGAIN || errno==EWOULDBLOCK)) {
            if (_writePaused) { dispatch_resume(_writer);_writePaused=false; }
            return;
        }
        if (n<=0) { [self fail:-6];return; }
        _written+=size_t(n);
    }
    _pending=nil;
    if (!_writePaused) { dispatch_suspend(_writer);_writePaused=true; }
    if (_lastChunk) { [self fail:-28];return; }
    [self receive];
}
@end

extern "C" void *ur_flash_wire_open(bool server,bool quic,const char *localIP,const char *remoteIP,
    uint16_t port,const uint8_t *cert,uint32_t length,const uint8_t *key,uint32_t keyLen,
    const uint8_t *pin,const uint8_t *proof,uint16_t *bound) {
    if (!bound) return nullptr;
    *bound=0;
    in_addr local{},remote{};
    if ((!server && !port) || (port && port<1024) || !localIP || !remoteIP ||
        inet_pton(AF_INET,localIP,&local)!=1 || inet_pton(AF_INET,remoteIP,&remote)!=1 ||
        !cert || !length || length>16384 || !key || keyLen!=97 || key[0]!=4 ||
        !nonZero(pin) || !nonZero(proof) || !localPair(ntohl(local.s_addr),ntohl(remote.s_addr))) return nullptr;
    @autoreleasepool {
        Digest peer;
        memcpy(peer.data(),pin,peer.size());
        auto identity=importIdentity(cert,length,key,peer);
        if (!identity) return nullptr;
        auto wire=[URFlashWire new];
        if (![wire open:server quic:quic local:ntohl(local.s_addr) remote:ntohl(remote.s_addr)
              port:port identity:identity peer:peer proof:proof bound:bound]) {
            [wire end];return nullptr;
        }
        return (__bridge_retained void *)wire;
    }
}
extern "C" int ur_flash_wire_fd(void *handle) {
    return handle?[(__bridge URFlashWire *)handle take]:-1;
}
extern "C" int ur_flash_wire_status(void *handle) {
    return handle?[(__bridge URFlashWire *)handle status]:-1;
}
extern "C" void ur_flash_wire_close(void *handle) {
    if (handle) @autoreleasepool {
        URFlashWire *wire=(__bridge_transfer URFlashWire *)handle;
        [wire end];
    }
}
