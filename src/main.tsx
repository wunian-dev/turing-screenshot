import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./styles.css";

// 桌面软件不提供浏览器原生右键菜单。
document.addEventListener("contextmenu", (event) => event.preventDefault());

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
