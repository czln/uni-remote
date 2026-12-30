#include "LoginHostWin.hpp"
#include "FrameEncoderWin.hpp"
#include "HevcBitstream.hpp"
#include "LoginPixelsWin.hpp"
#include "LoginVisibility.hpp"
#include "InputWin.hpp"
#include "TimeWin.hpp"

#include <chrono>
#include <objbase.h>

namespace ur::win {
namespace {
struct LockedSurface {
    HDESK initial=GetThreadDesktop(GetCurrentThreadId()),attached=nullptr;
    HDC screen=nullptr,memory=nullptr;
    HBITMAP bitmap=nullptr;
    HGDIOBJ previous=nullptr;
    void *bits=nullptr;
    int width=0,height=0;
    ~LockedSurface() {
        if (bits) SecureZeroMemory(bits,size_t(width)*height*4);
        if (previous) SelectObject(memory,previous);
        if (bitmap) DeleteObject(bitmap);
        if (memory) DeleteDC(memory);
        if (screen) ReleaseDC(nullptr,screen);
        restoreInitialDesktop(initial,attached);
    }
    bool open(const LockTarget &target,int w,int h) {
        if (!attachLockedTarget(attached,target)) return false;
        SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        screen=GetDC(nullptr);
        if (!screen || !(memory=CreateCompatibleDC(screen))) return false;
        BITMAPINFO info{};
        info.bmiHeader.biSize=sizeof(BITMAPINFOHEADER);
        info.bmiHeader.biWidth=width=w;
        height=h;
        info.bmiHeader.biHeight=-h;
        info.bmiHeader.biPlanes=1;
        info.bmiHeader.biBitCount=32;
        info.bmiHeader.biCompression=BI_RGB;
        bitmap=CreateDIBSection(screen,&info,DIB_RGB_COLORS,&bits,nullptr,0);
        if (!bitmap || !bits || !(previous=SelectObject(memory,bitmap))) return false;
        SetStretchBltMode(memory,HALFTONE);
        SetBrushOrgEx(memory,0,0,nullptr);
        return lockedTarget(true)==target;
    }
    bool sample(const LockTarget &target,std::vector<uint8_t>& yuv) {
        if (lockedTarget(true)!=target ||
            !StretchBlt(memory,0,0,width,height,screen,0,0,target.width,target.height,SRCCOPY|CAPTUREBLT))
            return false;
        // The viewer draws its own cursor. Overlaying it on a blank secure
        // surface could otherwise make the frame look detailed enough.
        if (!GdiFlush() || lockedTarget(true)!=target) return false;
        loginNv12(static_cast<uint8_t*>(bits),width,height,yuv);
        return true;
    }
};
}

LoginHostWin::~LoginHostWin() {
    approval_.confirmed=false;
    approval_.detailed=false;
    link_->stop(stopped);
    if (worker_.joinable()) worker_.join();
}

void LoginHostWin::start() {
    worker_=std::thread([this] {
        int result=noCapture;
        try {result=run();} catch (...) {}
        approval_.detailed=false;
        approval_.confirmed=false;
        link_->stop(result);
    });
}

bool LoginHostWin::ready() const {
    return link_->alive() && approval_.detailed && lockedTarget()==approval_.target;
}
bool LoginHostWin::confirm() {
    return ready() && !approval_.confirmed.exchange(true) && ready();
}

int LoginHostWin::input(int kind,int p1,int p2,int p3,uint32_t flags) {
    if (!link_->alive() || !approval_.permitted(false)) return -1;
    return InputWin::instance().send(kind,p1,p2,p3,flags,&approval_);
}
int LoginHostWin::receive(const uint8_t *bytes,int length) {
    if (!link_->alive()) return -1;
    const int accepted=packets_.receive(bytes,length,nowUS());
    if (accepted<0) link_->stop(badMessage);
    return accepted;
}
int LoginHostWin::output(uint8_t *bytes,int capacity) {
    if (!link_->alive()) return -1;
    int n=packets_.read(bytes,capacity);
    if (n>0 && !ready()) {SecureZeroMemory(bytes,n);return -1;}
    return n;
}

int LoginHostWin::run() {
    const auto &target=approval_.target;
    const int w=link_->format.width,h=link_->format.height;
    LockedSurface surface;
    if (!surface.open(target,w,h)) return noCapture;
    if (FAILED(CoInitializeEx(nullptr,COINIT_MULTITHREADED))) return noEncoder;
    struct Com { ~Com(){CoUninitialize();} } com;
    EncoderConfig cfg{};
    cfg.width=w;cfg.height=h;cfg.fps=30;cfg.bitrateKbps=40000;cfg.asyncSlots=1;
    FrameEncoderWin gpu;
    if (!gpu.open(cfg,L"nvenc") && !gpu.open(cfg,L"amf") && !gpu.open(cfg,L"mf")) return noEncoder;
    std::vector<uint8_t> yuv;
    struct Clear {std::vector<uint8_t>& v;~Clear(){if(!v.empty()) SecureZeroMemory(v.data(),v.size());}} clear{yuv};
    HevcParamSetCache params;
    uint64_t seq=0;
    while (link_->alive()) {
        if (lockedTarget(true)!=target) return noCapture;
        if (!packets_.writable()) {Sleep(10);continue;}
        const auto next=std::chrono::steady_clock::now()+std::chrono::microseconds(1000000/30);
        Packet p{.kind=video,.seq=seq+1,.capture=nowUS()};
        if (!surface.sample(target,yuv)) return noCapture;
        if (!loginHasDetail(yuv.data(),w,w,h)) {
            if (approval_.detailed.exchange(false)) return blankLogin;
            Sleep(50);
            continue;
        }
        gpu.context->UpdateSubresource(gpu.texture.Get(),0,nullptr,yuv.data(),UINT(w),0);
        gpu.context->Flush();
        p.submit=nowUS();
        EncodedFrame frame;
        if (!encodeOne(gpu,cfg,p,frame)) return noEncoder;
        p.encoded=nowUS();
        if (!params.complete()) {
            const auto &header=gpu.encoder->sequenceHeaderAnnexB();
            if (!header.empty()) params.updateFromAnnexB(header.data(),header.size());
        }
        bool sync=false;
        std::vector<uint8_t> bytes;
        if (!annexBToHvccInto(frame.annexB.data(),frame.annexB.size(),params,sizeof(Packet),bytes,p.sets,sync))
            return noEncoder;
        p.size=uint32_t(bytes.size()-sizeof(Packet));
        std::memcpy(bytes.data(),&p,sizeof(p));
        if (!link_->alive() || lockedTarget(true)!=target) return noCapture;
        approval_.detailed=true;
        if (!packets_.frame(std::move(bytes))) return badMessage;
        ++seq;
        link_->ready();
        std::this_thread::sleep_until(next);
    }
    return stopped;
}
} // namespace ur::win
