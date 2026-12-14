import { isAbsolute, normalize } from "node:path";
import { PROTOCOL_VERSION, type Artifact, type BuildEvent, type CompilerAdapter, type MobilePackageExport, type Workspace } from "@dimina-studio/contracts";
import { toolServiceRequestSchema, type ToolServiceMessage } from "@dimina-studio/contracts/tool-service";
import { BuildManager, WorkspaceError, WorkspaceService, exportMobilePackage, listProjectTemplates, resolveProjectTemplateDirectory } from "@dimina-studio/tool-core";
import { DevicePreviewManager, listDevicePreviewAddresses } from "./device-preview-server.js";
import { PreviewServer } from "./preview-server.js";

export interface ToolServiceOptions {
  adapter: CompilerAdapter;
  dataDirectory: string;
  templateDirectory: string;
  previewDirectory?: string;
  onBuildEvent: (event: BuildEvent) => void;
}

export class ToolService {
  private readonly workspaceService = new WorkspaceService();
  private readonly workspacesByRoot = new Map<string, Workspace>();
  private readonly buildManager: BuildManager;
  private readonly latestBuildIds = new Map<string, string>();
  private readonly successfulBuilds = new Map<string, { workspace: Workspace; artifact: Artifact }>();
  private readonly previewServers = new Map<string, PreviewServer>();
  private readonly devicePreviewManager: DevicePreviewManager;
  private readonly exportController = new AbortController();
  private readonly pendingExports = new Set<Promise<MobilePackageExport>>();
  private disposal?: Promise<void>;

  constructor(private readonly options: ToolServiceOptions) {
    if (options.previewDirectory !== undefined) this.assertAbsolutePath(options.previewDirectory);
    this.devicePreviewManager = new DevicePreviewManager(options.dataDirectory);
    this.buildManager = new BuildManager({ adapter: options.adapter, dataDirectory: options.dataDirectory });
    this.buildManager.subscribe((event) => {
      // queued arrives synchronously from start, before its acknowledgement can be returned.
      if (event.status === "queued") this.latestBuildIds.set(event.workspaceId, event.buildId);
      if (!this.disposal && event.status === "succeeded" && event.artifact && event.buildId === this.latestBuildIds.get(event.workspaceId)) {
        const workspace = this.workspaceService.get(event.workspaceId);
        this.successfulBuilds.set(event.workspaceId, { workspace: { ...workspace, project: { ...workspace.project } }, artifact: { ...event.artifact } });
      }
      options.onBuildEvent(event);
    });
  }

  async handleRequest(message: unknown): Promise<ToolServiceMessage> {
    const request = toolServiceRequestSchema.parse(message);
    const responseEnvelope = { protocolVersion: PROTOCOL_VERSION, requestId: request.requestId, kind: "response" as const };
    try {
      if (this.disposal) throw new Error("The tool service has been shut down.");
      let value: unknown = null;
      switch (request.operation) {
        case "project.open": {
          this.assertAbsolutePath(request.rootPath);
          const rootPath = normalize(request.rootPath);
          const workspace = this.workspacesByRoot.get(rootPath) ?? await this.workspaceService.open(rootPath);
          this.workspacesByRoot.set(rootPath, workspace);
          value = workspace;
          break;
        }
        case "project.templates":
          value = await listProjectTemplates(this.options.templateDirectory);
          break;
        case "project.create": {
          this.assertAbsolutePath(request.destinationPath);
          const templateDirectory = await resolveProjectTemplateDirectory(this.options.templateDirectory, request.templateId);
          const workspace = await this.workspaceService.create(templateDirectory, request.destinationPath);
          this.workspacesByRoot.set(workspace.rootPath, workspace);
          value = workspace;
          break;
        }
        case "build.start": {
          const task = this.buildManager.start(this.workspaceService.get(request.workspaceId));
          value = { buildId: task.buildId };
          // BuildManager reports terminal results through the same subscription as logs.
          void task.result.catch((error: unknown) => console.error(error));
          break;
        }
        case "build.cancel":
          this.workspaceService.get(request.workspaceId);
          this.buildManager.cancel(request.workspaceId);
          break;
        case "artifact.export": {
          this.workspaceService.get(request.workspaceId);
          this.assertAbsolutePath(request.destinationPath);
          const successfulBuild = this.successfulBuilds.get(request.workspaceId);
          if (!successfulBuild || successfulBuild.artifact.buildId !== request.buildId) {
            throw new Error("Only the latest successful build produced by this service is authorized for mobile export.");
          }
          if (this.pendingExports.size > 0) throw new Error("A mobile package export is already running. Wait for it to finish.");
          const exporting = exportMobilePackage(successfulBuild.workspace, successfulBuild.artifact, request.destinationPath, request.options, this.exportController.signal);
          this.pendingExports.add(exporting);
          try { value = await exporting; }
          finally { this.pendingExports.delete(exporting); }
          break;
        }
        case "preview.open": {
          this.workspaceService.get(request.workspaceId);
          if (!this.options.previewDirectory) throw new Error("Preview assets are unavailable: DIMINA_PREVIEW_DIRECTORY was not configured.");
          const successfulBuild = this.successfulBuilds.get(request.workspaceId);
          if (!successfulBuild || successfulBuild.artifact.buildId !== request.buildId) throw new Error("Only the latest successful build produced by this service is authorized for preview.");
          if ([...this.previewServers.values()].filter((server) => server.workspaceId === request.workspaceId).length >= 2) throw new Error("Close an existing preview before opening more than two sessions for this workspace.");
          const server = new PreviewServer({ previewDirectory: this.options.previewDirectory, ...successfulBuild });
          this.previewServers.set(server.sessionId, server);
          try {
            value = await server.start();
            if (this.disposal) throw new Error("The tool service has been shut down.");
          } catch (error) {
            this.previewServers.delete(server.sessionId);
            await server.close();
            throw error;
          }
          break;
        }
        case "preview.close": {
          const server = this.previewServers.get(request.sessionId);
          if (server) {
            await server.close();
            this.previewServers.delete(request.sessionId);
          }
          break;
        }
        case "devicePreview.addresses":
          value = listDevicePreviewAddresses();
          break;
        case "devicePreview.start": {
          this.workspaceService.get(request.workspaceId);
          const successfulBuild = this.successfulBuilds.get(request.workspaceId);
          if (!successfulBuild || successfulBuild.artifact.buildId !== request.buildId) {
            throw new Error("Only the latest successful build produced by this service is authorized for local device preview.");
          }
          value = await this.devicePreviewManager.start({ ...successfulBuild, address: request.address });
          break;
        }
        case "devicePreview.stop":
          await this.devicePreviewManager.stop();
          break;
        case "service.shutdown":
          await this.dispose();
          break;
      }
      return { ...responseEnvelope, success: true, value };
    } catch (error) {
      return {
        ...responseEnvelope, success: false,
        error: { code: error instanceof WorkspaceError ? error.code : "TOOL_SERVICE_ERROR", message: error instanceof Error ? error.message : String(error) },
      };
    }
  }

  dispose(): Promise<void> {
    if (!this.disposal) {
      this.exportController.abort(new Error("The tool service has been shut down."));
      this.disposal = Promise.all([
        this.buildManager.dispose(),
        this.devicePreviewManager.dispose(),
        ...[...this.previewServers.values()].map((server) => server.close()),
        ...[...this.pendingExports].map((exporting) => exporting.catch(() => undefined)),
      ]).then(() => undefined).finally(() => {
        this.workspaceService.closeAll();
        this.workspacesByRoot.clear();
        this.latestBuildIds.clear();
        this.successfulBuilds.clear();
        this.previewServers.clear();
      });
    }
    return this.disposal;
  }

  private assertAbsolutePath(filePath: string): void {
    if (!isAbsolute(filePath)) throw new WorkspaceError("INVALID_PATH", "Tool service project paths must be absolute.");
  }
}
