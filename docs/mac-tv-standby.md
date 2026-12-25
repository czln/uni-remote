# LG C2 接线待机验收

对应 [OpenSpec 3.3](../openspec/changes/add-lan-remote-desktop/tasks.md) 的关屏场景。物理拔线、重启后的首次图形登录和 FileVault 分别记录。

**判定对象是电视。** LG C2 原本待机，保持接线。从发起连接、显示认证界面、解锁、恢复桌面、使用键鼠到断开及状态恢复，电视均应保持待机。允许 Mac 持续渲染、正常输出 HDMI 视频和音频。还须有可交互的远程画面，达到原定分辨率、帧率与延迟要求。开机后再关、显示纯黑、仅关闭背光、拒绝连接或只拿到首帧均不通过。

## 验收失败，暂停开发

2026-12-25，按机主要求停止接线待机方案。保留本次失败记录和现有防护。后续物理拔线的无屏测试单独验收，不能据此将本项改为成功。

- **真实连接未通过。** 在 0.4.20 的实际锁屏操作中，机主在 Uni Remote 内解锁并接管原桌面，随后确认电视亮过。Mac mini 的系统 CEC 记录证实它发出开机请求，电视也回报了开机。不能据此断言开机完全由 CEC 引起。
- **已取得关机动作后的电视端回执。** 最后一次 Mac 侧待机请求之后 456 毫秒，来自电视的电源报告是待机。这证明了那个时刻的设备回报。应用退出后的历史观测不能证明下次连接不亮。
- **当前版本只提供防护。** 0.4.23 已移除主动声明用户活动的唤醒路径。已知休眠、未验证隔离时，停止采集和输入，不试切主屏。活动输出同样不能单独证明面板已亮或处于待机。若接线变化导致 HDMI 重新协商，不能用软件拦截结果宣称全程未亮。

## 实机记录

Mac mini M4，macOS 26.5.2。测试时唯一已知实体输出为 LG C2。以下为目标机当地时间。历史日志由 0.4.23 安装后新增的开发工具只读提取，没有重新运行旧版或重新连接桌面。

| 2026-12-24 | 发送方向 | 固定消息 | 含义 |
| --- | --- | --- | --- |
| 23:51:04.813 | Mac → TV | Image View On | 第一轮开机请求 |
| 23:51:04.928 | Mac → 广播 | Active Source | Mac 声明活动输入源 |
| 23:51:07.309 | TV → 广播 | Report Power Status · On | 电视回报已开机 |
| 23:51:18.008 | Mac → 广播 | Standby | 第一轮待机请求 |
| 23:51:18.464 | TV → 广播 | Report Power Status · Standby | 电视回报已待机 |
| 23:51:25.019 | Mac → TV | Image View On | 第二轮开机请求 |
| 23:51:25.134 | Mac → 广播 | Active Source | 再次声明活动输入源 |
| 23:51:25.310 | TV → 广播 | Report Power Status · On | 距第二轮首次开机请求 291 毫秒 |
| 23:57:23.097 | Mac → 广播 | Standby | 按机主要求断开并请求待机 |
| 23:57:23.553 | TV → 广播 | Report Power Status · Standby | 电视端确认待机 |

表内省略重复声明。23:50:59 至次日 00:51:00，合计 6 条 Image View On、6 条 Active Source、2 条待机请求，电视端开机及待机回报各 2 条。另查 23:57:22 至次日 00:58:00，Mac 开机请求和电视回报开机均为 0，电视待机回报为 1。[CEC 消息含义](https://support.pulse-eight.com/support/solutions/articles/30000053359-understanding-cec-opcodes)区分唤醒请求、活动源声明与状态回报。上述毫秒数只是两个已记录事件的时间差，不能用作视频延迟或面板响应时间。

## 能否只禁止唤醒

| 范围 | 实际证据和限制 |
| --- | --- |
| Mac 应用 | [Apple 电源管理头文件](https://github.com/apple-oss-distributions/IOKitUser/blob/main/pwr_mgt.subproj/IOPMLib.h)明确说明声明用户活动会点亮显示输出。[Apple 的 HDMI 说明](https://support.apple.com/zh-cn/108928)确认 M4 mini 内建 HDMI 支持 CEC 联动。停止应用主动唤醒不能屏蔽 macOS 自行发出的开机指令。 |
| Mac 系统 | 26.5.2 与 27.0.1 的显示、电源设置、系统组件中没找到可由普通应用配置的按显示器禁用开机选项。发现了内置设备排除规则，见下方。没有修改系统功能标志、服务或驱动。 |
| LG C2 | [LG 官方说明](https://www.lg.com/us/support/help-library/how-to-turn-your-tv-and-hdmi-devices-on-and-off-together--20155440742723)指出 webOS 6.0 起不再单列 Auto Power Sync，SIMPLINK 同时启用电源联动。[LG 开发者答复](https://forum.webostv.developer.lge.com/t/possibility-of-an-app-to-enhance-hdmi-cec-capabilities/725)未提供面向电视应用的 CEC 控制接口。未核实这台电视的实际固件设置。全局改 SIMPLINK 可能影响其他信源和音响，本轮未改。 |
| 第三方 CEC 控制 | [BetterDisplay](https://betterdisplay.pro/guide/interface-reference/settings/displays/display/device-control/hdmi-cec-and-displaylink/?lang=en-GB)明确区分自身自动化与 macOS 独立处理的联动。其隧道管理存在唤醒后丢信号风险。[MacTV](https://github.com/pengchujin/MacTV/blob/main/Sources/CECCore/CECProtocol.swift)展示了在已启用的通道收发命令。[Linux DRM](https://github.com/torvalds/linux/blob/master/drivers/gpu/drm/display/drm_dp_cec.c)提供 CEC 适配器控制的技术参考，无法据此证明 Mac 能持续拦截系统首条指令。本轮没有探测或写入硬件寄存器。 |
| 仅隔离 Mac 这一路 | [PureLink PT-SP-HD12-48G 原厂手册](https://www.purelink.com/services/technical-support/help-center/manuals/pt-sp-hd12-48g-manual/product-introduction)列出 48 Gbps、4K120 4:4:4、CEC 独立开关。CEC 拨码 1 禁用该段 CEC，EDID 1111 从 OUT1 复制显示能力。隔离双向 CEC 也会移除该路待机联动与回执。没有购买或接入硬件，视频能力还要在真实链路复核。 |

### Mac 端静态检查

核对系统内置 `/System/Library/HIDPlugins/SessionFilters/CoreRCPlugin.plugin/Contents/MacOS/CoreRCPlugin` 的 arm64e 代码。这里只报告与显示电源控制有关的静态关系，没有加载或修改插件。远端核对系统文件，主控端同时使用 REA 的 Mach-O 分析。真实开关机消息来自上面的 macOS 历史日志。

- Mac mini 26.5.2 的插件摘要为 `252dea04d42ce6e725a25d746491eb659a45300062144a2e34aff7c518d213e1`。注册时检查 CEC 系统功能标志，监听显示器睡眠及唤醒。功能标志没有提供按电视或按消息的选择粒度。会话插件的属性写入口返回失败。
- 该版本的 `CoreRCDisplay.updatePolicy` 检查 EDID 属性和 `DisabledEDIDs`。名单由两个厂商常量及五个机型常量构建，没有发现从用户偏好追加条目的路径。27.0.1 对照版本也使用内置表。未在这两版找到能在设备名单中单独保留待机指令的途径。
- 唤醒分支请求成为活动源，睡眠分支另行检查活动源并请求待机。链路重新建立和再次声明活动源也有相关路径。找到的 `cecActiveSourceRecentlySentDuration` 用于最近发送窗口，未见其阻止首次发送。没有依靠延时、黑屏遮蔽或立即补发待机来保证电视不亮。 Mac mini 上的系统、用户及按主机区分的偏好文件中，未检出已配置的 CoreCEC 或 CoreRCPlugin 专用设置。缺少偏好文件不代表所有版本都没有控制能力。
- 主控端 27.0.1 的插件摘要为 `afad62ba94e6dd5c9a3d42ab4671315572fced57cbd40af1eb13f3b1a8e1b0c4`。REA Mach-O 记录 `ev_494d26da5d5185b2e01e635ee42f0b83e94a4c275251107c0611c8fa5638005f` 用于确认镜像和切片。导入清单不保证穷尽。显示设置扩展的资源记录为 `ev_6ea964e72a6a031ea838d1d96e130f888c1dde1149923ba8418bedb509bf3c49`。

## 只读复核

项目根目录下执行。把 `studio-mini` 换成已配置的开发机别名，使用被控端当地起止时刻，开始时刻计入、结束时刻不计入。仅开发者复核需要 SSH 和目标机已有的 Python 3，产品连接不依赖这些工具。

```sh
node scripts/mac-cec-history.cjs studio-mini 2026-12-24T23:50:59 2026-12-25T00:51:00
node scripts/mac-cec-history.cjs studio-mini 2026-12-24T23:57:22 2026-12-25T00:58:00
```

工具先验证当前签名安装包，再在目标机过滤 `corercd` 的电源和活动源消息。只回传时间戳和固定类别，不保存日志正文、设备标识、画面或输入内容。仅将由 TV 发出的 Report Power Status 计作电视回报。Mac 发出的状态、待机请求、无法识别的记录和日志缺失均不能证明待机。多条 CEC 总线时需另行确认来源。历史检查不启动 GUI，不接入桌面，也不替代[运行版本核对](packaging.md#双机测试前的版本核验)。

## 以后若恢复本方向的验收条件

1. 先在与 LG 隔离的接收端验证。确认视频能独立保持所需的像素格式和刷新率，同时核对电视侧总线是否仍收到开机或自动切源消息。Mac 端即使仍有发送记录，隔离器也可能已将消息阻断。
2. 明确区分 CEC 开机和视频恢复本身触发开机。没有可靠隔离证据前，不对待机 LG 发起可能亮屏的对照。不得以禁用所有设备联动来代替单路验证。
3. 确认接线隔离且能独立观测电视状态后，分别记录连接前、认证、桌面接管、操作、重连、断开后的电源状态。隔离 CEC 后无法依赖同一条线收到电视回报，须用电视侧独立观测覆盖全过程，特别是短暂亮屏。
4. 验证真实桌面操作、画面变化、分辨率、60/120 FPS、延迟和丢帧。物理拔线另测。只读阻断、无开机日志和桌面仅输出黑画面都不能完成验收。
