// Deterministic checks for the production lock gate with in-memory WTS,
// desktop and display state. No OS session, keyboard or capture is opened.
#include "DesktopStateWin.hpp"
#include <wtsapi32.h>
#include <cassert>
#include <cstdio>
#include <cstring>
#include <cwchar>
#include <vector>

namespace fake {
constexpr DWORD local=1;
DWORD session=local, console=local;
WTSINFOEXW report{};
bool allowQuery=true, hasMode=true, canOpen=true, named=true;
unsigned reads=0, changes=0;
int width=3840, height=2160;
HDESK normal=reinterpret_cast<HDESK>(uintptr_t(7)), secure=reinterpret_cast<HDESK>(uintptr_t(8));
HDESK active=secure, bound=normal;
bool openToken(HANDLE,DWORD,HANDLE* token){
    *token=reinterpret_cast<HANDLE>(uintptr_t(3));
    return true;
}
bool info(HANDLE,TOKEN_INFORMATION_CLASS kind,void* bytes,DWORD size,DWORD* used){
    assert(kind==TokenUser);
    *used=sizeof(TOKEN_USER);
    if (!bytes || size<*used) return false;
    static_cast<TOKEN_USER*>(bytes)->User.Sid=bytes;
    return true;
}
bool query(HANDLE,DWORD id,WTS_INFO_CLASS which,LPWSTR* data,DWORD* size){
    assert(which==WTSSessionInfoEx && (id==session || id==WTS_CURRENT_SESSION));
    if (!allowQuery) return false;
    *data=reinterpret_cast<LPWSTR>(&report);
    *size=sizeof(report);
    return true;
}
bool name(HANDLE handle,int kind,void* bytes,DWORD capacity,DWORD* size){
    assert(kind==UOI_NAME && (handle==normal || handle==secure));
    if (!named) return false;
    const auto value=handle==secure?L"Winlogon":L"Default";
    *size=DWORD((std::wcslen(value)+1)*sizeof(wchar_t));
    assert(*size<=capacity);
    std::memcpy(bytes,value,*size);
    return true;
}
bool display(LPCWSTR device,DWORD settings,DEVMODEW* mode){
    assert(!device && settings==ENUM_CURRENT_SETTINGS);
    if (!hasMode) return false;
    mode->dmPelsWidth=DWORD(width);
    mode->dmPelsHeight=DWORD(height);
    return true;
}
}

#define OpenProcessToken fake::openToken
#define GetTokenInformation fake::info
#define IsWellKnownSid(p,s) ((p)!=nullptr && (s)==WinLocalSystemSid)
#define CloseHandle(...) ((void)0)
#define GetCurrentProcess() nullptr
#define GetCurrentProcessId() 5u
#define GetCurrentThreadId() 6u
#define ProcessIdToSessionId(p,s) ((*(s)=fake::session),true)
#define WTSGetActiveConsoleSessionId() fake::console
#define WTSQuerySessionInformationW fake::query
#define WTSFreeMemory(p) ((void)0)
#define OpenInputDesktop(...) (++fake::reads,fake::canOpen?fake::active:nullptr)
#define GetThreadDesktop(id) fake::bound
#define GetUserObjectInformationW fake::name
#define EnumDisplaySettingsW fake::display
#define GetSystemMetrics(m) ((m)==SM_CXSCREEN ? fake::width:fake::height)
#define SetThreadDpiAwarenessContext(ctx) (ctx)
#define SetThreadDesktop(d) (++fake::changes,(fake::bound=(d)),true)
#define CloseDesktop(...) ((void)0)
#include "DesktopStateWin.cpp"

int main(){
    using namespace ur::win;
    using namespace fake;
    report.Level=1;
    auto &s=report.Data.WTSInfoExLevel1;
    s.SessionId=local;
    s.UserName[0]=L'X';
    s.SessionState=WTSActive;
    s.SessionFlags=WTS_SESSIONSTATE_LOCK;
    s.LogonTime.QuadPart=123;
    const auto denied=[] {
        assert(!hasLockedConsole() && !lockedTarget() && !lockedTarget(true));
    };
    session=0; denied(); session=local;
    console=2; denied(); console=local;
    s.SessionState=WTSDisconnected; denied(); s.SessionState=WTSActive;
    s.SessionFlags=WTS_SESSIONSTATE_UNLOCK; denied(); s.SessionFlags=WTS_SESSIONSTATE_LOCK;
    allowQuery=false; denied(); allowQuery=true;
    s.UserName[0]=0; denied(); s.UserName[0]=L'X';
    s.LogonTime.QuadPart=0; denied(); s.LogonTime.QuadPart=123;
    assert(reads==0 && changes==0);
    // A delayed switch to Winlogon must not make the peer disappear.
    canOpen=false;
    assert(hasLockedConsole() && reads==0 && !lockedTarget());
    canOpen=true; active=normal;
    assert(hasLockedConsole() && !lockedTarget());
    active=secure; named=false;
    assert(!lockedTarget());
    named=true; hasMode=false;
    const LockTarget expected{local,123,3840,2160};
    assert(lockedTarget()==expected && !lockedTarget(true));
    hasMode=true;
    assert(lockedTarget()==expected);
    HDESK attached=nullptr;
    assert(attachLockedTarget(attached,expected) && attached==secure && changes==1);
    LoginApproval gate{expected};
    assert(!gate.permitted(true));
    gate.detailed=true;
    assert(!gate.permitted(true));
    gate.confirmed=true;
    assert(gate.permitted(true));
    active=normal;
    assert(!gate.permitted(true) && !attachLockedTarget(attached,expected));
    active=secure; width=1920;
    assert(!gate.permitted(true));
    width=3840; s.LogonTime.QuadPart++;
    assert(!gate.permitted(true));
    s.LogonTime.QuadPart--; s.SessionFlags=WTS_SESSIONSTATE_UNLOCK;
    assert(!gate.permitted(true) && !hasLockedConsole() && changes==1);
    std::puts("PASS WTS discovery, secure surface identity, confirmation and transition");
}
