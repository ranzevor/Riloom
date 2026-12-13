import { dispatchPaintJob, pendingJob } from "@riloom/application";
import {
  RiloomError,
  type CommandRequest,
  type Receipt,
} from "@riloom/contracts";
import type { SQLiteWorkspace } from "@riloom/storage";
import type { ArtworkWorkers } from "./artwork-workers.js";

export class PaintQueue {
  private closing = false;
  private readonly active = new Map<
    string,
    {
      projectId: string;
      storageGeneration: string;
      controller: AbortController;
      done: Promise<void>;
    }
  >();
  constructor(
    private readonly workspace: SQLiteWorkspace,
    private readonly workers: Pick<ArtworkWorkers, "run">,
  ) {}

  start() {
    for (const projectId of this.workspace.projectsWithPaintJobs()) {
      try {
        this.wake(projectId, true);
      } catch {
        /* A locked project can resume when its owner opens it. */
      }
    }
  }
  observe(request: CommandRequest, receipt: Receipt) {
    if (receipt.status === "failed" || this.closing) return;
    if (
      request.command === "riloom.project.open" ||
      request.command === "riloom.project.restore"
    ) {
      const project = receipt.result.project as
        { model: { projectId: string } } | undefined;
      if (project) this.wake(project.model.projectId, true);
      return;
    }
    if (
      request.projectId &&
      [
        "riloom.authoring.paint.run",
        "riloom.job.cancel",
        "riloom.job.resume",
        "riloom.project.apply",
        "riloom.project.discardDraft",
      ].includes(request.command)
    )
      this.wake(request.projectId, false);
  }
  private wake(projectId: string, recover: boolean, retry = true) {
    const { jobs, storageGeneration } = this.workspace
      .openProject(projectId)
      .read((tx) => ({
        jobs: tx.paintJobs().filter(pendingJob),
        storageGeneration: tx.state().storageGeneration,
      }));
    for (const running of this.active.values())
      if (
        running.projectId === projectId &&
        running.storageGeneration !== storageGeneration
      )
        running.controller.abort();
    for (const job of jobs) {
      const key = JSON.stringify([projectId, storageGeneration, job.jobId]);
      const running = this.active.get(key);
      if (running) {
        if (job.status === "cancelling") running.controller.abort();
        continue;
      }
      if (job.status === "running" && !recover) continue;
      const controller = new AbortController();
      let interrupted = false;
      // Start only after the accepted receipt and queue entry are durable.
      const done = new Promise<void>((resolve) => setImmediate(resolve))
        .then(async () => {
          if (
            this.closing ||
            this.workspace.projectGeneration(projectId) !== storageGeneration
          )
            return;
          await dispatchPaintJob(
            this.workspace,
            projectId,
            job.jobId,
            async (input, ms) => {
              const output = await this.workers.run(
                input,
                controller.signal,
                ms,
              );
              if (!("kind" in output) || output.kind !== "paint-assembly")
                throw new RiloomError("INTERNAL_ERROR", "提供方计算未完成");
              return output;
            },
            recover,
          );
        })
        .catch(() => {
          interrupted = true;
        })
        .finally(() => {
          this.active.delete(key);
          if (interrupted && retry && !this.closing) {
            // Reconcile a lost commit once against the persisted identity.
            // A still unavailable store is handled on the next project open.
            try {
              this.wake(projectId, true, false);
            } catch {
              return;
            }
          }
        });
      this.active.set(key, { projectId, storageGeneration, controller, done });
    }
  }
  async close() {
    this.closing = true;
    await Promise.all([...this.active.values()].map(({ done }) => done));
  }
}
