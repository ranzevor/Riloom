import { parentPort } from "node:worker_threads";
import { executeRecipeStep, type RecipeWork } from "@riloom/application";
import { RiloomError } from "@riloom/contracts";
parentPort!.on("message", (work: RecipeWork) => {
  try {
    const output = executeRecipeStep(work);
    parentPort!.postMessage({
      result: {
        jobId: work.job.jobId,
        leaseEpoch: work.job.leaseEpoch,
        stepId: work.stepId,
        output,
      },
    });
  } catch (e) {
    if (!(e instanceof RiloomError)) throw e;
    parentPort!.postMessage({
      error: { code: e.code, message: e.message, details: e.details },
    });
  }
});
