import type { BuildEvent } from "@dimina-studio/contracts";

interface BuildOutcome {
  buildId: string;
  status: BuildEvent["status"];
  hasArtifact: boolean;
}

interface PendingBuild {
  workspaceId: string;
  buildId: string;
  finish: (error?: Error) => void;
}

// The build IPC acknowledges a start before its terminal event. Preview must
// wait for that exact build, never whichever successful artifact was retained.
export class BuildCompletionTracker {
  private readonly outcomes = new Map<string, BuildOutcome>();
  private readonly pending = new Set<PendingBuild>();

  observe(event: BuildEvent): void {
    const outcome = { buildId: event.buildId, status: event.status, hasArtifact: Boolean(event.artifact) };
    this.outcomes.set(event.workspaceId, outcome);
    for (const waiting of [...this.pending]) {
      if (waiting.workspaceId !== event.workspaceId) continue;
      if (waiting.buildId !== event.buildId) {
        waiting.finish(new Error("\u6784\u5efa\u5df2\u88ab\u65b0\u4efb\u52a1\u66ff\u4ee3\uff0c\u8bf7\u91cd\u65b0\u70b9\u51fb\u7f16\u8bd1\u5e76\u771f\u673a\u9884\u89c8\u3002"));
      } else if (isTerminal(outcome.status)) waiting.finish(getOutcomeError(outcome));
    }
  }

  waitForSuccess(workspaceId: string, buildId: string, signal: AbortSignal, timeoutMs = 180_000): Promise<void> {
    if (signal.aborted) return Promise.reject(cancelledError());
    const current = this.outcomes.get(workspaceId);
    if (current && current.buildId !== buildId) {
      return Promise.reject(new Error("\u6784\u5efa\u5df2\u88ab\u65b0\u4efb\u52a1\u66ff\u4ee3\uff0c\u672a\u751f\u6210\u771f\u673a\u9884\u89c8\u3002"));
    }
    if (current && isTerminal(current.status)) {
      const error = getOutcomeError(current);
      return error ? Promise.reject(error) : Promise.resolve();
    }
    return new Promise((resolveBuild, rejectBuild) => {
      const onAbort = () => waiting.finish(cancelledError());
      const timer = setTimeout(() => waiting.finish(new Error("\u7b49\u5f85\u7f16\u8bd1\u7ed3\u679c\u8d85\u65f6\uff0c\u672a\u751f\u6210\u771f\u673a\u9884\u89c8\u3002\u8bf7\u67e5\u770b\u7f16\u8bd1\u65e5\u5fd7\u3002")), timeoutMs);
      const waiting: PendingBuild = {
        workspaceId, buildId,
        finish: (error) => {
          if (!this.pending.delete(waiting)) return;
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          if (error) rejectBuild(error);
          else resolveBuild();
        },
      };
      this.pending.add(waiting);
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
  }

  removeWorkspace(workspaceId: string): void {
    this.outcomes.delete(workspaceId);
    for (const waiting of [...this.pending]) {
      if (waiting.workspaceId === workspaceId) waiting.finish(new Error("\u5de5\u7a0b\u5df2\u5173\u95ed\uff0c\u771f\u673a\u9884\u89c8\u5df2\u53d6\u6d88\u3002"));
    }
  }

  clear(): void {
    this.outcomes.clear();
    for (const waiting of [...this.pending]) waiting.finish(new Error("\u5de5\u5177\u670d\u52a1\u4f1a\u8bdd\u5df2\u7ed3\u675f\uff0c\u8bf7\u91cd\u65b0\u7f16\u8bd1\u3002"));
  }

  dispose(): void { this.clear(); }
}

function isTerminal(status: BuildEvent["status"]): boolean {
  return status === "succeeded" || status === "failed" || status === "cancelled";
}

function cancelledError(): Error {
  return new Error("\u5df2\u53d6\u6d88\u672c\u6b21\u7f16\u8bd1\u5e76\u771f\u673a\u9884\u89c8\u3002");
}

function getOutcomeError(outcome: BuildOutcome): Error | undefined {
  if (outcome.status === "succeeded" && outcome.hasArtifact) return undefined;
  return new Error(outcome.status === "cancelled"
    ? "\u7f16\u8bd1\u5df2\u53d6\u6d88\uff0c\u672a\u751f\u6210\u771f\u673a\u9884\u89c8\u3002"
    : "\u672c\u6b21\u7f16\u8bd1\u5931\u8d25\uff0c\u672a\u5206\u4eab\u65e7\u5305\u3002\u8bf7\u67e5\u770b\u95ee\u9898\u9762\u677f\u6216\u7f16\u8bd1\u65e5\u5fd7\u3002");
}
