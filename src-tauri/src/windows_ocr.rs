//! 离线 OCR：Rust 进程内直接调用 Windows 内置 WinRT `Windows.Media.Ocr`，
//! 无需外部 ocr-helper.exe、无需第三方模型或云端 API（中文识别使用系统语言包）。
use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
pub struct OcrBoxLine {
    pub text: String,
    /// [x, y, w, h]（像素，相对传入图像）
    pub r#box: [f64; 4],
}

#[derive(Debug, Clone, Serialize)]
pub struct OcrOut {
    pub ok: bool,
    pub text: String,
    pub lines: Vec<OcrBoxLine>,
    pub engine: String,
    pub error: Option<String>,
}

fn err_out(msg: impl Into<String>) -> OcrOut {
    OcrOut {
        ok: false,
        text: String::new(),
        lines: Vec::new(),
        engine: "windows".into(),
        error: Some(msg.into()),
    }
}

/// 清理 Windows OCR 在相邻汉字之间插入的多余空格（保留英文单词间的空格）。
fn clean_cjk_spaces(text: &str) -> String {
    fn is_cjk(ch: char) -> bool {
        ('\u{4E00}'..='\u{9FFF}').contains(&ch)
            || ('\u{3000}'..='\u{303F}').contains(&ch)
            || ('\u{FF00}'..='\u{FFEF}').contains(&ch)
            || ('\u{3400}'..='\u{4DBF}').contains(&ch)
    }
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len());
    for (i, &c) in chars.iter().enumerate() {
        if c == ' ' {
            let prev = (0..i).rev().map(|j| chars[j]).find(|&p| p != ' ');
            let next = ((i + 1)..chars.len()).map(|j| chars[j]).find(|&p| p != ' ');
            if let (Some(p), Some(n)) = (prev, next) {
                if is_cjk(p) && is_cjk(n) {
                    continue;
                }
            }
        }
        out.push(c);
    }
    out
}

#[cfg(target_os = "windows")]
pub fn recognize_png(png: &[u8]) -> OcrOut {
    match run_winrt_ocr(png) {
        Ok(out) => out,
        Err(e) => err_out(e),
    }
}

#[cfg(not(target_os = "windows"))]
pub fn recognize_png(_png: &[u8]) -> OcrOut {
    OcrOut {
        ok: false,
        text: String::new(),
        lines: Vec::new(),
        engine: "none".into(),
        error: Some("当前平台不支持 Windows.Media.Ocr 离线识别".into()),
    }
}

#[cfg(target_os = "windows")]
fn run_winrt_ocr(png: &[u8]) -> Result<OcrOut, String> {
    use windows::core::{Interface, HSTRING};
    use windows::Globalization::Language;
    use windows::Graphics::Imaging::BitmapDecoder;
    use windows::Media::Ocr::OcrEngine;
    use windows::Storage::Streams::{DataWriter, InMemoryRandomAccessStream, IRandomAccessStream};
    use windows::Win32::System::WinRT::{RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED};

    if png.is_empty() {
        return Err("传入图像为空".into());
    }

    let init_hr = unsafe { RoInitialize(RO_INIT_MULTITHREADED) };
    let need_uninit = init_hr.is_ok();
    let result = (|| -> Result<OcrOut, String> {
        let zh = Language::CreateLanguage(&HSTRING::from("zh-Hans")).map_err(|e| format!("语言初始化失败: {e}"))?;
        let mut engine = None;
        if OcrEngine::IsLanguageSupported(&zh).unwrap_or(false) {
            engine = OcrEngine::TryCreateFromLanguage(&zh).ok();
        }
        let engine = match engine {
            Some(e) => e,
            None => OcrEngine::TryCreateFromUserProfileLanguages()
                .map_err(|e| format!("系统 OCR 引擎不可用: {e}"))?,
        };

        let max_dim = OcrEngine::MaxImageDimension().unwrap_or(2600) as u32;
        // 若原图超过引擎单次最大边长，先等比缩放再识别，最后按比例把坐标换算回原图像素
        let mut scale = 1.0f64;
        let mut png_buf = png.to_vec();
        if let Ok(orig) = image::load_from_memory_with_format(png, image::ImageFormat::Png) {
            let (ow, oh) = (orig.width(), orig.height());
            let longest = ow.max(oh);
            if longest > max_dim && longest > 0 {
                scale = max_dim as f64 / longest as f64;
                let nw = ((ow as f64 * scale).round() as u32).max(1);
                let nh = ((oh as f64 * scale).round() as u32).max(1);
                let resized = orig.resize_exact(nw, nh, image::imageops::FilterType::Triangle);
                let mut buf = std::io::Cursor::new(Vec::new());
                resized
                    .write_to(&mut buf, image::ImageFormat::Png)
                    .map_err(|e| format!("大图缩放编码失败: {e}"))?;
                png_buf = buf.into_inner();
            }
        }

        let mem = InMemoryRandomAccessStream::new().map_err(|e| format!("创建内存流失败: {e}"))?;
        let writer = DataWriter::CreateDataWriter(&mem).map_err(|e| format!("创建 DataWriter 失败: {e}"))?;
        writer.WriteBytes(&png_buf).map_err(|e| format!("写入图像字节失败: {e}"))?;
        let store_op = writer.StoreAsync().map_err(|e| format!("StoreAsync 创建失败: {e}"))?;
        store_op.join().map_err(|e| format!("图像写入内存流失败: {e}"))?;
        mem.Seek(0).map_err(|e| format!("内存流定位失败: {e}"))?;

        let ras: IRandomAccessStream = mem.cast().map_err(|e| format!("流类型转换失败: {e}"))?;
        let decoder = BitmapDecoder::CreateAsync(&ras)
            .map_err(|e| format!("BitmapDecoder 创建失败: {e}"))?
            .join()
            .map_err(|e| format!("图像解码失败: {e}"))?;
        let bitmap = decoder
            .GetSoftwareBitmapAsync()
            .map_err(|e| format!("GetSoftwareBitmapAsync 失败: {e}"))?
            .join()
            .map_err(|e| format!("位图获取失败: {e}"))?;

        let ocr_res = engine
            .RecognizeAsync(&bitmap)
            .map_err(|e| format!("OCR 识别启动失败: {e}"))?
            .join()
            .map_err(|e| format!("OCR 识别失败: {e}"))?;
        let full_text = clean_cjk_spaces(&ocr_res.Text().map_err(|e| format!("读取 OCR 文本失败: {e}"))?.to_string());

        let mut lines_out = Vec::new();
        if let Ok(lines_vec) = ocr_res.Lines() {
            let count = lines_vec.Size().unwrap_or(0);
            for i in 0..count {
                let Ok(line) = lines_vec.GetAt(i) else { continue };
                let text = clean_cjk_spaces(&line.Text().map(|t| t.to_string()).unwrap_or_default());
                if text.trim().is_empty() {
                    continue;
                }
                let mut min_x = f64::MAX;
                let mut min_y = f64::MAX;
                let mut max_x = 0.0f64;
                let mut max_y = 0.0f64;
                if let Ok(words) = line.Words() {
                    let wc = words.Size().unwrap_or(0);
                    for w in 0..wc {
                        if let Ok(word) = words.GetAt(w) {
                            if let Ok(r) = word.BoundingRect() {
                                min_x = min_x.min(r.X as f64);
                                min_y = min_y.min(r.Y as f64);
                                max_x = max_x.max((r.X + r.Width) as f64);
                                max_y = max_y.max((r.Y + r.Height) as f64);
                            }
                        }
                    }
                }
                let (bx, by, bw, bh) = if min_x == f64::MAX {
                    (0.0, 0.0, 0.0, 0.0)
                } else {
                    (min_x / scale, min_y / scale, (max_x - min_x) / scale, (max_y - min_y) / scale)
                };
                lines_out.push(OcrBoxLine {
                    text,
                    r#box: [bx, by, bw, bh],
                });
            }
        }

        Ok(OcrOut {
            ok: true,
            text: full_text,
            lines: lines_out,
            engine: "windows".into(),
            error: None,
        })
    })();

    if need_uninit {
        unsafe { RoUninitialize() };
    }
    result
}

#[cfg(all(test, target_os = "windows"))]
mod tests {
    use super::*;

    #[test]
    fn windows_ocr_recognizes_rendered_text() {
        use windows::core::PCWSTR;
        use windows::Win32::Foundation::{HWND, RECT};
        use windows::Win32::Graphics::Gdi::*;

        unsafe {
            let w = 900i32;
            let h = 200i32;
            let hdc = GetDC(Some(HWND(std::ptr::null_mut())));
            let mem = CreateCompatibleDC(Some(hdc));
            let bmp = CreateCompatibleBitmap(hdc, w, h);
            let old = SelectObject(mem, bmp.into());
            let brush = CreateSolidBrush(windows::Win32::Foundation::COLORREF(0x00FFFFFF));
            let rect = RECT { left: 0, top: 0, right: w, bottom: h };
            let _ = FillRect(mem, &rect, brush);

            let face: Vec<u16> = "Microsoft YaHei\0".encode_utf16().collect();
            let font = CreateFontW(
                44, 0, 0, 0, 700, 0, 0, 0,
                FONT_CHARSET(1),
                FONT_OUTPUT_PRECISION(0),
                FONT_CLIP_PRECISION(0),
                FONT_QUALITY(0),
                0,
                PCWSTR(face.as_ptr()),
            );
            SelectObject(mem, font.into());
            SetBkMode(mem, TRANSPARENT);
            SetTextColor(mem, windows::Win32::Foundation::COLORREF(0));

            let mut line1: Vec<u16> = "Hello OCR 2026\0".encode_utf16().collect();
            let mut r1 = RECT { left: 30, top: 30, right: w - 20, bottom: 100 };
            let n1 = line1.len() - 1;
            DrawTextW(mem, &mut line1[..n1], &mut r1, DT_LEFT | DT_SINGLELINE);
            let mut line2: Vec<u16> = "测试中文识别功能\0".encode_utf16().collect();
            let mut r2 = RECT { left: 30, top: 105, right: w - 20, bottom: 180 };
            let n2 = line2.len() - 1;
            DrawTextW(mem, &mut line2[..n2], &mut r2, DT_LEFT | DT_SINGLELINE);

            let mut bmi = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: w,
                    biHeight: -h,
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0 as u32,
                    ..Default::default()
                },
                bmiColors: [RGBQUAD::default(); 1],
            };
            let mut raw = vec![0u8; (w * h * 4) as usize];
            GetDIBits(mem, bmp, 0, h as u32, Some(raw.as_mut_ptr() as *mut _), &mut bmi, DIB_RGB_COLORS);

            SelectObject(mem, old);
            let _ = DeleteObject(font.into());
            let _ = DeleteObject(brush.into());
            let _ = DeleteObject(bmp.into());
            let _ = DeleteDC(mem);
            ReleaseDC(None, hdc);

            let mut rgba = vec![255u8; (w * h * 4) as usize];
            for i in 0..(w * h) as usize {
                rgba[i * 4] = raw[i * 4 + 2];
                rgba[i * 4 + 1] = raw[i * 4 + 1];
                rgba[i * 4 + 2] = raw[i * 4];
                rgba[i * 4 + 3] = 255;
            }
            let img = image::RgbaImage::from_raw(w as u32, h as u32, rgba).unwrap();
            let mut buf = std::io::Cursor::new(Vec::new());
            img.write_to(&mut buf, image::ImageFormat::Png).unwrap();

            let out = recognize_png(&buf.into_inner());
            eprintln!("OCR TEST RESULT: ok={} text={:?} lines={} err={:?}", out.ok, out.text, out.lines.len(), out.error);
            assert!(out.ok, "OCR failed: {:?}", out.error);
            assert!(out.text.contains("2026") || out.text.contains("OCR"), "expected English/digits in OCR text: {}", out.text);
            assert!(!out.lines.is_empty(), "expected at least one line");
            assert!(out.text.contains("测试中文识别功能"), "expected clean CJK text without inner spaces: {}", out.text);
        }
    }
}
