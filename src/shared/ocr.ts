/** 前端离线 OCR：Windows.Web.Ocr 优先（系统原生中文识别，无模型依赖），
 *  非 Windows 或不可用时返回空结果并标记 unavailable。 */
import { invoke } from "@tauri-apps/api/core";

export interface OcrLine {
  text: string;
  box?: { x: number; y: number; w: number; h: number };
}

export interface OcrResult {
  ok: boolean;
  text: string;
  lines: OcrLine[];
  engine: "windows" | "none";
  error?: string;
}

export async function ocrPng(pngBytes: Uint8Array): Promise<OcrResult> {
  try {
    const res = await invoke<{
      ok: boolean;
      text: string;
      lines: { text: string; box: [number, number, number, number] }[];
      engine: string;
      error?: string;
    }>("ocr_png", { png: Array.from(pngBytes) });
    return {
      ok: res.ok,
      text: res.text,
      lines: (res.lines || []).map((l) => ({
        text: l.text,
        box: l.box ? { x: l.box[0], y: l.box[1], w: l.box[2], h: l.box[3] } : undefined,
      })),
      engine: (res.engine as "windows" | "none") || "none",
      error: res.error,
    };
  } catch (e) {
    return {
      ok: false,
      text: "",
      lines: [],
      engine: "none",
      error: String(e),
    };
  }
}
