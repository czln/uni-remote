// Real URHost, Encoder, capture queue, dispatch timer, notifications and socketpair.
// Advance only the test clock. Nothing here measures scheduling performance.
#include "AdmissionHostVT.hpp"

@interface URHost (AdmissionTest)
- (void)setMatchedPacing;
- (void)feedAt:(uint64_t)time;
- (uint64_t)deadline;
- (dispatch_source_t)deadlineTimer;
- (void)pauseDeadline:(bool)pause;
- (void)drainStopped;
@end

@implementation URHost (AdmissionTest)
- (void)setMatchedPacing {
    // The CPU fixture omits SCStream configuration. Prime the regular desktop
    // pacing policy for a display running at the negotiated nominal rate.
    dispatch_sync(_queue,^{
        const int fps=self->_link->format.fps;
        assert(self->_pacer.configure(fps,fps,self->_authentication));
    });
}
- (void)feedAt:(uint64_t)time {
    dispatch_sync(_queue,^{
        assert(self->_encoder && self->_link->alive() && time>=mock::now);
        mock::now=time;
        auto frame=self->_fixture->frame(int(self->_sourceID+1));
        [self capture:frame.get() time:time];
    });
}
- (uint64_t)deadline {
    __block uint64_t result=0;
    dispatch_sync(_queue,^{
        assert(self->_encoder);
        result=self->_encoder->admissionDeadline();
    });
    return result;
}
- (dispatch_source_t)deadlineTimer {
    __block dispatch_source_t result=nil;
    dispatch_sync(_queue,^{result=self->_admissionTimer;});
    return result;
}
- (void)pauseDeadline:(bool)pause {
    // Block timer delivery only. A successful early admission must come from
    // the completion callback or a new source, even on a loaded machine.
    dispatch_sync(_queue,^{
        assert(self->_admissionTimer);
        if (pause) dispatch_suspend(self->_admissionTimer);
        else dispatch_resume(self->_admissionTimer);
    });
}
- (void)drainStopped {
    dispatch_sync(_queue,^{assert(!self->_encoder && !self->_admissionTimer);});
    dispatch_sync(_queue,^{}); // drain notifications from encoder.finish()
}
@end

namespace {
using namespace ur;
void eventually(auto predicate) {
    for (int i=0;i<2000;++i) {
        if (predicate()) return;
        usleep(1000);
    }
    assert(false && "Timed out waiting for the simulated pipeline");
}

struct Session {
    Link link;
    URHost *host;
    int fd;
    explicit Session(int fps=120,bool auth=false) {
        mock::reset();
        link=std::make_shared<Channel>(StreamFormat{3840,2160,fps,100000,true},
            auth?Diagnostics::disabled:Diagnostics::desktop);
        fd=link->openPair();
        assert(fd>=0);
        timeval timeout{2,0};
        assert(!setsockopt(fd,SOL_SOCKET,SO_RCVTIMEO,&timeout,sizeof timeout));
        host=[[URHost alloc] initWithLink:link display:1 authentication:auth];
        if (!auth) [host setMatchedPacing];
        [host start];
        if (auth) {
            assert(link->status()==noCapture && !link->stats.enabled() && !mock::count());
            assert(![host deadlineTimer]);
            return;
        }
        eventually([] {return mock::count()==1;});
        assert(bool([host deadlineTimer])==(fps==120));
        mock::check(1,1,true);
    }
    ~Session() {
        auto timer=[host deadlineTimer];
        [host stop];
        [host drainStopped];
        assert(!timer || dispatch_source_testcancel(timer));
        close(fd);
        host=nil;
        assert(!live);
    }
    void defer(bool suspend=false,uint64_t capture=17000) {
        [host feedAt:9300];
        mock::check(2,2,false);
        [host feedAt:capture];
        assert(mock::count()==2 && ![host deadline]); // both physical slots busy
        if (suspend) [host pauseDeadline:true];
        mock::now=20000;
        mock::finish(1); // queues the capacity wake on the real capture queue
        assert([host deadline]==26500 && mock::count()==2 && mock::arms>0);
    }
    void verifyThird(uint64_t capture,uint64_t submit) {
        for (uint64_t seq=1;seq<=3;++seq) {
            Packet p{};
            assert(recv(fd,&p,sizeof p,MSG_WAITALL)==sizeof p);
            assert(p.validFrame(seq,true) && p.size==22);
            uint8_t bytes[22];
            assert(recv(fd,bytes,sizeof bytes,MSG_WAITALL)==sizeof bytes);
            if (seq==3) assert(p.capture==capture && p.submit==submit);
        }
        assert(link->alive());
    }
};

#ifdef UR_PRESSURE_FORCE_TIMING
void timerTail() {
    Session s;
    s.defer();
    // Wake with simulated time still at 20 ms, proving the early timer
    // rechecks its absolute deadline. Then advance with no more captures.
    eventually([] {return mock::arms>=2;});
    assert(mock::count()==2 && [s.host deadline]==26500);
    mock::now=26500;
    eventually([] {return mock::count()==3;});
    assert(![s.host deadline]);
    mock::check(3,3,false);
    mock::finish(2);
    mock::finish(3);
    s.verifyThird(17000,26500);
}
void idleWake() {
    Session s;
    s.defer(true);
    mock::now=21000;
    mock::finish(2);
    assert(![s.host deadline] && mock::count()==3);
    mock::check(3,3,false);
    [s.host pauseDeadline:false];
    mock::finish(3);
    s.verifyThird(17000,21000);
}
void stillRecent() {
    Session s;
    [s.host feedAt:9300];
    [s.host feedAt:19001];
    mock::now=20000;
    mock::finish(1); // candidate age at 26500 would only be 7499 us
    assert(![s.host deadline] && !mock::arms && mock::count()==3);
    mock::finish(2);
    mock::finish(3);
    s.verifyThird(19001,20000);
}
void replace() {
    Session s;
    s.defer(true,19000); // age exactly 7500 us must still defer
    [s.host feedAt:21000]; // a genuinely new source bypasses the old deadline
    assert(![s.host deadline] && mock::count()==3);
    mock::check(3,4,false); // rejected source did not consume PTS or force sync
    [s.host pauseDeadline:false];
    mock::finish(2);
    mock::finish(3);
    s.verifyThird(21000,21000);
}
void inlineDrop() {
    Session s;
    s.defer();
    mock::next=mock::Next::inlineDrop;
    mock::now=26500;
    eventually([&] {return [s.host deadline]==33000;});
    assert(mock::count()==3);
    mock::now=27000;
    mock::finish(2);
    assert(![s.host deadline] && mock::count()==4);
    mock::check(4,4,true); // loss requested a sync retry, still the same capture
    mock::finish(4);
    s.verifyThird(17000,27000);
}
void failedSubmission() {
    Session s;
    s.defer();
    mock::next=mock::Next::error;
    mock::now=26500;
    eventually([&] {return s.link->status()==noEncoder;});
    assert(mock::count()==2);
}
#else
void singlePeak() {
    Session s;
    [s.host feedAt:9300];
    [s.host feedAt:17000];
    assert(mock::count()==2);
    mock::now=20000;
    mock::finish(1); // one delayed callback alone must not arm any timer
    assert(![s.host deadline] && !mock::arms && mock::count()==3);
    mock::finish(2);
    mock::finish(3);
    s.verifyThird(17000,20000);
}

// Drive the full host with real socketpair feedback. PTS is a source ID;
// wire sequence increments only when the mock codec actually completes.
void hostCredit() {
    Session s;
    uint64_t id=1,barrier=0;
    auto capture=[&] {
        const auto arrival=1000+(id++ * 1000000)/120;
        [s.host feedAt:arrival];
        return arrival;
    };
    auto complete=[&](unsigned ordinal,uint64_t time) {
        assert(time>=mock::now);
        mock::now=time;
        mock::finish(ordinal);
        Packet p{};
        assert(recv(s.fd,&p,sizeof p,MSG_WAITALL)==sizeof p);
        assert(p.validFrame(ordinal,true) && p.size==22 && p.encoded==time);
        uint8_t bytes[22];
        assert(recv(s.fd,bytes,sizeof bytes,MSG_WAITALL)==sizeof bytes);
        return p;
    };
    auto feedback=[&](uint64_t confirmed) {
        if (confirmed) {
            const Packet receipt{.kind=ack,.seq=confirmed};
            assert(write(s.fd,&receipt,sizeof receipt)==sizeof receipt);
        }
        // A pong orders all previous feedback dispatches. The synchronous
        // deadline read then drains those pumps on the real capture queue.
        const Packet probe{.kind=ping,.seq=++barrier};
        assert(write(s.fd,&probe,sizeof probe)==sizeof probe);
        Packet reply{};
        assert(recv(s.fd,&reply,sizeof reply,MSG_WAITALL)==sizeof reply);
        assert(reply.kind==pong && reply.seq==barrier && !reply.size);
        assert(![s.host deadline] && s.link->alive());
    };

    capture(); // second slot
    for (unsigned n=3;n<=49;++n) {
        if ((n-1)%8==0) capture(); // six replacements while both slots are full
        const auto arrival=capture();
        assert(mock::count()==n-1);
        complete(n-2,arrival+3000);
        assert(![s.host deadline] && mock::count()==n && !mock::arms);
        mock::check(n,int64_t(id),false);
        if (n-2<=45) feedback(n-2); // leave packets 46 and 47 unconfirmed
    }
    // Withhold the timer so neither assertion can pass by a timer racing
    // ahead of the new capture or of the final completion-driven wake.
    [s.host pauseDeadline:true];
    const auto old=capture();
    complete(48,old+3000);
    assert([s.host deadline]==old+9500 && mock::count()==49);
    const auto fresh=capture();
    assert(fresh<old+9500 && ![s.host deadline] && mock::count()==50);
    mock::check(50,57,false);

    const auto tail=capture();
    complete(49,tail+3000);
    assert([s.host deadline]==tail+9500 && mock::count()==50);
    const auto replaced=complete(50,tail+4000);
    assert(replaced.capture==fresh && replaced.submit==fresh);
    // The idle wake sees 50 - 45 = 5 unconfirmed packets and clears the
    // timer intent. It must not consume the static source or advance PTS.
    assert(![s.host deadline] && mock::count()==50);
    [s.host pauseDeadline:false];
    mock::now=tail+11000;
    feedback(0); // past the timeout, a ping alone cannot grant credit
    assert(mock::count()==50);
    feedback(50);
    assert(mock::count()==51);
    mock::check(51,58,false);

    // Verify the late ACK resubmission and prove pressure was reset: the
    // next old candidate with a competing frame must now go through directly.
    [s.host feedAt:tail+12000];
    [s.host feedAt:tail+18000];
    assert(mock::count()==52);
    const auto restored=complete(51,tail+21000);
    assert(restored.capture==tail && restored.submit==tail+11000);
    assert(![s.host deadline] && mock::count()==53);
    mock::check(52,59,false);
    mock::check(53,60,false);
    complete(52,tail+22000);
    complete(53,tail+23000);
    feedback(53); // no duplicate video can precede this final pong
    assert(mock::count()==53);
}

enum class Load { fullRate, credit, staticTail };
void adaptive(Load load) {
    mock::reset();
    unsigned notifications=0,idle=0,outputs=0;
    Encoder encoder({3840,2160,120,100000,true},[&](Frame&& frame) {
        assert(frame.capture<=frame.submit && frame.submit<=frame.encoded);
        ++outputs;
    });
    encoder.wakeOnCapacity([&] {++notifications;});
    encoder.deferSecondFrame([&] {++idle;});
    assert(encoder.open());
    auto image=URPattern(3840,2160).frame(1);
    uint64_t id=0,arrival=0;
    auto capture=[&] {
        arrival=1000+(id++ * 1000000)/120;
        mock::now=arrival;
    };
    auto submit=[&] {
        return encoder.encode(image.get(),id,arrival,arrival,arrival+8333);
    };
    // Keep two real semaphore slots in use. At full rate the 3 ms queue
    // waits alone must never enable deferral, even after two whole windows.
    const bool busy=load!=Load::fullRate;
    const unsigned total=busy?50:100;
    for (unsigned ordinal=1;ordinal<=total;++ordinal) {
        if (busy && ordinal>1 && (ordinal-1)%8==0) {
            capture(); // this one is superseded before capacity returns
            assert(!submit() && encoder.waitingOnCapacity());
        }
        capture();
        if (ordinal>2) {
            assert(!submit() && encoder.waitingOnCapacity() && !encoder.admissionDeadline());
            mock::now=arrival+3000;
            mock::finish(ordinal-2);
            assert(notifications==ordinal-2 && encoder.resumeCapacity());
        }
        if (busy && ordinal==50) {
            // Initial source + 48 overlapping admissions, six replacements.
            // Never count waiters as submissions or advance their PTS.
            assert(!submit() && !encoder.waitingOnCapacity() && mock::count()==49);
            assert(encoder.admissionDeadline()==arrival+9500);
            encoder.creditBlocked();
            assert(!encoder.admissionDeadline());
            if (load==Load::credit) {
                mock::now=arrival+3500; // still one in flight, before the old deadline
            } else {
                mock::now=arrival+4500;
                mock::finish(49); // a late completion can race the cancellation
                mock::now=arrival+16000; // ACK arrives after the final nominal tick
            }
        }
        assert(submit() && !encoder.admissionDeadline());
        mock::check(ordinal,int64_t(id),ordinal==1);
    }
    if (load!=Load::staticTail) mock::finish(total-1);
    mock::finish(total);
    encoder.finish();
    assert(outputs==total && mock::count()==total && !encoder.failed() && !encoder.drops());
    assert(idle<=unsigned(load==Load::staticTail));
}
#endif
void untimedRefresh() {
    mock::reset();
    std::vector<uint64_t> received;
    Encoder encoder({3840,2160,120,100000,true},
        [&](Frame&& f) {received.push_back(f.index);});
    encoder.wakeOnCapacity([] {assert(false);});
    encoder.deferSecondFrame([] {assert(false);});
    assert(encoder.open());
    auto image=URPattern(3840,2160).frame(1);
    mock::now=20000;
    assert(encoder.encode(image.get(),1,0,19000,27333));
    mock::now=20500;
    encoder.sync();
    assert(encoder.encode(image.get(),2,0,18000,0));
    assert(!encoder.admissionDeadline());
    mock::check(2,2,true);
    mock::finish(1);
    mock::finish(2);
    encoder.sync();
    mock::next=mock::Next::inlineDrop;
    assert(encoder.encode(image.get(),3,0,18000,0));
    mock::check(3,3,true);
    assert(encoder.encode(image.get(),4,0,20500,28833));
    mock::check(4,4,true); // a dropped sync request survives an untimed retry
    mock::finish(4);
    encoder.finish();
    assert((received==std::vector<uint64_t>{1,2,4}));
    assert(!encoder.failed() && encoder.drops()==1);
}
}

int main() {
    @autoreleasepool {
        alarm(30);
        unsetenv("UR_DROP_DECODE");
        unsetenv("UR_DROP_FIRST");
        setenv("UR_SINGLE_FRAME","1",1);
#ifdef UR_PRESSURE_FORCE_TIMING
        timerTail();
        idleWake();
        stillRecent();
        replace();
        inlineDrop();
        failedSubmission();
        for (int i=0;i<10;++i) {
            Session s;
            s.defer(); // stop with timer armed and an outstanding VT callback
        }
#else
        singlePeak();
        hostCredit();
        adaptive(Load::fullRate);
        adaptive(Load::credit);
        adaptive(Load::staticTail);
#endif
        untimedRefresh();
        {Session ordinary(60);assert(!mock::arms);}
        {Session authentication(120,true);assert(!mock::arms);}
        mock::reset();
#ifdef UR_PRESSURE_FORCE_TIMING
        std::puts("PASS forced 6500 us selective Host admission, timer, idle wake, replacement, drop, failure, refresh and stop");
#else
        std::puts("PASS adaptive admission, single peak, full-rate, sustained pressure, Host ACK credit reset and static tail");
#endif
    }
}
