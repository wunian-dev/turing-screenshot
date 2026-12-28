/** 多边形顶点计算与画笔 Shift 停顿形状识别（纯函数，供覆盖窗与置顶窗共用）。 */
import type { Rect } from "./selection";
import type { Annotation, Point } from "./annotation";

/** 在内接矩形 r 中生成正多边形顶点序列（首个顶点在正上方 -90°，顺时针排列）。 */
export function polygonVertices(r: Rect, sides: number): Point[] {
  const n = Math.max(3, Math.min(32, Math.round(sides)));
  const cx = r.x + r.w / 2;
  const cy = r.y + r.h / 2;
  const rx = Math.max(0, r.w / 2);
  const ry = Math.max(0, r.h / 2);
  const out: Point[] = [];
  for (let i = 0; i < n; i++) {
    const a = -Math.PI / 2 + (i * Math.PI * 2) / n;
    out.push({ x: cx + Math.cos(a) * rx, y: cy + Math.sin(a) * ry });
  }
  return out;
}

export type RecognizedShape =
  | { type: "line"; start: Point; end: Point }
  | { type: "ellipse"; rect: Rect }
  | { type: "rect"; rect: Rect }
  | { type: "triangle"; pts: [Point, Point, Point] };

function pathLength(pts: Point[]): number {
  let len = 0;
  for (let i = 1; i < pts.length; i++) len += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
  return len;
}

/** 剔除距离过近的抖动点，避免慢速/停顿段采样过密。 */
function dedupe(pts: Point[], minDist: number): Point[] {
  const out: Point[] = [];
  for (const p of pts) {
    const last = out[out.length - 1];
    if (!last || Math.hypot(p.x - last.x, p.y - last.y) >= minDist) out.push(p);
  }
  const lastRaw = pts[pts.length - 1];
  const lastOut = out[out.length - 1];
  if (lastRaw && lastOut && lastOut !== lastRaw && Math.hypot(lastRaw.x - lastOut.x, lastRaw.y - lastOut.y) > 0.3) {
    out.push(lastRaw);
  }
  return out;
}

/** 按弧长等距重采样：让所有几何占比指标不受手速快慢与拐角停顿点密度影响。 */
function resampleUniform(pts: Point[], step: number): Point[] {
  const total = pathLength(pts);
  if (total <= 0 || step <= 0) return pts.slice();
  const out: Point[] = [{ ...pts[0] }];
  let carry = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    const seg = Math.hypot(b.x - a.x, b.y - a.y);
    if (seg < 1e-6) continue;
    let d = step - carry;
    while (d <= seg + 1e-9) {
      const t = Math.min(1, d / seg);
      out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
      d += step;
    }
    carry = seg - (d - step);
  }
  const last = pts[pts.length - 1];
  const tail = out[out.length - 1];
  if (Math.hypot(last.x - tail.x, last.y - tail.y) > step * 0.3) out.push({ ...last });
  return out;
}

/** 小窗口滑动平均滤波（首尾也做边界截断平均，避免单个毛刺端点拉偏首末段拟合方向）。 */
function smoothPolyline(pts: Point[], radius: number): Point[] {
  if (pts.length < 3 || radius <= 0) return pts;
  const out: Point[] = new Array(pts.length);
  for (let i = 0; i < pts.length; i++) {
    const lo = Math.max(0, i - radius);
    const hi = Math.min(pts.length - 1, i + radius);
    let sx = 0;
    let sy = 0;
    for (let k = lo; k <= hi; k++) {
      sx += pts[k].x;
      sy += pts[k].y;
    }
    const n = hi - lo + 1;
    out[i] = { x: sx / n, y: sy / n };
  }
  return out;
}

function distToSegment(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  if (l2 < 1e-6) return Math.hypot(p.x - a.x, p.y - a.y);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function distToLine(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) return Math.hypot(p.x - a.x, p.y - a.y);
  return Math.abs((p.x - a.x) * dy - (p.y - a.y) * dx) / len;
}

/** Ramer–Douglas–Peucker 折线简化，返回保留点下标（首尾必保留）。 */
function rdpIndices(pts: Point[], eps: number): number[] {
  if (pts.length <= 2) return pts.map((_, i) => i);
  let maxD = -1;
  let idx = 0;
  const a = pts[0];
  const b = pts[pts.length - 1];
  for (let i = 1; i < pts.length - 1; i++) {
    const d = distToLine(pts[i], a, b);
    if (d > maxD) {
      maxD = d;
      idx = i;
    }
  }
  if (maxD > eps) {
    const left = rdpIndices(pts.slice(0, idx + 1), eps);
    const right = rdpIndices(pts.slice(idx), eps);
    return [...left.slice(0, -1).map((i) => i), ...right.map((i) => i + idx)];
  }
  return [0, pts.length - 1];
}

function interiorAngle(prev: Point, v: Point, next: Point): number {
  const ax = prev.x - v.x;
  const ay = prev.y - v.y;
  const bx = next.x - v.x;
  const by = next.y - v.y;
  const la = Math.hypot(ax, ay);
  const lb = Math.hypot(bx, by);
  if (la < 1e-6 || lb < 1e-6) return 0;
  const c = Math.max(-1, Math.min(1, (ax * bx + ay * by) / (la * lb)));
  return (Math.acos(c) * 180) / Math.PI;
}

/**
 * Visvalingam–Whyatt 最小垂高消元：在闭合顶点环上反复删除「到相邻两顶点连线垂高最小」的点，
 * 直到剩 target 个候选顶点。边中间起笔伪顶点、收尾过冲小钩子的垂高极小，会被优先消掉；
 * 真正大角的顶点垂高很大，得以保留。
 */
function pruneRingToCount(verts: Point[], target: number): Point[] {
  const list = verts.slice();
  while (list.length > target) {
    let bestI = 0;
    let bestScore = Infinity;
    for (let i = 0; i < list.length; i++) {
      const prev = list[(i - 1 + list.length) % list.length];
      const cur = list[i];
      const next = list[(i + 1) % list.length];
      const d1 = Math.hypot(cur.x - prev.x, cur.y - prev.y);
      const d2 = Math.hypot(next.x - cur.x, next.y - cur.y);
      // 用垂高 + 短边惩罚，避免把极短毛刺段当作真角留下
      const h = distToLine(cur, prev, next);
      const score = h + Math.min(d1, d2) * 0.15;
      if (score < bestScore) {
        bestScore = score;
        bestI = i;
      }
    }
    list.splice(bestI, 1);
  }
  return list;
}

/** 主轴坐标系内对笔迹做最小二乘二次抛物线拟合 y = a·t² + b·t + c，返回抛物线矢距像素（|a|，即弧线弯曲拱高）。 */
function quadraticSagitta(pts: Point[], f: FitLine, mid: number, half: number): number {
  let q10 = 0, q20 = 0, q30 = 0, q40 = 0, y0 = 0, y1 = 0, y2 = 0;
  for (const p of pts) {
    const dx = p.x - f.cx;
    const dy = p.y - f.cy;
    const t = (dx * f.ux + dy * f.uy - mid) / half;
    const y = dx * -f.uy + dy * f.ux;
    const t2 = t * t;
    q10 += t;
    q20 += t2;
    q30 += t2 * t;
    q40 += t2 * t2;
    y0 += y;
    y1 += t * y;
    y2 += t2 * y;
  }
  const n = pts.length;
  const M = [
    [q40, q30, q20],
    [q30, q20, q10],
    [q20, q10, n],
  ];
  const rhs = [y2, y1, y0];
  // 3×3 高斯-约当消元求首系数 a
  for (let i = 0; i < 3; i++) {
    let piv = i;
    for (let r = i + 1; r < 3; r++) if (Math.abs(M[r][i]) > Math.abs(M[piv][i])) piv = r;
    [M[i], M[piv]] = [M[piv], M[i]];
    [rhs[i], rhs[piv]] = [rhs[piv], rhs[i]];
    const d = M[i][i];
    if (Math.abs(d) < 1e-9) continue;
    for (let r = 0; r < 3; r++) {
      if (r === i) continue;
      const k = M[r][i] / d;
      for (let c = 0; c < 3; c++) M[r][c] -= k * M[i][c];
      rhs[r] -= k * rhs[i];
    }
  }
  return Math.abs(rhs[0] / (M[0][0] || 1));
}

interface FitLine {
  cx: number;
  cy: number;
  ux: number;
  uy: number;
}

/** 对一组点做主轴最小二乘直线拟合。 */
function fitLine(points: Point[]): FitLine {
  let cx = 0;
  let cy = 0;
  for (const p of points) {
    cx += p.x;
    cy += p.y;
  }
  cx /= points.length;
  cy /= points.length;
  let sxx = 0;
  let syy = 0;
  let sxy = 0;
  for (const p of points) {
    const dx = p.x - cx;
    const dy = p.y - cy;
    sxx += dx * dx;
    syy += dy * dy;
    sxy += dx * dy;
  }
  const theta = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  return { cx, cy, ux: Math.cos(theta), uy: Math.sin(theta) };
}

function intersectLines(l1: FitLine, l2: FitLine): Point | null {
  const det = l1.ux * l2.uy - l1.uy * l2.ux;
  if (Math.abs(det) < 0.08) return null; // 两线夹角过小，交点不稳定
  const dx = l2.cx - l1.cx;
  const dy = l2.cy - l1.cy;
  const t = (dx * l2.uy - dy * l2.ux) / det;
  return { x: l1.cx + t * l1.ux, y: l1.cy + t * l1.uy };
}

/**
 * 闭合多边形边角精修：取每条边中段（20%～80%，避开手绘圆角拐角）的点拟合直线，
 * 相邻直线求交得到尖角顶点；若交点不稳定则回退原始顶点。
 */
function refinePolygonCorners(Q: Point[], verts: Point[]): Point[] {
  const n = verts.length;
  if (n < 3) return verts;
  const lines: (FitLine | null)[] = [];
  for (let i = 0; i < n; i++) {
    const a = verts[i];
    const b = verts[(i + 1) % n];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    const ux = dx / (len || 1);
    const uy = dy / (len || 1);
    const mid: Point[] = [];
    for (const p of Q) {
      const t = ((p.x - a.x) * ux + (p.y - a.y) * uy) / (len || 1);
      const d = distToLine(p, a, b);
      if (t >= 0.2 && t <= 0.8 && d <= Math.max(6, len * 0.1)) mid.push(p);
    }
    lines.push(mid.length >= 4 ? fitLine(mid) : null);
  }
  const out: Point[] = [];
  for (let i = 0; i < n; i++) {
    const prevLine = lines[(i - 1 + n) % n];
    const curLine = lines[i];
    const raw = verts[i];
    if (prevLine && curLine) {
      const hit = intersectLines(prevLine, curLine);
      const maxShift = Math.max(28, Math.hypot(curLine.cx - raw.x, curLine.cy - raw.y) * 0.8);
      if (hit && Math.hypot(hit.x - raw.x, hit.y - raw.y) <= maxShift) {
        out.push(hit);
        continue;
      }
    }
    out.push(raw);
  }
  return out;
}

/** 折线路径到闭合/开放多边形各边最短距离的 RMS 与 90 分位数。 */
function polyFitError(Q: Point[], verts: Point[], closed: boolean): { rms: number; p90: number } {
  const dists: number[] = [];
  const count = closed ? verts.length : verts.length - 1;
  for (const p of Q) {
    let best = Infinity;
    for (let i = 0; i < count; i++) {
      const a = verts[i];
      const b = verts[(i + 1) % verts.length];
      const d = distToSegment(p, a, b);
      if (d < best) best = d;
    }
    dists.push(best);
  }
  dists.sort((a, b) => a - b);
  let sq = 0;
  for (const d of dists) sq += d * d;
  const p90 = dists[Math.min(dists.length - 1, Math.floor(dists.length * 0.9))] ?? 0;
  return { rms: Math.sqrt(sq / dists.length), p90 };
}

/**
 * 识别画笔近似图形：直线、三角形、矩形/正方形、圆/椭圆。
 * 全部基于等弧长重采样后的笔迹计算；严格几何容差避免把弧线、折线、乱涂误判成标准图形。
 */
export function recognizePenShape(rawPts: Point[]): RecognizedShape | null {
  if (rawPts.length < 6) return null;
  const base = dedupe(rawPts, 1.5);
  if (base.length < 6) return null;

  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const p of base) {
    if (p.x < x0) x0 = p.x;
    if (p.y < y0) y0 = p.y;
    if (p.x > x1) x1 = p.x;
    if (p.y > y1) y1 = p.y;
  }
  const bw0 = x1 - x0;
  const bh0 = y1 - y0;
  if (Math.max(bw0, bh0) < 28 || Math.hypot(bw0, bh0) < 34) return null;

  // 先按包围盒对角线（不受抖动膨胀影响）确定步长重采样，再做小窗口平滑去除高频手抖
  const step0 = Math.max(2.5, Math.min(6, Math.hypot(bw0, bh0) / 110));
  const pts = smoothPolyline(resampleUniform(base, step0), 2);

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of pts) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  const bw = maxX - minX;
  const bh = maxY - minY;
  const diag = Math.hypot(bw, bh);
  const first = pts[0];
  const last = pts[pts.length - 1];
  const chord = Math.hypot(last.x - first.x, last.y - first.y);

  // 1) 直线：主轴方向垂向 RMS/最大偏离小 + 首尾段切线方向一致（弯 20° 的弧线首末切线差约 15°，直线 < 4°）
  if (chord >= 28) {
    const f = fitLine(pts);
    let pMin = Infinity;
    let pMax = -Infinity;
    let sqDev = 0;
    let maxDev = 0;
    for (const p of pts) {
      const dx = p.x - f.cx;
      const dy = p.y - f.cy;
      const proj = dx * f.ux + dy * f.uy;
      const perp = Math.abs(dx * -f.uy + dy * f.ux);
      if (proj < pMin) pMin = proj;
      if (proj > pMax) pMax = proj;
      sqDev += perp * perp;
      if (perp > maxDev) maxDev = perp;
    }
    const rms = Math.sqrt(sqDev / pts.length);
    // 二次拟合矢距判弧度：圆弧中段一致性弯曲产生稳定矢距；直线随机手抖拟合出的矢距接近 0
    const span = pMax - pMin;
    const sag = span >= 28 ? quadraticSagitta(pts, f, (pMin + pMax) / 2, span / 2) : 0;
    if (
      rms <= Math.max(2.6, chord * 0.018) &&
      maxDev <= Math.max(6, chord * 0.042) &&
      sag <= Math.max(1.25, chord * 0.022) &&
      span / chord >= 0.95
    ) {
      const flip = last.x - first.x < -1e-6 || (Math.abs(last.x - first.x) <= 1e-6 && last.y < first.y);
      const dirX = flip ? -f.ux : f.ux;
      const dirY = flip ? -f.uy : f.uy;
      return {
        type: "line",
        start: { x: f.cx + dirX * pMin, y: f.cy + dirY * pMin },
        end: { x: f.cx + dirX * pMax, y: f.cy + dirY * pMax },
      };
    }
  }

  // 闭合判定：在后半段笔迹中寻找与起点最接近的位置作为有效收口（自动裁掉收尾过冲多画的一截）
  const n = pts.length;
  let closeIdx = -1;
  let closeGap = Infinity;
  for (let i = Math.floor(n * 0.5); i < n; i++) {
    const d = Math.hypot(pts[i].x - first.x, pts[i].y - first.y);
    if (d < closeGap) {
      closeGap = d;
      closeIdx = i;
    }
  }
  const closeTol = Math.max(20, diag * 0.16);
  const isClosed = closeIdx > 8 && closeGap <= closeTol;

  if (isClosed) {
    // Q 为去掉过冲尾巴的闭合环（首尾相近）
    const Q = pts.slice(0, closeIdx + 1);
    const ringLen = pathLength(Q);

    // 2) 三角形：RDP 初步简化 → Visvalingam 最小垂高消元至 3 顶点 → 三边中段拟合直线求交 → 严格误差验证
    //    （直角/等腰/等边/钝角/任意旋转角、边中起笔、收尾过冲均适用；正方形强压为 3 边形时斜边偏离极大，不会误判）
    if (bw >= 26 && bh >= 26) {
      const eps = Math.max(2.8, diag * 0.024);
      const idxs = rdpIndices(Q, eps);
      let cand = idxs.map((i) => Q[i]);
      if (cand.length > 1 && Math.hypot(cand[cand.length - 1].x - first.x, cand[cand.length - 1].y - first.y) <= Math.max(eps * 1.5, 10)) {
        cand = cand.slice(0, -1);
      }
      if (cand.length >= 3) {
        const rawVerts = pruneRingToCount(cand, 3);
        const refined = refinePolygonCorners(Q, rawVerts);
        const angsOk = (vs: Point[]) =>
          [0, 1, 2].every((i) => {
            const ang = interiorAngle(vs[(i + 2) % 3], vs[i], vs[(i + 1) % 3]);
            return ang >= 20 && ang <= 140;
          });
        const sidesOk = (vs: Point[]) =>
          [0, 1, 2].every((i) => {
            const a = vs[i];
            const b = vs[(i + 1) % 3];
            return Math.hypot(b.x - a.x, b.y - a.y) >= 24;
          });
        const vs = angsOk(refined) && sidesOk(refined) ? refined : rawVerts;
        if (angsOk(vs) && sidesOk(vs)) {
          const { rms, p90 } = polyFitError(Q, vs, true);
          const counts = [0, 0, 0];
          for (const p of Q) {
            let bestI = 0;
            let bestD = Infinity;
            for (let i = 0; i < 3; i++) {
              const d = distToSegment(p, vs[i], vs[(i + 1) % 3]);
              if (d < bestD) {
                bestD = d;
                bestI = i;
              }
            }
            counts[bestI]++;
          }
          const coverageOk = counts.every((c) => c >= Q.length * 0.1);
          if (coverageOk && rms <= Math.max(3.2, diag * 0.03) && p90 <= Math.max(6.5, diag * 0.06)) {
            return { type: "triangle", pts: [vs[0], vs[1], vs[2]] };
          }
        }
      }
    }

    // 3) 矩形 / 正方形（先于圆判定，避免四边中部点落入椭圆归一化环带）：首尾闭合 + 四角覆盖 + 90% 点贴近四边
    if (bw >= 32 && bh >= 32 && chord <= Math.min(bw, bh) * 0.25 + 20) {
      const tolX = Math.max(7, bw * 0.085);
      const tolY = Math.max(7, bh * 0.085);
      let onEdge = 0;
      for (const p of Q) {
        const nearH =
          p.x >= minX - tolX && p.x <= maxX + tolX && (Math.abs(p.y - minY) <= tolY || Math.abs(p.y - maxY) <= tolY);
        const nearV =
          p.y >= minY - tolY && p.y <= maxY + tolY && (Math.abs(p.x - minX) <= tolX || Math.abs(p.x - maxX) <= tolX);
        if (nearH || nearV) onEdge++;
      }
      const corners: Point[] = [
        { x: minX, y: minY },
        { x: maxX, y: minY },
        { x: maxX, y: maxY },
        { x: minX, y: maxY },
      ];
      const cornerTol = Math.min(bw, bh) * 0.24 + 10;
      const allCornersHit = corners.every((c) => Q.some((p) => Math.hypot(p.x - c.x, p.y - c.y) <= cornerTol));
      if (onEdge / Q.length >= 0.9 && allCornersHit) {
        return { type: "rect", rect: { x: minX, y: minY, w: bw, h: bh } };
      }
    }

    // 4) 圆 / 椭圆：等弧长点贴合率 + 平均径向偏差 + 角度扇区覆盖 + 有效闭合周长比
    if (bw >= 28 && bh >= 28) {
      const cx = minX + bw / 2;
      const cy = minY + bh / 2;
      const rx = bw / 2;
      const ry = bh / 2;
      let onRim = 0;
      let sumAbsRhoDev = 0;
      const sectors = new Uint8Array(12);
      for (const p of Q) {
        const nx = (p.x - cx) / rx;
        const ny = (p.y - cy) / ry;
        const rho = Math.hypot(nx, ny);
        sumAbsRhoDev += Math.abs(rho - 1);
        if (Math.abs(rho - 1) <= 0.22) onRim++;
        let a = Math.atan2(ny, nx);
        if (a < 0) a += Math.PI * 2;
        sectors[Math.min(11, Math.floor((a / (Math.PI * 2)) * 12))] = 1;
      }
      const coverage = sectors.reduce<number>((acc, v) => acc + v, 0);
      const approxPerim = Math.PI * (3 * (rx + ry) - Math.sqrt((3 * rx + ry) * (rx + 3 * ry)));
      if (
        onRim / Q.length >= 0.85 &&
        sumAbsRhoDev / Q.length <= 0.13 &&
        coverage >= 10 &&
        ringLen >= approxPerim * 0.68 &&
        ringLen <= approxPerim * 1.45
      ) {
        const ratio = bw / bh;
        if (ratio >= 0.8 && ratio <= 1.25) {
          const d = (bw + bh) / 2;
          return { type: "ellipse", rect: { x: cx - d / 2, y: cy - d / 2, w: d, h: d } };
        }
        return { type: "ellipse", rect: { x: minX, y: minY, w: bw, h: bh } };
      }
    }
  }

  return null;
}

/** 把识别结果转成标准批注对象（id 由调用方决定，草稿用固定占位 id）。 */
export function recognizedToAnnotation(
  shape: RecognizedShape,
  color: string,
  width: number,
  id = "draft",
): Extract<Annotation, { kind: "rect" | "ellipse" | "pen" | "polygon" }> {
  switch (shape.type) {
    case "line":
      return { id, kind: "pen", pts: [shape.start, shape.end], color, width };
    case "ellipse":
      return { id, kind: "ellipse", rect: shape.rect, color, width };
    case "rect":
      return { id, kind: "rect", rect: shape.rect, color, width };
    case "triangle":
      return { id, kind: "polygon", pts: shape.pts.map((p) => ({ x: p.x, y: p.y })), closed: true, color, width };
  }
}
