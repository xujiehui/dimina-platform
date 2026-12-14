import { BuildManager } from "@dimina-studio/tool-core";
import { DiminaCompilerAdapter } from "@dimina-studio/dimina-adapter";
import type { Workspace } from "@dimina-studio/contracts";

const compilerEntry = process.env.DIMINA_COMPILER_ENTRY;
const dataDirectory = process.env.DIMINA_DATA_DIRECTORY;
if (!compilerEntry || !dataDirectory) throw new Error("Tool process configuration is missing");

const manager = new BuildManager({
  adapter: new DiminaCompilerAdapter({ nodeExecutable: process.execPath, compilerEntry }),
  dataDirectory,
});
manager.subscribe((event) => {
  if (process.connected) process.send?.({ kind: "event", event });
});

let disposing = false;
async function dispose(): Promise<void> {
  if (disposing) return;
  disposing = true;
  await manager.dispose();
  process.exit(0);
}

process.on("message", (message: { operation: string; requestId: string; workspace: Workspace; workspaceId: string }) => {
  if (message.operation === "dispose") { void dispose(); return; }
  if (message.operation === "cancel") { manager.cancel(message.workspaceId); return; }
  if (message.operation !== "start" || disposing) return;
  try {
    const task = manager.start(message.workspace);
    process.send?.({ kind: "response", requestId: message.requestId, buildId: task.buildId });
    void task.result.catch((error: unknown) => console.error(error));
  } catch (error) {
    process.send?.({ kind: "response", requestId: message.requestId, error: error instanceof Error ? error.message : String(error) });
  }
});
process.once("disconnect", () => void dispose());
process.once("SIGTERM", () => void dispose());
