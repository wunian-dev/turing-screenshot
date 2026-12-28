import { useLayoutEffect, useRef, useState } from "react";
import type { Rect } from "../../shared/selection";

const EMOJIS = [
  "😀", "😂", "🥹", "😍", "🤔", "😎",
  "🥳", "😭", "😡", "🤯", "😴", "🤗",
  "👍", "👎", "👏", "🙏", "💪", "✌️",
  "❤️", "💔", "🔥", "✨", "⭐", "✅",
  "❌", "⚠️", "❓", "❗", "💯", "🎉",
];

const GAP = 8;
const MARGIN = 8;

/** 读取功能条（含「表情」按钮）的矩形，用来确定弹窗紧贴功能条外侧的方向。 */
function measureToolbar(): { left: number; top: number; right: number; bottom: number } | null {
  const tb = document.querySelector<HTMLElement>(".toolbar");
  if (!tb) return null;
  const r = tb.getBoundingClientRect();
  return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
}

/**
 * 表情选择弹窗：直接沿「截取范围框 / 功能条」的外侧方向弹出（选完即消失，不判断遮挡）。
 * 方向规则：功能条在截取范围框下方 → 弹窗向上（功能条上方）；
 * 功能条在框上方 / 贴屏幕底（无下方空间）→ 弹窗向下（功能条下方）；
 * 水平方向与「表情」按钮对齐，并夹紧在屏幕内。
 */
export function EmojiPanel({ rect, onPick }: { rect: Rect; onPick: (e: string) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number; openUp: boolean } | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const compute = () => {
      const W = window.innerWidth;
      const H = window.innerHeight;
      const panelW = el.offsetWidth || 276;
      const panelH = el.offsetHeight || 188;
      const tb = measureToolbar();
      const tbBottom = tb ? tb.bottom : rect.y + rect.h;
      const tbTop = tb ? tb.top : rect.y + rect.h;

      // 方向：以功能条为锚点直接沿「截取范围框外侧」弹出，不判断遮挡：
      //   功能条在框下方（外侧）→ 面板向上，紧贴功能条上方；
      //   功能条在框上方/内部 → 面板向下，紧贴功能条下方。
      // 屏幕放不下时优先翻到另一侧（避免压住功能条导致无法操作），两侧都放不下再夹紧屏幕内。
      const tbIsBelowRect = tbTop >= rect.y + rect.h - 1;
      let openUp = tbIsBelowRect;
      let top = openUp ? tbTop - GAP - panelH : tbBottom + GAP;

      const fits = () => top >= MARGIN && top + panelH <= H - MARGIN;
      if (!fits()) {
        const flippedTop = openUp ? tbBottom + GAP : tbTop - GAP - panelH;
        const flippedFits = flippedTop >= MARGIN && flippedTop + panelH <= H - MARGIN;
        if (flippedFits) {
          openUp = !openUp;
          top = flippedTop;
        } else {
          top = Math.max(MARGIN, Math.min(H - panelH - MARGIN, top));
        }
      }

      // 水平：以「表情」按钮中心为基准
      const emojiBtn = Array.from(document.querySelectorAll<HTMLElement>(".toolbar .tb-btn")).find(
        (b) => b.querySelector(".tb-text")?.textContent?.trim() === "表情"
      );
      const anchorRect = emojiBtn ? emojiBtn.getBoundingClientRect() : tb;
      const anchorCx = anchorRect ? (anchorRect.left + anchorRect.right) / 2 : rect.x + rect.w / 2;
      const left = Math.max(MARGIN, Math.min(W - panelW - MARGIN, Math.round(anchorCx - panelW / 2)));

      setPos((prev) =>
        prev && prev.left === left && prev.top === top && prev.openUp === openUp ? prev : { left, top, openUp }
      );
    };
    compute();
    const raf = requestAnimationFrame(compute);
    window.addEventListener("resize", compute);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", compute);
    };
  }, [rect.x, rect.y, rect.w, rect.h]);

  return (
    <div
      ref={ref}
      className="emoji-panel"
      data-open={pos ? (pos.openUp ? "up" : "down") : undefined}
      style={pos ? { left: pos.left, top: pos.top } : { left: 0, top: 0, visibility: "hidden" }}
      onPointerDown={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div className="emoji-title">选择表情</div>
      <div className="emoji-grid">
        {EMOJIS.map((e) => (
          <button key={e} type="button" className="emoji-btn" onClick={() => onPick(e)} title={e}>
            {e}
          </button>
        ))}
      </div>
    </div>
  );
}
