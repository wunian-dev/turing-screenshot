# 图灵截屏

[![Release](https://img.shields.io/github/v/release/wunian-dev/turing-screenshot?style=flat-square&color=4aa8e0)](https://github.com/wunian-dev/turing-screenshot/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/wunian-dev/turing-screenshot/total?style=flat-square&color=4aa8e0)](https://github.com/wunian-dev/turing-screenshot/releases)
[![License](https://img.shields.io/github/license/wunian-dev/turing-screenshot?style=flat-square&color=4aa8e0)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-Windows%2010%20%2F%2011-4aa8e0?style=flat-square)](#下载与安装)

<p align="center"><img src=".github/splash.png" alt="图灵截屏" /></p>

一个对标微信电脑版截图体验的桌面截图工具，基于 **Tauri 2 + Rust + React 19 + TypeScript + Vite**，常驻托盘、启动快、纯本地处理截图内容。

## 核心功能

- **触发与选区**：全局快捷键唤起（默认 `Ctrl+Shift+A`，可在主界面重新录制）；鼠标悬停自动识别窗口边界并单击锁定，也可自由框选；方向键 1px / `Shift`+方向键 10px 微调；多显示器虚拟桌面可跨屏选区。
- **标注工具条（钛空灰质感）**：矩形、圆形、表情、箭头、画笔、马赛克、文字、撤销、保存、置顶、退出、完成。任意工具下鼠标放到已画元素上即可按住拖走。
  - **矩形**：按 `Tab` 切换为 3 / 4 / 5 / 6 / 8 边多边形；按住 `Shift` 拖动画正方形 / 正多边形。
  - **圆形**：拖动画椭圆，按住 `Shift` 画正圆。
  - **画笔图形识别**：按住 `Shift` 画近似图形并停顿 0.5 秒以上，自动吸附为标准直线、三角形、矩形或圆 / 椭圆；继续移动即解除吸附。
  - **表情**：弹窗直接贴着功能条「表情」按钮的上方 / 下方弹出。
- **置顶 / 翻译 / 提取文字 三合一窗口**：弹窗尺寸随选区自适应——选区面积小于屏幕 1/6 或大于 1/2 时等比缩放为屏幕 1/3 并居中防越界；置顶窗始终在桌面最前（`Win+D` 仍可见）。
- **提取文字（OCR）**：Windows 原生 `Windows.Media.Ocr` 离线识别，左图右文对照，可在图上或文本区选中局部文字复制。
- **翻译**：软件已内置免费翻译（MyMemory 公共通道），开箱即用；主界面可填写 OpenAI 兼容的 `chat/completions` 接口地址、API Key 与模型，接入自己的 API 获得更好的翻译质量。译文直接叠加在原图对应位置，再点一次切回原图。
- **滚动截屏**：自动滚动逐帧采集 + 重叠拼接；不可用时回退手动逐帧模式。
- **撤销 / 重做**：多步撤销（`Ctrl+Z`）、重做（`Ctrl+Shift+Z` / `Ctrl+Y`）。
- **保存 / 完成**：原生保存对话框输出 PNG；「完成」默认把标注后的合成图写入剪贴板，直接 `Ctrl+V` 粘贴。
- **托盘常驻 + 开机自启**：关闭主窗即隐藏到托盘；托盘左键截图、右键菜单（截图 / 设置 / 退出）；可开启当前用户开机自启。
- **系统要求**：Windows 10 / 11 64 位（WebView2 运行时，Win11 自带）。

## 下载与安装

前往 [Releases](https://github.com/wunian-dev/turing-screenshot/releases/latest) 下载最新版：

| 产物 | 说明 |
|---|---|
| `Turing-Screenshot-1.0.0-Setup.exe` | NSIS 安装版：写入开始菜单与「应用和功能」，可在设置里卸载 |
| `Turing-Screenshot-1.0.0-Portable.exe` | 便携版：解压即用，不写注册表，删除目录即卸载 |

两个产物来自同一构建、同一版本号，功能完全一致。

## 使用说明

1. 启动后常驻托盘，按 `Ctrl+Shift+A` 或单击托盘图标进入截图。
2. 拖动自由框选（或悬停窗口单击锁定），松开后出现功能条。
3. 在功能条上选择标注工具、翻译、提取文字或滚动截屏，最后点「完成」复制到剪贴板，或「保存」为 PNG。
4. 主界面设置：截图快捷键、开机自启、默认标注颜色与描边粗细、翻译 API（可选）、功能一览（含全部快捷键说明）。

### 常用快捷键

| 按键 | 作用 |
|---|---|
| `Ctrl+Shift+A` | 全局开始截图（可在设置中修改） |
| `Enter` / `Space` | 完成并复制到剪贴板 |
| `Esc` / 鼠标右键 | 退出截图 |
| `V` `R` `O` `E` `A` `P` `M` `T` | 移动 / 矩形 / 圆形 / 表情 / 箭头 / 画笔 / 马赛克 / 文字 |
| `Tab` | 矩形工具激活时在矩形 ↔ 多边形间切换 |
| `Shift` + 拖动 | 正方形 / 正圆 / 正多边形 |
| `Shift` + 画笔停顿 0.5s | 自动吸附标准图形 |
| `Ctrl+Z` / `Ctrl+Shift+Z` / `Ctrl+Y` | 撤销 / 重做 |
| `Ctrl+S` / `Ctrl+C` | 置顶/翻译/OCR 窗口：保存 / 复制（OCR 视图复制选中或全文） |

## 开发与构建

```bash
npm install
npm run tauri dev        # 开发（Vite + Tauri，需 Rust + MSVC 环境）
npm run tauri build      # 发布（生成 NSIS 安装包与 release exe）
cargo test --manifest-path src-tauri/Cargo.toml   # Rust 单元测试
```

> 说明：开机自启写入当前用户启动项，安装版与便携版都可用（注册表自启项指向当前可执行文件）。

## 项目结构

```
src/                       前端（React 19 + TypeScript + Vite）
  App.tsx                  主窗：自绘顶栏、设置、快捷键录制、功能一览
  overlay/                 全屏截图覆盖窗：选区、窗口识别、标注画布、功能条、表情弹窗
  pin/                     置顶 / 翻译 / 提取文字三合一窗口
  shared/                  ipc / selection / annotation / shapeSnap（画笔图形识别）/ ocr / hotkey / icons
  assets/                  主界面与功能条使用的大图标
src-tauri/                 Rust 后端
  src/lib.rs               入口、命令、托盘、全局快捷键、置顶窗、翻译
  src/capture.rs           xcap 抓屏、虚拟桌面拼接、裁剪、PNG 编码、滚动拼接算法
  src/windows_enum.rs      Win32 窗口枚举与 UI Automation 命中
  src/scroll.rs            滚动截屏（enigo 自动滚动 / 手动抓帧）
  src/windows_ocr.rs       程序内调用 Windows.Media.Ocr 离线识别
  src/settings.rs          设置持久化（settings.json）
  src/types.rs             共享 IPC 数据结构
  icons/                   应用图标（png / ico）
  capabilities/            Tauri 2 权限声明
```

## 常见问题（FAQ）

**需要联网吗？**
截图、标注、滚动截屏、离线 OCR 全部本地完成。翻译优先使用内置 MyMemory 免费通道（需联网）；也可以在设置中配置自己的 OpenAI 兼容 API。

**支持哪些系统？**
Windows 10 / 11 64 位，依赖 WebView2 运行时（Windows 11 自带，Windows 10 一般随 Edge 已安装）。

**安装版和便携版有什么区别？**
功能完全相同、同一构建。安装版写入开始菜单与「应用和功能」；便携版解压即用、删除目录即卸载。

**关闭主窗口后程序还在吗？**
在。关闭或点击右上角关闭按钮会把窗口隐藏到系统托盘，全局截图快捷键持续生效；托盘右键菜单可完全退出。

**全局快捷键和别的软件冲突了怎么办？**
主界面「截图快捷键」点击后直接按下新的组合键录制即可，全局立即生效。

**OCR 识别不到文字？**
使用 Windows 系统自带的 OCR 语言包，需要在系统「语言和区域」中安装对应 OCR 语言（简体中文系统默认可用）。

**MyMemory 提示额度用完？**
公共免费通道有每日额度，第二天恢复，或直接在主界面配置自己的翻译 API。

## 路线图

- 评估更多标注字体、箭头样式与马赛克精细度选项
- 计划增加最近截图 / 标注历史列表与窗口边缘吸附
- 持续优化长截图拼接稳定性与多显示器兼容性
- 评估更多 OCR 语言与翻译服务商适配

> 以上为规划方向，不作时间承诺。

## 许可证

本项目以 **GPL-3.0 License** 开源，详见 [LICENSE](LICENSE)。

你可以自由使用、修改、分发本软件；分发衍生作品时须以相同的 GPL-3.0 许可证开源并保留版权与许可声明。程序按「现状」提供，不附带任何担保。
