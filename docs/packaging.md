# 本地构建分发包

在 Apple 芯片 Mac 上使用原生 arm64 版 Node.js 22.16 或更新版本，并安装 Xcode 命令行工具。预留约 2 GB 可用空间。项目采用 Electron 的[手工打包方式](https://www.electronjs.org/docs/latest/tutorial/application-distribution)，每个平台都包含 Electron、应用代码和运行所需的依赖，接收端无需另装 Node.js。

在仓库根目录执行以下命令。已有完整且与锁文件匹配的依赖时，直接运行最后一行即可。

```sh
npm ci
npm test
npm run package
```

当前验收只分发 Mac 版本。要单独构建该版本，使用 `npm run package -- --mac`，然后在 `dist` 中运行 `shasum -a 256 -c SHA256-macOS.txt`。双平台命令和清单只用于后续完整构建。若保留了其他批次的清单，请以当前批次的校验结果为准。

## 产物

| 路径 | 用途 |
| --- | --- |
| `dist/Uni Remote.app` | 本机直接测试。再次构建前先退出此副本。 |
| `dist/Uni-Remote-0.2.0-macOS-arm64.zip` | 解压后将完整的应用移到“应用程序”中。适用于 Apple 芯片和 macOS 13 或更新版本。 |
| `dist/Uni-Remote-0.2.0-Windows-x64.zip` | 后续双平台构建时生成。完整解压后，从 `Uni Remote` 文件夹启动 `Uni Remote.exe`。保留所有 DLL、`resources` 和 `locales`。 |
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
Get-FileHash -Algorithm SHA256 -Path .\Uni-Remote-0.2.0-Windows-x64.zip
```

## 验证范围

macOS 包使用 `local.uniremote.desktop` 作为标识符。打包时按嵌套顺序进行 ad hoc 本地签名，并从成品 ZIP 解压验证签名，在其中的 Electron 运行时加载 Koffi 和 selfsigned。脚本不使用个人开发者证书，也不向 Apple 提交公证。接收方可能遇到系统安全提示。重新构建后，系统可能要求重新确认本地网络、录屏和辅助功能权限。

Windows 保留官方运行时二进制文件，仅为主程序改名，文件资源管理器中的图标可能仍为 Electron 图标。打包脚本核对可执行文件与原生模块的 x64 架构、压缩包完整性和关键文件。项目未加 Windows 发布者签名。上述检查不能替代在 Windows 设备上实际启动和双向操控，也不能验证真实帧率和关屏表现。
