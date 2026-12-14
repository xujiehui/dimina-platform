import { fork, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute } from "node:path";
import { z as schema } from "zod";
import { PROTOCOL_VERSION, mobilePackageExportSchema, projectTemplateCatalogSchema, type BuildEvent, type MobilePackageExport, type MobilePackageOptions, type ProjectTemplateCatalog, type Workspace } from "@dimina-studio/contracts";
import { validateDevicePreviewTicket, type DevicePreviewTicket } from "@dimina-studio/contracts/device-preview";
import {
  toolBuildStartedSchema, toolDevicePreviewAddressesSchema, toolPreviewSessionSchema, toolServiceMessageSchema, toolServiceRequestSchema, toolWorkspaceSchema,
  type ToolPreviewSession, type ToolServiceCommand,
} from "@dimina-studio/contracts/tool-service";

export interface ToolServiceClientOptions {
  serviceEntry: string;
  nodeExecutable: string;
  compilerEntry: string;
  templateDirectory: string;
  dataDirectory: string;
  previewDirectory?: string;
  onBuildEvent: (event: BuildEvent) => void;
  onOutput: (message: string) => void;
  onFailure: (message: string) => void;
  requestTimeoutMs?: number;
}

interface PendingRequest {
  child: ChildProcess;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class ToolServiceClient {
  private child?: ChildProcess;
  private readonly processes = new Set<ChildProcess>();
  private readonly requests = new Map<string, PendingRequest>();
  private readonly requestTimeoutMs: number;
  private disposed = false;
  private disposal?: Promise<void>;

  constructor(private readonly options: ToolServiceClientOptions) {
    for (const filePath of [options.serviceEntry, options.nodeExecutable, options.compilerEntry, options.templateDirectory, options.dataDirectory]) {
      if (!isAbsolute(filePath)) throw new Error("Tool service paths must be absolute; PATH lookup is not supported.");
    }
    if (options.previewDirectory !== undefined && !isAbsolute(options.previewDirectory)) throw new Error("The preview directory must be absolute.");
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
    if (!Number.isFinite(this.requestTimeoutMs) || this.requestTimeoutMs <= 0 || this.requestTimeoutMs > 2_147_483_647) {
      throw new Error("requestTimeoutMs must be a positive finite timer duration.");
    }
  }

  async openProject(rootPath: string): Promise<Workspace> {
    return toolWorkspaceSchema.parse(await this.request({ operation: "project.open", rootPath }));
  }

  async listProjectTemplates(): Promise<ProjectTemplateCatalog> {
    return projectTemplateCatalogSchema.parse(await this.request({ operation: "project.templates" }));
  }

  async createProject(destinationPath: string, templateId?: string): Promise<Workspace> {
    return toolWorkspaceSchema.parse(await this.request({ operation: "project.create", destinationPath, templateId }));
  }

  async startBuild(workspaceId: string): Promise<{ buildId: string }> {
    return toolBuildStartedSchema.parse(await this.request({ operation: "build.start", workspaceId }));
  }

  async cancelBuild(workspaceId: string): Promise<void> {
    await this.request({ operation: "build.cancel", workspaceId });
  }

  async exportMobilePackage(workspaceId: string, buildId: string, destinationPath: string, options: MobilePackageOptions): Promise<MobilePackageExport> {
    return mobilePackageExportSchema.parse(await this.request({ operation: "artifact.export", workspaceId, buildId, destinationPath, options }, false, 120_000));
  }

  async listDevicePreviewAddresses(): Promise<{ address: string; label: string }[]> {
    return toolDevicePreviewAddressesSchema.parse(await this.request({ operation: "devicePreview.addresses" }));
  }

  async startDevicePreview(workspaceId: string, buildId: string, address: string): Promise<DevicePreviewTicket> {
    const ticket = validateDevicePreviewTicket(await this.request({ operation: "devicePreview.start", workspaceId, buildId, address }, false, 120_000));
    if (ticket.host !== address || ticket.buildId !== buildId) throw new Error("The tool service returned a mismatched device preview ticket.");
    return ticket;
  }

  async stopDevicePreview(): Promise<void> {
    if (this.disposed || !this.child?.connected) return;
    schema.null().parse(await this.request({ operation: "devicePreview.stop" }));
  }

  async openPreview(workspaceId: string, buildId: string): Promise<ToolPreviewSession> {
    return toolPreviewSessionSchema.parse(await this.request({ operation: "preview.open", workspaceId, buildId }));
  }

  async closePreview(sessionId: string): Promise<void> {
    if (!this.child?.connected) return;
    await this.request({ operation: "preview.close", sessionId });
  }

  dispose(): Promise<void> {
    this.disposed = true;
    this.disposal ??= this.stopProcess();
    return this.disposal;
  }

  private async stopProcess(): Promise<void> {
    await Promise.all([...this.processes].map((child) => new Promise<void>((resolveStopped) => {
      const terminationTimer = setTimeout(() => child.kill("SIGTERM"), 5_000);
      const killTimer = setTimeout(() => child.kill("SIGKILL"), 7_000);
      child.once("close", () => {
        clearTimeout(terminationTimer);
        clearTimeout(killTimer);
        resolveStopped();
      });
      if (child === this.child && child.connected) {
        void this.request({ operation: "service.shutdown" }, true).catch(() => child.kill("SIGTERM"));
      } else {
        child.kill("SIGTERM");
      }
    })));
  }

  private request(command: ToolServiceCommand, duringShutdown = false, timeoutMs = this.requestTimeoutMs): Promise<unknown> {
    if (this.disposed && !duringShutdown) return Promise.reject(new Error("The tool service client has been disposed."));
    const request = toolServiceRequestSchema.parse({ ...command, protocolVersion: PROTOCOL_VERSION, requestId: randomUUID() });
    const child = duringShutdown ? this.child : this.ensureProcess();
    if (!child?.connected) return Promise.reject(new Error("The tool service IPC channel is not connected."));
    return new Promise((resolveRequest, rejectRequest) => {
      const timer = setTimeout(() => {
        this.failProcess(child, new Error(`Tool service request timed out: ${command.operation}`));
      }, timeoutMs);
      this.requests.set(request.requestId, { child, resolve: resolveRequest, reject: rejectRequest, timer });
      child.send(request, (error) => {
        if (error) this.failProcess(child, error);
      });
    });
  }

  private ensureProcess(): ChildProcess {
    if (this.child?.connected) return this.child;
    const childEnvironment: NodeJS.ProcessEnv = {
      DIMINA_COMPILER_ENTRY: this.options.compilerEntry,
      DIMINA_DATA_DIRECTORY: this.options.dataDirectory,
      DIMINA_TEMPLATE_DIRECTORY: this.options.templateDirectory,
      NO_COLOR: "1",
    };
    if (this.options.previewDirectory !== undefined) childEnvironment.DIMINA_PREVIEW_DIRECTORY = this.options.previewDirectory;
    // Do not inherit NODE_OPTIONS, editor tokens, proxy credentials or project env files.
    for (const variableName of ["PATH", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR", "TMP", "TEMP", "SYSTEMROOT", "SystemRoot", "WINDIR"]) {
      if (process.env[variableName] !== undefined) childEnvironment[variableName] = process.env[variableName];
    }
    const child = fork(this.options.serviceEntry, [], {
      execPath: this.options.nodeExecutable,
      execArgv: [],
      cwd: dirname(this.options.serviceEntry),
      env: childEnvironment,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      windowsHide: true,
    });
    this.child = child;
    this.processes.add(child);
    child.stdout?.on("data", (chunk: Buffer) => this.options.onOutput(chunk.toString("utf8").slice(0, 16_384)));
    child.stderr?.on("data", (chunk: Buffer) => this.options.onOutput(chunk.toString("utf8").slice(0, 16_384)));
    child.on("message", (message: unknown) => {
      if (this.child !== child) return;
      const parsedMessage = toolServiceMessageSchema.safeParse(message);
      if (!parsedMessage.success) {
        this.failProcess(child, new Error("The tool service returned an invalid or incompatible IPC message."));
        return;
      }
      const response = parsedMessage.data;
      if (response.kind === "build.event") {
        this.options.onBuildEvent(response.event);
        return;
      }
      const pendingRequest = this.requests.get(response.requestId);
      if (!pendingRequest || pendingRequest.child !== child) return;
      clearTimeout(pendingRequest.timer);
      this.requests.delete(response.requestId);
      if (response.success) pendingRequest.resolve(response.value);
      else pendingRequest.reject(new Error(`${response.error.code}: ${response.error.message}`));
    });
    child.once("error", (error) => this.failProcess(child, error));
    child.once("close", (exitCode, signal) => {
      this.processes.delete(child);
      this.failProcess(child, new Error(`Tool service exited (${exitCode ?? signal}).`));
    });
    return child;
  }

  private failProcess(child: ChildProcess, error: Error): void {
    for (const [requestId, pendingRequest] of this.requests) {
      if (pendingRequest.child !== child) continue;
      clearTimeout(pendingRequest.timer);
      pendingRequest.reject(error);
      this.requests.delete(requestId);
    }
    if (this.child !== child) return;
    this.child = undefined;
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      const killTimer = setTimeout(() => child.kill("SIGKILL"), 1_500);
      killTimer.unref();
      child.once("close", () => clearTimeout(killTimer));
    }
    if (!this.disposed) this.options.onFailure(error.message);
  }
}
