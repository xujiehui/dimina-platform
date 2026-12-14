import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { request } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { build as bundle } from "esbuild";
import { unzipSync } from "fflate";
import { toDataURL } from "qrcode";

const repositoryDirectory = await realpath(fileURLToPath(new URL("../", import.meta.url)));
const rootRequire = createRequire(new URL("../package.json", import.meta.url));
const temporaryDirectory = await mkdtemp(join(await realpath(tmpdir()), "dimina-device-preview-"));
const events = new Map();
const serviceFailures = [];
let client;
let summary;

function requestPackage(url, headers = {}) {
  return new Promise((resolveResponse, rejectResponse) => {
    // Like the native Expo transport, do not synthesize browser Sec-Fetch headers.
    const operation = request(url, { method: "GET", headers }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolveResponse({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }));
      response.on("error", () => rejectResponse(new Error("LAN package response failed.")));
    });
    operation.setTimeout(10_000, () => operation.destroy(new Error("LAN request timed out.")));
    operation.on("error", () => rejectResponse(new Error("LAN package request failed.")));
    operation.end();
  });
}

async function removeTemporaryDirectory(directoryPath) {
  const status = await lstat(directoryPath);
  if (status.isDirectory() && !status.isSymbolicLink()) {
    await chmod(directoryPath, 0o700);
    for (const entry of await readdir(directoryPath)) await removeTemporaryDirectory(join(directoryPath, entry));
  }
  await rm(directoryPath, { recursive: true, force: true });
}

try {
  const clientBundle = join(temporaryDirectory, "client.cjs");
  await bundle({
    absWorkingDir: repositoryDirectory,
    stdin: {
      contents: 'export { ToolServiceClient } from "./apps/vscode-extension/src/tool-service-client.ts"; export { encodeDevicePreviewTicket, parseDevicePreviewQr, getDevicePackageUrl } from "./packages/contracts/src/device-preview.ts";',
      resolveDir: repositoryDirectory, sourcefile: "device-preview-client.ts", loader: "ts",
    },
    outfile: clientBundle, bundle: true, platform: "node", format: "cjs", target: "node22",
    tsconfig: join(repositoryDirectory, "tsconfig.json"), logLevel: "silent",
  });
  const { ToolServiceClient, encodeDevicePreviewTicket, parseDevicePreviewQr, getDevicePackageUrl } = rootRequire(clientBundle);
  client = new ToolServiceClient({
    serviceEntry: join(repositoryDirectory, "apps/tool-service/dist/main.cjs"),
    nodeExecutable: process.execPath,
    compilerEntry: join(dirname(rootRequire.resolve("@dimina/compiler")), "bin/index.js"),
    templateDirectory: join(repositoryDirectory, "templates/miniprogram"),
    dataDirectory: join(temporaryDirectory, "data"),
    onBuildEvent: (event) => { if (["succeeded", "failed", "cancelled"].includes(event.status)) events.set(event.buildId, event); },
    onOutput: () => undefined,
    onFailure: () => { serviceFailures.push("The device preview tool service failed."); },
  });
  const addresses = await client.listDevicePreviewAddresses();
  assert.ok(addresses.length > 0, "A real private LAN IPv4 interface is required; this smoke does not relax policy to loopback.");
  const workspace = await client.createProject(join(temporaryDirectory, "project"));
  const { buildId } = await client.startBuild(workspace.workspaceId);
  const deadline = Date.now() + 90_000;
  while (!events.has(buildId) && Date.now() < deadline) {
    assert.equal(serviceFailures.length, 0, "The device preview tool service must stay available.");
    await delay(25);
  }
  const completed = events.get(buildId);
  assert.equal(completed?.status, "succeeded", "Official DMCC compilation must succeed.");
  const ticket = await client.startDevicePreview(workspace.workspaceId, buildId, addresses[0].address);
  const qrPayload = encodeDevicePreviewTicket(ticket);
  assert.deepEqual(parseDevicePreviewQr(qrPayload), ticket);
  const png = await toDataURL(qrPayload, { errorCorrectionLevel: "M", margin: 4, width: 480 });
  assert.deepEqual(Buffer.from(png.slice("data:image/png;base64,".length), "base64").subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const packageUrl = getDevicePackageUrl(ticket);
  const response = await requestPackage(packageUrl);
  assert.equal(response.status, 200);
  assert.equal(response.headers["content-type"], "application/zip");
  assert.equal(response.headers["cache-control"], "no-store");
  assert.equal(Number(response.headers["content-length"]), ticket.bytes);
  const packageContent = response.body;
  assert.equal(packageContent.length, ticket.bytes);
  assert.equal(createHash("sha256").update(packageContent).digest("hex"), ticket.sha256);
  const entries = unzipSync(packageContent);
  const config = JSON.parse(Buffer.from(entries["config.json"]).toString("utf8"));
  assert.equal(config.appId, ticket.appId);
  assert.equal(config.versionCode, ticket.versionCode);
  const sourceAppConfig = JSON.parse(await readFile(join(workspace.rootPath, "app.json"), "utf8"));
  assert.equal(config.path, sourceAppConfig.pages[0]);
  assert.deepEqual(Buffer.from(entries["main/logic.js"]), await readFile(join(completed.artifact.outputPath, "main/logic.js")));
  const deniedBrowser = await requestPackage(packageUrl, { Origin: "https://untrusted.example" });
  assert.equal(deniedBrowser.status, 403);
  const deniedPath = await requestPackage(`http://${ticket.host}:${ticket.port}/`);
  assert.equal(deniedPath.status, 404);
  await client.stopDevicePreview();
  await assert.rejects(requestPackage(packageUrl));
  assert.deepEqual(await readdir(join(temporaryDirectory, "data/device-previews")), []);
  assert.deepEqual(serviceFailures, []);
  summary = {
    success: true, node: process.versions.node, appId: ticket.appId, bytes: ticket.bytes, sha256: ticket.sha256,
    checks: ["official DMCC build", "private IPC authorization", "real selected LAN interface", "canonical QR payload and PNG encoding", "immutable ZIP HTTP transfer", "QR-bound byte count and SHA-256", "native package root config", "browser origin and arbitrary path refused", "revocation closes listener and cleans owned package"],
    notTested: ["physical camera scan", "native APK/IPA build", "Android/iOS installation and business first paint"],
  };
} finally {
  try { await client?.dispose(); }
  finally { await removeTemporaryDirectory(temporaryDirectory); }
}
console.log(JSON.stringify(summary, null, 2));
