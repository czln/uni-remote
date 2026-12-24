# 4K120 准入试验的离线画质复核

先完成并核验同机准入试验，再按其逐帧 CSV 重放。此工具只测相同采集编号序列在下一次编码时保留的图像细节。它不能还原前一轮未保存的码流。重新编码的墙钟耗时、生成文件速度和离线解码速度均不得用于 FPS 或延迟结论。

## 测量条件

- 必须有完整的 1,020 个源时隙，间隔按 120 FPS 计算。严格核对编号、相对时钟、完成状态与首个关键帧。跳过原先未获编码名额或到得太迟的时隙。遇到提交后硬件丢弃的记录即报错，这种情况可能改变码率控制状态。
- 复用正式版的 `Encoder` 和硬件 HEVC 编码器。尺寸 3840 × 2160，目标 100 Mbps。用原始编号提交，保留丢帧后的时间戳间距，原记录标为关键帧的输入要求同步。离线等待硬件处理完所有获准的输入，重放时不再按原有的墙钟时刻触发准入策略。
- 两种输入均只在内存生成 12 张 8 位视频范围 NV12 图像，轮换相位为 `(id - 1) % 12`。`motion` 直接使用准入试验的纹理与移动面板。`text` 采用自主构造的 5 × 7 数字、滚动行、固定工具栏和移动面板。文字组沿用纹理试验的获准时隙，不能说明真实文字负载下会得到哪些时隙。
- 压缩数据只放在内存，向量容量合计上限 256 MiB。编码彻底结束后才逐帧调用硬件 HEVC 解码。同步回调必须恰好返回一张尺寸、格式、时间戳均符合预期的图像。任一帧失败则整组无效。
- 预热和尾段也必须解码，但只给计划落在第 2 至 8 秒左闭右开区间的已完成输入评分，对应编号 241–960。未获准输入对视觉连贯性的影响请查原始准入试验的跳过比例和时间加权帧龄。

## 建立和复核

在基线代码目录下运行。默认构建只执行 CPU 自检和导入项核对，硬件测试由操作人员另行启动。`build.sh --check` 不保留二进制。编译只依赖 `native/mac/Encoder.hpp`、`native/mac/Encoder.mm`、`native/mac/EncoderWake.hpp` 与 `scripts/mac-perf/pool/Trial.hpp`。分析使用相邻的 `pool/results.py`。

```bash
bash scripts/mac-perf/fidelity/build.sh
python3 -B -m unittest discover -s scripts/mac-perf/fidelity
```

以下示例使用准入试验的四个预试轨迹。换用较长序列时按预先选定的顺序列出完整文件名前缀。每次使用空目录，任何一场退出非零都须单独检查，不可混入统计。

```bash
set -eu
umask 077
ulimit -c 0
traces=work/admission/pilot
raw=work/fidelity/raw
output=work/fidelity/output
mkdir "$raw"
for name in 01-A 02-B 03-C 04-D; do
    for pattern in motion text; do
        work/fidelity/Replay "$pattern" < "$traces/$name.csv" \
           > "$raw/$name-$pattern.csv" 2> "$raw/$name-$pattern.txt"
    done
done
python3 -B scripts/mac-perf/fidelity/results.py "$traces" "$raw" "$output" 01-A 02-B 03-C 04-D
python3 -B scripts/mac-perf/fidelity/results.py "$traces" "$raw" "$output" 01-A 02-B 03-C 04-D --check
```

只复核一种素材时，可在两条分析命令中都加 `--pattern motion` 或 `--pattern text`。原始结果目录只允许列出的对应 CSV 与 TXT。重算时无需访问硬件或网络。程序不接收任意媒体文件，不调用屏幕采集、输入、窗口或网络接口。

## 指标

`trials.csv` 每行对应一场和一种输入。`summary.csv` 按组和素材取各场指标的中位数，`scored` 列累加实际评分帧数。

| 列 | 解释 |
| --- | --- |
| `yPsnr`、`uvPsnr` | 所有评分帧合并平方误差后计算 10 log₁₀(255² × 采样数 ÷ 平方误差和)，单位 dB，越高越好。UV 合并两个交织通道，采样数为 Y 的一半。两者均按 8 位编码值满幅 255 计算，只取有效像素，忽略每行填充。 |
| `edgeMAE` | 原图中亮度与左侧或上侧邻点至少相差 64 的像素，按每个位置至多一次计入。分母为全部边缘像素数，分子为这些位置的绝对亮度误差和。越低越好。 |
| `edgeMAEP95` | 每张评分帧各求一次边缘平均绝对误差，取升序第 ⌈0.95 × 帧数⌉ 项。 |
| `phaseMin`、`phaseMax` | 各相位实际获评帧数的最小值和最大值。不同策略可能让不同难度的相位出现得更频繁。 |
| `nominalMbps` | 离线重编码字节数 × 8 ÷ 6,000,000，分母对应原计划的 6 秒。它用于核对码量变化，不反映传输带宽或重放耗时。 |
| `byteDeltaPct`、`sameSizePct` | 同素材重编码与原记录的总字节变化率、逐帧字节数相同的比例。字节数相同不保证码流或图像相同。文字素材没有同内容的原记录，这两列留空。 |

本测量不能替代真实主屏、文字可读性、输入延迟、显示缩放和网络卡顿的验收。
