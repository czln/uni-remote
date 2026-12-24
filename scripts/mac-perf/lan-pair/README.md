# 双机局域网组件对照

一台 Apple 芯片 Mac 发送，另一台接收。A 组使用 Uni Remote 编码器与呈现器，B 组使用固定版本的 Sunshine VideoToolbox 编码器与 Moonlight Metal 呈现器。C 用 Uni Remote 编码和 Moonlight 呈现，D 用 Sunshine 编码和 Uni Remote 呈现。四组共用本项目的临时配对、TLS、传输控制、硬件解码、采样及跨机校时。测试包不含完整的 Sunshine 或 Moonlight 客户端。正式应用不包含这些第三方试验组件。

被控端只允许本进程的连续动画窗口，或连续生成的高动态 NV12 帧。没有授权操作系统输入，发送的计时标记不会转换为键鼠事件。接收程序只继承匿名本机套接字，不创建 IP 连接，不读取账户资料。两端 Node.js 进程代管加密连接，测试用 SSH 仅启动与释放一次性发送进程。普通连接和锁屏登录不运行此脚本。请勿在验证系统登录或用户操作时启动实验。

## 复核已取得的数据

使用带有 `lan-pair/` 的完整测量数据包。以下命令从解压根目录通过 Bash 执行，无需网络或图形环境。先核对数据包与 SHA256.txt。

```sh
set -euo pipefail
trials=(prod4{01..08} prod16{01..08} sim19{01..08} sim4{01..08})
python3 -B scripts/mac-perf/lan-pair/results.py lan-pair docs/mac-paired.csv "${trials[@]}" --check
python3 -B scripts/mac-perf/lan-pair/intervals.py lan-pair docs/mac-paired.csv lan-pair/by-second --check
python3 -B scripts/mac-perf/lan-pair/results.py lan-pair lan-pair/pilot.csv pilota01 pilota02 --check
python3 -B scripts/mac-perf/lan-pair/results.py lan-pair docs/mac-paired-cross.csv cross19{01..16} --check
```

每组前两次上报预热。按稳态帧数除以实测时长求 FPS，主机上报和主控上报用各自的采样时长。独立回显按收到回复的时刻对齐报告间隔，剔除主控为合并主机数据等待的 80 ms。UDP 广播、实际视频和控制输入均不使用回显作为时钟。没有回显时保持缺失。每档中位数来自四场，画面、可见帧龄与输入标记的 P95 为每场最后一份近 10 秒的报告。两种呈现器的渲染耗时起点略有差别，跨组优先比较真正的呈现次数、画面延迟与可见帧龄。最后一帧没有生效的统计不能回填为历史峰值。

## 建立独立实验副本

用[主测试文档](../README.md)中的已核验代码版本、机器依赖和开发人员自有的临时工作目录。默认用 Apple 芯片、macOS 14.4 以上、Node.js 22.16 以上和 Python 3.11 以上。接收端另需能在本机运行的 arm64 SDL2 与 FFmpeg。在本次 M5 Pro 上这两个依赖按 macOS 27 构建，链接目标版本警告只涉及该测试端。发送端不使用这两个依赖。先核实 `work/ref` 的上游提交，再运行构建脚本检查引用文件。历史测量包给出实际使用的源码补丁。

```sh
set -euo pipefail
umask 077
ulimit -c 0
bash native/mac/build.sh work/bench/Fixture.dylib fixture
bash native/mac/build.sh work/bench/Window.dylib window
bash scripts/mac-perf/build-local-window.sh --diagnostic
bash scripts/mac-perf/compare/build-window-reference.sh
bash scripts/mac-perf/compare/build-window-reference.sh --synthetic
bash scripts/mac-perf/lan-pair/build.sh --test
node --unhandled-rejections=strict scripts/mac-perf/lan-pair/test.cjs
python3 -B -m unittest discover -s scripts/mac-perf/lan-pair
```

准备已获授权的两台机器。沿用[两机合成源说明](../README.md)中设置的已核实内网数字地址、固定 SSH 主机密钥、`fixture_ssh`、`UR_DESTINATION` 和新的专用 `UR_TEST_DIR`。远端需有同版本 Node.js 原生依赖。请勿把密钥、实际设备资料、授权或应用偏好复制到测试目录。下列命令只列出测试所用的程序白名单，复制前后逐个核对内容。每次更换代码应另用一个新目录。

```sh
[[ "$UR_TEST_DIR" =~ ^/private/tmp/uni-remote-perf\.[A-Za-z0-9]+$ ]]
parts=(work/bench/{Fixture,Window}.dylib work/window-diagnostic/TestWindow.dylib
       work/ref-{window,synthetic}/Reference.dylib
       scripts/mac-perf/{window-host,fixture-host,event-loop-sampler}.cjs
       src/main/{discovery,session,pairing,media-tls,metrics,native-video}.cjs)
shasum -a 256 "${parts[@]}" >work/fixture-LIST
COPYFILE_DISABLE=1 tar -cf - work/fixture-LIST "${parts[@]}" |
  fixture_ssh "cd '$UR_TEST_DIR' && tar -xf - && shasum -a 256 -c work/fixture-LIST"
```

## 运行

确认目标空闲、源屏档位与预期相符。示例中的两个 1440p120 试跑使用合成帧。运行中请保持接收端 2 倍缩放、可显示 2560 × 1600 纹理的可见工作区。不要改变显示设置、切换工作区或最小化。次序、程序退出、首帧、有效回复和采样字段必须都能核对。

```sh
node scripts/mac-perf/lan-pair/run.cjs pilota01 uni uni 1440p120 12
node scripts/mac-perf/lan-pair/run.cjs pilota02 sunshine moonlight 1440p120 12
python3 -B scripts/mac-perf/lan-pair/results.py work/lan-pair work/lan-pair/pilot.csv pilota01 pilota02
```

正式组每场 22 秒。按下表的次序替换四个参数，独立标签为前缀加两位轮次。发送端是本测试所用应用版本，分辨率以实际元数据为准。脚本拒绝覆盖已有结果目录，不更换主屏。两种自有窗口试验需要先独立确认主屏档位，两种合成试验直接按 3840 × 2160、120 Hz 几何参数协商，实际画面按传输尺寸生成。

| 前缀 | 档位 | 场景 | 顺序 |
| --- | --- | --- | --- |
| prod4 | 4k60 | 4K60 自有窗口 | ABBABAAB |
| prod16 | 1600p120 | 2560 × 1600、120 Hz 自有窗口 | ABBA 后 BAAB |
| sim19 | 1980p120 | 3520 × 1980 高动态合成 | BAABABBA |
| sim4 | 4k120 | 3840 × 2160 高动态合成 | ABBABAAB |

另有独立的四组合复测，标签为 cross1901 至 cross1916。统一为 1980p120、22 秒，顺序 ABDC、BCAD、CDBA、DACB。保持与主试验分开，不追加到原 32 行中。

每场只保存 `samples.csv`、`echo.csv`、`info.json`。前者可以在离线报告中作为单场记录导入。按启动时生成的临时身份配对，每场结束销毁身份并核实远端进程已退出。结果不能证明未接显示器时的系统桌面、真实输入、跨重启登录或完整开源应用表现。
