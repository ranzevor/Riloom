import { Worker } from "node:worker_threads";
import { type ArtworkJob, type ArtworkResult } from "@riloom/application";
import { RiloomError, type Receipt } from "@riloom/contracts";

type Reply =
  { result: ArtworkResult } | { error: NonNullable<Receipt["error"]> };

// Only pure image data crosses this boundary. No project handles or write commands.
export class ArtworkWorkers {
  private readonly active = new Set<Worker>();
  async run(
    input: ArtworkJob,
    signal?: AbortSignal,
    timeoutMs = 20000,
  ): Promise<ArtworkResult> {
    if (signal?.aborted) throw new RiloomError("CANCELLED", "补画任务已停止");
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
    let abort: (() => void) | undefined;
    try {
      return await new Promise<ArtworkResult>((resolve, reject) => {
        abort = () => reject(new RiloomError("CANCELLED", "补画任务已停止"));
        signal?.addEventListener("abort", abort, { once: true });
        const failed = () =>
          reject(
            new RiloomError("INTERNAL_ERROR", "图像处理进程异常结束", {
              asset: input.name,
            }),
          );
        timer = setTimeout(
          () =>
            reject(
              new RiloomError(
                "RESOURCE_LIMIT",
                timeoutMs < 20000 ? "补画任务已超时" : "图像处理超过 20 秒",
                {
                  asset: input.name,
                },
              ),
            ),
          Math.min(20000, timeoutMs),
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
      if (abort) signal?.removeEventListener("abort", abort);
      await worker.terminate();
      this.active.delete(worker);
    }
  }
  async close() {
    await Promise.all([...this.active].map((worker) => worker.terminate()));
  }
}
