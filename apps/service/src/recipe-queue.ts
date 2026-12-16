import { JobPool, StepWorker } from "@riloom/jobs";
import { dispatchRecipeJob } from "@riloom/application";
import {
  RiloomError,
  type CommandRequest,
  type Receipt,
} from "@riloom/contracts";
import type { SQLiteWorkspace } from "@riloom/storage";

import type { RecipeReply, RecipeTask } from "./recipe-worker.js";

export class RecipeQueue {
  private closing = false;
  private readonly pool = new JobPool(2);
  constructor(private readonly workspace: SQLiteWorkspace) {}
  start() {
    for (const id of this.workspace.projectsWithRecipeJobs()) {
      try {
        this.wake(id, true);
      } catch {
        /* A locked project is retried when opened. */
      }
    }
  }
  observe(request: CommandRequest, receipt: Receipt) {
    if (this.closing || receipt.status === "failed") return;
    if (
      request.command === "riloom.project.open" ||
      request.command === "riloom.project.restore"
    ) {
      const project = receipt.result.project as
        { model: { projectId: string } } | undefined;
      if (project) this.wake(project.model.projectId, true);
    } else if (
      request.projectId &&
      [
        "riloom.authoring.recipe.run",
        "riloom.job.cancel",
        "riloom.job.pause",
        "riloom.job.resume",
      ].includes(request.command)
    ) {
      const job = receipt.result.job as { kind?: string } | undefined;
      if (job?.kind !== "recipe") return;
      this.wake(request.projectId, false);
    }
  }
  private wake(projectId: string, recover: boolean, retry = true) {
    if (this.closing) return;
    const { generation, jobs } = this.workspace
      .openProject(projectId)
      .read((tx) => ({
        generation: tx.state().storageGeneration,
        jobs: tx.activeRecipes(),
      }));
    // A replayed receipt describes the original request, not the current
    // lease. Only the live project snapshot decides which jobs can run.
    const keyFor = (jobId: string) =>
      JSON.stringify([projectId, generation, jobId]);
    this.pool.reconcile(
      projectId,
      new Set(jobs.map((job) => keyFor(job.jobId))),
    );
    for (const job of jobs) {
      const { jobId, status } = job;
      const key = keyFor(jobId);
      if (status === "pausing" || status === "cancelling")
        this.pool.cancel(key);
      else if (status !== "queued" && !(recover && status === "running"))
        continue;
      this.pool.enqueue(
        {
          projectId,
          key,
          execute: async (signal) => {
            const worker = new StepWorker<RecipeTask, RecipeReply>(
              new URL("./recipe-worker.js", import.meta.url),
              signal,
            );
            try {
              if (
                this.closing ||
                signal.aborted ||
                this.workspace.projectGeneration(projectId) !== generation
              )
                return;
              const request = async (task: RecipeTask, ms: number) => {
                const reply = await worker.run(task, ms);
                if (
                  reply.jobId !== jobId ||
                  reply.leaseEpoch !== task.work.job.leaseEpoch ||
                  reply.stepId !== task.work.stepId
                )
                  throw new RiloomError(
                    "REVISION_CONFLICT",
                    "工位执行世代或步骤已变化",
                  );
                return reply;
              };
              await dispatchRecipeJob(
                this.workspace,
                projectId,
                jobId,
                async (work, ms) => {
                  const reply = await request({ work }, ms);
                  if (!("output" in reply))
                    throw new RiloomError("INVALID_INPUT", "工位缺少执行结果");
                  return reply.output;
                },
                recover,
                () => this.closing,
                async (work, verify, ms) => {
                  const reply = await request({ work, verify }, ms);
                  if (!("verified" in reply) || reply.verified !== true)
                    throw new RiloomError("INVALID_INPUT", "工位缺少复算结果");
                },
              );
            } finally {
              await worker.close();
            }
          },
          failed: () => {
            // Re-read the durable lease once after a lost acknowledgement.
            if (retry && !this.closing)
              setImmediate(() => {
                try {
                  this.wake(projectId, true, false);
                } catch {
                  /* Reopen to resume. */
                }
              });
          },
        },
        status !== "running",
      );
    }
  }
  async close() {
    this.closing = true;
    await this.pool.close();
  }
}
