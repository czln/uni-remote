# 高帧率会话的调试面板与历史导出

这些工具用于检查正常桌面会话中的采样开销与保留时长。测试端仅使用临时配对及合成源或测试进程自己的动画窗口。它们不会操作系统键鼠，也不能验证登录、权限或真实用户交互。日常使用无需这些工具，直接在桌面会话中按 ⌘⇧S。

## 离线复算

进入 0.4.8 测量包的解压目录。Python 3.11 以上，无需网络、设备或系统权限。去掉 `--check` 并换成一个不存在的输出目录可以重新生成表格。

```sh
set -eu
python3 -B scripts/mac-perf/soak/analyze.py stability stability/overall win4a win16a win16b win4b --check
python3 -B scripts/mac-perf/soak/rolling.py stability/long01 stability/length --check
python3 -B -m unittest discover -s scripts/mac-perf/soak
```

- 四场双机实测各 120 条记录。win4a 和 win4b 为 4K60，win16a 和 win16b 为 1600p120。A 隐藏面板，B 显示面板。每场先取 8 条预热记录，再按 ABBA 或 BAAB 运行四段，每段 28 条。只在各段第 5 至 28 条统计实际呈现、丢帧和回显。每段第 16、27 条的近 10 秒数据用于取快照中位数。完整结果见 `overall/blocks.csv` 和 `overall/summary.csv`。切换期间仍然采样。
- 本机长测打开面板，使用 2560 × 1600、120 FPS。每 10 次报告采一次内存和界面元素数量。8 次导出的截止序号依次为 30、300、600、900、1200、1500、1800、1840，使用真实的分批读取与序列化入口，由测试程序将结果写入专用目录。到达 1,800 条后仅保留最新的 1,800 条。每次核对重叠记录，允许由已有采样规则向上次最后一条补齐迟到的主机数据，其他历史数据变动会失败。
- `length/buckets.csv` 略去最开始的 40 条，分为 6 段，每段 300 条。时间取原生实际间隔。按第 11 条起每隔 11 条选取一次近期快照，额外要求相邻快照至少隔 10 秒。滚动分位数的中位数不等于整段所有帧合并后的分位数。呈现次数使用累计值之差，丢帧计数直接相加。每次导出的覆盖范围见 `length/exports.csv`。
- `memory.csv` 中主进程、渲染进程的 private 是 [Electron 进程接口](https://www.electronjs.org/docs/latest/api/process#processgetprocessmemoryinfo)返回的私有内存，单位 KiB。另列主进程 JS 堆字节数和页面元素数量。缺失时留空。此记录不包含独立发送进程和全部图形分配，有限时长的增长或稳定都不足以判断是否有内存泄漏。

可选参数 `--extended` 检查 5,440 条记录和 21 次导出。在这次工作中只检查了其合成回归数据。没有采集 5,440 条记录的长会话。

## 从源代码复现本机长测

使用项目提交 `d79cc4f834d6ebd50ba0c53da9f08080d5b6408c` 的独立副本和测量包中的 `experiments047/duration.patch`。DATA 指解压目录的绝对路径，SRC 指项目仓库。准备好与项目锁文件匹配的依赖及当前 Apple 芯片 Mac 的图形桌面。测试使用当前主屏工作区，绘制尺寸须足够。不要在真实控制或认证期间使用。测试不修改系统配置，电脑睡眠、锁屏或前台程序遮挡可能中断实验或改变结果。

```sh
set -eu
umask 077
trial=$(mktemp -d)
git -C "$SRC" archive d79cc4f834d6ebd50ba0c53da9f08080d5b6408c | tar -x -C "$trial"
cd "$trial"
git apply --check "$DATA/experiments047/duration.patch"
git apply "$DATA/experiments047/duration.patch"
npm ci
bash native/mac/build.sh work/native/UniVideo.dylib production
bash native/mac/build.sh work/bench/Fixture.dylib fixture
mkdir -p work/soak
node scripts/mac-perf/soak/start.cjs long01 long
python3 -B scripts/mac-perf/soak/rolling.py work/soak/long01 work/soak/length
```

这里的编译命令使用本地临时签名。已完成的测量直接复用正式签名包中相同版本的接收库。发送器单独在 Node 进程运行，只监听本机回环。首次短测因同进程加载两份同名 Objective-C 类而主动中止，分离进程后的短测仅用于确认流程。两次短测均排除在统计外。

双机测试沿用[组件对照](../lan-pair/README.md)的临时发送端、独立回显及环境参数。用同一测试补丁及匹配的独立主屏、窗口源和接收库，依次运行以下四条指令。每场都要先确认主屏匹配，完成后核实恢复原状。指令不会替你创建主屏。

```sh
node scripts/mac-perf/soak/start.cjs win4a 4k60 ABBA
node scripts/mac-perf/soak/start.cjs win16a 1600p120 BAAB
node scripts/mac-perf/soak/start.cjs win16b 1600p120 ABBA
node scripts/mac-perf/soak/start.cjs win4b 4k60 BAAB
```
