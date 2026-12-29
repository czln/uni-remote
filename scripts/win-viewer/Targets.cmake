# Isolated tools. Never enable loopback or the test renderer in UniVideo.dll.
set(UR_VIEWER_TEST_DIR "${CMAKE_CURRENT_LIST_DIR}")
function(ur_add_viewer_test name)
    add_executable(${name} "${UR_VIEWER_TEST_DIR}/${name}.cpp" ${ARGN})
    ur_configure_msvc_target(${name})
    target_compile_options(${name} PRIVATE /UNDEBUG)
    target_link_libraries(${name} PRIVATE ${UR_WIN_SDK_LIBS})
endfunction()

ur_add_viewer_test(GenerateWin EncoderNvenc.cpp EncoderAmf.cpp EncoderMf.cpp)
ur_add_viewer_test(AudioPlayoutTests)
ur_add_viewer_test(ViewerBitstreamTests)
ur_add_viewer_test(ViewerLayoutTests)
ur_add_viewer_test(ViewerSurfaceTests ViewerSurfaceWin.cpp)
ur_add_viewer_test(ViewerMetricsTests ViewerMetricsWin.cpp)
ur_add_viewer_test(PresenterTests PresenterWin.cpp)
target_compile_definitions(PresenterTests PRIVATE UR_VIEWER_PRESENT_TEST)
ur_add_viewer_test(ViewerSmoke ${UR_MEDIA_SOURCES} ${UR_VIEWER_SOURCES})
target_compile_definitions(ViewerSmoke PRIVATE UR_DIRECT_TLS_TEST UR_VIEWER_PRESENT_TEST)
target_include_directories(ViewerSmoke PRIVATE "${BORINGSSL_INCLUDE_DIR}")
target_link_libraries(ViewerSmoke PRIVATE "${BORINGSSL_SSL_LIB}" "${BORINGSSL_CRYPTO_LIB}")

# Run these without a desktop, capture devices or input injection. Decoder
# replays are explicit because each machine has a different set of codecs.
foreach(check IN ITEMS AudioPlayoutTests ViewerBitstreamTests ViewerLayoutTests ViewerSurfaceTests
                       ViewerMetricsTests PresenterTests)
    add_test(NAME Viewer.${check} COMMAND ${check})
    set_tests_properties(Viewer.${check} PROPERTIES TIMEOUT 45)
endforeach()
foreach(check IN ITEMS cancel invalid)
    add_test(NAME Viewer.${check} COMMAND ViewerSmoke --${check})
    set_tests_properties(Viewer.${check} PROPERTIES TIMEOUT 60)
endforeach()
