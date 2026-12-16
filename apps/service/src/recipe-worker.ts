import { parentPort } from "node:worker_threads";
import {
  executeRecipeStep,
  verifyRecipeMeasurements,
  type RecipeOutput,
  type RecipeWork,
} from "@riloom/application";
import { RiloomError } from "@riloom/contracts";
export type RecipeTask = { work: RecipeWork; verify?: RecipeOutput };
export type RecipeReply = {
  jobId: string;
  leaseEpoch: number;
  stepId: string;
} & ({ output: RecipeOutput } | { verified: true });
parentPort!.on("message", ({ work, verify }: RecipeTask) => {
  try {
    let result: { output: RecipeOutput } | { verified: true };
    if (verify) {
      verifyRecipeMeasurements(work, verify);
      result = { verified: true };
    } else result = { output: executeRecipeStep(work) };
    parentPort!.postMessage({
      result: {
        jobId: work.job.jobId,
        leaseEpoch: work.job.leaseEpoch,
        stepId: work.stepId,
        ...result,
      } satisfies RecipeReply,
    });
  } catch (e) {
    if (!(e instanceof RiloomError)) throw e;
    parentPort!.postMessage({
      error: { code: e.code, message: e.message, details: e.details },
    });
  }
});
