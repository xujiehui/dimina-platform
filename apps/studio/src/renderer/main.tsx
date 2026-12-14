import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./styles.css";

const rootElement = document.getElementById("root");
if (!rootElement) throw new Error("工作台缺少挂载节点。");

createRoot(rootElement).render(
  window.studio ? <App /> : (
    <main className="startup-error" role="alert">
      <h1>无法连接工作台</h1>
      <p>安全桥接未加载。请通过 Electron 启动 Dimina Studio，而不是直接打开此页面。</p>
    </main>
  ),
);
