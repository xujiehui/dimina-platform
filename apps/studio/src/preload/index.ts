import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import {
  BUILD_EVENT_CHANNEL,
  PROTOCOL_VERSION,
  STUDIO_IPC_CHANNEL,
  type BuildEvent,
  type Diagnostic,
  type FileContent,
  type StudioBridge,
  type StudioRequest,
  type Workspace,
  type WorkspaceFile,
} from "@dimina-studio/contracts";

type OperationPayload<Request extends StudioRequest = StudioRequest> =
  Request extends StudioRequest ? Omit<Request, "protocolVersion" | "requestId"> : never;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

async function invokeRequest<Value>(operation: OperationPayload): Promise<Value> {
  const requestId = globalThis.crypto.randomUUID();
  const response: unknown = await ipcRenderer.invoke(STUDIO_IPC_CHANNEL, {
    protocolVersion: PROTOCOL_VERSION,
    requestId,
    ...operation,
  });

  if (!isRecord(response) || response.protocolVersion !== PROTOCOL_VERSION ||
      response.requestId !== requestId || typeof response.success !== "boolean") {
    throw new Error("主进程返回了无效的工作台响应。");
  }

  if (!response.success) {
    if (!isRecord(response.error) || typeof response.error.code !== "string" ||
        typeof response.error.message !== "string") {
      throw new Error("主进程返回了无效的错误响应。");
    }
    throw new Error(response.error.message);
  }

  if (!("value" in response)) {
    throw new Error("主进程响应缺少结果。");
  }
  return response.value as Value;
}

function isDiagnostic(value: unknown): value is Diagnostic {
  if (!isRecord(value)) return false;
  return (value.severity === "error" || value.severity === "warning" || value.severity === "info") &&
    (value.source === "workspace" || value.source === "typescript" ||
      value.source === "dmcc" || value.source === "build") &&
    typeof value.message === "string" &&
    (value.file === undefined || typeof value.file === "string") &&
    (value.line === undefined || (typeof value.line === "number" && Number.isInteger(value.line))) &&
    (value.column === undefined || (typeof value.column === "number" && Number.isInteger(value.column)));
}

function isBuildEvent(value: unknown): value is BuildEvent {
  if (!isRecord(value)) return false;
  return value.protocolVersion === PROTOCOL_VERSION &&
    typeof value.workspaceId === "string" && typeof value.buildId === "string" &&
    (value.status === "queued" || value.status === "running" || value.status === "succeeded" ||
      value.status === "failed" || value.status === "cancelled") &&
    Array.isArray(value.diagnostics) && value.diagnostics.every(isDiagnostic) &&
    (value.message === undefined || typeof value.message === "string");
}

const studioBridge: StudioBridge = {
  openWorkspace: () => invokeRequest<Workspace | null>({ operation: "workspace.open" }),
  createWorkspace: () => invokeRequest<Workspace | null>({ operation: "workspace.create" }),
  listFiles: (workspaceId) => invokeRequest<WorkspaceFile[]>({ operation: "workspace.files", workspaceId }),
  readFile: (workspaceId, path) => invokeRequest<FileContent>({ operation: "file.read", workspaceId, path }),
  writeFile: (workspaceId, path, content, expectedDigest) => invokeRequest<FileContent>({
    operation: "file.write", workspaceId, path, content, expectedDigest,
  }),
  startBuild: (workspaceId) => invokeRequest<{ buildId: string }>({ operation: "build.start", workspaceId }),
  cancelBuild: (workspaceId) => invokeRequest<void>({ operation: "build.cancel", workspaceId }),
  setPreviewBounds: (bounds) => invokeRequest<void>({ operation: "preview.bounds", bounds }),
  onBuildEvent: (listener) => {
    const handleBuildEvent = (_event: IpcRendererEvent, payload: unknown) => {
      if (isBuildEvent(payload)) listener(payload);
    };
    ipcRenderer.on(BUILD_EVENT_CHANNEL, handleBuildEvent);
    return () => {
      ipcRenderer.removeListener(BUILD_EVENT_CHANNEL, handleBuildEvent);
    };
  },
};

contextBridge.exposeInMainWorld("studio", studioBridge);
