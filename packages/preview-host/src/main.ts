import { openPreview, type PreviewDescriptor } from "./index";
import "./preview.css";

const mount = document.querySelector<HTMLElement>("#miniapp");
const status = document.querySelector<HTMLElement>("#preview-status");
let closePreview: (() => void) | undefined;

function showError(error: unknown): void {
  if (!status) return;
  status.textContent = `预览失败：${error instanceof Error ? error.message : String(error)}`;
  status.dataset.state = "error";
}

window.addEventListener("error", (event) => showError(event.error ?? event.message));
window.addEventListener("unhandledrejection", (event) => showError(event.reason));
window.addEventListener("pagehide", () => closePreview?.(), { once: true });

async function startPreview(): Promise<void> {
  const response = await fetch("/preview.json");
  if (!response.ok) throw new Error("No authorized build is available");
  const descriptor: PreviewDescriptor = await response.json();
  if (!mount || !status) throw new Error("Preview mount is unavailable");
  status.textContent = `Web 预览 · ${descriptor.buildId.slice(0, 8)} · ${descriptor.artifactDigest.slice(0, 12)} · 原生能力未验证`;
  closePreview = await openPreview(mount, descriptor);
  document.documentElement.dataset.previewReady = "true";
}

void startPreview().catch(showError);
