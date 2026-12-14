import { z as schema } from "zod";
import { PROTOCOL_VERSION, mobilePackageOptionsSchema, projectConfigSchema, projectTemplateIdSchema, relativePathSchema } from "./index.js";
import { isPrivateLanAddress, validateDevicePreviewTicket, type DevicePreviewTicket } from "./device-preview.js";

const identifierSchema = schema.string().uuid();
const absolutePathInputSchema = schema.string().min(1).max(4096).refine((filePath) => !filePath.includes("\0"));
const requestEnvelopeSchema = schema.object({
  protocolVersion: schema.literal(PROTOCOL_VERSION),
  requestId: identifierSchema,
});

export const toolServiceRequestSchema = schema.discriminatedUnion("operation", [
  requestEnvelopeSchema.extend({ operation: schema.literal("project.open"), rootPath: absolutePathInputSchema }).strict(),
  requestEnvelopeSchema.extend({ operation: schema.literal("project.templates") }).strict(),
  requestEnvelopeSchema.extend({
    operation: schema.literal("project.create"), destinationPath: absolutePathInputSchema,
    templateId: projectTemplateIdSchema.optional(),
  }).strict(),
  requestEnvelopeSchema.extend({ operation: schema.literal("build.start"), workspaceId: identifierSchema }).strict(),
  requestEnvelopeSchema.extend({ operation: schema.literal("build.cancel"), workspaceId: identifierSchema }).strict(),
  requestEnvelopeSchema.extend({
    operation: schema.literal("artifact.export"), workspaceId: identifierSchema, buildId: identifierSchema,
    destinationPath: absolutePathInputSchema, options: mobilePackageOptionsSchema,
  }).strict(),
  requestEnvelopeSchema.extend({ operation: schema.literal("preview.open"), workspaceId: identifierSchema, buildId: identifierSchema }).strict(),
  requestEnvelopeSchema.extend({ operation: schema.literal("preview.close"), sessionId: identifierSchema }).strict(),
  requestEnvelopeSchema.extend({ operation: schema.literal("devicePreview.addresses") }).strict(),
  requestEnvelopeSchema.extend({
    operation: schema.literal("devicePreview.start"), workspaceId: identifierSchema, buildId: identifierSchema,
    address: schema.string().max(15).refine(isPrivateLanAddress, "Select a private IPv4 address from this computer"),
  }).strict(),
  requestEnvelopeSchema.extend({ operation: schema.literal("devicePreview.stop") }).strict(),
  requestEnvelopeSchema.extend({ operation: schema.literal("service.shutdown") }).strict(),
]);
export type ToolServiceRequest = schema.infer<typeof toolServiceRequestSchema>;
type WithoutEnvelope<Request> = Request extends ToolServiceRequest ? Omit<Request, "protocolVersion" | "requestId"> : never;
export type ToolServiceCommand = WithoutEnvelope<ToolServiceRequest>;

export const toolWorkspaceSchema = schema.object({
  workspaceId: identifierSchema,
  rootPath: absolutePathInputSchema,
  project: projectConfigSchema,
}).strict();

const diagnosticSchema = schema.object({
  severity: schema.enum(["error", "warning", "info"]),
  message: schema.string(),
  source: schema.enum(["workspace", "typescript", "dmcc", "build"]),
  file: relativePathSchema.optional(),
  line: schema.number().int().positive().optional(),
  column: schema.number().int().positive().optional(),
}).strict();
const artifactSchema = schema.object({
  buildId: identifierSchema,
  artifactDigest: schema.string().regex(/^[a-f0-9]{64}$/),
  sourceDigest: schema.string().regex(/^[a-f0-9]{64}$/),
  toolchainId: schema.string().min(1),
  outputPath: absolutePathInputSchema,
  appId: schema.string().min(1),
}).strict();
export const toolBuildEventSchema = schema.object({
  protocolVersion: schema.literal(PROTOCOL_VERSION),
  buildId: identifierSchema,
  workspaceId: identifierSchema,
  status: schema.enum(["queued", "running", "succeeded", "failed", "cancelled"]),
  diagnostics: schema.array(diagnosticSchema),
  artifact: artifactSchema.optional(),
  message: schema.string().optional(),
}).strict();

export const toolBuildStartedSchema = schema.object({ buildId: identifierSchema }).strict();
export const toolPreviewSessionSchema = schema.object({
  sessionId: identifierSchema,
  workspaceId: identifierSchema,
  buildId: identifierSchema,
  artifactDigest: schema.string().regex(/^[a-f0-9]{64}$/),
  url: schema.string().max(256).refine((value) => {
    try {
      const previewUrl = new URL(value);
      return previewUrl.protocol === "http:" && previewUrl.hostname === "127.0.0.1" &&
        /^\d+$/.test(previewUrl.port) && Number(previewUrl.port) > 0 && Number(previewUrl.port) <= 65535 &&
        !previewUrl.username && !previewUrl.password && !previewUrl.search && !previewUrl.hash &&
        /^\/[a-f0-9]{64}\/index\.html$/.test(previewUrl.pathname) && previewUrl.href === value;
    } catch { return false; }
  }, "Expected an isolated loopback preview URL with a session ticket"),
}).strict();
export type ToolPreviewSession = schema.infer<typeof toolPreviewSessionSchema>;

export const toolDevicePreviewAddressesSchema = schema.array(schema.object({
  address: schema.string().max(15).refine(isPrivateLanAddress),
  label: schema.string().min(1).max(256),
}).strict());
export type ToolDevicePreviewAddress = schema.infer<typeof toolDevicePreviewAddressesSchema>[number];
export const toolDevicePreviewTicketSchema = schema.unknown().transform((value, context): DevicePreviewTicket => {
  try { return validateDevicePreviewTicket(value); }
  catch {
    context.addIssue({ code: "custom", message: "Invalid or expired local device preview ticket" });
    return schema.NEVER;
  }
});

export const toolServiceMessageSchema = schema.union([
  requestEnvelopeSchema.extend({ kind: schema.literal("response"), success: schema.literal(true), value: schema.unknown() }).strict(),
  requestEnvelopeSchema.extend({
    kind: schema.literal("response"), success: schema.literal(false),
    error: schema.object({ code: schema.string(), message: schema.string() }).strict(),
  }).strict(),
  schema.object({
    protocolVersion: schema.literal(PROTOCOL_VERSION), kind: schema.literal("build.event"), event: toolBuildEventSchema,
  }).strict(),
]);
export type ToolServiceMessage = schema.infer<typeof toolServiceMessageSchema>;
