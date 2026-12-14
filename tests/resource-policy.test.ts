import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isTrustedWorkbenchUrl, resolveResourcePath } from "../apps/studio/src/main/resource-policy";

test("resource mapping rejects traversal and symlinks instead of exposing arbitrary files", async () => {
  const directory = await mkdtemp(join(tmpdir(), "dimina-resource-"));
  try {
    await writeFile(join(directory, "allowed.txt"), "allowed");
    await symlink(join(directory, "allowed.txt"), join(directory, "linked.txt"));
    assert.equal(await resolveResourcePath(directory, "/allowed.txt"), await realpath(join(directory, "allowed.txt")));
    await assert.rejects(resolveResourcePath(directory, "/%2e%2e/outside"));
    await assert.rejects(resolveResourcePath(directory, "/linked.txt"));
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("only the exact workbench URL is allowed to issue privileged IPC", () => {
  assert.equal(isTrustedWorkbenchUrl("studio://workbench/index.html"), true);
  for (const url of ["preview://app/index.html", "studio://workbench/other.html", "https://workbench/index.html", "studio://workbench/index.html?spoof=1"]) {
    assert.equal(isTrustedWorkbenchUrl(url), false);
  }
});
