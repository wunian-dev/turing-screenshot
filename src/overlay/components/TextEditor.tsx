import { useEffect, useRef } from "react";
import type { Rect } from "../../shared/selection";

export function TextEditor({
  rect,
  local,
  color,
  fontSize,
  onCommit,
  onCancel,
}: {
  rect: Rect;
  local: { x: number; y: number };
  color: string;
  fontSize: number;
  onCommit: (text: string) => void;
  onCancel: () => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const settledRef = useRef(false);

  useEffect(() => {
    ref.current?.focus();
  }, []);

  const finish = (commit: boolean, value: string) => {
    if (settledRef.current) return;
    settledRef.current = true;
    if (commit && value.trim()) onCommit(value);
    else onCancel();
  };

  return (
    <input
      ref={ref}
      className="text-editor"
      autoFocus
      placeholder="输入文字…（Enter 确认，Esc 取消）"
      style={{
        left: rect.x + local.x,
        top: rect.y + local.y,
        color,
        fontSize,
        fontWeight: 600,
      }}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") {
          e.preventDefault();
          finish(true, e.currentTarget.value);
        } else if (e.key === "Escape") {
          e.preventDefault();
          finish(false, "");
        }
      }}
      onBlur={(e) => {
        finish(true, e.target.value);
      }}
      onPointerDown={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
    />
  );
}
