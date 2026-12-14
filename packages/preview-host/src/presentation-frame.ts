export interface PresentationFrameScheduler {
  requestAnimationFrame(callback: FrameRequestCallback): number;
  cancelAnimationFrame(identifier: number): void;
  setTimeout(callback: () => void, delay: number): number;
  clearTimeout(identifier: number): void;
}

export function waitForPresentationFrames(scheduler: PresentationFrameScheduler = window): Promise<void> {
  return new Promise((resolvePresentation) => {
    let completed = false;
    let pendingFrame: number | undefined;

    function completePresentation(): void {
      if (completed) return;
      completed = true;
      scheduler.clearTimeout(fallbackTimer);
      if (pendingFrame !== undefined) scheduler.cancelAnimationFrame(pendingFrame);
      pendingFrame = undefined;
      resolvePresentation();
    }

    // Chromium may withhold animation frames from a fully occluded candidate.
    // Bound only the cosmetic presentation wait, not application readiness.
    const fallbackTimer = scheduler.setTimeout(completePresentation, 250);
    pendingFrame = scheduler.requestAnimationFrame(() => {
      if (!completed) pendingFrame = scheduler.requestAnimationFrame(completePresentation);
    });
  });
}
