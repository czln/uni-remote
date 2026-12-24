# M4 上的 4K120 编码排队实验

硬件编码器最多可接收两张尚未完成的图像。提交后不能再换成新画面。比较提前把两个位置填满、只用一个位置、短暂等待更新以及只在画面较旧时等待。等待期间始终只保留最新的未压缩输入。没有直接跳过已经编码的参考帧。

## 逐帧原始数据

同一台 Mac mini，生成 12 张固定相位的 NV12 高动态纹理，按 120 Hz 周期轮换。HEVC 硬件编码，3840 × 2160，目标 100 Mbps。每次共 1,020 个计划时隙，包括 2 秒预热、6 秒稳态和 0.5 秒尾段。每组先跑 ABCD 四次试验检查计数，再按 `ABDCBCADCDBADACB` 及其完整逆序各跑一次，正式数据每臂 8 场。预试与正式统计分开。每次都保留未取得名额和迟到的时隙。三组的标签仅在组内比较。

| 参数 | A | B | C | D |
| --- | --- | --- | --- | --- |
| 默认，按计划时刻丢弃 | 立即 | 1 个编码位置 | 等 7 ms | 等 5 ms |
| `--retain`，保留至真实替换 | 立即 | 等 4 ms | 等 7 ms | 等 5.5 ms |
| `--select`，C、D 只在可能更新时等待 | 立即 | 等 4 ms | 选择性等 5 ms | 选择性等 6.5 ms |

等待只影响尚有一个位置可用的情况。以在途帧实际提交和最近一次完成两者较晚的时刻作为参考点，参考点加标称延时得到提交期限。空闲时立即送。选择性等待要求待提交帧到达时间早于参考点，且到期限时将至少经过 7.5 ms。更晚到的新帧可提前提交。所有计时均使用单调时钟，不忙等。

第一组会在下一次预定时刻过期。真实应用要等下一张画面交付才替换旧画面，第二、三组才对应这个行为。两组停源后允许尾帧在 100 ms 内排入编码器。保持到真实替换后，`pastNextDue` 表示跨过下一次名义时刻但仍为最新的完成帧数。每次实际提交不得晚于下一次源画面到达，允许两者在同一微秒。核验实际在途数、提交条件、时间顺序、回调、字节、失败与稳态分母。

- `fps` 取稳态内完成复制的压缩帧数除以 6 秒。码率使用同一个窗口。已计划的稳态输入中，迟到、未提交、硬件丢弃和成功分别计数。
- `captureP95Ms` 取实际源画面到达到压缩数据复制完成。它是对稳态计划时隙中成功编码的帧做统计。另列源画面到达迟延、排队、硬件、复制和计划到完成的分段耗时。未送的帧不会被计作零延迟。
- `arrivalHeldP95Ms` 在整个 6 秒中持续计算最新已编码画面的年龄，以实际源到达时间为起点。未更新时年龄继续累积。`heldP95Ms` 另以名义计划时刻起算。这两项只到编码端，不包含传输、解码或显示。
- `spacingP95Ms` 是相邻压缩帧完成间隔的 P95。`tailDelivered` 核对每场最后一张实际交付的源画面是否完成编码。汇总表对帧数及异常次数求和，其余连续测量取分场中位数。

## 复算

进入测量包解压目录，使用 Python 3.11 以上。以下命令不访问网络或硬件。

```sh
set -eu
p=scripts/mac-perf/admission
python3 -B "$p/results.py" admission/expiry/series admission/expiry/result --check
python3 -B "$p/results.py" admission/retained/series admission/retained/result --retain --check
python3 -B "$p/results.py" admission/selected/series admission/selected/result --select --check
python3 -B -m unittest discover -s "$p"
```

分别将 `series` 换成 `pilot`，`result` 换成 `first` 并加 `--pilot` 可复核预试。对同一帧号序列可另做[离线画质复测](../fidelity/README.md)。编码碰到的性能上限不能直接当作远程桌面呈现帧率。

## 硬件复现

测量包 `experiments047/` 的 `admission.patch`、`timeline.patch`、`selective.patch` 分别对应上表三行。以项目提交 `d79cc4f834d6ebd50ba0c53da9f08080d5b6408c` 为基准，每份补丁用独立目录，不能叠加。示例复现选择性预试。SRC 和 DATA 分别指仓库、测量包解压目录的绝对路径。

```sh
set -eu
umask 077
ulimit -c 0
trial=$(mktemp -d)
git -C "$SRC" archive d79cc4f834d6ebd50ba0c53da9f08080d5b6408c | tar -x -C "$trial"
cd "$trial"
git apply --check "$DATA/experiments047/selective.patch"
git apply "$DATA/experiments047/selective.patch"
bash scripts/mac-perf/admission/build.sh
mkdir work/admission/pilot
for n in 01-A 02-B 03-C 04-D
do
    work/admission/Trial "${n#*-}" > "work/admission/pilot/$n.csv" 2> "work/admission/pilot/$n.txt"
done
python3 -B "$DATA/scripts/mac-perf/admission/results.py" work/admission/pilot work/admission/first --select --pilot
```

编译脚本先做 CPU 测试并核对动态导入。运行程序只根据所选组生成图像，不需要桌面采集或键鼠权限。补丁中可能包含早期的分组专用分析工具，统一复核使用测量包中的 `results.py`。

## 本机闭环与触发判断

测量包中的 `one-mac/` 使用 M5 Pro 同时收发，屏幕上只显示合成源。两种内容分别为高动态画面和滚动文字。固定策略组含 4 次预试和 32 次正式对照。自动判断组仅完成首两个交错块的 8 场，其中每种内容、每臂两场，适合检查是否出现明显回退。只接收完成的两个完整块，不将缺失的 24 场当成数据。

```sh
p=scripts/mac-perf/admission
python3 -B "$p/loopback.py" one-mac/fixed/pilot/raw one-mac/fixed/pilot/result --pilot --check
python3 -B "$p/loopback.py" one-mac/fixed/series/raw one-mac/fixed/series/result --check
python3 -B "$p/loopback.py" one-mac/adaptive/first-eight/raw one-mac/adaptive/first-eight/result --first-eight --check
```

要检查 M4 上记录的帧能否触发实际判断器，可以在 0.4.8 代码目录执行以下命令。也可用单独应用 `gated.patch` 的 0.4.7 目录。DATA 指测量包解压路径。

```sh
set -eu
umask 077
d=$(mktemp -d)
xcrun clang++ -std=c++20 -O2 -Inative/mac scripts/mac-perf/admission-trace.cpp -o "$d/trace"
python3 -B scripts/mac-perf/admission/replay.py "$d/trace" "$DATA/admission/selected/series" "$DATA/admission/detector.csv" --check
```

轨迹只按实际交付的源编号递增。原记录未包含网络信用，因此只能验证对给定排队现象的判断。把全程已在使用等待的 D 轨迹从冷启动回放与真实开启后的保持逻辑分开。不能据此推算真实双机性能。
