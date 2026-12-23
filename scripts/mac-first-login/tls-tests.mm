// A short-lived, loopback-only test server. The test parent generates new
// identities for every invocation. No paths, identity data or proofs are logged.
#import "TLS.h"
#include <arpa/inet.h>
#include <unistd.h>

namespace {
enum { refused=3, fixtureError=4, malformed=5 };
[[noreturn]] void failAt(int line) {
    fprintf(stderr,"TLS fixture rejected test at line %d\n",line);
    exit(fixtureError);
}
void accept(nw_connection_t conn, dispatch_queue_t queue) {
    auto endpoint=nw_connection_copy_endpoint(conn);
    const auto peer=(const sockaddr_in *)nw_endpoint_get_address(endpoint);
    if (!peer || peer->sin_family!=AF_INET || peer->sin_addr.s_addr!=htonl(INADDR_LOOPBACK)) failAt(__LINE__);
    nw_connection_set_queue(conn,queue);
    nw_connection_set_state_changed_handler(conn,^(nw_connection_state_t state,nw_error_t) {
        if (state==nw_connection_state_failed) exit(refused);
        if (state!=nw_connection_state_ready) return;
        static NSData *proof=nil;
        NSString *alpn=URApplicationProtocol(conn);
        if ([alpn isEqualToString:@"uni-remote/1"] && !proof) {
            proof=URVideoProof(conn);
            if (proof.length!=32) failAt(__LINE__);
            nw_connection_send(conn,dispatch_data_create("C",1,queue,DISPATCH_DATA_DESTRUCTOR_DEFAULT),
                NW_CONNECTION_DEFAULT_MESSAGE_CONTEXT,true,^(nw_error_t error) {
                    if (error) failAt(__LINE__);
                });
            return;
        }
        if (![alpn isEqualToString:@"uni-remote/video-2"] || !proof) exit(refused);
        if (URVideoProof(conn)) failAt(__LINE__);
        nw_connection_receive(conn,32,32,^(dispatch_data_t bytes,nw_content_context_t,bool,nw_error_t error) {
            NSData *received=(NSData *)bytes;
            if (error || received.length!=32 || timingsafe_bcmp(received.bytes,proof.bytes,32)) exit(refused);
            proof=nil;
            const uint8_t ok=1;
            nw_connection_send(conn,dispatch_data_create(&ok,1,queue,DISPATCH_DATA_DESTRUCTOR_DEFAULT),
                NW_CONNECTION_FINAL_MESSAGE_CONTEXT,true,^(nw_error_t failure) {
                    exit(failure ? fixtureError : 0);
                });
        });
    });
    nw_connection_start(conn);
}
}

int main(int argc,char **) {
    alarm(10);
    if (argc!=1 || geteuid()==0) return fixtureError;
    @autoreleasepool {
        auto data=NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
        NSDictionary *input=[NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
        if (![input isKindOfClass:NSDictionary.class]) return fixtureError;
        NSData *json=[input[@"identity"] dataUsingEncoding:NSUTF8StringEncoding];
        auto identity=URIdentityFromJSON(json,input[@"pin"]);
        if (!identity) return malformed;
        auto queue=dispatch_queue_create("local.uniremote.tls-test",DISPATCH_QUEUE_SERIAL);
        auto params=URServerParameters(identity,input[@"peer"],queue);
        CFRelease(identity);
        if (!params) return malformed;
        if (![input[@"listen"] boolValue]) return 0;
        sockaddr_in local{};
        local.sin_len=sizeof(local);
        local.sin_family=AF_INET;
        local.sin_addr.s_addr=htonl(INADDR_LOOPBACK);
        auto address=nw_endpoint_create_address((sockaddr *)&local);
        if (!address) return fixtureError;
        nw_parameters_set_local_endpoint(params,address);
        nw_parameters_set_required_interface_type(params,nw_interface_type_loopback);
        auto listener=nw_listener_create(params);
        if (!listener) return fixtureError;
        nw_listener_set_queue(listener,queue);
        nw_listener_set_new_connection_limit(listener,2);
        nw_listener_set_state_changed_handler(listener,^(nw_listener_state_t state,nw_error_t error) {
            if (state==nw_listener_state_failed) {
                fprintf(stderr,"loopback listener failure %d\n",nw_error_get_error_code(error));
                failAt(__LINE__);
            }
            if (state==nw_listener_state_ready) {
                printf("%u\n",nw_listener_get_port(listener));
                fflush(stdout);
            }
        });
        nw_listener_set_new_connection_handler(listener,^(nw_connection_t conn) {accept(conn,queue);});
        nw_listener_start(listener);
    }
    dispatch_main();
}
