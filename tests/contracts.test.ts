import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { relativePathSchema, studioRequestSchema } from "@dimina-studio/contracts";

test("IPC rejects unknown operations, wrong protocol versions and arbitrary extra fields", () => {
  const envelope = { protocolVersion: 1, requestId: randomUUID() };
  assert.equal(studioRequestSchema.safeParse({ ...envelope, operation: "shell.execute", command: "anything" }).success, false);
  assert.equal(studioRequestSchema.safeParse({ ...envelope, operation: "workspace.open", protocolVersion: 2 }).success, false);
  assert.equal(studioRequestSchema.safeParse({ ...envelope, operation: "workspace.open", rootPath: "/etc" }).success, false);
  assert.equal(studioRequestSchema.safeParse({ ...envelope, operation: "workspace.open" }).success, true);
});

test("file requests are limited to unambiguous project-relative paths", () => {
  for (const invalidPath of ["../outside", "/etc/passwd", "pages/../../outside", "C:\\outside", "pages\\index.js", "pages//index.js", "pages/./index.js"]) {
    assert.equal(relativePathSchema.safeParse(invalidPath).success, false, invalidPath);
  }
  assert.equal(relativePathSchema.safeParse("pages/index/index.js").success, true);
});
