export interface LiveBuildSchedulerOptions {
  build: () => Promise<void>;
  onError: (error: unknown) => void;
  debounceMs?: number;
}

export class LiveBuildScheduler {
  private timer?: ReturnType<typeof setTimeout>;
  private building = false;
  private pending = false;
  private disposed = false;
  private enabled = true;

  constructor(private readonly options: LiveBuildSchedulerOptions) {}

  get hasPendingChanges(): boolean { return this.pending; }

  consumePendingChanges(): void {
    this.pending = false;
    this.clearTimer();
  }

  schedule(): void {
    if (this.disposed || !this.enabled) return;
    this.pending = true;
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.drain();
    }, this.options.debounceMs ?? 400);
  }

  async buildNow(): Promise<void> {
    if (this.disposed) return;
    this.pending = true;
    this.clearTimer();
    await this.drain();
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (enabled) this.schedule();
    else {
      this.pending = false;
      this.clearTimer();
    }
  }

  notifyBuildStatus(status: string): void {
    if (this.disposed) return;
    if (status === "queued" || status === "running") this.building = true;
    else {
      this.building = false;
      if (this.pending && !this.timer) void this.drain();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.pending = false;
    this.clearTimer();
  }

  private async drain(): Promise<void> {
    if (this.disposed || this.building || !this.pending || this.timer) return;
    this.pending = false;
    this.building = true;
    try {
      // Completion comes from the tool service event, not the start acknowledgement.
      await this.options.build();
    } catch (error) {
      this.building = false;
      this.options.onError(error);
      if (this.pending) this.schedule();
    }
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }
}
