/*
 * This copyright notice applies to this header file only:
 *
 * Copyright (c) 2010-2024 NVIDIA Corporation
 * Copyright (c) 2016
 *
 * Permission is hereby granted, free of charge, to any person
 * obtaining a copy of this software and associated documentation
 * files (the "Software"), to deal in the Software without
 * restriction, including without limitation the rights to use,
 * copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the software, and to permit persons to whom the
 * software is furnished to do so, subject to the following
 * conditions:
 *
 * The above copyright notice and this permission notice shall be
 * included in all copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
 * EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES
 * OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
 * NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT
 * HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
 * WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
 * FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR
 * OTHER DEALINGS IN THE SOFTWARE.
 */
#pragma once

// Win64 ABI subset adapted from dynlink_cuda.h (2016), dynlink_cuviddec.h
// and dynlink_nvcuvid.h (NVIDIA). Omitted fields are zeroed, including
// reserved fields. No CUDA SDK or import libraries are required.
// https://github.com/FFmpeg/nv-codec-headers/tree/n13.0.19.0/include/ffnvcodec
#include <cstddef>
#include <cstdint>

namespace ur::win::nv {

static_assert(sizeof(void *) == 8);

inline constexpr unsigned hevc = 8, chroma420 = 1, preferCuvid = 4;
inline constexpr unsigned nv12 = 0, p016 = 1;
inline constexpr unsigned endOfPicture = 0x08;
inline constexpr unsigned hostMemory = 1, deviceMemory = 2, arrayMemory = 3;

struct Copy2D {
    size_t srcXInBytes, srcY;
    unsigned srcMemoryType;
    const void *srcHost;
    uint64_t srcDevice;
    void *srcArray;
    size_t srcPitch;
    size_t dstXInBytes, dstY;
    unsigned dstMemoryType;
    void *dstHost;
    uint64_t dstDevice;
    void *dstArray;
    size_t dstPitch;
    size_t WidthInBytes, Height;
};

struct DecodeCaps {
    unsigned eCodecType, eChromaFormat, nBitDepthMinus8, reserved1[3];
    uint8_t bIsSupported, nNumNVDECs;
    uint16_t nOutputFormatMask;
    unsigned nMaxWidth, nMaxHeight, nMaxMBCount;
    uint16_t nMinWidth, nMinHeight;
    unsigned histogram, reserved3[10];
};

struct CreateInfo {
    unsigned ulWidth, ulHeight, ulNumDecodeSurfaces;
    unsigned CodecType, ChromaFormat, ulCreationFlags, bitDepthMinus8;
    unsigned ulIntraDecodeOnly, ulMaxWidth, ulMaxHeight, reserved1;
    struct Rect { short left, top, right, bottom; } display_area;
    unsigned OutputFormat, DeinterlaceMode, ulTargetWidth, ulTargetHeight, ulNumOutputSurfaces;
    void *vidLock;
    Rect target_rect;
    unsigned enableHistogram, reserved2[4];
};

struct VideoFormat {
    unsigned codec, frame_rate[2];
    uint8_t progressive_sequence, bit_depth_luma_minus8, bit_depth_chroma_minus8, min_num_decode_surfaces;
    unsigned coded_width, coded_height;
    struct { int left, top, right, bottom; } display_area;
    unsigned chroma_format, bitrate;
    int display_aspect_ratio[2];
    unsigned video_signal_description, seqhdr_data_length;
};

// Only the prefix of the parser-owned CUVIDPICPARAMS is read. Pass the
// original, complete pointer back to cuvidDecodePicture without copying.
struct PicturePrefix {
    int PicWidthInMbs, FrameHeightInMbs, CurrPicIdx, field_pic_flag;
};

struct ParserParams {
    unsigned CodecType, ulMaxNumDecodeSurfaces, ulClockRate, ulErrorThreshold;
    unsigned ulMaxDisplayDelay, flags, reserved1[4];
    void *pUserData;
    int (__stdcall *pfnSequenceCallback)(void *, VideoFormat *);
    int (__stdcall *pfnDecodePicture)(void *, PicturePrefix *);
    int (__stdcall *pfnDisplayPicture)(void *, void *);
    void *pfnGetOperatingPoint, *pfnGetSEIMsg, *reserved2[5], *pExtVideoInfo;
};

struct SourcePacket {
    unsigned flags, payload_size;
    const uint8_t *payload;
    int64_t timestamp;
};

struct ProcParams {
    int progressive_frame, second_field, top_field_first, unpaired_field;
    unsigned reserved_flags, reserved_zero;
    uint64_t raw_input_dptr;
    unsigned raw_input_pitch, raw_input_format;
    uint64_t raw_output_dptr;
    unsigned raw_output_pitch, reserved1;
    void *output_stream;
    unsigned reserved[46];
    uint64_t *histogram_dptr;
    void *reserved2[1];
};

struct DecodeStatus {
    unsigned decodeStatus, reserved[31];
    void *pReserved[8];
};
inline constexpr unsigned decodeError = 8, decodeErrorConcealed = 9;

static_assert(sizeof(Copy2D) == 128 && offsetof(Copy2D, dstArray) == 96);
static_assert(sizeof(DecodeCaps) == 88 && offsetof(DecodeCaps, nOutputFormatMask) == 26);
static_assert(sizeof(CreateInfo) == 112 && offsetof(CreateInfo, vidLock) == 72);
static_assert(sizeof(VideoFormat) == 64 && offsetof(VideoFormat, chroma_format) == 40);
static_assert(offsetof(PicturePrefix, CurrPicIdx) == 8);
static_assert(sizeof(ParserParams) == 136 && offsetof(ParserParams, pfnDecodePicture) == 56);
static_assert(sizeof(SourcePacket) == 24 && offsetof(SourcePacket, timestamp) == 16);
static_assert(sizeof(ProcParams) == 264 && offsetof(ProcParams, output_stream) == 56);
static_assert(sizeof(DecodeStatus) == 192);

} // namespace ur::win::nv
