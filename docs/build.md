# 从源码运行和打包

本项目的 Windows x64 免安装版已验证。macOS 和 Linux 命令根据 Tauri 2 文档整理，项目尚未在这两个平台构建或运行测试。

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

需要安装包时，可在准备好各自工具链后选择一种格式。NSIS 生成 `-setup.exe`，MSI 使用 WiX。产物分别在对应 `release/bundle/nsis/` 和 `release/bundle/msi/` 目录。当前 Release 提供已验证的免安装版。 [Tauri Windows 安装包文档](https://v2.tauri.app/distribute/windows-installer/)

```powershell
npm run tauri build -- --target x86_64-pc-windows-msvc --bundles nsis
npm run tauri build -- --target x86_64-pc-windows-msvc --bundles msi
```

## macOS（未测试）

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

当前 GitHub Release 为 `v0.4.6`，发布附件为 `developer-toolbox.exe`。GitHub 会根据版本标签提供源码归档。
