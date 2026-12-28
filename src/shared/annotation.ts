/** 标注模型 + Canvas 统一绘制入口。坐标一律为“选区内归一化后的 CSS 像素”。 */
import type { Rect } from "./selection";

export type Tool =
  | "select"
  | "rect"
  | "polygon"
  | "ellipse"
  | "arrow"
  | "emoji"
  | "pen"
  | "mosaic"
  | "text";

export interface Point {
  x: number;
  y: number;
}

export interface AnnRect {
  id: string;
  kind: "rect";
  rect: Rect;
  color: string;
  width: number;
}

export interface AnnEllipse {
  id: string;
  kind: "ellipse";
  rect: Rect;
  color: string;
  width: number;
}

export interface AnnPen {
  id: string;
  kind: "pen";
  pts: Point[];
  color: string;
  width: number;
}

export interface AnnText {
  id: string;
  kind: "text";
  x: number;
  y: number;
  text: string;
  color: string;
  size: number;
}

export interface AnnEmoji {
  id: string;
  kind: "emoji";
  x: number;
  y: number;
  emoji: string;
  size: number;
}

export interface AnnMosaic {
  id: string;
  kind: "mosaic";
  rect: Rect;
  block: number;
}

export interface AnnArrow {
  id: string;
  kind: "arrow";
  start: Point;
  end: Point;
  color: string;
  width: number;
}

export interface AnnPolygon {
  id: string;
  kind: "polygon";
  /** 顶点序列（不含重复的首点闭合点） */
  pts: Point[];
  /** true=闭合多边形；false=折线 */
  closed: boolean;
  color: string;
  width: number;
}

export type Annotation =
  | AnnRect
  | AnnEllipse
  | AnnPolygon
  | AnnPen
  | AnnText
  | AnnEmoji
  | AnnMosaic
  | AnnArrow;

let seq = 0;
export function nextId(): string {
  seq += 1;
  return `a${seq}`;
}

function distToSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const l2 = dx * dx + dy * dy;
  if (l2 <= 1e-6) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function estTextWidth(text: string, size: number): number {
  let units = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    units += code > 255 ? 1.0 : 0.58;
  }
  return Math.max(size, units * size);
}

/** 批注命中检测（与绘制相同的坐标空间，p 为同一空间坐标，tol 为容差像素）。 */
export function hitTestAnnotation(a: Annotation, p: Point, tol = 7): boolean {
  const x = p.x;
  const y = p.y;
  switch (a.kind) {
    case "rect":
    case "mosaic": {
      const r = a.rect;
      const pad = a.kind === "mosaic" ? Math.min(tol, 5) : tol;
      return x >= r.x - pad && x <= r.x + r.w + pad && y >= r.y - pad && y <= r.y + r.h + pad;
    }
    case "ellipse": {
      const rx = a.rect.w / 2 + tol;
      const ry = a.rect.h / 2 + tol;
      if (rx <= 1 || ry <= 1) return false;
      const nx = (x - (a.rect.x + a.rect.w / 2)) / rx;
      const ny = (y - (a.rect.y + a.rect.h / 2)) / ry;
      return nx * nx + ny * ny <= 1;
    }
    case "polygon": {
      const pts = a.pts;
      if (pts.length === 0) return false;
      const rad = Math.max(tol, a.width / 2 + 3);
      if (pts.length === 1) return Math.hypot(x - pts[0].x, y - pts[0].y) <= rad;
      for (let i = 1; i < pts.length; i++) {
        if (distToSegment(x, y, pts[i - 1].x, pts[i - 1].y, pts[i].x, pts[i].y) <= rad) return true;
      }
      if (a.closed && pts.length >= 3) {
        const last = pts[pts.length - 1];
        return distToSegment(x, y, last.x, last.y, pts[0].x, pts[0].y) <= rad;
      }
      return false;
    }
    case "pen": {
      const pts = a.pts;
      if (pts.length === 0) return false;
      const rad = Math.max(tol, a.width / 2 + 3);
      if (pts.length === 1) return Math.hypot(x - pts[0].x, y - pts[0].y) <= rad;
      for (let i = 1; i < pts.length; i++) {
        if (distToSegment(x, y, pts[i - 1].x, pts[i - 1].y, pts[i].x, pts[i].y) <= rad) return true;
      }
      return false;
    }
    case "arrow": {
      const rad = Math.max(tol, a.width / 2 + 4);
      if (distToSegment(x, y, a.start.x, a.start.y, a.end.x, a.end.y) <= rad) return true;
      return Math.hypot(x - a.end.x, y - a.end.y) <= rad + 3;
    }
    case "text": {
      const w = estTextWidth(a.text, a.size);
      return x >= a.x - 4 && x <= a.x + w + 4 && y >= a.y - 2 && y <= a.y + a.size * 1.3 + 4;
    }
    case "emoji":
      return x >= a.x - 4 && x <= a.x + a.size * 1.15 + 4 && y >= a.y - 4 && y <= a.y + a.size * 1.25 + 4;
  }
}

/** 返回最上层（后绘制优先）命中指定点的批注，没有则返回 null。 */
export function topmostHitAnnotation(list: Annotation[], p: Point, tol = 7): Annotation | null {
  for (let i = list.length - 1; i >= 0; i--) {
    if (hitTestAnnotation(list[i], p, tol)) return list[i];
  }
  return null;
}

/** 平移一个批注（返回新对象，不改变 id 与样式）。 */
export function moveAnnotation(a: Annotation, dx: number, dy: number): Annotation {
  switch (a.kind) {
    case "rect":
    case "ellipse":
    case "mosaic":
      return { ...a, rect: { ...a.rect, x: a.rect.x + dx, y: a.rect.y + dy } };
    case "pen":
    case "polygon":
      return { ...a, pts: a.pts.map((pt) => ({ x: pt.x + dx, y: pt.y + dy })) };
    case "arrow":
      return { ...a, start: { x: a.start.x + dx, y: a.start.y + dy }, end: { x: a.end.x + dx, y: a.end.y + dy } };
    case "text":
    case "emoji":
      return { ...a, x: a.x + dx, y: a.y + dy };
  }
}

/** 绘制单个标注：g 为 2D 上下文，s 为缩放系数（导出时 = 物理/ CSS 比例）。 */
export function drawAnnotation(
  g: CanvasRenderingContext2D,
  a: Annotation,
  s: number,
  mosaicSource?: (rect: Rect) => HTMLCanvasElement | null,
): void {
  g.save();
  g.lineJoin = "round";
  g.lineCap = "round";
  switch (a.kind) {
    case "rect": {
      g.strokeStyle = a.color;
      g.lineWidth = a.width * s;
      g.strokeRect(a.rect.x * s, a.rect.y * s, a.rect.w * s, a.rect.h * s);
      break;
    }
    case "ellipse": {
      g.strokeStyle = a.color;
      g.lineWidth = a.width * s;
      g.beginPath();
      g.ellipse(
        (a.rect.x + a.rect.w / 2) * s,
        (a.rect.y + a.rect.h / 2) * s,
        (a.rect.w / 2) * s,
        (a.rect.h / 2) * s,
        0,
        0,
        Math.PI * 2,
      );
      g.stroke();
      break;
    }
    case "pen": {
      if (a.pts.length === 0) break;
      g.strokeStyle = a.color;
      g.lineWidth = a.width * s;
      g.beginPath();
      g.moveTo(a.pts[0].x * s, a.pts[0].y * s);
      for (let i = 1; i < a.pts.length; i++) {
        g.lineTo(a.pts[i].x * s, a.pts[i].y * s);
      }
      if (a.pts.length === 1) {
        // 单击留点
        g.arc(a.pts[0].x * s, a.pts[0].y * s, (a.width * s) / 2, 0, Math.PI * 2);
        g.fillStyle = a.color;
        g.fill();
      } else {
        g.stroke();
      }
      break;
    }
    case "polygon": {
      if (a.pts.length === 0) break;
      g.strokeStyle = a.color;
      g.lineWidth = a.width * s;
      if (a.pts.length === 1) {
        g.beginPath();
        g.arc(a.pts[0].x * s, a.pts[0].y * s, (a.width * s) / 2, 0, Math.PI * 2);
        g.fillStyle = a.color;
        g.fill();
        break;
      }
      g.beginPath();
      g.moveTo(a.pts[0].x * s, a.pts[0].y * s);
      for (let i = 1; i < a.pts.length; i++) g.lineTo(a.pts[i].x * s, a.pts[i].y * s);
      if (a.closed && a.pts.length >= 3) g.closePath();
      g.stroke();
      break;
    }
    case "text": {
      g.font = `600 ${a.size * s}px "Segoe UI", "Microsoft YaHei", system-ui, sans-serif`;
      g.textBaseline = "top";
      g.fillStyle = a.color;
      g.fillText(a.text, a.x * s, a.y * s + 2 * s);
      break;
    }
    case "emoji": {
      g.font = `${a.size * s}px "Segoe UI Emoji", "Apple Color Emoji", sans-serif`;
      g.textBaseline = "top";
      g.fillText(a.emoji, a.x * s, a.y * s);
      break;
    }
    case "arrow": {
      // 对标微信实心渐变箭头：起点收成一个尖点，箭身从尾部向头部逐渐变宽，末端接实心三角头
      const sx = a.start.x * s;
      const sy = a.start.y * s;
      const ex = a.end.x * s;
      const ey = a.end.y * s;
      const dx = ex - sx;
      const dy = ey - sy;
      const len = Math.hypot(dx, dy);
      const ws = Math.max(1.8 * s, a.width * s * 1.6);
      g.fillStyle = a.color;
      g.strokeStyle = a.color;
      if (len < 2) {
        g.beginPath();
        g.arc(sx, sy, ws / 2, 0, Math.PI * 2);
        g.fill();
        break;
      }
      const ux = dx / len;
      const uy = dy / len;
      const nx = -uy;
      const ny = ux;
      // 颈宽 ws（对应实测杆宽），头长 lh = 4×颈宽、头宽 wb = 0.8×头长，与微信实测比例一致
      const lh = Math.min(len * 0.5, Math.max(10 * s, ws * 4.0));
      const wb = lh * 0.8;
      const bx = ex - ux * lh;
      const by = ey - uy * lh;
      g.lineJoin = "round";
      g.beginPath();
      g.moveTo(sx, sy); // 起点尖点（宽度为 0）
      g.lineTo(bx + (nx * ws) / 2, by + (ny * ws) / 2); // 渐变加宽到颈上边
      g.lineTo(bx + (nx * wb) / 2, by + (ny * wb) / 2); // 三角头上倒刺
      g.lineTo(ex, ey); // 箭头尖点
      g.lineTo(bx - (nx * wb) / 2, by - (ny * wb) / 2); // 三角头下倒刺
      g.lineTo(bx - (nx * ws) / 2, by - (ny * ws) / 2); // 颈下边
      g.closePath();
      g.fill();
      break;
    }
    case "mosaic": {
      if (!mosaicSource) break;
      const src = mosaicSource(a.rect);
      if (!src) break;
      // 对选区图像做块均值采样后回贴，产生隐私马赛克
      const block = Math.max(2, Math.round(a.block * s));
      const w = src.width;
      const h = src.height;
      if (w <= 0 || h <= 0) break;
      const small = document.createElement("canvas");
      small.width = Math.max(1, Math.floor(w / block));
      small.height = Math.max(1, Math.floor(h / block));
      const sg = small.getContext("2d");
      if (!sg) break;
      sg.imageSmoothingEnabled = true;
      sg.drawImage(src, 0, 0, small.width, small.height);
      g.imageSmoothingEnabled = false;
      g.drawImage(
        small,
        0,
        0,
        small.width,
        small.height,
        a.rect.x * s,
        a.rect.y * s,
        a.rect.w * s,
        a.rect.h * s,
      );
      g.imageSmoothingEnabled = true;
      break;
    }
  }
  g.restore();
}

/** 从底图按 CSS 像素矩形裁剪出物理像素片段，供马赛克采样。 */
export function cropSourceFromBitmap(
  bitmap: ImageBitmap,
  scale: number,
  r: Rect,
): HTMLCanvasElement | null {
  const sx = Math.round(r.x * scale);
  const sy = Math.round(r.y * scale);
  const sw = Math.round(r.w * scale);
  const sh = Math.round(r.h * scale);
  if (sw <= 0 || sh <= 0) return null;
  const c = document.createElement("canvas");
  c.width = sw;
  c.height = sh;
  const g = c.getContext("2d");
  if (!g) return null;
  g.drawImage(bitmap, sx, sy, sw, sh, 0, 0, sw, sh);
  return c;
}
