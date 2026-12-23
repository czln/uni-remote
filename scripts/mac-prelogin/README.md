# Mac 登录窗口一次性预检

这个工具仅供管理员判断首次图形登录前的系统能力。它没有网络、画面采集、键鼠控制、授权请求或登录功能。它不能解锁 FileVault，也无法帮助用户登录。

[Apple TN2083](https://developer.apple.com/library/archive/technotes/tn2083/_index.html) 区分了 `LoginWindow` 和用户桌面的 `Aqua` 环境。[Apple 预登录代理示例](https://developer.apple.com/library/archive/samplecode/PreLoginAgents/Listings/Read_Me_About_PreLoginAgents_txt.html) 说明前者会以 root 运行，登录时退出，快速切换用户时也可能启动。两份资料均为历史文档。需要在目标系统验证实际行为。

## 离线构建

在 Apple 芯片 Mac 上使用普通用户运行。需要 Command Line Tools、Node.js 和 Python 3。

```sh
bash scripts/mac-prelogin/build.sh
```

构建会编译并测试会话标志解析器，运行只读结果测试，制作软件包后离线解包，校验路径与权限、配置、文件字节、导入符号、架构及签名。默认使用临时签名。仅在获得开发者明确许可时，可为上述命令加 `--sign-development`，用唯一可用的 Apple Development 身份给原生工具签名。两种构建都不会安装、注册、发起授权、启动预检或连接其他设备。

输出为 `work/readiness/Uni-Remote-LoginWindow-Readiness.pkg` 及同名 `.sha256`。**安装包容器未签名、未公证**。开发签名只覆盖原生工具。管理员应通过可信来源取得散列和文件。若系统拒绝安装，请停止测试并保留原有安全策略。

## 管理员确认后测试

1. 在安装前确认设备所有者已明确同意系统级安装、退出登录或重启，并确认有办法恢复访问。不要只依赖本工具操作无屏设备。先检查软件包和以下两个安装路径，遇到已有的链接、非预期文件、额外访问控制列表或非系统所有的目录时应停止。
2. 管理员通过 macOS「安装器」亲自确认。软件包仅安装以下两项，没有安装脚本。系统按 `LimitLoadToSessionType=LoginWindow` 和 `RunAtLoad=true` 启动，`KeepAlive=false`。
   - `/Library/LaunchAgents/local.uniremote.readiness.plist` 为 root:wheel，0644。
   - `/Library/PrivilegedHelperTools/local.uniremote.readiness/SessionReadiness` 为 root:wheel，0755。专用目录同属 root:wheel，0755。
3. 选择经批准的测试时机。若目标是重启后的首次图形登录，应先重启，避免退出登录或快速切换用户提前消耗唯一一次采样。登录后再检查结果。本工具无法判定是否曾发生磁盘解锁，单次采样也无法区分本次启动中首次与后续图形登录。
4. 检查完成后，管理员在已登录的桌面通过 Finder「前往文件夹」删除上面的 plist，再检查并删除专用的 `local.uniremote.readiness` 目录。该目录内只应有工具本身和本次的 `result.json` 或 `.pending`。不要删除父目录。移除文件后，系统可能保留安装收据。

## 结果解释

每次安装最多采样一次。工具拒绝非 root 或非 launchd 直接启动，检查根目录下各级目录的所有者、权限、访问控制列表及链接。它独占创建 `.pending` 标记，等待会话信息最多约两秒，进程设置了八秒超时。结果以独占原子改名方式保存。即使其他登录窗口再次触发启动，遇到旧结果或中断标记也会立即退出。仅重新安装不会清除旧结果。重新测试前应先完整移除旧安装。

结果位于专用目录的 `result.json`，root:wheel 0644，本机用户可读。仅有七个布尔量。没有账号、凭据、设备标识、截图、输入内容、日志或显式时间戳。

- `available` 表示系统提供了可验证的两个会话标志。`console` 表示在当前控制台，`loginDone` 表示本次图形会话已完成登录。只有 `available && console && !loginDone` 时才会进行其余四项预检。若会话信息不可用、发生切换或条件不符，其余四项均为 false，此时无法判定权限。
- `screen`、`canPost`、`accessibility` 分别来自 [屏幕采集预检](https://developer.apple.com/documentation/coregraphics/cgpreflightscreencaptureaccess%28%29)、[事件投递预检](https://developer.apple.com/documentation/coregraphics/cgpreflightposteventaccess%28%29) 和 [辅助功能信任检查](https://developer.apple.com/documentation/applicationservices/1460720-axisprocesstrusted)。`display` 表示存在活动主屏。所有权限结果只反映此工具在采样时的身份与环境。即使全部为 true，也无法证明应用能显示登录画面、投递输入或完成登录。
- 应用的 `readLoginReadiness()` 仅接受格式、所有者、权限和文件类型正确的结果，并检查文件修改时间是否在本次启动内。返回 `current` 时才提供布尔量。`missing` 表示没有结果，可能尚未运行或运行中断。`stale` 表示结果过期。`invalid` 表示无法信任。系统时钟异常时应重新验证。结果仅供诊断，严禁据此开启连接或授予权限。
