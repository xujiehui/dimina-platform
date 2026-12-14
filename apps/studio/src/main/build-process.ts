import { fork, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { BuildEvent, Workspace } from "@dimina-studio/contracts";

export interface BuildProcessOptions {
  workerEntry: string;
  nodeExecutable: string;
  compilerEntry: string;
  dataDirectory: string;
  onEvent: (event: BuildEvent) => void;
  onFailure: (message: string) => void;
}

export class BuildProcess {
  private child?: ChildProcess;
  private requests = new Map<string, { resolve: (buildId: string) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();

  constructor(private readonly options: BuildProcessOptions) {}

  async start(workspace: Workspace): Promise<{ buildId: string }> {
    const child = this.ensureChild();
    const requestId = randomUUID();
    const buildId = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.requests.delete(requestId);
        reject(new Error("Build process did not respond"));
      }, 15_000);
      this.requests.set(requestId, { resolve, reject, timer });
      child.send({ operation: "start", requestId, workspace });
    });
    return { buildId };
  }

  cancel(workspaceId: string): void {
    if (this.child?.connected) this.child.send({ operation: "cancel", workspaceId });
  }

  async dispose(): Promise<void> {
    const child = this.child;
    if (!child) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
      child.once("exit", () => { clearTimeout(timer); resolve(); });
      if (child.connected) child.send({ operation: "dispose" });
      else child.kill("SIGTERM");
    });
  }

  private ensureChild(): ChildProcess {
    if (this.child?.connected) return this.child;
    const child = fork(this.options.workerEntry, [], {
      execPath: this.options.nodeExecutable,
      execArgv: [],
      env: {
        PATH: process.env.PATH ?? "",
        SystemRoot: process.env.SystemRoot ?? "",
        TEMP: process.env.TEMP ?? "",
        TMPDIR: process.env.TMPDIR ?? "",
        LANG: process.env.LANG ?? "en_US.UTF-8",
        DIMINA_COMPILER_ENTRY: this.options.compilerEntry,
        DIMINA_DATA_DIRECTORY: this.options.dataDirectory,
      },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    this.child = child;
    child.stdout?.on("data", (message: Buffer) => console.log(`[tool] ${message.toString().slice(0, 4000)}`));
    child.stderr?.on("data", (message: Buffer) => console.error(`[tool] ${message.toString().slice(0, 4000)}`));
    child.on("message", (message: { kind?: string; requestId?: string; buildId?: string; error?: string; event?: BuildEvent }) => {
      if (message.kind === "event" && message.event) this.options.onEvent(message.event);
      if (message.kind === "response" && message.requestId) {
        const request = this.requests.get(message.requestId);
        if (!request) return;
        clearTimeout(request.timer);
        this.requests.delete(message.requestId);
        if (message.error) request.reject(new Error(message.error));
        else request.resolve(message.buildId ?? "");
      }
    });
    const rejectRequests = (message: string) => {
      for (const request of this.requests.values()) {
        clearTimeout(request.timer);
        request.reject(new Error(message));
      }
      this.requests.clear();
    };
    child.once("error", (error) => {
      rejectRequests(error.message);
      this.options.onFailure(error.message);
    });
    child.once("exit", (code, signal) => {
      if (this.child === child) this.child = undefined;
      const message = `Tool process exited (${code ?? signal})`;
      rejectRequests(message);
      if (code !== 0) this.options.onFailure(message);
    });
    return child;
  }
}
