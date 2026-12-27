#pragma once

// Minimal, self-contained AMD AMF 1.4.x binary ABI (C-style COM vtables, structs,
// IIDs, enums, and HEVC encoder property keys) matching amfrt64.dll 1.4.37.0.
// Zero external AMF SDK headers and zero static DLL imports required.

#include <cstddef>
#include <cstdint>

namespace ur::win::amf {

#if defined(_WIN32)
#define UR_AMF_STD_CALL __stdcall
#define UR_AMF_CDECL __cdecl
using amf_long = long;
#else
#define UR_AMF_STD_CALL
#define UR_AMF_CDECL
using amf_long = int32_t;
#endif

using amf_int8 = int8_t;
using amf_uint8 = uint8_t;
using amf_int16 = int16_t;
using amf_uint16 = uint16_t;
using amf_int32 = int32_t;
using amf_uint32 = uint32_t;
using amf_int64 = int64_t;
using amf_uint64 = uint64_t;
using amf_float = float;
using amf_double = double;
using amf_size = size_t;
using amf_pts = int64_t;
using amf_bool = bool;
using amf_handle = void *;

static_assert(sizeof(amf_long) == 4, "Windows AMF amf_long must be 32-bit");
static_assert(sizeof(amf_bool) == 1, "C++ AMF amf_bool must be 1 byte");

inline constexpr amf_uint64 makeVersion(uint16_t major,
                                        uint16_t minor,
                                        uint16_t release,
                                        uint16_t build) noexcept {
    return (static_cast<amf_uint64>(major) << 48ULL) |
           (static_cast<amf_uint64>(minor) << 32ULL) |
           (static_cast<amf_uint64>(release) << 16ULL) |
           static_cast<amf_uint64>(build);
}

inline constexpr amf_uint64 kAmfMinVersion = makeVersion(1, 4, 0, 0);
inline constexpr amf_uint64 kAmfTargetVersion = makeVersion(1, 4, 37, 0);

// -----------------------------------------------------------------------------
// Result Codes (AMF/core/Result.h)
// -----------------------------------------------------------------------------
enum AMF_RESULT : int32_t {
    AMF_OK = 0,
    AMF_FAIL = 1,
    AMF_UNEXPECTED = 2,
    AMF_ACCESS_DENIED = 3,
    AMF_INVALID_ARG = 4,
    AMF_OUT_OF_RANGE = 5,
    AMF_OUT_OF_MEMORY = 6,
    AMF_INVALID_POINTER = 7,
    AMF_NO_INTERFACE = 8,
    AMF_NOT_IMPLEMENTED = 9,
    AMF_NOT_SUPPORTED = 10,
    AMF_NOT_FOUND = 11,
    AMF_ALREADY_INITIALIZED = 12,
    AMF_NOT_INITIALIZED = 13,
    AMF_INVALID_FORMAT = 14,
    AMF_WRONG_STATE = 15,
    AMF_FILE_NOT_OPEN = 16,
    AMF_NO_DEVICE = 17,
    AMF_DIRECTX_FAILED = 18,
    AMF_OPENCL_FAILED = 19,
    AMF_GLX_FAILED = 20,
    AMF_XV_FAILED = 21,
    AMF_ALSA_FAILED = 22,
    AMF_EOF = 23,
    AMF_REPEAT = 24,
    AMF_INPUT_FULL = 25,
    AMF_RESOLUTION_CHANGED = 26,
    AMF_RESOLUTION_UPDATED = 27,
    AMF_INVALID_DATA_TYPE = 28,
    AMF_INVALID_RESOLUTION = 29,
    AMF_CODEC_NOT_SUPPORTED = 30,
    AMF_SURFACE_FORMAT_NOT_SUPPORTED = 31,
    AMF_SURFACE_MUST_BE_SHARED = 32
};

// -----------------------------------------------------------------------------
// GUIDs / Interface IDs
// -----------------------------------------------------------------------------
struct AMFGuid {
    amf_uint32 data1;
    amf_uint16 data2;
    amf_uint16 data3;
    amf_uint8 data4[8];
};
static_assert(sizeof(AMFGuid) == 16, "AMFGuid must be 16 bytes");

inline constexpr AMFGuid kIidAmfPropertyStorage = {
    0xc7cec05bu, 0xcfb9u, 0x48afu,
    {0xacu, 0xe3u, 0xf6u, 0x8du, 0xf8u, 0x39u, 0x5fu, 0xe3u}
};

inline constexpr AMFGuid kIidAmfData = {
    0xa1159bf6u, 0x9104u, 0x4107u,
    {0x8eu, 0xaau, 0xc5u, 0x3du, 0x5du, 0xbau, 0xc5u, 0x11u}
};

inline constexpr AMFGuid kIidAmfBuffer = {
    0xb04b7248u, 0xb6f0u, 0x4321u,
    {0xb6u, 0x91u, 0xbau, 0xa4u, 0x74u, 0x0fu, 0x9fu, 0xcbu}
};

inline constexpr AMFGuid kIidAmfSurface = {
    0x3075dbe3u, 0x8718u, 0x4cfau,
    {0x86u, 0xfbu, 0x21u, 0x14u, 0xc0u, 0xa5u, 0xa4u, 0x51u}
};

inline constexpr AMFGuid kIidAmfContext = {
    0xa76a13f0u, 0xd80eu, 0x4fccu,
    {0xb5u, 0x08u, 0x65u, 0xd0u, 0xb5u, 0x2eu, 0xd9u, 0xeeu}
};

inline constexpr AMFGuid kIidAmfComponent = {
    0x8b51e5e4u, 0x455du, 0x4034u,
    {0xa7u, 0x46u, 0xdeu, 0x1bu, 0xedu, 0xc3u, 0xc4u, 0x06u}
};

// -----------------------------------------------------------------------------
// Core Value Types & AMFVariantStruct (AMF/core/Platform.h, Variant.h)
// -----------------------------------------------------------------------------
struct AMFRect {
    amf_int32 left;
    amf_int32 top;
    amf_int32 right;
    amf_int32 bottom;
};

struct AMFSize {
    amf_int32 width;
    amf_int32 height;
};

struct AMFPoint {
    amf_int32 x;
    amf_int32 y;
};

struct AMFRate {
    amf_uint32 num;
    amf_uint32 den;
};

struct AMFRatio {
    amf_uint32 num;
    amf_uint32 den;
};

struct AMFColor {
    amf_uint8 r;
    amf_uint8 g;
    amf_uint8 b;
    amf_uint8 a;
};

struct AMFFloatSize {
    amf_float width;
    amf_float height;
};

struct AMFFloatPoint2D {
    amf_float x;
    amf_float y;
};

struct AMFFloatPoint3D {
    amf_float x;
    amf_float y;
    amf_float z;
};

struct AMFFloatVector4D {
    amf_float x;
    amf_float y;
    amf_float z;
    amf_float w;
};

enum AMF_VARIANT_TYPE : int32_t {
    AMF_VARIANT_EMPTY = 0,
    AMF_VARIANT_BOOL = 1,
    AMF_VARIANT_INT64 = 2,
    AMF_VARIANT_DOUBLE = 3,
    AMF_VARIANT_RECT = 4,
    AMF_VARIANT_SIZE = 5,
    AMF_VARIANT_POINT = 6,
    AMF_VARIANT_RATE = 7,
    AMF_VARIANT_RATIO = 8,
    AMF_VARIANT_COLOR = 9,
    AMF_VARIANT_STRING = 10,
    AMF_VARIANT_WSTRING = 11,
    AMF_VARIANT_INTERFACE = 12,
    AMF_VARIANT_FLOAT = 13,
    AMF_VARIANT_FLOAT_SIZE = 14,
    AMF_VARIANT_FLOAT_POINT2D = 15,
    AMF_VARIANT_FLOAT_POINT3D = 16,
    AMF_VARIANT_FLOAT_VECTOR4D = 17
};

struct AMFInterface;
struct AMFPropertyStorage;
struct AMFData;
struct AMFBuffer;
struct AMFSurface;
struct AMFContext;
struct AMFComponent;
struct AMFFactory;

struct AMFVariantStruct {
    AMF_VARIANT_TYPE type;
    union {
        amf_bool boolValue;
        amf_int64 int64Value;
        amf_double doubleValue;
        AMFRect rectValue;
        AMFSize sizeValue;
        AMFPoint pointValue;
        AMFRate rateValue;
        AMFRatio ratioValue;
        AMFColor colorValue;
        char *stringValue;
        wchar_t *wstringValue;
        AMFInterface *pInterface;
        amf_float floatValue;
        AMFFloatSize floatSizeValue;
        AMFFloatPoint2D floatPoint2DValue;
        AMFFloatPoint3D floatPoint3DValue;
        AMFFloatVector4D floatVector4DValue;
    };
};

static_assert(sizeof(AMFVariantStruct) == 24, "AMFVariantStruct must be 24 bytes on 64-bit ABI");
static_assert(offsetof(AMFVariantStruct, int64Value) == 8, "AMFVariantStruct union must sit at offset 8");

// -----------------------------------------------------------------------------
// Core Enums (Data.h, Surface.h, Context.h)
// -----------------------------------------------------------------------------
enum AMF_MEMORY_TYPE : int32_t {
    AMF_MEMORY_UNKNOWN = 0,
    AMF_MEMORY_HOST = 1,
    AMF_MEMORY_DX9 = 2,
    AMF_MEMORY_DX11 = 3,
    AMF_MEMORY_OPENCL = 4,
    AMF_MEMORY_OPENGL = 5,
    AMF_MEMORY_XV = 6,
    AMF_MEMORY_GRALLOC = 7,
    AMF_MEMORY_COMPUTE_FOR_DX9 = 8,
    AMF_MEMORY_COMPUTE_FOR_DX11 = 9,
    AMF_MEMORY_VULKAN = 10,
    AMF_MEMORY_DX12 = 11
};

enum AMF_DATA_TYPE : int32_t {
    AMF_DATA_BUFFER = 0,
    AMF_DATA_SURFACE = 1,
    AMF_DATA_AUDIO_BUFFER = 2,
    AMF_DATA_USER = 1000
};

enum AMF_SURFACE_FORMAT : int32_t {
    AMF_SURFACE_UNKNOWN = 0,
    AMF_SURFACE_NV12 = 1,
    AMF_SURFACE_YV12 = 2,
    AMF_SURFACE_BGRA = 3,
    AMF_SURFACE_ARGB = 4,
    AMF_SURFACE_RGBA = 5,
    AMF_SURFACE_GRAY8 = 6,
    AMF_SURFACE_YUV420P = 7,
    AMF_SURFACE_U8V8 = 8,
    AMF_SURFACE_YUY2 = 9,
    AMF_SURFACE_P010 = 10
};

enum AMF_DX_VERSION : int32_t {
    AMF_DX9 = 90,
    AMF_DX9_EX = 91,
    AMF_DX11_0 = 110,
    AMF_DX11_1 = 111,
    AMF_DX12 = 120
};

// -----------------------------------------------------------------------------
// Exact C-Style COM Vtable Definitions (verified against AMF 1.4.37.0)
// -----------------------------------------------------------------------------
struct AMFInterfaceVtbl {
    amf_long (UR_AMF_STD_CALL *Acquire)(AMFInterface *pThis);
    amf_long (UR_AMF_STD_CALL *Release)(AMFInterface *pThis);
    AMF_RESULT (UR_AMF_STD_CALL *QueryInterface)(AMFInterface *pThis, const AMFGuid *interfaceID, void **ppInterface);
};

struct AMFInterface {
    const AMFInterfaceVtbl *pVtbl;
};

struct AMFPropertyStorageVtbl {
    // AMFInterface [0..2]
    amf_long (UR_AMF_STD_CALL *Acquire)(AMFPropertyStorage *pThis);
    amf_long (UR_AMF_STD_CALL *Release)(AMFPropertyStorage *pThis);
    AMF_RESULT (UR_AMF_STD_CALL *QueryInterface)(AMFPropertyStorage *pThis, const AMFGuid *interfaceID, void **ppInterface);
    // AMFPropertyStorage [3..12]
    AMF_RESULT (UR_AMF_STD_CALL *SetProperty)(AMFPropertyStorage *pThis, const wchar_t *name, AMFVariantStruct value);
    AMF_RESULT (UR_AMF_STD_CALL *GetProperty)(AMFPropertyStorage *pThis, const wchar_t *name, AMFVariantStruct *pValue);
    amf_bool (UR_AMF_STD_CALL *HasProperty)(AMFPropertyStorage *pThis, const wchar_t *name);
    amf_size (UR_AMF_STD_CALL *GetPropertyCount)(AMFPropertyStorage *pThis);
    AMF_RESULT (UR_AMF_STD_CALL *GetPropertyAt)(AMFPropertyStorage *pThis, amf_size index, wchar_t *name, amf_size nameSize, AMFVariantStruct *pValue);
    AMF_RESULT (UR_AMF_STD_CALL *Clear)(AMFPropertyStorage *pThis);
    AMF_RESULT (UR_AMF_STD_CALL *AddTo)(AMFPropertyStorage *pThis, AMFPropertyStorage *pDest, amf_bool overwrite, amf_bool deep);
    AMF_RESULT (UR_AMF_STD_CALL *CopyTo)(AMFPropertyStorage *pThis, AMFPropertyStorage *pDest, amf_bool deep);
    void (UR_AMF_STD_CALL *AddObserver)(AMFPropertyStorage *pThis, void *pObserver);
    void (UR_AMF_STD_CALL *RemoveObserver)(AMFPropertyStorage *pThis, void *pObserver);
};

struct AMFPropertyStorage {
    const AMFPropertyStorageVtbl *pVtbl;
};

struct AMFDataVtbl {
    // AMFInterface [0..2]
    amf_long (UR_AMF_STD_CALL *Acquire)(AMFData *pThis);
    amf_long (UR_AMF_STD_CALL *Release)(AMFData *pThis);
    AMF_RESULT (UR_AMF_STD_CALL *QueryInterface)(AMFData *pThis, const AMFGuid *interfaceID, void **ppInterface);
    // AMFPropertyStorage [3..12]
    AMF_RESULT (UR_AMF_STD_CALL *SetProperty)(AMFData *pThis, const wchar_t *name, AMFVariantStruct value);
    AMF_RESULT (UR_AMF_STD_CALL *GetProperty)(AMFData *pThis, const wchar_t *name, AMFVariantStruct *pValue);
    amf_bool (UR_AMF_STD_CALL *HasProperty)(AMFData *pThis, const wchar_t *name);
    amf_size (UR_AMF_STD_CALL *GetPropertyCount)(AMFData *pThis);
    AMF_RESULT (UR_AMF_STD_CALL *GetPropertyAt)(AMFData *pThis, amf_size index, wchar_t *name, amf_size nameSize, AMFVariantStruct *pValue);
    AMF_RESULT (UR_AMF_STD_CALL *Clear)(AMFData *pThis);
    AMF_RESULT (UR_AMF_STD_CALL *AddTo)(AMFData *pThis, AMFPropertyStorage *pDest, amf_bool overwrite, amf_bool deep);
    AMF_RESULT (UR_AMF_STD_CALL *CopyTo)(AMFData *pThis, AMFPropertyStorage *pDest, amf_bool deep);
    void (UR_AMF_STD_CALL *AddObserver)(AMFData *pThis, void *pObserver);
    void (UR_AMF_STD_CALL *RemoveObserver)(AMFData *pThis, void *pObserver);
    // AMFData [13..22]
    AMF_MEMORY_TYPE (UR_AMF_STD_CALL *GetMemoryType)(AMFData *pThis);
    AMF_RESULT (UR_AMF_STD_CALL *Duplicate)(AMFData *pThis, AMF_MEMORY_TYPE type, AMFData **ppData);
    AMF_RESULT (UR_AMF_STD_CALL *Convert)(AMFData *pThis, AMF_MEMORY_TYPE type);
    AMF_RESULT (UR_AMF_STD_CALL *Interop)(AMFData *pThis, AMF_MEMORY_TYPE type);
    AMF_DATA_TYPE (UR_AMF_STD_CALL *GetDataType)(AMFData *pThis);
    amf_bool (UR_AMF_STD_CALL *IsReusable)(AMFData *pThis);
    void (UR_AMF_STD_CALL *SetPts)(AMFData *pThis, amf_pts pts);
    amf_pts (UR_AMF_STD_CALL *GetPts)(AMFData *pThis);
    void (UR_AMF_STD_CALL *SetDuration)(AMFData *pThis, amf_pts duration);
    amf_pts (UR_AMF_STD_CALL *GetDuration)(AMFData *pThis);
};

struct AMFData {
    const AMFDataVtbl *pVtbl;
};

struct AMFBufferVtbl {
    // AMFInterface [0..2]
    amf_long (UR_AMF_STD_CALL *Acquire)(AMFBuffer *pThis);
    amf_long (UR_AMF_STD_CALL *Release)(AMFBuffer *pThis);
    AMF_RESULT (UR_AMF_STD_CALL *QueryInterface)(AMFBuffer *pThis, const AMFGuid *interfaceID, void **ppInterface);
    // AMFPropertyStorage [3..12]
    AMF_RESULT (UR_AMF_STD_CALL *SetProperty)(AMFBuffer *pThis, const wchar_t *name, AMFVariantStruct value);
    AMF_RESULT (UR_AMF_STD_CALL *GetProperty)(AMFBuffer *pThis, const wchar_t *name, AMFVariantStruct *pValue);
    amf_bool (UR_AMF_STD_CALL *HasProperty)(AMFBuffer *pThis, const wchar_t *name);
    amf_size (UR_AMF_STD_CALL *GetPropertyCount)(AMFBuffer *pThis);
    AMF_RESULT (UR_AMF_STD_CALL *GetPropertyAt)(AMFBuffer *pThis, amf_size index, wchar_t *name, amf_size nameSize, AMFVariantStruct *pValue);
    AMF_RESULT (UR_AMF_STD_CALL *Clear)(AMFBuffer *pThis);
    AMF_RESULT (UR_AMF_STD_CALL *AddTo)(AMFBuffer *pThis, AMFPropertyStorage *pDest, amf_bool overwrite, amf_bool deep);
    AMF_RESULT (UR_AMF_STD_CALL *CopyTo)(AMFBuffer *pThis, AMFPropertyStorage *pDest, amf_bool deep);
    void (UR_AMF_STD_CALL *AddObserver)(AMFBuffer *pThis, void *pObserver);
    void (UR_AMF_STD_CALL *RemoveObserver)(AMFBuffer *pThis, void *pObserver);
    // AMFData [13..22]
    AMF_MEMORY_TYPE (UR_AMF_STD_CALL *GetMemoryType)(AMFBuffer *pThis);
    AMF_RESULT (UR_AMF_STD_CALL *Duplicate)(AMFBuffer *pThis, AMF_MEMORY_TYPE type, AMFData **ppData);
    AMF_RESULT (UR_AMF_STD_CALL *Convert)(AMFBuffer *pThis, AMF_MEMORY_TYPE type);
    AMF_RESULT (UR_AMF_STD_CALL *Interop)(AMFBuffer *pThis, AMF_MEMORY_TYPE type);
    AMF_DATA_TYPE (UR_AMF_STD_CALL *GetDataType)(AMFBuffer *pThis);
    amf_bool (UR_AMF_STD_CALL *IsReusable)(AMFBuffer *pThis);
    void (UR_AMF_STD_CALL *SetPts)(AMFBuffer *pThis, amf_pts pts);
    amf_pts (UR_AMF_STD_CALL *GetPts)(AMFBuffer *pThis);
    void (UR_AMF_STD_CALL *SetDuration)(AMFBuffer *pThis, amf_pts duration);
    amf_pts (UR_AMF_STD_CALL *GetDuration)(AMFBuffer *pThis);
    // AMFBuffer [23..27]
    AMF_RESULT (UR_AMF_STD_CALL *SetSize)(AMFBuffer *pThis, amf_size newSize);
    amf_size (UR_AMF_STD_CALL *GetSize)(AMFBuffer *pThis);
    void *(UR_AMF_STD_CALL *GetNative)(AMFBuffer *pThis);
    void (UR_AMF_STD_CALL *AddObserver_Buffer)(AMFBuffer *pThis, void *pObserver);
    void (UR_AMF_STD_CALL *RemoveObserver_Buffer)(AMFBuffer *pThis, void *pObserver);
};

struct AMFBuffer {
    const AMFBufferVtbl *pVtbl;
};

struct AMFSurfaceVtbl {
    // AMFInterface [0..2]
    amf_long (UR_AMF_STD_CALL *Acquire)(AMFSurface *pThis);
    amf_long (UR_AMF_STD_CALL *Release)(AMFSurface *pThis);
    AMF_RESULT (UR_AMF_STD_CALL *QueryInterface)(AMFSurface *pThis, const AMFGuid *interfaceID, void **ppInterface);
    // AMFPropertyStorage [3..12]
    AMF_RESULT (UR_AMF_STD_CALL *SetProperty)(AMFSurface *pThis, const wchar_t *name, AMFVariantStruct value);
    AMF_RESULT (UR_AMF_STD_CALL *GetProperty)(AMFSurface *pThis, const wchar_t *name, AMFVariantStruct *pValue);
    amf_bool (UR_AMF_STD_CALL *HasProperty)(AMFSurface *pThis, const wchar_t *name);
    amf_size (UR_AMF_STD_CALL *GetPropertyCount)(AMFSurface *pThis);
    AMF_RESULT (UR_AMF_STD_CALL *GetPropertyAt)(AMFSurface *pThis, amf_size index, wchar_t *name, amf_size nameSize, AMFVariantStruct *pValue);
    AMF_RESULT (UR_AMF_STD_CALL *Clear)(AMFSurface *pThis);
    AMF_RESULT (UR_AMF_STD_CALL *AddTo)(AMFSurface *pThis, AMFPropertyStorage *pDest, amf_bool overwrite, amf_bool deep);
    AMF_RESULT (UR_AMF_STD_CALL *CopyTo)(AMFSurface *pThis, AMFPropertyStorage *pDest, amf_bool deep);
    void (UR_AMF_STD_CALL *AddObserver)(AMFSurface *pThis, void *pObserver);
    void (UR_AMF_STD_CALL *RemoveObserver)(AMFSurface *pThis, void *pObserver);
    // AMFData [13..22]
    AMF_MEMORY_TYPE (UR_AMF_STD_CALL *GetMemoryType)(AMFSurface *pThis);
    AMF_RESULT (UR_AMF_STD_CALL *Duplicate)(AMFSurface *pThis, AMF_MEMORY_TYPE type, AMFData **ppData);
    AMF_RESULT (UR_AMF_STD_CALL *Convert)(AMFSurface *pThis, AMF_MEMORY_TYPE type);
    AMF_RESULT (UR_AMF_STD_CALL *Interop)(AMFSurface *pThis, AMF_MEMORY_TYPE type);
    AMF_DATA_TYPE (UR_AMF_STD_CALL *GetDataType)(AMFSurface *pThis);
    amf_bool (UR_AMF_STD_CALL *IsReusable)(AMFSurface *pThis);
    void (UR_AMF_STD_CALL *SetPts)(AMFSurface *pThis, amf_pts pts);
    amf_pts (UR_AMF_STD_CALL *GetPts)(AMFSurface *pThis);
    void (UR_AMF_STD_CALL *SetDuration)(AMFSurface *pThis, amf_pts duration);
    amf_pts (UR_AMF_STD_CALL *GetDuration)(AMFSurface *pThis);
};

struct AMFSurface {
    const AMFSurfaceVtbl *pVtbl;
};

struct AMFContextVtbl {
    // AMFInterface [0..2]
    amf_long (UR_AMF_STD_CALL *Acquire)(AMFContext *pThis);
    amf_long (UR_AMF_STD_CALL *Release)(AMFContext *pThis);
    AMF_RESULT (UR_AMF_STD_CALL *QueryInterface)(AMFContext *pThis, const AMFGuid *interfaceID, void **ppInterface);
    // AMFPropertyStorage [3..12]
    AMF_RESULT (UR_AMF_STD_CALL *SetProperty)(AMFContext *pThis, const wchar_t *name, AMFVariantStruct value);
    AMF_RESULT (UR_AMF_STD_CALL *GetProperty)(AMFContext *pThis, const wchar_t *name, AMFVariantStruct *pValue);
    amf_bool (UR_AMF_STD_CALL *HasProperty)(AMFContext *pThis, const wchar_t *name);
    amf_size (UR_AMF_STD_CALL *GetPropertyCount)(AMFContext *pThis);
    AMF_RESULT (UR_AMF_STD_CALL *GetPropertyAt)(AMFContext *pThis, amf_size index, wchar_t *name, amf_size nameSize, AMFVariantStruct *pValue);
    AMF_RESULT (UR_AMF_STD_CALL *Clear)(AMFContext *pThis);
    AMF_RESULT (UR_AMF_STD_CALL *AddTo)(AMFContext *pThis, AMFPropertyStorage *pDest, amf_bool overwrite, amf_bool deep);
    AMF_RESULT (UR_AMF_STD_CALL *CopyTo)(AMFContext *pThis, AMFPropertyStorage *pDest, amf_bool deep);
    void (UR_AMF_STD_CALL *AddObserver)(AMFContext *pThis, void *pObserver);
    void (UR_AMF_STD_CALL *RemoveObserver)(AMFContext *pThis, void *pObserver);
    // AMFContext [13..49]
    AMF_RESULT (UR_AMF_STD_CALL *Terminate)(AMFContext *pThis);
    // DX9 [14..17]
    AMF_RESULT (UR_AMF_STD_CALL *InitDX9)(AMFContext *pThis, void *pDX9Device);
    void *(UR_AMF_STD_CALL *GetDX9Device)(AMFContext *pThis, AMF_DX_VERSION dxVersionRequired);
    AMF_RESULT (UR_AMF_STD_CALL *LockDX9)(AMFContext *pThis);
    AMF_RESULT (UR_AMF_STD_CALL *UnlockDX9)(AMFContext *pThis);
    // DX11 [18..21]
    AMF_RESULT (UR_AMF_STD_CALL *InitDX11)(AMFContext *pThis, void *pDX11Device, AMF_DX_VERSION dxVersionRequired);
    void *(UR_AMF_STD_CALL *GetDX11Device)(AMFContext *pThis, AMF_DX_VERSION dxVersionRequired);
    AMF_RESULT (UR_AMF_STD_CALL *LockDX11)(AMFContext *pThis);
    AMF_RESULT (UR_AMF_STD_CALL *UnlockDX11)(AMFContext *pThis);
    // OpenCL [22..29]
    AMF_RESULT (UR_AMF_STD_CALL *InitOpenCL)(AMFContext *pThis, void *pCommandQueue);
    void *(UR_AMF_STD_CALL *GetOpenCLContext)(AMFContext *pThis);
    void *(UR_AMF_STD_CALL *GetOpenCLCommandQueue)(AMFContext *pThis);
    void *(UR_AMF_STD_CALL *GetOpenCLDeviceID)(AMFContext *pThis);
    AMF_RESULT (UR_AMF_STD_CALL *GetOpenCLComputeFactory)(AMFContext *pThis, void **ppFactory);
    AMF_RESULT (UR_AMF_STD_CALL *InitOpenCLEx)(AMFContext *pThis, void *pDevice);
    AMF_RESULT (UR_AMF_STD_CALL *LockOpenCL)(AMFContext *pThis);
    AMF_RESULT (UR_AMF_STD_CALL *UnlockOpenCL)(AMFContext *pThis);
    // OpenGL [30..34]
    AMF_RESULT (UR_AMF_STD_CALL *InitOpenGL)(AMFContext *pThis, amf_handle hOpenGLContext, amf_handle hWindow, amf_handle hDC);
    amf_handle (UR_AMF_STD_CALL *GetOpenGLContext)(AMFContext *pThis);
    amf_handle (UR_AMF_STD_CALL *GetOpenGLDrawable)(AMFContext *pThis);
    AMF_RESULT (UR_AMF_STD_CALL *LockOpenGL)(AMFContext *pThis);
    AMF_RESULT (UR_AMF_STD_CALL *UnlockOpenGL)(AMFContext *pThis);
    // XV [35..38] (unconditional in AMF ABI across all platforms)
    AMF_RESULT (UR_AMF_STD_CALL *InitXV)(AMFContext *pThis, void *pXVDevice);
    void *(UR_AMF_STD_CALL *GetXVDevice)(AMFContext *pThis);
    AMF_RESULT (UR_AMF_STD_CALL *LockXV)(AMFContext *pThis);
    AMF_RESULT (UR_AMF_STD_CALL *UnlockXV)(AMFContext *pThis);
    // Gralloc [39..42] (unconditional in AMF ABI across all platforms)
    AMF_RESULT (UR_AMF_STD_CALL *InitGralloc)(AMFContext *pThis, void *pGrallocDevice);
    void *(UR_AMF_STD_CALL *GetGrallocDevice)(AMFContext *pThis);
    AMF_RESULT (UR_AMF_STD_CALL *LockGralloc)(AMFContext *pThis);
    AMF_RESULT (UR_AMF_STD_CALL *UnlockGralloc)(AMFContext *pThis);
    // Allocation [43..45]
    AMF_RESULT (UR_AMF_STD_CALL *AllocBuffer)(AMFContext *pThis, AMF_MEMORY_TYPE type, amf_size size, AMFBuffer **ppBuffer);
    AMF_RESULT (UR_AMF_STD_CALL *AllocSurface)(AMFContext *pThis, AMF_MEMORY_TYPE type, AMF_SURFACE_FORMAT format, amf_int32 width, amf_int32 height, AMFSurface **ppSurface);
    AMF_RESULT (UR_AMF_STD_CALL *AllocAudioBuffer)(AMFContext *pThis, AMF_MEMORY_TYPE type, amf_int32 format, amf_int32 samples, amf_int32 sampleRate, amf_int32 channels, void **ppAudioBuffer);
    // Wrap existing objects [46..49]
    AMF_RESULT (UR_AMF_STD_CALL *CreateBufferFromHostNative)(AMFContext *pThis, void *pHostBuffer, amf_size size, AMFBuffer **ppBuffer, void *pObserver);
    AMF_RESULT (UR_AMF_STD_CALL *CreateSurfaceFromHostNative)(AMFContext *pThis, AMF_SURFACE_FORMAT format, amf_int32 width, amf_int32 height, amf_int32 hPitch, amf_int32 vPitch, void *pData, AMFSurface **ppSurface, void *pObserver);
    AMF_RESULT (UR_AMF_STD_CALL *CreateSurfaceFromDX9Native)(AMFContext *pThis, void *pDX9Surface, AMFSurface **ppSurface, void *pObserver);
    AMF_RESULT (UR_AMF_STD_CALL *CreateSurfaceFromDX11Native)(AMFContext *pThis, void *pDX11Surface, AMFSurface **ppSurface, void *pObserver);
};

struct AMFContext {
    const AMFContextVtbl *pVtbl;
};

struct AMFComponentVtbl {
    // AMFInterface [0..2]
    amf_long (UR_AMF_STD_CALL *Acquire)(AMFComponent *pThis);
    amf_long (UR_AMF_STD_CALL *Release)(AMFComponent *pThis);
    AMF_RESULT (UR_AMF_STD_CALL *QueryInterface)(AMFComponent *pThis, const AMFGuid *interfaceID, void **ppInterface);
    // AMFPropertyStorage [3..12]
    AMF_RESULT (UR_AMF_STD_CALL *SetProperty)(AMFComponent *pThis, const wchar_t *name, AMFVariantStruct value);
    AMF_RESULT (UR_AMF_STD_CALL *GetProperty)(AMFComponent *pThis, const wchar_t *name, AMFVariantStruct *pValue);
    amf_bool (UR_AMF_STD_CALL *HasProperty)(AMFComponent *pThis, const wchar_t *name);
    amf_size (UR_AMF_STD_CALL *GetPropertyCount)(AMFComponent *pThis);
    AMF_RESULT (UR_AMF_STD_CALL *GetPropertyAt)(AMFComponent *pThis, amf_size index, wchar_t *name, amf_size nameSize, AMFVariantStruct *pValue);
    AMF_RESULT (UR_AMF_STD_CALL *Clear)(AMFComponent *pThis);
    AMF_RESULT (UR_AMF_STD_CALL *AddTo)(AMFComponent *pThis, AMFPropertyStorage *pDest, amf_bool overwrite, amf_bool deep);
    AMF_RESULT (UR_AMF_STD_CALL *CopyTo)(AMFComponent *pThis, AMFPropertyStorage *pDest, amf_bool deep);
    void (UR_AMF_STD_CALL *AddObserver)(AMFComponent *pThis, void *pObserver);
    void (UR_AMF_STD_CALL *RemoveObserver)(AMFComponent *pThis, void *pObserver);
    // AMFPropertyStorageEx [13..16]
    amf_size (UR_AMF_STD_CALL *GetPropertiesInfoCount)(AMFComponent *pThis);
    AMF_RESULT (UR_AMF_STD_CALL *GetPropertyInfoAt)(AMFComponent *pThis, amf_size index, const void **ppInfo);
    AMF_RESULT (UR_AMF_STD_CALL *GetPropertyInfo)(AMFComponent *pThis, const wchar_t *name, const void **ppInfo);
    AMF_RESULT (UR_AMF_STD_CALL *ValidateProperty)(AMFComponent *pThis, const wchar_t *name, AMFVariantStruct value, AMFVariantStruct *pOutValidated);
    // AMFComponent [17..27]
    AMF_RESULT (UR_AMF_STD_CALL *Init)(AMFComponent *pThis, AMF_SURFACE_FORMAT format, amf_int32 width, amf_int32 height);
    AMF_RESULT (UR_AMF_STD_CALL *ReInit)(AMFComponent *pThis, amf_int32 width, amf_int32 height);
    AMF_RESULT (UR_AMF_STD_CALL *Terminate)(AMFComponent *pThis);
    AMF_RESULT (UR_AMF_STD_CALL *Drain)(AMFComponent *pThis);
    AMF_RESULT (UR_AMF_STD_CALL *Flush)(AMFComponent *pThis);
    AMF_RESULT (UR_AMF_STD_CALL *SubmitInput)(AMFComponent *pThis, AMFData *pData);
    AMF_RESULT (UR_AMF_STD_CALL *QueryOutput)(AMFComponent *pThis, AMFData **ppData);
    AMFContext *(UR_AMF_STD_CALL *GetContext)(AMFComponent *pThis);
    AMF_RESULT (UR_AMF_STD_CALL *SetOutputDataAllocatorCB)(AMFComponent *pThis, void *callback);
    AMF_RESULT (UR_AMF_STD_CALL *GetCaps)(AMFComponent *pThis, void **ppCaps);
    AMF_RESULT (UR_AMF_STD_CALL *Optimize)(AMFComponent *pThis, void *pCallback);
};

struct AMFComponent {
    const AMFComponentVtbl *pVtbl;
};

// Note: AMFFactory is a runtime singleton and does NOT inherit from AMFInterface.
struct AMFFactoryVtbl {
    AMF_RESULT (UR_AMF_STD_CALL *CreateContext)(AMFFactory *pThis, AMFContext **ppContext);
    AMF_RESULT (UR_AMF_STD_CALL *CreateComponent)(AMFFactory *pThis, AMFContext *pContext, const wchar_t *id, AMFComponent **ppComponent);
    AMF_RESULT (UR_AMF_STD_CALL *SetCacheFolder)(AMFFactory *pThis, const wchar_t *path);
    const wchar_t *(UR_AMF_STD_CALL *GetCacheFolder)(AMFFactory *pThis);
    AMF_RESULT (UR_AMF_STD_CALL *GetDebug)(AMFFactory *pThis, void **ppDebug);
    AMF_RESULT (UR_AMF_STD_CALL *GetTrace)(AMFFactory *pThis, void **ppTrace);
    AMF_RESULT (UR_AMF_STD_CALL *GetPrograms)(AMFFactory *pThis, void **ppPrograms);
};

struct AMFFactory {
    const AMFFactoryVtbl *pVtbl;
};

// Compile-time vtable slot layout guards.
static_assert(offsetof(AMFContextVtbl, Terminate) == 13 * sizeof(void *));
static_assert(offsetof(AMFContextVtbl, InitDX11) == 18 * sizeof(void *));
static_assert(offsetof(AMFContextVtbl, CreateSurfaceFromDX11Native) == 49 * sizeof(void *));
static_assert(offsetof(AMFComponentVtbl, Init) == 17 * sizeof(void *));
static_assert(offsetof(AMFComponentVtbl, Flush) == 21 * sizeof(void *));
static_assert(offsetof(AMFComponentVtbl, SubmitInput) == 22 * sizeof(void *));
static_assert(offsetof(AMFComponentVtbl, QueryOutput) == 23 * sizeof(void *));
static_assert(offsetof(AMFBufferVtbl, GetSize) == 24 * sizeof(void *));
static_assert(offsetof(AMFBufferVtbl, GetNative) == 25 * sizeof(void *));
static_assert(offsetof(AMFSurfaceVtbl, SetPts) == 19 * sizeof(void *));
static_assert(offsetof(AMFSurfaceVtbl, SetDuration) == 21 * sizeof(void *));

// Exported amfrt64.dll bootstrap function pointer types.
using PFN_AMFQueryVersion = AMF_RESULT (UR_AMF_CDECL *)(amf_uint64 *pVersion);
using PFN_AMFInit = AMF_RESULT (UR_AMF_CDECL *)(amf_uint64 version, AMFFactory **ppFactory);

// -----------------------------------------------------------------------------
// HEVC Video Encoder Component ID, Property Keys & Enums (VideoEncoderHEVC.h)
// -----------------------------------------------------------------------------
inline constexpr const wchar_t *kComponentVideoEncoderHevc = L"AMFVideoEncoderHW_HEVC";

inline constexpr const wchar_t *kPropHevcUsage = L"HevcUsage";
inline constexpr const wchar_t *kPropHevcProfile = L"HevcProfile";
inline constexpr const wchar_t *kPropHevcTier = L"HevcTier";
inline constexpr const wchar_t *kPropHevcQualityPreset = L"HevcQualityPreset";
inline constexpr const wchar_t *kPropHevcLowLatencyMode = L"LowLatencyInternal";
inline constexpr const wchar_t *kPropHevcMaxNumRefFrames = L"HevcMaxNumRefFrames";
inline constexpr const wchar_t *kPropHevcHeaderInsertionMode = L"HevcHeaderInsertionMode";
inline constexpr const wchar_t *kPropHevcGopSize = L"HevcGOPSize";
inline constexpr const wchar_t *kPropHevcRateControlMethod = L"HevcRateControlMethod";
inline constexpr const wchar_t *kPropHevcTargetBitrate = L"HevcTargetBitrate";
inline constexpr const wchar_t *kPropHevcPeakBitrate = L"HevcPeakBitrate";
inline constexpr const wchar_t *kPropHevcVbvBufferSize = L"HevcVBVBufferSize";
inline constexpr const wchar_t *kPropHevcEnforceHrd = L"HevcEnforceHRD";
inline constexpr const wchar_t *kPropHevcFillerDataEnable = L"HevcFillerDataEnable";
inline constexpr const wchar_t *kPropHevcFrameRate = L"HevcFrameRate";
inline constexpr const wchar_t *kPropHevcFrameSize = L"HevcFrameSize";
inline constexpr const wchar_t *kPropHevcQueryTimeout = L"HevcQueryTimeout";
inline constexpr const wchar_t *kPropHevcExtraData = L"HevcExtraData";
inline constexpr const wchar_t *kPropHevcForcePictureType = L"HevcForcePictureType";
inline constexpr const wchar_t *kPropHevcOutputDataType = L"HevcOutputDataType";

// Color metadata keys verified on AMD VCN 3.0 (do NOT set HevcInputFullRangeColor
// or HevcOutMatrixCoeff, which return AMF_INVALID_ARG on VCN 3.0).
inline constexpr const wchar_t *kPropHevcColorBitDepth = L"HevcColorBitDepth";
inline constexpr const wchar_t *kPropHevcInColorProfile = L"HevcInColorProfile";
inline constexpr const wchar_t *kPropHevcOutColorProfile = L"HevcOutColorProfile";
inline constexpr const wchar_t *kPropHevcNominalRange = L"HevcNominalRange";
inline constexpr const wchar_t *kPropHevcOutColorPrimaries = L"HevcOutColorPrimaries";
inline constexpr const wchar_t *kPropHevcOutColorTransferChar = L"HevcOutColorTransferChar";

enum AMF_VIDEO_ENCODER_HEVC_USAGE_ENUM : int64_t {
    AMF_VIDEO_ENCODER_HEVC_USAGE_TRANSCODING = 0,
    AMF_VIDEO_ENCODER_HEVC_USAGE_ULTRA_LOW_LATENCY = 1,
    AMF_VIDEO_ENCODER_HEVC_USAGE_LOW_LATENCY = 2,
    AMF_VIDEO_ENCODER_HEVC_USAGE_WEBCAM = 3,
    AMF_VIDEO_ENCODER_HEVC_USAGE_HIGH_QUALITY = 4,
    AMF_VIDEO_ENCODER_HEVC_USAGE_LOW_LATENCY_HIGH_QUALITY = 5
};

enum AMF_VIDEO_ENCODER_HEVC_QUALITY_PRESET_ENUM : int64_t {
    AMF_VIDEO_ENCODER_HEVC_QUALITY_PRESET_QUALITY = 0,
    AMF_VIDEO_ENCODER_HEVC_QUALITY_PRESET_BALANCED = 5,
    AMF_VIDEO_ENCODER_HEVC_QUALITY_PRESET_SPEED = 10
};

enum AMF_VIDEO_ENCODER_HEVC_RATE_CONTROL_METHOD_ENUM : int64_t {
    AMF_VIDEO_ENCODER_HEVC_RATE_CONTROL_METHOD_UNKNOWN = -1,
    AMF_VIDEO_ENCODER_HEVC_RATE_CONTROL_METHOD_CONSTANT_QP = 0,
    AMF_VIDEO_ENCODER_HEVC_RATE_CONTROL_METHOD_LATENCY_CONSTRAINED_VBR = 1,
    AMF_VIDEO_ENCODER_HEVC_RATE_CONTROL_METHOD_PEAK_CONSTRAINED_VBR = 2,
    AMF_VIDEO_ENCODER_HEVC_RATE_CONTROL_METHOD_CBR = 3
};

enum AMF_VIDEO_ENCODER_HEVC_PROFILE_ENUM : int64_t {
    AMF_VIDEO_ENCODER_HEVC_PROFILE_MAIN = 1,
    AMF_VIDEO_ENCODER_HEVC_PROFILE_MAIN_10 = 2
};

enum AMF_VIDEO_ENCODER_HEVC_TIER_ENUM : int64_t {
    AMF_VIDEO_ENCODER_HEVC_TIER_MAIN = 0,
    AMF_VIDEO_ENCODER_HEVC_TIER_HIGH = 1
};

enum AMF_VIDEO_ENCODER_HEVC_HEADER_INSERTION_MODE_ENUM : int64_t {
    AMF_VIDEO_ENCODER_HEVC_HEADER_INSERTION_MODE_NONE = 0,
    AMF_VIDEO_ENCODER_HEVC_HEADER_INSERTION_MODE_GOP_ALIGNED = 1,
    AMF_VIDEO_ENCODER_HEVC_HEADER_INSERTION_MODE_IDR_ALIGNED = 2
};

enum AMF_VIDEO_ENCODER_HEVC_PICTURE_TYPE_ENUM : int64_t {
    AMF_VIDEO_ENCODER_HEVC_PICTURE_TYPE_NONE = 0,
    AMF_VIDEO_ENCODER_HEVC_PICTURE_TYPE_SKIP = 1,
    AMF_VIDEO_ENCODER_HEVC_PICTURE_TYPE_IDR = 2,
    AMF_VIDEO_ENCODER_HEVC_PICTURE_TYPE_I = 3,
    AMF_VIDEO_ENCODER_HEVC_PICTURE_TYPE_P = 4
};

enum AMF_VIDEO_ENCODER_HEVC_OUTPUT_DATA_TYPE_ENUM : int64_t {
    AMF_VIDEO_ENCODER_HEVC_OUTPUT_DATA_TYPE_IDR = 0,
    AMF_VIDEO_ENCODER_HEVC_OUTPUT_DATA_TYPE_I = 1,
    AMF_VIDEO_ENCODER_HEVC_OUTPUT_DATA_TYPE_P = 2
};

enum AMF_VIDEO_ENCODER_HEVC_NOMINAL_RANGE_ENUM : int64_t {
    AMF_VIDEO_ENCODER_HEVC_NOMINAL_RANGE_STUDIO = 0,
    AMF_VIDEO_ENCODER_HEVC_NOMINAL_RANGE_FULL = 1
};

// ColorSpace.h enums
enum AMF_VIDEO_CONVERTER_COLOR_PROFILE_ENUM : int64_t {
    AMF_VIDEO_CONVERTER_COLOR_PROFILE_UNKNOWN = -1,
    AMF_VIDEO_CONVERTER_COLOR_PROFILE_601 = 0,
    AMF_VIDEO_CONVERTER_COLOR_PROFILE_709 = 1,
    AMF_VIDEO_CONVERTER_COLOR_PROFILE_2020 = 2,
    AMF_VIDEO_CONVERTER_COLOR_PROFILE_JPEG = 3
};

enum AMF_COLOR_BIT_DEPTH_ENUM : int64_t {
    AMF_COLOR_BIT_DEPTH_UNDEFINED = 0,
    AMF_COLOR_BIT_DEPTH_8 = 8,
    AMF_COLOR_BIT_DEPTH_10 = 10
};

enum AMF_COLOR_PRIMARIES_ENUM : int64_t {
    AMF_COLOR_PRIMARIES_UNDEFINED = 0,
    AMF_COLOR_PRIMARIES_BT709 = 1,
    AMF_COLOR_PRIMARIES_UNSPECIFIED = 2,
    AMF_COLOR_PRIMARIES_BT2020 = 9
};

enum AMF_COLOR_TRANSFER_CHARACTERISTIC_ENUM : int64_t {
    AMF_COLOR_TRANSFER_CHARACTERISTIC_UNDEFINED = 0,
    AMF_COLOR_TRANSFER_CHARACTERISTIC_BT709 = 1,
    AMF_COLOR_TRANSFER_CHARACTERISTIC_UNSPECIFIED = 2,
    AMF_COLOR_TRANSFER_CHARACTERISTIC_SMPTE2084 = 16
};

// -----------------------------------------------------------------------------
// RAII Smart Pointer & Property Helpers
// -----------------------------------------------------------------------------
template <typename T>
class AmfPtr {
public:
    AmfPtr() noexcept = default;
    explicit AmfPtr(T *raw) noexcept : ptr_(raw) {}
    ~AmfPtr() noexcept { reset(); }

    AmfPtr(const AmfPtr &) = delete;
    AmfPtr &operator=(const AmfPtr &) = delete;

    AmfPtr(AmfPtr &&other) noexcept : ptr_(other.ptr_) {
        other.ptr_ = nullptr;
    }

    AmfPtr &operator=(AmfPtr &&other) noexcept {
        if (this != &other) {
            reset();
            ptr_ = other.ptr_;
            other.ptr_ = nullptr;
        }
        return *this;
    }

    void attach(T *raw) noexcept {
        reset();
        ptr_ = raw;
    }

    void reset() noexcept {
        if (ptr_) {
            if (ptr_->pVtbl && ptr_->pVtbl->Release) {
                ptr_->pVtbl->Release(ptr_);
            }
            ptr_ = nullptr;
        }
    }

    T *get() const noexcept { return ptr_; }
    explicit operator bool() const noexcept { return ptr_ != nullptr; }
    T *operator->() const noexcept { return ptr_; }

private:
    T *ptr_ = nullptr;
};

inline AMFData *asData(AMFSurface *surface) noexcept {
    return reinterpret_cast<AMFData *>(surface);
}

template <typename T>
inline AMF_RESULT setPropertyBool(T *obj, const wchar_t *name, bool val) noexcept {
    if (!obj || !obj->pVtbl || !obj->pVtbl->SetProperty) return AMF_INVALID_POINTER;
    AMFVariantStruct v{};
    v.type = AMF_VARIANT_BOOL;
    v.boolValue = val;
    return obj->pVtbl->SetProperty(obj, name, v);
}

template <typename T>
inline AMF_RESULT setPropertyInt64(T *obj, const wchar_t *name, amf_int64 val) noexcept {
    if (!obj || !obj->pVtbl || !obj->pVtbl->SetProperty) return AMF_INVALID_POINTER;
    AMFVariantStruct v{};
    v.type = AMF_VARIANT_INT64;
    v.int64Value = val;
    return obj->pVtbl->SetProperty(obj, name, v);
}

template <typename T>
inline AMF_RESULT setPropertySize(T *obj, const wchar_t *name, amf_int32 w, amf_int32 h) noexcept {
    if (!obj || !obj->pVtbl || !obj->pVtbl->SetProperty) return AMF_INVALID_POINTER;
    AMFVariantStruct v{};
    v.type = AMF_VARIANT_SIZE;
    v.sizeValue = AMFSize{w, h};
    return obj->pVtbl->SetProperty(obj, name, v);
}

template <typename T>
inline AMF_RESULT setPropertyRate(T *obj, const wchar_t *name, amf_uint32 num, amf_uint32 den) noexcept {
    if (!obj || !obj->pVtbl || !obj->pVtbl->SetProperty) return AMF_INVALID_POINTER;
    AMFVariantStruct v{};
    v.type = AMF_VARIANT_RATE;
    v.rateValue = AMFRate{num, den};
    return obj->pVtbl->SetProperty(obj, name, v);
}

template <typename T>
inline bool getPropertyInt64(T *obj, const wchar_t *name, amf_int64 &outVal) noexcept {
    if (!obj || !obj->pVtbl || !obj->pVtbl->GetProperty) return false;
    AMFVariantStruct v{};
    if (obj->pVtbl->GetProperty(obj, name, &v) != AMF_OK) return false;
    if (v.type == AMF_VARIANT_INT64) {
        outVal = v.int64Value;
        return true;
    }
    if (v.type == AMF_VARIANT_INTERFACE && v.pInterface) {
        if (v.pInterface->pVtbl && v.pInterface->pVtbl->Release) {
            v.pInterface->pVtbl->Release(v.pInterface);
        }
    }
    return false;
}

} // namespace ur::win::amf
