#import <CoreWLAN/CoreWLAN.h>
#include <math.h>
#include <time.h>
#include <unistd.h>
#include <stdio.h>

// Read only current public signal values. Never scan, associate, change
// configuration, request location or retrieve a network name or peer.
int main(int argc, const char *argv[]) {
    if (argc!=3 || !argv[1][0]) return 2;
    const int samples=atoi(argv[2]);
    if (samples<1 || samples>240) return 2;
    alarm(samples+10);
    @autoreleasepool {
        CWInterface *network=CWWiFiClient.sharedWiFiClient.interface;
        if (!network || ![network.interfaceName isEqualToString:@(argv[1])]) return 3;
        setbuf(stdout,NULL);
        puts("elapsedMs,rssiDbm,noiseDbm,txLinkMbps");
        const uint64_t start=clock_gettime_nsec_np(CLOCK_UPTIME_RAW);
        for (int i=0;i<samples;i++) @autoreleasepool {
            const long signal=network.rssiValue, noise=network.noiseMeasurement;
            const double rate=network.transmitRate;
            uint64_t now=clock_gettime_nsec_np(CLOCK_UPTIME_RAW);
            printf("%.2f,",(now-start)/1.e6);
            if (signal<0 && signal>=-150) printf("%ld",signal);
            putchar(',');
            if (noise<0 && noise>=-150) printf("%ld",noise);
            putchar(',');
            if (isfinite(rate) && rate>0 && rate<100000.) printf("%.1f",rate);
            putchar('\n');
            uint64_t goal=start+(uint64_t)(i+1)*1000000000ul;
            if (i+1<samples && now<goal) usleep((useconds_t)((goal-now)/1000));
        }
    }
    return 0;
}
