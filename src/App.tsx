import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { Settings } from "./shared/ipc";
import { formatHotkey } from "./shared/hotkey";
import { IconCamera, IconSettings, IconCheck, IconPin, IconUndo, IconClose, IconMinimize } from "./shared/icons";
import appIconUrl from "./assets/app-icon.png";
import "./styles.css";

const DEFAULT_SETTINGS: Settings = {
  hotkey: "Ctrl+Shift+A",
  autostart: false,
  save_dir: null,
  color: "#ff2d55",
  line_width: 3,
  scroll_step: 3,
  scroll_max_frames: 30,
  translate_endpoint: null,
  translate_key: null,
  translate_model: null,
};

export default function App() {
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS);
  const [autostart, setAutostart] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ text: string; kind: "ok" | "err" } | null>(null);
  const [lastCapture, setLastCapture] = useState<number | null>(null);
  const [featuresOpen, setFeaturesOpen] = useState(false);
  const appWin = getCurrentWindow();

  useEffect(() => {
    let disposed = false;
    // 前端就绪后请后端显示主窗（避免在 setup 阶段 show 被事件循环覆盖）。
    const showMain = () => {
      void invoke("show_main_frontend").catch((e) => console.error("显示主窗失败", e));
    };
    showMain();
    const t = window.setTimeout(showMain, 700);

    const un = listen<number>("capture-timing", (e) => {
      if (disposed) return;
      setLastCapture(e.payload);
      setMsg({ text: `截图覆盖窗已打开（耗时 ${e.payload}ms）`, kind: "ok" });
    });
    const unFail = listen<{ error?: string }>("capture-failed", (e) => {
      if (disposed) return;
      const err = e.payload?.error ?? "未知错误";
      setLastCapture(null);
      setMsg({ text: `抓屏失败：${err}`, kind: "err" });
    });

    void (async () => {
      try {
        const s = await invoke<Settings>("get_settings");
        if (disposed) return;
        setSettings(s);
        const auto = await invoke<boolean>("get_autostart");
        if (!disposed) setAutostart(auto);
      } catch (e) {
        console.error("载入设置失败", e);
      } finally {
        if (!disposed) setLoaded(true);
      }
    })();

    return () => {
      disposed = true;
      window.clearTimeout(t);
      void un.then((f) => f()).catch(() => {});
      void unFail.then((f) => f()).catch(() => {});
    };
  }, []);

  const flash = useCallback((text: string, kind: "ok" | "err" = "ok") => {
    setMsg({ text, kind });
    window.setTimeout(() => setMsg(null), 3500);
  }, []);

  const startCapture = async () => {
    setBusy(true);
    try {
      const cost = await invoke<number>("trigger_capture");
      setLastCapture(cost);
      // 截图时主窗已被隐藏
    } catch (e) {
      flash(`启动截图失败：${e}`, "err");
    } finally {
      setBusy(false);
    }
  };

  const toggleAutostart = async (enabled: boolean) => {
    setBusy(true);
    try {
      const real = await invoke<boolean>("set_autostart", { enabled });
      setAutostart(real);
      setSettings((s) => ({ ...s, autostart: real }));
      flash(real ? "已开启开机自启（写入当前用户启动项）" : "已关闭开机自启");
    } catch (e) {
      flash(`设置自启失败：${e}`, "err");
    } finally {
      setBusy(false);
    }
  };

  const saveSettings = async (patch: Partial<Settings>) => {
    const next = { ...settings, ...patch };
    setSettings(next);
    setBusy(true);
    try {
      await invoke<Settings>("save_settings", { settings: next });
      flash("设置已保存");
    } catch (e) {
      flash(`保存设置失败：${e}`, "err");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="app">
      <header className="app-header self-drawn-header" data-tauri-drag-region>
        <div className="brand" data-tauri-drag-region>
          <div className="brand-mark">
            <img src={appIconUrl} alt="图灵截屏 图标" draggable={false} />
          </div>
          <div className="brand-text">
            <div className="brand-title" data-tauri-drag-region>
              图灵截屏
            </div>
            <div className="brand-sub" data-tauri-drag-region>
              Tauri 2 · 微信级截图体验
            </div>
          </div>
        </div>
        <div className="header-actions">
          <button className="btn btn-ghost" onClick={() => appWin.hide()} title="隐藏到托盘（关闭窗口同样会隐藏）">
            隐藏到托盘
          </button>
          <div className="window-controls">
            <button
              className="win-ctrl"
              onClick={() => void appWin.minimize()}
              title="最小化"
              aria-label="最小化"
            >
              <IconMinimize />
            </button>
            <button
              className="win-ctrl win-ctrl-close"
              onClick={() => void appWin.close()}
              title="隐藏到托盘（关闭窗口同样会隐藏）"
              aria-label="关闭"
            >
              <IconClose />
            </button>
          </div>
        </div>
      </header>

      <main className="app-main">
        <section className="card hero">
          <div className="hero-text">
            <h2>随时截图</h2>
            <p>
              按 <kbd>{formatHotkey(settings.hotkey)}</kbd> 或点击下方按钮开始截图。
              在选区上悬停可自动识别窗口边界，单击锁定；拖动即可自由框选。
            </p>
            <div className="hero-actions">
              <button className="btn btn-primary" disabled={busy} onClick={startCapture}>
                <IconCamera />
                <span>开始截图</span>
              </button>
              <span className="hint">也可左键单击托盘图标</span>
            </div>
          </div>
          <div className="hero-stats">
            <Stat label="上次覆盖窗打开" value={lastCapture !== null ? `${lastCapture} ms` : "—"} />
            <Stat label="托盘常驻" value="已启用" tone="ok" />
            <Stat label="后台占用" value="仅 Rust 进程" tone="ok" />
          </div>
        </section>

        <section className="card">
          <div className="card-head">
            <IconSettings />
            <h3>设置</h3>
          </div>

          <div className="setting-row">
            <div className="setting-info">
              <div className="setting-title">截图快捷键</div>
              <div className="setting-desc">全局生效；点击输入框后按下新组合键即可录制。</div>
            </div>
            <HotkeyRecorder
              value={settings.hotkey}
              onCommit={(hotkey) => saveSettings({ hotkey })}
            />
          </div>

          <div className="setting-row">
            <div className="setting-info">
              <div className="setting-title">开机自启</div>
              <div className="setting-desc">
                通过当前用户启动项实现；开启后开机自动驻留托盘（{autostart ? "当前已开启" : "当前已关闭"}）。
              </div>
            </div>
            <button
              className={`switch ${autostart ? "switch-on" : ""}`}
              role="switch"
              aria-checked={autostart}
              disabled={busy || !loaded}
              onClick={() => toggleAutostart(!autostart)}
              title={autostart ? "点击关闭开机自启" : "点击开启开机自启"}
            >
              <span className="switch-thumb" />
            </button>
          </div>

          <div className="setting-row">
            <div className="setting-info">
              <div className="setting-title">默认标注颜色</div>
              <div className="setting-desc">新截图中的矩形、椭圆、画笔与文字默认使用该颜色。</div>
            </div>
            <input
              type="color"
              className="color-picker"
              value={settings.color}
              onChange={(e) => saveSettings({ color: e.target.value })}
            />
          </div>

          <div className="setting-row">
            <div className="setting-info">
              <div className="setting-title">默认描边粗细</div>
              <div className="setting-desc">范围 1–12px。</div>
            </div>
            <div className="range-wrap">
              <input
                type="range"
                min={1}
                max={12}
                value={settings.line_width}
                onChange={(e) => saveSettings({ line_width: +e.target.value })}
              />
              <span className="range-value">{settings.line_width}px</span>
            </div>
          </div>

          <div className="setting-row">
            <div className="setting-info">
              <div className="setting-title">翻译服务（可选）</div>
              <div className="setting-desc">
                软件已内置免费翻译功能，可直接使用；如需更好的翻译质量，请填写 OpenAI 兼容的 chat/completions 接口地址与密钥接入自己的 API。
              </div>
            </div>
            <div className="stack">
              <input
                className="text-input"
                placeholder="https://api.openai.com/v1/chat/completions"
                value={settings.translate_endpoint ?? ""}
                onChange={(e) => setSettings((s) => ({ ...s, translate_endpoint: e.target.value || null }))}
                onBlur={(e) => saveSettings({ translate_endpoint: e.target.value || null })}
              />
              <div className="stack-row">
                <input
                  className="text-input"
                  placeholder="API Key"
                  value={settings.translate_key ?? ""}
                  onChange={(e) => setSettings((s) => ({ ...s, translate_key: e.target.value || null }))}
                  onBlur={(e) => saveSettings({ translate_key: e.target.value || null })}
                />
                <input
                  className="text-input"
                  placeholder="模型（如 gpt-4o-mini）"
                  value={settings.translate_model ?? ""}
                  onChange={(e) => setSettings((s) => ({ ...s, translate_model: e.target.value || null }))}
                  onBlur={(e) => saveSettings({ translate_model: e.target.value || null })}
                />
              </div>
            </div>
          </div>
        </section>

        <section className="card">
          <button
            type="button"
            className={`card-head card-head-toggle ${featuresOpen ? "" : "collapsed"}`}
            onClick={() => setFeaturesOpen((v) => !v)}
            aria-expanded={featuresOpen}
            aria-controls="feature-overview-body"
          >
            <IconPin />
            <h3>功能一览</h3>
            <span className="collapse-meta">标注 · 图形识别 · 弹窗规则 · 快捷键</span>
            <svg
              className={`chevron ${featuresOpen ? "chevron-open" : ""}`}
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M9 6l6 6-6 6" />
            </svg>
          </button>

          {featuresOpen && (
            <div id="feature-overview-body" className="collapse-body">
              <div className="sub-head">常用功能</div>
              <div className="feature-grid">
                <Feature icon={<IconUndo />} title="标注与移动" desc="矩形 / 多边形 / 圆形 / 表情 / 箭头 / 画笔 / 马赛克 / 文字；任意工具下按住已画元素即可拖动，支持多步撤销重做" />
                <Feature title="矩形 ↔ 多边形" desc="选中矩形工具后按 Tab 切换为多边形，选项面板可设 3 / 4 / 5 / 6 / 8 边；按住 Shift 拖动绘制正多边形" />
                <Feature title="圆形与正圆" desc="「圆形」工具直接拖动绘制椭圆，按住 Shift 拖动绘制正圆（原椭圆/正圆切换按钮已合并移除）" />
                <Feature title="画笔图形识别" desc="画笔按住 Shift 画近似图形，停顿 0.5 秒以上自动吸附为标准直线、三角形、矩形、圆或椭圆；继续移动即解除，松开 Shift 恢复手绘" />
                <Feature title="置顶 / 翻译 / 提取文字弹窗" desc="三种弹窗统一尺寸规则：选区面积小于屏幕 1/6 或大于 1/2 时，等比调整为屏幕 1/3 大小（比例不变，居中且防越界）；介于 1/6～1/2 时保持原选区大小" />
                <Feature title="提取文字与翻译" desc="离线 OCR（Windows.Media.Ocr）左图右文对照，可框选局部文字复制；翻译在原图上直接叠加译文，再次点击切回原图（支持配置 API）" />
                <Feature title="滚动截屏" desc="自动滚轮采集拼接；不可用时提供手动逐帧模式，滚动中仅保留保存 / 退出 / 确定" />
                <Feature title="置顶与完成" desc="置顶窗口始终保持在桌面最前（Win+D 仍可见）；完成默认复制到系统剪贴板，可在任意位置 Ctrl+V 粘贴" />
              </div>

              <div className="sub-head">快捷键说明</div>
              <ShortcutGroup
                title="全局与框选（截图覆盖窗）"
                items={[
                  { keys: [formatHotkey(settings.hotkey)], desc: "全局开始截图（也可单击托盘图标或点「开始截图」）" },
                  { keys: ["拖动"], desc: "自由框选；鼠标悬停自动识别窗口边界，单击锁定" },
                  { keys: ["双击选区"], desc: "在选区空白处双击直接完成并复制（点在批注上不触发）" },
                  { keys: ["← / ↑ / ↓ / →"], desc: "微调选区位置 1px" },
                  { keys: ["Shift+方向键"], desc: "微调选区位置 10px" },
                  { keys: ["Enter", "Space"], desc: "完成并复制到剪贴板（滚动截屏中 Enter 结束拼接并复制）" },
                  { keys: ["Esc", "鼠标右键"], desc: "取消本次截图（Esc 始终可紧急退出）" },
                  { keys: ["Ctrl+A"], desc: "退出截图覆盖窗" },
                ]}
              />
              <ShortcutGroup
                title="工具切换（覆盖窗 / 置顶 / 翻译 / 提取文字通用）"
                items={[
                  { keys: ["V"], desc: "移动 / 选择工具" },
                  { keys: ["R"], desc: "矩形工具（再按 Tab 切多边形）" },
                  { keys: ["Tab"], desc: "矩形工具激活时：矩形 ↔ 多边形互相切换" },
                  { keys: ["O"], desc: "圆形工具（Shift 画正圆）" },
                  { keys: ["E"], desc: "表情工具（弹出表情选择面板）" },
                  { keys: ["A"], desc: "箭头工具" },
                  { keys: ["P"], desc: "画笔工具" },
                  { keys: ["M"], desc: "马赛克工具" },
                  { keys: ["T"], desc: "文字工具" },
                ]}
              />
              <ShortcutGroup
                title="绘制与编辑"
                items={[
                  { keys: ["Shift+拖动"], desc: "圆形工具画正圆；多边形工具画正多边形（不超出选框）" },
                  { keys: ["Shift+画笔停顿"], desc: "按住 Shift 用画笔绘制并停顿 ≥0.5 秒，自动吸附标准图形" },
                  { keys: ["Ctrl+Z"], desc: "撤销上一步标注" },
                  { keys: ["Ctrl+Shift+Z", "Ctrl+Y"], desc: "重做" },
                  { keys: ["按住批注拖动"], desc: "无需切回移动工具，鼠标放到已画好的元素上即可按住拖走" },
                ]}
              />
              <ShortcutGroup
                title="置顶 / 翻译 / 提取文字窗口专用"
                items={[
                  { keys: ["Enter"], desc: "完成：复制标注图到剪贴板；提取文字视图下复制 OCR 文字" },
                  { keys: ["Ctrl+C"], desc: "复制图片；提取文字视图下优先复制选中片段，否则复制全文" },
                  { keys: ["Ctrl+S"], desc: "保存当前图片为文件" },
                  { keys: ["Esc"], desc: "逐级退出：翻译/OCR 视图切回原图 → 切回移动工具 → 关闭窗口" },
                ]}
              />
            </div>
          )}
        </section>
      </main>

      {msg && (
        <div className={`toast toast-${msg.kind}`}>
          {msg.kind === "ok" && <IconCheck />}
          <span>{msg.text}</span>
        </div>
      )}
    </div>
  );
}

function Stat({ label, value, tone }: { label: string; value: string; tone?: "ok" }) {
  return (
    <div className="stat">
      <div className={`stat-value ${tone === "ok" ? "stat-ok" : ""}`}>{value}</div>
      <div className="stat-label">{label}</div>
    </div>
  );
}

function Feature({ icon, title, desc }: { icon?: React.ReactNode; title: string; desc: string }) {
  return (
    <div className="feature">
      <div className="feature-icon">{icon ?? "✓"}</div>
      <div>
        <div className="feature-title">{title}</div>
        <div className="feature-desc">{desc}</div>
      </div>
    </div>
  );
}

function ShortcutGroup({ title, items }: { title: string; items: { keys: string[]; desc: string }[] }) {
  return (
    <div className="shortcut-group">
      <div className="shortcut-group-title">{title}</div>
      <div className="shortcut-grid">
        {items.map((it) => (
          <div className="shortcut-row" key={`${title}-${it.desc}`}>
            <div className="shortcut-keys">
              {it.keys.map((combo, i) => (
                <span className="key-unit" key={i}>
                  {i > 0 && <span className="key-plus">或</span>}
                  {combo.split("+").map((part, j) => (
                    <span className="key-unit" key={j}>
                      {j > 0 && <span className="key-plus">+</span>}
                      <kbd className="kbd">{part}</kbd>
                    </span>
                  ))}
                </span>
              ))}
            </div>
            <div className="shortcut-desc">{it.desc}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

/** 快捷键录制输入框：聚焦后按下组合键，Enter/失焦提交。 */
function HotkeyRecorder({
  value,
  onCommit,
}: {
  value: string;
  onCommit: (hotkey: string) => void;
}) {
  const [recording, setRecording] = useState<string | null>(null);

  const normalize = (e: React.KeyboardEvent): string | null => {
    const key = e.key;
    if (["Control", "Shift", "Alt", "Meta", "OS"].includes(key)) return null;
    if (key === "Escape") return null;
    const parts: string[] = [];
    if (e.ctrlKey) parts.push("Ctrl");
    if (e.shiftKey) parts.push("Shift");
    if (e.altKey) parts.push("Alt");
    if (e.metaKey) parts.push("Super");
    let k = key;
    if (key === " ") k = "Space";
    else if (key.startsWith("Arrow")) k = key.replace("Arrow", "");
    else if (key.length === 1) k = key.toUpperCase();
    parts.push(k);
    return parts.join("+");
  };

  return (
    <div className="hotkey-wrap">
      <input
        className={`text-input hotkey-input ${recording ? "recording" : ""}`}
        readOnly
        value={recording ?? formatHotkey(value)}
        placeholder="按下组合键"
        onFocus={() => setRecording("")}
        onBlur={() => setRecording(null)}
        onKeyDown={(e) => {
          e.preventDefault();
          e.stopPropagation();
          if (e.key === "Enter") {
            (e.target as HTMLInputElement).blur();
            return;
          }
          if (e.key === "Escape") {
            (e.target as HTMLInputElement).blur();
            return;
          }
          const combo = normalize(e);
          if (combo) setRecording(combo);
        }}
      />
      {recording !== null && (
        <button
          className="btn btn-small"
          onMouseDown={(e) => {
            e.preventDefault();
            if (recording && recording !== value) onCommit(recording);
            setRecording(null);
            (e.target as HTMLElement).closest(".hotkey-wrap")?.querySelector("input")?.blur();
          }}
        >
          保存
        </button>
      )}
    </div>
  );
}
