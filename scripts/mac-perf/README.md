# Mac 原生性能测试

这是独立的诊断程序，用于确定 Mac 上各段的能力上限。日常会话不依赖这个程序。测试应用不注册监听端口，不模拟键鼠，不读取其他应用的窗口。原生时序写入标准错误，编码数据只通过私有管道进入 SSH，不保存图像或视频文件。

## 环境和编译

两端为 Apple 芯片 Mac，macOS 14 或更高版本，命令行工具和 Python 3 可用。主控需已有经过主机密钥核对的 SSH 入口，且远端用户就是已登录图形桌面的用户。不要在连接时关闭主机密钥核对。

```sh
bash scripts/mac-perf/build.sh
python3 -B -m unittest discover -s scripts/mac-perf -p 'test_*.py'
```

生成 `work/native/bench.zip` 和本机 `work/native/viewer`。将 zip 解压到被测 Mac 的用户应用程序目录，使其路径为 `~/Applications/Uni Remote Bench.app`。在被测端校验应用签名后由用户打开这个独立应用，按系统提示确认录屏授权。临时签名可能在重新构建后变化。原生应用只向 ScreenCaptureKit 提交属于其自身进程的测试窗口。若没有这个窗口或系统拒绝权限，本次测量失败。

## 运行

以下以已授权 SSH 别名 mini 为例。在主控上为本次测试创建一个专属临时目录，放入中转脚本。不要与其他用户共用目录。

```sh
workdir=$(ssh -o StrictHostKeyChecking=yes -o BatchMode=yes mini 'mktemp -d /private/tmp/uni-remote-perf.XXXXXX')
scp -o StrictHostKeyChecking=yes -o BatchMode=yes scripts/mac-perf/relay.py "mini:$workdir/"
python3 scripts/mac-perf/run.py mini "$workdir" capture-1440 measure 2560 60 12 low 40
python3 scripts/mac-perf/run.py mini "$workdir" capture-4k measure 3840 60 12 low 70
python3 scripts/mac-perf/run.py mini "$workdir" pure-120 generated 2560 120 6 low 40
```

每次只运行一组。主控先初始化查看器，收到就绪标志后才请求远端发送。初始化超时不会触发远端采集。参数依次为已核对的主机、远端工作目录、本机结果名、信号源、宽度、请求帧率、时长（秒）、编码模式、目标码率（Mbps）。已有同名结果时应选新名称。

- `measure` 用 ScreenCaptureKit 采集自己的滚动窗口并用 VideoToolbox 编码。关闭窗口可停止。屏幕共享、显示刷新率、缩放及其他编码器的并发使用都会影响结果。
- `generated` 直接合成 NV12 像素缓冲，跳过窗口和系统采集。只反映特定内容的处理能力，不能代替真实主屏测试。
- `low` 要求低延迟码率控制，`standard` 使用常规实时路径。两种都要求硬件编码，某些编码器不返回独立的硬件状态属性。应用为避免无界排队，最多同时保留三帧待编码输入。不能把跳过帧和编码器丢弃帧相加后再重复计算。

仅测采集与编码时可在被测机执行下面的命令，不传入 FIFO。数据仅含测试概要。

```sh
open -n -W --stderr "$PWD/bench-run.log" "$HOME/Applications/Uni Remote Bench.app" --args --measure 2560 60 12 low 40
```

## 读数

每次传输测试在本机 `work/native/` 下生成同名 JSON 和 CSV。只写入相对时长、计数和参数。前一秒不计入接收端稳态统计。发送端结果包含启动阶段。每帧各字段的关系如下。

| 字段 | 计算范围 |
| --- | --- |
| displayOffsetMs | 采集回调减源显示时刻的带符号差。负数表示系统给出的时刻晚于回调 |
| captureMs | 源显示时刻至采集回调。源时间缺失或在回调之后则为空 |
| encodeMs | 交给 VideoToolbox 至收到压缩帧，包括排队 |
| relayMs | 编码回调至接收完整帧。包含私有管道、SSH、局域网及进程调度 |
| decodeMs | 接收完整帧至解码回调 |
| renderMs | 解码回调至 Metal 报告的实际呈现 |
| captureCallbackToPresentMs | 发送端采集回调至主控呈现，跨机估算 |
| sourceToPresentMs | 源显示时刻至主控呈现，跨机估算 |
| presentIntervalMs | 本次与上一次呈现间隔，间隔的长尾反映卡顿 |

每轮的 `displayValidCount` 记录可用的源时间戳数。只要有一帧缺失或时序颠倒，接收端 JSON 就不汇总该轮的 `captureMs` 和 `sourceToPresentMs`。逐帧数据保留带符号差值，发送端概要中的 -1 表示缺少有效统计。合成缓冲不提供源显示时刻。接收端 FPS 是首个输入帧一秒以后呈现的帧数除以剩余输入时间，包含末尾有输入但未呈现的时间，短窗口会有约一帧的边界误差。

脚本会核对完整的编码输出与接收计数，以及解码帧的呈现、替换、未显示和错误计数。手动取消或计数不一致时，不会把该轮写成通过的样本。原生工具的发送端速率使用首末编码输出回调之间的差值，首帧字节不计入码率。本轮历史数据使用的早期算法见 `docs/validation.md`。当前写入管道发生在编码回调中，接收阻塞可能使后续回调延迟。

两端使用单调时钟，在传输前后分别采样 30 次，使用最小 RTT 对应的中点估算偏移并线性插值。结果同时报告两次最佳 RTT 中较大者的一半与两次偏移变化。链路不对称、进程调度和睡眠都会影响这个估计。SSH 管道与应用的实际媒体通道不同，不能把这个实验当成发布包成绩。各段的百分位数不能直接相加，指标不包含鼠标轮询、操作系统投递和屏幕发光过程。
