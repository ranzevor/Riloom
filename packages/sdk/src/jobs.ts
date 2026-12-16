import { randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import {
  RiloomError,
  type PaintJob,
  type RecipeJob,
  recipeLimits,
} from "@riloom/contracts";
import type { RiloomClient } from "./index.js";
type Execute = Pick<RiloomClient, "execute">;
export async function waitForJob(
  client: Execute,
  projectId: string,
  jobId: string,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<PaintJob | RecipeJob> {
  const until = Date.now() + (options.timeoutMs ?? 30000);
  for (;;) {
    options.signal?.throwIfAborted();
    const response = await client.execute({
      command: "riloom.job.get",
      commandVersion: "1.0.0",
      requestId: randomUUID(),
      projectId,
      arguments: { jobId },
    });
    if (response.error)
      throw new RiloomError(
        response.error.code,
        response.error.message,
        response.error.details,
      );
    const job = response.result.job as PaintJob | RecipeJob;
    if (
      job.status === "succeeded" ||
      job.status === "failed" ||
      job.status === "paused" ||
      job.status === "cancelled"
    )
      return job;
    const left = until - Date.now();
    if (left <= 0)
      throw new RiloomError("EFFECT_UNRESOLVED", "等待超时，请按任务标识查询", {
        jobId,
      });
    await pause(Math.min(150, left), undefined, { signal: options.signal });
  }
}

export async function waitForPaintJob(
  ...args: Parameters<typeof waitForJob>
): Promise<PaintJob> {
  const job = await waitForJob(...args);
  if ("kind" in job)
    throw new RiloomError("INVALID_INPUT", "该任务不是补画任务");
  return job;
}
export async function waitForRecipeJob(
  client: Execute,
  projectId: string,
  jobId: string,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<RecipeJob> {
  const job = await waitForJob(client, projectId, jobId, {
    timeoutMs: recipeLimits.timeoutMs + 10000,
    ...options,
  });
  if (!("kind" in job) || job.kind !== "recipe")
    throw new RiloomError("INVALID_INPUT", "请选择配方批次");
  return job;
}
