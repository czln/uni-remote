# ServiceTargets.cmake
# Included by native/win/CMakeLists.txt to build UniRemoteService.exe
# (Session 0 SYSTEM service + Admin/unprivileged CLI, /MT static CRT).

add_executable(UniRemoteService
    "${CMAKE_CURRENT_LIST_DIR}/UniRemoteService.cpp"
    "${CMAKE_CURRENT_LIST_DIR}/ServiceAcl.hpp"
)

if(COMMAND ur_configure_msvc_target)
    ur_configure_msvc_target(UniRemoteService)
else()
    if(MSVC)
        target_compile_options(UniRemoteService PRIVATE
            /utf-8
            /W4
            /permissive-
            /EHsc
            /Zc:__cplusplus
        )
    endif()
    target_compile_definitions(UniRemoteService PRIVATE
        WIN32_LEAN_AND_MEAN
        NOMINMAX
        _CRT_SECURE_NO_WARNINGS
    )
    set_property(TARGET UniRemoteService PROPERTY MSVC_RUNTIME_LIBRARY "MultiThreaded")
endif()

target_include_directories(UniRemoteService PRIVATE "${CMAKE_CURRENT_LIST_DIR}")
target_compile_definitions(UniRemoteService PRIVATE UNICODE _UNICODE)

if(MSVC)
    target_link_options(UniRemoteService PRIVATE /DYNAMICBASE /NXCOMPAT)
endif()

target_link_libraries(UniRemoteService PRIVATE
    advapi32.lib
    wtsapi32.lib
    userenv.lib
    shlwapi.lib
)
