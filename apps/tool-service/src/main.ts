import { isAbsolute } from "node:path";
import { PROTOCOL_VERSION } from "@dimina-studio/contracts";
import { toolServiceRequestSchema, type ToolServiceMessage } from "@dimina-studio/contracts/tool-service";
import { DiminaCompilerAdapter } from "@dimina-studio/dimina-adapter";
import { ToolService } from "./service.js";

async function runService(): Promise<void> {
  if (!process.send) throw new Error("The tool service must be launched with a private Node IPC channel.");
  const [majorVersion, minorVersion, patchVersion] = process.versions.node.split(".").map(Number);
  if (majorVersion < 22 || majorVersion === 22 && (minorVersion < 22 || minorVersion === 22 && patchVersion < 3)) {
    throw new Error(`The compiler service requires Node >=22.22.3; current version is ${process.versions.node}.`);
  }
  function readDirectorySetting(settingName: string): string {
    const settingValue = process.env[settingName];
    if (!settingValue || !isAbsolute(settingValue)) throw new Error(`${settingName} must be an absolute path.`);
    return settingValue;
  }

  function sendMessage(message: ToolServiceMessage): Promise<void> {
    return new Promise((resolveSend, rejectSend) => {
      if (!process.connected) { rejectSend(new Error("The parent IPC channel is closed.")); return; }
      process.send!(message, (error) => error ? rejectSend(error) : resolveSend());
    });
  }

  const service = new ToolService({
    adapter: new DiminaCompilerAdapter({ nodeExecutable: process.execPath, compilerEntry: readDirectorySetting("DIMINA_COMPILER_ENTRY") }),
    dataDirectory: readDirectorySetting("DIMINA_DATA_DIRECTORY"),
    templateDirectory: readDirectorySetting("DIMINA_TEMPLATE_DIRECTORY"),
    previewDirectory: process.env.DIMINA_PREVIEW_DIRECTORY === undefined ? undefined : readDirectorySetting("DIMINA_PREVIEW_DIRECTORY"),
    onBuildEvent: (event) => {
      void sendMessage({ protocolVersion: PROTOCOL_VERSION, kind: "build.event", event }).catch((error: unknown) => console.error(error));
    },
  });
  let stopping = false;
  let pendingRequest = Promise.resolve();
  async function stopService(): Promise<void> {
    stopping = true;
    await service.dispose();
    if (process.connected) process.disconnect();
  }
  process.on("message", (message: unknown) => {
    const parsedRequest = toolServiceRequestSchema.safeParse(message);
    if (!parsedRequest.success) { console.error("Rejected an invalid tool service IPC request."); return; }
    if (stopping) return;
    if (parsedRequest.data.operation === "service.shutdown") stopping = true;
    pendingRequest = pendingRequest.then(async () => {
      const response = service.handleRequest(parsedRequest.data).then(sendMessage);
      if (parsedRequest.data.operation === "artifact.export" || parsedRequest.data.operation === "devicePreview.start") {
        // Package preparation must not hold up preview, cancellation, stop or shutdown requests.
        void response.catch(async (error: unknown) => {
          console.error(error);
          await stopService();
          process.exitCode = 1;
        });
        return;
      }
      await response;
      if (parsedRequest.data.operation === "service.shutdown") await stopService();
    }).catch(async (error: unknown) => {
      console.error(error);
      await stopService();
      process.exitCode = 1;
    });
  });
  const handleDisconnect = () => { void stopService().catch((error: unknown) => { console.error(error); process.exitCode = 1; }); };
  process.once("disconnect", handleDisconnect);
  process.once("SIGTERM", handleDisconnect);
  process.once("SIGINT", handleDisconnect);
}

void runService().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
  if (process.connected) process.disconnect();
});
