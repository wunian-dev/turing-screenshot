/** 选区几何：命中测试、八向缩放、移动与边界夹逼（全部 CSS 像素坐标）。 */
import { clamp } from "./ipc";

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type Handle =
  | "nw"
  | "n"
  | "ne"
  | "e"
  | "se"
  | "s"
  | "sw"
  | "w";

/** 手柄命中半径（CSS 像素）。 */
export const HANDLE_HIT = 8;
/** 手柄绘制半径。 */
export const HANDLE_RADIUS = 4.5;

export function emptyRect(): Rect {
  return { x: 0, y: 0, w: 0, h: 0 };
}

export function rectValid(r: Rect): boolean {
  return r.w >= 2 && r.h >= 2;
}

export function containsRect(r: Rect, x: number, y: number): boolean {
  return x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;
}

/** 由两次拖拽点构造规范矩形（任意方向）。 */
export function rectFromDrag(x0: number, y0: number, x1: number, y1: number): Rect {
  return {
    x: Math.min(x0, x1),
    y: Math.min(y0, y1),
    w: Math.abs(x1 - x0),
    h: Math.abs(y1 - y0),
  };
}

export function handlePoints(r: Rect): { h: Handle; x: number; y: number }[] {
  const { x, y, w, h } = r;
  const cx = x + w / 2;
  const cy = y + h / 2;
  const rx = x + w;
  const by = y + h;
  return [
    { h: "nw", x, y },
    { h: "n", x: cx, y },
    { h: "ne", x: rx, y },
    { h: "e", x: rx, y: cy },
    { h: "se", x: rx, y: by },
    { h: "s", x: cx, y: by },
    { h: "sw", x, y: by },
    { h: "w", x, y: cy },
  ];
}

/** 命中测试：先手柄、再选区内（move），否则 null（新建）。 */
export function hitTest(r: Rect, x: number, y: number, hit = HANDLE_HIT): Handle | "move" | null {
  for (const p of handlePoints(r)) {
    if (Math.abs(x - p.x) <= hit && Math.abs(y - p.y) <= hit) {
      return p.h;
    }
  }
  if (containsRect(r, x, y)) {
    return "move";
  }
  return null;
}

/** 按手柄名称缩放选区，保持对角不动；结果夹在 [0, W] x [0, H] 内。 */
export function resizeFromHandle(
  start: Rect,
  handle: Handle,
  cx: number,
  cy: number,
  canvasW: number,
  canvasH: number,
): Rect {
  let left = start.x;
  let top = start.y;
  let right = start.x + start.w;
  let bottom = start.y + start.h;
  if (handle.includes("w")) left = cx;
  if (handle.includes("e")) right = cx;
  if (handle.includes("n")) top = cy;
  if (handle.includes("s")) bottom = cy;
  const x = clamp(Math.min(left, right), 0, canvasW);
  const y = clamp(Math.min(top, bottom), 0, canvasH);
  const r = clamp(Math.abs(right - left), 0, canvasW - x);
  const b = clamp(Math.abs(bottom - top), 0, canvasH - y);
  return { x, y, w: r, h: b };
}

/** 移动选区，保持尺寸不变并夹在画布内。 */
export function moveRect(start: Rect, dx: number, dy: number, canvasW: number, canvasH: number): Rect {
  return {
    x: clamp(start.x + dx, 0, Math.max(0, canvasW - start.w)),
    y: clamp(start.y + dy, 0, Math.max(0, canvasH - start.h)),
    w: start.w,
    h: start.h,
  };
}

/** 光标对应的 CSS cursor 名。 */
export function cursorForHandle(handle: Handle | "move" | null): string {
  switch (handle) {
    case "nw":
    case "se":
      return "nwse-resize";
    case "ne":
    case "sw":
      return "nesw-resize";
    case "n":
    case "s":
      return "ns-resize";
    case "e":
    case "w":
      return "ew-resize";
    case "move":
      return "move";
    default:
      return "crosshair";
  }
}
