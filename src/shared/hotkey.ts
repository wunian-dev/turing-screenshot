/** 快捷键显示格式化：把 Tauri 的 "Ctrl+Shift+A" 风格转成平台友好显示。 */
export function formatHotkey(h: string): string {
  return h
    .split("+")
    .map((s) => {
      const k = s.trim();
      if (/^ctrl$/i.test(k)) return "Ctrl";
      if (/^(shift)$/i.test(k)) return "Shift";
      if (/^(alt|option)$/i.test(k)) return "Alt";
      if (/^super$/i.test(k) || /^cmd$/i.test(k) || /^command$/i.test(k)) return "Win";
      return k.toUpperCase();
    })
    .join(" + ");
}
