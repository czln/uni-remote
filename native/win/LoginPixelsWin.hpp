#pragma once
#include <algorithm>
#include <cstdint>
#include <vector>

namespace ur::win {
// Convert an even-sized top-down BGRA image to limited-range BT.709 NV12.
// Chroma is the average of a 2x2 block. Alpha never contributes to luma.
inline void loginNv12(const uint8_t* bgra,int w,int h,std::vector<uint8_t>& out) {
    const auto pixels=size_t(w)*h;
    out.resize(pixels+pixels/2);
    for (int y=0;y<h;y+=2) for (int x=0;x<w;x+=2) {
        int sumU=0,sumV=0;
        for (int j=0;j<2;j++) for (int i=0;i<2;i++) {
            const auto k=size_t(y+j)*w+x+i;
            const auto p=bgra+k*4;
            const int b=p[0],g=p[1],r=p[2];
            out[k]=uint8_t(16+((47*r+157*g+16*b+128)>>8));
            sumU+=-26*r-87*g+113*b;
            sumV+=112*r-102*g-10*b;
        }
        const auto offset=pixels+size_t(y/2)*w+x;
        out[offset]=uint8_t(std::clamp(128+((sumU+512)>>10),16,240));
        out[offset+1]=uint8_t(std::clamp(128+((sumV+512)>>10),16,240));
    }
}
} // namespace ur::win
