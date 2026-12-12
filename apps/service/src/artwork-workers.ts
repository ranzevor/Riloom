import { Worker } from "node:worker_threads";
import { type ArtworkJob, type ArtworkResult } from "@riloom/application";
import { RiloomError, type Receipt } from "@riloom/contracts";

type Reply =
  { result: ArtworkResult } | { error: NonNullable<Receipt["error"]> };

// Only pure image data crosses this boundary. No project handles or write commands.
export class ArtworkWorkers {
  private readonly active = new Set<Worker>();
  async run(input: ArtworkJob): Promise<ArtworkResult> {
    if (this.active.size >= 2)
      throw new RiloomError(
        "RESOURCE_BUSY",
        "已有两份素材正在处理，请稍后重试",
      );
    const worker = new Worker(new URL("./artwork-worker.js", import.meta.url), {
      workerData: input,
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 256 },
    });
    this.active.add(worker);
    let timer: NodeJS.Timeout | undefined;
    try {
      return await new Promise<ArtworkResult>((resolve, reject) => {
        const failed = () =>
          reject(
            new RiloomError("INTERNAL_ERROR", "图像处理进程异常结束", {
              asset: input.name,
            }),
          );
        timer = setTimeout(
          () =>
            reject(
              new RiloomError("RESOURCE_LIMIT", "图像处理超过 20 秒", {
                asset: input.name,
              }),
            ),
          20000,
        );
        worker.once("error", failed);
        worker.once("exit", failed);
        worker.once("message", (message: Reply) => {
          if ("result" in message) resolve(message.result);
          else {
            const { code, message: reason, details } = message.error;
            reject(new RiloomError(code, reason, details));
          }
        });
      });
    } finally {
      clearTimeout(timer);
      await worker.terminate();
      this.active.delete(worker);
    }
  }
  async close() {
    await Promise.all([...this.active].map((worker) => worker.terminate()));
  }
}
