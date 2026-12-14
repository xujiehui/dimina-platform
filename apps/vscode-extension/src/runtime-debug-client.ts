import { createConnection, type Socket } from "node:net";
import { randomUUID } from "node:crypto";

export interface RuntimeDebugEvent {
  sessionId: string;
  targetId: string;
  kind: "target" | "removed" | "event";
  target?: { targetId: string; type: "worker" | "iframe"; url: string };
  method?: string;
  params?: Record<string, unknown>;
}

export class RuntimeDebugClient {
  private socket?: Socket;
  private incoming = "";
  private closed = false;
  private readonly requests = new Map<string, {
    resolve: (result: Record<string, unknown>) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();

  constructor(private readonly onEvent: (event: RuntimeDebugEvent) => void, private readonly onFailure: (error: Error) => void) {}

  async connect(): Promise<void> {
    const pipe = process.env.DIMINA_DEBUG_PIPE;
    const token = process.env.DIMINA_DEBUG_TOKEN;
    if (!pipe || !token || !/^[a-f0-9]{64}$/.test(token)) {
      throw new Error("Runtime debugging requires the updated standalone Dimina Studio desktop build. No external IDE debug port will be used.");
    }
    const socket = createConnection(pipe);
    this.socket = socket;
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => this.receive(chunk));
    socket.on("error", (error) => this.fail(error));
    socket.on("close", () => this.fail(new Error("The private runtime debug bridge disconnected.")));
    await new Promise<void>((resolveConnected, rejectConnected) => {
      const timer = setTimeout(() => { socket.destroy(); rejectConnected(new Error("The private runtime debug bridge did not connect.")); }, 5_000);
      socket.once("connect", () => { clearTimeout(timer); resolveConnected(); });
      socket.once("error", (error) => { clearTimeout(timer); rejectConnected(error); });
    });
    await this.request({ operation: "hello", token });
  }

  open(session: { sessionId: string; buildId: string; url: string }): Promise<Record<string, unknown>> {
    return this.request({ operation: "open", sessionId: session.sessionId, buildId: session.buildId, url: session.url });
  }

  command(sessionId: string, targetId: string, method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    return this.request({ operation: "command", sessionId, targetId, method, params });
  }

  async dispose(sessionId?: string): Promise<void> {
    if (this.closed) return;
    if (sessionId && this.socket && !this.socket.destroyed) {
      await this.request({ operation: "close", sessionId }).catch(() => undefined);
    }
    this.closed = true;
    this.rejectRequests(new Error("The preview debug session was closed."));
    this.socket?.destroy();
    this.socket = undefined;
  }

  private request(message: Record<string, unknown>): Promise<Record<string, unknown>> {
    const socket = this.socket;
    if (this.closed || !socket || socket.destroyed) return Promise.reject(new Error("The runtime debug bridge is not connected."));
    if (this.requests.size >= 24 || socket.writableLength > 512_000) return Promise.reject(new Error("The runtime debug bridge is busy; retry after pending operations finish."));
    const identifier = randomUUID();
    return new Promise((resolveRequest, rejectRequest) => {
      const timer = setTimeout(() => {
        this.requests.delete(identifier);
        rejectRequest(new Error(`Runtime debugging timed out: ${String(message.method ?? message.operation)}.`));
      }, 20_000);
      this.requests.set(identifier, { resolve: resolveRequest, reject: rejectRequest, timer });
      socket.write(`${JSON.stringify({ id: identifier, ...message })}\n`);
    });
  }

  private receive(chunk: string): void {
    if (this.closed) return;
    this.incoming += chunk;
    if (this.incoming.length > 8_000_000) { this.fail(new Error("Runtime debug response exceeded its size limit.")); return; }
    let newline = this.incoming.indexOf("\n");
    while (newline !== -1) {
      const line = this.incoming.slice(0, newline);
      this.incoming = this.incoming.slice(newline + 1);
      let message: Record<string, unknown>;
      try { message = JSON.parse(line); }
      catch { this.fail(new Error("The private runtime debug bridge returned invalid JSON.")); return; }
      if (!message || typeof message !== "object" || Array.isArray(message)) { this.fail(new Error("Invalid runtime debug message.")); return; }
      if (typeof message.id === "string") {
        const pending = this.requests.get(message.id);
        if (pending) {
          this.requests.delete(message.id);
          clearTimeout(pending.timer);
          if (typeof message.error === "string") pending.reject(new Error(message.error.slice(0, 2_000)));
          else if (message.result && typeof message.result === "object" && !Array.isArray(message.result)) pending.resolve(message.result as Record<string, unknown>);
          else pending.reject(new Error("Invalid runtime debug result."));
        }
      } else if (typeof message.sessionId === "string" && typeof message.targetId === "string" && ["target", "removed", "event"].includes(String(message.kind))) {
        this.onEvent(message as unknown as RuntimeDebugEvent);
      }
      newline = this.incoming.indexOf("\n");
    }
  }

  private fail(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.rejectRequests(error);
    this.socket?.destroy();
    this.socket = undefined;
    this.onFailure(error);
  }

  private rejectRequests(error: Error): void {
    for (const pending of this.requests.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.requests.clear();
  }
}
