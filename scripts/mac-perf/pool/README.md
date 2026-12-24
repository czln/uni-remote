# M4 硬件编码输入池实验

测量预制画面的 HEVC 编码吞吐，区分等待编码名额、实际提交、压缩回调和复制压缩帧的开销。工具只生成内存中的 NV12 画面，不连接网络、不打开窗口、不采集桌面、不注入键鼠，也不保存图像或码流。使用 Apple 芯片 Mac 和命令行开发工具。从项目根目录执行以下命令。

```sh
bash scripts/mac-perf/pool/build.sh --check
python3 -B -m unittest discover -s scripts/mac-perf/pool -p 'test_*.py'
bash scripts/mac-perf/pool/build.sh
```

`--check` 只编译、运行纯 CPU 自检并检查二进制导入。最后一条命令另生成 `work/encpool/PoolTrial`。这两条构建命令都不会启动硬件编码。实验宏 `UR_POOL_BENCH` 只由此脚本设置。

## 条件

- HEVC，3840 × 2160，120 FPS，目标 100 Mbps，强制硬件编码。12 张相位不同的纹理和色块图在计时前生成并逐字节读回核验，按计划帧序号循环使用。不同池仅比较可见像素，两平面行跨度可以不同。
- `baseline 2` 用独立 IOSurface 池，沿用主应用创建会话时不传入源属性的做法。此基线同样使用预制图。不能直接与完整动态负载比较。
- `iosurface 2`、`iosurface 3` 用独立 IOSurface 池，`vt 2`、`vt 3` 用 `VTCompressionSessionGetPixelBufferPool`。四组创建编码会话时都指定相同尺寸、420v 像素格式和 IOSurface 属性。参数 2 或 3 为本程序准许同时进入编码器的最大帧数，不代表硬件实际并行执行的数量。准入等待仍最多为 0.35 个目标帧周期。
- 编码器的池缺失、尺寸或格式不符、无 IOSurface、映射或读回核验失败时明确退出。该条件应单独标为不可用。不能用另一种输入池的结果代替。

## 采样与核验

下面按正反顺序各运行一遍，输出到新目录。若有条件失败，保留失败记录，已完成且可核对的 CSV 和完成行可在单独目录汇总。每轮以唯一正整数编号，保留相同文件名的 `.csv` 和 `.txt`。

```sh
(
  set -eu
  umask 077
  ulimit -c 0
  out=work/encpool/trials
  mkdir "$out"
  trial() {
    name="$out/$1-$2-$3"
    work/encpool/PoolTrial "$2" "$3" > "$name.csv" 2> "$name.txt"
  }
  trial 01 baseline 2
  trial 02 iosurface 2
  trial 03 vt 2
  trial 04 iosurface 3
  trial 05 vt 3
  trial 06 vt 3
  trial 07 iosurface 3
  trial 08 vt 2
  trial 09 iosurface 2
  trial 10 baseline 2
  python3 -B scripts/mac-perf/pool/results.py "$out" > "$out/summary.csv"
  python3 -B scripts/mac-perf/pool/results.py "$out" --check
)
```

每轮按单调时钟安排 1,020 个时刻。前 2 秒预热，稳态为第 2 秒至第 8 秒前，另运行 0.5 秒以容纳跨界帧。单轮 CSV 的所有时间均为相对于首个计划时刻的微秒数，列为空表示没有这次事件。迟到整帧时不补交，不移动后续计划。完成行以 `POOL` 开头，保存整轮计数及稳态完成数。

| 列 | 定义 |
| --- | --- |
| id、dueUs | 从 1 起的计划序号、固定的 120 Hz 计划时刻 |
| attemptUs、submitUs | 调用本项目编码器前、取得名额并即将调用 VideoToolbox 时 |
| encodedUs、readyUs | 取得有效压缩样本时、复制完整压缩帧后进入输出回调时 |
| dropUs | 编码器回报丢帧时。与有效完成互斥 |
| bytes、key | 完整输出字节数及是否带关键帧参数集。无有效输出均为 0 |

统计按 `readyUs` 落入稳态的全部完成帧计算 `steadyReady`、FPS 和实际码率。按 `dueUs` 落入稳态的 720 个输入统计 `accepted`、`ready`、`late`、`rejected` 和 `dropped`。两种口径覆盖的序号可能不同。后者依次记录准入成功、取得压缩帧、错过整个时间槽、未取得编码名额以及硬件回调丢弃的次数。仅对这批输入中成功完成的帧计算耗时。按计划到尝试、尝试到实际提交、实际提交到压缩回调、压缩回调到复制完成、计划到复制完成分别列出 P50 和 P95，单位为 ms。

循环源用于区分输入池和排队成本，无法代表真实桌面、复杂画面或用户感知延迟。改变并发可能以延迟换吞吐，需同时核对帧率、排队与计划到完成 P95。未测 PSNR，也未证明在 ScreenCaptureKit 路径额外拷贝一次像素有收益。
