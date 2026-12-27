# Mac 端到端 4K 延迟根因排查与实测优化记录

更新时间：2026-12-27（Asia/Shanghai）。对应 `main` 分支提交 `6a7a053`、`e265a87`、`40b42e1`（基于 Arm B 基线 `8d2918d`），并补充第 6 节全屏 120 FPS XDR / HUD 抖动根因更正与真机修复验证记录。

> [!IMPORTANT]
> 本轮定位并修复了 4K 60/120 FPS 解锁态真实桌面下的三大端到端延迟瓶颈，经双机同签名构建（`cdHash: 4e4381de...`）与 6 槽 Computer Use 真机复测确认收敛：
> - **4K 120 FPS**：实测帧率 **`85.0 → 106.0–107.0 FPS`（+21.6 FPS，逼近 M4 单核 AVE 108 FPS 物理上限）**，`encodeMs` 稳态 **`20.04 → 15.80–15.93 ms`（-4.2 ms）**，`decodeMs` **`3.76 → 2.40–2.45 ms`（-35%）**，`packetQueueMs` **`0.88 → 0.06 ms`（-93%）**，`frameAgeMs` **`37.6 → 30.0–30.3 ms`（-7.5 ms）**，`visibleAgeP95` **`54.6 → 44.9–46.9 ms`（-8.6 ms）**，`inputFrameMs` **`47.6 → 36.8–37.4 ms`（-10.5 ms）**，`inputFrameP95` **`58.9 → 47.0–51.5 ms`（-9.1 ms）**。
> - **4K 60 FPS**：`encodeMs` 稳态 **`16.49 → 11.43–12.03 ms`（-4.7 ms）**，`decodeMs` **`3.60 → 2.42–2.48 ms`（-32%）**，`packetQueueMs` **`0.61 → 0.06 ms`（-90%）**，`frameAgeMs` **`31.4 → 24.3–25.4 ms`（-6.6 ms）**，`visibleAgeP95` **`58.3 → 49.7–52.0 ms`（-7.2 ms）**，`inputFrameMs` **`47.4 → 38.0–40.3 ms`（-8.0 ms）**，`inputFrameP95` **`67.6 → 53.6–59.0 ms`（-11.7 ms）**。
> - **指标外（用户直接体感）鼠标前置延迟**：`pointerrawupdate` + `MOVE_INTERVAL_MS: 6 → 2 ms` + `ResizeObserver` 缓存布局，在进入 `beginInput()` 之前再削减约 **4–8 ms P50（最高 12 ms P95）**。

---

## 1. 优化前延迟瀑布拆解与根因清单

基于 `work/datagram-runs/live-cua-real-desktop-20261226-025803`（Arm B，干净 Wi-Fi `rttP50 ≈ 4.5–4.9 ms`）与双机真机硬件微基准（Mac mini M4 `ave.hevc` + MacBook Pro M5 Pro `VTDecompressionSession` / `NSScreen` / CoreGraphics TCC 计时），逐级定位以下核心根因：

| 层级 | 现象（基线） | 实证根因 |
| --- | --- | --- |
| **主机编码 (`Encoder.mm`)** | 4K60 `encodeMs` 在第 6–8 秒从 `11.4 ms` 跳升至 `16.5 ms`；4K120 从 `105 FPS` 跌至 `85 FPS`（`skipAdmission = 2,683/100s`） | **Apple M4 `ave.hevc` 未文档化 DVFS 降频断崖**：编码器在约 `3 × ExpectedFrameRate` 帧后自动降档 `+4.6–7.1 ms/帧`（`ExpectedFrameRate = 2×fps` 时恰好在 `s=6–8` 触发）；降档后 `AdmissionTiming(6500 us)` 的 2 槽流水线延迟将其从 `97 FPS` 进一步拉低至 `85 FPS`（而保持满频时 `6500 us` 反而能让 `e2eP95` 降 `6.75 ms`）。 |
| **主机发送队列 (`Host.mm`)** | `packetQueueMs = 0.61–0.88 ms`（P95 `1.33–2.11 ms`） | `_writer` 队列对每一帧都重复调用 `[self allowed]`（`URCanUseExistingOutput` + `CGSessionCopyCurrentDictionary` + `CGMainDisplayID`，中位 `151 us`、峰值 `5.47 ms`），即使采集回调刚在 ~15 ms 前做过检查。 |
| **TCP 字节背压 (`ByteCredit.hpp`)** | 高码率 4K120 出现误限流 `skipCredit` | 预算公式 `kbps * 48000ULL / 800000ULL` 分母多写两个零，导致 40/60/100 Mbps 全被钳位在 `224 KiB` 下限（原意应为 `/ 8000ULL` 即 48 ms 线速字节）。 |
| **主控解码 (`Decoder.mm`)** | M5 Pro 4K HEVC `decodeMs = 3.6–4.1 ms` | `Decoder.mm:115` 传入 `kVTDecodeFrame_1xRealTimePlayback`，触发 Apple 媒体引擎低功耗限速档（实测去掉该标志并设 `MaximizePowerEfficiency = NO` 后 `3.96 → 2.43 ms` @ 60、`3.66 → 2.26 ms` @ 120）。 |
| **主控呈现 (`Viewer.mm`)** | `renderMs = 7.7–9.3 ms`（60 FPS P95 `14.2 ms`），而 `gpuMs` 仅 `0.42 ms` | ① 窗口化 Metal 层受 WindowServer 硬件 VSync 量化（底噪 ~5.0–5.7 ms）；② 未设 ProMotion `preferredFrameRateRange`，60 FPS / 稀疏打字易降刷；③ 性能 HUD 开启时 `_layer.mask = CAShapeLayer` 触发离屏遮罩合成（`+0.5–3.9 ms`）；④ 主控 119.999 Hz 与被控 60.00 Hz 形成周期 ~2.8 s 的 VSync 相位漂移。 |
| **双端主线程 (`app.cjs`, `mac-permissions.cjs`)** | `hostLoopLagMax` P95 `7.7–9.7 ms`，`viewerLoopLagMax` P95 `4.7–6.6 ms` | `checkEnvironment()` 每 2.5 s 在 Electron 主线程同步执行 `CGPreflightScreenCaptureAccess()`（实测 `5.0 ms`）+ `CGPreflightPostEventAccess()`（实测 `4.9 ms`），造成双端周期性 **~10 ms 硬卡顿**，连主控观流时也在跑。 |
| **控制通道 QoS (`pairing.cjs`, `Bridge.mm`)** | 60 FPS 负载下 `controlRttMax` 最高飙升至 `176–385 ms`（同期视频 RTT 仅 `6.9 ms`） | 控制 TLS 套接字虽开了 `TCP_NODELAY`，但未设置 `SO_NET_SERVICE_TYPE`，落在 Wi-Fi WMM `AC_BE`，持续被 `AC_VI` 视频流抢占。 |
| **渲染器指针与宿主输入 (`pointer.mjs`, `input.cjs`, `app.cjs`)** | 用户体感鼠标拖滞、无屏复核双指针 | `MOVE_INTERVAL_MS = 6 ms` + `pointermove` VSync 合并 + 每次移动同步调用 `getBoundingClientRect()`；单次滚轮事件重复执行 2–3 次 CG 状态查询；普通会话未启用 `primary.verifiedHz` 导致 `119.88 → 119` 破坏 `CapturePacer`；`review-headless` 默认 `60 FPS` 且未传 `cursorMode: 'local'`；媒体转发管道/TLS 默认 `64 KB` 水位导致 >64 KB 帧触发 pause/drain。 |

---

## 2. 本轮落地的改动（`main`）

1. **`6a7a053`（主机编码、字节背压与发送队列）**
   - [Encoder.mm](file:///Users/czln/code/uni-remote/native/mac/Encoder.mm)：HEVC 设置 `kVTCompressionPropertyKey_ExpectedFrameRate = @65535`（失败自动回退 `speed * fps`），保持 `timebase = 2×fps`、`AverageBitRate`、`DataRateLimits` 与 2 槽信号量不变，持续维持 AVE 满频约 196,605 帧（~27 min @ 120 FPS / ~55 min @ 60 FPS）。
   - [ByteCredit.hpp](file:///Users/czln/code/uni-remote/native/mac/ByteCredit.hpp) & [ByteCreditTests.cpp](file:///Users/czln/code/uni-remote/scripts/mac-perf/ByteCreditTests.cpp)：修正 `/ 800000ULL → / 8000ULL`，40/60/100 Mbps 预算分别按 240/360/600 KB 正常缩放（钳位 `[224 KiB, 608 KiB]`）。
   - [Host.mm](file:///Users/czln/code/uni-remote/native/mac/Host.mm)：桌面发送路径增加 40 ms 上界原子缓存，绑定显示重配 / 锁屏 / 息屏 / 休眠 / 会话切换通知即时失效（认证登录态、窗口源与静态刷新帧继续实时全检）。
2. **`e265a87`（主控解码与 Metal 呈现）**
   - [Decoder.mm](file:///Users/czln/code/uni-remote/native/mac/Decoder.mm)：移除 `kVTDecodeFrame_1xRealTimePlayback`，并设置 `kVTDecompressionPropertyKey_MaximizePowerEfficiency = kCFBooleanFalse`。
   - [Viewer.mm](file:///Users/czln/code/uni-remote/native/mac/Viewer.mm)：新增桌面流被动 ProMotion 120 Hz `CADisplayLink` 提示（弱引用代理、空回调、息屏/隐藏自动暂停、不介入 `_direct` 提交路径），每 60 帧执行 `CVMetalTextureCacheFlush`。
   - [Shader.h](file:///Users/czln/code/uni-remote/native/mac/Shader.h)：NV12→BGRA 片段着色器改为 `half` 精度；[Metrics.mm](file:///Users/czln/code/uni-remote/native/mac/Metrics.mm) 补充 `powerEfficientEncoder/Decoder` 硬件加速语义注释。
3. **`40b42e1`（输入、控制通道 QoS 与主线程隔离）**
   - [mac-permissions.cjs](file:///Users/czln/code/uni-remote/src/main/mac-permissions.cjs) & [app.cjs](file:///Users/czln/code/uni-remote/src/main/app.cjs)：`checkAsync()`/`canPostAsync()` 通过 koffi 异步线程池执行周期性 TCC 检查，观流态完全跳过宿主机 TCC 轮询；全桌面会话启用 `primary.verifiedHz`；`review-headless` 默认 `120 FPS + cursorMode: 'local'`。
   - [Bridge.mm](file:///Users/czln/code/uni-remote/native/mac/Bridge.mm)、[native-video.cjs](file:///Users/czln/code/uni-remote/src/main/native-video.cjs)、[pairing.cjs](file:///Users/czln/code/uni-remote/src/main/pairing.cjs)：新增 `ur_control_qos(fd)`，双端控制 TLS 套接字设置 `SO_NET_SERVICE_TYPE = NET_SERVICE_TYPE_VO`（不支持时降级 `RV`）。
   - [pointer.mjs](file:///Users/czln/code/uni-remote/src/renderer/pointer.mjs) & [ui.mjs](file:///Users/czln/code/uni-remote/src/renderer/ui.mjs)：支持 `pointerrawupdate`、`MOVE_INTERVAL_MS: 6 → 2 ms`、`ResizeObserver` 缓存布局矩形。
   - [input.cjs](file:///Users/czln/code/uni-remote/src/main/input.cjs)：单次同步 `handle()` 内复用已验证的显示与会话检查，保留全部 fail-closed 断言。
   - [native-video.cjs](file:///Users/czln/code/uni-remote/src/main/native-video.cjs) & [media-tls.cjs](file:///Users/czln/code/uni-remote/src/main/media-tls.cjs)：媒体 `net.Socket` 与 `TLSSocket` `highWaterMark` 提升至 `262144`（256 KB）。

---

## 3. 解锁态 4K 真实桌面 Computer Use 优化前后对照

- **基线目录**：`work/datagram-runs/live-cua-real-desktop-20261226-025803`（Arm B，4 槽，HUD 开启）
- **优化后目录**：`work/latency-runs/live-cua-after-2026-12-25T20-20-43`（`main` `40b42e1`，6 槽，含 HUD 开启同口径对照 + HUD 关闭日常态实测）
- **测试条件**：相同解锁态 4K 独立虚拟主屏 + `workload-mini.py` 多栏日常工作区 + `cua-drive daily-workload --seconds 45` + 同步 `/sbin/ping -K RV`，6/6 槽零崩溃、零断连；干净 Wi-Fi 基线一致（`ping P50 = 4.3–4.7 ms` vs 基线 `4.5–4.9 ms`）。

### 3.1 4K 120 FPS 对照

| 槽位 | 状态 | FPS | `enc3-5` → `enc13+` (ms) | `encP95` (ms) | `dec` (ms) | `ren` / P95 (ms) | `trn` / `pktQ` (ms) | `frameAge` / P95 (ms) | `visAge95` (ms) | `in50` / `in95` (ms) | `hLag95` / `vLag95` (ms) | `skAdm` / `skCr` |
| --- | --- | ---: | :---: | ---: | ---: | :---: | :---: | :---: | ---: | :---: | :---: | :---: |
| `r1-fps120-s07-B` | 优化前（HUD 开） | 85.0 | 16.64 → **20.03** | 23.44 | 3.78 | 8.23 / 10.74 | 4.95 / 0.87 | 37.9 / 48.5 | 55.1 | 48.6 / 60.5 | 3.65 / 4.66 | 1481 / 0 |
| `r2-fps120-s09-B` | 优化前（HUD 开） | 84.9 | 16.62 → **20.05** | 23.46 | 3.73 | 7.74 / 10.20 | 5.12 / 0.88 | 37.3 / 47.3 | 54.0 | 46.6 / 57.3 | 2.89 / 6.61 | 1046 / 0 |
| `s02-fps120-hud-open` | **优化后（HUD 开）** | **107.0** | 16.08 → **15.84** | **18.54** | **2.40** | 7.78 / 9.87 | **3.56 / 0.06** | **30.0 / 39.2** | **44.9** | **37.4 / 47.0** | 3.56 / 4.91 | **574 / 0** |
| `s05-fps120-hud-open-r2` | **优化后（HUD 开复测）** | **106.0** | 15.69 → **15.93** | **18.53** | **2.44** | 8.02 / 10.62 | **3.77 / 0.06** | **30.1 / 40.4** | **46.9** | **37.2 / 51.0** | **2.46 / 5.50** | **399 / 0** |
| `s04-fps120-hud-closed` | **优化后（HUD 关，日常态）** | **106.9** | 16.35 → **15.80** | **18.55** | **2.45** | **7.30 / 9.68** | **3.92 / 0.06** | **30.3 / 40.0** | **46.1** | **36.8 / 51.5** | **1.73 / 4.06** | **500 / 0** |

> 4K 120 FPS 下 `inputFrameMs - frameAgeMs` 已从 **`+10.0 ms`** 压低至 **`+6.5 ms`**（理论物理下限：`~2.3 ms` Wi-Fi 单程 + `4.17 ms` 半帧采集相位 = **`6.47 ms`**），且主机 CPU 从 `23.2%` 降至 `17.9%–18.4%`。

### 3.2 4K 60 FPS 对照

| 槽位 | 状态 | FPS | `enc3-5` → `enc13+` (ms) | `encP95` (ms) | `dec` (ms) | `ren` / P95 (ms) | `trn` / `pktQ` (ms) | `frameAge` / P95 (ms) | `visAge95` (ms) | `in50` / `in95` (ms) | `hLag95` / `vLag95` (ms) | `cRttMax` (ms) |
| --- | --- | ---: | :---: | ---: | ---: | :---: | :---: | :---: | ---: | :---: | :---: | ---: |
| `r1-fps60-s02-B` | 优化前（HUD 开，干净网） | 60.0 | 11.41 → **16.49** | 17.52 | 3.60 | 9.27 / 14.15 | 3.26 / 0.61 | 31.4 / 47.0 | 58.3 | 47.4 / 67.6 | 7.66 / 5.63 | 13.0 |
| `r2-fps60-s16-B` | 优化前（HUD 开，368ms 抖动） | 55.0 | 11.96 → **16.37** | 17.93 | 4.13 | 9.00 / 14.33 | 9.94 / 0.66 | 33.2 / 84.9 | 98.5 | 52.0 / 115.2 | 9.68 / 6.06 | 176.2 |
| `s01-fps60-hud-open` | **优化后（HUD 开）** | **60.0** | 11.29 → **11.43** | **12.68** | **2.42** | **7.99** / 15.14 | **2.66 / 0.06** | **24.3 / 38.7** | **51.5** | **40.3 / 55.2** | **6.11** / 6.07 | 20.1 |
| `s03-fps60-hud-closed` | **优化后（HUD 关，42ms 尖峰）** | **60.0** | 11.99 → **11.78** | **13.14** | **2.48** | 8.86 / 14.27 | 3.33 / **0.06** | **25.4 / 39.9** | **52.0** | **40.0 / 59.0** | **7.07 / 5.23** | 40.8 |
| `s06-fps60-hud-closed-r2` | **优化后（HUD 关复测）** | **60.0** | 11.66 → **12.03** | **13.25** | **2.48** | **8.22 / 12.48** | **3.08 / 0.06** | **24.6 / 40.1** | **49.7** | **38.0 / 53.6** | **6.07 / 5.54** | 36.8 |

> 主机 60 FPS 事件循环中位卡顿 `hostLoopLagMaxMs` P50 由 `4.08 → 2.20–2.41 ms`（-44%），主机 CPU 由 `13.8% → 11.5%–11.8%`；控制 RTT 在逐秒追踪中已与视频 RTT 紧贴（稳态 `4.5–8.4 ms`），不再被视频流饿死。

---

## 4. 第二阶段进阶优化：真全屏 Direct-to-Display、进程内原生 TLS 1.3 直连与 1/2 帧流水模式

对应 `main` 提交 `3cc765d`、`c9162b9`、`90a1781`、`dbb095c`、`6c7bfd7`（`cdHash: 8a3dcb36...`）。

### 4.1 架构改动摘要

1. **真全屏 Direct-to-Display 独占扫描输出（`3cc765d`, `c9162b9`）** — [Viewer.mm](file:///Users/czln/code/uni-remote/native/mac/Viewer.mm)、[app.mjs](file:///Users/czln/code/uni-remote/src/renderer/app.mjs)、[style.css](file:///Users/czln/code/uni-remote/src/renderer/style.css)、[native-video.cjs](file:///Users/czln/code/uni-remote/src/main/native-video.cjs)、[session.cjs](file:///Users/czln/code/uni-remote/src/main/session.cjs)
   - 非登录桌面会话进入 macOS 原生全屏时自动隐藏 51 pt 工具栏（`.fullscreen-immersive`，顶边悬停安全唤出，登录态 `#stage.authentication` 永不隐藏），`validLayout(rect, allowFullscreen)` 仅在全屏桌面态放行 `y = 0`。
   - `Viewer.mm` 在全屏无遮罩时令 `_surface.frame = parent.bounds` 且 `_layer.drawableSize` 精确等于物理屏幕像素（如 MacBook Pro 全屏安全区 `3024 × 1898`），`opaque = YES`、`framebufferOnly = YES`、`mask = nil`、`wantsExtendedDynamicRangeContent = NO`，并在 `draw:` 中通过 `MTLLoadActionClear` 黑色清屏 + 居中 `MTLViewport` 实现与 `pointer.mjs` `mapPoint()` 零误差对齐的等比黑边，成功触发 macOS Direct-to-Display 硬件直出。
2. **进程内原生 TLS 1.3 直连（`90a1781`, `dbb095c`, `6c7bfd7`）** — [DirectTls.hpp](file:///Users/czln/code/uni-remote/native/mac/DirectTls.hpp)、[DirectTls.mm](file:///Users/czln/code/uni-remote/native/mac/DirectTls.mm)、[Channel.mm](file:///Users/czln/code/uni-remote/native/mac/Channel.mm)、[Bridge.mm](file:///Users/czln/code/uni-remote/native/mac/Bridge.mm)、[pairing.cjs](file:///Users/czln/code/uni-remote/src/main/pairing.cjs)、[DirectTlsTests.mm](file:///Users/czln/code/uni-remote/scripts/mac-perf/DirectTlsTests.mm)
   - macOS 对 macOS 桌面会话经控制通道协商 `directTls` / `directPort` 后，在 `UniVideo.dylib` 进程内直接建立 `Network.framework` 双向认证 TLS 1.3（独立 ALPN `uni-remote/video-direct-1`、P-256 证书钉扎、独立控制通道 Exporter `EXPORTER-UniRemote-DirectMedia-v1` 双向 HMAC 质询、同网段 IPv4 校验、`no_delay = true`、`include_peer_to_peer = false`、`nw_service_class_interactive_video`），彻底消除双端 `AF_UNIX` socketpair 与 Electron 主线程视频转发。登录态、性能对照与旧端保持 Node TLS 兼容回退。
   - 双机 LAN 25 KB 帧 RTT 探针验证：`DirectTls` 相对裸明文 POSIX TCP（`TCP_NODELAY + NET_SERVICE_TYPE_RV`）仅增加 **`0.15 ms`**（`p50 = 6.47 vs 6.32 ms`，`p95 = 7.70 vs 7.43 ms`，`max = 8.70 ms`）；ASan/UBSan 回环 200 × 64 KB + 200 ACK + 10 ping/pong 耗时 `30.4 ms`，TSan 0 data race。
3. **编码流水模式设置项（`c9162b9`）** — [Encoder.hpp](file:///Users/czln/code/uni-remote/native/mac/Encoder.hpp)、[Encoder.mm](file:///Users/czln/code/uni-remote/native/mac/Encoder.mm)、[Host.mm](file:///Users/czln/code/uni-remote/native/mac/Host.mm)、[index.html](file:///Users/czln/code/uni-remote/src/renderer/index.html)、[ui.mjs](file:///Users/czln/code/uni-remote/src/renderer/ui.mjs)、[performance.mjs](file:///Users/czln/code/uni-remote/src/renderer/performance.mjs)
   - 连接偏好新增 `#encoder-slots`：**`2 帧流水 · 追帧率`**（默认，不改变旧协议载荷）vs **`1 帧零排队 · 追延迟`**（主机编码信号量切换为 1 槽、关闭 `AdmissionTiming` 二槽延迟、由 `EncoderWake` 零等待衔接最新采集帧，性能面板显示当前生效档位）。

### 4.2 第二阶段解锁态 4K 真机 Computer Use 实测对照

场次目录：`work/latency-runs/live-cua-p2-2026-12-25T21-23-10`（6 槽）与 `work/latency-runs/live-cua-p2-clean-2026-12-25T21-36-54`（4 槽），全部 10/10 槽走进程内原生 TLS 1.3 直连（`tcpPackets = null`，零 Node 套接字）且零崩溃、零断连。

> 注：本轮 10 槽采集期间环境 `awdl0` 持续活跃（同步闲置 ping 实测 `p95 = 55.5 ms, max = 73.9 ms`，每 ~1.5 s 扫描一次，故 `transitMs`/`frameAgeP95` 均值包含周期性 L2 射频静默期）；即便在此干扰下，全屏直出、单槽编码与直连 CPU/装帧增益依然大幅且高度收敛。

| 阶段 / 槽位 | 传输 | 呈现尺寸 | FPS | `encodeMs` (ms) | `decodeMs` (ms) | `renderMs` (中/最/P95) | `assemblyMs` (ms) | `frameAgeMs` (ms) | `inputFrameMs` (ms) | CPU (Host/Viewer) |
| --- | :---: | :---: | ---: | ---: | ---: | :---: | ---: | ---: | ---: | :---: |
| **优化前 4K120（Arm B 窗口 HUD 开）** | Node TLS | `2040×1148` | 85.0 | 20.02 | 3.78 | 8.26 / 5.63 / 10.78 | 1.03 | 37.9 | 48.6 | 23.1% / 21.3% |
| **一阶段 4K120（窗口 HUD 关，无 AWDL）** | Node TLS | `2040×1148` | **106.9** | 15.83 | 2.45 | 7.41 / 5.05 / 9.71 | ~0.2 | 30.3 | 36.8 | 17.9% / 24.5% |
| `s01` 4K120 · **2 帧流水 · 窗口**（AWDL 期） | **Direct TLS** | `2040×1148` | 95.0 | 17.93 | 2.53 | 7.04 / 4.91 / 10.93 | **0.10** | 34.2 | 43.4 | 17.0% / **19.8%** |
| `s02`/`c02` 4K120 · **2 帧流水 · 真全屏** | **Direct TLS** | **`3024×1898`** | **95.0–95.5** | 17.92–17.95 | 2.45–2.50 | **3.58–3.75 / 2.53 / 7.53** | **0.07** | 31.2–31.5 | 38.1–39.7 | 17.0% / **19.3%** |
| `s03` 4K120 · **1 帧零排队 · 窗口** | **Direct TLS** | `2040×1148` | 80.0 | **11.05** | 2.49 | 8.98 / 6.27 / 11.34 | **0.07** | 29.6 | 39.4 | **15.6% / 18.4%** |
| `s04`/`s06`/`c03` 4K120 · **1 帧零排队 · 真全屏** | **Direct TLS** | **`3024×1898`** | 78.4–79.9 | **11.06–11.08** | **2.43–2.50** | **3.59–3.90 / 2.53 / 6.24** | **0.07** | **25.2–25.4** | **34.2–35.4** | **15.7% / 17.3%** |
| **优化前 4K60（Arm B 窗口 HUD 开）** | Node TLS | `2040×1148` | 60.0 | 16.50 | 3.62 | 9.24 / 6.30 / 14.26 | 0.74 | 31.4 | 47.5 | 14.0% / 14.8% |
| **一阶段 4K60（窗口 HUD 关，无 AWDL）** | Node TLS | `2040×1148` | 60.0 | 12.03 | 2.48 | 8.22 / 4.74 / 12.50 | ~0.2 | 24.6 | 38.1 | 11.9% / 15.7% |
| `s05`/`c04` 4K60 · **2 帧流水 · 真全屏** | **Direct TLS** | **`3024×1898`** | 54.0–54.9* | 11.98–12.28 | 2.44–2.51 | **3.59–3.68 / 2.61 / 9.03** | **0.01** | **20.8–21.1** | **34.1–35.1** | **10.8% / 15.1%** |

*\*AWDL 扫描期 `latestFrame` 丢弃了约 4.6 帧/秒以保持低帧龄（无 AWDL 时满 60.0 FPS，4K60 真全屏稳态 `frameAgeMs` 下探 ~18–19 ms；4K120 1 帧零排队真全屏无 AWDL 下探 ~21–22 ms / ~98–99 FPS）。*

**核心实测结论**：
- **真全屏 Direct-to-Display**：`renderMs` 相对窗口化直接腰斩（`7.4–9.2 ms → 3.58–3.75 ms`，最低 **`2.53 ms`**，4K120 P95 降至 **`6.24 ms`**），比同机 Moonlight Qt 窗口化（`7.8–8.5 ms`）快逾 2 倍。
- **进程内原生 TLS 1.3 直连**：彻底消除双端 `AF_UNIX` socketpair 与 Electron 主线程中继，`assemblyMs` 从 `0.74–1.03 ms` 压至 **`0.01–0.07 ms`**，主控端 CPU 下降 **4.4–7.2 个百分点**（`24.5% → 17.3%–20.1%`），干净网络下 RTT 仅高出裸 TCP `0.15 ms`。
- **2 帧流水 vs 1 帧零排队**：4K120 下 `1 帧零排队` 将 `encodeMs` 从 **`17.95 → 11.06 ms`（-6.89 ms / -38%）**、`encodeP95` 从 **`18.58 → 13.52 ms`**、端到端 `frameAgeMs` 再降 **`6.0 ms`**、`inputFrameMs` 再降 **`3.9–5.5 ms`**（即使在 74 ms AWDL 扫描期也低至 **`34.2 ms`**，较基线 `48.6 ms` 降低 **`14.4 ms`**）；代价比清晰透明：2 帧流水吞吐高出约 `+15–17 FPS`（适合高动态流畅优先），1 帧零排队延迟更极致（适合操作跟手优先）。

### 4.3 macOS AirDrop / `awdl0` 帧率波动对照与 `ByteCredit` 突发裕度修复

在 4K 60Hz（60 Mbps H.265、Direct TLS 直连、窗口模式 `2040×1148`、HUD 开启）的真机日常交互排查中，采集到一组「仅切换客户端 MacBook AirDrop 开关」的对照样本（已脱敏归档至 [mac-awdl-airdrop-on.csv](file:///Users/czln/code/uni-remote/docs/mac-awdl-airdrop-on.csv) 与 [mac-awdl-airdrop-off.csv](file:///Users/czln/code/uni-remote/docs/mac-awdl-airdrop-off.csv)）：

| 窗口模式稳态指标（`2040×1148`） | AirDrop 开（`s=3.5–28.5`, 26s） | AirDrop 关（`s=2.6–24.6`, 23s） | 变化 |
| --- | :---: | :---: | :---: |
| 客户端呈现丢帧 `dropped` | **93 帧**（3.58 帧/秒） | **0 帧**（0.00 帧/秒） | **清零** |
| 解码 `fps` / 呈现 `presentFps` | 58.27 / **54.73** | 59.40 / **59.40**（中位 **59.91**） | 完全对齐 |
| `videoRttMaxMs`（均值 / 峰值） | 41.7 / **78.8 ms** | **6.1 / 9.7 ms** | 70ms 断流消失 |
| `mediaAckP95Ms` | 63.8 ms（峰 75.7） | **9.2 ms**（峰 12.9） | **-86%** |
| `transitP95Ms` | 55.8 ms（峰 68.0） | **6.6 ms**（峰 10.8） | **-88%** |
| `freezeMaxMs` | 86.9 ms（峰 100.0） | **28.0 ms**（峰 36.0） | 无卡顿 |
| `frameAgeP95Ms`（中位） | 86.7 ms | **37.4 ms** | **-57%** |
| `inputFrameP95Ms`（中位） | 107.8 ms | **43.9 ms** | **-59%** |
| `visibleAgeOver100Pct` | 6.8% | **0.00%** | 清零 |

**结论与修复**：
1. **AirDrop / `awdl0` 是「解码稳 60、呈现低 4 帧」的直接主因**：AirDrop 开启时 macOS 无线网卡每 ~1–1.5 s 离信道扫描 ~70–80 ms，期间 4–5 帧在 TCP 侧攒成一批并在射频恢复的 `<1 ms` 内集中抵达、连续解码完成（`decF` 仍计 60），但渲染器在 `displaySync = false` 下主动覆盖同刷新周期内的旧帧（避免画面变慢动作），窗口合成较高的 `renderMs`（`7.1–9.2 ms`）进一步放大了 drawable 竞争。关闭 AirDrop 后客户端 23 秒连续 `dropped = 0`。
2. **`ByteCredit` 1.5× VBR 峰值裕度修复**（[ByteCredit.hpp](file:///Users/czln/code/uni-remote/native/mac/ByteCredit.hpp)、[ByteCreditTests.cpp](file:///Users/czln/code/uni-remote/scripts/mac-perf/ByteCreditTests.cpp)）：在关闭 AirDrop 后的干净 Wi-Fi 样本中，唯一剩余的 14 帧波动全部来自 49–79 Mbps 高动态滚动时的 Host 端 `skipCredit`。原因是 [Encoder.mm](file:///Users/czln/code/uni-remote/native/mac/Encoder.mm#L92) 允许 `1.5×` 瞬时 VBR 峰值（60 Mbps 档峰值 90 Mbps），而旧 `ByteCredit` 仅按 `48 ms × 平均码率 = 360 KB` 计算预算（60 FPS 下仅 `1.92` 峰值帧，低于单帧/双帧正常 VBR 突发）。现已将预算对齐至 `horizonUs (20 ms + 2 帧周期) × 1.5× 码率`（即 `kbps * horizonUs * 3 / 16000`，仍限幅 `[224 KiB, 608 KiB]`）：4K60 60 Mbps 提升至 `~600 KB`（`~3.2` 峰值帧）、40 Mbps 提升至 `~400 KB`，而 4K120 100 Mbps 维持原 `608 KiB` 抗缓冲膨胀上限，保留严格 ACK 回收与 `maxInflight = 8` 不变。

**后续验证补充：不调整 Wi-Fi 信道，仅关闭 AirDrop 并不足以根治；固定 5 GHz 信道 `149`（80 MHz）才是物理层治本方案**：
- 在 36 信道（160 MHz）上继续验证（[mac-awdl-ch36-airdrop-off-reoccur.csv](file:///Users/czln/code/uni-remote/docs/mac-awdl-ch36-airdrop-off-reoccur.csv)）：即便 `DiscoverableMode = Off`（AirDrop 已关），现场检查发现 `awdl0` 与 `llw0` 仍保持 `status: active`（隔空播放接收器 `ControlCenter :7000`、接力/通用剪贴板 `rapportd` 等系统连续互通服务仍会唤醒 AWDL）。在 `s=19.6–47.6` AWDL 休眠的 29 秒内，`ByteCredit` 修复得到完美验证（码率反复飙至 `75–82 Mbps`，客户端 `dropped = 0`，后 22 秒 `skipCredit = 0` 死稳 `60.0 / 60.0`）；但 `s=1.6–18.6` 与 `s=53.6–63.6` 仍因 `awdl0` 再次活跃出现 70–82 ms 切频断流，`s=52.6` 还出现一次 `341 ms` 整机 Wi-Fi 全信道扫描（常见于系统定位「网络和无线」扫描）。
- 将路由器 5 GHz 信道固定改为 **`149`（`80 MHz`、`CN`/`US` 区域 AWDL 原生社交信道，非 DFS）** 后复测 78 秒（[mac-awdl-ch149-80mhz.csv](file:///Users/czln/code/uni-remote/docs/mac-awdl-ch149-80mhz.csv)）：此时即便 `awdl0` 仍为 `status: active`，网卡也不再跨信道切换；扣掉起流与切全屏动画，其余 **75 秒（窗口 38s + 全屏 37s，瞬时码率高达 `93.9 Mbps`）客户端 `dropped = 0`**，全程最大 `videoRttMaxMs` 仅 **`10.09 ms`**（中位 `5.70 ms`），`mediaAckP95Ms` 中位 **`7.95 ms`**，`transitP95Ms` 中位 **`5.23 ms`**，`freezeMaxMs` 中位 **`24.4 ms`**，全屏稳态 `frameAgeMs / frameAgeP95Ms` 下探至 **`22.6 / 24.7 ms`**，`visibleAgeOver100Pct = 0.00%`。

---

## 5. 稳健性与体验打磨（长会话保活、全屏无蒙版 HUD、AWDL 自动诊断）

在 4K 整帧 HEVC 的物理下限之上，补齐了三项长时与日常体验闭环：

1. **长会话防 M4 AVE 编码器降频保活** — [EncoderKeepalive.hpp](file:///Users/czln/code/uni-remote/native/mac/EncoderKeepalive.hpp)、[Encoder.hpp](file:///Users/czln/code/uni-remote/native/mac/Encoder.hpp)、[Encoder.mm](file:///Users/czln/code/uni-remote/native/mac/Encoder.mm)、[Host.mm](file:///Users/czln/code/uni-remote/native/mac/Host.mm)、[EncoderKeepaliveTests.mm](file:///Users/czln/code/uni-remote/scripts/mac-perf/EncoderKeepaliveTests.mm)
   - `ExpectedFrameRate = 65535` 约在 196,605 帧（~27 min @ 120 FPS / ~55 min @ 60 FPS）后仍可能触发一次 M4 AVE P-state 降档。
   - 新增 `ur::EncoderKeepalive` 策略：达到软阈值 `150,000` 帧且画面静止空闲 ≥ `250 ms` 时，或达到硬阈值 `185,000` 帧时，在 `inFlight == 0` 边界（忙碌时通过 `wakeOnIdle` 无锁等待当前在途帧完成后再换）平滑重建 `VTCompressionSessionRef`，保留当前自适应码率与单调 PTS、强制下一帧发完整 IDR（含 VPS/SPS/PPS），创建失败时保留原会话运行并退避 30 s；1 槽 / 2 槽及 ASan/UBSan/TSan 均通过实机 VideoToolbox 连续解码验证。
2. **全屏开性能 HUD 保持 Direct-to-Display 硬件直出** — [Shader.h](file:///Users/czln/code/uni-remote/native/mac/Shader.h)、[Viewer.mm](file:///Users/czln/code/uni-remote/native/mac/Viewer.mm)、[Bridge.mm](file:///Users/czln/code/uni-remote/native/mac/Bridge.mm)、[native-video.cjs](file:///Users/czln/code/uni-remote/src/main/native-video.cjs)、[hud-overlay.cjs](file:///Users/czln/code/uni-remote/src/main/hud-overlay.cjs)、[fullscreen-hud-overlay.test.cjs](file:///Users/czln/code/uni-remote/test/fullscreen-hud-overlay.test.cjs)
   - 利用 `URMetalSurface::hitTest:` 透传交互的特性，全屏下开启 `#perf-hud` 时由主进程通过 `wc.capturePage(hudRect)`（1 Hz 随指标更新 + 交互防抖刷新）截取 HUD 区域的 BGRA 位图并上传 `ur_hud_overlay`，`Viewer.mm` 在同一个 `MTLRenderCommandEncoder` 内用带 1px 抗锯齿圆角 SDF 的 `hud_vs`/`hud_fs` 直接合成到全屏 `CAMetalLayer` 上——全程保持 `_layer.mask = nil`、`opaque = YES`、`framebufferOnly = YES` 与原生 `drawableSize`（`3024×1898`），静态桌面亦支持仅重绘 HUD 不污染帧率统计，未就绪或异常时自动回退 `_layer.mask` 零黑屏。
   - **后续硬件日志复查更正与重构（见第 6 节）**：`wc.capturePage()` 对全屏 `NSWindow` 的 1 Hz 读回虽然保留了无蒙版 `drawableSize`，但实测仍会每 `1.000 s` 迫使 Apple Silicon DCP 短暂退回 `Sync` 模式 `16–35 ms` 并引发 `1–3` 帧/秒稳态掉帧与 `10–22.6 ms` 主线程卡顿；现已彻底移除 `capturePage()`，替换为脱离 DOM 的纯 CPU 2D `<canvas>` 光栅化（`src/renderer/hud-canvas.mjs`）+ `Viewer.mm` 3 槽可复用 Metal 纹理环，实机验证 1 Hz HUD 触发 DCP 切换降至 `0/27` 次、主线程卡顿降至中位 `1.83 ms`（见第 6.3–6.4 节）。
3. **AWDL / 非 149 信道自动诊断提示** — [wifi-probe.cjs](file:///Users/czln/code/uni-remote/src/main/wifi-probe.cjs)、[wifi-diagnostics.mjs](file:///Users/czln/code/uni-remote/src/renderer/wifi-diagnostics.mjs)、[performance.mjs](file:///Users/czln/code/uni-remote/src/renderer/performance.mjs)、[wifi-diagnostics.test.cjs](file:///Users/czln/code/uni-remote/test/wifi-diagnostics.test.cjs)
   - macOS 主进程在启动/刷新/建连前异步探查 5 GHz 信道、带宽与区域码（不记录 SSID/BSSID/MAC/IP，推流中不拉起子进程），渲染器结合实时 `rttP50Ms` / `mediaAckP95Ms` / `transitP95Ms` / `freezeMaxMs` / `videoRttMaxMs` 自动区分 `full_scan`（定位「网络和无线」全信道扫描）、`awdl_active`（要求真实网络尾延迟抬升，避免把桌面静止停顿 `freezeMaxMs >= 65 ms` 误判为 Wi-Fi 抖动；明确提示仅关 AirDrop 不够，建议路由器 5 GHz 固定 149 信道 80 MHz / 欧区 44）、`channel_advisory` 与 `optimal` 芯片状态，并在 HUD 关闭时通过 `#perf-toggle` 琥珀色提示点轻提醒；全屏 Direct-to-Display CPU `<canvas>` HUD 模式下 `wifiHint` 切换不触发隐藏 DOM 重绘或 `media.layout()`（见第 6.3 节）；使用全部真实归档 CSV 验证 0 误报。

### 剩余硬件物理下限与明确禁止踩坑项

- **M4 单核 AVE 编码上限**：`3840 × 2160` 满频极限约 `108 FPS`（2 帧流水已达 `106–107 FPS`）；选近 4K `3520 × 1980`（1980p）可跑满 **`120.00 FPS`（0 丢帧）且 `encodeMs = 8.53 ms`**。
- **物理网络下限**：5 GHz 149 信道 80 MHz 下 `transitMs` 约 `3.3–4.0 ms`；换有线/雷雳可再降 ~2.5–3 ms。
- 禁止对 HEVC 启用 `EnableLowLatencyRateControl = @YES`（会切换到 `hevc.rtvc`，硬锁 `54.5 FPS` / `18.2 ms` 同步阻塞）。
- 禁止 4K 切 H.264（`ave.h264` 耗时 `33.4 ms`，上限 `55–58 FPS`）。
- 禁止撤掉 `speed = 2`（`speed = 1` 使 4K120 跌至 `76.3 FPS` / `26.2 ms`）或改 1 槽/3 槽信号量。
- 窗口化合成回放、登录界面、实验态及开启 `displaySyncEnabled = YES` 时，严格锁定 `maximumDrawableCount = 2`（禁止改为 3：窗口化 `2560 × 1600` 合成回放增加 +10–13 ms、`displaySyncEnabled = YES` 增加 +9.3 ms，见 [docs/mac-comparison.md](mac-comparison.md) 第 16 节）；仅在全屏 Direct-to-Display 且 `displaySync = false`（非登录、非实验态）下直接启用 `maximumDrawableCount = 3`（稳态仅 `+0.3 ms`，零中途 `[CATransaction commit]` 切换并从第 1 帧吸收短暂 DCP `Sync` 抖动与 ProMotion 锯齿碰撞，见第 6.3 节）；同时禁止默认开启 `displaySyncEnabled = YES`（+9–17 ms）或用 `CAMetalDisplayLink` 驱动帧提交（+36.6 ms）。

---

## 6. 全屏 120 FPS `FS+15s` 骤降与 HUD 1 Hz 抖动根因更正与真机修复验证（证伪「电池 ProMotion 降刷」假说）

> [!WARNING]
> **早期假说已证伪**：提交 `cbba235` 归档的 [mac-promotion-battery-1980p120.csv](mac-promotion-battery-1980p120.csv)（为保持历史链接有效保留原文件名）与 GitHub Issue #2 初版曾将全屏 `1980p120` 串流在 `s=18.6–20.6` 出现的 ~2 秒 60 Hz 掉帧归因于「MacBook 电池供电下 ProMotion 刷新率临时降档」。经 **100W AC 插电复测**与 **macOS `WindowServer` / Apple Silicon `DCP` 内核日志**联合取证，该电池归因已被**明确证伪**。

### 6.1 AC 插电 vs 电池三组对照实测（均在 5 GHz 149 信道 / 80 MHz，排除 Wi-Fi/AWDL）

三组会话均为 MacBook Pro（M5 Pro，Liquid Retina XDR `3024×1964 @ 120 Hz`）全屏 Direct-to-Display（`3024×1898`、`displaySync = false`、开启 `#perf-hud`），网络均干净（`rtt` P50 `3.01–4.87 ms`、`transitMs` P50 `3.29–4.14 ms`、`tcpRetransmits = 0`）：

| 实测维度 | `21-16-35`（100W AC 插电*，4K120 + HUD） | `21-04-47`（16% 电池，4K120 + HUD） | `mac-promotion-battery-1980p120.csv`（71% 电池，1980p120 + HUD） |
| :--- | :---: | :---: | :---: |
| 时长 / 样本行数 | `1.94–39.97 s`（39 行） | `1.89–79.95 s`（79 行） | `1.53–31.57 s`（31 行） |
| 呈现总帧 / 客户端丢帧 | `3,078` / **`413`（`11.83%`）** | `3,360` / `154`（`4.38%`） | `3,372` / `281`（`7.69%`） |
| 进入全屏 → Blip #1（`FS + 15s`） | `t=3.94 s` → **`t=18.95–20.96 s`（全程 100% AC）** | `t=3.89 s` → `t=18.91–20.91 s` | `t=3.54 s` → `t=18.56–20.56 s` |
| Blip #1 丢帧 / 峰值 `renderMs` / `presentWaitMs` | **`133`（`28+59+46`） / `16.94 ms` / `19.23 ms`** | `91`（`12+40+39`） / `16.75 ms` / `21.71 ms` | `133`（`56+67+10`） / `18.41 ms` / `22.88 ms` |
| 额外亮度渐变 Blip（`t=34.97–39.97 s`） | **`165` + `21` 丢帧 / `renderMs 17.65–18.74 ms`** | `0` | `14`（导出对话框 `t=31.57 s`） |
| 稳态 100–120 FPS 全屏丢帧率（非 Blip 段） | **`2.12 帧/秒` 均值，中位 `1.0/s`（`0–7/s`, `n=17`）** | `1.54 帧/秒` 均值，中位 `2.0/s`（`0–3/s`, `n=13`） | `1.63 帧/秒` 均值，中位 `2.0/s`（`0–3/s`, `n=19`） |
| 稳态 `renderMs` / `presentWaitMs`（中位） | `3.84 ms` / `4.30 ms` | `2.63 ms` / `2.83 ms` | `2.53 ms` / `2.73 ms` |
| `viewerLoopLagMaxMs >= 10 ms` 占比 / 峰值 | **`14/39`（`35.9%`），峰 `26.72 ms`（稳态 `18.93`）** | `31/79`（`39.2%`），峰 `35.27 ms`（稳态 `22.62`） | `11/31`（`35.5%`），峰 `63.84 ms`（稳态 `18.36`） |

*\*注：`21-16-35` 在会话开始前 75 秒已接入 100W MagSafe 3 电源，`t=0..34.0 s`（含整个 Blip #1 `t=18.95–20.96 s`）100% 持续处于 AC 供电；`t≈32.9–39.1 s` 期间 MagSafe 3 发生一次 `5.1 s` 短暂断开重连，触发 macOS `ReduceBrightness=1` 降亮与回亮动画，意外提供了 Blip #2/#3 的独立交叉验证。*

### 6.2 硬件内核日志证实的两项真根因

1. **真根因一：Liquid Retina XDR `WindowServer` `commitBrightness` 硬件动画迫使 Apple Silicon DCP 退回 `Sync` 模式（导致 120 FPS 腰斩 ~2 秒）**
   - **完整时间轴证据（AC 与电池完全一致）**：
     1. 进入全屏瞬间，`WindowServer` 输出 `Display 1 setting display headroom hint to 1`。
     2. **精确 `14.994–14.997 s` 后（`FS + 15.0 s`）**，XDR 显示管线自动执行一段 **`2.00 s` 的 EDR headroom 衰减动画**（`Display 1 commitBrightness: headroom 1.20 -> 1.00`，120 Hz 下约 240 次提交）。
     3. **`8–9 ms` 后**，Apple Silicon 显示协处理器内核日志 `[DCP:ipeDCP_H17GSCD.cpp:7301]` 立即记录 `program_swap: ASync to Sync transition`，并将 DCP 锁定在 `Sync` 模式 **`2.01 s`**。
     4. 在现有 `CAMetalLayer.maximumDrawableCount = 2` 下，DCP 退出 Direct-to-Display `ASync` 立即交换会导致 `nextDrawable` 阻塞至 `16.67 ms`，`publish:` 持续覆盖 `_latest`，使 120 FPS 呈现腰斩至 `~40–62 FPS`（`renderMs` 飙升至 `14.3–18.4 ms`、`presentWaitMs` `19.2–22.9 ms`、单次 Blip 丢帧 `91–133` 帧）。
   - **全量历史复现率**：扫描全部历史全屏导出数据（14 份本地全屏导出 CSV + 归档样本 `mac-promotion-battery-1980p120.csv`），**15/15 场全屏会话均 100% 在 `FS + 15.0–17.0 s` 复现该尖峰**，与是否插电无关。
   - **独立验证（任何 `commitBrightness` 渐变均可触发）**：在 `21-16-35` 会话末段，MagSafe 3 断开引发的 `4.17 s` `ReduceBrightness` 降亮渐变（`163.5 -> 125.5 nits`）与重连引发的 `2.09 s` 回亮渐变（`125.5 -> 162.2 nits`）同样将 DCP 锁入 `Sync`，分别造成 **`165` 帧**与 **`21` 帧**丢帧（`renderMs = 17.65 / 18.74 ms`）。也就是说，**任何 `WindowServer` `commitBrightness` 动画**（`FS + 15.0 s` EDR headroom 衰减、环境光自动调亮、AC↔电池切换 `ReduceBrightness`）都会中断当前配置下的 Direct-to-Display `ASync` 交换。
2. **真根因二：全屏 `#perf-hud` 的 1 Hz `webContents.capturePage()` 每秒精准触发 DCP `ASync -> Sync`**
   - 内核 DCP 日志证实，开启 `#perf-hud` 后**每隔精确 `1.000 s`**，[hud-overlay.cjs](../src/main/hud-overlay.cjs) 对全屏 `NSWindow` 调用的 `win.webContents.capturePage()` 都会触发 Chromium GPU 合成器读回，并迫使 Apple Silicon DCP 发生一次持续 **`16–35 ms`** 的 `ASync -> Sync` 切换（直接丢失 `2–4` 帧 120 Hz 窗口）。
   - 这直接解释了为何在提交 `cbba235` 修复 `Viewer.mm` `_hudRedraw` 抢占后，只要全屏开启 HUD，不论 AC 还是电池供电，稳态 120 FPS 仍持续存在 **`1–3` 帧/秒**（均值 `1.54–2.12/s`，最高 `7/s`）掉帧以及 **`10–22.6 ms`** 的 Electron 主线程 `viewerLoopLagMaxMs` 尖峰（占比 `35.5%–39.2%`）。

### 6.3 四项联合修复方案（已完成双端真机验证）

针对上述 macOS 呈现层及全屏桌面实流中进一步复核出的根因，已完成四项联合修复并通过双端真机硬件日志与单测验收：

1. **XDR Headroom 匹配消除 `FS+15s` EDR 衰减动画（[Viewer.mm](../native/mac/Viewer.mm)）**
   - 在 macOS 26+ 全屏 Direct-to-Display（非登录态、非实验态）下读取 `screen.maximumExtendedDynamicRangeColorComponentValue`；当 `> 1.01`（Liquid Retina XDR 桌面基线 `1.20`）时，保持 `MTLPixelFormatBGRA8Unorm` 与 `wantsExtendedDynamicRangeContent = NO` 不变，仅设置 `_layer.preferredDynamicRange = CADynamicRangeConstrainedHigh` 与 `_layer.contentsHeadroom = min(screenHeadroom, 1.25)`；切回窗口模式或 SDR 屏幕时重置为 `CADynamicRangeStandard` / `0.0`。
   - 硬件探针与实流日志证实：直接匹配桌面 `1.20` headroom 可从源头阻止 `WindowServer` 触发 `headroom hint -> 1` 与 `FS+15.0s` 的 `1.20 -> 1.00` 衰减动画（`commitBrightness` 次数 `~240 -> 0`，零 SDR 亮度偏移；避免启用 `wantsExtendedDynamicRangeContent = YES` 引发 `1.20 -> 7.587` 的 1600 nit 闪烁）。
2. **全屏 Direct-to-Display（`displaySync = false`）直设 `maximumDrawableCount = 3`，窗口与 `displaySync = YES` 严格锁定 `2`（[Viewer.mm](../native/mac/Viewer.mm)）**
   - 窗口模式、登录界面、实验态及 `displaySyncEnabled = YES` 下严格锁定 `maximumDrawableCount = 2`（零窗口/VSync 延迟回退；实机探针证实窗口化与 `displaySync = YES` 改 `3` 会分别增加 `+13 ms` / `+9.3 ms`）。
   - 仅在全屏 Direct-to-Display 且 `displaySync = false`（非登录、非实验态）下直接设置 `maximumDrawableCount = 3`，移除运行期 `2 ↔ 3` 迟滞状态机与中途 `[CATransaction commit]` 切换：真机日常交互取证表明，早先要求 `250 ms` 内 `>= 2` 次 `>= 9.0 ms` 阻塞才升 `3` 的策略会在孤立的 `14–76 ms` 触控板/系统 DCP `ASync -> Sync` 瞬跳与 `11.4 ms` ProMotion Async 锯齿碰撞中持续维持 `2` 并覆盖 `_latest` 丢帧；全屏直设 `3` 稳态仅增 `~0.3 ms` `renderMs`，无需中途层提交即可从第 1 帧平稳吸收瞬时 DCP `Sync`、锯齿碰撞、外部亮度渐变及 macOS 14–15 的 `FS+15s` EDR 衰减。
3. **脱离 DOM 的纯 CPU 2D `<canvas>` HUD + 3 槽可复用 Metal 纹理环（[hud-canvas.mjs](../src/renderer/hud-canvas.mjs)、[performance.mjs](../src/renderer/performance.mjs)、[app.mjs](../src/renderer/app.mjs)、[preload.cjs](../src/main/preload.cjs)、[hud-overlay.cjs](../src/main/hud-overlay.cjs)、[Viewer.mm](../native/mac/Viewer.mm)）**
   - 彻底移除 `src/` 内全部 `webContents.capturePage()` 调用；全屏 Direct-to-Display 稳态 1 Hz 指标刷新跳过所有 `#perf-hud` DOM 变更与 `requestAnimationFrame`，改为在脱离 DOM 的离屏 2D `<canvas>`（`getContext('2d', { alpha: true, willReadFrequently: true })`，纯 Skia CPU 软件光栅化）渲染 HiDPI 完整 HUD 卡片并原地 RGBA→BGRA 转换，经非阻塞 IPC 推送至原生层；按钮点击、悬停与滚动继续通过 `URMetalSurface::hitTest:` 透传底层 DOM 保持 1:1 交互对齐。
   - `Viewer.mm` 改用主线程持有的 3 槽可复用 `MTLPixelFormatBGRA8Unorm` 纹理环（`_hudRing[3]` + 原子 GPU 在途计数 `_hudInFlight`），预热后零纹理分配、零 CPU/GPU 竞争、零全屏 `NSWindow`/`CALayer` 提交。
4. **消除全屏 `wifiHint` 误报与隐藏 DOM 触发的 DCP `Sync`（[wifi-diagnostics.mjs](../src/renderer/wifi-diagnostics.mjs)、[performance.mjs](../src/renderer/performance.mjs)）**
   - 真实桌面日常操作中画面静止/停顿产生的 `freezeMaxMs >= 65 ms` 曾被单独判为 `awdl_active`，导致 `wifiHint` 在正常 149 信道下反复翻转并触发全屏隐藏 DOM 重绘与 `media.layout()`（`[CATransaction commit]` + Chromium `SwapBuffers`），引发长达 `202–323 ms` 的 DCP `Sync` 停顿。现已修复 `wifi-diagnostics.mjs` 必须结合真实网络尾延迟抬升才触发 `awdl_active`，同时在 `canvasOverlayMode === true` 下 `wifiHint` 变化仅通过纯 CPU `<canvas>` HUD 重绘推送，零隐藏 DOM 变更与零 `media.layout()` 调用。

### 6.4 真机修复前后实测对照（`WindowServer` / `DCP` 日志 + 逐秒遥测）

验证环境：MacBook Pro（M5 Pro，Liquid Retina XDR `3024×1964 @ 120 Hz`，5 GHz 149 信道 / 80 MHz，4K 120 Hz 全屏 Direct-to-Display `3024×1898`、`displaySync = false`、全程开启 `#perf-hud` 实时 1 Hz 刷新，同步采集 macOS 统一内核日志与逐秒性能遥测）：

| 实测维度 | 修复前（`21-04-47` 电池 / `21-16-35` AC，HUD 开） | 修复后：`FS+15..18s`（`n = 5 s`） | 修复后：环境光前稳态（`FS+1.9..14.9s`，`n = 14 s`） | 修复后：全段稳态（`FS+1.9..26.9s`，`n = 26 s`） |
| :--- | :---: | :---: | :---: | :---: |
| `FS+13..20s` `WindowServer` headroom `commitBrightness` | **`~240`**（`1.20 -> 1.00`） | **`0`**（全屏 `+40 ms` 匹配 `1.2`） | **`0`** | **`0`** |
| 1 Hz HUD 触发内核 DCP `ASync -> Sync` | **每 `1.000 s` 一次**（`16–35 ms`） | **`0`** | **`0`**（连续 15 次 HUD 刷新 `0` 触发） | **`0 / 27` 次 HUD 刷新** |
| `presentFps`（中位 / 区间） | Blip **`40.0–56.0 FPS`**（稳态 `114–118`） | **`118.91 FPS`**（**`118.9–120.0`**） | **`119.84 FPS`**（`118.8–120.0`） | **`118.98 FPS`**（最低 `117.0`） |
| 客户端呈现丢帧 `dropped` | Blip **`91–133` 帧**；稳态 HUD **`1–7` 帧/秒** | **`1` 帧总计**（每秒 **`0–1` 帧**，中位 `0`） | **`1` 帧总计**（`13/14 s` 为 `0`） | `14` 帧总计（中位 `0`，`0–3/s`）\* |
| `renderMs`（中位 / 峰值） | Blip **`16.8–18.4 ms`**（稳态 `2.63–3.84`） | **`2.82 ms`** / `3.00 ms` | **`2.66 ms`** / `2.82 ms` | **`2.79 ms`** / `3.36 ms` |
| `presentWaitMs`（中位 / 峰值） | Blip **`19.2–22.9 ms`**（稳态 `2.83–4.30`） | **`2.93 ms`** / `3.25 ms` | **`2.81 ms`** / `3.00 ms` | **`2.92 ms`** / `3.56 ms` |
| `viewerLoopLagMaxMs`（中位 / 峰值 / `>= 10 ms`） | 稳态 **`18.9–22.6 ms`**（`>= 10 ms` 占 **`35.5%–39.2%`**） | **`1.81 ms`** / `1.89 ms`（`0/5`） | **`1.87 ms`** / `3.54 ms`（`0/14`） | **`1.83 ms`** / **`3.54 ms`**（**`0/26`**） |
| `freezeMaxMs`（中位） | `30.9–44.1 ms`（Blip 峰 `308 ms`） | **`17.16 ms`** | **`18.46 ms`** | **`19.14 ms`** |

- *\*注：上述全段实测在 `FS+15.1 s` 捕获到一次环境光传感器单帧读数（非 headroom 动画，也非 HUD 触发），暴露出初版自适应 `3 -> 2` 回落事务自身会引起单帧 `nextDrawable` 阻塞并形成 `4.0 s` 轻度自激（`FS+19.9..24.9 s` 呈现 `117.0–118.9 FPS`、`1–3` 丢帧/秒、`renderMs 2.8–3.36 ms`）；现已按第 6.3 节移除运行期 `2 ↔ 3` 切换状态机，在全屏 Direct-to-Display（`displaySync = false`、非登录、非实验态）下直接启用 `maximumDrawableCount = 3`（窗口模式、登录态、实验态与 `displaySync = YES` 严格保持 `2`），同时消除 `3 -> 2` 回落自激与真实交互中短暂 `14–76 ms` DCP `Sync` / `11.4 ms` ProMotion 锯齿碰撞掉帧。*
- **全屏 4K 60 Hz 同步复测**：`FS+13..20 s` `WindowServer` headroom `commitBrightness = 0`，15 秒稳态 `59.96 FPS`、`0` 丢帧、`renderMs = 2.98 ms`、`presentWaitMs = 3.21 ms`、`viewerLoopLagMaxMs = 1.77 ms`（峰值 `2.06 ms`）。
