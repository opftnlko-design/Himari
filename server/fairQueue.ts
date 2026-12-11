/**
 * A small fair queue used to protect CPU/network-heavy translation work.
 *
 * Jobs are scheduled round-robin across clients, so one browser tab with a
 * 100-page chapter cannot starve every other user. Within a client, lower
 * priority numbers (earlier pages) run first.
 */

export class QueueBusyError extends Error {
  readonly status = 503;
  readonly retryAfterMs: number;

  constructor(message = "The translation service is busy. Please retry shortly.", retryAfterMs = 2000) {
    super(message);
    this.name = "QueueBusyError";
    this.retryAfterMs = retryAfterMs;
  }
}

export class QueueTimeoutError extends QueueBusyError {
  constructor(message = "The translation queue is full. Please retry shortly.", retryAfterMs = 5000) {
    super(message, retryAfterMs);
    this.name = "QueueTimeoutError";
  }
}

export class QueueAbortedError extends Error {
  constructor(message = "Translation cancelled") {
    super(message);
    this.name = "AbortError";
  }
}

export interface QueueSnapshot {
  concurrency: number;
  active: number;
  queued: number;
  clients: number;
  maxQueue: number;
  maxPerClient: number;
  oldestQueuedMs: number;
  accepted: number;
  completed: number;
  rejected: number;
  timedOut: number;
}

type JobState = "queued" | "running" | "done";

interface Job {
  id: number;
  clientId: string;
  priority: number;
  sequence: number;
  enqueuedAt: number;
  run: (signal: AbortSignal) => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  controller: AbortController;
  queueTimer?: NodeJS.Timeout;
  jobTimer?: NodeJS.Timeout;
  cleanupClientAbort?: () => void;
  state: JobState;
}

export interface FairQueueOptions {
  concurrency: number;
  maxQueue: number;
  maxPerClient: number;
  queueWaitTimeoutMs: number;
  jobTimeoutMs: number;
}

export class FairQueue {
  private readonly options: FairQueueOptions;
  private readonly queues = new Map<string, Job[]>();
  private readonly clientOrder: string[] = [];
  private cursor = 0;
  private nextJobId = 1;
  private nextSequence = 1;
  private activeCount = 0;
  private queuedCount = 0;
  private closed = false;
  private accepted = 0;
  private completed = 0;
  private rejected = 0;
  private timedOut = 0;

  constructor(options: FairQueueOptions) {
    this.options = {
      concurrency: Math.max(1, options.concurrency),
      maxQueue: Math.max(1, options.maxQueue),
      maxPerClient: Math.max(1, options.maxPerClient),
      queueWaitTimeoutMs: Math.max(1000, options.queueWaitTimeoutMs),
      jobTimeoutMs: Math.max(5000, options.jobTimeoutMs),
    };
  }

  get active(): number {
    return this.activeCount;
  }

  get queued(): number {
    return this.queuedCount;
  }

  get concurrency(): number {
    return this.options.concurrency;
  }

  isAccepting(): boolean {
    return !this.closed && this.queuedCount < this.options.maxQueue;
  }

  enqueue<T>(
    clientId: string,
    priority: number,
    run: (signal: AbortSignal) => Promise<T>,
    clientSignal?: AbortSignal
  ): Promise<T> {
    if (this.closed) {
      this.rejected++;
      return Promise.reject(new QueueBusyError("The server is shutting down. Please retry shortly."));
    }
    if (this.queuedCount >= this.options.maxQueue) {
      this.rejected++;
      return Promise.reject(new QueueBusyError("The translation service is at capacity. Please retry in a few seconds."));
    }

    const existingQueue = this.queues.get(clientId);
    if (existingQueue && existingQueue.length >= this.options.maxPerClient) {
      this.rejected++;
      return Promise.reject(
        new QueueBusyError("Too many pages from this reader are waiting. Please retry in a few seconds.")
      );
    }

    if (clientSignal?.aborted) {
      this.rejected++;
      return Promise.reject(new QueueAbortedError());
    }

    return new Promise<T>((resolve, reject) => {
      const job: Job = {
        id: this.nextJobId++,
        clientId,
        priority: Number.isFinite(priority) ? priority : 0,
        sequence: this.nextSequence++,
        enqueuedAt: Date.now(),
        run: run as (signal: AbortSignal) => Promise<unknown>,
        resolve: resolve as (value: unknown) => void,
        reject,
        controller: new AbortController(),
        state: "queued",
      };

      const onClientAbort = () => {
        if (job.state === "done") return;
        if (job.state === "queued") {
          this.removeQueuedJob(job);
          this.queuedCount = Math.max(0, this.queuedCount - 1);
          job.state = "done";
          this.cleanupJob(job);
          this.rejected++;
          job.reject(new QueueAbortedError());
          this.pump();
        } else {
          job.controller.abort(new QueueAbortedError());
        }
      };

      if (clientSignal) {
        clientSignal.addEventListener("abort", onClientAbort, { once: true });
        job.cleanupClientAbort = () => clientSignal.removeEventListener("abort", onClientAbort);
      }

      job.queueTimer = setTimeout(() => {
        if (job.state !== "queued") return;
        this.removeQueuedJob(job);
        this.queuedCount = Math.max(0, this.queuedCount - 1);
        job.state = "done";
        this.cleanupJob(job);
        this.timedOut++;
        job.reject(new QueueTimeoutError());
        this.pump();
      }, this.options.queueWaitTimeoutMs);

      this.insertJob(job);
      this.queuedCount++;
      this.accepted++;
      this.pump();
    });
  }

  snapshot(): QueueSnapshot {
    let oldest: number | null = null;
    for (const queue of this.queues.values()) {
      const first = queue[0];
      if (first && (oldest === null || first.enqueuedAt < oldest)) oldest = first.enqueuedAt;
    }
    return {
      concurrency: this.options.concurrency,
      active: this.activeCount,
      queued: this.queuedCount,
      clients: this.queues.size,
      maxQueue: this.options.maxQueue,
      maxPerClient: this.options.maxPerClient,
      oldestQueuedMs: oldest ? Math.max(0, Date.now() - oldest) : 0,
      accepted: this.accepted,
      completed: this.completed,
      rejected: this.rejected,
      timedOut: this.timedOut,
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const queue of this.queues.values()) {
      for (const job of queue) {
        if (job.state !== "queued") continue;
        job.state = "done";
        this.cleanupJob(job);
        this.rejected++;
        job.reject(new QueueBusyError("The server is shutting down. Please retry shortly.", 5000));
      }
    }
    this.queues.clear();
    this.clientOrder.length = 0;
    this.cursor = 0;
    this.queuedCount = 0;
  }

  async waitForIdle(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (this.activeCount > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return this.activeCount === 0;
  }

  private insertJob(job: Job): void {
    let queue = this.queues.get(job.clientId);
    if (!queue) {
      queue = [];
      this.queues.set(job.clientId, queue);
      this.clientOrder.push(job.clientId);
    }

    let insertAt = queue.length;
    for (let i = 0; i < queue.length; i++) {
      const other = queue[i];
      if (
        other.priority > job.priority ||
        (other.priority === job.priority && other.sequence > job.sequence)
      ) {
        insertAt = i;
        break;
      }
    }
    queue.splice(insertAt, 0, job);
  }

  private removeQueuedJob(job: Job): void {
    const queue = this.queues.get(job.clientId);
    if (!queue) return;
    const index = queue.indexOf(job);
    if (index >= 0) queue.splice(index, 1);
    if (queue.length === 0) {
      this.queues.delete(job.clientId);
      const orderIndex = this.clientOrder.indexOf(job.clientId);
      if (orderIndex >= 0) {
        this.clientOrder.splice(orderIndex, 1);
        if (this.cursor > orderIndex) this.cursor = Math.max(0, this.cursor - 1);
      }
    }
    if (this.cursor >= this.clientOrder.length) this.cursor = 0;
  }

  private takeNextJob(): Job | null {
    while (this.clientOrder.length > 0) {
      if (this.cursor >= this.clientOrder.length) this.cursor = 0;
      const clientId = this.clientOrder[this.cursor];
      const queue = this.queues.get(clientId);
      if (!queue || queue.length === 0) {
        this.queues.delete(clientId);
        this.clientOrder.splice(this.cursor, 1);
        if (this.cursor >= this.clientOrder.length) this.cursor = 0;
        continue;
      }

      const job = queue.shift();
      if (!job) return null;
      if (queue.length === 0) {
        this.queues.delete(clientId);
        this.clientOrder.splice(this.cursor, 1);
        if (this.cursor >= this.clientOrder.length) this.cursor = 0;
      } else {
        this.cursor = (this.cursor + 1) % this.clientOrder.length;
      }
      return job;
    }
    return null;
  }

  private pump(): void {
    if (this.closed) return;
    while (this.activeCount < this.options.concurrency) {
      const job = this.takeNextJob();
      if (!job) return;
      this.startJob(job);
    }
  }

  private startJob(job: Job): void {
    job.state = "running";
    this.queuedCount = Math.max(0, this.queuedCount - 1);
    this.activeCount++;
    if (job.queueTimer) {
      clearTimeout(job.queueTimer);
      job.queueTimer = undefined;
    }

    job.jobTimer = setTimeout(() => {
      if (job.state !== "running") return;
      job.controller.abort(
        new QueueTimeoutError("This page took too long to process. Please retry it.", 3000)
      );
    }, this.options.jobTimeoutMs);

    const finish = (value?: unknown, error?: unknown) => {
      if (job.state === "done") return;
      job.state = "done";
      if (job.jobTimer) {
        clearTimeout(job.jobTimer);
        job.jobTimer = undefined;
      }
      this.cleanupJob(job);
      this.activeCount = Math.max(0, this.activeCount - 1);
      this.completed++;

      if (error !== undefined) {
        if (error instanceof QueueTimeoutError) this.timedOut++;
        job.reject(error);
      } else {
        job.resolve(value);
      }
      this.pump();
    };

    const mapError = (incoming: unknown): unknown => {
      if (job.controller.signal.aborted) {
        const reason = job.controller.signal.reason;
        if (reason instanceof QueueTimeoutError) return reason;
        if (reason instanceof QueueAbortedError) return reason;
        if (reason instanceof Error) return reason;
        return new QueueAbortedError();
      }
      return incoming instanceof Error ? incoming : new Error(String(incoming));
    };

    void Promise.resolve()
      .then(() => job.run(job.controller.signal))
      .then(
        (value) => {
          if (job.controller.signal.aborted) {
            finish(undefined, mapError(new QueueAbortedError()));
          } else {
            finish(value, undefined);
          }
        },
        (error) => finish(undefined, mapError(error))
      );
  }

  private cleanupJob(job: Job): void {
    if (job.queueTimer) {
      clearTimeout(job.queueTimer);
      job.queueTimer = undefined;
    }
    if (job.jobTimer) {
      clearTimeout(job.jobTimer);
      job.jobTimer = undefined;
    }
    job.cleanupClientAbort?.();
    job.cleanupClientAbort = undefined;
  }
}
