
//! 交互式滚动截屏：GDI BitBlt 快速抓帧 + 停稳帧严格整数位移拼接（拒绝动画途中的 GPU 插值模糊帧）。
use crate::types::WinRect;
use image::RgbaImage;
use std::collections::VecDeque;

#[cfg(not(windows))]
use crate::capture;

/// 长图最大行数保护上限（16384 兼容主流图片查看器与浏览器画布）。
pub const MAX_LONG_ROWS: usize = 16384;

/// Windows 下直接用 GDI BitBlt（SRCCOPY）抓屏幕矩形（毫秒级，像素无损，与 xcap 同源像素）。
#[cfg(windows)]
pub fn capture_region(region: &WinRect) -> Result<RgbaImage, String> {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Graphics::Gdi::*;
    let w = region.w.max(1);
    let h = region.h.max(1);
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
        let ok = BitBlt(mem_dc, 0, 0, w, h, Some(screen_dc), region.x, region.y, ROP_CODE(0x00CC0020));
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
pub fn capture_region(region: &WinRect) -> Result<RgbaImage, String> {
    let shot = capture::capture_virtual_desktop()?;
    capture::crop_rgba(&shot, region.x, region.y, region.w.max(1) as u32, region.h.max(1) as u32)
        .ok_or_else(|| "截图区域超出屏幕范围".to_string())
}

/// 把 [row_start, row_start+rows) 行按抽样列提取 RGB 三通道字节序列（兼容彩色图片/图标/色块，不靠文字特征）。

fn rgb_rows(raw: &[u8], row_bytes: usize, row_start: usize, rows: usize, cols: usize, step_x: usize) -> Vec<u8> {
    let mut out = vec![0u8; rows * cols * 3];
    for r in 0..rows {
        let base = (row_start + r) * row_bytes;
        for c in 0..cols {
            let src = base + (c * step_x) * 4;
            let dst = (r * cols + c) * 3;
            out[dst] = raw[src];
            out[dst + 1] = raw[src + 1];
            out[dst + 2] = raw[src + 2];
        }
    }
    out
}

/// 粗采样平均通道差（判断画面相对参照是否有可见变化）。
pub fn coarse_gray_diff(a: &RgbaImage, b: &RgbaImage) -> f64 {
    if a.width() != b.width() || a.height() != b.height() || a.height() < 8 {
        return f64::MAX;
    }
    let w = a.width() as usize;
    let h = a.height() as usize;
    let step_x = (w / 48).max(1);
    let mut total = 0u64;
    let mut n = 0u64;
    for y in (0..h).step_by(4) {
        for x in (0..w).step_by(step_x) {
            let pa = a.get_pixel(x as u32, y as u32).0;
            let pb = b.get_pixel(x as u32, y as u32).0;
            total += pa[0].abs_diff(pb[0]) as u64;
            total += pa[1].abs_diff(pb[1]) as u64;
            total += pa[2].abs_diff(pb[2]) as u64;
            n += 3;
        }
    }
    if n == 0 { 0.0 } else { total as f64 / n as f64 }
}

/// 单向向下滚动的增量拼接器。
///
/// 清晰停稳帧优先与画布尾直接重叠对齐；直接对齐失败时，再利用最近采样帧建立整数位移链。
/// 坐标只用于跨接与校验，最终每次追加仍以真实重叠像素为准，避免纯坐标累加造成漂移。
/// 保留有限历史帧后，一次匹配失败不会永久锁死旧画布尾；真正无重叠的跳转则在下一次
/// 停稳时重新锚定（未入镜的像素无法凭空恢复），之后仍可继续向下拼接。
const RECENT_FRAME_LIMIT: usize = 16;
const MATCH_ERROR_LIMIT: f64 = 20.0;

struct TrackedFrame {
    frame: RgbaImage,
    /// 帧顶在当前画布文档坐标中的位置；重新锚定时以连续输出画布为新坐标系。
    top: Option<usize>,
    settled: bool,
}

pub struct StitchAccumulator {
    pub w: usize,
    pub h: usize,
    pub canvas: Vec<u8>,
    pub canvas_rows: usize,
    pub segments: u32,
    recent: VecDeque<TrackedFrame>,
}

impl StitchAccumulator {
    pub fn new(first: RgbaImage) -> Self {
        let w = first.width() as usize;
        let h = first.height() as usize;
        let canvas = first.as_raw().clone();
        let mut recent = VecDeque::with_capacity(RECENT_FRAME_LIMIT);
        recent.push_back(TrackedFrame {
            frame: first,
            top: Some(0),
            settled: true,
        });
        Self {
            w,
            h,
            canvas,
            canvas_rows: h,
            segments: 1,
            recent,
        }
    }

    /// 在行区间重叠处计算精确平均灰度误差：frame 前 [0, ov) 行 vs canvas 末尾 [c_start, c_start+ov) 行。
    fn overlap_err_exact(fg: &[u8], cg: &[u8], cols: usize, ov: usize, c_start: usize) -> f64 {
        Self::overlap_err_sampled(fg, cg, cols, ov, c_start, ov)
    }

    /// 候选峰比较可按固定行数抽样；最终追加前的坐标校验仍调用上面的全行版本。
    fn overlap_err_sampled(
        fg: &[u8],
        cg: &[u8],
        cols: usize,
        ov: usize,
        c_start: usize,
        sample_rows: usize,
    ) -> f64 {
        let row_len = cols * 3;
        let samples = sample_rows.min(ov);
        if samples == 0 || row_len == 0 {
            return f64::MAX;
        }
        let mut tot = 0u64;
        for k in 0..samples {
            let r = (k * ov) / samples;
            let fr = &fg[r * row_len..(r + 1) * row_len];
            let cr = &cg[(c_start + r) * row_len..(c_start + r + 1) * row_len];
            for i in 0..row_len {
                tot += fr[i].abs_diff(cr[i]) as u64;
            }
        }
        tot as f64 / (samples * row_len) as f64
    }

    /// 找出当前帧顶部 `ov` 行与画布末尾 `ov` 行精确重叠的 `ov`；找不到可靠重叠返回 None。
    /// 真实浏览器停稳帧受文字抗锯齿渲染相位影响，真重叠处的 RGB 均差通常在 3~6（不是 0），
    /// 因此以「误差上限 12 + 与次优峰的唯一性区分度」判定，避免把真重叠误拒后画布尾脱节卡死。
    fn find_overlap(&self, fg: &[u8], cg: &[u8], cols: usize, cg_rows: usize) -> Option<usize> {
        self.find_overlap_impl(fg, cg, cols, cg_rows, false)
    }

    fn find_overlap_fast(&self, fg: &[u8], cg: &[u8], cols: usize, cg_rows: usize) -> Option<usize> {
        self.find_overlap_impl(fg, cg, cols, cg_rows, true)
    }

    fn find_overlap_impl(
        &self,
        fg: &[u8],
        cg: &[u8],
        cols: usize,
        cg_rows: usize,
        fast: bool,
    ) -> Option<usize> {
        if self.h < 48 || cg_rows < 48 {
            return None;
        }
        let min_ov = ((self.h as f32) * 0.04).max(20.0) as usize;
        let max_ov = self.h.min(cg_rows);
        if min_ov >= max_ov {
            return None;
        }

        let (samples, refine_radius, max_candidates, exact_rows) = if fast {
            (10usize, 4usize, 12usize, 32usize)
        } else {
            (24usize, 12usize, 64usize, usize::MAX)
        };
        let row_len = cols * 3;
        let mut coarse: Vec<(f64, usize)> = Vec::with_capacity(max_ov - min_ov + 1);
        for ov in min_ov..=max_ov {
            let c_base = cg_rows - ov;
            let mut sum = 0u64;
            for k in 0..samples {
                let r = (k * ov) / samples;
                let fr = r * row_len;
                let cr = (c_base + r) * row_len;
                for i in 0..row_len {
                    sum += fg[fr + i].abs_diff(cg[cr + i]) as u64;
                }
            }
            coarse.push((sum as f64 / (samples * row_len) as f64, ov));
        }
        let best_coarse = coarse.iter().map(|c| c.0).fold(f64::MAX, f64::min);
        let best_coarse_ov = coarse
            .iter()
            .min_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal))
            .map(|c| c.1)?;

        let mut cand: Vec<usize> = Vec::new();
        let lo = best_coarse_ov.saturating_sub(refine_radius).max(min_ov);
        let hi = (best_coarse_ov + refine_radius).min(max_ov);
        for ov in lo..=hi {
            cand.push(ov);
        }
        let mut sorted_coarse = coarse.clone();
        sorted_coarse.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
        for &(ce, ov) in &sorted_coarse {
            if ce > best_coarse * 4.0 + 8.0 || cand.len() >= max_candidates {
                break;
            }
            if cand.iter().all(|&p| p.abs_diff(ov) >= 6) {
                cand.push(ov);
            }
        }

        let mut exact: Vec<(f64, usize)> = cand
            .iter()
            .map(|&ov| {
                (
                    Self::overlap_err_sampled(fg, cg, cols, ov, cg_rows - ov, exact_rows),
                    ov,
                )
            })
            .collect();
        exact.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal).then(b.1.cmp(&a.1)));
        let (best_err, best_ov) = exact[0];
        if best_err > MATCH_ERROR_LIMIT {
            return None;
        }
        if best_err >= 6.0 {
            let second = exact
                .iter()
                .find(|&&(_, ov)| (ov as i64 - best_ov as i64).abs() >= 12)
                .map(|x| x.0)
                .unwrap_or(999.0);
            if best_err >= second * 0.75 {
                return None;
            }
        }
        Some(best_ov)
    }

    /// 校验跟踪坐标对应的画布重叠区；跟踪链只能提供候选位置，不能绕过像素校验。
    fn predicted_overlap_err(&self, fg: &[u8], top: usize, cols: usize, step_x: usize) -> Option<f64> {
        if top >= self.canvas_rows {
            return None;
        }
        let rows = (self.canvas_rows - top).min(self.h);
        if rows == 0 {
            return None;
        }
        let cg = rgb_rows(&self.canvas, self.w * 4, top, rows, cols, step_x);
        Some(Self::overlap_err_exact(fg, &cg, cols, rows, 0))
    }

    /// 直接锚定失败时，从最近帧向回寻找一条单向位移链。优先使用离当前最近的已知坐标，
    /// 但候选坐标若与现有画布重叠，必须通过完整重叠区误差校验才会被采用。
    fn track_from_recent(
        &self,
        fg: &[u8],
        cols: usize,
        step_x: usize,
        settled: bool,
    ) -> (Option<usize>, bool) {
        let mut repeated_unanchored = false;
        for prev in self.recent.iter().rev().take(6) {
            let pg = rgb_rows(prev.frame.as_raw(), self.w * 4, 0, self.h, cols, step_x);
            let ov = if settled {
                self.find_overlap(fg, &pg, cols, self.h)
            } else {
                self.find_overlap_fast(fg, &pg, cols, self.h)
            };
            let Some(ov) = ov else {
                continue;
            };
            if prev.top.is_none() {
                if settled && prev.settled && ov >= self.h {
                    repeated_unanchored = true;
                }
                continue;
            }
            let prev_top = prev.top.unwrap_or(0);
            let top = prev_top + (self.h - ov);
            if top < self.canvas_rows && top + self.h > self.canvas_rows {
                // 相邻帧已经由 find_overlap 验证过足够重叠；这里即便与旧画布只剩几行，
                // 也可用小重叠做二次校验，不能再用画布搜索的 min_ov 门限误杀合法帧。
                if self
                    .predicted_overlap_err(fg, top, cols, step_x)
                    .map(|err| err > MATCH_ERROR_LIMIT)
                    .unwrap_or(true)
                {
                    continue;
                }
            }
            return (Some(top), repeated_unanchored);
        }
        (None, repeated_unanchored)
    }

    /// 把一帧拼到指定文档位置。只追加画布尚未覆盖的行，重叠部分必须与原图一致。
    fn append_frame_at(&mut self, frame: &RgbaImage, top: usize) -> bool {
        if top > self.canvas_rows || top + self.h <= self.canvas_rows || self.canvas_rows >= MAX_LONG_ROWS {
            return false;
        }
        let start = self.canvas_rows - top;
        if start >= self.h {
            return false;
        }
        let step_x = (self.w / 128).max(1);
        let cols = self.w / step_x;
        if start > 0 {
            let fg = rgb_rows(frame.as_raw(), self.w * 4, 0, self.h, cols, step_x);
            if self
                .predicted_overlap_err(&fg, top, cols, step_x)
                .map(|err| err > MATCH_ERROR_LIMIT)
                .unwrap_or(true)
            {
                return false;
            }
        }
        let add_rows = (self.h - start).min(MAX_LONG_ROWS - self.canvas_rows);
        if add_rows == 0 {
            return false;
        }
        let row_bytes = self.w * 4;
        self.canvas
            .extend_from_slice(&frame.as_raw()[start * row_bytes..(start + add_rows) * row_bytes]);
        self.canvas_rows += add_rows;
        self.segments += 1;
        true
    }

    /// 停稳帧与画布尾之间存在缺口时，优先用历史中仍能覆盖缺口末端的帧逐级补桥。
    /// 没有任何帧能覆盖缺口，说明这些像素从未入镜；此时重锚当前清晰帧，保证后续可继续。
    /// 返回 (是否追加过像素, 当前帧可信坐标, 是否重置历史坐标)。
    fn commit_settled(&mut self, frame: &RgbaImage, top: usize) -> (bool, Option<usize>, bool) {
        let mut appended = false;
        let mut rejected_bridges = Vec::new();
        while top > self.canvas_rows && self.canvas_rows < MAX_LONG_ROWS {
            let bridge = self
                .recent
                .iter()
                .enumerate()
                .filter_map(|(idx, sample)| {
                    let sample_top = sample.top?;
                    if sample_top < top
                        && sample_top <= self.canvas_rows
                        && sample_top + self.h > self.canvas_rows
                        && !rejected_bridges.contains(&idx)
                    {
                        Some((idx, sample_top, sample.settled))
                    } else {
                        None
                    }
                })
                // 清晰帧优先；同为清晰/途中帧时选离缺口末端最近者，减少需补入的途中像素。
                .max_by_key(|&(_, sample_top, settled)| (settled, sample_top));
            if let Some((idx, bridge_top, _)) = bridge {
                let bridge_frame = self.recent[idx].frame.clone();
                if self.append_frame_at(&bridge_frame, bridge_top) {
                    appended = true;
                } else {
                    rejected_bridges.push(idx);
                }
                continue;
            }

            let rebased_top = self.canvas_rows;
            let ok = self.append_frame_at(frame, rebased_top);
            return (ok || appended, ok.then_some(rebased_top), true);
        }

        if top + self.h <= self.canvas_rows {
            return (appended, Some(top), false);
        }
        if self.append_frame_at(frame, top) {
            (true, Some(top), false)
        } else {
            // 校验失败的位置不能继续向后传播，否则一个误差会污染后续整条位移链。
            (appended, None, false)
        }
    }

    pub fn push(&mut self, frame: &RgbaImage, settled: bool) -> bool {
        if frame.width() as usize != self.w || frame.height() as usize != self.h || self.canvas_rows >= MAX_LONG_ROWS {
            return false;
        }
        let step_x = (self.w / 128).max(1);
        let cols = self.w / step_x;
        let fg = rgb_rows(frame.as_raw(), self.w * 4, 0, self.h, cols, step_x);

        let unchanged_top = self.recent.back().and_then(|prev| {
            if prev.top.is_some() && coarse_gray_diff(&prev.frame, frame) == 0.0 {
                prev.top
            } else {
                None
            }
        });

        // 第一优先级：清晰帧直接与长图末尾重叠，修正任何跟踪累计误差。
        let direct_top = if let Some(top) = unchanged_top {
            Some(top)
        } else if settled {
            let cg_rows = self.canvas_rows.min((self.h * 3).max(600)).min(1800);
            if cg_rows >= self.h / 3 {
                let cg = rgb_rows(
                    &self.canvas,
                    self.w * 4,
                    self.canvas_rows - cg_rows,
                    cg_rows,
                    cols,
                    step_x,
                );
                self.find_overlap(&fg, &cg, cols, cg_rows).map(|ov| self.canvas_rows - ov)
            } else {
                None
            }
        } else {
            None
        };

        let (tracked_top, repeated_unanchored) = if direct_top.is_none() {
            self.track_from_recent(&fg, cols, step_x, settled)
        } else {
            (None, false)
        };
        let mut current_top = direct_top.or(tracked_top);
        let mut reset_history = false;
        let mut appended = false;

        if settled {
            if let Some(top) = current_top {
                let (did_append, trusted_top, reset) = self.commit_settled(frame, top);
                appended = did_append;
                current_top = trusted_top;
                reset_history = reset;
            } else if repeated_unanchored {
                // 同一新位置已连续两次停稳，仍无法连接任何历史像素：不再无限等待旧画布尾。
                let rebased_top = self.canvas_rows;
                appended = self.append_frame_at(frame, rebased_top);
                current_top = appended.then_some(rebased_top);
                reset_history = appended;
            }
        }

        if reset_history {
            self.recent.clear();
        }
        self.recent.push_back(TrackedFrame {
            frame: frame.clone(),
            top: current_top,
            settled,
        });
        while self.recent.len() > RECENT_FRAME_LIMIT {
            self.recent.pop_front();
        }
        appended
    }

    /// 生成实时缩略预览（适应给定像素框等比缩放），输出 (tw, th, RGBA)。
    pub fn make_thumbnail(&self, max_w: u32, max_h: u32) -> (u32, u32, Vec<u8>) {
        let max_w = max_w.max(1) as usize;
        let max_h = max_h.max(1) as usize;
        let scale = (max_w as f64 / self.w as f64).min(max_h as f64 / self.canvas_rows as f64);
        let tw = ((self.w as f64 * scale).round() as usize).max(1);
        let th = ((self.canvas_rows as f64 * scale).round() as usize).max(1);
        let mut out = vec![255u8; tw * th * 4];
        for y in 0..th {
            let sy = ((y as u64 * self.canvas_rows as u64) / th as u64).min((self.canvas_rows - 1) as u64) as usize;
            for x in 0..tw {
                let sx = ((x as u64 * self.w as u64) / tw as u64).min((self.w - 1) as u64) as usize;
                let so = (sy * self.w + sx) * 4;
                let dofs = (y * tw + x) * 4;
                out[dofs..dofs + 4].copy_from_slice(&self.canvas[so..so + 4]);
            }
        }
        (tw as u32, th as u32, out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::Rgba;

    fn pattern_frame(doc: &[Vec<u8>], top: i32, h: usize, w: usize) -> RgbaImage {
        let mut img = RgbaImage::new(w as u32, h as u32);
        for y in 0..h {
            let doc_row = (top as usize + y) % doc.len();
            for x in 0..w {
                let v = doc[doc_row][x % doc[doc_row].len()];
                img.put_pixel(x as u32, y as u32, Rgba([v, v.wrapping_add(37), v.wrapping_add(91), 255]));
            }
        }
        img
    }

    fn make_doc(rows: usize, w: usize) -> Vec<Vec<u8>> {
        let mut v = Vec::with_capacity(rows);
        for r in 0..rows {
            let mut row = Vec::with_capacity(w);
            for x in 0..w {
                row.push(((r * 73 + x * 31 + (r * x) % 97) % 251) as u8);
            }
            v.push(row);
        }
        v
    }



    #[test]
    fn overlap_finds_exact_overlap_length() {
        let doc = make_doc(3000, 320);
        let mut acc = StitchAccumulator::new(pattern_frame(&doc, 100, 300, 320));
        assert!(acc.push(&pattern_frame(&doc, 190, 300, 320), true));
        assert_eq!(acc.canvas_rows, 390);
        assert!(acc.push(&pattern_frame(&doc, 450, 300, 320), true));
        assert_eq!(acc.canvas_rows, 650); // doc[100..750] 总长 650
    }

    #[test]
    fn unsettled_frames_are_skipped_until_settled() {
        let doc = make_doc(4000, 240);
        let mut acc = StitchAccumulator::new(pattern_frame(&doc, 100, 300, 240));
        assert!(!acc.push(&pattern_frame(&doc, 130, 300, 240), false));
        assert!(!acc.push(&pattern_frame(&doc, 165, 300, 240), false));
        assert_eq!(acc.canvas_rows, 300);
        assert!(acc.push(&pattern_frame(&doc, 200, 300, 240), true));
        assert_eq!(acc.canvas_rows, 400);
    }

    /// 金标准测试：混合小幅慢滚、大幅跳滚（超 75% 屏高）与途中未停稳帧，最终长图每一行像素都与原文档严格一致。
    #[test]
    fn stitched_canvas_matches_document_row_for_row() {
        let doc = make_doc(30000, 260);
        let h = 750usize;
        let mut acc = StitchAccumulator::new(pattern_frame(&doc, 1000, h, 260));
        let mut pos = 1000i32;
        let moves = [18, 240, 620, 45, 310, 580, 120, 390, 35, 510, 275];
        for (i, &m) in moves.iter().enumerate() {
            assert!(!acc.push(&pattern_frame(&doc, pos + m / 3, h, 260), false));
            assert!(!acc.push(&pattern_frame(&doc, pos + (m * 2) / 3, h, 260), false));
            pos += m;
            assert!(acc.push(&pattern_frame(&doc, pos, h, 260), true), "step {} must stitch", i);
        }
        let expected_rows = (pos + h as i32 - 1000) as usize;
        assert_eq!(acc.canvas_rows, expected_rows, "overlap or missing rows");
        let full_want = pattern_frame(&doc, 1000, acc.canvas_rows, 260);
        assert_eq!(acc.canvas, full_want.as_raw().to_vec(), "long image pixels differ from ground-truth document");
    }

    /// 未成功追加的中间停稳帧绝不能影响后续同位置停稳帧拼接（无 last_in 状态去重）
    #[test]
    fn failed_intermediate_settled_frame_never_swallows_later_frame() {
        let doc = make_doc(8000, 300);
        let h = 500usize;
        let mut acc = StitchAccumulator::new(pattern_frame(&doc, 0, h, 300));
        // 第一次停稳在 40px（小位移，可拼）；再模拟一帧落在与画布尾暂时无有效重叠的位置后回到可拼位置
        assert!(acc.push(&pattern_frame(&doc, 40, h, 300), true));
        // 停在完全相同的位置再推一次（应返回 false 不重复追加）
        assert!(!acc.push(&pattern_frame(&doc, 40, h, 300), true));
        assert_eq!(acc.canvas_rows, h + 40);
        // 继续推到 180px -> 总覆盖 doc[0..680] = 680 行
        assert!(acc.push(&pattern_frame(&doc, 180, h, 300), true));
        assert_eq!(acc.canvas_rows, h + 180);
    }

    #[test]
    fn large_wheel_bursts_never_freeze_canvas() {
        let doc = make_doc(40000, 320);
        let h = 750;
        let mut acc = StitchAccumulator::new(pattern_frame(&doc, 2000, h, 320));
        let mut pos = 2000;
        for _ in 0..10 {
            pos += 200;
            assert!(!acc.push(&pattern_frame(&doc, pos as i32, h, 320), false));
            pos += 240;
            assert!(!acc.push(&pattern_frame(&doc, pos as i32, h, 320), false));
            pos += 260;
            assert!(acc.push(&pattern_frame(&doc, pos as i32, h, 320), true));
        }
        // 总位移 7000，初始视口 750，最终长图应约为 7750 行
        assert!(acc.canvas_rows >= 7700, "canvas froze or lost rows: {}", acc.canvas_rows);
        // 校验画布关键行严格对应文档真实行，无错位/重复接缝
        for y in [0usize, 750, 3000, 6000, acc.canvas_rows - 2] {
            let doc_row = 2000 + 7000 + 750 - acc.canvas_rows + y;
            let got = acc.canvas[y * 320 * 4];
            let want = ((doc_row * 73 + 0 * 31 + (doc_row * 0) % 97) % 251) as u8;
            assert_eq!(got, want, "row {y} mismatched (doc_row={doc_row})");
        }
    }

    /// 模拟真实浏览器抗锯齿/渲染相位抖动：每帧像素带确定性噪声（±6），重叠匹配仍须找到精确行数不重叠不漏行。
    #[test]
    fn noisy_settled_frames_still_align_exactly() {
        let doc = make_doc(20000, 320);
        let h = 600usize;
        let jittered = |pos: usize, h: usize, seed: usize| -> RgbaImage {
            let base = pattern_frame(&doc, pos as i32, h, 320);
            let mut out = base.clone();
            for (i, px) in out.as_mut().chunks_exact_mut(4).enumerate() {
                let d = ((i * 17 + seed * 31) % 13) as i32 - 6;
                for c in 0..3 {
                    px[c] = (px[c] as i32 + d).clamp(0, 255) as u8;
                }
            }
            out
        };
        let mut acc = StitchAccumulator::new(jittered(500, h, 1));
        let mut pos = 500usize;
        for (i, m) in [40usize, 180, 95, 300, 210, 45, 330, 150, 275, 60].iter().enumerate() {
            pos += m;
            assert!(acc.push(&jittered(pos, h, i + 2), true), "noisy step {} failed to stitch", i);
        }
        // 允许接缝误差 0：因为噪点相同种子外仍要求重叠行数精确，验证总高度 = h + 总位移
        let total_m: usize = [40usize, 180, 95, 300, 210, 45, 330, 150, 275, 60].iter().sum();
        assert_eq!(acc.canvas_rows, h + total_m, "canvas rows drifted under noise");
    }

    /// 复现真机卡死：最后一帧未停稳采样正好落在最终停稳位置（随后停稳帧与它像素完全一致），仍必须拼接！
    #[test]
    fn unsettled_sample_at_final_position_does_not_swallow_settled_frame() {
        let doc = make_doc(8000, 300);
        let h = 500usize;
        let mut acc = StitchAccumulator::new(pattern_frame(&doc, 0, h, 300));
        let mut pos = 0i32;
        for &m in [140usize, 230, 95, 310, 180].iter() {
            pos += m as i32;
            let mid = pattern_frame(&doc, pos, h, 300);
            assert!(!acc.push(&mid, false));
            let settled_f = pattern_frame(&doc, pos, h, 300);
            assert!(acc.push(&settled_f, true), "settled frame swallowed by prior unsettled sample");
        }
        let total_m: usize = [140usize, 230, 95, 310, 180].iter().sum();
        assert_eq!(acc.canvas_rows, h + total_m);
    }

    /// 非文字复杂网页：纯彩色卡片、渐变横幅、噪点图片块、纯色按钮混排，像素逐行严格对齐无重叠无丢失。
    #[test]
    fn colorful_complex_webpage_stitches_exactly() {
        let w = 360usize;
        let mut rgb_doc: Vec<Vec<[u8; 3]>> = Vec::new();
        for r in 0..24000usize {
            let mut row = Vec::with_capacity(w);
            for x in 0..w {
                let c = match (r / 90) % 6 {
                    0 => [
                        (x * 255 / w) as u8,
                        ((x * 3 + r) % 255) as u8,
                        200,
                    ], // 水平渐变 + 随滚动变化色带
                    1 => [250, 90 + (r % 30) as u8, 40], // 橙色卡片实色
                    2 => {
                        // 类图片的丰富彩色纹理
                        let v = ((r * 131 + x * 197 + (r * x) % 313) % 250) as u8;
                        [v, v.wrapping_mul(3).wrapping_add(40), 255 - v / 2]
                    }
                    3 => [40, 170, 90 + ((x / 40) % 3 * 20) as u8], // 绿色模块块
                    4 => [245, 247, 250], // 浅色留白底
                    _ => [
                        ((x / 30) * 45) as u8,
                        (120 + r % 80) as u8,
                        ((x * 7) % 200) as u8,
                    ], // 彩色网格块
                };
                row.push(c);
            }
            rgb_doc.push(row);
        }
        let make_f = |top: usize, h: usize| -> RgbaImage {
            let mut img = RgbaImage::new(w as u32, h as u32);
            for y in 0..h {
                for x in 0..w {
                    let [r, g, b] = rgb_doc[(top + y) % rgb_doc.len()][x];
                    img.put_pixel(x as u32, y as u32, image::Rgba([r, g, b, 255]));
                }
            }
            img
        };
        let h = 700usize;
        let start = 1200usize;
        let mut acc = StitchAccumulator::new(make_f(start, h));
        let mut pos = start;
        for &m in &[15usize, 190, 420, 30, 350, 470, 22, 260, 510, 60] {
            acc.push(&make_f(pos + m / 3, h), false);
            pos += m;
            acc.push(&make_f(pos, h), true);
        }
        // 组装期望的底到顶拼接图并严格比较整幅 RGBA
        let expected_h = pos + h - start;
        assert_eq!(acc.canvas_rows, expected_h, "color webpage overlap/missing rows");
        let want = make_f(start, acc.canvas_rows);
        assert_eq!(acc.canvas, want.as_raw().to_vec(), "color webpage pixel mismatch");
    }

    /// 单帧大步跳（Page Down 约 85% 屏高，无中间采样帧）：后续继续滚也应持续追加而不定格。
    #[test]
    fn repeated_page_down_without_intermediate_frames_keeps_stitching() {
        let doc = make_doc(30000, 300);
        let h = 750;
        let mut acc = StitchAccumulator::new(pattern_frame(&doc, 1000, h, 300));
        for i in 1..=6 {
            let pos = 1000 + i * 640; // 每次跳 640px，占 85.3% 屏高
            acc.push(&pattern_frame(&doc, pos, h, 300), true);
        }
        assert!(acc.canvas_rows > 3000, "page-down stitching froze: {}", acc.canvas_rows);
    }

    /// 超过一屏的真实跳跃没有任何像素可供数学上补全，但收到重复停稳帧后必须重新锚定，
    /// 后续同方向滚动仍应继续追加，而不是永远拿新画面去匹配早已不可能重叠的旧画布尾。
    #[test]
    fn nonoverlapping_jump_reanchors_and_later_frames_keep_stitching() {
        let doc = make_doc(8000, 260);
        let h = 300usize;
        let mut acc = StitchAccumulator::new(pattern_frame(&doc, 0, h, 260));
        assert!(!acc.push(&pattern_frame(&doc, 450, h, 260), true));
        assert!(acc.push(&pattern_frame(&doc, 450, h, 260), true), "second settled frame must reanchor");
        for pos in [500usize, 550, 600] {
            assert!(acc.push(&pattern_frame(&doc, pos as i32, h, 260), true), "recovery froze at {pos}");
        }
        assert_eq!(acc.canvas_rows, 750); // 首屏 300 + 重锚帧 300 + 三次各 50 新行
        let tail = pattern_frame(&doc, 600, h, 260);
        let row_bytes = 260 * 4;
        assert_eq!(&acc.canvas[(acc.canvas_rows - h) * row_bytes..], tail.as_raw());
    }

    /// 快速平滑滚动时，最终停稳帧可能已与旧画布尾完全脱节；途中帧虽然不能直接作为
    /// 首选清晰图，但可用于定位，并在没有其它清晰像素时补齐通路，避免整段之后永久停拼。
    #[test]
    fn unsettled_frame_chain_bridges_a_gap_larger_than_one_viewport() {
        let doc = make_doc(8000, 280);
        let h = 300usize;
        let mut acc = StitchAccumulator::new(pattern_frame(&doc, 0, h, 280));
        for pos in [100usize, 200, 300] {
            assert!(!acc.push(&pattern_frame(&doc, pos as i32, h, 280), false));
        }
        assert!(acc.push(&pattern_frame(&doc, 400, h, 280), true));
        assert_eq!(acc.canvas_rows, h + 400);
        let want = pattern_frame(&doc, 0, h + 400, 280);
        assert_eq!(acc.canvas, want.as_raw().to_vec(), "bridge contains missing or overlapping rows");
    }

    /// 长会话压力回归：多轮位移本身超过一屏，但途中采样间隔小于一屏。
    /// 最终整个输出必须和原文档逐像素相同，不能只检查“高度有增长”而放过错拼。
    #[test]
    fn long_unidirectional_session_with_repeated_large_bursts_stays_pixel_exact() {
        let doc = make_doc(24000, 240);
        let h = 420usize;
        let start = 500usize;
        let mut pos = start;
        let mut acc = StitchAccumulator::new(pattern_frame(&doc, start as i32, h, 240));
        let moves = [
            37usize, 910, 240, 680, 125, 800, 410, 20, 730, 515, 940, 260, 605, 45, 850, 360,
        ];
        for (round, distance) in moves.into_iter().enumerate() {
            let target = pos + distance;
            while pos < target {
                pos += (target - pos).min(210);
                let settled = pos == target;
                let frame = pattern_frame(&doc, pos as i32, h, 240);
                let added = acc.push(&frame, settled);
                assert_eq!(added, settled, "round {round}, sampled position {pos}");
            }
            // 真机停稳后会连续采到多张相同画面；重复帧不能再次追加，也不能破坏后续参照。
            assert!(!acc.push(&pattern_frame(&doc, pos as i32, h, 240), true));
            assert_eq!(acc.canvas_rows, h + pos - start, "height drift after round {round}");
        }
        let want = pattern_frame(&doc, start as i32, acc.canvas_rows, 240);
        assert_eq!(acc.canvas, want.as_raw().to_vec(), "long-session pixels differ from source document");
    }

    /// 跨接链同样要容忍真实浏览器停稳/动画帧的抗锯齿与渲染相位噪声。
    #[test]
    fn noisy_unsettled_chain_still_bridges_without_rebasing() {
        let doc = make_doc(6000, 260);
        let h = 300usize;
        let jittered = |pos: usize, seed: usize| -> RgbaImage {
            let mut out = pattern_frame(&doc, pos as i32, h, 260);
            for (i, px) in out.as_mut().chunks_exact_mut(4).enumerate() {
                let d = ((i * 13 + seed * 17) % 11) as i32 - 5;
                for c in 0..3 {
                    px[c] = (px[c] as i32 + d).clamp(0, 255) as u8;
                }
            }
            out
        };
        let mut acc = StitchAccumulator::new(jittered(0, 1));
        for (i, pos) in [90usize, 180, 270].into_iter().enumerate() {
            assert!(!acc.push(&jittered(pos, i + 2), false));
        }
        let final_frame = jittered(360, 5);
        assert!(acc.push(&final_frame, true), "noisy tracking chain failed to bridge");
        assert_eq!(acc.canvas_rows, h + 360, "noise caused a gap rebase or wrong overlap");
        let row_bytes = 260 * 4;
        assert_eq!(
            &acc.canvas[(acc.canvas_rows - 90) * row_bytes..],
            &final_frame.as_raw()[210 * row_bytes..],
            "final clear rows were not appended at the tracked position"
        );
    }
}
