import { createHash } from "node:crypto";
import type { BlobRef, WorkingImage } from "@riloom/contracts";
import type { Conversion } from "@riloom/image";

export function blobFor(bytes: Uint8Array): BlobRef {
  return {
    bytes: bytes.length,
    hash: {
      algorithm: "sha256",
      digest: createHash("sha256").update(bytes).digest("hex"),
    },
  };
}

export function descriptor(
  result: Conversion,
  profile: BlobRef,
  store: (pixels: Uint8Array) => BlobRef,
): WorkingImage {
  const { pixels, ...fields } = result;
  return { ...fields, profile, pixels: store(pixels) };
}
