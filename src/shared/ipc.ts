/** IPC 工具函数：Tauri invoke 的薄封装与二进制处理。 */
import { invoke } from "@tauri-apps/api/core";

export interface CaptureInfo {
  origin_x: number;
  origin_y: number;
  width: number;
  height: number;
  monitors: MonitorInfo[];
  scale: number;
  cursor_x: number;
  cursor_y: number;
}

export interface MonitorInfo {
  id: number;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  scale: number;
  primary: boolean;
}

export interface WinBox {
  x: number;
  y: number;
  w: number;
  h: number;
  title: string;
  hwnd: number;
  children?: WinBox[];
}

export interface UiaHit {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Settings {
  hotkey: string;
  autostart: boolean;
  save_dir: string | null;
  color: string;
  line_width: number;
  scroll_step: number;
  scroll_max_frames: number;
  translate_endpoint: string | null;
  translate_key: string | null;
  translate_model: string | null;
}

export interface ScrollResult {
  png: number[];
  width: number;
  height: number;
  frames: number;
}

export interface TranslateResult {
  text: string;
  offline: boolean;
}

export const isTauri = (): boolean =>
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/** 从原始 RGBA 构造 ImageBitmap（不做 PNG 编解码）。 */
export async function buildBitmapFromRgba(buf: ArrayBuffer): Promise<{
  bitmap: ImageBitmap;
  width: number;
  height: number;
}> {
  const dv = new DataView(buf);
  const width = dv.getUint32(0, true);
  const height = dv.getUint32(4, true);
  const pixels = new Uint8ClampedArray(buf, 8, width * height * 4);
  const bitmap = await createImageBitmap(new ImageData(pixels, width, height));
  return { bitmap, width, height };
}

/** 把 canvas 导出为 PNG 字节数组。 */
export function canvasToPngBytes(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (!blob) {
        reject(new Error("canvas.toBlob 返回空"));
        return;
      }
      blob.arrayBuffer().then((buf) => resolve(new Uint8Array(buf)), reject);
    }, "image/png");
  });
}

/** 把 canvas 的原始 RGBA 像素打包成 copy_rgba 的二进制请求体：
 *  [width u32 LE][height u32 LE][RGBA]。走 Tauri 2 原始字节通道，避免 JSON 数字数组序列化。 */
export function canvasToRgbaPayload(canvas: HTMLCanvasElement): Uint8Array {
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("无法获取 canvas 2d 上下文");
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const out = new Uint8Array(8 + img.data.byteLength);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, canvas.width, true);
  dv.setUint32(4, canvas.height, true);
  out.set(img.data, 8);
  return out;
}

/** 二进制保存 PNG：PNG 字节作为原始请求体直传，路径经 URI 编码放在请求头，不做 JSON 数组序列化。 */
export async function savePngBinary(path: string, png: Uint8Array): Promise<string> {
  return invoke<string>("save_png", png, {
    headers: { "x-save-path": encodeURIComponent(path) },
  });
}

/** 获取当前虚拟桌面抓屏（二进制 IPC）。 */
export async function fetchCaptureRgba(): Promise<ArrayBuffer> {
  return invoke<ArrayBuffer>("get_capture_rgba");
}

export async function invokeSilent<T>(cmd: string, args?: Record<string, unknown>): Promise<T | null> {
  try {
    return await invoke<T>(cmd, args);
  } catch {
    return null;
  }
}
