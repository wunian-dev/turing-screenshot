//! 抓屏：xcap 逐屏抓取后按虚拟桌面并集拼接为 RGBA，不做 PNG 编解码。
use crate::types::MonitorInfo;
use image::RgbaImage;
use xcap::Monitor;

/// 一张虚拟桌面合成截图。
pub struct VirtualShot {
    pub rgba: Vec<u8>,
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub monitors: Vec<MonitorInfo>,
}

fn list_monitors_raw() -> Result<Vec<Monitor>, String> {
    let mut mons = Monitor::all().map_err(|e| format!("枚举显示器失败: {e}"))?;
    mons.sort_by_key(|m| (m.y().unwrap_or(0), m.x().unwrap_or(0)));
    Ok(mons)
}

pub fn monitor_infos() -> Result<Vec<MonitorInfo>, String> {
    let mons = list_monitors_raw()?;
    Ok(mons
        .iter()
        .map(|m| MonitorInfo {
            id: m.id().unwrap_or(0),
            name: m.name().unwrap_or_default(),
            x: m.x().unwrap_or(0),
            y: m.y().unwrap_or(0),
            width: m.width().unwrap_or(0),
            height: m.height().unwrap_or(0),
            scale: m.scale_factor().unwrap_or(1.0),
            primary: m.is_primary().unwrap_or(false),
        })
        .collect())
}

/// 虚拟桌面并集矩形（绝对物理像素）。
pub fn virtual_bounds(mons: &[Monitor]) -> Option<(i32, i32, u32, u32)> {
    let mut minx = i32::MAX;
    let mut miny = i32::MAX;
    let mut maxx = i32::MIN;
    let mut maxy = i32::MIN;
    let mut any = false;
    for m in mons {
        let (Ok(x), Ok(y), Ok(w), Ok(h)) = (m.x(), m.y(), m.width(), m.height()) else {
            continue;
        };
        if w == 0 || h == 0 {
            continue;
        }
        any = true;
        minx = minx.min(x);
        miny = miny.min(y);
        maxx = maxx.max(x + w as i32);
        maxy = maxy.max(y + h as i32);
    }
    if !any {
        return None;
    }
    Some((minx, miny, (maxx - minx) as u32, (maxy - miny) as u32))
}

/// Windows GDI BitBlt 抓屏（SRCCOPY | CAPTUREBLT）：
/// 必须带 CAPTUREBLT，否则分层窗口（WS_EX_LAYERED，如微信图片查看器的图片画布子窗口）
/// 会被 GDI 跳过、只抓到下层窗口的白色背景，造成局部整片发白。
#[cfg(windows)]
pub fn capture_bitblt_region(x: i32, y: i32, w: u32, h: u32) -> Result<RgbaImage, String> {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Graphics::Gdi::*;
    let w = w.max(1) as i32;
    let h = h.max(1) as i32;
    unsafe {
        let screen_dc = GetDC(Some(HWND(std::ptr::null_mut())));
        if screen_dc.0.is_null() {
            return Err("获取屏幕 DC 失败".into());
        }
        let mem_dc = CreateCompatibleDC(Some(screen_dc));
        if mem_dc.0.is_null() {
            ReleaseDC(None, screen_dc);
            return Err("创建内存 DC 失败".into());
        }
        let bmp = CreateCompatibleBitmap(screen_dc, w, h);
        if bmp.0.is_null() {
            let _ = DeleteDC(mem_dc);
            ReleaseDC(None, screen_dc);
            return Err("创建抓图位图失败".into());
        }
        let old = SelectObject(mem_dc, bmp.into());
        let ok = BitBlt(mem_dc, 0, 0, w, h, Some(screen_dc), x, y, ROP_CODE(0x40CC0020));
        let out: Result<RgbaImage, String>;
        if ok.is_ok() {
            #[allow(non_snake_case)]
            #[repr(C)]
            #[derive(Default)]
            struct BmiHeader {
                biSize: u32,
                biWidth: i32,
                biHeight: i32,
                biPlanes: u16,
                biBitCount: u16,
                biCompression: u32,
                biSizeImage: u32,
                biXPelsPerMeter: i32,
                biYPelsPerMeter: i32,
                biClrUsed: u32,
                biClrImportant: u32,
            }
            let mut bmi = BmiHeader {
                biSize: std::mem::size_of::<BmiHeader>() as u32,
                biWidth: w,
                biHeight: -h,
                biPlanes: 1,
                biBitCount: 32,
                ..Default::default()
            };
            let mut raw = vec![0u8; (w * h * 4) as usize];
            let rows = GetDIBits(
                mem_dc,
                bmp,
                0,
                h as u32,
                Some(raw.as_mut_ptr() as *mut _),
                &mut bmi as *mut _ as *mut _,
                DIB_RGB_COLORS,
            );
            if rows == 0 {
                out = Err("读取屏幕像素失败".into());
            } else {
                for px in raw.chunks_exact_mut(4) {
                    px.swap(0, 2);
                    px[3] = 255;
                }
                out = RgbaImage::from_raw(w as u32, h as u32, raw)
                    .ok_or_else(|| "抓图像素缓冲异常".to_string());
            }
        } else {
            out = Err("BitBlt 抓屏失败".into());
        }
        let _ = SelectObject(mem_dc, old);
        let _ = DeleteObject(bmp.into());
        let _ = DeleteDC(mem_dc);
        ReleaseDC(None, screen_dc);
        out
    }
}

#[cfg(not(windows))]
fn capture_monitor_img(m: &Monitor) -> Result<RgbaImage, String> {
    m.capture_image().map_err(|e| format!("{e}"))
}

/// 抓取所有显示器并拼接成虚拟桌面大小的 RGBA 图。
pub fn capture_virtual_desktop() -> Result<VirtualShot, String> {
    let mons = list_monitors_raw()?;
    if mons.is_empty() {
        return Err("没有可用显示器".into());
    }
    let (vx, vy, vw, vh) = virtual_bounds(&mons).ok_or_else(|| "无法计算虚拟桌面范围".to_string())?;
    let mut buf = vec![0u8; vw as usize * vh as usize * 4];
    let dst_stride = vw as usize * 4;
    let mut any = false;
    let mut infos = Vec::with_capacity(mons.len());

    for m in &mons {
        let (mx, my) = (m.x().unwrap_or(0), m.y().unwrap_or(0));
        let info = MonitorInfo {
            id: m.id().unwrap_or(0),
            name: m.name().unwrap_or_default(),
            x: mx,
            y: my,
            width: m.width().unwrap_or(0),
            height: m.height().unwrap_or(0),
            scale: m.scale_factor().unwrap_or(1.0),
            primary: m.is_primary().unwrap_or(false),
        };
        #[cfg(windows)]
        let cap_res = capture_bitblt_region(mx, my, info.width, info.height);
        #[cfg(not(windows))]
        let cap_res = capture_monitor_img(m);
        let img = match cap_res {
            Ok(img) => img,
            Err(e) => {
                eprintln!("[capture] monitor {} 抓屏失败: {e}", info.name);
                infos.push(info);
                continue;
            }
        };
        let (w, h) = (img.width(), img.height());
        let raw = img.into_raw();
        let ox = (mx - vx) as usize;
        let oy = (my - vy) as usize;
        if ox >= vw as usize || oy >= vh as usize {
            infos.push(info);
            continue;
        }
        let copy_w = (w as usize).min(vw as usize - ox);
        let row_bytes = w as usize * 4;
        let copy_bytes = copy_w * 4;
        for row in 0..h as usize {
            let dy = oy + row;
            if dy >= vh as usize {
                break;
            }
            let src_off = row * row_bytes;
            let dst_off = dy * dst_stride + ox * 4;
            buf[dst_off..dst_off + copy_bytes]
                .copy_from_slice(&raw[src_off..src_off + copy_bytes]);
        }
        any = true;
        infos.push(info);
    }
    if !any {
        return Err("所有显示器抓屏失败".into());
    }
    Ok(VirtualShot {
        rgba: buf,
        x: vx,
        y: vy,
        width: vw,
        height: vh,
        monitors: infos,
    })
}

/// 覆盖窗应使用的 DPI：虚拟桌面中心所在显示器的 scale。
pub fn virtual_scale(mons: &[MonitorInfo], geo: (i32, i32, u32, u32)) -> f32 {
    let cx = geo.0 + geo.2 as i32 / 2;
    let cy = geo.1 + geo.3 as i32 / 2;
    for m in mons {
        if cx >= m.x && cx < m.x + m.width as i32 && cy >= m.y && cy < m.y + m.height as i32 {
            return m.scale;
        }
    }
    mons.iter().find(|m| m.primary).map(|m| m.scale).unwrap_or(1.0)
}

/// 从虚拟桌面 RGBA 缓冲中裁剪（物理像素，绝对坐标，避免为单次裁剪复制整张底图）。
pub fn crop_rgba_buf(
    rgba: &[u8],
    shot_x: i32,
    shot_y: i32,
    shot_w: u32,
    shot_h: u32,
    x: i32,
    y: i32,
    w: u32,
    h: u32,
) -> Option<RgbaImage> {
    if w == 0 || h == 0 {
        return None;
    }
    let lx = x - shot_x;
    let ly = y - shot_y;
    if lx < 0 || ly < 0 || lx as u32 >= shot_w || ly as u32 >= shot_h {
        return None;
    }
    let cw = w.min(shot_w - lx as u32);
    let ch = h.min(shot_h - ly as u32);
    if cw == 0 || ch == 0 {
        return None;
    }
    let need = shot_w as usize * shot_h as usize * 4;
    if rgba.len() < need {
        return None;
    }
    let mut out = vec![0u8; (cw * ch * 4) as usize];
    let src_stride = shot_w as usize * 4;
    let dst_stride = cw as usize * 4;
    for row in 0..ch as usize {
        let so = (ly as usize + row) * src_stride + lx as usize * 4;
        let dof = row * dst_stride;
        out[dof..dof + dst_stride].copy_from_slice(&rgba[so..so + dst_stride]);
    }
    Some(RgbaImage::from_raw(cw, ch, out).expect("crop buffer size mismatch"))
}

/// 从虚拟桌面 RGBA 中裁剪出指定矩形（物理像素，绝对坐标）。
#[allow(dead_code)] // 仅非 Windows 回退路径（scroll.rs capture_region）使用
pub fn crop_rgba(shot: &VirtualShot, x: i32, y: i32, w: u32, h: u32) -> Option<RgbaImage> {
    crop_rgba_buf(&shot.rgba, shot.x, shot.y, shot.width, shot.height, x, y, w, h)
}

/// 把 xcap 的 RgbaImage 量化为 PNG 字节（供剪贴板/保存用）。
pub fn encode_png(img: &RgbaImage) -> Result<Vec<u8>, String> {
    use image::ImageEncoder;
    let mut css = std::io::Cursor::new(Vec::new());
    image::codecs::png::PngEncoder::new(&mut css)
        .write_image(img.as_raw(), img.width(), img.height(), image::ExtendedColorType::Rgba8)
        .map_err(|e| format!("PNG 编码失败: {e}"))?;
    Ok(css.into_inner())
}

/// 估计两帧的纵向重叠高度（模板匹配：用上一帧底部条带在下一帧中搜索最佳匹配）。
pub fn estimate_overlap(prev: &RgbaImage, next: &RgbaImage) -> u32 {
    let h = prev.height().min(next.height());
    if h < 8 {
        return 0;
    }
    let strip_h = (h / 10).clamp(8, 48);
    let search_max = ((h as f32 * 0.85) as u32).max(strip_h).min(h);
    let strip_y = prev.height().saturating_sub(strip_h);
    let mut best_y = 0u32;
    let mut best_score = u64::MAX;
    for y in 0..=(search_max.saturating_sub(strip_h)) {
        let score = strip_diff(prev, strip_y, next, y, strip_h);
        if score < best_score {
            best_score = score;
            best_y = y;
        }
    }
    let overlap = best_y + strip_h;
    overlap.min(h.saturating_sub(4))
}

fn strip_diff(a: &RgbaImage, ay: u32, b: &RgbaImage, by: u32, strip_h: u32) -> u64 {
    let width = a.width().min(b.width());
    let mut total = 0u64;
    let step_x = (width / 64).max(1);
    let step_y = (strip_h / 16).max(1);
    let mut samples = 0u64;
    let mut y = 0u32;
    while y < strip_h {
        let mut x = 0u32;
        while x < width {
            let pa = a.get_pixel(x, ay + y).0;
            let pb = b.get_pixel(x, by + y).0;
            total += pa[0].abs_diff(pb[0]) as u64;
            total += pa[1].abs_diff(pb[1]) as u64;
            total += pa[2].abs_diff(pb[2]) as u64;
            samples += 1;
            x += step_x;
        }
        y += step_y;
    }
    if samples == 0 {
        u64::MAX
    } else {
        total / samples
    }
}

/// 两帧平均绝对差（判断滚动是否到底）。
#[allow(dead_code)]
pub fn mean_abs_diff(a: &RgbaImage, b: &RgbaImage) -> f64 {
    if a.width() != b.width() || a.height() != b.height() {
        return f64::MAX;
    }
    let mut total = 0u64;
    let pixels = (a.width() * a.height()) as u64;
    for (pa, pb) in a.pixels().zip(b.pixels()) {
        total += pa.0[0].abs_diff(pb.0[0]) as u64;
        total += pa.0[1].abs_diff(pb.0[1]) as u64;
        total += pa.0[2].abs_diff(pb.0[2]) as u64;
    }
    total as f64 / (pixels as f64 * 3.0)
}

/// 把多帧沿纵向拼接为长图。
pub fn stitch_vertical(frames: &[RgbaImage]) -> Result<RgbaImage, String> {
    if frames.is_empty() {
        return Err("没有可拼接的帧".into());
    }
    if frames.len() == 1 {
        return Ok(frames[0].clone());
    }
    let width = frames[0].width();
    for f in frames {
        if f.width() != width {
            return Err("帧宽度不一致，无法拼接".into());
        }
    }
    let mut offsets = Vec::with_capacity(frames.len());
    offsets.push(0u32);
    for i in 1..frames.len() {
        let overlap = estimate_overlap(&frames[i - 1], &frames[i]);
        let advance = frames[i - 1].height().saturating_sub(overlap);
        offsets.push(offsets[i - 1] + advance);
    }
    let total_height = offsets
        .last()
        .copied()
        .unwrap_or(0)
        .saturating_add(frames.last().unwrap().height());
    let mut canvas = RgbaImage::from_pixel(width, total_height, image::Rgba([0, 0, 0, 255]));
    for (frame, y) in frames.iter().zip(offsets.into_iter()) {
        image::imageops::replace(&mut canvas, frame, 0, y as i64);
    }
    Ok(canvas)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fullscreen_capture_is_solid_color() {
        let mons = Monitor::all().unwrap();
        for m in &mons {
            let img = m.capture_image().unwrap();
            let (w, h) = (img.width(), img.height());
            let raw = img.into_raw();
            let total = raw.len() / 4;
            let mut dark = 0usize;
            for i in 0..total {
                if raw[i * 4] < 12 && raw[i * 4 + 1] < 12 && raw[i * 4 + 2] < 12 {
                    dark += 1;
                }
            }
            println!(
                "monitor {}x{} bytes={} dark_ratio={:.3}",
                w,
                h,
                raw.len(),
                dark as f64 / total as f64
            );
            assert!(
                (dark as f64 / total as f64) < 0.98,
                "抓屏结果几乎全黑（可能被遮挡或抓屏失败）"
            );
        }
    }

    #[test]
    fn crop_rgba_buf_slices_exact_pixels() {
        let mut rgba = vec![0u8; 4 * 4 * 4];
        for y in 0..4u32 {
            for x in 0..4u32 {
                let i = ((y * 4 + x) * 4) as usize;
                rgba[i] = (x * 10) as u8;
                rgba[i + 1] = (y * 20) as u8;
                rgba[i + 3] = 255;
            }
        }
        let c = crop_rgba_buf(&rgba, -2, -2, 4, 4, 0, 0, 2, 2).unwrap();
        assert_eq!((c.width(), c.height()), (2, 2));
        assert_eq!(c.get_pixel(0, 0).0, [20, 40, 0, 255]);
    }
}
