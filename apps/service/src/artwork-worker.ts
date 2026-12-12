import { parentPort, workerData } from "node:worker_threads";
import { prepareArtwork, type ArtworkInput } from "@riloom/application";
import { RiloomError } from "@riloom/contracts";
import { decodePsd } from "@riloom/psd";

const input: ArtworkInput = workerData;
try {
  const result = prepareArtwork(input, decodePsd);
  parentPort!.postMessage({ result });
} catch (e) {
  if (!(e instanceof RiloomError)) throw e;
  parentPort!.postMessage({
    error: { code: e.code, message: e.message, details: e.details },
  });
}
