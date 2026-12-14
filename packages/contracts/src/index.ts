import { z as schema } from "zod";

export const PROTOCOL_VERSION = 1 as const;
export const TOOLCHAIN_ID = "dimina-dmcc-1.3.3-node22-poc-v1";

const identifierSchema = schema.string().min(1).max(200);
export const relativePathSchema = schema.string().min(1).max(1024).refine(
  (filePath) => !filePath.startsWith("/") && !filePath.includes("\\") &&
    !filePath.split("/").some((segment) => segment === ".." || segment === "." || segment === "") &&
    !/^[A-Za-z]:/.test(filePath) && !filePath.includes("\0"),
  "Expected a relative project path without traversal",
);

export const projectConfigSchema = schema.object({
  schemaVersion: schema.literal(1),
  name: schema.string().min(1).max(100),
  miniAppId: identifierSchema,
  sourceRoot: schema.string().default("."),
}).strict();
export type ProjectConfig = schema.infer<typeof projectConfigSchema>;

export const projectTemplateIdSchema = schema.string().max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
export const projectTemplateSchema = schema.object({
  id: projectTemplateIdSchema,
  name: schema.string().min(1).max(100),
  description: schema.string().min(1).max(500),
  compileType: schema.enum(["miniprogram", "game"]),
}).strict();
export type ProjectTemplate = schema.infer<typeof projectTemplateSchema>;

export const projectTemplateCatalogSchema = schema.object({
  schemaVersion: schema.literal(1),
  defaultTemplateId: projectTemplateIdSchema,
  templates: schema.array(projectTemplateSchema).min(1).max(64),
}).strict().refine(
  (catalog) => new Set(catalog.templates.map((template) => template.id)).size === catalog.templates.length &&
    catalog.templates.some((template) => template.id === catalog.defaultTemplateId),
  "Template identifiers must be unique and include the default template",
);
export type ProjectTemplateCatalog = schema.infer<typeof projectTemplateCatalogSchema>;

export interface Workspace {
  workspaceId: string;
  rootPath: string;
  project: ProjectConfig;
}

export interface WorkspaceFile {
  path: string;
  size: number;
}

export interface FileContent {
  path: string;
  content: string;
  digest: string;
}

export interface Diagnostic {
  severity: "error" | "warning" | "info";
  message: string;
  source: "workspace" | "typescript" | "dmcc" | "build";
  file?: string;
  line?: number;
  column?: number;
}

export interface Artifact {
  buildId: string;
  artifactDigest: string;
  sourceDigest: string;
  toolchainId: string;
  outputPath: string;
  appId: string;
}

export const mobilePackageOptionsSchema = schema.object({
  versionCode: schema.number().int().min(0).max(2_147_483_647),
  versionName: schema.string().min(1).max(100).optional(),
}).strict();
export type MobilePackageOptions = schema.infer<typeof mobilePackageOptionsSchema>;

export const mobilePackageExportSchema = mobilePackageOptionsSchema.extend({
  appId: schema.string().regex(/^[A-Za-z0-9_-]{1,200}$/),
  buildId: schema.string().uuid(),
  artifactDigest: schema.string().regex(/^[a-f0-9]{64}$/),
  sourceDigest: schema.string().regex(/^[a-f0-9]{64}$/),
  toolchainId: schema.string().min(1),
  packagePath: schema.string().min(1).max(4096).refine((filePath) => !filePath.includes("\0")),
  sha256: schema.string().regex(/^[a-f0-9]{64}$/),
  bytes: schema.number().int().positive(),
}).strict();
export type MobilePackageExport = schema.infer<typeof mobilePackageExportSchema>;

export type BuildStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";
export interface BuildResult {
  buildId: string;
  workspaceId: string;
  status: BuildStatus;
  diagnostics: Diagnostic[];
  artifact?: Artifact;
}

export interface BuildEvent extends BuildResult {
  protocolVersion: typeof PROTOCOL_VERSION;
  message?: string;
}

export interface CompilerInput {
  sourceDirectory: string;
  outputDirectory: string;
  signal: AbortSignal;
  onLog: (message: string) => void;
}

export interface CompilerAdapter {
  compile(input: CompilerInput): Promise<Diagnostic[]>;
}

const envelopeSchema = schema.object({
  protocolVersion: schema.literal(PROTOCOL_VERSION),
  requestId: schema.string().uuid(),
});

export const studioRequestSchema = schema.discriminatedUnion("operation", [
  envelopeSchema.extend({ operation: schema.literal("workspace.open") }).strict(),
  envelopeSchema.extend({ operation: schema.literal("workspace.create") }).strict(),
  envelopeSchema.extend({ operation: schema.literal("workspace.files"), workspaceId: identifierSchema }).strict(),
  envelopeSchema.extend({ operation: schema.literal("file.read"), workspaceId: identifierSchema, path: relativePathSchema }).strict(),
  envelopeSchema.extend({
    operation: schema.literal("file.write"), workspaceId: identifierSchema,
    path: relativePathSchema, content: schema.string().max(2_000_000), expectedDigest: schema.string().length(64),
  }).strict(),
  envelopeSchema.extend({ operation: schema.literal("build.start"), workspaceId: identifierSchema }).strict(),
  envelopeSchema.extend({ operation: schema.literal("build.cancel"), workspaceId: identifierSchema }).strict(),
  envelopeSchema.extend({ operation: schema.literal("preview.bounds"), bounds: schema.object({
    x: schema.number().int().nonnegative().max(10000), y: schema.number().int().nonnegative().max(10000),
    width: schema.number().int().nonnegative().max(10000), height: schema.number().int().nonnegative().max(10000),
  }).strict() }).strict(),
]);
export type StudioRequest = schema.infer<typeof studioRequestSchema>;
export interface StudioError { code: string; message: string }
export type StudioResponse<Value = unknown> =
  | { protocolVersion: 1; requestId: string; success: true; value: Value }
  | { protocolVersion: 1; requestId: string; success: false; error: StudioError };

export interface StudioBridge {
  openWorkspace(): Promise<Workspace | null>;
  createWorkspace(): Promise<Workspace | null>;
  listFiles(workspaceId: string): Promise<WorkspaceFile[]>;
  readFile(workspaceId: string, path: string): Promise<FileContent>;
  writeFile(workspaceId: string, path: string, content: string, expectedDigest: string): Promise<FileContent>;
  startBuild(workspaceId: string): Promise<{ buildId: string }>;
  cancelBuild(workspaceId: string): Promise<void>;
  setPreviewBounds(bounds: { x: number; y: number; width: number; height: number }): Promise<void>;
  onBuildEvent(listener: (event: BuildEvent) => void): () => void;
}

export const STUDIO_IPC_CHANNEL = "dimina-studio:request";
export const BUILD_EVENT_CHANNEL = "dimina-studio:build-event";
