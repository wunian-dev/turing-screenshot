import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { PhysicalPosition, PhysicalSize } from "@tauri-apps/api/dpi";
import { canvasToPngBytes, canvasToRgbaPayload, clamp, savePngBinary } from "../shared/ipc";
import { rectFromDrag, type Rect } from "../shared/selection";
import {
  cropSourceFromBitmap,
  drawAnnotation,
  moveAnnotation,
  nextId,
  topmostHitAnnotation,
  type Annotation,
  type Point,
  type Tool,
} from "../shared/annotation";
import { polygonVertices, recognizePenShape, recognizedToAnnotation } from "../shared/shapeSnap";
import { Toolbar } from "../overlay/components/Toolbar";
import { EmojiPanel } from "../overlay/components/EmojiPanel";
import { TextEditor } from "../overlay/components/TextEditor";
import { Notice } from "../overlay/components/Notice";

type ResizeDir = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";
const RESIZE_DIRS: ResizeDir[] = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];

// 窗口外围透明边（容纳蓝边与手柄）与底部外置功能条带：8px 间距 + 48px 单行条高 + 10px 余量
const OUTER_PAD = 6;
const CARD_BORDER = 2; // 白底卡片 2px 黑色外框宽度，图片内缩以免盖住黑边
const DEFAULT_TB_BAR_H = 48;
const DEFAULT_TB_STRIP = DEFAULT_TB_BAR_H + 10; // 条带高 58，加上下边距共 70（与后端建窗预留一致）

function cardRectOf(ww: number, wh: number, strip: number): Rect {
  return {
    x: OUTER_PAD,
    y: OUTER_PAD,
    w: Math.max(60, ww - 2 * OUTER_PAD),
    h: Math.max(40, wh - 2 * OUTER_PAD - strip),
  };
}

type ViewMode = "pin" | "translate" | "ocr";

interface TransItem {
  x: number;
  y: number;
  w: number;
  h: number;
  dst: string;
  bg: string;
  fg: string;
}

interface Draft {
  kind: "rect" | "polygon" | "ellipse" | "arrow" | "pen" | "mosaic";
  start: Point;
  end: Point;
  pts: Point[];
  sides?: number;
  /** 画笔按住 Shift 停顿识别出的标准图形 */
  snap?: Extract<Annotation, { kind: "rect" | "ellipse" | "pen" | "polygon" }> | null;
}

interface ResizeSession {
  pointerId: number;
  dir: ResizeDir;
  sx: number;
  sy: number;
  startW: number;
  startH: number;
  wx: number;
  wy: number;
  ready: boolean;
}

/**
 * 置顶窗口：默认与选框等大，支持等比缩放、右上角关闭，并内置完整标注工具条
 * （矩形/椭圆正圆/表情/画笔/马赛克/文字/翻译/提取文字/撤销/保存/复制到剪贴板）。
 */
export default function PinApp() {
  const win = getCurrentWindow();
  const label = win.label;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const bitmapRef = useRef<ImageBitmap | null>(null);

  const [src, setSrc] = useState<string>("");
  const [bmpReady, setBmpReady] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [tool, setTool] = useState<Tool>("select");
  const [color, setColor] = useState("#fa5151");
  const [lineWidth, setLineWidth] = useState(4);
  const [fontSize, setFontSize] = useState(20);
  const [blockSize, setBlockSize] = useState(10);
  const [emoji, setEmoji] = useState("😀");
  const [polySides, setPolySides] = useState(5);
  const polySidesRef = useRef(5);
  polySidesRef.current = polySides;
  const penTimerRef = useRef<number | null>(null);
  const shiftHeldRef = useRef(false);
  const clearPenTimer = useCallback(() => {
    if (penTimerRef.current !== null) {
      window.clearTimeout(penTimerRef.current);
      penTimerRef.current = null;
    }
  }, []);
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  // 快照式撤销/重做栈：新增批注与移动批注位置都作为独立一步记录
  const [undoStack, setUndoStack] = useState<Annotation[][]>([]);
  const [redoStack, setRedoStack] = useState<Annotation[][]>([]);
  const undoRef = useRef<Annotation[][]>([]);
  const redoRef = useRef<Annotation[][]>([]);
  undoRef.current = undoStack;
  redoRef.current = redoStack;
  const [draft, setDraft] = useState<Draft | null>(null);
  const [emojiPanel, setEmojiPanel] = useState(false);
  const [textEditor, setTextEditor] = useState<{ x: number; y: number } | null>(null);
  const [notice, setNotice] = useState<{ text: string; kind: "info" | "ok" | "err" } | null>(null);
  const [busy, setBusy] = useState(false);
  // 同步重入闸：同一帧连点（双击）来不及重渲染，用 ref 防止同时弹出两个保存对话框或重复复制。
  const pinBusyLockRef = useRef(false);
  const [winCss, setWinCss] = useState({ w: window.innerWidth, h: window.innerHeight });
  // 外置功能条实测高度（窄窗换行时自动增高，卡片底边随之上移保证永不压图）
  const [tbBarH, setTbBarH] = useState(DEFAULT_TB_BAR_H);
  const tbStripH = tbBarH + 10;
  const stripHRef = useRef(tbStripH);
  stripHRef.current = tbStripH;
  // 三合一视图模式：置顶原图(pin) / 图上原位翻译(translate) / 左图右文提取文字(ocr)
  const initModeRef = useRef<ViewMode>(
    (() => {
      const m = new URLSearchParams(window.location.search).get("mode");
      return m === "translate" || m === "ocr" ? m : "pin";
    })(),
  );
  const [viewMode, setViewMode] = useState<ViewMode>(initModeRef.current);
  const viewModeRef = useRef<ViewMode>(viewMode);
  viewModeRef.current = viewMode;

  // 底图在窗口中的等比显示矩形（CSS 像素）；选区比例模式铺满全窗，4:3 模式 contain 居中
  const [imgRect, setImgRect] = useState({ x: 0, y: 0, w: window.innerWidth, h: window.innerHeight });
  const imgRectRef = useRef(imgRect);
  imgRectRef.current = imgRect;

  const [ocrText, setOcrText] = useState("");
  const [ocrError, setOcrError] = useState("");
  const [ocrLoading, setOcrLoading] = useState(false);
  const [ocrCopied, setOcrCopied] = useState(false);
  // 本窗口内是否已成功复制过文本：复制过文本后点「完成」不再把图片写入剪贴板覆盖文本
  const [textCopied, setTextCopied] = useState(false);
  const textCopiedRef = useRef(false);
  const markTextCopied = useCallback(() => {
    textCopiedRef.current = true;
    setTextCopied(true);
  }, []);
  const ocrDoneRef = useRef(false);
  const ocrLinesRef = useRef<{ text: string; box?: { x: number; y: number; w: number; h: number } }[]>([]);
  const ocrBusyRef = useRef(false);
  // 图片上直接框选复制：OCR 行文本层状态、原图自然尺寸、左侧预览可用尺寸与选区菜单
  const [ocrLines, setOcrLines] = useState<{ text: string; box?: { x: number; y: number; w: number; h: number } }[]>([]);
  const [ocrHintOn, setOcrHintOn] = useState(true);
  const ocrSpanRefs = useRef<Map<number, HTMLSpanElement>>(new Map());
  const [imgSelMenu, setImgSelMenu] = useState<{ kind: "bubble" | "ctx"; x: number; y: number; text: string } | null>(null);
  const imgSelMenuOpenRef = useRef(false);
  imgSelMenuOpenRef.current = imgSelMenu !== null;
  const [imgSelCopied, setImgSelCopied] = useState(false);

  const [transItems, setTransItems] = useState<TransItem[]>([]);
  const transItemsRef = useRef<TransItem[]>([]);
  transItemsRef.current = transItems;
  const transDoneRef = useRef(false);
  const transBusyRef = useRef(false);
  const [translateDisabled] = useState(false);


  // 标注统一存放在“初始窗口 CSS 像素”逻辑坐标系；窗口缩放时按比例映射，批注始终贴在原图位置上
  const baseWRef = useRef(Math.max(1, window.innerWidth));
  const viewScaleRef = useRef(1);
  const aspectRef = useRef(window.innerWidth / Math.max(1, window.innerHeight));
  // ellipseCircleRef 已移除：正圆统一由 Shift 临时约束
  const toolRef = useRef<Tool>(tool);
  const annotationsRef = useRef<Annotation[]>(annotations);
  const draftRef = useRef<Draft | null>(null);
  toolRef.current = tool;
  annotationsRef.current = annotations;
  draftRef.current = draft;

  const dragging = useRef(false);
  const lastPos = useRef<{ sx: number; sy: number; wx: number; wy: number } | null>(null);
  const drawActiveRef = useRef(false);
  const moveAnnRef = useRef<{ id: string; lx: number; ly: number; before: Annotation[]; changed: boolean } | null>(null);
  const [annHover, setAnnHover] = useState(false);
  const resizing = useRef<ResizeSession | null>(null);
  const applyBusy = useRef(false);
  const latestSize = useRef<{ nw: number; nh: number; nx: number; ny: number } | null>(null);

  // 逻辑坐标系下单位长度对应的底图原图像素数
  const baseToNative = () => {
    const bmp = bitmapRef.current;
    return bmp ? bmp.width / baseWRef.current : 1;
  };
  const logicalH = () => {
    const bmp = bitmapRef.current;
    return bmp ? (baseWRef.current * bmp.height) / Math.max(1, bmp.width) : baseWRef.current / (aspectRef.current || 1);
  };
  // 底图在白底卡片内框（内缩 2px 黑边）内等比 contain 居中，返回整窗 CSS 坐标
  const computeImgRect = (cx: number, cy: number, cw: number, ch: number) => {
    const bmp = bitmapRef.current;
    const availW = Math.max(1, cw - 2 * CARD_BORDER);
    const availH = Math.max(1, ch - 2 * CARD_BORDER);
    if (!bmp) return { x: cx + CARD_BORDER, y: cy + CARD_BORDER, w: availW, h: availH };
    const s = Math.min(availW / Math.max(1, bmp.width), availH / Math.max(1, bmp.height));
    const w = bmp.width * s;
    const h = bmp.height * s;
    return { x: cx + CARD_BORDER + (availW - w) / 2, y: cy + CARD_BORDER + (availH - h) / 2, w, h };
  };

  // 载入置顶原图（同时保存 ImageBitmap 供马赛克采样与导出）
  useEffect(() => {
    let alive = true;
    invoke<string | null>("get_pin_image", { label }).then(async (b64) => {
      if (!b64 || !alive) return;
      setSrc(`data:image/png;base64,${b64}`);
      try {
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const bmp = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
        if (!alive) {
          bmp.close();
          return;
        }
        bitmapRef.current?.close();
        bitmapRef.current = bmp;
        setBmpReady(true);
        // 卡片缩放比例锁定「初始白底卡片宽高比」：三个入口初始均为选区比例
        const c0 = cardRectOf(window.innerWidth, window.innerHeight, DEFAULT_TB_STRIP);
        aspectRef.current = c0.w / Math.max(1, c0.h);
        const ir = computeImgRect(c0.x, c0.y, c0.w, c0.h);
        baseWRef.current = Math.max(1, ir.w);
        viewScaleRef.current = 1;
        imgRectRef.current = ir;
        setImgRect(ir);
        redraw();
      } catch {
        /* 位图解码失败时仍保留 <img> 展示 */
      }
    });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [label]);

  // 绘制屏幕批注层（仅画标注与草稿，底图由下方 <img> 原生高清显示）
  const redraw = useCallback(() => {
    const c = canvasRef.current;
    if (!c) return;
    const dpr = window.devicePixelRatio || 1;
    const cw = window.innerWidth;
    const ch = window.innerHeight;
    const bw = Math.round(cw * dpr);
    const bh = Math.round(ch * dpr);
    if (c.width !== bw || c.height !== bh) {
      c.width = bw;
      c.height = bh;
    }
    c.style.width = `${cw}px`;
    c.style.height = `${ch}px`;
    const g = c.getContext("2d");
    if (!g) return;
    const vs = viewScaleRef.current;
    const ir = imgRectRef.current;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, bw, bh);
    g.setTransform(dpr * vs, 0, 0, dpr * vs, dpr * ir.x, dpr * ir.y);
    if (viewModeRef.current === "translate" && transItemsRef.current.length > 0) {
      const bmp = bitmapRef.current;
      const k = bmp ? baseWRef.current / bmp.width : 1;
      drawTransOverlay(g, transItemsRef.current, k);
    }
    const s0 = baseToNative();
    const mosaicSource = (er: Rect) => {
      const bmp = bitmapRef.current;
      return bmp ? cropSourceFromBitmap(bmp, s0, er) : null;
    };
    for (const a of annotationsRef.current) {
      drawAnnotation(g, a, 1, mosaicSource);
    }
    const d = draftRef.current;
    if (d) {
      if (d.kind === "rect" || d.kind === "ellipse") {
        const r = rectFromDrag(d.start.x, d.start.y, d.end.x, d.end.y);
        if (d.kind === "rect") {
          drawAnnotation(g, { id: "draft", kind: "rect", rect: r, color, width: lineWidth }, 1);
        } else {
          drawAnnotation(g, { id: "draft", kind: "ellipse", rect: r, color, width: lineWidth }, 1);
        }
      } else if (d.kind === "polygon") {
        const r = rectFromDrag(d.start.x, d.start.y, d.end.x, d.end.y);
        drawAnnotation(
          g,
          { id: "draft", kind: "polygon", pts: polygonVertices(r, d.sides ?? polySidesRef.current), closed: true, color, width: lineWidth },
          1,
        );
      } else if (d.kind === "arrow") {
        drawAnnotation(g, { id: "draft", kind: "arrow", start: d.start, end: d.end, color, width: lineWidth }, 1);
      } else if (d.kind === "pen" && d.snap) {
        drawAnnotation(g, { ...d.snap, color, width: lineWidth }, 1);
      } else if (d.kind === "pen") {
        drawAnnotation(g, { id: "draft", kind: "pen", pts: d.pts, color, width: lineWidth }, 1);
      } else if (d.kind === "mosaic") {
        const r = rectFromDrag(d.start.x, d.start.y, d.end.x, d.end.y);
        drawAnnotation(g, { id: "draft", kind: "mosaic", rect: r, block: blockSize }, 1, mosaicSource);
        drawMosaicFrame(g, r, `${Math.round(r.w * s0)} × ${Math.round(r.h * s0)}`);
      }
    }
  }, [color, lineWidth, blockSize]);

  // 画笔按住 Shift 停顿 ≥0.5s 触发标准图形吸附
  const schedulePenSnap = useCallback(() => {
    clearPenTimer();
    penTimerRef.current = window.setTimeout(() => {
      penTimerRef.current = null;
      const d = draftRef.current;
      if (!d || d.kind !== "pen" || !drawActiveRef.current || !shiftHeldRef.current) return;
      const shape = recognizePenShape(d.pts);
      if (shape) {
        d.snap = recognizedToAnnotation(shape, color, lineWidth);
        redraw();
      }
    }, 500);
  }, [clearPenTimer, color, lineWidth, redraw]);

  // Shift 松开时取消未完成的停顿计时并恢复手绘预览
  useEffect(() => {
    const onUp = (e: KeyboardEvent) => {
      if (e.key !== "Shift") return;
      shiftHeldRef.current = false;
      clearPenTimer();
      const d = draftRef.current;
      if (d && d.kind === "pen" && d.snap && drawActiveRef.current) {
        d.snap = null;
        redraw();
      }
    };
    window.addEventListener("keyup", onUp);
    return () => {
      window.removeEventListener("keyup", onUp);
      clearPenTimer();
    };
  }, [clearPenTimer, redraw]);

  useEffect(() => {
    const onResize = () => {
      setWinCss({ w: window.innerWidth, h: window.innerHeight });
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // 监听外置功能条实际高度（窄窗换行或 DPI 变化时调整底部条带预留，不压卡片）
  useEffect(() => {
    if (!src) return;
    const el = document.querySelector<HTMLElement>(".toolbar-pin");
    if (!el) return;
    const update = () => {
      const h = el.offsetHeight;
      if (h > 0) setTbBarH((prev) => (prev === h ? prev : h));
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [src]);

  const cardRect = cardRectOf(winCss.w, winCss.h, tbStripH);

  // 窗口或卡片区域尺寸变化时同步底图显示矩形与批注缩放系数
  useEffect(() => {
    const ir = computeImgRect(cardRect.x, cardRect.y, cardRect.w, cardRect.h);
    viewScaleRef.current = ir.w / baseWRef.current;
    imgRectRef.current = ir;
    setImgRect(ir);
    redraw();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cardRect.x, cardRect.y, cardRect.w, cardRect.h, bmpReady, redraw]);

  useEffect(() => {
    redraw();
  }, [redraw, annotations, draft, transItems, viewMode]);

  // 提示条自动消失（讲解演示时避免一直遮挡画面）
  useEffect(() => {
    if (!notice) return;
    const ms = notice.kind === "err" ? 8000 : 4500;
    const t = window.setTimeout(() => setNotice(null), ms);
    return () => window.clearTimeout(t);
  }, [notice]);

  const close = useCallback(() => {
    invoke("close_pin_window", { label }).catch(() => {});
  }, [label]);

  // 导出：原图像素尺寸画布 + 底图 + 按比例映射的批注（导出纯马赛克，不带拖拽提示框）
  const buildCompositeCanvas = useCallback(() => {
    const bmp = bitmapRef.current;
    const c = document.createElement("canvas");
    if (!bmp) return c;
    c.width = bmp.width;
    c.height = bmp.height;
    const g = c.getContext("2d");
    if (!g) return c;
    g.drawImage(bmp, 0, 0, c.width, c.height);
    if (viewModeRef.current === "translate" && transItemsRef.current.length > 0) {
      drawTransOverlay(g, transItemsRef.current, 1);
    }
    const s0 = baseToNative();
    const mosaicSource = (er: Rect) => cropSourceFromBitmap(bmp, 1, er);
    g.save();
    g.beginPath();
    g.rect(0, 0, c.width, c.height);
    g.clip();
    for (const a of annotationsRef.current) {
      drawAnnotation(g, scaleAnn(a, s0), 1, mosaicSource);
    }
    g.restore();
    return c;
  }, []);

  const doSavePin = useCallback(async () => {
    if (busy || pinBusyLockRef.current) return;
    pinBusyLockRef.current = true;
    setBusy(true);
    try {
      // PNG 编码、默认路径读取、对话框模块加载并行，弹窗不再等待 PNG 编码完成。
      const canvas = buildCompositeCanvas();
      const pngPromise = canvasToPngBytes(canvas);
      pngPromise.catch(() => {});
      const fileName = `图灵截屏_置顶标注_${Date.now()}.png`;
      const [defaultPath, { save }] = await Promise.all([
        invoke<string>("default_save_path", { fileName }).catch(() => fileName),
        import("@tauri-apps/plugin-dialog"),
      ]);
      const path = await save({
        title: "保存标注后的图片",
        defaultPath,
        filters: [{ name: "PNG 图片", extensions: ["png"] }],
      });
      if (!path) return;
      const png = await pngPromise;
      await savePngBinary(path, png);
      setNotice({ text: "已保存标注图片（置顶窗继续保留）", kind: "ok" });
    } catch (e) {
      setNotice({ text: `保存失败：${e}`, kind: "err" });
    } finally {
      pinBusyLockRef.current = false;
      setBusy(false);
    }
  }, [busy, buildCompositeCanvas]);

  // 置顶工具条「完成」：把标注合成图复制到剪贴板，不关闭窗口方便继续讲解
  const doCopyPin = useCallback(async () => {
    if (busy || pinBusyLockRef.current) return;
    pinBusyLockRef.current = true;
    setBusy(true);
    try {
      // 直接传 canvas 的 RGBA 二进制，跳过 PNG 压缩与 JSON 序列化；行为不变：复制后窗口继续保留。
      const canvas = buildCompositeCanvas();
      await invoke("copy_rgba", canvasToRgbaPayload(canvas));
      setNotice({ text: "已复制标注后的图片到剪贴板", kind: "ok" });
    } catch (e) {
      setNotice({ text: `复制失败：${e}`, kind: "err" });
    } finally {
      pinBusyLockRef.current = false;
      setBusy(false);
    }
  }, [busy, buildCompositeCanvas]);

  const basePng = useCallback(async () => {
    const bmp = bitmapRef.current;
    if (!bmp) return null;
    const c = document.createElement("canvas");
    c.width = bmp.width;
    c.height = bmp.height;
    const g = c.getContext("2d");
    if (!g) return null;
    g.drawImage(bmp, 0, 0, c.width, c.height);
    return canvasToPngBytes(c);
  }, []);

  const ensureOcr = useCallback(async (): Promise<boolean> => {
    if (ocrDoneRef.current) return true;
    if (ocrBusyRef.current) return false;
    ocrBusyRef.current = true;
    setOcrLoading(true);
    setOcrError("");
    try {
      const png = await basePng();
      if (!png) throw new Error("底图未加载完成");
      const res = await import("../shared/ocr").then((m) => m.ocrPng(png));
      if (!res.ok) throw new Error(res.error || "离线 OCR 识别失败");
      ocrLinesRef.current = res.lines || [];
      setOcrLines(res.lines || []);
      setOcrText((res.text || "").trim());
      ocrDoneRef.current = true;
      return true;
    } catch (e) {
      setOcrError(String(e));
      return false;
    } finally {
      ocrBusyRef.current = false;
      setOcrLoading(false);
    }
  }, [basePng]);

  const runTranslateNow = useCallback(async () => {
    if (transDoneRef.current || transBusyRef.current) return;
    transBusyRef.current = true;
    setNotice({ text: "正在识别图片文字…", kind: "info" });
    try {
      const ok = await ensureOcr();
      if (!ok) {
        setNotice({ text: "翻译失败：离线 OCR 未识别到可用文字", kind: "err" });
        setViewMode("pin");
        return;
      }
      const valid = ocrLinesRef.current.filter(
        (l): l is { text: string; box: { x: number; y: number; w: number; h: number } } =>
          !!l.box && l.text.trim().length > 0,
      );
      if (valid.length === 0) {
        setNotice({ text: "未识别到可翻译的文字", kind: "info" });
        setViewMode("pin");
        return;
      }
      setNotice({ text: "正在翻译并贴回原图位置…", kind: "info" });
      const dstList = await invoke<string[]>("translate_lines", {
        lines: valid.map((l) => l.text.trim()),
        target: "简体中文",
      });
      const bmp = bitmapRef.current;
      if (!bmp) return;
      // 缓存原图像素用于采样每行背景色
      const sc = document.createElement("canvas");
      sc.width = bmp.width;
      sc.height = bmp.height;
      const sg = sc.getContext("2d");
      let pxData: Uint8ClampedArray | null = null;
      if (sg) {
        sg.drawImage(bmp, 0, 0);
        pxData = sg.getImageData(0, 0, sc.width, sc.height).data;
      }
      const items: TransItem[] = valid.map((l, i) => {
        const b = l.box;
        const pad = Math.max(1, b.h * 0.06);
        let bg = "rgba(255,255,255,0.94)";
        let fg = "#1f2329";
        if (pxData) {
          let rSum = 0, gSum = 0, bSum = 0, cnt = 0;
          const y0 = Math.max(0, Math.floor(b.y + pad));
          const y1 = Math.min(bmp.height - 1, Math.floor(b.y + b.h - pad));
          const x0 = Math.max(0, Math.floor(b.x + pad));
          const x1 = Math.min(bmp.width - 1, Math.floor(b.x + b.w - pad));
          // 从框上沿/下沿采样背景（避开中间文字笔画）
          for (let xx = x0; xx <= x1; xx += 3) {
            for (const yy of [y0, y1]) {
              const o = (yy * bmp.width + xx) * 4;
              rSum += pxData[o]; gSum += pxData[o + 1]; bSum += pxData[o + 2];
              cnt++;
            }
          }
          if (cnt > 0) {
            const r = Math.round(rSum / cnt), gg = Math.round(gSum / cnt), bb = Math.round(bSum / cnt);
            bg = `rgba(${r},${gg},${bb},0.95)`;
            const lum = (0.299 * r + 0.587 * gg + 0.114 * bb);
            fg = lum > 145 ? "#1f2329" : "#ffffff";
          }
        }
        return {
          x: b.x,
          y: b.y,
          w: Math.max(24, b.w + pad * 2),
          h: Math.max(16, b.h + pad * 2),
          dst: (dstList[i] || l.text).trim(),
          bg,
          fg,
        };
      });
      setTransItems(items);
      transItemsRef.current = items;
      transDoneRef.current = true;
      setNotice({ text: `已原位翻译 ${items.length} 行文字（再点翻译可切回原图）`, kind: "ok" });
    } catch (e) {
      setNotice({ text: `翻译失败：${e}`, kind: "err" });
      setViewMode("pin");
    } finally {
      transBusyRef.current = false;
    }
  }, [ensureOcr]);

  // 初始从翻译/OCR入口进入时自动执行一次识别
  useEffect(() => {
    if (!bmpReady || !bitmapRef.current) return;
    if (initModeRef.current === "ocr" && !ocrDoneRef.current) {
      void ensureOcr();
    } else if (initModeRef.current === "translate" && !transDoneRef.current) {
      void runTranslateNow();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bmpReady]);

  // 工具条「提取文字」：同窗口内切换左图右文 / 原图布局（窗口外框尺寸比例不变）
  const doOcr = useCallback(() => {
    if (viewModeRef.current === "ocr") {
      setViewMode("pin");
      return;
    }
    setTool("select");
    toolRef.current = "select";
    setViewMode("ocr");
    void ensureOcr();
  }, [ensureOcr]);

  // 工具条「翻译」：同窗口内切换图上原位译文 / 原图（尺寸比例布局不变）
  const doTranslate = useCallback(() => {
    if (translateDisabled) return;
    if (viewModeRef.current === "translate") {
      setViewMode("pin");
      return;
    }
    setTool("select");
    toolRef.current = "select";
    setViewMode("translate");
    void runTranslateNow();
  }, [runTranslateNow, translateDisabled]);

  const copyOcrText = useCallback(async () => {
    const v = ocrText.trim();
    if (!v) return;
    try {
      await navigator.clipboard.writeText(v);
      markTextCopied();
      setOcrCopied(true);
      window.setTimeout(() => setOcrCopied(false), 1600);
    } catch {
      setNotice({ text: "复制失败", kind: "err" });
    }
  }, [markTextCopied, ocrText]);

  // ---- 图片上直接框选文字复制（透明文本层精确覆盖原图 OCR 行位置，整图铺满卡片显示） ----
  const bmpW = bitmapRef.current?.width || 1;
  const bmpH = bitmapRef.current?.height || 1;
  const ocrGeoReady = imgRect.w > 10 && imgRect.h > 10 && !!bitmapRef.current;

  // 按行宽对文字层做横向 scaleX 微调（PDF.js 文本层同款思路），使拖选时字符光标位置与图片上的字对齐
  useLayoutEffect(() => {
    if (viewMode !== "ocr" || !ocrGeoReady) return;
    ocrSpanRefs.current.forEach((el) => {
      const targetW = Number(el.dataset.targetW || 0);
      if (targetW <= 0) return;
      el.style.transform = "";
      el.style.width = "max-content";
      const natW = el.offsetWidth || targetW;
      el.style.width = `${targetW}px`;
      const sx = Math.max(0.4, Math.min(2.5, targetW / Math.max(1, natW)));
      el.style.transform = `scaleX(${sx})`;
      el.style.transformOrigin = "0 50%";
    });
  }, [viewMode, ocrGeoReady, imgRect.w, imgRect.h, ocrLines]);

  // 切换视图时清理选区浮层；每次进入提取文字视图重新展示顶部提示语
  useEffect(() => {
    setImgSelMenu(null);
    setOcrHintOn(true);
    if (viewMode !== "ocr") window.getSelection()?.removeAllRanges();
  }, [viewMode]);

  const copyImageSelection = useCallback(async (text: string) => {
    const v = text.trim();
    if (!v) return;
    try {
      await navigator.clipboard.writeText(v);
      markTextCopied();
      setImgSelCopied(true);
      window.setTimeout(() => {
        setImgSelCopied(false);
        setImgSelMenu(null);
        window.getSelection()?.removeAllRanges();
      }, 850);
    } catch {
      setNotice({ text: "复制失败", kind: "err" });
    }
  }, [markTextCopied]);

  // 「完成」按钮统一入口：本窗口内复制过文本则直接关闭窗口、保留剪贴板文本；否则按原逻辑复制图片
  const handleComplete = useCallback(() => {
    if (textCopiedRef.current) {
      close();
      return;
    }
    void doCopyPin();
  }, [close, doCopyPin]);

  // 拖选结束后在选区上方弹出「复制」小按钮（仅左键抬起触发，避免右键抬起覆盖右键菜单）
  const updateImgSelBubble = useCallback(() => {
    window.requestAnimationFrame(() => {
      if (imgSelMenuOpenRef.current) return;
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0 || !sel.toString().trim()) {
        setImgSelMenu(null);
        return;
      }
      const r = sel.getRangeAt(0).getBoundingClientRect();
      if (r.width === 0 && r.height === 0) return;
      const x = r.left + r.width / 2;
      let y = r.top - 38;
      const rootR = document.querySelector(".pin-root")?.getBoundingClientRect();
      const minY = rootR ? rootR.top + 8 : 8;
      if (y < minY) y = r.bottom + 10;
      setImgSelMenu({ kind: "bubble", x, y, text: sel.toString() });
    });
  }, []);

  const onOcrLayerContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const sel = window.getSelection();
    const txt = sel ? sel.toString() : "";
    setImgSelMenu({
      kind: "ctx",
      x: Math.max(8, Math.min(e.clientX, window.innerWidth - 190)),
      y: Math.max(8, Math.min(e.clientY, window.innerHeight - 120)),
      text: txt,
    });
  };

  const commitAnnotation = useCallback(
    (a: Annotation) => {
      const prevSnap = annotationsRef.current;
      const nextU = [...undoRef.current.slice(-49), prevSnap];
      undoRef.current = nextU;
      redoRef.current = [];
      setUndoStack(nextU);
      setRedoStack([]);
      annotationsRef.current = [...prevSnap, a];
      setAnnotations(annotationsRef.current);
      redraw();
    },
    [redraw],
  );

  const undo = useCallback(() => {
    const st = undoRef.current;
    if (st.length === 0) return;
    const prev = st[st.length - 1];
    const nextU = st.slice(0, -1);
    const nextR = [...redoRef.current, annotationsRef.current];
    undoRef.current = nextU;
    redoRef.current = nextR;
    setUndoStack(nextU);
    setRedoStack(nextR);
    annotationsRef.current = prev;
    setAnnotations(prev);
    redraw();
  }, [redraw]);

  const redo = useCallback(() => {
    const st = redoRef.current;
    if (st.length === 0) return;
    const next = st[st.length - 1];
    const nextR = st.slice(0, -1);
    const nextU = [...undoRef.current, annotationsRef.current];
    undoRef.current = nextU;
    redoRef.current = nextR;
    setUndoStack(nextU);
    setRedoStack(nextR);
    annotationsRef.current = next;
    setAnnotations(next);
    redraw();
  }, [redraw]);

  const selectTool = useCallback((t: Tool) => {
    if (viewModeRef.current === "ocr") {
      setViewMode("pin");
    }
    setTool(t);
    toolRef.current = t;
    if (t !== "emoji") setEmojiPanel(false);
  }, []);

  // 键盘快捷键（输入文字时由 TextEditor 自行处理）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (textEditor) return;
      if ((e.target as HTMLElement | null)?.tagName === "TEXTAREA") {
        if (e.key === "Escape") {
          e.preventDefault();
          setViewMode("pin");
        }
        return;
      }
      const key = e.key.toLowerCase();
      if (e.key === "Escape") {
        e.preventDefault();
        if (viewModeRef.current !== "pin") {
          setViewMode("pin");
        } else if (emojiPanel) {
          setEmojiPanel(false);
        } else if (toolRef.current !== "select") {
          selectTool("select");
        } else {
          close();
        }
        return;
      }
      if ((e.ctrlKey || e.metaKey) && key === "z") {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && key === "y") {
        e.preventDefault();
        redo();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && key === "s") {
        e.preventDefault();
        void doSavePin();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && key === "c") {
        if (viewModeRef.current === "ocr") {
          // 图片文字层有选中文字：优先复制选中的片段；右侧文本框有局部选中则走原生复制；否则复制全文
          const domSel = window.getSelection();
          if (domSel && !domSel.isCollapsed && domSel.toString().trim()) {
            e.preventDefault();
            void copyImageSelection(domSel.toString());
            return;
          }
          const ae = document.activeElement as HTMLElement | null;
          if (ae && ae.tagName === "TEXTAREA") {
            const ta = ae as HTMLTextAreaElement;
            if (ta.selectionStart !== ta.selectionEnd) return;
          }
          e.preventDefault();
          void copyOcrText();
          return;
        }
        e.preventDefault();
        void doCopyPin();
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      // 矩形工具下按 Tab 切换 矩形 ↔ 多边形
      if (e.key === "Tab" && (toolRef.current === "rect" || toolRef.current === "polygon")) {
        e.preventDefault();
        selectTool(toolRef.current === "rect" ? "polygon" : "rect");
        return;
      }
      if (key === "enter") {
        e.preventDefault();
        if (viewModeRef.current === "ocr") void copyOcrText();
        else handleComplete();
        return;
      }
      const map: Record<string, Tool> = {
        v: "select",
        r: "rect",
        o: "ellipse",
        e: "emoji",
        a: "arrow",
        p: "pen",
        m: "mosaic",
        t: "text",
      };
      if (map[key]) {
        e.preventDefault();
        selectTool(map[key]);
        if (map[key] === "emoji") setEmojiPanel((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [close, copyImageSelection, copyOcrText, doSavePin, emojiPanel, handleComplete, redo, selectTool, textEditor, undo]);

  // 事件坐标 -> 逻辑标注坐标（以初始窗口宽为基准）
  const localFromEvent = (e: React.PointerEvent | React.MouseEvent): Point => {
    const vs = viewScaleRef.current || 1;
    const ir = imgRectRef.current;
    return {
      x: clamp((e.clientX - ir.x) / vs, 0, baseWRef.current),
      y: clamp((e.clientY - ir.y) / vs, 0, logicalH()),
    };
  };

  // 画布批注鼠标交互：鼠标放到已画好的元素上即可按住拖走（任何工具下均优先移动元素）
  const onCanvasPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0 || textEditor) return;
    const local = localFromEvent(e);

    const hit = topmostHitAnnotation(annotationsRef.current, local);
    if (hit) {
      e.preventDefault();
      e.stopPropagation();
      setMenuOpen(false);
      setEmojiPanel(false);
      const el = e.currentTarget;
      moveAnnRef.current = { id: hit.id, lx: local.x, ly: local.y, before: annotationsRef.current, changed: false };
      setAnnHover(true);
      el.setPointerCapture(e.pointerId);
      redraw();
      return;
    }

    e.stopPropagation();
    setMenuOpen(false);

    // 移动（select）工具下且未点到元素：拖动整个置顶窗口
    if (toolRef.current === "select") {
      void startWindowDragFrom(e.currentTarget as HTMLElement, e.screenX, e.screenY, e.pointerId);
      return;
    }

    if (emojiPanel) setEmojiPanel(false);
    if (toolRef.current === "text") {
      e.preventDefault();
      setTextEditor(local);
      return;
    }
    if (toolRef.current === "emoji") {
      commitAnnotation({
        id: nextId(),
        kind: "emoji",
        x: local.x,
        y: local.y,
        emoji,
        size: fontSize * 1.4,
      });
      return;
    }
    const kind: Draft["kind"] =
      toolRef.current === "rect"
        ? "rect"
        : toolRef.current === "polygon"
          ? "polygon"
          : toolRef.current === "ellipse"
            ? "ellipse"
            : toolRef.current === "arrow"
              ? "arrow"
              : toolRef.current === "mosaic"
                ? "mosaic"
                : "pen";
    clearPenTimer();
    shiftHeldRef.current = e.shiftKey;
    drawActiveRef.current = true;
    e.currentTarget.setPointerCapture(e.pointerId);
    const d: Draft = { kind, start: local, end: local, pts: [local], sides: polySidesRef.current };
    draftRef.current = d;
    setDraft(d);
    redraw();
  };

  const onCanvasPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const m = moveAnnRef.current;
    if (m) {
      e.stopPropagation();
      const local = localFromEvent(e);
      const dx = local.x - m.lx;
      const dy = local.y - m.ly;
      m.lx = local.x;
      m.ly = local.y;
      if (dx !== 0 || dy !== 0) {
        m.changed = true;
        annotationsRef.current = annotationsRef.current.map((a) =>
          a.id === m.id ? moveAnnotation(a, dx, dy) : a,
        );
        setAnnotations(annotationsRef.current);
        redraw();
      }
      return;
    }

    if (!drawActiveRef.current && toolRef.current !== "select" && !textEditor) {
      const hit = topmostHitAnnotation(annotationsRef.current, localFromEvent(e));
      setAnnHover(!!hit);
    }

    if (!drawActiveRef.current || !draftRef.current) return;
    e.stopPropagation();
    const local = localFromEvent(e);
    const d = draftRef.current;
    shiftHeldRef.current = e.shiftKey;
    d.end =
      (d.kind === "rect" || d.kind === "ellipse" || d.kind === "polygon") && e.shiftKey
        ? circleDraftEnd(d.start, local, baseWRef.current, logicalH())
        : local;
    if (d.kind === "pen") {
      if (!e.shiftKey) {
        clearPenTimer();
        d.snap = null;
      }
      const lastPt = d.pts[d.pts.length - 1];
      if (!lastPt || Math.hypot(local.x - lastPt.x, local.y - lastPt.y) >= 2) {
        d.pts.push(local);
        if (d.snap) d.snap = null;
        if (e.shiftKey) schedulePenSnap();
      }
    } else if (d.kind === "mosaic") {
      const lastPt = d.pts[d.pts.length - 1];
      if (!lastPt || Math.hypot(local.x - lastPt.x, local.y - lastPt.y) >= 2) {
        d.pts.push(local);
      }
    }
    redraw();
  };

  const onCanvasPointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (moveAnnRef.current) {
      e.stopPropagation();
      const m = moveAnnRef.current;
      moveAnnRef.current = null;
      // 真正移动过才记一步撤销，避免单击产生空步骤
      if (m.changed) {
        const nextU = [...undoRef.current.slice(-49), m.before];
        undoRef.current = nextU;
        redoRef.current = [];
        setUndoStack(nextU);
        setRedoStack([]);
      }
      if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
      redraw();
      return;
    }
    if (!drawActiveRef.current) return;
    e.stopPropagation();
    clearPenTimer();
    shiftHeldRef.current = e.shiftKey;
    drawActiveRef.current = false;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    const d = draftRef.current;
    draftRef.current = null;
    setDraft(null);
    if (!d) return;
    const relLocal = localFromEvent(e);
    d.end = relLocal;
    if (d.kind === "pen" || d.kind === "mosaic") {
      if (d.kind === "pen" && d.snap) {
        commitAnnotation({ ...d.snap, id: nextId(), color, width: lineWidth });
      } else if (d.kind === "pen") {
        const lastPt = d.pts[d.pts.length - 1];
        if (!lastPt || Math.hypot(relLocal.x - lastPt.x, relLocal.y - lastPt.y) >= 2) d.pts.push(relLocal);
        if (d.pts.length >= 1) commitAnnotation({ id: nextId(), kind: "pen", pts: d.pts, color, width: lineWidth });
      } else {
        const r = rectFromDrag(d.start.x, d.start.y, d.end.x, d.end.y);
        if (r.w >= 4 && r.h >= 4) commitAnnotation({ id: nextId(), kind: "mosaic", rect: r, block: blockSize });
      }
    } else if (d.kind === "arrow") {
      if (Math.hypot(d.end.x - d.start.x, d.end.y - d.start.y) >= 6) {
        commitAnnotation({ id: nextId(), kind: "arrow", start: d.start, end: relLocal, color, width: lineWidth });
      }
    } else {
      if ((d.kind === "rect" || d.kind === "ellipse" || d.kind === "polygon") && e.shiftKey) {
        d.end = circleDraftEnd(d.start, relLocal, baseWRef.current, logicalH());
      }
      const r = rectFromDrag(d.start.x, d.start.y, d.end.x, d.end.y);
      if (r.w >= 3 && r.h >= 3) {
        if (d.kind === "rect") commitAnnotation({ id: nextId(), kind: "rect", rect: r, color, width: lineWidth });
        else if (d.kind === "polygon") {
          commitAnnotation({
            id: nextId(),
            kind: "polygon",
            pts: polygonVertices(r, d.sides ?? polySidesRef.current),
            closed: true,
            color,
            width: lineWidth,
          });
        } else commitAnnotation({ id: nextId(), kind: "ellipse", rect: r, color, width: lineWidth });
      }
    }
    redraw();
  };

  // 无边框窗口拖动（在 select / 移动 工具下且未点到批注元素时，按住图片拖动窗口）
  const startWindowDragFrom = async (el: HTMLElement, screenX: number, screenY: number, pid: number) => {
    const pos = await win.outerPosition().catch(() => null);
    if (!pos) return;
    dragging.current = true;
    lastPos.current = { sx: screenX, sy: screenY, wx: pos.x, wy: pos.y };
    try {
      if (!el.hasPointerCapture(pid)) el.setPointerCapture(pid);
    } catch {
      /* 指针已松开忽略 */
    }
  };

  const onRootPointerDown = (e: React.PointerEvent) => {
    if (e.button === 0 && imgSelMenu) setImgSelMenu(null);
    if (viewModeRef.current === "ocr") return;
    if (e.button !== 0 || tool !== "select") return;
    setMenuOpen(false);
    void startWindowDragFrom(e.currentTarget as HTMLElement, e.screenX, e.screenY, e.pointerId);
  };

  const onRootPointerMove = (e: React.PointerEvent) => {
    if (!dragging.current || !lastPos.current) return;
    const dx = e.screenX - lastPos.current.sx;
    const dy = e.screenY - lastPos.current.sy;
    const sf = window.devicePixelRatio || 1;
    invoke("pin_set_position", {
      label,
      x: Math.round(lastPos.current.wx + dx * sf),
      y: Math.round(lastPos.current.wy + dy * sf),
    }).catch(() => {});
  };

  const onRootPointerUp = (e: React.PointerEvent) => {
    dragging.current = false;
    const el = e.currentTarget as HTMLElement;
    if (el.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId);
  };

  // 等比例缩放窗口
  const flushResize = useCallback(async () => {
    if (applyBusy.current) return;
    const job = latestSize.current;
    if (!job) return;
    applyBusy.current = true;
    latestSize.current = null;
    try {
      await win.setSize(new PhysicalSize(job.nw, job.nh));
      await win.setPosition(new PhysicalPosition(job.nx, job.ny));
    } catch {
      /* 关闭过程中忽略 */
    } finally {
      applyBusy.current = false;
      if (latestSize.current) void flushResize();
    }
  }, [win]);

  const startResize = (dir: ResizeDir) => async (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    setMenuOpen(false);
    const el = e.currentTarget;
    const pid = e.pointerId;
    el.setPointerCapture(pid);
    const sx = e.screenX;
    const sy = e.screenY;
    resizing.current = { pointerId: pid, dir, sx, sy, startW: 0, startH: 0, wx: 0, wy: 0, ready: false };
    const [sz, pos] = await Promise.all([win.innerSize(), win.outerPosition()]).catch(() => [null, null]);
    if (!sz || !pos || resizing.current?.pointerId !== pid) return;
    const dpr = window.devicePixelRatio || 1;
    const chromeW = Math.round(2 * OUTER_PAD * dpr);
    const chromeH = Math.round((2 * OUTER_PAD + stripHRef.current) * dpr);
    resizing.current = {
      pointerId: pid,
      dir,
      sx,
      sy,
      startW: Math.max(1, sz.width - chromeW),
      startH: Math.max(1, sz.height - chromeH),
      wx: pos.x,
      wy: pos.y,
      ready: true,
    };
  };

  const moveResize = (e: React.PointerEvent<HTMLDivElement>) => {
    const r = resizing.current;
    if (!r || !r.ready || r.pointerId !== e.pointerId) return;
    e.stopPropagation();
    const dpr = window.devicePixelRatio || 1;
    const dx = (e.screenX - r.sx) * dpr;
    const dy = (e.screenY - r.sy) * dpr;
    const ratio = aspectRef.current > 0 ? aspectRef.current : r.startW / Math.max(1, r.startH);
    const minW = Math.round(160 * dpr);
    const minH = Math.max(1, Math.round(minW / ratio));
    let nw = r.startW;
    let nh = r.startH;

    if (r.dir === "e" || r.dir === "w") {
      nw = r.dir === "e" ? r.startW + dx : r.startW - dx;
      nh = Math.round(nw / ratio);
    } else if (r.dir === "n" || r.dir === "s") {
      nh = r.dir === "s" ? r.startH + dy : r.startH - dy;
      nw = Math.round(nh * ratio);
    } else {
      nw = r.dir.endsWith("e") ? r.startW + dx : r.startW - dx;
      nh = Math.round(nw / ratio);
    }

    if (nw < minW || nh < minH) {
      nw = Math.max(nw, minW);
      nh = Math.round(nw / ratio);
      if (nh < minH) {
        nh = minH;
        nw = Math.round(nh * ratio);
      }
    }

    // nw/nh 为白底卡片物理尺寸；加回透明边与外置工具条带得到原生窗口尺寸
    const chromeW = Math.round(2 * OUTER_PAD * dpr);
    const chromeH = Math.round((2 * OUTER_PAD + stripHRef.current) * dpr);
    const startWinW = r.startW + chromeW;
    const startWinH = r.startH + chromeH;
    const winW = nw + chromeW;
    const winH = nh + chromeH;

    const anchorRight = r.wx + startWinW;
    const anchorBottom = r.wy + startWinH;
    const nx = r.dir.includes("w") ? anchorRight - winW : r.dir.includes("e") ? r.wx : r.wx + Math.round((startWinW - winW) / 2);
    const ny = r.dir.includes("n") ? anchorBottom - winH : r.dir.includes("s") ? r.wy : r.wy + Math.round((startWinH - winH) / 2);

    latestSize.current = { nw: winW, nh: winH, nx, ny };
    void flushResize();
  };

  const endResize = (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    const el = e.currentTarget;
    if (el.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId);
    resizing.current = null;
  };

  const winRect: Rect = { x: 0, y: 0, w: winCss.w, h: winCss.h };

  return (
    <div
      className="pin-root"
      data-tool={tool}
      style={{ cursor: tool === "select" ? "move" : "crosshair" }}
      onContextMenu={(e) => {
        if (viewMode === "ocr") return; // 提取文字视图允许原生右键复制菜单
        e.preventDefault();
        setMenuOpen((v) => !v);
      }}
      onDoubleClick={() => {
        if (tool === "select" && viewMode === "pin") close();
      }}
      onPointerDown={onRootPointerDown}
      onPointerMove={onRootPointerMove}
      onPointerUp={onRootPointerUp}
      title={
        tool === "select"
          ? "拖拽移动窗口 · 拖动边缘/四角等比缩放 · 底部功能条标注 · 双击或 Esc 关闭"
          : "在图片上绘制标注；按 V 或点「移动」切回移动窗口模式；Esc 退出当前工具"
      }
    >
      {/* 白底卡片底框（2px 黑色外框、无手柄圆点；图片、批注与提取文字视图均位于黑框内框中） */}
      <div
        className="pin-card"
        style={{ left: cardRect.x, top: cardRect.y, width: cardRect.w, height: cardRect.h }}
      />

      {viewMode === "ocr" ? (
        <div
          style={{
            position: "absolute",
            left: imgRect.x,
            top: imgRect.y,
            width: imgRect.w,
            height: imgRect.h,
            background: "#ffffff",
            zIndex: 5,
            overflow: "hidden",
          }}
        >
          {src && (
            <img
              src={src}
              draggable={false}
              alt="原图预览"
              onPointerDown={(e) => e.stopPropagation()}
              style={{ width: "100%", height: "100%", display: "block", objectFit: "contain" }}
            />
          )}
          {ocrGeoReady && ocrLines.length > 0 && (
            <div
              className="pin-ocr-layer"
              onPointerDown={(e) => e.stopPropagation()}
              onMouseUp={(e) => {
                if (e.button === 0) updateImgSelBubble();
              }}
              onContextMenu={onOcrLayerContextMenu}
            >
              {ocrLines.map((l, idx) => {
                if (!l.box || l.box.w <= 0 || l.box.h <= 0 || !l.text.trim()) return null;
                const boxDispW = (l.box.w / bmpW) * imgRect.w;
                const boxDispH = (l.box.h / bmpH) * imgRect.h;
                return (
                  <span
                    key={idx}
                    ref={(el) => {
                      if (el) ocrSpanRefs.current.set(idx, el);
                      else ocrSpanRefs.current.delete(idx);
                    }}
                    className="pin-ocr-line"
                    data-target-w={boxDispW}
                    style={{
                      left: `${(l.box.x / bmpW) * 100}%`,
                      top: `${(l.box.y / bmpH) * 100}%`,
                      width: `${(l.box.w / bmpW) * 100}%`,
                      height: `${(l.box.h / bmpH) * 100}%`,
                      fontSize: Math.max(6, boxDispH * 0.92),
                      lineHeight: `${boxDispH}px`,
                    }}
                  >
                    {l.text}
                  </span>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        <>
          {src ? (
            <img
              className="pin-img"
              src={src}
              draggable={false}
              alt="置顶截图"
              style={{ inset: "auto", left: imgRect.x, top: imgRect.y, width: imgRect.w, height: imgRect.h, objectFit: "contain" }}
            />
          ) : (
            <div className="pin-loading">加载中…</div>
          )}

          <canvas
            ref={canvasRef}
            className="pin-ann-canvas"
            style={{ pointerEvents: "auto", cursor: annHover || moveAnnRef.current ? "move" : tool === "select" ? "move" : "crosshair" }}
            onPointerDown={onCanvasPointerDown}
            onPointerMove={onCanvasPointerMove}
            onPointerUp={onCanvasPointerUp}
            onPointerCancel={onCanvasPointerUp}
            onDoubleClick={(e) => e.stopPropagation()}
          />
        </>
      )}

      {viewMode === "ocr" && ocrHintOn && (
        <div
          onPointerDown={(e) => { e.stopPropagation(); e.preventDefault(); }}
          style={{
            position: "fixed",
            left: cardRect.x + cardRect.w / 2,
            top: cardRect.y + 10,
            transform: "translateX(-50%)",
            maxWidth: Math.max(200, cardRect.w - 96),
            display: "flex",
            alignItems: "center",
            gap: 10,
            padding: "5px 8px 5px 13px",
            borderRadius: 16,
            background: "#e5484d",
            color: "#ffffff",
            fontSize: 12,
            fontFamily: '"Microsoft YaHei", "Segoe UI", system-ui, sans-serif',
            boxShadow: "0 3px 12px rgba(229,72,77,0.32)",
            zIndex: 100,
            userSelect: "none",
            whiteSpace: "nowrap",
          }}
        >
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", color: "#ffffff", fontWeight: 500 }}>
            {ocrLoading
              ? "正在识别图片文字…"
              : ocrError
                ? `识别失败：${ocrError}`
                : "可直接在图片上框选文字，按 Ctrl+C 复制"}
          </span>
          {!ocrLoading && !ocrError && ocrText.trim() && (
            <button
              type="button"
              onClick={() => void copyOcrText()}
              style={{
                border: "none",
                borderRadius: 10,
                padding: "2px 9px",
                background: "#ffffff",
                color: ocrCopied ? "#07c160" : "#e5484d",
                fontSize: 11,
                fontWeight: 500,
                cursor: "pointer",
                flexShrink: 0,
              }}
            >
              {ocrCopied ? "✓ 已复制" : "复制全文"}
            </button>
          )}
          <button
            type="button"
            title="关闭提示"
            onClick={() => setOcrHintOn(false)}
            style={{
              border: "none",
              background: "transparent",
              color: "rgba(255,255,255,0.75)",
              fontSize: 14,
              lineHeight: 1,
              cursor: "pointer",
              padding: "1px 3px",
              flexShrink: 0,
            }}
          >
            ×
          </button>
        </div>
      )}

      {imgSelMenu && viewMode === "ocr" && (
        <div
          onPointerDown={(e) => { e.stopPropagation(); e.preventDefault(); }}
          onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); }}
          style={{
            position: "fixed",
            left: imgSelMenu.kind === "bubble" ? imgSelMenu.x : imgSelMenu.x,
            top: imgSelMenu.y,
            transform: imgSelMenu.kind === "bubble" ? "translateX(-50%)" : "none",
            zIndex: 120,
            background: "#ffffff",
            border: "1px solid #d8dbe2",
            borderRadius: 8,
            boxShadow: "0 6px 20px rgba(0,0,0,0.16)",
            padding: imgSelMenu.kind === "bubble" ? 0 : 4,
            fontFamily: '"Microsoft YaHei", "Segoe UI", system-ui, sans-serif',
            userSelect: "none",
          }}
        >
          {imgSelMenu.kind === "bubble" ? (
            <button
              type="button"
              onClick={() => void copyImageSelection(imgSelMenu.text)}
              style={{
                display: "block",
                border: "none",
                borderRadius: 7,
                padding: "6px 14px",
                background: imgSelCopied ? "#07c160" : "#0a84ff",
                color: "#ffffff",
                fontSize: 12,
                fontWeight: 500,
                cursor: "pointer",
                whiteSpace: "nowrap",
              }}
            >
              {imgSelCopied ? "✓ 已复制" : `复制选中文字 (${imgSelMenu.text.trim().length})`}
            </button>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", minWidth: 176 }}>
              <button
                type="button"
                disabled={!imgSelMenu.text.trim()}
                onClick={() => void copyImageSelection(imgSelMenu.text)}
                style={{
                  border: "none",
                  background: "transparent",
                  textAlign: "left",
                  padding: "7px 12px",
                  borderRadius: 5,
                  fontSize: 13,
                  color: imgSelMenu.text.trim() ? "#26292e" : "#b8bcc4",
                  cursor: imgSelMenu.text.trim() ? "pointer" : "default",
                }}
              >
                复制选中文字 (Ctrl+C)
              </button>
              <button
                type="button"
                disabled={!ocrText.trim()}
                onClick={() => { setImgSelMenu(null); void copyOcrText(); }}
                style={{
                  border: "none",
                  background: "transparent",
                  textAlign: "left",
                  padding: "7px 12px",
                  borderRadius: 5,
                  fontSize: 13,
                  color: ocrText.trim() ? "#26292e" : "#b8bcc4",
                  cursor: ocrText.trim() ? "pointer" : "default",
                }}
              >
                复制全文
              </button>
            </div>
          )}
        </div>
      )}

      <button
        type="button"
        className="pin-close-btn"
        style={{ top: cardRect.y + 8, right: OUTER_PAD + 8 }}
        title="关闭置顶 (Esc)"
        aria-label="关闭置顶"
        onPointerDown={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          close();
        }}
      >
        <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
          <path d="M2.5 2.5l9 9M11.5 2.5l-9 9" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
        </svg>
      </button>

      {RESIZE_DIRS.map((d) => {
        let st: React.CSSProperties;
        if (d === "n") st = { left: cardRect.x, top: cardRect.y - 6, width: cardRect.w, height: 12, cursor: "ns-resize" };
        else if (d === "s") st = { left: cardRect.x, top: cardRect.y + cardRect.h - 6, width: cardRect.w, height: 12, cursor: "ns-resize" };
        else if (d === "w") st = { left: cardRect.x - 6, top: cardRect.y, width: 12, height: cardRect.h, cursor: "ew-resize" };
        else if (d === "e") st = { left: cardRect.x + cardRect.w - 6, top: cardRect.y, width: 12, height: cardRect.h, cursor: "ew-resize" };
        else {
          const cx = d.includes("w") ? cardRect.x : cardRect.x + cardRect.w;
          const cy = d.includes("n") ? cardRect.y : cardRect.y + cardRect.h;
          st = {
            left: cx - 8,
            top: cy - 8,
            width: 16,
            height: 16,
            cursor: d === "nw" || d === "se" ? "nwse-resize" : "nesw-resize",
            zIndex: 32,
          };
        }
        return (
          <div
            key={d}
            className={`pin-rs pin-rs-${d}`}
            style={st}
            onPointerDown={startResize(d)}
            onPointerMove={moveResize}
            onPointerUp={endResize}
            onPointerCancel={endResize}
            onDoubleClick={(e) => e.stopPropagation()}
          />
        );
      })}

      {src && (
        <Toolbar
          rect={winRect}
          tool={tool}
          color={color}
          lineWidth={lineWidth}
          fontSize={fontSize}
          blockSize={blockSize}
          canUndo={undoStack.length > 0}
          canRedo={redoStack.length > 0}
          onTool={selectTool}
          onColor={setColor}
          onLineWidth={setLineWidth}
          onFontSize={setFontSize}
          onBlockSize={setBlockSize}
          onUndo={undo}
          onRedo={redo}
          onSave={doSavePin}
          onPin={() => setNotice({ text: "当前窗口已置顶在桌面", kind: "info" })}
          onClose={close}
          onComplete={handleComplete}
          onTranslate={doTranslate}
          onOcr={doOcr}
          translateDisabled={translateDisabled}
          translateActive={viewMode === "translate"}
          ocrActive={viewMode === "ocr"}
          completeTitle={textCopied ? "完成（已复制文本：保留剪贴板中的文本并关闭窗口，不覆盖为图片）" : undefined}
          onScroll={() => {}}
          onEmojiPanel={() => setEmojiPanel((v) => !v)}
          allowScroll={false}
          anchor={null}
          polySides={polySides}
          onPolySides={setPolySides}
          pinMode
        />
      )}

      {emojiPanel && src && (
        <EmojiPanel
          rect={winRect}
          onPick={(em) => {
            setEmoji(em);
            setEmojiPanel(false);
            selectTool("emoji");
          }}
        />
      )}

      {textEditor && src && (
        <TextEditor
          rect={{ x: 0, y: 0, w: winCss.w, h: winCss.h }}
          local={{
            x: Math.min(imgRect.x + textEditor.x * viewScaleRef.current, Math.max(0, winCss.w - 190)),
            y: Math.min(imgRect.y + textEditor.y * viewScaleRef.current, Math.max(0, cardRect.y + cardRect.h - 60)),
          }}
          color={color}
          fontSize={fontSize * viewScaleRef.current}
          onCommit={(text) => {
            if (text.trim()) {
              commitAnnotation({
                id: nextId(),
                kind: "text",
                x: textEditor.x,
                y: textEditor.y,
                text,
                color,
                size: fontSize,
              });
            }
            setTextEditor(null);
          }}
          onCancel={() => setTextEditor(null)}
        />
      )}

      {menuOpen && (
        <div className="pin-menu" onMouseLeave={() => setMenuOpen(false)} onPointerDown={(e) => e.stopPropagation()}>
          <button onClick={() => { setMenuOpen(false); void doSavePin(); }}>保存标注图片（Ctrl+S）</button>
          <button onClick={() => { setMenuOpen(false); void doCopyPin(); }}>复制到剪贴板（Ctrl+C）</button>
          <button onClick={() => { setMenuOpen(false); close(); }}>关闭（Esc）</button>
        </div>
      )}

      {notice && <Notice notice={notice} />}
    </div>
  );
}

/** 按比例缩放批注几何量（线宽、字号、马赛克块大小一并缩放），用于原图分辨率导出。 */
function scaleAnn(a: Annotation, k: number): Annotation {
  switch (a.kind) {
    case "rect":
    case "ellipse":
      return {
        ...a,
        rect: { x: a.rect.x * k, y: a.rect.y * k, w: a.rect.w * k, h: a.rect.h * k },
        width: a.width * k,
      };
    case "pen":
    case "polygon":
      return { ...a, pts: a.pts.map((p) => ({ x: p.x * k, y: p.y * k })), width: a.width * k };
    case "arrow":
      return { ...a, start: { x: a.start.x * k, y: a.start.y * k }, end: { x: a.end.x * k, y: a.end.y * k }, width: a.width * k };
    case "text":
      return { ...a, x: a.x * k, y: a.y * k, size: a.size * k };
    case "emoji":
      return { ...a, x: a.x * k, y: a.y * k, size: a.size * k };
    case "mosaic":
      return { ...a, rect: { x: a.rect.x * k, y: a.rect.y * k, w: a.rect.w * k, h: a.rect.h * k }, block: a.block * k };
  }
}

/** 正圆约束：返回相对起点等距的对角终点（四象限方向保持），且整体落在选框内不被裁切。 */
function circleDraftEnd(start: Point, target: Point, selW: number, selH: number): Point {
  const dx = target.x - start.x;
  const dy = target.y - start.y;
  const maxX = dx >= 0 ? Math.max(0, selW - start.x) : Math.max(0, start.x);
  const maxY = dy >= 0 ? Math.max(0, selH - start.y) : Math.max(0, start.y);
  const m = Math.min(Math.max(Math.abs(dx), Math.abs(dy)), maxX, maxY);
  const sx = dx >= 0 ? 1 : -1;
  const sy = dy >= 0 ? 1 : -1;
  return { x: start.x + sx * m, y: start.y + sy * m };
}

/** 在原图对应行位置绘制译文气泡（自动换行、字号自适应高度），屏幕预览与原图导出共用同一绘制逻辑。 */
function drawTransOverlay(g: CanvasRenderingContext2D, items: TransItem[], k: number): void {
  g.save();
  for (const it of items) {
    const x = it.x * k;
    const y = it.y * k;
    const w = it.w * k;
    let h = it.h * k;
    if (w < 4 || h < 4) continue;
    const minFont = 9 * Math.max(1, k * 0.5);
    let fs = Math.max(minFont, Math.min(h * 0.74, w * 0.6));
    const makeLines = (size: number): string[] => {
      g.font = `600 ${size}px "Microsoft YaHei", "Segoe UI", sans-serif`;
      const out: string[] = [];
      let cur = "";
      for (const ch of it.dst) {
        const test = cur + ch;
        if (cur && g.measureText(test).width > w - 6) {
          out.push(cur);
          cur = ch;
        } else {
          cur = test;
        }
      }
      if (cur) out.push(cur);
      return out;
    };
    let lines = makeLines(fs);
    // 若换行后行数过多超出气泡高度 1.6 倍，缩小字号重排到能放下
    for (let tries = 0; tries < 8 && fs > minFont; tries++) {
      if (lines.length * fs * 1.22 <= h * 1.6) break;
      fs = Math.max(minFont, fs * 0.86);
      lines = makeLines(fs);
    }
    h = Math.max(h, Math.min(lines.length * fs * 1.22 + 4, h * 1.6));
    g.fillStyle = it.bg;
    g.beginPath();
    g.roundRect(x - 2, y, w + 4, h, Math.min(5, 4 * k));
    g.fill();
    g.fillStyle = it.fg;
    g.font = `600 ${fs}px "Microsoft YaHei", "Segoe UI", sans-serif`;
    g.textBaseline = "top";
    const lineH = fs * 1.22;
    const totalH = lines.length * lineH;
    const startY = y + Math.max(2, (h - totalH) / 2);
    for (let i = 0; i < lines.length; i++) {
      g.fillText(lines[i], x + 2, startY + i * lineH, Math.max(4, w - 2));
    }
  }
  g.restore();
}

/** 马赛克拖拽提示框（白衬边 + 橙色虚线框 + 尺寸标签），仅屏幕预览不导出。 */
function drawMosaicFrame(g: CanvasRenderingContext2D, r: Rect, label?: string): void {
  if (r.w < 2 || r.h < 2) return;
  g.save();
  g.lineJoin = "miter";
  g.setLineDash([]);
  g.strokeStyle = "rgba(255,255,255,0.92)";
  g.lineWidth = 3;
  g.strokeRect(r.x + 0.5, r.y + 0.5, r.w, r.h);
  g.strokeStyle = "#ff9500";
  g.lineWidth = 1.5;
  g.setLineDash([6, 4]);
  g.strokeRect(r.x + 0.5, r.y + 0.5, r.w, r.h);
  g.setLineDash([]);

  if (label && r.w >= 56 && r.h >= 28) {
    g.font = '11px "Segoe UI", "Microsoft YaHei", sans-serif';
    const tw = g.measureText(label).width;
    const bw = Math.ceil(tw) + 12;
    const bh = 19;
    const lx = r.x + 5;
    const ly = r.y + 5;
    g.fillStyle = "rgba(20, 22, 28, 0.86)";
    g.beginPath();
    g.roundRect(lx, ly, bw, bh, 4);
    g.fill();
    g.strokeStyle = "rgba(255, 149, 0, 0.75)";
    g.lineWidth = 1;
    g.stroke();
    g.fillStyle = "#ffffff";
    g.textBaseline = "middle";
    g.fillText(label, lx + 6, ly + bh / 2 + 0.5);
  }
  g.restore();
}
