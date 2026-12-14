import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { describe, test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { RuntimeDebugClient, type RuntimeDebugEvent } from "../apps/vscode-extension/src/runtime-debug-client.js";
import type { ToolPreviewSession } from "../packages/contracts/src/tool-service.js";

interface ProtocolRequest extends Record<string, unknown> {
  id: string;
  operation: string;
}

function createPeer(socket: Socket) {
  const lines = createInterface({ input: socket, crlfDelay: Infinity });
  const requests = lines[Symbol.asyncIterator]();
  socket.once("close", () => lines.close());
  return {
    socket,
    async readRequest(): Promise<ProtocolRequest> {
      const line = await requests.next();
      assert.ok(!line.done, "The client disconnected before sending the expected request.");
      const request = JSON.parse(line.value) as ProtocolRequest;
      assert.equal(typeof request.id, "string");
      return request;
    },
    send(message: Record<string, unknown>): void {
      socket.write(`${JSON.stringify(message)}\n`);
    },
  };
}

async function createFixture(context: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "dimina-debug-client-"));
  const pipe = process.platform === "win32"
    ? `\\\\.\\pipe\\dimina-debug-test-${process.pid}-${randomUUID()}`
    : join(directory, "bridge.sock");
  const token = randomBytes(32).toString("hex");
  const previousPipe = process.env.DIMINA_DEBUG_PIPE;
  const previousToken = process.env.DIMINA_DEBUG_TOKEN;
  const sockets = new Set<Socket>();
  const events: RuntimeDebugEvent[] = [];
  const failures: Error[] = [];
  let acceptedConnections = 0;
  let acceptPeer!: (peer: ReturnType<typeof createPeer>) => void;
  const connectedPeer = new Promise<ReturnType<typeof createPeer>>((resolve) => { acceptPeer = resolve; });
  let reportFailure!: (error: Error) => void;
  const failed = new Promise<Error>((resolve) => { reportFailure = resolve; });
  const server = createServer((socket) => {
    acceptedConnections += 1;
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    acceptPeer(createPeer(socket));
  });
  const client = new RuntimeDebugClient((event) => events.push(event), (error) => {
    failures.push(error);
    reportFailure(error);
  });
  context.after(async () => {
    try {
      await client.dispose();
      for (const socket of sockets) socket.destroy();
      if (server.listening) {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => error ? reject(error) : resolve());
        });
      }
    } finally {
      try {
        await rm(directory, { recursive: true, force: true });
      } finally {
        if (previousPipe === undefined) delete process.env.DIMINA_DEBUG_PIPE;
        else process.env.DIMINA_DEBUG_PIPE = previousPipe;
        if (previousToken === undefined) delete process.env.DIMINA_DEBUG_TOKEN;
        else process.env.DIMINA_DEBUG_TOKEN = previousToken;
      }
    }
  });
  const listening = once(server, "listening");
  server.listen(pipe);
  await listening;
  process.env.DIMINA_DEBUG_PIPE = pipe;
  process.env.DIMINA_DEBUG_TOKEN = token;
  return {
    client, events, failures, failed,
    get acceptedConnections() { return acceptedConnections; },
    async countActiveConnections(): Promise<number> {
      return await new Promise<number>((resolve, reject) => {
        server.getConnections((error, count) => error ? reject(error) : resolve(count));
      });
    },
    async connect() {
      const [, peer] = await Promise.all([
        client.connect(),
        (async () => {
          const peer = await connectedPeer;
          const hello = await peer.readRequest();
          assert.deepEqual(hello, { id: hello.id, operation: "hello", token });
          peer.send({ id: hello.id, result: {} });
          return peer;
        })(),
      ]);
      return peer;
    },
  };
}

function createSession(): ToolPreviewSession {
  return {
    sessionId: randomUUID(), workspaceId: randomUUID(), buildId: randomUUID(), artifactDigest: "b".repeat(64),
    url: `http://127.0.0.1:43123/${"a".repeat(64)}/index.html`,
  };
}

// Each fixture temporarily owns the process-wide bridge environment variables.
describe("RuntimeDebugClient local IPC transport", { concurrency: false }, () => {
  test("authenticates, projects preview fields, routes out-of-order replies, forwards events and closes", { timeout: 5_000 }, async (context) => {
    const fixture = await createFixture(context);
    const peer = await fixture.connect();
    const session = createSession();
    const [opened] = await Promise.all([
      fixture.client.open(session),
      (async () => {
        const request = await peer.readRequest();
        assert.deepEqual(request, {
          id: request.id, operation: "open", sessionId: session.sessionId, buildId: session.buildId, url: session.url,
        });
        peer.send({ id: request.id, result: { targets: [] } });
      })(),
    ]);
    assert.deepEqual(opened, { targets: [] });

    const targetId = "worker-1";
    const sourceResult = { scriptSource: "const preview = true;" };
    const heapResult = { usedSize: 1_024, totalSize: 4_096 };
    const expectedEvents: RuntimeDebugEvent[] = [
      { sessionId: session.sessionId, targetId, kind: "target", target: { targetId, type: "worker", url: session.url } },
      { sessionId: session.sessionId, targetId, kind: "event", method: "Debugger.resumed", params: {} },
      { sessionId: session.sessionId, targetId, kind: "removed" },
    ];
    const responseOrder: string[] = [];
    const [results] = await Promise.all([
      Promise.all([
        fixture.client.command(session.sessionId, targetId, "Debugger.getScriptSource", { scriptId: "script-1" })
          .then((result) => { responseOrder.push("source"); return result; }),
        fixture.client.command(session.sessionId, targetId, "Runtime.getHeapUsage")
          .then((result) => { responseOrder.push("heap"); return result; }),
      ]),
      (async () => {
        const sourceRequest = await peer.readRequest();
        const heapRequest = await peer.readRequest();
        assert.notEqual(sourceRequest.id, heapRequest.id);
        assert.deepEqual(sourceRequest, {
          id: sourceRequest.id, operation: "command", sessionId: session.sessionId, targetId,
          method: "Debugger.getScriptSource", params: { scriptId: "script-1" },
        });
        assert.deepEqual(heapRequest, {
          id: heapRequest.id, operation: "command", sessionId: session.sessionId, targetId,
          method: "Runtime.getHeapUsage", params: {},
        });
        peer.send({ id: heapRequest.id, result: heapResult });
        for (const event of expectedEvents) peer.send({ ...event });
        peer.send({ id: sourceRequest.id, result: sourceResult });
      })(),
    ]);
    assert.deepEqual(results, [sourceResult, heapResult]);
    assert.deepEqual(responseOrder, ["heap", "source"]);
    assert.deepEqual(fixture.events, expectedEvents);

    const socketClosed = once(peer.socket, "close");
    await Promise.all([
      fixture.client.dispose(session.sessionId),
      (async () => {
        const request = await peer.readRequest();
        assert.deepEqual(request, { id: request.id, operation: "close", sessionId: session.sessionId });
        peer.send({ id: request.id, result: {} });
      })(),
      socketClosed,
    ]);
    assert.equal(peer.socket.destroyed, true);
    assert.equal(await fixture.countActiveConnections(), 0);
    assert.deepEqual(fixture.failures, []);
  });

  test("disconnect rejects all pending requests and does not automatically reconnect", { timeout: 5_000 }, async (context) => {
    const fixture = await createFixture(context);
    const peer = await fixture.connect();
    const session = createSession();
    const sourceRejected = assert.rejects(
      fixture.client.command(session.sessionId, "worker-1", "Debugger.getScriptSource", { scriptId: "script-1" }),
      /private runtime debug bridge disconnected/,
    );
    const heapRejected = assert.rejects(
      fixture.client.command(session.sessionId, "worker-1", "Runtime.getHeapUsage"),
      /private runtime debug bridge disconnected/,
    );
    const sourceRequest = await peer.readRequest();
    const heapRequest = await peer.readRequest();
    assert.notEqual(sourceRequest.id, heapRequest.id);
    const socketClosed = once(peer.socket, "close");
    peer.socket.destroy();
    const [failure] = await Promise.all([fixture.failed, sourceRejected, heapRejected, socketClosed]);
    assert.match(failure.message, /private runtime debug bridge disconnected/);
    await assert.rejects(fixture.client.open(session), /bridge is not connected/);
    await assert.rejects(fixture.client.command(session.sessionId, "worker-1", "Debugger.resume"), /bridge is not connected/);

    // Keep the listening endpoint available so an immediate reconnect would be observed.
    await wait(100);
    assert.equal(fixture.acceptedConnections, 1);
    assert.equal(await fixture.countActiveConnections(), 0);
    assert.deepEqual(fixture.failures, [failure]);
    assert.deepEqual(fixture.events, []);
    await fixture.client.dispose();
  });
});
