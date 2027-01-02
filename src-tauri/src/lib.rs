//! 图灵截屏 后端入口。
//!
//! 架构要点（参考 esearch-tauri / scissor / ever-shot）：
//! - 覆盖窗预建隐藏复用：启动时创建隐藏的整屏覆盖窗，截图时只换图 + show；
//! - 抓屏用 xcap 逐屏抓取后拼虚拟桌面 RGBA，经 IPC 二进制传给前端，不做 PNG 编解码；
//! - 覆盖窗复用顺序：先画新图 -> 再撤遮罩 -> show；关闭时先铺遮罩 -> hide。
mod capture;
mod scroll;
mod settings;
mod types;
mod windows_enum;
mod windows_ocr;

use base64::Engine as _;
use image::RgbaImage;
use parking_lot::Mutex;
// （`start_minimized` 字段保留供未来自动启动判断；`x/y/w/h` 为选区缓存预留。）
use serde_json::json;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, State, WebviewUrl,
    WebviewWindow, WebviewWindowBuilder,
};
use tauri_plugin_autostart::ManagerExt as AutostartExt;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};
use tauri_plugin_wallpaper::{PinRequest, UnpinRequest, WallpaperExt};

use types::{CaptureInfo, ImagePayload, Settings, UiaHit, WinRect};

/// 抓屏结果缓存（由 `start_capture` 写入，覆盖窗通过 `get_capture_rgba` 取走）。
#[derive(Default)]
struct ShotState {
    rgba: Option<Vec<u8>>,
    info: Option<CaptureInfo>,
}

/// 覆盖窗“当次截图”的选区（绝对物理像素坐标），供滚动截屏等按需重抓时使用。
#[derive(Default, Clone, Copy, Debug)]
#[allow(dead_code)]
struct RegionRect {
    x: i32,
    y: i32,
    w: i32,
    h: i32,
}

#[derive(Default)]
#[allow(dead_code)]
struct AppState {
    shot: Mutex<ShotState>,
    windows: Mutex<Vec<WinRect>>,
    region: Mutex<Option<RegionRect>>,
    /// 覆盖窗当前是否正在打开（防止连点重入）。
    opening: AtomicBool,
    /// 打开序号：用于让旧的兜底任务失效。
    open_token: AtomicU64,
    /// 启动时 --minimized：托盘常驻，不显示主窗。
    start_minimized: bool,
    /// 覆盖窗是否已预建。
    overlay_ready: AtomicBool,
    /// 当前是否有一帧有效且尚未关闭的截图，供覆盖窗补拉，避免载入已关闭的旧图。
    capture_active: AtomicBool,
    /// 是否正在退出（避免退出时被 CloseRequested 拦截）。
    quitting: AtomicBool,
    /// 当前注册的截图快捷键字符串。
    hotkey: Mutex<String>,
    /// 置顶窗口递增序号。
    pin_seq: AtomicU64,
    /// 最近一次覆盖窗打开耗时（毫秒）。
    last_capture_ms: AtomicU64,
    /// 进行中的交互式滚动截屏会话。
    scroll_session: Mutex<Option<Arc<ScrollSessionShared>>>,
    /// 最近一次完成的长图 RGBA（w, h, bytes），供直接复制/保存，避免大数组走 JSON IPC。
    long_result: Mutex<Option<(u32, u32, Vec<u8>)>>,
}

struct ScrollSessionShared {
    stop: AtomicBool,
    finish_notified: AtomicBool,
    acc: Mutex<scroll::StitchAccumulator>,
}

/// 把用户配置的快捷键（如 "Ctrl+Shift+A"）规范化为插件可解析格式。
/// 插件 `Shortcut::from_str` 对未知修饰键（Ctrl）会静默忽略，必须转成 Control。
fn normalize_hotkey(h: &str) -> String {
    h.split('+')
        .map(|part| {
            let p = part.trim();
            match p.to_ascii_lowercase().as_str() {
                "ctrl" | "control" => "Control".to_string(),
                "shift" => "Shift".to_string(),
                "alt" | "option" => "Alt".to_string(),
                "super" | "win" | "meta" | "cmd" | "command" => "Super".to_string(),
                _ => {
                    // 单字符保持大写；其余原样
                    if p.chars().count() == 1 {
                        p.to_ascii_uppercase()
                    } else {
                        p.to_string()
                    }
                }
            }
        })
        .collect::<Vec<_>>()
        .join("+")
}

/// 诊断日志：仅 debug 构建输出 stderr 并写 exe 同目录 diag.txt；发布版为空操作（不在安装目录生成日志文件）。
fn append_diag(msg: &str) {
    if !cfg!(debug_assertions) {
        let _ = msg;
        return;
    }
    eprintln!("{msg}");
    use std::io::Write;
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let path = dir.join("diag.txt");
            if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
                let _ = writeln!(f, "{msg}");
            }
        }
    }
}

fn now_ms() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// 命令：配置与设置
// ---------------------------------------------------------------------------

#[tauri::command]
fn get_settings(app: AppHandle) -> Settings {
    settings::load(&app)
}

#[tauri::command]
fn save_settings(app: AppHandle, settings: Settings) -> Result<Settings, String> {
    let state = app.state::<AppState>();
    let old = state.hotkey.lock().clone();
    if !old.eq_ignore_ascii_case(&settings.hotkey) {
        let old_n = normalize_hotkey(&old);
        if let Ok(sc) = old_n.parse::<Shortcut>() {
            let _ = app.global_shortcut().unregister(sc);
        }
        let new_n = normalize_hotkey(&settings.hotkey);
        if let Ok(sc) = new_n.parse::<Shortcut>() {
            let _ = app.global_shortcut().register(sc);
        }
        *state.hotkey.lock() = settings.hotkey.clone();
        if let Some(slot) = TRAY_CAPTURE_ITEM.get() {
            if let Ok(g) = slot.lock() {
                if let Some(item) = g.as_ref() {
                    let _ = item.set_text(tray_capture_text(&settings.hotkey));
                }
            }
        }
    }
    let auto = app.autolaunch();
    let _ = if settings.autostart {
        auto.enable()
    } else {
        auto.disable()
    };
    let mut merged = settings;
    // save_dir 已改为内部记忆「上次保存位置」的字段：不允许界面保存其它设置时把它覆盖成旧值
    merged.save_dir = settings::load(&app).save_dir;
    settings::save(&app, &merged)?;
    Ok(merged)
}

#[tauri::command]
fn set_autostart(app: AppHandle, enabled: bool) -> Result<bool, String> {
    let auto = app.autolaunch();
    if enabled {
        auto.enable().map_err(|e| format!("开启自启失败: {e}"))?;
    } else {
        auto.disable().map_err(|e| format!("关闭自启失败: {e}"))?;
    }
    let mut s = settings::load(&app);
    s.autostart = enabled;
    let _ = settings::save(&app, &s);
    Ok(auto.is_enabled().unwrap_or(enabled))
}

#[tauri::command]
fn get_autostart(app: AppHandle) -> bool {
    app.autolaunch().is_enabled().unwrap_or(false)
}

// ---------------------------------------------------------------------------
// 命令：覆盖窗与抓屏
// ---------------------------------------------------------------------------

#[tauri::command]
fn get_monitors() -> Result<Vec<types::MonitorInfo>, String> {
    capture::monitor_infos()
}

/// 覆盖窗前端轮询 `capture_info` 取虚拟桌面元信息。
#[tauri::command]
fn get_capture_info(state: State<'_, AppState>) -> Option<CaptureInfo> {
    state.shot.lock().info.clone()
}

/// 覆盖窗 mount 后调用：仅在当次截图仍有效时补拉，避免重载后显示旧图。
#[tauri::command]
fn pending_capture(state: State<'_, AppState>) -> Option<CaptureInfo> {
    if !state.capture_active.load(Ordering::SeqCst) {
        return None;
    }
    state.shot.lock().info.clone()
}

/// 二进制 IPC：前 8 字节为宽高（u32 LE），随后 RGBA。
/// 用 tauri::ipc::Response 走真正的二进制通道（避免 Vec<u8> 被 JSON 序列化拖慢/超限）。
#[tauri::command]
fn get_capture_rgba(state: State<'_, AppState>) -> Result<tauri::ipc::Response, String> {
    let shot = state.shot.lock();
    let info = shot.info.as_ref().ok_or_else(|| "没有抓屏数据".to_string())?;
    let rgba = shot.rgba.as_ref().ok_or_else(|| "没有抓屏数据".to_string())?;
    let mut out = Vec::with_capacity(8 + rgba.len());
    out.extend_from_slice(&info.width.to_le_bytes());
    out.extend_from_slice(&info.height.to_le_bytes());
    out.extend_from_slice(rgba);
    Ok(tauri::ipc::Response::new(out))
}

#[tauri::command]
fn get_clip_windows(state: State<'_, AppState>) -> Vec<WinRect> {
    state.windows.lock().clone()
}

#[tauri::command]
async fn uia_element_at(hwnd: u64, x: i32, y: i32) -> Result<Option<UiaHit>, String> {
    // UIA 跨进程查询可能等待目标应用，不能占用 WebView 主线程。
    tauri::async_runtime::spawn_blocking(move || windows_enum::uia_element_at(hwnd, x, y))
        .await
        .map_err(|e| format!("UIA 查询任务失败: {e}"))
}

#[tauri::command]
fn set_selected_region(state: State<'_, AppState>, x: i32, y: i32, w: i32, h: i32) {
    *state.region.lock() = Some(RegionRect { x, y, w, h });
}

#[tauri::command]
fn cursor_pos() -> (i32, i32) {
    cursor_position_raw()
}

#[cfg(windows)]
fn cursor_position_raw() -> (i32, i32) {
    use windows::Win32::Foundation::POINT;
    use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;
    let mut p = POINT::default();
    unsafe {
        if GetCursorPos(&mut p).is_ok() {
            return (p.x, p.y);
        }
    }
    (0, 0)
}

#[cfg(not(windows))]
fn cursor_position_raw() -> (i32, i32) {
    (0, 0)
}

// ---------------------------------------------------------------------------
// 命令：离线 OCR（Windows.Media.Ocr）
// ---------------------------------------------------------------------------

#[tauri::command]
async fn ocr_png(png: Vec<u8>) -> Result<windows_ocr::OcrOut, String> {
    tauri::async_runtime::spawn_blocking(move || windows_ocr::recognize_png(&png))
        .await
        .map_err(|e| format!("OCR 任务失败: {e}"))
}

// ---------------------------------------------------------------------------
// 抓屏 / 覆盖窗复用核心
// ---------------------------------------------------------------------------

/// 隐藏主窗并等待其从桌面消失（避免把主窗截进去）。
fn hide_main_for_capture(app: &AppHandle) -> bool {
    let Some(main) = app.get_webview_window("main") else {
        return false;
    };
    let was_visible = main.is_visible().unwrap_or(false);
    if was_visible {
        #[cfg(windows)]
        disable_transitions(&main);
        let _ = main.hide();
        std::thread::sleep(Duration::from_millis(130));
    }
    was_visible
}

#[cfg(windows)]
fn disable_transitions(window: &WebviewWindow) {
    use windows::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWINDOWATTRIBUTE};
    let Ok(hwnd) = window.hwnd() else { return };
    let disable: u32 = 1;
    const DWMWA_TRANSITIONS_FORCEDISABLED: u32 = 3;
    unsafe {
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWINDOWATTRIBUTE(DWMWA_TRANSITIONS_FORCEDISABLED as i32),
            &disable as *const u32 as *const std::ffi::c_void,
            std::mem::size_of::<u32>() as u32,
        );
    }
}

fn restore_main(app: &AppHandle) {
    if let Some(main) = app.get_webview_window("main") {
        force_show_window(&main);
    }
}

fn overlay_is_visible(app: &AppHandle) -> bool {
    app.get_webview_window("overlay")
        .and_then(|w| w.is_visible().ok())
        .unwrap_or(false)
}

/// 覆盖窗隐藏后的大数据释放：与窗口隐藏解耦，放到后台线程执行。
/// 旧实现把整屏 RGBA `take()` 回 drop 线程后会立刻 `free` 大块内存，若在隐藏前/同帧执行会造成可见的卡顿。
fn release_overlay_heavy_state(app: &AppHandle) {
    *app.state::<AppState>().long_result.lock() = None;
}

/// 所有退出入口共用的原生兜底：即使用户的前端事件尚未加载，也能撤销全屏窗口。
/// 性能：先做 `hide()`（读屏最敏感的可见延迟），再把释放大缓冲放到后台线程，
/// 避免 `Option<Vec<u8>>::take()` 产生的几 MB~几十 MB 同步 free 拖慢退出。
fn close_overlay_inner(app: &AppHandle) {
    stop_scroll_session_inner(app);
    if let Some(win) = app.get_webview_window("overlay") {
        let _ = win.set_ignore_cursor_events(false);
        let _ = win.hide();
    }
    let state = app.state::<AppState>();
    state.capture_active.store(false, Ordering::SeqCst);
    *state.region.lock() = None;
    {
        let mut shot = state.shot.lock();
        let rgba = shot.rgba.take();
        shot.info = None;
        // 大块 RGBA 交给后台线程 drop，避免几十 MB 的同步 free 抢在窗口隐藏前占用主线程。
        // spawn 失败时 closure 会被立即 drop（即在当前线程释放），释放语义不变，只是退化回同步。
        if let Some(buf) = rgba {
            let _ = std::thread::Builder::new()
                .name("drop-shot-rgba".into())
                .spawn(move || drop(buf));
        }
    }
    let _ = app.emit("overlay-closed", ());
    let app2 = app.clone();
    std::thread::spawn(move || release_overlay_heavy_state(&app2));
}

/// 全局快捷键和托盘事件都在主线程触发，耗时抓屏统一切到 worker。
/// 快捷键重复按下时作为取消截图；托盘重复点击则只聚焦当前覆盖窗。
fn request_capture(app: &AppHandle, toggle_close: bool) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = tauri::async_runtime::spawn_blocking(move || {
            if toggle_close && overlay_is_visible(&app) {
                close_overlay_inner(&app);
                return;
            }
            if let Err(e) = start_capture_inner(&app) {
                append_diag(&format!("[capture] request failed: {e}"));
            }
        })
        .await;
    });
}

/// 把覆盖窗按物理像素钉到虚拟桌面几何上（跨屏 DPI 场景下等 scale 稳定后再 set_size）。
fn pin_geometry(win: &WebviewWindow, geo: (i32, i32, u32, u32), expected: f32) {
    let _ = win.set_position(PhysicalPosition::new(geo.0, geo.1));
    for _ in 0..40 {
        let s = win.scale_factor().unwrap_or(expected as f64) as f32;
        if (s - expected).abs() < 0.01 {
            break;
        }
        std::thread::sleep(Duration::from_millis(15));
    }
    let _ = win.set_size(PhysicalSize::new(geo.2, geo.3));
}

/// 预建覆盖窗（隐藏状态），几何与虚拟桌面并集一致。
fn build_overlay_window(app: &AppHandle, info: &CaptureInfo) -> Result<WebviewWindow, String> {
    let (x, y, w, h, s) = (
        info.origin_x,
        info.origin_y,
        info.width,
        info.height,
        info.scale.max(0.5) as f64,
    );
    let win = WebviewWindowBuilder::new(app, "overlay", WebviewUrl::App("overlay.html".into()))
        .title("图灵截屏")
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .shadow(false)
        .transparent(true)
        .visible(false)
        .inner_size(w as f64 / s, h as f64 / s)
        .position(x as f64 / s, y as f64 / s)
        .build()
        .map_err(|e| format!("创建覆盖窗失败: {e}"))?;
    let _ = win.set_position(PhysicalPosition::new(x, y));
    let _ = win.set_size(PhysicalSize::new(w, h));
    Ok(win)
}

/// 把覆盖窗提到顶层窗口带最上面（盖住任务栏）。
#[cfg(windows)]
fn raise_topmost(win: &WebviewWindow) {
    use windows::Win32::UI::WindowsAndMessaging::{
        SetWindowPos, HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
    };
    let Ok(hwnd) = win.hwnd() else { return };
    unsafe {
        let _ = SetWindowPos(hwnd, Some(HWND_TOPMOST), 0, 0, 0, 0, SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE);
    }
}

#[cfg(not(windows))]
fn raise_topmost(_win: &WebviewWindow) {}

/// 启动截图流程（托盘 / 全局快捷键共用入口）。返回覆盖窗打开耗时（ms）。
fn start_capture_inner(app: &AppHandle) -> Result<u128, String> {
    let t0 = Instant::now();
    let state = app.state::<AppState>();
    // 托盘重复点击不应覆盖正在标注的截图。
    if overlay_is_visible(app) {
        if let Some(overlay) = app.get_webview_window("overlay") {
            raise_topmost(&overlay);
            let _ = overlay.set_focus();
        }
        return Ok(state.last_capture_ms.load(Ordering::SeqCst) as u128);
    }
    if state.opening.swap(true, Ordering::SeqCst) {
        return Err("截图流程已在进行中".into());
    }
    struct Guard<'a>(&'a AtomicBool);
    impl Drop for Guard<'_> {
        fn drop(&mut self) {
            self.0.store(false, Ordering::SeqCst);
        }
    }
    let _guard = Guard(&state.opening);
    let _ = state.open_token.fetch_add(1, Ordering::SeqCst);
    state.capture_active.store(false, Ordering::SeqCst);
    append_diag("[capture] begin");

    // 1. 隐藏主窗（若可见），避免截入主窗
    append_diag("[capture] step1 hide main");
    let was_main_visible = hide_main_for_capture(app);
    append_diag("[capture] step2 capture_desktop");

    // 2. 抓屏 + 窗口枚举
    let shot = match capture::capture_virtual_desktop() {
        Ok(s) => s,
        Err(e) => {
            // 抓屏失败：立即销毁任何残留的全屏覆盖窗，避免用户看到整屏变黑；
            // 同时把失败原因广播给前端，以便在主窗/系统通知中提示。
            if let Some(ov) = app.get_webview_window("overlay") {
                let _ = ov.hide();
            }
            if was_main_visible {
                restore_main(app);
            }
            let _ = app.emit("capture-failed", json!({ "error": e.clone() }));
            append_diag(&format!("[capture] failed: {e}"));
            return Err(e);
        }
    };
    let wins = windows_enum::collect_windows();
    let (cx, cy) = cursor_position_raw();
    let scale = capture::virtual_scale(&shot.monitors, (shot.x, shot.y, shot.width, shot.height));
    let info = CaptureInfo {
        origin_x: shot.x,
        origin_y: shot.y,
        width: shot.width,
        height: shot.height,
        monitors: shot.monitors.clone(),
        scale,
        cursor_x: cx,
        cursor_y: cy,
    };

    {
        let mut st = state.shot.lock();
        st.rgba = Some(shot.rgba);
        st.info = Some(info.clone());
    }
    state.capture_active.store(true, Ordering::SeqCst);
    *state.windows.lock() = wins;
    *state.region.lock() = None;

    // 3. 复用预建的覆盖窗；只有它从未创建（或已被销毁）时才新建
    let overlay = match app.get_webview_window("overlay") {
        Some(w) => w,
        None => {
            append_diag(&format!(
                "[capture] overlay missing, building {}x{} ...",
                info.width, info.height
            ));
            let w = match build_overlay_window(app, &info) {
                Ok(w) => w,
                Err(e) => {
                    close_overlay_inner(app);
                    if was_main_visible {
                        restore_main(app);
                    }
                    let _ = app.emit("capture-failed", json!({ "error": e.clone() }));
                    return Err(e);
                }
            };
            append_diag("[capture] overlay built");
            state.overlay_ready.store(true, Ordering::SeqCst);
            w
        }
    };
    let geo = (info.origin_x, info.origin_y, info.width, info.height);
    pin_geometry(&overlay, geo, info.scale);
    // 顺序很重要：先 show + raise 让窗口真正可见并被置顶，再 emit 和 set_focus。
    // 隐藏态下 set_focus 在 Windows 上常常无效，会导致第二次进入时收不到键盘事件（Esc 退不出）。
    let _ = overlay.show();
    raise_topmost(&overlay);
    let _ = overlay.set_focus();
    let _ = overlay.emit("capture-ready", json!({ "ts": now_ms() }));
    let vis_now = overlay.is_visible().unwrap_or(false);
    append_diag(&format!("[capture] after show: visible={vis_now}"));
    {
        let ov2 = overlay.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(200));
            // Windows 上窗口获得焦点偶发延迟/丢失：200ms 后补一次聚焦（幂等）
            let _ = ov2.set_focus();
            std::thread::sleep(Duration::from_millis(120));
            append_diag(&format!(
                "[capture] +300ms visible={:?}",
                ov2.is_visible().unwrap_or(false)
            ));
        });
    }
    let cost = t0.elapsed().as_millis();
    append_diag(&format!(
        "[capture] overlay shown in {}ms (virtual {}x{} @({},{}), scale {})",
        cost, info.width, info.height, info.origin_x, info.origin_y, info.scale
    ));
    state.last_capture_ms.store(cost as u64, Ordering::SeqCst);
    let _ = app.emit("capture-timing", cost as u64);
    Ok(cost)
}

/// 前端按钮也可触发截图（不依赖全局快捷键）；返回覆盖窗打开耗时（ms）。
/// 必须在 worker 线程执行（建覆盖窗会阻塞等待主线程事件循环）。
#[tauri::command]
async fn trigger_capture(app: AppHandle) -> Result<u128, String> {
    tauri::async_runtime::spawn_blocking(move || start_capture_inner(&app))
        .await
        .map_err(|e| format!("抓屏任务失败: {e}"))?
}

#[tauri::command]
fn last_capture_ms(state: State<'_, AppState>) -> u64 {
    state.last_capture_ms.load(Ordering::SeqCst)
}

/// 调试入口：触发一次截图流程并返回覆盖窗打开耗时（无参调用便于外部子进程验证）。
#[tauri::command]
async fn __snap_capture(app: AppHandle) -> Result<u128, String> {
    tauri::async_runtime::spawn_blocking(move || start_capture_inner(&app))
        .await
        .map_err(|e| format!("抓屏任务失败: {e}"))?
}

#[tauri::command]
async fn start_capture(app: AppHandle) -> Result<u128, String> {
    tauri::async_runtime::spawn_blocking(move || start_capture_inner(&app))
        .await
        .map_err(|e| format!("抓屏任务失败: {e}"))?
}

/// 覆盖窗退出：放弃当前截图，隐藏覆盖窗；轻量模式下销毁覆盖窗以释放 WebView。
/// 覆盖窗前端数据校验：若抓屏结果字节数不足（异常），返回错误让前端立即退出。
#[tauri::command]
fn validate_capture(state: State<'_, AppState>) -> Result<(), String> {
    let shot = state.shot.lock();
    let info = shot.info.as_ref().ok_or_else(|| "没有抓屏数据".to_string())?;
    let rgba = shot.rgba.as_ref().ok_or_else(|| "没有抓屏数据".to_string())?;
    let expect = info.width as usize * info.height as usize * 4;
    if rgba.len() < expect {
        return Err(format!(
            "抓屏数据不完整：{} 字节 / 期望 {} 字节",
            rgba.len(),
            expect
        ));
    }
    Ok(())
}

#[tauri::command]
fn close_overlay(app: AppHandle) {
    // 覆盖窗常驻隐藏复用，同时释放大体积 RGBA，旧图不能被下次挂载补拉。
    close_overlay_inner(&app);
}

// ---------------------------------------------------------------------------
// 命令：剪贴板 / 保存
// ---------------------------------------------------------------------------

fn copy_png_to_clipboard(png: &[u8]) -> Result<(), String> {
    let img = image::load_from_memory(png)
        .map_err(|e| format!("解析图片失败: {e}"))?
        .to_rgba8();
    clipboard_set_rgba(
        img.width() as usize,
        img.height() as usize,
        img.into_raw(),
    )
}

/// 完成：把 PNG 图片写入系统剪贴板。
/// 异步执行：PNG 解码 + 剪贴板写入在阻塞线程池中完成，避免同步命令占住 WebView 主线程造成按钮「迟滞」。
#[tauri::command]
async fn copy_image(payload: ImagePayload) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || copy_png_to_clipboard(&payload.png))
        .await
        .map_err(|e| format!("复制任务失败: {e}"))?
}

/// 剪贴板写入辅助（PNG 压缩路径复用）。与 `copy_rgba` 共享相同原子写入策略（见下）。
fn clipboard_set_rgba(width: usize, height: usize, bytes: Vec<u8>) -> Result<(), String> {
    let mut cb = arboard::Clipboard::new().map_err(|e| format!("打开剪贴板失败: {e}"))?;
    cb.set_image(arboard::ImageData {
        width,
        height,
        bytes: bytes.into(),
    })
    .map_err(|e| format!("写入剪贴板失败: {e}"))
}

/// 把 xcap 裁剪出的原生像素（不经前端 canvas）直接写入剪贴板。
/// 完成复制（无标注）：直接从本次抓屏缓存底图裁剪，绝不实时重抓屏幕。
/// 实时重抓会把仍在显示的覆盖窗识别框/蓝框/功能条截进图片，也会因屏幕变化与选区预览不一致。
#[tauri::command]
async fn copy_region_original(state: State<'_, AppState>, x: i32, y: i32, w: u32, h: u32) -> Result<(), String> {
    // 先复制裁剪结果再释放锁，剪贴板写入/内存释放留在后台线程，避免主线程长时间占用。
    let img = {
        let shot = state.shot.lock();
        let rgba = shot.rgba.as_ref().ok_or_else(|| "没有缓存的抓屏底图".to_string())?;
        let info = shot.info.as_ref().ok_or_else(|| "没有抓屏信息".to_string())?;
        capture::crop_rgba_buf(rgba, info.origin_x, info.origin_y, info.width, info.height, x, y, w, h)
            .ok_or_else(|| "区域超出屏幕".to_string())?
    };
    tauri::async_runtime::spawn_blocking(move || {
        let (cw, ch) = (img.width() as usize, img.height() as usize);
        clipboard_set_rgba(cw, ch, img.into_raw())
    })
    .await
    .map_err(|e| format!("复制任务失败: {e}"))?
}

/// 二进制请求体格式：[width u32 LE][height u32 LE][RGBA 原始像素]。
/// 走 Tauri 2 的 `Request` 原始字节通道（application/octet-stream），
/// 几 MB~几十 MB 像素不做 JSON 数字数组解析，前端发/后端收都是纯内存拷贝级别。
fn parse_rgba_request(request: &tauri::ipc::Request<'_>) -> Result<(usize, usize, Vec<u8>), String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("copy_rgba 需要二进制请求体".to_string());
    };
    if bytes.len() < 8 {
        return Err("RGBA 头部不完整".to_string());
    }
    let w = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as usize;
    let h = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]) as usize;
    if w == 0 || h == 0 {
        return Err("图片尺寸无效".to_string());
    }
    let need = w.checked_mul(h).and_then(|n| n.checked_mul(4)).ok_or_else(|| "图片尺寸溢出".to_string())?;
    if bytes.len() - 8 != need {
        return Err("RGBA 数据长度与尺寸不匹配".to_string());
    }
    Ok((w, h, bytes[8..].to_vec()))
}

/// 覆盖窗「完成」复制：二进制通道（前端合成 RGBA 直传），跳过 PNG 编解码与 JSON 序列化。
#[tauri::command]
async fn copy_rgba(request: tauri::ipc::Request<'_>) -> Result<(), String> {
    let (w, h, rgba) = parse_rgba_request(&request)?;
    tauri::async_runtime::spawn_blocking(move || clipboard_set_rgba(w, h, rgba))
        .await
        .map_err(|e| format!("复制任务失败: {e}"))?
}

/// 预裁剪原屏区域（无标注完成时使用）：返回 [width u32 LE][height u32 LE][RGBA] 二进制。
/// 与 `copy_region_original` 使用同一份缓存底图，保证像素与预览一致。
#[tauri::command]
fn get_region_rgba(state: State<'_, AppState>, x: i32, y: i32, w: u32, h: u32) -> Result<tauri::ipc::Response, String> {
    let img = {
        let shot = state.shot.lock();
        let rgba = shot.rgba.as_ref().ok_or_else(|| "没有缓存的抓屏底图".to_string())?;
        let info = shot.info.as_ref().ok_or_else(|| "没有抓屏信息".to_string())?;
        capture::crop_rgba_buf(rgba, info.origin_x, info.origin_y, info.width, info.height, x, y, w, h)
            .ok_or_else(|| "区域超出屏幕".to_string())?
    };
    let (cw, ch) = (img.width(), img.height());
    let mut out = Vec::with_capacity(8 + (cw as usize * ch as usize * 4));
    out.extend_from_slice(&cw.to_le_bytes());
    out.extend_from_slice(&ch.to_le_bytes());
    out.extend_from_slice(img.as_raw());
    Ok(tauri::ipc::Response::new(out))
}

fn default_save_dir(app: &AppHandle) -> std::path::PathBuf {
    let s = settings::load(app);
    if let Some(dir) = s.save_dir.filter(|d| !d.trim().is_empty()) {
        let pb = std::path::PathBuf::from(dir);
        if pb.is_dir() {
            return pb;
        }
    }
    dirs::picture_dir()
        .or_else(dirs::download_dir)
        .or_else(dirs::home_dir)
        .unwrap_or_else(|| std::path::PathBuf::from("."))
}

fn remember_save_dir(app: &AppHandle, file_path: &std::path::Path) {
    let Some(parent) = file_path.parent() else { return };
    if parent.as_os_str().is_empty() { return; }
    let dir_str = parent.to_string_lossy().to_string();
    let mut s = settings::load(app);
    if s.save_dir.as_deref() != Some(dir_str.as_str()) {
        s.save_dir = Some(dir_str);
        let _ = settings::save(app, &s);
    }
}

/// 异步：写盘与设置读取都在阻塞线程池，避免同步命令占住 WebView 主线程。
/// 二进制通道：PNG 字节直接作为请求体（application/octet-stream）传入，目标路径放在
/// `x-save-path` 请求头（encodeURIComponent 编码），彻底避免 `Array.from(png)` 产生几十万元素的 JSON 数组。
#[tauri::command]
async fn save_png(app: AppHandle, request: tauri::ipc::Request<'_>) -> Result<String, String> {
    let path = match request.headers().get("x-save-path") {
        Some(v) => {
            let encoded = v.to_str().map_err(|_| "保存路径编码无效".to_string())?;
            urlencoding::decode(encoded)
                .map_err(|_| "保存路径解码失败".to_string())?
                .into_owned()
        }
        None => String::new(),
    };
    let tauri::ipc::InvokeBody::Raw(body) = request.body() else {
        return Err("save_png 需要二进制 PNG 数据".to_string());
    };
    let png = body.to_vec();
    tauri::async_runtime::spawn_blocking(move || -> Result<String, String> {
        let p = if path.trim().is_empty() {
            let dir = default_save_dir(&app);
            let stamp = chrono::Local::now().format("%Y%m%d_%H%M%S");
            dir.join(format!("图灵截屏_{stamp}.png"))
        } else {
            std::path::PathBuf::from(path)
        };
        if let Some(parent) = p.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("创建保存目录失败: {e}"))?;
        }
        std::fs::write(&p, &png).map_err(|e| format!("保存图片失败: {e}"))?;
        remember_save_dir(&app, &p);
        Ok(p.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| format!("保存任务失败: {e}"))?
}

#[tauri::command]
async fn default_save_path(app: AppHandle, file_name: Option<String>) -> String {
    let fallback_name = file_name
        .as_ref()
        .filter(|n| !n.trim().is_empty())
        .cloned()
        .unwrap_or_else(|| {
            let stamp = chrono::Local::now().format("%Y%m%d_%H%M%S");
            format!("图灵截屏_{stamp}.png")
        });
    tauri::async_runtime::spawn_blocking(move || {
        let dir = default_save_dir(&app);
        let name = match file_name.filter(|n| !n.trim().is_empty()) {
            Some(n) => n,
            None => {
                let stamp = chrono::Local::now().format("%Y%m%d_%H%M%S");
                format!("图灵截屏_{stamp}.png")
            }
        };
        dir.join(name).to_string_lossy().to_string()
    })
    .await
    .unwrap_or(fallback_name)
}

// ---------------------------------------------------------------------------
// 命令：置顶窗口（pin 模式）
// ---------------------------------------------------------------------------

// 三合一弹窗透明外扩边与底部外置工具条带（CSS px）
const PIN_CHROME_SIDE: f64 = 12.0; // 左右各 6
const PIN_CHROME_TOP_BOT: f64 = 70.0; // 上 6 + 下 6 + (10 + 48) 底部工具条带
const PIN_OUTER_PAD: f64 = 6.0;
const PIN_BELOW_CARD_CSS: f64 = 64.0; // 白底卡片底边以下的工具条占高（70 - 6）

/// 计算三合一弹窗白底卡片几何（全部为物理像素）：返回 (card_x, card_y, card_w, card_h)。
/// 选区面积占所在屏面积 < 1/6 或 > 1/2 时：卡片面积统一为屏幕面积的 1/3，保持选区宽高比不变，
/// 中心对齐选区中心并夹紧在屏幕范围内（底部预留外置工具条带，不越出屏幕底边）；
/// 其余区间：卡片与选区等大同位置（左上角对齐选区左上角）。
#[allow(clippy::too_many_arguments)]
fn pin_card_geometry(
    sel_x: i32,
    sel_y: i32,
    sel_w: i32,
    sel_h: i32,
    mon_x: i32,
    mon_y: i32,
    mon_w: u32,
    mon_h: u32,
    ms: f64,
) -> (i32, i32, i32, i32) {
    let sel_area = sel_w as f64 * sel_h as f64;
    let mon_area = mon_w as f64 * mon_h as f64;
    let ratio = if mon_area > 0.0 { sel_area / mon_area } else { 0.0 };

    if ratio >= 1.0 / 6.0 && ratio <= 0.5 || mon_w == 0 || mon_h == 0 {
        return (sel_x, sel_y, sel_w, sel_h);
    }

    // 面积缩放到屏幕 1/3，线性缩放系数 k = sqrt((屏面积/3) / 选区面积)，宽高同乘 k 故比例不变
    let k = (mon_area / 3.0 / sel_area.max(1.0)).sqrt();
    let cw = (sel_w as f64 * k).round().max(1.0) as i32;
    let ch = (sel_h as f64 * k).round().max(1.0) as i32;

    let cx_center = sel_x as f64 + sel_w as f64 / 2.0;
    let cy_center = sel_y as f64 + sel_h as f64 / 2.0;
    let mut cx = (cx_center - cw as f64 / 2.0).round() as i32;
    let mut cy = (cy_center - ch as f64 / 2.0).round() as i32;

    let below_card = (PIN_BELOW_CARD_CSS * ms).round() as i32;
    let min_cx = mon_x;
    let max_cx = (mon_x + mon_w as i32 - cw).max(min_cx);
    let min_cy = mon_y;
    let max_cy = (mon_y + mon_h as i32 - below_card - ch).max(min_cy);
    cx = cx.clamp(min_cx, max_cx);
    cy = cy.clamp(min_cy, max_cy);
    (cx, cy, cw, ch)
}

#[tauri::command]
async fn create_pin_window(
    app: AppHandle,
    payload: ImagePayload,
    x: i32,
    y: i32,
    mode: Option<String>,
) -> Result<String, String> {
    // Tauri 官方要求（wry#583）：Windows 下绝不能在同步命令或主线程事件回调里创建 WebView，
    // 否则 WebView2 初始化半死锁（窗口外壳可见但永远停在 about:blank，渲染器与关闭命令全部失效）。
    tauri::async_runtime::spawn_blocking(move || -> Result<String, String> {
        let state = app.state::<AppState>();
        let seq = state.pin_seq.fetch_add(1, Ordering::SeqCst) + 1;
        let label = format!("pin-{}", seq);
        let (w, h) = (payload.width as i32, payload.height as i32);
        if w <= 0 || h <= 0 {
            return Err("图片尺寸无效".into());
        }
        // 默认尺寸与截取范围一致：payload.width/height 为导出 PNG 的物理像素，
        // 换算成所在显示器逻辑像素保证 1:1 显示；建窗后再用 PhysicalSize/PhysicalPosition 精确落到原选框位置。
        let infos = crate::capture::monitor_infos().unwrap_or_default();
        // 选区中心所在显示器（跨屏或角落选区比左上角更稳定），回落左上角命中 → 主屏
        let cx_phys = x + w / 2;
        let cy_phys = y + h / 2;
        let mon = infos
            .iter()
            .find(|m| {
                cx_phys >= m.x
                    && cx_phys < m.x + m.width as i32
                    && cy_phys >= m.y
                    && cy_phys < m.y + m.height as i32
            })
            .or_else(|| {
                infos.iter().find(|m| {
                    x >= m.x && x < m.x + m.width as i32 && y >= m.y && y < m.y + m.height as i32
                })
            })
            .or_else(|| infos.iter().find(|m| m.primary));
        let ms = mon
            .map(|m| m.scale as f64)
            .filter(|s| *s > 0.0)
            .unwrap_or(1.0);

        // 保存图片到 app data 临时目录，供置顶窗读取
        let dir = app
            .path()
            .app_data_dir()
            .unwrap_or_else(|_| std::path::PathBuf::from("."))
            .join("pins");
        std::fs::create_dir_all(&dir).ok();
        let file = dir.join(format!("{label}.png"));
        std::fs::write(&file, &payload.png).map_err(|e| format!("写入置顶图片失败: {e}"))?;

        let mode_str = match mode.as_deref() {
            Some("translate") => "translate",
            Some("ocr") => "ocr",
            _ => "pin",
        };
        let url = format!("pin.html?mode={mode_str}");
        let title = match mode_str {
            "translate" => "图灵截屏 · 图片翻译",
            "ocr" => "图灵截屏 · 提取文字",
            _ => "图灵截屏 · 置顶",
        };

        // 三个入口（置顶/翻译/提取文字）统一：默认白底卡片与选区等大同位置；
        // 选区面积 < 屏面积 1/6 或 > 1/2 时，卡片面积取屏面积 1/3 且保持选区比例不变。
        // 功能条显示在卡片外侧下方条带，透明外扩边 6 CSS px。
        let (mx, my, mw, mh) = mon
            .map(|m| (m.x, m.y, m.width, m.height))
            .unwrap_or((x, y, w.max(1) as u32, h.max(1) as u32));
        let (card_x, card_y, card_w, card_h) =
            pin_card_geometry(x, y, w, h, mx, my, mw, mh, ms);
        let pad_phys = (PIN_OUTER_PAD * ms).round() as i32;
        let pw = card_w + (PIN_CHROME_SIDE * ms).round() as i32;
        let ph = card_h + (PIN_CHROME_TOP_BOT * ms).round() as i32;
        let px = card_x - pad_phys;
        let py = card_y - pad_phys;

        let win = WebviewWindowBuilder::new(&app, &label, WebviewUrl::App(url.into()))
            .title(title)
            .inner_size(pw as f64 / ms as f64, ph as f64 / ms as f64)
            .decorations(false)
            .transparent(true)
            .shadow(false)
            .resizable(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .build()
            .map_err(|e| {
                let _ = std::fs::remove_file(&file);
                format!("创建置顶窗失败: {e}")
            })?;
        let _ = win.set_always_on_top(true);
        // 物理像素精确设定尺寸与位置：三个入口卡片均覆盖原选框位置与大小；后续缩放按比例执行。
        let _ = win.set_size(PhysicalSize::new(pw as u32, ph as u32));
        let _ = win.set_position(PhysicalPosition::new(px, py));

        // 在当前 worker 线程调用：插件内部派发到主线程执行并同步等待（worker 不占用主线程，不会自锁）。
        if let Err(e) = app.wallpaper().pin(PinRequest::new(&label)) {
            append_diag(&format!("[pin] wallpaper pin fallback to always_on_top: {e}"));
        }
        Ok(label)
    })
    .await
    .map_err(|e| format!("置顶窗口任务异常: {e}"))?
}

/// 置顶窗口拖拽移动（无边框窗口，由前端 bars 触发）。
#[tauri::command]
fn pin_set_position(app: AppHandle, label: String, x: i32, y: i32) {
    if let Some(win) = app.get_webview_window(&label) {
        let _ = win.set_position(PhysicalPosition::new(x, y));
    }
}

#[tauri::command]
async fn close_pin_window(app: AppHandle, label: String) {
    // 先立即隐藏窗口（用户点击「退出」立刻看到窗口消失），再做壁纸解钉/销毁/删临时文件等耗时收尾。
    if let Some(win) = app.get_webview_window(&label) {
        let _ = win.hide();
    }
    let _ = tauri::async_runtime::spawn_blocking(move || {
        let _ = app.wallpaper().unpin(UnpinRequest::new(&label));
        if let Some(win) = app.get_webview_window(&label) {
            let _ = win.destroy();
        }
        let dir = app
            .path()
            .app_data_dir()
            .unwrap_or_else(|_| std::path::PathBuf::from("."))
            .join("pins");
        let _ = std::fs::remove_file(dir.join(format!("{label}.png")));
    })
    .await;
}

#[tauri::command]
fn get_pin_image(app: AppHandle, label: String) -> Option<String> {
    let dir = app
        .path()
        .app_data_dir()
        .unwrap_or_else(|_| std::path::PathBuf::from("."))
        .join("pins");
    let bytes = std::fs::read(dir.join(format!("{label}.png"))).ok()?;
    Some(base64::engine::general_purpose::STANDARD.encode(bytes))
}

// ---------------------------------------------------------------------------
// 命令：交互式滚动截屏（对标微信桌面版：覆盖窗穿透，用户直接滚原窗口，后台实时拼接）
// ---------------------------------------------------------------------------

fn stop_scroll_session_inner(app: &AppHandle) {
    let state = app.state::<AppState>();
    if let Some(s) = state.scroll_session.lock().take() {
        s.stop.store(true, Ordering::SeqCst);
    }
    if let Some(pv) = app.get_webview_window("scroll-preview") {
        let _ = pv.hide();
    }
    if let Some(win) = app.get_webview_window("overlay") {
        let _ = win.set_ignore_cursor_events(false);
    }
}

#[cfg(windows)]
fn focus_underlying_window(cx: i32, cy: i32) {
    use windows::Win32::Foundation::{HWND, POINT};
    use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
    use windows::Win32::UI::WindowsAndMessaging::{
        GetAncestor, GetForegroundWindow, GetWindowThreadProcessId, SetForegroundWindow,
        SetWindowPos, WindowFromPoint, HWND_TOP, SWP_NOMOVE, SWP_NOSIZE, GA_ROOT,
    };
    let our_pid = std::process::id();
    unsafe {
        let h = WindowFromPoint(POINT { x: cx, y: cy });
        if h.0.is_null() {
            return;
        }
        let root = GetAncestor(h, GA_ROOT);
        let target: HWND = if root.0.is_null() { h } else { root };
        let mut pid = 0u32;
        let target_tid = GetWindowThreadProcessId(target, Some(&mut pid));
        if pid == 0 || pid == our_pid || target.0.is_null() {
            return;
        }
        // 把目标窗口提升到普通窗口 z 序最顶（避免被开发版 cmd 控制台等窗口遮挡），再尝试切前台焦点
        let _ = SetWindowPos(target, Some(HWND_TOP), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE);
        let fg = GetForegroundWindow();
        let fg_tid = if fg.0.is_null() { 0 } else { GetWindowThreadProcessId(fg, None) };
        let cur_tid = GetCurrentThreadId();
        if fg_tid != 0 && fg_tid != cur_tid {
            let _ = AttachThreadInput(cur_tid, fg_tid, true);
        }
        let _ = SetForegroundWindow(target);
        if fg_tid != 0 && fg_tid != cur_tid {
            let _ = AttachThreadInput(cur_tid, fg_tid, false);
        }
        let _ = target_tid;
    }
}

#[cfg(not(windows))]
fn focus_underlying_window(_cx: i32, _cy: i32) {}

/// 开启交互式滚动截屏：覆盖窗保留选框与功能条并开启鼠标穿透（悬停功能条自动恢复点击），
/// 右侧独立预览窗实时显示拼接缩略图，用户直接在原网页滚动。
#[tauri::command]
async fn start_scroll_session(
    app: AppHandle,
    x: i32,
    y: i32,
    w: i32,
    h: i32,
    tb_x: i32,
    tb_y: i32,
    tb_w: i32,
    tb_h: i32,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        if w < 32 || h < 40 {
            return Err("选框太小，无法滚动截屏".into());
        }
        stop_scroll_session_inner(&app);
        *app.state::<AppState>().long_result.lock() = None;

        let region = WinRect {
            x,
            y,
            w,
            h,
            title: String::new(),
            hwnd: 0,
            children: Vec::new(),
        };

        // 覆盖窗保持显示（前端已把选框内部画成全透明并等两帧 RAF 合成），开启鼠标穿透让滚轮直达网页
        let overlay = app.get_webview_window("overlay");
        let first = scroll::capture_region(&region)?;

        // 右侧实时预览窗位置：优先放在选区所在显示器右侧、避开选框范围
        let infos = crate::capture::monitor_infos().unwrap_or_default();
        let cx = x + w / 2;
        let cy = y + h / 2;
        let mon = infos
            .iter()
            .find(|m| cx >= m.x && cx <= m.x + m.width as i32 && cy >= m.y && cy <= m.y + m.height as i32)
            .or_else(|| infos.first())
            .cloned();
        let (mx, my, mw, mh, ms) = mon
            .map(|m| (m.x, m.y, m.width as i32, m.height as i32, m.scale as f64))
            .unwrap_or((0, 0, 1920, 1080, 1.0));
        // 对标微信：紧贴选框右侧外约 12px 的无边框预览窗，顶边与选框顶边对齐；右侧放不下时退左侧外
        let pv_w_css = 300.0;
        let mon_h_css = mh as f64 / ms;
        let pv_h_css = (h as f64 / ms).clamp(260.0, (mon_h_css * 0.72).max(260.0));
        let pv_w_phys = (pv_w_css * ms).round() as i32;
        let pv_h_phys = (pv_h_css * ms).round() as i32;
        let gap = (12.0 * ms).round() as i32;
        let pv_y0 = y.clamp(my, (my + mh - pv_h_phys).max(my));
        let overlaps_sel = |px: i32, py: i32| -> bool {
            px < x + w + 4 && px + pv_w_phys > x - 4 && py < y + h + 4 && py + pv_h_phys > y - 4
        };
        let overlaps_tb = |px: i32, py: i32| -> bool {
            tb_w > 0
                && tb_h > 0
                && px < tb_x + tb_w + gap
                && px + pv_w_phys > tb_x - gap
                && py < tb_y + tb_h + gap
                && py + pv_h_phys > tb_y - gap
        };
        let fits_mon = |px: i32, py: i32| -> bool {
            px >= mx
                && py >= my
                && px + pv_w_phys <= mx + mw
                && py + pv_h_phys <= my + mh
        };
        let mut candidates = vec![(x + w + gap, pv_y0)];
        // 若右侧有竖向功能条且挡住首选位置，预览窗排在功能条右侧（仍紧贴选框右边一带）
        if tb_w > 0 && tb_x >= x + w - gap {
            candidates.push((tb_x + tb_w + gap, pv_y0));
        }
        candidates.push((x - gap - pv_w_phys, pv_y0));
        candidates.push((mx + mw - pv_w_phys - gap, my + gap));
        candidates.push((mx + mw - pv_w_phys - gap, my + mh - pv_h_phys - gap));

        let mut chosen = None;
        for &(cx, cy) in &candidates {
            if fits_mon(cx, cy) && !overlaps_sel(cx, cy) && !overlaps_tb(cx, cy) {
                chosen = Some((cx, cy));
                break;
            }
        }
        let (mut pv_x, mut pv_y) = chosen.unwrap_or((x + w + gap, pv_y0));
        pv_x = pv_x.clamp(mx, (mx + mw - pv_w_phys).max(mx));
        pv_y = pv_y.clamp(my, (my + mh - pv_h_phys).max(my));

        let preview = if let Some(existing) = app.get_webview_window("scroll-preview") {
            existing
        } else {
            WebviewWindowBuilder::new(&app, "scroll-preview", WebviewUrl::App("preview.html".into()))
                .title("长图预览")
                .inner_size(pv_w_css, pv_h_css)
                .decorations(false)
                .resizable(false)
                .always_on_top(true)
                .skip_taskbar(true)
                .transparent(false)
                .focused(false)
                .visible(false)
                .build()
                .map_err(|e| format!("创建预览窗失败: {e}"))?
        };
        let _ = preview.set_decorations(false);
        let _ = preview.set_ignore_cursor_events(true);
        let sf = preview.scale_factor().unwrap_or(ms);
        let _ = preview.set_size(PhysicalSize::new(
            (pv_w_css * sf).round() as u32,
            (pv_h_css * sf).round() as u32,
        ));
        let _ = preview.set_position(PhysicalPosition::new(pv_x, pv_y));
        let _ = preview.show();
        raise_topmost(&preview);

        // 把前台焦点与 z 序交还给选框下方的目标程序（浏览器等），然后确保覆盖窗与预览窗仍在最上层
        focus_underlying_window(x + w / 2, y + h / 2);
        if let Some(ref win) = overlay {
            let _ = win.show();
            win.set_ignore_cursor_events(true).map_err(|e| format!("开启鼠标穿透失败: {e}"))?;
            raise_topmost(win);
        }
        raise_topmost(&preview);

        let shared = Arc::new(ScrollSessionShared {
            stop: AtomicBool::new(false),
            finish_notified: AtomicBool::new(false),
            acc: Mutex::new(scroll::StitchAccumulator::new(first)),
        });
        *app.state::<AppState>().scroll_session.lock() = Some(shared.clone());
        let _ = app.emit("scroll-progress", json!({ "width": w, "height": h, "segments": 1 }));

        // 独立 10ms 键盘监控：Esc 直接退出整个截屏；Enter 触发完成复制（与功能条确认按钮一致）
        #[cfg(windows)]
        {
            let app_key = app.clone();
            let shared_key = shared.clone();
            std::thread::spawn(move || {
                use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_ESCAPE, VK_RETURN};
                let mut prev_esc = false;
                let mut prev_enter = false;
                while !shared_key.stop.load(Ordering::SeqCst) {
                    unsafe {
                        let esc = (GetAsyncKeyState(VK_ESCAPE.0 as i32) as u16 & 0x8000) != 0;
                        let enter = (GetAsyncKeyState(VK_RETURN.0 as i32) as u16 & 0x8000) != 0;
                        if esc && !prev_esc {
                            shared_key.stop.store(true, Ordering::SeqCst);
                            close_overlay_inner(&app_key);
                            break;
                        }
                        if enter && !prev_enter && !shared_key.finish_notified.swap(true, Ordering::SeqCst) {
                            let _ = app_key.emit("scroll-finish", ());
                        }
                        prev_esc = esc;
                        prev_enter = enter;
                    }
                    std::thread::sleep(Duration::from_millis(10));
                }
            });
        }

        let app_loop = app.clone();
        std::thread::spawn(move || {
            let mut last_poll: Option<RgbaImage> = None;
            let mut click_through = true;
            let mut last_hover_check = Instant::now() - Duration::from_millis(100);
            while !shared.stop.load(Ordering::SeqCst) {
                // 鼠标悬停到功能条区域时临时关闭穿透让按钮可点；移回网页后恢复穿透滚动
                if last_hover_check.elapsed() >= Duration::from_millis(30) {
                    last_hover_check = Instant::now();
                    let (mx_c, my_c) = cursor_position_raw();
                    let pad = 8;
                    let in_tb = tb_w > 0
                        && mx_c >= tb_x - pad
                        && mx_c <= tb_x + tb_w + pad
                        && my_c >= tb_y - pad
                        && my_c <= tb_y + tb_h + pad;
                    if in_tb == click_through {
                        if let Some(ref win) = app_loop.get_webview_window("overlay") {
                            let _ = win.set_ignore_cursor_events(!in_tb);
                        }
                        click_through = !in_tb;
                    }
                }

                if let Ok(frame) = scroll::capture_region(&region) {
                    // 停稳判定：与上一采样帧相比画面已基本不变（滚动动画已结束，文字无 GPU 插值模糊）
                    let settled = last_poll
                        .as_ref()
                        .map(|p| scroll::coarse_gray_diff(p, &frame) < 1.2)
                        .unwrap_or(true);
                    last_poll = Some(frame.clone());
                    let mut guard = shared.acc.lock();
                    if guard.push(&frame, settled) {
                        let _ = app_loop.emit(
                            "scroll-progress",
                            json!({
                                "width": guard.w as u32,
                                "height": guard.canvas_rows as u32,
                                "segments": guard.segments,
                            }),
                        );
                    }
                }
                std::thread::sleep(Duration::from_millis(35));
            }
        });
        Ok(())
    })
    .await
    .map_err(|e| format!("滚动会话启动失败: {e}"))?
}

/// 取消滚动会话但保留普通选区截图（供界面内部状态恢复调用）。
#[tauri::command]
async fn cancel_scroll_session(app: AppHandle) -> Result<(), String> {
    stop_scroll_session_inner(&app);
    if let Some(win) = app.get_webview_window("overlay") {
        let _ = win.show();
        raise_topmost(&win);
        let _ = win.set_focus();
    }
    Ok(())
}

/// 实时缩略预览二进制：[tw u32 LE][th u32 LE][RGBA]；无会话时 tw=th=0。
#[tauri::command]
fn get_scroll_preview_frame_meta(app: AppHandle) -> serde_json::Value {
    if let Some(s) = app.state::<AppState>().scroll_session.lock().as_ref() {
        let g = s.acc.lock();
        return json!({ "width": g.w as u32, "height": g.canvas_rows as u32, "segments": g.segments });
    }
    json!({ "width": 0, "height": 0, "segments": 0 })
}

#[tauri::command]
async fn get_scroll_preview_frame(app: AppHandle, max_w: u32, max_h: u32) -> tauri::ipc::Response {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let guard_opt = state.scroll_session.lock();
        let mut out = Vec::new();
        if let Some(shared) = guard_opt.as_ref() {
            let acc = shared.acc.lock();
            let (tw, th, rgba) = acc.make_thumbnail(max_w, max_h);
            out.reserve(8 + rgba.len());
            out.extend_from_slice(&tw.to_le_bytes());
            out.extend_from_slice(&th.to_le_bytes());
            out.extend_from_slice(&rgba);
        } else {
            out.extend_from_slice(&0u32.to_le_bytes());
            out.extend_from_slice(&0u32.to_le_bytes());
        }
        tauri::ipc::Response::new(out)
    })
    .await
    .unwrap_or_else(|_| tauri::ipc::Response::new(vec![0u8; 8]))
}

/// 结束滚动采集：停止抓帧、关闭右侧预览、恢复覆盖窗交互，原分辨率长图存入后端供保存/复制。
/// 不自动写盘、不自动复制：由用户点功能条「保存」（弹保存框）或「完成」（复制到剪贴板）决定。
#[tauri::command]
async fn finish_scroll_session(app: AppHandle) -> Result<(u32, u32), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let taken = state.scroll_session.lock().take();
        if let Some(shared) = taken {
            shared.stop.store(true, Ordering::SeqCst);
            if let Some(pv) = app.get_webview_window("scroll-preview") {
                let _ = pv.hide();
            }
            if let Some(win) = app.get_webview_window("overlay") {
                let _ = win.set_ignore_cursor_events(false);
                let _ = win.show();
                raise_topmost(&win);
                let _ = win.set_focus();
            }
            let guard = shared.acc.lock();
            let w = guard.w as u32;
            let h = guard.canvas_rows as u32;
            *state.long_result.lock() = Some((w, h, guard.canvas.clone()));
            Ok((w, h))
        } else {
            // 已被并发调用收口过：若 long_result 已有结果直接返回，保证幂等不重复报错
            if let Some((w, h, _)) = state.long_result.lock().as_ref() {
                return Ok((*w, *h));
            }
            Err("当前没有进行中的滚动截屏".into())
        }
    })
    .await
    .map_err(|e| format!("结束滚动截屏失败: {e}"))?
}

#[tauri::command]
async fn copy_long_image(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
        let state = app.state::<AppState>();
        let guard = state.long_result.lock();
        let (w, h, rgba) = guard.as_ref().ok_or_else(|| "没有可复制的长图".to_string())?;
        clipboard_set_rgba(*w as usize, *h as usize, rgba.clone())
    })
    .await
    .map_err(|e| format!("复制长图任务失败: {e}"))?
}

#[tauri::command]
async fn save_long_image(app: AppHandle, path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<String, String> {
        // 仅在锁内 clone 一次 RGBA（长图可达几十 MB，尽快释放锁，避免阻塞其他命令）
        let img = {
            let state = app.state::<AppState>();
            let guard = state.long_result.lock();
            let (w, h, rgba) = guard.as_ref().ok_or_else(|| "没有可保存的长图".to_string())?;
            RgbaImage::from_raw(*w, *h, rgba.clone()).ok_or_else(|| "长图数据无效".to_string())?
        };
        let png = capture::encode_png(&img)?;
        let p = if path.trim().is_empty() {
            let dir = default_save_dir(&app);
            let stamp = chrono::Local::now().format("%Y%m%d_%H%M%S");
            dir.join(format!("图灵截屏_长截图_{stamp}.png"))
        } else {
            std::path::PathBuf::from(path)
        };
        if let Some(parent) = p.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("创建保存目录失败: {e}"))?;
        }
        std::fs::write(&p, &png).map_err(|e| format!("保存长图失败: {e}"))?;
        remember_save_dir(&app, &p);
        Ok(p.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| format!("保存长图任务失败: {e}"))?
}

#[tauri::command]
fn png_dimensions(png: Vec<u8>) -> Result<(u32, u32), String> {
    let img = image::load_from_memory(&png).map_err(|e| format!("解析 PNG 失败: {e}"))?;
    Ok((img.width(), img.height()))
}

// ---------------------------------------------------------------------------
// 命令：翻译（OCR 文本 -> 在线 API / 离线占位）
// ---------------------------------------------------------------------------

#[derive(serde::Serialize)]
struct TranslateResult {
    text: String,
    offline: bool,
}

#[tauri::command]
async fn translate_text(app: AppHandle, text: String, target: String) -> Result<TranslateResult, String> {
    let s = settings::load(&app);
    let endpoint = s.translate_endpoint.unwrap_or_default();
    if endpoint.trim().is_empty() {
        return Ok(TranslateResult {
            text: format!("[离线占位] {text}"),
            offline: true,
        });
    }
    let key = s.translate_key.unwrap_or_default();
    let model = s.translate_model.unwrap_or_else(|| "gpt-4o-mini".into());
    let url = endpoint.trim().to_string();
    let body = json!({
        "model": model,
        "messages": [
            {"role": "system", "content": format!("把用户的文本翻译为{target}，只返回译文，不要解释。")},
            {"role": "user", "content": text}
        ]
    });
    let text_out = tauri::async_runtime::spawn_blocking(move || -> Result<String, String> {
        let client = reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(|e| format!("初始化 HTTP 客户端失败: {e}"))?;
        let resp = client
            .post(&url)
            .header("Authorization", format!("Bearer {key}"))
            .json(&body)
            .send()
            .map_err(|e| format!("翻译请求失败: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("翻译接口返回 {}", resp.status()));
        }
        let v: serde_json::Value = resp.json().map_err(|e| format!("解析翻译结果失败: {e}"))?;
        Ok(v["choices"][0]["message"]["content"]
            .as_str()
            .unwrap_or("")
            .to_string())
    })
    .await
    .map_err(|e| format!("翻译任务失败: {e}"))??;
    Ok(TranslateResult {
        text: text_out,
        offline: false,
    })
}

/// 判断行主语言用于 MyMemory 显式源语言代码（不支持 auto）：汉字为主则原样保留，假名 ja、谚文 ko、其余 en。
fn mymemory_pair_for_line(line: &str) -> Option<&'static str> {
    let mut cjk = 0usize;
    let mut kana = 0usize;
    let mut hangul = 0usize;
    for c in line.chars() {
        let u = c as u32;
        if (0x4E00..=0x9FFF).contains(&u) { cjk += 1; }
        else if (0x3040..=0x30FF).contains(&u) { kana += 1; }
        else if (0xAC00..=0xD7AF).contains(&u) { hangul += 1; }
    }
    if cjk > 0 && cjk >= kana + hangul {
        return None;
    }
    if kana > hangul && kana > 0 {
        return Some("ja|zh-CN");
    }
    if hangul > 0 && hangul >= kana {
        return Some("ko|zh-CN");
    }
    Some("en|zh-CN")
}

/// MyMemory 免 Key 公共翻译通道（实测国内可直连）：按行并发请求（5 路并发），去重相同行，
/// 严格按输入顺序返回等长译文。单行失败回退原文保留位置；配额耗尽时返回明确错误提示。
fn mymemory_translate_batch(lines: &[String]) -> Result<Vec<String>, String> {
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use parking_lot::Mutex;
    use std::sync::Arc;

    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(12))
        .user_agent("TulingSnapShot/1.0")
        .build()
        .map_err(|e| format!("初始化 HTTP 客户端失败: {e}"))?;

    let mut unique_texts: Vec<String> = Vec::new();
    let mut seen: HashMap<String, usize> = HashMap::new();
    let mut line_to_uid: Vec<Option<usize>> = Vec::with_capacity(lines.len());
    for l in lines {
        let trimmed = l.trim();
        if trimmed.is_empty() || mymemory_pair_for_line(trimmed).is_none() {
            line_to_uid.push(None);
            continue;
        }
        if let Some(&u) = seen.get(trimmed) {
            line_to_uid.push(Some(u));
        } else {
            let u = unique_texts.len();
            seen.insert(trimmed.to_string(), u);
            unique_texts.push(trimmed.to_string());
            line_to_uid.push(Some(u));
        }
    }

    let uid_trans: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(vec![String::new(); unique_texts.len()]));
    let next_idx = AtomicUsize::new(0);
    let quota_hit = AtomicBool::new(false);
    let ok_count = AtomicUsize::new(0);
    let net_err_count = AtomicUsize::new(0);

    let workers = 5.min(unique_texts.len()).max(1);
    std::thread::scope(|scope| {
        for _ in 0..workers {
            let client = &client;
            let uid_trans = &uid_trans;
            let next_idx = &next_idx;
            let quota_hit = &quota_hit;
            let ok_count = &ok_count;
            let net_err_count = &net_err_count;
            let unique_texts = &unique_texts;
            scope.spawn(move || {
                loop {
                    let i = next_idx.fetch_add(1, Ordering::SeqCst);
                    if i >= unique_texts.len() || quota_hit.load(Ordering::SeqCst) {
                        break;
                    }
                    let text = &unique_texts[i];
                    let pair = mymemory_pair_for_line(text).unwrap_or("en|zh-CN");
                    let mut translated: Option<String> = None;
                    for attempt in 0..2 {
                        let res = client
                            .get("https://api.mymemory.translated.net/get")
                            .query(&[("q", text.as_str()), ("langpair", pair)])
                            .send();
                        if let Ok(r) = res {
                            if r.status().is_success() {
                                if let Ok(v) = r.json::<serde_json::Value>() {
                                    if v["quotaFinished"].as_bool() == Some(true) {
                                        quota_hit.store(true, Ordering::SeqCst);
                                        break;
                                    }
                                    let st = v["responseStatus"].as_u64().unwrap_or(0);
                                    let t = v["responseData"]["translatedText"].as_str().unwrap_or("").trim().to_string();
                                    if (st == 200 || st == 203)
                                        && !t.is_empty()
                                        && !t.starts_with("MYMEMORY WARNING")
                                        && !t.contains("IS AN INVALID SOURCE LANGUAGE")
                                    {
                                        translated = Some(t);
                                        break;
                                    }
                                }
                            }
                        } else {
                            net_err_count.fetch_add(1, Ordering::SeqCst);
                        }
                        if attempt == 0 {
                            std::thread::sleep(Duration::from_millis(200));
                        }
                    }
                    if let Some(t) = translated {
                        ok_count.fetch_add(1, Ordering::SeqCst);
                        uid_trans.lock()[i] = t;
                    } else {
                        uid_trans.lock()[i] = text.clone();
                    }
                }
            });
        }
    });

    if quota_hit.load(Ordering::SeqCst) {
        return Err("免费公共翻译今日额度已用完，可明天再试或在主设置界面配置自己的翻译 API".into());
    }
    if !unique_texts.is_empty() && ok_count.load(Ordering::SeqCst) == 0 && net_err_count.load(Ordering::SeqCst) > 0 {
        return Err("免费公共翻译请求网络失败，请检查网络连接后重试".into());
    }

    let done = uid_trans.lock().clone();
    let mut out = Vec::with_capacity(lines.len());
    for (idx, l) in lines.iter().enumerate() {
        match line_to_uid[idx] {
            Some(u) if !done[u].is_empty() => out.push(done[u].clone()),
            _ => out.push(l.trim().to_string()),
        }
    }
    Ok(out)
}

/// 批量逐行翻译：已配置完整 API（接口地址+Key）走 OpenAI 兼容接口；未配置时自动走 MyMemory 免 Key 公共通道。
#[tauri::command]
async fn translate_lines(app: AppHandle, lines: Vec<String>, target: String) -> Result<Vec<String>, String> {
    if lines.is_empty() {
        return Ok(Vec::new());
    }
    let s = settings::load(&app);
    let endpoint = s.translate_endpoint.unwrap_or_default();
    let key = s.translate_key.unwrap_or_default();
    let has_api = !endpoint.trim().is_empty() && !key.trim().is_empty();
    if !has_api {
        return tauri::async_runtime::spawn_blocking(move || mymemory_translate_batch(&lines))
            .await
            .map_err(|e| format!("免费公共翻译任务失败: {e}"))?;
    }
    let model = s.translate_model.unwrap_or_else(|| "gpt-4o-mini".into());
    let url = endpoint.trim().to_string();
    let tgt = if target.trim().is_empty() { "简体中文".to_string() } else { target };

    tauri::async_runtime::spawn_blocking(move || -> Result<Vec<String>, String> {
        let client = reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(45))
            .build()
            .map_err(|e| format!("初始化 HTTP 客户端失败: {e}"))?;
        const SEP: &str = "<<<SEP>>>";
        let mut result_all: Vec<String> = Vec::with_capacity(lines.len());
        for chunk in lines.chunks(60) {
            let user_content = chunk.join(&format!("\n{SEP}\n"));
            let sys_prompt = format!(
                "你是专业图片翻译引擎。用户给你 {n} 行文本，行之间用分隔符 {sep} 分隔。请把每一行都准确自然地翻译为{tgt}，严格保持与输入完全相同的行数和顺序，行与行之间只用一个 {sep} 分隔（换行符可有可无）。不要加编号、不要解释、不要合并或拆分行。",
                n = chunk.len(),
                sep = SEP,
                tgt = tgt
            );
            let body = json!({
                "model": model,
                "messages": [
                    {"role": "system", "content": sys_prompt},
                    {"role": "user", "content": user_content}
                ],
                "temperature": 0.2
            });
            let resp = client
                .post(&url)
                .header("Authorization", format!("Bearer {key}"))
                .json(&body)
                .send()
                .map_err(|e| format!("翻译请求失败: {e}"))?;
            if !resp.status().is_success() {
                return Err(format!("翻译接口返回 {}", resp.status()));
            }
            let v: serde_json::Value = resp.json().map_err(|e| format!("解析翻译结果失败: {e}"))?;
            let content = v["choices"][0]["message"]["content"].as_str().unwrap_or("").to_string();
            let mut parts: Vec<String> = content.split(SEP).map(|p| p.trim().to_string()).collect();
            if parts.len() != chunk.len() {
                let alt: Vec<String> = content
                    .lines()
                    .map(|l| l.trim().replace(SEP, "").to_string())
                    .filter(|l| !l.is_empty())
                    .collect();
                if alt.len() == chunk.len() {
                    parts = alt;
                } else {
                    return Err(format!("翻译返回行数({})与原文({})不一致，请点击翻译重试", parts.len(), chunk.len()));
                }
            }
            result_all.extend(parts);
        }
        Ok(result_all)
    })
    .await
    .map_err(|e| format!("批量翻译任务失败: {e}"))?
}

// ---------------------------------------------------------------------------
// 托盘 / 主窗
// ---------------------------------------------------------------------------

/// 主窗尺寸常量。
const MAIN_W: f64 = 760.0;
const MAIN_H: f64 = 580.0;

/// 把窗口强制显示到前台（Tauri show + Win32 ShowWindow 双保险）。
fn force_show_window(win: &WebviewWindow) {
    let _ = win.show();
    let _ = win.unminimize();
    #[cfg(windows)]
    {
        use windows::Win32::UI::WindowsAndMessaging::{SetForegroundWindow, ShowWindow, SW_RESTORE, SW_SHOWNORMAL};
        if let Ok(hwnd) = win.hwnd() {
            unsafe {
                let _ = ShowWindow(hwnd, SW_RESTORE);
                let _ = ShowWindow(hwnd, SW_SHOWNORMAL);
                let _ = SetForegroundWindow(hwnd);
            }
        }
    }
    let _ = win.set_focus();
}

/// 主窗前端加载完成后调用：显示并聚焦主窗。
#[tauri::command]
fn show_main_frontend(app: AppHandle) {
    if let Some(main) = app.get_webview_window("main") {
        force_show_window(&main);
        // 事件循环首帧阶段 show 可能被覆盖：短周期重试若干次，直到窗口真正可见（幂等）
        let h = app.clone();
        std::thread::spawn(move || {
            for _ in 0..10 {
                std::thread::sleep(Duration::from_millis(150));
                if let Some(w) = h.get_webview_window("main") {
                    if w.is_visible().unwrap_or(false) {
                        break;
                    }
                    force_show_window(&w);
                }
            }
        });
    }
}

/// 按当前虚拟桌面并集调整（已存在的）覆盖窗几何；覆盖窗保持隐藏。
fn fit_overlay_geometry(app: &AppHandle) {
    let Some(win) = app.get_webview_window("overlay") else { return };
    let Ok(infos) = crate::capture::monitor_infos() else { return };
    if infos.is_empty() {
        return;
    }
    let minx = infos.iter().map(|m| m.x).min().unwrap_or(0);
    let miny = infos.iter().map(|m| m.y).min().unwrap_or(0);
    let maxx = infos.iter().map(|m| m.x + m.width as i32).max().unwrap_or(0);
    let maxy = infos.iter().map(|m| m.y + m.height as i32).max().unwrap_or(0);
    let scale = infos
        .iter()
        .find(|m| m.primary)
        .or(infos.first())
        .map(|m| m.scale)
        .unwrap_or(1.0);
    let (x, y, w, h) = (minx, miny, (maxx - minx).max(1) as u32, (maxy - miny).max(1) as u32);
    pin_geometry(&win, (x, y, w, h), scale);
    append_diag(&format!("[overlay] geometry set {w}x{h} @({x},{y})"));
}

/// 创建主窗（不依赖 tauri.conf.json 的窗口声明，轻量模式下也可按需重建）。
fn create_main_window(app: &AppHandle) -> Result<(), String> {
    append_diag("[main] create_main_window call");
    if let Some(main) = app.get_webview_window("main") {
        force_show_window(&main);
        return Ok(());
    }
    append_diag("[main] before build");
    let win = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title("图灵截屏")
        .inner_size(MAIN_W, MAIN_H)
        .min_inner_size(640.0, 480.0)
        .center()
        .build()
        .map_err(|e| format!("创建主窗失败: {e}"))?;
    append_diag("[main] after build");
    #[cfg(windows)]
    {
        use windows::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_SHOWNORMAL};
        if let Ok(hwnd) = win.hwnd() {
            unsafe {
                let _ = ShowWindow(hwnd, SW_SHOWNORMAL);
            }
        }
    }
    let _ = win.set_focus();
    Ok(())
}

fn ensure_main_window(app: &AppHandle) -> Result<(), String> {
    create_main_window(app)
}

fn show_main_window(app: &AppHandle) {
    if let Some(main) = app.get_webview_window("main") {
        force_show_window(&main);
        return;
    }
    // 仅在主窗不存在时后台线程重建（托盘回调在主线程，禁止同步创建 WebView，见 wry#583）。
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let _ = tauri::async_runtime::spawn_blocking(move || {
            if let Err(e) = ensure_main_window(&app) {
                append_diag(&format!("[main] rebuild failed: {e}"));
            }
        })
        .await;
    });
}

static TRAY_CAPTURE_ITEM: std::sync::OnceLock<std::sync::Mutex<Option<MenuItem<tauri::Wry>>>> =
    std::sync::OnceLock::new();

fn tray_capture_text(hotkey: &str) -> String {
    let hk = hotkey.trim();
    let pretty = hk
        .split('+')
        .map(|part| {
            let t = part.trim();
            if t.chars().count() == 1 {
                t.to_uppercase()
            } else {
                t.to_string()
            }
        })
        .collect::<Vec<_>>()
        .join("+");
    format!("截图    {}", pretty)
}

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let hk_now = app.state::<AppState>().hotkey.lock().clone();
    let capture_item = MenuItem::with_id(app, "tray_capture", tray_capture_text(&hk_now), true, None::<&str>)?;
    if let Some(slot) = TRAY_CAPTURE_ITEM.get() {
        if let Ok(mut g) = slot.lock() {
            *g = Some(capture_item.clone());
        }
    } else {
        let _ = TRAY_CAPTURE_ITEM.set(std::sync::Mutex::new(Some(capture_item.clone())));
    }
    let settings_item = MenuItem::with_id(app, "tray_settings", "设置", true, None::<&str>)?;
    let sep = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(app, "tray_quit", "退出", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&capture_item, &settings_item, &sep, &quit_item])?;
    let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/32x32.png"))?;
    TrayIconBuilder::with_id("snaptool-tray")
        .icon(icon)
        .tooltip("图灵截屏")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "tray_capture" => request_capture(app, false),
            "tray_settings" => show_main_window(app),
            "tray_quit" => {
                app.state::<AppState>().quitting.store(true, Ordering::SeqCst);
                app.exit(0)
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        })
        .build(app)?;
    Ok(())
}

// ---------------------------------------------------------------------------
// 应用入口
// ---------------------------------------------------------------------------

/// 供集成测试调用的拼接封装。
pub fn __test_stitch(frames: &[RgbaImage]) -> Result<RgbaImage, String> {
    capture::stitch_vertical(frames)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let start_minimized = std::env::args().any(|a| a == "--minimized");
    let capture_start_minimized = start_minimized;
    let app = tauri::Builder::default()
        // 单实例插件最先注册：第二实例在初始化全局热键/托盘/配置前退出，绝不抢占第一实例的全局快捷键
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            // 开机自启（--minimized）重复拉起时静默退出新实例，不弹主窗打扰用户
            if args.iter().any(|a| a == "--minimized") {
                return;
            }
            // 正在截图（覆盖层可见或截图会话进行中）时绝不弹主窗打断截图
            if overlay_is_visible(app) || app.state::<AppState>().capture_active.load(Ordering::SeqCst) {
                if let Some(ov) = app.get_webview_window("overlay") {
                    let _ = ov.set_focus();
                }
                return;
            }
            show_main_window(app);
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--minimized"]),
        ))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {
                    if event.state == ShortcutState::Pressed {
                        // 同一个快捷键可进入或取消截图，且绝不阻塞主线程。
                        request_capture(app, true);
                    }
                })
                .build(),
        )
        .plugin(tauri_plugin_wallpaper::init())
        .manage(AppState {
            start_minimized,
            ..Default::default()
        })
        .setup(move |app| {
            let handle = app.handle().clone();
            let mut s = settings::load(&handle);
            if s.hotkey.trim().is_empty() {
                s.hotkey = "Ctrl+Shift+A".into();
            }
            let normalized = normalize_hotkey(&s.hotkey);
            match normalized.parse::<Shortcut>() {
                Ok(sc) => match handle.global_shortcut().register(sc) {
                    Ok(()) => append_diag(&format!("[hotkey] registered {} (from {})", normalized, s.hotkey)),
                    Err(e) => append_diag(&format!("[hotkey] register {} failed: {e}", normalized)),
                },
                Err(e) => append_diag(&format!("[hotkey] parse {} failed: {e}", normalized)),
            }
            *app.state::<AppState>().hotkey.lock() = s.hotkey.clone();

            build_tray(&handle)?;
            append_diag("[setup] tray built");

            // 主窗 / 覆盖窗由 tauri.conf.json 声明式创建（避开 setup 阶段 build() 死锁）。
            // 这里只调整覆盖窗几何（隐藏态）并确保主窗可见。
            let handle_task = handle.clone();
            let create_main_first = !capture_start_minimized;
            let _ = handle.run_on_main_thread(move || {
                if let Some(main) = handle_task.get_webview_window("main") {
                    if create_main_first {
                        force_show_window(&main);
                    } else {
                        let _ = main.hide();
                    }
                }
                fit_overlay_geometry(&handle_task);
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let app = window.app_handle().clone();
                if app.state::<AppState>().quitting.load(Ordering::SeqCst) {
                    return;
                }
                match window.label() {
                    "main" => {
                        api.prevent_close();
                        // 默认最小化到托盘，保留页面状态和全局事件监听。
                        let _ = window.hide();
                    }
                    "overlay" => {
                        api.prevent_close();
                        close_overlay_inner(&app);
                    }
                    _ => {}
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_settings,
            show_main_frontend,
            save_settings,
            set_autostart,
            get_autostart,
            get_monitors,
            get_capture_info,
            pending_capture,
            get_capture_rgba,
            get_clip_windows,
            uia_element_at,
            set_selected_region,
            cursor_pos,
            start_capture,
            trigger_capture,
            validate_capture,
            __snap_capture,
            last_capture_ms,
            close_overlay,
            copy_image,
            copy_rgba,
            get_region_rgba,
            copy_region_original,
            save_png,
            default_save_path,
            create_pin_window,
            close_pin_window,
            pin_set_position,
            get_pin_image,
            start_scroll_session,
            cancel_scroll_session,
            finish_scroll_session,
            get_scroll_preview_frame,
            get_scroll_preview_frame_meta,
            copy_long_image,
            save_long_image,
            png_dimensions,
            translate_text,
            ocr_png,
            translate_lines,
        ])
        ;
    let app = app.run(tauri::generate_context!());
    if let Err(e) = app {
        eprintln!("error while running snaptool: {e}");
    }
}






#[cfg(test)]
mod pin_card_tests {
    use super::pin_card_geometry;

    const MW: u32 = 1920;
    const MH: u32 = 1080;

    #[test]
    fn middle_ratio_keeps_selection_size_and_origin() {
        // 800×600 = 480000，占 1920×1080 (2073600) 约 23.1%，介于 1/6 与 1/2 之间
        let g = pin_card_geometry(300, 200, 800, 600, 0, 0, MW, MH, 1.0);
        assert_eq!(g, (300, 200, 800, 600));
    }

    #[test]
    fn small_selection_grows_to_one_third_screen_area_same_ratio() {
        // 480×270 = 129600，占比 6.25% < 1/6 (16.67%)；选区中心 (840, 535) 位于屏幕中部不触边
        let (cx, cy, cw, ch) = pin_card_geometry(600, 400, 480, 270, 0, 0, MW, MH, 1.0);
        let target_area = (MW as f64 * MH as f64) / 3.0;
        let got_area = cw as f64 * ch as f64;
        assert!((got_area - target_area).abs() / target_area < 0.005, "area {got_area} vs {target_area}");
        assert!(((cw as f64 / ch as f64) - (480.0 / 270.0)).abs() < 0.005, "ratio changed: {cw}x{ch}");
        // 中心对齐选区中心 (840, 535)（奇数像素取整允许 ±1 误差）
        assert!(((cx as f64 + cw as f64 / 2.0) - 840.0).abs() <= 1.0);
        assert!(((cy as f64 + ch as f64 / 2.0) - 535.0).abs() <= 1.0);
    }

    #[test]
    fn large_selection_shrinks_to_one_third_screen_area_and_stays_on_screen() {
        // 1600×1000 = 1,600,000，占比 77% > 1/2；中心在 (800+150=950? sel 150,40 → center 950,540)
        let (cx, cy, cw, ch) = pin_card_geometry(150, 40, 1600, 1000, 0, 0, MW, MH, 1.0);
        let target_area = (MW as f64 * MH as f64) / 3.0;
        let got_area = cw as f64 * ch as f64;
        assert!((got_area - target_area).abs() / target_area < 0.005);
        assert!(((cw as f64 / ch as f64) - (1600.0 / 1000.0)).abs() < 0.005);
        assert!(cx >= 0 && cy >= 0);
        assert!(cx + cw <= MW as i32);
        assert!(cy + ch + 64 <= MH as i32, "bottom toolbar must stay inside screen: bottom={}", cy + ch);
    }

    #[test]
    fn small_selection_near_bottom_right_clamps_inside_work_area() {
        let (cx, cy, cw, ch) = pin_card_geometry(1760, 960, 120, 90, 0, 0, MW, MH, 1.0);
        assert!(cx >= 0 && cy >= 0);
        assert!(cx + cw <= MW as i32);
        assert!(cy + ch + 64 <= MH as i32);
    }

    #[test]
    fn exact_boundaries_one_sixth_and_one_half_do_not_trigger() {
        // 精确 1/6：面积 345600 → 640×540
        assert_eq!(pin_card_geometry(10, 10, 640, 540, 0, 0, MW, MH, 1.0), (10, 10, 640, 540));
        // 精确 1/2：面积 1036800 → 1440×720
        assert_eq!(pin_card_geometry(10, 10, 1440, 720, 0, 0, MW, MH, 1.0), (10, 10, 1440, 720));
    }
}

#[cfg(test)]
mod mymemory_tests {
    use super::mymemory_translate_batch;

    #[test]
    #[ignore]
    fn mymemory_live_network_smoke() {
        let input = vec![
            "Hello world".to_string(),
            "Save and copy to clipboard".to_string(),
            "测试中文".to_string(),
        ];
        let out = mymemory_translate_batch(&input).expect("mymemory live call");
        assert_eq!(out.len(), input.len());
        assert_eq!(out[2], "测试中文");
        eprintln!("MYMEMORY LIVE RESULT: {:?}", out);
        assert!(out[0].contains("你") || out[0].contains("世"), "unexpected translation: {}", out[0]);
    }
}
