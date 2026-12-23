// CPU-only conversion and callback tests. Exercise the unmodified Sunshine
// tracker with mock encoded outputs, never an encoder, screen or connection.
#define UR_REFERENCE_CPU_TESTS 1
#include "WindowReference.mm"
#include "Decoder.hpp"
#include <cassert>
#include <sstream>
#ifdef NDEBUG
#error "Reference tests require enabled assertions"
#endif
#include <thread>

namespace {
using namespace ur;
using Bytes=std::vector<uint8_t>;
using Tracker=platf::vt::frame_tracker_t;

void nal(Bytes& bytes,uint8_t type,Bytes payload={0x81}) {
    bytes.insert(bytes.end(),{0,0,0,1,uint8_t(type<<1),1});
    bytes.insert(bytes.end(),payload.begin(),payload.end());
}
Bytes idr() {
    Bytes bytes;
    for (auto type:{32,33,34}) nal(bytes,type);
    nal(bytes,39,{2,0,0,3,1,0,0});
    nal(bytes,19,{0x80,0,0});
    nal(bytes,19,{0x90,0,0,3,0,1});
    return bytes;
}
void convert() {
    const auto sample=idr();
    Frame out;
    assert(fromAnnexB({sample,1,true},out));
    assert(out.bytes.size()==sample.size()-12);
    for (unsigned i=0;i<3;i++) {
        assert(out.sets[i]==3);
        assert(std::memcmp(out.bytes.data()+i*3,&sample[i*7+4],3)==0);
    }
    Packet header{.kind=ur::video,.seq=1,.display=1,.capture=2,.submit=3,.encoded=4,
                  .sets={3,3,3},.size=uint32_t(out.bytes.size())};
    assert(header.validFrame(1,true));
    assert(validSample(out.bytes.data()+9,out.bytes.size()-9,true,true));
    Bytes restored(sample.begin(),sample.begin()+21);
    // Recover every original byte including emulation-prevention sequences.
    for (size_t offset=9;offset<out.bytes.size();) {
        assert(offset+4<=out.bytes.size());
        uint32_t n;
        memcpy(&n,&out.bytes[offset],4);
        offset+=4;
        n=CFSwapInt32BigToHost(n);
        assert(n<=out.bytes.size()-offset);
        restored.insert(restored.end(),{0,0,0,1});
        restored.insert(restored.end(),out.bytes.begin()+offset,out.bytes.begin()+offset+n);
        offset+=n;
    }
    assert(restored==sample);

    Bytes delta;
    nal(delta,1,{0,0,3,1,2,0,0,0,4});
    nal(delta,40);
    auto data=delta.data();
    assert(fromAnnexB({std::move(delta),2,false},out));
    assert(out.bytes.data()==data);
    assert(!out.sets[0] && !out.sets[1] && !out.sets[2]);
    assert(validSample(out.bytes.data(),out.bytes.size(),true,false));
}

void malformed() {
    auto reject=[](Bytes bytes,bool key=false) {
        Frame out{.index=75,.sets={1,2,3},.bytes={91}};
        assert(!fromAnnexB({std::move(bytes),5,key},out));
        assert(out.index==75 && out.sets[0]==1 && out.sets[1]==2 && out.sets[2]==3 &&
               out.bytes==Bytes{91});
    };
    reject({});
    reject({0,0,1,2,1,3,4,5});                   // Short start code.
    reject({0,0,0,1,2,1});                       // Empty RBSP.
    reject({0,0,0,1,0x82,1,0x80});               // Forbidden bit.
    reject({0,0,0,1,2,0,0x80});                  // Invalid temporal id.
    reject({0,0,0,1,2,1,4,0,0,1,2,1,3});         // Unexpected three-byte delimiter.
    reject({0,0,0,1,2,1,4,0,0,0,1});             // Empty trailing NAL.
    reject({0,0,0,1,0,0,0,1,2,1,3});             // Empty first NAL.
    reject(idr(),false);
    for (auto types:{std::initializer_list<int>{32,33,19}, {32,34,33,19},
                     {32,33,34,32,19}, {32,33,34}, {32,33,34,39},
                     {32,33,34,1}, {32,33,34,19,1}, {19}}) {
        Bytes b;
        for (int t:types) nal(b,t);
        reject(std::move(b),true);
    }
    for (int type:{19,32,33,34,39}) {
        Bytes b;
        nal(b,type);
        reject(std::move(b));
    }
    Bytes b;
    nal(b,32,Bytes(maxParameter-1,0x80));
    for (int t:{33,34,19}) nal(b,t);
    reject(std::move(b),true);
    b.clear();
    for (int i=0;i<=4096;++i) nal(b,1);
    reject(std::move(b));
    b.clear();
    nal(b,1,Bytes(maxPayload-6,42));
    Frame out;
    assert(fromAnnexB({std::move(b),2,false},out));
    assert(out.bytes.size()==maxPayload);
    out.bytes[0]=out.bytes[1]=out.bytes[2]=0;
    out.bytes[3]=1;
    out.bytes.push_back(42);
    reject(std::move(out.bytes));
}

struct Harness {
    std::atomic<bool> failed{false};
    std::atomic<unsigned> dropped{0};
    uint64_t last=0,lost=0;
    OnFrame send=[this](Frame&& f) {
        assert(f.index>last && f.display==1 && f.capture==2 && f.submit==3 && f.encoded>=3);
        last=f.index;
    };
    OnDrop drop=[this](uint64_t i){lost=i;};
    Output out{failed,dropped,send,drop,dispatch_semaphore_create(2)};
    platf::vt_frame_sink_t sink(uint64_t index) {
        assert(dispatch_semaphore_wait(out.capacity,DISPATCH_TIME_NOW)==0);
        return makeSink(out,{index,1,2,3,0,{},{}},true);
    }
    ~Harness() {
        assert(dispatch_semaphore_wait(out.capacity,DISPATCH_TIME_NOW)==0);
        assert(dispatch_semaphore_wait(out.capacity,DISPATCH_TIME_NOW)==0);
        assert(dispatch_semaphore_wait(out.capacity,DISPATCH_TIME_NOW)!=0);
        dispatch_semaphore_signal(out.capacity);
        dispatch_semaphore_signal(out.capacity);
    }
};

void lifetime() {
    using namespace std::chrono_literals;
    auto encoded=[](){return Tracker::output_t{idr(),true,false};};
    {
        Harness h;
        Tracker tracker(2);
        const auto *a=tracker.add({1,true,h.sink(1),nullptr},10ms);
        assert(a);
        tracker.complete(a,encoded); // First output may occur before submit returns.
        assert(tracker.submitted(a,true,10ms));
        const auto *b=tracker.add({2,true,h.sink(2),nullptr},10ms);
        assert(b && tracker.submitted(b,true,10ms));
        std::thread callback([&]{tracker.complete(b,encoded);});
        callback.join();
        assert(!h.failed && !h.dropped && h.last==2);
    }
    {
        Harness h;
        Tracker tracker(2);
        const auto *a=tracker.add({4,true,h.sink(4),nullptr},10ms);
        assert(a);
        tracker.complete(a,[]{return std::nullopt;});
        assert(!tracker.submitted(a,true,10ms));
        assert(h.failed && h.dropped==1 && h.lost==4 && !h.last);
    }
    {
        Harness h;
        Tracker tracker(2);
        const auto *a=tracker.add({5,true,h.sink(5),nullptr},10ms);
        assert(a && !tracker.submitted(a,false,10ms));
        assert(h.failed && h.dropped==1 && h.lost==5);
    }
    {
        Harness h;
        {
            Tracker tracker(2);
            const auto *a=tracker.add({6,true,h.sink(6),nullptr},10ms);
            assert(a && tracker.add({7,true,h.sink(7),nullptr},10ms));
            h.out.stopping=true;
            tracker.discard();
            tracker.complete(a,encoded); // Another callback never arrives.
        }
        assert(!h.failed && !h.dropped && !h.last);
    }
    {
        Harness h;
        auto sink=h.sink(8);
        auto copy=sink;
        copy({idr(),8,true});sink({idr(),8,true});
        sink={};copy={};
        assert(h.last==8 && !h.failed && !h.dropped);
    }
    {
        Harness h;
        h.sink(9)({idr(),10,true});
        assert(h.failed && h.dropped==1 && !h.last);
    }
    {
        Harness h;
        h.sink(11)({{1},11,true});
        assert(h.failed && h.dropped==1 && !h.last);
    }
    {
        Harness h;
        Bytes delta;
        nal(delta,1);
        h.sink(12)({std::move(delta),12,false}); // First picture must be a sync sample.
        assert(h.failed && h.dropped==1 && h.lost==12 && !h.last);
    }
    {
        Harness h;
        Tracker tracker(2);
        const auto *first=tracker.add({13,true,h.sink(13),nullptr},10ms);
        assert(first);
        tracker.complete(first,encoded);
        assert(tracker.submitted(first,true,10ms));
        const auto *a=tracker.add({14,true,h.sink(14),nullptr},10ms);
        assert(a && tracker.submitted(a,true,10ms));
        const auto *b=tracker.add({15,true,h.sink(15),nullptr},10ms);
        assert(b && tracker.submitted(b,true,10ms));
        std::ostringstream expectedError;
        auto *original=std::cerr.rdbuf(expectedError.rdbuf());
        tracker.complete(b,encoded); // Reordered references terminate the tracker.
        std::cerr.rdbuf(original);
        assert(expectedError.str().find("ahead of frame")!=std::string::npos);
        tracker.complete(a,encoded);
        assert(h.failed && h.dropped==2 && h.lost==15 && h.last==13);
    }
    {
        Harness h;
        Tracker tracker(2);
        const auto *a=tracker.add({16,true,h.sink(16),nullptr},10ms);
        assert(a);
        // Stop while the tracker is reading a completed sample. Its sink
        // must still release its credit, without publishing a stale frame.
        std::atomic<bool> reading{false};
        std::thread callback([&]{
            tracker.complete(a,[&]{
                reading.store(true);
                reading.notify_one();
                h.out.stopping.wait(false);
                return encoded();
            });
        });
        reading.wait(false);
        h.out.stopping.store(true);
        h.out.stopping.notify_one();
        tracker.discard();
        callback.join();
        assert(!h.failed && !h.dropped && !h.last);
    }
}
}
int main() {
    @autoreleasepool {convert();malformed();lifetime();}
    puts("Reference packet conversion, admission and callback lifecycle passed (CPU only)");
}
