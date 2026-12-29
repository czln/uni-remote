# Uni Remote

[English](README.md) · **简体中文**

**专为局域网打造的超低延迟原生远程桌面。**

在同一局域网内，Windows 和 Mac 都可以作为主控端或被控端。支持最高 4K、120 FPS 的 HEVC 视频、系统声音和键鼠控制，无需账号和云端中转。

| 平台方向 | 支持状态 | 说明 |
| :--- | :---: | :--- |
| **macOS ⇄ macOS** | **支持** | Apple Silicon Mac（macOS 14+），双向主控 / 被控 |
| **macOS → Windows** | **支持** | Apple Silicon Mac 主控连接 Windows 10 / 11（x64）原生被控端 |
| **Windows → Windows** | **0.8.0 主控预览** | Windows 10 / 11 x64，使用 D3D11 显示远程桌面 |
| **Windows → macOS** | **0.8.0 主控预览** | 支持已解锁的 Mac 桌面，可选交换 Ctrl 与 Win 键 |

---

## 为什么选择 Uni Remote？

- **全链路原生零拷贝硬件加速**：
  - **macOS**：`ScreenCaptureKit → VideoToolbox HEVC（8-bit / 10-bit HDR10）→ Direct TLS 1.3 → Metal Direct-to-Display`
  - **Windows 被控端**：`DXGI Desktop Duplication → D3D11 GPU 色彩转换（SDR 自动色调映射 / HDR10 10-bit P010 直通）→ 异步 HEVC 硬件编码 → Direct TLS 1.3`，支持 **NVIDIA（原生异步 NVENC）· AMD（原生异步 AMF，动态加载驱动自带 `amfrt64.dll`）· Intel（异步 Media Foundation 硬编）**，零额外 SDK 或静态依赖。
  - **Windows 主控端**使用 `Direct TLS 1.3 → HEVC 解码（Media Foundation 或 NVDEC）→ D3D11 / DXGI`，支持 SDR、HDR10、跨屏色调映射和 WASAPI 音频输出。
  - 画面像素全程在原生媒体与图形管线流转，不经过 JavaScript、浏览器视频或 Canvas。
- **可选端到端 HDR10 串流（默认 SDR）**：底栏 **「高级设置」** 提供 **「HDR10 高动态范围」** 开关（默认关闭）；支持 Windows 物理 HDR 屏、Windows 11 24H2+ `UniVdd`（IDDCX 1.10）独立主屏自动 HDR10（NVENC / AMF / MF 10-bit HEVC Main10）以及 macOS 15+ 物理 HDR 屏被控；MacBook Pro XDR 端采用 Metal `RGBA16Float` 线性全屏硬件直出（保留 4K 120Hz 满帧与低延迟，性能 HUD 自动按 203 nits 映射）；无屏 Mac 独立主屏开启 HDR 时自动回退 SDR 并弹出提示。
- **系统声音**随视频同步传输。Mac 使用 ScreenCaptureKit 采集、CoreAudio 播放，Windows 使用 WASAPI 环回采集与播放。音频为 48 kHz、16 位立体声 PCM，每包 10 ms。默认开启「同步传输声音」，会话内可以静音或调节音量。
- **最高 4K 120Hz 满帧与多档位规格**：内置 `1080p`、`2560 × 1600`、`3024 × 1964`、近 4K（`3520 × 1980`）与 `4K`（`3840 × 2160`）分辨率，支持 `30 / 60 / 120 FPS` 目标帧率，按设备编解码能力与局域网条件输出。
- **真全屏硬件直出与无移位悬浮顶栏**：macOS 主控进入原生全屏后绕过系统窗口合成直接扫描输出物理像素；单在途呈现闸门消除 4K 120Hz 2 帧微突发丢弃，实时性能 HUD 在同一 Metal 渲染通道内直接合成。鼠标移至屏顶唤出导航栏或提示横幅时，顶栏悬浮覆盖于画面上方，远端画面原地不动、零布局下移，收起后立即恢复无遮罩全屏硬件直出。
- **独立主屏与 Windows 关闭物理屏**：无需 HDMI 欺骗器，支持在无屏 Mac 与 Windows 被控端（内置零拷贝 `UniVdd` IDDCX 1.10 虚拟显示器驱动）自动创建匹配目标分辨率与刷新率的独立主屏，断开自动还原；Windows 被控端还支持连接时**自动关闭物理显示器**，断开后自动恢复。
- **Windows 系统服务模式（完整支持 UAC 安全桌面）与非服务模式**：Windows 端在 **「信任与服务」** 内可一键切换 **系统服务模式**（`NT AUTHORITY\SYSTEM` 后台服务 + 零窗口安全隔离，原生支持远程查看/点击 UAC 安全桌面与高权限窗口，自动继承既有配对设备）与 **普通/管理员模式**（保留非服务模式，事前提示不支持 UAC，遇到 UAC 安全桌面时自动暂停画面并在主控端实时弹出横幅提示，关闭后无损恢复）。
- **可切换编码流水**：底栏 **「高级设置」** 支持按需切换 **「2 帧流水 · 追帧率」**（高动态流畅优先）与 **「1 帧零排队 · 追延迟」**（低延迟跟手优先）。
- **零配置局域网安全直连、双语界面与三态主题**：局域网自动发现附近设备、8 位验证码双向配对、全链路 TLS 1.3 加密；顶栏右上角内置 **双语界面（跟随系统 / English / 简体中文）** 切换与 **跟随系统 / 深色 / 浅色** 三态外观主题。

---

## 核心架构与特点

| 平台 | 被控端采集与编码 | 主控端解码与显示 | 声音输出 |
| --- | --- | --- | --- |
| Windows x64 | DXGI、D3D11、NVENC / AMF / Media Foundation | Media Foundation 或 NVDEC、D3D11 / DXGI | WASAPI |
| Apple Silicon Mac | ScreenCaptureKit、VideoToolbox | VideoToolbox、Metal | CoreAudio |

- **全屏 Direct-to-Display 独占输出、无移位悬浮顶栏与单在途呈现闸门**：进入 macOS 原生全屏后绕过 WindowServer 二次合成；鼠标移至屏顶唤出导航栏或提示横幅时悬浮覆盖于画面上方、远端画面原地不动且零布局下移，收起后立即恢复无遮罩全屏硬件直出；单在途呈现闸门避免 4K 120Hz 下的 2 帧微突发丢弃，实时性能 HUD 在同一 Metal 通道直接合成（HDR 模式下按 203 nits 自动映射），不退回窗口合成。
- **可选端到端 HDR10 10-bit 管线**：默认 SDR；开启 **「HDR10 高动态范围」** 后，Windows 物理 HDR 屏、Windows 11 24H2+ `UniVdd`（IDDCX 1.10）独立主屏与 macOS 15+ 物理 HDR 屏启用 10-bit HEVC Main10 硬件编码，MacBook Pro XDR 端通过 Metal `RGBA16Float` 线性全屏硬件直出，保留 4K 120Hz 满帧与低延迟；无屏 Mac 独立主屏自动回退 SDR 并弹出提示。
- **进程内原生三车道 TLS 1.3 直连**：音视频在两端原生动态库中完成 P-256 双向证书认证加密与局域网直连收发，不经过 Electron 主线程中继；三车道发送调度（控制 > 音频 > 视频）兼顾高码率视频吞吐、音频稳定与低 CPU 占用。
- **Windows 画面呈现**采用 GPU 纹理缓存，画面静止时缩放窗口或换屏可直接重绘。性能面板的呈现帧率统计 DXGI 成功提交的新帧，无法代表显示器实际刷新率。
- **Windows 多厂商 GPU 异步硬编、`UniVdd` 独立主屏与系统服务模式**：内置 NVIDIA 原生异步 NVENC、AMD 原生异步 AMF（动态加载驱动自带 `amfrt64.dll`）与 Intel 异步 Media Foundation 硬件编码路径（均支持 8-bit SDR 与 10-bit HEVC Main10 HDR10），零额外 SDK 或静态依赖；内置 `UniVdd`（IDDCX 1.10）虚拟显示器可按需创建最高 4K 120Hz（Windows 11 24H2+ 自动 HDR10）独立主屏并临时关闭物理屏、断开自动恢复；支持一键切换 **系统服务模式**（`NT AUTHORITY\SYSTEM` 零窗口安全隔离，原生支持 UAC 安全桌面）与 **普通/管理员非服务模式**（遇 UAC 暂停画面并实时横幅提示）。
- **双模式编码流水**：在底栏 **「高级设置」** 中一键切换 **2 帧流水 · 追帧率** 或 **1 帧零排队 · 追延迟**。
- **长会话硬件保活与实时诊断**：长时会话自动维持硬件编码器最佳状态；按 `Ctrl + Shift + S`（Windows）或 `⌘ + ⇧ + S`（Mac） 查看采集、编码、传输、解码与呈现全链路耗时，并自动识别非 149 信道引起的 macOS Wi-Fi 切频抖动。

---

## 实测性能与竞品对比

> [!NOTE]
> **测试平台说明**：本节实测数据均来自以下特定测试平台的实机测量，**仅反映对应硬件与局域网组合下的表现，不构成对所有机型的通用承诺**；实际帧率与延迟会随硬件编解码能力、分辨率档位与局域网环境变化。
>
> | 实测方向 | 被控端（Host） | 主控端（Viewer） | 显示与传输 |
> | :--- | :--- | :--- | :--- |
> | **Mac → Windows（NVIDIA NVENC）** | Windows 11（NVIDIA RTX 3080 Ti，有线千兆） | MacBook Pro（Apple M5 Pro，5 GHz Wi-Fi 149 信道 / 80 MHz） | 全屏 Direct-to-Display · Direct TLS 1.3 |
> | **Mac → Windows（AMD AMF 核显）** | Windows 11（AMD Radeon(TM) Graphics，Ryzen 9 9950X 核显 · VCN 3.0，有线千兆） | MacBook Pro（Apple M5 Pro，5 GHz Wi-Fi 6） | `UniVdd` 独立主屏 · Direct TLS 1.3 |
> | **Mac → Mac** | Mac mini（Apple M4，有线千兆，无外接屏独立主屏） | MacBook Pro（Apple M5 Pro，5 GHz Wi-Fi 149 信道 / 80 MHz） | 全屏 Direct-to-Display · Direct TLS 1.3 |
>
> Mac 端原始采样 CSV 与复现脚本详见 [端到端延迟测试记录](docs/mac-latency.md) 与 [同机对照报告](docs/mac-comparison.md)。

### Mac → Windows 实测表现

![Mac → Windows 实测性能概览](docs/assets/perf-win.svg)

**NVIDIA 原生异步 NVENC**（独显平台 · 全屏 Direct-to-Display）

| 实测档位 | 显示模式 | 实测稳态帧率 | 丢帧表现 | 端到端帧龄（中位 / P95） |
| :--- | :--- | :---: | :---: | :---: |
| **2560 × 1600 · 120 FPS** | 独立主屏（`UniVdd`） | **120.0 FPS** | 100 s 丢帧率 `0.04%` | **11.0 ms** / **13.4 ms** |
| **4K · 120 FPS**（`3840 × 2160`） | 原主屏 HDR / 独立主屏（`UniVdd`） | **120.0 FPS** | **0 丢帧** | **15.0–15.1 ms** / **18.5–18.9 ms** |
| **4K · 60 FPS**（`3840 × 2160`） | 独立主屏（`UniVdd`） | **60.0 FPS** | **0 丢帧** | **16.9 ms** / **20.7 ms** |

**AMD 原生异步 AMF**（核显平台 · 2 帧流水）

| 实测档位 | 显示模式 | 实测稳态帧率 | 丢帧表现 | 编码耗时 `encodeMs` | 采集 → 解码 / 编码吞吐 |
| :--- | :--- | :---: | :---: | :---: | :---: |
| **1920 × 1080 · 120 FPS** | 独立主屏（`UniVdd`） | **120.0 FPS** | **0 丢帧** | **4.5–4.8 ms** | 采集→解码 **~10 ms** |
| **2560 × 1600 · 120 FPS** | 独立主屏（`UniVdd`） | **120.0 FPS** | **0 丢帧** | **8.2–8.4 ms** | 采集→解码 **~13.5 ms** |
| **4K · 60 FPS**（`3840 × 2160`） | 单编码器基准 | — | — | **11.5 ms** | 2-slot 吞吐上限 **96.5 FPS** |

> 注：AMD 核显实测来自上表 `AMD Radeon(TM) Graphics (Ryzen 9 9950X 核显, VCN 3.0)` 平台；`1080p 120Hz` 与 `2560×1600 120Hz` 为真实 MacBook Pro → Windows 局域网串流数据（主机 CPU 占用 `4.2–6.9%`），`4K 60Hz` 为独立硬件编码基准数据。

### Mac → Windows 竞品对比

![Mac → Windows 局域网端到端延迟对比](docs/assets/perf-win-competitor.svg)

> [!IMPORTANT]
> **对照说明**：上图中 **Uni Remote** 为上述测试平台全屏 Direct-to-Display 实机测量结果；**Sunshine + Moonlight、Parsec、Microsoft RDP 与 RustDesk** 的端到端延迟为 macOS 客户端连接 Windows 局域网时的典型参考区间（非本机同场 A/B 实测），实际数值受各软件编码参数、垂直同步设置与无线环境影响。

| 对比维度 | **Uni Remote** | Sunshine + Moonlight | Parsec | RustDesk | Microsoft RDP |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **局域网 4K / 高刷端到端延迟** | **11.0 ms**（1600p120）<br>**15.0–15.1 ms**（4K120 实测） | ~18–25 ms（参考） | ~25–35 ms（参考） | ~40–70 ms（参考） | ~35–60 ms（参考） |
| **4K 120Hz 高刷能力** | **满帧 120 FPS**（全屏硬件直出） | 支持（需手动调优） | 支持（高规格需付费） | 侧重 60 FPS 远程办公 | 最高 60 FPS（默认 30） |
| **零拷贝虚拟屏与关物理屏** | **内置 `UniVdd`**，支持关闭物理屏并自动恢复 | 需搭配第三方虚拟屏驱动与脚本 | 虚拟屏需 Warp / Teams 付费 | 需额外虚拟屏方案 | 会话级独占桌面 |
| **局域网发现与零配置** | **开箱即用**，局域网自动发现 + 8 位配对码 | 需分别配置服务端与客户端 | 需注册云账号并登录 | 局域网支持直连 IP | 需专业版系统开启 RDP |
| **传输链路与安全** | **纯原生 HEVC + Direct TLS 1.3** | 本地串流（配对证书） | 云端信令 + P2P 加密 | 自建中继或局域网直连 | 系统凭据 + TLS |

### Mac → Mac 实测表现

![Mac → Mac 实测性能概览](docs/assets/perf-overview.svg)

| 实测档位 | 实测稳态帧率 | 编码耗时 `encodeMs` | Metal 渲染 `renderMs` | 端到端帧龄 `frameAgeMs`（中位 / P95） | CPU 占用（被控 / 主控） |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **4K 60 FPS**（`3840 × 2160`，全屏直出） | **60.0 FPS**（连续 75 s 零丢帧） | 11.4–12.0 ms | **3.6 ms**（最低 2.6 ms） | **20.8–22.6 ms** / **24.7 ms** | **10.8% / 15.1%** |
| **近 4K 120 FPS**（`3520 × 1980`，全屏直出） | **120.0 FPS**（满帧零丢帧） | **8.5 ms** | **2.6 ms**（最低 2.2 ms） | 约 **~23 ms** 满帧直出（详见 [docs/mac-comparison.md](docs/mac-comparison.md)） | — |
| **4K 120 FPS · 2 帧流水**（`3840 × 2160`，追帧率） | **106.0–107.0 FPS** | 15.8–17.9 ms | **3.6–3.8 ms**（最低 2.5 ms） | **30.3–31.2 ms** | 17.0% / 19.3% |
| **4K 120 FPS · 1 帧零排队**（`3840 × 2160`，追延迟） | 78.4–79.9 FPS（AWDL 活跃期；干净无线约 ~98–99 FPS） | **11.1 ms** | **3.6–3.9 ms**（最低 2.5 ms） | **25.2 ms**（干净无线约 ~21–22 ms） | **15.7% / 17.3%** |

### Mac → Mac 同机对照（Sunshine / Moonlight Qt）

![Mac → Mac 与 Sunshine / Moonlight 同机延迟对照](docs/assets/perf-competitor.svg)

> [!IMPORTANT]
> **对照范围说明**：下表为**同机编解码与 Metal 呈现分项及同链路替换对照**，使用未修改的上游源码（Sunshine [`vt_encoder.mm`](https://github.com/LizardByte/Sunshine/blob/63ef8c9f4de307356b39a5df3fe466fffc7e6d31/src/platform/macos/vt_encoder.mm) 与 Moonlight Qt [`vt_metal.mm`](https://github.com/moonlight-stream/moonlight-qt/blob/552bc3b59a2c9afd863a13d564da19d5f2827192/app/streaming/video/ffmpeg-renderers/vt_metal.mm)），在相同输入源、相同 TLS 链路及相同测试硬件上交替运行。对照**不含**完整上游产品各自的网络传输、配对与音频协议，不代表完整端到端产品总评。详见 [docs/mac-comparison.md](docs/mac-comparison.md)。

| 对照项目 | 测试条件 | Uni Remote | Sunshine / Moonlight Qt | 实测差异 |
| :--- | :--- | :---: | :---: | :---: |
| **Metal 呈现 P50 延迟** | 4K60 窗口（`2304 × 1296`，垂直同步关） | **8.54 ms**（P95 19.94） | 20.95 ms（P95 21.33） | **-59%** |
| **Metal 呈现 P50 延迟** | 4K120 窗口（`1280 × 720`，垂直同步关） | **6.09 ms**（P95 13.31） | 17.36 ms（P95 24.01） | **-65%** |
| **Metal 呈现 P50 延迟** | 4K120 窗口（`1280 × 720`，垂直同步开） | **23.32 ms**（P95 24.00） | 41.61 ms（P95 42.46） | **-44%** |
| **Metal 全屏直出延迟** | 4K120 全屏（`3024 × 1898`，Direct-to-Display） | **3.59 ms**（最低 2.53） | —（对照组为窗口合成） | 硬件直出 |
| **HEVC 编码 P50 延迟** | 4K120 高动态 100 Mbps | **17.93 ms**（2 帧流水）<br>**11.06 ms**（1 帧零排队） | 25.00 ms（Sunshine） | **-28%**（2 帧）<br>**-56%**（1 帧） |
| **双机同链路 1600p120** | 自有动画窗口 · 相同 TLS 链路 | **110.2 FPS** / P95 **30.1 ms** | 95.0 FPS / P95 48.9 ms | 帧率 **+16%** / P95 **-38%** |
| **双机同链路 1980p120** | 高动态合成源 · 16 场平衡交叉 | **118.65 FPS** / 丢帧 **103** | 116.12 FPS / 丢帧 313 | 帧率 **+2.5 FPS** / 丢帧 **-67%** |
| **双机同链路 4K60 / 4K120** | 4K60 自有窗口 · 4K120 高动态合成 | 4K60: **60.00 FPS**（P95 39.76 ms）<br>4K120: 102.68 FPS（P50 **37.72 ms**） | 4K60: 59.98 FPS（P95 38.47 ms）<br>4K120: 102.70 FPS（P50 40.24 ms） | 4K60 持平满帧<br>4K120 P50 略低 |

> 补充：在 `1440p60/120` 与 `4K60` 编码分项对照中，Uni Remote 与 Sunshine 的帧率、耗时与亮度 PSNR 基本持平（如 `4K60` 同为 `59.9 FPS`、`10.5 ms`、`34.07 dB`）；在同尺寸大窗口无同步呈现对照中，两者 P50 接近（`7.10–8.01 ms` vs `7.36–8.17 ms`），Uni Remote 在 120 FPS 下保持 `120.00 FPS` 且 `0` 未呈现帧（Moonlight 为 `117.4–117.9 FPS`、`45–49` 帧未呈现）。

---

## 3 分钟快速上手

### 系统要求

- **macOS（主控 / 被控）**：**Apple Silicon Mac（macOS 14 及以上；macOS 15+ 支持物理 HDR 屏被控 HDR10）**，全程采用原生 Metal 零拷贝视频链路。
- **Windows（被控端）**：**Windows 10 / 11（64 位 x64；Windows 11 24H2+ 支持 `UniVdd` IDDCX 1.10 独立主屏自动 HDR10）**，支持 **NVIDIA（原生异步 NVENC）· AMD（原生异步 AMF，动态加载驱动自带 `amfrt64.dll`）· Intel（异步 Media Foundation 硬编）**，零额外 SDK 或静态依赖。
- **Windows 主控端**需要 Windows 10 / 11 x64、D3D11 和可用的 HEVC 解码器。优先使用支持 D3D11 的 Media Foundation 解码器。NVIDIA 显卡还可通过驱动使用 NVDEC。若无法解码，请检查显卡驱动和 HEVC 视频扩展。

### 从 Windows 发起控制

1. 在登录后的 Windows 桌面打开 `Uni Remote.exe`，选择局域网设备或输入地址。仅作为主控时可以关闭本机「被控」，无需管理员权限、系统服务或本机虚拟显示驱动。连接 Mac 前请先在 Mac 上解锁。主控要求对端支持原生 Direct TLS。
2. 默认按物理键位转发。控制 Mac 时，Win 对应 Command。可在「高级设置」打开「交换 Ctrl 与 Win 键」，用 Ctrl 发送 Command，用 Win 发送 Control。Windows 保留的系统组合键仍可能由本机处理。
3. 若本机已启用系统服务，请一并升级并重启服务，或先切到普通模式。服务只负责被控，主控会话由当前用户的应用运行。一次只允许一个方向的会话，断开后原有被控设置保持不变。服务模式下新记住的主控目标只用于向外连接。
4. 打开 HDR10 前，请将窗口移到已启用 HDR 的显示器。首次测试可先选择 1080p、60 FPS、SDR，再按解码能力调整。有关离屏验证和交互验收，请参阅[主控测试说明](scripts/win-viewer/README.md)。

### Windows 被控端使用说明

> [!IMPORTANT]
> **Windows 被控端提供两种运行模式：系统服务模式（推荐，支持 UAC）与普通/管理员模式**
>
> - **系统服务模式（推荐，完整支持 UAC 安全桌面）**：在 Windows 端顶栏打开 **「信任与服务」**，点击 **「切换为系统服务模式」**（需一次管理员授权），即由 `NT AUTHORITY\SYSTEM` 后台服务配合零窗口安全隔离运行，**自动继承既有配对设备**。该模式原生支持远程查看与点击 **UAC 安全桌面弹窗**、任务管理器、设备管理器、管理员终端及安装程序等高权限窗口，且随时可一键切回普通模式或卸载服务。
> - **普通/管理员模式（非系统服务，保留可选）**：无需安装系统服务即可使用，首页顶部会事前提示不支持 UAC。若需操作任务管理器、管理员终端等高权限窗口，请右键 `Uni Remote.exe` 选择 **「以管理员身份运行」**（或在 **属性 → 兼容性** 中永久勾选）以规避 Windows UIPI 拦截；遇到 **UAC 安全桌面弹窗**时，受系统会话隔离限制无法远程查看或点击，被控端会自动暂停画面并在主控端实时弹出横幅提示，在 Windows 本机关闭 UAC 弹窗后画面无损恢复。

- **独立主屏（`UniVdd` 虚拟显示器）**：在 Windows 端以管理员身份运行一次虚拟屏驱动安装脚本（`scripts\install-win-vdd.ps1 install`）后，即可在 主控端底栏选择 **「独立主屏」**，连接时按目标分辨率与刷新率（最高 `4K 120Hz`；Windows 11 24H2+ 搭配 IDDCX 1.10 驱动支持开启 HDR10 时自动启用虚拟 HDR 主屏）自动切换至零拷贝虚拟主屏，断开后自动还原原有显示器布局。
- **使用独立主屏时关闭物理屏**：主控端底栏 **「高级设置」** 中默认勾选 **「使用独立主屏时关闭物理屏」**（仅对 Windows 被控端生效）。启用后，以独立主屏连接 Windows 时会自动临时停用其物理显示器，断开连接后自动恢复物理屏，避免旁人看到屏幕或窗口跨屏。

### 首次连接步骤

1. **被控端准备并开启接入**
   - **被控 Mac**：打开 Uni Remote，点击顶栏 **「权限」**（未就绪时显示 **「待授权 (N)」**），依次在系统设置中开启 **屏幕录制**、**辅助功能** 与 **本地网络** 权限；授权后完全退出重开，打开顶栏 **「被控」** 开关。
   - **被控 Windows**：打开 Uni Remote，在首次防火墙提示中允许专用网络访问并打开顶栏 **「被控」** 开关；如需远程操作 UAC 安全桌面，推荐在顶栏 **「信任与服务」** 中一键切换为 **系统服务模式**（若保留普通/管理员模式，建议以管理员身份运行以操作高权限窗口）。
   > 仅作为主控时无需打开本机「被控」。Mac 主控无需授予屏幕录制或辅助功能权限。

2. **主控端发现或直连**
   - 在同一局域网的 Windows 或 Mac 上打开 Uni Remote，目标 Mac 或 Windows 设备会自动出现在 **「局域网设备」** 列表中，点击 **「连接」** 即可。
   - 也可点击被控端顶栏显示的局域网 IP（一键复制），粘贴到主控端顶部地址栏后按回车直连。

3. **8 位配对码双向认证**
   - 首次连接时，两端会显示同一组 8 位数字配对码，核对一致后确认继续。
   - 双方勾选 **「记住此设备」** 后，下次重连将免确认直连；随时可在顶栏 **「信任与启动」**（Windows 端为 **「信任与服务」**）中管理信任设备。

4. **调整串流规格并进入全屏**
   - 在底栏 **「串流规格」** 中选择分辨率与帧率，按需切换 **「原主屏 / 独立主屏」**；点击底栏 **「高级设置」** 可配置 **最新帧策略**、**本机指针**、**编码流水**、**使用独立主屏时关闭物理屏**（仅 Windows 生效）、**同步传输声音**（默认开启）与 **HDR10 高动态范围**（默认关闭）。
   - 顶栏右上角可随时切换 **界面语言（跟随系统 / English / 简体中文）** 与 **外观主题（跟随系统 / 深色 / 浅色）**。
   - 连接后在工具栏切换静音或全屏，将指针移到屏幕顶端可显示悬浮顶栏。使用 `Ctrl + Shift + S`（Windows）或 `⌘ + ⇧ + S`（Mac）开关实时性能面板。

---

## 档位选择与无线调优建议

### 推荐档位

| 使用场景 | 推荐设置 | 说明 |
| :--- | :--- | :--- |
| **Mac → Windows 4K 高刷 / 游戏与日常** | `3840 × 2160` · `120 FPS`（或 `2560 × 1600` · `120 FPS`） | 独显在原主屏 HDR 与 `UniVdd` 独立主屏均可满帧 4K 120 FPS；核显推荐 `1080p / 2560 × 1600 · 120 FPS` 或 `4K · 60 FPS` |
| **Mac → Mac 文字办公 / 4K 清晰度优先** | `3840 × 2160` · `60 FPS` | 清晰锐利，适合代码与高分文档，负载与带宽均衡 |
| **Mac → Mac 近 4K 120Hz 高刷** | `3520 × 1980` · `120 FPS` | 保留 4K 约 84% 像素面积，显著降低高刷编码压力，滚动与拖动更顺滑 |
| **极限跟手低延迟** | 底栏 **高级设置 → 1 帧零排队 · 追延迟** + 开启 **本机指针** | 消除编码排队等待，鼠标与画面响应更直接 |
| **HDR10 高动态范围** | 底栏 **高级设置 → HDR10 高动态范围** + 全屏直出 | 默认 SDR；支持 Windows 物理 HDR 屏、Win11 24H2+ `UniVdd` 独立主屏与 macOS 15+ 物理 HDR 屏 10-bit 硬件直出，无屏 Mac 独立屏自动回退 SDR 并提示 |
| **无外接显示器 / 独享屏幕** | 底栏切换为 **独立主屏**（Windows 默认开启 **关闭物理屏**） | 自动创建匹配规格的虚拟主屏，断开自动还原原显示布局 |

### Wi-Fi 无线防掉帧建议（固定 5 GHz 149 信道 / 80 MHz）

主控 MacBook 使用 5 GHz Wi-Fi 连接时，如果画面每隔 1–1.5 秒出现短暂抖动或掉帧，通常是 macOS 连续互通服务（AirDrop、AirPlay 接收器、接力等）周期性切离当前信道去扫描 **AWDL 社交信道**所致——仅在系统设置中关闭 AirDrop 往往不足以完全避免切频。

- **推荐配置**：在路由器后台将 **5 GHz Wi-Fi 信道固定为 `149`，频宽设为 `80 MHz`**（中国大陆 / 北美区；欧洲区对应 `44` 信道），使日常连接与 AWDL 落在同一信道，避免跨频切换抖动。
- **测试平台实测参考**（4K 60Hz，149 信道 / 80 MHz）：全屏端到端帧龄 P95 为 `24.7 ms`（同机 36 信道窗口期为 `86.7 ms`）、`videoRttMaxMs` 峰值 `10.1 ms`、连续 75 秒实测零丢帧（原始采样见 [mac-awdl-airdrop-on.csv](docs/mac-awdl-airdrop-on.csv) 与 [mac-awdl-ch149-80mhz.csv](docs/mac-awdl-ch149-80mhz.csv)）。

---

## 更多功能

- **锁屏重连与开机自启（macOS）**：锁屏重连要求被控端运行 macOS 15.2 或更高版本，主控端仍支持 macOS 14 及以上。双方已记住的 Mac 锁屏时也可发起连接，确认看到真实 macOS 登录界面后再启用键鼠输入密码解锁（登录阶段自动限制为 1080p / 30 FPS 并禁用性能记录）。顶栏 **「信任与启动」** 中可开启「登录后启动」。
- **内置双语界面（跟随系统 / English / 简体中文）**：顶栏右上角外观主题旁一键切换界面语言，主界面、原生菜单与实时性能 HUD 即时同步。
- **三态外观主题**：顶栏右上角支持 **跟随系统 / 深色 / 浅色** 切换，联动原生窗口外观。
- **实时性能 HUD 与离线报告**：按 `Ctrl + Shift + S`（Windows）或 `⌘ + ⇧ + S`（Mac） 查看帧率、各环节耗时、Wi-Fi 诊断、网络 RTT 与音频缓冲状态；支持一键导出脱敏 CSV（仅含性能指标，不含画面、IP、设备身份或键鼠输入）并在离线报告页回看。
- **纯局域网安全通信**：本地生成独立设备证书，配对、控制与音视频均经 TLS 1.3 加密，不依赖账号或任何云端服务。

---

## 当前边界与常见问题

- **当前功能范围**包括局域网音视频与键鼠操控。Windows 主控暂不支持 macOS 锁屏登录。暂不包含剪贴板同步、文件传输、远程唤醒、FileVault 解锁及公网穿透。
- **连接 Windows 时遇到 UAC 弹窗画面暂停，或无法操作任务管理器 / 安装程序**：
  - **推荐方案（支持 UAC 安全桌面）**：在 Windows 被控端打开顶栏 **「信任与服务」** 一键切换为 **系统服务模式**（`NT AUTHORITY\SYSTEM` 后台服务 + 零窗口安全隔离，自动继承既有配对设备），即可原生远程查看与点击 UAC 安全桌面及所有高权限窗口。
  - **非服务模式（普通/管理员模式）**：若选择不安装系统服务，请以管理员身份运行 `Uni Remote.exe` 以避免 Windows UIPI 拦截任务管理器、管理员终端、设备管理器与安装程序等高权限窗口操作；遇到 **UAC 安全桌面弹窗**时画面会自动暂停并在主控端弹出横幅提示，在 Windows 本机处理关闭 UAC 弹窗后画面即无损恢复。
- **开启 HDR10 后提示已自动回退 SDR**：当被控端为无屏 Mac 独立主屏（主控端提示「macOS 独立主屏不支持 HDR，已自动回退为 SDR」），或当前被控显示模式未启用 / 不支持 HDR10 时，会话会自动以 SDR 稳定连接并在主控端弹出提示横幅，不影响正常操控。
- **找不到附近设备**：确认设备处于同一局域网子网（关闭路由器 AP 隔离 / 访客隔离）；macOS 需在 **系统设置 → 隐私与安全性 → 本地网络** 允许 **Uni Remote**，Windows 需在系统防火墙中允许专用网络通信。
- **macOS 已授权但提示无法录屏或输入**：覆盖升级应用后若系统权限失效，请在系统隐私设置中移除旧的 Uni Remote 条目后重新添加，并完全退出重开应用。
- **局域网端口**：仅在局域网内使用 `UDP 49762`（设备发现）与 `TCP 49762`（加密控制与原生音视频直连），无需配置路由器端口转发。

---

## 从源码构建与深入文档

### macOS（主控 / 被控）

需要 Apple Silicon Mac、Xcode 命令行工具与 Node.js `>= 22.16`：

```sh
npm ci                    # 安装依赖
npm run build:mac         # 编译 macOS 原生视频与显示控制组件
npm test                  # 运行单元测试
npm run check             # 校验脚本语法与 OpenSpec 规范
npm start                 # 启动开发版
npm run package -- --mac  # 打包 macOS .app 与分发包
```

### Windows（原生主控、被控与可选的 `UniVdd` 驱动）

需要 Windows 10 / 11（x64）、Visual Studio 2022（C++ 桌面工具）、CMake、WDK（编译虚拟屏驱动时）与 Node.js `>= 22.16`：

```powershell
npm ci                                             # 安装依赖
cmake -S native/win -B work/build-win -A x64       # 配置 Windows 主控、被控与系统服务（需指定 BORINGSSL_ROOT）
cmake --build work/build-win --config Release      # 编译 UniVideo.dll 与 UniRemoteService.exe

# 下列步骤仅供需要虚拟屏或系统服务的被控端选用
.\scripts\build-win-vdd.ps1                        # 编译 UniVdd (IDDCX 1.10) 虚拟显示器驱动
.\scripts\install-win-vdd.ps1 install              # 管理员 PowerShell 安装 UniVdd 驱动
.\scripts\install-win-service.ps1 install -Start   # （可选）管理员 PowerShell 安装并启动系统服务
```

Release 构建会把视频库和服务程序放入 `work/native`。制作双平台发布包时，将同一版本的 `UniVideo.dll` 和 `UniRemoteService.exe` 复制到 Mac 的 `work/native`，然后执行 `npm run package -- --sign-development`。组件缺失或类型不符时，打包会中止。

服务模式下，共享期间关闭管理窗口会请求断开当前会话，并保留操作界面。空闲时退出管理界面，已开启的接入仍由服务提供。要禁止新连接，请关闭「被控」开关。切回普通模式后，服务改为手动启动。

### 技术文档

- [端到端延迟测试记录](docs/mac-latency.md)
- [与 Sunshine / Moonlight 同机对照报告](docs/mac-comparison.md)
- [无屏独立主屏与远程登录架构](docs/mac-unattended.md) · [锁屏登录记录](docs/mac-login-architecture.md)
- [打包、Apple Development 签名与双机验证](docs/packaging.md)
- [原生硬编解码基准与复现脚本](scripts/mac-perf/README.md)
