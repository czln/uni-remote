// Deterministic in-memory state machines. No service, window or OS input.
#include "LoginInput.hpp"
#include "LoginClick.hpp"
#include "LoginConsole.hpp"
#include "BrokerLifetime.hpp"
#include "NoticeTransition.hpp"
#include "LocalNetwork.hpp"
#include "Phase.hpp"
#include "ConfirmClock.hpp"
#include "preview/Preview.hpp"
#include <cassert>
#include <cmath>
#include <cstdio>
#include <limits>
#include <tuple>

using namespace ur::login;

static void systemAccounts() {
    SystemAccount windowServer("_windowserver"),security("_securityagent");
    const auto boot=[&](uid_t (*lookup)(const char *)) {
        return loginConsole(true,false,88,0,0,0,windowServer.resolve(lookup)).matches(preview::Role::loginWindow);
    };
    assert(!boot([](const char *) -> uid_t {return 0;}));
    assert(!boot([](const char *) -> uid_t {return 501;}));
    assert(boot([](const char *name) -> uid_t {assert(!strcmp(name,"_windowserver"));return 88;}));
    assert(boot([](const char *) -> uid_t {assert(false);return 0;}));
    assert(!security.resolve([](const char *) -> uid_t {return 0;}));
    assert(security.resolve([](const char *name) -> uid_t {assert(!strcmp(name,"_securityagent"));return 92;})==92);
    assert(security.resolve([](const char *) -> uid_t {assert(false);return 0;})==92);
}

static void loginSurfaces() {
    using namespace preview;
    const Console loggedOut{true,false,{},0,0},locked{true,true,true,501,501};
    const preview::Rect frame{0,0,1920,1080};
    const Output output{1,frame,true,true,false,false};
    const Window agent{11,101,frame,true,true,true,Owner::securityAgent};
    const Window original{12,102,frame,true,true,true,Owner::loginWindow};
    const auto select=[&](Window w,Strategy strategy=Strategy::currentMain) {
        return choose(Role::loginWindow,loggedOut,{&output,1},{&w,1},strategy);
    };
    const auto selected=select(agent);
    assert(selected.source && selected.source->window==agent && selected.source->output==output);
    const auto boot=loginConsole(true,false,88,0,0,0,88);
    const auto afterLogout=loginConsole(true,false,0,0,0,0,88);
    assert(boot.matches(Role::loginWindow) && !boot.matches(Role::lockedAqua));
    assert(afterLogout.matches(Role::loginWindow) && !afterLogout.matches(Role::lockedAqua));
    auto initial=choose(Role::loginWindow,boot,{&output,1},{&agent,1},Strategy::currentMain);
    assert(initial.source && initial.source->uid==0 && initial.source->sessionOwner==88);
    assert(initial.source!=selected.source);
    for (auto invalid : {loginConsole(false,false,88,0,0,0,88),loginConsole(true,true,88,0,0,0,88),
                         loginConsole(true,false,88,501,0,0,88),loginConsole(true,false,88,0,501,0,88),
                         loginConsole(true,false,88,0,0,501,88),loginConsole(true,false,88,0,0,0,0),
                         loginConsole(true,false,89,0,0,0,88),loginConsole(true,false,501,0,0,0,501),
                         loginConsole(true,false,0,0,0,501,88)})
        assert(!invalid.matches(Role::loginWindow) && !invalid.matches(Role::lockedAqua));
    assert(select(agent,Strategy::existingOutput).source);
    assert(select(original).source);
    assert(!select(agent,Strategy::singleWindow).source);
    assert(choose(Role::lockedAqua,locked,{}, {&original,1},Strategy::singleWindow).source);
    assert(!choose(Role::lockedAqua,locked,{&output,1},{&agent,1},Strategy::currentMain).source);
    assert(!choose(Role::loginWindow,locked,{&output,1},{&agent,1},Strategy::currentMain).source);
    Window dialog=agent;
    dialog.bounds={400,250,600,400};
    assert(!select(dialog).source);
    Window changed=agent;
    changed.verified=false;
    assert(!select(changed).source);
    changed=agent;changed.unobscured=false;
    assert(!select(changed).source);
    changed=agent;changed.onScreen=false;
    assert(!select(changed).source);
    const Window both[]={original,agent};
    assert(choose(Role::loginWindow,loggedOut,{&output,1},both,Strategy::currentMain).reason==Reason::ambiguous);
    // Even if the OS reuses both numeric IDs, the bound owner cannot change.
    changed=agent;changed.owner=Owner::loginWindow;
    assert(select(changed).source && select(changed).source!=selected.source);
    const Target panel{13,103,{830,211,260,348}};
    changed=agent;changed.notice=panel;
    auto notice=select(changed);
    assert(notice.source && notice.source->window.notice==panel);
    assert(notice.source->window.login()==agent.login());
    assert(notice.source->window.bounds==frame);
    const Target full[]={agent.login(),panel},reversed[]={panel,agent.login()};
    const Target duplicate[]={panel,panel},extra[]={agent.login(),panel,original.login()};
    assert(changed.matchesFilter(full) && changed.matchesFilter(reversed));
    assert(!changed.matchesFilter(duplicate) && !changed.matchesFilter(extra));
    assert(!changed.matchesFilter({&panel,1}) && !changed.matchesFilter({full,1}));
    assert(agent.matchesFilter({full,1}) && !agent.matchesFilter(full));
    const auto point=pointerPoint(frame,0.5,0.375);
    assert(point && point->x==960 && point->y==405);
    const auto form=pointerPoint(frame,0.5,0.9);
    assert(form && form->x==960 && form->y==972);
    assert(pointerOwner(agent.login(),panel,*point)==panel.pid);
    assert(pointerOwner(agent.login(),panel,*form)==agent.pid);
    assert(pointerOwner(agent.login(),{},*point)==agent.pid);
    assert(pointerOwner(agent.login(),panel,{830,211})==panel.pid);
    assert(pointerOwner(agent.login(),panel,{1090,211})==agent.pid);
    assert(pointerOwner(agent.login(),panel,{830,559})==agent.pid);
    assert(pointerOwner(agent.login(),panel,*form,panel.pid)==panel.pid);
    assert(pointerOwner(agent.login(),panel,*point,agent.pid)==agent.pid);
    assert(!pointerOwner(agent.login(),panel,*form,999));
    assert(!pointerOwner(agent.login(),{},*point,panel.pid));
    assert(!pointerOwner(agent.login(),panel,{1920,540}));
    assert(!pointerPoint(frame,NAN,0.5) && !pointerPoint(frame,1.1,0));
    const preview::Rect offset{-1920,-100,1920,1080};
    const auto shifted=pointerPoint(offset,0.5,0.375);
    assert(shifted && shifted->x==-960 && shifted->y==305);
    assert(pointerOwner({11,101,offset},Target{13,103,{-1090,111,260,348}},*shifted)==103);
    const auto edge=pointerPoint(frame,1,1);
    assert(edge && edge->x==1919 && edge->y==1079);
    assert(!select(changed,Strategy::singleWindow).source);
    auto aquaDialog=original;
    aquaDialog.notice=panel;
    assert(!choose(Role::lockedAqua,locked,{&output,1},{&aquaDialog,1},Strategy::currentMain).source);
    Preview stream;
    assert(stream.open(1,notice));
    assert(stream.receive(1,selected,true,Preview::Event::complete,1,true)==Preview::Action::close);
    // The local preview above is still strict. Only the live first-login
    // host has a one-way transition to the original login window alone.
    assert(noticeDismissed(*notice.source,1,{}));
    assert(!noticeDismissed(*selected.source,1,{}));
    assert(!noticeDismissed(*notice.source,1,panel));
    assert(!noticeDismissed(*notice.source,2,{}));
    assert(!noticeDismissed(*notice.source,-24,{}));
    auto wrong=*notice.source;
    wrong.role=Role::lockedAqua;
    assert(!noticeDismissed(wrong,1,{}));
    wrong=*notice.source;wrong.uid=501;
    assert(!noticeDismissed(wrong,1,{}));
    wrong=*notice.source;wrong.output->bounds.x++;
    assert(!noticeDismissed(wrong,1,{}));
    wrong=*notice.source;wrong.window.verified=false;
    assert(!noticeDismissed(wrong,1,{}));
    NoticeTransition transition;
    using Frame=NoticeTransition::Frame;
    assert(transition.expected(*notice.source)==notice.source && !transition.inputFloor());
    assert(transition.frame(7,false,5)==Frame::send);
    assert(transition.begin() && !transition.begin() && transition.rebuilding());
    assert(transition.expected(*notice.source)==selected.source);
    assert(transition.frame(8,true,6)==Frame::discard);
    assert(transition.inputFloor()==NoticeTransition::paused);
    transition.installed(8);
    assert(!transition.begin() && !transition.rebuilding());
    assert(transition.frame(8,true,6)==Frame::discard);
    assert(transition.frame(9,true,6)==Frame::send);
    assert(transition.frame(7,true,7)==Frame::discard);
    assert(transition.frame(10,false,7)==Frame::send && transition.inputFloor()==6);
    assert(NoticeTransition::discardInput(transition.inputFloor(),5));
    assert(!NoticeTransition::discardInput(transition.inputFloor(),6));
    NoticeTransition broken;
    assert(broken.begin());
    broken.installed(9);
    assert(broken.frame(10,false,8)==Frame::invalid && broken.inputFloor()==NoticeTransition::paused);
    changed.notice->id++;
    assert(!noticeDismissed(*notice.source,1,changed.notice));
    assert(select(changed).source!=notice.source);
    changed.notice=panel;changed.notice->pid++;
    assert(select(changed).source!=notice.source);
    changed.notice=panel;changed.notice->bounds.x++;
    assert(select(changed).source!=notice.source);
    changed.notice=panel;changed.notice->bounds.x=-1;
    assert(!select(changed).source);
    changed.notice=panel;changed.notice->bounds=frame;
    assert(!select(changed).source);
    changed.notice=panel;changed.notice->pid=agent.pid;
    assert(!select(changed).source);
    changed.notice=panel;changed.unobscured=false;
    assert(!select(changed).source);
}

static void noticeInput() {
    using namespace preview;
    Window active{11,101,{0,0,1920,1080},true,true,true,Owner::securityAgent,
                  Target{12,102,{830,211,260,348}}};
    const auto login=active.login();
    URLoginInput keys;
    LoginPointer pointer;
    unsigned calls=0,clicks=0;
    auto route=[&](uint64_t floor,uint64_t ack,URAction action,uint32_t key=0) {
        if (NoticeTransition::reconcile(active,floor,ack,[&] {keys.clear();pointer.clear();})) return;
        const bool mouse=action==URAction::press || action==URAction::release;
        assert(keys.handle(action,key,mouse?.5:0,mouse?.4:0,
            [&](URAction type,uint32_t,double x,double y,bool shift,bool) {
                ++calls;
                if (!mouse) return true;
                return pointer.handle(active,type,*pointerPoint(active.bounds,x,y),shift,101,
                    [](URAction,PointerPoint,bool){return false;},[&](const Click& click){
                        assert(!shift && click.owner==login.pid);++clicks;return true;
                    });
            }));
    };
    route(0,1,URAction::keyDown,56);
    route(0,1,URAction::press);
    route(NoticeTransition::paused,1,URAction::release);
    route(2,1,URAction::keyDown,48);
    assert(active.notice && calls==2);
    route(2,2,URAction::release);
    route(2,2,URAction::keyUp,56);
    assert(!active.notice && active.login()==login && calls==2 && !clicks);
    route(2,2,URAction::press);
    route(2,1,URAction::release); // delayed XPC from the old picture
    route(2,2,URAction::release);
    route(2,2,URAction::keyDown,48);
    route(2,2,URAction::keyUp,48);
    assert(calls==6 && clicks==1);
}

static void sessionClicks() {
    using namespace preview;
    const Window source{11,101,{-1920,0,1920,1080},true,true,true,Owner::securityAgent,
                        Target{12,102,{-1150,190,380,270}}};
    const PointerPoint login{-950,900},notice{-960,330},edge{-1150,290};
    LoginPointer pointer;
    std::vector<Click> clicks;
    std::vector<URAction> directed;
    const auto direct=[&](URAction action,PointerPoint,bool) {
        directed.push_back(action);
        return true;
    };
    bool allow=true;
    const auto submit=[&](const Click& click) {
        assert(click.matches(source));
        if (!allow) return false;
        clicks.push_back(click);
        return true;
    };
    const auto route=[&](URAction action,PointerPoint point,uint64_t now=10,bool shift=false) {
        return pointer.handle(source,action,point,shift,now,direct,submit);
    };
    const auto press=URAction::press,up=URAction::release,move=URAction::move;
    assert(route(move,login) && clicks.empty() && directed.empty());
    assert(!route(up,login) && !route(URAction::keyDown,login));
    assert(route(press,login) && !route(press,login) && clicks.empty());
    assert(route(move,{-949,901}) && route(up,{-948,901},110000));
    assert(clicks.size()==1 && clicks.back().owner==source.pid && !pointer.needsRelease());
    assert(!route(up,login) && directed.empty());
    assert(route(press,notice) && clicks.size()==1 && !pointer.needsRelease());
    assert(route(up,notice) && clicks.size()==2 && clicks.back().owner==source.notice->pid);
    // Neither losing focus nor a delayed/cross-boundary release is a click.
    assert(route(press,notice));pointer.clear();
    assert(!route(up,notice));
    assert(route(press,login));pointer.clear();
    assert(!route(up,login));
    assert(route(press,edge) && route(move,{-1151,290}) && route(up,edge));
    assert(route(press,login) && route(up,notice));
    assert(route(press,notice) && route(move,{-940,325}) && route(up,notice));
    assert(route(press,notice) && route(up,notice,3100000));
    assert(route(press,login) && route(up,login,1));
    assert(route(press,notice) && route(up,notice,20,true));
    assert(clicks.size()==2 && directed.empty());
    // Changing a captured window invalidates the gesture, even at the same PID.
    auto changed=source;
    assert(route(press,login));
    changed.notice->id++;
    assert(!pointer.handle(changed,up,login,false,30,direct,submit));
    pointer.clear();
    changed=source;changed.verified=false;
    assert(!pointer.handle(changed,press,login,false,30,direct,submit));
    assert(!route(press,{0,290}) && !route(press,{NAN,290}));
    allow=false;
    assert(route(press,login) && !route(up,login) && !route(up,login));
    assert(clicks.size()==2 && directed.empty());
    // An actual drag continues only on the separate login-PID path.
    assert(route(press,login) && route(move,{-900,890}) && pointer.needsRelease());
    assert(route(move,notice) && route(up,notice) && !pointer.needsRelease());
    assert(directed==std::vector<URAction>({press,move,move,up}) && clicks.size()==2);
    // Without a notice the same left-click path works on the login window.
    auto plain=source;plain.notice.reset();
    allow=true;
    assert(pointer.handle(plain,press,login,true,123,direct,submit));
    assert(pointer.handle(plain,up,login,true,456,direct,submit));
    assert(clicks.size()==3 && clicks.back().shift);
}

static void network() {
    const LAN home{0xc0a80701,0xffffff00};
    assert(home.valid() && home.contains(0xc0a80702));
    for (auto wrong : {home.ip,0xc0a80700u,0xc0a807ffu,0xc0a80801u,0x7f000001u,0x08080808u})
        assert(!home.contains(wrong));
    for (auto mask : {0u,0xffffffffu,0xfffeff00u}) {
        LAN invalid{home.ip,mask};
        assert(!invalid.valid());
        assert(!invalid.contains(home.ip+1));
    }
    assert(!LAN::privateIP(0xac200001));
    assert(LAN::privateIP(0xac1f0001));
    assert(LAN::privateIP(0x0a000001));
    assert(LAN::privateIP(0xa9fe1020));
}

static void transitions() {
    Session state;
    assert(!state.alive(0) && !state.heard(0));
    assert(!state.begin(0,1,0) && !state.begin(1,0,0));
    assert(state.begin(1,1234,900));
    assert(!state.begin(2,1234,901));
    assert(!state.advance(Phase::viewing,1000));
    assert(!state.alive(6900));
    state.reset();
    assert(!state.token && !state.peer && !state.display);
    assert(state.begin(2,1234,0));
    assert(state.advance(Phase::consent,1));
    assert(!state.advance(Phase::proof,3));
    assert(!state.advance(Phase::offered,4));
    assert(state.advance(Phase::preparing,5));
    assert(state.advance(Phase::proof,9));
    assert(state.advance(Phase::starting,10));
    assert(state.advance(Phase::offered,11));
    // Visual confirmation may take longer than a negotiation step. It
    // still requires heartbeats while the user is reading the prompt.
    auto waiting=state;
    assert(waiting.alive(11999) && !waiting.alive(12000));
    assert(!waiting.advance(Phase::leaving,12));
    for (unsigned i=10000;i<=110000;i+=10000) assert(waiting.heard(i));
    auto timedOut=waiting;
    assert(waiting.advance(Phase::viewing,119999) && waiting.alive(120000));
    assert(!timedOut.advance(Phase::viewing,122000));
    assert(state.advance(Phase::viewing,12));
    assert(!state.advance(Phase::confirmed,13));
    for (unsigned i=10000;i<=110000;i+=10000) assert(state.heard(i));
    assert(state.alive(120000));
    assert(state.advance(Phase::leaving,119500));
    assert(state.advance(Phase::confirmed,120000));
    state.reset();
    assert(state.begin(3,1234,0));
    for (int i=0;i<400;i++) assert(state.heard(1));
    assert(!state.heard(2));
    assert(state.heard(1001));
}

static void brokerLifetime() {
    BrokerLifetime state;
    assert(!state.remaining(0));
    state.discarded(200);
    assert(state.remaining(201)==1999);
    state.discarded(900);
    assert(state.remaining(2200)==700);
    assert(!state.remaining(2900) && !state.until);
    assert(!state.remaining(30000));
    assert(BrokerLifetime::canRetry(1,false,1000,10000000));
    assert(!BrokerLifetime::canRetry(2,false,1000,10000000));
    assert(!BrokerLifetime::canRetry(1,true,1000,10000000));
    assert(!BrokerLifetime::canRetry(1,false,8000000,10000000));
    assert(!BrokerLifetime::canRetry(1,false,11000000,10000000));
}

static void inputs() {
    // Record only abstract actions with dummy, non-textual controls.
    std::vector<std::tuple<URAction,bool,bool>> seen;
    const auto sink=[&](URAction type,uint32_t,double,double,bool shift,bool drag) {
        seen.emplace_back(type,shift,drag);return true;
    };
    URLoginInput input;
    assert(!input.handle(URAction::none,0,0,0,sink));
    assert(!input.handle(URAction(4096),0,0,0,sink));
    for (uint32_t key:{54u,55u,58u,59u,61u,62u,122u,128u,0xffffffffu})
        assert(!input.handle(URAction::keyDown,key,0,0,sink));
    for (double x:{-0.1,1.1,double(NAN),double(INFINITY)}) {
        assert(!input.handle(URAction::move,0,x,0,sink));
        assert(!input.handle(URAction::press,0,0,x,sink));
    }
    assert(!input.handle(URAction::reset,9,0,0,sink));
    assert(input.handle(URAction::keyUp,56,0,0,sink) && seen.empty());
    assert(input.handle(URAction::keyDown,56,0,0,sink));
    assert(input.handle(URAction::keyDown,56,0,0,sink) && seen.size()==1);
    assert(input.handle(URAction::press,0,.5,.3,sink));
    assert(input.handle(URAction::move,0,.8,.7,sink));
    assert(input.reset(sink));
    assert(seen.size()==5 && std::get<1>(seen[2]) && std::get<2>(seen[2]));
    assert(std::get<0>(seen[3])==URAction::release && std::get<0>(seen[4])==URAction::keyUp);
    assert(input.reset(sink) && seen.size()==5);
    assert(input.handle(URAction::keyDown,56,0,0,sink));
    assert(input.handle(URAction::press,0,.1,.3,sink));
    input.cancelPointer();
    assert(input.reset(sink) && seen.size()==8 && std::get<0>(seen.back())==URAction::keyUp);
    auto fail=[](URAction,uint32_t,double,double,bool,bool){return false;};
    assert(!input.handle(URAction::keyDown,56,0,0,fail));
    assert(input.reset(sink) && seen.size()==8);
}

static void confirmations() {
    ur::ConfirmClock clock;
    assert(!clock.take(1,90));
    clock.remember(1,1000,32000);
    auto first=clock.take(1,1600);
    assert(first && first->encoded==1000 && first->bytes==32000);
    assert(!clock.take(1,1700));
    clock.remember(2,9000,20);
    assert(!clock.take(2,8999));
    clock.remember(3,9001,16);
    assert(!clock.take(3,8009002));
    clock.remember(4,9002,5);
    clock.remember(68,9003,6); // Wrap the shared 64-slot ACK window.
    assert(!clock.take(4,10000));
    assert(clock.take(68,10001)->bytes==6);
}

int main() {
    @autoreleasepool {
        systemAccounts();loginSurfaces();noticeInput();sessionClicks();network();transitions();brokerLifetime();inputs();confirmations();
        puts("PASS: login surfaces, notice dismissal, stale input, click routing, private LAN, session transitions, input release and confirmation timestamps");
    }
}
