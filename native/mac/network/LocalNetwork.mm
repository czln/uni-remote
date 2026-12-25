#import <Foundation/Foundation.h>
#import <Network/Network.h>
#include <arpa/inet.h>

// Called from a Koffi worker after a local connect() failure. Resolve no DNS,
// send no application data, and never use the diagnostic path for a session.
extern "C" __attribute__((visibility("default")))
int ur_local_path(const char *ip, int port) {
    @autoreleasepool {
        sockaddr_in address{};
        address.sin_len=sizeof(address);
        address.sin_family=AF_INET;
        if (!ip || port<1024 || port>65535 || inet_pton(AF_INET,ip,&address.sin_addr)!=1) return 0;
        address.sin_port=htons(port);
        auto endpoint=nw_endpoint_create_address(reinterpret_cast<const sockaddr *>(&address));
        auto params=nw_parameters_create_secure_udp(NW_PARAMETERS_DISABLE_PROTOCOL,NW_PARAMETERS_DEFAULT_CONFIGURATION);
        if (!endpoint || !params) return 0;
        auto link=nw_connection_create(endpoint,params);
        if (!link) return 0;
        auto done=dispatch_semaphore_create(0);
        nw_connection_set_queue(link,dispatch_get_global_queue(QOS_CLASS_USER_INITIATED,0));
        nw_connection_set_state_changed_handler(link,^(nw_connection_state_t state,nw_error_t) {
            if (state==nw_connection_state_waiting || state==nw_connection_state_ready ||
                state==nw_connection_state_failed) dispatch_semaphore_signal(done);
        });
        nw_connection_start(link);
        dispatch_semaphore_wait(done,dispatch_time(DISPATCH_TIME_NOW,900*NSEC_PER_MSEC));
        auto path=nw_connection_copy_current_path(link);
        nw_connection_cancel(link);
        if (!path) return 0;
        if (nw_path_get_status(path)==nw_path_status_satisfied) return 1;
        if (nw_path_get_status(path)!=nw_path_status_unsatisfied) return 0;
        const auto reason=nw_path_get_unsatisfied_reason(path);
        if (reason==nw_path_unsatisfied_reason_local_network_denied) return 2;
        if (reason==nw_path_unsatisfied_reason_vpn_inactive) return 3;
        return 0;
    }
}
