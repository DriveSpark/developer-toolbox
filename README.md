# 开发工具箱 · Developer Toolbox

用 Tauri 2 和 Rust 构建的桌面开发工具箱。可以打开多个工具标签，查看图片链接、整理 JSON、对比文本、测试正则、转换常见数据、处理二维码和校验文件。

**[下载最新版 Windows x64 安装包](https://github.com/DriveSpark/developer-toolbox/releases/latest)** · **[从源码运行和打包](docs/build.md)**

## 快速开始

1. 在 Release 的 **Assets** 中下载 `developer-toolbox_<版本>_x64-setup.exe`，双击安装后启动开发工具箱。Windows 需要 [Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/#download-section) 来显示应用界面。
2. 从主页选择工具。点左上角的「开发工具箱」可以随时回到主页，已有工具标签会保留。也可以用标签栏的「+」直接添加工具。
3. Windows 安装版启动时会在后台检查更新。如果发现新版，右上角「关于」旁会显示「有新版本」。点击查看更新说明，也可以在「关于」中手动检查更新。安装前请保存各工具中的内容，再点击「下载并安装」。

v0.4.6 是免安装版本，如需使用应用内更新，请先通过 GitHub Release 手动安装新版。当前应用内更新支持 Windows NSIS 安装版。

![开发工具箱主页](docs/screenshots/home.png)

## 工具用法

### 图片查看器

输入 HTTP 或 HTTPS 图片链接，按 Enter 直接预览。用滚轮放大或缩小，放大后可拖动查看。工具栏可切换原始大小和适应窗口，右键图片可复制。点「添加对比图」打开第二个预览栏，两边可以分别输入链接和调整缩放。

![图片查看器并排预览本机示例图片](docs/screenshots/image-viewer.png)

### JSON 编辑器

粘贴 JSON 后可格式化、压缩、校验、查找或折叠。底部「JS 筛选」可以输入表达式，也可从「常用写法」选择范例。输入 `data.` 或 `this.` 时会根据当前 JSON 提示字段。

例如，源 JSON 的 `items` 数组包含 `name` 和 `enabled`，可用以下表达式提取已启用项目的名称：

```javascript
data.items.filter(item => item.enabled).map(item => item.name)
```

点「运行筛选」后，右侧会显示结果或错误。可以复制结果，也可以主动点「替换原文」。

![JSON 编辑器高亮输入，右侧显示 JS 筛选结果](docs/screenshots/json-editor.png)

### 文本对比

左右各粘贴一份内容，点「开始对比」。自动模式会将两份有效的 JSON 对象或数组按结构比较，其余内容按行比较。也可手动选择模式。

- 绿色表示新增，红色表示删除，黄色表示修改，蓝色表示移动或换序。差异直接高亮在两侧原文中。
- 用「上一处差异」和「下一处差异」跳转。中间显示差异序号；无差异时两个跳转按钮会置灰。
- JSON 支持忽略对象字段顺序。数组按原始下标比较。两侧滚动位置不同时，中间的行号会标明参考侧。

![文本对比在两侧原文中标出字段换序、删除和新增](docs/screenshots/text-compare.png)

### 正则测试

输入 JavaScript 正则表达式和测试文本，匹配项会实时高亮。展开匹配记录可查看普通和命名捕获组。勾选「替换预览」后可用 `$1`、`$&` 或 `$<名称>` 等替换语法查看结果。

![正则测试高亮匹配项，展示捕获组和替换预览](docs/screenshots/regex.png)

### URL、Base64 和时间戳

| 工具 | 操作 |
| --- | --- |
| URL 编解码 | 选择「URL 参数值」或「完整 URL」后编码、解码。点「解析查询参数」可以把参数按原顺序拆成每行一个 `key=value`。 |
| Base64 编解码 | 粘贴 UTF-8 文本或 Base64 字符串，选择标准 Base64 或 URL 安全 Base64，再点「编码」或「解码」。 |
| 时间戳转换 | 在 Unix 时间戳和日期时间之间转换，支持秒、毫秒、北京时间和 UTC。结果可以逐项复制。 |

<details>
<summary>查看三个转换工具的使用截图</summary>

![URL 查询参数按每行一个 key=value 展示](docs/screenshots/url-codec.png)

![将 UTF-8 文本编码成 Base64](docs/screenshots/base64.png)

![时间戳转为北京时间和 UTC](docs/screenshots/timestamp.png)

</details>

### 二维码工具

左侧输入文本或链接，选择纠错等级并点击「生成二维码」，即可预览并复制二维码图片。右侧可以选择本地图片或粘贴剪贴板中的图片，识别二维码并复制识别结果。生成和识别均在本地完成。

![二维码生成与图片识别](docs/screenshots/qr.png)

### 文件校验

点击选择文件或将单个文件拖入左侧区域，可查看完整文件路径和大小。也可以切换到 UTF-8 文本模式。选择 MD5、SHA-1、SHA-256 或 SHA-512，点击「计算校验值」。默认使用 SHA-256，支持大文件分块计算、进度显示和取消操作。勾选右侧「大写」可即时转换计算值的显示和复制格式，预期校验值的比对忽略大小写。

![使用 SHA-256 核对文件校验值](docs/screenshots/checksum.png)

## 平台验证状态

| 平台 | 状态 |
| --- | --- |
| Windows x64 | README 截图来自 v0.4.6 和 v0.6.3 桌面程序。v0.5.0 起提供 NSIS 安装包和应用内更新。v0.6.2 已验证原生文件选择、四种文件校验算法及大小写切换。v0.6.3 统一九个工具的图标样式。 |
| macOS | 未构建、未运行测试。 [参考打包步骤](docs/build.md#macos未测试) |
| Linux | 未构建、未运行测试。 [参考打包步骤](docs/build.md#linux未测试) |
