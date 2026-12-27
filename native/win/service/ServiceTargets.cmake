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

# Optionally copy UniRemoteService.exe alongside UniVideo.dll in work/native/ after build.
option(UR_STAGE_SERVICE_EXE "Stage UniRemoteService.exe to work/native/ after build" ON)
set(_UR_SERVICE_STAGE_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../../work/native")
if(UR_STAGE_SERVICE_EXE AND EXISTS "${_UR_SERVICE_STAGE_DIR}")
    add_custom_command(TARGET UniRemoteService POST_BUILD
        COMMAND "${CMAKE_COMMAND}" -E copy_if_different
            "$<TARGET_FILE:UniRemoteService>"
            "${_UR_SERVICE_STAGE_DIR}/UniRemoteService.exe"
        COMMENT "Staging UniRemoteService.exe to ${_UR_SERVICE_STAGE_DIR}"
    )
endif()
