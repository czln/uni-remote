#include "Decoder.hpp"
#include "CaptureRate.hpp"
#include "ConfirmClock.hpp"
#include "VisibleAge.hpp"
#include <cassert>
#include <sys/ioctl.h>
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
    // A stale or unsent source can never be borrowed for a decoder refresh.
    assert(!source.takeForRefresh(stale));
    assert(!source.takeForRefresh(source.index()));
    source.accept();
    auto latest=source.index();
    auto retained=source.takeForRefresh(latest);
    assert(retained.get()==image && source.index()==latest+1 && !source.get());
    assert(!source.takeForRefresh(latest) && !source.takeForRefresh(latest+1));
    assert(source.drop(latest+1)==CaptureSlot::Drop::superseded);
    retained.reset();
    source.replace(image);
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

static void checkStillFeedback() {
    StillFeedback sink;
    auto pulse=sink.heartbeat(1);
    assert(pulse.kind==ping && pulse.display==stillTag && !pulse.seq &&
           !pulse.submit && !pulse.encoded && !pulse.input && !pulse.size);
    sink.received(1);
    sink.finished(1,false,100);
    assert(!sink.heartbeat(90).encoded);
    assert(!sink.heartbeat(100+stillQuietUS-1).encoded);
    pulse=sink.heartbeat(100+stillQuietUS);
    assert(pulse.encoded==1 && !pulse.submit);
    assert(!sink.heartbeat(100+2*stillQuietUS).encoded);
    sink.received(2);
    sink.finished(2,false,800000);
    sink.received(3); // A complete newer frame cancels the old drop.
    assert(!sink.heartbeat(1200000).encoded);
    sink.finished(1,true,1300000);
    assert(!sink.heartbeat(1300000).submit);
    sink.finished(3,true,1400000);
    sink.finished(2,false,1500000);
    pulse=sink.heartbeat(1800000);
    assert(pulse.submit==3 && !pulse.encoded);
    assert(!sink.heartbeat(1900000).submit);
    // Simultaneous heartbeat and decoder completion must signal once.
    for (uint64_t seq=4;seq<40;++seq) {
        sink.received(seq);
        std::thread callback([&]{sink.finished(seq,false,400000);});
        auto a=sink.heartbeat(800000);
        callback.join();
        auto b=sink.heartbeat(810000);
        assert((a.encoded==seq) != (b.encoded==seq));
    }
}

static void checkStillSource() {
    using Action=StillSource::Action;
    const Packet legacy{.kind=ping,.seq=9};
    const Packet hello{.kind=ping,.seq=10,.display=stillTag};
    const Packet missed{.kind=ping,.seq=11,.display=stillTag,.encoded=7};
    const Packet decoded{.kind=ping,.seq=12,.display=stillTag,.submit=7};
    StillSource old;
    assert(old.heartbeat(legacy,0,0,0,0,0)==Action::ignore);
    old.ack(7,56);
    old.heartbeat(hello,7,7,56,1000,500000);
    assert(!old.active() && old.heartbeat(missed,7,7,56,1000,500000)==Action::ignore);
    assert(StillSource::remaining(1000,999)==0 && !StillSource::remaining(0,900));
    assert(StillSource::remaining(1000,1000)==stillLeaseUS);
    assert(StillSource::remaining(1000,1000+stillLeaseUS-1)==1);
    assert(!StillSource::remaining(1000,1000+stillLeaseUS));
    ConfirmClock clock;
    clock.remember(7,1000,100,56);
    auto acked=clock.take(7,1010);
    assert(acked && acked->seq==7 && acked->source==56);
    StillSource base;
    base.heartbeat(hello,0,0,0,0,0);
    assert(base.active());
    base.ack(acked->seq,acked->source);
    base.ack(6,48); // reordered or duplicate ACK must not change mapping
    assert(base.heartbeat(missed,8,7,56,1000,300000)==Action::ignore);
    assert(base.heartbeat(missed,7,6,56,1000,300000)==Action::ignore);
    assert(base.heartbeat(missed,7,7,57,1000,300000)==Action::ignore);
    assert(base.heartbeat(missed,7,7,0,1000,300000)==Action::ignore);
    assert(base.heartbeat(missed,7,7,56,1000,1000+stillQuietUS-1)==Action::ignore);
    auto release=base;
    assert(release.heartbeat(decoded,7,7,56,1000,1001)==Action::release);
    auto expired=base;
    assert(expired.heartbeat(missed,7,7,56,1000,1000+stillLeaseUS)==Action::release);
    for (int i=0;i<10;i++) {
        auto p=missed;
        switch (i) {
            case 0: p.kind=ack; break;
            case 1: p.magic=0; break;
            case 2: p.seq=0; break;
            case 3: p.display=0; break;
            case 4: p.input=4; break;
            case 5: p.capture=3; break;
            case 6: p.submit=7; break;
            case 7: p.size=1; break;
            case 8: p.sets[2]=4; break;
            case 9: p.encoded=5; break;
        }
        assert(base.heartbeat(p,7,7,56,1000,400000)==Action::ignore);
    }
    assert(base.heartbeat(missed,7,7,56,1000,400000)==Action::retry);
    assert(base.heartbeat(missed,7,7,56,1000,1100000)==Action::ignore);
    auto later=missed;
    later.encoded=8;
    base.ack(8,59);
    // Two different dropped sources, two normal 211 ms pulses apart.
    assert(base.heartbeat(later,8,8,59,450000,822000)==Action::defer);
    assert(base.cooldown(822000)==78000 && base.cooldown(900000)==0);
    assert(base.heartbeat(later,8,8,59,450000,899999)==Action::defer);
    auto replaced=base;
    replaced.ack(9,60);
    assert(replaced.heartbeat(later,9,9,60,850000,900000)==Action::ignore);
    auto timeout=base;
    assert(timeout.heartbeat(later,8,8,59,450000,450000+stillLeaseUS)==Action::release);
    assert(base.heartbeat(later,8,8,59,450000,900000)==Action::retry);
    assert(base.heartbeat(later,8,8,59,450000,1500000)==Action::ignore);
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

static void checkDisabledDiagnostics() {
    constexpr StreamFormat login{1920,1080,30,40000,true};
    Channel auth(login,Diagnostics::disabled);
    Metrics separate(login,Diagnostics::disabled);
    Metrics desktop(login,Diagnostics::desktop);
    Channel ordinary(login);
    assert(!auth.stats.enabled() && !separate.enabled());
    assert(ordinary.stats.enabled() && desktop.enabled());
    assert(auth.stats.report(false)==nil && auth.stats.heartbeatMs()==500);

    // Give every entry point valid data. Neither side of login may issue a
    // marker, accumulate samples, or change cadence when polled by mistake.
    const auto exercise=[](Metrics& m) {
        for (uint32_t i=1;i<=4;++i) {
            const auto t=nowUS();
            const Frame f{.index=i,.display=t-10000,.capture=t-9000,.submit=t-8000,.encoded=t-7000};
            const Packet p{.kind=video,.seq=i,.display=f.display,.capture=f.capture,
                           .submit=f.submit,.encoded=f.encoded,.size=512,.input=i};
            const Timing v{f.capture,t-5000,t-4000,t-3000,i,1920,1080};
            m.capture(f.display,f.capture,true,true);
            m.encode(f);
            m.sent(p,t-6000);
            m.acknowledged(f.encoded,t-3000);
            m.targetRate(20000);
            m.sync(t-4000,t-3000,t-2000,t-1000);
            m.receive(p,t-6000,v.received);
            m.ackSent(v.received,t-4500);
            m.decode(v,t-6000);
            m.present(v,t);
            m.skip();
            assert(!m.beginInput());
            m.posted(i);
            assert(!m.afterInput(nowUS()));
            assert(m.report(true)==nil && m.report(false)==nil);
            assert(!m.enabled() && m.heartbeatMs()==500);
        }
    };
    exercise(auth.stats);
    exercise(separate);

    // A desktop session with the exact same format starts with clean state.
    auto row=desktop.report(false);
    assert([row[@"frames"] isEqual:@0] && [row[@"rttSamples"] isEqual:@0]);
    assert([row[@"inputPending"] isEqual:@0] && [row[@"presentIntervalSamples"] isEqual:@0]);
    for (NSString *key in @[@"inputFrameP99Ms",@"intervalP99Ms",@"freezeMaxMs",
                            @"visibleAgeP50Ms",@"visibleAgeP99Ms"])
        assert(row[key]==NSNull.null);
    assert(desktop.heartbeatMs()==211 && desktop.beginInput()==1);
    ordinary.stats.posted(1);
    exercise(auth.stats);
    assert(ordinary.stats.afterInput(nowUS())==1);
    assert([desktop.report(false)[@"inputPending"] isEqual:@1]);
}

static void checkMetrics() {
    Metrics m(format);
    uint64_t t=nowUS();
    m.present({t-8000,t-6000,t-4000,t-3000},t-1000);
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
    assert([result[@"inputMatched10s"] isEqual:@1] && [result[@"inputPending"] isEqual:@0]);
    assert([result[@"inputSuperseded10s"] isEqual:@0] && [result[@"inputExpired10s"] isEqual:@0]);
    assert([result[@"inputFrameMs"] doubleValue]>1);
    assert([result[@"inputFrameP99Ms"] isEqual:result[@"inputFrameMs"]]);
    auto quiet=viewer.report(false);
    assert(quiet[@"inputFrameMs"]==NSNull.null && quiet[@"inputFrameP99Ms"]==NSNull.null);
}

static void checkDistinctPresentations() {
    Metrics m(format);
    const auto marker=m.beginInput();
    const auto end=nowUS();
    m.sync(end-3000,end-2000,end-2000,end-1000);
    // Drop malformed clocks before they can advance the timeline.
    for (auto bad:std::array<uint64_t,4>{0,UINT64_MAX,end+1000000,end-11000000})
        m.present({.input=marker},bad);
    m.present({end-12000,end-6000,end-4000,end-3000,0,1280,720},end);
    // The next callback shares the same timestamp. It must not change the
    // visible size, consume a newer mark or alter the latency distribution.
    const Timing duplicate{end-40000,end-30000,end-20000,end-10000,marker,640,360};
    m.present(duplicate,end);
    auto row=m.report(false);
    assert([row[@"frames"] isEqual:@1] && [row[@"ageSamples"] isEqual:@1]);
    assert([row[@"frameAgeP95Ms"] isEqual:@12] && [row[@"presentWaitMs"] isEqual:@4]);
    assert([row[@"renderMs"] isEqual:@3] && [row[@"inputPending"] isEqual:@1]);
    assert([row[@"inputSamples"] isEqual:@0] && [row[@"drawableWidth"] isEqual:@1280]);
    m.present(duplicate,end);
    row=m.report(false);
    assert([row[@"frames"] isEqual:@1] && [row[@"presentFps"] isEqual:@0]);
    assert([row[@"ageSamples"] isEqual:@0] && row[@"frameAgeMs"]==NSNull.null);
    assert(row[@"renderMs"]==NSNull.null && row[@"presentWaitMs"]==NSNull.null);
    assert([row[@"inputPending"] isEqual:@1] && [row[@"inputSamples"] isEqual:@0]);
    // Do not quantize to milliseconds or discard short, distinct intervals.
    m.present(duplicate,end+1);
    row=m.report(false);
    assert([row[@"frames"] isEqual:@2] && [row[@"ageSamples"] isEqual:@2]);
    assert([row[@"inputPending"] isEqual:@0] && [row[@"inputMatched10s"] isEqual:@1]);
    assert([row[@"presentIntervalMs"] doubleValue]==.001);
    assert([row[@"drawableWidth"] isEqual:@640]);

    // A late, distinct callback cannot make a fresh percentile look stale.
    Metrics late(format);
    late.sync(end-3000,end-2000,end-2000,end-1000);
    late.present({.capture=end-15000},end);
    late.present({.capture=end-2010000},end-2000000);
    late.present({.capture=end-2050000},end-2000000);
    row=late.report(false);
    assert([row[@"frames"] isEqual:@2] && [row[@"ageSamples"] isEqual:@2]);
    assert([row[@"frameAgeP95Ms"] isEqual:@15]);
}

static void checkOutputSize() {
    Metrics viewer(format);
    assert(viewer.report(false)[@"drawableWidth"]==NSNull.null);
    const auto t=nowUS();
    viewer.present({.drawableWidth=1280,.drawableHeight=720},t);
    viewer.present({.drawableWidth=640,.drawableHeight=360},t-100);
    auto report=viewer.report(false);
    assert([report[@"drawableWidth"] isEqual:@1280] && [report[@"drawableHeight"] isEqual:@720]);
    assert([report[@"width"] intValue]==format.width && [report[@"height"] intValue]==format.height);
    assert([viewer.report(false)[@"drawableWidth"] isEqual:@1280]);
    viewer.present({.drawableWidth=2560,.drawableHeight=1440},t+100);
    report=viewer.report(false);
    assert([report[@"drawableWidth"] isEqual:@2560] && [report[@"drawableHeight"] isEqual:@1440]);
    Metrics upscaled(StreamFormat{1512,948,60,40000,true});
    upscaled.present({.drawableWidth=3024,.drawableHeight=1898},t);
    report=upscaled.report(false);
    assert([report[@"drawableWidth"] isEqual:@3024] && [report[@"drawableHeight"] isEqual:@1898]);
    viewer.present({.drawableWidth=8193,.drawableHeight=1440},t+200);
    report=viewer.report(false);
    assert(report[@"drawableWidth"]==NSNull.null && report[@"drawableHeight"]==NSNull.null);
    viewer.present({.drawableWidth=1280},t+300);
    assert(viewer.report(false)[@"drawableWidth"]==NSNull.null);
    assert(!viewer.report(true)[@"drawableWidth"]);
}

static void checkInputHistory() {
    InputHistory h;
    constexpr uint64_t start=1'000'000;
    assert(!h.begin(0));
    const auto first=h.begin(start);
    assert(first==1 && !h.begin(start+99'999));
    const auto second=h.begin(start+100'000);
    assert(second==2);
    h.presented(3,start+110'000); // No matching local input ID.
    h.presented(2,start+90'000); // Earlier than the marker itself.
    assert(h.report(start+110'000,true).pending==2);
    h.presented(second,start+125'000);
    h.presented(second,start+130'000);
    h.presented(first,start+124'000);
    auto row=h.report(start+140'000,true);
    assert(row.matched==1 && row.superseded==1 && !row.expired && !row.pending);
    assert(row.delays.size()==1 && row.delays[0]==25);
    assert(h.report(start+140'000,false).delays.empty());
    assert(h.report(start+1'625'001,true).delays.empty());
    assert(h.begin(start+1'700'000)==3);
    assert(h.report(start+3'699'999,true).pending==1);
    h.presented(3,start+3'700'000);
    row=h.report(start+3'700'000,true);
    assert(row.matched==1 && row.superseded==1 && row.expired==1 && !row.pending);
    assert(h.report(start+10'125'000,false).matched==1);
    row=h.report(start+10'125'001,false);
    assert(!row.matched && !row.superseded && row.expired==1);
    assert(!h.report(start+13'700'001,false).expired);

    // Long idle and dense input both have finite memory. Expiration is at
    // the actual two-second deadline, not when the next report is requested.
    InputHistory stream;
    for (int i=0;i<2000;i++) assert(stream.begin(start+uint64_t(i)*100'000)==unsigned(i+1));
    row=stream.report(start+200'000'000,false);
    assert(row.expired==101 && row.pending==19 && !row.superseded && !row.matched);
    row=stream.report(start+400'000'000,false);
    assert(!row.expired && !row.pending);
}

static void checkBackpressure() {
    Metrics host(format), viewer(format);
    host.capture(1,2,true,false,SkipCause::credit);
    host.capture(2,3,true,false,SkipCause::latest);
    host.capture(3,4,true,false,SkipCause::encoder);
    host.capture(4,5,true,false,SkipCause::admission);
    host.capture(5,6,false,false,SkipCause::other);
    host.capture(6,7,true,true,SkipCause::credit); // Pacing is accounted separately.
    host.skip(SkipCause::codec);
    host.skip();
    for (uint64_t i=20;i>=1;--i) {
        const Frame f{.index=i,.capture=500,.submit=1000,.encoded=1000+1000*i};
        const Packet p{.kind=video,.seq=i,.encoded=f.encoded,.size=800};
        host.encode(f);
        host.sent(p,f.encoded+2000*i);
        viewer.ackSent(2000,2000+3000*i);
    }
    viewer.ackSent(0,1);
    viewer.ackSent(200,100);
    viewer.ackSent(100,30000101);
    auto row=host.report(true);
    auto idle=host.report(true);
    assert([row[@"captureCoalesced"] isEqual:@1]);
    assert([row[@"captureDropped"] isEqual:@6] && [idle[@"captureDropped"] isEqual:@0]);
    for (NSString *k in @[@"skipOther",@"skipCredit",@"skipLatest",@"skipEncoder",@"skipAdmission",@"skipCodec"])
        assert([row[k] isEqual:@1] && [idle[k] isEqual:@0]);
    assert([row[@"encodeP95Ms"] isEqual:@19] && [row[@"packetQueueP95Ms"] isEqual:@38]);
    assert([row[@"encodeMs"] doubleValue]==10.5 && [row[@"packetQueueMs"] doubleValue]==21.);
    assert(idle[@"encodeP95Ms"]==NSNull.null && idle[@"packetQueueP95Ms"]==NSNull.null);
    assert(!row[@"ackWaitP95Ms"] && !row[@"videoRttMaxMs"]);
    viewer.skip();
    row=viewer.report(false);
    assert([row[@"ackWaitP95Ms"] isEqual:@57] && [row[@"dropped"] isEqual:@1]);
    assert(!row[@"skipOther"] && !row[@"captureDropped"] && !row[@"encodeP95Ms"] && !row[@"packetQueueP95Ms"]);
    assert(viewer.report(false)[@"ackWaitP95Ms"]==NSNull.null);
    viewer.ackSent(200,200);
    assert([viewer.report(false)[@"ackWaitP95Ms"] isEqual:@0]);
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
    assert([first[@"videoRttMaxMs"] isEqual:@8]);
    assert([first[@"presentFps"] doubleValue]==0);
    auto quiet=startup.report(false);
    assert([quiet[@"rttSamples"] unsignedIntValue]==2); // No duplicate seeding.
    assert(quiet[@"videoRttMaxMs"]==NSNull.null && [quiet[@"rttMaxMs"] isEqual:@8]);
    ping(startup,end+1000,0);
    auto zero=startup.report(false);
    assert([zero[@"videoRttMaxMs"] isEqual:@0] && [zero[@"rttMaxMs"] isEqual:@8]);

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
    assert([row[@"videoRttMaxMs"] doubleValue]==1250.);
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
    auto rejected=invalid.report(false);
    empty(rejected);
    assert(rejected[@"videoRttMaxMs"]==NSNull.null);
    Metrics host(format);
    assert(!host.report(true)[@"rttSamples"] && host.heartbeatMs()==500);
}

static void checkPresentIntervals() {
    const auto empty=[](NSDictionary *row) {
        assert(row[@"presentIntervalMs"]==NSNull.null);
        assert(row[@"presentIntervalP95Ms"]==NSNull.null);
        assert(row[@"intervalP99Ms"]==NSNull.null);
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
    assert([row[@"intervalP99Ms"] doubleValue]==20.);
    assert([row[@"freezeMaxMs"] doubleValue]==20.);
    assert([row[@"presentIntervalMaxMs"] doubleValue]==20.);
    assert([row[@"presentIntervalSamples"] unsignedIntValue]==20);
    assert(row[@"frameAgeMs"]==NSNull.null);
    empty(visible.report(false));

    Metrics percentiles(format);
    when=end-5050000;
    percentiles.present({},when);
    for (unsigned ms=1;ms<=100;++ms) {
        when+=ms*1000;
        percentiles.present({},when);
    }
    row=percentiles.report(false);
    assert([row[@"presentIntervalSamples"] isEqual:@100]);
    assert([row[@"presentIntervalP95Ms"] isEqual:@95]);
    assert([row[@"intervalP99Ms"] isEqual:@99]);
    assert([row[@"presentIntervalMaxMs"] isEqual:@100]);
    assert([row[@"freezeMaxMs"] isEqual:@100]);

    Metrics order(format);
    order.present({},end-30000);
    order.present({},end);
    order.present({},end-20000);
    order.present({},end-20000);
    row=order.report(false);
    assert([row[@"frames"] isEqual:@3]);
    assert([row[@"presentIntervalSamples"] unsignedIntValue]==2);
    assert([row[@"presentIntervalMs"] doubleValue]==10.);
    assert([row[@"presentIntervalMaxMs"] doubleValue]==20.);
    assert([row[@"freezeMaxMs"] doubleValue]==20.); // Split by the late callback.
    order.present({},end);
    order.present({},end-20000);
    row=order.report(false);
    empty(row);
    assert([row[@"frames"] isEqual:@3] && [row[@"presentFps"] isEqual:@0]);
    assert(row[@"freezeMaxMs"]==NSNull.null);

    Metrics gap(format);
    gap.present({},end-1025001);
    gap.present({},end-525001);
    gap.present({},end-25000);
    gap.present({},end);
    row=gap.report(false);
    assert([row[@"presentIntervalSamples"] unsignedIntValue]==1);
    assert([row[@"presentIntervalMs"] doubleValue]==25.);
    assert([row[@"freezeMaxMs"] doubleValue]==500.001);

    // A still desktop can span reports. Charge the hold once when it
    // closes, then keep the short new interval separate from the old one.
    Metrics quiet(format);
    quiet.present({},end-2070000);
    assert(quiet.report(false)[@"freezeMaxMs"]==NSNull.null);
    assert(quiet.report(false)[@"freezeMaxMs"]==NSNull.null);
    quiet.present({},end-70000);
    row=quiet.report(false);
    assert([row[@"freezeMaxMs"] doubleValue]==2000.);
    empty(row);
    quiet.present({},end-10000);
    quiet.present({},end-60000); // out of order, splits 60 into 10 and 50
    row=quiet.report(false);
    assert([row[@"freezeMaxMs"] doubleValue]==50.);
    quiet.present({},end);
    row=quiet.report(false);
    assert([row[@"freezeMaxMs"] doubleValue]==10.);
    assert([row[@"presentIntervalMaxMs"] doubleValue]==50.);
    quiet.present({},end-5000); // older than last period's newest frame
    assert(quiet.report(false)[@"freezeMaxMs"]==NSNull.null);
    const std::array<uint64_t,2> afterIdle{61000000,61004000};
    assert(longestClosedGapMs(afterIdle,1000000)==60000.);
    assert(!longestClosedGapMs(afterIdle,999999));
    assert(!longestClosedGapMs(afterIdle,61004000));
    assert(longestClosedGapMs(afterIdle,0)==4.);

    Metrics stale(format);
    stale.present({},end-900000);
    stale.present({},end-800000);
    row=stale.report(false);
    empty(row);
    assert([row[@"freezeMaxMs"] doubleValue]==100.);
    Metrics rolling(format);
    for (int i=24;i>=0;i--) rolling.present({},end-i*500000);
    row=rolling.report(false);
    assert([row[@"presentIntervalSamples"] unsignedIntValue]==19);
    assert([row[@"presentIntervalMs"] doubleValue]==500.);
    Metrics bounded(format);
    for (int i=3000;i>=0;i--) bounded.present({},end-i*1000);
    row=bounded.report(false);
    assert([row[@"presentIntervalSamples"] unsignedIntValue]==2048);
    assert(row[@"freezeMaxMs"]==NSNull.null); // The full interval set overflowed.
    bounded.present({},end-2900000); // Same timestamp whose entry was evicted.
    row=bounded.report(false);
    assert([row[@"frames"] isEqual:@3001] && [row[@"presentFps"] isEqual:@0]);
}

static void checkVisibleAge() {
    using Age=std::pair<uint64_t,double>;
    const auto measure=[](const std::vector<uint64_t>& times,const std::vector<Age>& ages,uint64_t now) {
        return visibleAge(times,ages,now);
    };
    const auto close=[](double x,double y){assert(std::abs(x-y)<1e-8);};
    assert(!measure({0},{{0,10}},100));
    assert(!measure({0,500001},{{0,10}},500001));
    assert(!measure({0,1000},{{0,10}},501001));
    assert(!measure({0,1000},{{0,10}},999));
    assert(!measure({0,1000},{{1000,10}},1000)); // No calibrated closed hold.
    for (auto bad:{-1.,10000.001,double(INFINITY),double(NAN)})
        assert(!measure({0,1},{{0,bad}},1));

    // The 95th percentile is exactly the left endpoint of a plateau.
    auto h=measure({0,95000,100000},{{0,5},{95000,130}},100000);
    assert(h && h->durationMs==100 && h->p95Ms==100 && h->over50Pct==55 && h->over100Pct==5);
    assert(h->p50Ms==55 && h->p99Ms==134);
    // Overlaps, exact ties, sub-millisecond data, and two inclusive limits.
    h=measure({0,10000,30000},{{0,5},{10000,3}},30000);
    assert(h && h->durationMs==30 && h->p95Ms==21.5);
    close(h->p50Ms,11.5);
    close(h->p99Ms,22.7);
    h=measure({0,1,2},{{0,.001},{1,.001}},2);
    assert(h && h->durationMs==.002);
    close(h->p95Ms,.00195);
    close(h->p50Ms,.0015);
    close(h->p99Ms,.00199);
    h=measure({0,500000},{{0,10000}},1000000);
    assert(h && h->p95Ms==10475 && h->over50Pct==100 && h->over100Pct==100);

    // A hold with no calibrated age must not extend the previous image.
    h=measure({0,10000,20000,40000,100000},{{0,10},{20000,50}},100000);
    assert(h && h->durationMs==30 && h->p95Ms==68.5 && !h->over100Pct);
    close(h->over50Pct,200./3);

    // Clip a frame already 100 ms into its hold at the window boundary.
    std::vector<uint64_t> times{0};
    for (unsigned i=200000;i<=10100000;i+=100000) times.push_back(i);
    h=measure(times,{{0,10}},10100000);
    assert(h && h->durationMs==100 && h->p95Ms==205);
    assert(h->p50Ms==160 && h->p99Ms==209);
    times.clear();
    std::vector<Age> ages;
    for (uint64_t i=0;i<=1200;i++) {
        times.push_back(i*1000000/120);
        ages.emplace_back(times.back(),20.);
    }
    h=visibleAge(times,ages,10000000);
    assert(h && h->durationMs==10000 && !h->over50Pct && !h->over100Pct);
    close(h->p95Ms,20.+9500./1200);

    const auto empty=[](NSDictionary *row) {
        for (NSString *key in @[@"visibleAgeP50Ms",@"visibleAgeP95Ms",@"visibleAgeP99Ms",@"visibleAgeDurationMs",
                                @"visibleAgeOver50Pct",@"visibleAgeOver100Pct"])
            assert(row[key]==NSNull.null);
    };
    const auto end=nowUS()-1000;
    const auto calibrate=[end](Metrics& m){m.sync(end-3000,end-2000,end-2000,end-1000);};
    Metrics m(format);
    calibrate(m);
    m.present({.capture=end-130000},end-120000);
    m.present({.capture=end-200000},end);
    m.present({.capture=end-140000},end-100000); // late insertion
    m.present({.capture=end-150000},end-100000); // same time, different age
    auto row=m.report(false);
    // Per-frame P95 includes the last image. Only the first two holds are
    // closed. Their age ranges are [10,30) and [40,140) milliseconds.
    assert([row[@"frameAgeP95Ms"] isEqual:@200] && [row[@"ageSamples"] isEqual:@3]);
    assert([row[@"presentIntervalSamples"] isEqual:@2]);
    assert([row[@"visibleAgeDurationMs"] isEqual:@120] && [row[@"visibleAgeP95Ms"] isEqual:@134]);
    assert([row[@"visibleAgeP50Ms"] isEqual:@80]);
    close([row[@"visibleAgeP99Ms"] doubleValue],138.8);
    assert([row[@"visibleAgeOver50Pct"] isEqual:@75]);
    close([row[@"visibleAgeOver100Pct"] doubleValue],100./3);
    auto json=[NSJSONSerialization dataWithJSONObject:row options:0 error:nullptr];
    assert(json.length>0 && json.length<4096);
    empty(m.report(false)); // No new frames, even when the history is fresh.
    m.present({.capture=end-220000},end-150000);
    empty(m.report(false)); // Only a late callback, no advance.
    auto host=m.report(true);
    assert(!host[@"visibleAgeP50Ms"] && !host[@"visibleAgeP95Ms"] && !host[@"visibleAgeP99Ms"]);
    assert(!host[@"freezeMaxMs"] && !host[@"intervalP99Ms"] && !host[@"inputFrameP99Ms"]);

    Metrics cold(format);
    cold.present({.capture=end-140000},end-130000);
    cold.present({.capture=end-120000},end-110000);
    empty(cold.report(false));
    calibrate(cold);
    cold.present({.capture=end-60000},end-50000);
    empty(cold.report(false)); // Sync cannot calibrate prior frames retroactively.
    cold.present({.capture=end-10000},end);
    row=cold.report(false);
    assert([row[@"visibleAgeDurationMs"] isEqual:@50] && [row[@"visibleAgeP95Ms"] isEqual:@57.5]);

    Metrics expired(format);
    // Calibration was valid when both frames arrived, but has expired by
    // the report boundary. Never revive those values from stale evidence.
    expired.sync(end-6003000,end-6002000,end-6002000,end-6001000);
    expired.present({.capture=end-30000},end-20000);
    expired.present({.capture=end-20000},end-10000);
    row=expired.report(false);
    assert(row[@"clockBoundMs"]==NSNull.null && [row[@"presentIntervalSamples"] isEqual:@1]);
    empty(row);

    Metrics stale(format);
    calibrate(stale);
    stale.present({.capture=end-650000},end-640000);
    stale.present({.capture=end-600000},end-590000);
    empty(stale.report(false));
    stale.present({.capture=end-20000},end-10000); // New section after 580 ms silence.
    empty(stale.report(false));
    stale.present({.capture=end-10000},end);
    row=stale.report(false);
    assert([row[@"visibleAgeDurationMs"] isEqual:@10] && [row[@"visibleAgeP95Ms"] isEqual:@19.5]);

    Metrics bounded(format);
    calibrate(bounded);
    for (unsigned i=0;i<=3000;i++) {
        const auto when=end-(3000-i)*1000;
        bounded.present({.capture=when-22000},when);
    }
    row=bounded.report(false);
    assert([row[@"ageSamples"] isEqual:@2048] && [row[@"presentIntervalSamples"] isEqual:@2048]);
    assert([row[@"visibleAgeDurationMs"] isEqual:@2047]); // one retained interval has no age
    close([row[@"visibleAgeP95Ms"] doubleValue],22.95);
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
    // Existing auth/legacy heartbeat is byte-for-byte zero outside seq.
    assert(link->send({.kind=ping}));
    assert(read(fd,&b,sizeof b)==sizeof b && b.seq);
    const Packet legacy{.kind=ping,.seq=b.seq};
    assert(memcmp(&b,&legacy,sizeof b)==0);
    // The old desktop header parser accepts the extended ping and uses
    // only its clock field for a proper pong. No parameter or body bytes.
    StillFeedback sink;
    sink.received(1);
    sink.finished(1,false,100);
    assert(link->send(sink.heartbeat(400000)));
    assert(read(fd,&b,sizeof b)==sizeof b && b.seq && b.encoded==1);
    assert(write(fd,&b,sizeof b)==sizeof b && link->header(a));
    assert(a.kind==ping && a.seq==b.seq && !a.size && !a.input);
    std::thread reader([&] {Packet p;assert(!link->header(p));});
    link->stop();
    reader.join();
    link->ready();
    assert(link->status()==stopped && !link->alive());
    close(fd);
}

static void checkAudioDecoderAndMetrics() {
    // 1. Host & viewer audio metrics: absent when disabled, delta-reported when enabled.
    {
        Metrics host(format);
        auto off=host.report(true);
        assert(!off[@"audioHostActive"] && !off[@"audioSendPps"] && !off[@"audioSendDropped"]);
        host.setHostAudioEnabled(true);
        host.setHostAudioActive(true);
        for (int i=0;i<10;++i) host.recordAudioSent();
        for (int i=0;i<3;++i) host.recordAudioDropped();
        auto on=host.report(true);
        assert([on[@"audioHostActive"] boolValue]==YES);
        assert([on[@"audioSendPps"] doubleValue]>0.0);
        assert([on[@"audioSendDropped"] unsignedLongLongValue]==3ULL);
        // Next interval reports 0 deltas while still active.
        auto next=host.report(true);
        assert([next[@"audioHostActive"] boolValue]==YES);
        assert([next[@"audioSendPps"] doubleValue]==0.0);
        assert([next[@"audioSendDropped"] unsignedLongLongValue]==0ULL);

        Metrics viewer(format);
        auto vOff=viewer.report(false);
        assert(!vOff[@"audioActive"] && !vOff[@"audioRcvPps"] && !vOff[@"audioBufMs"] &&
               !vOff[@"audioUnderruns"] && !vOff[@"audioOverruns"]);
        viewer.setViewerAudioSampler([](double) {
            return ViewerAudioMetrics{true,true,100.0,18.5,2,1};
        });
        auto vOn=viewer.report(false);
        assert([vOn[@"audioActive"] boolValue]==YES);
        assert([vOn[@"audioRcvPps"] doubleValue]==100.0);
        assert([vOn[@"audioBufMs"] doubleValue]==18.5);
        assert([vOn[@"audioUnderruns"] unsignedLongLongValue]==2ULL);
        assert([vOn[@"audioOverruns"] unsignedLongLongValue]==1ULL);
    }

    auto makeAudioPkt=[](uint64_t seq,uint32_t flags=0) {
        const uint64_t now=nowUS();
        Packet p{};
        p.kind=audio;
        p.seq=seq;
        p.capture=now;
        p.encoded=now;
        p.sets[0]=audioSampleRate;
        p.sets[1]=audioChannels;
        p.sets[2]=audioCodecPcm16|flags;
        p.size=audioFrameBytes;
        assert(p.validAudio());
        return p;
    };

    // 2. Decoder with OnAudio receives monotonic audio (with silence-gate seq gaps)
    //    AND >512 combined msg/s (300 audio + 300 pong) without tripping badMessage,
    //    never sends ACK, and never touches video receive metrics.
    {
        auto link=std::make_shared<Channel>(format);
        int peerFd=link->openPair();
        assert(peerFd>=0);
        std::vector<uint64_t> receivedSeqs;
        std::vector<uint8_t> firstPayload;
        Decoder dec(link,[](Image,Timing,uint64_t){},{},
            [&](const Packet& pkt,const uint8_t *bytes,size_t len) {
                receivedSeqs.push_back(pkt.seq);
                if (firstPayload.empty()) firstPayload.assign(bytes,bytes+len);
            });
        std::thread worker([&]{ dec.run(); });

        std::array<uint8_t,audioFrameBytes> payload{};
        for (size_t i=0;i<payload.size();++i) payload[i]=uint8_t((i*13+7)&0xff);
        const uint64_t base=nowUS();
        for (unsigned i=1;i<=300;++i) {
            // Include a silence-gate gap on seq 150 -> 160.
            const uint64_t seq=i<150 ? i : (i+10);
            const auto ap=makeAudioPkt(seq,i==1 || i==150 ? audioFlagDiscontinuity : 0u);
            assert(write(peerFd,&ap,sizeof ap)==sizeof ap);
            assert(write(peerFd,payload.data(),payload.size())==ssize_t(payload.size()));
            Packet pongPkt{.kind=pong,.seq=base,.display=base,.capture=base};
            assert(write(peerFd,&pongPkt,sizeof pongPkt)==sizeof pongPkt);
        }
        shutdown(peerFd,SHUT_WR);
        worker.join();
        assert(receivedSeqs.size()==300 && receivedSeqs.front()==1 && receivedSeqs.back()==310);
        assert(firstPayload.size()==payload.size() && memcmp(firstPayload.data(),payload.data(),payload.size())==0);
        // Zero ACKs must have been written back onto peerFd.
        int readable=0;
        assert(ioctl(peerFd,FIONREAD,&readable)==0 && readable==0);
        auto vStats=link->stats.report(false);
        assert([vStats[@"receiveFps"] doubleValue]==0.0);
        close(peerFd);
    }

    // 3. Decoder WITHOUT OnAudio rejects Kind::audio with badMessage.
    {
        auto link=std::make_shared<Channel>(format);
        int peerFd=link->openPair();
        assert(peerFd>=0);
        Decoder dec(link,[](Image,Timing,uint64_t){});
        std::thread worker([&]{ dec.run(); });
        const auto ap=makeAudioPkt(1);
        std::array<uint8_t,audioFrameBytes> zeros{};
        assert(write(peerFd,&ap,sizeof ap)==sizeof ap);
        assert(write(peerFd,zeros.data(),zeros.size())==ssize_t(zeros.size()));
        worker.join();
        assert(link->status()==badMessage);
        close(peerFd);
    }

    // 4. Decoder rejects non-monotonic audio seq (seq <= lastAudioSeq) with badMessage.
    {
        auto link=std::make_shared<Channel>(format);
        int peerFd=link->openPair();
        assert(peerFd>=0);
        unsigned got=0;
        Decoder dec(link,[](Image,Timing,uint64_t){},{},
            [&](const Packet&,const uint8_t*,size_t){ ++got; });
        std::thread worker([&]{ dec.run(); });
        std::array<uint8_t,audioFrameBytes> zeros{};
        const auto p1=makeAudioPkt(5);
        const auto p2=makeAudioPkt(5); // duplicate seq -> reject!
        assert(write(peerFd,&p1,sizeof p1)==sizeof p1);
        assert(write(peerFd,zeros.data(),zeros.size())==ssize_t(zeros.size()));
        assert(write(peerFd,&p2,sizeof p2)==sizeof p2);
        assert(write(peerFd,zeros.data(),zeros.size())==ssize_t(zeros.size()));
        worker.join();
        assert(got==1 && link->status()==badMessage);
        close(peerFd);
    }
}

static void checkViewerDiagCounters() {
    Metrics m(format);
    const auto t=nowUS();
    m.recordViewerDropDecode();
    m.recordViewerDropOutOfOrder();
    m.recordViewerDropOverwrite();
    m.recordViewerDropOverwrite();
    m.recordViewerDropDiscard();
    m.recordViewerGateHeld();
    m.recordViewerGateGuardTimeout();
    m.recordViewerHudDeferred();
    m.recordViewerNilDrawable();
    m.recordViewerGpuUS(420);
    m.recordViewerGpuUS(910);
    m.recordViewerNextDrawableUS(150);
    m.recordViewerNextDrawableUS(320);
    m.recordViewerCbLagUS(5200);
    m.recordViewerCbLagUS(7800);
    // Duplicate presentedTime (both == lastPresent and earlier duplicate in window).
    m.present({},t-100);
    m.present({},t);
    m.present({},t);       // dedup #1 (== lastPresent)
    m.present({},t-100);   // dedup #2 (duplicate in presentationTimes)
    const auto d=m.viewerDiagTotals();
    assert(d.dropDecode==1 && d.dropOutOfOrder==1 && d.dropOverwrite==2 &&
           d.dropDiscard==1 && d.dropDedup==2);
    assert(d.gateHeld==1 && d.gateGuardTimeouts==1 &&
           d.hudDeferred==1 && d.nilDrawable==1);
    assert(d.gpuCount==2 && d.gpuSumUs==1330 && d.gpuMaxUs==910);
    assert(d.nextDrawableCount==2 && d.nextDrawableSumUs==470 && d.nextDrawableMaxUs==320);
    assert(d.cbLagCount==2 && d.cbLagSumUs==13000 && d.cbLagMaxUs==7800);

    // Disabled diagnostics (login) records nothing.
    Metrics disabled(format,Diagnostics::disabled);
    disabled.recordViewerDropDecode();
    disabled.recordViewerDropOverwrite();
    disabled.recordViewerGateHeld();
    disabled.recordViewerGpuUS(500);
    disabled.recordViewerCbLagUS(6000);
    disabled.present({},t);
    disabled.present({},t);
    const auto dd=disabled.viewerDiagTotals();
    assert(dd.dropDecode==0 && dd.dropOverwrite==0 && dd.dropDedup==0 &&
           dd.gateHeld==0 && dd.gpuCount==0 && dd.cbLagCount==0);
}

int main() {
    @autoreleasepool {
        checkCadence();
        checkCaptureSlot();
        checkStillFeedback();
        checkStillSource();
        checkDecodeSlots();
        checkHeaders();
        checkDisabledDiagnostics();
        checkMetrics();
        checkDistinctPresentations();
        checkInputHistory();
        checkOutputSize();
        checkBackpressure();
        checkMediaAcknowledgements();
        checkMediaRoundtrips();
        checkPresentIntervals();
        checkVisibleAge();
        checkTransport();
        checkAudioDecoderAndMetrics();
        checkViewerDiagCounters();
        puts("Native media checks passed");
    }
}
