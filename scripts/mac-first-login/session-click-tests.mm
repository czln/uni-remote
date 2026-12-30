// Compile the production adapter with simulated console, hit test and sink.
// No real accessibility calls or event posting are linked into this test.
#import <ApplicationServices/ApplicationServices.h>
#include "Console.h"
#include "LoginClick.hpp"
#include <cassert>
#include <cstdio>
#include <vector>

namespace {
int checks=0,stopAt=0,hits=0,wrongHit=0;
bool console=true,sourceAvailable=true,failUp=false;
pid_t owner=0;
struct Edge { CGEventType type; CGPoint point; CGEventFlags flags; };
std::vector<Edge> received;
bool fakeConsole(bool login) { assert(login);return console; }
AXUIElementRef fakeSystem() {
    return reinterpret_cast<AXUIElementRef>(CFRetain(kCFBooleanTrue));
}
AXError fakeHit(AXUIElementRef system,float,float,AXUIElementRef *element) {
    assert(system);
    ++hits;
    *element=fakeSystem();
    return kAXErrorSuccess;
}
AXError fakeOwner(AXUIElementRef element,pid_t *pid) {
    assert(element);
    *pid=wrongHit==hits ? owner+1 : owner;
    return kAXErrorSuccess;
}
// Exercise the exact source used by the agent even in the restricted
// environment where creating a private source fails. Never post events.
CGEventSourceRef fakeSource(CGEventSourceStateID state) {
    assert(state==kCGEventSourceStateCombinedSessionState);
    return sourceAvailable ? CGEventSourceCreate(state) : nullptr;
}
CGEventRef fakeMouse(CGEventSourceRef source,CGEventType type,CGPoint point,CGMouseButton button) {
    assert(source && button==kCGMouseButtonLeft);
    if (failUp && type==kCGEventLeftMouseUp) return nullptr;
    return CGEventCreateMouseEvent(source,type,point,button);
}
void fakePost(CGEventTapLocation where,CGEventRef event) {
    assert(where==kCGSessionEventTap && event);
    assert(CGEventGetIntegerValueField(event,kCGMouseEventClickState)==1);
    assert(CGEventGetIntegerValueField(event,kCGMouseEventButtonNumber)==kCGMouseButtonLeft);
    received.push_back({CGEventGetType(event),CGEventGetLocation(event),CGEventGetFlags(event)});
}
}

#define ur_console_matches fakeConsole
#define AXUIElementCreateSystemWide fakeSystem
#define AXUIElementCopyElementAtPosition fakeHit
#define AXUIElementGetPid fakeOwner
#define CGEventSourceCreate fakeSource
#define CGEventCreateMouseEvent fakeMouse
#define CGEventPost fakePost
#include "SessionClick.mm"

int main() {
    @autoreleasepool {
        using namespace ur::login;
        const preview::Window window{1,201,{-1920,0,1920,1080},true,true,true,
            preview::Owner::securityAgent,preview::Target{2,202,{-1150,200,380,270}}};
        const Click a{{-940,900},{-939,901},201,false},b{{-960,331},{-960,331},202,true};
        const auto run=[&](const Click& c) {
            checks=hits=0;
            received.clear();
            owner=c.owner;
            return submitSessionClick(window,c,^bool{ return ++checks!=stopAt; });
        };
        for (const auto& c:{a,b}) {
            console=false;
            assert(!run(c) && !checks && !hits && received.empty());
            console=true;
            stopAt=1;
            assert(!run(c) && checks==1 && !hits && received.empty());
            stopAt=2;
            assert(!run(c) && checks==2 && hits && received.empty());
            stopAt=0;
            wrongHit=1;
            assert(!run(c) && hits==1 && received.empty());
            wrongHit=0;
            sourceAvailable=false;
            assert(!run(c) && received.empty());
            sourceAvailable=true;
            failUp=true;
            assert(!run(c) && received.empty());
            failUp=false;
            assert(run(c) && checks==2 && received.size()==2);
            assert(received[0].type==kCGEventLeftMouseDown && received[1].type==kCGEventLeftMouseUp);
            assert(received[0].point.x==c.down.x && received[0].point.y==c.down.y);
            assert(received[1].point.x==c.up.x && received[1].point.y==c.up.y);
            for (auto event:received) assert(event.flags==(c.shift?kCGEventFlagMaskShift:0));
        }
        wrongHit=2;
        assert(!run(a) && hits==2 && received.empty());
        assert(!run({a.down,b.up,b.owner,false}) && !hits && received.empty());
        assert(!run({a.down,a.up,b.owner,false}) && !hits && received.empty());
        std::puts("PASS: verified left clicks only, including target changes and expired authorization");
    }
}
