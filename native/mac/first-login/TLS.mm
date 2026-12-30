#import "TLS.h"
#import <CommonCrypto/CommonDigest.h>
#include <cmath>

extern "C" SecKeyRef URCreateTLSKey(CFStringRef pem) CF_RETURNS_RETAINED;

namespace {
constexpr char controlALPN[]="uni-remote/1";
constexpr char mediaALPN[]="uni-remote/video-2";
constexpr char exporter[]="EXPORTER-UniRemote-Media-v1";

bool validPin(NSString *pin) {
    if (![pin isKindOfClass:NSString.class] || pin.length!=2*CC_SHA256_DIGEST_LENGTH) return false;
    return [pin rangeOfCharacterFromSet:[NSCharacterSet characterSetWithCharactersInString:
        @"0123456789abcdef"].invertedSet].location==NSNotFound;
}

// The peer's self-issued leaf is the sole trust anchor. The prior pairing
// pinned its whole DER certificate. TLS verifies possession of its key.
bool hasPin(SecCertificateRef cert, NSString *pin) {
    if (!cert) return false;
    NSData *der=CFBridgingRelease(SecCertificateCopyData(cert));
    if (!der.length || der.length>16384) return false;
    uint8_t hash[CC_SHA256_DIGEST_LENGTH];
    if (!CC_SHA256(der.bytes,(CC_LONG)der.length,hash)) return false;
    constexpr char hex[]="0123456789abcdef";
    char bytes[sizeof(hash)*2];
    for (size_t i=0;i<sizeof(hash);++i) {
        bytes[2*i]=hex[hash[i]>>4];
        bytes[2*i+1]=hex[hash[i]&15];
    }
    return !timingsafe_bcmp(bytes,pin.UTF8String,sizeof(bytes));
}

bool current(SecCertificateRef cert) {
    NSData *issuer=CFBridgingRelease(SecCertificateCopyNormalizedIssuerSequence(cert));
    NSData *subject=CFBridgingRelease(SecCertificateCopyNormalizedSubjectSequence(cert));
    if (!issuer.length || ![subject isEqualToData:issuer]) return false;
    // SecCertificateCopyNotValidBeforeDate/AfterDate require macOS 15.
    // The macOS 14 interface returns validity values as CFAbsoluteTime.
    NSArray *keys=@[(__bridge id)kSecOIDX509V1ValidityNotBefore,(__bridge id)kSecOIDX509V1ValidityNotAfter];
    NSDictionary *values=CFBridgingRelease(SecCertificateCopyValues(cert,(__bridge CFArrayRef)keys,nullptr));
    NSNumber *first=values[keys[0]][(__bridge id)kSecPropertyKeyValue];
    NSNumber *last=values[keys[1]][(__bridge id)kSecPropertyKeyValue];
    const auto now=CFAbsoluteTimeGetCurrent();
    return [first isKindOfClass:NSNumber.class] && [last isKindOfClass:NSNumber.class] &&
        std::isfinite(first.doubleValue) && std::isfinite(last.doubleValue) &&
        first.doubleValue<=now && now<=last.doubleValue;
}

sec_protocol_metadata_t metadata(nw_connection_t connection) {
    if (!connection) return nil;
    auto info=nw_connection_copy_protocol_metadata(connection,nw_protocol_copy_tls_definition());
    if (!info || !nw_protocol_metadata_is_tls(info)) return nil;
    auto meta=nw_tls_copy_sec_protocol_metadata(info);
    if (!meta || sec_protocol_metadata_get_negotiated_tls_protocol_version(meta)!=tls_protocol_version_TLSv13 ||
        sec_protocol_metadata_get_early_data_accepted(meta)) return nil;
    return meta;
}
}

SecIdentityRef URIdentityFromJSON(NSData *json, NSString *expectedHostHex) {
    @autoreleasepool {
        if (!validPin(expectedHostHex) || ![json isKindOfClass:NSData.class] || !json.length || json.length>24576)
            return nullptr;
        NSDictionary *obj=[NSJSONSerialization JSONObjectWithData:json options:0 error:nil];
        if (![obj isKindOfClass:NSDictionary.class] || obj.count!=2) return nullptr;
        NSString *key=obj[@"key"], *cert=obj[@"cert"];
        if (![key isKindOfClass:NSString.class] || ![cert isKindOfClass:NSString.class] || key.length>1024)
            return nullptr;
        NSString *start=@"-----BEGIN CERTIFICATE-----", *end=@"-----END CERTIFICATE-----";
        cert=[cert stringByReplacingOccurrencesOfString:@"\r" withString:@""];
        cert=[cert stringByReplacingOccurrencesOfString:@"\n" withString:@""];
        if (cert.length<=start.length+end.length || ![cert hasPrefix:start] || ![cert hasSuffix:end]) return nullptr;
        NSString *body=[cert substringWithRange:NSMakeRange(start.length,cert.length-start.length-end.length)];
        NSData *data=[[NSData alloc] initWithBase64EncodedString:body options:0];
        if (!data.length) return nullptr;
        auto leaf=SecCertificateCreateWithData(nullptr,(__bridge CFDataRef)data);
        if (!leaf) return nullptr;
        SecIdentityRef result=nullptr;
        if (hasPin(leaf,expectedHostHex) && current(leaf)) {
            auto privateKey=URCreateTLSKey((__bridge CFStringRef)key);
            if (privateKey) {
                result=SecIdentityCreate(nullptr,leaf,privateKey);
                CFRelease(privateKey);
            }
        }
        CFRelease(leaf);
        return result;
    }
}

nw_parameters_t URServerParameters(SecIdentityRef identity, NSString *peerHex, dispatch_queue_t queue) {
    return peerHex ? URServerParametersForPeers(identity,@[peerHex],queue) : nil;
}

static NSString *verifiedPeer(sec_protocol_metadata_t meta,NSArray<NSString *> *peers) {
    if (!meta) return nil;
    __block unsigned count=0;
    __block NSString *match=nil;
    const bool present=sec_protocol_metadata_access_peer_certificate_chain(meta,^(sec_certificate_t item) {
        if (++count!=1) return;
        auto cert=sec_certificate_copy_ref(item);
        if (!cert) return;
        if (current(cert)) {
            for (NSString *pin in peers) if (validPin(pin) && hasPin(cert,pin)) { match=pin;break; }
        }
        CFRelease(cert);
    });
    return present && count==1 ? match : nil;
}

NSString *URAuthenticatedPeer(nw_connection_t connection,NSArray<NSString *> *peers) {
    return verifiedPeer(metadata(connection),peers);
}

nw_parameters_t URServerParametersForPeers(SecIdentityRef identity, NSArray<NSString *> *peers, dispatch_queue_t queue) {
    if (!identity || !queue || !peers.count) return nil;
    SecCertificateRef leaf=nullptr;
    if (SecIdentityCopyCertificate(identity,&leaf)!=errSecSuccess || !leaf) return nil;
    id certificate=CFBridgingRelease(leaf);
    if (!current(leaf)) return nil;
    for (NSString *peer in peers) if (!validPin(peer) || hasPin(leaf,peer)) return nil;
    auto local=sec_identity_create(identity);
    if (!local) return nil;
    NSArray<NSString *> *pins=[peers copy];
    auto parameters=nw_parameters_create_secure_tcp(^(nw_protocol_options_t options) {
        auto tls=nw_tls_copy_sec_protocol_options(options);
        sec_protocol_options_set_min_tls_protocol_version(tls,tls_protocol_version_TLSv13);
        sec_protocol_options_set_max_tls_protocol_version(tls,tls_protocol_version_TLSv13);
        sec_protocol_options_set_tls_resumption_enabled(tls,false);
        sec_protocol_options_set_tls_tickets_enabled(tls,false);
        sec_protocol_options_set_tls_false_start_enabled(tls,false);
        sec_protocol_options_add_tls_application_protocol(tls,controlALPN);
        sec_protocol_options_add_tls_application_protocol(tls,mediaALPN);
        sec_protocol_options_set_local_identity(tls,local);
        sec_protocol_options_set_peer_authentication_required(tls,true);
        sec_protocol_options_set_verify_block(tls,^(sec_protocol_metadata_t meta,sec_trust_t,
                                                     sec_protocol_verify_complete_t complete) {
            @autoreleasepool {
                complete(verifiedPeer(meta,pins)!=nil && current((__bridge SecCertificateRef)certificate));
            }
        },queue);
    },^(nw_protocol_options_t tcp) {
        nw_tcp_options_set_no_delay(tcp,true);
    });
    if (parameters) nw_parameters_set_fast_open_enabled(parameters,false);
    return parameters;
}

NSString *URApplicationProtocol(nw_connection_t connection) {
    auto meta=metadata(connection);
    if (!meta) return nil;
    NSString *value=nil;
    if (@available(macOS 15.5,*)) {
        const char *name=sec_protocol_metadata_copy_negotiated_protocol(meta);
        if (name) value=[NSString stringWithUTF8String:name];
        free(const_cast<char *>(name));
    } else {
        const char *name=sec_protocol_metadata_get_negotiated_protocol(meta);
        if (name) value=[NSString stringWithUTF8String:name];
    }
    return [value isEqualToString:@(controlALPN)] || [value isEqualToString:@(mediaALPN)] ? value : nil;
}

NSData *URVideoProof(nw_connection_t control) {
    if (![URApplicationProtocol(control) isEqualToString:@(controlALPN)]) return nil;
    auto meta=metadata(control);
    if (!meta) return nil;
    // TLS 1.3 uses an empty exporter context when no context is supplied.
    auto proof=sec_protocol_metadata_create_secret(meta,sizeof(exporter)-1,exporter,32);
    if (!proof || dispatch_data_get_size(proof)!=32) return nil;
    return (NSData *)proof;
}
