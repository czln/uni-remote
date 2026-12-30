#pragma once
#import <Foundation/Foundation.h>
#import <Network/Network.h>
#import <Security/Security.h>

// For the explicitly enrolled, unprivileged broker. The caller supplies
// approved lowercase certificate fingerprints. No pairing or trust fallback.
// Use only a local identity supplied by the approved enrollment snapshot.
// Caller releases the returned identity after URServerParameters retains it.
SecIdentityRef URIdentityFromJSON(NSData *json, NSString *expectedHostHex) CF_RETURNS_RETAINED;
nw_parameters_t URServerParameters(SecIdentityRef identity, NSString *peerHex, dispatch_queue_t queue);
nw_parameters_t URServerParametersForPeers(SecIdentityRef identity, NSArray<NSString *> *peers, dispatch_queue_t queue);
NSString *URAuthenticatedPeer(nw_connection_t connection, NSArray<NSString *> *peers);
// Call only on these parameters at nw_connection_state_ready. A nil result terminates the connection.
NSString *URApplicationProtocol(nw_connection_t connection);
NSData *URVideoProof(nw_connection_t control);
