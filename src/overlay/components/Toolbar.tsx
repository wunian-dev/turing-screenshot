import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { Rect } from "../../shared/selection";
import type { Tool } from "../../shared/annotation";
import appIconUrl from "../../assets/app-icon.png";
import {
  IconRect,
  IconPolygon,
  IconEllipse,
  IconEmoji,
  IconArrow,
  IconPen,
  IconMosaic,
  IconText,
  IconTranslate,
  IconOcr,
  IconScroll,
  IconUndo,
  IconSave,
  IconPin,
  IconClose,
  IconCheck,
} from "../../shared/icons";

const PRESET_COLORS = [
  "#ff2d55",
  "#ff9500",
  "#ffcc00",
  "#34c759",
  "#0a84ff",
  "#5e5ce6",
  "#ffffff",
  "#1c1c1e",
];

/** 微信图形/箭头/画笔选项面板：3 档线宽 + 6 个方形色块（精确取自微信面板色值）。 */
const SHAPE_SIZES = [2, 4, 7];
const SHAPE_COLORS = ["#10aeff", "#91d300", "#ffc300", "#4c4c4c", "#ffffff", "#fa5151"];

export interface ToolbarProps {
  rect: Rect;
  tool: Tool;
  color: string;
  lineWidth: number;
  fontSize: number;
  blockSize: number;
  canUndo: boolean;
  canRedo: boolean;
  onTool: (t: Tool) => void;
  onColor: (c: string) => void;
  onLineWidth: (n: number) => void;
  onFontSize: (n: number) => void;
  onBlockSize: (n: number) => void;
  onUndo: () => void;
  onRedo: () => void;
  onSave: () => void;
  onPin: () => void;
  onClose: () => void;
  onComplete: () => void;
  onTranslate: () => void;
  onOcr: () => void;
  onScroll: () => void;
  onEmojiPanel: () => void;
  /** 置顶窗口当前是否已裁剪过（用于隐藏滚动截屏按钮）。 */
  allowScroll: boolean;
  /** 已废弃：不再根据鼠标位置弹出功能条（保留字段仅为兼容现有调用方传参）。 */
  anchor?: { x: number; y: number } | null;
  /** 多边形边数（矩形工具按 Tab 切换到多边形时生效，Shift 锁定正多边形）。 */
  polySides?: number;
  onPolySides?: (sides: number) => void;
  /** 滚动截屏进行中：对标微信只保留「保存、退出、确定」，隐藏所有标注与工具按钮。 */
  scrollMode?: boolean;
  /** 置顶窗标注模式：提供移动/全部标注/翻译/OCR/撤销/保存/退出/完成，工具条停靠在置顶窗内部底部。 */
  pinMode?: boolean;
  /** 未配置翻译 API 时置灰「翻译」按钮。 */
  translateDisabled?: boolean;
  /** 三合一工作台模式：当前是否处于图上翻译视图。 */
  translateActive?: boolean;
  /** 三合一工作台模式：当前是否处于提取文字（左图右文）视图。 */
  ocrActive?: boolean;
  /** 可选：自定义「完成」按钮悬停提示文案（如本窗口已复制文本时提示不覆盖剪贴板）。 */
  completeTitle?: string;
}

function Btn({
  title,
  label,
  active,
  disabled,
  onClick,
  children,
  className,
}: {
  title: string;
  label: string;
  active?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
  className?: string;
}) {
  return (
    <button
      type="button"
      title={title}
      className={`tb-btn ${active ? "tb-active" : ""} ${className ?? ""}`}
      disabled={disabled}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
    >
      <span className="tb-ic">{children}</span>
      <span className="tb-text">{label}</span>
    </button>
  );
}

export function Toolbar(props: ToolbarProps) {
  const {
    rect,
    tool,
    color,
    lineWidth,
    fontSize,
    blockSize,
  } = props;
  const barRef = useRef<HTMLDivElement>(null);
  const optRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number; above: boolean }>({ left: 0, top: 0, above: true });
  const [optPos, setOptPos] = useState<{ left: number; top: number; show: boolean }>({ left: 0, top: 0, show: false });

  const scrollMode = !!props.scrollMode;
  const pinMode = !!props.pinMode;
  const isShapeTool = tool === "rect" || tool === "polygon" || tool === "ellipse" || tool === "arrow" || tool === "pen";
  const isPaint = isShapeTool || tool === "text";
  const isMosaic = tool === "mosaic";
  const isText = tool === "text";
  const showOptions = !scrollMode && (isPaint || isMosaic);

  const W0 = window.innerWidth;
  const H0 = window.innerHeight;
  const isFullScreen =
    rect.x <= 10 &&
    rect.y <= 10 &&
    rect.x + rect.w >= W0 - 10 &&
    rect.y + rect.h >= H0 - 10;

  // 工具条定位统一规则（不再根据鼠标位置决定方向或水平位置）：
  // 1) 置顶/翻译/提取文字工作台（pinMode）：白底卡片外下方居中。
  // 2) 普通截图与滚动截屏（含 scrollMode）：横向，优先放在截取范围下方外侧、右边缘与选框右边缘对齐（8px 间距）；
  //    仅当全屏/近似全屏或下方外围空间放不下时，退到截取范围内部右下角（右下各留 8px）。
  useLayoutEffect(() => {
    const el = barRef.current;
    if (!el) return;
    const W = window.innerWidth;
    const H = window.innerHeight;
    const bw = el.offsetWidth;
    const bh = el.offsetHeight;
    const GAP = 8;
    const M = 8;
    const clampL = (v: number) => Math.max(M, Math.min(W - bw - M, v));
    const clampT = (v: number) => Math.max(M, Math.min(H - bh - M, v));

    if (pinMode) {
      const left = Math.max(8, Math.min(W - bw - 8, Math.round((W - bw) / 2)));
      const top = Math.max(8, H - bh - 8);
      setPos({ left, top, above: false });
      return;
    }

    // 右边缘优先与选框右边缘对齐；选区窄且偏左导致条体比右侧空间宽时，水平方向夹紧在屏幕内，仍保持选框外下方
    const leftOutside = clampL(rect.x + rect.w - bw);
    const topOutside = rect.y + rect.h + GAP; // 选框下方外侧 8px
    const outsideFits = topOutside + bh <= H - M;
    if (outsideFits) {
      setPos({ left: leftOutside, top: topOutside, above: false });
      return;
    }

    const leftIn = clampL(rect.x + rect.w - bw - M);
    const topIn = clampT(rect.y + rect.h - bh - M);
    setPos({ left: leftIn, top: topIn, above: false });
  }, [rect.x, rect.y, rect.w, rect.h, props.allowScroll, scrollMode, pinMode]);

  // 选项面板（颜色/粗细/形状）顺功能条远离选框的外侧方向弹出：
  // 横条在选框上方 -> 选项在功能条上方；横条在下方 -> 选项在下方；
  // 竖条在左侧 -> 选项在左；竖条在右侧 -> 选项在右。
  // 全屏/接近全屏外侧没位置时不强求方向，退到屏幕内不压选框处；实在避不开才仅保证在屏幕内。
  useLayoutEffect(() => {
    if (!showOptions) {
      setOptPos((p) => (p.show ? { ...p, show: false } : p));
      return;
    }
    const W = window.innerWidth;
    const H = window.innerHeight;
    const barW = barRef.current?.offsetWidth ?? 48;
    const barH = barRef.current?.offsetHeight ?? 48;
    const ow = optRef.current?.offsetWidth ?? 300;
    const oh = optRef.current?.offsetHeight ?? 64;
    const M = 8;
    const GAP = 8;

    const clampL = (l: number) => Math.max(M, Math.min(W - ow - M, l));
    const clampT = (t: number) => Math.max(M, Math.min(H - oh - M, t));
    const overlapsSel = (l: number, t: number) => {
      // 选框内缩 2px 作为安全边距，紧邻外侧 8px 间隔不会被误判重叠
      const x0 = rect.x + 2;
      const y0 = rect.y + 2;
      const x1 = rect.x + rect.w - 2;
      const y1 = rect.y + rect.h - 2;
      return l < x1 && l + ow > x0 && t < y1 && t + oh > y0;
    };

    // 根据功能条实测位置判断它在选框哪一侧
    const barRight = pos.left + barW;
    const barBottom = pos.top + barH;
    let barSide: "top" | "bottom" | "left" | "right" | "inside" = "inside";
    if (!isFullScreen) {
      if (barBottom <= rect.y + 2) barSide = "top";
      else if (pos.top >= rect.y + rect.h - 2) barSide = "bottom";
      else if (barRight <= rect.x + 2) barSide = "left";
      else if (pos.left >= rect.x + rect.w - 2) barSide = "right";
    }

    const cx = pos.left + (barW - ow) / 2;
    const cands: { l: number; t: number }[] =
      barSide === "top"
        ? [
            { l: cx, t: pos.top - oh - GAP }, // 外侧：功能条上方
            { l: rect.x - ow - GAP, t: pos.top }, // 选框左侧外
            { l: rect.x + rect.w + GAP, t: pos.top }, // 选框右侧外
            { l: cx, t: pos.top + barH + GAP }, // 次选（若不与选框重叠）
          ]
        : barSide === "bottom"
          ? [
              { l: cx, t: pos.top + barH + GAP }, // 外侧：功能条下方
              { l: rect.x - ow - GAP, t: pos.top },
              { l: rect.x + rect.w + GAP, t: pos.top },
              { l: cx, t: pos.top - oh - GAP },
            ]
          : barSide === "left"
            ? [
                { l: pos.left - ow - GAP, t: pos.top }, // 外侧：竖条左侧
                { l: pos.left + barW - ow, t: pos.top - oh - GAP },
                { l: pos.left + barW - ow, t: pos.top + barH + GAP },
                { l: pos.left + barW + GAP, t: pos.top },
              ]
            : barSide === "right"
              ? [
                  { l: pos.left + barW + GAP, t: pos.top }, // 外侧：竖条右侧
                  { l: cx, t: pos.top - oh - GAP },
                  { l: cx, t: pos.top + barH + GAP },
                  { l: pos.left - ow - GAP, t: pos.top },
                ]
              : [
                  { l: cx, t: pos.top - oh - GAP },
                  { l: cx, t: pos.top + barH + GAP },
                ];

    const clamped = cands.map((c) => ({ left: clampL(c.l), top: clampT(c.t) }));
    const chosen =
      barSide === "inside"
        ? clamped[0]
        : (clamped.find((c) => !overlapsSel(c.left, c.top)) ?? clamped[0]);
    setOptPos({ left: chosen.left, top: chosen.top, show: true });
  }, [showOptions, pos.left, pos.top, tool, isFullScreen, rect.x, rect.y, rect.w, rect.h, pinMode]);

  useEffect(() => {
    // 工具切换时同步隐藏面板
    if (!showOptions) setOptPos((p) => ({ ...p, show: false }));
  }, [showOptions]);

  const activeColor = color;
  const stop = (e: React.SyntheticEvent) => e.stopPropagation();

  return (
    <>
      <div
        ref={barRef}
        className={`toolbar${pinMode ? " toolbar-pin" : ""}`}
        data-above={pos.above ? "1" : "0"}
        data-vertical="0"
        style={{ left: pos.left, top: pos.top }}
        onPointerDown={stop}
        onMouseDown={stop}
      >
        <span className="tb-brand" title="图灵截屏" aria-hidden="true">
          <img src={appIconUrl} alt="" draggable={false} />
        </span>
        <span className="tb-sep tb-sep-brand" />
        {pinMode && (
          <>
            <Btn title="移动窗口 / 拖动置顶图 (V)" label="移动" active={tool === "select"} onClick={() => props.onTool("select")}>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 3v18M3 12h18M12 3l-3 3M12 3l3 3M12 21l-3-3M12 21l3-3M3 12l3-3M3 12l3 3M21 12l-3-3M21 12l-3 3" />
              </svg>
            </Btn>
            <span className="tb-sep" />
          </>
        )}
        {scrollMode ? (
          <>
            <Btn title="保存 (Ctrl+S)" label="保存" onClick={props.onSave}>
              <IconSave />
            </Btn>
            <span className="tb-sep" />
            <Btn title="退出 (Esc)" label="退出" onClick={props.onClose} className="tb-exit">
              <IconClose />
            </Btn>
            <Btn title="完成 (Enter)" label="确定" className="tb-done" onClick={props.onComplete}>
              <IconCheck />
            </Btn>
          </>
        ) : (
          <>
        <Btn
          title={
            tool === "polygon"
              ? "多边形（按 Tab 切回矩形；按住 Shift 拖动绘制正多边形）"
              : "矩形 (R)（按 Tab 切换多边形；按住 Shift 拖动绘制正方形）"
          }
          label={tool === "polygon" ? "多边形" : "矩形"}
          active={tool === "rect" || tool === "polygon"}
          onClick={() => props.onTool("rect")}
        >
          {tool === "polygon" ? <IconPolygon /> : <IconRect />}
        </Btn>
        <Btn
          title="圆形 (O)：拖动绘制椭圆，按住 Shift 拖动绘制正圆"
          label="圆形"
          active={tool === "ellipse"}
          onClick={() => props.onTool("ellipse")}
        >
          <IconEllipse />
        </Btn>
        <Btn
          title="表情 (E)"
          label="表情"
          active={tool === "emoji"}
          onClick={() => {
            props.onTool("emoji");
            props.onEmojiPanel();
          }}
        >
          <IconEmoji />
        </Btn>
        <Btn title="箭头 (A)" label="箭头" active={tool === "arrow"} onClick={() => props.onTool("arrow")}>
          <IconArrow />
        </Btn>
        <Btn title="画笔 (P)" label="画笔" active={tool === "pen"} onClick={() => props.onTool("pen")}>
          <IconPen />
        </Btn>
        <Btn title="马赛克 (M)" label="马赛克" active={tool === "mosaic"} onClick={() => props.onTool("mosaic")}>
          <IconMosaic />
        </Btn>
        <Btn title="文字 (T)" label="文字" active={tool === "text"} onClick={() => props.onTool("text")}>
          <IconText />
        </Btn>

        <span className="tb-sep" />

        <Btn
          title={props.translateDisabled ? "翻译不可用" : "翻译（未配置 API 时自动使用免费公共翻译，在原图上显示译文，再点切回原图）"}
          label="翻译"
          active={!!props.translateActive}
          disabled={!!props.translateDisabled}
          onClick={props.onTranslate}
        >
          <IconTranslate />
        </Btn>
        <Btn title="提取文字 (OCR)（左侧原图右侧全文，再次点击切回原图）" label="提取文字" active={!!props.ocrActive} onClick={props.onOcr}>
          <IconOcr />
        </Btn>
        {props.allowScroll && !pinMode && (
          <Btn title="滚动截屏" label="滚动截屏" onClick={props.onScroll}>
            <IconScroll />
          </Btn>
        )}

        <span className="tb-sep" />

        <Btn title="撤销 (Ctrl+Z)" label="撤销" disabled={!props.canUndo} onClick={props.onUndo}>
          <IconUndo />
        </Btn>
        <Btn title="保存 (Ctrl+S)" label="保存" onClick={props.onSave}>
          <IconSave />
        </Btn>
        {!pinMode && (
          <Btn title="置顶在桌面" label="置顶" onClick={props.onPin}>
            <IconPin />
          </Btn>
        )}
        <Btn title="退出 (Esc)" label="退出" onClick={props.onClose} className="tb-exit">
          <IconClose />
        </Btn>
        <Btn
          title={props.completeTitle ?? (pinMode ? "完成（复制标注图到剪贴板，Enter）" : "完成 (Enter)")}
          label="完成"
          className="tb-done"
          onClick={props.onComplete}
        >
          <IconCheck />
        </Btn>
          </>
        )}
      </div>

      {showOptions && (
        <div
          ref={optRef}
          className={`tool-options${isShapeTool ? " tool-options-compact" : ""}`}
          style={{ left: optPos.left, top: optPos.top, opacity: optPos.show ? 1 : 0 }}
          onPointerDown={stop}
          onMouseDown={stop}
        >
          {tool === "polygon" && props.onPolySides && (
            <div className="opt-row">
              <span className="opt-label">边数</span>
              <div className="seg-group">
                {[3, 4, 5, 6, 8].map((n) => (
                  <button
                    key={n}
                    type="button"
                    style={{ padding: "6px 10px" }}
                    className={`seg-btn ${(props.polySides ?? 5) === n ? "seg-on" : ""}`}
                    onClick={() => props.onPolySides?.(n)}
                  >
                    {n}
                  </button>
                ))}
              </div>
              <span className="opt-value">Tab 切回矩形 · Shift 正多边形</span>
            </div>
          )}
          {isShapeTool ? (
            <div className="opt-row shape-opt-row">
              <div className="line-sizes">
                {SHAPE_SIZES.map((sz, i) => {
                  const on = lineWidth === sz;
                  return (
                    <button
                      key={sz}
                      type="button"
                      className={`size-dot-btn ${on ? "size-on" : ""}`}
                      title={`${["细线", "中线", "粗线"][i]} (${sz}px)`}
                      onClick={() => props.onLineWidth(sz)}
                    >
                      <span className="size-dot-inner" style={{ width: [5, 9, 13][i], height: [5, 9, 13][i] }} />
                    </button>
                  );
                })}
              </div>
              <span className="opt-vsep" />
              <div className="swatch-sq-list">
                {SHAPE_COLORS.map((c) => {
                  const on = activeColor.toLowerCase() === c.toLowerCase();
                  return (
                    <button
                      key={c}
                      type="button"
                      className={`swatch-sq-wrap ${on ? "swatch-sq-on" : ""}`}
                      title={c}
                      onClick={() => props.onColor(c)}
                    >
                      <span
                        className="swatch-sq"
                        style={{ background: c, borderColor: c === "#ffffff" ? "rgba(0,0,0,0.18)" : "transparent" }}
                      />
                    </button>
                  );
                })}
              </div>
            </div>
          ) : (
            <>
          <div className="opt-row">
            <span className="opt-label">{isMosaic ? "色块" : "颜色"}</span>
            {isMosaic ? (
              <input
                type="range"
                min={4}
                max={30}
                value={blockSize}
                onChange={(e) => props.onBlockSize(+e.target.value)}
              />
            ) : (
              <div className="swatches">
                {PRESET_COLORS.map((c) => (
                  <button
                    key={c}
                    type="button"
                    title={c}
                    className={`swatch ${activeColor.toLowerCase() === c.toLowerCase() ? "swatch-active" : ""}`}
                    style={{ background: c }}
                    onClick={() => props.onColor(c)}
                  />
                ))}
                <input
                  type="color"
                  className="color-input"
                  value={activeColor}
                  onChange={(e) => props.onColor(e.target.value)}
                  title="自定义颜色"
                />
              </div>
            )}
          </div>
          {!isMosaic && (
            <div className="opt-row">
              <span className="opt-label">粗细</span>
              {isText ? (
                <input
                  type="range"
                  min={12}
                  max={72}
                  step={2}
                  value={fontSize}
                  onChange={(e) => props.onFontSize(+e.target.value)}
                />
              ) : (
                <input
                  type="range"
                  min={1}
                  max={12}
                  value={lineWidth}
                  onChange={(e) => props.onLineWidth(+e.target.value)}
                />
              )}
              <span className="opt-value">{isText ? `${fontSize}px` : `${lineWidth}px`}</span>
            </div>
          )}
          {isMosaic && <span className="opt-value">{blockSize}px</span>}
            </>
          )}
        </div>
      )}
    </>
  );
}
