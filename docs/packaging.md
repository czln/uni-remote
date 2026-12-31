# 本地构建分发包

在 Apple 芯片 Mac 上使用原生 arm64 版 Node.js 22.16 或更新版本，并安装 Xcode 命令行工具。预留约 2 GB 可用空间。项目采用 Electron 的[手工打包方式](https://www.electronjs.org/docs/latest/tutorial/application-distribution)，每个平台都包含 Electron、应用代码和运行所需的依赖，接收端无需另装 Node.js。

只分发 Mac 版本时，在仓库根目录运行 `npm ci`、`npm test` 和 `npm run package -- --mac`。完成后在 `dist` 中运行 `shasum -a 256 -c SHA256-macOS.txt`。

## 双平台构建

先在 Windows x64 的同一份源码上构建两个原生组件。下例使用 Visual Studio 2022 和静态 /MT BoringSSL，按本机安装路径调整 `BORINGSSL_ROOT`。

```powershell
cmake -S native/win -B work/build-win -A x64 -DBORINGSSL_ROOT="D:/Programes/boringssl-install"
cmake --build work/build-win --config Release --target stage_windows_runtime
Get-FileHash -Algorithm SHA256 -Path .\work\native\UniVideo.dll, .\work\native\UniRemoteService.exe
```

默认构建也会执行 `stage_windows_runtime`。它会创建 `work/native` 并复制两个组件。把本次构建生成的 `UniVideo.dll` 和 `UniRemoteService.exe` 一起复制到打包 Mac 的 `work/native/`，运行 `shasum -a 256 work/native/UniVideo.dll work/native/UniRemoteService.exe` 与 Windows 输出逐项核对。

在打包 Mac 的仓库根目录执行以下命令。已有完整且与锁文件匹配的依赖时可跳过 `npm ci`。

```sh
npm ci
npm test
npm run package
```

双平台打包会先暂存并核对两份 Windows x64 文件。任一组件缺失、为空、为符号链接或文件类型错误都会中止打包。压缩后再按固定清单检查 ZIP 中的文件。若保留了其他批次的清单，请以当前批次的校验结果为准。

## 产物

| 路径 | 用途 |
| --- | --- |
| `dist/Uni Remote.app` | 本机直接测试。再次构建前先退出此副本。 |
| `dist/Uni-Remote-<版本>-macOS-arm64.zip` | 默认使用标准模式。Apple 芯片、macOS 14 起可使用原生视频。开发签名版在应用内附带首次登录选项，解压与普通启动都不会安装服务。 |
| `work/first-login/unified/Uni-Remote-First-Login.pkg` | 可选的离线部署检查包，保留给开发和管理员审核。常规安装使用上面的 ZIP，设备授权只在设置中办理。 |
| `dist/Uni-Remote-<版本>-Windows-x64.zip` | 双平台构建时生成。完整解压后，从 `Uni Remote` 文件夹启动 `Uni Remote.exe`。保留所有 DLL、`resources` 和 `locales`。 |
| `dist/SHA256SUMS.txt` | 两个 ZIP 的 SHA-256 清单。每次打包后与当前 ZIP 一起保存。 |

脚本会在 `work/` 创建独立的暂存目录，完成两端验证后更新同名产物。请勿在 `dist/Uni Remote.app` 内保存个人文件。升级版本后，压缩包文件名随 `package.json` 的版本号变更。

## 缓存和校验

- Electron 运行时固定为项目声明版本。脚本优先读取 `work/electron-v45.8.2-darwin-arm64.zip` 与 `work/electron-v45.8.2-win32-x64.zip`，缺少时从 Electron 官方 GitHub Release 下载，并依据已安装 Electron 包的 `checksums.json` 比对 SHA-256。
- Mac 原生模块来自 `npm ci` 安装的 `@koromix/koffi-darwin-arm64`。Windows 模块使用 `work/koromix-koffi-win32-x64-3.5.1.tgz`。缺少平台包时，脚本仅从 npm 官方仓库下载对应压缩包，并按 `package-lock.json` 的 SHA-512 校验后解压。校验失败时，将提示的缓存文件移出 `work/` 后重试。
- 已安装依赖和缓存齐备时，打包可离线运行。打包过程不会重装依赖，也不会修改项目的 `node_modules/`。
- 两个包均保留 Electron 与 Chromium 的许可文件和依赖自带的许可声明。运行时代码放在 `Resources/app` 或 `resources/app` 中，便于原生模块加载。开发依赖、项目测试、工作目录及本机配对数据均不随包分发。

在 Mac 上复核 ZIP 和应用签名时可执行以下命令。

```sh
cd dist
shasum -a 256 -c SHA256SUMS.txt
codesign --verify --deep --strict --verbose=1 "Uni Remote.app"
```

在 Windows PowerShell 中执行以下命令，将结果与来自可信渠道的清单比对。

```powershell
Get-FileHash -Algorithm SHA256 -Path .\Uni-Remote-*-Windows-x64.zip
```

## 验证范围

macOS 包的标识符为 `local.uniremote.desktop`。脚本按嵌套顺序签名，并解压最终 ZIP 校验代码签名、arm64 架构、Koffi、selfsigned 与原生视频组件。两种开发构建均不向 Apple 提交公证，接收方可能遇到系统安全提示。

## 双机测试前的版本核验

[4K 无屏对照](mac-flash-4k.md)的开发包单独使用 `UNI_FLASH_LAB=1 npm run package -- --mac --sign-development` 构建。普通打包包含「连接偏好」里的最新帧策略开关，无需任何实验参数。普通包不包含对照场景、变化块传输或 QUIC 实验接口。两种构建的源码指纹可以相同，仍须核对两端实际签名。实验还要求双方显式启用 `--flash-lab`、已有的无屏联调启动参数、单一已配对 Mac，并由机主从首页启动。

此处的 SSH 仅供开发者只读检查部署，日常使用 Uni Remote 无需 SSH。默认检查项目的 `dist/Uni Remote.app`。主控安装到 `/Applications/Uni Remote.app` 时，在下列命令中加上 `--local-applications`。在被控端优先检查 `/Applications/Uni Remote.app`，即使未开启首次登录或仍留有旧版启动配置。没有系统目录副本和统一登录启动任务时，沿用用户目录中的 `~/Applications/Uni Remote.app`。运行版本检查还核对实际进程和文件映射。

1. 在当前源码目录执行 `npm run package -- --mac --sign-development`。安装同一份构建后，用 `npm run check:mac-pair -- <SSH别名> --installed-only` 核对磁盘上的两个包。也可将别名替换成已配置免密连接的 `用户名@局域网IPv4地址`。
2. 完全退出旧进程并启动新版。每轮实机测试开始前执行 `npm run check:mac-pair -- <SSH别名>`。只有默认模式成功才可开始。无法确认、少一端、跑着多个实例、路径不对、旧进程仍映射被替换的文件或源码已经变化时一律停止。检查后如重新打包、替换、重启应用或修改源码，应重新核验。
3. 对照版本、源码构建指纹和签名 CDHash。源码构建指纹覆盖应用源文件、macOS 原生代码、清单、依赖锁及打包逻辑，签名覆盖实际分发物。即便版本号相同，不同构建也不能混测。打包前后输入不一致会终止发布。

预检不启动或关闭任何窗口，不触发配对、录屏或注入。仅安装核对不代表运行核验成功。本机主动退出后需保持关闭，直到用户决定再次启动。

### 显示器休眠时的只读检查

在已配置开发通道的项目目录运行 `npm run check:mac-pair -- studio-mini --output-policy`，其中 `studio-mini` 是目标机器的 SSH 别名示例。命令会先对照两端安装包版本、当前源码指纹、开发签名和 `UniDisplayMode` 文件摘要。再运行经校验的无窗口工具，仅读取 CoreGraphics 和 I/O 注册表的连接状态，不读取窗口、发送 HDMI 指令或更改布局。只读检查始终不授予主程序会话测试资格。

远端检出 HDMI 且输出休眠时，应显示禁止采集和输入、禁止变更布局、不满足临时登录屏条件。即便系统报告当前可以绘制，也无法由此推断电视机身电源。实测标准和版本记录见[关屏与无屏验收](mac-login-architecture.md)。

要核实开机和待机，应另查[电视发出的 CEC 电源报告](mac-tv-standby.md#只读复核)。允许视频信号保持活动。不能将 Mac 进入显示器休眠视为电视全程未亮。

### 本地网络和主程序标识

从 0.4.9 开始，macOS 包使用本项目的[主程序入口](../native/mac/launcher/Main.cc)。0.8.6 在确认普通用户身份后才加载固定版本的 Electron Framework。系统登录窗口只走原生入口。打包时用 dwarfdump 核对主程序和通用 Electron 启动器的构建 UUID 不同。渲染、图形及沙箱辅助进程沿用 Electron 的入口。

[Apple TN3178](https://developer.apple.com/documentation/technotes/tn3178-checking-for-and-resolving-build-uuid-problems) 和 [TN3179](https://developer.apple.com/documentation/technotes/tn3179-understanding-local-network-privacy) 说明了复用主程序 UUID 对网络权限识别的影响。本次实机上，旧版主程序与通用 Electron.app 的 UUID 相同。仅运行命令行检查目标端口无法证明打包应用拥有本地网络访问权。连接异常时，应用仅向原目标核实网络路径，不发送应用数据。只有系统明确返回 localNetworkDenied 才会提示 macOS 阻止访问。请勿通过关闭防火墙或重置所有隐私授权来排查该问题。

### 如何避免升级后权限失效

常规构建使用 ad hoc 临时签名。Apple 说明[这种签名的身份条件只适用于特定版本](https://developer.apple.com/documentation/technotes/tn3127-inside-code-signing-requirements)。即使沿用原路径和应用标识，重新打包后的代码哈希仍可能改变。一次从 0.1.0 升到 0.3.0 的实测中，系统设置里录屏开关保持开启，升级后的进程重新检查录屏和辅助功能均未获授权。

在持有有效开发身份并获授权的构建机上，用 `npm run package -- --mac --sign-development`。该选项要求恰好一个有效 Apple Development 签名身份，仅在本机钥匙串使用签名能力，不导出私钥。签名不可用时构建失败，避免误发临时签名包。同一开发身份及标识的后续版本可维持一致的指定要求。首次切换签名方式、换证或改用 Developer ID 分发时仍可能需要重新授权。

1. 从 0.9.0 起，标准模式可以从用户可写的位置运行。若以后需要首次登录，请将完整应用放在 `/Applications/Uni Remote.app`。从旧版升级时，在无远控会话时退出旧副本，再打开新路径，核对「登录后启动」。不要清空用户数据目录。以下示例使用系统应用路径，标准模式请按实际路径替换。
2. 若系统开关已开，先核对当前运行的副本及版本，在 Finder 中正常打开并检查应用本身。0.4.6 在同一台机器上直接从 SSH 运行包内可执行文件时，三项许可全为否。经 LaunchServices 正常启动后，录屏、辅助功能和事件投递都为是，实机也解出了锁屏流首帧。不要凭一次从终端运行的诊断就删除授权。
3. 如需复核，可用下面的命令在 Mac 上正常启动一个隐藏的诊断实例。它使用临时资料，不新建配对或监听网络。只有在已锁定且录屏授权有效时，`--diagnose-session` 才核对系统窗口的所有者与覆盖状态，不读取像素。若正常运行的主应用和同条件诊断均显示未获授权，请先退出并重开。必须重置时由机主在系统设置重新添加当前应用，或明确选择[针对指定应用的系统授权重置](https://developer.apple.com/documentation/xcode/resetting-access-to-protected-resources-in-macos)。重置会撤销已有选择，应用不会自动执行。

   ```sh
   (
     set -eu
     umask 077
     d=$(mktemp -d)
     /usr/bin/open -n -g -j -W --stdout "$d/check.json" --stderr "$d/diagnostic.log" \
       "/Applications/Uni Remote.app" --args "--user-data-dir=$d" --diagnose --diagnose-session
     /usr/bin/plutil -extract permissions json -o - "$d/check.json"
     /usr/bin/plutil -extract canPost raw -o - "$d/check.json"
     /usr/bin/plutil -extract session json -o - "$d/check.json"
   )
   ```

4. 开发签名 ZIP 已含两份按需安装包。普通模式不会写入系统启动配置。开启[首次登录](../scripts/mac-first-login/README.md)时，系统安装器要求管理员批准，保护应用目录并安装 Broker。后续更换主程序需要重新核对启动配置和授权。旧版本记录不会为新安装自动授予登录窗口访问权。内部程序已签名，安装包容器未单独签名、未公证。
5. [登录窗口预检包](../scripts/mac-prelogin/README.md)仅供获准的系统能力测试。应用安装及正常升级均不安装该包，也不会自动注册登录项。

Windows 保留官方运行时二进制文件，仅为主程序改名，文件资源管理器中的图标可能仍为 Electron 图标。打包脚本核对可执行文件与原生模块的 x64 架构、压缩包完整性和关键文件。项目未加 Windows 发布者签名。上述检查不能替代在 Windows 设备上实际启动和双向操控，也不能验证真实帧率和关屏表现。

## 原主控资料与普通双击启动

0.4.7 起，Mac 上的原生「连接」菜单可以把用户本人选定的一套配对资料用作只读主控。自定义目录启动时也能选择当前资料。程序先要求本机确认用户身份选择，检查文件归属、权限、证书、私钥与公开身份是否匹配、信任清单是否有效。默认目录中只另存一份权限为 0600 的 `controller-profile.json`，包含位置与公开指纹。选择前、握手时和已建立的会话中均检查资料是否仍然有效。原有资料不复制，主控角色无法监听接入或创建新配对。恢复默认资料只清除这份选择记录。

[Electron 的重启接口](https://www.electronjs.org/docs/latest/api/app#apprelaunchoptions)支持指定新实例的参数。应用明确传空参数并退出原实例，避免带入旧的自定义目录或调试参数。独立资料模式与系统登录项分开。切换前还会核对[主程序登录项的实际状态](https://www.electronjs.org/docs/latest/api/app#appgetloginitemsettingsoptions-macos-windows)。本地开发签名未经公证，无法用设置值替代实际重启后的验收。
