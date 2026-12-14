import { join, resolve } from "node:path";
import { projectTemplateCatalogSchema, type ProjectTemplateCatalog } from "@dimina-studio/contracts";
import { MAX_TEXT_BYTES, WorkspaceError, decodeEditableText, hasFilesystemCode, readRegularFile } from "./filesystem.js";
import { parseProjectConfig } from "./workspace-service.js";

async function readTemplateCatalog(templateDirectory: string): Promise<{ catalog: ProjectTemplateCatalog; legacy: boolean }> {
  let catalogContent: Buffer;
  try {
    catalogContent = await readRegularFile(join(templateDirectory, "catalog.json"), MAX_TEXT_BYTES);
  } catch (error) {
    if (!hasFilesystemCode(error, "ENOENT")) throw error;
    // Preserve support for callers that supply one standalone template directory.
    const project = parseProjectConfig(decodeEditableText(await readRegularFile(join(templateDirectory, "studio.project.json"), MAX_TEXT_BYTES)));
    return {
      legacy: true,
      catalog: {
        schemaVersion: 1, defaultTemplateId: "default",
        templates: [{ id: "default", name: project.name, description: "Local project template", compileType: "miniprogram" }],
      },
    };
  }
  try {
    return { catalog: projectTemplateCatalogSchema.parse(JSON.parse(decodeEditableText(catalogContent))), legacy: false };
  } catch {
    throw new WorkspaceError("INVALID_TEMPLATE_CATALOG", "The bundled template catalog is invalid. Rebuild the template resources.");
  }
}

export async function listProjectTemplates(templateDirectory: string): Promise<ProjectTemplateCatalog> {
  return (await readTemplateCatalog(resolve(templateDirectory))).catalog;
}

export async function resolveProjectTemplateDirectory(templateDirectory: string, templateId?: string): Promise<string> {
  const rootDirectory = resolve(templateDirectory);
  const { catalog, legacy } = await readTemplateCatalog(rootDirectory);
  const selectedTemplateId = templateId ?? catalog.defaultTemplateId;
  if (!catalog.templates.some((template) => template.id === selectedTemplateId)) {
    throw new WorkspaceError("UNKNOWN_TEMPLATE", `Unknown project template: ${selectedTemplateId}. Choose a template from the bundled catalog.`);
  }
  return legacy ? rootDirectory : join(rootDirectory, selectedTemplateId);
}
