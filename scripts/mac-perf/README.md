# Mac 原生性能测试

[实测结果与限制](../../docs/mac-comparison.md)分别列出应用媒体链路、同机开源分项对照与真实主屏。以下命令从项目根目录执行，用新的工作副本保留旧结果。两个版本的工具、信号源和传输方式不同，请分开汇总。

## 日常会话与主屏复测

进入远端桌面后，在会话栏点「性能」或按 **⌘ ⇧ S** 随时切换面板。关闭面板后继续采样。「导出 CSV」保存本次会话最近 1,800 条采样。核对协商分辨率和刷新率，再比较采集、编码、解码与呈现 FPS、画面 P50/P95 和网络 RTT。静止桌面可能没有新帧，此时查看距末帧时间和有效样本数，缺失的延迟不能按 0 ms 处理。

真实主屏复测先独立连接并确认首帧和键鼠。记录普通桌面、连续滚动、窗口缩放等场景的起止时间与垂直同步状态，跨机测试固定双方显示模式。需要可重复的滚动负载时，可在已连接的被控桌面内执行 `bash scripts/mac-perf/build-stimulus.sh` 和 `work/bench/Stimulus 30`（默认每帧以固定底色重绘以维持 120 Hz 完整帧交付；如需复现仅变换缓存图层的对照，可追加 `--transform-only`）。只对窗口存在期间的样本计算动态帧率。日常采样无需测试窗口。

## 0.4.0 本机自测

使用 Apple 芯片 Mac、macOS 14 及以上、Xcode 命令行工具、Python 3 和 arm64 Node.js ≥ 22.16。窗口测试需要 macOS 14.4 及以上。运行图形测试时登录桌面，保持接收窗口可见，记录显示器刷新率、缩放、电源和网络。结束其他录屏、视频转码及系统「屏幕共享」连接。仅隐藏共享窗口仍会影响结果。

```sh
npm ci
npm run build:mac
python3 -B -m unittest discover -s scripts/mac-perf -p 'test_*.py'
npm run test:mac
npm run test:mac-window
```

`test:mac` 包括原生测试、合成源回环会话、调试面板与首帧丢失恢复，可能保存合成窗口的面板截图。`test:mac-window` 只采集测试进程自己的 768 × 432 点窗口，验证 ScreenCaptureKit 到 Metal 的路径。两者均不验证远端主屏权限、系统登录和键鼠控制。

## 0.4.0 两机局域网合成源

这组开发测试用已有、已核验主机密钥的 SSH 入口启动临时发送端并交换测试身份指纹。控制和视频走应用自己的 TLS 连接。发送端只生成画面并接收计时标记，无需打开系统共享。真实登录验收必须从 Uni Remote 内完成认证，不能用本节的 SSH 入口代替。

在接收端完成上述编译并准备 `Fixture.dylib`。发送端须已有 `/opt/homebrew/bin/node` 及同版 `~/Applications/Uni Remote.app/Contents/Resources/app/node_modules`。把示例改为已授权的用户名和局域网 IPv4 地址，保持以下命令在同一 Bash 会话中运行。每次创建独立的远端目录，只复制所列测试文件。

```sh
set -euo pipefail
bash native/mac/build.sh work/bench/Fixture.dylib fixture
export UR_DESTINATION='tester@192.168.1.10'
fixture_ssh() {
  ssh -T -o StrictHostKeyChecking=yes -o BatchMode=yes -o ForwardAgent=no \
    -o ClearAllForwardings=yes -o UpdateHostKeys=no "$UR_DESTINATION" "$@"
}
UR_TEST_DIR=$(fixture_ssh 'umask 077 && mktemp -d /private/tmp/uni-remote-perf.XXXXXX')
[[ "$UR_TEST_DIR" =~ ^/private/tmp/uni-remote-perf\.[A-Za-z0-9]+$ ]]
export UR_TEST_DIR
COPYFILE_DISABLE=1 tar -cf - work/bench/Fixture.dylib scripts/mac-perf/fixture-host.cjs \
  src/shared/{i18n,i18n-core,i18n-main,cursor}.mjs \
  src/main/{discovery,session,cursor-png,host-display,pairing,media-tls,metrics,native-video}.cjs |
  fixture_ssh "cd '$UR_TEST_DIR' && tar -xf -"
```

下例复现 `final5` 的正序和 `final6` 的倒序。每条命令按 1440p60、1440p120、4K60、4K120 或相反顺序连接四次，每档 15 秒。1440p 的实际画面为 2560 × 1440。四个目录和同名日志应预先不存在。

```sh
export UR_SECONDS=15 UR_OWN_WINDOW=0
UR_RUN=final5 UR_MOTION=1 UR_REVERSE=0 node scripts/mac-perf/loop-run.cjs --lan > work/bench/final5-motion.log 2>&1
UR_RUN=final6 UR_MOTION=0 UR_REVERSE=1 node scripts/mac-perf/loop-run.cjs --lan > work/bench/final6-text.log 2>&1
UR_RUN=final5 UR_MOTION=0 UR_REVERSE=0 node scripts/mac-perf/loop-run.cjs --lan > work/bench/final5-text.log 2>&1
UR_RUN=final6 UR_MOTION=1 UR_REVERSE=1 node scripts/mac-perf/loop-run.cjs --lan > work/bench/final6-motion.log 2>&1
python3 -B scripts/mac-perf/lan-results.py work/bench work/results \
  final5-motion final6-motion final5-text final6-text
```

检查每组 `visibility.json`、日志及每秒 CSV。记录被遮挡、无呈现、启动失败和后台共享等情况，保留异常组，换新组名重测。脚本检查四档首帧记录和采样格式，跳过前两次采样后按实际时长汇总 FPS，延迟分位数取末次滚动窗口。输出为 `work/results/mac-lan.csv` 和 `work/results/mac-sessions/`。超时、窗口状态和外部竞争需另核对。远端进程随连接结束退出，临时目录中的测试文件保留到清理时。

### 可选的双机窗口采集

在同一 Bash 会话中可加入 ScreenCaptureKit 测试。发送端须有已登录的 macOS 14.4 及以上桌面，并能提供实际 3840 × 2160、约 60 Hz 或更高的窗口。以下命令仅采集当前进程的 AppKit 滚动窗口，依次请求 1440p60 和 4K60。检查日志中的 `Application-owned source` 与两档 CSV。窗口尺寸或刷新率不满足要求时应记录失败，结果与合成源、完整主屏各自汇总。

```sh
bash native/mac/build.sh work/bench/Window.dylib window
bash scripts/mac-perf/build-own-window.sh
COPYFILE_DISABLE=1 tar -cf - work/bench/{Window,TestWindow}.dylib scripts/mac-perf/window-host.cjs |
  fixture_ssh "cd '$UR_TEST_DIR' && tar -xf -"
UR_RUN=sustain UR_MOTION=0 UR_OWN_WINDOW=1 UR_REVERSE=0 UR_SECONDS=15 \
  node scripts/mac-perf/loop-run.cjs --lan > work/bench/sustain-window.log 2>&1
python3 -B scripts/mac-perf/lan-results.py work/bench work/window-results sustain-window
```

## 0.4.2 同窗口采集和编码器对照

这里的性能测试只允许应用自己的窗口。完整主屏的登录和键鼠要另外按[无屏验收](../../docs/mac-unattended.md)执行。测试前先在被控机确认当前主屏实际像素和刷新率。以下命令接续上面的同一 Bash 环境，要求已经核实的 `UR_TEST_DIR` 和固定提交的 `work/ref/sunshine`。这份上游实现仅用于本地实验，主应用的构建和分发不包含该库或上游源码。

```sh
npm run build:mac
bash native/mac/build.sh work/bench/Window.dylib window
bash scripts/mac-perf/build-own-window.sh
bash scripts/mac-perf/build-local-window.sh
bash scripts/mac-perf/compare/build-window-reference.sh
COPYFILE_DISABLE=1 tar -cf - work/bench/{Window.dylib,TestWindow.dylib,LocalWindow} \
  work/ref-window/Reference.dylib scripts/mac-perf/window-host.cjs \
  src/shared/{i18n,i18n-core,i18n-main,cursor}.mjs \
  src/main/{discovery,session,cursor-png,host-display,pairing,media-tls,metrics,native-video}.cjs |
  fixture_ssh "cd '$UR_TEST_DIR' && tar -xf -"
```

`Window.dylib` 要求 ABI 102，对照库 `Reference.dylib` 要求 ABI 103。两者都只向 ScreenCaptureKit 请求本进程内容，再核对进程和窗口 ID。控制端只投递计时标记。两端必须保持程序和显示模式不变，接收窗口不得最小化或遮挡。测试日志可能含环境信息，请只导出完成结构检查的 CSV。

```sh
export UR_OWN_WINDOW=1 UR_MOTION=0 UR_REQUIRE_PRIMARY=1 UR_DEFAULT_SERVICE=0
export UR_WINDOW_INTERVAL=auto UR_WINDOW_DISPLAY_LINK=0 UR_WINDOW_OVERSAMPLE=0
export UR_SECONDS=24 UR_CONSTANT_TARGET=1
measure_window() {
  local n="$1" reference="$2" reverse="$3" mode="$4"
  local log="work/bench/capture${n}-window.log"
  [[ ! -e "${log%.log}" && ! -e "$log" ]] || return 1
  UR_RUN="capture$n" UR_REFERENCE_ENCODER="$reference" UR_REVERSE="$reverse" UR_WINDOW_120="$mode" \
    node scripts/mac-perf/loop-run.cjs --lan > "$log" 2>&1 || return 1
  grep -E '^(Window encoder|Application-owned source)| first ' "$log"
}
# 仅在核实主屏为 3840 × 2160、60 Hz 后执行这一组
measure_window 34 0 0 0
measure_window 35 1 0 0
measure_window 36 1 1 0
measure_window 37 0 1 0
```

主屏配置要单独处理。在确认已使用本项目 2560 × 1600、120 Hz 独立主屏后，执行第二组。若未满足条件，应保留失败状态，不把副屏或较低协商值列为通过。开发工具 `bash scripts/mac-perf/build-display.sh --borrow-only` 仅构建受限模式的借用检查器。它只在锁定且仅有本项目虚拟屏时短暂调整主屏。测试前仍需确认没有活动会话，测试后核对原主屏、实际模式、拓扑和恢复状态。

```sh
measure_window 38 0 0 1
measure_window 39 1 0 1
measure_window 40 1 1 1
measure_window 41 0 1 1
python3 -B scripts/mac-perf/lan-results.py work/bench work/window-results capture{34..41}-window
python3 -B scripts/mac-perf/window_pairs.py --revised work/window-results/mac-lan.csv
```

- 不加 `--revised` 对照历史第 22–29 轮。两套结果单列，不能当作同一版混合汇总。A 为本项目编码器，B 为固定上游编码器。汇总先剔除头两行，再用呈现总帧差除以实际时间。最低 FPS 和 P05 取自约一秒的采样区间，低于 95% 目标的比例按区间时长加权。延迟、输入和 RTT 分位数取末次可用窗口，查看逐秒文件以免漏掉中途抖动。
- `UR_CONSTANT_TARGET=0` 使用产品动态码率，配合 `UR_REFERENCE_ENCODER=0` 测试。`UR_DEFAULT_SERVICE=1` 对照系统默认传输等级。`UR_WINDOW_DISPLAY_LINK=1` 通过测试视图的实际显示回调提交滚动图层，若没有回调会报错。`UR_WINDOW_OVERSAMPLE=1` 以两倍提交频率施压，禁止和显示回调模式一起用。双倍提交只用于验证合并和限速。
- `npm run test:report` 在本机隐藏的 Electron 窗口遍历已收录的样本，检查桌面与窄屏宽度、切换样本、导入与错误恢复。浏览器版查看器由 `node scripts/diagnostics/build.cjs` 生成。

### 仅在 Mac mini 内部计时

`LocalWindow` 校验两份同目录测试库的哈希并检查主屏实际模式，最长运行 60 秒。它读取本机匿名套接字对中的完整码流，立即按序反馈，只输出每秒统计。更新任一库后须重建可执行文件。它没有网络监听器，也不做解码、呈现或输入。默认与双倍测试按定时器提交画面，`displayLink` 段按系统回调提交。下例分别在对应的主屏模式上运行，两组之间须先核实实际主屏已切换。

```sh
collect_local_window() {
  local group="$1" profile="$2" seconds="$3" round mode extra
  local out="work/bench/isolated-$group.jsonl"
  [[ ! -e "$out" ]] || return 1
  local order=(timer displayLink)
  [[ "$profile" != 1600p120 ]] || order+=(double)
  for round in 0 1; do
    if [[ $round == 1 ]]; then
      order=(displayLink timer)
      [[ "$profile" != 1600p120 ]] || order=(double displayLink timer)
    fi
    for mode in "${order[@]}"; do
      extra=''
      [[ "$mode" != displayLink ]] || extra='UR_WINDOW_DISPLAY_LINK=1'
      [[ "$mode" != double ]] || extra='UR_WINDOW_OVERSAMPLE=1'
      echo "RUN$round-$mode" >> "$out"
      fixture_ssh "cd '$UR_TEST_DIR' && UR_CONSTANT_TARGET=1 $extra work/bench/LocalWindow $profile $seconds" >> "$out" || return 1
    done
  done
}
collect_local_window e1 4k60 14
# 确认 120 Hz 主屏已就绪后再执行下一组
collect_local_window e2 1600p120 15
python3 -B scripts/mac-perf/local_results.py work/bench work/local-results e1 e2
```

原始样本按段分别去掉前两秒计算汇总。后缀 `Median1s` 表示段内各秒数值的中位数。各段的瞬时 P95 不能用于推算整段所有帧的 P95。历史 D 组仅在隔离测试端显式设置 `UR_WINDOW_INTERVAL=0`，汇总工具据此核实未限帧状态。

## 0.4.0 同机分项对照

### 发送端 M4 编码

需要 Git 及带 H.264、HEVC 解码和 `extractplanes`、`psnr` 滤镜的 FFmpeg。构建脚本检查 Sunshine 提交和编码器源文件。`--hevc` 同时跑 H.264 和 HEVC，`--quality` 临时写入合成码流，正常校验后删除。两种素材各跑四轮，每轮 8 秒。四档目标码率依次为 40、60、60、100 Mbps。

```sh
git clone --no-checkout https://github.com/LizardByte/Sunshine.git work/ref/sunshine
git -C work/ref/sunshine checkout --detach 63ef8c9f4de307356b39a5df3fe466fffc7e6d31
bash scripts/mac-perf/compare/build.sh work/ref/sunshine work/bench
python3 -B scripts/mac-perf/compare/run.py work/bench/compare work/bench/m4busy --seconds 8 --rounds 4 --hevc --motion --quality
python3 -B scripts/mac-perf/compare/run.py work/bench/compare work/bench/m4scroll --seconds 8 --rounds 4 --hevc --quality
```

另测桌面滚动时的并发负载，可在同一台 Mac 已登录的图形桌面执行下列命令。`Stimulus` 仅绘图，编码器持续处理相同的 4K60 合成输入。目录名由操作者记录共享状态，脚本不会开关系统共享。

```sh
bash scripts/mac-perf/build-stimulus.sh
python3 -B scripts/mac-perf/compare/competition.py work/bench/shared-off --seconds 5
```

### 接收端 M5 Pro 呈现

使用 Git 和 Homebrew 的 `sdl2`、`ffmpeg` 头文件及库。构建脚本核对 Moonlight Qt 渲染器和着色器的文件哈希。运行目录必须包含 `present` 与 `vt_renderer.metal`。

```sh
git clone --no-checkout https://github.com/moonlight-stream/moonlight-qt.git work/ref/moonlight
git -C work/ref/moonlight checkout --detach 552bc3b59a2c9afd863a13d564da19d5f2827192
bash scripts/mac-perf/render/build.sh work/ref/moonlight work/render
(
  cd work/render
  unset UR_BIG UR_MOTION
  python3 -B ../../scripts/mac-perf/render/run.py direct --seconds 6 --rounds 4
  UR_BIG=1 python3 -B ../../scripts/mac-perf/render/run.py large --seconds 5 --rounds 2
  python3 -B ../../scripts/mac-perf/render/run.py vsync --seconds 5 --rounds 2 --sync sync
)
```

先核对各轮 `.log` 中的实际渲染尺寸，`direct` 和 `vsync` 应为 1280 × 720，`large` 应为 2304 × 1296。汇总脚本按目录赋予尺寸标签，其他缩放比例的结果须单独标记。将五组 `summary.csv` 放在同一工作副本的 `work/bench/{m4busy,m4scroll}` 和 `work/render/{direct,large,vsync}` 下再执行。

```sh
python3 -B scripts/mac-perf/assess.py work work/results
```

`work/results/mac-components.csv` 给出 16 组编码与 12 组呈现的相对判定。每轮略去首秒。编码 FPS 按稳态时间内实际完成的帧数计算，亮度 PSNR 包含首秒。完整远控体验还需单独检查主屏采集、网络、输入、重连与登录。

## 0.4.3 的复查步骤

### 两种 MacBook 画幅

复用上面的固定提交、已编译的比较工具和空结果目录。发送机上先运行编码对照，输出的两套目录放回汇总机的 `work/bench/` 后执行最后一行。两种分辨率分别为 2560 × 1600 和 3024 × 1964，编码只用 HEVC。

```sh
python3 -B scripts/mac-perf/compare/run.py work/bench/compare work/bench/retina-motion --retina --motion --seconds 8 --rounds 4 --quality
python3 -B scripts/mac-perf/compare/run.py work/bench/compare work/bench/retina-text --retina --seconds 8 --rounds 4 --quality
python3 -B scripts/mac-perf/assess.py work work/results --retina
```

两机合成源沿用本文件前面的已核实 SSH 测试目录和固定指纹交换。报告第 8 节使用 0.4.2 的发送媒体库，每轮记录 21 秒。复现时另记实际测试的构建。用当前版本重编会包含 0.4.3 的调码和采样变更。

```sh
(
  set -eu
  export UR_SECONDS=21 UR_OWN_WINDOW=0 UR_RETINA=1
  for item in 1-motion 2-text 1-text 2-motion; do
    n=${item%-*}
    motion=0
    if [[ "${item#*-}" == motion ]]; then motion=1; fi
    log="work/bench/retina$item.log"
    [[ ! -e "$log" && ! -e "${log%.log}" ]]
    UR_RUN="retina$n" UR_MOTION="$motion" UR_REVERSE="$((n-1))" \
      node scripts/mac-perf/loop-run.cjs --lan > "$log" 2>&1
  done
  python3 -B scripts/mac-perf/lan-results.py work/bench work/retina-results \
    retina1-motion retina2-motion retina1-text retina2-text
)
```

### 同机 TLS 停顿回放

本机需要 Metal、硬件编解码与可见窗口。使用临时测试身份和已认证的 127.0.0.1 视频连接，数据源为高动态 NV12。只有受控组对每个方向增加最少 2 ms 延迟，并在视频发送方向按第 9 节所列时段暂停队列。常规组不增加延迟。示例在空白实验目录运行，产生 20 组、每组两个档位。历史数据的第 1、2 轮自适应使用旧策略，另有第 3、4 轮用新策略。用当前源码执行以下命令时，所有自适应回放均使用当前策略。

```sh
(
  set -eu
  bash native/mac/build.sh work/bench/Fixture.dylib fixture
  bash scripts/mac-perf/compare/build-window-reference.sh --synthetic
  export UR_SECONDS=16
  groups=()
  for round in 1 2; do
    for scenario in normal controlled; do
      for mode in wide tall; do
        variants=(uni sunshine)
        if [[ "$scenario" == controlled ]]; then variants+=(adaptive); fi
        if [[ "$round" == 2 ]]; then
          variants=(sunshine uni)
          if [[ "$scenario" == controlled ]]; then variants=(adaptive sunshine uni); fi
        fi
        for variant in "${variants[@]}"; do
          name="replay$round-$scenario-$mode-$variant"
          [[ ! -e "work/bench/$name" && ! -e "work/bench/$name.log" ]]
          encoder=$variant
          adaptive=0
          if [[ "$variant" == adaptive ]]; then encoder=uni; adaptive=1; fi
          UR_REPLAY_SCENARIO="$scenario" UR_REPLAY_GEOMETRY="$mode" UR_REPLAY_RUN="$round" \
            UR_REPLAY_ENCODER="$encoder" UR_REPLAY_ADAPTIVE="$adaptive" UR_REVERSE="$((round-1))" \
            node scripts/mac-perf/loop-run.cjs --replay > "work/bench/$name.log" 2>&1
          groups+=("$name")
        done
      done
    done
  done
  python3 -B scripts/mac-perf/lan-results.py work/bench work/replay-results "${groups[@]}"
)
```

### 主机计时与低帧区间

用前文的 `measure_window`，将 `UR_CONSTANT_TARGET=0`、`UR_WINDOW_DISPLAY_LINK=1` 和 `UR_WINDOW_OVERSAMPLE=0` 导出到环境。4K 主屏两轮分别执行 `measure_window 52 0 0 0` 和 `measure_window 53 0 1 0`，每档 40 秒。2560 × 1600 主屏实测刷新率为 120 Hz 后，两轮分别执行 `measure_window 50 0 0 1` 和 `measure_window 51 0 1 1`，每档 42 秒。运行前另行设置 `UR_SECONDS`，以主屏核验结果为准。脚本不会更改本机显示设置。

接收端采样周期约 1 秒。主机单独报告本次统计时长、会话内样本序号。主控在采样后额外等待 80 ms 再合并诊断事件，留下控制消息到达的时间，视频呈现和键鼠不等待。主机报告最多保留两份，按收到顺序各使用一次，超过 2.5 秒丢弃。缺号或缺测不得补零。两端采样边界依然可能不同，序号和本机等待时间可用于判断可比性。

```sh
python3 -B scripts/mac-perf/audit_intervals.py docs/mac-sessions > work/mac-stalls.csv
```

这项核查只接受有已知目标的连续动态测试，不用于静止桌面或任意导入文件。从第三次采样开始，按累计呈现帧的差和接收端区间时长计算每段帧率。低于目标 95% 的区间计入低速时长。输出区分传输或视频 RTT 的 P95 超过两个目标帧周期、编码或呈现等待均值超过一个帧周期、相邻行累计重传增加的出现次数和可观测次数。某个区间可有多项同时出现。RTT 使用最近 10 秒数据，时间窗会重叠。区间统计不能替代逐帧时序，不能独自证明因果。

## 0.4.4 复查

### 静态帧恢复和输入计时

`npm run test:mac` 对发送器和接收器分别注入一次丢弃，覆盖第一张和最后一张图像。接收端明确报告没有解码图像且 250 ms 内无更新时，下一次既有心跳仅对普通桌面发出一次恢复请求。被控端要确认序号对应最后一个未被取代的源，并在原采集后 1.25 秒内重新核对会话、主屏与权限。每个实际源最多补一次关键帧，补发间隔至少 500 ms。普通成功解码和会话结束都会释放保留的源。它不会为静态图像周期性补帧。丢弃回调没有抵达、补发再次丢弃、权限失效或超时均可能导致无法恢复。

```sh
bash scripts/mac-perf/still/check.sh --sanitize
node --test test/still-recovery.test.cjs test/history.test.cjs test/input-coverage-ui.test.cjs
```

旧版心跳保持兼容。登录窗口接收端不启用恢复扩展，首次登录组件的反向协议检查不接收扩展字段。所有故障开关只在测试库编译。性能导出的 `inputMatched10s`、`inputSuperseded10s`、`inputExpired10s` 按处理完成时刻滚动统计，`inputPending` 是当前数目。旧记录没有这四项，当前查看器会保留缺测。

### 工作区大窗口

重编 0.4.4 测试库和固定提交的对照编码器，更新前文临时目录中的两套发送端代码。使用前文的 `measure_window` 函数。两组均用系统显示回调、原生 Metal、固定编码目标及响应式视频服务等级，每档 24 秒。每个档位核对实际主屏和测试窗口尺寸，再测对应的一组。脚本只读取自己的窗口，不会安装系统组件。

```sh
export UR_SECONDS=24 UR_CONSTANT_TARGET=1 UR_DEFAULT_SERVICE=0
export UR_WINDOW_INTERVAL=auto UR_WINDOW_DISPLAY_LINK=1 UR_WINDOW_OVERSAMPLE=0
export UR_OWN_WINDOW=1 UR_MOTION=0 UR_REQUIRE_PRIMARY=1 UR_VIEW_SIZE=workspace
# 已核实 3840 × 2160、60 Hz 主屏
measure_window 54 0 0 0
measure_window 55 1 0 0
measure_window 56 1 1 0
measure_window 57 0 1 0
# 已核实 2560 × 1600、120 Hz 主屏
measure_window 58 0 0 1
measure_window 59 1 0 1
measure_window 60 1 1 1
measure_window 61 0 1 1
python3 -B scripts/mac-perf/lan-results.py work/bench work/large-results capture{54..61}-window
python3 -B scripts/mac-perf/window_pairs.py --workspace work/large-results/mac-lan.csv
unset UR_VIEW_SIZE
```

`drawableWidth`、`drawableHeight` 从实际已呈现的 Metal 纹理取得。不从屏幕分辨率或输入推算。程序验证稳态纹理尺寸一致，并拒绝把不同实际输出尺寸混合成一对。做合成负载的主屏模式对照时，使用上面两机合成源的 0.4.4 版本，设置 `UR_VIEW_SIZE=workspace UR_CONSTANT_TARGET=1 UR_OWN_WINDOW=0 UR_MOTION=1 UR_RETINA=1 UR_SECONDS=18`。第 3、6 组保持 4K60 主屏，第 4、5 组复用 1600p120 主屏。第 5、6 组倒序。内置的独立显示器检查工具仅供受控实验，不能用于替代登录或关闭系统保护。

### 大窗口渲染与主屏控制组

沿用「接收端 M5 Pro 呈现」所列的固定提交和依赖。渲染测试窗口使用 1280 × 800 和 1280 × 831 点，要求 2 倍缩放。M5 Pro 构建机上的 SDL 与 FFmpeg 依赖只用于本机，未随应用分发。测试时核对真实纹理，遮挡或尺寸变化会停止该组，保留 `summary.partial`。

```sh
python3 -B -m unittest discover -s scripts/mac-perf/render -p 'test_*.py'
bash scripts/mac-perf/render/build.sh work/ref/moonlight work/render
(
  cd work/render
  python3 -B ../../scripts/mac-perf/render/run.py native-size --retina --rounds 4 --seconds 6
)
python3 -B scripts/mac-perf/assess.py work work/results --retina-present
```

在途帧的独立实验基于 0.4.3，未改变正式程序的在途限制。随 0.4.4 数据包的 `credits/` 目录包含条件表、逐帧相对时间和仅用于 0.4.3 隔离实验副本的测试补丁。按 `credits/README.md` 复算 32 组输出。

### 同步核对独立回显

仅限获准的 Mac 窗口采集实验。给前述 `measure_window` 增加 `UR_WINDOW_PATH_METRICS=1` 时，测试程序在临时身份完成配对和首帧后向同一台私网测试主机发出每约 110 ms 一次的标准 ICMP 回显。每档最多 45 秒。记录仅含本轮序号、相对收到时刻和耗时。退出后停止，不随正式程序分发。第 62、65 轮为 4K60 主屏，第 63、64 轮为 1600p120 主屏。四轮均使用自适应码率、显示回调、工作区大小的接收窗口、每档 38 秒，后两轮为倒序。

在汇总目录放置 `mac-sessions/<组名>-<档位>.csv` 与 `mac-echo/<组名>-<档位>.csv` 两组文件，后者来自各实验的 `echo/` 子目录。用 `python3 -B scripts/mac-perf/echo_windows.py docs` 对齐稳态每秒窗口。以接收端通知界面开始会话的时刻为起点，相邻两个统计时刻分别扣除 80 ms 的诊断回调延后，按回显抵达时间归组。进程调度、时钟误差、差异化调度和边界都有影响。可使用 `--offset -50`、`--offset 50` 复核区间移动后结论是否变化。ICMP 能够独立反映画面停顿时同一路径上其他报文的耗时，单个高值不能证明具体设备或服务故障。

[第 15 节](../../docs/mac-comparison.md)给出各次会话的对齐结果。回显原始表只含相对抵达时刻、序号和耗时。下列复算不需要网络，64 和 66 ms 是对照周期。慢回复按超过 20 ms 统计，组内不足 20 条时不汇总相位宽度。时间戳与 RTT 之差只用于估算对应的发出时刻。以下文件使用从小到大排序、向上取整的 P95。

```sh
python3 -B scripts/mac-perf/echo_windows.py docs > work/echo-windows.csv
python3 -B scripts/mac-perf/echo_phase.py docs > work/echo-phase.csv
cmp work/echo-windows.csv docs/mac-echo-windows.csv
cmp work/echo-phase.csv docs/mac-echo-phase.csv
```

可选的本机信号采样仅使用 CoreWLAN 已连接接口的 RSSI、噪声和发送链路速率。无扫描，不记录无线网络名称或设备地址。指定已知的本机无线接口和 1–240 次采样，每秒一次，无值留空。第 15 节使用 213 次信号采样。无远端视频流的基线使用经授权的同一台 Mac mini，每约 110 ms 一次，解析时只保留回显序号与耗时。

```sh
xcrun clang -fobjc-arc -O2 -framework Foundation -framework CoreWLAN \
  scripts/mac-perf/LinkStatus.m -o work/bench/LinkStatus
work/bench/LinkStatus "$WIFI_INTERFACE" 213 > work/wifi.csv
```

## 0.4.5 采集时序与窗口对照

### 120 Hz 主屏的 60 FPS 输出

先照上文编译本机测试窗口。新档 `LocalWindow 1600p60` 要求主屏仍为 2560 × 1600、120 Hz，固定码率时使用 40 Mbps。它只采集自身窗口，编码后直接读回，并不计入网络或解码。每组 8 次，12 秒一段，统计略去前两秒。可从数据包里的 `cadence/` 复算，包括 0.4.4 原始策略、两份未采用候选与 0.4.5 的时间门控头文件。具体顺序在 `cadence_results.py`，另有 6 段相对回调时间和独立 C++ 重放测试。

```sh
# 以下以项目中的 DATA 指向解压后的测量数据包为例
python3 -B scripts/mac-perf/cadence_results.py "$DATA/cadence" work/phase-results phase1 phase2 phase3 phase4 phase5
cmp work/phase-results/mac-cadence.csv docs/mac-cadence.csv
cmp work/phase-results/mac-cadence-samples.csv docs/mac-cadence-samples.csv
```

### 采集、编码、网络、解码和实际呈现

两台 Mac 使用相同的 0.4.5 窗口测试库和统一的 72 列记录。受控端只加载自己生成的测试画面。接收端仅发送计时标记，另用前述有限的独立回显核对网络。每档 24 秒，固定编码预算，同一套大窗口接收器。与前文一致，切换主屏前须独立确认实验条件并检查还原状态。第 66–73 轮按显示回调更新，先在 4K 主屏，后在 2560 × 1600 主屏。第 74–81 轮按定时器更新，调换主屏与编码器顺序。只替换编码器，其余链路保持相同。无线环境仍会随实际时间变化。

```sh
export UR_SECONDS=24 UR_CONSTANT_TARGET=1 UR_DEFAULT_SERVICE=0
export UR_VIEW_SIZE=workspace UR_OWN_WINDOW=1 UR_REQUIRE_PRIMARY=1 UR_WINDOW_PATH_METRICS=1
export UR_WINDOW_INTERVAL=auto UR_WINDOW_OVERSAMPLE=0 UR_MOTION=0 UR_WINDOW_DISPLAY_LINK=1
# 核实 4K 主屏
measure_window 66 0 0 0
measure_window 67 1 0 0
measure_window 68 1 1 0
measure_window 69 0 1 0
# 核实 2560 × 1600、120 Hz 主屏
measure_window 70 0 0 1
measure_window 71 1 0 1
measure_window 72 1 1 1
measure_window 73 0 1 1
export UR_WINDOW_DISPLAY_LINK=0
measure_window 74 1 0 1
measure_window 75 0 0 1
measure_window 76 0 1 1
measure_window 77 1 1 1
# 恢复并核实 4K 主屏
measure_window 78 1 0 0
measure_window 79 0 0 0
measure_window 80 0 1 0
measure_window 81 1 1 0
unset UR_VIEW_SIZE UR_WINDOW_PATH_METRICS
python3 -B scripts/mac-perf/lan-results.py work/bench work/followup capture{66..81}-window
python3 -B scripts/mac-perf/window_pairs.py --linked-045 work/followup/mac-lan.csv
python3 -B scripts/mac-perf/window_pairs.py --timer-045 work/followup/mac-lan.csv
```

原始汇总见 `docs/mac-window-followup.csv`。保留原有 `docs/mac-echo/`，新增各轮数据置于 `docs/mac-echo-followup/`。用 `python3 -B scripts/mac-perf/echo_windows.py docs --followup` 和 `python3 -B scripts/mac-perf/echo_phase.py docs --followup` 复算。正式程序只在普通会话中记录应用内往返时间，不运行此回显实验。若主机报告补写到上一行，`hostLateMs` 记录其比该行初次生成晚到的毫秒数，其他行该列为空，旧数据不改写。

### 同机编码及呈现组合

与上面的 Sunshine、Moonlight 分项对照共用固定源码、SDL2 和 FFmpeg。主控需用 2 倍缩放，主屏工作区能完整放下 1280 × 800 点的窗口，刷新率支持 120 Hz。先结束其他性能测试，保持窗口完整可见，避免切屏。测试程序拒绝非预期绘制尺寸、显示器变动和不可见窗口。各批次只写入新目录，复查已有文件用 `--check`，无需图形环境或开源组件。

```sh
bash scripts/mac-perf/combined/check-relay.sh
python3 -B -m unittest discover -s scripts/mac-perf/combined -p 'test_*.py'
bash scripts/mac-perf/combined/build.sh
(
  set -eu
  cd work/combined
  python3 -B ../../scripts/mac-perf/combined/run.py paired
  python3 -B ../../scripts/mac-perf/combined/run.py paired --check
  python3 -B ../../scripts/mac-perf/combined/run.py repeat-high --repeat-high
  python3 -B ../../scripts/mac-perf/combined/run.py repeat-high --repeat-high --check
)
```

归档只保留相对计时 CSV 和受限格式的完成记录，按同一目录内的 `summary.csv` 和 `trials.csv` 核对。解压后从数据包根目录分别执行 `python3 -B scripts/mac-perf/combined/run.py combined/paired --check` 和 `python3 -B scripts/mac-perf/combined/run.py combined/repeat-high --repeat-high --check`。初测 40 轮，复测仅含 1600p120 加停顿的两组，各 4 轮。实验跳过了桌面采集和网络，查看解释与限制时见[同机对照](../../docs/mac-comparison.md)。

## 0.4.6 高分辨率选档和采集复查

### 只读检查现有独立屏幕

`bash scripts/mac-perf/display-modes/build.sh --check` 仅执行模拟数据和链接检查。移除 `--check` 后生成独立的 `work/display-modes/InspectModes`，默认不启动，不打进主应用。在专用测试环境分别传入 `--inspect` 和 `--inspect-duplicates` 可对比默认枚举和包含同分辨率模式的枚举。工具只检查已激活、无镜像及旋转的项目虚拟屏，并对比两次读数。没有其他用途。结果用低位到高位的 60/120 Hz 成对位，按 1920 × 1080、2560 × 1600、3024 × 1964、3840 × 2160、3520 × 1980 排列。

在 Mac mini 上默认检查、包含同分辨率模式、再默认检查，三次 `current` 均为 72、`current2x` 为 64。两次默认检查 `available` 均为 null，`issues` 为 8，表示未列出当前模式。中间一次 `available` 和 `available2x` 都是 73。若返回 null，`observed` 和 `observed2x` 只能用于排查不完整列表。其余错误位 1、2、4 依次为枚举失败、无可用桌面和模式参数缺失。独立屏幕启用与否以主应用实际读回结果为准。

### 双机传输与硬件编码

使用上文同机分项中构建的 `compare` 程序，在 M4 上用同一版 FFmpeg 做高动态 HEVC 测试。分辨率为 3456 × 1944、3520 × 1980、3584 × 2016。输出保存相对计时，不保留码流，`--check` 仅能重算时序和检查亮度 PSNR 范围。

```sh
python3 -B scripts/mac-perf/compare/near_4k.py "$PWD/work/bench/compare" work/near4k
python3 -B scripts/mac-perf/compare/near_4k.py --check work/near4k
```

另在主控执行双机合成源实验。使用本版源码，按前文「两机局域网合成源」新建隔离环境。仅在独立的测试目录运行，保留旧数据。以下命令需 Bash，`UR_DESTINATION` 与 `UR_TEST_DIR` 沿用该节。每轮测试三档，直接生成像素，主屏保持 4K60。第一次采集的第 1–4 轮采用开发中固定码率版本，第 5–8 轮采用 0.4.6 自适应版本。按下列命令在当前源码重跑时须单独记录版本。

```sh
(
  set -eu
  unset UR_WINDOW_CA_ANIMATION UR_WINDOW_PATH_METRICS UR_RETINA UR_REFERENCE_ENCODER
  export UR_OWN_WINDOW=0 UR_NEAR_4K=1 UR_SECONDS=22 UR_VIEW_SIZE=workspace UR_DEFAULT_SERVICE=0
  groups=()
  for i in {1..8}; do
    case "$i" in 1|4|5|8) motion=1; kind=motion ;; *) motion=0; kind=text ;; esac
    fixed=0
    if ((i<=4)); then fixed=1; fi
    group="near$i-$kind"
    log="work/bench/$group.log"
    [[ ! -e "$log" && ! -e "work/bench/$group" ]]
    UR_RUN="near$i" UR_MOTION="$motion" UR_REVERSE="$((1-i%2))" UR_CONSTANT_TARGET="$fixed" \
      node scripts/mac-perf/loop-run.cjs --lan > "$log" 2>&1
    groups+=("$group")
  done
  python3 -B scripts/mac-perf/lan-results.py work/bench work/near-live "${groups[@]}"
)
```

### 120 Hz 的三种窗口更新方式

第 21–23 节为基于 0.4.5 的独立实验。数据包 `experiments/README.md` 说明如何在各自的临时副本还原三个实验版本与复核逐帧数据。以下复现连续窗口实验。只在专用环境使用已核实的 2560 × 1600、120 Hz 主屏。实验只采集本进程窗口，不操作外部输入。编译与测试须使用同一组程序和校验过的库。命令不会切换主屏。

```sh
bash scripts/mac-perf/build-local-window.sh --diagnostic
(
  set -eu
  unset UR_WINDOW_DISPLAY_LINK UR_WINDOW_OVERSAMPLE UR_WINDOW_CA_ANIMATION UR_WINDOW_INTERVAL UR_REFERENCE_ENCODER
  export UR_CONSTANT_TARGET=1
  take_set() {
    local group="$1" mode trial=0 file="work/window-diagnostic/cadence$1.jsonl"
    shift
    [[ ! -e "$file" ]]
    for mode in "$@"; do
      trial=$((trial+1))
      printf 'Trial %d %s\n' "$trial" "$mode" >> "$file"
      case "$mode" in
        displayLink) UR_WINDOW_DISPLAY_LINK=1 work/window-diagnostic/LocalWindow 1600p120 15 ;;
        caAnimation) UR_WINDOW_CA_ANIMATION=1 work/window-diagnostic/LocalWindow 1600p120 15 ;;
        timer) work/window-diagnostic/LocalWindow 1600p120 15 ;;
        *) exit 2 ;;
      esac >> "$file"
    done
    python3 -B scripts/mac-perf/window_cadence.py "$file" "work/window-diagnostic/set$group"
    python3 -B scripts/mac-perf/window_cadence.py --check "$file" "work/window-diagnostic/set$group"
  }
  take_set 1 displayLink caAnimation timer timer caAnimation displayLink
  take_set 2 caAnimation timer displayLink displayLink timer caAnimation
  take_set 3 timer displayLink caAnimation caAnimation displayLink timer
)
```

### 连续动画走双机连接

另建前文「同窗口采集和编码器对照」环境，确保使用该实验的 `window-host.cjs` 和 `lan-fixture.cjs`。保留 `work/bench/Window.dylib` 和 `work/ref-window/Reference.dylib`，只额外传送诊断版的测试窗口库。加载时按独立路径选择。以下命令需要上文定义的 `fixture_ssh` 与 `measure_window` 函数。测试前确认没有其他会话或性能任务，且现有主屏符合上述要求。测试后独立复核原始显示排列和主屏。若可见性、模式、时钟或原屏恢复有误，应记录失败。

```sh
(
  set -euo pipefail
  COPYFILE_DISABLE=1 tar -cf - work/window-diagnostic/TestWindow.dylib |
    fixture_ssh "cd '$UR_TEST_DIR' && tar -xf -"
  unset UR_NEAR_4K UR_RETINA
  export UR_OWN_WINDOW=1 UR_REQUIRE_PRIMARY=1 UR_WINDOW_120=1 UR_MOTION=0 UR_DEFAULT_SERVICE=0
  export UR_VIEW_SIZE=workspace UR_WINDOW_PATH_METRICS=1 UR_WINDOW_CA_ANIMATION=1
  export UR_WINDOW_INTERVAL=auto UR_WINDOW_OVERSAMPLE=0 UR_WINDOW_DISPLAY_LINK=0
  export UR_SECONDS=24 UR_CONSTANT_TARGET=1
  measure_window 82 0 0 1
  measure_window 83 1 0 1
  measure_window 84 1 1 1
  measure_window 85 0 1 1
  measure_window 86 1 0 1
  measure_window 87 0 0 1
  measure_window 88 0 1 1
  measure_window 89 1 1 1
  export UR_SECONDS=40 UR_CONSTANT_TARGET=0
  measure_window 90 0 0 1
  measure_window 91 0 1 1
  python3 -B scripts/mac-perf/lan-results.py work/bench work/animation capture{82..91}-window
)
python3 -B scripts/mac-perf/echo_windows.py docs --animation | cmp - docs/mac-echo-animation-windows.csv
```

最后一行只核对已有的独立回显结果。重跑时需使用新目录内的会话 CSV 和对应回显，不能混用既有记录。

## 0.4.8 排队、实际呈现与同步状态

- [4K120 排队](admission/README.md)记录 M4 的编码器队列行为和 M5 Pro 的独立回环复核。[画质复测](fidelity/README.md)只对重新生成的帧评分，不需要桌面录制。
- [稳定性检查](soak/README.md)说明如何从八次重叠导出恢复 1,840 次实际采样。较长的 5,440 条测试程序只通过了合成数据验证。
- [呈现时机试验](lan-pair/README.md)区分默认即时提交、已提供的垂直同步和未采用的显示回调方案。
- `bash scripts/mac-perf/check-admission.sh` 只使用模拟编解码器和匿名本机管道，验证排队压力、提前替换、静态尾帧和断开。加 `--sanitize` 使用 ASan 与 UBSan（关闭泄漏检查），加 `--thread` 使用 TSan。
- `npm run test:report` 验证离线报告兼容旧 76 列、77 列同步状态和历史导入。普通桌面采样从本机图层读回，远端消息不能覆盖该字段。测试用独立原生呈现器不发送该字段，其模式只从单独的固定格式记录确认。

## 0.4.7 双机组件、可见帧龄和导出

[双机组件说明](lan-pair/README.md)给出已核实的发送端文件清单、两种源的边界、主屏前提、图形测试步骤及离线重算指令。A、B 分别为本项目和固定开源编码及呈现实现，不能当作完整产品对照。已有 32 场主试验的档位表会随离线报告生成。诊断面板的 CSV 导入还可检查单场 `samples.csv`。

[串流中导出](export-stream.md)用实际的两个 JS 进程和合成视频核对分批传递、事件循环回调间隔和保存文件。正常会话不会发送测试标记或写入基准数据。控制台认证期间暂停诊断，认证前的帧、标记和诊断不会跨入新的桌面会话。

以下操作只读已保存的测量数据，无需图形窗口或 SSH。先将 `DATA` 指向解压后的完整测量目录。

```sh
python3 -B scripts/mac-perf/loop_evidence.py docs --check
python3 -B -m unittest discover -s scripts/mac-perf/lan-pair
node --unhandled-rejections=strict scripts/mac-perf/lan-pair/test.cjs
node scripts/mac-perf/pressure-replay.cjs "$DATA/lan-pair"
python3 -B "$DATA/experiments047/verify.py"
```

同目录的 `experiments047/README.md` 列明第 25–31 节的独立历史补丁及重算顺序。跳过已被更新帧取代的输出只做实验。发布版仅在 4K120 HEVC 普通会话使用非阻塞的编码完成通知，其他档位和登录画面不变。

## 0.2.0 独立诊断程序（历史数据复现）

这是独立的诊断程序，用于确定 Mac 上各段的能力上限。日常会话不依赖这个程序。测试应用不注册监听端口，不模拟键鼠，不读取其他应用的窗口。原生时序写入标准错误，编码数据只通过私有管道进入 SSH，不保存图像或视频文件。

### 环境和编译

两端为 Apple 芯片 Mac，macOS 14 或更高版本，命令行工具和 Python 3 可用。主控需已有经过主机密钥核对的 SSH 入口，且远端用户就是已登录图形桌面的用户。不要在连接时关闭主机密钥核对。

```sh
bash scripts/mac-perf/build.sh
python3 -B -m unittest discover -s scripts/mac-perf -p 'test_*.py'
```

生成 `work/native/bench.zip` 和本机 `work/native/viewer`。将 zip 解压到被测 Mac 的用户应用程序目录，使其路径为 `~/Applications/Uni Remote Bench.app`。在被测端校验应用签名后由用户打开这个独立应用，按系统提示确认录屏授权。临时签名可能在重新构建后变化。原生应用只向 ScreenCaptureKit 提交属于其自身进程的测试窗口。若没有这个窗口或系统拒绝权限，本次测量失败。

### 运行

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

### 读数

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
