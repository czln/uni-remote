#include "Preview.hpp"
#include <cassert>
#include <cstdio>
#include <limits>
#ifdef NDEBUG
#error "Assertions required"
#endif

using namespace preview;
using Event=Preview::Event;
using Action=Preview::Action;

constexpr Console aqua{true,true,true,501,501},first{true,false,{},0,0};
constexpr Output tv{1,{0,0,1920,1080},true,false,true,false};
constexpr Output secondary{2,{1920,0,2560,1600},true,true,false,false};
constexpr Window background{9,247,{-15000,-15000,30000,30000},true,true,true};
constexpr Window lock{10,247,tv.bounds,true,true,true};
constexpr Window side{11,247,secondary.bounds,true,true,true};
constexpr Output outputs[]{tv,secondary};
constexpr Window windows[]{background,lock,side};

static void checkRole(Role role,Console console) {
    constexpr auto independent=Strategy::singleWindow;
    auto one=choose(role,console,{}, {&side,1},independent);
    assert(one.source && !one.source->output && one.source->window==side);
    assert(choose(role,console,outputs,windows,independent).reason==Reason::ambiguous);
    assert(choose(role,console,{}, {},independent).reason==Reason::noWindow);
    assert(choose(role,console,{}, {&background,1},independent).reason==Reason::noWindow);
    const auto chooseOutput=[](Role r,Console c,std::span<const Output> o,std::span<const Window> w){
        return preview::choose(r,c,o,w,Strategy::existingOutput);
    };
    auto result=chooseOutput(role,console,outputs,windows);
    assert(result.source && result.source->output==secondary && result.source->window==side);
    assert(chooseOutput(role,console,{},windows).reason==Reason::noOutput);
    assert(chooseOutput(role,console,{&tv,1},windows).reason==Reason::noOutput);
    assert(chooseOutput(role,console,outputs,{}).reason==Reason::noWindow);
    assert(chooseOutput(role,console,outputs,{&background,1}).reason==Reason::noWindow);
    const Output single[]={{4,{0,0,3840,2160},true,true,false,false}};
    const Window sole[]={{12,247,single[0].bounds,true,true,true}};
    assert(chooseOutput(role,console,single,sole).source);
    auto second=side;
    second.id++;
    Window ambiguous[]{side,second};
    assert(chooseOutput(role,console,outputs,ambiguous).reason==Reason::ambiguous);
    for (int i=0;i<8;i++) {
        auto changed=side;
        switch(i) {
            case 0:changed.verified=false;break;
            case 1:changed.onScreen=false;break;
            case 2:changed.pid=1;break;
            case 3:changed.id=0;break;
            case 4:changed.bounds.x=0;break;
            case 5:changed.bounds.y=std::numeric_limits<double>::quiet_NaN();break;
            case 6:changed.unobscured=false;break;
            case 7:changed.bounds.w=0;break;
        }
        assert(!chooseOutput(role,console,outputs,{&changed,1}).source);
        // A different origin is valid in the window-only experiment.
        assert(bool(choose(role,console,{}, {&changed,1},independent).source)==(i==4));
    }
    for (int i=0;i<5;i++) {
        auto changed=secondary;
        switch(i) {
            case 0:changed.mirrored=true;break;
            case 1:changed.active=false;break;
            case 2:changed.online=false;break;
            case 3:changed.asleep=true;break;
            case 4:changed.id=0;break;
        }
        assert(!chooseOutput(role,console,{&changed,1},windows).source);
    }
    const auto after=chooseOutput(role,{true,true,false,501,501},outputs,windows);
    assert(after.reason==Reason::wrongSession);
    Preview latch;
    assert(!latch.open(0,result));
    assert(latch.open(10,result));
    assert(!latch.open(11,result));
    assert(latch.receive(10,result,true,Event::idle,0,false)==Action::discard);
    assert(latch.receive(10,result,true,Event::complete,1,true)==Action::previewOnly);
    assert(latch.receive(10,result,true,Event::complete,1,true)==Action::discard);
    assert(latch.receive(10,after,true,Event::idle,1,true)==Action::close);
    assert(!latch.open(10,result));
    assert(latch.open(11,result));
    assert(latch.receive(10,result,true,Event::complete,3,true)==Action::discard);
    assert(latch.close(10)==Action::discard);
    assert(latch.receive(11,result,false,Event::complete,1,true)==Action::close);
    assert(latch.open(12,result));
    assert(latch.receive(12,chooseOutput(role,console,{&secondary,1},{&second,1}),
                         true,Event::complete,1,true)==Action::close);
    assert(latch.open(13,one));
    assert(latch.receive(13,one,true,Event::complete,1,true)==Action::previewOnly);
    assert(latch.receive(13,result,true,Event::complete,2,true)==Action::close);
    unsigned ticket=13;
    for (auto event:{Event::complete,Event::blank,Event::suspended,Event::stopped}) {
        assert(latch.open(++ticket,result));
        assert(latch.receive(ticket,result,true,event,1,false)==Action::close);
        assert(latch.receive(ticket,result,true,Event::complete,2,true)==Action::discard);
    }
}

int main() {
    checkRole(Role::lockedAqua,aqua);
    checkRole(Role::loginWindow,first);
    // Replay only the shape of the locked Mini's CG inventory. IDs and
    // pixels are synthetic. SCK eligibility on the actual Mac is unknown.
    auto covered=lock;
    covered.unobscured=false;
    const Window observed[]{covered,side,background};
    auto byWindow=choose(Role::lockedAqua,aqua,{},observed,Strategy::singleWindow);
    auto byOutput=choose(Role::lockedAqua,aqua,outputs,observed,Strategy::existingOutput);
    assert(byWindow.source && byOutput.source && byWindow.source->window==side &&
           byOutput.source->window==side && byOutput.source->output==secondary);
    assert(!choose(Role::lockedAqua,aqua,outputs,{&covered,1},Strategy::singleWindow).source);
    assert(!choose(Role::lockedAqua,aqua,outputs,{&covered,1},Strategy::existingOutput).source);
    puts("PASS aggregate topology replay, both strategies agree if SCK offers the unobstructed window");
    assert(!aqua.matches(Role::loginWindow) && !first.matches(Role::lockedAqua));
    for (const Console& c:{Console{false,true,true,501,501},{true,true,{},501,501},
                          {true,true,true,502,501},{true,true,false,501,501},
                          {true,false,{},501,501},{true,true,true,0,0},{false,false,{},0,0}})
        assert(!c.matches(Role::lockedAqua) && !c.matches(Role::loginWindow));
    puts("PASS synthetic locked Aqua / LoginWindow, sleeping output + active secondary, "
         "ambiguous/absent output, preview only, revocation and late frames");
}
