# Uni Remote

**English** · [简体中文](README.zh-CN.md)

**Ultra-low-latency native remote desktop built for LAN.**

Control a Windows PC or Mac from either platform on the same LAN. Uni Remote supports HEVC video up to 4K at 120 FPS, system audio, keyboard and mouse control, with no accounts or cloud relays.

| Platform Direction | Status | Notes |
| :--- | :---: | :--- |
| **macOS ⇄ macOS** | **Supported** | Apple Silicon Mac (macOS 14+), bidirectional viewer / host |
| **macOS → Windows** | **Supported** | Apple Silicon Mac viewer connecting to native Windows 10 / 11 (x64) host |
| **Windows → Windows** | **Viewer preview** | Windows 10 / 11 x64 with D3D11 presentation |
| **Windows → macOS** | **0.8.3 viewer preview** | Mac desktops and lock-screen access on remembered Macs, with optional Ctrl / Win key swap |

---

## Why Uni Remote?

- **End-to-End Native Zero-Copy Hardware Acceleration**:
  - **macOS**: `ScreenCaptureKit → VideoToolbox HEVC (8-bit / 10-bit HDR10) → Direct TLS 1.3 → Metal Direct-to-Display`
  - **Windows Host**: `DXGI Desktop Duplication → D3D11 GPU Color Conversion (automatic SDR tone mapping / HDR10 10-bit P010 passthrough) → Async Hardware HEVC Encoding → Direct TLS 1.3`, supporting **NVIDIA (native async NVENC) · AMD (native async AMF, dynamically loading driver-provided `amfrt64.dll`) · Intel (async Media Foundation hardware encoding)** with zero extra SDKs or static dependencies.
  - **Windows viewers** use `Direct TLS 1.3 → HEVC decoding (Media Foundation or NVDEC) → D3D11 / DXGI` with SDR, HDR10, tone mapping and WASAPI playback.
  - Video frames flow strictly through native media and graphics pipelines from capture to scanout — never touching JavaScript, browser video, or Canvas.
- **Optional End-to-End HDR10 Streaming (SDR by Default)**: Toggle **HDR10 High Dynamic Range** (off by default) in bottom-bar **Advanced Settings**. Supports Windows physical HDR displays, automatic HDR10 on Windows 11 24H2+ `UniVdd` (IDDCX 1.10) virtual primary displays (NVENC / AMF / MF 10-bit HEVC Main10), and macOS 15+ physical HDR displays as hosts. On MacBook Pro XDR viewers, Metal outputs linear `RGBA16Float` directly to the display in fullscreen (preserving full-rate 4K 120Hz and low latency, with the live performance HUD mapped to 203 nits). Enabling HDR on a headless Mac virtual primary display automatically falls back to SDR with an on-screen notice.
- **System audio** uses ScreenCaptureKit and CoreAudio on Mac and WASAPI on Windows. Audio travels in 10 ms packets of 48 kHz, 16-bit stereo PCM. Audio sync is enabled by default. Use the session toolbar to mute or adjust the volume.
- **Native display matching up to 4K at 120 FPS** adjusts to the usable fullscreen area of the viewer’s current monitor, including the space below a MacBook notch. Native High targets physical pixels up to `3840 × 2160`. Native Low reduces the encoding load. Small 1× displays such as 1080p offer one native option.
- **True Fullscreen Direct-to-Display & Non-Shifting Floating Top Bar**: Native macOS fullscreen bypasses system window compositing to scan out physical pixels directly. A single-in-flight presentation gate eliminates 2-frame micro-burst drops at 4K 120Hz, and the live performance HUD composites within the same Metal render pass. Moving the pointer to the top edge reveals the floating navigation bar or status banners overlaid cleanly over the video — keeping the remote desktop stationary with zero layout shift, and immediately resuming unobstructed hardware Direct-to-Display once dismissed.
- **Independent Virtual Primary Display & Windows Physical Display Off**: Adds an extended display beside an existing Mac primary. Creates a matching virtual primary on headless Macs and Windows hosts (via the built-in zero-copy `UniVdd` IDDCX 1.10 virtual display driver) and restores the original display layout on disconnect. Windows hosts can also **automatically turn off physical displays** during a session and restore them on disconnect.
- **Windows System Service Mode (Full UAC Secure Desktop Support) & Non-Service Mode**: In Windows top-bar **Trust & Service**, switch with one click between **System Service Mode** (`NT AUTHORITY\SYSTEM` background service with zero-window security isolation, native viewing and clicking of UAC Secure Desktop prompts and elevated windows, automatically inheriting existing paired devices) and **Standard / Administrator Mode** (optional non-service mode with an upfront UAC notice; pauses video automatically on UAC Secure Desktop prompts with a real-time viewer banner and resumes cleanly once closed).
- **Switchable Encoding Pipeline**: Switch on demand in bottom-bar **Advanced Settings** between **2-Frame Pipeline · Max FPS** for high-motion smoothness and **1-Frame Zero-Queue · Min Latency** for tightest responsiveness.
- **Zero-Config Secure LAN Direct Connection, Bilingual UI & Tri-State Theme**: Automatic LAN discovery, mutual 8-digit pairing verification, and end-to-end TLS 1.3 encryption; includes a built-in **Bilingual UI (Follow System / English / Simplified Chinese)** switcher and **Follow System / Dark / Light** appearance themes in the top-right bar.

---

## Core Architecture & Highlights

| Platform | Host capture and encoding | Viewer decoding and presentation | Audio output |
| --- | --- | --- | --- |
| Windows x64 | DXGI, D3D11, NVENC / AMF / Media Foundation | Media Foundation or NVDEC, D3D11 / DXGI | WASAPI |
| Apple Silicon Mac | ScreenCaptureKit, VideoToolbox | VideoToolbox, Metal | CoreAudio |

- **Fullscreen Direct-to-Display, Non-Shifting Floating Top Bar & Single-In-Flight Presentation Gate**: Native macOS fullscreen bypasses WindowServer compositing. Revealing the top navigation bar or status banners overlays them above the stream with zero layout shift to the remote desktop, returning immediately to unobstructed Direct-to-Display once hidden. A single-in-flight presentation gate prevents 2-frame micro-burst drops at 4K 120Hz, while the live performance HUD renders in the same Metal pass (mapped to 203 nits in HDR mode) without falling back to window compositing.
- **Optional End-to-End 10-Bit HDR10 Pipeline**: SDR by default. Enabling **HDR10 High Dynamic Range** activates 10-bit HEVC Main10 hardware encoding on Windows physical HDR displays, Windows 11 24H2+ `UniVdd` (IDDCX 1.10) virtual primary displays, and macOS 15+ physical HDR displays. MacBook Pro XDR viewers scan out linear `RGBA16Float` directly via Metal in fullscreen, maintaining full-rate 4K 120Hz and low latency; headless Mac virtual primary displays automatically fall back to SDR with a notice banner.
- **In-Process Native 3-Lane Direct TLS 1.3**: Audio and video use mutual P-256 certificate authentication and LAN direct I/O inside native dynamic libraries on both ends — bypassing Electron's main thread. Three-lane priority scheduling (Control > Audio > Video) balances high-bitrate video throughput, audio stability, and low CPU overhead.
- **Windows presentation** caches the latest image on the GPU for static redraws after resizing or changing monitors. The HUD counts new frames successfully submitted to DXGI. Measuring monitor scanout requires a separate test.
- **Multi-Vendor Windows GPU Async Hardware Encoding, `UniVdd` Virtual Display & System Service Mode**: Built-in native async NVENC (NVIDIA), native async AMF (AMD, dynamically loading driver-provided `amfrt64.dll`), and async Media Foundation (Intel) encoding paths (all supporting 8-bit SDR and 10-bit HEVC Main10 HDR10) with zero extra SDKs or static dependencies. Built-in `UniVdd` (IDDCX 1.10) creates up to 4K 120Hz virtual primary displays on demand (with automatic HDR10 on Windows 11 24H2+), optionally turns off physical displays during sessions, and restores everything on disconnect. One-click switching between **System Service Mode** (`NT AUTHORITY\SYSTEM` zero-window security isolation with native UAC Secure Desktop support) and **Standard / Administrator Non-Service Mode** (pauses video and notifies the viewer on UAC prompts).
- **Dual-Mode Encoding Pipeline**: One-click switch in bottom-bar **Advanced Settings** between **2-Frame Pipeline · Max FPS** and **1-Frame Zero-Queue · Min Latency**.
- **Long-Session Hardware Keepalive & Live Diagnostics**: Automatically keeps hardware encoders in optimal state across extended sessions; press `Ctrl + Shift + S` on Windows or `⌘ + ⇧ + S` on Mac to inspect capture, encode, transport, decode, and render timings end-to-end, with automatic detection of macOS Wi-Fi off-channel AWDL jitter when not on Channel 149.

---

## Measured Performance & Comparisons

> [!NOTE]
> **Test Platform Notes**: All measured figures in this section come from live on-device tests on the specific platforms listed below. **They reflect performance on these hardware and LAN combinations only and do not constitute universal guarantees across all machines**; real-world frame rates and latency vary with hardware codec capabilities, resolution presets, and LAN conditions.
>
> | Test Direction | Host | Viewer | Display & Transport |
> | :--- | :--- | :--- | :--- |
> | **Mac → Windows (NVIDIA NVENC)** | Windows 11 (NVIDIA RTX 3080 Ti, Gigabit Ethernet) | MacBook Pro (Apple M5 Pro, 5 GHz Wi-Fi Ch 149 / 80 MHz) | Fullscreen Direct-to-Display · Direct TLS 1.3 |
> | **Mac → Windows (AMD AMF iGPU)** | Windows 11 (AMD Radeon(TM) Graphics, Ryzen 9 9950X iGPU · VCN 3.0, Gigabit Ethernet) | MacBook Pro (Apple M5 Pro, 5 GHz Wi-Fi 6) | `UniVdd` Virtual Primary Display · Direct TLS 1.3 |
> | **Mac → Mac** | Mac mini (Apple M4, Gigabit Ethernet, headless virtual primary display) | MacBook Pro (Apple M5 Pro, 5 GHz Wi-Fi Ch 149 / 80 MHz) | Fullscreen Direct-to-Display · Direct TLS 1.3 |
>
> Raw macOS sample CSVs and reproduction scripts are available in [End-to-End Latency Records](docs/mac-latency.md) and the [Same-Machine Comparison Report](docs/mac-comparison.md).

### Mac → Windows Benchmarks

![Mac → Windows Measured Performance Overview](docs/assets/perf-win.svg)

**NVIDIA Native Async NVENC** (Discrete GPU · Fullscreen Direct-to-Display)

| Preset | Display Mode | Steady-State FPS | Frame Drops | End-to-End Frame Age (Median / P95) |
| :--- | :--- | :---: | :---: | :---: |
| **2560 × 1600 · 120 FPS** | Virtual Primary (`UniVdd`) | **120.0 FPS** | `0.04%` over 100 s | **11.0 ms** / **13.4 ms** |
| **4K · 120 FPS** (`3840 × 2160`) | Native Primary HDR / Virtual Primary (`UniVdd`) | **120.0 FPS** | **0 drops** | **15.0–15.1 ms** / **18.5–18.9 ms** |
| **4K · 60 FPS** (`3840 × 2160`) | Virtual Primary (`UniVdd`) | **60.0 FPS** | **0 drops** | **16.9 ms** / **20.7 ms** |

**AMD Native Async AMF** (Integrated GPU · 2-Frame Pipeline)

| Preset | Display Mode | Steady-State FPS | Frame Drops | Encode Time `encodeMs` | Capture → Decode / Encoder Throughput |
| :--- | :--- | :---: | :---: | :---: | :---: |
| **1920 × 1080 · 120 FPS** | Virtual Primary (`UniVdd`) | **120.0 FPS** | **0 drops** | **4.5–4.8 ms** | Capture → Decode **~10 ms** |
| **2560 × 1600 · 120 FPS** | Virtual Primary (`UniVdd`) | **120.0 FPS** | **0 drops** | **8.2–8.4 ms** | Capture → Decode **~13.5 ms** |
| **4K · 60 FPS** (`3840 × 2160`) | Standalone Encoder Benchmark | — | — | **11.5 ms** | 2-slot throughput ceiling **96.5 FPS** |

> Note: AMD iGPU numbers were measured on the `AMD Radeon(TM) Graphics (Ryzen 9 9950X iGPU, VCN 3.0)` platform listed above. `1080p 120Hz` and `2560 × 1600 120Hz` are real MacBook Pro → Windows LAN streaming measurements (host CPU usage `4.2–6.9%`); `4K 60Hz` is a standalone hardware encoder benchmark.

### Mac → Windows Comparison

![Mac → Windows LAN End-to-End Latency Comparison](docs/assets/perf-win-competitor.svg)

> [!IMPORTANT]
> **Comparison Scope**: In the chart above, **Uni Remote** results are live on-device measurements in Fullscreen Direct-to-Display on the test platform listed above. End-to-end latency ranges for **Sunshine + Moonlight, Parsec, Microsoft RDP, and RustDesk** represent typical reference ranges for a macOS client connecting to a Windows host over LAN (not same-machine head-to-head A/B measurements); actual figures vary with each tool's encoder parameters, VSync settings, and wireless environment.

| Dimension | **Uni Remote** | Sunshine + Moonlight | Parsec | RustDesk | Microsoft RDP |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **LAN 4K / High-Refresh E2E Latency** | **11.0 ms** (1600p120)<br>**15.0–15.1 ms** (4K120 measured) | ~18–25 ms (ref.) | ~25–35 ms (ref.) | ~40–70 ms (ref.) | ~35–60 ms (ref.) |
| **4K 120Hz High-Refresh Capability** | **Full 120 FPS** (Fullscreen Direct-to-Display) | Supported (manual tuning) | Supported (paid tier for high specs) | Geared toward 60 FPS office use | Up to 60 FPS (30 default) |
| **Zero-Copy Virtual Display & Physical Off** | **Built-in `UniVdd`**, auto physical display off & restore | Requires 3rd-party VDD & scripts | Virtual display requires Warp / Teams | Requires separate virtual display setup | Session-exclusive desktop |
| **LAN Discovery & Zero-Config Setup** | **Out of the box**, LAN auto-discovery + 8-digit code | Separate server & client setup | Requires cloud account sign-in | Direct LAN IP supported | Requires Windows Pro + RDP setup |
| **Transport & Security** | **Pure native HEVC + Direct TLS 1.3** | Local stream (paired certs) | Cloud signaling + P2P encryption | Self-hosted relay or direct LAN | OS credentials + TLS |

### Mac → Mac Benchmarks

![Mac → Mac Measured Performance Overview](docs/assets/perf-overview.svg)

| Preset | Steady-State FPS | Encode Time `encodeMs` | Metal Render `renderMs` | E2E Frame Age `frameAgeMs` (Median / P95) | CPU Usage (Host / Viewer) |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **4K 60 FPS** (`3840 × 2160`, Direct-to-Display) | **60.0 FPS** (0 drops over 75 s) | 11.4–12.0 ms | **3.6 ms** (min 2.6 ms) | **20.8–22.6 ms** / **24.7 ms** | **10.8% / 15.1%** |
| **Near-4K 120 FPS** (`3520 × 1980`, Direct-to-Display) | **120.0 FPS** (full-rate, 0 drops) | **8.5 ms** | **2.6 ms** (min 2.2 ms) | **~23 ms** full-rate direct out (see [docs/mac-comparison.md](docs/mac-comparison.md)) | — |
| **4K 120 FPS · 2-Frame Pipeline** (`3840 × 2160`, Max FPS) | **106.0–107.0 FPS** | 15.8–17.9 ms | **3.6–3.8 ms** (min 2.5 ms) | **30.3–31.2 ms** | 17.0% / 19.3% |
| **4K 120 FPS · 1-Frame Zero-Queue** (`3840 × 2160`, Min Latency) | 78.4–79.9 FPS (active AWDL; ~98–99 FPS on clean Wi-Fi) | **11.1 ms** | **3.6–3.9 ms** (min 2.5 ms) | **25.2 ms** (~21–22 ms on clean Wi-Fi) | **15.7% / 17.3%** |

### Mac → Mac Same-Machine Comparison (Sunshine / Moonlight Qt)

![Mac → Mac Latency Comparison vs. Sunshine / Moonlight](docs/assets/perf-competitor.svg)

> [!IMPORTANT]
> **Comparison Scope**: The table below reports **same-machine encode/Metal presentation component benchmarks and same-transport drop-in comparisons** using unmodified upstream code (Sunshine [`vt_encoder.mm`](https://github.com/LizardByte/Sunshine/blob/63ef8c9f4de307356b39a5df3fe466fffc7e6d31/src/platform/macos/vt_encoder.mm) and Moonlight Qt [`vt_metal.mm`](https://github.com/moonlight-stream/moonlight-qt/blob/552bc3b59a2c9afd863a13d564da19d5f2827192/app/streaming/video/ffmpeg-renderers/vt_metal.mm)), run interleaved on identical input sources, the same TLS link, and the same test hardware. This comparison **excludes** each upstream project's full networking, pairing, and audio stacks and is not a full end-to-end product evaluation. See [docs/mac-comparison.md](docs/mac-comparison.md).

| Benchmark Item | Test Condition | Uni Remote | Sunshine / Moonlight Qt | Measured Delta |
| :--- | :--- | :---: | :---: | :---: |
| **Metal Presentation P50 Latency** | 4K60 windowed (`2304 × 1296`, VSync off) | **8.54 ms** (P95 19.94) | 20.95 ms (P95 21.33) | **-59%** |
| **Metal Presentation P50 Latency** | 4K120 windowed (`1280 × 720`, VSync off) | **6.09 ms** (P95 13.31) | 17.36 ms (P95 24.01) | **-65%** |
| **Metal Presentation P50 Latency** | 4K120 windowed (`1280 × 720`, VSync on) | **23.32 ms** (P95 24.00) | 41.61 ms (P95 42.46) | **-44%** |
| **Metal Fullscreen Direct Latency** | 4K120 fullscreen (`3024 × 1898`, Direct-to-Display) | **3.59 ms** (min 2.53) | — (baseline uses window compositor) | Direct scanout |
| **HEVC Encode P50 Latency** | 4K120 high-motion 100 Mbps | **17.93 ms** (2-frame)<br>**11.06 ms** (1-frame) | 25.00 ms (Sunshine) | **-28%** (2-frame)<br>**-56%** (1-frame) |
| **Dual-Mac Same-Link 1600p120** | Native animation window · same TLS link | **110.2 FPS** / P95 **30.1 ms** | 95.0 FPS / P95 48.9 ms | FPS **+16%** / P95 **-38%** |
| **Dual-Mac Same-Link 1980p120** | High-motion synthetic · 16 balanced interleaved runs | **118.65 FPS** / **103** drops | 116.12 FPS / 313 drops | FPS **+2.5 FPS** / Drops **-67%** |
| **Dual-Mac Same-Link 4K60 / 4K120** | 4K60 native window · 4K120 high-motion synthetic | 4K60: **60.00 FPS** (P95 39.76 ms)<br>4K120: 102.68 FPS (P50 **37.72 ms**) | 4K60: 59.98 FPS (P95 38.47 ms)<br>4K120: 102.70 FPS (P50 40.24 ms) | 4K60 tied full-rate<br>4K120 slightly lower P50 |

> Note: In `1440p60/120` and `4K60` standalone encode comparisons, Uni Remote and Sunshine matched closely in frame rate, encode latency, and luma PSNR (e.g., at `4K60`, both reached `59.9 FPS`, `10.5 ms`, and `34.07 dB`). In matched large-window VSync-off presentation comparisons, P50 latency was similar (`7.10–8.01 ms` vs. `7.36–8.17 ms`), while Uni Remote sustained `120.00 FPS` with `0` unpresented frames at 120 FPS (Moonlight: `117.4–117.9 FPS`, `45–49` unpresented frames).

---

## 3-Minute Quick Start

### System Requirements

- **macOS (Viewer / Host)**: **Apple Silicon Mac (macOS 14+; macOS 15+ for physical HDR display HDR10 hosting)** using an end-to-end native Metal zero-copy video pipeline.
- **Windows (Host)**: **Windows 10 / 11 (64-bit x64; Windows 11 24H2+ for automatic HDR10 on `UniVdd` IDDCX 1.10 virtual primary displays)**, supporting **NVIDIA (native async NVENC) · AMD (native async AMF, dynamically loading driver-provided `amfrt64.dll`) · Intel (async Media Foundation hardware encoding)** with zero extra SDKs or static dependencies.
- **Windows viewers** require Windows 10 / 11 x64, D3D11 and HEVC decoding. The viewer prefers a D3D11-capable Media Foundation decoder. On NVIDIA hardware it can also use the driver’s NVDEC interface. Check your graphics driver and HEVC Video Extensions if decoding fails.

### Connecting from Windows

1. Open `Uni Remote.exe` in your Windows desktop session and select a device or enter its address. You can leave local Host Access off. Viewing requires no elevation, system service or local virtual display driver. Desktop connections require native Direct TLS on the host.
2. Physical key positions are preserved by default. Win maps to Command on Mac. Enable **Swap Ctrl and Win keys** under **Advanced Settings** to send Command with Ctrl and Control with Win. Windows may handle reserved shortcuts locally.
3. If this PC already runs the system service, update and restart it or switch to user mode. The logged-in app owns the viewer. The service reserves the connection slot for one session in either direction and keeps your sharing preference on disconnect. New viewer approvals saved in service mode apply only to outbound connections.
4. For HDR10, move the window to an HDR-enabled monitor before connecting. Start with 1080p at 60 FPS in SDR and adjust for your hardware. See [Windows viewer checks](scripts/win-viewer/README.md) for testing details.

**Unlocking a remembered Mac** requires a Mac running macOS 15.2 or later. Pair while the Mac is unlocked, verify the code and choose to remember each other on both devices. Leave the Mac user signed in with Host Access enabled. When the Mac is locked, connect from macOS or Windows and select **View System Login**. Verify the Mac login screen, choose **Login Screen Visible — Enable Input**, then type the password in the system password field. If you lose the picture, stop typing and reconnect. The lock screen includes the system wallpaper when Uni Remote can verify it. Two Macs running 0.8.4 or later can negotiate a switch to the desktop over the same control connection.

**Remote sign-in after restart or logout** is off by default in 0.9.0. Desktop control and lock screen access work without the sign-in service. To opt in, run the signed host from `/Applications/Uni Remote.app`, allow remote control, and check Screen Recording and Accessibility for Uni Remote. In **Trust & Startup**, enable **Launch at Login** and **Remote Sign-In After Restart or Logout**. Approve the change as an administrator in Installer, close Installer, then authorize individual paired devices. Switching it off revokes sign-in access and keeps your pairings. The viewer reconnects to the desktop after sign-in. Pre-boot FileVault disk unlock is outside its reach. See the [setup and migration guide](scripts/mac-first-login/README.md).

The Mac [checks its displays](docs/mac-unattended.md) at connection and again after unlock. When both peers support display recovery, a layout change pauses input, releases the old stream and reopens the selected desktop mode after the new layout settles.

- **Physical Primary** shares the existing physical primary, including a MacBook’s built-in panel. Select Virtual Primary if no physical screen is attached.
- **Virtual Primary** adds a temporary extended display alongside a physical primary and preserves the original layout. Only the extension is streamed after unlock. On a headless Mac it creates a virtual primary. Temporary displays are released on disconnect. Both displays share one user session, applications, pointer and keyboard focus.
- **Sleeping secondary displays** leave an active primary available for sharing. Virtual Primary tries an extension first. Uni Remote asks before requesting a physical wake. Registering a display in macOS can itself wake an attached TV.

### Windows Host Notes

**Windows lock screen access** requires System Service Mode. Mutually remembered Mac and Windows viewers can request the lock screen of a signed-in console user. Verify the Windows sign-in screen before enabling input. Windows authenticates the user. Uni Remote then reconnects with the requested desktop settings. This flow requires an existing console session.

> [!IMPORTANT]
> **Windows hosts support two operating modes: System Service Mode (recommended, full UAC support) and Standard / Administrator Mode**
>
> - **System Service Mode (Recommended — Full UAC Secure Desktop Support)**: Open top-bar **Trust & Service** on Windows and click **Switch to System Service Mode** (requiring one-time administrator approval). Uni Remote runs via an `NT AUTHORITY\SYSTEM` background service with zero-window security isolation and **automatically inherits existing paired devices**. This mode natively supports remote viewing and clicking of **UAC Secure Desktop prompts**, Task Manager, Device Manager, elevated terminals, and installers — and can be switched back to standard mode or uninstalled in one click anytime.
> - **Standard / Administrator Mode (Non-Service, Optional)**: Works without installing a Windows service, with an upfront home-screen notice that UAC is unsupported. To interact with elevated windows such as Task Manager or Administrator terminals, right-click `Uni Remote.exe` and select **Run as administrator** (or enable permanently under **Properties → Compatibility**) to bypass Windows UIPI restrictions. When a **UAC Secure Desktop prompt** appears, OS session isolation prevents remote viewing/clicking; the host pauses video automatically and shows a real-time banner on the viewer, resuming cleanly once the UAC prompt is dismissed locally on Windows.

- **Independent Virtual Primary Display (`UniVdd`)**: Run the virtual display driver installer script once in an elevated PowerShell on Windows (`scripts\install-win-vdd.ps1 install`). Then select **Virtual Primary** in the viewer's bottom bar to switch automatically to a zero-copy virtual primary display at your target resolution and refresh rate (up to `4K 120Hz`, with automatic virtual HDR primary on Windows 11 24H2+ + IDDCX 1.10 when HDR10 is enabled), restoring the original display layout on disconnect.
- **Turn Off Physical Displays When Using Virtual Primary**: **Disable Physical Displays in Virtual Primary Mode** (Windows hosts only) is checked by default under bottom-bar **Advanced Settings**. When enabled, connecting in Virtual Primary mode temporarily disables physical monitors on Windows and restores them automatically upon disconnect — keeping your screen private and preventing windows from drifting across monitors.

### First-Time Connection

1. **Prepare the Host & Enable Incoming Access**
   - **Mac Host**: Open Uni Remote, click **Permissions** (shown with a pending count when incomplete) in the top bar, and grant **Screen Recording**, **Accessibility**, and **Local Network** in System Settings. Fully quit and relaunch after granting, then enable the **Host Access** toggle in the top bar.
   - **Windows Host**: Open Uni Remote, allow Private Network access on the initial firewall prompt, and enable the **Host Access** toggle in the top bar. For remote UAC Secure Desktop control, switch to **System Service Mode** in top-bar **Trust & Service**; if staying in Standard / Administrator Mode, running as Administrator is recommended for controlling elevated windows.
   > You can leave Host Access off on a viewer. A Mac viewer does not need Screen Recording or Accessibility permissions.

2. **Discover or Direct-Connect from the Viewer**
   - Open Uni Remote on Windows or Mac on the same LAN. Nearby Mac and Windows hosts appear automatically under **LAN Devices** — click **Connect**.
   - Or click the LAN IP displayed in the host's top bar to copy it, paste it into the viewer's top address bar, and press Enter.

3. **Mutual 8-Digit Pairing Verification**
   - On first connection, both devices display the same 8-digit verification code; confirm they match to continue.
   - Check **Remember this device** on both ends for automatic confirmation-free reconnects next time. Manage trusted devices anytime in top-bar **Trust & Startup** (or **Trust & Service** on Windows).

4. **Configure Stream Preset & Enter Fullscreen**
   - Select resolution and frame rate in bottom-bar **Stream Spec**, and switch between **Native Primary** and **Virtual Primary** as needed. Open bottom-bar **Advanced Settings** to configure **Latest-Frame Policy**, **Local Cursor**, **Encoding Pipeline**, **Disable Physical Displays in Virtual Primary Mode** (Windows only), **Sync Audio** (enabled by default), and **HDR10 High Dynamic Range** (disabled by default).
   - The viewer remembers the selected tier when you move between monitors. Choose **Virtual Primary** for an exact size match. A physical desktop keeps its own aspect ratio. Alongside native resolution matching, you can choose a standard preset (`1920 × 1080`, `2560 × 1600`, `3520 × 1980`, or `3840 × 2160`). All options support target rates of `30 / 60 / 120 FPS`.
   - Switch interface language (**Follow System / English / Simplified Chinese**) and appearance themes (**Follow System / Dark / Light**) anytime in the top-right bar.
   - Toggle mute or fullscreen from the toolbar. Move the pointer to the top edge to reveal the floating bar. Press `Ctrl + Shift + S` on Windows or `⌘ + ⇧ + S` on Mac to toggle the performance HUD.

---

## Presets & Wi-Fi Tuning

### Recommended Presets

| Use Case | Recommended Settings | Notes |
| :--- | :--- | :--- |
| **Mac → Windows 4K High-Refresh / Gaming & Daily Use** | `3840 × 2160` · `120 FPS` (or `2560 × 1600` · `120 FPS`) | Discrete GPUs sustain full 4K 120 FPS on both native HDR and `UniVdd` virtual primary; for iGPUs, `1080p / 2560 × 1600 · 120 FPS` or `4K · 60 FPS` is recommended |
| **Mac → Mac Coding / Crisp 4K Text** | `3840 × 2160` · `60 FPS` | Razor-sharp text for code and high-DPI documents with balanced load and bandwidth |
| **Mac → Mac Near-4K 120Hz High-Refresh** | `3520 × 1980` · `120 FPS` | Preserves ~84% of 4K pixel area while significantly reducing high-refresh encode load for silky scrolling and dragging |
| **Ultra-Responsive Minimum Latency** | Bottom-bar **Advanced Settings → 1-Frame Zero-Queue · Min Latency** + **Local Cursor** | Eliminates encoder queueing delay for the most direct cursor and frame response |
| **HDR10 High Dynamic Range** | Bottom-bar **Advanced Settings → HDR10 High Dynamic Range** + Fullscreen Direct-to-Display | SDR by default; 10-bit hardware direct output on Windows physical HDR, Win11 24H2+ `UniVdd` virtual primary, and macOS 15+ physical HDR; headless Mac virtual primary auto-falls back to SDR with a notice |
| **Headless / Dedicated Screen** | Switch bottom bar to **Virtual Primary** (**Physical Off** enabled by default on Windows) | Automatically creates a matching virtual primary display and restores original displays on disconnect |

### Wi-Fi Anti-Stutter Tip (Fixed 5 GHz Channel 149 / 80 MHz)

When a viewer MacBook connects over 5 GHz Wi-Fi, periodic brief stutters or dropped frames every 1–1.5 seconds are typically caused by macOS Continuity services (AirDrop, AirPlay Receiver, Handoff, etc.) switching off-channel to scan the **AWDL social channel** — simply disabling AirDrop in System Settings is often not enough to stop off-channel scans.

- **Recommended Router Setting**: Fix your **5 GHz Wi-Fi channel to `149` with `80 MHz` width** (North America / Mainland China; Channel `44` in Europe) so normal Wi-Fi traffic and AWDL share the same channel, eliminating off-channel switching jitter.
- **Test Platform Reference** (4K 60Hz, Ch 149 / 80 MHz): Fullscreen end-to-end frame age P95 dropped to `24.7 ms` (vs. `86.7 ms` windowed on Ch 36), peak `videoRttMaxMs` was `10.1 ms`, with 0 dropped frames over 75 continuous seconds (raw samples: [mac-awdl-airdrop-on.csv](docs/mac-awdl-airdrop-on.csv) and [mac-awdl-ch149-80mhz.csv](docs/mac-awdl-ch149-80mhz.csv)).

---

## Additional Features

- **Lock-screen unlock** can keep one video stream on two Macs running 0.8.5 or later. This works with a headless independent display or an active SDR primary display. Capture starts at the selected quality, targeting up to 4K at 120 FPS. The viewer holds the last frame until it displays the desktop, then resumes input. Audio, HDR and performance recording stay off during sign-in. First sign-in, older versions, cross-platform sessions and display switches use a separate preview capped at 1080p and 30 FPS. You can disconnect throughout the transition.
- **Bilingual UI (Follow System / English / Simplified Chinese)**: Switch the interface, native menus, and live performance HUD on the fly from the top-right bar alongside the theme switcher.
- **Tri-State Appearance Theme**: Switch between **Follow System / Dark / Light** in the top-right bar, synced with native window appearance.
- **Live Performance HUD & Offline Reports**: Press `Ctrl + Shift + S` on Windows or `⌘ + ⇧ + S` on Mac to view frame rate, per-stage timings, Wi-Fi diagnostics, network RTT, and audio buffer metrics; export sanitized CSV logs (performance metrics only — no video frames, IPs, device identities, or input events) and inspect them in the offline report view.
- **Pure LAN Encrypted Transport**: Per-device certificates are generated locally; pairing, control, audio, and video are all encrypted over TLS 1.3 with no accounts or cloud services.

---

## Current Scope & FAQ

- **Current scope** covers LAN audio, video, keyboard and mouse control. Clipboard sync, file transfer, Wake-on-LAN, FileVault pre-boot unlock and WAN traversal are outside the current scope.
- **Video pauses on Windows UAC prompts, or cannot click Task Manager / installers**:
  - **Recommended (Full UAC Secure Desktop Support)**: Open top-bar **Trust & Service** on the Windows host and switch in one click to **System Service Mode** (`NT AUTHORITY\SYSTEM` background service with zero-window security isolation, automatically inheriting existing paired devices) to natively view and control UAC Secure Desktop prompts and all elevated windows.
  - **Non-Service Mode (Standard / Administrator Mode)**: If you prefer not to install the system service, run `Uni Remote.exe` as Administrator to prevent Windows UIPI from blocking input to Task Manager, Administrator terminals, Device Manager, and installers. On **UAC Secure Desktop** prompts, video pauses automatically with a real-time viewer banner and resumes cleanly once the prompt is closed locally on Windows.
- **Notice says HDR10 automatically fell back to SDR**: When connecting to a headless Mac virtual primary display (viewer shows *"macOS Virtual Primary does not support HDR; automatically fell back to SDR"*) or when the host display mode does not support/enable HDR10, the session connects stably in SDR with an informational banner and unaffected control.
- **Nearby devices are not discovered**: Verify both machines are on the same LAN subnet (disable router AP isolation / guest isolation). On macOS, allow **Uni Remote** under **System Settings → Privacy & Security → Local Network**; on Windows, allow Private Network access in Windows Firewall.
- **macOS permissions granted, but screen capture or input still fails**: If macOS invalidates TCC permissions after an in-place app upgrade, remove the old Uni Remote entry in System Privacy Settings, add it again, and fully quit and relaunch the app.
- **LAN Ports**: Uses only `UDP 49762` (device discovery) and `TCP 49762` (encrypted control and native direct A/V) on your local network — no router port forwarding required.

---

## Building from Source & Technical Docs

### macOS (Viewer / Host)

Requires an Apple Silicon Mac, Xcode Command Line Tools, and Node.js `>= 22.16`:

```sh
npm ci                    # Install dependencies
npm run build:mac         # Build macOS native video and display-control components
npm test                  # Run unit tests
npm run check             # Validate script syntax and OpenSpec specifications
npm start                 # Launch development build
npm run package -- --mac  # Package macOS .app and distribution archive
```

### Windows (Native Viewer, Host and Optional `UniVdd` Driver)

Requires Windows 10 / 11 (x64), Visual Studio 2022 (C++ Desktop workload), CMake, WDK (when building the virtual display driver), and Node.js `>= 22.16`:

```powershell
npm ci                                             # Install dependencies
cmake -S native/win -B work/build-win -A x64       # Configure viewer, host and system service (requires BORINGSSL_ROOT)
cmake --build work/build-win --config Release      # Build UniVideo.dll and UniRemoteService.exe

# Optional host components for virtual displays and the system service
.\scripts\build-win-vdd.ps1                        # Build UniVdd (IDDCX 1.10) virtual display driver
.\scripts\install-win-vdd.ps1 install              # Install UniVdd driver (elevated PowerShell)
.\scripts\install-win-service.ps1 install -Start   # (Optional) Install & start system service (elevated PowerShell)
```

The Release build stages the shared viewer and host DLL and service executable under `work/native`. For a dual-platform release, copy both files from the same revision to the Mac’s `work/native` and run `npm run package -- --sign-development`. Missing or invalid Windows components stop the build.

Closing the management window during a service session requests disconnection and keeps the controls available. Quitting the idle window leaves the service listening if remote control is enabled. To prevent new connections, turn off remote control. Switching back to user mode sets the service to manual startup.

### Technical Docs

- [End-to-End Latency Records](docs/mac-latency.md)
- [Same-Machine Comparison vs. Sunshine / Moonlight](docs/mac-comparison.md)
- [Headless Virtual Primary Display & Remote Login Architecture](docs/mac-unattended.md) · [Lock-Screen Login Notes](docs/mac-login-architecture.md)
- [Packaging, Apple Development Signing & Dual-Mac Verification](docs/packaging.md)
- [Native Hardware Codec Benchmarks & Reproduction Scripts](scripts/mac-perf/README.md)
