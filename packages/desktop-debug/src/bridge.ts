import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { chmod, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app, webContents, type WebContents, type WebFrameMain } from "electron";
import {
  MAX_JSON_BYTES, acceptCommandResult, assertBoundedJson, createTargetPolicy, filterTargetEvent, isRuntimeDocument,
  isRuntimeResource, parseRuntimeScope, readProtocolRecord, requireIdentifier, requireOnlyKeys, validateCommand,
  type ProtocolRecord, type RuntimeScope, type TargetPolicy,
} from "./policy.js";

export { APP_DATA_EXPRESSION, RENDER_METRICS_EXPRESSION } from "./policy.js";

const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_PENDING_REQUESTS = 16;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_INITIAL_EVENTS = 512;
const MAX_INITIAL_EVENT_BYTES = 2 * 1024 * 1024;
const MAX_ATTACHMENTS = 64;
const AUTHENTICATION_TIMEOUT_MS = 5000;
const CDP_TIMEOUT_MS = 5000;
const CLEANUP_TIMEOUT_MS = 1000;
const MAX_RECORDING_MS = 120_000;
const AUTO_ATTACH_PARAMS = {
  autoAttach: true, waitForDebuggerOnStart: false, flatten: true,
  filter: [{ type: "iframe" }, { type: "worker" }, { exclude: true }],
};

interface LiveRuntime {
  contents: WebContents;
  frame: WebFrameMain;
}

interface Attachment {
  targetId: string;
  cdpSessionId: string;
  parentSessionId: string;
  type: string;
  url: string;
  openerFrameId: string;
  policy?: TargetPolicy;
  profilingSince?: number;
  samplingSince?: number;
}

interface BridgeState {
  server: Server;
  connections: Set<BridgeConnection>;
  owners: Map<number, RuntimeSession>;
  token: string;
  pipe: string;
  directory: string;
  closed: boolean;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 1024) : "The runtime debug operation failed.";
}

function isFrameLive(contents: WebContents, frame: WebFrameMain, scope: RuntimeScope): boolean {
  try {
    if (contents.isDestroyed() || frame.isDestroyed() || frame.detached || frame === contents.mainFrame || !frame.parent) return false;
    if (!contents.mainFrame.framesInSubtree.includes(frame) || !isRuntimeDocument(scope, frame.url)) return false;
    // A same-origin subframe is not an isolated CDP target. Never substitute its
    // parent page, which could be the IDE, when an OOPIF is unavailable.
    const parentOrigin = frame.parent.origin || new URL(frame.parent.url).origin;
    return parentOrigin !== scope.origin;
  } catch { return false; }
}

function findLiveRuntime(scope: RuntimeScope): LiveRuntime {
  const matches: LiveRuntime[] = [];
  for (const contents of webContents.getAllWebContents()) {
    if (contents.isDestroyed()) continue;
    try {
      for (const frame of contents.mainFrame.framesInSubtree) {
        if (isFrameLive(contents, frame, scope)) matches.push({ contents, frame });
      }
    } catch { /* A window can disappear while the frame list is being collected. */ }
  }
  if (matches.length !== 1) throw new Error("Exactly one existing cross-origin runtime iframe must match the ticket URL.");
  return matches[0];
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => { const timer = setTimeout(resolve, milliseconds); timer.unref(); });
}

class RuntimeSession {
  private readonly attachments = new Map<string, Attachment>();
  private readonly retiringAttachments = new Set<Attachment>();
  private readonly targets = new Map<string, Attachment>();
  private readonly pendingCommands = new Set<(reason: Error) => void>();
  private readonly initialEvents: string[] = [];
  private initialEventBytes = 0;
  private readonly ownedFrameIds = new Set<string>();
  private rootFrameId = "";
  private opened = false;
  private disposed = false;
  private ownsDebugger = false;
  private disposal?: Promise<void>;
  private sweepTimer?: ReturnType<typeof setInterval>;
  private readonly debuggerTransport: WebContents["debugger"];
  private readonly contentsId: number;

  constructor(
    readonly sessionId: string,
    readonly buildId: string,
    private readonly scope: RuntimeScope,
    private readonly runtime: LiveRuntime,
    private readonly connection: BridgeConnection,
    private readonly state: BridgeState,
  ) {
    this.debuggerTransport = runtime.contents.debugger;
    this.contentsId = runtime.contents.id;
  }

  private readonly onDebuggerMessage = (_event: unknown, method: string, value: unknown, cdpSessionId = ""): void => {
    if (this.disposed) return;
    try {
      if (!this.isLive()) { void this.dispose(); return; }
      const params = readProtocolRecord(value);
      if (method === "Target.attachedToTarget") {
        this.acceptAttachment(params, cdpSessionId);
        return;
      }
      if (method === "Target.detachedFromTarget") {
        if (typeof params.sessionId === "string") this.removeAttachment(params.sessionId, false);
        return;
      }
      if (method === "Target.targetInfoChanged") {
        this.acceptTargetInfo(params.targetInfo);
        return;
      }
      if (method === "Target.targetDestroyed") {
        for (const attachment of [...this.attachments.values()]) if (attachment.targetId === params.targetId) this.removeAttachment(attachment.cdpSessionId, false);
        return;
      }
      const attachment = this.attachments.get(cdpSessionId);
      if (!attachment?.policy || this.targets.get(attachment.targetId) !== attachment) return;
      const filtered = filterTargetEvent(attachment.policy, method, params);
      if (filtered) this.emit({ sessionId: this.sessionId, targetId: attachment.targetId, kind: "event", method, params: filtered });
      else if (method === "Debugger.paused") void this.sendCdp("Debugger.resume", {}, cdpSessionId).catch(() => undefined);
    } catch {
      // Malformed or oversized target events must not escape to the Electron main
      // event emitter. Fail closed, including resuming any outstanding pause.
      void this.dispose();
    }
  };

  private readonly onDebuggerDetached = (): void => {
    this.ownsDebugger = false;
    void this.dispose();
  };

  private readonly onFrameNavigation = (): void => {
    if (!this.isLive()) void this.dispose();
  };

  private readonly onContentsDestroyed = (): void => { void this.dispose(); };

  isLive(): boolean {
    return !this.disposed && isFrameLive(this.runtime.contents, this.runtime.frame, this.scope);
  }

  private assertLive(): void {
    if (!this.isLive() || !this.ownsDebugger || !this.debuggerTransport.isAttached()) {
      void this.dispose();
      throw new Error("The authorized runtime iframe is no longer live.");
    }
  }

  async initialize(): Promise<void> {
    const contents = this.runtime.contents;
    if (!this.isLive()) throw new Error("The runtime iframe disappeared before attachment.");
    if (this.debuggerTransport.isAttached()) throw new Error("This window already has an attached debugger; the bridge will not replace it.");
    this.debuggerTransport.on("message", this.onDebuggerMessage);
    this.debuggerTransport.on("detach", this.onDebuggerDetached);
    contents.on("destroyed", this.onContentsDestroyed);
    contents.on("did-frame-navigate", this.onFrameNavigation);
    contents.on("did-navigate-in-page", this.onFrameNavigation);
    contents.on("render-process-gone", this.onContentsDestroyed);
    this.debuggerTransport.attach("1.3");
    this.ownsDebugger = true;
    await this.readOwnedFrameTree();
    await this.sendCdp("Target.setDiscoverTargets", { discover: true, filter: AUTO_ATTACH_PARAMS.filter });
    await this.sendCdp("Target.setAutoAttach", AUTO_ATTACH_PARAMS);
    await this.attachExistingRuntimeIframe();
    // setAutoAttach also attaches existing related workers. Recursing on each
    // iframe is essential: root-page auto-attach alone does not reach all workers.
    const discoveryDeadline = Date.now() + 1500;
    while (this.targets.size === 0 && Date.now() < discoveryDeadline) {
      this.assertLive();
      await delay(15);
    }
    this.assertLive();
    if (![...this.targets.values()].some((target) => target.type === "iframe")) throw new Error("Chromium did not expose an isolated runtime iframe target.");
    this.sweepTimer = setInterval(() => {
      if (!this.isLive()) { void this.dispose(); return; }
      const now = Date.now();
      if ([...this.targets.values()].some((target) => target.profilingSince !== undefined && now - target.profilingSince > MAX_RECORDING_MS ||
        target.samplingSince !== undefined && now - target.samplingSince > MAX_RECORDING_MS)) void this.dispose();
    }, 500);
    this.sweepTimer.unref();
  }

  publishInitialEvents(): void {
    if (this.disposed) return;
    this.opened = true;
    for (const packet of this.initialEvents) this.connection.writeSerialized(packet);
    this.initialEvents.length = 0;
    this.initialEventBytes = 0;
  }

  private emit(event: ProtocolRecord): void {
    if (this.disposed && event.kind !== "removed") return;
    const serialized = this.connection.serialize(event);
    if (this.opened) this.connection.writeSerialized(serialized);
    else {
      const bytes = Buffer.byteLength(serialized);
      if (this.initialEvents.length >= MAX_INITIAL_EVENTS || this.initialEventBytes + bytes > MAX_INITIAL_EVENT_BYTES) {
        void this.dispose();
        throw new Error("The runtime initialization event buffer is full.");
      }
      this.initialEvents.push(serialized);
      this.initialEventBytes += bytes;
    }
  }

  private sendCdp(method: string, params: object = {}, cdpSessionId?: string): Promise<unknown> {
    if (this.disposed || !this.ownsDebugger) return Promise.reject(new Error("The runtime debugger is closed."));
    if (!this.isLive()) {
      void this.dispose();
      return Promise.reject(new Error("The authorized runtime iframe is no longer live."));
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error: Error | undefined, result?: unknown): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.pendingCommands.delete(cancel);
        if (error) reject(error); else resolve(result);
      };
      const cancel = (reason: Error): void => finish(reason);
      const timer = setTimeout(() => {
        finish(new Error("The runtime CDP request timed out."));
        void this.dispose();
      }, CDP_TIMEOUT_MS);
      timer.unref();
      this.pendingCommands.add(cancel);
      try {
        this.debuggerTransport.sendCommand(method, params, cdpSessionId).then(
          (result: unknown) => finish(undefined, result),
          (error: unknown) => finish(new Error(errorMessage(error))),
        );
      } catch (error) { finish(new Error(errorMessage(error))); }
    });
  }

  private async readOwnedFrameTree(cdpSessionId?: string): Promise<void> {
    const result = readProtocolRecord(await this.sendCdp("Page.getFrameTree", {}, cdpSessionId));
    const pending: unknown[] = [result.frameTree];
    let frameCount = 0;
    if (!cdpSessionId) this.ownedFrameIds.clear();
    while (pending.length) {
      const entry = readProtocolRecord(pending.pop());
      const frame = readProtocolRecord(entry.frame);
      frameCount += 1;
      if (frameCount > 512) throw new Error("The window frame tree exceeds the debugger limit.");
      if (!cdpSessionId && frameCount === 1 && typeof frame.id === "string") this.rootFrameId = frame.id;
      if (typeof frame.id === "string" && isRuntimeDocument(this.scope, frame.url) && frame.id !== this.rootFrameId) this.ownedFrameIds.add(frame.id);
      if (Array.isArray(entry.childFrames)) {
        if (entry.childFrames.length + pending.length + frameCount > 512) throw new Error("The window frame tree exceeds the debugger limit.");
        pending.push(...entry.childFrames);
      }
    }
  }

  private async attachExistingRuntimeIframe(): Promise<void> {
    const result = readProtocolRecord(await this.sendCdp("Target.getTargets"));
    if (!Array.isArray(result.targetInfos)) return;
    for (const value of result.targetInfos.slice(0, 4096)) {
      const target = readProtocolRecord(value);
      if (target.type !== "iframe" || typeof target.targetId !== "string" || !this.ownedFrameIds.has(target.targetId) ||
        !isRuntimeDocument(this.scope, target.url) || [...this.attachments.values()].some((attachment) => attachment.targetId === target.targetId)) continue;
      this.assertLive();
      const attached = readProtocolRecord(await this.sendCdp("Target.attachToTarget", { targetId: target.targetId, flatten: true }));
      if (typeof attached.sessionId === "string" && !this.attachments.has(attached.sessionId)) {
        this.acceptAttachment({ sessionId: attached.sessionId, targetInfo: target, waitingForDebugger: false }, "");
      }
    }
  }

  private isAuthorizedWorkerParent(attachment: Attachment): boolean {
    const parent = this.attachments.get(attachment.parentSessionId);
    if (parent?.policy && this.targets.get(parent.targetId) === parent) return true;
    // Some Chromium versions report an existing worker at the root session, but
    // supply its owning frame. Never infer ownership from its URL alone.
    return !!attachment.openerFrameId && this.ownedFrameIds.has(attachment.openerFrameId) &&
      [...this.targets.values()].some((target) => target.type === "iframe" && target.targetId === attachment.openerFrameId);
  }

  private promoteAttachment(attachment: Attachment): boolean {
    if (attachment.policy || this.targets.has(attachment.targetId) || !this.isLive()) return false;
    const allowed = attachment.type === "iframe"
      ? attachment.targetId !== this.rootFrameId && isRuntimeDocument(this.scope, attachment.url) && this.ownedFrameIds.has(attachment.targetId)
      : attachment.type === "worker" && isRuntimeResource(this.scope, attachment.url) && this.isAuthorizedWorkerParent(attachment);
    if (!allowed || attachment.type !== "iframe" && attachment.type !== "worker") return false;
    attachment.policy = createTargetPolicy(this.scope, attachment.type, attachment.targetId);
    this.targets.set(attachment.targetId, attachment);
    this.emit({ sessionId: this.sessionId, targetId: attachment.targetId, kind: "target", target: {
      targetId: attachment.targetId, type: attachment.type, url: attachment.url,
    } });
    return true;
  }

  private acceptAttachment(params: ProtocolRecord, parentSessionId: string): void {
    if (typeof params.sessionId !== "string" || this.attachments.has(params.sessionId)) return;
    const info = readProtocolRecord(params.targetInfo);
    if (typeof info.targetId !== "string" || typeof info.type !== "string" || typeof info.url !== "string") return;
    if (parentSessionId && !this.attachments.has(parentSessionId)) return;
    if (this.attachments.size + this.retiringAttachments.size >= MAX_ATTACHMENTS) {
      void this.sendCdp("Runtime.runIfWaitingForDebugger", {}, params.sessionId).catch(() => undefined);
      void this.sendCdp("Target.detachFromTarget", { sessionId: params.sessionId }).catch(() => undefined);
      return;
    }
    const attachment: Attachment = { targetId: info.targetId, cdpSessionId: params.sessionId, parentSessionId, type: info.type,
      url: info.url, openerFrameId: typeof info.openerFrameId === "string" ? info.openerFrameId : "" };
    this.attachments.set(attachment.cdpSessionId, attachment);
    this.promoteAttachment(attachment);
    void this.configureAttachment(attachment, params.waitingForDebugger === true).catch(() => {
      if (!this.disposed) this.removeAttachment(attachment.cdpSessionId);
    });
    for (const candidate of this.attachments.values()) {
      if (candidate !== attachment && this.promoteAttachment(candidate)) void this.sendCdp("Runtime.enable", {}, candidate.cdpSessionId).catch(() => undefined);
    }
  }

  private async configureAttachment(attachment: Attachment, waitingForDebugger: boolean): Promise<void> {
    if (waitingForDebugger) await this.sendCdp("Runtime.runIfWaitingForDebugger", {}, attachment.cdpSessionId);
    if (attachment.type === "iframe") {
      // Page.getFrameTree stops at OOPIF boundaries. Walk each related iframe's
      // own tree; otherwise the preview inside a Webview is absent from the root.
      await this.readOwnedFrameTree(attachment.cdpSessionId);
      this.promoteAttachment(attachment);
      for (const candidate of this.attachments.values()) {
        if (candidate !== attachment && this.promoteAttachment(candidate)) {
          void this.sendCdp("Runtime.enable", {}, candidate.cdpSessionId).catch(() => undefined);
        }
      }
    }
    if (attachment.type === "iframe" || attachment.type === "worker") {
      // Target is not implemented by every worker backend. The owning iframe's
      // auto-attach still discovers its direct workers when that happens.
      await this.sendCdp("Target.setAutoAttach", AUTO_ATTACH_PARAMS, attachment.cdpSessionId).catch(() => undefined);
    }
    if (attachment.policy) await this.sendCdp("Runtime.enable", {}, attachment.cdpSessionId);
  }

  private acceptTargetInfo(value: unknown): void {
    const info = readProtocolRecord(value);
    for (const attachment of [...this.attachments.values()]) {
      if (attachment.targetId !== info.targetId || typeof info.url !== "string") continue;
      attachment.url = info.url;
      if (attachment.policy && (info.type !== undefined && info.type !== attachment.type ||
        (attachment.type === "iframe" ? !isRuntimeDocument(this.scope, info.url) : !isRuntimeResource(this.scope, info.url)))) {
        if (attachment.type === "iframe") void this.dispose();
        else this.removeAttachment(attachment.cdpSessionId);
      } else if (this.promoteAttachment(attachment)) {
        void this.sendCdp("Runtime.enable", {}, attachment.cdpSessionId).catch(() => undefined);
      }
    }
  }

  private removeAttachment(cdpSessionId: string, cleanupTarget = true): void {
    const attachment = this.attachments.get(cdpSessionId);
    if (!attachment) return;
    this.attachments.delete(cdpSessionId);
    if (cleanupTarget && attachment.policy && !this.disposed) {
      this.retiringAttachments.add(attachment);
      void (async () => {
        try {
          await this.sendCdp("Runtime.runIfWaitingForDebugger", {}, cdpSessionId).catch(() => undefined);
          await this.sendCdp("Debugger.resume", {}, cdpSessionId).catch(() => undefined);
          await Promise.all([
            this.sendCdp("Debugger.disable", {}, cdpSessionId).catch(() => undefined),
            attachment.profilingSince === undefined ? Promise.resolve() : this.sendCdp("Profiler.stop", {}, cdpSessionId).catch(() => undefined),
            attachment.samplingSince === undefined ? Promise.resolve() : this.sendCdp("HeapProfiler.stopSampling", {}, cdpSessionId).catch(() => undefined),
          ]);
          await this.sendCdp("Target.detachFromTarget", { sessionId: cdpSessionId }).catch(() => undefined);
        } finally { this.retiringAttachments.delete(attachment); }
      })();
    }
    if (this.targets.get(attachment.targetId) === attachment) {
      this.targets.delete(attachment.targetId);
      this.emit({ sessionId: this.sessionId, targetId: attachment.targetId, kind: "removed" });
    }
    attachment.policy?.objectIds.clear();
    attachment.policy?.scripts.clear();
    attachment.policy?.requestIds.clear();
    attachment.policy?.contextIds.clear();
    attachment.policy?.breakpointIds.clear();
    for (const child of [...this.attachments.values()]) if (child.parentSessionId === cdpSessionId) this.removeAttachment(child.cdpSessionId, cleanupTarget);
  }

  async command(targetId: string, method: string, value: unknown): Promise<ProtocolRecord> {
    this.assertLive();
    const attachment = this.targets.get(targetId);
    if (!attachment?.policy || this.attachments.get(attachment.cdpSessionId) !== attachment) throw new Error("The target does not belong to this runtime session.");
    const targetResult = readProtocolRecord(await this.sendCdp("Target.getTargetInfo", { targetId }));
    const current = readProtocolRecord(targetResult.targetInfo);
    this.assertLive();
    if (this.targets.get(targetId) !== attachment || current.targetId !== targetId || current.type !== attachment.type ||
      !(attachment.type === "iframe" ? isRuntimeDocument(this.scope, current.url) : isRuntimeResource(this.scope, current.url)) ||
      attachment.type === "worker" && !this.isAuthorizedWorkerParent(attachment)) {
      if (attachment.type === "iframe") void this.dispose();
      else this.removeAttachment(attachment.cdpSessionId);
      throw new Error("The target no longer belongs to the authorized runtime.");
    }
    const params = validateCommand(attachment.policy, method, value);
    const objectGeneration = attachment.policy.objectGeneration;
    if (method === "Profiler.start" && attachment.profilingSince !== undefined ||
        method === "HeapProfiler.startSampling" && attachment.samplingSince !== undefined) {
      throw new Error("This target already has an active recording; stop it before starting another.");
    }
    if (method === "Profiler.start") attachment.profilingSince = Date.now();
    if (method === "HeapProfiler.startSampling") attachment.samplingSince = Date.now();
    let result: unknown;
    try { result = await this.sendCdp(method, params, attachment.cdpSessionId); }
    catch (error) {
      if (method === "Profiler.start") attachment.profilingSince = undefined;
      if (method === "HeapProfiler.startSampling") attachment.samplingSince = undefined;
      throw error;
    }
    if (method === "Profiler.stop" || method === "Profiler.disable") attachment.profilingSince = undefined;
    if (method === "HeapProfiler.stopSampling" || method === "HeapProfiler.disable") attachment.samplingSince = undefined;
    this.assertLive();
    if (this.targets.get(targetId) !== attachment) throw new Error("The runtime target was removed while its command was running.");
    return acceptCommandResult(attachment.policy, method, params, result, objectGeneration);
  }

  dispose(): Promise<void> {
    if (this.disposal) return this.disposal;
    // A socket backpressure failure can re-enter disposal while removals publish.
    this.disposal = Promise.resolve();
    this.disposed = true;
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    const contents = this.runtime.contents;
    this.debuggerTransport.removeListener("message", this.onDebuggerMessage);
    contents.removeListener("destroyed", this.onContentsDestroyed);
    contents.removeListener("did-frame-navigate", this.onFrameNavigation);
    contents.removeListener("did-navigate-in-page", this.onFrameNavigation);
    contents.removeListener("render-process-gone", this.onContentsDestroyed);
    for (const cancel of [...this.pendingCommands]) cancel(new Error("The runtime debug session was closed."));
    const attachments = [...new Set([...this.attachments.values(), ...this.retiringAttachments])];
    if (this.opened) for (const attachment of this.targets.values()) {
      this.emit({ sessionId: this.sessionId, targetId: attachment.targetId, kind: "removed" });
    }
    this.initialEvents.length = 0;
    this.initialEventBytes = 0;
    this.attachments.clear();
    this.retiringAttachments.clear();
    this.targets.clear();
    const cleanupCommand = async (method: string, params: object, cdpSessionId?: string): Promise<void> => {
      // A closing window can lose its iframe while isDestroyed() is still false.
      // Recheck before every native call: CDP into that teardown can segfault.
      if (!this.ownsDebugger || !isFrameLive(contents, this.runtime.frame, this.scope) || !this.debuggerTransport.isAttached()) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          this.debuggerTransport.sendCommand(method, params, cdpSessionId),
          new Promise<void>((resolve) => { timer = setTimeout(resolve, CLEANUP_TIMEOUT_MS); timer.unref(); }),
        ]);
      } catch { /* Target destruction and an already-resumed pause are expected. */ }
      finally { if (timer) clearTimeout(timer); }
    };
    this.disposal = (async () => {
      try {
        await Promise.all(attachments.map(async (attachment) => {
          await cleanupCommand("Runtime.runIfWaitingForDebugger", {}, attachment.cdpSessionId);
          await cleanupCommand("Debugger.resume", {}, attachment.cdpSessionId);
          await Promise.all([
            cleanupCommand("Debugger.disable", {}, attachment.cdpSessionId),
            attachment.profilingSince === undefined ? Promise.resolve() : cleanupCommand("Profiler.stop", {}, attachment.cdpSessionId),
            attachment.samplingSince === undefined ? Promise.resolve() : cleanupCommand("HeapProfiler.stopSampling", {}, attachment.cdpSessionId),
          ]);
        }));
        await cleanupCommand("Target.setAutoAttach", { autoAttach: false, waitForDebuggerOnStart: false, flatten: true });
      } finally {
        // Promise continuations can still run inside Chromium's debugger callback.
        // Detach on the next turn to avoid reentering native target destruction.
        await new Promise<void>((resolve) => setImmediate(resolve));
        // Keep observing detach until cleanup is finished, so opening DevTools
        // during cleanup never makes us detach somebody else's debugger.
        this.debuggerTransport.removeListener("detach", this.onDebuggerDetached);
        if (this.ownsDebugger && !contents.isDestroyed() && this.debuggerTransport.isAttached()) {
          try { this.debuggerTransport.detach(); } catch { /* The window may already be closing. */ }
        }
        this.ownsDebugger = false;
        for (const attachment of attachments) {
          attachment.policy?.objectIds.clear();
          attachment.policy?.scripts.clear();
          attachment.policy?.requestIds.clear();
          attachment.policy?.contextIds.clear();
          attachment.policy?.breakpointIds.clear();
        }
        if (this.state.owners.get(this.contentsId) === this) this.state.owners.delete(this.contentsId);
      }
    })();
    return this.disposal;
  }
}

class BridgeConnection {
  private input = "";
  private authenticated = false;
  private closed = false;
  private pendingRequests = 0;
  private readonly requestIds = new Set<string>();
  private requests = Promise.resolve();
  private session?: RuntimeSession;
  private readonly authenticationTimer: ReturnType<typeof setTimeout>;

  constructor(private readonly socket: Socket, private readonly state: BridgeState) {
    socket.setEncoding("utf8");
    this.authenticationTimer = setTimeout(() => this.dispose(), AUTHENTICATION_TIMEOUT_MS);
    this.authenticationTimer.unref();
    socket.on("data", this.onData);
    socket.on("drain", this.onDrain);
    socket.on("close", this.onClose);
    socket.on("error", this.onError);
  }

  private readonly onDrain = (): void => { if (!this.closed) this.socket.resume(); };
  private readonly onClose = (): void => this.dispose();
  private readonly onError = (): void => this.dispose();

  private readonly onData = (chunk: string | Buffer): void => {
    if (this.closed) return;
    this.input += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    if (Buffer.byteLength(this.input) > MAX_REQUEST_BYTES * 2) { this.dispose(); return; }
    let boundary = this.input.indexOf("\n");
    while (boundary !== -1 && !this.closed) {
      const line = this.input.slice(0, boundary);
      this.input = this.input.slice(boundary + 1);
      if (!line || Buffer.byteLength(line) > MAX_REQUEST_BYTES || this.pendingRequests >= MAX_PENDING_REQUESTS) { this.dispose(); return; }
      let request: ProtocolRecord;
      try {
        request = readProtocolRecord(JSON.parse(line));
        const identifier = requireIdentifier(request.id, "request id");
        if (this.requestIds.has(identifier)) throw new Error("A request id is already pending.");
        this.requestIds.add(identifier);
      } catch {
        this.write({ id: "invalid", error: "Invalid runtime debug request." });
        this.socket.end();
        this.dispose(false);
        return;
      }
      this.pendingRequests += 1;
      this.requests = this.requests.then(async () => {
        if (this.closed) return;
        try { await this.dispatch(request); }
        catch (error) {
          this.write({ id: request.id, error: errorMessage(error) });
          if (!this.authenticated) { this.socket.end(); this.dispose(false); }
        }
        finally {
          this.pendingRequests -= 1;
          this.requestIds.delete(request.id as string);
        }
      }).catch(() => this.dispose());
      boundary = this.input.indexOf("\n");
    }
    if (Buffer.byteLength(this.input) > MAX_REQUEST_BYTES) this.dispose();
  };

  serialize(packet: ProtocolRecord): string {
    assertBoundedJson(packet);
    const serialized = `${JSON.stringify(packet)}\n`;
    if (Buffer.byteLength(serialized) > MAX_JSON_BYTES) throw new Error("The JSON response exceeded the runtime size limit.");
    return serialized;
  }

  writeSerialized(packet: string): void {
    if (this.closed || this.socket.destroyed) return;
    if (this.socket.writableLength + Buffer.byteLength(packet) > MAX_OUTPUT_BYTES) { this.dispose(); return; }
    if (!this.socket.write(packet)) this.socket.pause();
  }

  private write(packet: ProtocolRecord): void {
    if (!this.closed) this.writeSerialized(this.serialize(packet));
  }

  private async dispatch(request: ProtocolRecord): Promise<void> {
    if (!this.authenticated) {
      requireOnlyKeys(request, ["id", "operation", "token"]);
      const token = typeof request.token === "string" ? Buffer.from(request.token, "utf8") : Buffer.alloc(0);
      const expected = Buffer.from(this.state.token, "utf8");
      if (request.operation !== "hello" || token.length !== expected.length || !timingSafeEqual(token, expected)) {
        this.write({ id: request.id, error: "Runtime debug authentication failed." });
        this.socket.end();
        this.dispose(false);
        return;
      }
      this.authenticated = true;
      clearTimeout(this.authenticationTimer);
      this.write({ id: request.id, result: {} });
      return;
    }
    switch (request.operation) {
      case "open": {
        requireOnlyKeys(request, ["id", "operation", "sessionId", "buildId", "url"]);
        if (this.session) throw new Error("Close the existing runtime session before opening another.");
        const sessionId = requireIdentifier(request.sessionId, "session id");
        const buildId = requireIdentifier(request.buildId, "build id");
        const scope = parseRuntimeScope(request.url);
        const runtime = findLiveRuntime(scope);
        if (this.state.owners.has(runtime.contents.id)) throw new Error("This window is already owned by another runtime debug session.");
        const session = new RuntimeSession(sessionId, buildId, scope, runtime, this, this.state);
        this.session = session;
        this.state.owners.set(runtime.contents.id, session);
        try {
          await session.initialize();
          if (this.closed) { await session.dispose(); return; }
          // The client must install its session map before any target/event packet.
          this.write({ id: request.id, result: {} });
          session.publishInitialEvents();
        } catch (error) {
          await session.dispose();
          if (this.session === session) this.session = undefined;
          throw error;
        }
        return;
      }
      case "command": {
        requireOnlyKeys(request, ["id", "operation", "sessionId", "targetId", "method", "params"]);
        const session = this.requireSession(request.sessionId);
        const targetId = requireIdentifier(request.targetId, "target id");
        if (typeof request.method !== "string") throw new Error("A CDP method is required.");
        const result = await session.command(targetId, request.method, request.params === undefined ? {} : request.params);
        this.write({ id: request.id, result });
        return;
      }
      case "close": {
        requireOnlyKeys(request, ["id", "operation", "sessionId"]);
        const session = this.requireSession(request.sessionId);
        await session.dispose();
        if (this.session === session) this.session = undefined;
        this.write({ id: request.id, result: {} });
        return;
      }
      default: throw new Error("Unsupported runtime debug operation.");
    }
  }

  private requireSession(value: unknown): RuntimeSession {
    const sessionId = requireIdentifier(value, "session id");
    if (!this.session || this.session.sessionId !== sessionId) throw new Error("The runtime session does not belong to this connection.");
    return this.session;
  }

  dispose(destroySocket = true): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.authenticationTimer);
    this.socket.removeListener("data", this.onData);
    this.socket.removeListener("drain", this.onDrain);
    this.socket.removeListener("close", this.onClose);
    this.socket.removeListener("error", this.onError);
    // Keep a no-op error listener until a pending socket.end has completed.
    this.socket.once("error", () => undefined);
    if (destroySocket) this.socket.destroy();
    this.input = "";
    this.requestIds.clear();
    if (this.session) void this.session.dispose();
    this.session = undefined;
    this.state.connections.delete(this);
  }
}

let startup: Promise<void> | undefined;

/** Called by the product's Electron-main bootstrap, before extension hosts spawn. */
export async function startDesktopDebugBridge(): Promise<void> {
  startup ??= initializeBridge();
  return startup;
}

async function initializeBridge(): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "dimina-debug-"));
  let state: BridgeState | undefined;
  const shutdown = (): void => {
    if (!state || state.closed) return;
    state.closed = true;
    for (const connection of [...state.connections]) connection.dispose();
    state.server.close();
    if (process.env.DIMINA_DEBUG_PIPE === state.pipe) delete process.env.DIMINA_DEBUG_PIPE;
    if (process.env.DIMINA_DEBUG_TOKEN === state.token) delete process.env.DIMINA_DEBUG_TOKEN;
    // before-quit does not await promises. Remove the private endpoint synchronously
    // while debugger resumption/detachment proceeds without blocking the main loop.
    try { rmSync(state.directory, { recursive: true, force: true }); } catch { /* Best effort during process shutdown. */ }
  };
  try {
    chmodSync(directory, 0o700);
    const token = randomBytes(32).toString("hex");
    const pipe = process.platform === "win32" ? `\\\\.\\pipe\\dimina-debug-${process.pid}-${randomBytes(16).toString("hex")}` : join(directory, "debug.sock");
    const server = createServer((socket) => {
      if (!state || state.closed || state.connections.size >= 8) { socket.destroy(); return; }
      const connection = new BridgeConnection(socket, state);
      state.connections.add(connection);
    });
    server.maxConnections = 8;
    state = { server, connections: new Set(), owners: new Map(), token, pipe, directory, closed: false };
    app.once("before-quit", shutdown);
    // Bootstrap does not await this bridge. Publish credentials synchronously so
    // any extension host spawned after the call inherits them before our first await.
    process.env.DIMINA_DEBUG_PIPE = pipe;
    process.env.DIMINA_DEBUG_TOKEN = token;
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => { server.removeListener("listening", onListening); reject(error); };
      const onListening = (): void => { server.removeListener("error", onError); resolve(); };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen({ path: pipe, readableAll: false, writableAll: false });
    });
    if (process.platform !== "win32") await chmod(pipe, 0o600);
    if (state.closed) throw new Error("The desktop is shutting down.");
    server.on("error", shutdown);
    server.unref();
  } catch (error) {
    app.removeListener("before-quit", shutdown);
    shutdown();
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}
