#include "Decoder.hpp"
#include "CaptureRate.hpp"
#include <cassert>
#include <thread>

using namespace ur;
static constexpr StreamFormat format{2560,1440,60,40000,true};

static void checkCadence() {
    for (auto rate : {60,120}) {
        for (auto hz : {double(rate),rate/1.001,rate*1.004}) {
            assert(displayPacesCapture(rate,hz,false));
            assert(!displayPacesCapture(rate,hz,true));
        }
        for (auto hz : {rate*0.99,rate*1.01,0.,-1.,double(INFINITY),double(NAN),144.,240.})
            assert(!displayPacesCapture(rate,hz,false));
    }
    assert(!displayPacesCapture(30,30,false));
    assert(!displayPacesCapture(60,120,false));
    assert(!displayPacesCapture(120,60,false));
    for (unsigned rate : {60U,120U}) {
        CapturePacer test;
        test.enable(rate);
        unsigned sent=0;
        for (unsigned i=0;i<rate*60*2;i++) {
            const auto now=1000000ULL+i*1000000ULL/(rate*2);
            const auto wait=test.delayUS(now);
            if (i%2==0) {
                assert(!wait);
                test.accepted(now);
                sent++;
            } else {
                assert(wait>0 && wait<=1000000/rate+801);
                assert(!test.delayUS(now+wait)); // Static final frame.
            }
        }
        assert(sent==rate*60 && !test.delayUS(90000000));
        test.accepted(90000000);
        assert(test.delayUS(90000001)>0);
        test.enable(0);
        assert(!test.delayUS(90000001));
    }
    Metrics source(format);
    source.capture(1,2,false,true);
    source.capture(2,3,true,false);
    auto row=source.report(true);
    assert([row[@"captureCoalesced"] intValue]==1 && [row[@"captureDropped"] intValue]==1);
}

static void checkCaptureSlot() {
    CVPixelBufferRef image=nullptr;
    assert(CVPixelBufferCreate(nullptr,16,16,kCVPixelFormatType_OneComponent8,
                               nullptr,&image)==kCVReturnSuccess);
    CaptureSlot source;
    assert(!source.pending());
    source.replace(image);
    assert(source.pending() && source.get()==image);
    auto first=source.index();
    source.replace(image,true);
    assert(first==source.index()); // No extra rate-control credit for combined updates.
    source.accept();
    assert(!source.pending());
    assert(source.drop(first)==CaptureSlot::Drop::retry);
    assert(source.pending() && source.index()>first);
    source.accept();
    source.complete(first); // A stale completion cannot release the retry.
    assert(source.get()==image);
    source.complete(source.index());
    assert(!source.get() && !source.pending());

    source.replace(image);
    source.accept();
    const auto stale=source.index();
    source.replace(image);
    assert(source.drop(stale)==CaptureSlot::Drop::superseded);
    assert(source.pending());
    CVPixelBufferRelease(image);
    for (int i=0;i<2;i++) {
        source.accept();
        assert(source.drop(source.index())==CaptureSlot::Drop::retry);
        assert(source.pending() && CVPixelBufferGetWidth(source.get())==16);
    }
    source.accept();
    assert(source.drop(source.index())==CaptureSlot::Drop::exhausted);
    assert(!source.get() && !source.pending());
}

static void checkDecodeSlots() {
    Channel channel(format);
    DecodeSlots slots;
    for (int i=0;i<3;i++) assert(slots.acquire(channel));
    std::thread finishOne([&] { usleep(2500); slots.release(); });
    assert(slots.acquire(channel)); // Two original frames are still in flight.
    finishOne.join();
    std::thread cancel([&] { usleep(2500); channel.stop(); });
    assert(!slots.acquire(channel));
    cancel.join();
    for (int i=0;i<3;i++) slots.release();
    assert(!slots.acquire(channel));
}

static void checkHeaders() {
    Packet p{.kind=video,.seq=1,.display=98,.capture=100,.submit=103,.encoded=109,.sets={12,18,22},.size=160};
    assert(p.validFrame(1,true));
    assert(!p.validFrame(1,false));
    assert(!p.validFrame(2,true));
    p.size=50;
    assert(!p.validFrame(1,true));
    p.size=UINT32_MAX;
    assert(!p.validFrame(1,true));
    p.size=200;
    p.sets[0]=UINT32_MAX;
    assert(!p.validFrame(1,true));
    memset(p.sets,0,sizeof p.sets);
    assert(!p.validFrame(1,true));
    p.seq=2;
    assert(p.validFrame(2,true));
    p.submit=99;
    assert(!p.validFrame(2,true));
    p.submit=103;
    p.display=102;
    assert(!p.validFrame(2,true));
    uint8_t frame[]={0,0,0,3,38,1,19};
    assert(validSample(frame,sizeof frame,true,true));
    assert(!validSample(frame,sizeof frame-1,true,true));
    frame[4]=66;
    assert(!validSample(frame,sizeof frame,true,true));
    frame[4]=0x65;
    assert(validSample(frame,sizeof frame,false,true));
    frame[4]=0x41;
    assert(validSample(frame,sizeof frame,false,false));
    assert(!validSample(frame,sizeof frame,false,true));
    frame[4]=0x67;
    assert(!validSample(frame,sizeof frame,false,false));
}

static void checkMetrics() {
    Metrics m(format);
    uint64_t t=nowUS();
    m.present({t-8000,t-6000,t-4000,t-3000},t);
    assert(m.report(false)[@"frameAgeMs"]==NSNull.null);
    t=nowUS();
    // Host is 25 ms ahead, 1.5 ms in each direction.
    m.sync(t-4100,t+22400,t+22500,t-1000);
    m.present({t+13000,t-6000,t-4000,t-3000},t);
    auto row=m.report(false);
    assert([row[@"frameAgeMs"] doubleValue]==12);
    assert([row[@"clockBoundMs"] doubleValue]==1.5);
    assert([row[@"rtt"] doubleValue]==3);
    assert([row[@"ageSamples"] intValue]==1);
    assert([row[@"presentWaitMs"] doubleValue]==4);
    assert([row[@"renderMs"] doubleValue]==3);
    auto idle=m.report(false);
    assert([idle[@"presentFps"] doubleValue]==0);
    assert(idle[@"frameAgeMs"]==NSNull.null);
    assert(idle[@"inputFrameMs"]==NSNull.null);

    Metrics host(format),viewer(format);
    uint64_t before=nowUS();
    auto id=viewer.beginInput();
    assert(id && viewer.beginInput()==0);
    usleep(1500);
    host.posted(id);
    assert(host.afterInput(before)==0);
    t=nowUS();
    assert(host.afterInput(t)==id);
    assert(host.afterInput(t+3000000)==0);
    viewer.present({t,t,t,t,id},t+100);
    viewer.present({t,t,t,t,id},t+200);
    auto result=viewer.report(false);
    assert([result[@"inputSamples"] unsignedIntValue]==1);
    assert([result[@"inputFrameMs"] doubleValue]>1);
    assert(viewer.report(false)[@"inputFrameMs"]==NSNull.null);
}

static void checkMediaAcknowledgements() {
    Metrics m(format);
    auto initial=m.report(true);
    assert([initial[@"hostIntervalMs"] doubleValue]>=1 && !initial[@"intervalMs"]);
    assert([initial[@"targetKbps"] intValue]==format.kbps);
    assert(initial[@"mediaAckMs"]==NSNull.null && initial[@"mediaAckP95Ms"]==NSNull.null);
    // Reverse order exercises the percentile sort. Neither remote timestamps
    // nor a clock calibration are needed to measure this sender-local delay.
    for (int i=20;i>=1;--i) m.acknowledged(100,100+i*1000);
    m.acknowledged(0,100);
    m.acknowledged(200,100);
    m.acknowledged(100,30000101);
    m.targetRate(20000);
    m.targetRate(499);
    m.targetRate(format.kbps+1);
    auto active=m.report(true);
    assert([active[@"targetKbps"] intValue]==20000);
    assert([active[@"mediaAckMs"] doubleValue]==10.5);
    assert([active[@"mediaAckP95Ms"] doubleValue]==19.);
    auto idle=m.report(true);
    assert([idle[@"targetKbps"] intValue]==20000);
    assert(idle[@"mediaAckMs"]==NSNull.null && idle[@"mediaAckP95Ms"]==NSNull.null);
    m.targetRate(500);
    m.acknowledged(25,25);
    auto zero=m.report(true);
    assert([zero[@"targetKbps"] intValue]==500);
    assert([zero[@"mediaAckMs"] isEqual:@0] && [zero[@"mediaAckP95Ms"] isEqual:@0]);
    m.targetRate(format.kbps);
    m.acknowledged(42,30000042);
    auto restored=m.report(true);
    assert([restored[@"targetKbps"] intValue]==format.kbps);
    assert([restored[@"mediaAckMs"] doubleValue]==30000.);
    auto viewer=m.report(false);
    assert(!viewer[@"hostIntervalMs"] && viewer[@"intervalMs"]);
    assert(!viewer[@"targetKbps"] && !viewer[@"mediaAckMs"] && !viewer[@"mediaAckP95Ms"]);
}

static void checkMediaRoundtrips() {
    const auto empty=[](NSDictionary *row) {
        for (NSString *key in @[@"rtt",@"rttP50Ms",@"rttP95Ms",@"rttMaxMs"])
            assert(row[key]==NSNull.null);
        assert([row[@"rttSamples"] isEqual:@0]);
    };
    const auto ping=[](Metrics& stats,uint64_t received,uint64_t usec) {
        // Host spends 300 microseconds between receipt and reply; exclude it.
        const auto start=received-usec-300;
        stats.sync(start,start+usec/2,start+usec/2+300,received);
    };
    const uint64_t end=nowUS()-10000;
    Metrics startup(format);
    assert(startup.heartbeatMs()==500);
    ping(startup,end-500000,8000);
    ping(startup,end,4000);
    assert(startup.heartbeatMs()==500); // No viewer report during login.
    auto first=startup.report(false);
    assert(startup.heartbeatMs()==211);
    assert([first[@"rttSamples"] unsignedIntValue]==2 && [first[@"rtt"] doubleValue]==4.);
    assert([first[@"rttMaxMs"] doubleValue]==8. && [first[@"clockBoundMs"] doubleValue]==2.);
    assert([first[@"presentFps"] doubleValue]==0);
    assert([startup.report(false)[@"rttSamples"] unsignedIntValue]==2); // No duplicate seeding.

    Metrics regular(format);
    empty(regular.report(false));
    for (int i=20;i>=1;--i) ping(regular,end-(i-1)*211000,i*1000);
    auto row=regular.report(false);
    assert([row[@"rttSamples"] unsignedIntValue]==20);
    assert([row[@"rtt"] doubleValue]==1.);
    assert([row[@"rttP50Ms"] doubleValue]==10.);
    assert([row[@"rttP95Ms"] doubleValue]==19.);
    assert([row[@"rttMaxMs"] doubleValue]==20.);
    assert([row[@"clockBoundMs"] doubleValue]==.5);
    ping(regular,end+1000,1250000);
    row=regular.report(false);
    assert([row[@"rttMaxMs"] doubleValue]==1250.);
    assert([row[@"rtt"] doubleValue]==1250.);
    assert([row[@"clockBoundMs"] doubleValue]==.5);

    Metrics stale(format);
    empty(stale.report(false));
    ping(stale,end-2500000,1000);
    empty(stale.report(false));
    ping(stale,end,60000);
    row=stale.report(false);
    assert([row[@"rttSamples"] unsignedIntValue]==1);
    assert([row[@"rttP50Ms"] doubleValue]==60.);
    assert([row[@"clockBoundMs"] doubleValue]==.5); // Independent six-second clock.
    Metrics stalled(format);
    empty(stalled.report(false));
    ping(stalled,end-2700000,12000);
    ping(stalled,end,8000);
    row=stalled.report(false);
    assert([row[@"rttSamples"] unsignedIntValue]==1 && [row[@"rttMaxMs"] doubleValue]==8.);

    Metrics window(format);
    empty(window.report(false));
    for (int i=59;i>=0;i--) ping(window,end-i*200000,i*1000);
    row=window.report(false);
    assert([row[@"rttSamples"] unsignedIntValue]==50);
    assert([row[@"rttMaxMs"] doubleValue]==49.);
    assert([row[@"rtt"] isEqual:@0]);
    Metrics bounded(format);
    empty(bounded.report(false));
    for (int i=99;i>=0;i--) ping(bounded,end-i*1000,i*1000);
    row=bounded.report(false);
    assert([row[@"rttSamples"] unsignedIntValue]==64);
    assert([row[@"rttMaxMs"] doubleValue]==63.);
    Metrics invalid(format);
    empty(invalid.report(false));
    invalid.sync(0,1,1,end);
    invalid.sync(end+1,1,1,end);
    invalid.sync(end-100,100,10,end);
    invalid.sync(end-100,10,1000,end);
    invalid.sync(end-8000001,1,1,end);
    empty(invalid.report(false));
    Metrics host(format);
    assert(!host.report(true)[@"rttSamples"] && host.heartbeatMs()==500);
}

static void checkPresentIntervals() {
    const auto empty=[](NSDictionary *row) {
        assert(row[@"presentIntervalMs"]==NSNull.null);
        assert(row[@"presentIntervalP95Ms"]==NSNull.null);
        assert(row[@"presentIntervalMaxMs"]==NSNull.null);
        assert([row[@"presentIntervalSamples"] isEqual:@0]);
    };
    // All times use the viewer clock. No host clock sync or input required.
    const uint64_t end=nowUS()-1000;
    Metrics m(format);
    uint64_t when=end-2000000;
    m.present({},when);
    empty(m.report(false));
    for (int i=1;i<=20;i++) {
        when+=i*1000;
        m.present({},when);
    }
    // A long idle period separates two continuous sections, even if no
    // intermediate report was requested. Only the latest section contributes.
    m.present({},end);
    empty(m.report(false));
    Metrics visible(format);
    when=end-210000;
    visible.present({},when);
    for (int i=1;i<=20;i++) {
        when+=i*1000;
        visible.present({},when);
    }
    auto row=visible.report(false);
    assert([row[@"presentIntervalMs"] doubleValue]==10.);
    assert([row[@"presentIntervalP95Ms"] doubleValue]==19.);
    assert([row[@"presentIntervalMaxMs"] doubleValue]==20.);
    assert([row[@"presentIntervalSamples"] unsignedIntValue]==20);
    assert(row[@"frameAgeMs"]==NSNull.null);
    empty(visible.report(false));

    Metrics order(format);
    order.present({},end-30000);
    order.present({},end);
    order.present({},end-20000);
    order.present({},end-20000);
    row=order.report(false);
    assert([row[@"presentIntervalSamples"] unsignedIntValue]==2);
    assert([row[@"presentIntervalMs"] doubleValue]==10.);
    assert([row[@"presentIntervalMaxMs"] doubleValue]==20.);
    order.present({},end);
    empty(order.report(false));

    Metrics gap(format);
    gap.present({},end-1025001);
    gap.present({},end-525001);
    gap.present({},end-25000);
    gap.present({},end);
    row=gap.report(false);
    assert([row[@"presentIntervalSamples"] unsignedIntValue]==1);
    assert([row[@"presentIntervalMs"] doubleValue]==25.);

    Metrics stale(format);
    stale.present({},end-900000);
    stale.present({},end-800000);
    empty(stale.report(false));
    Metrics rolling(format);
    for (int i=24;i>=0;i--) rolling.present({},end-i*500000);
    row=rolling.report(false);
    assert([row[@"presentIntervalSamples"] unsignedIntValue]==19);
    assert([row[@"presentIntervalMs"] doubleValue]==500.);
    Metrics bounded(format);
    for (int i=3000;i>=0;i--) bounded.present({},end-i*1000);
    assert([bounded.report(false)[@"presentIntervalSamples"] unsignedIntValue]==2048);
}

static void checkTransport() {
    auto link=std::make_shared<Channel>(format);
    int fd=link->openPair();
    assert(fd>=0 && link->status()==waiting);
    Packet a{.kind=ping,.seq=6}, b;
    assert(write(fd,&a,8)==8);
    assert(write(fd,(char*)&a+8,sizeof a-8)==sizeof a-8);
    assert(link->header(b) && b.kind==ping && b.seq==6);
    link->ready();
    assert(link->status()==running);
    assert(link->send({.kind=ack,.seq=1}));
    assert(read(fd,&b,sizeof b)==sizeof b && b.kind==ack && b.seq==1);
    std::thread reader([&] {Packet p;assert(!link->header(p));});
    link->stop();
    reader.join();
    link->ready();
    assert(link->status()==stopped && !link->alive());
    close(fd);
}

int main() {
    @autoreleasepool {
        checkCadence();
        checkCaptureSlot();
        checkDecodeSlots();
        checkHeaders();
        checkMetrics();
        checkMediaAcknowledgements();
        checkMediaRoundtrips();
        checkPresentIntervals();
        checkTransport();
        puts("Native media checks passed");
    }
}
