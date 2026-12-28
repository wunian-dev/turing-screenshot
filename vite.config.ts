import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Tauri 2 开发配置：固定端口，供 tauri.conf.json 的 devUrl 使用
export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  // 保证 React / ReactDOM / JSX runtime 共享同一份预构建模块，避免重复 React 导致 Invalid hook call。
  resolve: {
    dedupe: ["react", "react-dom"],
  },
  optimizeDeps: {
    include: [
      "react",
      "react-dom",
      "react-dom/client",
      "react/jsx-runtime",
      "react/jsx-dev-runtime",
    ],
  },
  server: {
    port: 1420,
    strictPort: true,
    host: "127.0.0.1",
    watch: {
      // src-tauri 由 Rust 侧监听；额外忽略 vite 配置文件自身，避免 SUBST 映射盘下
      // 文件事件被误判为「vite.config.ts changed」而反复重启 dev server。
      ignored: ["**/src-tauri/**", "**/vite.config.ts"],
    },
  },
  envPrefix: ["VITE_", "TAURI_ENV_*"],
  build: {
    target: "chrome110",
    minify: !process.env.TAURI_ENV_DEBUG ? "esbuild" : false,
    sourcemap: !!process.env.TAURI_ENV_DEBUG,
    rollupOptions: {
      input: {
        main: "index.html",
        overlay: "overlay.html",
        pin: "pin.html",
        preview: "preview.html",
      },
    },
  },
});
