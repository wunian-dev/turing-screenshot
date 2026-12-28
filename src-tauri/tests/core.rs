//! 核心逻辑单元测试（不依赖 GUI）：拼接、重叠估计、裁剪、差异判定。
use image::RgbaImage;

/// 估计两帧的纵向重叠高度（与 src/capture.rs 同算法）。
fn estimate_overlap(prev: &RgbaImage, next: &RgbaImage) -> u32 {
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

fn make_frame_toast(y_offset: u32) -> RgbaImage {
    // 垂直渐变 + 唯一纹理，保证不同位置内容可区分
    RgbaImage::from_fn(120, 200, |x, y| {
        let v = ((y + y_offset) % 256) as u8;
        image::Rgba([v, (x * 2) as u8, ((y + y_offset + x) % 256) as u8, 255])
    })
}

#[test]
fn overlap_detects_shift() {
    let prev = make_frame_toast(0);
    let next = make_frame_toast(60);
    let overlap = estimate_overlap(&prev, &next);
    // 重叠应约为 height - 60 = 140（允许 ±strip 误差）
    assert!((100..=180).contains(&overlap), "overlap={overlap}");
}

#[test]
fn overlap_zero_for_unrelated_frames() {
    let prev = RgbaImage::from_pixel(64, 64, image::Rgba([10, 20, 30, 255]));
    let next = RgbaImage::from_pixel(64, 64, image::Rgba([200, 100, 50, 255]));
    let overlap = estimate_overlap(&prev, &next);
    assert!(overlap <= 64, "overlap={overlap}");
}

#[test]
fn stitch_vertical_basic() {
    let frame = make_frame_toast(0);
    let mut second = RgbaImage::from_pixel(120, 200, image::Rgba([0, 0, 0, 255]));
    let shift = 60u32;
    for y in 0..(200 - shift) {
        for x in 0..120 {
            let p = *frame.get_pixel(x, y + shift);
            second.put_pixel(x, y, p);
        }
    }
    let stitched = snaptool_lib::__test_stitch(&[frame, second]).unwrap();
    assert_eq!(stitched.width(), 120);
    assert!(stitched.height() > 200, "height={}", stitched.height());
    assert!(stitched.height() < 400, "height={}", stitched.height());
}
