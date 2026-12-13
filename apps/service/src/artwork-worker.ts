import { parentPort, workerData } from "node:worker_threads";
import { prepareArtwork, type ArtworkJob } from "@riloom/application";
import { RiloomError } from "@riloom/contracts";
import { decodePsd } from "@riloom/psd";
import { localSolid } from "@riloom/image-provider";

const input: ArtworkJob = workerData;
try {
  const result = prepareArtwork(input, decodePsd, localSolid);
  parentPort!.postMessage({ result });
} catch (e) {
  if (!(e instanceof RiloomError)) throw e;
  parentPort!.postMessage({
    error: { code: e.code, message: e.message, details: e.details },
  });
}
