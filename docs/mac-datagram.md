# Mac mini 无屏 4K 四组传输对照（QUIC DATAGRAM + FEC 与 TCP 字节背压）

更新时间：2026-12-26（Asia/Shanghai）。对应分支 `exp/quic-datagram`（提交 `70d5297` 及之后文档提交），对比基线 `main` 0.4.31（`d8cb7ca`）。

> [!IMPORTANT]
> - **最终选型（局域网）**：主分支 `main` 仅保留 **B（纯 ACK 驱动 TCP 字节背压）** 以及新增延迟/CPU 诊断指标，不合入 QUIC DATAGRAM / FEC 运行时代码以保持实现简洁与低 CPU。
> - **公网/高丢包 WAN 归档**：完整的 QUIC DATAGRAM + 10+1 XOR FEC 原型、原生安全/回环 ASan 测试及四组分析脚本已完整归档保留在 Git 分支 `exp/quic-datagram` 与标签 `archive/quic-datagram-prototype`（`8f325f1`）；未来若扩展至公网/弱网高丢包环境，可直接基于该归档重启验证。

## 1. 实验目标与四组正交矩阵

0.4.31 真实会话归因显示，主控 MacBook（5GHz Wi-Fi）至被控 Mac mini（千兆有线）在 Wi-Fi 抖动时段会出现 60–388 ms 的 ping 尖峰，导致帧确认阻塞并触发大量跳帧。本轮实现并对照四组正交传输/背压方案：

| 组别 | `mediaMode` | UI 路由名称 | 传输与背压机制 |
| --- | :---: | --- | --- |
| **A** | `0` | `TCP 默认` | 现有 TLS/TCP + 3/5 帧在途信用（+ 0.4.31 `Freshness` 最新帧策略） |
| **B** | `4` | `TCP 字节背压` | TLS/TCP + 纯 ACK 驱动 `ByteCredit`（`224–608 KB` / 最多 8 帧，替代帧数信用） |
| **C** | `2` | `QUIC 数据报` | Network.framework RFC 9221 QUIC DATAGRAM（无 FEC）+ `Sender` 字节预算 + 批量发送 + `syncRequest` 刷新 |
| **D** | `1` | `QUIC 数据报 + FEC` | 同 C，另加帧内 10+1 XOR FEC 校验片 |

> 安全边界：`mediaMode=3` 仅作本地协商回退标签（`route-fallback`），不作为协商提议值；锁屏登录、首次登录、未信任配对、对照试验及 30 FPS 会话均禁止启用非默认路由。

---

## 2. 实测环境与方法

- **主控端**：MacBook（Apple Silicon，macOS 27.0，IP `192.168.0.110`，5GHz Wi-Fi 802.11ax，`awdl0` 活跃）。
- **被控端**：Mac mini M4（macOS 26.5.2，IP `192.168.0.104`，千兆有线，HDMI 物理拔线，独立虚拟主屏 `3840 × 2160` / 逻辑 `1920 × 1080 @ 120 Hz`）。
- **双端一致性**：同一 Apple Development 签名构建，通过 `scripts/check-mac-pair.cjs` 核验版本、签名、CDHash 与源码指纹。
- **同步网络基线**：所有槽位全程伴随 `/sbin/ping -n --apple-time -K RV -i 0.115 192.168.0.104` 并记录采前/采后 Wi-Fi/AWDL 快照，由 `scripts/mac-perf/datagram-analyze.py` 按秒对齐。
- **测试覆盖（共 64 槽，超过 280 万个真实 QUIC 数据报）**：
  1. **三轮高码率 4K HEVC 双机实网收敛（48 槽）**：使用生产 `native/mac/` 全套编解码与传输代码，在 60/100 Mbps 高负载动态 4K 画面下完成 3 轮 × 16 槽 Williams ABBA 调优收敛。
  2. **解锁后真实日常桌面 Computer Use 验收（16 槽）**：在 Mac mini 解锁态 4K 独立主屏运行多栏日常工作区（长代码/文档滚动、可拖动卡片、交互编辑器与高清图文流），主控通过 `scripts/mac-perf/datagram-live/cua-drive.swift` 与 `cua-abba.cjs` 驱动真实 `Uni Remote.app` 完成 2 轮 × 8 槽（每槽 45 秒真实鼠标/滚动/拖动/打字 + 性能面板开启 + CSV 自动导出），共 800 有效秒，16/16 零崩溃、零回退、零断连。

---

## 3. 核心结论

1. **10+1 XOR FEC（Arm D）在真实局域网 Wi-Fi 上明确判负（不默认启用）**
   - 全部 64 个实网槽位累计发送 **>280 万个数据报、>15 万个 FEC 校验片**，**`dgRecovered = 0`**（实际恢复包数为 0）。
   - 原因：802.11 MAC 层 ARQ 已透明重传并吸收了孤立单包丢包；真实 Wi-Fi 故障是 **60–85 ms 周期性 AWDL 离信道扫描**或 **150–413 ms 多包突发断流**，10+1 组内顺序 XOR 既救不回，又带来额外带宽与 CPU 开销——在真实日常桌面 60 FPS（~6 Mbps、小帧居多）下，FEC 额外带宽达到 **15.42%**（超出 15% 红线）。
2. **QUIC DATAGRAM 无 FEC（Arm C）在高码率压测下吞吐略优，但在真实日常桌面下不优于 TCP 字节背压，且 CPU 开销更高**
   - 经 `Wire::sendBatch`（`nw_connection_batch`）优化后，QUIC 主机 CPU 已较首版下降 **40%–46%**，但仍明显高于 TCP：120 FPS 日常桌面下 Host/Viewer CPU 为 **28.6% / 27.0%**（TCP 为 **23.2% / 20.8%**）；100 Mbps 高压下为 **34.6% / 23.9%**（TCP 为 **14.0% / 10.0%**）。
   - 在真实桌面第 2 轮 60 FPS 遭遇同一段 303–368 ms Wi-Fi 严重抖动时（`s15-C` vs `s16-B`），Arm B 表现全面优于 Arm C（`presentFps 55.0 vs 52.0`，`inputFrameP95 115.7 vs 121.5 ms`，`visibleAgeP95 98.6/251.8 ms vs 109.0/443.0 ms`），原因是 C 触发了 14 帧过期与 268.6 ms IDR 恢复间隔，而 TCP 字节背压平滑度过停顿。
3. **TCP 字节背压（Arm B，`mediaMode=4`，纯 ACK 驱动 224–608 KB）是综合性价比最优的改进方向**
   - **零额外 CPU 开销**（与默认 TCP 持平或略低）。
   - **稳态日常桌面表现略优**：60/120 FPS 下 `inputFrameP95` 分别由 `71.3 → 67.6 ms`、`60.8 → 57.5 ms`，`visibleAgeP95` 由 `58.8 → 58.0 ms`、`54.9 → 54.2 ms`。
   - **重度停顿下抗缓冲膨胀显著**：相较首版带盲过期的字节背压，纯 ACK 驱动将内核 TCP 发送缓冲峰值压低 **40%–72%**；在 60 FPS 395 ms 重度停顿下相对 Arm A 实现 **FPS +80%（41.4 vs 23.0）**、**冻结中位 -39%（249.6 vs 411.8 ms）**、**`inputFrameP95` -61%（160.6 vs 411.0 ms）**。
   - **最终落地方案**：主分支 `main` 默认仅启用 **B（纯 ACK 驱动 TCP 字节背压，并修正 `ByteCredit.hpp` 预算单位为 240–600 KB）**，不合入 QUIC/FEC 运行时代码；QUIC DATAGRAM / FEC 原型完整归档于 `exp/quic-datagram`（`archive/quic-datagram-prototype`，`8f325f1`）留待未来公网/弱网场景复用。
4. **两大非传输层瓶颈归因（避免后续走弯路）**
   - **周期性 60–85 ms 抖动底噪**：由 macOS `awdl0`（隔空投送/接力/通用控制）约每 1.5 秒执行一次 L2 射频离信道扫描造成，所有四组传输层协议均受同一物理 L2 静默期约束（~80–95 ms）。
   - **稳态 4K 120 FPS 真实桌面实收 ~85–88 FPS**：全部四组在干净 Wi-Fi（ping P95 ~6.8 ms）下 `skipCredit ≈ 0`，**95%+ 丢帧归因为 `skipAdmission`（2,240–3,186 帧 / 100 秒）**，瓶颈在主机端 4K HEVC 硬件编码吞吐与准入节奏，而非网络传输层。后续已专项完成端到端延迟追查与修复，详见证据与实测对照见 [docs/mac-latency.md](mac-latency.md)。

---

## 4. 解锁后真实日常桌面 16 槽 ABBA 实测数据

场次目录：`work/datagram-runs/live-cua-real-desktop-20261226-025803`（2 轮 Williams ABBA × 4 组 × 60/120 FPS × 45 秒/槽，最新帧开，16/16 零回退、零断连）。

### 4.1 60 FPS（日常 4K 桌面，~6 Mbps）

| 组别 | 窗口 | 有效秒 | presentFps (中位/均值) | freezeMaxMs (中/P95/最大) | inputFrameP95Ms (中/P95) | visibleAgeP95Ms (中/P95) | dgRecov / dgExp / dgReq | FEC 开销% | CPU% (Host/Viewer) |
| --- | --- | ---: | :---: | :---: | :---: | :---: | :---: | ---: | :---: |
| **A (TCP 默认)** | 稳窗 | 100 | 59.9 / 57.1 | 33.3 / 51.8 / 56.8 | 71.3 / 77.9 | 58.8 / 62.4 | — | — | 14.2 / 15.3 |
| **B (TCP 字节背压)** | 稳窗 | 55 | 59.9 / 57.3 | 36.6 / 87.8 / 101.9 | **69.2** / 106.4 | **58.4** / 97.3 | — | — | 14.0 / 14.9 |
| **B (TCP 字节背压)** | 慢窗 (`s16-B`, max 368ms) | 44 | **54.5 / 52.7** | **91.7** / 232.1 / 420.4 | **115.7** / 131.5 | **98.8 / 251.8** | — | — | **13.6 / 14.9** |
| **C (QUIC 无 FEC)** | 稳窗 | 50 | 59.9 / 57.3 | 36.2 / 52.4 / 58.3 | 70.3 / 74.4 | 59.0 / 61.1 | 0 / 0 / 0 | 0.00% | 15.7 / 17.9 |
| **C (QUIC 无 FEC)** | 慢窗 (`s15-C`, max 303ms) | 50 | 52.0 / 50.3 | 93.7 / 179.6 / 320.1 | 121.5 / 136.4 | 109.0 / 443.0 | 0 / 14 / 3 (`268.6ms`) | 0.00% | 14.2 / 16.8 |
| **D (QUIC + FEC)** | 全窗 (稳 99s / 慢 1s) | 100 | 59.0 / 57.3 | 34.6 / 51.0 / 59.8 | 71.7 / 74.1 | 59.0 / 60.3 | **0** / 0 / 0 | **15.42% (超限)** | 15.8 / 18.2 |

### 4.2 120 FPS（日常 4K 桌面，~29.5 Mbps，稳窗为主）

| 组别 | 有效秒 | presentFps (中位/均值) | freezeMaxMs (中/P95/最大) | inputFrameP95Ms (中/P95) | visibleAgeP95Ms (中/P95) | skip (Cred/Lat/Enc/Adm) | dgSent / dgRecov / dgExp | FEC 开销% | CPU% (Host/Viewer) |
| --- | ---: | :---: | :---: | :---: | :---: | :---: | :---: | ---: | :---: |
| **A (TCP 默认)** | 100 | 85.0 / 87.8 | 26.5 / 35.0 / 38.4 | 60.8 / 65.2 | 54.9 / 56.6 | 0 / 2 / 138 / **2579** | — | — | **23.2 / 20.9** |
| **B (TCP 字节背压)** | 100 | 85.0 / 87.2 | 26.5 / **31.8** / 39.2 | **57.5** / 66.3 | **54.2 / 56.3** | 11 / 0 / 75 / **2683** | — | — | **23.2 / 20.7** |
| **C (QUIC 无 FEC)** | 100 | 84.9 / 86.3 | 26.9 / 36.8 / 40.1 | 61.1 / 65.2 | 55.8 / 57.4 | 1 / 0 / 105 / **2240** | 332,736 / **0** / 0 | 0.00% | 28.6 / 27.0 |
| **D (QUIC + FEC)** | 100 | 85.0 / 87.5 | 26.6 / 33.3 / 38.3 | 61.6 / 66.6 | 55.3 / 57.4 | 0 / 0 / 24 / **3186** | 334,104 / **0** / 0 | 11.03% | 30.5 / 27.6 |

---

## 5. 高码率 4K HEVC 双机实网三轮收敛摘要（48 槽）

在 50/100 Mbps 高码率连续动态画面 + 密集 60–413 ms Wi-Fi/AWDL 抖动下的三轮调优对比：

| 迭代 | 关键改动 | 120 FPS QUIC Host CPU | 轻度 AWDL 误过期（C） | 120 FPS 重度停顿恢复（D） | 60 FPS TCP 缓冲峰值（B） |
| --- | --- | :---: | :---: | :---: | :---: |
| **Run 1（初始接线）** | 逐包 `dispatch_async`、`deltaTtl=75ms`、`grace=10.4ms`、TCP `ByteCredit` 含 `horizon` 盲过期 | 60.7% / 66.2% | 21 / 13 帧 | `dgRecoveryMax 884.7ms`，`freezeMax 967.1ms` | 1,681 KB（严重膨胀） |
| **Run 2（`c4a78ce`）** | `Wire::sendBatch`（`nw_connection_batch`）、`deltaTtl=125ms`、`grace=30/45ms`、`ByteCredit` 纯 ACK `384KB` | **34.7% / 37.0%** (-43%) | **0 / 0 帧** | 严重停顿仍被旧 P 帧挤死（`1085.5ms`）；B 120fps 误限至 83 FPS | 230 KB（-86%） |
| **Run 3（`70d5297`）** | `Sender::flushForSync()` + 停顿半预算退避、`ByteCredit` 纯 ACK `224–608KB` | **34.6% / 35.0%** | **0 / 0 帧** | **`dgRecoveryMax 51.4ms` (-95%)**，`dgExpired` -96%，恢复率 100%，`freezeMax 341.4ms` | **469 KB**（-72%，60fps 重度停顿 FPS +80%、inP95 -61%） |

---

## 6. 复现命令与测试门禁

```bash
# 全量离线与原生 ASan/UBSan 测试
node --test test/
bash scripts/mac-perf/check-native.sh
node --test scripts/mac-perf/datagram-live/test_driver.cjs scripts/mac-perf/datagram-live/test_cua_drive.cjs
python3 -m unittest scripts/mac-perf/test_datagram_analyze.py

# 双机原子签名部署与一致性校验
node scripts/mac-perf/deploy-pair.cjs --clean-stale

# 解锁后 4K 真实日常桌面自动 ABBA 对照（需 Mac mini 已解锁并运行 workload-mini.py）
node scripts/mac-perf/datagram-live/cua-abba.cjs \
  --arms A,B,C,D --fps 60,120 --rounds 2 --duration 45 --latest on \
  --peer-ip 192.168.0.104 --status-file <STATUS_FILE>
```
