import { Worker } from "node:worker_threads";
import { RiloomError, type Receipt } from "@riloom/contracts";

type Work = {
  key: string;
  projectId: string;
  generation: string;
  execute: (signal: AbortSignal) => Promise<void>;
  failed: () => void;
};

// A queued task owns no worker. Reopening a project may enqueue a recovered
// lease, but never starts a second worker for an active local job.
export class JobPool {
  private waiting: Work[] = [];
  private readonly active = new Map<
    string,
    { work: Work; abort: AbortController; done: Promise<void> }
  >();
  private closing = false;
  constructor(private readonly concurrency: number) {}
  enqueue(work: Work, recheck: boolean) {
    if (this.closing || this.waiting.some((w) => w.key === work.key)) return;
    // Pause, cancellation or retry can arrive while the old owner is closing.
    // Keep at most one pending dispatch and wait for the old owner to exit.
    if (this.active.has(work.key) && !recheck) return;
    this.waiting.push(work);
    this.drain();
  }
  private drain() {
    while (
      !this.closing &&
      this.waiting.length &&
      this.active.size < this.concurrency
    ) {
      const index = this.waiting.findIndex((w) => !this.active.has(w.key));
      if (index < 0) break;
      const work = this.waiting.splice(index, 1)[0]!;
      const abort = new AbortController();
      const done = new Promise<void>((resolve) => setImmediate(resolve))
        .then(() => work.execute(abort.signal))
        .catch(work.failed)
        .finally(() => {
          this.active.delete(work.key);
          this.drain();
        });
      this.active.set(work.key, { work, abort, done });
    }
  }
  cancel(key: string) {
    this.active.get(key)?.abort.abort();
    this.waiting = this.waiting.filter((w) => w.key !== key);
  }
  replaceGeneration(projectId: string, generation: string) {
    const obsolete = (job: Work) =>
      job.projectId === projectId && job.generation !== generation;
    this.waiting = this.waiting.filter((w) => !obsolete(w));
    for (const { work, abort } of this.active.values())
      if (obsolete(work)) abort.abort();
  }
  async close() {
    this.closing = true;
    this.waiting = [];
    for (const { abort } of this.active.values()) abort.abort();
    await Promise.allSettled(
      [...this.active.values()].map((item) => item.done),
    );
  }
}

// Only a host-owned module can be supplied by the service. A recipe provides
// typed data, never an entry point. Keep a single thread per active batch.
export class StepWorker<Input, Output> {
  private worker?: Worker;
  constructor(
    private readonly entry: URL,
    private readonly signal: AbortSignal,
  ) {}
  async run(input: Input, ms: number): Promise<Output> {
    if (this.signal.aborted) throw new RiloomError("CANCELLED", "任务已停止");
    if (ms <= 0) throw new RiloomError("RESOURCE_LIMIT", "任务时间预算已用尽");
    const worker = (this.worker ??= new Worker(this.entry, {
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 256 },
    }));
    let timer: NodeJS.Timeout | undefined;
    let abort: (() => void) | undefined;
    try {
      return await new Promise<Output>((resolve, reject) => {
        const fail = () =>
          reject(new RiloomError("INTERNAL_ERROR", "制作线程意外退出"));
        worker.once("exit", fail);
        worker.once("error", fail);
        worker.once(
          "message",
          (
            reply:
              { result: Output } | { error: NonNullable<Receipt["error"]> },
          ) => {
            if ("result" in reply) resolve(reply.result);
            else
              reject(
                new RiloomError(
                  reply.error.code,
                  reply.error.message,
                  reply.error.details,
                ),
              );
          },
        );
        abort = () => reject(new RiloomError("CANCELLED", "任务已停止"));
        this.signal.addEventListener("abort", abort, { once: true });
        timer = setTimeout(
          () =>
            reject(new RiloomError("RESOURCE_LIMIT", "配方计算已超过执行时限")),
          ms,
        );
        worker.postMessage(input);
      });
    } catch (error) {
      await this.close();
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
      if (abort) this.signal.removeEventListener("abort", abort);
      worker.removeAllListeners("message");
      worker.removeAllListeners("exit");
      worker.removeAllListeners("error");
    }
  }
  async close() {
    if (this.worker) {
      await this.worker.terminate();
      delete this.worker;
    }
  }
}
