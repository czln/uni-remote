#import <Foundation/Foundation.h>
#include "src/platform/macos/vt_encoder.mm"
#include "Encoder.hpp"
#include "Pattern.hpp"
#include <atomic>
#include <mach/mach_time.h>
#include <unistd.h>

namespace {
struct Record {
    uint64_t due = 0, submit = 0, ready = 0, bytes = 0;
    bool accepted = false, key = false;
    std::vector<uint8_t> buffer;
    uint32_t sets[3] = {};
};

bool emit(const Record &record, FILE *out) {
    auto &data = record.buffer;
    if (!out || data.empty()) return true;
    const uint8_t start[] = {0,0,0,1};
    size_t offset = 0;
    auto write = [&](size_t n) {
        if (!n || n > data.size()-offset) return false;
        fwrite(start,1,4,out);
        fwrite(data.data()+offset,1,n,out);
        offset += n;
        return true;
    };
    for (auto size : record.sets) if (size && !write(size)) return false;
    while (offset < data.size()) {
        if (data.size()-offset < 4) return false;
        uint32_t n;
        memcpy(&n,data.data()+offset,4);
        offset += 4;
        if (!write(CFSwapInt32BigToHost(n))) return false;
    }
    return !ferror(out);
}

int run(int argc,char **argv) {
    if (argc < 8 || argc > 9) {
        fprintf(stderr,"compare sunshine|uni|luma h264|hevc width height fps kbps seconds [stream]\n");
        return 1;
    }
    bool hevc = !strcmp(argv[2],"hevc");
    const int w=atoi(argv[3]), h=atoi(argv[4]), fps=atoi(argv[5]), kbps=atoi(argv[6]), seconds=atoi(argv[7]);
    if ((!hevc && strcmp(argv[2],"h264")) || w<640 || w>3840 || h<480 || h>2160 || w%2 || h%2 ||
        (fps!=30 && fps!=60 && fps!=120) || seconds<1 || seconds>60 || kbps<500 || kbps>160000) return 1;
    URPattern pattern(w,h);
    if (!strcmp(argv[1],"luma")) {
        int index;
        while (scanf("%d",&index)==1 && index>0 && index<=fps*seconds) {
            auto image=pattern.frame(index);
            CVPixelBufferLockBaseAddress(image.get(),kCVPixelBufferLock_ReadOnly);
            auto y = static_cast<uint8_t*>(CVPixelBufferGetBaseAddressOfPlane(image.get(),0));
            auto stride = CVPixelBufferGetBytesPerRowOfPlane(image.get(),0);
            for (int r=0;r<h;r++) if (fwrite(y+r*stride,1,w,stdout)!=size_t(w)) return 1;
            CVPixelBufferUnlockBaseAddress(image.get(),kCVPixelBufferLock_ReadOnly);
        }
        return 0;
    }
    bool sunshine = !strcmp(argv[1],"sunshine");
    if (!sunshine && strcmp(argv[1],"uni")) return 1;
    bool keep = argc==9;
    if (keep && seconds>12) return 1;
    int n = fps*seconds;
    std::vector<Record> rows(n+1);
    std::atomic<int> done(0);
    auto receive = [&](platf::vt_encoded_frame&& frame) {
        const auto t = ur::nowUS();
        auto &row = rows.at(frame.frame_index);
        row.ready=t; row.bytes=frame.data.size(); row.key=frame.idr;
        if (keep) row.buffer=std::move(frame.data);
        done++;
    };
    auto reference = std::make_unique<vt_compression_session_t>();
    ur::Encoder ours({w,h,fps,kbps,hevc},[&](ur::Frame&& frame) {
        const auto t = ur::nowUS();
        auto &row = rows.at(frame.index);
        row.ready=t; row.bytes=frame.bytes.size(); row.key=frame.sets[0]!=0;
        if (keep) {
            memcpy(row.sets,frame.sets,sizeof row.sets);
            row.buffer=std::move(frame.bytes);
        }
        done++;
    });
    if (sunshine) {
        if (!reference->init(hevc?kCMVideoCodecType_HEVC:kCMVideoCodecType_H264,
                             {w,h,fps,kbps,hevc?1:0}, {}, std::nullopt)) return 2;
    } else if (!ours.open()) return 2;
    pthread_set_qos_class_self_np(QOS_CLASS_USER_INTERACTIVE,0);
    mach_timebase_info_data_t scale;
    mach_timebase_info(&scale);
    const uint64_t t0=ur::nowUS()+15000;
    int sent=0;
    for (int i=1; i<=n; i++) @autoreleasepool {
        auto &row=rows[i];
        row.due=t0+uint64_t(i-1)*1000000/fps;
        if (ur::nowUS() >= row.due+1000000/fps) continue;
        auto image=pattern.frame(i);
        if (ur::nowUS()<row.due) {
            const uint64_t ticks = (uint64_t)((__uint128_t)row.due*1000*scale.denom/scale.numer);
            mach_wait_until(ticks);
        }
        row.submit=ur::nowUS();
        if (sunshine) row.accepted=reference->encode(nullptr,nullptr,image,i,sent==0,receive);
        else row.accepted=ours.encode(image.get(),i,row.submit,row.submit,row.due+1000000/fps);
        if (row.accepted) sent++;
    }
    if (sunshine) {
        for (int i=0; i<200 && done<sent; ++i) usleep(1000);
        reference.reset();
    } else ours.finish();
    FILE *out = keep ? fopen(argv[8],"wb") : NULL;
    if (keep && !out) return 3;
    puts("id,due_us,submit_us,accepted,ready_us,bytes,key");
    for (int i=1; i<=n; ++i) {
        const auto &r=rows[i];
        printf("%d,%llu,%llu,%d,%llu,%llu,%d\n",i,r.due,r.submit,r.accepted,r.ready,r.bytes,r.key);
        if (out && r.ready) {
            if (sunshine) fwrite(r.buffer.data(),1,r.buffer.size(),out);
            else if (!emit(r,out)) return 3;
        }
    }
    if (out && fclose(out)) return 3;
    return ours.failed() || !done ? 4 : 0;
}
} // namespace

int main(int argc,char **argv) {
    @autoreleasepool { return run(argc,argv); }
}
