# 从源码运行和打包

本项目发布 Windows x64 NSIS 安装版，支持 GitHub Release 应用内检查和下载安装更新。macOS 和 Linux 命令根据 Tauri 2 文档整理，项目尚未在这两个平台构建或运行测试。

## 准备源码

安装 Git、Node.js 22.12 或更新的受支持 LTS 版本、npm 和 Rust stable。系统依赖因平台而异。 [Tauri 环境准备](https://v2.tauri.app/start/prerequisites/)

```bash
git clone https://github.com/DriveSpark/developer-toolbox.git
cd developer-toolbox
npm ci
```

在准备好本机系统依赖后运行桌面开发版：

```bash
npm run tauri dev
```

## Windows

在 Windows 上安装 Microsoft C++ Build Tools，选择「使用 C++ 的桌面开发」工作负载，并确认已安装 WebView2 Runtime。默认构建目标可用 `rustup show` 查看；以下命令显式指定 Windows x64。 [Tauri Windows 环境准备](https://v2.tauri.app/start/prerequisites/#windows)

```powershell
rustup target add x86_64-pc-windows-msvc
npm run tauri build -- --target x86_64-pc-windows-msvc --no-bundle
```

生成的免安装程序位于 `src-tauri/target/x86_64-pc-windows-msvc/release/developer-toolbox.exe`。`--no-bundle` 会跳过安装包步骤。 [Tauri CLI 参数](https://v2.tauri.app/reference/cli/#build)

发布使用 NSIS 安装包并生成更新签名。只有持有原更新签名私钥的发布者才能制作可由已安装程序自动验证的更新包。普通开发者可运行开发版或构建免安装程序。 [Tauri Windows 安装包文档](https://v2.tauri.app/distribute/windows-installer/) · [Tauri Updater](https://v2.tauri.app/plugin/updater/)

```powershell
# 发布机器，复用初次启用更新时生成的密钥。
$env:TAURI_SIGNING_PRIVATE_KEY = Join-Path $env:LOCALAPPDATA 'DeveloperToolbox\signing\updater.key'
$storedPassword = Get-Content (Join-Path $env:LOCALAPPDATA 'DeveloperToolbox\signing\updater-password.dpapi') | ConvertTo-SecureString
$env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = [System.Net.NetworkCredential]::new('', $storedPassword).Password
try {
    npm run tauri build -- --target x86_64-pc-windows-msvc --bundles nsis
} finally {
    Remove-Item Env:TAURI_SIGNING_PRIVATE_KEY, Env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD -ErrorAction SilentlyContinue
}
```

预期产物位于 `src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis/`，包括 NSIS 安装包和对应 `.sig` 签名。私钥与密码文件必须妥善备份，不能放入公开的 GitHub 仓库。DPAPI 密码文件在本机当前 Windows 用户下可解密，更换电脑需提前以安全方式备份原签名凭据。

## macOS（未测试）

应用内自动更新尚未在 macOS 和 Linux 接入。Windows 的更新产物配置位于 `src-tauri/tauri.windows.conf.json`，其他平台按各自的常规打包流程构建。

在 macOS 上安装 Xcode Command Line Tools，并完成上面的源码准备。以下分别是 Apple Silicon、Intel 和通用包的参考命令，按需要选择其中一组。 [Tauri macOS 环境准备](https://v2.tauri.app/start/prerequisites/#macos) · [Tauri macOS 应用包](https://v2.tauri.app/distribute/macos-application-bundle/)

```bash
# Apple Silicon
rustup target add aarch64-apple-darwin
npm run tauri build -- --target aarch64-apple-darwin --bundles app,dmg

# Intel
rustup target add x86_64-apple-darwin
npm run tauri build -- --target x86_64-apple-darwin --bundles app,dmg

# Universal，包含两种架构
rustup target add aarch64-apple-darwin x86_64-apple-darwin
npm run tauri build -- --target universal-apple-darwin --bundles app,dmg
```

预期在 `src-tauri/target/<目标架构>/release/bundle/` 下生成 `.app` 和 `.dmg`。可以在构建机上打开 `.app`，或挂载 `.dmg` 后把应用拖进「应用程序」。正式分发需要按 Apple 的流程配置签名和公证，并在对应架构的机器上验证。 [Tauri macOS 签名与公证](https://v2.tauri.app/distribute/sign/macos/)

## Linux（未测试）

以 Debian 12 或 Ubuntu 22.04 为例，先安装 GTK 和 WebKitGTK 等依赖。其他发行版按各自的包名和安装方式准备。 [Tauri Linux 依赖](https://v2.tauri.app/start/prerequisites/#linux)

```bash
sudo apt update
sudo apt install build-essential curl wget file libwebkit2gtk-4.1-dev \
  libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev

npm run tauri build -- --bundles deb,appimage
```

预期在 `src-tauri/target/release/bundle/deb/` 和 `src-tauri/target/release/bundle/appimage/` 生成产物。`.deb` 可用 `sudo apt install ./文件名.deb` 安装；`.AppImage` 可加执行权限后直接运行。用于分发时，建议在目标支持范围内较旧、且提供 WebKitGTK 4.1 的系统上构建，并在目标系统验证。 [Debian 包](https://v2.tauri.app/distribute/debian/) · [AppImage 兼容性](https://v2.tauri.app/distribute/appimage/#limitations)

## 发布产物

发布时让 `package.json`、`package-lock.json`、`src-tauri/Cargo.toml`、`src-tauri/Cargo.lock` 和 `src-tauri/tauri.conf.json` 中的项目版本一致。确认打包后的程序在「关于」中显示正确版本，并在对应平台做运行验证，再用相应的 `v<版本>` 标签发布。

发布 Windows 更新时，按以下步骤操作。

1. 使用同一私钥构建 NSIS 安装包，并生成签名。
2. 将安装包复制到发布目录，命名为 `developer-toolbox_<版本>_x64-setup.exe`，对应签名命名为 `developer-toolbox_<版本>_x64-setup.exe.sig`。
3. 运行 `node scripts/create-update-manifest.mjs <安装包路径> [更新说明文件路径]` 生成同目录的 `latest.json`。
4. 在 GitHub 上创建 `v<版本>` 正式 Release，上传安装包、签名文件和 `latest.json`，核对版本和地址后设置为最新发布。

应用读取 `https://github.com/DriveSpark/developer-toolbox/releases/latest/download/latest.json`。Updater 会校验下载产物的签名和绑定版本，然后调用安装程序。GitHub 会根据版本标签提供源码归档。
