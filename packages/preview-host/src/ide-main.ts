import type { PreviewDescriptor } from "./index.js";
import { installPreviewConsoleRelay } from "./console-relay.js";
import { installPreviewInspector } from "./inspector.js";

interface SessionDescriptor extends PreviewDescriptor {
  sessionId: string;
}

interface PreviewContainer {
  openApp(options: { appId: string; path: string; scene: number; destroy: boolean }): Promise<void>;
  destroy?(): void;
}

interface ContainerModule {
  createContainer(options: {
    mount: HTMLElement;
    resourceBaseUrl: string;
    pageFrameUrl: string;
    allowedOrigins: string[];
    syncRoute: boolean;
    getAppInfo: (appId: string) => Promise<{ appId: string; name: string; path: string }>;
    onAppLaunchError: (error: unknown) => void;
  }): PreviewContainer;
}

const prefixUrl = new URL(".", window.location.href);
const mount = document.querySelector<HTMLElement>("#miniapp");
const status = document.querySelector<HTMLElement>("#preview-status");
const startupController = new AbortController();
let descriptor: SessionDescriptor | undefined;
let container: PreviewContainer | undefined;
let failureMessage: string | undefined;
let disposeConsoleRelay: (() => void) | undefined;
let disposeInspector: (() => void) | undefined;

function postRuntimeState(state: "ready" | "error", message?: string): void {
  if (!descriptor || window.parent === window) return;
  window.parent.postMessage({
    kind: "dimina.preview.runtime", sessionId: descriptor.sessionId, buildId: descriptor.buildId, state,
    ...(message === undefined ? {} : { message }),
  }, "*");
}

function showError(error: unknown): void {
  if (failureMessage !== undefined) return;
  const errorMessage = error instanceof Error ? error.message : String(error);
  failureMessage = errorMessage.split(prefixUrl.href).join("[preview]/").split(prefixUrl.pathname).join("[preview]/").slice(0, 1_000);
  startupController.abort(new Error(failureMessage));
  if (status) {
    status.textContent = `Preview failed: ${failureMessage}`;
    status.dataset.state = "error";
  }
  document.documentElement.dataset.previewReady = "false";
  postRuntimeState("error", failureMessage);
}

function parseDescriptor(value: unknown): SessionDescriptor {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("The preview descriptor is invalid.");
  const candidate = value as Partial<SessionDescriptor>;
  const identifierPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
  if (typeof candidate.sessionId !== "string" || !identifierPattern.test(candidate.sessionId) ||
    typeof candidate.buildId !== "string" || !identifierPattern.test(candidate.buildId) ||
    typeof candidate.artifactDigest !== "string" || !/^[a-f0-9]{64}$/.test(candidate.artifactDigest) ||
    typeof candidate.appId !== "string" || !/^[A-Za-z0-9_-]{1,200}$/.test(candidate.appId) ||
    typeof candidate.name !== "string" || typeof candidate.entryPage !== "string" || !candidate.entryPage ||
    candidate.entryPage.startsWith("/") || /[\\\0]/.test(candidate.entryPage) || candidate.entryPage.split("/").some((segment) => !segment || segment === "." || segment === "..")) {
    throw new Error("The preview descriptor is invalid.");
  }
  return candidate as SessionDescriptor;
}

async function waitForRenderedPage(previewMount: HTMLElement): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    startupController.signal.throwIfAborted();
    const pageFrames = previewMount.querySelectorAll<HTMLIFrameElement>("iframe.dimina-native-webview__window");
    for (const pageFrame of pageFrames) {
      const pageBody = pageFrame.contentDocument?.body;
      if (pageBody && [...pageBody.children].some((element) => !["SCRIPT", "STYLE", "LINK"].includes(element.tagName))) return;
    }
    await new Promise<void>((resolveWaiting) => window.setTimeout(resolveWaiting, 25));
  }
  throw new Error("The runtime did not render the authorized application page.");
}

window.addEventListener("error", (event) => showError(event.error ?? event.message));
window.addEventListener("unhandledrejection", (event) => showError(event.reason));
window.addEventListener("pagehide", () => {
  startupController.abort(new Error("The preview page was closed."));
  container?.destroy?.();
  disposeConsoleRelay?.();
  disposeInspector?.();
}, { once: true });

async function startPreview(): Promise<void> {
  const response = await fetch(new URL("preview.json", prefixUrl), { credentials: "omit", redirect: "error", cache: "no-store" });
  if (!response.ok) throw new Error("No authorized build is available for this preview.");
  descriptor = parseDescriptor(await response.json());
  document.documentElement.dataset.buildId = descriptor.buildId;
  if (failureMessage !== undefined) { postRuntimeState("error", failureMessage); return; }
  if (!mount || !status) throw new Error("The preview mount is unavailable.");
  disposeConsoleRelay = installPreviewConsoleRelay({ mount, prefixUrl, sessionId: descriptor.sessionId, buildId: descriptor.buildId });
  status.textContent = `Web preview - ${descriptor.buildId.slice(0, 8)} - ${descriptor.artifactDigest.slice(0, 12)} - native capabilities not verified`;
  const authorizedDescriptor = descriptor;
  const runtimeModuleUrl = new URL("runtime/assets/container.js", prefixUrl).href;
  const runtime = await import(/* @vite-ignore */ runtimeModuleUrl) as ContainerModule;
  startupController.signal.throwIfAborted();
  container = runtime.createContainer({
    mount,
    resourceBaseUrl: prefixUrl.href,
    pageFrameUrl: new URL("runtime/pageFrame.html", prefixUrl).href,
    allowedOrigins: [window.location.origin],
    syncRoute: false,
    getAppInfo: async (appId) => {
      if (appId !== authorizedDescriptor.appId) throw new Error("The application is outside this preview session.");
      return { appId, name: authorizedDescriptor.name, path: authorizedDescriptor.entryPage };
    },
    onAppLaunchError: showError,
  });
  await container.openApp({ appId: authorizedDescriptor.appId, path: authorizedDescriptor.entryPage, scene: 1001, destroy: true });
  await waitForRenderedPage(mount);
  startupController.signal.throwIfAborted();
  disposeInspector = installPreviewInspector({ mount, sessionId: descriptor.sessionId, buildId: descriptor.buildId });
  status.dataset.state = "ready";
  document.documentElement.dataset.previewReady = "true";
  postRuntimeState("ready");
}

void startPreview().catch(showError);
