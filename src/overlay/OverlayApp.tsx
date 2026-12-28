import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  buildBitmapFromRgba,
  canvasToPngBytes,
  canvasToRgbaPayload,
  clamp,
  savePngBinary,
  type CaptureInfo,
  type WinBox,
} from "../shared/ipc";
import {
  cursorForHandle,
  emptyRect,
  handlePoints,
  hitTest,
  moveRect,
  rectFromDrag,
  rectValid,
  resizeFromHandle,
  type Handle,
  type Rect,
} from "../shared/selection";
import {
  drawAnnotation,
  cropSourceFromBitmap,
  moveAnnotation,
  nextId,
  topmostHitAnnotation,
  type Annotation,
  type Point,
  type Tool,
} from "../shared/annotation";
import { polygonVertices, recognizePenShape, recognizedToAnnotation } from "../shared/shapeSnap";
import { formatHotkey } from "../shared/hotkey";
import { Toolbar } from "./components/Toolbar";
import { EmojiPanel } from "./components/EmojiPanel";
import { TextEditor } from "./components/TextEditor";
import { Notice } from "./components/Notice";

type Mode = "idle" | "new" | "move" | "resize" | "draw" | "auto" | "moveAnn";

interface Draft {
  kind: "rect" | "polygon" | "ellipse" | "arrow" | "pen" | "mosaic";
  start: Point;
  end: Point;
  pts: Point[];
  /** 多边形边数 */
  sides?: number;
  /** 画笔按住 Shift 停顿识别出的标准图形（预览与松手提交共用） */
  snap?: Extract<Annotation, { kind: "rect" | "ellipse" | "pen" | "polygon" }> | null;
}

export default function OverlayApp() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const bitmapRef = useRef<ImageBitmap | null>(null);
  const infoRef = useRef<CaptureInfo | null>(null);
  const winBoxesRef = useRef<WinBox[]>([]);

  const [ready, setReady] = useState(false);
  const [hotkey] = useState(formatHotkey("Ctrl+Shift+A"));
  const [rect, setRect] = useState<Rect>(emptyRect());
  const [tool, setTool] = useState<Tool>("select");
  const [color, setColor] = useState("#fa5151");
  const [lineWidth, setLineWidth] = useState(4);
  const [fontSize, setFontSize] = useState(20);
  const [blockSize, setBlockSize] = useState(10);
  const [emoji, setEmoji] = useState("😀");
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  // 快照式撤销/重做栈：新增批注与「移动批注位置」都会作为一步记录（纯引用数组，元素不可变所以开销极小）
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
  // 框选/点击确认选区时的鼠标位置：功能条就近围绕该点弹出
  const [toolbarAnchor, setToolbarAnchor] = useState<{ x: number; y: number } | null>(null);
  // 仅在左键确认选区或手动框选完成后显示功能条；悬停识别阶段只画识别框不弹条（防闪烁）。
  const [barVisible, setBarVisible] = useState(false);

  // 多边形边数（矩形按 Tab 切换为 多边形 后生效）
  const [polySides, setPolySides] = useState(5);
  const polySidesRef = useRef(5);
  polySidesRef.current = polySides;
  // 画笔按住 Shift 停顿识别计时器与 Shift 实时按下状态
  const penTimerRef = useRef<number | null>(null);
  const shiftHeldRef = useRef(false);
  const clearPenTimer = useCallback(() => {
    if (penTimerRef.current !== null) {
      window.clearTimeout(penTimerRef.current);
      penTimerRef.current = null;
    }
  }, []);
  useEffect(() => {
    if (!notice) return;
    const auto = notice.kind === "info" && !notice.text.includes("已抓") && !notice.text.includes("手动模式");
    if (!auto) return;
    const t = window.setTimeout(() => setNotice(null), 6000);
    return () => window.clearTimeout(t);
  }, [notice]);
  const [busy, setBusy] = useState(false);
  // 微信式滚动截屏：覆盖窗透明穿透 + 实时后台拼接；完成后展示长图预览
  const [scrollActive, setScrollActive] = useState(false);
  const scrollActiveRef = useRef(false);
  const scrollFinishingRef = useRef(false);
  const finishScrollRef = useRef<() => void>(() => {});
  const clearScrollState = useCallback(() => {
    scrollActiveRef.current = false;
    scrollFinishingRef.current = false;
    setScrollActive(false);
  }, []);
  const [cursor, setCursor] = useState("crosshair");
  const [allowScroll, setAllowScroll] = useState(true);

  // 高频交互状态放 ref，避免每次 mousemove 触发整棵组件树重渲染
  const modeRef = useRef<Mode>("idle");
  const rectRef = useRef<Rect>(rect);
  const toolRef = useRef<Tool>(tool);
  const annotationsRef = useRef<Annotation[]>(annotations);
  const draftRef = useRef<Draft | null>(null);
  // 批注拖动移动（相对选区左上角的逻辑坐标）：鼠标悬停到已画好的元素上即可按住拖走
  const moveAnnRef = useRef<{ id: string; lx: number; ly: number; before: Annotation[]; changed: boolean } | null>(null);
  const [annCursorMove, setAnnCursorMove] = useState(false);
  const autoRef = useRef(true);
  const hoverKeyRef = useRef("");
  const activeHandleRef = useRef<Handle | null>(null);
  const startRef = useRef<{ x: number; y: number; rect: Rect }>({ x: 0, y: 0, rect: emptyRect() });
  const canvasWRef = useRef(0);
  const canvasHRef = useRef(0);
  const scaleRef = useRef(1);
  const dprRef = useRef(1);
  const closingRef = useRef(false);
  // 每次打开/关闭都会递增，阻止上一轮异步任务回写到新一轮截图。
  const loadGenRef = useRef(0);
  // 同步重入闸：busy 是 state，同一帧连点/双击来不及重渲染就会穿透，导致重复复制/重复弹保存框；
  // 用 ref 做同步防抖，不改变任何视觉与交互状态。
  const completeLockRef = useRef(false);

  // -------------------------------------------------------------------------
  // 尺寸与坐标换算
  // -------------------------------------------------------------------------
  const fitCanvas = useCallback(() => {
    const c = canvasRef.current;
    if (!c) return;
    const cw = window.innerWidth;
    const ch = window.innerHeight;
    const dpr = window.devicePixelRatio || 1;
    canvasWRef.current = cw;
    canvasHRef.current = ch;
    dprRef.current = dpr;
    c.width = Math.round(cw * dpr);
    c.height = Math.round(ch * dpr);
    c.style.width = `${cw}px`;
    c.style.height = `${ch}px`;
    if (bitmapRef.current) {
      scaleRef.current = bitmapRef.current.width / Math.max(1, cw);
    }
  }, []);

  const cssToPhys = useCallback((r: Rect) => {
    const s = scaleRef.current;
    const info = infoRef.current;
    if (!info) return { x: 0, y: 0, w: 1, h: 1 };
    return {
      x: Math.round(info.origin_x + r.x * s),
      y: Math.round(info.origin_y + r.y * s),
      w: Math.max(1, Math.round(r.w * s)),
      h: Math.max(1, Math.round(r.h * s)),
    };
  }, []);

  // -------------------------------------------------------------------------
  // 渲染
  // -------------------------------------------------------------------------
  const render = useCallback(() => {
    const c = canvasRef.current;
    const g = c?.getContext("2d");
    if (!c || !g) return;
    const dpr = dprRef.current;
    const cw = canvasWRef.current;
    const ch = canvasHRef.current;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, cw, ch);
    // 滚动截屏会话中：选框内部保持 100% 透明（实测与底层网页像素差为 0），
    // 外部压暗遮罩与蓝色边框全部画在选区外侧，实时网页和原功能条同时可见且抓帧零污染。
    if (scrollActiveRef.current) {
      const r = rectRef.current;
      if (rectValid(r)) {
        g.save();
        g.fillStyle = "rgba(0, 0, 0, 0.35)";
        g.beginPath();
        g.rect(0, 0, cw, ch);
        g.rect(r.x, r.y, r.w, r.h);
        g.fill("evenodd");
        g.restore();
        g.fillStyle = "#0a84ff";
        // 四条 3px 蓝边均位于选区外 >=3px 处，绝不触碰选框内部像素
        g.fillRect(r.x - 6, r.y - 6, r.w + 12, 3);
        g.fillRect(r.x - 6, r.y + r.h + 3, r.w + 12, 3);
        g.fillRect(r.x - 6, r.y - 6, 3, r.h + 12);
        g.fillRect(r.x + r.w + 3, r.y - 6, 3, r.h + 12);
      }
      return;
    }
    const bmp = bitmapRef.current;
    if (bmp) {
      g.drawImage(bmp, 0, 0, cw, ch);
    }
    const r = rectRef.current;
    const hasSel = rectValid(r);

    if (hasSel) {
      // 选区外变暗（evenodd 挖洞）
      g.save();
      g.fillStyle = "rgba(0,0,0,0.5)";
      g.beginPath();
      g.rect(0, 0, cw, ch);
      g.rect(r.x, r.y, r.w, r.h);
      g.fill("evenodd");
      g.restore();

      // 标注裁剪在选区内
      g.save();
      g.beginPath();
      g.rect(r.x, r.y, r.w, r.h);
      g.clip();
      g.translate(r.x, r.y);
      const mosaicSource = (er: Rect) =>
        bmp ? cropSourceFromBitmap(bmp, scaleRef.current, { x: r.x + er.x, y: r.y + er.y, w: er.w, h: er.h }) : null;
      for (const a of annotationsRef.current) {
        drawAnnotation(g, a, 1, mosaicSource);
      }
      const d = draftRef.current;
      if (d) {
        drawDraft(g, d, color, lineWidth, blockSize, bmp, r, scaleRef.current);
      }
      g.restore();

      // 选框边框
      g.strokeStyle = "#0a84ff";
      g.lineWidth = 1;
      g.strokeRect(r.x + 0.5, r.y + 0.5, r.w, r.h);

      // 八向手柄（仅在「选择/移动」工具下显示）
      if (toolRef.current === "select") {
        for (const p of handlePoints(r)) {
          g.beginPath();
          g.arc(p.x, p.y, 4.5, 0, Math.PI * 2);
          g.fillStyle = "#fff";
          g.fill();
          g.lineWidth = 1.5;
          g.strokeStyle = "#0a84ff";
          g.stroke();
        }
      }
    }
  }, [color, lineWidth, blockSize]);

  // 用 refs 让 render 读到最新值
  toolRef.current = tool;
  rectRef.current = rect;
  annotationsRef.current = annotations;
  draftRef.current = draft;

  const redraw = useCallback(() => render(), [render]);

  // 画笔按住 Shift 停顿 ≥0.5s 触发标准图形吸附（预览立即替换为规整图形）
  const schedulePenSnap = useCallback(() => {
    clearPenTimer();
    penTimerRef.current = window.setTimeout(() => {
      penTimerRef.current = null;
      const d = draftRef.current;
      if (!d || d.kind !== "pen" || modeRef.current !== "draw" || !shiftHeldRef.current) return;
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
      if (d && d.kind === "pen" && d.snap && modeRef.current === "draw") {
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
    fitCanvas();
    redraw();
  }, [fitCanvas, redraw, rect, annotations]);

  useEffect(() => {
    const onResize = () => {
      fitCanvas();
      redraw();
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [fitCanvas, redraw]);

  // -------------------------------------------------------------------------
  // 捕获数据装载（由 capture-ready 事件触发）
  // -------------------------------------------------------------------------
  const lastLoadErrRef = useRef<string>("");

  const loadShot = useCallback(async (generation: number): Promise<boolean> => {
    lastLoadErrRef.current = "";
    const stale = () => generation !== loadGenRef.current;
    try {
      const info = await invoke<CaptureInfo | null>("get_capture_info");
      if (stale()) return false;
      if (!info) {
        lastLoadErrRef.current = "get_capture_info 返回空";
        return false;
      }
      const buf = await invoke<ArrayBuffer>("get_capture_rgba");
      if (stale()) return false;
      if (!buf) {
        lastLoadErrRef.current = "get_capture_rgba 返回空";
        return false;
      }
      if (buf.byteLength < 8) {
        lastLoadErrRef.current = `get_capture_rgba 字节过短: ${buf.byteLength}`;
        return false;
      }
      const dv = new DataView(buf);
      const uw = dv.getUint32(0, true);
      const uh = dv.getUint32(4, true);
      const need = 8 + uw * uh * 4;
      if (buf.byteLength < need) {
        lastLoadErrRef.current = `rgba 数据不足: 实际 ${buf.byteLength} / 期望 ${need} (${uw}x${uh})`;
        return false;
      }
      let bitmap: ImageBitmap;
      let width: number;
      try {
        const r = await buildBitmapFromRgba(buf);
        bitmap = r.bitmap;
        width = r.width;
      } catch (e) {
        lastLoadErrRef.current = `createImageBitmap 失败: ${String(e)} (${uw}x${uh})`;
        return false;
      }
      if (stale()) {
        bitmap.close();
        return false;
      }
      infoRef.current = info;
      bitmapRef.current?.close();
      bitmapRef.current = bitmap;
      if (width > 0) scaleRef.current = width / Math.max(1, window.innerWidth);
      return true;
    } catch (e) {
      if (!stale()) lastLoadErrRef.current = `loadShot 异常: ${String(e)}`;
      return false;
    }
  }, []);

  const loadWindows = useCallback(async () => {
    try {
      const wins = await invoke<WinBox[]>("get_clip_windows");
      winBoxesRef.current = wins || [];
    } catch {
      winBoxesRef.current = [];
    }
  }, []);

  const resetState = useCallback(() => {
    rectRef.current = emptyRect();
    setRect(emptyRect());
    annotationsRef.current = [];
    setAnnotations([]);
    undoRef.current = [];
    redoRef.current = [];
    setUndoStack([]);
    setRedoStack([]);
    draftRef.current = null;
    setDraft(null);
    moveAnnRef.current = null;
    setAnnCursorMove(false);
    setTextEditor(null);
    setEmojiPanel(false);
    setBusy(false);
    clearScrollState();
    setNotice(null);
    setToolbarAnchor(null);
    setBarVisible(false);
    setAllowScroll(true);
    setTool("select");
    toolRef.current = "select";
    autoRef.current = true;
    hoverKeyRef.current = "";
    modeRef.current = "idle";
    closingRef.current = false;
  }, [clearScrollState]);

  /** 抓屏数据不可用时兜底：显示错误提示后立即关闭覆盖窗（避免整屏变黑）。 */
  const failShot = useCallback(
    (msg: string) => {
      setNotice({ text: msg, kind: "err" });
      closingRef.current = true;
      loadGenRef.current++;
      // 给错误提示留极短可见时间，然后隐藏覆盖窗
      window.setTimeout(() => {
        invoke("close_overlay").catch((e) => console.error("关闭异常覆盖窗失败", e));
      }, 900);
    },
    [],
  );

  const openShot = useCallback(async () => {
    const generation = ++loadGenRef.current;
    const stale = () => generation !== loadGenRef.current;
    resetState();
    // 先校验抓屏数据完整性（异常时直接退出，不进入全屏遮罩）
    try {
      await invoke("validate_capture");
    } catch (e) {
      if (!stale()) failShot(`抓屏失败：${String(e)}`);
      return;
    }
    if (stale()) return;
    const ok = await loadShot(generation);
    if (stale()) return;
    if (!ok) {
      failShot(`抓屏失败：${lastLoadErrRef.current || "未能载入屏幕图像"}`);
      return;
    }
    await loadWindows();
    if (stale()) return;
    fitCanvas();
    redraw();
    // 光标已处于某个窗口上时，立即用窗口框一次，用户不动鼠标也能 hover
    const info = infoRef.current;
    if (info) {
      const s = scaleRef.current;
      const x = (info.cursor_x - info.origin_x) / s;
      const y = (info.cursor_y - info.origin_y) / s;
      updateHover(x, y);
    }
    if (!stale()) redraw();
  }, [failShot, fitCanvas, loadShot, loadWindows, redraw, resetState]);

  useEffect(() => {
    let disposed = false;
    const unlistenPromise = listen("capture-ready", () => {
      if (disposed) return;
      void openShot().catch((e) => failShot(`载入截图失败：${String(e)}`));
    });
    const unlistenFail = listen("capture-failed", () => {
      if (disposed) return;
      loadGenRef.current++;
      invoke("close_overlay").catch((e) => console.error("处理抓屏失败事件失败", e));
    });
    const unScrollFin = listen("scroll-finish", () => {
      if (disposed) return;
      finishScrollRef.current();
    });
    const unOverlayClosed = listen("overlay-closed", () => {
      if (disposed) return;
      clearScrollState();
    });
    // 首次新建的覆盖窗可能在事件 emit 后才加载完成，mount 时补拉有效截图。
    void (async () => {
      const info = await invoke<CaptureInfo | null>("pending_capture").catch(() => null);
      if (disposed) return;
      if (info && info.width > 0 && info.height > 0) {
        await openShot();
      }
      if (!disposed) setReady(true);
    })();
    return () => {
      disposed = true;
      loadGenRef.current++;
      void unlistenPromise.then((un) => un()).catch(() => {});
      void unlistenFail.then((un) => un()).catch(() => {});
      void unScrollFin.then((un) => un()).catch(() => {});
      void unOverlayClosed.then((un) => un()).catch(() => {});
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // -------------------------------------------------------------------------
  // 窗口 hover 识别 + UIA 元素级细化
  // -------------------------------------------------------------------------
  const topWindowAt = useCallback((x: number, y: number): WinBox | null => {
    for (const w of winBoxesRef.current) {
      if (x >= w.x && x <= w.x + w.w && y >= w.y && y <= w.y + w.h) return w;
    }
    return null;
  }, []);

  const absToCssRect = useCallback((ax: number, ay: number, aw: number, ah: number): Rect => {
    const info = infoRef.current;
    const s = scaleRef.current;
    if (!info) return emptyRect();
    return {
      x: (ax - info.origin_x) / s,
      y: (ay - info.origin_y) / s,
      w: aw / s,
      h: ah / s,
    };
  }, []);

  // 悬停只识别顶层应用窗口的完整矩形，不再向子窗口或 UIA 控件细化。
  // 原因：资源管理器等原生应用的子窗口/控件树极细（地址栏、导航栏、列表区等），
  // 细化后鼠标移到不同部位会拆成多块小窗口；用户需要的是整个程序窗口。
  const updateHover = useCallback(
    (x: number, y: number) => {
      const info = infoRef.current;
      if (!info) return;
      const scale = scaleRef.current;
      const physicalX = info.origin_x + x * scale;
      const physicalY = info.origin_y + y * scale;
      const top = topWindowAt(physicalX, physicalY);
      if (!top) {
        // 鼠标在窗口外空白处（未命中软件窗口）：自动识别全屏，无需手动拖全屏；
        // 移回软件窗口恢复窗口识别，按住拖动仍可手动画特定区域。
        const fs: Rect = {
          x: 0,
          y: 0,
          w: canvasWRef.current || window.innerWidth,
          h: canvasHRef.current || window.innerHeight,
        };
        if (
          hoverKeyRef.current !== "fullscreen" ||
          rectRef.current.w !== fs.w ||
          rectRef.current.h !== fs.h
        ) {
          hoverKeyRef.current = "fullscreen";
          rectRef.current = fs;
          setRect(fs);
          redraw();
        }
        return;
      }
      const css = absToCssRect(top.x, top.y, top.w, top.h);
      const key = `${top.hwnd}:${top.x},${top.y},${top.w},${top.h}`;
      if (key !== hoverKeyRef.current) {
        hoverKeyRef.current = key;
        rectRef.current = css;
        setRect(css);
        redraw();
      }
    },
    [absToCssRect, redraw, topWindowAt],
  );

  // -------------------------------------------------------------------------
  // 指针事件
  // -------------------------------------------------------------------------
  const pointFromEvent = (e: React.PointerEvent | React.MouseEvent): Point => {
    const c = canvasRef.current;
    if (!c) return { x: 0, y: 0 };
    const b = c.getBoundingClientRect();
    return { x: clamp(e.clientX - b.left, 0, canvasWRef.current), y: clamp(e.clientY - b.top, 0, canvasHRef.current) };
  };

  const commitAnnotation = useCallback((a: Annotation) => {
    const prevSnap = annotationsRef.current;
    const nextU = [...undoRef.current.slice(-49), prevSnap];
    undoRef.current = nextU;
    redoRef.current = [];
    setUndoStack(nextU);
    setRedoStack([]);
    annotationsRef.current = [...prevSnap, a];
    setAnnotations(annotationsRef.current);
    redraw();
  }, [redraw]);

  const beginTextAt = useCallback((p: Point) => {
    setEmojiPanel(false);
    setTextEditor({ x: p.x, y: p.y });
    modeRef.current = "idle";
  }, []);

  const onPointerDown = (e: React.PointerEvent) => {
    if (scrollActiveRef.current) return;
    if (e.button !== 0) return;
    if (textEditor) return;
    if (emojiPanel) setEmojiPanel(false);
    const p = pointFromEvent(e);

    // 鼠标落在已绘制的批注元素上：优先拖动该元素（无论当前选的是哪个工具）
    const curSel = rectRef.current;
    if (rectValid(curSel)) {
      const local0 = { x: p.x - curSel.x, y: p.y - curSel.y };
      const hit = topmostHitAnnotation(annotationsRef.current, local0);
      if (hit) {
        e.preventDefault();
        setTextEditor(null);
        setEmojiPanel(false);
        moveAnnRef.current = { id: hit.id, lx: local0.x, ly: local0.y, before: annotationsRef.current, changed: false };
        modeRef.current = "moveAnn";
        autoRef.current = false;
        setAnnCursorMove(true);
        canvasRef.current?.setPointerCapture(e.pointerId);
        redraw();
        return;
      }
    }

    // 自动框选模式：单击锁定窗口 / 拖动改为手动画框
    if (autoRef.current && toolRef.current === "select") {
      canvasRef.current?.setPointerCapture(e.pointerId);
      startRef.current = { x: p.x, y: p.y, rect: { ...rectRef.current } };
      modeRef.current = "auto";
      return;
    }
    autoRef.current = false;

    const cur = rectRef.current;
    if (!rectValid(cur)) {
      modeRef.current = "new";
      startRef.current = { x: p.x, y: p.y, rect: emptyRect() };
      rectRef.current = emptyRect();
      setRect(emptyRect());
      return;
    }

    if (toolRef.current === "select") {
      const hit = hitTest(cur, p.x, p.y);
      startRef.current = { x: p.x, y: p.y, rect: { ...cur } };
      if (hit === "move") {
        modeRef.current = "move";
      } else if (hit) {
        modeRef.current = "resize";
        activeHandleRef.current = hit;
      } else {
        modeRef.current = "new";
        startRef.current = { x: p.x, y: p.y, rect: emptyRect() };
        rectRef.current = emptyRect();
        setRect(emptyRect());
        redraw();
      }
      return;
    }

    // 标注工具：必须点在选区内
    if (!(p.x >= cur.x && p.x <= cur.x + cur.w && p.y >= cur.y && p.y <= cur.y + cur.h)) return;
    const local = { x: p.x - cur.x, y: p.y - cur.y };
    if (toolRef.current === "text") {
      // 阻止默认焦点切换，也不做画布指针捕获，否则输入框会在同一帧被抢走焦点触发空值 onBlur 取消
      e.preventDefault();
      beginTextAt(local);
      return;
    }
    canvasRef.current?.setPointerCapture(e.pointerId);
    modeRef.current = "draw";
    if (toolRef.current === "emoji") {
      commitAnnotation({
        id: nextId(),
        kind: "emoji",
        x: local.x,
        y: local.y,
        emoji, 
        size: fontSize * 1.4,
      });
      modeRef.current = "idle";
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
    const d: Draft = { kind, start: local, end: local, pts: [local], sides: polySidesRef.current };
    draftRef.current = d;
    setDraft(d);
    redraw();
  };

  const onPointerMove = (e: React.PointerEvent) => {
    if (scrollActiveRef.current) return;
    const p = pointFromEvent(e);
    const mode = modeRef.current;

    if (mode === "moveAnn" && moveAnnRef.current) {
      const cur = rectRef.current;
      const lx = p.x - cur.x;
      const ly = p.y - cur.y;
      const m = moveAnnRef.current;
      const dx = lx - m.lx;
      const dy = ly - m.ly;
      m.lx = lx;
      m.ly = ly;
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

    if (mode === "idle" && rectValid(rectRef.current)) {
      const cur = rectRef.current;
      const hit = topmostHitAnnotation(annotationsRef.current, { x: p.x - cur.x, y: p.y - cur.y });
      setAnnCursorMove(!!hit);
    } else if (mode !== "moveAnn") {
      setAnnCursorMove(false);
    }

    // hover 光标提示
    if (mode === "idle" && !autoRef.current && toolRef.current === "select" && rectValid(rectRef.current)) {
      setCursor(cursorForHandle(hitTest(rectRef.current, p.x, p.y)));
    } else if (mode === "idle" && toolRef.current === "select" && autoRef.current) {
      setCursor("crosshair");
    }

    if (mode === "auto") {
      const dx = Math.abs(p.x - startRef.current.x) + Math.abs(p.y - startRef.current.y);
      if (dx > 3) {
        autoRef.current = false;
        hoverKeyRef.current = "";
        modeRef.current = "new";
        startRef.current = { x: startRef.current.x, y: startRef.current.y, rect: emptyRect() };
        rectRef.current = emptyRect();
        setRect(emptyRect());
      } else {
        return;
      }
    }

    if (modeRef.current === "new") {
      const nr = rectFromDrag(startRef.current.x, startRef.current.y, p.x, p.y);
      rectRef.current = nr;
      setRect(nr);
      redraw();
      return;
    }
    if (modeRef.current === "move") {
      const nr = moveRect(
        startRef.current.rect,
        p.x - startRef.current.x,
        p.y - startRef.current.y,
        canvasWRef.current,
        canvasHRef.current,
      );
      rectRef.current = nr;
      setRect(nr);
      redraw();
      return;
    }
    if (modeRef.current === "resize" && activeHandleRef.current) {
      const nr = resizeFromHandle(
        startRef.current.rect,
        activeHandleRef.current,
        p.x,
        p.y,
        canvasWRef.current,
        canvasHRef.current,
      );
      rectRef.current = nr;
      setRect(nr);
      redraw();
      return;
    }
    if (modeRef.current === "draw" && draftRef.current) {
      const cur = rectRef.current;
      const local = { x: clamp(p.x - cur.x, 0, cur.w), y: clamp(p.y - cur.y, 0, cur.h) };
      const d = draftRef.current;
      shiftHeldRef.current = e.shiftKey;
      // 矩形 / 圆形 / 多边形按住 Shift：锁定正方形外接框（正方形 / 正圆 / 正多边形），且不超出选框
      d.end =
        (d.kind === "rect" || d.kind === "ellipse" || d.kind === "polygon") && e.shiftKey
          ? circleDraftEnd(d.start, local, cur.w, cur.h)
          : local;
      if (d.kind === "pen") {
        if (!e.shiftKey) {
          clearPenTimer();
          d.snap = null;
        }
        const lastPt = d.pts[d.pts.length - 1];
        if (!lastPt || Math.hypot(local.x - lastPt.x, local.y - lastPt.y) >= 2) {
          d.pts.push(local);
          // 停顿吸附后再次明显移动画笔：解除吸附回到手绘并重新计时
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
    }
  };

  const onPointerUp = (e: React.PointerEvent) => {
    if (scrollActiveRef.current) return;
    const canvas = canvasRef.current;
    if (canvas?.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
    const mode = modeRef.current;

    if (mode === "moveAnn") {
      const m = moveAnnRef.current;
      moveAnnRef.current = null;
      modeRef.current = "idle";
      // 只有真的移动过位置才记一步撤销；单击未拖动不产生空步骤
      if (m?.changed) {
        const nextU = [...undoRef.current.slice(-49), m.before];
        undoRef.current = nextU;
        redoRef.current = [];
        setUndoStack(nextU);
        setRedoStack([]);
      }
      redraw();
      return;
    }

    if (mode === "auto") {
      // 左键单击确认当前自动识别的范围（窗口或全屏）后才弹出功能条
      setToolbarAnchor(pointFromEvent(e));
      setBarVisible(rectValid(rectRef.current));
      modeRef.current = "idle";
      autoRef.current = false;
      redraw();
      return;
    }
    if (mode === "new" || mode === "resize" || mode === "move") {
      modeRef.current = "idle";
      // 以最终松开点收边（pointermove 可能被合并，避免松手位置与选框右下/边缘不一致）
      if (mode === "new") {
        const p = pointFromEvent(e);
        const nr = rectFromDrag(startRef.current.x, startRef.current.y, p.x, p.y);
        rectRef.current = nr;
        setRect(nr);
      }
      const r = rectRef.current;
      if (!rectValid(r)) {
        // 选区被清空 -> 回到自动框选
        rectRef.current = emptyRect();
        setRect(emptyRect());
        autoRef.current = true;
        hoverKeyRef.current = "";
        setToolbarAnchor(null);
        setBarVisible(false);
      } else {
        setToolbarAnchor(pointFromEvent(e));
        setBarVisible(true);
      }
      redraw();
      return;
    }
    if (mode === "draw" && draftRef.current) {
      const d = draftRef.current;
      clearPenTimer();
      shiftHeldRef.current = e.shiftKey;
      draftRef.current = null;
      setDraft(null);
      modeRef.current = "idle";
      // 用松手真实坐标收口（pointermove 合并时不能沿用上一帧中间点）
      const cur = rectRef.current;
      const rp = pointFromEvent(e);
      const relLocal = { x: clamp(rp.x - cur.x, 0, cur.w), y: clamp(rp.y - cur.y, 0, cur.h) };
      d.end = relLocal;
      if (d.kind === "pen" || d.kind === "mosaic") {
        if (d.kind === "pen" && d.snap) {
          // 停顿期间已吸附为标准图形：松手直接提交标准图形，不追加松手抖动点
          commitAnnotation({ ...d.snap, id: nextId(), color, width: lineWidth });
        } else {
          if (d.kind === "pen") {
            const lastPt = d.pts[d.pts.length - 1];
            if (relLocal && (!lastPt || Math.hypot(relLocal.x - lastPt.x, relLocal.y - lastPt.y) >= 2)) d.pts.push(relLocal);
          }
          if (d.pts.length >= 1) {
            if (d.kind === "pen") {
              commitAnnotation({ id: nextId(), kind: "pen", pts: d.pts, color, width: lineWidth });
            } else {
              const r = rectFromDrag(d.start.x, d.start.y, d.end.x, d.end.y);
              if (r.w >= 4 && r.h >= 4)
                commitAnnotation({ id: nextId(), kind: "mosaic", rect: r, block: blockSize });
            }
          }
        }
      } else if (d.kind === "arrow") {
        if (Math.hypot(d.end.x - d.start.x, d.end.y - d.start.y) >= 6) {
          commitAnnotation({ id: nextId(), kind: "arrow", start: d.start, end: relLocal, color, width: lineWidth });
        }
      } else {
        if ((d.kind === "rect" || d.kind === "ellipse" || d.kind === "polygon") && e.shiftKey) {
          d.end = circleDraftEnd(d.start, relLocal, cur.w, cur.h);
        }
        const r = rectFromDrag(d.start.x, d.start.y, d.end.x, d.end.y);
        if (r.w >= 3 && r.h >= 3) {
          if (d.kind === "rect") {
            commitAnnotation({ id: nextId(), kind: "rect", rect: r, color, width: lineWidth });
          } else if (d.kind === "polygon") {
            commitAnnotation({
              id: nextId(),
              kind: "polygon",
              pts: polygonVertices(r, d.sides ?? polySidesRef.current),
              closed: true,
              color,
              width: lineWidth,
            });
          } else {
            commitAnnotation({ id: nextId(), kind: "ellipse", rect: r, color, width: lineWidth });
          }
        }
      }
      redraw();
    }
  };

  const onHoverMove = (e: React.MouseEvent) => {
    if (scrollActiveRef.current) return;
    if (modeRef.current !== "idle") return;
    if (!autoRef.current || toolRef.current !== "select") return;
    const p = pointFromEvent(e);
    updateHover(p.x, p.y);
  };

  // -------------------------------------------------------------------------
  // 键盘
  // -------------------------------------------------------------------------
  const doClose = useCallback(() => {
    closingRef.current = true;
    loadGenRef.current++;
    modeRef.current = "idle";
    // 主动复位 busy：即便某个异步操作挂起，也不能让覆盖窗被“锁死”。
    setBusy(false);
    clearScrollState();
    // 立刻隐藏窗口：视觉上按钮按下即退，不等后端清状态/释放大缓冲。
    // 失败时才需要前端回滚 closing 标记，否则保留原行为。
    invoke("close_overlay").catch((e) => {
      console.error("关闭覆盖窗失败", e);
      closingRef.current = false;
    });
  }, [clearScrollState]);

  const doComplete = useCallback(async () => {
    const r = rectRef.current;
    if (!rectValid(r) || busy || completeLockRef.current) return;
    completeLockRef.current = true;
    const generation = loadGenRef.current;
    setBusy(true);
    try {
      const hasAnnotations = annotationsRef.current.length > 0;
      const pr = cssToPhys(r);
      if (!hasAnnotations) {
        // 无标注时直接取原屏像素写剪贴板，避免 PNG 编解码
        await invoke("copy_region_original", { x: pr.x, y: pr.y, w: pr.w, h: pr.h });
      } else {
        // 带标注：直接取 canvas 的 RGBA 走二进制通道（不经 toBlob/PNG 编码，也不做 JSON 数组序列化）
        const canvas = exportCanvas();
        await invoke("copy_rgba", canvasToRgbaPayload(canvas));
      }
      if (generation === loadGenRef.current) doClose();
    } catch (e) {
      if (generation === loadGenRef.current) {
        setNotice({ text: `复制失败：${e}`, kind: "err" });
      }
    } finally {
      completeLockRef.current = false;
      if (generation === loadGenRef.current) setBusy(false);
    }
  }, [busy, cssToPhys, doClose]);

  const doSave = useCallback(async () => {
    const r = rectRef.current;
    if (!rectValid(r) || busy || completeLockRef.current) return;
    completeLockRef.current = true;
    const generation = loadGenRef.current;
    setBusy(true);
    try {
      // 先算默认路径（异步，后台线程读设置），同时导出 canvas（无标注时几乎零成本），两者并行；
      // 对话框弹出后，PNG 编码放到用户填写文件名期间进行（不再阻塞对话框弹出前的空窗期）。
      const fileName = `图灵截屏_${Date.now()}.png`;
      const [canvas, defaultPath] = await Promise.all([
        Promise.resolve(exportCanvas()),
        invoke<string>("default_save_path", { fileName }).catch(() => fileName),
      ]);
      const pngPromise = canvasToPngBytes(canvas);
      // 对话框取消时也可能稍后才到拒绝，先挂个空 catch，避免未处理的 rejection
      pngPromise.catch(() => {});
      const { save } = await import("@tauri-apps/plugin-dialog");
      const path = await save({
        title: "保存截图",
        defaultPath,
        filters: [{ name: "PNG 图片", extensions: ["png"] }],
      });
      if (!path) {
        if (generation === loadGenRef.current) setBusy(false);
        return;
      }
      const png = await pngPromise;
      await savePngBinary(path, png);
      setNotice({ text: "已保存", kind: "ok" });
      doClose();
    } catch (e) {
      if (generation === loadGenRef.current) setNotice({ text: `保存失败：${e}`, kind: "err" });
    } finally {
      completeLockRef.current = false;
      if (generation === loadGenRef.current) setBusy(false);
    }
  }, [busy, doClose]);

  const doPin = useCallback(async () => {
    const r = rectRef.current;
    if (!rectValid(r) || busy || closingRef.current) return;
    setBusy(true);
    try {
      const canvas = exportCanvas();
      const png = await canvasToPngBytes(canvas);
      const pr = cssToPhys(r);
      const payload = {
        payload: { width: canvas.width, height: canvas.height, png: Array.from(png) },
        x: Math.max(0, pr.x),
        y: Math.max(0, pr.y),
      };
      // 先退出截图覆盖窗，再异步创建置顶窗：置顶窗的创建或异常绝不能把用户锁在截图模式里。
      doClose();
      await invoke("create_pin_window", payload);
    } catch (e) {
      console.error("创建置顶窗失败", e);
      setBusy(false);
    }
  }, [busy, cssToPhys, doClose]);

  /** 导出：底图 + 选区内标注（物理像素 canvas）。 */
  const exportCanvas = useCallback((): HTMLCanvasElement => {
    const r = rectRef.current;
    const pr = cssToPhys(r);
    const bmp = bitmapRef.current;
    const s = scaleRef.current;
    const c = document.createElement("canvas");
    c.width = pr.w;
    c.height = pr.h;
    const g = c.getContext("2d");
    if (!g) return c;
    if (bmp) {
      g.drawImage(bmp, pr.x - (infoRef.current?.origin_x ?? 0), pr.y - (infoRef.current?.origin_y ?? 0), pr.w, pr.h, 0, 0, pr.w, pr.h);
    }
    const toOut = (p: Point): Point => ({ x: p.x * s, y: p.y * s });
    const mosaicSource = (er: Rect) => {
      const absX = (pr.x - (infoRef.current?.origin_x ?? 0)) + Math.round(er.x * s);
      const absY = (pr.y - (infoRef.current?.origin_y ?? 0)) + Math.round(er.y * s);
      if (!bmp) return null;
      const c2 = document.createElement("canvas");
      c2.width = Math.max(1, Math.round(er.w * s));
      c2.height = Math.max(1, Math.round(er.h * s));
      const g2 = c2.getContext("2d");
      if (!g2) return null;
      g2.drawImage(bmp, absX, absY, c2.width, c2.height, 0, 0, c2.width, c2.height);
      return c2;
    };
    g.save();
    g.beginPath();
    g.rect(0, 0, pr.w, pr.h);
    g.clip();
    for (const a of annotationsRef.current) {
      drawAnnotation(g, scaleAnnotation(a, toOut), 1, mosaicSource);
    }
    g.restore();
    return c;
  }, [cssToPhys]);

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

  const doOcr = useCallback(async () => {
    const r = rectRef.current;
    if (!rectValid(r) || busy || closingRef.current) return;
    setBusy(true);
    try {
      // 进入统一工作台窗口（提取文字模式，卡片尺寸与截取范围一致），随后在当前窗口内与置顶/翻译自由切换
      const pr = cssToPhys(r);
      const c = document.createElement("canvas");
      c.width = pr.w;
      c.height = pr.h;
      const g = c.getContext("2d");
      const bmp = bitmapRef.current;
      if (g && bmp) {
        g.drawImage(bmp, pr.x - (infoRef.current?.origin_x ?? 0), pr.y - (infoRef.current?.origin_y ?? 0), pr.w, pr.h, 0, 0, pr.w, pr.h);
      }
      const png = await canvasToPngBytes(c);
      const payload = {
        payload: { width: c.width, height: c.height, png: Array.from(png) },
        x: pr.x,
        y: pr.y,
        mode: "ocr",
      };
      doClose();
      await invoke("create_pin_window", payload);
    } catch (e) {
      setNotice({ text: `提取文字打开失败：${e}`, kind: "err" });
      setBusy(false);
    }
  }, [busy, cssToPhys, doClose]);

  const doTranslate = useCallback(async () => {
    const r = rectRef.current;
    if (!rectValid(r) || busy || closingRef.current) return;
    setBusy(true);
    try {
      // 进入统一工作台窗口（图片翻译模式，卡片尺寸与截取范围一致），译文直接原位渲染在图上
      const pr = cssToPhys(r);
      const c = document.createElement("canvas");
      c.width = pr.w;
      c.height = pr.h;
      const g = c.getContext("2d");
      const bmp = bitmapRef.current;
      if (g && bmp) {
        g.drawImage(bmp, pr.x - (infoRef.current?.origin_x ?? 0), pr.y - (infoRef.current?.origin_y ?? 0), pr.w, pr.h, 0, 0, pr.w, pr.h);
      }
      const png = await canvasToPngBytes(c);
      const payload = {
        payload: { width: c.width, height: c.height, png: Array.from(png) },
        x: pr.x,
        y: pr.y,
        mode: "translate",
      };
      doClose();
      await invoke("create_pin_window", payload);
    } catch (e) {
      setNotice({ text: `翻译打开失败：${e}`, kind: "err" });
      setBusy(false);
    }
  }, [busy, cssToPhys, doClose]);

  // -------------------------------------------------------------------------
  // 微信式交互滚动截屏
  // -------------------------------------------------------------------------
  const doScroll = useCallback(async () => {
    const r = rectRef.current;
    if (!rectValid(r) || busy || scrollActiveRef.current) return;
    if (r.w < 32 || r.h < 40) {
      setNotice({ text: "选框太小，滚动截屏至少需要 32×40 像素", kind: "err" });
      return;
    }
    const pr = cssToPhys(r);
    scrollFinishingRef.current = false;
    scrollActiveRef.current = true;
    modeRef.current = "idle";
    autoRef.current = false;
    toolRef.current = "select";
    setTool("select");
    setScrollActive(true);
    // 滚动期间功能条保持显示（保存 / 完成 直接作用于长图）
    setBarVisible(true);
    setEmojiPanel(false);
    setTextEditor(null);
    setNotice(null);
    redraw();

    // 等覆盖窗透明画布与外框合成两帧后再启动抓帧，保证首帧选框内部就是纯净实时网页
    await new Promise<void>((res) => requestAnimationFrame(() => requestAnimationFrame(() => res())));
    await new Promise((res) => window.setTimeout(res, 60));
    if (!scrollActiveRef.current) return;

    const tbEl = document.querySelector(".toolbar") as HTMLElement | null;
    const tbRect = tbEl?.getBoundingClientRect();
    const tbPhys = tbRect
      ? cssToPhys({ x: tbRect.left, y: tbRect.top, w: tbRect.width, h: tbRect.height })
      : { x: 0, y: 0, w: 0, h: 0 };

    try {
      await invoke("start_scroll_session", {
        x: pr.x,
        y: pr.y,
        w: pr.w,
        h: pr.h,
        tbX: tbPhys.x,
        tbY: tbPhys.y,
        tbW: tbPhys.w,
        tbH: tbPhys.h,
      });
    } catch (e) {
      scrollActiveRef.current = false;
      setScrollActive(false);
      setBarVisible(true);
      redraw();
      setNotice({ text: `滚动截屏启动失败：${String(e)}`, kind: "err" });
    }
  }, [busy, cssToPhys, redraw]);

  // 功能条「确认/完成」：结束拼接 -> 原图直接写入剪贴板 -> 自动退出截屏模式
  const completeScrollCopy = useCallback(async () => {
    if (scrollFinishingRef.current) return;
    if (!scrollActiveRef.current) return;
    scrollFinishingRef.current = true;
    setBusy(true);
    try {
      await invoke("finish_scroll_session");
      await invoke("copy_long_image");
      doClose();
    } catch (e) {
      scrollFinishingRef.current = false;
      setBusy(false);
      setNotice({ text: `长图复制失败：${String(e)}`, kind: "err" });
    }
  }, [doClose]);

  // 功能条「保存」：结束拼接 -> 唤起保存位置对话框 -> 存原分辨率 PNG -> 自动退出截屏模式（不自动保存）
  const saveScrollViaDialog = useCallback(async () => {
    if (scrollFinishingRef.current || !scrollActiveRef.current) return;
    scrollFinishingRef.current = true;
    setBusy(true);
    try {
      await invoke("finish_scroll_session");
      // 覆盖窗已恢复鼠标交互并获焦，正常弹出系统保存位置框
      const { save } = await import("@tauri-apps/plugin-dialog");
      const fileName = `图灵截屏_长截图_${Date.now()}.png`;
      const defaultPath = await invoke<string>("default_save_path", { fileName }).catch(() => fileName);
      const path = await save({
        title: "保存长截图",
        defaultPath,
        filters: [{ name: "PNG 图片", extensions: ["png"] }],
      });
      if (path) {
        await invoke("save_long_image", { path });
        doClose();
        return;
      }
      // 用户在对话框点了取消：不保存文件，回到普通选区截图界面继续操作
      scrollFinishingRef.current = false;
      scrollActiveRef.current = false;
      setScrollActive(false);
      setBusy(false);
      setBarVisible(true);
      redraw();
    } catch (e) {
      scrollFinishingRef.current = false;
      scrollActiveRef.current = false;
      setScrollActive(false);
      setBusy(false);
      setBarVisible(true);
      redraw();
      setNotice({ text: `长图保存失败：${String(e)}`, kind: "err" });
    }
  }, [doClose, redraw]);

  const scrollOnlyActionGuard = useCallback(() => {
    setNotice({ text: "滚动截屏中：直接滚动网页拼接，点功能条「保存」或「√ 完成」退出", kind: "info" });
  }, []);

  useEffect(() => {
    finishScrollRef.current = () => void completeScrollCopy();
  }, [completeScrollCopy]);

  const onKeyDown = useCallback(
    (e: KeyboardEvent) => {
      if (textEditor) {
        // 文字编辑框自行处理按键
        return;
      }
      const key = e.key.toLowerCase();
      if (scrollActiveRef.current) {
        if (e.key === "Escape") {
          e.preventDefault();
          doClose();
        } else if (key === "enter") {
          e.preventDefault();
          void completeScrollCopy();
        }
        return;
      }
      if (e.key === "Escape") {
        // Esc 是始终可用的紧急退出，不被选区或 busy 状态截获。
        e.preventDefault();
        if (emojiPanel) setEmojiPanel(false);
        doClose();
        return;
      }
      if (key === "enter" || key === " ") {
        if (rectValid(rectRef.current)) {
          e.preventDefault();
          void doComplete();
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
      if ((e.ctrlKey || e.metaKey) && key === "a") {
        e.preventDefault();
        e.stopPropagation();
        doClose();
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      // 矩形工具激活时按 Tab 在「矩形 ↔ 多边形」之间切换（拦截默认焦点切换）
      if (e.key === "Tab" && (toolRef.current === "rect" || toolRef.current === "polygon")) {
        e.preventDefault();
        const nextT: Tool = toolRef.current === "rect" ? "polygon" : "rect";
        setTool(nextT);
        toolRef.current = nextT;
        autoRef.current = false;
        redraw();
        return;
      }
      // 方向键微调选区（1px，Shift 10px）
      if (rectValid(rectRef.current) && ["arrowleft", "arrowright", "arrowup", "arrowdown"].includes(key)) {
        e.preventDefault();
        const step = e.shiftKey ? 10 : 1;
        const dx = key === "arrowleft" ? -step : key === "arrowright" ? step : 0;
        const dy = key === "arrowup" ? -step : key === "arrowdown" ? step : 0;
        const nr = moveRect(rectRef.current, dx, dy, canvasWRef.current, canvasHRef.current);
        rectRef.current = nr;
        setRect(nr);
        redraw();
        return;
      }
      // 工具快捷键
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
        setTool(map[key]);
        toolRef.current = map[key];
        if (map[key] !== "select") {
          autoRef.current = false;
        }
        redraw();
      }
    },
    [completeScrollCopy, doClose, doComplete, emojiPanel, redraw, redo, textEditor, undo],
  );

  useEffect(() => {
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onKeyDown]);

  // 切换工具时，非选择工具退出自动 hover 模式
  const selectTool = useCallback(
    (t: Tool) => {
      if (scrollActiveRef.current) {
        setNotice({ text: "滚动截屏中请先点「保存」或「√ 完成」结束拼接", kind: "info" });
        return;
      }
      setTool(t);
      toolRef.current = t;
      autoRef.current = false;
      hoverKeyRef.current = "";
      if (rectValid(rectRef.current)) setBarVisible(true);
      if (t !== "emoji") setEmojiPanel(false);
      if (t !== "text") setTextEditor(null);
      redraw();
    },
    [redraw],
  );

  const hasSelection = rectValid(rect);
  const cursorStyle = useMemo(() => (tool === "select" ? cursor || "crosshair" : "crosshair"), [cursor, tool]);

  return (
    <div
      className="overlay-root"
      style={{ cursor: hasSelection && tool === "select" && !autoRef.current ? cursorStyle : "crosshair" }}
      onContextMenu={(e) => {
        e.preventDefault();
        if (scrollActiveRef.current) return;
        // 右键=退出（与 Esc 等价），保证任何状态下都能退出截图模式
        doClose();
      }}
    >
      <canvas
        ref={canvasRef}
        id="overlay-canvas"
        style={{ cursor: annCursorMove ? "move" : undefined }}
        onPointerDown={onPointerDown}
        onMouseDown={(e) => {
          // 新建文字输入框时阻止 mousedown 默认把焦点抢回 body；已有输入框点外部则允许正常 blur 提交/取消
          if (!textEditor && toolRef.current === "text") e.preventDefault();
        }}
        onPointerMove={(e) => {
          onPointerMove(e);
          onHoverMove(e);
        }}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onDoubleClick={(e) => {
          if (scrollActiveRef.current) return;
          // 双击选区内部且无标注工具时，直接完成（点在已绘制批注上不触发，避免误提交）
          if (toolRef.current === "select" && rectValid(rectRef.current)) {
            const p = pointFromEvent(e);
            const r = rectRef.current;
            if (p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h) {
              const local = { x: p.x - r.x, y: p.y - r.y };
              if (!topmostHitAnnotation(annotationsRef.current, local)) void doComplete();
            }
          }
        }}
      />

      {/* 未选中/未准备时的提示 */}
      {ready && !hasSelection && !scrollActive && (
        <div className="hint-bar">
          <span className="hint-kbd">{hotkey}</span>
          <span>开始截图 · 拖动框选 / 悬停窗口 / 点击锁定</span>
        </div>
      )}

      {hasSelection && barVisible && (
        <Toolbar
          rect={rect}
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
          onSave={scrollActive ? saveScrollViaDialog : doSave}
          onPin={scrollActive ? scrollOnlyActionGuard : doPin}
          onClose={doClose}
          onComplete={scrollActive ? completeScrollCopy : doComplete}
          onTranslate={scrollActive ? scrollOnlyActionGuard : doTranslate}
          onOcr={scrollActive ? scrollOnlyActionGuard : doOcr}
          onScroll={doScroll}
          allowScroll={allowScroll}
          anchor={toolbarAnchor}
          polySides={polySides}
          onPolySides={setPolySides}
          onEmojiPanel={() => setEmojiPanel((v) => !v)}
          scrollMode={scrollActive}
        />
      )}

      {emojiPanel && hasSelection && (
        <EmojiPanel
          rect={rect}
          onPick={(em) => {
            setEmoji(em);
            setEmojiPanel(false);
            selectTool("emoji");
          }}
        />
      )}

      {textEditor && hasSelection && (
        <TextEditor
          rect={rect}
          local={textEditor}
          color={color}
          fontSize={fontSize}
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

      {notice && !scrollActive && <Notice notice={notice} />}

    </div>
  );
}

/** 把标注坐标从选区内 CSS 映射到导出物理像素。 */
function scaleAnnotation(a: Annotation, toOut: (p: Point) => Point): Annotation {
  switch (a.kind) {
    case "rect":
    case "ellipse": {
      const x = a.rect.x;
      const y = a.rect.y;
      const sFactor = toOut({ x: 100, y: 100 }).x / 100;
      return {
        ...a,
        rect: { x: x * sFactor, y: y * sFactor, w: a.rect.w * sFactor, h: a.rect.h * sFactor },
        width: a.width * sFactor,
      };
    }
    case "pen":
    case "polygon":
      return { ...a, pts: a.pts.map(toOut), width: a.width * (toOut({ x: 100, y: 100 }).x / 100) };
    case "arrow": {
      const sFactor = toOut({ x: 100, y: 100 }).x / 100;
      return { ...a, start: toOut(a.start), end: toOut(a.end), width: a.width * sFactor };
    }
    case "text":
    case "emoji": {
      const p = toOut({ x: a.x, y: a.y });
      const sFactor = toOut({ x: 100, y: 100 }).x / 100;
      return { ...a, x: p.x, y: p.y, size: a.size * sFactor };
    }
    case "mosaic": {
      const sFactor = toOut({ x: 100, y: 100 }).x / 100;
      return {
        ...a,
        rect: { x: a.rect.x * sFactor, y: a.rect.y * sFactor, w: a.rect.w * sFactor, h: a.rect.h * sFactor },
        block: a.block * sFactor,
      };
    }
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

function drawDraft(
  g: CanvasRenderingContext2D,
  d: Draft,
  color: string,
  width: number,
  block: number,
  bmp: ImageBitmap | null,
  sel: Rect,
  scale: number,
): void {
  if (d.kind === "rect") {
    g.strokeStyle = color;
    g.lineWidth = width;
    const r = rectFromDrag(d.start.x, d.start.y, d.end.x, d.end.y);
    g.strokeRect(r.x, r.y, r.w, r.h);
  } else if (d.kind === "ellipse") {
    g.strokeStyle = color;
    g.lineWidth = width;
    const r = rectFromDrag(d.start.x, d.start.y, d.end.x, d.end.y);
    g.beginPath();
    g.ellipse(r.x + r.w / 2, r.y + r.h / 2, r.w / 2, r.h / 2, 0, 0, Math.PI * 2);
    g.stroke();
  } else if (d.kind === "polygon") {
    const r = rectFromDrag(d.start.x, d.start.y, d.end.x, d.end.y);
    drawAnnotation(
      g,
      { id: "draft", kind: "polygon", pts: polygonVertices(r, d.sides ?? 5), closed: true, color, width },
      1,
    );
  } else if (d.kind === "arrow") {
    drawAnnotation(g, { id: "draft", kind: "arrow", start: d.start, end: d.end, color, width }, 1);
  } else if (d.kind === "pen" && d.snap) {
    drawAnnotation(g, { ...d.snap, color, width }, 1);
  } else if (d.kind === "pen") {
    g.strokeStyle = color;
    g.lineWidth = width;
    g.beginPath();
    g.moveTo(d.pts[0].x, d.pts[0].y);
    for (let i = 1; i < d.pts.length; i++) g.lineTo(d.pts[i].x, d.pts[i].y);
    g.stroke();
  } else if (d.kind === "mosaic") {
    const r = rectFromDrag(d.start.x, d.start.y, d.end.x, d.end.y);
    if (bmp && r.w > 0 && r.h > 0) {
      const src = cropSourceFromBitmap(bmp, scale, { x: sel.x + r.x, y: sel.y + r.y, w: r.w, h: r.h });
      if (src) {
        const blockPx = Math.max(2, Math.round(block));
        const small = document.createElement("canvas");
        small.width = Math.max(1, Math.floor(src.width / blockPx));
        small.height = Math.max(1, Math.floor(src.height / blockPx));
        const sg = small.getContext("2d");
        if (sg) {
          sg.drawImage(src, 0, 0, small.width, small.height);
          g.imageSmoothingEnabled = false;
          g.drawImage(small, 0, 0, small.width, small.height, r.x, r.y, r.w, r.h);
          g.imageSmoothingEnabled = true;
        }
      }
    }
    // 拖拽中绘制在顶层提示框 + 尺寸标签（drawDraft 仅用于屏幕预览，不参与导出）
    drawMosaicFrame(g, r, `${Math.round(r.w)} × ${Math.round(r.h)}`);
  }
}

/** 马赛克区域提示框（仅供屏幕预览：白底衬边 + 橙色虚线框 + 可选尺寸标签；导出不带）。 */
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
