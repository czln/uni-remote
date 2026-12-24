// Single-process ceiling for the same window-only Host as the LAN test.
// No decoder or viewer. Only timing and counters leave this process.
#if !defined(UR_WINDOW_FIXTURE) || defined(UR_FIXTURE) || defined(UR_SUNSHINE_WINDOW)
#error "Build only with build-local-window.sh"
#endif
#include "Channel.hpp"
#include "CaptureRate.hpp"
#ifdef UR_WINDOW_DIAGNOSTIC
#include "WindowCadence.hpp"
#endif
#include <algorithm>
#include <charconv>
#include <string_view>
#include <thread>

namespace {
struct Profile { int width,height,hz,fps,kbps; };
// Keep source refresh separate from the negotiated encoder rate.
constexpr Profile fourK{3840,2160,60,60,60000}, high{2560,1600,120,120,60000},
                  half{2560,1600,120,60,40000};
bool options(std::string_view mode,std::string_view length,Profile& p,int& seconds) {
    if (mode=="4k60") p=fourK;
    else if (mode=="1600p120") p=high;
    else if (mode=="1600p60") p=half;
    else return false;
    const auto end=length.data()+length.size();
    auto result=std::from_chars(length.data(),end,seconds);
    return result.ec==std::errc{} && result.ptr==end && seconds>=1 && seconds<=50;
}
bool matches(Profile p,const double (&info)[7]) {
    const auto [w,h,pw,ph,scale,hz,primary]=info;
    return w==p.width && h==p.height && primary==1 && pw>=1 && ph>=1 &&
           trunc(pw)==pw && trunc(ph)==ph && scale>=1 && pw*scale==w && ph*scale==h &&
           ur::displayPacesCapture(p.hz,hz,false);
}

// Reuse the native receiver's exact frame header checks. Discard data in
// bounded chunks and acknowledge only after the last byte, never on header.
template<class Read,class Write>
bool consume(Read read,Write write,uint64_t seq,ur::Packet& packet,uint64_t& arrived) {
    if (!read(&packet,sizeof packet) || !packet.validFrame(seq,true) || packet.input ||
        packet.encoded>ur::nowUS()) return false;
    uint8_t discard[65536];
    for (size_t left=packet.size;left;) {
        const auto n=std::min(left,sizeof discard);
        if (!read(discard,n)) return false;
        left-=n;
    }
    arrived=ur::nowUS();
    const ur::Packet ack{.kind=ur::ack,.seq=seq};
    return write(&ack,sizeof ack);
}

#ifdef UR_WINDOW_DIAGNOSTIC
using ur::window_test::Snapshot;
using ur::window_test::Intervals;

// Only the reporting thread sorts the bounded interval arrays. Gaps span
// at least 1.5 physical refresh periods (even in a 60-on-120 profile).
void addIntervals(NSMutableDictionary *row,NSString *prefix,Intervals& intervals,double hz) {
    auto data=intervals.values;
    const auto n=intervals.count;
    std::sort(data,data+n);
    unsigned gaps=0;
    for (uint32_t i=0;i<n;++i) gaps+=data[i]*hz>=1500000.;
    auto percentile=[&](unsigned value)->id {
        if (!n) return NSNull.null;
        return @(data[(n*value+99)/100-1]/1000.);
    };
    row[[prefix stringByAppendingString:@"Intervals"]]=@(n);
    row[[prefix stringByAppendingString:@"Gaps"]]=@(gaps);
    row[[prefix stringByAppendingString:@"P50Ms"]]=percentile(50);
    row[[prefix stringByAppendingString:@"P95Ms"]]=percentile(95);
    row[[prefix stringByAppendingString:@"MaxMs"]]=percentile(100);
}

bool addCadence(NSMutableDictionary *row,Snapshot& sample,double hz) {
    if (!sample.valid() || !sample.elapsedUS || !std::isfinite(hz) || hz<=0) return false;
    [row addEntriesFromDictionary:@{
        @"scIntervalMs":@(sample.elapsedUS/1000.),
        @"scCallbacks":@(sample.total()),@"scCallbackFps":@(sample.total()*1e6/sample.elapsedUS),
        @"scComplete":@(sample.complete),@"scCompleteFps":@(sample.complete*1e6/sample.elapsedUS),
        @"scIdle":@(sample.idle),@"scOther":@(sample.other),@"scMissingStatus":@(sample.missingStatus),
        @"scCompleteWithoutImage":@(sample.withoutImage),@"scDisplayValid":@(sample.validDisplay),
        @"scDisplayInvalid":@(sample.invalidDisplay),@"scDisplayFuture":@(sample.futureDisplay)
    }];
    addIntervals(row,@"scCallback",sample.callbacks,hz);
    addIntervals(row,@"scCompleteCallback",sample.completeCallbacks,hz);
    addIntervals(row,@"scDisplay",sample.displays,hz);
    return true;
}

bool validTiming(bool link,bool fast,bool animation) {
    return unsigned(link)+unsigned(fast)+unsigned(animation)<=1;
}
void addSource(NSMutableDictionary *row,bool animation,uint64_t delta,uint64_t total) {
    row[@"sourceCommits"]=@(delta);
    row[@"sourceCommitsTotal"]=@(total);
    if (animation) {
        // One CA transaction installs the repeating animation. Its rendered
        // frame count is unknown, even when the screen advertises 120 Hz.
        row[@"sourceMode"]=@"caAnimation";
        row[@"sourceUpdates"]=NSNull.null;
        row[@"sourceUpdateFps"]=NSNull.null;
    }
}
#endif

struct Batch {
    unsigned count=0;
    uint64_t capturedToDrain[512],admission[512],encode[512],encodedToDrain[512];
    bool push(const ur::Packet& p,uint64_t arrived) {
        if (count==std::size(encode)) return false;
        capturedToDrain[count]=arrived-p.capture;
        admission[count]=p.submit-p.capture;
        encode[count]=p.encoded-p.submit;
        encodedToDrain[count]=arrived-p.encoded;
        ++count;
        return true;
    }
    id p95(uint64_t *samples) const {
        if (!count) return NSNull.null;
        std::sort(samples,samples+count);
        return @(samples[(count*95+99)/100-1]/1000.);
    }
};
}

#ifdef UR_LOCAL_WINDOW_CPU
#include <cassert>
int main() {
    @autoreleasepool {
        Profile p{};
        int seconds=0;
        assert(options("4k60","1",p,seconds) && seconds==1 && matches(p,{3840,2160,1920,1080,2,59.94,1}));
        assert(options("1600p120","50",p,seconds) && seconds==50 && matches(p,{2560,1600,2560,1600,1,119.88,1}));
        assert(!matches(p,{2560,1600,2560,1600,1,120,0}) && !matches(p,{2560,1600,2560,1600,1,60,1}));
        assert(!matches(p,{2560,1600,1280,800,1,120,1}) && !matches(p,{3840,2160,1920,1080,2,120,1}));
        assert(options("1600p60","10",p,seconds) && p.fps==60 && p.hz==120 && p.kbps==40000);
        assert(matches(p,{2560,1600,1280,800,2,119.88,1}));
        assert(!matches(p,{2560,1600,1280,800,2,60,1}) && !matches(p,{2560,1600,1280,800,2,120,0}));
        assert(!options("4k120","10",p,seconds));
        for (auto length:{"","0","-1","51","1.5","11x","99999999999"}) assert(!options("4k60",length,p,seconds));
        ur::Packet good{.kind=ur::video,.seq=1,.display=1,.capture=2,.submit=3,.encoded=4,.sets={3,3,3},.size=130001};
        auto check=[](ur::Packet src,uint32_t available,bool valid) {
            unsigned reads=0,acks=0;
            auto read=[&](void *dst,size_t n) {
                if (!reads++) {assert(n==sizeof src);memcpy(dst,&src,n);return true;}
                assert(!acks && n<=65536);
                if (n>available) return false;
                available-=n;
                return true;
            };
            auto write=[&](const ur::Packet *ack,size_t n) {
                assert(n==sizeof src && ack->kind==ur::ack && ack->seq==1 && !ack->size && !ack->input);
                assert(!available && reads==3);
                ++acks;
                return true;
            };
            uint64_t arrived=0;
            ur::Packet got{};
            assert(consume(read,write,1,got,arrived)==valid && acks==unsigned(valid));
        };
        check(good,good.size,true);
        check(good,good.size-1,false);
        auto bad=good; bad.seq=2; check(bad,bad.size,false);
        bad=good; bad.sets[2]=0; check(bad,bad.size,false);
        bad=good; bad.size=UINT32_MAX; check(bad,0,false);
        bad=good; bad.input=1; check(bad,bad.size,false);
        Batch b{};
        assert(b.p95(b.encode)==NSNull.null);
        for (int i=20;i>0;i--) assert(b.push(good,good.capture+1000*i));
        assert([b.p95(b.capturedToDrain) doubleValue]==19);
        puts("Offline profile, frame validation, drain-before-ACK and timing tests passed");
#ifdef UR_WINDOW_DIAGNOSTIC
        using namespace ur::window_test;
        assert(validTiming(false,false,false) && validTiming(true,false,false));
        assert(validTiming(false,true,false) && validTiming(false,false,true));
        assert(!validTiming(true,true,false) && !validTiming(false,true,true) && !validTiming(true,false,true));
        Cadence counters;
        Snapshot sample{};
        auto report=[&](uint64_t now) {counters.take(sample,[=]{return now;});};
        NSMutableDictionary *row=[NSMutableDictionary dictionary];
        counters.record(Status::complete,1000000,1001000,true);
        report(1005000);
        assert(sample.complete==1 && sample.futureDisplay==1 && !sample.callbacks.count);
        assert(!addCadence(row,sample,120.)); // warmup
        counters.record(Status::idle,1008333);
        counters.record(Status::complete,1016667,1017667,true);
        counters.record(Status::other,1020000,0,false,false);
        report(2005000);
        assert(sample.valid() && sample.total()==3 && sample.missingStatus==1 && sample.idle==1);
        assert(sample.complete==1 && sample.validDisplay==1 && sample.futureDisplay==1);
        assert(sample.callbacks.count==3 && sample.completeCallbacks.count==1 && sample.displays.count==1);
        assert(addCadence(row,sample,120.) && [row[@"scCallbackGaps"] intValue]==0);
        assert([row[@"scCompleteCallbackGaps"] intValue]==1 && [row[@"scDisplayGaps"] intValue]==1);
        assert([row[@"scDisplayP95Ms"] doubleValue]==16.667 && [row[@"scCallbackP50Ms"] doubleValue]==8.333);
        assert([row[@"scCompleteFps"] intValue]==1 && [row[@"scCallbackFps"] intValue]==3);
        assert(addCadence(row,sample,60.) && [row[@"scDisplayGaps"] intValue]==0);
        addSource(row,true,0,1);
        assert(row[@"sourceUpdates"]==NSNull.null && row[@"sourceUpdateFps"]==NSNull.null);
        assert([row[@"sourceCommits"] intValue]==0 && [row[@"sourceCommitsTotal"] intValue]==1);
        counters.record(Status::complete,2010000,1017667,true); // duplicate
        counters.record(Status::complete,2011000,1017667,true); // still duplicate
        counters.record(Status::complete,2012000,1017666,true); // backwards
        counters.record(Status::complete,2013000,0,false); // no display time or image
        counters.record(Status::complete,2014000,UINT64_MAX,true); // wrong clock
        counters.record(Status::complete,2015000,2014900,true); // new baseline
        report(3005000);
        assert(sample.valid() && sample.complete==6 && sample.withoutImage==1);
        assert(sample.invalidDisplay==5 && sample.validDisplay==1 && !sample.displays.count);
        assert(addCadence(row,sample,120.) && row[@"scDisplayP95Ms"]==NSNull.null);
        report(4005000);
        assert(addCadence(row,sample,120.) && !sample.total() && row[@"scCallbackP50Ms"]==NSNull.null);
        assert([NSJSONSerialization isValidJSONObject:row]);
        for (unsigned i=0;i<=Intervals::capacity;++i) counters.record(Status::idle,4005001+i);
        report(5005000);
        assert(!sample.valid() && sample.callbacks.overflow && !addCadence(row,sample,120.));
        puts("Offline cadence windows, status, timestamp, gap, overflow and animation accounting tests passed");
#endif
    }
}
#else

#include <CommonCrypto/CommonDigest.h>
#include <CoreGraphics/CoreGraphics.h>
#include <dlfcn.h>
#include <mach-o/dyld.h>
#include <sys/resource.h>
#include <csignal>
#include <sys/stat.h>

namespace {
// The fixture was originally built with the production install name.
// Resolve only the two byte-pinned sibling fixtures, with no rpath lookup.
void *fixture(const char *name,const char *expected) {
    char exe[PATH_MAX],path[PATH_MAX];
    uint32_t size=sizeof exe;
    if (_NSGetExecutablePath(exe,&size) || !realpath(exe,path)) return nullptr;
    auto slash=strrchr(path,'/');
    if (!slash) return nullptr;
    const std::string file=std::string(path,slash+1)+name;
    struct stat st{};
    if (lstat(file.c_str(),&st) || !S_ISREG(st.st_mode) || st.st_uid!=geteuid() ||
        (st.st_mode&0022) || st.st_size<=0 || st.st_size>8*1024*1024) return nullptr;
    NSData *data=[NSData dataWithContentsOfFile:[NSString stringWithUTF8String:file.c_str()]];
    if (!data || data.length!=size_t(st.st_size)) return nullptr;
    unsigned char digest[CC_SHA256_DIGEST_LENGTH];
    CC_SHA256(data.bytes,CC_LONG(data.length),digest);
    char hex[sizeof digest*2+1];
    for (size_t i=0;i<sizeof digest;i++) snprintf(hex+2*i,3,"%02x",digest[i]);
    if (strcmp(hex,expected)) return nullptr;
    return dlopen(file.c_str(),RTLD_NOW|RTLD_LOCAL|RTLD_FIRST);
}
struct API {
    uint32_t (*ur_version)();
    void *(*ur_open)(uintptr_t,uint32_t,int,int,int,int,bool,int*);
    void (*ur_source_hz)(void*,double);
    void (*ur_start)(void*);
    int (*ur_status)(void*);
    int (*ur_metrics)(void*,void*,int);
#ifdef UR_WINDOW_DIAGNOSTIC
    bool (*ur_test_window_sample)(Snapshot*,uint32_t);
#endif
    void (*ur_close)(void*);
    uint32_t (*ur_test_window_open)(double*,uint32_t);
    int (*ur_test_window_tick)();
    uint64_t (*ur_test_window_updates)();
    void (*ur_test_window_close)();

    bool load() {
        auto host=fixture("Window.dylib",UR_WINDOW_SHA);
        auto source=fixture("TestWindow.dylib",UR_SOURCE_SHA);
        if (!host || !source) return false;
#define BIND(lib,fn) if (!(fn=reinterpret_cast<decltype(fn)>(dlsym(lib,#fn)))) return false
        BIND(host,ur_version);
        if (ur_version()!=102 || dlsym(host,"ur_open_login")) return false;
        BIND(host,ur_open);
        BIND(host,ur_source_hz);
        BIND(host,ur_start);
        BIND(host,ur_status);
        BIND(host,ur_metrics);
#ifdef UR_WINDOW_DIAGNOSTIC
        BIND(host,ur_test_window_sample);
#endif
        BIND(host,ur_close);
        BIND(source,ur_test_window_open);
        BIND(source,ur_test_window_tick);
        BIND(source,ur_test_window_updates);
        BIND(source,ur_test_window_close);
#undef BIND
        return true; // Keep both images loaded until Host's async teardown ends.
    }
};

bool primaryMatches(CGDirectDisplayID display,Profile p,double hz) {
    if (!display || CGMainDisplayID()!=display || !CGDisplayIsActive(display)) return false;
    auto mode=CGDisplayCopyDisplayMode(display);
    if (!mode) return false;
    const bool ok=CGDisplayModeGetPixelWidth(mode)==size_t(p.width) &&
        CGDisplayModeGetPixelHeight(mode)==size_t(p.height) &&
        std::abs(CGDisplayModeGetRefreshRate(mode)-hz)<.01;
    CGDisplayModeRelease(mode);
    return ok;
}

struct Session {
    API api{};
    void *host=nullptr;
    int fd=-1;
    std::thread reader;
    std::atomic<bool> failed=false,ready=false;
    std::mutex mutex;
    Batch batch{};
    ~Session() {
        if (fd>=0) shutdown(fd,SHUT_RDWR);
        if (reader.joinable()) reader.join();
        if (fd>=0) close(fd);
        if (host) api.ur_close(host);
        if (api.ur_test_window_close) api.ur_test_window_close();
    }
    bool connectLocal(uint32_t window,Profile p,double hz) {
        host=api.ur_open(0,window,p.width,p.height,p.fps,p.kbps,true,&fd);
        sockaddr_storage peer{};
        socklen_t size=sizeof peer;
        int yes=1;
        if (!host || fd<0 || getpeername(fd,(sockaddr*)&peer,&size) || peer.ss_family!=AF_UNIX ||
            setsockopt(fd,SOL_SOCKET,SO_NOSIGPIPE,&yes,sizeof yes)) return false;
        api.ur_source_hz(host,hz);
        reader=std::thread([this]{drain();});
        api.ur_start(host);
        return true;
    }
    void drain() {
        auto readAll=[this](void *dst,size_t length) {
            auto bytes=static_cast<unsigned char*>(dst);
            while (length) {
                auto n=read(fd,bytes,length);
                if (n<0 && errno==EINTR) continue;
                if (n<=0) return false;
                length-=n; bytes+=n;
            }
            return true;
        };
        auto writeAll=[this](const void *src,size_t length) {
            auto bytes=static_cast<const unsigned char*>(src);
            while (length) {
                auto n=write(fd,bytes,length);
                if (n<0 && errno==EINTR) continue;
                if (n<=0) return false;
                length-=n; bytes+=n;
            }
            return true;
        };
        for (uint64_t seq=1;;++seq) {
            ur::Packet packet{};
            uint64_t arrived=0;
            if (!consume(readAll,writeAll,seq,packet,arrived)) break;
            std::lock_guard lock(mutex);
            if (!batch.push(packet,arrived)) break;
            ready=true;
        }
        failed=true;
    }
    NSDictionary *sample(Batch& out) {
        char bytes[4096];
        int n=api.ur_metrics(host,bytes,sizeof bytes);
        if (n<=0 || n>int(sizeof bytes)) return nil;
        {
            std::lock_guard lock(mutex);
            out=batch;
            batch.count=0;
        }
        NSData *data=[NSData dataWithBytes:bytes length:n];
        id values=[NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
        if (![values isKindOfClass:NSDictionary.class]) return nil;
        NSMutableDictionary *stats=[NSMutableDictionary dictionary];
        for (NSString *key in @[@"captureFps",@"encodeFps",@"sendFps",@"sendMbps",@"captureDropped",
              @"captureCoalesced",@"targetKbps",@"powerEfficientEncoder",@"captureMs",@"captureQueueMs",
              @"encodeMs",@"packetQueueMs",@"mediaAckMs",@"mediaAckP95Ms"]) {
            id value=values[key];
            if (value==NSNull.null && [key hasSuffix:@"Ms"]) stats[key]=value;
            else if ([value isKindOfClass:NSNumber.class] && std::isfinite([value doubleValue]) &&
                     [value doubleValue]>=0) stats[key]=value;
            else return nil;
        }
        return stats;
    }
};

int fail(const char *why) {
    fprintf(stderr,"LocalWindow: %s\n",why);
    return 1;
}
int run(Profile p,int seconds) {
    for (const char *name:{"UR_WINDOW_DISPLAY_LINK","UR_WINDOW_OVERSAMPLE","UR_CONSTANT_TARGET"})
        if (getenv(name) && strcmp(getenv(name),"1")) return fail("expected flags set to 1 or absent");
    const bool link=getenv("UR_WINDOW_DISPLAY_LINK"), fast=getenv("UR_WINDOW_OVERSAMPLE");
#ifdef UR_WINDOW_DIAGNOSTIC
    const auto ca=getenv("UR_WINDOW_CA_ANIMATION");
    const bool animation=ca!=nullptr;
    if ((ca && strcmp(ca,"1")) || !validTiming(link,fast,animation))
        return fail("select only one animation mode and set its flag to 1");
#else
    if (getenv("UR_WINDOW_CA_ANIMATION")) return fail("requires --diagnostic build");
#endif
    const bool fixed=getenv("UR_CONSTANT_TARGET");
    const auto interval=getenv("UR_WINDOW_INTERVAL");
    if ((link && (fast || !UR_HAS_DISPLAY_LINK)) || (interval && strcmp(interval,"0")) ||
        getenv("UR_REFERENCE_ENCODER")) return fail("unsupported timing or encoder override");
    if (setenv("UR_REQUIRE_PRIMARY","1",1) ||
        (p.hz==120 ? setenv("UR_WINDOW_120","1",1) : unsetenv("UR_WINDOW_120"))) return fail("profile");
    Session session;
    auto& a=session.api;
    if (!a.load()) return fail("fixture hash, owner, mode or ABI mismatch");
    double info[7]={};
    const auto window=a.ur_test_window_open(info,7);
    const auto display=CGMainDisplayID();
    auto valid=[&]{return primaryMatches(display,p,info[5]);};
    if (!window || !matches(p,info) || !valid()) return fail("primary window size or refresh mismatch");
    const uint64_t start=ur::nowUS();
    uint64_t checked=start,previous=0,updates=0,first=0;
    int second=0;
    while (second<seconds) @autoreleasepool {
        if (a.ur_test_window_tick()) return fail("window moved, resized or closed");
        const auto now=ur::nowUS();
        if (now-checked>=100000) {
            if (!valid()) return fail("primary display mode changed");
            checked=now;
        }
        if (!session.host && now-start>=450000 && !session.connectLocal(window,p,info[5]))
            return fail("failed to open local host socketpair");
        if (session.host) {
            const int state=a.ur_status(session.host);
            if (state<0 || state>1 || session.failed) {
                fprintf(stderr,"LocalWindow: host status %d or invalid local media\n",state);
                return 1;
            }
            if (!first && state==ur::running && session.ready) first=now;
            if (!first && now-start>5500000) return fail("no first frame");
            // Exclude setup and the first half-second of encoded output.
            if (first && ((!previous && now-first>=500000) || (previous && now-previous>=1000000))) {
                if (!valid()) return fail("primary display mode changed");
                Batch batch{};
#ifdef UR_WINDOW_DIAGNOSTIC
                Snapshot cadence{};
                if (!a.ur_test_window_sample(&cadence,sizeof cadence)) return fail("invalid SCStream counters");
#endif
                auto stats=session.sample(batch);
                auto current=a.ur_test_window_updates();
                if (!stats || current<updates || ![stats[@"powerEfficientEncoder"] boolValue] ||
                    (fixed && [stats[@"targetKbps"] intValue]!=p.kbps)) return fail("invalid counters");
                if (previous) {
                    const auto elapsed=now-previous,delta=current-updates;
#ifdef UR_WINDOW_DIAGNOSTIC
                    const bool sourceActive=(animation ? current==1 && !delta : delta!=0) && cadence.complete;
#else
                    const bool sourceActive=delta!=0;
#endif
                    const bool active=sourceActive && batch.count && [stats[@"captureFps"] doubleValue]>0 &&
                        [stats[@"encodeFps"] doubleValue]>0;
                    NSMutableDictionary *row=[stats mutableCopy];
                    [row addEntriesFromDictionary:@{
                        @"second":@(++second),@"intervalMs":@(elapsed/1000.),@"width":@(p.width),
                        @"height":@(p.height),@"targetFps":@(p.fps),@"hz":@(info[5]),@"primary":@YES,
                        @"sourceMode":link?@"displayLink":fast?@"oversample":@"timer",
                        @"sourceUpdates":@(delta),@"sourceUpdateFps":@(delta*1e6/elapsed),
                        @"constantTarget":@(fixed),@"uncapped":@(interval!=nullptr),@"localAckFrames":@(batch.count),
                        @"localAckFps":@(batch.count*1e6/elapsed),@"active":@(active),
                        @"captureToDrainP95Ms":batch.p95(batch.capturedToDrain),
                        @"captureQueueP95Ms":batch.p95(batch.admission),@"encodeP95Ms":batch.p95(batch.encode),
                        @"encodedToDrainP95Ms":batch.p95(batch.encodedToDrain)
                    }];
#ifdef UR_WINDOW_DIAGNOSTIC
                    addSource(row,animation,delta,current);
                    if (!addCadence(row,cadence,info[5])) return fail("invalid SCStream intervals");
#endif
                    NSData *line=[NSJSONSerialization dataWithJSONObject:row options:0 error:nil];
                    if (!line || fwrite(line.bytes,1,line.length,stdout)!=line.length ||
                        putchar('\n')==EOF || fflush(stdout)) return fail("output failed");
                    if (!active) return fail("source, capture, encoder or local ACK stalled");
                }
                previous=now;
                updates=current;
            }
        }
        usleep(fast?1000:3000);
    }
    return valid() && !a.ur_test_window_tick() && !session.failed &&
           a.ur_status(session.host)==ur::running ? 0 : fail("invalid final state");
}
}

int main(int argc,char **argv) {
    alarm(60);
    signal(SIGPIPE,SIG_IGN);
    struct rlimit none{0,0};
    if (setrlimit(RLIMIT_CORE,&none) || !geteuid()) return 1;
    Profile p{};
    int seconds=0;
    if ((argc!=2 && argc!=3) || !options(argv[1],argc==3?argv[2]:"10",p,seconds)) {
        fputs("usage: LocalWindow 4k60|1600p60|1600p120 [seconds 1..50]\n",stderr);
        return 64;
    }
    @autoreleasepool {return run(p,seconds);}
}
#endif
