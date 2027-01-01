cmake_minimum_required(VERSION 3.20)
project(UniVideoWin LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

# Strict static MSVC CRT (/MT) for zero runtime DLL dependencies.
set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreaded")

set(BORINGSSL_ROOT "D:/Programes/boringssl-install" CACHE PATH "Path to static /MT BoringSSL install prefix")

find_path(BORINGSSL_INCLUDE_DIR
    NAMES openssl/ssl.h
    PATHS "${BORINGSSL_ROOT}/include"
    NO_DEFAULT_PATH
    REQUIRED)

find_library(BORINGSSL_SSL_LIB
    NAMES ssl libssl
    PATHS "${BORINGSSL_ROOT}/lib"
    NO_DEFAULT_PATH
    REQUIRED)

find_library(BORINGSSL_CRYPTO_LIB
    NAMES crypto libcrypto
    PATHS "${BORINGSSL_ROOT}/lib"
    NO_DEFAULT_PATH
    REQUIRED)

set(UR_COMMON_INCLUDES
    "${CMAKE_CURRENT_SOURCE_DIR}/../common"
    "${CMAKE_CURRENT_SOURCE_DIR}"
)

set(UR_WIN_SDK_LIBS
    d3d11.lib
    dxgi.lib
    d3dcompiler.lib
    mfplat.lib
    mfuuid.lib
    wmcodecdspuuid.lib
    mf.lib
    ws2_32.lib
    iphlpapi.lib
    winmm.lib
    crypt32.lib
    bcrypt.lib
    ole32.lib
    gdi32.lib
    user32.lib
    shcore.lib
    setupapi.lib
    advapi32.lib
    shell32.lib
    wtsapi32.lib
    comctl32.lib
    avrt.lib
)

set(UR_GPU_SOURCES
    DesktopStateWin.cpp
    CaptureWin.cpp
    ColorConvertWin.cpp
    EncoderNvenc.cpp
    EncoderAmf.cpp
    EncoderMf.cpp
)

set(UR_MEDIA_SOURCES
    DirectTlsWin.cpp
    MetricsWin.cpp
    ChannelWin.cpp
)

set(UR_VIEWER_SOURCES
    LoginDetailWin.cpp
    DecoderMfWin.cpp
    DecoderNvWin.cpp
    ViewerMetricsWin.cpp
    ViewerSurfaceWin.cpp
    PresenterWin.cpp
    AudioOutWin.cpp
    ViewerWin.cpp
)

set(UR_HOST_SOURCES
    ${UR_GPU_SOURCES}
    AudioWin.cpp
    DisplayWin.cpp
    InputWin.cpp
    UniVddBackend.cpp
    HostWin.cpp
    LoginHostWin.cpp
)

function(ur_configure_msvc_target target_name)
    target_include_directories(${target_name} PRIVATE ${UR_COMMON_INCLUDES})
    if(MSVC)
        target_compile_options(${target_name} PRIVATE
            /utf-8
            /W4
            /permissive-
            /EHsc
            /Zc:__cplusplus
        )
    endif()
    target_compile_definitions(${target_name} PRIVATE
        WIN32_LEAN_AND_MEAN
        NOMINMAX
        _CRT_SECURE_NO_WARNINGS
    )
    set_property(TARGET ${target_name} PROPERTY MSVC_RUNTIME_LIBRARY "MultiThreaded")
endfunction()

# Production shared library: UniVideo.dll (zero test-only loopback overrides).
add_library(UniVideo SHARED BridgeWin.cpp ${UR_MEDIA_SOURCES} ${UR_HOST_SOURCES} ${UR_VIEWER_SOURCES})
ur_configure_msvc_target(UniVideo)
target_compile_definitions(UniVideo PRIVATE UR_WIN_VDD_BACKEND_IMPL)
target_include_directories(UniVideo PRIVATE "${BORINGSSL_INCLUDE_DIR}")
target_link_libraries(UniVideo PRIVATE
    "${BORINGSSL_SSL_LIB}"
    "${BORINGSSL_CRYPTO_LIB}"
    ${UR_WIN_SDK_LIBS}
)

# Standalone unit test binary (enables UR_DIRECT_TLS_TEST for localhost TLS 1.3 mTLS test).
add_executable(WinUnitTests
    WinUnitTests.cpp
    DesktopStateWin.cpp
    DirectTlsWin.cpp
    DisplayWin.cpp
    InputWin.cpp
)
ur_configure_msvc_target(WinUnitTests)
target_compile_definitions(WinUnitTests PRIVATE UR_DIRECT_TLS_TEST)
target_include_directories(WinUnitTests PRIVATE "${BORINGSSL_INCLUDE_DIR}")
target_link_libraries(WinUnitTests PRIVATE
    "${BORINGSSL_SSL_LIB}"
    "${BORINGSSL_CRYPTO_LIB}"
    dxgi.lib
    user32.lib
    gdi32.lib
    ws2_32.lib
    iphlpapi.lib
    crypt32.lib
    bcrypt.lib
    advapi32.lib
    wtsapi32.lib
)

# Standalone Windows GPU capture + HDR->NV12 + NVENC/MF HEVC smoke test binary.
add_executable(WinHostSmoke
    WinHostSmoke.cpp
    ${UR_GPU_SOURCES}
)
ur_configure_msvc_target(WinHostSmoke)
target_link_libraries(WinHostSmoke PRIVATE ${UR_WIN_SDK_LIBS})

include("${CMAKE_CURRENT_SOURCE_DIR}/service/ServiceTargets.cmake")

option(UR_BUILD_VIEWER_TESTS "Build standalone, synthetic Windows viewer checks" OFF)
if(UR_BUILD_VIEWER_TESTS)
    enable_testing()
    include("${CMAKE_CURRENT_SOURCE_DIR}/../../scripts/win-viewer/Targets.cmake")
endif()

# Always restage after an incremental build, even if work/native was removed
# after configuration. Keep the generator's configuration-specific outputs.
set(UR_RUNTIME_STAGE_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../../work/native" CACHE PATH
    "Directory holding the Windows runtime for development and packaging")
option(UR_STAGE_SERVICE_EXE "Stage UniRemoteService.exe alongside UniVideo.dll" ON)
set(UR_RUNTIME_FILES "$<TARGET_FILE:UniVideo>")
if(UR_STAGE_SERVICE_EXE)
    list(APPEND UR_RUNTIME_FILES "$<TARGET_FILE:UniRemoteService>")
endif()
add_custom_target(stage_windows_runtime ALL
    COMMAND "${CMAKE_COMMAND}" -E make_directory "${UR_RUNTIME_STAGE_DIR}"
    COMMAND "${CMAKE_COMMAND}" -E copy_if_different ${UR_RUNTIME_FILES} "${UR_RUNTIME_STAGE_DIR}"
    COMMENT "Staging Windows runtime in ${UR_RUNTIME_STAGE_DIR}"
    VERBATIM
)
