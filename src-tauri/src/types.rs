//! 共享数据结构与 IPC 序列化类型。
use serde::{Deserialize, Serialize};

/// 单块显示器（绝对物理像素坐标，虚拟桌面右上角为原点）。
#[derive(Debug, Clone, Serialize)]
pub struct MonitorInfo {
    pub id: u32,
    pub name: String,
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub scale: f32,
    pub primary: bool,
}

/// 一次整屏抓屏的结果：屏幕原始 RGBA + 虚拟桌面几何。
#[derive(Debug, Clone, Serialize)]
pub struct CaptureInfo {
    /// 虚拟桌面左上角绝对物理坐标。
    pub origin_x: i32,
    pub origin_y: i32,
    /// 虚拟桌面并集尺寸（物理像素）。
    pub width: u32,
    pub height: u32,
    /// 各显示器信息（供前端做工具栏贴屏与坐标换算）。
    pub monitors: Vec<MonitorInfo>,
    /// 覆盖窗实际 DPI（以虚拟桌面中心所在屏为准），前端 CSS 换算用。
    pub scale: f32,
    /// 当前光标位置（绝对物理像素）。
    pub cursor_x: i32,
    pub cursor_y: i32,
}

/// 窗口矩形（绝对物理像素，虚拟桌面坐标）。z 序从高到低。
#[derive(Debug, Clone, Serialize)]
pub struct WinRect {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
    pub title: String,
    /// 顶层窗口句柄；子窗口为 0。
    pub hwnd: u64,
    /// 应用内部子窗口（已按深度从深到浅、同深度保持 z 序排好）。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub children: Vec<WinRect>,
}

/// UI Automation 元素命中结果。
#[derive(Debug, Clone, Serialize)]
pub struct UiaHit {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
}

/// 保存 / 置顶用的图像载荷（PNG 字节）。
#[derive(Debug, Clone, Deserialize)]
pub struct ImagePayload {
    pub width: u32,
    pub height: u32,
    /// PNG 文件字节（前端 canvas.toBlob 得到）。
    pub png: Vec<u8>,
}

/// 用户设置（持久化到 app data 目录 settings.json）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    /// 全局截图快捷键（Tauri 快捷字符串，如 "Ctrl+Shift+A"）。
    pub hotkey: String,
    /// 开机自启。
    pub autostart: bool,
    /// 保存目录（空 = 默认 图片/图灵截屏）。
    pub save_dir: Option<String>,
    /// 默认描边颜色。
    pub color: String,
    /// 默认描边粗细。
    pub line_width: u32,
    /// 滚动截屏自动滚动时每帧滚动步数（滚轮刻度）。
    pub scroll_step: i32,
    /// 滚动截屏最大帧数。
    pub scroll_max_frames: u32,
    /// 翻译接口（OpenAI 兼容 chat/completions 地址，空 = 离线占位）。
    pub translate_endpoint: Option<String>,
    pub translate_key: Option<String>,
    pub translate_model: Option<String>,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            hotkey: "Ctrl+Shift+A".into(),
            autostart: false,
            save_dir: None,
            color: "#ff2d55".into(),
            line_width: 3,
            scroll_step: 3,
            scroll_max_frames: 30,
            translate_endpoint: None,
            translate_key: None,
            translate_model: None,
        }
    }
}
