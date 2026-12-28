//! Windows 窗口枚举与 UI Automation 元素级命中。
//! 窗口矩形均为虚拟桌面绝对物理像素（与抓屏坐标同一坐标系）。
//! 非 Windows 平台返回空列表。
use crate::types::{UiaHit, WinRect};

#[cfg(windows)]
mod imp {
    use super::*;
    use std::ffi::c_void;
    use windows::Win32::Foundation::{HWND, LPARAM, RECT};
    use windows::Win32::Graphics::Dwm::{
        DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_MULTITHREADED,
    };
    use windows::Win32::UI::Accessibility::{CUIAutomation, IUIAutomation, IUIAutomationElement};
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumChildWindows, EnumWindows, GetClassNameW, GetParent, GetWindowLongW,
        GetWindowRect, GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindowVisible,
        GWL_EXSTYLE, WS_EX_TOOLWINDOW,
    };

    struct EnumCtx {
        out: Vec<WinRect>,
        pid: u32,
    }

    fn class_name(hwnd: HWND) -> String {
        let mut buf = [0u16; 128];
        let n = unsafe { GetClassNameW(hwnd, &mut buf) }.max(0) as usize;
        String::from_utf16_lossy(&buf[..n])
    }

    fn window_text(hwnd: HWND) -> String {
        let mut buf = [0u16; 512];
        let n = unsafe { GetWindowTextW(hwnd, &mut buf) }.max(0) as usize;
        String::from_utf16_lossy(&buf[..n])
    }

    fn friendly_child_title(class: &str, text: String) -> String {
        match class {
            "Chrome_RenderWidgetHostHWND"
            | "SHELLDLL_DefView"
            | "Windows.UI.Composition.DesktopWindowContentBridge"
            | "ApplicationFrameInputSinkWindow" => "内容区".into(),
            "TITLE_BAR_SCAFFOLDING_WINDOW_CLASS" | "ApplicationFrameTitleBarWindow" => {
                "标题栏".into()
            }
            "DRAG_BAR_WINDOW_CLASS" => "标签栏".into(),
            _ => text,
        }
    }

    struct ChildCtx {
        top: HWND,
        parent: RECT,
        out: Vec<(i32, WinRect)>,
    }

    unsafe extern "system" fn child_proc(hwnd: HWND, lparam: LPARAM) -> windows::core::BOOL {
        let ctx = &mut *(lparam.0 as *mut ChildCtx);
        if !IsWindowVisible(hwnd).as_bool() {
            return windows::core::BOOL(1);
        }
        let class = class_name(hwnd);
        if matches!(
            class.as_str(),
            "Intermediate D3D Window" | "Chrome_WidgetWin_0"
        ) {
            return windows::core::BOOL(1);
        }
        let mut r = RECT::default();
        if GetWindowRect(hwnd, &mut r).is_err() {
            return windows::core::BOOL(1);
        }
        let x0 = r.left.max(ctx.parent.left);
        let y0 = r.top.max(ctx.parent.top);
        let x1 = r.right.min(ctx.parent.right);
        let y1 = r.bottom.min(ctx.parent.bottom);
        if x1 - x0 < 60 || y1 - y0 < 30 {
            return windows::core::BOOL(1);
        }
        let mut depth = 0i32;
        let mut p = hwnd;
        loop {
            let pp = GetParent(p).unwrap_or_default();
            if pp.0.is_null() {
                break;
            }
            depth += 1;
            if pp == ctx.top || depth > 64 {
                break;
            }
            p = pp;
        }
        let title = friendly_child_title(&class, window_text(hwnd));
        ctx.out.push((
            depth,
            WinRect {
                x: x0,
                y: y0,
                w: x1 - x0,
                h: y1 - y0,
                title,
                hwnd: 0,
                children: Vec::new(),
            },
        ));
        windows::core::BOOL(1)
    }

    unsafe extern "system" fn enum_proc(hwnd: HWND, lparam: LPARAM) -> windows::core::BOOL {
        let ctx = &mut *(lparam.0 as *mut EnumCtx);
        if !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() {
            return windows::core::BOOL(1);
        }
        let ex = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
        if ex & WS_EX_TOOLWINDOW.0 != 0 {
            return windows::core::BOOL(1);
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut pid as *mut u32));
        if pid == ctx.pid {
            return windows::core::BOOL(1);
        }
        let mut cloaked = 0u32;
        let _ = DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            &mut cloaked as *mut u32 as *mut c_void,
            std::mem::size_of::<u32>() as u32,
        );
        if cloaked != 0 {
            return windows::core::BOOL(1);
        }
        let class = class_name(hwnd);
        if matches!(
            class.as_str(),
            "Progman"
                | "WorkerW"
                | "Shell_TrayWnd"
                | "Shell_SecondaryTrayWnd"
                | "Windows.UI.Core.CoreWindow"
        ) {
            return windows::core::BOOL(1);
        }
        let title = window_text(hwnd);
        let mut r = RECT::default();
        let ok = DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            &mut r as *mut RECT as *mut c_void,
            std::mem::size_of::<RECT>() as u32,
        )
        .is_ok()
            || GetWindowRect(hwnd, &mut r).is_ok();
        if !ok {
            return windows::core::BOOL(1);
        }
        let (w, h) = (r.right - r.left, r.bottom - r.top);
        if w < 24 || h < 24 {
            return windows::core::BOOL(1);
        }
        let mut cctx = ChildCtx {
            top: hwnd,
            parent: r,
            out: Vec::new(),
        };
        let _ = EnumChildWindows(
            Some(hwnd),
            Some(child_proc),
            LPARAM(&mut cctx as *mut ChildCtx as isize),
        );
        cctx.out.sort_by(|a, b| b.0.cmp(&a.0));
        let mut children: Vec<WinRect> = Vec::new();
        for (_, cr) in cctx.out {
            if let Some(existing) = children.iter_mut().find(|m| {
                (m.x - cr.x).abs() <= 2
                    && (m.y - cr.y).abs() <= 2
                    && (m.w - cr.w).abs() <= 2
                    && (m.h - cr.h).abs() <= 2
            }) {
                if existing.title.is_empty() && !cr.title.is_empty() {
                    existing.title = cr.title.clone();
                }
                continue;
            }
            children.push(cr);
        }
        ctx.out.push(WinRect {
            x: r.left,
            y: r.top,
            w,
            h,
            title,
            hwnd: hwnd.0 as u64,
            children,
        });
        windows::core::BOOL(1)
    }

    pub fn collect_windows() -> Vec<WinRect> {
        let mut ctx = EnumCtx {
            out: Vec::new(),
            pid: std::process::id(),
        };
        unsafe {
            let _ = EnumWindows(Some(enum_proc), LPARAM(&mut ctx as *mut EnumCtx as isize));
        }
        ctx.out
    }

    /// 用 UI Automation 取指定 hwnd 下、坐标 (x,y) 处最内层元素矩形。
    pub fn uia_element_at(hwnd: u64, x: i32, y: i32) -> Option<UiaHit> {
        unsafe {
            let hr = CoInitializeEx(None, COINIT_MULTITHREADED);
            let need_uninit = hr.is_ok();
            let result = (|| -> Option<UiaHit> {
                let automation: IUIAutomation =
                    CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).ok()?;
                let root: IUIAutomationElement =
                    automation.ElementFromHandle(HWND(hwnd as *mut c_void)).ok()?;
                let mut best = hit_rect(&root, x, y)?;
                // 沿控件视图向下查找包含点的子元素，越内层优先（面积更小）
                let mut cur = root;
                for _ in 0..64 {
                    let walker = automation.ControlViewWalker().ok();
                    let Some(walker) = walker else { break };
                    let mut child = walker.GetFirstChildElement(&cur).ok();
                    let mut next: Option<IUIAutomationElement> = None;
                    while let Some(el) = child {
                        if let Some(r) = hit_rect(&el, x, y) {
                            next = Some(el);
                            best = r;
                            break;
                        }
                        child = walker.GetNextSiblingElement(&el).ok();
                    }
                    match next {
                        Some(n) => cur = n,
                        None => break,
                    }
                }
                Some(best)
            })();
            if need_uninit {
                CoUninitialize();
            }
            result
        }
    }

    fn hit_rect(el: &IUIAutomationElement, x: i32, y: i32) -> Option<UiaHit> {
        unsafe {
            let rect = el.CurrentBoundingRectangle().ok()?;
            let w = rect.right - rect.left;
            let h = rect.bottom - rect.top;
            if w > 0 && h > 0 && x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom {
                Some(UiaHit {
                    x: rect.left,
                    y: rect.top,
                    w,
                    h,
                })
            } else {
                None
            }
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use super::*;
    pub fn collect_windows() -> Vec<WinRect> {
        Vec::new()
    }
    pub fn uia_element_at(_hwnd: u64, _x: i32, _y: i32) -> Option<UiaHit> {
        None
    }
}

pub use imp::*;
