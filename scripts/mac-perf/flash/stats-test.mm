// CPU-only. No GUI, sockets, media frames or real user input.
#include "flash/Stats.hpp"
#include <array>
#include <atomic>
#include <cassert>
#include <cmath>
#include <cstdio>
#include <limits>
#include <thread>

namespace {
using ur::flash::Stats;
std::atomic<uint64_t> tick{0};
uint64_t now() {return tick.load();}
double number(NSDictionary *d,NSString *key) {
    id value=d[key];
    assert([value isKindOfClass:NSNumber.class]);
    return [value doubleValue];
}
void eq(double x,double y) {assert(std::abs(x-y)<1e-6);}
void syncAndPresent() {
    tick=100000;
    Stats stats(now);
    tick=118000;
    stats.sync(100000,603000,604000,107000); // 6 ms, host clock ahead by 500 ms
    stats.sync(110000,611000,611500,112500); // 2 ms, more precise
    stats.sync(113000,605000,606000,118000); // larger, asymmetric RTT
    stats.reset();
    auto empty=stats.report();
    assert(!empty[@"clockCoverage"] && !empty[@"echoCoverage"]);
    assert(![empty[@"samples"] count]);
    tick=120000;
    stats.mark(559821);
    tick=126000;
    stats.mark(912846);
    tick=171000;
    // A late callback must be sorted by presentation time. The two holds
    // contribute [10,20) ms and [20,50) ms, a uniform [10,50) ms.
    stats.presented(3,650000,167000,170000,559821,10);
    stats.presented(1,620000,128000,130000,559821,95.5);
    stats.presented(2,620000,139000,140000,559821,50);
    stats.presented(4,640000,166000,170000,912846,70); // duplicate time
    stats.presented(2,630000,160000,163000,912846,70); // duplicate ordinal
    stats.presented(5,630000,165000,164000,912846,1);  // decoded after shown
    stats.presented(6,630000,165000,172001,912846,1);  // unreasonable future
    NSDictionary *report=stats.report();
    NSDictionary *counts=report[@"counts"],*samples=report[@"samples"];
    eq(number(report,@"ms"),53);
    eq(number(report,@"echoCoverage"),0.5);
    eq(number(report,@"clockCoverage"),1);
    eq(number(report,@"visibleDurationMs"),40);
    eq(number(counts,@"presented"),3);
    eq(number(counts,@"duplicatePresent"),2);
    eq(number(counts,@"invalidPresent"),2);
    eq(number(counts,@"marks"),2);
    eq(number(counts,@"echoed"),1);
    eq(number(counts,@"echoMissed"),1);
    eq(number(samples[@"echoMs"],@"n"),1);
    eq(number(samples[@"echoMs"],@"p50"),10);
    eq(number(samples[@"sharpness"],@"p99"),95.5);
    eq(number(samples[@"clockUncertaintyMs"],@"p50"),1);
    eq(number(samples[@"frameAgeMs"],@"p50"),20);
    eq(number(samples[@"frameIntervalMs"],@"max"),30);
    eq(number(samples[@"decodeToPresentMs"],@"sum"),6);
    NSDictionary *visible=samples[@"visibleAgeMs"];
    eq(number(visible,@"n"),2);
    eq(number(visible,@"p50"),30);
    eq(number(visible,@"p95"),48);
    eq(number(visible,@"p99"),49.6);
    eq(number(visible,@"max"),50);
    eq(number(visible,@"sum"),1200);
    assert(!samples[@"rttMs"]); // calibrations survive reset, samples do not
    assert([stats.report() isEqual:report]);
    NSData *json=[NSJSONSerialization dataWithJSONObject:report options:0 error:nil];
    NSString *text=[[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding];
    assert(text && ![text containsString:@"559821"] && ![text containsString:@"912846"]);
    stats.reset();
    tick=200000;
    stats.presented(7,667000,169000,180000,559821,99); // stale decode
    stats.presented(8,655000,179000,181000,559821,99); // stale capture
    stats.presented(9,675000,190000,195000,559821,99); // expired marker
    auto fresh=stats.report();
    eq(number(fresh[@"counts"],@"latePresent"),2);
    eq(number(fresh[@"counts"],@"presented"),1);
    eq(number(fresh[@"counts"],@"ignoredMarker"),1);
    assert(!fresh[@"samples"][@"echoMs"] && !fresh[@"samples"][@"sharpness"]);
    assert(!fresh[@"samples"][@"visibleAgeMs"]);
}
void missingAndStaleClocks() {
    tick=1000;
    Stats stats(now);
    tick=80000;
    stats.sync(1000,60000,60010,70000); // too slow for calibration
    stats.sync(70000,40000,40010,74000); // host clock behind
    stats.sync(71000,1000,30000,76000); // negative RTT
    stats.sync(72000,90000,90010,90011); // future
    stats.sync(50,1000,1000,5000); // previous phase
    stats.presented(1,2000,68000,71500,0,100);
    stats.presented(2,47005,78500,80000,0,100);
    NSDictionary *report=stats.report();
    eq(number(report,@"clockCoverage"),.5);
    eq(number(report[@"samples"][@"frameAgeMs"],@"p95"),1);
    eq(number(report[@"samples"][@"rttMs"],@"n"),2);
    eq(number(report[@"counts"],@"partialIntervals"),1);
    assert(!report[@"samples"][@"visibleAgeMs"]);
    tick=6200000;
    stats.presented(3,6160000,6190000,6200000,0,100);
    report=stats.report();
    eq(number(report[@"counts"],@"ageMissing"),2);
    eq(number(report[@"samples"][@"frameIntervalMs"],@"max"),6120);
    eq(number(report[@"counts"],@"partialIntervals"),2);
    assert(!report[@"samples"][@"visibleAgeMs"]);
    stats.reset();
    tick=6210000;
    stats.mark(0);
    stats.mark(42);stats.mark(42);
    tick=6220000;
    stats.presented(4,UINT64_MAX,6218000,6219000,42,-1);
    report=stats.report();
    eq(number(report,@"echoCoverage"),1);
    eq(number(report[@"counts"],@"ignoredMarker"),2);
    eq(number(report[@"samples"][@"echoMs"],@"max"),9);
    assert(!report[@"samples"][@"frameAgeMs"] && !report[@"samples"][@"sharpness"]);
}
void overlapAndLongPause() {
    tick=1000;
    Stats stats(now);
    tick=1000000;
    stats.sync(1000,1000,1000,1000);
    // Two coincident [10,20) ramps and one [15,25) ramp.
    stats.presented(1,10000,19000,20000,0,-1);
    stats.presented(2,20000,29000,30000,0,-1);
    stats.presented(3,25000,39000,40000,0,-1);
    stats.presented(4,35000,49000,50000,0,-1);
    stats.presented(5,990000,999000,1000000,0,-1);
    auto report=stats.report();
    eq(number(report,@"visibleDurationMs"),30);
    eq(number(report[@"counts"],@"partialIntervals"),1);
    NSDictionary *v=report[@"samples"][@"visibleAgeMs"];
    eq(number(v,@"n"),3);
    eq(number(v,@"p50"),15+5./3.);
    eq(number(v,@"p95"),23.5);
    eq(number(v,@"p99"),24.7);
    eq(number(v,@"sum"),500);
}
void limitsAndThreads() {
    tick=1000;
    Stats stats(now);
    stats.count("bytes",UINT64_MAX);
    stats.count("bytes",1);
    stats.count("not a key");
    stats.count(nullptr);
    stats.sample("delayMs",NAN);
    stats.sample("delayMs",INFINITY);
    stats.sample("delayMs",-1);
    stats.sample("delayMs",0);
    auto r=stats.report();
    eq(number(r[@"counts"],@"bytes"),9007199254740991.);
    eq(number(r[@"counts"],@"droppedSamples"),5);
    eq(number(r[@"samples"][@"delayMs"],@"n"),1);
    std::array<std::thread,4> threads;
    for (auto& t:threads) t=std::thread([&]{
        for (unsigned i=0;i<1200;++i) {
            stats.count("packets");
            stats.sample("delayMs",1);
            if (!(i%600)) @autoreleasepool {
                assert([NSJSONSerialization isValidJSONObject:stats.report()]);
            }
        }
    });
    for (auto& t:threads) t.join();
    r=stats.report();
    eq(number(r[@"counts"],@"packets"),4800);
    eq(number(r[@"samples"][@"delayMs"],@"n"),4096);
    eq(number(r[@"samples"][@"delayMs"],@"sum"),4095);
    eq(number(r[@"counts"],@"droppedSamples"),5+705);
    for (unsigned i=0;i<10000;i++) {
        char key[41];
        std::snprintf(key,sizeof key,"longFieldNameToVerifyReportLimit%08u",i);
        stats.count(key,UINT64_MAX);
        stats.sample(key,4567.1234567891);
    }
    r=stats.report();
    NSData *data=[NSJSONSerialization dataWithJSONObject:r options:0 error:nil];
    assert(data && data.length<64*1024);
    assert([r[@"samples"] count]<=64);
}
}
int main() {
    @autoreleasepool {
        syncAndPresent();
        missingAndStaleClocks();
        overlapAndLongPause();
        limitsAndThreads();
    }
    std::puts("flash stats CPU checks passed");
}
