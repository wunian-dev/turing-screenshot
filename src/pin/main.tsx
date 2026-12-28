import React from "react";
import ReactDOM from "react-dom/client";
import PinApp from "./PinApp";
// 复用覆盖窗的功能条、选项面板、表情面板、文字输入框与通知样式；pin.css 放最后覆盖窗口基础样式
import "../overlay/overlay.css";
import "./pin.css";

// 仅显示应用自定义菜单，禁用 WebView 原生右键菜单。
document.addEventListener("contextmenu", (event) => event.preventDefault());

ReactDOM.createRoot(document.getElementById("pin-root")!).render(
  <React.StrictMode>
    <PinApp />
  </React.StrictMode>
);
