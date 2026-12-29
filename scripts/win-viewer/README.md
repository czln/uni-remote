# Windows viewer checks

The viewer connects to an unlocked Windows or Mac host over the existing control channel and native mutual TLS media transport. Windows 10 / 11 x64 requires D3D11 and HEVC decoding. The system service and the virtual display driver are optional **host** components.

## Build and run without a desktop

From the repository root in a Visual Studio 2022 x64 developer PowerShell, set `BORINGSSL_ROOT` to the prefix of a static x64 BoringSSL build using the multithreaded static CRT. This is the same dependency as the Windows host.

```powershell
cmake -S native/win -B work/build-viewer -A x64 -DUR_BUILD_VIEWER_TESTS=ON "-DBORINGSSL_ROOT=$env:BORINGSSL_ROOT"
cmake --build work/build-viewer --config Release --parallel
ctest --test-dir work/build-viewer -C Release --output-on-failure -R '^Viewer[.]'
```

The eight CTest targets cover audio buffering, HEVC packet validation, layout, window ownership, diagnostics, GPU color conversion, TLS cancellation and malformed input rejection. They use synthetic data, ephemeral identities and loopback sockets. The surface check creates a hidden disabled parent and a nonactivating child. The GPU checks require a compatible adapter. Test-only loopback and offscreen rendering are confined to test executables. The production DLL always validates the LAN endpoints and requires a window owned by the calling UI thread.

Run `npm test` separately for the controller, key mapping, input release, pairing, service pipe ownership, renderer and diagnostic export tests. These exercise simulated devices. The separate host utilities `WinUnitTests.exe` and `WinHostSmoke.exe` are outside this suite.

## Replay synthetic host video

The generators create new files and refuse to overwrite an existing file. Each access unit uses the standard 72-byte packet header followed by parameter sets and length-prefixed HEVC. Files contain only generated grey panels and a moving stripe.

```powershell
$bin = 'work/build-viewer/Release'
$dir = New-Item -ItemType Directory -Path (Join-Path $env:TEMP ([guid]::NewGuid().ToString()))
$file = Join-Path $dir.FullName 'win.urv'
& "$bin/GenerateWin.exe" $file 1920 1080 60 120 sdr nvenc
& "$bin/ViewerSmoke.exe" $file 1920 1080 60 sdr auto
```

Select an encoder available on the source PC with `nvenc`, `amf` or `mf`. Use `sdr` for 8-bit HEVC or `hdr` for 10-bit HEVC. To exercise both decoder paths, replace `auto` with `mf` for Media Foundation or `nv` for NVDEC. A forced backend fails if it is unavailable. On a Ninja build, the executables are in the build directory itself.

Generate a macOS sample on an Apple Silicon Mac with the same VideoToolbox encoder as the host.

```sh
bash scripts/win-viewer/build-mac-fixture.sh
work/win-viewer/GenerateMac work/win-viewer/mac.urv 3840 2160 120 1440 hdr
```

Copy the generated file to `work/win-viewer/mac.urv` on Windows. Replay it with the matching dimensions, frame rate and bit depth.

```powershell
& "$bin/ViewerSmoke.exe" work/win-viewer/mac.urv 3840 2160 120 hdr auto
```

The replay checks the first frame before sending a second one. It verifies pixels, frame acknowledgements, heartbeat replies, timing markers, static-frame feedback, display sync and shutdown. The presenter may replace stale decoded frames when the GPU is busy. Every compressed frame must be acknowledged in order, and the final image must appear. Test input markers are counters. They do not generate OS input.

## Interactive acceptance

Use two test desktops with permission to share their screens and send input. A Windows viewer must run in a signed-in interactive user session. An SSH session in Windows Session 0 can run offscreen checks but cannot validate an on-screen DXGI swap chain.

- Start with 1080p SDR. Confirm the same eight digits on both devices and verify that the first static frame appears before moving the pointer.
- Try both host platforms. Check letterboxing, resizing, full screen, multi-monitor DPI, HUD position, minimize and restore. Move between HDR and SDR displays if available.
- Check drag, wheel, key repeat, focus loss and disconnect while a modifier is down. On Mac hosts, verify both physical mapping and the optional Ctrl / Win swap. On Windows hosts, check the UAC pause and resume flow in user mode.
- Test mute, volume, output device changes and a missing audio device. Confirm video continues independently.
- With an updated local host service, confirm a competing inbound session is refused while viewing. Disconnect, verify the original sharing preference, then check revocation and reconnection. A peer remembered only for outgoing control must still require approval for a new inbound session.

The Windows HUD counts successful DXGI submissions. Use an external display measurement for physical scanout and input-to-photon latency.
