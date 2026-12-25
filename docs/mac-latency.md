# Mac 端到端 4K 延迟根因排查与实测优化记录

更新时间：2026-12-26（Asia/Shanghai）。对应 `main` 分支提交 `6a7a053`、`e265a87`、`40b42e1`（基于 Arm B 基线 `8d2918d`）。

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

## 4. 剩余硬件/系统下限与后续演进方向

优化后剩余的每一毫秒均已明确归因：

1. **M4 单核 AVE 编码上限（4K 120 FPS 硬件上限 ~108 FPS）**：
   - `3840 × 2160` 在 M4 单核 AVE 上满频吞吐极限约为 `108 FPS`（当前已跑满 `106–107 FPS`）；若将虚拟屏选为近 4K `3520 × 1980`（1980p），M4 微基准实测可跑满 **`120.00 FPS`（0 丢帧）且 `encodeMs = 8.53 ms`（P95 `8.66 ms`）**，比 4K120 再降 ~7.3 ms 编码耗时。
   - **长会话说明**：`ExpectedFrameRate = 65535` 约在 196,605 帧（~27 min @ 120 FPS / ~55 min @ 60 FPS）后仍可能触发一次 AVE 降档；如需数小时无衰减，可在空闲间隔或关键帧边界做一次平滑编码器重建，并让 `AdmissionTiming` 在 `encodeMs > 16.5 ms` 时自适应降回 `4000 us`。
2. **macOS 窗口化 WindowServer 合成底噪（`renderMs` 约 `7.3–8.5 ms`）**：
   - 窗口化模式下 WindowServer 始终在下一 VSync 统一合成（底噪 ~5.0 ms + 半周期 VSync 相位），且与 Moonlight Qt 在同一 M5 Pro 上的窗口化极限（`7.8–8.5 ms`）一致。
   - 如需把 `renderMs` 进一步打穿至 **`1–4 ms`**，下一步需做**真全屏 Direct-to-Display 独占扫描输出**（全屏时自动隐藏 51 pt 顶部 `.bar`、放宽 `native-video.cjs` `y >= 40` 校验并让无遮罩 `CAMetalLayer` 独占全屏像素）。
3. **Node 媒体 TLS 转发与双 `AF_UNIX` socketpair（约 `1.0–1.5 ms` P50 / `3–5 ms` P95）**：
   - 若追求极限，后续可将媒体 TLS 移入 `UniVideo.dylib` 进程内直连（必须同时消除 socketpair，保留 socketpair 已被 `docs/mac-flash-transport.md` 证明无收益）。
4. **物理 Wi-Fi `awdl0` 底噪**：macOS 隔空投送/接力约每 1.5 s 产生一次 60–85 ms 离信道静默，属 L2 射频行为。

### 明确禁止踩坑项（已通过实测证伪）

- 禁止对 HEVC 启用 `EnableLowLatencyRateControl = @YES`（会切换到 `hevc.rtvc`，硬锁 `54.5 FPS` / `18.2 ms` 同步阻塞）。
- 禁止 4K 切 H.264（`ave.h264` 耗时 `33.4 ms`，上限 `55–58 FPS`）。
- 禁止撤掉 `speed = 2`（`speed = 1` 使 4K120 跌至 `76.3 FPS` / `26.2 ms`）或改 1 槽/3 槽信号量。
- 禁止将 `maximumDrawableCount` 改为 3（+10–12 ms）、默认开启 `displaySyncEnabled = YES`（+9–17 ms）或用 `CAMetalDisplayLink` 驱动帧提交（+36.6 ms）。
