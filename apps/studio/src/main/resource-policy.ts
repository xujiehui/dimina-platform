import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

export function isPathInside(rootDirectory: string, candidatePath: string): boolean {
  const relativePath = relative(rootDirectory, candidatePath);
  return relativePath !== ".." && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath);
}

export async function resolveResourcePath(rootDirectory: string, urlPath: string): Promise<string> {
  const decodedPath = decodeURIComponent(urlPath);
  const segments = decodedPath.replace(/^\//, "").split("/");
  if (segments.some((segment) => segment === ".." || segment === "." || segment.includes("\\") || segment.includes("\0"))) {
    throw new Error("Invalid resource path");
  }
  const canonicalRoot = await realpath(rootDirectory);
  let currentPath = canonicalRoot;
  for (const segment of segments) {
    if (!segment) continue;
    currentPath = resolve(currentPath, segment);
    if (!isPathInside(canonicalRoot, currentPath) || (await lstat(currentPath)).isSymbolicLink()) {
      throw new Error("Resource is outside its authorized directory");
    }
  }
  const canonicalPath = await realpath(currentPath);
  if (!isPathInside(canonicalRoot, canonicalPath) || !(await lstat(canonicalPath)).isFile()) {
    throw new Error("Resource is not a regular file");
  }
  return canonicalPath;
}

export function isTrustedWorkbenchUrl(candidateUrl: string): boolean {
  return candidateUrl === "studio://workbench/index.html";
}

export const WORKBENCH_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; worker-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-src 'none'";
export const PREVIEW_CSP = "default-src 'self'; script-src 'self' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; worker-src 'self' blob:; connect-src 'self'; frame-src 'self' blob: about:; object-src 'none'; base-uri 'self'";
