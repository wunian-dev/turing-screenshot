import { useEffect, useRef } from "react";
import ReactDOM from "react-dom/client";
import { invoke } from "@tauri-apps/api/core";

window.addEventListener("contextmenu", (e) => e.preventDefault());

function LivePreview() {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  // 无边框纯画布实时预览：等比拉取后端缩略帧铺满预览窗（对标微信滚动截屏右侧预览）
  useEffect(() => {
    let alive = true;
    let busy = false;
    const tick = async () => {
      if (!alive || busy) return;
      const c = canvasRef.current;
      if (!c) return;
      busy = true;
      try {
        const dpr = window.devicePixelRatio || 1;
        const maxW = Math.max(120, Math.round((c.clientWidth || 296) * dpr));
        const maxH = Math.max(120, Math.round((c.clientHeight || 560) * dpr));
        const buf = await invoke<ArrayBuffer>("get_scroll_preview_frame", { maxW, maxH });
        if (!alive || !buf || buf.byteLength < 8) return;
        const dv = new DataView(buf);
        const tw = dv.getUint32(0, true);
        const th = dv.getUint32(4, true);
        if (tw === 0 || th === 0 || buf.byteLength < 8 + tw * th * 4) return;
        if (c.width !== tw || c.height !== th) {
          c.width = tw;
          c.height = th;
        }
        const ctx = c.getContext("2d");
        if (ctx) {
          const rgba = new Uint8ClampedArray(buf, 8, tw * th * 4);
          ctx.putImageData(new ImageData(rgba, tw, th), 0, 0);
        }
      } catch {
        /* 会话切换中短暂报错忽略 */
      } finally {
        busy = false;
      }
    };
    void tick();
    const poll = window.setInterval(() => void tick(), 120);
    return () => {
      alive = false;
      window.clearInterval(poll);
    };
  }, []);

  return (
    <canvas
      ref={canvasRef}
      style={{
        display: "block",
        width: "100vw",
        height: "100vh",
        objectFit: "contain",
        background: "#ffffff",
        margin: 0,
        padding: 0,
        border: "none",
      }}
    />
  );
}

ReactDOM.createRoot(document.getElementById("preview-root")!).render(<LivePreview />);
